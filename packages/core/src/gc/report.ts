/**
 * `cleo gc --report`: one read-only envelope for what a dev machine is
 * holding — disk, RAM and stale state — with the owner of each item and the
 * safe remedy for it, dry run first (T15067).
 *
 * It composes the read-only sources CLEO already has instead of measuring
 * anything twice:
 * - disk: the newest worktree census record (`cleo hygiene census`), the
 *   CLEO temp directories under the system temp roots, the pnpm store, the
 *   harness transcripts and the large folders in agent scratchpads
 *   ({@link collectScratch});
 * - RAM: `cleo doctor system`'s agent sessions (process trees, idle signals)
 *   and its MCP fan-out findings, each session attributed to the task whose
 *   worktree it runs in;
 * - stale: sessions `cleo session end --stale` would end (its dry run), and
 *   census worktrees whose task is done or cancelled.
 *
 * Two halves, so the analysis is testable on a fixture machine state:
 * {@link collectGcReport} reads the machine (bounded by a wall-clock budget;
 * every size it could not finish is marked partial) and {@link buildGcReport}
 * is pure. Nothing here deletes or signals; the only write is the
 * per-directory size cache ({@link cachedSizeReader}).
 *
 * @task T15067
 * @epic T15061
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import type { SessionEndStaleResult } from '@cleocode/contracts';
import type { SystemHealthReport } from '../doctor/system-health.js';
import type { CensusRecord } from '../hygiene/census.js';
import { CLEO_TEMP_PREFIXES } from './cleanup.js';
import type { ScratchEntry, ScratchReport, ScratchSizes } from './scratch.js';

/** Default wall-clock budget of {@link collectGcReport}, in ms. */
export const GC_REPORT_BUDGET_MS = 20_000;

/** Default idle age a session must pass before the report calls it stale. */
export const GC_REPORT_STALE_AGE = '24h';

/** At most this many items per section; the rest are counted in `omitted`. */
export const GC_REPORT_MAX_ITEMS = 200;

/** A walked size is reused for this long while its directory's mtime is unchanged. */
export const GC_SIZE_CACHE_TTL_MS = 10 * 60 * 1000;

/** The fix for one report item: always a read-only command first. */
export interface GcReportRemedy {
  /** Read-only command that shows exactly what the fix would touch. */
  readonly dryRun: string;
  /** The command that applies the fix, or `null` when no CLEO command does it safely. */
  readonly apply: string | null;
  /** What the fix does, what it keeps, and what it costs. */
  readonly note: string;
}

/** One thing the machine is holding, with its owner and its remedy. */
export interface GcReportItem {
  /** Stable id, e.g. `worktrees:<projectHash>` or `session:<pid>`. */
  readonly id: string;
  /** Who owns it: a project, a task, an agent session, a tool. */
  readonly owner: string;
  /**
   * Bytes it holds (disk) or resident memory (RAM); `null` when not measured.
   * For an agent scratch folder: only what deleting it frees now (T16368).
   */
  readonly bytes: number | null;
  /** True when `bytes` is a lower bound (the budget ran out while measuring). */
  readonly partial: boolean;
  /**
   * Seconds since `bytes` was measured: 0 when walked by this call, more when
   * read from the size cache or the census record; `null` for live readings.
   */
  readonly sizeAgeSec: number | null;
  /** How many directories, processes or sessions it groups. */
  readonly count: number;
  /** One line for the owner. */
  readonly detail: string;
  readonly remedy: GcReportRemedy;
  /** True when the remedy stops work or may delete data: ask the owner first. */
  readonly needsOwnerChoice: boolean;
  /** An agent scratch folder's sizes, state and unsaved work (T16368). */
  readonly scratch?: ScratchEntry;
}

/** One report section. */
export interface GcReportSection {
  /**
   * Bytes the section accounts for. Disk: the items' sum. RAM: each pid once
   * (MCP servers inside a session tree are not added again). Stale: repeats
   * bytes already counted under disk.
   */
  readonly totalBytes: number;
  /** Largest first. */
  readonly items: readonly GcReportItem[];
  /** Items left out past {@link GC_REPORT_MAX_ITEMS}. */
  readonly omitted: number;
}

/** Whether a source was read. A missing item means "none" only when its source is `ok`. */
export interface GcReportCoverage {
  readonly section: 'disk' | 'ram' | 'stale';
  readonly source: string;
  readonly status: 'ok' | 'partial' | 'skipped';
  readonly reason?: string;
}

/** The `cleo gc --report` result. */
export interface GcReport {
  /** Always true: the report never deletes or signals; it writes only its own size cache. */
  readonly readOnly: true;
  readonly generatedAt: string;
  /** The wall-clock budget the collection ran under, in ms. */
  readonly budgetMs: number;
  readonly disk: GcReportSection;
  readonly ram: GcReportSection;
  readonly stale: GcReportSection;
  /** Every agent scratch folder read, small ones included; `null` when they could not be (T16368). */
  readonly scratch: GcScratchSummary | null;
  readonly coverage: readonly GcReportCoverage[];
}

/** All agent scratch folders together: shared blocks count once. */
export interface GcScratchSummary extends ScratchSizes {
  /**
   * Local snapshots that hold data; deleted files they hold free only when they expire.
   * `null` when they could not be read.
   */
  readonly snapshots: readonly string[] | null;
}

/** One CLEO temp directory found under a temp root. */
export interface GcTempEntry {
  readonly name: string;
  /** Apparent bytes, a lower bound when `partial`. */
  readonly bytes: number;
  readonly partial: boolean;
  /** Seconds since `bytes` was measured (0: this call; more: from the size cache). */
  readonly sizeAgeSec: number;
  readonly mtimeMs: number;
}

/** One measured apparent size. */
export interface GcMeasuredSize {
  readonly bytes: number;
  /** True when the walk stopped at the deadline: `bytes` is a lower bound. */
  readonly partial: boolean;
  /** Seconds since it was measured (0: just now; more: from the size cache). */
  readonly ageSec: number;
}

/** Measures one directory's apparent size before `deadline` (ms epoch). */
export type GcSizeReader = (path: string, deadline: number) => GcMeasuredSize;

/** The CLEO temp directories under one temp root. */
export interface GcTempRoot {
  /** Canonical path of the root. */
  readonly root: string;
  /** True when `cleo gc temp` scans this root (it scans `os.tmpdir()` only). */
  readonly scannedByGcTemp: boolean;
  readonly entries: readonly GcTempEntry[];
}

/** A cache directory measured by the collector. */
export interface GcCacheInput {
  readonly id: string;
  readonly owner: string;
  readonly path: string;
  readonly bytes: number;
  readonly partial: boolean;
  readonly sizeAgeSec: number;
  readonly remedy: GcReportRemedy;
}

/** The machine state {@link buildGcReport} reads: everything is plain data, so tests pass a fixture. */
export interface GcMachineState {
  readonly now: number;
  readonly budgetMs: number;
  /** The machine's worktree root (task attribution of agent sessions). */
  readonly worktreesRoot: string;
  /** The newest census record, or `null` when none was written yet. */
  readonly census: CensusRecord | null;
  readonly tempRoots: readonly GcTempRoot[];
  readonly caches: readonly GcCacheInput[];
  /** `cleo doctor system`'s report, or `null` when it could not run. */
  readonly system: SystemHealthReport | null;
  /** The dry run of `cleo session end --stale <staleAge>`, or `null` without a project store. */
  readonly staleSessions: SessionEndStaleResult | null;
  readonly staleAge: string;
  /** The agent scratch folders, or `null`/absent when they were not read. */
  readonly scratch?: ScratchReport | null;
  /** Sources the collector could not read, with why. */
  readonly skipped: readonly GcReportCoverage[];
}

const MIB = 1024 * 1024;

function size(bytes: number): string {
  return bytes >= 1024 * MIB
    ? `${(bytes / (1024 * MIB)).toFixed(1)} GiB`
    : `${(bytes / MIB).toFixed(1)} MiB`;
}

function hours(ms: number): string {
  return `${Math.round((ms / 3_600_000) * 10) / 10}h`;
}

function section(items: GcReportItem[], totalBytes?: number): GcReportSection {
  const sorted = [...items].sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1));
  return {
    totalBytes: totalBytes ?? items.reduce((n, i) => n + (i.bytes ?? 0), 0),
    items: sorted.slice(0, GC_REPORT_MAX_ITEMS),
    omitted: Math.max(0, sorted.length - GC_REPORT_MAX_ITEMS),
  };
}

/** The group a temp directory belongs to: its registered prefix, else its name minus mkdtemp's suffix. */
function tempGroup(name: string): { prefix: string; registered: boolean } {
  const known = CLEO_TEMP_PREFIXES.find((p) => name.startsWith(p));
  if (known !== undefined) return { prefix: known, registered: true };
  const dash = name.lastIndexOf('-');
  return { prefix: dash > 0 ? name.slice(0, dash + 1) : name, registered: false };
}

/**
 * The task a working directory belongs to, when it sits in a CLEO worktree
 * (`<worktreesRoot>/<projectHash>/<taskId>/...`).
 *
 * @param cwd - The process's working directory.
 * @param worktreesRoot - The machine's worktree root.
 * @returns The task id, or `null` outside the worktree root.
 */
export function taskOfCwd(cwd: string | null, worktreesRoot: string): string | null {
  if (cwd === null) return null;
  const rel = relative(worktreesRoot, cwd);
  if (rel === '' || rel.startsWith('..')) return null;
  return rel.split(sep)[1] ?? null;
}

/** One line on a scratch folder: what deleting it frees first, the `du` size last. */
function scratchDetail(f: ScratchEntry, snapshots: readonly string[] | null): string {
  let held = 'shared with a file elsewhere';
  if (snapshots === null)
    held = 'held by a file elsewhere or by a local snapshot (the snapshots could not be read)';
  else if (snapshots.length > 0)
    held = `held by a local snapshot (${snapshots.join(', ')}) or by a file elsewhere`;
  const parts = [
    f.freesNow === null
      ? 'what deleting it frees is unknown on this system'
      : `frees now ${size(f.freesNow)}; shared between copies here ${size(f.sharedHere ?? 0)}; ${held} ${size(f.heldElsewhere ?? 0)}`,
    `${size(f.duBytes)} by du, which counts every copy in full`,
    `${f.state}: ${f.reason}`,
  ];
  if (f.stores.count > 0)
    parts.push(`${f.stores.count} store copies, ${size(f.stores.bytes)} by du`);
  if (f.keyFiles.count > 0)
    parts.push(`contains ${f.keyFiles.count} key or login files: ${f.keyFiles.names.join(', ')}`);
  if (f.checkouts > 0)
    parts.push(
      `${f.checkouts} git checkouts, ${f.unsaved.count} with work found nowhere else, ${f.unsaved.unchecked} not checked (treat as unsaved)`,
    );
  if (f.unreadable > 0) parts.push(`${f.unreadable} entries could not be read`);
  return parts.join('; ');
}

function diskItems(s: GcMachineState): GcReportItem[] {
  const items: GcReportItem[] = [];
  const census = s.census;
  if (census !== null) {
    const censusAge = Math.max(
      0,
      Math.round((s.now - Date.parse(census.finishedAt ?? census.startedAt)) / 1000),
    );
    const age = `census of ${census.finishedAt ?? census.startedAt}${census.partial ? ' (partial)' : ''}`;
    for (const p of census.projects ?? []) {
      items.push({
        id: `worktrees:${p.projectHash}`,
        owner: p.project ?? `unregistered worktree folder ${p.projectHash}`,
        bytes: p.apparentBytes,
        partial: census.partial,
        sizeAgeSec: censusAge,
        count: p.worktrees,
        detail: `${p.worktrees} worktrees, ${size(p.apparentBytes)} (${age})`,
        remedy:
          p.project === null
            ? {
                dryRun: 'cleo hygiene census --report --all-projects',
                apply: null,
                note: 'No registered project owns this folder, so no CLEO command removes it: inspect it before removing anything by hand.',
              }
            : {
                dryRun: 'cleo hygiene census --report',
                apply: 'cleo hygiene census --apply',
                note: `Run inside ${p.project}. Removes only that project's terminal worktrees the disposal proof shows redundant; dirty or unpushed ones are kept.`,
              },
        needsOwnerChoice: false,
      });
    }
    if (census.pnpmStore) {
      items.push({
        id: 'cache:pnpm-store',
        owner: 'pnpm content-addressable store',
        bytes: census.pnpmStore.apparentBytes,
        partial: census.partial,
        sizeAgeSec: censusAge,
        count: 1,
        detail: `${census.pnpmStore.path}, ${size(census.pnpmStore.apparentBytes)} (${age})`,
        remedy: {
          dryRun: 'pnpm store status',
          apply: 'pnpm store prune',
          note: 'Removes packages no project references; the next install re-downloads anything still needed.',
        },
        needsOwnerChoice: false,
      });
    }
  }
  for (const root of s.tempRoots) {
    const groups = new Map<string, { registered: boolean; entries: GcTempEntry[] }>();
    for (const e of root.entries) {
      const g = tempGroup(e.name);
      const cur = groups.get(g.prefix) ?? { registered: g.registered, entries: [] };
      cur.entries.push(e);
      groups.set(g.prefix, cur);
    }
    for (const [prefix, g] of groups) {
      const bytes = g.entries.reduce((n, e) => n + e.bytes, 0);
      const oldest = Math.min(...g.entries.map((e) => e.mtimeMs));
      const removable = g.registered && root.scannedByGcTemp;
      items.push({
        id: `tmp:${join(root.root, prefix)}`,
        owner: `CLEO temp dirs ${prefix}*`,
        bytes,
        partial: g.entries.some((e) => e.partial),
        sizeAgeSec: Math.max(...g.entries.map((e) => e.sizeAgeSec)),
        count: g.entries.length,
        detail: `${g.entries.length} dirs in ${root.root}, ${size(bytes)}, oldest ${hours(s.now - oldest)} old`,
        remedy: removable
          ? {
              dryRun: 'cleo gc temp --dry-run',
              apply: 'cleo gc temp',
              note: 'Removes CLEO temp dirs older than 2 hours; younger ones may belong to a running process and are kept.',
            }
          : {
              dryRun: `ls -d ${join(root.root, prefix)}*`,
              apply: null,
              note: g.registered
                ? `cleo gc temp scans only ${tmpdir()}, not ${root.root}: no CLEO command removes these yet.` // scratch-allowed: names the temp root gc temp scans
                : `${prefix} is not in CLEO_TEMP_PREFIXES (packages/core/src/gc/cleanup.ts), so cleo gc temp never removes it: register the prefix, or remove the dirs by hand once no process uses them.`,
            },
        needsOwnerChoice: !removable,
      });
    }
  }
  for (const f of s.scratch?.folders ?? []) {
    items.push({
      id: `scratch:${f.path}`,
      owner: `agent scratch ${f.helper} of session ${f.session}`,
      bytes: f.freesNow,
      partial: f.partial,
      sizeAgeSec: 0,
      count: 1,
      detail: `${f.path}, last change ${f.newestMs === 0 ? 'unknown' : `${hours(s.now - f.newestMs)} ago`}: ${scratchDetail(f, s.scratch?.snapshots ?? null)}`,
      remedy: {
        dryRun: 'cleo gc --report --budget-ms 300000',
        apply: null,
        note: 'No CLEO command removes agent scratch. Ask its maker first. Never remove a live or unknown folder, one with work found nowhere else, the only copy of a store, or evidence an open task names.',
      },
      needsOwnerChoice: true,
      scratch: f,
    });
  }
  for (const c of s.caches) {
    items.push({
      id: c.id,
      owner: c.owner,
      bytes: c.bytes,
      partial: c.partial,
      sizeAgeSec: c.sizeAgeSec,
      count: 1,
      detail: `${c.path}, ${size(c.bytes)}${c.partial ? ' (at least)' : ''}`,
      remedy: c.remedy,
      needsOwnerChoice: false,
    });
  }
  return items;
}

function ramItems(s: GcMachineState): GcReportItem[] {
  if (s.system === null) return [];
  const items: GcReportItem[] = [];
  for (const m of s.system.sessions) {
    const task = taskOfCwd(m.cwd, s.worktreesRoot);
    const idle =
      m.signals.ttySilentSec === null
        ? 'no tty'
        : `tty silent ${hours(m.signals.ttySilentSec * 1000)}`;
    items.push({
      id: `session:${m.pid}`,
      owner: `${m.harness} pid ${m.pid}${task ? ` task ${task}` : ''} in ${m.project ?? m.cwd ?? 'unknown dir'}`,
      bytes: m.rssMib * MIB,
      partial: false,
      sizeAgeSec: null,
      count: 1,
      detail: `up ${hours(m.elapsedSec * 1000)}, ${idle}, ${m.signals.activeChildren} active children${m.quiet ? ', quiet' : ''}`,
      remedy: {
        dryRun: 'cleo doctor system',
        apply: m.quiet ? `kill -TERM ${m.pid}` : null,
        note: m.quiet
          ? 'Quiet is not dead: it may wait on a plan, a reviewer or the owner. Ask the owner before stopping it; its MCP servers exit with it.'
          : 'Active: leave it running.',
      },
      needsOwnerChoice: m.quiet,
    });
  }
  for (const f of s.system.findings) {
    if (f.category !== 'mcp-fanout') continue;
    const processes = f.evidence.processes;
    items.push({
      id: f.id,
      owner: `MCP server ${String(f.evidence.server)}`,
      bytes: f.impactBytes,
      partial: false,
      sizeAgeSec: null,
      count: typeof processes === 'number' ? processes : 0,
      detail: f.title,
      remedy: {
        dryRun: 'claude mcp list',
        apply: f.remedy?.command ?? null,
        note: f.remedy?.description ?? 'See cleo doctor system.',
      },
      needsOwnerChoice: f.needsOwnerChoice,
    });
  }
  return items;
}

/**
 * Resident memory of the RAM section, each pid counted once: session trees
 * already contain the MCP servers they started, so only MCP RSS outside every
 * session tree is added on top.
 */
function ramTotalBytes(s: GcMachineState): number {
  if (s.system === null) return 0;
  let total = s.system.sessions.reduce((n, m) => n + m.rssMib * MIB, 0);
  for (const f of s.system.findings) {
    if (f.category !== 'mcp-fanout') continue;
    const outside = f.evidence.outsideSessionsRssMib;
    if (typeof outside === 'number') total += outside * MIB;
    else if (f.impactBytes !== null) total += f.impactBytes;
  }
  return total;
}

const DONE_STATUSES = new Set(['done', 'cancelled', 'archived']);

function staleItems(s: GcMachineState): GcReportItem[] {
  const items: GcReportItem[] = [];
  const st = s.staleSessions;
  if (st !== null && st.ended.length > 0) {
    items.push({
      id: 'stale-sessions',
      owner: 'CLEO sessions',
      bytes: null,
      partial: false,
      sizeAgeSec: null,
      count: st.ended.length,
      detail:
        `${st.ended.length} active sessions idle past ${st.stale} with no live claim, agent or harness` +
        ` (${st.excluded.length} idle but kept): ${st.ended.slice(0, 20).join(', ')}` +
        (st.ended.length > 20 ? ', …' : ''),
      remedy: {
        dryRun: `cleo session end --stale ${s.staleAge} --dry-run`,
        apply: `cleo session end --stale ${s.staleAge} --apply`,
        note: 'Ends the sessions (records kept, one backup for the batch) and releases their claims; worktree locks with unsaved work stay.',
      },
      needsOwnerChoice: false,
    });
  }
  const census = s.census;
  const censusAge =
    census === null
      ? null
      : Math.max(0, Math.round((s.now - Date.parse(census.finishedAt ?? census.startedAt)) / 1000));
  for (const r of census?.rows ?? []) {
    if (!r.taskStatus || !DONE_STATUSES.has(r.taskStatus) || r.removed) continue;
    const redundant = r.category === 'redundant';
    items.push({
      id: `done-worktree:${r.path}`,
      owner: `task ${r.taskId ?? '?'} (${r.taskStatus}) in ${r.project ?? r.projectHash}`,
      bytes: r.apparentBytes,
      partial: census?.partial ?? false,
      sizeAgeSec: censusAge,
      count: 1,
      detail: `${r.path}, ${size(r.apparentBytes)}, ${r.category}${r.keepReason ? `: ${r.keepReason}` : ''}`,
      remedy: {
        dryRun: 'cleo worktree prune --orphaned --dry-run',
        apply: redundant ? 'cleo worktree prune --orphaned --yes' : null,
        note: redundant
          ? `Run inside ${r.project ?? 'its project'}. The disposal proof shows nothing is lost; the branch is kept.`
          : 'Not proven redundant (dirty, unpushed or unknown): no CLEO command removes it until its work is saved.',
      },
      needsOwnerChoice: !redundant,
    });
  }
  return items;
}

/**
 * Build the report from a machine state. Pure: no I/O.
 *
 * @param s - The machine state ({@link collectGcReport} reads it; tests pass a fixture).
 * @returns The read-only report.
 * @task T15067
 */
export function buildGcReport(s: GcMachineState): GcReport {
  const coverage: GcReportCoverage[] = [...s.skipped];
  if (s.census !== null)
    coverage.push({
      section: 'disk',
      source: 'worktree census',
      status: s.census.partial ? 'partial' : 'ok',
      reason: `record of ${s.census.finishedAt ?? s.census.startedAt}; refresh with cleo hygiene census --report`,
    });
  const tempPartial = s.tempRoots.some((r) => r.entries.some((e) => e.partial));
  coverage.push({ section: 'disk', source: 'temp dirs', status: tempPartial ? 'partial' : 'ok' });
  if (s.scratch)
    coverage.push({
      section: 'disk',
      source: 'agent scratch',
      status: s.scratch.partial ? 'partial' : 'ok',
      ...(s.scratch.partial
        ? {
            reason: `out of time: sizes are lower bounds and ${s.scratch.notReached} folders were not reached; allow more with --budget-ms`,
          }
        : {}),
    });
  if (s.system !== null)
    coverage.push({ section: 'ram', source: 'cleo doctor system', status: 'ok' });
  if (s.staleSessions !== null)
    coverage.push({
      section: 'stale',
      source: `session end --stale ${s.staleAge} (dry run)`,
      status: 'ok',
    });
  return {
    readOnly: true,
    generatedAt: new Date(s.now).toISOString(),
    budgetMs: s.budgetMs,
    disk: section(diskItems(s)),
    ram: section(ramItems(s), ramTotalBytes(s)),
    stale: section(staleItems(s)),
    scratch: s.scratch ? { ...s.scratch.total, snapshots: s.scratch.snapshots } : null,
    coverage,
  };
}

/**
 * The CLEO temp directories (`cleo-*`) under each root, sized until `deadline`.
 *
 * @param roots - Temp roots to scan; duplicates (by real path) are read once.
 * @param deadline - Wall-clock bound (ms epoch); sizes past it are lower bounds.
 * @param measure - Size reader (the cached, bounded census walk in production).
 * @returns One entry per distinct root that exists.
 * @task T15067
 */
export function scanTempRoots(
  roots: readonly string[],
  deadline: number,
  measure: GcSizeReader,
): GcTempRoot[] {
  const gcTempRoot = canonical(tmpdir()); // scratch-allowed: compares against the temp root gc temp scans
  const seen = new Set<string>();
  const out: GcTempRoot[] = [];
  for (const raw of roots) {
    const root = canonical(raw);
    if (seen.has(root) || !existsSync(root)) continue;
    seen.add(root);
    const entries: GcTempEntry[] = [];
    let names: string[];
    try {
      names = readdirSync(root).filter((n) => n.startsWith('cleo-'));
    } catch {
      continue;
    }
    for (const name of names) {
      const path = join(root, name);
      try {
        const st = statSync(path);
        if (!st.isDirectory()) continue;
        const m = measure(path, deadline);
        entries.push({
          name,
          bytes: m.bytes,
          partial: m.partial,
          sizeAgeSec: m.ageSec,
          mtimeMs: st.mtimeMs,
        });
      } catch {
        // vanished
      }
    }
    out.push({ root, scannedByGcTemp: root === gcTempRoot, entries });
  }
  return out;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** One size-cache record. */
interface SizeCacheEntry {
  /** The directory's mtime when it was measured. */
  mtimeMs: number;
  bytes: number;
  /** Epoch ms of the measurement. */
  measuredAt: number;
}

/** A size reader backed by a cache file, and the call that persists it. */
export interface CachedSizeReader {
  readonly read: GcSizeReader;
  /** Write the cache when it changed (atomic tmp + rename); never throws. */
  save(): void;
}

/**
 * Wrap a bounded size walk in a per-directory cache: a complete measurement is
 * reused while the directory's mtime is unchanged and it is younger than
 * `ttlMs`; anything else is walked again. Partial walks are never cached. The
 * cache file is the only thing `cleo gc --report` writes.
 *
 * @param cachePath - JSON cache file.
 * @param walk - The bounded walk (`apparentBytes`).
 * @param now - Clock, epoch ms.
 * @param ttlMs - Reuse window; default {@link GC_SIZE_CACHE_TTL_MS}.
 * @returns The reader and its save call.
 * @task T15067
 */
export function cachedSizeReader(
  cachePath: string,
  walk: (path: string, deadline: number) => number,
  now: number,
  ttlMs: number = GC_SIZE_CACHE_TTL_MS,
): CachedSizeReader {
  let cache: Record<string, SizeCacheEntry> = {};
  try {
    cache = JSON.parse(readFileSync(cachePath, 'utf-8')) as Record<string, SizeCacheEntry>;
  } catch {
    cache = {};
  }
  let dirty = false;
  const read: GcSizeReader = (path, deadline) => {
    let mtimeMs: number;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      return { bytes: 0, partial: false, ageSec: 0 };
    }
    const hit = cache[path];
    if (hit && hit.mtimeMs === mtimeMs && now - hit.measuredAt < ttlMs) {
      return {
        bytes: hit.bytes,
        partial: false,
        ageSec: Math.round((now - hit.measuredAt) / 1000),
      };
    }
    if (Date.now() > deadline) return { bytes: 0, partial: true, ageSec: 0 };
    const bytes = walk(path, deadline);
    const partial = Date.now() > deadline;
    if (!partial) {
      cache[path] = { mtimeMs, bytes, measuredAt: now };
      dirty = true;
    }
    return { bytes, partial, ageSec: 0 };
  };
  const save = (): void => {
    if (!dirty) return;
    const fresh = Object.fromEntries(
      Object.entries(cache).filter(([, e]) => now - e.measuredAt < ttlMs),
    );
    try {
      mkdirSync(dirname(cachePath), { recursive: true });
      const tmp = `${cachePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(fresh));
      renameSync(tmp, cachePath);
    } catch {
      // a cache that cannot be written only costs the next call a walk
    }
  };
  return { read, save };
}

/** Options of {@link collectGcReport}. Everything past `budgetMs` is a test seam. */
export interface CollectGcReportOptions {
  /** The current project, or `null` outside one (the stale-session source is then skipped). */
  readonly projectRoot: string | null;
  /** Idle age for stale sessions (`24h`, `7d`); default {@link GC_REPORT_STALE_AGE}. */
  readonly staleAge?: string;
  /** Wall-clock budget in ms; default {@link GC_REPORT_BUDGET_MS}. */
  readonly budgetMs?: number;
  /** Temp roots to scan; default `os.tmpdir()` and `/tmp`. */
  readonly tempRoots?: readonly string[];
  /** Transcript directory; default `~/.claude/projects`. */
  readonly transcriptsDir?: string;
  /** Census record directory; default the machine's. */
  readonly censusDir?: string;
  /** Size cache file; default `<cleoHome>/gc/report-sizes.json`. */
  readonly sizeCachePath?: string;
  /** Worktree root; default the machine's. */
  readonly worktreesRoot?: string;
  /** Agent scratchpads to read; default every Claude Code scratchpad of this user. */
  readonly scratchPads?: readonly string[];
  /** RAM source; default `cleo doctor system`'s snapshot and assessment. */
  readonly readSystem?: () => Promise<SystemHealthReport>;
}

/**
 * Read the machine and build the report. Bounded: one `cleo doctor system`
 * snapshot, the newest census record (never a new census), a
 * `session end --stale` dry run, and size walks that stop at the budget and
 * mark what they did not finish. Sizes are cached per directory (see
 * {@link cachedSizeReader}); that cache is the only file it writes.
 *
 * @param opts - See {@link CollectGcReportOptions}.
 * @returns The report.
 * @task T15067
 */
export async function collectGcReport(opts: CollectGcReportOptions): Promise<GcReport> {
  const started = Date.now();
  const budgetMs = opts.budgetMs ?? GC_REPORT_BUDGET_MS;
  const deadline = started + budgetMs;
  const staleAge = opts.staleAge ?? GC_REPORT_STALE_AGE;
  const skipped: GcReportCoverage[] = [];
  const { getCleoHome, getCleoWorktreesRoot } = await import('@cleocode/paths');
  const { apparentBytes, readLatestCensus } = await import('../hygiene/census.js');

  const census =
    opts.censusDir === undefined ? readLatestCensus() : readLatestCensus(opts.censusDir);
  if (census === null)
    skipped.push({
      section: 'disk',
      source: 'worktree census',
      status: 'skipped',
      reason: 'no census record yet: run cleo hygiene census --report',
    });

  let system: SystemHealthReport | null = null;
  try {
    if (opts.readSystem) {
      system = await opts.readSystem();
    } else {
      const { assessSystemHealth, collectSystemSnapshot } = await import(
        '../doctor/system-health.js'
      );
      system = assessSystemHealth(await collectSystemSnapshot({ projectRoot: opts.projectRoot }));
    }
  } catch (err) {
    skipped.push({
      section: 'ram',
      source: 'cleo doctor system',
      status: 'skipped',
      reason: String(err),
    });
  }

  let staleSessions: SessionEndStaleResult | null = null;
  if (opts.projectRoot === null) {
    skipped.push({
      section: 'stale',
      source: 'sessions',
      status: 'skipped',
      reason: 'not inside a CLEO project',
    });
  } else {
    try {
      const { parseDurationMs } = await import('./transcript.js');
      const { endStaleSessions } = await import('../sessions/index.js');
      staleSessions = await endStaleSessions(opts.projectRoot, {
        stale: staleAge,
        staleAgeMs: parseDurationMs(staleAge),
      });
    } catch (err) {
      skipped.push({
        section: 'stale',
        source: 'sessions',
        status: 'skipped',
        reason: String(err),
      });
    }
  }

  const sizes = cachedSizeReader(
    opts.sizeCachePath ?? join(getCleoHome(), 'gc', 'report-sizes.json'),
    apparentBytes,
    started,
  );
  const tempRoots = scanTempRoots(
    opts.tempRoots ?? (process.platform === 'win32' ? [tmpdir()] : [tmpdir(), '/tmp']), // scratch-allowed: temp roots to report
    deadline,
    sizes.read,
  );
  const transcripts = opts.transcriptsDir ?? join(homedir(), '.claude', 'projects');
  const caches: GcCacheInput[] = [];
  if (existsSync(transcripts)) {
    const m = sizes.read(transcripts, deadline);
    caches.push({
      id: 'cache:transcripts',
      owner: 'Claude Code transcripts',
      path: transcripts,
      bytes: m.bytes,
      partial: m.partial,
      sizeAgeSec: m.ageSec,
      remedy: {
        dryRun: 'cleo gc run --dry-run',
        apply: 'cleo gc run',
        note: 'Prunes transcripts by disk-pressure tier; nothing is pruned while the disk is below the watch threshold.',
      },
    });
  }
  sizes.save();
  // Last: it takes whatever time is left.
  const { collectScratch } = await import('./scratch.js');
  const scratch = await collectScratch({
    projectRoot: opts.projectRoot,
    deadline,
    now: started,
    ...(opts.scratchPads === undefined ? {} : { pads: opts.scratchPads }),
  });
  if (scratch === null)
    skipped.push({
      section: 'disk',
      source: 'agent scratch',
      status: 'skipped',
      reason: 'the folders could not be sized: perl is missing or failed',
    });

  return buildGcReport({
    now: started,
    budgetMs,
    worktreesRoot: opts.worktreesRoot ?? getCleoWorktreesRoot(),
    census,
    tempRoots,
    caches,
    system,
    staleSessions,
    staleAge,
    scratch,
    skipped,
  });
}
