import { describe, expect, it, vi } from 'vitest';
import {
  type AgentMbxRelayModule,
  createNexusHostGrantSource,
  createRelayDirectRpcMailbox,
  NexusHostGrantError,
  type RelayDirectFetch,
} from '../cleo-rpc-relay-direct.js';

// This suite exercises the actual grant source and mailbox polling; sender-key
// verification has its own integration suite. Only the unrelated min-gap constant is mocked.
vi.mock('../nexus-jwks.js', () => ({ NEXUS_JWKS_DEFAULT_MIN_REFRESH_MS: 30_000 }));

const ENR = '01a27157-f5b0-7b68-a735-a8791561f9bf';
const START = 1_000_000;
const HOUR = 3600;
const ok = (token: string, nowS: number) => ({
  status: 200,
  json: async () => ({
    data: { grant: token, exp: nowS + 24 * HOUR, refresh_after: nowS + 18 * HOUR },
  }),
});
const refuse = (status: number, reason = 'host-revoked') => ({
  status,
  json: async () => ({ error: { details: { reason } } }),
});
function fixture(
  handler: (current: number, signal: AbortSignal | undefined) => ReturnType<RelayDirectFetch>,
  timeout = 100,
) {
  let seconds = START;
  let elapsedMs = 0;
  let calls = 0;
  const src = createNexusHostGrantSource({
    apiUrl: 'https://api.example.invalid',
    enrolmentId: ENR,
    sign: () => 'synthetic-signature',
    nonce: () => 'synthetic-nonce-02468',
    now: () => seconds * 1000,
    monotonicNow: () => elapsedMs,
    fetchTimeoutMs: timeout,
    fetch: async (_url, init) => {
      calls++;
      return handler(seconds, init.signal);
    },
  });
  return {
    src,
    advance: (delta: number) => {
      seconds += delta;
    },
    advanceElapsed: (ms: number) => {
      elapsedMs += ms;
    },
    calls: () => calls,
    clock: () => seconds,
  };
}

describe('relay-direct host grant resilience (T16584 AC3 partial)', () => {
  it('one mailbox keeps polling and renews across more than two grant lifetimes', async () => {
    const expiries = new Map<string, number>(),
      created: string[] = [];
    let generation = 0,
      polls = 0;
    const f = fixture(async (now) => {
      const key = `G${++generation}`;
      expiries.set(key, now + 24 * HOUR);
      return ok(key, now);
    });
    const relay = {
      createStatelessRelayClient: ({ grant }: { grant?: string }) => {
        if (!grant) throw Error('missing synthetic grant');
        created.push(grant);
        return {
          async pull() {
            // The fixture models the relay refusing any expired grant.
            expect(expiries.get(grant)).toBeGreaterThan(f.clock() + 60);
            polls++;
            return { epoch: 'same-epoch', head_seq: 0, items: [], last_seq: 0, more: false };
          },
          async openItem() {
            throw Error('empty inbox');
          },
          async ackThrough() {
            throw Error('empty inbox');
          },
          async sendEnvelope() {
            throw Error('empty inbox');
          },
        };
      },
    } as unknown as AgentMbxRelayModule;
    const mb = createRelayDirectRpcMailbox({
      relay,
      relayUrl: 'https://relay.example.invalid',
      project: 'cleo',
      host: 'synthetic',
      as: 'cleo-rpc',
      hostKey: { privateKey: 'synthetic' },
      encKey: { privateKey: 'synthetic' },
      grant: (force) => f.src.get(force),
    });
    for (let hour = 0; hour <= 54; hour++) {
      if (hour) f.advance(HOUR);
      expect(await mb.list({ limit: 1 })).toEqual([]);
    }
    expect(polls).toBe(55);
    expect(f.calls()).toBe(4);
    expect(created).toEqual(['G1', 'G2', 'G3', 'G4']);
    expect(mb.stats().epoch).toBe('same-epoch');
  });

  it('backs off transient refresh failures without hiding expiry, then recovers in the same object', async () => {
    let n = 0;
    const f = fixture(async (now) =>
      ++n === 1
        ? ok('G1', now)
        : n === 2
          ? refuse(503, 'relay-signing-not-configured')
          : ok('G2', now),
    );
    expect((await f.src.get()).grant).toBe('G1');
    f.advance(18 * HOUR + 1);
    expect((await f.src.get()).grant).toBe('G1');
    for (let i = 0; i < 20; i++) expect((await f.src.get()).grant).toBe('G1');
    expect(f.calls()).toBe(2);
    f.advance(15);
    expect((await f.src.get()).grant).toBe('G2');
    expect(f.calls()).toBe(3);
  });

  it('a delayed failed refresh crossing the safety margin cannot return the old grant', async () => {
    let attempts = 0;
    let finish: ((r: ReturnType<typeof refuse>) => void) | undefined;
    const f = fixture(
      async (now) =>
        ++attempts === 1
          ? ok('OLD', now)
          : new Promise((resolve) => {
              finish = resolve;
            }),
      1000,
    );
    await f.src.get();
    f.advance(24 * HOUR - 61);
    const pending = f.src.get();
    void pending.catch(() => {});
    await vi.waitFor(() => expect(finish).toBeDefined());
    f.advance(2);
    finish?.(refuse(503));
    await expect(pending).rejects.toMatchObject({ status: 503 });
    expect(f.calls()).toBe(2);
  });

  it('authoritative refusal discards even an in-date cache and redacts unrecognized secret-like reason', async () => {
    const secret = 'synthetic-secret-must-not-appear';
    let n = 0;
    const f = fixture(async (now) => (++n === 1 ? ok('OLD', now) : refuse(403, secret)));
    await f.src.get();
    f.advance(18 * HOUR + 1);
    const error = await f.src.get().catch((e) => e);
    expect(error).toBeInstanceOf(NexusHostGrantError);
    expect(error).toMatchObject({ status: 403, reason: null });
    expect(String(error)).not.toContain(secret);
    await expect(f.src.get()).rejects.toMatchObject({ status: 403 });
    expect(f.calls()).toBe(2);
  });

  it('one hung transport is shared by concurrent callers, times out and retries after cooldown', async () => {
    let n = 0;
    let signal: AbortSignal | undefined;
    const f = fixture(async (now, s) => {
      if (++n === 1) return ok('OLD', now);
      if (n === 2) {
        signal = s;
        return new Promise<never>(() => {});
      }
      return ok('NEW', now);
    }, 20);
    await f.src.get();
    f.advance(18 * HOUR + 1);
    const results = await Promise.all([f.src.get(), f.src.get(), f.src.get()]);
    expect(results.map((r) => r.grant)).toEqual(['OLD', 'OLD', 'OLD']);
    expect(f.calls()).toBe(2);
    expect(signal?.aborted).toBe(true);
    f.advance(15);
    expect((await f.src.get()).grant).toBe('NEW');
    expect(f.calls()).toBe(3);
  });

  it('bounds response body even if transport ignores cancellation; known 401 cannot fall back', async () => {
    let n = 0;
    let signal: AbortSignal | undefined;
    const f = fixture(async (now, s) => {
      if (++n === 1) return ok('OLD', now);
      signal = s;
      return { status: 401, json: () => new Promise<never>(() => {}) };
    }, 20);
    await f.src.get();
    f.advance(18 * HOUR + 1);
    await expect(f.src.get()).rejects.toMatchObject({ status: 401, reason: 'grant-fetch-timeout' });
    expect(signal?.aborted).toBe(true);
    await expect(f.src.get()).rejects.toMatchObject({ status: 401 });
    expect(f.calls()).toBe(2);
  });

  it('signer deadline aborts before a late signature can send and rejects secret-like signer errors', async () => {
    let release: (s: string) => void = () => {};
    let requests = 0;
    const src = createNexusHostGrantSource({
      apiUrl: 'https://api.example.invalid',
      enrolmentId: ENR,
      sign: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
      fetchTimeoutMs: 20,
      fetch: async () => {
        requests++;
        return ok('SHOULD-NOT-SEND', START);
      },
    });
    await expect(src.get()).rejects.toMatchObject({ status: 0, reason: 'grant-fetch-timeout' });
    release('synthetic-late-signature');
    await Promise.resolve();
    expect(requests).toBe(0);
    const bad = createNexusHostGrantSource({
      apiUrl: 'https://api.example.invalid',
      enrolmentId: ENR,
      sign: () => {
        throw Error('synthetic-private-key-do-not-log');
      },
      fetch: async () => {
        throw Error('unexpected transport');
      },
    });
    const err = await bad.get().catch((e) => e);
    expect(err).toBeInstanceOf(NexusHostGrantError);
    expect(String(err)).not.toContain('synthetic-private-key');
  });

  it('backwards wall clock cannot extend grant lifetime or strand retry cooldown', async () => {
    let n = 0;
    const f = fixture(async (now) => ok(`G${++n}`, now));
    await f.src.get();
    f.advance(-12 * HOUR);
    f.advanceElapsed(24 * HOUR * 1000);
    expect((await f.src.get()).grant).toBe('G2');
    expect(f.calls()).toBe(2);
    let attempts = 0;
    const failing = fixture(async (now) => (++attempts === 1 ? refuse(503) : ok('RECOVERED', now)));
    await expect(failing.src.get()).rejects.toMatchObject({ status: 503 });
    failing.advance(-2 * HOUR);
    failing.advanceElapsed(15_001);
    expect((await failing.src.get()).grant).toBe('RECOVERED');
  });

  it('rejects nonfinite or expired response and forced refresh never reuses rejected cached grant', async () => {
    for (const exp of [Number.NaN, START - 1, START + 60]) {
      const f = fixture(async () => ({
        status: 200,
        json: async () => ({ data: { grant: 'BAD', exp } }),
      }));
      await expect(f.src.get()).rejects.toMatchObject({
        status: 200,
        reason: 'invalid-grant-response',
      });
    }
    let n = 0;
    const f = fixture(async (now) => (++n === 1 ? ok('OLD', now) : refuse(503)));
    await f.src.get();
    await expect(f.src.get(true)).rejects.toMatchObject({ status: 503 });
    await expect(f.src.get()).rejects.toMatchObject({ status: 503 });
    expect(f.calls()).toBe(2);
  });
});

class FixtureRelayError extends Error {
  constructor(
    readonly status: number,
    _body: unknown,
    _what: string,
  ) {
    super('synthetic relay refusal');
  }
}

function pullFixture(fail: (grant: string, attempts: number) => unknown, sameGrant = false) {
  let forced = 0,
    elapsed = 0;
  let token = 'OLD';
  const pulls: { grant: string; after?: number; epoch?: string; limit?: number }[] = [];
  const relay = {
    RelayError: FixtureRelayError,
    createStatelessRelayClient: ({ grant }: { grant?: string }) => {
      if (!grant) throw Error('missing synthetic grant');
      return {
        async pull(options: { after?: number; epoch?: string; limit?: number }) {
          pulls.push({ grant, ...options });
          const error = fail(grant, pulls.length);
          if (error) throw error;
          return { epoch: 'same', head_seq: 0, items: [], last_seq: 0, more: false };
        },
        async openItem() {
          throw Error('no items');
        },
        async ackThrough() {
          throw Error('unexpected ack replay');
        },
        async sendEnvelope() {
          throw Error('unexpected send replay');
        },
      };
    },
  } as unknown as AgentMbxRelayModule;
  const mb = createRelayDirectRpcMailbox({
    relay,
    relayUrl: 'https://relay.example.invalid',
    project: 'cleo',
    host: 'synthetic',
    as: 'cleo-rpc',
    hostKey: { privateKey: 'synthetic' },
    encKey: { privateKey: 'synthetic' },
    monotonicNow: () => elapsed,
    grant: async (force) => {
      if (force) {
        forced++;
        if (!sameGrant) token = `NEW-${forced}`;
      }
      return { grant: token };
    },
  });
  return {
    mb,
    pulls,
    forced: () => forced,
    advance: (ms: number) => {
      elapsed += ms;
    },
  };
}

describe('typed read-only relay refusal recovery', () => {
  it('typed SDK 401 on pull renews exactly once and repeats the same cursor with a new grant', async () => {
    const f = pullFixture((grant) =>
      grant === 'OLD' ? new FixtureRelayError(401, null, 'pull') : null,
    );
    expect(await f.mb.list({ limit: 1 })).toEqual([]);
    expect(f.forced()).toBe(1);
    expect(f.pulls).toHaveLength(2);
    expect(f.pulls[0]).toEqual({ ...f.pulls[1], grant: 'OLD' });
    expect(f.pulls[1]?.grant).toBe('NEW-1');
  });
  it('does not refresh on 403 or a generic untyped failure; same grant and repeated 401 never replay indefinitely', async () => {
    for (const error of [
      new FixtureRelayError(403, null, 'pull'),
      Object.assign(new Error('untyped'), { status: 401 }),
    ]) {
      const f = pullFixture(() => error);
      await expect(f.mb.list({ limit: 1 })).rejects.toBe(error);
      expect(f.forced()).toBe(0);
      expect(f.pulls).toHaveLength(1);
    }
    const unchanged = pullFixture(() => new FixtureRelayError(401, null, 'pull'), true);
    await expect(unchanged.mb.list({ limit: 1 })).rejects.toMatchObject({
      status: 401,
      reason: 'relay-grant-refused',
    });
    expect(unchanged.pulls).toHaveLength(1);
    const repeated = pullFixture(() => new FixtureRelayError(401, null, 'pull'));
    await expect(repeated.mb.list({ limit: 1 })).rejects.toMatchObject({ status: 401 });
    await expect(repeated.mb.list({ limit: 1 })).rejects.toMatchObject({ status: 401 });
    expect(repeated.forced()).toBe(1);
    expect(repeated.pulls).toHaveLength(3);
    repeated.advance(30_001);
    await expect(repeated.mb.list({ limit: 1 })).rejects.toMatchObject({ status: 401 });
    expect(repeated.forced()).toBe(2);
    expect(repeated.pulls).toHaveLength(5);
  });
});
