#!/usr/bin/env node

/**
 * esbuild configuration for the @cleocode monorepo.
 *
 * Produces three bundles:
 *   1. packages/core/dist/index.js     — core standalone (npm publish)
 *   2. packages/cleo/dist/cli/index.js — CLI entry point (npm publish)
 *   3. packages/adapters/dist/index.js — adapters bundle
 *
 * NOTE: there is no MCP runtime bundle. MCP is not a first-class CleoOS
 * primitive; see ADR-035 §D4 (Option Y addendum) for the rationale.
 *
 * AUTO-SYNC GUARD (T948 / subpath-contract)
 * -----------------------------------------
 * `validateCoreEntryPoints()` is called at the top of `build()`. It reads
 * packages/core/package.json exports and asserts that every non-wildcard
 * subpath whose `import` condition resolves to a concrete `dist/*.js` file
 * has a matching entry in `coreBuildOptions.entryPoints`. The check fails
 * the build with an actionable error message if a gap exists, making the
 * class of bug that caused the CI failure in v2026.4.100 impossible to
 * ship silently.
 */

import * as esbuild from 'esbuild';
import { chmod, cp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve, dirname, join, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { depsFor } from './scripts/build-deps.mjs';
import {
  esbuildModules,
  LICENSES_FILE,
  writeBundledLicenses,
} from './scripts/lib/bundled-licenses.mjs';

// ---------------------------------------------------------------------------
// Auto-scan: build core entry points by scanning the source tree rather than
// maintaining a hand-written list. Add a new .ts file to any of the dirs
// listed in SUBPATH_DIRS and it will be picked up automatically.
//
// Conventions enforced by the scanner:
//   - .d.ts and .test.ts files are always excluded
//   - daemon-entry.ts files ARE included (spawned as standalone processes)
//   - Subdirectories are skipped UNLESS they appear in SUBPATH_SUBDIRS
//   - SUBPATH_SUBDIRS entries like 'nexus/api-extractors' are scanned one
//     level deep and emitted with the subdir path preserved in `out`
// ---------------------------------------------------------------------------

/**
 * Top-level subdirectories of packages/core/src/ that are exposed as subpath
 * exports. Each dir is scanned one level deep (direct .ts files only).
 */
const SUBPATH_DIRS = [
  // T9887 — packages/core/src/config/registry.ts is exposed via the
  // ./config/registry subpath export for `cleo config` (Saga T9855 E4).
  'config',
  // T9886 — packages/core/src/templates/registry.ts is exposed via the
  // ./templates/registry subpath export for `cleo templates` (Saga T9855 E4).
  'templates',
  'sentient',
  'gc',
  'doctor',
  'memory',
  'tasks',
  // T10124 / Saga T10113 — packages/core/src/sagas/ hosts the saga ops
  // (create/add/list/members/rollup) imported by the CLI dispatch handler.
  'sagas',
  'sessions',
  'setup',
  // T15313 (D11298) — CLEO Launchpad onboarding engine exposed via @cleocode/core/onboarding.
  'onboarding',
  'status',
  'nexus',
  'lifecycle',
  'conduit',
  'harness',
  'store',
  'system',
  'agents',
  'docs',
  'orchestration',
  'verification',
  'formatters',
  'events',
  'llm',
  // T9740 Wave C: caamp imports `@cleocode/core/skills/skill-root.js` so the
  // `./skills/*` subpath export must emit physical .js files (not just .d.ts).
  'skills',
  // T10451 (PR #759): packages/cleo/src/cli/commands/hygiene.ts + release.ts
  // import @cleocode/core/hygiene/validate-spawn-readiness.js so the
  // `./hygiene/*` subpath must be scanned for esbuild entry points.
  'hygiene',
  // T10575 — public WorkGraph boundary exposed as @cleocode/core/workgraph.
  'workgraph',
  // T11514 (E4-T3) — @cleocode/core/db subpath for dual-scope DB chokepoint
  // (openDualScopeDb + idempotent helpers, SG-DB-SUBSTRATE-V2 · T11247).
  'db',
  // T11920 (M5/AC2) — @cleocode/core/gateway-client subpath for the single
  // generated SDK client over the /v1 REST gateway (E-API-STANDARD-FOUNDATION
  // T11769). `index.ts` bundles the hand-written `createCleoClient` wrapper plus
  // the transitively-imported generated client under `gateway-client/generated/`.
  'gateway-client',
  // T11993 — packages/core/src/resources/ hosts spawn-wrapper.ts (and future
  // monitor/backend files from T11994). Exposed as @cleocode/core/resources/*.
  'resources',
  // T13420 — the ask-enforce Stop-hook classifier, loaded by `cleo hook
  // ask-enforce` through @cleocode/core/harness/ask-enforce.js.
  'harness',
  // T13793 — goal/v1 protocol ops (`cleo goal draft`/`close`), loaded through
  // @cleocode/core/goal/*.js.
  'goal',
  // T15383 — per-agent signing identities, signing broker, OS keychain store,
  // and key-file permission enforcement (`@cleocode/core/identity`).
  'identity',
];


/**
 * Explicit nested subdirectories that also need their files scanned.
 * Key: relative path from packages/core/src/ (used as the `out` prefix).
 * Value: absolute source directory path.
 */
const SUBPATH_SUBDIRS = {
  'nexus/api-extractors': 'packages/core/src/nexus/api-extractors',
  'llm/provider-registry': 'packages/core/src/llm/provider-registry',
  'llm/provider-registry/builtin': 'packages/core/src/llm/provider-registry/builtin',
  'llm/oauth': 'packages/core/src/llm/oauth',
  'llm/transports': 'packages/core/src/llm/transports',
  'llm/generated': 'packages/core/src/llm/generated',
  'llm/backends': 'packages/core/src/llm/backends',
  'memory/context-engines': 'packages/core/src/memory/context-engines',
  'setup/sections': 'packages/core/src/setup/sections',
};

/**
 * Root-level flat files in packages/core/src/ that need standalone entries
 * (in addition to index.ts which is always included).
 */
const ROOT_FLATS = [
  'cleo.ts',
  'contracts.ts',
  'internal.ts',
  'paths.ts',
  // R10-L2 (T11581) — thin submodule re-exports of internalized workspace
  // packages, exposed as @cleocode/core/<pkg> subpaths (batteries-included
  // prep). Each `export * from '@cleocode/<pkg>'` bundles to a flat dist file;
  // validateCoreEntryPoints() asserts the matching package.json export entry.
  'paths-export.ts',
  'lafs-export.ts',
  'skills-export.ts',
  'caamp-export.ts',
  'worktree-export.ts',
  'git-shim-export.ts',
];

/**
 * Collect all @cleocode/core esbuild entry points by scanning the source
 * tree. Returns an array of `{ in, out }` objects suitable for esbuild's
 * `entryPoints` option.
 *
 * @returns {{ in: string; out: string }[]}
 */
/**
 * T9184: Sanitize .js.map files to strip CI runner absolute paths from sources.
 * @param {string} outDir - Output directory to sanitize.
 */
async function sanitizeSourcemaps(outDir) {
  const absOutDir = resolve(__dirname, outDir);
  const walk = async (dir) => {
    let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { await walk(full); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.js.map')) continue;
      try {
        const raw = await readFile(full, 'utf8'); const map = JSON.parse(raw);
        if (!Array.isArray(map.sources)) continue;
        let changed = false;
        map.sources = map.sources.map((src) => { if (typeof src !== 'string' || !isAbsolute(src)) return src; changed = true; return relative(dir, src); });
        if (changed) await writeFile(full, JSON.stringify(map));
      } catch {}
    }
  };
  await walk(absOutDir);
}

function collectCoreEntryPoints() {
  /** @type {{ in: string; out: string }[]} */
  const entries = [{ in: 'packages/core/src/index.ts', out: 'index' }];

  // Scan each top-level subpath directory (one level deep, no subdirs)
  for (const dir of SUBPATH_DIRS) {
    const srcDir = `packages/core/src/${dir}`;
    if (!existsSync(srcDir)) continue;
    const files = readdirSync(srcDir, { withFileTypes: true });
    for (const f of files) {
      if (f.isDirectory()) continue;
      if (!f.name.endsWith('.ts')) continue;
      if (f.name.endsWith('.d.ts') || f.name.endsWith('.test.ts')) continue;
      const base = f.name.replace(/\.ts$/, '');
      entries.push({ in: `${srcDir}/${f.name}`, out: `${dir}/${base}` });
    }
  }

  // Scan explicit nested subdirectories
  for (const [outPrefix, srcDir] of Object.entries(SUBPATH_SUBDIRS)) {
    if (!existsSync(srcDir)) continue;
    const files = readdirSync(srcDir, { withFileTypes: true });
    for (const f of files) {
      if (f.isDirectory()) continue;
      if (!f.name.endsWith('.ts')) continue;
      if (f.name.endsWith('.d.ts') || f.name.endsWith('.test.ts')) continue;
      const base = f.name.replace(/\.ts$/, '');
      entries.push({ in: `${srcDir}/${f.name}`, out: `${outPrefix}/${base}` });
    }
  }

  // Root-level flat files
  for (const f of ROOT_FLATS) {
    const srcPath = `packages/core/src/${f}`;
    if (existsSync(srcPath)) {
      entries.push({ in: srcPath, out: f.replace(/\.ts$/, '') });
    }
  }

  // T13344: public wildcard leaves used by the project hook hot path and cold delivery.
  // T15187: the merge rules Cleo Nexus runs (./sync/merge).
  for (const leaf of ['tools/fs', 'hooks/project-state', 'hooks/project-runner', 'git/hooks-install', 'git/work-tree', 'store/sync/merge/shared']) {
    entries.push({ in: `packages/core/src/${leaf}.ts`, out: leaf });
  }
  return entries;
}

const __dirname = dirname(fileURLToPath(import.meta.url));

const isWatch = process.argv.includes('--watch');
const pnpmCmd = 'pnpm';
const spawnPnpmOptions = process.platform === 'win32' ? { shell: true } : {};

function spawnPnpm(args, options = {}) {
  return spawn(pnpmCmd, args, {
    ...options,
    ...spawnPnpmOptions,
  });
}

// ---------------------------------------------------------------------------
// Shared externals — these are NOT bundled, consumers install them separately
// ---------------------------------------------------------------------------
// ALL npm dependencies are external — only @cleocode/* workspace packages are bundled inline.
// This matches the old repo pattern: npm deps are imported at runtime from node_modules.
const sharedExternals = [
  // T1178 (W3-2+W3-6): @cleocode/core is now truly external — the cleo CLI
  // imports it at runtime from node_modules (workspace symlink in dev,
  // peer dependency in published installs). Removing it from the inline map
  // below and adding it here makes esbuild emit `import` statements rather
  // than inlining the full 16 MB source tree.
  '@cleocode/core',
  /^@cleocode\/core\//,
  'proper-lockfile',
  'write-file-atomic',
  'pino',
  'pino-pretty',
  'drizzle-orm',
  'ajv',
  'ajv-formats',
  'env-paths',
  'yaml',
  'zod',
  'js-tiktoken',
  // `ai` (Vercel AI SDK) is loaded via dynamic `import('ai')` in nexus CLI to
  // power LoOM providers. Externalize so esbuild doesn't try to inline the
  // large provider matrix — resolved at runtime from node_modules. (T1013)
  'ai',
  '@cleocode/caamp',
  '@cleocode/lafs',
  // @huggingface/transformers (ex-@xenova/transformers) pulls in native
  // onnxruntime-node (.node bindings) and sharp — both must stay external
  // so esbuild doesn't try to inline the native addons.
  '@huggingface/transformers',
  // tree-sitter native Node addon + grammar packages — must stay external
  // because .node binaries cannot be inlined by esbuild. Resolved at runtime
  // from node_modules via createRequire() in packages/nexus/src/code/parser.ts.
  'tree-sitter',
  'tree-sitter-javascript',
  'tree-sitter-typescript',
  'tree-sitter-python',
  'tree-sitter-go',
  'tree-sitter-rust',
  'tree-sitter-java',
  'tree-sitter-c',
  'tree-sitter-cpp',
  'tree-sitter-ruby',
  // node-cron v4 uses CJS-style require('events') internally which esbuild would
  // bundle into the ESM output, causing "Dynamic require of events is not supported"
  // at CLI startup. Keep it external so it loads at runtime from node_modules. (T755)
  'node-cron',
  // llmtxt (≥2026.4.13) is an optional runtime dep used throughout docs-ops
  // (blob, similarity, graph, sdk, cli, identity, etc.). It pulls in
  // onnxruntime-node (.node bindings), mssql, and @opentelemetry/api
  // transitively — all must stay external so esbuild does not try to inline
  // the native addons or tsql drivers.
  //
  // The 'llmtxt' bare specifier alone is NOT enough — esbuild resolves deeper
  // subpath imports (llmtxt/wasm/llmtxt_core.js, llmtxt/blob, llmtxt/similarity,
  // etc.) as separate modules unless the pattern is explicit. Without this,
  // the CJS-flavoured WASM loader (uses __dirname) gets inlined into the ESM
  // bundle and crashes at boot with ERR_AMBIGUOUS_MODULE_SYNTAX.
  'llmtxt',
  /^llmtxt\//,
  'onnxruntime-node',
  'mssql',
  '@opentelemetry/api',
  // openai SDK bundles node-fetch@2 (CJS) via its node-runtime shim, which calls
  // require("stream") and crashes in an ESM context. Keep openai and its subpaths
  // external so node-fetch never gets inlined into the ESM bundle. (T-THIN-WRAPPER)
  'openai',
  /^openai\//,
  // @google/generative-ai is a runtime dep for the Gemini LLM backend. Externalize
  // to avoid bundling any transitive CJS shims it may carry. (T-THIN-WRAPPER)
  '@google/generative-ai',
  /^@google\/generative-ai\//,
  // @anthropic-ai/sdk similarly should stay external — it's a large SDK that
  // the runtime needs to load from node_modules anyway.
  '@anthropic-ai/sdk',
  /^@anthropic-ai\//,
  // AWS SDK v3 modules — pull in @smithy/* runtime, node:buffer dynamic require,
  // and large transitive CJS shims that crash with "Dynamic require of buffer
  // is not supported" if inlined into the ESM bundle. (T9317)
  '@aws-sdk/client-bedrock-runtime',
  /^@aws-sdk\//,
  '@smithy/types',
  /^@smithy\//,
];

// ---------------------------------------------------------------------------
// Helper: create a plugin that bundles workspace packages inline and
// externalizes everything else.
// ---------------------------------------------------------------------------
function workspacePlugin(name, inlineMap) {
  // Split sharedExternals into exact-match (Set lookup) and regex-match
  // (sequential test). Exact matches are preferred for performance; regex
  // patterns handle subpath imports (e.g. /^llmtxt\// catches llmtxt/blob,
  // llmtxt/wasm/llmtxt_core.js, etc.) that the bare specifier misses.
  const externalExactSet = new Set(
    sharedExternals.filter((e) => typeof e === 'string'),
  );
  const externalRegexes = sharedExternals.filter((e) => e instanceof RegExp);
  const isExternalSpec = (specifier) => {
    if (externalExactSet.has(specifier)) return true;
    for (const re of externalRegexes) if (re.test(specifier)) return true;
    return false;
  };
  return {
    name,
    setup(build) {
      // Resolve @cleocode/* workspace packages to source TypeScript
      build.onResolve({ filter: /^@cleocode\// }, (args) => {
        const mapped = inlineMap[args.path];
        if (mapped) return { path: mapped };
        // Unmapped @cleocode/* → external (e.g. @cleocode/caamp, @cleocode/lafs)
        return { path: args.path, external: true };
      });

      // Only externalize packages in the sharedExternals list (exact or regex)
      // Everything else gets bundled (pino, drizzle-orm, citty, etc.)
      build.onResolve({ filter: /^[a-zA-Z@]/ }, (args) => {
        if (args.path.startsWith('@cleocode/')) return undefined;
        if (isExternalSpec(args.path)) return { path: args.path, external: true };
        // Bundle it
        return undefined;
      });
    },
  };
}

// ---------------------------------------------------------------------------
// 1. @cleocode/core — standalone bundle
//    Bundles @cleocode/contracts inline; all other deps are external.
// ---------------------------------------------------------------------------
/** @type {esbuild.BuildOptions} */
const coreBuildOptions = {
  // Entry points are auto-scanned from the source tree by collectCoreEntryPoints().
  // Add a new .ts file to any dir in SUBPATH_DIRS and it is picked up automatically.
  // validateCoreEntryPoints() below asserts every non-wildcard subpath export in
  // packages/core/package.json has a matching entry produced by this scan.
  entryPoints: collectCoreEntryPoints(),
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  outdir: 'packages/core/dist',
  // No `*.js.map` (T15004). The maps pointed at ../src/*.ts, which the
  // published `files` list does not ship, and nothing runs core with
  // `--enable-source-maps`; tests run from source through vitest. They were
  // about 14 MB of the dist tree. packages/core/tsconfig.json sets
  // `sourceMap: false` for the tsc emits (Wave 7 playbooks `tsc -b`) too.
  sourcemap: false,
  plugins: [
    workspacePlugin('bundle-core-deps', {
      '@cleocode/contracts': resolve(__dirname, 'packages/contracts/src/index.ts'),
      // E5/T11392: @cleocode/utils is a pure private leaf (never published). Inline
      // its source into the core bundle so the published @cleocode/core tarball does
      // not emit an external `import '@cleocode/utils'` that npm could not resolve.
      '@cleocode/utils': resolve(__dirname, 'packages/utils/src/index.ts'),
    }),
  ],
};

/**
 * Core entry points bundled per esbuild call (T14348).
 *
 * Every entry is a self-contained bundle of its whole relative import graph
 * (no `splitting`), and one esbuild call holds every output and sourcemap in
 * memory until it writes. With ~900 entries that call peaked at 14.8 GiB RSS
 * on a 16 GiB ubuntu-latest runner (CI run 42688088176: 230 MiB available,
 * 1.9 GiB swapped) and held ~10 GiB through the tsc declaration step after
 * it; as core grew, the runner began killing the job at Wave 5 ("The runner
 * has received a shutdown signal"). Entries are independent, so bundling them
 * in sequential batches writes the same files with a fraction of the peak.
 */
const CORE_ESBUILD_BATCH = 100;

/**
 * Build `options.entryPoints` in sequential batches of `batchSize`, so the
 * outputs one esbuild call holds in memory stay bounded (T14348). Only valid
 * without `splitting`, where each entry's output depends on that entry alone.
 *
 * @param {esbuild.BuildOptions & { entryPoints: { in: string; out: string }[] }} options
 * @param {number} batchSize
 */
async function buildEntriesInBatches(options, batchSize) {
  if (options.splitting) throw new Error('buildEntriesInBatches: batches would split shared chunks');
  const all = options.entryPoints;
  for (let i = 0; i < all.length; i += batchSize) {
    await esbuild.build({ ...options, entryPoints: all.slice(i, i + batchSize) });
  }
}

// ---------------------------------------------------------------------------
// 2. @cleocode/cleo — CLI bundle (MCP removed per MODERN-CLI-STANDARD)
//    Bundles @cleocode/adapters, @cleocode/nexus, @cleocode/playbooks and
//    @cleocode/animations inline.
//    @cleocode/core is EXTERNAL (T1178 W3-2+W3-6) — resolved at runtime
//    from node_modules (workspace symlink dev / peer dep published).
//    @cleocode/contracts is EXTERNAL too (T13126): core loads it from
//    node_modules, so an inlined copy was a second, independent instance of
//    every contracts zod schema in the same process (~40 MB of heap).
//
//    CODE SPLITTING (T13126). Without `splitting`, esbuild inlines every
//    `import()` target into the one output file and hoists each external
//    import it finds there to a top-level static `import` — ESM allows no
//    other kind. The CLI source defers `@cleocode/core` to the command that
//    needs it, but the single-file bundle carried ~500 static imports, the
//    whole core barrel among them, so `cleo --version` evaluated ~3,900
//    modules and peaked at ~440 MB RSS. With splitting, each `import()` stays
//    a real dynamic import of its own chunk and only the static graph of
//    `src/cli/index.ts` loads at startup.
//
//    Chunks are written NEXT TO `cli/index.js`, never in a subdirectory:
//    bundled modules locate package files from `dirname(import.meta.url)`
//    (studio-dist, package.json, scripts/, templates), and every chunk must
//    resolve those paths exactly as the single-file bundle did.
//    `scripts/check-cli-startup-graph.mjs` ratchets the startup graph.
// ---------------------------------------------------------------------------
/**
 * Output pattern for the CLI's shared and dynamic-import chunks (T13126).
 *
 * `cli/` keeps every chunk beside `cli/index.js` (see the header above for why
 * no subdirectory). The `-[hash]` suffix is what
 * `CLEO_CLI_CHUNK_PATTERN` in `packages/caamp/src/core/artifacts/validation.ts`
 * recognises as a shipped chunk; change both together. That pattern accepts
 * `[name]` (the source file's basename) in any case, `[A-Za-z0-9_.-]` (T13159),
 * and esbuild's 8-character uppercase hash.
 */
const CLEO_CHUNK_NAMES = 'cli/[name]-[hash]';

/** @type {esbuild.BuildOptions} */
const cleoBuildOptions = {
  entryPoints: [
    { in: 'packages/cleo/src/cli/index.ts', out: 'cli/index' },
    // T12983: `bin/cleo.js` imports this directly for `cleo hook …` (a hook
    // runs before every agent shell command, so it skips the CLI bootstrap).
    { in: 'packages/cleo/src/cli/hook-entry.ts', out: 'cli/hook-entry' },
    { in: 'packages/cleo/src/cli/project-hook-entry.ts', out: 'cli/project-hook-entry' },
    // T13137: the detached dist-tags check behind the passive update notice,
    // spawned by `lib/update-notice.ts` from the file beside `cli/index.js`.
    { in: 'packages/cleo/src/cli/update-check-entry.ts', out: 'cli/update-check-entry' },
  ],
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  outdir: 'packages/cleo/dist',
  splitting: true,
  chunkNames: CLEO_CHUNK_NAMES,
  sourcemap: 'linked',
  sourcesContent: false,
  sourceRoot: '', // T9184
  // T1138: Keep node:sqlite external (unbundled) so it's always imported
  // dynamically at runtime (after banner code runs). If bundled, esbuild
  // converts all dynamic imports to static imports, which fire their warnings
  // during the ESM loader phase (before any code executes).
  external: ['node:sqlite'],
  // NOTE: src/cli/index.ts already carries `#!/usr/bin/env node` — esbuild
  // preserves it into dist when `preserveShebang` semantics apply. If shebang
  // was missing, assert-shebang postbuild would fail the build (T929).
  // T1138: SQLite ExperimentalWarning suppression via process.emitWarning override.
  // Node emits the warning during the ESM module resolution phase. Override
  // process.emitWarning before node:sqlite is imported (which now happens at
  // runtime, not during bundling, because we marked it external).
  // esbuild writes the banner into EVERY output file, chunks included (T13126),
  // so the override installs once per process: without the guard each loaded
  // chunk would wrap emitWarning again.
  banner: {
    js: `(() => {
  const _installed = Symbol.for('cleocode.cli.sqliteWarningFilter');
  if (globalThis[_installed]) return;
  globalThis[_installed] = true;
  const _origEmitWarning = process.emitWarning;
  process.emitWarning = function(warning, type, code, ctor) {
    if (typeof warning === 'object' && warning.name === 'ExperimentalWarning' && typeof warning.message === 'string' && /SQLite is an experimental feature/i.test(warning.message)) {
      return;
    }
    if (typeof warning === 'string' && /SQLite is an experimental feature/i.test(warning)) {
      return;
    }
    return _origEmitWarning.call(process, warning, type, code, ctor);
  };
})();`,
  },
  plugins: [
    workspacePlugin('bundle-cleo-deps', {
      // @cleocode/contracts is deliberately NOT inlined (T13126) — see the
      // header above. Unmapped @cleocode/* specifiers resolve as external.
      // E5/T11392: inline the pure private @cleocode/utils leaf (never published) so
      // the published CLI bundle carries its source instead of an unresolvable
      // external import. Same rationale as the playbooks/animations inline entries.
      '@cleocode/utils': resolve(__dirname, 'packages/utils/src/index.ts'),
      // @cleocode/core and @cleocode/core/internal are REMOVED from inline map.
      // T1178 (W3-2+W3-6): core is now in sharedExternals — esbuild emits
      // `import` statements and the runtime resolves core from node_modules
      // (workspace symlink in dev, peer dependency in published installs).
      '@cleocode/nexus': resolve(__dirname, 'packages/nexus/src/index.ts'),
      '@cleocode/nexus/internal': resolve(__dirname, 'packages/nexus/src/internal.ts'),
      '@cleocode/adapters': resolve(__dirname, 'packages/adapters/src/index.ts'),
      // T910/T935: playbooks is imported at runtime by
      // packages/cleo/src/dispatch/domains/playbook.ts. Inline its source into
      // the cleo bundle so the published CLI works even if @cleocode/playbooks
      // has not produced a standalone dist/ (v2026.4.94 shipped with no dist,
      // see CHANGELOG v2026.4.95).
      '@cleocode/playbooks': resolve(__dirname, 'packages/playbooks/src/index.ts'),
      // T9011: animations is a workspace-only dep of cleo (animation-bridge.ts).
      // Inline its source so the published CLI works without a separately built
      // animations dist/ — mirrors the same pattern used for @cleocode/playbooks.
      '@cleocode/animations': resolve(__dirname, 'packages/animations/src/index.ts'),
      // T10134: the `./render` subpath ships the static B3 primitives
      // (renderTree, renderTable, renderBadge, etc.) consumed by
      // `cleo tree` and the broader Human Render Contract. Same inline
      // rationale as the bare-package alias above — without this entry,
      // esbuild treats `@cleocode/animations/render` as external and the
      // published CLI breaks at runtime when the animations dist/ is not
      // physically present alongside the cleo bundle.
      '@cleocode/animations/render': resolve(
        __dirname,
        'packages/animations/src/render/index.ts',
      ),
    }),
  ],
};

/**
 * The `cleo goal status` entry `bin/cleo.js` imports (T15623), bundled in its
 * own pass: as an entry of {@link cleoBuildOptions} it would move code it shares
 * with `cli/index.js` into extra chunks that every command loads (gate 39).
 *
 * @type {esbuild.BuildOptions}
 */
const goalStatusBuildOptions = {
  ...cleoBuildOptions,
  entryPoints: [
    { in: 'packages/cleo/src/cli/goal-status-entry.ts', out: 'cli/goal-status-entry' },
  ],
};

// ---------------------------------------------------------------------------
// 3. @cleocode/adapters — standalone adapter bundle
// ---------------------------------------------------------------------------
/** @type {esbuild.BuildOptions} */
const adaptersBuildOptions = {
  // Every public adapters export must have a built runtime entry (T13490).
  entryPoints: [
    'packages/adapters/src/index.ts',
    'packages/adapters/src/manifests.ts',
    'packages/adapters/src/orca-execution.ts',
    'packages/adapters/src/heavy-command-hook.ts',
    'packages/adapters/src/project-hook-delivery.ts',
    'packages/adapters/src/project-hook-native.ts',
    ...readdirSync(resolve(__dirname, 'packages/adapters/src/providers'))
      .map((id) => `packages/adapters/src/providers/${id}/index.ts`)
      .filter((entry) => existsSync(resolve(__dirname, entry))),
  ],
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  outdir: 'packages/adapters/dist',
  sourcemap: 'linked',
  sourcesContent: false,
  sourceRoot: '', // T9184
  plugins: [
    workspacePlugin('bundle-adapters-deps', {
      '@cleocode/contracts': resolve(__dirname, 'packages/contracts/src/index.ts'),
    }),
  ],
};

/**
 * Bundle, and write the licence texts of what went in beside the output (T16790).
 *
 * @param {esbuild.BuildOptions[]} runs - Builds that share one `outdir`.
 */
async function buildWithLicenses(...runs) {
  const modules = [];
  for (const options of runs) {
    const { metafile } = await esbuild.build({ ...options, metafile: true });
    modules.push(...esbuildModules(metafile, process.cwd()));
  }
  const outFile = resolve(__dirname, runs[0].outdir, LICENSES_FILE);
  const packages = writeBundledLicenses(outFile, { 'this folder': modules });
  console.log(`  -> ${runs[0].outdir}/${LICENSES_FILE} (${packages.length} packages)`);
}

/**
 * Fail the build when a package `exports` entry names a file the build did not
 * emit. A subpath with only its .d.ts shipped typechecks everywhere and throws
 * ERR_MODULE_NOT_FOUND at run time: `@cleocode/adapters/heavy-command-hook`
 * shipped that way in 2026.10.4 to 2026.10.6, so no harness got the
 * heavy-command hook (T13490).
 *
 * @param {string} pkgDir - Package directory relative to the repo root.
 */
function assertExportsBuilt(pkgDir) {
  const pkg = JSON.parse(readFileSync(resolve(__dirname, pkgDir, 'package.json'), 'utf8'));
  const missing = [];
  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    const targets = typeof target === 'string' ? [target] : Object.values(target);
    for (const file of targets) {
      if (typeof file === 'string' && !file.includes('*') && !existsSync(resolve(__dirname, pkgDir, file))) {
        missing.push(`${subpath} -> ${file}`);
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(`${pkgDir}: exports name files the build did not emit: ${missing.join(', ')}`);
  }
}

// ---------------------------------------------------------------------------
// Auto-sync guard: assert every concrete non-wildcard subpath export in
// packages/core/package.json has a matching entry in coreBuildOptions.
//
// Entry points are now auto-scanned (see collectCoreEntryPoints() above).
// This validator is the safety net that catches the case where a subpath is
// added to package.json exports but no matching source file exists in one of
// the scanned directories — producing a missing dist/*.js that would only
// surface as ERR_MODULE_NOT_FOUND in CI on a fresh checkout.
//
// Wildcards (e.g. "./store/*") are skipped — they map to whole directories
// and all files within are already emitted by the scanner.
// ---------------------------------------------------------------------------

/**
 * Derive the expected esbuild `out` key from a package.json export `import`
 * path. Input example: `"./dist/cleo.js"` → `"cleo"`.
 * Returns null for wildcard paths or paths that don't map to a concrete file.
 *
 * @param {string} importPath - The `import` condition value from package.json exports.
 * @returns {string | null}
 */
function exportImportToOut(importPath) {
  // Only handle "./dist/<path>.js" — skip wildcards and anything else
  if (!importPath.startsWith('./dist/') || importPath.includes('*')) return null;
  // Strip ./dist/ prefix and .js suffix
  return importPath.slice('./dist/'.length).replace(/\.js$/, '');
}

/**
 * Validate that every non-wildcard subpath export in packages/core/package.json
 * has a corresponding entry in coreBuildOptions.entryPoints (which is now
 * populated by the auto-scanner collectCoreEntryPoints()).
 *
 * Exits the process with a non-zero code and a descriptive error if any gap is
 * found — makes the T948/v2026.4.100 class of CI failure impossible to ship
 * silently.
 */
function validateCoreEntryPoints() {
  const pkgPath = resolve(__dirname, 'packages/core/package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const exports = pkg.exports ?? {};

  // Build the set of `out` keys produced by the auto-scanner
  const declaredOuts = new Set(
    coreBuildOptions.entryPoints.map((ep) => (typeof ep === 'string' ? ep : ep.out)),
  );

  const missing = [];
  for (const [subpath, conditions] of Object.entries(exports)) {
    // Skip wildcard subpaths — these are directory globs, not concrete files
    if (subpath.includes('*')) continue;
    if (typeof conditions !== 'object' || conditions === null) continue;

    const importPath = conditions.import;
    if (!importPath || typeof importPath !== 'string') continue;

    const out = exportImportToOut(importPath);
    if (out === null) continue; // wildcard or non-dist path

    if (!declaredOuts.has(out)) {
      missing.push({ subpath, importPath, expectedOut: out });
    }
  }

  if (missing.length > 0) {
    console.error('\n[build] ERROR: packages/core/package.json exports has subpaths with no');
    console.error('[build] corresponding esbuild entry point from the auto-scanner.');
    console.error('[build] Either add a source file to one of the scanned SUBPATH_DIRS,');
    console.error('[build] add it to SUBPATH_SUBDIRS, or ensure the file exists at the');
    console.error('[build] expected path. This will produce a broken dist/ on a fresh checkout.\n');
    for (const { subpath, importPath, expectedOut } of missing) {
      console.error(`  subpath: ${subpath}`);
      console.error(`    import: ${importPath}`);
      console.error(`    expected source: packages/core/src/${expectedOut}.ts\n`);
    }
    console.error('[build] Fix the gaps above and re-run the build.\n');
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Build execution
// ---------------------------------------------------------------------------

/**
 * Hard-prereq assertion: throw `E_BUILD_DEP_MISSING` if any declared internal
 * dep's `dist/` directory is absent before we start building `<label>`.
 *
 * Replaces the implicit "wave comments declare ordering" pattern with an
 * explicit data-driven check (T9939). The dep declarations live in
 * `scripts/build-deps.mjs`; if a future refactor reorders waves and breaks
 * the topological invariant, this assertion fires at the wave gate with an
 * actionable error instead of letting tsup explode with a confusing
 * `TS2307: Cannot find module '@cleocode/cant'` deep in rollup-plugin-dts.
 *
 * Skips silently when the label is not in `PACKAGE_DEPS` — only declared
 * deps are checked, never invented ones.
 *
 * @param {string} label - The dist label, e.g. `"packages/caamp/dist/"`.
 * @throws Error with code `E_BUILD_DEP_MISSING` when a declared dep is absent.
 */
function assertDepsReady(label) {
  const deps = depsFor(label);
  if (deps.length === 0) return;
  const missing = deps.filter((dep) => !existsSync(resolve(__dirname, dep)));
  if (missing.length > 0) {
    const err = new Error(
      `E_BUILD_DEP_MISSING: ${label} depends on [${missing.join(', ')}] ` +
        `but required build artifacts are absent. ` +
        `This indicates a wave-ordering regression in build.mjs — the wave ` +
        `that builds ${label} must run AFTER every wave that builds its deps. ` +
        `See scripts/build-deps.mjs for the canonical dependency declarations.`,
    );
    /** @type {any} */ (err).code = 'E_BUILD_DEP_MISSING';
    throw err;
  }
}

/**
 * Spawn `pnpm --filter <filter> run build` and return a Promise that resolves
 * when the process exits 0 or rejects with a descriptive error on non-zero exit.
 * Timing is logged on success so waves can be compared against the old
 * sequential baseline.
 *
 * Before spawning the child process, asserts that every internal dep declared
 * in `scripts/build-deps.mjs` for this `label` has produced its `dist/`. This
 * is the regression-locked guard for the cant→caamp dep (T9939) and every
 * other inter-package ordering invariant.
 *
 * @param {string} filter - pnpm filter expression (e.g. "@cleocode/lafs")
 * @param {string} label  - human-readable label for log output
 * @returns {Promise<void>}
 */
function buildPkg(filter, label) {
  assertDepsReady(label);
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const proc = spawnPnpm(['--filter', filter, 'run', 'build'], {
      stdio: 'inherit',
      cwd: __dirname,
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`${label} build failed (exit ${code})`));
      } else {
        console.log(`  -> ${label} (${Date.now() - start}ms)`);
        resolve();
      }
    });
  });
}

/**
 * esbuild plugin for Wave 7.5 (T13129): inline `@cleocode/utils` and nothing
 * else. Every other import of an entry stays external, verbatim, so the
 * re-emitted file imports the same canonical dist modules its tsc twin did.
 *
 * @returns {esbuild.Plugin}
 */
function inlineOnlyUtilsPlugin() {
  const utilsSrc = resolve(__dirname, 'packages/utils/src');
  return {
    name: 'wave75-inline-only-utils',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') return undefined;
        if (args.path === '@cleocode/utils') return { path: join(utilsSrc, 'index.ts') };
        if (args.path.startsWith('@cleocode/utils/')) {
          return { path: join(utilsSrc, `${args.path.slice('@cleocode/utils/'.length)}.ts`) };
        }
        // utils' own relative imports are part of the inlined leaf.
        if (args.importer.startsWith(utilsSrc + sep)) return undefined;
        return { path: args.path, external: true };
      });
    },
  };
}

/**
 * Inputs Wave 7.5 inlined that are neither the output's own entry nor
 * `@cleocode/utils` source (T13129). Empty when every output is per-file.
 *
 * @param {esbuild.Metafile} metafile - The Wave 7.5 build's metafile.
 * @returns {{ output: string, input: string }[]}
 */
function wave75InlinedStrays(metafile) {
  const utilsPrefix = 'packages/utils/src/';
  const strays = [];
  for (const [output, meta] of Object.entries(metafile.outputs)) {
    if (!output.endsWith('.js')) continue;
    for (const input of Object.keys(meta.inputs)) {
      if (input === meta.entryPoint || input.startsWith(utilsPrefix)) continue;
      strays.push({ output, input });
    }
  }
  return strays;
}

async function build() {
  // Assert every non-wildcard subpath export in packages/core/package.json
  // has a matching entry in coreBuildOptions.entryPoints. Exits non-zero if
  // any gap is detected — makes the T948/v2026.4.100 class of bug impossible
  // to ship silently (see validateCoreEntryPoints() above for details).
  validateCoreEntryPoints();

  // Pre-build clean: wipe every packages/*/dist/ directory so files whose
  // source has been deleted cannot survive into the next published tarball.
  // Without this, deleting src/foo.ts leaves dist/foo.js orphaned and npm
  // still ships it (the substrate-removal scenario at T9337 hit exactly
  // this — v2026.5.71's @cleocode/core tarball still contained the stale
  // verifier-runner.js after the source was deleted). The cost is ~1s for
  // a full reinstall of the type-declaration cache on the next build.
  console.log('[build] Pre-clean: wiping packages/*/dist + tsbuildinfo');
  const PRE_CLEAN_PKGS = [
    'adapters',
    'caamp',
    'cant',
    'cleo',
    'cleo-os',
    'contracts',
    'core',
    'git-shim',
    'lafs',
    // 'mcp-adapter' removed (R8 · T11259): package deleted, MCP transport is in @cleocode/runtime.
    'nexus',
    'paths',
    'playbooks',
    'runtime',
    'worktree',
  ];
  const PRE_CLEAN_TARGETS = PRE_CLEAN_PKGS.flatMap((p) => [
    `packages/${p}/dist`,
    `packages/${p}/tsconfig.tsbuildinfo`,
  ]);
  await Promise.all(
    PRE_CLEAN_TARGETS.map((p) =>
      rm(resolve(__dirname, p), { recursive: true, force: true }),
    ),
  );

  // Build order is topological. Independent packages within each wave are
  // launched in parallel via Promise.all() to reduce wall-clock time.
  // Dependency constraints (each package must see its deps' dist/ before it
  // starts) are preserved by awaiting each wave before starting the next.
  //
  //   Wave 1:  lafs + paths   (zero internal deps — true roots)
  //   Wave 2:  contracts     (deps lafs)
  //   Wave 3:  worktree + git-shim + nexus + cant  (dep contracts + paths — both ready)
  //   Wave 4:  caamp         (deps cant — must wait for wave 3)
  //   Wave 5:  core esbuild + tsc declarations  (deps caamp, nexus, worktree, paths)
  //   Wave 6:  runtime + adapters  (both dep core — run in parallel)
  //   Wave 7:  playbooks  (deps core only — mcp-adapter deleted R8 · T11259)
  //   Wave 8:  cleo esbuild  (deps adapters, playbooks, runtime from above)
  //   Wave 9:  cleo-os       (deps cleo)
  //
  // The CI `Build & Verify` job runs `node build.mjs` from a fresh state on
  // every push — any future dep-order regression is caught at PR time.
  const buildStart = Date.now();

  // ---------------------------------------------------------------------------
  // Wave 1: lafs + paths (zero internal deps — true roots of the graph)
  //
  // Both packages have no @cleocode/* dependencies and can build in parallel.
  // paths must complete here so wave-3 packages (worktree, git-shim, caamp,
  // adapters, core) that import @cleocode/paths resolve its .d.ts correctly.
  // ---------------------------------------------------------------------------
  console.log('\n[build] Wave 1: lafs + paths (parallel)');
  await Promise.all([
    buildPkg('@cleocode/lafs', 'packages/lafs/dist/').then(async () => {
      await chmod('packages/lafs/dist/src/cli.js', 0o755).catch(() => {});
    }),
    buildPkg('@cleocode/paths', 'packages/paths/dist/'),
    // E5/T11392: @cleocode/utils is a zero-dep leaf consumed by core+cleo; build
    // its dist/*.d.ts here so core/cleo `tsc --emitDeclarationOnly` resolves it.
    buildPkg('@cleocode/utils', 'packages/utils/dist/'),
  ]);

  // ---------------------------------------------------------------------------
  // Wave 2: contracts (deps lafs — lafs is ready from wave 1)
  // ---------------------------------------------------------------------------
  console.log('\n[build] Wave 2: contracts');
  await buildPkg('@cleocode/contracts', 'packages/contracts/dist/');

  // ---------------------------------------------------------------------------
  // Wave 3: worktree + git-shim + nexus + cant  (dep contracts + paths — both ready)
  //
  // cant must finish in this wave (before caamp in wave 4) because caamp
  // imports validateDocument/parseDocument from @cleocode/cant and its tsup
  // DTS step throws TS2307 if cant's .d.ts are missing.
  // ---------------------------------------------------------------------------
  // `animations` is here because it is a PUBLISHED package whose dist nothing in
  // this orchestrator produced. The CLI bundle does not need it — build.mjs
  // aliases `@cleocode/animations` to its SOURCE — so the gap was invisible from
  // the bundle's point of view, and invisible locally too, because a dist left
  // over from some earlier `tsc -b` satisfied every lookup. On a clean tree the
  // package's own dist existed only as a byproduct of root `tsc -b` or of
  // `prepack` at publish time, so `pnpm run build && pnpm --filter @cleocode/cleo
  // typecheck` failed with three TS2307s for a package the build had just
  // "completed". It depends on contracts alone (wave 2), so it belongs here.
  console.log('\n[build] Wave 3: worktree + git-shim + nexus + cant + animations (parallel)');
  await Promise.all([
    buildPkg('@cleocode/worktree', 'packages/worktree/dist/'),
    buildPkg('@cleocode/git-shim', 'packages/git-shim/dist/'),
    buildPkg('@cleocode/nexus', 'packages/nexus/dist/'),
    buildPkg('@cleocode/cant', 'packages/cant/dist/'),
    buildPkg('@cleocode/animations', 'packages/animations/dist/'),
  ]);

  // ---------------------------------------------------------------------------
  // Wave 4: caamp (deps cant from wave 3 + source-emitted core leaf declarations)
  //
  // T9740 Wave C flipped the dep direction so caamp now depends on
  // `@cleocode/core/skills/skill-root.js` (Node builtins + the earlier paths wave).
  // To break the build cycle without re-shuffling waves,
  // we emit that file and the contracts-only tools/fs leaf declarations before
  // caamp's tsup DTS step runs — full core/dist still emits in wave 5.
  // ---------------------------------------------------------------------------
  console.log('\n[build] Wave 4: caamp');
  console.log('  Emitting source declarations for core leaf dependencies before CAAMP...');
  // These leaves import Node builtins and already-built paths/contracts only. Actual declaration
  // emission breaks the build-order cycle without copying signatures or loading core's SDK.
  await new Promise((res, rej) => {
    const proc = spawnPnpm([
      'exec', 'tsc', '--ignoreConfig', '--declaration', '--emitDeclarationOnly',
      '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022',
      '--strict', '--skipLibCheck', '--types', 'node',
      '--rootDir', 'packages/core/src', '--outDir', 'packages/core/dist',
      'packages/core/src/skills/skill-root.ts', 'packages/core/src/tools/fs.ts',
    ], { stdio: 'inherit' });
    proc.on('error', rej);
    proc.on('close', (code) => code === 0 ? res() : rej(new Error(`Core leaf declaration emit failed (exit ${code})`)));
  });
  await buildPkg('@cleocode/caamp', 'packages/caamp/dist/');
  await chmod('packages/caamp/dist/cli.js', 0o755).catch(() => {});

  // ---------------------------------------------------------------------------
  // Wave 5: core esbuild bundle + tsc declaration emit
  //   (deps caamp, nexus, worktree — all ready after waves 3–4)
  // ---------------------------------------------------------------------------
  console.log('\n[build] Wave 5: core (esbuild + tsc declarations)');
  assertDepsReady('packages/core/dist/');
  await buildEntriesInBatches(coreBuildOptions, CORE_ESBUILD_BATCH);
  console.log('  -> packages/core/dist/index.js');
  // esbuild doesn't emit .d.ts — run tsc for declarations only.
  // Remove stale tsBuildInfo to force fresh declaration emit (composite: true).
  await rm(resolve(__dirname, 'packages/core/tsconfig.tsbuildinfo'), { force: true });
  console.log('  Generating type declarations...');
  // Use spawn directly — `exec tsc --emitDeclarationOnly` is not a `run build`
  // invocation, so buildPkg() cannot be used here.
  await new Promise((res, rej) => {
    const proc = spawnPnpm(
      ['--filter', '@cleocode/core', 'exec', 'tsc', '--emitDeclarationOnly'],
      { stdio: 'inherit', cwd: __dirname },
    );
    proc.on('error', rej);
    proc.on('close', (code) =>
      code !== 0 ? rej(new Error(`core tsc --emitDeclarationOnly failed (exit ${code})`)) : res(),
    );
  });
  console.log('  -> packages/core/dist/*.d.ts');

  // Copy the self-improvement scenario fixtures into dist (T11974). These are
  // non-TS assets the `cleo selfimprove run` loop reads at runtime from
  // `dist/selfimprove/scenarios/<name>/{scenario,golden}.json`; neither the
  // esbuild entry-point scan nor `tsc` emits them, so without this copy a
  // published install trips the loop's circuit-breaker (DHQ-078).
  await cp(
    resolve(__dirname, 'packages/core/src/selfimprove/scenarios'),
    resolve(__dirname, 'packages/core/dist/selfimprove/scenarios'),
    { recursive: true },
  );
  console.log('  -> packages/core/dist/selfimprove/scenarios/** (fixtures)');

  // The model tables core reads beside its own module (T16481): `cleo init`
  // seeds models_catalog from the first. Not emitted by esbuild or tsc either.
  for (const name of ['curated-catalog.json', 'curated-models.json']) {
    await cp(
      resolve(__dirname, 'packages/core/src/llm', name),
      resolve(__dirname, 'packages/core/dist/llm', name),
    );
    console.log(`  -> packages/core/dist/llm/${name}`);
  }

  // Stamp where this build came from (T12687). A build made in a linked git
  // worktree is refused schema writes on stores outside that worktree; the
  // stamp travels with the dist (npm pack, copies), unlike the build's path.
  await new Promise((res, rej) => {
    const proc = spawn(process.execPath, ['packages/core/scripts/write-build-provenance.mjs'], {
      stdio: 'inherit',
      cwd: __dirname,
    });
    proc.on('error', rej);
    proc.on('close', (code) =>
      code !== 0 ? rej(new Error(`write-build-provenance failed (exit ${code})`)) : res(),
    );
  });
  console.log('  -> packages/core/dist/build-provenance.json');

  // ---------------------------------------------------------------------------
  // Wave 6: runtime (dep core) + adapters (SDK utilities arrive through a contracts port)
  // ---------------------------------------------------------------------------
  console.log('\n[build] Wave 6: runtime + adapters (parallel)');
  await Promise.all([
    buildPkg('@cleocode/runtime', 'packages/runtime/dist/'),
    // adapters uses esbuild inline + tsc for .d.ts — wrap inline to keep
    // it in the same wave without a separate buildPkg invocation.
    (async () => {
      assertDepsReady('packages/adapters/dist/');
      await buildWithLicenses(adaptersBuildOptions);
      await sanitizeSourcemaps('packages/adapters/dist'); // T9184
      console.log('  -> packages/adapters/dist/{index,heavy-command-hook}.js (esbuild)');
      await rm(resolve(__dirname, 'packages/adapters/tsconfig.tsbuildinfo'), { force: true });
      await new Promise((res, rej) => {
        const proc = spawnPnpm(
          ['--filter', '@cleocode/adapters', 'exec', 'tsc', '--emitDeclarationOnly'],
          { stdio: 'inherit', cwd: __dirname },
        );
        proc.on('error', rej);
        proc.on('close', (code) =>
          code !== 0 ? rej(new Error(`adapters tsc --emitDeclarationOnly failed (exit ${code})`)) : res(),
        );
      });
      console.log('  -> packages/adapters/dist/*.d.ts');
      assertExportsBuilt('packages/adapters');
    })(),
  ]);

  // ---------------------------------------------------------------------------
  // Wave 7: playbooks (dep core only — previously also built mcp-adapter here)
  //
  // packages/mcp-adapter removed (R8 · T11259): source deleted, MCP transport
  // consolidated into @cleocode/runtime/gateway/mcp which is already built in
  // Wave 6. No separate mcp-adapter build step needed.
  //
  // playbooks: tsconfig.tsbuildinfo must be removed first — composite: true
  // causes tsc -b to short-circuit when the cache thinks nothing changed, even
  // if dist/ was wiped. Root cause of the v2026.4.94 empty-tarball regression.
  // ---------------------------------------------------------------------------
  console.log('\n[build] Wave 7: playbooks');
  await rm(resolve(__dirname, 'packages/playbooks/tsconfig.tsbuildinfo'), { force: true });
  await buildPkg('@cleocode/playbooks', 'packages/playbooks/dist/');

  // ---------------------------------------------------------------------------
  // Wave 7.5: re-inline @cleocode/utils into core's tsc-emitted leaf files (T11654)
  //
  // core's published dist is tsc-transpiled (small per-file output where every
  // workspace dep survives as a bare `@cleocode/*` import — each of which is a
  // DECLARED runtime dependency of @cleocode/core, so the bundle-budget gate's
  // AC1 inlining check passes). @cleocode/utils is the one exception: it is
  // private (never published) and esbuild-inlined into the Wave-5 bundle — but
  // the playbooks `tsc -b` reference build (Wave 7) re-emits core's composite
  // project via plain tsc for ALL files under packages/core/src/, which does NOT
  // apply the esbuild utils alias and leaves bare `import '@cleocode/utils'`
  // specifiers in every source file that consumes it.
  // With utils moved to devDependencies (T11654) that surviving import is
  // unresolvable on npm (install 404 / runtime ERR_MODULE_NOT_FOUND).
  //
  // Re-running the FULL core esbuild here would self-contain all ~625 entry
  // points and blow the dist size budget (T11582 — observed 1 GB). Instead,
  // surgically re-emit ONLY the utils-consuming source files with esbuild,
  // overwriting the tsc output for just those files.
  //
  // PER-FILE, NOT SELF-CONTAINED (T13129). This pass used to reuse
  // coreBuildOptions, whose `bundle: true` inlined every relative import and
  // @cleocode/contracts too: docs/export-document.js (2.3 MB),
  // llm/plugin-facade.js (3.6 MB) and selfimprove/fix-gen.js (3.6 MB) each
  // carried a private copy of part of core. A process that loaded one held two
  // instances of that core module state — export-document's own copy of the
  // store/data-accessor registry, say — plus duplicate zod schemas. Now only
  // @cleocode/utils is inlined; every other import stays a real import of the
  // canonical dist file, exactly as tsc emitted it. The metafile check below
  // fails the build if any other module is ever inlined again.
  //
  // DERIVED LIST (T12012): the set of files is scanned from source at build
  // time rather than maintained as a hardcoded list. This prevents the class of
  // rot that caused the v2026.6.17 dead-on-import regression (T11989 added a
  // fourth consumer — selfimprove/fix-gen.ts — and the list was not updated).
  // Exclusions: __tests__/ directories and *.test.ts files.
  // ---------------------------------------------------------------------------

  /**
   * Scan packages/core/src for all TypeScript source files (excluding tests)
   * that contain an import specifier for @cleocode/utils, and return them as
   * esbuild { in, out } entry point objects suitable for Wave 7.5.
   *
   * @returns {{ in: string; out: string }[]}
   */
  function deriveUtilsConsumers() {
    const coreSourceRoot = resolve(__dirname, 'packages/core/src');
    /** @type {{ in: string; out: string }[]} */
    const consumers = [];
    // Regex matches any import/export from specifier containing @cleocode/utils.
    // Anchored to actual import syntax to avoid matching comments or strings.
    const utilsImportRe = /(?:\bfrom\s*|(?:^|\s)import\s*)\s*['"]@cleocode\/utils(?:\/[^'"]*)?['"]/;

    /** @param {string} dir */
    function walk(dir) {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === '__tests__') continue; // skip test dirs
          walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        if (!entry.name.endsWith('.ts')) continue;
        if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.test.ts')) continue;
        let src;
        try {
          src = readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        if (!utilsImportRe.test(src)) continue;
        // Compute the out path: relative to coreSourceRoot, drop .ts extension.
        const rel = full.slice(coreSourceRoot.length + 1).replace(/\.ts$/, '');
        consumers.push({ in: full, out: rel });
      }
    }
    walk(coreSourceRoot);
    return consumers;
  }

  const wave75Entries = deriveUtilsConsumers();
  console.log('\n[build] Wave 7.5: re-inline @cleocode/utils into core leaf files (T11654, T12012)');
  console.log(`  Derived ${wave75Entries.length} utils-consuming source file(s):`);
  for (const ep of wave75Entries) {
    console.log(`    ${ep.in.slice(__dirname.length + 1)} -> packages/core/dist/${ep.out}.js`);
  }
  if (wave75Entries.length === 0) {
    console.log('  (no utils consumers found — Wave 7.5 is a no-op)');
  } else {
    const wave75 = await esbuild.build({
      ...coreBuildOptions,
      entryPoints: wave75Entries,
      metafile: true,
      plugins: [inlineOnlyUtilsPlugin()],
    });
    const strays = wave75InlinedStrays(wave75.metafile);
    if (strays.length > 0) {
      console.error(
        '\n[build] FATAL: Wave 7.5 inlined modules other than @cleocode/utils (T13129). ' +
          'Each inlined core module is a second instance of its module state:',
      );
      for (const { output, input } of strays) console.error(`  ${output} <- ${input}`);
      process.exit(1);
    }
    console.log('  Wave 7.5 complete — @cleocode/utils inlined into all consumers above.');
  }

  // ---------------------------------------------------------------------------
  // Wave 7.5 post-assertion: verify NO dist file under packages/core/dist/
  // retains a bare @cleocode/utils import specifier (T12012).
  //
  // This is the canonical build-time guard for the class of bug where a new
  // utils-consuming source file is added but the Wave 7.5 esbuild re-emit does
  // not cover it (either because the scan missed it or because esbuild could not
  // inline it). Hard-fails the build rather than shipping a broken tarball.
  //
  // Note: the bundle-budget gate's AC1 check only probes EXPORTED submodule
  // entry points (the declared package.json exports map). Files emitted by the
  // playbooks tsc -b reference build that are NOT in the exports map (e.g.
  // deep-linked selfimprove/fix-gen.js) are invisible to AC1 — this assertion
  // is the canonical fallback guard for those paths.
  // ---------------------------------------------------------------------------
  {
    const coreDistRoot = resolve(__dirname, 'packages/core/dist');
    /** @type {string[]} */
    const offenders = [];
    const bareUtilsRe =
      /(?:\bfrom\s*|\bimport\s*|\brequire\s*\(\s*)['"](@cleocode\/utils(?:\/[^'"]*)?)['"]/g;

    /** @param {string} dir */
    function assertNoUtils(dir) {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          assertNoUtils(full);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
        let src;
        try {
          src = readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        // Check line-by-line so we skip JSDoc/block-comment lines (starting with
        // * or //) that may mention @cleocode/utils as a doc example.
        const srcLines = src.split('\n');
        let foundUtils = false;
        for (const ln of srcLines) {
          const trimmed = ln.trimStart();
          if (trimmed.startsWith('*') || trimmed.startsWith('//')) continue;
          if (bareUtilsRe.test(ln)) {
            foundUtils = true;
            break;
          }
          bareUtilsRe.lastIndex = 0;
        }
        bareUtilsRe.lastIndex = 0; // reset stateful regex
        if (foundUtils) {
          offenders.push(full.slice(coreDistRoot.length + 1));
        }
      }
    }
    assertNoUtils(coreDistRoot);

    if (offenders.length > 0) {
      console.error(
        '\n[build] FATAL: Wave 7.5 post-assertion FAILED — the following dist files still ' +
          'contain a bare @cleocode/utils import that will break on npm install (T12012):',
      );
      for (const f of offenders) {
        console.error(`  packages/core/dist/${f}`);
      }
      console.error(
        '\nFix: add the corresponding packages/core/src/**/*.ts source file to the scan ' +
          'scope (ensure it is not accidentally excluded) so Wave 7.5 esbuild-inlines it.',
      );
      process.exit(1);
    }
    console.log(
      '[build] Wave 7.5 assertion passed — no bare @cleocode/utils import survives in packages/core/dist/',
    );
  }

  // ---------------------------------------------------------------------------
  // Wave 8: cleo esbuild bundle (deps adapters, playbooks, runtime — all ready)
  // ---------------------------------------------------------------------------
  console.log('\n[build] Wave 8: cleo (esbuild)');
  assertDepsReady('packages/cleo/dist/');
  await buildWithLicenses(cleoBuildOptions, goalStatusBuildOptions);
  await sanitizeSourcemaps('packages/cleo/dist'); // T9184
  // Make CLI entry executable (shebang only works with +x)
  await chmod('packages/cleo/dist/cli/index.js', 0o755);
  console.log('  -> packages/cleo/dist/cli/index.js');

  // ---------------------------------------------------------------------------
  // Wave 9: cleo-os (deps cleo + cant — both ready)
  //
  // Uses full `build` (src + extensions + postinstall) — no `build:src`-only
  // shortcut that hid extension type errors in v2026.4.66-73.
  // ---------------------------------------------------------------------------
  console.log('\n[build] Wave 9: cleo-os');
  await buildPkg('@cleocode/cleo-os', 'packages/cleo-os/dist/');
  await chmod('packages/cleo-os/dist/cli.js', 0o755).catch(() => {});

  // Stamp each package's dist with the hash of the source it was built from
  // (T14097), so a test run can tell a stale build from a fresh checkout.
  const { writeSourceStamps } = await import(
    pathToFileURL(resolve(__dirname, 'packages/core/dist/tasks/workspace-resolution.js')).href
  );
  console.log(`  -> dist/.source-stamp.json in ${writeSourceStamps(__dirname).length} packages`);

  console.log(`\nBuild complete. (${Date.now() - buildStart}ms total)`);
}

if (isWatch) {
  for (const options of [cleoBuildOptions, goalStatusBuildOptions]) {
    const ctx = await esbuild.context(options);
    await ctx.watch();
  }
  console.log('Watching for changes...');
} else {
  await build();
}
