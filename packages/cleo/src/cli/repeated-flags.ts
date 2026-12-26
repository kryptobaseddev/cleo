/**
 * Repeated flags and stray arguments on cleo add / cleo update (T14809).
 *
 * The argument parser keeps only the LAST value of a repeated string flag and
 * silently ignores extra positional words, so a second criterion was dropped
 * without a word (T14807 was filed with one criterion, and its PR named two that
 * did not exist). These helpers read every value from the raw argv and refuse
 * stray words.
 *
 * @task T14809
 */

import { parseAcceptanceCriteria } from '@cleocode/core/tasks/acceptance-input';

/** An argv word that is the next flag, not a value: --name or --name=value. */
const BARE_FLAG = /^--[A-Za-z][A-Za-z0-9-]*(=|$)/;

/**
 * Count occurrences of `--<name>` or `--<name>=...` in `rawArgs` before `--`,
 * skipping the value token following any space-separated flag in `valueFlags`
 * so a flag value such as `--reason "--task=x"` is never miscounted (T15473).
 *
 * @param rawArgs - Command raw argv (without the command name).
 * @param name - Flag name without leading dashes.
 * @param valueFlags - Other flags (with leading dashes) that consume the next token as a value.
 * @returns Number of real occurrences of `--<name>`.
 */
export function countFlagOccurrences(
  rawArgs: readonly string[],
  name: string,
  valueFlags: readonly string[] = [],
): number {
  const exact = `--${name}`;
  const prefix = `${exact}=`;
  const skipNext = new Set(valueFlags);
  let count = 0;
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i] ?? '';
    if (arg === '--') break;
    if (arg === exact || arg.startsWith(prefix)) {
      count += 1;
      if (arg === exact) i += 1;
      continue;
    }
    if (skipNext.has(arg)) i += 1;
  }
  return count;
}

/**
 * Parse and validate an optional single `--task T1,T2` selector against raw argv,
 * rejecting stray positionals, swallowed global value flags, repeated `--task` flags,
 * empty or dash-prefixed IDs, and duplicates without miscounting values of other
 * value-taking flags such as `--reason "--task=x"` (T15473).
 *
 * @param rawArgs - Command raw argv.
 * @param args - Parsed citty args containing `_` and optional `task`.
 * @param opts - Expected positional count, value-taking flags, and global value flags.
 * @returns `{ ok: true, ids }` (`undefined` when omitted) or `{ ok: false }`.
 */
export function parseSingleTaskScope(
  rawArgs: readonly string[],
  args: { _?: unknown; task?: string },
  opts: {
    declaredPositionals: number;
    valueFlags: readonly string[];
    globalValueFlags: readonly string[];
  },
): { ok: true; ids: string[] | undefined } | { ok: false } {
  const count = countFlagOccurrences(rawArgs, 'task', opts.valueFlags);
  const ids =
    typeof args.task === 'string' ? args.task.split(',').map((id) => id.trim()) : undefined;
  const globalSwallowed = rawArgs.some((arg) =>
    opts.globalValueFlags.some((f) => arg === `${f}=--task` || arg.startsWith(`${f}=--task=`)),
  );
  const badIds =
    ids && (ids.some((id) => !id || id.startsWith('-')) || new Set(ids).size !== ids.length);
  if (
    strayArguments(args, opts.declaredPositionals).length ||
    globalSwallowed ||
    count !== (ids ? 1 : 0) ||
    (args.task !== undefined && !ids) ||
    badIds
  ) {
    return { ok: false };
  }
  return { ok: true, ids };
}

/**
 * Every value given to a string flag, in order: the `--name value` and
 * `--name=value` forms, stopping at `--`.
 *
 * @param rawArgs - The command's raw argv (without the command name).
 * @param name - The flag name without dashes.
 * @returns The values, empty when the flag is absent.
 */
export function flagValues(rawArgs: readonly string[], name: string): string[] {
  return readFlags(rawArgs, name).values;
}

/** Collect aliases together in argv order and count missing values before the end-of-flags marker. */
export function readFlags(rawArgs: readonly string[], ...names: string[]) {
  const values: string[] = [];
  let count = 0;
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i] ?? '';
    if (arg === '--') break;
    const name = names.find((key) => arg === '--' + key || arg.startsWith('--' + key + '='));
    if (!name) continue;
    count++;
    if (arg === '--' + name) {
      const next = rawArgs[i + 1];
      // A bare flag name (--files, --files=x) is the next flag; anything else, including a
      // criterion that starts with "--" such as "--files only", is this flag's value.
      // A bare -- is the end of the flags, not a value; the next turn of the loop stops there.
      if (next !== undefined && next !== '--' && !BARE_FLAG.test(next)) {
        values.push(next);
        i++;
      }
    } else {
      values.push(arg.slice(name.length + 3));
    }
  }
  return { count, values };
}

/**
 * The acceptance criteria text for a command: every `--acceptance` value joined
 * with `|`, so a repeated flag adds criteria instead of replacing them.
 *
 * @param parsed - The parser's single value (the last one given), or undefined.
 * @param rawArgs - The command's raw argv.
 * @returns The joined criteria (a repeated one, ignoring case and spacing, once), or the parsed value when argv has no flag text.
 */
export function mergedAcceptance(
  parsed: string | undefined,
  rawArgs: readonly string[],
): string | undefined {
  const all = flagValues(rawArgs, 'acceptance');
  if (all.length === 0) return parsed;
  // Split every value into its criteria first (bracket and quote aware), so "a|b" given with
  // "a" is a, b. A criterion repeated, ignoring case and surrounding space, is kept once, in
  // the spelling it was first given.
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const value of all) {
    for (const criterion of parseAcceptanceCriteria(value)) {
      const key = criterion.trim().toLowerCase();
      if (key.length === 0 || seen.has(key)) continue;
      seen.add(key);
      kept.push(criterion);
    }
  }
  // Join with a pipe unless that would split a criterion again (a pipe of its own that no
  // bracket protects, from a JSON array); then hand the list on as JSON.
  const joined = kept.join('|');
  const again = parseAcceptanceCriteria(joined);
  const same = again.length === kept.length && again.every((c, i) => c === kept[i]);
  return same ? joined : JSON.stringify(kept);
}

/**
 * The positional words after the ones the command declares (the title or task
 * id, and for `cleo note` the note text), which it would otherwise ignore.
 *
 * @param args - The parsed args (`_` holds every positional word).
 * @param declared - How many leading positionals the command reads (default 1).
 * @returns The ignored words.
 */
export function strayArguments(args: { _?: unknown }, declared = 1): string[] {
  const all = Array.isArray(args._) ? (args._ as unknown[]).map(String) : [];
  return all.slice(declared);
}

/**
 * The refusal message for stray words.
 *
 * @param command - The command name, as typed after `cleo`.
 * @param stray - The ignored words.
 * @param hint - How to pass them instead (defaults to the title/criteria advice of add and update).
 */
export function strayArgumentsMessage(
  command: string,
  stray: readonly string[],
  hint = 'Quote the title as one argument, and give several criteria as one --acceptance "A|B" or repeat --acceptance.',
): string {
  return (
    'cleo ' +
    command +
    ' got extra argument(s) it would ignore: ' +
    stray.map((s) => JSON.stringify(s)).join(', ') +
    '. ' +
    hint
  );
}
