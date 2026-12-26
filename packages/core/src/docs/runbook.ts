/**
 * Task runbooks (T15039): the runnable procedure a task's work depends on.
 *
 * Recovery after a restart depends on runnable procedures (queries, commands,
 * schedules). A handoff that says "the sweep query is in T4012" is only as good
 * as T4012 actually carrying it. A runbook is ONE `runbook` doc per task
 * (D11272: updated in place with `cleo docs update`, never a second doc),
 * stored in the docs SSoT and surfaced by `cleo show` and `cleo focus`.
 *
 * Body convention: every fenced code block is one runnable command or query,
 * and a `Schedule: <when>` line (or the first line under a `## Schedule`
 * heading) says when to run them.
 *
 * @task T15039
 */

import type { TaskRunbook } from '@cleocode/contracts/operations/tasks.js';
import { createDocsReadModel, type ResolvedDoc } from './docs-read-model.js';

/** The doc kind a runbook is stored under. */
export const RUNBOOK_DOC_KIND = 'runbook';

const SCHEDULE_LINE_RE =
  /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?schedule(?:\*\*)?[ \t]*:[ \t]*(?:\*\*[ \t]*)?(\S.*?)[ \t]*$/im;
const SCHEDULE_HEADING_RE = /^#{1,6}[ \t]+schedule[ \t]*\n+[ \t]*(\S.*?)[ \t]*$/im;
const FENCE_RE = /^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm;

/** The runnable parts of a runbook body. */
export interface ParsedRunbook {
  /** When to run it, or `null` when the body names no schedule. */
  schedule: string | null;
  /** Each fenced code block, trimmed; empty blocks are skipped. */
  commands: string[];
}

/**
 * Parse a runbook body into its schedule and commands.
 *
 * @param body - Markdown body of a runbook doc.
 * @returns The schedule line and the fenced command blocks.
 * @example
 * ```ts
 * parseRunbook('Schedule: hourly\n\n```sh\ncleo find sweep\n```\n');
 * // { schedule: 'hourly', commands: ['cleo find sweep'] }
 * ```
 * @task T15039
 */
export function parseRunbook(body: string): ParsedRunbook {
  const commands: string[] = [];
  for (const match of body.matchAll(FENCE_RE)) {
    const block = (match[2] ?? '').trim();
    if (block !== '') commands.push(block);
  }
  // A schedule inside a code block is a command's text, not the runbook's schedule.
  const prose = body.replace(FENCE_RE, '');
  const schedule =
    SCHEDULE_LINE_RE.exec(prose)?.[1] ?? SCHEDULE_HEADING_RE.exec(prose)?.[1] ?? null;
  return { schedule, commands };
}

async function runbookDocs(projectRoot: string, taskId: string): Promise<ResolvedDoc[]> {
  const model = createDocsReadModel(projectRoot);
  try {
    return await model.resolveByOwner(taskId, { kind: RUNBOOK_DOC_KIND });
  } finally {
    model.close();
  }
}

/**
 * Whether a task carries a runbook doc.
 *
 * @param projectRoot - Absolute project root.
 * @param taskId - Task id (`T####`).
 * @returns `true` when a `runbook` doc is attached to the task.
 * @task T15039
 */
export async function taskHasRunbook(projectRoot: string, taskId: string): Promise<boolean> {
  return (await runbookDocs(projectRoot, taskId)).length > 0;
}

/**
 * Read a task's runbook: its slug, schedule and commands.
 *
 * @param projectRoot - Absolute project root.
 * @param taskId - Task id (`T####`).
 * @returns The runbook, or `null` when the task carries none.
 * @task T15039
 */
export async function readTaskRunbook(
  projectRoot: string,
  taskId: string,
): Promise<TaskRunbook | null> {
  const model = createDocsReadModel(projectRoot);
  try {
    const docs = await model.resolveByOwner(taskId, { kind: RUNBOOK_DOC_KIND });
    // One runbook per task (D11272); with legacy duplicates the newest wins.
    const doc = [...docs].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (doc === undefined) return null;
    const ref = doc.slug ?? doc.id;
    const body = await model.fetchContent(doc);
    const parsed = body === null ? { schedule: null, commands: [] } : parseRunbook(body);
    return {
      attachmentId: doc.id,
      slug: doc.slug,
      title: doc.title,
      schedule: parsed.schedule,
      commands: parsed.commands,
      fetch: `cleo docs fetch ${ref} --content`,
    };
  } finally {
    model.close();
  }
}

/** Why `cleo docs add --type runbook` is refused. */
export interface RunbookAddRefusal {
  /** What is wrong. */
  message: string;
  /** The command that does it right. */
  fix: string;
  /** The task's existing runbook, when that is the reason. */
  existing: { slug: string | null; attachmentId: string } | null;
}

/**
 * Check a `docs add --type runbook`: a runbook belongs to a task, and a task
 * has one runbook, updated in place (D11272).
 *
 * @param projectRoot - Absolute project root.
 * @param ownerId - The owner the doc would be attached to.
 * @returns The refusal, or `null` when the add may proceed.
 * @task T15039
 */
export async function runbookAddRefusal(
  projectRoot: string,
  ownerId: string,
): Promise<RunbookAddRefusal | null> {
  if (!/^T\d+$/.test(ownerId)) {
    return {
      message: `A runbook belongs to a task; ${ownerId} is not a task id`,
      fix: 'cleo docs add <T####> --type runbook --slug <name> --content -',
      existing: null,
    };
  }
  const [doc] = await runbookDocs(projectRoot, ownerId);
  if (doc === undefined) return null;
  const ref = doc.slug ?? doc.id;
  return {
    message: `${ownerId} already has runbook ${ref}; a task has one runbook, updated in place`,
    fix: `cleo docs update ${ref} --file <runbook.md>`,
    existing: { slug: doc.slug, attachmentId: doc.id },
  };
}
