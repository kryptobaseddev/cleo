/**
 * Tests for scripts/lint-changesets.mjs — the CI gate that rejects
 * malformed `.changeset/*.md` entries.
 *
 * Coverage:
 *   1. Empty .changeset/ directory → exit 0
 *   2. Single valid entry          → exit 0
 *   3. Single invalid kind drift   → exit 1, kind-drift message surfaces
 *   4. Multiple invalid entries    → exit 1, ALL failures listed (T9936)
 *   5. Mixed valid + invalid       → exit 1, valid count + failure count
 *
 * The T9936 anchor here is #4: the legacy fail-fast behaviour masked
 * `kind: feature` drift across 4 sibling changesets — surfacing only the
 * first to CI. The rewritten lint script collects EVERY failure so the
 * author fixes the whole batch in one round-trip.
 *
 * @task T9936
 * @saga T9862
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..');
const LINT_SCRIPT = join(REPO_ROOT, 'scripts', 'lint-changesets.mjs');

/**
 * Upper bound on one lint run. A healthy run takes under a second.
 *
 * The runner used `spawnSync`, which blocks the worker's event loop, so
 * vitest's `testTimeout` could not interrupt it: a child that never exited held
 * CI's unit shard 2 silent for 42 minutes until the 55-minute job limit
 * (T14687). The child is now spawned asynchronously and stopped at this bound.
 */
const LINT_RUN_TIMEOUT_MS = 30_000;

/** How long a stalled child gets to write its diagnostic report before SIGKILL. */
const REPORT_WAIT_MS = 10_000;

/**
 * Describe where a stalled child is stuck, from the kernel's view (Linux only).
 * This works even when the child's JS thread is blocked in native code and so
 * cannot service the report signal: per-thread state and wait channel, plus
 * every open file descriptor (a lock file, database or pipe shows up here).
 *
 * @param {number} pid - The stalled child's pid.
 * @returns {string} The `/proc` snapshot, or why none was taken.
 */
function procSnapshot(pid) {
  const base = `/proc/${pid}`;
  if (!existsSync(base)) return '(no /proc snapshot on this platform)';
  const read = (path) => {
    try {
      return readFileSync(path, 'utf8').trim();
    } catch (err) {
      return `<${err instanceof Error ? err.message : String(err)}>`;
    }
  };
  const lines = [];
  try {
    for (const tid of readdirSync(`${base}/task`)) {
      const state = /^State:\s*(.*)$/m.exec(read(`${base}/task/${tid}/status`))?.[1] ?? '?';
      lines.push(
        `thread ${tid} ${read(`${base}/task/${tid}/comm`)}: ${state}, ` +
          `wchan=${read(`${base}/task/${tid}/wchan`)}, syscall=${read(`${base}/task/${tid}/syscall`)}`,
      );
    }
    for (const fd of readdirSync(`${base}/fd`)) {
      let target;
      try {
        target = readlinkSync(`${base}/fd/${fd}`);
      } catch (err) {
        target = `<${err instanceof Error ? err.message : String(err)}>`;
      }
      lines.push(`fd ${fd} -> ${target}`);
    }
  } catch (err) {
    lines.push(`<${err instanceof Error ? err.message : String(err)}>`);
  }
  return lines.join('\n');
}

/**
 * Native backtraces of every thread of a stalled child, via gdb when the host
 * has it. Ubuntu's `ptrace_scope=1` lets a process attach to its own
 * descendants, which the lint child is.
 *
 * @param {number} pid - The stalled child's pid.
 * @returns {string} The backtraces, or why none were taken.
 */
function gdbBacktraces(pid) {
  if (process.platform !== 'linux') return '(gdb backtraces are taken on Linux only)';
  const result = spawnSync('gdb', ['-p', String(pid), '-batch', '-ex', 'thread apply all bt 30'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20_000,
    killSignal: 'SIGKILL',
  });
  if (result.error) return `(no gdb backtraces: ${result.error.message})`;
  return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
}

/**
 * Summarise a Node diagnostic report: the JS stack (where the import or the
 * lint stopped), the top native frames and the active libuv handles.
 *
 * @param {string} reportPath - Path of the report the child wrote on SIGUSR2.
 * @returns {string} The summary, or why the report could not be read.
 */
function reportSummary(reportPath) {
  try {
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    const js = report.javascriptStack ?? {};
    const native = (report.nativeStack ?? []).slice(0, 15).map((f) => `  ${f.symbol ?? f.pc}`);
    const handles = (report.libuv ?? [])
      .filter((h) => h.is_active)
      .map((h) => `  ${h.type}${h.filename ? ` ${h.filename}` : ''}`);
    return [
      `JS: ${js.message ?? '?'}`,
      ...(js.stack ?? []).map((frame) => `  ${frame}`),
      'native:',
      ...native,
      'active libuv handles:',
      ...handles,
    ].join('\n');
  } catch (err) {
    return `report unreadable: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/**
 * Spawn the lint script against a synthetic `.changeset/` directory, swapped
 * in through the CLEO_LINT_CHANGESET_DIR env var the script reads at startup
 * (the script resolves the repo root from `import.meta.url`, so it cannot be
 * redirected another way).
 *
 * The child's cwd is the fixture's own temp root, not the shared repo checkout;
 * HOME, CLEO_HOME and the XDG roots are already this file's sandbox
 * (vitest.setup.ts). Past {@link LINT_RUN_TIMEOUT_MS} the child is sent SIGUSR2
 * so it writes a Node diagnostic report (`--report-on-signal`; written only if
 * its event loop still runs), then killed. The thrown error carries the report,
 * a `/proc` snapshot and gdb backtraces, which also cover a JS thread blocked
 * in native code.
 *
 * @param {string} changesetDir - Absolute path to the `.changeset/` dir.
 * @returns {Promise<{status: number | null, stdout: string, stderr: string}>}
 * @throws {Error} When the child cannot be spawned, or does not exit within
 *   {@link LINT_RUN_TIMEOUT_MS}.
 */
async function runLint(changesetDir) {
  const fixtureRoot = dirname(changesetDir);
  const reportDir = join(fixtureRoot, 'report');
  mkdirSync(reportDir, { recursive: true });
  const child = spawn(
    process.execPath,
    [
      // A forced exit can stall after writing the last diagnostic (#3431).
      '--import=data:text/javascript,process.once("beforeExit", () => process.stderr.write("drained\\n"))',
      '--report-on-signal',
      '--report-signal=SIGUSR2',
      `--report-directory=${reportDir}`,
      '--report-filename=stall.json',
      LINT_SCRIPT,
    ],
    {
      cwd: fixtureRoot,
      env: { ...process.env, CLEO_LINT_CHANGESET_DIR: changesetDir },
      // The lint reads no stdin.
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (status, signal) => resolve({ status, signal }));
  });
  const outcome = await Promise.race([exited, sleep(LINT_RUN_TIMEOUT_MS).then(() => null)]);
  if (outcome !== null) return { status: outcome.status, stdout, stderr };

  // Stalled: take the diagnostics while the child is still stuck, then kill it.
  const proc = procSnapshot(child.pid);
  const native = gdbBacktraces(child.pid);
  const reportPath = join(reportDir, 'stall.json');
  child.kill('SIGUSR2');
  for (let waited = 0; waited < REPORT_WAIT_MS && !existsSync(reportPath); waited += 250) {
    await sleep(250);
  }
  await sleep(250); // let the report finish writing
  const report = existsSync(reportPath)
    ? reportSummary(reportPath)
    : `no report within ${REPORT_WAIT_MS} ms of SIGUSR2: the event loop is not running (blocked JS thread; see /proc and gdb above)`;
  child.kill('SIGKILL');
  await exited.catch(() => undefined);
  throw new Error(
    `lint-changesets child (pid ${child.pid}) did not exit within ${LINT_RUN_TIMEOUT_MS} ms (T14687)\n` +
      `/proc:\n${proc}\ngdb:\n${native}\nreport:\n${report}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
  );
}

/**
 * Build a synthetic `.changeset/` directory under a fresh temp root.
 *
 * @param {Record<string, string>} files - Map of filename → file contents.
 * @returns {string} Absolute path to the synthetic `.changeset/` directory.
 */
function buildFixture(files) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'lint-changesets-test-'));
  const dir = join(tempRoot, '.changeset');
  mkdirSync(dir, { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(join(dir, name), contents, 'utf8');
  }
  return dir;
}

/** Build a valid CLEO-native entry body for a given slug + kind. */
function validEntry(slug, kind = 'feat') {
  return [
    '---',
    `id: ${slug}`,
    'tasks: [T9936]',
    `kind: ${kind}`,
    `summary: probe ${slug}`,
    '---',
    '',
  ].join('\n');
}

/** Build an entry whose kind is invalid (the T9936 drift class). */
function invalidKindEntry(slug, kind) {
  return [
    '---',
    `id: ${slug}`,
    'tasks: [T9936]',
    `kind: ${kind}`,
    `summary: probe ${slug}`,
    '---',
    '',
  ].join('\n');
}

let tempDirs = [];

beforeEach(() => {
  tempDirs = [];
});

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dirname(dir), { recursive: true, force: true });
  }
});

/** Track a created fixture for afterEach cleanup. */
function track(dir) {
  tempDirs.push(dir);
  return dir;
}

describe('scripts/lint-changesets.mjs (T9936)', () => {
  it('exits 0 when no changesets are present', async () => {
    const dir = track(buildFixture({}));
    const { status, stdout } = await runLint(dir);
    expect(status).toBe(0);
    expect(stdout).toContain('0 entry/entries validated successfully');
  });

  it('exits 0 for a single valid entry', async () => {
    const dir = track(
      buildFixture({
        't9936-valid.md': validEntry('t9936-valid', 'feat'),
      }),
    );
    const { status, stdout } = await runLint(dir);
    expect(status).toBe(0);
    expect(stdout).toContain('1 entry/entries validated successfully');
  });

  it('exits 1 and surfaces the failing entry for a single kind drift', async () => {
    const dir = track(
      buildFixture({
        't9936-bad.md': invalidKindEntry('t9936-bad', 'feature'),
      }),
    );
    const { status, stderr } = await runLint(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('FAIL');
    expect(stderr).toContain('t9936-bad.md');
    // Surface the canonical kind set so the author can self-correct.
    expect(stderr).toContain('feat|fix|perf|refactor|docs|test|chore|breaking');
  });

  it('exits 1 and lists EVERY failure when multiple entries drift (T9936 regression guard)', async () => {
    // The headline regression case: 4 changesets with `kind: feature`. The
    // legacy fail-fast lint surfaced only the first — masking the other
    // three until release time. The rewritten lint surfaces ALL of them in
    // one CI run.
    const dir = track(
      buildFixture({
        't9936-bad-1.md': invalidKindEntry('t9936-bad-1', 'feature'),
        't9936-bad-2.md': invalidKindEntry('t9936-bad-2', 'feature'),
        't9936-bad-3.md': invalidKindEntry('t9936-bad-3', 'fixes'),
        't9936-bad-4.md': invalidKindEntry('t9936-bad-4', 'improvement'),
      }),
    );
    const { status, stderr } = await runLint(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('4 of 4 entries rejected');
    expect(stderr).toContain('t9936-bad-1.md');
    expect(stderr).toContain('t9936-bad-2.md');
    expect(stderr).toContain('t9936-bad-3.md');
    expect(stderr).toContain('t9936-bad-4.md');
  });

  it('names the double-quote fix for a summary starting with a backtick (T12351)', async () => {
    const entry = (summaryLine) =>
      ['---', 'id: t12351-tick', 'tasks: [T12351]', 'kind: fix', summaryLine, '---', ''].join('\n');
    const bad = track(buildFixture({ 't12351-tick.md': entry('summary: `cleo show` works') }));
    const failed = await runLint(bad);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('Plain value cannot start with reserved character');
    expect(failed.stderr).toContain(
      "hint: 'summary' starts with the YAML-reserved character '`' — wrap the value in double quotes: summary: \"`cleo show` works\"",
    );

    // The suggested line passes: the fix is quoting, not a relaxed parser.
    const good = track(buildFixture({ 't12351-tick.md': entry('summary: "`cleo show` works"') }));
    expect((await runLint(good)).status).toBe(0);
  });

  it('exits 1 and reports valid + invalid counts when mixed', async () => {
    const dir = track(
      buildFixture({
        't9936-good-1.md': validEntry('t9936-good-1', 'feat'),
        't9936-good-2.md': validEntry('t9936-good-2', 'fix'),
        't9936-bad.md': invalidKindEntry('t9936-bad', 'feature'),
      }),
    );
    const { status, stderr } = await runLint(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('1 of 3 entries rejected');
    expect(stderr).toContain('2 valid');
    expect(stderr).toContain('1 invalid');
    // The valid ones should NOT appear in the failure list.
    expect(stderr).not.toContain('✗ t9936-good-1.md');
    expect(stderr).not.toContain('✗ t9936-good-2.md');
  });

  it('exits 1 for an unquoted ": " in the summary, the #1879 / #1907 class (T13281)', async () => {
    const bad = [
      '---',
      'id: t13281-colon',
      'tasks: [T13281]',
      'kind: fix',
      'summary: cleo run: refuses a whole-suite run',
      '---',
      '',
    ].join('\n');
    const dir = track(buildFixture({ 't13281-colon.md': bad }));
    const { status, stderr } = await runLint(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('t13281-colon.md');
    expect(stderr).toContain('summary: cleo run: refuses a whole-suite run');
    expect(stderr).toMatch(/drained\n$/);
  });
});

describe('the changeset lint gates required CI (T13281)', () => {
  it('a job of ci.yml runs lint-changesets and the ci aggregate needs it', () => {
    const ci = readFileSync(join(__dirname, '..', '..', '.github', 'workflows', 'ci.yml'), 'utf8');
    const lines = ci.split('\n');
    const step = lines.findIndex((l) => l.trim() === 'run: node scripts/lint-changesets.mjs');
    expect(step).toBeGreaterThan(-1);
    let jobId;
    for (let i = step; i >= 0 && jobId === undefined; i--) {
      jobId = /^ {2}([a-z0-9-]+):$/.exec(lines[i] ?? '')?.[1];
    }
    expect(jobId).toBe('changeset-lint');
    const aggregate = ci.slice(ci.indexOf('\n  ci:\n'));
    expect(aggregate).toContain(`      - ${jobId}\n`);
  });
});
