/**
 * `cleo cloud listen` — serve remote `cleo_*` calls from Cleo Nexus on this host
 * (Unified MCP Hub Phase 1.7, T14849).
 *
 * Thin glue around `startCleoRpcHostListener` (`@cleocode/runtime/gateway/mcp`):
 *
 *   - opens the host's `cleo-rpc` AgentMBX identity through `agentmbx/core`
 *     (agentmbx >= 0.5.64, loaded at run time: CLEO has no package dependency);
 *   - verifies Nexus mutation grants and confirm tickets against
 *     `<api-url>/.well-known/nexus-relay-keys.json` (`createNexusCleoRpcVerifiers`).
 *     The same relay keys are the only accepted request signers: a request's
 *     verified AgentMBX `envelope.sig.key` must equal the AgentMBX fingerprint
 *     (or kid / Nexus fingerprint) of a published key (`getSenderKeyIds`), or
 *     one of the `--signer-key` pins. A key-set outage defers requests (left
 *     unacked, backoff); a loaded set without the signer drops them;
 *   - opens only mail from `cleo-rpc@nexus-<org slug>` for THIS org
 *     (`--org-slug`, default `--org` when it is already a slug);
 *   - delivers at least once: a crash between dispatch and ack redelivers the
 *     request; idempotency and single-use jti caches are per process (see
 *     `startCleoRpcHostListener`);
 *   - runs each call through the daemon gateway (`createCliGatewayHandler`) in
 *     a host session created per remote caller (`org/project/agent_label`),
 *     never in this process's own `CLEO_SESSION_ID` (cleared at start);
 *   - stops on SIGINT / SIGTERM after in-flight calls finish, ending the
 *     caller sessions it created.
 *
 * Log lines go to stderr as JSON and never carry a body, grant, ticket or token.
 *
 * @module cli/lib/cleo-rpc-listen-cli
 * @task T14849
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CleoRpcCaller, CleoRpcListenerLogRecord } from '@cleocode/runtime/gateway/mcp';
import {
  type AgentMbxRpcCoreMailbox,
  CLEO_RPC_ORG_SLUG,
  cleoRpcNexusSenderFor,
  createAgentMbxCoreRpcMailbox,
  createCleoRpcHandler,
  createCleoRpcSessionResolver,
  createNexusCleoRpcVerifiers,
  describeListenerError,
  exposedOperations,
  startCleoRpcHostListener,
} from '@cleocode/runtime/gateway/mcp';

/** Parsed citty args. */
type Args = Readonly<Record<string, unknown>>;

/** The host mailbox Nexus addresses: `cleo-rpc@<host>`. */
export const CLEO_RPC_HOST_MAILBOX = 'cleo-rpc';

/** Env fallbacks for `--org` / `--project`. */
export const CLEO_RPC_ORG_ENV = 'CLEO_RPC_ORG_ID';
/** Env fallback for `--project`. */
export const CLEO_RPC_PROJECT_ENV = 'CLEO_RPC_PROJECT_ID';
/** Env override: a module specifier or file path for `agentmbx/core`. */
export const CLEO_AGENTMBX_CORE_ENV = 'CLEO_AGENTMBX_CORE';
/** Env fallback for `--org-slug`. */
export const CLEO_RPC_ORG_SLUG_ENV = 'CLEO_RPC_ORG_SLUG';
/** Env switch (`1`) for `--allow-insecure-localhost`. */
export const CLEO_CLOUD_ALLOW_INSECURE_LOCALHOST_ENV = 'CLEO_CLOUD_ALLOW_INSECURE_LOCALHOST';

/** A parsed, validated listen configuration. */
export interface CloudListenConfig {
  orgId: string;
  projectId: string;
  /** Lowercase Nexus org slug; requests are accepted only from `expectedSender`. */
  orgSlug: string;
  /** `cleo-rpc@nexus-<orgSlug>`. */
  expectedSender: string;
  apiUrl: string;
  as: string;
  /** Allow `http://` Nexus URLs on localhost only (off unless asked for). */
  allowInsecureLocalhost: boolean;
  /** Pinned request-signer key ids; replace the key-set-derived sender ids when set. */
  signerKeys?: string[];
  mbxCli?: string;
  mbxSession?: string;
  pollMs?: number;
  concurrency?: number;
  once: boolean;
}

/** A listen-flag error (exit 6 via `cliError`). */
export class CloudListenError extends Error {
  /** LAFS error code. */
  readonly code: string;
  /** How to fix it. */
  readonly fix: string;
  constructor(code: string, message: string, fix: string) {
    super(message);
    this.code = code;
    this.fix = fix;
  }
}

function str(args: Args, name: string): string | undefined {
  const raw = args[name];
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined;
}

function int(args: Args, name: string, min: number, max: number): number | undefined {
  const raw = args[name];
  if (raw === undefined || raw === '') return undefined;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new CloudListenError(
      'E_VALIDATION',
      '--' + name + ' must be an integer from ' + min + ' to ' + max,
      'pass --' + name + ' <' + min + '-' + max + '>',
    );
  }
  return n;
}

/**
 * Read and validate the `cleo cloud listen` flags.
 *
 * @param args - Parsed args.
 * @param env - Environment (`CLEO_RPC_ORG_ID`, `CLEO_RPC_PROJECT_ID`).
 * @param resolveApiUrl - Validates `--api-url` (core `resolveNexusApiUrl`).
 * @returns The config.
 * @throws {CloudListenError} On a missing org / project or a bad number.
 */
export function parseCloudListenArgs(
  args: Args,
  env: Readonly<Record<string, string | undefined>>,
  resolveApiUrl: (raw?: string) => string,
): CloudListenConfig {
  const orgId = str(args, 'org') ?? env[CLEO_RPC_ORG_ENV]?.trim();
  const projectId = str(args, 'project') ?? env[CLEO_RPC_PROJECT_ENV]?.trim();
  if (!orgId || !projectId) {
    throw new CloudListenError(
      'E_VALIDATION',
      'cleo cloud listen needs the Nexus org and project this host serves',
      'pass --org <nexus org id> --project <nexus project id> (or set ' +
        CLEO_RPC_ORG_ENV +
        ' / ' +
        CLEO_RPC_PROJECT_ENV +
        ')',
    );
  }
  const rawSlug = str(args, 'org-slug') ?? env[CLEO_RPC_ORG_SLUG_ENV]?.trim();
  // Without an explicit slug, --org stands in only when it already IS a slug
  // (never lowercase an opaque id into a guessed slug).
  const orgSlug = rawSlug ? rawSlug.toLowerCase() : CLEO_RPC_ORG_SLUG.test(orgId) ? orgId : '';
  if (!CLEO_RPC_ORG_SLUG.test(orgSlug)) {
    throw new CloudListenError(
      'E_VALIDATION',
      rawSlug
        ? 'invalid Nexus org slug: ' + rawSlug
        : 'cleo cloud listen needs the Nexus org slug (requests come from cleo-rpc@nexus-<slug>)',
      'pass --org-slug <slug> (1-63 chars of a-z, 0-9, hyphen) or set ' + CLEO_RPC_ORG_SLUG_ENV,
    );
  }
  const as = str(args, 'as') ?? CLEO_RPC_HOST_MAILBOX;
  if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(as)) {
    throw new CloudListenError(
      'E_VALIDATION',
      'invalid mailbox name: ' + as,
      'use 2-40 chars of a-z, 0-9, hyphen',
    );
  }
  const mbxCli = str(args, 'mbx-cli');
  const mbxSession = str(args, 'mbx-session');
  const pollMs = int(args, 'poll-ms', 50, 3_600_000);
  const concurrency = int(args, 'concurrency', 1, 32);
  const rawPins = str(args, 'signer-key');
  let signerKeys: string[] | undefined;
  if (rawPins) {
    signerKeys = [...new Set(rawPins.split(',').map((k) => k.trim()))];
    if (signerKeys.some((k) => k.length === 0 || k.length > 256 || /\s/.test(k))) {
      throw new CloudListenError(
        'E_VALIDATION',
        '--signer-key must be a comma-separated list of key ids',
        'pass --signer-key <sig.key>[,<sig.key>] (e.g. 1a2b-3c4d-5e6f-7a8b)',
      );
    }
  }
  const allowInsecureLocalhost =
    args['allow-insecure-localhost'] === true ||
    env[CLEO_CLOUD_ALLOW_INSECURE_LOCALHOST_ENV]?.trim() === '1';
  return {
    orgId,
    projectId,
    orgSlug,
    expectedSender: cleoRpcNexusSenderFor(orgSlug),
    apiUrl: resolveApiUrl(str(args, 'api-url')),
    as,
    allowInsecureLocalhost,
    ...(signerKeys ? { signerKeys } : {}),
    ...(mbxCli ? { mbxCli } : {}),
    ...(mbxSession ? { mbxSession } : {}),
    ...(pollMs !== undefined ? { pollMs } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    once: args['once'] === true,
  };
}

/**
 * Candidate specifiers for `agentmbx/core`, in order: the
 * `CLEO_AGENTMBX_CORE` override, the bare package, then the package the
 * `agentmbx setup` launcher (`~/.local/share/agentmbx/bin/agentmbx`) runs.
 *
 * @param env - Environment.
 * @param home - Home directory.
 * @param read - Reads the launcher (tests inject).
 * @returns Import specifiers (file paths as file URLs).
 */
export function agentMbxCoreCandidates(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
  read: (path: string) => string | null = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null),
): string[] {
  const out: string[] = [];
  const override = env[CLEO_AGENTMBX_CORE_ENV]?.trim();
  if (override) out.push(override.startsWith('/') ? pathToFileURL(override).href : override);
  out.push('agentmbx/core');
  const launcher = read(join(home, '.local', 'share', 'agentmbx', 'bin', 'agentmbx'));
  const entry = launcher?.match(/^AGENTMBX_ENTRY='([^']+)'$/m)?.[1];
  if (entry?.startsWith('/')) {
    out.push(pathToFileURL(join(dirname(dirname(entry)), 'dist', 'core.js')).href);
  }
  return out;
}

/** The part of the `agentmbx/core` module the listener uses. */
interface AgentMbxCoreModule {
  openMailbox(opts: { as?: string; cli?: string; session?: string }): AgentMbxRpcCoreMailbox & {
    close(): void;
  };
}

/** Load `agentmbx/core` from the first candidate that has `openMailbox`. */
async function loadAgentMbxCore(): Promise<AgentMbxCoreModule> {
  for (const spec of agentMbxCoreCandidates()) {
    try {
      const mod = (await import(spec)) as Partial<AgentMbxCoreModule>;
      if (typeof mod.openMailbox === 'function') return mod as AgentMbxCoreModule;
    } catch {
      // try the next candidate
    }
  }
  throw new CloudListenError(
    'E_AGENTMBX_CORE_UNAVAILABLE',
    'agentmbx/core (agentmbx >= 0.5.64) could not be loaded',
    'install agentmbx >= 0.5.64 (npm i -g agentmbx && agentmbx setup), or set ' +
      CLEO_AGENTMBX_CORE_ENV +
      ' to its dist/core.js',
  );
}

/** One JSON log line on stderr. */
function writeLog(rec: CleoRpcListenerLogRecord): void {
  if (rec.level === 'debug' && process.env['CLEO_RPC_LISTEN_DEBUG'] !== '1') return;
  process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n');
}

/**
 * Run the listener until SIGINT / SIGTERM (or one poll with `--once`).
 *
 * @param args - Parsed citty args.
 * @returns The final listener stats.
 */
export async function runCloudListen(args: Args): Promise<Record<string, unknown>> {
  const { resolveNexusApiUrl } = await import('@cleocode/core/cloud/nexus-auth.js');
  const cfg = parseCloudListenArgs(args, process.env, resolveNexusApiUrl);
  const core = await loadAgentMbxCore();
  const { createCliGatewayHandler } = await import('../../dispatch/adapters/cli.js');
  const store = await import('@cleocode/core/store/session-store');
  const { generateSessionId } = await import('@cleocode/core/sessions/session-id');

  // A remote caller never acts as this process's own session.
  if (process.env['CLEO_SESSION_ID']) {
    delete process.env['CLEO_SESSION_ID'];
    writeLog({ level: 'warn', event: 'listener.cleared-ambient-session' });
  }

  const mbx = core.openMailbox({
    as: cfg.as,
    ...(cfg.mbxCli ? { cli: cfg.mbxCli } : {}),
    ...(cfg.mbxSession ? { session: cfg.mbxSession } : {}),
  });
  const nexus = createNexusCleoRpcVerifiers({
    nexusApiUrl: cfg.apiUrl,
    allowInsecureLocalhost: cfg.allowInsecureLocalhost,
    onError: (r) =>
      writeLog({ level: 'warn', event: 'nexus.jwks-error', error: describeListenerError(r.error) }),
  });
  const mutateOps = new Set(
    exposedOperations()
      .filter((op) => op.gateway === 'mutate')
      .map((op) => op.domain + '.' + op.operation),
  );
  const isLive = async (id: string): Promise<boolean> =>
    (await store.getSession(id))?.status === 'active';
  const sessions = createCleoRpcSessionResolver({
    mutateOps,
    isSessionLive: isLive,
    createSession: async (caller: CleoRpcCaller) => {
      const id = generateSessionId();
      await store.createSession({
        id,
        name: 'cleo-rpc ' + caller.org_id + '/' + caller.project_id + '/' + caller.agent_label,
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: new Date().toISOString(),
        agent: caller.agent_label,
        agentHandle: caller.agent_label,
      });
      writeLog({ level: 'info', event: 'session.created' });
      return id;
    },
    endSession: async (id) => {
      await store.endSession(id, 'cleo cloud listen stopped');
    },
  });
  const handler = createCleoRpcHandler(createCliGatewayHandler(), {
    expectedOrgId: cfg.orgId,
    expectedProjectId: cfg.projectId,
    // Pins replace the key-set-derived ids; otherwise every published relay key
    // (kid, Nexus fp, AgentMBX fp). getSenderKeyIds throws on a key-set outage,
    // which the listener turns into "leave unacked and back off".
    allowedSenderKeyIds: cfg.signerKeys ?? (() => nexus.getSenderKeyIds()),
    verifyMutationGrant: nexus.verifyMutationGrant,
    verifyConfirmTicket: nexus.verifyConfirmTicket,
    resolveSession: (caller, op) => sessions.resolveSession(caller, op),
    isSessionLive: isLive,
    onError: (r) =>
      writeLog({
        level: 'error',
        event: 'rpc.dispatch-failed',
        rpcId: r.rpcId,
        tool: r.tool,
        reason: r.errorId,
        error: describeListenerError(r.error),
      }),
  });

  const ac = new AbortController();
  const stop = (): void => ac.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  writeLog({
    level: 'info',
    event: 'listener.config',
    reason:
      cfg.as +
      ' <- ' +
      cfg.expectedSender +
      ' via ' +
      cfg.apiUrl +
      (cfg.signerKeys ? ' (pinned signer keys)' : '') +
      (cfg.allowInsecureLocalhost ? ' (insecure localhost allowed)' : ''),
  });
  try {
    const listener = startCleoRpcHostListener({
      mailbox: createAgentMbxCoreRpcMailbox(mbx),
      handler,
      signal: ac.signal,
      expectedSender: cfg.expectedSender,
      log: writeLog,
      ...(cfg.pollMs !== undefined ? { pollIntervalMs: cfg.pollMs } : {}),
      ...(cfg.concurrency !== undefined ? { concurrency: cfg.concurrency } : {}),
      ...(cfg.once ? { maxPolls: 1 } : {}),
    });
    const stats = await listener.done;
    return { mailbox: cfg.as, orgId: cfg.orgId, projectId: cfg.projectId, stats };
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await sessions.endAll();
    try {
      mbx.close();
    } catch {
      // best-effort
    }
  }
}
