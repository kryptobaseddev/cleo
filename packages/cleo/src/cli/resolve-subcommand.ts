/**
 * Subcommand resolution helper for `--help` rendering (T9765).
 *
 * Citty 0.2.1's `runMain` walks the subcommand tree before calling
 * `showUsage` so `cleo <group> <verb> --help` renders the verb-specific help
 * — but our LAFS-wrapped `runMainWithLafsEnvelope` (packages/cleo/src/cli/index.ts)
 * needs the same behaviour. Citty exports neither `resolveSubCommand` nor
 * `resolveValue`, so we mirror them here.
 *
 * Lives in its own module so the unit test (`__tests__/resolve-subcommand.test.ts`)
 * can import the helper without triggering `index.ts`'s top-level
 * `void startCli()` invocation.
 *
 * @packageDocumentation
 */

import type { ArgsDef, CommandDef } from 'citty';

/**
 * Resolve a lazily-defined value (function, promise, or plain) — mirrors
 * citty's internal `resolveValue` helper. Used by {@link resolveSubCommandForHelp}
 * to read `cmd.subCommands` which may be a function thunk or promise
 * (see `lazyCommand`).
 *
 * @internal
 */
async function resolveLazyValue<T>(input: T | (() => T | Promise<T>) | Promise<T>): Promise<T> {
  if (typeof input === 'function') {
    return resolveLazyValue((input as () => T | Promise<T>)());
  }
  return Promise.resolve(input as T | Promise<T>);
}

/**
 * Walk the subcommand tree to locate the leaf command referenced by `rawArgs`,
 * returning `[leafCmd, parentCmd]` for citty's `showUsage`, then the command words
 * that led there.
 *
 * Mirrors citty 0.2.1's internal `resolveSubCommand` (which is NOT re-exported)
 * so we can render verb-specific `--help` for nested groups like
 * `cleo release plan --help`. Each step:
 *
 *   1. Resolve `cmd.subCommands` (possibly lazy via `lazyCommand`).
 *   2. Find the first non-flag token in `rawArgs` — that names the subcommand.
 *   3. If it matches a known subcommand, recurse one level deeper with the
 *      remainder of `rawArgs` (slice past the matched token).
 *   4. Stop when no further subcommand matches, returning the current node.
 *
 * Bare `--help` (e.g. `cleo --help`) resolves to `[rootCmd, undefined]`
 * unchanged. Unknown subcommand names also stop the walk — citty's runCommand
 * surfaces the "Unknown command" error elsewhere.
 *
 * @param cmd     - The root command definition.
 * @param rawArgs - Argument vector to inspect (typically `process.argv.slice(2)`).
 * @returns Tuple of `[matched-command, its-immediate-parent | undefined, command-words]`.
 *          The parent is `undefined` when the match is the root itself.
 */
export async function resolveSubCommandForHelp(
  cmd: CommandDef,
  rawArgs: string[],
): Promise<[CommandDef, CommandDef | undefined, string[]]> {
  let current: CommandDef = cmd;
  let parent: CommandDef | undefined;
  let remaining: string[] = [...rawArgs];
  const path: string[] = [];

  while (true) {
    const subCommands = (await resolveLazyValue(current.subCommands)) as
      | Record<string, CommandDef>
      | undefined;
    if (!subCommands || Object.keys(subCommands).length === 0) return [current, parent, path];

    const subIndex = remaining.findIndex((arg) => !arg.startsWith('-'));
    if (subIndex < 0) return [current, parent, path];

    const subName = remaining[subIndex];
    if (subName === undefined || !(subName in subCommands)) return [current, parent, path];

    const next = (await resolveLazyValue(subCommands[subName])) as CommandDef | undefined;
    if (!next) return [current, parent, path];

    parent = current;
    current = next;
    path.push(subName);
    remaining = remaining.slice(subIndex + 1);
  }
}

/**
 * The one-line usage of the command `rawArgs` names, for the `fix` of an
 * argument error: every required argument, and the one the error names (a
 * command may need it only in some modes and so declare it optional).
 *
 * @param cmd     - The root command definition.
 * @param rawArgs - argv after `cleo`.
 * @param message - The argument error's message.
 * @returns For example `Usage: cleo import <file> [options]`.
 *
 * @task T16410
 */
export async function usageLine(
  cmd: CommandDef,
  rawArgs: string[],
  message: string,
): Promise<string> {
  const [leaf, , path] = await resolveSubCommandForHelp(cmd, rawArgs);
  const schema = ((await resolveLazyValue(leaf.args)) as ArgsDef | undefined) ?? {};
  const missing = /positional argument: (\S+)$/.exec(message)?.[1];
  const words = Object.entries(schema).flatMap(([name, def]) => {
    if (def.type === 'positional') {
      const required = def.required !== false && def.default === undefined;
      return required || name.toUpperCase() === missing ? [`<${name}>`] : [`[${name}]`];
    }
    return def.required ? [`--${name} <${def.valueHint ?? name}>`] : [];
  });
  return ['Usage: cleo', ...path, ...words, '[options]'].join(' ');
}
