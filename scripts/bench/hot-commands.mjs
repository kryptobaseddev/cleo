#!/usr/bin/env node
/**
 * hot-commands.mjs — benchmark CLEO's hot commands against a COPY of a real store.
 *
 * T15058 (speed program D11281, epic T15057). For each hot command it reports
 * p50 and p95 over N runs and splits every run into four phases:
 *
 *   startup  process start until the first SQLite handle opens (node boot,
 *            module loading, CLI bootstrap, argument parsing)
 *   open     DatabaseSync constructors plus the PRAGMA / DDL / schema and
 *            migration-check SQL the store runs on every open
 *   query    every other SQL statement (prepare + all/get/run/iterate/exec)
 *   work     the rest of the in-process time: JS after the first open (lazy
 *            imports, domain logic, rendering)
 *
 * plus the module count (the same load-hook count gate 39 uses), modules
 * loaded after the first open, SQLite handles opened, the slowest SQL, and one
 * CPU profile per command reduced to its hottest files (file-level evidence).
 *
 * Two kinds of run per command:
 *   - "user" runs: the installed entry (bin/cleo.js), untraced, wall time only.
 *     This is what an agent waits for, including bin/cleo.js's heap-cap re-exec.
 *   - "traced" runs: the CLI entry (dist/cli/index.js) in-process, the way the
 *     re-exec child runs it, with a load hook and node:sqlite instrumentation.
 *
 * The store is never touched: the script copies a backup made with
 *   cleo backup add --destination <dir> --global
 * into a throwaway HOME / CLEO_HOME / project (APFS clone where available) and
 * deletes it afterwards (keep it with --keep). Commands that write (resume,
 * briefing) write only to the copy.
 *
 * A backup carries no doc blob bytes (only their list, docs-bytes.json), so
 * `docs fetch` needs --blobs: the source project's .cleo/blobs/blobs directory.
 * Only the listed files are cloned out of it; it is read, never written.
 *
 * Usage:
 *   cleo backup add --destination /tmp/bench-store --global
 *   node scripts/bench/hot-commands.mjs --snapshot /tmp/bench-store \
 *     --blobs <project>/.cleo/blobs/blobs \
 *     [--cli /opt/homebrew/lib/node_modules/@cleocode/cleo] [--runs 10] \
 *     [--task T15058] [--doc arch-gates-rationale] [--only show,find] \
 *     [--out report.json] [--keep]
 *
 * --cli defaults to the installed package that \`cleo\` on PATH resolves to.
 * The report (JSON) goes to stdout or --out; progress goes to stderr.
 *
 * @task T15058
 */

import { spawnSync } from 'node:child_process';
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const REPO_ROOT = resolve(import.meta.dirname, '../..');

/**
 * The hot commands. {task} and {doc} are replaced from --task / --doc.
 * @type {{ name: string, args: string[] }[]}
 */
export const HOT_COMMANDS = [
  { name: 'version', args: ['--version'] },
  { name: 'show', args: ['show', '{task}'] },
  { name: 'find', args: ['find', 'benchmark'] },
  { name: 'next', args: ['next'] },
  { name: 'current', args: ['current'] },
  { name: 'resume', args: ['resume'] },
  { name: 'briefing', args: ['briefing'] },
  { name: 'worktree-list', args: ['worktree', 'list'] },
  { name: 'done-plan', args: ['done', '{task}', '--plan'] },
  { name: 'docs-fetch', args: ['docs', 'fetch', '{doc}'] },
];

/** SQL the store runs on every open: pragmas, DDL, schema and migration checks. */
const OPEN_SQL =
  /^\s*(PRAGMA|CREATE|DROP|ALTER)\b|sqlite_master|sqlite_schema|__drizzle_migrations|pragma_/i;

/**
 * Injected with --import into traced runs. Hooks module loads (timestamped)
 * and node:sqlite (handles, prepare, statement execution) and writes a trace
 * at exit. node:sqlite is redirected to a shim so DatabaseSync constructors
 * (the open itself) are timed too.
 */
const TRACER_SOURCE = String.raw`
import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';
import * as sqlite from 'node:sqlite';
const now = () => performance.now();
const T = (globalThis.__cleoBench = {
  bootMs: now(), modules: [], opens: [], sql: new Map(), openSqlMs: 0, querySqlMs: 0,
  firstOpenAt: null,
});
const OPEN_SQL = ${OPEN_SQL};
const shimUrl = process.env.CLEO_BENCH_SHIM;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'node:sqlite' && context.parentURL !== shimUrl) return { url: shimUrl, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) { T.modules.push([url, now()]); return next(url, context); },
});
const record = (sql, ms) => {
  const key = String(sql).replace(/\s+/g, ' ').trim().slice(0, 160);
  const isOpen = OPEN_SQL.test(key);
  if (isOpen) T.openSqlMs += ms; else T.querySqlMs += ms;
  const e = T.sql.get(key) ?? { ms: 0, n: 0, open: isOpen };
  e.ms += ms; e.n += 1; T.sql.set(key, e);
};
const sqlOf = new WeakMap();
const DP = sqlite.DatabaseSync.prototype;
const SP = sqlite.StatementSync.prototype;
const origPrepare = DP.prepare, origExec = DP.exec;
DP.prepare = function (sql, ...rest) {
  const t = now(); const s = origPrepare.call(this, sql, ...rest); record(sql, now() - t);
  sqlOf.set(s, sql); return s;
};
DP.exec = function (sql, ...rest) {
  const t = now(); try { return origExec.call(this, sql, ...rest); } finally { record(sql, now() - t); }
};
for (const m of ['all', 'get', 'run', 'iterate']) {
  const orig = SP[m];
  if (typeof orig !== 'function') continue;
  SP[m] = function (...a) {
    const t = now(); try { return orig.apply(this, a); } finally { record(sqlOf.get(this) ?? '(unknown)', now() - t); }
  };
}
process.on('exit', (code) => {
  const exitAt = now();
  writeFileSync(process.env.CLEO_BENCH_TRACE_OUT, JSON.stringify({
    code, bootMs: T.bootMs, exitAt, firstOpenAt: T.firstOpenAt, opens: T.opens,
    openSqlMs: T.openSqlMs, querySqlMs: T.querySqlMs,
    sql: [...T.sql].map(([k, v]) => ({ sql: k, ...v })).sort((a, b) => b.ms - a.ms).slice(0, 15),
    modules: T.modules.filter(([u]) => u.startsWith('file:')).map(([u, t]) => [u, Math.round(t)]),
    maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
  }));
});
`;

/** The node:sqlite shim: a DatabaseSync whose constructor (the open) is timed. */
const SHIM_SOURCE = String.raw`
import * as real from 'node:sqlite';
const T = globalThis.__cleoBench;
export class DatabaseSync extends real.DatabaseSync {
  constructor(...args) {
    const t = performance.now();
    super(...args);
    const ms = performance.now() - t;
    if (T.firstOpenAt === null) T.firstOpenAt = t;
    T.opens.push({ path: String(args[0]).split('/').slice(-3).join('/'), at: Math.round(t), ms });
  }
}
export const Database = DatabaseSync;
export const { StatementSync, Session, constants, backup } = real;
export const Statement = real.StatementSync;
export default { ...real, DatabaseSync, Database };
`;

/**
 * Percentile of an ascending-sorted array (linear interpolation).
 * @param {number[]} sorted
 * @param {number} p - 0..1
 * @returns {number}
 */
export function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

/**
 * p50 / p95 summary of samples, rounded to 0.1 ms.
 * @param {number[]} samples
 * @returns {{ p50: number, p95: number }}
 */
export function summarize(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const r = (n) => Math.round(n * 10) / 10;
  return { p50: r(percentile(s, 0.5)), p95: r(percentile(s, 0.95)) };
}

/**
 * Reduce a V8 .cpuprofile to self time per source file, hottest first, plus
 * the self time of Node's module loader (resolve, compile, link) and of GC.
 * @param {{ nodes: { id: number, callFrame: { url: string, functionName: string } }[], samples: number[], timeDeltas: number[] }} profile
 * @param {number} [top]
 * @returns {{ files: { file: string, ms: number }[], functions: { fn: string, ms: number }[], moduleLoaderMs: number, gcMs: number }}
 */
export function hottestFiles(profile, top = 12) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const self = new Map();
  const fns = new Map();
  for (let i = 0; i < profile.samples.length; i++) {
    const node = byId.get(profile.samples[i]);
    const dt = (profile.timeDeltas[i + 1] ?? 0) / 1000;
    const url = node?.callFrame.url;
    const key = url ? shortFile(url) : '(' + (node?.callFrame.functionName || 'native') + ')';
    self.set(key, (self.get(key) ?? 0) + dt);
    if (url) {
      const fn =
        key +
        ':' +
        (node.callFrame.lineNumber + 1) +
        ' ' +
        (node.callFrame.functionName || '(anonymous)');
      fns.set(fn, (fns.get(fn) ?? 0) + dt);
    }
  }
  const r = (n) => Math.round(n * 10) / 10;
  let moduleLoaderMs = 0;
  for (const [file, ms] of self)
    if (file.startsWith('node:internal/modules/')) moduleLoaderMs += ms;
  return {
    files: [...self]
      .map(([file, ms]) => ({ file, ms: r(ms) }))
      .sort((a, b) => b.ms - a.ms)
      .slice(0, top),
    functions: [...fns]
      .map(([fn, ms]) => ({ fn, ms: r(ms) }))
      .sort((a, b) => b.ms - a.ms)
      .slice(0, top),
    moduleLoaderMs: r(moduleLoaderMs),
    gcMs: r(self.get('((garbage collector))') ?? 0),
  };
}

/**
 * Shorten a module URL to package-relative form (node_modules/x/y → x/y).
 * @param {string} url
 * @returns {string}
 */
function shortFile(url) {
  const path = url.replace(/^file:\/\//, '');
  const nm = path.lastIndexOf('/node_modules/');
  if (nm >= 0) return path.slice(nm + '/node_modules/'.length);
  return path.startsWith(REPO_ROOT) ? path.slice(REPO_ROOT.length + 1) : path;
}

/**
 * Group a module list by package (first one or two path segments).
 * @param {string[]} urls
 * @returns {Record<string, number>}
 */
function modulesByPackage(urls) {
  const out = {};
  for (const u of urls) {
    const f = shortFile(u);
    const parts = f.split('/');
    const pkg = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    out[pkg] = (out[pkg] ?? 0) + 1;
  }
  return Object.fromEntries(
    Object.entries(out)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8),
  );
}

/** Copy, cloning on APFS / reflink filesystems. */
function cloneFile(src, dst) {
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst, constants.COPYFILE_FICLONE);
}

/**
 * The single file in dir whose name starts with prefix.
 * @param {string} dir
 * @param {string} prefix
 * @returns {string | null}
 */
function snapshotFile(dir, prefix) {
  if (!existsSync(dir)) return null;
  const hit = readdirSync(dir)
    .filter((f) => f.startsWith(prefix))
    .sort()
    .pop();
  return hit ? join(dir, hit) : null;
}

/**
 * Environment for a sandboxed run: throwaway HOME and CLEO_HOME, no inherited
 * CLEO / Claude session binding, no NODE_OPTIONS (same rule as gate 39).
 * @param {string} home
 * @returns {NodeJS.ProcessEnv}
 */
function sandboxEnv(home) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('CLEO_') || key.startsWith('CLAUDE_')) delete env[key];
  }
  delete env.NODE_OPTIONS;
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    CLEO_HOME: join(home, '.cleo'),
    CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1',
    LOG_LEVEL: 'silent',
    CLEO_LOG_LEVEL: 'silent',
  };
}

/**
 * Build the sandbox from a \`cleo backup add --destination <dir> --global\` directory.
 * @param {string} snapshot
 * @param {string | undefined} blobs - source .cleo/blobs/blobs directory
 * @returns {{ root: string, home: string, project: string, blobsCopied: number }}
 */
function buildSandbox(snapshot, blobs) {
  const projectDb = snapshotFile(snapshot, 'cleo.db.snapshot-');
  if (!projectDb)
    throw new Error(
      'no cleo.db.snapshot-* in ' + snapshot + ': run cleo backup add --destination <dir> --global',
    );
  const root = mkdtempSync(join(tmpdir(), 'cleo-hot-bench-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  mkdirSync(home, { recursive: true });
  spawnSync('git', ['init', '-q', project]);
  spawnSync('git', [
    '-C',
    project,
    '-c',
    'user.name=bench',
    '-c',
    'user.email=bench@localhost',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'bench',
  ]);
  const dotCleo = join(project, '.cleo');
  cloneFile(projectDb, join(dotCleo, 'cleo.db'));
  const extras = [
    ['config.json.snapshot-', 'config.json'],
    ['project-info.json.snapshot-', 'project-info.json'],
    ['blobs.manifest.db.snapshot-', 'blobs/manifest.db'],
    ['attachments.index.db.snapshot-', 'attachments/index.db'],
  ];
  for (const [prefix, dest] of extras) {
    const f = snapshotFile(snapshot, prefix);
    if (f) cloneFile(f, join(dotCleo, dest));
  }
  // Identity files are tracked in git: take them from this checkout.
  for (const f of ['project.json', 'project-id', 'project-context.json']) {
    const src = join(REPO_ROOT, '.cleo', f);
    if (existsSync(src)) cloneFile(src, join(dotCleo, f));
  }
  const globalDb = snapshotFile(join(snapshot, 'global'), 'cleo.db.snapshot-');
  if (globalDb) cloneFile(globalDb, join(home, '.cleo', 'cleo.db'));
  let blobsCopied = 0;
  const listing = snapshotFile(snapshot, 'docs-bytes.json.snapshot-');
  if (blobs && listing) {
    for (const f of JSON.parse(readFileSync(listing, 'utf8')).files ?? []) {
      const src = join(blobs, f.path.split('/').pop());
      if (!existsSync(src)) continue;
      cloneFile(src, join(dotCleo, f.path));
      blobsCopied++;
    }
  }
  return { root, home, project, blobsCopied };
}

/**
 * Resolve the CLI package directory: --cli, else the package \`cleo\` on PATH runs.
 * @param {string | undefined} cli
 * @returns {string}
 */
function resolveCli(cli) {
  if (cli) return resolve(cli);
  const which = spawnSync('sh', ['-c', 'command -v cleo'], { encoding: 'utf8' }).stdout.trim();
  if (!which) throw new Error('cleo is not on PATH: pass --cli <package dir>');
  let bin = realpathSync(which);
  // A version-manager shim (mise, asdf) is a binary, not the package: ask npm.
  if (!bin.endsWith('.js')) {
    const root = spawnSync('npm', ['root', '-g'], { encoding: 'utf8' }).stdout.trim();
    bin = join(root, '@cleocode/cleo/bin/cleo.js');
  }
  return resolve(dirname(bin), '..');
}

/**
 * Run one command once and return its measurements.
 * @param {'user' | 'traced' | 'profile'} mode
 * @param {string[]} args
 * @param {{ cli: string, sandbox: { root: string, home: string, project: string }, env: NodeJS.ProcessEnv, tracer: string, shim: string, n: number }} ctx
 */
function runOnce(mode, args, ctx) {
  const entry = join(ctx.cli, mode === 'user' ? 'bin/cleo.js' : 'dist/cli/index.js');
  const traceOut = join(ctx.sandbox.root, 'trace-' + ctx.n + '.json');
  const profDir = join(ctx.sandbox.root, 'prof-' + ctx.n);
  const nodeArgs =
    mode === 'user'
      ? [entry]
      : [
          '--max-old-space-size=1536',
          '--disable-warning=ExperimentalWarning',
          ...(mode === 'profile'
            ? ['--cpu-prof', '--cpu-prof-dir', profDir, '--cpu-prof-interval', '250']
            : ['--import', pathToFileURL(ctx.tracer).href]),
          entry,
        ];
  const t0 = performance.now();
  const child = spawnSync(process.execPath, [...nodeArgs, ...args], {
    cwd: ctx.sandbox.project,
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...ctx.env,
      CLEO_BENCH_TRACE_OUT: traceOut,
      CLEO_BENCH_SHIM: pathToFileURL(ctx.shim).href,
    },
  });
  const wallMs = performance.now() - t0;
  const ok = child.status === 0;
  if (mode === 'user') {
    const failure = ok
      ? ''
      : (String(child.stdout).slice(0, 300) + String(child.stderr).slice(-300)).trim();
    return { wallMs, exit: child.status, ok, failure };
  }
  if (mode === 'profile') {
    const f = existsSync(profDir)
      ? readdirSync(profDir).find((x) => x.endsWith('.cpuprofile'))
      : undefined;
    return f ? hottestFiles(JSON.parse(readFileSync(join(profDir, f), 'utf8'))) : null;
  }
  if (!existsSync(traceOut))
    throw new Error(
      'no trace for ' + args.join(' ') + ' (exit ' + child.status + '): ' + child.stderr,
    );
  const t = JSON.parse(readFileSync(traceOut, 'utf8'));
  rmSync(traceOut);
  const inProc = t.exitAt;
  const startup = t.firstOpenAt ?? inProc;
  const open = t.opens.reduce((s, o) => s + o.ms, 0) + t.openSqlMs;
  const query = t.querySqlMs;
  const afterOpen = t.firstOpenAt === null ? [] : t.modules.filter(([, at]) => at >= t.firstOpenAt);
  return {
    wallMs,
    exit: child.status,
    startupMs: startup,
    openMs: open,
    queryMs: query,
    workMs: Math.max(0, inProc - startup - open - query),
    outsideMs: Math.max(0, wallMs - inProc),
    modules: t.modules.length,
    modulesAfterOpen: afterOpen.length,
    handles: t.opens.map((o) => o.path),
    maxRssMb: t.maxRssMb,
    sql: t.sql,
    moduleUrls: t.modules.map(([u]) => u),
  };
}

/**
 * Benchmark every selected hot command.
 * @param {{ snapshot: string, blobs?: string, cli?: string, runs: number, task: string, doc: string, only?: string[], keep: boolean }} opts
 */
export function runBenchmark(opts) {
  const cli = resolveCli(opts.cli);
  const sandbox = buildSandbox(opts.snapshot, opts.blobs);
  const env = sandboxEnv(sandbox.home);
  const tracer = join(sandbox.root, 'tracer.mjs');
  const shim = join(sandbox.root, 'sqlite-shim.mjs');
  writeFileSync(tracer, TRACER_SOURCE);
  writeFileSync(shim, SHIM_SOURCE);
  let n = 0;
  const ctx = () => ({ cli, sandbox, env, tracer, shim, n: n++ });
  const version = JSON.parse(
    spawnSync(process.execPath, [join(cli, 'bin/cleo.js'), '--version'], { encoding: 'utf8', env })
      .stdout,
  ).data.version;
  // Bind the hot commands to a session of the copy, as an agent's are.
  const ses = spawnSync(
    process.execPath,
    [
      join(cli, 'bin/cleo.js'),
      'session',
      'start',
      '--scope',
      'global',
      '--name',
      'hot-commands bench',
    ],
    { cwd: sandbox.project, encoding: 'utf8', env, timeout: 180_000 },
  );
  const sessionId = /"(ses_[0-9a-z_]+)"/.exec(ses.stdout)?.[1];
  if (sessionId) env.CLEO_SESSION_ID = sessionId;
  const commands = HOT_COMMANDS.filter((c) => !opts.only || opts.only.includes(c.name));
  const results = [];
  // The floor no CLI change can beat: spawning node and exiting.
  const floor = [];
  for (let i = 0; i < opts.runs; i++) {
    const t0 = performance.now();
    spawnSync(process.execPath, ['-e', ''], { env });
    floor.push(performance.now() - t0);
  }
  try {
    for (const cmd of commands) {
      const args = cmd.args.map((a) => a.replace('{task}', opts.task).replace('{doc}', opts.doc));
      process.stderr.write('  ' + cmd.name + ': cleo ' + args.join(' ') + '\n');
      runOnce('user', args, ctx()); // warm-up: page cache, first-run migrations
      const user = [];
      const traced = [];
      for (let i = 0; i < opts.runs; i++) user.push(runOnce('user', args, ctx()));
      for (let i = 0; i < opts.runs; i++) traced.push(runOnce('traced', args, ctx()));
      const hot = runOnce('profile', args, ctx());
      const last = traced[traced.length - 1];
      const col = (k) => summarize(traced.map((r) => r[k]));
      results.push({
        name: cmd.name,
        args,
        exitCodes: [...new Set(user.map((r) => r.exit))],
        failure: user.find((r) => !r.ok)?.failure || undefined,
        userWall: summarize(user.map((r) => r.wallMs)),
        tracedWall: col('wallMs'),
        startup: col('startupMs'),
        open: col('openMs'),
        query: col('queryMs'),
        work: col('workMs'),
        outside: col('outsideMs'),
        modules: last.modules,
        modulesAfterOpen: last.modulesAfterOpen,
        modulesByPackage: modulesByPackage(last.moduleUrls),
        handles: last.handles,
        maxRssMb: last.maxRssMb,
        slowestSql: last.sql.slice(0, 8).map((s) => ({ ...s, ms: Math.round(s.ms * 10) / 10 })),
        hottestFiles: hot?.files ?? [],
        hottestFunctions: hot?.functions ?? [],
        moduleLoaderMs: hot?.moduleLoaderMs ?? null,
        gcMs: hot?.gcMs ?? null,
      });
    }
  } finally {
    if (!opts.keep) rmSync(sandbox.root, { recursive: true, force: true });
    else process.stderr.write('  sandbox kept: ' + sandbox.root + '\n');
  }
  return {
    timestamp: new Date().toISOString(),
    cleoVersion: version,
    cli,
    node: process.version,
    runs: opts.runs,
    nodeFloor: summarize(floor),
    store: {
      snapshot: opts.snapshot,
      sessionId: sessionId ?? null,
      blobsCopied: sandbox.blobsCopied,
    },
    commands: results,
  };
}

/** Print a compact table of p50/p95 per phase to stderr. */
function printTable(report) {
  const f = (s) => s.p50.toFixed(0).padStart(6) + '/' + s.p95.toFixed(0).padEnd(6);
  process.stderr.write(
    '\ncommand         user p50/p95  startup       open          query         work          modules\n',
  );
  for (const c of report.commands) {
    process.stderr.write(
      c.name.padEnd(15) +
        f(c.userWall) +
        ' ' +
        f(c.startup) +
        ' ' +
        f(c.open) +
        ' ' +
        f(c.query) +
        ' ' +
        f(c.work) +
        ' ' +
        String(c.modules).padStart(6) +
        '\n',
    );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({
    options: {
      snapshot: { type: 'string' },
      blobs: { type: 'string' },
      cli: { type: 'string' },
      runs: { type: 'string', default: '10' },
      task: { type: 'string', default: 'T15058' },
      doc: { type: 'string', default: 'arch-gates-rationale' },
      only: { type: 'string' },
      out: { type: 'string' },
      keep: { type: 'boolean', default: false },
    },
  });
  if (!values.snapshot) {
    process.stderr.write(
      'usage: node scripts/bench/hot-commands.mjs --snapshot <cleo backup add --destination dir> [--runs N]\n',
    );
    process.exit(2);
  }
  const report = runBenchmark({
    snapshot: resolve(values.snapshot),
    blobs: values.blobs ? resolve(values.blobs) : undefined,
    cli: values.cli,
    runs: Number.parseInt(values.runs, 10),
    task: values.task,
    doc: values.doc,
    only: values.only?.split(','),
    keep: values.keep,
  });
  printTable(report);
  const json = JSON.stringify(report, null, 2) + '\n';
  if (values.out) writeFileSync(values.out, json);
  else process.stdout.write(json);
}
