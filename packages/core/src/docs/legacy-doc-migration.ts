/**
 * T13360 — honest migration of legacy docs into the re-keyed store
 * (spec `cleodocs-rearch-design` §5, D11165).
 *
 * Imports every legacy CleoDocs document (`docs_attachments` rows — the
 * D11-collapse twin of the legacy `attachments` registry) into the T13354
 * re-keyed conduit history family, inside the T13448 migration safety
 * harness:
 *
 *   backup → BEGIN IMMEDIATE → before-fingerprints → step → verify →
 *   COMMIT (only when every check passed) / ROLLBACK
 *
 * Honesty contract (the spec's words are the ACs):
 *
 *   - **Every imported history row is labeled `origin: 'migrated'`** — no
 *     imported row poses as native (AC1).
 *   - **No fabricated authors, no invented version numbers** — authors come
 *     from the legacy docs audit log's real `actor`; when no provenance
 *     exists the row is system-attributed (`system:migration`), the AC's
 *     sanctioned "system attribution", never an invented human (AC2).
 *     Version ordinals are derived from the real audit-event order.
 *   - **Dangling-pointer docs are content-captured or marked dangling** —
 *     a doc whose recorded path is missing or ephemeral (worktree/tmp) gets
 *     its bytes recovered from the content-addressed blob store when
 *     possible (captured); otherwise it is recorded in
 *     `conduit_doc_migration_ledger` with `status: 'dangling'`, the legacy
 *     pointer and the reason — never silently imported (AC3).
 *   - **Idempotent** — every write carries a NATURAL uid (doc slug; (doc
 *     uid, content hash, event timestamp); ledger slug), so a re-run derives
 *     the same uids and `ON CONFLICT DO NOTHING` turns it into a verified
 *     no-op; docs already in the ledger are skipped. The second run's
 *     harness verification proves zero deltas and unchanged hashes (AC4).
 *
 * The migration is exposed as `cleo docs migrate` (dispatch op
 * `docs.migrate`); it takes its own pre-step VACUUM INTO backup through the
 * harness and needs no `--force` (it is additive — nothing is deleted).
 *
 * Cross-device identity (T13638): the audit log (`docs-audit.jsonl`) is a
 * DEVICE-LOCAL file — it never syncs. Version identity therefore CANNOT
 * derive from a row's position in it (`evt-<i>` was v1 and diverged across
 * devices). Every imported version's natural uid is instead a pure function
 * of the version's real facts — (doc uid, content hash, event timestamp) —
 * so two devices migrating the same synced legacy doc derive IDENTICAL uids
 * for the same content whatever their local audit logs hold, and two
 * different contents can never collide on one uid. The doc uid, the ledger
 * receipt, and the head projection were already device-independent.
 *
 * Existing installs: a store that already ran the t13360 import keeps its
 * position-derived version uids — the ledger receipt makes the migration
 * one-shot per doc, so the content-derived derivation applies to newly
 * migrated rows only (accepted mixed state, per the task's (a) option; no
 * re-key migration, since the spec does not mandate one).
 *
 * @module
 * @task T13360
 * @task T13633 — review round 2: leaf HLC constant, native-conflict count,
 *   cross-device caveat
 * @task T13638 — version uids derived from (doc uid, content hash, event
 *   timestamp), never from the device-local audit position
 * @epic T13340
 * @saga T13339
 */

import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { DocsMigrateRekeySkip } from '@cleocode/contracts/operations/docs.js';
import { getCleoWorktreesRoot } from '@cleocode/paths';
import { and, asc, count, eq, isNotNull, isNull } from 'drizzle-orm';
import { getCleoDir } from '../paths.js';
import { atomicWrite, safeReadFile } from '../store/atomic.js';
import { readVerifiedBlobBytes } from '../store/blob-keep.js';
import {
  findConduitDocMigration,
  importMigratedConduitDoc,
  importMigratedConduitVersion,
  legacyDocIdentity,
  mirrorConduitDocMeta,
  type OldMigrateRekeyReceipt,
  planOldMigrateRekeys,
  recordConduitDocMigration,
  rekeyOldMigrateConduitDoc,
  resolveConduitDocUid,
  upsertConduitDocHead,
} from '../store/conduit-doc-history.js';
import {
  type MigrationRunReport,
  type MigrationStep,
  type MigrationStepReport,
  type MigrationStepVerificationSpec,
  runMigrationSteps,
} from '../store/migration-safety.js';
import { isYieldedDocSlug } from '../store/row-identity.js';
import {
  conduitAttachments,
  conduitAttachmentVersions,
  conduitDocHeads,
} from '../store/schema/cleo-project/conduit.js';
import { getDb, getNativeDb } from '../store/sqlite.js';
import { finishCaptureFrame, hasCaptureStamp, openCaptureFrame } from '../store/sync/capture.js';
import { encodeHlc, PRE_HLC_REPLICA } from '../store/sync/hlc.js';
import { docsAttachments } from '../store/tasks-schema.js';
import { readAuditLog } from './docs-audit.js';

/**
 * The honest system attribution for migrated rows with no real author
 * provenance (spec §5 "system attribution"). Never an invented human name.
 */
export const MIGRATION_SYSTEM_AUTHOR = 'system:migration';

/** A parsed `attachment_json` payload — only the shapes the migration needs. */
interface LegacyPayload {
  readonly kind: string;
  readonly path?: string;
  readonly mime?: string;
}

/** One history row to import for one doc. */
interface PlannedVersion {
  /** Real audit actor, or {@link MIGRATION_SYSTEM_AUTHOR}. */
  readonly authorAgentId: string;
  /** SHA-256 hex of this version's body. */
  readonly contentHash: string;
  /** Body size in bytes. */
  readonly sizeBytes: number;
  /** Measured token count. */
  readonly tokens: number;
  /** Real provenance instant (audit event ts, or the row's created_at). */
  readonly createdAt: string;
  /** Honest summary of what this row is. */
  readonly changeSummary: string;
}

/** The import decision for one legacy doc. */
/**
 * A doc whose registry row has no identity and whose bytes are not on this
 * device (D11279): it gets the identity every device mints for it (T14332),
 * with no version until its bytes arrive.
 */
interface PlannedAdopt {
  readonly slug: string;
  readonly legacySha256: string;
  readonly createdAt: string;
}

/**
 * An identity with no version and no head whose registry row's bytes are
 * local (D11279): it gets one root version whose uid and time derive from the
 * identity, the bytes and the row's birth, so every device heals it to the
 * same root.
 */
interface PlannedHeal {
  readonly docUid: string;
  readonly slug: string;
  readonly contentHash: string;
  readonly sizeBytes: number;
  readonly tokens: number;
  readonly createdAt: string;
}

interface PlannedDoc {
  readonly slug: string;
  readonly status: 'captured' | 'dangling';
  readonly reason: string;
  readonly legacyPath: string | null;
  readonly legacySha256: string;
  /** Captured bytes (null when dangling). */
  readonly content: Buffer | null;
  readonly format: string;
  readonly title: string | null;
  readonly createdAt: string;
  readonly versions: readonly PlannedVersion[];
  /** Doc-row author (author of the last imported version). */
  readonly fromAgentId: string;
}

/** Statically-declared per-table row deltas (fed to the harness verifier). */
export interface LegacyMigrationPlan {
  /** The single harness step executing this plan. */
  readonly step: MigrationStep;
  /** Rows the step will add per table (all zero on a re-run). */
  readonly expectedDelta: Readonly<Record<string, number>>;
  /** Planned doc imports (for reporting/tests). */
  readonly docs: readonly PlannedDoc[];
  /** Docs with no local bytes that get their identity only (D11279). */
  readonly adopt: readonly PlannedAdopt[];
  /** Identities with no version that get their root from local bytes (D11279). */
  readonly heal: readonly PlannedHeal[];
  /** Slugs of docs still on the pre-T14332 recipe that can move, re-keyed first (T14336). */
  readonly rekeys: readonly string[];
  /** Old-recipe docs that cannot move, each with its reason (T14336). */
  readonly rekeySkipped: readonly DocsMigrateRekeySkip[];
  readonly counts: {
    /** Docs the step would move off the pre-T14332 recipe (T14336); stuck docs are not counted. */
    readonly toRekey: number;
    readonly toCapture: number;
    readonly toMarkDangling: number;
    /** Docs already receipted by an earlier run (idempotency skips). */
    readonly toSkip: number;
    /**
     * Legacy slugs that already exist NATIVELY in `conduit_attachments` — the
     * migration never clobbers a native doc, and these are counted
     * explicitly (not silently lumped into `toSkip`) so the operator can
     * reconcile them by hand (T13633).
     */
    readonly nativeConflicts: number;
    /** Docs left for a later run by the `limit` bound (T14329); 0 when unbounded. */
    readonly remaining: number;
    readonly versions: number;
    /** Docs with no local bytes given their identity only (D11279). */
    readonly toAdopt: number;
    /** Identities with no version given their root version (D11279). */
    readonly toHeal: number;
  };
}

/** Tables a re-key rewrites in place (T14336): counted, never hash-checked. */
const REKEYED_TABLES: readonly string[] = [
  'conduit_attachments',
  'conduit_attachment_versions',
  'conduit_attachment_approvals',
  'conduit_attachment_contributors',
  'conduit_doc_heads',
  'conduit_doc_slug_aliases',
  'conduit_doc_migration_ledger',
  'section_crdt_states',
];

/** True when `absPath` is ephemeral — inside a CLEO/Claude worktree or tmp. */
function isEphemeralPath(absPath: string): 'worktree' | 'tmp' | null {
  const worktreesRoot = getCleoWorktreesRoot();
  if (absPath === worktreesRoot || absPath.startsWith(`${worktreesRoot}${sep}`)) {
    return 'worktree';
  }
  if (absPath.includes(`${sep}.claude${sep}worktrees${sep}`)) return 'worktree';
  const tmp = tmpdir();
  if (absPath.startsWith(`${tmp}${sep}`) || absPath.startsWith(`${sep}tmp${sep}`)) return 'tmp';
  return null;
}

/** Cheap whitespace token count — a measurement, never an invention. */
function countTokens(bytes: Buffer): number {
  let count = 0;
  let inWs = true;
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i] ?? 0;
    const ws = c === 32 || c === 9 || c === 10 || c === 13;
    if (!ws && inWs) count += 1;
    inWs = ws;
  }
  return count;
}

function parsePayload(raw: string): LegacyPayload | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as LegacyPayload;
    }
    return null;
  } catch {
    return null;
  }
}

function formatFromMime(mime: string | undefined, slug: string): string {
  if (mime?.includes('markdown')) return 'markdown';
  if (slug.toLowerCase().endsWith('.md')) return 'markdown';
  return 'text';
}

/**
 * Derive the import plan for every legacy doc — the SAME derivation runs in
 * `planLegacyDocMigration` (to declare the harness's expected deltas) and
 * inside the step (inside the transaction), so the deltas match by
 * construction and any divergence fails verification and rolls back.
 *
 * Read-only: never writes; reads the store, the blob files and the audit
 * log. With `opts.limit` it plans at most that many docs, oldest first, and
 * counts the rest in `remaining` (T14329).
 *
 * @internal Exported for tests.
 */
export async function deriveLegacyDocMigrationPlan(
  projectRoot: string,
  opts: { limit?: number } = {},
): Promise<{
  docs: PlannedDoc[];
  adopt: PlannedAdopt[];
  heal: PlannedHeal[];
  skipped: number;
  nativeConflicts: number;
  remaining: number;
  expectedDelta: Record<string, number>;
}> {
  const cleoDir = getCleoDir(projectRoot);
  const db = await getDb(projectRoot);
  // Oldest first, deterministically: a bounded run (T14329) always takes the
  // same docs, and the next run continues where it stopped.
  const rows = await db
    .select()
    .from(docsAttachments)
    .where(isNotNull(docsAttachments.slug))
    .orderBy(asc(docsAttachments.createdAt), asc(docsAttachments.id))
    .all();
  const audit = readAuditLog(projectRoot);

  const docs: PlannedDoc[] = [];
  const adopt: PlannedAdopt[] = [];
  const heal: PlannedHeal[] = [];
  let skipped = 0;
  let nativeConflicts = 0;
  let remaining = 0;
  for (const row of rows) {
    const slug = row.slug as string;
    if (isYieldedDocSlug(slug, row.uid)) {
      skipped += 1;
      continue;
    }
    // Idempotency: a doc already receipted (captured or dangling) is done.
    if ((await findConduitDocMigration(projectRoot, slug)) !== null) {
      skipped += 1;
      // D11279: a doc an earlier run marked dangling still gets its identity.
      if ((await resolveConduitDocUid(projectRoot, slug)) === null) {
        adopt.push({ slug, legacySha256: row.sha256, createdAt: row.createdAt });
        // Its bytes may be here now: the same run gives it its root version.
        const bytes = readVerifiedBlobBytes(cleoDir, row.sha256);
        if (bytes !== null) {
          heal.push({
            docUid: legacyDocIdentity(slug, row.createdAt, row.sha256).uid,
            slug,
            contentHash: row.sha256,
            sizeBytes: bytes.length,
            tokens: countTokens(bytes),
            createdAt: row.createdAt,
          });
        }
      }
      continue;
    }
    // Never clobber a native conduit doc that happens to share the slug —
    // counted explicitly so the operator can reconcile it (T13633).
    const existing = await db
      .select({ slug: conduitAttachments.slug })
      .from(conduitAttachments)
      .where(eq(conduitAttachments.slug, slug))
      .get();
    if (existing !== undefined && existing !== null) {
      nativeConflicts += 1;
      continue;
    }
    // T14329: a bounded run plans at most `limit` docs; the rest wait for the next run.
    if (opts.limit !== undefined && docs.length >= opts.limit) {
      remaining += 1;
      continue;
    }

    const payload = parsePayload(row.attachmentJson);
    const mime = payload?.mime;
    const fmt = formatFromMime(mime, slug);

    // ── dangling classification (doctor parity: missing OR ephemeral path) ──
    const pointerPath =
      payload !== null && typeof payload.path === 'string' && payload.path.length > 0
        ? payload.path
        : null;
    let danglingReason: string | null = null;
    if (payload === null) {
      danglingReason = 'unparseable-payload';
    } else if (payload.kind !== 'blob' && payload.kind !== 'local-file') {
      danglingReason = `no-local-content:${payload.kind}`;
    } else if (pointerPath !== null) {
      const abs = isAbsolute(pointerPath) ? pointerPath : resolve(projectRoot, pointerPath);
      const ephemeral = isEphemeralPath(abs);
      if (!existsSync(abs)) {
        danglingReason = 'path-missing';
      } else if (ephemeral !== null) {
        danglingReason = `path-ephemeral:${ephemeral}`;
      }
    }

    // ── content capture ──
    let content: Buffer | null = null;
    let capturedReason = 'captured';
    if (danglingReason === null) {
      if (payload?.kind === 'local-file' && pointerPath !== null) {
        const abs = isAbsolute(pointerPath) ? pointerPath : resolve(projectRoot, pointerPath);
        try {
          content = readFileSync(abs);
        } catch {
          danglingReason = 'path-unreadable';
        }
      } else {
        // T14329: blob store first, then the legacy tree; verified.
        content = readVerifiedBlobBytes(cleoDir, row.sha256);
        if (content === null) danglingReason = 'blob-bytes-missing';
      }
      if (content !== null && danglingReason !== null) {
        // Dangling pointer, bytes recovered from the content-addressed store.
        capturedReason = `recovered:${danglingReason}`;
        danglingReason = null;
      }
    } else if (danglingReason !== 'unparseable-payload' && payload?.kind !== undefined) {
      // Dangling pointer — try to recover the bytes by sha from the blob store.
      content = readVerifiedBlobBytes(cleoDir, row.sha256);
      if (content !== null) {
        capturedReason = `recovered:${danglingReason}`;
        danglingReason = null;
      }
    }

    if (danglingReason !== null || content === null) {
      docs.push({
        slug,
        status: 'dangling',
        reason: danglingReason ?? 'blob-bytes-missing',
        legacyPath: pointerPath,
        legacySha256: row.sha256,
        content: null,
        format: fmt,
        title: row.summary ?? null,
        createdAt: row.createdAt,
        versions: [],
        fromAgentId: MIGRATION_SYSTEM_AUTHOR,
      });
      adopt.push({ slug, legacySha256: row.sha256, createdAt: row.createdAt });
      continue;
    }

    // ── history reconstruction from the real audit log ──
    const events = audit.entries.filter(
      (e) => e.slug === slug && (e.op === 'docs.add' || e.op === 'docs.update'),
    );
    const versions: PlannedVersion[] = [];
    // T13638: two events with the SAME content at the SAME instant are one
    // logical version — the content-derived natural uid cannot tell them
    // apart, so a repeat would either no-op away honest history or parent a
    // version to itself. The first occurrence is kept; each repeat is a
    // collapsed duplicate write, counted into the survivor's summary.
    const seenVersionKeys = new Map<string, number>();
    const collapsedDuplicates = new Map<string, number>();
    for (const event of events) {
      if (event.sha256 === undefined) continue;
      // T14329: blob store first, then the legacy tree; verified, or an honest omission.
      const bytes = readVerifiedBlobBytes(cleoDir, event.sha256);
      if (bytes === null) continue;
      const versionKey = `${event.sha256}|${event.ts}`;
      const prior = seenVersionKeys.get(versionKey);
      if (prior !== undefined) {
        collapsedDuplicates.set(versionKey, (collapsedDuplicates.get(versionKey) ?? 0) + 1);
        continue;
      }
      seenVersionKeys.set(versionKey, versions.length);
      versions.push({
        authorAgentId:
          typeof event.actor === 'string' && event.actor.length > 0
            ? event.actor
            : MIGRATION_SYSTEM_AUTHOR,
        contentHash: event.sha256,
        sizeBytes: bytes.length,
        tokens: countTokens(bytes),
        createdAt: event.ts,
        changeSummary: `migrated from the legacy docs store (audit ${event.op} @ ${event.ts})`,
      });
    }
    for (const [versionKey, count] of collapsedDuplicates) {
      const index = seenVersionKeys.get(versionKey);
      if (index === undefined) continue;
      const survivor = versions[index];
      if (survivor === undefined) continue;
      versions[index] = {
        ...survivor,
        changeSummary: `${survivor.changeSummary}; collapsed ${count} duplicate audit event(s) with identical content and timestamp`,
      };
    }
    if (versions.length === 0) {
      // No recoverable audit history — one content-capture version, honestly
      // system-attributed. Never invented authors or ordinals.
      versions.push({
        authorAgentId: MIGRATION_SYSTEM_AUTHOR,
        contentHash: row.sha256,
        sizeBytes: content.length,
        tokens: countTokens(content),
        createdAt: row.createdAt,
        changeSummary: 'migrated from the legacy docs store (content capture; no audit provenance)',
      });
    }

    docs.push({
      slug,
      status: 'captured',
      reason: capturedReason,
      legacyPath: pointerPath,
      legacySha256: row.sha256,
      content,
      format: fmt,
      title: row.summary ?? null,
      createdAt: row.createdAt,
      versions,
      fromAgentId: versions[versions.length - 1]?.authorAgentId ?? MIGRATION_SYSTEM_AUTHOR,
    });
  }

  // D11279: an identity adopted with no head (a rename, or a write whose
  // identity was deferred) gets its root version from the row's local bytes.
  const headless = await db
    .select({
      docUid: conduitAttachments.uid,
      slug: docsAttachments.slug,
      sha256: docsAttachments.sha256,
      createdAt: docsAttachments.createdAt,
    })
    .from(conduitAttachments)
    .innerJoin(docsAttachments, eq(docsAttachments.slug, conduitAttachments.slug))
    .leftJoin(conduitDocHeads, eq(conduitDocHeads.attachmentUid, conduitAttachments.uid))
    .leftJoin(
      conduitAttachmentVersions,
      eq(conduitAttachmentVersions.attachmentUid, conduitAttachments.uid),
    )
    .where(and(isNull(conduitDocHeads.attachmentUid), isNull(conduitAttachmentVersions.uid)))
    .all();
  for (const row of headless) {
    if (!row.docUid || !row.slug) continue;
    const bytes = readVerifiedBlobBytes(cleoDir, row.sha256);
    if (bytes === null) continue;
    heal.push({
      docUid: row.docUid,
      slug: row.slug,
      contentHash: row.sha256,
      sizeBytes: bytes.length,
      tokens: countTokens(bytes),
      createdAt: row.createdAt,
    });
  }

  const expectedDelta: Record<string, number> = {
    conduit_attachments: 0,
    conduit_attachment_versions: 0,
    conduit_doc_heads: 0,
    conduit_doc_migration_ledger: 0,
  };
  for (const doc of docs) {
    expectedDelta['conduit_doc_migration_ledger'] += 1;
    if (doc.status === 'captured') {
      expectedDelta['conduit_attachments'] += 1;
      expectedDelta['conduit_attachment_versions'] += doc.versions.length;
      expectedDelta['conduit_doc_heads'] += 1;
    }
  }
  expectedDelta['conduit_attachments'] += adopt.length;
  expectedDelta['conduit_attachment_versions'] += heal.length;
  expectedDelta['conduit_doc_heads'] += heal.length;
  return { docs, adopt, heal, skipped, nativeConflicts, remaining, expectedDelta };
}

/**
 * Plan the migration: derive the work, declare the harness's expected deltas,
 * and build the single harness step. Call immediately before
 * {@link runLegacyDocMigration} — the plan and the step re-derive from the
 * same state, and the harness fails verification (rolling back) if a
 * concurrent write lands in between.
 *
 * @param opts.projectRoot - Absolute path to the CLEO project root.
 * @param opts.limit - At most this many docs, oldest first (T14329); unbounded when omitted.
 * @param opts.onRekey - Receives one receipt per doc the step re-keys (T14336).
 * @returns The plan (step + declared deltas + per-doc decisions).
 * @task T13360
 */
export async function planLegacyDocMigration(opts: {
  projectRoot: string;
  limit?: number;
  onRekey?: (receipt: OldMigrateRekeyReceipt) => void;
}): Promise<LegacyMigrationPlan> {
  const bound = opts.limit !== undefined ? { limit: opts.limit } : {};
  const derived = await deriveLegacyDocMigrationPlan(opts.projectRoot, bound);
  // T14336: only docs that can move make work; a stuck doc is reported, not retried.
  const { movable: rekeys, skipped: rekeySkipped } = await planOldMigrateRekeys(opts.projectRoot);
  // A re-key moves rows without adding any: the counts hold, the bytes do not.
  const native = getNativeDb(opts.projectRoot);
  // One frame covers every re-key. Keep the normal count check on the frame table.
  if (rekeys.length && native && hasCaptureStamp(native)) derived.expectedDelta['_sync_frame'] = 1;
  const verify: MigrationStepVerificationSpec = {
    expectedDelta: derived.expectedDelta,
    ...(rekeys.length > 0 ? { skipHash: REKEYED_TABLES } : {}),
  };
  const step: MigrationStep = {
    name: 'migrate-legacy-docs',
    description:
      'move pre-T14332 migrated docs onto the shared identity (T14336), then import legacy docs + history into the re-keyed conduit store (T13360, spec §5)',
    verify,
    run: async ({ db, projectRoot, log }) => {
      // T14336: docs the pre-T14332 recipe imported move onto the shared
      // identity first, in one frame, so their K ops travel as one txn.
      const { movable: slugs } = await planOldMigrateRekeys(projectRoot);
      if (slugs.length > 0) {
        db.exec('PRAGMA defer_foreign_keys = ON');
        const frame = openCaptureFrame(db, 'rekey', null);
        for (const slug of slugs) {
          const receipt = await rekeyOldMigrateConduitDoc(projectRoot, slug);
          if (receipt === null) continue;
          opts.onRekey?.(receipt);
          log(
            `re-keyed: ${slug} ${receipt.oldUid} -> ${receipt.newUid} ` +
              `(${receipt.versionsRepointed} version(s), ${receipt.versionsRekeyed} re-keyed)`,
          );
        }
        finishCaptureFrame(db, frame);
      }
      const plan = await deriveLegacyDocMigrationPlan(projectRoot, bound);
      for (const doc of plan.docs) {
        if (doc.status === 'dangling') {
          await recordConduitDocMigration(projectRoot, {
            slug: doc.slug,
            docUid: null,
            status: 'dangling',
            reason: doc.reason,
            ...(doc.legacyPath !== null ? { legacyPath: doc.legacyPath } : {}),
            legacySha256: doc.legacySha256,
            versionsImported: 0,
          });
          log(`marked dangling: ${doc.slug} (${doc.reason})`);
          continue;
        }
        const { uid: docUid } = await importMigratedConduitDoc(projectRoot, {
          slug: doc.slug,
          legacySha256: doc.legacySha256,
          createdAt: doc.createdAt,
        });
        let parentUid: string | null = null;
        let lastVersionUid = '';
        let ordinal = 0;
        for (const version of doc.versions) {
          ordinal += 1;
          const { uid } = await importMigratedConduitVersion(projectRoot, {
            attachmentUid: docUid,
            parentVersionUid: parentUid,
            authorAgentId: version.authorAgentId,
            storageKey: `sha256:${version.contentHash}`,
            contentHash: version.contentHash,
            sizeBytes: version.sizeBytes,
            tokens: version.tokens,
            versionNumber: ordinal,
            createdAt: version.createdAt,
            changeSummary: version.changeSummary,
            slug: doc.slug,
          });
          parentUid = uid;
          lastVersionUid = uid;
        }
        // Head projection: a deterministic HLC (pre-replica, phys = the last
        // version's real timestamp) so a re-run's upsert is a stable no-op on
        // every device — no spurious conflict records (AC4).
        const lastVersion = doc.versions[doc.versions.length - 1];
        if (lastVersion !== undefined && lastVersionUid.length > 0) {
          await upsertConduitDocHead(projectRoot, {
            attachmentUid: docUid,
            headVersionUid: lastVersionUid,
            headHlc: encodeHlc({
              phys: Date.parse(lastVersion.createdAt),
              ctr: ordinal,
              replica: PRE_HLC_REPLICA,
            }),
          });
        }
        await recordConduitDocMigration(projectRoot, {
          slug: doc.slug,
          docUid,
          status: 'captured',
          reason: doc.reason,
          ...(doc.legacyPath !== null ? { legacyPath: doc.legacyPath } : {}),
          legacySha256: doc.legacySha256,
          versionsImported: doc.versions.length,
        });
        log(`captured: ${doc.slug} (${doc.versions.length} version(s))`);
      }
      // D11279: identities for docs with no local bytes, then root versions for
      // identities with none, each derived from the doc's facts so every device
      // writes the same rows.
      for (const doc of plan.adopt) {
        await importMigratedConduitDoc(projectRoot, {
          slug: doc.slug,
          legacySha256: doc.legacySha256,
          createdAt: doc.createdAt,
        });
        log(`identity: ${doc.slug} (its bytes are not on this device)`);
      }
      for (const doc of plan.heal) {
        const { uid } = await importMigratedConduitVersion(projectRoot, {
          attachmentUid: doc.docUid,
          parentVersionUid: null,
          authorAgentId: MIGRATION_SYSTEM_AUTHOR,
          storageKey: `sha256:${doc.contentHash}`,
          contentHash: doc.contentHash,
          sizeBytes: doc.sizeBytes,
          tokens: doc.tokens,
          versionNumber: 1,
          createdAt: doc.createdAt,
          changeSummary: 'root version from the registry row: the identity had no version (D11279)',
          slug: doc.slug,
        });
        await upsertConduitDocHead(projectRoot, {
          attachmentUid: doc.docUid,
          headVersionUid: uid,
          headHlc: encodeHlc({ phys: Date.parse(doc.createdAt), ctr: 1, replica: PRE_HLC_REPLICA }),
        });
        log(`root version: ${doc.slug}`);
      }
      // T14288: supersession pointers name other docs' uids, so a doc imported
      // before its successor is mirrored again once every identity exists.
      for (const doc of plan.docs) {
        if (doc.status === 'captured') await mirrorConduitDocMeta(projectRoot, { slug: doc.slug });
      }
      log(
        `legacy docs migration applied: ${plan.docs.filter((d) => d.status === 'captured').length} captured, ` +
          `${plan.docs.filter((d) => d.status === 'dangling').length} dangling, ` +
          `${plan.skipped} already migrated, ${plan.nativeConflicts} native-conflict skips`,
      );
    },
  };
  return {
    step,
    expectedDelta: derived.expectedDelta,
    docs: derived.docs,
    adopt: derived.adopt,
    heal: derived.heal,
    rekeys,
    rekeySkipped,
    counts: {
      toRekey: rekeys.length,
      toCapture: derived.docs.filter((d) => d.status === 'captured').length,
      toMarkDangling: derived.docs.filter((d) => d.status === 'dangling').length,
      toSkip: derived.skipped,
      nativeConflicts: derived.nativeConflicts,
      remaining: derived.remaining,
      versions: derived.docs.reduce((n, d) => n + d.versions.length, 0),
      toAdopt: derived.adopt.length,
      toHeal: derived.heal.length,
    },
  };
}

/** Result wrapper around the harness run report. */
export interface LegacyMigrationRunResult {
  /**
   * The harness report (backup receipt, per-table verification, transaction).
   * A dry run, or a run whose plan touches no doc, runs no step: the report
   * is `completed` with no steps, so no snapshot is written (T14331).
   */
  readonly report: MigrationRunReport;
  /** Counts from the plan that built the step. */
  readonly counts: LegacyMigrationPlan['counts'];
  /** True when the harness step did not run (a dry run, or nothing to migrate). */
  readonly skippedStep: boolean;
  /** One receipt per doc moved onto the shared identity (T14336); empty when none. */
  readonly rekeyed: readonly OldMigrateRekeyReceipt[];
  /** Old-recipe docs that cannot move, each with its reason (T14336); reported on every run. */
  readonly rekeySkipped: readonly DocsMigrateRekeySkip[];
}

/**
 * Run the legacy docs migration inside the T13448 harness: pre-step VACUUM
 * INTO backup → BEGIN IMMEDIATE → before-fingerprints → import → verify →
 * COMMIT, or ROLLBACK on any failure (the failed step is never visible).
 * Additive only — nothing is deleted, so no `force` is required.
 *
 * @param opts.projectRoot - Absolute path to the CLEO project root.
 * @param opts.db - Live native handle on the project store (chokepoint-opened).
 * @param opts.cwd - Invocation directory (the restore path's worktree guard).
 * @param opts.limit - At most this many docs per run, oldest first (T14329);
 *   unbounded when omitted. `counts.remaining` says how many are left.
 * @param opts.dryRun - Plan only (T14331): report the counts, write nothing.
 * @param opts.onStepReport - Optional per-step report sink.
 * @returns The harness report plus plan counts.
 * @task T13360
 */
export async function runLegacyDocMigration(opts: {
  projectRoot: string;
  db: DatabaseSync;
  cwd: string;
  limit?: number;
  dryRun?: boolean;
  onStepReport?: (report: MigrationStepReport) => void;
}): Promise<LegacyMigrationRunResult> {
  const rekeyed: OldMigrateRekeyReceipt[] = [];
  const plan = await planLegacyDocMigration({
    projectRoot: opts.projectRoot,
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    onRekey: (receipt) => rekeyed.push(receipt),
  });
  // T14331: a dry run, or a plan that touches nothing, runs no step, so no
  // pre-step snapshot (a full copy of the store) is written for a no-op.
  if (
    opts.dryRun === true ||
    (plan.docs.length === 0 &&
      plan.rekeys.length === 0 &&
      plan.adopt.length === 0 &&
      plan.heal.length === 0)
  ) {
    return {
      report: { status: 'completed', steps: [], haltedStep: null, failure: null },
      counts: plan.counts,
      skippedStep: true,
      rekeyed,
      rekeySkipped: plan.rekeySkipped,
    };
  }
  const report = await runMigrationSteps([plan.step], {
    db: opts.db,
    projectRoot: opts.projectRoot,
    cwd: opts.cwd,
    onStepReport: opts.onStepReport,
  });
  // A rolled-back step re-keyed nothing.
  return {
    report,
    counts: plan.counts,
    skippedStep: false,
    rekeyed: report.status === 'completed' ? rekeyed : [],
    rekeySkipped: plan.rekeySkipped,
  };
}

/** Project roots whose doc identities are being ensured in this process. */
const ensuringRoots = new Set<string>();

/** Avoid repeating a full scan per slug, but retry transient failures on long-lived handles. */
const ensuredOutcome = new WeakMap<
  DatabaseSync,
  { readonly counts: string; readonly failure: string | null; readonly retryAt: number }
>();

/**
 * Why the last automatic doc-identity migration on this store's open handle
 * failed (a blocked backups directory, a verification mismatch), or null when
 * it completed or has not run (D11279). Only on that failure does a slug
 * resolve to its registry row, read-only.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @returns The harness failure, or null.
 * @task T14288
 */
export async function docIdentityMigrationFailure(projectRoot: string): Promise<string | null> {
  await getDb(projectRoot);
  const native = getNativeDb(projectRoot);
  return native ? (ensuredOutcome.get(native)?.failure ?? null) : null;
}

/** The doc-table counts that decide whether {@link ensureDocIdentities} has new work. */
async function docTableCounts(projectRoot: string): Promise<string> {
  const db = await getDb(projectRoot);
  const [rows, identities, heads] = await Promise.all([
    db.select({ n: count() }).from(docsAttachments).where(isNotNull(docsAttachments.slug)).get(),
    db.select({ n: count() }).from(conduitAttachments).get(),
    db.select({ n: count() }).from(conduitDocHeads).get(),
  ]);
  return `${rows?.n ?? 0}:${identities?.n ?? 0}:${heads?.n ?? 0}`;
}

/**
 * Give every legacy doc of a store its identity and head, with no command
 * (D11279): the first doc resolve that meets a doc with no identity, or with
 * no head, runs the harness migration `cleo docs migrate` runs (backup, one
 * transaction, verified deltas, a receipt per doc, so a second run is a
 * no-op). It captures legacy docs, gives a doc whose bytes are not on this
 * device its identity, and gives an identity with no version its root from
 * the row's local bytes, every row derived from the doc's facts so two
 * devices converge. A store is never refused. It re-runs only when a doc row
 * arrived since a successful run, or a failed run can be retried. Inside an open
 * transaction, or while this root is already being ensured, it does nothing
 * and the next resolve retries.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @returns The harness report, or null when nothing ran.
 * @task T14288
 */
export async function ensureDocIdentities(
  projectRoot: string,
): Promise<LegacyMigrationRunResult | null> {
  if (ensuringRoots.has(projectRoot)) return null;
  ensuringRoots.add(projectRoot);
  try {
    await getDb(projectRoot);
    const native = getNativeDb(projectRoot);
    if (!native || native.isTransaction) return null;
    const prior = ensuredOutcome.get(native);
    if (
      prior &&
      (prior.failure === null || Date.now() < prior.retryAt) &&
      prior.counts === (await docTableCounts(projectRoot))
    )
      return null;
    // The same failed automatic step must not rotate out good snapshots on each CLI invocation.
    const receipt = resolve(getCleoDir(projectRoot), 'logs', 'doc-identity.retry');
    const retry = Number(await safeReadFile(receipt));
    if (Number.isFinite(retry) && Date.now() < retry) {
      ensuredOutcome.set(native, {
        counts: await docTableCounts(projectRoot),
        retryAt: retry,
        failure:
          'a previous automatic migration failed. Use `cleo docs migrate` to retry explicitly',
      });
      return null;
    }
    const run = await runLegacyDocMigration({ projectRoot, db: native, cwd: projectRoot });
    const failure =
      run.report.status === 'completed'
        ? null
        : (run.report.failure ?? `the migration ${run.report.status}`);
    const retryAt = Date.now() + (run.report.steps[0]?.backup ? 3_600_000 : 30_000);
    ensuredOutcome.set(native, { retryAt, counts: await docTableCounts(projectRoot), failure });
    if (failure !== null) await atomicWrite(receipt, String(retryAt), { mode: 0o600 });
    return run;
  } finally {
    ensuringRoots.delete(projectRoot);
  }
}
