/**
 * What the learning steps of a consolidation share: a mark of how far a step has come, and short
 * write transactions that carry it (T15928, T16864).
 *
 * @module memory/plasticity-pass
 * @task T16864
 */

import type { DatabaseSync } from 'node:sqlite';

/** How long one transaction of a learning step may go on. */
const BATCH_MS = 40;

/** The pause between two transactions: another process gets its turn, and the dream lock is refreshed. */
const PAUSE_MS = 20;

/** Keys of the marks in `brain_schema_meta`, a table of this store file alone that is never synced. */
export const PLASTICITY_MARKS = {
  /**
   * Step 9b: `<last retrieval counted>`, or `<that>:<the next one>:<its pairs already counted>`.
   * While a pass is stopped half way it is JSON: the same place under `from`, and the pass.
   */
  stdp: 'plasticity:counted-stdp',
  /** Step 6: the last retrieval counted. */
  hebbian: 'plasticity:counted-hebbian',
  /** Step 6b: the last retrieval counted for the links of the code graph. */
  nexus: 'plasticity:counted-nexus',
  /** Step 9c: up to when the links have lost weight for idle days, as JSON. */
  decay: 'plasticity:decayed',
} as const;

/**
 * Read a mark.
 *
 * @param nativeDb - The project brain handle.
 * @param key - One of {@link PLASTICITY_MARKS}.
 * @returns Its text, null when it was never set.
 * @example
 * ```ts
 * const mark = readMark(nativeDb, PLASTICITY_MARKS.decay);
 * ```
 */
export const readMark = (nativeDb: DatabaseSync, key: string): string | null => {
  const row = nativeDb.prepare('SELECT value FROM brain_schema_meta WHERE key = ?').get(key);
  return typeof row?.value === 'string' ? row.value : null;
};

/** How far a step has counted the retrieval log. */
export interface CountedRetrievals {
  /** The id of the last retrieval counted whole. Every later row is new. */
  id: number;
  /** A later one that is counted in part: its id, and how many of its pairs. */
  part?: { id: number; pairs: number };
}

/** A pass of Step 9b that was stopped while it wrote its links (T16863). */
export interface OpenPass {
  /** The mark before the pass. */
  from: string;
  /** The mark the pass ends with. */
  to: string;
  /** The last retrieval it read, and the date of the oldest it may count. */
  last: number;
  since: string;
  /** The last link it wrote. Links are written in the order of their ends. */
  after: [from: string, to: string];
}

/**
 * The pass a mark says is open.
 *
 * @param mark - Text of the mark.
 * @returns The pass, null when none is open.
 * @example
 * ```ts
 * const open = openPass(readMark(nativeDb, PLASTICITY_MARKS.stdp));
 * ```
 */
export function openPass(mark: string | null): OpenPass | null {
  return mark?.startsWith('{') ? JSON.parse(mark) : null;
}

/** The mark of a place in the log. */
export const markOf = ({ id, part }: CountedRetrievals): string =>
  part ? `${id}:${part.id}:${part.pairs}` : String(id);

/**
 * The place a mark stands for.
 *
 * @param mark - Text of the mark, not of an open pass.
 * @returns The place.
 * @example
 * ```ts
 * placeOf('41:42:7'); // { id: 41, part: { id: 42, pairs: 7 } }
 * ```
 */
export function placeOf(mark: string): CountedRetrievals {
  const [id = 0, partId, pairs] = mark.split(':').map((part) => Number(part) || 0);
  return { id, ...(partId !== undefined && pairs !== undefined && { part: { id: partId, pairs } }) };
}

/**
 * How far a step has counted the retrieval log (T16864). A row that sync brought with an older date
 * is new too: its id is given here.
 *
 * A store from before the mark takes what the last plasticity event can have seen as counted.
 *
 * @param nativeDb - The project brain handle.
 * @param step - Which step.
 * @returns The place, id 0 when nothing is counted yet.
 * @example
 * ```ts
 * const since = countedRetrievals(nativeDb, 'stdp');
 * ```
 */
export function countedRetrievals(
  nativeDb: DatabaseSync,
  step: Exclude<keyof typeof PLASTICITY_MARKS, 'decay'>,
): CountedRetrievals {
  const newest = (where = ''): number =>
    Number(
      nativeDb.prepare(`SELECT MAX(id) AS id FROM brain_retrieval_log ${where}`).get()?.id ?? 0,
    );
  const mark = readMark(nativeDb, PLASTICITY_MARKS[step]);
  if (mark === null)
    return {
      id: newest(`WHERE created_at <= (SELECT MAX(timestamp) FROM brain_plasticity_events
                                     WHERE timestamp <= datetime('now'))`),
    };
  const place = placeOf(openPass(mark)?.from ?? mark);
  // A log that was filled anew can end below the mark.
  return { ...place, id: Math.min(place.id, newest()) };
}

/** The transactions of one step, from {@link plasticityBatches}. */
export interface PlasticityBatches {
  /** Whether no transaction is open, or the open one has gone on long enough: call `next`. */
  due(): boolean;
  /**
   * Keep what was written, pause, and begin the next transaction. False when the step has to end:
   * it was asked to stop, or another pass has moved the mark and counts the rest.
   */
  next(): Promise<boolean>;
  /** The mark to write with the open transaction. */
  at(mark: string): void;
  /** Keep the open transaction. */
  close(): void;
  /** Take the open transaction back after an error. What came before it stays. */
  undo(): void;
}

/**
 * Split the writes of a long loop into short transactions, each with the mark of what it did.
 *
 * Each begins with the write lock: one that began with a read could be refused every write next to
 * a busy process. Inside a transaction of the caller it is a savepoint, without a pause.
 *
 * Call it before the mark is read for the work, so a mark that moves in between is noticed.
 *
 * @param nativeDb - The project brain handle.
 * @param options - The key of the mark, if the step has one, and what says when to stop.
 * @returns The transactions.
 * @example
 * ```ts
 * const batches = plasticityBatches(nativeDb, { mark: PLASTICITY_MARKS.stdp });
 * ```
 */
export function plasticityBatches(
  nativeDb: DatabaseSync,
  options: { mark?: string; shouldStop?: () => string | null },
): PlasticityBatches {
  const { mark, shouldStop } = options;
  const run = (sql: string): void => void nativeDb.prepare(sql).run();
  let stored = mark === undefined ? null : readMark(nativeDb, mark);
  let reached = stored;
  let open: { since: number; nested: boolean } | null = null;
  let first = true;

  const end = (keep: boolean): void => {
    if (!open) return;
    const { nested } = open;
    open = null;
    if (!nativeDb.isTransaction) return; // SQLite took it back itself
    if (keep && mark !== undefined && reached !== null && reached !== stored) {
      nativeDb
        .prepare(
          `INSERT INTO brain_schema_meta (key, value) VALUES (?, ?)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        )
        .run(mark, reached);
    }
    if (keep) stored = reached;
    if (!nested) {
      run(keep ? 'COMMIT' : 'ROLLBACK');
      return;
    }
    if (!keep) run('ROLLBACK TO plasticity_batch');
    run('RELEASE plasticity_batch');
  };
  const undo = (): void => {
    end(false);
  };
  const close = (): void => {
    const was = open;
    try {
      end(true);
    } catch (err) {
      // The mark or the commit was refused: nothing of this transaction may stay.
      if (was && nativeDb.isTransaction) {
        open = was;
        undo();
      }
      throw err;
    }
  };

  return {
    due: () => open === null || Date.now() - open.since >= BATCH_MS,
    next: async () => {
      close();
      if ((shouldStop?.() ?? null) !== null) return false;
      if (!first && !nativeDb.isTransaction)
        await new Promise<void>((resolve) => setTimeout(resolve, PAUSE_MS));
      first = false;
      const nested = nativeDb.isTransaction;
      run(nested ? 'SAVEPOINT plasticity_batch' : 'BEGIN IMMEDIATE');
      open = { since: Date.now(), nested };
      if (mark === undefined || readMark(nativeDb, mark) === stored) return true;
      undo();
      return false;
    },
    at: (value) => {
      reached = value;
    },
    close,
    undo,
  };
}
