/** Compare an immutable run's explicit proof targets with current board rows (T16670). */
import type { AcRow } from '@cleocode/contracts';
import { GOAL_AC_REF_REGEX } from '@cleocode/contracts/goal-contract-schema.js';
import { isStoredAcceptanceGate } from '../store/converters.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { safeParseJson } from '../store/parsers.js';
import { GOAL_ID } from './draft-paths.js';

type Linked = { readonly statement: string; readonly proves?: readonly string[] };

/** Count each target once. A task may have many checks for one AC and unrelated invariants. */
export async function criterionChanges(
  root: string,
  slug: string,
  criteria: readonly Linked[],
  onStoreRead?: () => void,
): Promise<string | undefined> {
  const unavailable =
    'Task criteria could not be compared. Check cleo goal status before continuing.';
  try {
    const targets = new Map<string, Set<string>>();
    const tasks = new Set<string>();
    for (const { statement, proves } of criteria) {
      if (!proves?.length) continue;
      if (!Array.isArray(proves)) return unavailable;
      for (const ref of proves) {
        if (typeof ref !== 'string' || !GOAL_AC_REF_REGEX.test(ref)) return unavailable;
        const key = ref.split('@')[0] ?? '';
        tasks.add(key.slice(0, key.indexOf('#')));
        const words = targets.get(key) ?? new Set<string>();
        words.add(statement.trim());
        targets.set(key, words);
      }
    }
    if (!tasks.size) return undefined;
    if (!GOAL_ID.test(slug)) return unavailable;
    onStoreRead?.();
    const accessor = await getTaskAccessor(root);
    const ids = [...tasks];
    const rows: AcRow[] = accessor.getAcRowsForTasks ? await accessor.getAcRowsForTasks(ids) : [];
    if (!accessor.getAcRowsForTasks)
      for (const id of ids) rows.push(...(await accessor.getAcRows(id)));
    // An ordinal alone cannot establish what was removed from an absent legacy task.
    const present = new Set(rows.map((row) => row.taskId));
    for (const id of ids) {
      if (present.has(id) || (await accessor.loadSingleTask(id))) continue;
      for (const key of targets.keys()) if (key.startsWith(`${id}#AC`)) targets.delete(key);
    }

    let added = 0,
      changed = 0,
      first = '';
    for (const row of rows) {
      const uuid = `${row.taskId}#${row.id}`;
      const alias = `${row.taskId}#AC${row.ordinal}`;
      const names = [targets.get(uuid), targets.get(alias)];
      targets.delete(uuid);
      targets.delete(alias);
      if (!names[0] && !names[1]) {
        added++;
        first ||= alias;
        continue;
      }
      let text = row.text.trim();
      if (row.kind === 'evidence_bound') {
        const gate = safeParseJson(text);
        if (!isStoredAcceptanceGate(gate)) return unavailable;
        const { gateStatement } = await import('./draft.js');
        text = gateStatement(gate);
      }
      if (names.some((words) => words && (words.size !== 1 || !words.has(text)))) {
        changed++;
        first ||= alias;
      }
    }
    if (!added && !changed && !targets.size) return undefined;
    first ||= targets.keys().next().value ?? '';
    return `Task criteria — ${added} unlinked, ${changed} changed, ${targets.size} missing (${first}). After review use cleo-goal amend ${slug} --file revised.yaml --reason "Align task criteria" (Goal 0.16+).`;
  } catch {
    // An unavailable store must never turn a successful takeover into a failed reply.
    return unavailable;
  }
}
