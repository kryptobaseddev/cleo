/**
 * A store read for its first upload (T16500): what is in the pages, what is
 * counted instead, and that report and pages fit each other. Temporary stores
 * with made-up rows only.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { READABLE_SYNC_LIMITS } from '@cleocode/contracts/readable-sync';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMigratedStore } from '../../__tests__/migrated-store.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../dual-scope-db.js';
import {
  ROW_IDENTITY_META_TABLE,
  ROW_IDENTITY_RECIPE,
  ROW_IDENTITY_RECIPE_KEY,
} from '../../row-identity.js';
import { finishCaptureFrame, openCaptureFrame, setCaptureEnabled } from '../capture.js';
import { recordConflicts, resolveConflict } from '../conflicts.js';
import { setSyncFlag } from '../flags.js';
import { encodeHlc } from '../hlc.js';
import { activeReplica, ensureProjectReplica } from '../replica.js';
import { ReplicaRegistry } from '../replica-registry.js';
import { readRowMeta, upsertRowMeta } from '../row-meta.js';
import { sealPending } from '../sealer.js';
import { canonicalJson } from '../sealer-values.js';
import { checksumText, syncRowMergeText, syncRowValuesText } from '../sync-row.js';
import { recordUidAlias } from '../uid-alias.js';
import { readForUpload, type UploadPage, type UploadReadOptions } from '../upload-read.js';

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../../migrations/sync-journal');
const SHARED = 'project:0192ffff-7f00-7000-8000-000000016500';
const PERSONAL = `personal:${SHARED.slice(8)}:me`;
const OTHER = '0192ffff-7f00-7000-8000-00000000000b';
const STRANGER = '0192ffff-7f00-7000-8000-00000000000c';
/** An operation that may leave a finished status. */
const LEAVE = 'tasks.reopen';
const NOW = '2026-12-29T12:00:00.000Z';

let dir: string;
let path: string;
let db: DatabaseSync;
let replica: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-upload-read-'));
  mkdirSync(join(dir, 'cleo'), { recursive: true });
  vi.stubEnv('CLEO_HOME', join(dir, 'cleo'));
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  path = join(dir, 'a', '.cleo', 'cleo.db');
  await createMigratedStore(path);
  db = getDualScopeNativeDb(await openDualScopeDbAtPath('project', path));
  db.prepare(
    `INSERT INTO ${ROW_IDENTITY_META_TABLE} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ).run(ROW_IDENTITY_RECIPE_KEY, ROW_IDENTITY_RECIPE);
  setCaptureEnabled(db, 'project', true, { schemaRoot: SYNC_SCHEMA });
  setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_SCHEMA, allowUnreleased: true });
  const registry = new ReplicaRegistry(join(dir, 'registry.json'), 'dev-a');
  ensureProjectReplica(db, { dbPath: path, mode: 'test', registry });
  replica = activeReplica(db, 'project')?.replicaId ?? '';
});

afterEach(() => {
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function write(sql: string, actorOp?: string): void {
  db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(db, 'write', actorOp ? JSON.stringify({ op: actorOp }) : null);
  db.exec(sql);
  finishCaptureFrame(db, frame);
  db.exec('COMMIT');
}

function seal(): void {
  const out = sealPending(db, {
    scope: 'project',
    replica,
    now: Date.now,
    env: {},
    allowUnreleased: true,
  });
  expect(out.refused).toBeNull();
}

const task = (id: string, uid: string, title = id): string =>
  `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
   VALUES ('${id}', '${title}', 'task', 'pending', 'medium', '${uid}', 'fp-${uid}');`;
const note = (id: string): string =>
  `INSERT INTO brain_attention (id, content, scope_kind, scope_id, created_at, uid, birth_fp)
   VALUES ('${id}', 'private ${id}', 'global', 'x', 1, 'uid-${id}', 'fp-${id}');`;

function read(over: Partial<UploadReadOptions> = {}) {
  const pages: UploadPage[] = [];
  const out = readForUpload(db, {
    scope: 'project',
    replica,
    streams: { 'portable-project': SHARED, 'portable-personal': PERSONAL },
    isMine: (r) => (r === replica ? true : r === OTHER ? false : null),
    onPage: (page) => pages.push(page),
    ...over,
  });
  const rows = pages.flatMap((p) => p.items.rows.map((r) => ({ stream: p.stream, ...r })));
  return { ...out, pages, rows };
}

/** Say that `by` signed the insert of a row that was sealed on its own. */
function insertedBy(uid: string, by: string): void {
  const done = db
    .prepare(
      "UPDATE _sync_txn SET replica = ? WHERE txn = (SELECT txn FROM _sync_op WHERE uid = ? AND o = 'I')",
    )
    .run(by, uid);
  expect(done.changes).toBe(1);
}

/** Say that `by` made the last change to a row. */
function writtenBy(table: string, uid: string, by: string): void {
  const m = readRowMeta(db, table, uid);
  if (!m) throw new Error('no meta');
  const hlc = encodeHlc({ phys: Date.now(), ctr: 0, replica: by });
  upsertRowMeta(db, {
    ...{ tbl: table, uid, hlc, fhlc: null, origin: by, actor: null },
    ...{ version: m.version + 1, deleted: false },
  });
}

const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** The report a server would work out from the pages alone. */
function sumsOf(pages: readonly UploadPage[], stream: string) {
  const rows = pages.filter((p) => p.stream === stream).flatMap((p) => p.items.rows);
  const tables = [...new Set(rows.map((r) => r.tbl))].map((tbl) => {
    const all = rows.filter((r) => r.tbl === tbl);
    const live = all.filter((r) => !r.deleted);
    return [
      tbl,
      {
        count: live.length,
        rows: sha(
          checksumText(live.map((r) => ({ key: r.uid, value: sha(syncRowValuesText(r.data)) }))),
        ),
        merge: sha(checksumText(all.map((r) => ({ key: r.uid, value: sha(syncRowMergeText(r)) })))),
      },
    ];
  });
  return Object.fromEntries(tables);
}

describe('pages and report', () => {
  it('fit each other, with live and deleted rows in the stream of their class', () => {
    write(task('T001', 'u1') + task('T002', 'u2') + note('n1'));
    seal();
    write("DELETE FROM tasks_tasks WHERE id = 'T002'");
    seal();
    const { report, pages, rows, leftOut, waiting } = read();
    expect([leftOut, waiting]).toEqual([{}, {}]);
    expect(report.pages).toBe(pages.length);
    for (const stream of [SHARED, PERSONAL]) {
      expect(report.streams[stream]?.tables).toEqual(sumsOf(pages, stream));
    }
    const facts = rows.map((r) => [r.stream, r.uid, r.deleted]);
    expect(facts).toContainEqual([SHARED, 'u1', false]);
    expect(facts).toContainEqual([SHARED, 'u2', true]);
    expect(facts).toContainEqual([PERSONAL, 'uid-n1', false]);
    const live = rows.find((r) => r.uid === 'u1');
    expect(live?.birthFp).toBe('fp-u1');
    expect(Object.keys(live?.fhlc ?? {})).toEqual(Object.keys(live?.data ?? {}));
    expect(live?.data).not.toHaveProperty('uid');
    expect(rows.find((r) => r.uid === 'u2')).toMatchObject({ data: {}, fhlc: {}, merge: {} });
  });

  it('come from one snapshot: a write made while pages are read is in neither', () => {
    const text = 'x'.repeat(1024 * 1024);
    write([1, 2, 3, 4, 5, 6].map((n) => task(`T00${n}`, `u${n}`, text)).join(''));
    seal();
    const before = read();
    const second = new DatabaseSync(path);
    let written = 0;
    const during = read({
      onPage: () => {
        if (written++ === 0) second.exec("UPDATE tasks_tasks SET title = 'late' WHERE id = 'T006'");
      },
    });
    second.close();
    expect(written).toBeGreaterThan(1);
    expect(during.report).toEqual(before.report);
    expect(read().report).not.toEqual(before.report);
  });

  it('keep the size limit, and a larger row goes alone', () => {
    const { pageBytes } = READABLE_SYNC_LIMITS;
    write(
      task('T001', 'u1') +
        task('T002', 'u2', 'y'.repeat(pageBytes)) +
        [3, 4, 5].map((n) => task(`T00${n}`, `u${n}`, 'z'.repeat(pageBytes / 2 - 5000))).join(''),
    );
    seal();
    const { pages, report } = read();
    for (const { items } of pages) {
      const size = Buffer.byteLength(canonicalJson(items), 'utf8');
      if (size > pageBytes) expect(items.rows.map((r) => r.uid)).toEqual(['u2']);
    }
    expect(pages.length).toBeGreaterThan(3);
    expect(report.streams[SHARED]?.tables).toEqual(sumsOf(pages, SHARED));
  });

  it('keep the limit of entries', () => {
    const many = READABLE_SYNC_LIMITS.pageItems + 1;
    write(Array.from({ length: many }, (_, i) => note(`n${i}`)).join(''));
    seal();
    // A deleted row is small, so the page is full before it is large.
    write('DELETE FROM brain_attention');
    seal();
    const { pages, report } = read();
    const counts = pages.filter((p) => p.stream === PERSONAL).map((p) => p.items.rows.length);
    expect(counts).toEqual([many - 1, 1]);
    expect(report.streams[PERSONAL]?.tables).toEqual(sumsOf(pages, PERSONAL));
  });

  it('bring only what changed since earlier pages, while the report covers everything', () => {
    write(task('T001', 'u1') + task('T002', 'u2'));
    seal();
    const first = read();
    const sent = new Map(
      first.pages.flatMap((p) =>
        p.items.rows.map((r, i) => [`${p.stream} ${r.tbl} ${r.uid}`, p.rowDigests[i]]),
      ),
    );
    const numbers = first.pages.find((p) => p.stream === SHARED)?.items.highest ?? {};
    expect(numbers.tasks_tasks).toBe(2);
    const before = {
      pages: first.report.pages,
      highest: (stream: string, table: string) => (stream === SHARED ? numbers[table] : undefined),
      row: (stream: string, table: string, uid: string) => sent.get(`${stream} ${table} ${uid}`),
      conflict: () => undefined,
    };
    // Nothing changed: no page, so the last comparison stays good.
    expect(read({ before }).pages).toEqual([]);
    expect(read({ before }).report).toEqual(first.report);
    db.prepare(
      `INSERT INTO tasks_schema_meta (key, value) VALUES ('task_id_sequence', '{"counter":77}')
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ).run();
    expect(read({ before }).pages.map((p) => p.items)).toEqual([
      { rows: [], conflicts: [], cutoffs: [], highest: { tasks_tasks: 77 } },
    ]);
    write("UPDATE tasks_tasks SET title = 'new' WHERE id = 'T002'");
    seal();
    const next = read({ before });
    expect(next.rows.filter((r) => r.tbl === 'tasks_tasks').map((r) => r.uid)).toEqual(['u2']);
    expect(next.report.streams).toEqual(read().report.streams);
    expect(next.report.pages).toBe(first.report.pages + next.pages.length);
  });
});

describe('what a row carries', () => {
  it('has the clock of each column and the state of typed rules', () => {
    write(task('T001', 'u1'));
    seal();
    write(
      "UPDATE tasks_tasks SET status = 'done', pipeline_stage = 'contribution' WHERE id = 'T001'",
    );
    seal();
    write(
      "UPDATE tasks_tasks SET status = 'pending', pipeline_stage = NULL WHERE id = 'T001'",
      LEAVE,
    );
    seal();
    const row = read().rows.find((r) => r.uid === 'u1');
    expect(row?.merge.status?.leave).toBe(row?.fhlc.status);
    expect(row?.hlc).toBe(row?.fhlc.status);
    expect((row?.fhlc.title ?? '') < (row?.hlc ?? '')).toBe(true);
  });

  it('names where a re-keyed row went', () => {
    write(task('T001', 'u-new'));
    seal();
    const hlc = encodeHlc({ phys: Date.now(), ctr: 0, replica });
    recordUidAlias(
      db,
      {
        ...{ table: 'tasks_tasks', oldUid: 'u-old', oldBfp: 'fp-old' },
        newUid: 'u-new',
        origin: replica,
        hlc,
      },
      NOW,
    );
    expect(read().rows.find((r) => r.uid === 'u-old')).toMatchObject({
      ...{ deleted: true, data: {}, hlc, birthFp: 'fp-old', movedTo: 'u-new' },
    });
  });

  it('gives the highest number, also of a task that is gone', () => {
    write(task('T041', 'u1'));
    seal();
    const highest = () =>
      Object.assign({}, ...read().pages.map((p) => p.items.highest)) as Record<string, number>;
    expect(highest().tasks_tasks).toBe(41);
    db.prepare(
      `INSERT INTO tasks_schema_meta (key, value) VALUES ('task_id_sequence', '{"counter":77}')
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ).run();
    expect(highest().tasks_tasks).toBe(77);
  });

  it('never holds a secret or a path of this device', () => {
    const proof = {
      evidence: { implemented: { atoms: [{ kind: 'files', resolvedPath: '/secret/dir' }] } },
    };
    write(
      `${task('T001', 'u1')}
       UPDATE tasks_tasks SET verification_json = '${JSON.stringify(proof)}' WHERE id = 'T001';
       INSERT INTO tasks_sessions (id, name, status, owner_auth_token, uid, birth_fp)
       VALUES ('S1', 's', 'active', 'tok-secret', 'us', 'fps');`,
    );
    seal();
    const { pages, rows } = read();
    expect(rows.map((r) => r.uid)).toEqual(expect.arrayContaining(['u1', 'us']));
    const text = JSON.stringify(pages);
    expect(text).toContain('atoms');
    for (const never of ['tok-secret', 'owner_auth_token', '/secret/dir', 'resolvedPath']) {
      expect(text).not.toContain(never);
    }
  });
});

describe('conflicts', () => {
  const site = { stream: SHARED, seq: 1, txnIdx: 0, opIdx: 0 };
  const conflict = (columns: string[]) => ({
    ...{ kind: 'concurrent-edit' as const, table: 'tasks_tasks', uid: 'u1', columns },
    ...{
      resolution: 'incoming-dropped' as const,
      opHlc: encodeHlc({ phys: 1, ctr: 0, replica: OTHER }),
    },
  });

  it('travel with both sides while open, and once more when settled later', () => {
    write(task('T001', 'u1'));
    seal();
    recordConflicts(
      db,
      site,
      [conflict(['title'])],
      OTHER,
      NOW,
      { title: 'mine' },
      { title: 'theirs' },
    );
    const first = read();
    const page = first.pages.find((p) => p.items.conflicts.length > 0);
    const [sent] = page?.items.conflicts ?? [];
    expect(sent).toMatchObject({
      ...{ tbl: 'tasks_tasks', uid: 'u1' },
      values: { columns: ['title'], incoming: { title: 'theirs' }, present: { title: 'mine' } },
    });
    expect(sent?.conflictId).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    const digest = page?.conflictDigests[0] ?? '';
    expect(first.report.streams[SHARED]?.conflicts).toEqual({
      count: 1,
      rows: sha(checksumText([{ key: sent?.conflictId ?? '', value: digest }])),
    });
    const before = {
      ...{ pages: 1, row: () => undefined, conflict: () => digest },
      highest: () => undefined,
    };
    expect(read({ before }).pages.flatMap((p) => p.items.conflicts)).toEqual([]);
    resolveConflict(db, 1, NOW);
    const settled = read({ before });
    expect(settled.pages.flatMap((p) => p.items.conflicts)).toMatchObject([{ resolved: true }]);
    expect(settled.report.streams[SHARED]?.conflicts.count).toBe(0);
    expect(read().pages.flatMap((p) => p.items.conflicts)).toEqual([]);
  });

  it('about a column that stays here are counted instead', () => {
    write(task('T001', 'u1'));
    seal();
    recordConflicts(db, site, [conflict(['no_such_column'])], OTHER, NOW);
    const { pages, leftOut } = read();
    expect(pages.flatMap((p) => p.items.conflicts)).toEqual([]);
    expect(leftOut.tasks_tasks).toEqual({ conflict: 1 });
  });
});

describe('what stays behind', () => {
  it('is every personal row of another or an unknown person, counted by table', () => {
    for (const sql of [note('mine') + task('T001', 'u1'), note('other'), note('stranger')]) {
      write(sql);
      seal();
    }
    insertedBy('uid-other', OTHER);
    insertedBy('uid-stranger', STRANGER);
    // Who changed a row last says nothing about whose it is.
    writtenBy('brain_attention', 'uid-mine', OTHER);
    writtenBy('brain_attention', 'uid-other', replica);
    writtenBy('tasks_tasks', 'u1', OTHER);
    const { pages, rows, leftOut, report } = read();
    expect(rows.filter((r) => r.tbl === 'brain_attention').map((r) => r.uid)).toEqual(['uid-mine']);
    expect(JSON.stringify(pages)).not.toMatch(/private (other|stranger)/);
    expect(leftOut).toEqual({ brain_attention: { 'other-person': 1, 'unknown-author': 1 } });
    expect(report.streams[PERSONAL]?.tables.brain_attention?.count).toBe(1);
    // A shared row goes up whoever wrote it.
    expect(rows.map((r) => r.uid)).toContain('u1');
  });

  it('is a personal row whose insert is not known, unless the project had one member only', () => {
    write(note('n1'));
    seal();
    db.exec('DELETE FROM _sync_op; DELETE FROM _sync_authored;');
    expect(read().leftOut).toEqual({ brain_attention: { 'unknown-author': 1 } });
    const alone = read({ isMine: () => true });
    expect([alone.leftOut, alone.rows.map((r) => r.uid)]).toEqual([{}, ['uid-n1']]);
  });

  it('is what another person inserted under the uid of an own personal row', () => {
    write(note('mine'));
    seal();
    const about = (uid: string) => ({
      ...{ kind: 'uid-collision' as const, table: 'brain_attention', uid, columns: ['content'] },
      ...{ resolution: 'op-voided' as const },
      opHlc: encodeHlc({ phys: 1, ctr: 0, replica: OTHER }),
    });
    recordConflicts(
      db,
      { stream: SHARED, seq: 1, txnIdx: 0, opIdx: 0 },
      [about('uid-mine')],
      OTHER,
      NOW,
      { content: 'private mine' },
      { content: 'private other' },
    );
    const { pages, leftOut } = read();
    expect(JSON.stringify(pages)).not.toContain('private other');
    expect(leftOut).toEqual({ brain_attention: { 'other-person': 1 } });
  });

  it('is a row without a clock, and a change that waits for its seal is told', () => {
    write(task('T001', 'u1'));
    const { rows, leftOut, waiting } = read();
    expect(rows.map((r) => r.uid)).not.toContain('u1');
    expect(leftOut.tasks_tasks).toEqual({ unsealed: 1 });
    expect(waiting.tasks_tasks).toBe(1);
  });

  it('is a stream this handshake does not move', () => {
    write(note('n1') + task('T001', 'u1'));
    seal();
    const { rows, report, leftOut } = read({
      streams: { 'portable-project': null, 'portable-personal': PERSONAL },
    });
    expect(new Set(rows.map((r) => r.stream))).toEqual(new Set([PERSONAL]));
    expect(Object.keys(report.streams)).toEqual([PERSONAL]);
    expect(leftOut).toEqual({});
  });
});

it('changes nothing in the store', () => {
  write(task('T001', 'u1') + note('n1'));
  seal();
  const files = () => [path, `${path}-wal`].map((file) => sha(readFileSync(file).toString('hex')));
  const changes = () => db.prepare('SELECT total_changes() AS n').get();
  const before = [files(), changes()];
  read();
  expect([files(), changes()]).toEqual(before);
  expect(db.isTransaction).toBe(false);
  expect(() => read({ onPage: () => db.exec("UPDATE tasks_tasks SET title = 'x'") })).not.toThrow();
  expect(db.prepare("SELECT title FROM tasks_tasks WHERE id = 'T001'").get()?.title).toBe('T001');
});
