#!/usr/bin/env node
/**
 * Release smoke on the owner's Mac (T14104, T14250): the BUILT CLI of one
 * commit, run against a fresh copy of real stores in a sandboxed HOME.
 *
 * Release never waits on GitHub macOS runners (the free plan runs five macOS
 * jobs at once, and the release preflight spent ~75 min queued on them).
 * macOS unit tests run once a night and on demand in macos-main.yml. This command
 * is the release-time check that the built CLI opens, migrates and writes a
 * real store, the failure v2026.10.10 shipped (orphan view + RENAME). Each
 * durability phase runs it before its stable cut (T14250): a non-zero exit
 * blocks the cut.
 *
 *   node scripts/release-mac-smoke.mjs [--sha <commit>] [--skip-build] [--out <dir>]
 *     [--cleo-home <dir>] [--project <dir>]... [--record <taskId>]
 *
 * 1. Refuses unless HEAD is `--sha` (default: HEAD) and the tree is clean, so
 *    the evidence names the exact commit that was built.
 * 2. Builds through `cleo run --wait --class full-build -- pnpm run build`.
 * 3. For each project (`--project`, repeatable; default: the checkout's owning
 *    project), snapshots its store, docs blobs and attachments and the global
 *    store into a sandbox: a READ-ONLY connection, `VACUUM INTO` a staged
 *    file, then a rename, as `cleo backup add` does, but outside both rotating
 *    backup windows. Never through the built CLI: an unreleased build must not
 *    open a real store (the T12687 guard refuses it, and a migration there is
 *    exactly the risk this smoke exists to catch). HOME, CLEO_HOME and every
 *    provider home then point under the sandbox (scripts/lib/sandbox-env.mjs),
 *    so the commands only open the copies. The copy's test commands are
 *    replaced by one that exits {@link DISABLED_TEST_EXIT}, so no step can
 *    start a test suite.
 * 4. Runs {@link SMOKE_STEPS} with the built CLI, keeping each step's stdout,
 *    stderr and exit code, and writes `results.json` (commands, stores, CLI
 *    version, result) + `SHA256SUMS`, then removes the sandbox: a cleanup failure is
 *    recorded as `cleanupError` and loses nothing. `--record <taskId>` attaches
 *    `results.json` to that task with the INSTALLED cleo.
 *
 * Exit 0 only when every step passes. No vitest suite runs here.
 *
 * @task T14104
 * @task T14250
 * @epic T14099
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, loadavg, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/is-main.mjs';
import { sandboxEnvironment, waitForSandboxProcesses } from './lib/sandbox-env.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Exit code of the copy's test command; a step that starts a suite fails with it. */
export const DISABLED_TEST_EXIT = 97;

/** stderr text that means the copy did not open or migrate cleanly, whatever the exit code. */
const STORE_FAILURE =
  /no such table|error in view|database disk image is malformed|migration\S* fail/i;

/**
 * A smoke step. `argv` may name `{var}` placeholders filled from earlier
 * steps' `save` pointers (dot paths into the stdout envelope); `check`
 * returns a failure message or null. A non-zero exit in `okExits` is an answer
 * when the envelope says success:true; `check` then judges it, given the exit
 * code. A step that exits with `deferExit` was not
 * admitted: it passes, recorded as deferred, not as ok. A step that
 * succeeds but takes longer than `budgetMs` fails, with its real time recorded.
 *
 * @typedef {{
 *   argv: string[],
 *   save?: Record<string, string>,
 *   check?: (envelope: {data?: object}, exit: number) => string|null,
 *   okExits?: readonly number[],
 *   deferExit?: number,
 *   timeoutMs?: number,
 *   budgetMs?: number,
 * }} SmokeStep
 */

/** Doctor checks about task data. Any other failing check, known or not, fails the smoke. */
const TASK_DATA_CHECKS = new Set(['dependency_cycles', 'saga_hierarchy']);

/**
 * Judge a doctor report that came with exit 2. Dependency cycles and saga
 * violations in the copied tasks may pass; any other failing check, a report
 * that names no failing check, and a store doctor did not confirm may not.
 *
 * @param {{data?: {checks?: Array<{name?: string, status?: string}>}}} envelope
 * @param {number} exit
 * @returns {string|null}
 */
function doctorProblem(envelope, exit) {
  if (exit === 0) return null;
  const checks = Array.isArray(envelope.data?.checks) ? envelope.data.checks : [];
  const failing = checks.filter((c) => c?.status === 'fail');
  if (failing.length === 0) return `exit ${exit}, but the report names no failing check`;
  const failed = failing.filter((c) => !TASK_DATA_CHECKS.has(c.name));
  if (failed.length > 0) return `doctor failed: ${failed.map((c) => c.name).join(', ')}`;
  if (!checks.some((c) => c?.name === 'tasks_db' && c.status === 'pass'))
    return `exit ${exit}, and doctor did not confirm the store (no passing tasks_db check)`;
  return null;
}

/**
 * Steps the smoke runs, in order: reads across every domain, then a session
 * and the write paths each durability phase changes (a cancel cascade, the
 * settled-children `done --plan`, a docs fetch, an admission report). The
 * write path is where a broken migration shows.
 *
 * @type {readonly SmokeStep[]}
 */
export const SMOKE_STEPS = Object.freeze([
  { argv: ['--version'], save: { cliVersion: 'data.version' } },
  // The first store open snapshots the copy, seals its backlog and migrates it.
  // The budget is the regression check of T15691 (196 s before it, 14 s after),
  // with room for a loaded Mac; the longer timeout only lets a slow open
  // finish, so the receipt shows its time and the load it ran under.
  { argv: ['session', 'status'], timeoutMs: 180_000, budgetMs: 60_000 },
  { argv: ['briefing'] },
  { argv: ['current'] },
  { argv: ['next'] },
  { argv: ['list', '--limit', '5'] },
  { argv: ['find', 'release'] },
  // A doc with a slug is fetched below: blobs and attachments are copied. The
  // project listing holds every attachment, newest first, and slug-less ones
  // (preserved worker reports, T14694) can fill any newest-first window, so
  // order by slug: slug-bearing rows come first (T14702).
  {
    argv: ['docs', 'list', '--limit', '20', '--orderBy', 'slug'],
    save: { docSlug: 'data.attachments.*.slug' },
  },
  { argv: ['memory', 'find', 'release'] },
  { argv: ['nexus', 'status'] },
  // 2 is doctor's verdict on the copied store (T16481), not a failed command.
  { argv: ['doctor'], okExits: [2], check: doctorProblem },
  // The copy holds other agents' active sessions, hence --agent; the session
  // id it prints binds every later call (CLEO_SESSION_ID).
  {
    argv: [
      'session',
      'start',
      '--scope',
      'global',
      '--name',
      'release-mac-smoke',
      '--agent',
      'release-mac-smoke',
    ],
    save: { CLEO_SESSION_ID: 'data.id' },
  },
  // A saga is the one root the strict spine allows (T11811).
  {
    argv: ['add', 'release-mac-smoke probe', '--type', 'saga', '--acceptance', 'smoke write path'],
    save: { saga: 'data.created.0' },
  },
  // Cancel cascade: cancelling an epic cancels its open child.
  {
    argv: [
      'add',
      'smoke cascade epic',
      '--type',
      'epic',
      '--parent',
      '{saga}',
      '--acceptance',
      'smoke',
    ],
    save: { cascadeEpic: 'data.created.0' },
  },
  {
    argv: ['add', 'smoke cascade child', '--parent', '{cascadeEpic}', '--acceptance', 'smoke'],
    save: { cascadeChild: 'data.created.0' },
  },
  { argv: ['cancel', '{cascadeEpic}', '--children', 'cascade', '--reason', 'release smoke'] },
  {
    argv: ['show', '{cascadeChild}'],
    check: (e) =>
      e.data?.task?.status === 'cancelled'
        ? null
        : `cascade left the child ${e.data?.task?.status ?? 'unreadable'}`,
  },
  // done --plan on an epic whose only child is settled (cancelled): the
  // rollup counts it as settled, so no epic-rollup blocker remains (T14266),
  // while the undelivered child still needs its audited waiver, reported as
  // its own cancelled-child-waiver blocker (T14426).
  {
    argv: [
      'add',
      'smoke settled epic',
      '--type',
      'epic',
      '--parent',
      '{saga}',
      '--acceptance',
      'smoke',
    ],
    save: { settledEpic: 'data.created.0' },
  },
  {
    argv: ['add', 'smoke settled child', '--parent', '{settledEpic}', '--acceptance', 'smoke'],
    save: { settledChild: 'data.created.0' },
  },
  { argv: ['cancel', '{settledChild}', '--reason', 'release smoke'] },
  {
    argv: ['done', '{settledEpic}', '--plan'],
    check: (e) => {
      const blockers = e.data?.blockers ?? [];
      const rollup = blockers.find((b) => b.code === 'epic-rollup');
      if (rollup) return `settled child still blocks the epic: ${rollup.message}`;
      return blockers.some((b) => b.code === 'cancelled-child-waiver')
        ? null
        : 'the cancelled child was closed over without a cancelled-child-waiver blocker';
    },
  },
  {
    argv: ['docs', 'fetch', '{docSlug}'],
    check: (e) => (e.data ? null : 'docs fetch returned no document'),
  },
  // Admission: 75 is a deferral, not a failure. `cleo run` gives up well before
  // this step's own limit, so the deferral arrives (T16434).
  {
    argv: ['run', '--wait', '--timeout', '60', '--class', 'build', '--', 'node', '-e', '0'],
    deferExit: 75,
    timeoutMs: 180_000,
  },
  // session end snapshots the 1+ GB store copy into its backup rotation.
  { argv: ['session', 'end', '--note', 'release-mac-smoke'], timeoutMs: 900_000 },
]);

/**
 * Parse argv.
 *
 * @param {string[]} argv - Arguments after the script path.
 * @returns {{sha: string|null, skipBuild: boolean, out: string|null, cleoHome: string|null, projects: string[], record: string|null}}
 */
export function parseArgs(argv) {
  const opts = {
    sha: null,
    skipBuild: false,
    out: null,
    cleoHome: null,
    projects: [],
    record: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--sha') opts.sha = argv[++i] ?? null;
    else if (a === '--out') opts.out = argv[++i] ?? null;
    else if (a === '--cleo-home') opts.cleoHome = argv[++i] ?? null;
    else if (a === '--project') opts.projects.push(resolve(argv[++i] ?? '.'));
    else if (a === '--record') opts.record = argv[++i] ?? null;
    else if (a === '--skip-build') opts.skipBuild = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function git(args) {
  return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
}

/**
 * `VACUUM INTO` a staged file from a read-only connection, then rename it into
 * place; a failed copy leaves nothing behind.
 *
 * @param {string} src - Live SQLite store.
 * @param {string} dest - Snapshot path.
 */
export function snapshotStore(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  const staged = `${dest}.tmp`;
  // Read-only: no checkpoint, no schema change; VACUUM INTO reads the WAL too.
  const db = new DatabaseSync(src, { readOnly: true }); // db-open-allowed: read-only snapshot source (T14104)
  try {
    db.exec(`VACUUM INTO '${staged.replace(/'/g, "''")}'`);
    renameSync(staged, dest);
  } catch (err) {
    rmSync(staged, { force: true });
    throw err;
  } finally {
    db.close();
  }
}

/**
 * Write the copy's `project-context.json` with both test commands replaced by
 * one that exits {@link DISABLED_TEST_EXIT}, so `done` and `verify` can never
 * start a suite from the sandbox.
 *
 * @param {string} src - The real project's `project-context.json` (may be missing).
 * @param {string} dest - The copy's `project-context.json`.
 */
export function neutralizeTesting(src, dest) {
  const ctx = existsSync(src) ? JSON.parse(readFileSync(src, 'utf8')) : {};
  const disabled = `node -e "process.exit(${DISABLED_TEST_EXIT})"`;
  ctx.testing = { ...ctx.testing, command: disabled, affectedCommand: disabled };
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, `${JSON.stringify(ctx, null, 2)}\n`);
}

/** Clone on APFS (instant, no extra space); plain copy elsewhere. */
function cloneFile(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to, constants.COPYFILE_FICLONE);
}

/**
 * Copy a project's `.cleo` state into the sandbox project: the stores by
 * read-only snapshot, the content-addressed files by clone, the identity and
 * config files as they are, the test commands neutralised.
 *
 * @param {string} projectCleo - The real project's `.cleo` directory.
 * @param {string} copyCleo - The sandbox project's `.cleo` directory.
 */
export function copyProjectState(projectCleo, copyCleo) {
  snapshotStore(join(projectCleo, 'cleo.db'), join(copyCleo, 'cleo.db'));
  for (const db of ['blobs/manifest.db', 'attachments/index.db']) {
    if (existsSync(join(projectCleo, db))) snapshotStore(join(projectCleo, db), join(copyCleo, db));
  }
  for (const dir of ['blobs/blobs', 'attachments/sha256']) {
    if (existsSync(join(projectCleo, dir))) {
      cpSync(join(projectCleo, dir), join(copyCleo, dir), {
        recursive: true,
        mode: constants.COPYFILE_FICLONE,
      });
    }
  }
  for (const name of ['config.json', 'project-info.json', 'project.json', 'project-id']) {
    const src = join(projectCleo, name);
    if (existsSync(src)) cloneFile(src, join(copyCleo, name));
  }
  neutralizeTesting(
    join(projectCleo, 'project-context.json'),
    join(copyCleo, 'project-context.json'),
  );
}

/** Read a dot path (`*` = first array element that has the rest) from a value. */
function pick(value, path) {
  const [head, ...rest] = path.split('.');
  if (value === null || value === undefined) return undefined;
  if (head === '*') {
    for (const item of Array.isArray(value) ? value : []) {
      const found = pick(item, rest.join('.'));
      if (found !== undefined && found !== null) return found;
    }
    return undefined;
  }
  return rest.length === 0 ? value[head] : pick(value[head], rest.join('.'));
}

function parseEnvelope(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

/**
 * Run the steps against one sandbox project, writing each step's stdout and
 * stderr under `out`.
 *
 * @param {{cli: string, env: NodeJS.ProcessEnv, cwd: string, out: string, steps?: readonly SmokeStep[]}} opts
 * @returns {{vars: Record<string, string>, results: Array<{argv: string[], exit: number|string, ok: boolean, error: string|null, ms: number, load?: number, deferred?: string}>}}
 *   `load` is the one-minute load average when the step started.
 */
export function runSteps({ cli, env, cwd, out, steps = SMOKE_STEPS }) {
  mkdirSync(out, { recursive: true });
  const vars = {};
  const results = [];
  for (const [i, step] of steps.entries()) {
    const missing = step.argv.flatMap((a) => [...a.matchAll(/\{(\w+)\}/g)].map((m) => m[1]));
    const unbound = missing.filter((v) => vars[v] === undefined);
    const argv = step.argv.map((a) => a.replace(/\{(\w+)\}/g, (_, v) => vars[v] ?? ''));
    if (unbound.length > 0) {
      results.push({
        argv: ['cleo', ...argv],
        exit: 'skipped',
        ok: false,
        error: `no ${unbound.join(', ')} from an earlier step`,
        ms: 0,
      });
      console.error(`FAIL cleo ${argv.join(' ')} (no ${unbound.join(', ')})`);
      continue;
    }
    const load = Number(loadavg()[0].toFixed(1));
    const started = Date.now();
    const r = spawnSync(process.execPath, [cli, ...argv], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: step.timeoutMs ?? 120_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const stem = String(i + 1).padStart(2, '0');
    writeFileSync(join(out, `${stem}.stdout`), r.stdout ?? '');
    writeFileSync(join(out, `${stem}.stderr`), r.stderr ?? '');
    const ms = Date.now() - started;
    const exit = r.status ?? (r.signal ? `signal ${r.signal}` : 'error');
    const envelope = parseEnvelope(r.stdout ?? '');
    let error = null;
    const deferred = step.deferExit !== undefined && !r.error && exit === step.deferExit;
    const answered = !r.error && step.okExits?.includes(exit) && envelope?.success === true;
    // A signal handler can turn the timeout's SIGTERM into an ordinary exit code (T15548).
    if (r.error?.code === 'ETIMEDOUT') {
      error = `timed out after ${(step.timeoutMs ?? 120_000) / 1000}s, exit ${exit}`;
    } else if (exit !== 0 && !deferred && !answered) error = `exit ${exit}`;
    else if (STORE_FAILURE.test(r.stderr ?? '')) error = (r.stderr.match(STORE_FAILURE) ?? [])[0];
    else if (deferred) error = null;
    else if (envelope?.success === false)
      error = envelope.error?.message ?? 'envelope success:false';
    else if (step.check) error = step.check(envelope ?? {}, exit);
    if (error === null && ms > (step.budgetMs ?? Number.POSITIVE_INFINITY)) {
      error = `took ${(ms / 1000).toFixed(1)}s, over its ${step.budgetMs / 1000}s budget`;
    }
    if (error === null && envelope) {
      for (const [name, path] of Object.entries(step.save ?? {})) {
        const value = pick(envelope, path);
        if (value !== undefined && value !== null) vars[name] = String(value);
      }
    }
    if (vars.CLEO_SESSION_ID) env.CLEO_SESSION_ID = vars.CLEO_SESSION_ID;
    results.push({
      argv: ['cleo', ...argv],
      exit,
      ok: error === null,
      error,
      ms,
      load,
      ...(deferred && error === null ? { deferred: 'memory pressure' } : {}),
    });
    console.error(
      `${error !== null ? 'FAIL' : deferred ? 'deferred: memory pressure' : 'ok  '} cleo ${argv.join(' ')}${error ? ` (${error})` : ''}`,
    );
  }
  return { vars, results };
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/**
 * Write `results.json` + `SHA256SUMS` for the runs so far. The receipt passes
 * only once every project ran and every step passed.
 *
 * @param {{runs: object[], expected: number, globalDb: string, out: string, sha: string|null}} opts
 * @returns {object} The receipt.
 */
function writeReceipt({ runs, expected, globalDb, out, sha }) {
  const passed = runs.length > 0 && runs.length === expected && runs.every((r) => r.passed);
  const receipt = {
    sha,
    cliVersion: runs.find((r) => r.cliVersion)?.cliVersion ?? null,
    platform: `${process.platform}-${process.arch}`,
    node: process.version,
    globalStore: globalDb,
    result: passed ? 'pass' : 'fail',
    passed,
    projects: runs,
  };
  writeFileSync(join(out, 'results.json'), `${JSON.stringify(receipt, null, 2)}\n`);
  const files = [
    'results.json',
    ...runs.flatMap((r) =>
      r.commands.flatMap((_, i) => {
        const stem = String(i + 1).padStart(2, '0');
        return [`${stem}.stdout`, `${stem}.stderr`].map((f) => join(basename(r.project), f));
      }),
    ),
  ].filter((f) => existsSync(join(out, f)));
  writeFileSync(
    join(out, 'SHA256SUMS'),
    files.map((f) => `${sha256(join(out, f))}  ${f}\n`).join(''),
  );
  return receipt;
}

/**
 * Remove a sandbox once no process uses it. A failure is returned, never
 * thrown: the step results stand without the cleanup (T15548).
 *
 * @param {string} sandbox - Sandbox directory.
 * @returns {string|null} Why the sandbox is still there, or null.
 */
function removeSandbox(sandbox) {
  try {
    if (!waitForSandboxProcesses(sandbox)) return 'a process still uses the sandbox';
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return null;
  } catch (err) {
    return String(err);
  }
}

/**
 * Copy each project's stores into its own sandbox, run the steps with `cli`,
 * and write the evidence to `out` before each sandbox is removed. Needs no
 * build, platform or git state, so the scripts tests drive it with fixture
 * stores.
 *
 * @param {{cli: string, projects: string[], globalDb: string, out: string, sha?: string, remove?: (sandbox: string) => string|null}} opts
 *   `remove` is a test seam for {@link removeSandbox}.
 * @returns {{passed: boolean, receipt: object}}
 */
export function smokeStores({ cli, projects, globalDb, out, sha = null, remove = removeSandbox }) {
  mkdirSync(out, { recursive: true });
  const runs = [];
  const record = () => writeReceipt({ runs, expected: projects.length, globalDb, out, sha });
  let receipt = record();
  for (const projectDir of projects) {
    const sandbox = mkdtempSync(join(tmpdir(), 'cleo-mac-smoke-'));
    const projectCleo = join(projectDir, '.cleo');
    let run;
    try {
      const env = sandboxEnvironment(sandbox);
      copyProjectState(projectCleo, join(env.CLEO_ROOT, '.cleo'));
      snapshotStore(globalDb, join(env.CLEO_HOME, 'cleo.db'));
      run = runSteps({ cli, env, cwd: env.CLEO_ROOT, out: join(out, basename(projectDir)) });
    } catch (err) {
      run = {
        vars: {},
        results: [
          { argv: ['copy', projectCleo], exit: 'error', ok: false, error: String(err), ms: 0 },
        ],
      };
    }
    const entry = {
      project: projectDir,
      store: join(projectCleo, 'cleo.db'),
      storeBytes: existsSync(join(projectCleo, 'cleo.db'))
        ? statSync(join(projectCleo, 'cleo.db')).size
        : null,
      cliVersion: run.vars.cliVersion ?? null,
      passed: run.results.every((r) => r.ok),
      cleanupError: null,
      commands: run.results,
    };
    runs.push(entry);
    receipt = record();
    // The store copies are gigabytes; the evidence directory keeps the results.
    entry.cleanupError = remove(sandbox);
    if (entry.cleanupError !== null) {
      console.error(`WARN could not remove ${sandbox}: ${entry.cleanupError}`);
      receipt = record();
    }
  }
  return { passed: receipt.passed, receipt };
}

/**
 * Run the smoke and write the evidence directory.
 *
 * @param {ReturnType<typeof parseArgs>} opts
 * @returns {number} Process exit code.
 */
export function runSmoke(opts) {
  if (process.platform !== 'darwin') {
    console.error('release-mac-smoke: run this on the owner’s Mac (darwin only).');
    return 2;
  }
  const head = git(['rev-parse', 'HEAD']);
  const sha = opts.sha ? git(['rev-parse', opts.sha]) : head;
  if (sha !== head) {
    console.error(
      `release-mac-smoke: HEAD is ${head}, not ${sha}. Check out the release commit first.`,
    );
    return 2;
  }
  if (git(['status', '--porcelain', '--untracked-files=no']) !== '') {
    console.error(
      'release-mac-smoke: the tree has uncommitted changes; the build would not be that commit.',
    );
    return 2;
  }
  if (!opts.skipBuild) {
    const build = spawnSync(
      'cleo',
      ['run', '--wait', '--class', 'full-build', '--', 'pnpm', 'run', 'build'],
      { cwd: REPO_ROOT, stdio: 'inherit' },
    );
    if (build.status !== 0) {
      console.error(`release-mac-smoke: build exited ${build.status}.`);
      return build.status ?? 1;
    }
  }

  // The owning project: a worktree's git common dir names its main checkout.
  const projects =
    opts.projects.length > 0
      ? opts.projects
      : [dirname(git(['rev-parse', '--path-format=absolute', '--git-common-dir']))];
  const cleoHome =
    opts.cleoHome ??
    process.env.CLEO_HOME ??
    join(homedir(), 'Library', 'Application Support', 'cleo');
  const out = resolve(opts.out ?? join(REPO_ROOT, '.cleo', 'release-smoke', sha.slice(0, 12)));
  const { passed } = smokeStores({
    cli: join(REPO_ROOT, 'packages', 'cleo', 'dist', 'cli', 'index.js'),
    projects,
    globalDb: join(cleoHome, 'cleo.db'),
    out,
    sha,
  });
  console.error(
    passed
      ? `release-mac-smoke: PASSED for ${sha}; evidence in ${out}`
      : `release-mac-smoke: FAILED for ${sha}; do not cut stable. Evidence in ${out}`,
  );
  if (opts.record) {
    // The INSTALLED cleo records the receipt in the real store; the build under test never opens it.
    const rec = spawnSync(
      'cleo',
      [
        'docs',
        'add',
        opts.record,
        join(out, 'results.json'),
        '--labels',
        'release-smoke',
        '--desc',
        `release smoke ${sha.slice(0, 12)}: ${passed ? 'pass' : 'fail'}`,
      ],
      { cwd: REPO_ROOT, stdio: 'inherit' },
    );
    if (rec.status !== 0)
      console.error(`release-mac-smoke: recording on ${opts.record} exited ${rec.status}.`);
  }
  return passed ? 0 : 1;
}

if (isMain(import.meta.url)) {
  process.exit(runSmoke(parseArgs(process.argv.slice(2))));
}
