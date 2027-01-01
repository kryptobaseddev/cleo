/**
 * Session Domain Handler (Dispatch Layer)
 *
 * Handles session lifecycle operations: status, list, show, start, end,
 * resume, suspend, gc, record.decision, decision.log,
 * context.drift, record.assumption, handoff.show, briefing.show, board, find.
 *
 * All operations delegate to native engine functions from session-engine.
 * Param extraction is type-safe via OpsFromCore inference (T1444 — T1435
 * Wave 1 dispatch refactor). Per-op Params types are sole-sourced via
 * `import type` from `@cleocode/contracts` (T1489).
 *
 * @epic T4820
 * @task T5671
 * @task T975 — typed-dispatch migration
 * @task T1444 — OpsFromCore inference migration
 * @task T1489 — sole-source Params/Result aliases via contracts re-exports
 */

import { hash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type {
  SessionOps as SessionContracts,
  SessionEndParams,
  SessionGcParams,
  SessionHandoffShowParams,
  SessionLintParams,
  SessionLintResult,
  SessionResumeParams,
  SessionShowParams,
  SessionStartParams,
  SessionStatusParams,
  SessionSuspendParams,
} from '@cleocode/contracts';
import { getLogger } from '@cleocode/core/logger';
import { getProjectRoot } from '@cleocode/core/project-scope';
import type { ResumeBoardOptions } from '@cleocode/core/sessions/resume-board.js';
import {
  defineTypedHandler,
  lafsError,
  lafsSuccess,
  type OpsFromCore,
  typedDispatch,
  wrapCoreResult,
} from '../adapters/typed.js';
import { bindSession, unbindSession } from '../context/session-context.js';
import type { DispatchResponse, DomainHandler, GatewaySource } from '../types.js';
import { envelopeToEngineResult, handleErrorResult, unsupportedOp, wrapResult } from './_base.js';
import { lazyOperation } from './lazy.js';

// CORE session operations load on first call (T13126): `cleo session status`
// loads its leaf, not the session engine and the hook registrations it carries.
const sessionAdopt = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionAdopt,
);
const sessionBriefing = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionBriefing,
);
const sessionContextDrift = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionContextDrift,
);
const sessionDebriefShow = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionDebriefShow,
);
const sessionDecisionLog = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionDecisionLog,
);
const sessionEnd = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionEnd,
);
const sessionEndStale = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionEndStale,
);
const sessionFind = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionFind,
);
const sessionGc = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionGc,
);
const sessionHandoff = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionHandoff,
);
const sessionList = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionList,
);
const sessionRecordAssumption = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionRecordAssumption,
);
const sessionRecordDecision = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionRecordDecision,
);
const sessionResume = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionResume,
);
const sessionShow = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionShow,
);
const sessionStart = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionStart,
);
const sessionStatus = lazyOperation(
  async () => (await import('@cleocode/core/session/status-op')).sessionStatus,
);
const sessionSuspend = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionSuspend,
);

async function sessionStatusOp(params: SessionStatusParams) {
  return sessionStatus(getProjectRoot(), params.sessionId);
}

async function sessionListOp(params: NonNullable<Parameters<typeof sessionList>[1]>) {
  return sessionList(getProjectRoot(), params);
}

async function sessionShowOp(params: SessionShowParams) {
  if (params.include === 'debrief') {
    return sessionDebriefShow(getProjectRoot(), params.sessionId);
  }
  return sessionShow(getProjectRoot(), params.sessionId);
}

async function sessionFindOp(params: NonNullable<Parameters<typeof sessionFind>[1]>) {
  return sessionFind(getProjectRoot(), params);
}

async function sessionDecisionLogOp(params: NonNullable<Parameters<typeof sessionDecisionLog>[1]>) {
  return sessionDecisionLog(getProjectRoot(), params);
}

async function sessionContextDriftOp(
  params: NonNullable<Parameters<typeof sessionContextDrift>[1]>,
) {
  return sessionContextDrift(getProjectRoot(), params);
}

async function sessionHandoffShowOp(params: SessionHandoffShowParams) {
  let scopeFilter: { type: string; epicId?: string } | undefined;
  if (params.scope) {
    if (params.scope === 'global') {
      scopeFilter = { type: 'global' };
    } else if (params.scope.startsWith('epic:')) {
      scopeFilter = { type: 'epic', epicId: params.scope.replace('epic:', '') };
    }
  }
  return sessionHandoff(getProjectRoot(), scopeFilter);
}

/** Query only. CLI resume separately opts into reconciling orphaned sessions. */
async function sessionBoardOp(
  params: Pick<
    ResumeBoardOptions,
    'state' | 'limit' | 'cursor' | 'gitCursor' | 'gitPage' | 'prs' | 'mbx'
  > & {
    jobs?: boolean;
    workers?: boolean;
    lead?: boolean;
    resume?: boolean;
    compact?: boolean;
    crashCheckpoint?: boolean;
  },
) {
  const {
    computeFittedResumeBoard,
    computeLeadContinuity,
    readLeadDecisionPage,
    readLeadHeadPage,
    readLeadTaskPage,
    readLeadCheckpointRecovery,
    readResumeEpicPage,
    readResumeJobs,
    ResumeCursorStaleError,
    RESUME_STATE_ORDER,
    RESUME_MAX_LIMIT,
  } = await import('@cleocode/core/sessions/resume-board.js');
  const invalid = (message: string) => ({
    success: false as const,
    // @sync-invariant none:input-shape Reject unsupported query parameters before reading the board.
    error: { code: 'E_VALIDATION', message },
  });
  const extra = Object.keys(params).find(
    (key) =>
      ![
        'state',
        'limit',
        'cursor',
        'gitCursor',
        'gitPage',
        'prs',
        'mbx',
        'jobs',
        'workers',
        'lead',
        'resume',
        'compact',
        'crashCheckpoint',
      ].includes(key),
  );
  if (extra !== undefined) return invalid(`Unsupported project board parameter: ${extra}`);
  const { state, limit, cursor, gitCursor, gitPage, prs, mbx } = params;
  if (gitPage !== undefined && typeof gitPage !== 'boolean')
    return invalid('gitPage must be a boolean');
  if (gitPage === false && gitCursor !== undefined)
    return invalid('A Git cursor requires the Git page');
  if (params.jobs && gitPage) return invalid('Job inspection cannot request a Git page');
  if (state !== undefined && !RESUME_STATE_ORDER.includes(state))
    return invalid(`state must be one of ${RESUME_STATE_ORDER.join(', ')}`);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > RESUME_MAX_LIMIT))
    return invalid(`limit must be an integer from 1 to ${RESUME_MAX_LIMIT}`);
  if ([prs, mbx, params.jobs].some((v) => v !== undefined && typeof v !== 'boolean'))
    return invalid('prs, mbx and jobs must be booleans');
  if ([cursor, gitCursor].some((v) => v !== undefined && (typeof v !== 'string' || !v.trim())))
    return invalid('cursor and gitCursor must be nonempty strings');
  if (params.compact !== undefined && typeof params.compact !== 'boolean')
    return invalid('compact must be a boolean');
  if (params.lead !== undefined && typeof params.lead !== 'boolean')
    return invalid('lead must be a boolean');
  if (params.crashCheckpoint !== undefined && typeof params.crashCheckpoint !== 'boolean')
    return invalid('crashCheckpoint must be a boolean');
  if (params.workers !== undefined && typeof params.workers !== 'boolean')
    return invalid('workers must be a boolean');
  if (params.resume !== undefined && typeof params.resume !== 'boolean')
    return invalid('resume must be a boolean');
  if (cursor === 'rules' || cursor?.startsWith('rules.')) {
    if (Object.entries(params).some(([k, v]) => k !== 'cursor' && v !== undefined))
      return invalid('Read current instructions with cursor alone');
    const { readDirectivePage } = await import('@cleocode/core/store/lead-directives.js');
    const data = await readDirectivePage(getProjectRoot(), cursor);
    const start = cursor.startsWith('rules.all') ? 'rules.all' : 'rules';
    return data
      ? { success: true as const, data }
      : {
          success: false as const,
          error: {
            // @sync-invariant none:local-only A changed set cannot be paged or reused.
            code: 'E_CURSOR_STALE',
            exitCode: 6,
            message: 'Discard retained instructions. This cursor is stale or invalid.',
            fix: `Run cleo session board --cursor ${start} or cleo_session_board with cursor=${start}.`,
          },
        };
  }
  if (params.resume) {
    if (Object.entries(params).some(([k, v]) => !['resume', 'prs', 'mbx'].includes(k) && v))
      return invalid('Use resume with only the prs and mbx settings');
    const view = await computeLeadContinuity(getProjectRoot(), { prs, mbx });
    if (view) return { success: true as const, data: view };
    // No typed handoff: the board below, as `cleo resume` prints it.
  }
  if (params.workers) {
    if (
      params.lead ||
      params.crashCheckpoint ||
      params.jobs ||
      params.compact ||
      state !== undefined ||
      limit !== undefined ||
      gitPage ||
      gitCursor !== undefined ||
      prs ||
      mbx
    )
      return invalid('Use workers alone or with its recheck, retry review or release page cursor');
    if (
      cursor !== undefined &&
      !/^(?:workers|ack-retries|releases\.[1-9]\d{0,14})\.[A-Za-z0-9_-]{43}$/.test(cursor)
    )
      return invalid(
        'Pass a worker recheck cursor or a cursor from reviewRetries or finishedOmitted',
      );
    const [{ readResumeWorkers }, { OrcaExecutionBackend }] = await Promise.all([
      import('@cleocode/core/sessions/resume-workers.js'),
      import('@cleocode/adapters/orca-execution'),
    ]);
    return readResumeWorkers(
      getProjectRoot(),
      (root) => new OrcaExecutionBackend().activeWorkers(root),
      cursor,
    );
  }
  if (params.crashCheckpoint && !params.lead) return invalid('crashCheckpoint requires lead');
  if (params.lead) {
    if (params.crashCheckpoint) {
      if (
        params.jobs ||
        state !== undefined ||
        (cursor !== undefined && !['previous', 'tasks', 'workers'].includes(cursor)) ||
        gitCursor !== undefined ||
        limit !== undefined ||
        gitPage !== undefined ||
        prs !== undefined ||
        mbx !== undefined ||
        params.compact !== undefined
      )
        return invalid(
          'Use crashCheckpoint with lead alone, or with cursor=previous, tasks or workers',
        );
      if (cursor === 'tasks' || cursor === 'workers') {
        const { readLeadCheckpointItems } = await import(
          '@cleocode/core/sessions/lead-checkpoint.js'
        );
        return {
          success: true as const,
          data: await readLeadCheckpointItems(getProjectRoot(), cursor),
        };
      }
      const data = await readLeadCheckpointRecovery(getProjectRoot(), cursor === 'previous');
      return { success: true as const, data };
    }
    if (
      params.jobs ||
      state !== undefined ||
      gitCursor !== undefined ||
      limit !== undefined ||
      gitPage
    )
      return invalid(
        'Use lead with only an optional recheck cursor, compact, prs and mbx settings',
      );
    if (cursor?.startsWith('decisions.')) {
      const page = await readLeadDecisionPage(getProjectRoot(), cursor);
      return page
        ? { success: true as const, data: page }
        : invalid('Decision scope or listing changed. Restart with --cursor decisions.focus');
    }
    if (cursor?.startsWith('flight.')) {
      const page = await readLeadTaskPage(getProjectRoot(), cursor);
      return page
        ? { success: true as const, data: page }
        : invalid(
            'Named tasks changed or the cursor is invalid. Restart with cleo session board --resume.',
          );
    }
    if (cursor?.startsWith('heads.')) {
      if (prs === false) return invalid('A PR head cursor requires a live PR read');
      const page = await readLeadHeadPage(getProjectRoot(), cursor);
      return page
        ? { success: true as const, data: page }
        : {
            success: false as const,
            error: {
              // @sync-invariant none:local-only A read cannot validate a changed listing.
              code: 'E_CURSOR_STALE',
              exitCode: 6,
              message: 'PR heads changed or could not be verified. Discard the retained listing.',
              fix: 'Run cleo session board --lead --prs or cleo_session_board with lead=true, prs=true and no cursor.',
            },
          };
    }
    if (cursor?.startsWith('holds.')) {
      const { readSessionHoldPage } = await import('@cleocode/core/sessions/handoff.js');
      const page = await readSessionHoldPage(getProjectRoot(), cursor);
      return page
        ? { success: true as const, data: page }
        : invalid('Restart the session hold read with --cursor holds.first');
    }
    // A plain lead cursor never requests notes on drift. Only a host that
    // deliberately passes the separately issued refresh cursor opts in.
    const refresh = cursor?.match(/^refresh\.([A-Za-z0-9_-]{43})\.[A-Za-z0-9_-]{43}$/);
    if (cursor !== undefined && !refresh && !/^lead\.[A-Za-z0-9_-]{43}$/.test(cursor))
      return invalid('Pass recheckCursor, refreshCursor or omit cursor');
    const { readResumeLead } = await import('@cleocode/core/sessions/resume-board.js');
    const root = getProjectRoot();
    const board = await readResumeLead(
      root,
      mbx !== false,
      prs === true,
      params.compact === true,
      !!refresh,
    );
    // Bind the old digest to its scope independently of mutable evidence.
    // This is a consistency check, never a credential or a transfer.
    const bind = (digest: string) => {
      const scope = [
        realpathSync(root),
        board.projectId,
        mbx !== false,
        prs === true,
        params.compact === true,
        digest,
      ];
      return 'refresh.' + digest + '.' + hash('sha256', JSON.stringify(scope), 'base64url');
    };
    const canRefresh = !!board.projectId && prs === true;
    const previous = refresh?.[1];
    const scoped = previous && canRefresh && bind(previous) === cursor;
    if (cursor === undefined || (scoped && board.recheckCursor !== 'lead.' + previous)) {
      if (canRefresh && board.recheckCursor) {
        const expanded = { ...board, refreshCursor: bind(board.recheckCursor.slice(5)) };
        // Optional metadata cannot displace evidence or a normal recheck.
        if (Buffer.byteLength(JSON.stringify(expanded)) <= 8192 - 24)
          return { success: true as const, data: expanded };
      }
      return { success: true as const, data: board };
    }
    if (!scoped && board.recheckCursor !== cursor) {
      return {
        success: false as const,
        error: {
          // @sync-invariant none:local-only A passive check never changes sessions or claims.
          code: 'E_CURSOR_STALE',
          exitCode: 6,
          message: 'Lead evidence changed or cannot be rechecked. Discard the retained board.',
          fix: `Run cleo session board --lead${mbx === false ? ' --no-mbx' : ''}${prs ? ' --prs' : ''}${params.compact ? ' --compact' : ''} or cleo_session_board with lead=true${mbx === false ? ', mbx=false' : ''}${prs ? ', prs=true' : ''}${params.compact ? ', compact=true' : ''} and no cursor.`,
        },
      };
    }
    return {
      success: true as const,
      data: {
        leadTransfer: board.leadTransfer,
        unchanged: true,
        ...(board.cloud && { cloud: board.cloud }),
        authority: board.authority,
        projectId: board.projectId,
        incumbent: board.incumbent,
        prCheck: board.prCheck,
        ...(board.headsRead && { headsRead: board.headsRead, omittedFields: board.omittedFields }),
        actionPrStatus: board.actionPrStatus,
        ...('checkpointAge' in board && { checkpointAge: board.checkpointAge }),
        ...(board.removedWorktrees && { removedWorktrees: board.removedWorktrees }),
        ...(board.unclosedMerges && { unclosedMerges: board.unclosedMerges }),
      },
    };
  }
  if (params.jobs && params.compact) return invalid('compact cannot be used with jobs');
  if (params.jobs) {
    const result = await readResumeJobs(getProjectRoot(), {
      state,
      limit,
      cursor,
      gitCursor,
      prs,
      mbx,
    });
    return 'error' in result ? invalid(result.error) : { success: true as const, data: result };
  }
  if (cursor?.startsWith('epics.'))
    return readResumeEpicPage(getProjectRoot(), { cursor, state, gitCursor, prs, mbx, gitPage });
  try {
    const result = await computeFittedResumeBoard(getProjectRoot(), {
      state,
      limit,
      cursor,
      gitCursor,
      gitPage,
      prs,
      mbx,
      reconcile: false,
    });
    if (!result.withinBudget) {
      return {
        success: false as const,
        error: {
          // @sync-invariant none:local-only The read-only board exceeds the local response budget.
          code: 'E_MVI_BUDGET_EXCEEDED',
          exitCode: 6,
          message: 'Even one task exceeds the board budget',
          fix: 'Try limit 1 with prs and mbx set to false.',
        },
      };
    }
    const { board, ...budget } = params.compact
      ? (await import('@cleocode/core/dispatch/mvi-projection')).compactResumeBoard(result)
      : result;
    return { success: true as const, data: { ...board, _budgetEnforcement: budget } };
  } catch (error) {
    if (error instanceof ResumeCursorStaleError) {
      return {
        success: false as const,
        error: {
          code: error.code,
          exitCode: 6,
          message: error.message,
          fix: error.restartFix(params.compact, 'cleo session board'),
        },
      };
    }
    if (error instanceof Error && /^not a (?:cleo resume|Git) cursor;/.test(error.message))
      return invalid(error.message);
    throw error;
  }
}

async function sessionBriefingShowOp(params: NonNullable<Parameters<typeof sessionBriefing>[1]>) {
  return sessionBriefing(getProjectRoot(), params);
}

async function sessionStartOp(params: SessionStartParams) {
  return sessionStart(getProjectRoot(), params);
}

async function sessionEndOp(params: SessionEndParams) {
  // T11346 — thread the optional explicit sessionId through. When absent,
  // sessionEnd resolves the caller's session env-first (never another agent's).
  return sessionEnd(getProjectRoot(), params.note, {
    nextAction: params.nextAction,
    continuation: params.continuation,
    sessionSummary: params.sessionSummary,
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
  });
}

async function sessionResumeOp(params: SessionResumeParams) {
  return sessionResume(getProjectRoot(), params.sessionId);
}

async function sessionSuspendOp(params: SessionSuspendParams) {
  return sessionSuspend(getProjectRoot(), params.sessionId, params.reason);
}

async function sessionGcOp(params: SessionGcParams) {
  return sessionGc(getProjectRoot(), {
    maxAgeDays: params.maxAgeDays,
    ...(params.dryRun ? { dryRun: true } : {}),
    ...(params.workers ? { workers: true } : {}),
  });
}

async function sessionRecordDecisionOp(params: Parameters<typeof sessionRecordDecision>[1]) {
  return sessionRecordDecision(getProjectRoot(), params);
}

async function sessionRecordAssumptionOp(params: Parameters<typeof sessionRecordAssumption>[1]) {
  return sessionRecordAssumption(getProjectRoot(), params);
}

/**
 * Session lint op — agent-accountability harness (T9797).
 *
 * Delegates to the SDK-level `lintSessionForCanonViolations` and wraps the
 * result in the `EngineResult` shape the dispatch layer expects. Validates
 * that `transcript` was supplied because the engine signature requires an
 * absolute path.
 */
/**
 * session.adopt op — rebind env to a specific session (T9975).
 *
 * Returns a shell export command that the caller should eval to set
 * `CLEO_SESSION_ID` in its shell environment, enabling subsequent
 * `cleo briefing` and focus operations to target the adopted session.
 */
async function sessionAdoptOp(params: { sessionId: string }) {
  return sessionAdopt(getProjectRoot(), params.sessionId);
}

async function sessionLintOp(params: SessionLintParams) {
  if (!params.transcript) {
    return {
      success: false as const,
      error: { code: 'E_INVALID_INPUT', message: 'transcript is required' },
    };
  }
  try {
    const { lintSessionForCanonViolations } = await import('@cleocode/core/session/canon-lint');
    const result = lintSessionForCanonViolations({
      transcriptPath: params.transcript,
      projectRoot: getProjectRoot(),
    });
    const wireResult: SessionLintResult = {
      transcriptPath: result.transcriptPath,
      sessionId: result.sessionId,
      passed: result.passed,
      scanned: result.scanned,
      // Clone to drop readonly modifiers for the wire shape.
      violations: result.violations.map((v) => ({
        sessionId: v.sessionId,
        toolUseId: v.toolUseId,
        tool: v.tool,
        path: v.path,
        docKind: v.docKind,
        matchedPath: v.matchedPath,
        kind: v.kind,
        evidence: v.evidence,
        fix: v.fix,
      })),
      warnings: [...result.warnings],
      mode: result.mode,
    };
    return { success: true as const, data: wireResult };
  } catch (err) {
    return {
      success: false as const,
      error: {
        code: 'E_CANON_INVALID',
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

async function sessionJobListOp(
  params: SessionContracts['job.list'][0],
): Promise<SessionContracts['job.list'][1]> {
  const { inspectBackgroundJob, listBackgroundJobs } = await import(
    '@cleocode/core/sessions/background-jobs.js'
  );
  const jobs = await listBackgroundJobs(getProjectRoot());
  // Agent inspection omits launch arguments and log paths. The board provides
  // recovery instructions for unheld jobs whose processes have exited.
  return {
    jobs: jobs
      .filter(
        (job) =>
          (params.id === undefined || params.id === job.id) &&
          (!params.gone || job.state === 'gone'),
      )
      .map(inspectBackgroundJob),
  };
}

async function sessionJobHoldOp(
  params: SessionContracts['job.hold'][0],
): Promise<SessionContracts['job.hold'][1]> {
  const { holdBackgroundJob } = await import('@cleocode/core/sessions/background-jobs.js');
  return {
    id: params.id,
    restartHold: await holdBackgroundJob(getProjectRoot(), params.id, params.reason),
  };
}

async function sessionJobReleaseOp(
  params: SessionContracts['job.release'][0],
): Promise<SessionContracts['job.release'][1]> {
  const { releaseBackgroundJob } = await import('@cleocode/core/sessions/background-jobs.js');
  return releaseBackgroundJob(getProjectRoot(), params.id, params.holdId);
}

async function sessionDirectiveListOp(
  params: SessionContracts['directive.list'][0],
): Promise<SessionContracts['directive.list'][1]> {
  const { listStandingInstructions } = await import('@cleocode/core/store/lead-directives.js');
  return listStandingInstructions(getProjectRoot(), params.taskId);
}

async function sessionDirectiveAddOp(
  params: SessionContracts['directive.add'][0],
): Promise<SessionContracts['directive.add'][1]> {
  const { addLeadDirective } = await import('@cleocode/core/store/lead-directives.js');
  return addLeadDirective(getProjectRoot(), params);
}

async function sessionDirectiveReplaceOp(
  params: SessionContracts['directive.replace'][0],
): Promise<SessionContracts['directive.replace'][1]> {
  const { replaceLeadDirective } = await import('@cleocode/core/store/lead-directives.js');
  return replaceLeadDirective(getProjectRoot(), params);
}

async function sessionDirectiveRetireOp(
  params: SessionContracts['directive.retire'][0],
): Promise<SessionContracts['directive.retire'][1]> {
  const { retireLeadDirective } = await import('@cleocode/core/store/lead-directives.js');
  return retireLeadDirective(getProjectRoot(), params);
}

const coreOps = {
  'directive.list': sessionDirectiveListOp,
  'directive.add': sessionDirectiveAddOp,
  'directive.replace': sessionDirectiveReplaceOp,
  'directive.retire': sessionDirectiveRetireOp,
  'job.list': sessionJobListOp,
  'job.hold': sessionJobHoldOp,
  'job.release': sessionJobReleaseOp,
  status: sessionStatusOp,
  list: sessionListOp,
  show: sessionShowOp,
  find: sessionFindOp,
  'decision.log': sessionDecisionLogOp,
  'context.drift': sessionContextDriftOp,
  'handoff.show': sessionHandoffShowOp,
  board: sessionBoardOp,
  'briefing.show': sessionBriefingShowOp,
  start: sessionStartOp,
  end: sessionEndOp,
  resume: sessionResumeOp,
  suspend: sessionSuspendOp,
  gc: sessionGcOp,
  'record.decision': sessionRecordDecisionOp,
  'record.assumption': sessionRecordAssumptionOp,
  lint: sessionLintOp,
  // T9975 — per-agent session isolation
  adopt: sessionAdoptOp,
} as const;

type SessionOps = OpsFromCore<typeof coreOps>;

// ---------------------------------------------------------------------------
// Typed inner handler (Wave D · T975)
//
// The typed handler holds all per-op logic with fully-narrowed params.
// The outer DomainHandler class delegates to it so the registry sees the
// expected query/mutate interface while every param access is type-safe.
// ---------------------------------------------------------------------------

const _sessionTypedHandler = defineTypedHandler<SessionOps>('session', {
  'directive.list': async (params) =>
    lafsSuccess(await coreOps['directive.list'](params), 'directive.list'),
  'directive.add': async (params) =>
    lafsSuccess(await coreOps['directive.add'](params), 'directive.add'),
  'directive.replace': async (params) =>
    lafsSuccess(await coreOps['directive.replace'](params), 'directive.replace'),
  'directive.retire': async (params) =>
    lafsSuccess(await coreOps['directive.retire'](params), 'directive.retire'),
  'job.list': async (params) => lafsSuccess(await coreOps['job.list'](params), 'job.list'),
  'job.hold': async (params) => lafsSuccess(await coreOps['job.hold'](params), 'job.hold'),
  'job.release': async (params) => lafsSuccess(await coreOps['job.release'](params), 'job.release'),
  // -------------------------------------------------------------------------
  // Query ops
  // -------------------------------------------------------------------------

  // Engine guarantees data on success; fallback mirrors empty-state shape.
  // overrideCount included per T1501 / P0-5.
  status: async (params: SessionOps['status'][0]) =>
    wrapCoreResult(await coreOps.status(params), 'status', {
      hasActiveSession: false as const,
      session: null,
      taskWork: null,
      overrideCount: 0,
    }),

  list: async (params: SessionOps['list'][0]) => wrapCoreResult(await coreOps.list(params), 'list'),

  // session.show absorbs debrief.show via include param (T5615)
  show: async (params: SessionOps['show'][0]) => {
    if (!params.sessionId) {
      return lafsError('E_INVALID_INPUT', 'sessionId is required', 'show');
    }
    const result = await coreOps.show(params);
    if (!result.success) {
      return lafsError(
        String(result.error?.code ?? 'E_INTERNAL'),
        result.error?.message ?? 'Unknown error',
        'show',
        // T14856: keep the typed error's next step (e.g. the E_HEAP_PRESSURE archive fix).
        result.error?.fix,
        result.error?.details as Record<string, unknown> | undefined,
      );
    }
    // Non-debrief path: require data. Debrief returns opaque shape — no null check needed.
    if (params.include !== 'debrief' && !result.data) {
      return lafsError('E_NOT_FOUND', `Session ${params.sessionId} not found`, 'show');
    }
    return lafsSuccess(result.data, 'show');
  },

  find: async (params: SessionOps['find'][0]) => {
    const result = await coreOps.find(params);
    // Core returns an array; wrap in the expected {sessions:[]} envelope shape.
    if (!result.success) {
      return lafsError(
        String(result.error?.code ?? 'E_INTERNAL'),
        result.error?.message ?? 'Unknown error',
        'find',
        // T14856: keep the typed error's next step (e.g. the E_HEAP_PRESSURE archive fix).
        result.error?.fix,
        result.error?.details as Record<string, unknown> | undefined,
      );
    }
    return lafsSuccess({ sessions: result.data ?? [] }, 'find');
  },

  'decision.log': async (params: SessionOps['decision.log'][0]) =>
    wrapCoreResult(await coreOps['decision.log'](params), 'decision.log', []),

  'context.drift': async (params: SessionOps['context.drift'][0]) => {
    const result = await coreOps['context.drift'](params);
    if (result.success && !result.data) {
      return lafsError('E_INTERNAL', 'context.drift returned no data', 'context.drift');
    }
    return wrapCoreResult(result, 'context.drift');
  },

  'handoff.show': async (params: SessionOps['handoff.show'][0]) =>
    wrapCoreResult(await coreOps['handoff.show'](params), 'handoff.show', null),

  board: async (params: SessionOps['board'][0]) =>
    wrapCoreResult<Extract<SessionOps['board'][1], { success: true }>['data']>(
      await coreOps.board(params),
      'board',
    ),

  'briefing.show': async (params: SessionOps['briefing.show'][0]) =>
    wrapCoreResult(await coreOps['briefing.show'](params), 'briefing.show'),

  // -------------------------------------------------------------------------
  // Mutate ops
  // -------------------------------------------------------------------------

  // SSoT-EXEMPT: storeOwnerAuthToken (DB side-effect requiring post-create sessionId),
  // bindSession (process-scoped context, requires scope-string parsing) — ADR-058
  start: async (params: SessionOps['start'][0]) => {
    const projectRoot = getProjectRoot();
    // T14864: scope defaults to global in the engine; nothing is required here.
    const result = await coreOps.start(params);

    if (!result.success) {
      return lafsError(
        String(result.error?.code ?? 'E_INTERNAL'),
        result.error?.message ?? 'Unknown error',
        'start',
        // T15649: the conflict's fix names the resume or replace commands.
        result.error?.fix,
        result.error?.details as Record<string, unknown> | undefined,
      );
    }
    if (!result.data) {
      return lafsError('E_INTERNAL', 'sessionStart returned no data', 'start');
    }

    const sessionData = result.data;
    const sessionId = sessionData.id;

    // T1118 L4a — If an ownerAuthToken was provided, store it in sessions.owner_auth_token.
    if (params.ownerAuthToken) {
      try {
        await storeSessionOwnerAuthToken(projectRoot, sessionId, params.ownerAuthToken);
      } catch (err) {
        // Non-fatal — session was created, token store failed
        getLogger('domain:session').warn(
          { sessionId, err },
          'Failed to store owner_auth_token — override auth will not be available',
        );
      }
    }

    // Enrich with sessionId alias for easy extraction
    // Use Object.assign to add the alias without violating Session type
    Object.assign(sessionData, { sessionId });

    // T4959: Bind session to process-scoped context
    try {
      const scopeParts = (params.scope?.trim() ? params.scope.trim() : 'global').split(':');
      bindSession({
        sessionId,
        scope: {
          type: scopeParts[0] ?? 'global',
          epicId: scopeParts[1],
        },
        gradeMode: params.grade ?? false,
      });
    } catch {
      // Already bound — log and continue (session was still created)
      getLogger('domain:session').warn(
        { sessionId },
        'Session context already bound, skipping bindSession',
      );
    }

    return lafsSuccess(sessionData, 'start');
  },

  end: async (params: SessionOps['end'][0]) => {
    const projectRoot = getProjectRoot();
    // T14708: bulk-end stale sessions. Not the caller's own session end, so
    // none of the unbind or bridge work below applies.
    if (params.stale !== undefined) {
      return wrapCoreResult(
        await sessionEndStale(projectRoot, { stale: params.stale, apply: params.apply === true }),
        'end',
      );
    }
    if (params.continuation) {
      const { continuationInputError } = await import('@cleocode/core/sessions/handoff.js');
      const problem = continuationInputError(params.continuation);
      if (problem) {
        return lafsError(
          // @sync-invariant none:input-shape Refuse before session end releases the writer's claims.
          'E_VALIDATION',
          problem,
          'end',
          'The session is still open. Keep full instructions in task notes and pass their task IDs with --ref.',
        );
      }
    }
    // T15648: core saves, releases, commits and reads back. An error names the failed step.
    const result = await coreOps.end(params);
    if (result.success) {
      // T4959: Unbind session from process-scoped context
      unbindSession();
      // Refresh the memory bridge AFTER all session end work completes (T546).
      try {
        const { refreshMemoryBridge } = await import('@cleocode/core/memory/memory-bridge.js');
        await refreshMemoryBridge(projectRoot);
      } catch {
        // Best-effort: never block session end on bridge refresh failure
      }
    }
    return wrapCoreResult(result, 'end');
  },

  resume: async (params: SessionOps['resume'][0]) => {
    if (!params.sessionId) {
      return lafsError('E_INVALID_INPUT', 'sessionId is required', 'resume');
    }
    const result = await coreOps.resume(params);
    if (result.success && !result.data) {
      return lafsError('E_NOT_FOUND', `Session ${params.sessionId} not found`, 'resume');
    }
    if (result.success && result.data) {
      const { registeredJobRecovery } = await import('@cleocode/core/sessions/background-jobs.js');
      const warnings: string[] = [];
      const { registeredJobs, stoppedJobs } = await registeredJobRecovery(
        getProjectRoot(),
        warnings,
      );
      return lafsSuccess(
        {
          ...result.data,
          goneBackgroundJobs: stoppedJobs,
          ...(registeredJobs && { registeredJobs }),
          ...(warnings.length && { backgroundJobsWarning: warnings[0] }),
        },
        'resume',
      );
    }
    return wrapCoreResult(result, 'resume');
  },

  suspend: async (params: SessionOps['suspend'][0]) => {
    if (!params.sessionId) {
      return lafsError('E_INVALID_INPUT', 'sessionId is required', 'suspend');
    }
    const result = await coreOps.suspend(params);
    if (result.success && !result.data) {
      return lafsError('E_NOT_FOUND', `Session ${params.sessionId} not found`, 'suspend');
    }
    return wrapCoreResult(result, 'suspend');
  },

  // Engine guarantees data on success; fallback for safety.
  gc: async (params: SessionOps['gc'][0]) =>
    wrapCoreResult(await coreOps.gc(params), 'gc', { orphaned: [], removed: [] }),

  'record.decision': async (params: SessionOps['record.decision'][0]) => {
    const result = await coreOps['record.decision'](params);
    if (result.success && !result.data) {
      return lafsError('E_INTERNAL', 'record.decision returned no data', 'record.decision');
    }
    return wrapCoreResult(result, 'record.decision');
  },

  'record.assumption': async (params: SessionOps['record.assumption'][0]) => {
    const result = await coreOps['record.assumption'](params);
    if (result.success && !result.data) {
      return lafsError('E_INTERNAL', 'record.assumption returned no data', 'record.assumption');
    }
    return wrapCoreResult(result, 'record.assumption');
  },

  // T9797 — agent-accountability harness. Returns a LAFS envelope whose
  // `data` is a SessionLintResult; `error` is set on E_INVALID_INPUT
  // (missing transcript) or E_CANON_INVALID (malformed canon.yml).
  lint: async (params: SessionOps['lint'][0]) => {
    const result = await coreOps.lint(params);
    if (!result.success) {
      return lafsError(
        String(result.error?.code ?? 'E_INTERNAL'),
        result.error?.message ?? 'Unknown error',
        'lint',
      );
    }
    if (!result.data) {
      return lafsError('E_INTERNAL', 'session.lint returned no data', 'lint');
    }
    return lafsSuccess(result.data, 'lint');
  },

  // T9975 — per-agent session isolation: adopt rebinds env to a specific session.
  adopt: async (params: SessionOps['adopt'][0]) => {
    if (!params.sessionId) {
      return lafsError('E_INVALID_INPUT', 'sessionId is required', 'adopt');
    }
    const result = await coreOps.adopt(params);
    if (!result.success) {
      return lafsError(
        String(result.error?.code ?? 'E_INTERNAL'),
        result.error?.message ?? 'Unknown error',
        'adopt',
        // T14856: keep the typed error's next step (e.g. the E_HEAP_PRESSURE archive fix).
        result.error?.fix,
        result.error?.details as Record<string, unknown> | undefined,
      );
    }
    if (!result.data) {
      return lafsError('E_INTERNAL', 'session.adopt returned no data', 'adopt');
    }
    return lafsSuccess(result.data, 'adopt');
  },
});

// ---------------------------------------------------------------------------
// Op sets — validated before dispatch to prevent unsupported-op errors
// ---------------------------------------------------------------------------

const QUERY_OPS = new Set<string>([
  'status',
  'list',
  'show',
  'find',
  'decision.log',
  'context.drift',
  'handoff.show',
  'briefing.show',
  'board',
  'job.list',
  'directive.list',
  'lint',
]);

const MUTATE_OPS = new Set<string>([
  'job.hold',
  'job.release',
  'directive.add',
  'directive.replace',
  'directive.retire',
  'start',
  'end',
  'resume',
  'suspend',
  'gc',
  'record.decision',
  'record.assumption',
  // T9975 — per-agent session isolation
  'adopt',
]);

// ---------------------------------------------------------------------------
// SessionHandler — DomainHandler-compatible wrapper for the registry
// ---------------------------------------------------------------------------

/**
 * Domain handler for the `session` domain.
 *
 * Delegates all per-op logic to the typed inner handler
 * `_sessionTypedHandler` (a `TypedDomainHandler<SessionOps>`). This
 * satisfies the registry's `DomainHandler` interface while keeping every
 * param access fully type-safe via the T975 Wave D adapter.
 */
export class SessionHandler implements DomainHandler {
  // -----------------------------------------------------------------------
  // Query
  // -----------------------------------------------------------------------

  /**
   * Execute a read-only session query operation.
   *
   * @param operation - The session query op name (e.g. 'status', 'list').
   * @param params - Raw params from the dispatcher (narrowed internally).
   * @param source - Caller transport supplied by the dispatcher.
   */
  async query(
    operation: string,
    params?: Record<string, unknown>,
    source?: GatewaySource,
  ): Promise<DispatchResponse> {
    const startTime = Date.now();

    if (!QUERY_OPS.has(operation)) {
      return unsupportedOp('query', 'session', operation, startTime);
    }

    try {
      // operation is validated above — cast to the typed key is safe.
      // This is the single documented trust boundary: the registry guarantees
      // `operation` is a valid session query op name at this point.
      const envelope = await typedDispatch(
        _sessionTypedHandler,
        operation as keyof SessionOps & string,
        params ?? {},
      );
      const response = wrapResult(
        envelopeToEngineResult(envelope),
        'query',
        'session',
        operation,
        startTime,
      );
      if (response.success && operation === 'board' && (params?.lead || params?.resume)) {
        const cursor = params.cursor;
        // Detail pages add no new recovery decision. Rechecks still need fresh Git evidence.
        if (
          typeof cursor === 'string' &&
          /^(tasks$|workers$|heads\.|holds\.|decisions\.)/.test(cursor)
        )
          return response;
        // Scan after the board. A large synchronous read can exhaust Git's deadline (T16024).
        const { warnUnsavedWork } = await import('@cleocode/core/sessions/lead-checkpoint.js');
        if (source === 'cli') await warnUnsavedWork(getProjectRoot());
        else
          await warnUnsavedWork(getProjectRoot(), (warning) => {
            response.meta.warnings = [warning];
          });
      }
      return response;
    } catch (error) {
      getLogger('domain:session').error(
        { gateway: 'query', domain: 'session', operation, err: error },
        error instanceof Error ? error.message : String(error),
      );
      return handleErrorResult('query', 'session', operation, error, startTime);
    }
  }

  // -----------------------------------------------------------------------
  // Mutate
  // -----------------------------------------------------------------------

  /**
   * Execute a state-modifying session mutation operation.
   *
   * @param operation - The session mutate op name (e.g. 'start', 'end').
   * @param params - Raw params from the dispatcher (narrowed internally).
   */
  async mutate(operation: string, params?: Record<string, unknown>): Promise<DispatchResponse> {
    const startTime = Date.now();

    if (!MUTATE_OPS.has(operation)) {
      return unsupportedOp('mutate', 'session', operation, startTime);
    }

    try {
      // operation is validated above — cast to the typed key is safe.
      // This is the single documented trust boundary: the registry guarantees
      // `operation` is a valid session mutate op name at this point.
      const envelope = await typedDispatch(
        _sessionTypedHandler,
        operation as keyof SessionOps & string,
        params ?? {},
      );
      return wrapResult(
        envelopeToEngineResult(envelope),
        'mutate',
        'session',
        operation,
        startTime,
      );
    } catch (error) {
      getLogger('domain:session').error(
        { gateway: 'mutate', domain: 'session', operation, err: error },
        error instanceof Error ? error.message : String(error),
      );
      return handleErrorResult('mutate', 'session', operation, error, startTime);
    }
  }

  // -----------------------------------------------------------------------
  // Supported operations
  // -----------------------------------------------------------------------

  /** Declared operations for introspection and validation. */
  getSupportedOperations(): { query: string[]; mutate: string[] } {
    return { query: [...QUERY_OPS], mutate: [...MUTATE_OPS] };
  }
}

// ---------------------------------------------------------------------------
// T1118 L4a — Owner auth token storage helper
// ---------------------------------------------------------------------------

/**
 * Store an owner-auth HMAC token against a session row — the owner mark
 * that `CLEO_OWNER_OVERRIDE` requires (T13790). Delegates to core.
 *
 * @param projectRoot - Absolute project root path.
 * @param sessionId - Session ID to update.
 * @param token - HMAC token to store.
 *
 * @task T1118
 * @task T1123
 * @task T13790
 */
async function storeSessionOwnerAuthToken(
  projectRoot: string,
  sessionId: string,
  token: string,
): Promise<void> {
  const { setSessionOwnerAuthToken } = await import('@cleocode/core/internal');
  await setSessionOwnerAuthToken(sessionId, token, projectRoot);
}
