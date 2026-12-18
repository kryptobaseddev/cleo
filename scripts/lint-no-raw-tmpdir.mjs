#!/usr/bin/env node
/**
 * Gate 45: no raw temp directories outside the CLEO scratch API (T15068 · D11282).
 *
 * ## What this prevents
 *
 * Temp directories made ad hoc in `os.tmpdir()` leak when a process crashes
 * (8,824 `cleo-vitest-fork-*` dirs, review and gate checkouts, evidence
 * captures, smoke copies). Core's scratch API
 * (`packages/core/src/scratch/index.ts`: `allocateScratch`/`releaseScratch`)
 * allocates under the CLEO-owned root from `@cleocode/paths`, records owner,
 * purpose and expiry, and sweeps crash leftovers. A new raw creator would
 * reopen the leak, so this gate refuses one.
 *
 * ## Checks
 *
 * Every `*.ts`/`*.mts`/`*.tsx`/`*.js`/`*.mjs` under `packages/<pkg>/src/`
 * (tests, `__tests__/` and `.d.ts` excluded), with comments and string text
 * blanked first. Outside the scratch module it counts calls of `mkdtemp(`,
 * `mkdtempSync(` and `tmpdir(` per file. A line ending in
 * `// scratch-allowed: <reason>` is not counted (a read of the temp root, such
 * as a guard that recognises temp paths, is not a creator).
 *
 * A ratchet: today's sites are pinned per file in
 * `scripts/.lint-no-raw-tmpdir-baseline.json`. A file above its pin, or a new
 * file, fails; a file below its pin fails too, naming the lower pin (stale
 * entries fail), so the baseline only shrinks.
 *
 * Usage: node scripts/lint-no-raw-tmpdir.mjs [--check|--strict|--baseline]
 *   --check     fail on net-new sites (default)
 *   --strict    fail on any site outside the scratch module
 *   --baseline  rewrite the baseline from the current tree
 *
 * @task T15068
 */

import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blankNonCode } from './lint-no-esm-bare-require.mjs';

/** The one module allowed to create temp directories. */
export const SCRATCH_MODULE = 'packages/core/src/scratch/index.ts';

/** Baseline file, relative to the repo root. */
export const BASELINE_FILE = 'scripts/.lint-no-raw-tmpdir-baseline.json';

const RAW_TEMP = /(?<![\w$])(mkdtempSync|mkdtemp|tmpdir)\s*\(/g;
const OPT_OUT = /\/\/\s*scratch-allowed:\s*\S/;
const SOURCE_EXT = /\.(ts|mts|tsx|js|mjs)$/;
const TEST_FILE = /\.(test|spec)\.(ts|mts|tsx|js|mjs)$/;

/**
 * Find every raw temp-dir call in one source text.
 *
 * @param {string} src - Module source.
 * @returns {{ line: number, text: string }[]}
 */
export function findRawTemp(src) {
  const code = blankNonCode(src);
  const lines = src.split('\n');
  const hits = [];
  RAW_TEMP.lastIndex = 0;
  for (let m = RAW_TEMP.exec(code); m !== null; m = RAW_TEMP.exec(code)) {
    const line = code.slice(0, m.index).split('\n').length;
    const text = lines[line - 1];
    if (OPT_OUT.test(text)) continue;
    hits.push({ line, text: text.trim() });
  }
  return hits;
}

/**
 * Recursively list scannable source files under a directory.
 *
 * @param {string} dir - Absolute directory.
 * @returns {string[]} Absolute paths.
 */
function listSourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      out.push(...listSourceFiles(abs));
    } else if (
      entry.isFile() &&
      SOURCE_EXT.test(entry.name) &&
      !entry.name.endsWith('.d.ts') &&
      !TEST_FILE.test(entry.name)
    ) {
      out.push(abs);
    }
  }
  return out;
}

/**
 * Count raw temp-dir calls per file.
 *
 * @param {string} repoRoot - Repository root.
 * @returns {{ scanned: number, counts: Record<string, number>, hits: Record<string, {line:number,text:string}[]> }}
 */
export function scan(repoRoot) {
  const pkgsDir = join(repoRoot, 'packages');
  const roots = existsSync(pkgsDir)
    ? readdirSync(pkgsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && existsSync(join(pkgsDir, e.name, 'src')))
        .map((e) => join(pkgsDir, e.name, 'src'))
    : [];
  const files = roots.flatMap(listSourceFiles);
  const counts = {};
  const hits = {};
  for (const abs of files) {
    const rel = relative(repoRoot, abs).split(sep).join('/');
    if (rel === SCRATCH_MODULE) continue;
    const found = findRawTemp(readFileSync(abs, 'utf8'));
    if (found.length > 0) {
      counts[rel] = found.length;
      hits[rel] = found;
    }
  }
  return { scanned: files.length, counts, hits };
}

/**
 * Compare a scan with the baseline.
 *
 * @param {Record<string, number>} counts - Current per-file counts.
 * @param {Record<string, number>} baseline - Pinned per-file counts.
 * @param {boolean} strict - Fail on any site.
 * @returns {string[]} Failure lines; empty when the gate passes.
 */
export function compare(counts, baseline, strict) {
  const failures = [];
  for (const [file, n] of Object.entries(counts)) {
    const pinned = strict ? 0 : (baseline[file] ?? 0);
    if (n > pinned) failures.push(`${file}: ${n} raw temp call(s), baseline ${pinned}`);
  }
  if (!strict) {
    for (const [file, pinned] of Object.entries(baseline)) {
      const n = counts[file] ?? 0;
      if (n < pinned)
        failures.push(
          `${file}: ${n} raw temp call(s), below its pin ${pinned}: lower the baseline to ${n}`,
        );
    }
  }
  return failures.sort();
}

/** Entry point. */
function main() {
  const args = process.argv.slice(2);
  const repoRoot = process.cwd();
  const result = scan(repoRoot);
  if (result.scanned === 0) {
    console.error(
      'lint-no-raw-tmpdir: FAIL — found no source files to scan. The scan lost its input; this is not a clean repo.',
    );
    process.exit(1);
  }
  const baselinePath = join(repoRoot, BASELINE_FILE);
  if (args.includes('--baseline')) {
    const sorted = Object.fromEntries(
      Object.entries(result.counts).sort(([a], [b]) => a.localeCompare(b)),
    );
    writeFileSync(baselinePath, `${JSON.stringify(sorted, null, 2)}\n`);
    console.log(`lint-no-raw-tmpdir: baseline written (${Object.keys(sorted).length} file(s)).`);
    return;
  }
  const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : {};
  const failures = compare(result.counts, baseline, args.includes('--strict'));
  if (failures.length > 0) {
    console.error(`lint-no-raw-tmpdir: FAIL — ${failures.length} file(s):\n`);
    for (const f of failures) {
      console.error(`  • ${f}`);
      const file = f.slice(0, f.indexOf(':'));
      for (const h of result.hits[file] ?? []) console.error(`      ${file}:${h.line}: ${h.text}`);
    }
    console.error(
      `\nAllocate temp dirs with allocateScratch/releaseScratch from ${SCRATCH_MODULE} (T15068). A read of the temp root that creates nothing may end its line with "// scratch-allowed: <reason>".`,
    );
    process.exit(1);
  }
  const total = Object.values(result.counts).reduce((a, b) => a + b, 0);
  console.log(
    `lint-no-raw-tmpdir: OK — ${result.scanned} source file(s); ${total} baselined raw temp call(s), none new.`,
  );
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) main();
