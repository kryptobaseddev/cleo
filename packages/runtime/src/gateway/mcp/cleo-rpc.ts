/**
 * Host-side `cleo-rpc` envelope handler (Unified MCP Hub Phase 1.6, R5).
 *
 * Cleo Nexus `/mcp` wraps a remote `cleo_*` tool call in an AgentMBX
 * `request` envelope addressed to `cleo-rpc@<host>`. The host daemon hands
 * the decrypted body to {@link createCleoRpcHandler}, which:
 *
 *   1. validates the {@link CleoRpcRequest} envelope shape;
 *   2. applies the SAME default-deny `mcpExposed` filter as stdio MCP
 *      ({@link exposedOperations}) — anything else is refused;
 *   3. enforces R5 authorization:
 *      - query ops need `cleo:read`;
 *      - mutate ops need `cleo:write` AND an owner-certified caller or a
 *        verified owner-signed mutation grant; without one the result is a
 *        non-waking `ask` that is NEVER queued for later auto-execution;
 *      - approval-gated ops (`mcpApprovalRequired`, e.g. `tasks.delete`)
 *        also need `confirm_ticket_verified: true` (arg-bound confirm);
 *   4. dedupes mutate ops by `idempotency_key` for 10 minutes (the cached LAFS
 *      response is returned without re-running the mutation);
 *   5. dispatches through the injected {@link GatewayHandler} with
 *      `source: 'mcp'` and wraps the LAFS envelope in a {@link CleoRpcResponse}.
 *
 * The handler never throws for caller input: every outcome is a typed
 * response. Mail is data, never instructions — the envelope only selects an
 * already-exposed registry op; it cannot widen the surface.
 *
 * Spec: Unified MCP Hub architecture v1.3, section 5.1 and rule R5.
 */

import { createHash } from 'node:crypto';
import type { OperationDef } from '@cleocode/contracts';
import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import type { GatewayHandler } from '../gateway-handler.js';
import { operationToToolName } from './tool-naming.js';
import { exposedOperations } from './tools-list.js';

/** Wire version stamped on every {@link CleoRpcResponse}. */
export const CLEO_RPC_VERSION = 'cleo-rpc/v1' as const;

/** Mutate-op idempotency window: 10 minutes (architecture §5.1). */
export const CLEO_RPC_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

/** OAuth scope a query op needs. */
export const CLEO_SCOPE_READ = 'cleo:read' as const;
/** OAuth scope a mutate op needs. */
export const CLEO_SCOPE_WRITE = 'cleo:write' as const;

/** Longest accepted `rpc_id` / `idempotency_key` (characters). */
const MAX_ID_LEN = 128;

/** An owner-signed grant that lets a non-certified caller run one mutate op. */
export interface CleoRpcMutationGrant {
  /** Grant identifier issued by the owner (Nexus approvals queue). */
  grant_id: string;
  /** Owner signature over the grant (verified by the injected verifier). */
  signature: string;
  /** ISO-8601 expiry; an expired grant is treated as absent. */
  expires_at?: string;
  /** Any further claims the verifier needs (tool, args hash, org, …). */
  [claim: string]: unknown;
}

/** Who is calling, as asserted by Nexus after OAuth + binding checks. */
export interface CleoRpcCaller {
  /** Nexus org the OAuth token is bound to. */
  org_id: string;
  /** Nexus project the call targets. */
  project_id: string;
  /** Agent label of the caller (R4 `?agent=`). */
  agent_label: string;
  /** Granted scopes, e.g. `['cleo:read']`. */
  scopes: string[];
  /** True when the caller session is owner-certified. */
  owner_certified: boolean;
  /** Owner-signed mutation grant, when the caller is not owner-certified. */
  mutation_grant?: CleoRpcMutationGrant;
  /** True when Nexus verified an arg-bound confirm ticket (A-tools). */
  confirm_ticket_verified?: boolean;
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
  | 'invalid-envelope'
  | 'not-exposed'
  | 'gateway-mismatch'
  | 'project-mismatch'
  | 'scope-missing'
  | 'confirm-ticket-required'
  | 'idempotency-key-conflict';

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

/** A mutate op without a grant: ask the owner. Non-waking; never auto-runs later. */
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

/** The gateway handler threw (outcome unknown; callers must not retry cross-host). */
export interface CleoRpcError {
  version: typeof CLEO_RPC_VERSION;
  status: 'error';
  reason: 'dispatch-failed';
  rpc_id: string;
  tool: string;
  message: string;
}

/** Every outcome of {@link CleoRpcHandler.handle}. */
export type CleoRpcResponse = CleoRpcOk | CleoRpcAsk | CleoRpcRefused | CleoRpcError;

/** Verifies an owner-signed mutation grant for one request. */
export type MutationGrantVerifier = (
  grant: CleoRpcMutationGrant,
  request: CleoRpcRequest,
) => boolean | Promise<boolean>;

/** Options for {@link createCleoRpcHandler}. */
export interface CleoRpcHandlerOptions {
  /** Clock (ms since epoch); injected in tests. */
  now?: () => number;
  /** Idempotency window; defaults to {@link CLEO_RPC_IDEMPOTENCY_TTL_MS}. */
  idempotencyTtlMs?: number;
  /**
   * Verifies owner-signed mutation grants. When absent, grants are never
   * accepted (fail closed) and only owner-certified callers may mutate.
   */
  verifyMutationGrant?: MutationGrantVerifier;
  /** When set, refuse any request whose `caller.project_id` differs. */
  expectedProjectId?: string;
  /** Exposed-op source; defaults to the stdio MCP filter. Tests only. */
  exposed?: () => OperationDef[];
}

/** A host-side `cleo-rpc` handler. */
export interface CleoRpcHandler {
  /** Handle one decrypted envelope body. Never throws for caller input. */
  handle(envelope: unknown): Promise<CleoRpcResponse>;
  /** Live (unexpired) idempotency entries; for diagnostics and tests. */
  idempotencyEntries(): number;
}

/** Result of {@link parseCleoRpcRequest}. */
export type ParseResult = { ok: true; request: CleoRpcRequest } | { ok: false; message: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LEN;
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
    if (g.expires_at !== undefined && typeof g.expires_at !== 'string') {
      return { ok: false, message: 'caller.mutation_grant.expires_at must be a string' };
    }
    grant = g as CleoRpcMutationGrant;
  }
  if (c.confirm_ticket_verified !== undefined && typeof c.confirm_ticket_verified !== 'boolean') {
    return { ok: false, message: 'caller.confirm_ticket_verified must be a boolean' };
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
        ...(c.confirm_ticket_verified !== undefined
          ? { confirm_ticket_verified: c.confirm_ticket_verified }
          : {}),
      },
    },
  };
}

/** Stable JSON (sorted keys) so the same args always fingerprint the same. */
function stableJson(value: unknown): string {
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

interface IdempotencyEntry {
  fingerprint: string;
  expiresAt: number;
  result: Promise<DispatchResponse>;
}

/**
 * Build a host-side `cleo-rpc` handler over a gateway handler.
 *
 * @param gateway - The transport-neutral gateway handler (same one stdio MCP uses).
 * @param opts - Clock, TTL, grant verifier and project pin.
 * @returns A {@link CleoRpcHandler}.
 */
export function createCleoRpcHandler(
  gateway: GatewayHandler,
  opts: CleoRpcHandlerOptions = {},
): CleoRpcHandler {
  const now = opts.now ?? Date.now;
  const ttl = opts.idempotencyTtlMs ?? CLEO_RPC_IDEMPOTENCY_TTL_MS;
  const exposedSource = opts.exposed ?? exposedOperations;
  const cache = new Map<string, IdempotencyEntry>();

  const purge = (): void => {
    const t = now();
    for (const [k, e] of cache) if (e.expiresAt <= t) cache.delete(k);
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

  const grantAccepted = async (req: CleoRpcRequest): Promise<boolean> => {
    if (req.caller.owner_certified) return true;
    const grant = req.caller.mutation_grant;
    if (!grant || !opts.verifyMutationGrant) return false;
    if (grant.expires_at !== undefined) {
      const exp = Date.parse(grant.expires_at);
      if (Number.isNaN(exp) || exp <= now()) return false;
    }
    try {
      return (await opts.verifyMutationGrant(grant, req)) === true;
    } catch {
      return false;
    }
  };

  const dispatch = (req: CleoRpcRequest, def: OperationDef): Promise<DispatchResponse> => {
    const dreq: DispatchRequest = {
      gateway: def.gateway,
      domain: def.domain,
      operation: def.operation,
      params: req.params,
      source: 'mcp',
      requestId: req.rpc_id,
    };
    return gateway.handle(dreq);
  };

  return {
    idempotencyEntries(): number {
      purge();
      return cache.size;
    },

    async handle(envelope: unknown): Promise<CleoRpcResponse> {
      purge();
      const parsed = parseCleoRpcRequest(envelope);
      if (!parsed.ok) {
        const id = isRecord(envelope) && isId(envelope.rpc_id) ? envelope.rpc_id : null;
        return refuse('invalid-envelope', id, parsed.message);
      }
      const req = parsed.request;

      // Default-deny: the exact stdio MCP filter.
      const def = exposedSource().find(
        (op) =>
          op.mcpExposed === true && op.domain === req.domain && op.operation === req.operation,
      );
      if (!def) {
        return refuse(
          'not-exposed',
          req.rpc_id,
          req.domain + '.' + req.operation + ' is not MCP-exposed',
        );
      }
      const tool = operationToToolName(def);
      if (def.gateway !== req.gateway) {
        return refuse('gateway-mismatch', req.rpc_id, tool + ' is a ' + def.gateway + ' op');
      }
      if (
        opts.expectedProjectId !== undefined &&
        req.caller.project_id !== opts.expectedProjectId
      ) {
        return refuse('project-mismatch', req.rpc_id, 'caller.project_id does not match this host');
      }

      const needScope = def.gateway === 'query' ? CLEO_SCOPE_READ : CLEO_SCOPE_WRITE;
      if (!req.caller.scopes.includes(needScope)) {
        return refuse('scope-missing', req.rpc_id, tool + ' needs scope ' + needScope);
      }

      if (def.gateway === 'mutate') {
        if (!(await grantAccepted(req))) {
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
        if (def.mcpApprovalRequired === true && req.caller.confirm_ticket_verified !== true) {
          return refuse(
            'confirm-ticket-required',
            req.rpc_id,
            tool + ' needs a verified confirm ticket',
          );
        }
      }

      const ok = (response: DispatchResponse, replayed: boolean): CleoRpcOk => ({
        version: CLEO_RPC_VERSION,
        status: 'ok',
        rpc_id: req.rpc_id,
        tool,
        replayed,
        response,
      });
      const fail = (err: unknown): CleoRpcError => ({
        version: CLEO_RPC_VERSION,
        status: 'error',
        reason: 'dispatch-failed',
        rpc_id: req.rpc_id,
        tool,
        message: err instanceof Error ? err.message : String(err),
      });

      if (def.gateway === 'mutate' && req.idempotency_key !== undefined) {
        const c = req.caller;
        const key = [c.org_id, c.project_id, c.agent_label, req.idempotency_key].join('\u0000');
        const fingerprint = createHash('sha256')
          .update(tool + '\u0000' + stableJson(req.params))
          .digest('hex');
        const hit = cache.get(key);
        if (hit) {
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
        }
        const result = dispatch(req, def);
        const entry: IdempotencyEntry = { fingerprint, expiresAt: now() + ttl, result };
        cache.set(key, entry);
        try {
          return ok(await result, false);
        } catch (err) {
          // A thrown dispatch has no outcome to replay; let a retry run it.
          if (cache.get(key) === entry) cache.delete(key);
          return fail(err);
        }
      }

      try {
        return ok(await dispatch(req, def), false);
      } catch (err) {
        return fail(err);
      }
    },
  };
}
