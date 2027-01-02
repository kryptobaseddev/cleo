/**
 * Strict flag validator for citty-based CLI commands.
 *
 * citty 0.2.1 hard-codes `parseArgs({ strict: false })` (see
 * `node_modules/.pnpm/citty@0.2.1/node_modules/citty/dist/index.mjs:81`),
 * which causes unknown flags to be silently absorbed as positional values.
 * That behaviour is the root cause of T10238 — `cleo docs add T123 path.md
 * --title 'X' --slug s` accepted `--title` as a positional and silently
 * dropped it instead of failing loudly.
 *
 * This module provides {@link assertKnownFlags}: a pre-parse pass over the
 * raw argv that checks every long flag (`--name`) and short flag (`-x`)
 * against the citty `args:` schema for the current command and throws a
 * structured `E_UNKNOWN_FLAG` error with Levenshtein "did you mean"
 * suggestions when an unknown flag is found.
 *
 * Usage pattern in a citty command's `run` block:
 *
 * ```ts
 * async run({ args, rawArgs }) {
 *   try {
 *     assertKnownFlags(rawArgs, addCommand.args, 'docs add');
 *   } catch (err) {
 *     if (err instanceof UnknownFlagError) {
 *       cliError(err.message, ExitCode.VALIDATION_ERROR, {
 *         name: err.code,
 *         fix: err.fix,
 *         alternatives: err.suggestions.map((s) => ({ action: s, command: s })),
 *       });
 *       process.exit(ExitCode.VALIDATION_ERROR);
 *     }
 *     throw err;
 *   }
 *   // ...rest of the handler
 * }
 * ```
 *
 * @task T10359 (T-E3.1)
 * @epic T10291 (E3-DOCS-CLI-HARDENING)
 * @saga T10288 (SG-DOCS-INTEGRITY)
 * @adr ADR-083
 * @closes T10238
 */

import type { ArgDef } from 'citty';
import { didYouMean } from './did-you-mean.js';

/**
 * Loose schema shape accepted by {@link assertKnownFlags}.
 *
 * citty types `command.args` as `Resolvable<ArgsDef>` (i.e.
 * `ArgsDef | Promise<ArgsDef> | (() => ArgsDef) | (() => Promise<ArgsDef>)`)
 * even though in practice every consumer in this repo declares `args:` as a
 * literal object. We accept the looser shape here so callers can pass
 * `commandName.args` directly without a cast — the runtime narrows to the
 * literal record before scanning.
 *
 * @task T10359
 */
export type CittyArgsSchema =
  | Record<string, ArgDef>
  | Promise<Record<string, ArgDef>>
  | (() => Record<string, ArgDef>)
  | (() => Promise<Record<string, ArgDef>>)
  | undefined;

/**
 * Stable LAFS error code emitted when a CLI command receives a flag that
 * is not declared in its citty `args:` schema.
 *
 * @task T10359
 */
export const E_UNKNOWN_FLAG = 'E_UNKNOWN_FLAG' as const;

/**
 * Flags consumed by the CLI entry point rather than by any single command.
 *
 * `packages/cleo/src/cli/index.ts` strips these from argv before citty ever
 * sees them, so no command declares them in its own `args` — which means a
 * generic strict-flag guard MUST treat them as known or it would reject every
 * invocation that passes `--json`.
 *
 * This is the SSoT for that set. `index.ts` is asserted against it by
 * `strict-flags-chokepoint.test.ts`, because a second hand-maintained list of
 * global flags is exactly the divergence this whole cluster has been about —
 * a guard whose allowlist drifts from the parser would start rejecting valid
 * flags, which is worse than the silence it replaced.
 *
 * @task T12139
 */
/**
 * Flags REMOVED from a command, mapped to the guidance that replaces them.
 *
 * A retired flag is REJECTED like any other unknown flag — but with the
 * remedy substituted for the did-you-mean, because the caller's problem is
 * not a typo: the mechanism they remember is gone.
 *
 * @remarks
 * T12139 — my first attempt let these flags PASS THROUGH, on the assumption
 * that dispatch's purpose-built `E_FLAG_REMOVED` would fire and say something
 * better. Measured against the built binary, it does not:
 * `packages/cleo/src/cli/commands/complete.ts` never forwards `force` to
 * dispatch at all, so `E_FLAG_REMOVED` (`dispatch/domains/tasks.ts`) is
 * reachable only by direct SDK/dispatch callers. From the CLI, `--force` was
 * silently ignored and the caller then got an unrelated failure — an evidence
 * gate or pending-children error that says nothing about the flag they passed.
 *
 * Passing it through would therefore have restored EXACTLY the defect this
 * guard exists to remove: a flag accepted and silently discarded. So the flag
 * is rejected, and the rejection carries the replacement mechanism instead of
 * a spelling suggestion.
 *
 * That `E_FLAG_REMOVED` is unreachable from the CLI is its own defect, filed
 * separately — surfacing removal guidance from the CLI is a different change
 * from validating flags.
 *
 * @task T12139
 */
export const RETIRED_FLAG_GUIDANCE: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  [
    'complete',
    new Map([
      [
        '--force',
        '--force was removed by ADR-051. Record evidence instead: `cleo verify <id> --gate <gate> --evidence "<atoms>"`, then `cleo complete <id>`. For an audited emergency bypass, set CLEO_OWNER_OVERRIDE=1 on verify.',
      ],
    ]),
  ],
  [
    'safestop',
    new Map([
      [
        '--commit',
        '--commit was removed: it did nothing. Commit the files you changed with git first, then run `cleo safestop` without it.',
      ],
    ]),
  ],
]);

/**
 * The exact next command for a retired flag (T14867): for `complete --force`
 * (and `done`), `cleo done <id> --plan`, the read-only step that names the
 * evidence each gate needs. `undefined` when the invocation names no task.
 */
function retiredFlagFix(
  command: string,
  invocation: FlagInvocation | undefined,
): string | undefined {
  const key = RETIRED_FLAG_ALIASES.get(command) ?? command;
  if (key !== 'complete') return undefined;
  const taskId = invocation?.argv.find((token) => /^T\d+$/.test(token));
  return taskId !== undefined ? `cleo done ${taskId} --plan` : undefined;
}

/** `complete`'s alias shares its retired-flag guidance. */
const RETIRED_FLAG_ALIASES: ReadonlyMap<string, string> = new Map([['done', 'complete']]);

/**
 * Resolve the removal guidance for a flag, if it is a retired one.
 *
 * @internal
 */
function retiredGuidanceFor(commandName: string, flag: string): string | undefined {
  const key = RETIRED_FLAG_ALIASES.get(commandName) ?? commandName;
  return RETIRED_FLAG_GUIDANCE.get(key)?.get(flag);
}

export const CLI_GLOBAL_FLAGS: readonly string[] = Object.freeze([
  '--json',
  '--human',
  '--quiet',
  '--field',
  '--fields',
  '--mvi',
  '--verbose',
  '--full',
  '--output',
  '--summary',
  '--describe',
  '--idempotency-key',
  '--help',
  '--version',
]);

/**
 * The subset of {@link CLI_GLOBAL_FLAGS} whose value is a SEPARATE argv token.
 *
 * The entry point's global scan consumes `--output id` / `--field /data/title`
 * but leaves both tokens in the argv citty parses. citty 0.2.1 parses with
 * `strict: false`, so an undeclared `--output` is read as a BOOLEAN and its
 * value stays in the positional stream. On a command that declares a
 * positional — `find`'s optional `query` is the reported case — the value was
 * bound to that positional instead of the flag: `cleo find --status pending
 * --output id` ran as a fuzzy search for `"id"` and returned a confident
 * subset of the matches (GH #1438).
 *
 * Kept in this module beside {@link CLI_GLOBAL_FLAGS} so the two global-flag
 * facts stay one import away from each other;
 * `commands/__tests__/find-global-flag-swallow.test.ts` derives the value-taking
 * set from `index.ts` source and fails if this list drifts from it.
 *
 * @task T12139
 */
export const CLI_GLOBAL_VALUE_FLAGS: readonly string[] = Object.freeze([
  '--field',
  '--fields',
  '--mvi',
  '--output',
]);

/**
 * Rewrite value-taking global flags into their `--flag=value` form.
 *
 * The `=` form binds the value to the flag inside citty's parser, so the value
 * never reaches the positional stream, while the flag and its value stay in the
 * argv for the few commands that declare the same name (`find --fields`, and
 * `export`/`inject`/`snapshot`'s `--output <path>`). Callers keep the ORIGINAL
 * argv for the global scan — it matches the space form — and hand only the
 * normalized vector to citty.
 *
 * Tokens already in `--flag=value` form, a value-taking flag at the end of argv
 * with no value, and every non-global token pass through unchanged. Everything
 * after a `--` terminator is positional by definition and is copied verbatim.
 *
 * @param argv - Raw argv tokens after the executable and script name.
 * @returns A new argv vector with value-taking global flags normalized.
 *
 * @task T12139
 */
export function normalizeGlobalValueFlags(argv: readonly string[]): string[] {
  const normalized: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      normalized.push(...argv.slice(i));
      break;
    }
    if (token !== undefined && CLI_GLOBAL_VALUE_FLAGS.includes(token) && i + 1 < argv.length) {
      normalized.push(`${token}=${argv[i + 1]}`);
      i++;
      continue;
    }
    if (token !== undefined) {
      normalized.push(token);
    }
  }
  return normalized;
}

/**
 * Bind a `cleo save` text that starts with a dash (`"- next: x"`, a `---` block) to
 * `--text`, so that it is stored and not read as flags (T16577). Only a token with
 * whitespace in its name part is a text: no flag name has any.
 *
 * @param argv - Argv after {@link normalizeGlobalValueFlags}.
 * @returns The same tokens, for any other command unchanged.
 *
 * @task T16577
 */
export function bindDashedSaveText(argv: string[]): string[] {
  if (argv.find((token) => !token.startsWith('-')) !== 'save') return argv;
  const end = argv.indexOf('--');
  return argv.map((token, i) =>
    (end < 0 || i < end) &&
    /^-[^=]*\s/.test(token) &&
    !['--text', '--task', '--agent', '--show'].includes(argv[i - 1] ?? '')
      ? `--text=${token}`
      : token,
  );
}

/**
 * Structured error thrown by {@link assertKnownFlags} when an unknown flag
 * is encountered in `rawArgs`. Carries the offending token, the command
 * context, and an array of Levenshtein-ranked suggestions so the calling
 * CLI handler can render an actionable envelope.
 *
 * @remarks
 * The error message is built deterministically:
 * `E_UNKNOWN_FLAG: unknown flag '<flag>' for '<command>'.[ Did you mean: <s1>, <s2>?]`
 *
 * @example
 * ```ts
 * throw new UnknownFlagError({
 *   flag: '--titel',
 *   command: 'docs add',
 *   suggestions: ['--title'],
 *   knownFlags: ['--title', '--slug', '--type'],
 * });
 * ```
 *
 * @task T10359
 */
export class UnknownFlagError extends Error {
  /** Stable LAFS error code string for envelope emission. */
  readonly code = E_UNKNOWN_FLAG;
  /** The unknown flag token as it appeared in `rawArgs` (e.g. `--titel`, `-X`). */
  readonly flag: string;
  /** Human-readable command label (e.g. `'docs add'`). */
  readonly command: string;
  /** Did-you-mean suggestions, sorted by Levenshtein distance ascending. */
  readonly suggestions: readonly string[];
  /** The full list of known flags accepted by the command (long form + short). */
  readonly knownFlags: readonly string[];
  /**
   * Suggested fix for {@link CliErrorDetails.fix}: the caller's own command
   * with the unknown flag replaced by the closest valid one (e.g.
   * `cleo find --type task` for `cleo find --typ task`), or
   * `cleo <command> --help` when no flag is close (T14867).
   */
  readonly fix: string;
  /** Set when the flag was REMOVED rather than mistyped. @task T12139 */
  readonly retiredGuidance?: string;

  /**
   * @param input - Structured failure context: offending flag, command
   *   label, ranked suggestions, and the full known-flag set.
   */
  constructor(input: {
    flag: string;
    command: string;
    suggestions: readonly string[];
    knownFlags: readonly string[];
    /**
     * Replacement guidance for a flag that was REMOVED rather than mistyped.
     * When present it supersedes the did-you-mean `fix`, because the caller
     * needs the new mechanism, not a spelling correction.
     * @task T12139
     */
    retiredGuidance?: string;
    /**
     * The full invocation after `cleo` and the index of the unknown token in
     * it, so the fix can be the caller's command rewritten (T14867).
     */
    invocation?: FlagInvocation;
  }) {
    const suggestionPart =
      input.retiredGuidance !== undefined
        ? ` ${input.retiredGuidance}`
        : input.suggestions.length > 0
          ? ` Did you mean: ${input.suggestions.join(', ')}?`
          : '';
    const form = input.invocation?.noArgs ? ` Valid form: cleo ${input.command}.` : '';
    super(
      `${E_UNKNOWN_FLAG}: unknown flag '${input.flag}' for '${input.command}'.${suggestionPart}${form}`,
    );
    this.name = 'UnknownFlagError';
    this.flag = input.flag;
    this.command = input.command;
    this.suggestions = input.suggestions;
    this.knownFlags = input.knownFlags;
    this.retiredGuidance = input.retiredGuidance;
    // T14867: a retired flag's fix is the exact next command, not prose (the
    // guidance is in the message); otherwise the caller's command rewritten.
    this.fix =
      (input.retiredGuidance !== undefined
        ? retiredFlagFix(input.command, input.invocation)
        : rewriteInvocation(input.invocation, input.flag, input.suggestions[0])) ??
      `cleo ${input.command} --help`;
  }
}

/**
 * Where an unknown flag sits in the caller's command: every argv token after
 * `cleo` (command words included) and the offending token's index.
 *
 * @task T14867
 */
export interface FlagInvocation {
  /** Every token after `cleo`, command words included. */
  readonly argv: readonly string[];
  /** Index in {@link FlagInvocation.argv} of the token holding the unknown flag. */
  readonly index: number;
  /** A leaf that accepts only global flags. */
  readonly noArgs?: boolean;
}

/** Tokens a POSIX shell reads literally; anything else is single-quoted. */
const SHELL_SAFE_TOKEN = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** Quote one argv token so the rebuilt command runs as the caller's did. */
function shellQuote(token: string): string {
  if (SHELL_SAFE_TOKEN.test(token)) return token;
  return `'${token.replace(/'/g, `'\\''`)}'`;
}

/**
 * The caller's command with the unknown flag replaced by `suggestion`, or
 * `undefined` when it cannot be rewritten exactly (no suggestion, no
 * invocation, or a combined / value-attached short-flag token).
 *
 * @task T14867
 */
function rewriteInvocation(
  invocation: FlagInvocation | undefined,
  flag: string,
  suggestion: string | undefined,
): string | undefined {
  if (!invocation || !suggestion) return undefined;
  const token = invocation.argv[invocation.index];
  if (token === undefined) return undefined;
  let replaced: string;
  if (token.startsWith('--') && (token === flag || token.startsWith(`${flag}=`))) {
    replaced = `${suggestion}${token.slice(flag.length)}`;
  } else if (token === flag) {
    replaced = suggestion;
  } else {
    return undefined;
  }
  const argv = invocation.argv.map((t, i) => (i === invocation.index ? replaced : t));
  return `cleo ${argv.map(shellQuote).join(' ')}`;
}

/**
 * Build the set of long-form (`--name`) flags accepted by a citty `args:`
 * schema. Positional entries are skipped; named entries contribute
 * `--<key>` plus any aliases declared in `arg.alias` (citty supports
 * `alias: string` or `alias: string[]`).
 *
 * @internal
 * @task T10359
 */
function collectKnownLongFlags(schema: Record<string, ArgDef>): Set<string> {
  const known = new Set<string>();
  for (const [name, def] of Object.entries(schema)) {
    if (!def) continue;
    // T12139 — a POSITIONAL parameter is still accepted in `--name value`
    // form, because citty's non-strict parseArgs populates `args.<name>` for
    // both spellings and the handler reads `args.<name>` either way.
    //
    // This is not a concession: `cleo add`'s `title` is declared
    // `type: 'positional'`, and `cleo add --title "..."` is the form
    // CLEO-INJECTION.md documents EVERYWHERE and that every agent uses. It
    // works today. Skipping positionals here would have made this guard reject
    // the single most-used documented invocation in the system — inventing a
    // restriction the command does not actually have, while claiming to
    // enforce the command's real surface.
    //
    // Measured before this line existed:
    //   $ cleo add --type task --parent T12119 --title smoke --acceptance a --dry-run
    //   E_UNKNOWN_FLAG: unknown flag '--title' for 'add'.
    //                   Did you mean: --files, --note, --size, --type?
    known.add(`--${name}`);
    if (def.type === 'positional') continue;
    // citty boolean flags accept a --no-<name> form for explicit false.
    if (def.type === 'boolean') {
      known.add(`--no-${name}`);
    }
    // Alias can be a single string or an array.
    const alias = (def as { alias?: string | string[] }).alias;
    if (typeof alias === 'string' && alias.length > 0) {
      known.add(alias.length === 1 ? `-${alias}` : `--${alias}`);
    } else if (Array.isArray(alias)) {
      for (const a of alias) {
        if (typeof a !== 'string' || a.length === 0) continue;
        known.add(a.length === 1 ? `-${a}` : `--${a}`);
      }
    }
  }
  return known;
}

/**
 * Build the human-facing candidate list passed to {@link didYouMean} when
 * an unknown flag is encountered. Returns the SORTED long-form flag set
 * (short single-letter aliases are excluded — they're rarely useful for
 * suggestions and pollute the ranking).
 *
 * @internal
 * @task T10359
 */
function collectSuggestionCandidates(schema: Record<string, ArgDef>): string[] {
  const candidates: string[] = [];
  for (const [name, def] of Object.entries(schema)) {
    if (!def || def.type === 'positional') continue;
    candidates.push(`--${name}`);
  }
  return candidates.sort();
}

/**
 * Walk `rawArgs` and reject any flag (long or short) that is not declared
 * in the citty `args:` schema for the current command.
 *
 * Handling rules:
 *   - `--` terminator stops scanning; everything after is positional.
 *   - `--name`, `--name=value`, and `--no-name` (booleans) are recognised.
 *   - Combined short flags like `-abc` are split into `-a`, `-b`, `-c`.
 *   - Single-dash `-x` and `-xVALUE` are recognised; `--name=value` and
 *     `-x=value` strip the `=value` suffix before lookup.
 *
 * Throws {@link UnknownFlagError} on the FIRST unknown flag encountered so
 * the caller surfaces one clear error rather than a noisy multi-error
 * envelope. The CLI handler is expected to render the error via
 * `cliError(..., ExitCode.VALIDATION_ERROR, ...)` and exit 6.
 *
 * @param rawArgs - The `ctx.rawArgs` array citty passes to `run({...})`.
 * @param schema  - The command's `args:` schema (e.g. `addCommand.args`).
 * @param commandName - Human-readable command label for the error message
 *   (e.g. `'docs add'`).
 * @param invocation - The full argv after `cleo` and the offset of `rawArgs[0]`
 *   in it, when `rawArgs` is a slice; the unknown-flag fix rewrites this whole
 *   command (default: `<commandName> <rawArgs>`, T14867).
 *
 * @throws {UnknownFlagError} when an unknown flag is found.
 *
 * @example
 * ```ts
 * assertKnownFlags(
 *   ['T123', 'file.md', '--titel', 'X'],
 *   addCommand.args,
 *   'docs add',
 * );
 * // throws UnknownFlagError { flag: '--titel', suggestions: ['--title'] }
 * ```
 *
 * @task T10359
 */
export function assertKnownFlags(
  rawArgs: readonly string[] | undefined,
  schema: CittyArgsSchema,
  commandName: string,
  invocation?: {
    readonly argv: readonly string[];
    readonly offset: number;
    readonly noArgs?: boolean;
  },
): void {
  if (!rawArgs || rawArgs.length === 0) return;
  // T14867: the fix rewrites the caller's whole command. By default the
  // command is `<commandName> <rawArgs>`; a caller validating a slice of a
  // longer argv passes the full argv and the slice's offset in it.
  const argv = invocation?.argv ?? [...commandName.split(' '), ...rawArgs];
  const offset = invocation?.offset ?? argv.length - rawArgs.length;
  const at = (i: number): FlagInvocation => ({
    argv,
    index: offset + i,
    noArgs: invocation?.noArgs ?? false,
  });
  if (schema === undefined) return;

  // Narrow the Resolvable<ArgsDef> shape to its plain-record form.
  // citty's literal-object case is the only one we ever see in practice;
  // promise/thunk forms are rejected at the type boundary because the
  // validator is synchronous and the caller's `args:` is always literal.
  if (
    typeof schema === 'function' ||
    (typeof schema === 'object' && schema !== null && 'then' in schema)
  ) {
    // Resolvable forms are not supported synchronously — bail out without
    // attempting validation rather than throwing, so we never break a
    // command that opts into the lazy-args feature.
    return;
  }
  const resolved = schema as Record<string, ArgDef>;

  const known = collectKnownLongFlags(resolved);
  // T12139: entry-point flags are stripped by `index.ts` and declared by no
  // command, so a generic guard must treat them as known. Deliberately NOT
  // added to the did-you-mean candidates — suggesting `--json` for a mistyped
  // domain flag would be noise.
  for (const global of CLI_GLOBAL_FLAGS) known.add(global);
  const candidates = collectSuggestionCandidates(resolved);

  // T14044: the long flags whose next token is their value, never a flag.
  const valueFlags = collectValueFlags(resolved);

  for (let i = 0; i < rawArgs.length; i++) {
    const token = rawArgs[i];
    if (token === undefined) continue;
    // `--` terminator — everything after is positional.
    if (token === '--') break;
    if (valueFlags.has(token)) {
      i++;
      continue;
    }

    // Skip non-flag tokens.
    if (!token.startsWith('-')) continue;
    // Bare '-' is conventional shorthand for stdin — never a flag.
    if (token === '-') continue;

    if (token.startsWith('--')) {
      // Long flag: strip `=value` suffix if present.
      const eqIdx = token.indexOf('=');
      const flagName = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      if (!known.has(flagName)) {
        throw new UnknownFlagError({
          retiredGuidance: retiredGuidanceFor(commandName, flagName),
          flag: flagName,
          command: commandName,
          suggestions: didYouMean(flagName, candidates, 3),
          knownFlags: [...known].sort(),
          invocation: at(i),
        });
      }
    } else {
      // Short flag(s): may be `-x`, `-xVALUE`, `-x=VALUE`, or combined `-abc`.
      const eqIdx = token.indexOf('=');
      const body = eqIdx >= 0 ? token.slice(1, eqIdx) : token.slice(1);
      // For `-xVALUE` we can't distinguish between combined-flag and
      // value-attached forms without consulting the schema's boolean-ness.
      // To stay simple + correct for the common case we check the FIRST
      // letter; if it's not a known short flag, surface that as the unknown.
      // If it IS known and is a boolean, treat the rest as more short flags.
      const first = `-${body[0]}`;
      if (!known.has(first)) {
        throw new UnknownFlagError({
          flag: first,
          command: commandName,
          suggestions: didYouMean(first, candidates, 3),
          knownFlags: [...known].sort(),
          invocation: at(i),
        });
      }
      // If multi-letter combined form, check the remaining short flags.
      if (eqIdx < 0 && body.length > 1) {
        // Detect whether `first` is a boolean alias; if not, the rest of
        // `body` is its value (e.g. `-oFILE`) and we stop here.
        const isBooleanShort = isBooleanAlias(resolved, body[0]);
        if (isBooleanShort) {
          for (let k = 1; k < body.length; k++) {
            const ch = body[k];
            if (ch === undefined) continue;
            const short = `-${ch}`;
            if (!known.has(short)) {
              throw new UnknownFlagError({
                flag: short,
                command: commandName,
                suggestions: didYouMean(short, candidates, 3),
                knownFlags: [...known].sort(),
                invocation: at(i),
              });
            }
          }
        }
      }
    }
  }
}

/** Arg types whose `--name value` form takes the next token as its value. */
const VALUE_ARG_TYPES: ReadonlySet<string> = new Set(['string', 'enum', 'positional']);

/**
 * The long flags (and long aliases) whose next argv token is their value
 * (T14044): string, enum and positional args. `--title "--x"` is a title, not
 * an unknown flag `--x`.
 *
 * @internal
 * @task T14044
 */
function collectValueFlags(schema: Record<string, ArgDef>): Set<string> {
  const flags = new Set<string>();
  for (const [name, def] of Object.entries(schema)) {
    if (!def || !VALUE_ARG_TYPES.has(def.type ?? '')) continue;
    flags.add(`--${name}`);
    const alias = (def as { alias?: string | string[] }).alias;
    for (const a of typeof alias === 'string' ? [alias] : (alias ?? [])) {
      if (a.length > 1) flags.add(`--${a}`);
    }
  }
  return flags;
}

/**
 * The values of positional args given in flag form (`--title X`,
 * `--title=X`), keyed by arg name (T14044). citty binds a positional only
 * from the positional stream, so `--title "--x"` became a boolean `--x` and
 * `--title=X` was dropped; the caller removes these tokens before parsing and
 * sets the values itself. Tokens after a `--` terminator are positional and
 * never read.
 *
 * @param rawArgs - The command's argv.
 * @param schema - The command's resolved `args:` schema.
 * @returns The remaining argv and the positional values given as flags.
 * @task T14044
 */
export function extractPositionalFlags(
  rawArgs: readonly string[],
  schema: Record<string, ArgDef>,
): { rest: string[]; values: Record<string, string> } {
  const names = new Set(
    Object.entries(schema).flatMap(([name, def]) => (def?.type === 'positional' ? [name] : [])),
  );
  const rest: string[] = [];
  const values: Record<string, string> = {};
  for (let i = 0; i < rawArgs.length; i++) {
    const token = rawArgs[i] ?? '';
    if (token === '--') {
      rest.push(...rawArgs.slice(i));
      break;
    }
    const eq = token.indexOf('=');
    const name = token.startsWith('--') ? token.slice(2, eq >= 0 ? eq : undefined) : '';
    if (names.has(name) && eq >= 0) {
      values[name] = token.slice(eq + 1);
    } else if (names.has(name) && i + 1 < rawArgs.length) {
      values[name] = rawArgs[++i] ?? '';
    } else {
      rest.push(token);
    }
  }
  return { rest, values };
}

/**
 * Is `letter` registered as a single-letter alias for a boolean arg in the
 * given citty schema? Used to disambiguate combined short flags like
 * `-abc` from value-attached forms like `-oFILE`.
 *
 * @internal
 * @task T10359
 */
function isBooleanAlias(schema: Record<string, ArgDef>, letter: string | undefined): boolean {
  if (!letter) return false;
  for (const def of Object.values(schema)) {
    if (!def || def.type !== 'boolean') continue;
    const alias = (def as { alias?: string | string[] }).alias;
    if (alias === letter) return true;
    if (Array.isArray(alias) && alias.includes(letter)) return true;
  }
  return false;
}

/**
 * A required positional argument is missing (T16410). Carries citty's own error
 * identity (`CLIError` / `EARG`) and wording, so the CLI runner answers it with
 * the same envelope as an argument citty checks itself.
 *
 * @task T16410
 */
export class MissingArgumentError extends Error {
  /** citty's code for an argument error. */
  readonly code = 'EARG';

  /** @param argument - The argument's name in the command's `args:` schema. */
  constructor(argument: string) {
    super(`Missing required positional argument: ${argument.toUpperCase()}`);
    this.name = 'CLIError';
  }
}

/**
 * Refuse a call that leaves out a positional the command cannot run without.
 *
 * Declare such an argument `required: true` where possible: citty then refuses
 * the call. Use this guard only where citty's check comes too early: the
 * argument is not needed in every mode (`add --params`, `schema --list`), or it
 * may arrive in flag form (`verify --taskId=T1`), which is bound after citty's
 * check. Never print the help and return: that exits 0, and the caller takes it
 * for success.
 *
 * @param value - The parsed argument.
 * @param argument - Its name in the command's `args:` schema.
 *
 * @throws {MissingArgumentError} when the value is absent or empty.
 *
 * @task T16410
 */
export function assertArgument(value: unknown, argument: string): asserts value {
  if (!value) throw new MissingArgumentError(argument);
}

/**
 * Stable LAFS error code emitted when a command that takes no positional
 * argument is given one (T15764).
 *
 * @task T15764
 */
export const E_UNEXPECTED_ARGUMENT = 'E_UNEXPECTED_ARGUMENT' as const;

/**
 * The positional `index.ts` appends for `--describe`, so citty's required
 * positional check passes; the command short-circuits before reading it.
 *
 * @task T15764
 */
export const DESCRIBE_SENTINEL = '__cleo_describe__';

/**
 * What a command that takes no positional argument offers instead when it is
 * given one (T15764).
 *
 * @task T15764
 */
export interface NoPositionalGuidance {
  /**
   * Alternatives, most likely first. Argument-free commands always use help
   * as the automatic fix because the bare command may mutate state.
   */
  readonly instead?: readonly string[];
}

/** Commands declared by {@link rejectPositionals}, keyed by their definition. */
const NO_POSITIONAL_COMMANDS = new WeakMap<object, NoPositionalGuidance>();

/**
 * Declare that a command takes no positional argument, so a stray word is
 * refused before the command runs instead of being ignored (T15764).
 *
 * citty parses with `strict: false` and binds an undeclared positional to
 * `args._`, which a command that declares none never reads: `cleo cloud sync
 * status` ran a full sync. The lazy-command preflight (`lazy-command.ts`)
 * checks every declared command with {@link assertNoPositionals}, beside the
 * unknown-flag check. Commands that read `args._` or declare positionals must
 * not be declared.
 *
 * @param command - The command definition (returned unchanged).
 * @param guidance - What to suggest instead of the stray word.
 * @returns `command`, for use around a `defineCommand(...)` call.
 *
 * @example
 * ```ts
 * const syncSubCommand = rejectPositionals(defineCommand({ ... }), {
 *   instead: ['cleo cloud status'],
 * });
 * ```
 *
 * @task T15764
 */
export function rejectPositionals<T extends object>(
  command: T,
  guidance: NoPositionalGuidance = {},
): T {
  NO_POSITIONAL_COMMANDS.set(command, guidance);
  return command;
}

/**
 * Structured error thrown by {@link assertNoPositionals} when a command that
 * takes no positional argument is given one.
 *
 * @task T15764
 */
export class UnexpectedArgumentError extends Error {
  /** Stable LAFS error code string for envelope emission. */
  readonly code = E_UNEXPECTED_ARGUMENT;
  /** The stray positional token as it appeared in argv. */
  readonly argument: string;
  /** Human-readable command label (e.g. `'cloud sync'`). */
  readonly command: string;
  /** Commands to run instead, most likely first. */
  readonly instead: readonly string[];
  /** Safe next command for callers that execute fixes automatically. */
  readonly fix: string;

  /**
   * @param input - The stray token, the command label and the guidance.
   */
  constructor(input: {
    argument: string;
    command: string;
    instead: readonly string[];
    noArgs?: boolean;
  }) {
    const help = `cleo ${input.command} --help`;
    const instead = input.instead.length > 0 ? input.instead : [help];
    const advice =
      input.noArgs && !input.instead.length
        ? `Valid form: cleo ${input.command}.`
        : `Instead: ${instead.join(', ')}.`;
    super(
      `${E_UNEXPECTED_ARGUMENT}: '${input.command}' takes no positional argument, got '${input.argument}'; nothing was run. ${advice}`,
    );
    this.name = 'UnexpectedArgumentError';
    this.argument = input.argument;
    this.command = input.command;
    this.instead = instead.includes(help) ? instead : [...instead, help];
    this.fix = input.noArgs ? help : (instead[0] ?? help);
  }
}

/**
 * The positional tokens citty would bind to `args._` for `rawArgs` under a
 * resolved schema: tokens that are not flags and not a value-taking flag's
 * value (the schema's string, enum and positional args, their aliases, and
 * {@link CLI_GLOBAL_VALUE_FLAGS}), plus everything after `--`. The
 * {@link DESCRIBE_SENTINEL} is never counted.
 *
 * @internal
 * @task T15764
 */
function collectPositionalTokens(
  rawArgs: readonly string[],
  schema: Record<string, ArgDef>,
): string[] {
  const valueFlags = collectValueFlags(schema);
  for (const flag of CLI_GLOBAL_VALUE_FLAGS) valueFlags.add(flag);
  const valueShorts = new Set<string>();
  for (const def of Object.values(schema)) {
    if (!def || !VALUE_ARG_TYPES.has(def.type ?? '')) continue;
    const alias = (def as { alias?: string | string[] }).alias;
    for (const a of typeof alias === 'string' ? [alias] : (alias ?? [])) {
      if (a.length === 1) valueShorts.add(`-${a}`);
    }
  }
  const positionals: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const token = rawArgs[i];
    if (token === undefined || token === DESCRIBE_SENTINEL) continue;
    if (token === '--') {
      positionals.push(...rawArgs.slice(i + 1).filter((t) => t !== DESCRIBE_SENTINEL));
      break;
    }
    if (token.startsWith('-') && token !== '-') {
      if (valueFlags.has(token) || valueShorts.has(token)) i++;
      continue;
    }
    positionals.push(token);
  }
  return positionals;
}

/**
 * Refuse positionals on argument-free leaves and commands declared with
 * {@link rejectPositionals}. Unresolved schemas are never judged.
 *
 * @param command - The resolved command definition.
 * @param rawArgs - The command's argv (after its own name).
 * @param schema - The command's `args:` schema.
 * @param commandName - Human-readable command label (e.g. `'cloud sync'`).
 * @param noArgs - The resolved command has neither children nor arguments.
 *
 * @throws {UnexpectedArgumentError} on the first stray positional.
 *
 * @task T15764
 */
export function assertNoPositionals(
  command: object,
  rawArgs: readonly string[] | undefined,
  schema: CittyArgsSchema,
  commandName: string,
  noArgs = false,
): void {
  const guidance = NO_POSITIONAL_COMMANDS.get(command);
  if ((!noArgs && !guidance) || !rawArgs?.length) return;
  if (
    typeof schema === 'function' ||
    (typeof schema === 'object' && schema !== null && 'then' in schema)
  ) {
    return;
  }
  const [argument, task] = collectPositionalTokens(rawArgs, schema ?? {});
  if (argument === undefined) return;
  const instead = guidance?.instead ?? [];
  throw new UnexpectedArgumentError({
    argument,
    command: commandName,
    noArgs,
    instead:
      task && /^T\d{1,7}$/.test(task)
        ? instead.map((form) => form.replace('<taskId>', task))
        : instead,
  });
}
