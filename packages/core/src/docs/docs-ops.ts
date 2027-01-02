/**
 * Docs ops — thin typed wrappers over llmtxt primitives.
 *
 * Each function dynamically imports from the relevant llmtxt subpath so that
 * `llmtxt` can remain an optional peer dependency (following the T1041 pattern).
 * When a primitive is unavailable the function throws a typed
 * `LLMTXT_PRIMITIVE_UNAVAILABLE` error rather than a bare module-not-found.
 *
 * Supported llmtxt subpaths used here:
 *   - `llmtxt/similarity`  — `rankBySimilarity`
 *   - `llmtxt/sdk`         — `squashPatches`, `diffVersions`, `reconstructVersion`
 *   - `llmtxt/graph`       — `buildGraph`
 *
 * @epic T1041 (llmtxt v2026.4.12 adoption)
 * @see packages/cleo/src/cli/commands/docs.ts (CLI surface)
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve as resolvePath,
  sep,
} from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { LocalFileAttachment } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  boundedExecOptions,
  computeProjectHash,
  resolveWorktreeRootForHash,
} from '@cleocode/paths';
import type { KnowledgeGraph, MessageInput } from 'llmtxt/graph';
import type { ReconstructionResult, VersionDiffSummary, VersionEntry } from 'llmtxt/sdk';
import type { SimilarityRankResult } from 'llmtxt/similarity';
import { CleoError } from '../errors.js';
import { discoveryEnv, gitDefaultBranchRefs, gitToplevel } from '../git/work-tree.js';
import { shellQuote } from '../lib/shell-quote.js';
import { pushWarning } from '../output.js';
import { getProjectRoot, resolveCleoDir, worktreeScope } from '../paths.js';
import { createAttachmentStore } from '../store/attachment-store.js';
import { type BlobListEntry, blobList, blobRead, blobReadBySha } from '../store/blob-ops.js';
import type { NodeSQLiteDatabase } from '../store/sqlite.js';
import { canonicalizePath } from '../tools/fs.js';
import { readDocsPublications, upsertDocsPublication } from './publications-store.js';
import type { DocRef } from './slug-rename.js';

// ─── Error helpers ────────────────────────────────────────────────────────────

/** Minimum llmtxt version that ships the required primitives. */
const REQUIRED_LLMTXT_VERSION = '2026.4.12';

/**
 * Throw a structured error when an llmtxt primitive cannot be imported.
 *
 * @param primitive - The import specifier that failed (e.g. `"llmtxt/similarity"`).
 * @param cause     - The original module-not-found error.
 * @throws Always throws `LLMTXT_PRIMITIVE_UNAVAILABLE` with a human-readable message.
 *
 * @internal
 */
function throwUnavailable(primitive: string, cause: unknown): never {
  const msg =
    `LLMTXT_PRIMITIVE_UNAVAILABLE: cannot import "${primitive}". ` +
    `Requires llmtxt >= ${REQUIRED_LLMTXT_VERSION}. ` +
    `Install with: pnpm add llmtxt@${REQUIRED_LLMTXT_VERSION}`;
  const err = new Error(msg);
  err.cause = cause;
  (err as Error & { code: string }).code = 'LLMTXT_PRIMITIVE_UNAVAILABLE';
  throw err;
}

// ─── Public result types ──────────────────────────────────────────────────────

/**
 * A single ranked search result from {@link searchDocs}.
 */
export interface DocsSearchHit {
  /** Attachment or candidate text identifier. */
  readonly id: string;
  /** Human-readable name (attachment filename or description). */
  readonly name: string;
  /** Normalised similarity score in [0, 1]. */
  readonly score: number;
  /** Owner entity ID that holds this attachment. */
  readonly ownerId?: string;
}

/**
 * Result returned by {@link searchDocs}.
 */
export interface DocsSearchResult {
  /** The original query string. */
  readonly query: string;
  /** Ranked hits, highest score first. */
  readonly hits: DocsSearchHit[];
}

/**
 * Result returned by {@link mergeDocs}.
 */
export interface DocsMergeResult {
  /** The merged patch text content. */
  readonly merged: string;
  /** Strategy that was applied. */
  readonly strategy: 'three-way' | 'cherry-pick' | 'multi-diff';
  /** Whether conflicts were detected during merge. */
  readonly hasConflicts: boolean;
}

/**
 * A node in the document relationship graph.
 */
export interface DocsGraphNode {
  /** Node identifier. */
  readonly id: string;
  /** Display label. */
  readonly label: string;
  /** Node type from the graph primitive. */
  readonly kind: string;
  /** Weight from the graph primitive. */
  readonly weight: number;
}

/**
 * An edge in the document relationship graph.
 */
export interface DocsGraphEdge {
  /** Source node ID. */
  readonly source: string;
  /** Target node ID. */
  readonly target: string;
  /** Edge type from the graph primitive. */
  readonly relation: string;
  /** Edge weight from the graph primitive. */
  readonly weight: number;
}

/**
 * Result returned by {@link buildDocsGraph}.
 */
export interface DocsGraphResult {
  /** Graph nodes. */
  readonly nodes: DocsGraphNode[];
  /** Graph edges. */
  readonly edges: DocsGraphEdge[];
  /** Raw KnowledgeGraph primitive output for serialisation. */
  readonly raw: KnowledgeGraph;
}

/**
 * A single ranked attachment from {@link rankDocs}.
 */
export interface DocsRankHit {
  /** Attachment SHA-256 content address. */
  readonly id: string;
  /** Human-readable name. */
  readonly name: string;
  /** Normalised relevance score. */
  readonly score: number;
}

/**
 * Result returned by {@link rankDocs}.
 */
export interface DocsRankResult {
  /** Owner entity that was ranked. */
  readonly ownerId: string;
  /** Ranked attachments, best first. */
  readonly hits: DocsRankHit[];
}

/**
 * A single version entry from {@link listDocVersions}.
 */
export interface DocsVersionEntry {
  /** Attachment ID (sha256 content address). */
  readonly attachmentId: string;
  /** File name as stored. */
  readonly name: string;
  /** Lowercase hex SHA-256 digest. */
  readonly sha256: string;
  /** Byte size. */
  readonly sizeBytes: number;
  /** IANA MIME type, when known. */
  readonly mimeType?: string;
  /** CLEO release version that wrote this version (T11181). */
  readonly ownerVersion?: string;
  /** Sequential doc version counter (T11181). */
  readonly docVersion?: number;
  /**
   * Display ordinal 1..N over the doc's version history, assigned at READ
   * time (T13727 display-ordinal ruling): rows are ordered by `created_at`
   * ascending (uid tiebreak) and the oldest row gets 1, the newest N. This
   * never repeats across the pre-/post-adoption seam the way stored
   * ordinals can. Present only on conduit-history entries (T13727 routing);
   * manifest-fallback entries carry no version sequence and omit the field.
   */
  readonly version?: number;
  /**
   * The row's stored `conduit_attachment_versions.version_number` — the
   * honest local display ordinal, which MAY repeat across the
   * pre-/post-adoption seam (backfilled head rows carry their chain
   * position while post-adoption rows keep their minted ordinals; rows are
   * append-only and never renumbered). Diagnostics only — user-facing
   * ordering uses {@link DocsVersionEntry.version}. Present only on
   * conduit-history entries.
   */
  readonly storedVersionNumber?: number;
}

/**
 * Result returned by {@link listDocVersions}.
 */
export interface DocsVersionsResult {
  /** Owner entity queried. */
  readonly ownerId: string;
  /** Optional filename filter that was applied. */
  readonly nameFilter?: string;
  /** Version entries. */
  readonly versions: DocsVersionEntry[];
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Search attachments by semantic similarity using `llmtxt/similarity.rankBySimilarity`.
 *
 * Loads all blob attachments for `ownerId` and ranks them against `query`.
 * Returns up to `limit` hits (default 10) in descending score order.
 *
 * @param query - Free-text search query.
 * @param opts  - Optional owner scope and pagination.
 * @returns Ranked search hits from highest to lowest similarity score.
 *
 * @throws `LLMTXT_PRIMITIVE_UNAVAILABLE` when `llmtxt/similarity` is not installed.
 *
 * @example
 * ```ts
 * const result = await searchDocs('authentication flow', { ownerId: 'T123', limit: 5 });
 * ```
 */
export async function searchDocs(
  query: string,
  opts?: { ownerId?: string; limit?: number; projectRoot?: string },
): Promise<DocsSearchResult> {
  let rankBySimilarity: (
    q: string,
    candidates: string[],
    options?: { method?: 'ngram' | 'shingle'; threshold?: number },
  ) => SimilarityRankResult[];

  try {
    const mod = await import('llmtxt/similarity');
    rankBySimilarity = mod.rankBySimilarity;
  } catch (cause) {
    throwUnavailable('llmtxt/similarity', cause);
  }

  const root = opts?.projectRoot ?? getProjectRoot();
  const limit = opts?.limit ?? 10;

  const blobs = opts?.ownerId ? await blobList(opts.ownerId, root).catch(() => []) : [];

  if (blobs.length === 0) {
    return { query, hits: [] };
  }

  const candidates = blobs.map((b) => b.name);
  const ranked = rankBySimilarity(query, candidates);

  const hits: DocsSearchHit[] = ranked.slice(0, limit).map((r) => {
    const blob = blobs[r.index];
    return {
      id: blob.sha256,
      name: blob.name,
      score: r.score,
      ownerId: opts?.ownerId,
    };
  });

  return { query, hits };
}

// ─── Project-wide doc search (T9647) ──────────────────────────────────────────

/**
 * A single ranked hit returned by {@link searchAllProjectDocs}.
 *
 * @task T9647
 */
export interface DocsProjectSearchHit {
  /** Attachment SHA-256 content address. */
  readonly id: string;
  /** Slug under which the doc is published, when present. */
  readonly slug: string | null;
  /** Taxonomy type (spec|adr|research|handoff|note|llm-readme), when present. */
  readonly type: string | null;
  /** Owner entity type that originally bound the attachment (e.g. `"task"`). */
  readonly ownerType: string;
  /** Owner entity ID that originally bound the attachment. */
  readonly ownerId: string;
  /** Filename / display name. */
  readonly name: string;
  /** Normalised similarity score in [0, 1]. */
  readonly score: number;
  /** Best-effort plaintext snippet centred on the first query-term match. */
  readonly snippet: string;
  /** The slug of the current doc, when this hit is an earlier version of it (T16616). */
  readonly revisionOf?: string;
}

/**
 * Result returned by {@link searchAllProjectDocs}.
 *
 * @task T9647
 */
export interface DocsProjectSearchResult {
  /** The original query string. */
  readonly query: string;
  /** Total number of docs considered before ranking. */
  readonly totalDocs: number;
  /** Ranked hits, highest score first. */
  readonly hits: DocsProjectSearchHit[];
}

/** Maximum bytes to read per attachment when building the search corpus. */
const SEARCH_MAX_BYTES_PER_DOC = 64 * 1024;

/** Maximum characters in a snippet returned with a search hit. */
const SEARCH_SNIPPET_CHARS = 200;

/**
 * Internal: decide whether an attachment's content should be treated as text.
 * The viewer search only meaningfully ranks text-shaped attachments.
 *
 * @internal
 */
function isTextMime(mime: string | undefined | null): boolean {
  if (!mime) return false;
  return (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/yaml' ||
    mime === 'application/x-yaml'
  );
}

/**
 * Internal: extract a snippet from `content` centred on the first occurrence
 * of any whitespace-separated query term. Falls back to the leading window of
 * the document when no term matches.
 *
 * @internal
 */
function buildSnippet(content: string, query: string, maxChars = SEARCH_SNIPPET_CHARS): string {
  const flat = content.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;

  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  const lower = flat.toLowerCase();

  let firstHit = -1;
  for (const t of terms) {
    const idx = lower.indexOf(t);
    if (idx >= 0 && (firstHit < 0 || idx < firstHit)) firstHit = idx;
  }

  if (firstHit < 0) return `${flat.slice(0, maxChars)}…`;

  const half = Math.floor(maxChars / 2);
  const start = Math.max(0, firstHit - half);
  const end = Math.min(flat.length, start + maxChars);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < flat.length ? '…' : '';
  return `${prefix}${flat.slice(start, end)}${suffix}`;
}

interface ProjectSearchOptions {
  type?: string;
  limit?: number;
  ownerId?: string;
  projectRoot?: string;
  project?: string;
}

/**
 * Rank the exact current slug or title first, then the current plans the words are about
 * (T16683), then literal whole-word matches in published text, then similar documents using `llmtxt/similarity.rankBySimilarity`. Earlier versions
 * and retired docs come after every current one (T16616).
 *
 * Unlike {@link searchDocs}, which is scoped to a single owner and ranks by
 * blob name only, this function builds the full set of project docs (via
 * {@link AttachmentStore.listAllInProject}), reads the bytes for each text
 * attachment, ranks against the actual content, and returns hits with slug,
 * type, snippet and score.
 *
 * Non-text attachments (binary blobs, images) are skipped so their bytes do
 * not pollute the n-gram fingerprint.
 *
 * @param query - Free-text search query.
 * @param opts  - Filter by owner and type before ranking. An explicit project selects a registered read-only store.
 * @returns Hits with a snippet and similarity score. A literal hit below the
 * similarity cutoff reports zero and still precedes approximate matches.
 *
 * @throws `LLMTXT_PRIMITIVE_UNAVAILABLE` when `llmtxt/similarity` is not installed.
 *
 * @task T9647 — viewer + CLI project-wide search
 * @epic T9631
 *
 * @example
 * ```ts
 * const result = await searchAllProjectDocs('release pipeline', { limit: 5 });
 * // result.hits[0]: { slug, type, score, snippet, ... }
 * ```
 */
export async function searchAllProjectDocs(
  query: string,
  opts: ProjectSearchOptions = {},
): Promise<DocsProjectSearchResult> {
  const root = opts.projectRoot ?? getProjectRoot();
  if (opts.project === undefined) return searchProjectText(root, query, opts);

  const { nexusGetProject } = await import('../nexus/registry.js');
  const { requireNexusProjectId } = await import('../nexus/identity.js');
  const project = await nexusGetProject(root, { name: opts.project });
  if (
    !project?.tasksDbPath ||
    project.remote ||
    requireNexusProjectId(project.path) !== project.projectId
  ) {
    // @sync-invariant none:local-only refuse a stale registry entry before opening a peer
    throw new CleoError(ExitCode.NOT_FOUND, `No matching local project for '${opts.project}'.`, {
      fix: 'Choose a registered project by its unique ID.',
    });
  }
  const { openCleoDbSnapshot } = await import('../store/open-cleo-db.js');
  const { loadNodeSqliteDrizzle } = await import('../store/drizzle-node-sqlite.js');
  const { tasksSchemaAtHead } = await import('../store/sqlite.js');
  const { lineageAtHead } = await import('../store/migration-runner.js');
  const { resolveCorePackageMigrationsFolder } = await import(
    '../store/resolve-migrations-folder.js'
  );
  const snapshot = openCleoDbSnapshot(project.tasksDbPath, { readOnly: true, applyPragmas: false });
  try {
    snapshot.db.exec('BEGIN');
    if (
      !lineageAtHead(snapshot.db, resolveCorePackageMigrationsFolder('drizzle-cleo-project')) ||
      !tasksSchemaAtHead(snapshot.db)
    ) {
      // @sync-invariant none:local-only a query cannot upgrade another project's store
      throw new CleoError(ExitCode.CONFIG_ERROR, 'Selected project needs a store upgrade.', {
        fix: 'Open the selected project and run cleo upgrade there.',
      });
    }
    const db = loadNodeSqliteDrizzle()({ client: snapshot.db });
    return await worktreeScope.run(
      { ...worktreeScope.getStore(), worktreeRoot: project.path, projectHash: project.hash },
      () => searchProjectText(project.path, query, opts, db, snapshot.db),
    );
  } finally {
    snapshot.close();
  }
}

async function searchProjectText(
  root: string,
  query: string,
  opts: ProjectSearchOptions,
  snapshot?: NodeSQLiteDatabase,
  peer?: DatabaseSync,
): Promise<DocsProjectSearchResult> {
  let rankBySimilarity: (
    q: string,
    candidates: string[],
    options?: { method?: 'ngram' | 'shingle'; threshold?: number },
  ) => SimilarityRankResult[];

  try {
    const mod = await import('llmtxt/similarity');
    rankBySimilarity = mod.rankBySimilarity;
  } catch (cause) {
    throwUnavailable('llmtxt/similarity', cause);
  }

  const limit = opts.limit ?? 10;
  const store = createAttachmentStore();
  const { namedTextDoc, countOwnedDocs } = await import('./lineage.js');
  const { foldDocName, isOlderDoc, olderRevisions } = await import('./older-revisions.js');
  const { markdownTitle } = await import('./duplicate-check.js');
  const wanted = foldDocName(query);
  // The words of a slug name its doc as well as the slug does.
  const names = [query.trim(), wanted.replaceAll(' ', '-')];
  const named =
    (await namedTextDoc(root, names[0] ?? '', snapshot)) ??
    (await namedTextDoc(root, names[1] ?? '', snapshot));
  const loadRows = () =>
    store.listAllInProject(root, { type: opts.type, ownerId: opts.ownerId }, snapshot);
  const scopedRows = snapshot || opts.ownerId !== undefined ? await loadRows() : undefined;
  const owner =
    named &&
    (scopedRows
      ? scopedRows.find((row) => row.metadata.id === named.ref.ownRow.id)
      : (await store.listRefs(named.ref.ownRow.id, root))[0]);
  const exact: DocsProjectSearchHit[] = [];
  if (
    named &&
    owner &&
    (!opts?.type || (named.ref.meta.docType ?? named.ref.ownRow.type) === opts.type)
  ) {
    exact.push({
      id: named.ref.ownRow.id,
      slug: named.ref.slug,
      name: named.ref.slug,
      ownerType: owner.ownerType,
      ownerId: owner.ownerId,
      type: named.ref.meta.docType ?? named.ref.ownRow.type,
      score: 1,
      snippet: buildSnippet(named.bytes.toString('utf8').slice(0, SEARCH_MAX_BYTES_PER_DOC), query),
    });
    if (limit === 1 && !scopedRows) {
      return { query, totalDocs: await countOwnedDocs(root, opts?.type), hits: exact };
    }
  }

  const rows = scopedRows ?? (await loadRows());

  // Dedupe by attachment id so a doc referenced by N owners is ranked once.
  const seen = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    if (!seen.has(r.metadata.id)) seen.set(r.metadata.id, r);
  }
  const deduped = Array.from(seen.values());

  if (exact.length >= limit)
    return { query, totalDocs: deduped.length, hits: exact.slice(0, limit) };
  if (deduped.length === 0 || query.trim().length === 0) {
    return { query, totalDocs: deduped.length, hits: [] };
  }

  // Build the corpus: read text bytes for each attachment, cap at
  // SEARCH_MAX_BYTES_PER_DOC to keep ranking deterministic on huge docs.
  type Candidate = {
    row: (typeof deduped)[number];
    content: string;
    revisionOf?: string;
    older: boolean;
  };
  const candidates: Candidate[] = [];
  // Literal words and phrases can fall below the similarity cutoff in long bodies.
  // Only letters, numbers and a single separator per word enter the pattern.
  const term = query.trim().replace(/\s+/gu, ' ');
  const word =
    term.length <= 256 && /^[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*$/u.test(term)
      ? new RegExp(`(?<![\\p{L}\\p{N}])${term.replaceAll(' ', '\\s+')}(?![\\p{L}\\p{N}])`, 'iu')
      : null;
  const { readVerifiedBlobBytes } = await import('../store/blob-keep.js');
  const peerDir = snapshot ? resolveCleoDir(root) : undefined;
  const literal = new Set<number>();
  const olderLiteral = new Set<number>();
  const titled = new Set<number>();
  const { getDb } = await import('../store/sqlite.js');
  const revisions = await olderRevisions(snapshot ?? (await getDb(root)));
  // Read the docs that may carry this very title first, so the rest can stop at the limit.
  // A plan is always read: how its words are bent must not decide whether it is found.
  const { askedWork, isAbout, planScores, planWords } = await import('./plan-wording.js');
  const work = askedWork(query);
  // Whoever asks for plans gets every current one that has a word of the question; in a search
  // over all documents only those about the work itself come before the others.
  const onlyPlans = opts.type === 'plan';
  const plans = new Map<number, ReturnType<typeof planWords>>();
  const current =
    work.length > (onlyPlans ? 0 : 1)
      ? await plansOfOpenWork(snapshot ?? (await getDb(root)), rows)
      : new Set<string>();
  const mayAnswer = (row: (typeof deduped)[number]) =>
    row.slug !== null &&
    (current.has(row.metadata.id) || (onlyPlans && work.length > 0 && row.type === 'plan'));
  const { docsMaybeTitled } = await import('./docs-fts.js');
  const maybe = wanted === '' ? [] : await docsMaybeTitled(root, wanted, peer);
  const likely = new Set(maybe ?? []);
  const isLikely = (row: (typeof deduped)[number]) =>
    row.slug !== null && (likely.has(row.slug) || mayAnswer(row));
  const scan = [...deduped.filter(isLikely), ...deduped.filter((row) => !isLikely(row))];
  for (const row of scan) {
    // Without an index only a full read finds an exact title.
    const enough = literal.size + titled.size + exact.length >= limit;
    if (enough && maybe !== null && !isLikely(row)) break;
    if (row.metadata.id === named?.ref.ownRow.id) continue;
    if (named && row.slug !== null && names.includes(row.slug)) continue;
    const mime =
      row.metadata.attachment.kind === 'blob'
        ? row.metadata.attachment.mime
        : row.metadata.attachment.kind === 'local-file'
          ? ((row.metadata.attachment as LocalFileAttachment).mime ?? 'text/plain')
          : null;
    if (!isTextMime(mime)) continue;
    try {
      const bytes = peerDir
        ? readVerifiedBlobBytes(peerDir, row.metadata.sha256)
        : (await store.get(row.metadata.sha256, root))?.bytes;
      if (!bytes) continue;
      const text = bytes.toString('utf8').slice(0, SEARCH_MAX_BYTES_PER_DOC);
      const revisionOf = revisions.get(row.metadata.id);
      const older = isOlderDoc({ lifecycleStatus: row.lifecycleStatus, revisionOf });
      const exactTitle =
        !older && wanted !== '' && foldDocName(markdownTitle(text) ?? '') === wanted;
      const held =
        !older && !exactTitle && mayAnswer(row)
          ? planWords(work, `${markdownTitle(text) ?? ''} ${row.slug}`, text)
          : null;
      const answers =
        held !== null && (isAbout(held) || (onlyPlans && held.title.length + held.text.length > 0));
      // Enough literal matches: only such a title or such a plan can still outrank them.
      if (enough && !exactTitle && !answers) continue;
      if (exactTitle) titled.add(candidates.length);
      else if (held && answers) plans.set(candidates.length, held);
      else if (word && row.slug && row.lifecycleStatus !== 'superseded' && word.test(text))
        (older ? olderLiteral : literal).add(candidates.length);
      candidates.push({ row, content: text, revisionOf, older });
    } catch {
      // Skip unreadable blobs — they should not crash the whole search.
    }
  }

  if (candidates.length === 0) {
    return { query, totalDocs: deduped.length, hits: exact.slice(0, limit) };
  }

  const similar = rankBySimilarity(
    query,
    candidates.map((c) => c.content),
  );
  // Preserve the viewer's similarity scores within each priority group.
  const ranked: SimilarityRankResult[] = [];
  const remainder: SimilarityRankResult[] = [];
  const older: SimilarityRankResult[] = [];
  for (const hit of similar) {
    if (titled.has(hit.index) || plans.has(hit.index)) continue;
    if (literal.delete(hit.index)) ranked.push(hit);
    else {
      olderLiteral.delete(hit.index);
      const group = candidates[hit.index]?.older ? older : remainder;
      if (group.length < limit) group.push(hit);
    }
  }
  for (const index of literal) ranked.push({ index, score: 0 });
  // A retired doc that holds the words stays findable, however long it is.
  for (const index of olderLiteral) older.push({ index, score: 0 });

  // Several docs can carry the title: a named one first, then the newest. An old version
  // without recorded history looks like a loose attachment, and neither may lead.
  const byTitle = [...titled]
    .map((index) => ({ index, row: candidates[index]?.row }))
    .sort(
      (a, b) =>
        Number(!a.row?.slug) - Number(!b.row?.slug) ||
        (b.row?.metadata.createdAt ?? '').localeCompare(a.row?.metadata.createdAt ?? ''),
    )
    .map(({ index }): SimilarityRankResult => ({ index, score: 1 }));
  // Plans of open work first, then those that hold more and rarer words, then the newest.
  const scores = planScores([...plans.values()]);
  const isOpen = (row?: (typeof deduped)[number]) => current.has(row?.metadata.id ?? '');
  const byPlan = [...plans.keys()]
    .map((index, i) => ({ index, fit: scores[i] ?? 0, row: candidates[index]?.row }))
    .sort(
      (a, b) =>
        Number(isOpen(b.row)) - Number(isOpen(a.row)) ||
        b.fit - a.fit ||
        (b.row?.metadata.createdAt ?? '').localeCompare(a.row?.metadata.createdAt ?? ''),
    )
    .map(
      ({ index }): SimilarityRankResult => ({
        index,
        score: similar.find((hit) => hit.index === index)?.score ?? 0,
      }),
    );
  const ordered = [...byTitle, ...byPlan, ...ranked, ...remainder, ...older];
  const hits: DocsProjectSearchHit[] = ordered.slice(0, limit).map((r) => {
    const c = candidates[r.index];
    // The slug a version yielded names no document (T16544).
    const slug = c.revisionOf === undefined ? c.row.slug : null;
    return {
      id: c.row.metadata.id,
      slug,
      type: c.row.type,
      ownerType: c.row.ownerType,
      ownerId: c.row.ownerId,
      name: slug ?? c.row.metadata.id,
      score: r.score,
      snippet: buildSnippet(c.content, query),
      ...(c.revisionOf !== undefined ? { revisionOf: c.revisionOf } : {}),
    };
  });

  return { query, totalDocs: deduped.length, hits: [...exact, ...hits].slice(0, limit) };
}

/** The plans whose work goes on: those with an owner that is not finished. A doc has a row per owner. */
async function plansOfOpenWork(
  db: NodeSQLiteDatabase,
  rows: Awaited<ReturnType<ReturnType<typeof createAttachmentStore>['listAllInProject']>>,
): Promise<ReadonlySet<string>> {
  const plans = rows.filter(({ type }) => type === 'plan');
  if (plans.length === 0) return new Set();
  const { tasks } = await import('../store/tasks-schema.js');
  const { inArray } = await import('drizzle-orm');
  const { TERMINAL_TASK_STATUSES } = await import('@cleocode/contracts/status-registry.js');
  const owners = db
    .select({ id: tasks.id, status: tasks.status })
    .from(tasks)
    .where(inArray(tasks.id, [...new Set(plans.map(({ ownerId }) => ownerId))]))
    .all();
  const finished = new Set(
    owners.flatMap(({ id, status }) => (TERMINAL_TASK_STATUSES.has(status) ? [id] : [])),
  );
  return new Set(
    plans.flatMap(({ metadata, ownerId }) => (finished.has(ownerId) ? [] : [metadata.id])),
  );
}

// ─── Similarity ranking by seed slug (T10163) ────────────────────────────────

/**
 * A single ranked hit returned by {@link findSimilarDocs}.
 *
 * Shape pins the envelope contract documented in T10163 AC:
 * `{ slug, kind, score, summary, lifecycle_status }`. `kind` is the
 * taxonomy classification (DocKind name, e.g. `'adr'`, `'spec'`); the
 * underlying column on `attachments` is named `type` but the surfaced
 * field follows the canonical doc-kind terminology.
 *
 * @task T10163 (Epic T10157 / Saga T9855)
 */
export interface DocsFindSimilarHit {
  /** Attachment SHA-256 content address. */
  readonly id: string;
  /** Slug under which the doc is published. */
  readonly slug: string;
  /** Taxonomy classification (DocKind name) — null when the doc has none. */
  readonly kind: string | null;
  /** Normalised cosine similarity score in `[0, 1]`. */
  readonly score: number;
  /** Short human-readable summary from `attachments.summary`. */
  readonly summary: string | null;
  /** Lifecycle state from `attachments.lifecycle_status`. */
  readonly lifecycle_status: string;
}

/**
 * Result returned by {@link findSimilarDocs}.
 *
 * @task T10163 (Epic T10157 / Saga T9855)
 */
export interface DocsFindSimilarResult {
  /** The seed slug used as the similarity anchor. */
  readonly seedSlug: string;
  /** DocKind of the seed doc — null when the seed has none. */
  readonly seedKind: string | null;
  /** Total number of docs considered before threshold + limit filtering. */
  readonly totalCandidates: number;
  /** Ranked hits, highest score first, post-threshold + limit. */
  readonly hits: DocsFindSimilarHit[];
}

/**
 * Default minimum similarity score for {@link findSimilarDocs} results.
 * Matches the AC for T10163 and biases toward higher-signal matches.
 */
export const DEFAULT_FIND_SIMILAR_THRESHOLD = 0.5;

/**
 * Default maximum number of hits returned by {@link findSimilarDocs}.
 */
export const DEFAULT_FIND_SIMILAR_LIMIT = 10;

/**
 * Find docs similar to a given seed slug via
 * `llmtxt/similarity.rankBySimilarity` over their text content.
 *
 * Unlike {@link searchAllProjectDocs}, which takes a free-text query, this
 * function uses the **content of an existing published doc** as the
 * similarity anchor. Useful for agents asking "what's already been written
 * about X?" before drafting a new doc.
 *
 * Behaviour:
 *   - The seed doc itself is always excluded from the results.
 *   - By default, candidates are filtered to the same `kind` (DocKind /
 *     `attachments.type`) as the seed. Pass `allKinds: true` to disable
 *     this filter and rank cross-kind.
 *   - Hits below `threshold` (default {@link DEFAULT_FIND_SIMILAR_THRESHOLD})
 *     are dropped before slicing to `limit`
 *     (default {@link DEFAULT_FIND_SIMILAR_LIMIT}).
 *   - Non-text attachments (binary blobs, images) are skipped so their
 *     bytes do not pollute the n-gram fingerprint.
 *
 * @param slug - Slug of the seed doc to anchor similarity against.
 * @param opts - Optional filter + pagination overrides.
 * @returns Ranked hits with `{ slug, kind, score, summary, lifecycle_status }`.
 *
 * @throws `LLMTXT_PRIMITIVE_UNAVAILABLE` when `llmtxt/similarity` is not installed.
 * @throws `Error` with `code = 'E_DOCS_SLUG_NOT_FOUND'` when the seed slug
 *         does not resolve to a published doc.
 *
 * @task T10163 (Epic T10157 · Saga T9855 · E12.C6)
 *
 * @example
 * ```ts
 * const result = await findSimilarDocs('adr-073-above-epic-naming', { limit: 5 });
 * for (const hit of result.hits) {
 *   console.log(`${hit.score.toFixed(2)}  ${hit.slug}  (${hit.kind})`);
 * }
 * ```
 */
export async function findSimilarDocs(
  slug: string,
  opts?: {
    limit?: number;
    threshold?: number;
    allKinds?: boolean;
    projectRoot?: string;
  },
): Promise<DocsFindSimilarResult> {
  let rankBySimilarity: (
    q: string,
    candidates: string[],
    options?: { method?: 'ngram' | 'shingle'; threshold?: number },
  ) => SimilarityRankResult[];

  try {
    const mod = await import('llmtxt/similarity');
    rankBySimilarity = mod.rankBySimilarity;
  } catch (cause) {
    throwUnavailable('llmtxt/similarity', cause);
  }

  const root = opts?.projectRoot ?? getProjectRoot();
  const limit = opts?.limit ?? DEFAULT_FIND_SIMILAR_LIMIT;
  const threshold = opts?.threshold ?? DEFAULT_FIND_SIMILAR_THRESHOLD;
  const allKinds = opts?.allKinds ?? false;
  const store = createAttachmentStore();

  const seed = await store.findBySlug(slug, root);
  if (!seed) {
    const err = new Error(`E_DOCS_SLUG_NOT_FOUND: no doc with slug "${slug}"`);
    (err as Error & { code: string }).code = 'E_DOCS_SLUG_NOT_FOUND';
    throw err;
  }

  const seedFetched = await store.get(seed.metadata.sha256, root);
  if (!seedFetched) {
    const err = new Error(
      `E_DOCS_SEED_UNREADABLE: blob for slug "${slug}" (sha256=${seed.metadata.sha256}) ` +
        `is missing from the attachment store`,
    );
    (err as Error & { code: string }).code = 'E_DOCS_SEED_UNREADABLE';
    throw err;
  }
  const seedContent = seedFetched.bytes.toString('utf8').slice(0, SEARCH_MAX_BYTES_PER_DOC);

  const typeFilter = !allKinds && seed.type ? { type: seed.type } : undefined;
  const rows = await store.listAllInProject(root, typeFilter);

  // Dedupe by attachment id (one blob can be referenced by N owners) and
  // drop the seed itself so it cannot rank against itself.
  const seen = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    if (r.slug === slug) continue;
    if (r.metadata.id === seed.metadata.id) continue;
    if (!seen.has(r.metadata.id)) seen.set(r.metadata.id, r);
  }
  const deduped = Array.from(seen.values());

  if (deduped.length === 0) {
    return {
      seedSlug: slug,
      seedKind: seed.type,
      totalCandidates: 0,
      hits: [],
    };
  }

  type Candidate = {
    row: (typeof deduped)[number];
    content: string;
  };
  const candidates: Candidate[] = [];
  for (const row of deduped) {
    if (row.slug === null) continue;
    const mime =
      row.metadata.attachment.kind === 'blob'
        ? row.metadata.attachment.mime
        : row.metadata.attachment.kind === 'local-file'
          ? ((row.metadata.attachment as LocalFileAttachment).mime ?? 'text/plain')
          : null;
    if (!isTextMime(mime)) continue;
    try {
      const fetched = await store.get(row.metadata.sha256, root);
      if (!fetched) continue;
      const text = fetched.bytes.toString('utf8').slice(0, SEARCH_MAX_BYTES_PER_DOC);
      candidates.push({ row, content: text });
    } catch {
      // Skip unreadable blobs — they must not crash the whole search.
    }
  }

  if (candidates.length === 0) {
    return {
      seedSlug: slug,
      seedKind: seed.type,
      totalCandidates: deduped.length,
      hits: [],
    };
  }

  const ranked = rankBySimilarity(
    seedContent,
    candidates.map((c) => c.content),
  );

  const hits: DocsFindSimilarHit[] = [];
  for (const r of ranked) {
    if (hits.length >= limit) break;
    if (r.score < threshold) continue;
    const c = candidates[r.index];
    if (!c || c.row.slug === null) continue;
    hits.push({
      id: c.row.metadata.id,
      slug: c.row.slug,
      kind: c.row.type,
      score: r.score,
      summary: c.row.summary,
      lifecycle_status: c.row.lifecycleStatus,
    });
  }

  return {
    seedSlug: slug,
    seedKind: seed.type,
    totalCandidates: deduped.length,
    hits,
  };
}

/**
 * Merge two text contents using llmtxt/sdk version primitives.
 *
 * Strategies:
 * - `three-way` (default): squash both patches onto the base via `squashPatches`
 * - `cherry-pick`: apply the first patch onto the base via `reconstructVersion`
 * - `multi-diff`: compute a diff summary between two versions via `diffVersions`
 *
 * When the primitive throws (e.g. patch conflict), conflict markers are inserted
 * and `hasConflicts` is set to `true`.
 *
 * @param a    - First text content to use as patch text for version 1.
 * @param b    - Second text content to use as patch text for version 2.
 * @param opts - Strategy, optional base content, output path.
 * @returns Merge result with combined text and conflict indicator.
 *
 * @throws `LLMTXT_PRIMITIVE_UNAVAILABLE` when `llmtxt/sdk` is not installed.
 *
 * @example
 * ```ts
 * const result = await mergeDocs(contentA, contentB, { strategy: 'three-way', base: baseContent });
 * ```
 */
export async function mergeDocs(
  a: string,
  b: string,
  opts?: { strategy?: 'three-way' | 'cherry-pick' | 'multi-diff'; base?: string },
): Promise<DocsMergeResult> {
  let squashPatches: (
    base: string,
    patches: VersionEntry[],
  ) => { patchText: string; contentHash: string; tokenCount: number };
  let diffVersions: (
    base: string,
    patches: VersionEntry[],
    fromVersion: number,
    toVersion: number,
  ) => VersionDiffSummary;
  let reconstructVersion: (
    base: string,
    patches: VersionEntry[],
    targetVersion?: number,
  ) => ReconstructionResult;

  try {
    const mod = await import('llmtxt/sdk');
    squashPatches = mod.squashPatches;
    diffVersions = mod.diffVersions;
    reconstructVersion = mod.reconstructVersion;
  } catch (cause) {
    throwUnavailable('llmtxt/sdk', cause);
  }

  const strategy = opts?.strategy ?? 'three-way';
  const base = opts?.base ?? '';

  const now = Date.now();
  const patchA: VersionEntry = {
    versionNumber: 1,
    patchText: a,
    createdBy: 'cleo',
    changelog: 'version A',
    contentHash: '',
    createdAt: now,
  };
  const patchB: VersionEntry = {
    versionNumber: 2,
    patchText: b,
    createdBy: 'cleo',
    changelog: 'version B',
    contentHash: '',
    createdAt: now + 1,
  };

  let merged: string;
  let hasConflicts = false;

  if (strategy === 'three-way') {
    try {
      const result = squashPatches(base, [patchA, patchB]);
      merged = result.patchText;
    } catch {
      merged = `<<<<<<< A\n${a}\n=======\n${b}\n>>>>>>> B\n`;
      hasConflicts = true;
    }
  } else if (strategy === 'cherry-pick') {
    try {
      const result = reconstructVersion(base, [patchA], 1);
      merged = result.content;
    } catch {
      merged = `<<<<<<< A\n${a}\n=======\n${b}\n>>>>>>> B\n`;
      hasConflicts = true;
    }
  } else {
    // multi-diff
    try {
      const result = diffVersions(base, [patchA, patchB], 1, 2);
      merged = result.patchText;
    } catch {
      merged = `<<<<<<< A\n${a}\n=======\n${b}\n>>>>>>> B\n`;
      hasConflicts = true;
    }
  }

  return { merged, strategy, hasConflicts };
}

/**
 * Build a document relationship graph using `llmtxt/graph.buildGraph`.
 *
 * Loads blob attachments for the owner and synthesises `MessageInput` objects
 * from blob metadata so the primitive can extract nodes, edges, and topics.
 *
 * @param opts - Owner scope and project root.
 * @returns Graph nodes and edges suitable for dot/mermaid/json rendering.
 *
 * @throws `LLMTXT_PRIMITIVE_UNAVAILABLE` when `llmtxt/graph` is not installed.
 *
 * @example
 * ```ts
 * const graph = await buildDocsGraph({ ownerId: 'T123' });
 * ```
 */
export async function buildDocsGraph(opts: {
  ownerId?: string;
  projectRoot?: string;
}): Promise<DocsGraphResult> {
  let buildGraph: (messages: MessageInput[]) => KnowledgeGraph;

  try {
    const mod = await import('llmtxt/graph');
    buildGraph = mod.buildGraph;
  } catch (cause) {
    throwUnavailable('llmtxt/graph', cause);
  }

  const root = opts.projectRoot ?? getProjectRoot();
  const blobs = opts.ownerId ? await blobList(opts.ownerId, root).catch(() => []) : [];

  // Synthesise MessageInput objects from blob metadata
  const now = new Date().toISOString();
  const messages: MessageInput[] =
    blobs.length > 0
      ? blobs.map((b, i) => ({
          id: `blob-${i}`,
          fromAgentId: opts.ownerId ?? 'cleo',
          content: `${b.name} sha256:${b.sha256} size:${b.sizeBytes}${b.mimeType ? ` mime:${b.mimeType}` : ''}`,
          metadata: { tags: [b.mimeType ?? 'unknown'] },
          createdAt: now,
        }))
      : [
          {
            id: 'empty',
            fromAgentId: opts.ownerId ?? 'cleo',
            content: '(no attachments)',
            createdAt: now,
          },
        ];

  const raw = buildGraph(messages);

  const nodes: DocsGraphNode[] = raw.nodes.map((n) => ({
    id: n.id,
    label: n.label,
    kind: n.type,
    weight: n.weight,
  }));

  const edges: DocsGraphEdge[] = raw.edges.map((e) => ({
    source: e.source,
    target: e.target,
    relation: e.type,
    weight: e.weight,
  }));

  return { nodes, edges, raw };
}

/**
 * Rank attachments for an owner by relevance using `llmtxt/similarity.rankBySimilarity`.
 *
 * When `query` is provided it is used directly; otherwise the owner ID is used
 * as the query anchor.
 *
 * @param opts - Required `ownerId`, optional `query` and `projectRoot`.
 * @returns Ranked attachment list, best first.
 *
 * @throws `LLMTXT_PRIMITIVE_UNAVAILABLE` when `llmtxt/similarity` is not installed.
 *
 * @example
 * ```ts
 * const result = await rankDocs({ ownerId: 'T123', query: 'architecture' });
 * ```
 */
export async function rankDocs(opts: {
  ownerId: string;
  query?: string;
  projectRoot?: string;
}): Promise<DocsRankResult> {
  let rankBySimilarity: (
    q: string,
    candidates: string[],
    options?: { method?: 'ngram' | 'shingle'; threshold?: number },
  ) => SimilarityRankResult[];

  try {
    const mod = await import('llmtxt/similarity');
    rankBySimilarity = mod.rankBySimilarity;
  } catch (cause) {
    throwUnavailable('llmtxt/similarity', cause);
  }

  const root = opts.projectRoot ?? getProjectRoot();
  const blobs = await blobList(opts.ownerId, root).catch(() => []);

  if (blobs.length === 0) {
    return { ownerId: opts.ownerId, hits: [] };
  }

  const query = opts.query ?? opts.ownerId;
  const candidates = blobs.map((b) => b.name);
  const ranked = rankBySimilarity(query, candidates);

  const hits: DocsRankHit[] = ranked.map((r) => {
    const blob = blobs[r.index];
    return { id: blob.sha256, name: blob.name, score: r.score };
  });

  return { ownerId: opts.ownerId, hits };
}

/**
 * Try the T13727 conduit-history listing for a doc-slug arg.
 *
 * Returns null (caller falls back to the manifest path) when the arg does
 * not resolve to a conduit doc, when the doc has no version rows yet, or
 * when the project store cannot be read — the command must never regress
 * because the store was unreachable.
 *
 * @internal
 */
async function listConduitDocVersions(
  root: string,
  slug: string,
  name: string | undefined,
): Promise<DocsVersionsResult | null> {
  try {
    const { findConduitAttachmentByUid, listConduitAttachmentVersions, resolveConduitDocUid } =
      await import('../store/conduit-doc-history.js');
    const docUid = await resolveConduitDocUid(root, slug);
    if (docUid === null) return null;
    const doc = await findConduitAttachmentByUid(root, docUid);
    const rows = await listConduitAttachmentVersions(root, docUid);
    if (rows.length === 0) return null;
    const entryName = doc?.slug ?? slug;
    if (name !== undefined && name !== entryName) {
      return { ownerId: slug, nameFilter: name, versions: [] };
    }
    // Display-ordinal ruling (T13727): assign 1..N in chronological order
    // (created_at ascending; T13907: equal timestamps break on the stored
    // version_number, which rises along one append chain, then uid) — rows
    // stay append-only and are never renumbered, so the stored version_number can repeat across the
    // pre-/post-adoption seam; the read-time ordinal cannot. Entries are
    // returned newest first, so the list reads N..1.
    const chronological = [...rows].sort((a, b) => {
      const byTime = a.createdAt.localeCompare(b.createdAt);
      if (byTime !== 0) return byTime;
      const byStored = a.versionNumber - b.versionNumber;
      return byStored !== 0 ? byStored : (a.uid ?? '').localeCompare(b.uid ?? '');
    });
    const versions: DocsVersionEntry[] = chronological
      .map((row, index) => ({ row, display: index + 1 }))
      .reverse()
      .map(({ row, display }) => ({
        attachmentId: row.contentHash,
        name: entryName,
        sha256: row.contentHash,
        sizeBytes: row.originalSize,
        docVersion: row.versionNumber,
        version: display,
        storedVersionNumber: row.versionNumber,
      }));
    return { ownerId: slug, nameFilter: name, versions };
  } catch {
    return null;
  }
}

/**
 * List all SHA-256 content-address versions of attachments for an owner.
 *
 * Reads the blob manifest for `ownerId` and returns all entries, optionally
 * filtered by filename. Each entry carries its content-address SHA-256 so
 * callers can reconstruct history from the store.
 *
 * T13725 — `ownerId` may also be a doc slug. Resolution order: an owner id
 * (`T###`, `ses_*`, `O-*`) is listed verbatim, even when it has no blobs.
 * Any other arg is listed verbatim when it owns blobs; otherwise it is
 * resolved as a doc slug through the same {@link AttachmentStore.findBySlug}
 * surface `docs fetch` uses, and its owning task's blobs are listed
 * (sibling docs included; narrow with `name`). An
 * arg that is neither throws `E_NOT_FOUND`.
 *
 * T13727 — precedence: when the arg resolves as a doc slug that has been
 * adopted into the conduit family AND has at least one
 * `conduit_attachment_versions` row, the listing comes from the conduit
 * history ({@link listConduitAttachmentVersions}) keyed on the doc's
 * immutable uid — the canonical per-doc history — instead of the LWW blob
 * manifest. Entries carry the version's `content_hash`, a read-time
 * display ordinal (`version`, 1..N chronological — see
 * {@link DocsVersionEntry.version}) and the stored
 * `version_number` (`storedVersionNumber`), ordered newest first. A doc
 * with no conduit row, or none yet adopted, keeps the manifest listing as
 * fallback so the command never regresses; manifest entries omit
 * `version`/`storedVersionNumber` (no stored version sequence exists
 * there).
 *
 * @param opts - Required `ownerId` (owner id or doc slug), optional `name`
 *   filter and `projectRoot`.
 * @returns Version list with SHA-256 content addresses.
 * @throws {CleoError} `E_NOT_FOUND` when the arg resolves to no owner and no doc.
 *
 * @example
 * ```ts
 * const result = await listDocVersions({ ownerId: 'T123', name: 'spec.md' });
 * ```
 */
export async function listDocVersions(opts: {
  ownerId: string;
  name?: string;
  projectRoot?: string;
}): Promise<DocsVersionsResult> {
  const root = opts.projectRoot ?? getProjectRoot();

  // T13727 — a doc slug with conduit history lists the canonical version
  // rows; any failure to reach the store degrades to the manifest path.
  if (!/^(T\d+$|ses_|O-)/.test(opts.ownerId)) {
    const conduit = await listConduitDocVersions(root, opts.ownerId, opts.name);
    if (conduit !== null) return conduit;
  }

  let allBlobs = await blobList(opts.ownerId, root).catch(() => []);
  let listedOwnerId = opts.ownerId;

  if (allBlobs.length === 0 && !/^(T\d+$|ses_|O-)/.test(opts.ownerId)) {
    const store = createAttachmentStore();
    const doc = await store.findBySlug(opts.ownerId, root).catch(() => null);
    if (doc === null) {
      // @sync-invariant none:input-shape an unknown --for arg is refused on a read-only query path before any write; nothing was written
      throw new CleoError(ExitCode.NOT_FOUND, `no doc or owner found for '${opts.ownerId}'`, {
        fix: 'Pass an owner id (T###, ses_*, O-*) or a doc slug from `cleo docs list`.',
      });
    }
    // shortcut: lists the owning task's blobs, siblings included; the store keeps no link from
    // a doc to its pre-update blobs (update re-homes the slug), so a per-doc filter would drop
    // history. Narrow with `name`, or filter per doc once updates record their predecessor.
    const refs = await store.listRefs(doc.metadata.id, root).catch(() => []);
    for (const ref of refs) {
      const rows = await blobList(ref.ownerId, root).catch(() => []);
      if (rows.length > 0) {
        allBlobs = rows;
        listedOwnerId = ref.ownerId;
        break;
      }
    }
  }

  const filtered = opts.name ? allBlobs.filter((b) => b.name === opts.name) : allBlobs;

  const versions: DocsVersionEntry[] = filtered.map((b) => ({
    attachmentId: b.sha256,
    name: b.name,
    sha256: b.sha256,
    sizeBytes: b.sizeBytes,
    mimeType: b.mimeType,
  }));

  return {
    ownerId: listedOwnerId,
    nameFilter: opts.name,
    versions,
  };
}

/**
 * Result returned by {@link publishDocs}.
 *
 * @epic T9626 (W0)
 * @task T9701 (ST-PUB-2a — atomic write-side + envelope SHA)
 */
export interface DocsPublishResult {
  /** Absolute path the bytes were written to. */
  readonly publishedPath: string;
  /**
   * Project-relative form of `publishedPath`: for a publication into a
   * canonical worktree, the path its merge makes true under the project root
   * (T14135). Stable across machines.
   */
  readonly relativePath: string;
  /** Lowercase hex SHA-256 of the written bytes. */
  readonly sha256: string;
  /** Byte count actually written to disk. */
  readonly bytes: number;
  /** Content-addressed blob id (sha256) selected from the manifest. */
  readonly blobSha256: string;
  /** User-visible attachment name (e.g. `"spec.md"`) selected from the manifest. */
  readonly blobName: string;
  /** Owner entity ID whose blob was published. */
  readonly ownerId: string;
  /** Set when nothing was written: the checks passed and this is what would be (T13919). */
  readonly dryRun?: true;
}

/**
 * The directory in `checkout` that corresponds to the project root: the
 * checkout itself when the project root is its repository's toplevel, else
 * the same repo-relative subdirectory (T14135). A path relative to it is the
 * path the checkout's merge makes true under the project root.
 *
 * @internal
 */
async function projectDirIn(canonicalRoot: string, checkout: string): Promise<string> {
  const top = gitToplevel(canonicalRoot);
  if (top === null) return checkout;
  const sub = relative(await canonicalizePath(top), canonicalRoot);
  return sub === '' ? checkout : join(checkout, sub);
}

/**
 * When `cwd` sits in a worktree at this project's canonical CLEO location
 * (`<cleoHome>/worktrees/<hash>/<name>`, sharing the root's Git common dir),
 * return that worktree's project directory (T14135); otherwise null.
 *
 * @internal
 */
async function canonicalWorktreeProjectDir(root: string, cwd: string): Promise<string | null> {
  const top = gitToplevel(cwd);
  if (top === null) return null;
  const canonicalRoot = await canonicalizePath(root);
  const checkout = await canonicalizePath(top);
  const base = await canonicalizePath(
    resolveWorktreeRootForHash(computeProjectHash(canonicalRoot)),
  );
  if (dirname(checkout) !== base) return null;
  const common = (dir: string): string | null => {
    try {
      return execFileSync(
        'git',
        ['rev-parse', '--path-format=absolute', '--git-common-dir'],
        boundedExecOptions({
          cwd: dir,
          env: discoveryEnv(),
          encoding: 'utf8',
          timeout: 10000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      ).trim();
    } catch {
      return null;
    }
  };
  const rootCommon = common(canonicalRoot);
  const checkoutCommon = common(checkout);
  if (rootCommon === null || checkoutCommon === null) return null;
  if ((await canonicalizePath(rootCommon)) !== (await canonicalizePath(checkoutCommon)))
    return null;
  return projectDirIn(canonicalRoot, checkout);
}

/**
 * Return the validated real target; Git registration alone never authorizes
 * arbitrary paths. A refusal says whether the destination sits in a linked Git
 * worktree that is not the canonical CLEO path (T14081), so the caller can name
 * the supported routes.
 */
async function validatedPublicationPath(
  root: string,
  destination: string,
): Promise<
  | { path: string; origin: string }
  | { refused: 'outside' | 'non-canonical-worktree'; worktree?: string }
> {
  const canonicalRoot = await canonicalizePath(root);
  const inside = (parent: string, child: string): boolean => {
    const rel = relative(parent, child);
    return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
  };
  const canonicalDestination = await canonicalizePath(destination);
  if (
    (inside(resolvePath(root), destination) || inside(canonicalRoot, destination)) &&
    inside(canonicalRoot, canonicalDestination)
  )
    return { path: canonicalDestination, origin: canonicalRoot };
  let linked: string | undefined;
  const worktreeBase = resolveWorktreeRootForHash(computeProjectHash(canonicalRoot));
  const canonicalBase = await canonicalizePath(worktreeBase);
  const probe = (cwd: string, args: string[]): string =>
    execFileSync(
      'git',
      args,
      boundedExecOptions({
        cwd,
        env: discoveryEnv(),
        encoding: 'utf8',
        timeout: 10000,
        maxBuffer: 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    ).trim();
  try {
    // Cold path only: ordinary project publication never loads the worktree barrel.
    const { parseWorktreePorcelain } = await import('@cleocode/worktree');
    const common = await canonicalizePath(
      probe(canonicalRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    );
    const registered = parseWorktreePorcelain(
      probe(canonicalRoot, ['worktree', 'list', '--porcelain']), // raw-git-worktree-ok: T13376 read-only publication admission requires sanitized Git environment and bounded probe; canonical SDK parser validates the registry.
    );
    for (const entry of registered) {
      // T14135: any worktree at the canonical CLEO location of this project is a
      // target, whatever its directory name (T13376 required `T####`).
      const name = basename(entry.path);
      const checkout = await canonicalizePath(entry.path);
      // T14081: remember a linked worktree the destination falls in, to say why it is refused.
      if (checkout !== canonicalRoot && inside(checkout, canonicalDestination))
        linked ??= entry.path;
      const expected = join(canonicalBase, name);
      if (
        checkout !== expected ||
        !(inside(checkout, destination) || inside(join(worktreeBase, name), destination)) ||
        !inside(checkout, canonicalDestination)
      )
        continue;
      const checkoutCommon = await canonicalizePath(
        probe(checkout, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      );
      if (checkoutCommon === common) {
        return { path: canonicalDestination, origin: await projectDirIn(canonicalRoot, checkout) };
      }
    }
  } catch {
    // Missing/unreadable Git registration supplies no additional authority.
  }
  return linked ? { refused: 'non-canonical-worktree', worktree: linked } : { refused: 'outside' };
}

/** One document of an owner, with every stored version of it gathered under one name (T16569). */
interface OwnerDocument {
  /** What `docs publish` takes to name it: its slug, else its file name, else an id only it has. */
  name: string;
  /** Its live slug, when it has one. */
  readonly slug: string | null;
  /** The registry row of a document without a slug, or one of a slugged document's rows. */
  readonly row?: { readonly id: string; readonly sha256: string };
  /** The names its files were stored under. */
  readonly fileNames: Set<string>;
  /** The names the blob consolidation gives an entry: the row's id or the slug, with `.md`. */
  readonly storeNames: Set<string>;
  /** Its entries in the owner's blob manifest. */
  readonly blobs: BlobListEntry[];
  /** Its newest manifest entry, when no row or version records that text (`docs sync`). */
  synced?: BlobListEntry;
  /** Every manifest entry of it whose text no row or version records. */
  unrecorded: readonly BlobListEntry[];
}

/** Whether the project has a doc registry to read; asking must not create one. */
async function hasDocRegistry(root: string): Promise<boolean> {
  const { getDbPath } = await import('../store/sqlite.js');
  const store = getDbPath(root);
  return existsSync(store) || existsSync(join(dirname(store), 'tasks.db'));
}

/**
 * The documents of an owner (T16569). Versions of one document are one entry:
 * `docs add` names a file entry after the file and `docs update` after the
 * slug, so the registry and the version history say which belong together. An
 * earlier text under a name the store never gave the document is a file of its
 * own (T16544). A registry that cannot be read is an error, never fewer documents.
 */
async function listOwnerDocuments(
  ownerId: string,
  blobs: readonly BlobListEntry[],
  root: string,
): Promise<OwnerDocument[]> {
  const fileEntry = (blob: BlobListEntry): OwnerDocument => ({
    name: blob.name,
    slug: null,
    fileNames: new Set([blob.name]),
    storeNames: new Set(),
    blobs: [blob],
    synced: blob,
    unrecorded: [blob],
  });
  if (!(await hasDocRegistry(root))) return blobs.map(fileEntry);

  const store = createAttachmentStore();
  const owned = await store.listAllInProject(root, { ownerId });
  const rows = new Map(
    owned
      // A link has no text of its own to publish.
      .filter(({ metadata }) => metadata.attachment.kind !== 'url')
      .map((row) => [row.metadata.id, row] as const),
  );
  // The live slug of the document at each row (T16544): a row can still carry an earlier slug,
  // or the one it yielded to another device's (`<slug>-<8 hex>`). An earlier slug that another
  // document uses now is that document's.
  const liveSlugs = new Map<string, string>();
  const yielded: [id: string, slug: string][] = [];
  for (const [id, { slug }] of rows) {
    if (slug === null) continue;
    const { resolveRegistryRowDocSlug } = await import('../store/conduit-doc-history.js');
    const { resolveDocRef } = await import('./slug-rename.js');
    const named = (await resolveRegistryRowDocSlug(root, id)) ?? slug;
    const ref = await resolveDocRef(root, named, { quiet: true });
    if (named === slug || ref?.ownRow.id === id) liveSlugs.set(id, ref?.slug ?? slug);
    else yielded.push([id, named]);
  }
  const ownSlugs = new Set(liveSlugs.values());
  // A yielded row that is not the current one is a version, when the owner has the document.
  for (const [id, slug] of yielded) if (ownSlugs.has(slug)) liveSlugs.set(id, slug);
  const texts = new Set([...rows.values()].map(({ metadata }) => metadata.sha256));
  // One row whose text is every file entry's has nothing to be told apart from.
  let history = new Map<string, string[]>();
  if (rows.size > 1 || blobs.some(({ sha256 }) => !texts.has(sha256))) {
    const { getDb } = await import('../store/sqlite.js');
    const { docSlugsByContent } = await import('./older-revisions.js');
    for (const { sha256 } of blobs) texts.add(sha256);
    history = await docSlugsByContent(await getDb(root), [...texts]);
  }

  const documents: OwnerDocument[] = [];
  const bySlug = new Map<string, OwnerDocument>();
  const bySha = new Map<string, OwnerDocument>();
  for (const { metadata, slug } of rows.values()) {
    const { id, sha256, attachment } = metadata;
    // A row without a slug is an earlier version when the history of a document here records it.
    const live =
      liveSlugs.get(id) ?? slug ?? history.get(sha256)?.find((s) => ownSlugs.has(s)) ?? null;
    let document = live === null ? undefined : bySlug.get(live);
    if (!document) {
      document = {
        name: live ?? id,
        slug: live,
        row: { id, sha256 },
        fileNames: new Set(),
        storeNames: new Set(),
        blobs: [],
        unrecorded: [],
      };
      documents.push(document);
      if (live !== null) bySlug.set(live, document);
    }
    if (slug !== null) bySlug.set(slug, document);
    for (const name of [id, slug, live]) if (name) document.storeNames.add(`${name}.md`);
    if (attachment.kind === 'local-file')
      document.fileNames.add(attachment.path.split(/[\\/]/).pop() ?? attachment.path);
    bySha.set(sha256, document);
  }

  const { listDocSlugs, resolveDocRef } = await import('./slug-rename.js');
  /** Whether an entry with one of the document's texts has a name the store gave the document. */
  const isNamed = async (
    { slug, fileNames, storeNames }: OwnerDocument,
    { name, sha256 }: BlobListEntry,
  ): Promise<boolean> =>
    fileNames.has(name) ||
    storeNames.has(name) ||
    name === sha256.slice(0, 12) ||
    (slug !== null &&
      (await listDocSlugs(root, slug)).some((s) => name === s || name === `${s}.md`));
  /** Whether an entry holds the document's current text: either name then publishes the same. */
  const isCurrent = async ({ slug, row }: OwnerDocument, sha256: string): Promise<boolean> =>
    (slug === null ? row : await resolveDocRef(root, slug, { quiet: true }))?.sha256 === sha256;
  for (const blob of blobs) {
    const past = history.get(blob.sha256) ?? [];
    const holders = [bySha.get(blob.sha256), ...past.map((slug) => bySlug.get(slug))].filter(
      (d) => d !== undefined,
    );
    let document = bySlug.get(blob.name);
    for (const holder of holders) if (!document && (await isNamed(holder, blob))) document = holder;
    if (!document) {
      // `docs sync` stores a new version under the file name, without a row.
      const sameFile = documentsNamed(documents, blob.name).filter((d) => d.row !== undefined);
      if (sameFile.length === 1) document = sameFile[0];
    }
    for (const holder of holders)
      if (!document && (await isCurrent(holder, blob.sha256))) document = holder;
    if (!document) {
      documents.push(fileEntry(blob));
      continue;
    }
    document.blobs.push(blob);
    document.fileNames.add(blob.name);
  }

  const label = (d: OwnerDocument): string =>
    d.slug ?? d.blobs[0]?.name ?? [...d.fileNames][0] ?? d.name;
  const labels = documents.map(label);
  documents.forEach((document, index) => {
    const { slug, row } = document;
    const shared = labels.filter((l) => l === labels[index]).length > 1;
    document.name =
      (shared && slug === null ? (row?.id ?? document.blobs[0]?.sha256) : labels[index]) ??
      document.name;
    if (!row) return;
    const newest = document.blobs.reduce<BlobListEntry | undefined>(
      (latest, b) => (latest && (b.uploadedAt ?? 0) <= (latest.uploadedAt ?? 0) ? latest : b),
      undefined,
    );
    document.unrecorded = document.blobs.filter(
      ({ sha256 }) =>
        bySha.get(sha256) !== document && !(slug !== null && history.get(sha256)?.includes(slug)),
    );
    if (newest && document.unrecorded.includes(newest)) document.synced = newest;
  });
  return documents;
}

/** The documents with a file of this name; a name the store made counts when no file has it. */
function documentsNamed(documents: readonly OwnerDocument[], name: string): OwnerDocument[] {
  const files = documents.filter((d) => d.fileNames.has(name));
  return files.length > 0 ? files : documents.filter((d) => d.storeNames.has(name));
}

/** Refuse to choose between several documents of an owner, naming each (T16569). */
function refuseAmbiguous(
  opts: { ownerId: string; toPath: string; dryRun?: boolean },
  documents: readonly OwnerDocument[],
): never {
  const names = documents.map(({ name }) => name).sort();
  const commands = names.map((name) => ({
    action: `Publish ${name}`,
    command: publishCommandFor(opts, name),
  }));
  // @sync-invariant none:input-shape the caller must name one of several documents; refused before anything is written
  throw new CleoError(
    ExitCode.VALIDATION_ERROR,
    `publishDocs: owner "${opts.ownerId}" has ${names.length} documents, name the one to publish: ${names.join(', ')}`,
    {
      codeName: 'E_DOC_AMBIGUOUS',
      fix: `Name one of them, for example: ${publishCommandFor(opts, names[0] ?? '')}`,
      alternatives: commands,
      details: {
        field: 'attachmentId',
        expected: 'the name of one document of the owner',
        ownerId: opts.ownerId,
        documents: names,
      },
    },
  );
}

/** The command that publishes one named document as the caller asked. */
function publishCommandFor(
  opts: { ownerId: string; toPath: string; dryRun?: boolean },
  name: string,
): string {
  return (
    `cleo docs publish ${shellQuote(name)} --for ${shellQuote(opts.ownerId)} --to ${shellQuote(opts.toPath)}` +
    (opts.dryRun === true ? ' --dry-run' : '')
  );
}

/**
 * Atomically publish an attachment from the docs SSoT to a git-tracked path.
 *
 * Reads the named document from the store and writes it to `toPath` using a
 * tmp-then-rename atomic pattern with `fsync` before close. `attachmentId` is a
 * slug or file name (the current version is published), or an attachment id or
 * SHA-256 (exactly that version). Omitted, the owner's only document is
 * published, and an owner with several is refused with their names (T16569).
 *
 * The current version is the text `docs fetch` shows, unless `docs sync` stored
 * a text that no version of the document records and that is newer than the
 * current version; a `W_DOC_SYNCED_TEXT_PUBLISHED` warning then says so.
 * Syncing back to a text the history already records therefore changes nothing
 * here, as in `docs fetch`: `docs update` does that.
 *
 * Path-escape guard: when `toPath` is relative it is joined under
 * `projectRoot`; absolute paths must resolve within `projectRoot` or a
 * Git-registered canonical task worktree of the same repository. Symlink
 * escapes remain blocked, including for new destination files. Otherwise,
 * writes require an explicit override: the caller passes `allowOutsideRoot: true`. This prevents an
 * attacker-controlled blob name from being published to an arbitrary path
 * via traversal sequences.
 *
 * Idempotency: writing the same bytes twice produces the same file SHA and
 * leaves the destination byte-identical (tmp-then-rename overwrites in-place).
 *
 * @param opts - Required `ownerId` and `toPath`, optional `attachmentId`,
 *               `projectRoot`, and `allowOutsideRoot`.
 * @returns Published path, SHA-256 digest of written bytes, byte count,
 *          blob name + sha256, and the owner ID.
 *
 * @throws {CleoError} `E_DOC_AMBIGUOUS` when `attachmentId` is omitted and the
 *                     owner has several documents.
 * @throws {CleoError} `E_NOT_FOUND` when no matching attachment is found for the owner.
 * @throws {Error} when the blob store cannot supply the bytes.
 * @throws {Error} when the resolved publish path escapes `projectRoot`
 *                 and `allowOutsideRoot` is not set.
 *
 * @epic T9626 (W0)
 * @task T9701 (ST-PUB-2a)
 *
 * @example
 * ```ts
 * const out = await publishDocs({ ownerId: 'T123', toPath: 'docs/spec.md' });
 * console.log(`Published ${out.bytes} bytes to ${out.publishedPath}`);
 * ```
 */
export async function publishDocs(opts: {
  ownerId: string;
  attachmentId?: string;
  toPath: string;
  projectRoot?: string;
  /** When true, allow writing to paths outside `projectRoot`. Default: `false`. */
  allowOutsideRoot?: boolean;
  /**
   * Run every check a real publish runs (owner, attachment, bytes, path
   * containment) and return what would be written, writing nothing — not
   * even the destination directory (T13919, T12583).
   */
  dryRun?: boolean;
  /**
   * The caller's working directory, passed by the CLI dispatch layer. When it
   * is a worktree at the project's canonical CLEO location, a relative
   * `toPath` resolves under that worktree, not the project root (T14135).
   * Omitted, a relative `toPath` resolves under the project root.
   */
  cwd?: string;
}): Promise<DocsPublishResult> {
  const root = opts.projectRoot ?? getProjectRoot();
  const blobs = await blobList(opts.ownerId, root).catch(() => []);

  // A full SHA-256 names one version. Anything else names a document, or, when
  // omitted, stands for the owner's only one.
  const reference = opts.attachmentId;
  let documents: OwnerDocument[] = [];
  let target: { name: string; sha256: string } | undefined = reference
    ? blobs.find((b) => b.sha256 === reference)
    : undefined;
  let canonicalBytes: Uint8Array | undefined;
  // The document the reference is a slug of, which is what `docs fetch` opens by it.
  let fetched: DocRef | null = null;
  // Which text is published, when `docs fetch` shows another one, and how to get that one.
  let warning: Parameters<typeof pushWarning>[0] | undefined;
  if (!target) {
    documents = await listOwnerDocuments(opts.ownerId, blobs, root);
    const registry = await hasDocRegistry(root);
    let matches = documents;
    if (reference) {
      const { resolveDocRef } = await import('./slug-rename.js');
      // T14288: a slug may be an old alias; one of another owner's docs names no file here.
      fetched = registry ? await resolveDocRef(root, reference, { quiet: true }) : null;
      const live = fetched?.slug ?? null;
      // A name a refusal printed is one document's own, so it comes first.
      const exact =
        documents.find((d) => d.name === reference) ??
        documents.find((d) => live !== null && d.slug === live);
      matches = exact ? [exact] : live === null ? documentsNamed(documents, reference) : [];
      // `docs list` shows a file entry without `.md`; an attachment id comes first.
      if (matches.length === 0 && live === null) {
        const byId = registry && (await createAttachmentStore().getMetadata(reference, root));
        if (!byId) matches = documents.filter((d) => d.fileNames.has(`${reference}.md`));
      }
    }
    if (matches.length > 1) refuseAmbiguous(opts, matches);
    const document = matches[0];
    // The file entry the reference names, when it is no slug: `docs fetch` shows its own text.
    const named =
      reference && fetched === null
        ? (document?.blobs.find(({ name }) => name === reference) ??
          document?.blobs.find(({ name }) => name === `${reference}.md`))
        : undefined;
    const synced = named && document?.unrecorded.includes(named) ? named : document?.synced;
    const publishesSynced = (entry: BlobListEntry, doc: string, current: string): void => {
      target = entry;
      const [shown, other] =
        reference && named && named !== entry
          ? [reference, publishCommandFor(opts, named.sha256)]
          : [doc, current];
      warning = {
        // @sync-invariant none:local-only the warning only says which of two stored texts is published; it rejects nothing
        code: 'W_DOC_SYNCED_TEXT_PUBLISHED',
        message:
          `the published text is the one \`docs sync\` stored as '${entry.name}', which no version of the document records; ` +
          `\`docs fetch ${shown}\` shows another one. For that text: \`${other}\``,
      };
    };

    // The registry says what the current version is (T14288: a slug resolves to
    // the doc's head). Text it never recorded comes from the manifest, when it
    // is newer than the head version or its file is named; a head without a time wins.
    const store = createAttachmentStore();
    let head: { id: string; sha256: string } | undefined;
    if (document?.slug) {
      const { resolveDocRef } = await import('./slug-rename.js');
      const { getConduitAttachmentVersion } = await import('../store/conduit-doc-history.js');
      const ref = await resolveDocRef(root, document.slug, { quiet: true });
      const version = ref?.headVersionUid
        ? await getConduitAttachmentVersion(root, ref.headVersionUid)
        : null;
      const { canonicalStoreTimestamp } = await import('../store/sync/timestamp-canon.js');
      // A doc without a head version yet has its current text in its own row, whose
      // date is then that text's; with one, that date can be an older text's.
      const written =
        ref?.identity === 'legacy'
          ? ref.ownRow.createdAt
          : version?.contentHash === ref?.sha256
            ? version?.createdAt
            : undefined;
      const recordedAt = Date.parse(canonicalStoreTimestamp(written ?? '') ?? '');
      if (synced && (synced === named || (synced.uploadedAt ?? 0) > recordedAt)) {
        // The head's text can stand in another doc's row, which this owner cannot name.
        const other =
          ref && ref.ownRow.sha256 === ref.sha256
            ? publishCommandFor(opts, ref.ownRow.id)
            : `cleo docs fetch ${shellQuote(document.slug)}`;
        publishesSynced(synced, document.slug, other);
      } else head = ref ? { id: ref.ownRow.id, sha256: ref.sha256 } : document.row;
    } else if (document && synced) {
      const { row } = document;
      if (row) publishesSynced(synced, row.id, publishCommandFor(opts, row.id));
      else target = synced;
    } else if (document) {
      head = document.row;
    } else if (reference && registry) {
      // Documents with one text share its row, which has the slug of the last one only. The
      // others are still this owner's while it has their text (T16544).
      const metadata = await store.getMetadata(fetched?.sha256 ?? reference, root);
      const owners = metadata ? await store.listRefs(metadata.id, root) : [];
      if (metadata && owners.some((ref) => ref.ownerId === opts.ownerId)) head = metadata;
      else target = blobs.find((b) => b.sha256 === (fetched ?? metadata)?.sha256);
    }
    if (head) {
      const { id, sha256 } = head;
      // T13362: bytes are read by content address, so text the store does not
      // hold fails loudly instead of publishing another version.
      const content = await blobReadBySha(sha256, root);
      // @sync-invariant none:local-only blob content identity protects this local file publication, not synced rows.
      if (!content) throw new Error(`publishDocs: could not read attachment "${id}" (${sha256})`);
      canonicalBytes = content;
      const entry = [...(document?.blobs ?? []), ...blobs].find((b) => b.sha256 === sha256);
      const attachment = (await store.getMetadata(id, root))?.attachment;
      target = {
        name:
          entry?.name ??
          (attachment?.kind === 'blob' && attachment.storageKey
            ? basename(attachment.storageKey)
            : (document?.slug ?? (await store.getExtras(id, root))?.slug ?? id)),
        sha256,
      };
      if (named && named.sha256 !== sha256)
        warning = {
          // @sync-invariant none:local-only the warning only says which of two stored texts is published; it rejects nothing
          code: 'W_DOC_CURRENT_VERSION_PUBLISHED',
          message:
            `the published text is the current version of '${document?.name}'; the file entry '${named.name}' holds an earlier one. ` +
            `For that text: \`${publishCommandFor(opts, named.sha256)}\``,
        };
    }
  }

  if (!target) {
    if (!opts.attachmentId && !blobs.length)
      // @sync-invariant none:local-only absent readable owner content prevents local publication; no synced state is changed.
      throw new Error(`publishDocs: no attachments found for owner "${opts.ownerId}"`);
    const names = documents.map(({ name }) => name).sort();
    // @sync-invariant none:input-shape a name that matches no document of the owner is refused before anything is written
    throw new CleoError(
      ExitCode.NOT_FOUND,
      `publishDocs: attachment "${opts.attachmentId}" not found for owner "${opts.ownerId}"`,
      {
        fix: names.length
          ? `Name a document of ${opts.ownerId}: ${names.join(', ')}`
          : `cleo docs add ${shellQuote(opts.ownerId)} <file>`,
        details: { field: 'attachmentId', actual: reference, documents: names },
      },
    );
  }

  const bytes = canonicalBytes ?? (await blobRead(opts.ownerId, target.name, root));
  if (!bytes) {
    throw new Error(
      `publishDocs: could not read blob "${target.name}" for owner "${opts.ownerId}"`,
    );
  }

  // Resolve to absolute, then enforce project-root containment unless opted out.
  // T14135: run from a canonical CLEO worktree, a relative --to lands in it.
  const worktreeDir =
    isAbsolute(opts.toPath) || opts.cwd === undefined
      ? null
      : await canonicalWorktreeProjectDir(root, opts.cwd);
  const relativeBase = worktreeDir ?? root;
  let publishedPath = isAbsolute(opts.toPath)
    ? resolvePath(opts.toPath)
    : resolvePath(relativeBase, opts.toPath);
  let publicationOrigin = relativeBase;

  if (!opts.allowOutsideRoot) {
    // T13376: validate in the SDK so every caller shares the same boundary.
    // Both lexical and real filesystem containment are required; registered
    // canonical task worktrees extend the root without an outside-root bypass.
    const canonicalRoot = await canonicalizePath(root);
    const lexicalPath = isAbsolute(opts.toPath)
      ? resolvePath(opts.toPath)
      : resolvePath(worktreeDir ?? canonicalRoot, opts.toPath);
    const validated = await validatedPublicationPath(root, lexicalPath);
    if (!('path' in validated)) {
      const canonicalWorktrees = join(
        resolveWorktreeRootForHash(computeProjectHash(canonicalRoot)),
        'T<id>',
      );
      const linkedWorktree = validated.refused === 'non-canonical-worktree';
      // T13919: a typed refusal (not E_INTERNAL), the same in dry-run and
      // execute; the CLI has no override. T14081: a linked worktree outside the
      // canonical CLEO path is refused by design (T13376) — say so and name the
      // two supported routes.
      // @sync-invariant none:input-shape the destination path is caller input; nothing is written or synced
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        linkedWorktree
          ? `publishDocs: refusing to publish into linked worktree "${validated.worktree}": only the canonical CLEO worktree path (${canonicalWorktrees}) is a publication target besides the project root "${root}" (T13376)`
          : `publishDocs: refusing to write outside projectRoot "${root}" (resolved to "${publishedPath}")`,
        {
          fix: linkedWorktree
            ? `Only canonical CLEO worktrees are publication targets (T13376). Either publish into the store's project root (cleo docs publish --to <path under ${root}>), or run from a CLEO-created worktree (cleo orchestrate spawn <taskId>, at ${canonicalWorktrees}).`
            : `Publish under the project root or a registered canonical task worktree (cleo worktree list); a relative --to resolves under ${root}.`,
          details: {
            field: 'toPath',
            expected: 'a path under the project root or a registered canonical task worktree',
            actual: publishedPath,
            projectRoot: root,
            ...(linkedWorktree ? { linkedWorktree: validated.worktree } : {}),
          },
        },
      );
    }
    publishedPath = validated.path;
    publicationOrigin = validated.origin;
  }

  if (warning) pushWarning(warning);

  if (opts.dryRun === true) {
    return {
      publishedPath,
      relativePath: relative(publicationOrigin, publishedPath),
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.byteLength,
      blobSha256: target.sha256,
      blobName: target.name,
      ownerId: opts.ownerId,
      dryRun: true,
    };
  }

  // Tmp name carries pid + random suffix so concurrent publishes never collide.
  const tmpPath = `${publishedPath}.cleo-publish-tmp.${process.pid}.${randomBytes(4).toString('hex')}`;

  await mkdir(dirname(publishedPath), { recursive: true });

  const { open, rename, unlink } = await import('node:fs/promises');
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tmpPath, 'w', 0o644);
    await handle.writeFile(bytes);
    // Flush page cache + metadata so a crash between rename and reboot does
    // not surface a zero-byte file under the destination path.
    await handle.sync();
  } finally {
    await handle?.close();
  }

  try {
    await rename(tmpPath, publishedPath);
  } catch (err) {
    // Cross-device rename is the most common cause; surface a clear error
    // rather than leaving a stray tmp file behind.
    await unlink(tmpPath).catch(() => {
      /* tmp already gone — nothing to clean. */
    });
    throw err;
  }

  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const relativePath = relative(publicationOrigin, publishedPath);

  return {
    publishedPath,
    relativePath,
    sha256,
    bytes: bytes.byteLength,
    blobSha256: target.sha256,
    blobName: target.name,
    ownerId: opts.ownerId,
  };
}

// ─── docs-publications ledger (T9703 prep — used by status drift detector) ────

/**
 * On-disk record of one published doc. Persisted as a row of the
 * `docs_publications` table in the project `cleo.db` (T13362) — the
 * deprecated `.cleo/docs-publications.json` sidecar is read-only legacy,
 * seeded into the table on first access by the publications-store shim.
 *
 * @epic T9626 (W0)
 * @task T9703 (ST-PUB-2c — drift detector)
 */
export interface DocsPublicationRecord {
  /** Owner entity ID whose blob was published (e.g. `"T123"`). */
  readonly ownerId: string;
  /** Attachment name as stored in the blob manifest. */
  readonly blobName: string;
  /** Project-root-relative path the bytes were written to. */
  readonly publishedPath: string;
  /** SHA-256 of the blob bytes at the time of publish. */
  readonly lastBlobSha: string;
  /** ISO-8601 timestamp of the latest publish event for this record. */
  readonly publishedAt: string;
}

/**
 * Load the docs-publications ledger.
 *
 * Reads the `docs_publications` store rows via the publications-store
 * accessor, which carries the one-time legacy-JSON seed shim (T13362). A
 * missing/empty ledger means "no publications recorded yet", never a hard
 * error.
 *
 * @internal
 */
export async function readPublicationsLedger(
  projectRoot: string,
): Promise<DocsPublicationRecord[]> {
  return readDocsPublications(projectRoot);
}

/**
 * Record a publish event in the docs-publications ledger.
 *
 * Upserts a `docs_publications` store row on `(ownerId, blobName,
 * publishedPath)`, refreshing `lastBlobSha` and `publishedAt` when the row
 * already exists so the ledger always reflects the latest known good
 * publication. New writes go to the store only — the deprecated JSON sidecar
 * is never updated (T13362).
 *
 * @param opts - Required record fields.
 * @epic T9626 (W0)
 * @task T9703 (ST-PUB-2c)
 */
export async function recordPublication(opts: {
  ownerId: string;
  blobName: string;
  publishedPath: string;
  lastBlobSha: string;
  projectRoot?: string;
}): Promise<void> {
  const root = opts.projectRoot ?? getProjectRoot();
  await upsertDocsPublication(root, {
    ownerId: opts.ownerId,
    blobName: opts.blobName,
    publishedPath: opts.publishedPath,
    lastBlobSha: opts.lastBlobSha,
  });
}

/**
 * List all recorded publications in the ledger.
 *
 * Returns an empty array when no publications exist.
 *
 * @epic T9626 (W0)
 * @task T9703 (ST-PUB-2c)
 */
export async function listPublications(opts?: {
  projectRoot?: string;
}): Promise<DocsPublicationRecord[]> {
  const root = opts?.projectRoot ?? getProjectRoot();
  return readDocsPublications(root);
}

// ─── syncFromGit (T9702 — reverse-ingest) ─────────────────────────────────────

/**
 * Result returned by {@link syncFromGit}.
 *
 * @epic T9626 (W0)
 * @task T9702 (ST-PUB-2b — reverse-ingest)
 */
export interface DocsSyncFromGitResult {
  /** Owner entity ID the file was ingested under. */
  readonly ownerId: string;
  /** Attachment name as stored in the blob manifest. */
  readonly blobName: string;
  /** Project-root-relative source path. */
  readonly sourcePath: string;
  /** SHA-256 of the bytes that were ingested. */
  readonly newSha: string;
  /** SHA-256 of the previously-stored blob with the same name, when present. */
  readonly oldSha?: string;
  /** Byte count of the ingested file. */
  readonly bytes: number;
  /**
   * What happened during ingest:
   *   - `created` — first time this `(ownerId, name)` pair was seen.
   *   - `updated` — content differs from the latest stored blob.
   *   - `noop`    — content sha matches the latest stored blob; no new blob was written.
   */
  readonly action: 'created' | 'updated' | 'noop';
}

/**
 * Ingest a git-tracked file as a new blob version on the docs SSoT.
 *
 * Reads `fromPath`, computes its SHA-256, and:
 *   - Returns `{action: 'noop'}` when the latest stored blob for
 *     `(ownerId, blobName)` already matches the content sha (idempotency).
 *   - Otherwise attaches a new blob via `CleoBlobStore.attach` and returns
 *     `{action: 'created' | 'updated', newSha, oldSha?}`.
 *
 * The `blobName` defaults to `path.basename(fromPath)` unless explicitly
 * passed. Use `--name <slug>` from the CLI to override.
 *
 * @param opts - Required `ownerId` and `fromPath`, optional `blobName`,
 *               `contentType`, and `projectRoot`.
 * @returns Action taken + before/after SHAs.
 *
 * @throws {Error} when `fromPath` cannot be read.
 *
 * @epic T9626 (W0)
 * @task T9702 (ST-PUB-2b)
 *
 * @example
 * ```ts
 * const out = await syncFromGit({ ownerId: 'T123', fromPath: 'docs/spec.md' });
 * if (out.action === 'noop') console.log('already in sync');
 * ```
 */
export async function syncFromGit(opts: {
  ownerId: string;
  fromPath: string;
  blobName?: string;
  contentType?: string;
  projectRoot?: string;
}): Promise<DocsSyncFromGitResult> {
  const root = opts.projectRoot ?? getProjectRoot();

  const sourceAbs = isAbsolute(opts.fromPath)
    ? resolvePath(opts.fromPath)
    : resolvePath(root, opts.fromPath);
  const sourceRel = relative(root, sourceAbs);

  const { readFile } = await import('node:fs/promises');
  let bytes: Buffer;
  try {
    bytes = await readFile(sourceAbs);
  } catch (cause) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    const err = new Error(`syncFromGit: cannot read "${sourceAbs}": ${msg}`);
    err.cause = cause;
    throw err;
  }

  const blobName = opts.blobName ?? sourceAbs.split(/[\\/]/).pop() ?? 'doc';
  const newSha = createHash('sha256').update(bytes).digest('hex');

  // Probe the existing manifest for a same-named blob.
  const existing = await blobList(opts.ownerId, root).catch(() => []);
  const latest = existing.find((b) => b.name === blobName);
  const oldSha = latest?.sha256;

  if (latest && latest.sha256 === newSha) {
    return {
      ownerId: opts.ownerId,
      blobName,
      sourcePath: sourceRel,
      newSha,
      oldSha,
      bytes: bytes.byteLength,
      action: 'noop',
    };
  }

  // Open the blob store and attach the new version. Same content under the
  // same name with a different sha overwrites the manifest row (LWW).
  const { CleoBlobStore } = await import('../store/llmtxt-blob-adapter.js');
  const store = new CleoBlobStore({ projectRoot: root });
  await store.open();
  try {
    await store.attach(
      opts.ownerId,
      blobName,
      new Uint8Array(bytes),
      opts.contentType ?? 'application/octet-stream',
    );
  } finally {
    await store.close();
  }

  return {
    ownerId: opts.ownerId,
    blobName,
    sourcePath: sourceRel,
    newSha,
    oldSha,
    bytes: bytes.byteLength,
    action: latest ? 'updated' : 'created',
  };
}

// ─── docs status (T9703 — drift detector) ─────────────────────────────────────

/**
 * Single drift item returned by {@link statusDocs}.
 *
 * @epic T9626 (W0)
 * @task T9703 (ST-PUB-2c)
 */
export interface DocsDriftItem {
  /** Owner entity ID the blob is attached to. */
  readonly ownerId: string;
  /** Attachment name in the blob manifest. */
  readonly blobName: string;
  /** Project-root-relative path the blob was published to. */
  readonly publishedPath: string;
  /**
   * SHA-256 of the blob THIS ledger row published (`lastBlobSha`). Two rows of
   * one owner at different blobs show different values here (T14633).
   */
  readonly blobSha: string;
  /**
   * SHA-256 of the doc's current head blob in the manifest (the docs SSoT),
   * which drift is judged against. Equals {@link blobSha} when the row
   * published the head; falls back to it when the manifest lacks the blob.
   */
  readonly headBlobSha: string;
  /** SHA-256 of the file at `publishedPath`, or `null` when missing. */
  readonly fileSha: string | null;
  /**
   * Drift classification:
   *   - `in-sync`  — headBlobSha === fileSha
   *   - `added`    — file exists on disk but no row in the manifest (rare; never set today)
   *   - `modified` — headBlobSha !== fileSha and file is present
   *   - `deleted`  — file is missing from disk and from the places below
   *   - `pending-merge` — missing here, present in a canonical CLEO worktree
   *     of the project that has not merged yet (T14135)
   *
   * A file missing from this checkout but tracked on the default branch is
   * judged from the default branch's bytes (`in-sync`/`modified`), since the
   * checkout only has not pulled the merge yet (T14135).
   */
  readonly drift: 'in-sync' | 'added' | 'modified' | 'deleted' | 'pending-merge';
  /** Where the bytes were read when not from this checkout: a default-branch ref or a worktree path (T14135). */
  readonly source?: string;
}

/**
 * Result returned by {@link statusDocs}.
 *
 * @epic T9626 (W0)
 * @task T9703 (ST-PUB-2c)
 */
export interface DocsStatusResult {
  /** Each recorded publication, with drift classification. */
  readonly items: readonly DocsDriftItem[];
  /** True when every item is `in-sync` or `pending-merge`. */
  readonly allInSync: boolean;
}

/**
 * Read `.cleo/docs-publications.json` and classify drift for each entry.
 *
 * Drift cases covered:
 *   - blob present + file present + matching sha → `in-sync`
 *   - blob present + file present + sha mismatch → `modified`
 *   - blob present + file missing                → `deleted`
 *
 * The `added` classification is reserved for files-on-disk-without-a-manifest-row
 * and is not produced today — `status` operates strictly on the ledger.
 *
 * @param opts - Optional `projectRoot` (store and ledger) and `checkoutRoot`
 *   (where the mirrors are read; default the project root). Run from a CLEO
 *   worktree, the mirrors are that worktree's (T14188).
 * @returns Items list + `allInSync` boolean. Suitable for CI exit-code gating
 *          (0 when `allInSync`, 2 otherwise).
 *
 * @epic T9626 (W0)
 * @task T9703 (ST-PUB-2c)
 *
 * @example
 * ```ts
 * const status = await statusDocs();
 * if (!status.allInSync) process.exit(2);
 * ```
 */
export async function statusDocs(opts?: {
  projectRoot?: string;
  checkoutRoot?: string;
}): Promise<DocsStatusResult> {
  const root = opts?.projectRoot ?? getProjectRoot();
  const checkout = opts?.checkoutRoot ?? root;
  const ledger = await readPublicationsLedger(root);
  if (ledger.length === 0) {
    return { items: [], allInSync: true };
  }

  const { readFile, stat } = await import('node:fs/promises');

  // The ledger drives WHICH paths to check and reports the blob each row
  // published; the latest manifest supplies the head sha drift is judged
  // against (T14633: never report the head as a row's published blob).
  const ownerCache = new Map<string, Map<string, string>>();
  async function getBlobSha(ownerId: string, blobName: string, ledgerSha: string): Promise<string> {
    let perOwner = ownerCache.get(ownerId);
    if (!perOwner) {
      perOwner = new Map();
      const rows = await blobList(ownerId, root).catch(() => []);
      for (const row of rows) perOwner.set(row.name, row.sha256);
      ownerCache.set(ownerId, perOwner);
    }
    return perOwner.get(blobName) ?? ledgerSha;
  }

  const items: DocsDriftItem[] = [];
  for (const row of ledger) {
    const filePath = resolvePublishedMirror(root, checkout, row.publishedPath);

    const headBlobSha = await getBlobSha(row.ownerId, row.blobName, row.lastBlobSha);

    let fileSha: string | null = null;
    let exists = false;
    try {
      await stat(filePath);
      exists = true;
    } catch {
      exists = false;
    }

    if (exists) {
      try {
        const data = await readFile(filePath);
        fileSha = createHash('sha256').update(data).digest('hex');
      } catch {
        fileSha = null;
      }
    }

    let drift: DocsDriftItem['drift'];
    let source: string | undefined;
    if (!exists || fileSha === null) {
      const elsewhere = await locateUnpulledMirror(root, row.publishedPath);
      if (elsewhere === null) {
        drift = 'deleted';
      } else if (elsewhere.kind === 'default-branch') {
        fileSha = elsewhere.sha256;
        source = elsewhere.source;
        drift = fileSha === headBlobSha ? 'in-sync' : 'modified';
      } else {
        source = elsewhere.source;
        drift = 'pending-merge';
      }
    } else if (fileSha === headBlobSha) {
      drift = 'in-sync';
    } else {
      drift = 'modified';
    }

    items.push({
      ownerId: row.ownerId,
      blobName: row.blobName,
      publishedPath: row.publishedPath,
      blobSha: row.lastBlobSha,
      headBlobSha,
      fileSha,
      drift,
      ...(source !== undefined ? { source } : {}),
    });
  }

  return {
    items,
    allInSync: items.every((i) => i.drift === 'in-sync' || i.drift === 'pending-merge'),
  };
}

/**
 * Resolve a `docs_publications` path to the file it names (T14195). An
 * absolute path is taken as-is; a relative path that leaves the project root
 * (a legacy row such as `../../Library/…/worktrees/<hash>/<id>/docs/x.md`) was
 * recorded against the project root, so it resolves there; any other relative
 * path resolves in the invoking checkout, whose mirrors are read (T14188).
 *
 * @param projectRoot - Project root the ledger rows were recorded against.
 * @param checkoutRoot - Checkout whose mirrors are read (a worktree or the root).
 * @param publishedPath - The row's `publishedPath`.
 * @returns Absolute path of the mirror file.
 */
export function resolvePublishedMirror(
  projectRoot: string,
  checkoutRoot: string,
  publishedPath: string,
): string {
  if (isAbsolute(publishedPath)) return publishedPath;
  const rel = relative(projectRoot, resolvePath(projectRoot, publishedPath));
  const leavesRoot = rel.startsWith('..') || isAbsolute(rel);
  return resolvePath(leavesRoot ? projectRoot : checkoutRoot, publishedPath);
}

/**
 * Find a mirror that is missing from this checkout only because the checkout
 * has not pulled it (T14135): tracked on the default branch (its bytes
 * hashed), or present in an unmerged worktree at the project's canonical
 * CLEO location. Null when the path is absolute, outside the project, or
 * found in neither place.
 *
 * @internal
 */
async function locateUnpulledMirror(
  root: string,
  publishedPath: string,
): Promise<
  | { kind: 'default-branch'; sha256: string; source: string }
  | { kind: 'worktree'; source: string }
  | null
> {
  if (isAbsolute(publishedPath)) return null;
  const rel = relative(root, resolvePath(root, publishedPath));
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  const top = gitToplevel(root);
  if (top === null) return null;
  const canonicalRoot = await canonicalizePath(root);
  const sub = relative(await canonicalizePath(top), canonicalRoot);
  const repoRel = (sub === '' ? rel : join(sub, rel)).split(sep).join('/');
  for (const ref of gitDefaultBranchRefs(top)) {
    try {
      const bytes = execFileSync(
        'git',
        ['show', `${ref}:${repoRel}`],
        boundedExecOptions({
          cwd: top,
          env: discoveryEnv(),
          timeout: 10000,
          maxBuffer: 64 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      );
      return {
        kind: 'default-branch',
        sha256: createHash('sha256').update(bytes).digest('hex'),
        source: ref,
      };
    } catch {
      // Not tracked on this ref; try the next.
    }
  }
  const base = resolveWorktreeRootForHash(computeProjectHash(canonicalRoot));
  let names: string[] = [];
  try {
    names = readdirSync(base);
  } catch {
    return null;
  }
  for (const name of names) {
    const candidate = join(base, name, sub, rel);
    if (existsSync(candidate)) return { kind: 'worktree', source: join(base, name) };
  }
  return null;
}
