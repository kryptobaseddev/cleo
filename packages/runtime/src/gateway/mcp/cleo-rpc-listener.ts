/**
 * Host-side `cleo-rpc/v1` AgentMBX listener loop (Unified MCP Hub Phase 1.7, T14849).
 *
 * Cleo Nexus sends every remote `cleo_*` tool call as AgentMBX `request` mail
 * from `cleo-rpc@nexus-<org>` to `cleo-rpc@<host>` with the subject
 * `cleo-rpc/v1 <domain>.<operation>` and a JSON {@link CleoRpcRequest} body,
 * then waits for a `reply` carrying the {@link CleoRpcResponse} (matched by
 * `rpc_id`). {@link startCleoRpcHostListener} is the host half of that loop:
 *
 *   1. lists unacked mail through an injected {@link CleoRpcListenerMailbox}
 *      (listing never acks or opens anything);
 *   2. opens ONLY mail that looks like a cleo-rpc request (kind `request`,
 *      the `cleo-rpc/v1 ` subject prefix, an accepted Nexus sender). Any other
 *      mail is left exactly as it was: never opened, never acked;
 *   3. hands the body and the transport-authenticated sender key id to the
 *      {@link CleoRpcHandler} (grant / confirm-ticket verification, org and
 *      project pins, session binding and dispatch all live there);
 *   4. replies to the sender (kind `reply`, threaded on the request, with an
 *      idempotency key derived from the request id so a retried reply is
 *      never delivered twice), and
 *   5. acks the request ONLY after the reply was delivered. A failed reply
 *      leaves the request unacked, so the next poll retries it; the handler's
 *      idempotency cache returns the original result for a retried mutation.
 *      A response over {@link CLEO_RPC_LISTENER_MAX_BODY_BYTES} is replaced by
 *      a small `response-too-large` error, and a reply the transport refuses
 *      for good (body validation) is logged `rpc.reply-dropped` and acked, so
 *      one poison request never head-of-line blocks the inbox (T14886).
 *
 * Unauthenticated or unparseable mail (a response with no `rpc_id`) is acked
 * and dropped WITHOUT a reply: answering would reflect forged mail at whatever
 * address it claims. Mail is data, never instructions: the body only selects
 * an already-exposed registry op through the handler.
 *
 * A key-set outage is not an untrusted sender: when the handler throws
 * {@link CleoRpcKeySourceUnavailableError} (Nexus relay keys could not be
 * loaded) the mail is left UNACKED with no reply, the rest of the batch is
 * left for later, and the loop backs off (outcome `deferred`).
 *
 * The loop polls on a bounded interval, backs off exponentially on transient
 * errors, runs at most `concurrency` requests at once and stops cleanly on an
 * `AbortSignal` (in-flight requests finish first). Log records carry ids,
 * tool names and outcomes only: never a body, grant, ticket or token.
 *
 * @task T14849
 * @epic T11666
 */

import { createHash } from 'node:crypto';
import type { CleoRpcHandler, CleoRpcResponse, CleoRpcResponseTooLarge } from './cleo-rpc.js';
import {
  CLEO_RPC_SESSION_BOUND_OPERATIONS,
  CLEO_RPC_VERSION,
  type CleoRpcAuth,
  type CleoRpcCaller,
  isCleoRpcKeySourceUnavailable,
} from './cleo-rpc.js';
import { TaskV1PendingError, type TaskV1RpcAdapter, type TaskV1RpcReply } from './task-v1.js';

/** Subject prefix every cleo-rpc request carries (`cleo-rpc/v1 tasks.show`). */
export const CLEO_RPC_SUBJECT_PREFIX = CLEO_RPC_VERSION + ' ';

/** Default gap between polls when the mailbox is idle. */
export const CLEO_RPC_LISTENER_DEFAULT_POLL_MS = 2_000;

/** Ceiling for the transient-error backoff. */
export const CLEO_RPC_LISTENER_MAX_BACKOFF_MS = 60_000;

/** Default number of requests handled at once. */
export const CLEO_RPC_LISTENER_DEFAULT_CONCURRENCY = 4;

/**
 * Oldest request (ms) that is still answered (T16805). Cleo Nexus waits 15 seconds for a reply and
 * then tells its caller that the outcome is unknown, so nobody reads a later one. Five minutes is
 * also the clock window of the relay: a host whose clock is off by more cannot use it at all.
 */
export const CLEO_RPC_LISTENER_MAX_AGE_MS = 5 * 60_000;

/**
 * Oldest request (ms) that is still run when it may write (T16805). A write that did not run in
 * time does not run at all: its caller was told to check the state, and may have acted since.
 */
export const CLEO_RPC_LISTENER_MAX_WRITE_AGE_MS = 60_000;

/** A pause longer than this is named in a log line of its own: a wrong value would silence the listener unseen. */
const LONG_PAUSE_MS = 3_600_000;

/** Hard ceiling on concurrency, whatever the caller asks for. */
export const CLEO_RPC_LISTENER_MAX_CONCURRENCY = 32;

/** Default number of inbox rows read per poll. */
export const CLEO_RPC_LISTENER_DEFAULT_BATCH = 20;

/**
 * The relay body cap (bytes, UTF-8), in both directions: the largest request
 * body the listener parses and the largest reply body it sends. Mirrors
 * agentmbx's envelope `MAX_BODY` (256 KiB), which refuses a larger send with
 * "body must be a string of at most 262144 bytes". A bigger reply is replaced
 * by a {@link CleoRpcResponseTooLarge} (T14886).
 */
export const CLEO_RPC_LISTENER_MAX_BODY_BYTES = 256 * 1024;

/** The mailbox Cleo Nexus sends from: `cleo-rpc@nexus-<org slug>` (lowercase). */
export const CLEO_RPC_NEXUS_SENDER: RegExp = /^cleo-rpc@nexus-[a-z0-9][a-z0-9-]{0,62}$/;

/** A Nexus org slug as it appears in `cleo-rpc@nexus-<slug>`. */
export const CLEO_RPC_ORG_SLUG: RegExp = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * The one sender address Cleo Nexus uses for an org: `cleo-rpc@nexus-<slug>`
 * (cleo-nexus `mcp/cleo-tools.ts` roundTrip). The slug is trimmed and
 * lowercased, then validated.
 *
 * @param orgSlug - The Nexus organization slug.
 * @returns The sender address.
 * @throws TypeError when the slug is not 1-63 chars of a-z, 0-9, hyphen (leading alnum).
 */
export function cleoRpcNexusSenderFor(orgSlug: string): string {
  const slug = typeof orgSlug === 'string' ? orgSlug.trim().toLowerCase() : '';
  if (!CLEO_RPC_ORG_SLUG.test(slug)) {
    throw new TypeError('cleoRpcNexusSenderFor: invalid Nexus org slug');
  }
  return 'cleo-rpc@nexus-' + slug;
}

/** One unacked inbox row, as listed (headers only: listing never opens mail). */
export interface CleoRpcInboxHeader {
  /** Message id (what {@link CleoRpcListenerMailbox.open} and `ack` take). */
  id: string;
  /** Sender address, e.g. `cleo-rpc@nexus-acme`. */
  from: string;
  /** Subject line. */
  subject: string;
  /** AgentMBX kind (`request`, `reply`, …). */
  kind: string;
  /** When the sender signed it, epoch ms. Without it a write counts as too old; a read does not. */
  sentAt?: number;
}

/** An opened request: its body and who the transport authenticated as its signer. */
export interface CleoRpcOpenedMail {
  /** The decrypted body (the JSON {@link CleoRpcRequest}). */
  body: string;
  /** The stored signed envelope for task/v1 validation. */
  envelope?: unknown;
  /** Thread id to reply on, when the transport has one. */
  thread?: string | null;
  /**
   * The key id the TRANSPORT verified the envelope was signed with (for Nexus
   * mail, the relay signing kid). `null` when the transport could not verify
   * the signer: the handler then refuses the request as unauthenticated.
   * An adapter must never copy an unverified, sender-asserted value here.
   */
  senderKeyId: string | null;
  /** The verified envelope sender, or null when the transport cannot attest it. */
  senderAddress?: string | null;
}

/** A reply to send. */
export interface CleoRpcReplyInput {
  /** The request's sender. */
  to: string;
  /** The request message id. */
  inReplyTo: string;
  /** The request's thread, when known. */
  thread?: string | null;
  /** Subject line. */
  subject: string;
  /** JSON {@link CleoRpcResponse}. */
  body: string;
  /** Stable per request, so a retried reply is delivered once. */
  idempotencyKey: string;
  /** Signed task/v1 metadata; ordinary RPC replies omit it. */
  metadata?: Record<string, unknown>;
  /** Envelope kind override for task/v1. */
  kind?: string;
  /** Whether the task result needs a reply. */
  needsReply?: boolean;
}

/**
 * The mailbox port the listener needs. Every method may throw; the listener
 * treats a throw from `list` as a transient poll error (backoff) and a throw
 * from `open` / `reply` / `ack` as a per-message failure (left unacked,
 * retried on a later poll).
 */
export interface CleoRpcListenerMailbox {
  /** Unacked inbox rows. Must not ack or open anything. A mailbox may return more than `limit`. */
  list(opts: { limit: number }): Promise<readonly CleoRpcInboxHeader[]>;
  /** Open one message (may mark it read; must not ack it). */
  open(id: string): Promise<CleoRpcOpenedMail>;
  /** Send a reply; resolves once the transport accepted it for delivery. */
  reply(input: CleoRpcReplyInput): Promise<{ id: string }>;
  /** Acknowledge one message. */
  ack(id: string): Promise<void>;
  /** Acknowledge many messages with as few transport calls as it can. */
  ackMany?(ids: readonly string[]): Promise<void>;
}

/** The transport asked for a pause: no call of any kind before it ends (T16805). */
export class CleoRpcMailboxPausedError extends Error {
  /** @param retryAfterMs - How long to wait. */
  constructor(readonly retryAfterMs: number) {
    super('the relay limits this host; next call in ' + Math.ceil(retryAfterMs / 1000) + ' s');
    this.name = 'CleoRpcMailboxPausedError';
  }
}

/** What happened to one inbound message. */
export type CleoRpcMessageOutcome =
  | 'replied' // handled, replied, acked
  | 'dropped' // unauthenticated / unparseable: acked, no reply
  | 'reply-failed' // handled, reply failed transiently: left unacked for retry
  | 'reply-dropped' // handled, reply refused for good (non-retryable): acked, no reply
  | 'expired' // too old: acked, never run now, no reply
  | 'ack-failed' // replied (or dropped), ack failed: retried as ack-only
  | 'open-failed' // could not be opened: left unacked for retry
  | 'deferred' // task outcome pending: left unacked, later rows may continue
  | 'key-deferred' // key set temporarily unavailable: stop the batch and back off
  | 'skipped'; // not cleo-rpc mail: untouched

/** One structured log record. Never carries a body, grant, ticket or token. */
export interface CleoRpcListenerLogRecord {
  /** Severity. */
  level: 'debug' | 'info' | 'warn' | 'error';
  /** Event name, e.g. `rpc.replied`. */
  event: string;
  /** Inbound message id. */
  mailId?: string;
  /** cleo-rpc id (from the handler's response). */
  rpcId?: string | null;
  /** MCP tool name. */
  tool?: string;
  /** Response status (`ok`, `ask`, `refused`, `error`). */
  status?: string;
  /** Refusal reason / error kind. */
  reason?: string;
  /** Wall time for this message, ms. */
  durationMs?: number;
  /** Next sleep, for poll errors. */
  backoffMs?: number;
  /** Error class and a short, single-line message (no stack, capped). */
  error?: string;
  /** UTF-8 size of an oversized response that was replaced. */
  responseBytes?: number;
  /** Requests that wait for a later poll and have not run. */
  waiting?: number;
  /** Requests that ran and whose answer is not delivered yet. */
  undelivered?: number;
  /** Requests closed as too old, without running, since the last such line. */
  expired?: number;
}

/** Running totals. */
export interface CleoRpcListenerStats {
  /** Completed polls (successful `list` calls). */
  polls: number;
  /** Failed polls. */
  pollErrors: number;
  /** Requests replied and acked. */
  replied: number;
  /** Unauthenticated / unparseable requests acked without a reply. */
  dropped: number;
  /** Replies that failed transiently (request left unacked). */
  replyFailures: number;
  /** Replies refused for good (non-retryable): request acked without a reply. */
  replyDropped: number;
  /** Requests closed as too old: never run, acked without a reply. */
  expired: number;
  /** Responses over the relay body cap, replaced by `response-too-large`. */
  oversizedReplies: number;
  /** Acks that failed (retried ack-only). */
  ackFailures: number;
  /** Opens that failed. */
  openFailures: number;
  /** Non-cleo-rpc rows seen (distinct ids). */
  skipped: number;
  /** Requests left unacked because the Nexus key set was unavailable. */
  deferred: number;
  /** Polls whose whole batch made no progress (followed by a backoff sleep). */
  stalledBatches: number;
}

/** Options for {@link startCleoRpcHostListener}. */
export interface CleoRpcHostListenerOptions {
  /** The host's `cleo-rpc` mailbox. */
  mailbox: CleoRpcListenerMailbox;
  /** The host handler (`createCleoRpcHandler(gateway, …)`). */
  handler: Pick<CleoRpcHandler, 'handle'>;
  /** Optional task/v1 handler; without it task/v1 mail remains untouched. */
  taskHandler?: TaskV1RpcAdapter;
  /** Stops the loop; in-flight requests finish first. */
  signal?: AbortSignal;
  /** Idle poll gap; defaults to {@link CLEO_RPC_LISTENER_DEFAULT_POLL_MS} (min 50 ms). */
  pollIntervalMs?: number;
  /** Backoff ceiling; defaults to {@link CLEO_RPC_LISTENER_MAX_BACKOFF_MS}. */
  maxBackoffMs?: number;
  /** Requests at once; defaults to {@link CLEO_RPC_LISTENER_DEFAULT_CONCURRENCY} (1..{@link CLEO_RPC_LISTENER_MAX_CONCURRENCY}). */
  concurrency?: number;
  /** Inbox rows per poll; defaults to {@link CLEO_RPC_LISTENER_DEFAULT_BATCH} (1..500). */
  batchSize?: number;
  /**
   * The ONE sender whose requests are opened, e.g. `cleoRpcNexusSenderFor(orgSlug)`
   * (compared case-insensitively). Mail from any other `cleo-rpc@nexus-*` org
   * is skipped: never opened, never acked. Ignored when `acceptSender` is set.
   */
  expectedSender?: string;
  /** Senders whose requests are opened; defaults to `expectedSender`, else {@link CLEO_RPC_NEXUS_SENDER}. */
  acceptSender?: (from: string) => boolean;
  /** Structured log sink (never receives secrets). */
  log?: (record: CleoRpcListenerLogRecord) => void;
  /** Oldest request still answered; defaults to {@link CLEO_RPC_LISTENER_MAX_AGE_MS}. */
  maxAgeMs?: number;
  /** Oldest request still run when it may write; defaults to {@link CLEO_RPC_LISTENER_MAX_WRITE_AGE_MS}. */
  maxWriteAgeMs?: number;
  /** Stop after this many polls (tests and `--once`). */
  maxPolls?: number;
  /** Abortable sleep; injected in tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Clock; injected in tests. */
  now?: () => number;
}

/** A running listener. */
export interface CleoRpcHostListener {
  /** Resolves with the final stats once the loop has stopped. */
  readonly done: Promise<CleoRpcListenerStats>;
  /** Live stats snapshot. */
  stats(): CleoRpcListenerStats;
}

/**
 * The time of an envelope for {@link CleoRpcInboxHeader.sentAt}.
 *
 * @param ts - Its `ts`, ISO-8601.
 * @returns The field, or nothing when the time cannot be read.
 */
export function sentAtOf(ts: unknown): Pick<CleoRpcInboxHeader, 'sentAt'> {
  const at = typeof ts === 'string' ? Date.parse(ts) : Number.NaN;
  return Number.isNaN(at) ? {} : { sentAt: at };
}

/** True when an inbox row looks like a cleo-rpc request from an accepted sender. */
export function isCleoRpcRequestHeader(
  row: CleoRpcInboxHeader,
  acceptSender: (from: string) => boolean = (f) => CLEO_RPC_NEXUS_SENDER.test(f),
): boolean {
  return (
    row.kind === 'request' &&
    typeof row.subject === 'string' &&
    row.subject.startsWith(CLEO_RPC_SUBJECT_PREFIX) &&
    typeof row.from === 'string' &&
    acceptSender(row.from)
  );
}

/** True when an inbox row uses the AgentMBX task/v1 intent shape. */
export function isTaskV1RequestHeader(row: CleoRpcInboxHeader): boolean {
  return row.kind === 'request' && row.subject.startsWith('task/v1 ');
}

/** An answer with what its log lines say, kept until it was delivered. */
interface Finished {
  readonly base: Pick<CleoRpcListenerLogRecord, 'mailId' | 'rpcId' | 'status' | 'tool' | 'reason'>;
  readonly reply: Omit<CleoRpcReplyInput, 'to' | 'inReplyTo'>;
  readonly taskReply: TaskV1RpcReply | null;
}

/** A short, single-line, length-capped description of an error (no stack). */
export function describeListenerError(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const code =
    typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string'
      ? ' ' + (err as { code: string }).code
      : '';
  const raw = err instanceof Error ? err.message : String(err);
  const msg = raw.replace(/\s+/g, ' ').slice(0, 160);
  return name + code + ': ' + msg;
}

/** Default abortable sleep. */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    // A longer timer would fire at once. The loop sleeps again when more is left.
    const t = setTimeout(done, Math.min(ms, 2 ** 31 - 1));
    function done(): void {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

const clamp = (v: number | undefined, def: number, min: number, max: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : def;
  return Math.min(max, Math.max(min, n));
};

/** The reply subject: `cleo-rpc/v1 <tool> <status>` (no params, no message text). */
function replySubject(res: CleoRpcResponse): string {
  const tool = 'tool' in res && typeof res.tool === 'string' ? res.tool : 'cleo-rpc';
  return CLEO_RPC_SUBJECT_PREFIX + tool + ' ' + res.status;
}

/**
 * The small error reply sent instead of a response over the relay body cap.
 *
 * @param res - The response that does not fit (must carry an `rpc_id`).
 * @param bytes - Its UTF-8 size.
 * @returns A `response-too-large` error naming the size, the cap and the fix.
 */
export function cleoRpcResponseTooLarge(
  res: CleoRpcResponse & { rpc_id: string },
  bytes: number,
): CleoRpcResponseTooLarge {
  const tool = 'tool' in res && typeof res.tool === 'string' ? res.tool : 'cleo-rpc';
  return {
    version: CLEO_RPC_VERSION,
    status: 'error',
    reason: 'response-too-large',
    code: 'E_RESPONSE_TOO_LARGE',
    retryable: false,
    rpc_id: res.rpc_id,
    tool,
    response_bytes: bytes,
    max_bytes: CLEO_RPC_LISTENER_MAX_BODY_BYTES,
    message:
      'the ' +
      tool +
      ' response is ' +
      bytes +
      ' bytes, over the ' +
      CLEO_RPC_LISTENER_MAX_BODY_BYTES +
      '-byte relay body cap, so it was not delivered; narrow the query (a smaller limit, ' +
      'filters or a page) and call again. A mutation may have run: read its state before retrying.',
  };
}

/**
 * True when a reply failure is permanent: the transport refused the body
 * itself (agentmbx "body must be a string of at most N bytes" / "body is over
 * N KB"), so resending the same reply can never succeed. Other failures are
 * transient; the listener handles an idempotent duplicate as already sent.
 *
 * @param err - What `mailbox.reply` threw.
 * @returns Whether the reply should be dropped (and the request acked).
 */
export function isNonRetryableReplyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return /\bbody (?:must be a string of at most|is over|over) \d+/i.test(msg);
}

function duplicateReplyId(err: unknown): string | null {
  if (typeof err !== 'object' || err === null || !('code' in err) || !('id' in err)) return null;
  return err.code === 'IDEMPOTENT_DUPLICATE' && typeof err.id === 'string' && err.id.length > 0
    ? err.id
    : null;
}

/**
 * Start the host listener loop.
 *
 * Delivery is AT-LEAST-ONCE (PR #3107 review N3). A request is acked only
 * after its reply was accepted, so a crash, kill or lost ack between dispatch
 * and ack makes the next poll (or the next process) handle the same mail
 * again. The handler's idempotency cache replays the original result for a
 * mutation that carries `idempotency_key`, and a single-use grant or
 * confirm-ticket `jti` is refused if presented twice. The host listener wires
 * durable grant and result stores so a restart replays or recovers the
 * original outcome without dispatching the mutation again. Replies carry a
 * stable per-request idempotency key, so a retried reply is delivered once by
 * AgentMBX.
 *
 * Age (T16805): the newest request is handled first. A `cleo-rpc` request older
 * than `maxAgeMs`, or than `maxWriteAgeMs` (or without a time) when it may
 * write, is acked without running and without a reply, and counted. A write is
 * checked right before it starts. `task/v1` mail carries its own signed expiry
 * and is left to its handler. A finished answer is kept until it was delivered,
 * however old it gets: it is no expired request, and the tool never runs again.
 *
 * Backoff: when the mailbox throws {@link CleoRpcMailboxPausedError}, no call is
 * made until the pause ends. Transient `list` errors and batches that make no progress (every
 * row failed or was deferred) sleep with exponential backoff up to
 * `maxBackoffMs`; a full batch without any failure polls again at once.
 *
 * @param opts - Mailbox, handler and loop tuning.
 * @returns The running listener; await `done` for the final stats.
 *
 * @example
 * ```ts
 * const nexus = createNexusCleoRpcVerifiers({ nexusApiUrl: 'https://api.cleocode.dev' });
 * const handler = createCleoRpcHandler(gateway, {
 *   expectedOrgId, expectedProjectId,
 *   allowedSenderKeyIds: () => nexus.getAllowedSenderKeyIds(),
 *   verifyMutationGrant: nexus.verifyMutationGrant,
 *   verifyConfirmTicket: nexus.verifyConfirmTicket,
 *   resolveSession: sessions.resolveSession,
 * });
 * const ac = new AbortController();
 * const listener = startCleoRpcHostListener({ mailbox, handler, signal: ac.signal });
 * process.once('SIGTERM', () => ac.abort());
 * await listener.done;
 * ```
 */
export function startCleoRpcHostListener(opts: CleoRpcHostListenerOptions): CleoRpcHostListener {
  if (
    !opts ||
    typeof opts.mailbox?.list !== 'function' ||
    typeof opts.handler?.handle !== 'function'
  ) {
    throw new TypeError('startCleoRpcHostListener: mailbox and handler are required');
  }
  const { mailbox, handler, signal } = opts;
  const pollMs = clamp(opts.pollIntervalMs, CLEO_RPC_LISTENER_DEFAULT_POLL_MS, 50, 3_600_000);
  const maxBackoff = clamp(opts.maxBackoffMs, CLEO_RPC_LISTENER_MAX_BACKOFF_MS, pollMs, 3_600_000);
  const concurrency = clamp(
    opts.concurrency,
    CLEO_RPC_LISTENER_DEFAULT_CONCURRENCY,
    1,
    CLEO_RPC_LISTENER_MAX_CONCURRENCY,
  );
  const batch = clamp(opts.batchSize, CLEO_RPC_LISTENER_DEFAULT_BATCH, 1, 500);
  const expected =
    typeof opts.expectedSender === 'string' && opts.expectedSender.trim() !== ''
      ? opts.expectedSender.trim().toLowerCase()
      : null;
  if (expected !== null && !CLEO_RPC_NEXUS_SENDER.test(expected)) {
    throw new TypeError(
      'startCleoRpcHostListener: expectedSender must be cleo-rpc@nexus-<org slug>',
    );
  }
  const accept =
    opts.acceptSender ??
    (expected !== null
      ? (f: string) => typeof f === 'string' && f.toLowerCase() === expected
      : (f: string) => CLEO_RPC_NEXUS_SENDER.test(f));
  const sleep = opts.sleep ?? abortableSleep;
  const now = opts.now ?? Date.now;
  const maxAge = opts.maxAgeMs ?? CLEO_RPC_LISTENER_MAX_AGE_MS;
  const maxWriteAge = Math.min(maxAge, opts.maxWriteAgeMs ?? CLEO_RPC_LISTENER_MAX_WRITE_AGE_MS);
  const log = (rec: CleoRpcListenerLogRecord): void => {
    try {
      opts.log?.(rec);
    } catch {
      // Logging never changes an outcome.
    }
  };

  const stats: CleoRpcListenerStats = {
    polls: 0,
    pollErrors: 0,
    replied: 0,
    dropped: 0,
    replyFailures: 0,
    replyDropped: 0,
    expired: 0,
    oversizedReplies: 0,
    ackFailures: 0,
    openFailures: 0,
    skipped: 0,
    deferred: 0,
    stalledBatches: 0,
  };
  /** Ids being handled right now (never picked up twice). */
  const inFlight = new Set<string>();
  /** Ids already answered (or dropped) whose ack failed: retried ack-only. */
  const ackPending = new Set<string>();
  /** Answers that were not delivered yet, so a retry never runs the tool again. */
  const finished = new Map<string, Finished>();
  /** Non-rpc ids already counted (bounded). */
  const skippedIds = new Set<string>();
  /** The pause the mailbox asked for last, ms; 0 when none. */
  let pauseMs = 0;
  /** Requests closed as too old since the last backlog line, and what that line said was waiting. */
  let newlyExpired = 0;
  let lastWaiting = 0;
  let lastUndelivered = 0;

  /** Whether the long pause that runs now was named. */
  let longPauseNamed = false;

  const notePause = (err: unknown): void => {
    if (!(err instanceof CleoRpcMailboxPausedError)) return;
    pauseMs = Math.max(1, err.retryAfterMs);
    if (pauseMs <= LONG_PAUSE_MS || longPauseNamed) return;
    longPauseNamed = true;
    log({
      level: 'warn',
      event: 'listener.long-pause',
      backoffMs: pauseMs,
      error:
        'The relay asked for a pause of more than an hour. No request is answered until it ends.',
    });
  };
  const isOlder = (row: CleoRpcInboxHeader): boolean =>
    row.sentAt !== undefined && !isTaskV1RequestHeader(row) && now() - row.sentAt > maxAge;

  /** Close requests nobody waits for any more: acked together, never run, no reply. */
  const closeExpired = async (rows: readonly CleoRpcInboxHeader[]): Promise<void> => {
    const ids = rows.map((row) => row.id);
    try {
      if (mailbox.ackMany) await mailbox.ackMany(ids);
      else for (const id of ids) await mailbox.ack(id);
    } catch (err) {
      notePause(err);
      // Retried as ack-only: an expired request is never run, whatever happens to its ack.
      for (const id of ids) ackPending.add(id);
      stats.ackFailures += 1;
      log({ level: 'warn', event: 'rpc.ack-failed', error: describeListenerError(err) });
    }
    stats.expired += ids.length;
    newlyExpired += ids.length;
  };

  const ackOnly = async (id: string): Promise<CleoRpcMessageOutcome> => {
    try {
      await mailbox.ack(id);
      ackPending.delete(id);
      log({ level: 'info', event: 'rpc.ack-retried', mailId: id });
      return 'replied';
    } catch (err) {
      notePause(err);
      stats.ackFailures += 1;
      log({
        level: 'warn',
        event: 'rpc.ack-failed',
        mailId: id,
        error: describeListenerError(err),
      });
      return 'ack-failed';
    }
  };

  const processOne = async (row: CleoRpcInboxHeader): Promise<CleoRpcMessageOutcome> => {
    const started = now();
    if (ackPending.has(row.id)) return ackOnly(row.id);
    const kept = finished.get(row.id);
    if (kept) return deliver(row, kept, started);
    let opened: CleoRpcOpenedMail;
    try {
      opened = await mailbox.open(row.id);
    } catch (err) {
      stats.openFailures += 1;
      log({
        level: 'warn',
        event: 'rpc.open-failed',
        mailId: row.id,
        error: describeListenerError(err),
      });
      return 'open-failed';
    }
    let envelope: unknown;
    const body = typeof opened.body === 'string' ? opened.body : '';
    if (Buffer.byteLength(body, 'utf8') > CLEO_RPC_LISTENER_MAX_BODY_BYTES) {
      envelope = { rpc_id: null, oversized: true };
    } else {
      try {
        envelope = JSON.parse(body) as unknown;
      } catch {
        envelope = null;
      }
    }
    const senderAddress =
      typeof opened.senderAddress === 'string' && opened.senderAddress.length > 0
        ? opened.senderAddress
        : null;
    const senderKeyId =
      senderAddress !== null &&
      typeof opened.senderKeyId === 'string' &&
      opened.senderKeyId.length > 0
        ? opened.senderKeyId
        : '';
    const taskHandler =
      opts.taskHandler && isTaskV1RequestHeader(row) ? opts.taskHandler : undefined;
    let taskReply: TaskV1RpcReply | null = null;
    let res: CleoRpcResponse | null = null;
    try {
      if (taskHandler) {
        taskReply = await taskHandler.handle({
          envelope: opened.envelope,
          body,
          auth: {
            senderKeyId,
            ...(senderAddress !== null ? { senderAddress } : {}),
          },
        });
      } else {
        res = await handler.handle(
          envelope,
          {
            senderKeyId,
            ...(senderAddress !== null ? { senderAddress } : {}),
          },
          () => row.sentAt !== undefined && now() - row.sentAt <= maxWriteAge,
        );
        if (res.status === 'refused' && res.reason === 'request-expired') {
          await closeExpired([row]);
          return 'expired';
        }
      }
    } catch (err) {
      if (err instanceof TaskV1PendingError) {
        stats.deferred += 1;
        log({ level: 'info', event: 'rpc.task-pending', mailId: row.id });
        return 'deferred';
      }
      if (isCleoRpcKeySourceUnavailable(err)) {
        // Not an untrusted sender: the keys that decide it are unavailable.
        // Leave the mail unacked, send nothing, and let the loop back off.
        stats.deferred += 1;
        log({
          level: 'warn',
          event: 'rpc.key-source-unavailable',
          mailId: row.id,
          error: describeListenerError(err),
        });
        return 'key-deferred';
      }
      // The handler never throws for caller input; a throw is a host fault.
      // Leave the mail unacked so a later poll retries it.
      stats.openFailures += 1;
      log({
        level: 'error',
        event: 'rpc.handler-threw',
        mailId: row.id,
        error: describeListenerError(err),
      });
      return 'open-failed';
    }
    const base = taskHandler
      ? {
          mailId: row.id,
          rpcId: row.id,
          status: taskReply?.metadata.task.stage ?? 'refused',
          tool: taskReply ? `task.${taskReply.metadata.task.op}` : 'task',
          ...(taskReply?.metadata.task.code ? { reason: taskReply.metadata.task.code } : {}),
        }
      : {
          mailId: row.id,
          rpcId: res!.rpc_id,
          status: res!.status,
          ...('tool' in res! && typeof res!.tool === 'string' ? { tool: res!.tool } : {}),
          ...('reason' in res! && typeof res!.reason === 'string' ? { reason: res!.reason } : {}),
        };
    if (
      taskHandler
        ? taskReply === null
        : res!.rpc_id === null || ('reason' in res! && res!.reason === 'unauthenticated-sender')
    ) {
      // Unauthenticated sender or unparseable envelope: nothing to correlate a
      // reply with, and replying would reflect forged mail. Ack and drop.
      try {
        await mailbox.ack(row.id);
      } catch (err) {
        notePause(err);
        ackPending.add(row.id);
        stats.ackFailures += 1;
        log({ level: 'warn', event: 'rpc.ack-failed', ...base, error: describeListenerError(err) });
        return 'ack-failed';
      }
      stats.dropped += 1;
      log({ level: 'warn', event: 'rpc.dropped', ...base, durationMs: now() - started });
      return 'dropped';
    }
    let out = res;
    let replyBody = taskHandler ? taskReply!.body : JSON.stringify(res);
    const bytes = Buffer.byteLength(replyBody, 'utf8');
    if (!taskHandler && bytes > CLEO_RPC_LISTENER_MAX_BODY_BYTES) {
      // The relay refuses it for good; retrying would block the batch forever (T14886).
      out = cleoRpcResponseTooLarge({ ...res!, rpc_id: res!.rpc_id! }, bytes);
      replyBody = JSON.stringify(out);
      stats.oversizedReplies += 1;
      log({ level: 'warn', event: 'rpc.reply-oversized', ...base, responseBytes: bytes });
    }
    const done: Finished = {
      base,
      taskReply,
      reply: {
        thread: opened.thread ?? null,
        subject: taskHandler ? taskReply!.subject : replySubject(out!),
        body: replyBody,
        idempotencyKey: taskHandler ? taskReply!.idempotencyKey : 'cleo-rpc-reply:' + row.id,
        ...(taskHandler
          ? {
              metadata: taskReply!.metadata,
              kind: taskReply!.kind,
              needsReply: taskReply!.needsReply,
            }
          : {}),
      },
    };
    finished.set(row.id, done);
    return deliver(row, done, started);
  };

  /** Send a finished answer and ack its request. A transient failure keeps the answer for a later poll. */
  const deliver = async (
    row: CleoRpcInboxHeader,
    { base, reply, taskReply }: Finished,
    started: number,
  ): Promise<CleoRpcMessageOutcome> => {
    try {
      const sentReply = await mailbox.reply({
        ...reply,
        to: row.from,
        inReplyTo: row.id,
      });
      if (taskReply) await opts.taskHandler?.markSent?.(taskReply, sentReply.id);
    } catch (err) {
      notePause(err);
      const duplicateId = duplicateReplyId(err);
      if (duplicateId !== null) {
        try {
          if (taskReply) await opts.taskHandler?.markSent?.(taskReply, duplicateId);
        } catch (markErr) {
          stats.replyFailures += 1;
          log({
            level: 'warn',
            event: 'rpc.reply-failed',
            ...base,
            error: describeListenerError(markErr),
          });
          return 'reply-failed';
        }
      } else if (isNonRetryableReplyError(err)) {
        // Resending cannot succeed: ack so the request never stalls the inbox.
        stats.replyDropped += 1;
        log({
          level: 'error',
          event: 'rpc.reply-dropped',
          ...base,
          error: describeListenerError(err),
        });
        finished.delete(row.id);
        try {
          await mailbox.ack(row.id);
        } catch (ackErr) {
          notePause(ackErr);
          ackPending.add(row.id);
          stats.ackFailures += 1;
          log({
            level: 'warn',
            event: 'rpc.ack-failed',
            ...base,
            error: describeListenerError(ackErr),
          });
          return 'ack-failed';
        }
        return 'reply-dropped';
      } else {
        stats.replyFailures += 1;
        log({
          level: 'warn',
          event: 'rpc.reply-failed',
          ...base,
          error: describeListenerError(err),
        });
        return 'reply-failed';
      }
    }
    finished.delete(row.id);
    try {
      await mailbox.ack(row.id);
    } catch (err) {
      notePause(err);
      ackPending.add(row.id);
      stats.ackFailures += 1;
      log({ level: 'warn', event: 'rpc.ack-failed', ...base, error: describeListenerError(err) });
      return 'ack-failed';
    }
    stats.replied += 1;
    log({ level: 'info', event: 'rpc.replied', ...base, durationMs: now() - started });
    return 'replied';
  };

  /**
   * Run rows through a pool of `concurrency` workers. Each worker checks the
   * abort signal (and a key-source outage or a pause of the relay) before taking the next row, so an
   * abort stops between queued rows; rows not started stay unacked for a
   * later poll (PR #3107 review N5).
   *
   * @returns `progressed`: rows that completed (replied, dropped or ack-retried);
   *   `deferred`: rows left unacked for a pending task outcome or key-source outage.
   */
  const drain = async (
    rows: CleoRpcInboxHeader[],
  ): Promise<{ progressed: number; deferred: number }> => {
    let next = 0;
    let progressed = 0;
    let deferred = 0;
    let keyDeferred = 0;
    const worker = async (): Promise<void> => {
      while (next < rows.length && !signal?.aborted && keyDeferred === 0 && pauseMs === 0) {
        const row = rows[next++];
        if (!row) continue;
        try {
          const outcome = await processOne(row);
          if (
            outcome === 'replied' ||
            outcome === 'dropped' ||
            outcome === 'reply-dropped' ||
            outcome === 'expired'
          ) {
            progressed += 1;
          } else if (outcome === 'deferred' || outcome === 'key-deferred') {
            deferred += 1;
            if (outcome === 'key-deferred') keyDeferred += 1;
          }
        } finally {
          inFlight.delete(row.id);
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, worker));
    } finally {
      // Rows never started (abort / outage) must be pickable by a later poll.
      for (const row of rows) inFlight.delete(row.id);
    }
    return { progressed, deferred };
  };

  const loop = async (): Promise<CleoRpcListenerStats> => {
    log({ level: 'info', event: 'listener.start' });
    let backoff = 0;
    /** Backoff for batches that made no progress (all failed or deferred). */
    let stall = 0;
    let polls = 0;
    while (!signal?.aborted) {
      let work: CleoRpcInboxHeader[] = [];
      pauseMs = 0;
      try {
        // Skipped (non-rpc) rows stay in the inbox: widen the page past them in
        // the same poll so they can never starve real requests.
        let limit = Math.min(500, batch + skippedIds.size);
        for (;;) {
          const rows = await mailbox.list({ limit });
          stats.polls += 1;
          const list = Array.isArray(rows) ? rows : [];
          for (const row of list) {
            if (!row || typeof row.id !== 'string' || inFlight.has(row.id)) continue;
            if (work.some((w) => w.id === row.id)) continue;
            if (
              !(opts.taskHandler && isTaskV1RequestHeader(row)) &&
              !isCleoRpcRequestHeader(row, accept)
            ) {
              if (!skippedIds.has(row.id)) {
                if (skippedIds.size >= 450) skippedIds.clear();
                skippedIds.add(row.id);
                stats.skipped += 1;
                log({ level: 'debug', event: 'rpc.skipped', mailId: row.id });
              }
              continue;
            }
            work.push(row);
          }
          const wider = Math.min(500, batch + skippedIds.size);
          if (work.length >= batch || list.length < limit || wider <= limit) break;
          limit = wider;
        }
        backoff = 0;
        longPauseNamed = false;
      } catch (err) {
        stats.pollErrors += 1;
        notePause(err);
        backoff =
          pauseMs > 0 ? pauseMs : backoff === 0 ? pollMs : Math.min(maxBackoff, backoff * 2);
        log({
          level: 'warn',
          event: 'listener.poll-failed',
          backoffMs: backoff,
          error: describeListenerError(err),
        });
        polls += 1;
        if (opts.maxPolls !== undefined && polls >= opts.maxPolls) break;
        await sleep(backoff, signal);
        if (pauseMs > 0) backoff = 0;
        continue;
      }
      const old = work.filter(
        (row) => !ackPending.has(row.id) && !finished.has(row.id) && isOlder(row),
      );
      if (old.length > 0) await closeExpired(old);
      const open = work.filter((row) => !old.includes(row));
      // Somebody may still wait for the newest one. Rows without a time keep their order.
      open.sort((a, b) => (b.sentAt ?? 0) - (a.sentAt ?? 0));
      work = open.slice(0, batch);
      for (const row of work) inFlight.add(row.id);
      const result = work.length > 0 ? await drain(work) : { progressed: 0, deferred: 0 };
      const undelivered = open.filter((row) => finished.has(row.id)).length;
      const waiting = open.length - result.progressed - undelivered;
      if (newlyExpired > 0 || waiting !== lastWaiting || undelivered !== lastUndelivered) {
        log({
          level: 'info',
          event: 'listener.backlog',
          waiting,
          undelivered,
          expired: newlyExpired,
        });
        newlyExpired = 0;
        lastUndelivered = undelivered;
        lastWaiting = waiting;
      }
      polls += 1;
      if (opts.maxPolls !== undefined && polls >= opts.maxPolls) break;
      if (signal?.aborted) break;
      if (pauseMs > 0) {
        // Every other call would be refused too, and would count against the limit.
        log({ level: 'warn', event: 'listener.paused', backoffMs: pauseMs });
        await sleep(pauseMs, signal);
        continue;
      }
      if (work.length > 0 && (result.progressed === 0 || result.deferred > 0)) {
        // Nothing moved (or the key set is down): never spin hot on stuck rows
        // and never head-of-line block newer mail. Back off exponentially.
        stall = stall === 0 ? pollMs : Math.min(maxBackoff, stall * 2);
        stats.stalledBatches += 1;
        log({ level: 'warn', event: 'listener.batch-stalled', backoffMs: stall });
        await sleep(stall, signal);
        continue;
      }
      stall = 0;
      // A full batch that was done completely (closing old requests counts, too) means more may be
      // waiting: poll again at once. After a failure always rest first.
      if (work.length + old.length < batch || result.progressed < work.length)
        await sleep(pollMs, signal);
    }
    log({ level: 'info', event: 'listener.stop' });
    return { ...stats };
  };

  const done = loop();
  return { done, stats: () => ({ ...stats }) };
}

// ---------------------------------------------------------------------------
// Per-caller host sessions
// ---------------------------------------------------------------------------

/** Options for {@link createCleoRpcSessionResolver}. */
export interface CleoRpcSessionResolverOptions {
  /** Creates a live host session for a verified remote caller and returns its id. */
  createSession: (caller: CleoRpcCaller, auth?: CleoRpcAuth) => Promise<string>;
  /** Ends a session created here (on {@link CleoRpcSessionResolver.endAll}). */
  endSession?: (sessionId: string) => Promise<void>;
  /** Liveness check for a cached id; an ended session is recreated. */
  isSessionLive?: (sessionId: string) => Promise<boolean>;
  /**
   * Ops that may CREATE a session (default: mutate ops and
   * {@link CLEO_RPC_SESSION_BOUND_OPERATIONS}). Other ops reuse an existing
   * caller session but never create one (reads do not create sessions).
   */
  createsFor?: (op: string) => boolean;
  /** Set of mutate op keys (`tasks.add`) for the default `createsFor`. */
  mutateOps?: ReadonlySet<string>;
}

/** A per-caller session resolver for `CleoRpcHandlerOptions.resolveSession`. */
export interface CleoRpcSessionResolver {
  /** Plug into `CleoRpcHandlerOptions.resolveSession`. Throws when creation fails (the handler fails closed). */
  resolveSession(caller: CleoRpcCaller, op: string, auth?: CleoRpcAuth): Promise<string | null>;
  /** Live caller key → session id entries. */
  sessions(): ReadonlyMap<string, string>;
  /** End every session this resolver created (graceful shutdown). */
  endAll(): Promise<void>;
}

/** The stable key of one remote caller, including its verified transport identity when present. */
export function cleoRpcCallerKey(caller: CleoRpcCaller, auth?: CleoRpcAuth): string {
  return [
    caller.org_id,
    caller.project_id,
    auth?.senderKeyId ?? '',
    auth?.senderAddress ?? '',
    caller.agent_label,
  ].join('\u0000');
}

/** A restart-stable, remote-only session id derived from the verified caller identity. */
export function cleoRpcSessionId(caller: CleoRpcCaller, auth: CleoRpcAuth): string {
  if (!auth.senderKeyId || !auth.senderAddress) {
    throw new TypeError('cleoRpcSessionId requires a verified sender key and address');
  }
  const digest = createHash('sha256')
    .update(cleoRpcCallerKey(caller, auth))
    .digest('hex')
    .slice(0, 24);
  return `ses_cleo_rpc_${digest}`;
}

/**
 * One host CLEO session per remote caller and verified transport identity,
 * created on the first op that needs one and reused after. Concurrent first
 * calls share one creation. Nothing here reads `CLEO_SESSION_ID` or the
 * terminal binding: a remote caller never acts as the host's own session.
 *
 * @param opts - How to create, end and check sessions.
 * @returns The resolver.
 */
export function createCleoRpcSessionResolver(
  opts: CleoRpcSessionResolverOptions,
): CleoRpcSessionResolver {
  if (typeof opts?.createSession !== 'function') {
    throw new TypeError('createCleoRpcSessionResolver: createSession is required');
  }
  const bound = new Set(CLEO_RPC_SESSION_BOUND_OPERATIONS);
  const creates =
    opts.createsFor ?? ((op: string) => bound.has(op) || (opts.mutateOps?.has(op) ?? false));
  const live = new Map<string, string>();
  const pending = new Map<string, Promise<string>>();
  const created = new Set<string>();

  const create = (key: string, caller: CleoRpcCaller, auth?: CleoRpcAuth): Promise<string> => {
    const running = pending.get(key);
    if (running) return running;
    const p = (async () => {
      const id = await opts.createSession(caller, auth);
      if (typeof id !== 'string' || id.trim().length === 0) {
        throw new Error('createSession returned no session id');
      }
      live.set(key, id);
      created.add(id);
      return id;
    })().finally(() => pending.delete(key));
    pending.set(key, p);
    return p;
  };

  return {
    async resolveSession(
      caller: CleoRpcCaller,
      op: string,
      auth?: CleoRpcAuth,
    ): Promise<string | null> {
      const key = cleoRpcCallerKey(caller, auth);
      const cached = live.get(key);
      if (cached !== undefined) {
        if (!opts.isSessionLive || (await opts.isSessionLive(cached))) return cached;
        live.delete(key);
      }
      if (!creates(op)) return pending.has(key) ? (pending.get(key) ?? null) : null;
      return create(key, caller, auth);
    },
    sessions: () => new Map(live),
    async endAll(): Promise<void> {
      const ids = [...created];
      created.clear();
      live.clear();
      if (!opts.endSession) return;
      for (const id of ids) {
        try {
          await opts.endSession(id);
        } catch {
          // Best-effort on shutdown.
        }
      }
    },
  };
}
