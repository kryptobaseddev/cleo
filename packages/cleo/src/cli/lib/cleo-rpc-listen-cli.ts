/**
 * `cleo cloud listen` — serve remote `cleo_*` calls from Cleo Nexus on this host
 * (Unified MCP Hub Phase 1.7, T14849).
 *
 * Thin glue around `startCleoRpcHostListener` (`@cleocode/runtime/gateway/mcp`):
 *
 *   - opens the host's `cleo-rpc` AgentMBX identity through `agentmbx/core`
 *     (agentmbx >= 0.5.64, loaded at run time from the host install, or from
 *     the bundled dependency only on a host without one: chooseAgentMbxModule);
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
 *     request; project-scoped durable grant and result stores recover it (see
 *     `startCleoRpcHostListener`);
 *   - runs each call through the daemon gateway (`createCliGatewayHandler`) in
 *     a host session created per remote caller (`org/project/agent_label`),
 *     never in this process's own `CLEO_SESSION_ID` (cleared at start);
 *   - stops on SIGINT / SIGTERM after in-flight calls finish, ending the
 *     caller sessions it created;
 *   - in relay-direct mode, links this folder's Nexus project to the relay project
 *     it serves, once at start (T16090); a refusal is logged with its fix;
 *   - in relay-direct mode, posts host presence every 60 s (T14884): the
 *     host's live local agentmbx mailboxes (name, harness, status only, from
 *     `agentmbx identity list`) to `POST /v1/host/presence`, signed with the
 *     enrolled host key. Failures back off and never stop the listener; a
 *     stop posts nothing (the 180 s ttl expires the rows).
 *
 * Log lines go to stderr as JSON and never carry a body, grant, ticket or token.
 *
 * @module cli/lib/cleo-rpc-listen-cli
 * @task T14849
 */

import { readFileSync, statSync } from 'node:fs';
import type { HostPresenceAgent } from '@cleocode/core/cloud/nexus-host-presence.js';
import type { AgentMbxCoreMailbox } from '@cleocode/core/orchestrate/agentmbx';
import type { CleoRpcListenerLogRecord } from '@cleocode/runtime/gateway/mcp';
import {
  type AgentMbxRelayModule,
  type AgentMbxRpcCoreMailbox,
  type AgentMbxTaskModule,
  allocateCleoRpcSession,
  CLEO_RPC_ORG_SLUG,
  type CleoRpcListenerMailbox,
  cleoRpcNexusSenderFor,
  configureLocalTaskV1Projection,
  createAgentMbxCoreRpcMailbox,
  createCleoRpcHandler,
  createCleoRpcSessionResolver,
  createNexusCleoRpcVerifiers,
  createNexusHostGrantSource,
  createNexusOrgSenderPolicy,
  createRelayDirectRpcMailbox,
  createTaskV1ResultReporter,
  createTaskV1RpcAdapter,
  describeListenerError,
  exposedOperations,
  type NexusOrgKeySource,
  type NexusOrgSenderPolicy,
  type RelayDirectKeyPair,
  startCleoRpcHostListener,
  taskV1CodecFrom,
} from '@cleocode/runtime/gateway/mcp';

/** G11: the sender wiring of one `cleo cloud listen` host (see {@link createNexusOrgSenderPolicy}). */
export interface CloudListenSenderWiring {
  policy: NexusOrgSenderPolicy;
  /** Options for createAgentMbxCoreRpcMailbox: the live org + slug-host signer check. */
  mailboxOptions: { senderKeyIdOf: NexusOrgSenderPolicy['senderKeyIdOf'] };
  /** The handler's allowed sender key ids (pins, else org-filtered published keys). */
  allowedSenderKeyIds: NexusOrgSenderPolicy['allowedSenderKeyIds'];
}

/**
 * Build the org-bound sender wiring for a host. runCloudListen passes `mailboxOptions` to the mailbox and
 * `allowedSenderKeyIds` to the handler, so the same org rules hold on both sides.
 *
 * @param cfg - The org this host serves and its pinned signer keys.
 * @param nexus - The Nexus key source.
 * @returns The wiring.
 */
export function cloudListenSenderWiring(
  cfg: Pick<CloudListenConfig, 'orgId' | 'signerKeys'>,
  nexus: NexusOrgKeySource,
): CloudListenSenderWiring {
  const policy = createNexusOrgSenderPolicy(nexus, { orgId: cfg.orgId, pins: cfg.signerKeys });
  return {
    policy,
    mailboxOptions: { senderKeyIdOf: policy.senderKeyIdOf },
    allowedSenderKeyIds: policy.allowedSenderKeyIds,
  };
}

/** G11: wrap a mailbox so the sender key id it reports must be allowed for the host's org (a mailbox with no envelope). */
export function withOrgBoundSender(
  mailbox: CleoRpcListenerMailbox,
  policy: NexusOrgSenderPolicy,
): CleoRpcListenerMailbox {
  return {
    ...mailbox,
    async open(id) {
      const opened = await mailbox.open(id);
      return { ...opened, senderKeyId: await policy.keyIdForOrg(opened.senderKeyId) };
    },
  };
}

/** Parsed citty args. */
type Args = Readonly<Record<string, unknown>>;

/** The host mailbox Nexus addresses: `cleo-rpc@<host>`. */
export const CLEO_RPC_HOST_MAILBOX = 'cleo-rpc';

/** Env fallbacks for `--org` / `--project`. */
export const CLEO_RPC_ORG_ENV = 'CLEO_RPC_ORG_ID';
/** Env fallback for `--project`. */
export const CLEO_RPC_PROJECT_ENV = 'CLEO_RPC_PROJECT_ID';
/** Env fallback for `--owner`. */
export const CLEO_RPC_OWNER_ENV = 'CLEO_RPC_OWNER_ID';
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
  /** Registered owner allowed to delegate takeOver/force; overrides fail closed when absent. */
  ownerId?: string;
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
  /** Relay-direct mode (Nexus host grant, no local daemon); set when --enrolment is given. */
  relayDirect?: CloudListenRelayDirectConfig;
  pollMs?: number;
  concurrency?: number;
  once: boolean;
}

/** Relay-direct settings (Phase 1.7b). */
export interface CloudListenRelayDirectConfig {
  /** Host enrolment id (POST /v1/host/enrolments). */
  enrolmentId: string;
  /** The enrolment's host_name. */
  host: string;
  /** relay-cf origin. */
  relayUrl: string;
  /** Relay project slug (default: --project). */
  relayProject: string;
  /** JSON {publicKey, privateKey} Ed25519 host key file (0600). */
  hostKeyFile: string;
  /** JSON {publicKey, privateKey} X25519 key file (0600). */
  encKeyFile: string;
  /** Optional relay accept key pin (base64). */
  relayPubkey?: string;
}

/** Env fallbacks for the relay-direct flags. */
export const CLEO_RPC_RELAY_DIRECT_ENV = {
  enrolment: 'CLEO_RPC_ENROLMENT_ID',
  host: 'CLEO_RPC_HOST',
  relayUrl: 'CLEO_RPC_RELAY_URL',
  hostKeyFile: 'CLEO_RPC_HOST_KEY_FILE',
  encKeyFile: 'CLEO_RPC_ENC_KEY_FILE',
} as const;

/** Production relay-cf. */
export const DEFAULT_RELAY_URL = 'https://relay.cleocode.dev';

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
  const ownerId = str(args, 'owner') ?? env[CLEO_RPC_OWNER_ENV]?.trim();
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
  const relayDirect = parseRelayDirect(args, env, projectId, mbxCli ?? mbxSession);
  return {
    orgId,
    projectId,
    ...(ownerId ? { ownerId } : {}),
    orgSlug,
    expectedSender: cleoRpcNexusSenderFor(orgSlug),
    apiUrl: resolveApiUrl(str(args, 'api-url')),
    as,
    allowInsecureLocalhost,
    ...(signerKeys ? { signerKeys } : {}),
    ...(mbxCli ? { mbxCli } : {}),
    ...(mbxSession ? { mbxSession } : {}),
    ...(relayDirect ? { relayDirect } : {}),
    ...(pollMs !== undefined ? { pollMs } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    once: args['once'] === true,
  };
}

const RELAY_SLUG = /^[a-z][a-z0-9-]{1,31}$/;
const RELAY_HOST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/**
 * The relay-direct settings, or undefined when --enrolment is not given
 * (the listener then uses the local AgentMBX daemon, as before).
 *
 * @param args - Parsed args.
 * @param env - Environment.
 * @param projectId - The --project value (the relay slug when it is one).
 * @param leaseFlag - Any --mbx-cli / --mbx-session value (daemon-only flags).
 * @returns The settings.
 * @throws {CloudListenError} On a missing or invalid flag.
 */
export function parseRelayDirect(
  args: Args,
  env: Readonly<Record<string, string | undefined>>,
  projectId: string,
  leaseFlag?: string,
): CloudListenRelayDirectConfig | undefined {
  const E = CLEO_RPC_RELAY_DIRECT_ENV;
  const pick = (flag: string, envName: string): string | undefined =>
    str(args, flag) ?? (env[envName]?.trim() || undefined);
  const enrolmentId = pick('enrolment', E.enrolment);
  if (!enrolmentId) return undefined;
  const bad = (what: string, fix: string): never => {
    throw new CloudListenError('E_VALIDATION', what, fix);
  };
  if (leaseFlag) {
    bad(
      '--mbx-cli / --mbx-session are for the local daemon, not --enrolment',
      'drop them, or drop --enrolment',
    );
  }
  if (!/^[0-9a-f-]{8,64}$/i.test(enrolmentId)) {
    bad(
      'invalid --enrolment: ' + enrolmentId,
      'pass the enrolment_id POST /v1/host/enrolments returned',
    );
  }
  const host =
    pick('host', E.host) ??
    bad(
      'relay-direct mode needs --host (the enrolment host_name)',
      'pass --host <host_name> or set ' + E.host,
    );
  if (!RELAY_HOST.test(host))
    bad('invalid --host: ' + host, 'use the enrolment host_name (letters, digits, . _ -)');
  const relayUrl = pick('relay-url', E.relayUrl) ?? DEFAULT_RELAY_URL;
  let u: URL | null = null;
  try {
    u = new URL(relayUrl);
  } catch {
    u = null;
  }
  if (
    !u ||
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    (u.pathname !== '/' && u.pathname !== '') ||
    u.search
  ) {
    bad(
      '--relay-url must be an https origin: ' + relayUrl,
      'pass e.g. --relay-url https://relay-staging.cleocode.dev',
    );
  }
  const relayProject = str(args, 'relay-project') ?? projectId;
  if (!RELAY_SLUG.test(relayProject)) {
    bad(
      'relay project must be a relay slug: ' + relayProject,
      'pass --relay-project <slug> (e.g. cleo)',
    );
  }
  const hostKeyFile =
    pick('host-key-file', E.hostKeyFile) ??
    bad(
      'relay-direct mode needs --host-key-file',
      'pass the enrolled Ed25519 key file (JSON {publicKey, privateKey}, mode 0600)',
    );
  const encKeyFile =
    pick('enc-key-file', E.encKeyFile) ??
    bad(
      'relay-direct mode needs --enc-key-file',
      'pass the enrolled X25519 key file (JSON {publicKey, privateKey}, mode 0600)',
    );
  const relayPubkey = str(args, 'relay-pubkey');
  return {
    enrolmentId,
    host,
    relayUrl: (u as URL).origin,
    relayProject,
    hostKeyFile,
    encKeyFile,
    ...(relayPubkey ? { relayPubkey } : {}),
  };
}

/**
 * Read a JSON {publicKey, privateKey} key file. Refuses a file group or world
 * can read. Never logs the key.
 *
 * @param path - File path.
 * @returns The key pair.
 * @throws {CloudListenError} When unreadable, too open or malformed.
 */
export function readKeyPairFile(path: string): RelayDirectKeyPair {
  let mode = 0;
  let raw = '';
  try {
    mode = statSync(path).mode;
    raw = readFileSync(path, 'utf8');
  } catch {
    throw new CloudListenError('E_VALIDATION', 'cannot read key file ' + path, 'check the path');
  }
  if ((mode & 0o077) !== 0) {
    throw new CloudListenError(
      'E_VALIDATION',
      'key file ' + path + ' is readable by others',
      'chmod 600 ' + path,
    );
  }
  let j: unknown = null;
  try {
    j = JSON.parse(raw) as unknown;
  } catch {
    j = null;
  }
  const o = j as { publicKey?: unknown; privateKey?: unknown } | null;
  if (
    !o ||
    typeof o.privateKey !== 'string' ||
    (o.publicKey !== undefined && typeof o.publicKey !== 'string')
  ) {
    throw new CloudListenError(
      'E_VALIDATION',
      'key file ' + path + ' is not JSON {publicKey, privateKey}',
      'use the key pair you enrolled',
    );
  }
  return {
    privateKey: o.privateKey,
    ...(typeof o.publicKey === 'string' ? { publicKey: o.publicKey } : {}),
  };
}

/** Import an in-process agentmbx module from the copy {@link chooseAgentMbxModule} picks (host install first). */
async function importAgentMbxModule(
  name: 'core' | 'relay',
  overrideEnv: string,
  code: string,
): Promise<Record<string, unknown>> {
  const { chooseAgentMbxModule } = await import('@cleocode/core/orchestrate/agentmbx-host');
  const choice = await chooseAgentMbxModule(name, process.env[overrideEnv]);
  const fix = `run cleo upgrade agentmbx, or set ${overrideEnv} to the host install's module`;
  if (!choice.ok) throw new CloudListenError(code, `agentmbx/${name}: ${choice.reason}`, fix);
  try {
    return (await import(choice.specifier)) as Record<string, unknown>;
  } catch (err) {
    throw new CloudListenError(
      code,
      `agentmbx/${name} at ${choice.specifier} could not be loaded: ${String(err)}`,
      fix,
    );
  }
}

/** Load agentmbx/relay (the stateless client and host signer). */
async function loadAgentMbxRelay(): Promise<AgentMbxRelayModule> {
  const code = 'E_AGENTMBX_RELAY_UNAVAILABLE';
  const mod = (await importAgentMbxModule(
    'relay',
    'CLEO_AGENTMBX_RELAY',
    code,
  )) as Partial<AgentMbxRelayModule>;
  if (
    typeof mod.createStatelessRelayClient === 'function' &&
    typeof mod.hostSigner === 'function'
  ) {
    return mod as AgentMbxRelayModule;
  }
  throw new CloudListenError(
    code,
    'agentmbx/relay has no stateless client',
    'run cleo upgrade agentmbx',
  );
}

/** The part of the `agentmbx/core` module the listener uses. */
interface AgentMbxCoreModule extends AgentMbxTaskModule {
  taskAddress(task: string): string;
  openMailbox(opts: { as?: string; cli?: string; session?: string }): AgentMbxRpcCoreMailbox &
    AgentMbxCoreMailbox & {
      close(): void;
    };
}

/** Load `agentmbx/core` (`openMailbox`). */
async function loadAgentMbxCore(): Promise<AgentMbxCoreModule> {
  const code = 'E_AGENTMBX_CORE_UNAVAILABLE';
  const mod = (await importAgentMbxModule(
    'core',
    CLEO_AGENTMBX_CORE_ENV,
    code,
  )) as Partial<AgentMbxCoreModule>;
  if (typeof mod.openMailbox === 'function') return mod as AgentMbxCoreModule;
  throw new CloudListenError(code, 'agentmbx/core has no openMailbox', 'run cleo upgrade agentmbx');
}

/** One JSON log line on stderr. */
function writeLog(rec: CleoRpcListenerLogRecord): void {
  if (rec.level === 'debug' && process.env['CLEO_RPC_LISTEN_DEBUG'] !== '1') return;
  process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n');
}

/**
 * The host's live local mailboxes for a presence post (T14884), through the
 * agentmbx adapter (never `~/.agentmbx` or `mbx.db` directly). A failed read
 * throws with its cause, so the loop logs it and posts no empty list.
 *
 * @returns Name, harness and status of each held or idle mailbox.
 */
export async function hostPresenceAgents(): Promise<HostPresenceAgent[]> {
  const { listLiveMailboxes } = await import('@cleocode/core/orchestrate/agentmbx');
  const live = await listLiveMailboxes();
  if (!live.ok) throw new Error(live.warning, { cause: live.cause });
  return live.value;
}

/** T16090: tell Nexus which relay project serves this folder's project. Never stops the listener. */
async function linkRelayProject(
  cfg: CloudListenConfig,
  projectRoot: string,
  signal: AbortSignal,
): Promise<void> {
  const relaySlug = (cfg.relayDirect as CloudListenRelayDirectConfig).relayProject;
  const out = await import('@cleocode/core/cloud/nexus-relay-link.js')
    .then((m) => m.sendProjectRelayLink({ projectRoot, apiUrl: cfg.apiUrl, relaySlug, signal }))
    .catch((err: unknown) => ({
      linked: false as const,
      reason: describeListenerError(err),
      fix: 'run cleo upgrade',
    }));
  if (signal.aborted) return;
  writeLog(
    out.linked
      ? { level: 'info', event: 'project.relay-linked', reason: relaySlug }
      : { level: 'warn', event: 'project.relay-link-missing', reason: out.reason + '. ' + out.fix },
  );
}

/** Start the presence loop for a relay-direct listener. */
async function startPresence(
  cfg: CloudListenConfig,
  sign: (m: string) => string | Promise<string>,
  signal: AbortSignal,
): Promise<{ done: Promise<void> }> {
  const { startHostPresenceLoop } = await import('@cleocode/core/cloud/nexus-host-presence.js');
  const rd = cfg.relayDirect as CloudListenRelayDirectConfig;
  return startHostPresenceLoop({
    apiUrl: cfg.apiUrl,
    enrolmentId: rd.enrolmentId,
    sign,
    listAgents: hostPresenceAgents,
    signal,
    log: (rec) =>
      writeLog({
        level: rec.level,
        event: rec.event,
        ...(rec.status !== undefined ? { status: String(rec.status) } : {}),
        ...(rec.reason !== undefined ? { reason: rec.reason } : {}),
        ...(rec.agents !== undefined ? { reason: rec.agents + ' agent(s)' } : {}),
        ...(rec.retryInMs !== undefined ? { backoffMs: rec.retryInMs } : {}),
      }),
  });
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
  configureLocalTaskV1Projection({ project: cfg.relayDirect?.relayProject });
  const core = cfg.relayDirect ? null : await loadAgentMbxCore();
  let taskModule: AgentMbxTaskModule | null = core;
  const { createCliGatewayHandler } = await import('../../dispatch/adapters/cli.js');
  const store = await import('@cleocode/core/store/session-store');

  // A remote caller never acts as this process's own session.
  if (process.env['CLEO_SESSION_ID']) {
    delete process.env['CLEO_SESSION_ID'];
    writeLog({ level: 'warn', event: 'listener.cleared-ambient-session' });
  }

  const mbx = core
    ? core.openMailbox({
        as: cfg.as,
        ...(cfg.mbxCli ? { cli: cfg.mbxCli } : {}),
        ...(cfg.mbxSession ? { session: cfg.mbxSession } : {}),
      })
    : null;
  const nexus = createNexusCleoRpcVerifiers({
    nexusApiUrl: cfg.apiUrl,
    allowInsecureLocalhost: cfg.allowInsecureLocalhost,
    onError: (r) =>
      writeLog({ level: 'warn', event: 'nexus.jwks-error', error: describeListenerError(r.error) }),
  });
  // G11: one org-bound sender policy for the mailbox (live signer check) and the handler (allowed key ids).
  const wiring = cloudListenSenderWiring(cfg, nexus);
  let mailbox: CleoRpcListenerMailbox;
  let presenceSigner: ((m: string) => string | Promise<string>) | null = null;
  if (mbx) {
    mailbox = createAgentMbxCoreRpcMailbox(mbx, wiring.mailboxOptions);
  } else {
    const rd = cfg.relayDirect as CloudListenRelayDirectConfig;
    const relay = await loadAgentMbxRelay();
    taskModule = relay;
    const hostKey = readKeyPairFile(rd.hostKeyFile);
    const encKey = readKeyPairFile(rd.encKeyFile);
    const signer = relay.hostSigner(hostKey);
    presenceSigner = (m) => signer.sign(m);
    const grants = createNexusHostGrantSource({
      apiUrl: cfg.apiUrl,
      enrolmentId: rd.enrolmentId,
      sign: (m) => signer.sign(m),
    });
    const senderHost = cfg.expectedSender.slice(cfg.expectedSender.indexOf('@') + 1);
    let senderPublicKeys = await nexus.getSenderPublicKeys({
      orgId: cfg.orgId,
      host: senderHost,
    });
    mailbox = createRelayDirectRpcMailbox({
      relay,
      relayUrl: rd.relayUrl,
      project: rd.relayProject,
      host: rd.host,
      as: cfg.as,
      hostKey,
      encKey,
      grant: (force) => grants.get(force),
      senderKeys: (host) => (host === senderHost ? senderPublicKeys : undefined),
      refreshSenderKeys: async (force) => {
        senderPublicKeys = await nexus.getSenderPublicKeys(
          { orgId: cfg.orgId, host: senderHost },
          force === true,
        );
      },
      ...(rd.relayPubkey ? { relayPubkey: rd.relayPubkey } : {}),
      onAckError: (err) =>
        writeLog({ level: 'warn', event: 'relay.ack-failed', error: describeListenerError(err) }),
    });
    // G11: a relay-direct sender key id is checked against the org too.
    mailbox = withOrgBoundSender(mailbox, wiring.policy);
    if (!rd.relayPubkey) {
      writeLog({
        level: 'warn',
        event: 'relay.accept-unverified',
        reason:
          'no --relay-pubkey: reply accepts from the relay are not checked against the relay key (TLS only). Pass --relay-pubkey <base64> from ' +
          rd.relayUrl +
          '/.well-known/relay-keys.json (kid project:' +
          rd.relayProject +
          ').',
      });
    }
  }
  const ac = new AbortController();
  if (!presenceSigner) {
    writeLog({
      level: 'info',
      event: 'presence.disabled',
      reason: 'host presence needs --enrolment (relay-direct mode, the host key signs it)',
    });
  }
  const presence = presenceSigner ? await startPresence(cfg, presenceSigner, ac.signal) : null;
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
    createSession: async (caller, auth) => {
      const id = await allocateCleoRpcSession(caller, auth, store);
      writeLog({ level: 'info', event: 'session.created' });
      return id;
    },
    endSession: async (id) => {
      await store.endSession(id, 'cleo cloud listen stopped');
    },
  });
  const projectRoot = (await import('@cleocode/core/project-scope')).getProjectRoot();
  const taskReplayStore = (
    await import('@cleocode/core/store/task-operation-results')
  ).createTaskV1ReplayStore(projectRoot);
  const grantStore = (await import('@cleocode/core/store/rpc-grant-usage')).createCleoRpcGrantStore(
    projectRoot,
  );
  const taskOutbox = (await import('@cleocode/core/store/task-v1-outbox.js')).createTaskV1Outbox(
    projectRoot,
  );
  const handler = createCleoRpcHandler(createCliGatewayHandler(), {
    expectedOrgId: cfg.orgId,
    expectedProjectId: cfg.projectId,
    ...(cfg.ownerId ? { expectedOwnerId: cfg.ownerId } : {}),
    // Pins replace the key-set-derived ids; otherwise every published relay key
    // (kid, Nexus fp, AgentMBX fp) not bound to another org (G11). getSenderKeyIds throws on a key-set outage,
    // which the listener turns into "leave unacked and back off".
    allowedSenderKeyIds: wiring.allowedSenderKeyIds,
    verifyMutationGrant: nexus.verifyMutationGrant,
    verifyConfirmTicket: nexus.verifyConfirmTicket,
    resolveSession: (caller, op, auth) => sessions.resolveSession(caller, op, auth),
    isSessionLive: isLive,
    grantStore,
    ledgerStore: taskReplayStore,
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

  const reportResult = core
    ? createTaskV1ResultReporter({
        as: cfg.as,
        codec: taskV1CodecFrom(core),
        taskAddress: (task) => core.taskAddress(task),
        projectRoot,
        transport: (
          await import('@cleocode/core/orchestrate/agentmbx')
        ).createAgentMbxCoreTransport(core.openMailbox),
      })
    : undefined;
  const taskHandler = taskModule
    ? createTaskV1RpcAdapter({
        codec: taskV1CodecFrom(taskModule),
        handler,
        expectedOrgId: cfg.orgId,
        expectedProjectId: cfg.projectId,
        ...(cfg.ownerId ? { expectedOwnerId: cfg.ownerId } : {}),
        expectedTaskProject: cfg.relayDirect
          ? (cfg.relayDirect as CloudListenRelayDirectConfig).relayProject
          : cfg.projectId,
        as: cfg.as,
        outbox: taskOutbox,
        ...(cfg.relayDirect ? { taskProject: cfg.relayDirect.relayProject } : {}),
        allowedSenderKeyIds: wiring.allowedSenderKeyIds,
        verifyMutationGrant: nexus.verifyMutationGrant,
        ...(taskReplayStore ? { replayStore: taskReplayStore } : {}),
        ...(reportResult ? { reportResult } : {}),
      })
    : undefined;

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
      (cfg.relayDirect
        ? ' (relay-direct ' +
          cfg.relayDirect.host +
          ' at ' +
          cfg.relayDirect.relayUrl +
          '/p/' +
          cfg.relayDirect.relayProject +
          ')'
        : '') +
      (cfg.signerKeys ? ' (pinned signer keys)' : '') +
      (cfg.allowInsecureLocalhost ? ' (insecure localhost allowed)' : ''),
  });
  const linking = cfg.relayDirect ? linkRelayProject(cfg, projectRoot, ac.signal) : null;
  // With --once the poll can end first, so the link is sent before it.
  if (cfg.once) await linking;
  try {
    const listener = startCleoRpcHostListener({
      mailbox,
      handler,
      taskHandler,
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
    ac.abort();
    await presence?.done;
    await sessions.endAll();
    try {
      mbx?.close();
    } catch {
      // best-effort
    }
  }
}
