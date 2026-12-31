/**
 * Human renderer for `cleo plan`: the plans of a project, one plan, a save or an act (T16617).
 *
 * @task T16617
 */

import type { PlanLine, PlanView } from '@cleocode/contracts';
import { BOLD, DIM, NC } from '../colors.js';

/** The payloads of `cleo plan`. Each field is there only in its own form. */
interface PlansData {
  readonly plans?: readonly PlanLine[];
  readonly total?: number;
  readonly plan?: PlanView | string;
  readonly event?: string;
  readonly mail?: string;
  readonly next?: string;
  readonly reopen?: string;
  readonly created?: boolean;
  readonly changed?: boolean;
  readonly taskId?: string;
  readonly question?: string;
}

function planBlock(plan: PlanLine): string[] {
  const { proven, total } = plan.progress;
  return [
    `${BOLD}${plan.title}${NC} [${plan.state}] ${proven}/${total} proven`,
    `  ${DIM}who:${NC} ${plan.people.join(', ') || 'nobody'}`,
    ...(plan.waitsFor
      ? [
          `  ${DIM}waits for:${NC} ${plan.waitsFor.what}${plan.waitsFor.read ? ` (${plan.waitsFor.read})` : ''}`,
        ]
      : []),
    ...(plan.change ? [`  ${DIM}changed during its goal:${NC} ${plan.change.at}`] : []),
    ...(plan.next ? [`  ${DIM}next:${NC} ${plan.next.text}`] : []),
    ...(plan.goal
      ? [`  ${DIM}goal:${NC} ${plan.goal.slug} [${plan.goal.status}] ${plan.goal.continue}`]
      : []),
    `  ${DIM}open:${NC} ${plan.open}`,
  ];
}

function wholePlan(plan: PlanView): string[] {
  return [
    ...planBlock(plan),
    '',
    ...plan.steps.map((step) => {
      const who = step.holder?.live
        ? `${step.holder.agent} (${step.holder.harness ?? 'harness unknown'})`
        : step.reported
          ? `reported done by ${step.reported.agent}, not proven`
          : '';
      return `  [${step.done ? 'x' : ' '}] ${step.ref} ${step.text}${who ? ` ${DIM}${who}${NC}` : ''}`;
    }),
    ...(plan.log.length > 0 ? ['', `${DIM}Log${NC}`] : []),
    ...plan.log.map(
      (entry) =>
        `  ${entry.at} ${entry.agent} ${entry.event}${entry.step ? ` ${entry.step}` : ''}${entry.text ? `: ${entry.text}` : ''}`,
    ),
    '',
    `Text: ${plan.read}`,
  ];
}

/**
 * Render an answer of `cleo plan`.
 *
 * @param payload - The payload.
 * @param quiet - Only the names of the plans.
 * @returns The text.
 */
export function renderPlans(payload: Record<string, unknown>, quiet: boolean): string {
  const data = payload as PlansData;
  if (data.reopen) {
    const did = data.created ? 'Saved' : data.changed ? 'Changed' : 'Already saved';
    if (quiet) return String(data.plan);
    return [
      `${did} plan ${BOLD}${data.plan}${NC} on ${data.taskId}`,
      ...(data.question ? [`Waits for the owner: cleo ask show ${data.question}`] : []),
      `Open it with: ${data.reopen}`,
    ].join('\n');
  }
  const { plan, plans = [] } = data;
  if (typeof plan === 'object') {
    if (quiet) return plan.ref;
    const act = data.event
      ? [`You ${data.event}. AgentMBX: ${data.mail}`, `Next: ${data.next}`, '']
      : [];
    return [...act, ...wholePlan(plan)].join('\n');
  }
  if (quiet) return plans.map(({ ref }) => ref).join('\n');
  if (plans.length === 0) return 'No open plan. Save one: cleo plan save < plan.md';
  const more = (data.total ?? plans.length) - plans.length;
  return [
    ...plans.flatMap((each) => [...planBlock(each), '']),
    ...(more > 0 ? [`${more} more: cleo plan <words>`] : []),
  ].join('\n');
}
