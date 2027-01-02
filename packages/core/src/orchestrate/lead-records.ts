/**
 * Lead records (T14363): one running no-hands lead per epic.
 *
 * `cleo orchestrate lead` writes `<cleoDir>/leads/<epicId>.json` once the
 * lead is admitted. The record names every process that keeps the lead
 * alive, each with its start time: the `cleo` CLI (it waits in the owner's
 * terminal for an interactive lead) and the `claude` lead process itself. The
 * lead is alive while ANY of them lives with the start time recorded for it,
 * so "one lead per epic" holds for as long as the lead runs (not for a claim
 * lease that only the holder's activity renews), and a reused pid, whose start time
 * differs, never blocks the epic.
 *
 * A lead killed before its `SessionEnd` hook ran (SIGKILL, OOM), or one whose
 * Orca terminal was closed after its session ended (T14513), leaves its record
 * behind. {@link reapDeadLeads}, run by the next `cleo orchestrate lead` (which
 * reports what it reaped under `data.lead.reaped`) and by `cleo orchestrate
 * status`, releases such a lead's mailbox, ends its CLEO session unless it has
 * already ended (freeing the epic claim), removes its temp directory (which
 * may hold the mbx env) and deletes the record.
 *
 * The file is local runtime state (a pid means nothing on another device).
 *
 * @task T14363
 * @epic T14351
 */

import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { AgentLifetime, LeadMode } from '@cleocode/contracts';
import {
  type OrcaLeadTerminal,
  orcaLeadTerminalSchema,
} from '@cleocode/contracts/orca-execution.js';
import { type ProcessLiveness, probeProcess } from '@cleocode/worktree';
import { withLockSync } from '../store/lock.js';
import { endSession, getSession } from '../store/session-store.js';
import {
  type AgentMbxClient,
  createAgentMbxClient,
  isMbxReleaseProof,
  type MbxReleaseProof,
  type MbxSession,
} from './agentmbx.js';
import { leadRecordsDir } from './lead-records-dir.js';

/** One process of a lead, identified by pid AND start time (pids are reused). */
export interface LeadProcess {
  /** `cli` (the `cleo orchestrate lead` process) or `lead` (the provider process). */
  readonly role: 'cli' | 'lead';
  readonly pid: number;
  /** `ps -o lstart` at record time; `null` when it could not be read. */
  readonly startedAt: string | null;
}

/** The reaper records the attempt before dispatch. A lost response cannot authorize another release. */
export interface MailboxAttempt {
  /** Lease the release was sent for. */
  proof: MbxReleaseProof;
  /** AgentMBX's id for the release: a later cleanup looks its receipt up by it. */
  receiptId?: string;
  /** The receipt proved the release. */
  confirmed?: true;
}

/**
 * Read a saved release attempt.
 *
 * @param value - The stored JSON value.
 * @returns The attempt, or `null` when it is malformed, which blocks further releases.
 */
export function parseAttempt(value: unknown): MailboxAttempt | null {
  if (!value || typeof value !== 'object') return null;
  const proof: unknown = Reflect.get(value, 'proof');
  const id: unknown = Reflect.get(value, 'receiptId');
  const confirmed: unknown = Reflect.get(value, 'confirmed');
  if (
    !isMbxReleaseProof(proof) ||
    (id !== undefined && typeof id !== 'string') ||
    (confirmed !== undefined && confirmed !== true)
  )
    return null;
  return {
    proof,
    ...(id && typeof id === 'string' ? { receiptId: id } : {}),
    ...(confirmed === true && { confirmed: true }),
  };
}

/** One running lead. */
export interface LeadRecord {
  /** Epic the lead runs. */
  readonly epicId: string;
  /** A lead is always `persistent` (T16374); a record written before has neither field. */
  readonly lifetime?: AgentLifetime;
  /** Its role. */
  readonly role?: 'lead';
  /** Processes that keep the lead alive: the CLI and the lead, with start times. */
  readonly processes: readonly LeadProcess[];
  /** Verified Orca owner terminal, recorded with its supervisor before release. */
  readonly terminal?: OrcaLeadTerminal;
  /** How the lead runs. */
  readonly mode: LeadMode;
  /** The lead's own CLEO session (holds the epic claim). */
  readonly cleoSessionId: string;
  /** The lead's provider session (`claude --session-id`), the mailbox holder. */
  readonly providerSessionId: string;
  /** Provider CLI of the lead (`claude`). */
  readonly providerCli: string;
  /** Intended epic mailbox; dispatch verifies the provider holds it before use. */
  readonly mailbox: string | null;
  /** Issuing lease pinned at live verification. Never infer it from a dead lead. */
  readonly mailboxProof?: MbxReleaseProof | null;
  /** Missing before the first attempt. A malformed attempt blocks further release. */
  readonly mailboxAttempt?: MailboxAttempt | null;
  /** A detached lead's private temp directory, or `null`. */
  readonly tempDir: string | null;
  /** ISO start time. */
  readonly startedAt: string;
  /** Signing broker Unix socket path owned by this lead (T15383). */
  readonly brokerSocketPath?: string | null;
  /** OS PID of the signing broker hosting this lead's keys (T15383). */
  readonly brokerPid?: number | null;
  /** Canonical OS start time of `brokerPid` verified before any SIGTERM (T15383). */
  readonly brokerStartTime?: string | null;
}

/** Task ids are plain words; anything else never reaches a file name. */
const EPIC_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Path of one epic's lead record. */
function recordPath(projectRoot: string, epicId: string): string {
  // @sync-invariant none:local-only a lead record is a local file; a malformed id never reaches a path
  if (!EPIC_ID.test(epicId)) throw new Error(`invalid epic id for a lead record: ${epicId}`);
  return join(leadRecordsDir(projectRoot), `${epicId}.json`);
}

/** Parse a record, or `null` when the file is not one. */
function parseRecord(text: string): LeadRecord | null {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null) return null;
    const get = (key: string): unknown => Reflect.get(value, key);
    const str = (key: string): string | null => {
      const v = get(key);
      return typeof v === 'string' ? v : null;
    };
    const savedProof = get('mailboxProof');
    const rawProcesses = get('processes');
    const epicId = str('epicId');
    const cleoSessionId = str('cleoSessionId');
    const providerSessionId = str('providerSessionId');
    if (!Array.isArray(rawProcesses) || !epicId || !cleoSessionId || !providerSessionId) {
      return null;
    }
    const processes: LeadProcess[] = [];
    const terminal = orcaLeadTerminalSchema.safeParse(get('terminal'));
    for (const p of rawProcesses) {
      if (typeof p !== 'object' || p === null) continue;
      const pid: unknown = Reflect.get(p, 'pid');
      const startedAt: unknown = Reflect.get(p, 'startedAt');
      if (typeof pid !== 'number') continue;
      processes.push({
        role: Reflect.get(p, 'role') === 'lead' ? 'lead' : 'cli',
        pid,
        startedAt: typeof startedAt === 'string' ? startedAt : null,
      });
    }
    return {
      epicId,
      lifetime: 'persistent',
      role: 'lead',
      processes,
      ...(terminal.success ? { terminal: terminal.data } : {}),
      mode: get('mode') === 'detached' ? 'detached' : 'interactive',
      cleoSessionId,
      providerSessionId,
      providerCli: str('providerCli') ?? 'claude',
      mailbox: str('mailbox'),
      ...(savedProof !== undefined && {
        mailboxProof: isMbxReleaseProof(savedProof) ? savedProof : null,
      }),
      ...(get('mailboxAttempt') !== undefined && {
        mailboxAttempt: parseAttempt(get('mailboxAttempt')),
      }),
      tempDir: str('tempDir'),
      startedAt: str('startedAt') ?? '',
      ...(typeof get('brokerSocketPath') === 'string'
        ? { brokerSocketPath: get('brokerSocketPath') as string }
        : {}),
      ...(typeof get('brokerPid') === 'number' ? { brokerPid: get('brokerPid') as number } : {}),
      ...(typeof get('brokerStartTime') === 'string'
        ? { brokerStartTime: get('brokerStartTime') as string }
        : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Write (or replace) an epic's lead record.
 *
 * @param projectRoot - Project root.
 * @param record - The record.
 * @task T14363
 */
export function writeLeadRecord(projectRoot: string, record: LeadRecord): void {
  const file = recordPath(projectRoot, record.epicId);
  withLockSync(file, () => {
    // A child may have verified its lease while the launcher was saving its PID or temp directory.
    const current = readLeadRecord(projectRoot, record.epicId);
    writeRecordFile(
      file,
      current && sameLead(current, record) && current.mailboxProof !== undefined
        ? { ...record, mailboxProof: current.mailboxProof, mailboxAttempt: current.mailboxAttempt }
        : record,
    );
  });
}

function writeRecordFile(file: string, record: LeadRecord): void {
  const staged = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(staged, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(staged, file);
  } finally {
    rmSync(staged, { force: true });
  }
}

function sameLead(a: LeadRecord, b: LeadRecord): boolean {
  return (
    a.cleoSessionId === b.cleoSessionId &&
    a.providerSessionId === b.providerSessionId &&
    a.providerCli === b.providerCli &&
    a.mailbox === b.mailbox &&
    a.startedAt === b.startedAt
  );
}

function sameClaim(a: MbxReleaseProof | null | undefined, b: MbxReleaseProof): boolean {
  return a?.generation === b.generation && a.seatEpoch === b.seatEpoch;
}

/** Pin the verified live holder once. Cleanup must never adopt a replacement's claim.
 * @internal
 */
export async function rememberLeadMailbox(
  record: LeadRecord,
  root: string,
  client: AgentMbxClient,
): Promise<boolean> {
  if (!record.mailbox) return false;
  const holder = await client.holder(record.mailbox, root, 'release');
  if (
    !holder.ok ||
    holder.value?.cli !== record.providerCli ||
    holder.value.session !== record.providerSessionId
  )
    return false;
  const proof = holder.value.releaseProof;
  if (!isMbxReleaseProof(proof)) return false;
  const file = recordPath(root, record.epicId);
  return withLockSync(file, () => {
    const current = readLeadRecord(root, record.epicId);
    if (!current || !sameLead(current, record) || current.mailboxAttempt !== undefined)
      return false;
    if (current.mailboxProof !== undefined) return sameClaim(current.mailboxProof, proof);
    writeRecordFile(file, { ...current, mailboxProof: proof });
    return true;
  });
}

/** Compare under the same file lock as lead admission and reject concurrent reapers. */
function saveAttempt(
  root: string,
  record: LeadRecord,
  expected: MailboxAttempt | undefined,
  next: MailboxAttempt,
): boolean {
  const file = recordPath(root, record.epicId);
  return withLockSync(file, () => {
    const current = readLeadRecord(root, record.epicId);
    if (
      !current ||
      !sameLead(current, record) ||
      !sameClaim(current.mailboxProof ?? expected?.proof, next.proof) ||
      JSON.stringify(current.mailboxAttempt) !== JSON.stringify(expected)
    )
      return false;
    writeRecordFile(file, { ...current, mailboxAttempt: next });
    return true;
  });
}

/**
 * Read an epic's lead record.
 *
 * @param projectRoot - Project root.
 * @param epicId - Epic id.
 * @returns The record, or `null` when none (or unreadable).
 * @task T14363
 */
export function readLeadRecord(projectRoot: string, epicId: string): LeadRecord | null {
  const file = recordPath(projectRoot, epicId);
  return existsSync(file) ? parseRecord(readFileSync(file, 'utf-8')) : null;
}

/**
 * Delete an epic's lead record only if it still belongs to the original writer.
 * @returns False when a replacement or unreadable record must be preserved.
 */
export function removeLeadRecord(
  projectRoot: string,
  epicId: string,
  expected?: LeadRecord,
): boolean {
  const file = recordPath(projectRoot, epicId);
  return withLockSync(file, () => {
    if (expected && existsSync(file)) {
      const current = readLeadRecord(projectRoot, epicId);
      if (
        current?.cleoSessionId !== expected.cleoSessionId ||
        current.providerSessionId !== expected.providerSessionId ||
        current.providerCli !== expected.providerCli
      )
        return false;
    }
    rmSync(file, { force: true });
    return true;
  });
}

/**
 * Every lead record of a project.
 *
 * @param projectRoot - Project root.
 * @returns The records.
 * @task T14363
 */
export function listLeadRecords(projectRoot: string): LeadRecord[] {
  const dir = leadRecordsDir(projectRoot);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => parseRecord(readFileSync(join(dir, name), 'utf-8')))
    .filter((r): r is LeadRecord => r !== null);
}

/**
 * Whether a lead is alive: ANY of its processes runs with the start time
 * recorded for it. A process whose start time was not recorded, or whose
 * current start time cannot be read, counts on its pid alone (never reaped
 * without proof, T14513); a live pid with a different start time is a reused
 * pid.
 *
 * @param record - The lead record.
 * @param probe - Process probe. @defaultValue `probeProcess` (`@cleocode/worktree`)
 * @returns True while the lead runs.
 * @task T14363
 */
export function isLeadAlive(
  record: LeadRecord,
  probe: (pid: number) => ProcessLiveness = probeProcess,
): boolean {
  return record.processes.some((p) => {
    const live = probe(p.pid);
    return (
      live.alive &&
      (p.startedAt === null || live.startedAt === null || live.startedAt === p.startedAt)
    );
  });
}

/**
 * True for a directory the claude-code adapter made for a spawn: directly
 * under the OS temp dir and named `cleo-claude-spawn-*`. Nothing else is ever
 * removed by the reaper.
 */
function isSpawnTempDir(dir: string): boolean {
  const rel = relative(resolve(tmpdir()), resolve(dir));
  return rel === basename(dir) && basename(dir).startsWith('cleo-claude-spawn-');
}

/** What {@link reapDeadLeads} did for one dead lead. */
export interface ReapedLead {
  readonly epicId: string;
  /**
   * The record was deleted: its processes are dead AND its session is proven
   * ended (it had already ended, or the reaper's end returned it ended). `false` keeps the
   * record, with the reason in {@link ReapedLead.keptReason} (T14513).
   */
  readonly recordRemoved: boolean;
  /** Why a dead lead's record was kept, or `null` when it was removed. */
  readonly keptReason: string | null;
  /** Pids the record named, all of them gone (or reused). */
  readonly pids: readonly number[];
  /** The lead's CLEO session. */
  readonly cleoSessionId: string;
  /** True only for a confirmed release of this provider session's lease. */
  readonly mailboxReleased: boolean;
  /** Why the recorded mailbox could not be safely released. */
  readonly mailboxWarning?: string;
  /** The reaper ended the lead's session (it was still open). */
  readonly sessionEnded: boolean;
  /** The session had already ended (the lead's `SessionEnd` hook ran); left as it was (T14513). */
  readonly sessionAlreadyEnded: boolean;
  readonly tempDirRemoved: boolean;
}

/** Collaborators of {@link reapDeadLeads}, injected in tests. */
export interface ReapDeps {
  /** AgentMBX adapter. @defaultValue {@link createAgentMbxClient} */
  readonly mbxClient?: AgentMbxClient;
  /** Process probe. @defaultValue `probeProcess` (`@cleocode/worktree`) */
  readonly probe?: (pid: number) => ProcessLiveness;
  /** Only this epic's record. */
  readonly epicId?: string;
  /** Session reader. @defaultValue `getSession` (session store) */
  readonly readSession?: typeof getSession;
  /** Session ender. @defaultValue `endLeadSession` */
  readonly endSession?: typeof endSession;
}

/** Make the runner and reaper's released assignments visible in a cold briefing. */
export async function endLeadSession(id: string, note: string, root: string) {
  const ended = await endSession(id, note, root);
  if (
    ended?.stats?.claimsAtEnd?.taskIds.length &&
    !ended.handoffJson &&
    ended.stats.claimsAtEnd.endedAt === ended.endedAt
  ) {
    const { computeHandoff, persistHandoff } = await import('../sessions/handoff.js');
    const handoff = await computeHandoff(root, { sessionId: id });
    await persistHandoff(root, id, handoff);
  }
  return ended;
}

/** Proof that a dead lead's session no longer holds its epic claim, or why there is none. */
async function settleLeadSession(
  record: LeadRecord,
  projectRoot: string,
  deps: ReapDeps,
): Promise<{ alreadyEnded: boolean; ended: boolean; keptReason: string | null }> {
  const read = deps.readSession ?? getSession;
  const end = deps.endSession ?? endLeadSession;
  let session: Awaited<ReturnType<typeof getSession>>;
  try {
    session = await read(record.cleoSessionId, projectRoot);
  } catch (err) {
    return { alreadyEnded: false, ended: false, keptReason: `session unreadable: ${String(err)}` };
  }
  // No session found is not proof it ended (wrong store, a lagging read): keep the record.
  if (session === null) {
    return {
      alreadyEnded: false,
      ended: false,
      keptReason: `session ${record.cleoSessionId} not found, so not proven ended`,
    };
  }
  // T14513: a session that already ended keeps its own end time and notes.
  if (session.status === 'ended') return { alreadyEnded: true, ended: false, keptReason: null };
  try {
    const after = await end(record.cleoSessionId, 'lead died; reaped', projectRoot);
    if (after?.status === 'ended') return { alreadyEnded: false, ended: true, keptReason: null };
    return {
      alreadyEnded: false,
      ended: false,
      keptReason:
        after === null
          ? `session ${record.cleoSessionId} end returned no session, so not proven ended`
          : `session ${record.cleoSessionId} is still ${after.status}`,
    };
  } catch (err) {
    return { alreadyEnded: false, ended: false, keptReason: `session end failed: ${String(err)}` };
  }
}

/** Release only the lease held by this lead. A retry may find it already free. */
export async function releaseLeadMailbox(
  record: LeadRecord,
  projectRoot: string,
  client: AgentMbxClient,
): Promise<Pick<ReapedLead, 'mailboxReleased' | 'mailboxWarning'>> {
  if (!record.mailbox) return { mailboxReleased: false };
  return releaseClaimedMailbox(
    {
      mailbox: record.mailbox,
      session: { cli: record.providerCli, session: record.providerSessionId },
      proof: record.mailboxProof,
      attempt: record.mailboxAttempt,
    },
    projectRoot,
    client,
    async (expected, next) => saveAttempt(projectRoot, record, expected, next),
  );
}

/** One claim a cleanup may give back: this mailbox, held by this session under this lease. */
export interface ClaimedMailbox {
  /** Mailbox name. */
  readonly mailbox: string;
  /** The provider session that claimed it. */
  readonly session: Required<MbxSession>;
  /** Lease pinned while the holder was verified; absent when none was, `null` when unreadable. */
  readonly proof?: MbxReleaseProof | null;
  /** Saved earlier attempt; `null` when unreadable, which blocks a release. */
  readonly attempt?: MailboxAttempt | null;
}

/**
 * Release exactly one claim, at most once. The attempt is saved before the release is sent, so a
 * lost answer is looked up by its receipt; another holder or another lease is never touched.
 *
 * @param record - The claim and its saved attempt.
 * @param projectRoot - Project root.
 * @param client - AgentMBX adapter.
 * @param save - Compare-and-set of the attempt; `false` when the record changed.
 * @returns Whether it was released, with a warning when that stays unproven.
 * @task T16364
 */
export async function releaseClaimedMailbox(
  record: ClaimedMailbox,
  projectRoot: string,
  client: AgentMbxClient,
  save: (expected: MailboxAttempt | undefined, next: MailboxAttempt) => Promise<boolean>,
): Promise<Pick<ReapedLead, 'mailboxReleased' | 'mailboxWarning'>> {
  const holder = await client.holder(record.mailbox, projectRoot, 'release');
  if (!holder.ok) return { mailboxReleased: false, mailboxWarning: holder.warning };
  const keep = (mailboxWarning: string) => ({ mailboxReleased: false, mailboxWarning });
  const { session, attempt: prior } = record;
  const changed = 'The record changed during mailbox cleanup.';
  let retryId: string | undefined;
  if (prior === null) return keep('The saved mailbox release proof is unreadable.');
  if (
    holder.value &&
    (holder.value.cli !== session.cli || holder.value.session !== session.session)
  )
    return keep(`Another provider session holds ${record.mailbox}.`);
  if (prior) {
    if (prior.confirmed)
      return holder.value
        ? keep('A mailbox is held after the confirmed release.')
        : { mailboxReleased: true };
    if (!prior.receiptId) return keep('Mailbox release is unconfirmed and has no receipt id.');
    const found = await client.releaseReceipt(
      prior.receiptId,
      session,
      record.mailbox,
      prior.proof,
    );
    if (!found.ok) return keep(found.warning);
    if (found.value === 'pending') return keep('Mailbox release is pending.');
    if (found.value === 'proven') {
      if (holder.value) return keep('A mailbox is held after the confirmed release.');
      if (!(await save(prior, { ...prior, confirmed: true }))) return keep(changed);
      return { mailboxReleased: true };
    }
    if (!holder.value) return keep('The mailbox is free without a confirmed release receipt.');
    if (found.value === 'missing' && prior.proof.callerRequestId) retryId = prior.receiptId;
  }
  if (!holder.value) return { mailboxReleased: false };
  const proof = holder.value.releaseProof;
  if (
    !isMbxReleaseProof(proof) ||
    !sameClaim(record.proof === undefined ? prior?.proof : record.proof, proof) ||
    (prior && !sameClaim(prior.proof, proof))
  )
    return keep('The original mailbox generation and seat epoch could not be confirmed.');
  const requestId = retryId ?? (proof.callerRequestId ? randomUUID() : undefined);
  const attempt = { proof, ...(requestId && { receiptId: requestId }) };
  if (!(await save(prior, attempt))) return keep(changed);
  const release = await client.release(
    session,
    record.mailbox,
    proof.seatEpoch,
    proof.generation,
    requestId,
  );
  const result: MailboxAttempt = release.ok
    ? { proof, confirmed: true }
    : {
        proof,
        ...(requestId
          ? { receiptId: requestId }
          : release.receiptId && { receiptId: release.receiptId }),
      };
  if (!(await save(attempt, result))) return keep(changed);
  return release.ok ? { mailboxReleased: true } : keep(release.warning);
}

/**
 * Release what a dead lead left behind: its CLEO session (and so its epic
 * claim), its mailbox, its temp directory and its record. A live lead is
 * never touched, and a dead lead whose session cannot be proven ended keeps
 * its record (reported with `recordRemoved: false` and the reason).
 *
 * @param projectRoot - Project root.
 * @param deps - See {@link ReapDeps}.
 * @returns One entry per dead lead found, removed or kept.
 * @task T14363
 */
export async function reapDeadLeads(
  projectRoot: string,
  deps: ReapDeps = {},
): Promise<ReapedLead[]> {
  const records =
    deps.epicId !== undefined
      ? [readLeadRecord(projectRoot, deps.epicId)].filter((r): r is LeadRecord => r !== null)
      : listLeadRecords(projectRoot);
  const reaped: ReapedLead[] = [];
  for (const record of records) {
    if (isLeadAlive(record, deps.probe)) continue;
    const session = await settleLeadSession(record, projectRoot, deps);
    if (session.keptReason !== null) {
      reaped.push({
        epicId: record.epicId,
        recordRemoved: false,
        keptReason: session.keptReason,
        pids: record.processes.map((p) => p.pid),
        cleoSessionId: record.cleoSessionId,
        mailboxReleased: false,
        sessionEnded: false,
        sessionAlreadyEnded: false,
        tempDirRemoved: false,
      });
      continue;
    }
    const client = deps.mbxClient ?? createAgentMbxClient();
    const mailbox = await releaseLeadMailbox(record, projectRoot, client);
    let keptReason = mailbox.mailboxWarning ?? null;
    let tempDirRemoved = false;
    if (record.tempDir && isSpawnTempDir(record.tempDir)) {
      rmSync(record.tempDir, { recursive: true, force: true });
      tempDirRemoved = true;
    }
    // T15383: stop any leftover detached signing broker owned by this dead lead
    // ONLY after proving `brokerPid` still matches its recorded `brokerStartTime`
    // (never send SIGTERM to an unverified or recycled PID).
    if (
      record.brokerPid &&
      record.brokerPid > 0 &&
      record.brokerPid !== process.pid &&
      typeof record.brokerStartTime === 'string' &&
      record.brokerStartTime.trim().length > 0
    ) {
      let currentStart: string | null = null;
      if (deps.probe) {
        const probed = deps.probe(record.brokerPid);
        currentStart = probed.alive ? probed.startedAt : null;
      } else {
        const { readProcessStartTimeForBroker } = await import('../identity/peer-credentials.js');
        currentStart = await readProcessStartTimeForBroker(record.brokerPid);
      }
      if (currentStart !== null && currentStart === record.brokerStartTime) {
        try {
          process.kill(record.brokerPid, 'SIGTERM');
        } catch {
          // Already exited.
        }
      }
    }
    if (record.brokerSocketPath && existsSync(record.brokerSocketPath)) {
      try {
        const brokerDir = dirname(record.brokerSocketPath);
        const dirBase = basename(brokerDir);
        const dirStats = lstatSync(brokerDir);
        const uid = process.getuid?.();
        if (
          !dirStats.isSymbolicLink() &&
          dirStats.isDirectory() &&
          (process.platform === 'win32' || uid === undefined || dirStats.uid === uid) &&
          (dirBase.startsWith('cleo-sb-') ||
            dirBase.startsWith('sb-') ||
            dirBase.startsWith('signing-broker-'))
        ) {
          rmSync(brokerDir, { recursive: true, force: true });
        }
      } catch {
        // Best-effort cleanup of dead broker socket dir.
      }
    }
    if (!keptReason && !removeLeadRecord(projectRoot, record.epicId, record)) {
      keptReason = 'Lead record changed during cleanup.';
    }
    reaped.push({
      epicId: record.epicId,
      recordRemoved: keptReason === null,
      keptReason,
      pids: record.processes.map((p) => p.pid),
      cleoSessionId: record.cleoSessionId,
      ...mailbox,
      sessionEnded: session.ended,
      sessionAlreadyEnded: session.alreadyEnded,
      tempDirRemoved,
    });
  }
  return reaped;
}
