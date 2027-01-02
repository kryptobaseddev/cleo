/**
 * Receipted, capped eviction of stale low-quality memories (T15929).
 *
 * Consolidation gives `invalid_at` to old rows of low quality in two steps: short-tier rows
 * (Step 3) and medium-tier rows (Step 5). Both used to change every such row at once, decisions
 * included, with no preview and no record. Both now go through {@link evictStaleMemories}:
 *
 * - A decision is never evicted, nor is a row the owner verified.
 * - One pass changes at most {@link EVICTION_MAX_PER_PASS} rows a step, the worst and oldest first;
 *   the rest waits for the next pass.
 * - A receipt with every row is written before the first change.
 *   `cleo memory supersede-rollback` takes the run back from it.
 * - A dry run lists the same rows and changes nothing.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @module memory/stale-eviction
 * @task T15929
 */

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { swallowed } from '../logger.js';
import { writeJsonFileAtomic } from '../store/file-utils.js';
import {
  evictMemoriesNative,
  type MemoryEvictionImage,
  type PatternKeeperImage,
} from '../store/memory-accessor.js';
import { typedAll } from '../store/typed-query.js';

/** Most rows one pass evicts in one step. */
export const EVICTION_MAX_PER_PASS = 50;

/** Which rows a step looks at. */
interface EvictionRule {
  tier: 'short' | 'medium';
  olderThanDays: number;
  /** Rows below this quality qualify. */
  qualityBelow: number;
  /** Whether a row without a score qualifies too. */
  unscored: boolean;
}

/** The two evicting steps of a consolidation: Step 3 (`short`) and Step 5 (`medium`). */
const EVICTION_RULES: Record<EvictionRule['tier'], EvictionRule> = {
  short: { tier: 'short', olderThanDays: 7, qualityBelow: 0.5, unscored: true },
  medium: { tier: 'medium', olderThanDays: 30, qualityBelow: 0.3, unscored: false },
};

/** Tables with evictable rows and their date column; `brain_decisions` is left out on purpose. */
const EVICTABLE = [
  { table: 'brain_observations', dateCol: 'created_at' },
  { table: 'brain_learnings', dateCol: 'created_at' },
  { table: 'brain_patterns', dateCol: 'extracted_at' },
] as const;

/** Eviction record for soft-evicted entries. */
export interface EvictionRecord {
  id: string;
  table: MemoryEvictionImage['table'];
  tier: string;
  reason: string;
}

/** What one eviction step did, or would do. */
export interface EvictionResult {
  /** The evicted rows; in a dry run those the pass would evict. */
  evicted: EvictionRecord[];
  /** Every row that qualifies, before the cap. */
  qualifying: number;
  /** Receipt of the run; absent when nothing changed. */
  receiptPath?: string;
}

const receiptSchema = z.object({
  version: z.literal(1),
  kind: z.literal('evict'),
  evictedAt: z.string(),
  status: z.enum(['started', 'complete']),
  rows: z.array(
    z.object({
      table: z.enum(['brain_observations', 'brain_learnings', 'brain_patterns']),
      id: z.string(),
      updatedAt: z.string().nullable(),
      into: z.object({ id: z.string(), count: z.number() }).optional(),
    }),
  ),
  keepers: z
    .array(
      z.object({
        id: z.string(),
        lastSeenBefore: z.string().nullable(),
        lastSeenAfter: z.string(),
      }),
    )
    .optional(),
});

/** Durable record of one eviction run, written before its first change. */
export type MemoryEvictionReceipt = z.infer<typeof receiptSchema>;

/**
 * Read an eviction receipt.
 *
 * @param json - Parsed receipt file.
 * @returns The receipt, or null when the file is of another kind.
 * @example
 * ```ts
 * const receipt = parseEvictionReceipt(JSON.parse(text));
 * ```
 */
export function parseEvictionReceipt(json: unknown): MemoryEvictionReceipt | null {
  const parsed = receiptSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

/** `YYYY-MM-DD HH:MM:SS.mmm`: with milliseconds, so a rollback matches this run only. */
const stamp = (ms: number): string => new Date(ms).toISOString().replace('T', ' ').slice(0, 23);

/**
 * End memories under a receipt that is written before the first change, so a run that is killed in
 * between can still be taken back (`cleo memory supersede-rollback`).
 *
 * @param nativeDb - The project brain handle.
 * @param projectRoot - Project whose backups folder takes the receipt.
 * @param step - Names the receipt file.
 * @param images - The rows to end, as they are now.
 * @param keepers - The patterns that equal ones are folded into.
 * @returns `table:id` of the rows that changed, their `invalid_at`, and the receipt.
 * @example
 * ```ts
 * const { changed } = evictWithReceipt(nativeDb, root, 'evict-short', rows);
 * ```
 */
export function evictWithReceipt(
  nativeDb: DatabaseSync,
  projectRoot: string,
  step: string,
  images: readonly MemoryEvictionImage[],
  keepers?: PatternKeeperImage[],
): { changed: Set<string>; evictedAt: string; receiptPath: string } {
  const evictedAt = stamp(Date.now());
  const receiptPath = join(
    projectRoot,
    '.cleo',
    'backups',
    'brain-supersede',
    `${step}-${evictedAt.replace(/[:. ]/g, '-')}.json`,
  );
  const receipt: MemoryEvictionReceipt = {
    version: 1,
    kind: 'evict',
    evictedAt,
    status: 'started',
    rows: images.map(({ table, id, updatedAt, into }) => ({
      table,
      id,
      updatedAt,
      ...(into && { into }),
    })),
    ...(keepers && { keepers }),
  };
  mkdirSync(dirname(receiptPath), { recursive: true });
  writeJsonFileAtomic(receiptPath, receipt);
  const changed = new Set(evictMemoriesNative(nativeDb, receipt.rows, evictedAt, keepers));
  writeJsonFileAtomic(receiptPath, { ...receipt, status: 'complete' });
  return { changed, evictedAt, receiptPath };
}

/**
 * Evict stale low-quality memories of one tier, or list them.
 *
 * @param nativeDb - The project brain handle.
 * @param projectRoot - Project whose backups folder takes the receipt.
 * @param tier - Which step: short-tier rows over 7 days, or medium-tier rows over 30.
 * @param options - `dryRun` changes nothing; `maxRows` lowers the cap.
 * @returns The rows, how many qualify, and the receipt.
 * @example
 * ```ts
 * const { evicted } = evictStaleMemories(nativeDb, root, 'short', { dryRun: true });
 * ```
 */
export function evictStaleMemories(
  nativeDb: DatabaseSync,
  projectRoot: string,
  tier: EvictionRule['tier'],
  options: { dryRun?: boolean; maxRows?: number } = {},
): EvictionResult {
  const rule = EVICTION_RULES[tier];
  const now = Date.now();
  const cutoff = stamp(now - rule.olderThanDays * 86_400_000).slice(0, 19);
  const quality = rule.unscored
    ? '(quality_score IS NULL OR quality_score < ?)'
    : 'quality_score < ?';

  interface Candidate extends MemoryEvictionImage {
    quality: number | null;
    at: string;
  }
  const found: Candidate[] = [];
  for (const { table, dateCol } of EVICTABLE) {
    try {
      const rows = typedAll<Omit<Candidate, 'table'>>(
        nativeDb.prepare(
          `SELECT id, quality_score AS quality, updated_at AS updatedAt, ${dateCol} AS at
           FROM ${table}
           WHERE memory_tier = ?
             AND invalid_at IS NULL
             AND COALESCE(verified, 0) = 0
             AND ${quality}
             AND ${dateCol} < ?`,
        ),
        rule.tier,
        rule.qualityBelow,
        cutoff,
      );
      for (const row of rows) found.push({ ...row, table });
    } catch (err) {
      swallowed('stale-eviction.evictStaleMemories', err);
      // An old store may lack the table or a column: nothing of it is evicted.
    }
  }
  found.sort(
    (a, b) =>
      (a.quality ?? 0) - (b.quality ?? 0) || a.at.localeCompare(b.at) || a.id.localeCompare(b.id),
  );
  const chosen = found.slice(
    0,
    Math.max(0, Math.min(options.maxRows ?? EVICTION_MAX_PER_PASS, EVICTION_MAX_PER_PASS)),
  );
  const record = (row: Candidate): EvictionRecord => ({
    id: row.id,
    table: row.table,
    tier: rule.tier,
    reason: `age > ${rule.olderThanDays}d, unverified, qualityScore=${row.quality?.toFixed(2) ?? 'null'} < ${rule.qualityBelow}`,
  });
  if (options.dryRun || chosen.length === 0) {
    return { evicted: chosen.map(record), qualifying: found.length };
  }

  const { changed, receiptPath } = evictWithReceipt(nativeDb, projectRoot, `evict-${tier}`, chosen);
  const evicted = chosen.filter(({ table, id }) => changed.has(`${table}:${id}`));
  return { evicted: evicted.map(record), qualifying: found.length, receiptPath };
}

/**
 * List what the two evicting steps of a consolidation would evict now, and change nothing.
 *
 * A run recomputes the scores and moves the tiers first, and both decide what is evicted. So the
 * preview does that as well, in a transaction that is rolled back. Left out are Step 1, which folds
 * equal memories together before, and the contradiction check between the two steps.
 *
 * @param projectRoot - Project root directory for brain.db resolution.
 * @returns Both steps' rows, and how many qualify before the cap.
 * @example
 * ```ts
 * const { short, medium } = await previewEvictions(root);
 * ```
 */
export async function previewEvictions(
  projectRoot: string,
): Promise<{ short: EvictionResult; medium: EvictionResult }> {
  const { assertProjectBrainStore, getBrainDb, getBrainNativeDb } = await import(
    '../store/memory-sqlite.js'
  );
  await assertProjectBrainStore(projectRoot);
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  // @sync-invariant none:local-only no store handle, so nothing is read or written
  if (!nativeDb) throw new Error('BRAIN database unavailable for the eviction preview');
  const { recomputeDerivedQualities } = await import('./quality-recompute.js');
  const { promoteTiers } = await import('./brain-lifecycle.js');
  const list = (tier: EvictionRule['tier']) =>
    evictStaleMemories(nativeDb, projectRoot, tier, { dryRun: true });
  nativeDb.prepare('SAVEPOINT eviction_preview').run();
  try {
    recomputeDerivedQualities(nativeDb, Date.now());
    promoteTiers(nativeDb);
    return { short: list('short'), medium: list('medium') };
  } finally {
    nativeDb.prepare('ROLLBACK TO eviction_preview').run();
    nativeDb.prepare('RELEASE eviction_preview').run();
  }
}
