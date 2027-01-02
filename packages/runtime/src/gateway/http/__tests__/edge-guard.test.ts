/**
 * Who may call the HTTP gateway (T16144): the token holder, from this machine,
 * and no web page.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refuseOtherProject } from '../edge-guard.js';
import { type HttpServerHandle, startHttpServer } from '../listen.js';
import { __setWsPtyTestHooks } from '../ws-pty.js';

const TOKEN = 'test-token';
const auth = { authorization: `Bearer ${TOKEN}` };
let server: HttpServerHandle;
let calls: DispatchRequest[];

const handler = {
  handle: (req: DispatchRequest): Promise<DispatchResponse> => {
    calls.push(req);
    return Promise.resolve({
      meta: {
        gateway: req.gateway,
        domain: req.domain,
        operation: req.operation,
        timestamp: '2026-12-28T00:00:00.000Z',
        duration_ms: 0,
        source: req.source,
        requestId: req.requestId,
      },
      success: true,
      data: {},
    });
  },
};

const send = (
  headers: Record<string, string>,
  path = '/v1/docs/add',
  method = 'POST',
): Promise<{ status: number; code: string | undefined }> =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.port, method, path, headers }, (res) => {
      let text = '';
      res.on('data', (chunk) => {
        text += chunk;
      });
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, code: JSON.parse(text).error?.code }),
      );
    });
    req.on('error', reject);
    req.end(method === 'POST' ? '{"ownerId":"T1","file":"notes.md"}' : undefined);
  });

describe('HTTP gateway edge (T16144)', () => {
  beforeEach(async () => {
    calls = [];
    server = await startHttpServer(handler, { port: 0, token: TOKEN });
  });
  afterEach(() => server.close());

  it('refuses a request without the token, or with another one', async () => {
    for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: TOKEN }])
      expect(await send(headers)).toEqual({ status: 401, code: 'E_HTTP_UNAUTHENTICATED' });
    expect(await send({}, '/v1/orchestrate/events', 'GET')).toMatchObject({ status: 401 });
    // An unknown route says nothing more than a known one.
    expect(await send({}, '/v1/no/such')).toMatchObject({ status: 401 });
    expect(calls).toEqual([]);
    expect(await send(auth)).toMatchObject({ status: 200 });
    expect(calls).toHaveLength(1);
  });

  it('refuses a page of another site, even with the token', async () => {
    for (const origin of ['https://foreign.example', 'null', 'http://127.0.0.1:1'])
      expect(await send({ ...auth, origin, 'content-type': 'text/plain' })).toEqual({
        status: 403,
        code: 'E_HTTP_ORIGIN_REFUSED',
      });
    expect(calls).toEqual([]);
    expect(await send({ ...auth, origin: `http://127.0.0.1:${server.port}` })).toMatchObject({
      status: 200,
    });
  });

  it('refuses a domain that was pointed at this machine, also for the health probe', async () => {
    const host = `foreign.example:${server.port}`;
    const rebound = { ...auth, host, origin: `http://${host}` };
    const refused = { status: 403, code: 'E_HTTP_HOST_REFUSED' };
    expect(await send(rebound)).toEqual(refused);
    expect(await send(rebound, '/v1/health', 'GET')).toEqual(refused);
    expect(calls).toEqual([]);
    expect(await send({ ...auth, host: `localhost:${server.port}` })).toMatchObject({
      status: 200,
    });
    expect(await send({ ...auth, host: `[::1]:${server.port}` })).toMatchObject({ status: 200 });
  });

  it('refuses a caller that means another project, before any handler', async () => {
    const [own, other] = [0, 1].map(() => mkdtempSync(join(tmpdir(), 'cleo-edge-é-')));
    vi.stubEnv('CLEO_ROOT', own);
    const project = (root = '') => ({ ...auth, 'x-cleo-project': encodeURIComponent(root) });
    try {
      const refused = { status: 409, code: 'E_HTTP_OTHER_PROJECT' };
      for (const headers of [project(other), project(), { ...auth, 'x-cleo-project': '%' }]) {
        expect(await send(headers)).toEqual(refused);
        expect(await send(headers, '/v1/tasks/subscribe', 'GET')).toEqual(refused);
      }
      expect(calls).toEqual([]);
      expect(refuseOtherProject({ headers: project(other) })?.message).toContain(
        `(process ${process.pid}) works on`,
      );
      // Without the token it learns nothing about the project.
      expect(await send({ 'x-cleo-project': 'x' })).toMatchObject({ status: 401 });
      expect(await send(project(own))).toMatchObject({ status: 200 });
      // A disk that ignores letter case has one folder under both spellings.
      const upper = join(tmpdir(), basename(own ?? '').toUpperCase());
      expect(await send(project(upper))).toMatchObject({ status: existsSync(upper) ? 200 : 409 });
      expect(await send(auth)).toMatchObject({ status: 200 });
    } finally {
      vi.unstubAllEnvs();
      for (const dir of [own, other]) rmSync(dir ?? '', { recursive: true, force: true });
    }
  });

  it('answers the health probe without a token', async () => {
    expect(await send({}, '/v1/health', 'GET')).toMatchObject({ status: 200 });
  });

  it('reads the stored token again once when another one is sent', async () => {
    let stored: string | undefined = TOKEN;
    let reads = 0;
    const rereadToken = (): string | undefined => {
      reads += 1;
      return stored;
    };
    const other = await startHttpServer(handler, { port: 0, token: TOKEN, rereadToken });
    const ask = async (token: string): Promise<number> =>
      (
        await fetch(`http://127.0.0.1:${other.port}/v1/docs/add`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
          body: '{}',
        })
      ).status;
    try {
      expect(await ask(TOKEN)).toBe(200);
      expect(reads).toBe(0);
      expect(await ask('wrong')).toBe(401);
      expect(reads).toBe(1);
      // A second daemon that could not take the port has replaced the file.
      stored = 'replaced';
      expect(await ask('replaced')).toBe(200);
      expect(await ask(TOKEN)).toBe(401);
      // A file that is gone does not open the gateway.
      stored = undefined;
      expect(await ask('wrong')).toBe(401);
      expect(await ask('')).toBe(401);
      expect(await ask('replaced')).toBe(200);
    } finally {
      await other.close();
    }
  });

  it('tells a person what to do about a missing or an old token', async () => {
    const text = async (headers: Record<string, string>): Promise<string> =>
      (
        await fetch(`http://127.0.0.1:${server.port}/v1/docs/add`, { method: 'POST', headers })
      ).text();
    expect(await text({})).toContain('Update CLEO on this machine and restart the daemon');
    expect(await text({ authorization: 'Bearer old' })).toContain('Restart the daemon');
  });

  it('asks a terminal for the token, the host and the origin as well', async () => {
    const terminal = await startHttpServer(handler, {
      port: 0,
      token: TOKEN,
      wsPty: { token: '' },
    });
    const upgrade = (headers: Record<string, string>): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = request({
          host: '127.0.0.1',
          port: terminal.port,
          path: '/v1/terminal/pty',
          headers: {
            connection: 'Upgrade',
            upgrade: 'websocket',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
            ...headers,
          },
        });
        req.on('response', (res) => resolve(res.resume().statusCode ?? 0));
        req.on('upgrade', (res, socket) => {
          socket.destroy();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end();
      });
    // Without a terminal behind it, an accepted upgrade closes again at once.
    __setWsPtyTestHooks({ importer: () => Promise.reject(new Error('absent')) });
    try {
      expect(await upgrade({})).toBe(401);
      expect(await upgrade({ ...auth, host: 'foreign.example' })).toBe(403);
      expect(await upgrade({ ...auth, origin: 'https://foreign.example' })).toBe(403);
      expect(await upgrade(auth)).toBe(101);
    } finally {
      __setWsPtyTestHooks();
      await terminal.close();
    }
  });

  it('does not start with an empty token', () => {
    expect(() => startHttpServer(handler, { port: 0, token: '' })).toThrow(TypeError);
  });
});
