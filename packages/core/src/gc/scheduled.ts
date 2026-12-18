/**
 * Scheduled garbage collection by policy (T15069, owner decision D11282).
 *
 * No human sweep: {@link runScheduledGc} runs in the background, from the
 * lazy census child that ordinary `cleo` read commands start at most once a
 * day per project (niced, under a wall-clock budget, never in CI, under vitest
 * or inside a git hook), and from the GC daemon's daily cron when one runs.
 * A machine-wide claim keeps it to one run per {@link SCHEDULED_GC_INTERVAL_MS}.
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
 *   removes anything.
 *
 * Bounded: the run stops at its deadline and at {@link SCHEDULED_GC_MAX_ITEMS}
 * items per class, and marks itself `partial` when either cut it short.
 * The outcome is kept in `<cleoHome>/gc/scheduled.json` for `cleo gc status`
 * and `cleo gc --report`.
 *
 * @task T15069
 * @epic T15061
 */

import {
  appendFileSync,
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
import { basename, join, resolve } from 'node:path';
import { getCleoHome } from '@cleocode/paths';
import type { CensusRecord, CensusRow } from '../hygiene/census.js';
import { atomicWriteJson } from '../store/atomic.js';
import { claimAtMostEvery } from '../tasks/merge-close.js';
import { DEFAULT_TEMP_MAX_AGE_MS, gcTempAllowedRoots, listOrphanTempDirs } from './cleanup.js';

/** The scheduled run happens at most this often per machine. */
export const SCHEDULED_GC_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Default wall-clock budget of one run, in ms. */
export const SCHEDULED_GC_BUDGET_MS = 30_000;

/** At most this many items are applied per class in one run (the IO bound). */
export const SCHEDULED_GC_MAX_ITEMS = 200;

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
    what: 'CLEO temp and leaked test directories (registered prefixes, vitest fork sandboxes) older than 2 h under the temp roots; moved to the GC trash, so undoable until it expires',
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

/** One applied removal. */
export interface GcReceipt {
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
}

/** A needs-approval question open with the owner. */
export interface GcPendingApproval {
  /** The owner question's D-record id. */
  readonly decisionId: string;
  readonly askedAt: string;
  /** The worktrees the question names. */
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
    readonly state: 'none' | 'asked' | 'pending' | 'applied' | 'kept' | 'skipped';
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
  /** Worktree paths the owner chose to keep, by project root: never asked about again. */
  readonly kept: Readonly<Record<string, readonly string[]>>;
}

/** Options of {@link runScheduledGc}. */
export interface ScheduledGcOptions {
  /** CLEO home (tests); default `getCleoHome()`. */
  readonly home?: string;
  /** The project the census applied to; needs-approval findings are asked there. Omitted: safe-auto only. */
  readonly projectRoot?: string;
  /** The census record of this run; default: the latest one. */
  readonly census?: CensusRecord | null;
  /** Wall-clock ms epoch the run must finish by. Default: now + {@link SCHEDULED_GC_BUDGET_MS}. */
  readonly deadline?: number;
  /** Temp roots to scan (tests); default `gcTempAllowedRoots()`. */
  readonly tempRoots?: readonly string[];
  /** Per-class item cap; default {@link SCHEDULED_GC_MAX_ITEMS}. */
  readonly maxItems?: number;
  /** Skip the machine-wide claim (`cleo gc run --scheduled` style callers and tests). */
  readonly ignoreClaim?: boolean;
  /** Clock (tests). */
  readonly now?: number;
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

/** Apparent size of a tree, symlinks never followed; an undercount past `deadline`. */
function treeBytes(path: string, deadline: number): number {
  let total = 0;
  const stack = [path];
  while (stack.length > 0 && Date.now() <= deadline) {
    const current = stack.pop() as string;
    try {
      const st = lstatSync(current, { throwIfNoEntry: false });
      if (st === undefined) continue;
      total += st.size;
      if (st.isDirectory())
        for (const name of readdirSync(current)) stack.push(join(current, name));
    } catch {
      // vanished or unreadable: counts as nothing
    }
  }
  return total;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Run garbage collection by policy: apply the safe-auto classes with
 * receipts, and put the needs-approval findings to the owner (or apply what
 * the owner approved). Never throws; failures land in `errors`.
 *
 * @param opts - See {@link ScheduledGcOptions}.
 * @returns The run, or `null` when another run claimed this interval.
 */
export async function runScheduledGc(
  opts: ScheduledGcOptions = {},
): Promise<ScheduledGcRun | null> {
  const home = opts.home ?? getCleoHome();
  const dir = gcDir(home);
  mkdirSync(dir, { recursive: true });
  const now = opts.now ?? Date.now();
  if (
    opts.ignoreClaim !== true &&
    !claimAtMostEvery(join(dir, 'scheduled.claim'), SCHEDULED_GC_INTERVAL_MS, now)
  ) {
    return null;
  }
  const deadline = opts.deadline ?? now + SCHEDULED_GC_BUDGET_MS;
  const maxItems = opts.maxItems ?? SCHEDULED_GC_MAX_ITEMS;
  const startedAt = new Date(now).toISOString();
  const runId = `gc-${startedAt.replace(/[:.]/g, '-')}-${process.pid}`;
  const trashRun = join(dir, 'trash', runId);
  const applied: GcReceipt[] = [];
  const errors: Array<{ path: string; reason: string }> = [];
  let partial = false;
  let freedBytes = 0;
  let archivedBytes = 0;

  const receipt = (r: Omit<GcReceipt, 'id' | 'runId' | 'at'>): void => {
    const full: GcReceipt = {
      id: `${runId}:${applied.length + 1}`,
      runId,
      at: new Date().toISOString(),
      ...r,
    };
    applied.push(full);
    try {
      appendFileSync(join(dir, 'receipts.jsonl'), `${JSON.stringify(full)}\n`, 'utf-8');
    } catch (err) {
      errors.push({ path: r.path, reason: `receipt not written: ${String(err)}` });
    }
  };
  const outOfTime = (): boolean => {
    if (Date.now() <= deadline) return false;
    partial = true;
    return true;
  };

  // expired-trash: purge trash runs older than the TTL (permanent, receipted).
  const trashRoot = join(dir, 'trash');
  let purged = 0;
  for (const name of existsSync(trashRoot) ? readdirSync(trashRoot) : []) {
    if (outOfTime()) break;
    if (purged >= maxItems) {
      partial = true;
      break;
    }
    const path = join(trashRoot, name);
    try {
      if (now - statSync(path).mtimeMs < GC_TRASH_TTL_MS) continue;
      const bytes = treeBytes(path, deadline);
      rmSync(path, { recursive: true, force: true });
      purged += 1;
      freedBytes += bytes;
      receipt({ class: 'expired-trash', path, bytes, archivedTo: null, undo: null });
    } catch (err) {
      errors.push({ path, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  // expired-temp: move each expired CLEO temp dir into this run's trash.
  const seenRoots = new Set<string>();
  let moved = 0;
  for (const root of opts.tempRoots ?? gcTempAllowedRoots()) {
    const real = canonical(root);
    if (seenRoots.has(real) || !existsSync(real)) continue;
    seenRoots.add(real);
    for (const orphan of listOrphanTempDirs(DEFAULT_TEMP_MAX_AGE_MS, real)) {
      if (outOfTime()) break;
      if (moved >= maxItems) {
        partial = true;
        break;
      }
      const bytes = treeBytes(orphan.path, deadline);
      const target = join(trashRun, basename(orphan.path));
      try {
        mkdirSync(trashRun, { recursive: true });
        renameSync(orphan.path, target);
        moved += 1;
        archivedBytes += bytes;
        receipt({
          class: 'expired-temp',
          path: orphan.path,
          bytes,
          archivedTo: target,
          undo: `mv ${JSON.stringify(target)} ${JSON.stringify(orphan.path)}`,
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EXDEV') {
          errors.push({
            path: orphan.path,
            reason: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
        // Another filesystem: the trash cannot take it, so it is removed (receipted, not undoable).
        try {
          rmSync(orphan.path, { recursive: true, force: true });
          moved += 1;
          freedBytes += bytes;
          receipt({
            class: 'expired-temp',
            path: orphan.path,
            bytes,
            archivedTo: null,
            undo: null,
          });
        } catch (rmErr) {
          errors.push({ path: orphan.path, reason: String(rmErr) });
        }
      }
    }
  }

  // needs-approval: unproven worktrees of finished tasks, asked in their project.
  let census: CensusRecord | null | undefined = opts.census;
  if (census === undefined) {
    const { readLatestCensus } = await import('../hygiene/census.js');
    census = readLatestCensus();
  }
  const state = readScheduledGcState(home);
  const approvals: Record<string, GcPendingApproval> = { ...state.approvals };
  const kept: Record<string, readonly string[]> = { ...state.kept };
  let approval: ScheduledGcRun['approval'] = { state: 'none', decisionId: null, items: 0 };
  if (opts.projectRoot !== undefined && !outOfTime()) {
    try {
      approval = await handleApproval(opts.projectRoot, census ?? null, approvals, kept, {
        deadline,
        maxItems,
        receipt,
        errors,
        addFreed: (n) => {
          freedBytes += n;
        },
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
  try {
    await atomicWriteJson(join(dir, 'scheduled.json'), {
      schemaVersion: 1,
      lastRun: run,
      approvals,
      kept,
    } satisfies ScheduledGcState);
  } catch (err) {
    errors.push({ path: join(dir, 'scheduled.json'), reason: String(err) });
  }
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
 * owner answered, else ask about new findings once.
 */
async function handleApproval(
  projectRoot: string,
  census: CensusRecord | null,
  approvals: Record<string, GcPendingApproval>,
  kept: Record<string, readonly string[]>,
  ctx: {
    deadline: number;
    maxItems: number;
    receipt: (r: Omit<GcReceipt, 'id' | 'runId' | 'at'>) => void;
    errors: Array<{ path: string; reason: string }>;
    addFreed: (bytes: number) => void;
  },
): Promise<ScheduledGcRun['approval']> {
  const key = canonical(projectRoot);
  const open = approvals[key];
  if (open !== undefined) {
    const { ownerAnswerOption } = await import('../tasks/owner-ask.js');
    const answer = await ownerAnswerOption(projectRoot, open.decisionId);
    if (answer === null) {
      return { state: 'pending', decisionId: open.decisionId, items: open.items.length };
    }
    delete approvals[key];
    if (answer.toLowerCase() !== GC_APPROVE_OPTION.toLowerCase()) {
      kept[key] = [...new Set([...(kept[key] ?? []), ...open.items.map((i) => i.path)])];
      return { state: 'kept', decisionId: open.decisionId, items: open.items.length };
    }
    const { disposeWorktree } = await import('@cleocode/worktree');
    const { worktreeReaperInUseProbe } = await import('../worktree/in-use-probe.js');
    const { loadTaskEvidence } = await import('../worktree/prune.js');
    let done = 0;
    for (const item of open.items) {
      if (Date.now() > ctx.deadline || done >= ctx.maxItems) break;
      if (!existsSync(item.path)) continue;
      // force archives unpreserved work (ref + patch + receipt) before removing;
      // the in-use probe and the dependents/evidence guard still keep it.
      const disposal = disposeWorktree({
        worktreePath: item.path,
        projectRoot,
        taskId: item.taskId,
        reason: `gc: owner approved ${open.decisionId}`,
        force: true,
        evidence: await loadTaskEvidence(projectRoot, item.taskId),
        inUse: await worktreeReaperInUseProbe(projectRoot, item.taskId, item.path),
      });
      done += 1;
      if (!disposal.removed) {
        ctx.errors.push({
          path: item.path,
          reason: disposal.failed ?? disposal.keptReason ?? 'kept by the disposal engine',
        });
        continue;
      }
      ctx.addFreed(item.bytes);
      ctx.receipt({
        class: 'unproven-terminal-worktree',
        path: item.path,
        bytes: item.bytes,
        archivedTo: disposal.archive?.archiveRef ?? null,
        undo: disposal.archive?.restore ?? null,
        taskId: item.taskId,
      });
    }
    return { state: 'applied', decisionId: open.decisionId, items: done };
  }

  const skip = new Set(kept[key] ?? []);
  const fresh = unprovenTerminalRows(projectRoot, census).filter((r) => !skip.has(r.path));
  if (fresh.length === 0) return { state: 'none', decisionId: null, items: 0 };
  const items = fresh.slice(0, ctx.maxItems).map((r) => ({
    path: r.path,
    taskId: r.taskId as string,
    bytes: r.apparentBytes,
    keepReason: r.keepReason ?? 'not proven preserved',
  }));
  const total = items.reduce((n, i) => n + i.bytes, 0);
  const listed = items
    .slice(0, 10)
    .map((i) => `${i.taskId} (${i.keepReason})`)
    .join('; ');
  const { askOwnerUnparked } = await import('../tasks/owner-ask.js');
  const asked = await askOwnerUnparked(projectRoot, 'gc', {
    question: `Scheduled GC found ${items.length} worktree(s) of finished tasks holding work that is not proven preserved (${Math.round(total / 1024 / 1024)} MiB): ${listed}${items.length > 10 ? '; ...' : ''}. Remove them?`,
    options: [
      {
        label: GC_APPROVE_OPTION,
        description:
          'The next scheduled GC archives each one (a refs/cleo/archive ref plus a patch, restorable with the command in its receipt) and then removes it; frees the disk, the work stays recoverable from git.',
      },
      {
        label: GC_KEEP_OPTION,
        description:
          'Nothing is removed and GC does not ask about these worktrees again; they keep their disk until removed by hand (cleo worktree destroy <task> --force).',
      },
    ],
    recommended: GC_APPROVE_OPTION,
  });
  approvals[key] = { decisionId: asked.decisionId, askedAt: new Date().toISOString(), items };
  return { state: 'asked', decisionId: asked.decisionId, items: items.length };
}
