/**
 * `cleo agents login`: an OAuth harness token for the Nexus agent directory
 * (T14884). The Nexus mail and agent MCP tools take only OAuth harness tokens
 * (`cnx_oauth_…`), never the CLI device credential, so the CLI gets its own
 * through the RFC 8628 device authorization grant Nexus serves for registered
 * MCP clients (cleo-nexus T143, `routes/oauth2-device.ts`):
 *
 * 1. `GET <api>/.well-known/oauth-authorization-server` (RFC 8414) names the
 *    registration, device authorization and token endpoints; each must be on
 *    the API's own origin, so no token is ever sent elsewhere.
 * 2. RFC 7591 registration of a public client (`token_endpoint_auth_method
 *    none`) with the device_code and refresh_token grants, once per origin.
 * 3. `POST device_authorization` with {@link NEXUS_HARNESS_SCOPES} and the
 *    `/mcp` resource (RFC 8707); the person approves the printed code on the
 *    `/device` page and picks the agent label there.
 * 4. Poll the token endpoint at the server's interval: `authorization_pending`
 *    waits, `slow_down` adds 5 s (RFC 8628 §3.5), `expired_token` and
 *    `access_denied` end the login, and polling never outlives `expires_in`.
 *
 * Tokens live in `nexus-harness-tokens.json` beside `nexus-credentials.json`
 * (the CLEO home), mode 0600, one token per API origin. Refresh tokens rotate
 * (reuse revokes the grant), so a refresh runs under the file lock and a
 * second process re-reads the token the first one stored. No function returns
 * or logs a token except {@link nexusHarnessBearer}, which the MCP request
 * builder calls.
 *
 * @task T14884
 */

import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { NEXUS_DEFAULT_API_URL } from '@cleocode/contracts/nexus-account.js';
import { resolveNexusCredentialsPath } from '@cleocode/paths';
import { z } from 'zod';
import { withFileLock, writeJsonFileAtomic } from '../store/file-utils.js';
import type { FetchLike } from './http.js';
import { NexusAccountError, resolveNexusApiUrl } from './nexus-auth.js';
import { NEXUS_CLOUD_TIMEOUT_MS } from './nexus-cloud.js';

/** The scopes `cleo agents login` asks for: directory read, mail read and send. */
export const NEXUS_HARNESS_SCOPES = ['nexus:read', 'mbx:read', 'mbx:send'] as const;

/** RFC 8628 grant type. */
export const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

/** File name of the harness token store, beside `nexus-credentials.json`. */
export const NEXUS_HARNESS_TOKENS_FILE = 'nexus-harness-tokens.json';

/** A token this close to expiry is refreshed before use. */
const REFRESH_SKEW_MS = 60_000;

/** RFC 8628 §3.5: each slow_down adds 5 seconds. */
const SLOW_DOWN_STEP_S = 5;

/**
 * The command that gets a harness token for an origin.
 *
 * @param apiUrl - Resolved API origin.
 * @returns `cleo agents login`, with `--api-url` off the default origin.
 */
export function nexusAgentsLoginCommand(apiUrl: string): string {
  return apiUrl === NEXUS_DEFAULT_API_URL
    ? 'cleo agents login'
    : `cleo agents login --api-url ${apiUrl}`;
}

/** A `cleo agents login` / harness-token failure: says whether a retry helps and what to do. */
export class NexusHarnessError extends Error {
  /**
   * @param code - Stable code (`E_NEXUS_*`).
   * @param message - Human message (never a token).
   * @param retryable - Whether the same command can succeed later unchanged.
   * @param fix - What to do.
   */
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly fix: string,
  ) {
    super(message);
    this.name = 'NexusHarnessError';
  }
}

const tokenSchema = z
  .object({
    label: z.string(),
    clientId: z.string().min(1),
    tokenEndpoint: z.string().url(),
    resource: z.string().url(),
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1).nullable(),
    expiresAt: z.string(),
    scope: z.string(),
    createdAt: z.string(),
  })
  .loose();

const storeSchema = z
  .object({
    version: z.literal(1),
    clients: z.record(z.string(), z.object({ clientId: z.string().min(1) }).loose()),
    tokens: z.record(z.string(), tokenSchema),
  })
  .loose();

type HarnessStore = z.infer<typeof storeSchema>;
type HarnessToken = z.infer<typeof tokenSchema>;

/**
 * Absolute path of the harness token store.
 *
 * @returns `<cleoHome>/nexus-harness-tokens.json`.
 */
export function nexusHarnessTokensPath(): string {
  return join(dirname(resolveNexusCredentialsPath()), NEXUS_HARNESS_TOKENS_FILE);
}

/** Options shared by the login and the bearer lookup. */
export interface NexusHarnessOptions {
  /** API URL; default `$CLEO_NEXUS_API_URL`, else the production API. */
  apiUrl?: string;
  /** `fetch` override (tests). */
  fetch?: FetchLike;
  /** Clock override (tests). */
  now?: () => number;
  /** Store path override (tests); default {@link nexusHarnessTokensPath}. */
  path?: string;
}

/** What the person must do to approve the login. */
export interface NexusHarnessPrompt {
  /** Code to enter on the page. */
  userCode: string;
  /** The `/device` page. */
  verificationUri: string;
  /** The page with the code filled in. */
  verificationUriComplete?: string;
  /** Seconds the code stays valid. */
  expiresIn: number;
  /** The agent label to choose on the page. */
  label: string;
}

/** Options of {@link loginNexusHarness}. */
export interface NexusHarnessLoginOptions extends NexusHarnessOptions {
  /** Agent label to suggest (sent as the device name); default `cleo-<host>`. */
  label?: string;
  /** Wait between polls (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Show the code to the person. */
  onCode?: (prompt: NexusHarnessPrompt) => void;
  /** Called after each pending poll with seconds elapsed. */
  onPending?: (elapsedS: number) => void;
}

/** Secret-free result of a login. */
export interface NexusHarnessLoginResult {
  apiUrl: string;
  label: string;
  scope: string;
  expiresAt: string;
  location: string;
}

/** A suggested agent label: lowercase letters, digits, `.`, `_`, `-`; at most 64. */
const LABEL = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The default agent label, `cleo-<short host name>`. */
export function defaultNexusHarnessLabel(): string {
  const host = (hostname().split('.')[0] ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '-')
    .slice(0, 58);
  return host ? `cleo-${host}` : 'cleo-cli';
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

// ---- store ---------------------------------------------------------------------------------------------------

/** Refuse a symlink, a file another user owns, or one wider than 0600. */
function assertPrivate(path: string): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) {
    throw new NexusHarnessError(
      'E_NEXUS_CREDENTIALS_UNSAFE',
      `refusing to use ${path}: it is a symlink`,
      false,
      `remove ${path}, then run \`cleo agents login\``,
    );
  }
  if (process.platform === 'win32') return;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if ((statSync(path).mode & 0o077) !== 0 || (uid !== null && st.uid !== uid)) {
    throw new NexusHarnessError(
      'E_NEXUS_CREDENTIALS_UNSAFE',
      `refusing to read ${path}: it must be owned by you with mode 0600`,
      false,
      `chmod 600 ${path}`,
    );
  }
}

function readStore(path: string): HarnessStore {
  assertPrivate(path);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch {
    return { version: 1, clients: {}, tokens: {} };
  }
  if (!raw.trim()) return { version: 1, clients: {}, tokens: {} };
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    decoded = null;
  }
  const parsed = storeSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new NexusHarnessError(
      'E_NEXUS_CREDENTIALS_UNSAFE',
      `${path} is malformed or from a newer CLEO; it was left as is`,
      false,
      `upgrade CLEO, or remove ${path} and run \`cleo agents login\``,
    );
  }
  return parsed.data;
}

/** Create the store owner-only (0600, never through a symlink) so the lock file exists. */
function seedStore(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    const fd = openSync(
      path,
      fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_WRONLY |
        (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      writeSync(fd, `${JSON.stringify({ version: 1, clients: {}, tokens: {} })}\n`);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (!(err instanceof Error && 'code' in err && err.code === 'EEXIST')) throw err;
  }
  assertPrivate(path);
}

/** Locked read-modify-write; `op` may do I/O and returns the new store (or null to keep it) and a value. */
async function updateStore<R>(
  path: string,
  op: (current: HarnessStore) => Promise<{ next: HarnessStore | null; value: R }>,
): Promise<R> {
  seedStore(path);
  return withFileLock(path, async () => {
    const { next, value } = await op(readStore(path));
    if (next) writeJsonFileAtomic(path, next, { mode: 0o600 });
    return value;
  });
}

// ---- HTTP ----------------------------------------------------------------------------------------------------

interface HttpAnswer {
  status: number;
  body: Record<string, unknown>;
}

/** One request; `null` when nothing answered. */
async function send(
  f: FetchLike,
  url: string,
  init: { method: string; json?: unknown; form?: Record<string, string> },
): Promise<HttpAnswer | null> {
  const headers: Record<string, string> = { accept: 'application/json' };
  let body: string | undefined;
  if (init.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.json);
  } else if (init.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(init.form).toString();
  }
  try {
    const res = await f(url, {
      method: init.method,
      redirect: 'error',
      signal: AbortSignal.timeout(NEXUS_CLOUD_TIMEOUT_MS),
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    const parsed: unknown = await res.json().catch(() => null);
    return { status: res.status, body: isRecord(parsed) ? parsed : {} };
  } catch {
    return null;
  }
}

const unreachable = (apiUrl: string): NexusHarnessError =>
  new NexusHarnessError(
    'E_NETWORK',
    `Cleo Nexus at ${apiUrl} did not answer`,
    true,
    'check the network (or --api-url) and retry',
  );

const oauthText = (a: HttpAnswer): string => {
  const e = typeof a.body['error'] === 'string' ? a.body['error'] : `HTTP ${a.status}`;
  const d =
    typeof a.body['error_description'] === 'string' ? `: ${a.body['error_description']}` : '';
  return `${e}${d}`;
};

interface Endpoints {
  registration: string;
  deviceAuthorization: string;
  token: string;
  resource: string;
}

/** RFC 8414 metadata; every endpoint must be on the API's own origin. */
async function discover(apiUrl: string, f: FetchLike): Promise<Endpoints> {
  const a = await send(f, `${apiUrl}/.well-known/oauth-authorization-server`, { method: 'GET' });
  if (!a) throw unreachable(apiUrl);
  const m = a.body;
  const pick = (key: string, fallback?: string): string | null => {
    const v = typeof m[key] === 'string' ? m[key] : fallback;
    if (!v) return null;
    try {
      return new URL(v).origin === apiUrl ? v : null;
    } catch {
      return null;
    }
  };
  const deviceAuthorization = pick('device_authorization_endpoint');
  const token = pick('token_endpoint');
  const registration = pick('registration_endpoint', `${apiUrl}/oauth2/register`);
  const grants = Array.isArray(m['grant_types_supported']) ? m['grant_types_supported'] : [];
  if (
    a.status !== 200 ||
    !deviceAuthorization ||
    !token ||
    !registration ||
    !grants.includes(DEVICE_CODE_GRANT)
  ) {
    throw new NexusHarnessError(
      'E_NEXUS_AGENTS_LOGIN_UNSUPPORTED',
      `Cleo Nexus at ${apiUrl} does not offer the OAuth device grant on its own origin`,
      false,
      'update Cleo Nexus (cleo-nexus T143), or check --api-url',
    );
  }
  return { registration, deviceAuthorization, token, resource: `${apiUrl}/mcp` };
}

/** RFC 7591: a public client with the device_code and refresh_token grants. */
async function registerClient(apiUrl: string, ep: Endpoints, f: FetchLike): Promise<string> {
  const a = await send(f, ep.registration, {
    method: 'POST',
    json: {
      client_name: `CLEO CLI agents (${defaultNexusHarnessLabel()})`,
      grant_types: [DEVICE_CODE_GRANT, 'refresh_token'],
      token_endpoint_auth_method: 'none',
    },
  });
  if (!a) throw unreachable(apiUrl);
  const id = a.body['client_id'];
  if (a.status >= 300 || typeof id !== 'string' || id === '') {
    throw new NexusHarnessError(
      'E_NEXUS_AGENTS_LOGIN_FAILED',
      `client registration refused (${oauthText(a)})`,
      a.status === 429 || a.status >= 500,
      a.status === 429 ? 'wait an hour and retry' : 'update CLEO or Cleo Nexus, then retry',
    );
  }
  return id;
}

/** A token endpoint answer as a stored token, or null when it is not one. */
function issued(
  a: HttpAnswer,
  base: Pick<HarnessToken, 'label' | 'clientId' | 'tokenEndpoint' | 'resource'>,
  now: number,
  previousRefresh: string | null,
): HarnessToken | null {
  const b = a.body;
  if (a.status !== 200 || typeof b['access_token'] !== 'string' || b['access_token'] === '') {
    return null;
  }
  const expiresIn =
    typeof b['expires_in'] === 'number' && b['expires_in'] > 0 ? b['expires_in'] : 3600;
  return {
    ...base,
    accessToken: b['access_token'],
    refreshToken: typeof b['refresh_token'] === 'string' ? b['refresh_token'] : previousRefresh,
    expiresAt: new Date(now + expiresIn * 1000).toISOString(),
    scope: typeof b['scope'] === 'string' ? b['scope'] : NEXUS_HARNESS_SCOPES.join(' '),
    createdAt: new Date(now).toISOString(),
  };
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function apiOf(raw: string | undefined): string {
  try {
    return resolveNexusApiUrl(raw);
  } catch (err) {
    const fix = err instanceof NexusAccountError && err.fix ? err.fix : 'pass an https --api-url';
    throw new NexusHarnessError('E_NEXUS_INVALID_API_URL', (err as Error).message, false, fix);
  }
}

// ---- login ---------------------------------------------------------------------------------------------------

/**
 * Get and store a harness token with the RFC 8628 device grant. The only
 * interactive step is the person approving the code `onCode` shows.
 *
 * @param opts - API URL, label, prompt hooks and test overrides.
 * @returns Secret-free facts about the stored token.
 * @throws {NexusHarnessError} On refusal, denial, expiry or transport failure.
 */
export async function loginNexusHarness(
  opts: NexusHarnessLoginOptions = {},
): Promise<NexusHarnessLoginResult> {
  const apiUrl = apiOf(opts.apiUrl);
  const label = opts.label ?? defaultNexusHarnessLabel();
  if (!LABEL.test(label)) {
    throw new NexusHarnessError(
      'E_VALIDATION',
      `invalid --label '${label}'`,
      false,
      'use lowercase letters, digits, ".", "_" or "-" (at most 64), e.g. --label claude-dev',
    );
  }
  const f: FetchLike = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const path = opts.path ?? nexusHarnessTokensPath();
  seedStore(path);
  const ep = await discover(apiUrl, f);

  const startDevice = async (clientId: string) =>
    send(f, ep.deviceAuthorization, {
      method: 'POST',
      form: {
        client_id: clientId,
        scope: NEXUS_HARNESS_SCOPES.join(' '),
        resource: ep.resource,
        device_name: label,
      },
    });
  let clientId = readStore(path).clients[apiUrl]?.clientId ?? null;
  let fresh = false;
  if (!clientId) {
    clientId = await registerClient(apiUrl, ep, f);
    fresh = true;
  }
  let start = await startDevice(clientId);
  if (start && !fresh && (start.status === 401 || start.body['error'] === 'unauthorized_client')) {
    // The stored client is gone or lacks the device grant: register a new one once.
    clientId = await registerClient(apiUrl, ep, f);
    fresh = true;
    start = await startDevice(clientId);
  }
  if (!start) throw unreachable(apiUrl);
  if (fresh) {
    const id = clientId;
    await updateStore(path, async (s) => ({
      next: { ...s, clients: { ...s.clients, [apiUrl]: { clientId: id } } },
      value: null,
    }));
  }
  const d = start.body;
  if (
    start.status !== 200 ||
    typeof d['device_code'] !== 'string' ||
    typeof d['user_code'] !== 'string' ||
    typeof d['verification_uri'] !== 'string'
  ) {
    throw new NexusHarnessError(
      'E_NEXUS_AGENTS_LOGIN_FAILED',
      `device authorization refused (${oauthText(start)})`,
      start.status === 429 || start.status >= 500,
      start.status === 429 ? 'wait a minute and retry' : 'update CLEO or Cleo Nexus, then retry',
    );
  }
  const deviceCode = d['device_code'];
  const expiresIn =
    typeof d['expires_in'] === 'number' && d['expires_in'] > 0 ? d['expires_in'] : 900;
  let intervalS = typeof d['interval'] === 'number' && d['interval'] > 0 ? d['interval'] : 5;
  opts.onCode?.({
    userCode: d['user_code'],
    verificationUri: d['verification_uri'],
    ...(typeof d['verification_uri_complete'] === 'string'
      ? { verificationUriComplete: d['verification_uri_complete'] }
      : {}),
    expiresIn,
    label,
  });

  const started = now();
  const deadline = started + expiresIn * 1000;
  const expired = () =>
    new NexusHarnessError(
      'E_NEXUS_AGENTS_LOGIN_EXPIRED',
      'the code expired before it was approved',
      true,
      `run \`${nexusAgentsLoginCommand(apiUrl)}\` again and approve the code within ${Math.round(expiresIn / 60)} minutes`,
    );
  for (;;) {
    const left = deadline - now();
    if (left <= 0) throw expired();
    await sleep(Math.min(intervalS * 1000, left));
    if (now() >= deadline) throw expired();
    const a = await send(f, ep.token, {
      method: 'POST',
      form: {
        grant_type: DEVICE_CODE_GRANT,
        device_code: deviceCode,
        client_id: clientId,
        resource: ep.resource,
      },
    });
    if (!a || a.status === 429 || a.status >= 500) {
      // RFC 8628 §3.5: back off on a failed connection, keep polling until the code expires.
      intervalS += SLOW_DOWN_STEP_S;
      continue;
    }
    const token = issued(
      a,
      { label, clientId, tokenEndpoint: ep.token, resource: ep.resource },
      now(),
      null,
    );
    if (token) {
      await updateStore(path, async (s) => ({
        next: { ...s, tokens: { ...s.tokens, [apiUrl]: token } },
        value: null,
      }));
      return { apiUrl, label, scope: token.scope, expiresAt: token.expiresAt, location: path };
    }
    const error = a.body['error'];
    if (error === 'authorization_pending') {
      opts.onPending?.(Math.round((now() - started) / 1000));
      continue;
    }
    if (error === 'slow_down') {
      const asked = typeof a.body['interval'] === 'number' ? a.body['interval'] : 0;
      intervalS = Math.max(intervalS + SLOW_DOWN_STEP_S, asked);
      continue;
    }
    if (error === 'expired_token') throw expired();
    if (error === 'access_denied') {
      throw new NexusHarnessError(
        'E_NEXUS_AGENTS_LOGIN_DENIED',
        'the request was denied on the approval page',
        false,
        `run \`${nexusAgentsLoginCommand(apiUrl)}\` again and approve it`,
      );
    }
    throw new NexusHarnessError(
      'E_NEXUS_AGENTS_LOGIN_FAILED',
      `the token request was refused (${oauthText(a)})`,
      false,
      `run \`${nexusAgentsLoginCommand(apiUrl)}\` again`,
    );
  }
}

// ---- bearer --------------------------------------------------------------------------------------------------

/**
 * The stored harness token for an API origin, refreshed first when it is
 * expired or about to be. The one place a harness token leaves the store.
 *
 * @param opts - API URL and test overrides.
 * @returns The access token, or `null` when none is stored for the origin.
 * @throws {NexusHarnessError} `E_NEXUS_AGENTS_LOGIN_REQUIRED` when the grant
 *   was revoked or the refresh token expired (the token is removed);
 *   `E_NETWORK` / `E_NEXUS_UNAVAILABLE` (retryable) when the refresh could not run.
 */
export async function nexusHarnessBearer(opts: NexusHarnessOptions = {}): Promise<string | null> {
  const apiUrl = apiOf(opts.apiUrl);
  const path = opts.path ?? nexusHarnessTokensPath();
  const now = opts.now ?? Date.now;
  const fresh = (t: HarnessToken): boolean => Date.parse(t.expiresAt) - REFRESH_SKEW_MS > now();
  const current = readStore(path).tokens[apiUrl];
  if (!current) return null;
  if (fresh(current)) return current.accessToken;
  const f: FetchLike = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const login = nexusAgentsLoginCommand(apiUrl);
  return updateStore<string>(path, async (s) => {
    const t = s.tokens[apiUrl];
    // Another process refreshed (or removed) it while this one waited for the lock.
    if (t && fresh(t)) return { next: null, value: t.accessToken };
    const drop = (): HarnessStore => {
      const tokens = { ...s.tokens };
      delete tokens[apiUrl];
      return { ...s, tokens };
    };
    if (!t?.refreshToken) {
      throw new NexusHarnessError(
        'E_NEXUS_AGENTS_LOGIN_REQUIRED',
        'the Nexus harness token expired and cannot be refreshed',
        false,
        `run \`${login}\`, then retry`,
      );
    }
    const a = await send(f, t.tokenEndpoint, {
      method: 'POST',
      form: {
        grant_type: 'refresh_token',
        refresh_token: t.refreshToken,
        client_id: t.clientId,
        resource: t.resource,
      },
    });
    if (!a) throw unreachable(apiUrl);
    if (a.status === 429 || a.status >= 500) {
      throw new NexusHarnessError(
        'E_NEXUS_UNAVAILABLE',
        `Cleo Nexus answered HTTP ${a.status} to the token refresh`,
        true,
        'wait a minute and retry',
      );
    }
    const next = issued(a, t, now(), t.refreshToken);
    if (!next) {
      // invalid_grant: revoked, reused or expired. The stored token is useless now.
      const removed = drop();
      writeJsonFileAtomic(path, removed, { mode: 0o600 });
      throw new NexusHarnessError(
        'E_NEXUS_AGENTS_LOGIN_REQUIRED',
        `the Nexus harness token could not be refreshed (${oauthText(a)})`,
        false,
        `run \`${login}\`, then retry`,
      );
    }
    return { next: { ...s, tokens: { ...s.tokens, [apiUrl]: next } }, value: next.accessToken };
  });
}
