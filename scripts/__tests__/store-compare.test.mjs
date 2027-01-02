/**
 * Tests for scripts/store-compare.mjs — the read-only two-store comparator.
 *
 * Every store here is synthetic and lives under the system temp directory.
 * No real CLEO store is opened.
 *
 * Runs under `node --test scripts/__tests__/store-compare.test.mjs` and, because
 * `scripts/__tests__/*.test.mjs` is also the `scripts` vitest project, under
 * vitest: the runner is chosen at import time and assertions use node:assert.
 *
 * @task T16824
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { compareStores, DEFAULT_MAX_KEYS, main, readFtsContent } from '../store-compare.mjs';

const { describe, it } = process.env.VITEST ? await import('vitest') : await import('node:test');

const SCRIPT = fileURLToPath(new URL('../store-compare.mjs', import.meta.url));
const CANARY = 'SECRET-CANARY-9931';
const ROOT = mkdtempSync(join(tmpdir(), 'store-compare-test-'));
process.on('exit', () => rmSync(ROOT, { recursive: true, force: true }));

const SCHEMA = `
  CREATE TABLE tasks_tasks (id TEXT PRIMARY KEY, title TEXT, status TEXT, notes TEXT,
    created_at TEXT, updated_at TEXT);
  CREATE TABLE tasks_task_dependencies (task_id TEXT, depends_on TEXT,
    PRIMARY KEY (task_id, depends_on));
  CREATE TABLE tasks_task_labels (uid TEXT, task_id TEXT, label TEXT);
  CREATE TABLE tasks_audit_log (action, at);
  CREATE TABLE tasks_evidence_bindings (task_id TEXT, gate TEXT, atom TEXT,
    PRIMARY KEY (task_id, gate));
  CREATE TABLE docs_documents (slug TEXT PRIMARY KEY, kind TEXT, body_sha TEXT);
  CREATE TABLE docs_links (doc_slug TEXT, task_id TEXT, PRIMARY KEY (doc_slug, task_id));
  CREATE TABLE brain_decisions (id TEXT PRIMARY KEY, decision TEXT, rationale TEXT);
  CREATE TABLE tasks_empty (id TEXT PRIMARY KEY, v TEXT);
  CREATE TABLE typed (id INTEGER PRIMARY KEY, v);
  CREATE VIRTUAL TABLE brain_fts USING fts5(content);
  CREATE TABLE _sync_replica (replica_id TEXT PRIMARY KEY, device_id TEXT);
  CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL,
    created_at NUMERIC, name TEXT, applied_at TEXT);
`;

const SEED = `
  INSERT INTO tasks_tasks VALUES
    ('T1', 'first', 'done', 'n1 ${CANARY}', '2026-01-01', '2026-01-02'),
    ('T-KEY-77', 'second', 'pending', 'n2 ${CANARY}', '2026-02-01', '2026-02-02');
  INSERT INTO tasks_task_dependencies VALUES ('T-KEY-77', 'T1'), ('T1', NULL);
  INSERT INTO tasks_task_labels VALUES ('u1', 'T1', 'bug'), ('u2', 'T-KEY-77', 'feat');
  INSERT INTO tasks_audit_log VALUES ('create', '2026-01-01'), ('complete', '2026-01-02');
  INSERT INTO tasks_evidence_bindings VALUES ('T1', 'implemented', 'commit:abc ${CANARY}');
  INSERT INTO docs_documents VALUES ('spec-one', 'spec', 'aaa');
  INSERT INTO docs_links VALUES ('spec-one', 'T1');
  INSERT INTO brain_decisions VALUES ('D1', 'use sqlite ${CANARY}', 'because');
  INSERT INTO typed VALUES (1, 1), (2, 'two');
  INSERT INTO brain_fts (content) VALUES ('indexed ${CANARY}');
  INSERT INTO _sync_replica VALUES ('replica-base', 'device-${CANARY}');
  INSERT INTO __drizzle_migrations (hash, created_at, name, applied_at) VALUES
    ('h1', 1, '0001_init', '2026-01-01'), ('h2', 2, '0002_more', '2026-01-02');
`;

let counter = 0;
/** A fresh directory for one test case. */
function caseDir() {
  const dir = join(ROOT, `case-${++counter}`);
  mkdirSync(dir);
  return dir;
}

/** Every optional input, equal on both sides, so coverage can be complete. */
function fullInputs(dir) {
  const full = [];
  for (const kind of ['blobs', 'attachments', 'project-json']) {
    for (const side of ['a', 'b']) {
      const path = join(dir, `${kind}-${side}`);
      if (kind === 'project-json') {
        writeFileSync(path, JSON.stringify({ schemaVersion: 1, id: 'p1', name: 'p' }));
      } else {
        mkdirSync(path);
        writeFileSync(join(path, 'f'), 'same');
      }
      full.push(`--${kind}-${side}`, path);
    }
  }
  return full;
}

/** A fresh directory for output, outside every store copy. */
function outDir() {
  const dir = join(ROOT, `out-${++counter}`);
  mkdirSync(dir);
  return dir;
}

/** Relative path → sha256 (or link target) of everything under a directory. */
function treeState(root) {
  const state = {};
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir).sort()) {
      const relPath = rel ? `${rel}/${name}` : name;
      const st = lstatSync(join(dir, name));
      if (st.isSymbolicLink()) state[relPath] = `link:${readlinkSync(join(dir, name))}`;
      else if (st.isDirectory()) walk(join(dir, name), relPath);
      else state[relPath] = sha(join(dir, name));
    }
  };
  walk(root, '');
  return state;
}

/** Build a synthetic store: the shared schema + seed, then `extraSql`. */
function buildStore(dir, name, extraSql = '') {
  const path = join(dir, name);
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  db.exec(SEED);
  if (extraSql) db.exec(extraSql);
  db.close();
  return path;
}

/** A pair of stores in a fresh directory. */
function pair(sqlA = '', sqlB = '') {
  const dir = caseDir();
  return { dir, a: buildStore(dir, 'a.db', sqlA), b: buildStore(dir, 'b.db', sqlB) };
}

const VERDICT_ZERO = /^store-compare: final verdict: no-differences-found \(exit 0\); /m;

/**
 * Run the CLI. Every run in this file passes through here, so the invariant is
 * checked on all of them: exit 0 never comes without its verdict line.
 */
function run(args, script = SCRIPT) {
  const res = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  if (res.status === 0) {
    assert.match(res.stderr, VERDICT_ZERO, 'exit 0 without a verdict line');
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

/** Run with `--json --no-run-metadata` and parse the summary. */
function runJson(a, b, extra = []) {
  const res = run(['--a', a, '--b', b, '--json', '--no-run-metadata', ...extra]);
  return { ...res, summary: res.stdout ? JSON.parse(res.stdout) : null };
}

const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const keyOf = (...parts) => parts.map((p) => (p === null ? ['null', null] : ['text', p]));

describe('store-compare', () => {
  it('reports no differences for equal stores, scoped, byte-for-byte reproducibly', () => {
    const out = outDir();
    const { dir, a, b } = pair();
    const first = runJson(a, b, ['--detail', join(out, 'd1.json')]);
    const second = runJson(a, b, ['--detail', join(out, 'd2.json')]);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.summary.comparison.result, 'no-differences-found');
    // Nothing differs, but the scope is partial and says so.
    assert.equal(first.summary.comparison.complete, false);
    const cov = first.summary.comparison.coverage;
    assert.deepEqual(
      [cov.tablesCompared, cov.tablesOneSided, cov.excluded.length, cov.excludedNotRebuildable],
      [13, 0, 5, 0],
    );
    assert.deepEqual(cov.directories, { blobs: 'not-supplied', attachments: 'not-supplied' });
    assert.equal(cov.projectIdentitySource, 'none');
    assert.equal(cov.gaps.length, 3);
    assert.deepEqual(cov.blocking, []);
    assert.equal(first.stdout, second.stdout);
    assert.equal(
      readFileSync(join(out, 'd1.json'), 'utf8'),
      readFileSync(join(out, 'd2.json'), 'utf8'),
    );
    assert.equal(first.summary.runMetadata, undefined);
    assert.deepEqual(first.summary.comparison.totals, {
      tablesBoth: 13,
      tablesOnlyA: 0,
      tablesOnlyB: 0,
      tablesWithRowDifferences: 0,
      tablesWithUidCheck: 0,
      rowsOnlyA: 0,
      rowsOnlyB: 0,
      rowsChanged: 0,
      rowsDifferentEntries: 0,
    });

    const text = run(['--a', a, '--b', b]);
    assert.equal(text.status, 0);
    assert.equal(text.stdout, run(['--a', a, '--b', b]).stdout);
    assert.match(
      text.stdout,
      /^store-compare: NO DIFFERENCES FOUND IN THE COMPARED SCOPE \(exit 0\) — scope: 13 tables compared; 5 excluded \(0 not rebuildable\); blobs NOT compared; attachments NOT compared; project identity NOT verified; coverage PARTIAL\n/,
    );
    assert.match(text.stdout, /\nnot covered: blobs directories were not supplied/);
    // The final verdict is the last line.
    assert.match(
      text.stdout,
      /\nfinal verdict: no-differences-found \(exit 0\); inputs unchanged after the run: true; coverage partial\n$/,
    );

    // Help compares nothing, so it must not return the "no differences" code.
    const help = run(['--help']);
    assert.equal(help.status, 2);
    assert.match(help.stdout, /4 {2}incomplete comparison/);
    assert.match(help.stdout, /PRIVATE detail artifact: it lists row keys/);
    assert.match(help.stdout, /either ADDED there or\s+DELETED on the other side/);
    assert.match(help.stderr, /no comparison was run/);

    const withMeta = JSON.parse(run(['--a', a, '--b', b, '--json']).stdout);
    assert.equal(typeof withMeta.runMetadata.startedAt, 'string');
    assert.match(withMeta.runMetadata.openMode, /immutable=1/);
  });

  it('reports a task edited on one side as changed, with column names and no values', () => {
    const out = outDir();
    const { dir, a, b } = pair(
      '',
      `UPDATE tasks_tasks SET title = 'second edited', notes = 'n2 ${CANARY}-B',
         updated_at = '2026-03-03' WHERE id = 'T-KEY-77'`,
    );
    const detailPath = join(out, 'detail.json');
    const res = runJson(a, b, ['--detail', detailPath]);
    assert.equal(res.status, 1, res.stderr);
    const t = res.summary.comparison.tables.tasks_tasks;
    assert.deepEqual(
      {
        keyMode: t.keyMode,
        keyColumns: t.keyColumns,
        onlyA: t.onlyA,
        onlyB: t.onlyB,
        changed: t.changed,
      },
      { keyMode: 'primary-key', keyColumns: ['id'], onlyA: 0, onlyB: 0, changed: 1 },
    );
    assert.deepEqual(t.changedColumns, { notes: 1, title: 1, updated_at: 1 });

    const detailText = readFileSync(detailPath, 'utf8');
    const detail = JSON.parse(detailText);
    const changed = detail.tableDetail.tasks_tasks.changed;
    assert.equal(changed.length, 1);
    assert.deepEqual(changed[0].key, keyOf('T-KEY-77'));
    assert.deepEqual(changed[0].columns, ['notes', 'title', 'updated_at']);
    assert.match(changed[0].rowHashA, /^[0-9a-f]{64}$/);
    assert.notEqual(changed[0].rowHashA, changed[0].rowHashB);

    const text = run(['--a', a, '--b', b]);
    for (const out of [res.stdout, res.stderr, text.stdout, text.stderr, detailText]) {
      assert.ok(!out.includes(CANARY), 'a non-key column value leaked');
      assert.ok(!out.includes('second edited'), 'a non-key column value leaked');
    }
    // Key values belong to the detail artifact only.
    assert.ok(detailText.includes('T-KEY-77'));
    assert.ok(!res.stdout.includes('T-KEY-77'));
    assert.ok(!text.stdout.includes('T-KEY-77'));
    assert.match(
      text.stdout,
      /tasks_tasks: changed columns: notes\(1\), title\(1\), updated_at\(1\)/,
    );
  });

  it('reports source-only older rows and target-only rows', () => {
    const out = outDir();
    const { dir, a, b } = pair(
      `INSERT INTO tasks_tasks VALUES ('T-OLD-1', 'old', 'done', 'x', '2020-01-01', '2020-01-02'),
         ('T-OLD-2', 'older', 'done', 'x', '2019-01-01', '2019-01-02')`,
      `INSERT INTO tasks_tasks VALUES ('T-NEW-9', 'new', 'pending', 'y', '2026-09-01', '2026-09-02')`,
    );
    const detailPath = join(out, 'detail.json');
    const res = runJson(a, b, ['--detail', detailPath]);
    assert.equal(res.status, 1);
    const t = res.summary.comparison.tables.tasks_tasks;
    assert.deepEqual([t.rowsA, t.rowsB, t.onlyA, t.onlyB, t.changed], [4, 3, 2, 1, 0]);
    const d = JSON.parse(readFileSync(detailPath, 'utf8')).tableDetail.tasks_tasks;
    assert.deepEqual(
      d.onlyA.map((e) => e.key),
      [keyOf('T-OLD-1'), keyOf('T-OLD-2')],
    );
    assert.deepEqual(
      d.onlyB.map((e) => e.key),
      [keyOf('T-NEW-9')],
    );
    assert.equal(d.truncated, false);

    const capped = join(out, 'capped.json');
    assert.equal(runJson(a, b, ['--detail', capped, '--max-keys', '1']).status, 1);
    const c = JSON.parse(readFileSync(capped, 'utf8'));
    assert.equal(c.tableDetail.tasks_tasks.onlyA.length, 1);
    assert.equal(c.tableDetail.tasks_tasks.truncated, true);
    assert.equal(c.comparison.tables.tasks_tasks.onlyA, 2);
  });

  it('reports docs, decision, evidence and link table differences', () => {
    const out = outDir();
    const { dir, a, b } = pair(
      `INSERT INTO docs_documents VALUES ('adr-a', 'adr', 'bbb');
       INSERT INTO docs_links VALUES ('adr-a', 'T1');
       INSERT INTO brain_decisions VALUES ('D-A', 'only a', 'r')`,
      `UPDATE docs_documents SET body_sha = 'zzz' WHERE slug = 'spec-one';
       UPDATE brain_decisions SET rationale = 'revised' WHERE id = 'D1';
       UPDATE tasks_evidence_bindings SET atom = 'commit:def' WHERE task_id = 'T1';
       INSERT INTO tasks_evidence_bindings VALUES ('T1', 'testsPassed', 'tool:test');
       INSERT INTO docs_links VALUES ('spec-one', 'T-KEY-77')`,
    );
    const detailPath = join(out, 'detail.json');
    const res = runJson(a, b, ['--detail', detailPath]);
    assert.equal(res.status, 1);
    const counts = (name) => {
      const t = res.summary.comparison.tables[name];
      return [t.onlyA, t.onlyB, t.changed];
    };
    assert.deepEqual(counts('docs_documents'), [1, 0, 1]);
    assert.deepEqual(counts('docs_links'), [1, 1, 0]);
    assert.deepEqual(counts('brain_decisions'), [1, 0, 1]);
    assert.deepEqual(counts('tasks_evidence_bindings'), [0, 1, 1]);
    assert.deepEqual(res.summary.comparison.tables.brain_decisions.changedColumns, {
      rationale: 1,
    });
    const d = JSON.parse(readFileSync(detailPath, 'utf8')).tableDetail;
    assert.deepEqual(d.tasks_evidence_bindings.keyColumns, ['task_id', 'gate']);
    assert.deepEqual(d.tasks_evidence_bindings.changed[0].key, keyOf('T1', 'implemented'));
    assert.deepEqual(d.tasks_evidence_bindings.changed[0].columns, ['atom']);
    assert.deepEqual(d.tasks_evidence_bindings.onlyB[0].key, keyOf('T1', 'testsPassed'));
    assert.equal(res.summary.comparison.totals.tablesWithRowDifferences, 4);
  });

  it('handles empty tables and a table absent on one side', () => {
    const { a, b } = pair(`CREATE TABLE brain_extra (id TEXT PRIMARY KEY, v TEXT);
      INSERT INTO brain_extra VALUES ('x', 'y'), ('z', 'w')`);
    const res = runJson(a, b);
    assert.equal(res.status, 1);
    const c = res.summary.comparison;
    assert.deepEqual(c.tables.brain_extra, {
      presence: 'a-only',
      rowsA: 2,
      rowsB: null,
      columns: ['id', 'v'],
    });
    const empty = c.tables.tasks_empty;
    assert.deepEqual([empty.presence, empty.rowsA, empty.rowsB, empty.changed], ['both', 0, 0, 0]);
    assert.equal(c.schema.tableSetsMatch, false);
    assert.equal(c.differences.tableSet, true);
    assert.equal(c.differences.rows, false);
    assert.equal(c.totals.tablesOnlyA, 1);
  });

  it('reports a column-set mismatch without calling shared-equal rows changed', () => {
    const { a, b } = pair(
      '',
      `ALTER TABLE tasks_tasks ADD COLUMN priority TEXT; UPDATE tasks_tasks SET priority = 'high'`,
    );
    const res = runJson(a, b);
    assert.equal(res.status, 1);
    const t = res.summary.comparison.tables.tasks_tasks;
    assert.deepEqual(t.columnsOnlyB, ['priority']);
    assert.deepEqual(t.columnsOnlyA, []);
    assert.equal(t.changed, 0);
    assert.equal(res.summary.comparison.schema.columnSetsMatch, false);
    assert.equal(res.summary.comparison.differences.rows, false);
  });

  it('keys composite primary keys and treats NULL key parts deterministically', () => {
    const out = outDir();
    const { dir, a, b } = pair(
      `INSERT INTO tasks_task_dependencies VALUES ('T1', 'T3')`,
      `INSERT INTO tasks_task_dependencies VALUES (NULL, 'X')`,
    );
    const detailPath = join(out, 'detail.json');
    const res = runJson(a, b, ['--detail', detailPath]);
    assert.equal(res.status, 1);
    const t = res.summary.comparison.tables.tasks_task_dependencies;
    assert.deepEqual(t.keyColumns, ['task_id', 'depends_on']);
    // ('T1', NULL) is on both sides and must pair up as the same row.
    assert.deepEqual([t.onlyA, t.onlyB, t.changed], [1, 1, 0]);
    assert.deepEqual([t.nullKeyRowsA, t.nullKeyRowsB], [1, 2]);
    const d = JSON.parse(readFileSync(detailPath, 'utf8')).tableDetail.tasks_task_dependencies;
    assert.deepEqual(d.onlyA[0].key, keyOf('T1', 'T3'));
    assert.deepEqual(d.onlyB[0].key, keyOf(null, 'X'));
  });

  it('distinguishes 1 from "1" and compares keyless tables by row hash', () => {
    const out = outDir();
    const { dir, a, b } = pair(
      `INSERT INTO tasks_audit_log VALUES (1, 'same'), ('dup', 'd'), ('dup', 'd')`,
      `UPDATE typed SET v = '1' WHERE id = 1;
       INSERT INTO tasks_audit_log VALUES ('1', 'same'), ('dup', 'd')`,
    );
    const detailPath = join(out, 'detail.json');
    const res = runJson(a, b, ['--detail', detailPath]);
    assert.equal(res.status, 1);
    const typed = res.summary.comparison.tables.typed;
    assert.equal(typed.changed, 1);
    assert.deepEqual(typed.changedColumns, { v: 1 });
    const log = res.summary.comparison.tables.tasks_audit_log;
    assert.equal(log.keyMode, 'row-hash');
    assert.match(log.keyNote, /whole-row hash/);
    // A: the integer-1 row plus one surplus duplicate; B: the text-"1" row.
    assert.deepEqual([log.onlyA, log.onlyB, log.changed], [2, 1, null]);
    const d = JSON.parse(readFileSync(detailPath, 'utf8')).tableDetail;
    assert.deepEqual(d.typed.changed[0].key, [['integer', '1']]);
    assert.equal(d.tasks_audit_log.onlyA.length, 2);
    assert.ok(
      d.tasks_audit_log.onlyA.every((e) => /^[0-9a-f]{64}$/.test(e.rowHash) && e.count === 1),
    );
  });

  it('keys a table with no primary key on uid', () => {
    const { a, b } = pair(
      `INSERT INTO tasks_task_labels VALUES ('u3', 'T1', 'only-a')`,
      `UPDATE tasks_task_labels SET label = 'chore' WHERE uid = 'u2'`,
    );
    const res = runJson(a, b);
    const t = res.summary.comparison.tables.tasks_task_labels;
    assert.deepEqual([t.keyMode, t.keyColumns], ['uid', ['uid']]);
    assert.deepEqual([t.onlyA, t.onlyB, t.changed], [1, 0, 1]);
    assert.deepEqual(t.changedColumns, { label: 1 });
  });

  it('compares content-bearing FTS text and excludes only its derived index tables', () => {
    const { dir, a, b } = pair('', `INSERT INTO brain_fts (content) VALUES ('b only')`);
    const res = runJson(a, b);
    const c = res.summary.comparison;
    // The unique text of a standalone fts5 table lives in <name>_content: a
    // difference there is a real difference, never "no differences found".
    assert.equal(res.status, 1, res.stderr);
    const content = c.tables.brain_fts_content;
    assert.deepEqual(
      [content.keyMode, content.keyColumns, content.onlyA, content.onlyB, content.changed],
      ['primary-key', ['id'], 0, 1, 0],
    );
    assert.deepEqual(c.coverage.ftsContentCompared, ['brain_fts_content']);
    const excluded = new Map(c.coverage.excluded.map((e) => [e.name, e]));
    assert.deepEqual(
      [excluded.get('brain_fts').class, excluded.get('brain_fts').rebuildable],
      ['fts-content-compared', true],
    );
    assert.equal(excluded.get('brain_fts').dependsOn, 'brain_fts_content');
    const indexShadows = ['data', 'idx', 'docsize', 'config'].map((x) => `brain_fts_${x}`);
    for (const name of indexShadows) {
      assert.equal(excluded.get(name).class, 'fts-content-compared-shadow');
      assert.match(excluded.get(name).reason, /shadow table of virtual table brain_fts/);
      assert.equal(c.tables[name], undefined);
    }
    assert.equal(excluded.has('brain_fts_content'), false);
    assert.equal(c.tables.brain_fts, undefined);
    assert.ok(Object.keys(c.tables).every((name) => !name.startsWith('sqlite_')));

    // With full coverage the difference is still found (exit 1), not masked as complete+0.
    const strict = runJson(a, b, [...fullInputs(dir), '--require-complete']);
    assert.equal(strict.status, 1, strict.stderr);
    assert.equal(strict.summary.comparison.complete, true);
    assert.equal(strict.summary.comparison.differences.rows, true);
  });

  it('marks FTS rebuildable only when its content is provably compared', () => {
    const classes = (sqlA, sqlB = sqlA) => {
      const { dir, a, b } = pair(sqlA, sqlB);
      const res = runJson(a, b, [...fullInputs(dir), '--require-complete']);
      const found = res.summary.comparison.coverage.excluded.filter((e) => /^(x|geo)/.test(e.name));
      return { res, found, byName: new Map(found.map((e) => [e.name, e])) };
    };

    // External content over an ordinary table that is compared on both sides.
    const ext = classes(
      `CREATE VIRTUAL TABLE x USING fts5(title, content='tasks_tasks', content_rowid='rowid')`,
    );
    assert.equal(ext.res.status, 0, ext.res.stderr);
    assert.ok(ext.found.length >= 4);
    assert.ok(ext.found.every((e) => e.rebuildable && e.dependsOn === 'tasks_tasks'));
    assert.equal(ext.byName.get('x').class, 'fts-external-content');
    assert.equal(ext.byName.get('x_data').class, 'fts-external-content-shadow');
    assert.equal(ext.res.summary.comparison.complete, true);

    // External content naming a table that is not there: unproven.
    const dangling = classes(`CREATE VIRTUAL TABLE x USING fts5(title, content=no_such_table)`);
    assert.equal(dangling.res.status, 4);
    assert.ok(dangling.found.every((e) => !e.rebuildable));
    assert.equal(dangling.byName.get('x').class, 'fts-unproven');
    assert.equal(dangling.byName.get('x_idx').class, 'fts-unproven-shadow');
    assert.match(dangling.byName.get('x').reason, /no_such_table is not compared on both sides/);

    // External content naming a view: a view is not a compared table.
    const overView = classes(
      `CREATE VIEW v AS SELECT rowid, title FROM tasks_tasks;
       CREATE VIRTUAL TABLE x USING fts5(title, content='v')`,
    );
    assert.equal(overView.res.status, 4);
    assert.equal(overView.byName.get('x').rebuildable, false);

    // Contentless: the source text is nowhere in the file.
    const contentless = classes(`CREATE VIRTUAL TABLE x USING fts5(body, content='')`);
    assert.equal(contentless.res.status, 4);
    assert.deepEqual(
      [contentless.byName.get('x').class, contentless.byName.get('x').rebuildable],
      ['fts-unproven', false],
    );
    assert.match(
      contentless.res.summary.comparison.coverage.blocking[0],
      /not in a rebuildable class/,
    );

    // Content-bearing on one side only: its text cannot be compared on both sides.
    const oneSided = classes(`CREATE VIRTUAL TABLE x USING fts5(body)`, 'SELECT 1');
    assert.equal(oneSided.res.status, 4);
    assert.equal(oneSided.byName.get('x').rebuildable, false);
    assert.equal(oneSided.res.summary.comparison.tables.x_content.presence, 'a-only');

    // rtree and other virtual tables stay unproven.
    const rtree = classes('CREATE VIRTUAL TABLE geo USING rtree(id, minx, maxx)');
    assert.equal(rtree.res.status, 4);
    assert.ok(rtree.found.length >= 2);
    assert.ok(rtree.found.every((e) => !e.rebuildable && e.class.startsWith('virtual-unproven')));

    // A view alone is no gap: it stores no rows and its definition is schema SQL.
    const view = pair('CREATE VIEW v AS SELECT id FROM tasks_tasks', 'CREATE VIEW v AS SELECT 1');
    const viewRes = runJson(view.a, view.b);
    assert.equal(viewRes.status, 1);
    assert.equal(viewRes.summary.comparison.differences.schemaSql, true);
    const v = viewRes.summary.comparison.coverage.excluded.find((e) => e.name === 'v');
    assert.deepEqual([v.class, v.rebuildable], ['view', true]);
  });

  it('inventories blob and attachment directories by path, size and hash', () => {
    const out = outDir();
    const { dir, a, b } = pair();
    for (const side of ['a', 'b']) {
      mkdirSync(join(dir, `blobs-${side}`, 'sha256', 'ab'), { recursive: true });
      mkdirSync(join(dir, `att-${side}`));
      writeFileSync(join(dir, `blobs-${side}`, 'sha256', 'ab', 'same.md'), 'same');
      writeFileSync(join(dir, `blobs-${side}`, 'changed.md'), `${CANARY} ${side}`);
      writeFileSync(join(dir, `att-${side}`, 'same.bin'), 'same');
    }
    writeFileSync(join(dir, 'blobs-a', 'only-a.md'), 'a');
    writeFileSync(join(dir, 'blobs-b', 'sha256', 'ab', 'only-b.md'), 'b');
    const detailPath = join(out, 'detail.json');
    const res = runJson(a, b, [
      '--blobs-a',
      join(dir, 'blobs-a'),
      '--blobs-b',
      join(dir, 'blobs-b'),
      '--attachments-a',
      join(dir, 'att-a'),
      '--attachments-b',
      join(dir, 'att-b'),
      '--detail',
      detailPath,
    ]);
    assert.equal(res.status, 1);
    const dirs = res.summary.comparison.directories;
    assert.deepEqual(
      [
        dirs.blobs.filesA,
        dirs.blobs.filesB,
        dirs.blobs.same,
        dirs.blobs.onlyA,
        dirs.blobs.onlyB,
        dirs.blobs.changed,
      ],
      [3, 3, 1, 1, 1, 1],
    );
    assert.deepEqual(
      [dirs.attachments.same, dirs.attachments.onlyA, dirs.attachments.changed],
      [1, 0, 0],
    );
    assert.equal(res.summary.comparison.differences.rows, false);
    const detailText = readFileSync(detailPath, 'utf8');
    const d = JSON.parse(detailText).directoryDetail.blobs;
    assert.deepEqual(
      d.onlyA.map((e) => e.path),
      ['only-a.md'],
    );
    assert.deepEqual(
      d.onlyB.map((e) => e.path),
      ['sha256/ab/only-b.md'],
    );
    assert.equal(d.changed[0].path, 'changed.md');
    assert.equal(d.changed[0].sha256A, sha(join(dir, 'blobs-a', 'changed.md')));
    assert.ok(!detailText.includes(CANARY) && !res.stdout.includes(CANARY));

    const oneSided = run(['--a', a, '--b', b, '--blobs-a', join(dir, 'blobs-a')]);
    assert.equal(oneSided.status, 2);
  });

  it('exits 2 on a missing input or a bad flag, printing nothing to stdout', () => {
    const { dir, a, b } = pair();
    const missing = run(['--a', a, '--b', join(dir, 'nope.db')]);
    assert.equal(missing.status, 2);
    assert.equal(missing.stdout, '');
    assert.match(missing.stderr, /input B is not a file/);
    assert.equal(run(['--a', a]).status, 2);
    assert.equal(run(['--a', a, '--b', b, '--bogus']).status, 2);
    assert.equal(run(['--a', a, '--b', b, '--max-keys', 'x']).status, 2);
    const notDb = join(dir, 'not-a-db');
    writeFileSync(notDb, 'this is not sqlite, it is just text that is long enough to read');
    const bad = run(['--a', a, '--b', notDb]);
    assert.equal(bad.status, 2);
    assert.equal(readFileSync(notDb, 'utf8').startsWith('this is not sqlite'), true);
  });

  it('reports project identity, and refuses a mismatch only under --require-same-project', () => {
    const { dir, a, b } = pair('', `UPDATE _sync_replica SET replica_id = 'replica-other'`);
    const pj = (name, id) => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify({ schemaVersion: 1, id, name: `proj-${id}` }));
      return path;
    };
    const one = pj('one.json', 'proj-aaa');
    const same = pj('same.json', 'proj-aaa');
    const other = pj('other.json', 'proj-bbb');

    const match = runJson(a, b, [
      '--project-json-a',
      one,
      '--project-json-b',
      same,
      '--require-same-project',
    ]);
    const id = match.summary.comparison.identity;
    assert.equal(id.projectMatch, 'match');
    assert.deepEqual(id.projectJsonA, { schemaVersion: 1, id: 'proj-aaa', name: 'proj-proj-aaa' });
    assert.deepEqual(
      [id.replicaIdsA, id.replicaIdsB, id.sharedReplicaIds],
      [['replica-base'], ['replica-other'], 0],
    );
    // The replica row differs, so the stores differ — but the project matches.
    assert.equal(match.status, 1);
    assert.equal(match.summary.comparison.differences.projectIdentity, false);

    const mismatch = runJson(a, a, ['--project-json-a', one, '--project-json-b', other]);
    assert.equal(mismatch.status, 1);
    assert.equal(mismatch.summary.comparison.identity.projectMatch, 'mismatch');
    assert.equal(mismatch.summary.comparison.differences.projectIdentity, true);
    assert.equal(mismatch.summary.comparison.differences.rows, false);

    const refused = runJson(a, a, [
      '--project-json-a',
      one,
      '--project-json-b',
      other,
      '--require-same-project',
    ]);
    assert.equal(refused.status, 2);
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, /project ids differ/);

    const unknown = runJson(a, a, ['--require-same-project']);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /identity is unknown/);
    assert.equal(runJson(a, a).summary.comparison.identity.projectMatch, 'unknown');
  });

  it('reports schema version and migration state per side', () => {
    const { a, b } = pair(
      '',
      `PRAGMA user_version = 7;
       INSERT INTO __drizzle_migrations (hash, created_at, name, applied_at)
         VALUES ('h3', 3, '0003_next', NULL)`,
    );
    const res = runJson(a, b);
    const s = res.summary.comparison.schema;
    assert.equal(s.a.userVersion, 0);
    assert.equal(s.b.userVersion, 7);
    assert.deepEqual(
      [s.a.migrations.count, s.a.migrations.lastName, s.a.migrations.unapplied],
      [2, '0002_more', 0],
    );
    assert.deepEqual(
      [s.b.migrations.count, s.b.migrations.lastName, s.b.migrations.unapplied],
      [3, '0003_next', 1],
    );
    assert.notEqual(s.a.migrations.journalSha256, s.b.migrations.journalSha256);
    assert.equal(s.schemaSqlMatch, true);
    assert.equal(res.summary.comparison.differences.schemaVersion, true);
    assert.equal(res.status, 1);
  });

  it('writes the detail artifact with mode 0600 and refuses to overwrite', () => {
    const out = outDir();
    const { dir, a, b } = pair();
    const detailPath = join(out, 'detail.json');
    assert.equal(runJson(a, b, ['--detail', detailPath]).status, 0);
    assert.equal(statSync(detailPath).mode & 0o777, 0o600);
    const original = readFileSync(detailPath, 'utf8');
    const again = runJson(a, b, ['--detail', detailPath]);
    assert.equal(again.status, 2);
    assert.equal(again.stdout, '');
    assert.match(again.stderr, /refusing to overwrite/);
    assert.equal(readFileSync(detailPath, 'utf8'), original);
  });

  it('runs and gives a verdict when started through a symlinked path', () => {
    // Node resolves links in the main module path but not in argv[1]; /tmp on
    // macOS is such a path. An unresolved comparison made the script a no-op
    // that exited 0.
    const { dir, a, b } = pair('', `UPDATE tasks_tasks SET title = 'x' WHERE id = 'T1'`);
    const linkDir = join(dir, 'linked-scripts');
    symlinkSync(join(SCRIPT, '..'), linkDir, 'dir');
    const linked = join(linkDir, 'store-compare.mjs');

    const same = run(['--a', a, '--b', a], linked);
    assert.equal(same.status, 0, same.stderr);
    assert.match(same.stderr, VERDICT_ZERO);
    assert.match(same.stdout, /\nfinal verdict: no-differences-found \(exit 0\); /);

    const differs = run(['--a', a, '--b', b], linked);
    assert.equal(differs.status, 1, differs.stderr);
    assert.match(differs.stdout, /\nfinal verdict: differences-found \(exit 1\); /);
    assert.match(differs.stderr, /final verdict: differences-found \(exit 1\); /);

    // A link to the file itself, too.
    const fileLink = join(dir, 'cmp-link.mjs');
    symlinkSync(SCRIPT, fileLink);
    assert.equal(run(['--a', a, '--b', b], fileLink).status, 1);
  });

  it('never exits 0 without the verdict line', () => {
    const { a, b } = pair();
    // Every way of asking for nothing: no run, so never the "no differences" code.
    for (const args of [[], ['--help'], ['-h'], ['--a', a], ['--a', a, '--b', b, '--help']]) {
      const res = run(args);
      assert.equal(res.status, 2, JSON.stringify(args));
      assert.doesNotMatch(res.stderr, /final verdict/);
    }
    for (const extra of [[], ['--json'], ['--json', '--no-run-metadata']]) {
      const res = run(['--a', a, '--b', b, ...extra]);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stderr, VERDICT_ZERO);
    }
    // The same holds for main() called in-process.
    const write = process.stderr.write;
    let captured = '';
    process.stderr.write = (chunk) => {
      captured += chunk;
      return true;
    };
    const out = process.stdout.write;
    process.stdout.write = () => true;
    try {
      assert.equal(main(['--a', a, '--b', b]), 0);
      assert.match(captured, VERDICT_ZERO);
    } finally {
      process.stderr.write = write;
      process.stdout.write = out;
    }
  });

  it('reports one key with a different uid per side as two different entries, not as changed', () => {
    const schema = `CREATE TABLE numbered (id TEXT PRIMARY KEY, uid TEXT, title TEXT);`;
    const out = outDir();
    const { a, b } = pair(
      `${schema} INSERT INTO numbered VALUES
         ('N1', 'uid-same', 'equal'),
         ('N2', 'uid-a-2', 'made on a ${CANARY}'),
         ('N3', 'uid-same-3', 'before'),
         ('N4', NULL, 'before'),
         ('N5', 'uid-a-5', 'identical text')`,
      `${schema} INSERT INTO numbered VALUES
         ('N1', 'uid-same', 'equal'),
         ('N2', 'uid-b-2', 'made on b ${CANARY}'),
         ('N3', 'uid-same-3', 'after'),
         ('N4', 'uid-b-4', 'after'),
         ('N5', 'uid-b-5', 'identical text')`,
    );
    const detailPath = join(out, 'detail.json');
    const res = runJson(a, b, ['--detail', detailPath]);
    assert.equal(res.status, 1, res.stderr);
    const t = res.summary.comparison.tables.numbered;
    // N2 and N5: different uid on each side. N3: same uid, edited. N4: a NULL
    // uid proves nothing, so it stays "changed".
    assert.deepEqual(
      [t.keyMode, t.onlyA, t.onlyB, t.changed, t.differentEntries],
      ['primary-key', 0, 0, 2, 2],
    );
    const totals = res.summary.comparison.totals;
    assert.deepEqual(
      [totals.rowsChanged, totals.rowsDifferentEntries, totals.tablesWithUidCheck],
      [2, 2, 1],
    );
    assert.equal(res.summary.comparison.differences.rows, true);
    // Tables with no uid column, or keyed on it, cannot make the distinction.
    assert.equal(res.summary.comparison.tables.tasks_tasks.differentEntries, null);
    assert.equal(res.summary.comparison.tables.tasks_task_labels.differentEntries, null);

    const detailText = readFileSync(detailPath, 'utf8');
    const d = JSON.parse(detailText).tableDetail.numbered;
    assert.deepEqual(
      d.differentEntries.map((e) => [e.key, e.uidA, e.uidB]),
      [
        [keyOf('N2'), ['text', 'uid-a-2'], ['text', 'uid-b-2']],
        [keyOf('N5'), ['text', 'uid-a-5'], ['text', 'uid-b-5']],
      ],
    );
    assert.deepEqual(
      d.changed.map((e) => e.key),
      [keyOf('N3'), keyOf('N4')],
    );

    const text = run(['--a', a, '--b', b]);
    assert.match(text.stdout, /changed 2, two different entries 2\n/);
    assert.match(
      text.stdout,
      /numbered: TWO DIFFERENT ENTRIES under 2 key\(s\): same key, different uid on each side/,
    );
    assert.match(text.stdout, /\n {2}numbered +both +primary-key\(id\) +5 +5 +0 +0 +2 +2\n/);
    for (const printed of [res.stdout, res.stderr, text.stdout, text.stderr]) {
      assert.ok(!printed.includes('uid-a-2'), 'a uid value left the detail artifact');
      assert.ok(!printed.includes('N2'), 'a key value left the detail artifact');
    }
    assert.ok(!detailText.includes(CANARY), 'a non-key column value leaked');

    // Only the uid differs: still two different entries, and still a difference.
    const only = pair(
      `${schema} INSERT INTO numbered VALUES ('N9', 'uid-a', 'same')`,
      `${schema} INSERT INTO numbered VALUES ('N9', 'uid-b', 'same')`,
    );
    const onlyRes = runJson(only.a, only.b);
    assert.equal(onlyRes.status, 1);
    const o = onlyRes.summary.comparison.tables.numbered;
    assert.deepEqual([o.changed, o.differentEntries], [0, 1]);
  });

  it('says a one-sided row is added-or-deleted and that the detail file is private', () => {
    const out = outDir();
    const { a, b } = pair(`INSERT INTO tasks_tasks (id) VALUES ('T-ONLY-A')`);
    const detailPath = join(out, 'detail.json');
    const res = runJson(a, b, ['--detail', detailPath]);
    assert.equal(res.status, 1);
    const c = res.summary.comparison;
    assert.match(c.interpretation.oneSided, /ADDED on that side or DELETED on the other side/);
    assert.match(c.interpretation.oneSided, /cannot tell/);
    assert.deepEqual([c.detailArtifact.private, c.detailArtifact.mode], [true, '0600']);
    assert.match(c.detailArtifact.note, /PRIVATE.*paths or names/);
    assert.match(res.stderr, /detail artifact written\. PRIVATE/);
    assert.match(JSON.parse(readFileSync(detailPath, 'utf8')).privacy, /^PRIVATE: /);
    assert.equal(runJson(a, b).summary.comparison.detailArtifact, null);

    const text = run(['--a', a, '--b', b, '--detail', join(out, 'd2.json')]);
    assert.match(
      text.stdout,
      /\n {2}only-A \/ only-B: a row or file present on one side only was either ADDED on that side or DELETED on the other side; this tool cannot tell which\n/,
    );
    assert.match(text.stdout, /\ndetail artifact: PRIVATE: this file lists row keys/);
  });

  it('creates the detail artifact owner-only even under a permissive umask', () => {
    const out = outDir();
    const { a, b } = pair();
    const detailPath = join(out, 'detail.json');
    // umask 000 would leave a plain create world-readable (0666).
    const res = spawnSync(
      'sh',
      ['-c', 'umask 000 && exec "$0" "$@"', process.execPath, SCRIPT].concat([
        '--a',
        a,
        '--b',
        b,
        '--detail',
        detailPath,
      ]),
      { encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(statSync(detailPath).mode & 0o7777, 0o600);
    // Proof the umask was in force: a sibling created the ordinary way is open.
    const probe = join(out, 'probe');
    spawnSync('sh', ['-c', 'umask 000 && : > "$0"', probe]);
    assert.equal(statSync(probe).mode & 0o777, 0o666);
  });

  it('prints progress to stderr only, with no key or content, and none by default on a small run', () => {
    const { a, b } = pair('', `UPDATE tasks_tasks SET title = 'x' WHERE id = 'T-KEY-77'`);
    const quiet = run(['--a', a, '--b', b, '--json', '--no-run-metadata']);
    assert.doesNotMatch(quiet.stderr, /progress:/);
    const loud = run([
      '--a',
      a,
      '--b',
      b,
      '--json',
      '--no-run-metadata',
      '--progress-seconds',
      '0',
    ]);
    assert.equal(loud.status, 1);
    assert.equal(loud.stdout, quiet.stdout, 'progress must not touch stdout');
    assert.match(
      loud.stderr,
      /store-compare: progress: hashing every input before the comparison\n/,
    );
    assert.match(loud.stderr, /store-compare: progress: comparing table 1 of 13: /);
    assert.match(loud.stderr, /store-compare: progress: comparing table 13 of 13: /);
    assert.ok(!loud.stderr.includes(CANARY));
    assert.ok(!loud.stderr.includes('T-KEY-77'));
    assert.equal(run(['--a', a, '--b', b, '--progress-seconds', 'x']).status, 2);
  });

  it('leaves both inputs byte-identical and creates no sidecar', () => {
    const { dir, a, b } = pair('', `UPDATE tasks_tasks SET status = 'blocked'`);
    const before = {
      a: sha(a),
      b: sha(b),
      files: readdirSync(dir).sort(),
      mtime: statSync(a).mtimeMs,
    };
    const res = runJson(a, b);
    assert.equal(res.status, 1);
    assert.deepEqual(
      { a: sha(a), b: sha(b), files: readdirSync(dir).sort(), mtime: statSync(a).mtimeMs },
      before,
    );
    const inputs = res.summary.comparison.inputs;
    assert.equal(inputs.a.before.db.sha256, before.a);
    assert.equal(inputs.b.before.db.sha256, before.b);
    assert.deepEqual(inputs.a.before, inputs.a.after);
    assert.deepEqual(inputs.b.before, inputs.b.after);
    assert.equal(res.summary.comparison.inputsUnchanged, true);
    assert.deepEqual(inputs.a.before.sidecars, {
      '-wal': { exists: false },
      '-shm': { exists: false },
      '-journal': { exists: false },
    });
  });

  it('fails closed (exit 4) on a non-empty -wal or a -journal, without checkpointing', () => {
    const dir = caseDir();
    const live = join(dir, 'live.db');
    const db = new DatabaseSync(live);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec(SCHEMA);
    db.exec(SEED);
    const walCopy = join(dir, 'wal.db');
    // Copy the main file and its log while the writer is still open: a store
    // copy holding committed rows that exist only in the WAL.
    copyFileSync(live, walCopy);
    copyFileSync(`${live}-wal`, `${walCopy}-wal`);
    db.close();
    assert.ok(statSync(`${walCopy}-wal`).size > 0);
    const clean = buildStore(dir, 'clean.db');
    const before = treeState(dir);

    for (const [a, b, sides] of [
      [walCopy, walCopy, ['A', 'B']],
      [walCopy, clean, ['A']],
      [clean, walCopy, ['B']],
    ]) {
      const res = runJson(a, b);
      assert.equal(res.status, 4, res.stderr);
      const c = res.summary.comparison;
      assert.equal(c.result, 'incomplete');
      assert.equal(c.complete, false);
      assert.equal(c.coverage.blocking.length, sides.length);
      for (const [i, side] of sides.entries()) {
        assert.match(c.coverage.blocking[i], new RegExp(`^${side}: a \\d+-byte -wal sidecar`));
        assert.match(c.coverage.blocking[i], /uncheckpointed rows are NOT compared/);
      }
      assert.match(res.stderr, /INCOMPLETE COMPARISON \(exit 4\)/);
      assert.equal(c.inputsUnchanged, true);
      const text = run(['--a', a, '--b', b]);
      assert.equal(text.status, 4);
      assert.match(text.stdout, /^store-compare: INCOMPLETE COMPARISON \(exit 4\)/);
      assert.match(text.stdout, /\nINCOMPLETE: [AB]: a \d+-byte -wal sidecar/);
      assert.ok(!text.stdout.includes('NO DIFFERENCES'));
    }
    // Never checkpointed, never opened non-immutably: nothing changed or appeared.
    assert.deepEqual(treeState(dir), before);
    assert.equal(existsSync(`${walCopy}-shm`), false);

    // A rollback journal beside an input blocks too, even with real differences found.
    const journalled = buildStore(dir, 'journalled.db', `UPDATE tasks_tasks SET status = 'x'`);
    writeFileSync(`${journalled}-journal`, 'hot journal bytes');
    const j = runJson(clean, journalled);
    assert.equal(j.status, 4);
    assert.match(j.summary.comparison.coverage.blocking[0], /^B: a -journal sidecar exists/);
    assert.equal(j.summary.comparison.differences.rows, true);
    assert.equal(readFileSync(`${journalled}-journal`, 'utf8'), 'hot journal bytes');

    // A zero-length WAL holds no rows: allowed, and the comparison is not blocked.
    const emptyWal = buildStore(dir, 'empty-wal.db');
    writeFileSync(`${emptyWal}-wal`, '');
    const e = runJson(clean, emptyWal);
    assert.equal(e.status, 0, e.stderr);
    assert.deepEqual(e.summary.comparison.coverage.blocking, []);
    assert.equal(e.summary.comparison.warnings.length, 0);
  });

  it('--require-complete exits 4 on any coverage gap and 0/1 on full coverage', () => {
    const { dir, a, b } = pair();
    const full = fullInputs(dir);
    const ok = runJson(a, b, [...full, '--require-complete']);
    assert.equal(ok.status, 0, ok.stderr);
    const c = ok.summary.comparison;
    assert.deepEqual([c.result, c.complete, c.coverage.gaps], ['no-differences-found', true, []]);
    assert.equal(c.coverage.projectIdentitySource, 'project-json-both');
    assert.deepEqual(c.coverage.directories, { blobs: 'supplied', attachments: 'supplied' });
    const fts = c.coverage.excluded.find((e) => e.name === 'brain_fts_data');
    assert.deepEqual(
      [fts.class, fts.rebuildable, fts.sides],
      ['fts-content-compared-shadow', true, 'both'],
    );
    assert.match(
      run(['--a', a, '--b', b, ...full]).stdout,
      /blobs compared; attachments compared; project identity from project.json; coverage complete\n/,
    );

    // Each missing piece is a gap; only --require-complete turns it into exit 4.
    const noAttachments = full.filter((_, i) => i < 4 || i >= 8);
    assert.equal(runJson(a, b, noAttachments).status, 0);
    const gap = runJson(a, b, [...noAttachments, '--require-complete']);
    assert.equal(gap.status, 4);
    assert.equal(gap.summary.comparison.result, 'incomplete');
    assert.deepEqual(gap.summary.comparison.coverage.blocking, [
      'attachments directories were not supplied; not compared',
    ]);
    assert.equal(runJson(a, b, [...full.slice(0, 8), '--require-complete']).status, 4);

    // An excluded table outside the rebuildable classes is a gap: here an rtree.
    const rt = pair(
      'CREATE VIRTUAL TABLE geo USING rtree(id, minx, maxx)',
      'CREATE VIRTUAL TABLE geo USING rtree(id, minx, maxx)',
    );
    const r = runJson(rt.a, rt.b, [...full, '--require-complete']);
    assert.equal(r.status, 4, r.stderr);
    const geo = r.summary.comparison.coverage.excluded.filter((e) => e.name.startsWith('geo'));
    assert.ok(geo.length >= 2 && geo.every((e) => e.rebuildable === false));
    assert.match(r.summary.comparison.coverage.blocking[0], /not in a rebuildable class/);
    assert.equal(runJson(rt.a, rt.b, full).status, 0);
  });

  it('treats tables and columns named like Object.prototype members as ordinary names', () => {
    const names = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];
    const ddl = names
      .map((n) => `CREATE TABLE "${n}" (id TEXT PRIMARY KEY, "__proto__" TEXT, "constructor" TEXT)`)
      .join(';');
    const fill = (v) =>
      names.map((n) => `INSERT INTO "${n}" VALUES ('k', '${v}', '${v}')`).join(';');
    const { a, b } = pair(`${ddl};${fill('one')}`, `${ddl};${fill('two')}`);
    const res = runJson(a, b);
    assert.equal(res.status, 1, res.stderr);
    const tables = new Map(Object.entries(res.summary.comparison.tables));
    for (const name of names) {
      assert.ok(tables.has(name), name);
      const t = tables.get(name);
      assert.deepEqual([t.rowsA, t.rowsB, t.changed], [1, 1, 1], name);
      assert.deepEqual(Object.entries(t.changedColumns), [
        ['__proto__', 1],
        ['constructor', 1],
      ]);
    }
    assert.equal(res.summary.comparison.totals.rowsChanged, 4);
    assert.equal(res.summary.comparison.totals.tablesBoth, 17);
    const text = run(['--a', a, '--b', b]);
    assert.match(text.stdout, /\n {2}__proto__ +both +primary-key\(id\) +1 +1 +0 +0 +1 +-\n/);
    assert.match(text.stdout, /__proto__: changed columns: __proto__\(1\), constructor\(1\)/);

    // A prototype-named table on one side only must not vanish either.
    const one = pair('CREATE TABLE "__proto__" (id TEXT PRIMARY KEY)');
    const oneSided = runJson(one.a, one.b);
    assert.equal(oneSided.status, 1);
    assert.equal(oneSided.summary.comparison.totals.tablesOnlyA, 1);
    assert.equal(oneSided.summary.comparison.differences.tableSet, true);
  });

  it('hashes BLOB, REAL and beyond-2^53 INTEGER values distinctly', () => {
    const rows = (values) =>
      values.map((v, i) => `INSERT INTO typed VALUES (${100 + i}, ${v})`).join(';');
    const { dir, a, b } = pair(
      rows(["x'00ff'", '1.5', '9007199254740993', '1', "x'31'", '-9223372036854775808', "''"]),
      rows(["x'00fe'", '1.25', '9007199254740992', '1.0', "'1'", '-9223372036854775807', "x''"]),
    );
    const out = outDir();
    const res = runJson(a, b, ['--detail', join(out, 'detail.json')]);
    assert.equal(res.status, 1, res.stderr);
    const t = res.summary.comparison.tables.typed;
    assert.deepEqual([t.onlyA, t.onlyB, t.changed], [0, 0, 7]);
    assert.deepEqual(t.changedColumns, { v: 7 });
    const d = JSON.parse(readFileSync(join(out, 'detail.json'), 'utf8')).tableDetail.typed;
    const hashes = d.changed.flatMap((e) => [e.rowHashA, e.rowHashB]);
    assert.equal(new Set(hashes).size, 14);

    // Keys beyond 2^53 stay exact: adjacent 64-bit ids are different keys.
    const big = pair(
      `INSERT INTO typed VALUES (9007199254740993, 'x')`,
      `INSERT INTO typed VALUES (9007199254740992, 'x')`,
    );
    const bigOut = join(outDir(), 'detail.json');
    const bigRes = runJson(big.a, big.b, ['--detail', bigOut]);
    const bt = bigRes.summary.comparison.tables.typed;
    assert.deepEqual([bt.onlyA, bt.onlyB, bt.changed], [1, 1, 0]);
    const bd = JSON.parse(readFileSync(bigOut, 'utf8')).tableDetail.typed;
    assert.deepEqual(bd.onlyA[0].key, [['integer', '9007199254740993']]);
    assert.deepEqual(bd.onlyB[0].key, [['integer', '9007199254740992']]);
  });

  it('compares rows sharing a key as a multiset and reports them as not attributable', () => {
    const { a, b } = pair(
      `INSERT INTO tasks_task_labels VALUES ('dup', 'T1', 'x'), ('dup', 'T1', 'y'),
         ('same', 'T1', 'p'), ('same', 'T1', 'q')`,
      `INSERT INTO tasks_task_labels VALUES ('dup', 'T1', 'x'), ('dup', 'T1', 'z'),
         ('same', 'T1', 'q'), ('same', 'T1', 'p')`,
    );
    const out = join(outDir(), 'detail.json');
    const res = runJson(a, b, ['--detail', out]);
    assert.equal(res.status, 1);
    const t = res.summary.comparison.tables.tasks_task_labels;
    // 'same' holds the same two rows in another order: not a change.
    assert.deepEqual([t.onlyA, t.onlyB, t.changed], [0, 0, 1]);
    assert.deepEqual([t.duplicateKeyRowsA, t.duplicateKeyRowsB], [2, 2]);
    assert.deepEqual([t.changedColumnsAnalysed, t.changedColumnsUndetermined], [1, 1]);
    assert.deepEqual(t.changedColumns, {});
    const entry = JSON.parse(readFileSync(out, 'utf8')).tableDetail.tasks_task_labels.changed[0];
    assert.deepEqual(entry.key, keyOf('dup'));
    assert.equal(entry.columns, null);
    assert.match(entry.rowHashA, /^multiset:2:[0-9a-f]{64}$/);
    assert.notEqual(entry.rowHashA, entry.rowHashB);
    assert.match(
      run(['--a', a, '--b', b]).stdout,
      /tasks_task_labels: 1 changed key\(s\) not attributable to columns/,
    );
  });

  it('groups a very large shared key in linear time', () => {
    // 60,000 rows under one uid. Copy-on-append grouping took ~9 s here on the
    // machine this was written on; push-based grouping took ~0.25 s.
    const group = `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 60000)
      INSERT INTO tasks_task_labels SELECT 'shared', 'T1', 'l' || i FROM c`;
    const { a, b } = pair(
      group,
      `${group}; UPDATE tasks_task_labels SET label = 'edited' WHERE label = 'l777'`,
    );
    const started = Date.now();
    const res = runJson(a, b);
    const elapsed = Date.now() - started;
    assert.equal(res.status, 1, res.stderr);
    const t = res.summary.comparison.tables.tasks_task_labels;
    assert.deepEqual([t.rowsA, t.rowsB, t.changed], [60002, 60002, 1]);
    assert.deepEqual([t.duplicateKeyRowsA, t.duplicateKeyRowsB], [59999, 59999]);
    assert.ok(elapsed < 5000, `took ${elapsed} ms`);
  });

  it('exits 3 when an input changes during the run', () => {
    const { a, b } = pair();
    const base = { a, b, maxKeys: DEFAULT_MAX_KEYS, startedAt: 'test' };
    assert.equal(compareStores(base).exitCode, 0);

    const appeared = compareStores({
      ...base,
      beforeFinalSnapshot: () => writeFileSync(`${b}-shm`, 'x'),
    });
    assert.equal(appeared.exitCode, 3);
    assert.equal(appeared.comparison.inputsUnchanged, false);
    assert.equal(appeared.comparison.inputs.a.unchanged, true);
    assert.equal(appeared.comparison.inputs.b.unchanged, false);
    assert.equal(appeared.comparison.inputs.b.after.sidecars['-shm'].exists, true);
    rmSync(`${b}-shm`);

    const modified = compareStores({
      ...base,
      beforeFinalSnapshot: () => {
        const db = new DatabaseSync(a);
        db.exec(`UPDATE tasks_tasks SET status = 'mutated'`);
        db.close();
      },
    });
    assert.equal(modified.exitCode, 3);
    assert.notEqual(
      modified.comparison.inputs.a.before.db.sha256,
      modified.comparison.inputs.a.after.db.sha256,
    );
  });

  it('refuses a --detail path that is, or resolves inside, an input', () => {
    const { dir, a, b } = pair();
    const blobsA = join(dir, 'blobs-a');
    const blobsB = join(dir, 'blobs-b');
    mkdirSync(join(blobsA, 'sha256'), { recursive: true });
    mkdirSync(blobsB);
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(blobsA, 'sha256', 'one.md'), 'one');
    writeFileSync(join(blobsB, 'two.md'), 'two');
    const pj = join(dir, 'project.json');
    writeFileSync(pj, JSON.stringify({ schemaVersion: 1, id: 'p', name: 'p' }));
    const out = outDir();
    // A symlinked ancestor outside the copies that resolves inside an input directory.
    symlinkSync(join(blobsA, 'sha256'), join(out, 'via-link'));
    // A (dangling) symlink as the detail path itself.
    symlinkSync(join(out, 'link-target.json'), join(out, 'link.json'));
    const inputs = ['--blobs-a', blobsA, '--blobs-b', blobsB, '--project-json-a', pj];

    const refusals = [
      [`${a}-wal`, /input A -wal sidecar path/],
      [`${b}-shm`, /input B -shm sidecar path/],
      [`${a}-journal`, /input A -journal sidecar path/],
      [join(blobsA, 'detail.json'), /inside/],
      [join(blobsA, 'sha256', 'detail.json'), /inside/],
      [join(dir, 'sub', 'detail.json'), /inside the directory holding input/],
      [join(out, 'via-link', 'detail.json'), /inside the --blobs-a directory|inside the directory/],
      [join(out, 'link.json'), /is a symlink/],
      [pj, /refusing to overwrite/],
      [a, /refusing to overwrite/],
      [join(out, 'missing-dir', 'detail.json'), /detail directory does not exist/],
    ];
    const before = { dir: treeState(dir), out: treeState(out) };
    for (const [detail, message] of refusals) {
      const res = runJson(a, b, [...inputs, '--detail', detail]);
      assert.equal(res.status, 2, `${detail}: ${res.stderr}`);
      assert.equal(res.stdout, '', detail);
      assert.match(res.stderr, message, detail);
      assert.deepEqual({ dir: treeState(dir), out: treeState(out) }, before, detail);
    }
    assert.equal(existsSync(join(out, 'link-target.json')), false);

    // Sidecar paths are refused by name even when the database's directory is
    // reached another way: here through a symlink to the database itself.
    const linkedDb = join(out, 'linked.db');
    symlinkSync(a, linkedDb);
    const viaDbLink = run(['--a', linkedDb, '--b', b, '--detail', `${linkedDb}-wal`]);
    assert.equal(viaDbLink.status, 2);
    assert.match(viaDbLink.stderr, /input A -wal sidecar path/);
    assert.equal(existsSync(`${linkedDb}-wal`), false);
    rmSync(linkedDb);

    // An input directory that lives apart from the databases is protected on
    // its own, directly and through a symlinked ancestor.
    const apart = join(outDir(), 'attachments');
    mkdirSync(join(apart, 'deep'), { recursive: true });
    symlinkSync(join(apart, 'deep'), join(out, 'via-apart'));
    const apartBefore = treeState(apart);
    for (const detail of [join(apart, 'deep', 'd.json'), join(out, 'via-apart', 'd.json')]) {
      const res = run([
        ...['--a', a, '--b', b, '--attachments-a', apart, '--attachments-b', blobsB],
        ...['--detail', detail],
      ]);
      assert.equal(res.status, 2, detail);
      assert.match(res.stderr, /inside the --attachments-a directory/, detail);
      assert.deepEqual(treeState(apart), apartBefore, detail);
    }

    // Positive case: a separate directory outside both copies.
    const good = join(outDir(), 'detail.json');
    const ok = runJson(a, b, [...inputs, '--detail', good]);
    assert.equal(ok.status, 1, ok.stderr);
    assert.equal(statSync(good).mode & 0o777, 0o600);
    assert.equal(ok.summary.comparison.inputsUnchanged, true);
    assert.deepEqual(ok.summary.comparison.inputs.directories, {
      blobsA: {
        entriesBefore: 2,
        entriesAfter: 2,
        verification: 'sha256+size+mtime',
        unchanged: true,
      },
      blobsB: {
        entriesBefore: 1,
        entriesAfter: 1,
        verification: 'sha256+size+mtime',
        unchanged: true,
      },
      attachmentsA: null,
      attachmentsB: null,
    });
    assert.deepEqual(ok.summary.comparison.inputs.projectJson, { a: true, b: null });
    assert.deepEqual(treeState(dir), before.dir);
    const artifact = JSON.parse(readFileSync(good, 'utf8'));
    assert.equal(artifact.inputCheck, 'pre-write');
    assert.match(artifact.inputCheckNote, /does not attest final input integrity/);
    assert.equal(artifact.inputsUnchangedPreWrite, true);
    assert.equal('inputsUnchanged' in artifact.comparison, false);
    assert.match(
      ok.stderr,
      /final verdict: differences-found \(exit 1\); inputs unchanged after the run: true[^\n]*\n$/,
    );

    // The exported API enforces the same isolation as the CLI.
    const inside = join(dir, 'api-detail.json');
    assert.throws(
      () => compareStores({ a, b, detail: inside, maxKeys: DEFAULT_MAX_KEYS, startedAt: 't' }),
      /refusing --detail .* is inside the directory holding input A/,
    );
    assert.throws(
      () => compareStores({ a, b, detail: `${b}-wal`, maxKeys: DEFAULT_MAX_KEYS, startedAt: 't' }),
      /input B -wal sidecar path/,
    );
    assert.equal(existsSync(inside), false);
    assert.equal(existsSync(`${b}-wal`), false);
    assert.deepEqual(treeState(dir), before.dir);
  });

  it('takes the closing snapshot after the detail write and re-lists directories', () => {
    const { dir, a, b } = pair();
    for (const side of ['a', 'b']) {
      mkdirSync(join(dir, `blobs-${side}`));
      writeFileSync(join(dir, `blobs-${side}`, 'same.md'), 'same');
    }
    const base = {
      a,
      b,
      'blobs-a': join(dir, 'blobs-a'),
      'blobs-b': join(dir, 'blobs-b'),
      maxKeys: DEFAULT_MAX_KEYS,
      startedAt: 'test',
    };
    assert.equal(compareStores(base).exitCode, 0);

    // The seam fires after the detail write: the file must already exist, and
    // a sidecar created at that point must still be caught.
    const detail = join(outDir(), 'detail.json');
    let detailExistedAtSeam = false;
    const late = compareStores({
      ...base,
      detail,
      beforeFinalSnapshot: () => {
        detailExistedAtSeam = existsSync(detail);
        writeFileSync(`${a}-wal`, '');
      },
    });
    assert.equal(detailExistedAtSeam, true);
    assert.equal(late.exitCode, 3);
    assert.equal(late.comparison.inputs.a.after.sidecars['-wal'].exists, true);
    // The artifact itself was written before that and records the pre-write check.
    assert.equal(JSON.parse(readFileSync(detail, 'utf8')).inputsUnchangedPreWrite, true);
    rmSync(`${a}-wal`);

    const added = compareStores({
      ...base,
      beforeFinalSnapshot: () => writeFileSync(join(dir, 'blobs-b', 'new.md'), 'new'),
    });
    assert.equal(added.exitCode, 3);
    assert.equal(added.comparison.inputsUnchanged, false);
    assert.deepEqual(
      [added.comparison.inputs.a.unchanged, added.comparison.inputs.b.unchanged],
      [true, true],
    );
    assert.deepEqual(added.comparison.inputs.directories.blobsB, {
      entriesBefore: 1,
      entriesAfter: 2,
      verification: 'sha256+size+mtime',
      unchanged: false,
    });
    assert.equal(added.comparison.inputs.directories.blobsA.unchanged, true);
    rmSync(join(dir, 'blobs-b', 'new.md'));

    const deleted = compareStores({
      ...base,
      beforeFinalSnapshot: () => rmSync(join(dir, 'blobs-b', 'same.md')),
    });
    assert.equal(deleted.exitCode, 3);
    assert.deepEqual(deleted.comparison.inputs.directories.blobsB, {
      entriesBefore: 1,
      entriesAfter: 0,
      verification: 'sha256+size+mtime',
      unchanged: false,
    });

    // Same size, same mtime, different bytes: only a re-hash can see it.
    // (A whole-second mtime, so utimes can restore it exactly.)
    const target = join(dir, 'blobs-a', 'same.md');
    utimesSync(target, 1_700_000_000, 1_700_000_000);
    const stamp = statSync(target);
    const stealth = compareStores({
      ...base,
      beforeFinalSnapshot: () => {
        writeFileSync(target, 'SAME');
        utimesSync(target, 1_700_000_000, 1_700_000_000);
      },
    });
    assert.deepEqual(
      [statSync(target).size, statSync(target).mtimeMs],
      [stamp.size, stamp.mtimeMs],
    );
    assert.equal(stealth.exitCode, 3);
    assert.equal(stealth.comparison.inputs.directories.blobsA.unchanged, false);
    writeFileSync(target, 'same');
    writeFileSync(join(dir, 'blobs-b', 'same.md'), 'same');

    const pjA = join(dir, 'pa.json');
    const pjB = join(dir, 'pb.json');
    for (const path of [pjA, pjB]) writeFileSync(path, JSON.stringify({ id: 'p1', name: 'n' }));
    const withProject = { ...base, 'project-json-a': pjA, 'project-json-b': pjB };
    assert.equal(compareStores(withProject).exitCode, 0);
    const rewritten = compareStores({
      ...withProject,
      beforeFinalSnapshot: () => writeFileSync(pjB, JSON.stringify({ id: 'p2', name: 'n' })),
    });
    assert.equal(rewritten.exitCode, 3);
    assert.deepEqual(rewritten.comparison.inputs.projectJson, { a: true, b: false });
    assert.deepEqual(
      [rewritten.comparison.inputs.a.unchanged, rewritten.comparison.inputs.b.unchanged],
      [true, true],
    );

    const edited = compareStores({
      ...base,
      beforeFinalSnapshot: () => writeFileSync(join(dir, 'blobs-a', 'same.md'), 'longer text'),
    });
    assert.equal(edited.exitCode, 3);
    assert.equal(edited.comparison.inputs.directories.blobsA.unchanged, false);
  });

  it('canonicalises database paths and checks sidecars beside both names', () => {
    const real = caseDir();
    const links = outDir();
    const clean = buildStore(real, 'clean.db');
    const db = buildStore(real, 'store.db');
    const alias = join(links, 'alias.db');
    symlinkSync(db, alias);

    // No sidecar anywhere: the alias compares equal and is reported as an alias.
    const plain = run(['--a', alias, '--b', clean, '--json']);
    assert.equal(plain.status, 0, plain.stderr);
    const summary = JSON.parse(plain.stdout);
    assert.deepEqual(
      [summary.comparison.inputs.a.aliased, summary.comparison.inputs.b.aliased],
      [true, false],
    );
    assert.equal(summary.comparison.inputs.a.before.db.sha256, sha(db));
    assert.equal(summary.runMetadata.paths.a, alias);
    assert.match(summary.runMetadata.paths.aReal, /store\.db$/);
    assert.notEqual(summary.runMetadata.paths.aReal, alias);
    assert.match(run(['--a', alias, '--b', clean]).stdout, /supplied path is an alias/);

    // A WAL beside the REAL file is invisible next to the alias name; it must still block.
    writeFileSync(`${db}-wal`, 'uncheckpointed frames');
    assert.equal(existsSync(`${alias}-wal`), false);
    const hiddenWal = runJson(alias, clean);
    assert.equal(hiddenWal.status, 4, hiddenWal.stderr);
    assert.match(
      hiddenWal.summary.comparison.coverage.blocking[0],
      /^A: a 21-byte -wal sidecar exists;/,
    );
    assert.equal(hiddenWal.summary.comparison.inputs.a.before.sidecars['-wal'].exists, true);
    rmSync(`${db}-wal`);

    // A journal beside the real file, reached through the alias.
    writeFileSync(`${db}-journal`, 'j');
    const hiddenJournal = runJson(clean, alias);
    assert.equal(hiddenJournal.status, 4);
    assert.match(
      hiddenJournal.summary.comparison.coverage.blocking[0],
      /^B: a -journal sidecar exists \(/,
    );
    rmSync(`${db}-journal`);

    // Sidecars beside the alias name are checked too.
    writeFileSync(`${alias}-wal`, 'stray');
    const besideAlias = runJson(alias, clean);
    assert.equal(besideAlias.status, 4);
    assert.match(
      besideAlias.summary.comparison.coverage.blocking[0],
      /-wal sidecar exists beside the supplied alias path/,
    );
    assert.equal(besideAlias.summary.comparison.inputs.a.before.aliasSidecars['-wal'].exists, true);
    rmSync(`${alias}-wal`);

    // A symlinked parent directory resolves to the real file: no alias, WAL still seen.
    const dirLink = join(links, 'dir-link');
    symlinkSync(real, dirLink);
    writeFileSync(`${db}-wal`, 'frames');
    const viaDir = runJson(join(dirLink, 'store.db'), clean);
    assert.equal(viaDir.status, 4);
    assert.equal(viaDir.summary.comparison.inputs.a.aliased, false);
    rmSync(`${db}-wal`);

    // A hard link cannot be traced by path: reported, and blocking under --require-complete.
    const hard = join(links, 'hard.db');
    linkSync(db, hard);
    const linked = runJson(hard, clean);
    assert.equal(linked.status, 0, linked.stderr);
    assert.equal(linked.summary.comparison.inputs.a.hardLinks, 2);
    assert.match(
      linked.summary.comparison.coverage.gaps[0],
      /^A: the database file has 2 hard links/,
    );
    assert.match(linked.stderr, /warning: A: the database file has 2 hard links/);
    const strict = runJson(hard, clean, [...fullInputs(links), '--require-complete']);
    assert.equal(strict.status, 4);
    assert.match(strict.summary.comparison.coverage.blocking[0], /2 hard links/);
    rmSync(hard);
    assert.equal(runJson(db, clean, [...fullInputs(outDir()), '--require-complete']).status, 0);
  });

  it('reads FTS options only from top-level, unquoted arguments', () => {
    const base = 'CREATE TABLE base (id INTEGER PRIMARY KEY, body TEXT)';
    const run1 = (sqlA, sqlB = sqlA) => {
      const { dir, a, b } = pair(`${base}; ${sqlA}`, `${base}; ${sqlB}`);
      const res = runJson(a, b, [...fullInputs(dir), '--require-complete']);
      const x = res.summary.comparison.coverage.excluded.find((e) => e.name === 'x');
      return { res, x, tables: res.summary.comparison.tables };
    };

    // One quoted column literally named `a, content=base, b`: content-bearing.
    const quoted = `CREATE VIRTUAL TABLE x USING fts5("a, content=base, b")`;
    const tricky = run1(
      `${quoted}; INSERT INTO x VALUES ('text on a')`,
      `${quoted}; INSERT INTO x VALUES ('text on b')`,
    );
    assert.deepEqual(
      [tricky.x.class, tricky.x.dependsOn, tricky.x.rebuildable],
      ['fts-content-compared', 'x_content', true],
    );
    assert.equal(tricky.res.status, 1, tricky.res.stderr);
    assert.equal(tricky.tables.x_content.changed, 1);
    assert.deepEqual(tricky.res.summary.comparison.coverage.ftsContentCompared, [
      'brain_fts_content',
      'x_content',
    ]);

    // Columns that merely look like the option.
    for (const columns of ['content', '"content"', '"content=base"', "body, 'content=base'"]) {
      const r = run1(`CREATE VIRTUAL TABLE x USING fts5(${columns})`);
      assert.equal(r.x.class, 'fts-content-compared', columns);
      assert.equal(r.res.status, 0, `${columns}: ${r.res.stderr}`);
      assert.equal(r.tables.x_content.presence, 'both', columns);
    }

    // A real option, bare or quoted, is still external content over a compared table.
    for (const option of ['content=base', "content='base'", 'content="base"', 'content = base']) {
      const r = run1(`CREATE VIRTUAL TABLE x USING fts5(body, ${option}, content_rowid='id')`);
      assert.deepEqual(
        [r.x.class, r.x.dependsOn, r.x.rebuildable],
        ['fts-external-content', 'base', true],
        option,
      );
      assert.equal(r.res.status, 0, `${option}: ${r.res.stderr}`);
    }

    // SQLite refuses to create a table from text it cannot parse, so the
    // unreadable shapes are exercised on the tokenizer directly.
    const read = (args) => readFtsContent(`CREATE VIRTUAL TABLE x USING fts5(${args}`);
    assert.deepEqual(read('"a, content=base, b")'), { kind: 'content-bearing' });
    assert.deepEqual(read("'it''s, content=base', [c, content=base], `d``, content=base`)"), {
      kind: 'content-bearing',
    });
    assert.deepEqual(read('body, CONTENT = "ba""se", tokenize = \'porter ascii\')'), {
      kind: 'external',
      target: 'ba"se',
    });
    assert.deepEqual(read("body, tokenize = 'unicode61 separators '',''', content=[b,c])"), {
      kind: 'external',
      target: 'b,c',
    });
    assert.deepEqual(read("body, content='')"), { kind: 'contentless' });
    assert.deepEqual(read('body, content=)'), { kind: 'contentless' });
    for (const bad of [
      '"a, content=base)',
      "body, content='base)",
      'body, content=base',
      'body, content=base) garbage',
      'body, content=base, content=other)',
      'body, content=a b)',
      "body, content='a' 'b')",
      'body, mystery=1)',
      'body], content=base)',
    ]) {
      assert.equal(read(bad).kind, 'unproven', bad);
    }
    assert.equal(readFtsContent('CREATE VIRTUAL TABLE g USING rtree(id, a, b)'), null);
    assert.equal(readFtsContent('CREATE TABLE t (x)'), null);
    // The module is found outside the table name, however the name is quoted.
    assert.deepEqual(
      readFtsContent('CREATE VIRTUAL TABLE "q USING fts5(content=base)" USING fts5(body)'),
      { kind: 'content-bearing' },
    );
    assert.equal(
      readFtsContent('CREATE VIRTUAL TABLE "q USING fts5(content=base)" USING rtree(id, a, b)'),
      null,
    );
    assert.deepEqual(
      readFtsContent('create virtual table if not exists main.[x y] using FTS4(body, content="t")'),
      { kind: 'external', target: 't' },
    );

    // Contentless stays unproven.
    const contentless = run1(`CREATE VIRTUAL TABLE x USING fts5(body, content='')`);
    assert.deepEqual([contentless.x.class, contentless.x.rebuildable], ['fts-unproven', false]);
    assert.equal(contentless.res.status, 4);
  });
});
