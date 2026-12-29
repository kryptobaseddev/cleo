/**
 * What CLEO records when it ends a session nobody asked it to end (T16284):
 * why, which command did it and when. Kept as one structured session note, so it
 * needs no column. The claims it lost are in `stats.claimsAtEnd`.
 *
 * @task T16284
 */

import { basename } from 'node:path';
import type { Session, SessionAutoEnd } from '@cleocode/contracts';
import { currentWriteActorJson } from '../store/sync/write-actor.js';

/** Starts the note that carries a {@link SessionAutoEnd}. */
const AUTO_END_NOTE = '[Auto-ended] ';

/**
 * The running command by its verbs and flag names. Values are left out: they can hold private text.
 *
 * @param argv - Process arguments (tests).
 * @returns For example `cleo session end --stale --apply`.
 */
export function endingCommand(argv: readonly string[] = process.argv): string {
  const script = basename(argv[1] ?? 'cleo').replace(/\.[cm]?[jt]s$/, '');
  const program = script === 'index' ? 'cleo' : script;
  const rest = argv.slice(2);
  const firstFlag = rest.findIndex((arg) => arg.startsWith('-'));
  const verbs = (firstFlag < 0 ? rest : rest.slice(0, firstFlag))
    .slice(0, 2)
    .filter((arg) => /^[a-z][a-z-]*$/.test(arg));
  const flags = rest.flatMap((arg) => /^--[a-z][a-z-]*/.exec(arg)?.[0] ?? []);
  return [program, ...verbs, ...flags].join(' ');
}

/**
 * The note an automatic end adds to the session it ends.
 *
 * @param end - Why, and when (the session's `endedAt`).
 * @returns The note text.
 * @example
 * ```ts
 * notes: [...(session.notes ?? []), autoEndNote({ reason, at: endedAt })]
 * ```
 */
export function autoEndNote(end: Pick<SessionAutoEnd, 'reason' | 'at'>): string {
  const actor: { session?: string } = JSON.parse(currentWriteActorJson() ?? '{}');
  const record: SessionAutoEnd = {
    ...end,
    command: endingCommand(),
    ...(actor.session && { bySession: actor.session }),
  };
  return AUTO_END_NOTE + JSON.stringify(record);
}

/**
 * The newest automatic end a session's notes record.
 *
 * @param session - The session.
 * @returns The record, or undefined when CLEO never ended it by itself.
 */
export function readAutoEnd(session: Pick<Session, 'notes'>): SessionAutoEnd | undefined {
  const note = session.notes?.findLast((text) => text.startsWith(AUTO_END_NOTE));
  if (!note) return undefined;
  try {
    return JSON.parse(note.slice(AUTO_END_NOTE.length));
  } catch {
    return undefined;
  }
}

/**
 * Of `sessionIds`, those whose recorded program still runs: a harness or shell
 * process bound to the session, a live worker pid, or an unexpired agent lease.
 * A sweep never ends one of these, however long it has been idle (T16284).
 *
 * @param projectRoot - Project root.
 * @param sessionIds - Sessions a sweep is about to end.
 * @param now - Clock, ms.
 * @param probes - Process probes (tests).
 * @returns The ids to keep.
 */
export async function sessionsWithRunningProgram(
  projectRoot: string,
  sessionIds: readonly string[],
  now: number,
  probes: { isAlive?: (pid: number) => boolean; isHarnessLive?: (key: string) => boolean } = {},
): Promise<Set<string>> {
  const running = new Set<string>();
  if (sessionIds.length === 0) return running;
  const { sessionsHeldByBindings } = await import('../store/session-store.js');
  const { sessionsHeldByAgents } = await import('./index.js');
  const byBinding = await sessionsHeldByBindings(sessionIds, projectRoot, probes.isHarnessLive);
  const byAgent = await sessionsHeldByAgents(projectRoot, now, probes.isAlive);
  for (const id of sessionIds) {
    if (byBinding.get(id) === 'live-harness' || byAgent.get(id) === 'live-agent') running.add(id);
  }
  return running;
}
