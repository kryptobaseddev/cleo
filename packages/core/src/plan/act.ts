/**
 * `cleo plan join|leave|handoff|done`: work on one plan with several agents (T16617).
 *
 * A child task is taken and given back through its claim lease. A criterion is taken by a log entry
 * written in one transaction with the check that nobody holds it. Each act is one entry of the log
 * on the plan's task, and one AgentMBX message to the others on the plan when AgentMBX runs.
 *
 * @task T16617
 */

import { realpathSync } from 'node:fs';
import type { EngineResult, PlanEvent, PlanView } from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { AgentMbxClient } from '../orchestrate/agentmbx.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { getSession, sessionUnboundFix } from '../store/session-store.js';
import { resolveClaimant } from '../task-work/claims.js';
import { taskClaim, taskUnclaim } from '../tasks/engine-wrap-ops.js';
import { updateTask } from '../tasks/update.js';
import { criterionHolder, harnessesOf, type PlanActor, planLogNote, readPlanLog } from './log.js';
import { type HeldPlan, type HeldStep, isFree, publicView, readPlan } from './view.js';

/** What the caller wants to do. */
export interface PlanActInput {
  /** The plan: slug, task id or words. */
  readonly plan: string;
  /** `AC2` or a child task id. Without it: the next free step to join, else every step you hold. */
  readonly step?: string;
  /** What was done, what is open; shown to every session. */
  readonly text?: string;
}

/** What an act did. */
export interface PlanActResult {
  readonly event: PlanEvent;
  /** Steps it was about. */
  readonly steps: string[];
  /** The plan after it. */
  readonly plan: PlanView;
  /** Whom AgentMBX told, or why nobody was. */
  readonly mail: string;
  /** What to do next. */
  readonly next: string;
}

async function callerOf(root: string): Promise<PlanActor | null> {
  const { sessionId, agentId } = await resolveClaimant(root);
  if (!sessionId) return null;
  const harness = (await harnessesOf(root, [sessionId])).get(sessionId) ?? null;
  return { sessionId, agent: agentId ?? sessionId, harness };
}

/** Tell the others who hold a step. A failure is reported, never thrown: the log has the entry. */
async function tellOthers(
  root: string,
  plan: HeldPlan,
  by: PlanActor,
  body: string,
  client: AgentMbxClient | undefined,
): Promise<string> {
  const others = [
    ...new Set(
      plan.steps.flatMap(({ holder }) =>
        holder?.live && holder.sessionId !== by.sessionId ? [holder.agent] : [],
      ),
    ),
  ];
  if (others.length === 0) return 'nobody else holds a step';
  try {
    const { createProjectAgentMbxClient } = await import('../orchestrate/agentmbx.js');
    const mbx = await createProjectAgentMbxClient(root, client);
    if (!(await mbx.available())) return 'AgentMBX does not run; the plan log has the entry';
    const failed: string[] = [];
    for (const to of others) {
      const sent = await mbx.send({
        as: by.agent,
        to,
        subject: `plan ${plan.ref} (${plan.taskId})`,
        body,
      });
      if (!sent.ok) failed.push(`${to}: ${sent.warning}`);
    }
    const told = others.filter((to) => !failed.some((line) => line.startsWith(`${to}: `)));
    return [
      told.length > 0 && `told ${told.join(', ')}`,
      failed.length > 0 && `not sent to ${failed.join('; ')}`,
    ]
      .filter(Boolean)
      .join('; ');
  } catch (error) {
    return `not sent: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Take a criterion: check and entry in one transaction, so of two agents one gets it.
 *
 * @param root - Project root.
 * @param plan - The plan and its task.
 * @param step - Criterion alias.
 * @param by - Who takes it.
 * @param note - The log entry to write.
 * @returns Null when the caller has it now, else who holds it and until when.
 */
export async function takeCriterion(
  root: string,
  plan: { readonly ref: string; readonly taskId: string },
  step: string,
  by: PlanActor,
  note: string,
): Promise<{ agent: string; until: string } | null> {
  const accessor = await getTaskAccessor(root);
  return accessor.transaction(async () => {
    const task = await accessor.loadSingleTask(plan.taskId);
    const log = readPlanLog(task?.notes ?? [], plan.ref);
    const last = log.findLast((entry) => entry.step === step);
    const session = last ? await getSession(last.sessionId, root) : null;
    const sessions = new Map(session ? [[session.id, session]] : []);
    const holder = criterionHolder(log, step, sessions, Date.now());
    if (holder?.live && holder.sessionId !== by.sessionId)
      return { agent: holder.agent, until: holder.leaseExpiresAt };
    if (!holder?.live || holder.sessionId !== by.sessionId)
      await updateTask({ taskId: plan.taskId, notes: note }, root);
    return null;
  });
}

const isTask = (step: string): boolean => /^T\d+$/.test(step);

/**
 * Join a plan at a step, leave it, hand it over or report it done.
 *
 * @param projectRoot - Project root.
 * @param event - What the caller does.
 * @param input - The plan, the step and a text.
 * @param client - AgentMBX client (tests).
 * @returns The plan after it, or the refusal: a step somebody else holds is named with its holder.
 */
export async function actOnPlan(
  projectRoot: string,
  event: Exclude<PlanEvent, 'saved'>,
  input: PlanActInput,
  client?: AgentMbxClient,
): Promise<EngineResult<PlanActResult>> {
  const root = realpathSync(projectRoot);
  const found = await readPlan(root, input.plan);
  if (!found.success) return found;
  const { taskId } = found.data;
  if (!taskId)
    // @sync-invariant none:input-shape nothing was written
    return engineError('E_VALIDATION', `Plan ${found.data.ref} belongs to no task`, {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: `cleo plan save ${found.data.ref} --task <taskId>`,
    });
  const plan = { ...found.data, taskId };
  const by = await callerOf(root);
  if (!by)
    // @sync-invariant none:local-only a session is this device's; nothing was written
    return engineError('E_SESSION_UNBOUND', 'No session is bound to this caller', {
      exitCode: ExitCode.SESSION_UNBOUND,
      fix: sessionUnboundFix(),
    });
  const mine = (step: HeldStep) => step.holder?.sessionId === by.sessionId;
  const named = input.step?.toUpperCase();
  if (named && !plan.steps.some((step) => step.ref === named))
    // @sync-invariant none:input-shape nothing was written
    return engineError('E_NOT_FOUND', `Plan ${plan.ref} has no step ${input.step}`, {
      exitCode: ExitCode.NOT_FOUND,
      fix: plan.open,
    });

  let steps: HeldStep[];
  if (event === 'joined') {
    if (plan.state === 'done' || plan.state === 'waiting-for-owner')
      // @sync-invariant none:input-shape nothing was written
      return engineError(
        'E_VALIDATION',
        plan.state === 'done'
          ? `Plan ${plan.ref} is done`
          : `Plan ${plan.ref} waits: ${plan.waitsFor?.what}`,
        { exitCode: ExitCode.VALIDATION_ERROR, fix: plan.waitsFor?.read ?? plan.open },
      );
    const step = named
      ? plan.steps.find((each) => each.ref === named)
      : plan.steps.find((each) => !each.done && (mine(each) || isFree(each)));
    const reported = plan.steps.flatMap((each) =>
      each.reported ? [`${each.ref} (${each.reported.agent})`] : [],
    );
    if (!step || step.done)
      // @sync-invariant none:local-only a lease is this device's; nothing was written
      return engineError(
        'E_VALIDATION',
        step
          ? `Step ${step.ref} is done`
          : `Plan ${plan.ref} has no free step${reported.length > 0 ? `; reported done, waiting for proof: ${reported.join(', ')}` : ''}`,
        { exitCode: ExitCode.VALIDATION_ERROR, fix: plan.open },
      );
    const note = planLogNote(plan.ref, by, 'joined', {
      step: step.ref,
      ...(input.text && { text: input.text }),
    });
    if (isTask(step.ref)) {
      // A lapsed lease is taken over: the caller named or was given a step nobody works on.
      const takeOver = step.holder !== null && !step.holder.live;
      const claimed = await taskClaim(root, { taskId: step.ref, ...(takeOver && { takeOver }) });
      if (!claimed.success) return claimed;
      if (!mine(step)) await updateTask({ taskId, notes: note }, root);
    } else {
      const holder = await takeCriterion(root, plan, step.ref, by, note);
      if (holder)
        // @sync-invariant none:local-only a lease is this device's; nothing was written
        return engineError(
          'E_TASK_CLAIMED',
          `Step ${step.ref} of plan ${plan.ref} is held by ${holder.agent} until ${holder.until}`,
          { exitCode: ExitCode.TASK_CLAIMED, fix: `cleo plan join ${plan.ref}` },
        );
    }
    steps = [step];
  } else {
    steps = plan.steps.filter((step) => (named ? step.ref === named : true) && mine(step));
    if (steps.length === 0)
      // @sync-invariant none:local-only a lease is this device's; nothing was written
      return engineError(
        'E_VALIDATION',
        named
          ? `You do not hold step ${named} of plan ${plan.ref}`
          : `You hold no step of plan ${plan.ref}`,
        { exitCode: ExitCode.VALIDATION_ERROR, fix: plan.open },
      );
    for (const step of steps) {
      if (isTask(step.ref) && step.holder) {
        const released = await taskUnclaim(root, { taskId: step.ref });
        if (!released.success) return released;
      }
      await updateTask(
        {
          taskId,
          notes: planLogNote(plan.ref, by, event, {
            step: step.ref,
            ...(input.text && { text: input.text }),
          }),
        },
        root,
      );
    }
  }
  const refs = steps.map((step) => step.ref);
  const body = `${by.agent} (${by.harness ?? 'harness unknown'}) ${event} ${refs.join(', ')}${input.text ? `: ${input.text}` : ''}. See ${plan.open}`;
  const mail = await tellOthers(root, plan, by, body, client);
  const after = await readPlan(root, plan.ref);
  if (!after.success) return after;
  const [first] = refs;
  const own = first && isTask(first) ? first : taskId;
  return engineSuccess({
    event,
    steps: refs,
    plan: publicView(after.data),
    mail,
    next:
      event === 'joined'
        ? `cleo focus ${own}`
        : event === 'done'
          ? // A report proves nothing: the step counts once its evidence is recorded.
            `cleo done ${own} --plan`
          : plan.open,
  });
}
