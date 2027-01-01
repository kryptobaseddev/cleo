/**
 * Read-only crash-worker inventory (`cleo doctor workers`, T15780).
 *
 * After a host reboot, harness crash, or Orca restart, a lead needs one
 * read-only call that lists every worker in flight at the last unclean stop
 * with its task, last reported commit SHA, last heartbeat, git remote/worktree
 * state, provider failure kind (such as `usage_limit`), and canonical outcome
 * (`done`, `failed`, `lost`, `unknown`).
 *
 * Strictly read-only: opens the project store via `openCleoDbSnapshot`
 * (`readOnly: true`) and `listWorkerRecords(root, onUnreadable)`, runs only
 * read-only git/Orca/PID probes, and never mutates tasks, sessions, claims,
 * worktrees, or Orca dispatches.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @module sessions/crash-workers
 * @packageDocumentation
 * @task T15780
 */

import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type {
  CrashWorkerGitState,
  CrashWorkerRow,
  CrashWorkersReport,
  CrashWorkersSummary,
  CrashWorkersUncleanStop,
  ProviderFailureKind,
  WorkerFlightOutcome,
} from '@cleocode/contracts/crash-workers.js';
import type {
  OrcaActiveWorkerFailure,
  OrcaActiveWorkerPage,
  OrcaAttempt,
} from '@cleocode/contracts/orca-execution.js';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { runBoundedGit } from '../git/bounded-git.js';
import { listWorkerRecords, type WorkerRecord } from '../orchestrate/worker-records.js';
import { START_TOLERANCE_MS } from '../resources/process-footprint.js';
import { loadNodeSqliteDrizzle } from '../store/drizzle-node-sqlite.js';
import { openCleoDbSnapshot } from '../store/open-cleo-db.js';
import { tasksAuditLog, tasksSchemaMeta } from '../store/schema/cleo-project/audit.js';
import { tasksAgentErrorLog, tasksAgentInstances } from '../store/schema/cleo-project/runtime.js';
import { tasksSessions, tasksTasks } from '../store/schema/cleo-project/tasks-core.js';
import { getDbPath } from '../store/sqlite.js';
import { assertStorePathIsNotWorktreeResident } from '../store/worktree-isolation-guard.js';
import { taskIdFromBranch, taskIdFromWorktreeDir } from '../worktree/sentinel-index.js';
import { hostBackgroundJobProbe } from './background-jobs.js';
import { LEAD_CHECKPOINT_KEY, LEAD_CHECKPOINT_PREVIOUS_KEY } from './lead-checkpoint.js';
import { readResumeCheckouts, readResumeRefs } from './resume-git.js';

// TODO(#3577): share the boot tolerance and PID identity check with background-jobs.ts once merged.
const SAME_BOOT_TOLERANCE_MS = 120_000;

/** Allow two minute-spaced heartbeats for an abrupt exit just before the stop. */
const STOP_HEARTBEAT_WINDOW_MS = 120_000;

/** Local ref prefix in `git for-each-ref` output. */
const LOCAL_PREFIX = 'refs/heads/';
/** Origin remote ref prefix in `git for-each-ref` output. */
const ORIGIN_PREFIX = 'refs/remotes/origin/';

/** Maximum length for concise failure messages in worker rows. */
const MAX_FAILURE_MESSAGE_LENGTH = 240;

/** One checkout entry returned by {@link CrashWorkersDeps.readCheckouts}. */
export interface CrashWorkerCheckoutEntry {
  /** Absolute path to the worktree directory. */
  path: string;
  /** Checked-out local branch name, or `null` when detached. */
  branch: string | null;
  /** Current HEAD commit SHA, or `null` when unborn. */
  head: string | null;
  /** Inferred CLEO task ID, or `null`. */
  taskId: string | null;
}

/** Injectable probes for {@link inspectCrashWorkers} (offline tests and CLI wiring). */
export interface CrashWorkersDeps {
  /** Current wall-clock time in epoch ms. */
  nowMs?: number;
  /** Current host boot time in epoch ms, or null when the host does not say. */
  bootAtMs?: () => number | null;
  /** Local PID liveness probe (`false` = confirmed exited, `null` = unknown). */
  isPidAlive?: (pid: number) => boolean | null;
  /** OS process start (UTC ps lstart or ISO), or null when unavailable. */
  pidStartedAt?: (pid: number) => string | null;
  /** Passive local Orca active-worker roster reader (read-only). */
  readOrcaActiveWorkers?: (root: string) => Promise<OrcaActiveWorkerPage | OrcaActiveWorkerFailure>;
  /** Worktree checkout inventory reader. */
  readCheckouts?: (root: string) => Promise<{ checkouts: CrashWorkerCheckoutEntry[] }>;
  /** Git ref inventory reader (`git for-each-ref`). */
  readRefs?: (root: string) => Promise<string | null>;
  /** Count commits on `targetRef` not reachable from `baseRef`. */
  countCommitsAhead?: (root: string, baseRef: string, targetRef: string) => Promise<number | null>;
}

/** Options controlling {@link inspectCrashWorkers}. */
export interface InspectCrashWorkersOptions extends CrashWorkersDeps {
  /** Include all dispatched workers instead of only those in flight at the last unclean stop. */
  all?: boolean;
  /** Skip passive Orca roster probing (local/offline mode). */
  skipOrca?: boolean;
  /** Skip git worktree/ref probing (store-only mode). */
  skipGit?: boolean;
}

type OrcaActiveRow = NonNullable<OrcaActiveWorkerPage['result']['workers'][number]>;

interface SessionSnapshot {
  id: string;
  status: string;
  startedAt: string;
  endedAt: string | null;
  lastActivity: string | null;
  handoffJson: string | null;
}

interface CheckpointSnapshot {
  phase: string;
  at: string;
  sessionId: string;
  transferReason: string | null;
  transferAt: string | null;
}

interface PrLinkSnapshot {
  taskId: string;
  headSha: string | null;
  recordedAt: string;
}

interface StoreSnapshot {
  sessions: Map<string, SessionSnapshot>;
  doneTasks: Set<string>;
  checkpoint: CheckpointSnapshot | null;
  previousCheckpoint: CheckpointSnapshot | null;
  latestPrShaByTask: Map<string, PrLinkSnapshot>;
  crashResumes: Array<{ timestamp: string; sessionId: string | null }>;
  errorsByAgent: Map<string, Array<{ message: string; occurredAt: string }>>;
}

interface ParsedGitRefs {
  localHeads: Map<string, string>;
  remoteHeads: Map<string, string>;
  baseRef: string | null;
  baseSha: string | null;
  available: boolean;
}

const LOST_TERMINAL_REASON_RE =
  /no.?terminal|terminal.?(?:missing|lost|closed|gone|dead|not.?found)|pty.?(?:closed|gone|dead)|process.?exited|pane.?(?:missing|closed|gone)/i;

const USAGE_LIMIT_RE =
  /usage.?limit|spend(?:ing)?.?(?:limit|cap)|billing.?(?:hard.?)?limit|quota.?exceeded|insufficient.?quota|credit.?balance|out.?of.?credits|insufficient.?credits|monthly.?limit|plan.?limit|extra.?usage|budget.?exceeded|payment.?required|\b402\b|hit.?your.?(?:usage|spend|account)?.?limit|reached.?your.?(?:usage|spend|account)?.?limit|spend_limit|usage_limit/i;

const RATE_LIMIT_RE =
  /rate.?limit|rate_limit_error|too.?many.?requests|\b429\b|requests.?per.?minute|tokens.?per.?minute/i;

const AUTH_ERROR_RE =
  /unauthorized|authentication.?failed|invalid.?api.?key|invalid_api_key|token.?expired|not.?logged.?in|login.?required|oauth.?failed|\b401\b|\b403\b.*forbidden/i;

const CONTEXT_LIMIT_RE =
  /context.?length|context_length_exceeded|context.?window|prompt.?is.?too.?long|maximum.?context|payload.?too.?large|\b413\b/i;

const OVERLOADED_RE =
  /overloaded|overloaded_error|service.?unavailable|temporarily.?unavailable|\b529\b|\b503\b/i;

const TIMEOUT_RE =
  /timed.?out|timeout|ETIMEDOUT|ECONNRESET|deadline.?exceeded|turn_start_unobserved/i;

const UNCONFIGURED_RE =
  /agent_unconfigured|provider.?not.?configured|no.?active.?account|account.?not.?configured/i;

/**
 * Classify a worker's provider/runtime error message into a structured
 * {@link ProviderFailureKind} (T15780 AC2).
 *
 * @param message - Raw error text, receipt diagnostic, or report body.
 * @param startRefusal - Optional Orca pre-dispatch refusal kind.
 * @returns Structured provider failure kind.
 * @example
 * ```ts
 * classifyProviderFailure("You've hit your spend limit for this billing period"); // 'usage_limit'
 * ```
 */
export function classifyProviderFailure(
  message: string | null | undefined,
  startRefusal?: OrcaAttempt['startRefusal'],
): ProviderFailureKind {
  if (startRefusal === 'agent_unconfigured') return 'agent_unconfigured';
  const text = (message ?? '').trim();
  if (!text) return 'unknown';
  if (USAGE_LIMIT_RE.test(text)) return 'usage_limit';
  if (RATE_LIMIT_RE.test(text)) return 'rate_limit';
  if (AUTH_ERROR_RE.test(text)) return 'auth_error';
  if (CONTEXT_LIMIT_RE.test(text)) return 'context_limit';
  if (OVERLOADED_RE.test(text)) return 'overloaded';
  if (TIMEOUT_RE.test(text)) return 'timeout';
  if (UNCONFIGURED_RE.test(text)) return 'agent_unconfigured';
  return 'runtime_error';
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function workspacePathFromId(id: string): string | null {
  if (isAbsolute(id)) return id;
  const delimiter = id.indexOf('::');
  if (delimiter < 1) return null;
  const path = id.slice(delimiter + 2);
  return isAbsolute(path) ? path : null;
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function latestIso(candidates: ReadonlyArray<string | null | undefined>): string | null {
  let best: string | null = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const value of candidates) {
    const ms = parseIsoMs(value);
    if (ms !== null && ms > bestMs) {
      bestMs = ms;
      best = value!;
    }
  }
  return best;
}

function normalizeSha(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return /^[0-9a-f]{7,40}$/i.test(trimmed) ? trimmed.toLowerCase() : null;
}

function shasMatch(a: string, b: string): boolean {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  return left === right || left.startsWith(right) || right.startsWith(left);
}

/**
 * Extract the newest reported commit SHA from structured worker report text or
 * an Orca `worker_done` body.
 */
function extractShaFromReportText(text: string | null | undefined): string | null {
  if (!text) return null;
  const explicit = /\b(?:commit|sha|head)\s*[:=]\s*([0-9a-f]{7,40})\b/i.exec(text);
  if (explicit?.[1]) return explicit[1].toLowerCase();
  const proofLines = text.match(/^\s*proof:\s*(.+)$/gim) ?? [];
  for (const line of proofLines) {
    const fullSha = /\b([0-9a-f]{40})\b/i.exec(line);
    if (fullSha?.[1]) return fullSha[1].toLowerCase();
    const shortSha = /\b([0-9a-f]{7,12})\b/i.exec(line);
    if (shortSha?.[1] && /[0-9]/.test(shortSha[1])) return shortSha[1].toLowerCase();
  }
  const fullAny = /\b([0-9a-f]{40})\b/i.exec(text);
  return fullAny?.[1] ? fullAny[1].toLowerCase() : null;
}

function sanitizeMessage(text: string | null | undefined): string | null {
  if (!text) return null;
  const compact = text.replace(/\s+/g, ' ').trim();
  if (!compact) return null;
  return compact.length > MAX_FAILURE_MESSAGE_LENGTH
    ? `${compact.slice(0, MAX_FAILURE_MESSAGE_LENGTH - 1)}…`
    : compact;
}

function extractReceiptError(receipt: string | null | undefined): string | null {
  if (!receipt) return null;
  try {
    const parsed = JSON.parse(receipt) as {
      error?: { code?: unknown; message?: unknown };
      result?: { lastError?: unknown; stage?: unknown; state?: unknown };
    };
    const parts: string[] = [];
    if (typeof parsed.error?.code === 'string' && parsed.error.code.trim()) {
      parts.push(parsed.error.code.trim());
    }
    if (typeof parsed.error?.message === 'string' && parsed.error.message.trim()) {
      parts.push(parsed.error.message.trim());
    }
    if (typeof parsed.result?.lastError === 'string' && parsed.result.lastError.trim()) {
      parts.push(parsed.result.lastError.trim());
    }
    return parts.length > 0 ? sanitizeMessage(parts.join(': ')) : null;
  } catch {
    return null;
  }
}

function parseCheckpointMeta(raw: string | null | undefined): CheckpointSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      phase?: unknown;
      at?: unknown;
      sessionId?: unknown;
      transfer?: { reason?: unknown; at?: unknown };
    };
    if (
      typeof parsed.phase !== 'string' ||
      typeof parsed.at !== 'string' ||
      typeof parsed.sessionId !== 'string'
    ) {
      return null;
    }
    return {
      phase: parsed.phase,
      at: parsed.at,
      sessionId: parsed.sessionId,
      transferReason: typeof parsed.transfer?.reason === 'string' ? parsed.transfer.reason : null,
      transferAt: typeof parsed.transfer?.at === 'string' ? parsed.transfer.at : null,
    };
  } catch {
    return null;
  }
}

/** When and why crash recovery, or a sweep that found a killed end (T16281), closed a session. */
function parseOrphanClosedAt(
  handoffJson: string | null,
): { reason: string; closedAt: string } | null {
  if (!handoffJson) return null;
  try {
    const parsed = JSON.parse(handoffJson) as {
      orphan?: { reason?: unknown; closedAt?: unknown; claims?: unknown };
      interruptedEnd?: { closedAt?: unknown };
    };
    if (typeof parsed.interruptedEnd?.closedAt === 'string') {
      return { reason: 'end interrupted', closedAt: parsed.interruptedEnd.closedAt };
    }
    if (
      parsed.orphan &&
      typeof parsed.orphan.reason === 'string' &&
      typeof parsed.orphan.closedAt === 'string' &&
      Array.isArray(parsed.orphan.claims)
    ) {
      return { reason: parsed.orphan.reason, closedAt: parsed.orphan.closedAt };
    }
    return null;
  } catch {
    return null;
  }
}

/** Read sessions, checkpoints, PR links, crash-resume receipts, and agent errors read-only. */
function readStoreSnapshot(projectRoot: string, gaps: Set<string>): StoreSnapshot {
  const empty: StoreSnapshot = {
    sessions: new Map(),
    doneTasks: new Set(),
    checkpoint: null,
    previousCheckpoint: null,
    latestPrShaByTask: new Map(),
    crashResumes: [],
    errorsByAgent: new Map(),
  };
  let snapshot: ReturnType<typeof openCleoDbSnapshot> | undefined;
  try {
    const path = getDbPath(projectRoot);
    assertStorePathIsNotWorktreeResident('tasks', path);
    snapshot = openCleoDbSnapshot(path, { readOnly: true, applyPragmas: false });
    const db = loadNodeSqliteDrizzle()({ client: snapshot.db });

    const sessionRows = db
      .select({
        id: tasksSessions.id,
        status: tasksSessions.status,
        startedAt: tasksSessions.startedAt,
        endedAt: tasksSessions.endedAt,
        lastActivity: tasksSessions.lastActivity,
        handoffJson: tasksSessions.handoffJson,
      })
      .from(tasksSessions)
      .all();
    for (const row of sessionRows) {
      empty.sessions.set(row.id, {
        id: row.id,
        status: row.status,
        startedAt: row.startedAt,
        endedAt: row.endedAt ?? null,
        lastActivity: row.lastActivity ?? null,
        handoffJson: row.handoffJson ?? null,
      });
    }

    // Older local exits have no recorded exit status or Orca report.
    for (const task of db
      .selectDistinct({ id: tasksTasks.id })
      .from(tasksAgentInstances)
      .innerJoin(tasksTasks, eq(tasksTasks.id, tasksAgentInstances.taskId))
      .where(and(isNotNull(tasksAgentInstances.stoppedAt), eq(tasksTasks.status, 'done')))
      .all()) {
      empty.doneTasks.add(task.id);
    }

    const metaRows = db
      .select({ key: tasksSchemaMeta.key, value: tasksSchemaMeta.value })
      .from(tasksSchemaMeta)
      .where(inArray(tasksSchemaMeta.key, [LEAD_CHECKPOINT_KEY, LEAD_CHECKPOINT_PREVIOUS_KEY]))
      .all();
    for (const row of metaRows) {
      if (row.key === LEAD_CHECKPOINT_KEY) empty.checkpoint = parseCheckpointMeta(row.value);
      if (row.key === LEAD_CHECKPOINT_PREVIOUS_KEY) {
        empty.previousCheckpoint = parseCheckpointMeta(row.value);
      }
    }

    const auditRows = db
      .select({
        action: tasksAuditLog.action,
        taskId: tasksAuditLog.taskId,
        timestamp: tasksAuditLog.timestamp,
        sessionId: tasksAuditLog.sessionId,
        detailsJson: tasksAuditLog.detailsJson,
      })
      .from(tasksAuditLog)
      .where(inArray(tasksAuditLog.action, ['pr.link', 'session_crash_resumed']))
      .all();
    for (const row of auditRows) {
      if (row.action === 'session_crash_resumed') {
        empty.crashResumes.push({ timestamp: row.timestamp, sessionId: row.sessionId ?? null });
        continue;
      }
      try {
        const details = JSON.parse(row.detailsJson ?? '{}') as {
          headSha?: unknown;
          recordedAt?: unknown;
        };
        const headSha = typeof details.headSha === 'string' ? normalizeSha(details.headSha) : null;
        const recordedAt =
          typeof details.recordedAt === 'string' ? details.recordedAt : row.timestamp;
        const prior = empty.latestPrShaByTask.get(row.taskId);
        if (!prior || recordedAt >= prior.recordedAt) {
          empty.latestPrShaByTask.set(row.taskId, { taskId: row.taskId, headSha, recordedAt });
        }
      } catch {
        // Ignore malformed audit details without breaking the census.
      }
    }

    const errorRows = db
      .select({
        agentId: tasksAgentErrorLog.agentId,
        message: tasksAgentErrorLog.message,
        occurredAt: tasksAgentErrorLog.occurredAt,
      })
      .from(tasksAgentErrorLog)
      .where(eq(tasksAgentErrorLog.resolved, false))
      .all();
    for (const row of errorRows) {
      const list = empty.errorsByAgent.get(row.agentId) ?? [];
      list.push({ message: row.message, occurredAt: row.occurredAt });
      empty.errorsByAgent.set(row.agentId, list);
    }
    for (const list of empty.errorsByAgent.values()) {
      list.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
    }
  } catch {
    gaps.add('store-snapshot-unavailable');
  } finally {
    snapshot?.close();
  }
  return empty;
}

// TODO(#3578): use parseResumeRefs from resume-git.ts once merged.
function parseGitRefs(raw: string | null): ParsedGitRefs {
  if (raw === null) {
    return {
      localHeads: new Map(),
      remoteHeads: new Map(),
      baseRef: null,
      baseSha: null,
      available: false,
    };
  }
  const heads = new Map<string, string>();
  const localHeads = new Map<string, string>();
  const remoteHeads = new Map<string, string>();
  let originHead: string | undefined;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const [ref, sha, alias] = line.split(' ');
    if (!ref || !sha) continue;
    if (ref === `${ORIGIN_PREFIX}HEAD`) {
      originHead = alias;
      continue;
    }
    if (alias) continue;
    heads.set(ref, sha);
    if (ref.startsWith(LOCAL_PREFIX)) {
      localHeads.set(ref.slice(LOCAL_PREFIX.length), sha);
    } else if (ref.startsWith(ORIGIN_PREFIX)) {
      remoteHeads.set(ref.slice(ORIGIN_PREFIX.length), sha);
    }
  }
  const baseRef =
    [
      originHead,
      `${ORIGIN_PREFIX}main`,
      `${ORIGIN_PREFIX}master`,
      `${LOCAL_PREFIX}main`,
      `${LOCAL_PREFIX}master`,
    ].find((ref): ref is string => Boolean(ref && heads.has(ref))) ?? null;
  return {
    localHeads,
    remoteHeads,
    baseRef,
    baseSha: baseRef ? (heads.get(baseRef) ?? null) : null,
    available: true,
  };
}

async function defaultCountCommitsAhead(
  root: string,
  baseRef: string,
  targetRef: string,
): Promise<number | null> {
  const result = await runBoundedGit(['rev-list', '--count', `${baseRef}..${targetRef}`], {
    cwd: root,
    deadline: Date.now() + 2000,
  });
  if (result.code !== 0 || result.overflowed || result.timedOut) return null;
  const count = Number.parseInt(result.stdout.trim(), 10);
  return Number.isFinite(count) && count >= 0 ? count : null;
}

interface UncleanStopCandidate {
  at: string;
  atMs: number;
  source: CrashWorkersUncleanStop['source'];
  sessionId: string | null;
  detail: string;
  priority: number;
}

/** Whether a time is surely before the last boot. An unknown boot proves nothing. */
function isBeforeBoot(at: number | null, bootAtMs: number | null): boolean {
  return at !== null && bootAtMs !== null && at < bootAtMs - SAME_BOOT_TOLERANCE_MS;
}

function detectLastUncleanStop(
  records: readonly WorkerRecord[],
  store: StoreSnapshot,
  bootAtMs: number | null,
  liveRuntimeId: string | null,
): CrashWorkersUncleanStop {
  const candidates: UncleanStopCandidate[] = [];
  const push = (
    at: string | null | undefined,
    source: CrashWorkersUncleanStop['source'],
    sessionId: string | null,
    detail: string,
    priority: number,
  ) => {
    const atMs = parseIsoMs(at);
    if (atMs === null || !at) return;
    candidates.push({ at, atMs, source, sessionId, detail, priority });
  };

  // 1. Lead crash checkpoint left unended (or transferred because previous holder died).
  for (const cp of [store.checkpoint, store.previousCheckpoint]) {
    if (!cp) continue;
    const holder = store.sessions.get(cp.sessionId);
    const holderOrphaned =
      holder?.status === 'orphaned' ||
      (holder ? parseOrphanClosedAt(holder.handoffJson) !== null : false);
    const cpMs = parseIsoMs(cp.at);
    const predatesBoot = isBeforeBoot(cpMs, bootAtMs);
    if (cp.phase !== 'ended' && (holderOrphaned || predatesBoot || !holder)) {
      push(
        cp.at,
        'lead-checkpoint',
        cp.sessionId,
        `lead checkpoint (${cp.phase}) for ${cp.sessionId} did not end cleanly`,
        5,
      );
    }
    if (cp.transferReason === 'process-dead' && cp.transferAt) {
      push(
        cp.transferAt,
        'lead-checkpoint',
        cp.sessionId,
        `lead seat transferred after prior process died`,
        5,
      );
    }
  }

  // 2. Orphaned sessions or sessions closed by orphan crash recovery.
  for (const session of store.sessions.values()) {
    if (session.status === 'orphaned') {
      const at = session.endedAt ?? session.lastActivity ?? session.startedAt;
      push(at, 'orphaned-session', session.id, `session ${session.id} was orphaned`, 4);
      continue;
    }
    const orphan = parseOrphanClosedAt(session.handoffJson);
    if (orphan) {
      push(
        orphan.closedAt,
        'orphaned-session',
        session.id,
        `session ${session.id} closed by crash recovery (${orphan.reason})`,
        4,
      );
    }
  }

  // 3. Audited crash-resume events.
  for (const entry of store.crashResumes) {
    push(
      entry.timestamp,
      'crash-resume',
      entry.sessionId,
      `session ${entry.sessionId ?? 'unknown'} resumed after crash`,
      4,
    );
  }

  // 4. Open workers predating current OS boot -> host rebooted while workers were in flight.
  const rebootedWorkers = records.filter((record) => {
    if (record.stoppedAt !== null) return false;
    const startedMs = parseIsoMs(record.startedAt);
    return isBeforeBoot(startedMs, bootAtMs);
  });
  if (bootAtMs !== null && rebootedWorkers.length > 0) {
    push(
      new Date(bootAtMs).toISOString(),
      'host-reboot',
      null,
      `host rebooted with ${rebootedWorkers.length} open worker record(s)`,
      5,
    );
  }

  // 5. Orca workers from an earlier runtime epoch.
  if (liveRuntimeId) {
    const priorRuntime = records.filter(
      (record) =>
        record.execution &&
        !record.retiredAt &&
        !record.report &&
        record.execution.context.runtimeId !== liveRuntimeId,
    );
    if (priorRuntime.length > 0) {
      const latest = latestIso(
        priorRuntime.flatMap((record) => [
          record.execution?.observedAt,
          record.lastHeartbeat,
          record.startedAt,
        ]),
      );
      push(
        latest,
        'orca-runtime-restart',
        null,
        `${priorRuntime.length} worker(s) belonged to a prior Orca runtime before ${liveRuntimeId}`,
        4,
      );
    }
  }

  // 6. Fallback: unclosed or failed/unreported workers even without a host reboot.
  if (candidates.length === 0) {
    const unsettled = records.filter(
      (record) =>
        record.stoppedAt === null ||
        (!record.retiredAt &&
          (record.execution?.state === 'failed' ||
            record.execution?.state === 'circuit_broken' ||
            record.execution?.state === 'outcome_unknown' ||
            record.execution?.state === 'turn_unobserved' ||
            record.exitStatus === 'failed' ||
            (record.resourceRelease !== undefined && !record.report))),
    );
    if (unsettled.length > 0) {
      const latest = latestIso(
        unsettled.flatMap((record) => [
          record.execution?.observedAt,
          record.lastHeartbeat,
          record.stoppedAt,
          record.startedAt,
        ]),
      );
      push(
        latest,
        'unclosed-worker',
        null,
        `${unsettled.length} unsettled worker(s) without clean completion`,
        1,
      );
    }
  }

  if (candidates.length === 0) {
    return { detected: false, at: null, source: 'none', sessionId: null, detail: null };
  }
  candidates.sort((a, b) => b.atMs - a.atMs || b.priority - a.priority);
  const chosen = candidates[0]!;
  return {
    detected: true,
    at: chosen.at,
    source: chosen.source,
    sessionId: chosen.sessionId,
    detail: chosen.detail,
  };
}

function resolveWorkerBranch(
  record: WorkerRecord,
  checkoutsByCanonicalPath: Map<string, CrashWorkerCheckoutEntry>,
  checkoutsByTask: Map<string, CrashWorkerCheckoutEntry>,
  refs: ParsedGitRefs,
): { branch: string | null; checkout: CrashWorkerCheckoutEntry | null } {
  const checkout =
    (record.worktree
      ? checkoutsByCanonicalPath.get(canonicalPath(record.worktree))
      : checkoutsByTask.get(record.taskId)) ?? null;
  if (record.execution?.launch.worktreeBranch) {
    return { branch: record.execution.launch.worktreeBranch, checkout };
  }
  if (checkout?.branch) {
    return { branch: checkout.branch, checkout };
  }
  if (record.taskId) {
    for (const branch of refs.remoteHeads.keys()) {
      if (taskIdFromBranch(branch) === record.taskId) return { branch, checkout };
    }
    for (const branch of refs.localHeads.keys()) {
      if (taskIdFromBranch(branch) === record.taskId) return { branch, checkout };
    }
  }
  return { branch: null, checkout };
}

function buildFailureReason(kind: ProviderFailureKind, message: string | null): string {
  return message ? `${kind}: ${message}` : kind;
}

function summarizeRows(workers: readonly CrashWorkerRow[]): CrashWorkersSummary {
  const failureKinds: Partial<Record<ProviderFailureKind, number>> = {};
  let done = 0;
  let failed = 0;
  let lost = 0;
  let unknown = 0;
  let pushedWithoutReport = 0;
  for (const row of workers) {
    if (row.outcome === 'done') done += 1;
    else if (row.outcome === 'failed') failed += 1;
    else if (row.outcome === 'lost') lost += 1;
    else unknown += 1;
    if (row.git.pushedWithoutReport) pushedWithoutReport += 1;
    if (row.failureKind) {
      failureKinds[row.failureKind] = (failureKinds[row.failureKind] ?? 0) + 1;
    }
  }
  return {
    total: workers.length,
    done,
    failed,
    lost,
    unknown,
    pushedWithoutReport,
    failureKinds,
  };
}

/**
 * Inspect dispatched workers in flight at the last unclean stop (read-only, T15780).
 *
 * Joins local `tasks_agent_instances` worker records, session heartbeats, lead
 * crash checkpoints, linked PR SHAs, agent error logs, passive Orca active
 * worker observations, local PID liveness, and git worktree/remote refs into
 * one row per worker with `taskId`, `lastReportedSha`, `lastHeartbeat`,
 * `failureKind`, `git`, and canonical `outcome` (`done`, `failed`, `lost`,
 * `unknown`).
 *
 * @param projectRoot - Absolute path to the owning CLEO project root.
 * @param options - Scope filter, optional skips, and injectable test probes.
 * @returns Read-only {@link CrashWorkersReport}.
 * @example
 * ```ts
 * const report = await inspectCrashWorkers(projectRoot);
 * ```
 * @task T15780
 */
export async function inspectCrashWorkers(
  projectRoot: string,
  options: InspectCrashWorkersOptions = {},
): Promise<CrashWorkersReport> {
  const root = resolve(projectRoot);
  const gaps = new Set<string>();
  const bootAtMs = (options.bootAtMs ?? hostBackgroundJobProbe.bootAtMs)();
  if (bootAtMs === null) gaps.add('host-boot-time-unavailable');
  const isPidAlive = options.isPidAlive ?? hostBackgroundJobProbe.isAlive;
  const pidStartedAt = options.pidStartedAt ?? hostBackgroundJobProbe.startedAt;
  const projectId = readDeclaredProjectIdentity(root)?.projectId ?? null;

  // 1. Read worker records (read-only snapshot) and supplementary store tables.
  const allRecords = await listWorkerRecords(root, (recordId) => {
    gaps.add(`unreadable-worker:${recordId}`);
  }).catch(() => {
    gaps.add('worker-records-unavailable');
    return [] as WorkerRecord[];
  });
  const records = allRecords.filter((record) => {
    const launch = record.execution?.launch;
    if (!launch) return true;
    if (projectId && launch.projectId !== projectId) return false;
    return canonicalPath(launch.projectRoot) === canonicalPath(root);
  });
  const store = readStoreSnapshot(root, gaps);

  // 2. Passive Orca roster probe (read-only; optional).
  let orcaPage: OrcaActiveWorkerPage | null = null;
  if (!options.skipOrca && options.readOrcaActiveWorkers) {
    try {
      const response = await options.readOrcaActiveWorkers(root);
      if (typeof response === 'string') {
        gaps.add(response);
      } else {
        orcaPage = response;
        if (response.result.workers.includes(null)) gaps.add('orca-unreadable-worker');
        if (response.result.scope.source !== 'all') gaps.add('orca-limited-scope');
        if (
          response.result.page.hasMore ||
          response.result.page.nextCursor ||
          response.result.page.total !== response.result.workers.length
        ) {
          gaps.add('orca-incomplete-page');
        }
      }
    } catch {
      gaps.add('orca-unavailable');
    }
  }
  const liveRuntimeId = orcaPage?._meta.runtimeId ?? null;
  const orcaCompleteScan =
    orcaPage !== null &&
    !gaps.has('orca-limited-scope') &&
    !gaps.has('orca-incomplete-page') &&
    !gaps.has('orca-unreadable-worker');
  const orcaByDispatch = new Map<string, OrcaActiveRow>();
  if (orcaPage) {
    for (const row of orcaPage.result.workers) {
      if (row) orcaByDispatch.set(row.dispatchId, row);
    }
  }

  // 3. Git checkouts and ref inventory (read-only; optional).
  const checkoutsByCanonicalPath = new Map<string, CrashWorkerCheckoutEntry>();
  const checkoutsByTask = new Map<string, CrashWorkerCheckoutEntry>();
  let refs: ParsedGitRefs = {
    localHeads: new Map(),
    remoteHeads: new Map(),
    baseRef: null,
    baseSha: null,
    available: false,
  };
  let checkoutsAvailable = false;
  if (!options.skipGit) {
    const [checkoutResult, rawRefs] = await Promise.all([
      (options.readCheckouts ?? readResumeCheckouts)(root).catch(() => {
        gaps.add('git-worktrees-unavailable');
        return null;
      }),
      (options.readRefs ?? readResumeRefs)(root).catch(() => {
        gaps.add('git-refs-unavailable');
        return null;
      }),
    ]);
    if (checkoutResult) {
      checkoutsAvailable = true;
      for (const entry of checkoutResult.checkouts) {
        // Git can keep a prunable entry for a directory that has disappeared.
        if (!options.readCheckouts && !existsSync(entry.path)) continue;
        checkoutsByCanonicalPath.set(canonicalPath(entry.path), entry);
        if (entry.taskId && !checkoutsByTask.has(entry.taskId)) {
          checkoutsByTask.set(entry.taskId, entry);
        }
      }
    }
    refs = parseGitRefs(rawRefs);
    if (!refs.available) gaps.add('git-refs-unavailable');
  }
  const aheadCache = new Map<string, number | null>();
  const countAhead = async (baseRef: string, targetRef: string): Promise<number | null> => {
    const cacheKey = `${baseRef}..${targetRef}`;
    if (aheadCache.has(cacheKey)) return aheadCache.get(cacheKey) ?? null;
    const fn = options.countCommitsAhead ?? defaultCountCommitsAhead;
    const value = await fn(root, baseRef, targetRef).catch(() => null);
    aheadCache.set(cacheKey, value);
    return value;
  };

  // 4. Detect the last unclean stop.
  const lastUncleanStop = detectLastUncleanStop(records, store, bootAtMs, liveRuntimeId);
  const stopMs = parseIsoMs(lastUncleanStop.at);

  // 5. Build one row per recorded dispatched worker.
  const matchedDispatches = new Set<string>();
  const workers: CrashWorkerRow[] = [];

  for (const record of records) {
    const execution = record.execution;
    const dispatchId = execution?.dispatchId ?? null;
    const orcaRow = dispatchId ? (orcaByDispatch.get(dispatchId) ?? null) : null;
    if (dispatchId && orcaRow) matchedDispatches.add(dispatchId);

    const session = record.sessionId ? (store.sessions.get(record.sessionId) ?? null) : null;
    const agentErrors = [
      ...(store.errorsByAgent.get(record.agentId) ?? []),
      ...(store.errorsByAgent.get(record.recordId) ?? []),
    ];

    // A reused session can remain active long after its worker stopped.
    const stoppedMs = parseIsoMs(record.stoppedAt);
    const activityMs = parseIsoMs(session?.lastActivity);
    const lastHeartbeat = latestIso([
      record.lastHeartbeat,
      stoppedMs === null || (activityMs !== null && activityMs <= stoppedMs)
        ? session?.lastActivity
        : null,
      execution?.observedAt,
      record.report?.ingestedAt,
      record.startedAt,
    ]);

    const isFailed =
      record.report?.event.outcome === 'failed' ||
      record.exitStatus === 'failed' ||
      execution?.state === 'failed' ||
      execution?.state === 'circuit_broken' ||
      orcaRow?.projection.outcome === 'failed' ||
      orcaRow?.projection.stage.worker === 'failed' ||
      orcaRow?.projection.stage.dispatch === 'failed';

    const stoppedOnDoneTask = record.stoppedAt !== null && store.doneTasks.has(record.taskId);
    const isDone =
      !isFailed &&
      (record.report?.event.outcome === 'succeeded' ||
        orcaRow?.projection.outcome === 'succeeded' ||
        orcaRow?.projection.outcome === 'completed' ||
        (record.stoppedAt !== null && record.exitStatus === 'complete') ||
        stoppedOnDoneTask);

    const startedMs = parseIsoMs(record.startedAt);
    // Neither a stale checkpoint nor an unreported push establishes when a worker ran.
    const heartbeatMs = parseIsoMs(lastHeartbeat);
    const inFlightAtStop =
      stopMs !== null &&
      startedMs !== null &&
      startedMs <= stopMs &&
      (record.stoppedAt === null ||
        (stoppedMs !== null && stoppedMs >= stopMs) ||
        (!isDone &&
          heartbeatMs !== null &&
          heartbeatMs <= stopMs &&
          heartbeatMs >= stopMs - STOP_HEARTBEAT_WINDOW_MS));
    if (!options.all && !inFlightAtStop) continue;

    // Last reported SHA from a worker report or a linked PR.
    const prLink = record.taskId ? store.latestPrShaByTask.get(record.taskId) : undefined;
    const prRecordedMs = parseIsoMs(prLink?.recordedAt);
    const prMatchesRun =
      prLink?.headSha != null &&
      (startedMs === null || prRecordedMs === null || prRecordedMs >= startedMs);
    const lastReportedSha =
      extractShaFromReportText(record.report?.reportText) ??
      extractShaFromReportText(record.report?.event.body) ??
      (prMatchesRun ? prLink.headSha : null);

    // Git branch and remote state.
    const { branch, checkout } = resolveWorkerBranch(
      record,
      checkoutsByCanonicalPath,
      checkoutsByTask,
      refs,
    );
    const remoteSha = branch ? (refs.remoteHeads.get(branch) ?? null) : null;
    const remoteRef = branch && remoteSha ? `${ORIGIN_PREFIX}${branch}` : null;
    let commitsAheadOfBase: number | null = null;
    if (remoteRef && remoteSha && refs.baseRef) {
      if (refs.baseSha && shasMatch(remoteSha, refs.baseSha)) {
        commitsAheadOfBase = 0;
      } else {
        commitsAheadOfBase = await countAhead(refs.baseRef, remoteRef);
      }
    }
    const hasReported = Boolean(
      record.report ||
        record.result?.source === 'report' ||
        (record.stoppedAt !== null && record.exitStatus === 'complete'),
    );
    const pushedWithoutReport = Boolean(
      remoteSha !== null &&
        (commitsAheadOfBase ?? 0) > 0 &&
        (!hasReported || (lastReportedSha !== null && !shasMatch(lastReportedSha, remoteSha))),
    );
    const git: CrashWorkerGitState = {
      branch,
      worktreeState: checkout
        ? 'present'
        : checkoutsAvailable && record.worktree
          ? 'gone'
          : 'unknown',
      worktreeHeadSha: checkout?.head ?? null,
      remoteRef,
      remoteSha,
      commitsAheadOfBase,
      pushedWithoutReport,
    };

    // Determine terminal / process liveness.
    const predatesBoot = isBeforeBoot(startedMs, bootAtMs);
    let liveTerminal: boolean | null = null;
    let pidReused = false;
    if (execution) {
      if (record.resourceRelease || execution.resourceState === 'stopped') {
        liveTerminal = false;
      } else if (liveRuntimeId && execution.context.runtimeId !== liveRuntimeId) {
        liveTerminal = false;
      } else if (orcaRow) {
        const verdict = orcaRow.projection.liveness.verdict;
        const reason = orcaRow.projection.liveness.reason ?? '';
        if (verdict === 'live') {
          liveTerminal = true;
        } else if (
          verdict === 'dead' ||
          verdict === 'lost' ||
          LOST_TERMINAL_REASON_RE.test(reason)
        ) {
          liveTerminal = false;
        } else {
          liveTerminal = null;
        }
      } else if (dispatchId && orcaCompleteScan) {
        liveTerminal = false;
      } else if (predatesBoot) {
        liveTerminal = false;
      }
    } else if (record.stoppedAt !== null) {
      liveTerminal = false;
    } else if (predatesBoot) {
      liveTerminal = false;
    } else if (record.pid !== null) {
      liveTerminal = isPidAlive(record.pid);
      if (liveTerminal) {
        // The row is reserved just before spawn. ps reports whole seconds in UTC.
        const start = pidStartedAt?.(record.pid);
        const processMs = parseIsoMs(start?.includes(' ') ? `${start} UTC` : start);
        if (processMs === null || startedMs === null) {
          liveTerminal = null;
        } else {
          pidReused = Math.abs(processMs - startedMs) > START_TOLERANCE_MS;
          liveTerminal = !pidReused;
        }
      }
    }

    // Resolve canonical outcome: done | failed | lost | unknown.
    const rawFailureText = sanitizeMessage(
      (record.report?.event.outcome === 'failed' ? record.report.event.body : null) ??
        execution?.lastError ??
        extractReceiptError(execution?.lastReceipt) ??
        agentErrors[0]?.message ??
        (orcaRow?.projection.outcome === 'failed' ? orcaRow.projection.liveness.reason : null),
    );
    let outcome: WorkerFlightOutcome;
    let outcomeReason: string | null = null;
    let failureKind: ProviderFailureKind | null = null;
    let failureMessage: string | null = null;

    if (isFailed) {
      outcome = 'failed';
      failureKind = classifyProviderFailure(rawFailureText, execution?.startRefusal);
      failureMessage = rawFailureText;
      outcomeReason = buildFailureReason(failureKind, failureMessage);
    } else if (isDone) {
      outcome = 'done';
      outcomeReason = record.report
        ? 'worker_done succeeded'
        : stoppedOnDoneTask
          ? 'stopped with task done'
          : 'exited complete';
    } else {
      const sessionOrphaned =
        session?.status === 'orphaned' ||
        (session ? parseOrphanClosedAt(session.handoffJson) !== null : false);
      const lostReason = (() => {
        if (execution && liveRuntimeId && execution.context.runtimeId !== liveRuntimeId) {
          return 'terminal lost (prior Orca runtime)';
        }
        if (orcaRow) {
          const verdict = orcaRow.projection.liveness.verdict;
          const reason = orcaRow.projection.liveness.reason ?? null;
          if (
            verdict === 'dead' ||
            verdict === 'lost' ||
            (verdict === 'unverifiable' && reason !== null && LOST_TERMINAL_REASON_RE.test(reason))
          ) {
            return `lost terminal (${orcaRow.projection.stage.worker}/${verdict}${reason ? `: ${reason}` : ''})`;
          }
        }
        if (execution && dispatchId && orcaCompleteScan && !orcaRow) {
          return 'lost terminal (absent from active Orca roster without report)';
        }
        if (record.resourceRelease && !hasReported) {
          return 'released without report';
        }
        if (predatesBoot && record.stoppedAt === null && liveTerminal !== true) {
          return 'lost terminal (host rebooted without report)';
        }
        if (
          !execution &&
          record.pid !== null &&
          liveTerminal === false &&
          record.stoppedAt === null
        ) {
          if (pidReused) return `pid ${record.pid} reused by a different process`;
          return `process exited (pid ${record.pid}) without report`;
        }
        if (record.stoppedAt !== null && !hasReported) {
          return `stopped without report (${record.exitStatus ?? 'unreported'})`;
        }
        if (sessionOrphaned && liveTerminal !== true) {
          return 'session orphaned without report';
        }
        return null;
      })();

      if (lostReason !== null) {
        outcome = 'lost';
        outcomeReason = lostReason;
      } else {
        outcome = 'unknown';
        if (orcaRow) {
          const stage = `${orcaRow.projection.stage.worker}/${orcaRow.projection.liveness.verdict}`;
          const activity = orcaRow.projection.stage.activity;
          const detail = orcaRow.projection.liveness.reason;
          outcomeReason =
            activity === 'idle'
              ? `worker idle without report (${stage})`
              : detail
                ? `${stage} (${detail})`
                : `${stage}; outcome not reported`;
        } else if (
          execution?.state === 'outcome_unknown' ||
          execution?.state === 'turn_unobserved'
        ) {
          outcomeReason = `orca state ${execution.state}`;
        } else if (execution && !orcaPage) {
          outcomeReason = 'orca roster unavailable; terminal state unverifiable';
        } else {
          outcomeReason =
            liveTerminal === true ? 'in-flight; outcome not reported' : 'liveness unverifiable';
        }
      }
    }

    if (pushedWithoutReport && remoteSha) {
      const shortSha = remoteSha.slice(0, 8);
      const branchLabel = branch ? `origin/${branch}` : (remoteRef ?? 'remote');
      const pushNote = `pushed ${commitsAheadOfBase} commit(s) to ${branchLabel} (${shortSha}) without reporting`;
      outcomeReason = outcomeReason ? `${outcomeReason}; ${pushNote}` : pushNote;
    }

    workers.push({
      recordId: record.recordId,
      taskId: record.taskId || null,
      sessionId: record.sessionId,
      instanceId: record.instanceId,
      agentId: record.agentId,
      provider: record.provider,
      dispatchId,
      worktree: record.worktree || null,
      startedAt: record.startedAt,
      stoppedAt: record.stoppedAt,
      lastReportedSha,
      lastHeartbeat,
      outcome,
      outcomeReason,
      failureKind,
      failureMessage,
      liveTerminal,
      inFlightAtStop,
      git,
    });
  }

  // 6. Surface any unbound active local Orca worker attached to this project's worktrees.
  if (orcaPage) {
    const canonicalRoot = canonicalPath(root);
    for (const row of orcaPage.result.workers) {
      if (!row || matchedDispatches.has(row.dispatchId)) continue;
      const wsPath = workspacePathFromId(row.projection.workspace.id);
      if (row.projection.host.kind !== 'local' || !wsPath) {
        gaps.add('orca-unbound-worker');
        continue;
      }
      const canon = canonicalPath(wsPath);
      const checkout = checkoutsByCanonicalPath.get(canon) ?? null;
      if (canon !== canonicalRoot && !checkout) {
        gaps.add('orca-unbound-worker');
        continue;
      }
      // A live roster provides no dispatch time. Only --all can include it with certainty.
      gaps.add('orca-unbound-time-unknown');
      if (!options.all) continue;
      const branch = checkout?.branch ?? null;
      const taskId =
        checkout?.taskId ??
        (branch ? taskIdFromBranch(branch) : null) ??
        taskIdFromWorktreeDir(wsPath);
      const remoteSha = branch ? (refs.remoteHeads.get(branch) ?? null) : null;
      const remoteRef = branch && remoteSha ? `${ORIGIN_PREFIX}${branch}` : null;
      let commitsAheadOfBase: number | null = null;
      if (remoteRef && remoteSha && refs.baseRef) {
        commitsAheadOfBase =
          refs.baseSha && shasMatch(remoteSha, refs.baseSha)
            ? 0
            : await countAhead(refs.baseRef, remoteRef);
      }
      const pushedWithoutReport = Boolean(remoteSha !== null && (commitsAheadOfBase ?? 0) > 0);
      const verdict = row.projection.liveness.verdict;
      const reason = row.projection.liveness.reason ?? null;
      const isFailed =
        row.projection.outcome === 'failed' ||
        row.projection.stage.worker === 'failed' ||
        row.projection.stage.dispatch === 'failed';
      const isLost =
        !isFailed &&
        (verdict === 'dead' ||
          verdict === 'lost' ||
          (verdict === 'unverifiable' && reason !== null && LOST_TERMINAL_REASON_RE.test(reason)));
      const failureKind = isFailed ? classifyProviderFailure(reason) : null;
      const outcome: WorkerFlightOutcome = isFailed ? 'failed' : isLost ? 'lost' : 'unknown';
      const baseReason = isFailed
        ? buildFailureReason(failureKind!, sanitizeMessage(reason))
        : isLost
          ? `lost terminal (${row.projection.stage.worker}/${verdict}${reason ? `: ${reason}` : ''})`
          : `unbound Orca worker (${row.projection.stage.worker}/${verdict}${reason ? `: ${reason}` : ''})`;
      const outcomeReason =
        pushedWithoutReport && remoteSha
          ? `${baseReason}; pushed ${commitsAheadOfBase} commit(s) to origin/${branch} (${remoteSha.slice(0, 8)}) without reporting`
          : baseReason;

      workers.push({
        recordId: null,
        taskId,
        sessionId: null,
        instanceId: null,
        agentId: null,
        provider: row.projection.provider.id,
        dispatchId: row.dispatchId,
        worktree: wsPath,
        startedAt: null,
        stoppedAt: null,
        lastReportedSha: null,
        lastHeartbeat: null,
        outcome,
        outcomeReason,
        failureKind,
        failureMessage: isFailed ? sanitizeMessage(reason) : null,
        liveTerminal: verdict === 'live' ? true : isLost ? false : null,
        inFlightAtStop: false,
        git: {
          branch,
          worktreeState: checkout ? 'present' : 'unknown',
          worktreeHeadSha: checkout?.head ?? null,
          remoteRef,
          remoteSha,
          commitsAheadOfBase,
          pushedWithoutReport,
        },
      });
    }
  }

  const scope: CrashWorkersReport['scope'] = options.all ? 'all' : 'in-flight-at-unclean-stop';
  // Order: failed and lost first, then unknown, then done; newest heartbeat/start within each bucket.
  const rank: Record<WorkerFlightOutcome, number> = { failed: 0, lost: 1, unknown: 2, done: 3 };
  workers.sort((a, b) => {
    const diff = rank[a.outcome] - rank[b.outcome];
    if (diff !== 0) return diff;
    const hb = (b.lastHeartbeat ?? '').localeCompare(a.lastHeartbeat ?? '');
    if (hb !== 0) return hb;
    return (a.taskId ?? '').localeCompare(b.taskId ?? '');
  });

  return {
    authority: 'read-only',
    scope,
    coverage: gaps.size > 0 ? 'partial' : 'complete',
    gaps: [...gaps],
    lastUncleanStop,
    summary: summarizeRows(workers),
    workers,
  };
}
