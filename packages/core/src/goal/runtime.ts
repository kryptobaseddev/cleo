/**
 * CLEO Goal runtime (`@cleocode/goal`, bin `cleo-goal`, alias `ocg`): health
 * and per-project registration.
 *
 * CLEO Goal is a standalone package (T13791 owner decisions). CLEO works fully
 * without it: every function here reports absence instead of throwing.
 *
 * Status and the Stop tick are read in-process through the package's own
 * `@cleocode/goal/status` and `@cleocode/goal/tick` exports (T15534, T15563),
 * loaded from the package that owns the installed bin, so both paths run the
 * same version. A runtime without the export is spawned, as before.
 *
 * Bin contracts used here: `cleo-goal --version`, `cleo-goal status --json`
 * and `cleo-goal install --project --json` (idempotent, project-local
 * `.opencode/opencode.json`, never user-global). JSON shapes live in
 * `@cleocode/contracts/goal-runtime.js`; an unknown `schemaVersion` is refused.
 *
 * @task T13819
 * @task T13820
 * @task T13821
 * @task T15534
 * @task T15563
 * @epic T13791
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, delimiter, dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EngineResult, HeavyHookDeliveryOutcome, TaskRecord } from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  GOAL_RUN_STATES,
  GOAL_RUNTIME_SCHEMA_VERSION,
  GOAL_TICK_PROVIDER_ENV,
  type GoalRuntimeError,
  type GoalRuntimeInstall,
  type GoalRuntimeStatus,
  RESUME_GOAL_BYTES,
} from '@cleocode/contracts/goal-runtime.js';
import type { ResumeGoal } from '@cleocode/contracts/resume.js';
import type { CleoReader, GoalStateJson, ReadStatusOptions } from '@cleocode/goal/status';
import { findOnPath } from '@cleocode/paths';
import type { JsonLike } from '@cleocode/utils';
import { treePids } from '../resources/process-footprint.js';
import { isSafeSignalTarget } from '../resources/safe-signal.js';
import { isServingConnection } from '../sessions/connection-session-handle.js';
import { safeParseJson } from '../store/parsers.js';
import { joinCommandLine } from '../tasks/command-line.js';
import {
  CODEX_TRUST_STEP,
  codexCopyWarning,
  type GoalTurns,
  goalStalledSince,
  inspectStopHook,
  isGoalMoving,
  knownGoalTurns,
  NO_TURNS,
} from './driver.js';

// shortcut: @cleocode/cleo does not list this as an optionalDependency yet, since an unpublished one 404s on every install; add it as ">=0.8.0 <1.0.0" once the package is on npm (T13819 note).
/** The npm package that ships the CLEO Goal runtime. */
export const GOAL_PACKAGE = '@cleocode/goal';

/** Bin names CLEO Goal installs, primary first (`ocg` = "open cleo goal"). */
export const GOAL_BINS = ['cleo-goal', 'ocg'] as const;

/** Install command for setup instructions. Runtime errors diagnose the selected bin separately. */
export const GOAL_INSTALL_COMMAND = `npm i -g ${GOAL_PACKAGE}@latest`;

/** A socket address alone cannot authorize a process outside the registered lead tree. */
export const GOAL_SIGNING_FIX =
  'Start a broker with cleo orchestrate lead <epicId> and retry goal close in its registered process tree with the inherited CLEO_SIGNING_BROKER_SOCKET.';

/** Harnesses `cleo goal install` accepts, in rollout order (owner decision). */
export const GOAL_HARNESSES = [
  'opencode',
  'claude',
  'codex',
  'hermes',
  'kimi',
  'antigravity',
] as const;

/** One of {@link GOAL_HARNESSES}. */
export type GoalHarness = (typeof GOAL_HARNESSES)[number];

/** Environment the bin lookup and spawns use (tests pass a fake `PATH`). */
type Env = Readonly<Record<string, string | undefined>>;

/** What {@link inspectGoalRuntime} found. */
export interface GoalRuntimeHealth {
  /** Absolute path of the resolved bin, or `null` when neither bin is on PATH. */
  readonly bin: string | null;
  /** An `ocg` on PATH that is not CLEO Goal (another tool's bin), else `null`. */
  readonly foreign: string | null;
  /** Semver from `cleo-goal --version`, or `null` when absent or it failed. */
  readonly version: string | null;
  /** Latest version on npm; `null` unless `checkUpdates`, or when unpublished, not found or offline. */
  readonly latest: string | null;
  /** `true` when both versions are known and differ. */
  readonly updateAvailable: boolean;
}

/**
 * What ends an engine call at its time limit (T16775). A synchronous call waits until the child
 * is gone, and an engine that hangs in `process.exit()` (nodejs/node#64274) outlives SIGTERM: the
 * handler that core's `signal-exit` sets there never runs. SIGKILL can cut an import or a
 * take-over in the middle of its writes. The runtime writes beside the place and renames, and
 * takes over the lock of a dead writer.
 */
const killSignal = 'SIGKILL';

/** Whether a call was ended at its time limit. */
const timedOut = (error: Error | undefined): boolean =>
  error !== undefined && 'code' in error && error.code === 'ETIMEDOUT';

/** Run a bin; its trimmed stdout, or `null` on any failure. */
function run(file: string, args: readonly string[], env: Env, timeout: number): string | null {
  try {
    // shortcut: no shell, so a Windows `.cmd` shim fails here; add shell resolution when Windows is supported.
    return execFileSync(file, args, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
      killSignal,
      env: { ...env },
    }).trim();
  } catch {
    return null;
  }
}

/** The first semver in `text` (`cleo-goal 0.5.0` → `0.5.0`), or `null`. */
function semver(text: string | null): string | null {
  return text?.match(/\d+\.\d+\.\d+[\w.+-]*/)?.[0] ?? null;
}

/**
 * The directory of the `@cleocode/goal` package `bin` belongs to, or `null`:
 * the nearest `package.json` above its real path must be named
 * {@link GOAL_PACKAGE}. Reads files only, never runs the bin.
 */
function goalPackageDir(bin: string): string | null {
  try {
    let dir = dirname(realpathSync(bin));
    for (let i = 0; i < 6; i++) {
      try {
        const pkg: { readonly name?: string } = JSON.parse(
          readFileSync(join(dir, 'package.json'), 'utf-8'),
        );
        return pkg.name === GOAL_PACKAGE ? dir : null;
      } catch {
        // No readable package.json here; keep walking up.
      }
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  } catch {
    // Dangling link or unreadable path.
  }
  return null;
}

/**
 * Locate the CLEO Goal bin on PATH without running anything: `cleo-goal`,
 * else `ocg` only when it belongs to {@link GOAL_PACKAGE} (`ocg` is a short
 * name another tool may own).
 *
 * @param env - environment whose `PATH` is searched (default `process.env`)
 * @returns the bin, and a foreign `ocg` that was skipped
 */
export function locateGoalBin(env: Env = process.env): {
  readonly bin: string | null;
  readonly foreign: string | null;
} {
  const primary = findOnPath('cleo-goal', { env });
  if (primary !== null) return { bin: primary, foreign: null };
  const ocg = findOnPath('ocg', { env });
  if (ocg === null) return { bin: null, foreign: null };
  return goalPackageDir(ocg) !== null ? { bin: ocg, foreign: null } : { bin: null, foreign: ocg };
}

/**
 * Resolve the CLEO Goal bin on PATH: `cleo-goal`, then an `ocg` that belongs
 * to {@link GOAL_PACKAGE}. Synchronous and spawn-free.
 *
 * @param env - environment whose `PATH` is searched (default `process.env`)
 * @returns the absolute bin path, or `null`
 */
export function resolveGoalBin(env: Env = process.env): string | null {
  return locateGoalBin(env).bin;
}

/**
 * The Stop dispatcher's tick command line for the resolved bin
 * (`<bin> tick`, shell-quoted), or `null` when CLEO Goal is not installed.
 *
 * @param env - environment whose `PATH` is searched (default `process.env`)
 * @returns the command line, or `null`
 */
export function goalTickCommand(env: Env = process.env): string | null {
  const bin = resolveGoalBin(env);
  return bin === null ? null : joinCommandLine([bin, 'tick']);
}

/**
 * The bin a mise shim runs: mise links every tool to `mise` itself, which runs
 * the bin beside the active node, else the next one on PATH. Any other `bin`
 * is returned as is.
 */
function throughMiseShim(bin: string, env: Env): string | null {
  if (basename(realpathSync(bin)) !== 'mise') return bin;
  const rest = (env.PATH ?? '').split(delimiter).filter((dir) => dir !== dirname(bin));
  const PATH = [dirname(process.execPath), ...rest].join(delimiter);
  return findOnPath(basename(bin), { env: { ...env, PATH } });
}

/**
 * Import `@cleocode/goal/<name>` from the package that owns the installed
 * bin. `null` when that package lacks the export (an older runtime), cannot
 * be told from the bin, or fails to load: the caller spawns the bin instead.
 */
async function importGoalExport<T>(bin: string, name: string, env: Env): Promise<T | null> {
  try {
    const target = throughMiseShim(bin, env);
    const dir = target === null ? null : goalPackageDir(target);
    if (dir === null) return null;
    const entry = createRequire(join(dir, 'package.json')).resolve(`${GOAL_PACKAGE}/${name}`);
    // Without an exports map, NODE_PATH or a parent node_modules may name another copy.
    if (!entry.startsWith(join(dir, sep))) return null;
    return (await import(pathToFileURL(entry).href)) as T;
  } catch {
    return null;
  }
}

/** Load the installed runtime for project-only reads. Never spawn a host process. */
export async function projectGoalReader(
  env: Env = process.env,
): Promise<typeof import('@cleocode/goal/status').readStatus | null> {
  const bin = resolveGoalBin(env);
  if (!bin) return null;
  const goal = await within(
    importGoalExport<typeof import('@cleocode/goal/status')>(bin, 'status', env),
    Date.now() + 15_000,
  );
  return goal?.readStatus ?? null;
}

/** The runtime's `cleo:` reads answered from core; see {@link coreCleoReads}. */
interface CoreCleoReads {
  /** Absent when `OCGOAL_CLEO_BIN` names the `cleo` to read through, as the bin does. */
  readonly cleo?: CleoReader;
  /** `unread` entries as the spawned bin words them. */
  readonly asSpawned: (unread: readonly string[]) => string[];
}

/**
 * CLEO's own reads for the runtime's `cleo:` rollup, from core instead of a
 * spawned `cleo`. Each is the function behind the CLI verb the runtime would
 * run (`show`, `list --parent`, `saga members`, `saga rollup`), loaded on
 * use, and is refused exactly when that verb exits non-zero: one missing id
 * refuses a whole `show A B`, and an empty `list` exits 100 (T15534).
 * `onStoreRead` runs before each read, the only thing here that opens a store.
 */
function coreCleoReads(
  projectRoot: string,
  env: Env,
  deadline: number,
  onStoreRead?: () => void,
): CoreCleoReads {
  const refusals = new Set<string>();
  const asSpawned = (unread: readonly string[]): string[] =>
    unread.map(
      (entry) => [...refusals].find((line) => entry.endsWith(` failed: ${line}`)) ?? entry,
    );
  if (env.OCGOAL_CLEO_BIN !== undefined) return { asSpawned };

  // The runtime wraps this message ("cleo <read> failed: …"); asSpawned unwraps it.
  const refusal = (argv: string, exit: number, reply: string): Error => {
    const line = `cleo ${argv} → exit ${exit}: ${reply}`;
    refusals.add(line);
    // @sync-invariant none:input-shape a failed CLEO read inside goal status; nothing is written
    return new Error(line);
  };
  const data = <T>(argv: string, result: EngineResult<T>): T => {
    if (result.success) return result.data;
    const { code, exitCode, message } = result.error;
    const exit = exitCode ?? (code === 'E_NOT_FOUND' ? ExitCode.NOT_FOUND : ExitCode.GENERAL_ERROR);
    // @sync-invariant none:input-shape a failed CLEO read inside goal status; nothing is written
    throw refusal(argv, exit, message.trim());
  };
  // A non-zero exit without an error is reported by the first 500 characters of its envelope.
  const envelope = async <T>(value: T, operation: string, message?: string): Promise<string> => {
    const { drainWarnings, formatSuccess, pushWarning } = await import('../output.js');
    const held = drainWarnings();
    const text = formatSuccess(value, message, operation).slice(0, 500);
    for (const warning of held ?? []) pushWarning(warning);
    return text;
  };
  // A timed-out rollup may still be unwinding. Never give the next task a fresh budget.
  const read = async <T>(argv: string, start: () => Promise<EngineResult<T>>) => {
    if (Date.now() < deadline) {
      onStoreRead?.();
      const result = await within(start(), deadline);
      if (result !== undefined) return result;
    }
    // @sync-invariant none:local-only the read missed the enclosing goal operation's deadline
    throw refusal(argv, ExitCode.GENERAL_ERROR, 'E_GOAL_RUNTIME_TIMEOUT: read deadline exceeded');
  };
  const show = async (id: string) => {
    const { taskShow } = await import('../tasks/show.js');
    return read(`show ${id}`, () => taskShow(projectRoot, id));
  };

  return {
    asSpawned,
    cleo: {
      task: async (id) => data(`show ${id}`, await show(id)).task,
      tasks: async (ids) => {
        const argv = `show ${ids.join(' ')} --full`;
        const unique = [...new Set(ids)];
        const [only] = unique;
        if (only !== undefined && unique.length === 1) return [data(argv, await show(only)).task];
        const tasks: TaskRecord[] = [];
        const notFound: Array<{ taskId: string; reason: string }> = [];
        for (const taskId of unique) {
          const result = await show(taskId);
          if (result.success) tasks.push(result.data.task);
          else notFound.push({ taskId, reason: result.error.message });
        }
        if (notFound.length === 0) return tasks;
        const reply = { tasks, count: tasks.length, requested: unique.length, notFound };
        // @sync-invariant none:input-shape a failed CLEO read inside goal status; nothing is written
        throw refusal(argv, ExitCode.GENERAL_ERROR, await envelope(reply, 'tasks.show.batch'));
      },
      children: async (parent) => {
        const argv = `list --parent ${parent} --full --limit 0`;
        const { taskList } = await import('../tasks/list.js');
        const page = data(
          argv,
          await read(argv, () => taskList(projectRoot, { parent, limit: 0 })),
        );
        if (page.tasks.length > 0) return page.tasks;
        // @sync-invariant none:input-shape an empty CLEO read inside goal status; nothing is written
        throw refusal(argv, ExitCode.NO_DATA, await envelope(page, 'tasks.list', 'No tasks found'));
      },
      sagaMembers: async (sagaId) => {
        const argv = `saga members ${sagaId}`;
        const { sagaMembers } = await import('../sagas/members.js');
        return data(argv, await read(argv, () => sagaMembers(projectRoot, { sagaId }))).members;
      },
      rollup: async (sagaId) => {
        const argv = `saga rollup ${sagaId}`;
        const { sagaRollup } = await import('../sagas/rollup.js');
        return data(argv, await read(argv, () => sagaRollup(projectRoot, { sagaId })));
      },
    },
  };
}

/** A null export permits spawning the bin. An expired budget never does. */
async function within<T>(
  work: Promise<T>,
  deadline: number,
  keepCompleted = false,
): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((done) => {
    timer = setTimeout(() => done(undefined), Math.max(1, deadline - Date.now()));
  });
  try {
    const result = await Promise.race([work, late]);
    // Discovery and nested reads must not start more work late. A tick that
    // already committed before the timer ran has an authoritative answer.
    return keepCompleted || Date.now() < deadline ? result : undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** SIGKILL everything `rootPid` started, never `rootPid` itself. */
export function killDescendants(rootPid: number): void {
  let table: string;
  try {
    table = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], {
      encoding: 'utf-8',
      timeout: 3000,
      killSignal,
    });
  } catch {
    return;
  }
  const self = { pid: process.pid, pgid: null };
  for (const pid of treePids(table, rootPid)) {
    if (pid === rootPid || !isSafeSignalTarget(pid, self)) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

/** What {@link runGoalTick} did, in the terms of a spawned `<bin> tick`. */
export interface GoalTickRun {
  /** Exit status the bin would give; `null` when the tick overran its deadline. */
  readonly status: number | null;
  /** The bytes the bin prints. */
  readonly stdout: string;
}

/**
 * Run one goal tick in this process through `@cleocode/goal/tick` (T15563),
 * with the environment a spawned `<bin> tick` gets.
 *
 * The tick stops its own checks before the deadline. If it overruns anyway,
 * `status` is `null`, the tick is still running, and the caller must exit the
 * process: its checks are killed on exit, not earlier, so the tick cannot
 * record a check killed here as a failure. A synchronous call inside the tick
 * can outlast the deadline; the harness's own hook timeout bounds that.
 *
 * @param input - the harness's Stop JSON
 * @param opts - directory the bin would run in, deadline, harness, environment
 * @returns what the tick did, or `null` when the runtime must be spawned
 */
export async function runGoalTick(
  input: string,
  opts: {
    readonly projectRoot: string;
    readonly timeoutMs: number;
    readonly provider?: string;
    readonly env?: Env;
  },
): Promise<GoalTickRun | null> {
  const deadline = Date.now() + opts.timeoutMs;
  const env = opts.env ?? process.env;
  const bin = resolveGoalBin(env);
  if (bin === null) return null;
  const goal = await within(
    importGoalExport<typeof import('@cleocode/goal/tick')>(bin, 'tick', env),
    deadline,
  );
  if (goal === undefined) return { status: null, stdout: '' };
  if (goal === null) return null;
  const projectRoot = realpathSync(opts.projectRoot);
  const { cleo } = coreCleoReads(projectRoot, env, deadline);
  const run = goal
    .tick(input, {
      projectRoot,
      env: {
        ...env,
        ...(opts.provider === undefined ? {} : { [GOAL_TICK_PROVIDER_ENV]: opts.provider }),
        CLEO_GOAL_TICK_DEADLINE_MS: String(deadline),
      },
      ...(cleo === undefined ? {} : { cleo }),
    })
    .then(
      (stdout): GoalTickRun => ({ status: 0, stdout }),
      (): GoalTickRun => ({ status: 1, stdout: '' }),
    );
  const done = await within(run, deadline, true);
  if (done !== undefined) return done;
  process.once('exit', () => killDescendants(process.pid));
  return { status: null, stdout: '' };
}

/**
 * Inspect the installed CLEO Goal runtime. Local only by default: the npm
 * lookup runs only with `checkUpdates` (no network otherwise). Never throws;
 * an unpublished package or no network leaves `latest` null.
 *
 * @param env - environment for the bin lookup and spawns (default `process.env`)
 * @param options - `checkUpdates` asks npm for the latest version
 * @returns installed path, version, npm latest and whether an update exists
 */
export function inspectGoalRuntime(
  env: Env = process.env,
  options: { readonly checkUpdates?: boolean } = {},
): GoalRuntimeHealth {
  const { bin, foreign } = locateGoalBin(env);
  const version = semver(bin === null ? null : run(bin, ['--version'], env, 2000));
  const npm = options.checkUpdates === true ? findOnPath('npm', { env }) : null;
  // A 404 (not published yet) or no network both leave `latest` null.
  const latest = semver(
    npm === null ? null : run(npm, ['view', GOAL_PACKAGE, 'version'], env, 8000),
  );
  return {
    bin,
    foreign,
    version,
    latest,
    updateAvailable: version !== null && latest !== null && version !== latest,
  };
}

/** `text` parsed as a JSON object carrying a `schemaVersion`, or `null`. */
function parseVersioned(text: string): { readonly schemaVersion?: number } | null {
  try {
    const parsed: { readonly schemaVersion?: number } | null = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** A finished `bin args`, or the same reply produced in-process. */
interface GoalReply {
  readonly status: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly stdout: string | null;
  readonly stderr?: string | null;
  readonly error?: NodeJS.ErrnoException;
}

/** Run `bin args` in `cwd` and read its JSON reply ({@link readGoalReply}). */
function runGoalJson<T>(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: Env,
  timeout: number,
  maxBuffer?: number,
): EngineResult<T> {
  // shortcut: no shell, so a Windows `.cmd` shim fails here; add shell resolution when Windows is supported.
  const r = spawnSync(bin, args, {
    cwd,
    encoding: 'utf-8',
    timeout,
    killSignal,
    env: { ...env },
    ...(maxBuffer && { maxBuffer }),
  });
  return readGoalReply<T>(r, bin, args, cwd, timeout);
}

/** First runtime that imports goals and takes them over. */
const GOAL_TRANSFER_VERSION = '0.15.0';

// A concurrent restore or a lost reply can leave a new holder on disk (T16661).
const CHECK_GOAL_TRANSFER =
  'Check the run and revision with cleo goal status --open. Before retrying, confirm the same run’s holder with cleo goal status. If another session holds it, coordinate with that session first.';

/** Longest one goal's export or import may take. */
const GOAL_TRANSFER_MS = 30_000;

/** Largest export CLEO reads: every file of one goal in base64. */
const GOAL_EXPORT_BYTES = 256 * 1024 * 1024;

/**
 * One goal as the runtime exports it, unparsed (T16589).
 *
 * @param projectRoot - Project root.
 * @param slug - The goal.
 * @param env - Environment for the bin lookup and spawn.
 * @returns The bundle, or why there is none.
 */
export function exportGoal(
  projectRoot: string,
  slug: string,
  env: Env = process.env,
): EngineResult<object> {
  const bin = resolveGoalBin(env);
  if (bin === null) return goalRuntimeMissing();
  const args = ['export', '--json', '--slug', slug];
  return runGoalJson<object>(bin, args, projectRoot, env, GOAL_TRANSFER_MS, GOAL_EXPORT_BYTES);
}

/**
 * Hand a bundle back to the runtime, which writes the goal's files itself and
 * refuses to replace a newer run (T16589). Its refusal is passed on as it is.
 *
 * @param projectRoot - Project root.
 * @param slug - The goal, for the text of a failure.
 * @param file - The bundle file.
 * @param env - Environment for the bin lookup and spawn.
 * @returns Success, or the runtime's own refusal.
 */
export function importGoal(
  projectRoot: string,
  slug: string,
  file: string,
  env: Env = process.env,
): EngineResult<null> {
  const bin = resolveGoalBin(env);
  if (bin === null) return goalRuntimeMissing();
  const r = spawnSync(bin, ['import', file], {
    cwd: projectRoot,
    encoding: 'utf-8',
    timeout: GOAL_TRANSFER_MS,
    killSignal,
    env: { ...env },
  });
  // It answers when the goal is in place, so a hang after that changes nothing.
  const answer = timedOut(r.error) ? safeParseJson<{ ok?: boolean }>(r.stdout ?? '') : null;
  if (r.status === 0 || answer?.ok) return engineSuccess(null);
  const late = timedOut(r.error) && !answer;
  // Exit 2 is the runtime's usage page: it has no import yet.
  const said =
    r.status === 2
      ? `${bin} cannot import a goal yet: it needs CLEO Goal ${GOAL_TRANSFER_VERSION} or later`
      : late
        ? `${bin} import of goal ${slug} did not answer within ${GOAL_TRANSFER_MS} ms`
        : (r.stderr || r.stdout || r.error?.message || 'no answer').trim().slice(0, 2000);
  // @sync-invariant none:local-only the runtime may have written goal files; no cleo.db write
  return engineError('E_GOAL_IMPORT_REFUSED', said, {
    exitCode: ExitCode.GENERAL_ERROR,
    fix:
      r.status === 2
        ? `The stored copy is unchanged. A runtime without "import" is too old: ${GOAL_INSTALL_COMMAND}`
        : `${late ? 'The import may have succeeded' : 'Another session may have restored the folder'}. ${CHECK_GOAL_TRANSFER}`,
  });
}

/** Said beside a goal when the runtime does not resolve. */
export const GOAL_RUNTIME_ABSENT = 'cleo-goal is not on PATH, nothing drives or stores it';

/** The runtime's answer to a take-over: the hand-over, or who holds the goal and why it stays there. */
export type GoalTakeover =
  | {
      readonly ok: true;
      readonly slug: string;
      readonly runId: string;
      readonly next: string;
      /** The owner's words, in full. */
      readonly ownerText?: string;
      readonly outcome?: string;
      readonly criteria?: readonly {
        readonly id: string;
        readonly statement: string;
        readonly status: string;
        readonly detail?: string;
        /** How it is checked. From CLEO Goal 0.15.4, whose `brief` lists no criteria. */
        readonly check?: string;
        /** The task criteria it proves, from the same version. */
        readonly proves?: readonly string[];
        /** Set when the goal can be met without it, from the same version. */
        readonly optional?: true;
      }[];
      /** The contract and the rules of work as the runtime tells them to a model. */
      readonly brief?: string;
      readonly progress?: object;
      readonly blocker?: object;
      readonly claim?: object;
      /** What will not work for the new holder, a missing or untrusted Stop hook included. */
      readonly limits?: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly reason: string;
      readonly holder?: { readonly harness: string; readonly sessionID: string };
    };

/** The runtime's own take-over command in a refusal: goal, holder and checkout. */
const TAKEOVER_COMMAND = /cleo-goal takeover (\S+)( --from \S+)?(?: --project ('.*'))?/;

/**
 * Let the calling harness session take a goal over (T16589). The runtime decides:
 * a holder seen in the last 30 minutes is replaced only when `from` names it.
 *
 * @param projectRoot - Directory the caller works in.
 * @param goalRoot - Checkout that holds the goal.
 * @param slug - The goal.
 * @param who - The session it is taken from, and the caller's own harness and session where
 *   the environment does not tell them.
 * @param retry - The `cleo goal resume` command that means this goal. It stands in a refusal
 *   for the runtime's own command, which skips the checks of the folder and the copy.
 * @param env - Environment for the bin lookup and spawn; it names the calling session.
 * @returns The runtime's hand-over, or its refusal.
 */
export function takeoverGoal(
  projectRoot: string,
  goalRoot: string,
  slug: string,
  who: { readonly from?: string; readonly harness?: string; readonly session?: string },
  retry: string,
  env: Env = process.env,
): EngineResult<Extract<GoalTakeover, { ok: true }>> {
  const bin = resolveGoalBin(env);
  if (bin === null) return goalRuntimeMissing();
  const flags = (['from', 'harness', 'session'] as const).flatMap((name) => {
    const value = who[name];
    return value ? [`--${name}`, value] : [];
  });
  const args = ['takeover', slug, '--project', goalRoot, ...flags];
  const r = spawnSync(bin, args, {
    cwd: projectRoot,
    encoding: 'utf-8',
    timeout: GOAL_TRANSFER_MS,
    killSignal,
    maxBuffer: GOAL_EXPORT_BYTES,
    env: { ...env },
  });
  const answer = safeParseJson<GoalTakeover>(r.stdout ?? '');
  // The runtime answers when the take-over is done, so a hang after that changes nothing.
  const late = timedOut(r.error);
  if ((r.status === 0 || late) && answer?.ok) return engineSuccess(answer);
  if (answer?.ok === false) {
    const { code, reason, ok: _ok, ...details } = answer;
    const said = reason.replace(
      TAKEOVER_COMMAND,
      (_all, name: string, session = '', dir?: string) =>
        dir ? `cd ${dir} && cleo goal resume ${name}${session}` : `${retry}${session}`,
    );
    const { holder } = details;
    const fix =
      code === 'E_TAKEOVER_HOLDER_LIVE' && holder
        ? `First confirm that ${holder.harness} session ${holder.sessionID} is lost: its window or process is gone. A quiet goal alone is no proof, a long turn writes nothing. Then: ${retry} --from ${holder.sessionID}`
        : code === 'E_TAKEOVER_CALLER'
          ? `Say which harness you are: ${retry}${who.from ? ` --from ${who.from}` : ''} --harness <claude|codex|kimi|antigravity>`
          : code === 'E_TAKEOVER_HOLDER_CHANGED' && who.from && holder
            ? `If ${holder.sessionID} is your own session, an earlier try took the goal over: repeat without --from: ${retry}. Otherwise ask that session first.`
            : undefined;
    // @sync-invariant none:local-only the runtime decides who drives a run; no cleo.db write
    return engineError(code, said, {
      exitCode: ExitCode.GENERAL_ERROR,
      details,
      ...(fix && { fix }),
    });
  }
  // Without an answer of its own, exit 2 is the runtime's usage page: it has no take-over yet.
  const said =
    r.status === 2
      ? `${bin} cannot take a goal over yet: it needs CLEO Goal ${GOAL_TRANSFER_VERSION} or later`
      : late
        ? `${bin} ${args.join(' ')} did not answer within ${GOAL_TRANSFER_MS} ms`
        : (r.stderr || r.error?.message || 'no answer').trim().slice(0, 2000);
  // @sync-invariant none:local-only the runtime may have changed the run; no cleo.db write
  return engineError('E_GOAL_TAKEOVER_FAILED', said, {
    exitCode: ExitCode.GENERAL_ERROR,
    fix:
      r.status === 2
        ? `Nothing was taken over. Install the current runtime: ${GOAL_INSTALL_COMMAND}`
        : `The takeover may have succeeded. ${CHECK_GOAL_TRANSFER}`,
  });
}

/**
 * Read a JSON reply per the CLEO Goal exit contract: 0 = the `T` shape, 1 =
 * {@link GoalRuntimeError}, 2 = usage error on stderr. Any `schemaVersion`
 * other than {@link GOAL_RUNTIME_SCHEMA_VERSION} is refused.
 */
function readGoalReply<T>(
  r: GoalReply,
  bin: string,
  args: readonly string[],
  cwd: string,
  timeout: number,
): EngineResult<T> {
  const command = `${bin} ${args.join(' ')}`;
  if (r.error?.code === 'ETIMEDOUT') {
    // @sync-invariant none:local-only the goal bin did not answer in time; nothing is written
    return engineError('E_GOAL_RUNTIME_TIMEOUT', `${command} did not answer within ${timeout} ms`, {
      exitCode: ExitCode.GENERAL_ERROR,
      fix: `Run ${command} in ${cwd} to see why it is slow`,
    });
  }
  const body = parseVersioned(r.stdout ?? '');
  if ((r.status === 0 || r.status === 1) && body === null) {
    const out =
      args[0] === 'status'
        ? `${Buffer.byteLength(r.stdout ?? '')} bytes, possibly truncated`
        : (r.stdout ?? '').trim().slice(0, 200);
    // @sync-invariant none:local-only the goal bin replied with non-JSON; nothing is written
    return engineError(
      'E_GOAL_RUNTIME_FAILED',
      `${command} replied with non-JSON output: ${out || '(empty)'}`,
      {
        exitCode: ExitCode.GENERAL_ERROR,
        fix: `Check ${bin} --version. Verify complete schemaVersion ${GOAL_RUNTIME_SCHEMA_VERSION} JSON from the runtime before retrying.`,
      },
    );
  }
  if (r.status === 2) {
    // @sync-invariant none:input-shape the goal bin rejected CLEO's arguments; nothing is written
    return engineError(
      'E_GOAL_RUNTIME_USAGE',
      `${command}: ${(r.stderr ?? '').trim() || 'usage error'}`,
      {
        exitCode: ExitCode.GENERAL_ERROR,
        fix: `Check ${bin} --version and verify it accepts ${args.join(' ')}.`,
      },
    );
  }
  if ((r.status === 0 || r.status === 1) && body?.schemaVersion !== GOAL_RUNTIME_SCHEMA_VERSION) {
    // @sync-invariant none:local-only the goal bin speaks an unknown schema; nothing is written
    return engineError(
      'E_GOAL_RUNTIME_SCHEMA',
      `${command} replied with schemaVersion ${String(body?.schemaVersion)}; this CLEO understands ${GOAL_RUNTIME_SCHEMA_VERSION}`,
      {
        exitCode: ExitCode.DEPENDENCY_ERROR,
        fix: `Check ${bin} --version and select a project-compatible runtime providing schemaVersion ${GOAL_RUNTIME_SCHEMA_VERSION}.`,
      },
    );
  }
  if (r.status === 0) return engineSuccess(body as T);
  const reason =
    r.status === 1
      ? (body as GoalRuntimeError).error
      : (r.error?.message ?? `exit ${String(r.status ?? r.signal)}`);
  // @sync-invariant none:local-only the goal bin failed on this machine; no cleo.db write
  return engineError('E_GOAL_RUNTIME_FAILED', `${command} failed: ${reason}`, {
    exitCode: ExitCode.GENERAL_ERROR,
    fix: `Run ${command} in ${cwd} to see the full error`,
  });
}

/** A missing executable may be a PATH issue even with a compatible runtime installed. */
export function goalRuntimeMissing<T>(): EngineResult<T> {
  // @sync-invariant none:local-only the goal bin is absent on this machine; nothing is written
  return engineError(
    'E_GOAL_RUNTIME_MISSING',
    `CLEO Goal is not installed: neither ${GOAL_BINS.join(' nor ')} is on PATH`,
    {
      exitCode: ExitCode.DEPENDENCY_ERROR,
      fix: `Put a project-approved ${GOAL_PACKAGE} release on PATH and check cleo-goal --version.`,
    },
  );
}

/** What `<bin> status --json <slug>` answers, in-process when the runtime exports it. */
async function probeGoalState(
  bin: string,
  projectRoot: string,
  slug: string,
): Promise<Pick<GoalReply, 'status' | 'stdout'>> {
  const { env } = process;
  const deadline = Date.now() + 15_000;
  const goal = await within(
    importGoalExport<typeof import('@cleocode/goal/status')>(bin, 'status', env),
    deadline,
  );
  if (goal === undefined) return { status: null, stdout: '' };
  if (goal === null) {
    return spawnSync(bin, ['status', '--json', slug], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: Math.max(1, deadline - Date.now()),
      killSignal,
    });
  }
  const read = goal.readStatus(realpathSync(projectRoot), { slug, env }).then(
    (state) => ({ status: 0, stdout: JSON.stringify(state) }),
    (err) => ({
      status: 1,
      stdout: JSON.stringify({
        ok: false,
        code: err instanceof goal.GoalStateError ? err.code : 'E_INTERNAL',
        reason: err instanceof Error ? err.message : String(err),
      }),
    }),
  );
  return (await within(read, deadline)) ?? { status: null, stdout: '' };
}

/**
 * Resolve a runtime with the JSON start protocol (open-goal 0.13.3). The
 * read-only per-slug `status --json <slug>` (open-goal.status/v1: slug and
 * state live|finished|missing) shipped with it. Older bins ignore extra arguments, so
 * probing a real start with --json could launch an unreviewable run. The status
 * is read in-process when the runtime exports it (T15534), else from the bin.
 */
export async function resolveGoalStartBin(
  projectRoot: string,
  slug: string,
): Promise<EngineResult<string>> {
  const bin = resolveGoalBin();
  if (bin === null) return goalRuntimeMissing();
  const probe = await probeGoalState(bin, projectRoot, slug);
  const state = safeParseJson<JsonLike>(probe.stdout);
  if (
    state &&
    typeof state === 'object' &&
    !Array.isArray(state) &&
    state.ok === false &&
    typeof state.code === 'string' &&
    typeof state.reason === 'string'
  ) {
    // The slug reached a current bin, which could not read this goal (E_STATE_CORRUPT, E_INTERNAL).
    // @sync-invariant none:local-only the external runtime refused a read-only probe
    return engineError(state.code, state.reason, {
      exitCode: ExitCode.GENERAL_ERROR,
      fix: `Repair the run record ocg status --json ${slug} reports, then retry.`,
    });
  }
  if (
    probe.status === 0 &&
    state &&
    typeof state === 'object' &&
    !Array.isArray(state) &&
    state.schema === 'open-goal.status/v1' &&
    state.slug === slug &&
    (state.state === 'live' || state.state === 'finished' || state.state === 'missing')
  ) {
    return engineSuccess(bin);
  }
  // @sync-invariant none:local-only a read-only probe could not establish JSON start support
  return engineError('E_GOAL_RUNTIME_SCHEMA', 'Could not verify open-goal JSON start support.', {
    exitCode: ExitCode.DEPENDENCY_ERROR,
    fix: `Check ${bin} --version. Upgrade open-goal to a project-compatible release (0.13.3 or later) and check ocg status --json ${slug}`,
  });
}

// T438 adds the full named read. The older readStatus({ slug }) returns no criteria.
type StatusApi = typeof import('@cleocode/goal/status') & {
  readStatusForGoal?: (
    root: string,
    slug: string,
    opts: Omit<ReadStatusOptions, 'slug'>,
  ) => Promise<import('@cleocode/goal/status').GoalRuntimeStatus>;
};

/**
 * Read the live goal as `cleo-goal status --json` reports it, in-process when
 * the installed runtime exports `@cleocode/goal/status` (T15534), else by
 * running the bin. A project with no goal is a success with `status: 'none'`.
 * For a served connection it never runs a program: it is refused instead (T16332).
 *
 * @param projectRoot - absolute project root (the bin's cwd)
 * @param env - environment for the bin lookup and the read (default `process.env`)
 * @param timeoutMs - deadline for the read (default 15 s; `cleo doctor` passes 2 s)
 * @param onStoreRead - told when the goal's `cleo:` block needs the task store
 * @param slug - A task's own goal, independent of the most recent run (T16691).
 * @returns the status shape, or a failure (`E_GOAL_RUNTIME_MISSING`,
 *   `E_GOAL_RUNTIME_SCHEMA`, `E_GOAL_RUNTIME_USAGE`, `E_GOAL_RUNTIME_TIMEOUT`,
 *   `E_GOAL_RUNTIME_FAILED`)
 */
export async function readGoalStatus(
  projectRoot: string,
  env: Env = process.env,
  timeoutMs = 15_000,
  onStoreRead?: () => void,
  slug?: string,
): Promise<EngineResult<GoalRuntimeStatus>> {
  const deadline = Date.now() + timeoutMs;
  const bin = resolveGoalBin(env);
  if (bin === null) return goalRuntimeMissing();
  const args = slug ? ['status', '--json', '--full', slug] : ['status', '--json'];
  const timedOut: GoalReply = {
    status: null,
    stdout: null,
    error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
  };
  const goal = await within(importGoalExport<StatusApi>(bin, 'status', env), deadline);
  if (goal === undefined) return readGoalReply(timedOut, bin, args, projectRoot, timeoutMs);
  if (isServingConnection() && (goal === null || env.OCGOAL_CLEO_BIN !== undefined)) {
    // A program started here gets the host's environment, so its cleo reads would run as the host's session.
    // @sync-invariant none:local-only a hosted read never starts the goal bin or another cleo; nothing is written
    return engineError('E_GOAL_RUNTIME_FAILED', 'A host reads goals only in its own process', {
      exitCode: ExitCode.DEPENDENCY_ERROR,
      fix: `On the host, install ${GOAL_PACKAGE}@latest and unset OCGOAL_CLEO_BIN`,
    });
  }
  if (goal === null) {
    return runGoalJson<GoalRuntimeStatus>(
      bin,
      args,
      projectRoot,
      env,
      Math.max(1, deadline - Date.now()),
    );
  }
  // The reply goes through the bin's own JSON contract, so both paths answer and fail alike.
  const root = realpathSync(projectRoot);
  const { cleo, asSpawned } = coreCleoReads(root, env, deadline, onStoreRead);
  const options = { env, ...(cleo === undefined ? {} : { cleo }) };
  const selected = async () => {
    if (slug && goal.readStatusForGoal) {
      const status = await goal.readStatusForGoal(root, slug, options);
      if (status.goal !== null && status.goal !== slug) {
        // @sync-invariant none:local-only the installed reader returned another goal, no write
        throw Error('Unexpected goal in named status');
      }
      return status;
    }
    const status = await goal.readStatus(root, options);
    if (slug && status.goal !== slug) {
      const row = await goal.readStatus(root, { slug, env });
      if (row.state === 'live') return null;
    }
    return status;
  };
  const read = selected().then(
    (status): GoalReply | null => {
      if (!status) return null;
      const rollup = status.cleo && { ...status.cleo, unread: asSpawned(status.cleo.unread) };
      return { status: 0, stdout: JSON.stringify(rollup ? { ...status, cleo: rollup } : status) };
    },
    (err): GoalReply => ({
      status: 1,
      stdout: JSON.stringify({
        schemaVersion: GOAL_RUNTIME_SCHEMA_VERSION,
        error: err instanceof Error ? err.message : String(err),
      }),
    }),
  );
  const reply = await within(read, deadline);
  if (reply === null) {
    // @sync-invariant none:local-only the installed runtime cannot read this live run in full
    return engineError(
      'E_GOAL_RUNTIME_FAILED',
      `Goal ${slug} is live but its full status is unknown`,
      {
        exitCode: ExitCode.DEPENDENCY_ERROR,
        fix: 'Upgrade CLEO Goal to 0.16.1 or later. For a list now, use cleo goal status --open.',
      },
    );
  }
  return readGoalReply<GoalRuntimeStatus>(reply ?? timedOut, bin, args, projectRoot, timeoutMs);
}

/** Turn evidence from a per-goal read, shared by the project list and local status. */
export function recordedTurns(state: GoalStateJson): GoalTurns {
  const wait = state.holds.find((hold) => hold.kind === 'wait');
  return knownGoalTurns(
    {
      lastTurnAt: state.lastTick?.at ?? null,
      boundAt: state.bound?.at ?? null,
      sessionId: state.bound?.sessionID ?? null,
      waitUntil: wait?.until ?? null,
    },
    state.bound?.seen === true,
  );
}

/** One run's recorded turns, through the runtime's per-goal status. */
async function turnsOf(
  api: typeof import('@cleocode/goal/status'),
  root: string,
  slug: string,
  runId: string | null,
  env: Env,
): Promise<GoalTurns> {
  try {
    const state = await api.readStatus(root, { slug, env });
    return state.runId === runId ? recordedTurns(state) : NO_TURNS;
  } catch {
    return NO_TURNS;
  }
}

/**
 * When a run last took a turn (T16503). Read-only and in-process: a runtime
 * without the per-goal export, or a run it cannot read, answers {@link NO_TURNS}.
 *
 * @param projectRoot - Project root.
 * @param slug - The goal.
 * @param runId - The run whose turns count; another run of the goal answers none.
 * @param env - Environment for the bin lookup and the read.
 * @param timeoutMs - Deadline for the read.
 * @returns The recorded turns.
 */
export async function readGoalTurns(
  projectRoot: string,
  slug: string,
  runId: string | null,
  env: Env = process.env,
  timeoutMs = 2_000,
): Promise<GoalTurns> {
  const deadline = Date.now() + timeoutMs;
  const bin = resolveGoalBin(env);
  if (bin === null) return NO_TURNS;
  const api = await within(
    importGoalExport<typeof import('@cleocode/goal/status')>(bin, 'status', env),
    deadline,
  );
  if (!api) return NO_TURNS;
  const read = turnsOf(api, realpathSync(projectRoot), slug, runId, env);
  return (await within(read, deadline)) ?? NO_TURNS;
}

/**
 * Project evidence for briefing and resume (T15374). An open goal comes from its own
 * files or the stored copy, so it shows whatever runtime is installed (T16589). Without
 * one, use the installed runtime's read-only selector for the last run. Never tick,
 * spawn the fallback bin or recursively query CLEO for linked task rollups.
 */
export async function readResumeGoal(
  projectRoot: string,
  env: Env = process.env,
): Promise<ResumeGoal> {
  const read = 'cleo goal status';
  const unavailable = { status: 'unknown', read } as const;
  try {
    const { currentGoal } = await import('./current.js');
    const open = await currentGoal(realpathSync(projectRoot), env);
    if (open) return open;
    const bin = resolveGoalBin(env);
    if (!bin) return { ...unavailable, state: GOAL_RUNTIME_ABSENT };
    const deadline = Date.now() + 500;
    const api = await within(
      importGoalExport<typeof import('@cleocode/goal/status')>(bin, 'status', env),
      deadline,
    );
    if (!api) return unavailable;
    const skip = () => undefined;
    const run = await within(
      api.readStatus(realpathSync(projectRoot), {
        env,
        cleo: { task: skip, tasks: skip, children: skip, sagaMembers: skip, rollup: skip },
      }),
      deadline,
    );
    if (run?.schemaVersion !== GOAL_RUNTIME_SCHEMA_VERSION) return unavailable;
    const { status, goal, runId, proven, total, criteria, updatedAt } = run;
    if (status === 'none') return goal === null && runId === null ? { status } : unavailable;
    if (
      typeof goal !== 'string' ||
      !goal ||
      typeof runId !== 'string' ||
      !runId ||
      !GOAL_RUN_STATES.includes(status) ||
      !Number.isSafeInteger(updatedAt) ||
      !Array.isArray(criteria) ||
      criteria.length !== total ||
      criteria.some(
        (row) =>
          typeof row.id !== 'string' ||
          !row.id ||
          typeof row.status !== 'string' ||
          !row.status ||
          typeof row.statement !== 'string',
      ) ||
      criteria.filter((row) => row.status === 'pass').length !== proven
    )
      return unavailable;
    const counts = Object.create(null) as Record<string, number>;
    const byCriterion = Object.create(null) as Record<string, string>;
    let minBytes = 0;
    for (const row of criteria) {
      if (Object.hasOwn(byCriterion, row.id)) return unavailable;
      byCriterion[row.id] = row.status;
      minBytes += row.id.length + row.status.length;
      counts[row.status] = (counts[row.status] ?? 0) + 1;
    }
    const finished = ['complete', 'failed', 'aborted', 'superseded'].includes(status);
    const first = !finished && criteria.find((row) => row.status !== 'pass');
    const turns = isGoalMoving(status)
      ? await within(turnsOf(api, realpathSync(projectRoot), goal, runId, env), deadline)
      : undefined;
    const stalledSince = turns
      ? goalStalledSince(status, knownGoalTurns(turns, run.bound?.seen === true))
      : null;
    const summary: ResumeGoal = {
      status,
      selection: finished ? 'latest-finished' : 'latest-live',
      goal,
      runId,
      proven,
      total,
      counts,
      updatedAt,
      ...(stalledSince !== null && { stalledSince }),
      read,
      ...(first && { next: { id: first.id, status: first.status } }),
    };
    // Drop an oversized statement whole. Never cut an identifier or an instruction.
    const fits = () => Buffer.byteLength(JSON.stringify(summary)) <= RESUME_GOAL_BYTES;
    if (!fits()) delete summary.selection;
    if (!fits()) delete summary.stalledSince;
    if (!fits()) return unavailable;
    if (first && summary.next && first.statement.length <= RESUME_GOAL_BYTES) {
      summary.next.statement = first.statement;
      if (!fits()) delete summary.next.statement;
    }
    // Keep the instruction first. A prefix of the criteria would hide unproven work.
    if (total > 0 && minBytes < RESUME_GOAL_BYTES) {
      summary.byCriterion = byCriterion;
      if (!fits()) delete summary.byCriterion;
    }
    return summary;
  } catch {
    return unavailable;
  }
}

/** Result of {@link installGoalForHarness}. */
export interface GoalInstallResult {
  /** The harness registered. */
  readonly harness: GoalHarness;
  /** The CLEO Goal bin used. */
  readonly bin: string;
  /** `opencode`: the `cleo-goal install --project --json` reply. */
  readonly goal?: GoalRuntimeInstall;
  /** Stop dispatcher outcome for Claude Code, Codex, Kimi or Antigravity. */
  readonly delivery?: HeavyHookDeliveryOutcome | HeavyHookDeliveryOutcome<'antigravity'>;
  /** What must still happen before the harness runs, or keeps, the hook. */
  readonly notice?: string;
  /** Launch Kimi with the project's isolated config and session history. */
  readonly launch?: string;
}

/**
 * Register CLEO Goal with one harness for this project. `cleo goal start` calls
 * this itself (T15908); `cleo goal install` repairs a registration. Writes only
 * project-level config, never `~/.claude` or `~/.config`; Codex's Stop
 * dispatcher goes to its user-global `$CODEX_HOME/hooks.json`, where Codex
 * trusts it once per machine (T14999).
 *
 * - `opencode`: runs `cleo-goal install --project --json` in the project
 *   (`--dry-run` passes through: the bin reports the planned action, writes nothing).
 * - `claude` / `codex`: installs only the Stop dispatcher (`cleo hook
 *   stop`, T13796), which runs the goal tick, whatever the heavy-command mode;
 *   no separate Stop hook and no `PreToolUse` hook.
 * - `kimi`: install Stop in an isolated project home and return the launch command.
 * - `antigravity`: install Stop in the project's `.agents/hooks.json`.
 * - `hermes`: `E_NOT_IMPLEMENTED` until the pilot (T13822).
 *
 * @param projectRoot - absolute project root
 * @param harness - harness to register with
 * @param env - environment for the bin lookup and spawn (default `process.env`)
 * @param options - `dryRun` previews without writing (opencode only, T13869)
 * @returns the registration result, or a failure with a remedy
 */
export async function installGoalForHarness(
  projectRoot: string,
  harness: string,
  env: Env = process.env,
  options: { readonly dryRun?: boolean } = {},
): Promise<EngineResult<GoalInstallResult>> {
  if (!(GOAL_HARNESSES as readonly string[]).includes(harness)) {
    // @sync-invariant none:input-shape unknown --harness value; nothing is written
    return engineError('E_VALIDATION', `Unknown harness '${harness}'`, {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: `Use --harness ${GOAL_HARNESSES.join('|')}`,
    });
  }
  const h = harness as GoalHarness;
  if (h === 'hermes') {
    // @sync-invariant none:input-shape harness not supported yet; nothing is written
    return engineError(
      'E_NOT_IMPLEMENTED',
      `cleo goal install --harness ${h} is not implemented yet; harness pilots are tracked in T13822`,
      { exitCode: ExitCode.GENERAL_ERROR, fix: 'cleo show T13822' },
    );
  }
  if (options.dryRun === true && h !== 'opencode') {
    // @sync-invariant none:input-shape --dry-run is opencode-only; nothing is written
    return engineError('E_VALIDATION', `--dry-run is supported for --harness opencode only`, {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: `Run cleo goal install --harness ${h} without --dry-run`,
    });
  }
  const bin = resolveGoalBin(env);
  if (bin === null) return goalRuntimeMissing();
  if (h === 'opencode') {
    const installed = runGoalJson<GoalRuntimeInstall>(
      bin,
      ['install', '--project', '--json', ...(options.dryRun === true ? ['--dry-run'] : [])],
      projectRoot,
      env,
      60_000,
    );
    if (installed.success) return engineSuccess({ harness: h, bin, goal: installed.data });
    // @sync-invariant none:local-only the goal bin failed writing project config; no cleo.db write
    return engineError('E_GOAL_INSTALL_FAILED', installed.error.message, {
      exitCode: installed.error.exitCode ?? ExitCode.GENERAL_ERROR,
      fix:
        installed.error.fix ??
        'Repair .opencode/opencode.json, then run cleo goal install --harness opencode',
    });
  }
  const { loadHeavyHookDelivery } = await import('../resources/heavy-command-hook-delivery.js');
  const api = await loadHeavyHookDelivery();
  const delivery =
    h === 'antigravity'
      ? await api.syncProjectAntigravityStop?.(projectRoot)
      : h === 'kimi'
        ? api.syncProjectKimiStop?.(projectRoot)
        : await api.syncProjectStopDispatch?.(
            projectRoot,
            h === 'claude' ? 'claude-code' : 'codex',
          );
  if (delivery === undefined) {
    // @sync-invariant none:local-only the installed adapters package predates Stop-only delivery; nothing is written
    return engineError(
      'E_GOAL_INSTALL_FAILED',
      '@cleocode/adapters is too old to install the Stop dispatcher alone',
      {
        exitCode: ExitCode.DEPENDENCY_ERROR,
        fix: 'npm i -g @cleocode/cleo@latest',
      },
    );
  }
  if (
    delivery.status === 'failed' ||
    delivery.status === 'needs-consent' ||
    delivery.status === 'skipped'
  ) {
    // @sync-invariant none:local-only the project hook file could not be written; no cleo.db write
    return engineError(
      'E_GOAL_INSTALL_FAILED',
      `Stop dispatcher not installed in ${delivery.target}: ${delivery.reason ?? delivery.status}`,
      {
        exitCode: ExitCode.GENERAL_ERROR,
        details: delivery,
        fix:
          delivery.remedy ?? `Repair ${delivery.target}, then run cleo goal install --harness ${h}`,
      },
    );
  }
  const launch =
    h === 'kimi'
      ? { launch: joinCommandLine(['env', `KIMI_CODE_HOME=${dirname(delivery.target)}`, 'kimi']) }
      : {};
  const notice =
    h === 'codex'
      ? [
          ...(delivery.status !== 'unchanged' || inspectStopHook(delivery.target, h) === 'untrusted'
            ? [CODEX_TRUST_STEP]
            : []),
          codexCopyWarning(delivery.target) ?? '',
        ]
          .join(' ')
          .trim()
      : '';
  return engineSuccess({
    harness: h,
    bin,
    delivery,
    ...(notice ? { notice } : {}),
    ...launch,
  });
}
