/**
 * Host presence for the Nexus agent directory (T14884; cleo-nexus T155,
 * `docs/ops/host-enrolments.md` "Host presence").
 *
 * Nexus knows one mailbox per enrolled host (`cleo-rpc@<host>`). The other
 * agents on the host (claude, codex, opencode behind the local agentmbx) are
 * listed in the hub directory only while the host posts presence for them:
 *
 *   POST /v1/host/presence   (host request signature, no user token)
 *   { "agents": [{ "name", "harness"?, "status", "lifetime"?, "role"?, "task"?, "ttl_seconds" }] }
 *   (at most 50)
 *
 * {@link startHostPresenceLoop} posts once at start and every
 * {@link HOST_PRESENCE_INTERVAL_MS} after, with `ttl_seconds` 180 so one
 * missed post does not flap an agent offline. A failed post backs off
 * (doubling up to {@link HOST_PRESENCE_MAX_BACKOFF_MS}); a failed read of the
 * local mailboxes is retried after the normal interval (T16395). Neither throws
 * into the caller: the listener keeps serving. 401 `host-revoked` stops posting
 * (the enrolment is gone; the listener itself is unaffected). Stopping posts
 * nothing: the ttl expires the rows.
 *
 * Only names, harness, status and the lifetime, role and task of an agent (T16374) leave the host,
 * never a session id, path, description or key. A Nexus that does not know the last three answers
 * 400 and gets the post once more without them. No function here logs a signature, nonce or body.
 *
 * {@link registerWorkerPresence} is the one-shot form `orchestrate spawn`
 * uses for a worker it just started (AC3): signed with the same enrolled host
 * key the listener uses, named by the listener's relay-direct env
 * ({@link HOST_PRESENCE_ENROLMENT_ENV}, {@link HOST_PRESENCE_KEY_FILE_ENV}).
 * Without that env it makes no call.
 *
 * @task T14884
 */

import { readFileSync, statSync } from 'node:fs';
import type { AgentLifetime } from '@cleocode/contracts';
import { NEXUS_DEFAULT_API_URL } from '@cleocode/contracts/nexus-account.js';
import { AGENT_TASK_ID } from '@cleocode/contracts/operations/orchestrate.js';
import { conduitFetch } from '../conduit/cloud-endpoint.js';

/** Cadence of a presence post. */
export const HOST_PRESENCE_INTERVAL_MS = 60_000;

/** Longest wait after repeated failed posts. */
export const HOST_PRESENCE_MAX_BACKOFF_MS = 15 * 60_000;

/** `ttl_seconds` posted: three missed posts before an agent reads offline. */
export const HOST_PRESENCE_TTL_SECONDS = 180;

/** The shortest `ttl_seconds` Nexus takes: how long a worker that ended may still read as there. */
export const HOST_PRESENCE_MIN_TTL_SECONDS = 30;

/** Nexus caps one post at this many agents (`MAX_HOST_AGENTS`). */
export const HOST_PRESENCE_MAX_AGENTS = 50;

/** The request path (also the signed target). */
export const HOST_PRESENCE_PATH = '/v1/host/presence';

/** Nexus `HOST_AGENT_NAME_RE`. */
const AGENT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Nexus `HARNESS_RE`. */
const HARNESS = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** Nexus's rule for `role`; one refused value would cost every row its fields. */
const ROLE = /^(?=\S)[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,64}$/u;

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
  /** Whether the agent is kept or exists for one task (T16374). */
  lifetime?: AgentLifetime;
  /** Its role, e.g. `lead`, `docs` or `worker`. */
  role?: string;
  /** The CLEO task it works on. */
  task?: string;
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
      ...(a.lifetime ? { lifetime: a.lifetime } : {}),
      ...(a.role && ROLE.test(a.role) ? { role: a.role } : {}),
      ...(a.task && AGENT_TASK_ID.test(a.task) ? { task: a.task } : {}),
      ttl_seconds: ttlSeconds,
    });
    if (out.length === HOST_PRESENCE_MAX_AGENTS) break;
  }
  return { agents: out };
}

/** The same rows as a Nexus without lifetime, role and task takes them. */
function withoutLifetime(body: HostPresenceBody): HostPresenceBody {
  return { agents: body.agents.map(({ lifetime: _l, role: _r, task: _t, ...row }) => row) };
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
  /**
   * The host's live local mailboxes, read fresh for every post. Rejects when they cannot be read,
   * with `Error.cause` `missing` or `timeout` when that is why.
   */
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
  /** `plain`: this Nexus refused lifetime, role and task and took the rows without them. */
  | { ok: true; agents: number; plain?: true }
  | { ok: false; status: number; reason: string; stop: boolean };

/**
 * Sign and send one presence post. A 400 to a body with lifetime, role or task is answered with one
 * more post without them (T16374).
 *
 * @param o - Loop options (apiUrl, enrolmentId, sign, fetch, now, nonce).
 * @param body - The body.
 * @returns The outcome; never throws.
 */
export async function postHostPresence(
  o: Pick<HostPresenceLoopOptions, 'apiUrl' | 'enrolmentId' | 'sign' | 'fetch' | 'now' | 'nonce'>,
  body: HostPresenceBody,
): Promise<HostPresencePostResult> {
  const result = await sendHostPresence(o, body);
  if (result.ok || result.status !== 400) return result;
  if (!body.agents.some((a) => a.lifetime || a.role || a.task)) return result;
  const plain = await sendHostPresence(o, withoutLifetime(body));
  return plain.ok ? { ...plain, plain: true } : plain;
}

async function sendHostPresence(
  o: Parameters<typeof postHostPresence>[0],
  body: HostPresenceBody,
): Promise<HostPresencePostResult> {
  const f: HostPresenceFetch = o.fetch ?? conduitFetch;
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
  // shortcut: once refused, the fields stay out until the listener restarts; ask again hourly if a
  // Nexus update should show without that.
  let plain = false;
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
    let agents: readonly HostPresenceAgent[];
    try {
      agents = await o.listAgents();
    } catch (err) {
      if (o.signal.aborted) return;
      const cause = err instanceof Error ? err.cause : undefined;
      log({
        level: 'warn',
        event: 'presence.failed',
        status: 0,
        reason: `list-agents-${cause === 'missing' || cause === 'timeout' ? cause : 'failed'}`,
        retryInMs: interval,
      });
      timer = setTimer(() => void tick(), interval);
      return;
    }
    const body = buildHostPresenceBody(agents);
    const result = await postHostPresence(o, plain ? withoutLifetime(body) : body);
    if (o.signal.aborted) return;
    if (result.ok) {
      failures = 0;
      plain ||= result.plain === true;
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

// ---- one-shot worker registration (orchestrate spawn, AC3) ---------------------------------------------------

/** Host enrolment id env (`cleo cloud listen --enrolment`). */
export const HOST_PRESENCE_ENROLMENT_ENV = 'CLEO_RPC_ENROLMENT_ID';

/** Enrolled Ed25519 host key file env (`cleo cloud listen --host-key-file`). */
export const HOST_PRESENCE_KEY_FILE_ENV = 'CLEO_RPC_HOST_KEY_FILE';

/** Longest a spawn waits for its presence post. */
export const WORKER_PRESENCE_TIMEOUT_MS = 3_000;

/** Signs a UTF-8 message with the enrolled host key; returns base64 or base64url. */
export type HostPresenceSigner = (message: string) => string | Promise<string>;

/**
 * Whether this host can post presence: its enrolment id and host key file are
 * both set (the relay-direct listener's env).
 *
 * @param env - Environment.
 * @returns True when both are set.
 */
export function hostPresenceEnrolled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return Boolean(
    env[HOST_PRESENCE_ENROLMENT_ENV]?.trim() && env[HOST_PRESENCE_KEY_FILE_ENV]?.trim(),
  );
}

/** The `agentmbx/relay` export this module signs with. */
interface RelayHostSignerModule {
  hostSigner(key: { privateKey: string; publicKey?: string }): {
    sign(message: string): string | Promise<string>;
  };
}

/**
 * The enrolled host key's signer: the key file must be JSON
 * `{privateKey, publicKey?}` readable only by its owner, signed through
 * agentmbx's `hostSigner` (the listener's signer).
 *
 * @param keyFile - Host key file path.
 * @param env - Environment (relay override).
 * @returns The signer.
 * @throws Error naming the failure (never the key) when the file or relay is unusable.
 */
export async function loadHostPresenceSigner(
  keyFile: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<HostPresenceSigner> {
  if ((statSync(keyFile).mode & 0o077) !== 0) {
    // @sync-invariant none:local-only host key file check; registerWorkerPresence catches it
    throw new Error('host key file is readable by others');
  }
  const parsed = JSON.parse(readFileSync(keyFile, 'utf8')) as {
    privateKey?: unknown;
    publicKey?: unknown;
  } | null;
  if (typeof parsed?.privateKey !== 'string') {
    // @sync-invariant none:local-only host key file check; registerWorkerPresence catches it
    throw new Error('host key file has no privateKey');
  }
  const key = {
    privateKey: parsed.privateKey,
    ...(typeof parsed.publicKey === 'string' ? { publicKey: parsed.publicKey } : {}),
  };
  // The host's install first; the bundled copy only on a host without one (ADR-100).
  const { chooseAgentMbxModule } = await import('../orchestrate/agentmbx-host.js');
  const choice = await chooseAgentMbxModule('relay', env['CLEO_AGENTMBX_RELAY']);
  if (!choice.ok) {
    // @sync-invariant none:local-only no relay signer; registerWorkerPresence catches it
    throw new Error(`agentmbx/relay cannot load: ${choice.reason}`);
  }
  const mod = (await import(choice.specifier)) as Partial<RelayHostSignerModule>;
  if (typeof mod.hostSigner !== 'function') {
    // @sync-invariant none:local-only no relay signer; registerWorkerPresence catches it
    throw new Error(`agentmbx/relay at ${choice.specifier} has no hostSigner`);
  }
  const signer = mod.hostSigner(key);
  return (m) => signer.sign(m);
}

/**
 * The Nexus API origin a presence post goes to: `https:`, or `http:` on a
 * loopback host, with no credentials (as `resolveNexusApiUrl` accepts).
 *
 * @param raw - API URL; default the production API.
 * @returns The origin, or `null` when the URL is not acceptable.
 */
function presenceApiOrigin(raw: string | undefined): string | null {
  try {
    const u = new URL((raw ?? NEXUS_DEFAULT_API_URL).trim());
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    if (u.username || u.password) return null;
    return u.protocol === 'https:' || (u.protocol === 'http:' && loopback) ? u.origin : null;
  } catch {
    return null;
  }
}

/** Options of {@link registerWorkerPresence}. */
export interface WorkerPresenceOptions {
  /** Environment; default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** API URL; default `$CLEO_NEXUS_API_URL`, else the production API. */
  apiUrl?: string;
  /** Builds the host signer (tests inject); default {@link loadHostPresenceSigner}. */
  loadSigner?: (keyFile: string) => Promise<HostPresenceSigner>;
  fetch?: HostPresenceFetch;
  /** Longest wait; default {@link WORKER_PRESENCE_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** `ttl_seconds` of the row; default {@link HOST_PRESENCE_TTL_SECONDS}. */
  ttlSeconds?: number;
}

/** Outcome of {@link registerWorkerPresence}; carries no key, signature or body. */
export type WorkerPresenceResult =
  | { posted: true; name: string; harness?: string }
  | { posted: false; reason: string; status?: number };

/**
 * Post one presence row for a worker `orchestrate spawn` just started, so the
 * hub directory lists its mailbox with its harness before the listener's next
 * 60-second post (which keeps it listed while the worker holds the mailbox).
 * Best effort: never throws, and makes no call when the host has no presence
 * enrolment ({@link hostPresenceEnrolled}).
 *
 * @param agent - Worker mailbox, harness and status.
 * @param o - Environment and test overrides.
 * @returns Whether the row was posted, or why not.
 */
export async function registerWorkerPresence(
  agent: HostPresenceAgent,
  o: WorkerPresenceOptions = {},
): Promise<WorkerPresenceResult> {
  const env = o.env ?? process.env;
  if (!hostPresenceEnrolled(env)) return { posted: false, reason: 'no-host-enrolment' };
  const body = buildHostPresenceBody([agent], o.ttlSeconds);
  const row = body.agents[0];
  if (!row) return { posted: false, reason: 'invalid-name' };
  const attempt = async (): Promise<WorkerPresenceResult> => {
    const apiUrl = presenceApiOrigin(o.apiUrl ?? env['CLEO_NEXUS_API_URL']);
    if (!apiUrl) return { posted: false, reason: 'api-url' };
    let sign: HostPresenceSigner;
    try {
      const keyFile = (env[HOST_PRESENCE_KEY_FILE_ENV] ?? '').trim();
      sign = await (o.loadSigner ?? ((f) => loadHostPresenceSigner(f, env)))(keyFile);
    } catch {
      return { posted: false, reason: 'host-key' };
    }
    const r = await postHostPresence(
      {
        apiUrl,
        enrolmentId: (env[HOST_PRESENCE_ENROLMENT_ENV] ?? '').trim(),
        sign,
        ...(o.fetch ? { fetch: o.fetch } : {}),
      },
      body,
    );
    return r.ok
      ? { posted: true, name: row.name, ...(row.harness ? { harness: row.harness } : {}) }
      : { posted: false, reason: r.reason, status: r.status };
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<WorkerPresenceResult>((resolve) => {
    timer = setTimeout(
      () => resolve({ posted: false, reason: 'timeout' }),
      o.timeoutMs ?? WORKER_PRESENCE_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([
      attempt().catch(() => ({ posted: false as const, reason: 'error' })),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
