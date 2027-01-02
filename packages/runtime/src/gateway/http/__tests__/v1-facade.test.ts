/**
 * `/v1` REST facade tests (T11919 · M5 · AC1+AC4+AC5).
 *
 * Asserts the versioned REST facade the daemon serves in front of the existing
 * gateway dispatch:
 *
 *  1. {@link parseHttpRoute} accepts `POST /v1/<domain>/<operation>` (gateway
 *     INFERRED from the registry — `tasks/show` → query, `tasks/projection.repair`
 *     → mutate), keeps the legacy `/<gateway>/<domain>/<operation>` form, and
 *     recognizes `GET /v1/health`.
 *  2. The 405 (bad method) / 404 (unroutable + unknown operation) edge errors
 *     are preserved as LAFS-shaped envelopes (AC5).
 *  3. An in-process {@link startHttpServer} boot on an EPHEMERAL port round-trips
 *     one operation through `/v1/tasks/show` returning a valid LAFS envelope, and
 *     `GET /v1/health` returns a `200` health envelope (AC4).
 *
 * General routing checks echo requests. The tasks.tree regression also exercises
 * the generated client, dispatcher and a real project store in-process.
 *
 * @task T11919
 * @epic T11769
 * @saga T10400
 */

import { request } from 'node:http';
import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import { tasksTreeResultSchema } from '@cleocode/contracts/workgraph.js';
import { generateOpenApi } from '@cleocode/core';
import { createCleoClient } from '@cleocode/core/gateway-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGatewayHandler, type GatewayHandler } from '../../index.js';
import { parseHttpRoute, startHttpServer } from '../listen.js';

/** The gateway token of these tests (T16144). */
const TOKEN = 'test-token';

/** A fake gateway handler that records each request and echoes a success envelope. */
function fakeHandler(): { handler: GatewayHandler; calls: DispatchRequest[] } {
  const calls: DispatchRequest[] = [];
  const handler: GatewayHandler = {
    handle(req: DispatchRequest): Promise<DispatchResponse> {
      calls.push(req);
      return Promise.resolve({
        meta: {
          gateway: req.gateway,
          domain: req.domain,
          operation: req.operation,
          timestamp: '2026-06-09T00:00:00.000Z',
          duration_ms: 1,
          source: req.source,
          requestId: req.requestId,
        },
        success: true,
        data: { echoed: true, params: req.params ?? null },
      });
    },
  };
  return { handler, calls };
}

/** Issue one HTTP request in-process and resolve the parsed JSON body + status. */
function httpRoundTrip(
  port: number,
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; body: DispatchResponse }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          ...(payload !== undefined && {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          }),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as DispatchResponse });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe('T11919 parseHttpRoute — /v1 facade (AC1)', () => {
  it('accepts POST /v1/<domain>/<operation> and INFERS the query gateway from the registry', () => {
    const route = parseHttpRoute('POST', '/v1/tasks/show');
    expect(route).toEqual({
      ok: true,
      kind: 'unary',
      gateway: 'query',
      domain: 'tasks',
      operation: 'show',
    });
  });

  it('infers the mutate gateway for a write operation', () => {
    const route = parseHttpRoute('POST', '/v1/tasks/projection.repair');
    expect(route.ok).toBe(true);
    if (route.ok && route.kind === 'unary') expect(route.gateway).toBe('mutate');
  });

  it('retains the legacy POST /<gateway>/<domain>/<operation> form', () => {
    const route = parseHttpRoute('POST', '/query/tasks/show');
    expect(route).toEqual({
      ok: true,
      kind: 'unary',
      gateway: 'query',
      domain: 'tasks',
      operation: 'show',
    });
  });

  it('recognizes GET /v1/health as a liveness probe', () => {
    expect(parseHttpRoute('GET', '/v1/health')).toEqual({ ok: true, kind: 'health' });
  });

  it('404s an unknown /v1 operation (registry has no match)', () => {
    const route = parseHttpRoute('POST', '/v1/tasks/nope-not-real');
    expect(route.ok).toBe(false);
    if (!route.ok) expect(route.status).toBe(404);
  });

  it('405s a non-POST/GET method (AC5)', () => {
    const route = parseHttpRoute('DELETE', '/v1/tasks/show');
    expect(route.ok).toBe(false);
    if (!route.ok) expect(route.status).toBe(405);
  });

  it('405s an unrecognized GET (streaming seam preserved for T11921/T11922)', () => {
    const route = parseHttpRoute('GET', '/v1/tasks/show');
    expect(route.ok).toBe(false);
    if (!route.ok) expect(route.status).toBe(405);
  });

  it('404s a path that resolves to neither vocabulary', () => {
    const route = parseHttpRoute('POST', '/totally/unknown');
    expect(route.ok).toBe(false);
    if (!route.ok) expect(route.status).toBe(404);
  });
});

it('resolves every generated POST path to its registered operation and gateway', () => {
  for (const [path, { post }] of Object.entries(generateOpenApi().paths)) {
    const [gateway, domain, ...op] = post.operationId.split('.');
    expect(parseHttpRoute('POST', path), path).toEqual({
      ok: true,
      kind: 'unary',
      gateway,
      domain,
      operation: op.join('.'),
    });
  }
  for (const path of ['/v1/tasks/tree/query/2', '/v1/tasks/tree/mutate', '/v1/tasks/tree/query']) {
    expect(parseHttpRoute('POST', path)).toMatchObject({ ok: false, status: 404 });
  }
});

it('tasks.tree production HTTP roundtrip reads a scoped page through both client names', async () => {
  const { TasksHandler } = await import('../../../../../cleo/src/dispatch/domains/tasks.js');
  const { withContainmentFixture } = await import(
    '../../../../../cleo/src/dispatch/domains/__tests__/helpers/containment-fixture.js'
  );
  await withContainmentFixture(async () => {
    const gateway = createGatewayHandler({ handlers: new Map([['tasks', new TasksHandler()]]) });
    const server = await startHttpServer(gateway, { port: 0, token: TOKEN });
    try {
      const client = createCleoClient({
        baseUrl: 'http://127.0.0.1:' + server.port,
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      const body = { rootId: 'T100', maxDepth: 1, limit: 1 };
      const first = await client.tasks.tree({ body });
      expect(first.response.status).toBe(200);
      expect(new URL(first.request.url).pathname).toBe('/v1/tasks/tree');
      const page = tasksTreeResultSchema.parse(first.data?.data);
      expect(page).toMatchObject({
        rootId: 'T100',
        nodes: [{ id: 'T101', depth: 1 }],
        pageInfo: { hasMore: true },
      });
      const next = await client.tasks.tree2({
        body: { ...body, cursor: page.pageInfo.nextCursor },
      });
      expect(new URL(next.request.url).pathname).toBe('/v1/tasks/tree');
      expect(tasksTreeResultSchema.parse(next.data?.data)).toMatchObject({
        rootId: 'T100',
        nodes: [{ id: 'T102', depth: 1 }],
        pageInfo: { hasMore: false },
      });
    } finally {
      await server.close();
    }
  });
});

it('a decision POSTed to the daemon never records the session or agent that started it (T15597)', async () => {
  const { MemoryHandler } = await import('../../../../../cleo/src/dispatch/domains/memory.js');
  const { withContainmentFixture } = await import(
    '../../../../../cleo/src/dispatch/domains/__tests__/helpers/containment-fixture.js'
  );
  const { memoryDecisionGet, memoryDecisionStore } = await import(
    '@cleocode/core/memory/engine-compat'
  );
  const { getTaskAccessor } = await import('@cleocode/core/store/data-accessor');
  await withContainmentFixture(async (root) => {
    const sessionId = 'ses_20261223000000_a1b2c3';
    const now = new Date().toISOString();
    await (await getTaskAccessor(root)).upsertSingleSession({
      id: sessionId,
      name: 'daemon-starter',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: now,
      lastActivity: now,
    });
    vi.stubEnv('CLEO_SESSION_ID', sessionId);
    vi.stubEnv('CLEO_AGENT_ID', 'open-goal-decider');
    const recorderOf = async (id: string) => {
      const got = await memoryDecisionGet({ id }, root);
      return got.success ? got.data.recorder : got.error;
    };
    // The daemon's own call is credited to it, so the environment is live here.
    const own = await memoryDecisionStore({ decision: 'Use pnpm', rationale: 'One tool' }, root);
    if (!own.success) throw new Error(own.error.message);
    expect(await recorderOf((own.data as { id: string }).id)).toEqual({
      sessionId,
      agentId: 'open-goal-decider',
    });

    const gateway = createGatewayHandler({ handlers: new Map([['memory', new MemoryHandler()]]) });
    const server = await startHttpServer(gateway, { port: 0, token: TOKEN });
    try {
      const { status, body } = await httpRoundTrip(
        server.port,
        'POST',
        '/v1/memory/decision.store',
        { decision: 'Use SQLite', rationale: 'One file' },
      );
      expect(status).toBe(200);
      expect(await recorderOf((body.data as { id: string }).id)).toEqual({
        sessionId: null,
        agentId: null,
      });
    } finally {
      await server.close();
    }
  });
});

describe('T11919 in-process /v1 round-trip (AC4)', () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  it('boots on an ephemeral port and round-trips POST /v1/tasks/show → a valid LAFS envelope', async () => {
    const { handler, calls } = fakeHandler();
    const server = await startHttpServer(handler, { port: 0, token: TOKEN });
    closers.push(() => server.close());
    expect(typeof server.port).toBe('number');
    expect(server.port).toBeGreaterThan(0);

    const { status, body } = await httpRoundTrip(server.port, 'POST', '/v1/tasks/show', {
      taskId: 'T1',
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.meta.source).toBe('http');
    expect(body.meta.domain).toBe('tasks');
    expect(body.meta.operation).toBe('show');
    // The gateway was inferred (client did not name query/mutate).
    const httpCall = calls.find((c) => c.source === 'http');
    expect(httpCall?.gateway).toBe('query');
    expect(httpCall?.params).toEqual({ taskId: 'T1' });
  });

  it('serves GET /v1/health with a 200 health envelope (AC4)', async () => {
    const { handler } = fakeHandler();
    const server = await startHttpServer(handler, { port: 0, token: TOKEN });
    closers.push(() => server.close());

    const { status, body } = await httpRoundTrip(server.port, 'GET', '/v1/health');
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.meta.operation).toBe('health');
  });

  it('preserves a 404 over the wire for an unknown /v1 operation (AC5)', async () => {
    const { handler } = fakeHandler();
    const server = await startHttpServer(handler, { port: 0, token: TOKEN });
    closers.push(() => server.close());

    const { status, body } = await httpRoundTrip(server.port, 'POST', '/v1/tasks/nope', {});
    expect(status).toBe(404);
    expect(body.success).toBe(false);
    expect(body.error?.code).toBe('E_HTTP_NOT_FOUND');
  });
});
