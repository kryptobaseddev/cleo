/**
 * Dispatch operation-def contracts.
 *
 * Canonical home for the {@link OperationDef} and {@link Resolution}
 * interfaces that describe a single dispatchable CQRS operation and the
 * result of resolving one from the operation registry.
 *
 * Promoted to `@cleocode/contracts` in Phase 0b of the SG-ARCH-SOLID Saga
 * (T9831 · E-CONTRACTS-FOUNDATION T9832 · T9954). Originally defined in
 * `packages/cleo/src/dispatch/registry.ts` (lines 14-41 / 43-53). The
 * `packages/cleo` definition is now a re-export shim — every consumer of
 * `OperationDef` / `Resolution` continues to compile unchanged.
 *
 * This promotion unblocks E-CLI-BOUNDARY (T9833) — the registry data
 * relocation can now move {@link OPERATIONS} into `@cleocode/contracts`
 * (or split it without changing the type's canonical home) without
 * crossing a circular dependency.
 *
 * NOT promoted (intentional — different concern):
 *   - `OPERATIONS: OperationDef[]` — the registry data itself remains in
 *     `packages/cleo/src/dispatch/registry.ts` and is the subject of the
 *     follow-up E-CLI-BOUNDARY epic.
 *   - The helper functions (`resolve`, `validateRequiredParams`,
 *     `getByDomain`, `getByGateway`, `getByTier`, `getActiveDomains`,
 *     `getCounts`, `deriveGatewayMatrix`, `getGatewayDomains`) — they
 *     operate on the data and remain colocated with it.
 *
 * @since SG-ARCH-SOLID Saga T9831 · E-CONTRACTS-FOUNDATION T9832 · T9954 (Phase 0b)
 */

import type { OperationInputContract } from '../operations/input-contract.js';
import type { OperationOutputContract } from '../operations/output-contract.js';
import type { ParamDef } from '../operations/params.js';
import type { CanonicalDomain, Gateway, Tier } from './identity.js';

// Re-export the upstream identity types so consumers can pull every
// dispatch-related shape from a single subpath without having to know
// which leaf file each type lives in.
export type { CanonicalDomain, Gateway, ParamDef, Tier };

// ── OperationDef ─────────────────────────────────────────────────────

/**
 * Definition of a single dispatchable operation.
 *
 * Each entry in the operation registry (currently in
 * `packages/cleo/src/dispatch/registry.ts`'s `OPERATIONS` array)
 * conforms to this interface. The dispatcher uses these definitions to
 * (1) route a {@link CanonicalDomain} + operation-name + {@link Gateway}
 * triple to its handler, (2) validate that all required parameters are
 * present, and (3) emit dispatch-validation telemetry.
 *
 * Originally defined in `packages/cleo/src/dispatch/registry.ts:14-41`.
 *
 * @since SG-ARCH-SOLID Saga T9831 · E-CONTRACTS-FOUNDATION T9832 · T9954 (Phase 0b)
 */
export interface OperationDef {
  /** The CQRS gateway ('query' or 'mutate'). */
  gateway: Gateway;
  /** The canonical domain this operation belongs to. */
  domain: CanonicalDomain;
  /** The specific operation name (e.g. 'show', 'skill.list'). */
  operation: string;
  /** Brief description of what the operation does. */
  description: string;
  /** Agent progressive-disclosure tier (0=basic, 1=memory/check, 2=full). */
  tier: Tier;
  /** Whether the operation is safe to retry. */
  idempotent: boolean;
  /**
   * The handler itself honours an `idempotencyKey` param (T14871), persisting
   * it with the write, so the dispatch idempotency middleware passes the key
   * through instead of refusing it with `E_IDEMPOTENCY_UNSUPPORTED`. Only
   * meaningful when {@link OperationDef.idempotent} is false.
   */
  handlesIdempotencyKey?: boolean;
  /** Whether this operation requires an active session. */
  sessionRequired: boolean;
  /** List of parameter keys that MUST be present in the request. */
  requiredParams: string[];
  /**
   * Fully-described parameter list. Replaces `requiredParams` when populated.
   * Empty array = "no declared params" (not "no params accepted").
   * Optional during T4897 migration — defaults to [] when absent.
   * @see T4897 for progressive migration
   */
  params?: ParamDef[];
  /**
   * Whether this operation is surfaced as an MCP tool by the
   * `@cleocode/runtime/gateway/mcp` transport adapter.
   *
   * **Default-deny**: absent / `false` means the operation is NOT exposed over
   * MCP. The MCP adapter generates its `tools/list` from the subset of
   * {@link OperationDef} entries that explicitly set `mcpExposed: true`, so the
   * external tool surface is opt-in rather than the full CQRS registry. This
   * preserves the historically-curated MCP surface (the standalone
   * `@cleocode/mcp-adapter` exposed exactly 3 sentient tools) while letting new
   * tools be promoted one registry edit at a time.
   *
   * @see {@link https://modelcontextprotocol.io | Model Context Protocol}
   * @task T11448
   */
  mcpExposed?: boolean;

  /**
   * Whether an MCP caller must present an arg-bound confirm ticket before this
   * operation runs (approval-gated "A" tools, e.g. `tasks.delete`).
   *
   * Only meaningful with {@link OperationDef.mcpExposed}. Stdio MCP neither
   * lists nor executes these ops. The remote `cleo-rpc` handler refuses the call
   * unless the caller carries a signed confirm ticket bound to the op, the
   * args hash, caller, org, project and expiry (consumed once), on top of
   * `cleo:write` and an owner-certified caller or mutation grant.
   * Absent / `false` means no confirm ticket is needed.
   *
   * @see Unified MCP Hub architecture v1.3, section 5.1 and rule R5
   */
  mcpApprovalRequired?: boolean;

  /**
   * Whether this operation is a **streaming** operation served over the gateway
   * HTTP/SSE transport as `GET /v1/<domain>/<operation>` (T11921).
   *
   * **Default-deny**: absent / `false` means the operation is unary only — it is
   * dispatched via the POST path and returns a single LAFS envelope. When
   * `streaming: true`, the `/v1` HTTP listener routes a `GET` to the same
   * `(domain, operation)` pair through {@link createSseStream}, emitting a
   * sequence of `GatewayStreamEvent` frames (`data` … terminated by `done` or
   * `error`) over a `text/event-stream` body. This is the realtime transport the
   * Studio Kanban (T11929) and Pi-TUI (T11936) consume.
   *
   * A streaming op is still a normal registry entry (it has a `gateway`, a
   * `domain`, an `operation`, a `tier`), so it co-exists with the unary POST
   * routes and is discoverable by every existing registry helper — only the wire
   * framing (a long-lived SSE body vs a single JSON response) differs.
   *
   * @task T11921 — gateway SSE streaming on `/v1`
   */
  streaming?: boolean;

  /**
   * Schema-first INPUT contract for this operation (DHQ-033 / T11692).
   *
   * Declares the accepted request payload shape as a JSON Schema draft-07
   * document with worked examples. When present, the dispatch/CLI layer
   * validates the incoming payload against `inputSchema.schema` and rejects
   * unknown keys LOUDLY (the schemas set `additionalProperties: false`), so a
   * typo'd or unsupported field — e.g. passing `relates` to `tasks.add-batch`,
   * which only accepts `depends` — fails fast with a typed {@link ValidationError}
   * instead of being silently dropped.
   *
   * **Optional / incremental**: absent means "no declared input contract yet".
   * The canonical SSoT registry of contracts is keyed by `<domain>.<operation>`
   * (INPUT_CONTRACTS in core); this inline field lets a definition carry its
   * own contract and is resolved by the SDK `describeOperation` when set.
   *
   * @see OperationInputContract
   * @task T11692 — DHQ-033 input shape SSoT
   */
  inputSchema?: OperationInputContract<unknown>;

  /**
   * Schema-first OUTPUT contract for this operation (DHQ-057 / T11692).
   *
   * Declares the shape of the LAFS envelope's `data` payload as a JSON Schema
   * draft-07 document, PLUS the curated list of valid `--field` JSON pointers.
   * This is the SSoT that lets an agent predict the result shape instead of
   * hand-sniffing it per verb — e.g. it encodes that `tasks.show` returns the
   * task under `task`, so the correct pointer is `/data/task/title` and NOT
   * `/data/title` (the latter is the exact `E_FIELD_NOT_FOUND` failure this
   * field exists to prevent).
   *
   * **Optional / incremental**: absent means "no declared output contract yet".
   * The canonical SSoT registry is keyed by `<domain>.<operation>`
   * (OUTPUT_CONTRACTS in contracts); this inline field lets a definition carry
   * its own contract and is resolved by the SDK `describeOperation` when set.
   *
   * @see OperationOutputContract
   * @task T11692 — DHQ-057 output shape SSoT
   */
  outputSchema?: OperationOutputContract;
}

// ── Resolution ───────────────────────────────────────────────────────

/**
 * Resolution output for a dispatch request.
 *
 * Returned by the `resolve(gateway, domain, operation)` helper in the
 * operation registry. Bundles the resolved {@link OperationDef} with the
 * already-typed `domain` + `operation` strings so downstream consumers
 * don't have to re-narrow them.
 *
 * Originally defined in `packages/cleo/src/dispatch/registry.ts:43-53`.
 *
 * @since SG-ARCH-SOLID Saga T9831 · E-CONTRACTS-FOUNDATION T9832 · T9954 (Phase 0b)
 */
export interface Resolution {
  /** The canonical domain. */
  domain: CanonicalDomain;
  /** The operation name. */
  operation: string;
  /** The definition of the matched operation. */
  def: OperationDef;
}
