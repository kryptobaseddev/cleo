/**
 * Physical memory footprint of a process tree (T15059).
 *
 * `ps` RSS leaves out what a leaking process has pushed to compressed memory
 * or swap: a 62 GB next-server that is mostly compressed or swapped shows a
 * small RSS and never trips a ceiling measured in RSS. This measures what the
 * process really costs the machine:
 *
 * - macOS: `phys_footprint` of every process in the tree, read with
 *   `/usr/bin/footprint` (it counts compressed and swapped pages);
 * - Linux: `VmRSS + VmSwap` from `/proc/<pid>/status`;
 * - elsewhere: `ps` RSS, the best the platform offers.
 *
 * A failed or timed-out read is `null` (unknown), never 0 bytes.
 *
 * @task T15059
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { elapsedMs } from '../orchestrate/worker-process.js';

/** Longest a single `ps` or `footprint` read may take. */
const READ_TIMEOUT_MS = 3_000;

function run(file: string, args: string[]): string | null {
  try {
    return execFileSync(file, args, {
      encoding: 'utf-8',
      timeout: READ_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

/**
 * The pids of the tree rooted at `rootPid`, root first, from a
 * `ps -A -o pid=,ppid=` table.
 *
 * @param table - The `ps` output.
 * @param rootPid - The tree's root.
 * @returns The tree's pids; empty when the root is not in the table.
 * @task T15059
 */
export function treePids(table: string, rootPid: number): number[] {
  const children = new Map<number, number[]>();
  const seenPids = new Set<number>();
  for (const line of table.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    seenPids.add(pid as number);
    children.set(ppid as number, [...(children.get(ppid as number) ?? []), pid as number]);
  }
  if (!seenPids.has(rootPid)) return [];
  const out: number[] = [];
  const stack = [rootPid];
  while (stack.length > 0) {
    const pid = stack.pop() as number;
    if (out.includes(pid)) continue;
    out.push(pid);
    stack.push(...(children.get(pid) ?? []));
  }
  return out;
}

/**
 * Per-process physical footprint from `footprint -f bytes --noCategories`.
 *
 * @param text - The tool's output.
 * @returns Footprint in bytes per pid.
 * @task T15059
 */
export function parseFootprintOutput(text: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const m of text.matchAll(/\[(\d+)\]:[^\n]*?Footprint:\s*(\d+)\s*B\b/g)) {
    out.set(Number(m[1]), Number(m[2]));
  }
  return out;
}

/**
 * Resident plus swapped memory from a Linux `/proc/<pid>/status`, bytes.
 *
 * @param text - The status file.
 * @param requireSwap - Reject RSS alone unless measuring a lower bound for a ceiling.
 * @returns `VmRSS + VmSwap` in bytes, or `null` when a required field is missing.
 * @task T15059
 */
export function parseProcStatusBytes(text: string, requireSwap = true): number | null {
  const kib = (name: string): number | null => {
    const m = new RegExp(`^${name}:\\s*(\\d+)\\s*kB`, 'm').exec(text);
    return m ? Number(m[1]) : null;
  };
  const rss = kib('VmRSS');
  const swap = kib('VmSwap');
  if (rss === null || (requireSwap && swap === null)) return null;
  return (rss + (swap ?? 0)) * 1024;
}

/**
 * Physical footprint of the process tree rooted at `rootPid`, bytes.
 *
 * @param rootPid - The tree's root.
 * @param platform - The OS. @defaultValue process.platform
 * @param purpose - Admission requires swap-aware readings for every process.
 *   A partial sum can still prove that a ceiling was exceeded.
 * @returns The summed footprint, or `null` when it could not be read (the
 *   root is gone, or a tool failed or timed out): unknown, never 0.
 * @task T15059
 */
export function processTreeFootprint(
  rootPid: number,
  platform: NodeJS.Platform = process.platform,
  purpose: 'admission' | 'ceiling' = 'ceiling',
): number | null {
  const table = run('ps', ['-A', '-o', 'pid=,ppid=']);
  if (table === null) return null;
  const pids = treePids(table, rootPid);
  if (pids.length === 0) return null;
  if (platform === 'darwin') {
    const out = run('/usr/bin/footprint', [
      '-f',
      'bytes',
      '--noCategories',
      ...pids.flatMap((pid) => ['-p', String(pid)]),
    ]);
    if (out === null) return null;
    const sizes = parseFootprintOutput(out);
    if (!sizes.has(rootPid)) return null;
    if (purpose === 'admission' && pids.some((pid) => !sizes.has(pid))) return null;
    return [...sizes.values()].reduce((a, b) => a + b, 0);
  }
  if (platform === 'linux') {
    let total = 0;
    for (const pid of pids) {
      let bytes: number | null = null;
      try {
        bytes = parseProcStatusBytes(
          readFileSync(`/proc/${pid}/status`, 'utf-8'),
          purpose === 'admission',
        );
      } catch {
        bytes = null;
      }
      if (bytes === null) {
        if (pid === rootPid || purpose === 'admission') return null;
        continue;
      }
      total += bytes;
    }
    return total;
  }
  if (purpose === 'admission') return null;
  const rss = run('ps', ['-o', 'rss=', ...pids.flatMap((pid) => ['-p', String(pid)])]);
  if (rss === null) return null;
  return rss
    .split('\n')
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isFinite(n) && n > 0)
    .reduce((a, b) => a + b * 1024, 0);
}

/**
 * When a process started, epoch ms (from its `ps` elapsed time, to the second).
 *
 * @param pid - The process.
 * @returns Its start time, or `null` when it does not run.
 * @task T15059
 */
export function processStartMs(pid: number): number | null {
  const etime = run('ps', ['-o', 'etime=', '-p', String(pid)])?.trim() ?? '';
  const ms = etime === '' ? null : elapsedMs(etime);
  return ms === null ? null : Date.now() - ms;
}

/** How far a measured start may differ from a recorded one and still be that process. */
export const START_TOLERANCE_MS = 5_000;

/**
 * Whether `pid` is still the process recorded as starting at `startedAtMs`:
 * a reused pid is never signalled.
 *
 * @param pid - The recorded pid.
 * @param startedAtMs - Its recorded start, epoch ms; `null` proves nothing.
 * @param startOf - Start-time reader. @defaultValue processStartMs
 * @returns `true` only when the process runs and started at the recorded time.
 * @task T15059
 */
export function isSameProcess(
  pid: number,
  startedAtMs: number | null,
  startOf: (pid: number) => number | null = processStartMs,
): boolean {
  if (startedAtMs === null) return false;
  const started = startOf(pid);
  return started !== null && Math.abs(started - startedAtMs) <= START_TOLERANCE_MS;
}
