/**
 * Relay-direct cleo-rpc mailbox + Nexus host grant source tests (Phase 1.7b).
 *
 * A fake agentmbx/relay client and fetch: nothing here touches a relay, Nexus,
 * ~/.agentmbx or a mbx.db.
 */

import { generateKeyPairSync } from 'node:crypto';
import { createTestDb } from '@cleocode/core/store/__tests__/test-db-helper.js';
import { createCleoRpcGrantStore } from '@cleocode/core/store/rpc-grant-usage.js';
import { describe, expect, it, vi } from 'vitest';
import type { GatewayHandler } from '../../gateway-handler.js';
import { createCleoRpcHandler } from '../cleo-rpc.js';
import { CleoRpcMailboxPausedError, startCleoRpcHostListener } from '../cleo-rpc-listener.js';
import {
  type AgentMbxRelayModule,
  createNexusHostGrantSource,
  createRelayDirectRpcMailbox,
  NexusHostGrantError,
  type RelayDirectClient,
  type RelayDirectOpenedItem,
  type RelayDirectPulledItem,
} from '../cleo-rpc-relay-direct.js';
import { createNexusCleoRpcVerifiers } from '../nexus-jwks.js';

const NEXUS_PUB = 'TkVYVVMtUFVCLUtFWS0zMi1CWVRFUy0wMDAwMDAwMDA=';
const NEXUS_FP = '1a2b-3c4d-5e6f-7a8b';

function publishedSigningKey(kid: string) {
  const jwk = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
  if (!jwk.x) throw new Error('Ed25519 JWK has no public key');
  return {
    pub: Buffer.from(jwk.x, 'base64url').toString('base64'),
    row: {
      kid,
      kty: 'OKP',
      crv: 'Ed25519',
      x: jwk.x,
      status: 'active',
      org_id: 'org-a',
      org_slug: 'acme',
    },
  };
}

interface FakeItem {
  seq: number;
  id: string;
  ok?: boolean;
  sigKey?: string;
  from?: string;
  body?: string;
  /** Relay-authenticated sender key (default NEXUS_PUB). */
  pub?: string;
  /** Require this key in the current host pins, like agentmbx openPulledItem. */
  requiredPub?: string;
}

function fakeRelay(
  items: FakeItem[],
  opts: {
    epoch?: string;
    sendStatus?: string;
    /** Delay (ms) before ackThrough resolves, by through value. */
    ackDelay?: (through: number) => number;
    ackFails?: boolean;
  } = {},
) {
  const calls = {
    creates: [] as { grant?: string }[],
    pulls: [] as { after?: number; epoch?: string }[],
    acks: [] as { epoch: string; through: number }[],
    sends: [] as {
      input: Record<string, unknown>;
      targets: { host_pubkey: string; host?: string }[];
    }[],
    encAds: 0,
    openSenderKeys: [] as { senderKeys?: (host: string) => readonly string[] | undefined }[],
  };
  let epoch = opts.epoch ?? 'e1';
  const client: RelayDirectClient = {
    async pull(o) {
      calls.pulls.push(o);
      const after = o.after ?? 0;
      const page = items
        .filter((i) => i.seq > after)
        .map(
          (i): RelayDirectPulledItem => ({
            seq: i.seq,
            kind: 'envelope',
            item_id: i.id,
            sender_pubkey: i.pub ?? NEXUS_PUB,
            wire_b64: 'e30=',
          }),
        );
      return {
        epoch,
        head_seq: items.length,
        items: page,
        last_seq: page.at(-1)?.seq ?? after,
        more: false,
      };
    },
    async openItem(item, options): Promise<RelayDirectOpenedItem> {
      calls.openSenderKeys.push(options ?? {});
      const f = items.find((i) => i.id === item.item_id) as FakeItem;
      if (f.ok === false)
        return { ok: false, seq: f.seq, item_id: f.id, kind: 'envelope', reason: 'bad signature' };
      const from = f.from ?? 'cleo-rpc@nexus-acme';
      if (
        f.requiredPub !== undefined &&
        !options?.senderKeys?.(from.slice(from.lastIndexOf('@') + 1))?.includes(f.requiredPub)
      )
        return {
          ok: false,
          seq: f.seq,
          item_id: f.id,
          kind: 'envelope',
          reason: 'sender key is not pinned for nexus-acme',
        };
      return {
        ok: true,
        seq: f.seq,
        item_id: f.id,
        kind: 'envelope',
        sender_pubkey: f.pub ?? NEXUS_PUB,
        sender_fp: NEXUS_FP,
        sender_host: from.slice(from.lastIndexOf('@') + 1),
        sender_agent: from.slice(0, from.lastIndexOf('@')),
        envelope: {
          id: f.id,
          from,
          to: ['cleo-rpc@mini'],
          subject: 'cleo-rpc',
          body: f.body ?? '{"v":1}',
          kind: 'request',
          thread: 't-' + f.id,
          sig: {
            key: f.sigKey ?? NEXUS_FP,
            host: from.slice(from.lastIndexOf('@') + 1),
            alg: 'ed25519',
            value: 'x',
          },
        },
      };
    },
    async ackThrough(o) {
      const delay = opts.ackDelay?.(o.through) ?? 0;
      if (delay) await new Promise((r) => setTimeout(r, delay));
      if (opts.ackFails) throw Object.assign(new Error('ack refused'), { code: 'E_RELAY_ACK' });
      calls.acks.push(o);
      return { acked_through: o.through };
    },
    async sendEnvelope(input, targets) {
      calls.sends.push({ input: input as unknown as Record<string, unknown>, targets });
      const status = opts.sendStatus ?? 'accepted';
      return {
        item_id: 'R' + calls.sends.length,
        targets: targets.map((t) => ({
          host_pubkey: t.host_pubkey,
          status,
          seq: 1,
          accept_verified: true,
        })),
      };
    },
    async publishEncKey() {
      calls.encAds += 1;
      return {};
    },
  };
  const relay: AgentMbxRelayModule = {
    createStatelessRelayClient(o) {
      calls.creates.push({ grant: o.grant });
      return client;
    },
    hostSigner: () => ({ publicKey: 'pub', sign: () => 'sig' }),
  };
  return { relay, calls, setEpoch: (e: string) => (epoch = e) };
}

function mailbox(
  relay: AgentMbxRelayModule,
  grant = { grant: 'g1' },
  extra: {
    onAckError?: (err: unknown) => void;
    senderKeys?: ((host: string) => readonly string[] | undefined) | null;
    refreshSenderKeys?: () => Promise<void>;
  } = {},
) {
  return createRelayDirectRpcMailbox({
    ...extra,
    relay,
    relayUrl: 'https://relay.example.dev',
    project: 'cleo',
    host: 'mini',
    as: 'cleo-rpc',
    hostKey: { privateKey: 'k' },
    encKey: { privateKey: 'e' },
    senderKeys:
      extra.senderKeys === null ? undefined : (extra.senderKeys ?? (() => ['pinned-test-key'])),
    grant: async () => grant,
  });
}

describe('createRelayDirectRpcMailbox', () => {
  it('lists opened requests newest first and never acks in list', async () => {
    const { relay, calls } = fakeRelay([
      { seq: 1, id: 'A' },
      { seq: 2, id: 'B' },
    ]);
    const mb = mailbox(relay);
    const got = await mb.list({ limit: 10 });
    expect(got.map((h) => h.id)).toEqual(['B', 'A']);
    expect(got[1]).toEqual({
      id: 'A',
      from: 'cleo-rpc@nexus-acme',
      subject: 'cleo-rpc',
      kind: 'request',
    });
    expect(calls.acks).toEqual([]);
    expect(calls.creates[0]?.grant).toBe('g1');
    expect(calls.encAds).toBe(1);
    // A second poll pulls after the cursor and returns the still-held mail once.
    expect((await mb.list({ limit: 10 })).map((h) => h.id)).toEqual(['B', 'A']);
    expect(calls.pulls.at(-1)?.after).toBe(2);
  });

  it('passes host pins to openItem and withholds the address without pins', async () => {
    const { relay, calls } = fakeRelay([{ seq: 1, id: 'A' }]);
    const mb = mailbox(relay);
    await mb.list({ limit: 1 });
    expect(calls.openSenderKeys[0]?.senderKeys?.('nexus-acme')).toEqual(['pinned-test-key']);
    expect((await mb.open('A')).senderAddress).toBe('cleo-rpc@nexus-acme');

    const unpinned = mailbox(relay, undefined, { senderKeys: null });
    await unpinned.list({ limit: 1 });
    expect((await unpinned.open('A')).senderAddress).toBeNull();
  });

  it('refreshes rotated sender keys before every pull', async () => {
    const { relay, calls } = fakeRelay([{ seq: 1, id: 'A' }]);
    let keys = ['initial-key'];
    let refreshes = 0;
    const mb = mailbox(relay, undefined, {
      senderKeys: () => keys,
      refreshSenderKeys: async () => {
        refreshes += 1;
        keys = [refreshes === 1 ? 'rotated-key' : 'next-key'];
      },
    });
    await mb.list({ limit: 1 });
    expect(calls.openSenderKeys[0]?.senderKeys?.('nexus-acme')).toEqual(['rotated-key']);
    await mb.list({ limit: 1 });
    expect(calls.openSenderKeys.at(-1)?.senderKeys?.('nexus-acme')).toEqual(['next-key']);
    expect(refreshes).toBe(calls.pulls.length);
  });

  it('uses the real JWKS refresher on a pin miss and never acks an unknown key', async () => {
    const before = publishedSigningKey('before');
    const rotated = publishedSigningKey('rotated');
    let current = before;
    const fetches: string[] = [];
    const nexus = createNexusCleoRpcVerifiers({
      nexusApiUrl: 'https://api.example.dev',
      fetch: async (url) => {
        fetches.push(url);
        return { ok: true, status: 200, text: async () => JSON.stringify({ keys: [current.row] }) };
      },
    });
    const scope = { orgId: 'org-a', host: 'nexus-acme' } as const;
    let pins = await nexus.getSenderPublicKeys(scope);
    const { relay, calls } = fakeRelay([
      { seq: 1, id: 'A', pub: rotated.pub, requiredPub: rotated.pub },
    ]);
    const mb = mailbox(relay, undefined, {
      senderKeys: () => pins,
      refreshSenderKeys: async (force) => {
        pins = await nexus.getSenderPublicKeys(scope, force);
      },
    });
    current = rotated;
    expect((await mb.list({ limit: 1 })).map((h) => h.id)).toEqual(['A']);
    expect(fetches).toHaveLength(2);
    expect(calls.acks).toEqual([]);
    await mb.ack('A');
    expect(calls.acks).toEqual([{ epoch: 'e1', through: 1 }]);

    current = before;
    pins = await nexus.getSenderPublicKeys(scope, true);
    const unknown = fakeRelay([
      { seq: 1, id: 'UNKNOWN', pub: rotated.pub, requiredPub: rotated.pub },
    ]);
    const held = mailbox(unknown.relay, undefined, {
      senderKeys: () => pins,
      refreshSenderKeys: async (force) => {
        pins = await nexus.getSenderPublicKeys(scope, force);
      },
    });
    expect(await held.list({ limit: 1 })).toEqual([]);
    expect(unknown.calls.acks).toEqual([]);
    expect(held.stats()).toMatchObject({ cursor: 1, ackedThrough: 0, quarantined: 0 });
    expect(await held.list({ limit: 1 })).toEqual([]);
    expect(unknown.calls.acks).toEqual([]);
    expect(unknown.calls.openSenderKeys.length).toBeGreaterThanOrEqual(4);
  });

  it('shares one forced pin refresh per sender across items and polls', async () => {
    const remote = publishedSigningKey('pin-storm');
    const { relay, calls } = fakeRelay(
      Array.from({ length: 5 }, (_, index) => ({
        seq: index + 1,
        id: `P${index + 1}`,
        pub: remote.pub,
        requiredPub: remote.pub,
      })),
    );
    let forced = 0;
    const mb = mailbox(relay, undefined, {
      senderKeys: () => [],
      refreshSenderKeys: async (force) => {
        if (force) forced += 1;
      },
      pinRefreshIntervalMs: 60_000,
    });
    for (let poll = 0; poll < 3; poll += 1) {
      expect(await mb.list({ limit: 10 })).toEqual([]);
    }
    expect(forced).toBe(1);
    expect(calls.pulls).toHaveLength(3);
    expect(calls.acks).toEqual([]);
  });

  it('reports the sender key only when sig.key is the relay-authenticated key', async () => {
    const { relay } = fakeRelay([
      { seq: 1, id: 'A' },
      { seq: 2, id: 'B', sigKey: 'ffff-ffff-ffff-ffff' },
    ]);
    const mb = mailbox(relay);
    await mb.list({ limit: 10 });
    expect((await mb.open('A')).senderKeyId).toBe(NEXUS_FP);
    expect((await mb.open('B')).senderKeyId).toBeNull();
    expect((await mb.open('A')).body).toBe('{"v":1}');
    expect((await mb.open('A')).thread).toBe('t-A');
    await expect(mb.open('nope')).rejects.toThrow(/not held/);
  });

  it('acks the relay through the highest contiguous done seq only', async () => {
    const { relay, calls } = fakeRelay([
      { seq: 1, id: 'A' },
      { seq: 2, id: 'B' },
      { seq: 3, id: 'C' },
    ]);
    const mb = mailbox(relay);
    await mb.list({ limit: 10 });
    await mb.ack('B');
    expect(calls.acks).toEqual([]);
    await mb.ack('A');
    expect(calls.acks).toEqual([{ epoch: 'e1', through: 2 }]);
    await mb.ack('C');
    expect(calls.acks.at(-1)).toEqual({ epoch: 'e1', through: 3 });
    await mb.ack('C'); // already acked: no-op
    expect(calls.acks).toHaveLength(2);
    expect(mb.stats()).toMatchObject({ ackedThrough: 3, held: 0 });
  });

  it('quarantines unopenable items and acks past them', async () => {
    const { relay, calls } = fakeRelay([
      { seq: 1, id: 'A', ok: false },
      { seq: 2, id: 'B' },
    ]);
    const mb = mailbox(relay);
    expect((await mb.list({ limit: 10 })).map((h) => h.id)).toEqual(['B']);
    expect(calls.acks).toEqual([{ epoch: 'e1', through: 1 }]);
    expect(mb.stats().quarantined).toBe(1);
  });

  it('replies sealed to the requesting Nexus host key, once per idempotency key', async () => {
    const { relay, calls } = fakeRelay([{ seq: 1, id: 'A' }]);
    const mb = mailbox(relay);
    await mb.list({ limit: 10 });
    const input = {
      to: 'cleo-rpc@nexus-acme',
      inReplyTo: 'A',
      thread: 't-A',
      subject: 'cleo-rpc reply',
      body: '{"status":"ok"}',
      idempotencyKey: 'k1',
    };
    expect(await mb.reply(input)).toEqual({ id: 'R1' });
    expect(await mb.reply(input)).toEqual({ id: 'R1' });
    expect(calls.sends).toHaveLength(1);
    expect(calls.sends[0]?.targets).toEqual([{ host_pubkey: NEXUS_PUB, host: 'nexus-acme' }]);
    expect(calls.sends[0]?.input).toMatchObject({
      from: 'cleo-rpc@mini',
      to: ['cleo-rpc@nexus-acme'],
      kind: 'reply',
      in_reply_to: 'A',
      thread_id: 't-A',
      project: 'cleo',
    });
  });

  it('refuses a reply to a host it never heard from, and a relay rejection', async () => {
    const { relay } = fakeRelay([{ seq: 1, id: 'A' }], {
      sendStatus: 'rejected:target not enrolled',
    });
    const mb = mailbox(relay);
    await mb.list({ limit: 10 });
    const base = { inReplyTo: 'A', subject: 's', body: 'b', idempotencyKey: 'k' };
    await expect(mb.reply({ ...base, to: 'cleo-rpc@nexus-other' })).rejects.toMatchObject({
      code: 'E_REPLY_TARGET_UNKNOWN',
    });
    await expect(mb.reply({ ...base, to: 'cleo-rpc@nexus-acme' })).rejects.toMatchObject({
      code: 'E_RELAY_REJECTED',
    });
  });

  it('starts over when the relay epoch changes', async () => {
    const r = fakeRelay([{ seq: 1, id: 'A' }]);
    const mb = mailbox(r.relay);
    await mb.list({ limit: 10 });
    r.setEpoch('e2');
    expect(await mb.list({ limit: 10 })).toEqual([]);
    expect(mb.stats()).toMatchObject({ epoch: 'e2', cursor: 0, held: 0 });
    expect((await mb.list({ limit: 10 })).map((h) => h.id)).toEqual(['A']);
  });

  it('never seals a reply to a key learned from a host name the sender claimed (no hostKeys fallback)', async () => {
    const ATTACKER_PUB = '`VRU`UNLRVItUFVCLUtFWS0zMi1CWVRFUy0wMDAw';
    const r = fakeRelay([
      // The attacker claims to be nexus-acme; the relay authenticated the attacker's own key.
      { seq: 1, id: 'EVIL', from: 'cleo-rpc@nexus-acme', pub: ATTACKER_PUB },
    ]);
    const mb = mailbox(r.relay);
    await mb.list({ limit: 10 });
    // Epoch reset clears held: the request is no longer there to name its sender.
    r.setEpoch('e2');
    await mb.list({ limit: 10 });
    expect(mb.stats()).toMatchObject({ epoch: 'e2', held: 0 });
    await expect(
      mb.reply({
        to: 'cleo-rpc@nexus-acme',
        inReplyTo: 'EVIL',
        subject: 's',
        body: 'b',
        idempotencyKey: 'k-evil',
      }),
    ).rejects.toMatchObject({ code: 'E_REPLY_TARGET_UNKNOWN' });
    // A reply naming a request id that was never held is refused too.
    await expect(
      mb.reply({
        to: 'cleo-rpc@nexus-acme',
        inReplyTo: 'NEVER',
        subject: 's',
        body: 'b',
        idempotencyKey: 'k-never',
      }),
    ).rejects.toMatchObject({ code: 'E_REPLY_TARGET_UNKNOWN' });
    expect(r.calls.sends).toEqual([]);
  });

  it('does not let a slow earlier ack lower ackedThrough', async () => {
    const { relay, calls } = fakeRelay(
      [
        { seq: 1, id: 'A' },
        { seq: 2, id: 'B' },
      ],
      { ackDelay: (through) => (through === 1 ? 40 : 0) },
    );
    const mb = mailbox(relay);
    await mb.list({ limit: 10 });
    const first = mb.ack('A'); // flush through 1, slow
    await new Promise((r) => setTimeout(r, 5));
    const second = mb.ack('B'); // flush through 2, fast
    await Promise.all([first, second]);
    expect(calls.acks.map((a) => a.through).sort()).toEqual([1, 2]);
    expect(mb.stats().ackedThrough).toBe(2);
  });

  it('reports a failed ack of quarantined mail from list() instead of swallowing it', async () => {
    const { relay } = fakeRelay([{ seq: 1, id: 'A', ok: false }], { ackFails: true });
    const errors: unknown[] = [];
    const mb = mailbox(relay, { grant: 'g1' }, { onAckError: (e) => errors.push(e) });
    expect(await mb.list({ limit: 10 })).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: 'E_RELAY_ACK' });
    expect(mb.stats().ackedThrough).toBe(0);
  });

  it('recreates the relay client when the grant rotates', async () => {
    const r = fakeRelay([]);
    let g = { grant: 'g1' };
    const mb = createRelayDirectRpcMailbox({
      relay: r.relay,
      relayUrl: 'https://relay.example.dev',
      project: 'cleo',
      host: 'mini',
      as: 'cleo-rpc',
      hostKey: { privateKey: 'k' },
      encKey: { privateKey: 'e' },
      grant: async () => g,
    });
    await mb.list({ limit: 1 });
    await mb.list({ limit: 1 });
    g = { grant: 'g2' };
    await mb.list({ limit: 1 });
    expect(r.calls.creates.map((c) => c.grant)).toEqual(['g1', 'g2']);
  });
});

describe('a relay that limits its callers (T16805)', () => {
  const START = Date.parse('2027-01-02T04:00:00.000Z');
  const MINUTE = 60_000;

  /** A relay over HTTP with a budget for each minute, as relay-cf has one for each address. */
  function limitedRelay(limit: number) {
    let clock = START;
    let used: number[] = [];
    let active = 0;
    const seen = { calls: [] as string[], refused: 0, atOnce: 0, sent: [] as string[] };
    interface Inbox {
      items: { seq: number; id: string; ts: string; rpc: object }[];
      acked: number;
    }
    // One inbox for each host; the budget is one for all of them.
    const inboxes = new Map<string, Inbox>();
    const inboxOf = (host: string): Inbox => {
      const box = inboxes.get(host) ?? { items: [], acked: 0 };
      inboxes.set(host, box);
      return box;
    };
    const answer = (status: number, body: object, headers = {}) =>
      new Response(JSON.stringify(body), { status, headers });
    const http = async (url: string, init: RequestInit): Promise<Response> => {
      active += 1;
      seen.atOnce = Math.max(seen.atOnce, active);
      await new Promise((r) => setImmediate(r));
      active -= 1;
      const at = new URL(url);
      const box = inboxOf(new Headers(init.headers).get('x-mbx-host') ?? '');
      const what = `${init.method} ${at.pathname.split('/').pop()}`;
      seen.calls.push(what);
      used = used.filter((t) => clock - t < MINUTE);
      if (used.length >= limit) {
        seen.refused += 1;
        return answer(429, { error: 'rate limited' }, { 'retry-after': '60' });
      }
      used.push(clock);
      if (what === 'GET items') {
        const after = Number(at.searchParams.get('after'));
        const waiting = box.items.filter((i) => i.seq > Math.max(after, box.acked));
        const page = waiting.slice(0, Number(at.searchParams.get('limit')));
        return answer(200, { items: page, more: page.length < waiting.length });
      }
      if (what === 'GET enc-key') return answer(200, { enc_pub: 'key' });
      const body = JSON.parse(String(init.body));
      if (what === 'POST ack') box.acked = body.through;
      else seen.sent.push(body.in_reply_to);
      return answer(200, {});
    };
    class FixtureRelayError extends Error {
      constructor(
        readonly status: number,
        _body: unknown,
        what: string,
      ) {
        super('relay ' + what + ' answered ' + status);
      }
    }
    const relay: AgentMbxRelayModule = {
      RelayError: FixtureRelayError,
      hostSigner: () => ({ publicKey: 'pub', sign: () => 'sig' }),
      // As agentmbx/relay: one HTTP call each, and two for a reply.
      createStatelessRelayClient({ fetch: http, host }) {
        const { items } = inboxOf(host);
        if (!http) throw new Error('the client got no fetch');
        const call = async (method: string, path: string, what: string, body?: object) => {
          const res = await http('https://relay.example.dev/p/cleo/v2/relay/' + path, {
            method,
            headers: { 'x-mbx-host': host },
            ...(body && { body: JSON.stringify(body) }),
          });
          if (res.status !== 200) throw new FixtureRelayError(res.status, null, what);
          return res.json();
        };
        return {
          async pull(q) {
            const got = await call('GET', `items?after=${q.after}&limit=${q.limit}`, 'pull');
            return {
              epoch: 'e1',
              head_seq: items.length,
              last_seq: 0,
              more: got.more,
              items: got.items.map((i: { seq: number; id: string }) => ({
                seq: i.seq,
                kind: 'envelope',
                item_id: i.id,
                sender_pubkey: NEXUS_PUB,
                wire_b64: '',
              })),
            };
          },
          async openItem(item): Promise<RelayDirectOpenedItem> {
            const found = items.find((i) => i.id === item.item_id);
            if (!found) throw new Error('unknown item');
            return {
              ok: true,
              seq: found.seq,
              item_id: found.id,
              kind: 'envelope',
              sender_pubkey: NEXUS_PUB,
              sender_fp: NEXUS_FP,
              sender_host: 'nexus-acme',
              sender_agent: 'cleo-rpc',
              envelope: {
                id: found.id,
                ts: found.ts,
                from: 'cleo-rpc@nexus-acme',
                to: ['cleo-rpc@mini'],
                subject: 'cleo-rpc/v1 tasks.show',
                body: JSON.stringify(found.rpc),
                kind: 'request',
                sig: { key: NEXUS_FP },
              },
            };
          },
          ackThrough: (a) => call('POST', 'ack', 'ack', a),
          async sendEnvelope(input, targets) {
            await call('GET', 'enc-key?pubkey=' + targets[0]?.host_pubkey, 'enc-key');
            await call('POST', 'items', 'push', input);
            return {
              item_id: 'R-' + input.in_reply_to,
              targets: targets.map((t) => ({
                host_pubkey: t.host_pubkey,
                status: 'accepted',
                seq: 1,
                accept_verified: true,
              })),
            };
          },
        };
      },
    };
    return {
      seen,
      relay,
      http,
      now: () => clock,
      pass: (ms: number) => {
        clock += ms;
      },
      add: (id: string, minutesAgo: number, host = 'mini', rpc: object = {}) => {
        const { items } = inboxOf(host);
        items.push({
          seq: items.length + 1,
          id,
          ts: new Date(clock - minutesAgo * MINUTE).toISOString(),
          rpc: { rpc_id: id, gateway: 'query', ...rpc },
        });
      },
    };
  }

  const mailboxOf = (r: ReturnType<typeof limitedRelay>, over = {}) =>
    createRelayDirectRpcMailbox({
      relay: r.relay,
      fetch: r.http,
      relayUrl: 'https://relay.example.dev',
      project: 'cleo',
      host: 'mini',
      as: 'cleo-rpc',
      hostKey: { privateKey: 'k' },
      encKey: { privateKey: 'e' },
      senderKeys: () => ['pinned-test-key'],
      grant: async () => ({ grant: 'g1' }),
      monotonicNow: r.now,
      random: () => 0,
      ...over,
    });

  const listen = async (r: ReturnType<typeof limitedRelay>, maxPolls: number) => {
    const ran: string[] = [];
    const sleeps: number[] = [];
    const stats = await startCleoRpcHostListener({
      mailbox: mailboxOf(r),
      handler: {
        handle: async (req) => {
          const { rpc_id } = req as { rpc_id: string };
          ran.push(rpc_id);
          return { version: 'cleo-rpc/v1', status: 'ok', rpc_id, tool: 't', lafs: {} } as never;
        },
      },
      maxPolls,
      now: r.now,
      sleep: async (ms) => {
        sleeps.push(ms);
        r.pass(ms);
      },
    }).done;
    return { ran, sleeps, stats };
  };

  it('answers a new request first after days of backlog, with four calls for all old ones', async () => {
    const r = limitedRelay(150);
    for (let i = 0; i < 329; i++) r.add('old' + i, 5 * 24 * 60);
    r.add('new', 0);
    const { ran, stats } = await listen(r, 1);
    expect(ran).toEqual(['new']);
    expect(r.seen.sent).toEqual(['new']);
    expect(stats).toMatchObject({ replied: 1, expired: 329 });
    // Four pages, the old ones acked together, the key, the reply and its ack.
    expect(r.seen.calls).toEqual([
      ...Array(4).fill('GET items'),
      'POST ack',
      'GET enc-key',
      'POST items',
      'POST ack',
    ]);
    expect(r.seen.refused).toBe(0);
  });

  it('makes one refused call in each pause, runs every tool once and answers everything', async () => {
    const r = limitedRelay(12);
    for (let i = 0; i < 15; i++) r.add('q' + i, 0);
    const { ran, sleeps, stats } = await listen(r, 4);
    expect([...ran].sort()).toEqual([...new Set(ran)].sort());
    expect(ran).toHaveLength(15);
    expect([...r.seen.sent].sort()).toEqual([...ran].sort());
    expect(stats).toMatchObject({ replied: 15, expired: 0 });
    const pauses = sleeps.filter((ms) => ms > 50_000).length;
    expect(pauses).toBeGreaterThan(0);
    expect(r.seen.refused).toBe(pauses);
    // One call after another, and the key of the receiver once.
    expect(r.seen.atOnce).toBe(1);
    expect(r.seen.calls.filter((c) => c === 'GET enc-key')).toHaveLength(1);
  });

  it('refuses every kind of call without asking the relay until the pause is over', async () => {
    const r = limitedRelay(1);
    r.add('A', 0);
    const mb = mailboxOf(r);
    const [a] = await mb.list({ limit: 1 });
    const reply = () =>
      mb.reply({
        to: 'cleo-rpc@nexus-acme',
        inReplyTo: a?.id ?? '',
        subject: 's',
        body: 'b',
        idempotencyKey: 'k',
      });
    await expect(reply()).rejects.toMatchObject({ retryAfterMs: 60_000 });
    const asked = r.seen.calls.length;
    r.pass(20_000);
    for (const call of [reply, () => mb.list({ limit: 1 }), () => mb.ack('A')])
      await expect(call()).rejects.toMatchObject({
        name: 'CleoRpcMailboxPausedError',
        retryAfterMs: 40_000,
      });
    expect(r.seen.calls).toHaveLength(asked);
    r.pass(40_000);
    // The ack that was refused goes out with the next poll.
    await mb.list({ limit: 1 }).catch(() => undefined);
    expect(r.seen.calls.length).toBeGreaterThan(asked);
  });

  it('asks for the key again after ten minutes, and after a reply that failed for another reason', async () => {
    const r = limitedRelay(1000);
    for (const id of ['A', 'B', 'C', 'D']) r.add(id, 0);
    let broken = false;
    const mb = mailboxOf(r, {
      fetch: async (url: string, init: RequestInit) =>
        broken && init.method === 'POST' ? new Response('{}', { status: 500 }) : r.http(url, init),
    });
    await mb.list({ limit: 10 });
    const reply = (id: string) =>
      mb.reply({
        to: 'cleo-rpc@nexus-acme',
        inReplyTo: id,
        subject: 's',
        body: 'b',
        idempotencyKey: id,
      });
    const keys = () => r.seen.calls.filter((c) => c === 'GET enc-key').length;
    await reply('A');
    await reply('B');
    expect(keys()).toBe(1);
    r.pass(11 * MINUTE);
    await reply('C');
    expect(keys()).toBe(2);
    broken = true;
    await expect(reply('D')).rejects.toMatchObject({ status: 500 });
    broken = false;
    await reply('D');
    expect(keys()).toBe(3);
  });

  it('doubles the pause while it is refused again, with a part by chance', async () => {
    const r = limitedRelay(1000);
    let status = 429;
    const mb = mailboxOf(r, {
      random: () => 1,
      fetch: async (url: string, init: RequestInit) =>
        status === 429
          ? new Response('{}', { status, headers: { 'retry-after': '8' } })
          : r.http(url, init),
    });
    const pause = async () => {
      const err = await mb.list({ limit: 1 }).catch((e: unknown) => e);
      if (!(err instanceof CleoRpcMailboxPausedError)) throw new Error('no pause');
      r.pass(err.retryAfterMs);
      return err.retryAfterMs;
    };
    const waits: number[] = [];
    for (let i = 0; i < 5; i++) waits.push(await pause());
    expect(waits).toEqual([10_000, 20_000, 40_000, 80_000, 80_000]);
    status = 200;
    await mb.list({ limit: 1 });
    status = 429;
    expect(await pause()).toBe(10_000);
  });

  it('serves three listeners behind one limit, and runs no write twice over a restart', async () => {
    const env = await createTestDb();
    try {
      const LIMIT = 30;
      const r = limitedRelay(LIMIT);
      const hosts = ['mini', 'air', 'studio'];
      const rpc = (id: string, gateway: 'query' | 'mutate') => ({
        gateway,
        domain: 'tasks',
        operation: gateway === 'query' ? 'show' : 'add',
        params: gateway === 'query' ? { taskId: 'T1' } : { title: id },
        ...(gateway === 'mutate' && { idempotency_key: 'key-' + id }),
        caller: {
          org_id: 'org-a',
          project_id: 'proj-1',
          agent_label: 'bot',
          scopes: ['cleo:read', 'cleo:write'],
          owner_certified: true,
        },
      });
      const all: string[] = [];
      for (const host of hosts) {
        for (let i = 0; i < 12; i++) {
          const id = `${host}-q${i}`;
          r.add(id, 0, host, rpc(id, 'query'));
          all.push(id);
        }
        r.add(`${host}-write`, 0, host, rpc(`${host}-write`, 'mutate'));
        all.push(`${host}-write`);
      }

      const writes: string[] = [];
      const gateway: GatewayHandler = {
        async handle(req) {
          if (req.gateway === 'mutate') writes.push(String(req.params?.title));
          return {
            meta: {
              gateway: req.gateway,
              domain: req.domain,
              operation: req.operation,
              timestamp: new Date(START).toISOString(),
              duration_ms: 1,
              source: req.source,
              requestId: req.requestId,
            },
            success: true,
            data: {},
          };
        },
      };
      const sleepers: { at: number; wake: () => void }[] = [];
      let running = 0;
      const stop = new AbortController();
      let lost = 0;
      const start = (host: string, grantDir: string, signal?: AbortSignal) => {
        running += 1;
        return startCleoRpcHostListener({
          mailbox: mailboxOf(r, {
            host,
            random: () => hosts.indexOf(host) / 3,
            fetch: async (url: string, init: RequestInit) => {
              // The answer of the first write gets lost, and its host stops right then.
              if (lost === 0 && String(init.body).includes('"in_reply_to":"mini-write"')) {
                lost += 1;
                stop.abort();
                return new Response('{}', { status: 500 });
              }
              return r.http(url, init);
            },
          }),
          // A new handler for each start: only what is on disk survives.
          handler: createCleoRpcHandler(gateway, {
            expectedOrgId: 'org-a',
            expectedProjectId: 'proj-1',
            allowedSenderKeyIds: [NEXUS_FP],
            grantStore: createCleoRpcGrantStore(grantDir),
          }),
          maxPolls: 200,
          now: r.now,
          sleep: (ms) =>
            new Promise<void>((wake) => {
              sleepers.push({ at: r.now() + ms, wake });
            }),
          ...(signal && { signal }),
        }).done.finally(() => {
          running -= 1;
        });
      };
      for (const host of hosts) start(host, env.tempDir, host === 'mini' ? stop.signal : undefined);
      let restarted = false;
      const late = () => r.now() > START + 30 * MINUTE;
      while (!late() && all.some((id) => !r.seen.sent.includes(id))) {
        await new Promise((next) => setTimeout(next, 1));
        if (stop.signal.aborted && !restarted && running < hosts.length) {
          restarted = true;
          start('mini', env.tempDir);
        }
        // Time passes only while every listener sleeps.
        if (sleepers.length < running) continue;
        sleepers.sort((a, b) => a.at - b.at);
        const first = sleepers.shift();
        r.pass(Math.max(0, (first?.at ?? 0) - r.now()));
        first?.wake();
      }
      expect(restarted).toBe(true);
      // Everything was answered. Only the host that stopped before its acks answered anything twice.
      expect([...new Set(r.seen.sent)].sort()).toEqual([...all].sort());
      const again = r.seen.sent.filter((id, i) => r.seen.sent.indexOf(id) !== i);
      expect(again.filter((id) => !id.startsWith('mini-'))).toEqual([]);
      // Every write ran once, the one of the stopped host too.
      expect([...writes].sort()).toEqual(hosts.map((host) => `${host}-write`).sort());
      // They met the limit, and few calls were wasted on it: at most one of each listener a minute.
      const minutes = Math.ceil((r.now() - START) / MINUTE);
      expect(r.seen.refused).toBeGreaterThan(0);
      expect(r.seen.refused).toBeLessThanOrEqual((minutes + 1) * (hosts.length + 1));
      expect(r.now() - START).toBeLessThan(10 * MINUTE);
    } finally {
      await env.cleanup();
    }
  });

  it('waits as long as the relay says, also for days', async () => {
    const r = limitedRelay(1000);
    const headers = { 'retry-after': String(3 * 86_400) };
    const mb = mailboxOf(r, { fetch: async () => new Response('{}', { status: 429, headers }) });
    const retryAfterMs = 3 * 86_400_000;
    await expect(mb.list({ limit: 1 })).rejects.toMatchObject({ retryAfterMs });
    r.pass(retryAfterMs);
    await expect(mb.list({ limit: 1 })).rejects.toMatchObject({ retryAfterMs });
  });

  it('waits a minute when a 429 names no time', async () => {
    const r = limitedRelay(1000);
    const mb = mailboxOf(r, { fetch: async () => new Response('{}', { status: 429 }) });
    await expect(mb.list({ limit: 1 })).rejects.toMatchObject({ retryAfterMs: 60_000 });
  });
});

describe('createNexusHostGrantSource', () => {
  const ENR = '01a27157-f5b0-7b68-a735-a8791561f9bf';
  function source(responses: { status: number; body: unknown }[], nowS = 1_000_000) {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const signed: string[] = [];
    let t = nowS * 1000;
    const src = createNexusHostGrantSource({
      apiUrl: 'https://api.example.dev/ignored/path',
      enrolmentId: ENR,
      sign: (m) => {
        signed.push(m);
        return 'ab+/cd==';
      },
      nonce: () => 'nonce-0123456789abcdef',
      now: () => t,
      fetch: async (url, init) => {
        seen.push({ url, headers: init.headers });
        const r = responses.shift() ?? { status: 500, body: null };
        return { status: r.status, json: async () => r.body };
      },
    });
    return { src, seen, signed, advance: (s: number) => (t += s * 1000) };
  }
  const ok = (grant: string, nowS = 1_000_000) => ({
    status: 200,
    body: {
      success: true,
      data: {
        grant,
        jti: 'j',
        kid: 'k',
        iat: nowS,
        exp: nowS + 86_400,
        refresh_after: nowS + 64_800,
      },
    },
  });

  it('signs the documented message and sends the host headers, no Authorization', async () => {
    const { src, seen, signed } = source([ok('G1')]);
    expect((await src.get()).grant).toBe('G1');
    expect(seen[0]?.url).toBe('https://api.example.dev/v1/host/enrolments/' + ENR + '/grant');
    expect(signed[0]).toBe(
      [
        'nexus-host-request/v1',
        'GET',
        '/v1/host/enrolments/' + ENR + '/grant',
        '1000000',
        'nonce-0123456789abcdef',
      ].join('\n'),
    );
    expect(seen[0]?.headers).toMatchObject({
      'x-nexus-host-enrolment': ENR,
      'x-nexus-host-timestamp': '1000000',
      'x-nexus-host-nonce': 'nonce-0123456789abcdef',
      'x-nexus-host-signature': 'ab-_cd',
    });
    expect(Object.keys(seen[0]?.headers ?? {}).map((h) => h.toLowerCase())).not.toContain(
      'authorization',
    );
  });

  it('caches until refresh_after, then refreshes', async () => {
    const { src, seen, advance } = source([ok('G1'), ok('G2', 1_064_801)]);
    await src.get();
    await src.get();
    expect(seen).toHaveLength(1);
    advance(64_801);
    expect((await src.get()).grant).toBe('G2');
    expect(seen).toHaveLength(2);
  });

  it('keeps serving an in-date grant when a refresh fails, and throws without one', async () => {
    const { src, advance } = source([ok('G1'), { status: 503, body: null }]);
    await src.get();
    advance(64_801);
    expect((await src.get()).grant).toBe('G1');
    const fresh = source([
      {
        status: 403,
        body: {
          success: false,
          error: { code: 'E_FORBIDDEN', details: { reason: 'enrolment-revoked' } },
        },
      },
    ]);
    const err = await fresh.src.get().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NexusHostGrantError);
    expect(err).toMatchObject({ status: 403, reason: 'enrolment-revoked' });
  });

  it('never logs or echoes the grant, even when Nexus error bodies carry it', async () => {
    const SECRET = 'grant-secret-value-do-not-log';
    const logs: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
        logs.push(a.map(String).join(' '));
      }),
    );
    try {
      const okThenFail = source([
        ok(SECRET),
        {
          status: 403,
          body: { error: { code: 'forbidden', grant: SECRET, details: { reason: 'revoked' } } },
        },
      ]);
      const g = await okThenFail.src.get();
      expect(g.grant).toBe(SECRET);
      okThenFail.advance(70_000);
      // An authority refusal cuts the cache even while the old grant is in date.
      await expect(okThenFail.src.get()).rejects.toMatchObject({ status: 403 });
      const failing = source([
        {
          status: 401,
          body: { error: { code: 'unauthorized', message: 'bad ' + SECRET, grant: SECRET } },
        },
      ]);
      let caught: unknown;
      try {
        await failing.src.get(true);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(NexusHostGrantError);
      const shown =
        String(caught) + ' ' + JSON.stringify(caught, Object.getOwnPropertyNames(caught as object));
      expect(shown).not.toContain(SECRET);
      // The mailbox hands the grant to the relay client and nowhere else.
      const r = fakeRelay([{ seq: 1, id: 'A' }]);
      const mb = mailbox(r.relay, { grant: SECRET });
      await mb.list({ limit: 10 });
      await mb.reply({
        to: 'cleo-rpc@nexus-acme',
        inReplyTo: 'A',
        subject: 's',
        body: 'b',
        idempotencyKey: 'kg',
      });
      await mb.ack('A');
      expect(JSON.stringify(mb.stats())).not.toContain(SECRET);
      expect(JSON.stringify(r.calls.sends)).not.toContain(SECRET);
      expect(JSON.stringify(r.calls.acks)).not.toContain(SECRET);
    } finally {
      for (const sp of spies) sp.mockRestore();
    }
    expect(logs.join('`')).not.toContain(SECRET);
  });

  it('refuses a malformed enrolment id', () => {
    expect(() =>
      createNexusHostGrantSource({
        apiUrl: 'https://api.example.dev',
        enrolmentId: '../x',
        sign: () => 's',
      }),
    ).toThrow(/enrolment id/);
  });
});
