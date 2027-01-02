/**
 * Lane admission (T14805): the per-lane session cap, the load queue, queue order and the
 * audited override, with a fake session count and a fake load.
 */
import { spawn } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  admitLane,
  DEFAULT_LOAD_QUEUE_THRESHOLD,
  DEFAULT_MAX_PER_LANE,
  dequeueLaneSpawn,
  LANE_LOCK_STALE_MS,
  type LaneAdmissionDeps,
  type LaneLimits,
  LaneStateError,
  laneQueuedMessage,
  QUEUE_ENTRY_TTL_MS,
  RESERVATION_TTL_MS,
  releaseLaneReservation,
  withLaneLock,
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

  it('an admitted spawn carries the lane limits and the spawns still queued (T14805 follow-up)', () => {
    holders = ['T1', 'T2'];
    expect(admitLane('T3', LIMITS, deps).admitted).toBe(false);
    expect(admitLane('T4', LIMITS, deps).admitted).toBe(false);
    holders = ['T1'];
    const adm = admitLane('T3', LIMITS, deps);
    if (!adm.admitted) throw new Error('expected T3 admitted');
    expect(adm.limits).toEqual(LIMITS);
    expect(adm.queue).toEqual(['T4']);
    expect(adm.holders).toEqual(['T1']);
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
    admitLane('T2', LIMITS, deps);
    const read = () =>
      (JSON.parse(readFileSync(deps.queueFile, 'utf8')) as { entries: Array<{ taskId: string }> })
        .entries;
    expect(read().map((e) => e.taskId)).toEqual(['T1', 'T2']);
    expect(dequeueLaneSpawn('T1', '/unused', deps.queueFile)).toBe(true);
    expect(read().map((e) => e.taskId)).toEqual(['T2']);
    expect(dequeueLaneSpawn('T1', '/unused', deps.queueFile)).toBe(false);
    expect(read().map((e) => e.taskId)).toEqual(['T2']);
  });

  it('a queued spawn that keeps retrying keeps its place past the entry lifetime', () => {
    holders = ['A', 'B'];
    admitLane('T1', LIMITS, deps);
    admitLane('T2', LIMITS, deps);
    for (let i = 0; i < 40; i++) {
      clock += 30_000; // retries every 30s for 20 minutes
      admitLane('T1', LIMITS, deps);
    }
    holders = ['A'];
    // T2 stopped retrying long ago and lapsed; T1 kept its place and starts.
    const adm = admitLane('T1', LIMITS, deps);
    expect(adm.admitted).toBe(true);
  });

  it('back-to-back admissions against a cap of 2 admit exactly 2 before any lease exists (reservations); the rest queue', async () => {
    // No lease is written during admission (the spawn writes it later), so only the
    // reserved slots can stop the third spawn.
    const results = await Promise.all(
      ['P1', 'P2', 'P3', 'P4', 'P5', 'P6'].map(async (id) => {
        await Promise.resolve();
        return { id, adm: admitLane(id, LIMITS, deps) };
      }),
    );
    const admitted = results.filter((r) => r.adm.admitted).map((r) => r.id);
    const queued = results.filter((r) => !r.adm.admitted);
    expect(admitted).toEqual(['P1', 'P2']);
    expect(queued.map((r) => r.id)).toEqual(['P3', 'P4', 'P5', 'P6']);
    for (const q of queued) {
      if (!q.adm.admitted) {
        expect(q.adm.why).toBe('lane-cap');
        expect(q.adm.holders).toEqual(['P1', 'P2']);
      }
    }
    const state = JSON.parse(readFileSync(deps.queueFile, 'utf8')) as {
      entries: Array<{ taskId: string }>;
      reservations: Array<{ taskId: string }>;
    };
    expect(state.reservations.map((r) => r.taskId)).toEqual(['P1', 'P2']);
    expect(state.entries.map((e) => e.taskId)).toEqual(['P3', 'P4', 'P5', 'P6']);
  });

  it('a released reservation frees its slot for the next in line; a lapsed one frees it too', () => {
    const a = admitLane('P1', LIMITS, deps);
    admitLane('P2', LIMITS, deps);
    expect(admitLane('P3', LIMITS, deps).admitted).toBe(false);
    expect(a.admitted && a.reservation).toBeTruthy();
    if (a.admitted && a.reservation) {
      expect(releaseLaneReservation(a.reservation, '/unused', deps.queueFile)).toBe(true);
      expect(releaseLaneReservation(a.reservation, '/unused', deps.queueFile)).toBe(false);
    }
    expect(admitLane('P3', LIMITS, deps).admitted).toBe(true);
    expect(admitLane('P4', LIMITS, deps).admitted).toBe(false);
    clock += RESERVATION_TTL_MS + 1;
    expect(admitLane('P4', LIMITS, deps).admitted).toBe(true);
  });

  it('a task counts once when its lease and its reservation both exist', () => {
    const a = admitLane('P1', LIMITS, deps);
    holders = ['P1']; // its lease is now written too
    expect(a.admitted).toBe(true);
    expect(admitLane('P2', LIMITS, deps).admitted).toBe(true);
    expect(admitLane('P3', LIMITS, deps).admitted).toBe(false);
  });

  it('admission waits for another process holding the lane lock', async () => {
    const lock = deps.queueFile + '.lock';
    mkdirSync(dir, { recursive: true });
    // A separate process takes the lock, holds it 400ms, then lets it go.
    const holder = spawn(
      process.execPath,
      [
        '-e',
        "const fs=require('fs');fs.writeFileSync(process.argv[1],'other',{flag:'wx'});process.stdout.write('held\\n');setTimeout(()=>fs.rmSync(process.argv[1]),400);",
        lock,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    await new Promise<void>((r) => holder.stdout?.once('data', () => r()));
    const t0 = Date.now();
    const adm = admitLane('T1', LIMITS, deps);
    const waited = Date.now() - t0;
    await new Promise<void>((r) =>
      holder.exitCode !== null ? r() : holder.once('exit', () => r()),
    );
    expect(adm.admitted).toBe(true);
    expect(waited).toBeGreaterThanOrEqual(250);
  });

  it('takes over a lock left behind by a crashed process', () => {
    const lock = deps.queueFile + '.lock';
    mkdirSync(dir, { recursive: true });
    writeFileSync(lock, 'crashed');
    const old = (Date.now() - LANE_LOCK_STALE_MS - 1000) / 1000;
    utimesSync(lock, old, old);
    expect(withLaneLock(deps.queueFile, () => 'ran')).toBe('ran');
  });

  it('an override starts the spawn at the cap and under load, and writes an audit row', () => {
    holders = ['A', 'B'];
    load = 80;
    const adm = admitLane('T9', LIMITS, deps, { reason: 'owner asked for a third worker' });
    expect(adm.admitted).toBe(true);
    if (adm.admitted) {
      expect(adm.overridden).toBe(true);
      expect(adm.reservation).toEqual(expect.any(String));
    }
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

describe('lane lock across real processes (T14805)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lane-procs-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** The lock and admission modules with their types stripped, so a child process can import them. */
  function writeChildModules(): void {
    const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');
    writeFileSync(
      join(dir, 'agent-lease.mjs'),
      // The copy runs alone, so its own-package imports, which the lock never calls, go.
      stripTypeScriptTypes(read('../../resources/agent-lease.ts'))
        .replace(
          "import { getCleoHome } from '@cleocode/paths';",
          "const getCleoHome = () => '/nonexistent';",
        )
        .replace(/^import .* from '\.\..*;$/gm, ''),
    );
    writeFileSync(
      join(dir, 'lane-admission.mjs'),
      stripTypeScriptTypes(read('../lane-admission.ts'))
        .replace("'../resources/agent-lease.js'", "'./agent-lease.mjs'")
        .replace(
          "import { getCleoHome } from '@cleocode/paths';",
          "const getCleoHome = () => '/nonexistent';",
        ),
    );
    writeFileSync(
      join(dir, 'child.mjs'),
      [
        "import { appendFileSync, existsSync } from 'node:fs';",
        "import { fileURLToPath } from 'node:url';",
        "import { admitLane, withLaneLock } from './lane-admission.mjs';",
        'const [, , mode, id] = process.argv;',
        "const queueFile = fileURLToPath(new URL('./queue.json', import.meta.url));",
        "const go = fileURLToPath(new URL('./go', import.meta.url));",
        'const cell = new Int32Array(new SharedArrayBuffer(4));',
        "process.stdout.write('ready\\n');",
        'while (!existsSync(go)) Atomics.wait(cell, 0, 0, 2);',
        "if (mode === 'admit') {",
        '  const adm = admitLane(id, { maxPerLane: 2, loadQueueThreshold: 36 }, {',
        '    holders: () => [], load1: () => 1, now: () => Date.now(), queueFile,',
        "    auditFile: queueFile + '.audit',",
        '  });',
        "  process.stdout.write(JSON.stringify({ id, admitted: adm.admitted }) + '\\n');",
        '} else {',
        '  withLaneLock(queueFile, () => {',
        "    const log = fileURLToPath(new URL('./cs.log', import.meta.url));",
        "    appendFileSync(log, 'in ' + id + '\\n');",
        '    Atomics.wait(cell, 0, 0, 40);',
        "    appendFileSync(log, 'out ' + id + '\\n');",
        '  });',
        "  process.stdout.write(JSON.stringify({ id, done: true }) + '\\n');",
        '}',
      ].join('\n'),
    );
  }

  /** Start one child per id; release them all at once when every one is ready. */
  async function race(
    mode: 'admit' | 'cs',
    ids: string[],
  ): Promise<Array<Record<string, unknown>>> {
    const children = ids.map((id) => {
      const child = spawn(process.execPath, [join(dir, 'child.mjs'), mode, id], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      const ready = new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (out.includes('ready') || child.exitCode !== null) {
            clearInterval(timer);
            resolve();
          }
        }, 5);
      });
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      return { ready, exited, result: () => ({ out, err }) };
    });
    await Promise.all(children.map((c) => c.ready));
    writeFileSync(join(dir, 'go'), '');
    await Promise.all(children.map((c) => c.exited));
    return children.map((c) => {
      const { out, err } = c.result();
      const line = out.split('\n').find((l) => l.startsWith('{'));
      if (line === undefined) throw new Error('child produced no result: ' + err);
      return JSON.parse(line) as Record<string, unknown>;
    });
  }

  it('6 separate processes racing for a cap of 2 admit exactly 2; the other 4 queue', async () => {
    writeChildModules();
    const results = await race('admit', ['P1', 'P2', 'P3', 'P4', 'P5', 'P6']);
    expect(results.filter((r) => r['admitted'] === true)).toHaveLength(2);
    expect(results.filter((r) => r['admitted'] === false)).toHaveLength(4);
    const state = JSON.parse(readFileSync(join(dir, 'queue.json'), 'utf8')) as {
      entries: unknown[];
      reservations: unknown[];
    };
    expect(state.reservations).toHaveLength(2);
    expect(state.entries).toHaveLength(4);
  }, 30_000);

  it('two takers of one stale lock never both hold it: 6 processes enter one at a time', async () => {
    writeChildModules();
    const lock = join(dir, 'queue.json.lock');
    writeFileSync(lock, 'crashed');
    const old = (Date.now() - LANE_LOCK_STALE_MS - 5000) / 1000;
    utimesSync(lock, old, old);
    const results = await race('cs', ['A', 'B', 'C', 'D', 'E', 'F']);
    expect(results.every((r) => r['done'] === true)).toBe(true);
    const rows = readFileSync(join(dir, 'cs.log'), 'utf8').trim().split('\n');
    expect(rows).toHaveLength(12);
    // Strictly in/out pairs of one id each: no two processes were inside at once.
    for (let i = 0; i < rows.length; i += 2) {
      const [inWord, inId] = (rows[i] ?? '').split(' ');
      expect(inWord).toBe('in');
      expect(rows[i + 1]).toBe('out ' + inId);
    }
  }, 30_000);
});

describe('lane queue file that cannot be read (T14882 review)', () => {
  let dir: string;
  let file: string;
  let deps: LaneAdmissionDeps;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lane-unreadable-'));
    file = join(dir, 'queue.json');
    deps = {
      holders: () => [],
      load1: () => 1,
      now: () => 1_000_000,
      queueFile: file,
      auditFile: join(dir, 'audit', 'spawn-override.jsonl'),
    };
  });
  afterEach(() => {
    try {
      chmodSync(file, 0o644);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });

  const reserved = () =>
    writeFileSync(
      file,
      JSON.stringify({
        entries: [],
        reservations: [{ taskId: 'TX', token: 'tok-tx', reservedAtMs: 1_000_000 }],
      }) + '\n',
    );

  it('a missing queue file is an empty lane', () => {
    expect(admitLane('T1', LIMITS, deps).admitted).toBe(true);
  });

  it('a mode-000 queue file holding a reservation refuses instead of admitting (fails closed)', () => {
    reserved();
    chmodSync(file, 0o000);
    expect(() => admitLane('T1', LIMITS, deps)).toThrow(LaneStateError);
    chmodSync(file, 0o644);
    // The reservation is still there: nothing rewrote the file as an empty lane.
    expect(JSON.parse(readFileSync(file, 'utf8')).reservations).toHaveLength(1);
  });

  it('corrupt JSON refuses, and is never rewritten as an empty lane', () => {
    writeFileSync(file, '{ this is not json');
    expect(() => admitLane('T1', LIMITS, deps)).toThrow(/is not valid JSON/);
    expect(readFileSync(file, 'utf8')).toBe('{ this is not json');
  });

  it('JSON that is not a lane queue object refuses', () => {
    writeFileSync(file, '[]');
    expect(() => admitLane('T1', LIMITS, deps)).toThrow(LaneStateError);
  });

  it('release and dequeue leave an unreadable file alone instead of emptying it', () => {
    writeFileSync(file, '{ broken');
    expect(releaseLaneReservation('tok-tx', dir, file)).toBe(false);
    expect(dequeueLaneSpawn('TX', dir, file)).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('{ broken');
  });
});
