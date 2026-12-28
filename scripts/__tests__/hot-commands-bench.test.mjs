/** Pure helpers of the hot-commands benchmark (T15058). */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSandbox,
  hottestFiles,
  pathsOutside,
  percentile,
  SHIM_SOURCE,
  sameEnvelope,
  sandboxEnv,
  splitPhases,
  summarize,
  TRACER_SOURCE,
} from '../bench/hot-commands.mjs';

const cleanup = [];
afterEach(() => {
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = (p) => {
  const d = mkdtempSync(join(tmpdir(), p));
  cleanup.push(d);
  return d;
};
/** A db file with the given DDL and rows (test fixture only). */
const makeDb = (path, sql) => {
  const db = new DatabaseSync(path); // db-open-allowed: test fixture
  db.exec(sql);
  db.close();
};
const inside = (root, p) => !relative(root, p).startsWith('..');

describe('hot-commands bench helpers', () => {
  it('interpolates percentiles over sorted samples', () => {
    expect(percentile([10, 20, 30, 40], 0.5)).toBe(25);
    expect(percentile([], 0.95)).toBe(0);
    expect(summarize([40, 10, 30, 20])).toEqual({ p50: 25, p95: 38.5 });
  });

  it('masks only the per-call fields when it compares two answers', () => {
    const answer = (requestId, hit) =>
      JSON.stringify({ data: { results: [{ id: hit }] }, meta: { requestId } });
    expect(sameEnvelope(answer('a', 'O-1'), answer('b', 'O-1'))).toBe(true);
    expect(sameEnvelope(answer('a', 'O-1'), answer('b', 'O-2'))).toBe(false);
    expect(sameEnvelope('T1\n', 'T2\n')).toBe(false);
  });

  it('attributes profile self time to files, functions, the module loader and GC', () => {
    const frame = (url, functionName, lineNumber = 0) => ({ url, functionName, lineNumber });
    const profile = {
      nodes: [
        { id: 1, callFrame: frame('', '(root)') },
        {
          id: 2,
          callFrame: frame('file:///x/node_modules/@cleocode/core/dist/store/a.js', 'open', 9),
        },
        { id: 3, callFrame: frame('node:internal/modules/esm/utils', 'compileSourceTextModule') },
        { id: 4, callFrame: frame('', '(garbage collector)') },
      ],
      samples: [2, 2, 3, 4],
      // timeDeltas[i + 1] belongs to samples[i] (microseconds).
      timeDeltas: [0, 1000, 1000, 1500, 500],
    };
    const r = hottestFiles(profile);
    expect(r.files[0]).toEqual({ file: '@cleocode/core/dist/store/a.js', ms: 2 });
    expect(r.functions[0]).toEqual({ fn: '@cleocode/core/dist/store/a.js:10 open', ms: 2 });
    expect(r.moduleLoaderMs).toBe(1.5);
    expect(r.gcMs).toBe(0.5);
  });
});

describe('hot-commands bench isolation', () => {
  it.each([
    'before-copy',
    'after-copy',
  ])('refuses disk pressure %s and cleans only its copy', (phase) => {
    const snap = tempDir('hc-external-');
    const repo = tempDir('hc-source-');
    const src = join(snap, 'cleo.db.snapshot-1');
    const global = join(snap, 'global', 'cleo.db.snapshot-1');
    mkdirSync(join(snap, 'global'));
    writeFileSync(src, 'project');
    writeFileSync(global, 'global');
    writeFileSync(join(snap, 'config.json.snapshot-1'), '{}');
    let root;
    let calls = 0;
    const space = (dir) => {
      root = dir;
      calls++;
      const copied = existsSync(join(dir, 'project', '.cleo', 'cleo.db'));
      expect(copied).toBe(calls === 2);
      return { bavail: phase === 'after-copy' && !copied ? 1e9 : 1, bsize: 2 };
    };
    expect(() => buildSandbox(snap, undefined, { repoRoot: repo, inlineEnd: true, space })).toThrow(
      expect.objectContaining({
        code: 'E_SANDBOX_DISK_SPACE',
        phase,
        copyBytes: 15,
        databaseBytes: 13,
        requiredBytes: 64 * 1024 * 1024 + 65 + (phase === 'before-copy' ? 15 : 0),
        availableBytes: 2,
      }),
    );
    expect(calls).toBe(phase === 'before-copy' ? 1 : 2);
    expect(existsSync(root)).toBe(false);
    expect(readFileSync(src, 'utf8')).toBe('project');
    expect(readFileSync(global, 'utf8')).toBe('global');
    expect(existsSync(repo)).toBe(true);
  });

  it('reserves both migration backups on an ordinary cold open without inline end', () => {
    const snap = tempDir('hc-cold-');
    const mib = 1024 * 1024;
    const original = join(snap, 'cleo.db.snapshot-1');
    writeFileSync(original, Buffer.alloc(32 * mib, 7));
    let root;
    const space = (dir) => {
      root = dir;
      return { bavail: 96, bsize: mib };
    };
    expect(() => buildSandbox(snap, undefined, { repoRoot: snap, space })).toThrow(
      expect.objectContaining({
        code: 'E_SANDBOX_DISK_SPACE',
        phase: 'before-copy',
        availableBytes: 96 * mib,
        requiredBytes: 160 * mib,
      }),
    );
    expect(root).toBeDefined();
    expect(existsSync(root)).toBe(false);
    expect(existsSync(original)).toBe(true);
  });

  it('keeps a large same-volume copy independent of the source backup', () => {
    const snap = tempDir('hc-large-');
    const original = join(snap, 'cleo.db.snapshot-1');
    const bytes = Buffer.alloc(16 * 1024 * 1024, 7);
    writeFileSync(original, bytes);
    const copy = buildSandbox(snap, undefined, { repoRoot: snap });
    cleanup.push(copy.root);
    const staged = join(copy.project, '.cleo', 'cleo.db');
    expect(readFileSync(staged).equals(bytes)).toBe(true);
    writeFileSync(staged, 'changed');
    expect(readFileSync(original).equals(bytes)).toBe(true);
  });

  it('rechecks headroom before an inline end and counts only staged blob bytes', () => {
    const snap = tempDir('hc-input-');
    const blobs = tempDir('hc-blobs-');
    writeFileSync(join(snap, 'cleo.db.snapshot-1'), 'project');
    writeFileSync(join(blobs, 'kept'), 'bytes');
    writeFileSync(
      join(snap, 'docs-bytes.json.snapshot-1'),
      JSON.stringify({
        files: [{ path: 'blobs/blobs/kept' }, { path: 'blobs/blobs/absent' }],
      }),
    );
    let bavail = 1e9;
    const copy = buildSandbox(snap, blobs, {
      inlineEnd: true,
      repoRoot: snap,
      space: () => ({ bavail, bsize: 1 }),
    });
    cleanup.push(copy.root);
    expect(copy.blobsCopied).toBe(1);
    const ready = copy.checkSpace('before-end');
    expect(ready).toMatchObject({ copyBytes: 12, databaseBytes: 7 });
    bavail = ready.requiredBytes;
    expect(copy.checkSpace('before-end').availableBytes).toBe(bavail);
    bavail--;
    expect(() => copy.checkSpace('before-end')).toThrow(
      expect.objectContaining({ code: 'E_SANDBOX_DISK_SPACE', phase: 'before-end' }),
    );
    expect(readFileSync(join(blobs, 'kept'), 'utf8')).toBe('bytes');
  });

  it('cleans a partially staged copy on a non-space failure', () => {
    const snap = tempDir('hc-external-');
    const repo = tempDir('hc-repo-');
    mkdirSync(join(repo, '.cleo'));
    writeFileSync(join(repo, '.cleo', 'project.json'), '{invalid');
    mkdirSync(join(snap, 'global'));
    writeFileSync(join(snap, 'cleo.db.snapshot-1'), 'project');
    writeFileSync(join(snap, 'global', 'cleo.db.snapshot-1'), 'global');
    let root;
    let staged = false;
    const space = (dir) => {
      root = dir;
      staged = existsSync(join(dir, 'project', '.cleo', 'cleo.db'));
      return { bavail: 1e9, bsize: 1 };
    };
    expect(() => buildSandbox(snap, undefined, { repoRoot: repo, space })).toThrow(SyntaxError);
    expect(root).toBeDefined();
    expect(staged).toBe(true);
    expect(existsSync(root)).toBe(false);
    expect(readFileSync(join(repo, '.cleo', 'project.json'), 'utf8')).toBe('{invalid');
  });

  it('fences the copied registry and every env path inside the temp root', () => {
    const snap = tempDir('hc-snap-');
    const repo = tempDir('hc-repo-');
    mkdirSync(join(snap, 'global'));
    mkdirSync(join(repo, '.cleo'));
    writeFileSync(join(repo, '.cleo', 'project.json'), JSON.stringify({ id: 'p1', name: 'x' }));
    makeDb(join(snap, 'cleo.db.snapshot-1'), 'CREATE TABLE t (a TEXT)');
    makeDb(
      join(snap, 'global', 'cleo.db.snapshot-1'),
      `CREATE TABLE nexus_project_registry (project_id TEXT, project_path TEXT, tasks_db_path TEXT);
       INSERT INTO nexus_project_registry VALUES
         ('p1', '/fakehome/projects/x', '/fakehome/projects/x/.cleo/cleo.db'),
         ('p2', '/fakehome/projects/other', '/fakehome/projects/other/.cleo/cleo.db');
       CREATE TABLE session_manifest (project_path TEXT, n INTEGER);
       INSERT INTO session_manifest VALUES ('/fakehome/Worktrees/x/T1', 1);`,
    );
    const sb = buildSandbox(snap, undefined, { realHome: '/fakehome', repoRoot: repo });
    cleanup.push(sb.root);
    const globalCopy = join(sb.home, '.cleo', 'cleo.db');
    expect(pathsOutside(globalCopy, sb.root)).toEqual([]);
    const db = new DatabaseSync(globalCopy, { readOnly: true }); // db-open-allowed: test fixture
    const row = db.prepare("SELECT * FROM nexus_project_registry WHERE project_id = 'p1'").get();
    db.close();
    expect(row.project_path).toBe(sb.project);
    expect(row.tasks_db_path).toBe(join(sb.project, '.cleo/cleo.db'));
    const env = sandboxEnv(sb);
    for (const k of ['HOME', 'USERPROFILE', 'CLEO_HOME', 'TMPDIR', 'GIT_CEILING_DIRECTORIES']) {
      expect(inside(sb.root, env[k])).toBe(true);
    }
    expect(Object.keys(env).filter((k) => k.startsWith('CLAUDE_'))).toEqual([]);
    expect(env.CLEO_SESSION_ID).toBeUndefined();
    expect(env.CLEO_WARM).toBe('0');
    expect(env.CLEO_WARM_AUTOSTART).toBe('0');
  });
});

describe('hot-commands bench phase split', () => {
  it('splits a trace into startup, open, query, work and outside', () => {
    const r = splitPhases(
      {
        exitAt: 500,
        firstOpenAt: 100,
        opens: [
          { path: 'a', ms: 5 },
          { path: 'b', ms: 5 },
        ],
        openSqlMs: 40,
        querySqlMs: 150,
        modules: [
          ['file:///a.js', 10],
          ['file:///b.js', 120],
        ],
        maxRssMb: 1,
        sql: [],
      },
      600,
    );
    expect(r).toMatchObject({
      startupMs: 100,
      openMs: 50,
      queryMs: 150,
      workMs: 200,
      outsideMs: 100,
      modules: 2,
      modulesAfterOpen: 1,
    });
  });

  it('counts the steps of a lazily iterated statement as query time', () => {
    const dir = tempDir('hc-trace-');
    writeFileSync(join(dir, 'tracer.mjs'), TRACER_SOURCE);
    writeFileSync(join(dir, 'shim.mjs'), SHIM_SOURCE);
    writeFileSync(
      join(dir, 'main.mjs'),
      `import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(':memory:');
const q = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200000) SELECT i FROM n";
let s = 0;
for (const r of db.prepare(q + ' -- iterate').iterate()) s += r.i;
db.prepare(q + ' -- all').all();
db.close();`,
    );
    const out = join(dir, 'trace.json');
    const child = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(join(dir, 'tracer.mjs')).href, join(dir, 'main.mjs')],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_OPTIONS: '',
          CLEO_BENCH_TRACE_OUT: out,
          CLEO_BENCH_SHIM: pathToFileURL(join(dir, 'shim.mjs')).href,
        },
      },
    );
    expect(child.status, child.stderr).toBe(0);
    const t = JSON.parse(readFileSync(out, 'utf8'));
    expect(t.opens).toHaveLength(1);
    const iter = t.sql.find((s) => s.sql.endsWith('-- iterate'));
    const all = t.sql.find((s) => s.sql.endsWith('-- all'));
    // one prepare plus one iterate() call; the 200k steps add time, not calls
    expect(iter.n).toBe(2);
    expect(iter.ms).toBeGreaterThan(all.ms * 0.5);
  });
});
