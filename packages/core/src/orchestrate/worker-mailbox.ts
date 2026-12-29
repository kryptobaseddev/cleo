/**
 * Give back the mailbox of a finished worker and tell its lead what is still in it (T16364).
 *
 * AgentMBX frees a mailbox by itself once its holder's process is gone. A holder that lives on (the
 * worker's own exit hook, a conversation in a shared process) keeps it, so CLEO releases it then,
 * with the lease proof AgentMBX issued. A holder CLEO cannot tie to this worker is left alone. Mail
 * is never moved or deleted here: only the lead's own session may move it.
 *
 * @task T16364
 */

import { providerKeyOf } from '../sessions/session-end-release.js';
import { resolveSessionIdFromEnv } from '../sessions/session-id.js';
import { resolveTerminalKeys } from '../sessions/terminal-identity.js';
import { readProviderBinding } from '../store/session-store.js';
import {
  type AgentMbxClient,
  createAgentMbxClient,
  createProjectAgentMbxClient,
  isMbxReleaseProof,
  type MbxRunner,
  type MbxSession,
  readMailboxState,
  sendWithRetry,
} from './agentmbx.js';
import { parseAttempt, releaseClaimedMailbox } from './lead-records.js';
import {
  isWorkerMailboxOpen,
  saveWorkerEndStep,
  type WorkerMailboxEnd,
  type WorkerRecord,
} from './worker-records.js';

/** What {@link endWorkerMailbox} talks to. */
export interface EndWorkerMailboxDeps {
  /** AgentMBX adapter. Default: the real client. */
  client?: AgentMbxClient;
  /** Process runner of the mailbox list. */
  runner?: MbxRunner;
  /** The caller's environment. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Whether a mailbox holder is this worker: the store binds that harness session to the worker's CLEO
 * session, or it is the caller itself, running as that CLEO session (the worker's exit hook).
 */
async function isWorkerHolder(
  record: WorkerRecord,
  holder: Required<MbxSession>,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const key = providerKeyOf(holder);
  if (!key || !record.sessionId) return false;
  if ((await readProviderBinding(key, cwd)) === record.sessionId) return true;
  return (
    resolveSessionIdFromEnv(env) === record.sessionId &&
    resolveTerminalKeys({ env }).some((own) => own.kind === 'provider' && own.key === key)
  );
}

/**
 * Settle the mailbox of a stopped worker: release it when the worker still holds it, and send the
 * lead one message when mail is left in it. Safe to repeat: each step is stored before it runs, a
 * release whose answer was lost is looked up by its receipt, and the message has one key per worker.
 *
 * @param record - The stopped worker.
 * @param cwd - Project root.
 * @param deps - Adapter, runner and environment.
 * @returns The stored outcome, or `undefined` when there is nothing (more) to do.
 * @task T16364
 */
export async function endWorkerMailbox(
  record: WorkerRecord,
  cwd: string,
  deps: EndWorkerMailboxDeps = {},
): Promise<WorkerMailboxEnd | undefined> {
  const { mailbox, leadMailbox } = record;
  if (!mailbox || !isWorkerMailboxOpen(record)) return record.mailboxEnd;
  const client = deps.client ?? createAgentMbxClient();
  let saved = record.mailboxEnd;
  /** Compare-and-set: a second caller that lost the race stops here. */
  const save = async (next: WorkerMailboxEnd): Promise<boolean> => {
    if (!(await saveWorkerEndStep(record.recordId, 'mailboxEnd', saved, next, cwd))) return false;
    saved = next;
    return true;
  };
  const check = { checks: (saved?.checks ?? 0) + 1, checkedAt: new Date().toISOString() };
  if (!(await save({ ...saved, state: saved?.state ?? 'unconfirmed', ...check }))) return saved;
  const settle = async (next: Partial<WorkerMailboxEnd>): Promise<boolean> =>
    save({ state: 'unconfirmed', ...saved, ...check, reason: undefined, ...next });

  const seen = await readMailboxState(mailbox, deps.runner);
  if (!seen.ok) {
    await settle({ reason: seen.warning });
    return saved;
  }
  const { holder, unread } = seen.value;
  if (saved?.state !== 'free' && saved?.state !== 'released') {
    if (!holder && !saved?.claim) {
      if (!(await settle({ state: 'free' }))) return saved;
    } else {
      if (!saved?.claim && holder) {
        if (!(await isWorkerHolder(record, holder, cwd, deps.env ?? process.env))) {
          await settle({
            state: 'held',
            unread,
            reason: `${holder.cli} session ${holder.session} holds it, and nothing ties that session to this worker, so it was left alone.`,
          });
          return saved;
        }
        const live = await client.holder(mailbox, cwd, 'release');
        const proof = live.ok ? live.value?.releaseProof : undefined;
        if (
          !live.ok ||
          live.value?.cli !== holder.cli ||
          live.value.session !== holder.session ||
          !isMbxReleaseProof(proof)
        ) {
          await settle({
            reason: live.ok ? 'AgentMBX gave no lease proof for the holder.' : live.warning,
          });
          return saved;
        }
        if (!(await settle({ claim: { ...holder, proof } }))) return saved;
      }
      const claim = saved?.claim;
      if (!claim) return saved;
      const released = await releaseClaimedMailbox(
        {
          mailbox,
          session: { cli: claim.cli, session: claim.session },
          proof: claim.proof,
          ...(claim.attempt !== undefined && { attempt: parseAttempt(claim.attempt) }),
        },
        cwd,
        client,
        (_expected, attempt) => settle({ claim: { ...claim, attempt } }),
      );
      // A free mailbox is free, even when no receipt proves which release did it.
      const unproven = holder && released.mailboxWarning ? 'unconfirmed' : 'free';
      const state = released.mailboxReleased ? 'released' : unproven;
      if (!(await settle({ state, reason: released.mailboxWarning })) || state === 'unconfirmed')
        return saved;
    }
  }
  if (saved?.unread !== unread && !(await settle({ unread }))) return saved;
  if (unread === 0 || !leadMailbox || saved?.noticeId) return saved;
  const { outcome } = await sendWithRetry(await createProjectAgentMbxClient(cwd, client), {
    as: leadMailbox,
    to: leadMailbox,
    subject: `${record.taskId}: ${unread} unread in the mailbox of a finished worker`,
    body: `The worker of ${record.taskId} has stopped and its mailbox ${mailbox} still holds ${unread} unread message(s). Nothing was deleted. To take them over, run in your own session: agentmbx identity forward ${mailbox} ${leadMailbox}`,
    idempotencyKey: `cleo-worker-end:${record.recordId}`,
  });
  const noticeId = outcome.ok ? outcome.value.id : null;
  const refusal = outcome.ok ? 'AgentMBX returned no message id' : outcome.warning;
  await settle(
    noticeId
      ? { noticeId }
      : { reason: `Not confirmed that the lead was told about the unread mail: ${refusal}` },
  );
  return saved;
}
