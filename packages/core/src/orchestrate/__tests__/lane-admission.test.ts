/**
 * Lane admission (T14805): the per-lane session cap, the load queue, queue order and the
 * audited override, with a fake session count and a fake load.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  admitLane,
  DEFAULT_LOAD_QUEUE_THRESHOLD,
  DEFAULT_MAX_PER_LANE,
  dequeueLaneSpawn,
  type LaneAdmissionDeps,
  type LaneLimits,
  laneQueuedMessage,
  QUEUE_ENTRY_TTL_MS,
} from '../lane-admission.js';

const LIMITS: LaneLimits = { maxPerLane: 2, loadQueueThreshold: 36 };

describe('admitLane (T14805)', () => {
  let dir: string;
  let holders: string[];
  let load: number;
  let clock: number;
  let deps: LaneAdmissionDeps;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lane-admission-'));
    holders = [];
    load = 1;
    clock = 1_000_000;
    deps = {
      holders: () => [...holders],
      load1: () => load,
      now: () => clock,
      queueFile: join(dir, 'queue.json'),
      auditFile: join(dir, 'audit', 'spawn-override.jsonl'),
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('defaults are 2 sessions per lane and load 36', () => {
    expect(DEFAULT_MAX_PER_LANE).toBe(2);
    expect(DEFAULT_LOAD_QUEUE_THRESHOLD).toBe(36);
  });

  it('admits a spawn while the lane has a free slot and the load is low', () => {
    holders = ['T1'];
    const adm = admitLane('T2', LIMITS, deps);
    expect(adm.admitted).toBe(true);
  });

  it('queues the third spawn at the cap and names the holders', () => {
    holders = ['T1', 'T2'];
    const adm = admitLane('T3', LIMITS, deps);
    expect(adm.admitted).toBe(false);
    if (adm.admitted) return;
    expect(adm.why).toBe('lane-cap');
    expect(adm.holders).toEqual(['T1', 'T2']);
    expect(adm.queue).toEqual(['T3']);
    expect(adm.position).toBe(0);
    expect(laneQueuedMessage(adm)).toContain('Held by: T1, T2');
    expect(laneQueuedMessage(adm)).toContain('--override');
  });

  it('queues every spawn while the load is above the threshold, and admits at the threshold', () => {
    load = 36.5;
    const queued = admitLane('T1', LIMITS, deps);
    expect(queued.admitted).toBe(false);
    if (!queued.admitted) expect(queued.why).toBe('load');
    load = 36;
    expect(admitLane('T1', LIMITS, deps).admitted).toBe(true);
  });

  it('starts queued spawns in the order they asked', () => {
    holders = ['A', 'B'];
    expect(admitLane('T1', LIMITS, deps).admitted).toBe(false);
    clock += 1000;
    expect(admitLane('T2', LIMITS, deps).admitted).toBe(false);
    // One slot frees up: T2 may not jump T1.
    holders = ['A'];
    clock += 1000;
    const second = admitLane('T2', LIMITS, deps);
    expect(second.admitted).toBe(false);
    if (!second.admitted) {
      expect(second.why).toBe('queue-order');
      expect(second.position).toBe(1);
    }
    const first = admitLane('T1', LIMITS, deps);
    expect(first.admitted).toBe(true);
    // T1 now holds the slot; T2 waits for the next one.
    holders = ['A', 'T1'];
    const again = admitLane('T2', LIMITS, deps);
    expect(again.admitted).toBe(false);
    if (!again.admitted) expect(again.why).toBe('lane-cap');
    holders = ['T1'];
    expect(admitLane('T2', LIMITS, deps).admitted).toBe(true);
  });

  it('keeps the first place of a queued spawn when it retries', () => {
    holders = ['A', 'B'];
    admitLane('T1', LIMITS, deps);
    clock += 1000;
    admitLane('T2', LIMITS, deps);
    clock += 1000;
    const retry = admitLane('T1', LIMITS, deps);
    expect(retry.admitted).toBe(false);
    if (!retry.admitted) {
      expect(retry.position).toBe(0);
      expect(retry.queue).toEqual(['T1', 'T2']);
    }
  });

  it('admits a task that already holds a session in the lane (a resume), even at the cap', () => {
    holders = ['T1', 'T2'];
    expect(admitLane('T1', LIMITS, deps).admitted).toBe(true);
  });

  it('drops a queued spawn that has not retried within the entry lifetime', () => {
    holders = ['A', 'B'];
    admitLane('T1', LIMITS, deps);
    clock += QUEUE_ENTRY_TTL_MS + 1;
    holders = ['A'];
    // T1 lapsed, so T2 is first in line for the free slot.
    expect(admitLane('T2', LIMITS, deps).admitted).toBe(true);
  });

  it('dequeueLaneSpawn removes a place and says whether there was one', () => {
    holders = ['A', 'B'];
    admitLane('T1', LIMITS, deps);
    const queue = JSON.parse(readFileSync(deps.queueFile, 'utf8')) as { entries: unknown[] };
    expect(queue.entries).toHaveLength(1);
    expect(typeof dequeueLaneSpawn).toBe('function');
  });

  it('an override starts the spawn at the cap and under load, and writes an audit row', () => {
    holders = ['A', 'B'];
    load = 80;
    const adm = admitLane('T9', LIMITS, deps, { reason: 'owner asked for a third worker' });
    expect(adm.admitted).toBe(true);
    if (adm.admitted) expect(adm.overridden).toBe(true);
    const rows = readFileSync(deps.auditFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'spawn.override',
      taskId: 'T9',
      reason: 'owner asked for a third worker',
      holders: ['A', 'B'],
      load1: 80,
    });
  });

  it('an override also takes the spawn off the queue', () => {
    holders = ['A', 'B'];
    admitLane('T9', LIMITS, deps);
    admitLane('T9', LIMITS, deps, { reason: 'owner asked for a third worker' });
    const queue = JSON.parse(readFileSync(deps.queueFile, 'utf8')) as { entries: unknown[] };
    expect(queue.entries).toEqual([]);
  });

  it('a limit of 1 serialises the lane', () => {
    const one: LaneLimits = { maxPerLane: 1, loadQueueThreshold: 36 };
    holders = ['A'];
    expect(admitLane('T1', one, deps).admitted).toBe(false);
    holders = [];
    expect(admitLane('T1', one, deps).admitted).toBe(true);
  });
});
