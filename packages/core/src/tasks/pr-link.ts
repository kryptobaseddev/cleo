/**
 * Linked PR object on a task (T14922, epic T14918 lesson A4).
 *
 * The real state of in-flight work is a PR head, its CI state and the review verdicts bound to
 * that head. Held only as prose, it went stale after a restart. A task now records each linked PR
 * as `pr.link` audit rows: one when the PR is linked, and one more whenever a refresh from `gh`
 * sees its head, state or CI state change. {@link linkedPrsFor} reads the newest row per PR with
 * the task's counted review verdicts ({@link reviewVerdictsFor}) and marks every verdict recorded
 * on a head other than the PR's current one as stale, so a resuming lead sees which approvals no
 * longer cover the code.
 *
 * @task T14922
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  GhPrViewPayload,
  LinkedPr,
  LinkedPrCiState,
  LinkedPrVerdict,
  TaskPrLink,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { ghPrViewSchema } from '@cleocode/contracts/release/evidence-atoms.js';
import { boundedExecOptions } from '@cleocode/paths';
import { CleoError } from '../errors.js';
import { latestCompletedRuns } from '../release/pr-evidence.js';
import { reviewVerdictsFor } from './review-verdict.js';

/** The audit action a linked-PR snapshot is recorded under. */
export const PR_LINK_ACTION = 'pr.link';

/** What one read of a PR from `gh` gives a link. */
export interface PrSnapshot {
  /** The PR head, or null when gh reported none. */
  headSha: string | null;
  /** The PR state. */
  state: TaskPrLink['state'];
  /** The CI state of the head. */
  ciState: LinkedPrCiState;
}

/** Reads a PR from GitHub. Tests inject one. */
export interface PrLinkDeps {
  /** The PR's head, state and CI state; throws when gh cannot read it. */
  readPr(cwd: string, prNumber: number): Promise<PrSnapshot>;
}

/** Conclusions (CheckRun) and states (StatusContext) that mean a check failed. */
const FAILED = new Set([
  'FAILURE',
  'CANCELLED',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
  'ERROR',
]);

/**
 * The CI state of a PR head from its `statusCheckRollup`: a re-run check counts by its deciding
 * run ({@link latestCompletedRuns}); any failed check makes it `failure`, else any unfinished check
 * `pending`, else `success`; no checks at all is `none`.
 *
 * @param rollup - The PR's `statusCheckRollup`.
 * @returns The CI state.
 * @example
 * ```ts
 * ciStateOf([{ name: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' }]); // 'success'
 * ```
 */
export function ciStateOf(rollup: GhPrViewPayload['statusCheckRollup']): LinkedPrCiState {
  const checks = latestCompletedRuns(rollup);
  if (checks.length === 0) return 'none';
  let pending = false;
  for (const check of checks) {
    const raw = (check as Record<string, unknown>)['state'];
    const outcome = String(check.conclusion ?? (typeof raw === 'string' ? raw : '')).toUpperCase();
    if (FAILED.has(outcome)) return 'failure';
    if ((check.status !== undefined && check.status !== 'COMPLETED') || outcome === '')
      pending = true;
    else if (outcome === 'PENDING' || outcome === 'EXPECTED') pending = true;
  }
  return pending ? 'pending' : 'success';
}

/** {@link PrLinkDeps} over the `gh` CLI. */
export const defaultPrLinkDeps: PrLinkDeps = {
  async readPr(cwd, prNumber) {
    let out: string;
    try {
      out = execFileSync(
        'gh',
        ['pr', 'view', String(prNumber), '--json', 'state,mergedAt,headRefOid,statusCheckRollup'],
        boundedExecOptions({
          cwd,
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: 16 * 1024 * 1024,
          timeout: 60_000,
        }),
      );
    } catch (err) {
      const stderr = (err as { stderr?: unknown }).stderr;
      const said = (typeof stderr === 'string' ? stderr : String(stderr ?? '')).trim();
      // @sync-invariant none:input-shape a PR gh cannot read is refused before anything is written
      throw new CleoError(
        ExitCode.NOT_FOUND,
        `gh pr view ${prNumber} failed: ${said || (err instanceof Error ? err.message : String(err))}`,
        { fix: 'Check `gh auth status` and that the PR number belongs to this repository.' },
      );
    }
    const parsed = ghPrViewSchema.safeParse(JSON.parse(out));
    if (!parsed.success)
      // @sync-invariant none:input-shape an unreadable gh payload is refused before anything is written
      throw new CleoError(ExitCode.NOT_FOUND, `gh pr view ${prNumber} returned an unknown shape`, {
        fix: 'Update gh (`gh --version`) and retry.',
      });
    const head = parsed.data.headRefOid ?? '';
    return {
      headSha: /^[0-9a-f]{40}$/.test(head) ? head : null,
      state: parsed.data.state,
      ciState: ciStateOf(parsed.data.statusCheckRollup),
    };
  },
};

function isLink(v: unknown): v is TaskPrLink {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r['id'] === 'string' &&
    typeof r['taskId'] === 'string' &&
    typeof r['prNumber'] === 'number' &&
    typeof r['recordedAt'] === 'string' &&
    typeof r['ciState'] === 'string'
  );
}

/** The immutable PR receipts, before selecting only the newest per task. */
export async function prLinkHistory(
  projectRoot: string,
  taskIds?: readonly string[],
  limit = Number.MAX_SAFE_INTEGER,
): Promise<Iterable<TaskPrLink>> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const rows = await (await getTaskAccessor(projectRoot)).queryAuditLog({
    ...(taskIds !== undefined ? { taskIds } : {}),
    actions: [PR_LINK_ACTION],
    limit,
  });
  function* receipts() {
    for (const row of rows) {
      let v: unknown;
      try {
        v = JSON.parse(row.detailsJson ?? 'null');
      } catch {
        continue;
      }
      if (isLink(v) && v.taskId === row.taskId) yield v;
    }
  }
  return receipts();
}

/**
 * The newest stored snapshot of each PR linked to the tasks, by `taskId` then PR number.
 *
 * @param projectRoot - Project root.
 * @param taskIds - Tasks to inspect. Omit to include every task with a linked PR.
 * @param limit - Bound raw receipts for diagnostic hints only. Authority checks must use the full set.
 * @returns The newest link per task and PR in the inspected receipts.
 */
export async function latestPrLinks(
  projectRoot: string,
  taskIds?: readonly string[],
  limit = Number.MAX_SAFE_INTEGER,
): Promise<TaskPrLink[]> {
  const newest = new Map<string, TaskPrLink>();
  for (const v of await prLinkHistory(projectRoot, taskIds, limit)) {
    const key = `${v.taskId}#${v.prNumber}`;
    const seen = newest.get(key);
    if (seen === undefined || v.recordedAt >= seen.recordedAt) newest.set(key, v);
  }
  return [...newest.values()].sort(
    (a, b) => a.taskId.localeCompare(b.taskId) || a.prNumber - b.prNumber,
  );
}

/**
 * The tasks linked to these PRs.
 *
 * @param db - The project store.
 * @param prs - PR numbers.
 * @returns Their task ids.
 */
export function tasksLinkedToPrs(
  db: Pick<DatabaseSync, 'prepare'>,
  prs: readonly number[],
): string[] {
  return db
    .prepare(
      `SELECT DISTINCT task_id AS id FROM tasks_audit_log
        WHERE action = ? AND CASE WHEN json_valid(details_json)
          THEN json_extract(details_json, '$.prNumber') END IN (SELECT value FROM json_each(?))`,
    )
    .all(PR_LINK_ACTION, JSON.stringify(prs))
    .flatMap(({ id }) => (typeof id === 'string' ? [id] : []));
}

async function appendLink(
  projectRoot: string,
  link: Omit<TaskPrLink, 'id' | 'by' | 'recordedAt'>,
  env: NodeJS.ProcessEnv,
): Promise<TaskPrLink> {
  const { checkedEnvSessionId } = await import('../store/session-store.js');
  const sessionId = await checkedEnvSessionId(projectRoot, env);
  const row: TaskPrLink = {
    id: randomUUID(),
    ...link,
    by: env['CLEO_AGENT_ID'] || sessionId || 'unknown',
    recordedAt: new Date().toISOString(),
  };
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  await (await getTaskAccessor(projectRoot)).appendLog({
    action: PR_LINK_ACTION,
    taskId: row.taskId,
    actor: row.by,
    sessionId,
    timestamp: row.recordedAt,
    details: row,
  });
  return row;
}

/**
 * Link a PR to a task: read it from gh and record its number, head and CI state on the task.
 * Linking a PR that is already linked records a fresh snapshot.
 *
 * @param projectRoot - Project root.
 * @param input - The task and the PR.
 * @param deps - GitHub access.
 * @param env - Environment (who recorded it).
 * @returns The stored link.
 * @throws CleoError when the task does not exist or gh cannot read the PR.
 */
export async function linkTaskPr(
  projectRoot: string,
  input: { taskId: string; prNumber: number },
  deps: PrLinkDeps = defaultPrLinkDeps,
  env: NodeJS.ProcessEnv = process.env,
): Promise<TaskPrLink> {
  const [link] = await linkPrToTasks(
    projectRoot,
    { taskIds: [input.taskId], prNumber: input.prNumber },
    deps,
    env,
  );
  return link;
}

/**
 * Record a single PR snapshot for every distinct task in the selection.
 * Validate all tasks before the first write. Audit appends remain per task.
 *
 * @param projectRoot - Project root.
 * @param input - Task IDs and the PR they share.
 * @param deps - GitHub access.
 * @param env - Environment identifying the actor.
 * @returns Stored links in first-seen task order.
 */
export async function linkPrToTasks(
  projectRoot: string,
  input: { taskIds: readonly string[]; prNumber: number },
  deps: PrLinkDeps = defaultPrLinkDeps,
  env: NodeJS.ProcessEnv = process.env,
): Promise<TaskPrLink[]> {
  const ids = new Set(input.taskIds);
  if (!ids.size) return [];
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  for (const taskId of ids) {
    if ((await accessor.loadSingleTask(taskId)) === null)
      // @sync-invariant none:input-shape an unknown task is refused before anything is written
      throw new CleoError(ExitCode.NOT_FOUND, `Task ${taskId} not found`, {
        fix: 'cleo find "<title words>" --include-archive',
      });
  }
  const snap = await deps.readPr(projectRoot, input.prNumber);
  const links: TaskPrLink[] = [];
  for (const taskId of ids) {
    links.push(
      await appendLink(
        projectRoot,
        { taskId, prNumber: input.prNumber, ...snap, source: 'link' },
        env,
      ),
    );
  }
  return links;
}

/** The outcome of refreshing one linked PR. */
export interface PrLinkRefresh {
  /** The task. */
  taskId: string;
  /** The PR. */
  prNumber: number;
  /** True when the head, state or CI state changed and a new snapshot was recorded. */
  changed: boolean;
  /** The newest snapshot after the refresh, or null when gh could not read the PR. */
  link: TaskPrLink | null;
  /** Why the PR could not be read, when it could not. */
  error?: string;
}

/**
 * Refresh every PR linked to the tasks from gh. A PR whose head, state or CI state changed gets a
 * new snapshot; an unchanged one is left as it is. A PR gh cannot read is reported, never dropped.
 *
 * @param projectRoot - Project root.
 * @param taskIds - The tasks; omitted, every task with a linked PR.
 * @param deps - GitHub access.
 * @param env - Environment (who recorded it).
 * @returns One result per linked PR.
 */
export async function refreshPrLinks(
  projectRoot: string,
  taskIds?: readonly string[],
  deps: PrLinkDeps = defaultPrLinkDeps,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PrLinkRefresh[]> {
  const out: PrLinkRefresh[] = [];
  const reads = new Map<number, Promise<PrSnapshot>>();
  for (const prior of await latestPrLinks(projectRoot, taskIds)) {
    const base = { taskId: prior.taskId, prNumber: prior.prNumber };
    let snap: PrSnapshot;
    try {
      let read = reads.get(prior.prNumber);
      if (read === undefined) {
        read = deps.readPr(projectRoot, prior.prNumber);
        reads.set(prior.prNumber, read);
      }
      snap = await read;
    } catch (err) {
      out.push({
        ...base,
        changed: false,
        link: prior,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (
      snap.headSha === prior.headSha &&
      snap.state === prior.state &&
      snap.ciState === prior.ciState
    ) {
      out.push({ ...base, changed: false, link: prior });
      continue;
    }
    out.push({
      ...base,
      changed: true,
      link: await appendLink(projectRoot, { ...base, ...snap, source: 'refresh' }, env),
    });
  }
  return out;
}

/**
 * The PRs linked to the tasks as last read from gh, each with the task's counted review verdicts
 * on it. A verdict recorded on a head other than the PR's current head is `stale`.
 *
 * @param projectRoot - Project root.
 * @param taskIds - The tasks; omitted, every task with a linked PR.
 * @returns One entry per task and linked PR.
 */
export async function linkedPrsFor(
  projectRoot: string,
  taskIds?: readonly string[],
): Promise<LinkedPr[]> {
  const out: LinkedPr[] = [];
  for (const link of await latestPrLinks(projectRoot, taskIds)) {
    const verdicts: LinkedPrVerdict[] = (
      await reviewVerdictsFor(projectRoot, link.taskId, link.prNumber)
    ).map((v) => ({
      id: v.id,
      ac: v.ac,
      verdict: v.verdict,
      reviewer: v.reviewer,
      headSha: v.headSha,
      stale: link.headSha !== null && v.headSha !== link.headSha,
      createdAt: v.createdAt,
    }));
    out.push({
      taskId: link.taskId,
      prNumber: link.prNumber,
      headSha: link.headSha,
      state: link.state,
      ciState: link.ciState,
      refreshedAt: link.recordedAt,
      verdicts,
      staleVerdictCount: verdicts.filter((v) => v.stale).length,
    });
  }
  return out;
}
