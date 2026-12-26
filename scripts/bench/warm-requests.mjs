#!/usr/bin/env node
/**
 * warm-requests.mjs — what each warm daemon request costs in SQLite work (T15093).
 *
 * Loads the built CLI the way `bin/warm-daemon.js` does (daemon flag set, no
 * command run at load) inside one process on a sandboxed COPY of a store, runs
 * the given commands N times each through `runWarmCliRequest`, and reports per
 * request: wall time, exit code, SQLite handles opened (with the opening stack)
 * and every SQL statement run. A request after the first that opens a handle,
 * or that runs capture-trigger, writer-lease or clock-heal SQL, shows here.
 *
 * Usage (store copy as for hot-commands.mjs: cleo backup add --destination <dir> --global):
 *   node scripts/bench/warm-requests.mjs --snapshot <dir> [--cli packages/cleo] \
 *     [--runs 20] [--cmd 'find benchmark' --cmd 'show T15058' ...] \
 *     [--worktree] [--session] [--out report.json]
 *
 * --worktree runs from a linked git worktree of the sandbox project with
 * CLEO_WORKTREE_ROOT set; --session starts a session first and binds it with
 * CLEO_SESSION_ID (the way agents call cleo). The sandbox is deleted afterwards.
 *
 * @task T15093
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const SELF = fileURLToPath(import.meta.url);
const REPO = resolve(SELF, '../../..');

if (process.env.WARM_REQUESTS_CHILD === '1') await child();
else await parent();

/** Build the sandbox, run the child in it, print the summary. */
async function parent() {
  const { values } = parseArgs({
    options: {
      snapshot: { type: 'string' },
      cli: { type: 'string', default: join(REPO, 'packages/cleo') },
      runs: { type: 'string', default: '20' },
      cmd: { type: 'string', multiple: true },
      worktree: { type: 'boolean', default: false },
      session: { type: 'boolean', default: false },
      out: { type: 'string' },
    },
  });
  if (!values.snapshot) throw new Error('--snapshot <dir> is required');
  const { buildSandbox, sandboxEnv } = await import('./hot-commands.mjs');
  const sb = buildSandbox(values.snapshot, undefined);
  const out = join(sb.root, 'warm-requests.json');
  try {
    const extra = {};
    let cwd = sb.project;
    if (values.worktree) {
      cwd = join(sb.root, 'wt');
      spawnSync('git', ['-C', sb.project, 'worktree', 'add', '-q', cwd]);
      extra.CLEO_WORKTREE_ROOT = cwd;
    }
    const commands = (values.cmd ?? ['find benchmark', 'show T15058', 'next', 'current']).map((c) =>
      c.split(' '),
    );
    const r = spawnSync(
      process.execPath,
      ['--max-old-space-size=1536', '--disable-warning=ExperimentalWarning', SELF],
      {
        cwd,
        stdio: ['ignore', 'ignore', 'inherit'],
        env: {
          ...sandboxEnv(sb),
          ...extra,
          WARM_REQUESTS_CHILD: '1',
          WARM_REQUESTS_ENTRY: join(resolve(values.cli), 'dist/cli/index.js'),
          WARM_REQUESTS_OUT: out,
          WARM_REQUESTS_DIR: sb.root,
          WARM_REQUESTS_CMDS: JSON.stringify(commands),
          WARM_REQUESTS_RUNS: values.runs,
          WARM_REQUESTS_SESSION: values.session ? '1' : '',
        },
      },
    );
    if (r.status !== 0) throw new Error(`child exited ${r.status}`);
    const report = JSON.parse(readFileSync(out, 'utf8'));
    if (values.out) writeFileSync(values.out, JSON.stringify(report, null, 1));
    for (const q of report.requests) {
      process.stdout.write(
        `${String(q.run).padStart(3)} ${q.command.padEnd(22)} ${String(q.ms).padStart(8)} ms  exit ${q.exit}  opens ${q.opens.length}  sql ${q.statements}\n`,
      );
    }
  } finally {
    rmSync(sb.root, { recursive: true, force: true });
  }
}

/** Inside the sandbox: instrument node:sqlite, load the CLI as the daemon does, run the requests. */
async function child() {
  const { registerHooks } = await import('node:module');
  const sqlite = await import('node:sqlite');
  const state = { opens: [], sql: new Map() };
  // Every DatabaseSync any module constructs (ESM import or createRequire) is this subclass.
  class Traced extends sqlite.DatabaseSync {
    constructor(...args) {
      super(...args);
      const stack = (new Error().stack ?? '')
        .split('\n')
        .slice(2, 7)
        .map((l) => l.trim());
      state.opens.push({ path: String(args[0]).split('/').slice(-3).join('/'), stack });
    }
  }
  // A file, not a data: URL: createRequire('node:sqlite') (the paths package) must load it too.
  const shimPath = join(process.env.WARM_REQUESTS_DIR, 'sqlite-shim.mjs');
  writeFileSync(
    shimPath,
    "const s = globalThis[Symbol.for('warmRequests.sqlite')]; export const { DatabaseSync, StatementSync, Session, constants, backup } = s; export const Database = s.DatabaseSync; export const Statement = s.StatementSync; export default s;\n",
  );
  const shim = pathToFileURL(shimPath).href;
  globalThis[Symbol.for('warmRequests.sqlite')] = { ...sqlite, DatabaseSync: Traced };
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'node:sqlite' && context.parentURL !== shim)
        return { url: shim, shortCircuit: true };
      return next(specifier, context);
    },
  });
  const record = (sql) => {
    const key = String(sql).replace(/\s+/g, ' ').trim().slice(0, 140);
    state.sql.set(key, (state.sql.get(key) ?? 0) + 1);
  };
  const sqlOf = new WeakMap();
  const DP = sqlite.DatabaseSync.prototype;
  const SP = sqlite.StatementSync.prototype;
  const prepare = DP.prepare;
  const exec = DP.exec;
  DP.prepare = function (sql, ...rest) {
    const s = prepare.call(this, sql, ...rest);
    sqlOf.set(s, sql);
    return s;
  };
  DP.exec = function (sql, ...rest) {
    record(sql);
    return exec.call(this, sql, ...rest);
  };
  for (const m of ['all', 'get', 'run', 'iterate']) {
    const orig = SP[m];
    SP[m] = function (...a) {
      record(sqlOf.get(this) ?? '?');
      return orig.apply(this, a);
    };
  }
  // As the daemon does: a request's process.exit ends the request, not the process.
  const realExit = process.exit.bind(process);
  let inRequest = false;
  process.exit = (code) => {
    if (!inRequest) return undefined;
    process.exitCode = code ?? 0;
    throw new Error('WARM_REQUESTS_EXIT');
  };
  Reflect.set(globalThis, Symbol.for('cleocode.cli.warmDaemon'), true);
  const entry = process.env.WARM_REQUESTS_ENTRY;
  const cli = await import(pathToFileURL(entry).href);
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const requests = [];
  async function request(run, args) {
    state.opens = [];
    state.sql = new Map();
    process.argv = [process.execPath, entry, ...args];
    process.exitCode = undefined;
    let text = '';
    process.stdout.write = (chunk, ...rest) => {
      text += String(chunk);
      const cb = rest.find((r) => typeof r === 'function');
      if (cb) queueMicrotask(cb);
      return true;
    };
    const t = performance.now();
    inRequest = true;
    try {
      await cli.runWarmCliRequest();
    } catch (e) {
      if (!String(e).includes('WARM_REQUESTS_EXIT')) throw e;
    } finally {
      inRequest = false;
      process.stdout.write = stdoutWrite;
    }
    const q = {
      run,
      command: args.join(' '),
      ms: Math.round((performance.now() - t) * 10) / 10,
      exit: process.exitCode ?? 0,
      opens: state.opens,
      statements: [...state.sql.values()].reduce((a, b) => a + b, 0),
      sql: [...state.sql].sort((a, b) => b[1] - a[1]),
    };
    requests.push(q);
    return text;
  }
  if (process.env.WARM_REQUESTS_SESSION === '1') {
    const text = await request(0, [
      'session',
      'start',
      '--scope',
      'global',
      '--agent',
      'warm-requests',
      '--name',
      'warm-requests',
    ]);
    const id = text.match(/ses_[0-9]+_[0-9a-f]+/)?.[0];
    if (id) process.env.CLEO_SESSION_ID = id;
  }
  const commands = JSON.parse(process.env.WARM_REQUESTS_CMDS);
  const runs = Number(process.env.WARM_REQUESTS_RUNS);
  for (let i = 1; i <= runs; i++) for (const args of commands) await request(i, args);
  writeFileSync(process.env.WARM_REQUESTS_OUT, JSON.stringify({ requests }));
  realExit(0);
}
