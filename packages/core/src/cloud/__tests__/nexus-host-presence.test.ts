/**
 * Host presence posting for `cleo cloud listen` (T14884): payload shape, the
 * signed request, 60 s cadence under fake timers, backoff on failure (the loop
 * never throws or stops on an error), stop on host-revoked, and that no
 * signature, nonce or body reaches a log record.
 *
 * @task T14884
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildHostPresenceBody,
  HOST_PRESENCE_INTERVAL_MS,
  HOST_PRESENCE_TTL_SECONDS,
  type HostPresenceFetch,
  type HostPresenceLogRecord,
  postHostPresence,
  startHostPresenceLoop,
} from '../nexus-host-presence.js';

const API = 'https://api.nexus.test';
const ENROLMENT = '0198a1b2-0000-7000-8000-0000000000e1';
const SIGNATURE = 'c2lnbmF0dXJlLXNlY3JldA==';

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function server(statuses: Array<{ status: number; body?: unknown }>) {
  const sent: Sent[] = [];
  const fetch: HostPresenceFetch = async (url, init) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const next = statuses.length > 1 ? statuses.shift() : statuses[0];
    return { status: next?.status ?? 200, json: async () => next?.body ?? {} };
  };
  return { sent, fetch };
}

const agents = [
  { name: 'claude-dev', harness: 'claude-code', status: 'online' as const },
  { name: 'codex-qa', harness: 'codex', status: 'idle' as const },
];

describe('buildHostPresenceBody', () => {
  it('posts name, harness, status and ttl 180 only; drops cleo-rpc, bad names and duplicates; caps at 50', () => {
    const body = buildHostPresenceBody([
      ...agents,
      { name: 'cleo-rpc', status: 'online' },
      { name: 'Bad Name!', status: 'online' },
      { name: 'claude-dev', harness: 'other', status: 'busy' },
      { name: 'odd', harness: 'Not Valid', status: 'away' },
    ]);
    expect(body).toEqual({
      agents: [
        { name: 'claude-dev', harness: 'claude-code', status: 'online', ttl_seconds: 180 },
        { name: 'codex-qa', harness: 'codex', status: 'idle', ttl_seconds: 180 },
        { name: 'odd', status: 'away', ttl_seconds: 180 },
      ],
    });
    const many = Array.from({ length: 60 }, (_, i) => ({
      name: `a${i}`,
      status: 'online' as const,
    }));
    expect(buildHostPresenceBody(many).agents).toHaveLength(50);
    expect(HOST_PRESENCE_TTL_SECONDS).toBe(180);
  });
});

describe('postHostPresence', () => {
  it('signs nexus-host-request/v1 POST /v1/host/presence and sends only host headers', async () => {
    const { sent, fetch } = server([{ status: 200 }]);
    const sign = vi.fn(() => SIGNATURE);
    const r = await postHostPresence(
      {
        apiUrl: API,
        enrolmentId: ENROLMENT,
        sign,
        fetch,
        now: () => 1_700_000_000_000,
        nonce: () => 'n'.repeat(32),
      },
      buildHostPresenceBody(agents),
    );
    expect(r).toEqual({ ok: true, agents: 2 });
    expect(sign).toHaveBeenCalledWith(
      ['nexus-host-request/v1', 'POST', '/v1/host/presence', '1700000000', 'n'.repeat(32)].join(
        '\n',
      ),
    );
    expect(sent[0]?.url).toBe(`${API}/v1/host/presence`);
    expect(sent[0]?.headers['x-nexus-host-enrolment']).toBe(ENROLMENT);
    expect(sent[0]?.headers['x-nexus-host-signature']).toBe('c2lnbmF0dXJlLXNlY3JldA');
    expect(sent[0]?.headers['authorization']).toBeUndefined();
    expect(sent[0]?.body).toEqual(buildHostPresenceBody(agents));
  });

  it('reports host-revoked as stop, a 500 and a transport failure as retry', async () => {
    const revoked = server([
      {
        status: 401,
        body: { error: { code: 'E_UNAUTHENTICATED', details: { reason: 'host-revoked' } } },
      },
    ]);
    expect(
      await postHostPresence(
        { apiUrl: API, enrolmentId: ENROLMENT, sign: () => SIGNATURE, fetch: revoked.fetch },
        { agents: [] },
      ),
    ).toEqual({ ok: false, status: 401, reason: 'host-revoked', stop: true });
    const down = server([{ status: 500 }]);
    expect(
      (
        await postHostPresence(
          { apiUrl: API, enrolmentId: ENROLMENT, sign: () => SIGNATURE, fetch: down.fetch },
          { agents: [] },
        )
      ).ok,
    ).toBe(false);
    const broken: HostPresenceFetch = async () => {
      throw new Error('ECONNRESET');
    };
    expect(
      await postHostPresence(
        { apiUrl: API, enrolmentId: ENROLMENT, sign: () => SIGNATURE, fetch: broken },
        { agents: [] },
      ),
    ).toEqual({ ok: false, status: 0, reason: 'transport', stop: false });
  });
});

describe('lifetime, role and task (T16374)', () => {
  const worker = {
    name: 'proj-t1',
    status: 'online' as const,
    lifetime: 'ephemeral' as const,
    role: 'worker',
    task: 'T1',
  };
  const plain = { name: 'proj-t1', status: 'online', ttl_seconds: 180 };
  const target = { apiUrl: API, enrolmentId: ENROLMENT, sign: () => SIGNATURE };

  it('posts them, and leaves out a role or task Nexus would refuse', () => {
    expect(buildHostPresenceBody([worker]).agents).toEqual([{ ...worker, ttl_seconds: 180 }]);
    expect(buildHostPresenceBody([{ ...worker, role: 'a\nb', task: 'proj-1' }]).agents).toEqual([
      { ...plain, lifetime: 'ephemeral' },
    ]);
  });

  it('repeats a refused post once without them, and never a second time', async () => {
    const older = server([{ status: 400 }, { status: 200 }]);
    const body = buildHostPresenceBody([worker]);
    expect(await postHostPresence({ ...target, fetch: older.fetch }, body)).toEqual({
      ok: true,
      agents: 1,
      plain: true,
    });
    expect(older.sent.map((s) => s.body)).toEqual([body, { agents: [plain] }]);

    const refusing = server([{ status: 400 }]);
    expect(await postHostPresence({ ...target, fetch: refusing.fetch }, body)).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(refusing.sent).toHaveLength(2);
  });

  it('the listener stops sending them once they were refused', async () => {
    vi.useFakeTimers();
    const { sent, fetch } = server([{ status: 400 }, { status: 200 }]);
    const ac = new AbortController();
    startHostPresenceLoop({
      ...target,
      fetch,
      listAgents: async () => [worker],
      signal: ac.signal,
    });
    await vi.advanceTimersByTimeAsync(HOST_PRESENCE_INTERVAL_MS);
    ac.abort();
    vi.useRealTimers();
    expect(sent.map((s) => s.body)).toEqual([
      buildHostPresenceBody([worker]),
      { agents: [plain] },
      { agents: [plain] },
    ]);
  });
});

describe('startHostPresenceLoop', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('posts at start and every 60 s with the live mailboxes read fresh each time', async () => {
    const { sent, fetch } = server([{ status: 200 }]);
    const listAgents = vi.fn(async () => agents);
    const ac = new AbortController();
    const loop = startHostPresenceLoop({
      apiUrl: API,
      enrolmentId: ENROLMENT,
      sign: () => SIGNATURE,
      listAgents,
      fetch,
      signal: ac.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(HOST_PRESENCE_INTERVAL_MS - 1);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(HOST_PRESENCE_INTERVAL_MS * 3);
    expect(sent).toHaveLength(5);
    expect(listAgents).toHaveBeenCalledTimes(5);
    expect(HOST_PRESENCE_INTERVAL_MS).toBe(60_000);
    ac.abort();
    await loop.done;
    await vi.advanceTimersByTimeAsync(HOST_PRESENCE_INTERVAL_MS * 5);
    expect(sent).toHaveLength(5);
  });

  it('backs off on failure (120 s, 240 s), never throws, and returns to 60 s after a success', async () => {
    const { sent, fetch } = server([
      { status: 503 },
      { status: 503 },
      { status: 200 },
      { status: 200 },
    ]);
    const logs: HostPresenceLogRecord[] = [];
    const ac = new AbortController();
    startHostPresenceLoop({
      apiUrl: API,
      enrolmentId: ENROLMENT,
      sign: () => SIGNATURE,
      listAgents: async () => agents,
      fetch,
      signal: ac.signal,
      log: (r) => logs.push(r),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(240_000);
    expect(sent).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(4);
    expect(logs.filter((l) => l.event === 'presence.failed').map((l) => l.retryInMs)).toEqual([
      120_000, 240_000,
    ]);
    ac.abort();
  });

  it.each([
    ['list-agents-timeout', new Error('killed', { cause: 'timeout' })],
    ['list-agents-missing', new Error('not installed', { cause: 'missing' })],
    ['list-agents-failed', new Error('exit 1', { cause: 'failed' })],
    ['list-agents-failed', new Error('private text')],
  ])('a failed mailbox read logs %s, posts no empty list and is retried every 60 s (T16395)', async (reason, error) => {
    const { sent, fetch } = server([{ status: 200 }]);
    const logs: HostPresenceLogRecord[] = [];
    const ac = new AbortController();
    const listAgents = vi.fn(async () => agents);
    for (let i = 0; i < 3; i++) listAgents.mockRejectedValueOnce(error);
    startHostPresenceLoop({
      apiUrl: API,
      enrolmentId: ENROLMENT,
      sign: () => SIGNATURE,
      listAgents,
      fetch,
      signal: ac.signal,
      log: (r) => logs.push(r),
    });
    await vi.advanceTimersByTimeAsync(3 * HOST_PRESENCE_INTERVAL_MS - 1);
    expect(sent).toHaveLength(0);
    const failed = {
      level: 'warn',
      event: 'presence.failed',
      status: 0,
      reason,
      retryInMs: 60_000,
    };
    expect(logs).toEqual([failed, failed, failed]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(1);
    ac.abort();
  });

  it('stops posting on host-revoked (the listener is not touched) and logs no secret', async () => {
    const { sent, fetch } = server([
      { status: 401, body: { error: { details: { reason: 'host-revoked' } } } },
    ]);
    const logs: HostPresenceLogRecord[] = [];
    const ac = new AbortController();
    const loop = startHostPresenceLoop({
      apiUrl: API,
      enrolmentId: ENROLMENT,
      sign: () => SIGNATURE,
      listAgents: async () => agents,
      fetch,
      signal: ac.signal,
      nonce: () => 'nonce-secret-nonce-secret',
      log: (r) => logs.push(r),
    });
    await vi.advanceTimersByTimeAsync(0);
    await loop.done;
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(sent).toHaveLength(1);
    expect(logs).toEqual([
      { level: 'warn', event: 'presence.stopped', status: 401, reason: 'host-revoked' },
    ]);
    const text = JSON.stringify(logs);
    for (const secret of [SIGNATURE, 'c2lnbmF0dXJl', 'nonce-secret', 'claude-dev'])
      expect(text).not.toContain(secret);
  });
});
