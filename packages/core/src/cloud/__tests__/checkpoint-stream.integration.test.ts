/**
 * A vault snapshot over 2 GiB round-trips through the journal client (T14977).
 *
 * Axiom's `cleo cloud push` died with ERR_FS_FILE_TOO_LARGE: the checkpoint
 * bundle was read whole (`fs.readFileSync`), which Node caps at 2 GiB. The push
 * now seals the bundle file to a file and uploads it as a stream; the restore
 * downloads, hashes and decrypts it chunk by chunk into a file. This test pushes
 * a sparse bundle just over 2 GiB through a file-backed fake blob store, restores
 * it, and checks the bytes and that the process RSS stayed far below the bundle.
 *
 * It needs about 5 GiB of free disk in the temp directory (the sealed upload,
 * the stored blob and the restored bundle) and skips, saying so, without it.
 *
 * @task T14977
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { Checkpoint, CreateCheckpointRequest } from '@cleocode/contracts/cloud';
import { afterAll, describe, expect, it } from 'vitest';
import { generateEd25519, randomKey } from '../crypto.js';
import { Http } from '../http.js';
import { Journal } from '../journal.js';

const streamId = 'project:0192f1c2-7d3e-7abc-8def-0123456789ab';
const replicaId = '0192f1c2-7d3e-7abc-8def-0000000000a1';
const deviceId = '0192f1c2-7d3e-4abc-8def-0000000000a0';

const BUNDLE_BYTES = 2 * 1024 ** 3 + 64 * 1024 ** 2;
const NEEDED_FREE_BYTES = 5 * 1024 ** 3 + 512 * 1024 ** 2;
/** A whole-file Buffer would add the bundle's size; streaming adds a few chunks. */
const RSS_GROWTH_LIMIT = 512 * 1024 ** 2;

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cleo-checkpoint-stream-'));
const stat = fs.statfsSync(work);
const freeBytes = stat.bavail * stat.bsize;
const enoughDisk = freeBytes >= NEEDED_FREE_BYTES;

afterAll(() => fs.rmSync(work, { recursive: true, force: true }));

async function sha256OfFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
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

/** A fake Nexus whose blob store keeps every blob as a file, never in memory. */
function fakeNexus() {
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
      await pipeline(
        Readable.fromWeb(init.body as WebReadableStream<Uint8Array>),
        fs.createWriteStream(file),
      );
      return new Response(null, { status: 200 });
    }
    const size = fs.statSync(file).size;
    return new Response(Readable.toWeb(fs.createReadStream(file)) as ReadableStream<Uint8Array>, {
      headers: { 'content-length': String(size) },
    });
  };
  return { http, blobFetch, uploads, blobFile };
}

describe('a vault snapshot over 2 GiB (T14977)', () => {
  it.skipIf(!enoughDisk)(
    `pushes and restores a ${BUNDLE_BYTES}-byte bundle as a stream with bounded RSS (skipped below ${NEEDED_FREE_BYTES} free bytes; ${freeBytes} free)`,
    async () => {
      const signing = generateEd25519();
      const nexus = fakeNexus();
      const journal = new Journal({
        http: nexus.http,
        streamId,
        replicaId,
        deviceId,
        signing,
        key: randomKey(),
        fetch: nexus.blobFetch,
      });
      const trusted = new Map([[deviceId, signing.publicKey]]);

      // A sparse file: over 2 GiB of plaintext that takes no disk, with a marked tail.
      const bundlePath = path.join(work, 'snapshot.cleobundle.tar.gz');
      fs.closeSync(fs.openSync(bundlePath, 'w'));
      fs.truncateSync(bundlePath, BUNDLE_BYTES - 4);
      fs.appendFileSync(bundlePath, 'tail');
      expect(fs.statSync(bundlePath).size).toBeGreaterThan(2 ** 31);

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

      const restoredPath = path.join(work, 'restored.cleobundle.tar.gz');
      const restored = await peakRssGrowth(() =>
        journal.restoreCheckpointTo(cp.checkpointId, trusted, restoredPath),
      );
      expect(restored.value.checkpoint.checkpointId).toBe(cp.checkpointId);
      expect(restored.growth).toBeLessThan(RSS_GROWTH_LIMIT);
      expect(fs.statSync(restoredPath).size).toBe(BUNDLE_BYTES);
      expect(await sha256OfFile(restoredPath)).toBe(await sha256OfFile(bundlePath));
    },
    15 * 60_000,
  );
});
