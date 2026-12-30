/** Local duplicate conversations after a crash (T15875). No seat transfer or process control. */
import { hash } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { DataAccessor } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { DuplicateSession, DuplicateSessionReport } from '@cleocode/contracts/resume.js';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { CleoError } from '../errors.js';
import { getProjectRoot } from '../project-scope.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { tasksGoal } from '../store/schema/goal.js';
import { sessionTerminalBindings as bindings } from '../store/session-binding-schema.js';
import {
  bindResumedSession,
  holdingProcess,
  isDetachedScript,
  isQuietUnrecorded,
  isSessionProvenGone,
  isStillSilent,
  listSessionBindingKeys,
  readSilentHolders,
  resolveBoundSession,
  SESSION_LIVE_TTL_MS,
  type SilentHolders,
  sessionLastSeenMs,
  sessionsHeldByBindings,
  startOwnSession,
  touchSessionActivity,
} from '../store/session-store.js';
import { getDb, getDbPath } from '../store/sqlite.js';
import { runWithWriteActorOp } from '../store/sync/write-actor.js';
import { sessions } from '../store/tasks-schema.js';
import type { LeadCrashCheckpoint } from './lead-checkpoint.js';
import { resolveSessionIdFromEnv } from './session-id.js';
import {
  bindingProcess,
  conversationKey,
  harnessAbove,
  isBindingProcessLive,
  isScriptOf,
  movedOn,
  namesNoAgent,
  resolveTerminalKeys,
  unreadAncestor,
} from './terminal-identity.js';

/** The key the same process and conversation has without its session's name or id. */
const withoutAgent = (key: string) =>
  /^harness:.*\|(agent|session):/.test(key)
    ? key.replace(/#agent=[^|]*/, '').replace(/\|(agent|session):.*$/, '')
    : key;

/** Marks a conflict that rests on an incomplete read of the caller, not on a second copy. */
const UNREAD_CALLER = 'unread pid ';

/** The active lead checkpoint. Its schema stays off ordinary writes, as in the claim heartbeat. */
async function leadSeat(root: string) {
  const accessor = await getTaskAccessor(root);
  const stored = await accessor.getMetaValue<LeadCrashCheckpoint>('lead_checkpoint');
  return stored?.phase === 'active'
    ? (await import('./lead-checkpoint.js')).parseCheckpoint(stored)
    : null;
}

/**
 * The session that holds the lead's seat.
 * @param root - Project directory.
 * @returns Its id, or undefined when no lead checkpoint is active.
 * @task T15876
 */
export async function leadSeatSession(root: string): Promise<string | undefined> {
  return (await leadSeat(root))?.sessionId;
}

/**
 * The agent name in the active lead checkpoint of a session.
 * @param root - Project directory.
 * @param sessionId - The session that must hold the seat.
 * @returns The name, or null when the checkpoint is another session's or has none.
 * @task T16259
 */
export async function leadSeatAgent(root: string, sessionId: string): Promise<string | null> {
  const seat = await leadSeat(root);
  return seat?.sessionId === sessionId ? seat.agent : null;
}

/**
 * Inspect narrow identity columns only. An inactive target (explicit resume or a
 * stale env id) always comes after incumbents. Heartbeats affect eligibility,
 * never the order of eligible holders.
 */
async function conflicts(root: string, target?: string, quiet = false) {
  const db = await getDb(root);
  const active = eq(sessions.status, 'active');
  const rows = db
    .select({
      id: sessions.id,
      status: sessions.status,
      name: sessions.name,
      startedAt: sessions.startedAt,
      lastActivity: sessions.lastActivity,
      handle: sessions.agentHandle,
      identifier: sessions.agentIdentifier,
      agent: sessions.agent,
      owner: tasksGoal.agentId,
      goal: sql<string | null>`json_extract(${tasksGoal.goalKind}, '$.targetTaskId')`,
      intent: tasksGoal.intent,
    })
    .from(sessions)
    .leftJoin(tasksGoal, and(eq(tasksGoal.sessionId, sessions.id), eq(tasksGoal.status, 'active')))
    .where(target ? or(active, eq(sessions.id, target)) : active)
    .orderBy(sql`${sessions.status} <> 'active'`, sessions.startedAt, sessions.id)
    .all();
  const seat = await leadSeat(root);
  const roles = new Map<string, Set<string>>();
  const cutoff = Date.now() - SESSION_LIVE_TTL_MS;
  const expired = new Set<string>();
  // The first write of a named caller starts a session like this one, always with its keys.
  const byFirstWrite = new Set(rows.filter((r) => r.name === `agent ${r.handle}`).map((r) => r.id));
  for (const row of rows) {
    if (row.status === 'active' && sessionLastSeenMs(row) < cutoff) expired.add(row.id);
    const keys = roles.get(row.id) ?? new Set<string>();
    for (const name of [row.handle, row.identifier, row.agent, row.owner]) {
      if (name?.trim()) keys.add(`agent:${name.trim()}`);
    }
    if (row.id === seat?.sessionId) keys.add(seat.agent ? `agent:${seat.agent}` : 'lead');
    if (row.goal) keys.add(`goal:${row.goal}`);
    // Never print private free-form goal text on a shared board.
    else if (row.intent?.trim()) keys.add(`goal:${hash('sha256', row.intent.trim(), 'hex')}`);
    if (keys.size) roles.set(row.id, keys);
  }
  const duplicates: DuplicateSession[] = [];
  const wanted = target ? roles.get(target) : undefined;
  if (!roles.size || (target && !wanted)) return duplicates;

  const groups = new Map<string, string[]>();
  for (const [id, keys] of roles) {
    for (const key of keys) {
      if (wanted && !wanted.has(key)) continue;
      const group = groups.get(key) ?? [];
      group.push(id);
      groups.set(key, group);
    }
  }
  const keys = target ? resolveTerminalKeys() : [];
  const mine = new Set(keys.map((k) => k.key));
  /**
   * A session nobody else runs: only this process does, or a first write started it and its caller
   * took the keys along to another. It never stands in the way of the target (T15876). Any other
   * session without a record may be run by a host that identifies nobody: its heartbeat holds it.
   */
  const isIdle = async (id: string) => {
    const stored = (await listSessionBindingKeys([id], root)).get(id) ?? [];
    if (stored.length === 0) return byFirstWrite.has(id) && id !== seat?.sessionId;
    return (
      stored.some((k) => (k.kind === 'agent' || k.kind === 'harness') && mine.has(k.key)) &&
      !stored.some((k) => !mine.has(k.key) && isBindingProcessLive(k.key))
    );
  };
  // T16742: a session that was silent when another of its name started holds nothing against that
  // one until it works again. Only what the start recorded counts.
  const silentBy = new Map<string, SilentHolders>();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const gaveWay = async (id: string, ids: readonly string[]): Promise<boolean> => {
    const row = byId.get(id);
    for (const by of target ? [target] : ids) {
      if (!row || by === id) continue;
      const silent = silentBy.get(by) ?? (await readSilentHolders(by, root));
      silentBy.set(by, silent);
      if (isStillSilent(silent, row)) return true;
    }
    return false;
  };
  for (const [role, ids] of groups) {
    if (ids.length < 2) continue;
    // The checkpoint wins while active. A dead session being resumed never displaces a live one.
    const live: string[] = [];
    for (const id of ids) {
      if (target && id !== target && (await isIdle(id))) continue;
      if (id !== target && (await gaveWay(id, ids))) continue;
      // Expiry releases only the role. A live process still holds it even while idle.
      if (expired.has(id)) {
        if ((await sessionsHeldByBindings([id], root)).get(id) !== 'live-harness') continue;
      } else if (await isSessionProvenGone(id, root)) continue;
      if (id === seat?.sessionId) live.unshift(id);
      else live.push(id);
    }
    if (target && !live.includes(target)) live.push(target);
    const [holder, ...others] = live;
    if (holder) for (const duplicate of others) duplicates.push({ role, holder, duplicate });
  }

  // A repeated bind updates boundAt in place. Keep insertion order so retries
  // cannot change which harness owns an already duplicated session.
  const bound = db
    .select({ id: bindings.sessionId, key: bindings.bindingKey, kind: bindings.keyKind })
    .from(bindings)
    .where(
      and(
        or(
          eq(bindings.keyKind, 'harness'),
          and(inArray(bindings.keyKind, ['provider', 'agent']), eq(bindings.boundByProvider, true)),
        ),
        target ? eq(bindings.sessionId, target) : inArray(bindings.sessionId, [...roles.keys()]),
      ),
    )
    .orderBy(sql`rowid`)
    .all();
  const harness = keys.find((k) => k.kind === 'harness');
  const processOf = (key: string | undefined) => key?.split(/[#|]/)[0];
  const holdingKey = holdingProcess(
    bound.map((row) => row.key),
    keys,
  );
  const below =
    target !== undefined && holdingKey !== undefined && isScriptOf(holdingKey, keys, target);
  // T15970: a slow `ps` hides the caller's harness, and both copies share the provider key. Asked
  // after the walk to the holder: a script's own program is known, but one above it may be unread (T16472).
  const program = processOf(harness?.key);
  const unreadPid =
    target && !below && (!program || namesNoAgent({ key: program })) ? unreadAncestor() : null;
  const isUnread = (key: string) => unreadPid !== null && bindingProcess(key)?.pid === unreadPid;
  // A script that the holder runs, or a detached one of the recorded conversation, whatever name it
  // exports, is its holder's: no copy.
  const script =
    below ||
    (target !== undefined && unreadPid === null && (await isDetachedScript(target, root, keys)));
  // The pid of the unread process is known. If the session is bound to it in this conversation,
  // this is the holder. Where no `ps` can run, the conversation alone has to do: a second copy is
  // not seen there. Either way the caller gets the key a working `ps` would give it.
  const conversation = conversationKey(keys);
  const same = harness
    ? []
    : bound.filter(
        (row) => row.kind === 'harness' && conversation && conversationKey([row]) === conversation,
      );
  const own =
    same.find((row) => isUnread(row.key)) ??
    (unreadPid === null && same.length > 0 && harnessAbove() === 'no-ps' ? same[0] : undefined);
  const caller = script
    ? undefined
    : (harness ??
      (own && { ...own, key: withoutAgent(own.key) }) ??
      keys.find((k) => k.kind === 'agent' || k.kind === 'provider'));
  if (unreadPid !== null && !isUnread(caller?.key ?? '')) {
    const live = bound.find(
      ({ key, kind }) =>
        kind === 'harness' && processOf(key) !== program && isBindingProcessLive(key),
    );
    if (live)
      duplicates.push({
        role: [...roles.get(live.id)!][0]!,
        holder: live.id,
        duplicate: live.id,
        holderBinding: `pid ${bindingProcess(live.key)?.pid}`,
        duplicateBinding: UNREAD_CALLER + unreadPid,
      });
  }
  // A session started by name or resumed by id beside another is bound under that name or id. A
  // caller that names it by CLEO_SESSION_ID alone has the bare key of the same process: one copy, not two (T15876).
  // Never the reverse: a caller with a name of its own is not the unnamed holder. Nor when another
  // process was recorded first: then the caller's named row is a refused copy's (T15997).
  const holding = processOf(holdingKey);
  const beside =
    target && caller?.kind === 'harness' && holding && processOf(caller.key) !== holding;
  const named = new Set(
    (beside ? [] : bound).flatMap((row) => {
      const bare = withoutAgent(row.key);
      return bare === row.key ? [] : [`${row.id} ${bare}`];
    }),
  );
  if (
    target &&
    caller &&
    !named.has(`${target} ${caller.key}`) &&
    !bound.some((row) => row.key === caller.key)
  )
    bound.push({ id: target, key: caller.key, kind: caller.kind });
  for (const [id, copies] of Map.groupBy(bound, (row) => row.id)) {
    if (copies.length < 2) continue;
    // A provider and the harness scoped to it identify ONE copy. Historical
    // owner rows and proven dead processes cannot hold a role.
    const scoped = new Set(
      copies.map((row) => bindingProcess(row.key)?.under?.replace(/\|session:.*$/, '')),
    );
    // A script whose ancestors cannot be read may as well be a copy: its conversation proves nothing.
    const unread =
      caller?.kind === 'provider' &&
      resolveSessionIdFromEnv() === id &&
      harnessAbove() === 'unread';
    let holderBinding: string | undefined;
    const recorded = copies.some((row) => row.key !== caller?.key && bindingProcess(row.key));
    const crashed =
      recorded &&
      !copies.some(
        ({ key }) => key !== caller?.key && bindingProcess(key) && isBindingProcessLive(key),
      );
    // Only the process recorded first, or the caller, holds: once it is dead, a copy that an older
    // release refused but still recorded gives no right to the session (T15997).
    for (const { key, kind } of copies) {
      if (
        (scoped.has(key) && !(unread && key === caller?.key)) ||
        named.has(`${id} ${key}`) ||
        /^(?!harness:).*\|session:/.test(key)
      )
        continue;
      const pid = bindingProcess(key)?.pid;
      // A conversation without a process holds nothing against a caller that names the session or
      // whose process holds it, nor once every process on record is dead (T16259), and a caller's own key nothing against its process: a plain
      // shell has one beside the other.
      if (
        target &&
        !pid &&
        key !== caller?.key &&
        (quiet ||
          crashed ||
          mine.has(key) ||
          (holding && processOf(caller?.key) === holding) ||
          (!recorded && resolveSessionIdFromEnv() === id))
      )
        continue;
      if (target && pid && key !== caller?.key && processOf(key) !== holding) continue;
      // The caller's own process: recorded when it acted by CLEO_SESSION_ID alone (T15922), or
      // under an earlier conversation, when the caller still names the session itself (T15876).
      if (
        target &&
        caller &&
        pid &&
        key !== caller.key &&
        key.split(/[#|]/)[0] === caller.key.split(/[#|]/)[0] &&
        (key.endsWith(`|session:${id}`) || resolveSessionIdFromEnv() === id)
      )
        continue;
      if (pid && key !== caller?.key && (movedOn(key, keys) || !isBindingProcessLive(key)))
        continue;
      // Shared harness servers may host distinct provider conversations on one PID.
      const label =
        pid && holderBinding !== `pid ${pid}`
          ? `pid ${pid}`
          : `${kind} ${hash('sha256', key, 'hex').slice(0, 12)}`;
      if (!holderBinding) holderBinding = label;
      else if (holderBinding !== label && (!target || key === caller?.key))
        duplicates.push({
          role: [...roles.get(id)!][0]!,
          holder: id,
          duplicate: id,
          holderBinding,
          duplicateBinding: label,
        });
    }
  }
  return duplicates;
}

/**
 * Serialize the check, activation and binding in the accessor's BEGIN IMMEDIATE.
 * @remarks For an active session, omit the activation callback to bind only.
 * @param root - Project directory.
 * @param accessor - Accessor for that project.
 * @param sessionId - Session being resumed.
 * @param activate - Write activation and focus changes after winning the seat.
 * @param proven - AgentMBX names the caller as the live lead, so an earlier conversation yields.
 * @returns The terminal key kinds that now identify this caller.
 * @example
 * ```typescript
 * const boundTo = await resumeAsHolder(root, accessor, session.id, restoreFocus);
 * ```
 */
export function resumeAsHolder(
  root: string,
  accessor: DataAccessor,
  sessionId: string,
  activate?: () => Promise<void>,
  proven = false,
) {
  return runWithWriteActorOp('session.resume', () =>
    accessor.transaction(async () => {
      const quiet = !proven && (await isQuietUnrecorded(sessionId, root));
      await assertSessionHolder(root, sessionId, false, quiet || proven);
      await activate?.();
      await touchSessionActivity(sessionId, root, Date.now(), 'resume');
      const bound = await bindResumedSession(sessionId, root, quiet || proven);
      if (quiet)
        (await import('../output.js')).pushWarning({
          // @sync-invariant none:local-only the resume went through; the line names its one assumption
          code: 'W_SESSION_ACTING',
          message: `Session ${sessionId} had no process on record and was quiet for 5 minutes, so this program now holds it. If its earlier program still runs, close it: its next write there is refused.`,
        });
      return bound;
    }),
  );
}

/**
 * List local active copies, excluding dead processes and expired unbound holders.
 * @remarks The default report reserves space for other evidence on the lead board.
 * @param root - Project directory.
 * @param all - Include every copy for the detailed worker inventory.
 * @returns A bounded report by default, with empty diagnostics omitted.
 * @example
 * ```typescript
 * const inventory = await duplicateSessions(root, true);
 * ```
 */
export async function duplicateSessions(
  root: string,
  all = false,
): Promise<DuplicateSessionReport> {
  if (!existsSync(getDbPath(root))) return {};
  const rows = await conflicts(root);
  if (!rows.length) return {};
  if (all) return { duplicateSessions: rows };
  // Reserve space for STOP and HOLD evidence on the 8 KiB lead board.
  let bytes = 0;
  const overflow = rows.findIndex((row) => {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    return bytes > 1024;
  });
  return overflow < 0
    ? { duplicateSessions: rows }
    : {
        duplicateSessions: rows.slice(0, overflow),
        moreDuplicates: {
          count: rows.length - overflow,
          read: 'cleo doctor workers --skip-orca --skip-git --field /data/duplicateSessions',
        },
      };
}

/**
 * Refuse a duplicate before the caller acts on an explicit or inferred binding.
 * @remarks A missing project or unbound caller has no local role to check.
 * @param root - Project directory, defaulting to the caller's project.
 * @param sessionId - Resolved session ID, or omit to resolve without rebinding.
 * @param releasingSelf - Permit ending or suspending this session, unless another harness owns it.
 * @param quiet - A resume of a session without a process on record that was quiet long enough (T16097).
 * @throws CleoError naming the holder when another conversation owns the seat.
 * @example
 * ```typescript
 * await assertSessionHolder(root, session.id);
 * ```
 */
export async function assertSessionHolder(
  root = getProjectRoot(),
  sessionId?: string,
  releasingSelf = false,
  quiet = false,
): Promise<void> {
  if (!existsSync(getDbPath(root))) return;
  const id =
    sessionId ??
    (await resolveBoundSession(root, undefined, { readOnly: true, skipRestart: true }))?.session.id;
  if (!id) return;
  const conflict = (await conflicts(root, id, quiet)).find(
    (row) => row.duplicate === id && (!releasingSelf || row.holder === id),
  );
  if (!conflict) return;
  const { role, holder, holderBinding, duplicateBinding } = conflict;
  if (duplicateBinding?.startsWith(UNREAD_CALLER)) {
    // @sync-invariant none:local-only an unread caller cannot act under an identity another process holds
    throw new CleoError(
      ExitCode.SESSION_AMBIGUOUS,
      `The check for a second copy of session ${id} is incomplete: ${holderBinding} holds it, and ps could not read your own process. Nothing was written.`,
      {
        details: { field: 'sessionId', ...conflict },
        codeName: 'E_SESSION_DUPLICATE_HOLDER',
        fix: 'Run the same command again when the machine is less busy. If ps still fails, inspect cleo session board --lead before any other step.',
      },
    );
  }
  // T15876: a helper that inherited the holder's name ends only its own copy and takes a new one.
  const separate =
    !holderBinding && role === `agent:${process.env['CLEO_AGENT_ID']?.trim()}`
      ? `If you are another agent that inherited the name, first run 'cleo session end', then ${await startOwnSession()} Otherwise: `
      : '';
  // Only the caller's own copy may be ended: one it tried to resume may be a crashed lead's (T15876).
  const current = await resolveBoundSession(root, undefined, {
    readOnly: true,
    skipRestart: true,
  }).catch(() => null);
  const leave =
    current?.session.id === id
      ? `end your active copy with cleo session end --session ${id}`
      : 'continue in the program that runs it';
  // @sync-invariant none:local-only duplicate resumed callers cannot act under a held identity
  throw new CleoError(
    ExitCode.SESSION_AMBIGUOUS,
    `Session ${id} is a duplicate. ${holder}${holderBinding ? ` (${holderBinding})` : ''} holds ${role}. Stop this copy.`,
    {
      details: { field: 'sessionId', ...conflict },
      codeName: 'E_SESSION_DUPLICATE_HOLDER',
      fix: holderBinding
        ? `Continue in the program that runs it (${holderBinding}). If that one is only a copy, close it, then repeat this command. Do not end the shared session. To work separately, ${await startOwnSession()}`
        : `${separate}Inspect cleo session board --lead. If ${holder} is live, ${leave}. Otherwise retry cleo session resume ${id} after ${SESSION_LIVE_TTL_MS / 3_600_000} hours without a heartbeat.`,
    },
  );
}
