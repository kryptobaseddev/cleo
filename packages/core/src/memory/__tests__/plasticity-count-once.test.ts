/**
 * Each retrieval changes the learned weights once: a second pass changes nothing, a stopped pass
 * goes on where it stopped, and overlapping sessions give no unbounded change (T16864).
 * Real project store in a temp dir.
 *
 * @task T16864
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyStdpPlasticity, shouldRunPlasticity } from '../brain-stdp.js';
import { nodesForRetrievals } from './helpers/retrieval-nodes.js';

let tempDir: string;
let db: DatabaseSync;
/** Also links that are too weak to be made by default (T16863). */
const ALL = { minNewLink: 0 } as const;

const all = (sql: string): Record<string, unknown>[] => db.prepare(sql).all();
const weights = () =>
  all(
    'SELECT from_id, to_id, round(weight, 9) AS weight, reinforcement_count AS n FROM brain_page_edges ORDER BY 1, 2',
  );
const events = (): number => all('SELECT id FROM brain_plasticity_events').length;

/** One retrieval of these entries, so many seconds ago. */
function retrieve(ids: string[], secondsAgo: number, session = 's1', query = 'q'): void {
  db.prepare(
    `INSERT INTO brain_retrieval_log (query, entry_ids, entry_count, source, session_id, created_at)
     VALUES (?, ?, ?, 'find', ?, datetime('now', '-' || ? || ' seconds'))`,
  ).run(
    query,
    JSON.stringify(ids.map((id) => `observation:${id}`)),
    ids.length,
    session,
    secondsAgo,
  );
}

async function open(): Promise<void> {
  const { closeBrainDb, getBrainDb, getBrainNativeDb } = await import(
    '../../store/memory-sqlite.js'
  );
  closeBrainDb();
  tempDir = await mkdtemp(join(tmpdir(), 'cleo-count-once-'));
  await mkdir(join(tempDir, '.cleo'), { recursive: true });
  process.env['CLEO_DIR'] = join(tempDir, '.cleo');
  await getBrainDb(tempDir);
  const handle = getBrainNativeDb(tempDir);
  if (!handle) throw new Error('no brain handle');
  db = handle;
  nodesForRetrievals(db);
}
async function close(): Promise<void> {
  const { closeBrainDb } = await import('../../store/memory-sqlite.js');
  closeBrainDb();
  delete process.env['CLEO_DIR'];
  await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
}

describe('a retrieval is counted once (T16864)', () => {
  beforeEach(open);
  afterEach(async () => {
    vi.restoreAllMocks();
    await close();
  });

  it('a second pass changes nothing; a new retrieval pairs with the old ones once', async () => {
    retrieve(['a', 'b'], 100);
    retrieve(['c'], 80);
    expect(await shouldRunPlasticity(tempDir)).toBe(true);
    const first = await applyStdpPlasticity(tempDir, ALL);
    // a>b in one retrieval, then a>c and b>c
    expect([first.pairsExamined, first.edgesCreated, first.retrievalsCounted]).toEqual([3, 3, 2]);
    expect(weights()).toHaveLength(3);
    const before = [weights(), events()];

    expect(await shouldRunPlasticity(tempDir)).toBe(false);
    const again = await applyStdpPlasticity(tempDir, ALL);
    expect([again.pairsExamined, again.retrievalsCounted]).toEqual([0, 0]);
    expect([weights(), events()]).toEqual(before);

    // Brought by sync: older than all, but new here.
    retrieve(['d'], 120);
    const late = await applyStdpPlasticity(tempDir, ALL);
    expect([late.pairsExamined, late.edgesCreated]).toEqual([3, 3]);
    expect(weights().filter((w) => w.from_id === 'observation:d')).toHaveLength(3);
  });

  it('a stopped pass goes on where it stopped, to the same weights as one pass', async () => {
    // Fixed times, so both stores hold the same gaps.
    const base = Date.now() - 300_000;
    const fill = (): void => {
      for (let i = 0; i < 12; i++) retrieve([`n${i % 5}`, `m${i % 3}`], 200 - i * 10, `s${i % 2}`);
      for (const { id } of all('SELECT id FROM brain_retrieval_log'))
        db.prepare('UPDATE brain_retrieval_log SET created_at = ? WHERE id = ?').run(
          new Date(base + Number(id) * 10_000).toISOString().replace('T', ' ').slice(0, 19),
          Number(id),
        );
    };
    fill();
    const whole = await applyStdpPlasticity(tempDir, ALL);
    const expected = weights().map(({ from_id, to_id, weight, n }) => [from_id, to_id, weight, n]);
    await close();

    await open();
    fill();
    let passes = 0;
    let counted = 0;
    let pairs = 0;
    // The clock jumps, so a transaction holds two pairs and a pass ends inside a retrieval.
    let at = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (at += 60));
    while (counted < 12 && passes < 200) {
      let asked = 0;
      const part = await applyStdpPlasticity(tempDir, {
        ...ALL,
        shouldStop: () => (++asked > 2 ? 'time-budget' : null),
      });
      expect(part.pairsExamined).toBeGreaterThan(0);
      counted += part.retrievalsCounted;
      pairs += part.pairsExamined;
      passes++;
    }
    clock.mockRestore();
    expect(passes).toBeGreaterThan(12); // so passes ended inside a retrieval
    expect([counted, pairs]).toEqual([12, whole.pairsExamined]);
    const got = weights().map(({ from_id, to_id, weight, n }) => [from_id, to_id, weight, n]);
    expect(got.map((row) => [row[0], row[1], row[3]])).toEqual(
      expected.map((row) => [row[0], row[1], row[3]]),
    );
    for (const [i, row] of got.entries()) expect(row[2]).toBeCloseTo(Number(expected[i]?.[2]), 6);
  });

  it('a pass ends when another one has moved the mark, and counts nothing twice', async () => {
    for (let i = 0; i < 12; i++) retrieve([`n${i}`, `m${i}`], 200 - i * 10);
    let at = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (at += 60));
    let asked = 0;
    const first = await applyStdpPlasticity(tempDir, {
        ...ALL,
      shouldStop: () => {
        // Between two transactions of the pass another process counts two retrievals.
        if (++asked === 3) {
          db.prepare(
            "UPDATE brain_schema_meta SET value = '4' WHERE key = 'plasticity:counted-stdp'",
          ).run();
        }
        return null;
      },
    });
    clock.mockRestore();
    expect(asked).toBe(3);
    expect(first.pairsExamined).toBeLessThan(5); // 276 in all
    expect(events()).toBe(first.pairsExamined);
    const other = await applyStdpPlasticity(tempDir, ALL);
    expect(other.retrievalsCounted).toBe(8);
  });

  it('a last event dated in the future does not hide new retrievals', async () => {
    db.prepare(
      `INSERT INTO brain_plasticity_events (source_node, target_node, delta_w, kind, timestamp)
       VALUES ('observation:x', 'observation:y', 0.05, 'ltp', datetime('now', '+9 days'))`,
    ).run();
    retrieve(['a', 'b'], 100);
    expect((await applyStdpPlasticity(tempDir, ALL)).pairsExamined).toBe(1);
  });

  it('sessions that overlap in time give only forward pairs with bounded changes', async () => {
    retrieve(['a'], 7200, 's1');
    retrieve(['b'], 3600, 's2');
    retrieve(['c'], 60, 's1');
    retrieve(['d'], 30, 's2');
    await applyStdpPlasticity(tempDir, ALL);
    const rows = all('SELECT delta_w, delta_t_ms FROM brain_plasticity_events');
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(Number(row.delta_t_ms)).toBeGreaterThanOrEqual(0);
      expect(Math.abs(Number(row.delta_w))).toBeLessThanOrEqual(0.12);
    }
    expect(weights().filter((w) => w.from_id === 'observation:d')).toEqual([]);
  });

  it('a store from before the mark does not count its old retrievals again', async () => {
    retrieve(['a', 'b'], 500);
    db.prepare(
      `INSERT INTO brain_plasticity_events (source_node, target_node, delta_w, kind, timestamp)
       VALUES ('observation:a', 'observation:b', 0.05, 'ltp', datetime('now', '-400 seconds'))`,
    ).run();
    expect((await applyStdpPlasticity(tempDir, ALL)).pairsExamined).toBe(0);
    retrieve(['c'], 100);
    expect((await applyStdpPlasticity(tempDir, ALL)).pairsExamined).toBe(2);
  });

  it('a pass that fails half way keeps neither the changes nor the mark of the open batch', async () => {
    retrieve(['a', 'b'], 100);
    db.exec(
      `CREATE TRIGGER no_mark BEFORE INSERT ON brain_schema_meta WHEN NEW.key LIKE 'plasticity:%'
       BEGIN SELECT RAISE(ABORT, 'no mark'); END`,
    );
    await expect(applyStdpPlasticity(tempDir, ALL)).rejects.toThrow('no mark');
    expect([weights(), events(), db.isTransaction]).toEqual([[], 0, false]);
    db.exec('DROP TRIGGER no_mark');
    expect((await applyStdpPlasticity(tempDir, ALL)).edgesCreated).toBe(1);
  });

  it('Step 6 strengthens a pair once for each pass with a new retrieval of it', async () => {
    const { strengthenCoRetrievedEdgesForTest: strengthen } = await import('../brain-lifecycle.js');
    const ids = (): string => JSON.stringify(['O-a', 'O-b']);
    const add = (query: string) =>
      db
        .prepare(
          `INSERT INTO brain_retrieval_log (query, entry_ids, entry_count, source) VALUES (?, ?, 2, 'find')`,
        )
        .run(query, ids());
    for (const query of ['q1', 'q2', 'q3']) add(query);
    expect([await strengthen(tempDir), await strengthen(tempDir)]).toEqual([1, 0]);
    expect(weights().map((w) => w.weight)).toEqual([0.3]);
    add('q4');
    expect([await strengthen(tempDir), await strengthen(tempDir)]).toEqual([1, 0]);
    expect(weights().map((w) => w.weight)).toEqual([0.4]);
  });

  describe('Step 6', () => {
    const log = (query: string, ids = ['O-a', 'O-b'], daysAgo = 0) =>
      db
        .prepare(
          `INSERT INTO brain_retrieval_log (query, entry_ids, entry_count, source, created_at)
           VALUES (?, ?, ?, 'find', datetime('now', '-' || ? || ' days'))`,
        )
        .run(query, JSON.stringify(ids), ids.length, daysAgo);
    const step6 = async (shouldStop?: () => string | null) =>
      (await import('../brain-lifecycle.js')).strengthenCoRetrievedEdgesForTest(
        tempDir,
        shouldStop,
      );

    it('keeps the weight and the mark together: a refused one takes both back', async () => {
      for (const query of ['q1', 'q2', 'q3']) log(query);
      for (const [what, where] of [
        ['INSERT ON brain_schema_meta', "NEW.key LIKE 'plasticity:%'"],
        ['INSERT ON brain_page_edges', "NEW.edge_type = 'co_retrieved'"],
      ]) {
        db.exec(
          `CREATE TRIGGER refuse BEFORE ${what} WHEN ${where} BEGIN SELECT RAISE(ABORT, 'no'); END`,
        );
        await expect(step6()).rejects.toThrow('no');
        expect([weights(), db.isTransaction]).toEqual([[], false]);
        db.exec('DROP TRIGGER refuse');
      }
      expect([await step6(), await step6()]).toEqual([1, 0]);
      expect(weights().map((w) => w.weight)).toEqual([0.3]);
    });

    it('takes more than 1,000 new retrievals over several passes and leaves none out', async () => {
      db.exec('BEGIN');
      for (const query of ['q1', 'q2', 'q3']) log(query, ['O-old1', 'O-old2'], 2);
      for (let i = 0; i < 1100; i++) log('same', ['O-x', 'O-y'], 1);
      for (const query of ['q1', 'q2', 'q3']) log(query);
      db.exec('COMMIT');
      expect([await step6(), await step6(), await step6()]).toEqual([1, 1, 0]);
      expect(weights().map((w) => w.to_id)).toEqual(['observation:O-b', 'observation:O-old2']);
    });

    it('stops between two retrievals and goes on there', async () => {
      for (const query of ['q1', 'q2', 'q3']) log(query);
      expect(await step6(() => 'time-budget')).toBe(0);
      expect(await step6()).toBe(1);
    });
  });
});
