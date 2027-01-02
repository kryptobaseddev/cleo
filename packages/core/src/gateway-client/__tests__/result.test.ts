import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createCleoClient } from '../index.js';
import { gatewayResult, OTHER_PROJECT_CODE } from '../result.js';

let server: Server | undefined;

/** Asks a real server on a free port, through the generated client. */
async function ask(listener: RequestListener) {
  const running = createServer(listener);
  server = running;
  await new Promise<void>((done) => running.listen(0, '127.0.0.1', done));
  const { port } = running.address() as AddressInfo;
  return call(port);
}
const call = (port: number) =>
  gatewayResult(
    createCleoClient({ baseUrl: `http://127.0.0.1:${port}` }).tasks.list({ body: { limit: 1 } }),
  );
const answer =
  (status: number, body: string): RequestListener =>
  (_req, res) =>
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(body);

describe('gatewayResult (T16144)', () => {
  afterEach(async () => {
    const running = server;
    server = undefined;
    running?.closeAllConnections();
    if (running) await new Promise((done) => running.close(done));
  });

  it('gives the data of a success', async () => {
    const body = JSON.stringify({ success: true, data: { tasks: [] }, meta: {} });
    expect(await ask(answer(200, body))).toEqual({ kind: 'ok', data: { tasks: [] } });
  });

  it('never takes a refusal for success, whatever its status and body', async () => {
    const refusal = JSON.stringify({ success: false, error: { code: 'E_X', message: 'no' } });
    for (const status of [200, 401, 404, 500]) {
      expect(await ask(answer(status, refusal)), String(status)).toEqual({
        kind: 'failed',
        message: 'no',
      });
      server?.close();
    }
    for (const body of ['', 'not json', '{}']) {
      expect(await ask(answer(502, body)), body).toEqual({
        kind: 'failed',
        message: 'The daemon gave no usable answer (status 502)',
      });
      server?.close();
    }
    expect(await ask(answer(200, 'not json'))).toMatchObject({ kind: 'failed' });
  });

  it('takes nothing but an envelope that says so for success', async () => {
    const html: RequestListener = (_req, res) =>
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><p>Hello</p>');
    for (const [name, listener] of [
      ['{}', answer(200, '{}')],
      ['null', answer(200, 'null')],
      ['success as text', answer(200, '{"success":"true"}')],
      ['empty', answer(200, '')],
      ['no content', (_req, res) => res.writeHead(204).end()],
      ['HTML', html],
    ] satisfies [string, RequestListener][]) {
      expect(await ask(listener), name).toMatchObject({ kind: 'failed' });
      server?.close();
    }
  });

  it('takes a daemon of another project for none', async () => {
    const refusal = { success: false, error: { code: OTHER_PROJECT_CODE, message: 'other' } };
    expect(await ask(answer(409, JSON.stringify(refusal)))).toEqual({
      kind: 'unreachable',
      reason: 'other',
    });
  });

  it('tells a daemon that is down from a connection that broke at work', async () => {
    const broke = await ask((req) => req.socket.destroy());
    expect(broke).toMatchObject({ kind: 'failed' });
    expect(broke).toHaveProperty('message', expect.stringContaining('may have been made'));
    const { port } = server?.address() as AddressInfo;
    await new Promise((done) => server?.close(done));
    server = undefined;
    expect(await call(port)).toEqual({ kind: 'unreachable' });
  });
});
