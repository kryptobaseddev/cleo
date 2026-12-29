/**
 * A task taken back to open work stays open on every device, whichever command
 * did it, and evidence recorded before it is completed again is kept (T16357).
 *
 * Every reopen runs the real command code on a real store.
 *
 * @task T16357
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importTasks } from '../../../../admin/import.js';
import { applyTypeMatrixRepair } from '../../../../doctor/type-matrix-repair.js';
import { exportSnapshot, importSnapshot } from '../../../../snapshot/index.js';
import { uncancelTask } from '../../../../system/safestop.js';
import { addTask } from '../../../../tasks/add.js';
import { addBatchTasks } from '../../../../tasks/add-batch.js';
import { coreTaskCancel } from '../../../../tasks/engine-wrap.js';
import { coreTaskBulkMove, coreTaskReparent } from '../../../../tasks/task-reparent.js';
import { updateTask } from '../../../../tasks/update.js';
import { getTaskAccessor } from '../../../data-accessor.js';
import { updateTask as updateStoredTask } from '../../../tasks-sqlite.js';
import { listConflicts } from '../../conflicts.js';
import { all, type Device, quiet, shared, sync, write } from './display-key-fixture.js';

const insert = (id: string, type: string, parent: string | null = null): string =>
  `INSERT INTO tasks_tasks (id, title, description, type, status, priority, parent_id)
     VALUES ('${id}', 'row ${id}', 'seeded row ${id}', '${type}', 'pending', 'medium', ${parent ? `'${parent}'` : 'NULL'});`;
const close = (where: string, evidence: string): string =>
  `UPDATE tasks_tasks SET status = 'done', completed_at = '2026-12-25T00:00:00.000Z',
     pipeline_stage = CASE pipeline_stage WHEN 'cancelled' THEN 'cancelled' ELSE 'contribution' END,
     verification_json = '${evidence}' WHERE ${where};`;
const cancel = (id: string): string =>
  `UPDATE tasks_tasks SET status = 'cancelled', cancelled_at = '2026-12-25T00:00:00.000Z',
     pipeline_stage = 'cancelled' WHERE id = '${id}';`;
const child = (title: string, parentId: string) => ({
  title,
  description: `The new child ${title} of a done epic`,
  parentId,
  type: 'task' as const,
  acceptance: ['it works'],
});

/** Each command that reopens `id`, the rows it needs, and the command itself. */
const REOPENS: ReadonlyArray<{
  readonly name: string;
  readonly id: string;
  readonly rows: string;
  readonly from?: 'cancelled';
  readonly run: (root: string) => Promise<unknown>;
}> = [
  {
    name: 'update to pending',
    id: 'T100',
    rows: insert('T100', 'epic'),
    run: (root) => updateTask({ taskId: 'T100', status: 'pending' }, root),
  },
  {
    name: 'a new child',
    id: 'T110',
    rows: insert('T110', 'epic'),
    run: (root) => addTask(child('single child', 'T110'), root),
  },
  {
    name: 'a batch of new children',
    id: 'T120',
    rows: insert('T120', 'epic'),
    run: async (root) =>
      addBatchTasks({ tasks: [child('batch child', 'T120')] }, await getTaskAccessor(root), root),
  },
  {
    name: 'a move',
    id: 'T130',
    rows: insert('T130', 'epic') + insert('T131', 'task', 'T001'),
    run: (root) => coreTaskReparent(root, 'T131', 'T130'),
  },
  {
    name: 'a cancel that moves the children',
    id: 'T140',
    rows: insert('T140', 'epic') + insert('T141', 'epic') + insert('T142', 'task', 'T141'),
    run: (root) => coreTaskCancel(root, 'T141', { children: 'reparent', reparentTo: 'T140' }),
  },
  {
    name: 'a bulk move to pending',
    id: 'T150',
    rows: insert('T150', 'epic'),
    run: (root) => coreTaskBulkMove(root, ['T150'], { status: 'pending' }),
  },
  {
    name: 'the type-matrix repair',
    id: 'T160',
    rows:
      insert('T160', 'epic') +
      insert('T161', 'epic') +
      insert('T162', 'task', 'T161') +
      "UPDATE tasks_tasks SET type = 'task' WHERE id = 'T161';",
    run: (root) =>
      applyTypeMatrixRepair(root, [{ kind: 'reparent', taskId: 'T162', toParentId: 'T160' }]),
  },
  {
    name: 'an import that overwrites',
    id: 'T170',
    rows: insert('T170', 'epic'),
    run: async (root) => {
      const file = join(root, 'import.json');
      const task = await (await getTaskAccessor(root)).loadSingleTask('T170');
      writeFileSync(file, JSON.stringify([{ ...task, status: 'pending', completedAt: undefined }]));
      return importTasks(root, { file, onDuplicate: 'overwrite' });
    },
  },
  {
    name: 'update of a cancelled task to pending',
    id: 'T180',
    rows: insert('T180', 'epic'),
    from: 'cancelled',
    run: (root) => updateTask({ taskId: 'T180', status: 'pending' }, root),
  },
  {
    name: 'uncancel',
    id: 'T190',
    rows: insert('T190', 'epic'),
    from: 'cancelled',
    run: (root) => {
      writeFileSync(join(root, '.cleo', 'tasks.db'), '');
      return uncancelTask(root, { taskId: 'T190' });
    },
  },
  {
    name: 'a newer snapshot',
    id: 'T200',
    rows: insert('T200', 'epic'),
    run: async (root) => {
      const snapshot = await exportSnapshot(root);
      const updatedAt = new Date(Date.now() + 60_000).toISOString();
      const task = snapshot.tasks.find((t) => t.id === 'T200');
      if (!task) throw new Error('T200 is not in the snapshot');
      const newer = { ...task, status: 'pending', updatedAt };
      return importSnapshot({ ...snapshot, tasks: [newer] }, root);
    },
  },
  {
    name: 'the store update of the SDK',
    id: 'T210',
    rows: insert('T210', 'epic'),
    run: (root) => updateStoredTask('T210', { status: 'pending' }, root),
  },
];

const read = (d: Device, column: string) =>
  Object.fromEntries(
    REOPENS.map((r) => [
      r.name,
      all(d, `SELECT ${column} AS v FROM tasks_tasks WHERE id = '${r.id}'`)[0]?.v,
    ]),
  );
const every = (v: string) => Object.fromEntries(REOPENS.map((r) => [r.name, v]));
const taskConflicts = (d: Device) => listConflicts(d.db).filter((c) => c.table === 'tasks_tasks');

describe('a reopened task stays open on every device (T16357)', () => {
  it('whichever command reopened it, and its new evidence is kept', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    for (const r of REOPENS) {
      write(a, r.rows);
      write(a, r.from === 'cancelled' ? cancel(r.id) : close(`id = '${r.id}'`, '1'));
    }
    quiet([a, b]);
    expect(read(b, 'status')).toEqual(read(a, 'status'));
    expect(Object.values(read(b, 'status'))).not.toContain('pending');

    for (const r of REOPENS) await r.run(a.root);
    expect(read(a, 'status'), 'the commands reopened them here').toEqual(every('pending'));
    quiet([a, b]);
    expect(read(a, 'status'), 'its own changes came back').toEqual(every('pending'));
    expect(read(b, 'status')).toEqual(every('pending'));

    for (const r of REOPENS) {
      write(a, `UPDATE tasks_tasks SET verification_json = '2' WHERE id = '${r.id}'`);
      write(a, close(`parent_id = '${r.id}'`, '2') + close(`id = '${r.id}'`, '2'));
    }
    quiet([a, b]);
    for (const d of [a, b]) {
      expect(read(d, 'status')).toEqual(every('done'));
      expect(read(d, 'verification_json')).toEqual(every('2'));
      expect(taskConflicts(d)).toEqual([]);
    }
  }, 180_000);

  it('a write that reopens nothing keeps its own name', async () => {
    const [a] = (await shared('a')) as [Device];
    write(a, insert('T100', 'epic') + insert('T101', 'task', 'T100') + insert('T102', 'epic'));
    sync(a);
    const { n } = a.db.prepare('SELECT max(local_seq) AS n FROM _sync_txn').get() as { n: number };
    await updateTask({ taskId: 'T101', title: 'a plain edit' }, a.root);
    await addTask(child('under an open epic', 'T100'), a.root);
    await addBatchTasks(
      { tasks: [child('batch under an open epic', 'T100')] },
      await getTaskAccessor(a.root),
      a.root,
    );
    await coreTaskReparent(a.root, 'T101', 'T102');
    await coreTaskBulkMove(a.root, ['T101'], { status: 'pending' });
    sync(a);
    const actors = all(a, `SELECT DISTINCT actor FROM _sync_txn WHERE local_seq > ${n}`);
    expect(actors.length).toBeGreaterThan(0);
    expect(JSON.stringify(actors)).not.toMatch(/reopen|restore|unarchive/);
  }, 60_000);
});
