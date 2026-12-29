/**
 * The typed calls of the readable sync path against a stand-in server: what
 * they send, which answers they take, and how they read a refusal.
 *
 * @task T15185
 */

import { SYNC_REFUSAL_REASONS } from '@cleocode/contracts/readable-sync';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../../store/sync/sealer-values.js';
import { sha256Hex } from '../crypto.js';
import { Http, NexusError } from '../http.js';
import { HandshakeCalls, ReadableStreamCalls, syncRefusalOf } from '../readable-sync.js';

const EPOCH = '3f2f9c1e-0b7a-4a55-9d59-1f1f4f0a0001';
const OTHER_EPOCH = '3f2f9c1e-0b7a-4a55-9d59-1f1f4f0a0002';
const REPLICA = '0192f1c2-0000-7000-8000-000000000001';
const HANDSHAKE = '0192f1c2-0000-7000-8000-0000000000aa';
const PROJECT = '11111111-2222-4333-8444-555555555555';
const STREAM = `project:${PROJECT}`;
const HLC = `1790545492500-000003-${REPLICA}`;
const [A, B] = ['a'.repeat(64), 'b'.repeat(64)];
const from = { epoch: EPOCH, replicaId: REPLICA };
const at = { ...from, handshakeId: HANDSHAKE };

interface Sent {
  method: string;
  path: string;
  body: unknown;
}

/** A server that gives the same answer to every call, and keeps what it was sent. */
function standIn(answer: { data: object } | { status: number; error: object }) {
  const sent: Sent[] = [];
  const http = new Http({
    baseUrl: 'https://nexus.test',
    token: 't',
    sleep: async () => {},
    fetch: async (input, init) => {
      sent.push({
        method: init?.method ?? 'GET',
        path: input.replace('https://nexus.test', ''),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return 'data' in answer
        ? new Response(JSON.stringify({ success: true, ...answer }))
        : new Response(JSON.stringify({ success: false, error: answer.error }), {
            status: answer.status,
          });
    },
  });
  return {
    sent,
    shared: new HandshakeCalls(http, PROJECT, { personal: false }),
    personal: new HandshakeCalls(http, PROJECT, { personal: true }),
    stream: new ReadableStreamCalls(http, STREAM),
  };
}

const answers = (data: object) => standIn({ data: { epoch: EPOCH, ...data } });
const isBroken = (call: Promise<unknown>) =>
  expect(call).rejects.toMatchObject({ name: 'NexusError', code: 'E_PROTOCOL' });

const row = {
  tbl: 'tasks_tasks',
  uid: 'u1',
  deleted: false,
  data: { title: 'One', size: null, big: { $i: '9007199254740993' } },
  fhlc: { title: HLC, size: HLC, big: HLC },
  merge: {
    status: { leave: HLC, frontier: [{ value: 'done', hlc: HLC }], derived: true as const },
  },
  hlc: HLC,
  birthFp: null,
  movedTo: null,
};

describe('the handshake', () => {
  const base = `/v1/projects/${PROJECT}/handshake`;

  it('looks without an epoch, and takes a comparison it cannot read as none', async () => {
    const compared = { stream: STREAM, status: 'mismatch', atSeq: 4, comparedAt: '2026-12-29' };
    const server = answers({
      state: 'closing',
      headSeq: 4,
      compared: [
        { ...compared, diff: { from: 'a later version' } },
        {
          ...compared,
          diff: {
            unchecked: ['files'],
            tables: [{ stream: STREAM, table: 'tasks_tasks', what: ['rows'] }],
            files: [],
            pages: { device: 2, cloud: 2 },
          },
        },
      ],
      closedAt: 4,
      base: null,
      running: {
        handshakeId: HANDSHAKE,
        replicaId: REPLICA,
        status: 'closing',
        remainingMs: 1000,
      },
      replica: { replicaId: REPLICA, status: 'closing' },
      later: 'a field of a later version',
    });
    const look = await server.shared.look(REPLICA);
    expect(look.compared.map((c) => c.diff?.tables[0]?.what)).toEqual([undefined, ['rows']]);
    expect(look).not.toHaveProperty('later');
    expect(server.sent).toEqual([
      { method: 'GET', path: `${base}?replicaId=${REPLICA}`, body: undefined },
    ]);
  });

  it('sends each step with its binding and nothing else of the caller', async () => {
    const wide = { ...at, note: 'must not travel' };
    const renewed = { state: 'old', remainingMs: 10 };
    const steps: [object, (s: ReturnType<typeof standIn>) => Promise<unknown>, string, object][] = [
      [
        { handshakeId: HANDSHAKE, state: 'old', headSeq: 0, status: 'trial' },
        (s) => s.shared.trial(wide),
        '',
        { ...from, mode: 'trial' },
      ],
      [
        { state: 'closing', closedAt: 7 },
        (s) => s.shared.close(wide, 7),
        '/close',
        { ...at, oldHeadSeq: 7 },
      ],
      [renewed, (s) => s.shared.renew(wide), '/renew', at],
      [
        { state: 'open', closedAt: 7 },
        (s) => s.shared.switch(wide, 7),
        '/switch',
        { ...at, closedAt: 7 },
      ],
      [{ state: 'old' }, (s) => s.shared.reopen(wide, 7), '/reopen', { ...at, closedAt: 7 }],
    ];
    for (const [data, step, path, body] of steps) {
      const server = answers(data);
      expect(await step(server)).toEqual({ epoch: EPOCH, ...data });
      expect(server.sent).toEqual([{ method: 'POST', path: `${base}${path}`, body }]);
    }
  });

  it('moves personal rows on their own path', async () => {
    const server = answers({ state: 'old', remainingMs: 10 });
    await server.personal.renew(at);
    expect(server.sent[0]?.path).toBe(`/v1/projects/${PROJECT}/personal-handshake/renew`);
  });

  it('sends a page with the hash of its canonical text', async () => {
    const items = { rows: [row], conflicts: [], cutoffs: [], highest: { tasks_tasks: 9 } };
    const server = answers({ state: 'old', remainingMs: 10, duplicate: false });
    expect((await server.shared.page(at, 3, STREAM, items)).duplicate).toBe(false);
    const sha256 = sha256Hex(Buffer.from(canonicalJson(items), 'utf8'));
    expect(server.sent).toEqual([
      { method: 'PUT', path: `${base}/pages/3`, body: { ...at, stream: STREAM, sha256, items } },
    ]);
  });

  it('refuses a close or a switch at another position', async () => {
    await isBroken(answers({ state: 'closing', closedAt: 8 }).shared.close(at, 7));
    await isBroken(answers({ state: 'open', closedAt: 8 }).shared.switch(at, 7));
  });

  it('takes a comparison only when its result fits what it lists', async () => {
    const report = { pages: 2, streams: {} };
    const good = {
      state: 'closing',
      remainingMs: 10,
      status: 'verified',
      pages: 2,
      devicePages: 2,
      differences: [],
      missingFiles: [],
      unchecked: [],
      maySwitch: true,
    };
    const server = answers(good);
    expect((await server.shared.verify(at, 7, report)).maySwitch).toBe(true);
    expect(server.sent[0]?.body).toEqual({ ...at, closedAt: 7, report });

    const difference = { stream: STREAM, table: 'tasks_tasks', what: ['count'] };
    const missing = { stream: STREAM, table: 'docs', count: 1, sha256: [A] };
    const verify = (change: object, closedAt: number | null = 7) =>
      answers({ ...good, ...change }).shared.verify(at, closedAt, report);
    await isBroken(verify({ differences: [difference] }));
    await isBroken(verify({ missingFiles: [missing] }));
    await isBroken(verify({ pages: 1 }));
    await isBroken(verify({ devicePages: 1, pages: 1 }));
    await isBroken(verify({ unchecked: ['merge'] }));
    await isBroken(verify({ status: 'incomplete', unchecked: ['merge'] }));
    await isBroken(verify({}, null));
    await isBroken(verify({ proven: false }));
    await isBroken(verify({ proven: true, maySwitch: false }, null));
    const storing = await verify({ proven: true, maySwitch: false });
    expect([storing.proven, storing.maySwitch]).toEqual([true, false]);
    const mismatch = { status: 'mismatch', maySwitch: false };
    expect((await verify({ ...mismatch, missingFiles: [missing] })).status).toBe('mismatch');
    const incomplete = { status: 'incomplete', maySwitch: false, unchecked: ['files'] };
    expect((await verify(incomplete, null)).status).toBe('incomplete');
  });

  it('pages through checksums and missing files, and never in a circle', async () => {
    const of = { stream: STREAM, table: 'tasks_tasks', after: 'ü&1' };
    const digests = answers({
      rows: [{ uid: 'u1', deleted: false, rows: A, merge: B }],
      more: true,
    });
    expect((await digests.shared.digests(EPOCH, of, 10)).rows).toHaveLength(1);
    const asked = new URL(`https://nexus.test${digests.sent[0]?.path}`);
    expect(Object.fromEntries(asked.searchParams)).toEqual({ epoch: EPOCH, ...of, limit: '10' });
    await isBroken(answers({ rows: [], more: true }).shared.digests(EPOCH, of));

    const files = answers({ count: 1, sha256: [A], more: false });
    expect((await files.shared.missingFiles(at, of)).sha256).toEqual([A]);
    const named = new URL(`https://nexus.test${files.sent[0]?.path}`);
    expect(Object.fromEntries(named.searchParams)).toEqual({
      epoch: EPOCH,
      handshakeId: HANDSHAKE,
      ...of,
    });
    await isBroken(answers({ count: 5, sha256: [], more: true }).shared.missingFiles(at, of));
  });
});

describe('files', () => {
  const link = {
    sha256: B,
    stored: false,
    url: 'https://store.test/x',
    headers: {},
    expiresAt: '',
  };
  const offered = [
    { sha256: A, size: 1 },
    { sha256: B, size: 2 },
  ];

  it('are offered and looked at on both paths', async () => {
    const files = [{ sha256: A, stored: true }, link];
    const server = answers({ files });
    expect(await server.shared.offerFiles(at, STREAM, offered)).toEqual(files);
    expect(await server.stream.offerFiles(from, offered)).toEqual(files);
    expect(server.sent.map(({ path, body }) => [path, body])).toEqual([
      [`/v1/projects/${PROJECT}/handshake/files`, { ...at, stream: STREAM, files: offered }],
      [`/v1/streams/project%3A${PROJECT}/files`, { ...from, files: offered }],
    ]);
    const seen = [
      { sha256: A, status: 'missing' },
      { sha256: B, status: 'different' },
    ];
    const looked = answers({ files: seen });
    expect(await looked.shared.filesArrived(at, STREAM, [A, B])).toEqual(seen);
    expect(await looked.stream.filesArrived(from, [A, B])).toEqual(seen);
    expect(looked.sent.map(({ path }) => path.endsWith('/files/complete'))).toEqual([true, true]);
  });

  it('must be the named ones, each once, with https links', async () => {
    const stored = { sha256: A, stored: true };
    for (const files of [
      [stored],
      [stored, stored],
      [stored, { ...link, sha256: 'c'.repeat(64) }],
      [stored, { ...link, url: 'http://store.test/x' }],
    ])
      await isBroken(answers({ files }).stream.offerFiles(from, offered));
    const arrival = answers({ files: [{ sha256: A, status: 'stored' }] });
    await isBroken(arrival.stream.filesArrived(from, [A, B]));
    const url = 'http://store.test/x';
    await isBroken(answers({ url, expiresInSeconds: 300 }).stream.fileLink(A));
  });

  it('are fetched by a link', async () => {
    const server = answers({ url: 'https://store.test/x', expiresInSeconds: 300 });
    expect((await server.stream.fileLink(A)).url).toBe('https://store.test/x');
    const path = `/v1/streams/project%3A${PROJECT}/files/${A}`;
    expect(server.sent).toEqual([{ method: 'GET', path, body: undefined }]);
  });
});

describe('push', () => {
  const txns = [
    { replicaSeq: 5, body: '{"n":5}' },
    { replicaSeq: 6, body: '{"n":6}' },
  ];
  const taken = (replicaSeq: number, outcome: object = { status: 'applied', ops: [] }) => ({
    replicaSeq,
    seq: 40 + replicaSeq,
    duplicate: false,
    outcome,
  });

  it('sends the texts as they are, and returns every kind of outcome', async () => {
    const partial = {
      status: 'partial',
      ops: [
        { result: 'applied', assigned: { id: 'T12' }, renamed: ['slug'] },
        { result: 'kept' },
        { result: 'unchanged' },
        { result: 'refused', reason: 'a reason of a later version', column: 'title' },
      ],
    };
    const waiting = { replicaSeq: 6, duplicate: true, outcome: { status: 'waiting', ops: [] } };
    const results = [taken(5, partial), waiting];
    const server = answers({ headSeq: 45, results, stopped: null });
    expect((await server.stream.push(from, txns, 4)).results).toEqual(results);
    expect(server.sent).toEqual([
      {
        method: 'POST',
        path: `/v1/streams/project%3A${PROJECT}/ops`,
        body: { v: 1, ...from, confirmed: 4, txns },
      },
    ]);
  });

  it('returns every reason to stop', async () => {
    for (const stop of [
      { status: 'gap', expected: 3 },
      { status: 'number-used' },
      { status: 'wait', serverVersion: 1 },
      { status: 'sign-again', serverTimeMs: 1790545492500 },
      { status: 'rejected', reason: 'not-canonical' },
      { status: 'rejected', reason: 'bad-signature' },
      { status: 'rejected', reason: 'forbidden-table', table: 'x' },
      { status: 'rejected', reason: 'forbidden-column', table: 'x', column: 'y' },
      { status: 'rejected', reason: 'removed-content', table: 'x', uid: 'u1', column: 'y' },
      { status: 'rejected', reason: 'a-later-reason' },
    ]) {
      const stopped = { replicaSeq: 6, ...stop };
      const server = answers({ headSeq: 45, results: [taken(5)], stopped });
      const answer = await server.stream.push(from, txns);
      expect(answer.stopped).toEqual(stopped);
      expect(answer.results).toHaveLength(1);
    }
  });

  it('may end after the last part of a group, without a reason', async () => {
    const server = answers({ headSeq: 45, results: [taken(5)], stopped: null });
    expect((await server.stream.push(from, txns)).results).toHaveLength(1);
  });

  it('refuses results that belong to other transactions', async () => {
    const push = (results: object[], stopped: object | null) =>
      answers({ headSeq: 45, results, stopped }).stream.push(from, txns);
    await isBroken(push([taken(6)], null));
    await isBroken(push([taken(5), taken(6), taken(7)], null));
    await isBroken(push([], null));
    await isBroken(push([taken(5)], { replicaSeq: 5, status: 'number-used' }));
    await isBroken(push([taken(5), taken(6)], { replicaSeq: 7, status: 'number-used' }));
  });
});

describe('pull', () => {
  const conflict = {
    conflictId: '3f2f9c1e-0b7a-4a55-9d59-1f1f4f0a0009',
    type: 'field',
    tbl: 'tasks_tasks',
    uid: 'u1',
    values: {
      columns: ['count'],
      resolution: 'present',
      incoming: { count: { $inc: 2 } },
      present: { count: 1 },
      incomingHlc: HLC,
    },
    openedSeq: 2,
    resolvedSeq: null,
  };
  const page = {
    headSeq: 9,
    more: false,
    next: 'c2',
    replica: null,
    cutoffs: [{ tbl: 'log', cutoffHlc: HLC }],
    rows: [{ ...row, seq: 3, digest: A }],
    conflicts: [conflict],
  };

  it('returns rows, conflicts and the outcomes of the store', async () => {
    const outcome = { status: 'refused', reason: 'too-large', ops: [] };
    const outcomes = [{ replicaSeq: 5, seq: 8, bodyHash: B, outcome }];
    const replica = { lastSeq: 5, outcomes, moreOutcomes: false };
    const server = answers({ ...page, replica });
    const pulled = await server.stream.pull({
      ...from,
      after: 'c1',
      limit: 100,
      outcomesAfter: -1,
      confirmed: 4,
    });
    expect(pulled).toEqual({ epoch: EPOCH, ...page, replica });
    const asked = new URL(`https://nexus.test${server.sent[0]?.path}`);
    expect(asked.pathname).toBe(`/v1/streams/project%3A${PROJECT}/changes`);
    expect(Object.fromEntries(asked.searchParams)).toEqual({
      replica: REPLICA,
      epoch: EPOCH,
      after: 'c1',
      limit: '100',
      outcomesAfter: '-1',
      confirmed: '4',
    });
  });

  it('returns removed content, and tells no list from an empty one', async () => {
    const entry = { seq: 9, tbl: 'tasks_tasks', uid: 'u1' };
    const removed = [
      { ...entry, opSeq: 4, columns: ['title'] },
      { ...entry, opSeq: null, columns: ['title'] },
      { ...entry, opSeq: 5, columns: [] },
    ];
    expect((await answers({ ...page, removed }).stream.pull()).removed).toEqual(removed);
    expect((await answers({ ...page, removed: [] }).stream.pull()).removed).toEqual([]);
    expect((await answers(page).stream.pull()).removed).toBeUndefined();
    await isBroken(answers({ ...page, removed: [{ seq: 9 }] }).stream.pull());
  });

  it('is told once that its cursor expired', async () => {
    const details = { reason: 'cursor-expired', retryable: false, seq: 8, fix: 'Take the base.' };
    const error = { code: 'E_GONE', message: 'gone', requestId: 'r', details };
    const server = standIn({ status: 410, error });
    const err = await server.stream.pull({ epoch: EPOCH, after: 'c1' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 410 });
    expect(syncRefusalOf(err)).toMatchObject({ reason: 'cursor-expired', retryable: false });
    expect(server.sent).toHaveLength(1);
  });

  it('starts without an epoch', async () => {
    const server = answers(page);
    expect((await server.stream.pull()).epoch).toBe(EPOCH);
    expect(server.sent[0]?.path).toBe(`/v1/streams/project%3A${PROJECT}/changes`);
  });

  it('refuses a page it could not apply in full', async () => {
    const pull = (change: object) =>
      answers({ ...page, ...change }).stream.pull({ epoch: EPOCH, after: 'c1' });
    await isBroken(pull({ more: true, next: 'c1' }));
    await isBroken(pull({ replica: { lastSeq: null, outcomes: [], moreOutcomes: false } }));
    const [first] = page.rows;
    await isBroken(pull({ rows: [{ ...first, digest: undefined }] }));
    await isBroken(pull({ rows: [{ ...first, data: { title: { $new: 1 } } }] }));
    await isBroken(pull({ rows: [{ ...first, merge: { status: { later: HLC } } }] }));
    await isBroken(answers(page).stream.pull(from));
  });
});

describe('the base', () => {
  const base = {
    stream: STREAM,
    format: 1,
    seq: 8,
    next: 'c1',
    sha256: A,
    bytes: 100,
    rows: 3,
    url: 'https://store.test/base',
    expiresInSeconds: 300,
  };

  it('comes with its hash and the cursor to go on from', async () => {
    const server = answers(base);
    expect(await server.stream.base(EPOCH)).toEqual({ epoch: EPOCH, ...base });
    expect(await server.stream.base()).toMatchObject({ next: 'c1' });
    const path = `/v1/streams/project%3A${PROJECT}/base`;
    expect(server.sent.map((s) => s.path)).toEqual([`${path}?epoch=${EPOCH}`, path]);
  });

  it('is refused in an unknown form, of another stream, or without https', async () => {
    for (const change of [
      { format: 2 },
      { stream: 'home:12345678' },
      { url: 'http://store.test/base' },
      { epoch: OTHER_EPOCH },
    ])
      await isBroken(answers({ ...base, ...change }).stream.base(EPOCH));
  });
});

describe('numbers', () => {
  it('lends a block, or none', async () => {
    const server = answers({ first: 100, last: 149 });
    const ask = { kind: 'tasks_tasks', highest: { tasks_tasks: 99 } };
    expect(await server.stream.numbers(from, ask)).toEqual({ first: 100, last: 149 });
    expect(server.sent[0]?.body).toEqual({ ...from, ...ask });
    expect(await answers({}).stream.numbers(from, { highest: {} })).toBeNull();
    for (const block of [{ first: 5 }, { last: 5 }, { first: 5, last: 4 }, { first: 0, last: 4 }])
      await isBroken(answers(block).stream.numbers(from, ask));
    await isBroken(server.stream.numbers(from, { highest: {} }));
  });

  it('takes a block back', async () => {
    const server = answers({});
    await server.stream.returnNumbers(from, 'tasks_tasks', 100);
    expect(server.sent[0]).toEqual({
      method: 'POST',
      path: `/v1/streams/project%3A${PROJECT}/number-blocks/return`,
      body: { ...from, kind: 'tasks_tasks', first: 100 },
    });
  });
});

describe('another life of the database', () => {
  it('is never taken for the one that was named', async () => {
    const data = { epoch: OTHER_EPOCH, state: 'old', remainingMs: 1 };
    await isBroken(standIn({ data }).shared.renew(at));
  });
});

describe('a refusal', () => {
  const refusedWith = async (details: object | undefined, status = 409) => {
    const error = { code: 'E_CONFLICT', message: 'no', requestId: 'r', details };
    const server = standIn({ status, error });
    return syncRefusalOf(await server.stream.push(from, []).catch((err: unknown) => err));
  };

  it.each(SYNC_REFUSAL_REASONS)('is read by its reason: %s', async (reason) => {
    expect(await refusedWith({ reason, retryable: false, fix: 'Do this.' })).toEqual({
      reason,
      retryable: false,
      fix: 'Do this.',
      epoch: null,
      successor: null,
      until: null,
      table: null,
      uid: null,
      column: null,
    });
  });

  it('keeps what the next step needs', async () => {
    expect(await refusedWith({ reason: 'epoch-changed', epoch: OTHER_EPOCH })).toMatchObject({
      epoch: OTHER_EPOCH,
    });
    expect(await refusedWith({ reason: 'replica-retired', successor: REPLICA })).toMatchObject({
      successor: REPLICA,
    });
    const until = '2026-12-30T00:00:00.000Z';
    expect(await refusedWith({ reason: 'numbers-waiting', retryable: true, until })).toMatchObject({
      retryable: true,
      until,
    });
    const about = { table: 'tasks_tasks', uid: 'u1', column: 'title' };
    expect(await refusedWith({ reason: 'secret', ...about }, 400)).toMatchObject(about);
  });

  it('may name itself in `refusal`, with a fix of two parts', async () => {
    const fix = { text: 'Link it.', command: 'cleo project link' };
    expect(await refusedWith({ refusal: 'replica-not-attached', fix }, 403)).toMatchObject({
      reason: 'replica-not-attached',
      fix: 'Link it.',
    });
  });

  it('with a reason of a later version is unknown, and other errors are none', async () => {
    expect((await refusedWith({ reason: 'brand-new' }))?.reason).toBe('unknown');
    expect(await refusedWith(undefined)).toBeNull();
    expect(syncRefusalOf(new Error('x'))).toBeNull();
    const own = new NexusError('E_PROTOCOL', 'x', 0, null, { reason: 'bad-signature' });
    expect(syncRefusalOf(own)).toBeNull();
  });
});
