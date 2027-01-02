/**
 * Relay-direct mailbox for the cleo-rpc host listener (Unified MCP Hub Phase 1.7b).
 *
 * The default listener mailbox (cleo-rpc-agentmbx.ts) rides the local AgentMBX
 * daemon. A daemon authenticates to relay-cf by the project's admitted host list
 * only, so on a relay project that admits CLEO hosts by Nexus grant alone
 * (NEXUS_PROJECTS on, RELAY_HOSTS_<ID> unset; staging cleo) the daemon is never
 * admitted and Nexus's sends end in "target not enrolled".
 *
 * This adapter talks to relay-cf directly with the stateless agentmbx/relay
 * client (agentmbx >= 0.5.65, loaded at run time: no package dependency):
 *
 *   - every hop carries the host's Nexus grant_v1 (x-mbx-grant), fetched from
 *     Nexus with the host request signature (no user token) and refreshed after
 *     refresh_after;
 *   - list() pulls, opens (host signature + sealed body verified by agentmbx)
 *     and keeps the opened envelopes in memory; nothing is acked there;
 *   - open() reports a sender key id only when the envelope's sig.key equals the
 *     fingerprint of the key relay-cf authenticated, so the listener's
 *     allowedSenderKeyIds check (Nexus relay key set or --signer-key pins)
 *     stays the trust anchor;
 *   - reply() seals to the requesting Nexus host's key (the relay-authenticated
 *     sender key of the request) and is idempotent per idempotency key;
 *   - ack() records the message as done and acks the relay cumulatively through
 *     the highest seq whose predecessors are all done (relay acks are
 *     ack-through), so out-of-order completions never ack unfinished mail.
 *
 * Delivery stays at least once: a crash before ackThrough redelivers.
 * Reply idempotency is per process, like the handler's mutation cache (see
 * startCleoRpcHostListener): replies carry the stable key `cleo-rpc-reply:<id>`,
 * so a reply re-sent after a restart is the same envelope id, and relay-cf
 * answers a re-push of an id it already holds as duplicate (or conflict for a
 * fresh seal), never as a second delivery. A mutation redelivered after a
 * restart can run again within its grant's lifetime; that is the documented
 * at-least-once contract, not something the reply map could prevent.
 *
 * @module gateway/mcp/cleo-rpc-relay-direct
 */

import type {
  CleoRpcInboxHeader,
  CleoRpcListenerMailbox,
  CleoRpcOpenedMail,
  CleoRpcReplyInput,
} from './cleo-rpc-listener.js';
import { NEXUS_JWKS_DEFAULT_MIN_REFRESH_MS } from './nexus-jwks.js';
import type { AgentMbxTaskModule } from './task-v1.js';

/** A pulled relay item (agentmbx/relay PulledItem). */
export interface RelayDirectPulledItem {
  seq: number;
  kind: string;
  item_id: string;
  sender_pubkey: string;
  wire_b64: string;
}

/** One pull page (agentmbx/relay PullPage). */
export interface RelayDirectPullPage {
  epoch: string;
  head_seq: number;
  items: RelayDirectPulledItem[];
  last_seq: number;
  more: boolean;
}

/** The envelope fields this adapter reads. */
export interface RelayDirectEnvelope {
  id: string;
  from: string;
  to: string[];
  subject?: string | null;
  body: string;
  kind?: string;
  thread?: string | null;
  sig?: { key?: unknown; host?: unknown; alg?: unknown; value?: unknown } | null;
  meta?: Record<string, unknown> | null;
}

/** agentmbx/relay OpenedItem. */
export type RelayDirectOpenedItem =
  | {
      ok: true;
      seq: number;
      item_id: string;
      kind: 'envelope';
      sender_pubkey: string;
      sender_fp: string;
      sender_host: string;
      sender_agent: string;
      envelope: RelayDirectEnvelope;
    }
  | { ok: false; seq: number; item_id: string; kind: string; reason: string };

/** The part of an agentmbx/relay StatelessRelayClient this adapter uses. */
export interface RelayDirectClient {
  pull(o: { after?: number; limit?: number; epoch?: string }): Promise<RelayDirectPullPage>;
  openItem(
    item: RelayDirectPulledItem,
    options?: { senderKeys?: (host: string) => readonly string[] | undefined },
  ): Promise<RelayDirectOpenedItem>;
  ackThrough(o: { epoch: string; through: number }): Promise<unknown>;
  sendEnvelope(
    input: {
      from: string;
      to: string[];
      subject: string;
      body: string;
      kind?: string;
      needs_reply?: boolean;
      metadata?: Record<string, unknown>;
      in_reply_to?: string | null;
      thread_id?: string;
      project?: string;
    },
    targets: { host_pubkey: string; host?: string; enc_pub?: string }[],
  ): Promise<{
    item_id: string;
    targets: {
      host_pubkey: string;
      status: string;
      seq: number | null;
      accept_verified: boolean;
    }[];
  }>;
  publishEncKey?(o?: { now?: number; ttlMs?: number }): Promise<unknown>;
}

/** A raw key pair as agentmbx stores it (base64 / base64url / PEM strings). */
export interface RelayDirectKeyPair {
  publicKey?: string;
  privateKey: string;
}

/** The part of the agentmbx/relay module this adapter uses. */
export interface AgentMbxRelayModule extends AgentMbxTaskModule {
  /** Exported by agentmbx/relay; older adapters without the typed error do not retry. */
  RelayError?: new (
    status: number,
    body: unknown,
    what: string,
  ) => Error & { readonly status: number };
  createStatelessRelayClient(opts: {
    relayUrl: string;
    project: string;
    host: string;
    hostKey: RelayDirectKeyPair;
    encKey: RelayDirectKeyPair;
    grant?: string;
    relayPubkey?: string;
  }): RelayDirectClient;
  hostSigner(k: RelayDirectKeyPair): {
    publicKey: string;
    sign(data: string): string | Promise<string>;
  };
}

/** Minimal fetch shape (tests inject). */
export type RelayDirectFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    redirect?: 'error';
    signal?: AbortSignal;
  },
) => Promise<{ status: number; json(): Promise<unknown> }>;

/** A Nexus grant_v1 for this host, with its refresh time (unix seconds). */
export interface NexusHostGrant {
  grant: string;
  exp: number;
  refreshAfter: number;
}

/** Options for {@link createNexusHostGrantSource}. */
export interface NexusHostGrantSourceOptions {
  /** Nexus API origin, e.g. https://api.staging.cleocode.dev. */
  apiUrl: string;
  /** The host enrolment id (POST /v1/host/enrolments). */
  enrolmentId: string;
  /** Signs a UTF-8 message with the enrolled Ed25519 host key; returns base64 or base64url. */
  sign: (message: string) => string | Promise<string>;
  fetch?: RelayDirectFetch;
  /** Wall clock, ms, for the signed host request. */
  now?: () => number;
  /** Monotonic clock, ms, for expiry duration and retry delays. */
  monotonicNow?: () => number;
  /** Random nonce (16-128 base64url chars). */
  nonce?: () => string;
  /** Deadline covers signing, response headers and body; defaults to 15s. */
  fetchTimeoutMs?: number;
}

const toB64url = (s: string): string =>
  s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function defaultNonce(): string {
  const b = new Uint8Array(24);
  globalThis.crypto.getRandomValues(b);
  return toB64url(Buffer.from(b).toString('base64'));
}

const GRANT_EXPIRY_MARGIN_SECONDS = 60;
const GRANT_FETCH_TIMEOUT_MS = 15_000;
const GRANT_RETRY_MIN_MS = 15_000;
const GRANT_RETRY_MAX_MS = 300_000;
const PULL_GRANT_REFRESH_MIN_MS = 30_000;

// Only documented host route reasons are useful in logs. An arbitrary response
// field may contain a secret; do not let reason/code become an error echo.
const HOST_GRANT_REASONS = new Set([
  'account-disabled',
  'host-revoked',
  'host-pending',
  'host-owner-left',
  'host-signature-malformed',
  'host-signature-expired',
  'host-signature-invalid',
  'host-signature-replayed',
  'ambiguous-credentials',
  'not-self',
  'two-factor-required',
  'enrolment-revoked',
  'enrolment-pending',
  'relay-signing-not-configured',
  'grant-fetch-timeout',
  'invalid-grant-response',
  'relay-grant-refused',
  'E_FORBIDDEN',
  'E_UNAUTHENTICATED',
  'E_NOT_FOUND',
  'E_RATE_LIMIT',
]);

/** A grant fetch failure (no grant: the listener backs off). */
export class NexusHostGrantError extends Error {
  /** HTTP status, 0 for a transport failure. */
  readonly status: number;
  /** Nexus reason, when it sent one. */
  readonly reason: string | null;
  constructor(status: number, reason: string | null) {
    const safeReason = reason !== null && HOST_GRANT_REASONS.has(reason) ? reason : null;
    super(
      'Nexus host grant unavailable (' +
        (status || 'transport') +
        (safeReason ? ': ' + safeReason : '') +
        ')',
    );
    this.status = status;
    this.reason = safeReason;
  }
}

/**
 * Fetches and caches this host's grant_v1 from
 * GET <api>/v1/host/enrolments/<id>/grant with the host request signature
 * (docs/ops/host-enrolments.md in cleo-nexus). Never logs or returns more than
 * the grant itself.
 *
 * @param o - Options.
 * @returns get(): the current grant, refreshed after refresh_after (or when expired).
 */
export function createNexusHostGrantSource(o: NexusHostGrantSourceOptions): {
  get(force?: boolean): Promise<NexusHostGrant>;
} {
  const now = o.now ?? Date.now;
  const monotonicNow = o.monotonicNow ?? (() => performance.now());
  const f: RelayDirectFetch = o.fetch ?? ((url, init) => fetch(url, init));
  const base = new URL(o.apiUrl).origin;
  if (!/^[0-9a-f-]{8,64}$/i.test(o.enrolmentId)) {
    throw new Error('enrolment id must be the UUID POST /v1/host/enrolments returned');
  }
  const target = '/v1/host/enrolments/' + o.enrolmentId + '/grant';
  let cached: NexusHostGrant | null = null;
  let inflight: Promise<NexusHostGrant> | null = null;
  let lastFailure: NexusHostGrantError | null = null;
  let retryAt = 0;
  let retryAtMonotonic = 0;
  let cachedAtWall = 0;
  let cachedAtMonotonic = 0;
  let failures = 0;
  const configuredTimeout = o.fetchTimeoutMs ?? GRANT_FETCH_TIMEOUT_MS;
  const timeoutMs = Number.isSafeInteger(configuredTimeout)
    ? Math.min(60_000, Math.max(1, configuredTimeout))
    : GRANT_FETCH_TIMEOUT_MS;

  // Preserve elapsed lifetime if the system wall clock moves backwards. A freshly
  // authenticated grant resets the anchor; a bad clock cannot extend an old grant.
  const cacheNow = (): number =>
    cached
      ? Math.max(now(), cachedAtWall + Math.max(0, monotonicNow() - cachedAtMonotonic))
      : now();
  const usable = (grant: NexusHostGrant | null, at: number): grant is NexusHostGrant =>
    grant !== null && Math.floor(at / 1000) < grant.exp - GRANT_EXPIRY_MARGIN_SECONDS;
  const transient = (err: NexusHostGrantError): boolean =>
    err.status === 0 ||
    err.status === 408 ||
    err.status === 429 ||
    (err.status >= 500 && err.status < 600);
  const authorityRefusal = (status: number): boolean =>
    status >= 400 && status < 500 && status !== 408 && status !== 429;

  async function fetchGrant(
    signal: AbortSignal,
    onStatus: (status: number) => void,
  ): Promise<NexusHostGrant> {
    const timestamp = String(Math.floor(now() / 1000));
    const nonce = (o.nonce ?? defaultNonce)();
    const message = ['nexus-host-request/v1', 'GET', target, timestamp, nonce].join('\n');
    const signature = toB64url(await o.sign(message));
    // A signer that returned after the deadline must not start a late request.
    signal.throwIfAborted();
    const res = await f(base + target, {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: {
        accept: 'application/json',
        'x-nexus-host-enrolment': o.enrolmentId,
        'x-nexus-host-timestamp': timestamp,
        'x-nexus-host-nonce': nonce,
        'x-nexus-host-signature': signature,
      },
    });
    onStatus(res.status);
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    signal.throwIfAborted();
    const data = (
      body && typeof body.data === 'object' && body.data !== null ? body.data : body
    ) as Record<string, unknown> | null;
    if (res.status !== 200) {
      const err =
        body && typeof body.error === 'object' && body.error !== null
          ? (body.error as Record<string, unknown>)
          : null;
      const details =
        err && typeof err.details === 'object' && err.details !== null
          ? (err.details as Record<string, unknown>)
          : null;
      const reason =
        typeof details?.reason === 'string'
          ? details.reason
          : typeof err?.code === 'string'
            ? err.code
            : null;
      throw new NexusHostGrantError(res.status, reason);
    }
    const exp = data?.exp;
    if (
      !data ||
      typeof data.grant !== 'string' ||
      data.grant.length === 0 ||
      typeof exp !== 'number' ||
      !Number.isSafeInteger(exp) ||
      exp <= Math.floor(now() / 1000) + GRANT_EXPIRY_MARGIN_SECONDS ||
      (data.refresh_after !== undefined &&
        (typeof data.refresh_after !== 'number' || !Number.isSafeInteger(data.refresh_after)))
    ) {
      throw new NexusHostGrantError(200, 'invalid-grant-response');
    }
    const refreshAfter = Math.min(
      typeof data.refresh_after === 'number' ? data.refresh_after : exp - 6 * 3600,
      exp - GRANT_EXPIRY_MARGIN_SECONDS,
    );
    return { grant: data.grant, exp, refreshAfter };
  }

  async function refresh(): Promise<NexusHostGrant> {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let observedStatus = 0;
    try {
      const deadline = new Promise<never>((_, refuse) => {
        timer = setTimeout(() => {
          // A stalled error body must not turn a known authority refusal into a retryable outage.
          const status = authorityRefusal(observedStatus) ? observedStatus : 0;
          refuse(new NexusHostGrantError(status, 'grant-fetch-timeout'));
          ctl.abort();
        }, timeoutMs);
      });
      // Promise.race also bounds an injected transport/body that ignores the
      // signal. A late response cannot update the cache.
      cached = await Promise.race([
        fetchGrant(ctl.signal, (status) => {
          observedStatus = status;
        }),
        deadline,
      ]);
      cachedAtWall = now();
      cachedAtMonotonic = monotonicNow();
      failures = 0;
      lastFailure = null;
      retryAt = 0;
      retryAtMonotonic = 0;
      return cached;
    } catch (error) {
      const err =
        error instanceof NexusHostGrantError
          ? error
          : new NexusHostGrantError(authorityRefusal(observedStatus) ? observedStatus : 0, null);
      lastFailure = err;
      const at = cacheNow();
      if (!transient(err) || !usable(cached, at)) cached = null;
      failures = Math.min(failures + 1, 6);
      let delay = Math.min(GRANT_RETRY_MAX_MS, GRANT_RETRY_MIN_MS * 2 ** (failures - 1));
      if (cached) delay = Math.min(delay, (cached.exp - GRANT_EXPIRY_MARGIN_SECONDS) * 1000 - at);
      // Either elapsed clock may release a retry. A backwards wall clock cannot
      // strand the listener indefinitely in the cooldown.
      retryAt = now() + delay;
      retryAtMonotonic = monotonicNow() + delay;
      throw err;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return {
    async get(force = false): Promise<NexusHostGrant> {
      const at = cacheNow();
      // Forced renewal may follow a relay rejection: do not reuse the old value.
      if (force) cached = null;
      if (!inflight) {
        if (!force && usable(cached, at) && Math.floor(at / 1000) < cached.refreshAfter)
          return cached;
        if (!force && lastFailure && now() < retryAt && monotonicNow() < retryAtMonotonic) {
          if (transient(lastFailure) && usable(cached, at)) return cached;
          throw lastFailure;
        }
        inflight = refresh().finally(() => {
          inflight = null;
        });
      }
      try {
        const grant = await inflight;
        if (cached !== grant || !usable(grant, cacheNow())) {
          if (cached === grant) cached = null;
          throw new NexusHostGrantError(200, 'invalid-grant-response');
        }
        return grant;
      } catch (err) {
        // An auth/validation refusal is not an outage. Do not serve an old
        // grant after it, or use a grant past its margin on the *new* clock.
        if (
          !force &&
          err instanceof NexusHostGrantError &&
          transient(err) &&
          usable(cached, cacheNow())
        )
          return cached;
        throw err;
      }
    },
  };
}

/** Options for {@link createRelayDirectRpcMailbox}. */
export interface RelayDirectRpcMailboxOptions {
  /** The loaded agentmbx/relay module. */
  relay: AgentMbxRelayModule;
  /** relay-cf origin, e.g. https://relay-staging.cleocode.dev. */
  relayUrl: string;
  /** Relay project slug, e.g. cleo. */
  project: string;
  /** This host's relay name: the enrolment's host_name. */
  host: string;
  /** Mailbox served on this host (default cleo-rpc). */
  as: string;
  hostKey: RelayDirectKeyPair;
  encKey: RelayDirectKeyPair;
  /** Current grant (a {@link createNexusHostGrantSource}). */
  grant: (force?: boolean) => Promise<{ grant: string }>;
  /** relay-cf's per-project accept key; when set, reply accepts must verify against it. */
  relayPubkey?: string;
  /** Raw public keys pinned for each sending host; required for an authenticated address. */
  senderKeys?: (host: string) => readonly string[] | undefined;
  /** Refresh sender keys before a pull; true forces a fetch after a pin miss. Failure leaves the poll unacknowledged. */
  refreshSenderKeys?: (force?: boolean) => Promise<void>;
  /** Minimum interval between forced refreshes for one unknown sender key. */
  pinRefreshIntervalMs?: number;
  /** Monotonic clock for bounded read-only 401 recovery (tests inject). */
  monotonicNow?: () => number;
  /** Pull page size (default 50). */
  pullLimit?: number;
  /** Called when acking quarantined mail from list() fails; the error never carries the grant. */
  onAckError?: (err: unknown) => void;
}

interface Held {
  seq: number;
  header: CleoRpcInboxHeader;
  opened: CleoRpcOpenedMail;
  senderPubkey: string;
  senderHost: string;
}

/**
 * A listener mailbox over relay-cf with a Nexus host grant.
 *
 * @param o - Options.
 * @returns The listener mailbox plus close() and a stats() snapshot.
 */
export function createRelayDirectRpcMailbox(
  o: RelayDirectRpcMailboxOptions,
): CleoRpcListenerMailbox & {
  stats(): {
    epoch: string | null;
    cursor: number;
    ackedThrough: number;
    held: number;
    quarantined: number;
  };
} {
  const limit = Math.max(1, Math.min(100, o.pullLimit ?? 50));
  let epoch: string | null = null;
  let cursor = 0;
  let ackedThrough = 0;
  let quarantined = 0;
  let encAdPublished = false;
  /** Opened, not yet acked, by message id. */
  const held = new Map<string, Held>();
  /** Every pulled seq not yet acked at the relay -> done? */
  const pending = new Map<number, boolean>();
  /** Reply idempotency: key -> sent item id. */
  const replies = new Map<string, string>();
  let lastGrant: string | null = null;
  let lastForcedPullRefresh: number | undefined;
  const monotonicNow = o.monotonicNow ?? (() => performance.now());
  const typedUnauthorized = (err: unknown): boolean =>
    typeof o.relay.RelayError === 'function' &&
    err instanceof o.relay.RelayError &&
    err.status === 401;
  let client: RelayDirectClient | null = null;
  const pinRetries = new Map<number, RelayDirectPulledItem>();
  const forcedPinRefreshAt = new Map<string, number>();
  const pinRefreshIntervalMs = Math.max(
    0,
    o.pinRefreshIntervalMs ?? NEXUS_JWKS_DEFAULT_MIN_REFRESH_MS,
  );

  async function getClient(force = false): Promise<RelayDirectClient> {
    const { grant } = await o.grant(force);
    if (!client || grant !== lastGrant) {
      client = o.relay.createStatelessRelayClient({
        relayUrl: o.relayUrl,
        project: o.project,
        host: o.host,
        hostKey: o.hostKey,
        encKey: o.encKey,
        grant,
        ...(o.relayPubkey ? { relayPubkey: o.relayPubkey } : {}),
      });
      lastGrant = grant;
    }
    if (!encAdPublished && client.publishEncKey) {
      // Best effort: lets other senders seal to this host without the enrolment's key.
      encAdPublished = true;
      await client.publishEncKey().catch(() => {
        encAdPublished = false;
      });
    }
    return client;
  }

  async function flushAcks(): Promise<void> {
    if (epoch === null) return;
    let through = ackedThrough;
    const seqs = [...pending.keys()].sort((a, b) => a - b);
    for (const s of seqs) {
      if (!pending.get(s)) break;
      through = s;
    }
    if (through <= ackedThrough) return;
    const c = await getClient();
    await c.ackThrough({ epoch, through });
    for (const s of seqs) if (s <= through) pending.delete(s);
    // Monotonic: concurrent flushes can finish out of order.
    ackedThrough = Math.max(ackedThrough, through);
  }

  function resetForEpoch(next: string): void {
    epoch = next;
    cursor = 0;
    ackedThrough = 0;
    held.clear();
    pending.clear();
    pinRetries.clear();
    forcedPinRefreshAt.clear();
  }

  return {
    async list({ limit: want }): Promise<readonly CleoRpcInboxHeader[]> {
      await o.refreshSenderKeys?.();
      let c = await getClient();
      const pullOptions = { after: cursor, limit, ...(epoch ? { epoch } : {}) };
      let page: RelayDirectPullPage;
      try {
        page = await c.pull(pullOptions);
      } catch (err) {
        // The stateless SDK exposes typed HTTP errors but the hosted relay has
        // no verified narrower expiry code. A 401 on this read-only pull may be
        // a grant rejected before local refresh_after; refresh the same signed
        // enrolment once, not a 403 or generic failure, and never replay writes.
        if (!typedUnauthorized(err)) throw err;
        const failed = c;
        if (client !== failed) {
          // Another operation already observed a new grant.
          c = await getClient();
        } else {
          const at = monotonicNow();
          if (
            lastForcedPullRefresh !== undefined &&
            at - lastForcedPullRefresh < PULL_GRANT_REFRESH_MIN_MS
          )
            throw new NexusHostGrantError(401, 'relay-grant-refused');
          lastForcedPullRefresh = at;
          c = await getClient(true);
        }
        if (c === failed) throw new NexusHostGrantError(401, 'relay-grant-refused');
        try {
          page = await c.pull(pullOptions);
        } catch (retryError) {
          if (typedUnauthorized(retryError))
            throw new NexusHostGrantError(401, 'relay-grant-refused');
          throw retryError;
        }
      }
      if (epoch !== null && page.epoch !== epoch) {
        // The relay store was restored or rotated: start over from its new epoch.
        resetForEpoch(page.epoch);
        return [];
      }
      epoch = page.epoch;
      const batch = new Map(pinRetries);
      for (const item of page.items) batch.set(item.seq, item);
      for (const item of [...batch.values()].sort((a, b) => a.seq - b.seq)) {
        cursor = Math.max(cursor, item.seq);
        let r = await c.openItem(item, { senderKeys: o.senderKeys });
        const pinMiss = (result: RelayDirectOpenedItem): boolean =>
          !result.ok && result.reason.startsWith('sender key is not pinned for ');
        if (pinMiss(r) && o.refreshSenderKeys) {
          const lastForced = forcedPinRefreshAt.get(item.sender_pubkey);
          const now = Date.now();
          if (lastForced === undefined || now - lastForced >= pinRefreshIntervalMs) {
            forcedPinRefreshAt.set(item.sender_pubkey, now);
            await o.refreshSenderKeys(true);
          }
          r = await c.openItem(item, { senderKeys: o.senderKeys });
        }
        if (!r.ok) {
          if (pinMiss(r) && o.refreshSenderKeys) {
            // A newly rotated key may not be published yet: retain the item and never ack it as quarantine.
            pinRetries.set(item.seq, item);
            pending.set(item.seq, false);
          } else {
            // Permanent quarantine: never handed to the listener; acked after everything before it is done.
            pinRetries.delete(item.seq);
            quarantined += 1;
            pending.set(item.seq, true);
          }
          continue;
        }
        pinRetries.delete(item.seq);
        forcedPinRefreshAt.delete(item.sender_pubkey);
        const env = r.envelope;
        const sigKey = env.sig && typeof env.sig.key === 'string' ? env.sig.key : null;
        pending.set(item.seq, false);
        held.set(env.id, {
          seq: item.seq,
          senderPubkey: r.sender_pubkey,
          senderHost: r.sender_host,
          header: {
            id: env.id,
            from: env.from,
            subject: typeof env.subject === 'string' ? env.subject : '',
            kind: typeof env.kind === 'string' ? env.kind : 'message',
          },
          opened: {
            body: typeof env.body === 'string' ? env.body : '',
            envelope: env,
            thread: typeof env.thread === 'string' ? env.thread : null,
            // Only the key relay-cf authenticated (and the envelope signature verified against) counts.
            senderKeyId: sigKey !== null && sigKey === r.sender_fp ? r.sender_fp : null,
            senderAddress: o.senderKeys ? env.from : null,
          },
        });
      }
      // Permanent quarantine can ack; an unresolved pin stays pending and retries on the next poll.
      try {
        await flushAcks();
      } catch (err) {
        // Visible, and never carries the grant: only the error code/name.
        o.onAckError?.(err);
      }
      return [...held.values()]
        .sort((a, b) => a.seq - b.seq)
        .slice(0, Math.max(0, want))
        .map((h) => h.header);
    },
    async open(id: string): Promise<CleoRpcOpenedMail> {
      const h = held.get(id);
      if (!h)
        throw Object.assign(new Error('message ' + id + ' is not held'), { code: 'E_NOT_FOUND' });
      return h.opened;
    },
    async reply(input: CleoRpcReplyInput): Promise<{ id: string }> {
      const key = input.idempotencyKey;
      const done = replies.get(key);
      if (done) return { id: done };
      const at = input.to.lastIndexOf('@');
      const toHost = (at < 0 ? '' : input.to.slice(at + 1)).toLowerCase();
      // Only the request itself names the reply target: its relay-authenticated sender key, and only while it is
      // held. There is no host -> key fallback, because a host name inside an envelope is sender-claimed: after an
      // epoch reset (held cleared) or for an unknown inReplyTo the reply is refused, never sealed to a guessed key.
      const req = held.get(input.inReplyTo);
      const hostPubkey =
        req && req.senderHost.toLowerCase() === toHost ? req.senderPubkey : undefined;
      if (!hostPubkey) {
        throw Object.assign(new Error('no relay-authenticated key is known for host ' + toHost), {
          code: 'E_REPLY_TARGET_UNKNOWN',
        });
      }
      const c = await getClient();
      const sent = await c.sendEnvelope(
        {
          from: o.as + '@' + o.host,
          to: [input.to],
          subject: input.subject ?? '',
          body: input.body,
          kind: input.kind ?? 'reply',
          needs_reply: input.needsReply ?? false,
          ...(input.metadata ? { metadata: input.metadata } : {}),
          in_reply_to: input.inReplyTo,
          ...((input.thread ?? req?.opened.thread)
            ? { thread_id: (input.thread ?? req?.opened.thread) as string }
            : {}),
          project: o.project,
        },
        [{ host_pubkey: hostPubkey, host: toHost }],
      );
      const ok = sent.targets.filter((t) => t.status === 'accepted' || t.status === 'duplicate');
      if (ok.length === 0) {
        throw Object.assign(
          new Error(
            'the relay refused the reply (' + (sent.targets[0]?.status ?? 'no result') + ')',
          ),
          { code: 'E_RELAY_REJECTED' },
        );
      }
      if (o.relayPubkey && ok.some((t) => t.status === 'accepted' && !t.accept_verified)) {
        throw Object.assign(new Error('the relay accept is not signed by the pinned relay key'), {
          code: 'E_RELAY_ACCEPT_UNVERIFIED',
        });
      }
      replies.set(key, sent.item_id);
      if (replies.size > 10_000) replies.delete(replies.keys().next().value as string);
      return { id: sent.item_id };
    },
    async ack(id: string): Promise<void> {
      const h = held.get(id);
      if (!h) return; // already acked (or from an older epoch)
      pending.set(h.seq, true);
      held.delete(id);
      await flushAcks();
    },
    stats() {
      return { epoch, cursor, ackedThrough, held: held.size, quarantined };
    },
  };
}
