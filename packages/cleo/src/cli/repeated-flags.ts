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

/** An argv word that is the next flag, not a value: --name or --name=value. */
const BARE_FLAG = /^--[A-Za-z][A-Za-z0-9-]*(=|$)/;

/**
 * Every value given to a string flag, in order: the `--name value` and
 * `--name=value` forms, stopping at `--`.
 *
 * @param rawArgs - The command's raw argv (without the command name).
 * @param name - The flag name without dashes.
 * @returns The values, empty when the flag is absent.
 */
export function flagValues(rawArgs: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i] ?? '';
    if (arg === '--') break;
    if (arg === '--' + name) {
      const next = rawArgs[i + 1];
      // A bare flag name (--files, --files=x) is the next flag; anything else, including a
      // criterion that starts with "--" such as "--files only", is this flag's value.
      if (next !== undefined && !BARE_FLAG.test(next)) {
        values.push(next);
        i++;
      }
    } else if (arg.startsWith('--' + name + '=')) {
      values.push(arg.slice(name.length + 3));
    }
  }
  return values;
}

/**
 * The acceptance criteria text for a command: every `--acceptance` value joined
 * with `|`, so a repeated flag adds criteria instead of replacing them.
 *
 * @param parsed - The parser's single value (the last one given), or undefined.
 * @param rawArgs - The command's raw argv.
 * @returns The joined criteria (a repeated identical value once), or the parsed value when argv has no flag text.
 */
export function mergedAcceptance(
  parsed: string | undefined,
  rawArgs: readonly string[],
): string | undefined {
  const all = flagValues(rawArgs, 'acceptance');
  if (all.length === 0) return parsed;
  // The same criterion given twice is kept once, in the order first given.
  return [...new Set(all)].join('|');
}

/**
 * The positional words after the first (the title or task id), which the
 * command would otherwise ignore.
 *
 * @param args - The parsed args (`_` holds every positional word).
 * @returns The ignored words.
 */
export function strayArguments(args: { _?: unknown }): string[] {
  const all = Array.isArray(args._) ? (args._ as unknown[]).map(String) : [];
  return all.slice(1);
}

/** The refusal message for stray words. */
export function strayArgumentsMessage(command: string, stray: readonly string[]): string {
  return (
    'cleo ' +
    command +
    ' got extra argument(s) it would ignore: ' +
    stray.map((s) => JSON.stringify(s)).join(', ') +
    '. Quote the title as one argument, and give several criteria as one --acceptance "A|B" or repeat --acceptance.'
  );
}
