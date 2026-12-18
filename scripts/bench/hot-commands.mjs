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
 *   - "user" runs: an exec of the installed entry (bin/cleo.js) through its
 *     shebang, the way `cleo` on PATH runs, untraced, wall time only. This is
 *     what an agent waits for: on a POSIX install the single-process launcher
 *     postinstall writes (T15072), else bin/cleo.js's heap-cap re-exec.
 *   - "node" runs: `node bin/cleo.js`, which always takes the JS shim's
 *     re-exec. Alternated with the user runs, so the gap is the launcher's gain.
 *   - "traced" runs: the CLI entry (dist/cli/index.js) in-process, the way the
 *     re-exec child runs it, with a load hook and node:sqlite instrumentation.
 *
 * The store is never touched: the script copies a backup made with
 *   cleo backup add --destination <dir> --global
 * into a throwaway HOME / CLEO_HOME / project (APFS clone where available) and
 * deletes it afterwards (keep it with --keep). Commands that write (resume,
 * briefing) write only to the copy.
 *
 * Isolation: the global copy's project registry (nexus_project_*,
 * session_manifest, ...) names the source checkout and other paths under the
 * real HOME. Every such path in the global copy is rewritten into the sandbox
 * (source project root -> sandbox project, real HOME -> sandbox home) so no
 * command resolves, opens or runs git in a path outside the temp root; git
 * runs in the sandbox's own repository, and GIT_CEILING_DIRECTORIES stops it
 * climbing out. The project copy keeps such paths only in history text.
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
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
export const TRACER_SOURCE = String.raw`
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
const record = (sql, ms, call = true) => {
  const key = String(sql).replace(/\s+/g, ' ').trim().slice(0, 160);
  const isOpen = OPEN_SQL.test(key);
  if (isOpen) T.openSqlMs += ms; else T.querySqlMs += ms;
  const e = T.sql.get(key) ?? { ms: 0, n: 0, open: isOpen };
  e.ms += ms; if (call) e.n += 1; T.sql.set(key, e);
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
    const sql = sqlOf.get(this) ?? '(unknown)';
    const t = now();
    let out;
    try { out = orig.apply(this, a); } finally { record(sql, now() - t); }
    if (m === 'iterate' && out && typeof out.next === 'function') {
      // Rows are stepped lazily: time every next() too, or iteration is undercounted.
      const step = out.next;
      out.next = function (...x) {
        const t1 = now(); try { return step.apply(out, x); } finally { record(sql, now() - t1, false); }
      };
    }
    return out;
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
export const SHIM_SOURCE = `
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
 * Environment for a sandboxed run: throwaway HOME, CLEO_HOME and TMPDIR, git
 * fenced into the sandbox, no inherited CLEO / Claude session binding, no
 * NODE_OPTIONS (same rule as gate 39).
 * @param {{ root: string, home: string }} sandbox
 * @returns {NodeJS.ProcessEnv}
 */
export function sandboxEnv(sandbox) {
  const { root, home } = sandbox;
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
    TMPDIR: join(root, 'tmp'),
    GIT_CEILING_DIRECTORIES: root,
    GIT_CONFIG_NOSYSTEM: '1',
    CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1',
    LOG_LEVEL: 'silent',
    CLEO_LOG_LEVEL: 'silent',
  };
}

/**
 * Build the sandbox from a \`cleo backup add --destination <dir> --global\` directory.
 * @param {string} snapshot
 * @param {string | undefined} blobs - source .cleo/blobs/blobs directory
 * @param {{ realHome?: string, repoRoot?: string }} [opts] - test seams: the HOME
 *   whose paths are fenced out, and the checkout the identity files come from
 * @returns {{ root: string, home: string, project: string, blobsCopied: number, pathsRewritten: number }}
 */
export function buildSandbox(snapshot, blobs, opts = {}) {
  const realHome = opts.realHome ?? homedir();
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const projectDb = snapshotFile(snapshot, 'cleo.db.snapshot-');
  if (!projectDb)
    throw new Error(
      'no cleo.db.snapshot-* in ' + snapshot + ': run cleo backup add --destination <dir> --global',
    );
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-hot-bench-')));
  const home = join(root, 'home');
  const project = join(root, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, 'tmp'), { recursive: true });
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
    const src = join(repoRoot, '.cleo', f);
    if (existsSync(src)) cloneFile(src, join(dotCleo, f));
  }
  const globalDb = snapshotFile(join(snapshot, 'global'), 'cleo.db.snapshot-');
  let pathsRewritten = 0;
  if (globalDb) {
    const copy = join(home, '.cleo', 'cleo.db');
    cloneFile(globalDb, copy);
    pathsRewritten = fenceGlobalPaths(copy, readProjectId(dotCleo), {
      root,
      project,
      home,
      realHome,
    });
  }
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
  return { root, home, project, blobsCopied, pathsRewritten };
}

/**
 * The project id of the copied identity file, or null.
 * @param {string} dotCleo
 * @returns {string | null}
 */
function readProjectId(dotCleo) {
  const f = join(dotCleo, 'project.json');
  return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')).id ?? null) : null;
}

/**
 * Rewrite every path in the global store copy that points outside the
 * sandbox: the registered root of this project becomes the sandbox project,
 * then anything under the real HOME moves under the sandbox home. Runs on the
 * throwaway copy only; the global store has no capture triggers to fire.
 * @param {string} dbPath - the global cleo.db COPY inside the sandbox
 * @param {string | null} projectId
 * @param {{ root: string, project: string, home: string, realHome: string }} to
 * @returns {number} rows changed
 */
export function fenceGlobalPaths(dbPath, projectId, to) {
  const db = new DatabaseSync(dbPath); // db-open-allowed: throwaway benchmark copy, never a live store
  try {
    const hasRegistry =
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'nexus_project_registry'",
        )
        .get() !== undefined;
    const source =
      projectId && hasRegistry
        ? db
            .prepare('SELECT project_path AS p FROM nexus_project_registry WHERE project_id = ?')
            .get(projectId)?.p
        : undefined;
    // macOS and Windows paths are case-insensitive: /users/x is the real HOME too.
    const variants = (from, dest) =>
      process.platform === 'linux' || from.toLowerCase() === from
        ? [[from, dest]]
        : [
            [from, dest],
            [from.toLowerCase(), dest],
          ];
    const pairs = [
      ...(source ? variants(source, to.project) : []),
      ...variants(to.realHome, to.home),
    ];
    let changed = 0;
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%'",
      )
      .all()
      .map((r) => r.name);
    db.exec('BEGIN');
    for (const t of tables) {
      const cols = db
        .prepare('SELECT name, type FROM pragma_table_info(?)')
        .all(t)
        .filter((c) => !/INT|REAL|BLOB|NUM/i.test(c.type));
      for (const c of cols) {
        for (const [from, dest] of pairs) {
          const q = (s) => '"' + s.replaceAll('"', '""') + '"';
          changed += Number(
            db
              .prepare(
                `UPDATE ${q(t)} SET ${q(c.name)} = replace(${q(c.name)}, ?, ?) WHERE instr(${q(c.name)}, ?) > 0 AND instr(${q(c.name)}, ?) = 0`,
              )
              .run(from, dest, from, to.root).changes,
          );
        }
      }
    }
    db.exec('COMMIT');
    return changed;
  } finally {
    db.close();
  }
}

/**
 * Absolute paths named in a store that lie outside root (string values that
 * start with "/" and contain no whitespace). Used to prove the fence.
 * @param {string} dbPath
 * @param {string} root
 * @returns {string[]}
 */
export function pathsOutside(dbPath, root) {
  const db = new DatabaseSync(dbPath, { readOnly: true }); // db-open-allowed: throwaway benchmark copy, never a live store
  try {
    const out = [];
    for (const { name: t } of db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%'",
      )
      .all()) {
      const stmt = db.prepare(`SELECT * FROM "${t.replaceAll('"', '""')}"`);
      stmt.setReadBigInts(true);
      for (const row of stmt.iterate()) {
        for (const v of Object.values(row)) {
          if (typeof v === 'string' && /^\/\S+$/.test(v) && relative(root, v).startsWith('..'))
            out.push(v);
        }
      }
    }
    return out;
  } finally {
    db.close();
  }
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
 * @param {'user' | 'node' | 'traced' | 'profile'} mode
 * @param {string[]} args
 * @param {{ cli: string, sandbox: { root: string, home: string, project: string }, env: NodeJS.ProcessEnv, tracer: string, shim: string, n: number }} ctx
 */
function runOnce(mode, args, ctx) {
  const shimRun = mode === 'user' || mode === 'node';
  const entry = join(ctx.cli, shimRun ? 'bin/cleo.js' : 'dist/cli/index.js');
  const traceOut = join(ctx.sandbox.root, 'trace-' + ctx.n + '.json');
  const profDir = join(ctx.sandbox.root, 'prof-' + ctx.n);
  const nodeArgs = shimRun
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
  // T15072: "user" execs the entry itself, so its shebang (or launcher) decides.
  const direct = mode === 'user' && process.platform !== 'win32';
  const child = spawnSync(
    direct ? entry : process.execPath,
    direct ? args : [...nodeArgs, ...args],
    {
      cwd: ctx.sandbox.project,
      encoding: 'utf8',
      timeout: 180_000,
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...ctx.env,
        CLEO_BENCH_TRACE_OUT: traceOut,
        CLEO_BENCH_SHIM: pathToFileURL(ctx.shim).href,
      },
    },
  );
  const wallMs = performance.now() - t0;
  const ok = child.status === 0;
  if (shimRun) {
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
  return { exit: child.status, ...splitPhases(t, wallMs) };
}

/**
 * Split one traced run into phases. startup ends at the first SQLite open;
 * open is constructor time plus open-class SQL; query is the other SQL
 * (statement calls and iterator steps); work is the in-process remainder;
 * outside is wall time not spent in the process (spawn, exit teardown).
 * @param {{ exitAt: number, firstOpenAt: number | null, opens: { path: string, ms: number }[], openSqlMs: number, querySqlMs: number, modules: [string, number][], maxRssMb: number, sql: object[] }} t
 * @param {number} wallMs
 */
export function splitPhases(t, wallMs) {
  const inProc = t.exitAt;
  const startup = t.firstOpenAt ?? inProc;
  const open = t.opens.reduce((s, o) => s + o.ms, 0) + t.openSqlMs;
  const query = t.querySqlMs;
  const afterOpen = t.firstOpenAt === null ? [] : t.modules.filter(([, at]) => at >= t.firstOpenAt);
  return {
    wallMs,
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
  const env = sandboxEnv(sandbox);
  const tracer = join(sandbox.root, 'tracer.mjs');
  const shim = join(sandbox.root, 'sqlite-shim.mjs');
  let n = 0;
  const ctx = () => ({ cli, sandbox, env, tracer, shim, n: n++ });
  const commands = HOT_COMMANDS.filter((c) => !opts.only || opts.only.includes(c.name));
  const results = [];
  const floor = [];
  let version;
  let sessionId;
  try {
    writeFileSync(tracer, TRACER_SOURCE);
    writeFileSync(shim, SHIM_SOURCE);
    version = JSON.parse(
      spawnSync(process.execPath, [join(cli, 'bin/cleo.js'), '--version'], {
        encoding: 'utf8',
        env,
      }).stdout,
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
        // A copied store holds other agents' live sessions: start our own beside them.
        '--agent',
        'hot-commands-bench',
      ],
      { cwd: sandbox.project, encoding: 'utf8', env, timeout: 180_000 },
    );
    sessionId = /"(ses_[0-9a-z_]+)"/.exec(ses.stdout)?.[1];
    if (!sessionId)
      throw new Error('session start failed in the sandbox: ' + ses.stdout.slice(0, 400));
    if (sessionId) env.CLEO_SESSION_ID = sessionId;
    // The floor no CLI change can beat: spawning node and exiting.
    for (let i = 0; i < opts.runs; i++) {
      const t0 = performance.now();
      spawnSync(process.execPath, ['-e', ''], { env });
      floor.push(performance.now() - t0);
    }
    for (const cmd of commands) {
      const args = cmd.args.map((a) => a.replace('{task}', opts.task).replace('{doc}', opts.doc));
      process.stderr.write('  ' + cmd.name + ': cleo ' + args.join(' ') + '\n');
      runOnce('user', args, ctx()); // warm-up: page cache, first-run migrations
      const user = [];
      const viaNode = [];
      const traced = [];
      for (let i = 0; i < opts.runs; i++) {
        // Alternate the order so drift in machine load hits both paths alike.
        const pair = i % 2 ? ['node', 'user'] : ['user', 'node'];
        for (const m of pair) (m === 'user' ? user : viaNode).push(runOnce(m, args, ctx()));
      }
      for (let i = 0; i < opts.runs; i++) traced.push(runOnce('traced', args, ctx()));
      const hot = runOnce('profile', args, ctx());
      const last = traced[traced.length - 1];
      const col = (k) => summarize(traced.map((r) => r[k]));
      results.push({
        name: cmd.name,
        args,
        exitCodes: [...new Set([...user, ...viaNode].map((r) => r.exit))],
        failure: [...user, ...viaNode].find((r) => !r.ok)?.failure || undefined,
        userWall: summarize(user.map((r) => r.wallMs)),
        nodeWall: summarize(viaNode.map((r) => r.wallMs)),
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
      globalPathsFenced: sandbox.pathsRewritten,
    },
    notes: [
      'query includes every StatementSync call and every iterate() step (rows consumed lazily)',
      'work includes the JS side of the store open pass; see hottestFunctions',
    ],
    commands: results,
  };
}

/** Print a compact table of p50/p95 per phase to stderr. */
function printTable(report) {
  const f = (s) => s.p50.toFixed(0).padStart(6) + '/' + s.p95.toFixed(0).padEnd(6);
  process.stderr.write(
    '\ncommand         user p50/p95  node p50/p95  startup       open          query         work          modules\n',
  );
  for (const c of report.commands) {
    process.stderr.write(
      c.name.padEnd(15) +
        f(c.userWall) +
        ' ' +
        f(c.nodeWall) +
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
