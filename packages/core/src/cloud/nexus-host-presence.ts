/**
 * Host presence for the Nexus agent directory (T14884; cleo-nexus T155,
 * `docs/ops/host-enrolments.md` "Host presence").
 *
 * Nexus knows one mailbox per enrolled host (`cleo-rpc@<host>`). The other
 * agents on the host (claude, codex, opencode behind the local agentmbx) are
 * listed in the hub directory only while the host posts presence for them:
 *
 *   POST /v1/host/presence   (host request signature, no user token)
 *   { "agents": [{ "name", "harness"?, "status", "ttl_seconds" }] }   (at most 50)
 *
 * {@link startHostPresenceLoop} posts once at start and every
 * {@link HOST_PRESENCE_INTERVAL_MS} after, with `ttl_seconds` 180 so one
 * missed post does not flap an agent offline. A failed post backs off
 * (doubling up to {@link HOST_PRESENCE_MAX_BACKOFF_MS}) and never throws into
 * the caller: the listener keeps serving. 401 `host-revoked` stops posting
 * (the enrolment is gone; the listener itself is unaffected). Stopping posts
 * nothing: the ttl expires the rows.
 *
 * Only names, harness and status leave the host: never a session id, path,
 * description or key. No function here logs a signature, nonce or body.
 *
 * @task T14884
 */

/** Cadence of a presence post. */
export const HOST_PRESENCE_INTERVAL_MS = 60_000;

/** Longest wait after repeated failures. */
export const HOST_PRESENCE_MAX_BACKOFF_MS = 15 * 60_000;

/** `ttl_seconds` posted: three missed posts before an agent reads offline. */
export const HOST_PRESENCE_TTL_SECONDS = 180;

/** Nexus caps one post at this many agents (`MAX_HOST_AGENTS`). */
export const HOST_PRESENCE_MAX_AGENTS = 50;

/** The request path (also the signed target). */
export const HOST_PRESENCE_PATH = '/v1/host/presence';

/** Nexus `HOST_AGENT_NAME_RE`. */
const AGENT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Nexus `HARNESS_RE`. */
const HARNESS = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** Presence status Nexus accepts. */
export type HostPresenceStatus = 'online' | 'busy' | 'idle' | 'away';

/** One local mailbox to post. */
export interface HostPresenceAgent {
  /** Local mailbox name (`<name>@<host>` on Nexus). */
  name: string;
  /** Harness, e.g. `claude-code`, `codex`, `opencode`. */
  harness?: string;
  /** Presence status. */
  status: HostPresenceStatus;
}

/** The POST body. */
export interface HostPresenceBody {
  agents: Array<HostPresenceAgent & { ttl_seconds: number }>;
}

/**
 * The body Nexus accepts: valid names only, `cleo-rpc` left out (Nexus lists
 * it already), duplicates dropped, at most {@link HOST_PRESENCE_MAX_AGENTS}.
 *
 * @param agents - Live local mailboxes (first wins on a duplicate name).
 * @param ttlSeconds - `ttl_seconds` of every entry.
 * @returns The body.
 */
export function buildHostPresenceBody(
  agents: readonly HostPresenceAgent[],
  ttlSeconds: number = HOST_PRESENCE_TTL_SECONDS,
): HostPresenceBody {
  const seen = new Set<string>();
  const out: HostPresenceBody['agents'] = [];
  for (const a of agents) {
    const name = a.name.toLowerCase();
    if (name === 'cleo-rpc' || !AGENT_NAME.test(name) || seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      ...(a.harness && HARNESS.test(a.harness) ? { harness: a.harness } : {}),
      status: a.status,
      ttl_seconds: ttlSeconds,
    });
    if (out.length === HOST_PRESENCE_MAX_AGENTS) break;
  }
  return { agents: out };
}

/** Minimal fetch (tests inject). */
export type HostPresenceFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; redirect: 'error' },
) => Promise<{ status: number; json(): Promise<unknown> }>;

/** A log record; carries no body, signature, nonce or token. */
export interface HostPresenceLogRecord {
  level: 'info' | 'warn';
  event: 'presence.posted' | 'presence.failed' | 'presence.stopped';
  agents?: number;
  status?: number;
  reason?: string;
  retryInMs?: number;
}

/** Options for {@link startHostPresenceLoop}. */
export interface HostPresenceLoopOptions {
  /** Nexus API origin. */
  apiUrl: string;
  /** Host enrolment id. */
  enrolmentId: string;
  /** Signs a UTF-8 message with the enrolled Ed25519 host key (base64 or base64url). */
  sign: (message: string) => string | Promise<string>;
  /** The host's live local mailboxes, read fresh for every post. */
  listAgents: () => Promise<readonly HostPresenceAgent[]>;
  /** Stops the loop. */
  signal: AbortSignal;
  log?: (rec: HostPresenceLogRecord) => void;
  fetch?: HostPresenceFetch;
  intervalMs?: number;
  maxBackoffMs?: number;
  /** Clock, ms. */
  now?: () => number;
  nonce?: () => string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

const toB64url = (s: string): string =>
  s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function defaultNonce(): string {
  const b = new Uint8Array(24);
  globalThis.crypto.getRandomValues(b);
  return toB64url(Buffer.from(b).toString('base64'));
}

/** One post's outcome. */
export type HostPresencePostResult =
  | { ok: true; agents: number }
  | { ok: false; status: number; reason: string; stop: boolean };

/**
 * Sign and send one presence post.
 *
 * @param o - Loop options (apiUrl, enrolmentId, sign, fetch, now, nonce).
 * @param body - The body.
 * @returns The outcome; never throws.
 */
export async function postHostPresence(
  o: Pick<HostPresenceLoopOptions, 'apiUrl' | 'enrolmentId' | 'sign' | 'fetch' | 'now' | 'nonce'>,
  body: HostPresenceBody,
): Promise<HostPresencePostResult> {
  const f: HostPresenceFetch = o.fetch ?? ((url, init) => fetch(url, init));
  try {
    const timestamp = String(Math.floor((o.now ?? Date.now)() / 1000));
    const nonce = (o.nonce ?? defaultNonce)();
    const message = ['nexus-host-request/v1', 'POST', HOST_PRESENCE_PATH, timestamp, nonce].join(
      '\n',
    );
    const signature = toB64url(await o.sign(message));
    const res = await f(new URL(o.apiUrl).origin + HOST_PRESENCE_PATH, {
      method: 'POST',
      redirect: 'error',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-nexus-host-enrolment': o.enrolmentId,
        'x-nexus-host-timestamp': timestamp,
        'x-nexus-host-nonce': nonce,
        'x-nexus-host-signature': signature,
      },
      body: JSON.stringify(body),
    });
    if (res.status >= 200 && res.status < 300) return { ok: true, agents: body.agents.length };
    const reason = await errorReason(res);
    return { ok: false, status: res.status, reason, stop: reason === 'host-revoked' };
  } catch {
    return { ok: false, status: 0, reason: 'transport', stop: false };
  }
}

/** A Nexus error's `reason` (or code), never its message text. */
async function errorReason(res: { json(): Promise<unknown> }): Promise<string> {
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const err = (body?.['error'] ?? body) as Record<string, unknown> | null;
  const details = err?.['details'] as Record<string, unknown> | undefined;
  const reason = details?.['reason'] ?? err?.['reason'] ?? err?.['code'];
  return typeof reason === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(reason) ? reason : 'http';
}

/**
 * Post presence now and every interval until the signal aborts. Never throws.
 *
 * @param o - Options.
 * @returns `done`, resolved when the loop has stopped.
 */
export function startHostPresenceLoop(o: HostPresenceLoopOptions): { done: Promise<void> } {
  const interval = o.intervalMs ?? HOST_PRESENCE_INTERVAL_MS;
  const maxBackoff = o.maxBackoffMs ?? HOST_PRESENCE_MAX_BACKOFF_MS;
  const setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer =
    o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout> | undefined));
  const log = o.log ?? (() => {});
  let failures = 0;
  let timer: unknown;
  let finish: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const stop = (): void => {
    clearTimer(timer);
    finish();
  };
  if (o.signal.aborted) {
    finish();
    return { done };
  }
  o.signal.addEventListener('abort', stop, { once: true });

  const tick = async (): Promise<void> => {
    let result: HostPresencePostResult;
    try {
      result = await postHostPresence(o, buildHostPresenceBody(await o.listAgents()));
    } catch {
      result = { ok: false, status: 0, reason: 'list-agents', stop: false };
    }
    if (o.signal.aborted) return;
    if (result.ok) {
      failures = 0;
      log({ level: 'info', event: 'presence.posted', agents: result.agents });
      timer = setTimer(() => void tick(), interval);
      return;
    }
    if (result.stop) {
      log({
        level: 'warn',
        event: 'presence.stopped',
        status: result.status,
        reason: result.reason,
      });
      o.signal.removeEventListener('abort', stop);
      finish();
      return;
    }
    failures += 1;
    const wait = Math.min(maxBackoff, interval * 2 ** failures);
    log({
      level: 'warn',
      event: 'presence.failed',
      status: result.status,
      reason: result.reason,
      retryInMs: wait,
    });
    timer = setTimer(() => void tick(), wait);
  };
  void tick();
  return { done };
}
