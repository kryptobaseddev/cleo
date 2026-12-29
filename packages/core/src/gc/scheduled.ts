/**
 * Scheduled garbage collection by policy (T15069, owner decision D11282).
 *
 * No human sweep: {@link runScheduledGc} runs in the background, from the
 * lazy census child that ordinary `cleo` read commands start at most once a
 * day per project (niced, under a wall-clock budget, never in CI, under vitest
 * or inside a git hook), and from the GC daemon's daily cron when one runs.
 * Claims are scoped: the machine-wide safe-auto classes take one claim per
 * {@link SCHEDULED_GC_INTERVAL_MS}, and each project's owner approvals take
 * their own, so a daemon run (no project) never starves a project's approvals.
 *
 * Every class of finding has a policy ({@link GC_CLASS_POLICY}):
 * - `safe-auto` classes are applied without asking. Each removal is first a
 *   move into the GC trash (`<cleoHome>/gc/trash/<runId>/`), so it can be
 *   undone until the trash expires, and each is written to the receipt log
 *   (`<cleoHome>/gc/receipts.jsonl`) with the command that undoes it.
 * - `needs-approval` classes are never applied on their own: the run puts
 *   them to the owner as one owner question (the `cleo ask` surface: it is
 *   listed by `cleo briefing` and answered with `cleo ask answer`). Only an
 *   owner answer choosing {@link GC_APPROVE_OPTION} lets a later run apply
 *   them, and then through the worktree disposal engine with `force`, which
 *   archives the work (a `refs/cleo/archive/` ref plus a patch) before it
 *   removes anything. Each run, and each reader of the open question, looks
 *   at the worktrees again: one that is gone, or was made after the question,
 *   leaves it, and a question with none left is withdrawn (T16299).
 *
 * Bounded: the run stops starting work at its deadline and at
 * {@link SCHEDULED_GC_MAX_ITEMS} items per class, and marks itself `partial`
 * when either cut it short; what it did not reach (an approved item included)
 * is left for the next run. Every removal writes an intent line to the receipt
 * log before it starts and its receipt after it ends.
 * The outcome is kept in `<cleoHome>/gc/scheduled.json` for `cleo gc status`
 * and `cleo gc --report`.
 *
 * @task T15069
 * @epic T15061
 */

import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { DisposeWorktreeOptions, DisposeWorktreeResult } from '@cleocode/contracts';
import {
  computeProjectHash,
  getCleoHome,
  getCleoScratchRoot,
  resolveTaskWorktreePath,
} from '@cleocode/paths';
import type { CensusRecord, CensusRow } from '../hygiene/census.js';
import { readScratchRecord } from '../paths.js';
import { atomicWriteJson } from '../store/atomic.js';
import { claimAtMostEvery } from '../tasks/merge-close.js';
import type { OpenSubjectQuestion } from '../tasks/owner-ask.js';
import { DEFAULT_TEMP_MAX_AGE_MS, gcTempAllowedRoots, listOrphanTempDirs } from './cleanup.js';

/** The scheduled run happens at most this often per machine. */
export const SCHEDULED_GC_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Default wall-clock budget of one run, in ms. */
export const SCHEDULED_GC_BUDGET_MS = 30_000;

/** At most this many items are applied per class in one run (the IO bound). */
export const SCHEDULED_GC_MAX_ITEMS = 200;

/**
 * A run stops starting new work this long before the census child's hard exit,
 * so an item already started (a worktree archive, a cross-filesystem copy)
 * finishes and writes its receipt before the process is killed.
 */
export const SCHEDULED_GC_EXIT_MARGIN_MS = 90_000;

/** A temp dir with no owner record counts as abandoned only when nothing in it changed for this long. */
export const GC_UNRECORDED_IDLE_MS = 24 * 60 * 60 * 1000;

/** A temp dir on another filesystem is copied into the trash only up to this size; larger ones are skipped. */
export const GC_CROSS_DEVICE_COPY_MAX_BYTES = 256 * 1024 * 1024;

/** Trashed items are kept this long, then purged by the `expired-trash` class. */
export const GC_TRASH_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The owner option that lets the next run archive and remove the listed worktrees. */
export const GC_APPROVE_OPTION = 'Archive and remove';

/** The owner option that keeps the listed worktrees; they are not asked about again. */
export const GC_KEEP_OPTION = 'Keep them';

/** A class of garbage the scheduled run knows. */
export type GcClass =
  | 'expired-temp'
  | 'expired-trash'
  | 'terminal-worktree'
  | 'unproven-terminal-worktree';

/** Whether a class is applied automatically or only after the owner approves. */
export type GcClassPolicy = 'safe-auto' | 'needs-approval';

/** The policy row of one class. */
export interface GcClassRule {
  readonly policy: GcClassPolicy;
  /** What the class holds and why its policy is safe. */
  readonly what: string;
  /** Who applies it: this run, or the census that runs just before it. */
  readonly appliedBy: 'scheduled-gc' | 'census';
}

/**
 * The GC policy: every class is `safe-auto` or `needs-approval`. A class
 * that could lose work is never `safe-auto`.
 */
export const GC_CLASS_POLICY: Readonly<Record<GcClass, GcClassRule>> = Object.freeze({
  'expired-temp': {
    policy: 'safe-auto',
    what: 'CLEO temp and leaked test directories whose owner is proven gone: a scratch dir whose recorded owner process (pid and start time) is dead on this host, or an unrecorded CLEO temp dir (registered prefixes, vitest fork sandboxes) in which nothing changed for 24 h; never a live owner. Moved (or copied, across filesystems) into the GC trash, so undoable until it expires',
    appliedBy: 'scheduled-gc',
  },
  'expired-trash': {
    policy: 'safe-auto',
    what: 'GC trash older than 7 days: items earlier runs already archived',
    appliedBy: 'scheduled-gc',
  },
  'terminal-worktree': {
    policy: 'safe-auto',
    what: 'worktrees of done or cancelled tasks the disposal proof shows hold nothing that is not preserved (branch kept)',
    appliedBy: 'census',
  },
  'unproven-terminal-worktree': {
    policy: 'needs-approval',
    what: 'worktrees of done or cancelled tasks the disposal proof kept (dirty, untracked or unpushed work): removing them could lose work',
    appliedBy: 'scheduled-gc',
  },
});

/**
 * Written to the receipt log BEFORE a removal starts, so a run killed mid-way
 * leaves a record of what it was doing; the matching {@link GcReceipt} (same
 * `id`) follows once it finished.
 */
export interface GcReceiptIntent {
  readonly phase: 'intent';
  readonly id: string;
  readonly runId: string;
  readonly at: string;
  readonly class: GcClass;
  readonly path: string;
  /** Where the content is about to be kept (trash path, or the disposal archive directory). */
  readonly archiveTo: string | null;
}

/** One applied removal. */
export interface GcReceipt {
  readonly phase: 'done';
  /** Unique id: `<runId>:<n>`. */
  readonly id: string;
  readonly runId: string;
  /** ISO time of the removal. */
  readonly at: string;
  readonly class: GcClass;
  /** The path that was removed. */
  readonly path: string;
  /** Apparent bytes (a lower bound when the budget ran out while measuring). */
  readonly bytes: number;
  /** Where the content is kept: a trash path, or a git archive ref; `null` when it is gone. */
  readonly archivedTo: string | null;
  /** The command that undoes the removal, or `null` when it cannot be undone. */
  readonly undo: string | null;
  /** The owning task, for a worktree. */
  readonly taskId?: string;
  /** Set when a later run found an item already gone after its intent (a run killed mid-removal). */
  readonly recovered?: boolean;
}

/** A needs-approval question open with the owner. */
export interface GcPendingApproval {
  /** The owner question's D-record id. */
  readonly decisionId: string;
  readonly askedAt: string;
  /** Set once the owner chose {@link GC_APPROVE_OPTION}; items then leave the list one by one as each is handled. */
  readonly approved?: boolean;
  /** The worktrees the question names that are not handled yet. */
  readonly items: ReadonlyArray<{
    path: string;
    taskId: string;
    bytes: number;
    keepReason: string;
  }>;
}

/** The outcome of one scheduled run. */
export interface ScheduledGcRun {
  readonly runId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  /** True when the deadline or the per-class item cap cut the run short. */
  readonly partial: boolean;
  /** Every removal this run applied. */
  readonly applied: readonly GcReceipt[];
  /** Bytes removed for good (expired trash, approved worktrees, a removal the trash could not take). */
  readonly freedBytes: number;
  /** Bytes moved into the GC trash (freed when the trash expires). */
  readonly archivedBytes: number;
  readonly errors: ReadonlyArray<{ path: string; reason: string }>;
  /** What happened to needs-approval findings this run. */
  readonly approval: {
    readonly state: 'none' | 'asked' | 'pending' | 'applying' | 'applied' | 'kept' | 'skipped';
    readonly decisionId: string | null;
    readonly items: number;
    readonly reason?: string;
  };
  /** The census that ran before it, when its record was read. */
  readonly census: {
    readonly finishedAt: string;
    readonly mode: 'report' | 'apply';
    readonly reclaimedApparentBytes: number;
  } | null;
}

/** `<cleoHome>/gc/scheduled.json`. */
export interface ScheduledGcState {
  readonly schemaVersion: 1;
  readonly lastRun: ScheduledGcRun | null;
  /** Open owner questions, by project root. */
  readonly approvals: Readonly<Record<string, GcPendingApproval>>;
  /** Worktree paths the owner chose to keep, by project root: not asked about again. */
  readonly kept: Readonly<Record<string, readonly string[]>>;
  /**
   * When the question behind each kept path was asked, by project root (T16299): a worktree
   * made at that path later is not kept. A path without a time was kept by an older version.
   */
  readonly keptAt?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/** Options of {@link runScheduledGc}. */
export interface ScheduledGcOptions {
  /** CLEO home (tests); default `getCleoHome()`. */
  readonly home?: string;
  /** The project the census applied to; needs-approval findings are asked there. Omitted: safe-auto only. */
  readonly projectRoot?: string;
  /** The census record of this run; default: the latest one. */
  readonly census?: CensusRecord | null;
  /** Wall-clock ms epoch after which the run starts no new work. Default: now + {@link SCHEDULED_GC_BUDGET_MS}. */
  readonly deadline?: number;
  /** Temp roots to scan (tests); default `gcTempAllowedRoots()`. */
  readonly tempRoots?: readonly string[];
  /** CLEO's scratch root (tests); default `getCleoScratchRoot()`. */
  readonly scratchRoot?: string;
  /** Per-class item cap; default {@link SCHEDULED_GC_MAX_ITEMS}. */
  readonly maxItems?: number;
  /** Skip the interval claims (tests). */
  readonly ignoreClaim?: boolean;
  /** Clock (tests). */
  readonly now?: number;
  /** Owner liveness and start time (tests); default the worktree package's `probeProcess`. */
  readonly probe?: (pid: number) => { alive: boolean; startedAt: string | null };
  /** Rename (tests stand in a cross-filesystem `EXDEV`); default `fs.renameSync`. */
  readonly rename?: (from: string, to: string) => void;
  /** Worktree disposal (tests); default the worktree package's `disposeWorktree`. */
  readonly dispose?: (opts: DisposeWorktreeOptions) => DisposeWorktreeResult;
  /** Creation and change time of a worktree (tests); default `fs.statSync`. */
  readonly stat?: StatTimes;
}

const EMPTY_STATE: ScheduledGcState = { schemaVersion: 1, lastRun: null, approvals: {}, kept: {} };

/** The GC directory under CLEO home. */
function gcDir(home: string): string {
  return join(home, 'gc');
}

/**
 * Read the scheduled-GC state; the empty state when none was written.
 *
 * @param home - CLEO home (tests).
 * @returns The last run, the open owner questions and the kept paths.
 */
export function readScheduledGcState(home: string = getCleoHome()): ScheduledGcState {
  try {
    const parsed = JSON.parse(
      readFileSync(join(gcDir(home), 'scheduled.json'), 'utf-8'),
    ) as Partial<ScheduledGcState>;
    return { ...EMPTY_STATE, ...parsed, schemaVersion: 1 };
  } catch {
    return EMPTY_STATE;
  }
}

/**
 * Walk a tree without following symlinks: its apparent bytes and the newest
 * mtime of anything in it. `complete` is false when the deadline cut the walk.
 */
function walkTree(
  path: string,
  deadline: number,
): { bytes: number; newestMtimeMs: number; complete: boolean } {
  let bytes = 0;
  let newestMtimeMs = 0;
  const stack = [path];
  while (stack.length > 0) {
    if (Date.now() > deadline) return { bytes, newestMtimeMs, complete: false };
    const current = stack.pop() as string;
    try {
      const st = lstatSync(current, { throwIfNoEntry: false });
      if (st === undefined) continue;
      bytes += st.size;
      newestMtimeMs = Math.max(newestMtimeMs, st.mtimeMs);
      if (st.isDirectory())
        for (const name of readdirSync(current)) stack.push(join(current, name));
    } catch {
      // vanished or unreadable: counts as nothing
    }
  }
  return { bytes, newestMtimeMs, complete: true };
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Whether the worktree a question of `askedAt` named is still at `path`, not one made there later. */
function stillThere(path: string, askedAt: string): boolean {
  try {
    return statSync(path).birthtimeMs <= Date.parse(askedAt);
  } catch {
    return false;
  }
}

/** The times {@link provenThere} reads. */
type StatTimes = (path: string) => { readonly birthtimeMs: number; readonly ctimeMs: number };

/**
 * {@link stillThere} for a removal: the creation time must be known. A birthtime of 0 or equal
 * to the ctime is the filesystem saying "unknown", and proves nothing.
 */
function provenThere(path: string, askedAt: string, stat: StatTimes = statSync): boolean {
  try {
    const { birthtimeMs, ctimeMs } = stat(path);
    return birthtimeMs > 0 && birthtimeMs !== ctimeMs && birthtimeMs <= Date.parse(askedAt);
  } catch {
    return false;
  }
}

/** Subject of the owner questions this module asks. */
const GC_SUBJECT = 'gc';

/** The task ids a GC question lists, without those inside a keep reason. */
function questionTasks(question: string): string[] {
  let text = question;
  for (let before = ''; before !== text; ) {
    before = text;
    text = text.replace(/\([^()]*\)/g, '');
  }
  return text.split(' Measured ')[0]?.match(/\bT\d+\b/g) ?? [];
}

/** Whether a GC question names another device, whose worktrees cannot be checked here. */
function askedElsewhere(question: string): boolean {
  const host = question.match(/ Measured \S+ on (.+)\. Remove them\?$/)?.[1];
  return host !== undefined && host !== hostname();
}

/** The worktrees a GC question names, split into those still there and those gone or replaced. */
function lookAgain(
  projectRoot: string,
  q: OpenSubjectQuestion,
  items: GcPendingApproval['items'],
): { left: string[]; gone: string[] } {
  const paths = new Map(items.map((i) => [i.taskId, i.path]));
  const hash = computeProjectHash(canonical(projectRoot));
  const left: string[] = [];
  const gone: string[] = [];
  for (const taskId of new Set([...questionTasks(q.question), ...paths.keys()])) {
    const path = paths.get(taskId) ?? resolveTaskWorktreePath(hash, taskId);
    (stillThere(path, q.askedAt) ? left : gone).push(taskId);
  }
  return { left, gone };
}

/**
 * Look at the worktrees of an open GC question again before it is shown (T16299).
 * Reads only; the next scheduled run withdraws a question with none left.
 *
 * @param projectRoot - Project root whose decision store holds the question.
 * @param q - The question as stored.
 * @returns A sentence on what is still there, or null when no worktree it names is.
 */
export function recheckGcQuestion(projectRoot: string, q: OpenSubjectQuestion): string | null {
  const open = readScheduledGcState().approvals[canonical(projectRoot)];
  const mine = open?.decisionId === q.decisionId;
  if (!mine && askedElsewhere(q.question))
    return ' Asked on another device, so not checked again here.';
  const { left, gone } = lookAgain(projectRoot, q, mine ? open.items : []);
  if (left.length === 0) return gone.length === 0 ? '' : null;
  if (gone.length === 0) return ' Checked now: all of them are still there.';
  return ` Checked now: ${left.join(', ')} still there; ${gone.join(', ')} gone, no answer needed.`;
}

/**
 * The approvals of the state as they stand now, for a status report (T16299): an unanswered
 * question without the worktrees that are gone, and none with nothing left.
 *
 * @param approvals - The approvals read by {@link readScheduledGcState}.
 * @returns The approvals, by project root.
 */
export function currentGcApprovals(
  approvals: ScheduledGcState['approvals'],
): ScheduledGcState['approvals'] {
  const current: Record<string, GcPendingApproval> = {};
  for (const [root, open] of Object.entries(approvals)) {
    const items =
      open.approved === true
        ? open.items
        : open.items.filter((i) => stillThere(i.path, open.askedAt));
    if (items.length > 0) current[root] = { ...open, items };
  }
  return current;
}

/** One temp directory the safe-auto class may archive, with why its owner is proven gone. */
interface TempCandidate {
  readonly path: string;
  /** The scratch registry record beside it, moved with it. */
  readonly recordFile: string | null;
  readonly why: string;
}

/**
 * Whether the owner of a temp directory is proven gone.
 *
 * With a scratch record: only on this host, and only when the recorded pid is
 * dead or now belongs to a process with another start time. Without one: only
 * when nothing anywhere in the tree (symlinks not followed) changed for
 * {@link GC_UNRECORDED_IDLE_MS}; a walk the deadline cut proves nothing.
 */
function ownerGone(
  path: string,
  recordFile: string | null,
  ctx: {
    now: number;
    deadline: number;
    probe: (pid: number) => { alive: boolean; startedAt: string | null };
  },
): string | null {
  if (recordFile !== null) {
    const record = readScratchRecord(recordFile);
    if (record !== null) {
      if (record.host !== hostname()) return null;
      const owner = ctx.probe(record.pid);
      if (!owner.alive) return `owner pid ${record.pid} gone`;
      const reused =
        typeof record.pidStart === 'string' &&
        owner.startedAt !== null &&
        owner.startedAt !== record.pidStart;
      return reused ? `owner pid ${record.pid} reused by another process` : null;
    }
  }
  const walk = walkTree(path, ctx.deadline);
  if (!walk.complete || ctx.now - walk.newestMtimeMs < GC_UNRECORDED_IDLE_MS) return null;
  return 'no owner record; unchanged for 24 h';
}

/** The temp directories of the safe-auto class: scratch root entries and legacy CLEO temp dirs. */
function tempCandidates(
  tempRoots: readonly string[],
  scratchRoot: string,
  ctx: Parameters<typeof ownerGone>[2],
): TempCandidate[] {
  const out: TempCandidate[] = [];
  const seen = new Set<string>();
  const scratch = canonical(scratchRoot);
  if (existsSync(scratch)) {
    seen.add(scratch);
    for (const name of readdirSync(scratch)) {
      if (name.endsWith('.json') || name.endsWith('.tmp')) continue;
      const path = join(scratch, name);
      const st = lstatSync(path, { throwIfNoEntry: false });
      // A symlink is never followed; a git worktree is the janitor's (reclaimScratch).
      if (st === undefined || !st.isDirectory() || existsSync(join(path, '.git'))) continue;
      const recordFile = existsSync(`${path}.json`) ? `${path}.json` : null;
      if (recordFile === null && ctx.now - st.mtimeMs < DEFAULT_TEMP_MAX_AGE_MS) continue;
      const why = ownerGone(path, recordFile, ctx);
      if (why !== null) out.push({ path, recordFile, why });
    }
  }
  for (const root of tempRoots) {
    const real = canonical(root);
    if (seen.has(real) || !existsSync(real)) continue;
    seen.add(real);
    // listOrphanTempDirs keeps only real directories (a symlink entry is skipped).
    for (const orphan of listOrphanTempDirs(DEFAULT_TEMP_MAX_AGE_MS, real)) {
      if (Date.now() > ctx.deadline) break;
      const why = ownerGone(orphan.path, null, ctx);
      if (why !== null) out.push({ path: orphan.path, recordFile: null, why });
    }
  }
  return out;
}

/**
 * Run garbage collection by policy: apply the safe-auto classes with
 * receipts, and put the needs-approval findings to the owner (or apply what
 * the owner approved). Never throws; failures land in `errors`.
 *
 * @param opts - See {@link ScheduledGcOptions}.
 * @returns The run, or `null` when every scope it would act on was claimed by another run.
 */
export async function runScheduledGc(
  opts: ScheduledGcOptions = {},
): Promise<ScheduledGcRun | null> {
  const home = opts.home ?? getCleoHome();
  const dir = gcDir(home);
  mkdirSync(dir, { recursive: true });
  const now = opts.now ?? Date.now();
  const claim = (name: string): boolean =>
    opts.ignoreClaim === true || claimAtMostEvery(join(dir, name), SCHEDULED_GC_INTERVAL_MS, now);
  // Scoped claims (T15069 review): the machine-wide classes and each project's
  // approvals are claimed apart, so a run without a project never takes a
  // project's turn.
  const machine = claim('scheduled.claim');
  const project =
    opts.projectRoot !== undefined &&
    claim(`scheduled-${computeProjectHash(canonical(opts.projectRoot))}.claim`);
  if (!machine && !project) return null;

  const deadline = opts.deadline ?? now + SCHEDULED_GC_BUDGET_MS;
  const maxItems = opts.maxItems ?? SCHEDULED_GC_MAX_ITEMS;
  const rename = opts.rename ?? renameSync;
  const startedAt = new Date(now).toISOString();
  const runId = `gc-${startedAt.replace(/[:.]/g, '-')}-${process.pid}`;
  const trashRun = join(dir, 'trash', runId);
  const receiptLog = join(dir, 'receipts.jsonl');
  const applied: GcReceipt[] = [];
  const errors: Array<{ path: string; reason: string }> = [];
  let partial = false;
  let freedBytes = 0;
  let archivedBytes = 0;
  let seq = 0;

  const appendLine = (line: GcReceiptIntent | GcReceipt): boolean => {
    try {
      appendFileSync(receiptLog, `${JSON.stringify(line)}\n`, 'utf-8');
      return true;
    } catch (err) {
      errors.push({ path: line.path, reason: `receipt not written: ${String(err)}` });
      return false;
    }
  };
  /** Write the intent line; a removal never starts without it. */
  const intent = (cls: GcClass, path: string, archiveTo: string | null): string | null => {
    seq += 1;
    const id = `${runId}:${seq}`;
    const ok = appendLine({
      phase: 'intent',
      id,
      runId,
      at: new Date().toISOString(),
      class: cls,
      path,
      archiveTo,
    });
    return ok ? id : null;
  };
  const done = (id: string, r: Omit<GcReceipt, 'phase' | 'id' | 'runId' | 'at'>): void => {
    const full: GcReceipt = { phase: 'done', id, runId, at: new Date().toISOString(), ...r };
    applied.push(full);
    appendLine(full);
  };
  const outOfTime = (): boolean => {
    if (Date.now() <= deadline) return false;
    partial = true;
    return true;
  };

  const state = readScheduledGcState(home);
  const approvals: Record<string, GcPendingApproval> = { ...state.approvals };
  const kept: Record<string, readonly string[]> = { ...state.kept };
  const keptAt: Record<string, Readonly<Record<string, string>>> = { ...state.keptAt };
  const saveState = async (lastRun: ScheduledGcRun | null): Promise<void> => {
    try {
      // Another project's run may have saved since this one read the file: write
      // only this project's entries, or its open question is lost and asked twice.
      const latest = readScheduledGcState(home);
      const own = <T>(all: Readonly<Record<string, T>>, mine: Record<string, T>) => {
        if (opts.projectRoot === undefined) return all;
        const { [canonical(opts.projectRoot)]: _old, ...others } = all;
        const value = mine[canonical(opts.projectRoot)];
        return value === undefined ? others : { ...others, [canonical(opts.projectRoot)]: value };
      };
      await atomicWriteJson(join(dir, 'scheduled.json'), {
        schemaVersion: 1,
        lastRun,
        approvals: own(latest.approvals, approvals),
        kept: own(latest.kept, kept),
        keptAt: own(latest.keptAt ?? {}, keptAt),
      } satisfies ScheduledGcState);
    } catch (err) {
      errors.push({ path: join(dir, 'scheduled.json'), reason: String(err) });
    }
  };

  if (machine) {
    // expired-trash: purge trash runs older than the TTL (permanent, receipted).
    const trashRoot = join(dir, 'trash');
    let purged = 0;
    for (const name of existsSync(trashRoot) ? readdirSync(trashRoot) : []) {
      if (outOfTime()) break;
      const path = join(trashRoot, name);
      try {
        if (now - statSync(path).mtimeMs < GC_TRASH_TTL_MS) continue;
        if (purged >= maxItems) {
          partial = true;
          break;
        }
        const { bytes } = walkTree(path, Number.POSITIVE_INFINITY);
        const id = intent('expired-trash', path, null);
        if (id === null) continue;
        rmSync(path, { recursive: true, force: true });
        purged += 1;
        freedBytes += bytes;
        done(id, { class: 'expired-trash', path, bytes, archivedTo: null, undo: null });
      } catch (err) {
        errors.push({ path, reason: err instanceof Error ? err.message : String(err) });
      }
    }

    // expired-temp: archive into this run's trash each dir whose owner is proven gone.
    const { probeProcess } = await import('@cleocode/worktree');
    const candidates = tempCandidates(
      opts.tempRoots ?? gcTempAllowedRoots(),
      opts.scratchRoot ?? getCleoScratchRoot(),
      { now, deadline, probe: opts.probe ?? probeProcess },
    );
    // A scan the deadline cut short proves nothing about what it did not reach.
    outOfTime();
    let moved = 0;
    for (const c of candidates) {
      if (outOfTime()) break;
      if (moved >= maxItems) {
        partial = true;
        break;
      }
      const { bytes } = walkTree(c.path, Number.POSITIVE_INFINITY);
      const target = join(trashRun, basename(c.path));
      const id = intent('expired-temp', c.path, target);
      if (id === null) continue;
      try {
        mkdirSync(trashRun, { recursive: true });
        try {
          rename(c.path, target);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
          // Another filesystem (a tmpfs /tmp): copy into the trash, then remove.
          // A tree too large to copy within the bound is skipped, never deleted.
          if (bytes > GC_CROSS_DEVICE_COPY_MAX_BYTES) {
            errors.push({
              path: c.path,
              reason: 'on another filesystem and too large to copy into the trash; kept',
            });
            continue;
          }
          try {
            cpSync(c.path, target, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
          } catch (cpErr) {
            rmSync(target, { recursive: true, force: true });
            throw cpErr;
          }
          rmSync(c.path, { recursive: true, force: true });
        }
        if (c.recordFile !== null) {
          try {
            rename(c.recordFile, `${target}.json`);
          } catch {
            rmSync(c.recordFile, { force: true });
          }
        }
        moved += 1;
        archivedBytes += bytes;
        done(id, {
          class: 'expired-temp',
          path: c.path,
          bytes,
          archivedTo: target,
          undo: `mv ${JSON.stringify(target)} ${JSON.stringify(c.path)}`,
        });
      } catch (err) {
        errors.push({ path: c.path, reason: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  let census: CensusRecord | null | undefined = opts.census;
  let approval: ScheduledGcRun['approval'] = { state: 'none', decisionId: null, items: 0 };
  if (project && opts.projectRoot !== undefined) {
    if (census === undefined) {
      const { readLatestCensus } = await import('../hygiene/census.js');
      census = readLatestCensus();
    }
    try {
      approval = await handleApproval(opts.projectRoot, census ?? null, approvals, kept, keptAt, {
        deadline,
        maxItems,
        intent,
        done,
        errors,
        markPartial: () => {
          partial = true;
        },
        addFreed: (n) => {
          freedBytes += n;
        },
        persist: () => saveState(state.lastRun),
        dispose: opts.dispose,
        stat: opts.stat,
      });
    } catch (err) {
      approval = { state: 'skipped', decisionId: null, items: 0, reason: String(err) };
    }
  }

  const run: ScheduledGcRun = {
    runId,
    startedAt,
    finishedAt: new Date().toISOString(),
    partial,
    applied,
    freedBytes,
    archivedBytes,
    errors,
    approval,
    census:
      census === null || census === undefined
        ? null
        : {
            finishedAt: census.finishedAt,
            mode: census.mode,
            reclaimedApparentBytes: census.reclaimedApparentBytes,
          },
  };
  await saveState(run);
  return run;
}

/** The finished-task worktrees in `projectRoot` the disposal proof kept. */
function unprovenTerminalRows(projectRoot: string, census: CensusRecord | null): CensusRow[] {
  if (census === null) return [];
  const root = canonical(projectRoot);
  return census.rows.filter(
    (r) =>
      r.project !== null &&
      canonical(r.project) === root &&
      r.taskId !== null &&
      (r.taskStatus === 'done' || r.taskStatus === 'cancelled') &&
      r.category === 'keep' &&
      r.removed !== true &&
      !r.gitLocked &&
      !r.taskLocked,
  );
}

/**
 * Settle the needs-approval class for one project: apply or keep what the
 * owner answered, else ask about new findings once. An approved item leaves
 * the open approval only once it is handled, and the state is saved after
 * each one, so a deadline, the item cap or a killed run leaves the rest for
 * the next run instead of dropping or re-asking them.
 */
async function handleApproval(
  projectRoot: string,
  census: CensusRecord | null,
  approvals: Record<string, GcPendingApproval>,
  kept: Record<string, readonly string[]>,
  keptAt: Record<string, Readonly<Record<string, string>>>,
  ctx: {
    deadline: number;
    maxItems: number;
    intent: (cls: GcClass, path: string, archiveTo: string | null) => string | null;
    done: (id: string, r: Omit<GcReceipt, 'phase' | 'id' | 'runId' | 'at'>) => void;
    errors: Array<{ path: string; reason: string }>;
    markPartial: () => void;
    addFreed: (bytes: number) => void;
    persist: () => Promise<void>;
    dispose: ScheduledGcOptions['dispose'];
    stat: ScheduledGcOptions['stat'];
  },
): Promise<ScheduledGcRun['approval']> {
  const key = canonical(projectRoot);
  const { askOwnerUnparked, openQuestionsOn, ownerAnswerOption, withdrawOwnerQuestion } =
    await import('../tasks/owner-ask.js');
  // Read before the answer: one that lands in between is then seen as answered.
  const listed = await openQuestionsOn(projectRoot, GC_SUBJECT);
  let open: GcPendingApproval | undefined = approvals[key];
  // Open questions of this device that the state does not track (a lost or another state file).
  let untracked = listed.filter(
    (q) => q.decisionId !== open?.decisionId && !askedElsewhere(q.question),
  );
  const withdrawUntracked = async (reason: string): Promise<void> => {
    for (const q of untracked) await withdrawOwnerQuestion(projectRoot, q.decisionId, reason);
    untracked = [];
  };
  if (open !== undefined && open.approved !== true) {
    const { decisionId, askedAt } = open;
    if (listed.some((q) => q.decisionId === decisionId)) {
      const items = open.items.filter((i) => stillThere(i.path, askedAt));
      if (items.length > 0) {
        approvals[key] = { ...open, items };
        await ctx.persist();
        await withdrawUntracked(`${decisionId} asks the same`);
        return { state: 'pending', decisionId, items: items.length };
      }
      await withdrawOwnerQuestion(projectRoot, decisionId, 'every worktree it named is gone');
      open = undefined;
    } else {
      const answer = await ownerAnswerOption(projectRoot, decisionId);
      if (answer !== null && answer.toLowerCase() !== GC_APPROVE_OPTION.toLowerCase()) {
        const paths = open.items.map((i) => i.path);
        kept[key] = [...new Set([...(kept[key] ?? []), ...paths])];
        keptAt[key] = { ...keptAt[key], ...Object.fromEntries(paths.map((p) => [p, askedAt])) };
        delete approvals[key];
        await ctx.persist();
        return { state: 'kept', decisionId, items: paths.length };
      }
      // Without an answer it was withdrawn elsewhere, and what is left is asked again below.
      open = answer === null ? undefined : { ...open, approved: true };
    }
    if (open === undefined) delete approvals[key];
    else approvals[key] = open;
    await ctx.persist();
  }
  if (open !== undefined) {
    // The approval covers the worktrees that existed when asked, not later ones at their paths.
    const { decisionId, askedAt } = open;
    const items = open.items.filter(
      (i) => !existsSync(i.path) || provenThere(i.path, askedAt, ctx.stat),
    );
    for (const { path } of open.items.filter((i) => !items.includes(i)))
      ctx.errors.push({ path, reason: `not proven older than ${decisionId}; kept` });
    if (items.length < open.items.length) {
      open = items.length === 0 ? undefined : { ...open, items };
      if (open === undefined) delete approvals[key];
      else approvals[key] = open;
      await ctx.persist();
    }
  }
  if (open !== undefined) {
    const dispose = ctx.dispose ?? (await import('@cleocode/worktree')).disposeWorktree;
    const { worktreeReaperInUseProbe } = await import('../worktree/in-use-probe.js');
    const { loadTaskEvidence } = await import('../worktree/prune.js');
    const archiveDir = join(projectRoot, '.cleo', 'archive', 'worktrees');
    let handled = 0;
    let remaining = [...open.items];
    for (const item of open.items) {
      if (Date.now() > ctx.deadline || handled >= ctx.maxItems) {
        ctx.markPartial();
        break;
      }
      const id = ctx.intent('unproven-terminal-worktree', item.path, archiveDir);
      if (id === null) {
        ctx.markPartial();
        break;
      }
      if (!existsSync(item.path)) {
        // Gone already: a run killed after its disposal and before its receipt.
        ctx.done(id, {
          class: 'unproven-terminal-worktree',
          path: item.path,
          bytes: item.bytes,
          archivedTo: archiveDir,
          undo: null,
          taskId: item.taskId,
          recovered: true,
        });
      } else {
        // force archives unpreserved work (ref + patch + receipt) before removing;
        // the in-use probe and the dependents/evidence guard still keep it.
        const evidence = await loadTaskEvidence(projectRoot, item.taskId);
        const inUse = await worktreeReaperInUseProbe(projectRoot, item.taskId, item.path);
        // Looked at again right before the removal: another may have been made here meanwhile.
        const disposal = provenThere(item.path, open.askedAt, ctx.stat)
          ? dispose({
              worktreePath: item.path,
              projectRoot,
              taskId: item.taskId,
              reason: `gc: owner approved ${open.decisionId}`,
              force: true,
              evidence,
              inUse,
            })
          : null;
        if (disposal === null) {
          ctx.errors.push({
            path: item.path,
            reason: `not proven older than ${open.decisionId}; kept`,
          });
        } else if (disposal.removed) {
          ctx.addFreed(item.bytes);
          ctx.done(id, {
            class: 'unproven-terminal-worktree',
            path: item.path,
            bytes: item.bytes,
            archivedTo: disposal.archive?.archiveRef ?? null,
            undo: disposal.archive?.restore ?? null,
            taskId: item.taskId,
          });
        } else {
          ctx.errors.push({
            path: item.path,
            reason: disposal.failed ?? disposal.keptReason ?? 'kept by the disposal engine',
          });
        }
      }
      handled += 1;
      remaining = remaining.filter((r) => r.path !== item.path);
      if (remaining.length === 0) delete approvals[key];
      else approvals[key] = { ...open, items: remaining };
      await ctx.persist();
    }
    return {
      state: remaining.length === 0 ? 'applied' : 'applying',
      decisionId: open.decisionId,
      items: handled,
    };
  }

  const skip = new Set(
    (kept[key] ?? []).filter((path) => {
      const askedAt = keptAt[key]?.[path];
      return askedAt === undefined || stillThere(path, askedAt);
    }),
  );
  // Before the look: a worktree made from here on is later than the question.
  const askedAt = new Date().toISOString();
  const fresh = unprovenTerminalRows(projectRoot, census).filter((r) => {
    if (skip.has(r.path) || !existsSync(r.path)) return false;
    if (provenThere(r.path, askedAt, ctx.stat)) return true;
    // An approval could not be applied to it, so it is not asked about.
    ctx.errors.push({ path: r.path, reason: 'creation time unknown; kept' });
    return false;
  });
  if (fresh.length === 0) {
    for (const q of untracked)
      if (recheckGcQuestion(projectRoot, q) === null)
        await withdrawOwnerQuestion(projectRoot, q.decisionId, 'every worktree it named is gone');
    return { state: 'none', decisionId: null, items: 0 };
  }
  const items = fresh.map((r) => ({
    path: r.path,
    taskId: r.taskId as string,
    bytes: r.apparentBytes,
    keepReason: r.keepReason ?? 'not proven preserved',
  }));
  // A question already open for all of these is taken over instead of asked again.
  const same = untracked.find((q) => {
    const tasks = questionTasks(q.question);
    return items.every((i) => tasks.includes(i.taskId) && stillThere(i.path, q.askedAt));
  });
  if (same !== undefined) {
    const { decisionId, askedAt } = same;
    approvals[key] = { decisionId, askedAt, items };
    await ctx.persist();
    untracked = untracked.filter((q) => q !== same);
    await withdrawUntracked(`${decisionId} asks the same`);
    return { state: 'pending', decisionId, items: items.length };
  }
  const total = items.reduce((n, i) => n + i.bytes, 0);
  const named = items
    .map((i, n) => (n < 10 ? `${i.taskId} (${i.keepReason})` : i.taskId))
    .join('; ');
  const asked = await askOwnerUnparked(projectRoot, GC_SUBJECT, {
    question: `Scheduled GC found ${items.length} worktree(s) of finished tasks holding work that is not proven preserved (${Math.round(total / 1024 / 1024)} MiB): ${named}. Measured ${census?.finishedAt ?? 'at an unknown time'} on ${hostname()}. Remove them?`,
    options: [
      {
        label: GC_APPROVE_OPTION,
        description:
          'Scheduled GC archives each one (a refs/cleo/archive ref plus a patch, restorable with the command in its receipt) and then removes it, over as many runs as its bound needs; frees the disk, the work stays recoverable from git.',
      },
      {
        label: GC_KEEP_OPTION,
        description:
          'Nothing is removed and GC does not ask about these worktrees again; they keep their disk until removed by hand (cleo worktree destroy <task> --force).',
      },
    ],
    recommended: GC_APPROVE_OPTION,
  });
  approvals[key] = { decisionId: asked.decisionId, askedAt, items };
  await ctx.persist();
  await withdrawUntracked(`${asked.decisionId} asks again from a newer check`);
  return { state: 'asked', decisionId: asked.decisionId, items: items.length };
}

/**
 * One line on the last scheduled run, for `cleo gc status` and `cleo gc --report`.
 *
 * @param run - The last run, or `null`.
 * @returns e.g. "Scheduled GC: <time>, 3 removed, 12.0 MiB freed, 40.0 MiB archived to trash, owner approval none".
 */
export function describeScheduledGcRun(run: ScheduledGcRun | null): string {
  if (run === null) return 'Scheduled GC: never ran';
  const mib = (n: number): string => `${(n / 1024 / 1024).toFixed(1)} MiB`;
  return (
    `Scheduled GC: ${run.finishedAt}, ${run.applied.length} removed, ${mib(run.freedBytes)} freed, ` +
    `${mib(run.archivedBytes)} archived to trash, owner approval ${run.approval.state}` +
    (run.partial ? ' (partial)' : '')
  );
}
