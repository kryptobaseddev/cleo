/**
 * A vault snapshot over 4 GiB round-trips through the journal client (T14977).
 *
 * Axiom's `cleo cloud push` died with ERR_FS_FILE_TOO_LARGE: the checkpoint
 * bundle was read whole (`fs.readFileSync`), which Node caps at 2 GiB. The push
 * now seals the bundle file to a file and uploads it as a stream; the restore
 * downloads, hashes and decrypts it chunk by chunk into a file. This test pushes
 * a sparse bundle just over 4 GiB (past both the 2^31 and 2^32 byte marks)
 * through the real seal, hash, upload, download, verify and decrypt code, over
 * the vault's progress-timeout blob fetch, against a file-backed fake blob
 * store, and checks the restored bytes and that the process RSS stayed far
 * below the bundle.
 *
 * Disk: the bundle is sparse, the fake store hard-links the sealed upload it
 * has just read and hashed instead of writing a copy, and the restore writes
 * into a FIFO whose reader hashes it, so the only 4 GiB written is the sealed
 * file the push itself stages. It needs about 5 GiB free in the temp directory
 * and skips, saying so, without it (and on Windows, which has no mkfifo).
 *
 * @task T14977
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { Checkpoint, CreateCheckpointRequest } from '@cleocode/contracts/cloud';
import { afterAll, describe, expect, it } from 'vitest';
import { generateEd25519, randomKey } from '../crypto.js';
import { Http, progressTimeoutFetch } from '../http.js';
import { Journal } from '../journal.js';

const streamId = 'project:0192f1c2-7d3e-7abc-8def-0123456789ab';
const replicaId = '0192f1c2-7d3e-7abc-8def-0000000000a1';
const deviceId = '0192f1c2-7d3e-4abc-8def-0000000000a0';

const BUNDLE_BYTES = 4 * 1024 ** 3 + 64 * 1024 ** 2;
const NEEDED_FREE_BYTES = 5 * 1024 ** 3;
/** A whole-file Buffer would add the bundle's size; streaming adds a few chunks. */
const RSS_GROWTH_LIMIT = 512 * 1024 ** 2;

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cleo-checkpoint-stream-'));
const stat = fs.statfsSync(work);
const freeBytes = stat.bavail * stat.bsize;
const runnable = freeBytes >= NEEDED_FREE_BYTES && process.platform !== 'win32';

afterAll(() => fs.rmSync(work, { recursive: true, force: true }));

async function sha256OfFile(file: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of fs.createReadStream(file)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

/** Sample RSS while `run` works; returns its result and the peak growth over the start. */
async function peakRssGrowth<T>(run: () => Promise<T>): Promise<{ value: T; growth: number }> {
  const start = process.memoryUsage().rss;
  let peak = start;
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().rss);
  }, 20);
  try {
    const value = await run();
    peak = Math.max(peak, process.memoryUsage().rss);
    return { value, growth: peak - start };
  } finally {
    clearInterval(timer);
  }
}

/**
 * A fake Nexus whose blob store keeps every blob as a file, never in memory. An upload is read in
 * full and hashed against the presigned sha256; the stored copy is then a hard link to the
 * `sealedPath` the push staged (the bytes just read), so the test writes 4 GiB once, not twice.
 */
function fakeNexus(sealedPath: string) {
  const checkpoints: Checkpoint[] = [];
  const blobDir = path.join(work, 'blobs');
  fs.mkdirSync(blobDir);
  const blobFile = (sha: string) => path.join(blobDir, sha);
  const answer = (data: unknown) =>
    new Response(JSON.stringify({ success: true, data, meta: { requestId: 'r' } }));
  const http = new Http({
    baseUrl: 'https://nexus.test',
    token: 't',
    maxAttempts: 1,
    fetch: async (input, init) => {
      const p = input.replace('https://nexus.test', '');
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      if (method === 'POST' && p === '/v1/blobs/presign') {
        return answer({
          alreadyPresent: false,
          uploadUrl: `https://blob.test/${body.sha256}`,
          uploadHeaders: {},
          expiresAt: null,
        });
      }
      const complete = /^\/v1\/blobs\/([0-9a-f]{64})\/complete$/.exec(p);
      if (method === 'POST' && complete) return answer({ sha256: complete[1], verified: true });
      if (method === 'POST' && p.endsWith('/checkpoints')) {
        const b = body as CreateCheckpointRequest;
        const cp = { ...b, streamId, endorsements: [], createdAt: new Date().toISOString() };
        checkpoints.unshift(cp);
        return answer({ checkpoint: cp });
      }
      if (p.endsWith('/checkpoints')) return answer({ checkpoints });
      const dl = /\/checkpoints\/([0-9a-f-]+)\/download$/.exec(p);
      const cp = dl ? checkpoints.find((c) => c.checkpointId === dl[1]) : undefined;
      if (cp) {
        return answer({
          url: `https://blob.test/${cp.blobSha256}`,
          sha256: cp.blobSha256,
          sizeBytes: cp.sizeBytes,
          expiresInSeconds: 300,
        });
      }
      return new Response(
        JSON.stringify({
          success: false,
          error: { code: 'E_NOT_FOUND', message: `unrouted ${method} ${p}`, requestId: 'r' },
        }),
        { status: 404 },
      );
    },
  });
  const uploads: { contentLength: string | null }[] = [];
  const blobFetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const file = blobFile(url.replace('https://blob.test/', ''));
    if (init?.method === 'PUT') {
      uploads.push({ contentLength: new Headers(init.headers).get('content-length') });
      if (!(init.body instanceof ReadableStream)) throw new Error('upload body is not a stream');
      const hash = createHash('sha256');
      for await (const chunk of Readable.fromWeb(init.body as WebReadableStream<Uint8Array>)) {
        hash.update(chunk as Buffer);
      }
      if (`https://blob.test/${hash.digest('hex')}` !== url)
        return new Response(null, { status: 400 });
      fs.linkSync(sealedPath, file);
      return new Response(null, { status: 200 });
    }
    const size = fs.statSync(file).size;
    return new Response(Readable.toWeb(fs.createReadStream(file)) as ReadableStream<Uint8Array>, {
      headers: { 'content-length': String(size) },
    });
  };
  return { http, blobFetch, uploads, blobFile };
}

describe('a vault snapshot over 4 GiB (T14977)', () => {
  it.skipIf(!runnable)(
    `pushes and restores a ${BUNDLE_BYTES}-byte bundle as a stream with bounded RSS (skipped below ${NEEDED_FREE_BYTES} free bytes or on Windows; ${freeBytes} free)`,
    async () => {
      const signing = generateEd25519();
      const bundlePath = path.join(work, 'snapshot.cleobundle.tar.gz');
      const nexus = fakeNexus(`${bundlePath}.sealed`);
      const journal = new Journal({
        http: nexus.http,
        streamId,
        replicaId,
        deviceId,
        signing,
        key: randomKey(),
        // The vault's blob fetch: idle timeout and hard ceiling over a multi-GiB stream.
        fetch: progressTimeoutFetch(nexus.blobFetch, {
          idleMs: 60_000,
          maxMs: 15 * 60_000,
          opaqueMinMs: 60_000,
          opaqueMinBytesPerSec: 64 * 1024,
        }),
      });
      const trusted = new Map([[deviceId, signing.publicKey]]);

      // A sparse file: over 4 GiB of plaintext that takes no disk, with a marked tail.
      fs.closeSync(fs.openSync(bundlePath, 'w'));
      fs.truncateSync(bundlePath, BUNDLE_BYTES - 4);
      fs.appendFileSync(bundlePath, 'tail');
      expect(fs.statSync(bundlePath).size).toBeGreaterThan(2 ** 32);

      const pushed = await peakRssGrowth(() =>
        journal.pushCheckpoint({
          bundlePath,
          manifest: { schemaVersion: 1, tables: {} },
          cursor: { after: 0, knowsAllReplicas: true, replicas: {} },
          parentCheckpointId: null,
        }),
      );
      const cp = pushed.value;
      expect(cp.sizeBytes).toBeGreaterThan(BUNDLE_BYTES);
      expect(nexus.uploads).toEqual([{ contentLength: String(cp.sizeBytes) }]);
      expect(fs.statSync(nexus.blobFile(cp.blobSha256)).size).toBe(cp.sizeBytes);
      expect(pushed.growth).toBeLessThan(RSS_GROWTH_LIMIT);

      // Restore into a FIFO: the restore writes its file as usual, the reader hashes the bytes.
      const restoredPath = path.join(work, 'restored.fifo');
      execFileSync('mkfifo', [restoredPath]);
      const read = sha256OfFile(restoredPath);
      const restored = await peakRssGrowth(() =>
        journal.restoreCheckpointTo(cp.checkpointId, trusted, restoredPath),
      );
      expect(restored.value.checkpoint.checkpointId).toBe(cp.checkpointId);
      expect(restored.growth).toBeLessThan(RSS_GROWTH_LIMIT);
      expect(await read).toEqual(await sha256OfFile(bundlePath));
      expect((await read).bytes).toBe(BUNDLE_BYTES);
    },
    15 * 60_000,
  );
});
