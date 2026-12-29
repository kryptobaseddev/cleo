/**
 * An import of many tasks is sealed as an import, so a server can refuse one of
 * its tasks and take the others (T16541). Real import code on a real store.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Task } from '@cleocode/contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { importTasks } from '../../../../admin/import.js';
import { importFromPackage } from '../../../../admin/import-tasks.js';
import { exportSnapshot, importSnapshot } from '../../../../snapshot/index.js';
import { coreTaskImport } from '../../../../tasks/task-import.js';
import { updateTask } from '../../../../tasks/update.js';
import { getTaskAccessor } from '../../../data-accessor.js';
import { runAsImport } from '../../write-actor.js';
import { all, type Device, seal, shared, sync } from './display-key-fixture.js';

let a: Device;
/** The last transaction before the write under test. */
let last: number;

beforeEach(async () => {
  [a] = (await shared('a')) as [Device];
  sync(a);
  last = Number(all(a, 'SELECT coalesce(max(local_seq), 0) AS n FROM _sync_txn')[0]?.n);
});

const task = (id: string): Task => ({
  ...{ id, title: `Imported ${id}`, description: `An imported task ${id}`, type: 'task' },
  ...{ status: 'pending', priority: 'medium', createdAt: '2026-07-01T08:00:00.000Z' },
});

/** Kind and command of what was sealed since. */
function sealed(): Array<{ kind: unknown; op: unknown }> {
  seal(a);
  return all(
    a,
    `SELECT kind, json_extract(actor, '$.op') AS op FROM _sync_txn WHERE local_seq > ${last} ORDER BY local_seq`,
  ).map(({ kind, op }) => ({ kind, op }));
}

describe('an import is sealed as an import (T16541)', () => {
  it('from a file', async () => {
    const file = join(a.root, 'import.json');
    writeFileSync(file, JSON.stringify([task('T300'), task('T301')]));
    expect(await importTasks(a.root, { file })).toMatchObject({ imported: 2 });
    expect(sealed()).toEqual([{ kind: 'import', op: null }]);
  });

  it('from a file that reopens a task, under the name of the reopen', async () => {
    const file = join(a.root, 'import.json');
    writeFileSync(file, JSON.stringify([task('T300')]));
    await importTasks(a.root, { file });
    a.db.exec(
      "UPDATE tasks_tasks SET status = 'done', completed_at = '2026-12-25T00:00:00.000Z', pipeline_stage = 'contribution' WHERE id = 'T300'",
    );
    seal(a);
    last = Number(all(a, 'SELECT max(local_seq) AS n FROM _sync_txn')[0]?.n);
    await importTasks(a.root, { file, onDuplicate: 'overwrite' });
    expect(sealed()).toEqual([{ kind: 'import', op: 'tasks.reopen' }]);
  });

  it('from JSON text', async () => {
    const text = JSON.stringify([task('T300'), task('T301')]);
    expect(await coreTaskImport(a.root, text)).toMatchObject({ imported: 2 });
    expect(sealed()).toEqual([{ kind: 'import', op: null }]);
  });

  it('from the package of another project', async () => {
    const tasks = [task('T900'), task('T901')];
    const result = await importFromPackage(
      {
        $schema: 'https://cleo.dev/schemas/export-package.json',
        _meta: {
          ...{ format: 'cleo-export', version: '1.0.0', exportedAt: '2026-01-01T00:00:00.000Z' },
          source: { project: 'elsewhere', cleo_version: '0.0.0', nextId: 1 },
          ...{ checksum: '0', taskCount: tasks.length, exportMode: 'full' },
        },
        selection: { mode: 'full', rootTaskIds: [], includeChildren: false },
        ...{ idMap: {}, tasks },
        relationshipGraph: { hierarchy: {}, dependencies: {}, roots: [] },
      },
      { cwd: a.root },
    );
    expect(result.imported).toBe(2);
    expect(sealed().filter((t) => t.kind !== 'write')).toEqual([{ kind: 'import', op: null }]);
  });

  it('from a snapshot', async () => {
    const snapshot = await exportSnapshot(a.root);
    const [some] = snapshot.tasks;
    if (!some) throw new Error('the snapshot is empty');
    const { uid: _uid, birthFp: _fp, ...plain } = some;
    const tasks = ['T300', 'T301'].map((id) => ({ ...plain, id, title: id, parentId: undefined }));
    expect(await importSnapshot({ ...snapshot, tasks }, a.root)).toMatchObject({ added: 2 });
    expect(sealed()).toEqual([{ kind: 'import', op: null }]);
  });

  it('leaves an ordinary write one, after an import and at the same time', async () => {
    const accessor = await getTaskAccessor(a.root);
    const add = (id: string) =>
      accessor.transaction((tx) => tx.insertNewTask(task(id), { origin: 'imported' }));
    await Promise.all([runAsImport(() => add('T300')), add('T301')]);
    await updateTask({ taskId: 'T300', title: 'a plain edit' }, a.root);
    expect(sealed().map((t) => t.kind)).toEqual(['import', 'write', 'write']);
  });
});
