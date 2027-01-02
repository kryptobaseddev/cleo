/**
 * Receipted, reversible supersede chains for BRAIN observations (T13061).
 *
 * Consolidation retires observations two ways: dedup (an exact `content_hash`
 * match keeps one row) and cluster summaries (old similar rows fold into one
 * summary row). Both used to lose information: dedup set `invalid_at` with no
 * pointer, and summaries prefixed the originals' narratives with `[ARCHIVED]`.
 * Both now go through {@link supersedeWithReceipt}:
 *
 * - Retired rows keep their content. They gain `superseded_by` (the survivor
 *   or summary) and `invalid_at`, so recall leaves them out by default and
 *   `includeHistory` brings them back.
 * - Citations move to the survivor once: a link applies only while both rows
 *   are current, so a repeated run moves nothing.
 * - A receipt with the pre-run image of every touched row is written before
 *   the first write. {@link rollbackObservationSupersede} restores that image
 *   and deletes the rows the run created (`cleo memory supersede-rollback`).
 *
 * {@link repairObservationLinks} repairs the rows whose successor is missing or loops
 * (T16390) or that lack only an end date (T16458), in either store, and leaves a receipt that
 * the same rollback reads.
 *
 * Modelled on the receipted repairs of `cleo doctor knowledge` and the
 * auto-row quarantine receipt (memory/auto-row-quarantine.ts).
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @module memory/observation-supersede
 * @task T13061
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ObservationLinkChange,
  ObservationLinkChoices,
  ObservationLinkRepairResult,
} from '@cleocode/contracts/knowledge-health';
import { z } from 'zod';
import { writeJsonFileAtomic } from '../store/file-utils.js';
import {
  inGlobalCaptureFrame,
  inProjectCaptureFrame,
  type ObservationSupersedeImage,
  type ObservationSupersedeLink,
  readObservationSupersedeImages,
  restoreEvictedMemoriesNative,
  restoreObservationSupersedesNative,
  supersedeObservationsNative,
  writeObservationLinksNative,
} from '../store/memory-accessor.js';
import { type MemoryEvictionReceipt, parseEvictionReceipt } from './stale-eviction.js';

/** What retired the observations. */
export type ObservationSupersedeKind = 'dedup' | 'consolidate';

/** Durable record of one supersede run, written before its first write. */
export interface ObservationSupersedeReceipt {
  /** Receipt format. */
  version: 1;
  /** What retired the rows. */
  kind: ObservationSupersedeKind;
  /** Timestamp written to `invalid_at`/`updated_at`; rollback matches on it. */
  supersededAt: string;
  /** `started` until the supersede committed, then `complete`. */
  status: 'started' | 'complete';
  /** Planned links. */
  links: ObservationSupersedeLink[];
  /** Rows the run inserts (consolidation summaries); rollback deletes them. */
  created: string[];
  /** Pre-run image of every retired row and pre-existing survivor. */
  before: ObservationSupersedeImage[];
  /** Links that applied, once complete. */
  applied?: ObservationSupersedeLink[];
}

/** Durable record of one repair of broken links (T16390), written before its first write. */
interface ObservationLinkReceipt {
  version: 1;
  kind: 'links';
  store: ObservationLinkRepairResult['store'];
  repairedAt: string;
  /** Who applied it, as the caller says. */
  actor: string;
  /** `started` until the repair committed, then `complete`. */
  status: 'started' | 'complete';
  changes: ObservationLinkChange[];
}

/** Error with a stable code for the CLI envelope. */
export class ObservationSupersedeError extends Error {
  /**
   * @param code - Stable error code.
   * @param message - Human-readable explanation.
   */
  constructor(
    readonly code: 'E_SUPERSEDE_RECEIPT' | 'E_SUPERSEDE_LINKS' | 'E_SUPERSEDE_ROLLBACK',
    message: string,
  ) {
    super(message);
    this.name = 'ObservationSupersedeError';
  }
}

/**
 * Default receipt path for a run (gitignored backups).
 *
 * @param projectRoot - Project root.
 * @param kind - What retired the rows.
 * @param supersededAt - ISO timestamp of the run.
 * @returns Absolute receipt path.
 * @example
 * ```ts
 * defaultSupersedeReceiptPath(root, 'dedup', '2026-12-06T00:00:00.000Z');
 * ```
 */
export function defaultSupersedeReceiptPath(
  projectRoot: string,
  kind: ObservationSupersedeKind | 'links',
  supersededAt: string,
): string {
  return join(
    projectRoot,
    '.cleo',
    'backups',
    'brain-supersede',
    `${kind}-${supersededAt.replace(/[:.]/g, '-')}.json`,
  );
}

/** Write a receipt atomically, creating its directory. */
function writeReceipt(
  path: string,
  receipt: ObservationSupersedeReceipt | ObservationLinkReceipt,
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeJsonFileAtomic(path, receipt);
}

/**
 * Supersede observations with a receipt: record the pre-run image, run
 * `create` (the rows the links point at, if the run makes them), apply the
 * links in one transaction, then mark the receipt complete.
 *
 * @param nativeDb - The project brain handle.
 * @param options - Run kind, timestamp, links, created row ids, receipt path and the optional `create` step.
 * @returns The completed receipt; `applied` is empty when nothing changed.
 * @example
 * ```ts
 * const receipt = await supersedeWithReceipt(nativeDb, {
 *   kind: 'dedup', supersededAt, links, created: [], receiptPath,
 * });
 * ```
 */
export async function supersedeWithReceipt(
  nativeDb: DatabaseSync,
  options: {
    kind: ObservationSupersedeKind;
    supersededAt: string;
    links: readonly ObservationSupersedeLink[];
    created: readonly string[];
    receiptPath: string;
    create?: () => Promise<void>;
  },
): Promise<ObservationSupersedeReceipt> {
  const created = new Set(options.created);
  const touched = options.links
    .flatMap((link) => [link.id, link.survivorId])
    .filter((id) => !created.has(id));
  const receipt: ObservationSupersedeReceipt = {
    version: 1,
    kind: options.kind,
    supersededAt: options.supersededAt,
    status: 'started',
    links: [...options.links],
    created: [...options.created],
    before: readObservationSupersedeImages(nativeDb, touched),
  };
  writeReceipt(options.receiptPath, receipt);
  await options.create?.();
  const applied = supersedeObservationsNative(nativeDb, options.links, options.supersededAt);
  const complete: ObservationSupersedeReceipt = { ...receipt, status: 'complete', applied };
  writeReceipt(options.receiptPath, complete);
  return complete;
}

/** Run one write on the named store, in one transaction that syncs as one. */
function inStore<T>(
  store: ObservationLinkReceipt['store'],
  projectRoot: string,
  write: (db: DatabaseSync) => T,
): Promise<T> {
  return store === 'global'
    ? inGlobalCaptureFrame(write)
    : inProjectCaptureFrame(projectRoot, write);
}

/**
 * Preview or apply the caller's choices for observations hidden behind a successor that is
 * missing or loops (T16390). An apply checks every row again inside its one transaction and
 * changes all of them or none. No row is deleted and no text is written.
 *
 * @param projectRoot - Project whose store, or whose backups folder for the global store, is used.
 * @param options - The store, the choices, and `actor` to apply; without it nothing is written.
 *   While received changes wait to be applied, an apply brings a row whose successor is
 *   missing back only with `confirmMissing`: that successor may be among them.
 * @returns The changed rows before and after, their number, and the receipt of an apply, which
 *   names every row.
 * @throws ObservationSupersedeError when a row is not broken or a successor is not current.
 * @example
 * ```ts
 * await repairObservationLinks(root, { store: 'project', choices: [{ id: 'O-1', choice: 'end' }] });
 * ```
 */
export async function repairObservationLinks(
  projectRoot: string,
  options: {
    store: ObservationLinkRepairResult['store'];
    choices: ObservationLinkChoices;
    actor?: string;
    confirmMissing?: boolean;
  },
): Promise<ObservationLinkRepairResult> {
  const { store, choices, actor } = options;
  const { MAX_LISTED_UNDATED, planObservationLinkRepairs } = await import('./supersede-repair.js');
  const { unappliedCount } = await import('../store/sync/inbox.js');
  const repairedAt = new Date().toISOString();
  const planOn = (db: DatabaseSync): ObservationLinkChange[] => {
    const plan = planObservationLinkRepairs(db, choices, repairedAt);
    // @sync-invariant none:input-shape a row that is not broken refuses the whole repair before any write
    if (!plan.ok) throw new ObservationSupersedeError('E_SUPERSEDE_LINKS', plan.reason);
    return plan.changes;
  };
  /** The rows to print: all the caller named, or the first of a bulk repair. */
  const listed = (
    changes: ObservationLinkChange[],
    where: string,
  ): Pick<ObservationLinkRepairResult, 'total' | 'changes' | 'note'> =>
    choices === 'end-date' && changes.length > MAX_LISTED_UNDATED
      ? {
          total: changes.length,
          changes: changes.slice(0, MAX_LISTED_UNDATED),
          note: `Only the first ${MAX_LISTED_UNDATED} of ${changes.length} rows are shown. ${where}`,
        }
      : { total: changes.length, changes };
  const { resolveDualScopeDbPath } = await import('../store/dual-scope-db.js');
  const path = resolveDualScopeDbPath(store, projectRoot);
  if (!existsSync(path))
    // @sync-invariant none:local-only a store that does not exist is not created
    throw new ObservationSupersedeError('E_SUPERSEDE_LINKS', `There is no ${store} store yet.`);
  if (actor === undefined) {
    const { openCleoDbSnapshot } = await import('../store/open-cleo-db.js');
    const snapshot = openCleoDbSnapshot(path, { readOnly: true, applyPragmas: false });
    try {
      return {
        dryRun: true,
        store,
        ...listed(planOn(snapshot.db), 'The receipt of an apply names all of them.'),
      };
    } finally {
      snapshot.close();
    }
  }
  const receiptPath = defaultSupersedeReceiptPath(projectRoot, 'links', repairedAt);
  const receipt = await inStore(store, projectRoot, (db) => {
    const changes = planOn(db);
    const early = changes.filter(
      ({ warning, after }) => warning && after.supersededBy === null && after.invalidAt === null,
    );
    const waiting = early.length > 0 && !options.confirmMissing ? unappliedCount(db) : 0;
    if (waiting > 0)
      // @sync-invariant none:local-only a restore waits for received changes unless the caller confirms it
      throw new ObservationSupersedeError(
        'E_SUPERSEDE_LINKS',
        `${waiting} received sync change(s) are not applied yet, and the missing successor of ${early.map(({ id }) => id).join(', ')} may be among them. Nothing was changed. Run cleo cloud status, sync, then try again; or add --confirm-missing to restore anyway.`,
      );
    const started: ObservationLinkReceipt = {
      version: 1,
      kind: 'links',
      store,
      repairedAt,
      actor,
      status: 'started',
      changes,
    };
    writeReceipt(receiptPath, started);
    if (writeObservationLinksNative(db, changes).length !== changes.length)
      // @sync-invariant none:local-only a row that did not change rolls the whole repair back
      throw new ObservationSupersedeError('E_SUPERSEDE_LINKS', 'Not every row changed.');
    return started;
  });
  writeReceipt(receiptPath, { ...receipt, status: 'complete' });
  return {
    dryRun: false,
    store,
    ...listed(receipt.changes, 'The receipt names all of them.'),
    receipt: receiptPath,
  };
}

const linkSchema = z.object({ id: z.string(), survivorId: z.string() });
const receiptSchema = z.object({
  version: z.literal(1),
  kind: z.enum(['dedup', 'consolidate']),
  supersededAt: z.string(),
  status: z.enum(['started', 'complete']),
  links: z.array(linkSchema),
  created: z.array(z.string()),
  before: z.array(
    z.object({
      id: z.string(),
      supersededBy: z.string().nullable(),
      invalidAt: z.string().nullable(),
      citationCount: z.number(),
      updatedAt: z.string().nullable(),
    }),
  ),
  applied: z.array(linkSchema).optional(),
});

const linkStateSchema = z.object({
  supersededBy: z.string().nullable(),
  invalidAt: z.string().nullable(),
});
const linkReceiptSchema = z.object({
  version: z.literal(1),
  kind: z.literal('links'),
  store: z.enum(['project', 'global']),
  repairedAt: z.string(),
  actor: z.string(),
  status: z.enum(['started', 'complete']),
  changes: z.array(z.object({ id: z.string(), before: linkStateSchema, after: linkStateSchema })),
});

/** Read and validate a receipt. */
function readReceipt(
  path: string,
): ObservationSupersedeReceipt | ObservationLinkReceipt | MemoryEvictionReceipt {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    // @sync-invariant none:input-shape an unreadable receipt is refused before any write
    throw new ObservationSupersedeError(
      'E_SUPERSEDE_RECEIPT',
      `Cannot read supersede receipt ${path}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const eviction = parseEvictionReceipt(json);
  if (eviction) return eviction;
  const parsed = z.union([receiptSchema, linkReceiptSchema]).safeParse(json);
  if (!parsed.success) {
    // @sync-invariant none:input-shape a malformed receipt is refused before any write
    throw new ObservationSupersedeError('E_SUPERSEDE_RECEIPT', `Not a supersede receipt: ${path}`);
  }
  return parsed.data;
}

/**
 * Roll a supersede run back from its receipt: retired rows get their pre-run
 * `superseded_by`, `invalid_at`, `citation_count` and `updated_at` back, the
 * survivors return the citations they received, and rows the run created are
 * deleted. Idempotent; a receipt left `started` by a crash rolls back too
 * (every planned link is tried, and only rows carrying the run's pointer and
 * timestamp change). A receipt of {@link repairObservationLinks} puts both columns of its
 * rows back, except where one was changed again since: those are named in `skipped`. A receipt of
 * an eviction (T15929), a prune sweep or a fold of equal patterns (T16866) brings its rows back in
 * every table it changed.
 *
 * @param projectRoot - Project whose brain the run changed.
 * @param receiptPath - The receipt the run wrote.
 * @returns Rows restored, created rows deleted, and for a link repair the rows left alone.
 * @throws ObservationSupersedeError when the receipt is unreadable or malformed, or when a
 *   link repair has no row left to take back.
 * @example
 * ```ts
 * await rollbackObservationSupersede(root, '.cleo/backups/brain-supersede/dedup-….json');
 * ```
 */
export async function rollbackObservationSupersede(
  projectRoot: string,
  receiptPath: string,
): Promise<{ restored: number; deleted: number; skipped?: string[] }> {
  const receipt = readReceipt(receiptPath);
  if (receipt.kind === 'links') {
    const undo = receipt.changes.map(({ id, before, after }) => ({
      id,
      before: after,
      after: before,
    }));
    const restored = await inStore(receipt.store, projectRoot, (db) =>
      writeObservationLinksNative(db, undo),
    );
    const skipped = undo.map(({ id }) => id).filter((id) => !restored.includes(id));
    if (restored.length === 0)
      // @sync-invariant none:local-only an undo that finds no row as the repair left it changed nothing
      throw new ObservationSupersedeError(
        'E_SUPERSEDE_ROLLBACK',
        `Nothing was taken back: no row still is as the repair left it (${skipped.join(', ')}).`,
      );
    return { restored: restored.length, deleted: 0, skipped };
  }
  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  // @sync-invariant none:local-only no store handle, so nothing is read or written
  if (!nativeDb) throw new Error('BRAIN database unavailable for the supersede rollback');
  if (receipt.kind === 'evict') {
    return {
      restored: restoreEvictedMemoriesNative(
        nativeDb,
        receipt.rows,
        receipt.evictedAt,
        receipt.keepers,
      ),
      deleted: 0,
    };
  }
  return restoreObservationSupersedesNative(
    nativeDb,
    receipt.applied ?? receipt.links,
    receipt.before,
    receipt.created,
    receipt.supersededAt,
  );
}
