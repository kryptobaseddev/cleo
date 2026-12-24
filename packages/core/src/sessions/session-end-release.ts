/**
 * Give back what a session holds outside the project store before it ends:
 * its AgentMBX mailbox and its project office seat (T15648).
 *
 * Neither release shares a transaction with `cleo.db`, so both run before the
 * end commits, and each is safe to run again: a rerun finds the mailbox or the
 * seat already free and moves on. A release that cannot be proven throws, and
 * the session stays active.
 *
 * @task T15648
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { SessionEndMailbox } from '@cleocode/contracts/operations/session.js';
import { CleoError } from '../errors.js';
import type { AgentMbxClient } from '../orchestrate/agentmbx.js';
import { readProviderBinding } from '../store/session-store.js';
import { resolveTerminalKeys } from './terminal-identity.js';

/** AgentMBX's name for each harness that exports a session id, by that id's variable. */
const MAILBOX_CLI: Readonly<Record<string, string>> = {
  CLAUDE_CODE_SESSION_ID: 'claude',
  CODEX_THREAD_ID: 'codex',
};

/** The part of the AgentMBX adapter a session end needs. */
export interface MailboxReleasePort extends Pick<AgentMbxClient, 'status'> {
  /** Release what `session` holds; `expectedName` must be the released mailbox (T15651). */
  release(
    session: Parameters<AgentMbxClient['release']>[0],
    expectedName?: string,
  ): ReturnType<AgentMbxClient['release']>;
}

/** How a caller can still end a session when AgentMBX itself is broken. */
const mailboxFix = (sessionId: string): string =>
  `Rerun 'cleo session end --session ${sessionId}'; finished steps are skipped. If AgentMBX is broken, prefix it with CLEO_AGENTMBX_DISABLE=1 and release the mailbox yourself.`;

/**
 * Release the mailbox the calling harness holds, and prove it is free.
 *
 * Only the mailbox of the harness session recorded as this CLEO session's own
 * is released. Teammates share one harness session, so a mailbox reached any
 * other way may be someone else's: it is reported as `unchecked`, never taken.
 *
 * The mailbox counts as released only when the adapter verified the receipt
 * and a second status read shows this harness session holds none.
 *
 * @param projectRoot - Project root.
 * @param sessionId - The session being ended.
 * @param port - AgentMBX adapter. Default: the real client.
 * @param env - Environment naming the harness. Default `process.env`.
 * @returns What happened to the mailbox.
 * @throws {CleoError} When the mailbox is, or may still be, held.
 */
export async function releaseSessionMailbox(
  projectRoot: string,
  sessionId: string,
  port?: MailboxReleasePort,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SessionEndMailbox> {
  const key = resolveTerminalKeys({ env }).find((k) => k.kind === 'provider');
  const cli = key && MAILBOX_CLI[key.source];
  if (!cli) {
    return { state: 'unchecked', reason: 'this harness exports no session id AgentMBX knows' };
  }
  if ((await readProviderBinding(key.key, projectRoot)) !== sessionId) {
    return { state: 'unchecked', reason: 'this harness session is not recorded as the ended one' };
  }
  const client = port ?? (await import('../orchestrate/agentmbx.js')).createAgentMbxClient();
  const holder = { cli, session: key.key.slice(`env:${key.source}=`.length) };
  const refuse = (why: string): CleoError =>
    // @sync-invariant none:local-only the mailbox lives in AgentMBX; nothing in cleo.db was written
    new CleoError(ExitCode.GENERAL_ERROR, why, { fix: mailboxFix(sessionId) });

  const before = await client.status(holder);
  // Absent (or disabled) is the one failure that proves there is no lease to
  // release. A timeout does not, so it refuses.
  if (!before.ok && before.warning.startsWith('agentmbx is not installed')) {
    return { state: 'unchecked', reason: before.warning };
  }
  // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
  if (!before.ok) throw refuse(`could not read the mailbox: ${before.warning}`);
  const name = before.value.name;
  if (name === null) return { state: 'not-held' };

  // The adapter owns what a genuine release receipt is (T15651): anything
  // pending, mismatched, detach-only or co-used comes back as a failure. One
  // that took effect anyway is found free by the rerun.
  const released = await client.release(holder, name);
  // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
  if (!released.ok) throw refuse(`${name} was not released: ${released.warning}`);
  const after = await client.status(holder);
  // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
  if (!after.ok) throw refuse(`could not confirm that ${name} was released: ${after.warning}`);
  if (after.value.name !== null) {
    // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
    throw refuse(`${name} is still held by this harness session`);
  }
  return { state: 'released', name };
}

/**
 * Release the project's office seat when the ending session's agent holds it.
 *
 * @param projectRoot - Project root.
 * @param agent - The session's agent identity, if it has one.
 * @returns The epoch released, or `null` when the agent held no seat.
 * @throws {CleoError} When the seat could not be released.
 */
export async function releaseSessionSeat(
  projectRoot: string,
  agent: string | null | undefined,
): Promise<number | null> {
  if (!agent) return null;
  const { currentOfficeProjectId, openOfficeStore, parseOfficeScope, releaseOffice, showOffice } =
    await import('../agents/office.js');
  const projectId = await currentOfficeProjectId(projectRoot);
  if (!projectId) return null;
  const scope = parseOfficeScope('project', projectId);
  const db = await openOfficeStore();
  if (showOffice(db, scope, { eventLimit: 1 }).office.holder !== agent) return null;
  return releaseOffice(db, { scope, agent }).epoch;
}
