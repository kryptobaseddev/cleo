/**
 * Evidence-based gate validation (ADR-051 / T832).
 *
 * Parses and validates evidence atoms for `cleo verify`. Each atom is checked
 * against the filesystem, git, structured test-run JSON output (vitest /
 * pytest / cargo-nextest etc.), or a project-resolved toolchain exit code.
 * Soft evidence (`url:`, `note:`) is accepted without validation.
 *
 * Tool resolution is project-agnostic per T1534 / ADR-061:
 *   - {@link resolveToolCommand} maps `tool:<name>` to a runnable command
 *     using `.cleo/project-context.json` and per-`primaryType` fallbacks.
 *   - {@link runToolCached} memoises results per
 *     `(canonical, cmd, args, treeHash, envFingerprint, resourceEnv)` (the
 *     heap and worker limits the run gets, T12989) and serialises
 *     concurrent identical runs via a cross-process lock,
 *     preventing the resource thrash observed when multiple `cleo verify`
 *     invocations spawned full toolchains in parallel.
 *
 * @task T832
 * @task T1534
 * @adr ADR-051
 * @adr ADR-061
 */

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path';

import type {
  EvidenceAtom,
  EvidenceMergeAnchor,
  EvidenceValidationContext,
  GateEvidence,
  HeavyToolResourcePlan,
  EvidenceAtomInput as ParsedEvidenceAtom,
  Task,
  VerificationGate,
} from '@cleocode/contracts';
import {
  EvidenceParseError,
  GATE_EVIDENCE_REQUIREMENTS,
  type GateProfileName,
  PROFILE_GATE_EVIDENCE,
  parseEvidenceString,
  validateEvidenceForGate,
} from '@cleocode/contracts/evidence-atom-schema.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { boundedExecOptions, execQuerySync } from '@cleocode/paths';
import { CleoError } from '../errors.js';
import {
  brokenWorkTreeReason,
  describeUnusableEvidenceGitRoot,
  discoveryEnv,
  E_EVIDENCE_GIT_ROOT,
  findNestedGitWorkTrees,
  findWorkTreeContainingCommit,
  gitToplevel,
  isGitWorkTree,
  resolveDeclaredEvidenceGitRoot,
} from '../git/work-tree.js';
import { pushWarning } from '../output.js';
import { getEffectiveHead } from '../worktree/effective-head.js';
import type { AffectedTestRun } from './affected-packages.js';
import type { ChangeSetDeps } from './change-set.js';
import type { ViewComponentPr } from './component-pr.js';
import { loadRecordedProjectRoots, rebaseLegacyEvidencePath } from './evidence-paths.js';
import { HEAVY_HEAP_ENV, HEAVY_WORKERS_ENV, isHeavyTool } from './heavy-tool-env.js';
import { DISABLE_ENV, describeMemoryLimit } from './heavy-tool-limit.js';
import { qaRunUnionGapReason, typecheckCoverageGap } from './qa-run-binding.js';
import {
  computeCommitRevalidationKey,
  readCommitRevalidationEntry,
  writeCommitRevalidationEntry,
} from './revalidation-cache.js';
import type { ReviewDeps } from './review-verdict.js';
import {
  present,
  readTestReport,
  TEST_RUN_SHAPE_HINT,
  type TestRunCounts,
  type TestRunReportJson,
} from './test-report-counts.js';
import {
  bindTestRunReport,
  configSchemaCompositionGap,
  coveredTestFiles,
  TEST_RUN_MAX_RECORDED_FILES,
} from './test-run-binding.js';
import {
  captureHead,
  captureTree,
  resolveSpawnTimeoutMs,
  runToolCached,
  type ToolRunResult,
} from './tool-cache.js';
import {
  CANONICAL_TOOLS,
  type CanonicalTool,
  canonicalToolName,
  listValidToolNames,
  resolveToolCommand,
} from './tool-resolver.js';
import { detectStaticVacuity, probeTscFileCount, VACUOUS_TOOL_FIX } from './tool-vacuity.js';
import {
  classifyEvidenceTask,
  dataReceiptRoute,
  declaredEvidenceKind,
  evidenceProfileOf,
  gateProfileOf,
  ignoredProfileReason,
  implementedCodeEvidence,
  isDocumentArtifact,
  isDocumentEvidencePath,
} from './verification-policy.js';

/**
 * Valid tool names recognised by the `tool:<name>` evidence atom.
 *
 * Sourced from {@link listValidToolNames} so canonical names + every legacy
 * alias resolve identically. Use {@link isValidToolName} or pass to
 * {@link resolveToolCommand} directly — direct array indexing is no longer
 * the canonical path (post-T1534).
 *
 * @task T832
 * @task T1534
 */
export const VALID_TOOLS: readonly string[] = Object.freeze(listValidToolNames());

/**
 * Type of a supported evidence tool. Post-T1534, this is widened to every
 * canonical tool name plus every alias accepted by {@link resolveToolCommand}.
 *
 * Existing callers that assigned `'pnpm-test' | 'biome' | ...` continue to
 * compile because those literal types remain assignable to `string`.
 *
 * @task T832
 * @task T1534
 */
export type EvidenceTool = CanonicalTool | string;

/**
 * Test whether a string is a recognised tool name (canonical or alias).
 *
 * @task T1534
 */
export function isValidToolName(name: string): boolean {
  return VALID_TOOLS.includes(name);
}

/**
 * @deprecated Since T1534 — tool commands are resolved per-project from
 * `.cleo/project-context.json` via {@link resolveToolCommand}. This export
 * is retained as an empty record for back-compat with downstream callers
 * that destructured the legacy table; new code MUST call the resolver.
 *
 * @task T1534
 */
export const TOOL_COMMANDS: Record<string, { cmd: string; args: string[] }> = Object.freeze({});

/**
 * Minimum evidence required for each verification gate.
 *
 * - A single atom kind means at least one atom of that kind MUST be present.
 * - A tuple of kinds means all listed kinds MUST be present.
 * - Alternatives are modeled as separate sets — if ANY set is satisfied the
 *   evidence is accepted.
 *
 * **Source of truth (T10337):** the underlying spec now lives in
 * {@link GATE_EVIDENCE_REQUIREMENTS} in `@cleocode/contracts`. This export
 * is the legacy projection — `Record<gate, kind[][]>` — kept for back-
 * compat with consumers that hard-coded the nested-array shape. New code
 * SHOULD use {@link validateEvidenceForGate} from `@cleocode/contracts`
 * directly.
 *
 * @task T832
 * @task T1515
 * @task T10337
 * @adr ADR-051 §2.3
 */
export const GATE_EVIDENCE_MINIMUMS: Record<VerificationGate, EvidenceAtom['kind'][][]> =
  Object.freeze(
    Object.fromEntries(
      (
        Object.entries(GATE_EVIDENCE_REQUIREMENTS) as Array<
          [VerificationGate, { oneOf: ReadonlyArray<ReadonlyArray<ParsedEvidenceAtom['kind']>> }]
        >
      ).map(([gate, spec]) => [gate, spec.oneOf.map((set) => [...set])] as const),
    ),
  ) as Record<VerificationGate, EvidenceAtom['kind'][][]>;

/**
 * Minimum LOC reduction percentage required when the `engine-migration` label
 * is present on a task.
 *
 * Tasks claiming to migrate an engine MUST demonstrate a measurable reduction
 * in lines of code to prevent structural-only migrations (T1604).
 *
 * @task T1604
 */
export const ENGINE_MIGRATION_MIN_REDUCTION_PCT = 10;

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Result of parsing a raw evidence string into structured atoms.
 *
 * @task T832
 */
export interface ParsedEvidence {
  atoms: ParsedAtom[];
}

/**
 * An atom that has been parsed from the CLI syntax but not yet validated
 * against filesystem / git / tools.
 *
 * @task T832
 */
export type ParsedAtom =
  | { kind: 'commit'; sha: string }
  | { kind: 'files'; paths: string[] }
  | { kind: 'test-run'; path: string }
  | { kind: 'qa-run'; path: string }
  | { kind: 'tool'; tool: string }
  | { kind: 'url'; url: string }
  | { kind: 'note'; note: string }
  | { kind: 'loc-drop'; fromLines: number; toLines: number }
  | { kind: 'callsite-coverage'; symbolName: string; relativeSourcePath: string }
  | {
      /**
       * Decision atom — a brain_decisions row that IS the canonical artifact
       * for a decision-only task. Satisfies the `implemented` gate when combined
       * with `files:` pointing to a research note.
       *
       * @task T1875
       */
      kind: 'decision';
      /** Decision ID from `brain_decisions.id` (e.g. `"D-arch-001"`). */
      decisionId: string;
    }
  | {
      /**
       * Pull-request atom — references a GitHub PR by number. Validation
       * resolves the PR via `gh pr view` and checks state=MERGED plus
       * all required-workflow checks green. This provides provenance;
       * task criteria, artifacts, testing and review require separate proof.
       *
       * @task T9764
       * @task T9838
       */
      kind: 'pr';
      /** PR number (positive integer); the integration PR in `pr:<c>@<i>`. */
      prNumber: number;
      /** Component PR the integration PR landed (`pr:<component>@<integration>`, T12671). */
      componentPrNumber?: number;
      /** `pr:<owner>/<repo>#<n>`: the lowercased repository the number belongs to (T13912). */
      repo?: string;
    }
  | {
      /**
       * Merge-commit CI atom — required checks green on a merged PR's merge
       * commit (D11149). Accepted only with `evidence.ciSatisfies`.
       *
       * @task T12634
       */
      kind: 'ci';
      /** PR number (positive integer); the integration PR in `ci:<c>@<i>`. */
      prNumber: number;
      /** Component PR the integration PR landed (`ci:<component>@<integration>`, T12671). */
      componentPrNumber?: number;
      /** `ci:<owner>/<repo>#<n>`: the lowercased repository the number belongs to (T13912). */
      repo?: string;
    }
  | {
      /**
       * A green repeat-run.yml run (T14149): `ci-run:<runId>`. Links criteria
       * that need a heavy or repeated run; never `testsPassed` on its own. A
       * default-branch push run of a changed workflow (T14927) satisfies
       * `testsPassed` for a workflow-only change.
       */
      kind: 'ci-run';
      runId: number;
    }
  | {
      /**
       * Probed deployment (T14083): `deploy:<provider>/<deploymentId>@<sha>|<probe-url>`.
       * Accepted only for the gates in `evidence.deploySatisfies`.
       */
      kind: 'deploy';
      provider: string;
      deploymentId: string;
      sha: string;
      probeUrl: string;
    }
  | {
      /**
       * Cross-task AC-binding atom — references an acceptance criterion on
       * another task in the same Saga (or root Epic when no Saga). The atom
       * carries either the canonical UUIDv4 (`targetAcId`) OR the positional
       * alias (`targetAcAlias`) — never both, never neither. Optional
       * `versionPin` captures the target AC's `updated_at` at mint time.
       *
       * This entry covers PARSING ONLY (T10506); the 5-check validator
       * semantics (target exists, target not terminal, AC exists, same-saga
       * scope) ship in T10507. See ADR-079-r2 §2.1 for the ABNF and §2.4
       * for the runtime validator contract.
       *
       * @task T10506
       * @adr ADR-079-r2
       */
      kind: 'satisfies';
      /** Target task ID — `T<1-7 digits>` per ADR-079-r2 §2.1. */
      targetTaskId: string;
      /** Lowercase UUIDv4 — populated for canonical form; undefined for alias form. */
      targetAcId?: string;
      /** `AC<1-4 digits>` alias — populated for alias form; undefined for UUID form. */
      targetAcAlias?: string;
      /** Optional `@<YYYYMMDDhhmmss>` pin captured at mint time. */
      versionPin?: string;
    };

/**
 * Parse the CLI `--evidence` string into structured atoms.
 *
 * Syntax:
 *   evidence-list := atom ';' atom ';' ...
 *   atom          := kind ':' payload
 *   payload for files: comma-separated paths
 *   payload for everything else: opaque string until next ';'
 *
 * Delegates the syntactic parse to
 * {@link parseEvidenceString} in `@cleocode/contracts` (T10337) and wraps the
 * `EvidenceParseError` in the legacy `CleoError(VALIDATION_ERROR, ...)`
 * envelope so existing CLI surfaces continue to receive the expected exit
 * code and `fix:` hint.
 *
 * @param raw - Raw CLI string from `--evidence`
 * @returns Parsed atoms ready for {@link validateAtom}
 * @throws CleoError(VALIDATION_ERROR) for malformed input
 *
 * @example
 * ```ts
 * parseEvidence('commit:abc123;files:a.ts,b.ts;tool:biome');
 * // => { atoms: [{kind:'commit',sha:'abc123'}, ...] }
 * ```
 *
 * @task T832
 * @task T10337
 */
export function parseEvidence(raw: string): ParsedEvidence {
  try {
    const atoms = parseEvidenceString(raw);
    return { atoms: atoms as ParsedAtom[] };
  } catch (err) {
    if (err instanceof EvidenceParseError) {
      throw new CleoError(ExitCode.VALIDATION_ERROR, err.message, { fix: err.fix });
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Validators
// ---------------------------------------------------------------------------

/**
 * Result of validating one atom — success carries the validated form
 * (with sha256 / exit codes populated), failure carries a human-readable
 * reason string.
 *
 * @task T832
 */
export type AtomValidation =
  | { ok: true; atom: EvidenceAtom }
  | {
      ok: false;
      reason: string;
      codeName: string;
      /** T14831: each refused required-check evaluation's status, for a ci:/pr: atom. */
      checksStatus?: readonly ('missing' | 'pending' | 'failed')[];
    };

/**
 * The two roots an evidence atom may be about, named so an arm cannot inherit
 * the wrong one.
 *
 * gh#1365 was fixed once by threading a single `executionRoot` parameter, and
 * the fix reached two of the switch's arms. The reason a single parameter could
 * not close it is that **"root" is one word for two things**: the tree the
 * evidence is ABOUT, and the store CLEO keeps its own records in. A parameter
 * called `root` relocates that ambiguity into a signature rather than removing
 * it, so the next arm silently picks whichever the author had in mind.
 *
 * With both fields named, every arm DECLARES what it is about by which field it
 * reads. `decision:` reading {@link storeRoot} is self-documenting rather than
 * an exception needing a comment; `pr:` reading both is obviously correct
 * rather than obviously odd; and a new arm cannot inherit a default, because
 * there is no default.
 *
 * The rule, stated once: **use the root that matches what the atom is about.**
 * Evidence about the repository under test → {@link executionRoot}. Evidence
 * about CLEO's own records → {@link storeRoot}.
 *
 * @task T12238 (gh#1365)
 */
/**
 * Repo paths a task's change touches, for judging a `ci-run:` test file's
 * relevance (T14149): its declared files and the files its recorded
 * `implemented` evidence names (`files:` paths and `pr:` changed paths).
 */
function taskChangePaths(context: EvidenceValidationContext): string[] {
  const implemented = context.task.verification?.evidence?.implemented?.atoms ?? [];
  return [
    ...new Set([
      ...(context.task.files ?? []),
      ...implemented.flatMap((atom) =>
        atom.kind === 'files'
          ? atom.files.map((file) => file.path)
          : atom.kind === 'pr'
            ? (atom.changedPaths ?? [])
            : [],
      ),
    ]),
  ].map(normalizeEvidencePath);
}

/**
 * The paths the task's recorded `implemented` commits and PRs actually
 * changed (T14927): each `commit:`'s diff read from git, each `pr:`'s
 * changed paths as GitHub reported them at verify time. Null when no commit
 * or PR is recorded, or one cannot be read, so a caller never judges a change
 * from the declared files alone.
 *
 * @param context - The task the evidence is verified for.
 * @param executionRoot - The repository the commits live in.
 * @returns The changed paths (sorted, unique), or null.
 * @task T14927
 */
export async function implementedDiffPaths(
  context: EvidenceValidationContext,
  executionRoot: string,
): Promise<string[] | null> {
  const atoms = (context.task.verification?.evidence?.implemented?.atoms ?? []).filter(
    (atom) => atom.kind === 'commit' || atom.kind === 'pr',
  );
  if (atoms.length === 0) return null;
  const paths: string[] = [];
  for (const atom of atoms) {
    if (atom.kind === 'pr') {
      if (!atom.changedPaths?.length) return null;
      paths.push(...atom.changedPaths);
    } else if (atom.kind === 'commit') {
      const files = await commitFilesOrNull(atom.sha, executionRoot);
      if (files === null) return null;
      paths.push(...files);
    }
  }
  return [...new Set(paths.map(normalizeEvidencePath))].sort();
}

/**
 * Why a recorded push-run `ci-run:` no longer stands at `cleo complete`
 * (T14927), or null. The run was judged against the diff of the implemented
 * work at verify time (`changedPaths`); `implemented` may have been
 * re-recorded since with more commits. The diff is re-derived, and a push run
 * stands only while it is still exactly the workflow-only change it recorded.
 *
 * @param context - The task the gate belongs to (its current implemented evidence).
 * @param atoms - The gate's atoms.
 * @param executionRoot - The repository the implemented commits live in.
 * @returns The refusal, or null.
 * @task T14927
 */
export async function pushRunDiffDriftReason(
  context: EvidenceValidationContext,
  atoms: readonly EvidenceAtom[],
  executionRoot: string,
): Promise<string | null> {
  const runs = atoms.flatMap((a) => (a.kind === 'ci-run' && a.event === 'push' ? [a] : []));
  if (runs.length === 0) return null;
  const now = await implementedDiffPaths(context, executionRoot);
  for (const run of runs) {
    const recorded = [...(run.changedPaths ?? [])].sort();
    if (now !== null && now.length === recorded.length && now.every((p, i) => p === recorded[i]))
      continue;
    const { WORKFLOW_FILE } = await import('../release/ci-run-evidence.js');
    const extra = (now ?? []).filter((p) => !WORKFLOW_FILE.test(p));
    return (
      `ci-run:${run.runId} was judged against an implemented diff of ${recorded.join(', ') || 'nothing'}, ` +
      `but ${context.task.id}'s implemented evidence now ${
        now === null
          ? 'names no commit or PR git can read'
          : `changes ${now.slice(0, 5).join(', ')}${now.length > 5 ? ', …' : ''}`
      }${extra.length > 0 ? ', which is not workflow-only' : ''}. Re-verify testsPassed for the current change.`
    );
  }
  return null;
}

export interface EvidenceRoots {
  /**
   * Where CLEO keeps its own state — `.cleo/`, the BRAIN db, project context,
   * the evidence caches. NOT necessarily a git repository.
   */
  readonly storeRoot: string;
  /**
   * The repository the evidence is about. Differs from {@link storeRoot}
   * whenever the CLEO root is a parent of, or a worktree sibling of, the git
   * checkout — which is this fleet's normal multi-project layout.
   */
  readonly executionRoot: string;
}

/**
 * Validate a single parsed atom against the filesystem / git / tools.
 *
 * @param parsed - Parsed atom from {@link parseEvidence}
 * @param projectRoot - Absolute path to project root (for resolving files, git)
 * @param taskId - Optional CLEO task ID. When provided, enables branch-scope
 *   check (T9178), content-intersect check (T9245), worktree-aware HEAD
 *   resolution (T-WT-3), and git-show file fallback for branch-only files
 *   (T11959).
 * @param siblingCommitSha - Optional sha of a sibling `commit:` atom from the
 *   same evidence string. When provided, `files:` paths are resolved against
 *   that commit's tree FIRST (T12107 / gh#1195) before falling back to the
 *   worktree and git refs — covers a merged commit whose files are not yet
 *   present in the local checkout.
 * @param context - Current task, gate and acceptance criteria used to validate scoped proof.
 * @returns Validation outcome with canonicalised form on success
 * @example
 * ```ts
 * const result = await validateAtom(parsedAtom, projectRoot, task.id, undefined, context);
 * ```
 *
 * @task T832
 * @task T11959
 * @task T12107
 * @adr ADR-051 §3
 */
export async function validateAtom(
  parsed: ParsedAtom,
  projectRoot: string,
  /** T9178: When provided, validates commit is on task/<taskId> branch. */
  taskId?: string,
  /** T12107: sha of a sibling `commit:` atom in the same evidence string. */
  siblingCommitSha?: string,
  context?: EvidenceValidationContext,
): Promise<AtomValidation> {
  if (parsed.kind === 'pr' && (!Number.isInteger(parsed.prNumber) || parsed.prNumber <= 0)) {
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INVALID',
      reason: 'PR number must be a positive integer.',
    };
  }
  // gh#1365: resolve the tree under test ONCE, here, and pass it down as a
  // required parameter. Resolving inside each validator would centralise the
  // logic but still let two of them resolve independently and drift — which is
  // exactly how gh#1419 happened (a revalidation key derived from one root
  // while the validation answered about another). A required parameter makes
  // that divergence unrepresentable rather than merely discouraged.
  // T12308: hand the resolver the SHA this evidence is about so a CLEO root
  // that parents several repositories resolves itself. `files:` atoms carry no
  // SHA of their own, so the sibling `commit:`/`pr:` anchor supplies it — the
  // same anchor `validateFiles` already uses to read bytes at that commit.
  // T12848: with several `pr:` atoms each path is anchored at the merge of
  // the PR that changed it, never at whichever PR happened to validate first.
  const artifactPrs = context?.artifactPrs?.length ? context.artifactPrs : undefined;
  const anchorFor = (path: string): string | undefined =>
    artifactPrs
      ? prMergeCommitForPath(artifactPrs, path)
      : (context?.artifactCommitSha ?? siblingCommitSha);
  const filesAnchor = parsed.kind === 'files' ? anchorFor(parsed.paths[0] ?? '') : undefined;
  const executionRootHints: EvidenceExecutionRootHints = {
    ...(parsed.kind === 'commit' ? { commitSha: parsed.sha } : {}),
    ...(filesAnchor !== undefined ? { commitSha: filesAnchor } : {}),
  };
  const roots: EvidenceRoots = {
    storeRoot: projectRoot,
    executionRoot: resolveEvidenceExecutionRoot(projectRoot, undefined, executionRootHints),
  };
  // T13912: `pr:<owner>/<repo>#<n>` names the repository the number belongs
  // to; it must be the evidence git root's origin, never another repo's PR #n.
  if ((parsed.kind === 'pr' || parsed.kind === 'ci') && parsed.repo !== undefined) {
    const { originRepoSlug } = await import('../release/pr-evidence.js');
    const origin = originRepoSlug(roots.executionRoot);
    if (origin !== parsed.repo) {
      return {
        ok: false,
        codeName: 'E_EVIDENCE_INVALID',
        reason:
          `${parsed.kind}:${parsed.repo}#${parsed.prNumber} names ${parsed.repo}, but the evidence ` +
          `git root (${roots.executionRoot}) has origin ${origin ?? 'none on GitHub'}. Run it from ` +
          "that repository's checkout, or declare it with CLEO_EVIDENCE_GIT_ROOT / evidence.gitRoot.",
      };
    }
    const { repo, ...bare } = parsed;
    const named = await validateAtom(bare, projectRoot, taskId, siblingCommitSha, context);
    if (named.ok && (named.atom.kind === 'pr' || named.atom.kind === 'ci')) {
      return { ...named, atom: { ...named.atom, repo } };
    }
    return named;
  }
  switch (parsed.kind) {
    case 'commit':
      return validateCommit(parsed.sha, roots, taskId);
    case 'files': {
      const result = await validateFiles(
        parsed.paths,
        roots,
        taskId,
        anchorFor,
        Boolean(artifactPrs ?? context?.artifactCommitSha),
        (path) =>
          artifactPrs?.find((pr) =>
            pr.deletedPaths?.some(
              (deleted) => normalizeEvidencePath(deleted) === normalizeEvidencePath(path),
            ),
          ),
      );
      if (!result.ok || result.atom.kind !== 'files' || (artifactPrs?.length ?? 0) < 2)
        return result;
      return {
        ok: true,
        atom: await creditCarriedHunks(result.atom, artifactPrs ?? [], roots.executionRoot),
      };
    }
    case 'test-run':
      return validateTestRun(
        parsed.path,
        roots,
        taskId ?? context?.task.id,
        context?.testRunPaths ?? [],
      );
    case 'qa-run':
      return validateQaRun(parsed.path, roots, taskId ?? context?.task.id);
    case 'tool':
      return validateTool(parsed.tool, roots, context, siblingCommitSha);
    case 'url':
      return validateUrl(parsed.url);
    case 'note':
      return validateNote(parsed.note);
    case 'loc-drop':
      return validateLocDrop(parsed.fromLines, parsed.toLines);
    case 'callsite-coverage':
      // gh#1365 (T12238): `rg` searches the SOURCE tree. Resolved from the
      // store root it searched the wrong directory and reported a symbol
      // UNCOVERED when it was covered — a false negative, which fails closed
      // and looks like diligence, so it would have been chased as a real gap.
      return validateCallsiteCoverage(parsed.symbolName, parsed.relativeSourcePath, roots);
    case 'decision':
      // storeRoot is CORRECT here and must stay: a decision lives in the BRAIN
      // db, which is CLEO's own record, not the repository's.
      return validateDecision(parsed.decisionId, roots);
    case 'pr':
      return validatePrAtom(parsed.prNumber, roots, context, parsed.componentPrNumber);
    case 'ci': {
      // T12634 (D11149): `gh` runs in the repo (executionRoot); the opt-in,
      // required-check list and PR cache are CLEO's own records (storeRoot).
      const { resolveCiEvidenceAtom } = await import('../release/ci-evidence.js');
      const { loadProjectContext } = await import('../agents/variable-substitution.js');
      const ctx = loadProjectContext(roots.storeRoot);
      const result = await resolveCiEvidenceAtom(parsed.prNumber, roots, {
        projectContext: ctx.loaded ? ctx.context : null,
        ...(context ? { context } : {}),
        ...(parsed.componentPrNumber !== undefined
          ? { componentPrNumber: parsed.componentPrNumber }
          : {}),
        ...(context?.readOnly ? { readOnly: true } : {}),
      });
      return result.ok
        ? { ok: true, atom: result.atom }
        : {
            ok: false,
            reason: result.reason,
            codeName: result.codeName,
            ...(result.checksStatus ? { checksStatus: result.checksStatus } : {}),
          };
    }
    case 'ci-run': {
      // T14149: a repeat-run.yml run, read from GitHub in the repository. Its
      // test file must be one the task changed or one a linked criterion names.
      const owner = taskId ?? context?.task.id;
      if (owner === undefined || context === undefined)
        return {
          ok: false,
          reason: 'ci-run evidence needs the task context to judge which test file is relevant',
          codeName: 'E_EVIDENCE_INVALID',
        };
      const { resolveCiRunEvidenceAtom } = await import('../release/ci-run-evidence.js');
      const result = await resolveCiRunEvidenceAtom(parsed.runId, roots, {
        taskId: owner,
        changedPaths: taskChangePaths(context),
        committedPaths: await implementedDiffPaths(context, roots.executionRoot),
        criteriaTexts: (context.creditedCriteria ?? []).map((criterion) => criterion.text),
      });
      return result.ok
        ? { ok: true, atom: result.atom }
        : { ok: false, reason: result.reason, codeName: result.codeName };
    }
    case 'deploy': {
      // T14083: the project context is CLEO's own record (storeRoot); the
      // deployed commit is resolved in the repository (executionRoot).
      const { resolveDeployEvidenceAtom } = await import('../release/deploy-evidence.js');
      const { loadProjectContext } = await import('../agents/variable-substitution.js');
      const ctx = loadProjectContext(roots.storeRoot);
      const owner = taskId ?? context?.task.id;
      const result = await resolveDeployEvidenceAtom(parsed, roots, {
        projectContext: ctx.loaded ? ctx.context : null,
        ...(owner !== undefined ? { taskId: owner } : {}),
      });
      return result.ok
        ? { ok: true, atom: result.atom }
        : { ok: false, reason: result.reason, codeName: result.codeName };
    }
    case 'satisfies': {
      // ADR-079-r2: 5-check validator pipeline shipped by T10507.
      // Delegates to the dedicated validator module to keep the dispatch
      // switch focused. The 5 checks run IN ORDER, first-failure-wins
      // (see `lifecycle/verification/satisfies-validator.ts` for the
      // detailed contract).
      const { validateSatisfiesAtom } = await import(
        '../lifecycle/verification/satisfies-validator.js'
      );
      const result = await validateSatisfiesAtom(
        {
          kind: 'satisfies',
          targetTaskId: parsed.targetTaskId,
          targetAcId: parsed.targetAcId,
          targetAcAlias: parsed.targetAcAlias,
          versionPin: parsed.versionPin,
        },
        taskId,
        // A task/AC lookup is CLEO's own record — storeRoot.
        roots.storeRoot,
      );
      if (!result.ok) {
        return { ok: false, reason: result.reason, codeName: result.codeName };
      }
      return { ok: true, atom: result.atom };
    }
    default: {
      // Exhaustiveness check — never reachable if ParsedAtom is complete.
      return { ok: false, reason: `Unknown parsed atom`, codeName: 'E_EVIDENCE_INVALID' };
    }
  }
}

/**
 * T9178: Validates commit is on task branch when taskId provided.
 *
 * T9245: ALSO validates commit's diff intersects the task's acceptance-criteria
 * file list. Closes the content-mismatch loophole proven 2026-05-12: a worker
 * could pass `--evidence commit:<sha>` with a SHA that touched zero AC files
 * because validateCommit only ever checked SHA reachability. 13 mis-completed
 * tasks across the 2026-05-11 campaign exploited this. Audit:
 * `.cleo/rcasd/campaign-validation-2026-05-12/SYNTHESIS.md`.
 *
 * ## Worktree-aware HEAD resolution (T-WT-1 / T-WT-3)
 *
 * The original `--is-ancestor <sha> HEAD` check used the literal `HEAD` in the
 * context of `projectRoot`. When `projectRoot` resolves to the main repo root
 * (e.g., because `CLEO_WORKTREE_ROOT` is absent from the subprocess env),
 * `HEAD` points to the main branch tip. A commit on `task/<taskId>` — the
 * standard IVTR deliverable — is NOT an ancestor of the main branch tip until
 * the PR is merged, causing Bug A false failures (see ADR-051-worktree-extension
 * §Bugs).
 *
 * Fix (T-WT-3): The ancestry check uses `getEffectiveHead(projectRoot, taskId)`
 * which returns `"task/<taskId>"` when that branch exists as a git ref, and
 * `"HEAD"` otherwise. This is env-var-independent: it does not rely on the
 * AsyncLocalStorage worktree scope (ADR-041 §D3) being active. When `taskId` is
 * absent, `getEffectiveHead` returns `"HEAD"` and behavior is unchanged.
 *
 * Content-intersect skips when:
 *   - taskId is not provided (legacy call sites)
 *   - task cannot be loaded (best-effort tolerance — do not break verify)
 *   - task.kind ∈ {research, spike} (no code change expected)
 *   - the task declares no AC file paths at all (neither task.files nor
 *     parseable path tokens in task.acceptance strings) — see
 *     {@link extractTaskAcFiles}
 *
 * @param sha - Commit SHA to validate (7-40 hex chars).
 * @param projectRoot - Absolute path used as cwd for git operations. May be
 *   the main repo root or a git worktree path — git resolves commits from
 *   either because they share the object store.
 * @param taskId - Optional CLEO task ID. When provided, triggers branch-scope
 *   check (T9178), content-intersect check (T9245), and worktree-aware HEAD
 *   resolution via {@link getEffectiveHead} (T-WT-1).
 *
 * @task T9178
 * @task T9245
 * @task T-WT-1
 * @task T-WT-3
 * @adr ADR-051
 * @adr ADR-051-worktree-extension
 */

/**
 * Default integration branches checked for `commit:` evidence-atom
 * reachability when task-branch ancestry fails.
 *
 * @task T12028 (gh#1116)
 */
const INTEGRATION_BRANCHES: readonly string[] = Object.freeze([
  'main',
  'master',
  'develop',
  'development',
]);

/**
 * Env var that overrides {@link INTEGRATION_BRANCHES}.
 * Format: comma-separated branch names.
 *
 * @task T12028 (gh#1116)
 */
const INTEGRATION_BRANCHES_ENV_VAR = 'CLEO_INTEGRATION_BRANCHES';

/**
 * Resolve integration branches for `commit:` evidence-atom reachability.
 *
 * Precedence (most specific wins):
 * 1. {@link INTEGRATION_BRANCHES_ENV_VAR} env var — CI/operator override.
 * 2. `.cleo/project-context.json` `release.integrationBranches` — per-project config.
 * 3. {@link INTEGRATION_BRANCHES} default (`main`, `master`, `develop`,
 *    `development`).
 *
 * @task T12028 (gh#1116)
 */
function resolveIntegrationBranches(
  env: NodeJS.ProcessEnv,
  projectContext: Record<string, unknown> | null,
): string[] {
  const raw = env[INTEGRATION_BRANCHES_ENV_VAR];
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  if (typeof projectContext === 'object' && projectContext !== null) {
    const release = (projectContext as Record<string, unknown>).release;
    if (typeof release === 'object' && release !== null) {
      const declared = (release as Record<string, unknown>).integrationBranches;
      if (Array.isArray(declared)) {
        const branches = declared
          .filter((s): s is string => typeof s === 'string')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        if (branches.length > 0) return branches;
      }
    }
  }
  return [...INTEGRATION_BRANCHES];
}

/**
 * Find a local or origin-tracking integration branch that contains a commit.
 *
 * Checking the remote-tracking ref preserves verification after a merged local
 * integration branch has been cleaned up.
 *
 * @param executionRoot - The repo the evidence is about, never the store root.
 */
async function findReachableIntegrationBranch(
  sha: string,
  branches: readonly string[],
  executionRoot: string,
): Promise<string | null> {
  for (const branch of branches) {
    const refs = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`];
    for (const ref of refs) {
      const exists = await runCommand('git', ['rev-parse', '--verify', ref], executionRoot);
      if (exists.exitCode !== 0) continue;
      const reachable = await runCommand(
        'git',
        ['merge-base', '--is-ancestor', sha, ref],
        executionRoot,
      );
      if (reachable.exitCode === 0) return branch;
    }
  }
  return null;
}

async function validateCommit(
  sha: string,
  roots: EvidenceRoots,
  taskId?: string,
): Promise<AtomValidation> {
  const { storeRoot: projectRoot, executionRoot } = roots;
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
    return {
      ok: false,
      reason: `Invalid SHA format: "${sha}" (expected 7-40 hex chars)`,
      codeName: 'E_EVIDENCE_INVALID',
    };
  }
  // gh#1462: without a work tree every git call below fails, and the first one
  // (`cat-file`) reported it as "Commit not found in repository" — which says
  // the commit is absent, not that git never ran in a repository at all. Same
  // distinction `pr:` needs, so it fails the same way.
  if (!isGitWorkTree(executionRoot)) {
    return {
      ok: false,
      reason: describeUnusableEvidenceGitRoot(projectRoot, executionRoot),
      codeName: E_EVIDENCE_GIT_ROOT,
    };
  }
  const exists = await runCommand('git', ['cat-file', '-e', `${sha}^{commit}`], executionRoot);
  if (exists.exitCode !== 0) {
    return {
      ok: false,
      reason: `Commit not found in repository: ${sha}`,
      codeName: 'E_EVIDENCE_INVALID',
    };
  }
  // T-WT-3: resolve effective HEAD — uses task/<taskId> branch when it exists,
  // falls back to "HEAD" when taskId is absent or the branch does not yet exist.
  // This is env-var-independent: it does not rely on CLEO_WORKTREE_ROOT / ALS.
  const effectiveHead = await getEffectiveHead(executionRoot, taskId);

  // T12028 / gh#1116: resolve integration branches for reachability fallbacks.
  // Loaded once and reused by both the effective-head fallback and the
  // branch-scope fallback below. Resolution follows the same 3-tier precedence
  // as prRequiredWorkflows (env var → project-context → default).
  const { loadProjectContext } = await import('../agents/variable-substitution.js');
  const projectCtx = loadProjectContext(projectRoot);
  const integrationBranches = resolveIntegrationBranches(
    process.env,
    projectCtx.loaded ? projectCtx.context : null,
  );

  const reachable = await runCommand(
    'git',
    ['merge-base', '--is-ancestor', sha, effectiveHead],
    executionRoot,
  );
  if (reachable.exitCode !== 0) {
    // DHQ-083 companion (a): when the commit is not reachable from the task
    // branch HEAD, also accept commits reachable from the configured
    // integration branches. This covers:
    //   - owner commits directly to main (meta-tasks, emergency fixes)
    //   - post-merge cleanup where the task branch was deleted and the SHA is
    //     now only reachable from main
    //   - the `effectiveHead = "HEAD"` case when HEAD == main tip but taskId
    //     was not supplied (handled by the no-taskId fast path via getEffectiveHead)
    // gh#1116 / T12028: integration branches are configurable via
    // `.cleo/project-context.json` (`release.integrationBranches`) so repos
    // that merge through a non-main branch can use commits on that branch
    // as evidence without synthetic task-branch scaffolding.
    const reachableIntegrationBranch = taskId
      ? await findReachableIntegrationBranch(sha, integrationBranches, executionRoot)
      : null;
    if (reachableIntegrationBranch === null) {
      const branchList = integrationBranches.join(', ');
      return {
        ok: false,
        reason: taskId
          ? `Commit ${sha} exists but is not reachable from ${effectiveHead} or any integration branch (${branchList})`
          : `Commit ${sha} exists but is not reachable from ${effectiveHead}`,
        codeName: 'E_EVIDENCE_INVALID',
      };
    }
  }
  // T9178: branch-scope check — reject cross-branch fabricated SHAs.
  // When the validator is invoked in the context of a specific task, require
  // that the supplied SHA is reachable from EITHER task/<taskId> OR main/master.
  //
  // Accepting main-reachable commits (DHQ-083 companion a): before this fix the
  // check hard-failed for SHAs that were on main but not yet cherry-picked /
  // merged onto the task branch. This is a valid workflow when an owner commits
  // directly to main (rare but legitimate for meta-tasks) or when the branch
  // was deleted after merge. The fix extends the allowlist to include the
  // canonical integration branches so that merged-and-cleaned-up commits remain
  // usable as evidence without forcing the agent to use the slower `pr:` atom.
  //
  // The check no-ops if the task branch does not yet exist and main has no
  // commit (early-init edge case handled by the HEAD ancestry check above).
  if (taskId) {
    const branchRef = `task/${taskId}`;
    const branchExists = await runCommand(
      'git',
      ['rev-parse', '--verify', branchRef],
      executionRoot,
    );
    if (branchExists.exitCode === 0) {
      const onBranch = await runCommand(
        'git',
        ['merge-base', '--is-ancestor', sha, branchRef],
        executionRoot,
      );
      if (onBranch.exitCode !== 0) {
        // T11959 / DHQ-083 companion (a): also accept commits reachable from
        // the configured integration branches. This covers:
        //   - commits on main used by meta-tasks / owner-driven completions
        //   - post-merge task branches that have been cleaned up (the SHA is now
        //     only reachable from main, not from `task/<id>` which no longer exists)
        // gh#1116 / T12028: reuses the integrationBranches resolved above.
        const reachableIntegrationBranch = await findReachableIntegrationBranch(
          sha,
          integrationBranches,
          executionRoot,
        );
        if (reachableIntegrationBranch === null) {
          const branchList = integrationBranches.join(', ');
          return {
            ok: false,
            reason: `Commit ${sha} not reachable from ${branchRef} or any integration branch (${branchList}) — possible phantom evidence`,
            codeName: 'E_EVIDENCE_INVALID',
          };
        }
      }
    }

    // T9245: content-intersect check — diff MUST touch at least one AC file.
    // gh#1462: the task row comes from the store, the diff from the repo under
    // test — both roots, like every other mixed read on this switch.
    const intersectResult = await checkCommitContentIntersect(sha, taskId, roots);
    if (!intersectResult.ok) {
      return intersectResult;
    }
  }
  const short = await runCommand('git', ['rev-parse', '--short', sha], executionRoot);
  const shortSha = short.stdout.trim() || sha.slice(0, 7);
  const full = await runCommand('git', ['rev-parse', sha], executionRoot);
  const fullSha = full.stdout.trim() || sha;
  return { ok: true, atom: { kind: 'commit', sha: fullSha, shortSha } };
}

/**
 * Warning code emitted when the T9245 content-intersect check was computed
 * from acceptance PROSE rather than from a declared `task.files` list, and so
 * was downgraded from blocking to advisory (gh#1240).
 *
 * A distinct, stable code so the downgrade is COUNTABLE: "how many tasks rely
 * on derived AC files?" is answerable by grepping envelopes rather than by
 * reading code. If the answer is "almost all", `--files` adoption is the real
 * problem and this tier boundary is hiding it; if "almost none", the change
 * costs nearly nothing. Shipping a gate change blind to its own blast radius
 * would be a poor look given what gh#1240 is about.
 *
 * @task T12118 (gh#1240)
 */
export const W_AC_FILES_DERIVED = 'W_AC_FILES_DERIVED';

/**
 * Surface a downgraded content-intersect result as a first-class envelope
 * warning.
 *
 * Deliberately NOT log-only: a warning nobody reads is how a weakened gate
 * becomes an invisible one.
 *
 * @param taskId - Task whose gate was evaluated.
 * @param detail - The reason text the gate would have failed with.
 *
 * @internal
 * @task T12118 (gh#1240)
 */
function warnDerivedAcFiles(taskId: string, detail: string): void {
  pushWarning({
    code: W_AC_FILES_DERIVED,
    severity: 'warn',
    message:
      `Content-intersect check for ${taskId} was NOT enforced: its AC file list was ` +
      `inferred from acceptance prose, not declared via --files. ${detail} ` +
      `Declare files with \`cleo update ${taskId} --files <paths>\` to make this gate enforcing.`,
    context: { taskId, acFilesProvenance: 'derived' },
  });
}

/**
 * Path-token regex used by {@link extractTaskAcFiles} to recover AC file paths
 * from free-text acceptance strings when {@link Task.files} is empty.
 *
 * Matches dotted/slashed tokens that look like a source path. Permissive on
 * extension to allow `.md`, `.json`, `.sql`, etc. The orchestrator's preferred
 * SSoT is the explicit `task.files` array — string-token parsing is a
 * fallback for legacy tasks that predate the `--files` flag.
 *
 * NOTE: The regex is intentionally broad. False-positive prose tokens (e.g.
 * "claude.com/platform.claude.com") are filtered out by
 * {@link isRepoPathLike} before being added to the AC-files set (T11960).
 *
 * @task T9245
 * @task T11960
 */
const AC_PATH_TOKEN =
  /(?:^|[\s"'`([])([a-zA-Z0-9_\-./@]+\/[a-zA-Z0-9_\-./]+\.[a-zA-Z0-9]{1,8})(?=$|[\s"'`)\],;:])/g;

/**
 * Known repo directory prefixes that indicate a token is a source path.
 *
 * A regex-extracted token is accepted as a path only when it starts with one
 * of these prefixes (or has a file extension from {@link REPO_FILE_EXTENSIONS}).
 * This rejects URL-shaped prose tokens like `claude.com/platform.claude.com`
 * that happen to match the path-token regex.
 *
 * @internal
 * @task T11960
 */
const REPO_DIR_PREFIXES: ReadonlyArray<string> = Object.freeze([
  'packages/',
  'src/',
  'scripts/',
  'docs/',
  'crates/',
  'test/',
  'tests/',
  '.cleo/',
  '.github/',
  'apps/',
  'lib/',
  'bin/',
]);

/**
 * File extensions that unambiguously identify a repo source path.
 *
 * A token with one of these extensions is accepted as a path even if it does
 * not start with a known {@link REPO_DIR_PREFIXES} directory. Internet
 * hostnames never end in `.ts`, `.mjs`, `.sql`, etc.
 *
 * @internal
 * @task T11960
 */
const REPO_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.json',
  '.toml',
  '.yaml',
  '.yml',
  '.sql',
  '.sh',
  '.rs',
  '.md',
]);

/**
 * Heuristic guard that decides whether a regex-extracted slash token is a
 * plausible repository file path rather than a URL or prose fragment.
 *
 * A token passes when it either:
 *   - starts with a known {@link REPO_DIR_PREFIXES} directory, OR
 *   - ends with a file extension in {@link REPO_FILE_EXTENSIONS}
 *
 * The guard intentionally accepts false negatives (omits exotic paths) rather
 * than false positives (includes internet hostnames). When a task owner needs
 * an exotic path captured they can use the explicit `--files` flag on
 * `cleo add` / `cleo update`.
 *
 * @param token - Slash-containing token extracted from AC text.
 * @returns `true` when the token looks like a repo path.
 *
 * @internal
 * @task T11960
 */
export function isRepoPathLike(token: string): boolean {
  for (const prefix of REPO_DIR_PREFIXES) {
    if (token.startsWith(prefix)) return true;
  }
  // Check file extension — extract the final segment after the last dot.
  const lastDot = token.lastIndexOf('.');
  if (lastDot >= 1) {
    const ext = token.slice(lastDot);
    if (REPO_FILE_EXTENSIONS.has(ext)) return true;
  }
  return false;
}

/**
 * Extract the canonical list of files a task's acceptance criteria declare.
 *
 * Resolution order:
 *   1. `task.files` array — authoritative when populated (set via `--files`)
 *   2. AC string parsing — extract path-like tokens from each
 *      `task.acceptance` string, then filter with {@link isRepoPathLike}
 *      to discard URL/prose false-positives (T11960).
 *
 * Returns `null` when the task declares no AC files at all — caller MUST
 * interpret this as "skip content-intersect" rather than "verify fails".
 *
 * @internal
 * @task T9245
 * @task T11960
 */
export function extractTaskAcFiles(task: {
  files?: string[] | null;
  acceptance?: ReadonlyArray<unknown> | null;
}): string[] | null {
  return extractTaskAcFilesWithProvenance(task).files;
}

/**
 * Where an AC file list came from.
 *
 * `declared` — someone wrote `--files`. A statement of intent, and the only
 * tier with the authority to BLOCK a gate.
 *
 * `derived` — a regex found path-shaped tokens in acceptance prose. A guess,
 * and advisory only. See {@link extractTaskAcFilesWithProvenance}.
 *
 * @task T12118 (gh#1240)
 */
export type AcFilesProvenance = 'declared' | 'derived';

/**
 * Negation cues that mean a path named nearby is PROHIBITED, not required.
 *
 * @remarks
 * This list exists ONLY to keep the advisory message from telling an operator
 * to modify a file their own acceptance criteria forbid. **It buys no
 * enforcement authority and must never be used to promote derived file lists
 * back to blocking.** Prose cannot reliably distinguish a target from a
 * prohibition, an example, or a cross-reference — handling the negations we
 * have seen does not change that, it only moves the next failure somewhere we
 * have not looked yet. The tier boundary in
 * {@link extractTaskAcFilesWithProvenance} is the actual fix (gh#1240).
 *
 * @internal
 * @task T12118 (gh#1240)
 */
const AC_NEGATION_CUE =
  /\b(?:not|no|never|without|unmodified|untouched|unchanged|avoid(?:s|ing)?|exclude[sd]?|excluding|unaffected|preserve[sd]?|nothing)\b/i;

/**
 * Does the clause surrounding `token` in `text` negate it?
 *
 * Splits on clause boundaries so a prohibition in one clause does not suppress
 * a legitimate requirement in another — `"updates src/a.ts; does not touch
 * src/b.ts"` must keep `src/a.ts`.
 *
 * @internal
 * @task T12118 (gh#1240)
 */
function clauseNegatesToken(text: string, token: string): boolean {
  for (const clause of text.split(/[;,]|\s+(?:and|but|while|whereas)\s+/i)) {
    if (clause.includes(token)) return AC_NEGATION_CUE.test(clause);
  }
  return AC_NEGATION_CUE.test(text);
}

/**
 * Extract a task's AC file list together with its provenance.
 *
 * ## Why provenance matters (gh#1240)
 *
 * `task.files` is the documented SSoT, and prose parsing is documented as a
 * fallback for legacy tasks predating `--files`. But the T9245 content-
 * intersect gate treated both identically and BLOCKED on either — so **a
 * heuristic fallback was wired to a blocking gate**.
 *
 * The reported symptom is the sharpest possible demonstration: an AC reading
 * "the diff touches no line of src/lib/compound-catalog.ts" had the filename
 * scraped out of it and the negation discarded, so the gate demanded a
 * modification to the one file the task forbade touching. The gate became
 * satisfiable only by violating the criteria it was enforcing, and every
 * honest escape was worse than the check: modify the forbidden file, rewrite
 * the AC to hide the filename, or burn an audited owner override on correct
 * work.
 *
 * The negation is the most spectacular symptom, not the defect. A regex
 * cannot tell a target from a prohibition, an example, or a cross-reference,
 * and the incentive created by getting it wrong is to stop writing negative
 * constraints — which are among the most valuable ACs there are, because
 * "do not modify X" is how a blast radius gets pinned.
 *
 * So: **enforcement requires a declaration; a guess may only advise.** The
 * caller blocks on `declared` and warns on `derived`.
 *
 * @param task - Task fields to read.
 * @returns Files plus the provenance the caller must gate enforcement on.
 *
 * @task T12118 (gh#1240)
 * @task T9245
 */
export function extractTaskAcFilesWithProvenance(task: {
  files?: string[] | null;
  acceptance?: ReadonlyArray<unknown> | null;
}): { files: string[] | null; provenance: AcFilesProvenance } {
  // 1. Explicit files array wins — a declaration.
  if (task.files && task.files.length > 0) {
    return { files: [...task.files], provenance: 'declared' };
  }
  // 2. Parse path tokens from AC strings, filtered by repo-path heuristic.
  if (!task.acceptance || task.acceptance.length === 0) {
    return { files: null, provenance: 'derived' };
  }
  const parsed = new Set<string>();
  for (const item of task.acceptance) {
    if (typeof item !== 'string') continue;
    // Reset regex state for each iteration (g flag).
    AC_PATH_TOKEN.lastIndex = 0;
    let m: RegExpExecArray | null = AC_PATH_TOKEN.exec(item);
    while (m !== null) {
      const token = m[1];
      // T11960: apply repo-path heuristic to filter URL/prose false-positives.
      // gh#1240: drop paths their own clause forbids touching, so the advisory
      // never names a file the AC prohibits. Advisory quality only — see
      // AC_NEGATION_CUE.
      if (token && isRepoPathLike(token) && !clauseNegatesToken(item, token)) {
        parsed.add(token);
      }
      m = AC_PATH_TOKEN.exec(item);
    }
  }
  return { files: parsed.size > 0 ? Array.from(parsed) : null, provenance: 'derived' };
}

/**
 * Return the list of file paths a commit touched (added, modified, or deleted).
 *
 * Uses `git diff-tree --no-commit-id -r --name-only --diff-merges=first-parent`
 * (git 2.31+), which diffs a **merge commit** against its first parent only.
 * `-m --first-parent` listed the diff against EVERY parent, since
 * `--first-parent` limits a revision walk, not diff-tree (T14166).
 * The legacy `git show --name-only` approach returned an empty list for merge
 * commits because show without `--first-parent` produces a combined diff that
 * `--name-only` cannot meaningfully summarise, causing the content-intersect
 * gate to report "touches no files" for every merge commit (DHQ-083 companion b).
 *
 * @param sha - Commit SHA to inspect.
 * @param projectRoot - Working directory for git operations.
 * @returns File paths touched by the commit; empty array on git failure.
 *
 * @internal
 * @task T9245
 * @task T11959 (DHQ-083 companion b — merge-commit first-parent diff)
 * @task T14166
 */
async function gitShowFiles(sha: string, projectRoot: string): Promise<string[]> {
  return (await commitFilesOrNull(sha, projectRoot)) ?? [];
}

/**
 * {@link gitShowFiles}, but null when git fails, so a caller can tell an
 * unreadable commit from one that touched nothing (T14001, review of #2413).
 *
 * @param sha - Commit SHA to inspect.
 * @param projectRoot - Working directory for git operations.
 * @returns File paths touched by the commit, or null on git failure.
 * @task T14001
 */
async function commitFilesOrNull(sha: string, projectRoot: string): Promise<string[] | null> {
  // --diff-merges=first-parent gives a clean single-parent diff for both
  // regular commits and merge commits (compares merge result to first parent,
  // i.e. the branch tip before the PR was merged; T14166).
  //
  // --root: Without this flag, git diff-tree returns EMPTY output for the
  // repository's initial (root) commit because there is no parent to diff
  // against. Adding --root causes the root commit to be treated as a diff
  // against the empty tree, correctly listing all files it introduced.
  // This fixes the gate-verify-hint tests (and any real workflow) where the
  // evidence commit happens to be the very first commit in the repo (T11959).
  const r = await runCommand(
    'git',
    [
      'diff-tree',
      '--root',
      '--no-commit-id',
      '-r',
      '--name-only',
      '--diff-merges=first-parent',
      sha,
    ],
    projectRoot,
  );
  if (r.exitCode !== 0) return null;
  return r.stdout
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Determine whether `<commit-diff> ∩ <task-AC-files>` is non-empty.
 *
 * Tolerates path mismatches caused by:
 *   - leading `./` prefix
 *   - trailing slashes (directories listed in AC)
 *   - case-insensitive filesystems (rare on Linux/CI but defensive)
 *   - monorepo nesting: AC sub-path `scripts/x.py` matches diff path
 *     `plugins/<name>/scripts/x.py` via segment-boundary suffix (T12029).
 *     The `/${ac}` guard prevents partial-name false positives like
 *     `ipts/x.py` matching `scripts/x.py`.
 *
 * @internal
 * @task T9245
 * @task T12029
 */
export function diffIntersectsAc(diffFiles: string[], acFiles: string[]): boolean {
  const norm = (s: string): string => s.replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
  const acSet = new Set(acFiles.map(norm));
  // A directory entry: declared with a trailing slash, or whose last segment
  // has no extension. Judged on the raw entry and its last segment (T14073):
  // the old test ran on the normalised path, whose trailing slash is already
  // stripped, so any dot earlier in it (`.cleo/rcasd/T1/`) hid the directory.
  const acPrefixes = acFiles
    .filter((raw) => /\/\s*$/.test(raw) || !(norm(raw).split('/').pop() ?? '').includes('.'))
    .map(norm);
  for (const f of diffFiles) {
    const nf = norm(f);
    if (acSet.has(nf)) return true;
    // Directory-style AC entry: e.g. AC says `packages/core/src/tasks/`,
    // diff touches `packages/core/src/tasks/evidence.ts`.
    for (const prefix of acPrefixes) {
      if (nf.startsWith(`${prefix}/`)) return true;
    }
    // T12029: Segment-boundary suffix match — AC `scripts/x.py`
    // is satisfied by diff `plugins/name/scripts/x.py` (monorepo nesting).
    // The `/${ac}` guard ensures the AC path starts at a slash boundary
    // in the diff path, preventing `ipts/x.py`-style false positives.
    //
    // Single-segment AC paths (no `/` — e.g. `package.json`, `setup.py`)
    // are EXCLUDED from suffix matching.  A bare `package.json` must only
    // match via exact comparison; suffix-matching it would accept EVERY
    // `packages/*/package.json` in a monorepo, weakening anti-fabrication
    // evidence (pre-merge review T12029).
    for (const ac of acSet) {
      if (ac?.includes('/') && nf.endsWith(`/${ac}`)) return true;
    }
  }
  return false;
}

/**
 * Resolve a worktree path to the canonical main repo path by parsing
 * the .git gitlink file. Returns projectRoot as-is for non-worktree dirs.
 *
 * When a git worktree is active, `.git` is a plain FILE containing a line of
 * the form `gitdir: /abs/path/to/main/.git/worktrees/<name>`. Stripping the
 * last 3 path components from that gitdir path yields the main repo root.
 *
 * Used by {@link checkCommitContentIntersect} to ensure task metadata is always
 * read from the canonical `tasks.db` in the main repository rather than from
 * the stale point-in-time copy that was bootstrapped into the worktree at spawn
 * time (Bug C from the E-WORKTREE-IVTR spec).
 *
 * @param projectRoot - Absolute path that may be a git worktree or the main repo.
 * @returns Absolute path to the canonical main repository root.
 *
 * @task T-WT-2
 * @epic T9586
 */
export function resolveCanonicalProjectRoot(projectRoot: string): string {
  try {
    const gitPath = join(projectRoot, '.git');
    const st = statSync(gitPath);
    if (st.isDirectory()) return projectRoot; // normal repo — already canonical
    if (st.isFile()) {
      const content = readFileSync(gitPath, 'utf8').trim();
      // gitlink format: "gitdir: /abs/path/to/main/.git/worktrees/<name>"
      const match = content.match(/^gitdir:\s*(.+)$/);
      if (!match) return projectRoot;
      const gitdirPath = resolvePath(projectRoot, match[1].trim());
      // gitdirPath ends with /.git/worktrees/<name>; main repo is 3 levels up
      const worktreesDir = dirname(gitdirPath); // .../.git/worktrees
      const dotGit = dirname(worktreesDir); // .../.git
      const mainRepo = dirname(dotGit); // main repo root
      // Resolve symlinks (needed on macOS where /var → /private/var) so that
      // the returned path compares equal to realpathSync(env.tempDir) in tests
      // and matches what getTaskAccessor() uses for DB-path construction.
      try {
        return realpathSync(mainRepo);
      } catch {
        return mainRepo;
      }
    }
  } catch {
    /* fall through — not a valid git repo or stat failed */
  }
  return projectRoot;
}

/**
 * Content-intersect check for {@link validateCommit}.
 *
 * Loads the task by ID, derives the AC file list, runs
 * `git show --name-only <sha>`, and verifies the intersection is non-empty.
 *
 * Returns `ok: true` (the no-op signal) when the task cannot be loaded or
 * when AC file extraction returns null — these are tolerated to avoid
 * breaking legacy / decision-only / research tasks.
 *
 * ## Worktree-aware DB resolution (T-WT-2)
 *
 * The original implementation called `getTaskAccessor(projectRoot)` directly.
 * When the AsyncLocalStorage worktree scope (ADR-041 §D3) is active,
 * `getProjectRoot()` returns the worktree path, and `projectRoot` here is the
 * worktree root. The worktree's `.cleo/tasks.db` is a point-in-time spawn
 * snapshot — it receives no writes after creation.
 *
 * Bug C: If the orchestrator updates `task.files` or `task.acceptance` after
 * spawn, the stale worktree DB produces a wrong `acFiles` list. The most
 * common manifestation is a vacuous pass (`acFiles = null` because stale DB
 * has `task.files = []`), which silently bypasses the T9245 content-intersect
 * gate for correctly-spawned IVTR workers.
 *
 * Fix (T-WT-2): This function calls `resolveCanonicalProjectRoot(projectRoot)`
 * to obtain the main repo root before opening `tasks.db`. The canonical main
 * DB is authoritative for all task metadata reads during gate verification.
 * Git operations (`gitShowFiles`) use `executionRoot` — the repo the evidence is
 * about, which gh#1462 showed is not necessarily the store root.
 *
 * @param sha - Commit SHA whose diff is inspected.
 * @param taskId - CLEO task ID used to load AC file declarations.
 * @param roots - Store root for the task row, execution root for the diff.
 *
 * @internal
 * @task T9245
 * @task T-WT-2
 * @task gh#1462
 * @adr ADR-051-worktree-extension
 */
async function checkCommitContentIntersect(
  sha: string,
  taskId: string,
  roots: EvidenceRoots,
): Promise<AtomValidation> {
  const { storeRoot, executionRoot } = roots;
  // BUG-C FIX (T-WT-2 / E-WORKTREE-IVTR): always read task metadata from the
  // canonical (main) repository DB. When the store root is a worktree path the
  // worktree's tasks.db is a stale spawn-time snapshot; the main DB is the
  // authoritative source for task.files and task.acceptance.
  const canonicalRoot = resolveCanonicalProjectRoot(storeRoot);

  // Best-effort load — DB unavailability MUST NOT block verify.
  let task: {
    files?: string[] | null;
    acceptance?: unknown[] | null;
    kind?: string | null;
  } | null = null;
  try {
    const { getTaskAccessor } = await import('../store/data-accessor.js');
    const accessor = await getTaskAccessor(canonicalRoot);
    task = await accessor.loadSingleTask(taskId);
  } catch {
    // Tolerate: legacy callers, init-time use, test stubs.
    return { ok: true, atom: { kind: 'commit', sha, shortSha: sha.slice(0, 7) } };
  }
  if (!task) {
    return { ok: true, atom: { kind: 'commit', sha, shortSha: sha.slice(0, 7) } };
  }
  // Research / spike tasks legitimately produce no code change.
  if (task.kind === 'research' || task.kind === 'spike') {
    return { ok: true, atom: { kind: 'commit', sha, shortSha: sha.slice(0, 7) } };
  }
  const { files: acFiles, provenance } = extractTaskAcFilesWithProvenance({
    files: task.files,
    acceptance: task.acceptance as ReadonlyArray<unknown> | null | undefined,
  });
  // No declared AC files — cannot enforce intersection (legacy tasks).
  if (!acFiles || acFiles.length === 0) {
    return { ok: true, atom: { kind: 'commit', sha, shortSha: sha.slice(0, 7) } };
  }
  /**
   * gh#1240: only a DECLARATION may block. `derived` means a regex found
   * path-shaped tokens in acceptance prose — a guess about what a sentence
   * meant, which cannot distinguish a target from a prohibition, an example,
   * or a cross-reference. Blocking on that produced gates satisfiable only by
   * violating the acceptance criteria they enforce. The check still runs and
   * is still reported; it just cannot fail the gate.
   */
  const enforcing = provenance === 'declared';
  const diffFiles = await gitShowFiles(sha, executionRoot);
  const acPreview = `${acFiles.slice(0, 5).join(', ')}${acFiles.length > 5 ? '…' : ''}`;
  if (diffFiles.length === 0) {
    const reason =
      `Commit ${sha.slice(0, 7)} touches no files — cannot satisfy implemented gate ` +
      `for task ${taskId} (expected diff to include at least one of: ${acPreview})`;
    if (!enforcing) {
      warnDerivedAcFiles(taskId, reason);
      return { ok: true, atom: { kind: 'commit', sha, shortSha: sha.slice(0, 7) } };
    }
    return { ok: false, reason, codeName: 'E_EVIDENCE_CONTENT_MISMATCH' };
  }
  if (!diffIntersectsAc(diffFiles, acFiles)) {
    const reason =
      `Commit ${sha.slice(0, 7)} diff does not intersect task ${taskId} AC files. ` +
      `Diff touched: [${diffFiles.slice(0, 5).join(', ')}${diffFiles.length > 5 ? '…' : ''}]. ` +
      `AC ${enforcing ? 'declared' : 'inferred from prose'}: [${acPreview}]. ` +
      `T9245: the commit MUST modify at least one declared AC file.`;
    if (!enforcing) {
      warnDerivedAcFiles(taskId, reason);
      return { ok: true, atom: { kind: 'commit', sha, shortSha: sha.slice(0, 7) } };
    }
    return {
      ok: false,
      reason,
      codeName: 'E_EVIDENCE_CONTENT_MISMATCH',
    };
  }
  // Pass — caller's outer validateCommit will produce the final atom.
  return { ok: true, atom: { kind: 'commit', sha, shortSha: sha.slice(0, 7) } };
}

/**
 * Read file content from the git object store for the given task branch.
 *
 * Used as a fallback when the file does not exist at `projectRoot` on disk —
 * i.e. when the file was added/modified only on `task/<taskId>` and has not
 * yet been merged to main (the worktree isolation scenario from T11959).
 *
 * @param relPath - Repo-relative file path.
 * @param taskId - CLEO task ID; the branch `task/<taskId>` is checked first.
 * @param projectRoot - Working directory for git operations.
 * @returns Buffer of the file content, or `null` when not found on any branch.
 *
 * @internal
 * @task T11959
 */
async function gitShowFileContent(
  relPath: string,
  taskId: string,
  projectRoot: string,
): Promise<Buffer | null> {
  // Normalise the path: strip leading "./" so git:show works correctly.
  const norm = relPath.replace(/^\.\//, '');

  // Try task/<taskId> first, then main, then master, then HEAD.
  //
  // Ref order is unchanged since T11959 and is identical at verify and at
  // re-validation. This fallback runs only when the file is absent from disk,
  // so it answers "does the branch the work was verified on still carry these
  // bytes?". A tamper committed to main while task/<id> stays pristine is NOT
  // detected here: that is a change to a different ref, and it surfaces on
  // disk (checked first) wherever main is checked out. API callers passing a
  // taskId get this order; `cleo complete` passes none.
  const refs = [`task/${taskId}`, 'main', 'master', 'HEAD'];
  for (const ref of refs) {
    const r = await runCommandRaw('git', ['show', `${ref}:${norm}`], projectRoot);
    if (r.exitCode === 0 && r.stdout.length > 0) {
      return r.stdout;
    }
  }
  return null;
}

/**
 * Read file content from a specific commit tree.
 *
 * Used as the FIRST resolution step for `files:` evidence when the same
 * evidence string carries a `commit:` atom (T12107 / gh#1195): the evidence
 * claims the file exists at that commit, so the commit tree is the anchor —
 * the file may not exist in the local checkout at all (e.g. the commit was
 * merged remotely and local main has not been fast-forwarded).
 *
 * Uses `git cat-file blob <sha>:<path>` (not `git show`) so a path that
 * resolves to a TREE (directory) fails with a non-zero exit instead of
 * pretty-printing a tree listing that would hash as fake file content.
 *
 * @param relPath - Repo-relative file path.
 * @param sha - Commit sha (short or full) whose tree is inspected.
 * @param projectRoot - Working directory for git operations.
 * @returns Buffer of the file content, or `null` when the path is not a blob
 *   in that commit's tree (or git fails).
 *
 * @internal
 * @task T12107
 */
async function gitShowFileContentAtCommit(
  relPath: string,
  sha: string,
  projectRoot: string,
): Promise<Buffer | null> {
  // Normalise the path: strip leading "./" so git pathspec works correctly.
  const norm = relPath.replace(/^\.\//, '');
  const r = await runCommandRaw('git', ['cat-file', 'blob', `${sha}:${norm}`], projectRoot);
  if (r.exitCode !== 0) return null;
  return r.stdout;
}

/**
 * Validate a `files:` evidence atom.
 *
 * Resolution order for each path:
 *   1. Commit-tree check (T12107 / gh#1195) — when `commitSha` is provided
 *      (a sibling `commit:` atom in the same evidence string), read the file
 *      from that commit's tree via `git cat-file blob <sha>:<path>`. The
 *      commit is the evidence anchor; the file may be absent from the local
 *      checkout (merged remotely, local main not fast-forwarded).
 *   2. Filesystem check — `existsSync(abs)` at `projectRoot`.
 *   3. Git-show fallback (T11959) — when `taskId` is provided and the file is
 *      absent at `projectRoot`, try reading it from `task/<taskId>` (or main /
 *      HEAD) via `git show <ref>:<path>`. This allows worktree agents to record
 *      `files:` evidence for files that exist only on their branch and have not
 *      yet been merged to main, without triggering `E_WT_DB_ISOLATION_VIOLATION`.
 *
 * When the file is read from git (commit tree or fallback refs) the sha256 is
 * computed from the git-object content rather than the on-disk content. The
 * re-validation at `cleo complete` time uses the same resolution order so the
 * checksums remain consistent across verify → complete.
 *
 * @param paths - Repo-relative or absolute file paths.
 * @param projectRoot - Absolute path to project root.
 * @param taskId - Optional CLEO task ID; enables the git-show fallback (T11959).
 * @param commitShaFor - Resolves the anchor commit for a path — the sibling
 *   `commit:` sha, or the merge of the `pr:` atom that changed it (T12848);
 *   enables the commit-tree-first check (T12107).
 * @param requireCommitArtifact - Refuse when the anchor tree lacks the path
 *   (a PR merge anchor: checkout bytes cannot substitute).
 * @param deletedBy - The PR of the write that deleted a path, if any: such a
 *   path is refused by name rather than as an unfetched merge (T14030).
 * @returns Validated atom on success, error on failure.
 *
 * @internal
 * @task T832
 * @task T11959
 * @task T12107
 */
async function validateFiles(
  paths: string[],
  roots: EvidenceRoots,
  taskId: string | undefined,
  commitShaFor: (path: string) => string | undefined,
  requireCommitArtifact = false,
  deletedBy: (path: string) => EvidenceMergeAnchor | undefined = () => undefined,
): Promise<AtomValidation> {
  const { storeRoot: projectRoot, executionRoot } = roots;
  if (paths.length === 0) {
    return {
      ok: false,
      reason: 'files: atom requires at least one path',
      codeName: 'E_EVIDENCE_INVALID',
    };
  }
  const files: Extract<EvidenceAtom, { kind: 'files' }>['files'] = [];
  for (const p of paths) {
    // gh#1365: the file belongs to the repo under test. Resolving it against
    // the CLEO store root reported "File removed since verify" for a file that
    // was present, 5,176 bytes, in the project — a false negative that then
    // surfaced as E_EVIDENCE_STALE. Execution root first, store root second so
    // an absolute or store-relative path keeps working.
    const fromExecution = isAbsolute(p) ? p : resolvePath(executionRoot, p);
    const abs = existsSync(fromExecution) ? fromExecution : resolvePath(projectRoot, p);
    const commitSha = commitShaFor(p);
    let content: Buffer | null = null;

    // T12107 (gh#1195): the sibling commit is the evidence anchor — check its
    // tree FIRST. A file merged remotely but not yet present locally validates
    // here without waiting for a fast-forward.
    if (commitSha) {
      content = await gitShowFileContentAtCommit(p, commitSha, executionRoot);
    }
    if (requireCommitArtifact && content === null) {
      const deleter = deletedBy(p);
      if (deleter !== undefined)
        // @sync-invariant none:input-shape a files: path the PR deleted is refused before anything is written
        return {
          ok: false,
          codeName: 'E_EVIDENCE_INVALID',
          reason:
            `${p} was deleted by ${deleter.prNumber !== undefined ? `PR #${deleter.prNumber}` : 'the PR'}, ` +
            `so its merge ${deleter.mergeCommitSha} holds no bytes to inspect. Leave it out of files: ` +
            '(name the deletion in note: if it matters); files: lists artifacts the PR changed and kept.',
        };
      return {
        ok: false,
        codeName: 'E_EVIDENCE_INSUFFICIENT',
        reason: `Cannot inspect ${p} at PR merge ${commitSha}; fetch that commit before recording evidence. Current checkout bytes cannot substitute.`,
      };
    }

    let readFromDisk = false;
    if (content === null && existsSync(abs)) {
      // Happy path — file exists on disk.
      const st = await stat(abs);
      if (!st.isFile()) {
        return {
          ok: false,
          reason: `Path is not a regular file: ${p}`,
          codeName: 'E_EVIDENCE_INVALID',
        };
      }
      content = await readFile(abs);
      readFromDisk = true;
    }

    if (content === null && taskId) {
      // T11959: Git-show fallback for branch-only files (worktree context).
      // The file exists on the task branch but not yet at the canonical root.
      content = await gitShowFileContent(p, taskId, executionRoot);
    }

    if (content === null) {
      // Honest failure: enumerate every location that was checked so the
      // caller can tell a worktree-miss from a commit-tree-miss.
      const looked: string[] = [];
      if (commitSha) looked.push(`commit ${commitSha} tree`);
      looked.push(
        executionRoot === projectRoot
          ? `filesystem at ${projectRoot}`
          : `filesystem at ${executionRoot} and ${projectRoot}`,
      );
      if (taskId) looked.push(`git refs task/${taskId}, main, HEAD`);
      return {
        ok: false,
        reason: `File does not exist: ${p} (checked ${looked.join(', ')})`,
        codeName: 'E_EVIDENCE_INVALID',
      };
    }

    const sha256 = createHash('sha256').update(content).digest('hex');
    // T12476: `path` stays exactly as supplied (consumers match it against
    // repo-relative PR paths). When the bytes came from disk, the absolute
    // file that was hashed is recorded too, so re-validation reads THAT file
    // whatever directory `cleo complete` runs from. `resolvedPath` is a
    // DEVICE-LOCAL hint (an absolute path on this device) and is never
    // authoritative across devices; re-validation falls back when it is gone.
    files.push(readFromDisk ? { path: p, sha256, resolvedPath: abs } : { path: p, sha256 });
  }
  return { ok: true, atom: { kind: 'files', files } };
}

/**
 * What the evidence under validation reveals about which repository it belongs
 * to, used only to break a tie between sibling checkouts.
 *
 * @task T12308
 */
export interface EvidenceExecutionRootHints {
  /**
   * SHA the evidence is about — the `commit:` atom's own, or the sibling
   * `commit:`/`pr:` merge SHA that anchors a `files:` atom.
   */
  commitSha?: string;
}

/**
 * `tool:test-affected` (D11150, T12635): run `testing.affectedCommand` over the
 * packages the branch diff touches plus their dependents, through the same
 * ADR-061 cache and heavy-tool caps as `tool:test` (canonical `test`, so the
 * memory and timeout limits apply). The atom records `scope: 'affected'` and
 * the packages, so a receipt never passes for a full run.
 */
async function validateAffectedTests(
  roots: EvidenceRoots,
  task: EvidenceValidationContext['task'] | undefined,
): Promise<AtomValidation> {
  const { planAffectedTestRun } = await import('./affected-packages.js');
  // T14916: a checkout with no diff tests the task's merged change, the set
  // `cleo complete` asks a run to cover.
  const run = await planAffectedTestRun(roots.storeRoot, roots.executionRoot, {
    wait: true,
    ...(task
      ? {
          mergedChange: async () =>
            (await import('./affected-scope.js')).mergedChangeFiles(task, roots.storeRoot, {
              executionRoot: roots.executionRoot,
            }),
        }
      : {}),
  });
  if (!run.ok) return { ok: false, codeName: run.codeName, reason: run.reason };
  return runAffectedTests('test-affected', run, roots, task?.id);
}

/**
 * Run a planned affected-scope test run and record it under `tool` —
 * `test-affected`, or `test` when a scope-aware `tool:test` chose the
 * affected scope (T12959).
 */
async function runAffectedTests(
  tool: 'test' | 'test-affected',
  run: Extract<AffectedTestRun, { ok: true }>,
  roots: EvidenceRoots,
  taskId: string | undefined,
): Promise<AtomValidation> {
  const { storeRoot, executionRoot } = roots;
  const foreign = await workspaceResolutionRefusal(executionRoot);
  if (foreign !== null) return foreign;
  // T13132: status shows what holds the budget — the scope and the task.
  const result = await runToolCached(run.command, storeRoot, {
    executionRoot,
    semaphoreOptions: { scope: 'affected', ...(taskId !== undefined ? { task: taskId } : {}) },
  });
  const label = `tool:${tool} (affected: ${[run.command.cmd, ...run.command.args].join(' ')})`;
  // T13013: an OOM or signal kill is reported as a kill, never as failing tests.
  const killed = result.timedOut ? null : killedValidation(label, run.command.canonical, result);
  if (killed !== null) return killed;
  if (result.exitCode !== 0) {
    return {
      ok: false,
      codeName: result.timedOut ? 'E_EVIDENCE_TOOL_TIMEOUT' : 'E_EVIDENCE_TOOL_FAILED',
      reason: `${label} exited ${result.exitCode}: ${(result.stderrTail || result.stdoutTail).trim().slice(-300)}`,
    };
  }
  return {
    ok: true,
    atom: {
      kind: 'tool',
      tool,
      exitCode: 0,
      stdoutTail: result.stdoutTail,
      scope: 'affected',
      scopeReason:
        (run.fileLevel ? FILE_LEVEL_SCOPE_BASIS : AFFECTED_SCOPE_BASIS) +
        (run.template.source === 'derived'
          ? `; the affected command was derived from the workspace test ` +
            `command "${run.template.basis}" (declare testing.affectedCommand to pin it, T13125)`
          : ''),
      affectedPackages: run.packages,
      affectedProjects: run.projects,
      ...(run.testFiles ? { affectedTestFiles: run.testFiles } : {}),
      ...(run.configPaths ? { configPaths: run.configPaths } : {}),
      ...(run.untested.length > 0 ? { untestedPackages: run.untested } : {}),
      ...(run.untrackedSetAside ? { untrackedSetAside: run.untrackedSetAside } : {}),
      ...(await toolRunAtomFields(result)),
    },
  };
}

/**
 * What an affected scope rests on (T12959 review): dependents come only from
 * DECLARED workspace package dependencies, so an undeclared runtime coupling
 * is not in the set.
 */
const AFFECTED_SCOPE_BASIS =
  'changed packages plus their dependents from declared workspace package dependencies only';

/** What a file-level affected scope rests on (T14366): static imports, read from the checkout. */
const FILE_LEVEL_SCOPE_BASIS =
  'the test files whose static import graph reaches a changed module, plus tests that read ' +
  'source trees or spawn processes in an affected package';

/**
 * Resolve the tree that evidence tools should RUN in, given the CLEO store
 * root.
 *
 * `projectRoot` is the store root. For a git worktree, `getProjectRoot()`
 * deliberately resolves to the MAIN repo so all worktrees share one `.cleo/`
 * database — correct for the store, wrong as a tool's working directory.
 * Using it to spawn `tool:` evidence made a verify launched from a worktree
 * measure the main checkout instead (gh#1220, gh#1226): a peer's in-flight
 * branch and untracked files decided the result. A red peer produced a false
 * FAIL; a green peer produced a silent false PASS attesting a run that never
 * touched the code under test (gh#1230).
 *
 * Resolution is deliberately CONSERVATIVE: the caller's git toplevel is used
 * only when it belongs to the SAME project — i.e. when its canonical main
 * repo equals `projectRoot`. Anything else (an unrelated cwd, a test harness
 * pointing at a tmpdir, a non-git cwd) falls back to `projectRoot`, so
 * single-checkout behaviour is bit-for-bit unchanged.
 *
 * gh#1462 added the other direction: when `projectRoot` is a PARENT of the
 * checkout, neither the caller's cwd (which is that parent) nor `projectRoot`
 * is a git work tree, and `gh`/`git` run there fail with "fatal: not a git
 * repository". The checkout is a direct child in that layout, so it is used
 * when exactly one child is a work tree.
 *
 * T12308 closed the two holes that layout still had. A root parenting SEVERAL
 * repositories — the reported case had thirteen — had no resolution at all,
 * and the remediation the failure printed (`GIT_DIR`/`GIT_WORK_TREE`) could not
 * work, because the guard asks whether the CURRENT DIRECTORY is in a work tree
 * and the CLEO root never is. So the order is now, most to least specific:
 *
 *  1. an operator declaration (`CLEO_EVIDENCE_GIT_ROOT`, `GIT_WORK_TREE`, or
 *     `evidence.gitRoot` in `.cleo/project-context.json`) — honoured by
 *     RUNNING there, which is what the old advice never did;
 *  2. the caller's own checkout, when it belongs to this project;
 *  3. `projectRoot` itself;
 *  4. the one child checkout, or — when the evidence names a commit — the one
 *     child checkout that actually CONTAINS it, which resolves a multi-repo
 *     root with no configuration at all.
 *
 * Anything still ambiguous keeps `projectRoot`, and the atom reports the
 * candidates by name rather than attesting against a guessed repository.
 *
 * @param projectRoot - Absolute CLEO store root.
 * @param cwd - Directory the CLI was invoked from. Defaults to `process.cwd()`.
 * @param hints - What the evidence itself reveals about which repo it is about.
 * @returns Absolute path of the tree to execute in.
 *
 * @task T12112 (gh#1220, gh#1226, gh#1230)
 * @task gh#1462
 * @task T12308
 */
export function resolveEvidenceExecutionRoot(
  projectRoot: string,
  // This function's entire purpose is to recover the tree the CLI was INVOKED
  // from, which is by definition not the project root. The sanctioned
  // `resolveOrCwd()` falls back to `getProjectRoot()`, which deliberately
  // collapses a worktree to its main repo — using it here would make this
  // function return `projectRoot` unconditionally and silently revert gh#1220
  // while every test stayed green. The bare cwd is the only correct source,
  // and it only LOCATES a candidate; the same-project check below decides
  // whether it is honoured.
  cwd: string = process.cwd(), // CWD-OK: the caller's invocation dir is the subject, not a stand-in for the project root (gh#1220)
  hints: EvidenceExecutionRootHints = {},
): string {
  // T12308: an explicit declaration outranks every inference. Returned even
  // when it is NOT a work tree, so the guard can reject it BY NAME — silently
  // falling back would measure a different checkout than the operator named
  // and attest the result as if it were theirs.
  const declared = resolveDeclaredEvidenceGitRoot(projectRoot);
  if (declared !== null) return gitToplevel(declared.path) ?? declared.path;

  const toplevel = gitToplevel(cwd);

  const sameProject = (a: string, b: string): boolean => {
    const norm = (x: string): string => {
      try {
        return realpathSync(x);
      } catch {
        return resolvePath(x);
      }
    };
    return norm(a) === norm(b);
  };

  // Only redirect when the caller's tree is a worktree OF this project.
  if (toplevel !== null && sameProject(resolveCanonicalProjectRoot(toplevel), projectRoot)) {
    return toplevel;
  }

  // The ordinary single-project layout: the CLEO root IS the checkout.
  if (isGitWorkTree(projectRoot)) return projectRoot;

  // gh#1462: the CLEO root is a PARENT of the checkout. `gh` and `git` run
  // from `projectRoot` fail with "fatal: not a git repository", which reads as
  // a broken tool or an unsatisfiable atom. Use the one direct child that is a
  // work tree; ambiguity is reported, not guessed.
  const candidates = findNestedGitWorkTrees(projectRoot);
  if (candidates.length === 1) return candidates[0]!;

  // T12308: several children. The atom itself can still identify one — a SHA
  // exists in exactly one of these repositories in every layout that is not a
  // fork of itself. Zero or several matches stay unresolved.
  if (candidates.length > 1 && hints.commitSha !== undefined) {
    const byCommit = findWorkTreeContainingCommit(candidates, hints.commitSha);
    if (byCommit !== null) return byCommit;
  }

  return projectRoot;
}

/** A `test-run:` report read from disk: where it was found, its bytes, the report and its counts. */
interface ReadTestRunReport {
  readonly ok: true;
  readonly abs: string;
  readonly content: Buffer;
  /** The report in the vitest shape (adapted from JUnit, libtest, TAP, Playwright or Node event JSON). */
  readonly parsed: TestRunReportJson;
  /** Its counts, read by the reader typed gates share (T14124). */
  readonly counts: TestRunCounts;
}

/**
 * Resolve, read and parse a `test-run:` report. gh#1226: a relative path
 * names a report the caller just wrote, in the caller's tree, so the
 * execution root is tried before the store root.
 */
async function readTestRunReport(
  path: string,
  roots: EvidenceRoots,
): Promise<ReadTestRunReport | Extract<AtomValidation, { ok: false }>> {
  const { storeRoot: projectRoot, executionRoot } = roots;
  let abs: string;
  if (isAbsolute(path)) {
    abs = path;
  } else {
    const fromExecution = resolvePath(executionRoot, path);
    abs = existsSync(fromExecution) ? fromExecution : resolvePath(projectRoot, path);
  }
  if (!existsSync(abs)) {
    return {
      ok: false,
      reason:
        `test-run file does not exist: ${path} ` +
        `(looked in ${executionRoot}${executionRoot === projectRoot ? '' : ` and ${projectRoot}`})`,
      codeName: 'E_EVIDENCE_INVALID',
    };
  }
  let content: Buffer;
  try {
    content = await readFile(abs);
  } catch (err) {
    return {
      ok: false,
      reason: `Cannot read test-run file: ${err instanceof Error ? err.message : String(err)}`,
      codeName: 'E_EVIDENCE_INVALID',
    };
  }
  // T14124: one reader for every format, shared with typed gates' minCount.
  // T14161: a TAP report's file names resolve in the caller's tree.
  const text = content.toString('utf-8');
  const read = readTestReport(text, { cwd: executionRoot });
  if (read === null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      return {
        ok: false,
        reason:
          'test-run file is not valid JSON, JUnit XML or libtest JSON lines (or node:test TAP): ' +
          `${err instanceof Error ? err.message : String(err)}`,
        codeName: 'E_EVIDENCE_INVALID',
      };
    }
    return {
      ok: false,
      reason:
        parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
          ? `test-run file is not a JSON object. Expected test counts: ${TEST_RUN_SHAPE_HINT}`
          : `test-run report has no test counts. Expected one of: ${TEST_RUN_SHAPE_HINT}; ` +
            "e.g. vitest's --reporter=json --outputFile, Playwright's --reporter=json, or " +
            '{"total":43,"passed":42,"failed":0,"skipped":1}',
      codeName: 'E_EVIDENCE_INVALID',
    };
  }
  if (!read.ok) return { ok: false, reason: read.reason, codeName: read.codeName };
  return { ok: true, abs, content, parsed: read.report, counts: read.counts };
}

/**
 * T14097: refuse a test run in a checkout whose workspace packages resolve
 * into another checkout (its tests would run that checkout's build) or whose
 * dist was built from other source (T14123), and warn when a dependency's
 * build is borrowed from a checkout with identical source. Null when the run
 * may proceed.
 *
 * @param root - The tree the run is about (any directory inside the checkout).
 * @param testFiles - Test files the run names, to scope the check; all packages when empty.
 */
async function workspaceResolutionRefusal(
  root: string,
  testFiles: readonly string[] = [],
): Promise<AtomValidation | null> {
  const {
    borrowedBuildWarning,
    checkoutRootOf,
    checkWorkspaceResolution,
    packagesNamedByTestArgs,
    UNSTAMPED_DIST_FIX,
    unstampedDistWarning,
    workspaceResolutionError,
  } = await import('./workspace-resolution.js');
  const checkout = checkoutRootOf(root) ?? root;
  const report = checkWorkspaceResolution(
    checkout,
    packagesNamedByTestArgs(checkout, checkout, testFiles),
  );
  const refused = workspaceResolutionError(report);
  // @sync-invariant none:input-shape a test run against another checkout's build, or a dist built from other source, is refused before anything is written
  if (refused !== null) return { ok: false, reason: refused.message, codeName: refused.codeName };
  const borrowed = borrowedBuildWarning(report);
  if (borrowed !== null)
    pushWarning({
      // @sync-invariant none:input-shape a warning only; nothing is refused or written
      code: 'W_WORKSPACE_BORROWED_BUILD',
      severity: 'warn',
      message: borrowed,
      context: { root: checkout },
    });
  const unstamped = unstampedDistWarning(report);
  if (unstamped !== null)
    pushWarning({
      // @sync-invariant none:input-shape a warning only; nothing is refused or written
      code: 'W_WORKSPACE_UNSTAMPED_DIST',
      severity: 'warn',
      message: unstamped,
      context: { root: checkout, fix: UNSTAMPED_DIST_FIX },
    });
  return null;
}

/**
 * Validate a `test-run:` report: its counts, then bound to the change.
 * `siblings` are every `test-run:` path of the same evidence write (T14031):
 * the change's coverage is judged over the test files all of them passed, so
 * a vitest report and a Playwright report together cover unit and e2e files.
 * Each sibling is still validated on its own by its own atom.
 */
async function validateTestRun(
  path: string,
  roots: EvidenceRoots,
  taskId?: string,
  siblings: readonly string[] = [],
): Promise<AtomValidation> {
  const { storeRoot: projectRoot, executionRoot } = roots;
  const read = await readTestRunReport(path, roots);
  if (!read.ok) return read;
  const { abs, content, parsed, counts } = read;
  const sha256 = createHash('sha256').update(content).digest('hex');
  if (counts.failure !== undefined)
    return {
      ok: false,
      reason: `test-run reports ${counts.failure}`,
      codeName: 'E_EVIDENCE_TESTS_FAILED',
    };
  const { total, failed, passed, notRun: pending } = counts;
  // Both spellings are checked: a report carrying exit 0 and exitCode 1 failed
  // (T13136 review).
  let exit: number | undefined;
  for (const exitKey of ['exit', 'exitCode'] as const) {
    const exitValue = parsed[exitKey];
    if (!present(exitValue)) continue;
    if (!(typeof exitValue === 'number' && Number.isInteger(exitValue))) {
      return {
        ok: false,
        reason: `test-run report's "${exitKey}" is ${JSON.stringify(exitValue)}; an exit code must be a number`,
        codeName: 'E_EVIDENCE_INVALID',
      };
    }
    if (exit === undefined || exitValue !== 0) exit = exitValue;
  }

  if (total === 0) {
    return {
      ok: false,
      reason: `test-run reports zero total tests (no tests were executed): ${counts.shape.total} is 0`,
      codeName: 'E_EVIDENCE_TESTS_FAILED',
    };
  }
  if (exit !== undefined && exit !== 0) {
    return {
      ok: false,
      reason: `test-run reports exit code ${exit}`,
      codeName: 'E_EVIDENCE_TESTS_FAILED',
    };
  }
  if (failed > 0) {
    return {
      ok: false,
      reason: `test-run reports ${failed} failed tests`,
      codeName: 'E_EVIDENCE_TESTS_FAILED',
    };
  }
  // T12965 review: a run whose every test was skipped, filtered out (`-t`)
  // or todo has a positive total and no failure, yet proves nothing.
  if (passed === 0) {
    return {
      ok: false,
      reason:
        'test-run reports no passed tests (every test was skipped, filtered out or todo), so nothing was shown to pass',
      codeName: 'E_EVIDENCE_TESTS_FAILED',
    };
  }
  if (Array.isArray(parsed.testResults)) {
    const notPassing = parsed.testResults.filter(
      (tr) => tr.status && tr.status !== 'passed' && tr.status !== 'skipped',
    );
    if (notPassing.length > 0) {
      return {
        ok: false,
        reason: `test-run contains ${notPassing.length} non-passing suites`,
        codeName: 'E_EVIDENCE_TESTS_FAILED',
      };
    }
  }

  // T12965: bind the report to the change it claims to test. A report older
  // than the change, or not covering it, is refused; HEAD, the tree hash and
  // the covered files are recorded so `cleo complete` can refuse it once the
  // tree moves. See test-run-binding.ts for exactly what this guarantees (and
  // what it does not). A non-git root records no binding.
  // T12965 review M2: with a task in context, bind in the task's change-set
  // root — its worktree when one is registered — the one root `cleo done`
  // and `cleo complete` recompute the tree in, wherever each is run from.
  const bindRoot = taskId
    ? (await import('./change-set.js')).resolveChangeSetRoot(projectRoot, taskId).root
    : executionRoot;
  // T13703: a checkout git cannot open with GIT_* ignored would judge nothing.
  const broken = brokenWorkTreeReason(bindRoot);
  // @sync-invariant none:input-shape a bind root git cannot open is refused before anything is written
  if (broken) return { ok: false, reason: broken, codeName: E_EVIDENCE_GIT_ROOT };
  const testFiles = coveredTestFiles(parsed, bindRoot);
  // T14097: never record a receipt from a checkout testing another one's build.
  const foreign = await workspaceResolutionRefusal(bindRoot, testFiles);
  if (foreign !== null) return foreign;
  // T14031: the other reports of this write cover the change with this one.
  const siblingFiles: string[] = [];
  for (const sibling of siblings) {
    if (sibling === path) continue;
    const other = await readTestRunReport(sibling, roots);
    if (!other.ok) continue;
    siblingFiles.push(...coveredTestFiles(other.parsed, bindRoot));
  }
  // The tree hash is the tool cache's (T12958), so a bound test-run and a
  // cached tool run of the same content agree.
  const capture = await captureTree(bindRoot, await typedGateInputs(projectRoot, taskId, bindRoot));
  // @sync-invariant none:input-shape a runtime-path declaration covering a protected input is refused before anything is written
  if (capture.refusal) return { ok: false, ...capture.refusal };
  const treeHash = capture.tree;
  const headSha = treeHash ? await captureHead(bindRoot) : null;
  const identity = treeHash && headSha ? { treeHash, headSha } : null;
  let untestedPackages: string[] = [];
  let runHeadSha: string | undefined;
  let configPaths: string[] = [];
  let typecheckDirs: string[] = [];
  let untrackedSetAside: string[] = [];
  if (identity) {
    const binding = bindTestRunReport(
      parsed,
      abs,
      bindRoot,
      siblingFiles.length > 0 ? [...new Set([...testFiles, ...siblingFiles])].sort() : testFiles,
    );
    if (!binding.ok) return { ok: false, reason: binding.reason, codeName: binding.codeName };
    untestedPackages = binding.untestedPackages;
    runHeadSha = binding.runHeadSha;
    configPaths = binding.configPaths ?? [];
    typecheckDirs = binding.typecheckDirs ?? [];
    untrackedSetAside = binding.untrackedSetAside ?? [];
  }
  if (testFiles.length > TEST_RUN_MAX_RECORDED_FILES)
    pushWarning({
      // @sync-invariant none:input-shape a warning only; nothing is refused or written
      code: 'W_TEST_RUN_LIST_CUT',
      severity: 'warn',
      message: `test-run:${path} passed ${testFiles.length} test files; only the first ${TEST_RUN_MAX_RECORDED_FILES} names are recorded. cleo complete reads the full list from the report, so keep it unchanged on this device until the task is done.`,
      context: { path: abs },
    });
  return {
    ok: true,
    atom: {
      kind: 'test-run',
      // T12476: `path` exactly as supplied; `resolvedPath` is the report that
      // was hashed, which re-validation reads regardless of cwd. DEVICE-LOCAL:
      // an absolute path on this device, never authoritative cross-device.
      path,
      resolvedPath: abs,
      sha256,
      passCount: passed,
      failCount: failed,
      skipCount: pending,
      ...(identity ? { headSha: identity.headSha, treeHash: identity.treeHash } : {}),
      ...(runHeadSha ? { runHeadSha } : {}),
      ...(testFiles.length > 0
        ? {
            testFiles: testFiles.slice(0, TEST_RUN_MAX_RECORDED_FILES),
            testFileCount: testFiles.length,
          }
        : {}),
      ...(untestedPackages.length > 0 ? { untestedPackages } : {}),
      ...(configPaths.length > 0 ? { configPaths } : {}),
      ...(typecheckDirs.length > 0 ? { typecheckDirs } : {}),
      ...(capture.runtimeExcluded.length > 0
        ? { runtimeExcluded: [...capture.runtimeExcluded] }
        : {}),
      ...(untrackedSetAside.length > 0 ? { untrackedSetAside } : {}),
    },
  };
}

/**
 * Validate a `qa-run:` receipt (T13427): exit 0 and no errors, then bound to
 * the change in the task's change-set root — see `qa-run-binding.ts` for
 * exactly what that guarantees. A non-git root records no binding.
 */
async function validateQaRun(
  path: string,
  roots: EvidenceRoots,
  taskId?: string,
): Promise<AtomValidation> {
  const { storeRoot: projectRoot, executionRoot } = roots;
  // Resolved as a test-run path is (gh#1226): the caller's tree first.
  const abs = isAbsolute(path)
    ? path
    : existsSync(resolvePath(executionRoot, path))
      ? resolvePath(executionRoot, path)
      : resolvePath(projectRoot, path);
  let content: Buffer;
  try {
    content = await readFile(abs);
  } catch (err) {
    return {
      ok: false,
      reason: existsSync(abs)
        ? `Cannot read qa-run receipt: ${err instanceof Error ? err.message : String(err)}`
        : `qa-run receipt does not exist: ${path} (looked in ${executionRoot}${executionRoot === projectRoot ? '' : ` and ${projectRoot}`})`,
      codeName: 'E_EVIDENCE_INVALID',
    };
  }
  const sha256 = createHash('sha256').update(content).digest('hex');
  const { bindQaRunReceipt, parseQaRunReceipt, QA_RUN_SHAPE_HINT } = await import(
    './qa-run-binding.js'
  );
  let raw: unknown;
  try {
    raw = JSON.parse(content.toString('utf-8'));
  } catch (err) {
    return {
      ok: false,
      reason: `qa-run receipt is not valid JSON (${err instanceof Error ? err.message : String(err)}). Expected: ${QA_RUN_SHAPE_HINT}`,
      codeName: 'E_EVIDENCE_INVALID',
    };
  }
  const parsed = parseQaRunReceipt(raw);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, codeName: parsed.codeName };
  const { receipt } = parsed;
  const bindRoot = taskId
    ? (await import('./change-set.js')).resolveChangeSetRoot(projectRoot, taskId).root
    : executionRoot;
  // T13703: a checkout git cannot open with GIT_* ignored would judge nothing.
  const brokenRoot = brokenWorkTreeReason(bindRoot);
  // @sync-invariant none:input-shape a bind root git cannot open is refused before anything is written
  if (brokenRoot) return { ok: false, reason: brokenRoot, codeName: E_EVIDENCE_GIT_ROOT };
  const capture = await captureTree(bindRoot, await typedGateInputs(projectRoot, taskId, bindRoot));
  // @sync-invariant none:input-shape a runtime-path declaration covering a protected input is refused before anything is written
  if (capture.refusal) return { ok: false, ...capture.refusal };
  const treeHash = capture.tree;
  const headSha = treeHash ? await captureHead(bindRoot) : null;
  let gaps: {
    uncovered: string[];
    uncoveredPackages: string[];
    nonCodeChange?: boolean;
    configPaths?: string[];
    untrackedSetAside?: string[];
    owedChecks?: { typecheck: string[]; lint: string[] };
  } | null = null;
  if (treeHash && headSha) {
    const binding = bindQaRunReceipt(receipt, abs, bindRoot);
    if (!binding.ok) return { ok: false, reason: binding.reason, codeName: binding.codeName };
    gaps = binding;
  }
  return {
    ok: true,
    atom: {
      kind: 'qa-run',
      path,
      resolvedPath: abs,
      sha256,
      check: receipt.kind,
      command: receipt.command,
      roots: receipt.roots,
      ...(receipt.toolName ? { toolName: receipt.toolName } : {}),
      ...(receipt.toolVersion ? { toolVersion: receipt.toolVersion } : {}),
      ...(treeHash && headSha ? { headSha, treeHash } : {}),
      ...(capture.runtimeExcluded.length > 0
        ? { runtimeExcluded: [...capture.runtimeExcluded] }
        : {}),
      // T13580: judged with the other receipts of this kind (qaRunUnionGapReason).
      ...(gaps && gaps.uncovered.length > 0 ? { uncovered: gaps.uncovered } : {}),
      ...(gaps && gaps.uncoveredPackages.length > 0
        ? { uncoveredPackages: gaps.uncoveredPackages }
        : {}),
      ...(gaps?.nonCodeChange ? { nonCodeChange: true } : {}),
      ...(gaps?.configPaths ? { configPaths: gaps.configPaths } : {}),
      ...(gaps?.untrackedSetAside ? { untrackedSetAside: gaps.untrackedSetAside } : {}),
      ...(gaps?.owedChecks ? { owedChecks: gaps.owedChecks } : {}),
    },
  };
}

/**
 * Files the task's typed gates captured as inputs, relative to the bound
 * checkout (T13554): `evidence.runtimePaths` may never cover one. Best-effort;
 * an unreadable store yields none (the fixed protected inputs still apply).
 */
async function typedGateInputs(
  storeRoot: string,
  taskId: string | undefined,
  bindRoot: string,
): Promise<string[]> {
  if (!taskId) return [];
  try {
    const canonicalRoot = resolveCanonicalProjectRoot(storeRoot);
    const { getTaskAccessor } = await import('../store/data-accessor.js');
    const task = await (await getTaskAccessor(canonicalRoot)).loadSingleTask(taskId);
    const inside = (root: string, path: string): string | null => {
      const rel = relative(root, path);
      return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
        ? rel.split(sep).join('/')
        : null;
    };
    return (task?.verification?.gateResults ?? [])
      .flatMap((result) => result.binding?.artifacts ?? [])
      .map((artifact) => inside(bindRoot, artifact.path) ?? inside(canonicalRoot, artifact.path))
      .filter((rel): rel is string => rel !== null);
  } catch {
    return [];
  }
}

/** Run git in `cwd`, returning trimmed stdout, or null on failure. */
function gitOutput(cwd: string, args: readonly string[]): string | null {
  try {
    return execQuerySync(
      'git',
      args,
      boundedExecOptions({
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    ).trim();
  } catch {
    return null;
  }
}

/**
 * The task's own merged change at `sha` (T13781, review of #2302): `sha` must
 * be the merge commit of a `pr:` atom, or one of the `commit:` atoms, recorded
 * on the task's `implemented` gate. A PR's change is its changed paths, read at
 * its merge; the commits' change is the union of their own diffs, read at the
 * newest. Any other commit is refused, however its diff looks.
 */
function taskOwnChange(
  root: string,
  context: EvidenceValidationContext | undefined,
  sha: string,
): { ok: true; files: string[]; read: string } | { ok: false; reason: string } {
  const implemented = context?.task.verification?.evidence?.implemented?.atoms ?? [];
  const pr = implemented.find(
    (a): a is Extract<EvidenceAtom, { kind: 'pr' }> =>
      a.kind === 'pr' && a.mergeCommitSha === sha && (a.changedPaths?.length ?? 0) > 0,
  );
  if (pr) return { ok: true, files: [...(pr.changedPaths ?? [])].sort(), read: sha };
  const commits = implemented.flatMap((a) => (a.kind === 'commit' ? [a.sha] : []));
  if (!commits.includes(sha))
    return {
      ok: false,
      reason:
        `tool:config-schema judges a merged change only at the task's own commit: ${sha.slice(0, 12)} ` +
        "is neither a commit: nor a pr: merge recorded on this task's implemented gate. Record " +
        'implemented first, then name one of its commit:/pr: atoms with tool:config-schema.',
    };
  const files = new Set<string>();
  for (const commit of commits) {
    const diff = gitOutput(root, ['diff', '--name-only', '--no-renames', `${commit}^1`, commit]);
    if (diff === null)
      return {
        ok: false,
        reason: `tool:config-schema cannot read the change of ${commit.slice(0, 12)} in ${root}.`,
      };
    for (const path of diff.split('\n').filter(Boolean)) files.add(path);
  }
  const newest = gitOutput(root, ['rev-list', '-1', '--date-order', ...commits]);
  if (!newest)
    return { ok: false, reason: `tool:config-schema cannot order the task's commits in ${root}.` };
  return { ok: true, files: [...files].sort(), read: newest };
}

/**
 * `tool:config-schema` (T13758): CLEO validates each changed CLEO-owned config
 * file against its CLEO schema, pinned to the tree like a qa-run receipt.
 *
 * On a change that also touches other paths (T13778) it validates the config
 * files and records the rest as `otherPaths`; the gate then requires another
 * result for them (`checkTaskEvidenceContext`). With no change against the
 * default branch (already merged, T13781) it judges the merge commit(s) of the
 * write's `pr:` atoms, else its `commit:` atom, reading each file at that
 * commit, and records `configSchemaCommit` instead of a tree pin.
 */
async function validateConfigSchema(
  roots: EvidenceRoots,
  context?: EvidenceValidationContext,
  siblingCommitSha?: string,
): Promise<AtomValidation> {
  const { cleoConfigSchemaFor, scopedChangedPaths } = await import('./affected-packages.js');
  const root = context?.task.id
    ? (await import('./change-set.js')).resolveChangeSetRoot(roots.storeRoot, context.task.id).root
    : roots.executionRoot;
  let changed = scopedChangedPaths(root)?.paths ?? [];
  // T13781: a merged change is judged at the commit(s) the write names, and
  // only when they are the task's OWN change (review of #2302): the change is
  // what the task merged, never an arbitrary commit's diff.
  const prs = (context?.artifactPrs ?? []).filter((p) => (p.changedPaths?.length ?? 0) > 0);
  let anchors: string[] = [];
  let commitOf = (_path: string): string | undefined => undefined;
  if (changed.length === 0 && prs.length > 0) {
    // pr: atoms of this write: the gate refuses one not linked to the task.
    anchors = prs.map((p) => p.mergeCommitSha);
    changed = [...new Set(prs.flatMap((p) => p.changedPaths ?? []))].sort();
    commitOf = (path) => prMergeCommitForPath(prs, path);
  } else if (changed.length === 0 && siblingCommitSha) {
    const own = taskOwnChange(root, context, siblingCommitSha);
    if (!own.ok) return { ok: false, codeName: 'E_EVIDENCE_INSUFFICIENT', reason: own.reason };
    anchors = [own.read];
    changed = own.files;
    commitOf = () => own.read;
  }
  const config = changed.filter((p) => cleoConfigSchemaFor(p) !== null);
  if (config.length === 0) {
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
      reason:
        changed.length === 0
          ? 'tool:config-schema needs a change to judge: no change against the default branch was found. ' +
            'For an already-merged change, name it in the same write: --evidence "commit:<sha>;tool:config-schema" or "pr:<n>;tool:config-schema".'
          : `tool:config-schema validates CLEO config (.cleo/project-context.json, .cleo/config.json); this change touches none (${changed.slice(0, 5).join(', ')}).`,
    };
  }
  const { resolveSchemaPath } = await import('../schema-management.js');
  const { checkSchema } = await import('../json-schema-validator.js');
  const failures: string[] = [];
  for (const path of config) {
    const schemaName = cleoConfigSchemaFor(path) as string;
    const schemaPath = resolveSchemaPath(schemaName);
    if (!schemaPath)
      return {
        ok: false,
        codeName: 'E_EVIDENCE_TOOL_UNAVAILABLE',
        reason: `tool:config-schema cannot find CLEO's ${schemaName} to validate ${path}.`,
      };
    let data: unknown;
    try {
      const at = anchors.length > 0 ? commitOf(path) : undefined;
      const text = at
        ? gitOutput(root, ['show', `${at}:${path}`])
        : await readFile(resolvePath(root, path), 'utf-8');
      if (text === null) {
        failures.push(`${path}: not readable at ${at?.slice(0, 12)}`);
        continue;
      }
      data = JSON.parse(text);
    } catch (err) {
      failures.push(`${path}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const schema = JSON.parse(await readFile(schemaPath, 'utf-8')) as Record<string, unknown>;
    for (const error of checkSchema(data, schema)) failures.push(`${path}: ${error}`);
    // T14039: a tool command that cannot run without a shell is a config error.
    if (schemaName === 'project-context.schema.json') {
      const { projectContextCommandProblems } = await import('./tool-resolver.js');
      for (const problem of projectContextCommandProblems(data))
        failures.push(`${path}: ${problem}`);
    }
  }
  if (failures.length > 0)
    return {
      ok: false,
      codeName: 'E_EVIDENCE_TOOL_FAILED',
      reason: `tool:config-schema: CLEO's schema check failed:\n  - ${failures.join('\n  - ')}`,
    };
  const otherPaths = changed.filter((p) => cleoConfigSchemaFor(p) === null);
  const rest = otherPaths.length > 0 ? { otherPaths } : {};
  if (anchors.length > 0)
    return {
      ok: true,
      atom: {
        kind: 'tool',
        tool: 'config-schema',
        exitCode: 0,
        configSchema: config,
        configSchemaCommit: anchors.at(-1)!,
        ...rest,
      },
    };
  const treeHash = (await captureTree(root)).tree;
  if (!treeHash)
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
      reason: `tool:config-schema cannot pin its result: the tree of ${root} cannot be computed.`,
    };
  return {
    ok: true,
    atom: {
      kind: 'tool',
      tool: 'config-schema',
      exitCode: 0,
      configSchema: config,
      treeHash,
      ...rest,
    },
  };
}

async function validateTool(
  tool: string,
  roots: EvidenceRoots,
  context?: EvidenceValidationContext,
  siblingCommitSha?: string,
): Promise<AtomValidation> {
  if (tool === 'config-schema') return validateConfigSchema(roots, context, siblingCommitSha);
  // T13745: no test reads a non-code-only change (docs, editor settings), so
  // the gate is satisfied by absence, recorded with the paths, never by a
  // suite. Pinned to the tree like a test-run: once the tree moves (code
  // added after verify), testsPassedSupersededReason refuses it at complete.
  if (tool === 'test' || tool === 'test-affected') {
    const { isNonCodeOnlyChange, scopedChangedPaths } = await import('./affected-packages.js');
    const root = context?.task.id
      ? (await import('./change-set.js')).resolveChangeSetRoot(roots.storeRoot, context.task.id)
          .root
      : roots.executionRoot;
    const scoped = scopedChangedPaths(root);
    const changed = scoped?.paths ?? [];
    const treeHash = isNonCodeOnlyChange(changed) ? (await captureTree(root)).tree : null;
    if (treeHash) {
      return {
        ok: true,
        atom: {
          kind: 'tool',
          tool,
          exitCode: 0,
          notApplicable: true,
          nonCodeChange: true,
          treeHash,
          // T14125: a stray untracked code file is not this change; once one
          // is committed, `cleo complete` refuses this result.
          ...(scoped && scoped.untrackedSetAside.length > 0
            ? { untrackedSetAside: scoped.untrackedSetAside }
            : {}),
          reason: `no test reads this change: it touches only non-code files (${changed.join(', ')})`,
        },
      };
    }
  }
  if (tool === 'test-affected') return validateAffectedTests(roots, context?.task);
  // T12959: `tool:test` runs the affected packages first when a template is
  // declared; the full suite runs only when that scope cannot be trusted, and
  // the atom says which scope ran and why.
  let fullScopeReason: string | null | undefined;
  if (tool === 'test') {
    const { planScopedTestRun } = await import('./affected-packages.js');
    const task = context?.task;
    const plan = await planScopedTestRun(roots.storeRoot, roots.executionRoot, {
      wait: true,
      ...(task
        ? {
            mergeState: async () => {
              const { taskChangeMergeState } = await import('./affected-scope.js');
              return taskChangeMergeState(task, roots.storeRoot, {
                executionRoot: roots.executionRoot,
              });
            },
          }
        : {}),
    });
    if (plan.scope === 'affected') {
      return runAffectedTests('test', plan.run, roots, context?.task.id);
    }
    if (plan.scope === 'pending') {
      return {
        ok: false,
        codeName: 'E_EVIDENCE_TOOL_BUSY',
        reason: `tool:test could not resolve its affected scope yet: ${plan.reason} Retry the verify shortly.`,
      };
    }
    fullScopeReason = plan.reason;
  }
  const { storeRoot: projectRoot, executionRoot } = roots;
  // T12633: project-context lives in the store; package.json scripts and
  // tsconfig describe the code under test, so they are read where it runs.
  // T13779: a change that edits project-context.json is judged by the default branch's commands.
  const { evidenceProjectContext } = await import('./affected-packages.js');
  const resolution = resolveToolCommand(tool, projectRoot, {
    executionRoot,
    projectContext: evidenceProjectContext(projectRoot, executionRoot),
  });

  // T12083: the project has no such toolchain. This is a fact about the
  // project, not a failure of the work — a plain JavaScript project cannot
  // typecheck, and demanding it means no task in that project can ever be
  // completed however correct the work is.
  //
  // Recorded as a first-class `not-applicable` atom rather than silently
  // passed: the audit trail must show that the gate was satisfied by absence
  // and say WHY, so a project that later adopts the toolchain starts being
  // held to it automatically. Rigour is unchanged wherever the tool exists —
  // applicability is only consulted for guessed language defaults, never for a
  // command the operator declared.
  if (!resolution.ok && resolution.codeName === 'E_TOOL_NOT_APPLICABLE') {
    return {
      ok: true,
      atom: { kind: 'tool', tool, exitCode: 0, notApplicable: true, reason: resolution.reason },
    };
  }

  if (!resolution.ok) {
    return {
      ok: false,
      reason: resolution.reason,
      // T14039: a declared command with shell syntax is a config error, not a missing tool.
      codeName:
        resolution.codeName === 'E_TOOL_UNKNOWN' || resolution.codeName === 'E_TOOL_COMMAND_INVALID'
          ? 'E_EVIDENCE_INVALID'
          : 'E_EVIDENCE_TOOL_UNAVAILABLE',
    };
  }

  // T12633: a checker that provably checks nothing is not evidence. Decided
  // BEFORE the cache lookup, so a pass cached for the vacuous command (every
  // `npx tsc --noEmit` against a references-only tsconfig) is never served.
  const staticVacuity = detectStaticVacuity(resolution.command, executionRoot);
  if (staticVacuity !== null) {
    return {
      ok: false,
      reason:
        `Tool "${tool}" → ${resolution.command.cmd} ${resolution.command.args.join(' ')} ` +
        `(${resolution.command.source}) is VACUOUS: ${staticVacuity} Fix: ${VACUOUS_TOOL_FIX}`,
      codeName: 'E_EVIDENCE_TOOL_VACUOUS',
    };
  }

  // gh#1220/#1226/#1230: spawn in — and fingerprint against — the tree the
  // operator actually invoked from, not the shared store root. gh#1365: the
  // root arrives as a parameter now; it is NOT re-resolved here.
  // T13132: a heavy tool here runs the whole project (the affected scope
  // returned above); status marks it scope=full with its task.
  const taskId = context?.task.id;
  if (resolution.command.canonical === 'test') {
    const foreign = await workspaceResolutionRefusal(executionRoot);
    if (foreign !== null) return foreign;
  }
  const result = await runToolCached(resolution.command, projectRoot, {
    executionRoot,
    semaphoreOptions: {
      ...(isHeavyTool(resolution.command.canonical) ? { scope: 'full' as const } : {}),
      ...(taskId !== undefined ? { task: taskId } : {}),
    },
  });

  // T12025: wall-clock child-process deadline exceeded — the tool was
  // terminated and the lock released. Signal retry; do NOT record a partially
  // captured gate.
  if (result.timedOut) {
    const envKey = `CLEO_TOOL_TIMEOUT_${resolution.command.canonical.toUpperCase().replace(/-/g, '_')}`;
    const deadlineMs = resolveSpawnTimeoutMs(resolution.command.canonical);
    return {
      ok: false,
      reason:
        `Tool "${tool}" → ${resolution.command.cmd} ${resolution.command.args.join(' ')} ` +
        `exceeded its ${Math.round(deadlineMs / 1000)}s wall-clock deadline in ${result.executionRoot} ` +
        `and was terminated. No result was captured, so nothing was cached. ` +
        `RETRYING UNCHANGED WILL FAIL IDENTICALLY and will re-run the whole tool first — ` +
        `raise the deadline with ${envKey}=<milliseconds> (e.g. ${envKey}=1800000 for 30 min) ` +
        `and verify again.`,
      codeName: 'E_EVIDENCE_TOOL_TIMEOUT',
    };
  }

  // T12025 (lock contention): the per-key cache lock was held by another
  // process and could not be acquired within the fail-fast retry window.
  // Return a typed actionable result so the orchestrator can retry; do NOT
  // record a partially captured gate.
  if (result.lockBusy) {
    return {
      ok: false,
      reason:
        `Tool "${tool}" → ${resolution.command.cmd} ${resolution.command.args.join(' ')} ` +
        `could not acquire the evidence cache lock — another process is currently ` +
        `running this tool. The semaphore slot is released — retry the verify shortly.`,
      codeName: 'E_EVIDENCE_TOOL_BUSY',
    };
  }

  // gh#1381 / T12989: killed after it started, for resources or by a signal.
  const killed = killedValidation(
    `Tool "${tool}" → ${resolution.command.cmd} ${resolution.command.args.join(' ')}`,
    resolution.command.canonical,
    result,
  );
  if (killed !== null) return killed;

  // gh#1397: CLEO wraps `test` and `build` in a systemd scope of its own
  // making (T12116). When that wrapper cannot start, `systemd-run` exits 1
  // WITHOUT ever running the tool — and 1 is also what a suite with a failing
  // test exits with, so the branch below reported "your tests failed" for a
  // harness that never ran. Five occurrences of gh#1396 were diagnosed as a
  // flaky suite for exactly this reason.
  //
  // The code this returns is not new: `E_EVIDENCE_TOOL_UNAVAILABLE` has always
  // been the right answer. What was missing was a route into it, because the
  // existing guard keys on `exitCode === null` and `systemd-run` itself starts
  // perfectly well before failing.
  if (result.harnessFailure !== null) {
    return {
      ok: false,
      reason:
        `Tool "${tool}" did NOT run. CLEO's own memory-confinement wrapper failed to ` +
        `start it in ${result.executionRoot}: ${result.harnessFailure} ` +
        `This is a CLEO harness failure, not a verdict on the tool — the suite never ` +
        `executed, so this says nothing about whether it passes. Nothing was cached. ` +
        `Set ${DISABLE_ENV}=1 to run the tool unconfined and get a real result.`,
      codeName: 'E_EVIDENCE_TOOL_UNAVAILABLE',
    };
  }

  if (result.exitCode === null) {
    return {
      ok: false,
      reason:
        `Tool "${tool}" → ${resolution.command.cmd} ${resolution.command.args.join(' ')} ` +
        `could not be executed in ${result.executionRoot} — the process never started ` +
        `(binary missing, not executable, or spawn error). No signal was delivered, so ` +
        `it did not run and get killed.` +
        // gh#1397: `spawnCmd` used to discard Node's error object, so this
        // message could only list the three possibilities. It now names which.
        (result.stderrTail ? ` Reason: ${result.stderrTail}` : ''),
      codeName: 'E_EVIDENCE_TOOL_UNAVAILABLE',
    };
  }

  if (result.exitCode !== 0) {
    const tail = tailString(`${result.stdoutTail}\n${result.stderrTail}`, 512);
    return {
      ok: false,
      reason:
        `Tool "${tool}" → ${[resolution.command.cmd, ...resolution.command.args].join(' ')} ` +
        `(${resolution.command.source}) exited with code ${result.exitCode}` +
        `${result.cacheHit ? ' (cached)' : ''} in ${result.executionRoot}. Tail: ${tail}`,
      codeName: 'E_EVIDENCE_TOOL_FAILED',
    };
  }

  // T12633: exit 0 from a direct `tsc` run is only a pass if it compiled
  // something. `--listFilesOnly` answers that without re-checking.
  if (probeTscFileCount(resolution.command, result.executionRoot) === 0) {
    return {
      ok: false,
      reason:
        `Tool "${tool}" → ${resolution.command.cmd} ${resolution.command.args.join(' ')} ` +
        `exited 0 but is VACUOUS: \`--listFilesOnly\` reports 0 project files in ` +
        `${result.executionRoot}, so it checked nothing. Fix: ${VACUOUS_TOOL_FIX}`,
      codeName: 'E_EVIDENCE_TOOL_VACUOUS',
    };
  }

  return {
    ok: true,
    atom: {
      kind: 'tool',
      tool,
      exitCode: 0,
      stdoutTail: result.stdoutTail,
      ...(await toolRunAtomFields(result)),
      ...(fullScopeReason !== undefined
        ? { scope: 'full' as const, ...(fullScopeReason ? { scopeReason: fullScopeReason } : {}) }
        : {}),
    },
  };
}

/**
 * Run facts every passing `tool` atom carries (T12958 · T12961): the tree
 * hash the run measured, whether it was a cache hit, and — for a pass that
 * needed its one full retry — the `flaky` files, so a flaky pass stays
 * visible to gates instead of reading as a clean one.
 */
async function toolRunAtomFields(result: ToolRunResult): Promise<{
  treeHash?: string;
  headSha?: string;
  cacheHit: boolean;
  flaky?: string[];
  resources?: HeavyToolResourcePlan;
}> {
  // T13003: the HEAD the run measured, so boundHeadGapReason can refuse a run
  // on a checkout that lacks the task's implemented commits.
  const headSha = result.treeHash ? await captureHead(result.executionRoot) : null;
  return {
    ...(result.treeHash ? { treeHash: result.treeHash } : {}),
    ...(headSha ? { headSha } : {}),
    cacheHit: result.cacheHit,
    ...(result.flaky ? { flaky: result.flaky } : {}),
    // T13122: the heap and worker count the run got, and why — including an
    // inherited NODE_OPTIONS heap or worker count clamped to the budget.
    ...(result.resources ? { resources: result.resources } : {}),
  };
}

/**
 * One sentence naming the heap and worker plan a memory-bound tool ran under
 * (T13122), for a message about a kill; `''` for any other tool.
 */
/**
 * The `E_EVIDENCE_TOOL_KILLED` validation for a tool run that started and was
 * killed, by a signal or for resources (a wrapper's exit 128 + n, a heap OOM
 * the runner caught), else `null` (T13013). One message for every path that
 * runs a tool (`tool:<name>`, the affected-tests run, `cleo done`), naming the
 * systemd memory ceiling when one applies ({@link describeMemoryLimit}) and
 * where the heap is really set.
 *
 * gh#1381: a tool killed after it started is a different fact from a tool
 * that never started; "binary missing" sent operators hunting a binary that
 * was present.
 *
 * @param label - How the run is named: `Tool "test" → pnpm run test`.
 * @param canonical - The canonical tool, for the memory ceiling.
 * @param result - The run.
 * @returns The failed validation, or `null` when the run was not killed.
 *
 * @task T13013
 */
export function killedValidation(
  label: string,
  canonical: CanonicalTool,
  result: Pick<
    ToolRunResult,
    | 'signal'
    | 'resourceKill'
    | 'durationMs'
    | 'executionRoot'
    | 'stdoutTail'
    | 'stderrTail'
    | 'resources'
  >,
): Extract<AtomValidation, { ok: false }> | null {
  const how =
    result.signal !== null
      ? `by ${result.signal}`
      : result.resourceKill !== null
        ? `for resources (${result.resourceKill})`
        : null;
  if (how === null) return null;
  const output = `${result.stdoutTail}\n${result.stderrTail}`.trim();
  return {
    ok: false,
    reason:
      `${label} RAN for ${Math.round(result.durationMs / 1000)}s in ${result.executionRoot} and was ` +
      `KILLED ${how}. The command started, so this is not a resolution problem and not a ` +
      `verdict on the code; nothing was cached.${describeMemoryLimit(canonical)}` +
      `${resourcePlanNote(result)} Raise the heap with ${HEAVY_HEAP_ENV}=<MiB> or lower the ` +
      `worker count with ${HEAVY_WORKERS_ENV}=<n> (both are in the cache key, so the retry ` +
      `runs fresh). A heap set by the test config (a vitest execArgv such as ` +
      `--max-old-space-size in vitest.memory-safe) binds each worker and NODE_OPTIONS does ` +
      `not override it: raise it there.` +
      (output ? ` Last output: ${tailString(output, 512)}` : ''),
    codeName: 'E_EVIDENCE_TOOL_KILLED',
  };
}

function resourcePlanNote(result: Pick<ToolRunResult, 'resources'>): string {
  return result.resources ? ` It ran with ${result.resources.summary}.` : '';
}

// Re-export so downstream code can keep importing the canonical-tools list
// from evidence.ts without crossing into tool-resolver internals.
export { CANONICAL_TOOLS };

function validateUrl(url: string): AtomValidation {
  if (!/^https?:\/\//.test(url)) {
    return {
      ok: false,
      reason: `url atom must start with http:// or https://`,
      codeName: 'E_EVIDENCE_INVALID',
    };
  }
  return { ok: true, atom: { kind: 'url', url } };
}

function validateNote(note: string): AtomValidation {
  if (!note || note.length === 0) {
    return {
      ok: false,
      reason: 'note atom is empty',
      codeName: 'E_EVIDENCE_INVALID',
    };
  }
  if (note.length > 512) {
    return {
      ok: false,
      reason: `note is too long (${note.length} > 512 chars)`,
      codeName: 'E_EVIDENCE_INVALID',
    };
  }
  return { ok: true, atom: { kind: 'note', note } };
}

/**
 * Validate a `loc-drop` atom: both counts must be non-negative integers and
 * `fromLines` must be strictly greater than zero (cannot reduce from nothing).
 *
 * The reduction percentage is computed and stored but the threshold check
 * (whether the percentage meets the required minimum) is performed separately
 * in `checkEngineMigrationLocDrop` so the gate logic stays decoupled from
 * atom validation.
 *
 * @param fromLines - Line count of the original file.
 * @param toLines - Line count of the migrated file.
 * @returns Validated atom on success, error on invalid input.
 *
 * @task T1604
 */
function validateLocDrop(fromLines: number, toLines: number): AtomValidation {
  if (!Number.isInteger(fromLines) || fromLines < 0) {
    return {
      ok: false,
      reason: `loc-drop: fromLines must be a non-negative integer, got ${fromLines}`,
      codeName: 'E_EVIDENCE_INVALID',
    };
  }
  if (!Number.isInteger(toLines) || toLines < 0) {
    return {
      ok: false,
      reason: `loc-drop: toLines must be a non-negative integer, got ${toLines}`,
      codeName: 'E_EVIDENCE_INVALID',
    };
  }
  if (fromLines === 0) {
    return {
      ok: false,
      reason: `loc-drop: fromLines cannot be zero (nothing to reduce)`,
      codeName: 'E_EVIDENCE_INVALID',
    };
  }
  if (toLines > fromLines) {
    return {
      ok: false,
      reason: `loc-drop: toLines (${toLines}) is greater than fromLines (${fromLines}) — LOC increased, not dropped`,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
    };
  }
  const reductionPct = Math.round(((fromLines - toLines) / fromLines) * 100 * 100) / 100;
  return { ok: true, atom: { kind: 'loc-drop', fromLines, toLines, reductionPct } };
}

/**
 * Check that the provided evidence atoms satisfy the LOC-drop requirement for
 * engine-migration tasks.
 *
 * Returns `null` when the requirement is satisfied; otherwise returns a human-
 * readable reason string suitable for use as an `E_EVIDENCE_INSUFFICIENT`
 * error message.
 *
 * @param atoms - Already-validated evidence atoms.
 * @param minReductionPct - Minimum reduction percentage required (default: 10%).
 * @returns `null` on success, error message on failure.
 *
 * @task T1604
 */
export function checkEngineMigrationLocDrop(
  atoms: EvidenceAtom[],
  minReductionPct: number = ENGINE_MIGRATION_MIN_REDUCTION_PCT,
): string | null {
  const locDropAtom = atoms.find((a) => a.kind === 'loc-drop') as
    | Extract<EvidenceAtom, { kind: 'loc-drop' }>
    | undefined;

  if (!locDropAtom) {
    return (
      `Gate 'implemented' on engine-migration tasks requires a 'loc-drop' evidence atom. ` +
      `Example: --evidence "commit:<sha>;files:<path>;loc-drop:<fromLines>:<toLines>". ` +
      `The migrated engine must shed ≥${minReductionPct}% of its lines.`
    );
  }

  if (locDropAtom.reductionPct < minReductionPct) {
    return (
      `loc-drop: reduction of ${locDropAtom.reductionPct}% is below the required ` +
      `${minReductionPct}% for engine-migration tasks ` +
      `(from=${locDropAtom.fromLines} lines, to=${locDropAtom.toLines} lines). ` +
      `The migrated engine must shed ≥${minReductionPct}% of its lines.`
    );
  }

  return null;
}

// ---------------------------------------------------------------------------
// Callsite-coverage atom (T1605)
// ---------------------------------------------------------------------------

/**
 * The canonical label that triggers callsite-coverage gate enforcement.
 *
 * When a task carries this label the `implemented` gate MUST be accompanied
 * by a `callsite-coverage` evidence atom proving the exported symbol is
 * referenced from a production callsite.
 *
 * @task T1605
 */
export const CALLSITE_COVERAGE_LABEL = 'callsite-coverage';

/**
 * Validate a `callsite-coverage` atom by running ripgrep across the project,
 * excluding the definition file itself, test files, and dist directories.
 *
 * A callsite is any file that contains the `symbolName` identifier outside of:
 * - The source file itself (`relativeSourcePath`).
 * - Test files (`*.test.ts`, `*.spec.ts`, files under `__tests__/`).
 * - Built output (`dist/`, `node_modules/`).
 *
 * Requires `rg` (ripgrep) on the PATH.  Falls back gracefully with
 * `E_EVIDENCE_TOOL_FAILED` when ripgrep is unavailable so callers get a clear
 * diagnostic rather than a silent pass.
 *
 * @param symbolName - The exported identifier to search for.
 * @param relativeSourcePath - Source file path relative to project root
 *   (definition file — excluded from the search).
 * @param projectRoot - Absolute path to the CLEO project root.
 * @returns Validated atom (with `hitCount`) on success, error on failure.
 *
 * @task T1605
 */
async function validateCallsiteCoverage(
  symbolName: string,
  relativeSourcePath: string,
  roots: EvidenceRoots,
): Promise<AtomValidation> {
  // gh#1365 (T12238): `rg` runs over the SOURCE tree, so this is evidence ABOUT
  // the repository — executionRoot, not the store.
  const projectRoot = roots.executionRoot;
  if (!symbolName || typeof symbolName !== 'string') {
    return {
      ok: false,
      reason: `callsite-coverage: symbolName must be a non-empty string`,
      codeName: 'E_EVIDENCE_INVALID',
    };
  }
  if (!relativeSourcePath || typeof relativeSourcePath !== 'string') {
    return {
      ok: false,
      reason: `callsite-coverage: relativeSourcePath must be a non-empty string`,
      codeName: 'E_EVIDENCE_INVALID',
    };
  }

  // Build the ripgrep command.
  // Exclude: the definition file, test files, dist/, and node_modules/.
  const rgArgs = [
    '--fixed-strings',
    symbolName,
    '--glob',
    '!*.test.ts',
    '--glob',
    '!*.spec.ts',
    '--glob',
    '!**/__tests__/**',
    '--glob',
    '!**/dist/**',
    '--glob',
    '!**/node_modules/**',
    '--glob',
    `!${relativeSourcePath}`,
    '--count-matches',
    '--no-heading',
    '.',
  ];

  const result = await runCommand('rg', rgArgs, projectRoot);

  // rg exits 0 when matches found, 1 when no matches, 2 on error.
  if (result.exitCode === 2 || (result.exitCode !== 0 && result.exitCode !== 1)) {
    const isNotFound =
      result.stderr.includes('No such file or directory') ||
      result.stderr.includes('command not found') ||
      result.stderr.includes('not found');
    if (isNotFound || result.exitCode === null) {
      return {
        ok: false,
        reason:
          `callsite-coverage: ripgrep (rg) is not available on PATH. ` +
          `Install ripgrep to use callsite-coverage atoms.`,
        codeName: 'E_EVIDENCE_TOOL_FAILED',
      };
    }
    return {
      ok: false,
      reason: `callsite-coverage: ripgrep failed (exit ${result.exitCode}): ${result.stderr.slice(0, 200)}`,
      codeName: 'E_EVIDENCE_TOOL_FAILED',
    };
  }

  // Parse match counts from rg --count-matches output.
  // Each line is: <filepath>:<count>
  let totalHits = 0;
  if (result.exitCode === 0) {
    for (const line of result.stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const lastColon = trimmed.lastIndexOf(':');
      if (lastColon < 0) continue;
      const count = parseInt(trimmed.slice(lastColon + 1), 10);
      if (Number.isFinite(count) && count > 0) {
        totalHits += count;
      }
    }
  }

  if (totalHits === 0) {
    return {
      ok: false,
      reason:
        `callsite-coverage: exported symbol "${symbolName}" has no production callsite. ` +
        `No references found outside "${relativeSourcePath}", test files, and dist directories. ` +
        `Wire the symbol to a production callsite before verifying the implemented gate.`,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
    };
  }

  return {
    ok: true,
    atom: { kind: 'callsite-coverage', symbolName, relativeSourcePath, hitCount: totalHits },
  };
}

// ---------------------------------------------------------------------------
// Decision atom (T1875)
// ---------------------------------------------------------------------------

/**
 * Validate a `decision` atom by checking the brain_decisions row exists
 * and has `confirmation_state` in (`accepted`, `proposed`).
 *
 * @param decisionId - The brain_decisions.id to look up (e.g. `"D-arch-001"`).
 * @param projectRoot - Absolute path to the CLEO project root.
 * @returns Validated atom on success, error on failure.
 *
 * @task T1875
 * @epic T1824
 */
async function validateDecision(decisionId: string, roots: EvidenceRoots): Promise<AtomValidation> {
  // A decision lives in the BRAIN db — CLEO's OWN record, not the repository's.
  // storeRoot is correct here; threading the execution root would point this at
  // the wrong database (gh#1365 / T12238).
  const projectRoot = roots.storeRoot;
  if (!decisionId || typeof decisionId !== 'string') {
    return {
      ok: false,
      reason: `decision: decisionId must be a non-empty string`,
      codeName: 'E_EVIDENCE_INVALID',
    };
  }

  try {
    const { getBrainDb } = await import('../store/memory-sqlite.js');
    const { eq } = await import('drizzle-orm');
    const db = await getBrainDb(projectRoot);

    const brainSchema = await import('../store/schema/memory-schema.js');
    const rows = await db
      .select()
      .from(brainSchema.brainDecisions)
      .where(eq(brainSchema.brainDecisions.id, decisionId))
      .all();

    if (rows.length === 0) {
      return {
        ok: false,
        reason:
          `decision: no brain_decisions row found with id "${decisionId}". ` +
          `Record the decision first via 'cleo memory observe' and promote it, ` +
          `or use 'cleo decision record' to create a formal decision entry.`,
        codeName: 'E_EVIDENCE_INVALID_DECISION',
      };
    }

    const row = rows[0];
    const confirmationState = row.confirmationState as string | null;
    const validStates = ['accepted', 'proposed'];

    if (!validStates.includes(confirmationState ?? '')) {
      return {
        ok: false,
        reason:
          `decision: brain_decisions row "${decisionId}" has confirmation_state ` +
          `"${confirmationState ?? 'null'}" — expected one of: ${validStates.join(', ')}. ` +
          `Accept or propose the decision before using it as evidence.`,
        codeName: 'E_EVIDENCE_INVALID_DECISION',
      };
    }

    return {
      ok: true,
      atom: { kind: 'decision', decisionId },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes('no such table') ||
      msg.includes('brain_decisions') ||
      msg.includes('SQLITE_ERROR')
    ) {
      return {
        ok: false,
        reason:
          `decision: brain_decisions table not found or inaccessible. ` +
          `Ensure the BRAIN DB is initialized and the decisions table exists.`,
        codeName: 'E_EVIDENCE_INVALID_DECISION',
      };
    }
    return {
      ok: false,
      reason: `decision: DB lookup for "${decisionId}" failed: ${msg}`,
      codeName: 'E_EVIDENCE_INVALID_DECISION',
    };
  }
}

// ---------------------------------------------------------------------------
// PR atom (T9764)
// ---------------------------------------------------------------------------

/**
 * The task linkage `pr:` provenance requires, shared with `ci:<pr>` (T12634):
 * the PR's changed-file inventory is complete, and the PR either cites the
 * task in its title, body or head branch, or its diff intersects the task's
 * declared files — and when files are declared, the diff MUST intersect them.
 *
 * T14094: a task with no declared files may also credit a PR merged under
 * another task, through the criteria the same write names with
 * `satisfies:<task>#AC…` ({@link creditRefusal}).
 *
 * @param prNumber - The PR being linked.
 * @param pr - The verified PR (title, body, head branch, changed files).
 * @param context - The task the evidence is being recorded for.
 * @param mergedAt - When the PR merged, for the credited-criteria edit check.
 * @param reviewed - The merge sweep proved the linkage from the PR's
 *   `Closes:`/`Refs:` line and non-author verdicts (T14259,
 *   {@link reviewedDirectiveLinkage}); only the file-inventory check remains.
 * @returns The refusal, or null when the PR is linked to the task.
 * @task T12634
 * @task T14094
 * @task T14259
 */
export function checkPrTaskLinkage(
  prNumber: number,
  pr: {
    title: string;
    body: string;
    headRefName: string;
    changedPaths: string[];
    changedFileCount: number;
    changedFilesError?: string;
  },
  context: EvidenceValidationContext,
  mergedAt?: string,
  reviewed = false,
): { ok: false; reason: string; codeName: string } | null {
  if (pr.changedFileCount !== pr.changedPaths.length || pr.changedPaths.length === 0) {
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
      reason: `PR #${prNumber} changed-file coverage is incomplete or empty (${pr.changedPaths.length}/${pr.changedFileCount})${pr.changedFilesError ? ` — ${pr.changedFilesError}` : ''}; inspect the full diff before recording evidence.`,
    };
  }
  if (reviewed) return null;
  const declaredFiles = context.task.files ?? [];
  const taskMention = new RegExp(`(^|[^A-Za-z0-9])${context.task.id}([^A-Za-z0-9]|$)`);
  const explicitlyLinked = taskMention.test(`${pr.title}\n${pr.body}\n${pr.headRefName}`);
  const scopeIntersects =
    declaredFiles.length > 0 && diffIntersectsAc(pr.changedPaths, declaredFiles);
  if (declaredFiles.length > 0 && !scopeIntersects) {
    return {
      ok: false,
      codeName: 'E_EVIDENCE_CONTENT_MISMATCH',
      reason: `PR #${prNumber} changes none of task ${context.task.id}'s declared files (${declaredFiles.join(', ')}). Changed artifacts: ${pr.changedPaths.join(', ')}.`,
    };
  }
  if (explicitlyLinked || scopeIntersects) return null;
  const refusal = creditRefusal(prNumber, pr.changedPaths, context, mergedAt);
  return refusal === null
    ? null
    : { ok: false, codeName: 'E_EVIDENCE_CONTENT_MISMATCH', reason: refusal };
}

/**
 * Whether the merge sweep's linkage holds for a PR and a task (T14259): the
 * PR's body names the task on a `Closes:`/`Refs:` line, and a non-author
 * `met` verdict covers every criterion that line names on the PR head, each
 * bound to the criterion's current text. A child task named on its parent's
 * PR links this way whatever its declared files or its criteria's paths.
 *
 * @param prNumber - The PR.
 * @param body - Its body.
 * @param headSha - Its head (`headRefOid`), or undefined when unknown.
 * @param storeRoot - The CLEO store (verdicts and criteria).
 * @param taskId - The task.
 * @param deps - GitHub and git access for the verdict carry-forward (T14908).
 * @param opts - `record: false` (a read-only validation) reads carried verdicts without writing
 *   their audit rows.
 * @returns True when the line and the verdicts link the PR to the task.
 * @task T14259
 */
export async function reviewedDirectiveLinkage(
  prNumber: number,
  body: string,
  headSha: string | undefined,
  storeRoot: string,
  taskId: string,
  deps?: ReviewDeps,
  opts: { record?: boolean } = {},
): Promise<boolean> {
  if (!headSha) return false;
  const { parseMergeDirectives } = await import('./merge-close.js');
  const line = parseMergeDirectives(body).directives.find((d) => d.taskId === taskId);
  if (line === undefined) return false;
  const { currentAcTexts, defaultReviewDeps, judgeReviewVerdicts, reviewVerdictsCarriedTo } =
    await import('./review-verdict.js');
  // T14908: a verdict on an older head counts when the PR's net diff is unchanged.
  const judged = judgeReviewVerdicts(
    await reviewVerdictsCarriedTo(
      storeRoot,
      taskId,
      prNumber,
      headSha,
      deps ?? defaultReviewDeps,
      opts,
    ),
    line.acs,
    headSha,
    await currentAcTexts(storeRoot, taskId),
  );
  return judged.gaps.length === 0 && judged.met.length === line.acs.length;
}

/**
 * Why a PR that neither cites a task nor declares its files cannot be credited
 * to it, or null when it can (T14094: work shipped under another task). The
 * write must name criteria with `satisfies:<task>#AC…`; each must name at
 * least one repo path, the PR must have changed every one of them, and none
 * may have been edited after the PR merged, so a criterion cannot be made to
 * match after the fact. The refusal names that one route, and for a task the
 * other task fully covers, the duplicate close.
 *
 * @param prNumber - The PR being credited.
 * @param changedPaths - Its complete changed-file list.
 * @param context - The task, with the criteria the write credits.
 * @param mergedAt - When the PR merged; unknown refuses any credit.
 * @returns The refusal, or null.
 * @task T14094
 */
function creditRefusal(
  prNumber: number,
  changedPaths: readonly string[],
  context: EvidenceValidationContext,
  mergedAt: string | undefined,
): string | null {
  const id = context.task.id;
  const credited = context.creditedCriteria ?? [];
  if (credited.length === 0)
    return (
      `PR #${prNumber} does not cite task ${id} and ${id} declares no files, so it is not ${id}'s work. ` +
      `To credit a PR merged under another task, name the criteria it delivers in the same write ` +
      `(satisfies:${id}#AC<n>); each must name the files the PR changed. If another task fully covers ${id}, ` +
      `close it with cleo cancel ${id} --reason "covered by T<n>" and cleo relates add ${id} T<n> duplicates "<reason>". ` +
      `Changed artifacts: ${changedPaths.join(', ')}.`
    );
  // Credit is for merged PRs only; without the merge time the edit check below cannot run.
  // Times here are zoned ISO-8601 (GitHub's mergedAt; criteria normalised to
  // UTC by the writer), so Date.parse reads them exactly.
  const mergedMs = mergedAt ? Date.parse(mergedAt) : Number.NaN;
  if (Number.isNaN(mergedMs))
    return `PR #${prNumber}'s merge time is unknown, so its credited criteria cannot be checked for later edits.`;
  const changed = new Set(changedPaths.map(normalizeEvidencePath));
  for (const criterion of credited) {
    // An edit gives a criterion a new row, so its creation time counts too.
    const written = criterion.updatedAt ?? criterion.createdAt;
    const writtenMs = written ? Date.parse(written) : Number.NaN;
    if (Number.isNaN(writtenMs))
      return `${id}#${criterion.alias} has no readable write time, so it cannot be shown to predate PR #${prNumber}'s merge.`;
    if (writtenMs > mergedMs)
      return `${id}#${criterion.alias} was written or edited at ${written}, after PR #${prNumber} merged at ${mergedAt}; a criterion changed after the merge cannot be credited by it.`;
    const paths = extractTaskAcFilesWithProvenance({ acceptance: [criterion.text] }).files ?? [];
    if (paths.length === 0)
      // T14299: name the supported route (T14259): the PR's Closes: line plus a
      // non-author verdict links a criterion that names no file.
      return `${id}#${criterion.alias} names no file, so PR #${prNumber} cannot be shown to deliver it. Add \`Closes: ${id} ${criterion.alias}\` to the PR's description (an edit after the merge counts), have a session that is not an author review it (\`cleo review packet ${prNumber} --task ${id}\`, then \`cleo review verdict ${prNumber}\`), then run \`cleo merge-close --pr ${prNumber}\`.`;
    const missing = paths.filter((path) => !changed.has(normalizeEvidencePath(path)));
    if (missing.length > 0)
      return `PR #${prNumber} did not change ${missing.join(', ')}, which ${id}#${criterion.alias} names, so it cannot be credited with ${criterion.alias}.`;
  }
  return null;
}

/**
 * The refusal of a cached PR whose second reading failed (T16532): offline or
 * over the GitHub limit, the real reason must not hide behind the failed read.
 *
 * @param reason - Why the cached copy does not link the task.
 * @param prNumber - The PR.
 * @param failure - Why GitHub could not be read.
 * @returns The reason with its limit.
 */
export function cachedPrRefusal(reason: string, prNumber: number, failure: string): string {
  return `${reason} This rests on a cached copy of PR #${prNumber}, because GitHub could not be read again: ${failure}`;
}

/**
 * Validate a `pr:<number>` atom by resolving the PR via the `gh` CLI.
 *
 * Delegates to {@link resolvePrEvidenceAtom} so the network round-trip,
 * cache, and required-workflow evaluation live in one place
 * (`packages/core/src/release/pr-evidence.ts`).
 *
 * @param prNumber - PR number (positive integer).
 * @param projectRoot - Absolute path to the project root.
 * @param reread - Read the PR from GitHub, not from the cache (T16532).
 * @returns Validated atom on success, error on failure.
 *
 * @task T9764
 */
async function validatePrAtom(
  prNumber: number,
  roots: EvidenceRoots,
  context?: EvidenceValidationContext,
  componentPrNumber?: number,
  reread = false,
): Promise<AtomValidation> {
  if (!context) {
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
      reason: 'PR evidence requires current task, gate, and acceptance-criterion context.',
    };
  }
  // Dynamic import keeps the verification module free of a static dependency
  // on the release subtree, mirroring the pattern used by validateDecision.
  const { resolvePrEvidenceAtom } = await import('../release/pr-evidence.js');
  // gh#1104 / T12014: thread the project's `.cleo/project-context.json` so a
  // downstream repo can declare its own required-workflow set (or an empty set
  // = no required workflows). loadProjectContext (the SYNC `{context, loaded}`
  // one from agents/variable-substitution) is best-effort and non-throwing; on
  // a missing/malformed file `loaded` is false → pass null → cleocode default.
  const { loadProjectContext } = await import('../agents/variable-substitution.js');
  // `.cleo/project-context.json` is CLEO's own config — storeRoot.
  const ctx = loadProjectContext(roots.storeRoot);
  // gh#1365 (T12238): `pr:` is the only atom that shells out to a tool doing its
  // OWN repo discovery. `gh` walks up from its cwd looking for a git repo; given
  // the store root in a layout where the checkout is a subdirectory, it finds
  // none before the mount point and fails with "not a git repository". No
  // resolver threaded inside CLEO can reach that — only its cwd can. So this
  // atom needs BOTH roots, and a swap would be as wrong as the original.
  const result = await resolvePrEvidenceAtom(prNumber, roots, {
    projectContext: ctx.loaded ? ctx.context : null,
    ...(context.readOnly ? { readOnly: true } : {}),
    ...(reread ? { bypassCache: true } : {}),
  });
  if (!result.ok) {
    return { ok: false, reason: result.reason, codeName: result.codeName };
  }
  // T12671: `pr:<component>@<integration>` — the integration PR is the
  // provenance (merge commit, required workflows); the component PR is the
  // task's link and its change. Both are verified, both are recorded.
  const linked = await linkedPrChange(
    prNumber,
    result,
    roots,
    componentPrNumber,
    undefined,
    context.task.id,
  );
  if (!linked.ok) return linked;
  // T14259: on the merge sweep's path, the PR's Closes:/Refs: line and the
  // non-author verdicts are the whole linkage rule.
  const reviewed =
    context.reviewedLinkage === true &&
    (await reviewedDirectiveLinkage(
      prNumber,
      result.body,
      result.headRefOid,
      roots.storeRoot,
      context.task.id,
      undefined,
      // T14908: a read-only validation (a preview, a plan) writes no carry audit row.
      { record: context.readOnly !== true },
    ));
  const unlinked = checkPrTaskLinkage(
    linked.prNumber,
    linked.pr,
    context,
    result.mergedAt,
    reviewed,
  );
  // T16532: a PR's text can be edited after its merge, so a cached copy never has the last word.
  if (unlinked && result.cacheHit && !reread) {
    const fresh = await validatePrAtom(prNumber, roots, context, componentPrNumber, true);
    if (fresh.ok || fresh.codeName !== 'E_EVIDENCE_TOOL_FAILED') return fresh;
    // GitHub did not answer: the cached refusal stands and says what it rests on.
    return { ...unlinked, reason: cachedPrRefusal(unlinked.reason, prNumber, fresh.reason) };
  }
  if (unlinked) return unlinked;
  const changedPaths = linked.pr.changedPaths;
  // T14024: a PR merged straight into its base records its deletions too, so
  // a deletion-only PR implements with `pr:<n>;note:<deleted paths>`.
  let deletedPaths = linked.pr.deletedPaths ?? [];
  let restoredPaths: string[] = [];
  if (componentPrNumber === undefined && context.gates.includes('implemented')) {
    const { directMergeDeletions } = await import('./component-pr.js');
    const direct = directMergeDeletions(roots.executionRoot, result.mergeCommitSha, changedPaths);
    deletedPaths = direct.deleted;
    restoredPaths = direct.restored;
  }
  if (
    context.gates.includes('implemented') &&
    classifyEvidenceTask({ ...context, changedPaths }) === 'code' &&
    changedPaths.every(isDocumentArtifact)
  ) {
    // T14065: name the supported reclassifications, not just the refusal.
    return {
      ok: false,
      codeName: 'E_EVIDENCE_CONTENT_MISMATCH',
      reason:
        `PR #${linked.prNumber} changes only documentation and cannot implement code task ${context.task.id}. ` +
        `Changed artifacts: ${changedPaths.join(', ')}. If ${context.task.id} is a documentation task, ` +
        `declare its documents with \`cleo update ${context.task.id} --files ${changedPaths.join(',')}\` ` +
        `(declared documents decide), or label it with \`cleo update ${context.task.id} --add-labels docs\` ` +
        'when it is not a bug and no declared file or acceptance criterion names code; then re-verify.',
    };
  }
  // Keep the validated directive with the atom so completion needs no GitHub call under lock.
  const { parseMergeDirectives } = await import('./merge-close.js');
  const { directives, errors } = parseMergeDirectives(linked.pr.body);
  const citesTask = !errors.length && directives.some((d) => d.taskId === context.task.id);
  return {
    ok: true,
    atom: {
      kind: 'pr',
      prNumber: result.prNumber,
      ...(citesTask ? { citesTask: true } : {}),
      mergeCommitSha: result.mergeCommitSha,
      ...(componentPrNumber === undefined && result.headRefOid
        ? { headSha: result.headRefOid }
        : {}),
      mergedAt: result.mergedAt,
      successCount: result.successCount,
      totalChecks: result.totalChecks,
      changedPaths,
      taskId: context.task.id,
      ...(componentPrNumber !== undefined ? { componentPrNumber } : {}),
      ...(deletedPaths.length > 0 ? { deletedPaths } : {}),
      ...(restoredPaths.length > 0 ? { restoredPaths } : {}),
      ...(result.scopeManifest !== undefined ? { scopeManifest: result.scopeManifest } : {}),
    },
  };
}

/** The PR whose text and change link a task: the PR itself, or its component. */
type LinkedPr = {
  title: string;
  body: string;
  headRefName: string;
  changedPaths: string[];
  changedFileCount: number;
  changedFilesError?: string;
  /** Deleted paths (component PRs only, T12689). */
  deletedPaths?: string[];
};

/**
 * For `pr:`/`ci:` evidence, the PR a task is linked through (T12671): the PR
 * itself, or — with a component — the component PR verified as landed by the
 * integration PR, carrying the component's surviving files only.
 *
 * @param prNumber - The (integration) PR the atom names.
 * @param landing - Its verified resolution.
 * @param roots - Evidence roots (git runs in the execution root).
 * Without a component, a PR that does not name the task itself is linked
 * through a merge commit on it that names the task (T14164), carrying that
 * merge's own landed change only, never the whole PR's files.
 *
 * @param componentPrNumber - Component PR, when the atom names one.
 * @param view - Component PR reader (tests inject; defaults to `gh pr view`).
 * @param taskId - The task the evidence is for, to find a merge that names it.
 * @returns The linkage subject, or the refusal.
 * @task T12671
 * @task T14164
 */
export async function linkedPrChange(
  prNumber: number,
  landing: {
    title: string;
    body: string;
    headRefName: string;
    headRefOid?: string;
    mergeCommitSha: string;
    changedPaths: string[];
    changedFileCount: number;
    changedFilesError?: string;
  },
  roots: EvidenceRoots,
  componentPrNumber?: number,
  view?: ViewComponentPr,
  taskId?: string,
): Promise<
  { ok: true; prNumber: number; pr: LinkedPr } | { ok: false; reason: string; codeName: string }
> {
  if (componentPrNumber === undefined) {
    if (
      taskId === undefined ||
      new RegExp(`(^|[^A-Za-z0-9])${taskId}([^A-Za-z0-9]|$)`).test(
        `${landing.title}\n${landing.body}\n${landing.headRefName}`,
      )
    )
      return { ok: true, prNumber, pr: landing };
    const { taskMergesInLanding } = await import('./component-pr.js');
    const merged = taskMergesInLanding(roots.executionRoot, taskId, landing);
    if (merged === null) return { ok: true, prNumber, pr: landing };
    const changedPaths = [...merged.files, ...merged.deleted];
    return {
      ok: true,
      prNumber,
      pr: {
        title: merged.merges.map((m) => m.subject).join('\n'),
        body: '',
        headRefName: landing.headRefName,
        changedPaths,
        changedFileCount: changedPaths.length,
        ...(merged.deleted.length > 0 ? { deletedPaths: merged.deleted } : {}),
      },
    };
  }
  const { resolveComponentPr } = await import('./component-pr.js');
  const c = await resolveComponentPr(
    componentPrNumber,
    {
      prNumber,
      headRefName: landing.headRefName,
      headRefOid: landing.headRefOid,
      mergeCommitSha: landing.mergeCommitSha,
    },
    roots.executionRoot,
    view,
  );
  if (!c.ok) return { ok: false, reason: c.reason, codeName: c.codeName };
  // T12689: deletions are changes too — linkage and deletion-only PRs see them.
  const changedPaths = [...c.files, ...c.deleted];
  return {
    ok: true,
    prNumber: componentPrNumber,
    pr: {
      title: c.title,
      body: c.body,
      headRefName: c.headRefName,
      changedPaths,
      changedFileCount: changedPaths.length,
      ...(c.deleted.length > 0 ? { deletedPaths: c.deleted } : {}),
    },
  };
}

// T14001: the evidence kind and the document rule live with the gate policy,
// which every gate reader (verify, done --plan, complete, release plan) shares.
export { classifyEvidenceTask, isDocumentArtifact };

/**
 * Normalise an evidence path for comparison with PR changed paths: strip a
 * leading `./` and trailing slashes. One normaliser for anchoring, PR
 * coverage and criterion basis, so they never disagree about a path (T12848).
 *
 * @param path - A `files:` or PR changed path.
 * @returns The comparable repo-relative form.
 * @task T12848
 */
function normalizeEvidencePath(path: string): string {
  return path.replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * The merge commit whose tree holds a `files:` path's bytes when one evidence
 * write carries several `pr:` atoms (T12848): the PR that changed the path —
 * the latest merge when several did — else the latest merge overall, whose
 * tree is the newest state the write attests. With one PR it is that PR's
 * merge, exactly as before. Verify and complete-time re-validation both use
 * this, so the bytes hashed at verify are the bytes re-checked at complete.
 *
 * @param prs - Verified PR anchors of the write (merge sha, mergedAt, changed paths).
 * @param path - The `files:` path being inspected (repo-relative).
 * @returns The anchor merge SHA, or `undefined` when there is no PR.
 * @example
 * ```ts
 * const sha = prMergeCommitForPath(prAtoms, 'src/fix.ts');
 * ```
 * @task T12848
 */
export function prMergeCommitForPath(
  prs: ReadonlyArray<EvidenceMergeAnchor>,
  path: string,
): string | undefined {
  const target = normalizeEvidencePath(path);
  const changed = prs.filter((pr) =>
    pr.changedPaths?.some((p) => normalizeEvidencePath(p) === target),
  );
  const pool = changed.length > 0 ? changed : prs;
  let latest: EvidenceMergeAnchor | undefined;
  for (const pr of pool) {
    if (!latest || Date.parse(pr.mergedAt) >= Date.parse(latest.mergedAt)) latest = pr;
  }
  return latest?.mergeCommitSha;
}

/**
 * Credit earlier PRs of a multi-PR write whose own hunks a listed file still
 * carries where it is read (T14025). A file several cited PRs changed is read
 * at the latest of their merges ({@link prMergeCommitForPath}); each earlier
 * PR whose first-parent change to it that version still carries — identical
 * bytes, or hunks that reverse-apply and do not re-apply, the T12689 rule for
 * components — is recorded in the entry's `carries`, so the file proves that PR
 * as well. Hunks a later change rewrote or reverted credit nothing.
 *
 * @param atom - The validated `files:` atom.
 * @param prs - Verified PR anchors of the write.
 * @param root - Git checkout holding the merge commits.
 * @returns The atom, with `carries` on each entry that proves an earlier PR.
 * @task T14025
 */
async function creditCarriedHunks(
  atom: Extract<EvidenceAtom, { kind: 'files' }>,
  prs: ReadonlyArray<EvidenceMergeAnchor>,
  root: string,
): Promise<Extract<EvidenceAtom, { kind: 'files' }>> {
  const { changesCarriedBy } = await import('./component-pr.js');
  const files = atom.files.map((file) => {
    const path = normalizeEvidencePath(file.path);
    const read = prMergeCommitForPath(prs, path);
    if (read === undefined || isAbsolute(path)) return file;
    const carries = prs
      .filter(
        (pr) =>
          pr.mergeCommitSha !== read &&
          pr.changedPaths?.some((changed) => normalizeEvidencePath(changed) === path) &&
          changesCarriedBy(root, pr.mergeCommitSha, read, [path]).length > 0,
      )
      .map((pr) => pr.mergeCommitSha);
    return carries.length > 0 ? { ...file, carries } : file;
  });
  return { ...atom, files };
}

/**
 * Why a PR of a multi-PR write is not proven by its listed files (T14025):
 * each file, the PR whose merge it is read at, and only the fixes that exist —
 * a file no later cited PR changed is suggested only when the PR has one.
 */
function unprovenPrReason(
  atom: Extract<EvidenceAtom, { kind: 'pr' }>,
  prAtoms: ReadonlyArray<Extract<EvidenceAtom, { kind: 'pr' }>>,
  ownFiles: readonly string[],
): string {
  const readAt = (path: string): string => {
    const sha = prMergeCommitForPath(prAtoms, path);
    const pr = prAtoms.find((candidate) => candidate.mergeCommitSha === sha);
    return pr ? `PR #${pr.prNumber}` : (sha?.slice(0, 12) ?? 'an unknown commit');
  };
  const deleted = new Set((atom.deletedPaths ?? []).map(normalizeEvidencePath));
  const ownMerge = (atom.changedPaths ?? []).filter(
    (path) =>
      !deleted.has(normalizeEvidencePath(path)) &&
      prMergeCommitForPath(prAtoms, path) === atom.mergeCommitSha,
  );
  const listed = ownFiles.map((path) => `${path} (read at ${readAt(path)}'s merge)`).join(', ');
  const separately = `record PR #${atom.prNumber} in its own cleo verify write, which reads its files at its own merge ${atom.mergeCommitSha.slice(0, 12)}`;
  const fix =
    ownMerge.length > 0
      ? `List a file PR #${atom.prNumber} changed that no later PR you cited changed (${ownMerge.slice(0, 5).join(', ')}${ownMerge.length > 5 ? ', …' : ''}), or ${separately}.`
      : `No file PR #${atom.prNumber} changed is free of a later cited PR, so ${separately}.`;
  return `PR #${atom.prNumber} is not proven by this write: every file it changed that you listed is read at a later PR's merge, and that version no longer carries PR #${atom.prNumber}'s own hunks (a later change rewrote or reverted them): ${listed}. ${fix}`;
}

/**
 * A PR whose every change is a deletion that stays deleted (T12689): its
 * receipt pins the deleted paths, and there are no bytes to hash, so
 * `files:` cannot be required of it.
 */
function isDeletionOnlyPr(atom: Extract<EvidenceAtom, { kind: 'pr' }>): boolean {
  const deleted = atom.deletedPaths ?? [];
  return deleted.length > 0 && (atom.changedPaths ?? []).every((path) => deleted.includes(path));
}

/**
 * Check the `note:` a deletion-only PR merged directly into its base
 * implements with (T14024). The note is a comma-separated list of paths,
 * optionally after a `label:` prefix (up to its first `:`): at least one path,
 * and every listed path one the PR deleted that does not exist again at HEAD.
 * The component form keeps its free-form note: its deletions are already
 * pinned to the landing commit.
 *
 * @param atom - The deletion-only direct-merge PR atom.
 * @param notes - Every `note:` of the evidence write.
 * @returns A refusal quoting the parsed paths, otherwise null.
 */
function deletionNoteRefusal(
  atom: Extract<EvidenceAtom, { kind: 'pr' }>,
  notes: readonly string[],
): string | null {
  const pr = `PR #${atom.prNumber}`;
  const deleted = atom.deletedPaths ?? [];
  const listed = notes
    .flatMap((note) => note.slice(note.indexOf(':') + 1).split(','))
    .map((path) => normalizeEvidencePath(path.trim()))
    .filter(Boolean);
  const parsed = `parsed note paths: ${listed.map((path) => `"${path}"`).join(', ') || 'none'}`;
  const restoredSet = new Set((atom.restoredPaths ?? []).map(normalizeEvidencePath));
  const restored = listed.filter((path) => restoredSet.has(path));
  if (restored.length > 0)
    return `${pr} deleted ${restored.join(', ')}, but it exists again at HEAD: a restored path is not a deletion that implements the task (${parsed}).`;
  const deletedSet = new Set(deleted.map(normalizeEvidencePath));
  const stray = listed.filter((path) => !deletedSet.has(path));
  if (stray.length > 0)
    return `${pr} did not delete ${stray.join(', ')}: note:[label:]<path>,<path> may list only the paths ${pr} deleted (${deleted.join(', ')}; ${parsed}).`;
  if (listed.length === 0)
    return `${pr} only deleted files: list them as note:[label:]<path>,<path> (${deleted.join(', ')}).`;
  return null;
}

/**
 * Why `ci-run:` atoms cannot carry `testsPassed` in a write with no other test
 * result (T14927), or null. A repeat-run links criteria and never stands
 * alone (T14149); push runs stand for a workflow-only change only when they
 * cover every workflow it changed.
 */
function pushRunCoverageGap(atoms: readonly EvidenceAtom[]): string | null {
  const runs = atoms.flatMap((atom) => (atom.kind === 'ci-run' ? [atom] : []));
  const otherResult = atoms.some(
    (atom) =>
      atom.kind === 'test-run' ||
      atom.kind === 'tool' ||
      atom.kind === 'ci' ||
      (atom.kind === 'deploy' && atom.satisfiesGates.includes('testsPassed')),
  );
  if (runs.length === 0 || otherResult) return null;
  const repeat = runs.filter((run) => run.event !== 'push');
  if (repeat.length > 0)
    return (
      `ci-run:${repeat[0]!.runId} is a repeat-run: it links the criteria that need a repeated run ` +
      'and does not satisfy testsPassed on its own. Record it beside ci:<pr>, tool:test or a ' +
      'test-run: report.'
    );
  // Every push run was judged against the diff of the implemented work; a
  // run recorded without it (none, or an older atom) proves nothing here.
  const unjudged = runs.find((run) => run.changedPaths === undefined);
  if (unjudged)
    return `ci-run:${unjudged.runId} was recorded without the change's diff; verify it again.`;
  const proven = new Set(runs.map((run) => run.workflow));
  const changed = new Set(runs.flatMap((run) => run.changedPaths ?? []));
  const unproven = [...changed].filter((path) => !proven.has(path));
  if (unproven.length > 0)
    return (
      `A workflow-only change is tested by a green default-branch push run of each workflow it ` +
      `changed; none is recorded for ${unproven.join(', ')}. Add ci-run:<runId> of its push run, ` +
      'or record ci:<pr>.'
    );
  return null;
}

/**
 * Require explicit criterion linkage to inspected artifacts and real gate results.
 * @param context - Current task classification, requested gates and criterion records.
 * @param gate - Individual gate whose evidence is being assessed.
 * @param atoms - Independently validated artifacts, results and criterion references.
 * @returns A refusal reason when proof is insufficient, otherwise null.
 * @remarks PR state and CI provenance alone cannot establish every acceptance gate.
 * @example
 * ```ts
 * const refusal = checkTaskEvidenceContext(context, "implemented", validatedAtoms);
 * ```
 */
export function checkTaskEvidenceContext(
  context: EvidenceValidationContext,
  gate: VerificationGate,
  atoms: EvidenceAtom[],
): string | null {
  const fileEntries = atoms.flatMap((atom) => (atom.kind === 'files' ? atom.files : []));
  const filePaths = fileEntries.map((file) => file.path);
  // T12634: a `ci:` result is bound to the task it was validated for, like `pr:`.
  if (atoms.some((atom) => atom.kind === 'ci' && atom.taskId !== context.task.id))
    return 'CI evidence lacks verified task linkage; re-verify with current task context.';
  // T14083: a probed deployment is bound to the task it was verified for.
  if (atoms.some((atom) => atom.kind === 'deploy' && atom.taskId !== context.task.id))
    return 'Deploy evidence lacks verified task linkage; re-verify with current task context.';
  // T14149: a repeat-run is judged relevant to the task it was verified for.
  if (atoms.some((atom) => atom.kind === 'ci-run' && atom.taskId !== context.task.id))
    return 'ci-run evidence lacks verified task linkage; re-verify with current task context.';
  // T12848: several PRs in one write are unambiguous — each `files:` path is
  // pinned to the merge of the PR that changed it (prMergeCommitForPath), and
  // every PR must be proven by an artifact it changed that was READ AT ITS OWN
  // merge. A file two PRs changed is read at the later merge only, so it
  // proves the earlier PR only while that version still carries the earlier
  // PR's own hunks (T14025, recorded in the entry's `carries`).
  const prAtoms = atoms.filter((atom) => atom.kind === 'pr');
  for (const atom of prAtoms) {
    if (atom.taskId !== context.task.id || !atom.changedPaths?.length)
      return 'PR provenance lacks verified task scope; re-verify with current task context.';
    if (gate === 'implemented' && !isDeletionOnlyPr(atom)) {
      const changed = new Set(atom.changedPaths.map(normalizeEvidencePath));
      const ownFiles = filePaths.filter((path) => changed.has(normalizeEvidencePath(path)));
      if (ownFiles.length === 0)
        return `PR #${atom.prNumber} requires files evidence for an artifact actually changed by that PR.`;
      const proven = fileEntries.some(
        (file) =>
          changed.has(normalizeEvidencePath(file.path)) &&
          (prMergeCommitForPath(prAtoms, file.path) === atom.mergeCommitSha ||
            file.carries?.includes(atom.mergeCommitSha) === true),
      );
      if (!proven) return unprovenPrReason(atom, prAtoms, ownFiles);
    }
    if (gate === 'implemented' && atom.componentPrNumber === undefined && isDeletionOnlyPr(atom)) {
      const refusal = deletionNoteRefusal(
        atom,
        atoms.flatMap((a) => (a.kind === 'note' ? [a.note] : [])),
      );
      if (refusal) return refusal;
    }
    if (
      gate === 'implemented' &&
      classifyEvidenceTask({ ...context, changedPaths: atom.changedPaths }) === 'code' &&
      atom.changedPaths.every(isDocumentArtifact)
    )
      return 'Documentation-only PR evidence cannot implement the current code task.';
  }
  if (!['implemented', 'testsPassed', 'qaPassed'].includes(gate)) return null;
  // T14927: ci-run alone carries testsPassed only as push runs of a workflow-only change.
  if (gate === 'testsPassed') {
    const gap = pushRunCoverageGap(atoms);
    if (gap !== null) return gap;
  }
  if (
    classifyEvidenceTask(context) === 'code' &&
    (gate === 'testsPassed' || gate === 'qaPassed') &&
    !atoms.some(
      (atom) =>
        atom.kind === 'test-run' ||
        atom.kind === 'qa-run' ||
        atom.kind === 'ci' ||
        (atom.kind === 'deploy' && atom.satisfiesGates.includes(gate)) ||
        (atom.kind === 'ci-run' && atom.event === 'push' && gate === 'testsPassed') ||
        (atom.kind === 'tool' && (!atom.notApplicable || atom.nonCodeChange === true)),
    )
  ) {
    return `Code task ${context.task.id} requires an actual verification result for ${gate}; absence of a toolchain is not a passing result.`;
  }
  // T13778: CLEO config and the rest of a change are each covered by their own result.
  if (gate === 'testsPassed' || gate === 'qaPassed') {
    const gap = configSchemaCompositionGap(atoms);
    if (gap !== null) return gap;
  }
  // T13783: generated-client dependents a test-run left to a typecheck need one.
  if (gate === 'testsPassed' && !atoms.some((atom) => atom.kind === 'ci')) {
    const dirs = atoms.flatMap((atom) =>
      atom.kind === 'test-run' ? (atom.typecheckDirs ?? []) : [],
    );
    const gap = typecheckCoverageGap(atoms, dirs);
    if (gap !== null) return gap;
  }
  // T13427: qa-run receipts stand for qaPassed only as a pair — a typecheck
  // and a lint, each by receipt or by a tool: atom (a not-applicable tool:
  // records a toolchain the project lacks). Merged CI stands alone.
  if (
    gate === 'qaPassed' &&
    atoms.some((atom) => atom.kind === 'qa-run') &&
    !atoms.some((atom) => atom.kind === 'ci')
  ) {
    // T13745: a non-code-only change has no TypeScript to typecheck.
    const nonCode = atoms.some((atom) => atom.kind === 'qa-run' && atom.nonCodeChange === true);
    // T14089: a check is owed only for the changed paths it reads, as the
    // receipts judged them at bind time. A receipt bound without that
    // judgement (older, or nothing judged) owes both, as before.
    const receipts = atoms.flatMap((atom) => (atom.kind === 'qa-run' ? [atom] : []));
    const owedPaths = (check: 'typecheck' | 'lint'): string[] | null =>
      receipts.some((r) => r.owedChecks === undefined)
        ? null
        : [...new Set(receipts.flatMap((r) => r.owedChecks?.[check] ?? []))];
    const missing = (['typecheck', 'lint'] as const).filter((check) => {
      if (nonCode && check === 'typecheck') return false;
      const paths = owedPaths(check);
      if (paths !== null && paths.length === 0) return false;
      return !atoms.some(
        (atom) =>
          (atom.kind === 'qa-run' && atom.check === check) ||
          (atom.kind === 'tool' && canonicalToolName(atom.tool) === check),
      );
    });
    if (missing.length > 0) {
      const named = missing.map((check) => {
        const paths = owedPaths(check);
        return paths === null
          ? check
          : `${check} (it reads ${paths.slice(0, 5).join(', ')}${paths.length > 5 ? `, … (${paths.length})` : ''})`;
      });
      return `qaPassed with qa-run receipts needs a result for each check that reads the changed paths; missing ${named.join(' and ')}: add qa-run:<${missing[0]}-receipt.json> or tool:${missing[0]}.`;
    }
    // T13580: receipts of one kind cover the change together; a check also
    // recorded as a whole-project tool: run needs no receipt coverage.
    const gap = qaRunUnionGapReason(
      atoms.filter(
        (atom): atom is Extract<EvidenceAtom, { kind: 'qa-run' }> =>
          atom.kind === 'qa-run' &&
          !atoms.some(
            (other) => other.kind === 'tool' && canonicalToolName(other.tool) === atom.check,
          ),
      ),
      // T13698: a whole-project run also speaks for paths neither check reads.
      atoms.some(
        (atom) =>
          atom.kind === 'tool' &&
          !atom.notApplicable &&
          (canonicalToolName(atom.tool) === 'lint' || canonicalToolName(atom.tool) === 'typecheck'),
      ),
    );
    if (gap !== null) return gap;
  }
  const linked = atoms.filter(
    (atom): atom is Extract<EvidenceAtom, { kind: 'satisfies' }> =>
      atom.kind === 'satisfies' && atom.targetTaskId === context.task.id,
  );
  if (context.criteria.length > 0 && linked.length === 0)
    return `Task ${context.task.id} requires explicit criterion linkage: add satisfies:${context.task.id}#AC<n> alongside artifacts and verification results.`;
  for (const atom of linked) {
    if (!context.criteria.some((criterion) => criterion.id === atom.resolvedAcUuid))
      return `Criterion ${atom.resolvedAcUuid ?? atom.targetAcAlias} is not in the current task criteria.`;
  }
  if (
    linked.length > 0 &&
    gate === 'implemented' &&
    filePaths.length === 0 &&
    !atoms.some((atom) => atom.kind === 'decision') &&
    !prAtoms.some(isDeletionOnlyPr)
  )
    return 'Criterion implementation evidence requires inspected files or a sourced research decision.';
  if (
    classifyEvidenceTask(context) === 'code' &&
    gate === 'implemented' &&
    atoms.some((atom) => atom.kind === 'decision') &&
    !atoms.some((atom) => atom.kind === 'commit' || atom.kind === 'pr')
  ) {
    // T14193: when a gate profile was overridden, say which rule decided code.
    const ignored = ignoredProfileReason(context.task);
    return ignored === null
      ? 'A research decision alone cannot implement a code-fix task.'
      : `A research decision alone cannot implement a code-fix task: ${ignored}`;
  }
  return null;
}

/**
 * Check that the provided evidence atoms satisfy the callsite-coverage
 * requirement for tasks carrying the `callsite-coverage` label.
 *
 * Returns `null` when the requirement is satisfied; otherwise returns a
 * human-readable reason string suitable for use as an `E_EVIDENCE_INSUFFICIENT`
 * error message.
 *
 * @param atoms - Already-validated evidence atoms.
 * @returns `null` on success, error message string on failure.
 *
 * @task T1605
 */
export function checkCallsiteCoverageAtom(atoms: EvidenceAtom[]): string | null {
  const hasCallsiteAtom = atoms.some((a) => a.kind === 'callsite-coverage');
  if (!hasCallsiteAtom) {
    return (
      `Gate 'implemented' on callsite-coverage tasks requires a 'callsite-coverage' evidence atom. ` +
      `Example: --evidence "commit:<sha>;files:<path>;callsite-coverage:<symbolName>:<relativeSourcePath>". ` +
      `The exported symbol must be referenced from at least one production callsite.`
    );
  }
  return null;
}

/**
 * Was this task's `implemented` gate satisfied by a DECISION rather than by a
 * code change?
 *
 * ADR-051 lets `implemented` be satisfied by `[decision, files]` or
 * `[decision, note]` — the shape of a pure audit, review or spike: read code,
 * record findings, change nothing. But `testsPassed` accepts only
 * `test-run | tool | pr` and `qaPassed` only `tool | pr`, so such a task could
 * not complete (gh#1215). The remaining escapes are all unusable by
 * construction: `tool:test` is meaningless for a task that changed nothing,
 * and `CLEO_OWNER_OVERRIDE` is capped per session and rejected on critical
 * gates anyway. A correctly-evidenced audit task simply stayed pending.
 *
 * A decision-only task has no tests to run and nothing to lint, so those gates
 * are satisfied by ABSENCE — the same reasoning as the T12083
 * `notApplicable` tool atom, which records that a gate was satisfied because
 * the project has no such toolchain rather than silently passing it.
 *
 * Deliberately narrow: a `commit:` or `pr:` atom anywhere in the `implemented`
 * evidence means code DID change, and the normal gates apply in full. The
 * exemption cannot be reached by choosing weaker evidence — `implemented`
 * still had to be satisfied first, and `decision:` is a hard atom validated
 * against the BRAIN decision-store.
 *
 * @param implementedEvidence - Stored evidence for the `implemented` gate.
 * @returns `true` when the task demonstrably changed no code.
 *
 * @task T12125 (gh#1215)
 * @adr ADR-051 §2.3
 */
export function isDecisionOnlyImplementation(
  implementedEvidence: { atoms?: ReadonlyArray<{ kind: string }> } | null | undefined,
): boolean {
  const atoms = implementedEvidence?.atoms;
  if (!atoms || atoms.length === 0) return false;
  const hasDecision = atoms.some((a) => a.kind === 'decision');
  if (!hasDecision) return false;
  // Any evidence of an actual code change disqualifies the exemption.
  return !atoms.some((a) => a.kind === 'commit' || a.kind === 'pr');
}

/**
 * Gates whose evidence minimum a decision-only task skips (T12220): they are
 * RELAXED, not satisfied. `testsPassed` and `qaPassed` measure the effect of a
 * code change; with none, a `decision:` atom (with a `note:`) is accepted in
 * place of a test or QA result, but each gate is still verified explicitly
 * (`cleo verify <id> --gate testsPassed --evidence "decision:<id>;note:<why>"`).
 * Nothing is satisfied by absence.
 *
 * @task T12125 (gh#1215)
 * @task T12220
 */
export const DECISION_ONLY_RELAXED_GATES: readonly VerificationGate[] = Object.freeze([
  'testsPassed',
  'qaPassed',
]);

/**
 * What a `testsPassed`/`qaPassed` refusal adds about the routes for work with
 * no code change (T12220), or `null` for any other gate: the decision-only
 * route (each relaxed gate verified explicitly with `decision:`+`note:`, and
 * that re-verifying a gate REPLACES its atoms), and the gate profiles
 * (T13474) that make the gates not owed at all. When `implemented` carries a
 * `commit:`/`pr:` atom it says only that the change is code and needs a test
 * or QA result: it never explains how to strip code evidence.
 *
 * @param gate - The refused gate.
 * @param implemented - The task's recorded `implemented` evidence, if any.
 * @returns The note, or `null`.
 * @task T12220
 */
export function decisionOnlyRouteNote(
  gate: VerificationGate,
  implemented: { atoms: readonly EvidenceAtom[] } | undefined,
): string | null {
  if (!DECISION_ONLY_RELAXED_GATES.includes(gate)) return null;
  const code = implemented?.atoms.find(
    (a): a is Extract<EvidenceAtom, { kind: 'commit' | 'pr' }> =>
      a.kind === 'commit' || a.kind === 'pr',
  );
  const replace = 'Re-verifying a gate replaces its atoms; it never appends to them.';
  if (code !== undefined)
    return (
      `The decision-only route does not apply: implemented carries ` +
      `${code.kind === 'commit' ? `commit:${code.sha}` : `pr:${code.prNumber}`}, a code change, so ` +
      `${gate} needs a test or QA result.`
    );
  return (
    'A task that changed no code may instead take the decision-only route: record implemented ' +
    `as decision:<id>;note:<why> (no commit: or pr:), then verify ${DECISION_ONLY_RELAXED_GATES.join(' and ')} ` +
    `each explicitly with decision:<id>;note:<why>. ${replace} Or declare a gate profile ` +
    '(--add-labels profile:ops, profile:decision, profile:census or profile:audit) so they are not owed.'
  );
}

// ---------------------------------------------------------------------------
// Gate minimum evaluation
// ---------------------------------------------------------------------------

/**
 * Whether a probed `deploy:` atom stands for `gate` (T14083): only for the
 * gates the project listed in `evidence.deploySatisfies` when it was verified.
 * Static gate requirements never name `deploy`, so no gate takes one by default.
 */
function deploySatisfiesGate(gate: VerificationGate, atoms: readonly EvidenceAtom[]): boolean {
  return atoms.some((atom) => atom.kind === 'deploy' && atom.satisfiesGates.includes(gate));
}

/**
 * The profile whose extra combinations apply to these atoms (T14187): the
 * task's, while every `files:` path is a document. A code path keeps the base
 * requirements, so a profiled change that touched code still owes a commit
 * or PR.
 */
function profileForAtoms(
  profile: GateProfileName | null | undefined,
  atoms: readonly EvidenceAtom[],
): GateProfileName | null {
  if (!profile) return null;
  const paths = atoms.flatMap((atom) =>
    atom.kind === 'files' ? atom.files.map((f) => f.path) : [],
  );
  return paths.every(isDocumentEvidencePath) ? profile : null;
}

/**
 * Why a task's gate profile added nothing to `gate` for these atoms
 * (T14557), or `null`: the profile's combinations apply only while every
 * `files:` path is a document ({@link profileForAtoms}), and a refusal that
 * listed only the base combinations hid that. Names the first non-document
 * path and, for a data receipt, its supported route.
 *
 * @param taskId - The task being verified.
 * @param gate - The refused gate.
 * @param profile - The task's gate profile ({@link evidenceProfileOf}).
 * @param atoms - The validated atoms.
 * @returns The explanation, or `null` when the profile applied or adds nothing to `gate`.
 * @task T14557
 */
export function droppedProfileNote(
  taskId: string,
  gate: VerificationGate,
  profile: GateProfileName | null,
  atoms: readonly EvidenceAtom[],
): string | null {
  if (profile === null || !PROFILE_GATE_EVIDENCE[profile][gate]?.length) return null;
  if (profileForAtoms(profile, atoms) !== null) return null;
  const path = atoms
    .flatMap((atom) => (atom.kind === 'files' ? atom.files.map((f) => f.path) : []))
    .find((p) => !isDocumentEvidencePath(p));
  if (path === undefined) return null;
  const route = dataReceiptRoute(taskId, `files:${path}`);
  return (
    `profile:${profile} adds its ${gate} combinations only while every files: path is a ` +
    `document, and ${path} is not` +
    (route === null ? '' : `. ${route}`)
  );
}

/**
 * Check whether a set of validated atoms satisfies the minimum evidence
 * required for a given gate.
 *
 * @param gate - The gate being verified
 * @param atoms - Validated atoms
 * @param profile - The task's gate profile ({@link evidenceProfileOf}); its
 *   extra combinations apply while every `files:` path is a document (T14187).
 * @returns null when satisfied; otherwise the reason message
 *
 * @task T832
 * @task T14187
 * @adr ADR-051 §2.3
 */
export function checkGateEvidenceMinimum(
  gate: VerificationGate,
  atoms: EvidenceAtom[],
  profile?: GateProfileName | null,
): string | null {
  if (deploySatisfiesGate(gate, atoms)) return null;
  // Delegate to the SSoT in @cleocode/contracts (T10337). validateEvidenceForGate
  // only inspects `.kind`; the post-validation EvidenceAtom union includes the
  // `override` kind which is never present here (override-evidence flows skip
  // the minimum check entirely in engine-ops.ts). Project to the parsed-atom
  // kind set, dropping any `override` entry so the schema's narrower
  // discriminator is satisfied without a wider cast on the call site.
  const projected: Array<{ kind: ParsedEvidenceAtom['kind'] }> = [];
  for (const atom of atoms) {
    if (atom.kind === 'override') continue;
    // The narrowing above eliminates the 'override' literal — the remaining
    // kinds match ParsedEvidenceAtom['kind'] one-for-one.
    const kind: ParsedEvidenceAtom['kind'] = atom.kind;
    projected.push({ kind });
  }
  const result = validateEvidenceForGate(gate, projected, profileForAtoms(profile, atoms));
  return result.ok ? null : result.message;
}

/**
 * Detailed variant of {@link checkGateEvidenceMinimum} that returns the
 * machine-readable failure (with `message` + `hint`) instead of a flat
 * string. Use this when the caller needs the multi-line CLI `fix:` hint
 * (T9949) — `E_EVIDENCE_INSUFFICIENT` surfaces in engine-ops.ts populate
 * `engineError({fix: result.hint})` with this output.
 *
 * Returns `null` when the gate is satisfied.
 *
 * @param gate - The gate being verified
 * @param atoms - Validated atoms
 * @param profile - The task's gate profile, as for {@link checkGateEvidenceMinimum} (T14187).
 * @returns `null` when satisfied; `{ message, hint }` when not
 *
 * @task T9949
 * @task T14187
 * @adr ADR-051 §2.3
 */
export function checkGateEvidenceMinimumDetailed(
  gate: VerificationGate,
  atoms: EvidenceAtom[],
  profile?: GateProfileName | null,
): { message: string; hint: string } | null {
  if (deploySatisfiesGate(gate, atoms)) return null;
  const projected: Array<{ kind: ParsedEvidenceAtom['kind'] }> = [];
  for (const atom of atoms) {
    if (atom.kind === 'override') continue;
    const kind: ParsedEvidenceAtom['kind'] = atom.kind;
    projected.push({ kind });
  }
  const result = validateEvidenceForGate(gate, projected, profileForAtoms(profile, atoms));
  return result.ok ? null : { message: result.message, hint: result.hint };
}

/**
 * Compose a {@link GateEvidence} record from validated atoms.
 *
 * @param atoms - Validated evidence atoms
 * @param capturedBy - Agent identifier
 * @param override - True when CLEO_OWNER_OVERRIDE is set
 * @param overrideReason - Reason supplied with the override
 * @param context - Task and criterion context used to capture durable proof bindings.
 * @param gate - Gate associated with the captured result and artifact references.
 * @returns Canonical GateEvidence ready to persist
 *
 * @task T832
 */
export function composeGateEvidence(
  atoms: EvidenceAtom[],
  capturedBy: string,
  override?: boolean,
  overrideReason?: string,
  context?: EvidenceValidationContext,
  gate?: VerificationGate,
): GateEvidence {
  const result: GateEvidence = {
    atoms,
    capturedAt: new Date().toISOString(),
    capturedBy,
  };
  if (override) {
    result.override = true;
    if (overrideReason) result.overrideReason = overrideReason;
  }
  if (context && gate) {
    const linkedIds = new Set(
      atoms.flatMap((atom) =>
        atom.kind === 'satisfies' && atom.targetTaskId === context.task.id && atom.resolvedAcUuid
          ? [atom.resolvedAcUuid]
          : [],
      ),
    );
    const artifactPaths = atoms.flatMap((atom) =>
      atom.kind === 'files' ? atom.files.map((file) => file.path) : [],
    );
    // T12689: artifacts a criterion's named paths are checked against —
    // inspected files plus what a PR changed (a deletion-only PR has no files).
    const coveredPaths = new Set(
      [
        ...artifactPaths,
        ...atoms.flatMap((atom) => (atom.kind === 'pr' ? (atom.changedPaths ?? []) : [])),
      ].map(normalizeEvidencePath),
    );
    const basisOf = (text: string): 'files' | 'self-attested' =>
      (extractTaskAcFilesWithProvenance({ acceptance: [text] }).files ?? []).some((path) =>
        coveredPaths.has(normalizeEvidencePath(path)),
      )
        ? 'files'
        : 'self-attested';
    const resultAtomIndices = atoms.flatMap((atom, index) => {
      if (gate === 'implemented')
        return atom.kind === 'commit' || atom.kind === 'pr' || atom.kind === 'decision'
          ? [index]
          : [];
      return atom.kind === 'tool' ||
        atom.kind === 'test-run' ||
        atom.kind === 'qa-run' ||
        atom.kind === 'ci' ||
        atom.kind === 'ci-run'
        ? [index]
        : [];
    });
    result.scope = {
      taskId: context.task.id,
      gate,
      classification: classifyEvidenceTask(context),
      criteria: context.criteria
        .filter((criterion) => linkedIds.has(criterion.id))
        .map((criterion) => ({
          criterionId: criterion.id,
          criterionHash: createHash('sha256').update(criterion.text).digest('hex'),
          artifactPaths: artifactPaths.length
            ? artifactPaths
            : (context.task.verification?.evidence?.implemented?.scope?.criteria.find(
                (link) => link.criterionId === criterion.id,
              )?.artifactPaths ?? []),
          resultAtomIndices,
          ...(gate === 'implemented' ? { basis: basisOf(criterion.text) } : {}),
        })),
    };
  }
  return result;
}

// ---------------------------------------------------------------------------
// Re-verification (staleness check at complete time)
// ---------------------------------------------------------------------------

/**
 * Result of re-verifying stored evidence at complete time.
 *
 * @task T832
 */
export interface RevalidationResult {
  stillValid: boolean;
  failedAtoms: Array<{ atom: EvidenceAtom; reason: string }>;
}

/**
 * Why a `test-run:`/`qa-run:` result, or a `tool:` run (T13003), does not
 * describe this task's work (T14004), or null. The binding records the HEAD it
 * was bound to (a tool run, the HEAD it measured), and that HEAD must have seen
 * the task's `implemented` work:
 *
 * - `commit:` — the run head is that commit or contains it. An older commit
 *   (the branch base, main before the work) never saw the work.
 * - `pr:` — the run head is, or contains, the merge commit or the PR's final
 *   head: its recorded `headSha` (a squash merge too), else the merge's second
 *   parent. An earlier branch commit never saw the whole change.
 *
 * "Seen" also holds when the HEAD carries a patch-equivalent commit
 * (`git cherry`): a rebase or a message-only amend keeps the patch, not the
 * SHA (T13003).
 *
 * Evidence bound in another task's worktree is refused even when `cleo
 * complete` runs from that same worktree. A commit git cannot read (a shallow
 * clone) is refused and said so. Skipped while no implemented commit is
 * recorded, or for an atom with no HEAD.
 *
 * @param task - The task (its recorded `implemented` evidence is read).
 * @param atoms - The gate's atoms.
 * @param projectRoot - The CLEO store root (the task's checkout is resolved from it).
 * @returns The refusal, or null.
 * @task T14004
 * @task T13003
 */
export async function boundHeadGapReason(
  task: Pick<Task, 'id' | 'verification'>,
  atoms: readonly EvidenceAtom[],
  projectRoot: string,
): Promise<string | null> {
  // T14083: a probed deployment is bound to the commit it serves.
  // T14149: a repeat-run is bound to the commit it tested.
  const runs = atoms.filter(
    (
      a,
    ): a is Extract<EvidenceAtom, { kind: 'test-run' | 'qa-run' | 'tool' | 'deploy' | 'ci-run' }> =>
      (a.kind === 'test-run' ||
        a.kind === 'qa-run' ||
        a.kind === 'tool' ||
        a.kind === 'deploy' ||
        a.kind === 'ci-run') &&
      typeof a.headSha === 'string',
  );
  if (runs.length === 0) return null;
  const implemented = (task.verification?.evidence?.implemented?.atoms ?? []).filter(
    (a): a is Extract<EvidenceAtom, { kind: 'commit' | 'pr' }> =>
      a.kind === 'commit' || a.kind === 'pr',
  );
  if (implemented.length === 0) return null;
  const { resolveChangeSetRoot } = await import('./change-set.js');
  const root = resolveChangeSetRoot(projectRoot, task.id).root;
  const gitOut = (args: string[]): string | null => {
    try {
      return execFileSync(
        'git',
        args,
        boundedExecOptions({
          cwd: root,
          encoding: 'utf-8',
          env: discoveryEnv(),
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      ).trim();
    } catch {
      return null;
    }
  };
  // Exit 1 is "not an ancestor"; anything else (128) is an object git lacks.
  let missing: string | null = null;
  const contains = (descendant: string, ancestor: string): boolean => {
    try {
      execFileSync(
        'git',
        ['merge-base', '--is-ancestor', ancestor, descendant],
        boundedExecOptions({
          cwd: root,
          env: discoveryEnv(),
          stdio: 'ignore',
        }),
      );
      return true;
    } catch (err) {
      const status = err instanceof Error && 'status' in err ? err.status : undefined;
      if (status !== 1) missing ??= `${ancestor}..${descendant}`;
      return false;
    }
  };
  // A prefix match needs at least 7 hex characters on both sides: '' matches everything.
  const sameCommit = (a: string, b: string): boolean =>
    a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));
  // T13003: a rebased or amended copy of the commit (same patch) in the run's
  // history. `git cherry` marks each commit of `sha^..sha` with `-` when the
  // head has its patch; every one must be marked (merges have no patch).
  const patchEquivalent = (head: string, sha: string): boolean => {
    const marks = (gitOut(['cherry', head, sha, `${sha}^`]) ?? '').split('\n').filter(Boolean);
    return marks.length > 0 && marks.every((line) => line.startsWith('-'));
  };
  const reached = (head: string, sha: string): boolean =>
    sameCommit(head, sha) || contains(head, sha) || patchEquivalent(head, sha);
  // Only positive checks accept: the run head is, or contains, the work's tip.
  const sawWork = (head: string, atom: (typeof implemented)[number]): boolean => {
    if (atom.kind === 'commit') return reached(head, atom.sha);
    const merge = atom.mergeCommitSha;
    if (reached(head, merge)) return true;
    // The PR's final head; a legacy atom without it falls back to the merge's
    // second parent. An ancestor of either (an earlier branch commit) never
    // saw the whole change.
    const tip = atom.headSha ?? gitOut(['rev-parse', '--verify', '--quiet', `${merge}^2`]);
    return tip !== null && tip !== '' && reached(head, tip);
  };
  const shas = implemented
    .map((a) => (a.kind === 'commit' ? a.sha : a.mergeCommitSha).slice(0, 12))
    .join(', ');
  for (const run of runs) {
    const head = run.headSha as string;
    missing = null;
    if (implemented.every((atom) => sawWork(head, atom))) continue;
    const bound =
      run.kind === 'tool'
        ? `tool:${run.tool} ran at ${head.slice(0, 12)}`
        : run.kind === 'deploy'
          ? `deploy:${run.provider}/${run.deploymentId} serves ${head.slice(0, 12)}`
          : run.kind === 'ci-run'
            ? run.event === 'push'
              ? `ci-run:${run.runId} (push run of ${run.workflow}) ran ${head.slice(0, 12)}`
              : `ci-run:${run.runId} (${run.test} x${run.runs}) tested ${head.slice(0, 12)}`
            : `${run.kind}:${run.path} was bound at ${head.slice(0, 12)}`;
    if (missing !== null) {
      return (
        `${bound}, and git cannot read the commits that relate it to ${task.id}'s implemented ` +
        `commit ${shas} (missing object, or a shallow clone: ${missing}). ` +
        'Fetch the full history (git fetch --unshallow) and verify again.'
      );
    }
    // A head carrying this task's own work, but not the recorded commit: the
    // implemented evidence went stale (a rebase, an amend, or a squash merge
    // recorded before the PR head was).
    const message = gitOut(['log', '-n', '20', '--format=%B', head]) ?? '';
    if (new RegExp(`\\b${task.id}\\b`).test(message)) {
      return (
        `${bound}, which carries ${task.id}'s work but not its implemented commit ${shas}: ` +
        'the branch was rebased, amended or squash-merged after implemented was recorded. ' +
        `Re-record implemented (cleo verify ${task.id} --gate implemented ...), then the run.`
      );
    }
    if (run.kind === 'ci-run') {
      return (
        `${bound}, which does not contain ${task.id}'s implemented commit ${shas}: ` +
        (run.event === 'push'
          ? `record the push run of ${run.workflow} for the merge that landed the change.`
          : 'dispatch repeat-run.yml on the default branch after the change merged, and record that run.')
      );
    }
    if (run.kind === 'deploy') {
      return (
        `${bound}, which does not contain ${task.id}'s implemented commit ${shas} (neither an ` +
        'ancestor nor a patch-equivalent copy): that deployment predates or excludes the change. ' +
        'Deploy a build that contains it and probe that deployment.'
      );
    }
    return (
      `${bound}, which never saw ${task.id}'s implemented commit ${shas}: it tested other ` +
      "work (another task's checkout, or a commit before the change). Run the tests on this " +
      "task's checkout and record that report."
    );
  }
  return null;
}

/**
 * The evidence kind whose gates a task owes now, and why a non-code kind was
 * raised to `code` (T14001, reviews of #2413).
 *
 * @task T14001
 */
export interface TaskEvidenceKindReport {
  /** The kind to read {@link requiredGatesFor} with. */
  kind: ReturnType<typeof classifyEvidenceTask>;
  /** Why a research or documentation task owes the code gates, when it does. */
  reason?: string;
}

/**
 * The evidence kind whose gates a task owes now (T14001, reviews of #2413):
 * {@link classifyEvidenceTask}, raised to `code` when its recorded
 * `implemented` evidence or `extraPaths` (a change set) touch any
 * non-document path — `files:` paths, a `pr:` atom's changed paths, a
 * `commit:` atom's diff (merge and root commits included) — or when the
 * task's own work does ({@link taskOwnWorkPaths}: branches citing it, commits
 * on the default branch whose subject cites it, and its merged PRs). A kind
 * or label set by any agent never lets a code change skip its tests, and
 * work that cannot be inspected fails closed to `code`, with the reason.
 * A task {@link declaredEvidenceKind} leaves undecided is classified by that
 * same change set (T14048): documents only make it documentation.
 *
 * @param task - The task (kind, files, labels and recorded evidence are read).
 * @param projectRoot - The CLEO store root (commits are read in the task's checkout).
 * @param extraPaths - Further paths the work touched (a derived change set).
 * @param cwd - Invocation directory, which locates the task's worktree.
 * @param deps - Merged-PR discovery (tests inject; defaults to `gh`).
 * @returns The kind, and the reason when a non-code kind owes the code gates.
 * @task T14001
 */
export async function taskEvidenceKindReport(
  task: Pick<Task, 'id' | 'kind' | 'files' | 'labels' | 'acceptance' | 'verification'>,
  projectRoot: string,
  extraPaths: readonly string[] = [],
  cwd?: string,
  deps: Pick<ChangeSetDeps, 'listMergedPrHeads'> = {},
): Promise<TaskEvidenceKindReport> {
  const kind = classifyEvidenceTask({ task });
  // T14048: a task its record leaves undecided is classified by what it changed.
  const undecided = kind === 'code' && declaredEvidenceKind(task) === null;
  if (kind === 'code' && !undecided) {
    // T14193: a profile the record overrides is named, with the deciding rule.
    const ignored = ignoredProfileReason(task);
    return ignored === null ? { kind } : { kind, reason: ignored };
  }
  // T13474: a gate profile never covers code evidence, wherever it points.
  const profile = gateProfileOf(task);
  const codeAtom = profile === null ? null : implementedCodeEvidence(task);
  if (profile !== null && codeAtom !== null) {
    // T14557: a data receipt cited as a path is named with its supported route.
    const route = dataReceiptRoute(task.id, codeAtom);
    return {
      kind: 'code',
      reason:
        `profile:${profile} does not apply: implemented carries ${codeAtom}, and a code change owes its tests` +
        (route === null ? '' : `. ${route}`),
    };
  }
  const code = (reason: string): TaskEvidenceKindReport =>
    undecided ? { kind: 'code' } : { kind: 'code', reason };
  const { resolveChangeSetRoot, taskOwnWorkPaths } = await import('./change-set.js');
  // The task's own branches, commits and merged PRs, whatever its evidence
  // cites: a spike that commits code and records `decision:` owes tests.
  const ownWork = await taskOwnWorkPaths(projectRoot, task.id, cwd, deps);
  if (!ownWork.ok) return code(`its work could not be inspected: ${ownWork.reason}`);
  const paths: string[] = [...extraPaths, ...ownWork.paths];
  const atoms = task.verification?.evidence?.implemented?.atoms ?? [];
  const root = resolveChangeSetRoot(projectRoot, task.id, cwd).root;
  for (const atom of atoms) {
    if (atom.kind === 'files') paths.push(...atom.files.map((f) => f.path));
    // A legacy `pr:` atom without its changed paths proves nothing about documents.
    else if (atom.kind === 'pr') {
      if (atom.changedPaths === undefined) {
        return code(`pr:${atom.prNumber} was recorded without its changed files`);
      }
      paths.push(...atom.changedPaths);
    } else if (atom.kind === 'commit') {
      // An unreadable commit proves nothing about documents: owe the code gates.
      const files = await commitFilesOrNull(atom.sha, root);
      if (files === null) return code(`git cannot read commit:${atom.sha} in ${root}`);
      paths.push(...files);
    }
  }
  if (undecided) return { kind: classifyEvidenceTask({ task, changedPaths: paths }) };
  const codePath = paths.find((path) => !isDocumentEvidencePath(path));
  if (codePath === undefined) return { kind };
  // T14557: a data receipt is named with its supported route, for every kind.
  const route = dataReceiptRoute(task.id, `files:${codePath}`);
  return code(`its work touches ${codePath}${route === null ? '' : `. ${route}`}`);
}

/**
 * {@link taskEvidenceKindReport}'s kind alone.
 *
 * @param task - The task (kind, files, labels and recorded evidence are read).
 * @param projectRoot - The CLEO store root.
 * @param extraPaths - Further paths the work touched (a derived change set).
 * @param cwd - Invocation directory, which locates the task's worktree.
 * @returns The kind to read {@link requiredGatesFor} with.
 * @task T14001
 */
export async function taskEvidenceKind(
  task: Pick<Task, 'id' | 'kind' | 'files' | 'labels' | 'acceptance' | 'verification'>,
  projectRoot: string,
  extraPaths: readonly string[] = [],
  cwd?: string,
): Promise<ReturnType<typeof classifyEvidenceTask>> {
  return (await taskEvidenceKindReport(task, projectRoot, extraPaths, cwd)).kind;
}

/**
 * Options for {@link revalidateEvidence}.
 *
 * @task T12102
 */
export interface RevalidateOptions {
  /**
   * Progress sink invoked once per hard atom as it is re-validated, with a
   * short human-readable line (e.g. `commit:abc1234 ok (cached) 3ms`). The
   * `cleo complete` path forwards this to stderr so a long re-validation is
   * observable; stdout stays pure JSON per the output contract. Other
   * callers omit it and see no behavioural change.
   *
   * @task T12102 (gh#1196)
   */
  onProgress?: (message: string) => void;
}

/**
 * Critical gates for which `override`-only evidence is NEVER accepted. Closes
 * the override-loophole proven 2026-05-12 — 13 mis-completed tasks in the
 * 2026-05-11 campaign passed `implemented`/`testsPassed` with override-only
 * evidence. Audit: `.cleo/rcasd/campaign-validation-2026-05-12/SYNTHESIS.md`.
 *
 * Other gates (`qaPassed`, `documented`, `securityPassed`, `cleanupDone`,
 * `nexusImpact`) MAY still accept `note:` waivers / overrides per ADR-051.
 *
 * @task T9245
 * @adr ADR-051
 */
export const CRITICAL_GATES_NO_OVERRIDE: readonly VerificationGate[] = Object.freeze([
  'implemented',
  'testsPassed',
]);

/**
 * Whether an evidence atom is a "hard" (programmatically-validated) atom.
 *
 * Hard atoms — `commit`, `files`, `test-run`, `tool`, `pr`, `decision` — carry
 * programmatic proof. Soft atoms — `override`, `note`, `url` — do not. The
 * T9245 critical-gate rule (`implemented`, `testsPassed`) requires at least one
 * hard atom even under an owner override.
 *
 * This is the SINGLE SOURCE OF TRUTH for the predicate. Both the verify-time
 * acceptance check ({@link ../validation/engine-ops.validateGateVerify}) and the
 * complete-time re-validation ({@link revalidateEvidence}) MUST use it so the
 * two checks can never diverge (gh#1105: verify accepted an override+soft-atom
 * green that complete then reversed).
 *
 * @task T9245
 * @task T12015
 * @adr ADR-051
 */
export function isHardAtom(atom: EvidenceAtom): boolean {
  return atom.kind !== 'override' && atom.kind !== 'note' && atom.kind !== 'url';
}

/**
 * The on-disk file re-validation should hash for a `files:` / `test-run:`
 * entry.
 *
 * 1. `resolvedPath`, when it still exists. It pins the file attested at verify
 *    time, independent of the completing process's cwd.
 * 2. The first candidate that is gone (`resolvedPath`, else `mainResolution`),
 *    rebased through a vanished, recorded checkout root of this project.
 * 3. `mainResolution`: how the atom resolved before T12476. It covers a
 *    verified worktree that was removed after merge.
 *
 * This only chooses bytes; the caller's sha256 comparison is the verdict.
 *
 * @internal
 * @task T12476
 */
async function resolveAttestedPath(
  resolvedPath: string | undefined,
  mainResolution: string,
  executionRoot: string,
  storeRoot: string,
): Promise<string> {
  if (resolvedPath !== undefined && existsSync(resolvedPath)) return resolvedPath;
  const pinned = resolvedPath ?? mainResolution;
  const rebased = await rebaseForRevalidation(pinned, executionRoot, storeRoot);
  if (rebased !== null) return rebased;
  return mainResolution;
}

/**
 * Rebase a legacy absolute evidence path whose checkout moved onto the live
 * root. Returns the absolute rebased path, or `null` when the path is
 * relative, still exists, or cannot be mapped safely (see
 * {@link rebaseLegacyEvidencePath} for the guards).
 *
 * @internal
 * @task T12476
 */
async function rebaseForRevalidation(
  path: string,
  executionRoot: string,
  storeRoot: string,
): Promise<string | null> {
  if (!isAbsolute(path) || existsSync(path)) return null;
  const recordedRoots = await loadRecordedProjectRoots(storeRoot);
  return rebaseLegacyEvidencePath(path, [executionRoot, storeRoot], recordedRoots);
}

/**
 * Re-validate stored evidence to detect tampering between verify and complete.
 *
 * Hard atoms (commit, files, test-run, tool) are re-executed. Soft atoms
 * (url, note, override) pass through unchanged.
 *
 * T9245: when `gate` ∈ {@link CRITICAL_GATES_NO_OVERRIDE}, override-only
 * evidence is rejected at re-validation time. Forces the worker to produce
 * real programmatic proof for `implemented` and `testsPassed`.
 *
 * @param evidence - Previously-stored evidence
 * @param projectRoot - Absolute path to project root
 * @param gate - Optional gate name; when provided enables the critical-gate
 *   override-rejection check (T9245). Omit for back-compat callers.
 * @param taskId - Optional CLEO task ID; enables git-show fallback for files
 *   that were on the task branch at verify time but are now on main after
 *   merge (T11959). When provided, sha256 comparison uses the same git-show
 *   resolution path as validate time so the checksums remain consistent.
 * @param options - Optional {@link RevalidateOptions} progress sink (T12102).
 * @returns Revalidation outcome
 *
 * @task T832
 * @task T9245
 * @task T11959
 * @task T12102
 * @task T12107
 * @adr ADR-051 §5 / §8 (Decision 8)
 */
export async function revalidateEvidence(
  evidence: GateEvidence,
  projectRoot: string,
  gate?: VerificationGate,
  taskId?: string,
  options?: RevalidateOptions,
): Promise<RevalidationResult> {
  if (taskId && gate && !evidence.override) {
    const { getTaskAccessor } = await import('../store/data-accessor.js');
    const accessor = await getTaskAccessor(resolveCanonicalProjectRoot(projectRoot));
    const task = await accessor.loadSingleTask(taskId);
    if (!task)
      throw new CleoError(ExitCode.NOT_FOUND, `Evidence task ${taskId} is missing`, {
        fix: `cleo find "${taskId}"`,
      });
    const context: EvidenceValidationContext = {
      task,
      gates: [gate],
      criteria: await accessor.getAcRows(taskId),
    };
    let reason = checkTaskEvidenceContext(context, gate, evidence.atoms);
    // T14004: a run bound in another task's checkout is not this task's evidence.
    reason ??= await boundHeadGapReason(task, evidence.atoms, projectRoot);
    // T14927: a push run stands only while the implemented diff is still the
    // workflow-only change it was judged against.
    reason ??= await pushRunDiffDriftReason(
      context,
      evidence.atoms,
      resolveEvidenceExecutionRoot(projectRoot),
    );
    if (
      !reason &&
      !(
        classifyEvidenceTask(context) !== 'code' &&
        isDecisionOnlyImplementation(task.verification?.evidence?.implemented) &&
        DECISION_ONLY_RELAXED_GATES.includes(gate)
      )
    ) {
      reason = checkGateEvidenceMinimum(gate, evidence.atoms, evidenceProfileOf(task));
    }
    if (!reason && evidence.scope) {
      if (evidence.scope.taskId !== taskId || evidence.scope.gate !== gate)
        reason = 'Evidence scope does not match the current task and gate.';
      for (const link of evidence.scope.criteria) {
        const criterion = context.criteria.find((row) => row.id === link.criterionId);
        if (
          !criterion ||
          createHash('sha256').update(criterion.text).digest('hex') !== link.criterionHash
        )
          reason = `Criterion ${link.criterionId} changed after verification; record fresh evidence.`;
      }
    }
    if (reason)
      return {
        stillValid: false,
        failedAtoms: [
          { atom: evidence.atoms[0] ?? { kind: 'note', note: 'missing evidence' }, reason },
        ],
      };
  }
  // T9245: critical-gate override rejection.
  // When the gate is `implemented` or `testsPassed`, evidence that has no
  // non-override hard atom is rejected outright. We define "override-only"
  // as: evidence.override === true AND every recorded atom is either
  // `kind: 'override'` or `kind: 'note'` (notes alone are insufficient too).
  if (gate && CRITICAL_GATES_NO_OVERRIDE.includes(gate)) {
    const hasHardAtom = evidence.atoms.some(isHardAtom);
    if (evidence.override === true && !hasHardAtom) {
      return {
        stillValid: false,
        failedAtoms: [
          {
            atom: { kind: 'override', reason: evidence.overrideReason ?? 'unspecified' },
            reason:
              `T9245: gate '${gate}' rejects override-only evidence. ` +
              `Critical gates (${CRITICAL_GATES_NO_OVERRIDE.join(', ')}) require a hard atom ` +
              `(commit/files/test-run/tool). Re-verify with real evidence.`,
          },
        ],
      };
    }
  }

  if (evidence.override) {
    // Override evidence on non-critical gates is not re-validated — it had no
    // programmatic proof to begin with.
    return { stillValid: true, failedAtoms: [] };
  }

  const failed: Array<{ atom: EvidenceAtom; reason: string }> = [];

  for (const atom of evidence.atoms) {
    switch (atom.kind) {
      case 'url':
      case 'note':
      case 'override':
        break;
      case 'commit': {
        // T12102 (gh#1196): routed through the revalidation cache — keyed on
        // (commitSha, headSha), both immutable git facts, so a hit is exactly
        // as sound as re-running the git spawns. See revalidation-cache.ts.
        const startedAt = Date.now();
        const cached = await revalidateCommitAtom(atom.sha, {
          storeRoot: projectRoot,
          // T12308: same hint as validation used, so a multi-repo root cannot
          // verify green and then re-validate against a different sibling.
          executionRoot: resolveEvidenceExecutionRoot(projectRoot, undefined, {
            commitSha: atom.sha,
          }),
        });
        if (!cached.check.ok) failed.push({ atom, reason: cached.check.reason });
        options?.onProgress?.(
          `commit:${atom.sha.slice(0, 7)} ${cached.check.ok ? 'ok' : 'FAILED'}` +
            `${cached.fromCache ? ' (cached)' : ''} ${Date.now() - startedAt}ms`,
        );
        break;
      }
      case 'files': {
        // Deliberately NOT cached (T12102): the read-and-compare-sha256 below
        // IS the staleness guarantee; a cheaper key would weaken it.
        const startedAt = Date.now();
        // T12107 (gh#1195): mirror validateFiles' resolution order so the
        // sha256 captured at verify time compares against the same bytes —
        // when a sibling `commit:` atom anchors the evidence, its tree is
        // checked FIRST (the file may still be absent from the local checkout
        // at complete time when local main was never fast-forwarded).
        const siblingCommit = evidence.atoms.find(
          (a): a is Extract<EvidenceAtom, { kind: 'commit' }> => a.kind === 'commit',
        );
        // T12848: each path re-reads the merge of the PR that changed it —
        // the same anchor validateFiles hashed at verify time.
        const prAnchors = evidence.atoms.filter(
          (a): a is Extract<EvidenceAtom, { kind: 'pr' }> => a.kind === 'pr',
        );
        const siblingPr = prAnchors[0];
        const anchorFor = (path: string): string | undefined =>
          siblingPr ? prMergeCommitForPath(prAnchors, path) : siblingCommit?.sha;
        const rootAnchor = anchorFor(atom.files[0]?.path ?? '');
        const executionRoot = resolveEvidenceExecutionRoot(
          projectRoot,
          undefined,
          rootAnchor === undefined ? {} : { commitSha: rootAnchor },
        );
        for (const f of atom.files) {
          const siblingCommitSha = anchorFor(f.path);
          // T12476: read the file hashed at verify time, in this order:
          //   1. `resolvedPath` — pins the attested file regardless of cwd;
          //   2. that path rebased through a vanished recorded project root;
          //   3. main's resolution of `path` (execution root). This covers the
          //      ADR-055 lifecycle — verify in a worktree, remove it after
          //      merge, complete from main — where the pinned file is gone but
          //      the merged copy is present.
          // Every step only chooses which bytes to hash; the sha256 comparison
          // below decides, so none of them can pass a modified file.
          const mainResolution = isAbsolute(f.path) ? f.path : resolvePath(executionRoot, f.path);
          const abs = await resolveAttestedPath(
            f.resolvedPath,
            mainResolution,
            executionRoot,
            projectRoot,
          );
          let content: Buffer | null = null;

          if (siblingCommitSha) {
            content = await gitShowFileContentAtCommit(f.path, siblingCommitSha, executionRoot);
          }
          if (siblingPr && content === null) {
            failed.push({
              atom,
              reason: `Cannot inspect ${f.path} at recorded PR merge ${siblingCommitSha}; current checkout bytes cannot substitute.`,
            });
            continue;
          }
          if (!content && existsSync(abs)) {
            content = await readFile(abs);
          }
          if (!content && taskId) {
            // T11959: git-show fallback — file may have been on task branch at
            // verify time and is now on main after merge, or it may still only
            // exist on the branch. Use the same resolution path as validateFiles.
            content = await gitShowFileContent(f.path, taskId, executionRoot);
          }

          if (!content) {
            failed.push({ atom, reason: `File removed since verify: ${f.path}` });
            break;
          }
          const sha256 = createHash('sha256').update(content).digest('hex');
          if (sha256 !== f.sha256) {
            // T13738: builds before the fix hashed git blobs after a lossy text
            // decode. Name that cause so the remedy (re-verify) is clear; the
            // old hash is never accepted.
            const lossy = createHash('sha256')
              .update(Buffer.from(content.toString('utf-8'), 'binary'))
              .digest('hex');
            failed.push({
              atom,
              reason:
                lossy === f.sha256
                  ? `Recorded hash for ${f.path} likely came from a build that mis-hashed non-ASCII content (T13738); check the file, then re-run \`cleo verify\` to record the correct hash.`
                  : `File modified since verify: ${f.path} (expected ${f.sha256.slice(0, 8)}, got ${sha256.slice(0, 8)})`,
            });
            break;
          }
        }
        options?.onProgress?.(
          `files:${atom.files.length} path(s) ` +
            `${failed.some((x) => x.atom === atom) ? 'FAILED' : 'ok'} ${Date.now() - startedAt}ms`,
        );
        break;
      }
      case 'test-run': {
        // Deliberately NOT cached (T12102): same reasoning as files: — the
        // content hash comparison IS the staleness guarantee.
        const startedAt = Date.now();
        // T12476: same order as `files:` — pinned `resolvedPath`, then a
        // rebase through a vanished recorded root, then main's store-root
        // resolution of `path`. The sha256 comparison below decides.
        const abs = await resolveAttestedPath(
          atom.resolvedPath,
          isAbsolute(atom.path) ? atom.path : resolvePath(projectRoot, atom.path),
          resolveEvidenceExecutionRoot(projectRoot),
          projectRoot,
        );
        if (!existsSync(abs)) {
          failed.push({ atom, reason: `test-run file removed since verify: ${atom.path}` });
          options?.onProgress?.(`test-run:${atom.path} FAILED ${Date.now() - startedAt}ms`);
          break;
        }
        const content = await readFile(abs);
        const sha256 = createHash('sha256').update(content).digest('hex');
        if (sha256 !== atom.sha256) {
          failed.push({ atom, reason: `test-run output modified since verify: ${atom.path}` });
        }
        options?.onProgress?.(
          `test-run:${atom.path} ${sha256 === atom.sha256 ? 'ok' : 'FAILED'} ${Date.now() - startedAt}ms`,
        );
        break;
      }
      case 'qa-run': {
        // As for test-run: the receipt's content hash is the staleness guarantee.
        const abs = await resolveAttestedPath(
          atom.resolvedPath,
          isAbsolute(atom.path) ? atom.path : resolvePath(projectRoot, atom.path),
          resolveEvidenceExecutionRoot(projectRoot),
          projectRoot,
        );
        if (!existsSync(abs)) {
          failed.push({ atom, reason: `qa-run receipt removed since verify: ${atom.path}` });
          break;
        }
        const sha256 = createHash('sha256')
          .update(await readFile(abs))
          .digest('hex');
        if (sha256 !== atom.sha256) {
          failed.push({ atom, reason: `qa-run receipt modified since verify: ${atom.path}` });
        }
        options?.onProgress?.(`qa-run:${atom.path} ${sha256 === atom.sha256 ? 'ok' : 'FAILED'}`);
        break;
      }
      case 'tool': {
        // Tool atoms are not re-executed (too slow for every complete call);
        // they are trusted once verified. Evidence for qaPassed / testsPassed
        // should use test-run / files to anchor the state.
        break;
      }
      case 'loc-drop':
        // LOC counts are immutable once captured — no re-execution possible.
        // The counts are structural facts about the migration; the atom is
        // trusted as-is once validated at verify time.
        break;
      case 'callsite-coverage':
        // Callsite hit counts are captured at verify time and treated as
        // immutable structural facts — no re-execution at complete time.
        break;
      case 'decision':
        // Decision atoms reference brain_decisions rows which are immutable
        // once accepted/proposed. Re-validation is not performed at complete
        // time — the DB row is trusted as captured at verify time.
        break;
      case 'ci': {
        // T12634: a merge-commit atom is trusted as captured, like `pr:`.
        // T12742: a completed conclusion is NOT immutable — a GitHub re-run
        // adds a newer attempt — so an atom that leaned on a later main commit
        // re-fetches that run's latest attempt (and the PR head's) here.
        if (!atom.descendantSha) break;
        const { recheckCiDescendantAtom } = await import('../release/ci-evidence.js');
        const recheck = await recheckCiDescendantAtom(
          atom,
          resolveEvidenceExecutionRoot(projectRoot, undefined, {
            commitSha: atom.mergeCommitSha,
          }),
        );
        if (!recheck.ok) failed.push({ atom, reason: recheck.reason });
        break;
      }
      case 'ci-run': {
        // T14149: a re-run of the repeat-run that went red, or a run that moved
        // to another commit, no longer stands; containment is re-checked above.
        const { recheckCiRunAtom } = await import('../release/ci-run-evidence.js');
        const recheck = recheckCiRunAtom(atom, resolveEvidenceExecutionRoot(projectRoot));
        if (!recheck.ok) failed.push({ atom, reason: recheck.reason });
        break;
      }
      case 'deploy':
        // T14083: the probe is not re-run (the deployment may have moved on
        // since); the SHA containment it carries is re-checked above, through
        // boundHeadGapReason.
        break;
      case 'pr':
        // PR atoms capture (prNumber, mergedAt, mergeCommitSha) at verify
        // time. A merged PR's mergedAt is immutable, so the atom is trusted
        // as captured. Re-validation would require another `gh` round trip
        // and add network dependency to every `cleo complete` invocation.
        break;
      case 'satisfies':
        // ADR-079-r2: satisfies bindings resolve to evidence_satisfies_bindings
        // rows owned by the T10507 validator. The row's target_ac_uuid is the
        // immutable canonical form; the W_AC_ALIAS_DRIFTED warning surface
        // (validator-side) gives the author one cycle to update before the
        // next verify rejects. No re-validation at complete time — the
        // recorded canonical UUID is the immutable trust surface.
        break;
      default:
        // Exhaustiveness — unreachable if EvidenceAtom is complete.
        break;
    }
  }

  return { stillValid: failed.length === 0, failedAtoms: failed };
}

/**
 * Re-validate a `commit:` atom at complete time, consulting the T12102
 * revalidation cache first.
 *
 * The cache key is `(commitSha, headSha)` — every check
 * {@link validateCommit} performs on this path (no `taskId`, so
 * `getEffectiveHead` resolves to `HEAD`) is an immutable fact of the git
 * DAG once both SHAs are fixed, so a cache hit is exactly as sound as
 * re-running the git spawns. Only successful validations are cached: a
 * "commit not found" failure is NOT immutable (a later `git fetch` can
 * make the object appear), so failures always re-run.
 *
 * When `HEAD` cannot be resolved (not a git checkout, bare failure), the
 * cache is bypassed entirely and behaviour matches the pre-T12102 path.
 *
 * @param sha - Commit SHA recorded at verify time.
 * @param projectRoot - Absolute path used as cwd for git operations.
 * @returns The {@link AtomValidation} plus whether it came from cache.
 *
 * @internal
 * @task T12102 (gh#1196)
 */
async function revalidateCommitAtom(
  sha: string,
  roots: EvidenceRoots,
  /**
   * The repo the evidence is ABOUT. Required (gh#1365).
   *
   * `head` below MUST come from this same root. gh#1419 — closed — was the
   * tool-evidence cache key omitting the working directory, so a run in one
   * worktree satisfied a gate verified in another. Deriving `head` (and
   * therefore the revalidation key) from the store root while validating
   * against a worktree would re-create that defect in this cache. The entry
   * LOCATION stays under `projectRoot` because the store is shared; it is the
   * KEY that must distinguish trees, and it does so via this head.
   */
): Promise<{ check: AtomValidation; fromCache: boolean }> {
  const { storeRoot: projectRoot, executionRoot } = roots;
  const headResult = await runCommand('git', ['rev-parse', 'HEAD'], executionRoot);
  const head = headResult.exitCode === 0 ? headResult.stdout.trim() : null;
  if (!head) {
    return { check: await validateCommit(sha, roots), fromCache: false };
  }
  const key = computeCommitRevalidationKey(sha, head);
  const hit = readCommitRevalidationEntry(projectRoot, key);
  if (hit) {
    return {
      check: { ok: true, atom: { kind: 'commit', sha: hit.sha, shortSha: hit.shortSha } },
      fromCache: true,
    };
  }
  const check = await validateCommit(sha, roots);
  if (check.ok && check.atom.kind === 'commit') {
    try {
      writeCommitRevalidationEntry(projectRoot, {
        schemaVersion: 1,
        kind: 'commit-revalidation',
        key,
        sha: check.atom.sha,
        shortSha: check.atom.shortSha,
        head,
        capturedAt: new Date().toISOString(),
      });
    } catch {
      // Cache writes are advisory — a read-only .cleo dir must not fail a
      // legitimate completion.
    }
  }
  return { check, fromCache: false };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** {@link CommandResult} with stdout kept as the raw bytes the child wrote. */
interface RawCommandResult {
  exitCode: number | null;
  stdout: Buffer;
  stderr: string;
}

async function runCommand(cmd: string, args: string[], cwd: string): Promise<CommandResult> {
  const r = await runCommandRaw(cmd, args, cwd);
  return { ...r, stdout: r.stdout.toString('utf-8') };
}

/**
 * Run a command and keep stdout as raw bytes. Use it when the output is hashed
 * (git blobs): decoding to text first replaces invalid UTF-8 and loses bytes
 * (T13738).
 */
function runCommandRaw(cmd: string, args: string[], cwd: string): Promise<RawCommandResult> {
  return new Promise((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', (d: Buffer) => stdout.push(d));
    child.stderr?.on('data', (d: Buffer) => stderr.push(d));
    const done = (exitCode: number | null): void =>
      resolve({
        exitCode,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr).toString('utf-8'),
      });
    child.on('error', () => done(null));
    child.on('close', (code) => done(code));
  });
}

function tailString(s: string, max: number): string {
  if (s.length <= max) return s;
  return '…' + s.slice(s.length - max + 1);
}
