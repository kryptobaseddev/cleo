/**
 * Give back what a session holds outside the project store before it ends:
 * its AgentMBX mailbox and its project office seat (T15648).
 *
 * Neither release shares a transaction with `cleo.db`, so both run before the
 * end commits, and each is safe to run again. What is not provably this
 * session's is left as it is, and the session ends and says so (T16738). A
 * release that AgentMBX refuses changed nothing: the session ends too, and says
 * which conversation still holds the mailbox. Only three things keep it active:
 * AgentMBX or the holder did not answer, or was busy; a release was sent and its outcome is
 * unknown while its claim is not known to be over, so ending would throw away
 * the receipt id that settles it; or the read after a verified release does not
 * confirm it.
 *
 * @task T15648
 * @task T16738
 */

import { randomUUID } from 'node:crypto';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { SessionEndMailbox } from '@cleocode/contracts/operations/session.js';
import type { Session } from '@cleocode/contracts/session.js';
import { CleoError } from '../errors.js';
import {
  type AgentMbxClient,
  createAgentMbxClient,
  isMbxReleaseProof,
  MBX_NAME,
  type MbxReleaseProof,
} from '../orchestrate/agentmbx.js';
import { hasLeadRecords } from '../orchestrate/lead-records-dir.js';
import {
  getSession,
  isSessionProvenGone,
  isStillSilent,
  listSessionBindings,
  listSessions,
  readExecutorSnapshot,
  readProviderBinding,
  readSilentHolders,
  type SilentHolders,
  sessionsOfConversation,
} from '../store/session-store.js';
import { resolveSessionIdFromEnv } from './session-id.js';
import { resolveTerminalKeys, TERMINAL_KEY_SOURCES } from './terminal-identity.js';

/** The adapter's warning when AgentMBX is installed but holds no store in this HOME (T15876). */
const NEVER_SET_UP =
  /^agentmbx identity failed \(exit 3\): agentmbx: mailbox is not initialized(?:;|$)/;

/** The part of the AgentMBX adapter a session end needs. */
export type MailboxReleasePort = Pick<
  AgentMbxClient,
  'status' | 'release' | 'releaseReceipt' | 'holder'
>;

/** A mailbox an end is about to release, saved first so a rerun can prove what became of it. */
export interface SessionMailboxClaim {
  name: string;
  /** Provider session holding it. */
  cli: string;
  session: string;
  /** Original issue, captured before submitting a release. Never refresh on retry. */
  proof?: MbxReleaseProof;
  /** A verified receipt was returned for this claim. */
  receipt?: true;
  /** The receipt, and then an explicit unbound read, proved this release. */
  released?: true;
  /** Shown to be this session's when it was saved. Releases before T16760 saved claims without that. */
  checked?: true;
  /** Why AgentMBX's answer to the last release was not accepted. */
  refused?: string;
  /** AgentMBX's id for that release: later ends look its receipt up by it. */
  receiptId?: string;
}

/** A mailbox an ended session left held, until its holder gives it up (T16186). */
export interface OpenMailbox {
  sessionId: string;
  name: string;
  cli: string;
  session: string;
}

/** Inputs of {@link releaseSessionMailbox} beyond the session. */
export interface SessionMailboxOptions {
  /** Claims an interrupted end of this session saved. */
  pending?: readonly SessionMailboxClaim[];
  /** Persist the claims before a release, and the proof after it. */
  save: (claims: readonly SessionMailboxClaim[]) => Promise<void>;
  /** Record the mailboxes this end leaves held, before it reports them `open`. */
  saveOpen: (open: readonly OpenMailbox[]) => Promise<void>;
  /** AgentMBX adapter. Default: the real client. */
  port?: MailboxReleasePort;
  /** The caller's environment. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/** What an end reads of its session. */
type ReleasingSession = Pick<
  Session,
  'id' | 'agentHandle' | 'agentIdentifier' | 'parentSessionId' | 'spawnedBySessionId'
>;

/** A provider session this CLEO session may hold a mailbox through. */
interface Harness {
  cli: string;
  session: string;
  /** The store records it as this session's own, not merely as shared with it. */
  own: boolean;
  /** AgentMBX has no name for this harness, so its "unbound" proves nothing. */
  unmapped?: true;
}

/** The provider session a terminal binding key names, bare or qualified by an agent. */
function harnessOf(key: string, own: boolean): Harness | null {
  const [, envVar, session] = /(?:^|\|)env:([A-Z0-9_]+)=([^|]+)/.exec(key) ?? [];
  if (!envVar || !session) return null;
  const source = TERMINAL_KEY_SOURCES.find((row) => row.envVar === envVar);
  if (source && source.kind !== 'provider') return null; // a pane, tab or CI job
  return source?.mailboxCli
    ? { cli: source.mailboxCli, session, own }
    : { cli: source?.origin ?? envVar, session, own, unmapped: true };
}

/**
 * The provider binding key of an AgentMBX holder, or null for a harness CLEO has no key for.
 *
 * @param holder - Harness and session AgentMBX names as the holder.
 * @returns The key {@link readProviderBinding} takes.
 */
export function providerKeyOf(holder: { cli: string; session: string }): string | null {
  const source = TERMINAL_KEY_SOURCES.find((row) => row.mailboxCli === holder.cli);
  return source ? `env:${source.envVar}=${holder.session}` : null;
}

/** The project's lead records: those of this session, and those of others. */
async function leadRecords(projectRoot: string, sessionId: string) {
  const all = hasLeadRecords(projectRoot)
    ? (await import('../orchestrate/lead-records.js')).listLeadRecords(projectRoot)
    : [];
  const own = all.filter((lead) => lead.cleoSessionId === sessionId);
  return { own, others: all.filter((lead) => !own.includes(lead)) };
}

/**
 * Why a session's agent name does not show that the mailbox and the office seat of that name are
 * its own (T16349): a helper often inherits the lead's `CLEO_AGENT_ID`.
 *
 * @param projectRoot - Project root.
 * @param session - The session being ended.
 * @param silent - Sessions it started beside because they were silent, which contest nothing until
 *   they work again (T16742). Only for a mailbox, which needs its conversation as proof as well.
 * @returns The reason, or null when a lead record names this session or nothing else that may
 *   still run carries the name.
 */
export async function contestedAgentName(
  projectRoot: string,
  session: ReleasingSession,
  silent: SilentHolders = new Map(),
): Promise<string | null> {
  const names = [session.agentHandle, session.agentIdentifier].flatMap((name) =>
    name ? [name.toLowerCase()] : [],
  );
  const leads = await leadRecords(projectRoot, session.id);
  if (names.length === 0 || leads.own.length > 0) return null;
  const same = (name: string | null | undefined): boolean =>
    !!name && names.includes(name.toLowerCase());
  const { leadSeatAgent, leadSeatSession } = await import('./role-guard.js');
  const seat = await leadSeatSession(projectRoot);
  const seatIsSame = !!seat && same(await leadSeatAgent(projectRoot, seat));
  const carries = (other: Session): boolean =>
    same(other.agentHandle) || same(other.agentIdentifier) || (seatIsSame && other.id === seat);
  const why = (id: string): string =>
    `session ${id} has the same agent name, so what that name holds was left alone: a mailbox or office seat stays held`;
  for (const lead of leads.others) {
    if (!same(lead.mailbox)) continue;
    const holder = silent.has(lead.cleoSessionId)
      ? await getSession(lead.cleoSessionId, projectRoot)
      : null;
    if (!holder || !isStillSilent(silent, holder)) return why(lead.cleoSessionId);
  }
  for (const other of await listSessions({ active: true }, projectRoot))
    if (
      other.id !== session.id &&
      carries(other) &&
      !isStillSilent(silent, other) &&
      !(await isSessionProvenGone(other.id, projectRoot))
    )
      return why(other.id);
  // An ancestor counts after its end too: its conversation may still hold the mailbox.
  const seen = new Set([session.id]);
  const above = [session.parentSessionId, session.spawnedBySessionId];
  for (const id of above) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const ancestor = await getSession(id, projectRoot);
    if (!ancestor) continue;
    if (carries(ancestor)) return why(id);
    above.push(ancestor.parentSessionId, ancestor.spawnedBySessionId);
  }
  return null;
}

/**
 * Name the mailboxes of a session recorded in another place, and touch none (T16749). AgentMBX
 * here cannot speak for a holder there, and may not even be set up.
 *
 * @param projectRoot - Project root.
 * @param session - The session being ended.
 * @param pending - Claims an interrupted end of it saved.
 * @returns The outcome, always `unchecked`.
 * @task T16749
 */
export async function leaveSessionMailbox(
  projectRoot: string,
  session: ReleasingSession,
  pending: readonly SessionMailboxClaim[] = [],
): Promise<SessionEndMailbox> {
  const { own } = await leadRecords(projectRoot, session.id);
  const names = new Set([
    ...own.flatMap((lead) => lead.mailbox ?? []),
    ...pending.flatMap((claim) => (claim.released ? [] : claim.name)),
    ...[session.agentHandle, session.agentIdentifier].flatMap((name) => name ?? []),
  ]);
  const reason = 'the session was recorded in another container or on another computer';
  const left = [...names].map((name) => `mailbox ${name}, if this session held it: ${reason}`);
  return { state: 'unchecked', reason, ...(left.length > 0 && { left }) };
}

/**
 * Release every mailbox a session holds, and prove each is free.
 *
 * A mailbox is released only when two things show that this session claimed it
 * (T16760). It is on record: in its lead record, named by its spawn as a worker
 * (T16364), or carrying its agent name (T16349). And a conversation that the
 * store binds to this session holds it. Neither is enough alone: a successor has
 * the same name, and agents share a conversation. The name is no record while it
 * is contested ({@link contestedAgentName}). The caller's own conversation, when
 * `CLEO_SESSION_ID` names this session, counts only for the mailbox of a worker
 * and only while no other active session is recorded there. A claim that an
 * interrupted end saved must pass the same test, or it is never used. Every
 * other mailbox is left alone, and a session with no record ends without reading
 * AgentMBX at all.
 *
 * Before a release is sent, an answer that does not prove the original claim
 * never keeps the session open (T16738): the mailbox stays as it is and `left`
 * names it. That covers a mailbox of another project, one claimed again since,
 * a missing proof, and a harness that AgentMBX has no name or no clear answer for.
 *
 * A mailbox counts as released only on a verified AgentMBX receipt for that
 * claim. After an interrupted end, a claim that is over (the mailbox is free or
 * held under another one) is named in `left`, never called released. One still
 * held under the same claim stays `unresolved` until its receipt is found:
 * every later end looks it up again by id. A status that says "unbound" proves
 * nothing about it, and neither does a disabled AgentMBX.
 * The session's own mailbox stays held, as `open`, when AgentMBX names this
 * very conversation as the holder but cannot verify its process, as from a
 * sandbox, or calls it idle (T16186), when it has no proof of that claim, and
 * when it refuses the release while the same claim still holds it (T16738).
 *
 * @param projectRoot - Project root.
 * @param session - The session being ended.
 * @param options - Saved claims, how to save new ones, adapter and environment.
 * @returns What happened to the mailbox. `unresolved` must not end the session.
 * @throws {CleoError} When AgentMBX does not answer, or a release that was sent stays unproven.
 *   A refused release does not throw.
 */
export async function releaseSessionMailbox(
  projectRoot: string,
  session: ReleasingSession,
  { pending = [], save, saveOpen, port, env = process.env }: SessionMailboxOptions,
): Promise<SessionEndMailbox> {
  const client = port ?? createAgentMbxClient();
  const rerun = `cleo session end --session ${session.id}`;
  const claims: SessionMailboxClaim[] = [];
  /** Never a manual release or a disabled AgentMBX: neither proves whose mailbox it was. */
  const defaultFix = (): string => {
    const shared = claims.some((claim) => !claim.released)
      ? " If it is refused again, another process may share this harness session: 'agentmbx identity list' names it. Close that process, then rerun."
      : '';
    return `Rerun '${rerun}' later: finished steps are skipped and it checks again by itself. Do not claim or release the mailbox by hand; a new holder is never touched.${shared}`;
  };
  const refuse = (why: string, fix = defaultFix()): CleoError =>
    // @sync-invariant none:local-only the mailbox lives in AgentMBX; nothing in cleo.db was written
    new CleoError(ExitCode.GENERAL_ERROR, why, { fix });
  /** What this end does not touch, and why. */
  const left: string[] = [];
  // Absent (or disabled), or never set up in this HOME: the failures that prove
  // there is no lease to release. A timeout does not, so it refuses. A lead record
  // naming a mailbox contradicts "never set up", so that refuses too.
  const absent = (warning: string): boolean => {
    const neverSetUp = NEVER_SET_UP.test(warning) && leads.every((lead) => !lead.mailbox);
    if (!warning.startsWith('agentmbx is not installed') && !neverSetUp) return false;
    const unproven = claims.find((claim) => !claim.released);
    // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
    if (unproven) throw unprovable(unproven, warning);
    return true;
  };
  const unprovable = (claim: SessionMailboxClaim, why: string): CleoError =>
    refuse(
      `an earlier end started to release ${claim.name}, and nothing proves it is free: ${why}`,
      `Rerun '${rerun}' with AgentMBX enabled: it looks for the proof again by itself. Do not claim or release the mailbox by hand.`,
    );

  const names = new Set(
    [session.agentHandle, session.agentIdentifier].filter(
      (name): name is string => !!name && MBX_NAME.test(name),
    ),
  );
  const harnesses: Harness[] = [];
  const { own: leads } = await leadRecords(projectRoot, session.id);
  for (const lead of leads)
    harnesses.push({ cli: lead.providerCli, session: lead.providerSessionId, own: true });
  const silent = await readSilentHolders(session.id, projectRoot);
  const contested = await contestedAgentName(projectRoot, session, silent);
  if (contested) names.clear();
  // T16364: a worker holds the mailbox its spawn named, not one with its session's name. That name
  // passes the same check, and it counts only where a harness of this session holds it.
  const workerBoxes = new Set<string>();
  let contestedBox: string | null = null;
  const rows = await readExecutorSnapshot(projectRoot, session.id);
  const workers = rows.length
    ? (await import('../orchestrate/worker-records.js')).workerRecordsFromRows(
        rows,
        () => undefined,
      )
    : [];
  for (const worker of workers) {
    if (worker.sessionId !== session.id || worker.stoppedAt !== null || !worker.mailbox) continue;
    const box = { ...session, agentHandle: worker.mailbox, agentIdentifier: null };
    const why = await contestedAgentName(projectRoot, box, silent);
    if (why) contestedBox = why;
    else workerBoxes.add(worker.mailbox);
  }
  const recorded = new Set([
    ...names,
    ...workerBoxes,
    ...leads.flatMap((lead) => lead.mailbox ?? []),
  ]);
  for (const { key, kind } of await listSessionBindings(session.id, projectRoot)) {
    // A write under this session's id records its process, whoever made it (T16097).
    if (kind === 'harness' && key.includes('|session:')) continue;
    // Such a provider row stays with a session whose conversation went on as another one (T15649).
    const harness = harnessOf(key, kind === 'provider' && !key.includes('|session:'));
    if (harness) harnesses.push(harness);
  }
  const at = (one: { cli: string; session: string }): string => `${one.cli}:${one.session}`;
  /** The conversations the store binds to this session. */
  const bound = new Set(harnesses.map(at));
  const callerKey = resolveTerminalKeys({ env }).find((key) => key.kind === 'provider');
  const caller = callerKey ? harnessOf(callerKey.key, false) : null;
  const acting = caller && resolveSessionIdFromEnv(env) === session.id ? caller : null;
  if (acting) harnesses.push(acting);
  harnesses.sort((a, b) => Number(b.own) - Number(a.own));
  /** Why nothing proves that this session claimed the mailbox `holder` has, or null when it did. */
  const unproven = async (
    name: string,
    holder: { cli: string; session: string },
  ): Promise<string | null> => {
    if (!recorded.has(name))
      return contested ?? contestedBox ?? 'it is not on record as the mailbox of this session';
    if (
      leads.some(
        (lead) => at({ cli: lead.providerCli, session: lead.providerSessionId }) === at(holder),
      )
    )
      return null;
    const key = providerKeyOf(holder);
    const owner = key && (await readProviderBinding(key, projectRoot));
    if (
      owner &&
      owner !== session.id &&
      (await getSession(owner, projectRoot))?.status === 'active'
    )
      return `it belongs to active session ${owner}`;
    if (bound.has(at(holder))) return null;
    if (!workerBoxes.has(name) || !acting || at(acting) !== at(holder))
      return 'that conversation is not recorded for this session, and the same name proves nothing';
    for (const id of key ? await sessionsOfConversation(key, projectRoot) : [])
      if (id !== session.id && (await getSession(id, projectRoot))?.status === 'active')
        return `session ${id} is active in that conversation`;
    return null;
  };
  for (const claim of pending) {
    const lead = leads.find(
      (one) => one.providerCli === claim.cli && one.providerSessionId === claim.session,
    );
    const doubt =
      claim.checked || claim.released || claim.receipt
        ? null
        : lead?.mailboxProof && lead.mailboxProof.generation !== claim.proof?.generation
          ? 'it is not the claim this lead recorded'
          : await unproven(claim.name, claim);
    // An earlier release took a successor's claim for this session's own (T16760).
    if (doubt)
      left.push(
        `${claim.name}: an earlier end saved a claim of ${claim.cli} session ${claim.session}, and this end did not use it: ${doubt}`,
      );
    else claims.push(claim);
  }
  const taken = claims.length;
  if (recorded.size === 0 && claims.length === 0) {
    const doubt = contested ?? contestedBox;
    if (doubt && left.length === 0) left.push(doubt);
    return {
      state: 'unchecked',
      reason: left.join('; ') || 'no mailbox is on record for this session',
      ...(left.length > 0 && { left }),
    };
  }

  const claimed = (name: string): boolean =>
    claims.some((claim) => claim.name === name && !claim.released);
  /** Place a mailbox held outside this session's own conversation: claim it with proof, or leave it. */
  const place = async (name: string, holder: { cli: string; session: string }): Promise<void> => {
    const doubt = await unproven(name, holder);
    if (doubt) left.push(`${name} is held by ${holder.cli} session ${holder.session}: ${doubt}`);
    else claims.push({ name, cli: holder.cli, session: holder.session });
  };

  const seen = new Set<string>();
  /** A harness of this session gave no clear answer, so its agent name leads to no other holder. */
  let unclear = false;
  for (const { cli, session: id, own, unmapped } of harnesses) {
    if (seen.has(`${cli}:${id}`)) continue;
    seen.add(`${cli}:${id}`);
    const holder = { cli, session: id };
    const status = await client.status(holder);
    if (!status.ok && absent(status.warning)) {
      return { state: 'unchecked', reason: status.warning, ...(left.length > 0 && { left }) };
    }
    // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
    if (!status.ok) throw refuse(`could not read the mailbox: ${status.warning}`);
    const { name, state } = status.value;
    if (unmapped || (name === null && state !== 'unbound')) {
      unclear = true;
      left.push(
        unmapped
          ? `any mailbox of ${cli} session ${id}: CLEO knows no AgentMBX name for that harness`
          : `any mailbox of ${cli} session ${id}: AgentMBX reports it as ${state}, not as unbound`,
      );
      continue;
    }
    if (name === null || claimed(name)) continue;
    if (!recorded.has(name)) {
      left.push(`${name} is not on record as this session's mailbox`);
      continue;
    }
    if (own) claims.push({ name, ...holder });
    else await place(name, holder);
  }
  // Name who holds the mailbox of this agent name elsewhere.
  for (const name of unclear ? [] : names) {
    if (claimed(name)) continue;
    const held = await client.holder(name, projectRoot);
    if (!held.ok && absent(held.warning)) {
      return { state: 'unchecked', reason: held.warning, ...(left.length > 0 && { left }) };
    }
    if (!held.ok) {
      // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
      if (!held.refusal) throw refuse(`could not read who holds ${name}: ${held.warning}`);
      left.push(`${name}: ${held.warning}`);
      continue;
    }
    if (held.value && !seen.has(`${held.value.cli}:${held.value.session}`)) {
      await place(name, held.value);
    }
  }
  if (claims.length === 0) {
    if (left.length > 0) return { state: 'unchecked', reason: left.join('; '), left };
    // A free agent name does not show that no mailbox is held under another one.
    return harnesses.length > 0
      ? { state: 'not-held' }
      : { state: 'unchecked', reason: 'no harness session is recorded for this session' };
  }

  // Saved before the first release: a rerun must know which mailbox to prove
  // free, because the harness no longer names it once a release took effect.
  const open: OpenMailbox[] = [];
  const why = new Set<string>();
  const keepOpen = ({ name, cli, session: harness }: SessionMailboxClaim, reason: string): void => {
    open.push({ sessionId: session.id, name, cli, session: harness });
    why.add(`${cli} session ${harness} holds it, but AgentMBX ${reason.replace(/\.$/, '')}`);
  };
  const holderText = (holder: { cli: string; session: string } | null): string =>
    holder ? `held by ${holder.cli} session ${holder.session}` : 'held by nobody';
  /** The same conversation holds the mailbox under the very claim this end read. */
  const sameClaim = (
    { cli, session: harness, proof }: SessionMailboxClaim,
    now: { cli: string; session: string; releaseProof?: MbxReleaseProof } | null,
  ): boolean =>
    now?.cli === cli &&
    now.session === harness &&
    now.releaseProof?.generation === proof?.generation &&
    now.releaseProof?.seatEpoch === proof?.seatEpoch;
  /** End without a release that is not in doubt, when AgentMBX does not prove the claim. */
  const leaveUnproven = (
    claim: SessionMailboxClaim,
    answer: Extract<Awaited<ReturnType<MailboxReleasePort['holder']>>, { ok: false }>,
  ): void => {
    const holder = answer.unverifiedHolder;
    const names = (one: { cli: string; session: string } | null): boolean =>
      one?.cli === holder?.cli && one?.session === holder?.session;
    if (holder && names(claim) && (holder.state === 'held' || names(caller))) {
      const reasons = {
        held: 'cannot prove the original claim, which may have been made in another project',
        idle: 'has seen no mailbox activity from it for a while',
        unknown: 'cannot verify it from here',
      };
      keepOpen(claim, reasons[holder.state]);
      return;
    }
    // @sync-invariant none:local-only no answer proves nothing; the next end asks again
    if (!answer.refusal) throw refuse(answer.warning);
    left.push(`${claim.name}: ${answer.warning}`);
  };
  for (const claim of claims.slice(taken)) {
    /** Nothing was sent for this claim, so it can be dropped without a trace. */
    const drop = (): void => {
      claims.splice(claims.indexOf(claim), 1);
    };
    const held = await client.holder(claim.name, projectRoot, 'release');
    if (!held.ok) {
      leaveUnproven(claim, held);
      drop();
      continue;
    }
    if (
      held.value?.cli !== claim.cli ||
      held.value.session !== claim.session ||
      !isMbxReleaseProof(held.value.releaseProof)
    ) {
      left.push(`${claim.name} is ${holderText(held.value)}, so this session's claim is over`);
      drop();
      continue;
    }
    const proof = held.value.releaseProof;
    // The process that checked the claim of a lead may be gone; what it saved decides.
    const other = leads.find(
      (lead) =>
        lead.providerCli === claim.cli &&
        lead.providerSessionId === claim.session &&
        (lead.mailbox !== claim.name ||
          lead.mailboxProof?.generation !== proof.generation ||
          lead.mailboxProof.seatEpoch !== proof.seatEpoch),
    );
    if (other) {
      if (other.mailbox === claim.name && !other.mailboxProof)
        keepOpen(claim, 'gave no proof of the claim when the lead started');
      else left.push(`${claim.name} is not held under the claim this lead recorded`);
      drop();
      continue;
    }
    claim.proof = proof;
    claim.checked = true;
    if (proof.callerRequestId) claim.receiptId = randomUUID();
  }
  if (claims.length > taken) await save(claims);
  for (const [index, claim] of claims.entries()) {
    const { name, cli, session: id, released: proven } = claim;
    if (proven) continue;
    const { proof } = claim;
    if (!isMbxReleaseProof(proof)) {
      // @sync-invariant none:local-only unresolved legacy claims cannot borrow today's lease
      throw unprovable(claim, 'the saved claim has no original generation and seat epoch');
    }
    const base = { name, cli, session: id, proof, checked: true as const };
    let requestId = proof.callerRequestId ? claim.receiptId : undefined;
    if (!claim.receipt && pending.includes(claim)) {
      const found = claim.receiptId
        ? await client.releaseReceipt(claim.receiptId, { cli, session: id }, name, proof)
        : null;
      if (found?.ok && found.value === 'proven') {
        claims[index] = { ...base, receipt: true };
        await save(claims);
      } else {
        // Release again only when that operation was explicitly refused or never recorded.
        // A lost response (or a crash before saving the id) leaves the
        // original request in doubt even when the same holder is visible.
        const settled = found?.ok && (found.value === 'refused' || found.value === 'missing');
        const now = await client.holder(name, projectRoot, 'release');
        if (!now.ok) {
          // While the release is in doubt, only its receipt id can settle it.
          // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
          if (!settled) throw unprovable(claim, now.warning);
          leaveUnproven(claim, now);
          continue;
        }
        const lookup = !claim.receiptId
          ? 'AgentMBX returned no receipt id for it'
          : found?.ok
            ? `receipt ${claim.receiptId} is ${found.value}`
            : (found?.warning ?? '');
        const inDoubt = `it is ${holderText(now.value)}, but no receipt proves that this session released it: ${lookup}${claim.refused ? ` (${claim.refused})` : ''}`;
        // The claim is over, and a release still under way is fenced to it. Absence is no
        // release, so this never says released, and a later claim is never touched.
        if (!sameClaim(claim, now.value)) {
          left.push(`${name}: this session's claim is over; ${inDoubt}`);
          continue;
        }
        // Reuse the exact ID after a miss, even if a delayed first send races this one.
        // Only a definitive refusal allows a new request against the same lease.
        if (found?.ok && found.value === 'refused' && proof.callerRequestId) {
          requestId = randomUUID();
          claims[index] = { ...base, receiptId: requestId };
          await save(claims);
        }
        if (!settled) {
          return {
            state: 'unresolved',
            name,
            reason: inDoubt,
            ...(claim.receiptId && { receiptId: claim.receiptId }),
          };
        }
      }
    }
    // The adapter verifies the receipt: completed, released, not co-used, and
    // for exactly this mailbox and provider session.
    if (!claims[index]?.receipt) {
      const send = () =>
        client.release({ cli, session: id }, name, proof.seatEpoch, proof.generation, requestId);
      let released = await send();
      if (!released.ok && released.refusal === 'caller-unchecked') {
        // A loaded machine passes this at the next look. Nothing was released, so ask once more.
        if (requestId) {
          requestId = randomUUID();
          claims[index] = { ...base, receiptId: requestId };
          await save(claims);
        }
        released = await send();
      }
      claims[index] = released.ok
        ? { ...base, receipt: true }
        : {
            ...base,
            refused: released.warning,
            ...(requestId
              ? { receiptId: requestId }
              : released.receiptId && { receiptId: released.receiptId }),
          };
      await save(claims);
      if (!released.ok) {
        // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
        if (!released.refusal) throw refuse(`${name} was not released: ${released.warning}`);
        // A refusal changed nothing, but does not say who holds it: a server that only shares
        // the mailbox answers LEAD_CLAIM_STALE just like one whose claim was replaced.
        const now = await client.holder(name, projectRoot, 'release');
        if (!now.ok) leaveUnproven(claim, now);
        else if (sameClaim(claim, now.value))
          keepOpen(
            claim,
            released.refusal === 'seat-moved'
              ? 'refuses to release it because the lead seat moved since it was claimed'
              : `refuses to release it: ${released.warning}`,
          );
        else
          left.push(
            `${name} is ${holderText(now.value)}${now.value ? ' under another claim' : ''}, so this session's claim is over`,
          );
        continue;
      }
    }
    const after = await client.status({ cli, session: id });
    // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
    if (!after.ok) throw refuse(`could not confirm that ${name} was released: ${after.warning}`);
    if (after.value.name !== null || after.value.state !== 'unbound') {
      // Still bound, so that receipt proves nothing: the next try needs a new one.
      if (after.value.name !== null) {
        claims[index] = { ...base };
        await save(claims);
      }
      // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
      throw refuse(
        `AgentMBX does not report this harness session as unbound after releasing ${name} (${after.value.name ?? after.value.state})`,
      );
    }
    claims[index] = { ...base, receipt: true, released: true };
    await save(claims);
  }
  const released = [
    ...new Set(claims.filter((claim) => claim.released).map((claim) => claim.name)),
  ].join(', ');
  const untouched = left.length > 0 && { left };
  if (open.length === 0)
    return released
      ? { state: 'released', name: released, ...untouched }
      : { state: 'unchecked', reason: left.join('; '), ...untouched };
  await saveOpen(open);
  return {
    state: 'open',
    name: open.map(({ name }) => name).join(', '),
    reason: `${[...why].join('; ')}${released && `; released ${released}`}`,
    ...untouched,
  };
}

/**
 * The open mailboxes that are still held as recorded. One that is free, or that
 * another session holds by now, is settled; a new holder is only ever read.
 *
 * @param projectRoot - Project root.
 * @param open - What earlier ends recorded.
 * @param port - AgentMBX adapter. Default: the real client.
 * @returns The entries to keep.
 * @task T16186
 */
export async function stillOpenMailboxes(
  projectRoot: string,
  open: readonly OpenMailbox[],
  port: Pick<MailboxReleasePort, 'holder'> = createAgentMbxClient(),
): Promise<OpenMailbox[]> {
  const kept: OpenMailbox[] = [];
  for (const entry of open) {
    const read = await port.holder(entry.name, projectRoot, 'release');
    const now = read.ok ? read.value : read.unverifiedHolder;
    // An unreadable answer settles nothing.
    if (now === undefined || (now?.cli === entry.cli && now.session === entry.session))
      kept.push(entry);
  }
  return kept;
}

/** The project office, open, or null outside a project. */
async function openProjectOffice(projectRoot: string) {
  const { currentOfficeProjectId, openOfficeStore, parseOfficeScope, releaseOffice, showOffice } =
    await import('../agents/office.js');
  const projectId = await currentOfficeProjectId(projectRoot);
  if (!projectId) return null;
  const scope = parseOfficeScope('project', projectId);
  const db = await openOfficeStore();
  return {
    read: () => showOffice(db, scope, { eventLimit: 1 }).office,
    release: (agent: string, expectedEpoch: number) =>
      releaseOffice(db, { scope, agent, expectedEpoch }),
  };
}

/**
 * The epoch at which the ending session's agent holds the project office seat.
 *
 * @param projectRoot - Project root.
 * @param agent - The session's agent identity, if it has one.
 * @returns The epoch, or `null` when the agent holds no seat.
 */
export async function readSessionSeat(
  projectRoot: string,
  agent: string | null | undefined,
): Promise<number | null> {
  const seat = agent ? (await openProjectOffice(projectRoot))?.read() : null;
  return seat?.holder === agent ? (seat?.epoch ?? null) : null;
}

/**
 * Release the project's office seat at the epoch the end first saw it held.
 * A seat held by somebody else, or at another epoch, has moved: it is left as it
 * is, and that never keeps the session open (T16738).
 *
 * @param projectRoot - Project root.
 * @param agent - The session's agent identity, if it has one.
 * @param epoch - What {@link readSessionSeat} returned when the end began.
 * @returns The epoch released, `null` when there was no seat to release, or in `left` who holds it.
 * @throws {CleoError} When the seat could not be released.
 */
export async function releaseSessionSeat(
  projectRoot: string,
  agent: string | null | undefined,
  epoch: number | null,
): Promise<{ released: number | null; left?: string }> {
  if (!agent || epoch === null) return { released: null };
  const office = await openProjectOffice(projectRoot);
  const seat = office?.read();
  if (seat?.holder && (seat.holder !== agent || seat.epoch !== epoch))
    return {
      released: null,
      left: `the project office seat is held by ${seat.holder} at epoch ${seat.epoch}; this end began at epoch ${epoch}`,
    };
  if (seat?.holder) office?.release(agent, epoch);
  return { released: epoch };
}
