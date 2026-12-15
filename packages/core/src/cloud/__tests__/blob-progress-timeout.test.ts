/**
 * The vault blob fetch times out on a stall, not on a long transfer (T14977).
 *
 * A fixed 10-minute timeout over the whole transfer would abort a multi-GiB
 * snapshot on a slow uplink. These tests drive {@link progressTimeoutFetch}
 * against a real local HTTP server that trickles bytes: a transfer lasting many
 * idle windows completes while bytes move, a stall aborts after the idle window,
 * and the hard ceiling still bounds a transfer that never stops progressing.
 *
 * @task T14977
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { progressTimeoutFetch } from '../http.js';

const IDLE_MS = 150;
const TICK_MS = 40;
const CHUNKS = 20; // 20 x 40 ms = 800 ms, more than five idle windows

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let server: http.Server;
let base: string;

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    if (req.method === 'PUT') {
      let received = 0;
      try {
        for await (const chunk of req) received += (chunk as Buffer).length;
      } catch {
        return; // the client aborted a stalled upload
      }
      res.end(String(received));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    const chunks = req.url === '/stall' ? 2 : CHUNKS;
    for (let i = 0; i < chunks; i++) {
      if (res.destroyed) return;
      res.write(Buffer.alloc(1024, i));
      await sleep(TICK_MS);
    }
    if (req.url === '/stall') return; // never ends: the connection just goes quiet
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const fetchOf = (maxMs = 60_000) =>
  progressTimeoutFetch((i, init) => globalThis.fetch(i, init), { idleMs: IDLE_MS, maxMs });

/** A request body that sends `chunks` 1 KiB chunks, one every TICK_MS, then ends or stalls. */
function slowBody(chunks: number, stallAfter = false): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (i === chunks) {
        if (stallAfter) return new Promise<void>(() => {});
        ctl.close();
        return;
      }
      await sleep(TICK_MS);
      i++;
      ctl.enqueue(new Uint8Array(1024));
    },
  });
}

describe('progressTimeoutFetch (T14977)', () => {
  it('lets a slow download that keeps moving outlast many idle windows', async () => {
    const started = Date.now();
    const res = await fetchOf()(`${base}/slow`);
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.length).toBe(CHUNKS * 1024);
    expect(Date.now() - started).toBeGreaterThan(IDLE_MS * 4);
  });

  it('aborts a download that stops sending bytes', async () => {
    const res = await fetchOf()(`${base}/stall`);
    const started = Date.now();
    await expect(res.arrayBuffer()).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(Date.now() - started).toBeLessThan(IDLE_MS * 10);
  });

  it('lets a slow upload that keeps moving outlast many idle windows', async () => {
    const started = Date.now();
    const res = await fetchOf()(`${base}/up`, {
      method: 'PUT',
      body: slowBody(CHUNKS),
      duplex: 'half',
    });
    expect(await res.text()).toBe(String(CHUNKS * 1024));
    expect(Date.now() - started).toBeGreaterThan(IDLE_MS * 4);
  });

  it('aborts an upload whose body stops moving', async () => {
    await expect(
      fetchOf()(`${base}/up`, { method: 'PUT', body: slowBody(2, true), duplex: 'half' }),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('still aborts a steadily progressing transfer at the hard ceiling', async () => {
    const res = await fetchOf(IDLE_MS * 2)(`${base}/slow`);
    await expect(res.arrayBuffer()).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('honours an abort signal the caller passes', async () => {
    const abort = new AbortController();
    const res = await fetchOf()(`${base}/slow`, { signal: abort.signal });
    abort.abort(new Error('caller quit'));
    await expect(res.arrayBuffer()).rejects.toThrow('caller quit');
  });
});
