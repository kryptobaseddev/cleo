/**
 * Test impact map, REPORT ONLY (T16240): which tests a change can
 * reach, from the modules each test really loaded.
 *
 * The static import graph (`selectAffectedTestFiles` in core) sees every
 * `import()` as taken. Those lazy imports tie hundreds of core modules into one
 * cycle, so a change to many core files selects about 1,900 test files and the
 * selection falls back to nearly the whole suite. A test only loads a part of
 * that graph, and main's full run knows which part:
 *
 *   - `vitest.setup.ts` writes the modules one test file loaded when the file
 *     ENDS ({@link MODULE_MAP_DIR_ENV}). vitest's own `importDurations` is taken
 *     before the tests run, so it misses every lazy import made by a test.
 *   - `ci-flaky-quarantine.mjs run --timings` stores the lists beside the shard
 *     timings, and `ci-duration-shards.mjs fetch` hands main's lists to each PR
 *     shard with them.
 *   - A PR shard prints what the map WOULD have run, and names every file that
 *     failed but would have been skipped. Nothing is skipped.
 *
 * What the map cannot see, and the prediction therefore always runs: a test
 * that reads files or spawns processes on source paths, one that loaded a built
 * package (`dist/`), and one main has no list for.
 *
 * shortcut: the lists are from main's newest run, not from the PR's base, and
 * the prediction uses the PR's own diff. Before anything is skipped, the diff
 * must start at the commit the lists were recorded on.
 *
 * @task T16240
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** Directory the test setup writes one module list per test file to. */
export const MODULE_MAP_DIR_ENV = 'VITEST_MODULE_MAP_DIR';

/**
 * Module lists in compact form: `tests[file]` holds indexes into `paths`.
 *
 * @typedef {{ paths: string[], tests: Record<string, number[]> }} ModuleMap
 */

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const MODULE_FILE = /\.(?:[cm]?[jt]sx?|svelte)$/;
const CONFIG_FILE = /(?:^|\/)(?:[\w.-]+\.config\.[cm]?[jt]s|vitest\.[\w.-]+\.[cm]?[jt]s)$/;
/** Paths no test loads; one that reads them is a file-reading test, always run. */
const DOCUMENT = /^(?:docs|\.changeset|\.cleo)\/|^[^/]+\.md$/;

// The same rule as `alwaysTests` in packages/core/src/tasks/affected-tests.ts.
const HIDDEN_READ =
  /\b(?:readFileSync|readdirSync|globSync|readFile|readdir|execFileSync|execFile|execSync|spawnSync|spawn|fork)\(/;
const SOURCE_PATH =
  /['"`/](?:src|dist|bin)['"`/]|import\.meta\.(?:dirname|url)|__dirname|['"`/]packages\/|\.\.\/\.\.\/\.\./;

/**
 * Whether a test may depend on files it never imports.
 *
 * @param {string} text - The test file's source.
 * @returns {boolean}
 */
export function readsHiddenFiles(text) {
  return HIDDEN_READ.test(text) && SOURCE_PATH.test(text);
}

/**
 * Pack `{test: modules}` lists.
 *
 * @param {Record<string, readonly string[]>} lists
 * @returns {ModuleMap}
 */
export function packModules(lists) {
  /** @type {Map<string, number>} */
  const index = new Map();
  /** @type {Record<string, number[]>} */
  const tests = {};
  for (const [test, modules] of Object.entries(lists)) {
    tests[test] = [...new Set(modules)].map((m) => {
      const known = index.get(m);
      if (known !== undefined) return known;
      index.set(m, index.size);
      return index.size - 1;
    });
  }
  return { paths: [...index.keys()], tests };
}

/**
 * Unpack a map read from JSON; anything malformed is an empty record.
 *
 * @param {unknown} map
 * @returns {Record<string, string[]>}
 */
export function unpackModules(map) {
  const { paths, tests } = /** @type {Partial<ModuleMap>} */ (map ?? {});
  if (!Array.isArray(paths) || !tests || typeof tests !== 'object') return {};
  /** @type {Record<string, string[]>} */
  const out = {};
  for (const [test, ids] of Object.entries(tests)) {
    // A list with an unknown index is incomplete: leave the test out, so it always runs.
    if (Array.isArray(ids) && ids.every((i) => typeof paths[i] === 'string'))
      out[test] = ids.map((i) => paths[i]);
  }
  return out;
}

/**
 * Read the lists the test setup wrote, as repo-relative POSIX paths. Modules
 * outside the repository and npm packages are dropped.
 *
 * @param {string} dir
 * @param {string} repoRoot
 * @returns {Record<string, string[]>}
 */
export function readModuleLists(dir, repoRoot) {
  const rel = (/** @type {string} */ f) =>
    path
      .relative(repoRoot, f.replace(/^file:\/\//, '').replace(/[?#].*$/, ''))
      .split(path.sep)
      .join('/');
  /** @type {Record<string, string[]>} */
  const out = {};
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    try {
      const { test, modules } = JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
      out[rel(test)] = [
        ...new Set([
          // A setup that ran twice in one worker wrote two lists: keep both.
          ...(out[rel(test)] ?? []),
          ...modules
            .filter(
              (/** @type {unknown} */ m) => typeof m === 'string' && /^(?:file:\/\/)?\//.test(m),
            )
            .map(rel)
            .filter(
              (/** @type {string} */ m) => !m.startsWith('../') && !m.includes('node_modules/'),
            ),
        ]),
      ];
    } catch {
      // An unreadable list leaves its test out of the map, so it always runs.
    }
  }
  return out;
}

/**
 * The tests a change can reach.
 *
 * @param {readonly string[]} changed - Repo-relative changed paths.
 * @param {readonly string[]} tests - Every test file to decide on.
 * @param {Record<string, readonly string[]>} modules - Main's lists.
 * @param {(test: string) => boolean} hidden - {@link readsHiddenFiles} of a test file.
 * @returns {{ full: string | null, run: Set<string> }} `full` names the path
 *   that forces the whole suite.
 */
export function predictTests(changed, tests, modules, hidden) {
  const loaded = new Set(Object.values(modules).flat());
  const paths = new Set(changed.map((p) => p.replace(/\/__snapshots__\/([^/]+)\.snap$/, '/$1')));
  for (const p of paths) {
    if (CONFIG_FILE.test(p)) return { full: p, run: new Set(tests) };
    if (TEST_FILE.test(p) || loaded.has(p) || DOCUMENT.test(p)) continue;
    // A module no test loaded cannot change what a test does by being imported.
    if (MODULE_FILE.test(p) && /^(?:packages|scripts)\//.test(p)) continue;
    return { full: p, run: new Set(tests) };
  }
  const run = new Set(
    tests.filter((t) => {
      const list = modules[t];
      return (
        paths.has(t) ||
        list === undefined ||
        list.some((m) => paths.has(m) || /^packages\/[^/]+\/dist\//.test(m)) ||
        hidden(t)
      );
    }),
  );
  return { full: null, run };
}

/**
 * The report one shard prints.
 *
 * @param {{ changed: readonly string[], ran: Record<string, number>, failed: readonly string[],
 *   modules: Record<string, readonly string[]>, hidden: (test: string) => boolean }} input -
 *   `ran` is the time (ms) of each file this shard ran; `failed` the files with
 *   a failure in the first run.
 * @returns {{ text: string, missed: string[] }}
 */
export function impactReport({ changed, ran, failed, modules, hidden }) {
  const tests = [...new Set([...Object.keys(ran), ...failed])];
  const { full, run } = predictTests(changed, tests, modules, hidden);
  const seconds = (/** @type {string[]} */ files) =>
    Math.round(files.reduce((s, f) => s + (ran[f] ?? 0), 0) / 1000);
  const missed = failed.filter((f) => !run.has(f));
  const lines = [
    '### Test impact map (report only; every test ran)',
    '',
    full === null
      ? `Would run ${run.size} of the ${tests.length} test files of this shard: ${seconds([...run])}s of ${seconds(tests)}s of tests.`
      : `Would run every test file: \`${full}\` is outside what the map can see.`,
  ];
  if (missed.length > 0)
    lines.push(
      '',
      'MISSED: these files failed in the first run, and the map would have skipped them. A flaky test shows up here too:',
      ...missed.map((f) => `- ${f}`),
    );
  return { text: `${lines.join('\n')}\n`, missed };
}
