/**
 * Lane-owned task hygiene (T14921).
 *
 * A task titled by the agent lane that runs it ("codex-2: fix the importer")
 * hides under its goal epic: search, dedupe and the board all read the lane,
 * not the work. `cleo add` and `cleo update` warn when a title starts with a
 * registered agent name. What the task waits on is a field (`waitingOn`), not
 * title text, so `cleo resume` can group the board by it.
 *
 * @task T14921
 */

import { TASK_WAITING_ON } from '@cleocode/contracts/enums';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { TaskWaitingOn } from '@cleocode/contracts/task.js';
import { CleoError } from '../errors.js';

/** Value that clears `waitingOn` on update. */
export const WAITING_ON_CLEAR = 'none';

/** Shortest agent name matched, so a one- or two-letter name never flags every title. */
const MIN_AGENT_NAME_LENGTH = 3;

/** Leading punctuation a lane prefix is often wrapped in: `[codex-2]`, `(lead)`, `@agent`. */
const LEADING_WRAPPERS = /^[\s[(<{@#*_`'"]+/;

/** A character that continues a name, so `cleo-prime` does not match `cleo-primer`. */
const NAME_CHAR = /[\p{L}\p{N}_-]/u;

/**
 * The registered agent name a title starts with, if any (case-insensitive,
 * whole name, after leading brackets or `@`). The longest match wins.
 *
 * @param title - Task title.
 * @param agentNames - Registered agent ids and names.
 * @returns The matched name as registered, or null.
 * @example
 * ```ts
 * agentNameInTitle('[codex-2] fix importer', ['codex-2']); // 'codex-2'
 * agentNameInTitle('Codex-2 importer', ['codex']);          // null
 * ```
 */
export function agentNameInTitle(title: string, agentNames: readonly string[]): string | null {
  const head = title.replace(LEADING_WRAPPERS, '').toLowerCase();
  let match: string | null = null;
  for (const name of agentNames) {
    const needle = name.trim().toLowerCase();
    if (needle.length < MIN_AGENT_NAME_LENGTH || !head.startsWith(needle)) continue;
    const next = head.charAt(needle.length);
    if (next && NAME_CHAR.test(next)) continue;
    if (!match || name.trim().length > match.length) match = name.trim();
  }
  return match;
}

/**
 * The advisory warning for a title that starts with a registered agent name.
 * Fail-open: an unreadable agent registry yields no warning, never a refusal.
 *
 * @param title - Task title.
 * @param readAgentNames - Registry reader (tests replace it).
 * @returns The warning, or undefined when the title names no agent.
 */
export async function agentTitleWarning(
  title: string,
  readAgentNames: () => Promise<string[]> = defaultAgentNames,
): Promise<string | undefined> {
  let names: string[];
  try {
    names = await readAgentNames();
  } catch {
    return undefined;
  }
  const name = agentNameInTitle(title, names);
  if (!name) return undefined;
  return (
    `Title starts with agent name '${name}': title the work, not the lane. ` +
    `Ownership is the claim (cleo claim); record a wait with --waiting-on ${TASK_WAITING_ON.join('|')}.`
  );
}

/** Registered agent ids and names from the global agent registry. */
async function defaultAgentNames(): Promise<string[]> {
  const { listRegisteredAgentNames } = await import('../store/agent-registry-accessor.js');
  return listRegisteredAgentNames();
}

/**
 * Parse a `waitingOn` input: one of {@link TASK_WAITING_ON}, or (update only)
 * {@link WAITING_ON_CLEAR} / `null` to clear it.
 *
 * @param value - Raw input.
 * @param allowClear - Whether `none` / `null` may clear the field (update).
 * @returns The value, `null` to clear, or undefined when absent.
 * @throws CleoError E_VALIDATION when the value is not allowed.
 */
export function parseWaitingOn(
  value: string | null | undefined,
  allowClear: boolean,
): TaskWaitingOn | null | undefined {
  if (value === undefined) return undefined;
  if (allowClear && (value === null || value === WAITING_ON_CLEAR)) return null;
  const known = TASK_WAITING_ON.find((option) => option === value);
  if (known) return known;
  const valid = [...TASK_WAITING_ON, ...(allowClear ? [WAITING_ON_CLEAR] : [])].join(', ');
  // @sync-invariant none:input-shape waitingOn must be a TASK_WAITING_ON value before any write
  throw new CleoError(ExitCode.VALIDATION_ERROR, `waitingOn must be one of: ${valid}`, {
    fix: `Pass --waiting-on with one of: ${valid}`,
    details: { field: 'waitingOn', expected: valid, actual: value },
  });
}
