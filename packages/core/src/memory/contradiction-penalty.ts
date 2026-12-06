/**
 * Receipted, once-only contradiction penalties (T13060, Dream A S4).
 *
 * Consolidation's contradiction detector lowers the quality of the weaker
 * entry of each contradicting pair by {@link CONTRADICTION_PENALTY}. It used to
 * do so on every run for the same pair. Now:
 *
 * - The pair's two `contradicts` edges (provenance
 *   `consolidation:contradiction`) record that its penalty applied; a pair
 *   already recorded is never penalised again.
 * - Each run that penalises anything writes a receipt before its first write,
 *   naming both ids, the penalised entry, and its quality before and after.
 *   {@link rollbackContradictionPenalties} reverses the run from it
 *   (`cleo memory contradiction-rollback <receipt>`). The pair's edges stay,
 *   marked reversed, so a rolled-back pair is never penalised again.
 *
 * Modelled on the supersede receipt (memory/observation-supersede.ts, T13061).
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @module memory/contradiction-penalty
 * @task T13060
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { writeJsonFileAtomic } from '../store/file-utils.js';
import {
  applyContradictionPenaltiesNative,
  CONTRADICTION_PENALTY_TABLES,
  type ContradictionPenalty,
  restoreContradictionPenaltiesNative,
} from '../store/memory-accessor.js';

/** Quality lowered from the contradicted entry of a pair, once per pair (defined with the derived score). */
export { CONTRADICTION_PENALTY } from './quality-scoring.js';

/** Durable record of one penalty run, written before its first write. */
export interface ContradictionPenaltyReceipt {
  /** Receipt format. */
  version: 1;
  /** Timestamp written to the edges and `updated_at`; rollback matches on it. */
  penalisedAt: string;
  /** `started` until the penalties committed, then `complete`. */
  status: 'started' | 'complete';
  /** Planned penalties, with both ids and quality before and after. */
  planned: ContradictionPenalty[];
  /** Penalties that applied, once complete. */
  applied?: ContradictionPenalty[];
}

/** Error with a stable code for the CLI envelope. */
export class ContradictionPenaltyError extends Error {
  /**
   * @param code - Stable error code.
   * @param message - Human-readable explanation.
   */
  constructor(
    readonly code: 'E_CONTRADICTION_RECEIPT',
    message: string,
  ) {
    super(message);
    this.name = 'ContradictionPenaltyError';
  }
}

/**
 * Default receipt path for a penalty run (gitignored backups).
 *
 * @param projectRoot - Project root.
 * @param penalisedAt - Timestamp of the run.
 * @returns Absolute receipt path.
 * @example
 * ```ts
 * defaultContradictionReceiptPath(root, '2026-12-06 00:00:00.000');
 * ```
 */
export function defaultContradictionReceiptPath(projectRoot: string, penalisedAt: string): string {
  return join(
    projectRoot,
    '.cleo',
    'backups',
    'brain-contradiction',
    `penalty-${penalisedAt.replace(/[:. ]/g, '-')}.json`,
  );
}

/** Write a receipt atomically, creating its directory. */
function writeReceipt(path: string, receipt: ContradictionPenaltyReceipt): void {
  mkdirSync(dirname(path), { recursive: true });
  writeJsonFileAtomic(path, receipt);
}

/**
 * Apply planned penalties under a receipt: record the plan, apply it in one
 * transaction (pairs already recorded by an edge are skipped), then mark the
 * receipt complete with what applied.
 *
 * @param nativeDb - The project brain handle.
 * @param options - Run timestamp, the planned penalties and the receipt path.
 * @returns The completed receipt.
 * @example
 * ```ts
 * const receipt = penaliseContradictionsWithReceipt(nativeDb, { penalisedAt, planned, receiptPath });
 * ```
 */
export function penaliseContradictionsWithReceipt(
  nativeDb: DatabaseSync,
  options: { penalisedAt: string; planned: readonly ContradictionPenalty[]; receiptPath: string },
): ContradictionPenaltyReceipt {
  const receipt: ContradictionPenaltyReceipt = {
    version: 1,
    penalisedAt: options.penalisedAt,
    status: 'started',
    planned: [...options.planned],
  };
  writeReceipt(options.receiptPath, receipt);
  const applied = applyContradictionPenaltiesNative(nativeDb, options.planned, options.penalisedAt);
  const complete: ContradictionPenaltyReceipt = { ...receipt, status: 'complete', applied };
  writeReceipt(options.receiptPath, complete);
  return complete;
}

const penaltySchema = z.object({
  table: z.enum(CONTRADICTION_PENALTY_TABLES),
  entryAId: z.string(),
  entryBId: z.string(),
  contradictedId: z.string(),
  nodeA: z.string(),
  nodeB: z.string(),
  qualityBefore: z.number().nullable(),
  qualityAfter: z.number(),
  updatedAtBefore: z.string().nullable(),
});
const receiptSchema = z.object({
  version: z.literal(1),
  penalisedAt: z.string(),
  status: z.enum(['started', 'complete']),
  planned: z.array(penaltySchema),
  applied: z.array(penaltySchema).optional(),
});

/** Read and validate a receipt. */
function readReceipt(path: string): ContradictionPenaltyReceipt {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    // @sync-invariant none:input-shape an unreadable receipt is refused before any write
    throw new ContradictionPenaltyError(
      'E_CONTRADICTION_RECEIPT',
      `Cannot read contradiction receipt ${path}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const parsed = receiptSchema.safeParse(json);
  if (!parsed.success) {
    // @sync-invariant none:input-shape a malformed receipt is refused before any write
    throw new ContradictionPenaltyError(
      'E_CONTRADICTION_RECEIPT',
      `Not a contradiction penalty receipt: ${path}`,
    );
  }
  return parsed.data;
}

/**
 * Roll a penalty run back from its receipt: each pair's `contradicts` edges
 * from the run are marked reversed (kept, weight 0, so the pair is never
 * penalised again) and the penalised entry's quality comes back.
 * Idempotent; a receipt left `started` by a crash rolls back too (only pairs
 * whose run edges still exist change).
 *
 * @param projectRoot - Project whose brain the run changed.
 * @param receiptPath - The receipt the run wrote.
 * @returns Penalties reversed.
 * @throws ContradictionPenaltyError when the receipt is unreadable or malformed.
 * @example
 * ```ts
 * await rollbackContradictionPenalties(root, '.cleo/backups/brain-contradiction/penalty-….json');
 * ```
 */
export async function rollbackContradictionPenalties(
  projectRoot: string,
  receiptPath: string,
): Promise<{ restored: number }> {
  const receipt = readReceipt(receiptPath);
  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  // @sync-invariant none:local-only no store handle, so nothing is read or written
  if (!nativeDb) throw new Error('BRAIN database unavailable for the contradiction rollback');
  const restored = restoreContradictionPenaltiesNative(
    nativeDb,
    receipt.applied ?? receipt.planned,
    receipt.penalisedAt,
  );
  return { restored };
}
