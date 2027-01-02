/**
 * Canonical spawn payload composer — the single public API for subagent
 * payload construction.
 *
 * Layering (ADR-069 D002): spawn lives in the Workflow layer. Workflow MAY
 * use Conduit (Messaging) to dispatch inter-agent DMs; Conduit MUST NOT
 * know about the harness or the orchestrator (ADR-069 D002). All physical
 * reads/writes to `tasks.db`, `brain.db`, `conduit.db`, and `signaldock.db`
 * MUST flow through the umbrella DataAccessor / `openCleoDb()` chokepoint
 * (Storage layer; T9050).
 *
 * @see ADR-069 (CLEO Coordination Layers)
 *
 * Wraps the T882 {@link buildSpawnPrompt} engine with the coherence
 * invariants required by the T889 epic:
 *
 *  - {@link resolveAgent} registry lookup (W2-4) → populates the tier-ranked
 *    `ResolvedAgent` envelope on every payload.
 *  - {@link resolveHarnessHint} dedup decision (W3-2) → skips the ~9KB
 *    tier-1 CLEO-INJECTION embed when the harness already loads it.
 *  - Auto-tier selection by role (T892 — simple mapping here; richer
 *    role/size/type heuristics land in W3-x).
 *  - {@link checkAtomicity} worker file-scope gate (W3-3) → detects
 *    worker spawns that lack explicit AC.files.
 *
 * Callers of the legacy {@link buildSpawnPrompt} continue to work unchanged.
 * New call sites should reach for {@link composeSpawnPayload} instead: it is
 * the only public entry point that emits the full `SpawnPayload` envelope
 * with traceability metadata, atomicity verdict, and dedup accounting.
 *
 * @module orchestration/spawn
 * @task T889 Orchestration Coherence v3
 * @task T890 Tier auto-select (placeholder here, full impl in W3-x)
 * @task T891 Canonical composer (W3-1)
 * @task T893 Harness-aware dedup (W3-2)
 */

import type { DatabaseSync } from 'node:sqlite';
import type {
  AgentSpawnCapability,
  AgentTier,
  ResolvedAgent,
  Task,
  TaskPipelineStageSource,
} from '@cleocode/contracts';
import type { ProjectWorkerPolicy } from '@cleocode/contracts/config/worker-policy.js';
import { ThinAgentViolationError } from '@cleocode/contracts/errors.js';
import type {
  SpawnProtocolResolution,
  SpawnWorkerSession,
} from '@cleocode/contracts/spawn-types.js';
import { resolveOrCwd } from '../paths.js';
import { localOnlyFor } from '../spawn/publish-instruction.js';
import { resolveAgent } from '../store/agent-resolver.js';
import { type AtomicityResult, checkAtomicity } from './atomicity.js';
import {
  CLASSIFY_CONFIDENCE_FLOOR,
  CLASSIFY_FALLBACK_AGENT_ID,
  type ClassifyResult,
  classifyTask,
} from './classify.js';
import { collectOrchestrateDashboard, formatDashboardPromptSummary } from './dashboard.js';
import { type HarnessHint, resolveHarnessHint } from './harness-hint.js';
import { resolveSpawnProtocol } from './index.js';
import { effectiveLeanLevel } from './lean-change.js';
import {
  buildSpawnPrompt,
  INLINE_TEXT_SIZE_LIMIT_BYTES,
  type SpawnProtocolPhase,
  type SpawnTier,
  type TaskDocAttachment,
} from './spawn-prompt.js';
import {
  enforceThinAgent,
  type ThinAgentEnforcementMode,
  type ThinAgentResult,
} from './thin-agent.js';
import { resolveProjectWorkerPolicy } from './worker-policy.js';

// ============================================================================
// Types
// ============================================================================

/**
 * Options accepted by {@link composeSpawnPayload}.
 *
 * Every field is optional. The composer applies the following defaults:
 *
 *  - `tier`    → derived from role: orchestrator=2, lead=1, worker=0
 *  - `role`    → derived from `ResolvedAgent.orchLevel` (0/1/2 → o/l/w)
 *  - `harnessHint` → {@link resolveHarnessHint} cascade result
 *  - `agentId` → `'cleo-subagent'` until the classify() router ships
 *  - `embedInjection` → inferred from `harnessHint` (claude-code → false)
 *  - `skipAtomicityCheck` → false (always gate workers)
 *
 * @task T889 / W3-1
 */
export interface ComposeSpawnPayloadOptions {
  /** Force a specific tier. Default: auto-select from role. */
  tier?: SpawnTier;
  /**
   * Force coordination role for guidance/tiering. Default: resolved from `ResolvedAgent.orchLevel`.
   * Shell privileges come separately from the dispatch-bound workerSession.role.
   * Mirrors the `AgentSpawnCapability` taxonomy so the atomicity guard can
   * consume the role directly without remapping.
   */
  role?: AgentSpawnCapability;
  /** Harness hint override. Default: {@link resolveHarnessHint}. */
  harnessHint?: HarnessHint;
  /**
   * CAAMP provider id of the orchestrator's harness, used to name its ask
   * tool in the subagent's HITL line. Default: derived from `harnessHint`.
   *
   * @task T12482
   */
  askProviderId?: string;
  /** Project root for path + profile resolution. Default: `process.cwd()`. */
  projectRoot?: string;
  /**
   * Explicit agent id. Default: `'cleo-subagent'` (classify router not yet
   * wired — T891 will swap this default for the classify() result).
   */
  agentId?: string;
  /**
   * Force CLEO-INJECTION embed even when the harness has it loaded.
   *
   * Default: embed IFF `harnessHint !== 'claude-code'`. Override to `true`
   * for audited/offline captures where the full prompt must be archived
   * verbatim regardless of the running harness.
   */
  embedInjection?: boolean;
  /**
   * Skip the atomicity gate. Reserved for orchestrator-invoked meta-spawns
   * (e.g. the `cleo orchestrate` engine itself spawning lead coordinators)
   * that are allowed to exceed the worker file budget.
   *
   * Default: `false`. When `true`, the composer returns
   * `atomicity.allowed = true` with no further checks.
   */
  skipAtomicityCheck?: boolean;
  /**
   * Compose only what the atomicity verdict needs (T14552): skip the
   * attention digest, document attachments and dashboard summary, so the
   * returned prompt is NOT for dispatch. The spawn pre-check uses it to refuse
   * before provisioning without paying for enrichment it throws away.
   */
  verdictOnly?: boolean;
  /**
   * Atomicity scope declaration for the child worker.
   *
   * When set to `'orchestrator-defer'`, the composer passes the waiver flag
   * into {@link checkAtomicity} so that a worker without declared files is
   * granted the spawn rather than rejected with `E_ATOMICITY_NO_SCOPE`. The
   * returned {@link SpawnPayload.atomicity} will carry
   * `atomicity_waiver: 'orchestrator-scope-tier1-call'` — callers MUST
   * persist this in the manifest entry.
   *
   * This field is intentionally distinct from {@link skipAtomicityCheck}:
   * `skipAtomicityCheck` is a silent hard bypass; `scope` is an auditable
   * structured waiver that travels through the normal `checkAtomicity` path.
   *
   * MUST NOT be used by tier-0 (direct user / CLI) callers.
   *
   * @task T9214
   */
  scope?: 'orchestrator-defer';
  /**
   * Protocol phase to dispatch. Default: {@link resolveSpawnProtocol} result for the
   * task. Callers that have already dispatched externally can pin the
   * phase here to avoid a redundant classification.
   */
  protocol?: SpawnProtocolPhase | string;
  /** Committed task-stage provenance; absent legacy evidence remains unknown. */
  pipelineStageSource?: TaskPipelineStageSource;
  /**
   * Allocated worker session id, retained for legacy callers.
   * Prefer {@link workerSession} to bind the worker's agent identity as well.
   */
  sessionId?: string | null;
  /** Allocated worker session and claim identity, distinct from its persona. */
  workerSession?: SpawnWorkerSession;
  /** Coordinator session for correlation only; never exported to the worker. */
  coordinatorSessionId?: string | null;
  /**
   * CANT peer identifier for the spawned agent (T1260 PSYCHE E3).
   *
   * Used as the `peerId` parameter when calling `buildRetrievalBundle` to
   * fetch peer-scoped memory. Defaults to `'global'` when not provided.
   *
   * Callers that know the target agent's CANT peer id should supply it here
   * for accurate peer memory scoping.
   *
   * @task T1260 PSYCHE E3
   */
  peerId?: string;
  /**
   * Resolved tool allowlist for the agent. When present, the composer runs
   * {@link enforceThinAgent} against it as a dispatch-time defense-in-depth
   * check. Workers carrying spawn-capable tools (`Agent`, `Task`) are
   * rejected (strict mode) or stripped (strip mode) per
   * {@link thinAgentEnforcement}.
   *
   * Leave `undefined` when the caller has not resolved a flat tool list yet
   * — the guard becomes a no-op and composition proceeds normally.
   *
   * @task T931 Thin-agent runtime enforcer
   */
  tools?: readonly string[];
  /**
   * Thin-agent enforcement mode. Defaults to `'strict'` — any worker payload
   * that still contains `Agent` or `Task` is rejected with
   * {@link ThinAgentViolationError}.
   *
   *  - `'strict'` (default) — throw on violation.
   *  - `'strip'`            — silently remove the offending tools, surface
   *                           the strip in `payload.meta.thinAgent`.
   *  - `'off'`              — escape hatch. Reserved for audited owner
   *                           overrides; emits `payload.meta.thinAgent.
   *                           bypassed = true`.
   *
   * Only consulted when {@link tools} is provided.
   *
   * @task T931 Thin-agent runtime enforcer
   */
  thinAgentEnforcement?: ThinAgentEnforcementMode;
  /**
   * Absolute path to the pre-provisioned worktree for this task.
   *
   * When provided, the spawn prompt includes a `## Worktree Setup (REQUIRED)`
   * section that names the path and enforces the context-isolation boundary.
   * Passed through verbatim to {@link buildSpawnPrompt}.
   *
   * @task T1140 — worktree-by-default spawn prompt
   */
  worktreePath?: string;
  /**
   * Git branch name for the worktree (e.g. `task/T1234`).
   *
   * Only meaningful when {@link worktreePath} is set.
   * Defaults to `task/<taskId>` inside {@link buildSpawnPrompt}.
   *
   * @task T1140
   */
  worktreeBranch?: string;
  /**
   * AgentMBX mailbox name of the agent that spawned this one (its lead).
   * When set, the `## Agent Coordination (AgentMBX)` section names it as the
   * address for reports; when absent, the section says to ask for it through
   * the task notes. Passed through verbatim to {@link buildSpawnPrompt}.
   *
   * @task T13943
   */
  leadMailbox?: string;
  /** The caller explicitly requested a verified return address, even for tier zero. */
  explicitLeadMailbox?: boolean;
  /** Mailbox the worker claims, named in its prompt (T14884). Passed through to {@link buildSpawnPrompt}. */
  workerMailbox?: string;
  /** Persistent role the agent was started as (T16374). Passed through to {@link buildSpawnPrompt}. */
  persistentRole?: string;
  /** CLEO records this worker (T16372). Passed through to {@link buildSpawnPrompt}. */
  workerRecorded?: boolean;
  /**
   * Glob patterns excluded from the worktree via spawn-clone-exclude filter
   * (T9226). Passed through verbatim to {@link buildSpawnPrompt}.
   *
   * @task T9226
   */
  spawnCloneExclude?: readonly string[];
  /**
   * T14775 AC3 - approved `--local-only` opt-out: the prompt tells the worker not to publish
   * and names the reason. Passed through verbatim to {@link buildSpawnPrompt}.
   *
   * @task T14775
   */
  localOnly?: { reason: string };
  /**
   * Per-step skill allowlist from a cantbook `agentic` node's `allowed_skills`
   * (T1947 · M4 cantbook done-gate).
   *
   * When present, the composer intersects the resolved agent's skill baseline
   * (Tier-0/1/2 — see {@link ResolvedAgent.skills}) with this list and surfaces
   * the result on {@link SpawnPayload.effectiveSkills}. The allowlist can only
   * RESTRICT the baseline, never expand it — a skill named here that the agent
   * does not already carry is NOT added. When `undefined` the baseline passes
   * through unchanged (additive).
   *
   * @task T1947
   */
  allowedSkills?: readonly string[];
  /**
   * Per-step tool allowlist from a cantbook `agentic` node's `allowed_tools`
   * (T1947 · M4 cantbook done-gate).
   *
   * When present, the composer intersects the spawn's tool baseline (the
   * {@link tools} list, AFTER the thin-agent guard has run) with this list and
   * surfaces the result on {@link SpawnPayload.effectiveTools}. Restrict-only,
   * never expand — identical semantics to {@link allowedSkills}.
   *
   * @task T1947
   */
  allowedTools?: readonly string[];
}

/**
 * Full payload returned by {@link composeSpawnPayload}.
 *
 * Contains both the ready-to-use prompt string AND the traceability
 * metadata the orchestrator needs for its manifest and telemetry. Callers
 * that only want the prompt should read `payload.prompt`; everything else
 * is diagnostic.
 */
export interface SpawnPayload {
  /** Task id the spawn is about (mirrors `task.id`). */
  taskId: string;
  /** Allocated worker identity preserved for the execution backend. */
  workerSession?: SpawnWorkerSession;
  /** Coordinator session for correlation only. */
  coordinatorSessionId?: string | null;
  /** Agent id the spawn is routed to. */
  agentId: string;
  /** Coordination role for guidance; shell privileges come from workerSession.role. */
  role: AgentSpawnCapability;
  /** Tier of the rendered prompt. */
  tier: SpawnTier;
  /** Harness hint that drove the dedup decision. */
  harnessHint: HarnessHint;
  /** Full resolved agent envelope (see {@link ResolvedAgent}). */
  resolvedAgent: ResolvedAgent;
  /** Atomicity verdict from the worker file-scope guard. */
  atomicity: AtomicityResult;
  /**
   * The fully-resolved spawn prompt. Copy-pastable into any LLM runtime
   * (Claude, GPT-4, Gemini) that accepts a system-prompt string.
   */
  prompt: string;
  /** Resolved project worker rules shared by every execution backend. */
  workerPolicy?: ProjectWorkerPolicy;
  /**
   * Memory retrieval bundle assembled by `buildRetrievalBundle` (T1260 PSYCHE E3).
   *
   * Present when `options.sessionId` was provided and `buildRetrievalBundle`
   * succeeded. May have empty arrays until T1147 W7 sweep (.132) promotes
   * legacy entries from `'unswept-pre-T1151'` to `'swept-clean'`.
   * Callers MUST NOT crash when this is `undefined` or when arrays are empty.
   *
   * Registered as the M4 injection primitive — reusable by hooks, CANT, CONDUIT,
   * and Sentient proposer via the canonical import path.
   *
   * @task T1260 PSYCHE E3
   */
  retrievalBundle?: import('@cleocode/contracts').RetrievalBundle;
  /**
   * The agent's EFFECTIVE skill set for this spawn (T1947 · M4).
   *
   * Equals {@link ResolvedAgent.skills} (the Tier-0/1/2 baseline) when the node
   * declared no `allowed_skills`; otherwise the INTERSECTION of that baseline
   * with {@link ComposeSpawnPayloadOptions.allowedSkills} (restrict-only). The
   * downstream skill executor loads exactly these skills — enforcement, not
   * prose. Always present so consumers never branch on `undefined`.
   *
   * @task T1947
   */
  effectiveSkills: readonly string[];
  /**
   * The spawn's EFFECTIVE tool set for this spawn (T1947 · M4), or `undefined`
   * when the caller supplied no tool baseline (`options.tools`).
   *
   * When a tool baseline was supplied, equals it (post thin-agent guard) when
   * the node declared no `allowed_tools`; otherwise the INTERSECTION of the
   * baseline with {@link ComposeSpawnPayloadOptions.allowedTools} (restrict-only).
   *
   * @task T1947
   */
  effectiveTools?: readonly string[];
  /** Traceability / accounting metadata. */
  meta: SpawnPayloadMeta;
}

/**
 * Persona classification metadata attached to {@link SpawnPayloadMeta}.
 *
 * Sourced from {@link classifyTask}. Callers can surface this in spawn
 * manifests and telemetry to audit the classify→route decision.
 *
 * @task T891 CANT persona wiring
 */
export interface SpawnPayloadPersonaMeta {
  /** Resolved agent id chosen by the classifier. */
  readonly agentId: string;
  /** Spawn role the classifier assigned. */
  readonly role: 'orchestrator' | 'lead' | 'worker';
  /** Confidence score in [0, 1]. */
  readonly confidence: number;
  /** Human-readable explanation of the routing decision. */
  readonly reason: string;
  /**
   * `true` when the classifier demoted the result to `cleo-subagent` because
   * no rule cleared the {@link CLASSIFY_CONFIDENCE_FLOOR}. Callers SHOULD
   * surface the accompanying `warning` in telemetry.
   */
  readonly usedFallback: boolean;
  /** Warning message emitted when `usedFallback === true`. */
  readonly warning?: string;
}

/**
 * Diagnostic metadata attached to every {@link SpawnPayload}.
 */
export interface SpawnPayloadMeta {
  /** Tier the resolved agent was sourced from (mirrors `resolvedAgent.tier`). */
  sourceTier: AgentTier;
  /** Characters saved by skipping the tier-1 CLEO-INJECTION embed. */
  dedupSavedChars: number;
  /** Character length of the final prompt. */
  promptChars: number;
  /** Protocol phase the prompt was rendered for. */
  protocol: string;
  /** Protocol authority and disagreements, separate from persona classification. */
  protocolResolution: SpawnProtocolResolution;
  /** ISO 8601 timestamp when the payload was generated. */
  generatedAt: string;
  /** Pinned composer contract version — bump on breaking changes. */
  composerVersion: '3.0.0';
  /**
   * Persona classification summary from {@link classifyTask}. Always present
   * — even when the caller passed an explicit `agentId` (in which case
   * `classify.agentId` matches the override and `classify.confidence = 1.0`).
   *
   * @task T891 CANT persona wiring
   */
  classify: SpawnPayloadPersonaMeta;
  /**
   * Thin-agent enforcement summary. Present only when the composer was given
   * a `tools` allowlist and therefore executed {@link enforceThinAgent}.
   *
   * @task T931 Thin-agent runtime enforcer
   */
  thinAgent?: SpawnPayloadThinAgentMeta;
  /**
   * Per-step skill/tool allowlist enforcement summary (T1947). Present only
   * when the node declared `allowed_skills` and/or `allowed_tools` (i.e. the
   * composer was given {@link ComposeSpawnPayloadOptions.allowedSkills} /
   * `allowedTools`).
   *
   * @task T1947
   */
  allowlist?: SpawnPayloadAllowlistMeta;
}

/**
 * Summary of the T931 thin-agent guard run for a given spawn payload. Attached
 * to {@link SpawnPayloadMeta.thinAgent} when the composer invoked
 * {@link enforceThinAgent}.
 *
 * @task T931 Thin-agent runtime enforcer
 */
export interface SpawnPayloadThinAgentMeta {
  /** Enforcement mode that ran. */
  readonly mode: ThinAgentEnforcementMode;
  /**
   * Tools removed from the effective allowlist. Populated in `'strip'` mode
   * when a worker had `Agent`/`Task` tools removed; empty otherwise.
   */
  readonly stripped: readonly string[];
  /**
   * `true` when the guard was skipped because `mode === 'off'`. Surfaces to
   * audit logs so escape-hatch usage is visible.
   */
  readonly bypassed: boolean;
}

/**
 * Summary of the T1947 per-step allowlist intersection for a given spawn.
 * Attached to {@link SpawnPayloadMeta.allowlist} when the node declared an
 * `allowed_skills` and/or `allowed_tools` list.
 *
 * @task T1947
 */
export interface SpawnPayloadAllowlistMeta {
  /**
   * Skill slugs dropped because they were in the baseline but absent from the
   * node's `allowed_skills`. Empty when no skill allowlist was declared.
   */
  readonly removedSkills: readonly string[];
  /**
   * Tool names dropped because they were in the baseline but absent from the
   * node's `allowed_tools`. Empty when no tool allowlist was declared (or no
   * tool baseline was supplied).
   */
  readonly removedTools: readonly string[];
  /**
   * `true` when a declared skill allowlist intersected the baseline down to the
   * empty set — surfaced so callers can warn. The spawn still proceeds with no
   * skills (matches the T1947 AC2 "empty set → warning + proceed" contract).
   */
  readonly skillsEmptiedByAllowlist: boolean;
  /**
   * `true` when a declared tool allowlist intersected the tool baseline down to
   * the empty set.
   */
  readonly toolsEmptiedByAllowlist: boolean;
}

// ============================================================================
// Internal helpers
// ============================================================================

/**
 * Restrict a `baseline` list to only the entries also present in `allowlist`
 * (set intersection, baseline order preserved, deduped). This is the core
 * T1947 enforcement primitive: the allowlist can only REMOVE entries from the
 * baseline, never add — an allowlist entry absent from the baseline is ignored.
 *
 * When `allowlist` is `undefined`, the baseline passes through unchanged (a
 * node that declares no allowlist is unaffected — additive).
 *
 * @param baseline  - The Tier-0/1/2 baseline list (skills or tools).
 * @param allowlist - The node's per-step allowlist, or `undefined` for no restriction.
 * @returns `{ effective, removed }` — the intersected list plus the baseline
 *          entries that were dropped (empty when no allowlist was applied).
 * @task T1947
 */
function applyAllowlist(
  baseline: readonly string[],
  allowlist: readonly string[] | undefined,
): { effective: readonly string[]; removed: readonly string[]; applied: boolean } {
  if (allowlist === undefined) {
    return { effective: baseline, removed: [], applied: false };
  }
  const allow = new Set(allowlist);
  const effective: string[] = [];
  const removed: string[] = [];
  const seen = new Set<string>();
  for (const entry of baseline) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    if (allow.has(entry)) {
      effective.push(entry);
    } else {
      removed.push(entry);
    }
  }
  return { effective, removed, applied: true };
}

/**
 * Map an `orchLevel` (0/1/2) to the canonical {@link AgentSpawnCapability}.
 *
 * Out-of-range values default to `worker` — the safest terminal role. The
 * v3 schema CHECK constraint already pins `orch_level` to [0, 2] so this
 * fallback only matters for fallback-tier envelopes or misconfigured rows
 * that slip past the constraint.
 */
function orchLevelToRole(orchLevel: number): AgentSpawnCapability {
  if (orchLevel === 0) return 'orchestrator';
  if (orchLevel === 1) return 'lead';
  return 'worker';
}

/**
 * Default-tier selection from role.
 *
 * - orchestrator → tier 2 (full context, skill excerpts, anti-patterns)
 * - lead         → tier 1 (standard + CLEO-INJECTION embed)
 * - worker       → tier 0 (minimal pointer, lowest token cost)
 *
 * Callers that want a different mapping (e.g. size-weighted tiers) should
 * pass `options.tier` explicitly. The full T892 heuristic ships in a later
 * wave of the epic.
 */
function defaultTierForRole(role: AgentSpawnCapability): SpawnTier {
  if (role === 'orchestrator') return 2;
  if (role === 'lead') return 1;
  return 0;
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Compose a fully-populated spawn payload for a given task.
 *
 * Resolution pipeline:
 *
 *  1. Resolve the agent via {@link resolveAgent} (4-tier precedence).
 *  2. Determine role (explicit option > derived from `orchLevel`).
 *  3. Resolve tier (explicit option > role-default).
 *  4. Resolve harness hint via {@link resolveHarnessHint} cascade.
 *  5. Run the {@link checkAtomicity} guard (unless explicitly skipped).
 *  6. Render the prompt via the T882 {@link buildSpawnPrompt} engine.
 *  7. Package everything in a {@link SpawnPayload} with traceability meta.
 *
 * Atomicity violations are surfaced in `payload.atomicity.allowed` rather
 * than thrown — callers choose how to react. Throwing the
 * {@link AtomicityViolationError} is still available by inspecting the
 * `atomicity.code` field and raising at the CLI boundary.
 *
 * @param db     - Open handle to the global `signaldock.db`. Caller owns
 *                 lifecycle; the composer does not close it.
 * @param task   - Task record being dispatched.
 * @param options - See {@link ComposeSpawnPayloadOptions}.
 * @returns A {@link SpawnPayload} with the prompt, atomicity verdict, and
 *          traceability metadata.
 *
 * @task T889 / T891 / W3-1
 */
export async function composeSpawnPayload(
  db: DatabaseSync,
  task: Task,
  options: ComposeSpawnPayloadOptions = {},
): Promise<SpawnPayload> {
  const projectRoot = resolveOrCwd(options.projectRoot);
  const sessionId = options.workerSession?.sessionId ?? options.sessionId ?? null;
  const workerPolicy = await resolveProjectWorkerPolicy(projectRoot);

  // 1. Agent id resolution.
  //
  //    Two paths:
  //    a) Explicit agentId — caller made an authoritative choice. classify()
  //       is still recorded in meta for traceability (confidence=1.0, role
  //       reflects the registry orchLevel once resolved, not a guess). Role
  //       falls back to orchLevel-derived value unless the caller also
  //       supplied an explicit `options.role`.
  //    b) No explicit agentId — run classifyTask() to pick the best persona.
  //       The result's agentId and role feed into subsequent steps; role is
  //       only overridden if the caller also provides an explicit `options.role`.
  let classifyMeta: ClassifyResult;
  let agentId: string;
  const callerProvidedAgentId = options.agentId !== undefined;

  if (callerProvidedAgentId) {
    agentId = options.agentId!;
    // Placeholder role — will be updated to reflect orchLevel below.
    // The meta.classify role uses 'worker' as a safe placeholder until the
    // registry row is read; the actual role decision happens in step 3.
    classifyMeta = {
      agentId,
      role: options.role ?? 'worker',
      confidence: 1.0,
      reason: 'Explicit agentId provided by caller — classify() bypassed.',
      usedFallback: agentId === CLASSIFY_FALLBACK_AGENT_ID,
    };
  } else {
    classifyMeta = classifyTask(task);
    agentId = classifyMeta.agentId;
    if (classifyMeta.confidence < CLASSIFY_CONFIDENCE_FLOOR) {
      // Fallback: route to generic cleo-subagent.
      agentId = CLASSIFY_FALLBACK_AGENT_ID;
    }
  }

  // 2. Resolve the agent envelope from the 4-tier registry.
  const resolvedAgent = resolveAgent(db, agentId, { projectRoot });

  // 3. Role resolution:
  //    - Explicit options.role always wins.
  //    - When classify() ran (no explicit agentId) and did NOT fall back,
  //      use the classifier's role suggestion.
  //    - Otherwise derive from orchLevel stored in the registry row.
  const role: AgentSpawnCapability =
    options.role ??
    (!callerProvidedAgentId && !classifyMeta.usedFallback
      ? (classifyMeta.role as AgentSpawnCapability)
      : orchLevelToRole(resolvedAgent.orchLevel));

  // Patch the placeholder classify meta role with the resolved registry role
  // so the meta record is accurate for callers that inspect it.
  if (callerProvidedAgentId) {
    classifyMeta = { ...classifyMeta, role };
  }

  // 4. Tier — explicit option wins, else role-default.
  const tier: SpawnTier = options.tier ?? defaultTierForRole(role);

  // 5. Harness hint — explicit option flows into the cascade.
  const hintResult = resolveHarnessHint({
    explicit: options.harnessHint,
    projectRoot,
  });
  const harnessHint = hintResult.hint;

  // 6. Atomicity gate — workers only (the check itself no-ops for other
  //    roles). Callers that want to skip entirely (orchestrator-spawned
  //    meta-work) pass `skipAtomicityCheck: true`.
  //    For auditable orchestrator-defer waivers, pass `scope:
  //    'orchestrator-defer'` instead — this flows through checkAtomicity
  //    so the structured waiver reason is preserved in the returned result.
  const atomicity: AtomicityResult = options.skipAtomicityCheck
    ? { allowed: true }
    : checkAtomicity({
        taskId: task.id,
        role,
        acceptance: task.acceptance?.map((item) =>
          typeof item === 'string' ? item : (item.description ?? ''),
        ),
        declaredFiles: task.files,
        parentId: task.parentId,
        taskType: task.type,
        scope: options.scope,
      });

  // 6b. Thin-agent runtime enforcer (T931). Defense-in-depth against a worker
  //     payload that still carries `Agent`/`Task` after the parse-time strip.
  //     Only runs when the caller supplied a tool allowlist — the resolver
  //     does not (yet) emit one, so legacy call sites remain unchanged.
  const thinAgentMode: ThinAgentEnforcementMode = options.thinAgentEnforcement ?? 'strict';
  let thinAgentMeta: SpawnPayloadThinAgentMeta | undefined;
  // Tool baseline after the thin-agent guard (post-strip in `'strip'` mode).
  // `undefined` when the caller supplied no tool list at all.
  let toolBaseline: readonly string[] | undefined;
  if (options.tools !== undefined) {
    const thinAgentResult: ThinAgentResult = enforceThinAgent(role, options.tools, thinAgentMode);
    if (!thinAgentResult.ok) {
      throw new ThinAgentViolationError(
        resolvedAgent.agentId,
        role,
        `composeSpawnPayload(tools=[${thinAgentResult.violatingTools.join(', ')}])`,
      );
    }
    thinAgentMeta = {
      mode: thinAgentMode,
      stripped: thinAgentResult.stripped,
      bypassed: thinAgentResult.bypassed,
    };
    toolBaseline = thinAgentResult.tools;
  }

  // 6b-bis. Per-step skill/tool allowlist enforcement (T1947 · M4).
  //
  //   The Tier-0/1/2 selection above (role → tier) determines the BASELINE skill
  //   set (`resolvedAgent.skills`) and — when the caller supplied one — the tool
  //   baseline (post thin-agent guard). A cantbook node's `allowed_skills` /
  //   `allowed_tools` then FURTHER RESTRICTS that baseline via set intersection:
  //   the allowlist can only REMOVE entries, never add one (AC2/AC3/AC4). When a
  //   node declares no allowlist the baseline passes through unchanged (additive).
  const skillResult = applyAllowlist(resolvedAgent.skills, options.allowedSkills);
  const effectiveSkills = skillResult.effective;
  const toolResult =
    toolBaseline !== undefined
      ? applyAllowlist(toolBaseline, options.allowedTools)
      : { effective: undefined, removed: [], applied: false };
  const effectiveTools = toolResult.effective;

  let allowlistMeta: SpawnPayloadAllowlistMeta | undefined;
  if (skillResult.applied || toolResult.applied) {
    allowlistMeta = {
      removedSkills: skillResult.removed,
      removedTools: toolResult.removed,
      skillsEmptiedByAllowlist: skillResult.applied && effectiveSkills.length === 0,
      toolsEmptiedByAllowlist: toolResult.applied && (effectiveTools?.length ?? 0) === 0,
    };
  }

  // 6c. PSYCHE-MEMORY wiring (T1260 E3 — M4 injection primitive).
  //     Build the retrieval bundle for tier-1/2 prompts when a sessionId is
  //     available. Best-effort: errors are silently swallowed so a broken brain.db
  //     never blocks spawn. The bundle may be empty until T1147 W7 (.132) sweeps.
  let retrievalBundle: import('@cleocode/contracts').RetrievalBundle | undefined;
  if (tier >= 1 && sessionId) {
    try {
      const { buildRetrievalBundle } = await import('../memory/brain-retrieval.js');
      retrievalBundle = await buildRetrievalBundle(
        {
          peerId: options.peerId ?? 'global',
          sessionId,
          passMask: { cold: true, warm: true, hot: true },
        },
        projectRoot,
      );
    } catch {
      // best-effort — brain.db may not be initialised; proceed without memory
    }
  }

  // 6c-bis. Tier-2 attention digest (T11374 · Epic T11288). Scope the digest to
  //         the TASK being spawned (not the orchestrator's current task) so the
  //         worker sees the epic/saga-scoped jots relevant to its assignment.
  //         Budget-bounded MVI lines; best-effort, never blocks spawn.
  let attentionDigestLines: readonly string[] | undefined;
  if (tier >= 1 && !options.verdictOnly) {
    try {
      const { buildAttentionDigest, renderAttentionDigestLines } = await import(
        '../memory/attention.js'
      );
      const digest = await buildAttentionDigest(projectRoot, { taskId: task.id });
      const rendered = renderAttentionDigestLines(digest);
      if (rendered.length > 0) attentionDigestLines = rendered;
    } catch {
      // best-effort — brain.db may not be initialised; proceed without attention
    }
  }

  // 6d. Auto-fetch task document attachments (T1614).
  //     Best-effort: errors are silently swallowed so a missing blob store never
  //     blocks spawn. Text-based attachments ≤ INLINE_TEXT_SIZE_LIMIT_BYTES are
  //     read and their content populated in `textContent`; all others are listed
  //     by name only so the agent knows they exist and can use `cleo docs fetch`.
  let docAttachments: readonly TaskDocAttachment[] | undefined;
  try {
    const { blobList, blobRead } = await import('../store/blob-ops.js');
    const blobEntries = options.verdictOnly
      ? []
      : await blobList(task.id, projectRoot).catch(() => []);

    if (blobEntries.length > 0) {
      // MIME types safe to inline as UTF-8 text — must match INLINEABLE_MIME_TYPES in spawn-prompt.ts.
      const inlineableMimes = new Set([
        'text/plain',
        'text/markdown',
        'text/x-markdown',
        'application/json',
        'text/yaml',
        'text/csv',
      ]);

      const resolved: TaskDocAttachment[] = [];

      for (const entry of blobEntries) {
        const mimeBase = entry.mimeType?.split(';')[0]?.trim();
        const isText = mimeBase !== undefined && inlineableMimes.has(mimeBase);
        const fitsInline = entry.sizeBytes <= INLINE_TEXT_SIZE_LIMIT_BYTES;

        let textContent: string | undefined;
        if (isText && fitsInline) {
          try {
            const bytes = await blobRead(task.id, entry.name, projectRoot);
            if (bytes !== null) {
              textContent = new TextDecoder().decode(bytes);
            }
          } catch {
            // best-effort — leave textContent undefined
          }
        }

        resolved.push({
          name: entry.name,
          sha256: entry.sha256,
          sizeBytes: entry.sizeBytes,
          mimeType: entry.mimeType,
          textContent,
        });
      }

      docAttachments = resolved;
    }
  } catch {
    // best-effort — blob store may not be initialized; proceed without docs
  }

  // T14190: the project may tighten or widen the inlined-document budget.
  let docBudgetChars: number | undefined;
  try {
    const { getRawConfigValue } = await import('../config.js');
    const raw = await getRawConfigValue('orchestration.spawnDocBudgetChars', projectRoot);
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) docBudgetChars = raw;
  } catch {
    // best-effort — an unreadable config keeps the default budget
  }

  // 6e. Multi-agent observability summary (T10464).
  //     Best-effort and compact: one line only, tier-1/2 only. Failures must
  //     not block spawn, and tier-0 worker prompts stay lean.
  let dashboardSummary: string | undefined;
  if (tier >= 1 && !options.verdictOnly) {
    try {
      // T14552: never the per-worktree disposal proof: it cost minutes on a
      // project with 180+ worktrees and timed spawns out.
      dashboardSummary = formatDashboardPromptSummary(
        await collectOrchestrateDashboard(projectRoot, { proveWorktrees: false }),
      );
    } catch {
      // best-effort — dashboard aggregation reads audit/worktree state and may
      // be unavailable in freshly-initialised test projects.
    }
  }

  // Explicit report routing also works without leadWorker.v1 (T15005).
  let leadWorkerV1 = false;
  if (tier === 0 && options.leadMailbox && !options.explicitLeadMailbox) {
    // Same read as `isLeadWorkerV1Enabled` (orchestrate/isolation-policy.ts),
    // without pulling the worktree package into the composer.
    try {
      const { getConfigValue } = await import('../config/registry.js');
      leadWorkerV1 = (await getConfigValue('orchestrate.leadWorker.v1', { projectRoot })) === true;
    } catch {
      // best-effort — an unreadable config leaves tier 0 unchanged
    }
  }

  // 7. Build the prompt via the T882 engine. The engine is now the internal
  //    assembler; callers that previously imported buildSpawnPrompt directly
  //    continue to work unchanged.
  const protocolResolution = resolveSpawnProtocol(
    task,
    options.protocol,
    options.pipelineStageSource,
  );
  const protocol = protocolResolution.protocol;
  const shouldEmbedInjection = options.embedInjection ?? harnessHint !== 'claude-code';
  const { level: leanLevel } = await effectiveLeanLevel({
    projectRoot,
    sessionId,
  });
  // The verdict-only pre-check asks git nothing (T14552); its prompt is not for dispatch.
  const localOnly = options.verdictOnly
    ? options.localOnly
    : localOnlyFor(options.localOnly, options.worktreePath ?? projectRoot);
  const promptResult = buildSpawnPrompt({
    task,
    protocol,
    tier,
    // T14363: the resolved role reaches the prompt, so a tier-1 lead gets
    // role-selected ct-lead + ct-orchestrator sections instead of a worker prompt.
    role,
    projectRoot,
    sessionId,
    workerSession: options.workerSession,
    coordinatorSessionId: options.coordinatorSessionId,
    protocolResolution,
    leanLevel,
    workerPolicy,
    harnessHint,
    ...(options.askProviderId !== undefined ? { askProviderId: options.askProviderId } : {}),
    skipCleoInjectionEmbed: !shouldEmbedInjection,
    worktreePath: options.worktreePath,
    worktreeBranch: options.worktreeBranch,
    ...(options.leadMailbox ? { leadMailbox: options.leadMailbox } : {}),
    explicitLeadMailbox: options.explicitLeadMailbox,
    ...(options.workerMailbox ? { workerMailbox: options.workerMailbox } : {}),
    ...(options.persistentRole ? { persistentRole: options.persistentRole } : {}),
    ...(options.workerRecorded ? { workerRecorded: true } : {}),
    ...(leadWorkerV1 ? { leadWorkerV1 } : {}),
    dashboardSummary,
    retrievalBundle,
    ...(attentionDigestLines !== undefined ? { attentionDigestLines } : {}),
    docAttachments,
    ...(docBudgetChars !== undefined ? { docBudgetChars } : {}),
    spawnCloneExclude: options.spawnCloneExclude,
    ...(localOnly ? { localOnly } : {}),
  });

  // 8. Assemble the traceability envelope. `dedupSavedChars` only counts
  //    when the embed was actually skipped — an explicit `embedInjection:
  //    true` keeps the embed and therefore saves zero chars regardless of
  //    harness.
  const effectiveDedup = !shouldEmbedInjection ? hintResult.dedupSavedChars : 0;

  const meta: SpawnPayloadMeta = {
    sourceTier: resolvedAgent.tier,
    dedupSavedChars: effectiveDedup,
    promptChars: promptResult.prompt.length,
    protocol: promptResult.protocol,
    protocolResolution,
    generatedAt: new Date().toISOString(),
    composerVersion: '3.0.0',
    classify: {
      agentId: classifyMeta.agentId,
      role: classifyMeta.role as 'orchestrator' | 'lead' | 'worker',
      confidence: classifyMeta.confidence,
      reason: classifyMeta.reason,
      usedFallback: classifyMeta.usedFallback,
      ...(classifyMeta.warning !== undefined ? { warning: classifyMeta.warning } : {}),
    },
  };
  if (thinAgentMeta !== undefined) {
    meta.thinAgent = thinAgentMeta;
  }
  if (allowlistMeta !== undefined) {
    meta.allowlist = allowlistMeta;
  }

  return {
    taskId: task.id,
    ...(options.workerSession ? { workerSession: options.workerSession } : {}),
    ...(options.coordinatorSessionId ? { coordinatorSessionId: options.coordinatorSessionId } : {}),
    agentId: resolvedAgent.agentId,
    role,
    tier,
    harnessHint,
    resolvedAgent,
    atomicity,
    prompt: promptResult.prompt,
    ...(workerPolicy ? { workerPolicy } : {}),
    ...(retrievalBundle !== undefined ? { retrievalBundle } : {}),
    effectiveSkills,
    ...(effectiveTools !== undefined ? { effectiveTools } : {}),
    meta,
  };
}
