/**
 * Tests for `cleo run` admission pieces (T12979, T12980).
 *
 * Coverage:
 *   - resolveRunClass: aliases, unknown class, inference (npm t, root build)
 *   - isPausable / looksHeavy
 *   - redactCommand: assignments, flag values, URL userinfo, bearer tokens
 *   - job registry: heartbeat, dead runners pruned, pid reuse detected,
 *     orphan recovery only for the same child process, junk cleanup
 *   - wait queue: FIFO order, dead/stale tickets dropped
 *   - verify holders: read from the tool semaphore's sidecars
 *   - decidePause: oldest runs, younger pauses, not-pausable, cap + run window
 *   - buildRunDeferral / runningEntries
 *
 * @task T12979
 * @task T12980
 */

import { chmodSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SLOT_LOCK_STALE_MS, SLOT_LOCK_UPDATE_MS } from '../governor.js';
import {
  buildRunDeferral,
  CAP_RUN_WINDOW_MS,
  decidePause,
  isPausable,
  JOB_STALE_MS,
  listRunJobs,
  looksHeavy,
  MAX_PAUSE_MS,
  type ProcessRow,
  parentRunJob,
  parseProcessTable,
  parsePsTime,
  processAncestors,
  processGroupsOf,
  RUN_WATCH_START,
  type RunJob,
  reapOrphans,
  redactCommand,
  redactCommandLine,
  resolveRunClass,
  runnerState,
  runningEntries,
  runSurvivors,
  runWatchLimits,
  STOP_GRACE_MS,
  signalGroup,
  signalPid,
  treeUsageFromTable,
  watchRun,
  writeRunJob,
} from '../run-admission.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-run-admission-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('resolveRunClass', () => {
  it('honours explicit aliases and rejects unknown ones', () => {
    expect(resolveRunClass('test', ['x'], dir)).toBe('test-run');
    expect(resolveRunClass('typecheck', ['npx', 'vitest'], dir)).toBe('scoped-build');
    expect(resolveRunClass('full-build', ['x'], dir)).toBe('full-build');
    expect(resolveRunClass('db', ['x'], dir)).toBe('db-heavy');
    expect(() => resolveRunClass('everything', ['x'], dir)).toThrow(/unknown --class/);
  });

  it('infers test runs, including npm t', () => {
    for (const argv of [
      ['npx', 'vitest', 'run', 'a.test.ts'],
      ['./node_modules/.bin/jest'],
      ['pnpm', 'test'],
      ['npm', 't'],
      ['npm', 'run', 'test:unit'],
      ['pnpm', '--filter', '@x/api', 'test'],
      ['cargo', 'test'],
    ]) {
      expect(resolveRunClass(undefined, argv, dir), argv.join(' ')).toBe('test-run');
    }
  });

  it('an unscoped build at a workspace root is a full build', () => {
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages: []\n');
    expect(resolveRunClass(undefined, ['pnpm', 'build'], dir)).toBe('full-build');
    expect(resolveRunClass(undefined, ['pnpm', 'run', 'build'], dir)).toBe('full-build');
    expect(resolveRunClass(undefined, ['pnpm', '--filter', 'x', 'build'], dir)).toBe(
      'scoped-build',
    );
    expect(resolveRunClass(undefined, ['pnpm', '--filter=x', 'build'], dir)).toBe('scoped-build');
  });

  it('a recursive build is a full build anywhere (#1777 R3)', () => {
    expect(resolveRunClass(undefined, ['pnpm', '-r', 'build'], dir)).toBe('full-build');
    expect(resolveRunClass(undefined, ['pnpm', '--recursive', 'run', 'build'], dir)).toBe(
      'full-build',
    );
    expect(resolveRunClass(undefined, ['pnpm', '-r', '--filter', 'x', 'build'], dir)).toBe(
      'scoped-build',
    );
  });

  it('defaults everything else to scoped-build', () => {
    expect(resolveRunClass(undefined, ['npx', 'tsc', '-b'], dir)).toBe('scoped-build');
    expect(resolveRunClass(undefined, ['pnpm', 'install'], dir)).toBe('scoped-build');
    expect(resolveRunClass(undefined, ['pnpm', 'build'], dir)).toBe('scoped-build'); // not a root
  });
});

describe('isPausable / looksHeavy', () => {
  it('installs and db-heavy work are never paused', () => {
    expect(isPausable('scoped-build', ['pnpm', 'install'])).toBe(false);
    expect(isPausable('scoped-build', ['npm', 'ci'])).toBe(false);
    expect(isPausable('scoped-build', ['cargo', 'fetch'])).toBe(false);
    expect(isPausable('db-heavy', ['node', 'migrate.js'])).toBe(false);
    // T14093: a test run is never paused either (its timeouts keep counting).
    expect(isPausable('test-run', ['npx', 'vitest'])).toBe(false);
    expect(isPausable('scoped-build', ['npx', 'tsc', '-b'])).toBe(true);
  });

  it('flags heavy commands and leaves light ones alone', () => {
    expect(looksHeavy(['npx', 'vitest', 'run'])).toBe(true);
    expect(looksHeavy(['npm', 't'])).toBe(true);
    expect(looksHeavy(['pnpm', 'install'])).toBe(true);
    expect(looksHeavy(['cargo', 'build'])).toBe(true);
    expect(looksHeavy(['git', 'status'])).toBe(false);
    expect(looksHeavy(['pnpm', 'list'])).toBe(false);
  });
});

describe('redactCommand', () => {
  it('masks every assignment, flag values, URL userinfo and bearer tokens (T14208)', () => {
    // Every NAME=value is an environment assignment, whatever the name (T14208):
    // a name list let AXIOM_..._KEY_HEX=<hex> through.
    expect(redactCommand(['env', 'API_TOKEN=abc', 'MODE=fast', 'run'])).toBe(
      'env API_TOKEN=<redacted> MODE=<redacted> run',
    );
    expect(redactCommand(['env', 'X_PRIVATE_KEY_HEX=deadbeef', 'node', 'a.js'])).toBe(
      'env X_PRIVATE_KEY_HEX=<redacted> node a.js',
    );
    expect(redactCommand(['env', 'FOO=a b', 'run'])).toBe('env FOO=<redacted> run');
    expect(redactCommand(['gh', '--token', 'ghp_x', 'pr', 'list'])).toBe(
      'gh --token <redacted> pr list',
    );
    expect(redactCommand(['x', '--api-key=zzz'])).toBe('x --api-key=<redacted>');
    expect(redactCommand(['git', 'clone', 'https://user:pw@host/r.git'])).toBe(
      'git clone https://<redacted>@host/r.git',
    );
    expect(redactCommand(['curl', '-H', 'Authorization: Bearer abc.def'])).toBe(
      'curl -H Authorization: Bearer <redacted>',
    );
    // Flags and dotted -c settings are not environment assignments.
    expect(redactCommand(['node', '--max-old-space-size=4096', 'a.js'])).toBe(
      'node --max-old-space-size=4096 a.js',
    );
  });

  it('a stored line is redacted again on read without change (idempotent, T14208)', () => {
    const once = redactCommandLine('env SECRET_KEY=abc FOO="a b" cmd --token t');
    expect(once).toBe('env SECRET_KEY=<redacted> FOO=<redacted> cmd --token <redacted>');
    expect(redactCommandLine(once)).toBe(once);
  });

  it('truncates long command lines', () => {
    const line = redactCommand(['x'.repeat(400)]);
    expect(line.length).toBe(160);
    expect(line.endsWith('...')).toBe(true);
  });
});

function job(over: Partial<RunJob> & { id: string; startedAtMs: number }): RunJob {
  return {
    pid: 1000 + over.startedAtMs,
    runnerStart: 'start-runner',
    childPid: null,
    childStart: null,
    class: 'test-run',
    command: 'x',
    cwd: '/',
    sessionId: null,
    pausedAtMs: null,
    pausable: true,
    heartbeatAtMs: over.startedAtMs,
    ...over,
  };
}

describe('runSurvivors (T16534)', () => {
  const START = 'Tue Dec 29 15:35:06 2026';
  const row = (pid: number, ppid: number, pgid: number, start = START): ProcessRow => ({
    pid,
    ppid,
    pgid,
    start,
  });
  const LATER = 'Tue Dec 29 15:40:00 2026';
  const run = {
    childPid: 77,
    childStart: START,
    heartbeatAtMs: Date.parse('2026-12-29T15:36:00Z'),
    leadsGroup: true,
  };
  const pids = (rows: readonly ProcessRow[]) => rows.map((r) => r.pid).sort((a, b) => a - b);

  it('reads the table without zombies', () => {
    expect(
      parseProcessTable(`   77     1    77 Ss   ${START}\n   78    77    77 Z    ${START}\n`),
    ).toEqual([row(77, 1, 77)]);
  });

  it('finds the group, known processes with a new parent, and descendants of both', () => {
    const table = [
      row(80, 1, 77), // in the group, its parent ended
      row(81, 80, 81), // its child, in a group of its own
      row(82, 1, 82), // known, with a new parent
      row(83, 82, 82),
      row(90, 1, 90), // a stranger
    ];
    expect(pids(runSurvivors(table, run, [{ pid: 82, start: START }]))).toEqual([80, 81, 82, 83]);
  });

  it('takes a start time one second off for the same process, and any other for a new one', () => {
    const known = [{ pid: 82, start: START }];
    expect(pids(runSurvivors([row(82, 1, 82, 'Tue Dec 29 15:35:07 2026')], run, known))).toEqual([
      82,
    ]);
    expect(runSurvivors([row(82, 1, 82, 'Tue Dec 29 15:35:09 2026')], run, known)).toEqual([]);
  });

  it('leaves the group alone once another process holds the child pid', () => {
    const other = 'Tue Dec 29 16:00:00 2026';
    expect(runSurvivors([row(77, 1, 77, other), row(80, 77, 77, other)], run)).toEqual([]);
  });

  it('takes a group without its leader only when a member proves that it is ours', () => {
    const stranger = row(80, 1, 77, LATER);
    expect(runSurvivors([stranger], run)).toEqual([]);
    expect(pids(runSurvivors([stranger, row(81, 1, 77)], run))).toEqual([80, 81]);
    expect(pids(runSurvivors([stranger], run, [{ pid: 80, start: LATER }]))).toEqual([80]);
    // A known process in another group proves nothing about this one.
    const known = [{ pid: 82, start: START }];
    expect(pids(runSurvivors([stranger, row(82, 1, 82)], run, known))).toEqual([82]);
  });

  it('never takes the shared group of a child that leads none', () => {
    const table = [row(77, 60, 60), row(78, 77, 60), row(61, 60, 60)];
    expect(pids(runSurvivors(table, { ...run, leadsGroup: false }))).toEqual([77, 78]);
  });
});

describe('job registry', () => {
  const NOW = 10_000_000;
  // Every signal probe is stubbed: a fixture pid must never reach kill(2).
  const base = {
    alive: () => true,
    start: () => 'start-runner',
    signal: () => true,
    signalPid: () => true,
    table: (): ProcessRow[] => [],
    now: () => NOW,
  };
  const recorder = () => {
    const signals: Array<[number, string]> = [];
    return {
      signals,
      signal: (pid: number, sig: NodeJS.Signals) => {
        signals.push([pid, sig]);
        return true;
      },
      signalPid: (pid: number, sig: NodeJS.Signals) => {
        signals.push([pid, `pid:${sig}`]);
        return true;
      },
    };
  };
  const deadRunner = (over: Partial<RunJob> = {}) =>
    writeRunJob(
      job({
        id: 'dead',
        startedAtMs: 1,
        heartbeatAtMs: NOW,
        childPid: 77,
        childStart: 'child-t0',
        ...over,
      }),
      dir,
    );

  it('lists live jobs oldest first', () => {
    writeRunJob(job({ id: 'b', startedAtMs: 2, heartbeatAtMs: NOW }), dir);
    writeRunJob(job({ id: 'a', startedAtMs: 1, heartbeatAtMs: NOW }), dir);
    expect(listRunJobs(dir, base).map((j) => j.id)).toEqual(['a', 'b']);
  });

  it('listRunJobs is a pure read: it never signals or deletes (L-4)', () => {
    deadRunner();
    const r = recorder();
    expect(listRunJobs(dir, { ...base, alive: () => false, signal: r.signal })).toEqual([]);
    expect(r.signals).toEqual([]);
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it("reapOrphans resumes and stops a dead runner's child group (same process) and deletes the record", () => {
    deadRunner();
    const r = recorder();
    const n = reapOrphans(dir, {
      ...base,
      alive: (pid) => pid === 77, // runner gone, child still there
      start: (pid) => (pid === 77 ? 'child-t0' : null),
      signal: r.signal,
    });
    expect(n).toBe(1);
    expect(r.signals).toEqual([
      [77, 'SIGCONT'],
      [77, 'SIGTERM'],
    ]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('a worker that ignores SIGTERM keeps the record and gets SIGKILL after the grace (T16534)', () => {
    deadRunner();
    const r = recorder();
    const leader: ProcessRow = { pid: 77, ppid: 1, pgid: 77, start: 'child-t0' };
    const inside: ProcessRow = { pid: 80, ppid: 77, pgid: 77, start: 'w1' };
    const outside: ProcessRow = { pid: 81, ppid: 77, pgid: 81, start: 'w2' };
    const reap = (now: number, table: ProcessRow[] | null) =>
      reapOrphans(dir, {
        ...base,
        alive: (pid) => pid === 77 && (table ?? []).includes(leader),
        start: () => 'child-t0',
        signal: r.signal,
        signalPid: r.signalPid,
        table: () => table,
        now: () => now,
      });
    expect(reap(NOW, [leader, inside, outside])).toBe(0);
    const asked = [
      [77, 'SIGCONT'],
      [77, 'SIGTERM'],
      [81, 'pid:SIGCONT'],
      [81, 'pid:SIGTERM'],
    ];
    expect(r.signals).toEqual(asked);
    // The leader is gone and both workers have a new parent.
    const orphans = [inside, outside].map((p) => ({ ...p, ppid: 1 }));
    expect(reap(NOW + STOP_GRACE_MS - 1, orphans)).toBe(0);
    expect(reap(NOW + STOP_GRACE_MS, null)).toBe(0); // unreadable: nothing is signalled
    expect(r.signals).toEqual(asked);
    expect(reap(NOW + STOP_GRACE_MS, orphans)).toBe(0);
    expect(r.signals.slice(asked.length)).toEqual([
      [80, 'pid:SIGKILL'],
      [81, 'pid:SIGKILL'],
    ]);
    expect(reap(NOW + STOP_GRACE_MS + 1, [])).toBe(1);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('never signals a child pid that now belongs to another process', () => {
    deadRunner();
    const r = recorder();
    reapOrphans(dir, {
      ...base,
      alive: (pid) => pid === 77,
      start: () => 'someone-else',
      signal: r.signal,
    });
    expect(r.signals).toEqual([]);
    expect(readdirSync(dir)).toEqual([]); // nothing of ours left to recover
  });

  it('a paused group whose leader died is still resumed and stopped (#1777 R2)', () => {
    deadRunner({ childPid: 78 });
    const r = recorder();
    reapOrphans(dir, {
      ...base,
      alive: () => false,
      start: () => null,
      signal: r.signal,
      // A worker from before the last heartbeat proves the group is ours (T16534).
      table: () => [{ pid: 80, ppid: 1, pgid: 78, start: 'Thu Jan 1 02:00:00 1970' }],
    });
    expect(r.signals).toEqual([
      [78, 'SIGCONT'],
      [78, 'SIGTERM'],
    ]);
  });

  it.each([
    ['first', {}],
    ['second', { stopping: { atMs: NOW - STOP_GRACE_MS, processes: [] } }],
  ])("on the %s pass a stranger's group under the freed pid gets no signal (T16534)", (_pass, over) => {
    deadRunner({ childPid: 78, ...over });
    const r = recorder();
    const n = reapOrphans(dir, {
      ...base,
      alive: () => false,
      signal: r.signal,
      signalPid: r.signalPid,
      table: () => [{ pid: 80, ppid: 1, pgid: 78, start: 'Tue Dec 29 15:35:06 2026' }],
    });
    expect(n).toBe(1);
    expect(r.signals).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('with the child pid free and ps unreadable nothing is signalled and the record stays (T16534)', () => {
    deadRunner({ childPid: 78 });
    const r = recorder();
    const n = reapOrphans(dir, {
      ...base,
      alive: () => false,
      signal: r.signal,
      table: () => null,
    });
    expect(n).toBe(0);
    expect(r.signals).toEqual([]);
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it("a dead runner's NESTED child is signalled by pid, never by group (T13001)", () => {
    deadRunner({ parentJob: 'outer', holdsSlot: true });
    const r = recorder();
    reapOrphans(dir, {
      ...base,
      alive: (pid) => pid === 77,
      start: (pid) => (pid === 77 ? 'child-t0' : null),
      signal: r.signal,
      signalPid: r.signalPid,
    });
    expect(r.signals).toEqual([
      [77, 'pid:SIGCONT'],
      [77, 'pid:SIGTERM'],
    ]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('a nested child that is gone gets no signal: it led no group (T13001)', () => {
    deadRunner({ parentJob: 'outer', childPid: 78 });
    const r = recorder();
    reapOrphans(dir, {
      ...base,
      alive: () => false,
      start: () => null,
      signal: r.signal,
      signalPid: r.signalPid,
    });
    expect(r.signals).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a dead runner's FOREGROUND child (--passthrough in a terminal) is signalled by pid (R7)", () => {
    deadRunner({ leadsGroup: false });
    const r = recorder();
    reapOrphans(dir, {
      ...base,
      alive: (pid) => pid === 77,
      start: (pid) => (pid === 77 ? 'child-t0' : null),
      signal: r.signal,
      signalPid: r.signalPid,
    });
    expect(r.signals).toEqual([
      [77, 'pid:SIGCONT'],
      [77, 'pid:SIGTERM'],
    ]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each([
    ['"false"', '"false"'],
    ['1', '1'],
    ['"yes"', '"yes"'],
  ])('a corrupt leadsGroup (%s) is not decisive: a nested record still goes by pid (R8)', (_label, raw) => {
    // Written raw: the corrupt value can't be expressed through the RunJob type.
    const record = JSON.stringify(
      job({
        id: 'dead',
        startedAtMs: 1,
        heartbeatAtMs: NOW,
        childPid: 77,
        childStart: 'child-t0',
        parentJob: 'outer',
      }),
    ).replace(/}$/, `,"leadsGroup":${raw}}`);
    writeFileSync(join(dir, 'dead.json'), `${record}\n`);
    const r = recorder();
    reapOrphans(dir, {
      ...base,
      alive: (pid) => pid === 77,
      start: (pid) => (pid === 77 ? 'child-t0' : null),
      signal: r.signal,
      signalPid: r.signalPid,
    });
    expect(r.signals).toEqual([
      [77, 'pid:SIGCONT'],
      [77, 'pid:SIGTERM'],
    ]);
  });

  it('a corrupt leadsGroup on a top-level record falls back to its own group', () => {
    const record = JSON.stringify(
      job({ id: 'dead', startedAtMs: 1, heartbeatAtMs: NOW, childPid: 77, childStart: 'child-t0' }),
    ).replace(/}$/, ',"leadsGroup":"false"}');
    writeFileSync(join(dir, 'dead.json'), `${record}\n`);
    const r = recorder();
    reapOrphans(dir, {
      ...base,
      alive: (pid) => pid === 77,
      start: (pid) => (pid === 77 ? 'child-t0' : null),
      signal: r.signal,
      signalPid: r.signalPid,
    });
    expect(r.signals).toEqual([
      [77, 'SIGCONT'],
      [77, 'SIGTERM'],
    ]);
  });

  it('a foreground child that is gone gets no signal: it led no group (R7)', () => {
    deadRunner({ leadsGroup: false, childPid: 78 });
    const r = recorder();
    reapOrphans(dir, {
      ...base,
      alive: () => false,
      start: () => null,
      signal: r.signal,
      signalPid: r.signalPid,
    });
    expect(r.signals).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('a failed ps on a LIVE child is unknown: no signal, record kept for the next reap (H-1)', () => {
    deadRunner();
    const r = recorder();
    const n = reapOrphans(dir, {
      ...base,
      alive: (pid) => pid === 77,
      start: () => null, // ps timed out / could not fork
      signal: r.signal,
    });
    expect(n).toBe(0);
    expect(r.signals).toEqual([]);
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it('a failed ps on a live runner with a stale heartbeat is unknown, never dead (H-1)', () => {
    writeRunJob(
      job({
        id: 'busy',
        startedAtMs: 1,
        heartbeatAtMs: NOW - JOB_STALE_MS - 1,
        childPid: 79,
        childStart: 'c',
      }),
      dir,
    );
    const r = recorder();
    const probes = { ...base, start: () => null, signal: r.signal };
    expect(
      runnerState(job({ id: 'x', startedAtMs: 1, heartbeatAtMs: NOW - JOB_STALE_MS - 1 }), probes),
    ).toBe('unknown');
    expect(reapOrphans(dir, probes)).toBe(0);
    expect(r.signals).toEqual([]);
    expect(listRunJobs(dir, probes)).toEqual([]); // not listed either
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it('a stale heartbeat on a reused runner pid counts as dead', () => {
    writeRunJob(job({ id: 'reused', startedAtMs: 1, heartbeatAtMs: NOW - JOB_STALE_MS - 1 }), dir);
    const probes = { ...base, start: () => 'a-different-process' };
    expect(listRunJobs(dir, probes)).toEqual([]);
    expect(reapOrphans(dir, probes)).toBe(1);
  });

  it('a stale heartbeat on the same live runner is skipped, not reaped (suspended machine)', () => {
    writeRunJob(job({ id: 'asleep', startedAtMs: 1, heartbeatAtMs: NOW - JOB_STALE_MS - 1 }), dir);
    expect(listRunJobs(dir, base)).toEqual([]);
    expect(reapOrphans(dir, base)).toBe(0);
    expect(listRunJobs(dir, { ...base, now: () => NOW - JOB_STALE_MS }).map((j) => j.id)).toEqual([
      'asleep',
    ]);
  });

  it('reapOrphans removes old junk files, keeps fresh ones, survives a missing dir', () => {
    writeFileSync(join(dir, 'old.json'), '{not json');
    writeFileSync(join(dir, 'new.json'), '{not json');
    const old = (Date.now() - 2 * JOB_STALE_MS) / 1000;
    utimesSync(join(dir, 'old.json'), old, old);
    reapOrphans(dir, { ...base, now: Date.now });
    expect(reapOrphans(join(dir, 'nope'), base)).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(['new.json']);
  });

  it('a corrupt record with pid or childPid 0/1 is ignored and never signalled (L-I)', () => {
    const r = recorder();
    for (const [id, over] of [
      ['zero-child', { childPid: 0, childStart: 'c' }],
      ['one-child', { childPid: 1, childStart: 'c' }],
      ['one-runner', { pid: 1 }],
    ] as const) {
      writeRunJob(job({ id, startedAtMs: 1, heartbeatAtMs: NOW, ...over }), dir);
    }
    const probes = { ...base, alive: () => false, start: () => null, signal: r.signal };
    reapOrphans(dir, probes);
    expect(r.signals).toEqual([]);
    expect(listRunJobs(dir, { ...base, signal: r.signal })).toEqual([]);
  });

  it('signalGroup / signalPid refuse pid 0, 1 and -1 without reaching kill(2) (L-I)', () => {
    // Stubbed: if the guard ever regressed, a real kill(-1) signals every
    // process the user owns and kill(0) the test runner's own group.
    const sent: Array<[number, unknown]> = [];
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
      sent.push([pid, sig]);
      return true;
    });
    try {
      for (const pid of [1, 0, -1, 1.5, Number.NaN]) {
        expect(signalGroup(pid, 'SIGTERM')).toBe(false);
        expect(signalPid(pid, 'SIGTERM')).toBe(false);
      }
      expect(sent).toEqual([]);
    } finally {
      kill.mockRestore();
    }
  });

  it('really detects the current process as alive', () => {
    writeRunJob(
      job({ id: 'me', startedAtMs: 1, pid: process.pid, heartbeatAtMs: Date.now() }),
      dir,
    );
    expect(listRunJobs(dir)).toHaveLength(1);
  });
});

describe('parentRunJob (nested runs, M-2)', () => {
  const NOW = 10_000_000;
  const probes = {
    alive: () => true,
    start: (pid: number) => `start-${pid}`,
    signal: () => true,
    now: () => NOW,
  };
  beforeEach(() => {
    writeRunJob(
      job({
        id: 'outer',
        startedAtMs: 1,
        heartbeatAtMs: NOW,
        childPid: 500,
        childStart: 'start-500',
      }),
      dir,
    );
  });

  it('only a parent holding the same class passes a nested run through (MED-1)', () => {
    expect(
      parentRunJob({ pid: 9001, cls: 'test-run', jobsDir: dir, probes, groupOf: () => 500 })?.id,
    ).toBe('outer');
    expect(
      parentRunJob({ pid: 9001, cls: 'full-build', jobsDir: dir, probes, groupOf: () => 500 }),
    ).toBeNull();
    expect(
      parentRunJob({ pid: 9001, cls: 'db-heavy', jobsDir: dir, probes, groupOf: () => 500 }),
    ).toBeNull();
  });

  it("a process in a live job's child group is nested in it", () => {
    expect(parentRunJob({ pid: 9001, jobsDir: dir, probes, groupOf: () => 500 })?.id).toBe('outer');
  });

  it('`cleo run -- cleo run …`: the inner runner IS the outer child and leads its group', () => {
    expect(parentRunJob({ pid: 500, jobsDir: dir, probes, groupOf: () => 500 })?.id).toBe('outer');
  });

  it('a group leader of its own, an unknown group or a reused leader pid is not nested', () => {
    expect(parentRunJob({ pid: 9001, jobsDir: dir, probes, groupOf: () => 9001 })).toBeNull();
    expect(parentRunJob({ pid: 9001, jobsDir: dir, probes, groupOf: () => null })).toBeNull();
    expect(parentRunJob({ pid: 9001, jobsDir: dir, probes, groupOf: () => 600 })).toBeNull();
    expect(
      parentRunJob({
        pid: 9001,
        jobsDir: dir,
        probes: { ...probes, start: () => 'reused' },
        groupOf: () => 500,
      }),
    ).toBeNull();
    expect(
      parentRunJob({
        pid: 9001,
        jobsDir: dir,
        probes: { ...probes, start: () => null },
        groupOf: () => 500,
      }),
    ).toBeNull();
  });
});

describe('a read-only registry never throws (#1777 R8-2)', () => {
  // Root ignores directory permissions: the read-only case cannot be staged.
  const asRoot = process.getuid?.() === 0;
  const NOW = 10_000_000;
  afterEach(() => {
    chmodSync(dir, 0o755);
  });

  it.skipIf(asRoot)(
    'reapOrphans still recovers the orphan and keeps the record it cannot delete',
    () => {
      writeRunJob(
        job({
          id: 'dead',
          startedAtMs: 1,
          heartbeatAtMs: NOW,
          childPid: 77,
          childStart: 'child-t0',
        }),
        dir,
      );
      chmodSync(dir, 0o555);
      const signals: Array<[number, string]> = [];
      const removed = reapOrphans(dir, {
        alive: (pid) => pid === 77, // runner gone, child still there
        start: (pid) => (pid === 77 ? 'child-t0' : null),
        signal: (pid, sig) => {
          signals.push([pid, sig]);
          return true;
        },
        signalPid: () => true,
        now: () => NOW,
      });
      expect(removed).toBe(0);
      expect(signals).toEqual([
        [77, 'SIGCONT'],
        [77, 'SIGTERM'],
      ]);
      expect(readdirSync(dir)).toEqual(['dead.json']);
    },
  );
});

describe('parentRunJob by ancestry: any live job that leads no group, foreground or nested (#1777 R7)', () => {
  const NOW = 10_000_000;
  const probes = {
    alive: () => true,
    start: (pid: number) => `start-${pid}`,
    signal: () => true,
    now: () => NOW,
  };
  const foreground = () =>
    writeRunJob(
      job({
        id: 'fg',
        startedAtMs: 2,
        heartbeatAtMs: NOW,
        childPid: 700,
        childStart: 'start-700',
        leadsGroup: false,
      }),
      dir,
    );

  it("a descendant of a foreground job's child is nested in it", () => {
    foreground();
    const ancestorsOf = () => [9000, 700, 650];
    expect(
      parentRunJob({ pid: 9001, jobsDir: dir, probes, groupOf: () => 650, ancestorsOf })?.id,
    ).toBe('fg');
  });

  it('not a descendant, a reused ancestor pid or a failed ps: not nested', () => {
    foreground();
    const at = { pid: 9001, jobsDir: dir, groupOf: () => 650 };
    expect(parentRunJob({ ...at, probes, ancestorsOf: () => [9000, 650] })).toBeNull();
    expect(parentRunJob({ ...at, probes, ancestorsOf: () => null })).toBeNull();
    expect(
      parentRunJob({
        ...at,
        probes: { ...probes, start: (pid: number) => (pid === 700 ? 'reused' : `start-${pid}`) },
        ancestorsOf: () => [700],
      }),
    ).toBeNull();
  });

  it('a pipeline neighbour in the same terminal group is not nested (same group, not a descendant)', () => {
    foreground();
    // The foreground runner leads the terminal job's group (pgid 690); a second
    // `cleo run` in that pipeline shares the group but descends from the shell.
    expect(
      parentRunJob({
        pid: 9001,
        jobsDir: dir,
        probes,
        groupOf: () => 690,
        ancestorsOf: () => [680],
      }),
    ).toBeNull();
  });

  it('a nested job (no group of its own either) also triggers the ancestry read', () => {
    writeRunJob(
      job({
        id: 'nested',
        startedAtMs: 3,
        heartbeatAtMs: NOW,
        childPid: 710,
        childStart: 'start-710',
        parentJob: 'outer',
      }),
      dir,
    );
    let reads = 0;
    const ancestorsOf = () => {
      reads++;
      return [9000, 710];
    };
    expect(
      parentRunJob({ pid: 9001, jobsDir: dir, probes, groupOf: () => 650, ancestorsOf })?.id,
    ).toBe('nested');
    expect(reads).toBe(1);
  });

  it('the process table is read only while a job without its own group runs', () => {
    writeRunJob(
      job({
        id: 'detached',
        startedAtMs: 1,
        heartbeatAtMs: NOW,
        childPid: 500,
        childStart: 'start-500',
      }),
      dir,
    );
    let reads = 0;
    const ancestorsOf = () => {
      reads++;
      return [];
    };
    expect(
      parentRunJob({ pid: 9001, jobsDir: dir, probes, groupOf: () => 650, ancestorsOf }),
    ).toBeNull();
    expect(reads).toBe(0);
  });

  it('processAncestors reads the real process table: the parent comes first', () => {
    const chain = processAncestors(process.pid);
    expect(chain?.[0]).toBe(process.ppid);
    expect(chain?.every((p) => p > 1)).toBe(true);
  });
});

describe('decidePause', () => {
  const jobs = [{ id: 'old' }, { id: 'mid' }, { id: 'new' }];
  const self = (id: string, pausable = true) => ({ id, pausable });

  it('never pauses below backoff or a job that may not pause', () => {
    expect(decidePause({ state: 'hold', self: self('new'), jobs, nowMs: 1 }).decision).toBe('run');
    expect(decidePause({ state: 'backoff', self: self('new', false), jobs, nowMs: 1 })).toEqual({
      decision: 'run',
      reason: 'not-pausable',
    });
  });

  it('at backoff the oldest runs and younger jobs pause', () => {
    expect(decidePause({ state: 'backoff', self: self('old'), jobs, nowMs: 1 }).decision).toBe(
      'run',
    );
    expect(decidePause({ state: 'backoff', self: self('mid'), jobs, nowMs: 1 }).decision).toBe(
      'pause',
    );
    expect(decidePause({ state: 'backoff', self: self('solo'), jobs: [], nowMs: 1 }).decision).toBe(
      'run',
    );
  });

  it('a job with a slot-owning nested run is never paused; a slot-less one does not block (N1)', () => {
    const withInner = (holdsSlot: boolean) => [
      ...jobs,
      { id: 'inner', parentJob: 'mid', holdsSlot },
    ];
    expect(
      decidePause({ state: 'backoff', self: self('mid'), jobs: withInner(true), nowMs: 1 }),
    ).toEqual({ decision: 'run', reason: 'nested-slot' });
    expect(
      decidePause({ state: 'backoff', self: self('mid'), jobs: withInner(false), nowMs: 1 })
        .decision,
    ).toBe('pause');
    // Another job's nested run does not protect this one.
    expect(
      decidePause({ state: 'backoff', self: self('new'), jobs: withInner(true), nowMs: 1 })
        .decision,
    ).toBe('pause');
  });

  it('the pause cap ends before a frozen slot holder can lose its lock (R6-1)', () => {
    // A nested holder's last refresh can land SLOT_LOCK_UPDATE_MS before the
    // freeze; the lock is stealable once SLOT_LOCK_STALE_MS old.
    expect(MAX_PAUSE_MS).toBeLessThan(SLOT_LOCK_STALE_MS - SLOT_LOCK_UPDATE_MS);
    expect(SLOT_LOCK_UPDATE_MS).toBeLessThanOrEqual(SLOT_LOCK_STALE_MS / 2);
  });

  it('the starvation cap gives a real run window, then the job can pause again', () => {
    let pausedAtMs: number | null = 0;
    let capResumedAtMs: number | null = null;
    const at = (nowMs: number) =>
      decidePause({ state: 'backoff', self: self('new'), jobs, nowMs, pausedAtMs, capResumedAtMs });

    expect(at(MAX_PAUSE_MS - 1).decision).toBe('pause');
    const cap = at(MAX_PAUSE_MS);
    expect(cap).toEqual({ decision: 'run', reason: 'cap' });
    // The runner records the resume the way runGoverned does.
    pausedAtMs = null;
    capResumedAtMs = MAX_PAUSE_MS;
    // Every 5 s poll inside the window keeps it running.
    for (let t = MAX_PAUSE_MS + 5_000; t < MAX_PAUSE_MS + CAP_RUN_WINDOW_MS; t += 5_000) {
      expect(at(t), `t=${t}`).toEqual({ decision: 'run', reason: 'run-window' });
    }
    expect(at(MAX_PAUSE_MS + CAP_RUN_WINDOW_MS).decision).toBe('pause');
  });
});

describe('buildRunDeferral / runningEntries', () => {
  const pressure = {
    state: 'hold' as const,
    score: 15,
    reason: 'kernel warning',
    memAvailableBytes: 1,
  };

  it("lists cleo run jobs and the ledger's other admitted runs together, oldest first (T13133)", () => {
    const entries = runningEntries(
      [job({ id: 'r', pid: 7, startedAtMs: 20, command: 'npx vitest run' })],
      [
        {
          label: 'tool:test',
          pid: 9,
          command: 'cleo verify T1',
          cwd: '/p',
          state: 'admitted',
          admittedAtMs: 10,
          enqueuedAtMs: 5,
          footprintBytes: 18 * 1024 ** 3,
          scope: 'full',
          task: 'T1',
        },
        // A cleo run job's own entry is represented by its job record.
        {
          label: 'run:test-run',
          pid: 7,
          command: 'npx vitest run',
          cwd: '/p',
          state: 'admitted',
          admittedAtMs: 20,
          enqueuedAtMs: 20,
          footprintBytes: 6 * 1024 ** 3,
          scope: 'narrowed',
        },
        // Waiting runs hold nothing.
        {
          label: 'tool:build',
          pid: 11,
          command: 'cleo verify T2',
          cwd: '/p',
          state: 'waiting',
          admittedAtMs: null,
          enqueuedAtMs: 1,
          footprintBytes: 18 * 1024 ** 3,
        },
      ],
    );
    expect(entries.map((e) => [e.source, e.class, e.command])).toEqual([
      ['verify', 'tool:test', 'cleo verify T1'],
      ['run', 'test-run', 'npx vitest run'],
    ]);
    // T13132: status says what holds the budget — scope, task and bytes,
    // for a cleo run job from its own ledger entry.
    expect(entries.map((e) => [e.scope, e.task, e.footprintBytes])).toEqual([
      ['full', 'T1', 18 * 1024 ** 3],
      ['narrowed', undefined, 6 * 1024 ** 3],
    ]);
  });

  it('offers CI, a narrower run, retry and the FIFO queue for tests', () => {
    const { details, alternatives, fix } = buildRunDeferral({
      cls: 'test-run',
      argv: ['npx', 'vitest', 'run', 'a b.test.ts'],
      reason: 'no slot free',
      retryAfterMs: 2000,
      queuePosition: 3,
      pressure,
      running: [],
    });
    expect(details.queuePosition).toBe(3);
    const commands = alternatives.map((a) => a.command);
    expect(commands[0]).toContain('ci:<pr>');
    expect(commands).toContain("cleo run --wait --timeout 1800 -- npx vitest run 'a b.test.ts'");
    expect(fix).toContain('nothing was started');
  });

  it('offers a queued retry without closing apps under memory pressure (T16017)', () => {
    const { details, alternatives, fix } = buildRunDeferral({
      cls: 'test-run',
      argv: ['vitest', 'run', 'file.test.ts'],
      reason: 'memory pressure',
      retryAfterMs: 2000,
      queuePosition: 3,
      pressure,
      memoryPressure: {
        score: 24,
        fullStall: 0,
        refuseAbove: 25,
        resumeAtOrBelow: 15,
        latched: true,
        memAvailableBytes: null,
        summary: 'kernel level warning',
      },
      running: [],
    });
    expect(details).toMatchObject({ class: 'test-run', queuePosition: 3 });
    expect(fix).toContain('kernel level warning');
    expect(fix).toContain('15 or below (now 24)');
    expect(fix).toContain('cleo run --wait');
    expect(fix).not.toMatch(/close|quit|restart/i);
    expect(alternatives.map((a) => a.command)).toContain(
      'cleo run --wait --timeout 1800 -- vitest run file.test.ts',
    );
  });

  it('suggests narrowing the build for build classes', () => {
    const { alternatives } = buildRunDeferral({
      cls: 'scoped-build',
      argv: ['pnpm', 'build'],
      reason: 'r',
      retryAfterMs: 1,
      pressure,
      running: [],
    });
    expect(alternatives[0]?.command).toContain('--filter');
    expect(alternatives.some((a) => a.command.includes('ci:'))).toBe(false);
  });
});

describe('process-tree watchdog (T13563)', () => {
  it('parses ps cpu time on macOS and Linux', () => {
    expect(parsePsTime('0:01.50')).toBe(1500);
    expect(parsePsTime('01:02:03')).toBe(3_723_000);
    expect(parsePsTime('2-00:00:01')).toBe(172_801_000);
    expect(Number.isNaN(parsePsTime('junk'))).toBe(true);
  });

  it('resolves several process groups with one ps, skipping a gone pid (T13965)', () => {
    const groups = processGroupsOf([process.pid, 2_147_483_000]);
    expect(groups.get(process.pid)).toEqual(expect.any(Number));
    expect(groups.has(2_147_483_000)).toBe(false);
    expect(processGroupsOf([]).size).toBe(0);
  });

  it('sums a tree from one ps table, ignoring other processes', () => {
    const table = [
      '  10     1   0:05.00  1000',
      '  11    10   0:01.00   500',
      '  12    11   0:00.50   250',
      '  99     1   9:00.00  9999',
    ].join('\n');
    expect(treeUsageFromTable(table, 10)).toEqual({
      cpuMs: 6500,
      rssBytes: 1750 * 1024,
      processes: 3,
    });
    expect(treeUsageFromTable(table, 42)).toBeNull();
    // With a command column (T13972) the tree's command lines come back too.
    const withCommands = [
      '  10     1   0:05.00  1000 git push origin x',
      '  11    10   0:01.00   500 /bin/sh .git/hooks/pre-push',
      '  99     1   9:00.00  9999 other',
    ].join('\n');
    expect(treeUsageFromTable(withCommands, 10)?.commands?.sort()).toEqual([
      '/bin/sh .git/hooks/pre-push',
      'git push origin x',
    ]);
  });

  it('flags hung after the idle window, clears it when CPU moves, and never counts a paused run as idle', () => {
    const limits = { maxWallMs: null, idleWindowMs: 60_000 };
    const usage = (cpuMs: number) => ({ cpuMs, rssBytes: 1, processes: 1 });
    const at = (nowMs: number, cpuMs: number, paused = false) => ({
      nowMs,
      startedAtMs: 0,
      pausedTotalMs: 0,
      paused,
      usage: usage(cpuMs),
    });
    let s = watchRun(RUN_WATCH_START, at(0, 100), limits);
    s = watchRun(s.next, at(30_000, 100), limits);
    expect(s.events).toEqual([]);
    s = watchRun(s.next, at(90_000, 100), limits);
    expect(s.events).toEqual(['hung']);
    s = watchRun(s.next, at(120_000, 100), limits);
    expect(s.events).toEqual([]);
    s = watchRun(s.next, at(150_000, 5_000), limits);
    expect(s.events).toEqual(['active-again']);
    expect(s.next.hungAtMs).toBeNull();
    // Paused: idle never accrues.
    let p = watchRun(RUN_WATCH_START, at(0, 100), limits);
    p = watchRun(p.next, at(600_000, 100, true), limits);
    expect(p.events).toEqual([]);
    expect(p.next.idleSinceMs).toBeNull();
  });

  it('sequential short workers, each below an earlier peak, never read as hung (T13679)', () => {
    const limits = { maxWallMs: null, idleWindowMs: 60_000 };
    const at = (nowMs: number, cpuMs: number) => ({
      nowMs,
      startedAtMs: 0,
      pausedTotalMs: 0,
      paused: false,
      usage: { cpuMs, rssBytes: 1, processes: 2 },
    });
    // A heavy first batch, then one short worker per batch: the live-tree sum
    // drops as each exits and climbs again, always below the first peak.
    const samples = [60_000, 2_000, 3_500, 5_000, 1_500, 3_000, 4_500, 1_200, 2_700, 4_200];
    let s = watchRun(RUN_WATCH_START, at(0, samples[0] ?? 0), limits);
    const events: string[] = [];
    samples.slice(1).forEach((cpuMs, i) => {
      s = watchRun(s.next, at((i + 1) * 30_000, cpuMs), limits);
      events.push(...s.events);
    });
    expect(events).toEqual([]);
    expect(s.next.hungAtMs).toBeNull();
    // A tree that then stays flat for the window is still flagged, once.
    const flat: string[] = [];
    for (let t = 330_000; t <= 450_000; t += 30_000) {
      s = watchRun(s.next, at(t, 4_200), limits);
      flat.push(...s.events);
    }
    expect(flat).toEqual(['hung']);
  });

  it('flags overdue once past the unpaused maximum wall time', () => {
    const limits = { maxWallMs: 60_000, idleWindowMs: 10 * 60_000 };
    const at = (nowMs: number, pausedTotalMs = 0) => ({
      nowMs,
      startedAtMs: 0,
      pausedTotalMs,
      paused: false,
      usage: null,
    });
    expect(watchRun(RUN_WATCH_START, at(90_000, 40_000), limits).events).toEqual([]);
    const first = watchRun(RUN_WATCH_START, at(90_000), limits);
    expect(first.events).toEqual(['overdue']);
    expect(watchRun(first.next, at(120_000), limits).events).toEqual([]);
  });

  it('reads per-run limits from the environment, else the class defaults', () => {
    expect(runWatchLimits('test-run', {})).toEqual({
      maxWallMs: 60 * 60_000,
      idleWindowMs: 10 * 60_000,
    });
    expect(
      runWatchLimits('test-run', { CLEO_RUN_MAX_WALL_MIN: '5', CLEO_RUN_IDLE_MIN: '2' }),
    ).toEqual({
      maxWallMs: 5 * 60_000,
      idleWindowMs: 2 * 60_000,
    });
    expect(runWatchLimits('interactive-cli', {}).maxWallMs).toBeNull();
  });
});
