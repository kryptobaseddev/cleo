/**
 * Crash-safe sessions (T14996 · owner decision D11268).
 *
 * A session is a lease. When its harness process is proven gone, or it has
 * shown no sign of life past the offline threshold, the next CLEO call that
 * reconciles (an unbound mutation, `cleo resume`) closes it and records a
 * continuation derived from the audit log, its claims, its task branches'
 * commits and their linked PRs: a crash or a forgotten `session end` loses
 * nothing, and no note is required.
 *
 * Closing a session releases its claims (the store's end trigger, exactly as a
 * clean `session end`), so the board reads the same either way. The released
 * task ids are kept in the closed session's handoff:
 *
 * - the next session started in the SAME harness and worktree continues the
 *   orphan silently: it adopts those claims and says so once;
 * - any other session sees the orphan in `cleo resume` and adopts its claims
 *   explicitly with one call (`cleo claim adopt <sessionId>`).
 *
 * A mutation from an unbound caller whose terminal identity is unambiguous
 * starts a session implicitly ({@link startImplicitSession}) instead of being
 * refused.
 *
 * @task T14996
 * @epic T14918
 */

import type {
  ClaimHolderLiveness,
  ImplicitSessionStart,
  OrphanCloseReason,
  ResumeCrashedSessions,
  ResumeFailedClose,
  ResumeKeptSession,
  ResumeOrphanSession,
  ResumeRecovery,
  ResumeUnknownHolders,
  Session,
  SessionContinuation,
  SessionEndInputs,
  TaskClaim,
} from '@cleocode/contracts';
import type { SQL } from 'drizzle-orm';
import {
  AGENT_LEASE_MAX_LIFETIME_MS,
  agentLeaseFreesAtMs,
  DEAD_PROCESS_GRACE_MS,
  lockWorkerLeaseForClose,
  readAgentLeasesForCleanup,
} from '../resources/agent-lease.js';
import { probePidLiveness } from '../store/pid-alive.js';
import {
  bindingPlace,
  claimTerminalForSession,
  commitUncommittedEnd,
  createSession,
  ensureAgentSession,
  getSession,
  hasEndInputs,
  IMPLICIT_SESSION_NOTE,
  insertHandoffEntry,
  isImplicitSession,
  isSessionProvenGone,
  linkSessionSuccessor,
  listLiveAgentsUnderProvider,
  listSessionBindingKeys,
  readUncommittedEnd,
  resolveBoundSession,
  resolveHarnessParent,
  resolveTerminalBinding,
  sessionLastSeenMs,
  sessionsHeldByBindings,
  silentElsewhere,
  type UncommittedSessionEnd,
  unbindSessionTerminals,
  updateSession,
} from '../store/session-store.js';
import { isClosedClaimHolder, taskClaimLeaseMs } from '../store/task-claim.js';
import { generateSessionId } from './session-id.js';
import {
  bindingProcess,
  callerAgent,
  conversationKey,
  hintId,
  isBindingProcessLive,
  KNOWN_HARNESSES,
  resolveTerminalKeys,
  TERMINAL_KEY_SOURCES,
  type TerminalKey,
} from './terminal-identity.js';

export { IMPLICIT_SESSION_NOTE, isImplicitSession };

/** Environment variable that turns implicit session start off when set to `0`. */
export const IMPLICIT_SESSION_ENV = 'CLEO_IMPLICIT_SESSION';

/**
 * How long a session whose harness is proven gone stays untouched before
 * ANOTHER harness closes it. A script that names the session through
 * `CLEO_SESSION_ID` may outlive the shell that started it; its mutations beat
 * the session within this window. The same harness and worktree coming back
 * needs no wait: its presence is the restart.
 */
export const ORPHAN_HARNESS_GRACE_MS = DEAD_PROCESS_GRACE_MS;

/** Most orphaned sessions {@link listOrphanSessions} returns. */
const ORPHAN_LIST_LIMIT = 20;

/** Most audit rows read to derive one continuation. */
const AUDIT_ROWS_READ = 500;

/**
 * The one command that adopts an orphaned session's claims.
 *
 * @param sessionId - The closed orphan.
 * @returns `cleo claim adopt <sessionId>`.
 */
export function adoptCommand(sessionId: string): string {
  return `cleo claim adopt ${sessionId}`;
}

/**
 * Where a session ran, as far as recovery needs to tell two sessions apart:
 * its linked worktree, its harness (program, provider variable, or terminal
 * tab) and its `CLEO_AGENT_ID` agent.
 */
export interface HarnessSignature {
  /** Hash only: an orphan handoff can leave the machine. */
  conversation?: string;
  /** The `worktree:<root>` key, or `null` outside a linked worktree. */
  worktree: string | null;
  /** Harness program (`claude`), provider variable, or tab/pane key; `null` when nothing names one. */
  harness: string | null;
  /** The `CLEO_AGENT_ID` agent, when one was named. */
  agent: string | null;
}

/**
 * The harness signature of a set of identity keys (a caller's
 * {@link resolveTerminalKeys}, or a session's stored binding keys).
 *
 * @param keys - Identity keys.
 * @returns The signature.
 * @example
 * ```ts
 * harnessSignature(resolveTerminalKeys()); // { worktree: 'worktree:/w/T1', harness: 'claude', agent: null }
 * ```
 */
export function harnessSignature(
  keys: readonly Pick<TerminalKey, 'key' | 'kind'>[],
): HarnessSignature {
  const find = (kind: TerminalKey['kind']): string | null =>
    keys.find((k) => k.kind === kind)?.key ?? null;
  const harnessKey = find('harness');
  const providerKey = conversationKey(keys);
  const agent = callerAgent(keys) ?? null;
  const program = harnessKey ? (/^harness:([^:]+):/.exec(harnessKey)?.[1] ?? null) : null;
  const providerVar = providerKey ? (/^env:([^=]+)=/.exec(providerKey)?.[1] ?? null) : null;
  return {
    ...(providerKey && { conversation: hintId(providerKey) }),
    worktree: find('worktree'),
    harness: program ?? providerVar ?? find('multiplexer') ?? find('terminal'),
    agent,
  };
}

/**
 * Whether two signatures name the same harness in the same worktree (and the
 * same agent, when one is named). An unnamed harness never matches.
 *
 * @param a - One signature.
 * @param b - The other.
 * @returns `true` when a session of `b` may silently continue one of `a`.
 */
export function sameHarness(a: HarnessSignature, b: HarnessSignature): boolean {
  return (
    a.harness !== null &&
    a.harness === b.harness &&
    a.conversation === b.conversation &&
    a.worktree === b.worktree &&
    a.agent === b.agent
  );
}

type RestartIdentity =
  | { source: 'agent'; name: string; harness: string }
  | { source: 'seat'; name: string; seatId?: string }
  | { source: 'mailbox'; name: string };

interface ProviderMiss {
  root: string;
  key: string;
  until: number;
}

// A warm CLI can outlive a change of holder. Keep only the last miss, briefly.
let providerMiss: ProviderMiss | undefined;

/** Identify a restarted caller independently of its old process and conversation id. */
export async function restartIdentity(
  root: string,
  keys: readonly TerminalKey[],
): Promise<RestartIdentity | null> {
  const { agent, harness } = harnessSignature(keys);
  const provider = keys.find((key) => key.kind === 'provider');
  if (agent) {
    return harness && (provider || keys.some((key) => key.kind === 'harness'))
      ? { name: agent, source: 'agent', harness }
      : null;
  }
  const role = process.env['CLEO_AGENT_ROLE'];
  // Inherited provider ids and configured report destinations do not prove ownership.
  if (
    !provider ||
    process.env['CLEO_AGENT_ID'] ||
    role === 'worker' ||
    role === 'subagent' ||
    process.env['CLEO_AGENTMBX_DISABLE'] === '1' ||
    provider.key !== `env:${provider.source}=${process.env[provider.source]}`
  )
    return null;
  if (
    providerMiss?.root === root &&
    providerMiss.key === provider.key &&
    Date.now() < providerMiss.until
  )
    return null;
  const identity = await probeProviderIdentity(root, provider);
  if (!identity) providerMiss = { root, key: provider.key, until: Date.now() + 5_000 };
  return identity;
}

async function probeProviderIdentity(
  root: string,
  provider: TerminalKey,
): Promise<RestartIdentity | null> {
  const { readDeclaredProjectIdentity } = await import('@cleocode/paths');
  const projectId = readDeclaredProjectIdentity(root)?.projectId;
  if (projectId) {
    const { observeLeadSeat } = await import('./resume-lead.js');
    const { held, incumbent } = await observeLeadSeat(root, projectId);
    if (held && 'head' in incumbent && incumbent.head) {
      const { readLeadCrashCheckpoint } = await import('./lead-checkpoint.js');
      const checkpoint = await readLeadCrashCheckpoint(root);
      // A lead started without --agent can still have a verified seat checkpoint.
      const unnamed = checkpoint?.phase === 'active' && !checkpoint.agent;
      return {
        name: incumbent.head.agent,
        source: 'seat',
        seatId: unnamed ? checkpoint.sessionId : undefined,
      };
    }
  }
  const cli = TERMINAL_KEY_SOURCES.find((s) => s.envVar === provider.source)?.mailboxCli;
  const session = process.env[provider.source];
  if (!cli || !session) return null;
  const { createAgentMbxClient } = await import('../orchestrate/agentmbx.js');
  const client = createAgentMbxClient();
  try {
    const status = await client.status({ cli, session });
    if (!status.ok || status.value.state !== 'bound' || !status.value.name) return null;
    const name = status.value.name;
    const holder = await client.holder(name, root);
    return holder.ok && holder.value?.cli === cli && holder.value.session === session
      ? { name, source: 'mailbox' }
      : null;
  } finally {
    await client.close?.();
  }
}

/** What a closed orphan's handoff records beside its continuation. */
interface OrphanMarker {
  reason: OrphanCloseReason;
  closedAt: string;
  /** Open tasks it held when it was closed. */
  claims: string[];
  signature: HarnessSignature;
}

/** An orphan as stored: the board view plus its signature. */
interface OrphanRecord {
  view: ResumeOrphanSession;
  signature: HarnessSignature;
}

/** Probes and clock, injectable for tests. */
export interface OrphanProbeOptions {
  /** The caller's own session, never closed. */
  callerSessionId?: string | null;
  /** Clock, epoch ms. */
  now?: number;
  /** Binding-process liveness probe (defaults to the real process table). */
  isHarnessLive?: (bindingKey: string) => boolean;
  /** Worker pid probe (defaults to the real process table). */
  isAlive?: (pid: number) => boolean;
  /** Offline threshold in minutes (default `CLEO_UNOWNED_AFTER_MINUTES` or 60). */
  offlineMinutes?: number;
  /** The caller's identity keys (defaults to the live terminal's). */
  keys?: readonly TerminalKey[];
  /** Judge only this session (an explicit `cleo claim adopt`). */
  onlySessionId?: string;
  /** Judge only the sessions of this agent (`cleo session start --agent`, T16742). */
  onlyAgent?: string;
  /** An explicit request: report every session of unknown liveness, however recently active. */
  explicit?: boolean;
  /** Start a new session only: close no orphan and continue none (T15912). */
  fresh?: boolean;
  /** Absolute epoch ms deadline bounding git probes and orphan closes (T15265). */
  deadline?: number;
  /** Pre-started async worktree list shared with resume to avoid a second registry read. */
  checkouts?: Promise<readonly { path: string; branch: string | null }[] | null>;
  /** Called when reconciliation stops early because {@link deadline} elapsed. */
  onDeadlineExceeded?: () => void;
}

/** Note prefix recording that an orphan was offered and adopted once (`[orphan-adopted-by:<id>]`). */
const ORPHAN_ADOPTED_NOTE = '[orphan-adopted-by:';

/** What one reconcile pass did to the sessions it judged. */
interface CloseOutcome {
  /** Sessions closed, with their signatures. */
  closed: OrphanRecord[];
  /** Sessions idle past the threshold left open: nothing proves them gone. */
  kept: ResumeKeptSession[];
  /** Closes that failed: the session stays active and keeps its claims. */
  failed: ResumeFailedClose[];
  /** True when the pass stopped early because its deadline elapsed. */
  timedOut?: boolean;
}

/** An active session found orphaned. */
interface OrphanCandidate {
  session: Session;
  workerLease?: string;
  reason: OrphanCloseReason;
  keys: TerminalKey[];
}

/** Active sessions by what is known of their liveness. A live one is in none of these. */
interface OrphanFindings {
  /** Proven gone and free to close. */
  candidates: OrphanCandidate[];
  /** Proven gone but active within the grace window: when it ends, epoch ms. */
  waiting: Array<{ session: Session; until: number }>;
  /** Nothing proves them gone. */
  kept: ResumeKeptSession[];
  /** Reserved by a worker record, an agent lease or Orca custody. */
  reserved: string[];
}

/** Slack for the boot-time estimate, so an unsure case keeps the grace window. */
const BOOT_SLACK_MS = 5000;

/** Whether a key names no process, or that of a known harness. */
function isHarnessOrNoProcess(key: string): boolean {
  const program = /^harness:([^:]+):/.exec(key)?.[1];
  return bindingProcess(key) === null || (program !== undefined && KNOWN_HARNESSES.has(program));
}

/** When this machine booted, epoch ms, or null when it cannot be read. */
async function readBootMs(): Promise<number | null> {
  try {
    const { hostBackgroundJobProbe } = await import('./background-jobs.js');
    return hostBackgroundJobProbe.bootAtMs();
  } catch {
    return null;
  }
}

// A worker can have a process binding, a lease, or both. A terminal never
// overrides a live or ambiguous lease. Only one matching, aged proof permits a close.
function workerLeases(projectRoot: string, now: number): Map<string, string | null> {
  const held = new Map<string, string | null>();
  for (const lease of readAgentLeasesForCleanup()) {
    const id = lease.sessionId;
    if (!id) continue;
    const expiry = Math.min(lease.expiresAtMs, lease.takenAtMs + AGENT_LEASE_MAX_LIFETIME_MS);
    if (expiry <= now) continue;
    const dead =
      !held.has(id) && lease.projectRoot === projectRoot && agentLeaseFreesAtMs(lease) <= now;
    held.set(id, dead ? lease.id : null);
  }
  return held;
}

/**
 * Active sessions that are orphaned (read-only): not the caller's, not run by
 * a live agent (worker pid, agent lease, unreleased Orca dispatch), not bound
 * to a live harness process, and never one whose liveness is unknown (a
 * binding such as a Claude Code or Codex session id that records no process):
 * absence is not proof of death, so such a session idle past the offline
 * threshold is reported as `liveness-unknown`, as `session end --stale` does.
 * The rest are orphaned only when every process they recorded is gone
 * (`harness-gone`, after {@link ORPHAN_HARNESS_GRACE_MS} unless the caller
 * runs in the same harness and worktree). Work can outlive the harness through
 * `CLEO_SESSION_ID`, so the window holds for an explicit request too (T15912).
 * A session last active before this boot needs no wait. A session that
 * recorded no process is never closed, however long it was silent: it is
 * reported as `liveness-unknown` (idle past the threshold, or on request). So is
 * one whose process was recorded in another place, or in none (T16749).
 */
async function findOrphanedSessions(
  projectRoot: string,
  opts: OrphanProbeOptions,
  caller: HarnessSignature | null,
): Promise<OrphanFindings> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  const active = (
    await accessor.loadSessions(
      opts.onlySessionId ? { id: opts.onlySessionId } : { status: 'active' },
    )
  ).filter(
    (s) =>
      s.status === 'active' &&
      s.id !== opts.callerSessionId &&
      (opts.onlyAgent === undefined ||
        s.agentHandle === opts.onlyAgent ||
        s.agentIdentifier === opts.onlyAgent),
  );
  const found: OrphanFindings = { candidates: [], waiting: [], kept: [], reserved: [] };
  if (active.length === 0) return found;
  const now = opts.now ?? Date.now();
  const ids = active.map((s) => s.id);
  const { sessionsHeldByAgents } = await import('./index.js');
  const { sessionsHoldingLiveClaims } = await import('../task-work/claims.js');
  const { unownedThresholdMs } = await import('../task-work/unowned-claims.js');
  const [keysBySession, byBinding, liveClaims, byAgent] = await Promise.all([
    listSessionBindingKeys(ids, projectRoot),
    sessionsHeldByBindings(ids, projectRoot, opts.isHarnessLive, {
      judgeWorktreeByProcess: true,
      requirePlace: true,
    }),
    sessionsHoldingLiveClaims(projectRoot, ids, new Date(now).toISOString()),
    sessionsHeldByAgents(projectRoot, now, opts.isAlive),
  ]);
  const offlineMs = unownedThresholdMs(opts.offlineMinutes);
  const { candidates, waiting, kept, reserved } = found;
  let bootMs: number | null | undefined;
  let workers: Map<string, string | null> | undefined;
  for (const session of active) {
    const verdict = byBinding.get(session.id);
    if (verdict === 'live-harness') continue;
    if (byAgent.has(session.id)) {
      reserved.push(session.id);
      continue;
    }
    const idleMs = now - sessionLastSeenMs(session);
    if (verdict === 'liveness-unknown') {
      if (opts.explicit || idleMs >= offlineMs) {
        kept.push({ sessionId: session.id, reason: 'liveness-unknown', claims: [] });
      }
      continue;
    }
    const keys = keysBySession.get(session.id) ?? [];
    workers ??= workerLeases(projectRoot, now);
    const workerLease = workers.get(session.id);
    if (workerLease === null) {
      reserved.push(session.id);
      continue;
    }
    // T16742: another recorded program, such as the sshd of a single remote call, ends while the
    // agent works on. When a name is freed, only a known harness that is gone proves an end.
    if (opts.onlyAgent !== undefined && !keys.every((k) => isHarnessOrNoProcess(k.key))) {
      kept.push({ sessionId: session.id, reason: 'liveness-unknown', claims: [] });
      continue;
    }
    const harnessGone =
      workerLease !== undefined || keys.some((k) => bindingProcess(k.key) !== null);
    const restarted = caller !== null && sameHarness(harnessSignature(keys), caller);
    if (harnessGone) {
      const seenMs = sessionLastSeenMs(session);
      let free = restarted || idleMs >= ORPHAN_HARNESS_GRACE_MS;
      if (!free) {
        // No process outlives a reboot.
        if (bootMs === undefined) bootMs = await readBootMs();
        free = bootMs !== null && seenMs < bootMs - BOOT_SLACK_MS;
      }
      if (free) candidates.push({ session, reason: 'harness-gone', keys, workerLease });
      else waiting.push({ session, until: seenMs + ORPHAN_HARNESS_GRACE_MS });
    } else if (opts.explicit || (idleMs >= offlineMs && !liveClaims.has(session.id))) {
      // No binding records a process: silence is not proof of death. Report only.
      kept.push({ sessionId: session.id, reason: 'liveness-unknown', claims: [] });
    }
  }
  // Reporting unknown holders is a single read even on a board with many
  // dormant workers. Candidate closure still checks its own leases afresh.
  if (kept.length) {
    const byHolder = new Map(kept.map((row) => [row.sessionId, row.claims] as const));
    for (const row of await heldBySessions(projectRoot, [...byHolder.keys()])) {
      if (row.holder) byHolder.get(row.holder)?.push(row.id);
    }
  }
  return found;
}

/** An open task a session held, as {@link deriveSessionContinuation} reads it. */
export interface HeldTask {
  /** Task id. */
  id: string;
  /** Task title. */
  title: string;
  /** Task status. */
  status: string;
}

/** Open tasks claimed by `sessionId`, in id order. */
async function heldTasks(projectRoot: string, sessionId: string): Promise<HeldTask[]> {
  return heldBySessions(projectRoot, [sessionId]);
}

/** Open tasks of the named holders, ordered by id within each holder. */
async function heldBySessions(projectRoot: string, sessionIds: string[]) {
  const { and, inArray, notInArray } = await import('drizzle-orm');
  const { TERMINAL_TASK_STATUSES } = await import('@cleocode/contracts/status-registry.js');
  const { getDb } = await import('../store/sqlite.js');
  const schema = await import('../store/tasks-schema.js');
  const db = await getDb(projectRoot);
  return db
    .select({
      holder: schema.tasks.claimedBySession,
      id: schema.tasks.id,
      title: schema.tasks.title,
      status: schema.tasks.status,
    })
    .from(schema.tasks)
    .where(
      and(
        inArray(schema.tasks.claimedBySession, sessionIds),
        notInArray(schema.tasks.status, [...TERMINAL_TASK_STATUSES]),
      ),
    )
    .orderBy(schema.tasks.id)
    .all();
}

/** A session's claim leases (task id and expiry), as a comparable string. */
async function leaseSnapshot(projectRoot: string, sessionId: string): Promise<string> {
  const { eq } = await import('drizzle-orm');
  const { getDb } = await import('../store/sqlite.js');
  const schema = await import('../store/tasks-schema.js');
  const rows = await (await getDb(projectRoot))
    .select({ id: schema.tasks.id, lease: schema.tasks.leaseExpiresAt })
    .from(schema.tasks)
    .where(eq(schema.tasks.claimedBySession, sessionId))
    .orderBy(schema.tasks.id)
    .all();
  return JSON.stringify(rows);
}

/**
 * Whether a session judged orphaned still is, re-checked right before its
 * close writes anything (T14996): still active, no sign of life since it was
 * judged, every process it recorded still dead, and its claim leases
 * unchanged (a renewal is a sign of life).
 */
async function stillOrphaned(
  projectRoot: string,
  candidate: OrphanCandidate,
  leases: string,
  opts: OrphanProbeOptions,
): Promise<boolean> {
  if (!(await unchangedSince(projectRoot, candidate.session, leases))) return false;
  if (candidate.workerLease) return stillDeadWorker(projectRoot, candidate, opts);
  return isSessionProvenGone(candidate.session.id, projectRoot, opts.isHarnessLive, {
    requirePlace: true,
  });
}

// Recheck custody, bindings and the lease after slow reads and at the final write.
async function stillDeadWorker(
  projectRoot: string,
  prior: OrphanCandidate,
  opts: OrphanProbeOptions,
): Promise<boolean> {
  const id = prior.session.id;
  const { candidates } = await findOrphanedSessions(
    projectRoot,
    { ...opts, onlySessionId: id },
    null,
  );
  return candidates.some(
    ({ session, workerLease, keys }) =>
      session.id === id &&
      workerLease === prior.workerLease &&
      keys.length === prior.keys.length &&
      keys.every((k) =>
        prior.keys.some(
          (old) => old.key === k.key && old.kind === k.kind && old.source === k.source,
        ),
      ),
  );
}

/**
 * Judge the holder of a running claim lease for `--take-over` (T15922), by the
 * same proof that lets a dead session be closed. Read-only: called inside the
 * claim's write transaction, so a holder that comes back is seen or waits.
 *
 * @param projectRoot - Project root.
 * @param claim - The running lease.
 * @returns `gone` with the proof, or why the holder is not proven gone.
 * @task T15922
 */
export async function judgeClaimHolder(
  projectRoot: string,
  claim: TaskClaim,
): Promise<ClaimHolderLiveness> {
  const { sessionId } = claim;
  const session = await getSession(sessionId, projectRoot);
  if (!session) return { state: 'unknown', why: 'its session record is missing' };
  const lastSeen = new Date(sessionLastSeenMs(session)).toISOString();
  if (isClosedClaimHolder(session.status)) {
    return {
      state: 'gone',
      reason: 'session-ended',
      sessionStatus: session.status,
      lastSeen,
      processes: [],
    };
  }
  if (session.status !== 'active') {
    return { state: 'unknown', why: `its session is ${session.status}` };
  }
  const now = Date.now();
  const found = await findOrphanedSessions(
    projectRoot,
    { onlySessionId: sessionId, explicit: true, now },
    null,
  );
  // A queued `cleo run` renews the lease every CLAIM_KEEPALIVE_MS without a session beat, so a
  // renewal counts until the next one is a minute late. A run that executes renews nothing.
  // A lease granted for longer than usual does not show when it was renewed.
  const { CLAIM_KEEPALIVE_MS } = await import('../resources/claim-keepalive.js');
  const renewedAt = Date.parse(claim.leaseExpiresAt) - taskClaimLeaseMs();
  const until = Math.max(
    found.waiting[0]?.until ?? 0,
    renewedAt <= now ? renewedAt + CLAIM_KEEPALIVE_MS + 60_000 : 0,
  );
  const gone = found.candidates[0];
  if (found.waiting.length > 0 || (gone && until > now)) {
    return { state: 'waiting', until: new Date(until).toISOString() };
  }
  if (gone) {
    return {
      state: 'gone',
      reason: 'process-gone',
      sessionStatus: session.status,
      lastSeen,
      processes: gone.keys.flatMap(({ key }) => {
        const proc = bindingProcess(key);
        return proc ? [{ pid: proc.pid, startedAt: proc.startedAt }] : [];
      }),
      ...(gone.workerLease && { agentLease: gone.workerLease }),
    };
  }
  if (found.reserved.length > 0) {
    return {
      state: 'unknown',
      why: 'a worker record, an agent lease or an Orca dispatch still reserves its session',
    };
  }
  if (found.kept.length > 0) {
    return { state: 'unknown', why: 'it recorded no process that can be checked on this machine' };
  }
  return { state: 'live' };
}

/** Whether the store shows no change to a session or its leases since it was judged: its row now, or null. */
async function unchangedSince(
  projectRoot: string,
  session: Session,
  leases: string,
): Promise<Session | null> {
  const fresh = await getSession(session.id, projectRoot);
  if (fresh?.status !== 'active') return null;
  if (sessionLastSeenMs(fresh) > sessionLastSeenMs(session)) return null;
  return (await leaseSnapshot(projectRoot, session.id)) === leases ? fresh : null;
}

/** Run a best-effort read; a failure yields `fallback`. */
async function soft<T>(read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read();
  } catch {
    return fallback;
  }
}

/** Read registered non-bare worktrees asynchronously within `deadline` (T15265). */
async function readWorktreesAsync(
  projectRoot: string,
  deadline: number,
): Promise<Array<{ path: string; branch: string | null }> | null> {
  const [{ runBoundedGit }, { parseWorktreePorcelain, WORKTREE_LIST_ARGS }] = await Promise.all([
    import('../git/bounded-git.js'),
    import('@cleocode/worktree/worktree-locate.js'),
  ]);
  const res = await runBoundedGit(WORKTREE_LIST_ARGS, { cwd: projectRoot, deadline });
  if (res.code !== 0 || res.overflowed || res.timedOut) return null;
  return parseWorktreePorcelain(res.stdout)
    .filter((entry) => entry.bare !== true)
    .map((entry) => ({ path: entry.path, branch: entry.branch }));
}

/**
 * Derive a session's continuation from what it left behind (T14996): the
 * tasks it touched and how (audit log), the tasks it held (claims), their
 * branches, worktrees and the commits on them since it started, and their
 * linked PR heads. No note is read or required.
 *
 * @param projectRoot - Project root.
 * @param session - The session.
 * @param held - Open tasks it held.
 * @param opts - Optional deadline and shared async worktree list.
 * @returns The continuation, or `null` when it left nothing behind.
 * @task T14996
 */
export async function deriveSessionContinuation(
  projectRoot: string,
  session: Pick<Session, 'id' | 'startedAt'>,
  held: readonly HeldTask[],
  opts: {
    deadline?: number;
    checkouts?: Promise<readonly { path: string; branch: string | null }[] | null>;
  } = {},
): Promise<SessionContinuation | null> {
  const { desc, eq } = await import('drizzle-orm');
  const { getDb } = await import('../store/sqlite.js');
  const schema = await import('../store/tasks-schema.js');
  const db = await getDb(projectRoot);
  const audit = await soft(
    async () =>
      db
        .select({
          taskId: schema.auditLog.taskId,
          operation: schema.auditLog.operation,
          action: schema.auditLog.action,
        })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.sessionId, session.id))
        .orderBy(desc(schema.auditLog.timestamp))
        .limit(AUDIT_ROWS_READ)
        .all(),
    [],
  );
  const opsByTask = new Map<string, Set<string>>();
  for (const row of audit) {
    if (!/^T\d+$/.test(row.taskId)) continue;
    const ops = opsByTask.get(row.taskId) ?? new Set<string>();
    ops.add(row.operation ?? row.action);
    opsByTask.set(row.taskId, ops);
  }
  const taskIds = [...new Set([...held.map((t) => t.id), ...opsByTask.keys()])];

  const branches: string[] = [];
  const worktrees: string[] = [];
  const refs: string[] = [];
  if (taskIds.length > 0 && (opts.deadline === undefined || Date.now() < opts.deadline)) {
    await soft(async () => {
      const [{ taskIdFromBranch }, { runBoundedGit }] = await Promise.all([
        import('../worktree/sentinel-index.js'),
        import('../git/bounded-git.js'),
      ]);
      const gitDeadline = () =>
        opts.deadline !== undefined
          ? Math.min(opts.deadline, Date.now() + 2000)
          : Date.now() + 2000;
      const listed = await (opts.checkouts ?? readWorktreesAsync(projectRoot, gitDeadline()));
      if (!listed) return;
      for (const entry of listed) {
        if (opts.deadline !== undefined && Date.now() >= opts.deadline) break;
        const branch = entry.branch ?? 'HEAD';
        const taskId = taskIdFromBranch(branch);
        if (!taskId || !taskIds.includes(taskId)) continue;
        branches.push(branch);
        worktrees.push(entry.path);
        const log = await runBoundedGit(
          ['log', '--format=%h', `--since=${session.startedAt}`, '-n', '5', branch],
          { cwd: projectRoot, deadline: gitDeadline() },
        );
        if (log.code === 0 && !log.overflowed && !log.timedOut) {
          for (const sha of log.stdout.split('\n').filter(Boolean)) refs.push(`commit:${sha}`);
        }
      }
    }, undefined);
  }
  const prHeads = await soft(async () => {
    if (taskIds.length === 0) return [];
    const { linkedPrsFor } = await import('../tasks/pr-link.js');
    return (await linkedPrsFor(projectRoot, taskIds)).map(
      (pr) => `#${pr.prNumber}@${(pr.headSha ?? '').slice(0, 7)} (${pr.taskId})`,
    );
  }, []);

  const { normalizeContinuation } = await import('./handoff.js');
  return normalizeContinuation({
    changedWork: [...opsByTask].map(([taskId, ops]) => `${taskId}: ${[...ops].join(', ')}`),
    nextActions: held.map((t) => `continue ${t.id} (${t.title}): ${adoptCommand(session.id)}`),
    blockers: held.filter((t) => t.status === 'blocked').map((t) => `${t.id} is blocked`),
    branches,
    worktrees,
    prHeads,
    refs,
  });
}

/** Whether a session was active after `at` (ISO-8601). */
function workedAfter(session: Pick<Session, 'startedAt' | 'lastActivity'>, at: string): boolean {
  return sessionLastSeenMs(session) > Date.parse(at);
}

/** Read a closed orphan's marker and continuation from its handoff JSON. */
function parseOrphanHandoff(
  json: string | null | undefined,
): { marker: OrphanMarker; continuation: SessionContinuation | null } | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as {
      orphan?: OrphanMarker;
      continuation?: SessionContinuation | null;
    };
    if (!parsed.orphan || !Array.isArray(parsed.orphan.claims)) return null;
    return { marker: parsed.orphan, continuation: parsed.continuation ?? null };
  } catch {
    return null;
  }
}

/**
 * Close every orphaned session (T14996). The handoff carrying the derived
 * continuation and the held task ids is saved in the same transaction that marks
 * the session ended (its claims are released by the store's end trigger,
 * exactly as a clean end). An end killed before it committed left its note saved:
 * the handoff carries it and the session ends when it was given, so it never
 * stands before a newer session's note (T16277). Then its terminal bindings are
 * dropped and its worktree locks given back (keeping those with unsaved work).
 * When the handoff cannot be written the session is left active with its claims
 * and reported in `failed`, so nothing it held disappears. One backup snapshot
 * is requested for the batch.
 *
 * @param projectRoot - Project root.
 * @param opts - Caller session, probes and clock.
 * @returns The sessions closed (as the board shows them), kept and failed.
 * @task T14996
 */
export async function closeOrphanedSessions(
  projectRoot: string,
  opts: OrphanProbeOptions = {},
): Promise<Pick<ResumeRecovery, 'closed' | 'kept' | 'failed'>> {
  const caller = harnessSignature(opts.keys ?? resolveTerminalKeys());
  const outcome = await closeOrphans(projectRoot, opts, caller);
  return { closed: outcome.closed.map((r) => r.view), kept: outcome.kept, failed: outcome.failed };
}

/**
 * Free the name of an agent that starts again (T16742). Its sessions whose recorded
 * harness process is gone are closed: each keeps its record, and its claims wait for
 * `cleo claim adopt`. Every other one stays as it is. One that nothing can check, and
 * that shows no sign of life since this computer started, is named as silent: it does
 * not stop the start. The start time is calculated and can be wrong after a jump of the
 * clock, so nothing is ended by it.
 *
 * @param projectRoot - Project root.
 * @param agent - The agent's name.
 * @returns The sessions closed, and when each silent one was last seen, by its id.
 * @task T16742
 */
export async function freeAgentName(
  projectRoot: string,
  agent: string,
): Promise<{ closed: ResumeOrphanSession[]; silent: Map<string, number> }> {
  const { closed, kept } = await closeOrphans(
    projectRoot,
    {
      onlyAgent: agent,
      explicit: true,
      // A process nobody can probe may run: only its confirmed absence is a proof.
      isHarnessLive: (key) => isBindingProcessLive(key, (pid) => probePidLiveness(pid) !== 'gone'),
    },
    null,
  );
  const silent = new Map<string, number>();
  const bootMs = kept.length > 0 ? await readBootMs() : null;
  for (const { sessionId } of kept) {
    const session = await getSession(sessionId, projectRoot);
    if (!session) continue;
    const seenMs = sessionLastSeenMs(session);
    const givesWay =
      (bootMs !== null && seenMs < bootMs - BOOT_SLACK_MS) ||
      ((await silentElsewhere(session, projectRoot))?.from ?? Number.POSITIVE_INFINITY) <=
        Date.now();
    if (givesWay) silent.set(sessionId, seenMs);
  }
  return { closed: closed.map(({ view }) => view), silent };
}

/**
 * Run `work` in one write transaction on the project store, once this process's
 * background writes are done (T15912). One of those writes the global store; run
 * between two steps of `work`, it would wait for a process that holds the global
 * store and waits for this one, and both would stall for the 30 s busy timeout.
 */
async function withStoreLocked<T>(projectRoot: string, work: () => Promise<T>): Promise<T> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const { settleBackgroundOps } = await import('../store/background-ops.js');
  const accessor = await getTaskAccessor(projectRoot);
  await settleBackgroundOps(2000);
  return accessor.transaction(work);
}

/**
 * Close a session whose end was killed before it committed, with the note that end was
 * given (T16281). For the sweeps that otherwise only set a session's status: a session
 * without such a note is left to them. It ends when the note was given, so it never
 * stands before a newer session's note, and as `ended`: no reader shows the handoff of
 * an `orphaned` session. `interruptedEnd` in the handoff keeps it an unclean stop for
 * `cleo doctor workers`. The write lock covers this one session.
 *
 * @param projectRoot - Project root.
 * @param session - The session, as judged by the sweep.
 * @param opts - `now`: a note younger than the grace window may belong to an end that still
 *   runs, so the session is kept; omit it when the process is known to be gone.
 *   `closeNote`: a line for the session's own notes.
 * @returns `none` when it saved no note, `closed`, `kept` when it may still be in use, or
 *   why the note could not be read or stored: the session is then open with its note saved.
 * @task T16281
 */
export async function closeWithSavedNote(
  projectRoot: string,
  session: Session,
  opts: { now?: number; closeNote?: string } = {},
): Promise<'none' | 'closed' | 'kept' | { failed: string }> {
  try {
    return await commitSavedNote(projectRoot, session, opts);
  } catch (err) {
    return { failed: err instanceof Error ? err.message : String(err) };
  }
}

/** {@link closeWithSavedNote}, throwing when the note cannot be read or stored. */
async function commitSavedNote(
  projectRoot: string,
  session: Session,
  opts: { now?: number; closeNote?: string },
): Promise<'none' | 'closed' | 'kept'> {
  const uncommitted = await readUncommittedEnd(session, projectRoot);
  if (!uncommitted) return 'none';
  const { inputs, savedAt, json } = uncommitted;
  if (opts.now !== undefined && opts.now - Date.parse(savedAt) < ORPHAN_HARNESS_GRACE_MS) {
    return 'kept';
  }
  const { computeHandoff, markRecoveredEnd } = await import('./handoff.js');
  const given = markRecoveredEnd(inputs, session.id, savedAt);
  const handoff = await computeHandoff(projectRoot, { sessionId: session.id, ...given });
  return withStoreLocked(projectRoot, async () => {
    const fresh = await getSession(session.id, projectRoot);
    if (
      fresh?.status !== session.status ||
      sessionLastSeenMs(fresh) > sessionLastSeenMs(session) ||
      (await readUncommittedEnd(fresh, projectRoot))?.json !== json
    ) {
      return 'kept';
    }
    const claimedTaskIdsAtEnd = (await heldTasks(projectRoot, session.id)).map((t) => t.id);
    const handoffJson = JSON.stringify({
      ...handoff,
      interruptedEnd: { closedAt: new Date(opts.now ?? Date.now()).toISOString() },
      ...(claimedTaskIdsAtEnd.length && { claimedTaskIdsAtEnd }),
    });
    await commitUncommittedEnd(session.id, given, handoffJson, projectRoot);
    await updateSession(
      session.id,
      {
        status: 'ended',
        endedAt: savedAt,
        ...(opts.closeNote && { notes: [...(fresh.notes ?? []), opts.closeNote] }),
      },
      projectRoot,
    );
    return 'closed';
  });
}

async function closeOrphans(
  projectRoot: string,
  opts: OrphanProbeOptions,
  caller: HarnessSignature | null,
): Promise<CloseOutcome> {
  const { candidates, kept } = await findOrphanedSessions(projectRoot, opts, caller);
  const outcome: CloseOutcome = { closed: [], kept, failed: [] };
  if (candidates.length === 0) return outcome;
  const { releaseSessionWorktreeLocksAsync } = await import('../spawn/worktree-lock-holder.js');
  const { findUnsavedTaskWorkAsync } = await import('../worktree/unsaved-gate.js');
  const isExpired = () => opts.deadline !== undefined && Date.now() >= opts.deadline;
  const gitDeadline = () =>
    opts.deadline !== undefined ? Math.min(opts.deadline, Date.now() + 2000) : Date.now() + 2000;
  let sharedWorktrees:
    | Promise<readonly { path: string; branch: string | null }[] | null>
    | undefined;
  const getWorktrees = () =>
    (sharedWorktrees ??= opts.checkouts ?? readWorktreesAsync(projectRoot, gitDeadline()));
  const closedAt = new Date(opts.now ?? Date.now()).toISOString();
  for (const candidate of candidates) {
    const { session, reason, keys, workerLease } = candidate;
    if (isExpired()) {
      outcome.timedOut = true;
      break;
    }
    const held = await heldTasks(projectRoot, session.id);
    const claims = held.map((t) => t.id);
    const leases = await leaseSnapshot(projectRoot, session.id);
    let marker: OrphanMarker = { reason, closedAt, claims, signature: harnessSignature(keys) };
    let continuation = await deriveSessionContinuation(projectRoot, session, held, {
      ...(opts.deadline !== undefined ? { deadline: opts.deadline } : {}),
      checkouts: getWorktrees(),
    });
    if (isExpired()) {
      outcome.timedOut = true;
      break;
    }
    let handoffJson: string | null = null;
    let handoffError: string | null = null;
    let uncommitted: UncommittedSessionEnd | null = null;
    let given: SessionEndInputs | null = null;
    try {
      // The handoff a clean `session end` would compute, with the derived
      // continuation as its next action, plus the orphan marker.
      const { computeHandoff, markRecoveredEnd } = await import('./handoff.js');
      uncommitted = await readUncommittedEnd(session, projectRoot);
      if (uncommitted)
        given = markRecoveredEnd(uncommitted.inputs, session.id, uncommitted.savedAt);
      // Steps the agent gave replace the derived ones, unless it worked on after a refused
      // end: then they are old. A note stands beside the derived ones.
      const derived =
        uncommitted &&
        hasEndInputs({ ...uncommitted.inputs, note: undefined }) &&
        !(continuation?.nextActions.length && workedAfter(session, uncommitted.savedAt))
          ? null
          : continuation;
      const handoff = await computeHandoff(projectRoot, {
        sessionId: session.id,
        ...given,
        ...(derived
          ? {
              continuation: derived,
              ...(derived.nextActions[0] ? { nextAction: derived.nextActions[0] } : {}),
            }
          : {}),
      });
      // The recovery shows the steps that are stored.
      if (!derived) continuation = handoff.continuation ?? null;
      handoffJson = JSON.stringify({
        ...handoff,
        ...(derived?.nextActions.length && { generatedContinuation: true }),
        orphan: marker,
      });
    } catch (err) {
      handoffError = err instanceof Error ? err.message : String(err);
    }
    if (isExpired()) {
      outcome.timedOut = true;
      break;
    }
    // Judged before the slow reads above: re-check right before the first write.
    if (!(await stillOrphaned(projectRoot, candidate, leases, opts))) continue;
    if (isExpired()) {
      outcome.timedOut = true;
      break;
    }
    const restarted = new Error('Spawned worker resumed during handoff');
    let unlock: (() => void) | undefined;
    try {
      // T15912: checked and ended under one write lock, so a second closer can
      // never rewrite the notes of a session already closed and adopted. The write-once
      // handoff is part of it: one left behind by a refused close would block the next (T15947).
      const ended = await withStoreLocked(projectRoot, async () => {
        const fresh = await unchangedSince(projectRoot, session, leases);
        if (!fresh) return false;
        // Another end saved its note since: the next reconcile reads that one.
        const saved = await readUncommittedEnd(fresh, projectRoot);
        if (saved?.json !== uncommitted?.json) return false;
        if (handoffJson !== null) {
          try {
            if (given) await commitUncommittedEnd(session.id, given, handoffJson, projectRoot);
            else await insertHandoffEntry(session.id, handoffJson, projectRoot, 'locked');
          } catch (err) {
            handoffError = err instanceof Error ? err.message : String(err);
          }
        }
        if (handoffError !== null) {
          // An older CLEO may have written it and then failed to end the
          // session: that handoff is the record, so the close resumes from it.
          // It is the record only when it names every claim still held; otherwise
          // the close fails and nothing is released.
          const earlier = parseOrphanHandoff(fresh.handoffJson);
          if (!earlier || claims.some((id) => !earlier.marker.claims.includes(id))) {
            // @sync-invariant none:local-only a session whose handoff cannot be saved stays open with its claims
            throw new Error(handoffError);
          }
          marker = earlier.marker;
          continuation = earlier.continuation;
        }
        if (workerLease && !(await stillDeadWorker(projectRoot, candidate, opts))) throw restarted;
        await updateSession(
          session.id,
          {
            status: 'ended',
            endedAt: uncommitted?.savedAt ?? closedAt,
            notes: [
              ...(fresh.notes ?? []),
              `Closed by CLEO (${reason}); continuation derived from audit, claims, commits and PRs.`,
            ],
          },
          projectRoot,
        );
        if (workerLease) {
          // Lease files can change independently of SQLite. Check again under
          // their writer lock before committing the handoff and claim release.
          unlock = lockWorkerLeaseForClose(workerLease);
          if (workerLeases(projectRoot, opts.now ?? Date.now()).get(session.id) !== workerLease)
            throw restarted;
        }
        return true;
      });
      if (!ended) continue;
    } catch (err) {
      if (err === restarted) continue;
      // Still active with its claims; the next reconcile retries.
      outcome.failed.push({
        sessionId: session.id,
        claims,
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    } finally {
      unlock?.();
    }
    await soft(() => unbindSessionTerminals(session.id, projectRoot), 0);
    await releaseSessionWorktreeLocksAsync(projectRoot, session.id, {
      keepUnsaved: async (taskId) => {
        const trees = await getWorktrees();
        const locatedPath = trees
          ? (trees.find((entry) => {
              const segs = entry.path.split(/[/\\]/).filter((s) => s !== '');
              return segs[segs.length - 1] === taskId;
            })?.path ?? null)
          : undefined;
        return findUnsavedTaskWorkAsync(projectRoot, taskId, {
          deadline: gitDeadline(),
          locatedPath,
        });
      },
    });
    outcome.closed.push({
      signature: marker.signature,
      view: {
        sessionId: session.id,
        name: session.name,
        agent: session.agentIdentifier ?? session.agent ?? null,
        reason: marker.reason,
        startedAt: session.startedAt,
        closedAt: marker.closedAt,
        claims: marker.claims,
        continuation,
        adopt: adoptCommand(session.id),
      },
    });
  }
  if (outcome.closed.length > 0) {
    await soft(async () => {
      const { requestSessionEndSnapshot } = await import('./session-end-snapshot.js');
      await requestSessionEndSnapshot(projectRoot);
    }, undefined);
  }
  return outcome;
}

/** Of `taskIds`, the open ones no session holds: what can still be adopted. */
async function adoptableTasks(projectRoot: string, taskIds: readonly string[]): Promise<string[]> {
  if (taskIds.length === 0) return [];
  const { and, inArray, isNull, notInArray } = await import('drizzle-orm');
  const { TERMINAL_TASK_STATUSES } = await import('@cleocode/contracts/status-registry.js');
  const { getDb } = await import('../store/sqlite.js');
  const schema = await import('../store/tasks-schema.js');
  const db = await getDb(projectRoot);
  const rows = await db
    .select({ id: schema.tasks.id })
    .from(schema.tasks)
    .where(
      and(
        inArray(schema.tasks.id, [...taskIds]),
        isNull(schema.tasks.claimedBySession),
        notInArray(schema.tasks.status, [...TERMINAL_TASK_STATUSES]),
      ),
    )
    .all();
  const open = new Set(rows.map((r) => r.id));
  return taskIds.filter((id) => open.has(id));
}

/** Whether an orphan's notes record that it was already adopted once. */
function alreadyAdopted(notesJson: string | null | undefined): boolean {
  return (notesJson ?? '').includes(ORPHAN_ADOPTED_NOTE);
}

/**
 * The writer appends the orphan marker last. A complete suffix can rule
 * out stale claims, never authorize adoption. An ambiguous suffix needs
 * the full handoff, including markers too long to fit in the index.
 */
function orphanTailClaims(tail: Uint8Array): string[] | undefined {
  const text = Buffer.from(tail).toString('utf8');
  const start = text.lastIndexOf(',"orphan":{');
  const json = tail.length < 512 ? text : start >= 0 ? `{${text.slice(start + 1)}` : undefined;
  const claims = parseOrphanHandoff(json)?.marker.claims;
  return claims?.every((id) => typeof id === 'string') ? claims : undefined;
}

/** Recently closed orphans never adopted whose claimed tasks are still adoptable, newest first. */
async function orphanRecords(
  projectRoot: string,
  limit = ORPHAN_LIST_LIMIT,
): Promise<OrphanRecord[]> {
  const { and, desc, eq, inArray, isNull, lte, sql } = await import('drizzle-orm');
  const { getDb } = await import('../store/sqlite.js');
  const { sessions } = await import('../store/tasks-schema.js');
  const db = await getDb(projectRoot);
  // T15568: match the expression and literal predicate of idx_tasks_sessions_orphan_window.
  // Page over the indexed suffixes. Only adoptable records consume the
  // output limit. A tie on endedAt (including null) resumes by decreasing id.
  const order = [desc(sessions.endedAt), desc(sessions.id)];
  const batch = ORPHAN_LIST_LIMIT * 5;
  const readPage = (range?: SQL) =>
    db
      .select({
        id: sessions.id,
        endedAt: sessions.endedAt,
        tail: sql<Uint8Array>`substr(cast(${sessions.handoffJson} as blob), -512)`,
      })
      .from(sessions)
      .where(
        and(
          eq(sessions.status, 'ended'),
          sql`${sessions.handoffJson} glob '*"[oO][rR][pP][hH][aA][nN]":{*'`,
          range,
        ),
      )
      .orderBy(...order)
      .limit(batch + 1)
      .all();
  // Resolve task state once per page. Read adoption notes only for rows
  // that may have live claims, keeping large handoffs out of both reads.
  const candidateIds = async (page: ReturnType<typeof readPage>) => {
    const candidates = page.map(({ id, tail }) => ({ id, claims: orphanTailClaims(tail) }));
    const tasks = new Set(candidates.flatMap(({ claims }) => claims ?? []));
    const open = new Set(await adoptableTasks(projectRoot, [...tasks]));
    const possible = candidates
      .filter(({ claims }) => !claims || claims.some((id) => open.has(id)))
      .map(({ id }) => id);
    if (!possible.length) return [];
    const notes = await db
      .select({ id: sessions.id, notesJson: sessions.notesJson })
      .from(sessions)
      .where(inArray(sessions.id, possible))
      .all();
    return notes.filter((row) => !alreadyAdopted(row.notesJson)).map((row) => row.id);
  };
  const out: OrphanRecord[] = [];
  let page = readPage();
  let datedOnly = false;
  while (page.length > 0 || datedOnly) {
    const ids = await candidateIds(page.slice(0, batch));
    if (ids.length) {
      const rows = await db
        .select({
          id: sessions.id,
          name: sessions.name,
          agent: sessions.agentIdentifier,
          startedAt: sessions.startedAt,
          handoffJson: sessions.handoffJson,
          notesJson: sessions.notesJson,
        })
        .from(sessions)
        .where(and(eq(sessions.status, 'ended'), inArray(sessions.id, ids)))
        .orderBy(...order)
        .all();
      for (const row of rows) {
        // Offered once: an orphan already adopted is never offered again, even
        // when the adopter later released its tasks.
        if (alreadyAdopted(row.notesJson)) continue;
        const parsed = parseOrphanHandoff(row.handoffJson);
        if (!parsed) continue;
        const claims = await adoptableTasks(projectRoot, parsed.marker.claims);
        if (claims.length === 0) continue;
        out.push({
          signature: parsed.marker.signature,
          view: {
            sessionId: row.id,
            name: row.name,
            agent: row.agent ?? null,
            reason: parsed.marker.reason,
            startedAt: row.startedAt,
            closedAt: parsed.marker.closedAt,
            claims,
            continuation: parsed.continuation,
            adopt: adoptCommand(row.id),
          },
        });
        if (out.length >= limit) return out;
      }
    }
    // The extra row is the inclusive start of the next page. A row-value
    // comparison excludes null dates. Seek them separately after the dated
    // range so SQLite can seek by date and id instead of rescanning the prefix.
    const next = page[batch];
    if (!next && !datedOnly) break;
    datedOnly = next?.endedAt != null;
    page = readPage(
      next?.endedAt != null
        ? sql`(${sessions.endedAt}, ${sessions.id}) <= (${next.endedAt}, ${next.id})`
        : and(isNull(sessions.endedAt), next && lte(sessions.id, next.id)),
    );
  }
  return out;
}

/**
 * Sessions CLEO closed as orphaned, never adopted, whose claimed tasks no
 * session has taken since (T14996), newest first, each with its derived
 * continuation and the one command that adopts its claims. Read-only.
 *
 * @param projectRoot - Project root.
 * @returns The adoptable orphans.
 * @task T14996
 */
export async function listOrphanSessions(projectRoot: string): Promise<ResumeOrphanSession[]> {
  return (await orphanRecords(projectRoot)).map((r) => r.view);
}

/** Most tasks a preview names per crashed session. */
const CRASHED_TASKS_SHOWN = 20;
/** Most rows and tasks a preview names per holder of unknown liveness. */
const UNKNOWN_HOLDERS_SHOWN = 3;
const UNKNOWN_TASKS_SHOWN = 5;

/** Most characters a preview shows of the note of an interrupted end (T16480). */
const CRASHED_NOTE_SHOWN = 400;

/** Unfinished work whose holder is not known to be live (T15912). */
export interface HeldWork {
  /** Sessions proven gone. Its count is null when the check failed. */
  crashedSessions?: ResumeCrashedSessions;
  /** Holders nothing proves live or gone. */
  unknownHolders?: ResumeUnknownHolders;
}

/** How long ago a session was active, for people. */
function ago(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s ago` : `${Math.floor(seconds / 60)}m ago`;
}

/** Every claimed unfinished task with its lease and its holder's row. */
async function claimedTasks(projectRoot: string) {
  const { and, eq, isNotNull, notInArray } = await import('drizzle-orm');
  const { TERMINAL_TASK_STATUSES } = await import('@cleocode/contracts/status-registry.js');
  const { getDb } = await import('../store/sqlite.js');
  const { sessions, tasks } = await import('../store/tasks-schema.js');
  return (await getDb(projectRoot))
    .select({
      id: tasks.id,
      holder: tasks.claimedBySession,
      lease: tasks.leaseExpiresAt,
      status: sessions.status,
      startedAt: sessions.startedAt,
      lastActivity: sessions.lastActivity,
    })
    .from(tasks)
    .leftJoin(sessions, eq(sessions.id, tasks.claimedBySession))
    .where(
      and(isNotNull(tasks.claimedBySession), notInArray(tasks.status, [...TERMINAL_TASK_STATUSES])),
    )
    .orderBy(tasks.id)
    .all();
}

/**
 * The note an interrupted end of a session left, as its recovery would mark it (T16480).
 * Read-only. Null when there is none, when a handoff already carries it, or when it was
 * saved within the grace window: saving it renews no activity, so that end may still run.
 */
async function interruptedEndNote(projectRoot: string, session: Session, now: number) {
  // An unreadable note must not hide the crashed sessions.
  const saved = await soft(() => readUncommittedEnd(session, projectRoot), null);
  if (!saved || now - Date.parse(saved.savedAt) < ORPHAN_HARNESS_GRACE_MS) return null;
  const { holdExcerpts, markRecoveredEnd } = await import('./handoff.js');
  const given = markRecoveredEnd(saved.inputs, session.id, saved.savedAt);
  const blockers = given.continuation?.blockers ?? [];
  // The next action is often the first step too.
  const next = new Set(
    [given.nextAction, ...(given.continuation?.nextActions ?? [])].filter((step) => step?.trim()),
  );
  const note = [
    given.note,
    ...[...next].map((step) => `Next: ${step}`),
    ...blockers.map((blocker) => `Blocker: ${blocker}`),
  ].join('\n');
  const texts = [given.note, ...next, ...blockers];
  const noteHolds = texts.flatMap((text) => holdExcerpts(text ?? '')).length;
  return { note, ...(noteHolds && { noteHolds }) };
}

/**
 * Unfinished work whose holder is not known to be live (T15912). Sessions
 * proven gone come with the command that adopts them, or with when they can be
 * adopted while the grace window runs, or with how to continue when the caller
 * itself resolves to one. Holders of unknown liveness are listed apart, with the
 * take-over the store allows once a lease lapsed. A live session is in neither
 * group, unless a lease of its lapsed: then that task is listed with a read, never a
 * take-over (T16207). A session proven gone also shows the note of an end that was
 * interrupted, once the grace window is over and unless the caller acts as that
 * session (T16480). Read-only: nothing is closed, claimed or adopted.
 *
 * @param projectRoot - Project root.
 * @param probes - Clock and liveness probes (tests).
 * @returns The groups that are not empty, or a null crashed count when the check failed.
 * @task T15912
 */
export async function readHeldWork(
  projectRoot: string,
  probes: Pick<OrphanProbeOptions, 'now' | 'isHarnessLive' | 'isAlive'> = {},
): Promise<HeldWork> {
  const read = 'cleo briefing inject --section resume --full';
  try {
    const now = probes.now ?? Date.now();
    const bound = await resolveBoundSession(projectRoot, undefined, {
      readOnly: true,
      skipRestart: true,
    });
    const own = bound?.session.id;
    // A caller that names its session uses it. A terminal alone may outlive the crash in it.
    const inUse = bound?.via === 'terminal' ? undefined : own;
    const found = await findOrphanedSessions(projectRoot, { ...probes, now, explicit: true }, null);
    const byHolder = new Map<string, Awaited<ReturnType<typeof claimedTasks>>>();
    for (const row of await claimedTasks(projectRoot)) {
      if (row.holder) byHolder.set(row.holder, [...(byHolder.get(row.holder) ?? []), row]);
    }

    const gone = [
      ...found.candidates.map(({ session }) => ({ session, until: null })),
      ...found.waiting,
    ].sort((a, b) => sessionLastSeenMs(b.session) - sessionLastSeenMs(a.session));
    const sessions: ResumeCrashedSessions['sessions'] = [];
    for (const { session, until } of gone) {
      const tasks = (byHolder.get(session.id) ?? []).map((row) => row.id);
      byHolder.delete(session.id);
      const end =
        until === null && session.id !== inUse
          ? await interruptedEndNote(projectRoot, session, now)
          : null;
      if (!tasks.length && !end) continue;
      sessions.push({
        sessionId: session.id,
        ...end,
        tasks,
        ...(session.id === own
          ? { resume: `cleo session resume ${own}` }
          : until === null
            ? { adopt: adoptCommand(session.id) }
            : {
                wait: `Active ${ago(now - sessionLastSeenMs(session))}. Can be adopted from ${new Date(until).toISOString()}.`,
              }),
      });
    }
    for (const { view } of await orphanRecords(projectRoot, Number.POSITIVE_INFINITY))
      sessions.push({ sessionId: view.sessionId, tasks: view.claims, adopt: view.adopt });
    sessions.sort((a, b) => Number(!!b.note) - Number(!!a.note));

    // A reservation is no proof of life. Only a running worker process is.
    const unproven = new Set([...found.kept.map((k) => k.sessionId), ...found.reserved]);
    if (found.reserved.length) {
      const { listWorkerRecords } = await import('../orchestrate/worker-records.js');
      const { sessionsWithRunningWorker } = await import('./index.js');
      const { isPidAlive } = await import('../store/pid-alive.js');
      const records = await listWorkerRecords(projectRoot);
      for (const id of sessionsWithRunningWorker(records, probes.isAlive ?? isPidAlive))
        unproven.delete(id);
    }
    const at = new Date(now).toISOString();
    const lapsed = ({ id, lease }: { id: string; lease: string | null }) => ({
      id,
      ...(lease && lease <= at && { leaseExpired: lease, check: `cleo claim show ${id}` }),
    });
    const unranked = [...byHolder]
      .filter(([id]) => id !== own)
      .flatMap(([sessionId, rows]): ResumeUnknownHolders['holders'] => {
        const seen = rows[0]?.status ? sessionLastSeenMs(rows[0]) : 0;
        if (rows[0]?.status === 'active' && !unproven.has(sessionId)) {
          const tasks = rows.map(lapsed).filter((row) => row.leaseExpired);
          const lastActivity = new Date(seen).toISOString();
          return tasks.length ? [{ sessionId, lastActivity, running: true as const, tasks }] : [];
        }
        return [
          {
            sessionId,
            lastActivity: seen ? new Date(seen).toISOString() : null,
            tasks: rows.map((row) =>
              !row.lease || row.lease <= at || isClosedClaimHolder(row.status ?? undefined)
                ? { ...lapsed(row), takeOver: `cleo claim ${row.id} --take-over` }
                : { id: row.id, leaseUntil: row.lease },
            ),
          },
        ];
      });
    const holders = rankHolders(unranked);
    const lapsedTasks = holders.flatMap(({ tasks }) => tasks).filter((t) => t.leaseExpired).length;
    return {
      ...(sessions.length && {
        crashedSessions: { count: sessions.length, sessions, read },
      }),
      ...(holders.length && {
        unknownHolders: {
          count: holders.length,
          ...(lapsedTasks && { lapsedTasks }),
          holders,
          read,
        },
      }),
    };
  } catch {
    return { crashedSessions: { count: null, sessions: [], read } };
  }
}

/**
 * Order holders for a cut list (T16207): lapsed ones nothing else names, then those that can
 * be taken over, then the most recently active. One running holder nothing else names comes
 * first, so that takeable ones cannot hide it.
 *
 * @param holders - The holders.
 * @param named - Tasks the same view already names elsewhere.
 * @returns The holders in order.
 * @task T16207
 */
export function rankHolders(
  holders: ResumeUnknownHolders['holders'],
  named: ReadonlySet<string> = new Set(),
): ResumeUnknownHolders['holders'] {
  type Holder = ResumeUnknownHolders['holders'][number];
  const takeable = ({ tasks }: Holder) => tasks.some((t) => t.takeOver);
  const unnamed = (row: Holder) =>
    (row.running || takeable(row)) && row.tasks.some((t) => !named.has(t.id));
  const ranked = [...holders].sort(
    (a, b) =>
      Number(unnamed(b)) - Number(unnamed(a)) ||
      Number(takeable(b)) - Number(takeable(a)) ||
      Number(!!b.running) - Number(!!a.running) ||
      (b.lastActivity ?? '').localeCompare(a.lastActivity ?? ''),
  );
  const first = ranked.find((row) => row.running && unnamed(row));
  return first ? [first, ...ranked.filter((row) => row !== first)] : ranked;
}

/**
 * Say who decides while another live session leads (T15912).
 *
 * @param lead - The live lead's `agent@host`.
 * @returns The line shown beside the commands.
 * @task T15912
 */
export function leadDecidesLine(lead: string): string {
  return `${lead} is the live lead and decides who runs these commands.`;
}

/**
 * Cut held work to `rows` per group. The counts and the command that prints the
 * rest always stay (T15912).
 *
 * @param all - What {@link readHeldWork} returned.
 * @param rows - Sessions to keep in each group.
 * @param noteChars - Characters to keep of each note (T16480).
 * @returns The preview.
 * @task T15912
 */
export function previewHeldWork(
  all: HeldWork,
  rows: number,
  noteChars = CRASHED_NOTE_SHOWN,
): HeldWork {
  const cut = <T extends { tasks: unknown[] }>(row: T, max: number): T => ({
    ...row,
    tasks: row.tasks.slice(0, max),
    ...(row.tasks.length > max && { moreTasks: row.tasks.length - max }),
  });
  const { crashedSessions: crashed, unknownHolders: unknown } = all;
  return {
    ...(crashed && {
      crashedSessions: {
        ...crashed,
        sessions: crashed.sessions.slice(0, rows).map((row) => {
          const note = Array.from(row.note ?? '');
          return {
            ...cut(row, CRASHED_TASKS_SHOWN),
            ...(note.length > noteChars && { note: `${note.slice(0, noteChars).join('')}…` }),
          };
        }),
      },
    }),
    ...(unknown && {
      unknownHolders: {
        ...unknown,
        holders: unknown.holders
          .slice(0, Math.min(rows, UNKNOWN_HOLDERS_SHOWN))
          .map((row) => cut(row, UNKNOWN_TASKS_SHOWN)),
      },
    }),
  };
}

/** Result of {@link adoptOrphanClaims}. */
export interface AdoptOrphanClaimsResult {
  /** The orphan adopted from. */
  sessionId: string;
  /** Tasks now claimed by the adopting session. */
  adopted: string[];
  /** Tasks left alone, with why. */
  skipped: Array<{ taskId: string; reason: string }>;
}

/** The session that held a task before, and why taking it over is allowed. */
interface ClaimTransfer {
  /** The session that held it. */
  fromSession: string;
  /** Why it may be taken: how its holder is proven gone, or that it is the caller's own. */
  reason: string;
}

/**
 * Claim `taskId` for `claimant` and record why in the audit log
 * (`task_claim_adopted`, naming the previous holder and the proof).
 */
async function claimAudited(
  projectRoot: string,
  taskId: string,
  claimant: { sessionId: string; agentId: string | null },
  transfer: ClaimTransfer,
): Promise<void> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  const lease = await accessor.claimTask(taskId, { ...claimant, mode: 'acquire' });
  await accessor.appendLog({
    action: 'task_claim_adopted',
    taskId,
    actor: claimant.agentId ?? claimant.sessionId,
    sessionId: claimant.sessionId,
    timestamp: new Date().toISOString(),
    details: { fromSession: transfer.fromSession, reason: transfer.reason },
    after: lease,
  });
}

/** The session that adopted an orphan, from the orphan's notes. */
function adopterOf(orphan: Session): string | undefined {
  const note = orphan.notes?.find((text) => text.startsWith(ORPHAN_ADOPTED_NOTE));
  return note?.slice(ORPHAN_ADOPTED_NOTE.length).replace(/\]$/, '');
}

/**
 * Adopt an orphan's claims, once (T15912). One write transaction checks that
 * nobody adopted it, records the adopter and moves every task, so of two
 * racing agents one gets everything, and an adopter that dies or fails
 * halfway leaves the offer and every task as they were.
 *
 * @param asSuccessor - The claimant continues the orphan: link the two sessions too.
 * @returns What moved, or the session that adopted it first. Then nothing moved.
 */
async function adoptOnce(
  projectRoot: string,
  orphanSessionId: string,
  claimant: { sessionId: string; agentId: string | null },
  asSuccessor = false,
): Promise<AdoptOrphanClaimsResult | { takenBy: string }> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const { CleoError } = await import('../errors.js');
  const { ExitCode } = await import('@cleocode/contracts/exit-codes.js');
  const accessor = await getTaskAccessor(projectRoot);
  return withStoreLocked(projectRoot, async () => {
    const orphan = await getSession(orphanSessionId, projectRoot);
    const parsed = orphan?.status === 'ended' ? parseOrphanHandoff(orphan.handoffJson) : null;
    const result: AdoptOrphanClaimsResult = {
      sessionId: orphanSessionId,
      adopted: [],
      skipped: [],
    };
    if (!orphan || !parsed) {
      result.skipped.push({
        taskId: orphanSessionId,
        reason: 'not a session CLEO closed as orphaned (see cleo resume --board: orphans)',
      });
      return result;
    }
    const adopter = adopterOf(orphan);
    if (adopter && adopter !== claimant.sessionId) return { takenBy: adopter };
    // Linked in the transaction that moves the claims: a crashed session gets one
    // successor (T15876), and a start that is not it takes nothing.
    if (
      asSuccessor &&
      !(await linkSessionSuccessor(orphanSessionId, claimant.sessionId, projectRoot))
    )
      return { takenBy: orphan.nextSessionId ?? orphanSessionId };
    if (!adopter) {
      await updateSession(
        orphanSessionId,
        { notes: [...(orphan.notes ?? []), `${ORPHAN_ADOPTED_NOTE}${claimant.sessionId}]`] },
        projectRoot,
      );
    }
    const open = new Set(await adoptableTasks(projectRoot, parsed.marker.claims));
    for (const taskId of parsed.marker.claims) {
      const task = await accessor.loadSingleTask(taskId);
      if (task?.claim?.sessionId === claimant.sessionId) {
        result.adopted.push(taskId);
        continue;
      }
      if (!open.has(taskId)) {
        result.skipped.push({
          taskId,
          reason: task?.claim ? `claimed by ${task.claim.sessionId}` : 'finished or missing',
        });
        continue;
      }
      try {
        await claimAudited(projectRoot, taskId, claimant, {
          fromSession: orphanSessionId,
          reason: `orphan closed: ${parsed.marker.reason}`,
        });
        result.adopted.push(taskId);
      } catch (err) {
        // A task reserved for another agent is skipped. Any other failure undoes it all.
        if (!(err instanceof CleoError) || err.code !== ExitCode.TASK_CLAIMED) throw err;
        result.skipped.push({ taskId, reason: err.message });
      }
    }
    return result;
  });
}

/**
 * Claim, for `claimant`, every open task an orphaned session held when CLEO
 * closed it (T14996). A task finished or claimed by another session since is
 * skipped with the reason; one the claimant already holds counts as adopted.
 * Each claim is audited (`task_claim_adopted`, with how the holder was
 * proven gone), and the orphan records the adoption so it is offered once.
 * All of it commits together or not at all.
 *
 * @param projectRoot - Project root.
 * @param orphanSessionId - The closed orphan.
 * @param claimant - The adopting session and agent.
 * @returns What was adopted and skipped.
 * @throws CleoError `TASK_CLAIMED`, naming the winner, when another session adopted it first.
 * @task T14996
 */
export async function adoptOrphanClaims(
  projectRoot: string,
  orphanSessionId: string,
  claimant: { sessionId: string; agentId: string | null },
): Promise<AdoptOrphanClaimsResult> {
  const result = await adoptOnce(projectRoot, orphanSessionId, claimant);
  if (!('takenBy' in result)) return result;
  const { CleoError } = await import('../errors.js');
  const { ExitCode } = await import('@cleocode/contracts/exit-codes.js');
  // @sync-invariant none:local-only the adoption marker is compared and set in one local transaction
  throw new CleoError(
    ExitCode.TASK_CLAIMED,
    `Session ${orphanSessionId} was already adopted by ${result.takenBy}. Nothing was moved.`,
    {
      fix: `Leave its tasks to ${result.takenBy} and run cleo next. If that session is gone too, cleo resume shows how to recover its tasks.`,
      details: { field: 'sessionId', sessionId: orphanSessionId, adoptedBy: result.takenBy },
    },
  );
}

/**
 * `cleo claim adopt <sessionId>` (T14996): adopt every claim an orphaned
 * session held for the CALLER's session, starting one implicitly when the
 * caller is unbound (a new one that continues no other orphan, T15912). A target
 * still active is first closed when it is proven gone. One active within
 * {@link ORPHAN_HARNESS_GRACE_MS} is refused with the time to retry, before
 * anything is written. One whose liveness is
 * unknown, that a live agent or harness runs, or whose close failed is left
 * alone and the result says why.
 *
 * @param projectRoot - Project root.
 * @param orphanSessionId - The orphaned session.
 * @returns What was adopted and skipped.
 * @throws CleoError `TASK_CLAIMED` inside the grace window, or when another session adopted it first.
 * @throws CleoError `SESSION_UNBOUND` when the caller has no session and none can be started.
 * @task T14996
 */
export async function adoptSessionClaims(
  projectRoot: string,
  orphanSessionId: string,
): Promise<AdoptOrphanClaimsResult> {
  const { resolveClaimant } = await import('../task-work/claims.js');
  let claimant = await resolveClaimant(projectRoot);
  const { waiting } = await findOrphanedSessions(
    projectRoot,
    { callerSessionId: claimant.sessionId, onlySessionId: orphanSessionId },
    null,
  );
  if (waiting[0]) {
    const { session, until } = waiting[0];
    const { CleoError } = await import('../errors.js');
    const { ExitCode } = await import('@cleocode/contracts/exit-codes.js');
    // @sync-invariant none:local-only refuses before any write; process liveness is this device's knowledge
    throw new CleoError(
      ExitCode.TASK_CLAIMED,
      `Session ${orphanSessionId} was active ${ago(Date.now() - sessionLastSeenMs(session))}. Its harness is gone, but its work may still be running.`,
      {
        fix: `Wait until ${new Date(until).toISOString()}, then run ${adoptCommand(orphanSessionId)}.`,
      },
    );
  }
  if (!claimant.sessionId) {
    const started = await startImplicitSession(projectRoot, { fresh: true });
    if (started) claimant = { sessionId: started.sessionId, agentId: claimant.agentId };
  }
  const sessionId = claimant.sessionId;
  if (!sessionId) {
    const { CleoError } = await import('../errors.js');
    const { ExitCode } = await import('@cleocode/contracts/exit-codes.js');
    const { sessionUnboundFix } = await import('../store/session-store.js');
    // @sync-invariant none:input-shape an unbound adopt is refused before any claim is written
    throw new CleoError(
      ExitCode.SESSION_UNBOUND,
      'Cannot adopt claims: no session is bound to this caller',
      {
        fix: sessionUnboundFix(),
      },
    );
  }
  if ((await getSession(orphanSessionId, projectRoot))?.status === 'active') {
    const outcome = await closeOrphans(
      projectRoot,
      { callerSessionId: sessionId, onlySessionId: orphanSessionId, explicit: true },
      null,
    );
    // Another adopter may have closed it meanwhile: the adoption below decides who wins.
    const closed = (await getSession(orphanSessionId, projectRoot))?.status === 'ended';
    if (outcome.closed.length === 0 && !closed) {
      const failed = outcome.failed[0];
      const reason = failed
        ? `close failed, claims kept by the session: ${failed.message}`
        : outcome.kept.length > 0
          ? 'liveness-unknown: nothing proves the session gone, so its claims stay with it'
          : 'the session is live (or yours): its claims stay with it';
      return {
        sessionId: orphanSessionId,
        adopted: [],
        skipped: [{ taskId: orphanSessionId, reason }],
      };
    }
  }
  return adoptOrphanClaims(projectRoot, orphanSessionId, { sessionId, agentId: claimant.agentId });
}

/** The newest never-adopted orphan the caller continues: same harness and worktree. */
async function continuableOrphan(
  projectRoot: string,
  caller: HarnessSignature,
  closedNow: readonly OrphanRecord[],
): Promise<OrphanRecord | null> {
  const recent = await orphanRecords(projectRoot);
  return [...closedNow, ...recent].find((record) => sameHarness(record.signature, caller)) ?? null;
}

/**
 * Start a session implicitly for an unbound caller (T14996): the first
 * mutation needs no `cleo session start`.
 *
 * Nothing happens (`null`) when `CLEO_IMPLICIT_SESSION=0`, when nothing but
 * a legacy ppid identifies the caller, when the caller is an unqualified
 * member of a shared harness that live agents run under (so
 * `E_SESSION_AMBIGUOUS` still refuses it), or when no binding can be written.
 * A caller with a `CLEO_AGENT_ID` gets its own agent session the way every
 * agent does (it binds only the agent key). Otherwise a session is created
 * and bound, never taking a worktree another session owns unless that
 * session is proven gone. Orphaned sessions are closed first. When one ran in
 * the same harness and worktree and was never adopted, the new session
 * continues it: it records it as its previous session, adopts its claims, and
 * the returned `notice` says so once (`resumed orphan X, adopted claims A,
 * B`). Otherwise orphans stay adoptable through `cleo resume`.
 *
 * @param projectRoot - Project root.
 * @param opts - Caller keys, probes and clock.
 * @returns The start, or `null` when no session was started.
 * @task T14996
 */
export async function startImplicitSession(
  projectRoot: string,
  opts: OrphanProbeOptions = {},
): Promise<ImplicitSessionStart | null> {
  // One resolve-or-create at a time per project in this process; across
  // processes the binding compare-and-set decides (claimTerminalForSession).
  const previous = implicitStartQueue.get(projectRoot) ?? Promise.resolve();
  const run = previous.then(() => startImplicitSessionLocked(projectRoot, opts));
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  implicitStartQueue.set(projectRoot, tail);
  try {
    return await run;
  } finally {
    if (implicitStartQueue.get(projectRoot) === tail) implicitStartQueue.delete(projectRoot);
  }
}

/** Pending implicit starts per project root, so they run one at a time (T14996). */
const implicitStartQueue = new Map<string, Promise<void>>();

/**
 * The loser of a concurrent implicit start (T14996): its session was ended
 * before it took anything; it acts in the winner's session when that is what
 * its keys now resolve to, and is refused otherwise.
 */
async function joinWinner(
  projectRoot: string,
  keys: readonly TerminalKey[],
  closed: readonly OrphanRecord[],
): Promise<ImplicitSessionStart> {
  const winner = await resolveTerminalBinding(projectRoot, keys);
  if (!winner) {
    const { ExitCode } = await import('@cleocode/contracts/exit-codes.js');
    const { CleoError } = await import('../errors.js');
    // @sync-invariant none:input-shape a lost implicit-start race is refused before any claim is taken
    throw new CleoError(
      ExitCode.SESSION_AMBIGUOUS,
      'Another session took this terminal while CLEO was starting one',
      { fix: 'cleo session status' },
    );
  }
  return {
    sessionId: winner.session.id,
    continuedFrom: null,
    adopted: [],
    closed: closed.map((r) => r.view.sessionId),
    notice: '',
  };
}

async function startImplicitSessionLocked(
  projectRoot: string,
  opts: OrphanProbeOptions,
): Promise<ImplicitSessionStart | null> {
  if (process.env[IMPLICIT_SESSION_ENV] === '0') return null;
  const keys = opts.keys ?? resolveTerminalKeys();
  if (!keys.some((k) => k.kind !== 'ppid' && k.kind !== 'ambiguous')) return null;
  const agentKey = keys.find((k) => k.kind === 'agent');
  const provider = keys.find((k) => k.kind === 'provider');
  // An unqualified caller of a harness that live agents share cannot be told
  // apart from them: start nothing, so the ambiguity refusal still applies.
  if (provider && !agentKey) {
    if ((await listLiveAgentsUnderProvider(provider, projectRoot)).length > 0) return null;
  }
  // A start that ran first (here, or in another process) already serves these keys.
  const existing = await resolveTerminalBinding(projectRoot, keys, {
    writeOperation: 'start a session',
  });
  if (existing) {
    return {
      sessionId: existing.session.id,
      continuedFrom: null,
      adopted: [],
      closed: [],
      notice: '',
    };
  }
  const caller = harnessSignature(keys);
  const { closed } = opts.fresh
    ? { closed: [] }
    : await closeOrphans(projectRoot, { ...opts, callerSessionId: null }, caller);
  let match =
    opts.fresh || caller.harness === null
      ? null
      : await continuableOrphan(projectRoot, caller, closed);
  const agentId = process.env['CLEO_AGENT_ID'] || null;
  let id: string;
  if (agentKey) {
    const agentSession = await ensureAgentSession(projectRoot, keys, process.env);
    if (!agentSession) return null;
    id = agentSession;
  } else {
    id = generateSessionId();
    const startedAt = new Date(opts.now ?? Date.now()).toISOString();
    await createSession(
      {
        id,
        name: `implicit ${caller.harness ?? 'session'}`,
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt,
        notes: [IMPLICIT_SESSION_NOTE],
        parentSessionId: (await resolveHarnessParent(id, projectRoot, keys)).parentSessionId,
      },
      projectRoot,
    );
    // Every key is taken by compare-and-set, only when free or held by a session
    // proven gone. Another process that won the caller's binding scope first
    // makes this start lose before it takes any claim.
    const bound = await soft(
      () => claimTerminalForSession(id, projectRoot, keys, opts.isHarnessLive),
      [],
    );
    if (bound === null || bound.length === 0) {
      await updateSession(id, { status: 'ended', endedAt: startedAt }, projectRoot);
      if (bound === null) return joinWinner(projectRoot, keys, closed);
      return null;
    }
  }
  // Lost to another session, the orphan is not continued: this start is simply new.
  const taken = match
    ? await adoptOnce(projectRoot, match.view.sessionId, { sessionId: id, agentId }, true)
    : null;
  if (taken && 'takenBy' in taken) match = null;
  const adopted = taken && 'adopted' in taken ? taken.adopted : [];
  const notice = match
    ? `resumed orphan ${match.view.sessionId}${adopted.length > 0 ? `, adopted claims ${adopted.join(', ')}` : ''}`
    : '';
  return {
    sessionId: id,
    continuedFrom: match?.view.sessionId ?? null,
    adopted,
    closed: closed.map((r) => r.view.sessionId),
    notice,
  };
}

/**
 * Whether an explicit `session start` may replace `session` (T14996): CLEO
 * started it implicitly, and no live process other than the caller's own
 * runs it (every process it recorded is the caller's, or was recorded in this
 * place and is dead, T16749). A live
 * implicit session of another process is never taken over.
 *
 * @param projectRoot - Project root.
 * @param session - The session the start conflicts with.
 * @param keys - The caller's identity keys (defaults to the live terminal's).
 * @param isLive - Process-key liveness probe (tests).
 * @returns `true` when the start may supersede it.
 * @task T14996
 */
export async function isSupersedableImplicit(
  projectRoot: string,
  session: Pick<Session, 'id' | 'notes'>,
  keys: readonly TerminalKey[] = resolveTerminalKeys(),
  isLive: (key: string) => boolean = isBindingProcessLive,
): Promise<boolean> {
  if (!isImplicitSession(session)) return false;
  const own = new Set(keys.map((k) => k.key));
  const bound = (await listSessionBindingKeys([session.id], projectRoot)).get(session.id) ?? [];
  return !bound.some(
    (k) =>
      bindingProcess(k.key) !== null &&
      !own.has(k.key) &&
      (isLive(k.key) || bindingPlace(k.source) !== 'here'),
  );
}

/**
 * End the caller's implicit session so an explicit `session start` can
 * replace it (T14996). Returns the tasks it held: ending releases them (the
 * claim-release trigger), and the caller hands them to the new session with
 * {@link reclaimTasks}. Check {@link isSupersedableImplicit} first.
 *
 * @param projectRoot - Project root.
 * @param sessionId - The implicit session to end.
 * @returns The ids of the tasks it held.
 * @task T14996
 */
export async function supersedeImplicitSession(
  projectRoot: string,
  sessionId: string,
): Promise<string[]> {
  const held = (await heldTasks(projectRoot, sessionId)).map((t) => t.id);
  await updateSession(
    sessionId,
    { status: 'ended', endedAt: new Date().toISOString() },
    projectRoot,
  );
  await unbindSessionTerminals(sessionId, projectRoot);
  return held;
}

/**
 * Claim `taskIds` for `claimant` after superseding `fromSession` (T14996),
 * auditing each claim (`task_claim_adopted`); a task another session claimed
 * or finished in the meantime is skipped.
 *
 * @param projectRoot - Project root.
 * @param taskIds - Tasks to claim.
 * @param claimant - The claiming session and agent.
 * @param fromSession - The superseded session that held them.
 * @returns The ids claimed.
 * @task T14996
 */
export async function reclaimTasks(
  projectRoot: string,
  taskIds: readonly string[],
  claimant: { sessionId: string; agentId: string | null },
  fromSession: string,
): Promise<string[]> {
  if (taskIds.length === 0) return [];
  const open = new Set(await adoptableTasks(projectRoot, taskIds));
  const claimed: string[] = [];
  for (const taskId of taskIds) {
    if (!open.has(taskId)) continue;
    const ok = await soft(async () => {
      await claimAudited(projectRoot, taskId, claimant, {
        fromSession,
        reason: 'implicit session superseded by an explicit session start of the same caller',
      });
      return true;
    }, false);
    if (ok) claimed.push(taskId);
  }
  return claimed;
}

/**
 * Reconcile before `cleo resume` reads the board (T14996): close orphaned
 * sessions (reporting those of unknown liveness and failed closes); when the
 * caller is bound and a never-adopted orphan ran in its harness and worktree,
 * adopt that orphan's claims; and release claims of agents offline past the
 * threshold ONLY when their holder is provably gone (no active session row, or
 * every process it recorded is dead and no live agent runs it). The caller's
 * own claims and those of a holder of unknown liveness are never released;
 * the latter are reported in `kept`.
 *
 * @param projectRoot - Project root.
 * @param opts - Caller keys, probes and clock.
 * @returns What was closed, kept, failed, continued and released.
 * @task T14996
 */
export async function reconcileOnResume(
  projectRoot: string,
  opts: OrphanProbeOptions = {},
): Promise<ResumeRecovery> {
  const isExpired = () => opts.deadline !== undefined && Date.now() >= opts.deadline;
  if (isExpired()) {
    opts.onDeadlineExceeded?.();
    return { closed: [], kept: [], failed: [], continued: null, released: [] };
  }
  const bound = opts.callerSessionId
    ? null
    : await soft(() => resolveBoundSession(projectRoot), null);
  const callerSessionId = opts.callerSessionId ?? bound?.session.id ?? null;
  if (callerSessionId) {
    const { assertSessionHolder } = await import('./role-guard.js');
    await assertSessionHolder(projectRoot, callerSessionId);
  }
  const caller = harnessSignature(opts.keys ?? resolveTerminalKeys());
  const outcome = await closeOrphans(projectRoot, { ...opts, callerSessionId }, caller);
  let continued: ResumeRecovery['continued'] = null;
  const expire = (keptList: ResumeRecovery['kept'] = outcome.kept): ResumeRecovery => {
    opts.onDeadlineExceeded?.();
    return {
      closed: outcome.closed.map((r) => r.view),
      kept: keptList,
      failed: outcome.failed,
      continued,
      released: [],
    };
  };
  if (outcome.timedOut || isExpired()) return expire();
  if (callerSessionId && caller.harness !== null) {
    const match = await continuableOrphan(projectRoot, caller, outcome.closed);
    if (isExpired()) return expire();
    if (match) {
      const agentId = bound?.session.agentIdentifier ?? process.env['CLEO_AGENT_ID'] ?? null;
      const taken = await adoptOnce(projectRoot, match.view.sessionId, {
        sessionId: callerSessionId,
        agentId,
      });
      if ('adopted' in taken)
        continued = { sessionId: match.view.sessionId, adopted: taken.adopted };
    }
  }
  if (isExpired()) return expire();
  const { listUnownedClaims, releaseUnownedClaims } = await import(
    '../task-work/unowned-claims.js'
  );
  const nowIso = opts.now === undefined ? undefined : new Date(opts.now).toISOString();
  const window = {
    ...(opts.offlineMinutes !== undefined ? { offlineMinutes: opts.offlineMinutes } : {}),
    ...(nowIso ? { now: nowIso } : {}),
  };
  // A session whose close failed keeps every claim: nothing of it is released.
  const failedHolders = new Set(outcome.failed.map((f) => f.sessionId));
  const unowned = (await listUnownedClaims(projectRoot, window)).items.filter(
    (c) => c.sessionId !== callerSessionId && !failedHolders.has(c.sessionId),
  );
  if (isExpired()) return expire();
  const holders = [...new Set(unowned.map((c) => c.sessionId))];
  const { sessionsHeldByAgents } = await import('./index.js');
  const byAgent = holders.length
    ? await sessionsHeldByAgents(projectRoot, opts.now ?? Date.now(), opts.isAlive)
    : new Set<string>();
  if (isExpired()) return expire();
  const gone = new Set<string>();
  const kept = [...outcome.kept];
  for (const holder of holders) {
    if (isExpired()) return expire(kept);
    if (byAgent.has(holder)) continue;
    if (
      await isSessionProvenGone(holder, projectRoot, opts.isHarnessLive, { requirePlace: true })
    ) {
      gone.add(holder);
      continue;
    }
    if (isExpired()) return expire(kept);
    const verdict = (
      await sessionsHeldByBindings([holder], projectRoot, opts.isHarnessLive, {
        judgeWorktreeByProcess: true,
        requirePlace: true,
      })
    ).get(holder);
    if (verdict !== 'live-harness' && !kept.some((k) => k.sessionId === holder)) {
      const claims = unowned.filter((c) => c.sessionId === holder).map((c) => c.taskId);
      kept.push({ sessionId: holder, reason: 'liveness-unknown', claims });
    }
  }
  if (isExpired()) return expire(kept);
  const confirmed = new Map(
    unowned.filter((c) => gone.has(c.sessionId)).map((c) => [c.taskId, c] as const),
  );
  const taskIds = [...confirmed.keys()];
  const released =
    taskIds.length > 0
      ? (
          await releaseUnownedClaims(projectRoot, {
            ...window,
            taskIds,
            confirmed,
            deadline: opts.deadline,
          })
        ).released
      : [];
  if (isExpired()) opts.onDeadlineExceeded?.();
  return {
    closed: outcome.closed.map((r) => r.view),
    kept,
    failed: outcome.failed,
    continued,
    released,
  };
}
