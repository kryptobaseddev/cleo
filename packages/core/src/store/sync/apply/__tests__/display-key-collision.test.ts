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
import { LedgerActor, LedgerOp, type LedgerTxn } from '@cleocode/contracts/ledger';
import { SYNC_SCHEMA_VERSION } from '@cleocode/contracts/sync-schema.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addTask } from '../../../../tasks/add.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../../dual-scope-db.js';
import { setCaptureEnabled } from '../../capture.js';
import { listConflicts } from '../../conflicts.js';
import { setSyncFlag } from '../../flags.js';
import { listHeldOps } from '../../held.js';
import { stageTxns } from '../../inbox.js';
import { sealPending } from '../../sealer.js';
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

async function device(name: keyof typeof IDS): Promise<Device> {
  const root = join(dir, name);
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
      .prepare('SELECT txn, hlc, via, kind, actor FROM _sync_txn WHERE replica = ? ORDER BY local_seq')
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

function pull(d: Device): ApplyReport {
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
  return applyStagedTxns(d.db, {
    scope: 'project',
    stream: STREAM,
    replica: d.id,
    now: () => Date.now(),
    seal: () => seal(d),
  });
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
async function addChild(d: Device, title: string): Promise<string> {
  const made = await addTask(
    {
      title,
      description: `The task ${title} created offline`,
      parentId: 'T001',
      acceptance: ['tests pass', `only ${title}`],
    },
    d.root,
  );
  expect(made.task.id, 'the counters gave different numbers').toBe('T002');
  return (d.db.prepare('SELECT birth_fp AS fp FROM tasks_tasks WHERE id = ?').get('T002') as {
    fp: string;
  }).fp;
}

/** Tasks with their criteria, parent and the parent's projection of them, by title. */
const state = (d: Device) => ({
  tasks: all(d, "SELECT uid, id, title, parent_id FROM tasks_tasks WHERE id <> 'T001' ORDER BY title"),
  criteria: all(
    d,
    `SELECT c.uid, c.id, t.title, c.text FROM tasks_task_acceptance_criteria c
       JOIN tasks_tasks t ON t.id = c.task_id WHERE c.kind = 'text' ORDER BY t.title, c.ordinal`,
  ),
});

function settled(devices: readonly Device[], titles: readonly string[], winner: string): void {
  for (const d of devices) {
    const got = state(d);
    expect(got, 'the devices differ').toEqual(state(devices[0] as Device));
    expect(got.tasks.map((t) => t.title)).toEqual([...titles].sort());
    expect(new Set(got.tasks.map((t) => t.id)).size).toBe(titles.length);
    expect(got.tasks.find((t) => t.id === 'T002')?.title, 'the smaller fingerprint keeps it').toBe(
      winner,
    );
    expect(got.tasks.every((t) => t.parent_id === 'T001')).toBe(true);
    expect(got.criteria.map((c) => `${c.title}: ${c.text}`)).toEqual(
      [...titles].sort().flatMap((t) => [`${t}: tests pass`, `${t}: only ${t}`]),
    );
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

describe('devices that allocated the same T number offline (T16060)', () => {
  for (const first of ['winner', 'loser'] as const) {
    it(`two devices, the ${first} publishes first: both keep both tasks`, async () => {
      const [a, b] = (await shared('a', 'b')) as [Device, Device];
      const fa = await addChild(a, 'alpha');
      const fb = await addChild(b, 'beta');
      const [win, lose] = fa < fb ? [a, b] : [b, a];
      const order = first === 'winner' ? [win, lose] : [lose, win];
      for (let round = 0; round < 3; round++) for (const d of order) sync(d);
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
});
