/**
 * Devices that share a stream, for the number and place clash tests (T16060).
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
import { LedgerActor, LedgerOp, type LedgerTxn } from '@cleocode/contracts/ledger';
import { SYNC_SCHEMA_VERSION } from '@cleocode/contracts/sync-schema.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildAcRowId } from '../../../../tasks/ac-identity.js';
import { addTask } from '../../../../tasks/add.js';
import { getTaskAccessor } from '../../../data-accessor.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../../dual-scope-db.js';
import { finishCaptureFrame, openCaptureFrame, setCaptureEnabled } from '../../capture.js';
import { listConflicts } from '../../conflicts.js';
import { setSyncFlag } from '../../flags.js';
import { listHeldOps } from '../../held.js';
import { stageTxns } from '../../inbox.js';
import { numberReport } from '../../number-collisions.js';
import { sealPending } from '../../sealer.js';
import { type ApplyReport, applyStagedTxns } from '../applier.js';

export const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../../../migrations/sync-journal');
export const STREAM = 'project:t16060-display-key';
export const IDS = {
  a: '0192aaaa-7f00-7000-8000-00000000000a',
  b: '0192bbbb-7f00-7000-8000-00000000000b',
  c: '0192cccc-7f00-7000-8000-00000000000c',
} as const;
export let clock = Date.now();
export let dir: string;
export let published: Array<{ replicaId: string; txns: LedgerTxn[] }>;

export interface Device {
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

/**
 * A store with capture on. `tasks` opens the task store first, as every real
 * device did long before sync: its migrations take 11 s once capture is on.
 */
export async function device(
  name: keyof typeof IDS,
  folder: string = name,
  tasks = false,
): Promise<Device> {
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
  if (tasks) await getTaskAccessor(root);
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

export function seal(d: Device): void {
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
export function push(d: Device): number {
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
export function stage(d: Device): void {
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
export function pull(
  d: Device,
  afterSeal: (d: Device) => void = () => {},
  pageMs?: number,
): ApplyReport {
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
export function write(d: Device, sql: string): void {
  d.db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(d.db, 'write', null);
  d.db.exec(sql);
  finishCaptureFrame(d.db, frame);
  d.db.exec('COMMIT');
}

/** One cloud sync, in its real order: push, then pull. */
export function sync(d: Device): ApplyReport {
  push(d);
  return pull(d);
}

export const all = (d: Device, sql: string): Array<Record<string, unknown>> =>
  d.db.prepare(sql).all() as Array<Record<string, unknown>>;

/** The devices share epic T001 and are in sync. */
export async function shared(...names: Array<keyof typeof IDS>): Promise<Device[]> {
  const devices: Device[] = [];
  for (const name of names) devices.push(await device(name, name, true));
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

/**
 * The device creates a child offline; returns its birth fingerprint. Each child
 * is born in its own second: the uid of a task's page node is made from its
 * number and that second. Give `at` to choose the instant, for a clash of both.
 */
export async function addChild(
  d: Device,
  title: string,
  id = 'T002',
  at?: number,
): Promise<string> {
  if (at === undefined) {
    await new Promise((next) => setTimeout(next, 1005 - (Date.now() % 1000)));
  } else vi.useFakeTimers({ toFake: ['Date'], now: at });
  const made = await addTask(
    {
      title,
      description: `The task ${title} created offline`,
      parentId: 'T001',
      acceptance: ['tests pass', `only ${title}`],
    },
    d.root,
  ).finally(() => vi.useRealTimers());
  expect(made.task.id, 'the counters gave different numbers').toBe(id);
  return (
    d.db.prepare('SELECT birth_fp AS fp FROM tasks_tasks WHERE id = ?').get(id) as {
      fp: string;
    }
  ).fp;
}

/** Tasks with their own criteria by title, and the parent's criterion for each child. */
export const state = (d: Device) => ({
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
export function converged(devices: readonly Device[]): void {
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
export function quiet(devices: readonly Device[]): void {
  let still = 0;
  for (let round = 0; round < 20 && still < 2; round++) {
    const before = published.length;
    for (const d of devices) sync(d);
    still = published.length === before ? still + 1 : 0;
  }
  expect(still, 'the devices still publish after 20 rounds').toBe(2);
}

export function settled(
  devices: readonly Device[],
  titles: readonly string[],
  winner: string,
): void {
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
    // Each its own place. A place may stay empty: a criterion that lost its place
    // twice goes above every place taken then (see criterion-place.test.ts).
    const places = got.places.map((p) => Number(p.ordinal));
    expect(new Set(places).size).toBe(titles.length);
    expect(Math.min(...places)).toBe(1);
  }
}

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

export const listOf = (d: Device, task: string): Array<{ uid: string; ordinal: number }> =>
  d.db
    .prepare(
      'SELECT uid, ordinal FROM tasks_task_acceptance_criteria WHERE task_id = ? ORDER BY ordinal',
    )
    .all(task) as Array<{ uid: string; ordinal: number }>;

export const parkedOn = (d: Device): Array<Record<string, unknown>> =>
  all(d, 'SELECT uid, ordinal FROM tasks_task_acceptance_criteria WHERE ordinal < 1');

/** Start an empty stream. */
export function newStream(): void {
  published = [];
}

/** Let the next seal happen at `ms`. */
export function setClock(ms: number): void {
  clock = ms;
}

/** Declare one random run and what must hold after it. */
export function randomRun(
  names: ReadonlyArray<keyof typeof IDS>,
  lists: number,
  every: number,
  seed: number,
): void {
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
