/**
 * `cleo complete` proves testsPassed/qaPassed from merged CI itself (T12960).
 *
 * Once a task's latest implementation has merged, its PR's required CI on the
 * merge commit is the strongest test evidence there is (D11149), and the
 * scoped runs recorded before merge stop counting (D11150, T12656, T12965).
 * Rather than refuse and send the agent off to run the whole suite locally,
 * completion synthesizes the `ci:<pr>` atom, validates it through the one
 * gate-write path (`validateGateVerify`, so nothing here is a second
 * validator), and records it with a note saying who recorded it and why.
 *
 * When CI does not hold, the refusal names the remedy that can work: still
 * pending → wait for CI and retry; a final red, a skipped or missing required
 * job, or a PR the `pr:` check refuses → fix CI, or record a targeted
 * `test-run:` on the default branch after the merge that covers the change
 * (T13623), which then stands in for testsPassed. Never an open-ended wait on CI that has
 * already concluded. When a lookup failed (`gh` unreachable, commits missing
 * locally), which PR carries the change is unknown: nothing is recorded and
 * the agent is told to retry or record `tool:test`, never to fix CI.
 *
 * Gates recorded here persist even when completion then fails on a later,
 * unrelated check (dependencies, AC coverage, IVTR): they are valid evidence
 * on their own, validated through the same path as `cleo verify`, and the
 * next `cleo complete` reuses them instead of resolving CI again.
 *
 * @task T12960
 * @task T12656
 * @task T12965
 */

import type { AcRow, LocalAncestryMode, Task, VerificationGate } from '@cleocode/contracts';
import type { EngineResult } from '../engine-result.js';
import { resolveDefaultBranchRef } from '../git/base-ref.js';
import { readCiSatisfies, TARGETED_RUN_COVERAGE } from '../release/ci-evidence.js';
import type { GateVerifyParams, GateVerifyResult } from '../validation/engine-ops.js';
import {
  type MergeProbeDeps,
  qaPassedSupersededReason,
  scopedRunStandsAfterRedCi,
  type TaskMergeInfo,
  taskChangeMergeState,
  testsPassedSupersededReason,
} from './affected-scope.js';
import { isLandedOnDefaultBranch, resolveChangeSetRoot } from './change-set.js';
import { captureTreeHash } from './tool-cache.js';

/** Gates merged CI can attest (D11149). */
const CI_GATES: readonly VerificationGate[] = ['testsPassed', 'qaPassed'];

/** Injectable I/O for {@link satisfyGatesFromMergedCi}. */
export interface MergedCiDeps {
  /** Merge-state probes (change-set `gh` lookup, git ancestry). */
  merge?: MergeProbeDeps;
  /** Whether the project accepts `ci:<pr>` evidence; defaults to `evidence.ciSatisfies`. */
  ciSatisfies?: (storeRoot: string) => boolean;
  /**
   * Current tree hash of the task's tree; defaults to the tool cache's
   * `captureTreeHash` in the task's change-set root — the root `cleo done`
   * and the `test-run:` binding use (T12965 review M2).
   */
  currentTree?: (storeRoot: string, taskId: string) => Promise<string | null> | string | null;
  /** Whether a commit has landed on origin's default branch; defaults to `isLandedOnOriginDefault` (T13627). */
  landed?: (root: string, sha: string) => boolean;
  /** Canonical acceptance criteria of the task; defaults to the task store. */
  acRows?: (storeRoot: string, taskId: string) => Promise<readonly AcRow[]>;
  /** The gate write; defaults to `validateGateVerify`. */
  recordGates?: (
    storeRoot: string,
    params: GateVerifyParams,
  ) => Promise<EngineResult<GateVerifyResult>>;
}

/** What {@link satisfyGatesFromMergedCi} did. */
export type MergedCiOutcome =
  | {
      /** CI evidence was validated and recorded for {@link gates}. */
      kind: 'recorded';
      /** The PR whose merge-commit CI was recorded (`<n>` or `<component>@<n>`). */
      pr: string;
      /** Gates recorded from that CI. */
      gates: VerificationGate[];
    }
  | {
      /** The change merged and its required CI is still running: wait and retry. */
      kind: 'wait-for-ci';
      /** Why the CI does not hold yet. */
      reason: string;
    }
  | {
      /**
       * The change merged and its required CI concluded without proving the
       * gates (red, skipped or missing required jobs, or the PR is refused):
       * fix CI, or record a covering test-run on the default branch (T13623).
       */
      kind: 'ci-red';
      /** Why the CI does not hold. */
      reason: string;
      /**
       * T14831: true when every required-check evaluation behind the refusal
       * (the PR head's, and the merge commit's when consulted) found no
       * required check at all. Structured, from the validators; never read
       * from the reason text. A pr-unverified waiver may stand in only then.
       */
      requiredChecksMissing?: boolean;
    }
  | {
      /** Nothing recorded; the ordinary gate checks decide. */
      kind: 'skipped';
      /** Why the recorded testsPassed no longer stands, when it does not. */
      testsPassedReason: string | null;
      /** Why the recorded qaPassed no longer stands (a qa-run whose tree moved, T13427). */
      qaPassedReason: string | null;
      /** Why merged CI could not stand in, when it was tried. */
      ciUnavailable?: string;
      /**
       * The manifest-only change testsPassed stood for through its lockfile
       * importers (T14163); `cleo complete` records it on the gate.
       */
      testsPassedStandIn?: { mergeCommit: string; importers: string[] };
      /**
       * Local-ancestry completion mode resolved in a remote-less repository
       * without a remote merge-status lookup (T15353).
       */
      localAncestry?: LocalAncestryMode;
    };

/**
 * Whether a CI refusal describes checks that have not concluded yet, as
 * opposed to a final failure. Pending only when the reason names a pending
 * run and no concluded failure (`startup_failure` and every other
 * `*_failure` conclusion included), skip or missing check.
 *
 * @param reason - The refusal text from the `ci:`/`pr:` validators.
 * @returns True when waiting for CI can resolve it.
 * @task T12960
 */
export function isPendingCiReason(reason: string): boolean {
  return (
    /\bpending\b|\bin_progress\b|\bqueued\b/i.test(reason) &&
    // `\w*_failure` covers startup_failure and any other *_failure conclusion.
    !/\b(\w*_failure|failure|failed|cancelled|timed_out|action_required|missing|skipped|not found|no SUCCESS)\b/i.test(
      reason,
    )
  );
}

/** `satisfies:` links for a CI write: the gate's prior criteria, else implemented's. */
function criterionLinks(task: Task, gate: VerificationGate, rows: readonly AcRow[]): string[] {
  const evidence = task.verification?.evidence;
  const prior = evidence?.[gate]?.scope?.criteria ?? [];
  const ids = (prior.length > 0 ? prior : (evidence?.implemented?.scope?.criteria ?? [])).map(
    (link) => link.criterionId,
  );
  return rows
    .filter((row) => ids.includes(row.id))
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((row) => `satisfies:${task.id}#AC${row.ordinal}`);
}

async function defaultRecordGates(
  storeRoot: string,
  params: GateVerifyParams,
): Promise<EngineResult<GateVerifyResult>> {
  const { validateGateVerify } = await import('../validation/engine-ops.js');
  return validateGateVerify(storeRoot, params);
}

function defaultCurrentTree(storeRoot: string, taskId: string): Promise<string | null> {
  return captureTreeHash(resolveChangeSetRoot(storeRoot, taskId).root);
}

async function defaultAcRows(storeRoot: string, taskId: string): Promise<readonly AcRow[]> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  return (await getTaskAccessor(storeRoot)).getAcRows(taskId);
}

/** Classify a CI refusal as pending (wait) or concluded (fix or run locally). */
function ciRefusal(reason: string): MergedCiOutcome {
  return isPendingCiReason(reason) ? { kind: 'wait-for-ci', reason } : { kind: 'ci-red', reason };
}

/**
 * Satisfy a task's testsPassed/qaPassed from its merged PR's required CI when
 * they are missing or no longer stand, before `cleo complete` checks gates.
 *
 * Runs only for required CI gates that are unrecorded, or a testsPassed that
 * {@link testsPassedSupersededReason} no longer accepts (a scoped run after
 * merge, or a test-run whose tree moved). Ordinary completions with standing
 * gates pay nothing. The PR is the merged PR that carries the task's latest
 * implementation ({@link taskChangeMergeState}) — never one that merely cites
 * the task; a stacked PR is not judged.
 *
 * @param task - The task being completed (as loaded).
 * @param storeRoot - CLEO store root.
 * @param requiredGates - The project's required verification gates.
 * @param deps - Injectable I/O.
 * @returns What was recorded, a CI refusal, or why nothing was.
 * @example
 * ```ts
 * const ci = await satisfyGatesFromMergedCi(task, root, ['implemented', 'testsPassed']);
 * if (ci.kind === 'wait-for-ci') throw new Error(ci.reason);
 * ```
 * @task T12960
 * @task T14163
 */
export async function satisfyGatesFromMergedCi(
  task: Task,
  storeRoot: string,
  requiredGates: readonly VerificationGate[],
  deps: MergedCiDeps = {},
): Promise<MergedCiOutcome> {
  // T14163: a manifest-only change that stood through its lockfile importers
  // is reported with the outcome, so cleo complete records why.
  let scoped: { mergeCommit: string; importers: string[] } | undefined;
  const outcome = await mergedCiOutcome(task, storeRoot, requiredGates, deps, (s) => {
    scoped = s;
  });
  return outcome.kind === 'skipped' && outcome.testsPassedReason === null && scoped
    ? { ...outcome, testsPassedStandIn: scoped }
    : outcome;
}

/** {@link satisfyGatesFromMergedCi}, telling `onManifestScoped` of a T14163 stand-in. */
async function mergedCiOutcome(
  task: Task,
  storeRoot: string,
  requiredGates: readonly VerificationGate[],
  deps: MergedCiDeps,
  onManifestScoped: (scoped: { mergeCommit: string; importers: string[] }) => void,
): Promise<MergedCiOutcome> {
  const ciGates = CI_GATES.filter((g) => requiredGates.includes(g));
  if (ciGates.length === 0)
    return { kind: 'skipped', testsPassedReason: null, qaPassedReason: null };

  let merge: TaskMergeInfo | undefined;
  const mergeInfo = async (): Promise<TaskMergeInfo> => {
    merge ??= await taskChangeMergeState(task, storeRoot, deps.merge);
    return merge;
  };

  const testsPassedReason =
    task.verification?.gates?.testsPassed === true && ciGates.includes('testsPassed')
      ? await testsPassedSupersededReason(task.verification?.evidence?.testsPassed?.atoms ?? [], {
          mergeState: mergeInfo,
          currentTree: () => (deps.currentTree ?? defaultCurrentTree)(storeRoot, task.id),
          root: () => resolveChangeSetRoot(storeRoot, task.id).root,
          onManifestScoped,
        })
      : null;
  const qaAtoms = task.verification?.evidence?.qaPassed?.atoms ?? [];
  // T13644: the same rule as testsPassed — a moved tree, or qa-run receipts
  // that neither carry across the merge nor were recorded on main after it.
  const qaPassedReason =
    task.verification?.gates?.qaPassed === true && ciGates.includes('qaPassed')
      ? await qaPassedSupersededReason(qaAtoms, {
          mergeState: mergeInfo,
          currentTree: () => (deps.currentTree ?? defaultCurrentTree)(storeRoot, task.id),
          root: () => resolveChangeSetRoot(storeRoot, task.id).root,
        })
      : null;
  const resolveLocalAncestry = (): LocalAncestryMode | undefined => {
    if (merge !== undefined) return merge.localAncestry;
    const hasPrEvidence = (task.verification?.evidence?.implemented?.atoms ?? []).some(
      (a) => a.kind === 'pr',
    );
    if (hasPrEvidence || deps.merge?.derived?.source === 'pr') return undefined;
    const at = deps.merge?.executionRoot ?? resolveChangeSetRoot(storeRoot, task.id).root;
    const resolved = resolveDefaultBranchRef(at);
    return resolved !== null && resolved.mode === 'local'
      ? { mode: 'local-ancestry', defaultBranch: resolved.ref, reason: resolved.reason }
      : undefined;
  };
  const needs = ciGates.filter(
    (g) =>
      task.verification?.gates?.[g] !== true ||
      (g === 'testsPassed' && testsPassedReason !== null) ||
      (g === 'qaPassed' && qaPassedReason !== null),
  );
  if (needs.length === 0) {
    const localAncestry = resolveLocalAncestry();
    return {
      kind: 'skipped',
      testsPassedReason: null,
      qaPassedReason: null,
      ...(localAncestry ? { localAncestry } : {}),
    };
  }
  if (!(deps.ciSatisfies ?? readCiSatisfies)(storeRoot)) {
    const localAncestry = resolveLocalAncestry();
    return {
      kind: 'skipped',
      testsPassedReason,
      qaPassedReason,
      ...(localAncestry ? { localAncestry } : {}),
    };
  }

  const { state, prRef, changeSet, landing, unproven, lookupFailed, localAncestry } =
    await mergeInfo();
  // T15353: a local-only repository has no remotes, PRs, or CI — never emit a
  // merged-CI refusal; return the local gate reasons and local-ancestry metadata.
  if (localAncestry !== undefined) {
    return { kind: 'skipped', testsPassedReason, qaPassedReason, localAncestry };
  }
  // T13623: merged CI concluded without proving the change. A targeted
  // test-run recorded on the default branch after the merge, covering the
  // change, stands in for testsPassed; the refusal says why one did not.
  // T14026: judged against the same carry target testsPassedSupersededReason
  // uses — a recorded pr: atom (or a landing with no merge commit) names it
  // with no derived change set.
  const target = landing ?? changeSet ?? null;
  const afterRedCi = async (refusal: MergedCiOutcome): Promise<MergedCiOutcome> => {
    if (refusal.kind !== 'ci-red') return refusal;
    const missingFlag =
      refusal.requiredChecksMissing === true ? { requiredChecksMissing: true as const } : {};
    let why = 'no testsPassed is on record';
    const qaNeed = qaPassedReason ?? 'a qa-run of this tree';
    if (needs.includes('testsPassed') && task.verification?.gates?.testsPassed === true) {
      const { manifestScopedChange } = await import('./manifest-scope.js');
      const stands = scopedRunStandsAfterRedCi(
        task.verification?.evidence?.testsPassed?.atoms ?? [],
        target,
        await (deps.currentTree ?? defaultCurrentTree)(storeRoot, task.id),
        deps.landed ?? isLandedOnDefaultBranch,
        'testsPassed',
        manifestScopedChange,
      );
      const rest = needs.filter((g) => g !== 'testsPassed');
      if (stands.ok && stands.manifestScoped && target?.mergeCommitSha)
        onManifestScoped({ mergeCommit: target.mergeCommitSha, importers: stands.manifestScoped });
      if (stands.ok && rest.length === 0)
        return { kind: 'skipped', testsPassedReason: null, qaPassedReason: null };
      why = stands.ok ? `${rest.join(', ')} still needs evidence (${qaNeed})` : stands.why;
    } else if (!needs.includes('testsPassed')) {
      why = `${needs.join(', ')} still needs evidence (${qaNeed})`;
    }
    // T14026: lead with why the recorded evidence does not stand (a stale
    // test-run, say); the ci:<pr> fallback's result comes second.
    const fallback = prRef === null ? 'The merged-CI fallback' : `The ci:${prRef} fallback`;
    return {
      kind: 'ci-red',
      ...missingFlag,
      reason:
        `${why}. ${fallback} also does not hold: ${refusal.reason.replace(/^ci:\S+ does not hold: /, '')}. ` +
        'A targeted test-run recorded on the default branch after the merge stands in for ' +
        `testsPassed (T13623) when it covers ${TARGETED_RUN_COVERAGE}`,
    };
  };
  if (state !== 'merged') return { kind: 'skipped', testsPassedReason, qaPassedReason };
  if (prRef === null && lookupFailed !== undefined) {
    // T12959 review: a lookup failed, so which PR carries the change is
    // unknown — not "CI concluded without proving it". Never tell the agent to
    // fix a CI that may be green.
    return {
      kind: 'skipped',
      testsPassedReason,
      qaPassedReason,
      ciUnavailable: `the change has merged, but which merged PR carries it cannot be determined (${lookupFailed}); retry, or record tool:test`,
    };
  }
  if (prRef === null) {
    // The change landed, yet no merged PR that carries the implementation
    // passed the `pr:` check — its required checks did not hold, the PR is
    // refused outright, or the commits reached the default branch some other
    // way (a PR that cites the task but never ran them proves nothing).
    const why = [
      ...(unproven ? [unproven] : []),
      ...(changeSet?.warnings ?? []),
      ...(changeSet?.blockers.map((b) => b.message) ?? []),
    ].join(' ');
    return afterRedCi(
      ciRefusal(
        `the change has merged but no merged PR's required CI proves it${why ? ` (${why})` : ''}`,
      ),
    );
  }

  const rows = await (deps.acRows ?? defaultAcRows)(storeRoot, task.id);
  const note = `note:recorded by cleo complete from the required CI of merged PR #${prRef} (T12960)`;
  const gateEvidence: Partial<Record<VerificationGate, string>> = {};
  for (const gate of needs) {
    const links = criterionLinks(task, gate, rows);
    if (rows.length > 0 && links.length === 0) {
      return {
        kind: 'skipped',
        testsPassedReason,
        qaPassedReason,
        ciUnavailable: `merged CI could record ${gate}, but no criterion link is on record to carry over: cleo verify ${task.id} --gate ${gate} --evidence "ci:${prRef};satisfies:${task.id}#AC<n>"`,
      };
    }
    gateEvidence[gate] = [`ci:${prRef}`, note, ...links].join(';');
  }

  const written = await (deps.recordGates ?? defaultRecordGates)(storeRoot, {
    taskId: task.id,
    gateEvidence,
    agent: 'cleo-complete',
    // T13515: `cleo complete` never executes a typed gate command. A gate
    // write runs uncached typed gates unless `noRun` is set; here only cached
    // passes may be used, and a missing one leaves merged CI unable to stand in.
    noRun: true,
  });
  if (written.success) return { kind: 'recorded', pr: prRef, gates: needs };
  const code = written.error?.code ?? 'E_INTERNAL';
  const message = written.error?.message ?? 'unknown error';
  if (code === 'E_EVIDENCE_TESTS_FAILED') {
    const refusal = ciRefusal(`ci:${prRef} does not hold: ${message}`);
    // T14831: structured statuses from the pr/ci validators, carried in the
    // gate error's details. Missing only when every part is 'missing'.
    const statuses = (written.error?.details as { checksStatus?: unknown } | undefined)
      ?.checksStatus;
    const requiredChecksMissing =
      Array.isArray(statuses) && statuses.length > 0 && statuses.every((st) => st === 'missing');
    return afterRedCi(
      refusal.kind === 'ci-red' && requiredChecksMissing
        ? { ...refusal, requiredChecksMissing: true }
        : refusal,
    );
  }
  // T13516: complete's write is cache-only (T13515), so a typed-gate cache
  // refusal means the gates were never run here, not that the user passed
  // --no-run: name the command that runs them.
  const typedCache = code === 'E_GATE_CACHE_DISABLED' || code === 'E_GATE_NOT_CACHED';
  return {
    kind: 'skipped',
    testsPassedReason,
    qaPassedReason,
    ciUnavailable: typedCache
      ? `ci:${prRef} could not be recorded because cleo complete never executes typed gates and a typed gate has no usable cached pass (${code}); run cleo verify ${task.id} --run, then cleo complete ${task.id}`
      : `ci:${prRef} (${code}): ${message}`,
  };
}
