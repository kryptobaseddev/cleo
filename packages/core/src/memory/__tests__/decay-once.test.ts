/**
 * Step 9c takes each idle day off a link weight once: a repeat changes nothing, several passes
 * lower a weight as one would, and a stopped pass goes on where it stopped (T16868).
 * Real project store in a temp dir.
 *
 * @task T16868
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runConsolidation } from '../brain-lifecycle.js';
import { applyHomeostaticDecay } from '../brain-stdp.js';

const DAY = 86_400_000;
const T0 = Date.UTC(2027, 0, 1);
const sqlTime = (ms: number): string => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

let tempDir: string;
let db: DatabaseSync;
let now: number;

const weights = (): number[] =>
  db
    .prepare('SELECT weight FROM brain_page_edges ORDER BY from_id')
    .all()
    .map((row) => Number(row.weight));

/** Links last used 0, 3, 6, ... days before T0, all with weight 0.9; the last one with 0.06. */
function links(count: number): void {
  const insert = db.prepare(
    `INSERT INTO brain_page_edges (from_id, to_id, edge_type, weight, plasticity_class, last_reinforced_at)
     VALUES (?, 'observation:x', 'co_retrieved', ?, 'stdp', ?)`,
  );
  for (let i = 0; i < count; i++)
    insert.run(
      `observation:O-${String(i).padStart(2, '0')}`,
      i === count - 1 ? 0.06 : 0.9,
      sqlTime(T0 - i * 3 * DAY),
    );
}
/** What one link weighs when each idle day after the grace period of 7 counts once. */
const expected = (i: number, count: number, day: number): number => {
  const weight = (i === count - 1 ? 0.06 : 0.9) * 0.98 ** Math.max(0, day + i * 3 - 7);
  return weight < 0.05 ? 0 : weight;
};
const expectDay = (count: number, day: number): void => {
  for (const [i, weight] of weights().entries())
    expect(weight).toBeCloseTo(expected(i, count, day), 9);
};

describe('homeostatic decay counts each idle day once (T16868)', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-decay-once-'));
    await mkdir(join(tempDir, '.cleo'), { recursive: true });
    process.env['CLEO_DIR'] = join(tempDir, '.cleo');
    const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
    await getBrainDb(tempDir);
    const handle = getBrainNativeDb(tempDir);
    if (!handle) throw new Error('no brain handle');
    db = handle;
    now = T0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    delete process.env['CLEO_DIR'];
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  });

  it('a second pass on the same day changes nothing', async () => {
    links(10);
    const first = await applyHomeostaticDecay(tempDir);
    expect(first).toEqual({ edgesDecayed: 6, edgesPruned: 1 });
    expectDay(10, 0);
    const before = weights();
    for (const later of [0, 1, DAY - 1]) {
      now = T0 + later;
      expect(await applyHomeostaticDecay(tempDir)).toEqual({ edgesDecayed: 0, edgesPruned: 0 });
    }
    expect(weights()).toEqual(before);
  });

  it('many passes lower a weight as far as one pass', async () => {
    links(10);
    for (const day of [0, 1, 2.5, 4, 9, 20]) {
      now = T0 + day * DAY;
      await applyHomeostaticDecay(tempDir);
      expectDay(10, day);
    }
  });

  it('a stopped pass goes on where it stopped, also days later, and lowers no link twice', async () => {
    links(10);
    let passes = 0;
    let done = 0;
    while (done < 7 && passes < 20) {
      let asked = 0;
      // Two days later each time; every look at the clock is 60 ms on, so a batch holds two links.
      let at = T0 + passes * 2 * DAY;
      vi.mocked(Date.now).mockImplementation(() => (at += 60));
      const part = await applyHomeostaticDecay(tempDir, {
        shouldStop: () => (++asked > 1 ? 'time-budget' : null),
      });
      done += part.edgesDecayed + part.edgesPruned;
      passes++;
    }
    expect(passes).toBeGreaterThan(1);
    expect(done).toBe(7);
    for (const [i, weight] of weights().entries())
      expect(weight).toBeCloseTo(expected(i, 10, 0), 4);

    // The next complete pass adds the days since.
    vi.mocked(Date.now).mockImplementation(() => T0 + 40 * DAY);
    await applyHomeostaticDecay(tempDir); // closes what the last stop left open, if anything
    await applyHomeostaticDecay(tempDir);
    for (const [i, weight] of weights().entries())
      expect(weight).toBeCloseTo(expected(i, 10, 40), 4);
  });

  it('a pass ends when another one has moved the mark, and lowers no link twice', async () => {
    links(10);
    let at = T0;
    vi.mocked(Date.now).mockImplementation(() => (at += 60));
    let asked = 0;
    const first = await applyHomeostaticDecay(tempDir, {
      shouldStop: () => {
        if (++asked === 2)
          db.prepare("UPDATE brain_schema_meta SET value = ? WHERE key = 'plasticity:decayed'").run(
            JSON.stringify({ until: T0 }),
          );
        return null;
      },
    });
    expect(asked).toBe(2);
    expect(first.edgesDecayed + first.edgesPruned).toBeLessThan(3);
    expect(weights().filter((w) => w !== 0.9 && w !== 0.06)).toHaveLength(
      first.edgesDecayed + first.edgesPruned,
    );
  });

  it('a store from before the mark counts from its last consolidation with a decay', async () => {
    links(10);
    const event = db.prepare(
      `INSERT INTO brain_consolidation_events (trigger, step_results_json, started_at)
       VALUES ('maintenance', ?, ?)`,
    );
    event.run('{"homeostaticDecay":{"edgesDecayed":6,"edgesPruned":1}}', sqlTime(T0 - 5 * DAY));
    event.run('{"deduplicated":0}', sqlTime(T0 - DAY)); // learned nothing
    await applyHomeostaticDecay(tempDir);
    expect(weights()[9]).toBeCloseTo(0.06 * 0.98 ** 5, 9);
    expect(weights()[8]).toBeCloseTo(0.9 * 0.98 ** 5, 9);
    expect(weights()[3]).toBeCloseTo(0.9 * 0.98 ** 2, 9); // idle for 9 days
  });

  it('a run that was stopped before the first link does not count as a decay (T16866)', async () => {
    links(10);
    const before = weights();
    const quiet = { callModels: false, includeGlobalSteps: false, learnWeights: true } as const;
    // Stop one question later each time, until the stop falls inside Step 9c.
    let step = '';
    for (let limit = 1; step !== '9d' && limit < 60; limit++) {
      let asked = 0;
      const run = await runConsolidation(tempDir, null, 'maintenance', {
        ...quiet,
        shouldStop: () => (++asked > limit ? 'time-budget' : null),
      });
      step = run.stoppedBefore?.step ?? 'none';
    }
    expect(step).toBe('9d');
    expect(weights()).toEqual(before);
    const last = db
      .prepare(
        'SELECT succeeded, step_results_json AS did FROM brain_consolidation_events ORDER BY id DESC',
      )
      .get();
    expect(last).toMatchObject({ succeeded: 0, did: expect.stringContaining('homeostaticDecay') });

    await runConsolidation(tempDir, null, 'maintenance', quiet);
    expectDay(10, 0);
  }, 60_000);

  it('a clock that was ahead does not hold the decay up, and a failure keeps the mark', async () => {
    links(10);
    now = T0 + 300 * DAY;
    db.exec(
      `CREATE TRIGGER no_mark BEFORE INSERT ON brain_schema_meta WHEN NEW.key = 'plasticity:decayed'
       BEGIN SELECT RAISE(ABORT, 'no mark'); END`,
    );
    await expect(applyHomeostaticDecay(tempDir)).rejects.toThrow('no mark');
    expect([weights().every((w) => w === 0.9 || w === 0.06), db.isTransaction]).toEqual([
      true,
      false,
    ]);
    db.exec('DROP TRIGGER no_mark');
    db.prepare("INSERT INTO brain_schema_meta (key, value) VALUES ('plasticity:decayed', ?)").run(
      JSON.stringify({ until: T0 + 300 * DAY }),
    );
    now = T0;
    expect((await applyHomeostaticDecay(tempDir)).edgesDecayed).toBe(0);
    now = T0 + 2 * DAY;
    await applyHomeostaticDecay(tempDir);
    expect(weights()[8]).toBeCloseTo(0.9 * 0.98 ** 2, 9);
  });
});
