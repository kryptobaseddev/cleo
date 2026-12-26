/**
 * What a command is, for `cleo run` and the provider hook (T12983): the
 * governor class it needs, whether it is heavy at all, and whether it may be
 * paused. Pure and dependency-free (type-only imports, plus `node:fs` for the
 * workspace-root check), so a hook that runs on every Bash call can import it
 * cheaply.
 *
 * Only the COMMAND WORD counts: the tool (`argv[0]` after `env`/`nice`/
 * `time` and `NAME=value` prefixes), or for a package manager its script
 * (`pnpm build`, `npm run test:unit`) or exec'd tool (`npx vitest`,
 * `pnpm exec tsc`, `pnpm dlx`). A tool name inside an argument never counts
 * (`git commit -m "fix vitest"`, `grep -rn tsc .`, `cd packages/next`).
 * `--version`/`--help` and watch/dev/serve modes are never heavy: a watcher
 * would hold a slot forever.
 *
 * @module resources/run-class
 * @task T12979
 * @epic T12978
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import type { ResourceClass } from '@cleocode/contracts';
import type { CanonicalTool } from '../tasks/tool-resolver.js';

/** Short class names accepted by `cleo run --class`. */
export const RUN_CLASS_ALIASES: Readonly<Record<string, ResourceClass>> = Object.freeze({
  light: 'light',
  lint: 'light',
  check: 'light',
  test: 'test-run',
  'test-run': 'test-run',
  build: 'scoped-build',
  'scoped-build': 'scoped-build',
  typecheck: 'scoped-build',
  install: 'scoped-build',
  scan: 'scoped-build',
  'full-build': 'full-build',
  db: 'db-heavy',
  'db-heavy': 'db-heavy',
});

const TEST_RUNNERS = /^(vitest|jest|mocha|ava|tap|playwright|pytest|rspec|phpunit)$/;
const BUILD_TOOLS =
  /^(tsc|tsup|turbo|vite|esbuild|webpack|rollup|next|nx|biome|eslint|svelte-check)$/;
const PACKAGE_MANAGERS = /^(npm|pnpm|yarn|bun)$/;
const EXEC_RUNNERS = /^(npx|pnpx|bunx)$/;
const PREFIX_COMMANDS = /^(env|nice|time|nohup)$/;
const INSTALL_VERBS = /^(install|i|ci|add|update|up|upgrade)$/;
const HEAVY_SCRIPTS = /^(test|t|build|typecheck|lint|check|install|i|ci)(:|$)/;
/** Serve/dev words that count only as a name's FIRST segment (`dev:web`, not `build:dev`). */
const LEADING_WATCH_WORD = /^(dev|start|preview)$/;
/** Watch/serve words that count in any segment (`test:watch`, `docs:serve`). */
const ANY_WATCH_WORD = /^(watch|serve)$/;
/** Watch-mode flags (`-w` is per tool: maxWorkers for jest; `--ui` per tool: a value for turbo). */
const WATCH_FLAGS = new Set(['--watch', '--watchAll', '--serve']);
/** Tools whose `-w` is `--watch` (for jest it is --maxWorkers, for prettier and gofmt --write). */
const SHORT_WATCH_TOOLS =
  /^(tsc|rollup|webpack|vite|vitest|mocha|ava|sass|babel|tailwindcss|swc|tsx)$/;
/** Tools whose `--ui` opens a long-lived UI server. */
const UI_SERVES = /^(vitest|playwright)$/;
/** Subcommands that serve or watch (only as the first positional word). */
const WATCH_SUBCOMMANDS = new Set(['watch', 'dev', 'serve', 'start', 'preview']);
/**
 * Known tools with no serve/watch subcommand: their first positional word is a
 * path or a flag value, never a mode (`pytest -k dev`, `jest -t start`,
 * `mocha -g watch`, `tsc -p dev`). Any other tool keeps the subcommand rule.
 */
const NO_WATCH_SUBCOMMAND =
  /^(jest|mocha|ava|tap|playwright|pytest|rspec|phpunit|tsc|tsup|esbuild|rollup|eslint|biome|svelte-check|go|prettier|gofmt)$/;
/** Short flags that take a value, for tools that do have serve/watch subcommands (`vitest -t serve`). */
const SHORT_VALUE_FLAGS: Readonly<Record<string, readonly string[]>> = {
  vitest: ['-t', '-c', '-r'],
  vite: ['-c', '-m', '-l', '-f'],
  webpack: ['-c', '-o', '-t', '-d', '-e'],
  next: ['-p', '-H'],
};
/** `next` subcommands that run once (`next lint`); with no subcommand, `dev` or `start` it serves. */
const NEXT_ONESHOT = /^(build|lint|info|export|telemetry|typegen|experimental-[\w-]+)$/;
/** `next` subcommands that build nothing either: never heavy. */
const NEXT_ADMIN = /^(info|telemetry)$/;
/** `vite` subcommands that run once; anything else serves (`vite`, `vite dev`, `vite preview`). */
const VITE_ONESHOT = /^(build|optimize)$/;
/**
 * CLEO's own CLI as a command word: `cleo`, `ct`, a versioned package
 * (`@cleocode/cleo@latest`), or a script path (`…/bin/cleo.js`,
 * `packages/cleo/dist/cli/index.js`).
 */
const CLEO_BIN = /^(cleo|ct)(@[\w.-]+|\.[cm]?js)?$/;
const CLEO_SCRIPT = /(^|\/)(cleo|ct)(\.[cm]?js)?$|(^|\/)cleo\/dist\/cli\/index\.js$/;
/** node flags that take a value, so the value is never read as the script. */
const NODE_VALUE_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '-C',
  '--conditions',
]);
const INFO_FLAGS = new Set(['--version', '--help', '-h']);
/**
 * Short flags that mean `--version`, per tool; any other tool: both. `-v` is
 * verbose for go, pytest and cargo; jest and vitest have no `-V`.
 */
const SHORT_VERSION_FLAGS: Readonly<Record<string, readonly string[]>> = {
  jest: ['-v'],
  vitest: ['-v'],
  pytest: ['-V'],
  mocha: ['-V'],
  cargo: ['-V'],
  go: [],
};
/** turbo flags that take a value (so the value is never read as a task). */
const TURBO_VALUE_FLAGS = new Set([
  '--filter',
  '-F',
  '--concurrency',
  '--cache',
  '--cache-dir',
  '--cache-workers',
  '--output-logs',
  '--log-order',
  '--log-prefix',
  '--env-mode',
  '--global-deps',
  '--ui',
  '--cwd',
  '--team',
  '--token',
  '--api',
  '--login',
  '--heap',
  '--trace',
  '--cpuprofile',
  '--profile',
  '--anon-profile',
  '--remote-cache-timeout',
  '--pkg-inference-root',
  '--root-turbo-json',
]);
/** turbo subcommands that run no task (`turbo login`, `turbo prune`). `turbo watch` watches. */
const TURBO_ADMIN = new Set([
  'login',
  'logout',
  'link',
  'unlink',
  'prune',
  'gen',
  'generate',
  'daemon',
  'info',
  'ls',
  'query',
  'scan',
  'telemetry',
  'bin',
  'completion',
  'boundaries',
]);
/** nx subcommands that run no target (`nx graph`, `nx show`). `nx watch` watches. */
const NX_ADMIN = new Set([
  'graph',
  'show',
  'report',
  'list',
  'migrate',
  'g',
  'generate',
  'reset',
  'daemon',
  'init',
  'add',
  'release',
  'connect',
  'connect-to-nx-cloud',
  'login',
  'logout',
  'repair',
  'sync',
  'view-logs',
  'import',
]);
/** nx flags that take a value. `-t`/`--target(s)` are read as tasks. */
const NX_VALUE_FLAGS = new Set([
  '--configuration',
  '-c',
  '--projects',
  '-p',
  '--exclude',
  '--parallel',
  '--base',
  '--head',
  '--output-style',
  '--files',
]);
/** nx flags that name the tasks of `run-many` / `affected`. */
const NX_TARGET_FLAGS = new Set(['-t', '--target', '--targets']);
/** Package-manager flags that take a value. */
const PM_VALUE_FLAGS = new Set([
  '--workspace-concurrency',
  '--reporter',
  '--loglevel',
  '--filter',
  '-F',
  '-C',
  '--dir',
  '--prefix',
  '--workspace',
  '-w',
  '--cwd',
]);
/** Flags that scope a package-manager command to some packages. */
const SCOPING_FLAGS = new Set([
  '--filter',
  '-F',
  '-C',
  '--dir',
  '--prefix',
  '--workspace',
  '-w',
  '--cwd',
]);
/** Flags that run a script across every workspace package. */
const RECURSIVE_FLAGS = new Set(['-r', '--recursive', '--workspaces', '-ws']);

function base(token: string): string {
  return token.split('/').pop() ?? token;
}

/**
 * A package manager's own entrypoint script (T14090): corepack's cached
 * `pnpm.cjs`, npm's `npm-cli.js`, yarn's `yarn.js` or a Berry release
 * `yarn-4.5.0.cjs`. Run through `node` by path, it is that package manager.
 */
const PACKAGE_MANAGER_SCRIPTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^pnpm\.[cm]?js$/, 'pnpm'],
  [/^npm-cli\.js$/, 'npm'],
  [/^yarn(-[\d.]+)?\.[cm]?js$/, 'yarn'],
];

/**
 * The package manager a script is the entrypoint of, or `null` (T14090).
 *
 * @param script - A script path, as `node` was given it.
 * @returns `pnpm`, `npm` or `yarn`, or `null` for any other script.
 *
 * @example
 * ```ts
 * packageManagerOfScript('/home/u/.cache/node/corepack/v1/pnpm/10.34.5/bin/pnpm.cjs'); // 'pnpm'
 * packageManagerOfScript('scripts/gen.mjs');                                          // null
 * ```
 */
export function packageManagerOfScript(script: string): string | null {
  const name = base(script);
  return PACKAGE_MANAGER_SCRIPTS.find(([pattern]) => pattern.test(name))?.[1] ?? null;
}

/**
 * `node [node flags] <package-manager entrypoint> <args>` as the package
 * manager itself (T14090): `[pm, ...args]`, or `null` when `node` runs
 * anything else. A package manager launched through `node` by path (a
 * corepack cache, `npm-cli.js`) then takes the same install and scoped-build
 * paths as the bare command.
 *
 * @param words - The command from `node` on (leading wrappers already skipped).
 */
function asPackageManager(words: readonly string[]): string[] | null {
  if (!/^node(js)?$/.test(base(words[0] ?? ''))) return null;
  let i = 1;
  while (i < words.length && (words[i] as string).startsWith('-')) i++;
  const script = words[i];
  const pm = script === undefined ? null : packageManagerOfScript(script);
  return pm === null ? null : [pm, ...words.slice(i + 1)];
}

/** What an argv runs: its tool, or a package manager's script / exec target. */
export interface CommandTarget {
  /** The program that runs the work (`vitest`, `tsc`, `cargo`, or the pm). */
  readonly tool: string;
  /** The package-manager verb or script (`build`, `test:unit`, `install`), else null. */
  readonly script: string | null;
  /** The package manager, when the command went through one. */
  readonly pm: string | null;
  /** Arguments after the tool or script. */
  readonly rest: readonly string[];
  /** A workspace-scoping flag was given (`--filter`, `-C`, …). */
  readonly scoped: boolean;
  /** A run-everywhere flag was given (`-r`, `--workspaces`, `yarn workspaces foreach`). */
  readonly recursive: boolean;
}

/**
 * Resolve the command word of `argv`.
 *
 * @example
 * ```ts
 * commandTarget(['pnpm', '--filter', 'x', 'run', 'test:unit']).script; // 'test:unit'
 * commandTarget(['npx', '-y', 'vitest', 'run']).tool;                  // 'vitest'
 * commandTarget(['env', 'CI=1', 'tsc', '-b']).tool;                    // 'tsc'
 * ```
 */
export function commandTarget(argv: readonly string[]): CommandTarget {
  let i = 0;
  while (i < argv.length) {
    const w = argv[i] as string;
    const b = base(w);
    if (PREFIX_COMMANDS.test(b)) {
      i++;
      // The prefix's own flags: `nice -n 10`, `env -i`, `time -p`.
      while (i < argv.length && (argv[i] as string).startsWith('-')) {
        const f = argv[i] as string;
        i +=
          (b === 'nice' && f === '-n') || (b === 'env' && (f === '-u' || f === '--unset')) ? 2 : 1;
      }
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      i++;
      continue;
    }
    break;
  }
  // T14090: `node <path>/pnpm.cjs install` is `pnpm install`.
  const viaNode = asPackageManager(argv.slice(i));
  const first = viaNode !== null ? (viaNode[0] as string) : base(argv[i] ?? '');
  const after = viaNode !== null ? viaNode.slice(1) : argv.slice(i + 1);

  if (EXEC_RUNNERS.test(first)) {
    // `npx -p pkg cmd`, `npx --package=pkg cmd`: skip value-taking flags.
    let at = -1;
    for (let x = 0; x < after.length; x++) {
      const w = after[x] as string;
      if (w === '-p' || w === '--package') {
        x++;
        continue;
      }
      if (!w.startsWith('-')) {
        at = x;
        break;
      }
    }
    return {
      tool: at < 0 ? first : base(after[at] as string),
      script: null,
      pm: null,
      rest: at < 0 ? [] : after.slice(at + 1),
      scoped: false,
      recursive: false,
    };
  }

  if (PACKAGE_MANAGERS.test(first)) {
    let scoped = false;
    let recursive = false;
    let j = 0;
    while (j < after.length && (after[j] as string).startsWith('-')) {
      const f = after[j] as string;
      if (SCOPING_FLAGS.has(f) || f.startsWith('--filter=') || f.startsWith('--dir='))
        scoped = true;
      if (RECURSIVE_FLAGS.has(f)) recursive = true;
      // pnpm's `-w` is the boolean --workspace-root; npm's `-w <name>` takes a value.
      const takesValue = PM_VALUE_FLAGS.has(f) && !(first === 'pnpm' && f === '-w');
      j += takesValue ? 2 : 1;
    }
    let verb = after[j] ?? null;
    let k = j + 1;
    // yarn workspaces foreach [-A …] run <script>
    if (verb === 'workspaces' && after[k] === 'foreach') {
      recursive = true;
      k += 1;
      while (k < after.length && (after[k] as string).startsWith('-')) k++;
      verb = after[k] ?? null;
      k += 1;
    }
    if (verb === 'exec' || verb === 'dlx' || verb === 'x') {
      // `pnpm dlx -p typescript tsc`: `-p`/`--package` take a value.
      while (k < after.length && (after[k] as string).startsWith('-')) {
        const f = after[k] as string;
        k += f === '-p' || f === '--package' ? 2 : 1;
      }
      const tool = after[k];
      return {
        tool: tool ? base(tool) : first,
        script: null,
        pm: first,
        rest: after.slice(k + 1),
        scoped,
        recursive,
      };
    }
    if (verb === 'run' || verb === 'run-script') {
      // `pnpm run --filter x build`: flags (and their values) before the script.
      while (k < after.length && (after[k] as string).startsWith('-')) {
        const f = after[k] as string;
        if (RECURSIVE_FLAGS.has(f)) recursive = true;
        if (SCOPING_FLAGS.has(f) || f.startsWith('--filter=') || f.startsWith('--dir='))
          scoped = true;
        k += PM_VALUE_FLAGS.has(f) && !(first === 'pnpm' && f === '-w') ? 2 : 1;
      }
      verb = after[k] ?? null;
      k += 1;
    }
    for (const f of after.slice(k)) if (RECURSIVE_FLAGS.has(f)) recursive = true;
    // `pnpm vitest run`, `yarn tsc -b`: the package manager runs a bin directly.
    if (verb !== null && (TEST_RUNNERS.test(verb) || BUILD_TOOLS.test(verb))) {
      return { tool: verb, script: null, pm: first, rest: after.slice(k), scoped, recursive };
    }
    return { tool: first, script: verb, pm: first, rest: after.slice(k), scoped, recursive };
  }

  return { tool: first, script: null, pm: null, rest: after, scoped: false, recursive: false };
}

function infoOnly(t: CommandTarget): boolean {
  const short = Object.hasOwn(SHORT_VERSION_FLAGS, t.tool)
    ? (SHORT_VERSION_FLAGS[t.tool] as readonly string[])
    : ['-v', '-V'];
  return t.rest.some((w) => INFO_FLAGS.has(w) || short.includes(w));
}

/**
 * Positional words of `rest`: not flags, and not the value right after a
 * long `--flag` given without `=` (so `--mode dev`, `--project dev`,
 * `--profile dev` never read as a `dev` subcommand), nor after one of the
 * tool's value-taking short flags (`vitest -t serve`).
 */
function positionals(
  rest: readonly string[],
  shortTakesValue: (flag: string) => boolean = () => false,
): string[] {
  const out: string[] = [];
  rest.forEach((w, x) => {
    if (w.startsWith('-')) return;
    const prev = rest[x - 1];
    if (prev?.startsWith('--') && !prev.includes('=')) return;
    if (prev !== undefined && shortTakesValue(prev)) return;
    out.push(w);
  });
  return out;
}

/**
 * The first positional word after the tool or script. A package-manager
 * script hands its arguments to a command we cannot see, so the word after
 * any single-letter flag is read as that flag's value (`pnpm test -t serve`).
 */
function subcommand(t: CommandTarget): string | undefined {
  if (t.script !== null) return positionals(t.rest, (f) => /^-[A-Za-z]$/.test(f))[0];
  const short = Object.hasOwn(SHORT_VALUE_FLAGS, t.tool)
    ? (SHORT_VALUE_FLAGS[t.tool] as readonly string[])
    : [];
  return positionals(t.rest, (f) => short.includes(f))[0];
}

/**
 * Whether a script or task name serves or watches: `dev`, `start` or
 * `preview` as its first segment (`dev`, `dev:web`), or `watch`/`serve` in
 * any segment (`test:watch`, `docs:serve`). `build:dev`, `build:preview` and
 * `test:dev` are one-shot runs.
 */
export function isWatchName(name: string): boolean {
  const segs = name.split(':');
  return LEADING_WATCH_WORD.test(segs[0] ?? '') || segs.some((seg) => ANY_WATCH_WORD.test(seg));
}

/** The tasks a turbo or nx command runs. */
interface OrchestratorTasks {
  /** Task names (`build`, `test`, `serve`), without a `pkg#` prefix or nx project. */
  readonly tasks: readonly string[];
  /** An admin subcommand that runs no task (`turbo login`, `nx graph`): never heavy. */
  readonly admin: boolean;
  /** `turbo watch` / `nx watch`: a watcher whatever its tasks. */
  readonly watch: boolean;
  /** Runs across the workspace (`turbo run`, `nx run-many`, `nx affected`). */
  readonly many: boolean;
  /** Narrowed to some packages (`--filter`, `--projects`). */
  readonly scoped: boolean;
}

/**
 * The tasks of a turbo or nx command, or null for any other tool.
 *
 * - turbo: `turbo run a b`, `turbo a b` (`web#dev` → `dev`); `--filter` scopes.
 * - nx: `nx run-many|affected -t a b` / `--targets=a,b`; `nx run proj:target[:config]`;
 *   `nx <target> <project>` (`nx serve app`, `nx --verbose test app`).
 */
function orchestratorTasks(t: CommandTarget): OrchestratorTasks | null {
  if (t.tool === 'turbo') {
    const words: string[] = [];
    let scoped = false;
    for (let x = 0; x < t.rest.length; x++) {
      const w = t.rest[x] as string;
      if (w.startsWith('-')) {
        if (w === '--filter' || w === '-F' || w.startsWith('--filter=')) scoped = true;
        if (TURBO_VALUE_FLAGS.has(w)) x++;
        continue;
      }
      words.push(w);
    }
    const sub = words[0];
    if (sub !== undefined && TURBO_ADMIN.has(sub)) {
      return { tasks: [], admin: true, watch: false, many: false, scoped };
    }
    const watch = sub === 'watch';
    if (sub === 'run' || watch) words.shift();
    return {
      tasks: words.map((w) => w.split('#').pop() ?? w),
      admin: false,
      watch,
      many: true,
      scoped,
    };
  }
  if (t.tool === 'nx') {
    const tasks: string[] = [];
    const pos: string[] = [];
    let scoped = false;
    for (let x = 0; x < t.rest.length; x++) {
      const w = t.rest[x] as string;
      const [flag, value] = w.split('=', 2) as [string, string | undefined];
      if (NX_TARGET_FLAGS.has(flag)) {
        if (value !== undefined) tasks.push(...value.split(','));
        else
          while (x + 1 < t.rest.length && !(t.rest[x + 1] as string).startsWith('-')) {
            tasks.push(...(t.rest[++x] as string).split(','));
          }
        continue;
      }
      if (w.startsWith('-')) {
        if (flag === '--projects' || flag === '-p') scoped = true;
        if (value === undefined && NX_VALUE_FLAGS.has(flag)) x++;
        continue;
      }
      pos.push(w);
    }
    const sub = pos[0];
    const none = { admin: false, watch: false } as const;
    if (sub !== undefined && NX_ADMIN.has(sub)) {
      return { tasks: [], admin: true, watch: false, many: false, scoped: true };
    }
    if (sub === 'watch') return { tasks, admin: false, watch: true, many: false, scoped: true };
    if (sub === 'run-many' || sub === 'affected') return { tasks, ...none, many: true, scoped };
    // `nx run web:test:ci`: the target is the second segment.
    if (sub === 'run') {
      const target = (pos[1] ?? '').split(':')[1];
      return { tasks: target ? [target] : [], ...none, many: false, scoped: true };
    }
    return { tasks: sub ? [sub] : [], ...none, many: false, scoped: true };
  }
  return null;
}

/** A watcher or server: never heavy, never admitted (it would hold a slot forever). */
function watching(t: CommandTarget): boolean {
  // `next --help`, `vite --version` print and exit. Not for a package-manager
  // script, which passes the flag on to whatever the script runs.
  if (t.script === null && infoOnly(t)) return false;
  // `pnpm dev`, `npm run test:watch`, `pnpm build:watch`, `pnpm run serve:docs`.
  if (t.script !== null && isWatchName(t.script)) return true;
  if (t.rest.some((w) => WATCH_FLAGS.has(w) || w.startsWith('--serve='))) return true;
  // `vitest --ui`, `playwright test --ui`; for turbo `--ui` takes a value (`--ui stream`).
  if (UI_SERVES.test(t.tool) && t.rest.includes('--ui')) return true;
  // `tsc -w`, `rollup -c -w`; never `jest -w 2`, `prettier -w .` or `gofmt -w .`.
  if (SHORT_WATCH_TOOLS.test(t.tool) && t.rest.includes('-w')) return true;
  // `turbo run dev`, `nx run-many -t serve`, `nx affected -t dev`, `nx run app:serve`.
  const orch = orchestratorTasks(t);
  if (orch) return orch.watch || orch.tasks.some(isWatchName);
  if (NO_WATCH_SUBCOMMAND.test(t.tool)) return false;
  const sub = subcommand(t);
  // `vitest watch`, `next dev`, `webpack serve`.
  if (sub !== undefined && WATCH_SUBCOMMANDS.has(sub)) return true;
  // `next` and `vite` serve unless told to do a one-shot job (`vite preview` serves).
  if (t.tool === 'next') return sub === undefined || !NEXT_ONESHOT.test(sub);
  if (t.tool === 'vite') return sub === undefined || !VITE_ONESHOT.test(sub);
  return false;
}

/**
 * Whether `argv` is a heavy command: a test runner, compiler, bundler or
 * linter as the command word, or a package-manager test/build/typecheck/lint/
 * install script, or `cargo`/`go` build or test. Never `--version`/`--help`,
 * never a watch/dev/serve mode.
 *
 * @example
 * ```ts
 * looksHeavy(['npx', 'vitest', 'run']);              // true
 * looksHeavy(['git', 'commit', '-m', 'fix vitest']);  // false
 * looksHeavy(['pnpm', 'dev']);                       // false
 * looksHeavy(['tsc', '--version']);                  // false
 * ```
 */
export function looksHeavy(argv: readonly string[]): boolean {
  const t = commandTarget(argv);
  if (infoOnly(t) || watching(t)) return false;
  if (orchestratorTasks(t)?.admin === true) return false;
  if (t.tool === 'next' && NEXT_ADMIN.test(subcommand(t) ?? '')) return false;
  if (TEST_RUNNERS.test(t.tool) || BUILD_TOOLS.test(t.tool)) return true;
  if (t.pm !== null) {
    if (t.script === null) return false;
    if (t.pm === 'bun' && t.script === 'test') return true;
    return HEAVY_SCRIPTS.test(t.script) || INSTALL_VERBS.test(t.script);
  }
  return (t.tool === 'cargo' || t.tool === 'go') && /^(build|test)$/.test(t.rest[0] ?? '');
}

/**
 * Whether `argv` is a watcher or server (`pnpm dev`, `turbo run dev`,
 * `vitest --ui`, `vite preview`): it never exits, so `cleo run` refuses it
 * rather than let it hold a slot forever (an explicit `--class` overrides).
 * Never `--version`/`--help`, a flag value (`pytest -k dev`, `vitest -t serve`)
 * or a `-w` that means something else (`jest -w 2`, `prettier -w .`).
 */
export function isWatchCommand(argv: readonly string[]): boolean {
  return watching(commandTarget(argv));
}

function isWorkspaceRoot(cwd: string): boolean {
  return (
    existsSync(join(cwd, 'pnpm-workspace.yaml')) ||
    existsSync(join(cwd, 'turbo.json')) ||
    existsSync(join(cwd, 'nx.json'))
  );
}

/** Only the configured absolute runner path may claim a local wait for its named host. */
export function isRemoteWaitClient(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const runner = env.CLEO_REMOTE_RUNNER;
  const program = argv[0];
  if (
    !runner ||
    !isAbsolute(runner) ||
    !program?.includes(sep) ||
    program.split(sep).includes('..') ||
    resolve(cwd, program) !== runner
  )
    return false;
  const host = basename(dirname(runner));
  if (
    !/^[a-z][\w-]*$/i.test(host) ||
    /^(local|localhost)$/i.test(host) ||
    host.toLowerCase() === hostname().split('.')[0]?.toLowerCase()
  )
    return false;
  try {
    const { values } = parseArgs({
      args: argv.slice(1),
      options: {
        host: { type: 'string', multiple: true },
        wait: { type: 'boolean' },
        cmd: { type: 'string' },
        id: { type: 'string' },
        sha: { type: 'string' },
        mem: { type: 'string' },
        overlay: { type: 'string', multiple: true },
      },
    });
    return values.wait === true && values.host?.length === 1 && values.host[0] === host;
  } catch {
    return false;
  }
}

/**
 * The governor class for a command.
 *
 * An explicit `--class` wins (aliases above). Otherwise a registered remote
 * wait client uses the bounded light class locally. A test runner, a
 * `test` script, `npm t`, `bun test`, `cargo|go test`, or turbo/nx running
 * only test tasks is `test-run`; a build that spans the workspace (`-r`,
 * `--workspaces`, `yarn workspaces foreach`, an unscoped build at a workspace
 * root, or any non-test turbo / `nx run-many|affected` run, `build test`
 * included) is `full-build`; anything else is `scoped-build`.
 *
 * @param explicit - the `--class` value, if given.
 * @param argv - the command.
 * @param cwd - where it runs (for the workspace-root check).
 * @throws {Error} when `explicit` is not a known class or alias.
 */
export function resolveRunClass(
  explicit: string | undefined,
  argv: readonly string[],
  cwd: string,
): ResourceClass {
  if (explicit !== undefined) {
    const cls = RUN_CLASS_ALIASES[explicit];
    if (!cls) {
      // @sync-invariant none:input-shape an unknown `cleo run --class` value; class inference touches no store
      throw new Error(
        `unknown --class '${explicit}' (expected one of: ${Object.keys(RUN_CLASS_ALIASES).join(', ')})`,
      );
    }
    return cls;
  }
  if (isRemoteWaitClient(argv, cwd, process.env)) return 'light';
  const inner = unwrapShellCommand(argv);
  const effective = inner ?? argv;
  const t = commandTarget(effective);
  if (TEST_RUNNERS.test(t.tool)) return 'test-run';
  if (t.pm !== null && t.script !== null && (/^test(:|$)/.test(t.script) || t.script === 't')) {
    return 'test-run';
  }
  if ((t.tool === 'cargo' || t.tool === 'go') && t.rest[0] === 'test') return 'test-run';
  // turbo / nx: a build (or any non-test task) across the workspace is a full
  // build, checked BEFORE the test rule so `turbo run build test` keeps the
  // single full-build slot; tests only are a test run (`nx run web:test`).
  const orch = orchestratorTasks(t);
  if (orch) {
    const isTest = (x: string): boolean => /^test(:|$)/.test(x);
    if (orch.tasks.length > 0 && orch.tasks.every(isTest)) return 'test-run';
    return orch.many && !orch.scoped && !t.scoped ? 'full-build' : 'scoped-build';
  }
  if (t.script !== null && /^build(:|$)/.test(t.script)) {
    if (t.scoped) return 'scoped-build';
    if (t.recursive) return 'full-build';
    if (t.pm !== null && isWorkspaceRoot(cwd)) return 'full-build';
  }
  return 'scoped-build';
}

/** A test file path: `foo.test.ts`, `bar.spec.mjs`, `baz.test.tsx`. */
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;

/**
 * How many test files a test run names (`vitest run a.test.ts b.test.ts` → 2),
 * or `null` when it names none (a whole suite, a filter or a script). Such a
 * run needs at most one worker per file, so `cleo run` plans and charges it
 * that many and spawns it with that worker cap: a single-file run takes one
 * worker's share of the machine budget, not a whole suite's (T13132). The
 * value of `--exclude`/`--ignore` is not counted, and a glob makes the count
 * unknown (`null`). A `--maxWorkers=N` of the command's own still outranks
 * the cap and the charge.
 *
 * @param cls - the run's class; only `test-run` names test files.
 * @param argv - the command.
 *
 * @example
 * ```ts
 * namedTestFileCount('test-run', ['pnpm', 'exec', 'vitest', 'run', 'src/a.test.ts']); // 1
 * namedTestFileCount('test-run', ['pnpm', 'test']);                                     // null
 * ```
 */
export function namedTestFileCount(cls: ResourceClass, argv: readonly string[]): number | null {
  if (cls !== 'test-run') return null;
  const effective = unwrapShellCommand(argv) ?? argv;
  let n = 0;
  for (let i = 0; i < effective.length; i++) {
    const w = effective[i] as string;
    // `--exclude a.test.ts` names a file NOT to run; skip the flag's value.
    if (EXCLUDE_FLAGS.has(w)) {
      i++;
      continue;
    }
    // A glob (`src/**/*.test.ts`) may match any number of files.
    if (w.includes('*')) return null;
    if (TEST_FILE.test(w)) n++;
  }
  return n > 0 ? n : null;
}

/** vitest flags that narrow a run to part of the suite (a project, a name filter, changed files). */
const VITEST_NARROWING_FLAGS: ReadonlySet<string> = new Set([
  '--project',
  '-t',
  '--testNamePattern',
  '--changed',
  '--related',
]);

/** vitest flags whose separate value is not a test filter (so it is not read as one). */
const VITEST_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c',
  '--config',
  '-r',
  '--root',
  '--dir',
  '--reporter',
  '--outputFile',
  '--maxWorkers',
  '--minWorkers',
  '--pool',
  '--environment',
  '--exclude',
  '--mode',
  '--shard',
  '--testTimeout',
  '--hookTimeout',
  '--retry',
  '--bail',
]);

/** vitest subcommands that run the suite; any other (`related`, `list`, `bench`) is not refused. */
const VITEST_SUITE_SUBCOMMANDS: ReadonlySet<string> = new Set(['run']);

/**
 * A positional that narrows nothing: an empty or blank word (`vitest run
 * "$files"` with `$files` empty passes `''`, and vitest's substring filter
 * `''` matches every file) or the current directory (`.`, `./`).
 */
function isEmptyFilter(word: string): boolean {
  const w = word.trim();
  return w === '' || w === '.' || w === './';
}

/**
 * Whether vitest arguments narrow the run. `fixed` leading words come from a
 * package script: their flags count (a dangling `--project` takes the
 * caller's next word as its value), their positionals do not — a script's
 * own path (`vitest run packages/cleo/src`) is that package's whole suite,
 * not a narrowing the caller chose.
 *
 * @returns `'narrowed'`, `'whole'`, or `'other'` for a non-suite subcommand.
 */
function vitestArgsScope(
  args: readonly string[],
  fixed: number,
  sawRun: boolean,
): 'narrowed' | 'whole' | 'other' {
  let sawSubcommand = sawRun;
  for (let i = 0; i < args.length; i++) {
    const w = args[i] as string;
    if (w === '--') continue;
    if (w.startsWith('-')) {
      const flag = w.includes('=') ? w.slice(0, w.indexOf('=')) : w;
      if (VITEST_NARROWING_FLAGS.has(flag)) {
        if (w.includes('=')) {
          if (!isEmptyFilter(w.slice(w.indexOf('=') + 1))) return 'narrowed';
          continue;
        }
        const value = args[i + 1];
        // A bare `--changed` narrows on its own; a valued flag needs a real value.
        if (flag === '--changed' || flag === '--related') return 'narrowed';
        if (value !== undefined && !value.startsWith('-') && !isEmptyFilter(value)) {
          return 'narrowed';
        }
        i++;
        continue;
      }
      if (!w.includes('=') && VITEST_VALUE_FLAGS.has(flag)) i++;
      continue;
    }
    if (!sawSubcommand) {
      sawSubcommand = true;
      if (VITEST_SUITE_SUBCOMMANDS.has(w)) continue;
      if (isEmptyFilter(w)) continue;
      // `vitest related …`, `vitest list`, or `vitest <filter>` (no subcommand).
      return i < fixed ? 'other' : 'narrowed';
    }
    if (i < fixed || isEmptyFilter(w)) continue;
    return 'narrowed'; // a file, directory or name filter
  }
  return 'whole';
}

/** A parsed JSON object (a type guard: no cast). */
function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What run classification reads from a package.json. */
interface PackageManifest {
  /** `name`, when it is a string. */
  readonly name: string | null;
  /** String-valued `scripts` entries. */
  readonly scripts: ReadonlyMap<string, string>;
  /** `workspaces` globs (npm / yarn), when declared. */
  readonly workspaces: readonly string[];
}

/** Read `<dir>/package.json`, or `null` when it is missing or not a JSON object. */
function readManifest(dir: string): PackageManifest | null {
  const path = join(dir, 'package.json');
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
  if (!isJsonRecord(parsed)) return null;
  const scripts = new Map<string, string>();
  const rawScripts = parsed['scripts'];
  if (isJsonRecord(rawScripts)) {
    for (const [key, value] of Object.entries(rawScripts)) {
      if (typeof value === 'string') scripts.set(key, value);
    }
  }
  const rawWorkspaces = parsed['workspaces'];
  const globs = Array.isArray(rawWorkspaces)
    ? rawWorkspaces
    : isJsonRecord(rawWorkspaces) && Array.isArray(rawWorkspaces['packages'])
      ? rawWorkspaces['packages']
      : [];
  return {
    name: typeof parsed['name'] === 'string' ? parsed['name'] : null,
    scripts,
    workspaces: globs.filter((g): g is string => typeof g === 'string'),
  };
}

/** The script `name` of the package.json nearest `cwd` (walking up), else null. */
function packageScript(cwd: string, name: string): string | null {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return readManifest(dir)?.scripts.get(name) ?? null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The `packages:` globs of a pnpm-workspace.yaml (a plain YAML list). */
function pnpmWorkspaceGlobs(file: string): string[] {
  const globs: string[] = [];
  let inPackages = false;
  for (const raw of readFileSync(file, 'utf-8').split('\n')) {
    const line = raw.replace(/\s+#.*$/, '').trimEnd();
    if (/^packages\s*:/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages || line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (!/^\s/.test(line)) break; // the next top-level key
    const item = /^\s*-\s*['"]?([^'"]+)['"]?\s*$/.exec(line);
    if (item?.[1]) globs.push(item[1].trim());
  }
  return globs;
}

/** Directories matched by one workspace glob (`packages/*`, `apps/**`, `crates/x`). */
function expandWorkspaceGlob(root: string, glob: string): string[] {
  const clean = glob.replace(/\/+$/, '');
  const recursive = clean.endsWith('/**');
  const single = !recursive && clean.endsWith('/*');
  if (!recursive && !single) return [join(root, clean)];
  const base = join(root, clean.slice(0, clean.lastIndexOf('/')));
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue;
      const child = join(dir, entry);
      try {
        if (!statSync(child).isDirectory()) continue;
      } catch {
        continue;
      }
      out.push(child);
      if (recursive && depth < 4) walk(child, depth + 1);
    }
  };
  walk(base, 0);
  return out;
}

/**
 * The workspace packages around `cwd`: the root (the nearest dir with a
 * pnpm-workspace.yaml, or a package.json declaring `workspaces`) and every
 * member package dir (holding a package.json), root excluded. `null` outside
 * a workspace.
 */
function workspacePackages(
  cwd: string,
): { readonly root: string; readonly packages: readonly string[] } | null {
  let dir = resolve(cwd);
  for (;;) {
    const pnpmFile = join(dir, 'pnpm-workspace.yaml');
    const globs = existsSync(pnpmFile)
      ? pnpmWorkspaceGlobs(pnpmFile)
      : (readManifest(dir)?.workspaces ?? []);
    if (globs.length > 0 || existsSync(pnpmFile)) {
      const root = dir;
      const include = globs.filter((g) => !g.startsWith('!'));
      const exclude = new Set(
        globs
          .filter((g) => g.startsWith('!'))
          .flatMap((g) => expandWorkspaceGlob(root, g.slice(1))),
      );
      const packages = [...new Set(include.flatMap((g) => expandWorkspaceGlob(root, g)))].filter(
        (d) => d !== root && !exclude.has(d) && existsSync(join(d, 'package.json')),
      );
      return { root, packages };
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** pnpm `--filter` / `-F` selectors in a package-manager command, in order. */
function filterSelectors(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const w = argv[i] as string;
    if (w === '--') break;
    if ((w === '--filter' || w === '-F') && argv[i + 1] !== undefined) {
      out.push(argv[i + 1] as string);
      i++;
    } else if (w.startsWith('--filter=')) {
      out.push(w.slice('--filter='.length));
    }
  }
  return out;
}

/** The `-C` / `--dir` a package-manager command runs in, else null. */
function commandDir(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const w = argv[i] as string;
    if (w === '--') break;
    if ((w === '-C' || w === '--dir') && argv[i + 1] !== undefined) return argv[i + 1] as string;
    if (w.startsWith('--dir=')) return w.slice('--dir='.length);
  }
  return null;
}

/** Whether `path` is `dir` or lies inside it. */
function isAtOrBelow(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The packages a positive pnpm selector matches. A plain or glob name, or a
 * path (`./pkg`, `{pkg}`), matches precisely; a graph or git selector
 * (`pkg...`, `...pkg`, `[ref]`) matches every package, a superset: the
 * refusal asks whether ANY matched package would run its whole suite, so a
 * superset only refuses more, never less.
 */
function selectorMatches(
  selector: string,
  packages: readonly string[],
  cwd: string,
): readonly string[] {
  return preciseSelectorMatches(selector, packages, cwd) ?? packages;
}

/**
 * The packages matched by a pnpm `--filter` set, pnpm's way (T13280): the
 * union of the positive selectors — or EVERY package when there are only
 * exclusions (`--filter '!foo'` selects all but foo) — minus the exclusions.
 * An exclusion is subtracted only when it matches precisely: a graph or git
 * exclusion would subtract a superset, i.e. refuse less, so it subtracts
 * nothing.
 */
function filteredPackages(
  selectors: readonly string[],
  packages: readonly string[],
  cwd: string,
): readonly string[] {
  const positive = selectors.filter((sel) => !sel.startsWith('!'));
  const base =
    positive.length === 0
      ? packages
      : [...new Set(positive.flatMap((sel) => selectorMatches(sel, packages, cwd)))];
  const excluded = new Set(
    selectors
      .filter((sel) => sel.startsWith('!'))
      .flatMap((sel) => preciseSelectorMatches(sel.slice(1), packages, cwd) ?? []),
  );
  return base.filter((pkg) => !excluded.has(pkg));
}

/**
 * The packages a selector matches precisely (name, name glob, or path), or
 * `null` for a graph or git selector, whose exact set is not known here.
 * Mid-path globs (`packages/*\/sub`, `apps/web-*` as a path) are taken
 * literally.
 */
function preciseSelectorMatches(
  selector: string,
  packages: readonly string[],
  cwd: string,
): readonly string[] | null {
  if (selector.includes('...') || selector.includes('[')) return null;
  const braced = /^\{(.+)\}$/.exec(selector);
  const pathSel = braced?.[1] ?? (/^\.{1,2}(\/|$)|^\//.test(selector) ? selector : null);
  if (pathSel !== null) {
    const target = resolve(cwd, pathSel);
    return packages.filter((d) => isAtOrBelow(d, target));
  }
  const pattern = new RegExp(
    `^${selector.replace(/[.+?^${}()|\\]/g, '\\$&').replace(/\*/g, '.*')}$`,
  );
  return packages.filter((d) => {
    const name = readManifest(d)?.name;
    return name !== null && name !== undefined && pattern.test(name);
  });
}

/**
 * The words of one package-script command, each with one layer of
 * surrounding quotes removed (`--filter "@x/a"` → `@x/a`), as the shell
 * would pass them (T13280).
 */
function scriptWords(segment: string): string[] {
  return segment
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (w.length >= 2 && /^(['"]).*\1$/.test(w) ? w.slice(1, -1) : w));
}

/** How deep a script that runs other package scripts (`pnpm -r test`) is followed. */
const MAX_SCRIPT_DEPTH = 2;

/**
 * Whether a package script, run in `dir` with the caller's extra arguments,
 * is a whole vitest suite: it runs vitest unnarrowed, or it delegates to a
 * recursive / filtered package-manager run (`pnpm -r test`) that is.
 */
function scriptIsWholeSuite(
  script: string | null | undefined,
  extra: readonly string[],
  dir: string,
  depth: number,
): boolean {
  if (script === null || script === undefined) return false;
  const fixed = scriptVitestArgs(script);
  if (fixed !== null) return vitestArgsScope([...fixed, ...extra], fixed.length, false) === 'whole';
  if (depth >= MAX_SCRIPT_DEPTH) return false;
  return script.split(/&&|\|\||;/).some((segment) => {
    const words = scriptWords(segment);
    if (words.length === 0) return false;
    const t = commandTarget(words);
    if (t.pm === null || t.script === null) return false;
    if (!t.recursive && filterSelectors(words).length === 0) return false;
    return wholeSuiteScriptRun([...words, ...extra], dir, depth + 1);
  });
}

/** {@link isWholeSuiteTestRun} for a package-manager script command, at a delegation depth. */
function wholeSuiteScriptRun(argv: readonly string[], cwd: string, depth: number): boolean {
  const t = commandTarget(argv);
  if (t.pm === null || t.script === null) return false;
  const name = t.script;
  const dir = resolve(cwd, commandDir(argv) ?? '.');
  const selectors = filterSelectors(argv);
  // T13277: `pnpm -r test` / `--filter <sel> test` run each MATCHED package's
  // own script, not the root's: refuse when any of them is a whole suite.
  if (t.recursive || selectors.length > 0) {
    const ws = workspacePackages(dir);
    if (ws !== null) {
      const matched =
        selectors.length === 0 ? ws.packages : filteredPackages(selectors, ws.packages, dir);
      return matched.some((pkg) =>
        scriptIsWholeSuite(readManifest(pkg)?.scripts.get(name), t.rest, pkg, depth),
      );
    }
  }
  return scriptIsWholeSuite(packageScript(dir, name), t.rest, dir, depth);
}

/** The arguments after `vitest` in a package script's vitest command, else null. */
function scriptVitestArgs(script: string): string[] | null {
  for (const segment of script.split(/&&|\|\||;/)) {
    const words = scriptWords(segment);
    if (words.length === 0) continue;
    const t = commandTarget(words);
    if (t.tool === 'vitest' && t.script === null) return [...t.rest];
  }
  return null;
}

/**
 * Whether a command runs a WHOLE vitest suite without saying so (T13236):
 *
 * - `vitest run` (`pnpm exec`, `npx`, `pnpm vitest`) naming no test file,
 *   directory or name filter and no `--project`, `-t`, `--changed` or
 *   `--related`. An empty or blank word, `.` and `./` narrow nothing: an
 *   empty generated list (`vitest run $files`, or quoted `"$files"`, which
 *   passes `''` — a substring filter matching every file) is the usual
 *   cause, and twice ran a whole package suite by accident.
 * - a package-manager script whose text runs vitest (`pnpm test`,
 *   `pnpm run test`, `pnpm -r test`, `pnpm --filter x test`; every `test`
 *   script in this repo is `vitest run …`), unless the caller's own
 *   arguments narrow it (`pnpm test src/a.test.ts`, `pnpm test:pkg core`).
 *   The script is read from the package.json nearest `cwd` (or `-C` dir);
 *   for `-r` / `--filter` (T13277) from EACH matched workspace package, and a
 *   script that itself runs `pnpm -r …` / `--filter …` is followed. One that does
 *   not run vitest (or is missing) is not refused.
 *
 * `cleo run` refuses these unless `--whole-suite` says it is deliberate.
 * Only vitest's arguments narrow: a package-manager `--filter` still runs
 * that package's whole suite. An unknown flag's separate value counts as a
 * filter, so a doubtful command is let through, never refused.
 *
 * @param argv - the command.
 * @param cwd - where it runs (for a package script). @defaultValue process.cwd()
 * @returns `true` for an unnarrowed whole-suite run.
 *
 * @example
 * ```ts
 * isWholeSuiteTestRun(['pnpm', 'exec', 'vitest', 'run']);                    // true
 * isWholeSuiteTestRun(['pnpm', 'exec', 'vitest', 'run', '']);                // true (quoted empty list)
 * isWholeSuiteTestRun(['pnpm', 'exec', 'vitest', 'run', 'src/a.test.ts']);  // false
 * isWholeSuiteTestRun(['pnpm', 'test'], '/repo');                            // true when its script is `vitest run`
 * ```
 */
export function isWholeSuiteTestRun(
  argv: readonly string[],
  cwd: string = process.cwd(), // CWD-OK: default for a caller's own command line
): boolean {
  const t = commandTarget(argv);
  if (t.tool === 'vitest' && t.script === null)
    return vitestArgsScope(t.rest, 0, false) === 'whole';
  return wholeSuiteScriptRun(argv, cwd, 0);
}

/** Flags whose value names test files to leave out. */
const EXCLUDE_FLAGS: ReadonlySet<string> = new Set([
  '--exclude',
  '--ignore',
  '--testPathIgnorePatterns',
]);

/** The `heavyToolEnv` canonical tool a run class sizes its env from. */
export function canonicalForClass(cls: ResourceClass): CanonicalTool {
  return cls === 'test-run' ? 'test' : 'build';
}

/** The script a `node` command runs (`node --max-old-space-size=4096 bin/cleo.js`), else null. */
function nodeScript(rest: readonly string[]): string | null {
  for (let x = 0; x < rest.length; x++) {
    const w = rest[x] as string;
    if (w === '-e' || w === '--eval' || w === '-p' || w === '--print') return null;
    if (NODE_VALUE_FLAGS.has(w)) {
      x++;
      continue;
    }
    if (!w.startsWith('-')) return w;
  }
  return null;
}

/**
 * Whether the command word is CLEO's own CLI: `cleo …`, `ct …`, `npx cleo`,
 * `pnpm exec cleo`, `pnpm cleo`, `node …/bin/cleo.js`.
 */
function isCleoCommand(t: CommandTarget): boolean {
  if (CLEO_BIN.test(t.tool)) return true;
  if (t.script !== null && CLEO_SCRIPT.test(t.script)) return true;
  if (t.tool !== 'node') return false;
  const script = nodeScript(t.rest);
  return script !== null && CLEO_SCRIPT.test(script);
}

/**
 * Why a run executes tests on wall-clock deadlines, so it must never be
 * SIGSTOPped (T14093), or `null`. A test's timeout keeps counting while the
 * process is stopped, so a pause longer than one (axiom-qa: a hooked push
 * paused 542 s against 60 s vitest timeouts) turns into a false failure. Such
 * a run is queued under pressure instead, as `--no-pause` runs are (T14075).
 *
 * Covers the `test-run` class, a command that is a test run whatever class it
 * was given (a test runner, a `test` script, `cargo|go test`, `node --test`),
 * and a `git push`/`git commit` whose hook is installed: a hook may run tests.
 *
 * @param cls - the run's class.
 * @param argv - the command.
 * @param hookInstalled - whether a git hook is installed (the caller probes the run's checkout).
 * @returns the reason, for the run envelope and stderr, or `null`.
 *
 * @example
 * ```ts
 * testPauseExemption('scoped-build', ['pnpm', 'test'], () => false); // 'it runs tests: …'
 * testPauseExemption('scoped-build', ['pnpm', 'run', 'build'], () => false); // null
 * ```
 *
 * @task T14093
 */
export function testPauseExemption(
  cls: ResourceClass,
  argv: readonly string[],
  hookInstalled: (hook: string, globals: readonly string[]) => boolean,
): string | null {
  const why = 'its wall-clock test timeouts keep counting while it is stopped';
  if (cls === 'test-run') return `a test run: ${why}`;
  const t = commandTarget(argv);
  const nodeTest = /^node(js)?$/.test(t.tool) && t.rest.includes('--test');
  if (nodeTest || resolveRunClass(undefined, argv, sep) === 'test-run') {
    return `it runs tests: ${why}`;
  }
  const git = gitHookFor(argv);
  const hook = git?.hooks.find((h) => hookInstalled(h, git.globals));
  return hook === undefined
    ? null
    : `it runs the ${hook} hook, which may run tests whose wall-clock timeouts keep counting while it is stopped`;
}

/**
 * Whether a job may be SIGSTOPped under pressure. Installs, db-heavy work and
 * cargo (which holds the registry cache and target-dir locks) hold shared
 * locks the oldest job may need, so pausing them can stall the one job that
 * is meant to keep the machine moving.
 *
 * CLEO's own commands are never paused either (#1777 R7-1): `cleo verify
 * --evidence tool:test` holds the tool-cache lock and spawns its heavy tool
 * DETACHED, out of the paused group. A pause would freeze only the lock
 * holder while the test keeps running; its lock stops refreshing, goes stale
 * and is taken, and it crashes on resume.
 *
 * Nor is a run that executes tests on wall-clock deadlines
 * ({@link testPauseExemption}, T14093).
 *
 * @param cls - the run's class.
 * @param argv - the command.
 * @param hookInstalled - whether a git hook is installed. @defaultValue none is
 */
export function isPausable(
  cls: ResourceClass,
  argv: readonly string[],
  hookInstalled: (hook: string, globals: readonly string[]) => boolean = () => false,
): boolean {
  if (testPauseExemption(cls, argv, hookInstalled) !== null) return false;
  if (cls === 'db-heavy') return false;
  const t = commandTarget(argv);
  if (t.pm !== null && t.script !== null && INSTALL_VERBS.test(t.script)) return false;
  if (t.tool === 'cargo') return false;
  if (isCleoCommand(t)) return false;
  return true;
}

/**
 * How big a run is, judged from its real scope rather than its class (T13367).
 *
 * - `light`: a native formatter/linter on named paths (`biome check a.ts b.ts`).
 *   It needs well under a gigabyte, so it is charged the light footprint.
 * - `single-process`: one Node process on named paths (`eslint a.ts`,
 *   `prettier --check a.ts`) or any `tsc` without `-b` (`tsc --noEmit`,
 *   `tsc -p <dir>`; T13440). It is charged one process's heap plus overhead,
 *   with no worker slots.
 * - `class`: everything else, sized by the class's heavy-run plan as before.
 *   That includes a root `pnpm run build`, `tsc -b`, and a linter on the whole
 *   tree. A test run that names its files keeps its per-file worker cap
 *   (T13132).
 */
export interface RunFootprint {
  /** The size tier. */
  readonly size: 'light' | 'single-process' | 'class';
  /** Why, in a few words, for the ledger and `doctor tool-locks`. */
  readonly reason: string;
}

/** Native (non-Node) formatters/linters: a run on named paths is light. */
const NATIVE_FILE_TOOLS = /^(biome)$/;
/**
 * Native (non-Node) linters and formatters that run under a 512 MiB static
 * budget when invoked with `--class light` (T15243, D11296 Q9).
 */
export const NATIVE_LIGHT_TOOLS =
  /^(stylua|selene|biome|ruff|oxlint|gofmt|rustfmt|shellcheck|shfmt|hadolint|luacheck)$/;

/**
 * Whether `argv` invokes a native (non-Node) linter or formatter (T15243).
 *
 * @param argv - The command.
 * @returns The matched native tool name, or `null` when it is not one.
 */
export function nativeLightToolOf(argv: readonly string[]): string | null {
  const t = commandTarget(argv);
  const tool = t.script !== null && NATIVE_LIGHT_TOOLS.test(t.script) ? t.script : t.tool;
  return NATIVE_LIGHT_TOOLS.test(tool) ? tool : null;
}
/** Single-process Node formatters/linters. */
const NODE_FILE_TOOLS = /^(eslint|prettier)$/;
/** biome subcommands that read files. */
const BIOME_FILE_SUBCOMMANDS = /^(check|lint|format|ci)$/;
/** Flags of eslint/prettier/biome whose next word is a value, not a path. */
const FILE_TOOL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c',
  '--config',
  '--config-path',
  '--ext',
  '--format',
  '-f',
  '--rule',
  '--plugin',
  '--parser',
  '--ignore-path',
  '--ignore-pattern',
  '--max-warnings',
  '-o',
  '--output-file',
  '--reporter',
  '--log-level',
  '--loglevel',
  '--diagnostic-level',
  '--max-diagnostics',
  '--stdin-file-path',
]);

/** Positional path words of a file tool's arguments (flag values skipped). */
function filePaths(rest: readonly string[]): string[] {
  const out: string[] = [];
  for (let x = 0; x < rest.length; x++) {
    const w = rest[x] as string;
    if (w === '--') continue;
    if (w.startsWith('-')) {
      if (!w.includes('=') && FILE_TOOL_VALUE_FLAGS.has(w)) x++;
      continue;
    }
    out.push(w);
  }
  return out;
}

/** A path that names the whole tree rather than chosen files. */
function isWholeTree(path: string): boolean {
  return /^\.\/?$/.test(path) || path === '*' || path === '**';
}

/** `n file(s)` for a reason line. */
function files(n: number): string {
  return `${n} named path${n === 1 ? '' : 's'}`;
}

/**
 * Size a run by what it actually touches (T13367). Pure; reads nothing.
 *
 * @param argv - the command.
 * @param aliasOf - what a git alias expands to (T14405). @defaultValue none is an alias
 * @returns the size tier and its reason.
 *
 * @example
 * ```ts
 * runFootprint(['pnpm', 'biome', 'check', 'a.ts', 'b.ts']).size;   // 'light'
 * runFootprint(['pnpm', 'exec', 'tsc', '-p', 'packages/core']).size; // 'single-process'
 * runFootprint(['pnpm', 'run', 'build']).size;                      // 'class'
 * runFootprint(['pnpm', 'install', '--lockfile-only']).size;         // 'single-process'
 * ```
 */
export function runFootprint(
  argv: readonly string[],
  aliasOf: GitAliasLookup = () => null,
): RunFootprint {
  const effective = unwrapShellCommand(argv) ?? argv;
  const t = commandTarget(effective);
  // T13452: git runs no heavy tool itself (a `git push` was charged 24 GiB).
  // Its hooks may, and the caller decides that (see gitHookFor). gc, repack,
  // fsck and clone can use gigabytes across threads, and a command line whose
  // subcommand cannot be found keeps the class plan. T14398: so does a git
  // command that runs a command of the caller's (`rebase -x`, `bisect run`;
  // T14405: a `!` alias, `-c core.sshCommand=…`).
  if (t.tool === 'git' && t.pm === null) {
    const git = parseGitInvocation(effective);
    const runs = git === null ? null : gitRunsCommand(git, aliasOf);
    if (runs !== null) return { size: 'class', reason: runs };
    if (git?.sub && !HEAVY_GIT_SUBCOMMANDS.has(git.sub)) {
      return { size: 'light', reason: `git ${git.sub} runs no heavy tool` };
    }
    return { size: 'class', reason: git?.sub ? `git ${git.sub} is heavy` : 'sized by its class' };
  }
  // T13914: an install, add or update is one package-manager process (its
  // lifecycle scripts run under the same heap plan); `pnpm install
  // --lockfile-only` and `pnpm add -D` were charged half a heavy run (12 GiB).
  if (t.pm !== null && t.script !== null && INSTALL_VERBS.test(t.script)) {
    return { size: 'single-process', reason: `${t.pm} ${t.script} (one package-manager process)` };
  }
  // `pnpm prettier --check a.ts`: a package manager running a bin that is not
  // in BUILD_TOOLS reads as a script; treat a file tool's name as the tool.
  const tool =
    t.script !== null && (NODE_FILE_TOOLS.test(t.script) || NATIVE_FILE_TOOLS.test(t.script))
      ? t.script
      : t.tool;
  if (NATIVE_FILE_TOOLS.test(tool)) {
    const at = t.rest.findIndex((w) => !w.startsWith('-'));
    const sub = at >= 0 ? (t.rest[at] as string) : undefined;
    const paths =
      sub !== undefined && BIOME_FILE_SUBCOMMANDS.test(sub) ? filePaths(t.rest.slice(at + 1)) : [];
    if (paths.length > 0 && !paths.some(isWholeTree)) {
      return { size: 'light', reason: `${tool} ${sub} on ${files(paths.length)}` };
    }
  } else if (NODE_FILE_TOOLS.test(tool)) {
    const paths = filePaths(t.rest);
    if (paths.length > 0 && !paths.some(isWholeTree)) {
      return { size: 'single-process', reason: `${tool} on ${files(paths.length)}` };
    }
  } else if (tool === 'tsc' && t.script === null && !t.recursive && !t.scoped) {
    // T13440: tsc without -b is always ONE process, whatever project it checks
    // (`tsc --noEmit` was charged heap x 4 workers). Only `tsc -b` builds
    // project references, and it stays sized by its class, as does any
    // workspace fan-out (`pnpm -r` / `--filter` / `--dir` exec, T13459).
    const build = t.rest.some((w) => w === '-b' || w === '--build');
    if (!build) {
      const p = t.rest.findIndex((w) => w === '-p' || w === '--project');
      const eq = t.rest.find((w) => w.startsWith('--project='));
      const project =
        eq !== undefined ? eq.slice('--project='.length) : p >= 0 ? t.rest[p + 1] : undefined;
      return {
        size: 'single-process',
        reason: `tsc${project !== undefined ? ` -p ${project}` : ''} without -b (one process)`,
      };
    }
  }
  return { size: 'class', reason: 'sized by its class' };
}

/** Utilities that never run a heavy tool: the only commands charged light by name. */
const LIGHT_UTILITIES =
  /^(ls|cat|echo|printf|head|tail|wc|pwd|true|false|date|sleep|mkdir|touch|cp|mv|rm|ln|stat|which|basename|dirname)$/;
/** Wrappers stripped before classifying, and their flags that take a value. */
const WRAPPERS = /^(env|nice|nohup|time|timeout|sudo|command|exec)$/;
const WRAPPER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-n',
  '-u',
  '-g',
  '-s',
  '-k',
  '-C',
  '-p',
]);
/** A plain script path `node` may run light (Node 24+ runs `.ts` natively too, T15853). */
const NODE_SCRIPT = /\.[cm]?[jt]s$/;

/** POSIX shells whose `-c <single simple command>` wrapper can be unwrapped for sizing (T15853). */
const SHELL_WRAPPERS = /^(sh|bash|zsh|dash)$/;
const SHELL_DISALLOWED_HEAD = new Set([
  'if',
  'for',
  'while',
  'until',
  'case',
  'select',
  'function',
  'cd',
  'export',
  'unset',
  'set',
  'eval',
  'source',
  '.',
  'exec',
  'builtin',
  'local',
  'declare',
  'readonly',
  'trap',
  'exit',
  'return',
]);
const SHELL_UNQUOTED_META = /[;|&<>(){}$`*?[\]\n\r#]/;

/**
 * Split a single simple shell command string into literal words, or `null` if
 * it contains pipes, lists, redirections, command/variable expansion, globs,
 * comments, unclosed quotes, or shell control/builtin head words (T15853).
 */
function parseSimpleShellScript(script: string): string[] | null {
  const words: string[] = [];
  let current = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < script.length; i++) {
    const ch = script[i] as string;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '$' || ch === '`') {
        return null;
      } else if (ch === '\\' && i + 1 < script.length) {
        const next = script[i + 1] as string;
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i++;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (inToken) {
        words.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= script.length) return null;
      current += script[++i] as string;
      inToken = true;
      continue;
    }
    if (SHELL_UNQUOTED_META.test(ch)) return null;
    current += ch;
    inToken = true;
  }
  if (quote !== null) return null;
  if (inToken) words.push(current);
  if (words.length === 0) return null;
  // Reject heap-raising env assignments or shell builtins/keywords as the command word.
  let cmdIndex = 0;
  while (cmdIndex < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[cmdIndex] as string)) {
    if (HEAP_RAISING_ASSIGNMENT.test(words[cmdIndex] as string)) return null;
    cmdIndex++;
  }
  const head = words[cmdIndex];
  if (!head || SHELL_DISALLOWED_HEAD.has(head)) return null;
  return words;
}

/**
 * Unwrap a recognisable single simple command passed to `sh -c` / `bash -c` /
 * `zsh -c` / `dash -c` (T15853), or `null` when the command is not a simple
 * shell wrapper (compound pipelines, variable expansions, redirections, extra
 * positional parameters, or heap-raising env assignments keep conservative
 * class sizing).
 *
 * @param argv - The command argv.
 * @returns The unwrapped simple command argv, or `null`.
 */
export function unwrapShellCommand(argv: readonly string[]): string[] | null {
  const words = unwrapped(argv);
  if (words === null || words.length < 3) return null;
  if (!SHELL_WRAPPERS.test(base(words[0] ?? ''))) return null;
  let i = 1;
  let sawC = false;
  while (i < words.length) {
    const flag = words[i] as string;
    if (flag === '--') {
      i++;
      break;
    }
    if (!flag.startsWith('-') || flag.length === 1) break;
    if (flag === '-o' || flag === '+o') {
      i += 2;
      continue;
    }
    if (flag.startsWith('--')) return null;
    if (flag.includes('c')) {
      sawC = true;
      i++;
      break;
    }
    i++;
  }
  if (!sawC || i >= words.length) return null;
  // Allow optional $0 after the script string, but reject positional $1+ args.
  if (words.length - i > 2) return null;
  const script = words[i] as string;
  return parseSimpleShellScript(script);
}

/**
 * Interpreters whose plain script may run light (T14079), with the script
 * extension each must have: `python3 check.py`, `bash lint.sh`.
 */
const SCRIPT_RUNNERS: ReadonlyArray<{ readonly runner: RegExp; readonly script: RegExp }> = [
  { runner: /^node$/, script: NODE_SCRIPT },
  { runner: /^python(3(\.\d+)?)?$/, script: /\.py$/ },
  { runner: /^(sh|bash|zsh)$/, script: /\.(sh|bash|zsh)$/ },
];

/** A `NODE_OPTIONS=` assignment that sets a heap size. */
const HEAP_RAISING_ASSIGNMENT =
  /^NODE_OPTIONS=.*--max[-_](old[-_]space|semi[-_]space|heap)[-_]size/;

/**
 * `argv` without leading wrappers (`timeout 60`, `sudo -u x`, `env A=1`,
 * `nice -n 5`), or `null` when an assignment raises the heap.
 */
function unwrapped(argv: readonly string[]): readonly string[] | null {
  let i = 0;
  while (i < argv.length) {
    const w = argv[i] as string;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      if (HEAP_RAISING_ASSIGNMENT.test(w)) return null;
      i++;
      continue;
    }
    const b = base(w);
    if (!WRAPPERS.test(b)) break;
    i++;
    while (i < argv.length && (argv[i] as string).startsWith('-')) {
      i += WRAPPER_VALUE_FLAGS.has(argv[i] as string) ? 2 : 1;
    }
    if (b === 'timeout') i++; // the duration
  }
  return argv.slice(i);
}

/**
 * A script path whose words name a heavy tool or job (T14050): `typecheck`,
 * `tsc`, `build`, `test`, `vitest`, … as a whole path segment or a `-`, `_`
 * or `.` separated word (`scripts/typecheck/full-program.cjs`, `run-tests.mjs`).
 */
const HEAVY_SCRIPT_WORD =
  /(?:^|[\\/._-])(typecheck|type-check|tsc|build|test|tests|vitest|jest|esbuild|webpack|rollup|compile)(?=$|[\\/._-])/i;

/**
 * The script `node` runs, when the command is `node <plain .js/.mjs/.cjs
 * script>` with no node flags, outside `node_modules/` and not CLEO's own CLI
 * (T14050). Leading wrappers are stripped as in {@link lightCommandReason}.
 *
 * @param argv - the command.
 * @returns the script path as written, or `null`.
 *
 * @example
 * ```ts
 * nodeScriptOf(['node', 'scripts/typecheck/full-program.cjs']); // 'scripts/typecheck/full-program.cjs'
 * nodeScriptOf(['node', '--test', 'a.test.mjs']);                // null
 * ```
 */
export function nodeScriptOf(argv: readonly string[]): string | null {
  const run = scriptRunOf(argv);
  return run !== null && run.runner === 'node' ? run.script : null;
}

/**
 * The interpreter and plain script a command runs (T14079): `node x.mjs`
 * (T14050), `python3 check.py`, `bash lint.sh`, with no interpreter flags,
 * outside `node_modules/` and not CLEO's own CLI. Leading wrappers are
 * stripped as in {@link lightCommandReason}.
 *
 * @param argv - the command.
 * @returns the interpreter's name and the script path as written, or `null`.
 *
 * @example
 * ```ts
 * scriptRunOf(['python3', 'scripts/check_meta.py', 'a.yaml']); // { runner: 'python3', script: 'scripts/check_meta.py' }
 * scriptRunOf(['python3', '-m', 'pytest']);                    // null
 * ```
 */
export function scriptRunOf(
  argv: readonly string[],
): { readonly runner: string; readonly script: string } | null {
  const effective = unwrapShellCommand(argv) ?? argv;
  const words = unwrapped(effective);
  if (words === null) return null;
  const runner = base(words[0] ?? '');
  const kind = SCRIPT_RUNNERS.find((r) => r.runner.test(runner));
  const script = words[1];
  return kind !== undefined &&
    script !== undefined &&
    kind.script.test(script) &&
    !CLEO_SCRIPT.test(script) &&
    // T14090: a package manager's entrypoint is that package manager, not a plain script.
    packageManagerOfScript(script) === null &&
    !/(^|[\\/])node_modules[\\/]/.test(script)
    ? { runner, script }
    : null;
}

/**
 * Why a `node` script is a heavy tool host by its path alone (T14050): its
 * path names a heavy job, so it may run a compiler or test runner in-process
 * (`node scripts/typecheck/full-program.cjs` builds a whole TypeScript program).
 *
 * @param script - the script path, as {@link nodeScriptOf} returns it.
 * @returns the reason, or `null` when the path names no heavy job.
 *
 * @example
 * ```ts
 * heavyScriptReason('scripts/typecheck/full-program.cjs'); // 'its path names typecheck'
 * heavyScriptReason('scripts/gen.mjs');                    // null
 * ```
 */
export function heavyScriptReason(script: string): string | null {
  const word = HEAVY_SCRIPT_WORD.exec(script)?.[1];
  return word === undefined ? null : `its path names ${word.toLowerCase()}`;
}

/**
 * Why a command is known to run no heavy tool (T13452), from a small
 * allowlist: a file utility (`ls`, `cat`, `echo`, …) or an interpreter
 * running a plain script with no interpreter flags ({@link scriptRunOf}:
 * `node x.mjs`, `python3 check.py`, `bash lint.sh`, T14079), not CLEO's own
 * CLI, not a package's bin under `node_modules/` such as `vitest.mjs`, and not
 * a script whose path names a heavy job such as `typecheck` or `build`
 * (T14050). What the script's content runs is judged by the plan
 * (`planRunFootprint`), which reads it. Leading wrappers (`timeout`, `sudo`, `env`, `nice`, `command`,
 * `exec`) are stripped first; a `NODE_OPTIONS=` that raises the heap is never
 * light. Everything else (cargo, go, pytest, gradle, docker, `python3 -m`,
 * `node --test`) may be heavy and keeps its class plan. Git is sized by
 * {@link runFootprint} and its hooks, so it is never answered here.
 *
 * @param argv - the command.
 * @returns the reason, or `null` when the command may be heavy.
 *
 * @example
 * ```ts
 * lightCommandReason(['node', 'scripts/gen.mjs']);       // 'node scripts/gen.mjs runs no heavy tool'
 * lightCommandReason(['python3', 'check.py', 'a.yaml']);  // 'python3 check.py runs no heavy tool'
 * lightCommandReason(['timeout', '5', 'ls']);            // 'ls runs no heavy tool'
 * lightCommandReason(['node', '--test', 'a.test.mjs']);  // null
 * lightCommandReason(['node', 'scripts/typecheck/full-program.cjs']); // null
 * lightCommandReason(['cargo', 'clippy']);               // null
 * ```
 */
export function lightCommandReason(argv: readonly string[]): string | null {
  const effective = unwrapShellCommand(argv) ?? argv;
  const words = unwrapped(effective);
  if (words === null) return null;
  const tool = base(words[0] ?? '');
  if (LIGHT_UTILITIES.test(tool)) return `${tool} runs no heavy tool`;
  const run = scriptRunOf(words);
  if (run !== null && heavyScriptReason(run.script) === null) {
    return `${run.runner} ${run.script} runs no heavy tool`;
  }
  return null;
}

/** git subcommands that can use gigabytes across threads (T13458): never light. */
const HEAVY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set(['gc', 'repack', 'fsck', 'clone']);

/** git global options whose value is the NEXT word (`-C <dir>`, `-c <name>=<value>`). */
const GIT_VALUE_GLOBALS: ReadonlySet<string> = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
]);

/** A git command line split into global options, subcommand and its arguments. */
export interface GitInvocation {
  /** Global options before the subcommand, values included (`-C`, `dir`, `-c`, `k=v`). */
  readonly globals: readonly string[];
  /** The subcommand, or `null` when none could be found. */
  readonly sub: string | null;
  /** Arguments after the subcommand. */
  readonly args: readonly string[];
}

/**
 * Split a git command line (T13458): `git -C /repo -c core.hooksPath=.h push`
 * has the subcommand `push`, not `/repo`. Value-taking global options consume
 * their next word.
 *
 * @param argv - The command.
 * @returns The split, or `null` when argv is not git.
 */
export function parseGitInvocation(argv: readonly string[]): GitInvocation | null {
  const t = commandTarget(argv);
  if (t.tool !== 'git' || t.pm !== null) return null;
  const globals: string[] = [];
  for (let x = 0; x < t.rest.length; x++) {
    const w = t.rest[x] as string;
    if (!w.startsWith('-')) return { globals, sub: w, args: t.rest.slice(x + 1) };
    globals.push(w);
    if (GIT_VALUE_GLOBALS.has(w)) {
      const value = t.rest[x + 1];
      if (value === undefined) break;
      globals.push(value);
      x++;
    }
  }
  return { globals, sub: null, args: [] };
}

/**
 * What git says an alias expands to (`alias.<name>`), or `null` when `name`
 * is no alias or a git built-in, which git runs instead (an external may fail
 * to exec, and then git runs the alias). Given the command's git global options
 * (`-C`, `-c`, `--exec-path`). Throws when git cannot answer.
 */
export type GitAliasLookup = (name: string, globals: readonly string[]) => string | null;

/**
 * Config keys whose value git runs as a command (git-config(1)), lower-cased.
 * Not `core.hooksPath`: the hook probe reads it (see {@link gitHookFor}).
 */
const GIT_COMMAND_KEY = new RegExp(
  `^(${[
    'core\\.(sshcommand|fsmonitor|pager|editor|askpass|gitproxy|alternaterefscommand)',
    'sequence\\.editor|pager\\..+|diff\\.external|interactive\\.difffilter',
    'credential\\.(.+\\.)?helper|gpg\\.(.+\\.)?program|gpg\\.ssh\\.defaultkeycommand',
    'diff\\..+\\.(command|textconv)|merge\\..+\\.driver|filter\\..+\\.(clean|smudge|process)',
    '(difftool|mergetool|browser|man|guitool)\\..+\\.(cmd|path)',
    'hook\\..+\\.command|trailer\\..+\\.(cmd|command)',
    'remote\\..+\\.(uploadpack|receivepack|vcs)',
    'uploadpack\\.packobjectshook|gc\\.recentobjectshook',
    'sendemail\\.(.+\\.)?(sendmailcmd|smtpserver|tocmd|cccmd|headercmd)',
    '(web|help|instaweb)\\.browser|man\\.viewer',
    'imap\\.tunnel|tar\\..+\\.command',
  ].join('|')})$`,
);
/**
 * Keys whose value names a helper git runs as `git-credential-<value>` or
 * `git-remote-<value>` (T14405), so a light utility's name (`cat`) is no
 * proof of a light run; only an empty value runs nothing.
 */
const GIT_HELPER_KEY = /^(credential\.(.+\.)?helper|remote\..+\.vcs)$/;
/** Config keys whose value is a shell command only when it starts with `!`. */
const GIT_BANG_KEY = /^(alias\..+|submodule\..+\.update)$/;

/**
 * The inline config key that makes git run a command (T14405), as written, or
 * `null`: `-c core.sshCommand=<cmd>`, `-c core.fsmonitor=<cmd>`,
 * `-c alias.x='!cmd'` and the like ({@link GIT_COMMAND_KEY}), or the same key
 * through `--config-env`, whose value is not on the command line. An empty
 * value or a single light utility (`core.editor=true`, `core.pager=cat`,
 * `core.fsmonitor=false`) runs nothing heavy, except for a helper-name key
 * ({@link GIT_HELPER_KEY}), where only an empty value does.
 *
 * @param globals - The git global options, from {@link parseGitInvocation}.
 */
function gitCommandKey(globals: readonly string[]): string | null {
  for (let x = 0; x < globals.length; x++) {
    const g = globals[x] as string;
    const next = GIT_VALUE_GLOBALS.has(g) ? globals[++x] : undefined;
    const pair =
      g === '-c' || g === '--config-env'
        ? next
        : g.startsWith('--config-env=')
          ? g.slice('--config-env='.length)
          : undefined;
    if (pair === undefined) continue;
    const eq = pair.indexOf('=');
    const key = eq < 0 ? pair : pair.slice(0, eq);
    // `-c key` alone is the boolean true; a `--config-env` value is unknown.
    const value = g !== '-c' ? null : eq < 0 ? 'true' : pair.slice(eq + 1).trim();
    const name = key.toLowerCase();
    const shell = value === null || value.startsWith('!');
    const inert =
      value === '' || (value !== null && !GIT_HELPER_KEY.test(name) && LIGHT_UTILITIES.test(value));
    if (GIT_BANG_KEY.test(name) ? shell : GIT_COMMAND_KEY.test(name) && !inert) return key;
  }
  return null;
}

/**
 * Why a git command runs a command the caller supplied, so it may be heavy and
 * keeps its class plan (T14398), or `null`: `rebase -x/--exec <cmd>`, `bisect
 * run <cmd>`, `submodule foreach <cmd>` and `filter-branch`, whose filters
 * are shell commands. A bundled short flag (`-ix`, `-xmake`) counts. T14405:
 * so does an inline config key git runs ({@link gitCommandKey}) and an alias
 * that is a shell command (`alias.t = !pnpm test`), or a name the alias probe
 * could not answer for (a failure or timeout is never read as "no alias").
 * The lookup answers `null` only for a built-in, which git runs instead of
 * the alias; no static list stands in for that, and an external never does,
 * since git runs the alias when it cannot exec the external (missing from
 * `--exec-path`, or a broken shebang).
 *
 * @param git - From {@link parseGitInvocation}.
 * @param aliasOf - What a git alias expands to.
 * @returns The reason, or `null` when git runs no command of the caller's.
 */
function gitRunsCommand(git: GitInvocation, aliasOf: GitAliasLookup): string | null {
  const { sub, args } = git;
  const key = gitCommandKey(git.globals);
  if (key !== null) return `git -c ${key} runs another command`;
  const exec = (a: string): boolean =>
    a === '--exec' || a.startsWith('--exec=') || /^-[a-z]*x/.test(a);
  if (sub === 'rebase' && args.some(exec)) return 'git rebase --exec runs another command';
  if (sub === 'bisect' && args[0] === 'run') return 'git bisect run runs another command';
  if (sub === 'submodule' && args.find((a) => !a.startsWith('-')) === 'foreach') {
    return 'git submodule foreach runs another command';
  }
  if (sub === 'filter-branch') return 'git filter-branch runs its filter commands';
  if (sub === null) return null;
  let alias: string | null;
  try {
    alias = aliasOf(sub, git.globals);
  } catch {
    return `git ${sub} may be an alias git could not be asked about`;
  }
  return alias?.trimStart().startsWith('!') ? `git ${sub} is a shell alias` : null;
}

/** Client-side hooks a git subcommand runs that may do heavy work (T13452, T13458). */
const GIT_HOOKS: Readonly<Record<string, readonly string[]>> = {
  push: ['pre-push'],
  commit: ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'],
  merge: ['pre-merge-commit', 'post-merge'],
  pull: ['post-merge', 'post-rewrite'],
  checkout: ['post-checkout'],
  switch: ['post-checkout'],
  rebase: ['pre-rebase', 'post-checkout', 'post-rewrite'],
  am: ['applypatch-msg', 'pre-applypatch', 'post-applypatch'],
};

/** Hooks `--no-verify` skips. */
const SKIPPED_BY_NO_VERIFY: ReadonlySet<string> = new Set([
  'pre-push',
  'pre-commit',
  'commit-msg',
  'pre-merge-commit',
  'pre-rebase',
  'applypatch-msg',
  'pre-applypatch',
]);

/**
 * The hooks a git command may run that could do heavy work (T13452, T13458),
 * and the global options to probe them with (`-C`, `-c core.hooksPath=…`).
 * Whether a hook is installed is the caller's question.
 *
 * @param argv - The command.
 * @returns The hooks and probe options, or `null` when it runs none.
 *
 * @example
 * ```ts
 * gitHookFor(['git', '-C', '/repo', 'push']); // { hooks: ['pre-push'], globals: ['-C', '/repo'] }
 * gitHookFor(['git', 'push', '--no-verify']); // null
 * gitHookFor(['git', 'status']);              // null
 * ```
 */
export function gitHookFor(
  argv: readonly string[],
): { hooks: readonly string[]; globals: readonly string[] } | null {
  const git = parseGitInvocation(argv);
  if (!git?.sub) return null;
  if (git.sub === 'hook' && git.args[0] === 'run') {
    for (let i = 1; i < git.args.length; i++) {
      const word = git.args[i];
      if (word === '--to-stdin' || word === '--jobs' || word === '-j') i++;
      else if (word !== undefined && !word.startsWith('-'))
        return { hooks: [word], globals: git.globals };
    }
    return null;
  }
  const all = GIT_HOOKS[git.sub];
  if (all === undefined) return null;
  const noVerify =
    git.args.includes('--no-verify') || (git.sub === 'commit' && git.args.includes('-n'));
  const hooks = noVerify ? all.filter((h) => !SKIPPED_BY_NO_VERIFY.has(h)) : all;
  return hooks.length > 0 ? { hooks, globals: git.globals } : null;
}
