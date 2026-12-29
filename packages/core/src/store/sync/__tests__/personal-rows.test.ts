/**
 * Two people share a project: each uploads the personal rows they inserted,
 * whoever changed them last, and no row of the other person (T16087).
 * `fixtures/personal-rows.json` is shared with cleo-nexus, which reads the same
 * rows after the switch.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { all, type Device, device, quiet, write } from '../apply/__tests__/display-key-fixture.js';
import { type LeftOutReason, readForUpload, type UploadPage } from '../upload-read.js';

type Name = 'a' | 'b' | 'c';
type Values = Record<string, string | number>;
interface Fixture {
  replicas: Record<Name, string>;
  personOf: Record<Name, string | null>;
  rows: Array<{
    table: string;
    id: string;
    values: Values;
    insertedBy: Name;
    changedBy?: Name;
    change?: Values;
    deletedBy?: Name;
    insertLost?: boolean;
  }>;
  people: Record<
    string,
    {
      replica: Name;
      sees: { shared: string[]; personal: string[] };
      deleted: string[];
      leftOut: Record<string, Partial<Record<LeftOutReason, number>>>;
    }
  >;
}

const fixture = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures/personal-rows.json'), 'utf8'),
) as Fixture;
const SHARED = 'project:0192ffff-7f00-7000-8000-000000016087';

const text = (v: string | number): string => (typeof v === 'number' ? String(v) : `'${v}'`);

/** Everybody writes their part, and every store has everything. */
async function stores(): Promise<Record<Name, Device>> {
  const d = { a: await device('a'), b: await device('b'), c: await device('c') };
  for (const { table, id, values, insertedBy } of fixture.rows) {
    // The uid of an audit row comes from its id.
    const minted = table === 'tasks_audit_log' ? {} : { uid: `uid-${id}`, birth_fp: `fp-${id}` };
    const row = { id, ...values, ...minted };
    write(
      d[insertedBy],
      `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).map(text).join(', ')})`,
    );
  }
  quiet(Object.values(d));
  for (const { table, id, changedBy, change, deletedBy } of fixture.rows) {
    if (changedBy && change) {
      const set = Object.entries(change).map(([column, v]) => `${column} = ${text(v)}`);
      write(d[changedBy], `UPDATE ${table} SET ${set.join(', ')} WHERE id = '${id}'`);
    }
    if (deletedBy) write(d[deletedBy], `DELETE FROM ${table} WHERE id = '${id}'`);
  }
  quiet(Object.values(d));
  for (const { id } of fixture.rows.filter((r) => r.insertLost)) {
    for (const { db } of [d.a, d.b]) {
      // As in a store that began with a checkpoint: the row is there, its insert is not.
      const gone = db
        .prepare(
          `UPDATE _sync_inbox SET txn_json = json_set(txn_json, '$.ops', json('[]'))
            WHERE EXISTS (SELECT 1 FROM json_each(txn_json, '$.ops') e
                           WHERE e.value ->> '$.u' = ? AND e.value ->> '$.o' = 'I')`,
        )
        .run(`uid-${id}`);
      expect(gone.changes).toBe(1);
    }
  }
  return d;
}

it('each person uploads the personal rows they inserted, and none of the other', async () => {
  const devices = await stores();
  const personOfReplica = new Map(
    (Object.keys(fixture.replicas) as Name[]).map((n) => [
      fixture.replicas[n],
      fixture.personOf[n],
    ]),
  );
  for (const [person, want] of Object.entries(fixture.people)) {
    const d = devices[want.replica];
    const personal = `personal:${SHARED.slice(8)}:${person}`;
    const pages: UploadPage[] = [];
    const { leftOut } = readForUpload(d.db, {
      scope: 'project',
      replica: d.id,
      streams: { 'portable-project': SHARED, 'portable-personal': personal },
      isMine: (replica) => {
        const author = replica === null ? null : (personOfReplica.get(replica) ?? null);
        return author === null ? null : author === person;
      },
      onPage: (page) => pages.push(page),
    });
    const idOf = new Map(
      fixture.rows.map(({ table, id }) => {
        const [row] = all(d, `SELECT uid FROM ${table} WHERE id = '${id}'`);
        return [`${table} ${String(row?.uid ?? `uid-${id}`)}`, id];
      }),
    );
    const ids = (stream: string, deleted: boolean): string[] =>
      pages
        .filter((p) => p.stream === stream)
        .flatMap((p) => p.items.rows)
        .filter((r) => r.deleted === deleted)
        .flatMap((r) => idOf.get(`${r.tbl} ${r.uid}`) ?? [])
        .sort();
    expect(ids(SHARED, false), person).toEqual([...want.sees.shared].sort());
    expect(ids(personal, false), person).toEqual([...want.sees.personal].sort());
    expect([...ids(SHARED, true), ...ids(personal, true)], person).toEqual(want.deleted);
    expect(leftOut, person).toEqual(want.leftOut);
    // No text of another person in any page, conflicts included.
    const told = new Set(JSON.stringify(pages).match(/private [a-z-]+/g));
    expect([...told].sort(), person).toEqual(
      want.sees.personal.map((id) => `private ${id}`).sort(),
    );
  }
});
