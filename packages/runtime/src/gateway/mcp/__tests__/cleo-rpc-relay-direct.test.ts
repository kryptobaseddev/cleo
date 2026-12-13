/**
 * Relay-direct cleo-rpc mailbox + Nexus host grant source tests (Phase 1.7b).
 *
 * A fake agentmbx/relay client and fetch: nothing here touches a relay, Nexus,
 * ~/.agentmbx or a mbx.db.
 */

import { describe, expect, it } from 'vitest';
import {
  type AgentMbxRelayModule,
  createNexusHostGrantSource,
  createRelayDirectRpcMailbox,
  NexusHostGrantError,
  type RelayDirectClient,
  type RelayDirectOpenedItem,
  type RelayDirectPulledItem,
} from '../cleo-rpc-relay-direct.js';

const NEXUS_PUB = 'TkVYVVMtUFVCLUtFWS0zMi1CWVRFUy0wMDAwMDAwMDA=';
const NEXUS_FP = '1a2b-3c4d-5e6f-7a8b';

interface FakeItem {
  seq: number;
  id: string;
  ok?: boolean;
  sigKey?: string;
  from?: string;
  body?: string;
}

function fakeRelay(items: FakeItem[], opts: { epoch?: string; sendStatus?: string } = {}) {
  const calls = {
    creates: [] as { grant?: string }[],
    pulls: [] as { after?: number; epoch?: string }[],
    acks: [] as { epoch: string; through: number }[],
    sends: [] as {
      input: Record<string, unknown>;
      targets: { host_pubkey: string; host?: string }[];
    }[],
    encAds: 0,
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
            sender_pubkey: NEXUS_PUB,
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
    async openItem(item): Promise<RelayDirectOpenedItem> {
      const f = items.find((i) => i.id === item.item_id) as FakeItem;
      if (f.ok === false)
        return { ok: false, seq: f.seq, item_id: f.id, kind: 'envelope', reason: 'bad signature' };
      const from = f.from ?? 'cleo-rpc@nexus-acme';
      return {
        ok: true,
        seq: f.seq,
        item_id: f.id,
        kind: 'envelope',
        sender_pubkey: NEXUS_PUB,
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

function mailbox(relay: AgentMbxRelayModule, grant = { grant: 'g1' }) {
  return createRelayDirectRpcMailbox({
    relay,
    relayUrl: 'https://relay.example.dev',
    project: 'cleo',
    host: 'mini',
    as: 'cleo-rpc',
    hostKey: { privateKey: 'k' },
    encKey: { privateKey: 'e' },
    grant: async () => grant,
  });
}

describe('createRelayDirectRpcMailbox', () => {
  it('lists opened requests oldest first and never acks in list', async () => {
    const { relay, calls } = fakeRelay([
      { seq: 1, id: 'A' },
      { seq: 2, id: 'B' },
    ]);
    const mb = mailbox(relay);
    const got = await mb.list({ limit: 10 });
    expect(got.map((h) => h.id)).toEqual(['A', 'B']);
    expect(got[0]).toEqual({
      id: 'A',
      from: 'cleo-rpc@nexus-acme',
      subject: 'cleo-rpc',
      kind: 'request',
    });
    expect(calls.acks).toEqual([]);
    expect(calls.creates[0]?.grant).toBe('g1');
    expect(calls.encAds).toBe(1);
    // A second poll pulls after the cursor and returns the still-held mail once.
    expect((await mb.list({ limit: 10 })).map((h) => h.id)).toEqual(['A', 'B']);
    expect(calls.pulls.at(-1)?.after).toBe(2);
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
