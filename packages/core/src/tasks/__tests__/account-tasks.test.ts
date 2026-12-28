/**
 * Account tasks (T16053): tasks that belong to no project, on the real global
 * store, with nothing written to the project beside them.
 *
 * @task T16053
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { globalNativeDb } from '../../memory/global-brain.js';
import { _resetDualScopeDbCache } from '../../store/dual-scope-db.js';
import { setCaptureEnabled } from '../../store/sync/capture.js';
import { ACCOUNT_TASK_STATUS_LEAVE_OPS } from '../../store/sync/merge/rules.js';
import {
  addAccountTask,
  cancelAccountTask,
  completeAccountTask,
  listAccountTasks,
  reopenAccountTask,
  showAccountTask,
  updateAccountTask,
} from '../account-tasks.js';

vi.setConfig({ testTimeout: 30_000 });

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../migrations/sync-journal');
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-account-tasks-'));
  mkdirSync(join(dir, 'home'));
  vi.stubEnv('CLEO_HOME', join(dir, 'home'));
  // No project: these commands must not need one, or create one.
  vi.stubEnv('CLEO_DIR', join(dir, 'nowhere', '.cleo'));
  vi.stubEnv('CLEO_ROOT', join(dir, 'nowhere'));
});

afterEach(() => {
  vi.useRealTimers();
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('account tasks (T16053)', () => {
  it('creates, reads, edits, finishes, cancels and opens again, without a project', async () => {
    const made = await addAccountTask({ title: ' Renew the domain ', note: 'before May' });
    expect(made).toMatchObject({
      title: 'Renew the domain',
      note: 'before May',
      status: 'pending',
      priority: 'medium',
      outcome: null,
      closedAt: null,
    });
    expect(made.id.endsWith(made.ref)).toBe(true);
    expect(await showAccountTask(made.ref)).toEqual(made);

    const edited = await updateAccountTask(made.ref, { status: 'active', note: '' });
    expect(edited).toMatchObject({ status: 'active', note: null, title: 'Renew the domain' });
    expect(edited.updatedAt > made.updatedAt).toBe(true);

    const done = await completeAccountTask(made.id, { outcome: 'https://example.com/receipt' });
    expect(done).toMatchObject({ status: 'done', outcome: 'https://example.com/receipt' });
    expect(done.closedAt).toBe(done.updatedAt);
    await expect(cancelAccountTask(made.ref, { outcome: 'no' })).rejects.toThrow('already done');

    await expect(updateAccountTask(made.ref, { status: 'active' })).rejects.toMatchObject({
      fix: expect.stringContaining('account-task reopen'),
    });

    const opened = await reopenAccountTask(made.ref);
    await expect(reopenAccountTask(made.ref)).rejects.toThrow('already open');
    expect(opened).toMatchObject({ status: 'pending', outcome: null, closedAt: null });
    expect(await cancelAccountTask(made.ref, { outcome: 'not needed' })).toMatchObject({
      status: 'cancelled',
      outcome: 'not needed',
    });
    expect(existsSync(join(dir, 'nowhere'))).toBe(false);
  });

  it('lists open tasks by priority, with the total of every page', async () => {
    // One millisecond apart, so the creation order is known.
    let clock = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: clock });
    const add = (title: string, priority?: string) => {
      clock += 1;
      vi.setSystemTime(clock);
      return addAccountTask({ title, priority });
    };
    for (const [title, priority] of [
      ['a', 'low'],
      ['b', 'critical'],
      ['c', 'medium'],
      ['d', 'medium'],
    ])
      await add(title, priority);
    const closed = await add('e');
    await completeAccountTask(closed.ref, { outcome: 'done' });

    const titles = async (options = {}) => {
      const { tasks, total } = await listAccountTasks(options);
      return [tasks.map((t) => t.title).join(''), total];
    };
    expect(await titles()).toEqual(['bcda', 4]);
    expect(await titles({ limit: 2, offset: 1 })).toEqual(['cd', 4]);
    expect(await titles({ status: 'done' })).toEqual(['e', 1]);
    expect(await titles({ all: true, limit: 0 })).toEqual(['bcdea', 5]);
    await expect(listAccountTasks({ limit: -1 })).rejects.toThrow('whole number');
  });

  it('refuses an edit on an outdated version and names the current one', async () => {
    const made = await addAccountTask({ title: 'one' });
    const newer = await updateAccountTask(made.ref, { title: 'two' });
    for (const stale of [
      updateAccountTask(made.ref, { title: 'three', expectedVersion: made.version }),
      completeAccountTask(made.ref, { outcome: 'x', expectedVersion: made.version }),
      cancelAccountTask(made.ref, { outcome: 'x', expectedVersion: made.version }),
    ])
      await expect(stale).rejects.toMatchObject({
        code: ExitCode.VERSION_CONFLICT,
        message: expect.stringContaining(newer.version),
      });
    expect(await showAccountTask(made.ref)).toEqual(newer);
    // A pull can bring another device's title and leave updated_at alone.
    (await globalNativeDb()).exec("UPDATE main.account_tasks SET title = 'merged'");
    await expect(
      updateAccountTask(made.ref, { title: 'four', expectedVersion: newer.version }),
    ).rejects.toMatchObject({ code: ExitCode.VERSION_CONFLICT });
    const { version } = await showAccountTask(made.ref);
    await updateAccountTask(made.ref, { title: 'four', expectedVersion: version });
  });

  it('refuses closing without an outcome, bad values and unknown tasks', async () => {
    const { ref } = await addAccountTask({ title: 'one' });
    await expect(completeAccountTask(ref, { outcome: ' ' })).rejects.toThrow('result is empty');
    await expect(cancelAccountTask(ref, { outcome: '' })).rejects.toThrow('reason is empty');
    await expect(updateAccountTask(ref, { status: 'done' })).rejects.toThrow('cannot close');
    await expect(updateAccountTask(ref, {})).rejects.toThrow('nothing to change');
    await expect(addAccountTask({ title: '' })).rejects.toThrow('title is empty');
    await expect(addAccountTask({ title: 'x', priority: 'urgent' })).rejects.toMatchObject({
      fix: 'Use one of: critical, high, medium, low.',
    });
    // A project task id never reaches this store.
    for (const unknown of ['T123', '%', 'ffffffffffff'])
      await expect(showAccountTask(unknown)).rejects.toMatchObject({ code: ExitCode.NOT_FOUND });
  });

  it('writes each change in one capture frame, for the home stream', async () => {
    const db = await globalNativeDb();
    setCaptureEnabled(db, 'global', true, { schemaRoot: SYNC_SCHEMA });
    const { id } = await addAccountTask({ title: 'syncs' });
    const row = db.prepare('SELECT uid FROM main.account_tasks WHERE id = ?').get(id);
    expect(row?.uid).toEqual(expect.any(String));
    const captures = () =>
      db.prepare("SELECT frame, kind FROM _sync_capture WHERE tbl = 'account_tasks'").all();
    expect(captures()).toEqual([{ frame: expect.any(String), kind: 'write' }]);
    // The reopen names its operation, or other devices would keep the task closed.
    await completeAccountTask(id, { outcome: 'x' });
    await reopenAccountTask(id);
    const actors = db.prepare('SELECT DISTINCT actor FROM _sync_frame WHERE actor IS NOT NULL');
    expect(actors.all().map((r) => JSON.parse(String(r.actor)).op)).toEqual(
      ACCOUNT_TASK_STATUS_LEAVE_OPS,
    );
  });
});
