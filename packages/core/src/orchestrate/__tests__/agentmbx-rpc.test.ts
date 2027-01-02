import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createAgentMbxClient, type MbxRunner } from '../agentmbx.js';
import {
  createMbxRpcClient,
  joinMbxSession,
  type MbxRpcCall,
  type MbxRpcClient,
  type MbxRpcResult,
  MbxRpcTransportError,
} from '../agentmbx-rpc.js';

interface RpcFixture {
  client: ReturnType<typeof createMbxRpcClient>;
  requests: Record<string, unknown>[];
  connections: () => number;
  close: () => Promise<void>;
}

async function fixture(
  answer: (request: Record<string, unknown>, socket: Socket) => unknown | string | undefined,
  persistent = false,
): Promise<RpcFixture> {
  const directory = mkdtempSync(join(tmpdir(), 'cleo-mbx-rpc-'));
  const socketPath = join(directory, 'mcp.sock');
  const requests: Record<string, unknown>[] = [];
  const sockets = new Set<Socket>();
  let connections = 0;
  const server: Server = createServer({ allowHalfOpen: true }, (socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let input = '';
    socket.on('data', (chunk: Buffer) => {
      input += chunk.toString('utf8');
      for (;;) {
        const end = input.indexOf('\n');
        if (end < 0) return;
        const request = JSON.parse(
          Buffer.from(input.slice(0, end).trim().split(' ')[1] ?? '', 'base64').toString('utf8'),
        ) as Record<string, unknown>;
        input = input.slice(end + 1);
        requests.push(request);
        const response = answer(request, socket);
        if (response === undefined) {
          if (!persistent) return;
          continue;
        }
        const encoded =
          typeof response === 'string'
            ? response
            : Buffer.from(JSON.stringify(response)).toString('base64');
        if (persistent) socket.write(`${encoded}\n`);
        else {
          socket.end(`${encoded}\n`);
          return;
        }
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  return {
    client: createMbxRpcClient({ socketPath, timeoutMs: 100 }),
    requests,
    connections: () => connections,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

describe('AgentMBX MBXRPC1 client', () => {
  it('T15876: a missing daemon supplies no session evidence', async () => {
    const client = createMbxRpcClient({ socketPath: join(tmpdir(), 'absent-mbx', 'missing.sock') });
    expect(await joinMbxSession(client, 'claude', 'a', 'mine')).toBe(true);
  });

  it('T15876: revision 4 refuses only a conflicting session, including a typed mismatch', async () => {
    const mine = 'ses_20261226085042_abcdef';
    const other = 'ses_20261226085042_123456';
    const failures = [
      { message: 'no mbx server for this harness session' },
      { message: 'no peer available', code: 'E_RPC_PEER' },
      { message: 'already joined', details: { cleo_session_id: mine } },
      { message: 'already joined', details: { cleo_session_id: other } },
      { message: `already joined to CLEO session ${other}` },
    ];
    const server = await fixture(
      (request) => ({
        v: 1,
        id: request['id'],
        ...(request['verb'] === 'version'
          ? {
              ok: true,
              data: { agentmbx: 'fixture', rpc: [1], rpc_revision: 4, verbs: ['session.join'] },
            }
          : {
              ok: false,
              error: { code: 'E_SESSION_MISMATCH', outcome: 'none', ...failures.shift() },
            }),
      }),
      true,
    );
    try {
      for (const allowed of [true, true, true, false, false]) {
        expect(await joinMbxSession(server.client, 'claude', 'a', mine)).toBe(allowed);
      }
      expect(failures).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it.each([
    3, 4, 5,
  ])('T15876: verifies both session ids only on supporting revision %i peers', async (revision) => {
    const args = { cli: 'claude', harness_session_id: 'a', cleo_session_id: 'mine' };
    const server = await fixture(
      (request) => ({
        v: 1,
        id: request['id'],
        ok: true,
        data:
          request['verb'] === 'version'
            ? {
                agentmbx: 'fixture',
                rpc: [1],
                rpc_revision: revision,
                verbs: ['version', 'session.join'],
              }
            : { ...args, mailbox: null, seat_epoch: null },
      }),
      true,
    );
    try {
      expect(await joinMbxSession(server.client, 'claude', 'a', 'mine')).toBe(true);
      expect(await joinMbxSession(server.client, 'claude', 'b', 'mine')).toBe(revision < 4);
      expect(await joinMbxSession(server.client, 'claude', 'a', 'other')).toBe(revision < 4);
      if (revision >= 4)
        expect(server.requests[1]).toMatchObject({ v: 1, verb: 'session.join', args });
      else expect(server.requests).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it('caches capabilities and preserves CLI-shaped arguments and response data', async () => {
    const server = await fixture((request) => ({
      v: 1,
      id: request['id'],
      ok: true,
      data:
        request['verb'] === 'version'
          ? { agentmbx: '0.5.93', rpc: [1], verbs: ['version', 'inbox', 'future.verb'] }
          : [{ id: 'm1', subject: 'hello' }],
      ...(request['verb'] === 'inbox' && {
        stages: { 'send: insert message': 0.38225 },
        mono: { in: 100.5, out: 101.5 },
      }),
    }));
    try {
      expect(await server.client.capabilities()).toMatchObject({
        agentmbx: '0.5.93',
        rpc: [1],
        verbs: ['version', 'inbox'],
      });
      expect(await server.client.capabilities()).not.toBeNull();
      expect(
        await server.client.call({
          verb: 'inbox',
          args: { as: 'worker', all: true, limit: 50 },
        }),
      ).toEqual({
        ok: true,
        data: [{ id: 'm1', subject: 'hello' }],
        stages: { 'send: insert message': 0.38225 },
        mono: { in: 100.5, out: 101.5 },
      });
      expect(server.connections()).toBe(2);
      expect(server.requests).toHaveLength(2);
      expect(server.requests[1]).toMatchObject({
        v: 1,
        verb: 'inbox',
        args: { as: 'worker', all: true, limit: 50 },
        deadline_ms: 100,
      });
      expect(typeof server.requests[1]?.['id']).toBe('string');
    } finally {
      await server.close();
    }
  });

  it('ignores malformed optional timing metadata without invalidating pooled calls', async () => {
    const server = await fixture(
      (request) => ({
        v: 1,
        id: request['id'],
        ok: true,
        data:
          request['verb'] === 'version'
            ? { agentmbx: '0.5.124', rpc: [1], rpc_revision: 1, verbs: [...allVerbs] }
            : request['verb'] === 'status'
              ? { state: 'bound' }
              : [],
        ...(request['verb'] === 'inbox' && {
          stages: { 'send: insert message': 'not-a-number' },
          mono: { in: 'not-a-number', out: 101.5 },
        }),
      }),
      true,
    );
    try {
      expect(await server.client.capabilities()).toMatchObject({ rpcRevision: 1 });
      expect(await server.client.call({ verb: 'inbox', args: {} })).toEqual({
        ok: true,
        data: [],
      });
      expect(await server.client.call({ verb: 'status', args: {} })).toEqual({
        ok: true,
        data: { state: 'bound' },
      });
      expect(server.connections()).toBe(2);
    } finally {
      await server.close();
    }
  });

  it('pipelines revision-1 calls by id, closes explicitly, and reconnects', async () => {
    const server = await fixture((request, socket) => {
      if (request['verb'] === 'version') {
        return {
          v: 1,
          id: request['id'],
          ok: true,
          data: { agentmbx: '0.5.99', rpc: [1], rpc_revision: 1, verbs: [...allVerbs] },
        };
      }
      const response = Buffer.from(
        JSON.stringify({
          v: 1,
          id: request['id'],
          ok: true,
          data: request['verb'] === 'inbox' ? [] : { state: 'bound' },
        }),
      ).toString('base64');
      setTimeout(() => socket.write(`${response}\n`), request['verb'] === 'status' ? 30 : 0);
      return undefined;
    }, true);
    try {
      expect(await server.client.capabilities()).toMatchObject({ rpcRevision: 1 });
      const slow = server.client.call({ verb: 'status', args: {} });
      const fast = server.client.call({ verb: 'inbox', args: {} });
      expect(await fast).toEqual({ ok: true, data: [] });
      expect(await slow).toEqual({ ok: true, data: { state: 'bound' } });
      expect(server.connections()).toBe(2);
      await server.client.close?.();
      expect(await server.client.call({ verb: 'status', args: {} })).toEqual({
        ok: true,
        data: { state: 'bound' },
      });
      expect(server.connections()).toBe(3);
    } finally {
      await server.close();
    }
  });

  it('limits a pooled connection to 16 requests in flight', async () => {
    let active = 0;
    let maximum = 0;
    const server = await fixture((request, socket) => {
      if (request['verb'] === 'version') {
        return {
          v: 1,
          id: request['id'],
          ok: true,
          data: { agentmbx: '0.5.99', rpc: [1], rpc_revision: 1, verbs: [...allVerbs] },
        };
      }
      active += 1;
      maximum = Math.max(maximum, active);
      const response = Buffer.from(
        JSON.stringify({ v: 1, id: request['id'], ok: true, data: { state: 'bound' } }),
      ).toString('base64');
      setTimeout(() => {
        active -= 1;
        socket.write(`${response}\n`);
      }, 5);
      return undefined;
    }, true);
    try {
      const results = await Promise.all(
        Array.from({ length: 20 }, () => server.client.call({ verb: 'status', args: {} })),
      );
      expect(results.every((result) => result.ok)).toBe(true);
      expect(maximum).toBe(16);
      expect(server.connections()).toBe(2);
    } finally {
      await server.close();
    }
  });

  it('invalidates a pool after E_RPC_PEER and uses a fresh connection next time', async () => {
    let statusCalls = 0;
    const server = await fixture((request) => {
      if (request['verb'] === 'version') {
        return {
          v: 1,
          id: request['id'],
          ok: true,
          data: { agentmbx: '0.5.99', rpc: [1], rpc_revision: 1, verbs: [...allVerbs] },
        };
      }
      statusCalls += 1;
      return statusCalls === 1
        ? {
            v: 1,
            id: request['id'],
            ok: false,
            error: { code: 'E_RPC_PEER', message: 'peer changed', outcome: 'none' },
          }
        : { v: 1, id: request['id'], ok: true, data: { state: 'bound' } };
    }, true);
    try {
      expect(await server.client.call({ verb: 'status', args: {} })).toMatchObject({
        ok: false,
        code: 'E_RPC_PEER',
      });
      expect(await server.client.call({ verb: 'status', args: {} })).toEqual({
        ok: true,
        data: { state: 'bound' },
      });
      expect(server.connections()).toBe(3);
    } finally {
      await server.close();
    }
  });

  it('drops a late response for an expired pooled request without failing concurrent calls', async () => {
    let statusCalls = 0;
    const server = await fixture((request, socket) => {
      if (request['verb'] === 'version') {
        return {
          v: 1,
          id: request['id'],
          ok: true,
          data: { agentmbx: '0.5.99', rpc: [1], rpc_revision: 1, verbs: [...allVerbs] },
        };
      }
      statusCalls += 1;
      const response = Buffer.from(
        JSON.stringify({ v: 1, id: request['id'], ok: true, data: { state: 'bound' } }),
      ).toString('base64');
      if (statusCalls === 1) {
        setTimeout(() => socket.write(`${response}\n`), 350);
        return undefined;
      }
      return response;
    }, true);
    try {
      const expired = await server.client
        .call({ verb: 'status', args: {}, timeoutMs: 20 })
        .catch((error: unknown) => error);
      expect(expired).toMatchObject({ requestSent: true });
      expect(await server.client.call({ verb: 'status', args: {} })).toMatchObject({ ok: true });
      await new Promise((resolveWait) => setTimeout(resolveWait, 350));
      expect(await server.client.call({ verb: 'status', args: {} })).toMatchObject({ ok: true });
      expect(server.connections()).toBe(2);
    } finally {
      await server.close();
    }
  });

  it('invalidates a malformed pooled response and reconnects the next call', async () => {
    let statusCalls = 0;
    const server = await fixture((request) => {
      if (request['verb'] === 'version') {
        return {
          v: 1,
          id: request['id'],
          ok: true,
          data: { agentmbx: '0.5.99', rpc: [1], rpc_revision: 1, verbs: [...allVerbs] },
        };
      }
      statusCalls += 1;
      return statusCalls === 1
        ? 'not-base64!'
        : { v: 1, id: request['id'], ok: true, data: { state: 'bound' } };
    }, true);
    try {
      await expect(server.client.call({ verb: 'status', args: {} })).rejects.toThrow(
        /base64|valid JSON/,
      );
      expect(await server.client.call({ verb: 'status', args: {} })).toMatchObject({ ok: true });
      expect(server.connections()).toBe(3);
    } finally {
      await server.close();
    }
  });

  it('fails an E_RPC_PEER pool before writing its queued request', async () => {
    let statusCalls = 0;
    const server = await fixture((request) => {
      if (request['verb'] === 'version') {
        return {
          v: 1,
          id: request['id'],
          ok: true,
          data: { agentmbx: '0.5.99', rpc: [1], rpc_revision: 1, verbs: [...allVerbs] },
        };
      }
      statusCalls += 1;
      return statusCalls === 1
        ? {
            v: 1,
            id: request['id'],
            ok: false,
            error: { code: 'E_RPC_PEER', message: 'peer changed', outcome: 'none' },
          }
        : { v: 1, id: request['id'], ok: true, data: { state: 'bound' } };
    }, true);
    try {
      const results = await Promise.allSettled(
        Array.from({ length: 17 }, () => server.client.call({ verb: 'status', args: {} })),
      );
      const unsent = results.find(
        (result) =>
          result.status === 'rejected' &&
          result.reason instanceof MbxRpcTransportError &&
          result.reason.requestSent === false,
      );
      expect(unsent).toBeDefined();
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(16);
      expect(server.requests.filter((request) => request['verb'] === 'status')).toHaveLength(16);
      expect(await server.client.call({ verb: 'status', args: {} })).toMatchObject({ ok: true });
      expect(server.connections()).toBe(3);
    } finally {
      await server.close();
    }
  });

  it('distinguishes sent and queued requests when a pooled socket disconnects', async () => {
    let statusCalls = 0;
    const server = await fixture((request, socket) => {
      if (request['verb'] === 'version') {
        return {
          v: 1,
          id: request['id'],
          ok: true,
          data: { agentmbx: '0.5.99', rpc: [1], rpc_revision: 1, verbs: [...allVerbs] },
        };
      }
      statusCalls += 1;
      if (statusCalls === 16) socket.destroy();
      return undefined;
    }, true);
    try {
      const results = await Promise.allSettled(
        Array.from({ length: 17 }, () => server.client.call({ verb: 'status', args: {} })),
      );
      const errors = results.map((result) => {
        expect(result.status).toBe('rejected');
        if (result.status !== 'rejected') throw new Error('expected a disconnect');
        return result.reason as MbxRpcTransportError;
      });
      expect(errors.filter((error) => error.requestSent)).toHaveLength(16);
      expect(errors.filter((error) => !error.requestSent)).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it('fails a blocked pool when socket drain never arrives', async () => {
    const server = await fixture((request, socket) => {
      if (request['verb'] === 'version') {
        return {
          v: 1,
          id: request['id'],
          ok: true,
          data: { agentmbx: '0.5.99', rpc: [1], rpc_revision: 1, verbs: [...allVerbs] },
        };
      }
      if (request['verb'] === 'status') return { v: 1, id: request['id'], ok: true, data: {} };
      socket.pause();
      return undefined;
    }, true);
    try {
      // The pool must be open first: a slow connect fails as a connection timeout, not as a drain.
      await vi.waitFor(
        async () =>
          expect(await server.client.call({ verb: 'status', args: {} })).toMatchObject({
            ok: true,
          }),
        { timeout: 5_000 },
      );
      const results = await Promise.allSettled(
        Array.from({ length: 17 }, (_, index) =>
          server.client.call({
            verb: 'send',
            args: { body: 'x'.repeat(600_000), idempotency_key: `blocked-${index}` },
            timeoutMs: 50,
          }),
        ),
      );
      const errors = results.map((result) => {
        expect(result.status).toBe('rejected');
        if (result.status !== 'rejected') throw new Error('expected a blocked-pool failure');
        return result.reason as MbxRpcTransportError;
      });
      expect(errors.map((error) => error.message)).toContainEqual(
        expect.stringContaining('drain timed out'),
      );
      expect(errors.some((error) => !error.requestSent)).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('rejects an 81st request when the pooled queue reaches 64 waiting calls', async () => {
    const server = await fixture(
      (request) =>
        request['verb'] === 'version'
          ? {
              v: 1,
              id: request['id'],
              ok: true,
              data: { agentmbx: '0.5.99', rpc: [1], rpc_revision: 1, verbs: [...allVerbs] },
            }
          : undefined,
      true,
    );
    try {
      const results = await Promise.allSettled(
        Array.from({ length: 81 }, () => server.client.call({ verb: 'status', args: {} })),
      );
      expect(
        results.some(
          (result) => result.status === 'rejected' && /queue is full/.test(result.reason.message),
        ),
      ).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('validates a malformed expired frame and reconnects instead of silently dropping it', async () => {
    let statusCalls = 0;
    const server = await fixture((request, socket) => {
      if (request['verb'] === 'version') {
        return {
          v: 1,
          id: request['id'],
          ok: true,
          data: { agentmbx: '0.5.99', rpc: [1], rpc_revision: 1, verbs: [...allVerbs] },
        };
      }
      statusCalls += 1;
      if (statusCalls === 1) {
        const response = Buffer.from(
          JSON.stringify({ v: 1, id: request['id'], ok: true }),
        ).toString('base64');
        setTimeout(() => socket.write(`${response}\n`), 350);
        return undefined;
      }
      return { v: 1, id: request['id'], ok: true, data: { state: 'bound' } };
    }, true);
    try {
      await expect(server.client.call({ verb: 'status', args: {}, timeoutMs: 20 })).rejects.toThrow(
        'timed out',
      );
      await new Promise((resolveWait) => setTimeout(resolveWait, 350));
      expect(await server.client.call({ verb: 'status', args: {} })).toMatchObject({ ok: true });
      expect(server.connections()).toBe(3);
    } finally {
      await server.close();
    }
  });

  it('preserves daemon error codes and write outcomes', async () => {
    const server = await fixture((request) => ({
      v: 1,
      id: request['id'],
      ok: false,
      error: { code: 'E_DEADLINE', message: 'late', outcome: 'unknown', fix: 'retry same key' },
    }));
    try {
      expect(await server.client.call({ verb: 'send', args: { idempotency_key: 'k1' } })).toEqual({
        ok: false,
        code: 'E_DEADLINE',
        message: 'late',
        outcome: 'unknown',
        fix: 'retry same key',
      });
    } finally {
      await server.close();
    }
  });

  it('rejects malformed responses and correlation mismatches', async () => {
    const server = await fixture((request) =>
      request['verb'] === 'inbox' ? 'not-base64!' : { v: 1, id: 'other', ok: true, data: null },
    );
    try {
      await expect(server.client.call({ verb: 'inbox', args: {} })).rejects.toThrow('base64');
      await expect(server.client.call({ verb: 'status', args: {} })).rejects.toThrow('correlation');
    } finally {
      await server.close();
    }
  });

  it('bounds a call that has no response', async () => {
    const server = await fixture(() => undefined);
    try {
      await expect(server.client.call({ verb: 'status', args: {}, timeoutMs: 20 })).rejects.toThrow(
        'timed out',
      );
    } finally {
      await server.close();
    }
  });

  it('waits for the daemon deadline grace and validates and caps timeouts', async () => {
    const server = await fixture((request, socket) => {
      if (request['verb'] === 'send') {
        const response = Buffer.from(
          JSON.stringify({
            v: 1,
            id: request['id'],
            ok: false,
            error: { code: 'E_DEADLINE', message: 'late', outcome: 'unknown' },
          }),
        ).toString('base64');
        setTimeout(() => socket.end(`${response}\n`), 150);
        return undefined;
      }
      return { v: 1, id: request['id'], ok: true, data: { state: 'unbound' } };
    });
    try {
      const result = await server.client.call({
        verb: 'send',
        args: { idempotency_key: 'same-key' },
        timeoutMs: 20,
      });
      expect(result).toMatchObject({ ok: false, code: 'E_DEADLINE', outcome: 'unknown' });
      await server.client.call({ verb: 'status', args: {}, timeoutMs: 9000 });
      expect(server.requests.at(-1)?.['deadline_ms']).toBe(8000);
      await expect(server.client.call({ verb: 'status', args: {}, timeoutMs: 0 })).rejects.toThrow(
        'positive integer',
      );
      await expect(
        server.client.call({ verb: 'status', args: {}, timeoutMs: 1.5 }),
      ).rejects.toThrow('positive integer');
      expect(server.requests).toHaveLength(3);
    } finally {
      await server.close();
    }
  });

  it('records a mid-write disconnect without waiting for the deadline', async () => {
    const server = await fixture((_request, socket) => {
      socket.destroy();
    });
    try {
      const error = await server.client.call({ verb: 'send', args: {} }).catch((error) => error);
      expect(error).toBeInstanceOf(MbxRpcTransportError);
      expect(error).toMatchObject({ requestSent: true });
    } finally {
      await server.close();
    }
  });

  it('supports agents and search.tasks verbs with CLI-shaped arguments and response data', async () => {
    const roster = 'direct@host\tlive\tclaude\t0\t0\t0\tactive\n';
    const searchData = {
      schema: 'mbx.task-search/v1',
      results: [{ task: 'T123', message: null }],
    };
    const server = await fixture((request) => ({
      v: 1,
      id: request['id'],
      ok: true,
      data:
        request['verb'] === 'version'
          ? { agentmbx: '0.5.93', rpc: [1], verbs: ['version', 'agents', 'search.tasks'] }
          : request['verb'] === 'agents'
            ? roster
            : searchData,
    }));
    try {
      expect(await server.client.capabilities()).toEqual({
        agentmbx: '0.5.93',
        rpc: [1],
        rpcRevision: 0,
        verbs: ['version', 'agents', 'search.tasks'],
      });
      expect(await server.client.call({ verb: 'agents', args: {} })).toEqual({
        ok: true,
        data: roster,
      });
      expect(
        await server.client.call({
          verb: 'search.tasks',
          args: { as: 'direct', tasks: 'T123', project: '/repo' },
        }),
      ).toEqual({ ok: true, data: searchData });
      expect(server.requests[1]).toMatchObject({ v: 1, verb: 'agents', args: {} });
      expect(server.requests[2]).toMatchObject({
        v: 1,
        verb: 'search.tasks',
        args: { as: 'direct', tasks: 'T123', project: '/repo' },
      });
    } finally {
      await server.close();
    }
  });

  it('rejects ok:true without data as a post-send transport error so unkeyed writes never duplicate', async () => {
    const server = await fixture((request) =>
      request['verb'] === 'version'
        ? {
            v: 1,
            id: request['id'],
            ok: true,
            data: { agentmbx: '0.5.93', rpc: [1], verbs: [...allVerbs] },
          }
        : { v: 1, id: request['id'], ok: true },
    );
    try {
      const error = await server.client.call({ verb: 'send', args: {} }).catch((err) => err);
      expect(error).toBeInstanceOf(MbxRpcTransportError);
      expect(error).toMatchObject({ requestSent: true });

      const runner = vi.fn<MbxRunner>();
      const client = createAgentMbxClient(runner, server.client);
      const sent = await client.send({ as: 'a', to: 'b', subject: 's', body: 'b' });
      expect(sent.ok).toBe(false);
      const released = await client.release({ cli: 'claude', session: 's1' });
      expect(released.ok).toBe(false);
      expect(runner).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it('rejects a missing socket and an oversized request before a daemon answer', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cleo-mbx-rpc-missing-'));
    const client = createMbxRpcClient({ socketPath: join(directory, 'absent.sock') });
    try {
      await expect(client.call({ verb: 'version', args: {} })).rejects.toThrow();
      await expect(
        client.call({ verb: 'send', args: { body: 'x'.repeat(1024 * 1024) } }),
      ).rejects.toThrow('1 MiB');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

const allVerbs = [
  'version',
  'send',
  'inbox',
  'status',
  'identity.list',
  'identity.claim',
  'identity.release',
  'identity.result',
  'agents',
  'search.tasks',
] as const;

function adapterFixture(result: MbxRpcResult | Error, supported = true) {
  const call = vi.fn(async (_call: MbxRpcCall): Promise<MbxRpcResult> => {
    if (result instanceof Error) throw result;
    return result;
  });
  const rpc: MbxRpcClient = {
    capabilities: vi.fn(async () =>
      supported ? { agentmbx: '0.5.93', rpc: [1], rpcRevision: 0, verbs: [...allVerbs] } : null,
    ),
    call,
  };
  const runner = vi.fn<MbxRunner>(async (args) => ({
    missing: false,
    exitCode: 0,
    stderr: '',
    stdout: JSON.stringify(
      args[0] === 'send'
        ? { id: 'cli-send' }
        : args[0] === 'inbox'
          ? []
          : args[0] === 'status'
            ? { identity: { name: 'cli-status', state: 'bound' } }
            : {},
    ),
  }));
  return { rpc, runner, call };
}

const releaseReceipt = {
  action: 'release',
  status: 'completed',
  target: { cli: 'claude', session_id: 's1', agent: 'worker' },
  result: { agent: 'worker', released: true, detached: true },
};

describe('AgentMbxClient RPC transport', () => {
  const selector = { cli: 'codex', session: 'active' };
  const snapshot = {
    schema: 'mbx.status/v2',
    identity: { state: 'bound', name: 'worker', role: 'reviewer' },
    registration: { lease: { verified: true, holder_cli: 'codex', holder_session: 'active' } },
    harness: { cli: 'codex', session_id: 'active' },
    harness_session_id: 'active',
    cleo_session_id: 'ses_1',
    resolved_by: 'session_id',
    mailbox: 'worker',
    inbox: { new: 1, unread: 3 },
    cloud: { account: 'private' },
  };

  it('reads an explicit v2 snapshot with the daemon down without presenting it as live', async () => {
    const { runner } = adapterFixture(new Error('offline'), false);
    runner.mockResolvedValue({
      missing: false,
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify(snapshot),
    });
    const client = createAgentMbxClient(runner, null);
    expect(await client.mailboxSnapshot(selector)).toEqual({
      ok: true,
      value: {
        name: 'worker',
        role: 'reviewer',
        unread: 3,
        new: 1,
        harnessSessionId: 'active',
        cleoSessionId: 'ses_1',
        source: 'cli-snapshot',
      },
    });
    expect(runner.mock.calls[0]?.[0]).toEqual([
      'status',
      '--cli',
      'codex',
      '--session',
      'active',
      '--json',
      '--schema',
      'mbx.status/v2',
    ]);
  });

  it('refuses another session, an unverified lease and old or unbound status without guessing', async () => {
    const { runner } = adapterFixture(new Error('offline'), false);
    const client = createAgentMbxClient(runner, null);
    expect((await client.mailboxSnapshot({ ...selector, session: '' })).ok).toBe(false);
    expect(runner).not.toHaveBeenCalled();
    for (const patch of [
      { schema: 'mbx.status/v1' },
      { resolved_by: 'pid' },
      { mailbox: 'other' },
      { harness_session_id: 'other' },
      { harness: { cli: 'claude', session_id: 'active' } },
      { registration: { lease: { ...snapshot.registration.lease, holder_session: 'other' } } },
      { registration: { lease: { ...snapshot.registration.lease, verified: false } } },
      { identity: { state: 'unbound', name: null } },
      { inbox: { new: 3, unread: 1 } },
    ]) {
      runner.mockResolvedValue({
        missing: false,
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({ ...snapshot, ...patch }),
      });
      expect((await client.mailboxSnapshot(selector)).ok).toBe(false);
    }
  });

  it('negotiates task.threads v1 over the pooled socket and scopes the page to this project and caller', async () => {
    const version = { agentmbx: '0.5.124', rpc_revision: 5 };
    const thread = {
      id: 'thread',
      subject: 'work',
      messages: 2,
      unread: 1,
      last_activity: '2026-12-28T00:00:00Z',
    };
    const server = await fixture(
      (request) => ({
        v: 1,
        id: request['id'],
        ok: true,
        data:
          request['verb'] === 'version'
            ? { ...version, rpc: [1], verbs: ['version', 'rpc.methods', 'task.threads'] }
            : request['verb'] === 'rpc.methods'
              ? { ...version, rpc: 1, methods: [{ name: 'task.threads', version: 1 }] }
              : {
                  schema: 'mbx.task-threads/v1',
                  task: 'T1',
                  threads: [{ ...thread, body: 'excluded' }],
                  next_cursor: null,
                },
      }),
      true,
    );
    const runner = vi.fn<MbxRunner>();
    const client = createAgentMbxClient(runner, server.client);
    try {
      expect(await client.taskThreads('T1', 'east', selector, 'cursor')).toEqual({
        ok: true,
        value: { threads: [thread], next_cursor: null },
      });
      expect(server.requests.map((r) => r['verb'])).toEqual([
        'version',
        'rpc.methods',
        'task.threads',
      ]);
      expect(server.requests[2]?.['args']).toEqual({
        task: 'T1',
        project: 'east',
        cli: 'codex',
        session: 'active',
        limit: 20,
        cursor: 'cursor',
      });
      expect(runner).not.toHaveBeenCalled();
    } finally {
      await client.close?.();
      await server.close();
    }
  });

  it('never falls back to unscoped search on a missing method, incompatible peer or uncertain read', async () => {
    const { runner, rpc, call } = adapterFixture(new Error('closed'));
    const client = createAgentMbxClient(runner, rpc);
    expect((await client.taskThreads('T1', 'east', selector)).ok).toBe(false);
    expect(call).not.toHaveBeenCalled();
    vi.mocked(rpc.capabilities).mockResolvedValue({
      agentmbx: '0.5.126',
      rpc: [1],
      rpcRevision: 5,
      verbs: ['rpc.methods', 'task.threads'],
    });
    expect((await client.taskThreads('T1', ' ', selector)).ok).toBe(false);
    expect(call).not.toHaveBeenCalled();
    const methods = {
      agentmbx: '0.5.126',
      rpc: 1,
      rpc_revision: 5,
      methods: [{ name: 'task.threads', version: 1 }],
    };
    call.mockResolvedValueOnce({
      ok: true,
      data: { ...methods, methods: [{ name: 'task.threads', version: 2 }] },
    });
    expect((await client.taskThreads('T1', 'east', selector)).ok).toBe(false);
    expect(call).toHaveBeenCalledTimes(1);
    call.mockResolvedValueOnce({ ok: true, data: methods }).mockResolvedValueOnce({
      ok: true,
      data: { schema: 'mbx.task-threads/v1', task: 'T2', threads: [], next_cursor: null },
    });
    expect((await client.taskThreads('T1', 'east', selector)).ok).toBe(false);
    expect((await client.taskThreads('T1', 'east', selector)).ok).toBe(false);
    expect(runner).not.toHaveBeenCalled();
  });

  it('reconciles an unanswered guarded release over RPC and rejects a different id', async () => {
    const id = '3bd70bed-407f-4f31-a039-d8bb6323f0fe';
    const proof = { generation: 'a'.repeat(64), seatEpoch: 0, callerRequestId: true as const };
    const receipt = {
      ...releaseReceipt,
      id,
      expected_generation: proof.generation,
      expected_epoch: 0,
      target: { ...releaseReceipt.target, generation: proof.generation },
      result: { ...releaseReceipt.result, seat_epoch: 0 },
    };
    const { rpc, runner, call } = adapterFixture({ ok: true, data: receipt });
    rpc.capabilities = async () => ({
      agentmbx: '0.5.111',
      rpc: [1],
      rpcRevision: 1,
      verbs: [...allVerbs],
    });
    const client = createAgentMbxClient(runner, rpc);
    const who = { cli: 'claude', session: 's1' };
    call.mockResolvedValueOnce({ ok: true, data: { ...receipt, id: 'different-id' } });
    expect(await client.release(who, 'worker', 0, proof.generation, id)).toMatchObject({
      ok: false,
      receiptId: id,
    });
    expect(call).toHaveBeenLastCalledWith({
      verb: 'identity.release',
      args: expect.objectContaining({
        request_id: id,
        expected_generation: proof.generation,
        expected_epoch: 0,
      }),
    });
    expect(
      await createAgentMbxClient(runner, rpc).releaseReceipt(id, who, 'worker', proof),
    ).toEqual({ ok: true, value: 'proven' });
    expect(call).toHaveBeenLastCalledWith({ verb: 'identity.result', args: { request_id: id } });
    call.mockResolvedValueOnce({ ok: true, data: { id: 'different-id', status: 'missing' } });
    expect((await client.releaseReceipt(id, who, 'worker', proof)).ok).toBe(false);
    expect(runner).not.toHaveBeenCalled();
  });

  const pendingId = 'abcd1234-1111-2222-3333-444444444444';
  const pendingHint = `agentmbx identity result ${pendingId} --json`;
  const details = { receipt_id: pendingId };
  it.each([
    ['structured only', { details }, true],
    ['legacy only', { fix: pendingHint }, true],
    ['both agree', { details, fix: pendingHint }, true],
    ['hint replaced with prose', { details, fix: 'Read the receipt before continuing' }, true],
    ['disagree', { details: { receipt_id: 'another-id' }, fix: pendingHint }, false],
    ['invalid id', { details: { receipt_id: '--all' }, fix: pendingHint }, false],
    ['invalid type', { details: { receipt_id: [pendingId] }, fix: pendingHint }, false],
    ['malformed details', { details: null, fix: pendingHint }, false],
    ['settled', { details, outcome: 'committed' }, false],
    ['unrelated error', { details, code: 'E_BUSY' }, false],
  ] as const)('limits release lookups to one unambiguous pending RPC receipt (%s)', async (_, error, identified) => {
    const server = await fixture((req) => ({
      v: 1,
      id: req['id'],
      ...(req['verb'] === 'version'
        ? { ok: true, data: { agentmbx: '0.5.110', rpc: [1], verbs: [...allVerbs] } }
        : {
            ok: false,
            error: { code: 'IDENTITY_PENDING', outcome: 'unknown', message: 'wait', ...error },
          }),
    }));
    try {
      const { runner } = adapterFixture({ ok: true, data: {} });
      const client = createAgentMbxClient(runner, server.client);
      const session = { cli: 'claude', session: 's1' };
      const release = await client.release(session, 'worker', 0);
      expect(release.ok).toBe(false);
      if (release.ok) throw new Error('Unproven mailbox release');
      expect(release.receiptId).toBe(identified ? pendingId : undefined);
      expect(await client.claim('worker', session, 0)).not.toHaveProperty('receiptId');
      expect(server.requests.map((r) => r['verb'])).toEqual([
        'version',
        'identity.release',
        'identity.claim',
      ]);
      expect(runner).not.toHaveBeenCalled();
      if (release.receiptId) {
        runner.mockResolvedValueOnce({
          missing: false,
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ...releaseReceipt,
            id: pendingId,
            expected_epoch: 0,
            result: { ...releaseReceipt.result, seat_epoch: 0 },
          }),
        });
        expect(await client.releaseReceipt(release.receiptId, session, 'worker')).toEqual({
          ok: true,
          value: 'proven',
        });
        expect(runner).toHaveBeenCalledExactlyOnceWith(['identity', 'result', pendingId, '--json']);
      }
    } finally {
      await server.close();
    }
  });

  it.each([
    [releaseReceipt, true],
    [{ ...releaseReceipt, result: { ...releaseReceipt.result, released: false } }, false],
    [{ ...releaseReceipt, result: { ...releaseReceipt.result, co_use: true } }, false],
    [{ ...releaseReceipt, status: 'pending' }, false],
    [{ ...releaseReceipt, action: 'claim' }, false],
    [{ ...releaseReceipt, target: { ...releaseReceipt.target, session_id: 's2' } }, false],
    [{ ...releaseReceipt, target: { ...releaseReceipt.target, agent: 'other' } }, false],
    [
      {
        ...releaseReceipt,
        target: { ...releaseReceipt.target, agent: 'other' },
        result: { ...releaseReceipt.result, agent: 'other' },
      },
      false,
    ],
    [{ identity: { state: 'unbound' } }, false],
    [{}, false],
  ] as const)('verifies mailbox release from RPC and CLI against the exact session %j', async (data, ok) => {
    const { runner, rpc, call } = adapterFixture({ ok: true, data });
    const claim = { identity: { name: 'worker', state: 'bound' } };
    call.mockResolvedValueOnce({ ok: true, data: claim });
    runner.mockResolvedValueOnce({
      missing: false,
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify(claim),
    });
    runner.mockResolvedValue({
      missing: false,
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify(data),
    });
    for (const transport of [rpc, null]) {
      const client = createAgentMbxClient(runner, transport);
      expect((await client.claim('worker', { cli: 'claude', session: 's1' })).ok).toBe(true);
      const result = await client.release({ cli: 'claude', session: 's1' }, 'worker');
      expect(result.ok).toBe(ok);
      if (!result.ok) expect(result.warning).toContain('mailbox release');
    }
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it.each([
    {},
    { identities: [null] },
    { identities: [{ name: 'lead', state: 'held', registered: true, retired: false }] },
  ])('does not treat malformed holder evidence as a free mailbox %j', async (data) => {
    const { runner, rpc } = adapterFixture({ ok: true, data });
    expect((await createAgentMbxClient(runner, rpc).holder('lead', '.')).ok).toBe(false);
  });

  it('recognizes a released lease with a historical holder, but never releases a project miss', async () => {
    const previous = {
      name: 'lead',
      registered: true,
      retired: false,
      state: 'available',
      claimable: true,
      holder: { cli: 'claude', session_id: 'old' },
    };
    const { runner, rpc, call } = adapterFixture({ ok: true, data: { identities: [previous] } });
    vi.mocked(rpc.capabilities).mockResolvedValue({
      agentmbx: '0.5.111',
      rpc: [1],
      rpcRevision: 1,
      verbs: [...allVerbs],
    });
    const client = createAgentMbxClient(runner, rpc);
    expect(await client.holder('lead', '.', 'release')).toEqual({ ok: true, value: null });
    call.mockResolvedValueOnce({ ok: true, data: { identities: [] } }).mockResolvedValueOnce({
      ok: true,
      data: { identities: [{ ...previous, state: 'held', claimable: false }] },
    });
    expect((await client.holder('lead', '.', 'release')).ok).toBe(false);
    expect(call).toHaveBeenLastCalledWith({ verb: 'identity.list', args: { all: true } });
  });

  it('preserves CLI JSON semantics for every existing client verb without spawning the CLI', async () => {
    const calls: string[] = [];
    const rpc: MbxRpcClient = {
      capabilities: vi.fn(async () => ({
        agentmbx: '0.5.93',
        rpc: [1],
        rpcRevision: 0,
        verbs: [...allVerbs],
      })),
      call: vi.fn(async (call: MbxRpcCall): Promise<MbxRpcResult> => {
        calls.push(call.verb);
        if (call.verb === 'identity.release') return { ok: true, data: releaseReceipt };
        const data =
          call.verb === 'send'
            ? { id: 'rpc-send', receipt_token: 'rpc-token' }
            : call.verb === 'inbox'
              ? [{ id: 'm1', from: 'a', subject: 's' }]
              : call.verb === 'identity.list'
                ? {
                    identities: [
                      {
                        name: 'lead',
                        state: 'held',
                        registered: true,
                        retired: false,
                        holder: { cli: 'claude', session_id: 's1' },
                      },
                    ],
                  }
                : { identity: { name: 'worker', state: 'bound' }, unread: 1 };
        return { ok: true, data };
      }),
    };
    const runner = vi.fn<MbxRunner>();
    const client = createAgentMbxClient(runner, rpc);
    expect(await client.available()).toBe(true);
    expect(await client.send({ as: 'worker', to: 'lead', subject: 's', body: 'b' })).toEqual({
      ok: true,
      value: { id: 'rpc-send', receiptToken: 'rpc-token' },
    });
    expect(await client.inbox('worker', { cli: 'claude', session: 's1' })).toEqual({
      ok: true,
      value: [{ id: 'm1', from: 'a', subject: 's' }],
    });
    expect(await client.status({ cli: 'claude', session: 's1' })).toMatchObject({
      ok: true,
      value: { name: 'worker', state: 'bound', unread: 1 },
    });
    expect(await client.claim('worker', { cli: 'claude', session: 's1' })).toMatchObject({
      ok: true,
      value: { name: 'worker' },
    });
    expect(await client.release({ cli: 'claude', session: 's1' })).toMatchObject({
      ok: true,
      value: { name: null, state: 'unbound' },
    });
    expect(await client.holder('lead', process.cwd())).toEqual({
      ok: true,
      value: { cli: 'claude', session: 's1' },
    });
    expect(runner).not.toHaveBeenCalled();
    expect(calls).toEqual([
      'send',
      'inbox',
      'status',
      'identity.claim',
      'identity.release',
      'identity.list',
    ]);
  });

  it('falls back when the capability probe is unsupported or the socket fails', async () => {
    for (const fixture of [
      adapterFixture(new Error('not used'), false),
      adapterFixture(new Error('socket disconnected')),
    ]) {
      const client = createAgentMbxClient(fixture.runner, fixture.rpc);
      expect(await client.send({ as: 'a', to: 'b', subject: 's', body: 'b' })).toEqual({
        ok: true,
        value: { id: 'cli-send' },
      });
      expect(fixture.runner).toHaveBeenCalledOnce();
    }
  });

  it('keeps daemon refusals and outcome none final, and only a keyed send falls back after unknown', async () => {
    for (const code of [
      'IDENTITY_NO_CALLER_LEASE',
      'OWNER_GRANT_REQUIRED',
      'USAGE_ERROR',
      'E_BUSY',
    ]) {
      const none = adapterFixture({
        ok: false,
        code,
        message: 'daemon refused the operation',
        outcome: 'none',
      });
      const response = await createAgentMbxClient(none.runner, none.rpc).send({
        as: 'a',
        to: 'b',
        subject: 's',
        body: 'b',
      });
      expect(response).toMatchObject({
        ok: false,
        warning: expect.stringContaining('daemon refused the operation'),
      });
      expect(none.runner).not.toHaveBeenCalled();
    }

    const keyed = adapterFixture({
      ok: false,
      code: 'E_DEADLINE',
      message: 'late',
      outcome: 'unknown',
    });
    expect(
      await createAgentMbxClient(keyed.runner, keyed.rpc).send({
        as: 'a',
        to: 'b',
        subject: 's',
        body: 'b',
        idempotencyKey: 'same-key',
      }),
    ).toEqual({ ok: true, value: { id: 'cli-send' } });
    expect(keyed.runner.mock.calls[0]?.[0]).toContain('same-key');

    const unkeyed = adapterFixture({
      ok: false,
      code: 'E_DEADLINE',
      message: 'late',
      outcome: 'unknown',
    });
    const refused = await createAgentMbxClient(unkeyed.runner, unkeyed.rpc).send({
      as: 'a',
      to: 'b',
      subject: 's',
      body: 'b',
    });
    expect(refused.ok).toBe(false);
    expect(unkeyed.runner).not.toHaveBeenCalled();

    const empty = adapterFixture({
      ok: false,
      code: 'E_DEADLINE',
      message: 'late',
      outcome: 'unknown',
    });
    const emptyKey = await createAgentMbxClient(empty.runner, empty.rpc).send({
      as: 'a',
      to: 'b',
      subject: 's',
      body: 'b',
      idempotencyKey: '',
    });
    expect(emptyKey.ok).toBe(false);
    expect(empty.runner).not.toHaveBeenCalled();
    expect(empty.call.mock.calls[0]?.[0].args['idempotency_key']).toBeUndefined();
  });

  it('never re-executes a committed or unknown non-send operation through the CLI', async () => {
    for (const outcome of ['committed', 'unknown'] as const) {
      const fixture = adapterFixture({
        ok: false,
        code: 'E_DEADLINE',
        message: 'write outcome recorded',
        outcome,
      });
      const client = createAgentMbxClient(fixture.runner, fixture.rpc);
      const response = await client.send({
        as: 'a',
        to: 'b',
        subject: 's',
        body: 'b',
        idempotencyKey: outcome === 'committed' ? 'key' : undefined,
      });
      expect(response.ok).toBe(false);
      expect(fixture.runner).not.toHaveBeenCalled();
      const status = await client.status({ cli: 'claude' });
      expect(status.ok).toBe(false);
      expect(fixture.runner).not.toHaveBeenCalled();
    }
  });

  it('falls back after a sent request only for reads and keyed sends', async () => {
    const unkeyed = adapterFixture(new MbxRpcTransportError('socket closed', true));
    const sent = await createAgentMbxClient(unkeyed.runner, unkeyed.rpc).send({
      as: 'a',
      to: 'b',
      subject: 's',
      body: 'b',
    });
    expect(sent.ok).toBe(false);
    expect(unkeyed.runner).not.toHaveBeenCalled();

    const release = adapterFixture(new MbxRpcTransportError('socket closed', true));
    const released = await createAgentMbxClient(release.runner, release.rpc).release({
      cli: 'claude',
      session: 's1',
    });
    expect(released.ok).toBe(false);
    expect(release.runner).not.toHaveBeenCalled();

    const keyed = adapterFixture(new MbxRpcTransportError('socket closed', true));
    const keyedResult = await createAgentMbxClient(keyed.runner, keyed.rpc).send({
      as: 'a',
      to: 'b',
      subject: 's',
      body: 'b',
      idempotencyKey: 'same-key',
    });
    expect(keyedResult).toEqual({ ok: true, value: { id: 'cli-send' } });
    expect(keyed.runner.mock.calls[0]?.[0]).toContain('same-key');
  });

  it('carries the provider session through both RPC and CLI send arguments', async () => {
    const fixture = adapterFixture(new MbxRpcTransportError('socket unavailable', false));
    const client = createAgentMbxClient(fixture.runner, fixture.rpc);
    await client.send({
      as: 'a',
      to: 'b',
      subject: 's',
      body: 'b',
      session: { cli: 'claude', session: 's1' },
    });
    expect(fixture.call).toHaveBeenCalledWith({
      verb: 'send',
      args: expect.objectContaining({ cli: 'claude', session: 's1' }),
    });
    expect(fixture.runner.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining(['--cli', 'claude', '--session', 's1']),
    );
  });

  it('treats an adapter ok:true result without JSON data as committed with no CLI fallback', async () => {
    const missingData = adapterFixture({ ok: true, data: undefined });
    const client = createAgentMbxClient(missingData.runner, missingData.rpc);
    expect(await client.send({ as: 'a', to: 'b', subject: 's', body: 'b' })).toMatchObject({
      ok: false,
      warning: expect.stringContaining('(exit 1)'),
    });
    expect(
      await client.send({
        as: 'a',
        to: 'b',
        subject: 's',
        body: 'b',
        idempotencyKey: 'same-key',
      }),
    ).toMatchObject({
      ok: false,
      warning: expect.stringContaining('(exit 1)'),
    });
    expect(await client.claim('worker', { cli: 'claude', session: 's1' })).toMatchObject({
      ok: false,
      warning: expect.stringContaining('(exit 1)'),
    });
    expect(missingData.runner).not.toHaveBeenCalled();
  });

  it('resolves relative project roots in holder and omits empty replyTo and session strings on RPC', async () => {
    const okFixture = adapterFixture({ ok: true, data: { identities: [] } });
    const client = createAgentMbxClient(okFixture.runner, okFixture.rpc);
    const relativeRoot = './relative-project';
    const expectedRoot = resolve(relativeRoot);

    expect(await client.holder('lead', relativeRoot)).toEqual({ ok: true, value: null });
    expect(okFixture.call).toHaveBeenLastCalledWith({
      verb: 'identity.list',
      args: { project: expectedRoot },
    });

    await client.send({
      as: 'a',
      to: 'b',
      subject: 's',
      body: 'b',
      replyTo: '',
      session: { cli: 'claude', session: '' },
    });
    const sendCall = okFixture.call.mock.calls.at(-1)?.[0];
    expect(sendCall).toEqual({
      verb: 'send',
      args: { as: 'a', to: 'b', kind: 'message', subject: 's', body: 'b', cli: 'claude' },
    });
    expect('reply_to' in (sendCall?.args ?? {})).toBe(false);
    expect('session' in (sendCall?.args ?? {})).toBe(false);

    await client.inbox('worker', { cli: 'claude', session: '' });
    const inboxCall = okFixture.call.mock.calls.at(-1)?.[0];
    expect(inboxCall).toEqual({ verb: 'inbox', args: { as: 'worker', cli: 'claude' } });
    expect('session' in (inboxCall?.args ?? {})).toBe(false);

    await client.status({ cli: 'claude', session: '' });
    const statusCall = okFixture.call.mock.calls.at(-1)?.[0];
    expect(statusCall).toEqual({ verb: 'status', args: { cli: 'claude' } });
    expect('session' in (statusCall?.args ?? {})).toBe(false);

    const fallback = adapterFixture(new MbxRpcTransportError('socket unavailable', false));
    await createAgentMbxClient(fallback.runner, fallback.rpc).holder('lead', relativeRoot);
    expect(fallback.runner).toHaveBeenCalledWith([
      'identity',
      'list',
      '--project',
      expectedRoot,
      '--json',
    ]);
  });

  it('closes an injected RPC transport through the adapter lifecycle', async () => {
    const fixture = adapterFixture({ ok: true, data: null });
    const close = vi.fn(async () => {});
    const client = createAgentMbxClient(fixture.runner, { ...fixture.rpc, close });
    await client.close?.();
    expect(close).toHaveBeenCalledOnce();
  });
});
