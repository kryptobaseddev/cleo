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
 * Modelled on the receipted repairs of `cleo doctor knowledge` and the
 * auto-row quarantine receipt (memory/auto-row-quarantine.ts).
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @module memory/observation-supersede
 * @task T13061
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { writeJsonFileAtomic } from '../store/file-utils.js';
import {
  type ObservationSupersedeImage,
  type ObservationSupersedeLink,
  readObservationSupersedeImages,
  restoreObservationSupersedesNative,
  supersedeObservationsNative,
} from '../store/memory-accessor.js';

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

/** Error with a stable code for the CLI envelope. */
export class ObservationSupersedeError extends Error {
  /**
   * @param code - Stable error code.
   * @param message - Human-readable explanation.
   */
  constructor(
    readonly code: 'E_SUPERSEDE_RECEIPT',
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
  kind: ObservationSupersedeKind,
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
function writeReceipt(path: string, receipt: ObservationSupersedeReceipt): void {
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

/** Read and validate a receipt. */
function readReceipt(path: string): ObservationSupersedeReceipt {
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
  const parsed = receiptSchema.safeParse(json);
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
 * timestamp change).
 *
 * @param projectRoot - Project whose brain the run changed.
 * @param receiptPath - The receipt the run wrote.
 * @returns Rows restored and created rows deleted.
 * @throws ObservationSupersedeError when the receipt is unreadable or malformed.
 * @example
 * ```ts
 * await rollbackObservationSupersede(root, '.cleo/backups/brain-supersede/dedup-….json');
 * ```
 */
export async function rollbackObservationSupersede(
  projectRoot: string,
  receiptPath: string,
): Promise<{ restored: number; deleted: number }> {
  const receipt = readReceipt(receiptPath);
  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  // @sync-invariant none:local-only no store handle, so nothing is read or written
  if (!nativeDb) throw new Error('BRAIN database unavailable for the supersede rollback');
  return restoreObservationSupersedesNative(
    nativeDb,
    receipt.applied ?? receipt.links,
    receipt.before,
    receipt.created,
    receipt.supersededAt,
  );
}
