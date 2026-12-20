/**
 * The host's largest memory users (T13914), so an admission wait names what
 * took the memory instead of waiting silently at a zero budget.
 *
 * macOS ranks by `top`'s MEM column, the process footprint: resident plus
 * compressed and swapped pages. `ps` RSS leaves those out, so a leaking
 * long-lived agent (17 GB, almost all compressed) reads as 260 MB there.
 * Linux ranks by `ps` RSS. Every failure reads as "no list", never an error.
 *
 * @task T13914
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { MemoryConsumer, MemoryPressureReading } from '@cleocode/contracts';
import { readProjectManifest } from '@cleocode/paths';

/** How many processes a wait names. */
export const TOP_MEMORY_COUNT = 3;

/** A probe younger than this is reused while the gate keeps refusing. */
export const TOP_MEMORY_REUSE_MS = 30_000;

/** A FAILED probe is reused this long, so a hanging probe cannot block every pass. */
export const TOP_MEMORY_FAILED_REUSE_MS = 20_000;

/**
 * After a failed `top` probe, go straight to `ps` for this long before
 * retrying `top` (T15243). Replaces the permanent `topFailed` poison so a
 * single transient timeout does not blind macOS footprint attribution forever.
 */
export const TOP_MEMORY_COOLDOWN_MS = 120_000;

/** Epoch ms when `top` last failed on this host, or `null` when not in cooldown. */
let topFailedAtMs: number | null = null;

/** Forget that `top` failed (tests). */
export function _resetTopMemoryForTest(): void {
  topFailedAtMs = null;
}

/** Runs one probe command and returns its stdout; throws on failure or timeout. */
export type ProbeRunner = (cmd: string, args: readonly string[]) => string;

const UNIT: Readonly<Record<string, number>> = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 };

/**
 * Parse `top -l 1 -o mem -stats pid,mem,command` output (macOS): the rows
 * after the `PID MEM COMMAND` header, MEM as `4391M`, `17G`, `512K` (a
 * trailing `+`/`-` is ignored).
 *
 * @param text - `top` stdout.
 * @param limit - Rows to keep.
 * @returns Largest first, as `top` sorted them.
 */
export function parseTopMemory(text: string, limit: number = TOP_MEMORY_COUNT): MemoryConsumer[] {
  const lines = text.split('\n');
  const header = lines.findIndex((l) => /^\s*PID\s+MEM\s+COMMAND/.test(l));
  if (header < 0) return [];
  const out: MemoryConsumer[] = [];
  for (const line of lines.slice(header + 1)) {
    const m = /^\s*(\d+)\s+(\d+(?:\.\d+)?)([BKMG])[+-]?\s+(.+?)\s*$/.exec(line);
    if (m === null) continue;
    out.push({
      pid: Number(m[1]),
      command: m[4] as string,
      footprintBytes: Math.round(Number(m[2]) * (UNIT[m[3] as string] ?? 1)),
    });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Parse `ps -eo pid=,rss=,comm=` output (RSS in KiB) and keep the largest.
 *
 * @param text - `ps` stdout.
 * @param limit - Rows to keep.
 * @returns Largest first.
 */
export function parsePsMemory(text: string, limit: number = TOP_MEMORY_COUNT): MemoryConsumer[] {
  const out: MemoryConsumer[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m === null) continue;
    out.push({ pid: Number(m[1]), command: m[3] as string, footprintBytes: Number(m[2]) * 1024 });
  }
  return out.sort((a, b) => b.footprintBytes - a.footprintBytes).slice(0, limit);
}

/** Longest one probe may take; it is then SIGKILLed (T13964, T15243). */
export const TOP_MEMORY_TIMEOUT_MS = 5_000;

/**
 * The host's largest memory users right now: one `top` sample on macOS
 * (footprint), falling back to `ps` RSS when `top` fails (and cooling down
 * `top` for {@link TOP_MEMORY_COOLDOWN_MS} before retrying instead of
 * permanently poisoning it, T15243); one `ps` on Linux. Each probe is SIGKILLed
 * after {@link TOP_MEMORY_TIMEOUT_MS}. `null` when no probe could list them
 * (the caller says UNKNOWN, never "nothing").
 *
 * @param limit - How many. @defaultValue {@link TOP_MEMORY_COUNT}
 * @param platform - @defaultValue process.platform
 * @param run - Runs one probe command (tests). @defaultValue a bounded execFileSync
 * @param now - Clock in epoch ms (tests). @defaultValue Date.now
 * @returns Largest first, or `null` when the probe failed.
 */
export function topMemoryConsumers(
  limit: number = TOP_MEMORY_COUNT,
  platform: NodeJS.Platform = process.platform,
  run: ProbeRunner = (cmd, args) =>
    execFileSync(cmd, [...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: TOP_MEMORY_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
    }),
  now: () => number = Date.now,
): MemoryConsumer[] | null {
  const ps = (): MemoryConsumer[] | null => {
    try {
      const rows = parsePsMemory(run('/bin/ps', ['-A', '-o', 'pid=,rss=,comm=']), limit);
      return rows.length > 0 ? rows : null;
    } catch {
      return null;
    }
  };
  if (platform === 'darwin') {
    const nowMs = now();
    const inCooldown =
      topFailedAtMs !== null &&
      nowMs - topFailedAtMs >= 0 &&
      nowMs - topFailedAtMs < TOP_MEMORY_COOLDOWN_MS;
    if (!inCooldown) {
      try {
        const args = ['-l', '1', '-o', 'mem', '-n', String(limit), '-stats', 'pid,mem,command'];
        const rows = parseTopMemory(run('/usr/bin/top', args), limit);
        if (rows.length > 0) {
          topFailedAtMs = null;
          return rows;
        }
      } catch {
        // Fall back to ps below (RSS misses compressed pages, but names the process).
      }
      topFailedAtMs = nowMs;
    }
    return ps();
  }
  return platform === 'linux' ? ps() : null;
}

/** Normalized app name for grouping multi-process apps (strips leading path from `ps comm`). */
function appGroupName(command: string): string {
  const trimmed = command.trim();
  return trimmed.includes('/') ? basename(trimmed) : trimmed;
}

/**
 * Aggregate multi-process apps (such as multiple `RobloxStudio` windows or
 * helper processes) by command name and project so top-holder lists surface
 * the real total memory per app instead of repeating one app across every slot
 * (T15243).
 *
 * Single-process entries keep their exact shape (`count` and `pids` omitted).
 * Multi-process groups sum `footprintBytes`, set `pid` to the largest instance,
 * record `count` and all `pids` (largest first), and sort groups descending by
 * summed footprint.
 *
 * @param consumers - Raw memory consumers to aggregate.
 * @param limit - Maximum aggregated entries to keep. @defaultValue {@link TOP_MEMORY_COUNT}
 * @returns Largest aggregated groups first.
 */
export function aggregateMemoryConsumers(
  consumers: readonly MemoryConsumer[],
  limit: number = TOP_MEMORY_COUNT,
): MemoryConsumer[] {
  const groups = new Map<
    string,
    {
      readonly command: string;
      readonly project: string | undefined;
      readonly members: MemoryConsumer[];
    }
  >();
  for (const c of consumers) {
    const command = appGroupName(c.command);
    const key = `${command}\0${c.project ?? ''}`;
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, { command, project: c.project, members: [c] });
    } else {
      existing.members.push(c);
    }
  }
  const out: MemoryConsumer[] = [];
  for (const group of groups.values()) {
    const sorted = [...group.members].sort((a, b) => b.footprintBytes - a.footprintBytes);
    const lead = sorted[0] as MemoryConsumer;
    const totalBytes = sorted.reduce((sum, m) => sum + m.footprintBytes, 0);
    const allPids = sorted.flatMap((m) =>
      Array.isArray(m.pids) && m.pids.length > 0 ? m.pids : [m.pid],
    );
    const totalCount = sorted.reduce(
      (sum, m) => sum + (typeof m.count === 'number' && m.count > 1 ? m.count : 1),
      0,
    );
    if (totalCount > 1) {
      out.push({
        pid: lead.pid,
        command: group.command,
        footprintBytes: totalBytes,
        ...(group.project !== undefined ? { project: group.project } : {}),
        count: totalCount,
        pids: allPids,
      });
    } else {
      out.push({
        pid: lead.pid,
        command: lead.command,
        footprintBytes: totalBytes,
        ...(group.project !== undefined ? { project: group.project } : {}),
      });
    }
  }
  return out.sort((a, b) => b.footprintBytes - a.footprintBytes).slice(0, limit);
}

/** Longest the working-directory probe may take; it is then SIGKILLed (T14206). */
export const PROCESS_CWD_TIMEOUT_MS = 1_000;

/** Reads the working directory of each pid it can; a pid it cannot read is left out. */
export type CwdLookup = (pids: readonly number[]) => ReadonlyMap<number, string>;

/**
 * Parse `lsof -a -p <pids> -d cwd -Fn` output (macOS): a `p<pid>` line, then
 * the cwd as an `n<path>` line.
 *
 * @param text - `lsof` stdout.
 * @returns pid to working directory.
 */
export function parseLsofCwd(text: string): Map<number, string> {
  const out = new Map<number, string>();
  let pid: number | null = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid !== null && Number.isInteger(pid)) {
      out.set(pid, line.slice(1));
    }
  }
  return out;
}

/**
 * The working directories of a few processes (T14206), best effort: Linux
 * reads `/proc/<pid>/cwd`; macOS runs one bounded `lsof` for all of them.
 * Any failure leaves the pid out, never throws.
 *
 * @param pids - The processes, at most {@link TOP_MEMORY_COUNT} in practice.
 * @param platform - @defaultValue process.platform
 * @param run - Runs one probe command (tests). @defaultValue a bounded execFileSync
 * @returns pid to working directory.
 */
export function processCwds(
  pids: readonly number[],
  platform: NodeJS.Platform = process.platform,
  run: ProbeRunner = (cmd, args) =>
    execFileSync(cmd, [...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: PROCESS_CWD_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    }),
): ReadonlyMap<number, string> {
  if (pids.length === 0) return new Map();
  if (platform === 'linux') {
    const out = new Map<number, string>();
    for (const pid of pids) {
      try {
        out.set(pid, readlinkSync(`/proc/${pid}/cwd`));
      } catch {
        // Gone, or not ours to read: no project for it.
      }
    }
    return out;
  }
  if (platform !== 'darwin') return new Map();
  try {
    return parseLsofCwd(
      run('/usr/sbin/lsof', ['-w', '-a', '-p', pids.join(','), '-d', 'cwd', '-Fn']),
    );
  } catch (err) {
    // lsof exits 1 when any pid is gone or not ours, yet prints the rest.
    const stdout = (err as { stdout?: unknown }).stdout;
    return typeof stdout === 'string' ? parseLsofCwd(stdout) : new Map();
  }
}

/**
 * The project a directory belongs to (T14206): the nearest ancestor holding a
 * valid `.cleo/project.json` gives its name, else the git toplevel's basename.
 *
 * @param dir - An absolute directory.
 * @returns The project name, or `undefined` when neither is found.
 */
export function projectOfDir(dir: string): string | undefined {
  const chain: string[] = [];
  for (let d = dir; ; d = dirname(d)) {
    chain.push(d);
    if (dirname(d) === d) break;
  }
  for (const d of chain) {
    try {
      const read = readProjectManifest(d);
      if (read.status === 'valid') return read.manifest.name;
    } catch {
      // Unreadable: keep looking.
    }
  }
  const top = chain.find((d) => existsSync(join(d, '.git')));
  return top !== undefined && dirname(top) !== top ? basename(top) : undefined;
}

/**
 * Name the project each memory user runs in, when its working directory can be
 * read (T14206). A process whose directory or project cannot be found keeps no
 * `project`.
 *
 * @param consumers - The memory users to name.
 * @param cwdOf - The working-directory lookup. @defaultValue {@link processCwds}
 * @returns The same list, with `project` set where known.
 */
export function withProjects(
  consumers: readonly MemoryConsumer[],
  cwdOf: CwdLookup = processCwds,
): MemoryConsumer[] {
  let cwds: ReadonlyMap<number, string>;
  try {
    cwds = cwdOf(consumers.map((c) => c.pid));
  } catch {
    return [...consumers];
  }
  return consumers.map((c) => {
    const cwd = cwds.get(c.pid);
    const project = cwd === undefined ? undefined : projectOfDir(cwd);
    return project === undefined ? c : { ...c, project };
  });
}

function gib(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

function formatConsumer(p: MemoryConsumer): string {
  const project = typeof p.project === 'string' && p.project !== '' ? ` (${p.project})` : '';
  if (typeof p.count === 'number' && p.count > 1) {
    const pids = Array.isArray(p.pids) && p.pids.length > 0 ? p.pids : [p.pid];
    return `${p.command} × ${p.count}: ${gib(p.footprintBytes)} (pids ${pids.join(', ')})${project}`;
  }
  return `${p.command} pid ${p.pid} ${gib(p.footprintBytes)}${project}`;
}

/**
 * The memory gate's cause in words: the platform signals, then the largest
 * memory users when they were probed and how to free them, e.g.
 * `kernel level warn; swap 8.6 GiB used; largest memory users: agy pid 4242
 * 17.0 GiB, node pid 77 1.8 GiB (quit or restart them to free memory; check
 * with top -o mem)`.
 *
 * @param reading - The gate's readings.
 * @returns One line.
 */
export function memoryPressureCause(reading: MemoryPressureReading): string {
  if (reading.topConsumers?.failed === true) {
    return (
      `${reading.summary}; largest memory users: UNKNOWN ` +
      '(memory probe failed; check with top -o mem)'
    );
  }
  // The reading is read back from the shared ledger file: trust only a list.
  const top = reading.topConsumers?.processes;
  if (!Array.isArray(top) || top.length === 0) return reading.summary;
  const named = top.map(formatConsumer).join(', ');
  return (
    `${reading.summary}; largest memory users: ${named} ` +
    '(quit or restart them to free memory; check with top -o mem)'
  );
}
