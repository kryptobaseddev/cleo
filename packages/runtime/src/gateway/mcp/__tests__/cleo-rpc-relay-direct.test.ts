/**
 * Relay-direct cleo-rpc mailbox + Nexus host grant source tests (Phase 1.7b).
 *
 * A fake agentmbx/relay client and fetch: nothing here touches a relay, Nexus,
 * ~/.agentmbx or a mbx.db.
 */

import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  type AgentMbxRelayModule,
  createNexusHostGrantSource,
  createRelayAcceptKeySource,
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
    /** The key the relay signs accepts with: they verify only when the client pins this one. */
    acceptKey?: string;
  } = {},
) {
  const calls = {
    creates: [] as { grant?: string; relayPubkey?: string }[],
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
          accept_verified: !opts.acceptKey || calls.creates.at(-1)?.relayPubkey === opts.acceptKey,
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
      calls.creates.push({
        grant: o.grant,
        ...(o.relayPubkey ? { relayPubkey: o.relayPubkey } : {}),
      });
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
    relayPubkey?: string | (() => Promise<string>);
  } = {},
) {
  return createRelayDirectRpcMailbox({
    ...extra,
    relay,
    relayPubkey: extra.relayPubkey ?? 'pinned',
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
      relayPubkey: 'pinned',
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

describe('createRelayAcceptKeySource (T16134)', () => {
  const key = Buffer.alloc(32, 7);
  const other = Buffer.alloc(32, 9);
  const row = (project: string, k: Buffer) => ({
    kid: 'project:' + project,
    project,
    kty: 'OKP',
    crv: 'Ed25519',
    x: k.toString('base64url'),
  });
  const wake = { kid: 'relay-wake', kty: 'OKP', crv: 'Ed25519', x: other.toString('base64url') };
  const answer = (status: number, body: unknown = null) => ({ status, json: async () => body });
  const reply = {
    to: 'cleo-rpc@nexus-acme',
    inReplyTo: 'A',
    subject: 's',
    body: 'b',
    idempotencyKey: 'k',
  };

  it('hands out no request until the relay publishes the key, then checks accepts against it', async () => {
    const r = fakeRelay([{ seq: 1, id: 'A' }], { acceptKey: key.toString('base64') });
    let now = answer(404);
    const asked: string[] = [];
    const source = createRelayAcceptKeySource({
      relayUrl: 'https://relay.example.dev',
      project: 'fresh',
      fetch: async (url) => {
        // The relay makes the key at the host's first signed call, so the pull comes first.
        expect(r.calls.pulls.length).toBeGreaterThan(0);
        asked.push(url);
        return now;
      },
    });
    const mb = mailbox(r.relay, undefined, { relayPubkey: source.get });
    await expect(mb.list({ limit: 10 })).rejects.toMatchObject({
      code: 'E_RELAY_KEY_MISSING',
      message: expect.stringContaining('--relay-project'),
    });
    now = answer(503);
    await expect(mb.list({ limit: 10 })).rejects.toMatchObject({
      code: 'E_RELAY_KEYS_UNAVAILABLE',
    });
    now = answer(200, { keys: [wake, row('cleo', other), row('fresh', key)] });
    expect((await mb.list({ limit: 10 })).map((h) => h.id)).toEqual(['A']);
    expect(await mb.reply(reply)).toEqual({ id: 'R1' });
    await mb.list({ limit: 10 });
    expect(asked).toEqual(
      Array(3).fill('https://relay.example.dev/.well-known/relay-keys.json?project=fresh'),
    );
  });

  it.each([
    'accepted',
    'duplicate',
  ])('refuses a receipt (%s) signed by another key, and sends the reply once', async (sendStatus) => {
    const r = fakeRelay([{ seq: 1, id: 'A' }], { acceptKey: other.toString('base64'), sendStatus });
    const source = createRelayAcceptKeySource({
      relayUrl: 'https://relay.example.dev',
      project: 'fresh',
      fetch: async () => answer(200, { keys: [row('fresh', key)] }),
    });
    const mb = mailbox(r.relay, undefined, { relayPubkey: source.get });
    await mb.list({ limit: 10 });
    for (let i = 0; i < 2; i += 1)
      await expect(mb.reply(reply)).rejects.toMatchObject({ code: 'E_RELAY_ACCEPT_UNVERIFIED' });
    expect(r.calls.sends).toHaveLength(1);
  });

  it('never takes the wake key, another project or a malformed key', async () => {
    for (const rows of [
      [],
      [wake],
      [row('cleo', key)],
      [{ ...row('fresh', key), project: 'cleo' }],
      [{ ...row('fresh', key), x: 'short' }],
      [null],
    ]) {
      const source = createRelayAcceptKeySource({
        relayUrl: 'https://relay.example.dev',
        project: 'fresh',
        fetch: async () => answer(200, { keys: rows }),
      });
      await expect(source.get()).rejects.toMatchObject({ code: 'E_RELAY_KEY_MISSING' });
    }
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
      // Still in date: the failed refresh keeps serving it.
      expect((await okThenFail.src.get()).grant).toBe(SECRET);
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
