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

/** Longest stored wait trigger (T14997): one line a board can show. */
const WAITING_FOR_MAX = 240;

/**
 * Parse a `waitingFor` input (T14997): the party or condition that ends a
 * wait. An empty string or `null` clears it.
 *
 * @param value - Raw input.
 * @returns The trimmed text, `null` to clear, or undefined when absent.
 * @throws CleoError E_VALIDATION when longer than 240 characters.
 */
export function parseWaitingFor(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  const text = value === null ? '' : value.trim();
  if (text === '' || text === WAITING_ON_CLEAR) return null;
  if (text.length <= WAITING_FOR_MAX) return text;
  // @sync-invariant none:input-shape waitingFor is one line of at most 240 characters before any write
  throw new CleoError(
    ExitCode.VALIDATION_ERROR,
    `waitingFor must be at most ${WAITING_FOR_MAX} characters`,
    {
      fix: 'Pass --waiting-for with a short party or condition, e.g. "kimi-dev replies" or "#3199 merged"',
      details: {
        field: 'waitingFor',
        expected: `<= ${WAITING_FOR_MAX} chars`,
        actual: text.length,
      },
    },
  );
}

/**
 * Parse a `waitingUntil` input (T14997): when to look at the wait again. Any
 * date `Date.parse` reads is stored as ISO-8601 UTC; an empty string,
 * {@link WAITING_ON_CLEAR} or `null` clears it.
 *
 * @param value - Raw input.
 * @returns The ISO instant, `null` to clear, or undefined when absent.
 * @throws CleoError E_VALIDATION when the value is not a date.
 */
export function parseWaitingUntil(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  const text = value === null ? '' : value.trim();
  if (text === '' || text === WAITING_ON_CLEAR) return null;
  const ms = Date.parse(text);
  if (Number.isFinite(ms)) return new Date(ms).toISOString();
  // @sync-invariant none:input-shape waitingUntil must be a date before any write
  throw new CleoError(ExitCode.VALIDATION_ERROR, 'waitingUntil must be a date', {
    fix: 'Pass --waiting-until with an ISO-8601 date, e.g. 2026-12-17T09:00:00Z',
    details: { field: 'waitingUntil', expected: 'ISO-8601 date', actual: text },
  });
}

/**
 * Refuse a wait trigger on a task that waits on nothing (T14997): the trigger
 * says what ends a wait, so it needs `waitingOn` first. Clearing is always allowed.
 *
 * @param waitingOn - The task's waiting-on value after this update.
 * @param waitingFor - The parsed `waitingFor` input.
 * @param waitingUntil - The parsed `waitingUntil` input.
 * @throws CleoError E_VALIDATION when a trigger is set and `waitingOn` is null.
 */
export function assertWaitTrigger(
  waitingOn: TaskWaitingOn | null,
  waitingFor: string | null | undefined,
  waitingUntil: string | null | undefined,
): void {
  const setting = (waitingFor ?? null) !== null || (waitingUntil ?? null) !== null;
  if (!setting || waitingOn !== null) return;
  // @sync-invariant none:input-shape a wait trigger needs waitingOn before any write
  throw new CleoError(ExitCode.VALIDATION_ERROR, 'a wait trigger needs --waiting-on', {
    fix: `Pass --waiting-on with one of: ${TASK_WAITING_ON.join(', ')} together with --waiting-for or --waiting-until`,
    details: { field: 'waitingOn', expected: TASK_WAITING_ON.join(', '), actual: null },
  });
}
