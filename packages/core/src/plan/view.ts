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
import { type OpenPlanRow, openPlanRows, planSha } from '../docs/open-plans.js';
import type { OpenGoal } from '../goal/current.js';
import { createAttachmentStore } from '../store/attachment-store.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { sessionLastSeenMs } from '../store/session-store.js';
import { isLiveClaim } from '../store/task-claim.js';
import { uncoveredAcRows } from '../tasks/ac-coverage-gate.js';
import { planChangeOf } from './change.js';
import { criterionHolder, type HeldBy, harnessesOf, type PlanLogRow, readPlanLog } from './log.js';

/** Plans listed at most; `total` carries the number. */
const PLAN_LIMIT = 20;

/** Log entries one plan shows. */
const LOG_LIMIT = 20;

/** A step with the session that holds it. */
export interface HeldStep extends PlanStep {
  readonly holder: HeldBy | null;
}

/** A plan as core reads it; {@link publicView} is what leaves it. */
export interface HeldPlan extends PlanView {
  readonly steps: HeldStep[];
}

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
): HeldBy | null {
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
): Promise<HeldStep[]> {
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
  const step = (id: string, text: string, done: boolean, holder: HeldBy | null): HeldStep => {
    const last = log.findLast((entry) => entry.step === id);
    const reported = !done && !holder?.live && last?.event === 'done';
    return {
      ref: id,
      text,
      done,
      holder: done ? null : holder,
      ...(reported && last && { reported: { agent: last.agent, at: last.at } }),
      ...(!done && !holder?.live && { take: `cleo plan join ${ref} --step ${id}` }),
    };
  };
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

/** Label of the option with which the owner approves a plan. */
export const APPROVE_PLAN = 'Start';

/** The end of an owner question about a plan: which plan, and the text the owner is asked about. */
export const planQuestionMark = (slug: string, sha256: string): string =>
  `(cleo plan ${slug}, text ${sha256.slice(0, 12)})`;

/** The newest owner question about a plan (`cleo plan save --owner`). */
export interface PlanApproval {
  /** The question; null when it could not be read. */
  readonly id: string | null;
  /** The chosen option, null while it is open. */
  readonly answer: string | null;
  /** Whether it was asked about the text the plan has now. */
  readonly current: boolean;
}

/**
 * Whether the owner approved a plan that was put to them.
 *
 * @param root - Project root.
 * @param taskId - The plan's task.
 * @param slug - The plan.
 * @param sha256 - Hash of its text.
 * @returns The newest question about it, null when none was asked.
 */
export async function readApproval(
  root: string,
  taskId: string,
  slug: string,
  sha256: string,
): Promise<PlanApproval | null> {
  const { getDb, getNativeTasksDb } = await import('../store/sqlite.js');
  const { OWNER_QUESTION_PHASE, ownerAnswerOption } = await import('../tasks/owner-ask.js');
  try {
    await getDb(root);
    const row = getNativeTasksDb(root)
      ?.prepare(`SELECT id, decision FROM main.brain_decisions WHERE context_phase = ?
        AND context_task_id = ? AND decision LIKE ? ORDER BY created_at DESC, id DESC LIMIT 1`)
      .get(OWNER_QUESTION_PHASE, taskId, `%(cleo plan ${slug}, text %)`);
    if (!row) return null;
    const id = String(row['id']);
    const current = String(row['decision']).endsWith(planQuestionMark(slug, sha256));
    return { id, answer: await ownerAnswerOption(root, id), current };
  } catch (error) {
    // A project that never opened its memory has asked nothing. Any other failure is no approval.
    if (error instanceof Error && /no such table/i.test(error.message)) return null;
    return { id: null, answer: null, current: false };
  }
}

/** What a plan waits for from the owner, null when it may be started. */
function ownerWait(
  proposed: boolean,
  approval: PlanApproval | null,
  asked: string | undefined,
): string | null {
  // Another open question about the plan holds it, whatever they approved before.
  if (asked && asked !== approval?.id) return 'an answer of the owner';
  if (approval === null) return proposed ? 'an answer of the owner' : null;
  if (approval.id === null) return 'the owner: whether they approved it could not be read';
  if (approval.answer === null) return 'an answer of the owner';
  if (approval.answer !== APPROVE_PLAN) return 'the owner asked for a change of the plan';
  return approval.current ? null : 'the owner: the plan was changed since they approved it';
}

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
async function readView(shared: Shared, row: OpenPlanRow): Promise<HeldPlan> {
  const { root } = shared;
  const ref = row.slug ?? row.metadata.id;
  const accessor = await getTaskAccessor(root);
  const task = /^T\d+$/.test(row.ownerId) ? await accessor.loadSingleTask(row.ownerId) : null;
  const sha256 = await planSha(root, row);
  const body = await createAttachmentStore()
    .get(sha256, root)
    .catch(() => null);
  const { markdownTitle } = await import('../docs/duplicate-check.js');
  const title =
    (body && markdownTitle(body.bytes.toString('utf8'))) || row.summary || row.slug || 'Plan';
  const log = readPlanLog(task?.notes ?? [], ref);
  const found = task && readGoal(shared, task.id, ref);
  const steps = task ? await readSteps(shared, ref, task, log, found?.run?.criteria ?? []) : [];
  const approval = task && row.slug ? await readApproval(root, task.id, row.slug, sha256) : null;
  const waits = ownerWait(row.waits, approval, row.about?.id);
  const question = row.about?.id ?? approval?.id;
  const change = found?.run
    ? await planChangeOf(root, { ...found.run, tasks: found.tasks, plans: found.plans }).catch(
        () => null,
      )
    : null;
  const live = steps.flatMap((step) => (step.holder?.live ? [step.holder] : []));
  const people = [...new Set(live.map((h) => `${h.agent} (${h.harness ?? 'harness unknown'})`))];
  const first = steps.find((step) => isFree(step));
  const text = body?.bytes.toString('utf8') ?? '';
  const about = task && { taskId: task.id, slug: row.slug, text };
  const { planGoal, planNext } = await import('./context.js');
  // The step the last save gave and the goal a plan names are read as briefing reads them.
  const asked = about && (await planGoal(root, about).catch(() => null));
  const running = asked && 'elsewhere' in asked ? null : asked;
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
      waits: waits !== null,
      approved: approval !== null && waits === null,
      people: people.length,
      goalStatus: found?.goal.status,
    }),
    progress: { proven: steps.filter((step) => step.done).length, total: steps.length },
    people,
    next: task && TERMINAL_TASK_STATUSES.has(task.status) ? null : next,
    waitsFor:
      waits === null
        ? null
        : { what: waits, ...(question && { read: `cleo ask show ${question}` }) },
    goal: running ? goalOf(running) : (found?.goal ?? null),
    ...(asked && 'elsewhere' in asked && !found && { goalElsewhere: asked.elsewhere }),
    change,
    open: `cleo plan ${ref}`,
    version: row.slug ? ((await readDocHeadVersionUid(root, row.slug)) ?? null) : null,
    updatedAt: row.metadata.createdAt,
    steps,
    log: log.slice(-LOG_LIMIT).map(({ sessionId: _session, ...entry }) => entry),
    read: `cleo docs fetch ${ref} --content`,
  };
}

/** Whether a step may be handed out: open, held by nobody, and not reported done. */
export const isFree = (step: PlanStep): boolean =>
  !step.done && !step.holder?.live && !step.reported;

const goalOf = ({ found: _found, ...goal }: PlanGoal & { found: OpenGoal }): PlanGoal => goal;

const lineOf = ({
  version: _version,
  updatedAt: _updatedAt,
  steps: _steps,
  log: _log,
  read: _read,
  ...line
}: PlanView): PlanLine => line;

/**
 * A plan as it leaves core: without the ids of sessions.
 *
 * @param plan - The plan.
 * @returns The same plan.
 */
export function publicView(plan: HeldPlan): PlanView {
  return {
    ...plan,
    steps: plan.steps.map(({ holder, ...step }) => {
      if (!holder) return { ...step, holder };
      const { sessionId: _session, ...shown } = holder;
      return { ...step, holder: shown };
    }),
  };
}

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
  // A slug or an id that is not there names nothing else.
  if (/^\S*[-_\d]\S*$/.test(query)) return { rows: [], one: false };
  const { searchAllProjectDocs } = await import('../docs/docs-ops.js');
  const { hits } = await searchAllProjectDocs(query, { projectRoot: root, type: 'plan' });
  const rows: OpenPlanRow[] = [];
  const words = foldDocName(query).split(' ');
  const telling = words.filter((word) => word.length > 2);
  for (const { slug, revisionOf } of hits) {
    const row = slug && !revisionOf ? await named(slug) : undefined;
    if (!row || rows.includes(row)) continue;
    // The search also returns texts that only look alike. Half of the words must be in the plan.
    const body = (await store.get(await planSha(root, row), root))?.bytes.toString('utf8') ?? '';
    const text = foldDocName(`${row.slug} ${row.summary ?? ''} ${body}`);
    if (telling.filter((word) => text.includes(word)).length * 2 >= Math.max(1, telling.length))
      rows.push(row);
  }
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
  const found = await readHeldPlans(projectRoot, params.query?.trim());
  if (!found.success) return found;
  const { total, views, one } = found.data;
  const [first] = views;
  return engineSuccess({
    total,
    plans: views.map((plan) => lineOf(plan)),
    ...(one && first && { plan: publicView(first) }),
  });
}

async function readHeldPlans(
  projectRoot: string,
  query: string | undefined,
): Promise<EngineResult<{ total: number; views: HeldPlan[]; one: boolean }>> {
  const root = realpathSync(projectRoot);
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
  const views: HeldPlan[] = [];
  for (const row of rows.slice(0, PLAN_LIMIT)) views.push(await readView(shared, row));
  if (!query) views.sort((a, b) => Number(b.waitsFor !== null) - Number(a.waitsFor !== null));
  return engineSuccess({ total: rows.length, views, one });
}

/**
 * The one plan a reference names.
 *
 * @param projectRoot - Project root.
 * @param ref - Task id, slug or words.
 * @returns The plan, or the refusal: none, or several with the name of each.
 */
export async function readPlan(projectRoot: string, ref: string): Promise<EngineResult<HeldPlan>> {
  const found = await readHeldPlans(projectRoot, ref.trim());
  if (!found.success) return found;
  const { total, views, one } = found.data;
  const [first] = views;
  if (one && first) return engineSuccess(first);
  // @sync-invariant none:input-shape an ambiguous reference is refused before anything is written
  return engineError('E_VALIDATION', `"${ref}" matches ${total} plans`, {
    exitCode: ExitCode.VALIDATION_ERROR,
    fix: `Name one: ${views.map((plan) => plan.ref).join(', ')}`,
  });
}
