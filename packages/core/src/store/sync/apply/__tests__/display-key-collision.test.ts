/**
 * Two or three devices each create a task before they sync, and the counter
 * gives every one the same T number (T16060). All of them must end with the
 * same tasks under different numbers, nothing held, whichever birth
 * fingerprint is greater and whoever publishes first.
 *
 * Every step runs the real code: task creation, capture, sealer, inbox, merge
 * and applier. Only the shared stream is an array.
 *
 * @task T16060
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { LedgerActor, LedgerOp, LedgerTxn } from '@cleocode/contracts/ledger';
import { SYNC_SCHEMA_VERSION } from '@cleocode/contracts/sync-schema.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drainWarnings } from '../../../../output.js';
import { allocateNextTaskId } from '../../../../sequence/index.js';
import { computeBriefing } from '../../../../sessions/briefing.js';
import { buildAcRowId } from '../../../../tasks/ac-identity.js';
import { addTask } from '../../../../tasks/add.js';
import { reqAdd } from '../../../../tasks/req.js';
import { showTask } from '../../../../tasks/show.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../../dual-scope-db.js';
import { finishCaptureFrame, openCaptureFrame, setCaptureEnabled } from '../../capture.js';
import { underLaterKeys } from '../../collision-settle.js';
import { listConflicts } from '../../conflicts.js';
import { setSyncFlag } from '../../flags.js';
import { accountRebaseRows, holdOp, listHeldOps, renumberedTask } from '../../held.js';
import { stageTxns } from '../../inbox.js';
import { numberReport, numberReportLines } from '../../number-collisions.js';
import { readRowMetaFull } from '../../row-meta.js';
import { sealPending } from '../../sealer.js';
import { withTriggersSuspended } from '../../trigger-classes.js';
import { type ApplyReport, applyStagedTxns } from '../applier.js';

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../../../migrations/sync-journal');
const STREAM = 'project:t16060-display-key';
const IDS = {
  a: '0192aaaa-7f00-7000-8000-00000000000a',
  b: '0192bbbb-7f00-7000-8000-00000000000b',
  c: '0192cccc-7f00-7000-8000-00000000000c',
} as const;
let clock = Date.now();
let dir: string;
let published: Array<{ replicaId: string; txns: LedgerTxn[] }>;

interface Device {
  readonly db: DatabaseSync;
  readonly id: string;
  readonly root: string;
  readonly sent: Set<string>;
  cursor: number;
}

beforeEach(() => {
  published = [];
  dir = mkdtempSync(join(tmpdir(), 'cleo-display-key-'));
  mkdirSync(join(dir, 'home', 'cleo'), { recursive: true });
  vi.stubEnv('HOME', join(dir, 'home'));
  vi.stubEnv('CLEO_HOME', join(dir, 'home', 'cleo'));
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
});

afterEach(() => {
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function device(name: keyof typeof IDS, folder: string = name): Promise<Device> {
  const root = join(dir, folder);
  mkdirSync(join(root, '.cleo'), { recursive: true });
  mkdirSync(join(root, '.git'));
  writeFileSync(
    join(root, '.cleo', 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false }, acceptance: { mode: 'off' } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  const db = getDualScopeNativeDb(
    await openDualScopeDbAtPath('project', join(root, '.cleo', 'cleo.db')),
  );
  db.exec('PRAGMA foreign_keys = ON');
  setCaptureEnabled(db, 'project', true, { schemaRoot: SYNC_SCHEMA });
  setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_SCHEMA, allowUnreleased: true });
  // The genesis cut switches undo on; without it nothing is ever rewound.
  db.prepare(
    "INSERT INTO _sync_meta (key, value, updated_at) VALUES ('undo_enabled', '1', '2026-10-05T00:00:00.000Z') ON CONFLICT (key) DO NOTHING",
  ).run();
  return { db, id: IDS[name], root, sent: new Set(), cursor: 0 };
}

function seal(d: Device): void {
  const out = sealPending(d.db, {
    scope: 'project',
    replica: d.id,
    now: () => ++clock,
    env: {},
    allowUnreleased: true,
  });
  expect(out.refused ?? null, 'sealing was refused').toBeNull();
}

/** Publish what the device sealed and has not sent, as one segment. */
function push(d: Device): number {
  seal(d);
  const txns = (
    d.db
      .prepare(
        'SELECT txn, hlc, via, kind, actor FROM _sync_txn WHERE replica = ? ORDER BY local_seq',
      )
      .all(d.id) as Array<{
      txn: string;
      hlc: string;
      via: LedgerTxn['via'];
      kind: LedgerTxn['kind'];
      actor: string | null;
    }>
  )
    .filter((t) => !d.sent.has(t.txn))
    .map((t): LedgerTxn => {
      d.sent.add(t.txn);
      return {
        v: 1,
        txn: t.txn,
        hlc: t.hlc,
        project: null,
        scope: 'project',
        via: t.via,
        kind: t.kind,
        actor: t.actor?.startsWith('{') ? LedgerActor.parse(JSON.parse(t.actor)) : null,
        ops: (
          d.db.prepare('SELECT body FROM _sync_op WHERE txn = ? ORDER BY idx').all(t.txn) as Array<{
            body: string;
          }>
        ).map((o) => LedgerOp.parse(JSON.parse(o.body))),
        sig: '',
      };
    });
  if (txns.length > 0) published.push({ replicaId: d.id, txns });
  return txns.length;
}

/** Receive what was published, without applying it. */
function stage(d: Device): void {
  for (; d.cursor < published.length; d.cursor++) {
    const s = published[d.cursor] as { replicaId: string; txns: LedgerTxn[] };
    stageTxns(
      d.db,
      STREAM,
      {
        seq: d.cursor + 1,
        replicaId: s.replicaId,
        replicaSeq: d.cursor + 1,
        deviceId: `dev-${s.replicaId.slice(4, 8)}`,
        schemaVersion: SYNC_SCHEMA_VERSION,
        txns: s.txns,
      },
      new Date().toISOString(),
    );
  }
}

/** Apply what was published; a negative `pageMs` commits every transaction in its own page. */
function pull(d: Device, afterSeal: (d: Device) => void = () => {}, pageMs?: number): ApplyReport {
  stage(d);
  return applyStagedTxns(d.db, {
    scope: 'project',
    stream: STREAM,
    replica: d.id,
    now: () => Date.now(),
    numberReport,
    ...(pageMs === undefined ? {} : { pageMs }),
    seal: () => {
      seal(d);
      afterSeal(d);
    },
  });
}

/** One local write through a capture frame. */
function write(d: Device, sql: string): void {
  d.db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(d.db, 'write', null);
  d.db.exec(sql);
  finishCaptureFrame(d.db, frame);
  d.db.exec('COMMIT');
}

/** One cloud sync, in its real order: push, then pull. */
function sync(d: Device): ApplyReport {
  push(d);
  return pull(d);
}

const all = (d: Device, sql: string): Array<Record<string, unknown>> =>
  d.db.prepare(sql).all() as Array<Record<string, unknown>>;

/** The devices share epic T001 and are in sync. */
async function shared(...names: Array<keyof typeof IDS>): Promise<Device[]> {
  const devices: Device[] = [];
  for (const name of names) devices.push(await device(name));
  const [first] = devices as [Device];
  await addTask(
    {
      title: 'Parent epic',
      description: 'The epic every device adds a child to',
      type: 'epic',
      skipContainmentInvariant: true,
    },
    first.root,
  );
  for (const d of [...devices, ...devices]) sync(d);
  for (const d of devices) {
    expect(all(d, 'SELECT id FROM tasks_tasks')).toEqual([{ id: 'T001' }]);
  }
  return devices;
}

/** The device creates a child offline; returns its birth fingerprint. */
async function addChild(d: Device, title: string, id = 'T002'): Promise<string> {
  const made = await addTask(
    {
      title,
      description: `The task ${title} created offline`,
      parentId: 'T001',
      acceptance: ['tests pass', `only ${title}`],
    },
    d.root,
  );
  expect(made.task.id, 'the counters gave different numbers').toBe(id);
  return (
    d.db.prepare('SELECT birth_fp AS fp FROM tasks_tasks WHERE id = ?').get(id) as {
      fp: string;
    }
  ).fp;
}

/** Tasks with their own criteria by title, and the parent's criterion for each child. */
const state = (d: Device) => ({
  tasks: all(
    d,
    "SELECT uid, id, title, parent_id FROM tasks_tasks WHERE id <> 'T001' ORDER BY title",
  ),
  criteria: all(
    d,
    `SELECT c.uid, c.id, t.title, c.text FROM tasks_task_acceptance_criteria c
       JOIN tasks_tasks t ON t.id = c.task_id WHERE c.kind = 'text' ORDER BY t.title, c.ordinal`,
  ),
  places: all(
    d,
    `SELECT c.uid, c.id, t.title, c.ordinal FROM tasks_task_acceptance_criteria c
       JOIN tasks_tasks t ON c.source_key = 'child:' || t.id WHERE c.task_id = 'T001' ORDER BY t.title`,
  ),
});

/** Every device has the same rows, and nothing waits or is held. */
function converged(devices: readonly Device[]): void {
  for (const d of devices) {
    expect(state(d), 'the devices differ').toEqual(state(devices[0] as Device));
    expect(listHeldOps(d.db), 'an own write is held').toEqual([]);
    expect(
      all(d, "SELECT status, reason FROM _sync_inbox WHERE status NOT IN ('applied', 'conflict')"),
      'a transaction waits',
    ).toEqual([]);
    expect(listConflicts(d.db, { open: true }).filter((c) => c.kind === 'key-collision')).toEqual(
      [],
    );
  }
}

/** Sync the devices in turn until two rounds publish nothing: what a pull settles goes out next time. */
function quiet(devices: readonly Device[]): void {
  let still = 0;
  for (let round = 0; round < 20 && still < 2; round++) {
    const before = published.length;
    for (const d of devices) sync(d);
    still = published.length === before ? still + 1 : 0;
  }
  expect(still, 'the devices still publish after 20 rounds').toBe(2);
}

function settled(devices: readonly Device[], titles: readonly string[], winner: string): void {
  converged(devices);
  for (const d of devices) {
    const got = state(d);
    expect(got.tasks.map((t) => t.title)).toEqual([...titles].sort());
    expect(new Set(got.tasks.map((t) => t.id)).size).toBe(titles.length);
    expect(got.tasks.find((t) => t.id === 'T002')?.title, 'the smaller fingerprint keeps it').toBe(
      winner,
    );
    expect(got.tasks.every((t) => t.parent_id === 'T001')).toBe(true);
    expect(got.criteria.map((c) => `${c.title}: ${c.text}`)).toEqual(
      [...titles].sort().flatMap((t) => [`${t}: tests pass`, `${t}: only ${t}`]),
    );
    expect(got.places.map((p) => p.title)).toEqual([...titles].sort());
    expect(got.places.map((p) => p.ordinal).sort()).toEqual(titles.map((_, i) => i + 1));
  }
}

describe('devices that allocated the same T number offline (T16060)', () => {
  for (const first of ['winner', 'loser'] as const) {
    it(`two devices, the ${first} publishes first: both keep both tasks`, async () => {
      const [a, b] = (await shared('a', 'b')) as [Device, Device];
      const fa = await addChild(a, 'alpha');
      const fb = await addChild(b, 'beta');
      const [win, lose] = fa < fb ? [a, b] : [b, a];
      const order = first === 'winner' ? [win, lose] : [lose, win];
      for (let round = 0; round < 4; round++) for (const d of order) sync(d);
      settled([a, b], ['alpha', 'beta'], win === a ? 'alpha' : 'beta');
      // A repeated sync changes nothing and publishes nothing.
      const before = state(a);
      const segments = published.length;
      for (const d of order) sync(d);
      expect(published.length).toBe(segments);
      expect(state(a)).toEqual(before);
      settled([a, b], ['alpha', 'beta'], win === a ? 'alpha' : 'beta');
    });
  }

  for (const order of [
    [0, 1, 2],
    [2, 1, 0],
    [1, 2, 0],
  ]) {
    it(`three devices, syncing in order ${order.join('-')}: all keep all three tasks`, async () => {
      const devices = await shared('a', 'b', 'c');
      const titles = ['alpha', 'beta', 'gamma'];
      const fps: string[] = [];
      for (const [i, d] of devices.entries()) fps.push(await addChild(d, titles[i] as string));
      const winner = titles[fps.indexOf([...fps].sort()[0] as string)] as string;
      quiet(order.map((i) => devices[i] as Device));
      settled(devices, titles, winner);
      const segments = published.length;
      for (const d of devices) sync(d);
      expect(published.length).toBe(segments);
      settled(devices, titles, winner);
    });
  }

  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    it(`children with different numbers take the same place, order ${order.join('-')}: both stay`, async () => {
      const devices = (await shared('a', 'b')) as [Device, Device];
      await addChild(devices[0], 'alpha');
      expect(await allocateNextTaskId(devices[1].root)).toBe('T002');
      await addChild(devices[1], 'beta', 'T003');
      for (let round = 0; round < 4; round++) for (const i of order) sync(devices[i] as Device);
      settled(devices, ['alpha', 'beta'], 'alpha');
      const segments = published.length;
      for (const d of devices) sync(d);
      expect(published.length).toBe(segments);
    });

    it(`a lost number and a lost place together, order ${order.join('-')}: all tasks stay`, async () => {
      const devices = (await shared('a', 'b')) as [Device, Device];
      const [a, b] = devices;
      const top = await addTask(
        {
          title: 'top',
          description: 'A task of its own under no parent',
          type: 'epic',
          skipContainmentInvariant: true,
        },
        a.root,
      );
      expect(top.task.id).toBe('T002');
      await addChild(a, 'gamma', 'T003');
      await addChild(b, 'beta');
      for (let round = 0; round < 6; round++) for (const i of order) sync(devices[i] as Device);
      converged(devices);
      for (const d of devices) {
        const got = state(d);
        expect(got.tasks.map((t) => [t.title, t.parent_id])).toEqual([
          ['beta', 'T001'],
          ['gamma', 'T001'],
          ['top', null],
        ]);
        expect(new Set(got.tasks.map((t) => t.id)).size).toBe(3);
        expect(got.places.map((p) => p.title)).toEqual(['beta', 'gamma']);
        expect(got.places.map((p) => p.ordinal).sort()).toEqual([1, 2]);
      }
    });
  }

  /** A task under T001 and its criterion there, with a chosen fingerprint. */
  const childAt = (id: string, title: string, place: number, fp: string): string =>
    `INSERT INTO tasks_tasks (id, title, type, status, priority, parent_id) VALUES ('${id}', '${title}', 'task', 'pending', 'medium', 'T001');
     INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, source_key, uid, birth_fp)
       VALUES ('ac-${title}', 'T001', ${place}, '${title}', 'child_task', 'child:${id}', 'uid-${title}', '${fp}')`;
  const textAt = (title: string, place: number, fp: string): string =>
    `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, uid, birth_fp)
       VALUES ('ac-${title}', 'T001', ${place}, '${title}', 'text', 'uid-${title}', '${fp}')`;
  const moveTo = (title: string, place: number): string =>
    `UPDATE tasks_task_acceptance_criteria SET ordinal = ${place} WHERE uid = 'uid-${title}'`;
  const placesOf = (d: Device): Record<string, unknown> =>
    Object.fromEntries(
      all(
        d,
        "SELECT text, ordinal FROM tasks_task_acceptance_criteria WHERE task_id = 'T001' ORDER BY text",
      ).map((r) => [r.text, r.ordinal]),
    );

  for (const moved of ['loses', 'wins'] as const) {
    for (const order of [
      [0, 1, 2],
      [2, 1, 0],
    ]) {
      it(`a child another device created and this one moved ${moved} its place, order ${order.join('-')}`, async () => {
        const devices = (await shared('a', 'b', 'c')) as [Device, Device, Device];
        const [a, b] = devices;
        write(b, childAt('T002', 'xray', 1, 'fp-m'));
        for (const d of [b, ...devices]) sync(d);
        write(a, moveTo('xray', 2));
        write(b, childAt('T003', 'yankee', 2, moved === 'loses' ? 'fp-a' : 'fp-z'));
        for (let round = 0; round < 4; round++) for (const i of order) sync(devices[i] as Device);
        converged(devices);
        for (const d of devices) {
          expect(placesOf(d)).toEqual(
            moved === 'loses' ? { xray: 3, yankee: 2 } : { xray: 2, yankee: 3 },
          );
        }
      });
    }
  }

  for (const [name, then, places] of [
    ['a third device moved', moveTo('xray', 7), { xray: 7, yankee: 2 }],
    [
      'a third device deleted',
      "DELETE FROM tasks_task_acceptance_criteria WHERE uid = 'uid-xray'",
      { yankee: 2 },
    ],
  ] as const) {
    it(`a waiting place that ${name} later settles`, async () => {
      const [a, b, c] = (await shared('a', 'b', 'c')) as [Device, Device, Device];
      write(b, childAt('T002', 'xray', 1, 'fp-m'));
      for (const d of [b, a, b, c]) sync(d);
      write(a, moveTo('xray', 2));
      write(c, childAt('T003', 'yankee', 2, 'fp-a'));
      // b sees only a's move and writes after it; c sees both behind its own child.
      sync(a);
      sync(b);
      write(b, then);
      push(b);
      for (let round = 0; round < 4; round++) for (const d of [c, a, b]) sync(d);
      converged([a, b, c]);
      for (const d of [a, b, c]) expect(placesOf(d)).toEqual(places);
    });
  }

  for (const [name, then] of [
    ['reordered', [moveTo('xray', -1), moveTo('zulu', 2), moveTo('xray', 1)]],
    [
      'shortened',
      ["DELETE FROM tasks_task_acceptance_criteria WHERE uid = 'uid-zulu'", moveTo('xray', 1)],
    ],
  ] as const) {
    for (const kind of ['text', 'child'] as const) {
      for (const order of [
        [0, 1],
        [1, 0],
      ]) {
        it(`a ${kind} list grown and then ${name} meets a child added meanwhile, order ${order.join('-')}`, async () => {
          const devices = (await shared('a', 'b')) as [Device, Device];
          const [a, b] = devices;
          const row = (id: string, title: string, place: number, fp: string): string =>
            kind === 'text' ? textAt(title, place, fp) : childAt(id, title, place, fp);
          write(a, row('T010', 'zulu', 1, 'fp-b'));
          for (const d of [a, b, a, b]) sync(d);
          write(a, row('T011', 'xray', 2, 'fp-a'));
          write(a, then.join('; '));
          write(b, childAt('T012', 'hotel', 2, 'fp-z'));
          for (let round = 0; round < 5; round++) for (const i of order) sync(devices[i] as Device);
          converged(devices);
          for (const d of devices) {
            const { hotel, ...rest } = placesOf(d);
            expect(rest).toEqual(name === 'reordered' ? { xray: 1, zulu: 2 } : { xray: 1 });
            expect(hotel).toBeGreaterThan(1);
            expect(
              listConflicts(d.db, { open: true }).filter((c) => c.resolution === 'op-voided'),
              'a criterion was refused',
            ).toEqual([]);
          }
        });
      }
    }
  }

  it('a store that got a new replica id still renumbers the task it published before', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    const fa = await addChild(a, 'alpha');
    const fb = await addChild(b, 'beta');
    const [win, lose] = fa < fb ? [a, b] : [b, a];
    push(lose);
    push(win);
    const heir: Device = { ...lose, id: IDS.c };
    for (const d of [win, lose]) {
      d.db
        .prepare(
          `INSERT INTO _sync_retired (stream, replica_id, successor, last_replica_seq, txn, hlc, confirmed_at)
             VALUES (?, ?, ?, 1, ?, ?, '2026-12-28T00:00:00.000Z')`,
        )
        .run(STREAM, lose.id, heir.id, `${heir.id}:retire`, `0000000000001-000000-${heir.id}`);
    }
    for (let round = 0; round < 4; round++) for (const d of [win, heir]) sync(d);
    settled([win, heir], ['alpha', 'beta'], win === a ? 'alpha' : 'beta');
  });

  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    it(`a child makes room for a written criterion, order ${order.join('-')}`, async () => {
      const devices = (await shared('a', 'b')) as [Device, Device];
      write(devices[0], textAt('written', 1, 'fp-z'));
      write(devices[1], childAt('T002', 'xray', 1, 'fp-a'));
      for (let round = 0; round < 4; round++) for (const i of order) sync(devices[i] as Device);
      converged(devices);
      for (const d of devices) expect(placesOf(d)).toEqual({ written: 1, xray: 2 });
    });
  }

  it('a later write to a shared row wins although an earlier one of that device waited', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    const fa = await addChild(a, 'alpha');
    const fb = await addChild(b, 'beta');
    const [win, lose] = fa < fb ? [a, b] : [b, a];
    // The first write waits with an insert whose number is taken; the second does not.
    write(
      lose,
      `INSERT INTO tasks_tasks (id, title, type, status, priority, parent_id) VALUES ('T003', 'delta', 'task', 'pending', 'medium', 'T001');
       UPDATE tasks_tasks SET status = 'active', priority = 'high' WHERE id = 'T001'`,
    );
    write(lose, "UPDATE tasks_tasks SET status = 'blocked', priority = 'low' WHERE id = 'T001'");
    await addChild(win, 'gamma', 'T003');
    // Two renumbered tasks can take the same new number once more: a fifth round settles it.
    for (let round = 0; round < 6; round++) for (const d of [lose, win]) sync(d);
    for (const d of [a, b]) {
      expect(all(d, "SELECT status, priority FROM tasks_tasks WHERE id = 'T001'")).toEqual([
        { status: 'blocked', priority: 'low' },
      ]);
      expect(state(d).tasks.map((t) => t.title)).toEqual(['alpha', 'beta', 'delta', 'gamma']);
    }
    converged([a, b]);
  });

  it('what is written to the task before the first sync follows it to its new number', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    const fa = await addChild(a, 'alpha');
    const fb = await addChild(b, 'beta');
    const [win, lose, title] = fa < fb ? [a, b, 'beta'] : [b, a, 'alpha'];
    await addChild(lose, 'gamma', 'T003');
    write(
      lose,
      `INSERT INTO tasks_task_relations (task_id, related_to, relation_type) VALUES ('T003', 'T002', 'related');
       INSERT INTO brain_page_edges (from_id, to_id, edge_type) VALUES ('task:T003', 'task:T002', 'relates');
       UPDATE tasks_tasks SET notes_json = '["a note"]' WHERE id = 'T002'`,
    );
    for (let round = 0; round < 4; round++) for (const d of [win, lose]) sync(d);
    settled([a, b], ['alpha', 'beta', 'gamma'], title === 'beta' ? 'alpha' : 'beta');
    for (const d of [a, b]) {
      expect(
        all(
          d,
          `SELECT t.title, t.notes_json AS notes FROM tasks_task_relations r
             JOIN tasks_tasks t ON t.id = r.related_to WHERE r.task_id = 'T003'`,
        ),
      ).toEqual([{ title, notes: '["a note"]' }]);
      expect(
        all(
          d,
          `SELECT t.title FROM brain_page_edges e JOIN tasks_tasks t ON e.to_id = 'task:' || t.id
            WHERE e.from_id = 'task:T003' AND e.edge_type = 'relates'`,
        ),
      ).toEqual([{ title }]);
    }
  });

  it('names the new number: in the sync report on both devices, and for the old number', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    const fa = await addChild(a, 'alpha');
    const fb = await addChild(b, 'beta');
    const [win, lose, title] = fa < fb ? [a, b, 'beta'] : [b, a, 'alpha'];
    push(lose);
    // A third device that has the losing task first names the same device.
    const third = await device('c');
    sync(third);
    push(win);
    expect(sync(third).numbers?.waiting).toEqual([
      expect.objectContaining({ id: 'T002', own: false, device: `dev-${lose.id.slice(4, 8)}` }),
    ]);
    // The winner's device has the other task waiting, and says which.
    expect(sync(win).numbers?.waiting).toEqual([
      expect.objectContaining({
        id: 'T002',
        title,
        own: false,
        device: `dev-${lose.id.slice(4, 8)}`,
      }),
    ]);
    const waits = numberReportLines(numberReport(win.db, '1970-01-01')).join();
    expect(waits).toContain(
      `Device dev-${lose.id.slice(4, 8)} must give its T002 a new number: update CLEO`,
    );
    const given = sync(lose).numbers;
    const moved = all(lose, `SELECT id FROM tasks_tasks WHERE title = '${title}'`)[0]?.id as string;
    expect(given).toEqual({ renumbered: [{ from: 'T002', to: moved, title }], waiting: [] });
    expect(numberReportLines(given as NonNullable<typeof given>)).toEqual([
      `T002 "${title}" is now ${moved}: two devices had both used T002.`,
    ]);
    push(lose);
    expect(sync(win).numbers).toEqual(given);
    expect(sync(win).numbers, 'a later sync repeats it').toBeUndefined();
    for (const d of [win, lose]) expect(await renumberedTask('T002', d.root)).toBe(moved);
  });

  for (const [table, column, insert] of [
    [
      'brain_decisions',
      'decision',
      (text: string, i: number) =>
        `INSERT INTO brain_decisions (id, type, decision, rationale, confidence, created_at)
           VALUES ('D001', 'technical', '${text}', 'why', 'high', '2026-09-01 09:00:0${i}');
         INSERT INTO brain_page_edges (from_id, to_id, edge_type) VALUES ('decision:D001', 'doc:${text}', 'cites')`,
    ],
    [
      'brain_sticky_notes',
      'content',
      (text: string, i: number) =>
        `INSERT INTO brain_sticky_notes (id, content, created_at)
           VALUES ('SN-001', '${text}', '2026-09-01 09:00:0${i}')`,
    ],
  ] as const) {
    it(`${table}: three devices keep all three rows, in every publish order`, async () => {
      for (const order of [
        [0, 1, 2],
        [2, 1, 0],
      ]) {
        published = [];
        const devices: Device[] = [];
        for (const name of ['a', 'b', 'c'] as const) {
          devices.push(await device(name, `${name}${order[0]}`));
        }
        for (const [i, d] of devices.entries()) write(d, insert(`row ${i}`, i));
        for (let round = 0; round < 5; round++) for (const i of order) sync(devices[i] as Device);
        const rowsOf = (d: Device) =>
          all(d, `SELECT uid, id, ${column} AS text FROM ${table} ORDER BY ${column}`);
        for (const d of devices) {
          expect(rowsOf(d)).toEqual(rowsOf(devices[0] as Device));
          expect(rowsOf(d).map((r) => r.text)).toEqual(['row 0', 'row 1', 'row 2']);
          expect(new Set(rowsOf(d).map((r) => r.id)).size).toBe(3);
          if (table === 'brain_decisions') {
            expect(
              all(
                d,
                `SELECT r.decision AS text, e.to_id AS cites FROM brain_page_edges e
                   JOIN brain_decisions r ON e.from_id = 'decision:' || r.id ORDER BY r.decision`,
              ),
              'an edge names another decision',
            ).toEqual([0, 1, 2].map((i) => ({ text: `row ${i}`, cites: `doc:row ${i}` })));
          }
          expect(listHeldOps(d.db)).toEqual([]);
          expect(listConflicts(d.db, { open: true })).toEqual([]);
        }
      }
    });
  }
});

/** The numbers a run of {@link randomEdits} draws, the same for one seed. */
function draws(seed: number): (n: number) => number {
  let at = seed;
  return (n) => {
    at = (Math.imul(at, 1103515245) + 12345) >>> 0;
    return (at >>> 8) % n;
  };
}

/**
 * Edit `lists` criteria lists at random on every device, syncing after about one
 * edit in `every`, then sync until all is quiet. A new child takes the next number its
 * device knows, so devices give numbers and places twice.
 *
 * @returns What was done to each list, for the failure message.
 */
function randomEdits(
  devices: readonly Device[],
  seed: number,
  lists: number,
  every: number,
): Map<string, string[]> {
  const pick = draws(seed);
  const [first] = devices as [Device];
  const log = new Map(Array.from({ length: lists }, (_, i) => [`T${1000 + i}`, [] as string[]]));
  const criterion = (
    key: string,
    task: string,
    kind: string,
    source: string,
    id = `ac-${key}`,
  ): string =>
    `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, source_key, uid, birth_fp)
       VALUES ('${id}', '${task}', -999, '${key}', '${kind}', ${source}, '${key}', 'fp-${pick(1000)}-${key}');`;
  for (const task of log.keys()) {
    write(
      first,
      `INSERT INTO tasks_tasks (id, title, type, status, priority) VALUES ('${task}', 'list ${task}', 'epic', 'pending', 'medium');
       ${criterion(`${task}-0`, task, 'text', 'NULL')} UPDATE tasks_task_acceptance_criteria SET ordinal = 1 WHERE uid = '${task}-0'`,
    );
  }
  for (const d of [first, ...devices]) sync(d);
  for (let step = 1; step <= 10; step++) {
    for (const [task, done] of log) {
      const d = devices[pick(devices.length)] as Device;
      const list = listOf(d, task).map((r) => r.uid);
      const key = `${task}-${step}`;
      /** Give the list this order, as an edit of the whole list does. */
      const order = (uids: readonly string[], before = ''): void => {
        const place = (sign: number): string =>
          uids
            .map(
              (uid, i) =>
                `UPDATE tasks_task_acceptance_criteria SET ordinal = ${sign * (i + 1)} WHERE uid = '${uid}';`,
            )
            .join('');
        write(d, before + place(-1) + place(1));
        done.push(`${d.id.slice(4, 5)}: ${uids.map((u) => u.slice(6)).join(' ')}`);
      };
      const at = pick(list.length + 1);
      const what = pick(10);
      if (what < 4) {
        const { n } = d.db
          .prepare('SELECT max(CAST(substr(id, 2) AS INTEGER)) + 1 AS n FROM tasks_tasks')
          .get() as { n: number };
        order(
          [...list, key],
          `INSERT INTO tasks_tasks (id, title, type, status, priority, parent_id, uid, birth_fp)
             VALUES ('T${n}', '${key}', 'task', 'pending', 'medium', '${task}', 'task-${key}', 'fp-${pick(1000)}-${key}');
           ${criterion(key, task, 'child_task', `'child:T${n}'`, buildAcRowId(task, `child:T${n}`))}
           INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, uid, birth_fp)
             VALUES ('${n % 2 ? `own-${key}` : buildAcRowId(`T${n}`, 'tests pass')}', 'T${n}', 1, 'tests pass', 'text', 'own-${key}', 'fp-own-${key}');`,
        );
      } else if (what < 6) {
        order([...list.slice(0, at), key, ...list.slice(at)], criterion(key, task, 'text', 'NULL'));
      } else if (what === 6) order([...list].reverse());
      else if (what === 7) order([...list.slice(at), ...list.slice(0, at)]);
      else if (what === 8 && at < list.length) {
        order(
          list.filter((_, i) => i !== at),
          `DELETE FROM tasks_task_acceptance_criteria WHERE uid = '${list[at]}';`,
        );
      }
      if (pick(every) === 0) {
        sync(d);
        expect(parkedOn(d), `seed ${seed}: a parked place outlives a sync`).toEqual([]);
      }
    }
  }
  quiet(devices);
  return log;
}

const listOf = (d: Device, task: string): Array<{ uid: string; ordinal: number }> =>
  d.db
    .prepare(
      'SELECT uid, ordinal FROM tasks_task_acceptance_criteria WHERE task_id = ? ORDER BY ordinal',
    )
    .all(task) as Array<{ uid: string; ordinal: number }>;

const parkedOn = (d: Device): Array<Record<string, unknown>> =>
  all(d, 'SELECT uid, ordinal FROM tasks_task_acceptance_criteria WHERE ordinal < 1');

describe('random edits end in equal stores, whatever the order (T16060)', () => {
  // Each seed of three lists failed once while this was written, and so did 14.
  for (const { names, lists, every, seeds } of [
    { names: ['a', 'b'], lists: 3, every: 6, seeds: [511, 528] },
    { names: ['a', 'b', 'c'], lists: 3, every: 6, seeds: [203, 211, 226, 237, 252, 645, 8120] },
    { names: ['a', 'b', 'c'], lists: 50, every: 25, seeds: [14] },
  ] as const) {
    for (const seed of seeds) {
      it(`${names.length} devices, ${lists} lists, seed ${seed}`, async () => {
        const devices: Device[] = [];
        for (const name of names) devices.push(await device(name));
        const log = randomEdits(devices, seed, lists, every);
        const [first] = devices as [Device];
        for (const d of devices) {
          for (const [task, done] of log) {
            expect(listOf(d, task), `seed ${seed}, list ${task}: ${done.join(' | ')}`).toEqual(
              listOf(first, task),
            );
          }
          const tasks = 'SELECT uid, id, title, parent_id FROM tasks_tasks ORDER BY uid';
          expect(all(d, tasks), `seed ${seed}`).toEqual(all(first, tasks));
          const criteria =
            'SELECT uid, id, task_id, source_key, ordinal FROM tasks_task_acceptance_criteria ORDER BY uid';
          expect(all(d, criteria), `seed ${seed}`).toEqual(all(first, criteria));
          expect(parkedOn(d), `seed ${seed}`).toEqual([]);
          expect(listHeldOps(d.db), `seed ${seed}`).toEqual([]);
          expect(
            all(
              d,
              "SELECT reason FROM _sync_inbox WHERE status NOT IN ('applied', 'conflict', 'void')",
            ),
            `seed ${seed}: a transaction waits`,
          ).toEqual([]);
          expect(
            listConflicts(d.db, { open: true }).filter((c) =>
              ['guard', 'key-collision'].includes(c.kind),
            ),
            `seed ${seed}: a write was refused`,
          ).toEqual([]);
          expect(
            all(
              d,
              "SELECT body FROM _sync_op WHERE json_extract(body, '$.a.ordinal') < 1 OR json_extract(body, '$.b.ordinal') < 1",
            ),
            `seed ${seed}: a parked place was published`,
          ).toEqual([]);
        }
      }, 180_000);
    }
  }
});

it('a parked place is sent as the place it stands for (T16060)', async () => {
  const a = await device('a');
  write(
    a,
    `INSERT INTO tasks_tasks (id, title, type, status, priority) VALUES ('T1000', 'list', 'epic', 'pending', 'medium');
     INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, uid, birth_fp)
       VALUES ('ac-one', 'T1000', -1000005, 'one', 'text', 'one', 'fp-one');`,
  );
  push(a);
  const sent = published.flatMap((s) => s.txns.flatMap((t) => t.ops)).find((o) => o.u === 'one');
  expect(sent?.a?.ordinal).toBe(5);
});

it('an own move keeps its turn behind an own write that still waits (T16060)', async () => {
  const [a, b] = [await device('a'), await device('b')];
  const add = (uid: string, ordinal: number): string =>
    `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, uid, birth_fp)
       VALUES ('ac-${uid}', 'T1000', ${ordinal}, '${uid}', 'text', '${uid}', 'fp-${uid}');`;
  const set = (uid: string, what: string): string =>
    `UPDATE tasks_task_acceptance_criteria SET ${what} WHERE uid = '${uid}';`;
  write(
    a,
    `INSERT INTO tasks_tasks (id, title, type, status, priority) VALUES ('T1000', 'list', 'epic', 'pending', 'medium');
     ${add('one', 1)} ${add('two', 2)}`,
  );
  for (const d of [a, b, a]) sync(d);
  // The insert of 'three' reaches b after the write that needs it, so that write waits.
  write(a, add('three', 3));
  push(a);
  const late = published.pop() as (typeof published)[number];
  write(a, set('three', "text = 'a'") + set('one', "text = 'a'"));
  push(a);
  // b's first write waits behind it on 'one'; the move of 'two' after it does not touch 'one'.
  write(b, set('one', "text = 'b'") + set('two', 'ordinal = 5'));
  b.db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(b.db, 'remint', null);
  b.db.exec(set('two', 'ordinal = 6'));
  finishCaptureFrame(b.db, frame);
  b.db.exec('COMMIT');
  const places = (d: Device) => listOf(d, 'T1000').map((r) => `${r.uid} ${r.ordinal}`);
  for (let round = 0; round < 3; round++) {
    push(b);
    pull(b, undefined, -1); // the move's echo comes in a later page than the waiting write
    expect(places(b), `sync ${round + 1}`).toEqual(['one 1', 'two 6']);
  }
  published.push(late);
  quiet([a, b]);
  for (const d of [a, b]) expect(places(d)).toEqual(['one 1', 'three 3', 'two 6']);
});

for (const [kind, source] of [
  ['text', null],
  ['evidence_bound', 'gate:tests'],
] as const) {
  it(`a deleted ${kind} criterion leaves the lost number while its delete waits (T16060)`, async () => {
    const [a, b, c] = [await device('a'), await device('b'), await device('c')];
    const task = (uid: string, id: string): string =>
      `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
       VALUES ('${id}', '${uid}', 'task', 'pending', 'medium', '${uid}', 'fp-${uid}');`;
    const criterion = (uid: string, owner: string, ordinal: number, id = `ac-${uid}`): string =>
      `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, source_key, uid, birth_fp)
       VALUES ('${id}', '${owner}', ${ordinal}, 'tests pass', '${kind}', ${source ? `'${source}-${owner === 'T1001' ? '' : uid}'` : 'NULL'}, '${uid}', 'fp-${uid}');`;
    const derived = buildAcRowId('T1001', source ? `${source}-` : 'tests pass');
    write(a, task('list', 'T1000'));
    for (const d of [a, b, c]) sync(d);
    write(b, task('later', 'T1001') + criterion('gone', 'T1001', 1, derived));
    push(b);
    pull(a);
    // The insert of 'late' reaches a last, so b's delete of 'gone' waits there.
    write(b, criterion('late', 'T1000', 1));
    push(b);
    const late = published.pop() as (typeof published)[number];
    write(
      b,
      `UPDATE tasks_task_acceptance_criteria SET text = 'x' WHERE uid = 'late';
     DELETE FROM tasks_task_acceptance_criteria WHERE uid = 'gone';`,
    );
    push(b);
    // c gave the same number, with the same criterion, and keeps it.
    write(c, task('first', 'T1001') + criterion('kept', 'T1001', 1, derived));
    push(c);
    sync(b);
    push(b);
    pull(a);
    const kept = "SELECT id FROM tasks_task_acceptance_criteria WHERE uid = 'kept'";
    expect(all(a, kept)).toEqual([{ id: derived }]);
    published.push(late);
    quiet([a, b, c]);
    const rows = 'SELECT uid, id, task_id FROM tasks_task_acceptance_criteria ORDER BY uid';
    for (const d of [a, b, c]) {
      expect(all(d, rows)).toEqual([
        { uid: 'kept', id: derived, task_id: 'T1001' },
        { uid: 'late', id: 'ac-late', task_id: 'T1000' },
      ]);
    }
  });
}

it('a criterion renumbered twice and deleted in between leaves the middle number (T16060)', () => {
  const update = (t: string, u: string, was: string, id: string): LedgerOp =>
    LedgerOp.parse({ o: 'U', t, u, a: { id }, b: { id: was }, h: `0000000000001-000000-${IDS.a}` });
  const middle = buildAcRowId('T1002', 'tests pass');
  const first = [
    update('tasks_tasks', 'task', 'T1001', 'T1002'),
    update('tasks_task_acceptance_criteria', 'gone', buildAcRowId('T1001', 'tests pass'), middle),
  ];
  const second = [update('tasks_tasks', 'task', 'T1002', 'T1003')];
  expect(underLaterKeys(first, [first]).map((o) => o.a?.id)).toEqual(['T1002', middle]);
  expect(underLaterKeys(first, [first, second]).map((o) => o.a?.id)).toEqual(['T1003', 'gone']);
});

/**
 * Leave the device as a release before T16060 left it: its own unsequenced
 * row of `table` taken out by the rewind and held, since another has its number.
 */
function strand(d: Device, table = 'tasks_tasks'): void {
  d.db.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON');
  withTriggersSuspended(d.db, ['capture', 'guard', 'side-effect'], 'rewind', () => {
    const ops = all(
      d,
      `SELECT o.txn, o.idx, o.body FROM _sync_op o JOIN _sync_txn t ON t.txn = o.txn
        WHERE t.replica = '${d.id}' AND o.o = 'I'
          AND NOT EXISTS (SELECT 1 FROM _sync_sequenced s WHERE s.txn = o.txn)
        ORDER BY t.local_seq DESC, o.idx DESC`,
    ) as Array<{ txn: string; idx: number; body: string }>;
    expect(ops.some((o) => LedgerOp.parse(JSON.parse(o.body)).t === table)).toBe(true);
    for (const o of ops) {
      const op = LedgerOp.parse(JSON.parse(o.body));
      const afterMeta = readRowMetaFull(d.db, op.t, op.u) ?? null;
      const { changes } = d.db.prepare(`DELETE FROM "${op.t}" WHERE uid = ?`).run(op.u);
      accountRebaseRows(d.db, op.t, -Number(changes));
      holdOp(d.db, {
        txn: o.txn,
        idx: o.idx,
        op,
        exists: false,
        reason: `UNIQUE constraint failed: ${table}.id`,
        afterMeta,
        kept: null,
        nowIso: new Date().toISOString(),
      });
    }
  });
  d.db.exec('COMMIT');
}

/**
 * Leave the device as a release before T16060 left it: its UNIQUE index refused
 * the ops on `uids`, the rest of that transaction applied, and it was done with
 * it. Returns the index of each refused op in the whole transaction.
 */
function refuse(d: Device, uids: readonly string[], columns: string): number[] {
  stage(d);
  const parts = all(
    d,
    `SELECT txn_json AS txn FROM _sync_inbox WHERE seq = ${d.cursor} ORDER BY txn_idx`,
  ).map((r) => LedgerTxn.parse(JSON.parse(String(r.txn))));
  const set = (txn: LedgerTxn, part: number): void => {
    d.db
      .prepare('UPDATE _sync_inbox SET txn_json = ? WHERE seq = ? AND txn_idx = ?')
      .run(JSON.stringify(txn), d.cursor, part);
  };
  parts.forEach((t, i) => {
    set({ ...t, ops: t.ops.filter((o) => !uids.includes(o.u)) }, i);
  });
  pull(d);
  parts.forEach(set);
  d.db.exec(`UPDATE _sync_inbox SET status = 'conflict' WHERE seq = ${d.cursor}`);
  const ops = parts.flatMap((t) => t.ops);
  return uids.map((uid) => {
    const op = ops.findIndex((o) => o.u === uid);
    expect(op, 'the last transaction does not write the row').toBeGreaterThanOrEqual(0);
    recordRefusal(d, op, ops[op] as LedgerOp, `UNIQUE constraint failed: ${columns}`);
    return op;
  });
}

/** An op the database refused, as every release records it. */
function recordRefusal(d: Device, idx: number, op: LedgerOp, rule: string): void {
  d.db.exec(
    `INSERT INTO _sync_conflict (stream, seq, txn_idx, op_idx, kind, tbl, uid, columns_json, rule,
         resolution, op_hlc, origin, created_at)
       VALUES ('${STREAM}', ${d.cursor}, 0, ${idx}, 'guard', '${op.t}', '${op.u}', '[]',
         '${rule}', 'op-voided', '${op.h}', '${published.at(-1)?.replicaId}',
         '2026-12-28T00:00:00.000Z')`,
  );
}

/**
 * The refusal is written by hand here. The real thing was checked outside the
 * repo: random edits were run with the code of v2026.12.19 until its pull
 * stopped, and the stores were continued with this code. Of 24 such groups, 5
 * held a refused write; they stayed different before T16168 and end equal now,
 * as do 20 more groups picked because they held one.
 */
it('the acceptance text names every criterion after a sync, and req add keeps them (T16188)', async () => {
  const [a, b] = (await shared('a', 'b')) as [Device, Device];
  await addChild(a, 'alpha');
  await addChild(b, 'beta');
  quiet([a, b]);
  const text = (d: Device): unknown[] =>
    JSON.parse(
      String(all(d, "SELECT acceptance_json AS t FROM tasks_tasks WHERE id = 'T001'")[0]?.t),
    );
  const rows = (d: Device): unknown[] =>
    all(
      d,
      "SELECT text FROM tasks_task_acceptance_criteria WHERE task_id = 'T001' ORDER BY ordinal",
    ).map((r) => r.text);
  for (const d of [a, b]) {
    expect(rows(d)).toHaveLength(2);
    expect(text(d)).toEqual(rows(d));
  }
  const gate = {
    kind: 'manual',
    prompt: 'Look at it',
    description: 'looked at',
    req: 'LOOK-1',
  } as const;
  await reqAdd(a.root, 'T001', gate);
  quiet([a, b]);
  for (const d of [a, b]) {
    expect(rows(d)).toHaveLength(3);
    expect(text(d)).toEqual([...rows(d).slice(0, 2), gate]);
  }
  expect(state(a).places).toHaveLength(2);
});

describe('a write an earlier release refused comes back after the upgrade (T16168)', () => {
  const PLACE = 'tasks_task_acceptance_criteria.task_id, tasks_task_acceptance_criteria.ordinal';
  const add = (uid: string, ordinal: number, fp: string): string =>
    `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, uid, birth_fp)
       VALUES ('ac-${uid}', 'T1000', ${ordinal}, '${uid}', 'text', '${uid}', '${fp}');`;
  const places = (d: Device): string[] => listOf(d, 'T1000').map((r) => `${r.uid} ${r.ordinal}`);
  /** a and b both gave place 2; b refused a's criterion 'theirs' and kept its own, 'mine'. */
  async function refused(theirs: string, mine: string): Promise<[Device, Device]> {
    const [a, b] = [await device('a'), await device('b')];
    write(
      a,
      `INSERT INTO tasks_tasks (id, title, type, status, priority) VALUES ('T1000', 'list', 'epic', 'pending', 'medium');
       ${add('one', 1, 'fp-one')}`,
    );
    for (const d of [a, b, a]) sync(d);
    write(b, add('mine', 2, mine));
    write(
      a,
      `${add('theirs', 2, theirs)} UPDATE tasks_tasks SET title = 'by a' WHERE id = 'T1000'`,
    );
    push(a);
    refuse(b, ['theirs'], PLACE);
    expect(places(b)).toEqual(['one 1', 'mine 2']);
    return [a, b];
  }

  for (const [theirs, mine, order] of [
    ['fp-1', 'fp-2', ['one 1', 'theirs 2', 'mine 3']],
    ['fp-2', 'fp-1', ['one 1', 'mine 2', 'theirs 3']],
  ] as const) {
    it(`${order[1]} keeps the place, on both devices`, async () => {
      const [a, b] = await refused(theirs, mine);
      write(b, "UPDATE tasks_tasks SET title = 'later, by b' WHERE id = 'T1000'");
      quiet([b, a]);
      for (const d of [a, b]) {
        expect(places(d)).toEqual(order);
        expect(all(d, 'SELECT title FROM tasks_tasks')).toEqual([{ title: 'later, by b' }]);
        expect(listConflicts(d.db, { open: true }).filter((c) => c.kind === 'guard')).toEqual([]);
      }
    });
  }

  it('also when its own device has moved or deleted it since', async () => {
    for (const [since, order] of [
      [
        "UPDATE tasks_task_acceptance_criteria SET ordinal = 5 WHERE uid = 'theirs'",
        ['one 1', 'mine 2', 'theirs 5'],
      ],
      ["DELETE FROM tasks_task_acceptance_criteria WHERE uid = 'theirs'", ['one 1', 'mine 2']],
    ] as const) {
      published = [];
      rmSync(join(dir, 'a'), { recursive: true, force: true });
      rmSync(join(dir, 'b'), { recursive: true, force: true });
      _resetDualScopeDbCache();
      const [a, b] = await refused('fp-1', 'fp-2');
      write(a, since);
      quiet([a, b]);
      for (const d of [a, b]) {
        expect(places(d)).toEqual(order);
        expect(all(d, "SELECT 1 FROM _sync_inbox WHERE status IN ('staged', 'pending')")).toEqual(
          [],
        );
        expect(listConflicts(d.db, { open: true }).filter((c) => c.kind === 'guard')).toEqual([]);
      }
    }
  });

  for (const split of [false, true]) {
    it(`of several refused writes${split ? ' in a split transaction' : ''} each keeps its own record`, async () => {
      const [a, b] = [await device('a'), await device('b')];
      write(
        a,
        `INSERT INTO tasks_tasks (id, title, type, status, priority) VALUES ('T1000', 'list', 'epic', 'pending', 'medium');
         ${add('one', 1, 'fp-one')}`,
      );
      for (const d of [a, b, a]) sync(d);
      write(b, add('mine', 2, 'fp-3') + add('more', 3, 'fp-4'));
      write(
        a,
        `UPDATE tasks_tasks SET title = 'by a' WHERE id = 'T1000';
         ${add('theirs', 2, 'fp-1')} ${add('other', 3, 'fp-2')} ${add('free', 9, 'fp-5')}`,
      );
      push(a);
      const last = published.at(-1) as (typeof published)[number];
      const [txn] = last.txns as [LedgerTxn];
      expect(txn.ops).toHaveLength(4);
      if (split) {
        last.txns = [
          { ...txn, part: [1, 2], ops: txn.ops.slice(0, 2) },
          { ...txn, part: [2, 2], ops: txn.ops.slice(2) },
        ];
      }
      const [theirs, other] = refuse(b, ['theirs', 'other'], PLACE);
      expect(theirs, 'a refused write must not come first').toBeGreaterThan(0);
      // Another kind of refusal in the same transaction is not this fix's to retry.
      const free = txn.ops.findIndex((o) => o.u === 'free');
      recordRefusal(b, free, txn.ops[free] as LedgerOp, 'NOT NULL constraint failed: x.y');
      b.db.exec(
        `CREATE TRIGGER no_more BEFORE INSERT ON tasks_task_acceptance_criteria WHEN NEW.uid = 'theirs'
           BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: again'); END`,
      );
      for (let round = 0; round < 3; round++) for (const d of [b, a]) sync(d);
      const guards = listConflicts(b.db).filter((c) => c.kind === 'guard');
      expect(guards.map((c) => [c.uid, c.opIdx, c.rule, c.resolvedAt === null])).toEqual([
        ['theirs', theirs, `UNIQUE constraint failed: ${PLACE}`, false],
        ['other', other, `UNIQUE constraint failed: ${PLACE}`, false],
        ['free', free, 'NOT NULL constraint failed: x.y', true],
        ['theirs', theirs, 'UNIQUE constraint failed: again', true],
      ]);
      expect(
        listOf(b, 'T1000')
          .map((r) => r.uid)
          .sort(),
      ).toEqual(['free', 'mine', 'more', 'one', 'other']);
    });
  }

  it('a write that is refused again stays refused, and is not tried a third time', async () => {
    const [a, b] = await refused('fp-1', 'fp-2');
    b.db.exec(
      `CREATE TRIGGER no_more BEFORE INSERT ON tasks_task_acceptance_criteria WHEN NEW.uid = 'theirs'
         BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: again'); END`,
    );
    for (let round = 0; round < 3; round++) for (const d of [b, a]) sync(d);
    const guards = listConflicts(b.db).filter((c) => c.kind === 'guard');
    expect(guards.map((c) => [c.rule, c.resolvedAt === null])).toEqual([
      [`UNIQUE constraint failed: ${PLACE}`, false],
      ['UNIQUE constraint failed: again', true],
    ]);
  });
});

describe('a store an earlier release left stuck recovers on its next syncs (T16060)', () => {
  it('a pull that failed on a taken place applies everything on the next sync', async () => {
    const [a, b] = [await device('a'), await device('b')];
    const add = (uid: string, ordinal: number): string =>
      `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, uid, birth_fp)
         VALUES ('ac-${uid}', 'T1000', ${ordinal}, '${uid}', 'text', '${uid}', 'fp-${uid}');`;
    write(
      a,
      `INSERT INTO tasks_tasks (id, title, type, status, priority) VALUES ('T1000', 'list', 'epic', 'pending', 'medium');
       ${add('one', 1)} ${add('two', 2)}`,
    );
    for (const d of [a, b, a]) sync(d);
    // b puts a new criterion in place 1 and moves the old one to 3.
    write(
      b,
      `${add('mine', -999)}
       UPDATE tasks_task_acceptance_criteria SET ordinal = 3 WHERE uid = 'one';
       UPDATE tasks_task_acceptance_criteria SET ordinal = 1 WHERE uid = 'mine';`,
    );
    // a writes 'one' too and takes place 3, so b takes its change back first. 2026.12.19 put 'one' back
    // while 'mine' still had the place and threw "UNIQUE constraint failed: ... task_id,
    // ... ordinal" on every pull: the rows stayed staged and nothing was applied.
    write(
      a,
      `UPDATE tasks_task_acceptance_criteria SET text = 'from a' WHERE uid = 'one'; ${add('theirs', 3)}`,
    );
    push(a);
    push(b);
    stage(b);
    const waiting = "SELECT status FROM _sync_inbox WHERE status NOT IN ('applied', 'conflict')";
    expect(all(b, waiting).length).toBeGreaterThan(0);
    sync(b);
    expect(all(b, waiting)).toEqual([]);
    quiet([a, b]);
    for (const d of [a, b]) {
      expect(
        all(d, 'SELECT ordinal, uid, text FROM tasks_task_acceptance_criteria ORDER BY ordinal'),
      ).toEqual([
        { ordinal: 1, uid: 'mine', text: 'mine' },
        { ordinal: 2, uid: 'two', text: 'two' },
        { ordinal: 3, uid: 'one', text: 'from a' },
        { ordinal: 4, uid: 'theirs', text: 'theirs' },
      ]);
    }
  });

  it('own tasks held on both devices come back, one under a new number', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    const fa = await addChild(a, 'alpha');
    const fb = await addChild(b, 'beta');
    for (const d of [a, b]) push(d);
    for (const d of [a, b]) strand(d);
    for (const d of [a, b]) expect(state(d).tasks).toEqual([]);
    for (let round = 0; round < 4; round++) for (const d of [a, b]) sync(d);
    settled([a, b], ['alpha', 'beta'], fa < fb ? 'alpha' : 'beta');
  });

  for (const [table, text, insert] of [
    [
      'brain_decisions',
      'decision',
      (name: string, i: number) =>
        `INSERT INTO brain_decisions (id, type, decision, rationale, confidence, created_at)
           VALUES ('D001', 'technical', '${name}', 'why', 'high', '2026-09-01 09:00:0${i}')`,
    ],
    [
      'brain_sticky_notes',
      'content',
      (name: string, i: number) =>
        `INSERT INTO brain_sticky_notes (id, content, created_at)
           VALUES ('SN-001', '${name}', '2026-09-01 09:00:0${i}')`,
    ],
  ] as const) {
    it(`${table}: own rows held on both devices come back, one under a new number`, async () => {
      const devices = [await device('a'), await device('b')];
      for (const [i, d] of devices.entries()) write(d, insert(`row ${i}`, i));
      for (const d of devices) push(d);
      for (const d of devices) strand(d, table);
      const rows = (d: Device) =>
        all(d, `SELECT uid, id, ${text} AS text FROM ${table} ORDER BY 3`);
      for (const d of devices) expect(rows(d)).toEqual([]);
      quiet(devices);
      converged(devices);
      for (const d of devices) {
        expect(rows(d)).toEqual(rows(devices[0] as Device));
        expect(rows(d).map((r) => r.text)).toEqual(['row 0', 'row 1']);
        expect(new Set(rows(d).map((r) => r.id)).size).toBe(2);
      }
    });
  }

  it('briefing and show name the held task, then its new number', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    const fa = await addChild(a, 'alpha');
    const fb = await addChild(b, 'beta');
    const [win, lose, title] = fa < fb ? [a, b, 'beta'] : [b, a, 'alpha'];
    writeFileSync(join(lose.root, '.cleo', 'nexus-link.json'), '{"version":1,"links":{}}');
    const briefed = async (): Promise<string[]> =>
      ((await computeBriefing(lose.root)).warnings ?? []).filter((line) =>
        line.startsWith('W_SYNC_NUMBERS'),
      );
    push(win);
    push(lose);
    strand(lose);
    expect(await briefed()).toEqual([
      `W_SYNC_NUMBERS: T002 "${title}" from this device is held by sync (UNIQUE constraint failed: tasks_tasks.id); nothing is lost. Run cleo cloud sync, then cleo cloud conflicts if it stays.`,
    ]);
    await expect(showTask('T002', lose.root)).rejects.toMatchObject({
      codeName: 'E_SYNC_HELD',
      held: { values: { title } },
    });

    for (let round = 0; round < 4; round++) for (const d of [win, lose]) sync(d);
    const moved = all(lose, `SELECT id FROM tasks_tasks WHERE title = '${title}'`)[0]?.id as string;
    expect(moved).not.toBe('T002');
    expect(await briefed()).toEqual([
      `W_SYNC_NUMBERS: T002 "${title}" is now ${moved}: two devices had both used T002.`,
    ]);
    const warned = async (id: string): Promise<string[]> => {
      drainWarnings();
      await showTask(id, lose.root);
      return (drainWarnings() ?? [])
        .filter((warning) => warning.code === 'W_TASK_RENUMBERED')
        .map((warning) => warning.message);
    };
    expect(await warned('T002')).toEqual([
      `Two devices had both used T002: the other task is now ${moved}.`,
    ]);
    expect(await warned(moved)).toEqual([]);
  });

  it('briefing and show name the own task while the other one has its number', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    const fa = await addChild(a, 'alpha');
    const fb = await addChild(b, 'beta');
    const [win, lose, title] = fa < fb ? [a, b, 'beta'] : [b, a, 'alpha'];
    writeFileSync(join(lose.root, '.cleo', 'nexus-link.json'), '{"version":1,"links":{}}');
    const cite = (doc: string): void =>
      write(
        lose,
        `INSERT INTO brain_page_edges (from_id, to_id, edge_type) VALUES ('doc:${doc}', 'task:T002', 'cites')`,
      );
    cite('before');
    push(win);
    seal(lose);
    const stop = (when: string): void => {
      lose.db.exec('DROP TRIGGER IF EXISTS test_stop');
      if (when) {
        lose.db.exec(
          `CREATE TRIGGER test_stop BEFORE ${when} BEGIN SELECT RAISE(ABORT, 'cut off'); END`,
        );
      }
    };
    // Held: an earlier release left it out while the other task arrived.
    strand(lose);
    stop("INSERT ON tasks_tasks WHEN NEW.id LIKE '%~held'");
    pull(lose);
    drainWarnings();
    expect((await showTask('T002', lose.root)).title).not.toBe(title);
    expect(
      (drainWarnings() ?? []).filter((w) => w.code === 'W_TASK_HELD').map((w) => w.message),
    ).toEqual([
      `This device also made a task T002, "${title}". Sync holds it until it gets a new number; nothing is lost. Run cleo cloud sync.`,
    ]);
    // Written while the other task is T002 here: it means that one.
    clock = Date.now() + 1;
    cite('after');
    // Placed, but the sync was cut off before the new number.
    stop("UPDATE OF id ON tasks_tasks WHEN OLD.id LIKE '%~held'");
    push(lose);
    expect(() => pull(lose)).toThrow('cut off');
    expect(
      ((await computeBriefing(lose.root)).warnings ?? []).filter((l) =>
        l.startsWith('W_SYNC_NUMBERS'),
      ),
    ).toEqual([
      `W_SYNC_NUMBERS: T002 "${title}" from this device is held by sync (another device has its number, it gets a new one); nothing is lost. Run cleo cloud sync, then cleo cloud conflicts if it stays.`,
    ]);
    stop('');
    for (let round = 0; round < 4; round++) for (const d of [win, lose]) sync(d);
    settled([a, b], ['alpha', 'beta'], win === a ? 'alpha' : 'beta');
    for (const d of [a, b]) {
      expect(
        all(
          d,
          `SELECT e.from_id AS doc, t.title = '${title}' AS own FROM brain_page_edges e
             JOIN tasks_tasks t ON e.to_id = 'task:' || t.id
            WHERE e.edge_type = 'cites' ORDER BY e.from_id`,
        ),
        'an edge names the other task',
      ).toEqual([
        { doc: 'doc:after', own: 0 },
        { doc: 'doc:before', own: 1 },
      ]);
    }
  });

  it('a re-mint sealed with a criterion moving from no task never empties it', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    const fa = await addChild(a, 'alpha');
    const fb = await addChild(b, 'beta');
    const [win, lose] = fa < fb ? [a, b] : [b, a];
    push(win);
    push(lose);
    // Cut the sync off right after the re-mint is sealed, as it was sealed then.
    expect(() =>
      pull(lose, (d) => {
        const remint = all(
          d,
          `SELECT o.txn, o.idx, o.body FROM _sync_op o JOIN _sync_txn t ON t.txn = o.txn
            WHERE t.kind = 'remint' AND o.tbl = 'tasks_task_acceptance_criteria' AND o.o = 'U'`,
        ) as Array<{ txn: string; idx: number; body: string }>;
        if (remint.length === 0) return;
        for (const r of remint) {
          const op = JSON.parse(r.body);
          const row = d.db
            .prepare(
              `SELECT t.uid FROM tasks_task_acceptance_criteria c JOIN tasks_tasks t ON t.id = c.task_id
                WHERE c.uid = ?`,
            )
            .get(op.u) as { uid: string };
          op.a.task_id = row.uid;
          op.b = { ...op.b, task_id: null };
          d.db
            .prepare('UPDATE _sync_op SET body = ? WHERE txn = ? AND idx = ?')
            .run(JSON.stringify(op), r.txn, r.idx);
        }
        throw new Error('cut off');
      }),
    ).toThrow('cut off');
    for (let round = 0; round < 4; round++) for (const d of [lose, win]) sync(d);
    settled([a, b], ['alpha', 'beta'], win === a ? 'alpha' : 'beta');
  });
});
