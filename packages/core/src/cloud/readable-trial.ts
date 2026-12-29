/**
 * The trial of a project's readable sync (T16504; cleo-nexus contract
 * cloud-source-of-truth §6.6): upload the store, send the files its rows name,
 * and have the server compare. Nothing moves: the encrypted path stays in
 * charge, and a failed comparison changes nothing for local work.
 *
 * It can stop anywhere. The next run asks the server where the handshake
 * stands and goes on from the stored progress.
 *
 * Synthetic stores only ({@link requireSyntheticStore}). No command calls it.
 *
 * @task T16504
 * @module cloud/readable-trial
 */

import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ReadableSyncComparison } from '@cleocode/contracts';
import { type HandshakeBinding, READABLE_SYNC_LIMITS } from '@cleocode/contracts/readable-sync';
import {
  checkReadableStore,
  intendHandshake,
  ReadableStepError,
  recordComparison,
  takeServerState,
} from '../store/sync/readable-stream.js';
import type { SyncOpenOptions } from '../store/sync/replica.js';
import { canonicalJson } from '../store/sync/sealer-values.js';
import { requireSyntheticStore } from '../store/sync/synthetic-store.js';
import {
  filesStored,
  filesToSend,
  forgetFiles,
  forgetUnanswered,
  intendPage,
  type NamedFile,
  pageArrived,
  sentBefore,
} from '../store/sync/upload-progress.js';
import {
  readForUpload,
  type UploadPage,
  type UploadReading,
  type UploadReadOptions,
} from '../store/sync/upload-read.js';
import { sha256Hex } from './crypto.js';
import type { FetchLike } from './http.js';
import { type HandshakeCalls, syncRefusalOf } from './readable-sync.js';

const LIMITS = {
  /** Pages held in memory at once, at most 4 MiB each. A larger store is read again for the rest. */
  pagesPerReading: 16,
  /** Enough for 60 GiB. A busy or larger store goes on in the next run. */
  readingsPerRun: 1000,
};
/** Page numbers found used in one run. A lost answer explains one; more means that the server is wrong. */
const USED_NUMBERS_PER_RUN = 3;
/** Files offered in one call. Their links end after 15 minutes. */
const FILES_PER_OFFER = Math.min(20, READABLE_SYNC_LIMITS.files);

/** The store and the server of a trial. */
export interface TrialOptions {
  /** The project store, outside a transaction. */
  readonly db: DatabaseSync;
  /** Its file and how it is bound. */
  readonly open: SyncOpenOptions & { readonly scope: 'project' };
  readonly calls: HandshakeCalls;
  readonly streams: { readonly shared: string; readonly personal: string };
  readonly isMine: UploadReadOptions['isMine'];
  /** Sends the bytes of a file to its link. */
  readonly fetch: FetchLike;
  /** Tests shrink them. */
  readonly limits?: { readonly pagesPerReading: number; readonly readingsPerRun: number };
}

/** What a trial found. */
export interface TrialResult extends Pick<UploadReading, 'leftOut' | 'waiting'> {
  /** With the tables that differ, and those that name files the server lacks. */
  readonly comparison: ReadableSyncComparison;
  /** What the server could not compare. */
  readonly unchecked: readonly string[];
  /** Files that uploaded rows name and that did not arrive. */
  readonly files: ReadonlyArray<{
    readonly sha256: string;
    readonly why: 'not-on-this-device' | 'missing' | 'different';
  }>;
}

/** One running trial: every call checks first that the store is not a copy. */
interface Run extends TrialOptions {
  readonly both: readonly string[];
  readonly at: HandshakeBinding;
  ask<T>(call: () => Promise<T>): Promise<T>;
}

/**
 * Start or resume the trial of a project, up to its comparison.
 *
 * @param o - {@link TrialOptions}.
 * @returns The comparison, also when it does not match.
 * @throws {NotSyntheticStoreError} For a store the test harness did not mark.
 * @throws {ReadableStepError} When the project is not in a state for a trial,
 *   or another device runs one.
 * @throws {NexusError} When a call fails. The next run goes on.
 */
export async function runReadableTrial(o: TrialOptions): Promise<TrialResult> {
  const { db, open, calls } = o;
  requireSyntheticStore(db);
  const both = [o.streams.shared, o.streams.personal];
  const ask = <T>(call: () => Promise<T>): Promise<T> => {
    checkReadableStore(db, open);
    return call();
  };

  const replicaId = checkReadableStore(db, open);
  let look = await ask(() => calls.look(replicaId));
  let [shared] = takeServerState(db, both, look);
  const last = shared?.comparison;
  // Only what changed goes up again, so rows that differ need a new handshake. Missing files do not.
  const differs =
    last?.status === 'mismatch' && (last.differences.length > 0 || last.missingFiles.length === 0);
  if (shared?.state !== 'trial' || differs) {
    intendHandshake(db, both, 'trial', open);
    const { epoch } = look;
    await ask(() => calls.trial({ epoch, replicaId }));
    look = await ask(() => calls.look(replicaId));
    [shared] = takeServerState(db, both, look);
  }
  if (shared?.state !== 'trial' || shared.handshakeId === null)
    throw new ReadableStepError(o.streams.shared, 'upload', 'another device runs a trial');

  const at = { epoch: look.epoch, replicaId, handshakeId: shared.handshakeId };
  const run: Run = { ...o, both, at, ask };
  const { report, leftOut, waiting } = await sendPages(run);
  const files = await sendFiles(run);
  const found = await ask(() => calls.verify(at, null, report));
  const comparison: ReadableSyncComparison = {
    status: found.status,
    ...(found.proven === undefined ? {} : { proven: found.proven }),
    maySwitch: found.maySwitch,
    closedAt: null,
    differences: found.differences.map((d) => ({ ...d, what: d.what.join(', ') })),
    missingFiles: found.missingFiles.map(({ stream, table, count }) => ({ stream, table, count })),
  };
  if (comparison.missingFiles.length > 0) forgetFiles(db, at);
  recordComparison(db, both, at.handshakeId, comparison);
  return { comparison, unchecked: found.unchecked, files, leftOut, waiting };
}

/** Send what the server does not have, until one reading fits what was sent. */
async function sendPages(run: Run): Promise<UploadReading> {
  const { db, at, both, streams, calls, ask } = run;
  const { pagesPerReading, readingsPerRun } = run.limits ?? LIMITS;
  let used = 0;
  for (let readings = 0; readings < readingsPerRun; readings++) {
    forgetUnanswered(db, at);
    const before = sentBefore(db, at);
    const pages: UploadPage[] = [];
    let whole = true;
    const reading = readForUpload(db, {
      scope: 'project',
      replica: at.replicaId,
      streams: { 'portable-project': streams.shared, 'portable-personal': streams.personal },
      isMine: run.isMine,
      before,
      onPage: (page) => {
        if (pages.length < pagesPerReading) pages.push(page);
        else whole = false;
      },
    });
    for (const [i, page] of pages.entries()) {
      const n = before.pages + i;
      const sha256 = sha256Hex(Buffer.from(canonicalJson(page.items), 'utf8'));
      intendPage(db, at, both, n, sha256, page);
      try {
        await ask(() => calls.page(at, n, page.stream, page.items));
      } catch (err) {
        if (syncRefusalOf(err)?.reason !== 'page-number-used') throw err;
        if (++used > USED_NUMBERS_PER_RUN) throw err;
        // An earlier run sent another text under this number and never heard of it.
        pageArrived(db, at, n, null);
        whole = false;
        break;
      }
      pageArrived(db, at, n, sha256);
    }
    if (whole) return reading;
  }
  throw new ReadableStepError(streams.shared, 'upload', 'this run sent its limit; run it again');
}

/** Send the files that uploaded rows name. What does not arrive is reported, not thrown. */
async function sendFiles(run: Run): Promise<TrialResult['files']> {
  const { db, at, calls, ask } = run;
  // Loaded on use, like the doc bytes of the encrypted path.
  const { blobReadBySha } = await import('../store/blob-ops.js');
  const root = dirname(dirname(run.open.dbPath));
  // Null for a body this device lacks, and for one that is not what its name says.
  const bytesOf = (sha256: string) => blobReadBySha(sha256, root).catch(() => null);

  const failed: Array<TrialResult['files'][number]> = [];
  const named = filesToSend(db, at);
  for (const stream of new Set(named.map((f) => f.stream))) {
    const ours = named.filter((f) => f.stream === stream);
    for (let from = 0; from < ours.length; from += FILES_PER_OFFER) {
      const offered: Array<{ sha256: string; size: number }> = [];
      for (const { sha256 } of ours.slice(from, from + FILES_PER_OFFER)) {
        const bytes = await bytesOf(sha256);
        if (bytes === null) failed.push({ sha256, why: 'not-on-this-device' });
        else offered.push({ sha256, size: bytes.length });
      }
      if (offered.length === 0) continue;
      const stored: NamedFile[] = [];
      const sent: string[] = [];
      for (const file of await ask(() => calls.offerFiles(at, stream, offered))) {
        const { sha256 } = file;
        if (file.stored) {
          stored.push({ stream, sha256 });
          continue;
        }
        const body = await bytesOf(sha256);
        // Whether it arrived is asked below, also after a lost answer.
        if (body !== null)
          await ask(() =>
            run.fetch(file.url, {
              method: 'PUT',
              headers: file.headers,
              body: Buffer.from(body),
              redirect: 'error',
            }),
          ).catch(() => null);
        sent.push(sha256);
      }
      if (sent.length > 0) {
        for (const { sha256, status } of await ask(() => calls.filesArrived(at, stream, sent))) {
          if (status === 'stored') stored.push({ stream, sha256 });
          else failed.push({ sha256, why: status });
        }
      }
      filesStored(db, at, stored);
    }
  }
  return failed;
}
