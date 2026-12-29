#!/usr/bin/env node

/**
 * Lint rule: every `cleo …` command named in CLEO-INJECTION.md must exist.
 *
 * ## Why (T12069)
 *
 * `packages/core/templates/CLEO-INJECTION.md` is injected verbatim into the
 * context of EVERY agent CLEO spawns, and it is written as instruction, not
 * suggestion ("FIRST CALL IS …", "BEFORE editing any symbol, run …"). An agent
 * has no way to tell a documented-but-nonexistent command from one it invoked
 * incorrectly.
 *
 * Measured on 2026-08-06, the mandated Nexus section named seven "first-reach"
 * commands. **Five did not exist** — `nexus report` (described as the one call
 * that "answers most agent project-questions"), `nexus brain find`,
 * `nexus compare`, `nexus shared`, `nexus synthesize` — plus `nexus admin`.
 * Every one returned `E_UNKNOWN_COMMAND`.
 *
 * The cost is not the wasted turn. It is that an agent which follows the
 * protocol, watches it fail, and gets no signal distinguishing "command gone"
 * from "subsystem broken" reasonably abandons the whole surface and silently
 * falls back to `grep` — which is exactly what happened, on a 4,036-file repo,
 * for an entire session.
 *
 * ## What this checks
 *
 * Extracts every `cleo <verb> [<sub>]` occurrence from the injection template
 * and asserts the verb (and sub-verb, where the parent is a known group
 * command) resolves against the built CLI's own command registry. No child
 * process is spawned per command — the registry is read once.
 *
 * Modes: `--strict` (default here — the template is small and fully
 * enumerable) and `--json` for machine consumption.
 *
 * @task T12069
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isMain } from './lib/is-main.mjs';

const REPO_ROOT = process.cwd();

/**
 * Protocol templates every agent is told to follow: the always-loaded core
 * and the on-demand reference printed by `cleo briefing inject --section`
 * (T12580). A section moved out of the core is still an instruction, so the
 * gates judge both files — moving text must never move it out of scope.
 */
export const INJECTION_TEMPLATES = [
  'packages/core/templates/CLEO-INJECTION.md',
  'packages/core/templates/CLEO-REFERENCE.md',
];

/**
 * Read every {@link INJECTION_TEMPLATES} file under `root`, joined by a blank
 * line (every extractor here is line- or paragraph-local).
 *
 * @param {string} root - Repository root.
 * @returns {string}
 */
export function readInjectionTemplates(root) {
  return INJECTION_TEMPLATES.map((p) => readFileSync(join(root, p), 'utf-8')).join('\n\n');
}

/**
 * Verbs that are documented as prose placeholders rather than real commands
 * (`cleo <command> [args]` in the protocol header) or that name a user-supplied
 * operation rather than a fixed verb.
 */
const PLACEHOLDER_VERBS = new Set(['<command>', '<op>', '<verb>', '<id>', '<taskId>']);

/**
 * Commands the template names DELIBERATELY while documenting that they no
 * longer exist ("`cleo bug` / `--role` removed — use `cleo add --kind bug`").
 *
 * Naming a retired verb is how the protocol stops an agent from reaching for
 * muscle memory, so these must stay in the text. Each entry needs a rationale;
 * an entry whose command later comes BACK is harmless (the lint only checks
 * for absence).
 */
export const RETIRED_COMMAND_ALLOWLIST = new Map([
  [
    'bug',
    'Documented as REMOVED under Task Creation (ADR-066) — superseded by `cleo add --kind bug`.',
  ],
]);

/**
 * Extract `cleo <verb> <sub>` pairs from markdown.
 *
 * Handles both inline-code (`` `cleo nexus status` ``) and fenced-block forms,
 * since the template uses both. Flags/placeholders are ignored — only the verb
 * and an immediately-following bare sub-verb are considered.
 *
 * @param markdown - the template text.
 * @returns unique `{verb, sub, raw}` records in document order.
 */
export function extractCleoCommands(markdown) {
  const seen = new Map();
  for (const match of markdown.matchAll(/\bcleo\s+([a-z][\w-]*)(?:\s+([a-z][\w-]*))?/g)) {
    const verb = match[1];
    if (PLACEHOLDER_VERBS.has(verb)) continue;
    const sub = match[2] ?? null;
    const key = sub ? `${verb} ${sub}` : verb;
    if (!seen.has(key)) seen.set(key, { verb, sub, raw: key });
  }
  return [...seen.values()];
}

/**
 * Load the CLI's command registry by parsing SOURCE, never `dist/`.
 *
 * Static parsing is deliberate, and matches the convention the sibling
 * architectural gates already follow ("parses the SSoT from SOURCE (never
 * dist/, so a stale dist cannot hide the drift)"). It also means this gate
 * runs in CI on a bare checkout — no `pnpm install`, no build — which is what
 * keeps it a 30-second job rather than a 10-minute one.
 *
 * Top-level verbs come from the generated command manifest. Sub-verbs are read
 * from the `subCommands: { … }` block of the root `defineCommand` in each
 * referenced command module.
 *
 * Exported so other surfaces (the skill command gate, T12649) judge commands
 * against the same registry instead of a copy that drifts.
 *
 * @param neededSubs - verbs whose sub-commands must be resolved.
 * @param root - repository root (defaults to the working directory).
 * @returns map of verb → Set of sub-verbs (empty Set when leaf/unresolvable).
 */
export function loadRegistry(neededSubs, root = REPO_ROOT) {
  const manifestSource = readFileSync(
    join(root, 'packages/cleo/src/cli/generated/command-manifest.ts'),
    'utf-8',
  );

  // Each manifest entry pairs a user-facing `name` with the module it imports.
  // The match is bounded by the NEXT entry's `name:` rather than a fixed
  // character window, so a long `description` cannot push the `import(` out of
  // reach and silently drop the verb (T12733: `decide` vanished at 442 chars).
  const registry = new Map();
  const moduleByVerb = new Map();
  for (const entry of manifestSource.matchAll(
    /\bname:\s*'([^']+)',(?:(?!\bname:\s*')[\s\S])*?import\('\.\.\/commands\/([^']+)\.js'\)/g,
  )) {
    registry.set(entry[1], new Set());
    moduleByVerb.set(entry[1], entry[2]);
  }
  // `version` is defined inline in cli/index.ts rather than via the manifest.
  registry.set('version', new Set());
  // Root aliases declared in cli/index.ts via `alias(<name>, <export>)`.
  const cliIndex = readFileSync(join(root, 'packages/cleo/src/cli/index.ts'), 'utf-8');
  for (const m of cliIndex.matchAll(/^alias\('([^']+)'/gm)) registry.set(m[1], new Set());

  for (const verb of neededSubs) {
    const moduleName = moduleByVerb.get(verb);
    if (!moduleName) continue;
    const modulePath = join(root, 'packages/cleo/src/cli/commands', `${moduleName}.ts`);
    let source;
    try {
      source = readFileSync(modulePath, 'utf-8');
    } catch {
      continue; // command lives in a directory module — treat as leaf
    }
    const subs = extractRootSubCommands(source, verb);
    if (subs.size > 0) registry.set(verb, subs);
  }
  return registry;
}

/**
 * Extract sub-command keys from a command module's ROOT `defineCommand`.
 *
 * A module declares many nested `defineCommand`s; only the exported root one
 * (`export const <verb>Command = defineCommand({ … })`) enumerates the
 * user-facing sub-verbs. Scans forward from that export to its first
 * `subCommands: {` and collects keys until the block closes.
 *
 * @param source - the command module source.
 * @param verb   - the user-facing verb (used to locate the export).
 * @returns the set of sub-command keys (empty when the command is a leaf).
 */
export function extractRootSubCommands(source, verb) {
  const exportRe = new RegExp(`export const ${verb}Command\\s*[:=]`);
  const exportAt = source.search(exportRe);
  if (exportAt === -1) return new Set();

  const blockAt = source.indexOf('subCommands: {', exportAt);
  if (blockAt === -1) return new Set();

  const bodyStart = blockAt + 'subCommands: {'.length;
  let depth = 1;
  let i = bodyStart;
  for (; i < source.length && depth > 0; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') depth--;
  }
  // Strip line comments first: entries are routinely preceded by a `// T1058
  // — code symbol search` note, which breaks a naive "comma then key" match
  // and silently under-reports the sub-command set (a false violation on a
  // command that demonstrably works).
  const body = source.slice(bodyStart, i - 1).replace(/\/\/[^\n]*/g, '');

  const subs = new Set();
  // Keys may be bare (`status:`) or quoted (`'search-code':`) — hyphenated
  // verbs must be quoted, and those are exactly the ones worth catching.
  for (const m of body.matchAll(/(?:^|[,{])\s*'?([a-z][\w-]*)'?\s*:/gm)) subs.add(m[1]);
  return subs;
}

/**
 * Required flags declared by a sub-command's citty `args` block.
 *
 * T12077: Gate 14 originally asserted only that a command EXISTS. That is not
 * enough — the protocol table said
 *
 *   | Start session | `cleo session start --scope global` |
 *
 * and `session start` declares BOTH `scope` and `name` as `required: true`, so
 * following the protocol literally produced
 * `E_VALIDATION: Missing required argument: --name`. This is the first command
 * an agent runs when dropped into a new project, so the documented onboarding
 * path failed at step one.
 *
 * Existence and invocability are different properties; a protocol that is
 * phrased as instruction has to satisfy both.
 *
 * @param source - the command module source.
 * @param sub    - the sub-command key (e.g. `start`).
 * @returns set of required flag names, or an empty set when none/unparseable.
 */
export function extractRequiredArgs(source, sub) {
  // Locate `meta: { name: '<sub>' ... }` then the sibling `args: {` block.
  const metaRe = new RegExp(`meta:\\s*\\{[^}]*name:\\s*'${sub}'`);
  const metaAt = source.search(metaRe);
  if (metaAt === -1) return new Set();

  const argsAt = source.indexOf('args: {', metaAt);
  if (argsAt === -1) return new Set();
  // Bail if another defineCommand starts before the args block — that means
  // this command declares no args of its own.
  const nextDefine = source.indexOf('defineCommand(', metaAt + 1);
  if (nextDefine !== -1 && nextDefine < argsAt) return new Set();

  const bodyStart = argsAt + 'args: {'.length;
  let depth = 1;
  let i = bodyStart;
  for (; i < source.length && depth > 0; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') depth--;
  }
  const body = source.slice(bodyStart, i - 1).replace(/\/\/[^\n]*/g, '');

  const required = new Set();
  // Each entry is `<flag>: { ... }` — capture the flag then test its block.
  for (const m of body.matchAll(/(?:^|[,{])\s*'?([a-z][\w-]*)'?\s*:\s*\{/gm)) {
    const start = m.index + m[0].length;
    let d = 1;
    let j = start;
    for (; j < body.length && d > 0; j++) {
      if (body[j] === '{') d++;
      else if (body[j] === '}') d--;
    }
    const block = body.slice(start, j - 1);
    // Positionals are supplied without a flag, so a doc line that passes them
    // inline (`cleo memory find "<topic>"`) is correct and must not be
    // reported. Only flag-style args can be 'missing' from an invocation.
    if (/type:\s*'positional'/.test(block)) continue;
    if (/required:\s*true/.test(block)) required.add(m[1]);
  }
  return required;
}

/**
 * Flags present on a documented command invocation.
 *
 * @param invocation - the raw text of the documented command.
 * @returns set of flag names (without leading dashes).
 */
export function flagsIn(invocation) {
  return new Set([...invocation.matchAll(/--([a-z][\w-]*)/g)].map((m) => m[1]));
}

/**
 * Check the template against the registry.
 *
 * @param markdown - template text.
 * @param registry - verb → sub-verb map.
 * @returns violation records (empty when clean).
 */
export function findViolations(markdown, registry) {
  const violations = [];
  for (const cmd of extractCleoCommands(markdown)) {
    if (!registry.has(cmd.verb)) {
      if (RETIRED_COMMAND_ALLOWLIST.has(cmd.verb)) continue;
      violations.push({ ...cmd, reason: `no such command: cleo ${cmd.verb}` });
      continue;
    }
    const subs = registry.get(cmd.verb);
    // Only enforce the sub-verb when the parent actually declares sub-commands;
    // otherwise the second token is a positional argument, not a verb.
    if (cmd.sub && subs.size > 0 && !subs.has(cmd.sub)) {
      violations.push({
        ...cmd,
        reason: `cleo ${cmd.verb} has no sub-command '${cmd.sub}' (has: ${[...subs].sort().join(', ')})`,
      });
    }
  }
  return violations;
}

/**
 * Report documented invocations that omit a REQUIRED flag.
 *
 * Only invocations that already carry at least one `--flag` are checked. A bare
 * `cleo session start` in prose is a reference to the command; a partially
 * flagged one is a worked example, and a worked example that cannot run is the
 * defect. This keeps the rule quiet on prose while still catching the T12077
 * case, where the table said `cleo session start --scope global` and `name` is
 * equally required.
 *
 * @param markdown - the template text.
 * @param sourceForVerb - resolves a verb to its command-module source.
 * @returns violation records (empty when clean).
 *
 * @task T12077
 */
export function findRequiredArgViolations(markdown, sourceForVerb) {
  const violations = [];
  const seen = new Set();

  for (const m of markdown.matchAll(/`cleo\s+([a-z][\w-]*)\s+([a-z][\w-]*)([^`]*)`/g)) {
    const [, verb, sub, tail] = m;
    const flags = flagsIn(tail);
    if (flags.size === 0) continue; // prose reference, not a worked example

    const source = sourceForVerb(verb);
    if (!source) continue;

    const required = extractRequiredArgs(source, sub);
    if (required.size === 0) continue;

    const missing = [...required].filter((f) => !flags.has(f));
    if (missing.length === 0) continue;

    const key = `${verb} ${sub}:${missing.join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);

    violations.push({
      verb,
      sub,
      raw: `cleo ${verb} ${sub}${tail}`.trim(),
      reason: `missing required flag(s): ${missing.map((f) => `--${f}`).join(' ')}`,
    });
  }
  return violations;
}

// ---------------------------------------------------------------------------
// T12127 (GH #1225 · #1239 · #1231) — documented POINTERS must resolve too.
//
// Gate 14 already asserts that every `cleo <verb>` named in the template
// exists, and T12077 extended it to "exists AND is runnable". This is the same
// rule one level down: a documented `--field` JSON pointer must resolve against
// the operation's `fieldPointers` contract.
//
// The template's only `--field` example was `cleo add … --field /data/created/0`
// — a MUTATION envelope, which is flat. Read envelopes nest under `task`. With
// no read example to generalise from, every agent following the injection
// guessed `/data/<field>` for a read and hit E_FIELD_NOT_FOUND. Three separate
// agents filed it (#1225, #1239, #1231), and each said the same thing: the
// error message is excellent, the documentation is what was wrong.
// ---------------------------------------------------------------------------

/** Pointers documented for a shell-variable capture rather than a real op. */
const POINTER_PLACEHOLDERS = new Set(['<jsonpointer>', '<pointer>', '<field>']);

/**
 * Extract every `cleo <verb> … --field <pointer>` pairing from markdown.
 *
 * Scoped to a single line so a `--field` further down the document is never
 * attributed to an unrelated verb above it.
 *
 * @param markdown - the template text.
 * @returns `{verb, pointer, raw}` records in document order.
 */
export function extractDocumentedPointers(markdown) {
  const out = [];
  for (const line of markdown.split('\n')) {
    // Pair each pointer with the NEAREST PRECEDING verb, not the first on the
    // line. The previous pattern anchored on `\bcleo\s+(\w+)` and let
    // `[^\n]*?` span lazily to the first `--field`, which on a prose line
    // carrying several commands attributes the pointer to the EARLIEST verb.
    //
    // Measured on line 279 of CLEO-INJECTION.md, whose token order is
    // `cleo show` … `cleo verify` … `--field /data/task/verification`: the
    // pointer belongs to `verify` and the gate reported `show`.
    //
    // That mis-pairing hid the defect this check exists to catch. The line
    // documented `cleo verify --field /data/task/verification` (gh#1420 —
    // verify returns the FLAT mutate record, so the pointer cannot resolve),
    // and `/data/task/verification` IS declared by `tasks.show`. Wrong verb
    // and wrong pointer CANCELLED INTO A PASS. The gate was green on broken
    // documentation and would have failed on corrected documentation — which
    // is invisible until somebody fixes the underlying defect.
    const verbs = [...line.matchAll(/\bcleo\s+([a-z][\w-]*)/g)].map((m) => ({
      at: m.index ?? 0,
      verb: m[1],
    }));

    for (const m of line.matchAll(/--field\s+(\/[\w\-./<>]+|<[\w-]+>)/g)) {
      const pointer = m[1];
      if (POINTER_PLACEHOLDERS.has(pointer)) continue;
      if (!pointer.startsWith('/')) continue;

      const at = m.index ?? 0;
      const preceding = verbs.filter((v) => v.at < at);
      if (preceding.length === 0) {
        // Unpaired: surfaced with `verb: null` rather than dropped. A pointer
        // nobody can attribute is exactly what must not vanish from a gate's
        // view — silently discarding it is how a check comes to cover less
        // than it reports.
        out.push({ verb: null, pointer, raw: `--field ${pointer}` });
        continue;
      }
      const verb = preceding[preceding.length - 1].verb;
      out.push({ verb, pointer, raw: `cleo ${verb} --field ${pointer}` });
    }
  }
  return out;
}

/**
 * Parse `operation -> Set<fieldPointer>` out of the OUTPUT_CONTRACTS source.
 *
 * Reads from SOURCE, never `dist/`, so the gate runs on a bare checkout with
 * no install and no build — the same contract the sibling gates follow.
 *
 * @param source - contents of `packages/contracts/src/operations/output-contracts-data.ts`.
 * @returns map of operation name → the pointers its contract declares.
 */
export function loadFieldPointerContracts(source) {
  const contracts = new Map();
  const opMatches = [...source.matchAll(/operation:\s*'([a-z][\w.-]*)'/g)];
  for (let i = 0; i < opMatches.length; i++) {
    const op = opMatches[i][1];
    const start = opMatches[i].index ?? 0;
    const end =
      i + 1 < opMatches.length ? (opMatches[i + 1].index ?? source.length) : source.length;
    const block = source.slice(start, end);
    const fp = block.match(/fieldPointers:\s*\[([\s\S]*?)\]/);
    if (!fp) continue;
    const pointers = new Set([...fp[1].matchAll(/'(\/[^']+)'/g)].map((m) => m[1]));
    if (pointers.size > 0) contracts.set(op, pointers);
  }
  return contracts;
}

/**
 * Resolve a CLI verb to its canonical `<domain>.<operation>` identifier.
 *
 * Three declaration styles are in use across the command modules, so all three
 * are matched rather than assuming one:
 *   - `dispatchRaw('query', 'tasks', 'show')`
 *   - `operation: 'tasks.update'`
 *   - `getOperationParams('query', 'tasks', 'show')`
 *
 * @param source - the verb's command-module source, or null when unresolvable.
 * @returns the operation name, or null.
 */
export function operationForVerbSource(source) {
  if (!source) return null;
  const dispatch = source.match(/dispatchRaw\(\s*'(?:query|mutate)',\s*'([\w.-]+)',\s*'([\w.-]+)'/);
  if (dispatch) return `${dispatch[1]}.${dispatch[2]}`;
  const explicit = source.match(/operation:\s*'([a-z][\w.-]*\.[\w.-]+)'/);
  if (explicit) return explicit[1];
  const params = source.match(
    /getOperationParams\(\s*'(?:query|mutate)',\s*'([\w.-]+)',\s*'([\w.-]+)'/,
  );
  if (params) return `${params[1]}.${params[2]}`;
  return null;
}

/**
 * Flag every documented `--field` pointer that its operation's contract does
 * not declare.
 *
 * Silent when the verb cannot be resolved to an operation, or the operation has
 * no OUTPUT contract yet (OUTPUT_CONTRACTS is populated incrementally) — this
 * gate asserts that what IS documented is correct, never that every op has a
 * contract.
 *
 * @param markdown - the template text.
 * @param contracts - from {@link loadFieldPointerContracts}.
 * @param sourceForVerb - resolves a verb to its command-module source.
 * @returns violation records shaped like the gate's other checks.
 */
export function findPointerViolations(markdown, contracts, sourceForVerb) {
  const violations = [];
  for (const doc of extractDocumentedPointers(markdown)) {
    if (doc.verb === null) continue; // unattributable — counted, not judged
    const operation = operationForVerbSource(sourceForVerb(doc.verb));
    if (!operation) continue;
    const declared = contracts.get(operation);
    if (!declared) continue;
    if (declared.has(doc.pointer)) continue;
    violations.push({
      raw: doc.raw,
      reason:
        `pointer "${doc.pointer}" is not declared by the ${operation} OUTPUT contract. ` +
        `Valid: ${[...declared].join(', ')}. ` +
        'Every agent CLEO spawns is instructed to use these pointers, so a wrong one ' +
        'costs a turn and teaches the wrong envelope shape.',
    });
  }
  return violations;
}

// ---------------------------------------------------------------------------
// T12191 (GH #1373) — documented FLAGS must exist, not just the verb.
//
// Gates 14 and 15 assert the verb half of `cleo <verb> [<sub>] --flags` and
// stop there. citty 0.2.1 parses with `strict: false`, so a flag that never
// existed is absorbed as a positional and nothing reports it —
// `cleo init --yes` sat in `worktree-cleanup.yml` since PR #868 doing nothing.
//
// #1276 (T12139) installed `assertKnownFlags` at the lazy-command chokepoint.
// It originally wrapped only MANIFEST root verbs, so `cleo memory find
// --zzzbogus` was accepted on the shipped 2026.9.3 binary. The chokepoint now
// walks the whole command path (`validateCommandPath` in `lazy-command.ts`)
// and asserts each level's flags, so an unknown flag on a root verb AND on a
// `verb sub` is rejected with E_UNKNOWN_FLAG before anything runs: a
// documented bad flag is a hard failure the moment the caller upgrades.
// ---------------------------------------------------------------------------

/**
 * Long flags consumed by the CLI entry point rather than by any command.
 *
 * Parsed from `CLI_GLOBAL_FLAGS` in `strict-args.ts`, which that file declares
 * as the SSoT for the set and which `strict-flags-chokepoint.test.ts` asserts
 * `index.ts` against. Re-typing the list here would give this gate an allowlist
 * that drifts from the parser it models — and a gate that rejects a flag the
 * CLI accepts is worse than the silence it replaces.
 *
 * @param source - contents of `packages/cleo/src/cli/lib/strict-args.ts`.
 * @returns the global flag tokens, leading dashes included.
 * @task T12191
 */
export function loadGlobalFlags(source) {
  // Anchor on `Object.freeze([`, NOT on the first `[` after the identifier:
  // the declaration reads `CLI_GLOBAL_FLAGS: readonly string[] = Object.freeze([`
  // and the first bracket pair belongs to the TYPE ANNOTATION. Taking it
  // returned an empty set, and an empty global-flag set makes this gate report
  // `--json` as an unknown flag on every command that passes it.
  const at = source.indexOf('CLI_GLOBAL_FLAGS');
  if (at === -1) return new Set();
  const open = source.indexOf('Object.freeze([', at);
  if (open === -1) return new Set();
  const close = source.indexOf(']', open);
  if (close === -1) return new Set();
  return new Set([...source.slice(open, close).matchAll(/'(--?[\w-]+)'/g)].map((m) => m[1]));
}

/**
 * The full set of long flags a command accepts, mirroring the runtime's
 * `collectKnownLongFlags` in `strict-args.ts`.
 *
 * Three rules are copied from it deliberately, because a divergence in any one
 * of them produces a false violation on a flag that demonstrably works:
 *
 * - a POSITIONAL still contributes `--<name>`; citty's non-strict parse
 *   populates `args.<name>` for both spellings, and `cleo add --title "…"` is
 *   the form CLEO-INJECTION.md documents everywhere;
 * - a BOOLEAN also contributes `--no-<name>`;
 * - an `alias` contributes `-<a>` when single-character, `--<a>` otherwise,
 *   as a string or an array.
 *
 * Args a command spreads in from the operations registry
 * (`...paramsToCittyArgs(getOperationParams('query', 'tasks', 'show'))`) are
 * resolved through {@link extractRegistryParamFlags} when `registrySource` is
 * given (T13945): `cleo show --relations` is declared only there.
 *
 * @param source - the command module source.
 * @param name   - the command's `meta.name` (root verb or sub-verb).
 * @param registrySource - `operations-registry.ts` source, to resolve
 *   registry-spread args; omitted, those args stay unknown.
 * @param ident - the identifier the command is bound to (`treeCommand`); the
 *   search starts at its `defineCommand(`. Omitted or not found, the first
 *   command named `name` in the module is used.
 * @returns accepted flag tokens with leading dashes; EMPTY when the `args`
 *   block could not be located, which callers must treat as "unknown", never
 *   as "accepts nothing".
 * @task T12191
 */
export function extractAcceptedFlags(source, name, registrySource, ident) {
  // T14673: a module can define two commands with the same `meta.name`
  // (`deps.ts` holds both `cleo deps tree` and the top-level `cleo tree`), so
  // a caller that knows the command's binding resolves it from there.
  const from = ident ? commandDefinitionAt(source, ident) : 0;
  const metaRe = new RegExp(`meta:\\s*\\{[^}]*name:\\s*'${name}'`);
  const found = source.slice(from).search(metaRe);
  if (found === -1) return new Set();
  const metaAt = from + found;

  const argsMatch = /\bargs:\s*(\{|[A-Za-z_$][\w$]*)/g;
  argsMatch.lastIndex = metaAt;
  const m = argsMatch.exec(source);
  if (!m) return new Set();
  const nextDefine = source.indexOf('defineCommand(', metaAt + 1);
  if (nextDefine !== -1 && nextDefine < m.index) return new Set();

  // T14671: `args: paramsToCittyArgs(getOperationParams(…))` written inline.
  const inline = source.slice(m.index + m[0].length - m[1].length).match(REGISTRY_ARGS_CALL);
  if (inline?.index === 0) {
    return registrySource
      ? extractRegistryParamFlags(registrySource, inline[1], inline[2], inline[3])
      : new Set();
  }
  // T14667: `args: docsUpdateCliArgs` names a module const instead of an
  // inline literal; resolve it the same way a spread of it is resolved.
  if (m[1] !== '{') return argsConstFlags(source, m[1], registrySource, new Set());
  return argsBodyFlags(
    source,
    balancedBody(source, m.index + m[0].length),
    registrySource,
    new Set(),
  );
}

/**
 * The text between the brace that opens at `start - 1` and its match.
 *
 * @param source - any source text.
 * @param start - index just past an opening `{`.
 * @returns the body, without the braces.
 */
function balancedBody(source, start) {
  let depth = 1;
  let i = start;
  for (; i < source.length && depth > 0; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') depth--;
  }
  return source.slice(start, i - 1);
}

/**
 * Index of `const <ident> = defineCommand(` (exported or not, optionally
 * type-annotated) in a command module.
 *
 * @param source - the command module source.
 * @param ident - the command's binding name.
 * @returns the index, or 0 when the module has no such definition.
 * @task T14673
 */
function commandDefinitionAt(source, ident) {
  const at = source.search(new RegExp(`\\bconst ${ident}(?:\\s*:[^=]+)?\\s*=\\s*defineCommand\\(`));
  return at === -1 ? 0 : at;
}

/**
 * Flags a module-level args const declares (T14667): `const X = { … }` is
 * read as an args body, `const X = paramsToCittyArgs(getOperationParams(…))`
 * through the operations registry. An unknown or cyclic name contributes
 * nothing.
 *
 * @param source - the command module source.
 * @param ident - the const's name.
 * @param registrySource - `operations-registry.ts` source, or undefined.
 * @param seen - names already being resolved (cycle guard).
 * @returns accepted flag tokens.
 */
function argsConstFlags(source, ident, registrySource, seen) {
  if (seen.has(ident)) return new Set();
  seen.add(ident);
  const decl = source.match(new RegExp(`\\bconst ${ident}(?:\\s*:[^=]+)?\\s*=\\s*`));
  if (!decl) return new Set();
  const at = decl.index + decl[0].length;
  if (source[at] === '{')
    return argsBodyFlags(source, balancedBody(source, at + 1), registrySource, seen);
  const call = source.slice(at).match(REGISTRY_ARGS_CALL);
  if (call?.index === 0 && registrySource) {
    return extractRegistryParamFlags(registrySource, call[1], call[2], call[3]);
  }
  return new Set();
}

/** `paramsToCittyArgs(getOperationParams('<gateway>', '<domain>', '<op>'))`. */
const REGISTRY_ARGS_CALL =
  /paramsToCittyArgs\(\s*getOperationParams\(\s*'(query|mutate)',\s*'([\w.-]+)',\s*'([\w.-]+)'\s*\)\s*\)/;

/**
 * Args bound to a shared constant (`task: taskArg`), written out as inline
 * definitions. The key is a declared flag even when the constant is imported;
 * its alias and type are known only when the constant is in this module.
 *
 * @param source - the command module source.
 * @param body - the text inside the args object's braces, without comments.
 * @returns `key: {…}` lines, one per such key.
 * @task T16530
 */
function sharedArgBodies(source, body) {
  // Only this object's own keys: `default: LIMIT` inside an argument is none.
  let depth = 0;
  let top = '';
  for (const c of body) {
    if (c === '}' || c === ']' || c === ')') depth--;
    if (depth === 0) top += c;
    if (c === '{' || c === '[' || c === '(') depth++;
  }
  const lines = [];
  for (const [, key, ident] of top.matchAll(
    /(?:^|,)\s*'?([a-z][\w-]*)'?\s*:\s*([A-Za-z_$][\w$]*)\s*(?=,|$)/g,
  )) {
    const decl = source.match(new RegExp(`\\bconst ${ident}(?:\\s*:[^=]+)?\\s*=\\s*\\{`));
    const definition = decl ? balancedBody(source, decl.index + decl[0].length) : '';
    lines.push(`${key}: {${definition}}`);
  }
  return lines.join('\n');
}

/**
 * Flags an args object body declares: its own keys, registry spreads, and
 * spreads of other consts in the same module (T14667).
 *
 * @param source - the command module source.
 * @param rawBody - the text inside the args object's braces.
 * @param registrySource - `operations-registry.ts` source, or undefined.
 * @param seen - names already being resolved (cycle guard).
 * @returns accepted flag tokens.
 */
function argsBodyFlags(source, rawBody, registrySource, seen) {
  const own = rawBody.replace(/\/\/[^\n]*/g, '');
  const body = `${own}\n${sharedArgBodies(source, own)}`;

  const flags = new Set();
  for (const m of body.matchAll(/(?:^|[,{])\s*'?([a-z][\w-]*)'?\s*:\s*\{/gm)) {
    const key = m[1];
    const start = m.index + m[0].length;
    let d = 1;
    let j = start;
    for (; j < body.length && d > 0; j++) {
      if (body[j] === '{') d++;
      else if (body[j] === '}') d--;
    }
    const block = body.slice(start, j - 1);

    flags.add(`--${key}`);
    if (/type:\s*'positional'/.test(block)) continue;
    if (/type:\s*'boolean'/.test(block)) flags.add(`--no-${key}`);

    const single = block.match(/alias:\s*'([\w-]+)'/);
    if (single) flags.add(single[1].length === 1 ? `-${single[1]}` : `--${single[1]}`);
    const arr = block.match(/alias:\s*\[([^\]]*)\]/);
    if (arr) {
      for (const a of [...arr[1].matchAll(/'([\w-]+)'/g)].map((x) => x[1])) {
        flags.add(a.length === 1 ? `-${a}` : `--${a}`);
      }
    }
  }
  if (registrySource) {
    for (const m of body.matchAll(new RegExp(`\\.\\.\\.${REGISTRY_ARGS_CALL.source}`, 'g'))) {
      for (const f of extractRegistryParamFlags(registrySource, m[1], m[2], m[3])) flags.add(f);
    }
  }
  for (const [, ident] of body.matchAll(/\.\.\.([A-Za-z_$][\w$]*)\s*(?:,|$)/g)) {
    for (const f of argsConstFlags(source, ident, registrySource, seen)) flags.add(f);
  }
  return flags;
}

/**
 * The long flags an operation's registry `params` contribute to a command
 * that spreads them in with `paramsToCittyArgs(getOperationParams(...))`.
 *
 * Mirrors `paramsToCittyArgs` (`packages/contracts/src/operations/params.ts`):
 * the arg name is `cli.flag` or else `name`, a `cli.short` becomes an alias,
 * and the {@link extractAcceptedFlags} rules apply (a positional still
 * contributes `--<name>`, a boolean also `--no-<name>`).
 *
 * @param registrySource - `operations-registry.ts` source.
 * @param gateway - `query` or `mutate`.
 * @param domain - operation domain, e.g. `tasks`.
 * @param operation - operation name, e.g. `show`.
 * @returns accepted flag tokens; EMPTY when the entry or its params could not
 *   be located.
 * @task T13945
 */
export function extractRegistryParamFlags(registrySource, gateway, domain, operation) {
  const flags = new Set();
  const entryRe = new RegExp(
    `gateway:\\s*'${gateway}',\\s*domain:\\s*'${domain}',\\s*operation:\\s*'${operation.replace(/\./g, '\\.')}',`,
  );
  const entryAt = registrySource.search(entryRe);
  if (entryAt === -1) return flags;
  const nextEntry = registrySource.indexOf('gateway:', entryAt + 1);
  const paramsAt = registrySource.indexOf('params: [', entryAt);
  if (paramsAt === -1 || (nextEntry !== -1 && paramsAt > nextEntry)) return flags;

  let i = paramsAt + 'params: ['.length;
  let depth = 1;
  let objStart = -1;
  let braces = 0;
  for (; i < registrySource.length && depth > 0; i++) {
    const c = registrySource[i];
    if (c === '[') depth++;
    else if (c === ']') depth--;
    else if (c === '{') {
      if (braces === 0) objStart = i;
      braces++;
    } else if (c === '}') {
      braces--;
      if (braces === 0 && objStart !== -1) {
        const param = registrySource.slice(objStart, i + 1);
        const name = param.match(/\bname:\s*'([\w-]+)'/)?.[1];
        if (name) {
          const arg = param.match(/\bflag:\s*'([\w-]+)'/)?.[1] ?? name;
          flags.add(`--${arg}`);
          const positional = /\bpositional:\s*true/.test(param);
          if (!positional && /\btype:\s*'boolean'/.test(param)) flags.add(`--no-${arg}`);
          const short = param.match(/\bshort:\s*'-?([\w-]+)'/)?.[1];
          if (short && !positional) flags.add(short.length === 1 ? `-${short}` : `--${short}`);
        }
        objStart = -1;
      }
    }
  }
  return flags;
}

/**
 * Flags a command REMOVED, parsed from `RETIRED_FLAG_GUIDANCE` in
 * `strict-args.ts`.
 *
 * Documentation that names a retired flag in order to say it is gone —
 * "`cleo complete --force` removed per ADR-051" — is the flag equivalent of
 * {@link RETIRED_COMMAND_ALLOWLIST}, and failing it would make this gate
 * demand the deletion of the sentence that tells an agent what to do instead.
 *
 * @param source - contents of `packages/cleo/src/cli/lib/strict-args.ts`.
 * @returns map of command name → set of retired flag tokens.
 * @task T12191
 */
export function loadRetiredFlags(source) {
  const at = source.indexOf('RETIRED_FLAG_GUIDANCE');
  if (at === -1) return new Map();
  const end = source.indexOf('\n]);', at);
  const body = source.slice(at, end === -1 ? source.length : end);

  const out = new Map();
  // Entries read `[ 'complete', new Map([[ '--force', '…' ]]) ]`.
  for (const m of body.matchAll(/\[\s*'([a-z][\w-]*)',\s*new Map\(\[([\s\S]*?)\]\)/g)) {
    const flags = new Set([...m[2].matchAll(/'(--[\w-]+)'/g)].map((f) => f[1]));
    if (flags.size > 0) out.set(m[1], flags);
  }
  // Aliases share their target's guidance (`done` → `complete`).
  for (const m of body.matchAll(
    /RETIRED_FLAG_ALIASES[\s\S]*?\[\['([a-z][\w-]*)',\s*'([a-z][\w-]*)'\]\]/g,
  )) {
    const target = out.get(m[2]);
    if (target) out.set(m[1], target);
  }
  return out;
}

/**
 * `cleo <verb> [<sub>] [flags…]` occurrences, WITH the flags each one passes.
 *
 * Shared by gates 14 and 15 so the two cannot disagree about what a call site
 * is. Backslash continuations are joined first — a workflow that writes
 * `cleo release plan "$V" \` then `--epic "$E"` on the next line is one
 * invocation, and matching line-locally would silently see it as zero flags,
 * which is the under-report shape this gate exists to remove.
 *
 * A BACKTICK terminates the tail. Without that, a markdown line carrying two
 * code spans — ``cleo init --yes`` and ``cleo orchestrate ready --epic <id>`` —
 * parses as ONE invocation of `init` that swallows the prose between them, so
 * the report blames `--epic` on `init` and never mentions `orchestrate ready`
 * at all. The gate still fired, at the wrong command and with one defect
 * hidden; a violation attributed to the wrong call site is a violation nobody
 * can act on.
 *
 * A `<placeholder>` is an accepted token: documentation is written as
 * `cleo docs add <taskId> <file> --type <kind>`, and stopping the scan at the
 * first `<` drops every flag on such a line. Everything else terminates at a
 * shell metacharacter, so `|| pnpm dlx … init --yes` is attributed to the
 * SECOND command rather than folded into the first.
 *
 * @param text - markdown, YAML `run:` lines, or any shell-ish text.
 * @returns `{verb, sub, flags, line, raw}` records in document order.
 * @task T12191
 */
export function extractInvocationsWithFlags(text) {
  const INVOCATION =
    /(?<![\w/@.-])cleo[ \t]+([a-z][\w-]*)((?:[ \t]+(?:<[\w-]+>|[^\s|&;<>#()'"`]+|'[^']*'|"[^"]*"))*)/g;

  const out = [];
  // Join continuations while preserving the ORIGINAL line number of the head.
  const raw = text.split('\n');
  const joined = [];
  for (let i = 0; i < raw.length; i++) {
    let line = raw[i];
    const start = i + 1;
    while (/\\$/.test(line) && i + 1 < raw.length) {
      line = `${line.slice(0, -1)} ${raw[++i].trim()}`;
    }
    joined.push({ line, no: start });
  }

  for (const { line, no } of joined) {
    for (const m of line.matchAll(INVOCATION)) {
      const tail = m[2] ?? '';
      const first = tail.trim().split(/\s+/)[0];
      const sub = first && /^[a-z][\w-]*$/.test(first) ? first : null;
      const flags = [...tail.matchAll(/(?:^|\s)(--?[a-zA-Z][\w-]*)/g)].map((f) => f[1]);
      out.push({ verb: m[1], sub, flags, line: no, raw: m[0].trim() });
    }
  }
  return out;
}

/**
 * Flags a command module takes from a sibling command's exported args object
 * (`args: { ...completeCommandArgs, … }`, T14299): each `...<name>CommandArgs`
 * spread is resolved through the module's `import { <name>CommandArgs } from
 * './<module>.js'` to that module's `export const <name>CommandArgs = { … }`.
 * A spread that cannot be resolved contributes nothing.
 *
 * @param source - the command module source.
 * @param repoRoot - absolute repo root.
 * @returns accepted flag tokens from the resolved spreads.
 * @task T14299
 */
export function spreadCommandArgFlags(source, repoRoot) {
  const flags = new Set();
  for (const [, name] of source.matchAll(/\.\.\.(\w+CommandArgs)\b/g)) {
    const from = source.match(
      new RegExp(`import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*'\\./([\\w-]+)\\.js'`),
    );
    if (!from) continue;
    let sibling;
    try {
      sibling = readFileSync(
        join(repoRoot, 'packages/cleo/src/cli/commands', `${from[1]}.ts`),
        'utf-8',
      );
    } catch {
      continue;
    }
    const at = sibling.indexOf(`export const ${name} = {`);
    if (at === -1) continue;
    const start = at + `export const ${name} = {`.length;
    let depth = 1;
    let i = start;
    for (; i < sibling.length && depth > 0; i++) {
      if (sibling[i] === '{') depth++;
      else if (sibling[i] === '}') depth--;
    }
    const body = sibling.slice(start, i - 1);
    // The same key rules as a command's own args block.
    const synthetic = `defineCommand({ meta: { name: '__spread__' }, args: {${body}} })`;
    for (const flag of extractAcceptedFlags(synthetic, '__spread__')) flags.add(flag);
  }
  return flags;
}

/**
 * The expression a group's root `subCommands` block binds a sub-verb to:
 * `depsTreeCommand` for `tree: depsTreeCommand`, or a lazy `async () => …`.
 *
 * @param source - the group's module source.
 * @param verb - the group's root verb.
 * @param sub - the sub-command key.
 * @returns the bound expression text, or null when the entry is absent.
 * @task T14673
 */
export function subCommandBinding(source, verb, sub) {
  const exportAt = source.search(new RegExp(`export const ${verb}Command\\s*[:=]`));
  if (exportAt === -1) return null;
  const blockAt = source.indexOf('subCommands: {', exportAt);
  if (blockAt === -1) return null;
  const block = balancedBody(source, blockAt + 'subCommands: {'.length);
  const key = sub.replace(/[-]/g, '\\-');
  return block.match(new RegExp(`(?:^|[,{\\s])'?${key}'?\\s*:\\s*([^,\\n]+)`))?.[1] ?? null;
}

/**
 * @param binding - a {@link subCommandBinding} result.
 * @returns the identifier it starts with, or undefined for a lazy import.
 */
function bindingIdent(binding) {
  return binding.match(/^([A-Za-z_$][\w$]*)/)?.[1];
}

/**
 * Source of the module that defines a group's sub-command when the group's
 * own module only references it (T14667): `migrate: migrateCommand` resolves
 * through `import { migrateCommand } from './docs/migrate.js'`, and
 * `'gate-text': async () => (await import('./doctor-gate-text.js')).x`
 * through its dynamic import.
 *
 * @param source - the group's module source.
 * @param modulePath - that module's path under `packages/cleo/src/cli/commands`
 *   without extension (from the command manifest).
 * @param verb - the group's root verb.
 * @param sub - the sub-command key.
 * @param repoRoot - absolute repo root.
 * @returns the defining module's source, or null when it cannot be located.
 * @task T14667
 */
export function subCommandModuleSource(source, modulePath, verb, sub, repoRoot) {
  if (!modulePath) return null;
  const binding = subCommandBinding(source, verb, sub);
  if (!binding) return null;

  let rel = binding.match(/import\('(\.{1,2}\/[\w./-]+)\.js'\)/)?.[1];
  if (!rel) {
    const ident = bindingIdent(binding);
    if (!ident) return null;
    rel = source.match(
      new RegExp(`import\\s*\\{[^}]*\\b${ident}\\b[^}]*\\}\\s*from\\s*'(\\.{1,2}/[\\w./-]+)\\.js'`),
    )?.[1];
  }
  if (!rel) return null;
  try {
    return readFileSync(
      join(repoRoot, 'packages/cleo/src/cli/commands', dirname(modulePath), `${rel}.ts`),
      'utf-8',
    );
  } catch {
    return null;
  }
}

/**
 * Build the flag checker shared by gates 14 and 15.
 *
 * Everything it compares against is read from SOURCE at call time — the global
 * flag list, the retired-flag map and each
 * command's `args` block. There is no second copy of any of them in this file,
 * because a gate whose allowlist drifts from the parser it models starts
 * rejecting flags the CLI accepts, which is worse than the silence it replaces.
 *
 * @param repoRoot - absolute repo root.
 * @returns `{ check, sourceForVerb }` — `check(invocation)` returns a violation
 *   record or `null`.
 * @task T12191
 */
export function makeFlagChecker(repoRoot) {
  const manifestSource = readFileSync(
    join(repoRoot, 'packages/cleo/src/cli/generated/command-manifest.ts'),
    'utf-8',
  );
  const moduleByVerb = new Map();
  // T14673: the export a verb loads (`cleo tree` → `treeCommand` in deps.ts).
  const exportByVerb = new Map();
  for (const e of manifestSource.matchAll(
    /(?:exportName:\s*'([^']+)',\s*)?name:\s*'([^']+)',[\s\S]{0,400}?import\('\.\.\/commands\/([^']+)\.js'\)/g,
  )) {
    moduleByVerb.set(e[2], e[3]);
    if (e[1]) exportByVerb.set(e[2], e[1]);
  }

  const strictArgs = readFileSync(
    join(repoRoot, 'packages/cleo/src/cli/lib/strict-args.ts'),
    'utf-8',
  );
  const globalFlags = loadGlobalFlags(strictArgs);
  const retiredFlags = loadRetiredFlags(strictArgs);
  if (globalFlags.size === 0) {
    throw new Error(
      'lint: CLI_GLOBAL_FLAGS parsed as EMPTY from strict-args.ts. Refusing to run — ' +
        'an empty global-flag set would report --json as unknown on every command.',
    );
  }

  // T13945: commands that spread their args from the operations registry
  // (`cleo show`) declare those flags only there.
  const registrySource = readFileSync(
    join(repoRoot, 'packages/contracts/src/dispatch/operations-registry.ts'),
    'utf-8',
  );

  const cache = new Map();
  const sourceForVerb = (verb) => {
    if (cache.has(verb)) return cache.get(verb);
    const mod = moduleByVerb.get(verb);
    let source = null;
    if (mod) {
      try {
        source = readFileSync(
          join(repoRoot, 'packages/cleo/src/cli/commands', `${mod}.ts`),
          'utf-8',
        );
      } catch {
        source = null;
      }
    }
    cache.set(verb, source);
    return source;
  };

  const mod = (verb) => moduleByVerb.get(verb);

  /**
   * @param inv - one record from {@link extractInvocationsWithFlags}.
   * @returns violation record, or null when the invocation is clean or
   *   unresolvable. UNRESOLVABLE IS NOT A VIOLATION: an `args` block this
   *   parser cannot locate yields an empty accepted-set, and reporting every
   *   flag on such a command would be a gate failing on its own blind spot.
   */
  const check = (inv) => {
    if (inv.flags.length === 0) return null;
    const source = sourceForVerb(inv.verb);
    if (!source) return null;

    const subs = extractRootSubCommands(source, inv.verb);
    const isGroup = subs.size > 0;
    // A group command's second token is only a sub-verb if it IS one; anything
    // else is a positional or a flag, and the invocation runs the group's own
    // root args (`cleo doctor --detailed`, T14667). A root without args stays
    // unresolvable below.
    const isSub = isGroup && inv.sub !== null && subs.has(inv.sub);
    const target = isSub ? inv.sub : inv.verb;

    // T14667: a sub-command defined in another module (`migrate: migrateCommand`
    // imported from './docs/migrate.js') declares its args there.
    // T14673: resolve the command by its path — the manifest export for a root
    // verb, the group's `subCommands` binding for a sub-verb — never by the
    // first `meta.name` match in the module.
    const binding = isSub ? subCommandBinding(source, inv.verb, target) : null;
    const ident = isSub ? binding && bindingIdent(binding) : exportByVerb.get(inv.verb);
    let argsSource = source;
    let accepted = extractAcceptedFlags(source, target, registrySource, ident);
    if (accepted.size === 0 && isSub) {
      argsSource = subCommandModuleSource(source, mod(inv.verb), inv.verb, target, repoRoot);
      if (argsSource) accepted = extractAcceptedFlags(argsSource, target, registrySource, ident);
    }
    if (accepted.size === 0) return null;
    // T14299: `cleo done` spreads `...completeCommandArgs` from complete.ts;
    // an imported sibling command's args object declares flags too.
    for (const flag of spreadCommandArgFlags(argsSource, repoRoot)) accepted.add(flag);

    const label = isSub ? `${inv.verb} ${target}` : inv.verb;
    const retired = retiredFlags.get(target) ?? new Set();
    const bad = inv.flags.filter((f) => !accepted.has(f) && !globalFlags.has(f) && !retired.has(f));
    if (bad.length === 0) return null;

    // The lazy-command chokepoint asserts flags along the whole command path
    // (T14671), so a `verb sub` rejects an unknown flag exactly as a root verb.
    return {
      ...inv,
      label,
      guard: 'rejects',
      bad,
      accepted: [...accepted].sort(),
      reason: `\`cleo ${label}\` has no flag ${bad.join(', ')} — the CLI rejects it with E_UNKNOWN_FLAG (exit 6)`,
    };
  };

  return { check, sourceForVerb };
}

/**
 * Flag violations in a text surface.
 *
 * @param text    - the document.
 * @param checker - from {@link makeFlagChecker}.
 * @param skipComment - optional predicate; a line it accepts is not scanned.
 * @returns violation records (empty when clean).
 * @task T12191
 */
export function findFlagViolations(text, checker, skipComment) {
  const out = [];
  const seen = new Set();
  for (const inv of extractInvocationsWithFlags(text)) {
    if (skipComment?.(inv.raw)) continue;
    const v = checker.check(inv);
    if (!v) continue;
    const key = `${v.label}:${v.bad.join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}

/**
 * Resolve a top-level verb to its command-module source, reading each module
 * at most once. Shared with the skill command gate (T12649).
 *
 * @param root - repository root.
 * @returns `(verb) => source | null`.
 */
export function makeSourceForVerb(root) {
  const manifestSrc = readFileSync(
    join(root, 'packages/cleo/src/cli/generated/command-manifest.ts'),
    'utf-8',
  );
  const moduleByVerb = new Map(
    [
      ...manifestSrc.matchAll(
        /name:\s*'([^']+)',[\s\S]{0,400}?import\('\.\.\/commands\/([^']+)\.js'\)/g,
      ),
    ].map((m) => [m[1], m[2]]),
  );
  const cache = new Map();
  return (verb) => {
    if (cache.has(verb)) return cache.get(verb);
    const mod = moduleByVerb.get(verb);
    let source = null;
    if (mod) {
      try {
        source = readFileSync(join(root, 'packages/cleo/src/cli/commands', `${mod}.ts`), 'utf-8');
      } catch {
        source = null;
      }
    }
    cache.set(verb, source);
    return source;
  };
}

if (isMain(import.meta.url)) {
  const asJson = process.argv.includes('--json');
  const markdown = readInjectionTemplates(REPO_ROOT);
  const neededSubs = new Set(
    extractCleoCommands(markdown)
      .filter((c) => c.sub !== null)
      .map((c) => c.verb),
  );
  const registry = loadRegistry(neededSubs);
  const violations = findViolations(markdown, registry);

  // T12077: existence is not enough — a documented invocation must also be
  // runnable. Resolve each verb's module source once and check required flags.
  const sourceForVerb = makeSourceForVerb(REPO_ROOT);
  violations.push(...findRequiredArgViolations(markdown, sourceForVerb));

  // T12127: existence and runnability are still not enough — a documented
  // `--field` pointer must also RESOLVE against the op's OUTPUT contract.
  const pointerContracts = loadFieldPointerContracts(
    readFileSync(
      join(REPO_ROOT, 'packages/contracts/src/operations/output-contracts-data.ts'),
      'utf-8',
    ),
  );
  violations.push(...findPointerViolations(markdown, pointerContracts, sourceForVerb));

  // T12191 (GH #1373): existence, runnability and pointer-resolution are STILL
  // not enough — a documented flag must exist. citty parses with
  // `strict: false`, so `cleo memory decision-find --epic <epicId>` returned
  // the UNFILTERED decision set and looked like a successful narrow query.
  // Four such flags were documented here, two of them in the mandated
  // orchestration path every agent is told to run on an epic of five or more.
  violations.push(...findFlagViolations(markdown, makeFlagChecker(REPO_ROOT)));

  if (asJson) {
    process.stdout.write(`${JSON.stringify({ violations }, null, 2)}\n`);
  } else if (violations.length > 0) {
    process.stderr.write(
      `CLEO-INJECTION.md / CLEO-REFERENCE.md have ${violations.length} unresolvable reference(s) ` +
        '(a command that does not exist, an invocation that cannot run, a ' +
        '`--field` pointer the operation does not declare, or a flag the ' +
        'command does not accept).\n' +
        'Every agent CLEO spawns is instructed to follow these.\n\n',
    );
    for (const v of violations) {
      process.stderr.write(`  ✗ ${v.raw}\n      ${v.reason}\n`);
    }
    process.stderr.write(
      '\nFix the template, or implement the command / add the pointer to the contract.\n',
    );
  } else {
    process.stdout.write(
      `CLEO-INJECTION.md + CLEO-REFERENCE.md: all ${extractCleoCommands(markdown).length} referenced commands exist, ` +
        `all ${extractDocumentedPointers(markdown).filter((d) => d.verb !== null).length} documented --field pointer(s) resolve ` +
        `(${extractDocumentedPointers(markdown).filter((d) => d.verb === null).length} unattributable, counted not judged), ` +
        `and every flag on the ${extractInvocationsWithFlags(markdown).filter((i) => i.flags.length > 0).length} flagged invocation(s) is declared.\n`,
    );
  }
  process.exit(violations.length > 0 ? 1 : 0);
}
