/**
 * `cleo docs modernize --apply` and `--rollback` (T14113).
 *
 * Apply executes a {@link DocsModernizePlan}:
 *
 * 0. **Blobs.** Every scanned file's bytes are hash-verified into the blob
 *    store before anything else runs; nothing is removed without that.
 * 1. **Bodies.** Each survivor's text gets every `merge-into` row folded in
 *    ({@link mergeDocBodies} never drops content) and its relative `.md`
 *    links rewritten to `[[slug]]` wikilinks.
 * 2. **Store.** Survivors are stored under their slug (`ingest`); a slug the
 *    store already holds is merged into, never replaced (`merge`). A merged
 *    or deleted file is recorded where its content went (`fold`) and, when
 *    its bytes are not already a doc, stored under its legacy name and
 *    superseded by the survivor (`supersede`).
 * 3. **Files.** Survivors are written to their canonical path (`write-file`)
 *    and every other scanned path is removed (`remove-file`); a moved
 *    mirror's `docs_publications` row follows it, and a merged or deleted
 *    mirror's row is removed (`move-publication`).
 * 4. **Graph.** Each survivor's body links become `links-to` edges (`link`)
 *    and the column-derived edges are rebuilt (always, in `finally`).
 *
 * Write-ahead: every step is appended to `.cleo/modernize/<runId>.ops.jsonl`
 * as `pending` (with the values it will replace) before it acts and as
 * `done` after; replaced bytes are copied under `.cleo/modernize/<runId>/`.
 * {@link rollbackDocsModernize} walks the steps backwards, appends
 * `reversed` per step (so a failed rollback resumes where it stopped), and
 * refuses to overwrite a file edited since the apply.
 *
 * @task T14113
 * @epic T14106
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  BlobAttachment,
  DocsModernizeLinkFix,
  DocsModernizeOpPrior,
  DocsModernizePlan,
  DocsModernizePlanRow,
  DocsModernizeReceipt,
  DocsModernizeReceiptOp,
} from '@cleocode/contracts';
import { docsModernizeJournalLineSchema } from '@cleocode/contracts/docs/modernize.js';
import { boundedExecOptions } from '@cleocode/paths';
import { pushWarning } from '../../output.js';
import { getCleoDirAbsolute } from '../../paths.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { backfillBlobStoreBytes } from '../../store/blob-keep.js';
import { writeFileAtomic } from '../../tools/fs.js';
import { extractWikilinkTargets } from '../derive-links.js';
import type { DocsPublicationRecord } from '../docs-ops.js';
import type { LedgerArchive } from '../doctor.js';
import { IMPORT_OWNER_TYPE, IMPORT_PROJECT_OWNER_ID } from '../import/attachment-store-accessor.js';
import {
  deleteDocsPublication,
  insertDocsPublication,
  readDocsPublications,
  upsertDocsPublication,
} from '../publications-store.js';
import { normalizeSlug } from '../slug-normalize.js';
import { assertPlanConsistent, assertPlanPaths, parseModernizeReceipt, safeJoin } from './guard.js';
import { readSupersessionPrior, restoreSupersession, revertDocUpdate } from './restore.js';
import {
  applyLinkFixes,
  finalPaths,
  linkedSlugs,
  mergeDocBodies,
  renameWikilinks,
  repointMarkdownLinks,
  rewriteDocLinks,
} from './rules.js';

/** Identity recorded on every store write modernize makes. */
export const MODERNIZE_ACTOR = 'cleo docs modernize';

/** Options for {@link applyDocsModernize}. */
export interface ApplyDocsModernizeOptions {
  /** The plan to execute (from `planDocsModernize`, possibly edited). */
  readonly plan: DocsModernizePlan;
  /** Project root (store, receipts). */
  readonly projectRoot: string;
  /** Clock override (tests). */
  readonly now?: () => Date;
  /** Apply even when the root is not a clean git checkout (explicit `--allow-dirty`). */
  readonly allowDirty?: boolean;
  /**
   * Rewrite relative links to planned docs as `[[slug]]` wikilinks (opt-in,
   * `--wikilinks`). By default links stay plain markdown, re-pointed at the
   * new paths, so they still render on GitHub (T14185).
   */
  readonly wikilinks?: boolean;
  /**
   * The checkout the command was started from (a CLEO worktree, T14188); the
   * plan root may sit in it. The store, journal and backups stay at
   * `projectRoot`. Default: the project root.
   */
  readonly checkoutRoot?: string;
}

/** Raised when the tree moved since the plan was made. */
export class DocsModernizeStaleError extends Error {
  /** Stable code for the envelope. */
  readonly code = 'E_MODERNIZE_STALE';
}

/** Raised when `--apply` meets uncommitted changes, or cannot prove there are none. */
export class DocsModernizeDirtyError extends Error {
  /** Stable code for the envelope. */
  readonly code = 'E_MODERNIZE_DIRTY';
}

/** Raised when bytes cannot be confirmed or backed up before a step changes them. */
export class DocsModernizeBlobError extends Error {
  /** Stable code for the envelope. */
  readonly code = 'E_MODERNIZE_BLOB';
}

/** Raised when a receipt cannot be found, was already rolled back, or a file changed since. */
export class DocsModernizeReceiptError extends Error {
  /** Stable code for the envelope. */
  readonly code = 'E_MODERNIZE_RECEIPT';
}

/** SHA-256 hex of text. */
function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** `.cleo/modernize` under the project. */
function modernizeDir(projectRoot: string): string {
  return join(getCleoDirAbsolute(projectRoot), 'modernize');
}

/**
 * Path of a run's receipt.
 *
 * @param projectRoot - Project root.
 * @param runId - Run id.
 * @returns Absolute receipt path.
 */
export function modernizeReceiptPath(projectRoot: string, runId: string): string {
  return join(modernizeDir(projectRoot), `${runId}.json`);
}

/**
 * Path of a run's write-ahead step journal.
 *
 * @param projectRoot - Project root.
 * @param runId - Run id.
 * @returns Absolute journal path.
 */
export function journalPath(projectRoot: string, runId: string): string {
  return join(modernizeDir(projectRoot), `${runId}.ops.jsonl`);
}

/** Path of a backed-up blob for a run. */
function backupPath(projectRoot: string, runId: string, sha: string): string {
  return join(modernizeDir(projectRoot), runId, sha);
}

/** Copy text into the run's backup folder, keyed by its sha, and confirm it reads back. */
async function backup(projectRoot: string, runId: string, text: string): Promise<string> {
  const sha = sha256(text);
  const path = backupPath(projectRoot, runId, sha);
  if (!existsSync(path)) await writeFileAtomic({ path, content: text });
  if (sha256(readFileSync(path, 'utf-8')) !== sha) {
    // @sync-invariant none:local-only a backup that does not read back is refused before the step it guards
    throw new DocsModernizeBlobError(`backup of ${sha} did not read back intact`);
  }
  return sha;
}

/**
 * Whether two spellings of a path name one directory entry: a case-only
 * rename on a case-insensitive filesystem, where `ADR-1.md` and `adr-1.md`
 * are the same file (T14610).
 *
 * The paths must differ only in case and resolve, without following links
 * (`lstat`), to the same device and inode. A symlink has its own inode, and a
 * hard link has a name that differs by more than case, so neither counts as
 * the file it points at and a non-survivor link is still removed (T14631).
 */
function sameFile(a: string, b: string): boolean {
  if (a.toLowerCase() !== b.toLowerCase()) return false;
  try {
    const x = lstatSync(a);
    const y = lstatSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

/** Remove now-empty folders from `dir` up to (not including) `root`. */
function pruneEmptyDirs(root: string, dir: string): void {
  let current = dir;
  while (current.startsWith(root) && current !== root) {
    if (!existsSync(current) || readdirSync(current).length > 0) return;
    rmdirSync(current);
    current = dirname(current);
  }
}

/** Canonical JSON of a plan, for the receipt's plan hash. */
function planHash(plan: DocsModernizePlan): string {
  return sha256(JSON.stringify(plan.rows));
}

/**
 * A fresh, unused slug for a superseded file: `<plan slug>-superseded[-n]`.
 * Built from the plan's slug, never the old file name, so it follows the
 * naming rule and `cleo docs fetch` resolves it (T14185).
 */
async function legacySlug(
  row: DocsModernizePlanRow,
  projectRoot: string,
  used: Set<string>,
): Promise<string> {
  const store = createAttachmentStore();
  const base = row.slug;
  let slug = `${base}-superseded`;
  let n = 2;
  while (used.has(slug) || (await store.findBySlug(slug, projectRoot)) !== null) {
    slug = `${base}-superseded-${n}`;
    n += 1;
  }
  used.add(slug);
  return slug;
}

/** Store text, optionally under a slug, for `ownerId`; returns the attachment id. */
async function storeText(
  text: string,
  path: string,
  slug: string | undefined,
  kind: string,
  ownerId: string,
  projectRoot: string,
): Promise<string> {
  const bytes = Buffer.from(text, 'utf-8');
  const attachment: Omit<BlobAttachment, 'sha256'> = {
    kind: 'blob',
    storageKey: '', // computed by AttachmentStore.put
    mime: path.endsWith('.txt') ? 'text/plain' : 'text/markdown',
    size: bytes.byteLength,
  };
  const meta = await createAttachmentStore().put(
    bytes,
    attachment,
    IMPORT_OWNER_TYPE,
    ownerId,
    MODERNIZE_ACTOR,
    projectRoot,
    { ...(slug ? { slug } : {}), type: kind, skipGraphRebuild: true },
  );
  return meta.id;
}

/** The owner a row's store ref goes to: its first task id, else the project sentinel. */
function ownerOf(row: DocsModernizePlanRow): string {
  return row.ownerTasks.find((id) => id.startsWith('T')) ?? IMPORT_PROJECT_OWNER_ID;
}

/**
 * Refuse unless the root is a git checkout with no uncommitted changes, so
 * the moves land as one reviewable diff. Fails closed: a git error refuses.
 */
function assertCleanTree(root: string, paths: readonly string[] = ['.']): void {
  let status: string;
  try {
    status = execFileSync(
      'git',
      ['status', '--porcelain', '--', ...paths],
      boundedExecOptions({
        cwd: root,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
  } catch {
    // @sync-invariant none:input-shape a root git cannot vouch for is refused before any write; --allow-dirty overrides
    throw new DocsModernizeDirtyError(
      `${root} is not a git checkout git could read; pass --allow-dirty to apply anyway`,
    );
  }
  if (status.trim() !== '') {
    // @sync-invariant none:input-shape a dirty modernize root is refused before any write
    throw new DocsModernizeDirtyError(
      `${root} has uncommitted changes; commit or stash them so the modernize moves land as one diff`,
    );
  }
}

/** The `links-to` targets leaving a slug now. */
async function linkTargets(slug: string, projectRoot: string): Promise<string[]> {
  const { getDocsWikilinks } = await import('../wikilinks.js');
  const edges = await getDocsWikilinks(slug, { direction: 'out', projectRoot });
  return edges.filter((e) => e.relation === 'links-to').map((e) => e.toSlug);
}

/** Append one line and fsync it, so a journal entry survives a crash right after. */
function appendDurable(path: string, line: string): void {
  const fd = openSync(path, 'a');
  try {
    writeSync(fd, line);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Write-ahead journal of one run's steps (`<runId>.ops.jsonl`). */
export class StepJournal {
  private readonly ops: DocsModernizeReceiptOp[] = [];

  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  /** Append a step as `pending` before it acts; returns its index. */
  begin(op: Partial<DocsModernizeReceiptOp> & Pick<DocsModernizeReceiptOp, 'op'>): number {
    const full: DocsModernizeReceiptOp = {
      state: 'pending',
      slug: null,
      path: null,
      target: null,
      attachmentId: null,
      ownerId: null,
      beforeSha256: null,
      afterSha256: null,
      ...op,
    };
    this.ops.push(full);
    const i = this.ops.length - 1;
    appendDurable(this.path, `${JSON.stringify({ i, ...full })}\n`);
    return i;
  }

  /** Move one verified registry row, retaining its old name for existing links. */
  async reslug(
    projectRoot: string,
    attachmentId: string,
    slug: string,
    target: string,
  ): Promise<void> {
    const { renameDocSlug } = await import('../slug-rename.js');
    const i = this.begin({ op: 'reslug', attachmentId, slug, target });
    await renameDocSlug(projectRoot, {
      oldSlug: slug,
      newSlug: target,
      expectedAttachmentId: attachmentId,
      authorAgentId: MODERNIZE_ACTOR,
      reason: 'modernize',
    });
    this.done(i);
  }

  /** Mark a step `done`, with anything learned while acting. */
  done(i: number, patch: Partial<DocsModernizeReceiptOp> = {}): void {
    const current = this.ops[i];
    if (!current) return;
    const next: DocsModernizeReceiptOp = { ...current, ...patch, state: 'done' };
    this.ops[i] = next;
    appendDurable(this.path, `${JSON.stringify({ i, ...next })}\n`);
  }

  /** Every step so far. */
  list(): DocsModernizeReceiptOp[] {
    return [...this.ops];
  }
}

/**
 * Execute a modernize plan, journaling every step ahead of it.
 *
 * @param options - Plan, project root and clock.
 * @returns The finished receipt.
 * @throws DocsModernizeStaleError when a planned file is missing or changed.
 * @throws DocsModernizeDirtyError when a `tree` run cannot prove a clean checkout.
 * @throws DocsModernizeBlobError when bytes cannot be confirmed or backed up.
 */
export async function applyDocsModernize(
  options: ApplyDocsModernizeOptions,
): Promise<DocsModernizeReceipt> {
  const { plan, projectRoot } = options;
  const root = plan.root;
  const tree = plan.mode !== 'store-only';
  assertPlanPaths(plan, projectRoot, options.checkoutRoot);
  assertPlanConsistent(plan);
  if (tree && !options.allowDirty) {
    assertCleanTree(root);
    // Repo-base files outside the root must be committed too (T14196).
    const repoPaths = (plan.linkFixes ?? []).filter((f) => f.base === 'repo').map((f) => f.path);
    if (plan.repoRoot && repoPaths.length > 0)
      assertCleanTree(plan.repoRoot, [...new Set(repoPaths)]);
  }
  const texts = new Map<string, string>();
  for (const row of plan.rows) {
    const abs = safeJoin(root, row.path);
    const text = existsSync(abs) ? readFileSync(abs, 'utf-8') : null;
    if (text === null || sha256(text) !== row.sha256) {
      // @sync-invariant none:input-shape the plan no longer matches the tree; refused before any write
      throw new DocsModernizeStaleError(
        `${row.path} changed since the plan was made; re-run cleo docs modernize --dry-run`,
      );
    }
    texts.set(row.path, text);
  }
  // Files the plan does not scan but re-points links in (T14194): checked
  // against their planned bytes now, edited on disk only, never stored.
  // Repo-base files (T14196) sit outside the root, under the plan's repoRoot.
  const outOfScope = new Map<
    string,
    { base: 'repo' | undefined; path: string; text: string; fixes: DocsModernizeLinkFix[] }
  >();
  const baseDir = (base: 'repo' | undefined): string =>
    base === 'repo' ? (plan.repoRoot ?? root) : root;
  for (const fix of plan.linkFixes ?? []) {
    if (fix.base !== 'repo' && texts.has(fix.path)) continue;
    const key = `${fix.base ?? 'root'}:${fix.path}`;
    let entry = outOfScope.get(key);
    if (!entry) {
      const abs = safeJoin(baseDir(fix.base), fix.path);
      const text = existsSync(abs) ? readFileSync(abs, 'utf-8') : null;
      if (text === null || sha256(text) !== fix.sha256) {
        // @sync-invariant none:input-shape the plan no longer matches the tree; refused before any write
        throw new DocsModernizeStaleError(
          `${fix.path} changed since the plan was made; re-run cleo docs modernize --dry-run`,
        );
      }
      entry = { base: fix.base, path: fix.path, text, fixes: [] };
      outOfScope.set(key, entry);
    }
    entry.fixes.push(fix);
  }

  const started = options.now?.() ?? new Date();
  const stamp = started.toISOString().replace(/[-:.]/g, '').replace('T', '-').slice(0, 15);
  const runId = `dm-${stamp}-${sha256(plan.generatedAt + root).slice(0, 6)}`;
  const journal = new StepJournal(journalPath(projectRoot, runId));
  const blobs: { path: string; sha256: string }[] = [];
  const moves: { from: string; to: string }[] = [];
  const deleted: string[] = [];
  const receipt = (edgeCount: number): DocsModernizeReceipt => ({
    runId,
    root,
    appliedAt: started.toISOString(),
    planSha256: planHash(plan),
    ops: journal.list(),
    edgeCount,
    rolledBackAt: null,
    blobs: [...blobs],
    moves: [...moves],
    deleted: [...deleted],
    ...(plan.repoRoot ? { repoRoot: plan.repoRoot } : {}),
  });
  const save = async (edgeCount = 0): Promise<void> => {
    await writeFileAtomic({
      path: modernizeReceiptPath(projectRoot, runId),
      content: `${JSON.stringify(receipt(edgeCount), null, 2)}\n`,
    });
  };

  // Pass 0 — every scanned file's bytes, hash-verified in the blob store.
  const cleoDir = getCleoDirAbsolute(projectRoot);
  for (const row of plan.rows) {
    const outcome = await backfillBlobStoreBytes(cleoDir, row.sha256, safeJoin(root, row.path));
    if (outcome !== 'written' && outcome !== 'present') {
      // @sync-invariant none:local-only the blob store copy is a local prerequisite; nothing synced was written
      throw new DocsModernizeBlobError(
        `${row.path}: bytes could not be confirmed in the blob store (${outcome}); nothing was removed`,
      );
    }
    blobs.push({ path: row.path, sha256: row.sha256 });
  }
  await save();

  const store = createAttachmentStore();
  const { rebuildDocsWikilinks, syncDocBodyWikilinks } = await import('../wikilinks.js');
  let edgeCount = 0;
  try {
    if (!tree) {
      // Store-only: every file becomes a task-owned, slugless doc; the folder stays.
      for (const row of plan.rows) {
        const ownerId = ownerOf(row);
        const stored = await store.getMetadata(row.sha256, projectRoot);
        const refs = stored ? await store.listRefs(stored.id, projectRoot) : [];
        if (refs.some((r) => r.ownerType === IMPORT_OWNER_TYPE && r.ownerId === ownerId)) continue;
        const i = journal.begin({ op: 'ingest', path: row.path, ownerId, afterSha256: row.sha256 });
        if (stored) {
          // Already a doc: link it to the task, leave its kind and slug alone.
          await store.ref(stored.id, IMPORT_OWNER_TYPE, ownerId, MODERNIZE_ACTOR, projectRoot);
          journal.done(i, { attachmentId: stored.id });
        } else {
          const text = texts.get(row.path) ?? '';
          const attachmentId = await storeText(
            text,
            row.path,
            undefined,
            row.kind,
            ownerId,
            projectRoot,
          );
          journal.done(i, { attachmentId });
        }
      }
    } else {
      // Pass 1 — bodies.
      const survivors = plan.rows.filter(
        (r) => r.disposition === 'keep' || r.disposition === 'rename',
      );
      const slugByPath = new Map(plan.rows.map((r) => [r.path, r.slug]));
      // Old names → final slug for existing [[wikilinks]]: the path without its
      // extension always; the bare file name only when no other file shares it.
      const slugRename = new Map<string, string>();
      const baseCount = new Map<string, number>();
      for (const row of plan.rows) {
        const base = normalizeSlug((row.path.split('/').pop() ?? '').replace(/\.[^.]+$/, ''));
        baseCount.set(base, (baseCount.get(base) ?? 0) + 1);
      }
      for (const row of plan.rows) {
        const noExt = row.path.replace(/\.[^.]+$/, '');
        if (noExt !== row.slug) slugRename.set(noExt, row.slug);
        const base = normalizeSlug((row.path.split('/').pop() ?? '').replace(/\.[^.]+$/, ''));
        if (base && base !== row.slug && baseCount.get(base) === 1) slugRename.set(base, row.slug);
      }
      const survivorBySlug = new Map(survivors.map((r) => [r.slug, r]));
      const finalPathOf = finalPaths(plan.rows);
      // The resolvable slug each merged or deleted file is stored and cited
      // under: its existing doc's slug, or a fresh legacy slug (never a
      // folder-prefixed path id, T14185).
      const usedSlugs = new Set(plan.rows.map((r) => r.slug));
      const foldSlug = new Map<string, string>();
      for (const row of plan.rows) {
        if (row.disposition !== 'merge-into' && row.disposition !== 'delete') continue;
        const stored = await store.getMetadata(row.sha256, projectRoot);
        if (stored) {
          const slug = (await store.getExtras(stored.id, projectRoot))?.slug;
          foldSlug.set(row.path, slug ?? row.target ?? row.slug);
        } else {
          foldSlug.set(row.path, await legacySlug(row, projectRoot, usedSlugs));
        }
      }
      const cite = (slug: string): string => (options.wikilinks ? `[[${slug}]]` : `\`${slug}\``);
      // A keep-marked file gets only the plan's `link-fix` hrefs on disk
      // (T14185); its folds live in the store doc only.
      const keepPaths = new Set(
        survivors.filter((r) => r.disposition === 'keep').map((r) => r.path),
      );
      const storeBodies = new Map<string, string>();
      const bodies = new Map<string, string>();
      for (const row of survivors) {
        const original = texts.get(row.path) ?? '';
        let body = original;
        for (const dup of plan.rows) {
          if (dup.disposition === 'merge-into' && dup.target === row.slug) {
            body = mergeDocBodies(
              body,
              texts.get(dup.path) ?? '',
              cite(foldSlug.get(dup.path) ?? row.slug),
            );
          }
        }
        if (options.wikilinks) body = rewriteDocLinks(body, row.path, slugByPath);
        body = repointMarkdownLinks(body, row.path, row.target ?? row.path, finalPathOf);
        body = renameWikilinks(body, slugRename);
        storeBodies.set(row.path, body);
        bodies.set(
          row.path,
          keepPaths.has(row.path)
            ? applyLinkFixes(
                original,
                (plan.linkFixes ?? []).filter((f) => f.path === row.path),
              )
            : body,
        );
      }

      // Pass 2 — store.
      for (const row of survivors) {
        const body = storeBodies.get(row.path) ?? '';
        const existing = await store.findBySlug(row.slug, projectRoot);
        if (existing && existing.metadata.sha256 === sha256(body)) continue;
        if (existing) {
          // Update before create, as a merge: the stored doc keeps all of its content.
          const before = await store.get(existing.metadata.sha256, projectRoot);
          if (!before) {
            // @sync-invariant none:local-only the stored doc's bytes are unreadable, so the step could not be undone; refused before it acts
            throw new DocsModernizeBlobError(
              `stored doc ${row.slug} has no readable bytes to back up; refusing to update it (roll back with --rollback ${runId})`,
            );
          }
          const storedText = before.bytes.toString('utf-8');
          const merged = mergeDocBodies(storedText, body, cite(row.slug));
          storeBodies.set(row.path, merged);
          if (!keepPaths.has(row.path)) bodies.set(row.path, merged);
          if (merged === storedText) continue;
          if ((await store.getMetadata(sha256(merged), projectRoot)) !== null) continue;
          const beforeSha = await backup(projectRoot, runId, storedText);
          const i = journal.begin({
            op: 'merge',
            slug: row.slug,
            path: row.path,
            beforeSha256: beforeSha,
            afterSha256: sha256(merged),
            prior: {
              previousAttachmentId: existing.metadata.id,
              newAttachmentId: null,
              linkTargets: await linkTargets(row.slug, projectRoot),
            },
          });
          await save();
          const { updateDocBySlug } = await import('../docs-update.js');
          const updated = await updateDocBySlug(projectRoot, {
            slug: row.slug,
            content: merged,
            message: `cleo docs modernize: ${row.path}`,
            attachedBy: MODERNIZE_ACTOR,
          });
          if (!updated.ok) {
            // @sync-invariant none:input-shape the docs update path refused the merged body; the journal holds every earlier step for rollback
            throw new DocsModernizeReceiptError(
              `update of ${row.slug} failed (${updated.error.code}): ${updated.error.message}; roll back with --rollback ${runId}`,
            );
          }
          journal.done(i, {
            attachmentId: updated.result.attachmentId,
            prior: {
              previousAttachmentId: updated.result.previousAttachmentId,
              newAttachmentId: updated.result.attachmentId,
              linkTargets: journal.list()[i]?.prior?.linkTargets ?? [],
            },
          });
          continue;
        }
        const ownerId = ownerOf(row);
        const stored = await store.getMetadata(sha256(body), projectRoot);
        if (stored) {
          // A matching payload may be a historical version, or belong to another owner.
          const slug = (await store.getExtras(stored.id, projectRoot))?.slug;
          const current = slug ? await store.findBySlug(slug, projectRoot) : null;
          const refs = await store.listRefs(stored.id, projectRoot);
          if (
            !slug ||
            current?.slug !== slug ||
            current.metadata.id !== stored.id ||
            current.metadata.sha256 !== stored.sha256 ||
            current.lifecycleStatus === 'superseded' ||
            !refs.some((r) => r.ownerType === IMPORT_OWNER_TYPE && r.ownerId === ownerId)
          ) {
            // @sync-invariant none:input-shape no verified live source for a planned rename
            throw new DocsModernizeStaleError(
              `Cannot bind ${row.slug} to an owned live document. Review the store plan before moving ${row.path}.`,
            );
          }
          await journal.reslug(projectRoot, stored.id, slug, row.slug);
          continue;
        }
        const i = journal.begin({
          op: 'ingest',
          slug: row.slug,
          path: row.path,
          ownerId,
          afterSha256: sha256(body),
        });
        const attachmentId = await storeText(
          body,
          row.path,
          row.slug,
          row.kind,
          ownerId,
          projectRoot,
        );
        journal.done(i, { attachmentId });
      }

      // Never retire a file or supersede its predecessor into a missing destination.
      const liveSlugs = new Map<string, string>();
      for (const row of survivors) {
        const live = await store.findBySlug(row.slug, projectRoot);
        if (!live) {
          // @sync-invariant none:local-only an unresolved survivor stops the file phase
          throw new DocsModernizeReceiptError(
            `Missing survivor ${row.slug}. Roll back with --rollback ${runId}.`,
          );
        }
        liveSlugs.set(row.slug, live.slug);
      }
      const { supersedeDoc } = await import('../supersede.js');
      for (const row of plan.rows) {
        if (row.disposition !== 'merge-into' && row.disposition !== 'delete') continue;
        const survivor = row.target ? survivorBySlug.get(row.target) : undefined;
        // Where the content went, even when no store step follows.
        const f = journal.begin({
          op: 'fold',
          path: row.path,
          target: row.target,
          beforeSha256: row.sha256,
          afterSha256: survivor ? sha256(storeBodies.get(survivor.path) ?? '') : null,
        });
        journal.done(f);
        const stored = await store.getMetadata(row.sha256, projectRoot);
        let oldSlug: string | null;
        if (stored) {
          // Already a doc: supersede it under its own slug, unless it is the survivor itself.
          oldSlug = (await store.getExtras(stored.id, projectRoot))?.slug ?? null;
          if (!oldSlug || oldSlug === row.target) continue;
        } else {
          // Stored even without a survivor in the store, so the slug its fold
          // heading cites always resolves (T14185).
          oldSlug = foldSlug.get(row.path) ?? (await legacySlug(row, projectRoot, usedSlugs));
          const ownerId = ownerOf(row);
          const i = journal.begin({
            op: 'ingest',
            slug: oldSlug,
            path: row.path,
            ownerId,
            afterSha256: row.sha256,
          });
          const attachmentId = await storeText(
            texts.get(row.path) ?? '',
            row.path,
            oldSlug,
            row.kind,
            ownerId,
            projectRoot,
          );
          journal.done(i, { attachmentId });
        }
        const target = row.target && liveSlugs.get(row.target);
        if (!target || target === oldSlug) continue;
        const prior = await readSupersessionPrior(projectRoot, oldSlug, target);
        const s = journal.begin({
          op: 'supersede',
          slug: oldSlug,
          target,
          ...(prior ? { prior } : {}),
        });
        await supersedeDoc(projectRoot, {
          oldSlug,
          newSlug: target,
          reason: `cleo docs modernize ${runId}: ${row.reasons.at(-1) ?? row.disposition}`,
        });
        journal.done(s);
      }
      await save();

      // Pass 3 — files.
      for (const row of survivors) {
        const body = bodies.get(row.path) ?? '';
        const target = row.target ?? row.path;
        const abs = safeJoin(root, target);
        const from = safeJoin(root, row.path);
        if (target !== row.path && sameFile(from, abs)) {
          // Both names are one file (a case-only rename on a case-insensitive
          // filesystem): a write would land under the old name, which the
          // removal below would then delete. Remove the old name first so the
          // write creates the new one (T14610).
          const beforeSha = await backup(projectRoot, runId, texts.get(row.path) ?? '');
          const r = journal.begin({ op: 'remove-file', path: row.path, beforeSha256: beforeSha });
          rmSync(from);
          journal.done(r);
        }
        const before = existsSync(abs) ? readFileSync(abs, 'utf-8') : null;
        if (before !== body) {
          const beforeSha = before === null ? null : await backup(projectRoot, runId, before);
          await backup(projectRoot, runId, body);
          const i = journal.begin({
            op: 'write-file',
            path: target,
            beforeSha256: beforeSha,
            afterSha256: sha256(body),
          });
          await writeFileAtomic({ path: abs, content: body });
          journal.done(i);
        }
        if (target !== row.path) moves.push({ from: row.path, to: target });
      }
      for (const { base, path, text, fixes } of outOfScope.values()) {
        const body = applyLinkFixes(text, fixes);
        if (body === text) continue;
        const beforeSha = await backup(projectRoot, runId, text);
        await backup(projectRoot, runId, body);
        const i = journal.begin({
          op: 'write-file',
          path,
          beforeSha256: beforeSha,
          afterSha256: sha256(body),
          ...(base === 'repo' ? { base } : {}),
        });
        await writeFileAtomic({ path: safeJoin(baseDir(base), path), content: body });
        journal.done(i);
      }
      const kept = new Set(survivors.map((r) => r.target ?? r.path));
      // Ledger changes: a moved survivor's rows follow it; a removed merged or
      // deleted mirror's rows go, archived into the doc its content went to.
      const publicationChanges: PublicationChange[] = survivors
        .filter((r) => (r.target ?? r.path) !== r.path)
        .map((r) => ({ from: r.path, to: r.target ?? r.path, slug: r.slug }));
      const keptAbs = [...kept].map((p) => safeJoin(root, p));
      for (const row of plan.rows) {
        if (kept.has(row.path)) continue;
        const abs = safeJoin(root, row.path);
        if (!existsSync(abs)) continue;
        // A path that resolves to a kept file is that file (T14610).
        if (keptAbs.some((k) => sameFile(abs, k))) continue;
        const beforeSha = await backup(projectRoot, runId, texts.get(row.path) ?? '');
        const i = journal.begin({ op: 'remove-file', path: row.path, beforeSha256: beforeSha });
        rmSync(abs);
        journal.done(i);
        if (row.disposition === 'merge-into' || row.disposition === 'delete') {
          deleted.push(row.path);
          publicationChanges.push({
            from: row.path,
            to: null,
            slug: row.target ?? foldSlug.get(row.path) ?? null,
          });
        }
        pruneEmptyDirs(root, dirname(abs));
      }
      await save();
      await movePublications(
        journal,
        projectRoot,
        options.checkoutRoot ?? projectRoot,
        root,
        publicationChanges,
      );
      await save();

      // Pass 4 — graph: wikilinks and relative markdown links both become
      // `links-to` edges, so the graph holds in either link mode (T14185).
      const slugByFinalPath = new Map(survivors.map((r) => [r.target ?? r.path, r.slug]));
      for (const row of survivors) {
        const body = storeBodies.get(row.path) ?? '';
        const targets = linkedSlugs(
          body,
          row.target ?? row.path,
          slugByFinalPath,
          extractWikilinkTargets(body),
        ).filter((slug) => slug !== row.slug);
        const priorTargets = await linkTargets(row.slug, projectRoot);
        const i = journal.begin({
          op: 'link',
          slug: row.slug,
          prior: { linkTargets: priorTargets },
        });
        await syncDocBodyWikilinks(row.slug, targets, { projectRoot });
        journal.done(i);
      }
    }
  } finally {
    ({ edgeCount } = await rebuildDocsWikilinks({ projectRoot }));
    await save(edgeCount);
  }
  return receipt(edgeCount);
}

/** Natural key of a `docs_publications` row. */
function publicationKey(row: {
  readonly ownerId: string;
  readonly blobName: string;
  readonly publishedPath: string;
}): string {
  return JSON.stringify([row.ownerId, row.blobName, row.publishedPath]);
}

/**
 * One ledger change of a tree run: the mirror at `from` moved to `to`, or was
 * removed (`to` null); `slug` is the doc its content now lives in, where a
 * row's last-referenced blob is archived (T14631).
 */
interface PublicationChange {
  readonly from: string;
  readonly to: string | null;
  readonly slug: string | null;
}

/**
 * Re-point every `docs_publications` row whose mirror a tree run moved at the
 * file's new path (T14610), and remove every row whose mirror it merged into
 * another doc or deleted (T14631), journaling each as `move-publication` with
 * the full row so a rollback restores it exactly.
 *
 * A moved row keeps its form (an absolute path stays absolute, a relative one
 * stays relative to the root it resolved against) and its `publishedAt`. A row
 * already at the new path is kept as it was: the moved row is dropped rather
 * than overwriting it, and a rollback leaves it in place (T14631).
 *
 * A dropped row may be the last reference to its blob (a drifted mirror,
 * ADR-076 / T14632). The docs doctor's protection set and archive route decide
 * it: a blob no attachments row, conduit version or surviving ledger row holds
 * is first imported as a prior version of the change's doc; when that doc is
 * not adopted or the bytes are not local, the row is kept and a warning names
 * the doctor's named-target archive (`--publication <path> --archive-into
 * <slug>`, T14651) that repairs it.
 */
async function movePublications(
  journal: StepJournal,
  projectRoot: string,
  checkoutRoot: string,
  root: string,
  changes: readonly PublicationChange[],
): Promise<void> {
  if (changes.length === 0) return;
  const { resolvePublishedMirror } = await import('../docs-ops.js');
  const { buildLedgerArchive, docsDoctorArchiveCommand, importLedgerArchive, readBlobHolderShas } =
    await import('../doctor.js');
  const ledger = await readDocsPublications(projectRoot);
  const present = new Map(ledger.map((r) => [publicationKey(r), r]));
  let holders: Set<string> | undefined;
  const heldElsewhere = async (pub: DocsPublicationRecord): Promise<boolean> => {
    holders ??= await readBlobHolderShas(projectRoot);
    if (holders.has(pub.lastBlobSha)) return true;
    const self = publicationKey(pub);
    for (const [k, row] of present) {
      if (k !== self && row.lastBlobSha === pub.lastBlobSha) return true;
    }
    return false;
  };
  for (const { from, to, slug } of changes) {
    const fromAbs = safeJoin(root, from);
    for (const pub of ledger) {
      if (!present.has(publicationKey(pub))) continue;
      if (resolvePublishedMirror(projectRoot, checkoutRoot, pub.publishedPath) !== fromAbs) {
        continue;
      }
      let toPath: string | null = null;
      if (to !== null) {
        const toAbs = safeJoin(root, to);
        const base =
          resolve(checkoutRoot, pub.publishedPath) === fromAbs ? checkoutRoot : projectRoot;
        toPath = isAbsolute(pub.publishedPath) ? toAbs : relative(base, toAbs).split(sep).join('/');
      }
      const moved = toPath === null ? null : { ...pub, publishedPath: toPath };
      const targetExisted = moved !== null && present.has(publicationKey(moved));
      let archive: LedgerArchive | null = null;
      if ((moved === null || targetExisted) && !(await heldElsewhere(pub))) {
        const built = slug ? await buildLedgerArchive(projectRoot, slug, pub.lastBlobSha) : null;
        if (built === null || built === 'unadopted') {
          // T14651: name the doctor's named-target archive, the one route that
          // repairs a row with no in-sync sibling; it runs once the removal is
          // committed (the doctor prunes only a row proven gone).
          const repair = docsDoctorArchiveCommand(pub.publishedPath, slug ?? 'SLUG');
          const why = !slug
            ? 'no doc holds its content; replace SLUG with the doc that should keep it'
            : built === 'unadopted'
              ? `'${slug}' has no conduit history yet: adopt it with cleo docs migrate first`
              : `its bytes are not in this device's blob store: run the repair on a device that holds them`;
          pushWarning({
            // @sync-invariant none:local-only the warning reports a ledger row modernize kept; it rejects nothing and writes nothing
            code: 'W_DOCS_MODERNIZE_PUBLICATION_KEPT',
            message:
              `kept the docs_publications row ${pub.publishedPath} (owner ${pub.ownerId}, blob ${pub.blobName}): ` +
              `it is the only reference to blob ${pub.lastBlobSha.slice(0, 12)}…, which could not be archived (${why}). ` +
              `Commit the tree change, then run ${repair} to archive the blob, and run it again to prune the row`,
          });
          continue;
        }
        archive = built;
      }
      const i = journal.begin({
        op: 'move-publication',
        path: from,
        target: to,
        ownerId: pub.ownerId,
        prior: {
          publication: {
            blobName: pub.blobName,
            fromPath: pub.publishedPath,
            toPath,
            lastBlobSha: pub.lastBlobSha,
            publishedAt: pub.publishedAt,
            targetExisted,
            ...(archive ? { archivedInto: archive.slug } : {}),
          },
        },
      });
      if (archive) {
        await importLedgerArchive(projectRoot, pub, archive, {
          agentId: MODERNIZE_ACTOR,
          changeSummary: `archived by cleo docs modernize from ledger row ${pub.publishedPath} (owner ${pub.ownerId}, blob ${pub.blobName})`,
        });
        holders?.add(pub.lastBlobSha);
      }
      if (moved !== null && !targetExisted) {
        await insertDocsPublication(projectRoot, moved);
        present.set(publicationKey(moved), moved);
      }
      await deleteDocsPublication(projectRoot, pub);
      present.delete(publicationKey(pub));
      journal.done(i);
    }
  }
}

/** Fold a step journal into the latest state of each step. */
function readJournal(projectRoot: string, runId: string): DocsModernizeReceiptOp[] | null {
  const path = journalPath(projectRoot, runId);
  if (!existsSync(path)) return null;
  const ops: DocsModernizeReceiptOp[] = [];
  const lines = readFileSync(path, 'utf-8')
    .split('\n')
    .filter((l) => l.trim() !== '');
  for (const [n, line] of lines.entries()) {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      // A crash mid-append tears only the last line: that step never acted
      // past its `pending` write, so it is skipped. A torn line anywhere
      // else means the journal itself is damaged.
      if (n === lines.length - 1) continue;
      // @sync-invariant none:local-only a corrupt journal line stops the rollback before any step
      throw new DocsModernizeReceiptError(`journal ${runId} line ${n + 1} is not JSON`);
    }
    const parsed = docsModernizeJournalLineSchema.safeParse(json);
    if (!parsed.success) {
      // @sync-invariant none:local-only a corrupt journal line stops the rollback before any step
      throw new DocsModernizeReceiptError(
        `journal ${runId} has a malformed line: ${parsed.error.message}`,
      );
    }
    const { i, ...op } = parsed.data;
    ops[i] = op;
  }
  return ops.filter((op): op is DocsModernizeReceiptOp => op !== undefined);
}

/**
 * Read a run's receipt, with its steps taken from the write-ahead journal
 * (which records steps the receipt file may not have caught up with).
 *
 * @param projectRoot - Project root.
 * @param runId - Run id.
 * @param checkoutRoot - The invoking checkout the run's root may sit in (T14188).
 * @returns The receipt.
 * @throws DocsModernizeReceiptError when it does not exist.
 */
export function readDocsModernizeReceipt(
  projectRoot: string,
  runId: string,
  checkoutRoot: string = projectRoot,
): DocsModernizeReceipt {
  const path = modernizeReceiptPath(projectRoot, runId);
  if (!/^dm-[\w-]+$/.test(runId) || !existsSync(path)) {
    // @sync-invariant none:input-shape an unknown run id is refused before any write
    throw new DocsModernizeReceiptError(`no modernize receipt ${runId} under .cleo/modernize/`);
  }
  const receipt = parseModernizeReceipt(readFileSync(path, 'utf-8'), projectRoot, checkoutRoot);
  const ops = readJournal(projectRoot, runId);
  return ops ? { ...receipt, ops } : receipt;
}

/**
 * Reverse an apply run from its journal, newest step first. Each reversed
 * step is journaled, so a rollback that stops part-way resumes on retry.
 *
 * @param projectRoot - Project root.
 * @param runId - Run id from the apply receipt.
 * @param now - Clock override (tests).
 * @param checkoutRoot - The invoking checkout the run's root may sit in (T14188).
 * @returns The receipt, now stamped `rolledBackAt`.
 * @throws DocsModernizeReceiptError when the receipt is missing, already
 *   rolled back, or a file was edited after the apply.
 */
export async function rollbackDocsModernize(
  projectRoot: string,
  runId: string,
  now: () => Date = () => new Date(),
  checkoutRoot: string = projectRoot,
): Promise<DocsModernizeReceipt> {
  const receipt = readDocsModernizeReceipt(projectRoot, runId, checkoutRoot);
  if (receipt.rolledBackAt) {
    // @sync-invariant none:input-shape a run is rolled back once; the second request is refused before any write
    throw new DocsModernizeReceiptError(
      `${runId} was already rolled back at ${receipt.rolledBackAt}`,
    );
  }
  const store = createAttachmentStore();
  const readBackup = (sha: string): string => {
    const path = backupPath(projectRoot, runId, sha);
    if (!existsSync(path)) {
      // @sync-invariant none:local-only a missing backup stops the rollback before it overwrites anything
      throw new DocsModernizeReceiptError(`backup ${sha} of ${runId} is missing`);
    }
    return readFileSync(path, 'utf-8');
  };
  const { syncDocBodyWikilinks, rebuildDocsWikilinks } = await import('../wikilinks.js');
  const journal = journalPath(projectRoot, runId);
  const ops = receipt.ops;
  let edgeCount = receipt.edgeCount;

  try {
    for (let i = ops.length - 1; i >= 0; i -= 1) {
      const op = ops[i];
      if (!op || op.state === 'reversed') continue;
      const prior: DocsModernizeOpPrior = op.prior ?? {};
      switch (op.op) {
        case 'remove-file':
        case 'write-file': {
          if (!op.path) break;
          const base = op.base === 'repo' ? (receipt.repoRoot ?? receipt.root) : receipt.root;
          const abs = safeJoin(base, op.path);
          const current = existsSync(abs) ? sha256(readFileSync(abs, 'utf-8')) : null;
          const expected = op.op === 'write-file' ? op.afterSha256 : null;
          const restored = op.beforeSha256;
          if (current !== expected && current !== restored && op.state === 'done') {
            // @sync-invariant none:local-only a file edited after the apply is never overwritten; rollback stops for the owner
            throw new DocsModernizeReceiptError(
              `${op.path} was changed after the modernize run; resolve it by hand, then re-run --rollback ${runId}`,
            );
          }
          if (restored) {
            mkdirSync(dirname(abs), { recursive: true });
            await writeFileAtomic({ path: abs, content: readBackup(restored) });
          } else if (existsSync(abs)) {
            rmSync(abs);
            pruneEmptyDirs(base, dirname(abs));
          }
          break;
        }
        case 'link':
          if (op.slug)
            await syncDocBodyWikilinks(op.slug, prior.linkTargets ?? [], { projectRoot });
          break;
        case 'supersede':
          if (op.slug && op.target && op.prior) {
            const undone = await restoreSupersession(projectRoot, op.slug, op.target, op.prior);
            if (undone === 'kept') {
              pushWarning({
                // @sync-invariant docs.lifecycle.transitions the rollback keeps a landed supersession (superseded is final on every replica); nothing is rejected
                code: 'W_DOCS_MODERNIZE_SUPERSESSION_KEPT',
                message:
                  `${op.slug} stays superseded by ${op.target}: superseded is final on every replica, so the rollback ` +
                  `cannot undo it. To make ${op.slug} current again, add it as a new doc and supersede ${op.target} with it.`,
              });
            }
          }
          break;
        case 'merge': {
          if (!op.slug || !prior.previousAttachmentId) break;
          // A merge journaled `pending` may still have committed: the slug
          // then sits on a row other than the one it started on.
          const live = await store.findBySlug(op.slug, projectRoot);
          if (!live || live.metadata.id === prior.previousAttachmentId) break; // never committed
          // Revert only the row this run wrote: the one journaled as `done`,
          // or (for a `pending` merge that committed) the row holding exactly
          // the merged bytes. Anything else is a later writer's edit.
          const ours = prior.newAttachmentId
            ? live.metadata.id === prior.newAttachmentId
            : live.metadata.sha256 === op.afterSha256;
          if (!ours) {
            // @sync-invariant none:local-only a doc another writer updated after the run is never reverted over their edit
            throw new DocsModernizeReceiptError(
              `${op.slug} was updated after the modernize run; revert it by hand, then re-run --rollback ${runId}`,
            );
          }
          await revertDocUpdate(projectRoot, op.slug, {
            ...prior,
            newAttachmentId: live.metadata.id,
          });
          break;
        }
        case 'ingest': {
          const owner = op.ownerId ?? IMPORT_PROJECT_OWNER_ID;
          const id =
            op.attachmentId ??
            (op.afterSha256
              ? (await store.getMetadata(op.afterSha256, projectRoot))?.id
              : undefined);
          if (!id) break;
          const refs = await store.listRefs(id, projectRoot);
          if (refs.some((r) => r.ownerType === IMPORT_OWNER_TYPE && r.ownerId === owner)) {
            await store.deref(id, IMPORT_OWNER_TYPE, owner, projectRoot);
          }
          break;
        }
        case 'fold':
          break;
        case 'move-publication': {
          const pub = prior.publication;
          if (!op.ownerId || !pub) break;
          // Both writes are idempotent, so a pending step is reversed the same way.
          const fromRow = {
            ownerId: op.ownerId,
            blobName: pub.blobName,
            publishedPath: pub.fromPath,
            lastBlobSha: pub.lastBlobSha,
          };
          if (pub.publishedAt !== undefined) {
            await insertDocsPublication(projectRoot, { ...fromRow, publishedAt: pub.publishedAt });
          } else {
            // A receipt written before T14631 holds no publishedAt to restore.
            await upsertDocsPublication(projectRoot, fromRow);
          }
          // A row that sat at the new path before the run is not ours to remove.
          if (pub.toPath !== null && pub.targetExisted !== true) {
            await deleteDocsPublication(projectRoot, {
              ownerId: op.ownerId,
              blobName: pub.blobName,
              publishedPath: pub.toPath,
            });
          }
          break;
        }
        default: {
          // Store-mode steps (T14118).
          const { reverseStoreOp } = await import('./store.js');
          await reverseStoreOp(projectRoot, op);
        }
      }
      appendDurable(journal, `${JSON.stringify({ i, ...op, state: 'reversed' })}\n`);
    }
  } finally {
    ({ edgeCount } = await rebuildDocsWikilinks({ projectRoot }));
  }
  const done: DocsModernizeReceipt = {
    ...receipt,
    ops: readJournal(projectRoot, runId) ?? receipt.ops,
    edgeCount,
    rolledBackAt: now().toISOString(),
  };
  await writeFileAtomic({
    path: modernizeReceiptPath(projectRoot, runId),
    content: `${JSON.stringify(done, null, 2)}\n`,
  });
  return done;
}
