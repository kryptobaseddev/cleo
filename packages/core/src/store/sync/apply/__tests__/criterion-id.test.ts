/**
 * An edited criterion gets a new derived id that its op does not name (T16294).
 * A criterion added later can take the old id, so whoever applies the ops must
 * derive the new one too.
 *
 * @task T16294
 * @task T16146
 */

import { expect, it } from 'vitest';
import { buildAcRowId } from '../../../../tasks/ac-identity.js';
import { listHeldOps } from '../../held.js';
import { withTriggersSuspended } from '../../trigger-classes.js';
import { all, type Device, device, pull, push, quiet, sync, write } from './display-key-fixture.js';

const idOf = (text: string): string => buildAcRowId('T1000', text);
const add = (uid: string, ordinal: number, text: string, id = idOf(text)): string =>
  `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, source_key, uid, birth_fp, created_at)
     VALUES ('${id}', 'T1000', ${ordinal}, '${text}', 'text', 'text:${ordinal}:${text}', '${uid}', 'fp-${uid}', '2026-12-28T00:00:00.000Z');`;
const drop = (...uids: string[]): string =>
  `DELETE FROM tasks_task_acceptance_criteria WHERE uid IN (${uids.map((u) => `'${u}'`).join(', ')});`;
/** An edit as the store writes it: the row leaves and returns with the same uid and a new id. */
const edit = (uid: string, ordinal: number, text: string): string =>
  drop(uid) + add(uid, ordinal, text);
const TASK = `INSERT INTO tasks_tasks (id, title, type, status, priority) VALUES ('T1000', 'list', 'epic', 'pending', 'medium');`;

const rows = (d: Device) =>
  all(d, 'SELECT uid, id, text FROM tasks_task_acceptance_criteria ORDER BY uid');
const settled = (d: Device, want: Record<string, string>): void => {
  expect(rows(d)).toEqual(
    Object.entries(want).map(([uid, text]) => ({ uid, id: idOf(text), text })),
  );
  expect(listHeldOps(d.db), 'an own write is held').toEqual([]);
  expect(all(d, "SELECT status, reason FROM _sync_inbox WHERE status <> 'applied'")).toEqual([]);
};

/** Two devices that share a task with these criteria. */
async function sharing(criteria: string): Promise<[Device, Device]> {
  const [a, b] = [await device('a'), await device('b')];
  write(a, TASK + criteria);
  for (const d of [a, b, a, b]) sync(d);
  return [a, b];
}

it('a criterion added with the text another one had before its edit applies on every device', async () => {
  const [a, b] = await sharing(add('one', 1, 'old'));
  write(a, edit('one', 1, 'new'));
  write(a, add('two', 2, 'old'));
  quiet([a, b]);
  for (const d of [a, b]) settled(d, { one: 'new', two: 'old' });
});

for (const known of [true, false]) {
  it(`its own device keeps both ids through a rebase, ${known ? 'after' : 'before'} the insert came back`, async () => {
    const [a, b] = await sharing(known ? add('one', 1, 'old') : '');
    if (!known) {
      write(a, add('one', 1, 'old'));
      push(a);
      pull(b);
    }
    write(a, edit('one', 1, 'new'));
    write(a, add('two', 2, 'old'));
    // The other device writes the same criterion, so a takes its own edit back and replays it.
    write(b, "UPDATE tasks_task_acceptance_criteria SET projection = 'b' WHERE uid = 'one';");
    push(b);
    pull(a);
    settled(a, { one: 'new', two: 'old' });
    quiet([a, b]);
    for (const d of [a, b]) settled(d, { one: 'new', two: 'old' });
  });
}

it('criteria that pass their texts along in one edit get the ids of their new texts', async () => {
  const [a, b] = await sharing(add('one', 1, 'x') + add('two', 2, 'y'));
  write(a, drop('one', 'two') + add('one', 1, 'y') + add('two', 2, 'z'));
  write(b, "UPDATE tasks_task_acceptance_criteria SET projection = 'b' WHERE uid = 'one';");
  push(b);
  pull(a);
  settled(a, { one: 'y', two: 'z' });
  quiet([a, b]);
  for (const d of [a, b]) settled(d, { one: 'y', two: 'z' });
});

it('a criterion left with its old id by an earlier version gives it up', async () => {
  const [a, b] = await sharing(add('one', 1, 'old'));
  write(a, edit('one', 1, 'new'));
  for (const d of [a, b]) sync(d);
  b.db.exec('BEGIN IMMEDIATE');
  withTriggersSuspended(b.db, ['capture'], 'forward', () =>
    b.db
      .prepare("UPDATE tasks_task_acceptance_criteria SET id = ? WHERE uid = 'one'")
      .run(idOf('old')),
  );
  b.db.exec('COMMIT');
  write(a, add('two', 2, 'old'));
  quiet([a, b]);
  for (const d of [a, b]) settled(d, { one: 'new', two: 'old' });
});

it('an id that does not derive from the text stays through an edit', async () => {
  const [a, b] = await sharing(add('one', 1, 'old', 'chosen'));
  write(a, "UPDATE tasks_task_acceptance_criteria SET text = 'new' WHERE uid = 'one';");
  quiet([a, b]);
  for (const d of [a, b]) expect(rows(d)).toEqual([{ uid: 'one', id: 'chosen', text: 'new' }]);
});
