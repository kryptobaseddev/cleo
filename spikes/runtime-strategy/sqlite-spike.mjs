#!/usr/bin/env node
/**
 * T15379 bounded spike: equivalent `show`, `find`, and `store-bench` paths
 * under Node (`node:sqlite`) and Bun (`bun:sqlite` and `node:sqlite`),
 * including reproducing T15378 (`allowExtension: true` on macOS Bun).
 */
import { performance } from 'node:perf_hooks';

const t0 = performance.now();
const args = process.argv.slice(2);
const isBun = typeof globalThis.Bun !== 'undefined';

let driver = isBun ? 'bun:sqlite' : 'node:sqlite';
let allowExtension = false;
const positional = [];
for (const a of args) {
  if (a.startsWith('--driver=')) driver = a.slice('--driver='.length);
  else if (a === '--allow-extension') allowExtension = true;
  else positional.push(a);
}

async function openDb(dbPath, readOnly) {
  if (driver === 'bun:sqlite') {
    const { Database } = await import('bun:sqlite');
    // db-open-allowed: T15379 runtime benchmark spike on disposable/read-only copy
    const db = new Database(dbPath, readOnly ? { readonly: true } : { readwrite: true, create: false });
    if (readOnly) db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;');
    else
      db.exec(
        'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;',
      );
    return {
      queryGet: (sql, ...params) => db.query(sql).get(...params),
      queryAll: (sql, ...params) => db.query(sql).all(...params),
      exec: (sql) => db.exec(sql),
      run: (sql, ...params) => db.query(sql).run(...params),
      prepareGet: (sql) => {
        const s = db.query(sql);
        return (...p) => s.get(...p);
      },
      testExtension: () => {
        try {
          db.loadExtension('__nonexistent_probe__');
          return { supported: true, error: null };
        } catch (err) {
          const msg = String(err?.message ?? err);
          return {
            supported: !/SQLITE_OMIT_LOAD_EXTENSION|not authorized|extension loading/i.test(msg),
            error: msg,
          };
        }
      },
      close: () => db.close(),
    };
  }
  const { DatabaseSync } = await import('node:sqlite');
  // db-open-allowed: T15379 runtime benchmark spike on disposable/read-only copy
  const db = new DatabaseSync(dbPath, { readOnly, allowExtension });
  if (readOnly) db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;');
  else
    db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;',
    );
  return {
    queryGet: (sql, ...params) => db.prepare(sql).get(...params),
    queryAll: (sql, ...params) => db.prepare(sql).all(...params),
    exec: (sql) => db.exec(sql),
    run: (sql, ...params) => db.prepare(sql).run(...params),
    prepareGet: (sql) => {
      const s = db.prepare(sql);
      return (...p) => s.get(...p);
    },
    testExtension: () => {
      try {
        db.loadExtension('__nonexistent_probe__');
        return { supported: true, error: null };
      } catch (err) {
        const msg = String(err?.message ?? err);
        return {
          supported: !/SQLITE_OMIT_LOAD_EXTENSION|not authorized|extension loading|not allowed/i.test(
            msg,
          ),
          error: msg,
        };
      }
    },
    close: () => db.close(),
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p));
  return sorted[idx];
}

const runtimeLabel = isBun
  ? `bun-${globalThis.Bun.version}-${driver}`
  : `node-${process.version}-${driver}`;

const cmd = positional[0];
if (cmd === '--version') {
  process.stdout.write(
    `${JSON.stringify({
      success: true,
      data: { version: '2026.12.14-js-spike', runtime: runtimeLabel },
      meta: { operation: 'cli.version', runtime: runtimeLabel, duration_ms: performance.now() - t0 },
    })}\n`,
  );
  process.exit(0);
}

if (cmd === 'show') {
  const [, dbPath, taskId] = positional;
  const db = await openDb(dbPath, true);
  const row = db.queryGet(
    'SELECT id, title, description, status, priority, type, parent_id, size, created_at, updated_at, pipeline_stage, acceptance_json FROM tasks_tasks WHERE id = ?',
    taskId,
  );
  if (!row) {
    process.stderr.write(`not found: ${taskId}\n`);
    db.close();
    process.exit(4);
  }
  const depends = db
    .queryAll('SELECT depends_on FROM tasks_task_dependencies WHERE task_id = ?', taskId)
    .map((r) => r.depends_on);
  const acRows = db.queryAll(
    'SELECT id, ordinal, text FROM tasks_task_acceptance_criteria WHERE task_id = ? ORDER BY ordinal ASC',
    taskId,
  );
  db.close();
  process.stdout.write(
    `${JSON.stringify({
      success: true,
      data: {
        task: {
          id: row.id,
          title: row.title,
          description: row.description,
          status: row.status,
          priority: row.priority,
          type: row.type,
          parentId: row.parent_id,
          size: row.size,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          pipelineStage: row.pipeline_stage,
          acceptance: row.acceptance_json ? JSON.parse(row.acceptance_json) : [],
          depends,
        },
        acRows,
      },
      meta: { operation: 'tasks.show', runtime: runtimeLabel, duration_ms: performance.now() - t0 },
    })}\n`,
  );
  process.exit(0);
}

if (cmd === 'find') {
  const [, dbPath, query, limitArg] = positional;
  const limit = Number(limitArg ?? 20);
  const db = await openDb(dbPath, true);
  const pattern = `%${query.toLowerCase()}%`;
  const results = db.queryAll(
    `SELECT id, title, status, priority, type, parent_id
     FROM tasks_tasks
     WHERE status != 'archived'
       AND (lower(title) LIKE ? OR lower(COALESCE(description, '')) LIKE ? OR lower(COALESCE(labels_json, '')) LIKE ?)
     ORDER BY updated_at DESC, id ASC LIMIT ?`,
    pattern,
    pattern,
    pattern,
    limit,
  );
  db.close();
  process.stdout.write(
    `${JSON.stringify({
      success: true,
      data: { results, returned: results.length },
      meta: { operation: 'tasks.find', runtime: runtimeLabel, duration_ms: performance.now() - t0 },
    })}\n`,
  );
  process.exit(0);
}

if (cmd === 'store-bench') {
  const [, dbPath, itersArg] = positional;
  const iters = Number(itersArg ?? 50);
  if (!dbPath.startsWith('/tmp/') && !dbPath.startsWith('/private/tmp/')) {
    process.stderr.write(`SAFETY REFUSAL: store-bench only writes inside /tmp/: got ${dbPath}\n`);
    process.exit(2);
  }
  const openMs = [];
  for (let i = 0; i < iters; i++) {
    const s = performance.now();
    const d = await openDb(dbPath, false);
    openMs.push(performance.now() - s);
    d.close();
  }
  const db = await openDb(dbPath, false);
  const sqliteVersion = db.queryGet('SELECT sqlite_version() AS v')?.v ?? 'unknown';
  const extProbe = db.testExtension();
  const readOne = db.prepareGet('SELECT id, title, status, priority FROM tasks_tasks WHERE id = ?');
  const readMs = [];
  for (let i = 0; i < iters; i++) {
    const s = performance.now();
    const r = readOne('T003');
    if (!r) throw new Error('missing T003');
    readMs.push(performance.now() - s);
  }
  const writeMs = [];
  for (let i = 0; i < iters; i++) {
    const tid = `T98${String(i).padStart(4, '0')}`;
    const uid = `00000000-0000-4000-9000-${String(i).padStart(12, '0')}`;
    const s = performance.now();
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.run(
        `INSERT INTO tasks_tasks (id, title, description, status, priority, type, role, scope, parent_id, size, position, labels_json, notes_json, acceptance_json, files_json, pipeline_stage, created_at, updated_at, uid)
         VALUES (?, 'Bench write task', 'Disposable write', 'pending', 'medium', 'task', 'work', 'feature', 'T002', 'small', 999, '[]', '[]', '["AC1"]', '[]', 'implementation', '2026-12-21T08:00:00.000Z', '2026-12-21T08:00:00.000Z', ?)`,
        tid,
        uid,
      );
      db.run("UPDATE tasks_tasks SET title = 'Bench write task updated' WHERE id = ?", tid);
      db.run('DELETE FROM tasks_tasks WHERE id = ?', tid);
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
    writeMs.push(performance.now() - s);
  }
  db.close();
  openMs.sort((a, b) => a - b);
  readMs.sort((a, b) => a - b);
  writeMs.sort((a, b) => a - b);
  process.stdout.write(
    `${JSON.stringify({
      driver: runtimeLabel,
      allowExtension,
      sqliteVersion,
      extensionProbe: extProbe,
      iters,
      openMs: { p50: percentile(openMs, 0.5), p95: percentile(openMs, 0.95) },
      readMs: { p50: percentile(readMs, 0.5), p95: percentile(readMs, 0.95) },
      writeTxnMs: { p50: percentile(writeMs, 0.5), p95: percentile(writeMs, 0.95) },
    })}\n`,
  );
  process.exit(0);
}

process.stderr.write(
  'usage: sqlite-spike.mjs [--driver=node:sqlite|bun:sqlite] [--allow-extension] --version | show <db> <id> | find <db> <query> [limit] | store-bench <tmp-db> [iters]\n',
);
process.exit(2);
