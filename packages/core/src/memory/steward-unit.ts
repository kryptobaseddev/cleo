/**
 * Steward scheduler unit: the per-machine OS job that runs `cleo maintain`
 * (D11255 deliverable 2, scheduler slice).
 *
 * `cleo init` and `cleo upgrade` call {@link ensureStewardUnit}, which renders
 * the unit with the ABSOLUTE node binary and CLI entry of the running CLI and
 * writes it only when it differs from what is on disk, so a node switch (nvm,
 * fnm) or a moved global install is re-pinned on the next init or upgrade
 * instead of failing silently through PATH:
 *
 * - macOS: a LaunchAgent (`~/Library/LaunchAgents/io.cleocode.maintain.plist`)
 *   with `StartInterval`, bootstrapped into `gui/<uid>`;
 * - Linux (and WSL): a systemd user service plus timer
 *   (`~/.config/systemd/user/cleo-maintain.{service,timer}`), `Persistent=true`
 *   so a run missed while the machine slept runs at the next boot;
 * - Windows: no unit is written; the result carries the Task Scheduler steps
 *   ({@link windowsTaskSchedulerSteps}).
 *
 * Every outcome is written to a machine record ({@link readStewardUnitRecord})
 * so a machine without a working unit is reported by `cleo briefing`
 * ({@link stewardUnitBriefingLine}) instead of being skipped silently.
 * {@link uninstallStewardUnit} removes the unit and records the opt-out, which
 * later inits and upgrades respect until `cleo maintain --install-unit`.
 *
 * The unit only ever runs `cleo maintain`; no CLI lifecycle event runs
 * consolidation.
 *
 * Safe by structure, not by environment sniffing ({@link installRefusal}): the
 * unit is installed or re-pinned only when the running CLI's package sits
 * under a known global package root (npm, pnpm, the node prefix, Volta),
 * outside the CLEO worktrees dir and any CLEO source checkout, `HOME` is the
 * user's real home, and the CLEO data dir is the default one. A test that spawns
 * a worktree build, a sandbox `HOME`, or a sandbox `CLEO_HOME` under the real
 * `HOME` (T15926) never reaches launchctl or systemctl.
 *
 * @task T14750
 * @epic T14723
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { getCleoHome, getCleoStateDir, getDefaultCleoHome } from '@cleocode/paths';
import { hostBootMs } from '../store/pid-alive.js';

/** launchd label of the steward agent. */
export const STEWARD_LAUNCHD_LABEL = 'io.cleocode.maintain';

/** systemd unit name (without suffix) of the steward service and timer. */
export const STEWARD_SYSTEMD_UNIT = 'cleo-maintain';

/** Seconds between steward runs: every six hours. */
export const STEWARD_INTERVAL_SECONDS = 6 * 60 * 60;

/** A unit whose newest pass is older than this is reported: four missed runs. */
export const STEWARD_SILENT_MS = 4 * STEWARD_INTERVAL_SECONDS * 1000;

/** A pass still unfinished after this long was killed or hangs; its budget is minutes. */
export const STEWARD_STUCK_MS = 60 * 60 * 1000;

/** Most bytes `maintain.log` may hold before it is rotated to `maintain.log.1`. */
export const STEWARD_LOG_MAX_BYTES = 5 * 1024 * 1024;

/** Env var that skips unit installation (containers, scripted installs); the skip is reported. */
export const STEWARD_UNIT_DISABLE_ENV = 'CLEO_STEWARD_UNIT_DISABLE';

/**
 * Extra off switches on top of {@link installRefusal}: the explicit
 * {@link STEWARD_UNIT_DISABLE_ENV}, a CI job (`CI=true`) and a test run
 * (`VITEST`). Returns why installation is skipped, or null.
 */
function skipReason(env: NodeJS.ProcessEnv): string | null {
  if (env[STEWARD_UNIT_DISABLE_ENV] === '1') return `${STEWARD_UNIT_DISABLE_ENV}=1`;
  if (env.VITEST) return 'test run (VITEST)';
  if (env.CI === 'true' || env.CI === '1') return 'CI job (CI=true)';
  return null;
}

/**
 * Outcome of one install, re-pin or uninstall.
 *
 * - `installed`: the unit was written for the first time and loaded.
 * - `repinned`: an existing unit's content (paths) changed and was rewritten and reloaded.
 * - `unchanged`: the unit on disk already pins these paths and is loaded.
 * - `opted-out`: the owner uninstalled the unit; init and upgrade leave it off.
 * - `skipped`: not a global install, a sandbox `HOME`, a CI job, a test run or
 *   {@link STEWARD_UNIT_DISABLE_ENV}; no unit touched, the refusal recorded
 *   ({@link readStewardUnitRefusal}).
 * - `unsupported`: no unit can be installed on this platform (Windows: manual steps).
 * - `failed`: the unit file was written (or not) but could not be loaded.
 * - `uninstalled`: the unit was removed.
 */
export type StewardUnitStatus =
  | 'installed'
  | 'repinned'
  | 'unchanged'
  | 'opted-out'
  | 'skipped'
  | 'unsupported'
  | 'failed'
  | 'uninstalled';

/** Result of {@link ensureStewardUnit} and {@link uninstallStewardUnit}. */
export interface StewardUnitResult {
  /** What happened. */
  status: StewardUnitStatus;
  /** `process.platform` the unit was resolved for. */
  platform: NodeJS.Platform;
  /** Unit files written, kept or removed. */
  files: string[];
  /** Absolute node binary pinned in the unit. */
  nodePath: string;
  /** Absolute CLI entry pinned in the unit. */
  cliPath: string;
  /** Why the unit is not running, when it is not. */
  reason?: string;
  /** Steps the owner must take by hand (Windows, or a failed load). */
  instructions?: string[];
}

/** The machine record of the last unit outcome, read by the briefing. */
export interface StewardUnitRecord extends StewardUnitResult {
  /** ISO time the outcome was recorded. */
  recordedAt: string;
  /** ISO time the current unit was first loaded; absent in records older than T15926. */
  installedAt?: string;
}

/** Result of running an OS tool. */
export interface StewardRunResult {
  /** Exit status was 0. */
  ok: boolean;
  /** Combined stdout and stderr, trimmed. */
  output: string;
}

/**
 * Everything the installer touches, injectable so tests render and install
 * into temporary directories and never touch the real user agent dirs.
 */
export interface StewardUnitEnv {
  /** Target platform. */
  platform: NodeJS.Platform;
  /** Absolute node binary to pin. */
  nodePath: string;
  /** Absolute CLI entry to pin. */
  cliPath: string;
  /** `HOME` the CLI runs with. */
  homeDir: string;
  /** The user's home from the password database, independent of `HOME`. */
  realHomeDir: string;
  /** CLEO data dir the CLI runs with; follows `CLEO_HOME`. */
  cleoHomeDir: string;
  /** CLEO data dir without a `CLEO_HOME` override: the one a scheduled run uses. */
  defaultCleoHomeDir: string;
  /** Global package roots (`npm root -g`, `pnpm root -g`, the node prefix, Volta); a CLI must sit under one. */
  globalRoots: () => string[];
  /** CLEO worktrees dir; a CLI inside it is never pinned. */
  worktreesDir: string;
  /** Directory of LaunchAgents (macOS). */
  launchAgentsDir: string;
  /** systemd user unit directory (Linux). */
  systemdUserDir: string;
  /** Directory holding the machine record and the steward log. */
  stateDir: string;
  /** Numeric uid for `launchctl bootstrap gui/<uid>`; null when unknown. */
  uid: number | null;
  /** Runs an OS tool without a shell. */
  run: (bin: string, args: string[]) => StewardRunResult;
  /** Blocks for the given milliseconds (waiting for launchd to drop a label). */
  sleep: (ms: number) => void;
  /** Environment read for {@link STEWARD_UNIT_DISABLE_ENV}. */
  env: NodeJS.ProcessEnv;
}

/** Longest an OS tool (`npm`, `pnpm`, `launchctl`, `systemctl`) may run before it is killed. */
export const STEWARD_TOOL_TIMEOUT_MS = 10_000;

/**
 * Run a binary with an argument list, never through a shell, killed after
 * `timeoutMs`. A shim that hangs (a corepack or mise shim downloading a
 * package manager) fails the probe instead of blocking `cleo init`.
 *
 * @param bin - Binary name or path.
 * @param args - Arguments.
 * @param timeoutMs - Kill the tool after this long (default {@link STEWARD_TOOL_TIMEOUT_MS}).
 * @returns `ok: false` on a non-zero exit, a spawn error or a timeout.
 */
export function runStewardTool(
  bin: string,
  args: string[],
  timeoutMs = STEWARD_TOOL_TIMEOUT_MS,
): StewardRunResult {
  try {
    const out = execFileSync(bin, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });
    return { ok: true, output: out.trim() };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string; code?: string };
    if (e.code === 'ETIMEDOUT') {
      return { ok: false, output: `${bin} ${args.join(' ')} timed out after ${timeoutMs} ms` };
    }
    return { ok: false, output: `${e.stdout ?? ''}${e.stderr ?? ''}`.trim() || (e.message ?? '') };
  }
}

/** {@link runStewardTool} with the default timeout. */
function runBin(bin: string, args: string[]): StewardRunResult {
  return runStewardTool(bin, args);
}

/** Block the thread for `ms` milliseconds. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Whether `child` is `parent` or inside it. */
function isInside(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** The package dir of a CLI entry: `<pkg>/bin/cleo.js` gives `<pkg>`. */
function cliPackageDir(cliPath: string): string {
  const dir = dirname(resolve(cliPath));
  return basename(dir) === 'bin' ? dirname(dir) : dir;
}

/**
 * The CLEO source checkout (a workspace whose `packages/cleo/package.json`
 * exists) that contains `dir`, or null. A `.git` alone proves nothing: the
 * Homebrew prefix `/opt/homebrew` and a dotfiles `~` are git repositories.
 */
function cleoCheckoutAncestor(dir: string): string | null {
  let cur = dirname(resolve(dir));
  for (;;) {
    if (existsSync(join(cur, 'packages', 'cleo', 'package.json'))) return cur;
    const up = dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

/** Real path of `p`, or `p` itself when it does not resolve. */
function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * The global package roots a CLEO global install can live under: `npm root -g`,
 * `pnpm root -g` (its `.pnpm` virtual store sits inside), the running node's
 * own prefix (`<prefix>/lib/node_modules`: Homebrew, nvm, mise, fnm) and the
 * Volta package image dir.
 *
 * @param nodePath - Absolute node binary.
 * @param run - Runs `npm` and `pnpm`; a failure just drops that root.
 * @param env - Environment read for `VOLTA_HOME`.
 * @param home - User home, for the default Volta dir.
 * @returns Absolute, real paths of the roots that exist.
 */
export function defaultGlobalRoots(
  nodePath: string,
  run: (bin: string, args: string[]) => StewardRunResult,
  env: NodeJS.ProcessEnv,
  home: string,
): string[] {
  const roots: string[] = [];
  for (const bin of ['npm', 'pnpm']) {
    const out = run(bin, ['root', '-g']);
    const line = out.ok ? (out.output.split('\n').pop() ?? '').trim() : '';
    if (isAbsolute(line)) roots.push(line);
  }
  const prefix = dirname(dirname(nodePath));
  roots.push(
    process.platform === 'win32'
      ? join(dirname(nodePath), 'node_modules')
      : join(prefix, 'lib', 'node_modules'),
  );
  const volta =
    env.VOLTA_HOME && isAbsolute(env.VOLTA_HOME) ? env.VOLTA_HOME : join(home, '.volta');
  roots.push(join(volta, 'tools', 'image', 'packages'));
  return roots.filter((r) => existsSync(r)).map(realOrSelf);
}

/** Whether `dir` is in the OS temporary directory. */
function inTempDir(dir: string): boolean {
  return isInside(dir, tmpdir());
}

/** XDG base dirs that place CLEO's data and state on Linux, and their defaults under `HOME`. */
const XDG_DIRS = [
  ['XDG_DATA_HOME', '.local/share'],
  ['XDG_STATE_HOME', '.local/state'],
] as const;

/**
 * Why `HOME` or the CLEO data dir is a sandbox, or null.
 *
 * The unit is per user, not per CLEO home: a sandbox `CLEO_HOME` under the real
 * `HOME` once replaced the owner's unit with one logging into the sandbox
 * (T15926). A scheduled run gets no `CLEO_HOME`, so a unit installed under an
 * override would maintain a different home than the one that installed it.
 *
 * @param env - The environment to check.
 * @returns The refusal reason, or null.
 */
export function homeRefusal(
  env: Pick<
    StewardUnitEnv,
    'homeDir' | 'realHomeDir' | 'cleoHomeDir' | 'defaultCleoHomeDir' | 'env' | 'platform'
  >,
): string | null {
  if (resolve(env.homeDir) !== resolve(env.realHomeDir) || inTempDir(env.homeDir)) {
    return `HOME (${env.homeDir}) is not the user's home (${env.realHomeDir})`;
  }
  if (realOrSelf(resolve(env.cleoHomeDir)) !== realOrSelf(resolve(env.defaultCleoHomeDir))) {
    return `the CLEO home (${env.cleoHomeDir}) is not the default one (${env.defaultCleoHomeDir}) a scheduled run uses`;
  }
  if (env.platform === 'linux') {
    // The unit logs to the state dir, and both dirs are the ones the pass uses.
    for (const [name, fallback] of XDG_DIRS) {
      const dir = env.env[name];
      const standard = join(env.homeDir, fallback);
      if (dir && realOrSelf(resolve(dir)) !== realOrSelf(standard))
        return `${name} (${dir}) is not the default (${standard}) a scheduled run uses`;
    }
    const config = env.env['XDG_CONFIG_HOME'];
    if (config && inTempDir(config)) return `XDG_CONFIG_HOME (${config}) is a temporary directory`;
  }
  return null;
}

/**
 * Why the running CLI is a development build (inside the CLEO worktrees dir
 * or a CLEO source checkout), or null. Spawns nothing.
 *
 * @param env - The environment to check.
 * @returns The refusal reason, or null.
 */
export function devCliRefusal(
  env: Pick<StewardUnitEnv, 'cliPath' | 'worktreesDir'>,
): string | null {
  const pkg = cliPackageDir(env.cliPath);
  if (isInside(pkg, env.worktreesDir)) return `the CLI (${env.cliPath}) runs from a CLEO worktree`;
  const checkout = cleoCheckoutAncestor(pkg);
  if (checkout !== null) {
    return `the CLI (${env.cliPath}) runs from the CLEO source checkout ${checkout}`;
  }
  return null;
}

/**
 * Why the running CLI is not a real global install, or null when it is: its
 * package dir must sit under one of the global roots
 * ({@link defaultGlobalRoots}) and outside the CLEO worktrees dir and any
 * CLEO source checkout. A `.git` above the install is ignored.
 *
 * @param env - The environment to check.
 * @returns The refusal reason, or null.
 */
export function cliRefusal(
  env: Pick<StewardUnitEnv, 'cliPath' | 'worktreesDir' | 'globalRoots'>,
): string | null {
  const dev = devCliRefusal(env);
  if (dev !== null) return dev;
  const pkg = cliPackageDir(env.cliPath);
  const roots = env.globalRoots();
  if (!roots.some((root) => isInside(pkg, root))) {
    return `the CLI (${env.cliPath}) is not under a global package root (${roots.join(', ') || 'none found'})`;
  }
  return null;
}

/**
 * Why this machine environment must not install or re-pin the unit, or null
 * when it may: the CLI must be a real global install ({@link cliRefusal}), and
 * `HOME` and the CLEO home the user's real ones ({@link homeRefusal}).
 *
 * @param env - The environment to check.
 * @returns The refusal reason, or null.
 */
export function installRefusal(env: StewardUnitEnv): string | null {
  return cliRefusal(env) ?? homeRefusal(env);
}

/**
 * Resolve the CLI entry to pin from the running script path.
 *
 * Symlinks (a global `bin/cleo` link) are resolved so the unit survives a
 * PATH change. When the running script is the bundled `dist/cli/index.js`
 * (the shim re-execs into it), the package's `bin/cleo.js` shim is pinned
 * instead, so the scheduled run gets the same heap cap as an interactive one.
 *
 * @param scriptPath - The running script, normally `process.argv[1]`.
 * @returns Absolute path of the CLI entry.
 */
export function resolveCliEntry(scriptPath: string): string {
  let real = scriptPath;
  try {
    real = realpathSync(scriptPath);
  } catch {
    // Keep the given path; a missing entry is reported when the unit fails.
  }
  if (basename(real) === 'index.js' && basename(dirname(real)) === 'cli') {
    const shim = join(dirname(real), '..', '..', 'bin', 'cleo.js');
    if (existsSync(shim)) return realpathSync(shim);
  }
  return real;
}

/**
 * The node path to pin: Homebrew's `<prefix>/opt/<formula>/bin/node` link when
 * the running binary is that link's target, else the binary itself. The
 * versioned `Cellar` directory is deleted by the next `brew upgrade`, which
 * would leave the unit pointing at nothing (T15926).
 *
 * @param execPath - The running node binary.
 * @returns Absolute node path that survives a Homebrew upgrade when one exists.
 */
export function stableNodePath(execPath: string): string {
  const cellar = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(execPath);
  if (!cellar) return execPath;
  const link = join(cellar[1] ?? '', 'opt', cellar[2] ?? '', 'bin', 'node');
  return existsSync(link) && realOrSelf(link) === realOrSelf(execPath) ? link : execPath;
}

/**
 * The real machine environment: the running node and CLI, the user's
 * LaunchAgents and systemd user directories, and the CLEO state dir.
 *
 * @param scriptPath - The running CLI script (default `process.argv[1]`).
 * @returns The environment {@link ensureStewardUnit} acts on.
 */
export function defaultStewardUnitEnv(scriptPath = process.argv[1] ?? ''): StewardUnitEnv {
  const home = homedir();
  let realHome = home;
  try {
    realHome = userInfo().homedir;
  } catch {
    // No password entry: treat HOME as the real home.
  }
  // systemd reads user units from $XDG_CONFIG_HOME/systemd/user (default ~/.config),
  // never from CLEO's own config override.
  const xdgConfig = process.env.XDG_CONFIG_HOME;
  const configHome = xdgConfig && isAbsolute(xdgConfig) ? xdgConfig : join(home, '.config');
  return {
    platform: process.platform,
    nodePath: stableNodePath(process.execPath),
    cliPath: resolveCliEntry(scriptPath),
    homeDir: home,
    realHomeDir: realHome,
    cleoHomeDir: getCleoHome(),
    defaultCleoHomeDir: getDefaultCleoHome(),
    worktreesDir: join(getCleoHome(), 'worktrees'),
    globalRoots: () => defaultGlobalRoots(process.execPath, runBin, process.env, realHome),
    // launchd only loads user agents from ~/Library/LaunchAgents (T12602).
    launchAgentsDir: join(home, 'Library', 'LaunchAgents'),
    systemdUserDir: join(configHome, 'systemd', 'user'),
    stateDir: join(getCleoStateDir(), 'steward'),
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    run: runBin,
    sleep: sleepSync,
    env: process.env,
  };
}

/** Escape text for an XML plist `<string>`. */
function xml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Quote one systemd `ExecStart` argument (paths with spaces). */
function systemdArg(arg: string): string {
  return /[\s"\\]/.test(arg) ? `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : arg;
}

/**
 * Render the macOS LaunchAgent plist.
 *
 * @param env - Pinned paths and the state dir for the log.
 * @returns Plist XML.
 */
export function renderStewardLaunchdPlist(
  env: Pick<StewardUnitEnv, 'nodePath' | 'cliPath' | 'stateDir'>,
): string {
  const log = xml(join(env.stateDir, 'maintain.log'));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${STEWARD_LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(env.nodePath)}</string>
    <string>${xml(env.cliPath)}</string>
    <string>maintain</string>
  </array>
  <key>StartInterval</key>
  <integer>${STEWARD_INTERVAL_SECONDS}</integer>
  <key>RunAtLoad</key>
  <false/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LowPriorityIO</key>
  <true/>
  <key>Nice</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${log}</string>
  <key>StandardErrorPath</key>
  <string>${log}</string>
</dict>
</plist>
`;
}

/**
 * Render the systemd user service (oneshot) that runs `cleo maintain`.
 *
 * @param env - Pinned paths and the state dir for the log.
 * @returns Unit file text.
 */
export function renderStewardSystemdService(
  env: Pick<StewardUnitEnv, 'nodePath' | 'cliPath' | 'stateDir'>,
): string {
  const log = join(env.stateDir, 'maintain.log');
  return `[Unit]
Description=CLEO steward: one bounded maintenance pass (cleo maintain)
Documentation=https://github.com/kryptobaseddev/cleocode

[Service]
Type=oneshot
ExecStart=${[env.nodePath, env.cliPath, 'maintain'].map(systemdArg).join(' ')}
Nice=10
IOSchedulingClass=idle
StandardOutput=append:${log}
StandardError=append:${log}
`;
}

/**
 * Render the systemd user timer that starts the service.
 *
 * @returns Timer unit text.
 */
export function renderStewardSystemdTimer(): string {
  return `[Unit]
Description=CLEO steward timer (cleo maintain every ${STEWARD_INTERVAL_SECONDS / 3600} h)

[Timer]
OnBootSec=15min
OnUnitActiveSec=${STEWARD_INTERVAL_SECONDS}s
Persistent=true
RandomizedDelaySec=10min

[Install]
WantedBy=timers.target
`;
}

/**
 * Task Scheduler steps for Windows, where no unit is installed.
 *
 * @param env - Pinned paths.
 * @returns One command per line, to run in PowerShell.
 */
export function windowsTaskSchedulerSteps(
  env: Pick<StewardUnitEnv, 'nodePath' | 'cliPath'>,
): string[] {
  const hours = STEWARD_INTERVAL_SECONDS / 3600;
  return [
    `schtasks /Create /TN "CLEO\\maintain" /SC HOURLY /MO ${hours} /TR "\\"${env.nodePath}\\" \\"${env.cliPath}\\" maintain" /F`,
    'Re-run that command after upgrading node or cleo so the task pins the new paths.',
    'Remove it with: schtasks /Delete /TN "CLEO\\maintain" /F',
  ];
}

/** Path of the machine record. */
function recordPath(stateDir: string): string {
  return join(stateDir, 'unit.json');
}

/**
 * Read the last recorded unit outcome on this machine.
 *
 * @param stateDir - Steward state dir (default: the machine's).
 * @returns The record, or null when none was written or it is unreadable.
 */
export function readStewardUnitRecord(
  stateDir = join(getCleoStateDir(), 'steward'),
): StewardUnitRecord | null {
  try {
    return JSON.parse(readFileSync(recordPath(stateDir), 'utf8')) as StewardUnitRecord;
  } catch {
    return null;
  }
}

/** Whether a unit with this outcome is loaded and scheduled. */
function isActive(status: StewardUnitStatus): boolean {
  return status === 'installed' || status === 'repinned' || status === 'unchanged';
}

/** Write the machine record; returns the result unchanged. `fresh` restarts the unit's clock. */
function record(env: StewardUnitEnv, result: StewardUnitResult, fresh = false): StewardUnitResult {
  mkdirSync(env.stateDir, { recursive: true });
  const now = new Date().toISOString();
  const active = isActive(result.status);
  // An unchanged or re-pinned unit keeps its first load time, so a unit that never runs is seen.
  const previous = fresh ? undefined : readStewardUnitRecord(env.stateDir)?.installedAt;
  const installedAt = active ? (previous ?? now) : undefined;
  const rec: StewardUnitRecord = {
    ...result,
    recordedAt: now,
    ...(installedAt && { installedAt }),
  };
  writeFileSync(recordPath(env.stateDir), `${JSON.stringify(rec, null, 2)}\n`, 'utf8');
  rmSync(refusalPath(env.stateDir), { force: true });
  return result;
}

/** The last refused install, kept apart so it never hides the unit's own record. */
export interface StewardUnitRefusal {
  /** Why the install was refused. */
  reason: string;
  /** The running CLI was a real global install (refused for HOME or an off switch). */
  realInstall: boolean;
  /** The CLI that was refused. */
  cliPath: string;
  /** ISO time of the refusal. */
  recordedAt: string;
}

/** Path of the refusal record. */
function refusalPath(stateDir: string): string {
  return join(stateDir, 'refusal.json');
}

/**
 * Read the last refused install on this machine.
 *
 * @param stateDir - Steward state dir (default: the machine's).
 * @returns The refusal, or null when none is recorded.
 */
export function readStewardUnitRefusal(
  stateDir = join(getCleoStateDir(), 'steward'),
): StewardUnitRefusal | null {
  try {
    return JSON.parse(readFileSync(refusalPath(stateDir), 'utf8')) as StewardUnitRefusal;
  } catch {
    return null;
  }
}

/** Record a refused install with its reason; returns the skipped result. Never throws. */
function recordRefusal(
  env: StewardUnitEnv,
  result: StewardUnitResult,
  realInstall: boolean,
): StewardUnitResult {
  try {
    // A dev build's refusal never replaces a real install's: it would silence not-installed.
    if (!realInstall && readStewardUnitRefusal(env.stateDir)?.realInstall) return result;
    mkdirSync(env.stateDir, { recursive: true });
    const refusal: StewardUnitRefusal = {
      reason: result.reason ?? 'unknown',
      realInstall,
      cliPath: env.cliPath,
      recordedAt: new Date().toISOString(),
    };
    writeFileSync(refusalPath(env.stateDir), `${JSON.stringify(refusal, null, 2)}\n`, 'utf8');
  } catch {
    // The skip is still returned to the caller.
  }
  return result;
}

/** Write a file when its content differs; returns whether it was written. */
function writeIfChanged(file: string, content: string): boolean {
  if (existsSync(file) && readFileSync(file, 'utf8') === content) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, { encoding: 'utf8', mode: 0o644 });
  return true;
}

/** Install or re-pin the LaunchAgent. */
function ensureLaunchd(env: StewardUnitEnv, base: StewardUnitResult): StewardUnitResult {
  const file = join(env.launchAgentsDir, `${STEWARD_LAUNCHD_LABEL}.plist`);
  const existed = existsSync(file);
  const written = writeIfChanged(file, renderStewardLaunchdPlist(env));
  const result = { ...base, files: [file] };
  if (env.uid === null) {
    return { ...result, status: 'failed', reason: 'no user id: cannot bootstrap gui/<uid>' };
  }
  const domain = `gui/${env.uid}`;
  const loaded = env.run('launchctl', ['print', `${domain}/${STEWARD_LAUNCHD_LABEL}`]).ok;
  if (!written && loaded) return { ...result, status: 'unchanged' };
  if (loaded) {
    env.run('launchctl', ['bootout', `${domain}/${STEWARD_LAUNCHD_LABEL}`]);
    // bootout returns before launchd drops the label; a bootstrap that races it
    // fails and leaves the unit unloaded. Wait up to 5 s for the label to go.
    for (let i = 0; i < 20; i++) {
      if (!env.run('launchctl', ['print', `${domain}/${STEWARD_LAUNCHD_LABEL}`]).ok) break;
      env.sleep(250);
    }
  }
  const boot = env.run('launchctl', ['bootstrap', domain, file]);
  if (!boot.ok) {
    return {
      ...result,
      status: 'failed',
      reason: `launchctl bootstrap failed: ${boot.output || 'no output'}`,
      instructions: [`launchctl bootstrap ${domain} "${file}"`],
    };
  }
  return { ...result, status: existed ? 'repinned' : 'installed' };
}

/** Install or re-pin the systemd user service and timer. */
function ensureSystemd(env: StewardUnitEnv, base: StewardUnitResult): StewardUnitResult {
  const service = join(env.systemdUserDir, `${STEWARD_SYSTEMD_UNIT}.service`);
  const timer = join(env.systemdUserDir, `${STEWARD_SYSTEMD_UNIT}.timer`);
  const existed = existsSync(service) && existsSync(timer);
  const wroteService = writeIfChanged(service, renderStewardSystemdService(env));
  const wroteTimer = writeIfChanged(timer, renderStewardSystemdTimer());
  const written = wroteService || wroteTimer;
  const result = { ...base, files: [service, timer] };
  const timerUnit = `${STEWARD_SYSTEMD_UNIT}.timer`;
  const enabled = env.run('systemctl', ['--user', 'is-enabled', timerUnit]).output === 'enabled';
  if (!written && enabled) return { ...result, status: 'unchanged' };
  const reload = env.run('systemctl', ['--user', 'daemon-reload']);
  const enable = reload.ok
    ? env.run('systemctl', ['--user', 'enable', '--now', timerUnit])
    : reload;
  if (!enable.ok) {
    return {
      ...result,
      status: 'failed',
      reason: `systemctl --user failed: ${enable.output || 'no user manager'}`,
      instructions: [
        'systemctl --user daemon-reload',
        `systemctl --user enable --now ${timerUnit}`,
      ],
    };
  }
  return { ...result, status: existed ? 'repinned' : 'installed' };
}

/**
 * Install the steward unit, or re-pin it to the running node and CLI.
 * Idempotent: a second call with the same paths writes nothing and reports
 * `unchanged`. Never throws; every outcome but `skipped` is recorded.
 *
 * @param options - `force` installs even after an owner uninstall
 *   (`cleo maintain --install-unit`); `env` overrides the machine environment.
 * @returns What happened.
 */
export function ensureStewardUnit(
  options: { force?: boolean; env?: StewardUnitEnv } = {},
): StewardUnitResult {
  const env = options.env ?? defaultStewardUnitEnv();
  const base: StewardUnitResult = {
    status: 'unchanged',
    platform: env.platform,
    files: [],
    nodePath: env.nodePath,
    cliPath: env.cliPath,
  };
  // Off switches first: a disabled run never spawns npm or pnpm. Whether a
  // disabled CLI is a real install is judged without spawning anything.
  const off = skipReason(env.env);
  if (off !== null) {
    const result: StewardUnitResult = { ...base, status: 'skipped', reason: off };
    return recordRefusal(env, result, devCliRefusal(env) === null);
  }
  const notInstall = cliRefusal(env);
  const skip = notInstall ?? homeRefusal(env);
  if (skip !== null) {
    return recordRefusal(env, { ...base, status: 'skipped', reason: skip }, notInstall === null);
  }
  try {
    const previous = readStewardUnitRecord(env.stateDir);
    if (!options.force && previous?.status === 'uninstalled') {
      return {
        ...base,
        status: 'opted-out',
        reason: 'the steward unit was uninstalled; init and upgrade leave it off',
        instructions: ['cleo maintain --install-unit'],
      };
    }
    if (env.platform === 'darwin') return record(env, ensureLaunchd(env, base), options.force);
    if (env.platform === 'linux') return record(env, ensureSystemd(env, base), options.force);
    if (env.platform === 'win32') {
      return record(env, {
        ...base,
        status: 'unsupported',
        reason: 'Windows: create the Task Scheduler task by hand',
        instructions: windowsTaskSchedulerSteps(env),
      });
    }
    return record(env, {
      ...base,
      status: 'unsupported',
      reason: `no scheduler unit for platform ${env.platform}`,
      instructions: ['run `cleo maintain` from your own scheduler'],
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    try {
      return record(env, { ...base, status: 'failed', reason });
    } catch {
      return { ...base, status: 'failed', reason };
    }
  }
}

/**
 * Unload and remove the steward unit, and record the opt-out so later inits
 * and upgrades do not reinstall it. Idempotent.
 *
 * @param env - Machine environment (default: the real one).
 * @returns `uninstalled`, with the files removed.
 */
export function uninstallStewardUnit(env = defaultStewardUnitEnv()): StewardUnitResult {
  const base: StewardUnitResult = {
    status: 'uninstalled',
    platform: env.platform,
    files: [],
    nodePath: env.nodePath,
    cliPath: env.cliPath,
  };
  // A sandbox HOME or a dev build must never unload the owner's real unit
  // or record the opt-out.
  const refused = cliRefusal(env) ?? homeRefusal(env);
  if (refused !== null) return { ...base, status: 'skipped', reason: refused };
  let files: string[] = [];
  if (env.platform === 'darwin') {
    files = [join(env.launchAgentsDir, `${STEWARD_LAUNCHD_LABEL}.plist`)];
    if (env.uid !== null) {
      env.run('launchctl', ['bootout', `gui/${env.uid}/${STEWARD_LAUNCHD_LABEL}`]);
    }
  } else if (env.platform === 'linux') {
    files = ['service', 'timer'].map((s) =>
      join(env.systemdUserDir, `${STEWARD_SYSTEMD_UNIT}.${s}`),
    );
    env.run('systemctl', ['--user', 'disable', '--now', `${STEWARD_SYSTEMD_UNIT}.timer`]);
  }
  const removed = files.filter((f) => existsSync(f));
  for (const f of removed) rmSync(f, { force: true });
  if (env.platform === 'linux' && removed.length > 0) {
    env.run('systemctl', ['--user', 'daemon-reload']);
  }
  const instructions =
    env.platform === 'win32' ? ['schtasks /Delete /TN "CLEO\\maintain" /F'] : undefined;
  return record(env, { ...base, files: removed, ...(instructions && { instructions }) });
}

/**
 * Rotate `maintain.log` to `maintain.log.1` once it passes `maxBytes`, so the
 * log the unit appends to stays bounded. Never throws.
 *
 * @param stateDir - Steward state dir (default: the machine's).
 * @param maxBytes - Size that triggers rotation.
 * @returns Whether the log was rotated.
 */
export function capStewardLog(
  stateDir = join(getCleoStateDir(), 'steward'),
  maxBytes = STEWARD_LOG_MAX_BYTES,
): boolean {
  const log = join(stateDir, 'maintain.log');
  try {
    if (statSync(log).size <= maxBytes) return false;
    renameSync(log, `${log}.1`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the scheduler unit started this process, so that a pass run by hand
 * does not hide a dead schedule. launchd names the job in the environment;
 * systemd names the process it started: this one, or the `bin/cleo.js` launcher
 * that runs the CLI as its child. A shell under systemd is neither.
 *
 * @param env - Process environment.
 * @param pids - This process and its parent.
 * @returns True for a pass launchd or systemd started.
 */
export function isScheduledPass(
  env: NodeJS.ProcessEnv = process.env,
  pids: readonly number[] = [process.pid, process.ppid],
): boolean {
  return (
    env['XPC_SERVICE_NAME'] === STEWARD_LAUNCHD_LABEL ||
    pids.some((pid) => env['SYSTEMD_EXEC_PID'] === String(pid))
  );
}

/** The last `cleo maintain` pass the scheduler started on this machine. */
export interface StewardRunRecord {
  /** ISO start of the pass. */
  startedAt: string;
  /** ISO end; absent while it runs or after it was killed. */
  finishedAt?: string;
  /** Whether the pass finished and could read at least one project, if any is registered. */
  ok?: boolean;
  /** Why the pass failed. */
  error?: string;
  /** Registered projects the pass could not read, when there were any. */
  failed?: number;
}

/** Path of the last-run record. */
function runRecordPath(stateDir: string): string {
  return join(stateDir, 'last-run.json');
}

/**
 * Record a pass that started or ended, so a run that dies before it reaches
 * any project store is still reported. Never throws.
 *
 * @param run - The run to record.
 * @param stateDir - Steward state dir (default: the machine's).
 */
export function recordStewardRun(
  run: StewardRunRecord,
  stateDir = join(getCleoStateDir(), 'steward'),
): void {
  const file = runRecordPath(stateDir);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(temp, `${JSON.stringify(run, null, 2)}\n`, 'utf8');
    renameSync(temp, file);
  } catch {
    // The pass and its exit code still report the outcome.
    rmSync(temp, { force: true });
  }
}

/**
 * Read the last recorded pass.
 *
 * @param stateDir - Steward state dir (default: the machine's).
 * @returns The record, or null when none was written or it is unreadable.
 */
export function readStewardRun(
  stateDir = join(getCleoStateDir(), 'steward'),
): StewardRunRecord | null {
  try {
    return JSON.parse(readFileSync(runRecordPath(stateDir), 'utf8')) as StewardRunRecord;
  } catch {
    return null;
  }
}

/** How the unit on disk differs from its record, or null. */
function unitDrift(rec: StewardUnitRecord, stateDir: string): string | null {
  // The plist or the service holds the paths; the timer, listed second, only the schedule.
  for (const [index, file] of rec.files.entries()) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return `${file} is missing or unreadable`;
    }
    if (index > 0) continue;
    const quote = rec.platform === 'darwin' ? xml : systemdArg;
    const log = join(stateDir, 'maintain.log');
    const missing = [
      ...[rec.nodePath, rec.cliPath].filter((p) => !text.includes(quote(p))),
      ...(text.includes(rec.platform === 'darwin' ? xml(log) : log) ? [] : [log]),
    ];
    if (missing.length > 0) return `${file} was changed: it no longer names ${missing.join(', ')}`;
  }
  return null;
}

/** Why the scheduled pass is not doing its work, or null. */
function runProblem(rec: StewardUnitRecord, stateDir: string, now: number): string | null {
  const installed = Date.parse(rec.installedAt ?? '') || 0;
  const last = readStewardRun(stateDir);
  // A run from before the unit was reinstalled says nothing about this one.
  const run = last !== null && Date.parse(last.startedAt) >= installed ? last : null;
  if (run?.ok === false)
    return `the last pass (${run.startedAt}) failed: ${run.error ?? 'unknown'}`;
  const started = Date.parse(run?.startedAt ?? '');
  if (run !== null && run.finishedAt === undefined && now - started > STEWARD_STUCK_MS)
    return `the last pass (${run.startedAt}) never finished: it was killed or hangs`;
  const since = run === null ? installed : started;
  // Nothing runs while the machine is off, so silence counts from the last boot. Without
  // that time, nobody can say how long the pass was silent.
  const booted = hostBootMs();
  if (since === 0 || booted === null || now - Math.max(since, booted) <= STEWARD_SILENT_MS)
    return null;
  return run === null
    ? `no pass has run since the unit was installed (${rec.installedAt})`
    : `no pass has run since ${run.startedAt}`;
}

/**
 * One briefing line when this machine has no working steward unit: the
 * install failed or is unsupported, the owner uninstalled it, the node binary
 * or CLI entry it pins no longer exists (a pruned node version, a replaced
 * global install, a deleted worktree), the unit file no longer matches its
 * record, or its passes fail or stopped running (T15926).
 *
 * @param stateDir - Steward state dir (default: the machine's).
 * @param now - Clock, epoch ms.
 * @returns The line, or null when the unit works or no outcome is recorded.
 */
export function stewardUnitBriefingLine(
  stateDir = join(getCleoStateDir(), 'steward'),
  now = Date.now(),
): string | null {
  const rec = readStewardUnitRecord(stateDir);
  if (rec === null || rec.status === 'skipped') {
    // A dev checkout's refusal stays quiet; a real install that was refused is reported.
    const refusal = readStewardUnitRefusal(stateDir);
    if (refusal === null || !refusal.realInstall) return null;
    return `W_STEWARD_UNIT not-installed: ${refusal.reason}; fix: run \`cleo upgrade\` with the installed cleo and your own HOME`;
  }
  if (isActive(rec.status)) {
    const gone = [rec.nodePath, rec.cliPath].filter((p) => !existsSync(p));
    if (gone.length === 0) {
      const drift = unitDrift(rec, stateDir);
      if (drift !== null)
        return `W_STEWARD_UNIT drift: ${drift}; fix: cleo maintain --install-unit`;
      const problem = runProblem(rec, stateDir, now);
      return problem === null
        ? null
        : `W_STEWARD_UNIT not-running: ${problem}; fix: cleo maintain --install-unit`;
    }
    return `W_STEWARD_UNIT stale-path: the steward unit pins ${gone.join(' and ')}, which no longer exist; fix: cleo upgrade (or cleo maintain --install-unit) from the installed cleo`;
  }
  if (rec.status === 'failed' || rec.status === 'unsupported') {
    return `W_STEWARD_UNIT: no scheduled \`cleo maintain\` on this machine (${rec.status}: ${rec.reason ?? 'unknown'}); fix: ${rec.instructions?.[0] ?? 'cleo maintain --install-unit'}`;
  }
  if (rec.status === 'uninstalled') {
    return 'W_STEWARD_UNIT: the steward unit was uninstalled; run `cleo maintain` by hand or `cleo maintain --install-unit`';
  }
  return null;
}
