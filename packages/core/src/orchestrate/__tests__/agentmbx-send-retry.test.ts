import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  type AgentMbxClient,
  createAgentMbxClient,
  isMbxTimeoutWarning,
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
