import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  type AgentMbxClient,
  createAgentMbxClient,
  isMbxBusyWarning,
  isMbxTimeoutWarning,
  MBX_BUSY_DEADLINE_MS,
  MBX_WAIT_MS,
  mbxVersionAtLeast,
  runAgentMbx,
  SEND_RETRY_BACKOFF_MS,
  sendWithRetry,
} from '../agentmbx.js';

const msg = { as: 'w-one', to: 'lead-one', subject: 's', body: 'b', idempotencyKey: 'key-1' };
const killed = { exitCode: null, stdout: '', stderr: '', missing: false } as const;
const sent = { exitCode: 0, stdout: JSON.stringify({ id: 'm1' }), stderr: '', missing: false };

function clientAfter(timeouts: number) {
  let left = timeouts;
  const runner = vi.fn(async (_args: readonly string[]) => (left-- > 0 ? killed : sent));
  return { runner, client: createAgentMbxClient(runner) };
}

describe('a timed-out send is retried with backoff (T14807)', () => {
  it('reads a killed call as a timeout, and an answer as not', async () => {
    const k = await createAgentMbxClient(async () => killed).send(msg);
    expect(!k.ok && isMbxTimeoutWarning(k.warning)).toBe(true);
    const refused = await createAgentMbxClient(async () => ({
      exitCode: 2,
      stdout: '',
      stderr: 'boom',
      missing: false,
    })).send(msg);
    expect(!refused.ok && isMbxTimeoutWarning(refused.warning)).toBe(false);
  });

  it('does not retry a spawn error such as EACCES as if it were a timeout (T14808)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mbx-eacces-'));
    const bin = join(dir, 'agentmbx');
    writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
    vi.stubEnv('CLEO_AGENTMBX_BIN', bin);
    try {
      const ran = await runAgentMbx(['--version']);
      expect(ran).toMatchObject({ missing: false, exitCode: 126 });
      const client = createAgentMbxClient(runAgentMbx);
      const res = await sendWithRetry(client, msg, { sleep: async () => {} });
      expect(res.attempts).toBe(1);
      expect(!res.outcome.ok && isMbxTimeoutWarning(res.outcome.warning)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('succeeds on a retry, with the same key and the stored backoff', async () => {
    const { runner, client } = clientAfter(2);
    const sleep = vi.fn(async (_ms: number) => {});
    const res = await sendWithRetry(client, msg, { sleep });
    expect(res.outcome).toEqual({ ok: true, value: { id: 'm1' } });
    expect(res.attempts).toBe(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([...SEND_RETRY_BACKOFF_MS]);
    for (const [args] of runner.mock.calls)
      expect(args[args.indexOf('--idempotency-key') + 1]).toBe('key-1');
  });

  it('gives up after 3 attempts and returns the timeout, never throwing', async () => {
    const { runner, client } = clientAfter(99);
    const res = await sendWithRetry(client, msg, { sleep: async () => {} });
    expect(res.attempts).toBe(3);
    expect(res.outcome.ok).toBe(false);
    expect(runner).toHaveBeenCalledTimes(3);
  });

  it('does not retry a refusal, or a send with no idempotency key', async () => {
    const refusing = vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: 'no', missing: false }));
    const a = await sendWithRetry(createAgentMbxClient(refusing), msg, { sleep: async () => {} });
    expect(a.attempts).toBe(1);
    const { runner, client } = clientAfter(99);
    const { idempotencyKey: _k, ...unkeyed } = msg;
    const b = await sendWithRetry(client, unkeyed, { sleep: async () => {} });
    expect(b.attempts).toBe(1);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('accepts any client with the AgentMbxClient shape', async () => {
    const client = {
      send: async () => ({ ok: true as const, value: { id: 'z' } }),
    } as unknown as AgentMbxClient;
    expect((await sendWithRetry(client, msg)).attempts).toBe(1);
  });
});

describe('AgentMBX 0.5.62 adapter (receipts, busy, owner grant)', () => {
  const reply = (o: unknown) => ({
    exitCode: 0,
    stdout: JSON.stringify(o),
    stderr: '',
    missing: false,
  });
  const busy = { exitCode: 5, stdout: '', stderr: 'store busy', missing: false };
  const noWait = async () => {};

  it('stores receipt_token from a send, and nothing when the install prints none', async () => {
    const withToken = createAgentMbxClient(async () => reply({ id: 'm1', receipt_token: 'rt-1' }));
    expect(await withToken.send(msg)).toEqual({
      ok: true,
      value: { id: 'm1', receiptToken: 'rt-1' },
    });
    const old = createAgentMbxClient(async () => reply({ id: 'm1' }));
    expect(await old.send(msg)).toEqual({ ok: true, value: { id: 'm1' } });
  });

  it('a duplicate answer keeps the token of the first answer for that key', async () => {
    const answers = [
      reply({ id: 'm1', receipt_token: 'rt-first' }),
      reply({ id: 'm1', duplicate: true, receipt_token: 'rt-other' }),
      reply({ id: 'm2', duplicate: true, receipt_token: 'rt-new-key' }),
    ];
    const client = createAgentMbxClient(async () => answers.shift() ?? killed);
    const first = await client.send(msg);
    expect(first.ok && first.value.receiptToken).toBe('rt-first');
    const again = await client.send(msg);
    expect(again.ok && again.value).toMatchObject({ duplicate: true, receiptToken: 'rt-first' });
    // another key has its own token
    const other = await client.send({ ...msg, idempotencyKey: 'key-2' });
    expect(other.ok && other.value.receiptToken).toBe('rt-new-key');
  });

  it('a duplicate with receipt_token_reissued replaces the cached token (agentmbx #420)', async () => {
    const answers = [
      reply({ id: 'm1', receipt_token: 'rt-first' }),
      reply({
        id: 'm1',
        duplicate: true,
        receipt_token_reissued: true,
        receipt_token: 'rt-rotated',
      }),
      reply({ id: 'm1', duplicate: true, receipt_token: 'rt-ignored' }),
    ];
    const client = createAgentMbxClient(async () => answers.shift() ?? killed);
    await client.send(msg);
    const rotated = await client.send(msg);
    expect(rotated.ok && rotated.value).toMatchObject({
      duplicate: true,
      receiptToken: 'rt-rotated',
    });
    // a later pre-#420 style duplicate keeps the rotated token, not the first one
    const again = await client.send(msg);
    expect(again.ok && again.value.receiptToken).toBe('rt-rotated');
  });

  it('a reissue with no token keeps the cached one; a flag without duplicate:true rotates nothing (agentmbx #420)', async () => {
    const answers = [
      reply({ id: 'm1', receipt_token: 'rt-first' }),
      reply({ id: 'm1', duplicate: true, receipt_token_reissued: true }),
      reply({ id: 'm1', receipt_token: 'rt-other', receipt_token_reissued: true }),
      reply({ id: 'm1', duplicate: true, receipt_token: 'rt-ignored' }),
    ];
    const client = createAgentMbxClient(async () => answers.shift() ?? killed);
    await client.send(msg);
    const bare = await client.send(msg);
    expect(bare.ok && bare.value).toMatchObject({ duplicate: true, receiptToken: 'rt-first' });
    // not a duplicate: the flag is not about a rotation, so it does not replace the cache
    await client.send(msg);
    const later = await client.send(msg);
    expect(later.ok && later.value.receiptToken).toBe('rt-first');
  });

  it('a busy retry keeps the old token; only the retry that succeeds with duplicate and reissued swaps it (agentmbx #420)', async () => {
    const answers = [
      reply({ id: 'm1', receipt_token: 'rt-first' }),
      busy,
      reply({
        id: 'm1',
        duplicate: true,
        receipt_token_reissued: true,
        receipt_token: 'rt-rotated',
      }),
    ];
    const client = createAgentMbxClient(async () => answers.shift() ?? killed);
    await client.send(msg);
    const busyRetry = await client.send(msg);
    expect(!busyRetry.ok && isMbxBusyWarning(busyRetry.warning)).toBe(true);
    // the busy retry changed nothing; the next answer rotates
    const rotated = await client.send(msg);
    expect(rotated.ok && rotated.value).toMatchObject({
      duplicate: true,
      receiptToken: 'rt-rotated',
    });
  });

  it('a busy first send then a duplicate answer returns the duplicate flag and its token', async () => {
    let n = 0;
    const runner = vi.fn(async (_a: readonly string[]) => {
      n += 1;
      return n === 1 ? busy : reply({ id: 'm1', duplicate: true, receipt_token: 'rt-2' });
    });
    const r = await sendWithRetry(createAgentMbxClient(runner), msg, { sleep: noWait });
    expect(r.attempts).toBe(2);
    expect(r.outcome.ok && r.outcome.value).toMatchObject({
      duplicate: true,
      receiptToken: 'rt-2',
    });
  });

  it('treats exit 5 as busy and retries it with the same key; exit 2 is final', async () => {
    const b = await createAgentMbxClient(async () => busy).send(msg);
    expect(!b.ok && isMbxBusyWarning(b.warning)).toBe(true);
    const runner = vi.fn(async (_a: readonly string[]) => busy);
    const r = await sendWithRetry(createAgentMbxClient(runner), msg, { sleep: noWait });
    expect(r.attempts).toBe(3);
    const refused = vi.fn(async () => ({ exitCode: 2, stdout: '', stderr: 'no', missing: false }));
    expect(
      (await sendWithRetry(createAgentMbxClient(refused), msg, { sleep: noWait })).attempts,
    ).toBe(1);
    // no key, no retry
    const { idempotencyKey: _k, ...nokey } = msg;
    expect(
      (await sendWithRetry(createAgentMbxClient(runner), nokey, { sleep: noWait })).attempts,
    ).toBe(1);
  });

  it('claim and release wait under 2.5 s; the child gets a 1.5-2 s busy deadline', async () => {
    expect(MBX_WAIT_MS).toBeLessThan(2_500);
    expect(MBX_BUSY_DEADLINE_MS).toBeGreaterThanOrEqual(1_500);
    expect(MBX_BUSY_DEADLINE_MS).toBeLessThanOrEqual(2_000);
    const runner = vi.fn(async (_a: readonly string[]) =>
      reply({ identity: { name: 'w-one', state: 'bound' } }),
    );
    const c = createAgentMbxClient(runner);
    await c.claim('w-one', { cli: 'claude', session: 's1' });
    await c.release({ cli: 'claude', session: 's1' });
    expect(runner.mock.calls).toHaveLength(2);
    for (const call of runner.mock.calls) {
      const args = call[0];
      expect(args[args.indexOf('--wait-ms') + 1]).toBe(String(MBX_WAIT_MS));
    }
    const dir = mkdtempSync(join(tmpdir(), 'mbx-env-'));
    const bin = join(dir, 'agentmbx');
    writeFileSync(
      bin,
      ['#!/bin/sh', 'echo "deadline=$MBX_BUSY_DEADLINE_MS"', ''].join(String.fromCharCode(10)),
      {
        mode: 0o755,
      },
    );
    vi.stubEnv('CLEO_AGENTMBX_BIN', bin);
    try {
      const out = await runAgentMbx(['send']);
      expect(out.stdout).toContain('deadline=' + MBX_BUSY_DEADLINE_MS);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('compares versions for the 0.5.62 gate', () => {
    expect(mbxVersionAtLeast('agentmbx 0.5.62')).toBe(true);
    expect(mbxVersionAtLeast('0.5.61')).toBe(false);
    expect(mbxVersionAtLeast('0.6.0')).toBe(true);
    expect(mbxVersionAtLeast('1.0.0')).toBe(true);
    expect(mbxVersionAtLeast('garbage')).toBe(false);
  });

  it('inbox --owner-grant runs on 0.5.62+, skips gracefully on older, and reads exit 6 as refused', async () => {
    const make = (
      version: string,
      inboxResult: { exitCode: number; stdout: string; stderr: string; missing: boolean },
    ) => {
      const runner = vi.fn(async (a: readonly string[]) =>
        a[0] === '--version'
          ? { exitCode: 0, stdout: version, stderr: '', missing: false }
          : inboxResult,
      );
      return { runner, client: createAgentMbxClient(runner) };
    };
    const ok = make('agentmbx 0.5.62', reply([{ id: 'x', from: 'a', subject: 's' }]));
    const got = await ok.client.inbox('w-one', undefined, { ownerGrant: true });
    expect(got.ok && got.value).toHaveLength(1);
    expect(ok.runner.mock.calls.some((c) => c[0].includes('--owner-grant'))).toBe(true);

    const old = make('agentmbx 0.5.59', reply([]));
    const skipped = await old.client.inbox('w-one', undefined, { ownerGrant: true });
    expect(!skipped.ok && skipped.warning).toContain('0.5.62');
    expect(old.runner.mock.calls.some((c) => c[0][0] === 'inbox')).toBe(false);

    const refused = make('0.5.62', {
      exitCode: 6,
      stdout: '',
      stderr: 'owner grant refused',
      missing: false,
    });
    const r6 = await refused.client.inbox('w-one', undefined, { ownerGrant: true });
    expect(!r6.ok && r6.warning).toContain('owner grant refused (exit 6)');
    expect(!r6.ok && isMbxBusyWarning(r6.warning)).toBe(false);

    const plain = make('0.5.62', reply([]));
    await plain.client.inbox('w-one');
    expect(plain.runner.mock.calls.map((c) => c[0][0])).toEqual(['inbox']);
  });
});
