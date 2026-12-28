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
 *     [--task T15058] [--doc arch-gates-rationale] [--memory D001] [--only show,find] \
 *     [--out report.json] [--keep] [--warm [--warm-client <native client>]]
 *
 * --warm (T15090) measures the warm daemon prototype instead of the traced
 * phases: it starts `<cli>/bin/warm-daemon.js` on the sandbox, then
 * for the supported read commands times the direct path, the Node client
 * (`bin/cleo.js` with CLEO_WARM=1) and, with --warm-client, the native client
 * (crates/cleo-warm-client). It checks each warm result against the direct
 * one (exit code, stderr, and stdout but for the envelope's per-call fields),
 * that the daemon's own count shows it answered, that a warm read sees a write another
 * process just made, and that the clients fall back to the direct path once
 * the daemon is gone.
 *
 * --cli defaults to the installed package that \`cleo\` on PATH resolves to.
 * The report (JSON) goes to stdout or --out; progress goes to stderr.
 *
 * @task T15058
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isWarmCommand } from '../../packages/cleo/bin/warm-commands.js';

const REPO_ROOT = resolve(import.meta.dirname, '../..');

/**
 * The hot commands. {task}, {doc} and {memory} are replaced from --task / --doc / --memory.
 * @type {{ name: string, args: string[] }[]}
 */
export const HOT_COMMANDS = [
  { name: 'version', args: ['--version'] },
  { name: 'help', args: ['--help'] },
  { name: 'list', args: ['list', '--limit', '5'] },
  { name: 'show', args: ['show', '{task}'] },
  { name: 'find', args: ['find', 'benchmark'] },
  { name: 'next', args: ['next'] },
  { name: 'current', args: ['current'] },
  { name: 'resume', args: ['resume'] },
  { name: 'briefing', args: ['briefing'] },
  { name: 'session-status', args: ['session', 'status'] },
  { name: 'worktree-list', args: ['worktree', 'list'] },
  { name: 'done-plan', args: ['done', '{task}', '--plan'] },
  { name: 'docs-fetch', args: ['docs', 'fetch', '{doc}'] },
  { name: 'memory-find', args: ['memory', 'find', 'benchmark'] },
  // The slow case: every match, and a question reads all lessons of both stores.
  { name: 'memory-find-all', args: ['memory', 'find', 'how do we run tests', '--limit', '0'] },
  { name: 'memory-fetch', args: ['memory', 'fetch', '{memory}'] },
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
function cloneFile(src, dst, nativeClone) {
  mkdirSync(dirname(dst), { recursive: true });
  // Node can make a full copy despite COPYFILE_FICLONE on APFS. macOS cp
  // requests clonefile directly. Never hard-link a writable store.
  if (nativeClone && spawnSync('/bin/cp', ['-c', resolve(src), dst]).status === 0) return;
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
    if (key.startsWith('CLEO_') || key.startsWith('CLAUDE_') || key.startsWith('GIT_'))
      delete env[key];
  }
  delete env.NODE_OPTIONS;
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    CLEO_HOME: join(home, '.cleo'),
    CLEO_WARM: '0',
    CLEO_WARM_AUTOSTART: '0',
    TMPDIR: join(root, 'tmp'),
    GIT_CEILING_DIRECTORIES: root,
    GIT_CONFIG_NOSYSTEM: '1',
    CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1',
    LOG_LEVEL: 'silent',
    CLEO_LOG_LEVEL: 'silent',
  };
}

/**
 * Stage exactly one private copy. Reflinks are an optimization, never a space
 * guarantee. Charge every byte even on a volume that currently supports them.
 * @param {string} snapshot
 * @param {string | undefined} blobs
 * @param {{ realHome?: string, repoRoot?: string, inlineEnd?: boolean,
 *   space?: typeof statfsSync }} [opts] - space is injectable for pressure tests
 */
export function buildSandbox(snapshot, blobs, opts = {}) {
  const realHome = opts.realHome ?? homedir();
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const projectDb = snapshotFile(snapshot, 'cleo.db.snapshot-');
  if (!projectDb)
    throw new Error(
      'no cleo.db.snapshot-* in ' + snapshot + ': run cleo backup add --destination <dir> --global',
    );
  const root = mkdtempSync(join(tmpdir(), 'cleo-hot-bench-'));
  try {
    return populateSandbox(
      realpathSync(root),
      snapshot,
      projectDb,
      blobs,
      realHome,
      repoRoot,
      opts,
    );
  } catch (error) {
    // The caller cannot clean up a root it never received, even with --keep.
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Build a volume check shared by automatic backups and later staging.
 * @param {string} root Destination on the volume to measure.
 * @param {number} copyBytes Size of all inputs.
 * @param {number} databaseBytes Size of the stores including any active WAL.
 * @param {{inlineEnd?: boolean,space?:typeof statfsSync}} opts Optional test probe and end mode.
 * @returns A check that re-reads the free space at each write boundary.
 */
export function createSpaceCheck(root, copyBytes, databaseBytes, opts) {
  // Allow for setup and journal writes. An inline session-end rehearsal also
  // needs space for VACUUM output, its scratch file and a potential full WAL.
  const reserveBytes = 64 * 1024 * 1024 + (opts.inlineEnd ? 3 * databaseBytes : 0);
  return (phase, stagingBytes = 0) => {
    const { bavail, bsize } = (opts.space ?? statfsSync)(root);
    const availableBytes = bavail * bsize;
    const requiredBytes = reserveBytes + stagingBytes;
    const details = { phase, availableBytes, requiredBytes, copyBytes, databaseBytes };
    if (availableBytes < requiredBytes) {
      const code = 'E_SANDBOX_DISK_SPACE';
      throw Object.assign(new Error(JSON.stringify({ code, ...details })), { code, ...details });
    }
    return details;
  };
}

function populateSandbox(root, snapshot, projectDb, blobs, realHome, repoRoot, opts) {
  const home = join(root, 'home');
  const project = join(root, 'project');
  const dotCleo = join(project, '.cleo');
  const files = [[projectDb, join(dotCleo, 'cleo.db')]];
  const globalDb = snapshotFile(join(snapshot, 'global'), 'cleo.db.snapshot-');
  const globalCopy = join(home, '.cleo', 'cleo.db');
  if (globalDb) files.push([globalDb, globalCopy]);
  const extras = [
    ['config.json.snapshot-', 'config.json'],
    ['project-info.json.snapshot-', 'project-info.json'],
    ['blobs.manifest.db.snapshot-', 'blobs/manifest.db'],
    ['attachments.index.db.snapshot-', 'attachments/index.db'],
  ];
  for (const [prefix, dest] of extras) {
    const f = snapshotFile(snapshot, prefix);
    if (f) files.push([f, join(dotCleo, dest)]);
  }
  // Identity files are tracked in git: take them from this checkout.
  for (const f of ['project.json', 'project-id', 'project-context.json']) {
    const src = join(repoRoot, '.cleo', f);
    if (existsSync(src)) files.push([src, join(dotCleo, f)]);
  }
  let blobsCopied = 0;
  const listing = snapshotFile(snapshot, 'docs-bytes.json.snapshot-');
  if (blobs && listing) {
    for (const f of JSON.parse(readFileSync(listing, 'utf8')).files ?? []) {
      if (
        !/^(?:blobs\/blobs|attachments)\//.test(f.path) ||
        f.path.includes('\\') ||
        f.path.split('/').includes('..')
      )
        throw new Error('Invalid document path in snapshot');
      const src = join(blobs, f.path.split('/').pop());
      if (!existsSync(src)) continue;
      files.push([src, join(dotCleo, f.path)]);
      blobsCopied++;
    }
  }
  let copyBytes = 0;
  let databaseBytes = 0;
  const volume = statSync(root).dev;
  const plan = files.map(([src, dst]) => {
    const { size, dev } = statSync(src);
    copyBytes += size;
    if (dst.endsWith('.db')) databaseBytes += size;
    // Keep the many small document blobs in process.
    return {
      src,
      dst,
      nativeClone: process.platform === 'darwin' && volume === dev && size >= 16 * 1024 * 1024,
    };
  });
  const checkSpace = createSpaceCheck(root, copyBytes, databaseBytes, opts);
  // A cold first open can write a migration snapshot and the legacy
  // pre-Cleo backup before the writer even starts the end transaction.
  const migrationBytes = 2 * databaseBytes;
  checkSpace('before-copy', copyBytes + migrationBytes);
  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, 'tmp'), { recursive: true });
  const git = (args) => {
    const result = spawnSync('git', args, { cwd: root, env: sandboxEnv({ root, home }) });
    if (result.status !== 0)
      throw result.error ?? new Error('Failed to prepare sandbox git checkout');
  };
  git(['init', '-q', project]);
  git([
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
  for (const { src, dst, nativeClone } of plan) cloneFile(src, dst, nativeClone);
  checkSpace('after-copy', migrationBytes);
  const pathsRewritten = globalDb
    ? fenceGlobalPaths(globalCopy, readProjectId(dotCleo), { root, project, home, realHome })
    : 0;
  return { root, home, project, blobsCopied, pathsRewritten, copyBytes, checkSpace };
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
export function resolveCli(cli) {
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

/** Failing warm commands whose envelope, stderr and exit code must match the direct path. */
const WARM_ERROR_CASES = [
  ['show', 'T99999'],
  ['show', 'T99999999'],
  ['show', '{task}', '--field', '/data/no/such/pointer'],
  ['show'],
  ['current', '--output', 'bogus'],
];

/** Terminal and harness variables that would bind a session ahead of the test terminal's. */
const TERMINAL_ENV = [
  'CLEO_AGENT_ID',
  'CODEX_THREAD_ID',
  'GEMINI_SESSION_ID',
  'CURSOR_CONVERSATION_ID',
  'KIMI_CODE_SESSION_ID',
  'OPENCODE_SESSION_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
  'TMUX_PANE',
  'TMUX',
  'ZELLIJ_PANE_ID',
  'ZELLIJ_SESSION_NAME',
  'WEZTERM_PANE',
  'WEZTERM_UNIX_SOCKET',
  'WT_SESSION',
  'ITERM_SESSION_ID',
  'TERM_SESSION_ID',
  'KITTY_WINDOW_ID',
  'KITTY_PID',
  'GNOME_TERMINAL_SCREEN',
  'KONSOLE_DBUS_SESSION',
  'KONSOLE_DBUS_SERVICE',
  'GITHUB_RUN_ID',
  'GITHUB_RUN_ATTEMPT',
  'GITHUB_JOB',
  'CI_JOB_ID',
  'SSH_TTY',
  'SSH_CONNECTION',
];

/**
 * Flatten a JSON value to JSON-pointer -> scalar.
 * @param {unknown} value
 * @param {string} [at]
 * @param {Map<string, unknown>} [out]
 * @returns {Map<string, unknown>}
 */
export function flattenJson(value, at = '', out = new Map()) {
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) flattenJson(v, at + '/' + k, out);
    if (Object.keys(value).length === 0) out.set(at, Array.isArray(value) ? '[]' : '{}');
  } else out.set(at, value);
  return out;
}

/** The only fields two runs of one read may differ in. */
const PER_CALL_FIELDS = [
  '/meta/requestId',
  '/meta/timestamp',
  '/meta/duration_ms',
  '/data/knowledgeCoverage/assessedAt',
];

/**
 * Pointers other than the per-call fields whose values differ between two
 * outputs; null when either is not one JSON value.
 * @param {string} a
 * @param {string} b
 * @returns {string[] | null}
 */
export function differingPointers(a, b) {
  let fa;
  let fb;
  try {
    fa = flattenJson(JSON.parse(a));
    fb = flattenJson(JSON.parse(b));
  } catch {
    return null;
  }
  const keys = new Set([...fa.keys(), ...fb.keys()]);
  return [...keys].filter((k) => !PER_CALL_FIELDS.includes(k) && fa.get(k) !== fb.get(k)).sort();
}

/**
 * Whether a warm run's stdout equals a direct run's once the per-call
 * fields are masked; byte equality when the output is not JSON.
 * @param {string} direct
 * @param {string} warm
 * @returns {boolean}
 */
export function sameEnvelope(direct, warm) {
  if (direct === warm) return true;
  const mask = (s) => {
    const parsed = JSON.parse(s);
    for (const p of PER_CALL_FIELDS) {
      const parts = p.split('/').slice(1);
      let node = parsed;
      for (const part of parts.slice(0, -1)) node = node?.[part];
      if (node && typeof node === 'object' && parts.at(-1) in node)
        node[parts.at(-1)] = '<per call>';
    }
    return JSON.stringify(parsed);
  };
  try {
    return mask(direct) === mask(warm);
  } catch {
    return false;
  }
}

/**
 * Spawn one command and capture it.
 * @param {string[]} argv - executable and arguments
 * @param {{ cwd: string, env: NodeJS.ProcessEnv }} opts
 */
function capture(argv, opts) {
  const t0 = performance.now();
  const r = spawnSync(argv[0], argv.slice(1), {
    cwd: opts.cwd,
    env: opts.env,
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { wallMs: performance.now() - t0, exit: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * Warm daemon measurements (T15090): direct vs Node client vs native client,
 * envelope identity, failing commands (envelope, stderr and exit code equal to
 * the direct path's, and the daemon still serving afterwards), implicit
 * session binding for two callers in different terminals (no
 * CLEO_SESSION_ID), a read after another process's write, a clean SIGTERM,
 * and fallback.
 * @param {{ cli: string, sandbox: { root: string, home: string, project: string }, env: NodeJS.ProcessEnv, runs: number, task: string, client?: string, commands: { name: string, args: string[] }[] }} o
 */
function runWarm(o) {
  // Otherwise every process makes its own, and two direct runs differ in it.
  o = { ...o, env: { ...o.env, CLEO_EXECUTION_SESSION_ID: 'hot-commands-bench' } };
  const node = process.execPath;
  const bin = join(o.cli, 'bin/cleo.js');
  const opts = { cwd: o.sandbox.project, env: o.env };
  const warmEnv = { cwd: o.sandbox.project, env: { ...o.env, CLEO_WARM: '1' } };
  // The sandbox env sets CLEO_WARM=0, and by default the client answers `show` by itself.
  const nativeVars = { CLEO_WARM: '1', CLEO_NATIVE: '0', CLEO_WARM_DIRECT: join(o.cli, 'bin') };
  const nativeEnv = { cwd: o.sandbox.project, env: { ...o.env, ...nativeVars } };
  const daemonLog = join(o.sandbox.root, 'warm-daemon.log');
  const daemon = spawn(
    node,
    [
      '--max-old-space-size=1536',
      '--disable-warning=ExperimentalWarning',
      join(o.cli, 'bin/warm-daemon.js'),
    ],
    { cwd: o.sandbox.root, env: o.env, stdio: ['ignore', 'ignore', openSync(daemonLog, 'w')] },
  );
  const results = [];
  const runDir = join(o.env.CLEO_HOME, 'run');
  let served = 0;
  /** How many of the last `sent` requests the daemon answered. It counts just after each reply. */
  const answered = (sent) => {
    const state = join(
      runDir,
      readdirSync(runDir).find((f) => /^warm-[0-9a-f]+\.json$/.test(f)),
    );
    const before = served;
    for (let i = 0; i < 250 && served < before + sent; i++) {
      if (i) spawnSync('sleep', ['0.02']);
      served = JSON.parse(readFileSync(state, 'utf8')).served;
    }
    return served - before;
  };
  try {
    const deadline = Date.now() + 60_000;
    while (!readFileSync(daemonLog, 'utf8').includes('"ready"')) {
      if (daemon.exitCode !== null || Date.now() > deadline)
        throw new Error(
          'warm daemon did not start: ' + readFileSync(daemonLog, 'utf8').slice(-600),
        );
      spawnSync('sleep', ['0.1']);
    }
    for (const cmd of o.commands.filter((c) => isWarmCommand(c.args))) {
      process.stderr.write('  warm ' + cmd.name + ': cleo ' + cmd.args.join(' ') + '\n');
      const d1 = capture([node, bin, ...cmd.args], opts);
      capture([node, bin, ...cmd.args], warmEnv); // warm-up: first request loads the command
      const direct = [];
      const viaNode = [];
      const viaNative = [];
      let daemonRssMb = 0;
      for (let i = 0; i < o.runs; i++) {
        direct.push(capture([node, bin, ...cmd.args], opts));
        viaNode.push(capture([node, bin, ...cmd.args], warmEnv));
        if (o.client) viaNative.push(capture([o.client, ...cmd.args], nativeEnv));
        const ps = spawnSync('ps', ['-o', 'rss=', '-p', String(daemon.pid)], { encoding: 'utf8' });
        daemonRssMb = Math.max(daemonRssMb, Math.round(Number(ps.stdout) / 1024));
      }
      const same = (r) =>
        r.exit === d1.exit && r.stderr === d1.stderr && sameEnvelope(d1.stdout, r.stdout);
      const sent = 1 + viaNode.length + viaNative.length;
      const count = answered(sent);
      const warm = count === sent; // a fallback is a direct run: no warm time to report
      const differs = [...viaNode, ...viaNative].find((r) => !same(r));
      results.push({
        name: cmd.name,
        args: cmd.args,
        exit: d1.exit,
        answered: count + '/' + sent,
        direct: summarize(direct.map((r) => r.wallMs)),
        node: warm ? summarize(viaNode.map((r) => r.wallMs)) : null,
        native: warm && o.client ? summarize(viaNative.map((r) => r.wallMs)) : null,
        // The highest seen after a request, not within one.
        daemonRssMb,
        identical: warm && !differs,
        mismatch: differs && {
          fields: differingPointers(d1.stdout, differs.stdout),
          stdout: differs.stdout.slice(0, 400),
        },
      });
    }
    // Failing commands: same envelope, stderr and exit code as the direct path,
    // and the daemon survives each of them.
    const errors = [];
    for (const raw of WARM_ERROR_CASES) {
      const args = raw.map((a) => a.replace('{task}', o.task));
      const d1 = capture([node, bin, ...args], opts);
      const runs = [capture([node, bin, ...args], warmEnv)];
      if (o.client) runs.push(capture([o.client, ...args], nativeEnv));
      errors.push({
        args,
        exit: d1.exit,
        code: /"codeName":"([A-Z_]+)"/.exec(d1.stdout + d1.stderr)?.[1] ?? null,
        identical:
          answered(runs.length) === runs.length &&
          runs.every(
            (r) =>
              r.exit === d1.exit && r.stderr === d1.stderr && sameEnvelope(d1.stdout, r.stdout),
          ),
        daemonAlive: daemon.exitCode === null,
      });
    }
    // Implicit binding, no CLEO_SESSION_ID: each terminal (its own
    // TERM_SESSION_ID and agent id, as two agents in two tabs) resolves its own
    // session, the same one through the daemon as on the direct path. The
    // agent id keeps the two apart under the one bench process they share.
    const identity = [];
    for (const terminal of ['warm-bench-A', 'warm-bench-B']) {
      const env = { ...o.env };
      delete env.CLEO_SESSION_ID;
      for (const key of TERMINAL_ENV) delete env[key];
      Object.assign(env, { TERM_SESSION_ID: terminal, CLEO_AGENT_ID: terminal });
      const t = { cwd: o.sandbox.project, env };
      const started = capture(
        [
          node,
          bin,
          'session',
          'start',
          '--scope',
          'global',
          '--name',
          terminal,
          '--agent',
          terminal,
        ],
        t,
      );
      const session = /"(ses_[0-9a-z_]+)"/.exec(started.stdout)?.[1] ?? null;
      const bound = (r) => /"sessionId":"(ses_[0-9a-z_]+)"/.exec(r.stdout)?.[1] ?? null;
      const direct = bound(capture([node, bin, 'current'], t));
      const viaNode = bound(
        capture([node, bin, 'current'], { cwd: t.cwd, env: { ...env, CLEO_WARM: '1' } }),
      );
      const viaNative = o.client
        ? bound(
            capture([o.client, 'current'], {
              cwd: t.cwd,
              env: { ...env, ...nativeVars },
            }),
          )
        : direct;
      identity.push({
        terminal,
        session,
        direct,
        node: viaNode,
        native: viaNative,
        ok: session !== null && direct === session && viaNode === session && viaNative === session,
      });
    }
    if (identity.length === 2 && identity[0].session === identity[1].session)
      identity.forEach((i) => {
        i.ok = false;
      });
    // A write by another process is visible to the next warm read: show, and
    // find, whose task rows the daemon keeps between requests (T15095).
    const show = ['show', o.task, '--field', '/data/task/title'];
    const before = capture([node, bin, ...show], warmEnv).stdout.trim();
    const probe = 'warmprobe' + Date.now();
    const findProbe = ['find', probe];
    const foundBefore = capture([node, bin, ...findProbe], warmEnv).stdout.includes(o.task);
    const upd = capture([node, bin, 'update', o.task, '--title', probe], opts);
    const after = capture([node, bin, ...show], warmEnv).stdout.trim();
    const foundAfter = capture([node, bin, ...findProbe], warmEnv).stdout.includes(o.task);
    capture([node, bin, 'update', o.task, '--title', before], opts);
    const freshAfterWrite = {
      updateExit: upd.exit,
      before,
      after,
      foundBefore,
      foundAfter,
      fresh: after === probe && !foundBefore && foundAfter,
    };
    // Fallback: with the daemon gone, both clients still answer, on the direct path.
    const aliveBeforeSigterm = daemon.exitCode === null;
    daemon.kill('SIGTERM');
    spawnSync('sleep', ['1']);
    // The daemon's own SIGTERM handler ran (an error path that stripped it
    // would leave the default action: no "closing" line).
    const sigterm = {
      aliveBeforeSigterm,
      handled: readFileSync(daemonLog, 'utf8').includes('closing: SIGTERM'),
      exit: daemon.exitCode,
    };
    const args = ['show', o.task];
    const ref = capture([node, bin, ...args], opts);
    const fb = [capture([node, bin, ...args], warmEnv)];
    if (o.client) fb.push(capture([o.client, ...args], nativeEnv));
    const fallback = fb.map((r) => ({
      exit: r.exit,
      identical: r.exit === ref.exit && sameEnvelope(ref.stdout, r.stdout),
      wallMs: Math.round(r.wallMs),
    }));
    return { commands: results, errors, identity, freshAfterWrite, sigterm, fallback };
  } finally {
    if (daemon.exitCode === null) daemon.kill('SIGTERM');
  }
}

/**
 * Benchmark every selected hot command.
 * @param {{ snapshot: string, blobs?: string, cli?: string, runs: number, task: string, doc: string, memory: string, only?: string[], keep: boolean, warm?: boolean, warmClient?: string }} opts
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
  let warm = null;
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
    const resolved = commands.map((c) => ({
      ...c,
      args: c.args.map((a) =>
        a.replace('{task}', opts.task).replace('{doc}', opts.doc).replace('{memory}', opts.memory),
      ),
    }));
    if (opts.warm)
      warm = runWarm({
        cli,
        sandbox,
        env,
        runs: opts.runs,
        task: opts.task,
        client: opts.warmClient,
        commands: resolved,
      });
    for (const cmd of opts.warm ? [] : commands) {
      const args = cmd.args.map((a) =>
        a.replace('{task}', opts.task).replace('{doc}', opts.doc).replace('{memory}', opts.memory),
      );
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
    ...(warm ? { warm } : {}),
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

/** Print the warm comparison (p50/p95 ms) to stderr. */
function printWarmTable(warm) {
  const f = (s) =>
    s ? s.p50.toFixed(0).padStart(6) + '/' + s.p95.toFixed(0).padEnd(6) : '     -/-     ';
  process.stderr.write(
    '\ncommand         direct        node client   native client identical answered daemon MB\n',
  );
  for (const c of warm.commands)
    process.stderr.write(
      c.name.padEnd(15) +
        f(c.direct) +
        ' ' +
        f(c.node) +
        ' ' +
        f(c.native) +
        ' ' +
        c.identical +
        ' ' +
        c.answered +
        ' ' +
        c.daemonRssMb +
        '\n',
    );
  for (const e of warm.errors)
    process.stderr.write(
      'error ' +
        e.args.join(' ').padEnd(48) +
        ' exit ' +
        e.exit +
        ' ' +
        (e.code ?? '-') +
        ' identical ' +
        e.identical +
        ' daemon alive ' +
        e.daemonAlive +
        '\n',
    );
  for (const i of warm.identity)
    process.stderr.write(
      'implicit ' +
        i.terminal +
        ': session ' +
        i.session +
        ' direct ' +
        i.direct +
        ' node ' +
        i.node +
        ' native ' +
        i.native +
        ' ok ' +
        i.ok +
        '\n',
    );
  process.stderr.write('sigterm: ' + JSON.stringify(warm.sigterm) + '\n');
  process.stderr.write(
    'fresh after write: ' +
      warm.freshAfterWrite.fresh +
      '; fallback: ' +
      JSON.stringify(warm.fallback) +
      '\n',
  );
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
      memory: { type: 'string', default: 'D001' },
      only: { type: 'string' },
      out: { type: 'string' },
      keep: { type: 'boolean', default: false },
      warm: { type: 'boolean', default: false },
      'warm-client': { type: 'string' },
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
    memory: values.memory,
    only: values.only?.split(','),
    keep: values.keep,
    warm: values.warm,
    warmClient: values['warm-client'] ? resolve(values['warm-client']) : undefined,
  });
  printTable(report);
  if (report.warm) printWarmTable(report.warm);
  const json = JSON.stringify(report, null, 2) + '\n';
  if (values.out) writeFileSync(values.out, json);
  else process.stdout.write(json);
}
