/**
 * The merged PRs whose tasks the merge sweep has not closed yet (T16543), for `cleo briefing`
 * and the lead board. A leaf: it reads what the sweep recorded and never asks GitHub, so a merge
 * no sweep has listed yet is not in it.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { resolveStoreCleoDir } from '../paths.js';
import { getTaskAccessor } from '../store/data-accessor.js';

/** The merge sweep's throttle, cursor and waiting list, under `.cleo/`. */
export const SWEEP_STATE_FILE = 'merge-sweep.json';

/** A merge the sweep first saw this long ago should be closed. */
export const MERGE_UNCLOSED_AFTER_MS = 15 * 60_000;

/** PRs, and open tasks per PR, named in full. */
const SHOWN = 3;

/** The notice in full, and with only the first PR for a crowded board. */
export interface UnclosedMerges {
  full: string;
  brief: string;
}

/**
 * Name the merged PRs that still have open tasks 15 minutes after the sweep first saw them.
 * Only a PR with a task known to be open is named, newest first. One the sweep never judged is
 * counted after them, because nothing local says what became of its tasks; the newest of those
 * is named when no PR with an open task is known.
 *
 * @param projectRoot - Project root, or a linked worktree of it.
 * @param now - Current time in ms (tests).
 * @returns The notice, or null when every merge is closed or none is recorded.
 * @example
 * ```ts
 * const merges = await unclosedMerges(root);
 * if (merges) warnings.push(merges.full);
 * ```
 */
export async function unclosedMerges(
  projectRoot: string,
  now = Date.now(),
): Promise<UnclosedMerges | null> {
  let state: {
    waiting?: Record<string, { firstAt?: string; lines?: Array<{ taskId: string }> }>;
  };
  try {
    state = JSON.parse(
      readFileSync(join(resolveStoreCleoDir(projectRoot), SWEEP_STATE_FILE), 'utf-8'),
    );
  } catch {
    return null; // No sweep ran here yet, or the next one rewrites a damaged file.
  }
  // An older plain-number list has no `firstAt`, so nothing in it is old enough.
  const due = Object.entries(state?.waiting ?? {})
    .filter(([, pr]) => now - Date.parse(pr?.firstAt ?? '') >= MERGE_UNCLOSED_AFTER_MS)
    .map(([number, pr]) => ({
      number: Number(number),
      tasks: [...new Set((pr.lines ?? []).map((line) => line.taskId))],
    }))
    .sort((a, b) => b.number - a.number);
  if (due.length === 0) return null;
  const accessor = await getTaskAccessor(projectRoot);
  const ids = [...new Set(due.flatMap((pr) => pr.tasks))];
  const open = new Set(
    (await accessor.loadTasks(ids, { summary: true }))
      .filter((task) => !TERMINAL_TASK_STATUSES.has(task.status))
      .map((task) => task.id),
  );
  const unjudged = due.filter((pr) => pr.tasks.length === 0);
  const named = due.flatMap(({ number, tasks }) => {
    const left = tasks.filter((id) => open.has(id));
    if (left.length === 0) return [];
    const more = left.length > SHOWN ? ` and ${left.length - SHOWN} more` : '';
    return [{ number, text: `#${number} (${left.slice(0, SHOWN).join(', ')}${more})` }];
  });
  const first = named[0] ?? unjudged[0];
  if (!first) return null;
  const say = (shown: number): string => {
    const list = named.slice(0, shown).map((pr) => pr.text);
    if (named.length > shown) list.push(`${named.length - shown} more`);
    if (named.length === 0) {
      list.push(`#${first.number} (not judged yet)`);
      if (unjudged.length > 1) list.push(`${unjudged.length - 1} more not judged yet`);
    } else if (unjudged.length > 0) list.push(`${unjudged.length} not judged yet`);
    return `W_MERGES_UNCLOSED: not closed 15 min after the merge: ${list.join(', ')}. Run cleo done --from-merge ${first.number}`;
  };
  return { full: say(SHOWN), brief: say(1) };
}
