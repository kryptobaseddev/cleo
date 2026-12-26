/**
 * Validate Engine Operations — business logic layer.
 *
 * Contains all gate-verification and protocol-validation domain logic migrated
 * from `packages/cleo/src/dispatch/engines/validate-engine.ts` (ENG-MIG-7 / T1574).
 *
 * Each exported function returns `EngineResult` and is importable from
 * `@cleocode/core/internal` so the CLI dispatch layer can call them without
 * any intermediate engine file.
 *
 * @task T1574 — ENG-MIG-7
 * @epic T1566
 */

import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  AcceptanceGate,
  AcRow,
  EvidenceAtom,
  EvidenceValidationContext,
  KnowledgeCoverage,
  TaskVerification,
  VerificationGate,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { OperationExecutionContext } from '@cleocode/contracts/jobs';
import { compactKnowledgeCoverage } from '../doctor/knowledge-summary.js';
import { type EngineResult, engineError, engineSuccess } from '../engine-result.js';
import { CleoError } from '../errors.js';
import { assessKnowledgeCoverage } from '../nexus/knowledge.js';
import {
  captureProjectScope,
  readProjectInfoAtDirectorySync,
  worktreeScope,
} from '../project-scope.js';
import { checkAndIncrementOverrideCap } from '../security/override-cap.js';
import { enforceSharedEvidence } from '../security/shared-evidence-tracker.js';
import { warnIfNoActiveSession } from '../sessions/session-enforcement.js';
import {
  createOperationExecutionContext,
  OperationExecutionError,
} from '../store/background-ops.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import {
  boundHeadGapReason,
  checkCallsiteCoverageAtom,
  checkEngineMigrationLocDrop,
  checkGateEvidenceMinimumDetailed,
  checkTaskEvidenceContext,
  composeGateEvidence,
  DECISION_ONLY_RELAXED_GATES,
  decisionOnlyRouteNote,
  droppedProfileNote,
  isDecisionOnlyImplementation,
  isHardAtom,
  type ParsedAtom,
  parseEvidence,
  taskEvidenceKind,
  validateAtom,
} from '../tasks/evidence.js';
import { type EvidenceTree, resolveEvidenceTree } from '../tasks/evidence-tree.js';
import {
  appendForceBypassLine,
  appendGateAuditLine,
  appendSignedGateAuditLine,
  evidenceWriter,
} from '../tasks/gate-audit.js';
import { describeGateNotes } from '../tasks/gate-notes.js';
import { readAllowCachedGates } from '../tasks/gate-result-cache.js';
import {
  ciProofFor,
  createTaskGateReceipt,
  GATE_ADMISSION_REFUSED_PREFIX,
  GATE_CACHE_INVALID_PREFIX,
  GATE_NOT_CACHED_PREFIX,
  revalidateTaskGateResults,
  runTaskGates,
  TypedRevalidationError,
  typedGateAdmissionMs,
} from '../tasks/gate-runner.js';
import {
  evidenceProfileOf,
  ignoredProfileReason,
  loadVerificationGatePolicy,
  requiredGatesFor,
} from '../tasks/verification-policy.js';
import {
  hasCallsiteCoverageLabel,
  hasEngineMigrationLabel,
} from '../verification/evidence-atoms.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const VALID_GATES: VerificationGate[] = [
  'implemented',
  'testsPassed',
  'qaPassed',
  'cleanupDone',
  'securityPassed',
  'documented',
  /**
   * IVTR Breaking-Change Gate — opt-in via CLEO_NEXUS_IMPACT_GATE=1.
   * Blocks completion when task touches CRITICAL-risk symbols.
   *
   * @task T1073
   */
  'nexusImpact',
];

const DEFAULT_REQUIRED_GATES: VerificationGate[] = [
  'implemented',
  'testsPassed',
  'qaPassed',
  'securityPassed',
  'documented',
];

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

function initVerification(): TaskVerification {
  return {
    passed: false,
    round: 0,
    gates: {},
    evidence: {},
    lastAgent: null,
    lastUpdated: null,
    failureLog: [],
  };
}

function computePassed(
  verification: TaskVerification,
  requiredGates: VerificationGate[] = DEFAULT_REQUIRED_GATES,
): boolean {
  for (const gate of requiredGates) {
    if (verification.gates[gate] !== true) return false;
  }
  return true;
}

function getMissingGates(
  verification: TaskVerification,
  requiredGates: VerificationGate[] = DEFAULT_REQUIRED_GATES,
): VerificationGate[] {
  return requiredGates.filter((g) => verification.gates[g] !== true);
}

/**
 * The task's criteria a write names with `satisfies:<taskId>#…` (T14094), by
 * `AC<n>` alias or UUID, each with its alias. A name that matches no row is
 * left out here; the satisfies validator refuses it on its own. Their write
 * times are returned as UTC ISO-8601 (`parseStoreTimestamp`: the store's
 * zoneless `datetime('now')` text is UTC, never local time), or null when
 * unreadable.
 */
async function creditedCriteriaOf(
  atoms: readonly ParsedAtom[],
  taskId: string,
  rows: readonly AcRow[],
): Promise<Array<Pick<AcRow, 'id' | 'text' | 'createdAt' | 'updatedAt'> & { alias: string }>> {
  const named = atoms.flatMap((atom) =>
    atom.kind === 'satisfies' && atom.targetTaskId === taskId ? [atom] : [],
  );
  if (named.length === 0) return [];
  // Loaded only when criteria are credited, off the CLI startup graph (gate 39).
  const { parseStoreTimestamp } = await import('../store/row-identity.js');
  const utc = (text: string | null): string | null => {
    const ms = parseStoreTimestamp(text);
    return ms === null ? null : new Date(ms).toISOString();
  };
  return rows
    .filter((row) =>
      named.some(
        (atom) =>
          atom.targetAcId === row.id || atom.targetAcAlias?.toUpperCase() === `AC${row.ordinal}`,
      ),
    )
    .map((row) => ({
      id: row.id,
      text: row.text,
      createdAt: utc(row.createdAt) ?? '',
      updatedAt: utc(row.updatedAt),
      alias: `AC${row.ordinal}`,
    }));
}

/** The `test-run:` paths of one evidence write, judged together for coverage (T14031). */
function testRunPathsOf(atoms: readonly ParsedAtom[]): string[] {
  return atoms.flatMap((atom) => (atom.kind === 'test-run' ? [atom.path] : []));
}

/**
 * The `test-run:`/`qa-run:` reports of a write whose bytes changed after they
 * were validated and hashed (T14056). `--run-typed` executes the typed gates
 * after the evidence is validated, and a gate command can rewrite the very
 * report the write cites: its recorded hash would then name bytes that no
 * longer exist.
 *
 * @param atoms - The write's validated atoms.
 * @returns The rewritten (or removed) reports' paths, as the write named them.
 * @task T14056
 */
async function rewrittenReports(atoms: readonly EvidenceAtom[]): Promise<string[]> {
  const rewritten: string[] = [];
  for (const atom of atoms) {
    if (atom.kind !== 'test-run' && atom.kind !== 'qa-run') continue;
    let sha256: string | null;
    try {
      sha256 = createHash('sha256')
        .update(await readFile(atom.resolvedPath ?? atom.path))
        .digest('hex');
    } catch {
      sha256 = null; // removed: no longer the validated bytes either
    }
    if (sha256 !== atom.sha256) rewritten.push(atom.path);
  }
  return rewritten;
}

type SatisfiesEvidenceAtom = Extract<EvidenceAtom, { kind: 'satisfies' }>;

function buildSatisfiesEvidenceAtomId(sourceTaskId: string, atom: SatisfiesEvidenceAtom): string {
  const acRef = atom.targetAcAlias ?? atom.targetAcId ?? atom.resolvedAcUuid ?? 'unknown-ac';
  const pin = atom.versionPin ? `@${atom.versionPin}` : '';
  return `satisfies:${sourceTaskId}->${atom.targetTaskId}#${acRef}${pin}`;
}

function buildSatisfiesAcBindingRows(
  sourceTaskId: string,
  atoms: EvidenceAtom[],
): Array<{
  id: string;
  evidenceAtomId: string;
  acId: string;
  bindingType: 'satisfies';
}> {
  return atoms.flatMap((atom) => {
    if (atom.kind !== 'satisfies' || !atom.resolvedAcUuid) return [];
    return [
      {
        id: randomUUID(),
        evidenceAtomId: buildSatisfiesEvidenceAtomId(sourceTaskId, atom),
        acId: atom.resolvedAcUuid,
        bindingType: 'satisfies' as const,
      },
    ];
  });
}

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

/** Parameters shared across all protocol validation operations. */
export interface ProtocolValidationParams {
  mode: 'task' | 'manifest';
  taskId?: string;
  manifestFile?: string;
  strict?: boolean;
  // consensus
  votingMatrixFile?: string;
  // decomposition
  epicId?: string;
  siblingCount?: number;
  descriptionClarity?: boolean;
  maxSiblings?: number;
  maxDepth?: number;
  // specification
  specFile?: string;
  // implementation / contribution
  hasTaskTags?: boolean;
  hasContributionTags?: boolean;
  // research
  hasCodeChanges?: boolean;
  // release
  version?: string;
  hasChangelog?: boolean;
  // artifact-publish
  artifactType?: string;
  buildPassed?: boolean;
  // provenance
  hasAttestation?: boolean;
  hasSbom?: boolean;
  // architecture-decision
  adrContent?: string;
  status?: 'proposed' | 'accepted' | 'superseded' | 'deprecated';
  hitlReviewed?: boolean;
  downstreamFlagged?: boolean;
  persistedInDb?: boolean;
  // validation stage
  specMatchConfirmed?: boolean;
  testSuitePassed?: boolean;
  protocolComplianceChecked?: boolean;
  // testing stage
  framework?: string;
  testsRun?: number;
  testsPassed?: number;
  testsFailed?: number;
  coveragePercent?: number;
  coverageThreshold?: number;
  ivtLoopConverged?: boolean;
  ivtLoopIterations?: number;
}

export interface GateVerifyParams {
  taskId: string;
  gate?: string;
  value?: boolean;
  agent?: string;
  all?: boolean;
  reset?: boolean;
  /**
   * Raw evidence string from CLI `--evidence` flag (T832 / ADR-051).
   * Required for all write operations except `reset` and `value=false`.
   */
  evidence?: string;
  /** Session ID for audit trail (T832 / ADR-051 §6.1). */
  sessionId?: string;
  /**
   * Acknowledge that the same evidence atom is being applied to >3 distinct
   * tasks in this session (T1502 / P0-6).  Without this flag, such reuse
   * triggers a warning (or a hard reject in strict mode).
   */
  sharedEvidence?: boolean;
  /**
   * Set only by the merge sweep (T14259): see
   * {@link EvidenceValidationContext.reviewedLinkage}. Not a CLI flag.
   */
  reviewedLinkage?: boolean;
  /**
   * `--no-run` (T12621). Since T13521 (owner decision) every write is
   * cache-only unless {@link GateVerifyParams.runTyped} is set, so this flag
   * only states that default explicitly; it refuses alongside `runTyped`.
   */
  noRun?: boolean;
  /**
   * `--run-typed` (T13521): execute the task's uncached typed gates during
   * this write, the pre-T13521 behaviour. Without it a write executes no typed
   * gate command: it reads cached passes (from `cleo verify --run`), refuses
   * a gate the write links that has none, and records the others as not run.
   */
  runTyped?: boolean;
  /**
   * Per-gate evidence for ONE write (T12625 · `cleo done`): each gate's own
   * atom string goes through the same parse → `validateAtom` → gate minimum →
   * `checkTaskEvidenceContext` path as `--gate … --evidence …`, and every gate
   * is persisted in the same transaction. Exclusive with `gate`/`all`/
   * `evidence`, and refuses `CLEO_OWNER_OVERRIDE` (the override stays a
   * single-gate, audited `cleo verify` path).
   */
  gateEvidence?: Partial<Record<VerificationGate, string | readonly string[]>>;
  /**
   * Validate `gateEvidence` exactly as the write would, then stop before
   * typed gates and persistence (T12672): `cleo done --plan` and `cleo done`
   * share one readiness check. `tool:` atoms are not executed (their result is
   * not plan-visible) and shared-evidence tracking, which records reuse, is
   * skipped.
   */
  preview?: boolean;
  /**
   * When true, refuse unattested gate writes (missing signing broker AND no
   * verified T15381 owner approval/override). Missing agent env NEVER counts
   * as owner authority (T15383).
   */
  requireAttestation?: boolean;
}

export interface GateVerifyResult {
  /** Coverage assessed when evidence is recorded, independent of gate success. */
  knowledgeCoverage?: KnowledgeCoverage;
  /**
   * Cryptographic attestation class recorded for this write (T15383):
   * - `'broker-attested'`: signed by an authenticated per-session signing broker.
   * - `'owner-approved'`: authorized via T15381 owner approval or owner-marked TTY override.
   * - `'unattested'`: no signing broker and no T15381 owner proof (missing env NEVER implies owner).
   */
  attestation?: 'broker-attested' | 'owner-approved' | 'unattested';
  taskId: string;
  title?: string;
  status?: string;
  type?: string;
  verification: TaskVerification;
  verificationStatus: 'passed' | 'pending';
  passed: boolean;
  round: number;
  /** Approved closure waivers on the task (T14812); absent when it has none. */
  closedByWaiver?: NonNullable<TaskVerification['closedByWaiver']>;
  requiredGates: VerificationGate[];
  missingGates: VerificationGate[];
  action?: 'view' | 'set_gate' | 'set_all' | 'reset' | 'preview';
  gateSet?: string;
  gatesSet?: VerificationGate[];
  /** Evidence atoms validated and persisted for this write (T832). */
  evidenceStored?: EvidenceAtom[];
  /** True when CLEO_OWNER_OVERRIDE bypassed evidence validation (T832). */
  override?: boolean;
  /**
   * The checkout this write's evidence was bound in and the tier that chose
   * it ({@link resolveEvidenceTree}, T14058). Present when evidence was stored.
   */
  evidenceRoot?: EvidenceTree;
  /**
   * Actionable next-step hint emitted when all required gates become green
   * after a write (policy-b: verify never auto-completes, explicit complete
   * is always required).  Absent on view mode and when gates are still missing.
   * Fixes GH #94 / T919.
   */
  hint?: string;
  /**
   * Notes on passed gates, e.g. `{ testsPassed: 'passed (flaky: <files>)' }`
   * when the gate's tool run passed only on its one full rerun (T12961).
   * Absent when there is nothing to note.
   */
  gateNotes?: Partial<Record<VerificationGate, string>>;
}

// ---------------------------------------------------------------------------
// Shared catch handler for protocol validation ops.
// ---------------------------------------------------------------------------

function protocolCatch(err: unknown): EngineResult {
  const message = err instanceof Error ? err.message : String(err);
  const code = message.includes('not found')
    ? 'E_NOT_FOUND'
    : message.includes('violations')
      ? 'E_PROTOCOL_VIOLATION'
      : 'E_VALIDATION_ERROR';
  return engineError(code, message);
}

// ---------------------------------------------------------------------------
// Gate verification
// ---------------------------------------------------------------------------

/** `{ gateNotes }` when any passed gate has a note (T12961), else `{}`. */
function gateNotesField(verification: TaskVerification): {
  gateNotes?: Partial<Record<VerificationGate, string>>;
} {
  const notes = describeGateNotes(verification);
  return Object.keys(notes).length > 0 ? { gateNotes: notes } : {};
}

/**
 * check.gate.verify — View or modify verification gates for a task.
 *
 * As of v2026.4.78 (T832 / ADR-051), every gate write MUST be accompanied
 * by structured evidence validated against git, the filesystem, and the
 * toolchain.  `reset` mode requires no evidence. `value=false` (gate fail)
 * requires no evidence since failures do not need proof.
 *
 * @param projectRoot - Owning project root for task, input files and result storage.
 * @param params - Explicit gate verification request; typed gates run only for a positive write.
 * @returns Verification state or a diagnostic refusal, without completing the task.
 * @remarks Positive typed writes execute under the captured lifetime (two seconds for
 * an unscoped caller), then compare task, criteria and input snapshots in the owning
 * transaction. Bound results, AC links and the mandatory typed receipt commit together.
 * Filesystem snapshots cannot provide a transaction spanning native files and SQLite.
 * @example
 * ```ts
 * const result = await validateGateVerify(projectRoot, {
 *   taskId: 'T123', gate: 'cleanupDone', evidence: 'note:cleanup reviewed',
 * });
 * ```
 *
 * @task T5327
 * @task T832
 * @task T12106
 * @adr ADR-051
 */
export async function validateGateVerify(
  projectRoot: string,
  params: GateVerifyParams,
): Promise<EngineResult<GateVerifyResult>> {
  projectRoot = resolve(projectRoot);
  const inheritedExecution = worktreeScope.getStore()?.execution;
  let ownedVerificationExecution: OperationExecutionContext | undefined;
  let typedPhase = 'task and evidence validation';
  try {
    const { taskId, gate, value = true, agent, all, reset } = params;
    const agentId = agent ?? 'unknown';
    const sessionId = params.sessionId ?? null;

    // Validate task ID format
    const idPattern = /^T\d{3,}$/;
    if (!idPattern.test(taskId)) {
      return engineError('E_INVALID_INPUT', `Invalid task ID format: ${taskId}`, {
        fix: 'cleo find "<title words>" --include-archive',
      });
    }

    const accessor = await getTaskAccessor(projectRoot);
    const task = await accessor.loadSingleTask(taskId);
    if (!task) {
      return engineError('E_NOT_FOUND', `Task ${taskId} not found`, {
        fix: 'cleo find "<title words>" --include-archive',
      });
    }

    // Completed tasks are immutable w.r.t. verification (ADR-051 §11.1).
    // View + reset remain available; evidence writes are rejected.
    if (task.status === 'done' && (gate || all) && value !== false) {
      return engineError(
        'E_ALREADY_DONE',
        `Task ${taskId} is already done — verification evidence cannot be added to completed tasks (ADR-051 §11.1)`,
        { fix: `cleo show ${taskId} --full` },
      );
    }

    const originalVerification = JSON.stringify(task.verification ?? null);
    const originalAcceptance = structuredClone(task.acceptance ?? []);
    const originalFiles = structuredClone(task.files ?? []);
    const originalUpdatedAt = task.updatedAt;
    const typedWrite =
      !reset &&
      value !== false &&
      Boolean(gate || all || params.gateEvidence) &&
      originalAcceptance.some((item) => typeof item !== 'string');
    // T13521 (owner decision): an evidence write executes typed gates only
    // with `--run-typed`; otherwise it reads the T12621 result cache.
    if (params.noRun && params.runTyped)
      // @sync-invariant none:input-shape contradictory flags are refused before any read; nothing is written
      return engineError(
        // @sync-invariant none:input-shape contradictory flags are refused before any read; nothing is written
        'E_INVALID_INPUT',
        '--no-run and --run-typed contradict each other: --run-typed executes typed gates on this write, --no-run forbids it',
        { fix: `cleo verify ${taskId} --gate <gate> --evidence '<atoms>' --run-typed` },
      );
    const executeTyped = params.runTyped === true;
    // T12621: `evidence.allowCachedGates: false` disables reuse, so a
    // cache-only write has nothing it may record from.
    const allowCachedGates = readAllowCachedGates(projectRoot);
    if (typedWrite && !executeTyped && !allowCachedGates)
      return engineError(
        'E_GATE_CACHE_DISABLED',
        `this project sets evidence.allowCachedGates to false, so typed gates cannot be read from the cache; re-run the same command with --run-typed to execute them on this write`,
        { fix: `cleo verify ${taskId} --gate <gate> --evidence '<atoms>' --run-typed` },
      );
    const initialAcRows = typedWrite ? await accessor.getAcRows(taskId) : [];
    let typedExecution: OperationExecutionContext | undefined;
    // T12516: an owned typed lifetime is admitted only when the typed gates are
    // about to run, and it is sized from their ADR-061 tool deadlines plus the
    // shared bookkeeping budget. It used to be a fixed two seconds from admission,
    // created here, so the lifetime was spent by evidence tools (`tool:test`) and
    // by the gates themselves: any suite over two seconds ended in
    // E_OPERATION_DEADLINE. A caller-owned (inherited) lifetime is kept as is.
    let admitOwnedTypedExecution: (() => OperationExecutionContext) | undefined;
    if (typedWrite) {
      typedExecution = inheritedExecution;
      if (!typedExecution) {
        const identity = readProjectInfoAtDirectorySync(projectRoot, join(projectRoot, '.cleo'));
        const projectId = identity.projectId;
        if (!projectId) throw new Error('Typed verification requires a stable project identity');
        const typedGates = originalAcceptance.filter(
          (item): item is AcceptanceGate => typeof item !== 'string',
        );
        admitOwnedTypedExecution = () => {
          ownedVerificationExecution = createOperationExecutionContext(
            {
              projectId,
              projectRoot,
              actor: agentId,
              operation: 'check.gate.verify',
              idempotencyKey: `${taskId}:${randomUUID()}`,
            },
            { budgetMs: typedGateAdmissionMs(typedGates) },
          );
          return ownedVerificationExecution;
        };
      } else {
        typedExecution.assertActive();
      }
    }

    const validateEvidenceAtom: typeof validateAtom = (...args) =>
      typedExecution
        ? worktreeScope.run(
            captureProjectScope(projectRoot, {
              ...captureProjectScope(projectRoot, worktreeScope.getStore()),
              execution: typedExecution,
            }),
            () => validateAtom(...args),
          )
        : validateAtom(...args);

    // T14001: the gates the task's kind requires, as cleo complete and
    // cleo done --plan read them (a research task: its doc or decision).
    const gatePolicy = await loadVerificationGatePolicy(projectRoot);
    let configGates = requiredGatesFor(gatePolicy, await taskEvidenceKind(task, projectRoot));

    // T12625: a multi-gate write names its gates by the keys of gateEvidence.
    const multiTargets = params.gateEvidence
      ? VALID_GATES.filter((g) => params.gateEvidence?.[g] !== undefined)
      : null;
    if (multiTargets) {
      const unknown = Object.keys(params.gateEvidence ?? {}).filter(
        (g) => !VALID_GATES.includes(g as VerificationGate),
      );
      if (
        unknown.length > 0 ||
        multiTargets.length === 0 ||
        gate ||
        all ||
        reset ||
        params.evidence
      )
        return engineError(
          'E_INVALID_INPUT',
          unknown.length > 0
            ? `Invalid gate(s) in gateEvidence: ${unknown.join(', ')}. Valid: ${VALID_GATES.join(', ')}`
            : 'gateEvidence needs at least one gate and excludes gate, all, reset and evidence',
          { fix: `cleo done ${taskId} --plan` },
        );
    }

    // View mode (no modifications)
    if (!gate && !all && !reset && !multiTargets) {
      const verification = task.verification ?? initVerification();
      const missing = getMissingGates(verification, configGates);
      return engineSuccess({
        taskId,
        title: task.title,
        status: task.status,
        type: task.type ?? 'task',
        verification,
        verificationStatus: verification.passed ? 'passed' : 'pending',
        passed: verification.passed,
        round: verification.round,
        requiredGates: configGates,
        missingGates: missing,
        action: 'view',
        ...(verification.closedByWaiver?.length
          ? { closedByWaiver: verification.closedByWaiver }
          : {}),
        ...gateNotesField(verification),
      });
    }

    // T9231 / ADR-070: FISE-2 — Lead authorship bypass prevention.
    // Reject implemented gate write from a Lead session without upstream delegation.
    if (
      (gate === 'implemented' || multiTargets?.includes('implemented')) &&
      value !== false &&
      !reset
    ) {
      const { validateSpawnRequest } = await import('../lifecycle/lead-authorship.js');
      const spawnCheck = await validateSpawnRequest(taskId, 'implemented', sessionId);
      if (!spawnCheck.allowed) {
        return engineError(
          spawnCheck.code ?? 'E_LEAD_AUTHORSHIP_BYPASS',
          spawnCheck.message ?? 'Lead authorship bypass detected',
          { fix: `cleo orchestrate spawn ${taskId}` },
        );
      }
    }

    // Check if evidence-based requirement applies.  gate failures
    // (value=false) and resets do NOT require evidence.
    const isWriteRequiringEvidence =
      (all || multiTargets !== null || (gate && value !== false)) && !reset;
    const { isOwnerOverrideRequested, resolveOwnerOverride } = await import(
      '../security/owner-override-authority.js'
    );
    if (multiTargets && isOwnerOverrideRequested())
      return engineError(
        'E_OVERRIDE_NOT_ACCEPTED',
        'CLEO_OWNER_OVERRIDE is not accepted by a derived multi-gate write (cleo done / verify --auto). ' +
          'Unset it, or record the gate with `cleo verify <id> --gate <gate> --evidence …`, which keeps the audited override path.',
        { fix: `cleo verify ${taskId} --gate <gate> --evidence '<atoms>'` },
      );
    // T13790 (owner decision 2026-10-16): only the owner — an owner-marked
    // session on the owner's own terminal — may override; an agent without a
    // CLEO_AGENT_ROLE is fenced like a worker. Refusals are audited.
    const authority = isWriteRequiringEvidence
      ? await resolveOwnerOverride(projectRoot, {
          surface: 'cleo verify',
          taskId,
          sessionId,
          // T14928: an owner approval is redeemed per task and single gate only.
          ...(gate && !all && !multiTargets ? { gate } : {}),
        })
      : { requested: false as const };
    if (authority.requested && !authority.allowed) {
      // @sync-invariant none:local-only a non-owner override is refused before any write; only the local audit log is appended
      return engineError(authority.code, authority.message, { fix: `cleo done ${taskId} --plan` });
    }
    const override = authority.requested
      ? { override: true, reason: authority.reason, approvalId: authority.approvalId }
      : { override: false, reason: 'unspecified', approvalId: undefined };

    // T1501 / P0-5 — per-session CLEO_OWNER_OVERRIDE cap.
    // Enforce before the write proceeds so the error surfaces early.
    let sessionOverrideOrdinal: number | undefined;
    // T1504 — track worktree-context exemption so it can be logged in the bypass record.
    let isWorktreeCtx = false;
    // T14928: a redeemed owner approval is bounded by its signed task and gate
    // list, not by the per-session override cap.
    if (override.override && !override.approvalId && isWriteRequiringEvidence) {
      const command = (process.argv.slice(1).join(' ') || 'cleo').slice(0, 512);

      // T9505 — Resolve the cap sessionId: prefer the explicit sessionId from params,
      // then fall back to the currently active session in the DB, then to 'global'.
      // Using 'global' as a final fallback avoids hard-breaking callers that do not
      // pass a sessionId (e.g. view-mode calls, scripted integrations), but it means
      // orphan invocations without any active session still share a single 'global'
      // bucket.  That bucket is explicitly NOT reset on session end (there is no
      // session to attach cleanup to), so it will accumulate across restarts.
      // To prevent runaway orphan counts, set CLEO_OVERRIDE_STRICT_SESSION=1 in
      // environments where every verify call is expected to carry a sessionId.
      let capSessionId: string;
      if (sessionId) {
        capSessionId = sessionId;
      } else {
        // Attempt to resolve the active session from the DB as a better key.
        try {
          // T12500: the caller's BOUND session only — never charge an
          // override to whichever agent's session is newest.
          const { resolveBoundSessionId } = await import('../store/session-store.js');
          capSessionId = (await resolveBoundSessionId(projectRoot)) ?? 'global';
        } catch {
          capSessionId = 'global';
        }
      }

      // T13787: the cap is the owner's sealed evidence.overrideCapPerSession, else 10.
      const { resolveOverrideCap } = await import('../security/override-cap-setting.js');
      const capSetting = await resolveOverrideCap(projectRoot);
      if (capSetting.warning) {
        const { pushWarning } = await import('../output.js');
        // @sync-invariant none:local-only a warning about the device-local cap seal; the write proceeds at the default cap
        pushWarning({ code: 'W_OVERRIDE_CAP_SEAL_INVALID', message: capSetting.warning });
      }
      const capResult = checkAndIncrementOverrideCap(
        projectRoot,
        capSessionId,
        capSetting.cap,
        command,
      );
      if (!capResult.allowed) {
        return engineError(
          capResult.errorCode ?? 'E_OVERRIDE_CAP_EXCEEDED',
          capResult.errorMessage ?? 'Per-session override cap exceeded.',
          { fix: `cleo done ${taskId} --plan` },
        );
      }
      sessionOverrideOrdinal = capResult.sessionOverrideOrdinal;
      isWorktreeCtx = capResult.workTreeContext === true;
    }

    // T1502 / P0-6 — shared-evidence detection.
    let sharedEvidenceAcknowledged = false;
    let sharedAtomWarned = false;
    const evidenceStrings = multiTargets
      ? multiTargets.flatMap((g) => evidenceAttempts(params.gateEvidence?.[g]))
      : params.evidence
        ? [params.evidence]
        : [];
    for (const evidenceString of evidenceStrings) {
      if (!isWriteRequiringEvidence || override.override || !sessionId || params.preview) break;
      const seResult = enforceSharedEvidence(
        projectRoot,
        sessionId,
        taskId,
        evidenceString,
        params.sharedEvidence === true,
      );
      if (!seResult.allowed) {
        return engineError(
          seResult.errorCode ?? 'E_SHARED_EVIDENCE_FLAG_REQUIRED',
          seResult.errorMessage ?? 'Shared evidence flag required.',
          { fix: `cleo verify ${taskId} --gate <gate> --evidence '<atoms>' --shared-evidence` },
        );
      }
      sharedEvidenceAcknowledged ||= seResult.acknowledged === true;
      sharedAtomWarned ||= seResult.warned === true;
    }

    // Modification mode
    let verification = task.verification ?? initVerification();
    if (!verification.evidence) {
      verification.evidence = {};
    }
    const now = new Date().toISOString();
    let action: GateVerifyResult['action'] = 'view';
    const evidenceStored: EvidenceAtom[] = [];
    const perGateAtoms = new Map<VerificationGate, EvidenceAtom[][]>();

    if (reset) {
      verification = initVerification();
      action = 'reset';
    } else if (isWriteRequiringEvidence) {
      // Determine target gates.
      const targets: VerificationGate[] =
        multiTargets ?? (all ? configGates : [gate as VerificationGate]);
      const acRows = await accessor.getAcRows(taskId);
      const evidenceContext: EvidenceValidationContext = {
        task,
        gates: targets,
        criteria: acRows,
        ...(params.reviewedLinkage === true ? { reviewedLinkage: true } : {}),
      };

      if (!all && !multiTargets && !VALID_GATES.includes(gate as VerificationGate)) {
        return engineError(
          'E_INVALID_INPUT',
          `Invalid gate: ${gate}. Valid: ${VALID_GATES.join(', ')}`,
          { fix: `cleo verify ${taskId}` },
        );
      }

      // One evidence string, validated for `gates` through the ADR-051 path:
      // parse → validateAtom → per-gate minimum → label gates. Shared by the
      // single-gate write and the T12625 multi-gate write, so there is one
      // validation path, not two.
      const validateEvidenceFor = async (
        evidence: string,
        gates: VerificationGate[],
      ): Promise<EvidenceAtom[] | EngineResult<GateVerifyResult>> => {
        const atoms: EvidenceAtom[] = [];
        let parsed: ReturnType<typeof parseEvidence>;
        try {
          parsed = parseEvidence(evidence);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return engineError('E_EVIDENCE_INVALID', message, { fix: `cleo done ${taskId} --plan` });
        }

        // T12107 (gh#1195): a sibling `commit:` atom anchors `files:` paths —
        // thread its sha so files are resolved against that commit's tree first.
        const siblingCommitSha = parsed.atoms.find(
          (a): a is Extract<ParsedAtom, { kind: 'commit' }> => a.kind === 'commit',
        )?.sha;
        // T14031: test-run reports of one write cover the change together.
        const testRunPaths = testRunPathsOf(parsed.atoms);
        // T14094: the criteria this write credits, which may link another task's PR.
        const creditedCriteria = await creditedCriteriaOf(parsed.atoms, taskId, acRows);
        for (const atom of parsed.atoms.toSorted(
          (a, b) => Number(b.kind === 'pr') - Number(a.kind === 'pr'),
        )) {
          // T12672: a preview validates everything plan-visible; a tool's
          // result is not, so the atom stands in for the run it will make.
          if (params.preview && atom.kind === 'tool') {
            atoms.push({ kind: 'tool', tool: atom.tool, exitCode: 0 });
            continue;
          }
          // T9178: pass taskId for branch-scope commit validation
          const check = await validateEvidenceAtom(atom, projectRoot, taskId, siblingCommitSha, {
            ...evidenceContext,
            // T12848: every PR validated so far anchors its own changed files.
            artifactPrs: atoms.filter((a) => a.kind === 'pr'),
            testRunPaths,
            ...(creditedCriteria.length > 0 ? { creditedCriteria } : {}),
            ...(params.preview ? { readOnly: true } : {}),
          });
          if (!check.ok) {
            return engineError(check.codeName, check.reason, {
              fix: `cleo done ${taskId} --plan`,
              // T14831: carry the structured required-check statuses to cleo complete.
              ...('checksStatus' in check && check.checksStatus
                ? { details: { checksStatus: check.checksStatus } }
                : {}),
            });
          }
          atoms.push(check.atom);
        }

        // Check each target gate satisfies its minimum.
        // T9949: surface the rich example-bearing remediation hint via
        // `engineError({fix:})` so `note:`-only callers see exactly which
        // alternative atom kind the gate requires (commit/files/decision/pr).
        // gh#1215: a task whose `implemented` gate was satisfied by a DECISION
        // with no commit/pr changed no code, so `testsPassed` / `qaPassed` have
        // nothing to measure. Demanding them made correctly-evidenced audit and
        // review tasks uncompletable: tool:test is meaningless when nothing
        // changed, and the owner override is session-capped and rejected on
        // critical gates. T12220: the gates are RELAXED, not satisfied: their
        // evidence minimum is skipped, so a decision: atom stands in, and each
        // gate is still verified explicitly.
        const decisionOnly = isDecisionOnlyImplementation(verification.evidence?.implemented);
        for (const targetGate of gates) {
          if (decisionOnly && DECISION_ONLY_RELAXED_GATES.includes(targetGate)) continue;
          // T14187: a profiled task with no code change also takes its
          // profile's combinations (a stored document with a note).
          const profile = evidenceProfileOf(task);
          const missing = checkGateEvidenceMinimumDetailed(targetGate, atoms, profile);
          if (missing) {
            // T12220: name the decision-only route, or what disqualifies it.
            const route = decisionOnlyRouteNote(targetGate, verification.evidence?.implemented);
            // T14193: a gate profile the task's record overrides is named, with the rule.
            const ignored = targetGate === 'implemented' ? ignoredProfileReason(task) : null;
            // T14557: so is a profile these atoms' non-document path set aside.
            const dropped = droppedProfileNote(task.id, targetGate, profile, atoms);
            const why = [missing.message, route, ignored, dropped].filter((part) => part !== null);
            return engineError('E_EVIDENCE_INSUFFICIENT', why.join('. '), { fix: missing.hint });
          }
        }

        // T1604 — engine-migration label gate.
        // If the task carries the `engine-migration` label and the `implemented`
        // gate is among the targets, require a `loc-drop` evidence atom proving
        // the migrated engine shed ≥ the configured minimum percentage of LOC.
        const isImplementedTarget = gates.includes('implemented');
        if (isImplementedTarget && hasEngineMigrationLabel(task.labels ?? [])) {
          const locDropError = checkEngineMigrationLocDrop(atoms);
          if (locDropError) {
            return engineError('E_EVIDENCE_INSUFFICIENT', locDropError, {
              fix: `cleo done ${taskId} --plan`,
            });
          }
        }

        // T1605 — callsite-coverage label gate.
        // If the task carries the `callsite-coverage` label and the `implemented`
        // gate is among the targets, require a `callsite-coverage` evidence atom
        // proving the exported symbol has ≥1 production callsite outside its
        // own source file, test files, and dist directories.  Catches the T1601
        // pattern where a function is shipped but never wired to production.
        if (isImplementedTarget && hasCallsiteCoverageLabel(task.labels ?? [])) {
          const callsiteError = checkCallsiteCoverageAtom(atoms);
          if (callsiteError) {
            return engineError('E_EVIDENCE_INSUFFICIENT', callsiteError, {
              fix: `cleo done ${taskId} --plan`,
            });
          }
        }
        return atoms;
      };

      // Parse evidence if provided.
      let validatedAtoms: EvidenceAtom[] = [];
      if (override.override) {
        // T9245: critical gates reject override-only evidence at VERIFY time.
        // Closes the loophole proven 2026-05-12 (13 mis-completed tasks across
        // the 2026-05-11 campaign passed `implemented`/`testsPassed` with
        // CLEO_OWNER_OVERRIDE=1 alone). Audit:
        // `.cleo/rcasd/campaign-validation-2026-05-12/SYNTHESIS.md`.
        //
        // gh#1105 / T12015: the critical-gate hard-atom requirement is enforced
        // at VERIFY time with the SAME predicate revalidateEvidence applies at
        // COMPLETE time ({@link isHardAtom}). Previously verify gated on
        // `!params.evidence` (any string present) while complete gated on
        // hard-atom *content*, so an override combined with a soft atom
        // (note:/url:) was accepted at verify and then reversed at complete
        // (accept-then-reject). We parse + validate any supplied evidence so a
        // real hard atom (e.g. commit:) is PRESERVED rather than silently
        // discarded, and reject soft-only / bare overrides on critical gates
        // immediately with the same T9245 wording complete uses.
        const criticalTargets = targets.filter((g) => g === 'implemented' || g === 'testsPassed');

        const overrideAtoms: EvidenceAtom[] = [];
        if (params.evidence) {
          let parsed: ReturnType<typeof parseEvidence>;
          try {
            parsed = parseEvidence(params.evidence);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return engineError('E_EVIDENCE_INVALID', message, {
              fix: `cleo done ${taskId} --plan`,
            });
          }
          // T12107 (gh#1195): a sibling `commit:` atom anchors `files:` paths —
          // thread its sha so files are resolved against that commit's tree first.
          const siblingCommitSha = parsed.atoms.find(
            (a): a is Extract<ParsedAtom, { kind: 'commit' }> => a.kind === 'commit',
          )?.sha;
          for (const atom of parsed.atoms.toSorted(
            (a, b) => Number(b.kind === 'pr') - Number(a.kind === 'pr'),
          )) {
            const check = await validateEvidenceAtom(atom, projectRoot, taskId, siblingCommitSha, {
              ...evidenceContext,
              artifactPrs: overrideAtoms.filter((a) => a.kind === 'pr'),
              testRunPaths: testRunPathsOf(parsed.atoms),
            });
            if (!check.ok) {
              return engineError(check.codeName, check.reason, {
                fix: `cleo done ${taskId} --plan`,
                // T14831: carry the structured required-check statuses to cleo complete.
                ...('checksStatus' in check && check.checksStatus
                  ? { details: { checksStatus: check.checksStatus } }
                  : {}),
              });
            }
            overrideAtoms.push(check.atom);
          }
        }

        if (criticalTargets.length > 0 && !overrideAtoms.some(isHardAtom)) {
          // gh#1278(b): the remediation MUST be derived from the refused gate's
          // own minimum, never spelled out here. The previous message
          // interpolated the gate into a fixed `commit:<sha>;files:<paths>`
          // example, so refusing `testsPassed` advertised exactly the evidence
          // that gate rejects — a surface whose advice is computed independently
          // of the rule it describes (ADR-092).
          const refused = criticalTargets[0] as VerificationGate;
          const perGate = checkGateEvidenceMinimumDetailed(refused, []);
          const remedy =
            perGate?.hint ??
            `cleo verify ${taskId} --gate ${refused} --evidence "<evidence this gate accepts>"`;
          return engineError(
            'E_CRITICAL_GATE_OVERRIDE_REJECTED',
            `T9245: gate(s) ${criticalTargets.join(', ')} reject CLEO_OWNER_OVERRIDE-only ` +
              `evidence. Override may still bypass non-critical gates ` +
              `(qaPassed, documented, securityPassed, cleanupDone).`,
            { fix: remedy },
          );
        }

        // gh#1278(a): the override path must ALSO satisfy each critical gate's
        // per-gate minimum. Without this the two branches diverge — the
        // non-override path applies the minimum below, the override path did
        // not, so `files:` satisfied `testsPassed` through the override route
        // while being correctly refused on the ordinary one.
        //
        // Scoped to `criticalTargets` deliberately: qaPassed, documented,
        // securityPassed and cleanupDone legitimately pass on override-only
        // evidence per ADR-051, and widening this to all `targets` would break
        // that (asserted in gate-verify-hint.test.ts).
        for (const criticalGate of criticalTargets) {
          const missing = checkGateEvidenceMinimumDetailed(criticalGate, overrideAtoms);
          if (missing) {
            return engineError('E_EVIDENCE_INSUFFICIENT', missing.message, {
              fix: missing.hint,
            });
          }
        }
        // Preserve any real hard atoms alongside the override marker (audit
        // trail); non-critical gates may still pass with override-only.
        validatedAtoms = [{ kind: 'override', reason: override.reason }, ...overrideAtoms];
      } else {
        if (!multiTargets) {
          if (!params.evidence) {
            return engineError(
              'E_EVIDENCE_MISSING',
              `Evidence is required. See ADR-051.\n` +
                `Example: cleo verify ${taskId} --gate implemented --evidence commit:<sha>;files:<path>\n` +
                `Or set CLEO_OWNER_OVERRIDE=1 with CLEO_OWNER_OVERRIDE_REASON=<reason> for emergency bypass (audited).`,
              { fix: `cleo done ${taskId} --plan` },
            );
          }
          const checked = await validateEvidenceFor(params.evidence, targets);
          if (!Array.isArray(checked)) return checked;
          validatedAtoms = checked;
        }
      }

      // T12625: each gate validates and composes its OWN atoms, in gate order,
      // so `implemented` is on the record before the decision-only rule for
      // testsPassed/qaPassed reads it.
      //
      // T12628 (D11151): a gate may carry ORDERED attempts (one per PR a task
      // shipped in). Every attempt is validated before anything is persisted,
      // each gets its own audit line, and the gate's stored evidence is the
      // last attempt — so the whole set is recorded in this one write or not
      // at all.
      for (const targetGate of multiTargets ?? []) {
        const attempts: EvidenceAtom[][] = [];
        for (const attempt of evidenceAttempts(params.gateEvidence?.[targetGate])) {
          const atoms = await validateEvidenceFor(attempt, [targetGate]);
          if (!Array.isArray(atoms)) return atoms;
          const contextualFailure =
            checkTaskEvidenceContext(evidenceContext, targetGate, atoms) ??
            (await boundHeadGapReason(task, atoms, projectRoot));
          if (contextualFailure)
            return engineError('E_EVIDENCE_CONTENT_MISMATCH', contextualFailure, {
              fix: `cleo done ${taskId} --plan`,
            });
          evidenceStored.push(...atoms);
          attempts.push(atoms);
        }
        const last = attempts[attempts.length - 1];
        if (!last)
          return engineError('E_INVALID_INPUT', `gateEvidence.${targetGate} is empty`, {
            fix: `cleo done ${taskId} --plan`,
          });
        perGateAtoms.set(targetGate, attempts);
        verification.gates[targetGate] = true;
        verification.evidence![targetGate] = composeGateEvidence(
          last,
          agentId,
          undefined,
          undefined,
          evidenceContext,
          targetGate,
        );
      }

      evidenceStored.push(...validatedAtoms);
      for (const targetGate of multiTargets ? [] : targets) {
        const contextualFailure =
          override.override && targetGate !== 'implemented' && targetGate !== 'testsPassed'
            ? null
            : (checkTaskEvidenceContext(evidenceContext, targetGate, validatedAtoms) ??
              (await boundHeadGapReason(task, validatedAtoms, projectRoot)));
        if (contextualFailure)
          return engineError('E_EVIDENCE_CONTENT_MISMATCH', contextualFailure, {
            fix: `cleo done ${taskId} --plan`,
          });
        verification.gates[targetGate] = true;
        verification.evidence![targetGate] = composeGateEvidence(
          validatedAtoms,
          agentId,
          override.override || undefined,
          override.override ? override.reason : undefined,
          evidenceContext,
          targetGate,
        );
      }

      if (params.preview) {
        return engineSuccess({
          taskId,
          title: task.title,
          status: task.status,
          type: task.type ?? 'task',
          verification: task.verification ?? initVerification(),
          verificationStatus: task.verification?.passed ? 'passed' : 'pending',
          passed: task.verification?.passed === true,
          round: task.verification?.round ?? 0,
          requiredGates: configGates,
          missingGates: getMissingGates(task.verification ?? initVerification(), configGates),
          action: 'preview',
          evidenceStored,
        });
      }
      verification.lastAgent = agent as never;
      verification.lastUpdated = now;
      action = all || multiTargets ? 'set_all' : 'set_gate';
    } else if (gate) {
      // Gate failure — no evidence required (failures do not need proof).
      if (!VALID_GATES.includes(gate as VerificationGate)) {
        return engineError(
          'E_INVALID_INPUT',
          `Invalid gate: ${gate}. Valid: ${VALID_GATES.join(', ')}`,
          { fix: `cleo verify ${taskId}` },
        );
      }

      verification.gates[gate as VerificationGate] = false;

      if (agent) {
        verification.lastAgent = agent as never;
      }
      verification.lastUpdated = now;

      verification.round++;
      verification.failureLog.push({
        round: verification.round,
        agent: agentId,
        reason: `Gate ${gate} set to false`,
        timestamp: now,
      });
      action = 'set_gate';
    }

    if (admitOwnedTypedExecution) typedExecution = admitOwnedTypedExecution();
    if (typedExecution) {
      typedPhase = 'typed gate execution';
      typedExecution.assertActive();
      verification.gateResults = await runTaskGates({ ...task, verification }, initialAcRows, {
        projectRoot,
        execution: typedExecution,
        // T13525: a cache-only run keeps a stored pass that still proves its gate.
        priorResults: verification.gateResults ?? [],
        // T12621 + T13521: a write reads passes cached by `cleo verify --run`
        // and executes nothing, unless `--run-typed` asks it to execute.
        cache: !executeTyped ? 'only' : allowCachedGates ? 'use' : 'off',
      });
      // `--no-run` refuses the whole write rather than recording a gate this
      // write links but declined to execute (T13512 narrows it to linked gates).
      const results = verification.gateResults;
      const refusedFrom = (prefix: string) =>
        results
          .filter((result) => result.errorMessage?.startsWith(prefix))
          .map((result) => result.errorMessage!.replace('<taskId>', taskId));
      const invalid = refusedFrom(GATE_CACHE_INVALID_PREFIX);
      if (invalid.length > 0)
        return engineError('E_GATE_CACHE_INVALID', invalid.join('\n'), {
          fix: `cleo verify ${taskId} --run`,
        });
      // T13512: a cache-only write (the default since T13521) needs a cached
      // pass only for the typed gates whose
      // criteria this write links (`satisfies:`). A gate it does not link is
      // recorded as not run — an unmet result that `cleo complete` still
      // refuses — instead of blocking an unrelated gate write.
      const linked = new Set(
        evidenceStored.flatMap((atom) =>
          atom.kind === 'satisfies' && atom.targetTaskId === taskId && atom.resolvedAcUuid
            ? [atom.resolvedAcUuid]
            : [],
        ),
      );
      // T14484: an advisory gate never holds the write, and neither does a test
      // gate the merge sweep proved by the merge commit's green CI.
      const owed = (index: number): boolean => {
        const item = originalAcceptance[index];
        return (
          item === undefined ||
          typeof item === 'string' ||
          (!item.advisory && ciProofFor(taskId, item, index) === undefined)
        );
      };
      const linkedRefusals = (prefix: string) =>
        results
          .filter(
            (result) =>
              result.errorMessage?.startsWith(prefix) &&
              result.binding !== undefined &&
              linked.has(result.binding.criterionId) &&
              owed(result.index),
          )
          .map((result) => result.errorMessage!.replace('<taskId>', taskId));
      const notCached = linkedRefusals(GATE_NOT_CACHED_PREFIX);
      if (notCached.length > 0)
        return engineError('E_GATE_NOT_CACHED', notCached.join('\n'), {
          fix: `cleo verify ${taskId} --run`,
        });
      // T14536: a linked gate the machine-wide ledger refused to start has no
      // verdict; the write is refused with that refusal, never recorded as an error.
      const admissionRefused = linkedRefusals(GATE_ADMISSION_REFUSED_PREFIX);
      if (admissionRefused.length > 0)
        // @sync-invariant none:local-only machine-wide admission refused a typed gate before anything is written
        return engineError('E_GATE_ADMISSION_REFUSED', admissionRefused.join('\n'), {
          exitCode: ExitCode.GATE_ADMISSION_REFUSED,
          fix: `cleo verify ${taskId} --run`,
        });
      // T14056: the gates just run may have rewritten a report this write
      // validated; recording its old hash would point at bytes that are gone.
      const rewritten = executeTyped ? await rewrittenReports(evidenceStored) : [];
      if (rewritten.length > 0)
        // @sync-invariant none:input-shape a report the typed gates rewrote is refused before anything is written
        return engineError(
          'E_EVIDENCE_STALE',
          `The typed gates this write ran with --run-typed rewrote ${rewritten.join(', ')} after ` +
            'it was validated, so its recorded hash would name bytes that no longer exist. Run the ' +
            `typed gates first (cleo verify ${taskId} --run), then record this write without ` +
            '--run-typed: it reads their cached passes and validates the report they wrote.',
          { fix: `cleo verify ${taskId} --run` },
        );
      typedExecution.assertActive();
      typedPhase = 'persisting the verification';
    }
    // T14001: the gates owed follow the evidence just recorded: an
    // implemented change that touches code owes the code gates, whatever the
    // task's kind (review of #2413).
    configGates = requiredGatesFor(
      gatePolicy,
      await taskEvidenceKind({ ...task, verification }, projectRoot),
    );
    verification.passed =
      computePassed(verification, configGates) &&
      (task.acceptance ?? []).every(
        (item, index) =>
          typeof item === 'string' ||
          item.advisory ||
          // T14484: the merge commit's green CI ran this typed test gate.
          ciProofFor(taskId, item, index) !== undefined ||
          verification.gateResults?.some(
            (result) =>
              result.index === index &&
              result.result === 'pass' &&
              result.binding?.taskId === taskId,
          ),
      );
    task.verification = verification;
    task.updatedAt = now;

    const satisfiesBindingRows = buildSatisfiesAcBindingRows(taskId, evidenceStored);
    const writer =
      isWriteRequiringEvidence || typedExecution
        ? await evidenceWriter(projectRoot, sessionId, agent)
        : null;
    const persistVerification = () =>
      accessor.transaction(async (tx) => {
        if (typedExecution) {
          typedExecution.assertActive();
          const current = await accessor.loadSingleTask(taskId);
          if (
            !current ||
            current.status === 'done' ||
            current.updatedAt !== originalUpdatedAt ||
            !isDeepStrictEqual(current.acceptance ?? [], originalAcceptance) ||
            !isDeepStrictEqual(current.files ?? [], originalFiles) ||
            JSON.stringify(current.verification ?? null) !== originalVerification ||
            !isDeepStrictEqual(await tx.getAcRows(taskId), initialAcRows)
          )
            throw new CleoError(
              ExitCode.CONCURRENT_MODIFICATION,
              'Typed verification task, criteria or prior results changed during execution; rerun against the current record',
              { fix: `cleo verify ${taskId}` },
            );
          await revalidateTaskGateResults(
            // A PR validated by this write can carry a clean typed pass across a squash.
            { ...current, verification },
            initialAcRows,
            verification.gateResults ?? [],
            {
              projectRoot,
              execution: typedExecution,
            },
            false,
          );
          typedExecution.assertActive();
        }
        // T11907: Persist ONLY the verification + updatedAt columns rather than a
        // full-column upsert. A full upsert re-writes `parent_id` and `type` into
        // the ON CONFLICT DO UPDATE SET clause (even when unchanged), which fires
        // the `tasks_tasks_parent_type_matrix_update` SQLite trigger (BEFORE UPDATE
        // OF parent_id, type). On a task that ALREADY violates the parent-type
        // matrix (e.g. a task parented directly under a saga), that trigger ABORTs
        // with E_TASK_PARENT_TYPE_MATRIX and blocks recording an otherwise-valid
        // evidence gate. Gate-recording must be DECOUPLED from the structural
        // hierarchy invariant: the matrix is a structural-repair concern surfaced
        // via `cleo doctor` / structural checks, NOT a `verify` precondition.
        // Writing a partial SET (verificationJson, updatedAt) keeps parent_id/type
        // out of the UPDATE OF columns so the matrix trigger never fires here,
        // while genuine parent_id/type mutations elsewhere remain fully guarded.
        await tx.updateTaskFields(taskId, {
          verificationJson: task.verification ? JSON.stringify(task.verification) : null,
          updatedAt: now,
        });
        await tx.insertAcBindings(satisfiesBindingRows);
        // The gate file can lag this transaction. Never expose evidence without its writer.
        if (writer) {
          await tx.appendLog({ action: 'gate.verify', taskId, ...writer });
        }
        if (typedExecution && verification.gateResults) {
          const results = verification.gateResults;
          await tx.insertAcBindings(
            results
              .filter((result) => result.result === 'pass' && result.binding)
              .map((result) => ({
                id: randomUUID(),
                evidenceAtomId: `typed:${result.binding!.verificationId}:${result.binding!.criterionId}`,
                acId: result.binding!.criterionId,
                bindingType: 'satisfies' as const,
              })),
          );
          typedExecution.assertActive();
          await tx.appendLog({
            action: 'gate.verify.typed',
            taskId,
            actor: typedExecution.identity.actor,
            sessionId: writer?.sessionId,
            details: createTaskGateReceipt(results, verification.passed),
          });
        }
      });

    // T15383: fail closed BEFORE persisting any gate mutation when an agent
    // write (or any attestation-required write) cannot reach an authenticated
    // signing broker. Missing agent env (`env -u CLEO_AGENT_ROLE -u
    // CLEO_SIGNING_BROKER_SOCKET`) NEVER proves owner identity: without a
    // broker or verified T15381 owner approval/override it is recorded as
    // `'unattested'` (never signed with `.cleo/keys/cleo-identity.json`, never
    // counted as an agent attestation, and refused whenever attestation is
    // required).
    let activeAuditBroker: import('../identity/signing-broker.js').SigningBrokerClient | null =
      null;
    let isAgentAuditWrite = false;
    let auditAttestation: 'broker-attested' | 'owner-approved' | 'unattested' = 'unattested';
    const explicitBrokerSocket = Boolean(process.env['CLEO_SIGNING_BROKER_SOCKET']?.trim());
    const requireAttestation =
      params.requireAttestation === true || process.env['CLEO_REQUIRE_ATTESTATION'] === '1';
    const isVerifiedOwnerApproval = Boolean(
      override.override && authority.requested && authority.allowed,
    );
    if (action && action !== 'view') {
      const { isAgentRoleForbidden } = await import('../security/owner-override-auth.js');
      const { resolveBrokerClientFromEnv, SigningBrokerError } = await import(
        '../identity/signing-broker.js'
      );
      isAgentAuditWrite = Boolean(process.env['CLEO_AGENT_ROLE']?.trim()) || isAgentRoleForbidden();
      activeAuditBroker = resolveBrokerClientFromEnv(process.env, {
        allowDefaultSocket: true,
      });
      if (activeAuditBroker !== null) {
        try {
          await activeAuditBroker.whoami();
          auditAttestation = 'broker-attested';
        } catch (err) {
          if (
            isAgentAuditWrite ||
            explicitBrokerSocket ||
            (requireAttestation && !isVerifiedOwnerApproval)
          ) {
            const code = err instanceof SigningBrokerError ? err.code : 'E_SIGNING_BROKER_REQUIRED';
            const message = err instanceof Error ? err.message : String(err);
            // @sync-invariant none:local-only fail-closed broker authentication check for gate verification
            return engineError(code, message, {
              exitCode: ExitCode.NEXUS_PERMISSION_DENIED,
              fix: 'Ensure the signing broker is running and this agent root process is registered before writing verification gates.',
            });
          }
          // Caller has no agent env, no explicit socket, and isn't registered
          // on an unrelated default broker: fall through to unattested / owner-approved.
          activeAuditBroker = null;
        }
      }
      if (activeAuditBroker === null) {
        if (isAgentAuditWrite) {
          // @sync-invariant none:local-only fail-closed broker check for agent gate verification
          return engineError(
            'E_SIGNING_BROKER_REQUIRED',
            'E_SIGNING_BROKER_REQUIRED: agent gate verification requires an active signing broker; refusing to record an unsigned gate audit.',
            {
              exitCode: ExitCode.NEXUS_PERMISSION_DENIED,
              fix: 'Start the signing broker (cleo orchestrate lead / warm daemon / startSigningBrokerServer) and export CLEO_SIGNING_BROKER_SOCKET for this agent process tree.',
            },
          );
        }
        if (isVerifiedOwnerApproval) {
          auditAttestation = 'owner-approved';
        } else {
          auditAttestation = 'unattested';
          if (requireAttestation) {
            // @sync-invariant none:local-only fail-closed attestation check when caller has neither broker nor T15381 owner proof
            return engineError(
              'E_SIGNING_BROKER_REQUIRED',
              'E_SIGNING_BROKER_REQUIRED: unattested gate verification refused; missing agent env is unattested (never owner) and never falls back to .cleo/keys/cleo-identity.json.',
              {
                exitCode: ExitCode.NEXUS_PERMISSION_DENIED,
                fix: 'Authenticate through the signing broker (CLEO_SIGNING_BROKER_SOCKET) or the T15381 owner-approval path (CLEO_OWNER_APPROVAL / owner-marked TTY override).',
              },
            );
          }
        }
      }
      // T15383: record the visible per-gate attestation status directly on
      // `task.verification.attestation` so `cleo show --full` surfaces
      // `unattested` / `broker-attested` / `owner-approved` alongside the
      // audit log (and never counts an unattested write as a signed agent act).
      if (action === 'reset') {
        delete verification.attestation;
      } else {
        const attestedGates: VerificationGate[] = multiTargets
          ? [...multiTargets]
          : all
            ? [...configGates]
            : gate && VALID_GATES.includes(gate as VerificationGate)
              ? [gate as VerificationGate]
              : [];
        if (attestedGates.length > 0) {
          const nextAttestation = { ...(verification.attestation ?? {}) };
          for (const g of attestedGates) {
            nextAttestation[g] = auditAttestation;
          }
          verification.attestation = nextAttestation;
        }
      }
    }

    if (typedExecution) {
      await worktreeScope.run(
        captureProjectScope(projectRoot, {
          ...captureProjectScope(projectRoot, worktreeScope.getStore()),
          execution: typedExecution,
        }),
        persistVerification,
      );
    } else {
      await persistVerification();
    }

    // Emit audit line for every non-view action.  Best-effort: audit write
    // failures are logged but do not block the operation.
    if (action && action !== 'view') {
      const auditRecord = {
        timestamp: now,
        taskId,
        gate: all ? '*all*' : (gate ?? ''),
        action: (action === 'set_gate' ? 'set' : action === 'set_all' ? 'all' : 'reset') as
          | 'set'
          | 'all'
          | 'reset',
        evidence:
          evidenceStored.length > 0
            ? composeGateEvidence(
                evidenceStored,
                agentId,
                override.override || undefined,
                override.override ? override.reason : undefined,
              )
            : undefined,
        agent: agentId,
        sessionId,
        passed: verification.passed,
        override: override.override,
        attestation: auditAttestation,
      };

      const writeGateAudit = async (entry: Parameters<typeof appendGateAuditLine>[1]) => {
        if (activeAuditBroker !== null) {
          await appendSignedGateAuditLine(projectRoot, entry, activeAuditBroker);
        } else {
          await appendGateAuditLine(projectRoot, entry);
        }
      };

      // T15383: for agent writes, signed gate audit persistence fails closed
      // (never silently swallowed into an unsigned fallback).
      const writeAllGateAudits = async () => {
        if (multiTargets) {
          for (const g of multiTargets) {
            for (const attempt of perGateAtoms.get(g) ?? []) {
              await writeGateAudit({
                ...auditRecord,
                gate: g,
                action: 'set',
                evidence: composeGateEvidence(attempt, agentId),
              });
            }
          }
        } else {
          await writeGateAudit(auditRecord);
        }
      };

      if (isAgentAuditWrite || explicitBrokerSocket || requireAttestation) {
        try {
          await writeAllGateAudits();
        } catch (err) {
          const { SigningBrokerError } = await import('../identity/signing-broker.js');
          const code = err instanceof SigningBrokerError ? err.code : 'E_SIGNING_BROKER_REQUIRED';
          const message = err instanceof Error ? err.message : String(err);
          // @sync-invariant none:local-only fail-closed signed gate audit enforcement
          return engineError(code, message, {
            exitCode: ExitCode.NEXUS_PERMISSION_DENIED,
            fix: 'Ensure the signing broker is running and reachable for this agent process tree.',
          });
        }
      }

      try {
        if (!(isAgentAuditWrite || explicitBrokerSocket || requireAttestation)) {
          await writeAllGateAudits();
        }
        if (override.override && action !== 'reset') {
          // T1501: include sessionOverrideOrdinal in the force-bypass record.
          // T1504: include workTreeContext when the override was exempt from the cap counter.
          await appendForceBypassLine(projectRoot, {
            ...auditRecord,
            overrideReason: override.reason,
            pid: process.pid,
            command: (process.argv.slice(1).join(' ') || 'cleo').slice(0, 512),
            ...(sessionOverrideOrdinal !== undefined ? { sessionOverrideOrdinal } : {}),
            ...(isWorktreeCtx ? { workTreeContext: true } : {}),
          });
          // T14928: the approval's redemption is audited once its gate is written.
          if (override.approvalId && gate) {
            const { recordOwnerApprovalRedemption } = await import('../security/owner-approval.js');
            recordOwnerApprovalRedemption(projectRoot, {
              id: override.approvalId,
              taskId,
              gate,
              sessionId: authority.requested && authority.allowed ? authority.sessionId : null,
            });
          }
        } else if ((sharedEvidenceAcknowledged || sharedAtomWarned) && action !== 'reset') {
          // T1502: log shared-evidence state even on non-override writes.
          await appendForceBypassLine(projectRoot, {
            ...auditRecord,
            overrideReason: 'shared-evidence',
            pid: process.pid,
            command: (process.argv.slice(1).join(' ') || 'cleo').slice(0, 512),
            ...(sharedEvidenceAcknowledged ? { sharedEvidence: true } : {}),
            ...(sharedAtomWarned ? { sharedAtomWarning: true } : {}),
          });
        }
      } catch {
        // Audit failure must not block the operation — silent fallback.
      }
    }

    // T13950: accepted evidence is the most reliable record of what the task
    // touched; link its commits, files and decisions in the brain graph. The
    // verification is already committed, so a graph failure only warns.
    if ((action === 'set_gate' || action === 'set_all') && evidenceStored.length > 0) {
      try {
        const { linkVerifiedEvidence } = await import('../memory/evidence-graph-links.js');
        const links = await linkVerifiedEvidence(projectRoot, taskId, evidenceStored);
        if (links.skipped.length > 0) {
          const { pushWarning } = await import('../output.js');
          pushWarning({
            // @sync-invariant none:local-only a warning; the verification already committed
            code: 'W_EVIDENCE_GRAPH_LINK_FAILED',
            message: `Evidence accepted; no graph node for paths outside the evidence repository: ${links.skipped.join(', ')}`,
          });
        }
      } catch (err) {
        const { pushWarning } = await import('../output.js');
        pushWarning({
          // @sync-invariant none:local-only a warning; the verification already committed
          code: 'W_EVIDENCE_GRAPH_LINK_FAILED',
          message: `Evidence accepted; graph linking failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    const missing = getMissingGates(verification, configGates);
    const result: GateVerifyResult = {
      // T14201: a bounded summary; `cleo doctor knowledge` has the full report.
      knowledgeCoverage: compactKnowledgeCoverage(await assessKnowledgeCoverage(projectRoot)),
      taskId,
      title: task.title,
      status: task.status,
      type: task.type ?? 'task',
      verification,
      verificationStatus: verification.passed ? 'passed' : 'pending',
      passed: verification.passed,
      round: verification.round,
      requiredGates: configGates,
      missingGates: missing,
      action,
      ...(action !== 'view' ? { attestation: auditAttestation } : {}),
    };

    if (action === 'set_gate') {
      result.gateSet = gate;
    } else if (action === 'set_all') {
      result.gatesSet = multiTargets ?? configGates;
    }

    if (evidenceStored.length > 0) {
      result.evidenceStored = evidenceStored;
      result.override = override.override;
      result.evidenceRoot = resolveEvidenceTree(projectRoot, taskId);
    }
    Object.assign(result, gateNotesField(verification));

    // GH #94 / T919 / T9900 — policy (b): verify NEVER auto-completes.
    // When the final gate write drives verification.passed to true, emit a
    // clear next-step hint so agents and users know they must explicitly run
    // `cleo complete`.  Only emitted on write actions (not view/reset) when
    // all required gates are green.
    //
    // Contract is documented at docs/spec/cleo-tasks-api.md §7.1 and
    // reproduction-tested in packages/core/src/validation/__tests__/
    // gate-verify-hint.test.ts ("GH #94 reproduction").
    if (
      (action === 'set_gate' || action === 'set_all') &&
      verification.passed === true &&
      missing.length === 0
    ) {
      result.hint = `All gates green. Run: cleo complete ${taskId}`;
    }

    // gh#1194 / T12106 — verify is session-free by design (T9505), but
    // complete is not. When a gate write lands WITHOUT an active session
    // under strict enforcement, emit a loud non-fatal warning (envelope
    // meta.warnings channel — stdout JSON contract stays pure) so the agent
    // learns about the verify/complete session asymmetry NOW instead of at
    // complete time, where E_CLEO_SESSION_REQUIRED otherwise reads like an
    // evidence problem after every gate already returned true.
    if (action !== 'view') {
      await warnIfNoActiveSession('check.gate.set', projectRoot);
    }

    return engineSuccess(result);
  } catch (err) {
    // T12621: a bare "Shared operation deadline reached" named neither the
    // phase that ran out nor the remedy, so agents grepped the dist bundle.
    if (err instanceof OperationExecutionError && err.code === 'E_OPERATION_DEADLINE')
      return engineError('E_OPERATION_DEADLINE', typedDeadlineMessage(params.taskId, typedPhase), {
        fix: `cleo verify ${params.taskId} --run`,
      });
    const message =
      err instanceof Error
        ? [err.message, err.cause instanceof Error ? err.cause.message : undefined]
            .filter(Boolean)
            .join(': ')
        : String(err);
    return engineError(err instanceof CleoError ? err.toLAFSError().code : 'E_GENERAL', message, {
      fix:
        err instanceof TypedRevalidationError ? err.fix : `cleo verify ${params.taskId} --explain`,
    });
  } finally {
    ownedVerificationExecution?.close();
  }
}

/** A gate's evidence as ordered attempts (a single string is one attempt). */
function evidenceAttempts(value: string | readonly string[] | undefined): string[] {
  if (value === undefined) return [];
  return typeof value === 'string' ? [value] : [...value];
}

/**
 * Deadline diagnostic for a typed verification write: the phase that ran out
 * and the remedies, in one self-contained message (the CLI envelope carries
 * only `code` and `message`).
 */
function typedDeadlineMessage(taskId: string, phase: string): string {
  return (
    `Typed verification of ${taskId} reached its operation deadline during ${phase}. ` +
    'Each typed gate is bounded by its own timeout (gate `timeoutMs`, else CLEO_GATE_TIMEOUT_MS, ' +
    'else CLEO_TOOL_TIMEOUT_<KIND>, else 1800000 ms for test and 300000 ms otherwise). ' +
    'Fix: raise that timeout for a slow gate, or run `cleo verify ' +
    taskId +
    ' --run` first so passing results are cached and the write reuses them (add --no-run to forbid execution).'
  );
}

// ---------------------------------------------------------------------------
// Protocol validation operations (T5327 + T260)
// ---------------------------------------------------------------------------

/**
 * check.protocol.consensus - Validate consensus protocol compliance
 * @task T5327
 */
export async function validateProtocolConsensus(
  _projectRoot: string,
  params: ProtocolValidationParams,
): Promise<EngineResult> {
  try {
    const { checkConsensusManifest, validateConsensusTask } = await import(
      './protocols/consensus.js'
    );
    const { mode, strict, votingMatrixFile } = params;

    if (mode === 'task') {
      if (!params.taskId) {
        return engineError('E_INVALID_INPUT', 'taskId is required for task mode');
      }
      const result = await validateConsensusTask(params.taskId, { strict, votingMatrixFile });
      return engineSuccess(result);
    } else {
      if (!params.manifestFile) {
        return engineError('E_INVALID_INPUT', 'manifestFile is required for manifest mode');
      }
      const result = await checkConsensusManifest(params.manifestFile, {
        strict,
        votingMatrixFile,
      });
      return engineSuccess(result);
    }
  } catch (err: unknown) {
    return protocolCatch(err);
  }
}

/**
 * check.protocol.contribution - Validate contribution protocol compliance
 * @task T5327
 */
export async function validateProtocolContribution(
  _projectRoot: string,
  params: ProtocolValidationParams,
): Promise<EngineResult> {
  try {
    const { checkContributionManifest, validateContributionTask } = await import(
      './protocols/contribution.js'
    );
    const { mode, strict } = params;

    if (mode === 'task') {
      if (!params.taskId) {
        return engineError('E_INVALID_INPUT', 'taskId is required for task mode');
      }
      const result = await validateContributionTask(params.taskId, { strict });
      return engineSuccess(result);
    } else {
      if (!params.manifestFile) {
        return engineError('E_INVALID_INPUT', 'manifestFile is required for manifest mode');
      }
      const result = await checkContributionManifest(params.manifestFile, { strict });
      return engineSuccess(result);
    }
  } catch (err: unknown) {
    return protocolCatch(err);
  }
}

/**
 * check.protocol.decomposition - Validate decomposition protocol compliance
 * @task T5327
 */
export async function validateProtocolDecomposition(
  _projectRoot: string,
  params: ProtocolValidationParams,
): Promise<EngineResult> {
  try {
    const { checkDecompositionManifest, validateDecompositionTask } = await import(
      './protocols/decomposition.js'
    );
    const { mode, strict, epicId } = params;

    if (mode === 'task') {
      if (!params.taskId) {
        return engineError('E_INVALID_INPUT', 'taskId is required for task mode');
      }
      const result = await validateDecompositionTask(params.taskId, { strict, epicId });
      return engineSuccess(result);
    } else {
      if (!params.manifestFile) {
        return engineError('E_INVALID_INPUT', 'manifestFile is required for manifest mode');
      }
      const result = await checkDecompositionManifest(params.manifestFile, { strict, epicId });
      return engineSuccess(result);
    }
  } catch (err: unknown) {
    return protocolCatch(err);
  }
}

/**
 * check.protocol.implementation - Validate implementation protocol compliance
 * @task T5327
 */
export async function validateProtocolImplementation(
  _projectRoot: string,
  params: ProtocolValidationParams,
): Promise<EngineResult> {
  try {
    const { checkImplementationManifest, validateImplementationTask } = await import(
      './protocols/implementation.js'
    );
    const { mode, strict } = params;

    if (mode === 'task') {
      if (!params.taskId) {
        return engineError('E_INVALID_INPUT', 'taskId is required for task mode');
      }
      const result = await validateImplementationTask(params.taskId, { strict });
      return engineSuccess(result);
    } else {
      if (!params.manifestFile) {
        return engineError('E_INVALID_INPUT', 'manifestFile is required for manifest mode');
      }
      const result = await checkImplementationManifest(params.manifestFile, { strict });
      return engineSuccess(result);
    }
  } catch (err: unknown) {
    return protocolCatch(err);
  }
}

/**
 * check.protocol.specification - Validate specification protocol compliance
 * @task T5327
 */
export async function validateProtocolSpecification(
  _projectRoot: string,
  params: ProtocolValidationParams,
): Promise<EngineResult> {
  try {
    const { checkSpecificationManifest, validateSpecificationTask } = await import(
      './protocols/specification.js'
    );
    const { mode, strict, specFile } = params;

    if (mode === 'task') {
      if (!params.taskId) {
        return engineError('E_INVALID_INPUT', 'taskId is required for task mode');
      }
      const result = await validateSpecificationTask(params.taskId, { strict, specFile });
      return engineSuccess(result);
    } else {
      if (!params.manifestFile) {
        return engineError('E_INVALID_INPUT', 'manifestFile is required for manifest mode');
      }
      const result = await checkSpecificationManifest(params.manifestFile, { strict, specFile });
      return engineSuccess(result);
    }
  } catch (err: unknown) {
    return protocolCatch(err);
  }
}

/**
 * check.protocol.research - Validate research protocol compliance
 * @task T260
 */
export async function validateProtocolResearch(
  _projectRoot: string,
  params: ProtocolValidationParams,
): Promise<EngineResult> {
  try {
    const { checkResearchManifest, validateResearchTask } = await import('./protocols/research.js');
    const { mode, strict, hasCodeChanges } = params;
    if (mode === 'task') {
      if (!params.taskId) {
        return engineError('E_INVALID_INPUT', 'taskId is required for task mode');
      }
      const result = await validateResearchTask(params.taskId, { strict, hasCodeChanges });
      return engineSuccess(result);
    }
    if (!params.manifestFile) {
      return engineError('E_INVALID_INPUT', 'manifestFile is required for manifest mode');
    }
    const result = await checkResearchManifest(params.manifestFile, { strict, hasCodeChanges });
    return engineSuccess(result);
  } catch (err: unknown) {
    return protocolCatch(err);
  }
}

/**
 * check.protocol.architecture-decision - Validate ADR protocol compliance
 * @task T260
 */
export async function validateProtocolArchitectureDecision(
  _projectRoot: string,
  params: ProtocolValidationParams,
): Promise<EngineResult> {
  try {
    const { checkArchitectureDecisionManifest, validateArchitectureDecisionTask } = await import(
      './protocols/architecture-decision.js'
    );
    const { mode, strict, adrContent, status, hitlReviewed, downstreamFlagged, persistedInDb } =
      params;
    const adrOpts = { strict, adrContent, status, hitlReviewed, downstreamFlagged, persistedInDb };
    if (mode === 'task') {
      if (!params.taskId) {
        return engineError('E_INVALID_INPUT', 'taskId is required for task mode');
      }
      const result = await validateArchitectureDecisionTask(params.taskId, adrOpts);
      return engineSuccess(result);
    }
    if (!params.manifestFile) {
      return engineError('E_INVALID_INPUT', 'manifestFile is required for manifest mode');
    }
    const result = await checkArchitectureDecisionManifest(params.manifestFile, adrOpts);
    return engineSuccess(result);
  } catch (err: unknown) {
    return protocolCatch(err);
  }
}

/**
 * check.protocol.validation - Validate validation-stage protocol compliance
 * @task T260
 */
export async function validateProtocolValidation(
  _projectRoot: string,
  params: ProtocolValidationParams,
): Promise<EngineResult> {
  try {
    const { checkValidationManifest, validateValidationTask } = await import(
      './protocols/validation.js'
    );
    const { mode, strict, specMatchConfirmed, testSuitePassed, protocolComplianceChecked } = params;
    const validationOpts = {
      strict,
      specMatchConfirmed,
      testSuitePassed,
      protocolComplianceChecked,
    };
    if (mode === 'task') {
      if (!params.taskId) {
        return engineError('E_INVALID_INPUT', 'taskId is required for task mode');
      }
      const result = await validateValidationTask(params.taskId, validationOpts);
      return engineSuccess(result);
    }
    if (!params.manifestFile) {
      return engineError('E_INVALID_INPUT', 'manifestFile is required for manifest mode');
    }
    const result = await checkValidationManifest(params.manifestFile, validationOpts);
    return engineSuccess(result);
  } catch (err: unknown) {
    return protocolCatch(err);
  }
}

/**
 * check.protocol.testing - Validate testing-stage protocol compliance (IVT loop)
 * @task T260
 */
export async function validateProtocolTesting(
  _projectRoot: string,
  params: ProtocolValidationParams,
): Promise<EngineResult> {
  try {
    const { checkTestingManifest, validateTestingTask } = await import('./protocols/testing.js');
    const {
      mode,
      strict,
      framework,
      testsRun,
      testsPassed,
      testsFailed,
      coveragePercent,
      coverageThreshold,
      ivtLoopConverged,
      ivtLoopIterations,
    } = params;
    const testingOpts = {
      strict,
      framework: framework as
        | 'vitest'
        | 'jest'
        | 'mocha'
        | 'pytest'
        | 'unittest'
        | 'go-test'
        | 'cargo-test'
        | 'rspec'
        | 'phpunit'
        | 'bats'
        | 'other'
        | undefined,
      testsRun,
      testsPassed,
      testsFailed,
      coveragePercent,
      coverageThreshold,
      ivtLoopConverged,
      ivtLoopIterations,
    };
    if (mode === 'task') {
      if (!params.taskId) {
        return engineError('E_INVALID_INPUT', 'taskId is required for task mode');
      }
      const result = await validateTestingTask(params.taskId, testingOpts);
      return engineSuccess(result);
    }
    if (!params.manifestFile) {
      return engineError('E_INVALID_INPUT', 'manifestFile is required for manifest mode');
    }
    const result = await checkTestingManifest(params.manifestFile, testingOpts);
    return engineSuccess(result);
  } catch (err: unknown) {
    return protocolCatch(err);
  }
}

/**
 * check.protocol.release - Validate release protocol compliance
 * @task T260
 */
export async function validateProtocolRelease(
  _projectRoot: string,
  params: ProtocolValidationParams,
): Promise<EngineResult> {
  try {
    const { checkReleaseManifest, validateReleaseTask } = await import('./protocols/release.js');
    const { mode, strict, version, hasChangelog } = params;
    const releaseOpts = { strict, version, hasChangelog };
    if (mode === 'task') {
      if (!params.taskId) {
        return engineError('E_INVALID_INPUT', 'taskId is required for task mode');
      }
      const result = await validateReleaseTask(params.taskId, releaseOpts);
      return engineSuccess(result);
    }
    if (!params.manifestFile) {
      return engineError('E_INVALID_INPUT', 'manifestFile is required for manifest mode');
    }
    const result = await checkReleaseManifest(params.manifestFile, releaseOpts);
    return engineSuccess(result);
  } catch (err: unknown) {
    return protocolCatch(err);
  }
}

/**
 * check.protocol.artifact-publish - Validate artifact-publish protocol compliance
 * @task T260
 */
export async function validateProtocolArtifactPublish(
  _projectRoot: string,
  params: ProtocolValidationParams,
): Promise<EngineResult> {
  try {
    const { checkArtifactPublishManifest, validateArtifactPublishTask } = await import(
      './protocols/artifact-publish.js'
    );
    const { mode, strict, artifactType, buildPassed } = params;
    const artifactOpts = { strict, artifactType, buildPassed };
    if (mode === 'task') {
      if (!params.taskId) {
        return engineError('E_INVALID_INPUT', 'taskId is required for task mode');
      }
      const result = await validateArtifactPublishTask(params.taskId, artifactOpts);
      return engineSuccess(result);
    }
    if (!params.manifestFile) {
      return engineError('E_INVALID_INPUT', 'manifestFile is required for manifest mode');
    }
    const result = await checkArtifactPublishManifest(params.manifestFile, artifactOpts);
    return engineSuccess(result);
  } catch (err: unknown) {
    return protocolCatch(err);
  }
}

/**
 * check.protocol.provenance - Validate provenance protocol compliance
 * @task T260
 */
export async function validateProtocolProvenance(
  _projectRoot: string,
  params: ProtocolValidationParams,
): Promise<EngineResult> {
  try {
    const { checkProvenanceManifest, validateProvenanceTask } = await import(
      './protocols/provenance.js'
    );
    const { mode, strict, hasAttestation, hasSbom } = params;
    const provenanceOpts = { strict, hasAttestation, hasSbom };
    if (mode === 'task') {
      if (!params.taskId) {
        return engineError('E_INVALID_INPUT', 'taskId is required for task mode');
      }
      const result = await validateProvenanceTask(params.taskId, provenanceOpts);
      return engineSuccess(result);
    }
    if (!params.manifestFile) {
      return engineError('E_INVALID_INPUT', 'manifestFile is required for manifest mode');
    }
    const result = await checkProvenanceManifest(params.manifestFile, provenanceOpts);
    return engineSuccess(result);
  } catch (err: unknown) {
    return protocolCatch(err);
  }
}
