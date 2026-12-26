#!/usr/bin/env node
/**
 * CI gate: assert the built `@cleocode/core` dist stays within budget AND that
 * importing a single `@cleocode/core/<submodule>` subpath tree-shakes — i.e. it
 * does NOT drag the entire core bundle into a downstream consumer's build
 * (T11582 — SG-DB-SUBSTRATE-V2 R10-L3, follows the R10-L2 submodule re-exports
 * shipped in #924 / T11581).
 *
 * This is the build-time / PR-time companion to
 * {@link ./check-core-tarball-size.mjs}, which measures the *packed* tarball at
 * release-tag time (and needs the cross-compiled supervisor fallback binary).
 * This gate runs on every PR/build off the plain `dist/` tree — no Rust artifact
 * required — and therefore catches bundle-size and tree-shape regressions early.
 *
 * It fails the build (non-zero exit) when ANY of the following regress:
 *
 *   1. AC2 — the built `dist/` tree exceeds {@link MAX_CORE_DIST_BYTES}.
 *   2. AC1 — a published submodule's emitted file imports a bare `@cleocode/*`
 *      specifier that is NOT a declared runtime dependency of `@cleocode/core`
 *      (an unresolvable bare import would break `npm install` for consumers).
 *   3. AC3 — esbuild-bundling a throwaway consumer that imports ONE
 *      `@cleocode/core/<submodule>` produces a bundle larger than its
 *      per-submodule budget, OR not dramatically smaller than the full-core
 *      bundle (proving the submodule does not pull in all of core).
 *
 * On failure it prints the largest contributors / offending specifiers so the
 * regression is obvious (AC4).
 *
 * Usage:
 *   node packages/core/scripts/check-core-bundle-budget.mjs
 *
 * @task T11582
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Package root: packages/core (scripts/ is a direct child). */
const PKG_ROOT = join(__dirname, '..');

/** The built dist tree whose size + subpaths this gate measures. */
const DIST_DIR = join(PKG_ROOT, 'dist');

// ---------------------------------------------------------------------------
// Budgets (named — no magic numbers scattered through the assertions).
// ---------------------------------------------------------------------------

/**
 * Uncompressed `dist/` tree budget, in MB. The published tarball is gzipped, so
 * the packed size is far below this; this
 * generous ceiling catches a runaway-bundle regression (e.g. a heavy npm dep
 * accidentally inlined) without false-failing on normal growth.
 *
 * Raised from 40 MB -> 48 MB (T12256), and the stale "~24 MB" note below it
 * corrected. That number described the tree years of growth ago and was the
 * only stated basis for the ceiling, so it was actively misleading: the tree
 * measured 40.54 MB when this gate first ran against the T12256 program.
 *
 * The raise was checked against this gate's OWN stated purpose before being
 * made, not assumed:
 *   - No runaway dep. The largest single emitted file is 2.5 MB and the growth
 *     is diffuse across ~1290 modules (2580 of the entries are `.map` files).
 *   - AC1 Pass B found no undeclared `@cleocode/*` bare imports in any of the
 *     259 top-level dist entries, and every submodule tree-shake probe is far
 *     inside its own budget (largest: ./caamp at 7.1% of full).
 *   - Shipped size, which is what actually matters, is nowhere near a limit:
 *     the packed tarball measures 8.89 MB against the 30 MB budget enforced
 *     separately at tag time by check-core-tarball-size.mjs.
 *
 * So this ceiling was false-failing on exactly the "normal growth" it says it
 * must not fail on. If it ever trips again, re-run those three checks before
 * raising it — a raise is only correct while the bundle composition is diffuse.
 *
 * Raised again from 48 MB -> 56 MB (2026-09-30). main measured 47.99 MB, 11 KB
 * under the cap, and feature PRs #1725 (sync S0/S1) and #1731 (T12341) tripped
 * it by ~20 KB each. The three checks above were re-run on a clean main build
 * (948e5dc73) before raising:
 *   - No runaway dep. 5669 files: 1416 `.js` (23.46 MB), 2832 `.map`
 *     (15.59 MB), 1416 `.d.ts` (8.93 MB). The largest emitted file is
 *     llm/plugin-facade.js at 3.18 MB, with selfimprove/fix-gen.js (3.16 MB)
 *     and docs/export-document.js (1.92 MB) next. All three are esbuild
 *     side-bundles whose weight is in-repo code, not an npm dep: core/store
 *     ~850-930 KB each, contracts/dispatch 335 KB, core/llm ~300 KB, plus zod
 *     688 KB, drizzle-orm 226 KB and @ai-sdk/anthropic 215 KB. Growth since
 *     T12256 (40.54 MB, ~1290 modules) is spread over ~126 new modules.
 *   - AC1 Pass B found no undeclared `@cleocode/*` bare imports in any of the
 *     266 top-level dist entries. Every tree-shake probe is inside its budget:
 *     full core bundles to 26.62 MB; largest submodule ./caamp 2.05 MB (7.7%
 *     of full), ./worktree 1.10 MB, ./git-shim 1.04 MB, ./lafs 90 KB,
 *     ./paths 30 KB, ./skills-lib 11 KB.
 *   - The packed tarball measures 10.69 MB (unpacked 49.96 MB, without the
 *     staged Rust fallbacks) against the 30 MB budget of
 *     check-core-tarball-size.mjs.
 * The 8 MB headroom covers the in-flight sync work (~0.5 MB) and normal growth.
 * One thing worth fixing instead of raising next time: the three side-bundles
 * each inline their own copy of core/store, zod and drizzle (~12.6 MB of dist
 * with their maps). Sharing those would buy back more than this raise.
 *
 * Lowered 56 MB -> 46 MB (T13129, 2026-10-03). That fix landed: build Wave 7.5
 * re-emits the `@cleocode/utils` consumers per file instead of as
 * self-contained side-bundles, so llm/plugin-facade.js, selfimprove/fix-gen.js
 * and docs/export-document.js are 8-11 KB each and import the canonical core
 * modules. The tree measured 38.20 MB (5917 files) with that change; the
 * largest emitted file is now gateway-client/generated/types.gen.d.ts at
 * 0.40 MB. The same 8 MB of headroom is kept.
 *
 * Raised 46 MB -> 47 MB (T14340, 2026-11-06), a stopgap the owner approved
 * through the ask tool: main's Build & Verify measured the tree at 46.02 MB,
 * 19.9 KB over the cap, and every PR went red. Shrink task T14339 brings the
 * tree back under 46 MB and lowers this budget to 46 MB in the same PR.
 *
 * Lowered 47 MB -> 46 MB (T14339, 2026-11-06). Core no longer emits
 * declaration maps (`declarationMap: false` in packages/core/tsconfig.json):
 * every dist/*.d.ts.map pointed at ../src/*.ts, which the published `files`
 * list does not ship, so the maps resolved nothing for an npm consumer, while
 * in the monorepo tsserver follows the project references to the sources.
 * They were about 2.8 MB of the tree (2.80 MB of a 45.87 MB local dist), so
 * the tree should measure about 43.3 MB, under this restored 46 MB cap.
 *
 * Raised 46 MB -> 47 MB (T14910, 2026-12-14). Main went red at 82413f270: 46.02 MB
 * against the cap (45.97 MB, 5136 files at the last green main, 5141a67dc). The three
 * checks above were re-run before raising:
 *   - No runaway dep and no dev-only asset: the growth is #3140 (T14885), which adds
 *     the generated UTS #39 confusables table (tasks/confusables.generated.js, 55 KB,
 *     one data string; its map is 345 bytes) and the review-verdict.js logic that reads
 *     it: 3 new files, about 50 KB. The test fixture is not emitted (0 test files in dist).
 *   - No undeclared bare @cleocode/* import (the gate's Pass B still reports none).
 *   - Packed size is enforced separately at tag time by check-core-tarball-size.mjs (not re-measured here).
 * The tree is 22.5 MB .js, 13.8 MB .js.map and 11.9 MB .d.ts. The next real shrink is
 * the .js.map files: they point at ../src/*.ts, which the package files list does not
 * ship, so they resolve nothing for an npm consumer (the same reason T14339 dropped the
 * declaration maps). That changes stack traces in the monorepo, so it is a separate task.
 *
 * Lowered 47 MB -> 41 MB (T15004, owner decision D11269: shrink, never raise). Core no
 * longer emits .js.map files: esbuild `sourcemap: false` in build.mjs (Waves 5 and 7.5)
 * and `sourceMap: false` in packages/core/tsconfig.json (the Wave 7 `tsc -b` re-emit).
 * They pointed at ../src/*.ts, which the published `files` list does not ship, and no
 * consumer read them: nothing runs core with `--enable-source-maps`, vitest runs the
 * sources, and no script or test opens a core .js.map. Main measured 46.90 MB (5211
 * files) at df36ca4a3 before the change, about 14 MB of it .js.map, so the tree
 * should measure about 33 MB; the usual 8 MB of headroom is kept.
 */
export const MAX_CORE_DIST_MB = 41;

/** The uncompressed dist budget expressed in bytes. */
export const MAX_CORE_DIST_BYTES = MAX_CORE_DIST_MB * 1024 * 1024;

/**
 * Per-submodule tree-shake bundle budgets, in KB. Bundling a throwaway consumer
 * that imports ONE `@cleocode/core/<subpath>` MUST stay under its budget. These
 * are calibrated ~2x over the measured size so normal growth does not false-fail
 * but a regression that drags the full core in (≈15 MB bundle) trips the gate.
 *
 * Measured at calibration (R10-L2 submodules, #924):
 *   ./paths ~16KB · ./skills-lib ~11KB · ./lafs ~88KB ·
 *   ./git-shim ~894KB · ./worktree ~927KB · ./caamp ~1600KB
 */
export const SUBMODULE_BUNDLE_BUDGET_KB = {
  './paths': 256,
  './lafs': 256,
  './skills-lib': 128,
  './caamp': 3072,
  './worktree': 2048,
  './git-shim': 2048,
};

/**
 * A single submodule bundle must be at most this fraction of the full-core
 * bundle — the structural tree-shake invariant. The largest submodule today
 * (./caamp ~1.6 MB) is ~10% of the full ~15 MB bundle; 0.5 leaves wide margin
 * while still catching "importing one submodule pulled in all of core".
 */
export const MAX_SUBMODULE_FRACTION_OF_FULL = 0.5;

/**
 * The R10-L2 submodule re-exports (#924 / T11581) this gate tree-shake-probes.
 * Each maps `@cleocode/core/<subpath>` -> an internalized workspace package via
 * a thin `export * from '@cleocode/<pkg>'` stub.
 */
export const PROBED_SUBMODULES = Object.keys(SUBMODULE_BUNDLE_BUDGET_KB);

/**
 * npm specifiers esbuild must NOT try to inline when probing (native addons,
 * heavy SDKs, CJS-shim packages). Mirrors the externals in build.mjs so the
 * probe resolves the same graph a real consumer's bundler would, without
 * crashing on un-bundleable modules. Workspace `@cleocode/*` packages stay
 * bundled so the probe measures the true cross-package pull-in.
 */
const PROBE_EXTERNALS = [
  'onnxruntime-node',
  'mssql',
  '@huggingface/transformers',
  'llmtxt',
  'llmtxt/*',
  'tree-sitter',
  'tree-sitter-*',
  'node-cron',
  'ai',
  'openai',
  'openai/*',
  '@anthropic-ai/sdk',
  '@anthropic-ai/*',
  '@google/generative-ai',
  '@google/generative-ai/*',
  '@aws-sdk/*',
  '@smithy/*',
  '@opentelemetry/api',
];

/** Human-readable byte size. */
function fmtBytes(n) {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

/**
 * Load `@cleocode/core`'s package.json (exports map + declared deps).
 *
 * @returns {{ exports: Record<string, unknown>; deps: Set<string> }}
 */
function loadCorePackage() {
  const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));
  const deps = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);
  return { exports: pkg.exports ?? {}, deps };
}

/**
 * Resolve a subpath export (`'.'`, `'./paths'`, …) to its emitted `import`
 * file inside `dist/`.
 *
 * @param {Record<string, unknown>} exportsMap
 * @param {string} subpath
 * @returns {string} absolute path to the emitted entry file
 */
function distEntryFor(exportsMap, subpath) {
  const entry = exportsMap[subpath];
  if (!entry) throw new Error(`@cleocode/core package.json has no '${subpath}' export`);
  const rel = typeof entry === 'string' ? entry : (entry.import ?? entry.default ?? entry.require);
  if (typeof rel !== 'string') {
    throw new Error(`'${subpath}' export has no resolvable import target`);
  }
  return resolve(PKG_ROOT, rel);
}

/** Recursively sum file sizes under a directory. */
function dirSizeBytes(dir) {
  let total = 0;
  /** @type {Array<{ path: string; size: number }>} */
  const files = [];
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    const st = statSync(cur);
    if (st.isDirectory()) {
      for (const name of readdirSyncSafe(cur)) stack.push(join(cur, name));
    } else if (st.isFile()) {
      total += st.size;
      files.push({ path: cur, size: st.size });
    }
  }
  return { total, files };
}

/** readdirSync that returns [] on error (defensive against transient FS races). */
function readdirSyncSafe(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Bundle a throwaway consumer that imports `entryFile` and return the total
 * output byte size. The consumer is synthesised in-memory via a stdin entry so
 * nothing is written to the worktree.
 *
 * @param {string} entryFile absolute path to the emitted submodule file
 * @returns {Promise<number>} total bundled output bytes
 */
async function bundleConsumerBytes(entryFile) {
  const result = await esbuild.build({
    stdin: {
      contents: `import * as m from ${JSON.stringify(entryFile)};\nif (Object.keys(m).length < 0) process.exit(1);\n`,
      resolveDir: PKG_ROOT,
      sourcefile: 'treeshake-probe.mjs',
      loader: 'js',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    logLevel: 'silent',
    treeShaking: true,
    external: PROBE_EXTERNALS,
  });
  return result.outputFiles.reduce((sum, f) => sum + f.contents.length, 0);
}

/**
 * Scan an emitted dist file for surviving bare `@cleocode/*` module specifiers
 * (AC1) — i.e. ones inside an actual `import … from '…'`, `export … from '…'`,
 * or `require('…')`, NOT inside path/sourcemap comments. Returns the set of
 * distinct `@cleocode/<pkg>` package roots, excluding a self-reference to
 * `@cleocode/core` (a package never lists itself as a dependency).
 *
 * @param {string} file absolute path to the emitted submodule file
 * @returns {Set<string>}
 */
function bareCleocodeImports(file) {
  const src = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const found = new Set();
  // Match the module specifier of import/export-from and require() forms only,
  // capturing the bare `@cleocode/<pkg>` package root (drops any /subpath).
  //
  // The `\b(from|import)\b` pattern must NOT match inside JSDoc comments where
  // the commenter writes `* import { Foo } from '@cleocode/runtime'` as an
  // example of what NOT to do. tsc-emitted dist retains JSDoc block comments,
  // so we skip matches where the match begins on a line that starts with
  // optional whitespace + `*` (i.e. is a JSDoc/block-comment line) or follows
  // `//` (single-line comment).
  const specRe =
    /(?:\bfrom\s*|\bimport\s*|\brequire\s*\(\s*)['"](@cleocode\/[a-z0-9-]+)(?:\/[^'"]*)?['"]/g;
  // Split into lines once for comment-line detection.
  const lines = src.split('\n');
  // Build a cumulative offset map: lineStart[i] = character offset of the
  // first character on line i (0-indexed).
  const lineStart = new Array(lines.length);
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    lineStart[i] = offset;
    offset += lines[i].length + 1; // +1 for the newline
  }
  /** @param {number} charIndex @returns {string} the line text containing charIndex */
  function lineAt(charIndex) {
    // Binary search for the line whose start is <= charIndex.
    let lo = 0;
    let hi = lineStart.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStart[mid] <= charIndex) lo = mid;
      else hi = mid - 1;
    }
    return lines[lo];
  }
  let m;
  while ((m = specRe.exec(src)) !== null) {
    if (m[1] === '@cleocode/core') continue; // never a dependency of itself
    const ln = lineAt(m.index).trimStart();
    // Skip if the match is inside a JSDoc/block-comment line (starts with *)
    // or a single-line comment (starts with //).
    if (ln.startsWith('*') || ln.startsWith('//')) continue;
    found.add(m[1]);
  }
  return found;
}

async function main() {
  const { exports: exportsMap, deps } = loadCorePackage();
  const failures = [];

  if (!existsSync(DIST_DIR)) {
    console.error(`::error::dist/ not found at ${DIST_DIR} — build @cleocode/core first.`);
    process.exit(2);
  }

  // --- AC2: uncompressed dist tree budget -------------------------------------
  const { total: distBytes, files } = dirSizeBytes(DIST_DIR);
  if (distBytes > MAX_CORE_DIST_BYTES) {
    failures.push(
      `built dist/ is ${fmtBytes(distBytes)} — exceeds the ${MAX_CORE_DIST_MB} MB ` +
        `build-time budget by ${fmtBytes(distBytes - MAX_CORE_DIST_BYTES)}`,
    );
  }
  console.log(
    `@cleocode/core dist/: ${fmtBytes(distBytes)} / budget ${MAX_CORE_DIST_MB} MB (${files.length} files)`,
  );
  const topFiles = [...files].sort((a, b) => b.size - a.size).slice(0, 10);
  console.log('Largest dist files:');
  for (const f of topFiles) {
    console.log(`  ${fmtBytes(f.size).padStart(10)}  ${f.path.slice(DIST_DIR.length + 1)}`);
  }

  // --- AC1: no unresolvable bare @cleocode/* import survives -------------------
  //
  // Two-pass check (T12012):
  //
  //   Pass A (submodule entry points) — scans the EXPORTED submodule files
  //   declared in package.json exports (the original check). These are the
  //   public API surface consumers import directly.
  //
  //   Pass B (full dist tree) — scans EVERY .js file under dist/ for bare
  //   @cleocode/* specifiers that are undeclared in package.json dependencies.
  //   This catches deep-linked files that are NOT in the exports map but are
  //   still reachable at runtime (e.g. dist/selfimprove/fix-gen.js, which the
  //   playbooks tsc -b reference build emits directly from source without the
  //   esbuild utils-alias pass). The original AC1 missed these files because it
  //   only probed the declared exports. Pass B is the canonical fallback guard.
  //
  // Pass A gives per-submodule diagnostics; Pass B is the comprehensive sweep.
  // Both must pass before the gate succeeds.

  console.log('\nAC1 Pass A — submodule entry-point inlining check:');
  for (const subpath of ['.', ...PROBED_SUBMODULES]) {
    const file = distEntryFor(exportsMap, subpath);
    if (!existsSync(file)) {
      failures.push(`AC1-A: ${subpath} -> ${file} does not exist (build did not emit it)`);
      continue;
    }
    const bare = bareCleocodeImports(file);
    const undeclared = [...bare].filter((spec) => !deps.has(spec));
    if (undeclared.length > 0) {
      failures.push(
        `AC1-A: '${subpath}' emits undeclared bare import(s) ${undeclared.join(', ')} — ` +
          'every surviving @cleocode/* specifier must be a declared @cleocode/core dependency',
      );
    }
    console.log(
      `  ${subpath.padEnd(14)} imports: ${bare.size === 0 ? '(none — fully inlined)' : [...bare].join(', ')}`,
    );
  }

  // AC1 Pass B: full dist tree sweep for undeclared @cleocode/* bare imports.
  // This is the canonical guard for deep-linked files not covered by Pass A.
  console.log('\nAC1 Pass B — full dist tree sweep for undeclared @cleocode/* imports:');
  {
    /** @type {Map<string, Set<string>>} file (relative to dist/) -> set of undeclared specs */
    const distOffenders = new Map();
    const stack = [DIST_DIR];
    while (stack.length > 0) {
      const cur = stack.pop();
      let entries;
      try {
        entries = readdirSync(cur, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = join(cur, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
        const bare = bareCleocodeImports(full);
        const undeclared = [...bare].filter((spec) => !deps.has(spec));
        if (undeclared.length > 0) {
          distOffenders.set(full.slice(DIST_DIR.length + 1), new Set(undeclared));
        }
      }
    }
    if (distOffenders.size > 0) {
      console.error(`  FAIL — ${distOffenders.size} dist file(s) contain undeclared @cleocode/* import(s):`);
      for (const [rel, specs] of [...distOffenders.entries()].sort()) {
        console.error(`    dist/${rel}: ${[...specs].join(', ')}`);
        failures.push(
          `AC1-B: dist/${rel} emits undeclared bare import(s) ${[...specs].join(', ')} — ` +
            'not a declared @cleocode/core dependency; will break npm install',
        );
      }
    } else {
      console.log(
        `  OK — no undeclared @cleocode/* bare imports found in any of the ${
          [...readdirSync(DIST_DIR, { withFileTypes: true })].length
        } top-level dist entries`,
      );
    }
  }

  // --- AC3: per-submodule tree-shake probe ------------------------------------
  console.log('\nTree-shake probe — single submodule bundle vs full core:');
  const fullBytes = await bundleConsumerBytes(distEntryFor(exportsMap, '.'));
  console.log(`  ${'(full @cleocode/core)'.padEnd(16)} ${fmtBytes(fullBytes).padStart(10)}`);
  for (const subpath of PROBED_SUBMODULES) {
    const entry = distEntryFor(exportsMap, subpath);
    const bytes = await bundleConsumerBytes(entry);
    const budgetBytes = SUBMODULE_BUNDLE_BUDGET_KB[subpath] * 1024;
    const frac = fullBytes > 0 ? bytes / fullBytes : 1;
    const ok = bytes <= budgetBytes && frac <= MAX_SUBMODULE_FRACTION_OF_FULL;
    console.log(
      `  ${subpath.padEnd(16)} ${fmtBytes(bytes).padStart(10)}  ` +
        `(${(frac * 100).toFixed(1)}% of full, budget ${SUBMODULE_BUNDLE_BUDGET_KB[subpath]} KB) ${ok ? 'OK' : 'FAIL'}`,
    );
    if (bytes > budgetBytes) {
      failures.push(
        `AC3: '${subpath}' bundles to ${fmtBytes(bytes)} — exceeds its ` +
          `${SUBMODULE_BUNDLE_BUDGET_KB[subpath]} KB per-submodule budget`,
      );
    }
    if (frac > MAX_SUBMODULE_FRACTION_OF_FULL) {
      failures.push(
        `AC3: '${subpath}' bundle is ${(frac * 100).toFixed(1)}% of the full-core bundle ` +
          `(> ${(MAX_SUBMODULE_FRACTION_OF_FULL * 100).toFixed(0)}%) — it is NOT tree-shaking; ` +
          'importing this submodule appears to pull in most of core',
      );
    }
  }

  if (failures.length > 0) {
    console.error('');
    console.error('::error::@cleocode/core bundle-budget gate FAILED (T11582):');
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(
    `\nOK — dist/ within ${MAX_CORE_DIST_MB} MB; every R10-L2 submodule tree-shakes ` +
      `(< ${(MAX_SUBMODULE_FRACTION_OF_FULL * 100).toFixed(0)}% of full core) and emits no undeclared bare imports.`,
  );
}

main().catch((err) => {
  console.error(`::error::bundle-budget gate crashed: ${err?.stack ?? err}`);
  process.exit(2);
});
