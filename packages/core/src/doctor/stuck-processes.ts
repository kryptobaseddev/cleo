/**
 * `cleo doctor` row `stuck_processes`: CLEO-owned long-running processes that
 * look stuck (T14876).
 *
 * A heavy run, a worker or a NEXUS refresh that stops making progress keeps its
 * admission share, its locks and its CPU, and nothing reported it: on the Mac
 * mini the load sat near 15. CLEO already records every such process; this
 * module reads those records and joins them with one `ps` sample:
 *
 * - the admission ledger (`resources/admission-ledger.ts`): every `cleo run`
 *   job, `cleo verify` evidence run, typed gate and inline NEXUS refresh, with
 *   its pid, admission time, heartbeat, task and the tool groups it started;
 * - orchestrate worker records (`orchestrate/worker-records.ts`): pid, pgid,
 *   task, session and spawn time of each open worker;
 * - the NEXUS pid locks (`nexus/pid-lock.ts`): the inline refresh and the
 *   reindex after a merge.
 *
 * A process is reported when it exceeded the expected runtime of its class,
 * when its heartbeat stopped (no progress), or when its CLEO holder is gone and
 * the tool it started still runs (orphaned). Each report carries the pid, age,
 * a redacted and truncated command (no environment, no secrets), the owning
 * task and session when CLEO recorded them, and a stop command.
 *
 * Read-only: it never signals a process. A recycled pid is never reported:
 * the process must have started when CLEO recorded it, or it is skipped.
 * A source it cannot read makes the row `unknown`, never `ok`.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @module doctor/stuck-processes
 * @task T14876
 */

import { readFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { WorkerRecord } from '../orchestrate/worker-records.js';
import { getCleoDirAbsolute } from '../paths.js';
import { type LedgerEntry, readLedger } from '../resources/admission-ledger.js';
import { redactCommandLine } from '../resources/run-admission.js';
import { type ProcessRow, parsePs, runReadOnly } from './system-health.js';

/**
 * The NEXUS pid lock files under `.cleo/` (T14014), named here rather than
 * imported: importing nexus/freshness or nexus/reindex-on-merge would load the
 * NEXUS pipeline into `cleo doctor` (gate 38) and a shared constants module
 * costs `nexus status` a module (gate 39). A test pins both to their owners.
 */
export const INLINE_REFRESH_LOCK_FILE = 'nexus-inline-refresh.lock';
/** See {@link INLINE_REFRESH_LOCK_FILE}. */
export const REINDEX_ON_MERGE_LOCK_FILE = 'nexus-reindex.lock';

const MINUTE_MS = 60_000;

/**
 * Expected runtime of an admitted run, by the class in its ledger label
 * (`run:<class>`, `class:<class>`). Past it the run is reported.
 */
export const RUN_CLASS_EXPECTED_MS: Readonly<Record<string, number>> = {
  'interactive-cli': 30 * MINUTE_MS,
  'agent-session': 240 * MINUTE_MS,
  'llm-call': 30 * MINUTE_MS,
  'test-run': 60 * MINUTE_MS,
  'scoped-build': 30 * MINUTE_MS,
  'full-build': 60 * MINUTE_MS,
  'db-heavy': 60 * MINUTE_MS,
  'background-autonomous': 120 * MINUTE_MS,
};

/** Expected runtime of an admitted run whose label names no class (`tool:test`, `gate:test`). */
export const DEFAULT_RUN_EXPECTED_MS = 60 * MINUTE_MS;

/** Expected runtime of a run labelled `probe:*` or `nexus:*`. */
export const SHORT_RUN_EXPECTED_MS = 15 * MINUTE_MS;

/** Expected runtime of an orchestrate worker. */
export const WORKER_EXPECTED_MS = 240 * MINUTE_MS;

/** Expected runtime of a NEXUS lock holder (inline refresh or reindex after a merge). */
export const NEXUS_LOCK_EXPECTED_MS = 15 * MINUTE_MS;

/**
 * An admitted run whose heartbeat is this old has stopped making progress:
 * a live holder renews it every 15 s (`LEDGER_HEARTBEAT_MS`).
 */
export const NO_PROGRESS_MS = 5 * MINUTE_MS;

/**
 * Slack between a recorded start and the `ps` start of the process: outside
 * it the pid belongs to another process (recycled) and is never reported.
 */
export const START_SLACK_MS = 2 * MINUTE_MS;

/** What recorded the process. */
export type StuckProcessSource = 'admission-run' | 'orphaned-tool' | 'worker' | 'nexus-lock';

/** One process that looks stuck. */
export interface StuckProcess {
  readonly pid: number;
  readonly pgid: number;
  readonly source: StuckProcessSource;
  /** What CLEO recorded it as: a ledger label, `worker`, or the lock file name. */
  readonly label: string;
  readonly ageSec: number;
  /** Redacted, truncated command line (no environment, no secrets). */
  readonly command: string;
  readonly task: string | null;
  readonly session: string | null;
  /** Why it looks stuck. */
  readonly reasons: readonly string[];
  /** A command the owner may run to stop it. CLEO never runs it. */
  readonly stopCommand: string;
}

/** A NEXUS lock file's holder. */
export interface NexusLockHolder {
  readonly lock: string;
  readonly pid: number;
  /** When the lock file was written (ms). */
  readonly writtenAtMs: number;
}

/** Everything {@link assessStuckProcesses} reads. `null` means the source could not be read. */
export interface StuckProcessInput {
  readonly nowMs: number;
  readonly host: string;
  /** `ps -A -o pid=,ppid=,pgid=,rss=,pcpu=,etime=,tty=,args=` output. */
  readonly ps: string | null;
  readonly ledger: readonly LedgerEntry[] | null;
  readonly workers: readonly WorkerRecord[] | null;
  readonly nexusLocks: readonly NexusLockHolder[] | null;
}

/** The verdict. */
export interface StuckProcessReport {
  /** `unknown` when a source could not be read and nothing stuck was found. */
  readonly state: 'ok' | 'stuck' | 'unknown';
  readonly stuck: readonly StuckProcess[];
  /** Why the check is incomplete; empty when every source was read. */
  readonly unknown: readonly string[];
}

/** The expected runtime of an admitted ledger run. */
export function expectedRunMs(label: string): number {
  const [kind, rest] = label.split(':', 2);
  if (kind === 'probe' || kind === 'nexus') return SHORT_RUN_EXPECTED_MS;
  if (rest !== undefined && RUN_CLASS_EXPECTED_MS[rest] !== undefined) {
    return RUN_CLASS_EXPECTED_MS[rest] as number;
  }
  return DEFAULT_RUN_EXPECTED_MS;
}

function minutes(ms: number): string {
  return `${Math.round(ms / MINUTE_MS)} min`;
}

/** Whether the process in `row` started within {@link START_SLACK_MS} of the window CLEO recorded. */
function startedWithin(row: ProcessRow, nowMs: number, earliestMs: number, latestMs: number) {
  const startMs = nowMs - row.elapsedSec * 1000;
  return startMs >= earliestMs - START_SLACK_MS && startMs <= latestMs + START_SLACK_MS;
}

function stopPid(pid: number): string {
  return `kill -TERM ${pid}`;
}

function stopGroup(pgid: number): string {
  return `kill -TERM -- -${pgid}`;
}

function ledgerFindings(
  input: StuckProcessInput,
  byPid: Map<number, ProcessRow>,
  rows: readonly ProcessRow[],
): StuckProcess[] {
  const out: StuckProcess[] = [];
  for (const e of input.ledger ?? []) {
    if (e.host !== input.host || e.state !== 'admitted') continue;
    const admittedAt = e.admittedAtMs ?? e.enqueuedAtMs;
    const holder = byPid.get(e.pid);
    if (holder && startedWithin(holder, input.nowMs, 0, e.enqueuedAtMs)) {
      const reasons: string[] = [];
      const expected = expectedRunMs(e.label);
      const runningMs = input.nowMs - admittedAt;
      if (runningMs > expected) {
        reasons.push(
          `running ${minutes(runningMs)}, past the ${minutes(expected)} expected for ${e.label}`,
        );
      }
      const quietMs = input.nowMs - e.heartbeatAtMs;
      if (quietMs > NO_PROGRESS_MS) {
        reasons.push(`no heartbeat for ${minutes(quietMs)} (no progress)`);
      }
      if (reasons.length > 0 && holder.ppid === 1) reasons.push('parent gone (reparented to init)');
      if (reasons.length === 0) continue;
      out.push({
        pid: e.pid,
        pgid: holder.pgid,
        source: 'admission-run',
        label: e.label,
        ageSec: holder.elapsedSec,
        command: redactCommandLine(e.command),
        task: e.task ?? null,
        session: null,
        reasons,
        stopCommand: stopPid(e.pid),
      });
      continue;
    }
    if (holder) continue; // pid recycled: not ours
    // The holder is gone. A tool group it started, or the child it spawned,
    // still running is orphaned: nothing releases or supervises it.
    const groups = new Set(e.toolGroups);
    const child = e.child?.pid;
    const survivors = rows.filter(
      (r) =>
        (groups.has(r.pgid) || r.pid === child) &&
        startedWithin(r, input.nowMs, e.enqueuedAtMs, input.nowMs),
    );
    const seenGroups = new Set<number>();
    for (const r of survivors) {
      if (seenGroups.has(r.pgid)) continue;
      seenGroups.add(r.pgid);
      const leader = byPid.get(r.pgid) ?? r;
      out.push({
        pid: leader.pid,
        pgid: r.pgid,
        source: 'orphaned-tool',
        label: e.label,
        ageSec: leader.elapsedSec,
        command: redactCommandLine(leader.args),
        task: e.task ?? null,
        session: null,
        reasons: [`orphaned: its CLEO holder (pid ${e.pid}) is gone and nothing supervises it`],
        stopCommand: groups.has(r.pgid) ? stopGroup(r.pgid) : stopPid(leader.pid),
      });
    }
  }
  return out;
}

function workerFindings(input: StuckProcessInput, byPid: Map<number, ProcessRow>): StuckProcess[] {
  const out: StuckProcess[] = [];
  for (const w of input.workers ?? []) {
    if (w.stoppedAt !== null || w.pid === null) continue;
    const row = byPid.get(w.pid);
    const startedMs = Date.parse(w.startedAt);
    if (!row || !Number.isFinite(startedMs)) continue;
    // The record is written just before the spawn.
    if (!startedWithin(row, input.nowMs, startedMs, startedMs)) continue;
    const ageMs = row.elapsedSec * 1000;
    if (ageMs <= WORKER_EXPECTED_MS) continue;
    out.push({
      pid: w.pid,
      pgid: w.pgid ?? row.pgid,
      source: 'worker',
      label: `worker:${w.provider}`,
      ageSec: row.elapsedSec,
      command: redactCommandLine(row.args),
      task: w.taskId,
      session: w.sessionId,
      reasons: [
        `running ${minutes(ageMs)}, past the ${minutes(WORKER_EXPECTED_MS)} expected for a worker`,
      ],
      stopCommand: w.pgid !== null ? stopGroup(w.pgid) : stopPid(w.pid),
    });
  }
  return out;
}

function nexusFindings(input: StuckProcessInput, byPid: Map<number, ProcessRow>): StuckProcess[] {
  const out: StuckProcess[] = [];
  for (const l of input.nexusLocks ?? []) {
    const row = byPid.get(l.pid);
    // The holder writes the lock after it starts.
    if (!row || !startedWithin(row, input.nowMs, 0, l.writtenAtMs)) continue;
    const heldMs = input.nowMs - l.writtenAtMs;
    if (heldMs <= NEXUS_LOCK_EXPECTED_MS) continue;
    out.push({
      pid: l.pid,
      pgid: row.pgid,
      source: 'nexus-lock',
      label: l.lock,
      ageSec: row.elapsedSec,
      command: redactCommandLine(row.args),
      task: null,
      session: null,
      reasons: [
        `holding ${l.lock} for ${minutes(heldMs)}, past the ${minutes(NEXUS_LOCK_EXPECTED_MS)} expected`,
      ],
      stopCommand: stopPid(l.pid),
    });
  }
  return out;
}

/**
 * Which recorded CLEO processes look stuck. Pure: no I/O.
 *
 * @param input - The records and one `ps` sample.
 * @returns The stuck processes, and why the check is incomplete when it is.
 */
export function assessStuckProcesses(input: StuckProcessInput): StuckProcessReport {
  const unknown: string[] = [];
  if (input.ps === null) {
    return { state: 'unknown', stuck: [], unknown: ['ps failed: process ages are unknown'] };
  }
  if (input.ledger === null) unknown.push('admission ledger unreadable');
  if (input.workers === null) unknown.push('worker records unreadable');
  if (input.nexusLocks === null) unknown.push('NEXUS locks unreadable');
  const rows = parsePs(input.ps);
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const stuck = [
    ...ledgerFindings(input, byPid, rows),
    ...workerFindings(input, byPid),
    ...nexusFindings(input, byPid),
  ];
  const seen = new Set<number>();
  const unique = stuck.filter((p) => !seen.has(p.pid) && seen.add(p.pid) !== undefined);
  return {
    state: unique.length > 0 ? 'stuck' : unknown.length > 0 ? 'unknown' : 'ok',
    stuck: unique,
    unknown,
  };
}

/** The readers {@link collectStuckProcessInput} uses; tests inject them. */
export interface StuckProcessReaders {
  readonly now?: () => number;
  readonly host?: () => string;
  readonly ps?: () => Promise<string | null>;
  readonly ledger?: () => readonly LedgerEntry[];
  readonly workers?: (projectRoot: string) => Promise<readonly WorkerRecord[]>;
  /** The pid and write time of a lock file, `null` when there is no lock. */
  readonly lock?: (path: string) => { pid: number; writtenAtMs: number } | null;
}

function readLock(path: string): { pid: number; writtenAtMs: number } | null {
  let writtenAtMs: number;
  try {
    writtenAtMs = statSync(path).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const pid = Number.parseInt(readFileSync(path, 'utf-8'), 10);
  return Number.isInteger(pid) && pid > 0 ? { pid, writtenAtMs } : null;
}

async function defaultWorkers(projectRoot: string): Promise<readonly WorkerRecord[]> {
  const { listWorkerRecords } = await import('../orchestrate/worker-records.js');
  return listWorkerRecords(projectRoot);
}

/**
 * Read every source. A reader that throws yields `null` for its source.
 *
 * @param projectRoot - The project whose worker records and NEXUS locks are read.
 * @param readers - Test seams.
 */
export async function collectStuckProcessInput(
  projectRoot: string,
  readers: StuckProcessReaders = {},
): Promise<StuckProcessInput> {
  const ps = await (
    readers.ps ??
    (() => runReadOnly('ps', ['-A', '-o', 'pid=,ppid=,pgid=,rss=,pcpu=,etime=,tty=,args=']))
  )().catch(() => null);
  let ledger: readonly LedgerEntry[] | null;
  try {
    ledger = (readers.ledger ?? (() => readLedger()))();
  } catch {
    ledger = null;
  }
  const workers = await (readers.workers ?? defaultWorkers)(projectRoot).catch(() => null);
  let nexusLocks: NexusLockHolder[] | null = [];
  try {
    const cleoDir = getCleoDirAbsolute(projectRoot);
    for (const lock of [INLINE_REFRESH_LOCK_FILE, REINDEX_ON_MERGE_LOCK_FILE]) {
      const held = (readers.lock ?? readLock)(join(cleoDir, lock));
      if (held) nexusLocks.push({ lock, ...held });
    }
  } catch {
    nexusLocks = null;
  }
  return {
    nowMs: (readers.now ?? Date.now)(),
    host: (readers.host ?? hostname)(),
    ps,
    ledger,
    workers,
    nexusLocks,
  };
}

/** The `stuck_processes` row of `cleo doctor`. */
export interface StuckProcessesDoctorCheck {
  readonly check: 'stuck_processes';
  readonly status: 'ok' | 'warning';
  readonly message: string;
  readonly details: {
    readonly state: StuckProcessReport['state'];
    readonly processes: readonly StuckProcess[];
    readonly unknown: readonly string[];
  };
  readonly fix?: string;
}

function describe(p: StuckProcess): string {
  const owner = [p.task, p.session].filter((v) => v !== null).join(', ');
  return `pid ${p.pid} ${p.label}${owner ? ` (${owner})` : ''}, age ${minutes(p.ageSec * 1000)}: ${p.reasons.join('; ')}`;
}

/**
 * The `stuck_processes` doctor row: CLEO-owned processes that look stuck, each
 * with a stop command. Read-only: it never signals a process.
 *
 * @param projectRoot - The project root.
 * @param readers - Test seams.
 * @returns `ok`, or `warning` when something looks stuck or a source is unreadable.
 */
export async function stuckProcessesDoctorCheck(
  projectRoot: string,
  readers: StuckProcessReaders = {},
): Promise<StuckProcessesDoctorCheck> {
  const report = assessStuckProcesses(await collectStuckProcessInput(projectRoot, readers));
  const details = { state: report.state, processes: report.stuck, unknown: report.unknown };
  if (report.state === 'ok') {
    return {
      check: 'stuck_processes',
      status: 'ok',
      message: 'No CLEO-owned process looks stuck',
      details,
    };
  }
  if (report.state === 'unknown') {
    return {
      check: 'stuck_processes',
      status: 'warning',
      message: `unknown: ${report.unknown.join('; ')}`,
      details,
      fix: 'Rerun `cleo doctor` once the source above can be read; until then stuck processes may go unreported',
    };
  }
  const incomplete = report.unknown.length > 0 ? ` (incomplete: ${report.unknown.join('; ')})` : '';
  return {
    check: 'stuck_processes',
    status: 'warning',
    message: `${report.stuck.length} CLEO-owned process(es) look stuck${incomplete}: ${report.stuck.map(describe).join(' | ')}`,
    details,
    fix: `CLEO never stops these itself. Check each, then stop it: ${report.stuck.map((p) => p.stopCommand).join('; ')}`,
  };
}
