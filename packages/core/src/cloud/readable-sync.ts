/**
 * Typed calls of the readable sync path (T15185): the handshake that moves a
 * project, push, pull, files and number blocks. They send and check; they keep
 * nothing and decide nothing. Nothing calls them yet.
 *
 * Every answer is parsed against `@cleocode/contracts/readable-sync` and then
 * compared with the question. An answer that does not fit is `E_PROTOCOL`, so
 * a caller never records what the server cannot have meant.
 *
 * {@link Http} repeats a call after a lost answer. That is safe here: a push, a
 * page and a file are known by their number or hash, a second trial replaces
 * the first, and a number block that got lost is never used by anyone. A
 * repeated close, switch or reopen may be refused with `not-in-trial`,
 * `handshake-ended` or `not-closing` although the first one worked: look again.
 *
 * @module cloud/readable-sync
 * @task T15185
 */

import {
  EpochAnswer,
  FileArrivals,
  FileLink,
  type FileUpload,
  FileUploads,
  type HandshakeBinding,
  HandshakeClosed,
  HandshakeLook,
  HandshakeRenewed,
  HandshakeReopened,
  HandshakeSwitched,
  HandshakeTrial,
  HandshakeVerified,
  MissingFilePage,
  NumberAnswer,
  type NumberBlock,
  type OfferedFile,
  PullPage,
  PushAnswer,
  type PushTxn,
  type ReadableStreamId,
  RowDigestPage,
  StreamBase,
  type SyncEpoch,
  SyncRefusalReason,
  type SyncReport,
  UploadedPage,
  type UploadPageItems,
} from '@cleocode/contracts/readable-sync';
import { canonicalJson } from '../store/sync/sealer-values.js';
import { sha256Hex } from './crypto.js';
import { type Http, isSecureUrl, NexusError, type ResponseSchema } from './http.js';

/** Which store asks, and which life of the server's database it knows. */
export interface StoreAt {
  readonly epoch: SyncEpoch;
  readonly replicaId: string;
}

/** Why the server refused a call, read from its error. */
export interface SyncRefusal {
  /** `unknown`: a reason this version has no rule for. Stop, and show the message. */
  readonly reason: SyncRefusalReason | 'unknown';
  /** The server said that the same call may work later. */
  readonly retryable: boolean;
  /** What a person can do, in the server's words. */
  readonly fix: string | null;
  /** `epoch-changed`: the present one. */
  readonly epoch: string | null;
  /** `replica-retired`: the store that goes on. */
  readonly successor: string | null;
  /** `numbers-waiting`: when the server stops waiting (ISO time). */
  readonly until: string | null;
  /** The row or column of a refused page. Never what it holds. */
  readonly table: string | null;
  readonly uid: string | null;
  readonly column: string | null;
}

const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/**
 * Read why the server refused a call.
 *
 * @param err - Anything thrown.
 * @returns The refusal, or null for anything else: no answer, a broken answer, or an error without a reason.
 */
export function syncRefusalOf(err: unknown): SyncRefusal | null {
  if (!(err instanceof NexusError) || err.status === 0 || err.code === 'E_PROTOCOL') return null;
  const details = err.details ?? {};
  // Some refusals of the shared access checks name themselves in `refusal` alone.
  const named = textOf(details.reason) ?? textOf(details.refusal);
  if (named === null) return null;
  const known = SyncRefusalReason.safeParse(named);
  const { fix } = details;
  return {
    reason: known.success ? known.data : 'unknown',
    retryable: details.retryable === true,
    fix: textOf(fix) ?? (fix && typeof fix === 'object' && 'text' in fix ? textOf(fix.text) : null),
    epoch: textOf(details.epoch),
    successor: textOf(details.successor),
    until: textOf(details.until),
    table: textOf(details.table),
    uid: textOf(details.uid),
    column: textOf(details.column),
  };
}

const broken = (what: string) => new NexusError('E_PROTOCOL', what, 0, null);

/** Send, parse, and check that the answer is of the life of the database the caller named. */
async function call<T extends { epoch: SyncEpoch }>(
  http: Http,
  method: string,
  path: string,
  schema: ResponseSchema<T>,
  epoch: SyncEpoch | undefined,
  body?: object,
): Promise<T> {
  const answer = await http.request(method, path, schema, body);
  if (epoch !== undefined && answer.epoch !== epoch)
    throw broken('the server answered from another epoch than the one named');
  return answer;
}

const query = (fields: Readonly<Record<string, string | number | undefined>>): string => {
  const set = new URLSearchParams();
  for (const [name, value] of Object.entries(fields))
    if (value !== undefined) set.set(name, String(value));
  return set.size > 0 ? `?${set}` : '';
};

/** The answer has to name every file of the call once, in any order, and no other. */
function sameFiles(asked: readonly string[], answered: readonly { sha256: string }[]): void {
  const names = new Set(answered.map((file) => file.sha256));
  if (answered.length !== asked.length || asked.some((name) => !names.has(name)))
    throw broken('the server answered for other files than the named ones');
}

async function offer(
  http: Http,
  path: string,
  from: StoreAt & { readonly handshakeId?: string; readonly stream?: string },
  files: readonly OfferedFile[],
): Promise<FileUpload[]> {
  const answer = await call(http, 'POST', path, FileUploads, from.epoch, { ...from, files });
  sameFiles(
    files.map((file) => file.sha256),
    answer.files,
  );
  if (answer.files.some((file) => !file.stored && !isSecureUrl(file.url)))
    throw broken('an upload link must be https');
  return answer.files;
}

async function arrived(
  http: Http,
  path: string,
  from: StoreAt & { readonly handshakeId?: string; readonly stream?: string },
  files: readonly string[],
): Promise<FileArrivals['files']> {
  const answer = await call(http, 'POST', path, FileArrivals, from.epoch, { ...from, files });
  sameFiles(files, answer.files);
  return answer.files;
}

/**
 * The handshake of a project's shared stream together with its owner's own
 * rows, or (`personal`) of one person's own rows after the project has moved.
 */
export class HandshakeCalls {
  private readonly base: string;

  constructor(
    private readonly http: Http,
    projectId: string,
    options: { readonly personal: boolean },
  ) {
    const step = options.personal ? 'personal-handshake' : 'handshake';
    this.base = `/v1/projects/${encodeURIComponent(projectId)}/${step}`;
  }

  /** Where the project stands. The only step that needs no epoch: it tells the present one. */
  look(replicaId?: string): Promise<HandshakeLook> {
    return this.http.request('GET', `${this.base}${query({ replicaId })}`, HandshakeLook);
  }

  /** Start a trial. It changes nothing for other devices, and replaces a trial that runs. */
  trial(from: StoreAt): Promise<HandshakeTrial> {
    const { epoch, replicaId } = from;
    return call(this.http, 'POST', this.base, HandshakeTrial, epoch, {
      epoch,
      replicaId,
      mode: 'trial',
    });
  }

  /** Close the old log where this device has read it to. From here on no device sends to it. */
  async close(at: HandshakeBinding, oldHeadSeq: number): Promise<HandshakeClosed> {
    const answer = await this.step('close', HandshakeClosed, at, { oldHeadSeq });
    if (answer.closedAt !== oldHeadSeq) throw broken('the old log was closed at another position');
    return answer;
  }

  /** Keep the handshake alive while the device prepares the next step. */
  renew(at: HandshakeBinding): Promise<HandshakeRenewed> {
    return this.step('renew', HandshakeRenewed, at);
  }

  /** Store upload page `n`. The same page again is a duplicate; another one under its number is refused. */
  page(
    at: HandshakeBinding,
    n: number,
    stream: ReadableStreamId,
    items: UploadPageItems,
  ): Promise<UploadedPage> {
    const sha256 = sha256Hex(Buffer.from(canonicalJson(items), 'utf8'));
    return call(this.http, 'PUT', `${this.base}/pages/${n}`, UploadedPage, at.epoch, {
      ...bindingOf(at),
      stream,
      sha256,
      items,
    });
  }

  /** Ask where to send files. Stored ones need no upload. */
  offerFiles(
    at: HandshakeBinding,
    stream: ReadableStreamId,
    files: readonly OfferedFile[],
  ): Promise<FileUpload[]> {
    return offer(this.http, `${this.base}/files`, { ...bindingOf(at), stream }, files);
  }

  /** Have the server look whether the bytes arrived. */
  filesArrived(
    at: HandshakeBinding,
    stream: ReadableStreamId,
    files: readonly string[],
  ): Promise<FileArrivals['files']> {
    return arrived(this.http, `${this.base}/files/complete`, { ...bindingOf(at), stream }, files);
  }

  /** Compare what the device has with what was uploaded. `closedAt` is null in a trial. */
  async verify(
    at: HandshakeBinding,
    closedAt: number | null,
    report: SyncReport,
  ): Promise<HandshakeVerified> {
    const answer = await this.step('verify', HandshakeVerified, at, { closedAt, report });
    const { status, pages, devicePages, differences, missingFiles, unchecked } = answer;
    const equal = differences.length + missingFiles.length === 0 && pages === devicePages;
    const says = !equal ? 'mismatch' : unchecked.length > 0 ? 'incomplete' : 'verified';
    if (
      status !== says ||
      devicePages !== report.pages ||
      (answer.maySwitch && answer.proven === false) ||
      ((answer.maySwitch || answer.proven) && (status !== 'verified' || closedAt === null))
    )
      throw broken('the result of the comparison contradicts what it lists');
    return answer;
  }

  /** The checksums of a table's rows after `after`, to find the ones that differ. */
  async digests(
    epoch: SyncEpoch,
    of: { readonly stream: ReadableStreamId; readonly table: string; readonly after?: string },
    limit?: number,
  ): Promise<RowDigestPage> {
    const path = `${this.base}/digests${query({ epoch, ...of, limit })}`;
    const answer = await call(this.http, 'GET', path, RowDigestPage, epoch);
    if (answer.more && answer.rows.length === 0) throw broken('more rows follow an empty page');
    return answer;
  }

  /** The files of a table that are missing, beyond the first ones a comparison names. */
  async missingFiles(
    at: HandshakeBinding,
    of: { readonly stream: ReadableStreamId; readonly table: string; readonly after?: string },
  ): Promise<MissingFilePage> {
    const { epoch, handshakeId } = at;
    const path = `${this.base}/files${query({ epoch, handshakeId, ...of })}`;
    const answer = await call(this.http, 'GET', path, MissingFilePage, epoch);
    if (answer.more && answer.sha256.length === 0) throw broken('more files follow an empty page');
    return answer;
  }

  /** Move to the readable path. Only after a comparison that passed at `closedAt`. */
  async switch(at: HandshakeBinding, closedAt: number): Promise<HandshakeSwitched> {
    const answer = await this.step('switch', HandshakeSwitched, at, { closedAt });
    if (answer.closedAt !== closedAt) throw broken('the project moved at another position');
    return answer;
  }

  /** Give up a closed handshake: the old log goes on. */
  reopen(at: HandshakeBinding, closedAt: number): Promise<HandshakeReopened> {
    return this.step('reopen', HandshakeReopened, at, { closedAt });
  }

  private step<T extends { epoch: SyncEpoch }>(
    name: string,
    schema: ResponseSchema<T>,
    at: HandshakeBinding,
    more: object = {},
  ): Promise<T> {
    const body = { ...bindingOf(at), ...more };
    return call(this.http, 'POST', `${this.base}/${name}`, schema, at.epoch, body);
  }
}

/** Only the three fields: the server refuses a body with others. */
const bindingOf = ({ epoch, replicaId, handshakeId }: HandshakeBinding): HandshakeBinding => ({
  epoch,
  replicaId,
  handshakeId,
});

/** The calls on one stream that has moved. */
export class ReadableStreamCalls {
  private readonly root: string;

  constructor(
    private readonly http: Http,
    private readonly streamId: ReadableStreamId,
  ) {
    this.root = `/v1/streams/${encodeURIComponent(streamId)}`;
  }

  /**
   * Push signed texts in the order of their numbers.
   *
   * The server may take only the first ones: `stopped` says why, and after the
   * last part of a split transaction it ends the call without a reason. What has
   * no result was not stored.
   *
   * @param from - The store.
   * @param txns - At most `READABLE_SYNC_LIMITS.pushTxns`, numbered without a gap.
   * @param confirmed - The last number whose outcome the device has kept.
   */
  async push(from: StoreAt, txns: readonly PushTxn[], confirmed?: number): Promise<PushAnswer> {
    const { epoch, replicaId } = from;
    const answer = await call(this.http, 'POST', `${this.root}/ops`, PushAnswer, epoch, {
      v: 1,
      epoch,
      replicaId,
      confirmed,
      txns,
    });
    const { results, stopped } = answer;
    if (
      results.some((result, i) => result.replicaSeq !== txns[i]?.replicaSeq) ||
      (stopped && stopped.replicaSeq !== txns[results.length]?.replicaSeq) ||
      (!stopped && results.length === 0)
    )
      throw broken('the results do not belong to the transactions that were sent');
    return answer;
  }

  /**
   * One page of what changed after a cursor.
   *
   * `cursor-expired` (410), also from the beginning: take the {@link base}, then
   * pull from the cursor that comes with it. Unsent changes stay.
   *
   * @param at - Without an epoch only from the beginning, and without `outcomesAfter` and `confirmed`.
   */
  async pull(
    at: {
      readonly epoch?: SyncEpoch;
      /** The store whose outcomes are wanted too. */
      readonly replicaId?: string;
      /** `next` of the page before. */
      readonly after?: string;
      readonly limit?: number;
      /** Outcomes after this number, also confirmed ones; -1 for all. */
      readonly outcomesAfter?: number;
      /** The last number whose outcome the device has kept. */
      readonly confirmed?: number;
    } = {},
  ): Promise<PullPage> {
    const { replicaId: replica, ...rest } = at;
    const path = `${this.root}/changes${query({ replica, ...rest })}`;
    const answer = await call(this.http, 'GET', path, PullPage, at.epoch);
    if (answer.more && answer.next === at.after)
      throw broken('more changes follow, but the cursor stayed where it was');
    if ((answer.replica === null) !== (replica === undefined))
      throw broken('the outcomes of the store are missing, or were not asked for');
    return answer;
  }

  /**
   * Where the stream's base is, and the cursor to pull from after it. The caller
   * checks the hash of what it loads. `no-base`: pull from the beginning.
   */
  async base(epoch?: SyncEpoch): Promise<StreamBase> {
    const answer = await call(
      this.http,
      'GET',
      `${this.root}/base${query({ epoch })}`,
      StreamBase,
      epoch,
    );
    if (answer.stream !== this.streamId) throw broken('the base belongs to another stream');
    if (!isSecureUrl(answer.url)) throw broken('a download link must be https');
    return answer;
  }

  /**
   * Say the highest numbers this store has seen, by table, and borrow a block of new ones.
   *
   * @returns The block, or null when `kind` is left out or the account may only read.
   */
  async numbers(
    from: StoreAt,
    ask: { readonly kind?: string; readonly highest?: Readonly<Record<string, number>> },
  ): Promise<NumberBlock | null> {
    const { epoch, replicaId } = from;
    const path = `${this.root}/number-blocks`;
    const body = { epoch, replicaId, kind: ask.kind, highest: ask.highest };
    const { first, last } = await call(this.http, 'POST', path, NumberAnswer, epoch, body);
    if (first === undefined && last === undefined) return null;
    if (first === undefined || last === undefined || last < first || ask.kind === undefined)
      throw broken('the server lent no usable block of numbers');
    return { first, last };
  }

  /** Give back the rest of a block. Its numbers stay this store's own. */
  async returnNumbers(from: StoreAt, kind: string, first: number): Promise<void> {
    const { epoch, replicaId } = from;
    const path = `${this.root}/number-blocks/return`;
    await call(this.http, 'POST', path, EpochAnswer, epoch, { epoch, replicaId, kind, first });
  }

  /** Ask where to send files, before the push that names them. */
  offerFiles(from: StoreAt, files: readonly OfferedFile[]): Promise<FileUpload[]> {
    const { epoch, replicaId } = from;
    return offer(this.http, `${this.root}/files`, { epoch, replicaId }, files);
  }

  /** Have the server look whether the bytes arrived. */
  filesArrived(from: StoreAt, files: readonly string[]): Promise<FileArrivals['files']> {
    const { epoch, replicaId } = from;
    return arrived(this.http, `${this.root}/files/complete`, { epoch, replicaId }, files);
  }

  /** A short-lived link to a stored file. The caller checks the hash of what it loads. */
  async fileLink(sha256: string): Promise<FileLink> {
    const answer = await this.http.request('GET', `${this.root}/files/${sha256}`, FileLink);
    if (!isSecureUrl(answer.url)) throw broken('a download link must be https');
    return answer;
  }
}
