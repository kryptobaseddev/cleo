/**
 * Sending the signed outbox (T16546) to a stand-in server that takes numbers
 * without a gap and decides a transaction with its last part, as cleo-nexus
 * does. Stopped at each lost request, each lost answer and each local write. No network.
 *
 * @task T16546
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type DatabaseSync, StatementSync } from 'node:sqlite';
import { READABLE_SYNC_LIMITS } from '@cleocode/contracts/readable-sync';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMigratedStore } from '../../store/__tests__/migrated-store.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../store/dual-scope-db.js';
import { setCaptureEnabled } from '../../store/sync/capture.js';
import {
  blockReadableStream,
  checkReadableStore,
  joinReadableStreams,
} from '../../store/sync/readable-stream.js';
import type { SyncOpenOptions } from '../../store/sync/replica.js';
import { ReplicaRegistry } from '../../store/sync/replica-registry.js';
import { type FetchLike, Http } from '../http.js';
import { pushReadableStream } from '../readable-push.js';
import { ReadableStreamCalls } from '../readable-sync.js';

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../migrations/sync-journal');
const STREAM = 'project:0192ffff-7f00-7000-8000-000000016546' as const;
const EPOCH = '3f2f9c1e-0b7a-4a55-9d59-1f1f4f0a0001';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

/** A made-up text. The stand-in reads only this much of it. */
interface Text {
  readonly txn: number;
  readonly part?: readonly [number, number];
  readonly refuse?: true;
  readonly pad?: string;
}
type Txns = Array<{ replicaSeq: number; body: string }>;

class StandIn {
  calls: Array<{ txns: Txns; confirmed?: number }> = [];
  /** Lose this call, counted from 1, before or after the server did its part. */
  loseRequest = 0;
  loseAnswer = 0;
  /** Runs here while a call is on its way. */
  meanwhile: () => void = () => {};
  /** End the call at this number, with this. */
  stopAt: { replicaSeq: number; stop: object } | null = null;
  /** The group of the next part is gone. */
  gone = false;
  taken: Array<{ body: string; seq?: number; outcome: object }> = [];
  head = 0;

  readonly fetch: FetchLike = async (_input, init) => {
    // Nothing here waits for a timer, so a test timeout could not stop an endless run.
    if (this.calls.length >= 100) throw new Error('too many calls for one test step');
    const body = JSON.parse(String(init?.body)) as { txns: Txns; confirmed?: number };
    this.calls.push(body);
    if (this.calls.length === this.loseRequest) throw new TypeError('the request got lost');
    const data = this.take(body.txns);
    this.meanwhile();
    if (this.calls.length === this.loseAnswer) throw new TypeError('the answer got lost');
    return new Response(JSON.stringify({ success: true, data: { epoch: EPOCH, ...data } }));
  };

  private take(txns: Txns): object {
    const results: object[] = [];
    for (const { replicaSeq, body } of txns) {
      const { part, refuse } = JSON.parse(body) as Text;
      const had = this.taken[replicaSeq];
      if (this.stopAt?.replicaSeq === replicaSeq)
        return { headSeq: this.head, results, stopped: { replicaSeq, ...this.stopAt.stop } };
      if (had === undefined) {
        expect(replicaSeq).toBe(this.taken.length);
        const waits = part !== undefined && part[0] < part[1] && !refuse;
        this.taken.push(
          this.gone || waits
            ? { body, outcome: { status: this.gone ? 'abandoned' : 'waiting', ops: [] } }
            : {
                body,
                seq: ++this.head,
                outcome: { status: refuse ? 'refused' : 'applied', ops: [] },
              },
        );
      } else expect(had.body).toBe(body);
      const { seq, outcome } = this.taken[replicaSeq] as (typeof this.taken)[number];
      results.push({ replicaSeq, seq, duplicate: had !== undefined, outcome });
      if (this.gone || (part !== undefined && part[0] === part[1])) break;
    }
    return { headSeq: this.head, results, stopped: null };
  }
}

let dir: string;
let db: DatabaseSync;
let open: SyncOpenOptions;
let replica: string;
let server: StandIn;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-readable-push-'));
  mkdirSync(join(dir, 'cleo'), { recursive: true });
  mkdirSync(join(dir, 'a', '.cleo'), { recursive: true });
  vi.stubEnv('CLEO_HOME', join(dir, 'cleo'));
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  await fresh('a');
});

afterEach(() => {
  vi.restoreAllMocks();
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** A store whose stream is open, and a server that has nothing of it. */
async function fresh(name: string): Promise<void> {
  _resetDualScopeDbCache();
  const dbPath = join(dir, name, '.cleo', 'cleo.db');
  mkdirSync(join(dir, name, '.cleo'), { recursive: true });
  await createMigratedStore(dbPath);
  db = getDualScopeNativeDb(await openDualScopeDbAtPath('project', dbPath));
  setCaptureEnabled(db, 'project', true, { schemaRoot: SYNC_SCHEMA });
  const registry = new ReplicaRegistry(join(dir, `${name}.json`), 'dev-a');
  open = { dbPath, scope: 'project', mode: 'test', registry };
  replica = checkReadableStore(db, open);
  joinReadableStreams(db, [STREAM], { epoch: EPOCH, state: 'open', cursor: null });
  server = new StandIn();
}

function outbox(texts: readonly Text[]): void {
  const add = db.prepare(
    `INSERT INTO _sync_readable_outbox
       (stream, replica_id, replica_seq, txn_id, part, parts, body, body_hashes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'now')`,
  );
  for (const [i, text] of texts.entries()) {
    const body = JSON.stringify(text);
    const [part, parts] = text.part ?? [0, 1];
    const hashes = JSON.stringify([sha(body)]);
    add.run(STREAM, replica, i, `${replica}:${text.txn}`, part, parts, body, hashes);
  }
}

const push = () => {
  const http = new Http({
    ...{ baseUrl: 'https://nexus.test', token: 't', maxAttempts: 1 },
    fetch: server.fetch,
  });
  return pushReadableStream({
    db,
    open,
    stream: STREAM,
    calls: new ReadableStreamCalls(http, STREAM),
  });
};

/** What the server decided on each number, as the store has it. */
const outcomes = (): unknown[] =>
  db
    .prepare('SELECT outcome FROM _sync_readable_outbox ORDER BY replica_seq')
    .all()
    .map(({ outcome }) => (outcome === null ? null : JSON.parse(String(outcome)).outcome.status));

const sentNumbers = (): number[][] =>
  server.calls.map(({ txns }) => txns.map(({ replicaSeq }) => replicaSeq));

/** One plain, three parts, one refused, one plain. */
const MIXED: readonly Text[] = [
  { txn: 1 },
  { txn: 2, part: [1, 3] },
  { txn: 2, part: [2, 3] },
  { txn: 2, part: [3, 3] },
  { txn: 3, refuse: true },
  { txn: 4 },
];
const DECIDED = ['applied', 'applied', 'applied', 'applied', 'refused', 'applied'];

describe('sending the outbox', () => {
  it('sends in order, goes on after the last part, and keeps each decision', async () => {
    outbox(MIXED);
    expect(await push()).toEqual({ status: 'sent' });
    expect(sentNumbers()).toEqual([
      [0, 1, 2, 3, 4, 5],
      [4, 5],
    ]);
    expect(outcomes()).toEqual(DECIDED);
    expect(await push()).toEqual({ status: 'sent' });
    expect(server.calls).toHaveLength(2);
  });

  it('keeps to the size of one call, and sends a larger text alone', async () => {
    const pad = 'x'.repeat(READABLE_SYNC_LIMITS.pushBytes / 2);
    outbox([{ txn: 1, pad }, { txn: 2, pad }, { txn: 3, pad: pad + pad }, { txn: 4 }]);
    expect(await push()).toEqual({ status: 'sent' });
    expect(sentNumbers()).toEqual([[0], [1], [2], [3]]);
  });

  it('sends at most as many texts as one call takes', async () => {
    outbox(Array.from({ length: READABLE_SYNC_LIMITS.pushTxns + 1 }, (_, i) => ({ txn: i + 1 })));
    expect(await push()).toEqual({ status: 'sent' });
    expect(sentNumbers().map((call) => call.length)).toEqual([READABLE_SYNC_LIMITS.pushTxns, 1]);
  });
});

describe('a run that stops', () => {
  it.each(['loseRequest', 'loseAnswer'] as const)('goes on after each call: %s', async (lose) => {
    for (const n of [1, 2]) {
      await fresh(`${lose}-${n}`);
      outbox(MIXED);
      server[lose] = n;
      await expect(push()).rejects.toThrow();
      expect(await push()).toEqual({ status: 'sent' });
      expect(outcomes()).toEqual(DECIDED);
      expect(server.taken).toHaveLength(MIXED.length);
    }
  });

  it('goes on after each local write', async () => {
    const run = StatementSync.prototype.run;
    let stops = 0;
    for (let n = 1; ; n++) {
      await fresh(`write-${n}`);
      outbox(MIXED);
      let writes = 0;
      const spy = vi.spyOn(StatementSync.prototype, 'run').mockImplementation(function (
        this: StatementSync,
        ...args: Parameters<typeof run>
      ) {
        if (++writes === n) throw new Error('killed');
        return run.apply(this, args);
      });
      const first = await push().catch((err: Error) => err.message);
      spy.mockRestore();
      if (writes < n) break;
      stops++;
      expect(first).toBe('killed');
      expect(await push()).toEqual({ status: 'sent' });
      expect(outcomes()).toEqual(DECIDED);
      expect(server.taken).toHaveLength(MIXED.length);
    }
    expect(stops).toBeGreaterThanOrEqual(4);
  });

  it('goes on between two parts', async () => {
    outbox(MIXED);
    server.stopAt = { replicaSeq: 2, stop: { status: 'wait', serverVersion: 1 } };
    expect(await push()).toMatchObject({ status: 'wait', replicaSeq: 2 });
    expect(outcomes()).toEqual(['applied', null, null, null, null, null]);
    server.stopAt = null;
    expect(await push()).toEqual({ status: 'sent' });
    expect(sentNumbers()[1]).toEqual([1, 2, 3, 4, 5]);
    expect(outcomes()).toEqual(DECIDED);
  });

  it.each([
    { status: 'gap', expected: 0 },
    { status: 'number-used' },
    { status: 'wait', serverVersion: 1 },
    { status: 'sign-again', serverTimeMs: 1 },
    { status: 'rejected', reason: 'forbidden-column' },
  ])('says why the server stopped it: $status', async (stop) => {
    outbox([{ txn: 1 }, { txn: 2 }, { txn: 3 }]);
    server.stopAt = { replicaSeq: 1, stop };
    expect(await push()).toEqual({ replicaSeq: 1, ...stop });
    expect(server.calls).toHaveLength(1);
    expect(outcomes()).toEqual(['applied', null, null]);
  });

  it('stops at a part whose transaction the server gave up', async () => {
    outbox([
      { txn: 1, part: [1, 2] },
      { txn: 1, part: [2, 2] },
    ]);
    server.gone = true;
    expect(await push()).toEqual({ status: 'abandoned', replicaSeq: 0 });
    expect(outcomes()).toEqual([null, null]);
  });

  it('sends the later parts of a transaction whose first part was refused', async () => {
    outbox([
      { txn: 1, part: [1, 3], refuse: true },
      { txn: 1, part: [2, 3], refuse: true },
      { txn: 1, part: [3, 3], refuse: true },
      { txn: 2 },
    ]);
    server.stopAt = { replicaSeq: 1, stop: { status: 'wait', serverVersion: 1 } };
    expect(await push()).toMatchObject({ status: 'wait' });
    expect(outcomes()).toEqual(['refused', null, null, null]);
    server.stopAt = null;
    expect(await push()).toEqual({ status: 'sent' });
    expect(outcomes()).toEqual(['refused', 'refused', 'refused', 'applied']);
  });

  it('stops when the outbox has another text than the one it sent', async () => {
    outbox([{ txn: 1 }, { txn: 2 }]);
    db.exec("UPDATE _sync_readable_outbox SET body_hashes = '[]' WHERE replica_seq = 0");
    expect(await push()).toEqual({ status: 'copied', replicaSeq: 0 });
    expect(outcomes()).toEqual([null, null]);
  });

  it('sends what comes before a removed text, and stops there', async () => {
    outbox([{ txn: 1 }, { txn: 2 }, { txn: 3 }]);
    db.exec('UPDATE _sync_readable_outbox SET body = NULL WHERE replica_seq = 1');
    expect(await push()).toEqual({ status: 'text-removed', replicaSeq: 1 });
    expect(sentNumbers()).toEqual([[0]]);
    expect(outcomes()).toEqual(['applied', null, null]);
  });
});

describe('when nothing may be sent', () => {
  const set = (sql: string) => () => db.exec(`UPDATE _sync_readable_stream SET ${sql}`);
  it.each([
    ['another state', set("state = 'push-stopped'")],
    ['a rejoin', set("state = 'rejoining'")],
    ['another epoch on the server', set("server_epoch = 'other'")],
    ['a block', () => blockReadableStream(db, STREAM, 'a reason')],
    ['no record of the stream', () => db.exec('DELETE FROM _sync_readable_stream')],
  ])('makes no call: %s', async (_name, change) => {
    outbox([{ txn: 1 }]);
    change();
    expect(await push()).toEqual({ status: 'not-open' });
    expect(server.calls).toEqual([]);
    expect(outcomes()).toEqual([null]);
  });

  it.each([
    ['the server', "server_epoch = 'other'"],
    ['the stream', "epoch = 'other', server_epoch = 'other'"],
  ])('stores no answer when the epoch of %s changed during the call', async (_name, change) => {
    outbox([{ txn: 1 }, { txn: 2 }]);
    server.meanwhile = set(change);
    expect(await push()).toEqual({ status: 'not-open' });
    expect(server.calls).toHaveLength(1);
    expect(outcomes()).toEqual([null, null]);
  });
});
