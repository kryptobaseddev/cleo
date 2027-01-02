/**
 * Host-side `cleo-rpc` envelope handler (Unified MCP Hub Phase 1.6, R5).
 *
 * Cleo Nexus `/mcp` wraps a remote `cleo_*` tool call in an AgentMBX
 * `request` envelope addressed to `cleo-rpc@<host>`. The host daemon verifies the
 * envelope signature, then hands the decrypted body AND the authenticated
 * sender to {@link createCleoRpcHandler}, which:
 *
 *   0. refuses any sender whose key id is not in `allowedSenderKeyIds` (the
 *      Nexus virtual host key). The envelope body is only trusted for what the
 *      authenticated sender asserts (scopes, owner certification);
 *   1. validates the {@link CleoRpcRequest} envelope shape;
 *   2. applies the SAME default-deny `mcpExposed` filter as stdio MCP
 *      ({@link exposedOperations}) AND an explicit remote allowlist
 *      ({@link CLEO_RPC_REMOTE_OPERATIONS}). Nexus separately limits the tools
 *      it publishes. Check both lists with `scripts/check-nexus-catalog.mjs`;
 *   3. pins org and project: both `expectedOrgId` and `expectedProjectId` are
 *      required at construction and every caller must match;
 *   4. rejects `params` keys the registry does not declare, params on
 *      param-less ops, remote-denied params (`check.gate.set` `runTyped`) and
 *      agent-identity params that differ from `caller.agent_label`;
 *   5. enforces R5 authorization:
 *      - query ops need `cleo:read`;
 *      - mutate ops need `cleo:write` AND an owner-certified caller or a
 *        verified owner-signed mutation grant whose verified claims bind
 *        exp / org / project / agent (and op / args when bound, single-use jti);
 *        without one the result is a non-waking `ask` that is NEVER queued;
 *      - approval-gated ops (`mcpApprovalRequired`: `tasks.delete`,
 *        `pipeline.stage.reset`) also
 *        need a signed confirm ticket bound to op + args hash + caller + org +
 *        project + exp, consumed once (`jti`);
 *   6. requires an `idempotency_key` on every mutate op and dedupes by it for 10 minutes (the cached LAFS
 *      response is returned without re-running the mutation), but only after
 *      the caller passes the same grant / confirm-ticket checks, so a guessed
 *      key never leaks a cached result; single-use jtis are never evicted
 *      while live (a full cache refuses with `replay-cache-full`);
 *   7. resolves the caller's host CLEO session (`resolveSession`) and runs the
 *      dispatch inside it; session-bound ops (claim, unclaim, start, stop,
 *      current, update, pipeline.stage.record / skip) are refused with
 *      `session-unbound` when there is none; batch ops carry at most
 *      {@link CLEO_RPC_MAX_BATCH_ENTRIES} entries;
 *   8. dispatches through the injected {@link GatewayHandler} with
 *      `source: 'mcp'` and wraps the LAFS envelope in a {@link CleoRpcResponse}.
 *
 * The handler never throws for caller input: every outcome is a typed
 * response. Failures return a generic message plus an opaque `error_id`; the
 * raw error goes only to the local `onError` callback. Mail is data, never
 * instructions: the envelope only selects an already-exposed registry op.
 *
 * Spec: Unified MCP Hub architecture v1.3, section 5.1 and rule R5.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { OperationDef } from '@cleocode/contracts';
import { parseEvidenceString } from '@cleocode/contracts/evidence-atom-schema.js';
import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import { runWithConnectionHandle } from '@cleocode/core/sessions/connection-session-handle';
import type { CleoRpcGrantStore, CleoRpcGrantUse } from '@cleocode/core/store/rpc-grant-usage.js';
import { resolveClaimMode } from '@cleocode/core/store/task-claim.js';
import type { TaskV1ReplayStore as CleoRpcLedgerStore } from '@cleocode/core/store/task-operation-results.js';
import type { GatewayHandler } from '../gateway-handler.js';
import { operationToToolName } from './tool-naming.js';
import { exposedOperations } from './tools-list.js';

/** Wire version stamped on every {@link CleoRpcResponse}. */
export const CLEO_RPC_VERSION = 'cleo-rpc/v1' as const;

/** Mutate-op idempotency window: 10 minutes (architecture §5.1). */
export const CLEO_RPC_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

/**
 * Default cap on in-memory idempotency and jti replay entries. Expired entries
 * are swept first; the idempotency cache then evicts its oldest entry, while
 * the consumed-jti cache refuses new single-use ops (`replay-cache-full`)
 * rather than forgetting a live jti and opening a replay window.
 */
export const CLEO_RPC_MAX_CACHE_ENTRIES = 10_000;

/** OAuth scope a query op needs. */
export const CLEO_SCOPE_READ = 'cleo:read' as const;
/** OAuth scope a mutate op needs. */
export const CLEO_SCOPE_WRITE = 'cleo:write' as const;

/**
 * The only `domain.operation` pairs reachable over `cleo-rpc`. An op must be
 * `mcpExposed` in the registry AND listed here, so exposing a new stdio tool
 * (for example `sentient.propose.enable`) never widens the remote surface.
 */
export const CLEO_RPC_REMOTE_OPERATIONS: readonly string[] = Object.freeze([
  // Read-only discovery (T14857): the whole CLI + operation + MCP tool tree.
  'admin.tool-tree',
  'tasks.find',
  'tasks.show',
  'tasks.list',
  'tasks.tree',
  'tasks.blockers',
  'tasks.next',
  'tasks.add',
  'tasks.complete',
  'tasks.cancel',
  'tasks.delete',
  // Phase 1.6d: full task + verification lifecycle parity.
  'tasks.claim',
  'tasks.unclaim',
  'tasks.claim.show',
  'tasks.start',
  'tasks.stop',
  'tasks.update',
  'tasks.assignee',
  'tasks.plan',
  'tasks.current',
  'tasks.depends',
  'tasks.completion.evaluate',
  'check.gate.status',
  'check.gate.set',
  'check.verify.explain',
  'pipeline.stage.status',
  'pipeline.stage.gate.pass',
  'pipeline.stage.gate.fail',
  // Phase 1.6f (T14848): planning / structure parity: relations, dependency
  // checks, sagas, AC listing, WorkGraph views, bulk intake and RCASD stages.
  'tasks.relates',
  'tasks.relates.add',
  'tasks.relates.add-batch',
  'tasks.relates.remove',
  'tasks.deps.validate',
  'tasks.deps.tree',
  'tasks.saga.create',
  'tasks.saga.add',
  'tasks.saga.detach',
  'tasks.saga.list',
  'tasks.saga.members',
  'tasks.saga.rollup',
  'tasks.req.list',
  'tasks.rollup',
  'tasks.frontier',
  'tasks.label.list',
  'tasks.add-batch',
  'tasks.reparent',
  'tasks.reorder',
  'pipeline.stage.validate',
  'pipeline.stage.history',
  'pipeline.stage.guidance',
  'pipeline.stage.record',
  'pipeline.stage.skip',
  // Approval-gated (mcpApprovalRequired): needs a signed confirm ticket.
  'pipeline.stage.reset',
  // T14879: PR review and read-only session, docs and memory views for agents
  // without the CLI. review.verdict acts as the caller's session (session-bound below).
  'check.review.packet',
  'check.review.check',
  'check.review.verdict',
  'session.status',
  'session.list',
  'session.show',
  'session.find',
  'session.handoff.show',
  'session.briefing.show',
  'docs.list',
  'docs.fetch',
  'docs.search',
  'docs.find',
  'docs.status',
  'memory.find',
  'memory.timeline',
  'memory.fetch',
  'memory.decision.find',
  'memory.pattern.find',
  'memory.learning.find',
  'memory.recent',
  'memory.lessons',
  'goal.list',
  // T16332: read a project's goals; bound to the caller's session (below).
  'goal.status',
  'goal.progress',
  'goal.draft.show',
]);

/**
 * Remote ops that take no params at all: any params key is refused (the
 * registry declares none, so the generic undeclared-key check cannot apply).
 */
const CLEO_RPC_PARAMLESS_OPERATIONS: ReadonlySet<string> = new Set([
  'tasks.stop',
  'tasks.plan',
  'tasks.current',
  'tasks.saga.list',
  'tasks.label.list',
  'docs.status',
]);

/**
 * Ops that act as the caller's CLEO session (claim leases, the session's
 * current task). Over cleo-rpc they need a host session resolved for the
 * remote caller ({@link CleoRpcHandlerOptions.resolveSession}); without one
 * they are refused (`session-unbound`) rather than silently running as the
 * host daemon's own ambient session.
 */
export const CLEO_RPC_SESSION_BOUND_OPERATIONS: readonly string[] = Object.freeze([
  'tasks.claim',
  'tasks.unclaim',
  'tasks.start',
  'tasks.stop',
  'tasks.current',
  // `tasks.update` with `status: 'active'` is `cleo start` (a claim lease) and every
  // other update runs `requireActiveSession` against the bound session, so it
  // must never resolve to the host's ambient session either (T14847 B2).
  'tasks.update',
  // RCASD stage writes read the bound session for attribution; without one core
  // would fall back to the host's ambient CLEO_SESSION_ID (PR #3106 nit 2, T14849).
  'pipeline.stage.record',
  'pipeline.stage.skip',
  // T14879: a verdict is recorded under the reviewer's own session; never the host's.
  'check.review.verdict',
  // T16332: a goal is read as the calling session, never as the host's.
  'goal.status',
  'goal.progress',
  'goal.draft.show',
]);

/**
 * Most entries one remote batch op may carry (PR #3106 nit 1, T14849). A larger
 * batch is refused with `invalid-params` before any grant, ticket or
 * idempotency slot is spent, so an oversized call cannot tie up the host.
 */
export const CLEO_RPC_MAX_BATCH_ENTRIES = 50;

/**
 * Batch ops and the array params whose combined length is capped at
 * {@link CLEO_RPC_MAX_BATCH_ENTRIES} over cleo-rpc.
 */
export const CLEO_RPC_BATCH_PARAMS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'tasks.add-batch': Object.freeze(['tasks']),
  'tasks.relates.add-batch': Object.freeze(['relations', 'edges']),
});

/**
 * Params refused over cleo-rpc even though stdio and the CLI accept them.
 * `check.gate.set` `runTyped` would execute typed gate commands on the host;
 * remote verification reads cached typed-gate passes only.
 */
export const CLEO_RPC_REMOTE_DENIED_PARAMS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    // `sessionId` feeds lead-authorship and owner-override lookups: a remote
    // caller must not name a session (the host binds the resolved one).
    'check.gate.set': Object.freeze(['runTyped', 'sessionId']),
  });

/**
 * Evidence atom kinds that run host commands or make host-side network calls
 * from a caller-supplied payload: `tool:` spawns the host toolchain,
 * `callsite-coverage:` spawns `rg`, `deploy:` probes a caller-supplied URL.
 * They are refused over cleo-rpc (`remote-command-execution-forbidden`).
 */
export const CLEO_RPC_FORBIDDEN_EVIDENCE_KINDS: readonly string[] = Object.freeze([
  'tool',
  'callsite-coverage',
  'deploy',
]);

/** Ops whose `evidence` param is screened for {@link CLEO_RPC_FORBIDDEN_EVIDENCE_KINDS}. */
const CLEO_RPC_EVIDENCE_OPERATIONS: ReadonlySet<string> = new Set(['check.gate.set']);

/** Same boundary the evidence parser splits on, case-insensitive (defense in depth). */
const FORBIDDEN_EVIDENCE_PREFIX = /(?:^|;)\s*(?:tool|callsite-coverage|deploy)\s*:/i;

/**
 * Screen an `evidence` param. Returns `null` when it is safe to dispatch,
 * `'invalid'` when it is not a parseable string, or the forbidden kind found.
 */
function screenEvidence(raw: unknown): null | 'invalid' | string {
  if (raw === undefined) return null;
  if (typeof raw !== 'string') return 'invalid';
  const hit = FORBIDDEN_EVIDENCE_PREFIX.exec(raw);
  if (hit)
    return hit[0]
      .replace(/^;?\s*/, '')
      .replace(/\s*:$/, '')
      .toLowerCase();
  let atoms: ReadonlyArray<{ kind: string }>;
  try {
    atoms = parseEvidenceString(raw);
  } catch {
    // The handler would refuse it too; failing closed here keeps parser
    // quirks from smuggling an atom past the screen.
    return 'invalid';
  }
  const bad = atoms.find((a) => CLEO_RPC_FORBIDDEN_EVIDENCE_KINDS.includes(a.kind));
  return bad ? bad.kind : null;
}

/**
 * Params that name the acting agent. When present they must equal the
 * authenticated `caller.agent_label`, so a remote caller can never claim a
 * task or record a gate as another agent.
 */
export const CLEO_RPC_CALLER_BOUND_PARAMS: Readonly<Record<string, string>> = Object.freeze({
  'tasks.claim': 'agentId',
  'check.gate.set': 'agent',
  'pipeline.stage.gate.pass': 'agent',
  // A verdict is attributed to the remote caller, never to the host's CLEO_AGENT_ID.
  'check.review.verdict': 'agent',
});

/** Longest accepted `rpc_id` / `idempotency_key` (characters). */
const MAX_ID_LEN = 128;

/** Longest accepted confirm ticket (characters). */
const MAX_TICKET_LEN = 8192;

/** The authenticated sender of one envelope, established by the host daemon. */
export interface CleoRpcAuth {
  /** Key id the host daemon verified the envelope signature against. */
  senderKeyId: string;
  /** Transport-authenticated sender address, when the mailbox exposes it. */
  senderAddress?: string;
}

/** An owner-signed grant that lets a non-certified caller run a mutate op. */
export interface CleoRpcMutationGrant {
  /** Grant identifier issued by the owner (Nexus approvals queue). */
  grant_id: string;
  /** Owner signature over the grant (verified by the injected verifier). */
  signature: string;
  /** ISO-8601 expiry; required. Informational: the trusted expiry is the verified `exp` claim. */
  expires_at: string;
  /** Any further claims the verifier needs. */
  [claim: string]: unknown;
}

/** Claims a {@link MutationGrantVerifier} returns after checking the signature. */
export interface CleoRpcGrantClaims {
  /** Expiry, seconds since the Unix epoch. */
  exp: number;
  /** Org the grant was issued for. */
  org_id: string;
  /** Project the grant was issued for. */
  project_id: string;
  /** Agent label the grant was issued to. */
  agent_label: string;
  /** `domain.operation` the grant is bound to; unbound when absent. */
  op?: string;
  /** SHA-256 hex of the stable-JSON params the grant is bound to; unbound when absent. */
  args_sha256?: string;
  /** Unique grant use id; required when `single_use` is true. */
  jti?: string;
  /** True for approve-once grants: the `jti` is consumed on first use. */
  single_use?: boolean;
  /** Authority class Nexus used to delegate a claim override. */
  delegated_by?: 'owner' | 'lead';
  /** Verified identity of the delegating owner or lead, signed by Nexus. */
  delegator?: {
    owner_id?: string;
    session_id?: string;
    host_key_id?: string;
  };
  /** Standing rule that explicitly delegates the requested override operation. */
  rule_id?: string;
  /** Exact `domain.operation` values the standing rule delegates; a generic allow-all is insufficient. */
  rule_operations?: string[];
}

/**
 * Classify a grant's claim-override delegation failure. Ordinary mutations need
 * no delegation; owner-delegated overrides pass, malformed claims are invalid,
 * and well-formed lead claims stay unavailable until T15508 lands.
 */
export function cleoRpcDelegationFailure(
  claims: CleoRpcGrantClaims,
  request: Pick<CleoRpcRequest, 'domain' | 'operation' | 'params'>,
  registeredOwnerId?: string,
): 'invalid' | 'lead-unavailable' | null {
  const operation = `${request.domain}.${request.operation}`;
  const claimMode = resolveClaimMode(request.params);
  const overrideCapability =
    request.domain === 'tasks' &&
    ['claim', 'start', 'unclaim'].includes(request.operation) &&
    claimMode === 'take-over'
      ? `${operation}:takeover`
      : request.domain === 'tasks' &&
          ['claim', 'start', 'unclaim', 'update'].includes(request.operation) &&
          claimMode === 'force'
        ? `${operation}:force`
        : null;
  if (overrideCapability === null) return null;
  const delegator = claims.delegator;
  if (claims.delegated_by === 'owner') {
    return isNonEmpty(delegator?.owner_id) &&
      delegator.owner_id === registeredOwnerId &&
      isNonEmpty(claims.rule_id) &&
      Array.isArray(claims.rule_operations) &&
      claims.rule_operations.includes(overrideCapability)
      ? null
      : 'invalid';
  }
  if (claims.delegated_by === 'lead') {
    return isNonEmpty(delegator?.session_id) && isNonEmpty(delegator?.host_key_id)
      ? 'lead-unavailable'
      : 'invalid';
  }
  return 'invalid';
}

/** Claims a {@link ConfirmTicketVerifier} returns after checking the signature. */
export interface CleoRpcConfirmClaims {
  /** Unique ticket id; consumed once. */
  jti: string;
  /** `domain.operation` the ticket confirms, e.g. `tasks.delete`. */
  op: string;
  /** SHA-256 hex of the stable-JSON params the ticket confirms. */
  args_sha256: string;
  /** Agent label the ticket was issued to. */
  caller: string;
  /** Org the ticket was issued for. */
  org_id: string;
  /** Project the ticket was issued for. */
  project_id: string;
  /** Expiry, seconds since the Unix epoch. */
  exp: number;
}

/** Who is calling, as asserted by the authenticated Nexus sender after OAuth + binding checks. */
export interface CleoRpcCaller {
  /** Nexus org the OAuth token is bound to. */
  org_id: string;
  /** Nexus project the call targets. */
  project_id: string;
  /** Agent label of the caller (R4 `?agent=`). */
  agent_label: string;
  /** Granted scopes, e.g. `['cleo:read']`. */
  scopes: string[];
  /** True when the caller session is owner-certified (trusted only from an authenticated sender). */
  owner_certified: boolean;
  /** Owner-signed mutation grant, when the caller is not owner-certified. */
  mutation_grant?: CleoRpcMutationGrant;
  /** Signed, arg-bound confirm ticket for approval-gated ops (A-tools). */
  confirm_ticket?: string;
}

/** The decrypted body of a `cleo-rpc` AgentMBX request envelope. */
export interface CleoRpcRequest {
  /** Caller-visible RPC id; echoed on the response and used as `requestId`. */
  rpc_id: string;
  /** Mutate dedupe key (10-minute window). */
  idempotency_key?: string;
  /** CQRS gateway the caller believes the op lives on. */
  gateway: 'query' | 'mutate';
  /** Canonical domain, e.g. `tasks`. */
  domain: string;
  /** Operation, e.g. `show`. */
  operation: string;
  /** Operation params (already JSON-decoded). */
  params: Record<string, unknown>;
  /** Authenticated caller context. */
  caller: CleoRpcCaller;
}

/** Why a request was refused outright (nothing ran, nothing queued). */
export type CleoRpcRefusal =
  | 'unauthenticated-sender'
  | 'invalid-envelope'
  | 'not-exposed'
  | 'gateway-mismatch'
  | 'org-mismatch'
  | 'project-mismatch'
  | 'scope-missing'
  | 'lead-delegation-unavailable'
  | 'invalid-params'
  | 'confirm-ticket-required'
  | 'confirm-ticket-invalid'
  | 'idempotency-key-required'
  | 'session-unbound'
  | 'remote-command-execution-forbidden'
  | 'idempotency-key-conflict'
  | 'replay-cache-full'
  | 'request-expired';

/** The op ran (or was replayed from the idempotency cache). */
export interface CleoRpcOk {
  version: typeof CLEO_RPC_VERSION;
  status: 'ok';
  rpc_id: string;
  /** Generated MCP tool name, e.g. `cleo_tasks_show`. */
  tool: string;
  /** True when served from the 10-minute idempotency cache. */
  replayed: boolean;
  /** The LAFS envelope exactly as the gateway returned it. */
  response: DispatchResponse;
}

/** A mutate op without a valid grant: ask the owner. Non-waking; never auto-runs later. */
export interface CleoRpcAsk {
  version: typeof CLEO_RPC_VERSION;
  status: 'ask';
  reason: 'mutation-grant-required';
  rpc_id: string;
  tool: string;
  /** Always false: an ask must not wake the host or queue the mutation. */
  wake: false;
}

/** Refused: invalid, not exposed, or unauthorized. */
export interface CleoRpcRefused {
  version: typeof CLEO_RPC_VERSION;
  status: 'refused';
  reason: CleoRpcRefusal;
  rpc_id: string | null;
  message: string;
}

/**
 * The gateway handler threw (outcome unknown; callers must not retry cross-host).
 * The message is generic: the raw error stays on the host (see `onError`).
 */
export interface CleoRpcError {
  version: typeof CLEO_RPC_VERSION;
  status: 'error';
  reason: 'dispatch-failed';
  rpc_id: string;
  tool: string;
  /** Always the generic {@link CLEO_RPC_ERROR_MESSAGE}. */
  message: string;
  /** Opaque id that matches the host-local `onError` record. */
  error_id: string;
}

/** Generic message returned for every dispatch failure. */
export const CLEO_RPC_ERROR_MESSAGE = 'internal error; see host log for error_id' as const;

/**
 * The host's real response was larger than the relay body cap, so the listener
 * replied with this instead (never produced by {@link CleoRpcHandler.handle}).
 * The op may have run; the caller should narrow the query and call again.
 */
export interface CleoRpcResponseTooLarge {
  version: typeof CLEO_RPC_VERSION;
  status: 'error';
  reason: 'response-too-large';
  /** Stable machine code for the refusal. */
  code: 'E_RESPONSE_TOO_LARGE';
  /** Repeating the same call cannot succeed; narrow it with a limit or filter. */
  retryable: false;
  rpc_id: string;
  tool: string;
  /** UTF-8 byte size of the response that was not delivered. */
  response_bytes: number;
  /** The relay body cap it exceeded. */
  max_bytes: number;
  /** How to get a deliverable response (narrow the query). */
  message: string;
}

/** Every outcome of {@link CleoRpcHandler.handle}, plus the listener's {@link CleoRpcResponseTooLarge}. */
export type CleoRpcResponse =
  | CleoRpcOk
  | CleoRpcAsk
  | CleoRpcRefused
  | CleoRpcError
  | CleoRpcResponseTooLarge;

/**
 * Verifies an owner-signed mutation grant. Return the verified claims, or
 * `null` when the signature is invalid.
 */
export type MutationGrantVerifier = (
  grant: CleoRpcMutationGrant,
  request: CleoRpcRequest,
) => CleoRpcGrantClaims | null | Promise<CleoRpcGrantClaims | null>;

/**
 * Verifies a signed confirm ticket. Return the verified claims, or `null`
 * when the signature is invalid.
 */
export type ConfirmTicketVerifier = (
  ticket: string,
  request: CleoRpcRequest,
) => CleoRpcConfirmClaims | null | Promise<CleoRpcConfirmClaims | null>;

/** Host-local record of a failed dispatch; never sent over the relay. */
export interface CleoRpcErrorRecord {
  /** The opaque id returned to the caller. */
  errorId: string;
  /** The request's rpc id. */
  rpcId: string;
  /** The generated tool name. */
  tool: string;
  /** The raw thrown value. */
  error: unknown;
}

/**
 * A live source of allowed sender key ids (sync or async). A source that
 * cannot load its keys right now must throw {@link CleoRpcKeySourceUnavailableError}
 * (transient: the request is retried later) rather than return an empty list
 * (which means "nobody is trusted": the request is refused and dropped).
 */
export type CleoRpcSenderKeyIdsSource = () => readonly string[] | Promise<readonly string[]>;

/** Error code of {@link CleoRpcKeySourceUnavailableError}. */
export const CLEO_RPC_KEY_SOURCE_UNAVAILABLE = 'E_CLEO_RPC_KEY_SOURCE_UNAVAILABLE' as const;

/**
 * The key set that decides whether a sender, grant or confirm ticket is
 * trusted could not be loaded right now (network error, HTTP 5xx, timeout,
 * never loaded, or past its stale-if-error window).
 *
 * TRANSIENT by contract: a sender-key source or verifier throws it, the
 * handler re-throws it (it never turns into `unauthenticated-sender` or
 * `grant-invalid`), and the host listener leaves the mail unacked and backs
 * off, so a Nexus key-set outage delays real requests instead of silently
 * dropping them. A key set that loaded fine but does not contain the signer
 * is NOT this error: that sender is untrusted and its mail is acked and dropped.
 */
export class CleoRpcKeySourceUnavailableError extends Error {
  /** Stable code ({@link CLEO_RPC_KEY_SOURCE_UNAVAILABLE}). */
  readonly code: typeof CLEO_RPC_KEY_SOURCE_UNAVAILABLE = CLEO_RPC_KEY_SOURCE_UNAVAILABLE;
  constructor(message = 'the Nexus relay key set is unavailable') {
    super(message);
    this.name = 'CleoRpcKeySourceUnavailableError';
  }
}

/**
 * True for a {@link CleoRpcKeySourceUnavailableError} (also across module
 * copies, by its `code`).
 *
 * @param err - Any thrown value.
 * @returns Whether it signals a transient key-source outage.
 */
export function isCleoRpcKeySourceUnavailable(err: unknown): boolean {
  return (
    err instanceof CleoRpcKeySourceUnavailableError ||
    (typeof err === 'object' &&
      err !== null &&
      (err as { code?: unknown }).code === CLEO_RPC_KEY_SOURCE_UNAVAILABLE)
  );
}

/** Options for {@link createCleoRpcHandler}. */
export interface CleoRpcHandlerOptions {
  /** Org this host serves. Required; every caller must match. */
  expectedOrgId: string;
  /** Project this host serves. Required; every caller must match. */
  expectedProjectId: string;
  /** Registered owner allowed to delegate claim overrides; absence refuses every owner override. */
  expectedOwnerId?: string;
  /**
   * Key ids the host daemon may authenticate as the sender (the Nexus virtual
   * host key). Required: a non-empty array, or a getter re-read on every
   * envelope so rotated relay kids are picked up without a restart, e.g.
   * `() => nexus.getSenderKeyIds()`. Any other sender is refused; a getter
   * that yields no usable kid, or throws anything else, refuses every sender.
   * A getter that throws {@link CleoRpcKeySourceUnavailableError} makes
   * `handle` re-throw it (transient: retry later, do not drop).
   */
  allowedSenderKeyIds: readonly string[] | CleoRpcSenderKeyIdsSource;
  /** Clock (ms since epoch); injected in tests. */
  now?: () => number;
  /** Idempotency window; defaults to {@link CLEO_RPC_IDEMPOTENCY_TTL_MS}. */
  idempotencyTtlMs?: number;
  /** Cap on idempotency and jti entries; defaults to {@link CLEO_RPC_MAX_CACHE_ENTRIES}. */
  maxCacheEntries?: number;
  /**
   * Verifies owner-signed mutation grants. When absent, grants are never
   * accepted (fail closed) and only owner-certified callers may mutate.
   */
  verifyMutationGrant?: MutationGrantVerifier;
  /**
   * Verifies signed confirm tickets. When absent, approval-gated ops are always
   * refused (fail closed).
   */
  verifyConfirmTicket?: ConfirmTicketVerifier;
  /**
   * Resolves the host CLEO session a remote caller acts in (for example one
   * session per org, project and verified sender, created on first use). The id is
   * set as the dispatch `sessionId` and installed as the connection session
   * for the dispatch, so core resolves claims and focus to it. Required for
   * {@link CLEO_RPC_SESSION_BOUND_OPERATIONS}; when absent or empty, those ops
   * are refused with `session-unbound` and other ops run without one. A
   * resolver that THROWS (or rejects) is treated like a stale session: EVERY op
   * is refused with `session-unbound`, because "lookup failed" is not "this
   * caller has no session", and running a non-bound op without one would let
   * core attribute it to the host's ambient `CLEO_SESSION_ID` / terminal session.
   */
  resolveSession?: (
    caller: CleoRpcCaller,
    op: string,
    auth: CleoRpcAuth,
  ) => string | null | undefined | Promise<string | null | undefined>;
  /**
   * Confirms a session id from {@link CleoRpcHandlerOptions.resolveSession} names
   * a LIVE (existing, active) host session. Core falls back to the env /
   * terminal session when a connection session has no row, so an id that is not
   * live must never be dispatched: the op is refused with `session-unbound`.
   * Defaults to a lookup in the host session store; throwing means not live.
   */
  isSessionLive?: (sessionId: string) => boolean | Promise<boolean>;
  /** Durable single-use grant and confirm-ticket consumption; absent keeps the process-local cache. */
  grantStore?: CleoRpcGrantStore;
  /** Recovers a pending result from CLEO's dispatch audit after restart. */
  ledgerStore?: CleoRpcLedgerStore;
  /** Receives the raw error for every failed dispatch (host-local logging). */
  onError?: (record: CleoRpcErrorRecord) => void;
  /** Exposed-op source; defaults to the stdio MCP filter. Tests only. */
  exposed?: () => OperationDef[];
}

/** A host-side `cleo-rpc` handler. */
export interface CleoRpcHandler {
  /**
   * Handle one decrypted envelope body from an authenticated sender. Never
   * throws for caller input. Throws {@link CleoRpcKeySourceUnavailableError}
   * (and nothing is consumed or dispatched) when the sender-key source or a
   * grant / ticket verifier reports its key set as temporarily unavailable:
   * the caller must retry later rather than refuse or drop the request.
   *
   * @param mayStart - Asked right before a mutate op starts, after it waited for other writes and
   *   for the store. False refuses it with `request-expired`. A stored result is still returned.
   */
  handle(envelope: unknown, auth: CleoRpcAuth, mayStart?: () => boolean): Promise<CleoRpcResponse>;
  /** Live (unexpired) idempotency entries; for diagnostics and tests. */
  idempotencyEntries(): number;
  /** Live consumed-jti entries (grants + confirm tickets); for diagnostics and tests. */
  consumedJtiEntries(): number;
}

interface CleoRpcWriteQueue {
  tail: Promise<void>;
}

const cleoRpcWriteQueues = new WeakMap<CleoRpcHandler, CleoRpcWriteQueue>();
const cleoRpcWriteQueueContext = new AsyncLocalStorage<CleoRpcWriteQueue>();

/**
 * Run one write in the queue shared by a plain RPC handler and its task/v1 adapter.
 * Nested handler calls reuse the active queue instead of deadlocking behind themselves.
 */
export function withCleoRpcWriteQueue<T>(
  handler: CleoRpcHandler,
  work: () => Promise<T>,
): Promise<T> {
  let queue = cleoRpcWriteQueues.get(handler);
  if (!queue) {
    queue = { tail: Promise.resolve() };
    cleoRpcWriteQueues.set(handler, queue);
  }
  if (cleoRpcWriteQueueContext.getStore() === queue) return work();
  const result = queue.tail.then(() => cleoRpcWriteQueueContext.run(queue, work));
  queue.tail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/** Result of {@link parseCleoRpcRequest}. */
export type ParseResult = { ok: true; request: CleoRpcRequest } | { ok: false; message: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A 1-128 char id with no leading or trailing whitespace (so `"   "` is never an id). */
function isId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LEN && v === v.trim();
}

function isNonEmpty(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

/**
 * Validate an untrusted envelope body into a {@link CleoRpcRequest}.
 *
 * @param input - The decrypted, JSON-decoded envelope body.
 * @returns The typed request, or a message naming the first invalid field.
 */
export function parseCleoRpcRequest(input: unknown): ParseResult {
  if (!isRecord(input)) return { ok: false, message: 'envelope must be an object' };
  const { rpc_id, idempotency_key, gateway, domain, operation, params, caller } = input;
  if (!isId(rpc_id)) return { ok: false, message: 'rpc_id must be a 1-128 char string' };
  if (idempotency_key !== undefined && !isId(idempotency_key)) {
    return { ok: false, message: 'idempotency_key must be a 1-128 char string' };
  }
  if (gateway !== 'query' && gateway !== 'mutate') {
    return { ok: false, message: "gateway must be 'query' or 'mutate'" };
  }
  if (!isNonEmpty(domain)) return { ok: false, message: 'domain is required' };
  if (!isNonEmpty(operation)) return { ok: false, message: 'operation is required' };
  if (params !== undefined && !isRecord(params)) {
    return { ok: false, message: 'params must be an object' };
  }
  if (!isRecord(caller)) return { ok: false, message: 'caller is required' };
  const c = caller;
  if (!isNonEmpty(c.org_id)) return { ok: false, message: 'caller.org_id is required' };
  if (!isNonEmpty(c.project_id)) return { ok: false, message: 'caller.project_id is required' };
  if (!isNonEmpty(c.agent_label)) return { ok: false, message: 'caller.agent_label is required' };
  if (!Array.isArray(c.scopes) || !c.scopes.every((s) => typeof s === 'string')) {
    return { ok: false, message: 'caller.scopes must be a string array' };
  }
  if (typeof c.owner_certified !== 'boolean') {
    return { ok: false, message: 'caller.owner_certified must be a boolean' };
  }
  let grant: CleoRpcMutationGrant | undefined;
  if (c.mutation_grant !== undefined) {
    const g = c.mutation_grant;
    if (!isRecord(g) || !isNonEmpty(g.grant_id) || !isNonEmpty(g.signature)) {
      return { ok: false, message: 'caller.mutation_grant needs grant_id and signature' };
    }
    if (!isNonEmpty(g.expires_at)) {
      return { ok: false, message: 'caller.mutation_grant.expires_at is required' };
    }
    grant = g as CleoRpcMutationGrant;
  }
  if (
    c.confirm_ticket !== undefined &&
    (!isNonEmpty(c.confirm_ticket) || c.confirm_ticket.length > MAX_TICKET_LEN)
  ) {
    return { ok: false, message: 'caller.confirm_ticket must be a non-empty string' };
  }
  return {
    ok: true,
    request: {
      rpc_id,
      ...(idempotency_key !== undefined ? { idempotency_key } : {}),
      gateway,
      domain,
      operation,
      params: (params as Record<string, unknown> | undefined) ?? {},
      caller: {
        org_id: c.org_id,
        project_id: c.project_id,
        agent_label: c.agent_label,
        scopes: [...(c.scopes as string[])],
        owner_certified: c.owner_certified,
        ...(grant ? { mutation_grant: grant } : {}),
        ...(c.confirm_ticket !== undefined ? { confirm_ticket: c.confirm_ticket as string } : {}),
      },
    },
  };
}

/** Stable JSON (sorted keys) so the same args always fingerprint the same. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (isRecord(value)) {
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + stableJson(value[k]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * SHA-256 hex over the stable JSON of a params object. Nexus signs this value
 * into confirm tickets and grants (`args_sha256`); the host recomputes it.
 *
 * @param params - The request params.
 * @returns Lowercase hex digest.
 */
export function cleoRpcArgsSha256(params: Record<string, unknown>): string {
  return createHash('sha256').update(stableJson(params)).digest('hex');
}

interface IdempotencyEntry {
  fingerprint: string;
  expiresAt: number;
  result: Promise<DispatchResponse>;
  /** Single-use jtis (prefixed) the original call consumed; a retry may present them again. */
  jtis: readonly string[];
}

/** Delete every entry whose expiry (ms since epoch) is at or before `t`. */
function sweepExpired<V>(map: Map<string, V>, expiryOf: (v: V) => number, t: number): void {
  for (const [k, v] of map) if (expiryOf(v) <= t) map.delete(k);
}

/**
 * Insert into a Map after sweeping expired entries, then evict the oldest
 * entries beyond `max`. Only for caches where forgetting a live entry is
 * safe (idempotency: a forgotten key just runs again, guarded by its grant).
 */
function setCapped<V>(
  map: Map<string, V>,
  key: string,
  value: V,
  max: number,
  expiryOf: (v: V) => number,
  t: number,
): void {
  sweepExpired(map, expiryOf, t);
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

function requireNonBlank(name: string, v: unknown): string {
  if (typeof v !== 'string' || v.trim().length === 0) {
    throw new TypeError('createCleoRpcHandler: ' + name + ' is required (non-empty string)');
  }
  return v;
}

/**
 * Build a host-side `cleo-rpc` handler over a gateway handler.
 *
 * @param gateway - The transport-neutral gateway handler (same one stdio MCP uses).
 * @param opts - Org/project pins, sender allowlist, verifiers, clock and caps.
 * @returns A {@link CleoRpcHandler}.
 * @throws TypeError when `expectedOrgId`, `expectedProjectId` or
 *   `allowedSenderKeyIds` is missing or blank.
 */
export function createCleoRpcHandler(
  gateway: GatewayHandler,
  opts: CleoRpcHandlerOptions,
): CleoRpcHandler {
  const expectedOrgId = requireNonBlank('expectedOrgId', opts?.expectedOrgId);
  const expectedProjectId = requireNonBlank('expectedProjectId', opts?.expectedProjectId);
  const allowed = opts?.allowedSenderKeyIds;
  let staticSenderKeys: ReadonlySet<string> | null = null;
  let senderKeySource: CleoRpcSenderKeyIdsSource | null = null;
  if (typeof allowed === 'function') {
    senderKeySource = allowed;
  } else if (Array.isArray(allowed) && allowed.length > 0) {
    const set = new Set<string>();
    for (const k of allowed) set.add(requireNonBlank('allowedSenderKeyIds[]', k));
    staticSenderKeys = set;
  } else {
    throw new TypeError(
      'createCleoRpcHandler: allowedSenderKeyIds is required (non-empty array or getter)',
    );
  }
  /** True when `keyId` is currently allowed. A failing or empty getter allows nobody. */
  const senderAllowed = async (keyId: string): Promise<boolean> => {
    if (staticSenderKeys) return staticSenderKeys.has(keyId);
    if (!senderKeySource) return false;
    let live: unknown;
    try {
      live = await senderKeySource();
    } catch (err) {
      // Keys temporarily unavailable is not "untrusted": let the caller retry.
      if (isCleoRpcKeySourceUnavailable(err)) throw err;
      return false;
    }
    if (!Array.isArray(live)) return false;
    return live.some((k) => typeof k === 'string' && k.trim().length > 0 && k === keyId);
  };

  const now = opts.now ?? Date.now;
  const ttl = opts.idempotencyTtlMs ?? CLEO_RPC_IDEMPOTENCY_TTL_MS;
  const maxEntries = Math.max(1, opts.maxCacheEntries ?? CLEO_RPC_MAX_CACHE_ENTRIES);
  const exposedSource = opts.exposed ?? exposedOperations;
  const remote = new Set(CLEO_RPC_REMOTE_OPERATIONS);
  const sessionBound = new Set(CLEO_RPC_SESSION_BOUND_OPERATIONS);
  const cache = new Map<string, IdempotencyEntry>();
  /** Consumed jtis (grants and confirm tickets) → expiry in ms. */
  const consumed = new Map<string, number>();

  const purge = (): void => {
    const t = now();
    for (const [k, e] of cache) if (e.expiresAt <= t) cache.delete(k);
    for (const [k, exp] of consumed) if (exp <= t) consumed.delete(k);
  };

  const refuse = (
    reason: CleoRpcRefusal,
    rpcId: string | null,
    message: string,
  ): CleoRpcRefused => ({
    version: CLEO_RPC_VERSION,
    status: 'refused',
    reason,
    rpc_id: rpcId,
    message,
  });

  /** True when `exp` (epoch seconds) is a finite number still in the future. */
  const unexpired = (exp: unknown): exp is number =>
    typeof exp === 'number' && Number.isFinite(exp) && exp * 1000 > now();

  /**
   * Check a mutation grant WITHOUT consuming it. Returns the jti to consume for
   * a single-use grant, `null` for a valid reusable one, `false` when the
   * grant is unusable (the caller then gets a non-waking ask), or
   * `lead-unavailable` while Nexus lead registration is pending in T15508.
   */
  const checkGrant = async (
    req: CleoRpcRequest,
    def: OperationDef,
    replayable: ReadonlySet<string>,
  ): Promise<
    | false
    | 'lead-unavailable'
    | null
    | {
        jti: string;
        exp: number;
        delegationRuleId?: string;
        delegatorOwnerId?: string;
        forceClaim?: boolean;
      }
  > => {
    const grant = req.caller.mutation_grant;
    if (!grant || !opts.verifyMutationGrant) return false;
    const stated = Date.parse(grant.expires_at);
    if (Number.isNaN(stated) || stated <= now()) return false;
    let claims: CleoRpcGrantClaims | null;
    try {
      claims = await opts.verifyMutationGrant(grant, req);
    } catch (err) {
      if (isCleoRpcKeySourceUnavailable(err)) throw err;
      return false;
    }
    if (!claims || !unexpired(claims.exp)) return false;
    const c = req.caller;
    if (claims.org_id !== c.org_id || claims.org_id !== expectedOrgId) return false;
    if (claims.project_id !== c.project_id || claims.project_id !== expectedProjectId) return false;
    if (claims.agent_label !== c.agent_label) return false;
    if (claims.op !== undefined && claims.op !== def.domain + '.' + def.operation) return false;
    if (claims.args_sha256 !== undefined && claims.args_sha256 !== cleoRpcArgsSha256(req.params)) {
      return false;
    }
    const forceUpdate =
      req.domain === 'tasks' &&
      req.operation === 'update' &&
      (req.params.status === 'blocked' || req.params.status === 'pending') &&
      claims.rule_operations?.includes('tasks.update:force') === true;
    const delegationFailure = cleoRpcDelegationFailure(
      claims,
      forceUpdate ? { ...req, params: { ...req.params, forceClaim: true } } : req,
      opts.expectedOwnerId,
    );
    if (delegationFailure === 'lead-unavailable') return 'lead-unavailable';
    if (delegationFailure !== null) return false;
    if (claims.single_use === true) {
      if (!isNonEmpty(claims.jti)) return false;
      const key = 'grant:' + claims.jti;
      // Already spent, unless by the very call this idempotent retry replays.
      if (consumed.has(key) && !replayable.has(key)) return false;
      if (opts.grantStore && !replayable.has(key) && (await opts.grantStore.getByJti(key))) {
        return false;
      }
      return {
        jti: key,
        exp: claims.exp,
        ...(isNonEmpty(claims.rule_id) && isNonEmpty(claims.delegator?.owner_id)
          ? { delegationRuleId: claims.rule_id, delegatorOwnerId: claims.delegator.owner_id }
          : {}),
        ...(forceUpdate ? { forceClaim: true } : {}),
      };
    }
    return null;
  };

  /** Check a confirm ticket WITHOUT consuming it. */
  const checkConfirm = async (
    req: CleoRpcRequest,
    def: OperationDef,
    replayable: ReadonlySet<string>,
  ): Promise<
    | { ok: true; jti: string; exp: number }
    | { ok: false; reason: 'confirm-ticket-required' | 'confirm-ticket-invalid' }
  > => {
    const ticket = req.caller.confirm_ticket;
    if (!ticket || !opts.verifyConfirmTicket) {
      return { ok: false, reason: 'confirm-ticket-required' };
    }
    let claims: CleoRpcConfirmClaims | null;
    try {
      claims = await opts.verifyConfirmTicket(ticket, req);
    } catch (err) {
      if (isCleoRpcKeySourceUnavailable(err)) throw err;
      return { ok: false, reason: 'confirm-ticket-invalid' };
    }
    const c = req.caller;
    const bad = { ok: false, reason: 'confirm-ticket-invalid' } as const;
    if (!claims || !isNonEmpty(claims.jti) || !unexpired(claims.exp)) return bad;
    if (claims.op !== def.domain + '.' + def.operation) return bad;
    if (claims.args_sha256 !== cleoRpcArgsSha256(req.params)) return bad;
    if (claims.caller !== c.agent_label) return bad;
    if (claims.org_id !== c.org_id || claims.org_id !== expectedOrgId) return bad;
    if (claims.project_id !== c.project_id || claims.project_id !== expectedProjectId) return bad;
    const key = 'confirm:' + claims.jti;
    if (consumed.has(key) && !replayable.has(key)) return bad;
    if (opts.grantStore && !replayable.has(key) && (await opts.grantStore.getByJti(key))) {
      return bad;
    }
    return { ok: true, jti: key, exp: claims.exp };
  };

  const sessionLive =
    opts.isSessionLive ??
    (async (id: string): Promise<boolean> => {
      // Lazy: the session store pulls in the whole DB layer, which pure
      // envelope users (and tests that mock core) must not load.
      const { getSession } = await import('@cleocode/core/store/session-store');
      return (await getSession(id))?.status === 'active';
    });

  /**
   * The caller's host session. `id: null` means none is configured or
   * resolvable; `stale: true` means a session id was resolved but is not a
   * live session row (never dispatched: core would fall back to the host's).
   */
  const sessionFor = async (
    req: CleoRpcRequest,
    opKey: string,
    auth: CleoRpcAuth,
  ): Promise<{ id: string | null; stale: boolean }> => {
    // Even a successful resolver may provision a session. The project view never needs one.
    if (opKey === 'goal.list' || !opts.resolveSession) return { id: null, stale: false };
    let id: string | null | undefined;
    try {
      id = await opts.resolveSession(req.caller, opKey, auth);
    } catch {
      // Fail closed for every op (PR #3105 review nit): a resolver failure is
      // not "no session", so never fall through to the host's ambient session.
      return { id: null, stale: true };
    }
    if (typeof id !== 'string' || id.trim().length === 0) return { id: null, stale: false };
    try {
      if (!(await sessionLive(id))) return { id: null, stale: true };
    } catch {
      return { id: null, stale: true };
    }
    return { id, stale: false };
  };

  const dispatch = (
    req: CleoRpcRequest,
    def: OperationDef,
    sessionId: string | null,
    ownerForceClaim = false,
  ): Promise<DispatchResponse> => {
    // An omitted agent identity defaults to the authenticated caller, never to
    // the host's CLEO_AGENT_ID or 'unknown'. Applied here, after the grant and
    // idempotency checks, so signed args hashes still cover what the caller sent.
    const authorizedParams =
      ownerForceClaim && def.domain === 'tasks' && def.operation === 'update'
        ? { ...req.params, forceClaim: true }
        : req.params;
    const agentParam = CLEO_RPC_CALLER_BOUND_PARAMS[def.domain + '.' + def.operation];
    const params =
      agentParam !== undefined && authorizedParams[agentParam] === undefined
        ? { ...authorizedParams, [agentParam]: req.caller.agent_label }
        : authorizedParams;
    const dreq: DispatchRequest = {
      gateway: def.gateway,
      domain: def.domain,
      operation: def.operation,
      params,
      source: 'mcp',
      requestId: req.rpc_id,
      ...(req.idempotency_key !== undefined ? { idempotencyKey: req.idempotency_key } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
    if (!sessionId) return gateway.handle(dreq);
    // Install the caller's session as this dispatch's connection session so
    // core claim / focus resolution uses it, never the host's ambient one.
    const connId =
      'cleo-rpc:' + [req.caller.org_id, req.caller.project_id, req.caller.agent_label].join('/');
    return runWithConnectionHandle(connId, () => gateway.handle(dreq), sessionId);
  };

  const handler: CleoRpcHandler = {
    idempotencyEntries(): number {
      purge();
      return cache.size;
    },

    consumedJtiEntries(): number {
      purge();
      return consumed.size;
    },

    async handle(
      envelope: unknown,
      auth: CleoRpcAuth,
      mayStart: () => boolean = () => true,
    ): Promise<CleoRpcResponse> {
      purge();
      // Nothing from an unauthenticated sender is read, echoed or acted on.
      if (
        !isRecord(auth) ||
        typeof auth.senderKeyId !== 'string' ||
        auth.senderKeyId.length === 0 ||
        !(await senderAllowed(auth.senderKeyId))
      ) {
        return refuse('unauthenticated-sender', null, 'sender is not an authorized Nexus host key');
      }
      const parsed = parseCleoRpcRequest(envelope);
      if (!parsed.ok) {
        const id = isRecord(envelope) && isId(envelope.rpc_id) ? envelope.rpc_id : null;
        return refuse('invalid-envelope', id, parsed.message);
      }
      const req = parsed.request;
      for (const flag of ['takeOver', 'forceClaim', 'renew'] as const) {
        if (req.params[flag] !== undefined && typeof req.params[flag] !== 'boolean') {
          return refuse('invalid-params', req.rpc_id, `${flag} must be a boolean`);
        }
      }
      if (
        req.domain === 'tasks' &&
        ['claim', 'start', 'unclaim'].includes(req.operation) &&
        req.params.takeOver === true &&
        req.params.forceClaim === true
      ) {
        return refuse(
          'invalid-params',
          req.rpc_id,
          `${req.operation} takeOver and forceClaim are mutually exclusive`,
        );
      }

      // Default-deny: the exact stdio MCP filter, narrowed to the remote allowlist.
      const def = exposedSource().find(
        (op) =>
          op.mcpExposed === true &&
          op.domain === req.domain &&
          op.operation === req.operation &&
          remote.has(op.domain + '.' + op.operation),
      );
      if (!def) {
        return refuse(
          'not-exposed',
          req.rpc_id,
          req.domain + '.' + req.operation + ' is not remotely exposed',
        );
      }
      const tool = operationToToolName(def);
      if (def.gateway !== req.gateway) {
        return refuse('gateway-mismatch', req.rpc_id, tool + ' is a ' + def.gateway + ' op');
      }
      if (req.caller.org_id !== expectedOrgId) {
        return refuse('org-mismatch', req.rpc_id, 'caller.org_id does not match this host');
      }
      if (req.caller.project_id !== expectedProjectId) {
        return refuse('project-mismatch', req.rpc_id, 'caller.project_id does not match this host');
      }

      const needScope = def.gateway === 'query' ? CLEO_SCOPE_READ : CLEO_SCOPE_WRITE;
      if (!req.caller.scopes.includes(needScope)) {
        return refuse('scope-missing', req.rpc_id, tool + ' needs scope ' + needScope);
      }

      const opKey = def.domain + '.' + def.operation;
      if (CLEO_RPC_PARAMLESS_OPERATIONS.has(opKey)) {
        const extra = Object.keys(req.params);
        if (extra.length > 0) {
          return refuse(
            'invalid-params',
            req.rpc_id,
            tool + ' does not accept param(s): ' + extra.sort().join(', '),
          );
        }
      }
      // Unknown keys are refused when the registry declares params for the op.
      if (def.params !== undefined && def.params.length > 0) {
        const declared = new Set(def.params.map((p) => p.name));
        const unknown = Object.keys(req.params).filter((k) => !declared.has(k));
        if (unknown.length > 0) {
          return refuse(
            'invalid-params',
            req.rpc_id,
            tool + ' does not accept param(s): ' + unknown.sort().join(', '),
          );
        }
      }

      const denied = (CLEO_RPC_REMOTE_DENIED_PARAMS[opKey] ?? []).filter(
        (k) => req.params[k] !== undefined && req.params[k] !== false,
      );
      if (denied.length > 0) {
        return refuse(
          'invalid-params',
          req.rpc_id,
          tool + ' does not accept param(s) over cleo-rpc: ' + denied.join(', '),
        );
      }
      const bound = CLEO_RPC_CALLER_BOUND_PARAMS[opKey];
      if (
        bound !== undefined &&
        req.params[bound] !== undefined &&
        req.params[bound] !== req.caller.agent_label
      ) {
        return refuse(
          'invalid-params',
          req.rpc_id,
          tool + ' param ' + bound + ' must equal caller.agent_label',
        );
      }
      if (CLEO_RPC_EVIDENCE_OPERATIONS.has(opKey)) {
        const verdict = screenEvidence(req.params['evidence']);
        if (verdict === 'invalid') {
          return refuse(
            'invalid-params',
            req.rpc_id,
            tool + ' evidence must be a parseable evidence string',
          );
        }
        if (verdict !== null) {
          return refuse(
            'remote-command-execution-forbidden',
            req.rpc_id,
            tool + ' refuses ' + verdict + ': evidence over cleo-rpc (it would run on the host)',
          );
        }
      }
      const batchKeys = CLEO_RPC_BATCH_PARAMS[opKey];
      if (batchKeys !== undefined) {
        let entries = 0;
        for (const k of batchKeys) {
          const v = req.params[k];
          if (Array.isArray(v)) entries += v.length;
        }
        if (entries > CLEO_RPC_MAX_BATCH_ENTRIES) {
          return refuse(
            'invalid-params',
            req.rpc_id,
            tool +
              ' accepts at most ' +
              CLEO_RPC_MAX_BATCH_ENTRIES +
              ' entries over cleo-rpc (got ' +
              entries +
              '); split the batch',
          );
        }
      }
      // Every remote mutation is deduplicable: a retry after a lost reply must
      // never run it twice (architecture §5.1).
      if (def.gateway === 'mutate' && req.idempotency_key === undefined) {
        return refuse(
          'idempotency-key-required',
          req.rpc_id,
          tool + ' is a mutate op and needs an idempotency_key',
        );
      }

      const ok = (response: DispatchResponse, replayed: boolean): CleoRpcOk => ({
        version: CLEO_RPC_VERSION,
        status: 'ok',
        rpc_id: req.rpc_id,
        tool,
        replayed,
        response,
      });
      const fail = (err: unknown): CleoRpcError => {
        const errorId = randomUUID();
        try {
          opts.onError?.({ errorId, rpcId: req.rpc_id, tool, error: err });
        } catch {
          // Logging must never change the outcome.
        }
        return {
          version: CLEO_RPC_VERSION,
          status: 'error',
          reason: 'dispatch-failed',
          rpc_id: req.rpc_id,
          tool,
          message: CLEO_RPC_ERROR_MESSAGE,
          error_id: errorId,
        };
      };

      const unbound = (): CleoRpcRefused =>
        refuse(
          'session-unbound',
          req.rpc_id,
          tool + ' acts as a CLEO session; the host has no session for caller.agent_label',
        );

      if (def.gateway === 'query') {
        const session = await sessionFor(req, opKey, auth);
        const sessionId = session.id;
        if ((sessionBound.has(opKey) || session.stale) && !sessionId) return unbound();
        try {
          return ok(await dispatch(req, def, sessionId), false);
        } catch (err) {
          return fail(err);
        }
      }

      // --- mutate ---------------------------------------------------------
      const c = req.caller;
      const idemKey =
        req.idempotency_key !== undefined
          ? [
              c.org_id,
              c.project_id,
              auth.senderKeyId,
              auth.senderAddress ?? '',
              c.agent_label,
              req.idempotency_key,
            ].join('\u0000')
          : undefined;
      const fingerprint = createHash('sha256')
        .update(tool + '\u0000' + stableJson(req.params))
        .digest('hex');

      // A retry of an already-authorized call (same caller, key and args) replays
      // the cached response without re-spending a single-use grant or ticket.
      // Replay is only reached AFTER the grant / confirm-ticket checks below, so a
      // caller without valid authorization cannot read a cached result by
      // guessing an idempotency_key (PR #3103 review nit 2).
      const replay = async (hit: IdempotencyEntry): Promise<CleoRpcResponse> => {
        if (hit.fingerprint !== fingerprint) {
          return refuse(
            'idempotency-key-conflict',
            req.rpc_id,
            'idempotency_key was already used for a different tool or params',
          );
        }
        try {
          return ok(await hit.result, true);
        } catch (err) {
          return fail(err);
        }
      };
      // jtis the cached original call consumed: presenting them again is a
      // retry of that call, not a replay attack, so they stay acceptable.
      const firstHit = idemKey !== undefined ? cache.get(idemKey) : undefined;
      const replayable = new Set<string>(
        firstHit && firstHit.fingerprint === fingerprint ? firstHit.jtis : [],
      );
      if (idemKey !== undefined && opts.grantStore) {
        const persisted = await opts.grantStore.getByOperationKey(idemKey);
        if (persisted?.fingerprint === fingerprint) {
          for (const jti of await opts.grantStore.getOperationJtis(idemKey)) {
            replayable.add(jti);
          }
        }
      }

      let grantUse: null | {
        jti: string;
        exp: number;
        delegationRuleId?: string;
        delegatorOwnerId?: string;
        forceClaim?: boolean;
      } = null;
      if (!c.owner_certified) {
        const g = await checkGrant(req, def, replayable);
        if (g === 'lead-unavailable') {
          return refuse(
            'lead-delegation-unavailable',
            req.rpc_id,
            'Lead-delegated claim overrides are unavailable until Nexus lead registration lands in T15508',
          );
        }
        if (g === false) {
          // Non-waking ask. Nothing is stored: a later grant needs a fresh call.
          return {
            version: CLEO_RPC_VERSION,
            status: 'ask',
            reason: 'mutation-grant-required',
            rpc_id: req.rpc_id,
            tool,
            wake: false,
          };
        }
        grantUse = g;
      }

      let confirmUse: { jti: string; exp: number } | null = null;
      if (def.mcpApprovalRequired === true) {
        const t = await checkConfirm(req, def, replayable);
        if (!t.ok) {
          const message =
            t.reason === 'confirm-ticket-required'
              ? tool + ' needs a signed confirm ticket'
              : tool + ' confirm ticket is invalid, expired, mismatched or already used';
          return refuse(t.reason, req.rpc_id, message);
        }
        confirmUse = t;
      }

      // Resolved after authorization (an unauthorized caller never makes the
      // host create a session) and before any jti is consumed.
      const session = await sessionFor(req, opKey, auth);
      const sessionId = session.id;
      const epochBound =
        req.params.expectedEpoch !== undefined &&
        (opKey === 'tasks.complete' || opKey === 'tasks.add-batch');
      if ((sessionBound.has(opKey) || epochBound || session.stale) && !sessionId) return unbound();

      // Authorized: replay a cached result (re-read, since the checks above
      // awaited and a concurrent twin may have run meanwhile). Nothing new is
      // consumed on a replay.
      if (idemKey !== undefined) {
        const hit = cache.get(idemKey);
        if (hit) return replay(hit);
        if (opts.grantStore) {
          const persisted = await opts.grantStore.getByOperationKey(idemKey);
          if (persisted) {
            if (persisted.fingerprint !== fingerprint) {
              return refuse(
                'idempotency-key-conflict',
                req.rpc_id,
                'idempotency_key was already used for a different tool or params',
              );
            }
            if (persisted.responseJson !== null) {
              return ok(JSON.parse(persisted.responseJson) as DispatchResponse, true);
            }
            if (opts.ledgerStore) {
              const recovered = await opts.ledgerStore.getLedgerResult(req.rpc_id);
              if (recovered) {
                return ok(
                  {
                    meta: {
                      gateway: def.gateway,
                      domain: def.domain,
                      operation: def.operation,
                      timestamp: new Date().toISOString(),
                      duration_ms: 0,
                      source: 'mcp',
                      requestId: req.rpc_id,
                      ...(sessionId ? { sessionId } : {}),
                    },
                    success: recovered.success,
                    ...(recovered.data !== undefined ? { data: recovered.data } : {}),
                    ...(recovered.error ? { error: recovered.error } : {}),
                  },
                  true,
                );
              }
            }
            return fail(new Error('The previous cleo-rpc operation has no recoverable outcome'));
          }
        }
      }
      // No stored result: from here on the op would run. A late one spends no grant (T16805).
      const late = (): CleoRpcRefused =>
        refuse('request-expired', req.rpc_id, tool + ' did not run: the request is too old');
      if (!mayStart()) return late();
      // Consume synchronously with the check below so two racing requests with
      // the same single-use grant or ticket cannot both pass.
      for (const use of [grantUse, confirmUse]) {
        if (use && !replayable.has(use.jti) && consumed.has(use.jti)) {
          return use === grantUse
            ? {
                version: CLEO_RPC_VERSION,
                status: 'ask',
                reason: 'mutation-grant-required',
                rpc_id: req.rpc_id,
                tool,
                wake: false,
              }
            : refuse('confirm-ticket-invalid', req.rpc_id, tool + ' confirm ticket already used');
        }
      }
      if (opts.grantStore) {
        for (const use of [grantUse, confirmUse]) {
          if (use && !replayable.has(use.jti) && (await opts.grantStore.getByJti(use.jti))) {
            return use === grantUse
              ? {
                  version: CLEO_RPC_VERSION,
                  status: 'ask',
                  reason: 'mutation-grant-required',
                  rpc_id: req.rpc_id,
                  tool,
                  wake: false,
                }
              : refuse('confirm-ticket-invalid', req.rpc_id, tool + ' confirm ticket already used');
          }
        }
      }
      // Never forget a live jti to make room (that would reopen a replay
      // window): sweep expired ones, then refuse when still full.
      const uses = [grantUse, confirmUse].filter(
        (u): u is { jti: string; exp: number } => u !== null,
      );
      if (uses.length > 0) {
        sweepExpired(consumed, (exp) => exp, now());
        if (consumed.size + uses.length > maxEntries) {
          return refuse(
            'replay-cache-full',
            req.rpc_id,
            'host single-use replay cache is full; retry after outstanding grants or tickets expire',
          );
        }
        for (const u of uses) consumed.set(u.jti, u.exp * 1000);
      }
      const durableUses: CleoRpcGrantUse[] = [];
      const durableOperationKey = idemKey ?? uses.map((use) => use.jti).join('\0');
      for (const use of uses) {
        durableUses.push({
          jti: use.jti,
          operationKey: durableOperationKey,
          fingerprint,
          expiresAt: new Date(use.exp * 1000).toISOString(),
          ...(use === grantUse && grantUse !== null && grantUse.delegationRuleId
            ? { delegationRuleId: grantUse.delegationRuleId }
            : {}),
          ...(use === grantUse && grantUse !== null && grantUse.delegatorOwnerId
            ? { delegatorOwnerId: grantUse.delegatorOwnerId }
            : {}),
        });
      }
      if (idemKey !== undefined && durableUses.length === 0) {
        durableUses.push({
          jti: `operation:${idemKey}`,
          operationKey: idemKey,
          fingerprint,
          expiresAt: new Date(now() + ttl).toISOString(),
        });
      }
      const freshDurableUses = durableUses.filter((use) => !replayable.has(use.jti));
      if (opts.grantStore && (await opts.grantStore.consume(freshDurableUses)) === 'exists') {
        return grantUse
          ? {
              version: CLEO_RPC_VERSION,
              status: 'ask',
              reason: 'mutation-grant-required',
              rpc_id: req.rpc_id,
              tool,
              wake: false,
            }
          : refuse('confirm-ticket-invalid', req.rpc_id, tool + ' confirm ticket already used');
      }

      if (!mayStart()) {
        // The store was busy for too long. Keep that it did not run: a pending row reads as unknown.
        const notRun: DispatchResponse = {
          meta: {
            gateway: def.gateway,
            domain: def.domain,
            operation: def.operation,
            timestamp: new Date().toISOString(),
            duration_ms: 0,
            source: 'mcp',
            requestId: req.rpc_id,
          },
          success: false,
          error: { code: 'E_REQUEST_EXPIRED', message: late().message },
        };
        await opts.grantStore?.put(durableUses, JSON.stringify(notRun));
        return late();
      }

      if (idemKey !== undefined) {
        const result = dispatch(req, def, sessionId, grantUse?.forceClaim === true);
        const entry: IdempotencyEntry = {
          fingerprint,
          expiresAt: now() + ttl,
          result,
          jtis: uses.map((u) => u.jti),
        };
        setCapped(cache, idemKey, entry, maxEntries, (e) => e.expiresAt, now());
        try {
          const response = await result;
          await opts.grantStore?.put(durableUses, JSON.stringify(response));
          return ok(response, false);
        } catch (err) {
          // Drop the failed process-local result. Durable consumption stays pending so
          // a retry must recover the ledger outcome or fail closed, never dispatch twice.
          if (cache.get(idemKey) === entry) cache.delete(idemKey);
          return fail(err);
        }
      }

      try {
        const response = await dispatch(req, def, sessionId, grantUse?.forceClaim === true);
        await opts.grantStore?.put(durableUses, JSON.stringify(response));
        return ok(response, false);
      } catch (err) {
        return fail(err);
      }
    },
  };
  const queued: CleoRpcHandler = {
    ...handler,
    handle(envelope, auth, mayStart) {
      const parsed = parseCleoRpcRequest(envelope);
      if (!parsed.ok || parsed.request.gateway === 'query') return handler.handle(envelope, auth);
      return withCleoRpcWriteQueue(queued, () => handler.handle(envelope, auth, mayStart));
    },
  };
  return queued;
}
