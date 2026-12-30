/**
 * `cleo plan`: the plans of a project with their state, progress and people (T16617).
 *
 * A view over the plan documents, their tasks, the claims, the goal runs and the log. Read-only,
 * and nothing in it is stored.
 *
 * @task T16617
 */

import { realpathSync } from 'node:fs';
import type {
  AcRow,
  EngineResult,
  PlanGoal,
  PlanHolder,
  PlanLine,
  PlanState,
  PlanStep,
  PlansParams,
  PlansResult,
  PlanView,
  Session,
  Task,
} from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { foldDocName } from '../docs/older-revisions.js';
import { type OpenPlanRow, openPlanRows } from '../docs/open-plans.js';
import type { OpenGoal } from '../goal/current.js';
import { createAttachmentStore } from '../store/attachment-store.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { sessionLastSeenMs } from '../store/session-store.js';
import { isLiveClaim } from '../store/task-claim.js';
import { uncoveredAcRows } from '../tasks/ac-coverage-gate.js';
import { planChangeOf } from './change.js';
import { criterionHolder, harnessesOf, type PlanLogRow, readPlanLog } from './log.js';

/** Plans listed at most; `total` carries the number. */
const PLAN_LIMIT = 20;

/** Log entries one plan shows. */
const LOG_LIMIT = 20;

/** What several plans share, read once. */
interface Shared {
  readonly root: string;
  readonly now: number;
  readonly drafts: Awaited<ReturnType<typeof import('../goal/status.js').draftedGoals>>;
  readonly open: Awaited<ReturnType<typeof import('../goal/current.js').openGoals>>;
}

async function readShared(root: string): Promise<Shared> {
  const { draftedGoals } = await import('../goal/status.js');
  const { openGoals } = await import('../goal/current.js');
  // The plans are shown also when a goal folder cannot be read.
  const drafts = await draftedGoals(root).catch(() => []);
  return {
    root,
    now: Date.now(),
    drafts,
    open: drafts.length > 0 ? await openGoals(root).catch(() => []) : [],
  };
}

/** The holder a claim names. */
function claimHolder(
  task: Task,
  sessions: ReadonlyMap<string, Session>,
  harnesses: ReadonlyMap<string, string>,
  now: number,
): PlanHolder | null {
  const { claim } = task;
  if (!claim) return null;
  const session = sessions.get(claim.sessionId);
  return {
    agent: claim.agentId ?? claim.sessionId,
    sessionId: claim.sessionId,
    harness: harnesses.get(claim.sessionId) ?? null,
    leaseExpiresAt: claim.leaseExpiresAt,
    live: isLiveClaim(claim, new Date(now).toISOString()) && session?.status === 'active',
    lastSeen: session ? new Date(sessionLastSeenMs(session)).toISOString() : null,
  };
}

/** The sessions of a set of ids. */
async function sessionsOf(root: string, ids: Iterable<string>): Promise<Map<string, Session>> {
  const accessor = await getTaskAccessor(root);
  const out = new Map<string, Session>();
  for (const id of new Set(ids)) {
    const [session] = await accessor.loadSessions({ id });
    if (session) out.set(id, session);
  }
  return out;
}

/** The steps of a plan: the child tasks of its task, and its criteria that are no child. */
async function readSteps(
  shared: Shared,
  ref: string,
  task: Task,
  log: readonly PlanLogRow[],
  goalCriteria: readonly { readonly statement: string; readonly status: string }[],
): Promise<PlanStep[]> {
  const accessor = await getTaskAccessor(shared.root);
  const children = await accessor.getChildren(task.id);
  const rows: AcRow[] = (await accessor.getAcRows(task.id)).filter((r) => r.kind !== 'child_task');
  const uncovered = new Set(
    uncoveredAcRows(rows, await accessor.getAcBindings(rows.map((r) => r.id)), new Set()).map(
      (r) => r.id,
    ),
  );
  const proven = new Set(
    goalCriteria.filter((c) => c.status === 'pass').map((c) => c.statement.trim()),
  );
  const sessions = await sessionsOf(shared.root, [
    ...log.map((entry) => entry.sessionId),
    ...children.flatMap((child) => (child.claim ? [child.claim.sessionId] : [])),
  ]);
  const harnesses = await harnessesOf(shared.root, [...sessions.keys()]);
  const finished = TERMINAL_TASK_STATUSES.has(task.status);
  const step = (id: string, text: string, done: boolean, holder: PlanHolder | null): PlanStep => ({
    ref: id,
    text,
    done,
    holder: done ? null : holder,
    ...(!done && !holder?.live && { take: `cleo plan join ${ref} --step ${id}` }),
  });
  return [
    ...rows.map((row) =>
      step(
        `AC${row.ordinal}`,
        row.text,
        finished || !uncovered.has(row.id) || proven.has(row.text.trim()),
        criterionHolder(log, `AC${row.ordinal}`, sessions, shared.now),
      ),
    ),
    ...children
      .filter((child) => child.status !== 'cancelled')
      .map((child) =>
        step(
          child.id,
          child.title,
          TERMINAL_TASK_STATUSES.has(child.status),
          claimHolder(child, sessions, harnesses, shared.now),
        ),
      ),
  ];
}

/** The goal made from the plan, else one that names no plan and serves its task: the open run, else its draft. */
function readGoal(shared: Shared, taskId: string, plan: string) {
  const made = shared.drafts.filter((draft) => draft.plans?.some(({ ref }) => ref === plan));
  const drafts =
    made.length > 0
      ? made
      : shared.drafts.filter((draft) => !draft.plans && draft.tasks.includes(taskId));
  const run = shared.open.find(
    (goal) => !goal.inHarness && drafts.some((draft) => draft.slug === goal.slug),
  );
  const draft = drafts.find((each) => each.slug === run?.slug) ?? drafts[0];
  if (!draft) return null;
  const goal: PlanGoal = {
    slug: draft.slug,
    status: run?.run.status ?? 'draft',
    continue: run ? `cleo goal resume ${draft.slug}` : `cleo goal start ${draft.slug}`,
  };
  return { goal, tasks: draft.tasks, plans: draft.plans, run: run?.run };
}

/** Whether the owner approved the plan, when it was put to them (`cleo plan save --owner`). */
async function readApproval(
  root: string,
  taskId: string,
  slug: string,
): Promise<{ id: string; answer: string | null } | null> {
  const { getNativeTasksDb } = await import('../store/sqlite.js');
  const { OWNER_QUESTION_PHASE, ownerAnswerOption } = await import('../tasks/owner-ask.js');
  const native = getNativeTasksDb(root);
  if (!native) return null;
  try {
    const row = native
      .prepare(`SELECT id FROM main.brain_decisions WHERE context_phase = ? AND context_task_id = ?
        AND decision LIKE ? ORDER BY created_at DESC, id DESC LIMIT 1`)
      .get(OWNER_QUESTION_PHASE, taskId, `%(cleo plan ${slug})`);
    if (!row) return null;
    const id = String(row['id']);
    return { id, answer: await ownerAnswerOption(root, id) };
  } catch {
    // A project that never opened its memory has asked nothing.
    return null;
  }
}

/** Label of the option with which the owner approves a plan. */
export const APPROVE_PLAN = 'Start';

function stateOf(facts: {
  task: Task | null;
  waits: boolean;
  approved: boolean;
  people: number;
  goalStatus: string | undefined;
}): PlanState {
  const { task, goalStatus } = facts;
  if (task && TERMINAL_TASK_STATUSES.has(task.status)) return 'done';
  if (facts.waits) return 'waiting-for-owner';
  if (task?.status === 'blocked') return 'blocked';
  if (facts.people > 0 || goalStatus === 'running' || goalStatus === 'verifying') return 'active';
  if (goalStatus && goalStatus !== 'draft') return 'paused';
  return facts.approved ? 'approved' : 'draft';
}

/** Read one plan. */
async function readView(shared: Shared, row: OpenPlanRow): Promise<PlanView> {
  const { root } = shared;
  const ref = row.slug ?? row.metadata.id;
  const accessor = await getTaskAccessor(root);
  const task = /^T\d+$/.test(row.ownerId) ? await accessor.loadSingleTask(row.ownerId) : null;
  const body = await createAttachmentStore()
    .get(row.metadata.sha256, root)
    .catch(() => null);
  const { markdownTitle } = await import('../docs/duplicate-check.js');
  const title =
    (body && markdownTitle(body.bytes.toString('utf8'))) || row.summary || row.slug || 'Plan';
  const log = readPlanLog(task?.notes ?? [], ref);
  const found = task && readGoal(shared, task.id, ref);
  const steps = task ? await readSteps(shared, ref, task, log, found?.run?.criteria ?? []) : [];
  const approval = task && row.slug ? await readApproval(root, task.id, row.slug) : null;
  const refused = approval !== null && approval.answer !== null && approval.answer !== APPROVE_PLAN;
  const waits = row.waits || (approval !== null && approval.answer !== APPROVE_PLAN);
  const change = found?.run
    ? await planChangeOf(root, { ...found.run, tasks: found.tasks, plans: found.plans }).catch(
        () => null,
      )
    : null;
  const live = steps.flatMap((step) => (step.holder?.live ? [step.holder] : []));
  const people = [...new Set(live.map((h) => `${h.agent} (${h.harness ?? 'harness unknown'})`))];
  const first = steps.find((step) => !step.done && !step.holder?.live);
  const text = body?.bytes.toString('utf8') ?? '';
  const about = task && { taskId: task.id, slug: row.slug, text };
  const { planGoal, planNext } = await import('./context.js');
  // The step the last save gave and a goal of another project are read as briefing reads them.
  const running = about && (await planGoal(root, about).catch(() => null));
  const known = about && (await planNext(root, about, running).catch(() => null));
  const free = first && {
    text: first.text,
    source: first.ref.startsWith('AC') ? ('criterion' as const) : ('step' as const),
    ref: first.ref,
  };
  // Without a goal, a criterion somebody holds is not the next one to take.
  const next = known && (running || known.source !== 'criterion') ? known : (free ?? null);
  const { readDocHeadVersionUid } = await import('../docs/fetch-result.js');
  return {
    ref,
    title,
    taskId: task?.id ?? null,
    state: stateOf({
      task,
      waits,
      approved: approval?.answer === APPROVE_PLAN,
      people: people.length,
      goalStatus: found?.goal.status,
    }),
    progress: { proven: steps.filter((step) => step.done).length, total: steps.length },
    people,
    next: task && TERMINAL_TASK_STATUSES.has(task.status) ? null : next,
    waitsFor: waits
      ? {
          what: refused ? 'the owner asked for a change of the plan' : 'an answer of the owner',
          ...(approval && { read: `cleo ask show ${approval.id}` }),
        }
      : null,
    goal: running ? goalOf(running) : (found?.goal ?? null),
    change,
    open: `cleo plan ${ref}`,
    version: row.slug ? ((await readDocHeadVersionUid(root, row.slug)) ?? null) : null,
    updatedAt: row.metadata.createdAt,
    steps,
    log: log.slice(-LOG_LIMIT).map(({ sessionId: _session, ...entry }) => entry),
    read: `cleo docs fetch ${ref} --content`,
  };
}

const goalOf = ({ found: _found, ...goal }: PlanGoal & { found: OpenGoal }): PlanGoal => goal;

const lineOf = ({
  version: _version,
  updatedAt: _updatedAt,
  steps: _steps,
  log: _log,
  read: _read,
  ...line
}: PlanView): PlanLine => line;

/** The plans a query names, best first, and whether it names exactly the first. */
async function findPlans(
  root: string,
  query: string,
): Promise<{ rows: OpenPlanRow[]; one: boolean }> {
  if (/^t\d+$/i.test(query)) {
    const { rows } = await openPlanRows(root, query.toUpperCase());
    return { rows, one: rows.length === 1 };
  }
  const { rows: open } = await openPlanRows(root);
  const byRef = (ref: string) => open.find((row) => row.slug === ref || row.metadata.id === ref);
  const store = createAttachmentStore();
  /** Also the plan of a finished task, which no list shows. */
  const named = async (slug: string): Promise<OpenPlanRow | undefined> => {
    const hit = byRef(slug) ?? null;
    if (hit) return hit;
    const doc = await store.findBySlug(slug, root);
    if (doc?.type !== 'plan') return undefined;
    const [ref] = await store.listRefs(doc.metadata.id, root);
    const { rows } = await openPlanRows(root, ref?.ownerId ?? '');
    return rows.find((row) => row.slug === slug);
  };
  const exact = /^\S+$/.test(query) ? await named(query.toLowerCase()) : undefined;
  if (exact) return { rows: [exact], one: true };
  const { searchAllProjectDocs } = await import('../docs/docs-ops.js');
  const { hits } = await searchAllProjectDocs(query, { projectRoot: root, type: 'plan' });
  const rows: OpenPlanRow[] = [];
  for (const { slug, revisionOf } of hits) {
    const row = slug && !revisionOf ? await named(slug) : undefined;
    if (row && !rows.includes(row)) rows.push(row);
  }
  const words = foldDocName(query).split(' ');
  const hasAll = (row: OpenPlanRow) => {
    const name = new Set(foldDocName(`${row.slug ?? ''} ${row.summary ?? ''}`).split(' '));
    return words.every((word) => name.has(word));
  };
  const sure = rows.filter(hasAll);
  if (sure.length === 1) return { rows: sure, one: true };
  return { rows, one: rows.length === 1 };
}

/**
 * The open plans of a project, or the plans a query names (`tasks.plans`).
 *
 * @param projectRoot - Project root.
 * @param params - `query`: a task id, a slug or plain words.
 * @returns The plans, those that wait for the owner first; `plan` in full when the query names one.
 * @example
 * ```ts
 * const r = await readPlans(root, { query: 'lab report' });
 * if (r.success) r.data.plan?.next?.text;
 * ```
 */
export async function readPlans(
  projectRoot: string,
  params: PlansParams = {},
): Promise<EngineResult<PlansResult>> {
  const root = realpathSync(projectRoot);
  const query = params.query?.trim();
  const { rows, one } = query
    ? await findPlans(root, query)
    : { rows: (await openPlanRows(root)).rows, one: false };
  if (query && rows.length === 0)
    // @sync-invariant none:input-shape a read that found nothing
    return engineError('E_NOT_FOUND', `No plan matches "${query}"`, {
      exitCode: ExitCode.NOT_FOUND,
      fix: 'cleo plan',
    });
  const shared = await readShared(root);
  const ordered = query ? rows : [...rows].sort((a, b) => Number(b.waits) - Number(a.waits));
  const views: PlanView[] = [];
  for (const row of ordered.slice(0, PLAN_LIMIT)) views.push(await readView(shared, row));
  const [first] = views;
  return engineSuccess({
    total: rows.length,
    plans: views.map(lineOf),
    ...(one && first && { plan: first }),
  });
}

/**
 * The one plan a reference names.
 *
 * @param projectRoot - Project root.
 * @param ref - Task id, slug or words.
 * @returns The plan, or the refusal: none, or several with the command for each.
 */
export async function readPlan(projectRoot: string, ref: string): Promise<EngineResult<PlanView>> {
  const found = await readPlans(projectRoot, { query: ref });
  if (!found.success) return found;
  if (found.data.plan) return engineSuccess(found.data.plan);
  // @sync-invariant none:input-shape an ambiguous reference is refused before anything is written
  return engineError('E_VALIDATION', `"${ref}" matches ${found.data.total} plans`, {
    exitCode: ExitCode.VALIDATION_ERROR,
    fix: `Name one: ${found.data.plans.map((plan) => plan.ref).join(', ')}`,
  });
}
