/**
 * Canonical spawn prompt builder — T882.
 *
 * Produces fully-resolved, self-contained spawn prompts for subagents spawned
 * via `cleo orchestrate spawn <taskId>`. The resulting prompt is 100%
 * copy-pastable into any LLM runtime (Claude, GPT-4, Gemini, open-source) and
 * embeds everything the subagent needs to execute without re-resolving
 * protocol content.
 *
 * ## Tier system
 *
 * | Tier | Content |
 * |------|---------|
 * | 0    | Minimal: task metadata + return-format contract + evidence-gate commands |
 * | 1    | Standard (DEFAULT): tier 0 + CLEO-INJECTION.md embed + stage-specific guidance + quality-gate commands + absolute paths + session linkage |
 * | 2    | Full: tier 1 + CLEO-REFERENCE.md embed + ct-cleo + ct-orchestrator skill excerpts + SUBAGENT-PROTOCOL-BLOCK + anti-pattern reference |
 *
 * ## Protocol phases (RCASD-IVTR+C)
 *
 * Ten phases get stage-specific guidance blocks (research, consensus,
 * architecture_decision, specification, decomposition, implementation,
 * validation, testing, release, contribution). Every phase produces the
 * same outer prompt structure — only the `Stage-Specific Guidance` section
 * varies.
 *
 * ## Consolidation
 *
 * Replaces the inlined `buildSpawnPrompt` helper that previously lived in
 * `packages/core/src/orchestration/index.ts`. `prepareSpawn` delegates here.
 * `prepareSpawnContext` in `packages/core/src/skills/dispatch.ts` is a
 * skill-auto-dispatch helper (different role — selects WHICH skill to use)
 * and is not a spawn prompt builder; callers can compose it with
 * {@link buildSpawnPrompt} but should not confuse the two.
 *
 * @task T882
 * @task T883
 * @task T884
 * @task T885
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getProviderAskTool } from '@cleocode/caamp';
import type { AgentSpawnCapability, LeanLevel, Task } from '@cleocode/contracts';
import type { ProjectWorkerPolicy } from '@cleocode/contracts/config/worker-policy.js';
import type {
  SpawnProtocolResolution,
  SpawnWorkerSession,
} from '@cleocode/contracts/spawn-types.js';
import { subjectSlug } from '../docs/doc-name-rule.js';
import { normalizeSlug } from '../docs/slug-normalize.js';
import { provisionIsolatedShell } from '../sdk/isolation.js';
import { resolveSkillLocation, resolveSkillPath } from '../skills/skill-paths.js';
import { bundledSkillFallbackEnabled, resolveBundledSkillDir } from '../skills/skill-root.js';
import { publishInstructionLines } from '../spawn/publish-instruction.js';
import { AGENT_SCRATCH_RULE, buildLeanChangeBlock } from './lean-change.js';
import {
  buildBudgetedPsycheMemoryBlock,
  relevanceContextFromTask,
} from './psyche-memory-budget.js';
import { buildProjectWorkerPolicyBlock } from './worker-policy.js';

/**
 * Locate `packages/core/templates/CLEO-INJECTION.md` at runtime.
 *
 * Handles three layouts:
 * 1. **TS source** — module at `packages/core/src/orchestration/spawn-prompt.ts`
 *    (dev via vitest/ts-node) → walk up to `packages/core/`.
 * 2. **Compiled dist** — module at `packages/core/dist/orchestration/spawn-prompt.js`
 *    (published npm package) → walk up to `packages/core/`.
 * 3. **Bundled** — when `@cleocode/cleo` bundles this module into
 *    `packages/cleo/dist/cli/index.js`, `import.meta.url` points at the
 *    bundle, NOT at the original source. In that case fall back to a
 *    `node_modules/@cleocode/core/templates/CLEO-INJECTION.md` lookup
 *    starting from the bundle directory. In the monorepo dev setup
 *    `packages/cleo/node_modules/@cleocode/core` is a pnpm symlink to
 *    `packages/core/`, so this resolves correctly too.
 *
 * Returns the absolute path to CLEO-INJECTION.md, or `null` if no layout
 * contains the file. The cached string in {@link loadCleoInjection} degrades
 * gracefully on `null`.
 *
 * @param fileName - Template file name; `CLEO-REFERENCE.md` locates the
 *   on-demand reference that ships beside the core (T12580).
 */
function locateCleoInjectionTemplate(fileName = 'CLEO-INJECTION.md'): string | null {
  const thisFile = fileURLToPath(import.meta.url);
  const candidates: string[] = [];

  // Layout 1 + 2: walk up from this file until we find a `templates/` sibling
  // of our own package (or hit filesystem root).
  let dir = dirname(thisFile);
  for (let i = 0; i < 8; i++) {
    const direct = join(dir, 'templates', fileName);
    if (existsSync(direct)) return direct;
    candidates.push(direct);
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }

  // Layout 3: bundled — try node_modules/@cleocode/core/templates/ from a
  // few ancestor directories of the bundle.
  let baseDir = dirname(thisFile);
  for (let i = 0; i < 8; i++) {
    const nm = join(baseDir, 'node_modules', '@cleocode', 'core', 'templates', fileName);
    if (existsSync(nm)) return nm;
    const parent = resolve(baseDir, '..');
    if (parent === baseDir) break;
    baseDir = parent;
  }

  return null;
}

// ============================================================================
// Spawn-clone exclude filter (T9226)
// ============================================================================

/**
 * Glob patterns always excluded from the worktree spawn-clone.
 *
 * These patterns are applied via sparse-checkout negation after worktree
 * creation. The intent is to keep each spawned worktree lean by excluding
 * heavyweight or task-irrelevant artefacts that would otherwise grow
 * linearly with the number of tasks in the project.
 *
 * `.gitnexus/` contains large vector/graph indices that agents never need
 * inside a worktree (queries route through the primary project root).
 *
 * Per T9337 / Council 20260515T211404Z, the per-task `scripts/verify-*.mjs`
 * exclusion was removed alongside the verifier substrate itself. Workers
 * attest completion via ADR-051 evidence atoms, not per-task scripts.
 *
 * @task T9226
 * @task T9337
 */
export const SPAWN_CLONE_EXCLUDE_PATTERNS: readonly string[] = ['.gitnexus'] as const;

// ============================================================================
// Types
// ============================================================================

/**
 * Metadata for a single task document attachment to be embedded in the spawn prompt.
 *
 * Passed via {@link BuildSpawnPromptInput.docAttachments} by the
 * {@link composeSpawnPayload} caller after auto-fetching via `blobList`.
 * Text-based attachments (`text/plain`, `text/markdown`) have their `textContent`
 * inlined so the agent can read them without additional CLI calls. All others
 * are listed by name so the agent knows they exist and can use
 * `cleo docs fetch` if needed.
 *
 * @task T1614 — spawn auto-attaches docs to subagent task
 */
export interface TaskDocAttachment {
  /** User-visible attachment name (e.g. `"design.md"`). */
  readonly name: string;
  /** Lowercase hex SHA-256 digest (64 chars). Content-address. */
  readonly sha256: string;
  /** Byte size of the stored blob. */
  readonly sizeBytes: number;
  /** IANA MIME type, when known. */
  readonly mimeType?: string;
  /**
   * Inline text content for text-based attachments (text/plain, text/markdown).
   *
   * Populated by {@link composeSpawnPayload} for small text blobs (≤ {@link INLINE_TEXT_SIZE_LIMIT_BYTES}).
   * Larger blobs or non-text MIME types leave this field `undefined` — the
   * agent must call `cleo docs fetch` to retrieve them.
   */
  readonly textContent?: string;
}

/**
 * Inline size limit for text attachments (bytes).
 *
 * Blobs at or below this size that carry a text MIME type are inlined directly
 * into the `## Task Documents` section. Larger blobs are listed with a
 * `cleo docs fetch` pointer so the agent can retrieve them on-demand.
 *
 * Exported so {@link composeSpawnPayload} can apply the same threshold when
 * deciding whether to populate {@link TaskDocAttachment.textContent}.
 *
 * @task T1614
 */
export const INLINE_TEXT_SIZE_LIMIT_BYTES = 32 * 1024; // 32 KB

/**
 * Default budget, in characters, for the prose of a task's attached documents
 * inlined into a spawn prompt (T14190). Linked history (review findings,
 * earlier refusals, outcomes) grew one prompt past 100k characters; past this
 * budget each further document is named by its exact ref (name and SHA-256)
 * with the command that fetches it. `orchestration.spawnDocBudgetChars` in the
 * project config overrides it.
 *
 * @task T14190
 */
export const DEFAULT_SPAWN_DOC_BUDGET_CHARS = 16_000;

/** Protocol tiers per ADR-051 / T882 spawn contract. */
export type SpawnTier = 0 | 1 | 2;

/** Default tier when none specified. */
export const DEFAULT_SPAWN_TIER: SpawnTier = 1;

/**
 * Canonical set of RCASD-IVTR+C protocol phases.
 *
 * The orchestrator's `autoDispatch` may emit any of these strings; the
 * `architecture_decision`, `validation`, and `testing` phases are available
 * here even if `autoDispatch` falls back to `implementation` / `consensus`.
 */
export type SpawnProtocolPhase =
  | 'research'
  | 'consensus'
  | 'architecture_decision'
  | 'specification'
  | 'decomposition'
  | 'implementation'
  | 'validation'
  | 'testing'
  | 'release'
  | 'contribution';

/** All known protocol phases (for iteration in tests). */
export const ALL_SPAWN_PROTOCOL_PHASES: readonly SpawnProtocolPhase[] = [
  'research',
  'consensus',
  'architecture_decision',
  'specification',
  'decomposition',
  'implementation',
  'validation',
  'testing',
  'release',
  'contribution',
] as const;

/**
 * Input to {@link buildSpawnPrompt}.
 *
 * Absolute paths (test-runs dir, output dir) are resolved by the
 * caller against the orchestrator's project root so the subagent never has
 * to guess. Manifest storage is SQLite (`pipeline_manifest`) — not a file
 * path (ADR-027 §6.2, T1096). The allocated worker identity is threaded from
 * requireSpawnSession so the subagent preserves its existing claim and session.
 */
export interface BuildSpawnPromptInput {
  /** Full task record as loaded from the store. */
  task: Task;
  /** Dispatched protocol phase (auto-selected or overridden). */
  protocol: SpawnProtocolPhase | string;
  /** Protocol authority and disagreements from the canonical resolver. */
  protocolResolution?: SpawnProtocolResolution;
  /** Allocated worker identity; takes precedence over legacy sessionId/agentId. */
  workerSession?: SpawnWorkerSession;
  /** Coordinator session for reference only, never a worker command binding. */
  coordinatorSessionId?: string | null;
  /** Tier 0/1/2 — defaults to {@link DEFAULT_SPAWN_TIER}. */
  tier?: SpawnTier;
  /** Absolute project root. */
  projectRoot: string;
  /**
   * Per-agent session id for the spawned task, if known.
   *
   * T11343: this is the spawned agent's OWN session (allocated by
   * {@link allocateSpawnSession}), not the orchestrator's. Injected into the
   * `## Worktree Setup` export block as `CLEO_SESSION_ID` so the agent's
   * `cleo` calls resolve its own session via env-first resolution. Also
   * rendered in the `## Session Linkage` block.
   */
  sessionId?: string | null;
  /**
   * ct-lean level for the `## Lean Change` block (T13663); `off` omits it.
   * Callers resolve it with `effectiveLeanLevel`. Defaults to `full`.
   */
  leanLevel?: LeanLevel;
  /** Resolved project worker policy, applied identically at every tier and harness. */
  workerPolicy?: ProjectWorkerPolicy;
  /**
   * Per-agent identity handle for the spawned task (T11343).
   *
   * Injected into the `## Worktree Setup` export block as `CLEO_AGENT_ID` so
   * audit rows / memory observations are attributed to the spawned agent.
   * Defaults to a deterministic handle derived from the task id when absent.
   */
  agentId?: string | null;
  /** Current date (ISO yyyy-mm-dd). Defaults to today. */
  date?: string;
  /**
   * Harness context the prompt is being rendered for.
   *
   * Purely informational inside this builder — the active
   * {@link BuildSpawnPromptInput.skipCleoInjectionEmbed} flag is what
   * actually gates the embed. The harness hint is recorded so callers can
   * surface it in telemetry / manifest envelopes.
   *
   * @task T889 / T893 / W3-2
   */
  harnessHint?: 'claude-code' | 'generic' | 'bare';
  /**
   * CAAMP provider id (or alias) of the harness that owns the conversation
   * with the human — the orchestrator's harness, not the subagent's. Selects
   * the ask tool named in the HITL line of the Return Format Contract via
   * `getProviderAskTool`. Defaults to `'claude-code'` when
   * {@link BuildSpawnPromptInput.harnessHint} is `'claude-code'`; otherwise
   * the line says the orchestrator parks the task with `cleo ask` (T14302).
   *
   * @task T12482
   */
  askProviderId?: string;
  /**
   * When `true`, the tier-1 / tier-2 CLEO-INJECTION.md embed is replaced
   * with a one-line pointer back to the canonical template path. Keeps the
   * prompt self-contained for bare/generic harnesses while letting
   * Claude-Code harnesses (which auto-load the injection via `AGENTS.md`)
   * skip the ~9KB duplicate.
   *
   * @task T889 / T893 / W3-2
   */
  skipCleoInjectionEmbed?: boolean;
  /**
   * Absolute path to the pre-provisioned worktree for this task.
   *
   * When provided, a `## Worktree Setup (REQUIRED)` section is emitted in
   * the prompt body that names the worktree path, the branch, and the
   * context-isolation constraint. When absent (e.g. `--no-worktree` was
   * passed at spawn time), the section is omitted entirely.
   *
   * The path is also injected as `{{ worktreePath }}` into the token map so
   * stage-guidance templates can reference it without hard-coding.
   *
   * @task T1140 — worktree-by-default spawn prompt
   */
  worktreePath?: string;
  /**
   * Git branch name for the worktree (e.g. `task/T1234`).
   *
   * Only used when {@link worktreePath} is set. Defaults to `task/<taskId>`.
   *
   * @task T1140
   */
  worktreeBranch?: string;
  /**
   * AgentMBX mailbox name of the agent that spawned this one (its lead).
   * When set, the `## Agent Coordination (AgentMBX)` section names it as the
   * address for reports; when absent, the section says to ask for it through
   * the task notes.
   *
   * @task T13943
   */
  leadMailbox?: string;
  /** The caller explicitly requested a verified return address, even for tier zero. */
  explicitLeadMailbox?: boolean;
  /**
   * AgentMBX mailbox this agent claims (`<project alias>-t123`), set when spawn named
   * one (T16360). Every tier names it, so the agent holds the mailbox its lead writes to.
   */
  workerMailbox?: string;
  /** Persistent role the agent was started as, named in its claim (T16374). */
  persistentRole?: string;
  /** CLEO records this worker and passes its stored result to the lead, so the prompt asks for no report by mail (T16372). */
  workerRecorded?: boolean;
  /**
   * Whether `orchestrate.leadWorker.v1` is on. With it on and a
   * {@link leadMailbox} known, a tier-0 prompt (which has no Agent
   * Coordination section) carries one line naming the lead mailbox and how to
   * report. Explicit routing also includes the address when this flag is off.
   *
   * @task T14429
   */
  leadWorkerV1?: boolean;
  /**
   * Compact orchestration dashboard summary.
   *
   * When provided and `tier >= 1`, a small one-line context block is injected
   * so leads/orchestrators can see queue pressure, merge throughput, bypass
   * pressure, and active worktree count without bloating worker prompts.
   *
   * @task T10464
   */
  dashboardSummary?: string;
  /**
   * Memory retrieval bundle from `buildRetrievalBundle`.
   *
   * When provided and `tier >= 1`, a `## PSYCHE-MEMORY` section is injected
   * into the spawn prompt (before the File Paths block), carrying
   * the user profile, peer memory, and session narrative slices.
   *
   * This is the M4 injection primitive and M1 parity requirement (T1260 PSYCHE E3).
   * Best-effort: callers should not crash if the bundle is empty.
   *
   * @task T1260 PSYCHE E3
   */
  retrievalBundle?: import('@cleocode/contracts').RetrievalBundle;
  /**
   * Tier-2 attention digest lines for the PSYCHE-MEMORY block (T11374).
   *
   * Pre-rendered, budget-bounded markdown lines from
   * `renderAttentionDigestLines(buildAttentionDigest(...))` for the spawned
   * task's scope. Injected into the `## PSYCHE-MEMORY` block alongside the
   * retrieval bundle when `tier >= 1`. Empty/absent ⇒ nothing is injected (the
   * empty-attention contract).
   *
   * @task T11374
   * @epic T11288
   */
  attentionDigestLines?: readonly string[];
  /**
   * Task document attachments to embed in the spawn prompt.
   *
   * Auto-fetched by {@link composeSpawnPayload} via `blobList` for the task ID.
   * When non-empty, a `## Task Documents` section is injected between File Paths
   * and Stage-Specific Guidance. Text-based attachments (≤ 32 KB) have their
   * content inlined so the agent does not need to call `cleo docs fetch` for them.
   * Binary or large attachments are listed by name only.
   *
   * When empty or absent, the section is omitted entirely — no bloat for tasks
   * with no attachments.
   *
   * @task T1614 — spawn auto-attaches docs to subagent task
   */
  docAttachments?: readonly TaskDocAttachment[];
  /**
   * Character budget for inlined attachment prose (T14190); defaults to
   * {@link DEFAULT_SPAWN_DOC_BUDGET_CHARS}. Documents past it are named by
   * exact ref instead of inlined.
   */
  docBudgetChars?: number;
  /**
   * Agent role for tier-specific skill selection.
   *
   * Used by {@link buildTierSkillExcerpts} to determine which skill excerpts to
   * embed. At tier 1 `'lead'` selects named ct-lead + ct-orchestrator sections;
   * at tier 2 `'orchestrator'` loads ct-cleo + ct-orchestrator (unchanged). For other
   * combinations no skill excerpts are emitted.
   *
   * Optional — defaults to `'worker'` (no skill excerpts) when absent.
   *
   * @task T9213 — auto-load ct-lead at tier-1 lead spawns
   */
  role?: 'orchestrator' | 'lead' | 'worker';
  /**
   * Glob patterns excluded from the worktree via spawn-clone-exclude filter
   * (T9226). When set, a `## Worktree Scope (spawn-clone-exclude)` section
   * is injected so the agent understands why certain files are absent from
   * its working tree. The canonical default list is
   * {@link SPAWN_CLONE_EXCLUDE_PATTERNS}.
   *
   * Omit when no exclusions were applied (e.g. `--no-worktree` was passed).
   *
   * @task T9226
   */
  spawnCloneExclude?: readonly string[];
  /** T14775 AC3 — approved `--local-only` opt-out: the worker is told not to publish. */
  localOnly?: { reason: string };
  /**
   * ORC-006 worker budget constraints injected into the spawn prompt.
   *
   * When present, a `## Worker Budget Constraints` section is emitted so the
   * agent knows its tool-call budget and allowed-files ACL before it starts.
   * The harness enforces `max_tool_calls` mechanically; the prompt injection
   * ensures the agent halts gracefully rather than crashing on budget
   * exhaustion.
   *
   * `allowedFiles` is derived from the task's `files` field by the caller
   * (orchestrate engine) and represents the scoped ACL for this worker.
   *
   * @task T1656 — max-tool-call budget enforcement
   * @task T1657 — worker scope boundary enforcement (allowed-files ACL)
   */
  workerConstraints?: {
    /** Maximum tool calls before `E_TOOL_BUDGET_EXCEEDED` is emitted. */
    max_tool_calls?: number;
    /** Allowed-files ACL derived from task.files. */
    allowedFiles?: readonly string[];
  };
}

/**
 * Output of {@link buildSpawnPrompt}.
 *
 * `prompt` is the fully-resolved text. `unresolvedTokens` is non-empty only
 * if a `{{TOKEN}}` or `@missing.md` reference could not be resolved — callers
 * should surface this as a validation error so no unresolved prompt ships.
 */
export interface BuildSpawnPromptResult {
  prompt: string;
  tier: SpawnTier;
  protocol: string;
  unresolvedTokens: string[];
  /** Token kv map used to resolve the prompt (for diagnostics/tests). */
  tokens: Record<string, string>;
}

// ============================================================================
// Template content loaders (with memoization)
// ============================================================================

interface TemplateCache {
  cleoInjection: string | null;
  /** @task T12580 — on-demand protocol reference embedded at tier 2 */
  cleoReference: string | null;
  ctCleoExcerpt: string | null;
  ctOrchestratorExcerpt: string | null;
  /** @task T9213 — ct-lead skill excerpt for tier-1 lead spawns */
  ctLeadExcerpt: string | null;
  subagentProtocolBlock: string | null;
}

const CACHE: TemplateCache = {
  cleoInjection: null,
  cleoReference: null,
  ctCleoExcerpt: null,
  ctOrchestratorExcerpt: null,
  ctLeadExcerpt: null,
  subagentProtocolBlock: null,
};

/**
 * Reset the template content cache.
 *
 * Intended for tests — every production call uses the memoized content so
 * that tier 2 prompt assembly does not re-read the filesystem per call.
 */
export function resetSpawnPromptCache(): void {
  CACHE.cleoInjection = null;
  CACHE.cleoReference = null;
  CACHE.ctCleoExcerpt = null;
  CACHE.ctOrchestratorExcerpt = null;
  CACHE.ctLeadExcerpt = null;
  CACHE.subagentProtocolBlock = null;
}

/**
 * Load CLEO-INJECTION.md template content from the @cleocode/core package.
 *
 * Primary location is `packages/core/templates/CLEO-INJECTION.md` (source of
 * truth for the monorepo). If not found the function returns `null` — callers
 * should degrade gracefully rather than throwing, so that a stale worktree
 * does not break spawn prompt generation.
 */
function loadCleoInjection(): string | null {
  if (CACHE.cleoInjection !== null) return CACHE.cleoInjection;
  try {
    const templatePath = locateCleoInjectionTemplate();
    if (templatePath) {
      CACHE.cleoInjection = readFileSync(templatePath, 'utf-8');
      return CACHE.cleoInjection;
    }
  } catch {
    // fall-through
  }
  return null;
}

/**
 * Load the on-demand protocol reference (`CLEO-REFERENCE.md`) that ships
 * beside CLEO-INJECTION.md. Returns `null` when absent so tier-2 assembly
 * degrades to the core embed plus its `cleo briefing inject` pointers.
 *
 * @task T12580
 */
function loadCleoReference(): string | null {
  if (CACHE.cleoReference !== null) return CACHE.cleoReference;
  try {
    const templatePath = locateCleoInjectionTemplate('CLEO-REFERENCE.md');
    if (templatePath) {
      CACHE.cleoReference = readFileSync(templatePath, 'utf-8');
      return CACHE.cleoReference;
    }
  } catch {
    // fall-through
  }
  return null;
}

/** Keep named sections in request order, nested under their skill's H3. */
function selectSkillSections(content: string, headings: string[]) {
  const found = new Map<string, string[]>();
  let section: string[] | undefined;
  let level = 0;
  let fence = '';
  for (let line of content.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
    } else if (!fence) {
      const depth = /^(#{1,6})\s/.exec(line)?.[1].length;
      if (depth && (!section || depth <= level)) {
        const heading = line.trimEnd();
        section = undefined;
        if (headings.includes(heading) && !found.has(heading)) {
          level = depth;
          section = [heading.replace(/^#+/, '####')];
          found.set(heading, section);
        }
        continue;
      }
      // A no-hands lead cannot resolve paths relative to the skill directory.
      line = line.replace(/(?:^> .*|(?:^| )See )`references\/[^`]+\.md`.*$/, '');
    }
    section?.push(line);
  }
  return {
    sections: headings
      .map((heading) => found.get(heading)?.join('\n').trim() ?? '')
      .filter(Boolean),
    missing: headings.filter((heading) => !found.has(heading)),
  };
}

function readSkillFile(dir: string | null): string | null {
  if (!dir) return null;
  try {
    return readFileSync(join(dir, 'SKILL.md'), 'utf-8');
  } catch {
    return null;
  }
}

/**
 * Load an excerpt from a skill's SKILL.md file.
 *
 * Numeric limits retain the tier-2 prefix behavior. For leads, prefer one
 * complete copy per skill and disclose any gaps when fallback is unavailable.
 */
function loadSkillExcerpt(
  skillName: string,
  maxCharsOrSections: number | string[],
  projectRoot: string,
): string[] | null {
  const location = resolveSkillLocation(skillName, projectRoot);
  const content = readSkillFile(location?.path ?? null);
  let bundled = location?.origin === 'bundled';
  if (Array.isArray(maxCharsOrSections)) {
    let selected = selectSkillSections(content ?? '', maxCharsOrSections);
    if (location && !bundled && selected.missing.length && bundledSkillFallbackEnabled()) {
      const fallback = readSkillFile(resolveBundledSkillDir(skillName));
      if (fallback) {
        const candidate = selectSkillSections(fallback, maxCharsOrSections);
        if (candidate.missing.length < selected.missing.length) {
          selected = candidate;
          bundled = true;
        }
      }
    }
    const { sections, missing } = selected;
    if (missing.length) sections.unshift(`> Missing ${skillName} sections: ${missing.join(', ')}.`);
    if (bundled) sections.unshift(`> ${skillName} from \`@cleocode/skills\`.`);
    return sections;
  }
  if (!location || content === null) return null;
  const notice = bundled
    ? `> [${skillName} is not installed in this environment — excerpt read from the \`@cleocode/skills\` package]\n\n`
    : '';
  if (content.length <= maxCharsOrSections) return [`${notice}${content}`];
  const sliced = content.slice(0, maxCharsOrSections);
  const lastNewline = sliced.lastIndexOf('\n');
  const prefix = lastNewline > 0 ? sliced.slice(0, lastNewline) : sliced;
  return [`${notice}${prefix}\n\n> [excerpt — full skill at ${join(location.path, 'SKILL.md')}]`];
}

/**
 * Load SUBAGENT-PROTOCOL-BLOCK.md from the ct-orchestrator skill.
 *
 * Used by tier 2 prompts so subagents see the exact return-format contract
 * alongside the spawn prompt. If the skill is missing the function returns
 * `null` and the caller falls back to the inlined `returnFormatBlock`.
 */
function loadSubagentProtocolBlock(projectRoot: string): string | null {
  if (CACHE.subagentProtocolBlock !== null) return CACHE.subagentProtocolBlock;
  const skillDir = resolveSkillPath('ct-orchestrator', projectRoot);
  if (!skillDir) return null;
  const blockPath = join(skillDir, 'references', 'SUBAGENT-PROTOCOL-BLOCK.md');
  if (!existsSync(blockPath)) return null;
  try {
    CACHE.subagentProtocolBlock = readFileSync(blockPath, 'utf-8');
    return CACHE.subagentProtocolBlock;
  } catch {
    return null;
  }
}

// ============================================================================
// Section builders
// ============================================================================

/**
 * Build the `## Worktree Setup (REQUIRED)` section for worker-tier prompts.
 *
 * Emitted when the orchestrate engine has pre-provisioned a git worktree for
 * the task (worktree-by-default per T1140 / ADR-055). The section:
 *
 * - Names the branch and task, and states the context-isolation constraint so
 *   the agent knows it is authorized only within the worktree boundary.
 * - Provides the `FIRST ACTION` directive and warns that each Bash tool call
 *   starts a fresh shell — cwd does NOT persist between calls (T1758).
 * - Embeds the preamble from {@link provisionIsolatedShell} as the ONE cd
 *   guard and the only shell rendering of the worktree path (T12520). The
 *   preamble single-quotes every path, so the commands survive a path with
 *   spaces such as macOS `~/Library/Application Support/...`. Earlier versions
 *   also emitted an unquoted `WORKTREE=<path>` snippet and a bare
 *   `cd <path>` FIRST ACTION (both broke on every macOS worktree) plus a
 *   stale `/mnt/projects/cleocode` example; all three are gone.
 *
 * When there is no worktree (`--no-worktree`, or provisioning skipped) this
 * function is not called and the section is absent.
 *
 * The `projectHash` is derived from the worktree path (second-to-last path
 * component per the canonical XDG layout: `.../worktrees/<hash>/<taskId>`).
 * If the path does not follow that convention the hash falls back to `unknown`.
 *
 * @param worktreePath   - Absolute path to the provisioned worktree.
 * @param worktreeBranch - Branch name (e.g. `task/T1234`).
 * @param taskId         - Task ID for context-isolation text.
 *
 * @task T1140 — worktree-by-default spawn prompt
 * @task T1758 — harden tier-1 spawn prompt: cwd-reset warning + cd guard
 * @task T12520 — quoted paths, one cd guard, no stale literal
 */
function buildWorktreeSetupBlock(
  worktreePath: string,
  worktreeBranch: string,
  taskId: string,
  identity: { sessionId?: string | null; agentId?: string | null } = {},
  localOnly?: { reason: string },
): string {
  // Derive projectHash from the canonical path layout:
  //   ~/.local/share/cleo/worktrees/<projectHash>/<taskId>
  // Falls back gracefully when the path does not match this layout.
  const pathParts = worktreePath.replace(/\/$/, '').split('/');
  const projectHash =
    pathParts.length >= 2 ? (pathParts[pathParts.length - 2] ?? 'unknown') : 'unknown';

  // Use the utility as the single source of truth for the preamble snippet.
  // The returned preamble includes: cd || exit 1, pwd prefix-guard, export block.
  //
  // T11343 — thread the spawned agent's OWN session + identity so the export
  // block in the prompt sets `CLEO_SESSION_ID` / `CLEO_AGENT_ID`. The agent's
  // subsequent `cleo` calls then resolve ITS session via env-first resolution,
  // never the orchestrator's most-recent active row.
  //
  // T14869 — with an allocated session the spawn binds this worktree to it,
  // so `cd` into the worktree is what binds the agent's session and agent:
  // the per-call line no longer exports CLEO_SESSION_ID / CLEO_AGENT_ID.
  const worktreeBound = Boolean(identity.sessionId);
  const isolation = provisionIsolatedShell({
    worktreePath,
    branch: worktreeBranch,
    role: 'worker',
    projectHash,
    ...(identity.sessionId && !worktreeBound ? { sessionId: identity.sessionId } : {}),
    ...(identity.agentId && !worktreeBound ? { agentId: identity.agentId } : {}),
  });

  // T12520 — the preamble is the ONE cd guard and the only place a path is
  // rendered as shell text; `provisionIsolatedShell` single-quotes every path,
  // so the block stays valid under `~/Library/Application Support/...`. The
  // prose below deliberately names no path (it would need its own quoting and
  // would be a second, drifting copy of the guard).
  return [
    '## Worktree Setup (REQUIRED)',
    '',
    `Authorized only within this worktree (branch \`${worktreeBranch}\`, task \`${taskId}\`). Never read or write the main checkout or any path outside the worktree in Edit/Write.`,
    '',
    worktreeBound
      ? '**FIRST ACTION**: run the block below. Each Bash call starts a new shell and cwd does not persist between Bash calls, so begin EVERY Bash call with its Step 1 line (`cd ... && export CLEO_AGENT_ROLE=... || exit 1`). CLEO resolves your own session and agent from this worktree, so being inside it is the binding: no CLEO_SESSION_ID or CLEO_AGENT_ID on each call. The line also sets the role the git shim enforces.'
      : "**FIRST ACTION**: run the block below. Each Bash call starts a new shell and neither cwd nor env persists between Bash calls, so begin EVERY Bash call with its Step 1 line (`cd ... && export CLEO_SESSION_ID=... CLEO_AGENT_ID=... CLEO_AGENT_ROLE=... || exit 1`). It re-enters the worktree AND re-binds your own session and the role the git shim enforces; without it `cleo` resolves to the orchestrator's session and refuses your own task with E_TASK_CLAIMED.",
    '',
    '```bash',
    isolation.preamble.trimEnd(),
    '```',
    '',
    ...[publishInstructionLines(localOnly).join(' '), ''],
    `**CRITICAL — WORKTREE ISOLATION**: commit only to \`${worktreeBranch}\`; the orchestrator integrates with \`git merge --no-ff\` (ADR-062). Forbidden: \`git checkout\`, \`git switch\`, \`git branch -b/-D\`, \`git reset --hard\`, \`git worktree add/remove\`, \`git rebase\`, \`git stash pop\`, \`git push --force\`. The orchestrator makes any other worktree, with \`cleo worktree create <taskId>\`.`,
  ].join('\n');
}

/**
 * Build the `## Worktree Scope (spawn-clone-exclude)` section.
 *
 * Injected when the orchestrate engine applied the T9226 spawn-clone-exclude
 * filter: the spawned agent's worktree had the listed glob patterns hidden via
 * `git sparse-checkout`. This section tells the agent WHY certain files are
 * absent from its working tree so it does not waste time searching for them.
 *
 * @param excludePatterns - Effective glob patterns that were excluded.
 * @returns Markdown section ready to inject. Returns empty string when the
 *          `excludePatterns` array is empty (no exclusions applied).
 *
 * @task T9226
 */
function buildSpawnCloneExcludeBlock(excludePatterns: readonly string[]): string {
  if (excludePatterns.length === 0) return '';

  const patternList = excludePatterns.map((p) => `- \`${p}\``).join('\n');

  return [
    '## Worktree Scope (spawn-clone-exclude · T9226)',
    '',
    'The following glob patterns were **excluded** from this worktree via sparse-checkout to reduce token cost:',
    '',
    patternList,
    '',
    'To access any excluded file, check it out explicitly:',
    '```bash',
    'git sparse-checkout add <path>',
    '```',
  ].join('\n');
}

/**
 * Build the `## Worker Budget Constraints` section (ORC-006 / T1656 / T1657).
 *
 * Injected when the orchestrate engine sets worker constraints on the spawn.
 * Tells the agent its explicit tool-call budget and allowed-files ACL so it
 * can self-enforce before the harness hard-stops it.
 *
 * - `max_tool_calls`: agent MUST abort and emit a partial manifest when
 *   it approaches this limit, rather than consuming the full budget silently.
 * - `allowedFiles`: agent MUST NOT write outside this list. Violations are
 *   logged to `.cleo/audit/acl-violations.jsonl` by the git shim when
 *   `CLEO_ACL_STRICT=1` is set.
 *
 * Returns empty string when both fields are absent (no constraints to show).
 *
 * @param constraints - Budget constraint values from the orchestrate engine.
 * @param taskId      - Task ID for context in warning messages.
 *
 * @task T1656 — max-tool-call budget enforcement in spawn prompt
 * @task T1657 — worker scope boundary enforcement: allowed-files ACL
 */
function buildWorkerConstraintsBlock(
  constraints: { max_tool_calls?: number; allowedFiles?: readonly string[] },
  taskId: string,
): string {
  const { max_tool_calls, allowedFiles } = constraints;
  const hasConstraints = max_tool_calls !== undefined || (allowedFiles && allowedFiles.length > 0);
  if (!hasConstraints) return '';

  const lines: string[] = [
    '## Worker Budget Constraints (ORC-006 · T1656 · T1657)',
    '',
    '> These limits are set by the orchestrator and enforced by the harness.',
    '> Violating them causes hard abort — graceful partial completion is better.',
    '',
  ];

  if (max_tool_calls !== undefined) {
    const warnAt = Math.floor(max_tool_calls * 0.9);
    lines.push(`### Tool-Call Budget`);
    lines.push('');
    lines.push(`- **Limit**: \`${max_tool_calls}\` tool calls`);
    lines.push(`- **Warning threshold**: \`${warnAt}\` (90% — self-checkpoint here)`);
    lines.push('');
    lines.push('**When you reach the warning threshold**:');
    lines.push('1. Immediately commit work in progress with a `WIP:` prefix.');
    lines.push('2. Append a partial manifest entry (`--status partial`).');
    lines.push('3. Return the Return Format Contract block with status `partial`.');
    lines.push('');
    lines.push('Do NOT silently consume the remaining budget. The harness emits');
    lines.push(
      `\`E_TOOL_BUDGET_EXCEEDED\` at \`${max_tool_calls}\` calls, which aborts the process.`,
    );
    lines.push('');
  }

  if (allowedFiles && allowedFiles.length > 0) {
    lines.push('### Allowed-Files ACL');
    lines.push('');
    lines.push('You are authorized to read/write ONLY these paths (relative to worktree root):');
    lines.push('');
    for (const f of allowedFiles) {
      lines.push(`- \`${f}\``);
    }
    lines.push('');
    lines.push(
      `When \`CLEO_ACL_STRICT=1\` is set, the git shim blocks writes outside this list and logs violations to \`.cleo/audit/acl-violations.jsonl\`. ` +
        `Request orchestrator approval via \`cleo orchestrate approve\` before touching any file outside the ACL.`,
    );
    lines.push('');
    lines.push(
      `To check compliance before committing: \`git diff --name-only HEAD | grep -vxFf <(cat <<'EOF'\n` +
        allowedFiles.join('\n') +
        `\nEOF\n)\``,
    );
    lines.push('');
  }

  lines.push(`**Task**: \`${taskId}\` — constraints are task-scoped, not session-scoped.`);

  return lines.join('\n');
}

/**
 * Build the `## Task Documents` section listing attachments for the spawned task.
 *
 * Text-based attachments with `textContent` populated are inlined directly so
 * the agent can read them without additional CLI calls. Binary or large
 * attachments are listed with their name, size, and a `cleo docs fetch` pointer.
 *
 * Inlined prose is capped at `budgetChars` (T14190): a text attachment that
 * would push the inlined total past it is named by its exact ref (name and
 * SHA-256) with its fetch command instead, and the section closes with a list
 * of every document left out and how to read it.
 *
 * @param taskId      - Task identifier (for CLI command examples).
 * @param attachments - Resolved attachment records from `blobList`.
 * @param budgetChars - Most characters of attachment prose to inline.
 * @returns Markdown section string. Returns empty string when `attachments` is
 *          empty — callers omit the section entirely in that case.
 *
 * @task T1614 — spawn auto-attaches docs to subagent task
 * @task T14190
 */
function buildDocsBlock(
  taskId: string,
  attachments: readonly TaskDocAttachment[],
  budgetChars: number = DEFAULT_SPAWN_DOC_BUDGET_CHARS,
): string {
  if (attachments.length === 0) return '';
  let inlined = 0;
  const withheld: TaskDocAttachment[] = [];

  const lines: string[] = [
    '## Task Documents',
    '',
    `${attachments.length} attachment${attachments.length === 1 ? '' : 's'} are attached to \`${taskId}\`.`,
    'Text attachments are inlined below. For binary or large attachments, use:',
    '',
    '```bash',
    `cleo docs list --task ${taskId}`,
    'cleo docs fetch <attachmentRef>',
    '```',
    '',
  ];

  for (const att of attachments) {
    const sizeKb = (att.sizeBytes / 1024).toFixed(1);
    const mimeLabel = att.mimeType ? ` (${att.mimeType})` : '';

    const fits = att.textContent !== undefined && inlined + att.textContent.length <= budgetChars;
    if (att.textContent !== undefined && !fits) withheld.push(att);
    if (att.textContent !== undefined && fits) {
      inlined += att.textContent.length;
      // Inline the text content between fenced blocks.
      const fence = att.name.endsWith('.json') ? '```json' : '```';
      lines.push(`### ${att.name}${mimeLabel} — ${sizeKb} KB`);
      lines.push('');
      lines.push(fence);
      lines.push(att.textContent);
      lines.push('```');
      lines.push('');
    } else {
      // Binary or oversized — list-only row with fetch pointer.
      lines.push(`### ${att.name}${mimeLabel} — ${sizeKb} KB`);
      lines.push('');
      lines.push(`SHA-256: \`${att.sha256}\``);
      lines.push('');
      if (att.textContent !== undefined) {
        lines.push(
          `Not inlined: the spawn prompt's ${budgetChars}-character budget for document prose is spent.`,
        );
        lines.push('');
      }
      lines.push('```bash');
      lines.push(`cleo docs fetch ${att.sha256.slice(0, 8)}`);
      lines.push('```');
      lines.push('');
    }
  }

  if (withheld.length > 0) {
    lines.push(
      `${withheld.length} document${withheld.length === 1 ? ' was' : 's were'} left out to keep this ` +
        `prompt within ${budgetChars} characters of document prose; read ${withheld.length === 1 ? 'it' : 'each'} ` +
        'by its exact ref when the task needs it:',
    );
    lines.push('');
    for (const att of withheld) {
      lines.push(
        `- ${att.name} — sha256 \`${att.sha256}\` — \`cleo docs fetch ${att.sha256.slice(0, 8)}\``,
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}

/** Build the header block — identity banner + tier + protocol. Kept short so
 * the Task section lands in the first 500 chars of the prompt (W3-4 hoist).
 */
function buildHeader(task: Task, protocol: string, tier: SpawnTier): string {
  return [
    `# CLEO Subagent Spawn — ${task.id}`,
    '',
    `> **Task**: ${task.id} · **Protocol**: ${protocol} · **Tier**: ${tier} · **Generated**: ${new Date().toISOString()}`,
    '',
    'Self-contained spawn prompt. Return ONLY the one-line message from **Return Format Contract**.',
    '',
  ].join('\n');
}

/** Build the task identity block — id, title, description, epic, size, priority, labels, acceptance, deps. */
function buildTaskIdentity(task: Task): string {
  const lines: string[] = [
    '## Task Identity',
    '',
    `- **ID**: \`${task.id}\``,
    `- **Title**: ${task.title}`,
  ];
  if (task.description) lines.push(`- **Description**: ${task.description}`);
  lines.push(`- **Type**: ${task.type ?? 'task'}`);
  lines.push(`- **Size**: ${task.size ?? 'medium'}`);
  lines.push(`- **Priority**: ${task.priority ?? 'medium'}`);
  lines.push(`- **Status**: ${task.status}`);
  if (task.parentId) lines.push(`- **Parent Epic**: \`${task.parentId}\``);
  if (task.pipelineStage) lines.push(`- **Pipeline Stage**: ${task.pipelineStage}`);
  if (task.labels?.length) lines.push(`- **Labels**: ${task.labels.join(', ')}`);
  if (task.depends?.length) lines.push(`- **Depends On**: ${task.depends.join(', ')}`);
  lines.push('');

  if (task.acceptance?.length) {
    lines.push('### Acceptance Criteria');
    lines.push('');
    for (const item of task.acceptance) {
      if (typeof item === 'string') {
        lines.push(`- ${item}`);
      } else {
        // Structured AcceptanceGate — render req id (if any) + kind + description
        const kind = item.kind;
        const reqId = item.req ? `\`${item.req}\` · ` : '';
        const desc = item.description ?? '';
        lines.push(`- [${reqId}${kind}] ${desc}`);
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Build stage-specific guidance.
 *
 * Each protocol phase maps to a concrete set of actions, output locations,
 * and success criteria. The contents are inlined so the subagent does not
 * need to re-read SKILL.md at runtime.
 */
function buildStageGuidance(protocol: string, outputDir: string): string {
  const guidance: Record<string, string> = {
    research: [
      '## Stage-Specific Guidance — Research',
      '',
      '**Objective**: Gather information and evidence. Do NOT implement. Do NOT make architectural decisions.',
      '',
      'Deliverables:',
      '- Research document stored with `cleo docs add <taskId> <file> --type research --slug <topic-slug>`',
      '- Cite ALL sources (files, URLs, memory IDs) with absolute paths or full URLs',
      '- Summarize findings in a top-level **Key Findings** bullet list (3–7 items)',
      '- Flag open questions in a **Needs Follow-up** bullet list',
      '',
      'Tools to use:',
      '- `cleo memory find "<query>"` — prior observations/decisions',
      '- `cleo nexus context <symbol>` — code context (if applicable)',
      '- `Grep`/`Glob` for codebase traversal',
      '- `WebFetch`/`WebSearch` for external sources',
    ].join('\n'),
    consensus: [
      '## Stage-Specific Guidance — Consensus',
      '',
      '**Objective**: Validate approach. Challenge claims. Vote on options.',
      '',
      'Deliverables:',
      '- Consensus document stored with `cleo docs add <taskId> <file> --type note --slug <topic-slug>-consensus`',
      '- Explicit vote: APPROVE / REJECT / ABSTAIN with rationale',
      '- Risk register: 3–5 items, ranked',
      '- Alternatives considered and why rejected',
    ].join('\n'),
    architecture_decision: [
      '## Stage-Specific Guidance — Architecture Decision',
      '',
      '**Objective**: Write an ADR. Pick a pattern. Define integration points.',
      '',
      'Deliverables:',
      '- ADR stored with `cleo docs add <taskId> <file> --type adr --title "<title>"` (the slug number is allocated for you)',
      '- Structure: Context → Decision → Consequences → Alternatives',
      '- Reference all contracts/interfaces touched (absolute paths)',
      '- Link back to the epic task id in the ADR front-matter',
    ].join('\n'),
    specification: [
      '## Stage-Specific Guidance — Specification',
      '',
      '**Objective**: Write an RFC-2119-compliant specification.',
      '',
      'Deliverables:',
      '- Spec document stored with `cleo docs add <taskId> <file> --type spec --slug <topic-slug>-spec`',
      '- Use MUST / MUST NOT / SHOULD / MAY consistently',
      '- Include: contracts, data shapes, error codes, acceptance criteria',
      '- Every acceptance criterion MUST be programmatically verifiable',
    ].join('\n'),
    decomposition: [
      '## Stage-Specific Guidance — Decomposition',
      '',
      '**Objective**: Break the epic into atomic child tasks with deps.',
      '',
      'Deliverables:',
      '- Atomic tasks added via `cleo add "<title>" --type task --parent <epicId>`',
      '- Each task has: pipe-separated `--acceptance` criteria, `--size`, `--priority`',
      '- Dependencies wired via `cleo update <id> --depends <otherId>`',
      '- Decomposition summary stored with `cleo docs add <epicId> <file> --type plan --slug <epic-slug>-plan`',
    ].join('\n'),
    implementation: [
      '## Stage-Specific Guidance — Implementation',
      '',
      '**Objective**: Write code that satisfies every acceptance criterion.',
      '',
      'Deliverables:',
      "- Source and test changes in the project's own layout, following its conventions (read the project's AGENTS.md)",
      '- Documentation on every exported symbol, in the language the project uses',
      '- Commit atomically (one feature/fix per commit) with conventional commit messages',
      '',
      'Quality Bar:',
      "- The project's code-quality rules (its AGENTS.md) hold for every line you write",
      "- The project's lint, typecheck and build pass (see Quality Gates)",
      '- Zero new test failures — prove it with affected or targeted runs, never a manual full suite (see Quality Gates)',
      '',
      '**FISE-2 (T9231 / ADR-070)**: If `CLEO_AGENT_ROLE=lead`, you MUST use `delegate_task`',
      'to dispatch implementation work to a Worker sub-agent before writing the `implemented`',
      'gate. Writing `implemented` directly as Lead (without a prior `delegate_task` event for',
      'this task) will be rejected with `E_LEAD_AUTHORSHIP_BYPASS`.',
    ].join('\n'),
    validation: [
      '## Stage-Specific Guidance — Validation',
      '',
      '**Objective**: Verify implementation against spec + ADRs + contracts.',
      '',
      'Deliverables:',
      `- Validation report at \`${outputDir}/<taskId>-validation.md\``,
      '- Run `cleo verify <id> --run` and capture output',
      '- Cross-check every acceptance criterion vs the diff (`git diff --stat HEAD`)',
      '- If any criterion fails, mark status `blocked` with a concrete fix plan',
    ].join('\n'),
    testing: [
      '## Stage-Specific Guidance — Testing',
      '',
      '**Objective**: Prove behavior via tests. Zero-regression mandate.',
      '',
      'Deliverables:',
      "- Unit tests for every new code path, in the project's test framework and layout",
      '- Integration tests where the project keeps them',
      `- The test runner's JSON report captured at \`${outputDir}/<taskId>-tests.json\``,
      '- Evidence atom: `ci:<pr>` once the PR merged (with `evidence.ciSatisfies`); otherwise `tool:test-affected` (affected packages; needs `testing.affectedCommand`), `test-run:<json>` (pre-recorded structured output of a targeted run), or `tool:test` (executes resolved testing.command; with an affected command configured, only for root-config changes)',
    ].join('\n'),
    release: [
      '## Stage-Specific Guidance — Release',
      '',
      '**Objective**: Version, changelog, tag, publish. No partial releases.',
      '',
      'Deliverables:',
      "- Bump versions in the project's own scheme",
      '- Changelog entry under the new version, where the project keeps one',
      '- CI must be GREEN before anything publishes — use `cleo release plan` + `cleo release open` (the canonical pipeline)',
      '- Do NOT force-push or bypass hooks',
    ].join('\n'),
    contribution: [
      '## Stage-Specific Guidance — Contribution (Cross-cutting)',
      '',
      '**Objective**: Track attribution and discovered follow-ups.',
      '',
      'Deliverables:',
      '- Append manifest entry with `needs_followup: [taskId, …]` for every gap found',
      '- Link to upstream PR/issue when applicable (`cleo docs add <taskId> --url`)',
      '- Credit Co-Authored-By if paired with another agent',
    ].join('\n'),
  };
  return guidance[protocol] ?? guidance['implementation'] ?? '';
}

/**
 * Build the closure block (T14303): PR work closes through the PR's
 * `Closes:`/`Refs:` line, a non-author verdict per criterion and the merge
 * sweep (ADR-099); only no-PR work records gates by hand, following
 * `cleo done <id> --plan` (ADR-051). A local-only worker (no remote, or
 * `--local-only`) is shown no PR path (T15353 AC5).
 */
function buildEvidenceGateBlock(taskId: string, localOnly: boolean): string {
  const path = localOnly
    ? [
        '### Local-only work (no push, no PR)',
        '',
        '1. Commit on your branch only. Your lead integrates it.',
        `2. Record the evidence as below. Before \`cleo complete\`, a reviewer who is not an author checks \`cleo review packet local --task ${taskId}\` and records \`cleo review verdict local\` per criterion. Never review your own work.`,
      ]
    : [
        '### PR work (the normal path)',
        '',
        `1. Commit on your branch, push it, and open a PR whose body has \`Closes: ${taskId} AC1,AC2\` naming every criterion it delivers (\`Refs: ${taskId} AC…\` for a partial delivery).`,
        `2. A reviewer who is not an author records a verdict per criterion on the PR head (\`cleo review packet <pr> --task ${taskId}\`, then \`cleo review verdict\`). Never review your own work.`,
        '3. When the PR merges on green CI, the merge sweep records the evidence and closes the task. No step follows the merge.',
        '',
        '### No-PR work',
      ];
  return [
    '## Closing the Task (ADR-099 · evidence ADR-051)',
    '',
    ...path,
    '',
    '```bash',
    `cleo done ${taskId} --plan   # names the evidence each gate needs`,
    `cleo verify ${taskId} --gate <gate> --evidence "<atoms>;satisfies:${taskId}#AC1"   # each gate it names`,
    `cleo complete ${taskId}`,
    'cleo memory observe "<concise learning>" --title "<title>"',
    '```',
    '',
    'On `complete`, CLEO re-validates every hard atom (commit reachable, file sha256, test-run hash). Tampering → `E_EVIDENCE_STALE` — re-run verify with updated evidence.',
    '',
    '**Forbidden**: `cleo complete --force` (REMOVED per ADR-051). `cleo verify --all` without `--evidence` (REJECTED). `note:` as the only atom on `implemented` or `testsPassed` (INSUFFICIENT).',
  ].join('\n');
}

/**
 * The one governed path for heavy work (T13134), in every spawn prompt and on
 * every agent surface (CLEO-INJECTION.md, ct-cleo). The P0 of 2026-10-03
 * showed agents improvising: private wrapper queues, wrappers nested inside
 * `cleo run` (a deadlock, T13133), explicit `NODE_OPTIONS` heap overrides and
 * whole-suite runs as evidence. `spawn-prompt-governed-heavy.test.ts` asserts
 * the markers on every surface.
 */
export const GOVERNED_HEAVY_WORK_LINE =
  'Heavy work (tests, typechecks, builds): one command at a time through `cleo run --wait --class <test|build|full-build> -- <command>` (the heavy-command hook rewrites it for you where installed; exit 75 means it was not admitted before the wait ran out: wait and retry). Never wrap `cleo run` or `cleo verify` in another queue or wrapper script, never put one inside them (the two lock systems deadlock), and never raise heap or worker counts (`NODE_OPTIONS=--max-old-space-size=…`, `--maxWorkers`): CLEO sizes them.';

/**
 * The one governed path for long-lived processes (T15059): a dev server,
 * watcher or browser a worker starts runs supervised, never bare, since an
 * unsupervised next-server once grew to about 62 GB and stalled every worker.
 */
export const SUPERVISED_SERVER_LINE =
  'Long-lived processes (dev servers, watchers, browsers): start them only with `cleo run --class server -- <command>`, never directly, in the background, or with nohup. It runs supervised with a heap cap, an idle and a maximum lifetime and a memory ceiling, is listed by `cleo session job list`, and stops when your task or session ends.';

/** The commands a project declares in `.cleo/project-context.json` (T14303). */
export interface ProjectCommands {
  /** `testing.command`: the full test command. */
  test?: string;
  /** `testing.affectedCommand`: the affected-only test command. */
  affectedTest?: string;
  /** `build.command`. */
  build?: string;
  /** `testing.remoteCommand`: runs heavy work of a commit on another machine (T16289). */
  remote?: string;
}

/**
 * Read a project's own commands from `.cleo/project-context.json` (T14303):
 * the spawn prompt names them, never another project's.
 *
 * @param projectRoot - The project root.
 * @returns The declared commands; absent ones are left out.
 * @task T14303
 */
export function readProjectCommands(projectRoot: string): ProjectCommands {
  // The spawned project's own file; an ambient CLEO_DIR names another project.
  let ctx: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(projectRoot, '.cleo', 'project-context.json'), 'utf-8'),
    );
    ctx =
      typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    ctx = null;
  }
  const pick = (section: string, key: string): string | undefined => {
    const block = ctx?.[section];
    const value =
      typeof block === 'object' && block !== null
        ? (block as Record<string, unknown>)[key]
        : undefined;
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
  };
  const test = pick('testing', 'command');
  const affectedTest = pick('testing', 'affectedCommand');
  const build = pick('build', 'command');
  const remote = pick('testing', 'remoteCommand');
  return {
    ...(test ? { test } : {}),
    ...(affectedTest ? { affectedTest } : {}),
    ...(build ? { build } : {}),
    ...(remote ? { remote } : {}),
  };
}

/**
 * Build the quality-gate block from the project's own commands (T14303):
 * its build, its lint and typecheck through `tool:` atoms, and its test
 * command; nothing another project declares.
 */
function buildQualityGateBlock(
  taskId: string,
  commands: ProjectCommands,
  policy: ProjectWorkerPolicy | undefined,
  localOnly: boolean,
): string {
  const ciOnly = policy?.verification?.full === 'ci';
  const testLine = commands.test
    ? `This project's test command is \`${commands.test}\`${commands.affectedTest ? ` and its affected-only command is \`${commands.affectedTest}\`` : ''} (\`.cleo/project-context.json\`).`
    : `This project declares no \`testing.command\` in \`.cleo/project-context.json\`; \`cleo done ${taskId} --plan\` names what to run.`;
  return [
    localOnly
      ? '## Quality Gates (before `cleo complete`)'
      : '## Quality Gates (before you open the PR, or before `cleo complete` for no-PR work)',
    '',
    '```bash',
    ...(!ciOnly && commands.build
      ? [`cleo run --wait --class full-build -- ${commands.build}   # the project's build`]
      : []),
    ...(!ciOnly
      ? [
          `cleo verify ${taskId} --gate qaPassed --evidence "tool:lint;tool:typecheck"   # the project's own lint and typecheck`,
        ]
      : []),
    'git diff --stat HEAD   # verify the diff matches the story',
    '```',
    '',
    GOVERNED_HEAVY_WORK_LINE,
    '',
    ...(commands.remote
      ? [
          `Run heavy work on this project's remote runner first: \`${commands.remote}\` (\`--help\` lists its options). It tests committed work only, so commit before you run it. Use \`cleo run\` on this machine only when the runner cannot do the job or does not answer.`,
          '',
        ]
      : []),
    SUPERVISED_SERVER_LINE,
    '',
    ...(ciOnly
      ? [
          `Full verification runs in required CI: ${commands.build ? `build (\`${commands.build}\`), ` : ''}full tests${commands.test ? ` (\`${commands.test}\`)` : ''}, whole-project lint and typecheck. Do not run these locally.`,
          `Local checks use \`cleo run --wait --class test -- <scoped-test-command>\`. ${policy?.verification?.local === 'single-file' ? 'Run one changed or failing test file per invocation; do not substitute an affected suite.' : 'Run affected tests only.'}${commands.affectedTest ? ` Use this project's \`testing.affectedCommand\` (\`${commands.affectedTest}\`), resolving its declared placeholders according to the project runner; ${policy?.verification?.local === 'single-file' ? 'the resolved command must select exactly one test file' : 'select only affected tests'}.` : " Select the project runner's file-scoped command before running it."} Formatting/lint may target changed files only.`,
          `Evidence is still required: \`cleo done ${taskId} --plan\` names every gate. Merged green CI may satisfy \`testsPassed\` and \`qaPassed\` via \`ci:<pr>\` only when the project enables \`evidence.ciSatisfies\`; otherwise retain applicable scoped evidence and leave unproven gates open. CI placement never waives a gate or authorizes a contradictory local full run.`,
        ]
      : [
          `Tests (zero new failures vs the default branch): ${testLine} While iterating, run only the failing or changed test files. Record evidence once (\`cleo done ${taskId} --plan\` picks for you): \`ci:<pr>\` when the PR merged and the project sets \`evidence.ciSatisfies\`; otherwise \`tool:test-affected\` when \`testing.affectedCommand\` is configured, else a targeted \`test-run:<json>\` or \`tool:test\`. Never run the full suite manually; with \`testing.affectedCommand\` configured, a full \`tool:test\` is only for root-config changes.`,
        ]),
    '',
    'If ANY gate fails, fix it before completing. Do not bypass. Do not `--no-verify`. Do not amend published commits.',
  ].join('\n');
}

/**
 * Build the one-line HITL rule for a SUBAGENT (T12482).
 *
 * Spawned agents never ask the human: harness ask tools are unavailable to
 * subagents (Claude Code's `AskUserQuestion` included), and the owner
 * directive routes every decision through the orchestrator. The subagent
 * returns `blocked` with the question + options in the manifest; the line
 * names the tool the ORCHESTRATOR asks with, or, without one, that it parks
 * the task with `cleo ask` and continues (T14302).
 *
 * @param type - Return-contract type word (e.g. `Implementation`).
 * @param askProviderId - Orchestrator's CAAMP provider id, if known.
 */
function buildHitlLine(type: string, askProviderId: string | undefined): string {
  const tool = askProviderId ? getProviderAskTool(askProviderId).toolName : null;
  const how = tool
    ? `asks via \`${tool}\` after \`cleo ask\` if available`
    : 'parks it with `cleo ask` and continues';
  return `HITL: never ask the human. Return \`${type} blocked. manifest:<entryId>\` + blocker: with {question, options[{label,description}], recommended} (2-4, each: what happens and its trade-off) in manifest; the orchestrator ${how}.`;
}

/**
 * Return-contract type word and manifest `--type` for one protocol phase.
 *
 * @task T12521
 */
export interface SpawnReturnContract {
  /** Type word that opens the return message, e.g. `Implementation`. */
  readonly type: string;
  /** `cleo manifest append --type` value (becomes `agent_type`). */
  readonly manifestType: string;
}

/**
 * Return-contract type word and manifest type for every protocol phase
 * (T12521). Each phase maps to its OWN manifest type: `consensus`,
 * `specification` and `architecture_decision` used to fall through to
 * `implementation`.
 */
export const SPAWN_RETURN_CONTRACTS: Readonly<Record<SpawnProtocolPhase, SpawnReturnContract>> = {
  research: { type: 'Research', manifestType: 'research' },
  consensus: { type: 'Consensus', manifestType: 'consensus' },
  architecture_decision: { type: 'ADR', manifestType: 'architecture_decision' },
  specification: { type: 'Specification', manifestType: 'specification' },
  decomposition: { type: 'Decomposition', manifestType: 'decomposition' },
  implementation: { type: 'Implementation', manifestType: 'implementation' },
  validation: { type: 'Validation', manifestType: 'validation' },
  testing: { type: 'Testing', manifestType: 'testing' },
  release: { type: 'Release', manifestType: 'release' },
  contribution: { type: 'Contribution', manifestType: 'contribution' },
};

/** Narrow a protocol string to a known {@link SpawnProtocolPhase}. */
function isSpawnProtocolPhase(protocol: string): protocol is SpawnProtocolPhase {
  return ALL_SPAWN_PROTOCOL_PHASES.some((phase) => phase === protocol);
}

/**
 * Resolve the return contract for a protocol; unknown protocols use the
 * `implementation` contract.
 *
 * @param protocol - Protocol phase string.
 * @returns The phase's {@link SpawnReturnContract}.
 */
export function resolveSpawnReturnContract(protocol: string): SpawnReturnContract {
  return isSpawnProtocolPhase(protocol)
    ? SPAWN_RETURN_CONTRACTS[protocol]
    : SPAWN_RETURN_CONTRACTS.implementation;
}

/**
 * Build the return-format contract — the worker report the subagent returns:
 * one conclusion, the blocker, and proof lines, at most 100 words (T14361;
 * compressed head line from T12521). The lead hands it to
 * `cleo done --report`, which refuses it without proof (`checkWorkerReport`
 * in `orchestrate/worker-report.ts`). Validators also accept the T12521
 * `commits:`/`gates:` lines and the legacy one-liner
 * `<Type> <status>. Manifest appended to pipeline_manifest.` (see
 * `parseReturnMessage` in `validation/protocol-common.ts`).
 */
function buildReturnFormatBlock(
  protocol: string,
  askProviderId: string | undefined,
  localOnly: boolean,
): string {
  const { type } = resolveSpawnReturnContract(protocol);
  return [
    '## Return Format Contract',
    '',
    `Only this block, ≤100 words; no findings or diffs (detail → ${localOnly ? 'commit message' : 'PR body'}).`,
    '',
    '```',
    `${type} <complete|partial|blocked>. manifest:<entryId>`,
    'conclusion: <result>',
    'blocker: <none|why>',
    'proof: <cmd> => exit <n>|<PR|sha|file>',
    '```',
    '',
    'blocker: none when complete; required when partial/blocked. No proof: line → `cleo done --report` refuses it.',
    'Leads/orchestrators log why, run audited `cleo claim <id> --take-over` for expired leases or holders ended or provably dead. Only `--force-claim` on live lease + live holder needs owner approval.',
    buildHitlLine(type, askProviderId),
  ].join('\n');
}

/**
 * Build the Manifest Protocol block — instructs the subagent to append the
 * completion record to `pipeline_manifest` via `cleo manifest append`, capture
 * the entry id with `--field /data/entryId` (ADR-086: no JSON pipe through an
 * interpreter) and read it back before returning.
 *
 * Retired: flat-file manifest append pattern (ADR-027 §6.2, T1096). Replaced by
 * the unified `cleo manifest` CLI dispatching to `pipeline.manifest.*` with
 * SQLite as the single source of truth (no concurrent-append race).
 *
 * @param taskId   - Task the subagent is working on.
 * @param protocol - Protocol phase (maps to the `--type` value, T12521).
 * @returns Markdown block ready to concatenate into the spawn prompt.
 */
function buildManifestProtocolBlock(taskId: string, protocol: SpawnProtocolPhase | string): string {
  const { type, manifestType } = resolveSpawnReturnContract(protocol);
  return [
    '## Manifest Protocol',
    'Append once, no JSONL. --status completed|partial|blocked.',
    '```bash',
    `ENTRY_ID=$(cleo manifest append --task ${taskId} --type ${manifestType} --content "<work,sha,gates>" --status completed --field /data/entryId) &&`,
    '[ -n "$ENTRY_ID" ] && cleo manifest show "$ENTRY_ID" >/dev/null || exit 1',
    '```',
    `Fail: \`${type} blocked. manifest:none\` + \`blocker: manifest append failed\`. No retry.`,
    "Rich `--entry '<json>'` needs id, file, title, date, status, agent_type, topics, actionable (missing → `E_VALIDATION_FAILED`); link via `linked_tasks[]`, not `task_id`. First --task/linked_tasks entry = manifest task id. Capture via `--field /data/entryId`; same guard + readback.",
  ].join('\n');
}

/**
 * Build the file-paths block — absolute paths the subagent MUST use.
 *
 * @remarks
 * The legacy flat-file manifest row was removed when `pipeline_manifest`
 * (SQLite) became the canonical manifest store (ADR-027 §6.2, T1096). Subagents append
 * manifest entries via `cleo manifest append` — see the Manifest Protocol block
 * rendered alongside this one. T12482 dropped this block's restatement of that
 * rule (the Manifest Protocol block already says it) to fund the HITL line.
 */
function buildFilePathsBlock(outputDir: string, testRunsDir: string): string {
  return [
    '## File Paths (absolute — do not guess)',
    '',
    '| Purpose | Absolute Path |',
    '|---------|---------------|',
    `| Agent output directory | \`${outputDir}\` |`,
    `| Test-run captures | \`${testRunsDir}\` |`,
  ].join('\n');
}

/** Bind every worker command to its preallocated session and existing claim. */
function buildSessionBlock(
  taskId: string,
  sessionId: string | null | undefined,
  agentId: string,
  coordinatorSessionId?: string | null,
  role: AgentSpawnCapability = 'worker',
  worktreeBound = false,
): string {
  if (!sessionId) {
    return [
      '## Session Linkage',
      '',
      'No allocated worker session was supplied. Return blocked to the coordinator before any mutation; do not start a session or claim the task.',
    ].join('\n');
  }
  const commandBinding = Object.entries({
    CLEO_SESSION_ID: sessionId,
    CLEO_AGENT_ID: agentId,
    CLEO_AGENT_ROLE: role,
  })
    .map(([key, value]) => `${key}='${value.replaceAll("'", "'\\''")}'`)
    .join(' ');
  return [
    '## Session Linkage',
    '',
    `- **Worker Session**: \`${sessionId}\``,
    ...(coordinatorSessionId
      ? [`- **Coordinator Session (reference only)**: \`${coordinatorSessionId}\``]
      : []),
    '- The task is already claimed under your allocated worker session and agent identity. Do not start another session, re-claim the task, or force-claim it.',
    '- These allocated-worker instructions take precedence over generic session-start or task-start recipes in embedded skills.',
    // T14869: the spawn binds the worktree to the session, so `cd` is enough.
    worktreeBound
      ? `- **Command binding**: run \`cleo\` from inside your worktree (the Worktree Setup Step 1 line); CLEO resolves this session and agent from the worktree binding, so no per-call export is needed. Only a host with no worktree (e.g. \`ssh host 'cleo …'\`) names them itself: \`export ${commandBinding}\`.`
      : `- **Command binding**: begin every Bash call with \`export ${commandBinding}\`. This also applies without a worktree; keep the Worktree Setup Step 1 prefix when present.`,
    `- Your claim lease renews with every CLEO command and shell command you run. If it still reads expired, renew it yourself and carry on: \`cleo claim ${taskId} --renew\`. Return blocked to the coordinator for handoff only when that renewal is refused (\`E_TASK_CLAIMED\`: another session took the task) or your session has ended; never replace either yourself.`,
  ].join('\n');
}

/** Build the tier 0 protocol pointer — one-liner pointing at the canonical template. */
function buildTier0ProtocolPointer(): string {
  return [
    '## CLEO Protocol (tier 0 reference)',
    '',
    'Full protocol reference: `~/.cleo/templates/CLEO-INJECTION.md` (global) or `packages/core/templates/CLEO-INJECTION.md` (source).',
    '',
    'Cheapest-first discovery: `cleo session status` → `cleo dash` → `cleo current` → `cleo next` → `cleo show <id>`.',
    '',
    'On-demand protocol sections: `cleo briefing inject --section <name>`.',
  ].join('\n');
}

/** Build the tier 1 CLEO-INJECTION embed. */
function buildTier1InjectionEmbed(lead = false): string {
  const content = loadCleoInjection();
  if (!content) {
    return [
      '## CLEO Protocol (embedded)',
      '',
      '> WARNING: CLEO-INJECTION.md template not found at spawn time.',
      'Fall back to `cleo admin help --tier 1` for the current operation set.',
    ].join('\n');
  }
  return [
    '## CLEO Protocol (embedded — tier 1)',
    '',
    '<details><summary>Click to expand core protocol</summary>',
    '',
    // Strip only the worker rituals, keeping the owner rule and on-demand references.
    lead
      ? content.replace(
          /<!-- CLEO-INJECTION:section=(work-loop|triggers|pre-complete-gate) -->[\s\S]*?<!-- \/CLEO-INJECTION:section=\1 -->\s*/g,
          '',
        )
      : content,
    '',
    '</details>',
  ].join('\n');
}

/**
 * Build the tier 2 protocol-reference embed.
 *
 * CLEO-INJECTION.md is only the always-loaded core; its reference sections
 * live in CLEO-REFERENCE.md. Tier-2 workers run autonomously, so they get the
 * reference resolved in full rather than a `cleo briefing inject` round-trip
 * per section. Emitted even when the core embed is deduplicated, because no
 * harness auto-loads the reference.
 *
 * @task T12580
 */
function buildTier2ReferenceEmbed(): string | null {
  const content = loadCleoReference();
  if (!content) return null;
  return [
    '## CLEO Protocol Reference (embedded — tier 2)',
    '',
    '<details><summary>Click to expand on-demand reference sections</summary>',
    '',
    content,
    '',
    '</details>',
  ].join('\n');
}

/**
 * Render a one-line pointer that replaces the tier-1 embed when the calling
 * harness already has `CLEO-INJECTION.md` loaded (see
 * {@link BuildSpawnPromptInput.skipCleoInjectionEmbed}).
 *
 * Saves ~9KB per spawn without losing traceability — the pointer names the
 * canonical source and the AGENTS.md wrapper the harness used.
 *
 * @task T889 / T893 / W3-2
 */
function buildTier1InjectionPointer(): string {
  return [
    '## CLEO Protocol (tier 1 — dedup pointer)',
    '',
    '> Protocol: CLEO-INJECTION.md already loaded via the AGENTS.md harness. Details: the `ct-cleo` skill, or `cleo briefing inject --section <name>`.',
  ].join('\n');
}

/**
 * Build tier-specific skill excerpts for spawn prompts.
 *
 * Routing:
 * - tier=1, role='lead'        → named no-hands sections from ct-lead + ct-orchestrator
 * - tier=2, role='orchestrator' → ct-cleo + ct-orchestrator + subagent protocol block (legacy behavior)
 * - all other combinations      → empty string (no excerpts)
 *
 * @param tier - Spawn tier (0, 1, or 2).
 * @param role - Agent role string ('orchestrator', 'lead', 'worker', or any string).
 * @param projectRoot - Absolute path to the project root.
 * @returns Markdown skill excerpt block ready to embed in a spawn prompt.
 *
 * @task T9213 — generalize tier-specific skill loading
 */
export function buildTierSkillExcerpts(tier: number, role: string, projectRoot: string): string {
  if (tier === 1 && role === 'lead') {
    const ctLead = loadSkillExcerpt(
      'ct-lead',
      [
        '## Core Identity (IMMUTABLE)',
        '## Operational Rules',
        '### 2. Parallel Fanout (one batch)',
        '#### Completion drain',
      ],
      projectRoot,
    );
    const ctOrchestrator = loadSkillExcerpt(
      'ct-orchestrator',
      ['#### PR review', '## Handoff Chain Protocol'],
      projectRoot,
    );

    const parts = [
      '## Skill Excerpts (tier 1 — lead)',
      '### ct-lead (phase lead orchestration)',
      ...(ctLead ?? []),
      '### ct-orchestrator (review and handoff)',
      ...(ctOrchestrator ?? []),
    ];
    const full = parts.join('\n\n');
    const limit = 6000;
    if (Buffer.byteLength(full) <= limit) return full;

    // Reserve the skill labels and notices even if an early section fills the budget.
    const notice = '> Whole sections omitted to fit the 6,000-byte skill limit.';
    const fixed = parts.filter((part) => !part.startsWith('#### '));
    let remaining = limit - Buffer.byteLength([...fixed, notice].join('\n\n'));
    const kept = parts.filter((part) => {
      if (!part.startsWith('#### ')) return true;
      const bytes = Buffer.byteLength(part) + 2;
      if (bytes > remaining) return false;
      remaining -= bytes;
      return true;
    });
    return [...kept, notice].join('\n\n');
  }

  if (tier === 2) {
    const ctCleo = loadSkillExcerpt('ct-cleo', 6000, projectRoot);
    const ctOrch = loadSkillExcerpt('ct-orchestrator', 6000, projectRoot);
    const block = loadSubagentProtocolBlock(projectRoot);

    const parts: string[] = ['## Skill Excerpts (tier 2)', ''];
    if (ctCleo) {
      parts.push('### ct-cleo (CLEO protocol guide)');
      parts.push('');
      parts.push(...ctCleo);
      parts.push('');
    }
    if (ctOrch) {
      parts.push('### ct-orchestrator (multi-agent coordination)');
      parts.push('');
      parts.push(...ctOrch);
      parts.push('');
    }
    if (block) {
      parts.push('### Subagent Protocol Block (return-format spec)');
      parts.push('');
      parts.push(block);
      parts.push('');
    }
    if (parts.length === 2) {
      parts.push(
        '> Skills not installed in this environment. Run `cleo skill install ct-cleo` and `cleo skill install ct-orchestrator` for offline tier-2 prompts.',
      );
    }
    return parts.join('\n');
  }

  return '';
}

/**
 * @deprecated Use {@link buildTierSkillExcerpts}(2, 'orchestrator', projectRoot) instead.
 * Kept for backward compatibility.
 */
export function buildTier2SkillExcerpts(projectRoot: string): string {
  return buildTierSkillExcerpts(2, 'orchestrator', projectRoot);
}

/** Build the compact dashboard context block injected into tier-1/2 spawns. */
function buildDashboardContextBlock(summary: string): string {
  return ['## Orchestrate Dashboard Context', '', `- ${summary}`].join('\n');
}

/**
 * Build the `## Agent Coordination (AgentMBX)` section for tier-1/2 prompts.
 *
 * Agent-to-agent messages travel over AgentMBX (owner decision D11172), not
 * CONDUIT. Reads, replies and acks need the session's MCP lease, so the
 * `agentmbx` CLI is offered for sending only. CLEO keeps the work record; the
 * message carries the talk.
 *
 * @param taskId - Task the spawned agent works on, cited in every message.
 * @param leadMailbox - AgentMBX mailbox of the spawning lead, when known.
 * @param workerMailbox - Mailbox this agent claims, when spawn named one (T16360).
 * @param persistentRole - Role it was started as, when it is a persistent one (T16374).
 * @param workerRecorded - CLEO passes its stored result to the lead (T16372).
 * @returns Markdown section ready to concatenate into the spawn prompt.
 * @task T13943
 */
function buildAgentCoordinationBlock(
  taskId: string,
  leadMailbox?: string,
  workerMailbox?: string,
  persistentRole?: string,
  workerRecorded?: boolean,
): string {
  const identity = workerMailbox
    ? `1. ${buildClaimMailboxLine(workerMailbox, persistentRole)} Claude Code Agent-tool subagents share their parent session's identity.`
    : "1. Identity first: `mbx_whoami`. If it shows no identity, claim one with `mbx_identity` before any other mbx tool. Claude Code Agent-tool subagents share their parent session's identity.";
  const lead = leadMailbox
    ? `Your lead's mailbox: \`${leadMailbox}\`.${workerRecorded ? '' : ' Native workers send reports and completion messages there.'}`
    : `No lead mailbox was given at spawn. Check \`cleo show ${taskId} --recent-notes 3 --field /data/task/notePage\` for the address. If it is missing, report the gap in your return.`;
  return [
    '## Agent Coordination (AgentMBX)',
    '',
    `Talk to your lead and other agents over AgentMBX, citing \`${taskId}\` in every message. ${lead}`,
    ORCA_REPORT_TRANSPORT,
    buildWorkMessageLine(taskId, leadMailbox),
    '',
    identity,
    '2. `mbx_inbox` at start and after every wait; `mbx_send` to your lead; `mbx_reply` in a thread; `mbx_ack` what you acted on.',
    '3. Without the MCP server you can only send: `agentmbx send --as <you> --to <lead> --subject "<subject>" -m "<message>"`. Reading, replying and acking need this session\'s MCP lease.',
    '',
    'Task state, evidence and results stay in CLEO (`cleo update`, `cleo verify`, `cleo manifest append`); a message never replaces them.',
  ].join('\n');
}

/**
 * Build the line that tells a worker to claim the mailbox spawn named for it.
 *
 * @param workerMailbox - The mailbox name.
 * @param role - The mailbox role: a persistent role, else `worker`.
 * @returns A single Markdown line.
 * @task T16360
 */
function buildClaimMailboxLine(workerMailbox: string, role = 'worker'): string {
  return `Identity first: \`mbx_whoami\`. If it shows no identity, claim exactly \`${workerMailbox}\` before any other mbx tool: \`mbx_identity {"action":"claim","name":"${workerMailbox}","role":"${role}"}\`. Mail for you goes to that name.`;
}

/**
 * Build the one-line lead report address for tier-0 prompts under
 * `orchestrate.leadWorker.v1`, where the Agent Coordination section is absent.
 *
 * @param taskId - Task the worker reports on.
 * @param leadMailbox - AgentMBX mailbox of the spawning lead.
 * @param workerRecorded - CLEO passes its stored result to the lead (T16372).
 * @returns A single Markdown line.
 * @task T14429
 */
function buildTier0LeadReportLine(
  taskId: string,
  leadMailbox: string,
  workerRecorded?: boolean,
): string {
  const rest = `${ORCA_REPORT_TRANSPORT} ${buildWorkMessageLine(taskId, leadMailbox)}`;
  if (workerRecorded) return `Your lead's mailbox: \`${leadMailbox}\`. ${rest}`;
  return `Native workers: **Report to your lead:** \`mbx_send\` to \`${leadMailbox}\` (without the MCP server: \`agentmbx send --as <you> --to ${leadMailbox} --subject "${taskId}" -m "<report>"\`) a report of at most 100 words: conclusion, blocker, proof. ${rest}`;
}

/**
 * Build the line that tells every worker where questions and blockers go while
 * it works. Workers started by Orca took Orca's own messages when only the final
 * report had a named route.
 *
 * @param taskId - Task the worker writes a note on when it cannot send mail.
 * @param leadMailbox - AgentMBX mailbox of the spawning lead, when known.
 * @returns A single Markdown line.
 * @task T16351
 */
function buildWorkMessageLine(taskId: string, leadMailbox?: string): string {
  const send = leadMailbox ? ` Send them with \`mbx_send\` to \`${leadMailbox}\`.` : '';
  const missing = leadMailbox ? 'a mailbox of your own' : 'a lead address';
  return `Every worker, Orca's included: questions, blockers and messages to other agents during the work go through AgentMBX, never through Orca's messages.${send} A subagent that shares its lead's mailbox identity uses the built-in message tool or returns the question in its result. Without ${missing}, put them on the task (\`cleo update ${taskId} --note "<question>"\`) and in your final report.`;
}

/** Orca transports wake notifications; the durable CLEO outbox owns its sole mailbox report. */
const ORCA_REPORT_TRANSPORT =
  'Orca workers: save the exact Return Format Contract in temp/cleo-worker-report.txt, pass its absolute path to worker_done --report-path, and do not separately send it through AgentMBX; the CLEO bridge owns that delivery.';

/** Build the anti-pattern reference. */
function buildAntiPatternBlock(): string {
  return [
    '## Anti-Patterns (instant rejection)',
    '',
    '- Returning content in the response body (bloats orchestrator context — write to file, return one-line summary).',
    '- Editing files between `cleo verify` and `cleo complete` (caught by `E_EVIDENCE_STALE`).',
    '- Passing `note:` alone as evidence for `implemented` / `testsPassed` (rejected as `E_EVIDENCE_INSUFFICIENT`).',
    '- Skipping `cleo session status` at spawn (loses prior context, duplicates work).',
    '- Running `cleo list` without `--parent` (returns full tree — use `cleo find` for discovery).',
    '- `as any` or `as unknown as X` type casts (project rule, see `@~/.agents/AGENTS.md`).',
    '- Committing `.cleo/tasks.db` or `.cleo/brain.db` (git-ignored — see ADR-013).',
  ].join('\n');
}

/**
 * Build the PSYCHE-MEMORY section for tier-1/2 prompts (T1260 PSYCHE E3).
 *
 * Serializes the retrieval bundle into a compact markdown section that gives
 * the spawned agent its user profile, peer memory, and session context.
 * Mirrors the `computeBriefing` path in `briefing.ts` (M1 parity).
 *
 * T12519: the block is budgeted. Operation receipts and dispatch traces are
 * excluded. The rest is ranked by relevance to `task` and capped at
 * `PSYCHE_MEMORY_TOKEN_BUDGET` tokens, admitting whole entries only. See
 * `psyche-memory-budget.ts`.
 *
 * Called only when `tier >= 1` and `retrievalBundle` is set.
 * Callers MUST NOT crash if the bundle is empty.
 *
 * @param bundle - The retrieval bundle from `buildRetrievalBundle`.
 * @param task - The task being spawned (relevance ranking source).
 * @param attentionDigestLines - Pre-rendered Tier-2 attention lines (T11374).
 * @returns Markdown string for the `## PSYCHE-MEMORY` section.
 *
 * @task T1260 PSYCHE E3
 * @task T12519
 */
function buildPsycheMemoryBlock(
  bundle: import('@cleocode/contracts').RetrievalBundle,
  task: Task,
  attentionDigestLines?: readonly string[],
): string {
  return buildBudgetedPsycheMemoryBlock({
    bundle,
    relevance: relevanceContextFromTask(task),
    ...(attentionDigestLines !== undefined ? { attentionDigestLines } : {}),
  }).block;
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Build a fully-resolved, self-contained spawn prompt.
 *
 * The returned prompt is copy-pastable into any LLM runtime and contains
 * everything the subagent needs to execute, verify, and close the task
 * without re-resolving protocol content.
 *
 * @see {@link BuildSpawnPromptInput} for input shape.
 * @see {@link BuildSpawnPromptResult} for output shape including unresolved-token diagnostics.
 */
export function buildSpawnPrompt(input: BuildSpawnPromptInput): BuildSpawnPromptResult {
  const tier: SpawnTier = input.tier ?? DEFAULT_SPAWN_TIER;
  const date = input.date ?? new Date().toISOString().split('T')[0] ?? '';
  const taskId = input.task.id;
  const epicId = input.task.parentId ?? '';
  const protocol = input.protocol;
  const protocolResolution: SpawnProtocolResolution = input.protocolResolution ?? {
    protocol,
    source: 'explicit',
    conflicts: [],
  };
  const sessionId = input.workerSession?.sessionId ?? input.sessionId;
  const agentId = input.workerSession?.agentId ?? input.agentId ?? `agent-${taskId.toLowerCase()}`;

  // Absolute paths resolved against the orchestrator's project root.
  //
  // ADR-027 §6.2 / T1096: manifestPath was removed. The `pipeline_manifest`
  // SQLite table is the single source of truth — subagents invoke
  // `cleo manifest append` rather than writing to any flat file.
  const outputDir = join(input.projectRoot, '.cleo', 'agent-outputs');
  const testRunsDir = join(input.projectRoot, '.cleo', 'test-runs');

  // Worktree path — injected as a token so stage-guidance templates can
  // reference {{ worktreePath }} without hard-coding the directory layout.
  const worktreePath = input.worktreePath ?? '';
  const worktreeBranch = input.worktreeBranch ?? `task/${taskId}`;

  const tokens: Record<string, string> = {
    TASK_ID: taskId,
    DATE: date,
    EPIC_ID: epicId,
    OUTPUT_DIR: outputDir,
    TEST_RUNS_DIR: testRunsDir,
    PROJECT_ROOT: input.projectRoot,
    SESSION_ID: sessionId ?? '',
    PROTOCOL: protocol,
    TIER: String(tier),
    // T14129: agents record docs under this slug, so it follows the doc naming rule.
    TOPIC_SLUG: subjectSlug(input.task.title),
    WORKTREE_PATH: worktreePath,
    WORKTREE_BRANCH: worktreeBranch,
  };

  // ── Section assembly ──────────────────────────────────────────────────
  //
  // Two-pass assembly: authored sections (which contain `{{TOKEN}}` markers
  // the builder actually wants resolved) are rendered first and token-
  // substituted. Embedded content (CLEO-INJECTION.md excerpt, skill SKILL.md
  // excerpts) is appended verbatim — those files may contain `{{TOKEN}}`
  // examples in their documentation, and flagging those as unresolved would
  // falsely fail validation.
  const authoredSections: string[] = [];
  const embeddedSections: string[] = [];

  // ── Section order (W3-4 hoist, T894) ─────────────────────────────────
  // The opening ~500 chars MUST carry the task identity + return-format
  // contract — those are what the subagent looks at first. Protocol
  // boilerplate (stage guidance, evidence ritual, quality gates) follows.
  //
  // 1. Header              — short banner (id / protocol / tier)
  // 2. Task Identity       — id, title, description, size, AC
  // 3. Return Format       — contract the subagent must honor on exit
  // 4. Session Linkage     — allocated worker identity, coordinator reference
  // 5. Worktree Setup      — pre-provisioned path + context-isolation (T1140)
  // 6. File Paths          — absolute paths
  // 7. Stage Guidance      — phase-specific directives
  // 8. Evidence Gate       — ADR-051 ritual
  // 9. Quality Gates       — biome / build / test
  authoredSections.push(buildHeader(input.task, protocol, tier));
  authoredSections.push(buildTaskIdentity(input.task));
  const askProviderId =
    input.askProviderId ?? (input.harnessHint === 'claude-code' ? 'claude-code' : undefined);
  authoredSections.push(
    buildReturnFormatBlock(protocol, askProviderId, input.localOnly !== undefined),
  );
  authoredSections.push(buildManifestProtocolBlock(taskId, protocol));
  authoredSections.push(
    buildSessionBlock(
      taskId,
      sessionId,
      agentId,
      input.coordinatorSessionId,
      input.workerSession?.role,
      Boolean(worktreePath),
    ),
  );
  authoredSections.push(
    [
      `**Protocol authority**: \`${protocolResolution.source}\` selected \`${protocol}\`.`,
      ...(protocolResolution.pipelineStageSource
        ? [`Stored stage provenance: \`${protocolResolution.pipelineStageSource}\`.`]
        : []),
      ...protocolResolution.conflicts.map((conflict) => `- Protocol disagreement: ${conflict}`),
      ...(protocolResolution.conflicts.length > 0
        ? [
            'An intentional assignment can resolve this with explicit `--protocol`; no classifier decides owner intent.',
          ]
        : []),
    ].join('\n'),
  );
  // Worktree Setup (T1140) — only emitted when the engine provisioned one.
  // Omitted when --no-worktree was passed or worktree creation failed.
  if (worktreePath) {
    // T11343 — pass the per-agent identity through so the worktree-setup
    // export block carries CLEO_SESSION_ID / CLEO_AGENT_ID. agentId defaults
    // to the deterministic handle (mirrors `deriveAgentHandle`) so a prompt
    // built without an explicit handle still attributes to a stable agent.
    authoredSections.push(
      buildWorktreeSetupBlock(
        worktreePath,
        worktreeBranch,
        taskId,
        {
          sessionId,
          agentId,
        },
        input.localOnly,
      ),
    );
  }
  // Spawn-clone exclude filter (T9226) — emitted when the engine applied
  // sparse-checkout exclusions to keep the worktree lean.
  if (input.spawnCloneExclude && input.spawnCloneExclude.length > 0) {
    const excludeBlock = buildSpawnCloneExcludeBlock(input.spawnCloneExclude);
    if (excludeBlock) {
      authoredSections.push(excludeBlock);
    }
  }
  // Worker Budget Constraints (ORC-006 · T1656 · T1657) — injected when the
  // orchestrate engine sets a tool-call budget or allowed-files ACL.
  if (input.workerConstraints) {
    const constraintsBlock = buildWorkerConstraintsBlock(input.workerConstraints, taskId);
    if (constraintsBlock) {
      authoredSections.push(constraintsBlock);
    }
  }
  // T16360 — tier 0 has no Agent Coordination section, but its worker has a mailbox to claim.
  if (tier === 0 && input.workerMailbox) {
    authoredSections.push(buildClaimMailboxLine(input.workerMailbox, input.persistentRole));
  }
  // Agent Coordination (T13943, D11172) — tier 1/2 agents coordinate over
  // AgentMBX; the CONDUIT subscription block it replaces could not run.
  if (tier >= 1) {
    authoredSections.push(
      buildAgentCoordinationBlock(
        taskId,
        input.leadMailbox,
        input.workerMailbox,
        input.persistentRole,
        input.workerRecorded,
      ),
    );
  } else if ((input.leadWorkerV1 || input.explicitLeadMailbox) && input.leadMailbox) {
    // T14429 — tier 0 stays minimal, but a lead/worker worker needs its address.
    authoredSections.push(
      buildTier0LeadReportLine(taskId, input.leadMailbox, input.workerRecorded),
    );
  } else {
    authoredSections.push(buildWorkMessageLine(taskId));
  }
  if (tier >= 1 && input.dashboardSummary) {
    authoredSections.push(buildDashboardContextBlock(input.dashboardSummary));
  }
  // PSYCHE-MEMORY (T1260 E3) — only emitted for tier 1/2 when the retrieval
  // bundle is present. The bundle may be empty until T1147 W7 (.132) sweeps
  // legacy entries; callers must not crash on an empty bundle. T11374 threads
  // the Tier-2 attention digest lines into the same block (budget-bounded).
  if (tier >= 1 && input.retrievalBundle) {
    authoredSections.push(
      buildPsycheMemoryBlock(input.retrievalBundle, input.task, input.attentionDigestLines),
    );
  }
  authoredSections.push(buildFilePathsBlock(outputDir, testRunsDir));
  // Task Documents (T1614) — only emitted when the task has attachments.
  // Text-based attachments ≤ INLINE_TEXT_SIZE_LIMIT_BYTES are inlined; others get a fetch pointer.
  // Omitted entirely when no attachments exist so the prompt stays lean.
  if (input.docAttachments && input.docAttachments.length > 0) {
    const docsBlock = buildDocsBlock(taskId, input.docAttachments, input.docBudgetChars);
    if (docsBlock) {
      authoredSections.push(docsBlock);
    }
  }
  const isLead = input.role === 'lead';
  if (!isLead) {
    authoredSections.push(buildStageGuidance(protocol, outputDir));
    const localOnly = input.localOnly !== undefined;
    authoredSections.push(buildEvidenceGateBlock(taskId, localOnly));
    authoredSections.push(
      buildQualityGateBlock(
        taskId,
        readProjectCommands(input.projectRoot),
        input.workerPolicy,
        localOnly,
      ),
    );
    const leanBlock = buildLeanChangeBlock(input.leanLevel ?? 'full');
    if (leanBlock !== null) authoredSections.push(leanBlock);
    authoredSections.push(AGENT_SCRATCH_RULE);
  }

  // Tier-specific content — tier 0 pointer is authored; tier 1/2 embeds
  // are verbatim and therefore land in `embeddedSections`.
  //
  // When the caller sets `skipCleoInjectionEmbed` (harness already has
  // CLEO-INJECTION.md loaded), the ~9KB embed is replaced by a one-line
  // pointer. The pointer is authored content (no risk of `{{TOKEN}}`
  // false-positives), so it goes into `authoredSections`.
  const shouldDedupInjection = input.skipCleoInjectionEmbed === true;
  if (tier === 0) {
    authoredSections.push(buildTier0ProtocolPointer());
  } else if (tier === 1) {
    if (shouldDedupInjection) {
      authoredSections.push(buildTier1InjectionPointer());
    } else {
      embeddedSections.push(buildTier1InjectionEmbed(isLead));
    }
    // Tier-1 lead spawns get role-selected ct-lead + ct-orchestrator sections (T15670).
    if (isLead) {
      embeddedSections.push(buildTierSkillExcerpts(1, 'lead', input.projectRoot));
    }
  } else {
    // tier 2
    if (shouldDedupInjection) {
      authoredSections.push(buildTier1InjectionPointer());
    } else {
      embeddedSections.push(buildTier1InjectionEmbed());
    }
    const referenceEmbed = buildTier2ReferenceEmbed();
    if (referenceEmbed) embeddedSections.push(referenceEmbed);
    embeddedSections.push(
      buildTierSkillExcerpts(2, input.role ?? 'orchestrator', input.projectRoot),
    );
    // The anti-patterns block is authored by us, so keep its tokens subject
    // to resolution (currently there are none — but structurally it belongs
    // with authored content).
    authoredSections.push(buildAntiPatternBlock());
  }

  const authored = authoredSections.join('\n\n');
  const { resolved, unresolved } = resolvePromptTokens(authored, tokens);

  if (input.workerPolicy) {
    embeddedSections.push(buildProjectWorkerPolicyBlock(input.workerPolicy));
  }
  const embedded = embeddedSections.join('\n\n');
  const finalPrompt = embedded ? `${resolved}\n\n${embedded}` : resolved;

  return {
    prompt: finalPrompt,
    tier,
    protocol,
    unresolvedTokens: unresolved,
    tokens,
  };
}

/**
 * Resolve `{{TOKEN}}` placeholders in a prompt string.
 *
 * Unknown tokens are left as-is and reported via `unresolved`. `@path.md`
 * references are checked separately — if the file exists on disk the
 * reference is considered resolved; otherwise it is reported.
 *
 * Exported for reuse and testing.
 */
export function resolvePromptTokens(
  prompt: string,
  context: Record<string, string>,
): { resolved: string; unresolved: string[] } {
  const unresolved: string[] = [];

  // {{TOKEN}} substitution
  const resolved = prompt.replace(/\{\{([A-Z_]+)\}\}/g, (full, token: string) => {
    if (context[token] !== undefined) return context[token] ?? '';
    unresolved.push(token);
    return full;
  });

  // @path.md file references — verify existence
  const refRegex = /@([a-zA-Z0-9_./~-]+\.md)/g;
  for (const match of resolved.matchAll(refRegex)) {
    const ref = match[1];
    if (!ref) continue;
    // Reserved references that are valid template placeholders — do not flag
    if (ref.startsWith('~/') || ref.startsWith('./') || ref.startsWith('../')) continue;
    // We don't have cwd context here to resolve relative paths; keep conservative
    // and do not flag relative refs. Only flag absolute refs that are clearly
    // missing.
    if (ref.startsWith('/') && !existsSync(ref)) {
      unresolved.push(`@${ref}`);
    }
  }

  return { resolved, unresolved };
}

/**
 * Slugify a title into a URL-safe topic slug.
 *
 * Delegates normalization to {@link ../docs/slug-normalize.normalizeSlug}
 * (T11180 SSoT), then truncates to 60 characters for filesystem safety.
 * The truncation is topic-specific and NOT part of the canonical doc-slug
 * normalization — document slugs have no length cap.
 *
 * Exported for reuse by the orchestrate engine (spawn filename generation).
 */
export function slugify(title: string): string {
  return normalizeSlug(title).slice(0, 60);
}
