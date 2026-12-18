/**
 * Read-only commands run no DDL (T15073 AC2), end to end through the CLI
 * dispatch pipeline: after the store exists, `cleo show`, `find`, `current`,
 * `list`, `briefing` and `session status`, each on a fresh connection,
 * execute no CREATE, DROP or ALTER statement (persistent or TEMP). The per-connection uid triggers are created on the first identity
 * write instead, so a write after the reads still gets its uid.
 *
 * @task T15073
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Task } from '@cleocode/contracts';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { closeAllDatabases, getDbPath } from '@cleocode/core/store/sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchRaw, resetCliDispatcher } from '../../dispatch/adapters/cli.js';

const DDL = /^\s*(?:CREATE|DROP|ALTER)\b/i;
let root: string;

/** The read-only commands measured: name, dispatch domain, operation, params. */
const READS = [
  ['show', 'tasks', 'show', { taskId: 'T001' }],
  ['find', 'tasks', 'find', { query: 'fixture' }],
  ['current', 'tasks', 'current', {}],
  ['list', 'tasks', 'list', {}],
  ['briefing', 'session', 'briefing.show', {}],
  ['session status', 'session', 'status', {}],
] as const;

const task = (id: string): Task => ({
  id,
  title: 'no ddl fixture ' + id,
  description: 'Read-only DDL fixture',
  status: 'pending',
  priority: 'medium',
  type: 'task',
  createdAt: new Date().toISOString(),
});

/** Every DDL statement prepared or executed while `fn` runs. */
async function ddlDuring(fn: () => Promise<void>): Promise<string[]> {
  const seen: string[] = [];
  const note = (sql: string) => {
    for (const stmt of sql.split(';')) if (DDL.test(stmt)) seen.push(stmt.trim().slice(0, 120));
  };
  const exec = vi.spyOn(DatabaseSync.prototype, 'exec');
  const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
  try {
    await fn();
    await awaitBackgroundOps();
    for (const [sql] of exec.mock.calls) note(String(sql));
    for (const [sql] of prepare.mock.calls) note(String(sql));
  } finally {
    exec.mockRestore();
    prepare.mockRestore();
  }
  return seen;
}

/** Close every handle so the next command opens the store as a new CLI call does. */
async function freshProcess(): Promise<void> {
  await awaitBackgroundOps();
  await closeAllDatabases();
  resetCliDispatcher();
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-read-no-ddl-')));
  mkdirSync(join(root, '.cleo'));
  mkdirSync(join(root, '.git'));
  mkdirSync(join(root, 'home'));
  vi.stubEnv('CLEO_ROOT', root);
  vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
  vi.stubEnv('CLEO_HOME', join(root, 'home'));
  const accessor = await getTaskAccessor(root);
  await accessor.upsertSingleTask(task('T001'));
  // Settle the open-time work a brand-new store still does once (brain and
  // nexus stores are created on the first command that reads them).
  for (const [, domain, op, params] of READS) {
    await freshProcess();
    await dispatchRaw('query', domain, op, { ...params });
  }
  await freshProcess();
});

afterEach(async () => {
  await freshProcess();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('read-only commands run no DDL (T15073)', () => {
  it.each(
    READS,
  )('cleo %s executes zero CREATE, DROP or ALTER statements', async (_name, domain, op, params) => {
    const ddl = await ddlDuring(async () => {
      const response = await dispatchRaw('query', domain, op, { ...params });
      expect(response.success, JSON.stringify(response.error)).toBe(true);
    });
    expect(ddl).toEqual([]);
  });

  it('a write after the reads still gets its uid from the lazily created trigger', async () => {
    await dispatchRaw('query', 'tasks', 'show', { taskId: 'T001' });
    await (await getTaskAccessor(root)).upsertSingleTask(task('T002'));
    await awaitBackgroundOps();
    const db = new DatabaseSync(getDbPath(root), { readOnly: true });
    try {
      const row = db.prepare("SELECT uid FROM tasks_tasks WHERE id = 'T002'").get() as {
        uid: string | null;
      };
      expect(row.uid).toBeTruthy();
    } finally {
      db.close();
    }
  });
});
