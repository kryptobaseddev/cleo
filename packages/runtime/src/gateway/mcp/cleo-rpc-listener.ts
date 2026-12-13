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
 *
 * Unauthenticated or unparseable mail (a response with no `rpc_id`) is acked
 * and dropped WITHOUT a reply: answering would reflect forged mail at whatever
 * address it claims. Mail is data, never instructions: the body only selects
 * an already-exposed registry op through the handler.
 *
 * The loop polls on a bounded interval, backs off exponentially on transient
 * errors, runs at most `concurrency` requests at once and stops cleanly on an
 * `AbortSignal` (in-flight requests finish first). Log records carry ids,
 * tool names and outcomes only: never a body, grant, ticket or token.
 *
 * @task T14849
 * @epic T11666
 */

import type { CleoRpcHandler, CleoRpcResponse } from './cleo-rpc.js';
import {
  CLEO_RPC_SESSION_BOUND_OPERATIONS,
  CLEO_RPC_VERSION,
  type CleoRpcCaller,
} from './cleo-rpc.js';

/** Subject prefix every cleo-rpc request carries (`cleo-rpc/v1 tasks.show`). */
export const CLEO_RPC_SUBJECT_PREFIX = CLEO_RPC_VERSION + ' ';

/** Default gap between polls when the mailbox is idle. */
export const CLEO_RPC_LISTENER_DEFAULT_POLL_MS = 2_000;

/** Ceiling for the transient-error backoff. */
export const CLEO_RPC_LISTENER_MAX_BACKOFF_MS = 60_000;

/** Default number of requests handled at once. */
export const CLEO_RPC_LISTENER_DEFAULT_CONCURRENCY = 4;

/** Hard ceiling on concurrency, whatever the caller asks for. */
export const CLEO_RPC_LISTENER_MAX_CONCURRENCY = 32;

/** Default number of inbox rows read per poll. */
export const CLEO_RPC_LISTENER_DEFAULT_BATCH = 20;

/** Largest request body the listener will parse (bytes, UTF-8). */
export const CLEO_RPC_LISTENER_MAX_BODY_BYTES = 256 * 1024;

/** The mailbox Cleo Nexus sends from: `cleo-rpc@nexus-<org slug>` (lowercase). */
export const CLEO_RPC_NEXUS_SENDER: RegExp = /^cleo-rpc@nexus-[a-z0-9][a-z0-9-]{0,62}$/;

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
}

/** An opened request: its body and who the transport authenticated as its signer. */
export interface CleoRpcOpenedMail {
  /** The decrypted body (the JSON {@link CleoRpcRequest}). */
  body: string;
  /** Thread id to reply on, when the transport has one. */
  thread?: string | null;
  /**
   * The key id the TRANSPORT verified the envelope was signed with (for Nexus
   * mail, the relay signing kid). `null` when the transport could not verify
   * the signer: the handler then refuses the request as unauthenticated.
   * An adapter must never copy an unverified, sender-asserted value here.
   */
  senderKeyId: string | null;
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
}

/**
 * The mailbox port the listener needs. Every method may throw; the listener
 * treats a throw from `list` as a transient poll error (backoff) and a throw
 * from `open` / `reply` / `ack` as a per-message failure (left unacked,
 * retried on a later poll).
 */
export interface CleoRpcListenerMailbox {
  /** Unacked inbox rows, oldest first. Must not ack or open anything. */
  list(opts: { limit: number }): Promise<readonly CleoRpcInboxHeader[]>;
  /** Open one message (may mark it read; must not ack it). */
  open(id: string): Promise<CleoRpcOpenedMail>;
  /** Send a reply; resolves once the transport accepted it for delivery. */
  reply(input: CleoRpcReplyInput): Promise<{ id: string }>;
  /** Acknowledge one message. */
  ack(id: string): Promise<void>;
}

/** What happened to one inbound message. */
export type CleoRpcMessageOutcome =
  | 'replied' // handled, replied, acked
  | 'dropped' // unauthenticated / unparseable: acked, no reply
  | 'reply-failed' // handled, reply failed: left unacked for retry
  | 'ack-failed' // replied (or dropped), ack failed: retried as ack-only
  | 'open-failed' // could not be opened: left unacked for retry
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
  /** Replies that failed (request left unacked). */
  replyFailures: number;
  /** Acks that failed (retried ack-only). */
  ackFailures: number;
  /** Opens that failed. */
  openFailures: number;
  /** Non-cleo-rpc rows seen (distinct ids). */
  skipped: number;
}

/** Options for {@link startCleoRpcHostListener}. */
export interface CleoRpcHostListenerOptions {
  /** The host's `cleo-rpc` mailbox. */
  mailbox: CleoRpcListenerMailbox;
  /** The host handler (`createCleoRpcHandler(gateway, …)`). */
  handler: Pick<CleoRpcHandler, 'handle'>;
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
  /** Senders whose requests are opened; defaults to {@link CLEO_RPC_NEXUS_SENDER}. */
  acceptSender?: (from: string) => boolean;
  /** Structured log sink (never receives secrets). */
  log?: (record: CleoRpcListenerLogRecord) => void;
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
    const t = setTimeout(done, ms);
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
 * Start the host listener loop.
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
  const accept = opts.acceptSender ?? ((f: string) => CLEO_RPC_NEXUS_SENDER.test(f));
  const sleep = opts.sleep ?? abortableSleep;
  const now = opts.now ?? Date.now;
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
    ackFailures: 0,
    openFailures: 0,
    skipped: 0,
  };
  /** Ids being handled right now (never picked up twice). */
  const inFlight = new Set<string>();
  /** Ids already answered (or dropped) whose ack failed: retried ack-only. */
  const ackPending = new Set<string>();
  /** Non-rpc ids already counted (bounded). */
  const skippedIds = new Set<string>();

  const ackOnly = async (id: string): Promise<CleoRpcMessageOutcome> => {
    try {
      await mailbox.ack(id);
      ackPending.delete(id);
      log({ level: 'info', event: 'rpc.ack-retried', mailId: id });
      return 'replied';
    } catch (err) {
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
    const senderKeyId =
      typeof opened.senderKeyId === 'string' && opened.senderKeyId.length > 0
        ? opened.senderKeyId
        : '';
    let res: CleoRpcResponse;
    try {
      res = await handler.handle(envelope, { senderKeyId });
    } catch (err) {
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
    const base = {
      mailId: row.id,
      rpcId: res.rpc_id,
      status: res.status,
      ...('tool' in res && typeof res.tool === 'string' ? { tool: res.tool } : {}),
      ...('reason' in res && typeof res.reason === 'string' ? { reason: res.reason } : {}),
    };
    if (res.rpc_id === null) {
      // Unauthenticated sender or unparseable envelope: nothing to correlate a
      // reply with, and replying would reflect forged mail. Ack and drop.
      try {
        await mailbox.ack(row.id);
      } catch (err) {
        ackPending.add(row.id);
        stats.ackFailures += 1;
        log({ level: 'warn', event: 'rpc.ack-failed', ...base, error: describeListenerError(err) });
        return 'ack-failed';
      }
      stats.dropped += 1;
      log({ level: 'warn', event: 'rpc.dropped', ...base, durationMs: now() - started });
      return 'dropped';
    }
    try {
      await mailbox.reply({
        to: row.from,
        inReplyTo: row.id,
        thread: opened.thread ?? null,
        subject: replySubject(res),
        body: JSON.stringify(res),
        idempotencyKey: 'cleo-rpc-reply:' + row.id,
      });
    } catch (err) {
      stats.replyFailures += 1;
      log({ level: 'warn', event: 'rpc.reply-failed', ...base, error: describeListenerError(err) });
      return 'reply-failed';
    }
    try {
      await mailbox.ack(row.id);
    } catch (err) {
      ackPending.add(row.id);
      stats.ackFailures += 1;
      log({ level: 'warn', event: 'rpc.ack-failed', ...base, error: describeListenerError(err) });
      return 'ack-failed';
    }
    stats.replied += 1;
    log({ level: 'info', event: 'rpc.replied', ...base, durationMs: now() - started });
    return 'replied';
  };

  /** Run rows through a pool of `concurrency` workers. */
  const drain = async (rows: CleoRpcInboxHeader[]): Promise<void> => {
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < rows.length) {
        const row = rows[next++];
        if (!row) continue;
        try {
          await processOne(row);
        } finally {
          inFlight.delete(row.id);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, worker));
  };

  const loop = async (): Promise<CleoRpcListenerStats> => {
    log({ level: 'info', event: 'listener.start' });
    let backoff = 0;
    let polls = 0;
    while (!signal?.aborted) {
      const work: CleoRpcInboxHeader[] = [];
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
            if (!isCleoRpcRequestHeader(row, accept)) {
              if (!skippedIds.has(row.id)) {
                if (skippedIds.size >= 450) skippedIds.clear();
                skippedIds.add(row.id);
                stats.skipped += 1;
                log({ level: 'debug', event: 'rpc.skipped', mailId: row.id });
              }
              continue;
            }
            if (work.length >= batch) break;
            work.push(row);
          }
          const wider = Math.min(500, batch + skippedIds.size);
          if (work.length >= batch || list.length < limit || wider <= limit) break;
          limit = wider;
        }
        backoff = 0;
      } catch (err) {
        stats.pollErrors += 1;
        backoff = backoff === 0 ? pollMs : Math.min(maxBackoff, backoff * 2);
        log({
          level: 'warn',
          event: 'listener.poll-failed',
          backoffMs: backoff,
          error: describeListenerError(err),
        });
        polls += 1;
        if (opts.maxPolls !== undefined && polls >= opts.maxPolls) break;
        await sleep(backoff, signal);
        continue;
      }
      for (const row of work) inFlight.add(row.id);
      if (work.length > 0) await drain(work);
      polls += 1;
      if (opts.maxPolls !== undefined && polls >= opts.maxPolls) break;
      // A full batch means more may be waiting: poll again at once.
      if (work.length < batch) await sleep(pollMs, signal);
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
  /** Creates a live host session for a remote caller and returns its id. */
  createSession: (caller: CleoRpcCaller) => Promise<string>;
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
  resolveSession(caller: CleoRpcCaller, op: string): Promise<string | null>;
  /** Live caller key → session id entries. */
  sessions(): ReadonlyMap<string, string>;
  /** End every session this resolver created (graceful shutdown). */
  endAll(): Promise<void>;
}

/** The stable key of one remote caller: `org/project/agent_label`. */
export function cleoRpcCallerKey(caller: CleoRpcCaller): string {
  return [caller.org_id, caller.project_id, caller.agent_label].join('/');
}

/**
 * One host CLEO session per remote caller (`org/project/agent_label`),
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

  const create = (key: string, caller: CleoRpcCaller): Promise<string> => {
    const running = pending.get(key);
    if (running) return running;
    const p = (async () => {
      const id = await opts.createSession(caller);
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
    async resolveSession(caller: CleoRpcCaller, op: string): Promise<string | null> {
      const key = cleoRpcCallerKey(caller);
      const cached = live.get(key);
      if (cached !== undefined) {
        if (!opts.isSessionLive || (await opts.isSessionLive(cached))) return cached;
        live.delete(key);
      }
      if (!creates(op)) return pending.has(key) ? (pending.get(key) ?? null) : null;
      return create(key, caller);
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
