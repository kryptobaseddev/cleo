/**
 * Tests for runGoverned (T12979, T12980, T12981): the `cleo run` engine,
 * driven entirely through fakes (a fake child process group, a fake clock,
 * scripted pressure samples). No real process is ever signalled.
 *
 * Coverage:
 *   - admitted run: env markers, renice, release, registry cleanup
 *   - deferral without --wait: nothing spawned; running[] names holders
 *   - --wait: FIFO (only the head acquires), timeout with queue position
 *   - pause under backoff when younger, resume when it eases, SIGCONT on exit
 *   - no signal after exit even when a sample resolves after the child died
 *   - non-pausable jobs are never paused
 *   - runner signals are forwarded to the group (SIGCONT first)
 *   - spawn failure releases the grant and cleans up
 *
 * @task T12979
 * @task T12980
 * @task T12981
 */

import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AdmissionResult, MemoryPressureReading, ResourceClass } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GovernedRunInTestRunnerError } from '../../tasks/tool-runner-guard.js';
import {
  type AdmissionGrant,
  type AdmissionOutcome,
  type AdmissionRequest,
  type AdmitOptions,
  admissionIoError,
  admit,
  footprintForClass,
  readLedger,
} from '../admission-ledger.js';
import type { ResourceSample } from '../backend.js';
import { _resetGovernorStateForTest, governorSlotDir, ResourceGovernor } from '../governor.js';
import { MEASURED_MIN_RUNS, readCountedPeak, readMeasuredPeak } from '../hook-footprint.js';
import * as footprint from '../process-footprint.js';
import {
  listRunJobs,
  type ProcessRow,
  processStart,
  processTable,
  type RunJob,
  runAdmissionEntries,
  STOP_GRACE_MS,
  signalGroup,
  signalPid,
  writeRunJob,
} from '../run-admission.js';
import {
  type GovernedChild,
  governedStdio,
  LIGHT_CEILING_KILL_GRACE_MS,
  type RunGovernedDeps,
  runGoverned,
  spawnGovernedChild,
} from '../run-governed.js';
import {
  assessGovernorHolder,
  lockSlot,
  readGovernorHolder,
  writeHolderRecord,
} from '../slot-holder.js';
import { _resetToolGroupsForTest, activeToolGroups } from '../tool-groups.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

type Level = 'ok' | 'hold' | 'backoff';

function sampleOf(level: Level): ResourceSample {
  const some = level === 'ok' ? 0 : level === 'hold' ? 15 : 30;
  const line = { avg10: some, avg60: some, avg300: some, totalUs: 0 };
  return {
    sampledAtMs: 0,
    pressureAvailable: true,
    memAvailableBytes: 8 * 1024 ** 3,
    globalPressure: { some: line, full: { avg10: 0, avg60: 0, avg300: 0, totalUs: 0 } },
    slicePressure: null,
    cpuPressure: null,
    walObservations: [],
  };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-run-governed-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Harness {
  deps: Partial<RunGovernedDeps>;
  child: GovernedChild & { pid: number };
  signals: Array<[number, string]>;
  spawned: Array<{
    file: string;
    args: readonly string[];
    env: NodeJS.ProcessEnv;
    detached: boolean;
    passthrough: boolean;
  }>;
  acquires: number;
  released: number;
  /** Every request the ledger was asked (T13132). */
  requests: AdmissionRequest[];
  clock: { t: number };
  sampleCalls: () => number;
  forward: (sig: NodeJS.Signals) => void;
  exit: (code: number | null, signal?: NodeJS.Signals | null) => void;
}

/** The memory gate's readings on a refused test run (T13127). */
const PRESSURE_READING: MemoryPressureReading = {
  score: 40,
  fullStall: 0,
  refuseAbove: 25,
  resumeAtOrBelow: 15,
  latched: false,
  memAvailableBytes: 2 * 1024 ** 3,
  summary:
    'kernel level warning; 62% of RAM wired or compressed; swap 13.6 GiB used of 15.4 GiB (28% of RAM)',
};

function harness(opts: {
  levels?: Level[];
  admissions?: Array<'grant' | 'deny' | 'pressure'>;
  onSample?: (n: number, h: Harness) => void;
  onSleep?: (n: number, h: Harness) => void;
  spawnThrows?: boolean;
  groupOf?: (pid: number) => number | null;
  ancestorsOf?: (pid: number) => readonly number[] | null;
  onAcquire?: (h: Harness) => void;
  acquireThrows?: Error;
  jobsDir?: string;
  /** The fake child's pid. @defaultValue 500 */
  childPid?: number;
  /** The ledger finds an enclosing admission: the run rides it (T13133). */
  ledgerNested?: boolean;
  /** The child's tree usage (T13563). @defaultValue unmeasured */
  treeUsage?: RunGovernedDeps['treeUsage'];
  treeFootprint?: RunGovernedDeps['treeFootprint'];
  observeRss?: AdmissionGrant['observeRss'];
}): Harness {
  const clock = { t: 1_000_000 };
  let calls = 0;
  let sleeps = 0;
  let handler: ((s: NodeJS.Signals) => void) | null = null;
  const child = Object.assign(new EventEmitter(), {
    pid: opts.childPid ?? 500,
  }) as GovernedChild & {
    pid: number;
  };
  const admissions = [...(opts.admissions ?? ['grant'])];
  const h: Harness = {
    child,
    signals: [],
    spawned: [],
    acquires: 0,
    released: 0,
    requests: [],
    clock,
    sampleCalls: () => calls,
    forward: (sig) => handler?.(sig),
    exit: (code, signal = null) => child.emit('exit', code, signal),
    deps: {},
  };
  const grant = (): AdmissionResult => ({
    deferred: false,
    class: 'test-run',
    slot: 0,
    acquiredAtMs: clock.t,
    release: async () => {
      h.released++;
    },
  });
  h.deps = {
    sample: async () => {
      calls++;
      const levels = opts.levels ?? ['ok'];
      const level = levels[Math.min(calls - 1, levels.length - 1)] as Level;
      opts.onSample?.(calls, h);
      return sampleOf(level);
    },
    // The admission ledger, scripted by the same `admissions` (T13133).
    admit: async (req: AdmissionRequest, o: AdmitOptions): Promise<AdmissionOutcome> => {
      h.requests.push(req);
      const t0 = clock.t;
      const take = (): 'grant' | 'deny' | 'pressure' | undefined => {
        h.acquires++;
        opts.onAcquire?.(h);
        if (opts.acquireThrows) throw opts.acquireThrows;
        return admissions.length > 1 ? admissions.shift() : admissions[0];
      };
      let next: 'grant' | 'deny' | 'pressure' | undefined;
      try {
        next = take();
      } catch (err) {
        const io = admissionIoError(err);
        if (io === null) throw err;
        return {
          admitted: true,
          grant: {
            id: null,
            token: '',
            nested: false,
            ungoverned: io,
            waitedMs: 0,
            footprintBytes: 0,
            release: async () => {},
          },
        };
      }
      while (
        next !== 'grant' &&
        o.wait &&
        clock.t - t0 < (o.timeoutMs ?? 0) &&
        o.signal?.aborted !== true
      ) {
        if (next === 'pressure') o.memoryPressure?.waiting(PRESSURE_READING, clock.t - t0);
        await (o.sleep ?? (async () => {}))(o.pollMs ?? 1000);
        next = take();
      }
      if (next === 'grant') {
        if (clock.t > t0) o.memoryPressure?.admitted(clock.t - t0, null);
        const nested = opts.ledgerNested === true;
        return {
          admitted: true,
          grant: {
            id: nested ? null : 'g1',
            token: nested ? 'outer.tok' : 'g1.tok',
            nested,
            ungoverned: null,
            waitedMs: clock.t - t0,
            footprintBytes: nested ? 0 : 1,
            observeRss: opts.observeRss,
            release: async () => {
              h.released++;
            },
          },
        };
      }
      const pressure = next === 'pressure';
      return {
        admitted: false,
        refusal: {
          reason: pressure
            ? `memory pressure 40 (refused above 25, resumes at 15 or below): ${PRESSURE_READING.summary}`
            : 'machine budget in use: 36 GiB of 36 GiB by 1 run(s)',
          retryAfterMs: pressure ? 10_000 : 2_000,
          memoryPressure: pressure ? PRESSURE_READING : null,
          ahead: 0,
          holders: [],
        },
      };
    },
    tryAcquire: async (cls: ResourceClass) => {
      h.acquires++;
      opts.onAcquire?.(h);
      if (opts.acquireThrows) throw opts.acquireThrows;
      const next = admissions.length > 1 ? admissions.shift() : admissions[0];
      if (next === 'pressure') {
        return {
          deferred: true,
          class: cls,
          retryAfterMs: 10_000,
          reason: `memory pressure 40 is above 25 (${PRESSURE_READING.summary})`,
          memoryPressure: PRESSURE_READING,
        };
      }
      return next === 'grant'
        ? grant()
        : { deferred: true, class: cls, retryAfterMs: 1000, reason: 'no slot free' };
    },
    spawn: (file, args, o) => {
      if (opts.spawnThrows) throw new Error('ENOENT: no such file');
      h.spawned.push({
        file,
        args,
        env: o.env,
        detached: o.detached,
        passthrough: o.passthrough,
      });
      return child;
    },
    signal: (pid, sig) => {
      h.signals.push([pid, sig]);
      return true;
    },
    signalPid: (pid, sig) => {
      h.signals.push([pid, `pid:${sig}`]);
      return true;
    },
    start: (pid) => `start-${pid}`,
    renice: () => {},
    now: () => clock.t,
    sleep: async (ms) => {
      sleeps++;
      clock.t += ms;
      await new Promise((r) => setImmediate(r));
      opts.onSleep?.(sleeps, h);
    },
    onRunnerSignal: (fn) => {
      handler = fn;
      return () => {
        handler = null;
      };
    },
    jobsDir: opts.jobsDir ?? join(dir, 'jobs'),
    ledger: () => [],
    pid: process.pid, // alive for the registry's liveness probe
    groupOf: opts.groupOf ?? (() => null),
    ancestorsOf: opts.ancestorsOf ?? (() => []),
    treeUsage: opts.treeUsage ?? (() => null),
    processTable: () => [],
    treeFootprint: opts.treeFootprint ?? (() => null),
    chargesDir: join(dir, 'hooks'),
  };
  return h;
}

/** A heartbeat within the stale window for every test's fake-clock span. */
const FRESH = 1_030_000;

/** An older live job, so this one is "younger" under backoff. */
function olderJob(): RunJob {
  return {
    id: 'older',
    pid: process.pid,
    runnerStart: `start-${process.pid}`,
    childPid: null,
    childStart: null,
    class: 'test-run',
    command: 'older',
    cwd: '/',
    startedAtMs: 1,
    sessionId: null,
    pausedAtMs: null,
    pausable: true,
    heartbeatAtMs: FRESH, // fresh for the fake clock's first minute
  };
}

/**
 * A pausable command (T14093: a test run is never paused), for the tests of
 * the pause machinery itself.
 */
const BUILD = { cls: 'scoped-build' as const, argv: ['pnpm', 'run', 'build'] };

const base = (h: Harness, over: Record<string, unknown> = {}) => ({
  argv: ['npx', 'vitest', 'run', 'a.test.ts'],
  cls: 'test-run' as const,
  cwd: dir,
  env: { PATH: '/bin' },
  sessionId: 'ses_1',
  pollMs: 5000,
  deps: h.deps,
  ...over,
});

describe('a hooked run records its measured peak (T13921)', () => {
  const MIB = 1024 ** 2;
  /** One hooked push: the tree reads `rssMb` per sample; it exits `code` after `ticks` polls. */
  const push = async (rssMb: number, code: number, ticks: number, hookSeen = true) => {
    const commands = ['git push', ...(hookSeen ? ['/bin/sh .git/hooks/pre-push'] : [])];
    const h = harness({
      treeUsage: () => ({ cpuMs: 1, rssBytes: rssMb * MIB, processes: 2, commands }),
      treeFootprint: () => rssMb * MIB,
      onSleep: (n, hh) => {
        if (n === ticks) hh.exit(code);
      },
    });
    await runGoverned(
      base(h, { argv: ['git', 'push'], cls: 'scoped-build', hookKey: 'pre-push:k' }),
    );
  };
  const hooks = () => join(dir, 'hooks');

  it('counts exit-0 runs sampled twice, and charges only after enough of them', async () => {
    await push(9000, 1, 4); // a failed push: not a measurement
    await push(100, 0, 1); // "Everything up-to-date": one sample at most, not counted
    await push(100, 0, 8, false); // the hook never ran in the tree (HUSKY=0, a slow network)
    expect(readCountedPeak('pre-push:k', hooks())).toBeNull();
    for (let i = 0; i < MEASURED_MIN_RUNS - 1; i++) await push(3000, 0, 4);
    expect(readCountedPeak('pre-push:k', hooks())).toBeNull(); // not enough counted runs yet
    await push(500, 0, 4); // a light counted run never lowers the peak
    expect(readCountedPeak('pre-push:k', hooks())).toBe(3000 * MIB);
  });

  it('a plain command key counts every tree sample, whatever the tree runs (T14281)', async () => {
    const key = 'cmd:abc';
    for (let i = 0; i < MEASURED_MIN_RUNS; i++) {
      const h = harness({
        // No process in the tree is named after the key.
        treeUsage: () => ({ cpuMs: 1, rssBytes: 800 * MIB, processes: 2, commands: ['node tsc'] }),
        treeFootprint: () => 800 * MIB,
        onSleep: (n, hh) => {
          if (n === 4) hh.exit(0);
        },
      });
      await runGoverned(base(h, { ...BUILD, hookKey: key }));
    }
    expect(readCountedPeak(key, hooks())).toBe(800 * MIB);
  });
});

describe("the ledger charge follows the run's measured tree (T14116)", () => {
  const GIB = 1024 ** 3;

  it('does not sample a frozen build or shrink when it resumes after a full window', async () => {
    writeRunJob(olderJob(), join(dir, 'jobs'));
    const sample = vi.fn(async () => sampleOf('ok'));
    const treeFootprint = vi.fn(() => 0.5 * GIB);
    const h = harness({
      levels: ['ok', 'backoff', 'ok'],
      treeFootprint,
      onSleep: (n, hh) => {
        if (n === 2) hh.clock.t += 180_000;
        if (n === 4) hh.exit(0);
      },
    });
    h.deps = {
      ...h.deps,
      admit: (req, opts) =>
        admit(req, { ...opts, dir: join(dir, 'ledger'), capacityBytes: 24 * GIB, sample, env: {} }),
    };
    const result = await runGoverned(
      base(h, { ...BUILD, hookKey: 'cmd:build', footprintBytes: 24 * GIB }),
    );
    expect(result).toMatchObject({ kind: 'exited', pauses: 1, pausedMs: 185_000 });
    expect(treeFootprint).toHaveBeenCalledTimes(2); // At 5 s and 10 s of running time.
    expect(sample).toHaveBeenCalledTimes(1); // The real ledger admitted but never recharged.
  });

  it('charges the larger of RSS and physical footprint, including compressed pages', async () => {
    const MIB = 1024 ** 2;
    const observeRss = vi.fn();
    const h = harness({
      treeUsage: () => ({ cpuMs: 1, rssBytes: 170 * MIB, processes: 2, commands: ['git push'] }),
      observeRss,
      treeFootprint: vi
        .fn((): number | null => null)
        .mockReturnValueOnce(400 * MIB)
        .mockReturnValueOnce(100 * MIB),
      onSleep: (n, hh) => n === 4 && hh.exit(0),
    });
    await runGoverned(base(h, { ...BUILD, hookKey: 'pre-push:k' }));
    expect(observeRss.mock.calls).toEqual([
      [400 * MIB, 5000],
      [170 * MIB, 10_000],
      [170 * MIB, undefined], // Timed-out footprint: RSS can only raise.
    ]);
  });

  it.each([
    'linux',
    'darwin',
  ])('requires a full footprint for non-light runs on %s', async (platform) => {
    const host = process.platform;
    const probe = vi
      .spyOn(footprint, 'processTreeFootprint')
      .mockReturnValueOnce(footprint.parseProcStatusBytes('VmRSS: 1024 kB\nVmSwap: 1024 kB'))
      .mockReturnValue(null);
    const observeRss = vi.fn();
    const h = harness({
      treeUsage: () => ({ cpuMs: 1, rssBytes: 1024 ** 2, processes: 1 }),
      observeRss,
      onSleep: (n, hh) => n === 4 && hh.exit(0),
    });
    const { treeFootprint: _fake, ...deps } = h.deps;
    try {
      Object.defineProperty(process, 'platform', { value: platform });
      await runGoverned(base(h, { ...BUILD, hookKey: 'cmd:build', deps }));
      expect(probe).toHaveBeenCalledWith(h.child.pid, platform, 'admission');
      expect(observeRss.mock.calls).toEqual([
        [2 * 1024 ** 2, 5000],
        [1024 ** 2, undefined],
        [1024 ** 2, undefined],
      ]);
      expect(readMeasuredPeak('cmd:build', join(dir, 'hooks'))).toBeNull();
    } finally {
      Object.defineProperty(process, 'platform', { value: host });
      probe.mockRestore();
    }
  });
});

describe('a run over its charge is reported and recorded (T14162)', () => {
  it('a light-charged script that peaks above its charge warns and records the peak, even on a non-zero exit', async () => {
    const MIB = 1024 ** 2;
    const notices: Array<[string, string]> = [];
    const h = harness({
      treeUsage: () => ({
        cpuMs: 1,
        rssBytes: 3000 * MIB,
        processes: 3,
        commands: [
          'node scripts/audit/emit-route-guards.cjs',
          'node scripts/typecheck/full-program.cjs',
        ],
      }),
      onSleep: (n, hh) => n === 4 && hh.exit(1),
    });
    await runGoverned(
      base(h, {
        ...BUILD,
        argv: ['node', 'scripts/audit/emit-route-guards.cjs', '--check'],
        hookKey: 'emit-route-guards.cjs:abc',
        footprintBytes: 1024 * MIB,
        notice: (m: string, l: string) => notices.push([l, m]),
      }),
    );
    expect(notices).toContainEqual([
      'warn',
      expect.stringMatching(
        /^measured peak 2\.9 GiB exceeded its 1\.0 GiB charge; the next run of this command is charged from the measured peak$/,
      ),
    ]);
    expect(readMeasuredPeak('emit-route-guards.cjs:abc', join(dir, 'hooks'))).toBe(3000 * MIB);
  });
});

/**
 * VidaPeps (mbx 01M677ZWTK6Y43MQGZ40SWE8BG, 10.27): a Node 26 grandchild aborted
 * at node.cc:621 because a detached (setsid) child inherited /dev/tty on stdin,
 * where tcgetattr fails with EIO. A matched run with </dev/null exited 0 (T14169).
 */
describe('a detached child never inherits a terminal on stdin (T14169)', () => {
  it('governedStdio: /dev/null on stdin only when detached and the stdin is a terminal', () => {
    expect(governedStdio({ detached: true, passthrough: false }, true)).toEqual(['ignore', 2, 2]);
    expect(governedStdio({ detached: true, passthrough: true }, true)).toEqual([
      'ignore',
      'inherit',
      'inherit',
    ]);
    // A pipe or file on stdin is passed on (--passthrough relies on it).
    expect(governedStdio({ detached: true, passthrough: false }, false)).toEqual(['inherit', 2, 2]);
    expect(governedStdio({ detached: true, passthrough: true }, false)).toEqual([
      'inherit',
      'inherit',
      'inherit',
    ]);
    // A child in the runner's session (--foreground) keeps the terminal.
    expect(governedStdio({ detached: false, passthrough: false }, true)).toEqual(['inherit', 2, 2]);
    expect(governedStdio({ detached: false, passthrough: true }, true)).toEqual([
      'inherit',
      'inherit',
      'inherit',
    ]);
  });

  it('says when it withholds the terminal, and --foreground keeps it', async () => {
    const run = async (over: Record<string, unknown>) => {
      const notices: Array<[string, string]> = [];
      const h = harness({ onSample: (n, hh) => n === 2 && hh.exit(0) });
      h.deps = { ...h.deps, stdinIsTty: () => true };
      await runGoverned(
        base(h, { ...over, notice: (m: string, l: string) => notices.push([l, m]) }),
      );
      return { notices, detached: h.spawned[0]?.detached };
    };
    const detached = await run({});
    expect(detached.detached).toBe(true);
    expect(detached.notices).toContainEqual([
      'info',
      'stdin is a terminal: the command runs in its own session and gets /dev/null on stdin (--foreground keeps the terminal)',
    ]);
    const foreground = await run({ foreground: true });
    expect(foreground.detached).toBe(false);
    expect(foreground.notices.map(([, m]) => m)).not.toContainEqual(
      expect.stringMatching(/gets \/dev\/null on stdin/),
    );
  });
});

describe('the hung/overdue watchdog (T13563)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  /** The job record as the runner last wrote it. */
  const recordOf = (h: Harness) => {
    const jobs = join(dir, 'jobs');
    const file = readdirSync(jobs).find((f) => f.endsWith('.json'));
    return file === undefined
      ? null
      : (JSON.parse(readFileSync(join(jobs, file), 'utf8')) as RunJob);
  };

  it('flags a run whose tree uses no CPU past the idle window as hung, without killing it', async () => {
    vi.stubEnv('CLEO_RUN_IDLE_MIN', '1');
    const notices: string[] = [];
    let seen: RunJob | null = null;
    const h = harness({
      // A sleeping tree: the same CPU time at every sample.
      treeUsage: () => ({ cpuMs: 4200, rssBytes: 300 * 1024 ** 2, processes: 3 }),
      onSleep: (n, hh) => {
        // 5 s ticks; samples every 30 s; idle from the 2nd sample, hung a minute later.
        if (n === 30) {
          seen = recordOf(hh);
          hh.exit(0);
        }
      },
    });
    await runGoverned(base(h, { notice: (line: string) => notices.push(line) }));
    expect(
      notices.some((l) => l.startsWith('hung?') && l.includes('pid 500') && l.includes('ses_1')),
    ).toBe(true);
    expect(seen).toMatchObject({ measuredRssBytes: 300 * 1024 ** 2, cpuMs: 4200 });
    expect(seen?.hungAtMs).toEqual(expect.any(Number));
    expect(h.signals).toEqual([]);
  });

  it('never flags a run overdue for a pause still in progress (T13570)', async () => {
    vi.stubEnv('CLEO_RUN_MAX_WALL_MIN', '1');
    writeRunJob(olderJob(), join(dir, 'jobs'));
    const notices: string[] = [];
    let seen: RunJob | null = null;
    const h = harness({
      // Backoff from the 2nd sample on: this younger job is paused and stays paused.
      levels: ['ok', 'backoff'],
      treeUsage: () => ({ cpuMs: 0, rssBytes: 1, processes: 1 }),
      onSleep: (n, hh) => {
        // The older job stays alive, so this one stays paused.
        writeRunJob({ ...olderJob(), heartbeatAtMs: hh.clock.t }, join(dir, 'jobs'));
        // 5 s ticks: well past the 1 min limit, nearly all of it paused.
        if (n === 40) {
          seen = recordOf(hh);
          hh.exit(0);
        }
      },
    });
    await runGoverned(base(h, { ...BUILD, notice: (line: string) => notices.push(line) }));
    expect(h.signals.some(([, s]) => s === 'SIGSTOP')).toBe(true);
    expect(notices.some((l) => l.startsWith('overdue:'))).toBe(false);
    expect(seen?.overdueAtMs ?? null).toBeNull();
  });

  it('flags a run past its maximum wall time as overdue once, and a busy tree is never hung', async () => {
    vi.stubEnv('CLEO_RUN_MAX_WALL_MIN', '1');
    vi.stubEnv('CLEO_RUN_IDLE_MIN', '1');
    const notices: string[] = [];
    let cpu = 0;
    let seen: RunJob | null = null;
    const h = harness({
      treeUsage: () => {
        cpu += 20_000;
        return { cpuMs: cpu, rssBytes: 1024, processes: 1 };
      },
      onSleep: (n, hh) => {
        if (n === 40) {
          seen = recordOf(hh);
          hh.exit(0);
        }
      },
    });
    await runGoverned(base(h, { notice: (line: string) => notices.push(line) }));
    expect(notices.filter((l) => l.startsWith('overdue:'))).toHaveLength(1);
    expect(notices.some((l) => l.startsWith('hung?'))).toBe(false);
    expect(seen?.overdueAtMs).toEqual(expect.any(Number));
    expect(seen?.hungAtMs).toBeNull();
    expect(h.signals).toEqual([]);
  });
});

describe('T13889 queue deadlines', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['test-run', 'sample'],
    ['db-heavy', 'sample'],
    ['test-run', 'admission'],
    ['db-heavy', 'admission'],
  ] as const)('keeps a %s waiter visible during a stalled %s and removes it on interruption (T14555)', async (cls, phase) => {
    vi.useFakeTimers();
    const h = harness({});
    const notices: string[] = [];
    const pending = (): Promise<never> => new Promise(() => {});
    const running = runGoverned({
      ...base(h, { cls, wait: true, timeoutMs: 120_000 }),
      notice: (line) => notices.push(line),
      deps: {
        ...h.deps,
        now: Date.now,
        ...(phase === 'sample' ? { sample: pending } : { admit: pending, tryAcquire: pending }),
      },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    const entries = () =>
      runAdmissionEntries(
        [],
        listRunJobs(join(dir, 'jobs'), {
          now: Date.now,
          start: (pid) => `start-${pid}`,
        }),
      );
    expect(entries()).toMatchObject([
      {
        label: `run:${cls}`,
        state: 'waiting',
        footprintBytes: 0,
        waitingReason: expect.stringMatching(/sampling|acquiring/),
      },
    ]);
    expect(notices[0]).toMatch(/^waiting: .*\b(sampling|acquiring)\b/);
    const [pendingJob] = listRunJobs(join(dir, 'jobs'), {
      now: Date.now,
      start: (pid) => `start-${pid}`,
    });
    if (pendingJob === undefined) throw new Error('missing pending run');
    writeFileSync(
      join(dir, 'jobs', `${pendingJob.id}.json`),
      JSON.stringify({ ...pendingJob, waitingReason: 42 }),
    );
    expect(entries()).toEqual([]);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(entries()).toHaveLength(1);
    h.forward('SIGTERM');
    await vi.advanceTimersByTimeAsync(250);
    expect(await running).toMatchObject({ kind: 'interrupted', signal: 'SIGTERM' });
    expect(entries()).toEqual([]);
    expect(h.spawned).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('publishes the db governor refusal and clears its waiter after admission (T14555)', async () => {
    const notices: string[] = [];
    const h = harness({
      admissions: ['deny', 'grant'],
      onSleep: (n, hh) => {
        if (n === 1) {
          expect(
            listRunJobs(join(dir, 'jobs'), {
              now: () => hh.clock.t,
              start: (pid) => `start-${pid}`,
            })[0]?.waitingReason,
          ).toBe('no slot free');
          expect(notices).toContain('waiting: no slot free');
        } else hh.exit(0);
      },
    });
    const result = await runGoverned(
      base(h, {
        cls: 'db-heavy',
        wait: true,
        notice: (line: string) => notices.push(line),
      }),
    );
    expect(result).toMatchObject({ kind: 'exited', exitCode: 0 });
    expect(readdirSync(join(dir, 'jobs'))).toEqual([]);
  });

  it('bounds explicit repeated db deferrals with a non-divisible poll interval', async () => {
    const h = harness({ admissions: ['deny'] });
    const started = h.clock.t;
    const result = await runGoverned(
      base(h, { cls: 'db-heavy', wait: true, timeoutMs: 1001, queuePollMs: 400 }),
    );
    expect(result.kind).toBe('deferred');
    expect(h.clock.t - started).toBe(1001);
    expect(h.acquires).toBe(3);
    expect(h.spawned).toEqual([]);
  });

  it('applies the default thirty-minute deadline to a pending admission', async () => {
    vi.useFakeTimers();
    const h = harness({});
    let settled = false;
    const running = runGoverned({
      ...base(h, { wait: true }),
      deps: { ...h.deps, now: Date.now, admit: () => new Promise(() => {}) },
    }).then((result) => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(250);
    expect((await running).kind).toBe('deferred');
    expect(h.spawned).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { cleared: false, fullStall: false },
    { cleared: true, fullStall: false },
    { cleared: false, fullStall: true },
  ])('retains known pressure in a timer-driven timeout: $cleared, full stall $fullStall', async ({
    cleared,
    fullStall,
  }) => {
    vi.useFakeTimers();
    const h = harness({});
    const notices: string[] = [];
    const reading: MemoryPressureReading = fullStall
      ? {
          ...PRESSURE_READING,
          score: 0,
          fullStall: 12,
          refusalReason: 'memory full avg10 12 is above 10',
        }
      : PRESSURE_READING;
    const running = runGoverned({
      ...base(h, { wait: true, timeoutMs: 1001, notice: (line: string) => notices.push(line) }),
      deps: {
        ...h.deps,
        now: Date.now,
        admit: async (_req, opts) => {
          opts.memoryPressure?.waiting(reading, 0);
          if (cleared) opts.memoryPressure?.admitted(0, null);
          return new Promise(() => {});
        },
      },
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(notices).toContainEqual(
      expect.stringContaining(
        fullStall ? 'waiting: memory full avg10 12 is above 10' : 'waiting: memory pressure 40',
      ),
    );
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(250);
    const result = await running;
    expect(result.kind).toBe('deferred');
    if (result.kind !== 'deferred') throw new Error('expected timed-out admission');
    expect(result.details.memoryPressure).toEqual(cleared ? null : reading);
    expect(result.details.queuePosition).toBeNull();
    if (cleared) {
      expect(result.reason).not.toContain('last reported memory pressure');
      expect(result.fix).not.toContain('short of memory');
    } else {
      expect(result.reason).toContain(
        fullStall
          ? 'last reported memory full avg10 12 is above 10'
          : 'last reported memory pressure 40',
      );
      expect(result.fix).toContain('short of memory');
      expect(result.details.retryAfterMs).toBe(10_000);
    }
    expect(h.spawned).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a wait held by pressure outside CLEO ends in the external-pressure verdict naming the programs (T14282)', async () => {
    const h = harness({});
    const details = {
      topProcesses: [{ pid: 4242, command: 'codex', rssBytes: 13 * 1024 ** 3 }],
      expectedAdmitAt: null,
      waitedMs: 120_000,
      memoryPressure: PRESSURE_READING,
    };
    const result = await runGoverned({
      ...base(h, { wait: true, timeoutMs: 600_000 }),
      deps: {
        ...h.deps,
        admit: async () => ({
          admitted: false,
          refusal: {
            reason: 'memory pressure 40 (refused above 25)',
            retryAfterMs: 10_000,
            memoryPressure: PRESSURE_READING,
            ahead: 0,
            holders: [],
            externalPressure: details,
          },
        }),
      },
    });
    expect(result.kind).toBe('external-pressure');
    if (result.kind !== 'external-pressure')
      throw new Error('expected the external-pressure verdict');
    expect(result.details).toEqual(details);
    expect(result.details.topProcesses[0]?.rssBytes).toBeGreaterThan(0);
    expect(result.details.expectedAdmitAt).toBeNull();
    expect(result.fix).toContain('held outside CLEO by codex pid 4242 13.0 GiB');
    expect(result.fix).not.toContain('CLEO_RESOURCES_MODE');
    expect(h.spawned).toEqual([]);
  });

  it('bounds a stalled initial sample before admission', async () => {
    vi.useFakeTimers();
    const h = harness({});
    const running = runGoverned({
      ...base(h, { wait: true, timeoutMs: 1001 }),
      deps: { ...h.deps, now: Date.now, sample: () => new Promise(() => {}) },
    });
    await vi.advanceTimersByTimeAsync(1001);
    expect(await running).toMatchObject({
      kind: 'deferred',
      details: { pressure: { reason: 'resource sample unavailable' } },
    });
    expect(h.acquires).toBe(0);
    expect(h.spawned).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['test-run', 'deadline'],
    ['test-run', 'signal'],
    ['db-heavy', 'deadline'],
    ['db-heavy', 'signal'],
  ] as const)('rejects a late %s grant after %s and releases it exactly once', async (cls, stop) => {
    vi.useFakeTimers();
    const h = harness({});
    let resolveLedger: (out: AdmissionOutcome) => void = () => {};
    let resolveSlot: (out: AdmissionResult) => void = () => {};
    const ledger = new Promise<AdmissionOutcome>((resolve) => {
      resolveLedger = resolve;
    });
    const slot = new Promise<AdmissionResult>((resolve) => {
      resolveSlot = resolve;
    });
    const release = vi.fn(async () => {});
    const running = runGoverned({
      ...base(h, { cls, wait: true, timeoutMs: 1001 }),
      deps: { ...h.deps, now: Date.now, admit: () => ledger, tryAcquire: () => slot },
    });
    await vi.advanceTimersByTimeAsync(0);
    if (stop === 'signal') h.forward('SIGTERM');
    else await vi.advanceTimersByTimeAsync(1001);
    await vi.advanceTimersByTimeAsync(250);
    expect((await running).kind).toBe(stop === 'signal' ? 'interrupted' : 'deferred');
    if (cls === 'test-run') {
      resolveLedger({
        admitted: true,
        grant: {
          id: 'late',
          token: 'late.token',
          nested: false,
          ungoverned: null,
          waitedMs: 1001,
          footprintBytes: 1,
          release,
        },
      });
    } else {
      resolveSlot({ deferred: false, class: cls, slot: 0, acquiredAtMs: Date.now(), release });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(h.spawned).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    'signal',
    'deadline',
  ] as const)('retires its real ledger waiter before returning after %s (T14498)', async (stop) => {
    // Keep real ledger I/O, but expire the queue only after the waiter has unlocked it.
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const ledgerDir = join(dir, 'admission');
    const ledgerOpts = {
      dir: ledgerDir,
      capacityBytes: 10 * 1024 ** 3,
      sample: async () => sampleOf('ok'),
      env: {},
      topMemory: () => [],
    };
    const holder = await admit(
      { label: 'holder', footprintBytes: ledgerOpts.capacityBytes },
      { ...ledgerOpts, wait: false },
    );
    if (!holder.admitted) throw new Error('expected holder');
    const h = harness({});
    try {
      const result = await runGoverned({
        ...base(h, { wait: true, timeoutMs: 500 }),
        deps: {
          ...h.deps,
          now: Date.now,
          admit: (req, opts) => admit(req, { ...opts, ...ledgerOpts }),
          sleep: async () => {
            expect(readLedger(ledgerDir)).toHaveLength(2);
            if (stop === 'signal') h.forward('SIGTERM');
            else vi.advanceTimersByTime(500);
          },
        },
      });
      expect(result.kind).toBe(stop === 'signal' ? 'interrupted' : 'deferred');
      expect(readLedger(ledgerDir).map((entry) => entry.label)).toEqual(['holder']);
      expect(existsSync(join(ledgerDir, 'ledger.json.lock'))).toBe(false);
      expect(h.spawned).toEqual([]);
    } finally {
      await holder.grant.release();
    }
  });

  it('retires a late real ledger grant before returning (T14498)', async () => {
    const ledgerDir = join(dir, 'admission');
    const h = harness({});
    const result = await runGoverned({
      ...base(h, { wait: true }),
      deps: {
        ...h.deps,
        now: Date.now,
        admit: async (req, opts) => {
          const out = await admit(req, {
            ...opts,
            dir: ledgerDir,
            capacityBytes: 10 * 1024 ** 3,
            sample: async () => sampleOf('ok'),
            env: {},
            topMemory: () => [],
          });
          h.forward('SIGTERM');
          return out;
        },
      },
    });
    expect(result.kind).toBe('interrupted');
    expect(readLedger(ledgerDir)).toEqual([]);
    expect(existsSync(join(ledgerDir, 'ledger.json.lock'))).toBe(false);
    expect(h.spawned).toEqual([]);
  });

  it.each([
    'immediate',
    'nested',
    'fail-open',
  ] as const)('preserves %s admission and lets the child run past its queue deadline', async (mode) => {
    const h = harness({
      ledgerNested: mode === 'nested',
      ...(mode === 'fail-open'
        ? { acquireThrows: Object.assign(new Error('permission denied'), { code: 'EACCES' }) }
        : {}),
      onSample: (n, hh) => n === 2 && hh.exit(0),
    });
    const result = await runGoverned(base(h, { wait: true, timeoutMs: 10, pollMs: 5000 }));
    expect(result).toMatchObject({ kind: 'exited', exitCode: 0, durationMs: 5000 });
    expect(h.spawned).toHaveLength(1);
    expect(h.released).toBe(mode === 'fail-open' ? 0 : 1);
  });
});

describe('runGoverned', () => {
  it('runs an admitted command and cleans up', async () => {
    const h = harness({ onSample: (n, hh) => n === 2 && hh.exit(0) });
    const r = await runGoverned(base(h));
    expect(r).toMatchObject({
      kind: 'exited',
      exitCode: 0,
      signal: null,
      spawnError: null,
      pauses: 0,
    });
    expect(h.spawned[0]?.env).toMatchObject({ PATH: '/bin', CLEO_RUN_CLASS: 'test-run' });
    expect(h.spawned[0]?.env).not.toHaveProperty('CLEO_GOVERNOR_GRANT');
    expect(h.released).toBe(1);
    expect(h.signals).toEqual([]);
    expect(readdirSync(join(dir, 'jobs'))).toEqual([]);
  });

  it('tracks the child group and records the child right after the spawn, and reaps orphans while queued (T13046, T14066)', async () => {
    _resetToolGroupsForTest();
    const h = harness({ onSample: (n, hh) => n === 2 && hh.exit(0) });
    const jobs = join(dir, 'jobs');
    const recorded: Array<{ pid: number; startedAt: string | null }> = [];
    const admitInner = h.deps.admit;
    if (admitInner === undefined) throw new Error('harness has no admit');
    h.deps.admit = async (req, o) => {
      // A runner SIGKILLed while this one queued: its orphaned child group is
      // stopped on the waiter's next pass, not only when a run starts.
      writeRunJob(
        {
          ...olderJob(),
          id: 'dead-runner',
          pid: 4_000_001,
          runnerStart: 'gone',
          childPid: 4_000_002,
          childStart: 'c',
          leadsGroup: true,
        },
        jobs,
      );
      o.onPass?.();
      const out = await admitInner(req, o);
      return out.admitted
        ? { ...out, grant: { ...out.grant, recordChild: (c) => recorded.push(c) } }
        : out;
    };
    // A worker of that run, from before its last heartbeat, until it is signalled:
    // without one the group is not provably that run's (T16534).
    h.deps.processTable = () =>
      h.signals.length === 0
        ? [{ pid: 4_000_003, ppid: 1, pgid: 4_000_002, start: 'Thu Jan 1 00:10:00 1970' }]
        : [];
    const groupsAtStart: number[][] = [];
    h.deps.start = (pid) => {
      if (pid === 500) groupsAtStart.push(activeToolGroups());
      return `start-${pid}`;
    };
    await runGoverned(base(h));
    expect(h.signals).toEqual([
      [4_000_002, 'SIGCONT'],
      [4_000_002, 'SIGTERM'],
    ]);
    // The group was tracked before the first thing done after the spawn.
    expect(groupsAtStart[0]).toEqual([500]);
    expect(recorded).toEqual([{ pid: 500, startedAt: 'start-500' }]);
    expect(activeToolGroups()).toEqual([]);
  });

  it('T13237: a full-build asks the ledger for the exclusive slot; other classes do not', async () => {
    const h = harness({ onSample: (n, hh) => n === 2 && hh.exit(0) });
    await runGoverned(base(h, { cls: 'full-build', argv: ['pnpm', 'run', 'build'] }));
    expect(h.requests[0]?.exclusive).toBe(true);
    const t = harness({ onSample: (n, hh) => n === 2 && hh.exit(0) });
    await runGoverned(base(t));
    expect(t.requests[0]?.exclusive).toBeUndefined();
  });

  it('asks the ledger for the planned footprint and scope when given, else the class default (T13132)', async () => {
    const h = harness({ onSample: (n, hh) => n === 2 && hh.exit(0) });
    await runGoverned(base(h, { footprintBytes: 6 * 1024 ** 3, scope: 'narrowed' }));
    expect(h.requests[0]).toMatchObject({
      label: 'run:test-run',
      footprintBytes: 6 * 1024 ** 3,
      scope: 'narrowed',
    });
    const d = harness({ onSample: (n, hh) => n === 2 && hh.exit(0) });
    await runGoverned(base(d));
    expect(d.requests[0]?.footprintBytes).toBe(footprintForClass('test-run'));
    expect(d.requests[0]).not.toHaveProperty('scope');
  });

  it('a nested or forged grant marker buys nothing: every run is admitted on its own', async () => {
    const h = harness({ admissions: ['deny'] });
    const r = await runGoverned(base(h, { env: { CLEO_GOVERNOR_GRANT: 'test-run' } }));
    expect(h.acquires).toBe(1);
    expect(r.kind).toBe('deferred');
    expect(h.spawned).toEqual([]);
  });

  it('defers without --wait: nothing spawned, holders listed', async () => {
    const h = harness({ admissions: ['deny'] });
    writeRunJob(olderJob(), join(dir, 'jobs'));
    const r = await runGoverned(base(h));
    expect(r.kind).toBe('deferred');
    if (r.kind !== 'deferred') return;
    expect(h.spawned).toEqual([]);
    expect(r.details.running.map((e) => e.command)).toEqual(['older']);
    expect(r.details.queuePosition).toBeNull();
    expect(r.alternatives.at(-1)?.command).toContain('--wait');
  });

  it('--wait times out with the queue position', async () => {
    const h = harness({ admissions: ['deny'] });
    const r = await runGoverned(base(h, { wait: true, queuePollMs: 1000, timeoutMs: 5000 }));
    expect(r.kind).toBe('deferred');
    if (r.kind !== 'deferred') return;
    expect(r.reason).toMatch(/timed out after \d+s waiting for the machine budget \(position 1\)/);
    expect(r.details.queuePosition).toBe(1);
    expect(h.spawned).toEqual([]);
  });

  it('pauses a younger job at backoff, resumes when it eases, and SIGCONTs on exit', async () => {
    writeRunJob(olderJob(), join(dir, 'jobs'));
    // sample 1 = admission; 2 = backoff → pause; 3 = backoff (stay); 4 = ok → resume; 5 → exit
    const h = harness({
      levels: ['ok', 'backoff', 'backoff', 'ok', 'ok'],
      onSample: (n, hh) => n === 5 && hh.exit(0),
    });
    const r = await runGoverned(base(h, BUILD));
    expect(h.signals).toEqual([
      [500, 'SIGSTOP'],
      [500, 'SIGCONT'],
      [500, 'SIGCONT'], // exit path: workers must never stay stopped
    ]);
    expect(r).toMatchObject({ kind: 'exited', pauses: 1, pausedMs: 10_000 });
  });

  it('the oldest job is never paused', async () => {
    const h = harness({
      levels: ['ok', 'backoff', 'backoff'],
      onSample: (n, hh) => n === 3 && hh.exit(0),
    });
    await runGoverned(base(h));
    expect(h.signals).toEqual([]);
  });

  it('sends no signal when the child exits while a sample is in flight', async () => {
    writeRunJob(olderJob(), join(dir, 'jobs'));
    const h = harness({
      levels: ['ok', 'backoff'],
      onSample: (n, hh) => n === 2 && hh.exit(0), // exit lands before the sample resolves
    });
    await runGoverned(base(h));
    expect(h.signals.filter(([, s]) => s === 'SIGSTOP')).toEqual([]);
  });

  it('a job paused when the child dies still gets its group resumed', async () => {
    writeRunJob(olderJob(), join(dir, 'jobs'));
    const h = harness({
      levels: ['ok', 'backoff'],
      onSleep: (n, hh) => n === 2 && hh.exit(null, 'SIGKILL'),
    });
    const r = await runGoverned(base(h, BUILD));
    expect(h.signals).toEqual([
      [500, 'SIGSTOP'],
      [500, 'SIGCONT'],
    ]);
    expect(r).toMatchObject({ kind: 'exited', signal: 'SIGKILL', pauses: 1 });
  });

  /**
   * T14075 (axiom-qa): a Postgres integration test was SIGSTOPped 9 min and
   * its 60 s verifier timed out. --no-pause runs are never paused; pressure
   * keeps them queued before admission instead.
   */
  it('--no-pause: the ledger is told it is never paused, and it is never SIGSTOPped at backoff', async () => {
    writeRunJob(olderJob(), join(dir, 'jobs'));
    const h = harness({
      levels: ['backoff', 'backoff', 'backoff'],
      onSample: (n, hh) => n === 3 && hh.exit(0),
    });
    const r = await runGoverned(base(h, { noPause: true, wait: true }));
    expect(h.requests).toEqual([
      expect.objectContaining({ label: 'run:test-run', neverPause: true }),
    ]);
    expect(h.signals.filter(([, s]) => s === 'SIGSTOP')).toEqual([]);
    expect(r).toMatchObject({ kind: 'exited', pauses: 0 });
  });

  it('--no-pause outside the ledger (db-heavy) without --wait is deferred at backoff, with nothing started', async () => {
    const h = harness({ levels: ['backoff'] });
    const r = await runGoverned(
      base(h, { cls: 'db-heavy', argv: ['node', 'migrate.js'], noPause: true }),
    );
    expect(r.kind).toBe('deferred');
    expect(r.kind === 'deferred' && r.reason).toMatch(
      /never paused \(--no-pause\) starts only below backoff/,
    );
    expect(h.acquires).toBe(0);
    expect(h.spawned).toEqual([]);
  });

  /**
   * T14098: macOS main CI on d603f57f4 sat at backoff from load outside CLEO,
   * and a never-paused test run deferred while CLEO held nothing. The real
   * ledger, CPU-saturated (backoff while the memory gate admits), decides.
   */
  describe('a non-pausable run at backoff, on the real ledger (T14098)', () => {
    const GIB = 1024 ** 3;
    const cpuBackoff = (): ResourceSample => ({
      ...sampleOf('ok'),
      cpuPressure: { some: { avg10: 60, avg60: 60, avg300: 60, totalUs: 0 }, full: null },
    });
    const ledgerOpts = (ledgerDir: string) => ({
      dir: ledgerDir,
      capacityBytes: 10 * GIB,
      sample: async () => cpuBackoff(),
      env: {},
      topMemory: () => [],
      now: Date.now,
    });
    const onLedger = (h: Harness, ledgerDir: string): void => {
      h.deps = {
        ...h.deps,
        admit: (req: AdmissionRequest, o: AdmitOptions) => {
          h.requests.push(req);
          return admit(req, { ...o, ...ledgerOpts(ledgerDir) });
        },
      };
    };

    it('CLEO idle: admitted by the idle rule, and the notice names it', async () => {
      const ledgerDir = join(dir, 'admission');
      const notices: Array<[string, string]> = [];
      const h = harness({
        levels: ['backoff', 'backoff'],
        onSample: (n, hh) => n === 2 && hh.exit(0),
      });
      onLedger(h, ledgerDir);
      const r = await runGoverned(
        base(h, {
          footprintBytes: 2 * GIB, // fits the 8 GiB reclaimable; the class default may not
          notice: (m: string, l: string) => notices.push([l, m]),
        }),
      );
      expect(r).toMatchObject({ kind: 'exited', pauses: 0 });
      expect(h.requests).toEqual([expect.objectContaining({ neverPause: true })]);
      expect(notices).toContainEqual([
        'warn',
        expect.stringMatching(/^admitted by the idle rule: no CLEO run was admitted/),
      ]);
    });

    it('a CLEO run admitted: held, deferred with the rule named, nothing started', async () => {
      const ledgerDir = join(dir, 'admission');
      const holder = await admit(
        { label: 'run:scoped-build', footprintBytes: 2 * GIB },
        { ...ledgerOpts(ledgerDir), wait: false },
      );
      expect(holder.admitted).toBe(true);
      try {
        const h = harness({ levels: ['backoff'] });
        onLedger(h, ledgerDir);
        const r = await runGoverned(base(h, { footprintBytes: 2 * GIB }));
        expect(r.kind).toBe('deferred');
        expect(r.kind === 'deferred' && r.reason).toMatch(
          /machine at backoff; this run is never paused, so it starts only when no CLEO run is admitted/,
        );
        expect(h.spawned).toEqual([]);
      } finally {
        if (holder.admitted) await holder.grant.release();
      }
    });
  });

  it('T14093: a hooked git push is never paused like --no-pause, and says why', async () => {
    writeRunJob(olderJob(), join(dir, 'jobs'));
    const notices: Array<[string, string]> = [];
    const h = harness({
      levels: ['backoff', 'backoff', 'ok', 'backoff', 'backoff'],
      onSample: (n, hh) => n === 5 && hh.exit(0),
    });
    h.deps = { ...h.deps, hookInstalled: (hook) => hook === 'pre-push' };
    const r = await runGoverned(
      base(h, {
        cls: 'scoped-build',
        argv: ['git', 'push'],
        wait: true,
        notice: (m: string, l: string) => notices.push([l, m]),
      }),
    );
    expect(h.signals.filter(([, s]) => s === 'SIGSTOP')).toEqual([]);
    expect(r).toMatchObject({
      kind: 'exited',
      pauses: 0,
      notPausable: expect.stringMatching(/^it runs the pre-push hook, which may run tests/),
    });
    expect(h.requests).toEqual([expect.objectContaining({ neverPause: true })]);
    expect(notices).toContainEqual([
      'info',
      expect.stringMatching(/^never paused: it runs the pre-push hook/),
    ]);
  });

  it('T14093: vitest and pnpm test are never paused; a hook-free push and a build still pause', async () => {
    const paused = async (over: Record<string, unknown>): Promise<boolean> => {
      rmSync(join(dir, 'jobs'), { recursive: true, force: true });
      writeRunJob(olderJob(), join(dir, 'jobs'));
      const h = harness({
        levels: ['ok', 'backoff', 'backoff'],
        onSample: (n, hh) => n === 3 && hh.exit(0),
      });
      h.deps = { ...h.deps, hookInstalled: () => false };
      await runGoverned(base(h, over));
      return h.signals.some(([, s]) => s === 'SIGSTOP');
    };
    expect(await paused({ cls: 'test-run', argv: ['npx', 'vitest', 'run', 'a.test.ts'] })).toBe(
      false,
    );
    expect(await paused({ cls: 'scoped-build', argv: ['pnpm', 'test'] })).toBe(false);
    expect(await paused({ cls: 'scoped-build', argv: ['git', 'push'] })).toBe(true);
    expect(await paused(BUILD)).toBe(true);
  });

  it('the default is unchanged: the same younger run at backoff is paused (T14075)', async () => {
    writeRunJob(olderJob(), join(dir, 'jobs'));
    const h = harness({
      levels: ['ok', 'backoff', 'backoff'],
      onSample: (n, hh) => n === 3 && hh.exit(0),
    });
    await runGoverned(base(h, { ...BUILD, wait: true }));
    expect(h.signals).toContainEqual([500, 'SIGSTOP']);
  });

  it('never pauses an install, even when younger at backoff', async () => {
    writeRunJob(olderJob(), join(dir, 'jobs'));
    const h = harness({
      levels: ['ok', 'backoff', 'backoff'],
      onSample: (n, hh) => n === 3 && hh.exit(0),
    });
    await runGoverned(base(h, { argv: ['pnpm', 'install'], cls: 'scoped-build' }));
    expect(h.signals).toEqual([]);
  });

  it('forwards runner signals to the group, resuming it first', async () => {
    const h = harness({
      onSample: (n, hh) => {
        if (n === 2) {
          hh.forward('SIGTERM');
          hh.exit(null, 'SIGTERM');
        }
      },
    });
    const r = await runGoverned(base(h));
    expect(h.signals).toEqual([
      [500, 'SIGCONT'],
      [500, 'SIGTERM'],
    ]);
    expect(r).toMatchObject({ kind: 'exited', signal: 'SIGTERM' });
  });

  it('records the signal the runner received and names the forward (T13680)', async () => {
    const notices: Array<[string, string]> = [];
    const h = harness({
      onSample: (n, hh) => {
        if (n === 2) {
          hh.forward('SIGTERM');
          hh.exit(null, 'SIGTERM');
        }
      },
    });
    const r = await runGoverned(
      base(h, {
        deps: { ...h.deps, ppid: 4242 },
        notice: (m: string, l: string) => notices.push([l, m]),
      }),
    );
    expect(r).toMatchObject({
      kind: 'exited',
      signal: 'SIGTERM',
      runnerSignal: { signal: 'SIGTERM', ppid: 4242, atMs: expect.any(Number) },
    });
    expect(notices).toContainEqual([
      'warn',
      'runner received SIGTERM (its parent pid 4242); forwarding it to pid 500',
    ]);
  });

  it('a child killed directly, with the runner never signalled, has no runnerSignal (T13680)', async () => {
    const h = harness({ onSample: (n, hh) => n === 2 && hh.exit(null, 'SIGKILL') });
    const r = await runGoverned(base(h));
    expect(r).toMatchObject({ kind: 'exited', signal: 'SIGKILL', runnerSignal: null });
  });

  it('a signal while waiting in the queue leaves it and reports interrupted, starting nothing (T13681)', async () => {
    const notices: Array<[string, string]> = [];
    const h = harness({
      admissions: ['deny'],
      onSleep: (n, hh) => n === 3 && hh.forward('SIGTERM'),
    });
    const r = await runGoverned(
      base(h, {
        wait: true,
        queuePollMs: 1000,
        timeoutMs: 600_000,
        notice: (m: string, l: string) => notices.push([l, m]),
      }),
    );
    expect(r).toMatchObject({ kind: 'interrupted', signal: 'SIGTERM', class: 'test-run' });
    expect(h.spawned).toEqual([]);
    expect(notices).toContainEqual([
      'warn',
      'SIGTERM while waiting in the queue: left the queue, nothing started',
    ]);
  });

  it("a nested run inside a live job's group rides its admission: not detached, never paused", async () => {
    writeRunJob(
      { ...olderJob(), id: 'outer', childPid: 777, childStart: 'start-777' },
      join(dir, 'jobs'),
    );
    const h = harness({
      groupOf: () => 777,
      ledgerNested: true,
      levels: ['ok', 'backoff', 'backoff'],
      onSample: (n, hh) => n === 3 && hh.exit(0),
    });
    const r = await runGoverned(base(h));
    expect(r).toMatchObject({ kind: 'exited', exitCode: 0, slot: -1, pauses: 0 });
    expect(h.spawned[0]?.detached).toBe(false);
    // The child carries the enclosing admission, so its own cleo commands ride it too.
    expect(h.spawned[0]?.env).toMatchObject({ CLEO_ADMISSION: 'outer.tok' });
    expect(h.released).toBe(1);
    expect(h.signals).toEqual([]);
  });

  it('a nested run forwards runner signals to the child process, not its group (L-A)', async () => {
    writeRunJob(
      { ...olderJob(), id: 'outer', childPid: 777, childStart: 'start-777' },
      join(dir, 'jobs'),
    );
    const h = harness({
      groupOf: () => 777,
      onSample: (n, hh) => {
        if (n === 2) {
          hh.forward('SIGTERM');
          hh.exit(null, 'SIGTERM');
        }
      },
    });
    await runGoverned(base(h));
    expect(h.signals).toEqual([
      [500, 'pid:SIGCONT'],
      [500, 'pid:SIGTERM'],
    ]);
  });

  it('a nested run under a parent of ANOTHER class rides it too: one budget, no inversion (T13133)', async () => {
    writeRunJob(
      { ...olderJob(), id: 'outer', class: 'full-build', childPid: 777, childStart: 'start-777' },
      join(dir, 'jobs'),
    );
    const h = harness({
      groupOf: () => 777,
      ledgerNested: true,
      onSample: (n, hh) => n === 2 && hh.exit(0),
    });
    const r = await runGoverned(base(h));
    expect(h.acquires).toBe(1);
    expect(r).toMatchObject({ kind: 'exited', slot: -1 });
  });

  it('a nested run of ANOTHER class rides the admission and stays in the enclosing group (N1)', async () => {
    writeRunJob(
      { ...olderJob(), id: 'outer', class: 'full-build', childPid: 777, childStart: 'start-777' },
      join(dir, 'jobs'),
    );
    let record: RunJob | undefined;
    const h = harness({
      groupOf: () => 777,
      ledgerNested: true,
      levels: ['ok', 'backoff', 'backoff'],
      onSample: (n, hh) => {
        if (n === 2) {
          const own = readdirSync(join(dir, 'jobs')).find((f) => f !== 'outer.json');
          record = JSON.parse(readFileSync(join(dir, 'jobs', own as string), 'utf8')) as RunJob;
          hh.forward('SIGTERM');
        }
        if (n === 3) hh.exit(null, 'SIGTERM');
      },
    });
    const r = await runGoverned(base(h));
    expect(h.acquires).toBe(1);
    expect(r).toMatchObject({ kind: 'exited', slot: -1, pauses: 0 });
    expect(h.spawned[0]?.detached).toBe(false);
    expect(record).toMatchObject({ parentJob: 'outer', holdsSlot: false, pausable: false });
    // Never SIGSTOPped on its own (backoff, younger), and forwarded by pid.
    expect(h.signals).toEqual([
      [500, 'pid:SIGCONT'],
      [500, 'pid:SIGTERM'],
    ]);
  });

  it('a job whose group holds a slot-owning nested run is never paused (N1)', async () => {
    writeRunJob(olderJob(), join(dir, 'jobs'));
    const h = harness({
      levels: ['ok', 'backoff', 'backoff', 'backoff'],
      onSample: (n, hh) => {
        if (n === 2) {
          const own = readdirSync(join(dir, 'jobs')).find((f) => f !== 'older.json') as string;
          writeRunJob(
            {
              ...olderJob(),
              id: 'inner',
              class: 'test-run',
              startedAtMs: hh.clock.t,
              heartbeatAtMs: hh.clock.t,
              parentJob: own.replace(/\.json$/, ''),
              holdsSlot: true,
            },
            join(dir, 'jobs'),
          );
        }
        if (n === 4) hh.exit(0);
      },
    });
    const r = await runGoverned(base(h));
    expect(r).toMatchObject({ kind: 'exited', exitCode: 0, pauses: 0 });
    expect(h.signals).toEqual([]);
  });

  it('a non-nested run is spawned detached as its own group', async () => {
    const h = harness({ onSample: (n, hh) => n === 2 && hh.exit(0) });
    await runGoverned(base(h));
    expect(h.spawned[0]?.detached).toBe(true);
  });

  it('a spawn failure releases the grant and leaves no record', async () => {
    const h = harness({ spawnThrows: true });
    const r = await runGoverned(base(h));
    expect(r).toMatchObject({ kind: 'exited', exitCode: null, spawnError: 'ENOENT: no such file' });
    expect(h.released).toBe(1);
    expect(readdirSync(join(dir, 'jobs'))).toEqual([]);
  });

  it('a spawn failure on bounded --class light releases the grant without ceilingExceeded', async () => {
    const h = harness({ spawnThrows: true });
    const r = await runGoverned(base(h, { cls: 'light', argv: ['stylua', '--check', '.'] }));
    expect(r).toMatchObject({ kind: 'exited', exitCode: null, spawnError: 'ENOENT: no such file' });
    if (r.kind === 'exited') expect(r.ceilingExceeded).toBeUndefined();
    expect(h.released).toBe(1);
    expect(readdirSync(join(dir, 'jobs'))).toEqual([]);
  });
});

describe('inside a test runner nothing starts without an injected spawn (T13236)', () => {
  it('refuses with E_RUN_SPAWN_IN_TEST_RUNNER before admission when deps.spawn is not injected', async () => {
    // This file runs under vitest, so a VITEST marker is set.
    const sample = vi.fn();
    const err = await runGoverned({
      argv: ['pnpm', 'exec', 'vitest', 'run'],
      cls: 'test-run',
      cwd: tmpdir(),
      env: {},
      sessionId: null,
      deps: { sample },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GovernedRunInTestRunnerError);
    expect((err as GovernedRunInTestRunnerError).codeName).toBe('E_RUN_SPAWN_IN_TEST_RUNNER');
    expect((err as GovernedRunInTestRunnerError).message).toMatch(/VITEST/);
    expect(sample).not.toHaveBeenCalled();
  });
});

describe('fail open when the governor cannot write its state (#1781 review, HIGH)', () => {
  const ioError = (code: string) =>
    Object.assign(new Error(`${code}: mkdir '/sandbox/cleo/locks/resource-test-run'`), {
      code,
      path: '/sandbox/cleo/locks/resource-test-run',
    });

  it.each([
    'EACCES',
    'EPERM',
    'EROFS',
    'ENOSPC',
    'ENOTDIR',
  ])('%s on the slot acquire: the command runs ungoverned, its exit code passes through', async (code) => {
    writeRunJob(olderJob(), join(dir, 'jobs'));
    const notices: string[] = [];
    const h = harness({
      acquireThrows: ioError(code),
      levels: ['ok', 'backoff', 'backoff'],
      onSample: (n, hh) => n === 3 && hh.exit(3),
    });
    const r = await runGoverned(base(h, { notice: (m: string) => notices.push(m) }));
    expect(r).toMatchObject({
      kind: 'exited',
      exitCode: 3,
      slot: -1,
      pauses: 0, // ungoverned: never paused, even younger at backoff
      ungoverned: { code, path: '/sandbox/cleo/locks/resource-test-run' },
    });
    expect(h.spawned).toHaveLength(1);
    expect(h.signals).toEqual([]);
    expect(notices.some((m) => m.includes(code) && m.includes('running ungoverned'))).toBe(true);
  });

  it('with --wait as well', async () => {
    const h = harness({
      acquireThrows: ioError('EACCES'),
      onSample: (n, hh) => n === 2 && hh.exit(0),
    });
    const r = await runGoverned(base(h, { wait: true, queuePollMs: 1000, timeoutMs: 60_000 }));
    expect(r).toMatchObject({ kind: 'exited', exitCode: 0, ungoverned: { code: 'EACCES' } });
  });

  it('an unwritable job registry never blocks the run (writes are best effort)', async () => {
    const file = join(dir, 'not-a-dir');
    writeFileSync(file, 'x');
    const h = harness({
      jobsDir: join(file, 'jobs'), // mkdir fails with ENOTDIR
      onSample: (n, hh) => n === 2 && hh.exit(0),
    });
    const r = await runGoverned(base(h));
    expect(r).toMatchObject({ kind: 'exited', exitCode: 0, slot: 0, ungoverned: null });
  });

  describe('with the REAL governor (R8-1)', () => {
    // Root ignores directory permissions: the read-only case cannot be staged.
    const asRoot = process.getuid?.() === 0;
    const slotDir = governorSlotDir('db-heavy');
    afterEach(() => {
      if (existsSync(slotDir)) chmodSync(slotDir, 0o755);
      _resetGovernorStateForTest();
    });

    it.skipIf(asRoot)(
      'a home whose slot dir exists but is read-only runs ungoverned, exit code kept',
      async () => {
        _resetGovernorStateForTest();
        const gov = new ResourceGovernor();
        // An earlier unsandboxed run created the slot dir; now writes are denied.
        const first = await gov.tryAcquire('db-heavy', { sample: sampleOf('ok') });
        expect(first.deferred).toBe(false);
        if (!first.deferred) await first.release();
        chmodSync(slotDir, 0o555);

        const notices: string[] = [];
        const h = harness({ onSample: (n, hh) => n === 2 && hh.exit(4) });
        const r = await runGoverned(
          base(h, {
            argv: ['pnpm', 'run', 'db:migrate'],
            cls: 'db-heavy',
            notice: (m: string) => notices.push(m),
            deps: {
              ...h.deps,
              tryAcquire: (cls: ResourceClass, sample: ResourceSample) =>
                gov.tryAcquire(cls, { sample }),
            },
          }),
        );
        expect(r).toMatchObject({ kind: 'exited', exitCode: 4, slot: -1 });
        if (r.kind === 'exited') expect(r.ungoverned?.code).toMatch(/^(EACCES|EPERM)$/);
        expect(h.spawned).toHaveLength(1);
        expect(notices.some((m) => m.includes('running ungoverned'))).toBe(true);
      },
    );
  });

  it('any other acquire error is a bug: it propagates and nothing runs', async () => {
    const h = harness({ acquireThrows: new TypeError('cannot read properties of undefined') });
    await expect(runGoverned(base(h))).rejects.toThrow(TypeError);
    expect(h.spawned).toEqual([]);
  });

  it('a deferral is unchanged: E_RESOURCE_DEFERRED, nothing spawned', async () => {
    const h = harness({ admissions: ['deny'] });
    const r = await runGoverned(base(h));
    expect(r.kind).toBe('deferred');
    expect(h.spawned).toEqual([]);
  });
});

describe('--passthrough and a terminal in the foreground (#1777 R7)', () => {
  it('passthrough hands the child the stdio; without a terminal it stays detached and pausable', async () => {
    writeRunJob(olderJob(), join(dir, 'jobs'));
    const h = harness({
      levels: ['ok', 'backoff', 'backoff'],
      onSample: (n, hh) => n === 3 && hh.exit(0),
    });
    await runGoverned(base(h, { ...BUILD, passthrough: true }));
    expect(h.spawned[0]).toMatchObject({ passthrough: true, detached: true });
    expect(h.signals).toEqual([
      [500, 'SIGSTOP'],
      [500, 'SIGCONT'],
    ]);
  });

  it("without passthrough the child's stdout goes to stderr", async () => {
    const h = harness({ onSample: (n, hh) => n === 2 && hh.exit(0) });
    await runGoverned(base(h));
    expect(h.spawned[0]).toMatchObject({ passthrough: false, detached: true });
  });

  it('foreground: not detached, never paused, signals forwarded by pid, recorded as leading no group', async () => {
    writeRunJob(olderJob(), join(dir, 'jobs'));
    let record: RunJob | undefined;
    const h = harness({
      levels: ['ok', 'backoff', 'backoff'],
      onSample: (n, hh) => {
        if (n === 2) {
          const own = readdirSync(join(dir, 'jobs')).find((f) => f !== 'older.json');
          record = JSON.parse(readFileSync(join(dir, 'jobs', own as string), 'utf8')) as RunJob;
          // Ctrl-C already reached the whole foreground group: not forwarded.
          hh.forward('SIGINT');
          hh.forward('SIGTERM');
        }
        if (n === 3) hh.exit(null, 'SIGTERM');
      },
    });
    const r = await runGoverned(base(h, { passthrough: true, foreground: true }));
    expect(h.spawned[0]).toMatchObject({ detached: false, passthrough: true });
    expect(record).toMatchObject({ pausable: false, leadsGroup: false, holdsSlot: true });
    // Younger at backoff and still never SIGSTOPped; SIGTERM goes to the pid,
    // SIGINT not at all (no second Ctrl-C for the child).
    expect(h.signals).toEqual([
      [500, 'pid:SIGCONT'],
      [500, 'pid:SIGTERM'],
    ]);
    expect(r).toMatchObject({ kind: 'exited', signal: 'SIGTERM', pauses: 0, slot: 0 });
  });

  it('a detached run records that its child leads its group', async () => {
    let record: RunJob | undefined;
    const h = harness({
      onSample: (n, hh) => {
        if (n === 2) {
          const own = readdirSync(join(dir, 'jobs'))[0] as string;
          record = JSON.parse(readFileSync(join(dir, 'jobs', own), 'utf8')) as RunJob;
          hh.exit(0);
        }
      },
    });
    await runGoverned(base(h, BUILD));
    expect(record).toMatchObject({ leadsGroup: true, pausable: true });
  });

  it('a run under a foreground job (which leads no group) is found by ancestry and rides its slot', async () => {
    writeRunJob(
      { ...olderJob(), id: 'fg', childPid: 777, childStart: 'start-777', leadsGroup: false },
      join(dir, 'jobs'),
    );
    const h = harness({
      groupOf: () => 650, // the terminal's group: says nothing
      ancestorsOf: () => [640, 777, 600],
      ledgerNested: true,
      onSample: (n, hh) => n === 2 && hh.exit(0),
    });
    const r = await runGoverned(base(h));
    expect(r).toMatchObject({ kind: 'exited', exitCode: 0, slot: -1 });
    expect(h.spawned[0]?.detached).toBe(false);
  });
});

describe('memory pressure (T13127)', () => {
  it('--wait says "waiting: memory pressure" with the readings, then starts when it falls', async () => {
    const notices: Array<[string, string]> = [];
    const h = harness({
      admissions: ['pressure', 'pressure', 'pressure', 'grant'],
      // samples 1-4: arrival and three tries; 5: supervision.
      onSample: (n, hh) => n === 5 && hh.exit(0),
    });
    const r = await runGoverned(
      base(h, {
        wait: true,
        queuePollMs: 1000,
        timeoutMs: 600_000,
        notice: (m: string, l: string) => notices.push([l, m]),
      }),
    );
    expect(r.kind).toBe('exited');
    expect(h.spawned).toHaveLength(1);
    // A warning, so --passthrough (which drops info) still shows it; repeated
    // at most once a minute, not on every poll.
    const waiting = notices.filter(([, m]) => m.startsWith('waiting: memory pressure'));
    expect(waiting).toEqual([['warn', expect.stringContaining(PRESSURE_READING.summary)]]);
    expect(waiting[0]?.[1]).toContain(
      'memory pressure 40 (refused above 25, resumes at 15 or below)',
    );
    expect(notices).toContainEqual([
      'warn',
      'memory pressure fell after waiting 3s: admitting the test-run job.',
    ]);
  });

  it('without --wait the refusal is a deferral carrying the readings and a memory remedy', async () => {
    const h = harness({ admissions: ['pressure'] });
    const r = await runGoverned(base(h));
    expect(r.kind).toBe('deferred');
    if (r.kind !== 'deferred') return;
    expect(h.spawned).toEqual([]);
    expect(r.details.memoryPressure).toEqual(PRESSURE_READING);
    expect(r.reason).toMatch(/^memory pressure 40 \(refused above 25, resumes at 15 or below\)/);
    expect(r.fix).toContain('short of memory');
    expect(r.fix).toContain('falls to 15 or below');
  });

  it('--wait under lasting pressure times out with the readings in the details', async () => {
    const h = harness({ admissions: ['pressure'] });
    const r = await runGoverned(base(h, { wait: true, queuePollMs: 1000, timeoutMs: 5000 }));
    expect(r.kind).toBe('deferred');
    if (r.kind !== 'deferred') return;
    expect(r.reason).toMatch(
      /timed out after \d+s waiting for the machine budget \(position 1\): memory pressure 40/,
    );
    expect(r.details.memoryPressure?.score).toBe(40);
    expect(h.spawned).toEqual([]);
  });

  it('a capacity deferral carries no memory readings', async () => {
    const h = harness({ admissions: ['deny'] });
    const r = await runGoverned(base(h));
    if (r.kind !== 'deferred') throw new Error('expected a deferral');
    expect(r.details.memoryPressure).toBeNull();
    expect(r.fix).not.toContain('short of memory');
  });
});

describe('notice levels (#1777 R7: --passthrough prints only warnings)', () => {
  it('a pause and its resume warn', async () => {
    writeRunJob(olderJob(), join(dir, 'jobs'));
    const notices: Array<[string, string]> = [];
    const h = harness({
      levels: ['ok', 'backoff', 'backoff', 'ok', 'ok'],
      onSample: (n, hh) => n === 5 && hh.exit(0),
    });
    await runGoverned(
      base(h, { ...BUILD, notice: (m: string, l: string) => notices.push([l, m]) }),
    );
    expect(notices.map(([l, m]) => [l, m.split(':')[0]])).toEqual([
      ['warn', 'paused'],
      ['warn', 'resumed.'],
    ]);
  });

  it('an ungoverned run warns', async () => {
    const notices: Array<[string, string]> = [];
    const h = harness({
      acquireThrows: Object.assign(new Error('EROFS'), { code: 'EROFS' }),
      onSample: (n, hh) => n === 2 && hh.exit(0),
    });
    await runGoverned(
      base(h, { ...BUILD, notice: (m: string, l: string) => notices.push([l, m]) }),
    );
    expect(notices).toEqual([['warn', expect.stringContaining('running ungoverned')]]);
  });

  it('a queue admission is shown even under --passthrough (warn, T13681); a nested run is progress (info)', async () => {
    const queued: Array<[string, string]> = [];
    const q = harness({
      admissions: ['deny', 'grant'],
      onSample: (n, hh) => n === 3 && hh.exit(0),
    });
    const qr = await runGoverned(
      base(q, {
        ...BUILD,
        wait: true,
        queuePollMs: 1000,
        timeoutMs: 60_000,
        notice: (m: string, l: string) => queued.push([l, m]),
      }),
    );
    expect(queued).toEqual([['warn', expect.stringContaining('admitted after')]]);
    expect(qr).toMatchObject({ kind: 'exited', queued: true });

    // Slow setup before an immediate admission: waitedMs is large, but it never
    // queued, so no admission notice and queued false (the CLI's exit line pairs with it).
    const slow: Array<[string, string]> = [];
    const s0 = harness({
      onSample: (n, hh) => {
        if (n === 1) hh.clock.t += 5_000;
        if (n === 2) hh.exit(0);
      },
    });
    const sr = await runGoverned(
      base(s0, {
        ...BUILD,
        wait: true,
        timeoutMs: 60_000,
        notice: (m: string, l: string) => slow.push([l, m]),
      }),
    );
    expect(sr).toMatchObject({ kind: 'exited', queued: false });
    if (sr.kind === 'exited') expect(sr.waitedMs).toBeGreaterThanOrEqual(5_000);
    expect(slow.filter(([, m]) => m.startsWith('admitted after'))).toEqual([]);

    writeRunJob(
      { ...olderJob(), id: 'outer', childPid: 777, childStart: 'start-777' },
      join(dir, 'jobs'),
    );
    const nested: Array<[string, string]> = [];
    const h = harness({
      groupOf: () => 777,
      ledgerNested: true,
      onSample: (n, hh) => n === 2 && hh.exit(0),
    });
    await runGoverned(base(h, { ...BUILD, notice: (m: string, l: string) => nested.push([l, m]) }));
    expect(nested).toEqual([['info', expect.stringContaining('nested in an admitted run')]]);
  });
});

describe('a SIGKILLed runner whose child still runs keeps its slot (T12963)', () => {
  const CHILD = 4_000_020;
  const GONE_RUNNER = 4_000_021;
  const savedHome = process.env.CLEO_HOME;

  beforeEach(() => {
    process.env.CLEO_HOME = mkdtempSync(join(tmpdir(), 'cleo-run-governed-home-'));
    _resetGovernorStateForTest();
    _resetToolGroupsForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    const home = process.env.CLEO_HOME;
    if (savedHome === undefined) delete process.env.CLEO_HOME;
    else process.env.CLEO_HOME = savedHome;
    if (home !== undefined) rmSync(home, { recursive: true, force: true });
    _resetGovernorStateForTest();
    _resetToolGroupsForTest();
  });

  it("lists the child's group on the slot; a verify's lockSlot does not reap it while the group lives", async () => {
    // process.kill is stubbed: this process and the groups in `live` answer
    // alive, everything else ESRCH. Nothing real is ever signalled.
    const live = new Set<number>();
    vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
      if (signal !== 0) throw new Error(`test sent signal ${String(signal)} to ${pid}`);
      if (pid === process.pid || (pid < 0 && live.has(-pid))) return true;
      const err: NodeJS.ErrnoException = new Error('kill ESRCH');
      err.code = 'ESRCH';
      throw err;
    });
    const gov = new ResourceGovernor();
    const slot = join(governorSlotDir('db-heavy'), 'slot-0.lock');
    let check: Promise<void> | null = null;
    const seen: { groups?: readonly number[]; whileLive?: unknown; onceGone?: string } = {};
    const h = harness({
      childPid: CHILD,
      onSample: (n, hh) => {
        if (n !== 2 || check !== null) return;
        check = (async () => {
          const record = readGovernorHolder(slot);
          seen.groups = record?.toolGroups;
          if (record === null) throw new Error('no holder record while the job runs');
          // What a SIGKILL of the runner leaves: the record names a dead pid.
          writeHolderRecord(slot, { ...record, pid: GONE_RUNNER });
          live.add(CHILD);
          seen.whileLive = await lockSlot(slot, 'db-heavy');
          live.delete(CHILD);
          seen.onceGone = assessGovernorHolder(readGovernorHolder(slot), slot);
          hh.exit(0);
        })();
      },
    });

    const r = await runGoverned(
      base(h, {
        argv: ['pnpm', 'run', 'db:migrate'],
        cls: 'db-heavy',
        deps: {
          ...h.deps,
          tryAcquire: (cls: ResourceClass, sample: ResourceSample) =>
            gov.tryAcquire(cls, { sample }),
        },
      }),
    );
    await check;

    expect(r).toMatchObject({ kind: 'exited', exitCode: 0 });
    expect(h.spawned[0]?.detached).toBe(true);
    expect(seen.groups).toEqual([CHILD]);
    expect(seen.whileLive).toBeNull();
    expect(seen.onceGone).toBe('dead');
  });
});

describe("cleo run's child lifecycle (T14080, T13002, T12994)", () => {
  it('T14080: when its parent dies it stops the child group, escalates to SIGKILL, and releases the charge', async () => {
    let parentAlive = true;
    const h = harness({
      onSample: (n) => {
        if (n === 2) parentAlive = false;
      },
    });
    h.deps = { ...h.deps, currentPpid: () => (parentAlive ? 4242 : 1), ppid: 4242 };
    const signal = h.deps.signal;
    h.deps = {
      ...h.deps,
      signal: (pid, sig) => {
        // The child ignores SIGTERM and dies only on SIGKILL.
        if (sig === 'SIGKILL') setImmediate(() => h.exit(null, 'SIGKILL'));
        return signal?.(pid, sig) ?? true;
      },
    };
    const notices: string[] = [];
    const r = await runGoverned(base(h, { pollMs: 5_000, notice: (m: string) => notices.push(m) }));
    expect(r).toMatchObject({ kind: 'exited', signal: 'SIGKILL' });
    expect(h.signals).toEqual([
      [500, 'SIGCONT'],
      [500, 'SIGTERM'],
      [500, 'SIGKILL'],
    ]);
    expect(notices).toContainEqual(
      expect.stringContaining('its parent process (pid 4242) is gone'),
    );
    // The exit path released the ledger charge and removed the job record.
    expect(h.released).toBe(1);
    expect(readdirSync(join(dir, 'jobs'))).toEqual([]);
  });

  it('T14080: a run started with --detach survives its parent exiting', async () => {
    let parentAlive = true;
    const h = harness({
      onSample: (n, hh) => {
        if (n === 2) parentAlive = false; // the launcher exits on purpose
        if (n === 5) hh.exit(0); // the run finishes on its own, later
      },
    });
    h.deps = { ...h.deps, currentPpid: () => (parentAlive ? 4242 : 1), ppid: 4242 };
    let record: RunJob | null = null;
    const start = h.deps.start;
    h.deps = {
      ...h.deps,
      start: (pid) => {
        // Called first for the runner (before the record exists), then for the child.
        const jobs = join(dir, 'jobs');
        const [file] = existsSync(jobs) ? readdirSync(jobs) : [];
        if (file) record = JSON.parse(readFileSync(join(jobs, file), 'utf8')) as RunJob;
        return start?.(pid) ?? null;
      },
    };
    const r = await runGoverned(base(h, { detach: true }));
    expect(r).toMatchObject({ kind: 'exited', exitCode: 0 });
    expect(h.signals).toEqual([]);
    expect(record).toMatchObject({ detached: true });
  });

  it('T14080: a run whose parent lives is never stopped', async () => {
    const h = harness({ onSample: (n, hh) => n === 3 && hh.exit(0) });
    h.deps = { ...h.deps, currentPpid: () => 4242, ppid: 4242 };
    await runGoverned(base(h));
    expect(h.signals).toEqual([]);
  });

  it('T13002: a group-wide signal the enclosing runner just forwarded reaches the nested child once', async () => {
    const outer: RunJob = { ...olderJob(), id: 'outer', childPid: 777, childStart: 'start-777' };
    writeRunJob(outer, join(dir, 'jobs'));
    const h = harness({
      groupOf: () => 777,
      onSample: (n, hh) => {
        if (n === 2) {
          // The outer runner records the SIGINT it sends to its child's whole group.
          writeRunJob(
            { ...outer, forwardedSignal: { signal: 'SIGINT', atMs: hh.clock.t } },
            join(dir, 'jobs'),
          );
          hh.forward('SIGINT'); // that group delivery: the nested child already has it
          hh.forward('SIGTERM'); // sent to this runner alone: still forwarded
          hh.exit(null, 'SIGTERM');
        }
      },
    });
    await runGoverned(base(h));
    expect(h.signals).toEqual([
      [500, 'pid:SIGCONT'],
      [500, 'pid:SIGTERM'],
    ]);
  });

  it('T13002: a runner that forwards to its child group records it for nested runners', async () => {
    const recorded: unknown[] = [];
    const h = harness({
      onSample: (n, hh) => {
        if (n === 2) {
          hh.forward('SIGTERM');
          hh.exit(null, 'SIGTERM');
        }
      },
    });
    const signal = h.deps.signal;
    h.deps = {
      ...h.deps,
      signal: (pid, sig) => {
        const [file] = readdirSync(join(dir, 'jobs'));
        if (file)
          recorded.push(JSON.parse(readFileSync(join(dir, 'jobs', file), 'utf8')).forwardedSignal);
        return signal?.(pid, sig) ?? true;
      },
    };
    await runGoverned(base(h));
    expect(recorded[0]).toEqual({ signal: 'SIGTERM', atMs: expect.any(Number) });
  });

  it('T12994: a nested db-heavy run whose first ps failed rides its parent on a later poll', async () => {
    writeRunJob(
      { ...olderJob(), id: 'outer', class: 'db-heavy', childPid: 777, childStart: 'start-777' },
      join(dir, 'jobs'),
    );
    let psCalls = 0;
    const h = harness({
      admissions: ['deny'],
      groupOf: () => (++psCalls === 1 ? null : 777),
      ancestorsOf: () => null,
      onSample: (n, hh) => n >= 3 && hh.exit(0),
    });
    const r = await runGoverned(
      base(h, { cls: 'db-heavy', wait: true, timeoutMs: 600_000, queuePollMs: 1000 }),
    );
    expect(r).toMatchObject({ kind: 'exited', exitCode: 0, slot: -1 });
    // It rode the parent: no self-wait, never detached into its own group.
    expect(h.spawned[0]?.detached).toBe(false);
    expect(h.clock.t - 1_000_000).toBeLessThan(600_000);
    expect(h.acquires).toBe(1);
  });

  it('T15243 AC1: cleo run --wait under memory pressure immediately emits queue position (position N of M) and aggregated holders', async () => {
    const notices: string[] = [];
    const h = harness({ onSample: (n, hh) => n >= 2 && hh.exit(0) });
    const reading: MemoryPressureReading = {
      score: 40,
      fullStall: 0,
      refuseAbove: 25,
      resumeAtOrBelow: 15,
      latched: false,
      memAvailableBytes: 4 * 1024 ** 3,
      summary: 'kernel level warning',
      refusalReason: 'memory pressure 40 is above 25',
      topConsumers: {
        sampledAtMs: h.clock.t,
        processes: [
          {
            pid: 83406,
            command: 'RobloxStudio',
            footprintBytes: Math.round(9.4 * 1024 ** 3),
            count: 3,
            pids: [83406, 91990, 87392],
          },
        ],
      },
    };
    h.deps = {
      ...h.deps,
      admit: async (_req, opts) => {
        opts.memoryPressure?.waiting(reading, 0, 1_800_000, { position: 2, total: 5 });
        return {
          admitted: true,
          grant: {
            id: 'g-1',
            token: 't',
            nested: false,
            ungoverned: null,
            waitedMs: 2_000,
            footprintBytes: 6 * 1024 ** 3,
            release: async () => {},
          },
        };
      },
    };
    const r = await runGoverned(
      base(h, {
        cls: 'test-run',
        wait: true,
        notice: (line) => notices.push(line),
      }),
    );
    expect(r).toMatchObject({ kind: 'exited', exitCode: 0 });
    expect(notices[0]).toContain('position 2 of 5');
    expect(notices[0]).toContain('RobloxStudio × 3: 9.4 GiB (pids 83406, 91990, 87392)');
  });

  it.each([
    ['linux', 'missing VmSwap'],
    ['linux', 'vanished child'],
    ['darwin', 'vanished child'],
  ])('enforces the light ceiling on %s despite %s and keeps admission strict', async (platform, gap) => {
    const GIB = 1024 ** 3;
    const host = process.platform;
    const observeRss = vi.fn();
    const h = harness({
      observeRss,
      treeUsage: () => ({ cpuMs: 1, rssBytes: GIB, processes: 1 }),
      onSleep: (n, hh) => n === 2 && hh.exit(0),
    });
    const { treeFootprint: _fake, ...deps } = h.deps;
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const swapless = gap === 'missing VmSwap';
    vi.mocked(execFileSync).mockImplementation((file) =>
      file === 'ps'
        ? `500 1\n501 500\n${swapless ? '' : '502 500\n'}`
        : `node [500]: Footprint: ${GIB} B\nnode [501]: Footprint: ${GIB} B`,
    );
    vi.mocked(readFileSync).mockImplementation((path, options) => {
      if (path === '/proc/502/status') throw new Error('process exited');
      if (path === '/proc/500/status' || path === '/proc/501/status') {
        return `VmRSS: ${GIB / 1024} kB\n${swapless ? '' : 'VmSwap: 0 kB'}`;
      }
      return fs.readFileSync(path, options);
    });
    try {
      Object.defineProperty(process, 'platform', { value: platform });
      const result = await runGoverned(base(h, { cls: 'light', deps }));
      expect(h.signals).toContainEqual([500, 'SIGTERM']);
      expect(result).toMatchObject({
        ceilingExceeded: { observedBytes: 2 * GIB, ceilingBytes: 1.5 * GIB },
      });
      expect(observeRss.mock.calls).toEqual([[GIB, undefined]]);
    } finally {
      Object.defineProperty(process, 'platform', { value: host });
      vi.mocked(readFileSync).mockReset();
      vi.mocked(execFileSync).mockReset();
    }
  });

  it('T15243 AC4: bounded --class light tree phys_footprint watchdog sends SIGTERM then SIGKILL on excess, and ignores null/within-ceiling', async () => {
    const GIB = 1024 ** 3;
    const notices: string[] = [];
    const seenReqs: AdmissionRequest[] = [];
    let tick = 0;
    const h = harness({
      onSample: (n, hh) => {
        // Exit only after SIGKILL arrives.
        if (h.signals.some(([, s]) => s === 'SIGKILL')) hh.exit(null, 'SIGKILL');
        else if (n > 20) hh.exit(0);
      },
    });
    h.deps = {
      ...h.deps,
      admit: async (req) => {
        seenReqs.push(req);
        return {
          admitted: true,
          grant: {
            id: 'light-1',
            token: 't',
            nested: false,
            ungoverned: null,
            waitedMs: 0,
            footprintBytes: req.footprintBytes,
            release: async () => {},
          },
        };
      },
      treeFootprint: (_pid, _platform, purpose) => {
        if (purpose === 'admission') return null;
        tick++;
        if (tick === 1) return null; // unknown: never kills
        if (tick === 2) return Math.round(1.2 * GIB); // under 1.5 GiB ceiling
        return Math.round(1.7 * GIB); // over 1.5 GiB ceiling -> SIGTERM then SIGKILL
      },
    };
    const r = await runGoverned(
      base(h, {
        cls: 'light',
        argv: ['pnpm', 'exec', 'vitest', 'run', 'a.test.ts'],
        pollMs: LIGHT_CEILING_KILL_GRACE_MS,
        notice: (line) => notices.push(line),
      }),
    );
    expect(seenReqs[0]?.boundedLight).toBe(true);
    expect(seenReqs[0]?.neverPause).toBeUndefined();
    expect(h.signals).toEqual([
      [500, 'SIGCONT'],
      [500, 'SIGTERM'],
      [500, 'SIGKILL'],
    ]);
    expect(notices.some((n) => n.includes('memory ceiling exceeded'))).toBe(true);
    expect(r).toMatchObject({
      kind: 'exited',
      signal: 'SIGKILL',
      ceilingExceeded: {
        observedBytes: Math.round(1.7 * GIB),
        ceilingBytes: 1536 * 1024 ** 2,
      },
    });
  });
});

describe('a stopped run leaves no process of its tree (T16534)', () => {
  /** Ignores SIGTERM and says when it is ready to. */
  const STUBBORN = `
    process.on('SIGTERM', () => {});
    require('node:fs').writeFileSync(process.argv[1], String(process.pid));
    setInterval(() => {}, 1000);
  `;
  /** Starts one such process in its own group and one outside it, and exits on SIGTERM. */
  const COMMAND = `
    const { spawn } = require('node:child_process');
    const [stubborn, inside, outside] = process.argv.slice(1);
    process.on('SIGTERM', () => process.exit(0));
    spawn(process.execPath, ['-e', stubborn, inside], { stdio: 'ignore' });
    spawn(process.execPath, ['-e', stubborn, outside], { stdio: 'ignore', detached: true });
    setInterval(() => {}, 1000);
  `;
  let bystander: ChildProcess | undefined;
  let started: number[] = [];
  afterEach(() => {
    bystander?.kill('SIGKILL');
    for (const pid of started) signalPid(pid, 'SIGKILL');
    started = [];
  });

  it.each([
    'its memory ceiling',
    'the death of its parent',
    'a SIGTERM to the runner',
  ])('stopped by %s: what ignores SIGTERM is gone before the slot is freed', async (cause) => {
    const files = [join(dir, 'inside.pid'), join(dir, 'outside.pid')];
    const ready = (): boolean => {
      const texts = files.map((f) => (existsSync(f) ? readFileSync(f, 'utf-8') : ''));
      if (texts.includes('')) return false;
      started = texts.map(Number);
      return true;
    };
    bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    let sent = false;
    const h = harness({
      onSample: (_n, hh) => {
        if (cause !== 'a SIGTERM to the runner' || sent || !ready()) return;
        sent = true;
        hh.forward('SIGTERM');
      },
      treeFootprint: () => (cause === 'its memory ceiling' && ready() ? 2 * 1024 ** 3 : null),
    });
    const killed: number[] = [];
    let aliveAtRelease: number[] | null = null;
    const running = (): number[] =>
      (processTable() ?? []).map((r) => r.pid).filter((pid) => started.includes(pid));
    const t0 = Date.now();
    h.deps = {
      ...h.deps,
      admit: async () => ({
        admitted: true,
        grant: {
          id: 'g1',
          token: 't',
          nested: false,
          ungoverned: null,
          waitedMs: 0,
          footprintBytes: 1,
          release: async () => {
            aliveAtRelease = running();
          },
        },
      }),
      ppid: 4242,
      currentPpid: () => (cause === 'the death of its parent' && ready() ? 1 : 4242),
      spawn: spawnGovernedChild,
      start: processStart,
      signal: signalGroup,
      signalPid: (pid, sig) => {
        if (sig === 'SIGKILL') killed.push(pid);
        return signalPid(pid, sig);
      },
      processTable,
      // Five times as fast as the wall clock: a grace of one second.
      now: () => t0 + (Date.now() - t0) * 5,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms / 5)),
    };
    const r = await runGoverned(
      base(h, {
        cls: 'light',
        argv: [process.execPath, '-e', COMMAND, STUBBORN, ...files],
        env: process.env,
        pollMs: 500,
      }),
    );
    expect(r).toMatchObject({ kind: 'exited', exitCode: 0 });
    expect(started).toHaveLength(2);
    expect(aliveAtRelease).toEqual([]);
    expect(new Set(killed)).toEqual(new Set(started));
    expect(processTable()?.some((p) => p.pid === bystander?.pid)).toBe(true);
    expect(readdirSync(join(dir, 'jobs'))).toEqual([]);
  }, 30_000);

  it('sends no SIGKILL to a pid that another process took over during the grace', async () => {
    const worker: ProcessRow = { pid: 501, ppid: 500, pgid: 501, start: 'worker' };
    let table: ProcessRow[] = [
      { pid: 500, ppid: 1, pgid: 500, start: 'start-500' },
      worker,
      { pid: 900, ppid: 1, pgid: 900, start: 'stranger' },
    ];
    const h = harness({
      onSample: (n, hh) => {
        if (n !== 2) return;
        hh.forward('SIGTERM');
        table = [{ ...worker, ppid: 1 }];
        hh.exit(0);
      },
      onSleep: () => {
        // The worker ended after its SIGTERM; its pid went to someone else.
        if (h.signals.some(([pid]) => pid === 501)) table = [{ ...worker, start: 'someone-else' }];
      },
    });
    h.deps = { ...h.deps, processTable: () => table };
    await runGoverned(base(h));
    expect(h.signals).toEqual([
      [500, 'SIGCONT'],
      [500, 'SIGTERM'],
      [501, 'pid:SIGCONT'],
      [501, 'pid:SIGTERM'],
    ]);
  });

  it('keeps its record for the next reap when it cannot see whether the tree ended', async () => {
    const h = harness({
      onSample: (n, hh) => {
        if (n !== 2) return;
        hh.forward('SIGTERM');
        hh.exit(0);
      },
    });
    h.deps = { ...h.deps, processTable: () => null };
    const notices: string[] = [];
    await runGoverned(base(h, { notice: (m: string) => notices.push(m) }));
    expect(notices).toContainEqual(expect.stringContaining('unknown (ps failed)'));
    expect(h.released).toBe(1);
    expect(readdirSync(join(dir, 'jobs'))).toHaveLength(1);
  });

  it('a run that ends on its own keeps what it started on purpose', async () => {
    const h = harness({ onSample: (n, hh) => n === 2 && hh.exit(0) });
    h.deps = {
      ...h.deps,
      processTable: () => [{ pid: 501, ppid: 1, pgid: 500, start: 'daemon' }],
    };
    await runGoverned(base(h));
    expect(h.signals).toEqual([]);
  });

  it('goes on with the stop that a killed runner left behind', async () => {
    writeRunJob(
      {
        ...olderJob(),
        id: 'killed',
        pid: 2 ** 30, // no such process
        childPid: 777,
        childStart: 'start-777',
        stopping: { atMs: 1_000_000 - STOP_GRACE_MS, processes: [{ pid: 778, start: 'worker' }] },
      },
      join(dir, 'jobs'),
    );
    const h = harness({ onSample: (n, hh) => n === 2 && hh.exit(0) });
    h.deps = {
      ...h.deps,
      processTable: () =>
        h.signals.length === 0 ? [{ pid: 778, ppid: 1, pgid: 778, start: 'worker' }] : [],
    };
    await runGoverned(base(h));
    expect(h.signals).toEqual([[778, 'pid:SIGKILL']]);
    expect(readdirSync(join(dir, 'jobs'))).toEqual([]);
  });
});
