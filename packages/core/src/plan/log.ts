/**
 * Who works on which step of a plan (T16617).
 *
 * The log is a note per event on the plan's task, so every session that reads the task sees it. A
 * child task is held by its claim lease. A criterion has no lease of its own: it is held by the
 * session that joined it last, for as long after that session's last activity as a claim lasts.
 *
 * @task T16617
 */

import type { PlanEvent, PlanHolder, PlanLogEntry, Session } from '@cleocode/contracts';
import { harnessSignature } from '../sessions/orphan-recovery.js';
import { TERMINAL_KEY_SOURCES } from '../sessions/terminal-identity.js';
import { listSessionBindingKeys, sessionLastSeenMs } from '../store/session-store.js';
import { taskClaimLeaseMs } from '../store/task-claim.js';

const ENTRY_RE =
  /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC: \[plan (\S+)\] (\S+) \((\S+), (\S+)\) (joined|left|handed over|done|saved)(?: (AC\d+|T\d+))?(?:: ([\s\S]*))?$/;

/** A log entry with the session that made it. */
export interface PlanLogRow extends PlanLogEntry {
  readonly sessionId: string;
}

/** A holder with the session that holds; the session never leaves this computer's core. */
export interface HeldBy extends PlanHolder {
  readonly sessionId: string;
}

/** Who acts on a plan. */
export interface PlanActor {
  readonly agent: string;
  readonly harness: string | null;
  readonly sessionId: string;
}

/**
 * The text of one entry; the task store puts the time before it.
 *
 * @param slug - The plan.
 * @param by - Who acts.
 * @param event - What happened.
 * @param more - The step and a free text.
 * @returns The note.
 */
export function planLogNote(
  slug: string,
  by: PlanActor,
  event: PlanEvent,
  more: { step?: string; text?: string } = {},
): string {
  const who = `${by.agent.replace(/\s+/g, '-')} (${by.harness ?? 'unknown'}, ${by.sessionId})`;
  return `[plan ${slug}] ${who} ${event}${more.step ? ` ${more.step}` : ''}${more.text ? `: ${more.text}` : ''}`;
}

/**
 * The log of one plan.
 *
 * @param notes - Notes of the plan's task.
 * @param slug - The plan.
 * @returns Its entries, oldest first.
 */
export function readPlanLog(notes: readonly string[], slug: string): PlanLogRow[] {
  return notes.flatMap((note) => {
    const [, day, time, plan, agent, harness, sessionId, event, step, text] =
      ENTRY_RE.exec(note) ?? [];
    if (plan !== slug || !agent || !sessionId) return [];
    return [
      {
        at: `${day}T${time}Z`,
        agent,
        harness: harness === 'unknown' || !harness ? null : harness,
        sessionId,
        event: event as PlanEvent,
        ...(step && { step }),
        ...(text && { text }),
      },
    ];
  });
}

/**
 * The harness each session runs in.
 *
 * @param projectRoot - Project root.
 * @param sessionIds - The sessions.
 * @returns Session id to the harness name, for those a record names.
 */
export async function harnessesOf(
  projectRoot: string,
  sessionIds: readonly string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [id, keys] of await listSessionBindingKeys(sessionIds, projectRoot)) {
    const provider = keys.find((key) => key.kind === 'provider' || key.kind === 'agent')?.source;
    const origin = TERMINAL_KEY_SOURCES.find((source) => source.envVar === provider)?.origin;
    const name = origin ?? harnessSignature(keys).harness;
    if (name && /^[\w.-]+$/.test(name)) out.set(id, name);
  }
  return out;
}

/**
 * Who holds a criterion: the last session that joined it and has not given it back.
 *
 * @param log - The plan's log.
 * @param step - Criterion alias.
 * @param sessions - Sessions of the log, by id.
 * @param now - Clock, epoch milliseconds.
 * @returns The holder, with `live` false once its session ended or was quiet for a lease.
 */
export function criterionHolder(
  log: readonly PlanLogRow[],
  step: string,
  sessions: ReadonlyMap<string, Session>,
  now: number,
): HeldBy | null {
  const last = log.findLast((entry) => entry.step === step);
  if (last?.event !== 'joined') return null;
  const session = sessions.get(last.sessionId);
  const seen = Math.max(Date.parse(last.at), session ? sessionLastSeenMs(session) : 0);
  const until = seen + taskClaimLeaseMs();
  return {
    agent: last.agent,
    sessionId: last.sessionId,
    harness: last.harness,
    leaseExpiresAt: new Date(until).toISOString(),
    live: session?.status === 'active' && until > now,
    lastSeen: new Date(seen).toISOString(),
  };
}
