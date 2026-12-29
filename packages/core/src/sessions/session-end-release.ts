/**
 * Give back what a session holds outside the project store before it ends:
 * its AgentMBX mailbox and its project office seat (T15648).
 *
 * Neither release shares a transaction with `cleo.db`, so both run before the
 * end commits, and each is safe to run again. A release that cannot be proven
 * throws, and the session stays active.
 *
 * @task T15648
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
  listSessionBindings,
  listSessions,
  readExecutorSnapshot,
  readProviderBinding,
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
  /** Why AgentMBX's answer to the last release was not accepted. */
  refused?: string;
  /** AgentMBX's id for that release: later ends look its receipt up by it. */
  receiptId?: string;
  /** Seen gone with no receipt. From then on only the receipt itself settles it. */
  absent?: true;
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
 * @returns The reason, or null when a lead record names this session or nothing else that may
 *   still run carries the name.
 */
export async function contestedAgentName(
  projectRoot: string,
  session: ReleasingSession,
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
  const lead = leads.others.find((one) => same(one.mailbox));
  if (lead) return why(lead.cleoSessionId);
  for (const other of await listSessions({ active: true }, projectRoot))
    if (
      other.id !== session.id &&
      carries(other) &&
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
 * Release every mailbox a session holds, and prove each is free.
 *
 * Only a mailbox on record for this session is ever released: the one in its
 * lead record, the one its spawn named for it as a worker (T16364), the one
 * that carries its agent name, or one that an interrupted end saved (T16349). Agents share a conversation, so holding a mailbox through
 * the same one proves nothing: any other mailbox there is left alone, and a
 * session with no such record ends without reading AgentMBX at all. The agent
 * name is no such record while it is contested ({@link contestedAgentName}).
 * The harness sessions bound to it only lead to the holder. The caller's own
 * counts only when `CLEO_SESSION_ID` names this session. A recorded mailbox
 * nobody can place is refused, and so is a harness AgentMBX has no name for:
 * whether it holds one is unknown.
 *
 * A mailbox counts as released only on a verified AgentMBX receipt for that
 * claim. One an interrupted end left behind that is now free, or held by a
 * successor, stays `unresolved` until its receipt is found: every later end
 * looks it up again by id.
 * Every status read must say "unbound" outright, and even that proves nothing
 * about a claim whose release was started: a retry with no proof, AgentMBX
 * disabled included, is refused.
 * One exception ends the session with its mailbox still held, as `open`: no
 * release was started, and AgentMBX names this very conversation as the holder
 * but cannot verify its process, as from a sandbox, or calls it idle (T16186).
 *
 * @param projectRoot - Project root.
 * @param session - The session being ended.
 * @param options - Saved claims, how to save new ones, adapter and environment.
 * @returns What happened to the mailbox. `unresolved` must not end the session.
 * @throws {CleoError} When a mailbox is, or may still be, held.
 */
export async function releaseSessionMailbox(
  projectRoot: string,
  session: ReleasingSession,
  { pending = [], save, saveOpen, port, env = process.env }: SessionMailboxOptions,
): Promise<SessionEndMailbox> {
  const client = port ?? createAgentMbxClient();
  const rerun = `cleo session end --session ${session.id}`;
  const claims: SessionMailboxClaim[] = [...pending];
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
  const unresolved = (name: string, holder: { cli: string; session: string }): CleoError =>
    refuse(
      `cannot tell whether ${name}, held by ${holder.cli} session ${holder.session}, is this session's mailbox`,
    );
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
  const contested = await contestedAgentName(projectRoot, session);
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
    const why = await contestedAgentName(projectRoot, box);
    if (why) contestedBox = why;
    else workerBoxes.add(worker.mailbox);
  }
  const recorded = new Set([
    ...names,
    ...workerBoxes,
    ...leads.flatMap((lead) => lead.mailbox ?? []),
  ]);
  if (recorded.size === 0 && claims.length === 0)
    return {
      state: 'unchecked',
      reason: contested ?? contestedBox ?? 'no mailbox is on record for this session',
    };
  for (const { key, kind } of await listSessionBindings(session.id, projectRoot)) {
    const harness = harnessOf(key, kind === 'provider');
    if (harness) harnesses.push(harness);
  }
  const callerKey = resolveTerminalKeys({ env }).find((key) => key.kind === 'provider');
  const caller = callerKey ? harnessOf(callerKey.key, false) : null;
  if (caller && resolveSessionIdFromEnv(env) === session.id) harnesses.push(caller);
  harnesses.sort((a, b) => Number(b.own) - Number(a.own));

  const foreign: string[] = [];
  const claimed = (name: string): boolean =>
    claims.some((claim) => claim.name === name && !claim.released);
  /** Place a mailbox no record ties to this session: claim it, leave it, or refuse. */
  const place = async (name: string, holder: { cli: string; session: string }): Promise<void> => {
    const key = providerKeyOf(holder);
    const owner = key && (await readProviderBinding(key, projectRoot));
    if (owner && owner !== session.id) {
      if ((await getSession(owner, projectRoot))?.status === 'active') {
        foreign.push(`${name} belongs to active session ${owner}`);
        return;
      }
    }
    // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
    if (!names.has(name) && !workerBoxes.has(name)) throw unresolved(name, holder);
    claims.push({ name, cli: holder.cli, session: holder.session });
  };

  const seen = new Set<string>();
  for (const { cli, session: id, own, unmapped } of harnesses) {
    if (seen.has(`${cli}:${id}`)) continue;
    seen.add(`${cli}:${id}`);
    const holder = { cli, session: id };
    const status = await client.status(holder);
    if (!status.ok && absent(status.warning)) {
      return { state: 'unchecked', reason: status.warning };
    }
    // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
    if (!status.ok) throw refuse(`could not read the mailbox: ${status.warning}`);
    if (unmapped) {
      // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
      throw refuse(
        `cannot tell whether ${cli} session ${id} holds a mailbox: CLEO knows no AgentMBX name for that harness`,
      );
    }
    const { name, state } = status.value;
    if (name === null && state !== 'unbound') {
      // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
      throw refuse(`AgentMBX reports ${cli} session ${id} as ${state}, not as unbound`);
    }
    if (name === null || claimed(name)) continue;
    if (!recorded.has(name)) {
      foreign.push(`${name} is not on record as this session's mailbox`);
      continue;
    }
    if (own) claims.push({ name, ...holder });
    else await place(name, holder);
  }
  // The agent's own mailbox, held through a harness the store never saw.
  for (const name of names) {
    if (claimed(name)) continue;
    const held = await client.holder(name, projectRoot);
    if (!held.ok && absent(held.warning)) return { state: 'unchecked', reason: held.warning };
    // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
    if (!held.ok) throw refuse(`could not read who holds ${name}: ${held.warning}`);
    if (held.value && !seen.has(`${held.value.cli}:${held.value.session}`)) {
      await place(name, held.value);
    }
  }
  if (claims.length === 0) {
    if (foreign.length > 0) return { state: 'unchecked', reason: foreign.join('; ') };
    // A free agent name does not show that no mailbox is held under another one.
    return harnesses.length > 0
      ? { state: 'not-held' }
      : { state: 'unchecked', reason: 'no harness session is recorded for this session' };
  }

  // Saved before the first release: a rerun must know which mailbox to prove
  // free, because the harness no longer names it once a release took effect.
  const open: OpenMailbox[] = [];
  const why = new Set<string>();
  for (const claim of claims.slice(pending.length)) {
    const held = await client.holder(claim.name, projectRoot, 'release');
    const unverified = held.ok ? undefined : held.unverifiedHolder;
    if (
      unverified &&
      [claim, caller].every(
        (one) => one?.cli === unverified.cli && one.session === unverified.session,
      )
    ) {
      const { name, cli, session: harness } = claim;
      open.push({ sessionId: session.id, name, cli, session: harness });
      why.add(
        unverified.state === 'idle'
          ? 'has seen no mailbox activity from it for a while'
          : 'cannot verify it from here',
      );
      claims.splice(claims.indexOf(claim), 1);
      continue;
    }
    // @sync-invariant none:local-only a missing lease proof must prevent submission
    if (!held.ok) throw refuse(held.warning);
    if (
      held.value?.cli !== claim.cli ||
      held.value.session !== claim.session ||
      !isMbxReleaseProof(held.value.releaseProof)
    ) {
      // @sync-invariant none:local-only never infer authority from a later seat
      throw refuse(`AgentMBX could not confirm the original lease for ${claim.name}.`);
    }
    const proof = held.value.releaseProof;
    for (const lead of leads) {
      if (lead.providerCli !== claim.cli || lead.providerSessionId !== claim.session) continue;
      if (
        lead.mailbox !== claim.name ||
        lead.mailboxProof?.generation !== proof.generation ||
        lead.mailboxProof.seatEpoch !== proof.seatEpoch
      ) {
        // @sync-invariant none:local-only the process that checked this claim may already be gone
        throw refuse(`The original lead claim for ${claim.name} could not be verified.`);
      }
    }
    claim.proof = proof;
    if (proof.callerRequestId) claim.receiptId = randomUUID();
  }
  if (claims.length > pending.length) await save(claims);
  for (const [index, claim] of claims.entries()) {
    const { name, cli, session: id, released: proven } = claim;
    if (proven) continue;
    const { proof } = claim;
    if (!isMbxReleaseProof(proof)) {
      // @sync-invariant none:local-only unresolved legacy claims cannot borrow today's lease
      throw unprovable(claim, 'the saved claim has no original generation and seat epoch');
    }
    let requestId = proof.callerRequestId ? claim.receiptId : undefined;
    if (!claim.receipt && pending.includes(claim)) {
      const found = claim.receiptId
        ? await client.releaseReceipt(claim.receiptId, { cli, session: id }, name, proof)
        : null;
      if (found?.ok && found.value === 'proven') {
        claims[index] = { name, cli, session: id, proof, receipt: true };
        await save(claims);
      } else {
        const now = await client.holder(name, projectRoot, 'release');
        // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
        if (!now.ok) throw unprovable(claim, now.warning);
        const ours =
          now.value?.cli === cli &&
          now.value.session === id &&
          now.value.releaseProof?.generation === proof.generation &&
          now.value.releaseProof.seatEpoch === proof.seatEpoch;
        // Absence is no release, and neither is a later claim by this harness: once
        // gone, only the old receipt settles it. A new holder is never touched.
        // Release again only when that operation was explicitly refused or never recorded.
        // A lost response (or a crash before saving the id) leaves the
        // original request in doubt even when the same holder is visible.
        const settled = found?.ok && (found.value === 'refused' || found.value === 'missing');
        // Reuse the exact ID after a miss, even if a delayed first send races this one.
        // Only a definitive refusal allows a new request against the same lease.
        if (
          ours &&
          !claim.absent &&
          found?.ok &&
          found.value === 'refused' &&
          proof.callerRequestId
        ) {
          requestId = randomUUID();
          claims[index] = { name, cli, session: id, proof, receiptId: requestId };
          await save(claims);
        }
        if (!ours || claim.absent || !settled) {
          if (!ours && !claim.absent) {
            claims[index] = { ...claim, absent: true };
            await save(claims);
          }
          const holder = now.value
            ? `held by ${now.value.cli} session ${now.value.session}`
            : 'held by nobody';
          const lookup = !claim.receiptId
            ? 'AgentMBX returned no receipt id for it'
            : found?.ok
              ? `receipt ${claim.receiptId} is ${found.value}`
              : (found?.warning ?? '');
          return {
            state: 'unresolved',
            name,
            reason: `it is ${holder}, but no receipt proves that this session released it: ${lookup}${claim.refused ? ` (${claim.refused})` : ''}`,
            ...(claim.receiptId && { receiptId: claim.receiptId }),
          };
        }
      }
    }
    // The adapter verifies the receipt: completed, released, not co-used, and
    // for exactly this mailbox and provider session.
    if (!claims[index]?.receipt) {
      const released = await client.release(
        { cli, session: id },
        name,
        proof.seatEpoch,
        proof.generation,
        requestId,
      );
      claims[index] = released.ok
        ? { name, cli, session: id, proof, receipt: true }
        : {
            name,
            cli,
            session: id,
            proof,
            refused: released.warning,
            ...(requestId
              ? { receiptId: requestId }
              : released.receiptId && { receiptId: released.receiptId }),
          };
      await save(claims);
      // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
      if (!released.ok) throw refuse(`${name} was not released: ${released.warning}`);
    }
    const after = await client.status({ cli, session: id });
    // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
    if (!after.ok) throw refuse(`could not confirm that ${name} was released: ${after.warning}`);
    if (after.value.name !== null || after.value.state !== 'unbound') {
      // Still bound, so that receipt proves nothing: the next try needs a new one.
      if (after.value.name !== null) {
        claims[index] = { name, cli, session: id, proof };
        await save(claims);
      }
      // @sync-invariant none:local-only the mailbox lives in AgentMBX, outside cleo.db
      throw refuse(
        `AgentMBX does not report this harness session as unbound after releasing ${name} (${after.value.name ?? after.value.state})`,
      );
    }
    claims[index] = { name, cli, session: id, proof, receipt: true, released: true };
    await save(claims);
  }
  const released = [...new Set(claims.map((claim) => claim.name))].join(', ');
  if (open.length === 0) return { state: 'released', name: released };
  await saveOpen(open);
  return {
    state: 'open',
    name: open.map(({ name }) => name).join(', '),
    reason: `AgentMBX names this conversation as the holder but ${[...why].join(' and ')}${released && `; released ${released}`}`,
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
 * The seat already left is fine; one the same agent holds at another epoch was
 * claimed again, possibly by its successor, and is refused.
 *
 * @param projectRoot - Project root.
 * @param agent - The session's agent identity, if it has one.
 * @param epoch - What {@link readSessionSeat} returned when the end began.
 * @returns The epoch released, or `null` when there was no seat to release.
 * @throws {CleoError} When the seat could not be released.
 */
export async function releaseSessionSeat(
  projectRoot: string,
  agent: string | null | undefined,
  epoch: number | null,
): Promise<number | null> {
  if (!agent || epoch === null) return null;
  const office = await openProjectOffice(projectRoot);
  if (office && office.read().holder === agent) office.release(agent, epoch);
  return epoch;
}
