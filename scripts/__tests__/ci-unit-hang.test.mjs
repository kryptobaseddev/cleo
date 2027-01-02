/**
 * Unit-shard hang protection (T14902).
 *
 * Unit shards hung for the full 55-minute job timeout (T14776 shard 6, T14864
 * shard 2, T14880 shard 6) and the timeout then discarded the log, so no test
 * file was ever named. Three things now stop it coming back:
 *
 *   1. ci-flaky-quarantine.mjs run kills a vitest that prints nothing for
 *      FLAKY_HANG_SILENCE_MS and names the test files still running, from the
 *      state file the vitest-hang-reporter writes.
 *   2. The "Run unit tests" step has its own timeout-minutes, below the job's,
 *      so a hung step ends while the job can still upload and log.
 *   3. Every job in ci.yml has timeout-minutes (this file's lint).
 *
 * @task T14902
 */

import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  freeMemoryFraction,
  parseMemoryPressure,
  processTree,
  runnerFreeMemoryFraction,
} from '../ci-flaky-quarantine.mjs';
import HangStateReporter from '../vitest-hang-reporter.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(HERE, '../ci-flaky-quarantine.mjs');
const CI_YML = path.resolve(HERE, '../../.github/workflows/ci.yml');

/** The limits (minutes) in a timeout-minutes value, which may be a GitHub expression. */
const numbers = (/** @type {unknown} */ v) => {
  const text = String(v);
  // In an expression only the values count: the number after '&&' or '||', not 'total <= 4'.
  const picked = [...text.matchAll(/(?:&&|\|\|)\s*(\d+)/g)].map((m) => Number(m[1]));
  return picked.length > 0 ? picked : (text.match(/\d+/g) ?? []).map(Number);
};

describe('the hang reporter', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'hang-reporter-'));
    process.env.VITEST_HANG_STATE = path.join(dir, 'state.json');
  });
  afterEach(() => {
    delete process.env.VITEST_HANG_STATE;
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps exactly the started-but-unfinished files in the state file', () => {
    const r = new HangStateReporter();
    r.onTestModuleStart({ relativeModuleId: 'a.test.ts' });
    r.onTestModuleStart({ relativeModuleId: 'b.test.ts' });
    r.onTestModuleEnd({ relativeModuleId: 'a.test.ts' });
    const state = JSON.parse(readFileSync(process.env.VITEST_HANG_STATE, 'utf8'));
    expect(state.running.map((x) => x.file)).toEqual(['b.test.ts']);
    expect(typeof state.running[0].startedAt).toBe('number');
  });

  it('records the whole worker time of a file, imports and hooks included', () => {
    const out = path.join(dir, 'durations.json');
    process.env.VITEST_FILE_DURATIONS = out;
    vi.useFakeTimers();
    try {
      const mod = { moduleId: '/repo/a.test.ts', relativeModuleId: 'a.test.ts' };
      const r = new HangStateReporter();
      r.onTestModuleQueued(mod);
      vi.advanceTimersByTime(1000);
      r.onTestModuleStart(mod);
      vi.advanceTimersByTime(60_000);
      r.onTestModuleEnd(mod);
      r.onTestRunEnd();
      expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({ '/repo/a.test.ts': 61_000 });
    } finally {
      vi.useRealTimers();
      delete process.env.VITEST_FILE_DURATIONS;
    }
  });

  it('writes nothing, and does not throw, without a state file', () => {
    delete process.env.VITEST_HANG_STATE;
    const r = new HangStateReporter();
    expect(() => r.onTestModuleStart({ relativeModuleId: 'a.test.ts' })).not.toThrow();
  });
});

describe('ci-flaky-quarantine run on a vitest that hangs', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'hang-run-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** A stand-in vitest: reports one file in flight, spawns a grandchild, prints once, then hangs. */
  function hangingVitest() {
    const script = path.join(dir, 'hang.mjs');
    writeFileSync(
      script,
      "import { spawn } from 'node:child_process';\n" +
        "import { writeFileSync } from 'node:fs';\n" +
        'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });\n' +
        'writeFileSync(' +
        JSON.stringify(path.join(dir, 'grandchild.pid')) +
        ', String(child.pid));\n' +
        'writeFileSync(process.env.VITEST_HANG_STATE, JSON.stringify({ running: [{ file: "packages/core/src/hangs.test.ts", startedAt: Date.now() - 5000 }] }));\n' +
        'console.log("one file finished");\n' +
        'setInterval(() => {}, 1000);\n',
    );
    return JSON.stringify([process.execPath, script]);
  }

  it('kills it after the silence limit, names the file that was running, and blocks without a re-run', () => {
    const started = Date.now();
    const r = spawnSync(
      process.execPath,
      [
        SCRIPT,
        'run',
        '--log',
        path.join(dir, 'log'),
        '--report',
        path.join(dir, 'r.json'),
        '--',
        '--shard=1/8',
      ],
      {
        cwd: dir,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          FLAKY_VITEST_COMMAND: hangingVitest(),
          FLAKY_HANG_SILENCE_MS: '1500',
          FLAKY_HANG_POLL_MS: '200',
          FLAKY_QUARANTINE_GH: process.execPath,
          GITHUB_STEP_SUMMARY: '',
          GITHUB_EVENT_NAME: '',
        },
      },
    );
    const out = r.stdout + r.stderr;
    expect(r.status).toBe(1);
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(out).toContain('killed as hung');
    expect(out).toContain('Still running after');
    expect(out).toContain('packages/core/src/hangs.test.ts');
    expect(out).toContain('Unit tests hung');
    expect(out).not.toContain('Re-running');
    // The log carries the same evidence: a killed job's log is what the review reads.
    expect(readFileSync(path.join(dir, 'log'), 'utf8')).toContain(
      'packages/core/src/hangs.test.ts',
    );
    // The grandchild (a vitest worker fork) died with its parent.
    const pid = Number(readFileSync(path.join(dir, 'grandchild.pid'), 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

describe('ci-flaky-quarantine run on a runner that runs out of memory', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'hang-mem-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads MemAvailable over MemTotal, and null where there is no meminfo', () => {
    const f = path.join(dir, 'meminfo');
    writeFileSync(f, 'MemTotal:       1000 kB\nMemFree:  5 kB\nMemAvailable:    250 kB\n');
    expect(freeMemoryFraction(f)).toBe(0.25);
    expect(freeMemoryFraction(path.join(dir, 'missing'))).toBeNull();
  });

  it('kills a vitest that is still printing once the runner is starved, and names why', () => {
    const meminfo = path.join(dir, 'meminfo');
    writeFileSync(meminfo, 'MemTotal:       1000 kB\nMemAvailable:     10 kB\n');
    const script = path.join(dir, 'chatty.mjs');
    writeFileSync(script, 'setInterval(() => console.log("tick"), 100);\n');
    const r = spawnSync(
      process.execPath,
      [
        SCRIPT,
        'run',
        '--log',
        path.join(dir, 'log'),
        '--report',
        path.join(dir, 'r.json'),
        '--',
        '--shard=1/8',
      ],
      {
        cwd: dir,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          FLAKY_VITEST_COMMAND: JSON.stringify([process.execPath, script]),
          FLAKY_MEMINFO_FILE: meminfo,
          FLAKY_MEMORY_POLLS: '2',
          FLAKY_HANG_POLL_MS: '100',
          FLAKY_QUARANTINE_GH: process.execPath,
          GITHUB_STEP_SUMMARY: '',
          GITHUB_EVENT_NAME: '',
        },
      },
    );
    const out = r.stdout + r.stderr;
    expect(r.status).toBe(1);
    expect(out).toContain('the runner is out of memory');
    expect(out).toContain('Unit tests hung');
  });
});

describe('ci.yml timeouts', () => {
  const ci = parseYaml(readFileSync(CI_YML, 'utf8'));
  const jobs = Object.entries(ci.jobs);

  it('every job that runs steps has timeout-minutes', () => {
    const missing = jobs
      .filter(([, j]) => !j.uses && j['timeout-minutes'] === undefined)
      .map(([k]) => k);
    expect(missing).toEqual([]);
  });

  it('the unit-test job bounds the Run unit tests step below the job timeout', () => {
    const job = ci.jobs['unit-tests'];
    const step = job.steps.find((s) => String(s.name).startsWith('Run unit tests'));
    expect(step, 'the Run unit tests step exists').toBeDefined();
    expect(step['timeout-minutes'], 'the step has its own timeout').toBeDefined();
    const jobMax = Math.max(...numbers(job['timeout-minutes']));
    const stepMax = Math.max(...numbers(step['timeout-minutes']));
    expect(stepMax).toBeLessThan(jobMax);
    // The ubuntu legs (the smallest job limit) still have room for the step plus its upload steps.
    expect(Math.min(...numbers(step['timeout-minutes']))).toBeLessThan(
      Math.min(...numbers(job['timeout-minutes'])),
    );
  });

  it('the unit-test job still uploads its reports when the step fails or times out', () => {
    const job = ci.jobs['unit-tests'];
    const upload = job.steps.find((s) => String(s.name).startsWith('Upload flaky-test report'));
    expect(String(upload.if)).toContain('always()');
  });

  it('the wrapper is wired to the hang reporter and its state file', () => {
    const src = readFileSync(SCRIPT, 'utf8');
    expect(src).toContain('vitest-hang-reporter.mjs');
    expect(src).toContain('VITEST_HANG_STATE');
    expect(existsSync(path.resolve(HERE, '../vitest-hang-reporter.mjs'))).toBe(true);
  });
});

describe('#3155 review nits (T14902)', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'hang-nits-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('nit 3: a file that is queued but not started yet (still loading) is named', () => {
    process.env.VITEST_HANG_STATE = path.join(dir, 'state.json');
    try {
      const r = new HangStateReporter();
      r.onTestModuleQueued({ relativeModuleId: 'loads-forever.test.ts' });
      r.onTestModuleQueued({ relativeModuleId: 'done.test.ts' });
      r.onTestModuleStart({ relativeModuleId: 'done.test.ts' });
      r.onTestModuleEnd({ relativeModuleId: 'done.test.ts' });
      const state = JSON.parse(readFileSync(process.env.VITEST_HANG_STATE, 'utf8'));
      expect(state.running.map((x) => [x.file, x.phase])).toEqual([
        ['loads-forever.test.ts', 'loading'],
      ]);
    } finally {
      delete process.env.VITEST_HANG_STATE;
    }
  });

  it('nit 3: real vitest that hangs while a file loads leaves that file in the state as loading', async () => {
    const vitestBin = path.resolve(HERE, '../../node_modules/vitest/vitest.mjs');
    if (!existsSync(vitestBin)) return;
    copyFileSync(
      path.resolve(HERE, '../vitest-hang-reporter.mjs'),
      path.join(dir, 'hang-reporter.mjs'),
    );
    writeFileSync(
      path.join(dir, 'vitest.config.mjs'),
      'export default { test: { include: ["hangs-loading.test.mjs"] } };\n',
    );
    writeFileSync(path.join(dir, 'hangs-loading.test.mjs'), 'await new Promise(() => {});\n');
    const state = path.join(dir, 'state.json');
    const child = spawnSync(
      process.execPath,
      [vitestBin, 'run', '--reporter=./hang-reporter.mjs', '--reporter=dot'],
      {
        cwd: dir,
        encoding: 'utf8',
        timeout: 20_000,
        killSignal: 'SIGKILL',
        env: { ...process.env, VITEST_HANG_STATE: state, CI: '1' },
      },
    );
    // The run is killed by the timeout: it hung while loading.
    expect(child.signal === 'SIGKILL' || child.error).toBeTruthy();
    const recorded = existsSync(state) ? JSON.parse(readFileSync(state, 'utf8')).running : [];
    expect(recorded.map((x) => x.file)).toContain('hangs-loading.test.mjs');
  }, 40_000);

  it('nit 2: the process tree includes a descendant that left the group', () => {
    const ps = ['  100     1', '  200   100', '  300   200', '  400     1', '  500   400'].join(
      '\n',
    );
    expect(processTree(100, ps).sort((a, b) => a - b)).toEqual([100, 200, 300]);
  });

  it('nit 2: a hung vitest started in its own process group is killed too', () => {
    // The stand-in starts a grandchild detached (its own group), as pnpm 12 does with vitest.
    const script = path.join(dir, 'regroup.mjs');
    writeFileSync(
      script,
      "import { spawn } from 'node:child_process';\n" +
        "import { writeFileSync } from 'node:fs';\n" +
        'const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });\n' +
        'writeFileSync(' +
        JSON.stringify(path.join(dir, 'other-group.pid')) +
        ', String(g.pid));\n' +
        'console.log("started");\n' +
        'setInterval(() => {}, 1000);\n',
    );
    const r = spawnSync(
      process.execPath,
      [SCRIPT, 'run', '--log', path.join(dir, 'log'), '--report', path.join(dir, 'r.json'), '--'],
      {
        cwd: dir,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          FLAKY_VITEST_COMMAND: JSON.stringify([process.execPath, script]),
          FLAKY_HANG_SILENCE_MS: '1500',
          FLAKY_HANG_POLL_MS: '200',
          FLAKY_QUARANTINE_GH: process.execPath,
          GITHUB_STEP_SUMMARY: '',
          GITHUB_EVENT_NAME: '',
        },
      },
    );
    expect(r.status).toBe(1);
    const pid = Number(readFileSync(path.join(dir, 'other-group.pid'), 'utf8'));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(pid, 'SIGKILL');
    expect(alive).toBe(false);
  });

  it('nit 4: macOS free memory comes from memory_pressure', () => {
    expect(
      parseMemoryPressure('The system has 1234 pages\nSystem-wide memory free percentage: 37%\n'),
    ).toBe(0.37);
    expect(parseMemoryPressure('nothing here')).toBeNull();
    const fake = path.join(dir, 'pressure.mjs');
    writeFileSync(fake, 'console.log("System-wide memory free percentage: 2%");\n');
    const saved = { ...process.env };
    try {
      process.env.FLAKY_MEMINFO_FILE = path.join(dir, 'no-meminfo');
      process.env.FLAKY_MEMORY_PRESSURE_COMMAND = JSON.stringify([process.execPath, fake]);
      expect(runnerFreeMemoryFraction('darwin')).toBe(0.02);
      expect(runnerFreeMemoryFraction('win32')).toBeNull();
    } finally {
      process.env = saved;
    }
  });

  it('nit 1: the macOS step limit leaves real margin over the longest run (77.5 min) and stays under the job', () => {
    const ci = parseYaml(readFileSync(CI_YML, 'utf8'));
    const job = ci.jobs['unit-tests'];
    const step = job.steps.find((s) => String(s.name).startsWith('Run unit tests'));
    const macStep = Math.max(...numbers(step['timeout-minutes']));
    expect(macStep).toBeGreaterThanOrEqual(85);
    expect(macStep).toBeLessThan(Math.max(...numbers(job['timeout-minutes'])));
  });

  it('nit 5: macos-main.yml runs vitest through the wrapper, with a step timeout below its job', () => {
    const wf = parseYaml(
      readFileSync(path.resolve(HERE, '../../.github/workflows/macos-main.yml'), 'utf8'),
    );
    const job = wf.jobs['unit-tests'];
    const step = job.steps.find((s) => String(s.name).startsWith('Run unit tests'));
    expect(String(step.run)).toContain('scripts/ci-flaky-quarantine.mjs run');
    expect(String(step.run)).not.toMatch(/^\s*pnpm exec vitest/m);
    expect(step['timeout-minutes']).toBeDefined();
    expect(Number(step['timeout-minutes'])).toBeLessThan(Number(job['timeout-minutes']));
  });
});
