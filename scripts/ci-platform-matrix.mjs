#!/usr/bin/env node
/**
 * Decide which operating systems CI builds and tests on, and how the unit
 * tests shard on each (T13143).
 *
 * The five macOS runners are shared across workflows, so
 * they stay off ordinary pull requests (T12177, 2026-09-29). This script is
 * the one place that decides when they run:
 *
 * - `merge_group`: macOS always. Scheduled macOS runs live in macos-main.yml
 *   (T14104), which also files a `macos-regression` issue when it fails, so
 *   ci.yml's `schedule` run is Linux only and nothing runs macOS twice.
 * - `pull_request`: macOS only
 *   when the pull request carries the {@link MACOS_LABEL} label (T14367, owner
 *   D11238). A darwin-specific change gets the label added by this run (the
 *   `changes` job, from `add_macos_label`) and runs the macOS legs at once;
 *   a person can add it to any other PR. The label is read when the
 *   `changes` job runs, so a hand-added label takes effect on the next push
 *   or re-run. The macOS shards of a pull request run only the Mac-specific
 *   test files ({@link macosTestFiles}, T16445). Once a night, macos-main.yml
 *   runs the full suite on main, for a platform-agnostic change that happens
 *   to break on macOS (realpath `/var` vs `/private/var`, spaces in
 *   "Application Support", the case-insensitive filesystem, BSD userland
 *   flags). A change is darwin-specific when:
 *   - a changed path names darwin or macOS (`resources/darwin-backend.ts`),
 *     outside `.changeset/`, `docs/`, `macos-main.yml`, `scripts/bench/` and
 *     the benchmark tests; or
 *   - a changed, non-comment line of any other code or workflow file names macOS (a
 *     `'darwin'` / `'macos'` literal, `Darwin`, `target_os`, `uname`,
 *     `macos-latest`), or adds or removes a platform check that is not only a
 *     `'win32'` comparison (see {@link touchesMacos}).
 * - Anything else (`push`, `schedule`, `workflow_dispatch`): Linux only.
 *
 * Usage (the `changes` job):
 *
 *   node scripts/ci-platform-matrix.mjs <event> [<base-ref> <head-ref>]
 *   node scripts/ci-platform-matrix.mjs macos-tests <base-ref> <head-ref>
 *
 * The second form (a macOS unit shard of a pull request) writes the test files
 * to run as `args`, and fails when it cannot read the change.
 *
 * `PR_LABELS` (env, a JSON array of label names) carries a pull request's
 * labels.
 *
 * Writes to `$GITHUB_OUTPUT`: `darwin`, `build_os` (a JSON array of runner
 * labels), `test_matrix` and `macos_test_matrix` (JSON arrays of
 * `{os, shard, total, node}`, one per OS, so that ci.yml can limit how many
 * macOS shards run at once, T16231) and
 * `node_versions` (the Node versions Type Check runs on) and `add_macos_label`
 * (whether the `changes` job adds {@link MACOS_LABEL}, see {@link macosDecision}).
 * Always exits 0; a detection error on a pull request counts as
 * darwin-specific, so macOS runs: the safe direction.
 *
 * Node (T14055, owner decision D11196): {@link nodeVersions} selects Linux
 * unit and Type Check versions separately. macOS runs the floor only.
 * `scripts/lint-node-engine-ssot.mjs` holds every version here to the root
 * `engines.node` floor.
 *
 * @task T13143
 * @task T14055
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { testFileArgs } from './ci-affected-test-projects.mjs';

/**
 * Linux unit-test shards (keep in step with release-prepare's preflight
 * shards). 8, not 4: the repo is public, so runners cost nothing, and a full
 * suite then fits a PR's ~10-minute budget even when affected selection picks
 * everything (T13143).
 */
export const LINUX_SHARDS = 8;

/**
 * T12768: macOS run 51714927069 spent 304 minutes in Vitest. Ten shards
 * leave room for setup under 40 minutes each. Three run at once (T16231).
 */
export const MACOS_SHARDS = 10;

/** T16445: a pull request runs only {@link macosTestFiles} on macOS, so two shards do. */
export const MACOS_PR_SHARDS = 2;

/** The root `engines.node` floor CI runs on everywhere (gate 8 checks it against root). */
export const NODE_FLOOR = '24.16.0';

/**
 * The Node versions Type Check and the Linux unit shards run on (T14055):
 * the floor, and Node 26 so a Node-26-only break fails CI rather than a
 * developer's machine. Ordered floor first.
 */
export const NODE_VERSIONS = [NODE_FLOOR, '26'];

/** The pull request label that turns the macOS legs on (T14367). */
export const MACOS_LABEL = 'macos';

/**
 * Pull requests use only the floor (T14367). Main pushes keep both type
 * checks but leave the extra Linux unit shards to nightly CI and release
 * preparation (T15792). Merge groups and dispatches retain both versions.
 *
 * @param {string} event - `github.event_name`.
 * @param {'unit-tests' | 'typecheck'} job - Which matrix to populate.
 * @returns {string[]}
 */
export function nodeVersions(event, job = 'unit-tests') {
  if (event === 'pull_request' || (event === 'push' && job === 'unit-tests')) return [NODE_FLOOR];
  return [...NODE_VERSIONS];
}

/**
 * Whether an event runs the macOS legs, and whether CI adds the
 * {@link MACOS_LABEL} label (T14367, owner D11238): a pull request runs them
 * when it carries the label or its change is darwin-specific, and a
 * darwin-specific pull request without the label gets it, so the PR shows
 * why macOS ran and keeps running it. Merge groups always run macOS.
 * macos-main.yml handles scheduled and manual validation of main.
 *
 * @param {string} event - `github.event_name`.
 * @param {boolean} darwin - Whether the change is darwin-specific ({@link detectDarwin}).
 * @param {boolean} labelled - Whether the pull request carries {@link MACOS_LABEL}.
 * @returns {{ runMacos: boolean, addLabel: boolean }}
 */
export function macosDecision(event, darwin, labelled) {
  if (event === 'merge_group') return { runMacos: true, addLabel: false };
  if (event !== 'pull_request') return { runMacos: false, addLabel: false };
  return { runMacos: darwin || labelled, addLabel: darwin && !labelled };
}

/**
 * Whether a pull request's labels ask for the macOS legs.
 *
 * @param {string | undefined} json - `PR_LABELS`: a JSON array of label names.
 * @returns {boolean} False for a missing or unreadable list.
 */
export function hasMacosLabel(json) {
  try {
    const labels = JSON.parse(json ?? '[]');
    return Array.isArray(labels) && labels.includes(MACOS_LABEL);
  } catch {
    return false;
  }
}

/** A path that is darwin-specific by name. */
const DARWIN_PATH = /(^|[/._-])(darwin|macos)([/._-]|$)/i;

/**
 * Paths never treated as darwin-specific: prose, and macos-main.yml, which a
 * pull request's CI does not run. The workflow checks main on its own schedule.
 * T16399: nor the benchmarks and their tests, which no user runs. The tests are
 * named one by one, because other tests share their prefixes.
 */
const NOT_DARWIN_PATH =
  /^(\.changeset\/|docs\/|\.github\/workflows\/macos-main\.yml$|scripts\/bench\/|scripts\/__tests__\/(agentmbx-ab|agentmbx-transport-bench|akb-reference|brain-recall-bench|hot-commands-bench|memory-evidence|scorecard)\.test\.mjs$)/;

/** The files whose changed lines are scanned for platform checks. */
export const CODE_PATHSPECS = [
  '*.ts',
  '*.tsx',
  '*.js',
  '*.mjs',
  '*.cjs',
  '*.rs',
  '*.sh',
  '*.yml',
  '*.yaml',
];

/**
 * A line that names macOS: a `'darwin'` / `'macos'` / `'macOS'` literal,
 * `os.type() === 'Darwin'`, Rust `target_os`, a shell `uname`, or a macOS CI
 * runner (`macos-latest`).
 */
const MACOS_LINE = /['"`](darwin|macos)['"`]|\bDarwin\b|target_os|\buname\b|macos-latest/;

/** A quoted `'macOS'` in any case (`runner.os == 'macOS'`). */
const MACOS_LITERAL = /['"`]macos['"`]/i;

/** A runtime platform check: `process.platform`, `os.platform()` / `platform()`. */
const PLATFORM_CHECK = /process\.platform|\bos\.platform\(|\bplatform\(\)/;

/**
 * A `runner.os` comparison (`if: runner.os != 'Linux'`). With the Windows
 * shards disabled, `!= 'Linux'` means macOS only. A cache key
 * (`${{ runner.os }}-pnpm-store-…`) has no comparison, so it never counts.
 */
const RUNNER_OS_CHECK = /runner\.os\s*[!=]=/;

/** Every quoted runner OS name on a line. */
const RUNNER_OS_LITERAL = /['"`](Linux|Windows|macOS)['"`]/gi;

/** Every quoted platform name on a line. */
const PLATFORM_LITERAL =
  /['"`](aix|android|darwin|freebsd|linux|openbsd|sunos|win32|cygwin|netbsd)['"`]/g;

/** A comment-only line (`//`, `/*`, `*`, or `#` other than a Rust `#[...]` attribute). */
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*|#(?!\[))/;

/**
 * Whether one changed line (without its `+`/`-`) touches macOS behaviour.
 *
 * A platform check counts unless every platform it names is `'win32'`: such a
 * check only splits Windows from POSIX, and the POSIX side is the one Linux
 * already runs. A check naming no platform (`switch (process.platform)`) or
 * naming `'linux'` (whose else-branch is macOS) counts. A `runner.os`
 * comparison follows the same rule (only `'Windows'` does not count). Comment
 * lines and `runner.os` cache keys never count.
 *
 * @param {string} line - The changed line's content.
 * @returns {boolean}
 */
export function touchesMacos(line) {
  if (COMMENT_LINE.test(line)) return false;
  if (MACOS_LINE.test(line) || MACOS_LITERAL.test(line)) return true;
  if (RUNNER_OS_CHECK.test(line)) {
    const oses = [...line.matchAll(RUNNER_OS_LITERAL)].map((m) => m[1].toLowerCase());
    if (oses.length === 0 || oses.some((o) => o !== 'windows')) return true;
  }
  if (!PLATFORM_CHECK.test(line)) return false;
  const named = [...line.matchAll(PLATFORM_LITERAL)].map((m) => m[1]);
  return named.length === 0 || named.some((p) => p !== 'win32');
}

/**
 * Whether a change is darwin-specific.
 *
 * @param {readonly string[]} paths - Changed repo-relative paths.
 * @param {string} patch - `git diff -U0` of the change's code and workflow files ({@link CODE_PATHSPECS}).
 * @returns {{ darwin: boolean, reason: string }}
 */
export function detectDarwin(paths, patch) {
  const named = paths.find((p) => DARWIN_PATH.test(p) && !NOT_DARWIN_PATH.test(p));
  if (named) return { darwin: true, reason: `darwin-specific path: ${named}` };
  let file = '';
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) file = line.slice(line.lastIndexOf(' b/') + 3);
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (NOT_DARWIN_PATH.test(file)) continue;
    if ((line.startsWith('+') || line.startsWith('-')) && touchesMacos(line.slice(1))) {
      return {
        darwin: true,
        reason: `a changed line touches macOS: ${line.slice(0, 160)}`,
      };
    }
  }
  return { darwin: false, reason: 'no darwin-specific path or macOS-relevant line changed' };
}

/** A test file, by name. */
const TEST_FILE = /\.(test|spec)\.(ts|tsx|mjs)$/;

/** Whether a file is Mac-specific: by its path, or by a line of its text. */
const isMacosFile = (/** @type {string} */ file, /** @type {string} */ text) =>
  !NOT_DARWIN_PATH.test(file) && (DARWIN_PATH.test(file) || text.split('\n').some(touchesMacos));

/**
 * The test files the macOS shards of a pull request run (T16445): those with
 * Mac-specific code, those the pull request changes, and those that name a
 * changed Mac-specific module in an import. Everything else runs on macOS once
 * a night on main (macos-main.yml).
 *
 * @param {readonly string[]} tracked - Every tracked repo-relative path.
 * @param {readonly string[]} changed - The changed paths that still exist.
 * @param {(file: string) => string} read - A file's text.
 * @param {(file: string) => string} readBase - Its text before the change, so that removing a
 *   module's last Mac check still runs that module's tests; empty for a new file.
 * @returns {string[]} Sorted.
 */
export function macosTestFiles(tracked, changed, read, readBase) {
  const isChanged = new Set(changed);
  const modules = changed
    .filter((f) => /\.(ts|tsx|mjs|js)$/.test(f) && !TEST_FILE.test(f))
    .filter((f) => isMacosFile(f, read(f)) || isMacosFile(f, readBase(f)))
    .map((f) => `/${path.posix.basename(f).replace(/\.[^.]+$/, '')}.`);
  return tracked
    .filter((f) => TEST_FILE.test(f))
    .filter((f) => {
      if (isChanged.has(f)) return true;
      const text = read(f);
      return isMacosFile(f, text) || modules.some((m) => text.includes(m));
    })
    .sort();
}

/**
 * The OS list and unit-test matrix for an event.
 *
 * @param {string} event - `github.event_name`.
 * @param {boolean} runMacos - Whether a pull request runs the macOS legs
 *   ({@link macosDecision}).
 * @returns {{ buildOs: string[], testMatrix: Array<{ os: string, shard: number, total: number, node: string }>, macosTestMatrix: Array<{ os: string, shard: number, total: number, node: string }> }}
 */
export function platformMatrix(event, runMacos) {
  const macos = event === 'merge_group' || (event === 'pull_request' && runMacos);
  const buildOs = macos ? ['ubuntu-latest', 'macos-latest'] : ['ubuntu-latest'];
  const shards = (os, total, node) =>
    Array.from({ length: total }, (_, i) => ({ os, shard: i + 1, total, node }));
  const testMatrix = nodeVersions(event).flatMap((node) =>
    shards('ubuntu-latest', LINUX_SHARDS, node),
  );
  const macosShards = event === 'pull_request' ? MACOS_PR_SHARDS : MACOS_SHARDS;
  const macosTestMatrix = macos ? shards('macos-latest', macosShards, NODE_FLOOR) : [];
  return { buildOs, testMatrix, macosTestMatrix };
}

function git(/** @type {string[]} */ args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** `macos-tests`: write the test files of a pull request's macOS shards as `args`. */
function writeMacosTests(/** @type {string} */ base, /** @type {string} */ head) {
  const lines = (/** @type {string} */ text) => text.split('\n').filter(Boolean);
  const changed = lines(git(['diff', '--name-only', '--no-renames', base, head]));
  const added = new Set(
    lines(git(['diff', '--name-only', '--no-renames', '--diff-filter=A', base, head])),
  );
  const files = macosTestFiles(
    lines(git(['ls-files'])),
    changed.filter((f) => existsSync(f)),
    (f) => readFileSync(f, 'utf8'),
    (f) => (added.has(f) ? '' : git(['show', `${base}:${f}`])),
  );
  console.log(`${files.length} Mac-specific or changed test files (T16445):\n${files.join('\n')}`);
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `args=${testFileArgs(files)}\n`);
  return 0;
}

/**
 * Whether the change between two commits is darwin-specific ({@link detectDarwin}).
 * When git cannot tell, it is.
 *
 * @param {string} base - The older commit.
 * @param {string} head - The newer commit.
 * @param {readonly string[]} [roots] - Look only at changes inside these directories.
 * @returns {{ darwin: boolean, reason: string }}
 */
export function darwinChange(base, head, roots = []) {
  const code = roots.length
    ? roots.flatMap((root) => CODE_PATHSPECS.map((spec) => `${root}/${spec}`))
    : CODE_PATHSPECS;
  try {
    const paths = git(['diff', '--name-only', '--no-renames', base, head, '--', ...roots])
      .split('\n')
      .filter(Boolean);
    const patch = git(['diff', '-U0', '--no-renames', base, head, '--', ...code]);
    return detectDarwin(paths, patch);
  } catch (err) {
    return {
      darwin: true,
      reason: `darwin detection failed, so the change counts as darwin-specific: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function main() {
  const [event = '', base, head] = process.argv.slice(2);
  if (event === 'macos-tests') return writeMacosTests(base, head);
  const detection =
    event === 'pull_request'
      ? darwinChange(base, head)
      : { darwin: false, reason: 'not a pull request' };
  const labelled = event === 'pull_request' && hasMacosLabel(process.env.PR_LABELS);
  const decision = macosDecision(event, detection.darwin, labelled);
  const { buildOs, testMatrix, macosTestMatrix } = platformMatrix(event, decision.runMacos);
  const lines = [
    `darwin=${detection.darwin}`,
    `build_os=${JSON.stringify(buildOs)}`,
    `test_matrix=${JSON.stringify(testMatrix)}`,
    `macos_test_matrix=${JSON.stringify(macosTestMatrix)}`,
    `node_versions=${JSON.stringify(nodeVersions(event, 'typecheck'))}`,
    `add_macos_label=${decision.addLabel}`,
  ];
  console.log(`${detection.reason}\n${lines.join('\n')}`);
  if (decision.addLabel) {
    console.log(
      `::notice title=macOS runs on this PR::${detection.reason}. CI adds the '${MACOS_LABEL}' label (owner D11238).`,
    );
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
