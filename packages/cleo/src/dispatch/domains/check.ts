/**
 * Check Domain Handler (Dispatch Layer)
 *
 * Consolidates validate domain operations into the canonical "check"
 * domain. Handles schema validation, protocol compliance, task validation,
 * manifest checks, output validation, compliance tracking, test operations,
 * and coherence checks.
 *
 * All operations delegate to native engine functions from validate-engine.
 *
 * Uses typed-handler pattern (Wave D · T975) for compile-time param narrowing.
 * Zero `as any`/`as unknown as X` casts for param extraction (T1423).
 *
 * @epic T4820
 * @task T1423 — typed narrowing for check domain
 */

import type {
  CheckOps,
  CheckReviewCheckParams,
  CheckReviewPacketParams,
  CheckReviewVerdictParams,
  ValidateArchiveStatsParams,
  ValidateCanonDocsParams,
  ValidateCanonParams,
  ValidateCoherenceParams,
  ValidateComplianceRecordParams,
  ValidateComplianceSummaryParams,
  ValidateComplianceSyncParams,
  ValidateGateParams,
  ValidateGradeListParams,
  ValidateGradeParams,
  ValidateManifestParams,
  ValidateOutputParams,
  ValidateProtocolParams,
  ValidateSchemaParams,
  ValidateTaskParams,
  ValidateTestRunParams,
  ValidateTestStatusParams,
  ValidateVerifyExplainParams,
  ValidateWorkflowComplianceParams,
} from '@cleocode/contracts';
import { resolveInvokingCheckout, resolveWorktreeRouting } from '@cleocode/core/core-paths';
import { getLogger } from '@cleocode/core/logger';
import { getProjectRoot } from '@cleocode/core/project-scope';
import { trackBackgroundOp } from '@cleocode/core/store/background-ops';
import { joinCommandLine } from '@cleocode/core/tasks/command-line';
import {
  checkComplianceRecord,
  checkComplianceSummary,
  checkTestCoverage,
  checkTestRun,
  checkTestStatus,
  checkValidateManifest,
  checkValidateOutput,
} from '@cleocode/core/validation/ops';
import {
  defineTypedHandler,
  lafsError,
  lafsSuccess,
  typedDispatch,
  wrapCoreResult,
} from '../adapters/typed.js';
import type { DispatchResponse, DomainHandler } from '../types.js';
import { envelopeToEngineResult, handleErrorResult, wrapResult } from './_base.js';
import { dispatchMeta } from './_meta.js';
import { lazyOperation } from './lazy.js';

/** Most evidence lines a `verify --run` fix hint quotes (T14528). */
const GATE_EVIDENCE_FIX_LINES = 3;
/** Most evidence characters a `verify --run` fix hint quotes (T14528). */
const GATE_EVIDENCE_FIX_CHARS = 240;

/**
 * Bound a failing gate's raw evidence (often full tool stdout) for its fix
 * hint: the first non-empty lines up to a character cap, plus a pointer to
 * the full text in `error.details`, so the hint never inlines unbounded
 * output (T14528).
 */
function summarizeGateEvidence(evidence: string, failureIndex: number): string {
  const pointer = `error.details.failures[${failureIndex}].evidence`;
  const lines = evidence
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const head = lines.slice(0, GATE_EVIDENCE_FIX_LINES).join(' | ');
  if (head.length === 0) return `inspect ${pointer}`;
  const clipped =
    head.length > GATE_EVIDENCE_FIX_CHARS ? `${head.slice(0, GATE_EVIDENCE_FIX_CHARS)}…` : head;
  return lines.length > GATE_EVIDENCE_FIX_LINES || clipped !== head
    ? `${clipped} (full output in ${pointer})`
    : clipped;
}

// CORE operations load on first call (T13126): a command loads its own
// modules, not every operation's in this domain.

const checkArchiveStats = lazyOperation(
  async () => (await import('@cleocode/core/validation/ops')).checkArchiveStats,
);
const checkCoherence = lazyOperation(
  async () => (await import('@cleocode/core/validation/ops')).checkCoherence,
);
const checkComplianceSync = lazyOperation(
  async () => (await import('@cleocode/core/validation/ops')).checkComplianceSync,
);
const checkExplainVerification = lazyOperation(
  async () =>
    (await import('@cleocode/core/lifecycle/verification/explain')).checkExplainVerification,
);
const checkGradeSession = lazyOperation(
  async () => (await import('@cleocode/core/validation/ops')).checkGradeSession,
);
const checkReadGrades = lazyOperation(
  async () => (await import('@cleocode/core/validation/ops')).checkReadGrades,
);
const checkValidateProtocol = lazyOperation(
  async () => (await import('@cleocode/core/validation/ops')).checkValidateProtocol,
);
const checkValidateSchema = lazyOperation(
  async () => (await import('@cleocode/core/validation/ops')).checkValidateSchema,
);
const checkValidateTask = lazyOperation(
  async () => (await import('@cleocode/core/validation/ops')).checkValidateTask,
);
const checkWorkflowCompliance = lazyOperation(
  async () => (await import('@cleocode/core/validation/ops')).checkWorkflowCompliance,
);
const previewTaskGates = lazyOperation(
  async () => (await import('@cleocode/core/tasks/gate-preview')).previewTaskGates,
);
const validateGateVerify = lazyOperation(
  async () => (await import('@cleocode/core/validation/engine-ops')).validateGateVerify,
);
const recordCriterionReceipt = lazyOperation(
  async () => (await import('@cleocode/core/tasks/criterion-receipt')).recordCriterionReceipt,
);
const validateProtocolArchitectureDecision = lazyOperation(
  async () =>
    (await import('@cleocode/core/validation/engine-ops')).validateProtocolArchitectureDecision,
);
const validateProtocolArtifactPublish = lazyOperation(
  async () =>
    (await import('@cleocode/core/validation/engine-ops')).validateProtocolArtifactPublish,
);
const validateProtocolConsensus = lazyOperation(
  async () => (await import('@cleocode/core/validation/engine-ops')).validateProtocolConsensus,
);
const validateProtocolContribution = lazyOperation(
  async () => (await import('@cleocode/core/validation/engine-ops')).validateProtocolContribution,
);
const validateProtocolDecomposition = lazyOperation(
  async () => (await import('@cleocode/core/validation/engine-ops')).validateProtocolDecomposition,
);
const validateProtocolImplementation = lazyOperation(
  async () => (await import('@cleocode/core/validation/engine-ops')).validateProtocolImplementation,
);
const validateProtocolProvenance = lazyOperation(
  async () => (await import('@cleocode/core/validation/engine-ops')).validateProtocolProvenance,
);
const validateProtocolRelease = lazyOperation(
  async () => (await import('@cleocode/core/validation/engine-ops')).validateProtocolRelease,
);
const validateProtocolResearch = lazyOperation(
  async () => (await import('@cleocode/core/validation/engine-ops')).validateProtocolResearch,
);
const validateProtocolSpecification = lazyOperation(
  async () => (await import('@cleocode/core/validation/engine-ops')).validateProtocolSpecification,
);
const validateProtocolTesting = lazyOperation(
  async () => (await import('@cleocode/core/validation/engine-ops')).validateProtocolTesting,
);
const validateProtocolValidation = lazyOperation(
  async () => (await import('@cleocode/core/validation/engine-ops')).validateProtocolValidation,
);

// ---------------------------------------------------------------------------
// Typed inner handler (Wave D · T1423)
//
// The typed handler holds all per-op logic with fully-narrowed params.
// The outer DomainHandler class delegates to it so the registry sees the
// expected query/mutate interface while every param access is type-safe.
// ---------------------------------------------------------------------------

const _checkTypedHandler = defineTypedHandler<CheckOps>('check', {
  // -----------------------------------------------------------------------
  // Query ops
  // -----------------------------------------------------------------------

  schema: async (params: ValidateSchemaParams) => {
    const projectRoot = getProjectRoot();
    if (!params.type) {
      return lafsError('E_INVALID_INPUT', 'type is required', 'schema');
    }
    try {
      const result = await checkValidateSchema(projectRoot, params);
      return lafsSuccess(result, 'schema');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = message.includes('not found')
        ? 'E_NOT_FOUND'
        : message.includes('Unknown schema')
          ? 'E_INVALID_TYPE'
          : message.includes('required')
            ? 'E_INVALID_INPUT'
            : 'E_VALIDATION_ERROR';
      return lafsError(code, message, 'schema');
    }
  },

  task: async (params: ValidateTaskParams) => {
    const projectRoot = getProjectRoot();
    if (!params.taskId) {
      return lafsError('E_INVALID_INPUT', 'taskId is required', 'task');
    }
    try {
      const result = await checkValidateTask(projectRoot, params);
      return lafsSuccess(result, 'task');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = message.includes('not found') ? 'E_NOT_FOUND' : 'E_INVALID_INPUT';
      return lafsError(code, message, 'task');
    }
  },

  manifest: async (params: ValidateManifestParams) => {
    const projectRoot = getProjectRoot();
    try {
      const result = checkValidateManifest(projectRoot, params);
      return lafsSuccess(result, 'manifest');
    } catch (err) {
      return lafsError(
        'E_FILE_ERROR',
        err instanceof Error ? err.message : String(err),
        'manifest',
      );
    }
  },

  output: async (params: ValidateOutputParams) => {
    const projectRoot = resolveInvokingCheckout(); // T14183: repo files of the invoking checkout
    if (!params.filePath) {
      return lafsError('E_INVALID_INPUT', 'filePath is required', 'output');
    }
    try {
      const result = checkValidateOutput(projectRoot, params);
      return lafsSuccess(result, 'output');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = message.includes('not found') ? 'E_NOT_FOUND' : 'E_INVALID_INPUT';
      return lafsError(code, message, 'output');
    }
  },

  'compliance.summary': async (params: ValidateComplianceSummaryParams) => {
    const projectRoot = getProjectRoot();
    try {
      const summary = checkComplianceSummary(projectRoot, params);
      // Include the requested view type so callers can differentiate
      // trend/skills/value/audit/summary responses
      const enrichedData = {
        ...summary,
        view: params.type ?? 'summary',
        ...(params.taskId ? { taskId: params.taskId } : {}),
        ...(params.days ? { days: params.days } : {}),
        ...(params.global ? { global: params.global } : {}),
      };
      return lafsSuccess(enrichedData, 'compliance.summary');
    } catch (err) {
      return lafsError(
        'E_FILE_ERROR',
        err instanceof Error ? err.message : String(err),
        'compliance.summary',
      );
    }
  },

  test: async (params: ValidateTestStatusParams) => {
    const projectRoot = resolveInvokingCheckout(); // T14183: repo files of the invoking checkout

    if (params?.format === 'coverage') {
      try {
        const result = checkTestCoverage(projectRoot, {});
        return lafsSuccess(result, 'test');
      } catch (err) {
        return lafsError('E_FILE_ERROR', err instanceof Error ? err.message : String(err), 'test');
      }
    }

    // Default to status
    try {
      const result = checkTestStatus(projectRoot, params);
      return lafsSuccess(result, 'test');
    } catch (err) {
      return lafsError('E_GENERAL', err instanceof Error ? err.message : String(err), 'test');
    }
  },

  coherence: async (params: ValidateCoherenceParams) => {
    const projectRoot = getProjectRoot();
    try {
      const result = await checkCoherence(projectRoot, params);
      return lafsSuccess(result, 'coherence');
    } catch (err) {
      return lafsError(
        'E_NOT_INITIALIZED',
        err instanceof Error ? err.message : String(err),
        'coherence',
      );
    }
  },

  protocol: async (params: ValidateProtocolParams) => {
    const projectRoot = getProjectRoot();
    const protocolType = params.protocolType;
    const mode = params.mode ?? 'task';

    // Common protocol parameters
    const protocolParams = {
      mode,
      taskId: params.taskId,
      manifestFile: params.manifestFile,
      strict: params.strict,
    };

    // Dispatch to specific protocol validators
    switch (protocolType) {
      case 'consensus': {
        const result = await validateProtocolConsensus(projectRoot, {
          ...protocolParams,
          votingMatrixFile: params.votingMatrixFile,
        });
        if (!result.success) {
          return lafsError(
            String(result.error?.code ?? 'E_INTERNAL'),
            result.error?.message ?? 'Unknown error',
            'protocol',
          );
        }
        return lafsSuccess(result.data ?? { taskId: '', protocol: '', passed: false }, 'protocol');
      }
      case 'contribution': {
        const result = await validateProtocolContribution(projectRoot, protocolParams);
        if (!result.success) {
          return lafsError(
            String(result.error?.code ?? 'E_INTERNAL'),
            result.error?.message ?? 'Unknown error',
            'protocol',
          );
        }
        return lafsSuccess(result.data ?? { taskId: '', protocol: '', passed: false }, 'protocol');
      }
      case 'decomposition': {
        const result = await validateProtocolDecomposition(projectRoot, {
          ...protocolParams,
          epicId: params.epicId,
        });
        if (!result.success) {
          return lafsError(
            String(result.error?.code ?? 'E_INTERNAL'),
            result.error?.message ?? 'Unknown error',
            'protocol',
          );
        }
        return lafsSuccess(result.data ?? { taskId: '', protocol: '', passed: false }, 'protocol');
      }
      case 'implementation': {
        const result = await validateProtocolImplementation(projectRoot, protocolParams);
        if (!result.success) {
          return lafsError(
            String(result.error?.code ?? 'E_INTERNAL'),
            result.error?.message ?? 'Unknown error',
            'protocol',
          );
        }
        return lafsSuccess(result.data ?? { taskId: '', protocol: '', passed: false }, 'protocol');
      }
      case 'specification': {
        const result = await validateProtocolSpecification(projectRoot, {
          ...protocolParams,
          specFile: params.specFile,
        });
        if (!result.success) {
          return lafsError(
            String(result.error?.code ?? 'E_INTERNAL'),
            result.error?.message ?? 'Unknown error',
            'protocol',
          );
        }
        return lafsSuccess(result.data ?? { taskId: '', protocol: '', passed: false }, 'protocol');
      }
      case 'research': {
        const result = await validateProtocolResearch(projectRoot, {
          ...protocolParams,
          hasCodeChanges: params.hasCodeChanges,
        });
        if (!result.success) {
          return lafsError(
            String(result.error?.code ?? 'E_INTERNAL'),
            result.error?.message ?? 'Unknown error',
            'protocol',
          );
        }
        return lafsSuccess(result.data ?? { taskId: '', protocol: '', passed: false }, 'protocol');
      }
      case 'architecture-decision':
      case 'architecture_decision': {
        const result = await validateProtocolArchitectureDecision(projectRoot, {
          ...protocolParams,
          adrContent: params.adrContent,
          status: params.status,
          hitlReviewed: params.hitlReviewed,
          downstreamFlagged: params.downstreamFlagged,
          persistedInDb: params.persistedInDb,
        });
        if (!result.success) {
          return lafsError(
            String(result.error?.code ?? 'E_INTERNAL'),
            result.error?.message ?? 'Unknown error',
            'protocol',
          );
        }
        return lafsSuccess(result.data ?? { taskId: '', protocol: '', passed: false }, 'protocol');
      }
      case 'validation': {
        const result = await validateProtocolValidation(projectRoot, {
          ...protocolParams,
          specMatchConfirmed: params.specMatchConfirmed,
          testSuitePassed: params.testSuitePassed,
          protocolComplianceChecked: params.protocolComplianceChecked,
        });
        if (!result.success) {
          return lafsError(
            String(result.error?.code ?? 'E_INTERNAL'),
            result.error?.message ?? 'Unknown error',
            'protocol',
          );
        }
        return lafsSuccess(result.data ?? { taskId: '', protocol: '', passed: false }, 'protocol');
      }
      case 'testing': {
        const result = await validateProtocolTesting(projectRoot, {
          ...protocolParams,
          framework: params.framework,
          testsRun: params.testsRun,
          testsPassed: params.testsPassed,
          testsFailed: params.testsFailed,
          coveragePercent: params.coveragePercent,
          coverageThreshold: params.coverageThreshold,
          ivtLoopConverged: params.ivtLoopConverged,
          ivtLoopIterations: params.ivtLoopIterations,
        });
        if (!result.success) {
          return lafsError(
            String(result.error?.code ?? 'E_INTERNAL'),
            result.error?.message ?? 'Unknown error',
            'protocol',
          );
        }
        return lafsSuccess(result.data ?? { taskId: '', protocol: '', passed: false }, 'protocol');
      }
      case 'release': {
        const result = await validateProtocolRelease(projectRoot, {
          ...protocolParams,
          version: params.version,
          hasChangelog: params.hasChangelog,
        });
        if (!result.success) {
          return lafsError(
            String(result.error?.code ?? 'E_INTERNAL'),
            result.error?.message ?? 'Unknown error',
            'protocol',
          );
        }
        return lafsSuccess(result.data ?? { taskId: '', protocol: '', passed: false }, 'protocol');
      }
      case 'artifact-publish':
      case 'artifact_publish': {
        const result = await validateProtocolArtifactPublish(projectRoot, {
          ...protocolParams,
          artifactType: params.artifactType,
          buildPassed: params.buildPassed,
        });
        if (!result.success) {
          return lafsError(
            String(result.error?.code ?? 'E_INTERNAL'),
            result.error?.message ?? 'Unknown error',
            'protocol',
          );
        }
        return lafsSuccess(result.data ?? { taskId: '', protocol: '', passed: false }, 'protocol');
      }
      case 'provenance': {
        const result = await validateProtocolProvenance(projectRoot, {
          ...protocolParams,
          hasAttestation: params.hasAttestation,
          hasSbom: params.hasSbom,
        });
        if (!result.success) {
          return lafsError(
            String(result.error?.code ?? 'E_INTERNAL'),
            result.error?.message ?? 'Unknown error',
            'protocol',
          );
        }
        return lafsSuccess(result.data ?? { taskId: '', protocol: '', passed: false }, 'protocol');
      }
      default: {
        // Generic protocol validation (legacy behavior)
        if (!params.taskId) {
          return lafsError(
            'E_INVALID_INPUT',
            'taskId is required for generic protocol check',
            'protocol',
          );
        }
        try {
          const result = await checkValidateProtocol(projectRoot, params);
          return lafsSuccess(result, 'protocol');
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const code = message.includes('not found') ? 'E_NOT_FOUND' : 'E_INVALID_INPUT';
          return lafsError(code, message, 'protocol');
        }
      }
    }
  },

  // T14879: PR review for agents without the CLI (MCP, hosted cleo-rpc). Same core
  // calls as cleo review packet | check | verdict.
  'review.packet': async (params: CheckReviewPacketParams) => {
    const pr = Number(params.prNumber);
    if (!Number.isInteger(pr) || pr <= 0 || !params.taskId) {
      // @sync-invariant none:input-shape a read-only packet query rejects a bad PR number or task id; nothing is written
      return lafsError(
        // @sync-invariant none:input-shape a read-only packet query rejects a bad PR number or task id; nothing is written
        'E_INVALID_INPUT',
        'prNumber (a positive integer) and taskId are required',
        'review.packet',
      );
    }
    const { buildReviewPacket } = await import('@cleocode/core/tasks/review-verdict.js');
    return lafsSuccess(
      await buildReviewPacket(getProjectRoot(), pr, params.taskId),
      'review.packet',
    );
  },

  'review.check': async (params: CheckReviewCheckParams) => {
    const pr = Number(params.prNumber);
    const list = (raw: string | undefined): string[] =>
      String(raw ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter((x) => x !== '');
    const taskIds = list(params.taskIds);
    if (!Number.isInteger(pr) || pr <= 0 || taskIds.length === 0) {
      // @sync-invariant none:input-shape a read-only review check rejects a bad PR number or empty task list; nothing is written
      return lafsError(
        // @sync-invariant none:input-shape a read-only review check rejects a bad PR number or empty task list; nothing is written
        'E_INVALID_INPUT',
        'prNumber (a positive integer) and taskIds are required',
        'review.check',
      );
    }
    const { checkPrReviews } = await import('@cleocode/core/tasks/review-verdict.js');
    const acs = params.acs !== undefined ? list(params.acs) : undefined;
    // T14908: a query writes nothing, so a verdict carried to the new head is read, not recorded.
    const checks = await checkPrReviews(getProjectRoot(), pr, taskIds, {
      ...(acs !== undefined ? { acs } : { claimedFromBody: true }),
      record: false,
    });
    return lafsSuccess(
      { prNumber: pr, ready: checks.every((c) => c.gaps.length === 0), checks },
      'review.check',
    );
  },

  'review.verdict': async (params: CheckReviewVerdictParams) => {
    const pr = Number(params.prNumber);
    if (!Number.isInteger(pr) || pr <= 0) {
      // @sync-invariant none:input-shape a bad PR number is refused before any verdict row is written
      return lafsError('E_INVALID_INPUT', 'prNumber must be a positive integer', 'review.verdict');
    }
    if (params.verdict !== 'met' && params.verdict !== 'unmet') {
      // @sync-invariant none:input-shape a verdict other than met or unmet is refused before any row is written
      return lafsError('E_INVALID_INPUT', 'verdict must be met or unmet', 'review.verdict');
    }
    const root = getProjectRoot();
    const { recordReviewVerdict } = await import('@cleocode/core/tasks/review-verdict.js');
    // The reviewer is the caller, not the host: over cleo-rpc `agent` is the authenticated
    // caller's label, so a host-side CLEO_AGENT_ID never names who reviewed (T14879 nit).
    const callerAgent = typeof params.agent === 'string' ? params.agent.trim() : '';
    const verdict = await recordReviewVerdict(
      root,
      {
        prNumber: pr,
        taskId: String(params.taskId),
        ac: String(params.ac),
        verdict: params.verdict,
        reason: String(params.reason ?? ''),
        packetSha256: String(params.packetSha256 ?? ''),
        expectedEpoch: params.expectedEpoch,
        ...(params.answers ? { answers: params.answers } : {}),
        ...(params.shadow === true ? { shadow: true } : {}),
      },
      callerAgent === '' ? {} : { env: { ...process.env, CLEO_AGENT_ID: callerAgent } },
    );
    // T14817: a counted verdict refreshes the PR's cleo/merge-close status, as the CLI does.
    if (params.shadow !== true) {
      const { reviewRefreshReceipt, startMergeSweep } = await import(
        '../../cli/merge-sweep-spawn.js'
      );
      // Coalesced per PR (15 s): a remote caller cannot start a detached child per call.
      const started = await startMergeSweep(root, {
        throttled: false,
        command: 'review',
        prNumber: pr,
        minIntervalMs: 15_000,
      });
      return lafsSuccess(
        { ...verdict, mergeClose: reviewRefreshReceipt(pr, started) },
        'review.verdict',
      );
    }
    return lafsSuccess(verdict, 'review.verdict');
  },

  'gate.status': async (params: ValidateGateParams) => {
    const projectRoot = getProjectRoot();
    if (!params.taskId) {
      return lafsError('E_INVALID_INPUT', 'taskId is required', 'gate.status');
    }
    // Read-only access
    const result = await validateGateVerify(projectRoot, { taskId: params.taskId });
    if (!result.success) {
      return lafsError(
        String(result.error?.code ?? 'E_INTERNAL'),
        result.error?.message ?? 'Unknown error',
        'gate.status',
      );
    }
    return lafsSuccess(
      result.data ?? { taskId: params.taskId, gates: {}, passed: false },
      'gate.status',
    );
  },

  // T12308: `cleo verify <id> --run` — execute the task's typed gates and
  // report them. A query, because it records no verification: the results are
  // an observation, and only `--evidence` turns an observation into an
  // attestation (its one write is the T12621 pass cache that attestation
  // reuses). Restored because the spawn prompt has never stopped telling
  // agents to run it.
  'gate.run': async (params: ValidateGateParams) => {
    const projectRoot = getProjectRoot();
    if (!params.taskId) {
      return lafsError(
        'E_INVALID_INPUT',
        'taskId is required',
        'gate.run',
        'Find the active task with cleo current, then pass its ID to verify --run.',
      );
    }
    try {
      const preview = await previewTaskGates(projectRoot, params);
      const failures = preview.results
        .filter((result) => result.result === 'error' || result.result === 'fail')
        .map((result, failureIndex) => {
          const reason =
            result.errorMessage ??
            (result.evidence
              ? summarizeGateEvidence(result.evidence, failureIndex)
              : `inspect the ${result.kind} gate output`);
          const rerun = joinCommandLine([
            'cleo',
            'verify',
            params.taskId,
            '--run',
            ...(result.req ? ['--req', result.req] : []),
          ]);
          return {
            ...result,
            fix: `${result.result === 'error' ? 'Resolve the execution error' : 'Fix the failed check'}: ${reason}. Then run ${rerun}`,
          };
        });
      if (failures.length > 0) {
        return lafsError(
          // @sync-invariant none:local-only previews report execution outcomes without recording verification
          'E_GATE_RUN_FAILED',
          `Typed gate(s) did not pass: ${failures.map((result) => `${result.req ?? `#${result.index}`} (${result.result}): ${result.errorMessage ?? result.result}`).join('; ')}`,
          'gate.run',
          failures.map((result) => result.fix).join('\n'),
          { ...preview, failures },
        );
      }
      return lafsSuccess(preview, 'gate.run');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return lafsError(
        message.includes('not found') ? 'E_NOT_FOUND' : 'E_INTERNAL',
        message,
        'gate.run',
        message.includes('not found')
          ? `Check the task ID with ${joinCommandLine(['cleo', 'find', params.taskId])}`
          : `Resolve the execution error: ${message}. Then run ${joinCommandLine(['cleo', 'verify', params.taskId, '--run'])}`,
      );
    }
  },

  'verify.explain': async (params: ValidateVerifyExplainParams) => {
    const projectRoot = getProjectRoot();
    if (!params.taskId) {
      return lafsError('E_INVALID_INPUT', 'taskId is required', 'verify.explain');
    }

    // Reuse gate.status read-only view for the raw data
    const raw = await validateGateVerify(projectRoot, { taskId: params.taskId });
    if (!raw.success) {
      return lafsError(
        String(raw.error?.code ?? 'E_INTERNAL'),
        raw.error?.message ?? 'Unknown error',
        'verify.explain',
      );
    }

    // Delegate all explain rendering to Core (ADR-057 D3 — CLI is thin transport).
    const result = await checkExplainVerification(
      raw.data as Parameters<typeof checkExplainVerification>[0],
      projectRoot,
      params.taskId,
    );
    return lafsSuccess(result, 'verify.explain');
  },

  'archive.stats': async (params: ValidateArchiveStatsParams) => {
    const projectRoot = getProjectRoot();
    try {
      const result = await checkArchiveStats(projectRoot, params);
      return lafsSuccess(result, 'archive.stats');
    } catch (err) {
      return lafsError(
        'E_NOT_INITIALIZED',
        err instanceof Error ? err.message : String(err),
        'archive.stats',
      );
    }
  },

  grade: async (params: ValidateGradeParams) => {
    const projectRoot = getProjectRoot();
    if (!params.sessionId) {
      return lafsError('E_INVALID_INPUT', 'sessionId required', 'grade');
    }
    try {
      const gradeResult = await checkGradeSession(projectRoot, params);
      return lafsSuccess(gradeResult, 'grade');
    } catch (err) {
      return lafsError('E_NOT_FOUND', err instanceof Error ? err.message : String(err), 'grade');
    }
  },

  'grade.list': async (params: ValidateGradeListParams) => {
    const projectRoot = getProjectRoot();
    try {
      const result = await checkReadGrades(projectRoot, params);
      return lafsSuccess(result, 'grade.list');
    } catch (err) {
      return lafsError(
        'E_NOT_FOUND',
        err instanceof Error ? err.message : String(err),
        'grade.list',
      );
    }
  },

  canon: async (_params: ValidateCanonParams) => {
    const projectRoot = resolveInvokingCheckout(); // T14183: repo files of the invoking checkout
    const { canonFailure, runCanonCheck } = await import('./check/canon.js');
    const result = runCanonCheck({ projectRoot });
    // T14591: drift must fail the CLI (and the CI step) — an error envelope
    // maps E_CANON_VIOLATION to exit 1; the full result rides in `details`.
    if (!result.passed) {
      const failure = canonFailure(result);
      // @sync-invariant none:local-only read-only canon drift report over repo files; nothing is written
      return lafsError('E_CANON_VIOLATION', failure.message, 'canon', failure.fix, {
        result: { ...result },
      });
    }
    return lafsSuccess(result, 'canon');
  },

  'canon.docs': async (params: ValidateCanonDocsParams) => {
    const projectRoot = resolveInvokingCheckout(); // T14183: repo files of the invoking checkout
    const { runCanonDocsCheck } = await import('./check/canon-docs.js');
    try {
      const result = runCanonDocsCheck({
        projectRoot,
        ...(params.baseRef !== undefined ? { baseRef: params.baseRef } : {}),
        ...(params.candidateFiles !== undefined ? { candidateFiles: params.candidateFiles } : {}),
      });
      // Surface violations as an error envelope so the CLI exits non-zero
      // — that's what makes `cleo check canon docs` a CI gate. The full
      // structured `result` (including the violations array) is forwarded
      // via `details` so tooling can grep / parse it on stdout.
      if (!result.passed) {
        const { canonDocsFailure } = await import('./check/canon-docs.js');
        const failure = canonDocsFailure(result);
        return lafsError('E_CANON_VIOLATION', failure.message, 'canon.docs', failure.fix, {
          result: result as unknown as Record<string, unknown>,
        });
      }
      return lafsSuccess(result, 'canon.docs');
    } catch (err) {
      return lafsError(
        'E_CANON_INVALID',
        err instanceof Error ? err.message : String(err),
        'canon.docs',
      );
    }
  },

  'workflow.compliance': async (params: ValidateWorkflowComplianceParams) => {
    const projectRoot = getProjectRoot();
    try {
      const result = await checkWorkflowCompliance(projectRoot, params);
      return lafsSuccess(result, 'workflow.compliance');
    } catch (err) {
      return lafsError(
        'E_GENERAL',
        err instanceof Error ? err.message : String(err),
        'workflow.compliance',
      );
    }
  },

  // -----------------------------------------------------------------------
  // Mutate ops
  // -----------------------------------------------------------------------

  'compliance.record': async (params: ValidateComplianceRecordParams) => {
    const projectRoot = getProjectRoot();
    if (!params.taskId || !params.result) {
      return lafsError('E_INVALID_INPUT', 'taskId and result are required', 'compliance.record');
    }
    try {
      const result = checkComplianceRecord(projectRoot, params);
      return lafsSuccess(result, 'compliance.record');
    } catch (err) {
      return lafsError(
        'E_INVALID_INPUT',
        err instanceof Error ? err.message : String(err),
        'compliance.record',
      );
    }
  },

  'test.run': async (params: ValidateTestRunParams) => {
    const projectRoot = resolveInvokingCheckout(); // T14183: repo files of the invoking checkout
    try {
      const result = checkTestRun(projectRoot, params);
      return lafsSuccess(result, 'test.run');
    } catch (err) {
      return lafsError('E_GENERAL', err instanceof Error ? err.message : String(err), 'test.run');
    }
  },

  'test.coverage': async (params) => {
    // T1434: surface the dedicated test.coverage typed op declared in
    // CheckOps. The legacy `test` op routes by `params.format === 'coverage'`
    // and remains for backward compat with existing CLI surface; new typed
    // callers SHOULD prefer `test.coverage` which targets checkTestCoverage
    // directly.
    const projectRoot = resolveInvokingCheckout(); // T14183: repo files of the invoking checkout
    try {
      const result = checkTestCoverage(projectRoot, params ?? {});
      return lafsSuccess(result, 'test.coverage');
    } catch (err) {
      return lafsError(
        'E_FILE_ERROR',
        err instanceof Error ? err.message : String(err),
        'test.coverage',
      );
    }
  },

  'compliance.sync': async (params: ValidateComplianceSyncParams) => {
    const projectRoot = getProjectRoot();
    try {
      const result = await checkComplianceSync(projectRoot, params);
      return lafsSuccess(result, 'compliance.sync');
    } catch (err) {
      return lafsError(
        'E_GENERAL',
        err instanceof Error ? err.message : String(err),
        'compliance.sync',
      );
    }
  },

  'gate.set': async (params: ValidateGateParams) => {
    // T10079: `cleo verify --gate implemented --evidence files:...` must
    // validate file evidence against the primary worktree even when the caller
    // is inside an XDG secondary worktree/subdir.
    const projectRoot = resolveWorktreeRouting().canonicalRoot;
    if (!params.taskId) {
      return lafsError(
        'E_INVALID_INPUT',
        'taskId is required',
        'gate.set',
        'cleo verify <taskId> --gate <gate> --evidence <atoms>',
      );
    }
    // T14199: a per-criterion receipt binds one criterion and sets no gate.
    if (params.criterion === true) {
      if (params.gate || params.all || params.reset || !params.evidence)
        // @sync-invariant none:input-shape contradictory receipt flags are refused before any read; nothing is written
        return lafsError(
          // @sync-invariant none:input-shape contradictory receipt flags are refused before any read; nothing is written
          'E_INVALID_INPUT',
          '--criterion records a receipt for one criterion: it takes --evidence and excludes --gate/--all/--reset',
          'gate.set',
          `cleo verify ${params.taskId} --criterion --evidence 'decision:<id>;satisfies:${params.taskId}#AC<n>'`,
        );
      const receipt = await recordCriterionReceipt(projectRoot, {
        taskId: params.taskId,
        evidence: params.evidence,
        ...(params.agent ? { agent: params.agent } : {}),
      });
      return receipt.success
        ? lafsSuccess(receipt.data, 'gate.set')
        : lafsError(receipt.error.code, receipt.error.message, 'gate.set', receipt.error.fix);
    }
    const gateParams = {
      taskId: params.taskId,
      gate: params.gate,
      value: params.value,
      agent: params.agent,
      all: params.all,
      reset: params.reset,
      evidence: params.evidence,
      sessionId: params.sessionId,
      sharedEvidence: params.sharedEvidence,
      noRun: params.noRun,
      runTyped: params.runTyped,
    };
    const result = await validateGateVerify(projectRoot, gateParams);
    // T14759: a typed/status read can succeed without setting a gate.
    // Correlate only the engine's performed write, using its resolved task.
    const performed = result.success ? result.data : undefined;
    if (
      performed &&
      (performed.action === 'set_gate' || performed.action === 'set_all') &&
      params.value !== false
    ) {
      void trackBackgroundOp(async () => {
        try {
          const { trackTaskMemoryOutcome } = await import('@cleocode/core/memory/quality-feedback');
          await trackTaskMemoryOutcome(projectRoot, performed.taskId, 'verified');
        } catch {
          // Quality tracking errors must never surface to the verify flow
        }
      });
    }
    // T14299 + T14536: keep the verify refusal's own fix and exit code (e.g.
    // E_GATE_ADMISSION_REFUSED, exit 28) through the re-wrap.
    return wrapCoreResult(result, 'gate.set');
  },
});

// ---------------------------------------------------------------------------
// CheckHandler
// ---------------------------------------------------------------------------

/**
 * Legacy DomainHandler wrapper for the typed check handler.
 *
 * Delegates to the typed handler via `typedDispatch`, which performs the
 * single trust-boundary cast from `Record<string, unknown>` to the narrowed
 * `CheckOps[op][0]` type. This allows the registry to see the canonical
 * query/mutate interface while per-op code is type-safe.
 *
 * @task T975 — Wave D typed-dispatch migration
 * @task T1423 — check domain typed narrowing
 */
export class CheckHandler implements DomainHandler {
  async query(operation: string, params?: Record<string, unknown>): Promise<DispatchResponse> {
    const startTime = Date.now();
    try {
      const envelope = await typedDispatch(
        _checkTypedHandler,
        operation as keyof CheckOps & string,
        params ?? {},
      );
      // T1434: normalize the LAFS error shape (`code: string | number`)
      // to the DispatchError shape (`code: string`).
      // T9796: preserve `fix` / `details` so the CI gate envelope can carry
      // the structured violations alongside the human-readable message.
      return {
        meta: dispatchMeta('query', 'check', operation, startTime),
        success: envelope.success,
        ...(envelope.success
          ? { data: envelope.data as unknown }
          : {
              error: {
                code:
                  envelope.error?.code !== undefined ? String(envelope.error.code) : 'E_INTERNAL',
                message: envelope.error?.message ?? 'Unknown error',
                ...(envelope.error?.fix !== undefined ? { fix: envelope.error.fix } : {}),
                ...(envelope.error?.details !== undefined
                  ? { details: envelope.error.details as Record<string, unknown> }
                  : {}),
              },
            }),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      getLogger('domain:check').error(
        { gateway: 'query', domain: 'check', operation, err: error },
        message,
      );
      return handleErrorResult('query', 'check', operation, error, startTime);
    }
  }

  async mutate(operation: string, params?: Record<string, unknown>): Promise<DispatchResponse> {
    const startTime = Date.now();
    try {
      const envelope = await typedDispatch(
        _checkTypedHandler,
        operation as keyof CheckOps & string,
        params ?? {},
      );
      // T14536: keep the engine's fix, details and exit code (E_GATE_ADMISSION_REFUSED → 28).
      return wrapResult(envelopeToEngineResult(envelope), 'mutate', 'check', operation, startTime);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      getLogger('domain:check').error(
        { gateway: 'mutate', domain: 'check', operation, err: error },
        message,
      );
      return handleErrorResult('mutate', 'check', operation, error, startTime);
    }
  }

  getSupportedOperations(): { query: string[]; mutate: string[] } {
    return {
      query: [
        'schema',
        'protocol',
        'task',
        'manifest',
        'output',
        'compliance.summary',
        'workflow.compliance',
        'test',
        'test.coverage',
        'coherence',
        'gate.status',
        'gate.run',
        'archive.stats',
        'grade',
        'grade.list',
        'canon',
        'canon.docs',
        'verify.explain',
        'review.packet',
        'review.check',
      ],
      mutate: ['compliance.record', 'compliance.sync', 'test.run', 'gate.set', 'review.verdict'],
    };
  }
}
