/**
 * `cleo doctor spotlight`: macOS Spotlight indexing audit across every
 * high-churn path CLEO or its agents create, plus dev-tool caches (T15350).
 *
 * ## Why not `mdfind -onlyin <dir> -count 'kMDItemFSName == "*"'`
 *
 * Measured on macOS 27.2.1 (2026-12-21): `kMDItemFSName`-only queries fail in
 * both directions:
 * - **False positives & parent/child disagreement:** for unindexed dotfiles
 *   and caches (`~/.cargo`, `~/.npm`, `~/.claude`, `~/.codex`,
 *   `~/Library/Caches`), `MDQuery` falls back to a live filesystem crawl
 *   (`~/.cargo` reported 18,503 while every child reported 0; a brand-new file
 *   in scratch matched at 0ms before Spotlight saw it).
 * - **False negatives:** under `~/Library/Application Support/cleo`,
 *   `kMDItemFSName == "*"` returned `0` even though Spotlight actually held
 *   434,606 indexed records (419,505 in the legacy worktree root alone).
 *
 * ## Reliable measurement (`mdfind-content-type+mdls-sample`)
 *
 * Each existing path is checked with two complementary read-only signals:
 * 1. `mdfind -onlyin <path> -count 'kMDItemContentType == "*"'` — queries
 *    only real Spotlight index entries (never crawls the filesystem, works
 *    identically in `~/Library/Application Support/`, dotfiles, `.noindex`,
 *    and regular folders, and sums consistently across parent/child trees).
 * 2. `mdls <sample1> … <sample3>` (without `-name`, because `-name` synthesizes
 *    a UTI fallback for unindexed files) — checks whether up to three shallow
 *    regular files carry non-`kMDItemFS*` Spotlight attributes
 *    (`kMDItemContentType` or `kMDItemDateAdded`). Finishes in ~30ms and acts
 *    as both a fast timeout backstop on 500K+ indexed trees and a detector for
 *    freshly indexed files before `mds_stores` flushes query results.
 *
 * ## Read-only by default
 *
 * Never runs `sudo`, never invokes `mdutil`, never edits Spotlight Privacy or
 * touches files. Every remedy is printed as an exact instruction for the owner.
 * On non-macOS platforms, returns `{ supported: false }` without invoking any
 * command.
 *
 * @task T15350
 * @epic T15061
 */

import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { CheckResult } from '@cleocode/contracts/scaffold-diagnostics';
import {
  getCleoHome,
  getCleoScratchRoot,
  getCleoWorktreesRoot,
  getNoindexWorktreesBase,
} from '@cleocode/paths';
import { shellQuoteAlways } from '../lib/shell-quote.js';

const execFileAsync = promisify(execFile);

/** Identifier of the per-path Spotlight measurement method used by this module. */
export const SPOTLIGHT_MEASUREMENT_METHOD = 'mdfind-content-type+mdls-sample' as const;

/**
 * Raw Spotlight query predicate that matches only genuinely indexed records
 * (never triggers `MDQuery`'s unindexed filesystem-walk fallback).
 */
export const SPOTLIGHT_MDFIND_QUERY = 'kMDItemContentType == "*"' as const;

/**
 * Fast scoped Spotlight predicate used as a lower-bound fallback when the full
 * `kMDItemContentType == "*"` count times out on a large indexed tree.
 */
export const SPOTLIGHT_SCOPED_FOLDER_QUERY = 'kMDItemContentType == "public.folder"' as const;

/** Default per-path `mdfind -count` timeout in milliseconds. */
export const DEFAULT_SPOTLIGHT_TIMEOUT_MS = 20_000;

/** Maximum timeout for the scoped folder-count fallback after a full-count timeout. */
const SCOPED_FALLBACK_MAX_TIMEOUT_MS = 2_500;

/** Maximum shallow regular files sampled per directory for `mdls` verification. */
const MAX_MDLS_SAMPLES = 3;

/** Maximum directory depth walked when collecting shallow `mdls` sample files. */
const MAX_SAMPLE_DEPTH = 3;

/** Maximum non-hidden entries inspected per directory when collecting sample files. */
const MAX_SAMPLE_ENTRIES_PER_DIR = 64;

/**
 * Probe paths sequentially so large `mdfind` scans do not contend on `mds_stores`
 * (clean paths take ~40ms each, so 14 clean paths still finish in <1s).
 */
const PROBE_CONCURRENCY = 1;

const MIB = 1024 * 1024;

/** Logical group for a monitored high-churn directory. */
export type SpotlightPathGroup = 'cleo' | 'agent' | 'dev-cache';

/** Scope selector: full machine audit or just CLEO's primary worktree/home roots. */
export type SpotlightAuditScope = 'all' | 'cleo-roots';

/** One directory monitored for Spotlight indexing. */
export interface SpotlightPathTarget {
  /** Stable identifier, e.g. `worktrees-root`, `cleo-home`, `npm-cache`. */
  readonly id: string;
  /** Human-readable label for the path. */
  readonly label: string;
  /** Absolute path to inspect. */
  readonly path: string;
  /** Whether this is a CLEO root, agent home, or dev-tool cache. */
  readonly group: SpotlightPathGroup;
}

/** Exact read-only remedy instructions for an indexed directory. */
export interface SpotlightRemedy {
  /** One-line summary of what to do and why (including ignored marker notes). */
  readonly summary: string;
  /** Exact System Settings instruction for adding the path to Spotlight Privacy. */
  readonly privacySetting: string;
  /** Exact shell commands the owner can run (never executed automatically). */
  readonly commands: readonly string[];
  /** Read-only command to verify the indexed count dropped to 0. */
  readonly verifyCommand: string;
  /** True because changing Spotlight Privacy or running `sudo mdutil` is the owner's call. */
  readonly needsOwnerChoice: true;
  /** True because the remedy requires System Settings or `sudo`. */
  readonly requiresManualOrSudo: true;
}

/** Per-path Spotlight indexing verdict. */
export type SpotlightPathStatus = 'clean' | 'indexed' | 'missing' | 'unknown';

/** Measured Spotlight state for one monitored directory. */
export interface SpotlightPathResult {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly group: SpotlightPathGroup;
  readonly exists: boolean;
  readonly status: SpotlightPathStatus;
  /** True when `mdfind` or `mdls` proved Spotlight holds entries for this path. */
  readonly indexed: boolean;
  /** Exact count from `mdfind -onlyin <path> -count 'kMDItemContentType == "*"'`, or `null` when unknown/timed out/missing. */
  readonly indexedCount: number | null;
  /** True when `mdfind -count` exceeded `countTimeoutMs` (often indicates a large indexed tree). */
  readonly countTimedOut: boolean;
  /** Per-path timeout budget applied to the full `mdfind -count` query, in milliseconds. */
  readonly countTimeoutMs: number;
  /**
   * Lower-bound count of indexed folders from `kMDItemContentType == "public.folder"`
   * when the full `mdfind -count` timed out, or `null` when not run/unavailable.
   */
  readonly scopedFolderCount: number | null;
  /** Number of shallow regular files sampled with `mdls`. */
  readonly mdlsSampled: number;
  /** Number of sampled files carrying real Spotlight metadata (`kMDItemContentType`/`kMDItemDateAdded`). */
  readonly mdlsIndexed: number;
  /** True when the directory name ends with `.noindex`. */
  readonly hasNoindexSuffix: boolean;
  /** True when `<path>/.metadata_never_index` exists on disk. */
  readonly hasNeverIndexMarker: boolean;
  /** Wall-clock time spent probing this path, in milliseconds. */
  readonly durationMs: number;
  /** Exact read-only remedy when `status === 'indexed'`; `null` for `clean`, `missing`, or `unknown`. */
  readonly remedy: SpotlightRemedy | null;
}

/** One live Spotlight daemon process (`mds`, `mds_stores`, `mdworker_shared`). */
export interface SpotlightMdsProcess {
  readonly pid: number;
  readonly name: string;
  readonly cpuPercent: number;
  readonly rssBytes: number;
  readonly rssMib: number;
}

/** Aggregate resource footprint of Spotlight daemons. */
export interface SpotlightMdsSummary {
  readonly processCount: number;
  readonly totalCpuPercent: number;
  readonly totalRssBytes: number;
  readonly totalRssMib: number;
}

/** Rollup counts across all checked paths. */
export interface SpotlightAuditSummary {
  readonly checked: number;
  readonly indexed: number;
  readonly clean: number;
  readonly missing: number;
  readonly unknown: number;
  readonly timedOut: number;
  /** Sum of non-null `indexedCount` values across indexed paths. */
  readonly totalIndexedEntries: number;
}

/** Result of {@link auditSpotlight}. */
export interface SpotlightAuditReport {
  /** False on non-macOS platforms; no macOS binaries are invoked when false. */
  readonly supported: boolean;
  readonly platform: NodeJS.Platform;
  /** Present when `supported` is false. */
  readonly reason?: string;
  readonly sampledAt: string;
  readonly measurementMethod: typeof SPOTLIGHT_MEASUREMENT_METHOD;
  readonly query: typeof SPOTLIGHT_MDFIND_QUERY;
  readonly scope: SpotlightAuditScope;
  /** Always true: this check never mutates system settings or runs sudo. */
  readonly readOnly: true;
  readonly mdsProcesses: readonly SpotlightMdsProcess[];
  readonly mdsSummary: SpotlightMdsSummary;
  readonly paths: readonly SpotlightPathResult[];
  readonly summary: SpotlightAuditSummary;
  /** True when unsupported or when no monitored path is indexed by Spotlight. */
  readonly ok: boolean;
}

/** Output of an injected command execution for testing. */
export interface SpotlightCommandOutcome {
  readonly stdout: string | null;
  readonly timedOut: boolean;
}

/** Options and injectable dependencies for {@link auditSpotlight}. */
export interface SpotlightAuditOptions {
  /** Which path set to inspect (`'all'` by default; `'cleo-roots'` for fast `cleo doctor`). */
  readonly scope?: SpotlightAuditScope;
  /** Per-path `mdfind -count` timeout in ms. @defaultValue {@link DEFAULT_SPOTLIGHT_TIMEOUT_MS} */
  readonly timeoutMs?: number;
  /** Pre-collected `ps -A -o pid=,pcpu=,rss=,comm=` (or `system-health` `ps`) output to reuse. */
  readonly psOutput?: string | null;
  /** Platform override (tests). @defaultValue `process.platform` */
  readonly platform?: NodeJS.Platform;
  /** Home directory override (tests). @defaultValue `os.homedir()` */
  readonly home?: string;
  /** Override for `getNoindexWorktreesBase()` (tests). */
  readonly worktreesBase?: string;
  /** Override for `getCleoHome()` (tests). */
  readonly cleoHome?: string;
  /** Override for `getCleoWorktreesRoot()` (tests). */
  readonly legacyWorktreesRoot?: string;
  /** Override for `getCleoScratchRoot()` (tests). */
  readonly scratchRoot?: string;
  /** Additional directories to append to the audit. */
  readonly extraTargets?: readonly SpotlightPathTarget[];
  /** Clock override (tests). */
  readonly now?: () => number;
  /** Command runner override (tests). */
  readonly runCommand?: (
    cmd: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<SpotlightCommandOutcome>;
  /** Filesystem existence probe override (tests). */
  readonly exists?: (p: string) => boolean;
  /** Shallow sample file collector override (tests). */
  readonly sampleFiles?: (dir: string, limit: number) => string[];
  /** Directory listing override for `~/.local/share/cleo*` discovery (tests). */
  readonly listDir?: (dir: string) => string[];
}

// ---------------------------------------------------------------------------
// Target resolution
// ---------------------------------------------------------------------------

/** Options for {@link resolveSpotlightTargets}. */
export interface ResolveSpotlightTargetsOptions {
  readonly scope?: SpotlightAuditScope;
  readonly home?: string;
  readonly worktreesBase?: string;
  readonly cleoHome?: string;
  readonly legacyWorktreesRoot?: string;
  readonly scratchRoot?: string;
  readonly extraTargets?: readonly SpotlightPathTarget[];
  readonly listDir?: (dir: string) => string[];
}

/**
 * Resolve the deduplicated list of high-churn CLEO, agent, and dev-tool cache
 * paths to audit for Spotlight indexing.
 *
 * CLEO's own roots come from `@cleocode/paths` so `CLEO_HOME` and
 * `CLEO_WORKTREE_BASE` overrides are honoured. Also discovers every existing
 * `~/.local/share/cleo*` directory.
 *
 * @param opts - Optional scope and path overrides.
 * @returns Deduplicated list of targets in priority order.
 * @task T15350
 */
export function resolveSpotlightTargets(
  opts: ResolveSpotlightTargetsOptions = {},
): SpotlightPathTarget[] {
  const scope = opts.scope ?? 'all';
  const home = opts.home ?? homedir();
  const worktreesBase = opts.worktreesBase ?? getNoindexWorktreesBase();
  const cleoHome = opts.cleoHome ?? getCleoHome();
  const legacyWorktreesRoot = opts.legacyWorktreesRoot ?? getCleoWorktreesRoot();
  const scratchRoot = opts.scratchRoot ?? getCleoScratchRoot();
  const listDir =
    opts.listDir ??
    ((dir: string): string[] => {
      try {
        return readdirSync(dir);
      } catch {
        return [];
      }
    });

  const raw: SpotlightPathTarget[] = [
    {
      id: 'worktrees-root',
      label: 'CLEO worktree root',
      path: worktreesBase,
      group: 'cleo',
    },
    {
      id: 'cleo-home',
      label: 'CLEO home',
      path: cleoHome,
      group: 'cleo',
    },
    {
      id: 'legacy-worktrees',
      label: 'Legacy CLEO worktree root',
      path: legacyWorktreesRoot,
      group: 'cleo',
    },
  ];

  if (scope === 'all') {
    const localShare = join(home, '.local', 'share');
    const localShareCleo = listDir(localShare)
      .filter((entry) => entry === 'cleo' || entry.startsWith('cleo-'))
      .sort();
    for (const entry of localShareCleo) {
      raw.push({
        id: `local-share-${entry}`,
        label: `XDG CLEO data (${entry})`,
        path: join(localShare, entry),
        group: 'cleo',
      });
    }
    raw.push(
      {
        id: 'cleo-scratch',
        label: 'CLEO scratch root',
        path: scratchRoot,
        group: 'cleo',
      },
      {
        id: 'agentmbx',
        label: 'AgentMBX data',
        path: join(localShare, 'agentmbx'),
        group: 'agent',
      },
      {
        id: 'claude-home',
        label: 'Claude Code home',
        path: join(home, '.claude'),
        group: 'agent',
      },
      {
        id: 'codex-home',
        label: 'Codex home',
        path: join(home, '.codex'),
        group: 'agent',
      },
      {
        id: 'npm-cache',
        label: 'npm cache',
        path: join(home, '.npm'),
        group: 'dev-cache',
      },
      {
        id: 'cargo-home',
        label: 'Cargo home',
        path: join(home, '.cargo'),
        group: 'dev-cache',
      },
      {
        id: 'library-caches',
        label: 'macOS Library Caches',
        path: join(home, 'Library', 'Caches'),
        group: 'dev-cache',
      },
      {
        id: 'library-developer',
        label: 'Xcode / Developer caches',
        path: join(home, 'Library', 'Developer'),
        group: 'dev-cache',
      },
    );
  }

  if (opts.extraTargets) {
    raw.push(...opts.extraTargets);
  }

  const seen = new Set<string>();
  const out: SpotlightPathTarget[] = [];
  for (const target of raw) {
    const key = resolve(target.path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(target);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Parsers (pure)
// ---------------------------------------------------------------------------

const SPOTLIGHT_DAEMON_RE = /^(mds|mds_stores|mdworker_shared|mdworker)$/;

/**
 * Extract Spotlight daemon (`mds`, `mds_stores`, `mdworker_shared`, `mdworker`)
 * CPU and RSS metrics from `ps` output.
 *
 * Accepts either `ps -A -o pid=,pcpu=,rss=,comm=` (4 columns) or
 * `system-health.ts`'s `ps -A -o pid=,ppid=,pgid=,rss=,pcpu=,etime=,tty=,args=`
 * (8 columns).
 *
 * @param psOutput - Raw `ps` stdout.
 * @returns Per-process list (sorted by CPU then RSS descending) and aggregate totals.
 * @task T15350
 */
export function parseMdsProcesses(psOutput: string): {
  readonly processes: SpotlightMdsProcess[];
  readonly summary: SpotlightMdsSummary;
} {
  const processes: SpotlightMdsProcess[] = [];
  for (const line of psOutput.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;

    // 8-column format from system-health.ts:
    // pid ppid pgid rss(KiB) pcpu etime tty args...
    const wide = /^(\d+)\s+\d+\s+\d+\s+(\d+)\s+([\d.]+)\s+\S+\s+\S+\s+(.+)$/.exec(trimmed);
    if (wide) {
      const pid = Number(wide[1]);
      const rssBytes = Number(wide[2]) * 1024;
      const cpuPercent = Number(wide[3]);
      const cmdToken = (wide[4] as string).trim().split(/\s+/)[0] ?? '';
      const name = basename(cmdToken);
      if (SPOTLIGHT_DAEMON_RE.test(name)) {
        processes.push({
          pid,
          name,
          cpuPercent: Math.round(cpuPercent * 10) / 10,
          rssBytes,
          rssMib: Math.round(rssBytes / MIB),
        });
      }
      continue;
    }

    // 4-column format: pid pcpu rss(KiB) comm...
    const compact = /^(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/.exec(trimmed);
    if (compact) {
      const pid = Number(compact[1]);
      const cpuPercent = Number(compact[2]);
      const rssBytes = Number(compact[3]) * 1024;
      const name = basename((compact[4] as string).trim());
      if (SPOTLIGHT_DAEMON_RE.test(name)) {
        processes.push({
          pid,
          name,
          cpuPercent: Math.round(cpuPercent * 10) / 10,
          rssBytes,
          rssMib: Math.round(rssBytes / MIB),
        });
      }
    }
  }

  processes.sort((a, b) => b.cpuPercent - a.cpuPercent || b.rssBytes - a.rssBytes);
  const totalCpu = Math.round(processes.reduce((n, p) => n + p.cpuPercent, 0) * 10) / 10;
  const totalRssBytes = processes.reduce((n, p) => n + p.rssBytes, 0);
  return {
    processes,
    summary: {
      processCount: processes.length,
      totalCpuPercent: totalCpu,
      totalRssBytes,
      totalRssMib: Math.round(totalRssBytes / MIB),
    },
  };
}

/**
 * Count how many files in a batched `mdls <file1> <file2> …` stdout carry
 * genuine Spotlight index metadata.
 *
 * Unindexed files only emit `kMDItemFS*` attributes (synthesized from `stat()`).
 * Indexed files carry `kMDItemContentType` and/or `kMDItemDateAdded` when `mdls`
 * is invoked without `-name`.
 *
 * @param mdlsOutput - Raw stdout from `mdls <files...>`.
 * @returns Count of files with real Spotlight metadata (capped at `fileCount`).
 * @task T15350
 */
export function countMdlsIndexedSamples(mdlsOutput: string, fileCount: number): number {
  if (fileCount <= 0 || mdlsOutput.trim() === '') return 0;
  // Each file's `mdls` block emits `kMDItemContentType = "..."` at most once
  // when indexed and zero times when unindexed (without `-name`).
  let contentTypeHits = 0;
  let dateAddedHits = 0;
  for (const line of mdlsOutput.split('\n')) {
    if (/^kMDItemContentType\s*=\s*"[^"]+"/.test(line)) contentTypeHits++;
    else if (/^kMDItemDateAdded\s*=\s*\d{4}-/.test(line)) dateAddedHits++;
  }
  return Math.min(fileCount, Math.max(contentTypeHits, dateAddedHits));
}

/** Format a timeout in milliseconds as a concise seconds string (e.g. `2s`, `2.5s`, `20s`). */
function formatTimeoutSec(ms: number): string {
  const sec = Math.round((ms / 1000) * 10) / 10;
  return `${sec}s`;
}

/**
 * Human-readable count description for an indexed path.
 *
 * Shared across `buildSpotlightRemedy`, `checkSpotlightWorktreeRoots`,
 * `cleo doctor system`, and `cleo doctor spotlight` so an indexed path never
 * displays `"0 indexed"` and a timed-out path always reports either a scoped
 * lower bound or an explicit `"too large to count in Ns"`.
 *
 * @param opts - Count, timeout, scoped folder count, and `mdls` sample readings.
 * @returns Concise count summary suitable for findings and remedies.
 * @task T15350
 */
export function formatSpotlightCountSummary(opts: {
  readonly indexedCount: number | null;
  readonly countTimedOut: boolean;
  readonly countTimeoutMs: number;
  readonly scopedFolderCount: number | null;
  readonly mdlsIndexed: number;
  readonly mdlsSampled: number;
}): string {
  if (opts.indexedCount !== null && opts.indexedCount > 0) {
    return `${opts.indexedCount.toLocaleString('en-US')} indexed entries`;
  }
  const timeoutLabel = formatTimeoutSec(opts.countTimeoutMs);
  if (opts.countTimedOut) {
    if (opts.scopedFolderCount !== null && opts.scopedFolderCount > 0) {
      return `at least ${opts.scopedFolderCount.toLocaleString('en-US')} indexed folders (full count too large to count in ${timeoutLabel})`;
    }
    if (opts.mdlsIndexed > 0) {
      return `too large to count in ${timeoutLabel} (${opts.mdlsIndexed}/${opts.mdlsSampled} mdls samples indexed)`;
    }
    return `too large to count in ${timeoutLabel}`;
  }
  if (opts.mdlsIndexed > 0) {
    return `indexed, count unknown (${opts.mdlsIndexed}/${opts.mdlsSampled} mdls samples indexed)`;
  }
  return 'indexed, count unknown';
}

/**
 * Build exact, read-only remedy instructions for a Spotlight-indexed directory.
 *
 * Only called for verified `status === 'indexed'` paths — never for `unknown`
 * paths. Never suggests `.metadata_never_index` as a fix for user
 * subdirectories: macOS ignores it outside volume roots and never purges
 * already-indexed rows.
 *
 * @param target - Monitored path descriptor.
 * @param opts - Observed markers and measurement state.
 * @returns Structured read-only remedy for the owner.
 * @task T15350
 */
export function buildSpotlightRemedy(
  target: SpotlightPathTarget,
  opts: {
    readonly indexedCount: number | null;
    readonly countTimedOut: boolean;
    readonly countTimeoutMs?: number;
    readonly scopedFolderCount?: number | null;
    readonly mdlsIndexed?: number;
    readonly mdlsSampled?: number;
    readonly hasNoindexSuffix: boolean;
    readonly hasNeverIndexMarker: boolean;
  },
): SpotlightRemedy {
  const quoted = shellQuoteAlways(target.path);
  const needsHiddenPickerHint = target.path.includes('/.') || target.path.includes('/Library/');

  const caveats: string[] = [];
  if (opts.hasNeverIndexMarker) {
    caveats.push(
      '`.metadata_never_index` is present but ignored by macOS on user subdirectories (and does not purge existing index rows)',
    );
  }
  if (opts.hasNoindexSuffix) {
    caveats.push(
      'the `.noindex` suffix did not keep existing index entries out — add an explicit Spotlight Privacy exclusion and purge stale rows',
    );
  }

  const countText = formatSpotlightCountSummary({
    indexedCount: opts.indexedCount,
    countTimedOut: opts.countTimedOut,
    countTimeoutMs: opts.countTimeoutMs ?? DEFAULT_SPOTLIGHT_TIMEOUT_MS,
    scopedFolderCount: opts.scopedFolderCount ?? null,
    mdlsIndexed: opts.mdlsIndexed ?? 0,
    mdlsSampled: opts.mdlsSampled ?? 0,
  });

  const summary =
    caveats.length > 0
      ? `Exclude ${target.path} in Spotlight Privacy (${countText}; ${caveats.join('; ')}).`
      : `Exclude ${target.path} in Spotlight Privacy (${countText}).`;

  const privacySetting = needsHiddenPickerHint
    ? `System Settings > Spotlight > Search Privacy… (macOS 15+; earlier: Siri & Spotlight > Spotlight Privacy) -> click '+' -> press Cmd+Shift+G, paste ${target.path}, and click Choose.`
    : `System Settings > Spotlight > Search Privacy… (macOS 15+; earlier: Siri & Spotlight > Spotlight Privacy) -> click '+' and select ${target.path}.`;

  const verifyCommand = `mdfind -onlyin ${quoted} -count '${SPOTLIGHT_MDFIND_QUERY}'`;
  const commands: string[] = [
    `# 1. Add ${target.path} in System Settings > Spotlight > Search Privacy…`,
    '# 2. If stale index entries remain after ~30s, rebuild the volume index (owner sudo):',
    'sudo mdutil -E /',
    '# 3. Verify the Spotlight count drops to 0:',
    verifyCommand,
  ];

  return {
    summary,
    privacySetting,
    commands,
    verifyCommand,
    needsOwnerChoice: true,
    requiresManualOrSudo: true,
  };
}

// ---------------------------------------------------------------------------
// I/O helpers
// ---------------------------------------------------------------------------

async function defaultRunCommand(
  cmd: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<SpotlightCommandOutcome> {
  try {
    const { stdout } = await execFileAsync(cmd, [...args], {
      timeout: timeoutMs,
      maxBuffer: 4 * MIB,
      encoding: 'utf8',
    });
    return { stdout, timedOut: false };
  } catch (err) {
    const timedOut =
      err instanceof Error && 'killed' in err && (err as { killed?: boolean }).killed === true;
    return { stdout: null, timedOut };
  }
}

/**
 * Collect up to `limit` shallow non-hidden regular files inside `rootDir` for
 * fast `mdls` verification. Bounded in both depth and entries per directory so
 * huge trees never stall.
 */
function defaultSampleFiles(rootDir: string, limit: number): string[] {
  const out: string[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];

  while (queue.length > 0 && out.length < limit) {
    const current = queue.shift() as { dir: string; depth: number };
    let entries: string[];
    try {
      entries = readdirSync(current.dir);
    } catch {
      continue;
    }
    const bounded = entries
      .filter((name) => !name.startsWith('.'))
      .slice(0, MAX_SAMPLE_ENTRIES_PER_DIR);
    for (const name of bounded) {
      if (out.length >= limit) break;
      const full = join(current.dir, name);
      try {
        const st = statSync(full);
        if (st.isFile()) {
          out.push(full);
        } else if (st.isDirectory() && current.depth < MAX_SAMPLE_DEPTH) {
          queue.push({ dir: full, depth: current.depth + 1 });
        }
      } catch {
        // unreadable or raced away
      }
    }
  }
  return out;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

// ---------------------------------------------------------------------------
// Main audit
// ---------------------------------------------------------------------------

/**
 * Audit macOS Spotlight indexing across CLEO's high-churn paths, agent homes,
 * and dev-tool caches, together with `mds` / `mds_stores` / `mdworker_shared`
 * CPU and RSS.
 *
 * Read-only: never modifies Spotlight Privacy, never runs `mdutil`, and never
 * creates or edits files. On non-macOS platforms returns `supported: false`
 * without spawning any subprocess.
 *
 * @param opts - Scope, timeout, and injectable probes for testing.
 * @returns Structured audit report with per-path status, counts, mds metrics, and exact remedies.
 * @task T15350
 */
export async function auditSpotlight(
  opts: SpotlightAuditOptions = {},
): Promise<SpotlightAuditReport> {
  const platform = opts.platform ?? process.platform;
  const scope: SpotlightAuditScope = opts.scope ?? 'all';
  const now = opts.now ?? Date.now;
  const sampledAt = new Date(now()).toISOString();

  if (platform !== 'darwin') {
    return {
      supported: false,
      platform,
      reason: 'macOS Spotlight only',
      sampledAt,
      measurementMethod: SPOTLIGHT_MEASUREMENT_METHOD,
      query: SPOTLIGHT_MDFIND_QUERY,
      scope,
      readOnly: true,
      mdsProcesses: [],
      mdsSummary: { processCount: 0, totalCpuPercent: 0, totalRssBytes: 0, totalRssMib: 0 },
      paths: [],
      summary: {
        checked: 0,
        indexed: 0,
        clean: 0,
        missing: 0,
        unknown: 0,
        timedOut: 0,
        totalIndexedEntries: 0,
      },
      ok: true,
    };
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_SPOTLIGHT_TIMEOUT_MS;
  const runCommand = opts.runCommand ?? defaultRunCommand;
  const exists = opts.exists ?? existsSync;
  const sampleFiles = opts.sampleFiles ?? defaultSampleFiles;

  const targets = resolveSpotlightTargets({
    scope,
    ...(opts.home !== undefined && { home: opts.home }),
    ...(opts.worktreesBase !== undefined && { worktreesBase: opts.worktreesBase }),
    ...(opts.cleoHome !== undefined && { cleoHome: opts.cleoHome }),
    ...(opts.legacyWorktreesRoot !== undefined && {
      legacyWorktreesRoot: opts.legacyWorktreesRoot,
    }),
    ...(opts.scratchRoot !== undefined && { scratchRoot: opts.scratchRoot }),
    ...(opts.extraTargets !== undefined && { extraTargets: opts.extraTargets }),
    ...(opts.listDir !== undefined && { listDir: opts.listDir }),
  });

  const psPromise =
    opts.psOutput !== undefined
      ? Promise.resolve(opts.psOutput)
      : runCommand('ps', ['-A', '-o', 'pid=,pcpu=,rss=,comm='], 5_000).then((r) => r.stdout);

  const probeTarget = async (target: SpotlightPathTarget): Promise<SpotlightPathResult> => {
    const startMs = now();
    const hasNoindexSuffix = target.path.endsWith('.noindex');
    if (!exists(target.path)) {
      return {
        id: target.id,
        label: target.label,
        path: target.path,
        group: target.group,
        exists: false,
        status: 'missing',
        indexed: false,
        indexedCount: null,
        countTimedOut: false,
        countTimeoutMs: timeoutMs,
        scopedFolderCount: null,
        mdlsSampled: 0,
        mdlsIndexed: 0,
        hasNoindexSuffix,
        hasNeverIndexMarker: false,
        durationMs: Math.max(0, now() - startMs),
        remedy: null,
      };
    }

    const hasNeverIndexMarker = exists(join(target.path, '.metadata_never_index'));
    const samples = sampleFiles(target.path, MAX_MDLS_SAMPLES);

    const [mdfindOutcome, mdlsOutcome] = await Promise.all([
      runCommand('mdfind', ['-onlyin', target.path, '-count', SPOTLIGHT_MDFIND_QUERY], timeoutMs),
      samples.length > 0
        ? runCommand('mdls', samples, Math.min(timeoutMs, 5_000))
        : Promise.resolve<SpotlightCommandOutcome>({ stdout: '', timedOut: false }),
    ]);

    const parsedCount =
      mdfindOutcome.stdout !== null && /^\d+$/.test(mdfindOutcome.stdout.trim())
        ? Number.parseInt(mdfindOutcome.stdout.trim(), 10)
        : null;
    const mdlsIndexed =
      mdlsOutcome.stdout !== null ? countMdlsIndexedSamples(mdlsOutcome.stdout, samples.length) : 0;

    // When the full count times out on a large tree, run a fast scoped folder
    // query so callers get a real lower-bound count (e.g. indexed folders) or
    // an explicit "too large to count in Ns" message.
    let scopedFolderCount: number | null = null;
    if (mdfindOutcome.timedOut) {
      const scopedOutcome = await runCommand(
        'mdfind',
        ['-onlyin', target.path, '-count', SPOTLIGHT_SCOPED_FOLDER_QUERY],
        Math.min(timeoutMs, SCOPED_FALLBACK_MAX_TIMEOUT_MS),
      );
      if (scopedOutcome.stdout !== null && /^\d+$/.test(scopedOutcome.stdout.trim())) {
        scopedFolderCount = Number.parseInt(scopedOutcome.stdout.trim(), 10);
      }
    }

    let status: SpotlightPathStatus;
    if (
      (parsedCount !== null && parsedCount > 0) ||
      mdlsIndexed > 0 ||
      (scopedFolderCount !== null && scopedFolderCount > 0)
    ) {
      status = 'indexed';
    } else if (parsedCount === 0) {
      status = 'clean';
    } else {
      status = 'unknown';
    }

    const indexed = status === 'indexed';
    // When `mdls` proves indexing while `mdfind` returned 0 (unflushed query
    // index), report count as unknown (`null`) rather than a contradictory `0`.
    const indexedCount = indexed && parsedCount === 0 ? null : parsedCount;
    const remedy = indexed
      ? buildSpotlightRemedy(target, {
          indexedCount,
          countTimedOut: mdfindOutcome.timedOut,
          countTimeoutMs: timeoutMs,
          scopedFolderCount,
          mdlsIndexed,
          mdlsSampled: samples.length,
          hasNoindexSuffix,
          hasNeverIndexMarker,
        })
      : null;

    return {
      id: target.id,
      label: target.label,
      path: target.path,
      group: target.group,
      exists: true,
      status,
      indexed,
      indexedCount,
      countTimedOut: mdfindOutcome.timedOut,
      countTimeoutMs: timeoutMs,
      scopedFolderCount,
      mdlsSampled: samples.length,
      mdlsIndexed,
      hasNoindexSuffix,
      hasNeverIndexMarker,
      durationMs: Math.max(0, now() - startMs),
      remedy,
    };
  };

  const [psRaw, paths] = await Promise.all([
    psPromise,
    mapWithConcurrency(targets, PROBE_CONCURRENCY, probeTarget),
  ]);

  const { processes: mdsProcesses, summary: mdsSummary } = parseMdsProcesses(psRaw ?? '');

  let checked = 0;
  let indexed = 0;
  let clean = 0;
  let missing = 0;
  let unknown = 0;
  let timedOut = 0;
  let totalIndexedEntries = 0;

  const indexedWithCount = paths.filter((p) => p.indexedCount !== null && p.indexedCount > 0);
  const resolvedIndexed = indexedWithCount.map((p) => resolve(p.path));
  for (let i = 0; i < indexedWithCount.length; i++) {
    const entry = indexedWithCount[i] as SpotlightPathResult;
    const entryPath = resolvedIndexed[i] as string;
    const nestedUnderIndexed = resolvedIndexed.some(
      (other, j) => j !== i && entryPath.startsWith(`${other}/`),
    );
    if (!nestedUnderIndexed && entry.indexedCount !== null) {
      totalIndexedEntries += entry.indexedCount;
    }
  }

  for (const p of paths) {
    if (p.exists) checked++;
    if (p.status === 'indexed') indexed++;
    else if (p.status === 'clean') clean++;
    else if (p.status === 'missing') missing++;
    else unknown++;
    if (p.countTimedOut) timedOut++;
  }

  return {
    supported: true,
    platform,
    sampledAt,
    measurementMethod: SPOTLIGHT_MEASUREMENT_METHOD,
    query: SPOTLIGHT_MDFIND_QUERY,
    scope,
    readOnly: true,
    mdsProcesses,
    mdsSummary,
    paths,
    summary: {
      checked,
      indexed,
      clean,
      missing,
      unknown,
      timedOut,
      totalIndexedEntries,
    },
    ok: indexed === 0 && unknown === 0,
  };
}

/**
 * Compact `cleo doctor` health check for Spotlight indexing on CLEO's primary
 * worktree and home roots (`~/Worktrees.noindex`, `<cleoHome>`, legacy
 * `<cleoHome>/worktrees`).
 *
 * Uses a short 2s timeout with `mdls` sample verification so `cleo doctor`
 * stays fast even when a root holds hundreds of thousands of indexed files.
 *
 * @param opts - Optional overrides for testing.
 * @returns Standard `CheckResult` for `cleo doctor`.
 * @task T15350
 */
export async function checkSpotlightWorktreeRoots(
  opts: SpotlightAuditOptions = {},
): Promise<CheckResult> {
  const report = await auditSpotlight({
    scope: 'cleo-roots',
    timeoutMs: 2_000,
    ...opts,
  });

  if (!report.supported) {
    return {
      id: 'spotlight_worktree_indexing',
      category: 'system',
      status: 'passed',
      message: 'Spotlight indexing check not applicable on this platform',
      details: { supported: false, platform: report.platform },
      fix: null,
    };
  }

  const indexedPaths = report.paths.filter((p) => p.indexed);
  if (indexedPaths.length === 0) {
    const unknownPaths = report.paths.filter((p) => p.status === 'unknown');
    if (unknownPaths.length > 0) {
      const unknownSummary = unknownPaths
        .map((p) =>
          p.countTimedOut
            ? `${p.path} (too large to count in ${formatTimeoutSec(p.countTimeoutMs)})`
            : `${p.path} (probe failed)`,
        )
        .join(', ');
      return {
        id: 'spotlight_worktree_indexing',
        category: 'system',
        status: 'info',
        message:
          `Spotlight indexing status unknown for ${unknownSummary} ` +
          '(run `cleo doctor spotlight` for a full audit)',
        details: {
          incomplete: true,
          measurementMethod: report.measurementMethod,
          mdsSummary: report.mdsSummary,
          paths: unknownPaths.map((p) => ({
            id: p.id,
            path: p.path,
            status: p.status,
            countTimedOut: p.countTimedOut,
            countTimeoutMs: p.countTimeoutMs,
          })),
        },
        fix: 'cleo doctor spotlight',
      };
    }

    return {
      id: 'spotlight_worktree_indexing',
      category: 'system',
      status: 'passed',
      message:
        `Spotlight is not indexing CLEO worktree/home roots (${report.summary.clean} clean; ` +
        `mds ${report.mdsSummary.totalCpuPercent}% CPU, ${report.mdsSummary.totalRssMib} MiB RSS)`,
      details: {
        supported: true,
        measurementMethod: report.measurementMethod,
        mdsSummary: report.mdsSummary,
        paths: report.paths.map((p) => ({
          id: p.id,
          path: p.path,
          status: p.status,
          indexedCount: p.indexedCount,
        })),
      },
      fix: null,
    };
  }

  const summaryParts = indexedPaths.map((p) => `${p.path} (${formatSpotlightCountSummary(p)})`);
  const firstRemedy = indexedPaths[0]?.remedy;

  return {
    id: 'spotlight_worktree_indexing',
    category: 'system',
    status: 'warning',
    message:
      `Spotlight is indexing ${indexedPaths.length} CLEO root(s): ${summaryParts.join('; ')} ` +
      `(mds ${report.mdsSummary.totalCpuPercent}% CPU, ${report.mdsSummary.totalRssMib} MiB RSS)`,
    details: {
      supported: true,
      measurementMethod: report.measurementMethod,
      mdsSummary: report.mdsSummary,
      indexedPaths: indexedPaths.map((p) => ({
        id: p.id,
        label: p.label,
        path: p.path,
        indexedCount: p.indexedCount,
        countTimedOut: p.countTimedOut,
        countTimeoutMs: p.countTimeoutMs,
        scopedFolderCount: p.scopedFolderCount,
        mdlsIndexed: p.mdlsIndexed,
        mdlsSampled: p.mdlsSampled,
        hasNoindexSuffix: p.hasNoindexSuffix,
        hasNeverIndexMarker: p.hasNeverIndexMarker,
        remedy: p.remedy,
      })),
    },
    fix: firstRemedy
      ? `${firstRemedy.privacySetting} If stale rows remain: sudo mdutil -E /. Full audit: cleo doctor spotlight`
      : 'Run `cleo doctor spotlight` for exact Spotlight Privacy remedies',
  };
}
