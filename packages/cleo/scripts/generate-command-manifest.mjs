#!/usr/bin/env node
/**
 * Build-time generator: scans `packages/cleo/src/cli/commands/*.ts` and emits
 * `packages/cleo/src/cli/generated/command-manifest.ts` — a static index of
 * `{ exportName, importPath, meta: { name, description } }` for every exported
 * `xxxCommand` constant.
 *
 * Why
 * ----
 * The CLI entry point uses this manifest to register lazy command wrappers:
 * `meta` is read eagerly (so `--help` works without loading every command),
 * and the actual command module is `import()`-ed only when the user runs it.
 *
 * Each command file remains the single source of truth for its own metadata —
 * this script just bridges that to a static index the bundler can analyse.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(__dirname, '..');
/** Monorepo root — `packages/cleo` is two levels down. */
const REPO_ROOT = resolve(PKG_ROOT, '..', '..');
/**
 * `--check` verifies without writing.
 *
 * `pretypecheck` and `prebuild` use it, because a build step must NOT mutate a
 * tracked file: it dirties every agent's working tree and changes the evidence
 * cache fingerprint as a side effect of running a tool (gh#1306).
 */
const CHECK_ONLY = process.argv.slice(2).includes('--check');
const COMMANDS_DIR = join(PKG_ROOT, 'src', 'cli', 'commands');
const OUTPUT_DIR = join(PKG_ROOT, 'src', 'cli', 'generated');
const OUTPUT_FILE = join(OUTPUT_DIR, 'command-manifest.ts');
const TOOL_INDEX_FILE = join(OUTPUT_DIR, 'command-dispatches.ts');

/**
 * Match `export const fooCommand = defineCommand({` (with optional `as CommandDef`
 * type assertions) plus the immediately-following `meta: { name: '...', description: '...' }`
 * block. Multi-line descriptions are captured inside the same string literal.
 */
const COMMAND_BLOCK_RE =
  /export\s+const\s+(\w+Command)\s*(?::\s*\w+)?\s*=\s*defineCommand\s*\(\s*\{[\s\S]*?meta\s*:\s*\{([\s\S]*?)\}/g;

const NAME_RE = /name\s*:\s*['"`]([^'"`]+)['"`]/;
// The delimiter is CAPTURED and the body runs lazily to the matching one.
// The previous class excluded every quote character, so a description
// delimited by ' that CONTAINED a ` terminated at the backtick and the
// rest was silently dropped — `cleo show`'s help lost everything after
// 'Accepts SEVERAL ids — '. These strings are what agents read in --help.
const DESC_RE = /description\s*:\s*(['"`])((?:\\.|[^\\])*?)\1/;

/**
 * Match a registry dispatch call with literal gateway, domain and operation:
 * dispatchFromCli('query', 'tasks', 'find', ...) or dispatchRaw(...). The
 * linked operation keys feed the tool tree (cleo ops --tree). Static and best
 * effort: a call whose operation name is computed is not seen.
 */
const DISPATCH_RE =
  /dispatch(?:FromCli|Raw)\(\s*['"](?:query|mutate)['"]\s*,\s*['"]([a-z]+)['"]\s*,\s*['"]([A-Za-z0-9._-]+)['"]/g;

function extractDispatches(block, wrappers = new Map()) {
  const keys = new Set();
  let m;
  DISPATCH_RE.lastIndex = 0;
  while ((m = DISPATCH_RE.exec(block)) !== null) keys.add(m[1] + '.' + m[2]);
  // A local wrapper that forwards its own operation argument (docs.ts dispatchDocsRaw):
  // its call sites with a literal operation are dispatches of the wrapper's domain.
  for (const [name, domain] of wrappers) {
    const re = new RegExp('\\b' + name + '\\(\\s*[\'"](?:query|mutate)[\'"]\\s*,\\s*[\'"]([A-Za-z0-9._-]+)[\'"]', 'g');
    while ((m = re.exec(block)) !== null) keys.add(domain + '.' + m[1]);
  }
  return [...keys].sort();
}

/**
 * Local wrapper functions that pass a variable operation to a literal domain:
 * function w(gateway, operation, ...) { dispatchRaw(gateway, 'docs', operation, ...) }.
 * Returns name -> domain so extractDispatches can credit the wrapper's call sites.
 */
const WRAPPER_BODY_RE =
  /dispatch(?:FromCli|Raw)\(\s*[A-Za-z_$][\w$]*\s*,\s*['"]([a-z]+)['"]\s*,\s*[A-Za-z_$][\w$]*\s*[,)]/;

function findWrappers(text, spans) {
  const wrappers = new Map();
  for (const sp of spans) {
    const body = text.slice(sp.start, sp.end);
    if (!/^(?:export\s+)?(?:async\s+)?function\b/.test(body)) continue;
    const m = WRAPPER_BODY_RE.exec(body);
    if (m) wrappers.set(sp.name, m[1]);
  }
  return wrappers;
}

/**
 * Top-level declarations of a command file, each spanning to the next one.
 * Static and best effort: a const, let, var, function or class at column 0.
 */
const DECL_RE = /^(?:export\s+)?(?:const|let|var|async\s+function|function|class)\s+([A-Za-z_$][\w$]*)/gm;

function declarationIndex(text, file) {
  const found = [];
  let m;
  DECL_RE.lastIndex = 0;
  while ((m = DECL_RE.exec(text)) !== null) found.push({ name: m[1], start: m.index });
  const spans = found.map((d, i) => ({
    name: d.name,
    start: d.start,
    end: i + 1 < found.length ? found[i + 1].start : text.length,
  }));
  const byName = new Map(spans.map((span) => [span.name, span]));
  indexFactoryCalls(text, byName);
  return { byName, wrappers: findWrappers(text, spans), imports: importsOf(text, file) };
}

/**
 * A factory passes options.gateway and options.operation to a fixed domain.
 * Parse just these files so only real references and top-level literal options count.
 */
function indexFactoryCalls(text, declarations) {
  if (!/dispatch(?:FromCli|Raw)\(\s*\w+\.gateway\b/.test(text)) return;
  const source = ts.createSourceFile('commands.ts', text, ts.ScriptTarget.Latest);
  const factories = new Map();
  for (const stmt of source.statements) {
    if (!ts.isFunctionDeclaration(stmt) || !stmt.name || !stmt.body) continue;
    const parameter = stmt.parameters[0]?.name.getText(source);
    function visit(node) {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        /^dispatch(?:FromCli|Raw)$/.test(node.expression.text)
      ) {
        const [gateway, domain, operation] = node.arguments;
        if (
          gateway?.getText(source) === parameter + '.gateway' &&
          domain &&
          ts.isStringLiteral(domain) &&
          operation?.getText(source) === parameter + '.operation'
        ) {
          factories.set(stmt.name.text, domain.text);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(stmt.body);
  }
  if (!factories.size) return;
  for (const stmt of source.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      const span = declarations.get(decl.name.getText(source));
      if (!span || !decl.initializer) continue;
      const refs = new Set();
      function visit(node) {
        if (ts.isPropertyAssignment(node)) return visit(node.initializer);
        if (ts.isPropertyAccessExpression(node)) return visit(node.expression);
        if (ts.isIdentifier(node)) refs.add(node.text);
        ts.forEachChild(node, visit);
      }
      visit(decl.initializer);
      span.refs = refs;
      const call = decl.initializer;
      if (!ts.isCallExpression(call)) continue;
      const domain = factories.get(call.expression.getText(source));
      const opts = call.arguments[0];
      if (!domain || !opts || !ts.isObjectLiteralExpression(opts)) continue;
      const values = new Map();
      for (const prop of opts.properties) {
        // A later spread or computed name can override either literal.
        if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name)) values.clear();
        else if (ts.isPropertyAssignment(prop) && ts.isStringLiteral(prop.initializer))
          values.set(prop.name.text, prop.initializer.text);
        else values.delete(prop.name.text);
      }
      const gateway = values.get('gateway');
      const operation = values.get('operation');
      if ((gateway === 'query' || gateway === 'mutate') && operation)
        span.factoryKey = domain + '.' + operation;
    }
  }
}

/**
 * The dispatch keys a command reaches: its own declaration plus every top-level
 * declaration it references, transitively (subcommands and helpers), so a command
 * gets the dispatches of the code it actually wires in, not of whatever sits next
 * to it in the file (T14857 review: docs.* were credited to llm-output).
 */
function dispatchesFor(text, index, rootName, file) {
  const keys = new Set();
  const seen = new Set();
  const queue = [{ file, text, index, name: rootName }];
  function follow(target, name) {
    // Shared library calls do not make every importing command a dispatcher.
    const entry = isCommandFile(target) ? loadFile(target) : null;
    if (entry) queue.push({ file: target, ...entry, name });
  }
  while (queue.length > 0) {
    const cur = queue.pop();
    const id = cur.file + '#' + cur.name;
    if (seen.has(id)) continue;
    seen.add(id);
    const { byName, wrappers, imports } = cur.index;
    const span = byName.get(cur.name);
    if (!span) continue;
    if (span.factoryKey) keys.add(span.factoryKey);
    const body = cur.text.slice(span.start, span.end);
    for (const k of extractDispatches(body, wrappers)) keys.add(k);
    // Lazy handlers have no file-wide binding. Follow only loaders in this declaration.
    const lazy = /=>\s*\(\s*await\s+import\(\s*['"](\.[^'"]+)['"]\s*\)\s*\)\s*\.\s*([\w$]+)/g;
    for (const [, specifier, name] of body.matchAll(lazy)) {
      follow(resolve(dirname(cur.file), specifier.replace(/\.js$/, '.ts')), name);
    }
    for (const ident of span.refs ?? body.match(/[A-Za-z_$][\w$]*/g) ?? []) {
      if (byName.has(ident)) {
        queue.push({ ...cur, name: ident });
      } else if (imports.has(ident)) {
        const imp = imports.get(ident);
        follow(imp.file, imp.name);
      }
    }
  }
  return [...keys].sort();
}

const fileCache = new Map();
function isCommandFile(path) {
  const normalized = path.replaceAll('\\', '/');
  return normalized.includes('/src/cli/commands/') && !normalized.includes('/__tests__/');
}
function loadFile(path) {
  if (fileCache.has(path)) return fileCache.get(path);
  let entry = null;
  try {
    const text = readFileSync(path, 'utf8');
    entry = { text, index: declarationIndex(text, path) };
  } catch {
    entry = null;
  }
  fileCache.set(path, entry);
  return entry;
}

/** Relative named imports of a file: local identifier -> { file, name } (static, best effort). */
function importsOf(text, file) {
  const out = new Map();
  const re = /import\s*\{([^}]*)\}\s*from\s*['"](\.[^'"]+)['"]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const target = resolve(dirname(file), m[2].replace(/\.js$/, '.ts'));
    for (const part of m[1].split(',')) {
      const [orig, alias] = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/);
      if (orig) out.set((alias ?? orig).trim(), { file: target, name: orig.trim() });
    }
  }
  return out;
}

/** Read command metadata and the dispatches reachable from each export. */
export function extractFromFile(file) {
  const text = readFileSync(file, 'utf8');
  const index = declarationIndex(text, file);
  const results = [];
  let match;
  COMMAND_BLOCK_RE.lastIndex = 0;
  while ((match = COMMAND_BLOCK_RE.exec(text)) !== null) {
    const exportName = match[1];
    const metaBlock = match[2];
    const nameMatch = metaBlock.match(NAME_RE);
    const descMatch = metaBlock.match(DESC_RE);
    if (!nameMatch) continue; // skip if no name field
    results.push({
      exportName,
      name: nameMatch[1],
      description: descMatch ? descMatch[2] : '',
      dispatches: dispatchesFor(text, index, exportName, file),
    });
  }
  return results;
}

function main() {
  const files = readdirSync(COMMANDS_DIR)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .sort();

  const entries = [];
  for (const f of files) {
    const path = join(COMMANDS_DIR, f);
    const fileEntries = extractFromFile(path);
    for (const e of fileEntries) {
      entries.push({
        ...e,
        // Import path used at runtime — relative to cli/generated/
        importPath: `../commands/${f.replace(/\.ts$/, '.js')}`,
        // Whether this export is a SubCommand-only binding (mounted under a
        // parent command). SubCommands MAY share a `meta.name` with a
        // top-level command — the parent command's `subCommands` table
        // disambiguates at run time (e.g. `cleo verify` vs `cleo backup verify`).
        isSubCommand: /SubCommand$/.test(e.exportName),
      });
    }
  }

  if (entries.length === 0) {
    console.error('generate-command-manifest: no commands found in', COMMANDS_DIR);
    process.exit(1);
  }

  // Detect duplicate command names so we surface conflicts at build time.
  // SubCommand exports are skipped when a non-SubCommand owns the name — the
  // SubCommand is mounted under its parent in source and never collides at
  // the top level. Two TOP-level commands sharing a name is still an error.
  const topLevelByName = new Map();
  for (const e of entries) {
    if (e.isSubCommand) continue;
    const prev = topLevelByName.get(e.name);
    // Same export name in two files is a collision too (T15166: two
    // `orchestratorCommand` exports both claimed `orchestrator`).
    if (prev && (prev.exportName !== e.exportName || prev.importPath !== e.importPath)) {
      console.error(
        `generate-command-manifest: duplicate command name "${e.name}" — ` +
          `${prev.exportName} (${prev.importPath}) and ${e.exportName} (${e.importPath})`,
      );
      process.exit(1);
    }
    topLevelByName.set(e.name, e);
  }
  // Prune SubCommand entries whose name is already owned by a top-level
  // command — keeping them in the manifest would silently override the
  // top-level binding via `subCommands[entry.name] = wrapper` in
  // `packages/cleo/src/cli/index.ts`.
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.isSubCommand && topLevelByName.has(e.name)) {
      entries.splice(i, 1);
    }
  }

  const banner = `/**
 * AUTO-GENERATED by packages/cleo/scripts/generate-command-manifest.mjs.
 * DO NOT EDIT MANUALLY — regenerate via \`pnpm --filter @cleocode/cleo run gen:manifest\`.
 *
 * This file is the eagerly-loaded index of CLI commands. Each entry carries the
 * static \`meta\` plus a dynamic \`load()\` that imports the command on demand.
 *
 * The point: \`cleo --help\` and \`cleo --version\` no longer transitively load
 * 111 command modules + their CORE/SQLite/drizzle dependency trees. Only the
 * matched command's module is loaded at run time.
 */

import type { CommandDef } from 'citty';

/**
 * One entry per exported \`xxxCommand\` discovered in src/cli/commands/.
 * Identified by both \`exportName\` (some files export multiple commands)
 * and \`name\` (the user-facing CLI subcommand).
 */
export interface CommandManifestEntry {
  /** The exported binding inside the command module (e.g. \`findCommand\`). */
  readonly exportName: string;
  /** The user-facing CLI name (e.g. \`find\`). Matches \`meta.name\` in source. */
  readonly name: string;
  /** Short description shown in \`cleo --help\`. Matches \`meta.description\` in source. */
  readonly description: string;
  /** Dynamic import — resolves to the full \`CommandDef\` only when invoked. */
  readonly load: () => Promise<CommandDef>;
}
`;

  const lines = [banner, '', 'export const COMMAND_MANIFEST: readonly CommandManifestEntry[] = [', ];
  for (const e of entries) {
    const desc = e.description.replace(/'/g, "\\'");
    lines.push(
      `  {`,
      `    exportName: '${e.exportName}',`,
      `    name: '${e.name}',`,
      `    description: '${desc}',`,
      `    load: async () => (await import('${e.importPath}')).${e.exportName} as CommandDef,`,
      `  },`,
    );
  }
  lines.push('] as const;', '');

  writeOrCheck(OUTPUT_FILE, formatSource(lines.join('\n')), entries.length);

  // T14857: the dispatch table lives in its own module that only the tool tree
  // imports, so the startup manifest (and index.js) stays as small as before.
  // cli/index.ts also installs root aliases and an eager version command.
  // Discover them here without importing the CLI entrypoint or changing startup.
  const cli = readFileSync(join(PKG_ROOT, 'src/cli/index.ts'), 'utf8');
  const toolEntries = [...entries];
  for (const [, name, primary] of cli.matchAll(/^alias\(['"]([^'"]+)['"],\s*['"](\w+)['"]\);/gm)) {
    const target = entries.find((entry) => entry.exportName === primary);
    if (!target) throw new Error('Unknown root alias target ' + primary);
    toolEntries.push({ ...target, name });
  }
  const inline = /subCommands\[['"]version['"]\]\s*=\s*defineCommand\(\{\s*meta:\s*\{([^}]+)\}/.exec(cli);
  const versionDescription = inline && DESC_RE.exec(inline[1])?.[2];
  if (!versionDescription) throw new Error('Missing inline version command metadata in cli/index.ts');
  const index = [
    TOOL_INDEX_BANNER,
    '',
    'export const COMMAND_TOOL_INDEX: readonly CommandToolIndexEntry[] = [',
  ];
  for (const e of toolEntries) {
    const desc = e.description.replace(/'/g, "\\'");
    index.push(
      '  {',
      "    name: '" + e.name + "',",
      "    description: '" + desc + "',",
      '    dispatches: ' + JSON.stringify(e.dispatches).replace(/"/g, "'") + ',',
      "    load: async () => (await import('" + e.importPath + "'))." + e.exportName + ' as CommandDef,',
      '  },',
    );
  }
  index.push(
    "  { name: 'version', description: " + JSON.stringify(versionDescription) + ', dispatches: [],',
    "    load: async () => ({ meta: { name: 'version' } }) },",
    '] as const;', '',
  );
  writeOrCheck(TOOL_INDEX_FILE, formatSource(index.join('\n')), toolEntries.length + 1);
}

const TOOL_INDEX_BANNER = ['/**',
  ' * AUTO-GENERATED by packages/cleo/scripts/generate-command-manifest.mjs.',
  ' * DO NOT EDIT MANUALLY: regenerate via pnpm --filter @cleocode/cleo run gen:manifest.',
  ' *',
  ' * The CLI-to-operation dispatch table for cleo ops --tree (T14857). Only the tool',
  ' * tree imports it; the startup manifest does not, so no CLI call pays for it.',
  ' */',
  '',
  "import type { CommandDef } from 'citty';",
  '',
  '/** One top-level CLI command and the registry operations it dispatches to. */',
  'export interface CommandToolIndexEntry {',
  '  /** The user-facing CLI name. */',
  '  readonly name: string;',
  '  /** Short description shown in cleo --help. */',
  '  readonly description: string;',
  '  /** domain.operation keys reached from the command and the code it wires in (static, best effort). */',
  '  readonly dispatches: readonly string[];',
  '  /** Dynamic import of the command definition. */',
  '  readonly load: () => Promise<CommandDef>;',
  '}',
].join('\n');

function writeOrCheck(file, formatted, count) {
  const rel = file.replace(PKG_ROOT + '/', '');
  if (CHECK_ONLY) {
    let committed;
    try {
      committed = readFileSync(file, 'utf8');
    } catch {
      console.error(
        'generate-command-manifest: ' + rel + ' is MISSING.\n' +
          '  Create it with: pnpm --filter @cleocode/cleo run gen:manifest',
      );
      process.exit(1);
    }
    if (committed === formatted) {
      console.info('generate-command-manifest: ' + rel + ' is current (' + count + ' entries).');
      return;
    }
    console.error(
      '\ngenerate-command-manifest: ' + rel + ' is STALE.\n\n' +
        '  The committed file does not match what its generator produces.\n' +
        '  This check does NOT rewrite it: a typecheck or build must not mutate\n' +
        '  tracked files (gh#1306).\n\n' +
        '  FIX:  pnpm --filter @cleocode/cleo run gen:manifest\n' +
        '        git add ' + rel + ' && git commit\n',
    );
    process.exit(1);
  }
  mkdirSync(OUTPUT_DIR, { recursive: true });
  writeFileSync(file, formatted, 'utf8');
  console.info('generate-command-manifest: wrote ' + count + ' entries to ' + rel);
}

/**
 * Return `source` as biome would format it.
 *
 * The generator used to emit unformatted output which biome then reformatted on
 * commit, so every regeneration produced ~183 lines of pure formatting diff. That
 * noise is not cosmetic: it CAMOUFLAGES real drift. Two commands
 * (`doctor memory-guard`, `doctor superseded-store`) were missing from the
 * committed manifest for weeks inside that noise. Formatting here means a diff
 * means content, and nothing else.
 *
 * Falls back to the unformatted source if biome is unavailable, so the generator
 * still works in an environment without dev dependencies.
 */
function formatSource(source) {
  // The scratch file MUST live in the output directory, not in os.tmpdir().
  // Biome resolves configuration and per-path overrides BY PATH, so formatting
  // the same bytes at /tmp and at packages/cleo/src/cli/generated/ produces
  // different output — measured: a temp-path format then reformatted at the
  // real path, which would make `--check` flip-flop forever.
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const scratch = join(OUTPUT_DIR, '.command-manifest.fmt.ts');
  try {
    writeFileSync(scratch, source, 'utf8');
    execFileSync(join(REPO_ROOT, 'node_modules/.bin/biome'), ['format', '--write', scratch], {
      cwd: REPO_ROOT,
      stdio: 'ignore',
    });
    return readFileSync(scratch, 'utf8');
  } catch {
    return source;
  } finally {
    rmSync(scratch, { force: true });
  }
}


if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
