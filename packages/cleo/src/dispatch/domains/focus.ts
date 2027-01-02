/**
 * Focus Domain Handler (Dispatch Layer)
 *
 * Implements `cleo focus <id>` — a single-envelope orientation call that
 * replaces the 8-call pattern:
 *   1. tasks.show              → identity + scope + blockers
 *   2. tasks.saga.members/rollup → members (saga only), via taskRelates
 *   3. orchestrate.ready       → readyWave (epic / task with parent epic)
 *   4. docs store              → attachedDocs, plans
 *   5. memory.find             → brainContext (scope-filtered, ≤ 3 each)
 *   6. git log --grep          → recentActivity (last 5 commits)
 *
 * All sub-calls run in parallel where possible via `Promise.allSettled`.
 * Auxiliary failures preserve usable fields and appear separately in sourceDiagnostics.
 *
 * Token budget: ≤ 1 500 tokens for typical task orientation.
 *
 * @task T9973
 * @epic T9964 E-ORIENT-V2
 */

import { execSync } from 'node:child_process';
import type { EngineFailure, KnowledgeDiagnostic, PlanChange } from '@cleocode/contracts';
import type {
  FocusAttachedDoc,
  FocusBlocker,
  FocusBrainContext,
  FocusIdentity,
  FocusReadyTask,
  FocusRecentCommit,
  FocusSagaMember,
  FocusShowResult,
} from '@cleocode/contracts/operations/focus';
import type { MemoryCompactHit } from '@cleocode/contracts/operations/memory';
import type { TaskRunbook } from '@cleocode/contracts/operations/tasks';
import type { OpenPlans } from '@cleocode/contracts/resume';
import { runKnowledgeDoctor } from '@cleocode/core/doctor/knowledge';
import {
  compactKnowledgeCoverage,
  compactKnowledgeHealth,
} from '@cleocode/core/doctor/knowledge-summary';
import { buildAttentionDigest } from '@cleocode/core/memory/attention';
import { memoryFind } from '@cleocode/core/memory/engine-compat';
import { orchestrateReady } from '@cleocode/core/orchestrate/query-ops';
import { getProjectRoot } from '@cleocode/core/project-scope';
import { isSagaType } from '@cleocode/core/sagas/is-saga-type';
import { createAttachmentStore } from '@cleocode/core/store/attachment-store';
import { isReadinessDependencySatisfied } from '@cleocode/core/tasks/dependency-check';
import { taskRelates } from '@cleocode/core/tasks/engine-wrap';
import { taskShow } from '@cleocode/core/tasks/show';
import { lafsSuccess } from '../adapters/typed.js';
import type { DispatchResponse, DomainHandler } from '../types.js';
import { handleErrorResult, unsupportedOp } from './_base.js';
import { dispatchMeta } from './_meta.js';

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Estimate the token weight of a value using the ~4 chars-per-token heuristic.
 *
 * @param value - Any serialisable value.
 *
 * @internal
 */
function roughTokenCount(value: unknown): number {
  try {
    return Math.ceil(JSON.stringify(value).length / 4);
  } catch {
    return 0;
  }
}

/** Notes carried by the focus envelope: the newest five, as `cleo show` renders (T15044). */
const FOCUS_RECENT_NOTES = 5;

/** Pattern for a valid CLEO task ID (`T####`). */
const TASK_ID_RE = /^T\d+$/i;

/**
 * Fetch up to 5 recent git commits mentioning `taskId` via `git log --grep`.
 *
 * Returns an empty array on any git failure so the envelope is never blocked.
 *
 * @param taskId      - Task ID to grep for in commit messages.
 * @param projectRoot - Absolute project root (must be a git repo root).
 *
 * @internal
 */
function fetchRecentActivity(
  taskId: string,
  projectRoot: string,
  diagnostics: Record<string, KnowledgeDiagnostic>,
): FocusRecentCommit[] {
  try {
    const raw = execSync(`git log --grep="${taskId}" --pretty=format:"%H\t%s\t%aI" -n 5`, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: projectRoot,
    });
    return raw
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const parts = line.split('\t');
        return {
          commitSha: parts[0] ?? '',
          message: parts[1] ?? '',
          date: parts[2] ?? '',
        };
      })
      .filter((c) => c.commitSha !== '');
  } catch (error) {
    diagnostics['git'] = { status: 'failed', reasons: [String(error)], evidence: [] };
    return [];
  }
}

/**
 * The underlying error of a failed engine result, as one diagnostic reason
 * (T12590): its code, message and fix hint, so a failed source says why.
 *
 * @param result - A failed engine result.
 * @returns `"<code>: <message> (fix: <hint>)"`.
 *
 * @internal
 */
function describeEngineFailure(result: EngineFailure): string {
  const { code, message, fix } = result.error;
  return `${code}: ${message}${fix ? ` (fix: ${fix})` : ''}`;
}

/**
 * Collect task-scoped attachment entries from the docs store.
 *
 * Returns `[]` on failure and records failed source diagnostics.
 *
 * @param projectRoot - Absolute project root.
 * @param taskId      - Owner task ID.
 *
 * @internal
 */
async function fetchAttachedDocs(
  projectRoot: string,
  taskId: string,
  diagnostics: Record<string, KnowledgeDiagnostic>,
): Promise<FocusAttachedDoc[]> {
  try {
    const store = createAttachmentStore();
    const metas = await store.listByOwner('task', taskId, projectRoot);
    const entries: FocusAttachedDoc[] = [];
    for (const meta of metas) {
      const extras = await store.getExtras(meta.id, projectRoot);
      entries.push({
        attachmentId: meta.id,
        kind: meta.attachment.kind,
        ...(extras?.slug != null ? { slug: extras.slug } : {}),
        ...(extras?.type != null ? { type: extras.type } : {}),
      });
    }
    return entries;
  } catch (error) {
    diagnostics['docs'] = { status: 'failed', reasons: [String(error)], evidence: [] };
    return [];
  }
}

/**
 * Read the task's runbook (T15039) when one of its attached docs is one.
 *
 * @param projectRoot - Absolute project root.
 * @param taskId - The focused task.
 * @param docs - The task's attached docs.
 * @param diagnostics - Source diagnostics; a failed read is recorded as `runbook`.
 *
 * @internal
 */
async function fetchRunbook(
  projectRoot: string,
  taskId: string,
  docs: readonly FocusAttachedDoc[] | undefined,
  diagnostics: Record<string, KnowledgeDiagnostic>,
): Promise<TaskRunbook | null> {
  if (!docs?.some((doc) => doc.type === 'runbook')) return null;
  try {
    const { readTaskRunbook } = await import('@cleocode/core/docs/runbook');
    return await readTaskRunbook(projectRoot, taskId);
  } catch (error) {
    diagnostics['runbook'] = { status: 'failed', reasons: [String(error)], evidence: [] };
    return null;
  }
}

/**
 * Read the focused task's current plans (T16615).
 *
 * @param projectRoot - Absolute project root.
 * @param taskId - The focused task.
 * @param diagnostics - Source diagnostics; a failed read is recorded as `plans`.
 *
 * @internal
 */
async function fetchPlans(
  projectRoot: string,
  taskId: string,
  diagnostics: Record<string, KnowledgeDiagnostic>,
): Promise<OpenPlans | undefined> {
  try {
    const { readOpenPlans } = await import('@cleocode/core/docs/open-plans');
    return await readOpenPlans(projectRoot, taskId);
  } catch (error) {
    diagnostics['plans'] = { status: 'failed', reasons: [String(error)], evidence: [] };
    return undefined;
  }
}

/** Whether the task's plan was edited after its running goal started (T16617). */
async function fetchPlanChange(
  projectRoot: string,
  taskId: string,
  diagnostics: Record<string, KnowledgeDiagnostic>,
): Promise<PlanChange | null> {
  try {
    const { taskPlanChange } = await import('@cleocode/core/plan/change');
    return await taskPlanChange(projectRoot, taskId);
  } catch (error) {
    diagnostics['planChange'] = { status: 'failed', reasons: [String(error)], evidence: [] };
    return null;
  }
}

/**
 * Fetch scope-filtered brain context — up to 3 entries per category.
 *
 * Queries observations, decisions, and learnings in parallel, each scoped
 * to the task ID query. Returns `undefined` on complete failure so the
 * envelope field is omitted cleanly.
 *
 * @param taskId - Task ID to use as the search query.
 *
 * @internal
 */
async function fetchBrainContext(
  taskId: string,
  diagnostics: Record<string, KnowledgeDiagnostic>,
): Promise<FocusBrainContext | undefined> {
  try {
    const [obsResult, decResult, lrnResult] = await Promise.allSettled([
      memoryFind({ query: taskId, limit: 3, tables: ['observations'] }),
      memoryFind({ query: taskId, limit: 3, tables: ['decisions'] }),
      memoryFind({ query: taskId, limit: 3, tables: ['learnings'] }),
    ]);

    const failures: string[] = [];
    const fail = (table: string, cause: string): MemoryCompactHit[] => {
      // T12590: a failed diagnostic names its cause, never just that it failed.
      failures.push(`${table}: ${cause}`);
      diagnostics['memory'] = {
        status: 'failed',
        reasons: ['One or more scoped memory retrievals failed.', ...failures],
        evidence: [],
      };
      return [];
    };
    const toHits = (
      table: string,
      r: PromiseSettledResult<Awaited<ReturnType<typeof memoryFind>>>,
    ): MemoryCompactHit[] => {
      if (r.status === 'rejected') return fail(table, String(r.reason));
      if (!r.value.success) return fail(table, describeEngineFailure(r.value));
      const data = r.value.data as { results?: MemoryCompactHit[] } | undefined;
      return (data?.results ?? []).slice(0, 3);
    };

    return {
      observations: toHits('observations', obsResult),
      learnings: toHits('learnings', lrnResult),
      decisions: toHits('decisions', decResult),
    };
  } catch (error) {
    diagnostics['memory'] = { status: 'failed', reasons: [String(error)], evidence: [] };
    return undefined;
  }
}

/**
 * Build the Tier-2 attention digest for the focus envelope (T11374).
 *
 * Best-effort: returns `undefined` on any failure (the buffer may be empty or
 * unavailable) so the envelope is never blocked. The digest is produced by the
 * core MVI primitive `buildAttentionDigest`, which returns `null` (→ `undefined`
 * here) when there are zero open items — the empty-attention contract.
 *
 * @param projectRoot - Absolute project root.
 * @returns The attention MVI digest, or `undefined` when empty/unavailable.
 *
 * @internal
 */
async function fetchAttentionDigest(
  projectRoot: string,
  diagnostics: Record<string, KnowledgeDiagnostic>,
): Promise<FocusShowResult['attentionDigest'] | undefined> {
  try {
    const digest = await buildAttentionDigest(projectRoot);
    return digest ?? undefined;
  } catch (error) {
    diagnostics['attention'] = { status: 'failed', reasons: [String(error)], evidence: [] };
    return undefined;
  }
}

/**
 * Resolve Saga member Epics with titles and statuses using `taskRelates`.
 *
 * @param projectRoot - Absolute project root.
 * @param sagaId      - Saga identifier.
 *
 * @internal
 */
async function fetchSagaMembersWithTitles(
  projectRoot: string,
  sagaId: string,
  diagnostics: Record<string, KnowledgeDiagnostic>,
): Promise<FocusSagaMember[]> {
  try {
    const relResult = await taskRelates(projectRoot, sagaId);
    if (!relResult.success) {
      diagnostics['saga'] = {
        status: 'failed',
        reasons: ['Saga relationship retrieval failed.'],
        evidence: [],
      };
      return [];
    }

    const memberIds = (relResult.data?.relations ?? [])
      .filter((r) => r.type === 'groups')
      .map((r) => r.taskId);

    if (memberIds.length === 0) return [];

    const showResults = await Promise.allSettled(
      memberIds.map((epicId) => taskShow(projectRoot, epicId)),
    );

    return showResults
      .map((r, i) => {
        const epicId = memberIds[i] ?? '';
        if (r.status !== 'fulfilled' || !r.value.success) {
          diagnostics['saga'] = {
            status: 'failed',
            reasons: ['One or more saga member records could not be loaded.'],
            evidence: [],
          };
          return { epicId, title: epicId, status: 'unknown' };
        }
        const t = r.value.data!.task;
        return { epicId: t.id, title: t.title, status: t.status };
      })
      .filter((m) => m.epicId !== '');
  } catch (error) {
    diagnostics['saga'] = { status: 'failed', reasons: [String(error)], evidence: [] };
    return [];
  }
}

// ---------------------------------------------------------------------------
// Core aggregator
// ---------------------------------------------------------------------------

/** Opaque error shape returned when the target entity cannot be loaded. */
interface FocusError {
  error: { code: string; message: string };
}

/**
 * Build the focus envelope for a given task, epic, or saga ID.
 *
 * @param id          - Task / Epic / Saga identifier.
 * @param projectRoot - Absolute project root.
 *
 * @internal
 */
async function buildFocusEnvelope(
  id: string,
  projectRoot: string,
): Promise<FocusShowResult | FocusError> {
  // ── 1. Core task record ───────────────────────────────────────────────────
  const showResult = await taskShow(projectRoot, id);
  if (!showResult.success) {
    return {
      error: {
        code: showResult.error?.code?.toString() ?? 'E_NOT_FOUND',
        message: showResult.error?.message ?? `Task not found: ${id}`,
      },
    };
  }

  const knowledge = await runKnowledgeDoctor(projectRoot, { budgetMs: 2000 });
  const sourceDiagnostics: Record<string, KnowledgeDiagnostic> = {};
  const task = showResult.data!.task;

  // ── 2. Determine entity tier ──────────────────────────────────────────────
  // T10638 (E10.W5): saga detected via type='saga' (isSagaType) only.
  const isSaga = isSagaType(task);
  const isEpic = task.type === 'epic' && !isSaga;
  const entityType = isSaga ? 'saga' : isEpic ? 'epic' : 'task';

  // ── 3. Identity ───────────────────────────────────────────────────────────
  const identity: FocusIdentity = {
    id: task.id,
    title: task.title,
    type: entityType,
    status: task.status,
    ...(task.parentId != null ? { parentId: task.parentId } : {}),
  };

  // ── 4. Scope ──────────────────────────────────────────────────────────────
  const scope: { sagaId?: string; epicId?: string; taskId?: string } = {};
  if (entityType === 'task') {
    scope.taskId = task.id;
    if (task.parentId) scope.epicId = task.parentId;
  } else if (entityType === 'epic') {
    scope.epicId = task.id;
  } else {
    scope.sagaId = task.id;
  }

  // ── 5. Blockers (sequential — N is typically small) ───────────────────────
  const blockers: FocusBlocker[] = [];

  // Honour explicit `blockedBy` first
  const explicitBlockers: string[] = Array.isArray(task.blockedBy)
    ? (task.blockedBy as string[])
    : [];

  // Fall back to unresolved `depends` entries
  const unresolvedDepends: string[] = [];
  if (explicitBlockers.length === 0 && Array.isArray(task.depends)) {
    for (const depId of task.depends as string[]) {
      const dRes = await taskShow(projectRoot, depId).catch(() => null);
      if (!dRes?.success)
        sourceDiagnostics['dependencies'] = {
          status: 'failed',
          reasons: ['A dependency record could not be assessed.'],
          evidence: [],
        };
      const dependency = dRes?.success ? dRes.data?.task : undefined;
      if (!isReadinessDependencySatisfied(dependency?.status)) {
        unresolvedDepends.push(depId);
        blockers.push({
          id: depId,
          title: dependency?.title ?? 'Unknown task',
          reason: dependency
            ? `dependency not resolved (status: ${dependency.status})`
            : 'dependency readiness could not be assessed',
        });
      }
    }
  }

  if (explicitBlockers.length > 0) {
    await Promise.allSettled(
      explicitBlockers.map(async (bid) => {
        const bRes = await taskShow(projectRoot, bid).catch(() => null);
        if (!bRes?.success)
          sourceDiagnostics['blockers'] = {
            status: 'failed',
            reasons: ['A blocker record could not be assessed.'],
            evidence: [],
          };
        blockers.push({
          id: bid,
          title: bRes?.success ? (bRes.data?.task.title ?? bid) : bid,
          reason: bRes?.success ? (bRes.data?.task.status ?? 'unknown') : 'unknown',
        });
      }),
    );
  }

  // ── 6. Parent epic for ready wave ─────────────────────────────────────────
  const epicIdForReady =
    entityType === 'epic'
      ? task.id
      : entityType === 'task' && task.parentId
        ? task.parentId
        : undefined;

  // ── 7. Parallel sub-calls ─────────────────────────────────────────────────
  const [sagaMembersResult, readyResult, docsResult, brainResult, attentionResult] =
    await Promise.allSettled([
      isSaga
        ? fetchSagaMembersWithTitles(projectRoot, id, sourceDiagnostics)
        : Promise.resolve(undefined as FocusSagaMember[] | undefined),

      epicIdForReady && TASK_ID_RE.test(epicIdForReady)
        ? orchestrateReady(epicIdForReady, projectRoot)
        : Promise.resolve(null),

      fetchAttachedDocs(projectRoot, id, sourceDiagnostics),

      fetchBrainContext(id, sourceDiagnostics),

      // T11374: Tier-2 attention digest for the calling agent's resolved scope.
      fetchAttentionDigest(projectRoot, sourceDiagnostics),
    ]);

  // ── 8. Recent git activity (sync, cheap) ──────────────────────────────────
  const recentActivity = fetchRecentActivity(id, projectRoot, sourceDiagnostics);

  // ── 9. Assemble result ────────────────────────────────────────────────────
  const recentNotes = (task.notes ?? []).slice(-FOCUS_RECENT_NOTES);

  const members: FocusSagaMember[] | undefined =
    sagaMembersResult.status === 'fulfilled' && sagaMembersResult.value != null
      ? sagaMembersResult.value
      : undefined;

  let readyWave: FocusReadyTask[] | undefined;
  if (readyResult.status === 'fulfilled' && readyResult.value?.success) {
    const rData = readyResult.value.data as
      | { readyTasks?: Array<{ id: string; title: string; priority: string; depends: string[] }> }
      | undefined;
    const rTasks = rData?.readyTasks ?? [];
    if (rTasks.length > 0) {
      readyWave = rTasks.map((t) => ({
        id: t.id,
        title: t.title,
        priority: t.priority,
        depends: t.depends,
      }));
    }
  }

  const attachedDocs: FocusAttachedDoc[] | undefined =
    docsResult.status === 'fulfilled' && docsResult.value.length > 0 ? docsResult.value : undefined;

  const brainContext: FocusBrainContext | undefined =
    brainResult.status === 'fulfilled' ? brainResult.value : undefined;

  const attentionDigest: FocusShowResult['attentionDigest'] | undefined =
    attentionResult.status === 'fulfilled' ? attentionResult.value : undefined;

  for (const [name, result] of Object.entries({
    saga: sagaMembersResult,
    ready: readyResult,
    docs: docsResult,
    memory: brainResult,
    attention: attentionResult,
  })) {
    if (result.status === 'rejected')
      sourceDiagnostics[name] = {
        status: 'failed',
        reasons: [String(result.reason)],
        evidence: [],
      };
  }
  if (readyResult.status === 'fulfilled' && readyResult.value?.success === false) {
    sourceDiagnostics['ready'] = {
      status: 'failed',
      reasons: ['Ready-wave assessment failed.', describeEngineFailure(readyResult.value)],
      evidence: [],
    };
  }
  const runbook = await fetchRunbook(projectRoot, id, attachedDocs, sourceDiagnostics);
  const plans = attachedDocs?.some((doc) => doc.type === 'plan')
    ? await fetchPlans(projectRoot, id, sourceDiagnostics)
    : undefined;
  // Also without a plan of its own: the plan can be on the epic above.
  const planChange = await fetchPlanChange(projectRoot, id, sourceDiagnostics);
  const envelope: FocusShowResult = {
    identity,
    scope,
    // Early in the envelope: the token budget drops trailing fields first.
    ...(planChange !== null ? { planChange } : {}),
    ...(plans != null ? { plans } : {}),
    ...(runbook != null ? { runbook } : {}),
    coverage: compactKnowledgeCoverage(knowledge.health.coverage),
    ...(brainContext != null ? { brainContext } : {}),
    blockers,
    ...(readyWave != null ? { readyWave } : {}),
    knowledgeHealth: compactKnowledgeHealth(knowledge.health, '/coverage'),
    sourceDiagnostics,
    ...(members != null ? { members } : {}),
    ...(attachedDocs != null ? { attachedDocs } : {}),
    ...(recentActivity.length > 0 ? { recentActivity } : {}),
    ...(recentNotes.length > 0 ? { recentNotes } : {}),
    ...(attentionDigest != null ? { attentionDigest } : {}),
    tokensEstimated: 0,
  };

  envelope.tokensEstimated = roughTokenCount(envelope);
  return envelope;
}

// ---------------------------------------------------------------------------
// Domain handler
// ---------------------------------------------------------------------------

const QUERY_OPS = new Set<string>(['show']);

/**
 * Domain handler for `cleo focus` — single-envelope task orientation.
 *
 * Aggregates identity, scope, members, blockers, readyWave, attachedDocs,
 * recentActivity, and brainContext into one LAFS response, replacing 8
 * sequential CLI calls with a single parallel dispatch.
 *
 * There are no mutate operations in this domain.
 *
 * @task T9973
 * @epic T9964
 */
export class FocusHandler implements DomainHandler {
  /**
   * Execute a focus query with a bounded, read-only knowledge assessment.
   *
   * @param operation - Operation name (`'show'`).
   * @param params    - Raw params (must contain `id: string`).
   */
  async query(operation: string, params?: Record<string, unknown>): Promise<DispatchResponse> {
    const startTime = Date.now();

    if (!QUERY_OPS.has(operation)) {
      return unsupportedOp('query', 'focus', operation, startTime);
    }

    try {
      const id = typeof params?.['id'] === 'string' ? params['id'].trim() : '';
      if (!id) {
        return {
          meta: dispatchMeta('query', 'focus', operation, startTime),
          success: false,
          error: { code: 'E_INVALID_INPUT', message: 'id is required (e.g. cleo focus T9973)' },
        };
      }

      const projectRoot = getProjectRoot();
      const result = await buildFocusEnvelope(id, projectRoot);

      if ('error' in result) {
        return {
          meta: dispatchMeta('query', 'focus', operation, startTime),
          success: false,
          error: result.error,
        };
      }

      // Use lafsSuccess so consumers get the canonical envelope shape.
      const wrapped = lafsSuccess(result, 'focus.show');
      return {
        meta: dispatchMeta('query', 'focus', operation, startTime),
        success: true,
        data: wrapped.data,
      };
    } catch (error) {
      return handleErrorResult('query', 'focus', operation, error, startTime);
    }
  }

  /**
   * The focus domain has no mutate operations.
   *
   * @param operation - Always unsupported.
   * @param _params   - Unused.
   */
  async mutate(operation: string, _params?: Record<string, unknown>): Promise<DispatchResponse> {
    const startTime = Date.now();
    return unsupportedOp('mutate', 'focus', operation, startTime);
  }

  /** Declared operations for introspection. */
  getSupportedOperations(): { query: string[]; mutate: string[] } {
    return { query: ['show'], mutate: [] };
  }
}
