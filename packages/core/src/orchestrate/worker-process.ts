/**
 * Find and identify a worker's process (T14805), so a finished task's cleanup can end
 * it even when CLEO did not start it (a packet spawn handed to a harness).
 *
 * The harness is launched with the worker's `CLEO_SESSION_ID` in its environment, and
 * every `cleo` call the worker makes inherits it. Walking up from such a call, the
 * topmost ancestor that still carries the session id is the harness root. Its process
 * group is recorded only when it leads that group itself, so a worker that runs inside
 * another agent's process (an in-process subagent) never records the other agent's
 * group. Nothing here signals anything.
 *
 * @task T14805
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/** What the probe reads from the process table; tests inject a fake one. */
export interface ProcessTable {
  readonly ppid: (pid: number) => number | null;
  readonly pgid: (pid: number) => number | null;
  /** The value of `CLEO_SESSION_ID` in the process's environment, or null. */
  readonly sessionEnv: (pid: number) => string | null;
  /** When the process started (epoch ms), or null when it is not running. */
  readonly startMs: (pid: number) => number | null;
}

/** A worker process found by {@link findSessionHarnessRoot}. */
export interface WorkerProcess {
  readonly pid: number;
  readonly pgid: number | null;
  readonly procStartedAtMs: number | null;
}

function psField(field: string, pid: number): string | null {
  try {
    const out = execFileSync('ps', ['-o', field + '=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    }).trim();
    return out === '' ? null : out;
  } catch {
    return null;
  }
}

function psInt(field: string, pid: number): number | null {
  const n = Number(psField(field, pid));
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** `ps -o etime` ([[dd-]hh:]mm:ss) as milliseconds. */
export function elapsedMs(etime: string): number | null {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime);
  if (!m) return null;
  const [, d, h, mi, s] = m;
  return ((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(mi)) * 60_000 + Number(s) * 1000;
}

const SESSION_RE = /(?:^|[\s\0])CLEO_SESSION_ID=([^\s\0]+)/;

/** The real process table (Linux /proc, macOS `ps -E`). */
export const realProcessTable: ProcessTable = {
  ppid: (pid) => psInt('ppid', pid),
  pgid: (pid) => psInt('pgid', pid),
  sessionEnv: (pid) => {
    let text: string | null = null;
    if (process.platform === 'linux') {
      try {
        text = readFileSync('/proc/' + pid + '/environ', 'utf8');
      } catch {
        text = null;
      }
    } else {
      try {
        // BSD ps prints the environment after the command with -E (same user only).
        text = execFileSync('ps', ['-wwE', '-o', 'command=', '-p', String(pid)], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2_000,
        });
      } catch {
        text = null;
      }
    }
    return text === null ? null : (SESSION_RE.exec(text)?.[1] ?? null);
  },
  startMs: (pid) => {
    const etime = psField('etime', pid);
    const ms = etime === null ? null : elapsedMs(etime);
    return ms === null ? null : Date.now() - ms;
  },
};

/**
 * The topmost ancestor of `fromPid` whose environment carries `sessionId`: the worker's
 * harness root. Null when no ancestor (other than `fromPid` itself) carries it.
 *
 * @param sessionId - The worker's CLEO session id.
 * @param fromPid - Where to start (the calling `cleo` process).
 * @param table - The process table.
 */
export function findSessionHarnessRoot(
  sessionId: string,
  fromPid: number = process.pid,
  table: ProcessTable = realProcessTable,
): WorkerProcess | null {
  let root: number | null = null;
  let cur = table.ppid(fromPid);
  for (let i = 0; i < 32 && cur !== null && cur > 1; i++) {
    if (table.sessionEnv(cur) !== sessionId) break;
    root = cur;
    cur = table.ppid(cur);
  }
  if (root === null) return null;
  return {
    pid: root,
    pgid: table.pgid(root) === root ? root : null,
    procStartedAtMs: table.startMs(root),
  };
}
