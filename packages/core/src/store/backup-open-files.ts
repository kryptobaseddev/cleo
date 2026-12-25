/**
 * Cross-platform open-file probe for SQLite backup snapshots (T15784).
 *
 * Before any retention pass (`rotateSnapshots`, `rotateBackupDir`,
 * `enforceBackupByteCap`) or operator prune (`cleo backup prune`) unlinks a
 * snapshot file, it calls {@link probeOpenBackupFiles} in a single batch to
 * ensure no live process holds an open file descriptor on that snapshot.
 *
 * Fail-closed: if the OS probe fails, times out, or emits unexpected warnings
 * that make visibility incomplete, every candidate path is reported as held
 * so retention never deletes an in-use snapshot. Unrelated macOS mount
 * warnings (e.g. an unreachable Time Machine smbfs mount) are filtered through
 * {@link macProbeWarnings}.
 *
 * @module
 * @task T15784
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { macProbeWarnings } from '../worktree/in-use-probe.js';

/** Result of probing candidate backup file paths for open file descriptors. */
export interface OpenBackupFilesResult {
  /** Absolute candidate paths that are open in at least one process (or all candidates when probe failed). */
  readonly openPaths: ReadonlySet<string>;
  /** For each open path where PIDs were identified: sorted unique holder PIDs. */
  readonly holdersByPath: ReadonlyMap<string, readonly number[]>;
  /** Non-null when the OS probe could not prove visibility (fail-closed: all candidates kept). */
  readonly error: string | null;
}

/** Injectable probe signature for deterministic unit testing. */
export type OpenBackupFilesProbe = (paths: readonly string[]) => OpenBackupFilesResult;

/** Canonicalize a path for cross-tool comparison (macOS `/var` vs `/private/var`). */
function canonicalPath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

/** Return a fail-closed result marking every existing candidate path as held. */
function failClosed(paths: readonly string[], error: string): OpenBackupFilesResult {
  return {
    openPaths: new Set(paths),
    holdersByPath: new Map(),
    error,
  };
}

/**
 * Parse `lsof -nP -S2 -F pn -f -- <paths>` output and map any matched
 * canonical paths back to the caller's original path strings.
 *
 * @param stdout - Raw `lsof -F pn` stdout (`p<pid>`, `f<fd>`, `n<path>`).
 * @param canonicalToOriginals - Map of canonicalized candidate path to caller paths.
 * @returns Matched open paths and holder PIDs per path.
 */
export function parseLsofOpenFiles(
  stdout: string,
  canonicalToOriginals: ReadonlyMap<string, readonly string[]>,
): { openPaths: Set<string>; holdersByPath: Map<string, number[]> } {
  const openPaths = new Set<string>();
  const holdersByPath = new Map<string, Set<number>>();
  let currentPid: number | null = null;

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (line.startsWith('p')) {
      const pid = Number.parseInt(line.slice(1), 10);
      currentPid = Number.isSafeInteger(pid) && pid > 0 ? pid : null;
      continue;
    }
    if (line.startsWith('n')) {
      const reported = line.slice(1);
      const originals =
        canonicalToOriginals.get(reported) ?? canonicalToOriginals.get(canonicalPath(reported));
      if (!originals) continue;
      for (const orig of originals) {
        openPaths.add(orig);
        if (currentPid !== null) {
          let pids = holdersByPath.get(orig);
          if (!pids) {
            pids = new Set<number>();
            holdersByPath.set(orig, pids);
          }
          pids.add(currentPid);
        }
      }
    }
  }

  const normalizedHolders = new Map<string, number[]>();
  for (const [path, pids] of holdersByPath) {
    normalizedHolders.set(
      path,
      [...pids].sort((a, b) => a - b),
    );
  }
  return { openPaths, holdersByPath: normalizedHolders };
}

/** Probe candidate files on Linux by matching `(dev, ino)` across `/proc/<pid>/fd`. */
function probeLinuxOpenFiles(existing: readonly string[]): OpenBackupFilesResult {
  const inodeToPaths = new Map<string, string[]>();
  for (const filePath of existing) {
    try {
      const st = statSync(filePath, { bigint: true });
      const key = `${st.dev}:${st.ino}`;
      const list = inodeToPaths.get(key) ?? [];
      list.push(filePath);
      inodeToPaths.set(key, list);
    } catch (err) {
      return failClosed(existing, 'open-process probe incomplete: ' + String(err));
    }
  }
  if (inodeToPaths.size === 0) {
    return { openPaths: new Set(), holdersByPath: new Map(), error: null };
  }

  const openPaths = new Set<string>();
  const holders = new Map<string, Set<number>>();
  let pidDirs: string[];
  try {
    // hidepid=2 can hide entire process directories, with no per-PID EACCES.
    const mounts = readFileSync('/proc/self/mounts', 'utf8');
    const proc = mounts.split('\n').find((line) => line.split(' ')[1] === '/proc');
    if (!proc || /(?:,|\s)hidepid=(?!0(?:,|\s)|off(?:,|\s))/.test(proc)) {
      return failClosed(existing, 'open-process probe incomplete: limited /proc visibility');
    }
    pidDirs = readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  } catch (err) {
    return failClosed(
      existing,
      `open-process probe unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  for (const pidStr of pidDirs) {
    const pid = Number.parseInt(pidStr, 10);
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${pidStr}/fd`);
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') continue;
      return failClosed(existing, 'open-process probe incomplete: ' + String(err));
    }
    for (const fd of fds) {
      try {
        const st = statSync(`/proc/${pidStr}/fd/${fd}`, { bigint: true });
        const matched = inodeToPaths.get(`${st.dev}:${st.ino}`);
        if (!matched) continue;
        for (const orig of matched) {
          openPaths.add(orig);
          let set = holders.get(orig);
          if (!set) {
            set = new Set<number>();
            holders.set(orig, set);
          }
          set.add(pid);
        }
      } catch (err) {
        if (err instanceof Error && 'code' in err && err.code === 'ENOENT') continue;
        return failClosed(existing, 'open-process probe incomplete: ' + String(err));
      }
    }
  }

  const holdersByPath = new Map<string, number[]>();
  for (const [path, pids] of holders) {
    holdersByPath.set(
      path,
      [...pids].sort((a, b) => a - b),
    );
  }
  return { openPaths, holdersByPath, error: null };
}

/** Probe candidate files on Windows by attempting non-shared read opens. */
function probeWindowsOpenFiles(existing: readonly string[]): OpenBackupFilesResult {
  // Keep paths out of the command line and PowerShell source, including non-ASCII paths.
  const script = `$ErrorActionPreference='Stop'
    $json=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
    foreach ($path in (ConvertFrom-Json -InputObject $json)) {
      try { [IO.File]::Open($path,'Open','Read','None').Dispose(); [Console]::Write('0') }
      catch { [Console]::Write('1') }
    }`;
  const probe = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    {
      encoding: 'utf8',
      timeout: 5_000,
      input: Buffer.from(JSON.stringify(existing)).toString('base64'),
    },
  );
  if (
    probe.error ||
    probe.status !== 0 ||
    probe.stderr ||
    probe.stdout.length !== existing.length ||
    /[^01]/.test(probe.stdout)
  ) {
    return failClosed(
      existing,
      'open-process probe incomplete: PowerShell failed or returned partial results',
    );
  }
  const openPaths = new Set(existing.filter((_, i) => probe.stdout[i] === '1'));
  return { openPaths, holdersByPath: new Map(), error: null };
}

/** Probe candidate files on macOS / BSD via a single batched `lsof` invocation. */
function probeDarwinOpenFiles(existing: readonly string[]): OpenBackupFilesResult {
  const canonicalToOriginals = new Map<string, string[]>();
  const uniqueCanonical: string[] = [];
  for (const orig of existing) {
    const canon = canonicalPath(orig);
    const list = canonicalToOriginals.get(canon);
    if (list) {
      list.push(orig);
    } else {
      canonicalToOriginals.set(canon, [orig]);
      uniqueCanonical.push(canon);
    }
  }

  const lsofBin = existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof';
  const probe = spawnSync(lsofBin, ['-nP', '-S2', '-F', 'pn', '-f', '--', ...uniqueCanonical], {
    encoding: 'utf8',
    timeout: 5_000,
    env: { ...process.env, LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (probe.error || probe.signal || probe.status === null) {
    const cause =
      probe.error?.message ??
      (probe.signal ? `killed by ${probe.signal}` : 'lsof did not exit normally');
    return failClosed(existing, `open-process probe unavailable: ${cause}`);
  }

  let unexpectedWarnings: string;
  try {
    unexpectedWarnings = macProbeWarnings(probe.stderr, uniqueCanonical, []);
  } catch (err) {
    return failClosed(
      existing,
      `open-process probe failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (unexpectedWarnings.length > 0) {
    const firstLine = unexpectedWarnings.split('\n')[0]?.trim() ?? unexpectedWarnings;
    return failClosed(existing, `open-process probe incomplete: ${firstLine}`);
  }

  const stdout = probe.stdout.trim();
  // lsof exits 0 when every path has a match, and exits 1 when any path has no
  // match (including mixed batches where some files are open and others are
  // closed, or empty batches where none are open).
  if (probe.status !== 0 && probe.status !== 1) {
    return failClosed(existing, `open-process probe failed: lsof exited ${probe.status}`);
  }
  if (stdout.length === 0) {
    return { openPaths: new Set(), holdersByPath: new Map(), error: null };
  }

  const { openPaths, holdersByPath } = parseLsofOpenFiles(stdout, canonicalToOriginals);
  return { openPaths, holdersByPath, error: null };
}

/**
 * Probe a batch of candidate backup file paths to determine which ones are
 * currently held open by any live OS process.
 *
 * Returns immediately with an empty result when `paths` is empty or none of
 * the paths exist on disk.
 *
 * @param paths - Candidate absolute file paths to check before deletion.
 * @returns Which paths are held open, their holder PIDs (when available), and any probe error.
 * @task T15784
 */
export function probeOpenBackupFiles(paths: readonly string[]): OpenBackupFilesResult {
  const existing = [...new Set(paths)].filter((p) => existsSync(p));
  if (existing.length === 0) {
    return { openPaths: new Set(), holdersByPath: new Map(), error: null };
  }
  if (process.platform === 'linux') return probeLinuxOpenFiles(existing);
  if (process.platform === 'win32') return probeWindowsOpenFiles(existing);
  return probeDarwinOpenFiles(existing);
}

/**
 * Format a human-readable retention reason when a backup set is kept because
 * an open process holds one or more of its files (or the probe failed closed).
 *
 * @param probe - Result returned by {@link probeOpenBackupFiles}.
 * @param setPaths - Absolute paths belonging to the backup set.
 * @returns The keep reason, or `null` when none of the set's files are held.
 * @task T15784
 */
export function openProcessKeepReason(
  probe: OpenBackupFilesResult,
  setPaths: readonly string[],
): string | null {
  if (probe.error !== null) return probe.error;
  const heldPids = new Set<number>();
  let anyHeld = false;
  for (const p of setPaths) {
    if (!probe.openPaths.has(p)) continue;
    anyHeld = true;
    for (const pid of probe.holdersByPath.get(p) ?? []) heldPids.add(pid);
  }
  if (!anyHeld) return null;
  if (heldPids.size === 0) return 'held by open process';
  const pidList = [...heldPids].sort((a, b) => a - b).join(', ');
  return `held by open process (pid ${pidList})`;
}
