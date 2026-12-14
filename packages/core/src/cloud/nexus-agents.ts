/**
 * `cleo agents`: the Nexus hub agent directory from the CLI (T14884; cleo-nexus
 * T151 / T161, design nexus-directory-presence-2026-12-13 §4).
 *
 * Each call is one stateless MCP `tools/call` on `<api>/mcp?toolsets=mail`
 * (Streamable HTTP, one JSON-RPC POST, one JSON answer) with the OAuth harness
 * token `cleo agents login` stored (refreshed on expiry); Nexus refuses the
 * CLI device credential on these tools:
 *
 * | CLI | tool |
 * |---|---|
 * | `cleo agents list` | `agents_list` |
 * | `cleo agents search <q>` | `agents_search {query}` |
 * | `cleo agents status <address>` | `agent_status {address}` |
 * | `cleo agents ping <address> [--wake]` | `agent_ping {to, wake}` |
 * | `cleo agents heartbeat` | `agent_heartbeat {status, harness?, note?}` |
 *
 * Addresses go to Nexus as given: the short `<agent>@<handle>` and the
 * canonical `<agent>@nexus-<org>` / `<agent>@<host>` forms are all resolved
 * there. Every failure is a {@link NexusAgentsError} with `retryable` and
 * `fix`; no result or error carries the bearer.
 *
 * @task T14884
 */

import { conduitFetch } from '../conduit/cloud-endpoint.js';
import type { FetchLike } from './http.js';
import { NexusAccountError, resolveNexusApiUrl } from './nexus-auth.js';
import { NEXUS_CLOUD_TIMEOUT_MS } from './nexus-cloud.js';
import {
  NEXUS_HARNESS_SCOPES,
  nexusAgentsLoginCommand,
  nexusHarnessBearer,
} from './nexus-harness-token.js';

/** MCP protocol version sent (cleo-nexus `MCP_PROTOCOL_VERSIONS[0]`). */
export const NEXUS_MCP_PROTOCOL_VERSION = '2025-11-25';

/** The Nexus agent-directory tools `cleo agents` calls. */
export type NexusAgentsTool =
  | 'agents_list'
  | 'agents_search'
  | 'agent_status'
  | 'agent_ping'
  | 'agent_heartbeat';

/** Presence status `cleo agents heartbeat` accepts. */
export const NEXUS_AGENT_STATUSES = ['online', 'busy', 'idle', 'away'] as const;

/** A `cleo agents` failure: always says whether a retry can help and what to do. */
export class NexusAgentsError extends Error {
  /**
   * @param code - Stable code (`E_NEXUS_*`).
   * @param message - Human message (no secret).
   * @param retryable - Whether the same call can succeed later unchanged.
   * @param fix - What to do.
   * @param reason - Nexus tool error code, when Nexus sent one.
   */
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly fix: string,
    readonly reason?: string,
  ) {
    super(message);
    this.name = 'NexusAgentsError';
  }
}

/** Options of {@link callNexusAgentsTool}. */
export interface NexusAgentsOptions {
  /** API URL; default `$CLEO_NEXUS_API_URL`, else the production API. */
  apiUrl?: string;
  /** `fetch` override (tests). */
  fetch?: FetchLike;
  /** Per-request timeout; default {@link NEXUS_CLOUD_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** The bearer; default the harness token from `cleo agents login` (tests inject). */
  bearer?: () => Promise<string>;
  /** Harness token store path (tests). */
  harnessPath?: string;
}

/** The harness bearer, or a non-retryable error naming `cleo agents login`. */
async function harnessBearer(apiUrl: string, opts: NexusAgentsOptions): Promise<string> {
  const bearer = await nexusHarnessBearer({
    apiUrl,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.harnessPath ? { path: opts.harnessPath } : {}),
  });
  if (bearer !== null) return bearer;
  throw new NexusAgentsError(
    'E_NEXUS_AGENTS_LOGIN_REQUIRED',
    `no Nexus harness token for ${apiUrl}: the agent directory takes an OAuth harness token, not the device credential`,
    false,
    `run \`${nexusAgentsLoginCommand(apiUrl)}\` and approve the code, then retry`,
  );
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Nexus tool error codes the caller cannot fix by retrying with this credential. */
const CREDENTIAL_REASONS = new Set([
  'oauth-binding-required',
  'scope-required',
  'agent-label-required',
]);

/** A tool error (`isError: true`) as a {@link NexusAgentsError}. */
function toolError(tool: string, structured: unknown, text: string | null): NexusAgentsError {
  let e: Record<string, unknown> | null = null;
  if (isRecord(structured)) e = isRecord(structured['error']) ? structured['error'] : structured;
  if (!e && text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) e = isRecord(parsed['error']) ? parsed['error'] : parsed;
    } catch {
      e = { message: text };
    }
  }
  const reason = typeof e?.['code'] === 'string' ? e['code'] : 'tool-error';
  const message = typeof e?.['message'] === 'string' ? e['message'] : `${tool} failed`;
  const credential = CREDENTIAL_REASONS.has(reason);
  const retryable = typeof e?.['retryable'] === 'boolean' ? e['retryable'] : false;
  const fix =
    typeof e?.['fix'] === 'string'
      ? e['fix']
      : credential
        ? `run \`cleo agents login\` again and grant ${NEXUS_HARNESS_SCOPES.join(', ')} and an agent label`
        : 'check the arguments; `cleo agents list` shows the addresses in your hub';
  return new NexusAgentsError(
    credential ? 'E_NEXUS_AGENTS_CREDENTIAL' : 'E_NEXUS_AGENTS_REFUSED',
    message,
    credential ? false : retryable,
    fix,
    reason,
  );
}

/**
 * Call one Nexus agent-directory tool.
 *
 * @param tool - Tool name.
 * @param args - Tool arguments.
 * @param opts - API URL, credential and test overrides.
 * @returns The tool's structured result.
 * @throws {NexusAgentsError} On a missing credential, transport failure,
 *   protocol error or tool error; always with `retryable` and `fix`.
 */
export async function callNexusAgentsTool(
  tool: NexusAgentsTool,
  args: Record<string, unknown>,
  opts: NexusAgentsOptions = {},
): Promise<Record<string, unknown>> {
  let apiUrl: string;
  try {
    apiUrl = resolveNexusApiUrl(opts.apiUrl);
  } catch (err) {
    const fix = err instanceof NexusAccountError && err.fix ? err.fix : 'pass an https --api-url';
    throw new NexusAgentsError('E_NEXUS_INVALID_API_URL', (err as Error).message, false, fix);
  }
  const bearer = await (opts.bearer ? opts.bearer() : harnessBearer(apiUrl, opts));
  const f: FetchLike = opts.fetch ?? conduitFetch;
  let res: Response;
  try {
    res = await f(`${apiUrl}/mcp?toolsets=mail`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(opts.timeoutMs ?? NEXUS_CLOUD_TIMEOUT_MS),
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': NEXUS_MCP_PROTOCOL_VERSION,
        authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: tool, arguments: args },
      }),
    });
  } catch {
    throw new NexusAgentsError(
      'E_NETWORK',
      `Cleo Nexus at ${apiUrl} did not answer`,
      true,
      'check the network (or --api-url) and retry',
    );
  }
  if (res.status === 401) {
    throw new NexusAgentsError(
      'E_NEXUS_AGENTS_LOGIN_REQUIRED',
      'Cleo Nexus refused the harness token (revoked or expired)',
      false,
      `run \`${nexusAgentsLoginCommand(apiUrl)}\`, then retry`,
    );
  }
  if (res.status === 429 || res.status >= 500) {
    throw new NexusAgentsError(
      'E_NEXUS_UNAVAILABLE',
      `Cleo Nexus answered HTTP ${res.status}`,
      true,
      'wait a minute and retry',
    );
  }
  const body: unknown = await res.json().catch(() => null);
  if (!isRecord(body)) {
    throw new NexusAgentsError(
      'E_PROTOCOL',
      `unexpected answer from Cleo Nexus (HTTP ${res.status})`,
      false,
      'check --api-url points at a Cleo Nexus API',
    );
  }
  if (isRecord(body['error'])) {
    const msg = typeof body['error']['message'] === 'string' ? body['error']['message'] : 'error';
    const unknownTool = /unknown tool/i.test(msg);
    throw new NexusAgentsError(
      unknownTool ? 'E_NEXUS_AGENTS_UNAVAILABLE' : 'E_PROTOCOL',
      unknownTool ? `this Nexus does not offer ${tool}` : msg,
      false,
      unknownTool
        ? 'this Nexus has no agent directory yet; update Cleo Nexus'
        : 'update CLEO and retry',
    );
  }
  const result = body['result'];
  if (!isRecord(result)) {
    throw new NexusAgentsError('E_PROTOCOL', 'Cleo Nexus sent no result', false, 'update CLEO');
  }
  const content = Array.isArray(result['content']) ? result['content'] : [];
  const first: unknown = content[0];
  const text = isRecord(first) && typeof first['text'] === 'string' ? first['text'] : null;
  if (result['isError'] === true) throw toolError(tool, result['structuredContent'], text);
  if (isRecord(result['structuredContent'])) return result['structuredContent'];
  try {
    const parsed: unknown = text === null ? null : JSON.parse(text);
    if (isRecord(parsed)) return parsed;
  } catch {
    // fall through
  }
  throw new NexusAgentsError(
    'E_PROTOCOL',
    'Cleo Nexus sent no structured result',
    false,
    'update CLEO',
  );
}
