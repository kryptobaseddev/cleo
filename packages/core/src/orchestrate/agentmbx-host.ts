/**
 * The host's one AgentMBX install, as CLEO sees it (ADR-100 sections 2.1,
 * 2.2 and invariant 2; D11258).
 *
 * - {@link probeAgentMbxHost} finds the install through
 *   `agentmbx version --json` (`agentmbx.version/v1`).
 * - {@link planAgentMbxAdoption} decides: adopt it when it is in CLEO's
 *   tested range, upgrade it in place when it is below, and never add a
 *   second copy.
 * - {@link readAgentMbxDoctor} reads `agentmbx doctor --json`
 *   (`agentmbx.doctor/v1`) as reported, for `cleo doctor` to embed.
 *
 * Nothing here edits mailbox state: no store, key or registration is
 * written, and a check's `fix_command` is only displayed, never run.
 *
 * @task T14980
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, userInfo } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { NexusAgentMbxSetupResult } from '@cleocode/contracts';
import { getCleoHome, getDefaultCleoHome } from '@cleocode/paths';
import { type MbxRunner, mbxVersionAtLeast, resolveAgentMbxBin, runnerOf } from './agentmbx.js';

/** npm range of agentmbx CLEO is tested against; `@cleocode/cleo` depends on agentmbx inside it. */
export const AGENTMBX_TESTED_RANGE = '^0.5.67';

/** Lowest version in {@link AGENTMBX_TESTED_RANGE}: the first with `version --json` and `doctor --json` (T803, T804). */
export const AGENTMBX_TESTED_MIN = '0.5.67';

/** Minimum managed host install for the current CLEO dependency and Nexus organization mail. */
export const AGENTMBX_MANAGED_MIN = '0.5.132';
export const AGENTMBX_MANAGED_RANGE = `^${AGENTMBX_MANAGED_MIN}`;

/** First version above {@link AGENTMBX_TESTED_RANGE}. */
export const AGENTMBX_TESTED_CEILING = '0.6.0';

/** Timeout of `agentmbx version --json` (its store read waits at most 1.5 s). */
export const AGENTMBX_VERSION_TIMEOUT_MS = 5_000;

/** Timeout of `agentmbx doctor --json`. */
export const AGENTMBX_DOCTOR_TIMEOUT_MS = 15_000;

/** The schema ids this module reads. */
export const AGENTMBX_VERSION_SCHEMA = 'agentmbx.version/v1';
export const AGENTMBX_DOCTOR_SCHEMA = 'agentmbx.doctor/v1';

/** How the install was made (`install_kind`). */
export type AgentMbxInstallKind = 'sea' | 'npm' | 'dev';

/** The fields of `agentmbx.version/v1` CLEO reads. */
export interface AgentMbxHostVersion {
  /** The install's version. */
  version: string;
  /** How it was installed. */
  installKind: AgentMbxInstallKind | null;
  /** Realpath of the running entry. */
  bin: string | null;
  /** True when the host daemon answered just now. */
  daemonReachable: boolean;
  /** Path of `mbx.db`, or `null` before setup. */
  storePath: string | null;
  /** Other agentmbx commands found; `version` is `null` for a binary or a shim. */
  otherInstalls: { path: string; version: string | null }[];
}

/** How an install without `version --json` was made, read from its path; `mise` is a mise shim. */
export type AgentMbxLocatedKind = AgentMbxInstallKind | 'mise';

/** The install the agentmbx command runs, found from its realpath (no process is spawned). */
export interface AgentMbxInstallLocation {
  /** Realpath of the entry it runs, or `null` when it was not found. */
  bin: string | null;
  /** How it was installed, or `null` when unknown. */
  installKind: AgentMbxLocatedKind | null;
}

/** What {@link probeAgentMbxHost} found. */
export type AgentMbxHostProbe =
  | { state: 'absent' }
  /** Installed, but without `version --json` (older than {@link AGENTMBX_TESTED_MIN}) or it gave no document. */
  | {
      state: 'no-contract';
      version: string | null;
      warning: string;
      /** The install, located from the realpath of {@link resolveAgentMbxBin}. */
      location: AgentMbxInstallLocation;
    }
  | { state: 'found'; host: AgentMbxHostVersion };

/** A record parsed from JSON, or `null`. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Parse stdout as one JSON object, or `null`. */
function parseObject(stdout: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(stdout.trim()));
  } catch {
    return null;
  }
}

/** A string field, or `null`. */
function strOrNull(rec: Record<string, unknown> | null, key: string): string | null {
  const v = rec?.[key];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * Parse an `agentmbx.version/v1` document.
 *
 * @param stdout - The command's stdout.
 * @returns The fields CLEO reads, or `null` when it is not that schema.
 */
export function parseAgentMbxVersion(stdout: string): AgentMbxHostVersion | null {
  const doc = parseObject(stdout);
  const version = strOrNull(doc, 'version');
  if (doc?.['schema'] !== AGENTMBX_VERSION_SCHEMA || version === null) return null;
  const kind = doc['install_kind'];
  const others = Array.isArray(doc['other_installs']) ? doc['other_installs'] : [];
  return {
    version,
    installKind: kind === 'sea' || kind === 'npm' || kind === 'dev' ? kind : null,
    bin: strOrNull(doc, 'bin'),
    daemonReachable: asRecord(doc['daemon'])?.['reachable'] === true,
    storePath: strOrNull(asRecord(doc['store']), 'path'),
    otherInstalls: others.flatMap((o) => {
      const rec = asRecord(o);
      const path = strOrNull(rec, 'path');
      return path === null ? [] : [{ path, version: strOrNull(rec, 'version') }];
    }),
  };
}

/** File reads {@link locateAgentMbxInstall} makes. Injected in tests. */
export interface AgentMbxLocateIo {
  /** True when the path exists. */
  exists: (path: string) => boolean;
  /** The path with every symlink resolved; throws when it does not exist. */
  realpath: (path: string) => string;
  /** A small text file's contents. */
  read: (path: string) => string;
}

const realLocateIo: AgentMbxLocateIo = {
  exists: existsSync,
  realpath: (p) => realpathSync(p),
  read: (p) => readFileSync(p, 'utf8'),
};

/**
 * How an entry was installed, from its realpath: `null` for a package under
 * a `node_modules/agentmbx/` that is not the global npm layout (pnpm, yarn,
 * bun, or a project's own `node_modules`).
 */
function kindOfEntry(real: string): AgentMbxLocatedKind | null {
  const norm = real.replace(/\\/g, '/');
  if (npmPrefixOfBin(norm) !== null) return 'npm';
  if (norm.includes(NODE_MODULES_AGENTMBX)) return null;
  if (/^mise(\.exe)?$/.test(basename(norm)) || norm.includes('/mise/shims/')) return 'mise';
  if (norm.endsWith('/bin/agentmbx.js')) return 'dev';
  return 'sea';
}

/** The launcher `agentmbx setup` writes on macOS and Linux. */
const launcherPath = (home: string): string =>
  join(home, '.local', 'share', 'agentmbx', 'bin', 'agentmbx');

/** A path the launcher records (quoted for sh), or `null` when it is empty or missing. */
function launcherLine(text: string, key: string): string | null {
  const value = new RegExp(`^${key}='((?:[^']|'\\\\'')*)'$`, 'm').exec(text)?.[1];
  return value?.replaceAll("'\\''", "'") || null;
}

/**
 * Locate the install the agentmbx command runs, for an install too old to
 * report itself through `version --json`. It takes {@link resolveAgentMbxBin}
 * (searching PATH for a bare `agentmbx`), resolves symlinks, and reads the
 * `agentmbx setup` launcher's `AGENTMBX_SEA`/`AGENTMBX_ENTRY` lines when the
 * command is that launcher. A global npm install resolves to
 * `<prefix>/lib/node_modules/agentmbx/...`, a mise shim to the mise binary,
 * a git checkout to `bin/agentmbx.js`, and anything else is a single binary.
 * Reads files only; never spawns.
 *
 * @param env - Environment (process.env).
 * @param io - File reads (tests).
 * @param home - Home directory (os.homedir()).
 * @returns The install; `bin: null` when the command is not found.
 */
export function locateAgentMbxInstall(
  env: NodeJS.ProcessEnv = process.env,
  io: AgentMbxLocateIo = realLocateIo,
  home: string = homedir(),
): AgentMbxInstallLocation {
  const launcher = launcherPath(home);
  const cmd = resolveAgentMbxBin(env, io.exists, home);
  let path: string | null = cmd;
  if (!/[\\/]/.test(cmd)) {
    const names = process.platform === 'win32' ? [`${cmd}.cmd`, `${cmd}.exe`, cmd] : [cmd];
    path = null;
    for (const dir of (env['PATH'] ?? '').split(delimiter).filter((d) => d.length > 0)) {
      const hit = names.map((n) => join(dir, n)).find((p) => io.exists(p));
      if (hit !== undefined) {
        path = hit;
        break;
      }
    }
  }
  if (path === null) return { bin: null, installKind: null };
  if (path === launcher) {
    try {
      const text = io.read(launcher);
      const sea = launcherLine(text, 'AGENTMBX_SEA');
      if (sea !== null) return { bin: sea, installKind: 'sea' };
      const entry = launcherLine(text, 'AGENTMBX_ENTRY');
      if (entry !== null) path = entry;
    } catch {
      return { bin: launcher, installKind: null };
    }
  }
  let real: string;
  try {
    real = io.realpath(path);
  } catch {
    return { bin: path, installKind: null };
  }
  return { bin: real, installKind: kindOfEntry(real) };
}

/**
 * Find the host's agentmbx through `agentmbx version --json`. An older
 * install refuses the flag (a usage error with nothing on stdout), so its
 * version is read from `agentmbx --version` and its install from the
 * realpath of the command ({@link locateAgentMbxInstall}). Read-only.
 *
 * @param runner - Process runner (default the real CLI; absent when `CLEO_AGENTMBX_DISABLE=1`).
 * @param locate - Install locator for an install without `version --json` (tests).
 * @returns What was found; never throws.
 */
export async function probeAgentMbxHost(
  runner?: MbxRunner,
  locate: () => AgentMbxInstallLocation = () => locateAgentMbxInstall(),
): Promise<AgentMbxHostProbe> {
  const run = runnerOf(runner);
  const r = await run(['version', '--json'], { timeoutMs: AGENTMBX_VERSION_TIMEOUT_MS });
  if (r.missing) return { state: 'absent' };
  const host = r.exitCode === 0 ? parseAgentMbxVersion(r.stdout) : null;
  if (host !== null) return { state: 'found', host };
  const plain = await run(['--version'], { timeoutMs: AGENTMBX_VERSION_TIMEOUT_MS });
  const version = /([0-9]+\.[0-9]+\.[0-9]+)/.exec(plain.stdout)?.[1] ?? null;
  let location: AgentMbxInstallLocation;
  try {
    location = locate();
  } catch {
    location = { bin: null, installKind: null };
  }
  return {
    state: 'no-contract',
    version,
    warning: `agentmbx ${version ?? '(version unknown)'} has no version --json (exit ${r.exitCode ?? 'killed'}); upgrade agentmbx to >=${AGENTMBX_TESTED_MIN}`,
    location,
  };
}

/** What CLEO does with the host's install. */
export type AgentMbxAdoptionAction =
  /** In range: run `agentmbx setup`, then `agentmbx doctor`. */
  | 'adopt'
  /** Below range, npm install: upgrade that same install in place, then adopt. */
  | 'upgrade'
  /** Below range, but CLEO cannot upgrade this kind of install itself (single binary, git checkout, unknown). */
  | 'upgrade-manually'
  /** Newer than the tested range: left as it is, never downgraded. */
  | 'above-range'
  /** No install: CLEO does not add one on its own. */
  | 'absent';

/** The adoption decision and the exact commands it runs. */
export interface AgentMbxAdoptionPlan {
  /** The decision. */
  action: AgentMbxAdoptionAction;
  /** The install's version, when known. */
  version: string | null;
  /** One line a person can read. */
  reason: string;
  /** The argv lists to run, in order (empty when CLEO runs nothing). */
  steps: string[][];
  /** Normalized, verified npm install identity carried through approval and post-upgrade re-probe. */
  upgradeTarget?: { prefix: string; bin: string };
  /** Other real installs (`other_installs` with a version; shims excluded): CLEO never adds to these. */
  secondInstalls: string[];
}

/** The package directory segment every node_modules layout shares. */
const NODE_MODULES_AGENTMBX = '/node_modules/agentmbx/';

/** Path segments of package managers other than npm: their installs are never upgraded with npm. */
const FOREIGN_SEGMENTS = new Set(['.pnpm', '.bun', '.yarn', 'pnpm', 'yarn', 'bun']);

/**
 * The npm prefix a global npm install would sit under, from the layout of
 * the realpath of its entry alone: `<prefix>/lib/node_modules/agentmbx/...`
 * on POSIX, `<prefix>/node_modules/agentmbx/...` for a Windows path (npm's
 * Windows layout, `%AppData%\npm`). A `node_modules` nested in the prefix,
 * a pnpm `.pnpm` store path, a yarn or bun global directory and a project's
 * own `node_modules` are not that layout. A match is a candidate only:
 * {@link npmGlobalInstallPrefix} also requires it to equal `npm prefix -g`.
 *
 * @param bin - Realpath of the running entry (`bin` of `version --json`).
 * @returns The prefix, or `null` when the path is not the global npm layout.
 */
export function npmPrefixOfBin(bin: string): string | null {
  const norm = bin.replace(/\\/g, '/');
  const at = norm.indexOf(NODE_MODULES_AGENTMBX);
  if (at < 0) return null;
  const parent = norm.slice(0, at);
  if (parent.includes('/node_modules/') || parent.endsWith('/node_modules')) return null;
  if (parent.split('/').some((s) => FOREIGN_SEGMENTS.has(s.toLowerCase()))) return null;
  const windows = /^[A-Za-z]:\//.test(norm) || norm.startsWith('//');
  if (windows) return parent.length > 0 ? parent : null;
  if (!parent.endsWith('/lib')) return null;
  const prefix = dirname(parent);
  return prefix.length > 0 && prefix !== '/' ? prefix : null;
}

/** A prefix in one comparable form: forward slashes, no trailing slash, a Windows path lowercased. */
function samePrefixForm(p: string): string {
  const norm = p.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(norm) || norm.startsWith('//') ? norm.toLowerCase() : norm;
}

/**
 * The prefix CLEO may pass to `npm install -g --prefix`: the global npm
 * layout of {@link npmPrefixOfBin}, and only when that prefix is the one
 * `npm prefix -g` reports, so the install replaces the same copy and never
 * writes a second one under another directory.
 *
 * @param bin - Realpath of the running entry.
 * @param npmGlobalPrefix - Output of `npm prefix -g`, or `null` when unknown.
 * @returns The prefix, or `null` when CLEO must not upgrade this install with npm.
 */
export function npmGlobalInstallPrefix(
  bin: string | null,
  npmGlobalPrefix: string | null,
): string | null {
  const prefix = bin === null ? null : npmPrefixOfBin(bin);
  if (prefix === null || npmGlobalPrefix === null || npmGlobalPrefix.trim() === '') return null;
  return samePrefixForm(prefix) === samePrefixForm(npmGlobalPrefix) ? prefix : null;
}

/** The command that installs agentmbx once on a host that has none. */
export const AGENTMBX_INSTALL_COMMAND = `npm install -g agentmbx@${AGENTMBX_MANAGED_RANGE}`;

/**
 * How CLEO runs `agentmbx setup`: unattended, without an owner key and without a signed policy
 * (T16649).
 */
export const AGENTMBX_SETUP_ARGS = ['setup', '--yes', '--no-owner', '--policy', 'ask'] as const;

/**
 * What CLEO runs before the first set-up: a new AgentMBX listens on this computer only and
 * announces nothing in the local network. Mail between computers goes through Cleo Nexus; pairing in
 * the local network is a step of its own. It leaves a configuration that is already there alone.
 */
export const AGENTMBX_INIT_ARGS = ['init', '--bind', '127.0.0.1'] as const;

/** The `agentmbx setup` and `agentmbx doctor` steps that follow adoption. */
const SETUP_STEPS: string[][] = [
  ['agentmbx', ...AGENTMBX_SETUP_ARGS],
  ['agentmbx', 'doctor', '--json'],
];

/** The plan for an install below the tested range: upgrade an npm install in place, else say how. */
function belowRangePlan(
  version: string,
  kind: AgentMbxLocatedKind | null,
  bin: string | null,
  secondInstalls: string[],
  npmGlobalPrefix: string | null,
): AgentMbxAdoptionPlan {
  const base = { version, secondInstalls };
  const inNodeModules = (bin ?? '').replace(/\\/g, '/').includes(NODE_MODULES_AGENTMBX);
  const prefix = kind === 'npm' ? npmGlobalInstallPrefix(bin, npmGlobalPrefix) : null;
  if (prefix === null || bin === null) {
    const how =
      kind === 'npm' || inNodeModules
        ? `${bin} is not the global npm install under \`npm prefix -g\` (${npmGlobalPrefix ?? 'unknown'}); it looks like a pnpm, yarn, bun or project-local install: upgrade it with the package manager that installed it`
        : kind === 'sea'
          ? 're-run the AgentMBX install script'
          : kind === 'dev'
            ? `update the git checkout at ${bin ?? '(unknown path)'} and rebuild it`
            : kind === 'mise'
              ? 'it runs through a mise shim: upgrade it with mise'
              : 'upgrade it where it was installed';
    return {
      ...base,
      action: 'upgrade-manually',
      reason: `agentmbx ${version} is below ${AGENTMBX_MANAGED_RANGE}; ${how}`,
      steps: [],
    };
  }
  return {
    ...base,
    action: 'upgrade',
    upgradeTarget: { prefix: samePrefixForm(prefix), bin: samePrefixForm(bin) },
    reason: `agentmbx ${version} is below ${AGENTMBX_MANAGED_RANGE}; upgrading the npm install under ${prefix} in place`,
    steps: [
      ['npm', 'install', '-g', '--prefix', prefix, `agentmbx@${AGENTMBX_MANAGED_RANGE}`],
      ...SETUP_STEPS.map((s) => [...s]),
    ],
  };
}

/**
 * Decide what CLEO does with the host's install (ADR-100 section 2.2). It
 * adopts an install in range, upgrades an npm install below range in place
 * (`npm install -g --prefix <its prefix>`, so the same install is replaced),
 * and never installs a second copy.
 *
 * @param probe - What {@link probeAgentMbxHost} found.
 * @param npmGlobalPrefix - Output of `npm prefix -g`; an npm upgrade is planned only for an install under it.
 * @returns The plan; pure.
 */
export function planAgentMbxAdoption(
  probe: AgentMbxHostProbe,
  npmGlobalPrefix: string | null = null,
): AgentMbxAdoptionPlan {
  if (probe.state === 'absent') {
    return {
      action: 'absent',
      version: null,
      reason: `agentmbx is not installed on this host; install it once with: ${AGENTMBX_INSTALL_COMMAND}`,
      steps: [],
      secondInstalls: [],
    };
  }
  if (probe.state === 'no-contract') {
    // Every release below the tested minimum lacks `version --json`: its kind comes from its path.
    if (probe.version !== null && !mbxVersionAtLeast(probe.version, AGENTMBX_TESTED_MIN)) {
      return belowRangePlan(
        probe.version,
        probe.location.installKind,
        probe.location.bin,
        [],
        npmGlobalPrefix,
      );
    }
    return {
      action: 'upgrade-manually',
      version: probe.version,
      reason: `${probe.warning}. CLEO cannot tell which install this is, so upgrade it where it was installed (for npm: ${AGENTMBX_INSTALL_COMMAND})`,
      steps: [],
      secondInstalls: [],
    };
  }
  const { host } = probe;
  const secondInstalls = host.otherInstalls.filter((o) => o.version !== null).map((o) => o.path);
  const base = { version: host.version, secondInstalls };
  if (mbxVersionAtLeast(host.version, AGENTMBX_TESTED_CEILING)) {
    return {
      ...base,
      action: 'above-range',
      reason: `agentmbx ${host.version} is newer than CLEO's tested range ${AGENTMBX_TESTED_RANGE}; left as it is`,
      steps: [],
    };
  }
  if (mbxVersionAtLeast(host.version, AGENTMBX_MANAGED_MIN)) {
    return {
      ...base,
      action: 'adopt',
      reason: `agentmbx ${host.version} at ${host.bin ?? '(unknown path)'} is in managed range ${AGENTMBX_MANAGED_RANGE}; adopted`,
      steps: SETUP_STEPS.map((s) => [...s]),
    };
  }
  return belowRangePlan(host.version, host.installKind, host.bin, secondInstalls, npmGlobalPrefix);
}

/** One check of `agentmbx.doctor/v1`, as reported. */
export interface AgentMbxDoctorCheck {
  /** Stable check-family id. */
  id: string;
  /** The instance (harness, project...), when the family repeats. */
  subject?: string;
  /** `ok`, `info`, `warn` or `fail`. */
  severity: string;
  /** Human text. */
  label: string;
  /** The repair step, when there is one. Displayed only. */
  fix?: string;
  /** Exact argv of the repair. Displayed only, never run by CLEO. */
  fix_command?: string[];
}

/** An `agentmbx.doctor/v1` document, as reported. */
export interface AgentMbxDoctorReport {
  /** Always {@link AGENTMBX_DOCTOR_SCHEMA}. */
  schema: string;
  /** The install's version. */
  version: string;
  /** Mailbox host name, `null` before setup. */
  host: string | null;
  /** Worst check severity. */
  status: 'ok' | 'warn' | 'fail';
  /** Every check. */
  checks: AgentMbxDoctorCheck[];
}

/**
 * Read `agentmbx doctor --json` as reported. Exit 0, 1 and 2 all carry the
 * document; an exit without one is an error, never a warning. Read-only.
 *
 * @param runner - Process runner (default the real CLI; absent when `CLEO_AGENTMBX_DISABLE=1`).
 * @returns The document, or a warning; never throws.
 */
export async function readAgentMbxDoctor(
  runner?: MbxRunner,
): Promise<
  { ok: true; report: AgentMbxDoctorReport } | { ok: false; missing: boolean; warning: string }
> {
  const r = await runnerOf(runner)(['doctor', '--json'], { timeoutMs: AGENTMBX_DOCTOR_TIMEOUT_MS });
  if (r.missing) return { ok: false, missing: true, warning: 'agentmbx is not installed' };
  const doc = parseObject(r.stdout);
  const status = doc?.['status'];
  if (
    doc?.['schema'] !== AGENTMBX_DOCTOR_SCHEMA ||
    (status !== 'ok' && status !== 'warn' && status !== 'fail') ||
    !Array.isArray(doc['checks'])
  ) {
    return {
      ok: false,
      missing: false,
      warning: `agentmbx doctor --json gave no ${AGENTMBX_DOCTOR_SCHEMA} document (exit ${r.exitCode ?? 'killed'}); upgrade agentmbx to >=${AGENTMBX_TESTED_MIN}`,
    };
  }
  const checks = doc['checks'].flatMap((c): AgentMbxDoctorCheck[] => {
    const rec = asRecord(c);
    const id = strOrNull(rec, 'id');
    const severity = strOrNull(rec, 'severity');
    if (rec === null || id === null || severity === null) return [];
    const subject = strOrNull(rec, 'subject');
    const fix = strOrNull(rec, 'fix');
    const argv = rec['fix_command'];
    const fixCommand =
      Array.isArray(argv) && argv.every((a) => typeof a === 'string') ? argv.map(String) : null;
    return [
      {
        id,
        ...(subject === null ? {} : { subject }),
        severity,
        label: strOrNull(rec, 'label') ?? '',
        ...(fix === null ? {} : { fix }),
        ...(fixCommand === null ? {} : { fix_command: fixCommand }),
      },
    ];
  });
  return {
    ok: true,
    report: {
      schema: AGENTMBX_DOCTOR_SCHEMA,
      version: strOrNull(doc, 'version') ?? '',
      host: strOrNull(doc, 'host'),
      status,
      checks,
    },
  };
}

/** Timeout of one adoption step (an npm upgrade or `agentmbx setup`). */
export const AGENTMBX_ADOPT_STEP_TIMEOUT_MS = 300_000;

/** Runs a non-agentmbx step (`npm ...`). Injected in tests. */
export type HostStepRunner = (
  argv: readonly string[],
  timeoutMs: number,
) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;

/** Real {@link HostStepRunner}: `execFile(argv[0], argv.slice(1))`. */
export const runHostStep: HostStepRunner = async (argv, timeoutMs) => {
  const { execFile } = await import('node:child_process');
  return new Promise((resolve) => {
    execFile(
      argv[0] as string,
      argv.slice(1),
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? err.code : 0;
        resolve({
          exitCode: typeof code === 'number' ? code : err ? null : 0,
          stdout: String(stdout),
          stderr: String(stderr) || (err && typeof code !== 'number' ? err.message : ''),
        });
      },
    );
  });
};

/** Timeout of `npm prefix -g`. */
const NPM_PREFIX_TIMEOUT_MS = 15_000;

/**
 * Plan with `npm prefix -g` known: {@link planAgentMbxAdoption}, after
 * reading the npm global prefix only when the plan could upgrade with npm (a
 * below-range install whose realpath has the global npm layout). Read-only.
 *
 * @param probe - What {@link probeAgentMbxHost} found.
 * @param stepRunner - Runs `npm prefix -g` (tests).
 * @returns The plan; never throws.
 */
export async function planHostAgentMbxAdoption(
  probe: AgentMbxHostProbe,
  stepRunner: HostStepRunner = runHostStep,
): Promise<AgentMbxAdoptionPlan> {
  const plan = planAgentMbxAdoption(probe);
  const bin =
    probe.state === 'found'
      ? probe.host.bin
      : probe.state === 'no-contract'
        ? probe.location.bin
        : null;
  if (plan.action !== 'upgrade-manually' || bin === null || npmPrefixOfBin(bin) === null)
    return plan;
  let prefix: string | null = null;
  try {
    const r = await stepRunner(['npm', 'prefix', '-g'], NPM_PREFIX_TIMEOUT_MS);
    const out = r.exitCode === 0 ? r.stdout.trim().split('\n').pop()?.trim() : '';
    if (out) {
      try {
        prefix = realpathSync(out);
      } catch {
        prefix = out;
      }
    }
  } catch {
    prefix = null;
  }
  return planAgentMbxAdoption(probe, prefix);
}

/** One step {@link adoptHostAgentMbx} ran. */
export interface AgentMbxAdoptionStep {
  /** The command, joined for display. */
  command: string;
  /** Exit code; `null` when killed or never started. */
  exitCode: number | null;
  /** Last lines of stderr, for the report. */
  stderr: string;
}

/** What {@link adoptHostAgentMbx} did. */
export interface AgentMbxAdoptionResult {
  /** The plan it followed. */
  plan: AgentMbxAdoptionPlan;
  /** True when only the plan was computed. */
  dryRun: boolean;
  /** Steps run, in order; stops at the first failure. */
  ran: AgentMbxAdoptionStep[];
  /** The version after an upgrade, re-probed. */
  versionAfter: string | null;
  /** The `agentmbx doctor --json` document after setup, as reported. */
  doctor: AgentMbxDoctorReport | null;
  /** True when every planned step succeeded and doctor confirms the matching daemon, or an above-range install was left alone. */
  ok: boolean;
}

/**
 * Adopt the host's agentmbx (ADR-100 section 2.2): probe it, upgrade an
 * npm install below range in place, run `agentmbx setup` ({@link AGENTMBX_SETUP_ARGS}), then read
 * `agentmbx doctor --json`. Never installs a second copy, never uninstalls,
 * and never runs a doctor check's `fix_command`.
 *
 * @param opts - `dryRun` computes the plan only; runners and the locator are injected in tests.
 * @returns What it did; never throws.
 */
export async function adoptHostAgentMbx(
  opts: {
    dryRun?: boolean;
    runner?: MbxRunner;
    stepRunner?: HostStepRunner;
    locate?: () => AgentMbxInstallLocation;
    expectedPlan?: AgentMbxAdoptionPlan;
  } = {},
): Promise<AgentMbxAdoptionResult> {
  const runner = runnerOf(opts.runner);
  const stepRunner = opts.stepRunner ?? runHostStep;
  const plan = await planHostAgentMbxAdoption(
    await probeAgentMbxHost(runner, opts.locate),
    stepRunner,
  );
  const result: AgentMbxAdoptionResult = {
    plan,
    dryRun: opts.dryRun === true,
    ran: [],
    versionAfter: plan.version,
    doctor: null,
    ok: plan.steps.length > 0 || plan.action === 'above-range',
  };
  if (opts.expectedPlan && JSON.stringify(plan) !== JSON.stringify(opts.expectedPlan)) {
    result.ok = false;
    return result;
  }
  if (result.dryRun || plan.steps.length === 0) return result;
  for (const argv of plan.steps) {
    const isDoctor = argv[0] === 'agentmbx' && argv[1] === 'doctor';
    if (isDoctor) {
      const doc = await readAgentMbxDoctor(runner);
      const daemon = doc.ok ? doc.report.checks.filter((check) => check.id === 'daemon') : [];
      // A valid doctor document may report that the old daemon still listens. An upgraded
      // CLI alone is not a working adoption. Never run a doctor fix command automatically.
      const confirmed =
        doc.ok &&
        doc.report.version === result.versionAfter &&
        daemon.length === 1 &&
        daemon[0]?.severity === 'ok';
      result.ran.push({
        command: argv.join(' '),
        exitCode: confirmed ? 0 : 1,
        stderr: !doc.ok
          ? doc.warning
          : confirmed
            ? ''
            : doc.report.version !== result.versionAfter
              ? 'AgentMBX doctor version differs from the selected install'
              : daemon.length !== 1
                ? 'AgentMBX doctor did not verify one matching daemon'
                : (daemon[0]?.label ?? 'AgentMBX doctor did not verify the matching daemon'),
      });
      result.doctor = doc.ok ? doc.report : null;
      if (!confirmed) result.ok = false;
      continue;
    }
    const r =
      argv[0] === 'agentmbx'
        ? await runner(argv.slice(1), { timeoutMs: AGENTMBX_ADOPT_STEP_TIMEOUT_MS })
        : await stepRunner(argv, AGENTMBX_ADOPT_STEP_TIMEOUT_MS);
    result.ran.push({
      command: argv.join(' '),
      exitCode: r.exitCode,
      stderr: r.stderr.trim().split('\n').slice(-5).join('\n'),
    });
    if (r.exitCode !== 0) {
      result.ok = false;
      return result;
    }
    if (argv[0] === 'npm') {
      const after = await probeAgentMbxHost(runner, opts.locate);
      result.versionAfter = after.state === 'found' ? after.host.version : null;
      const target = plan.upgradeTarget;
      const host = after.state === 'found' ? after.host : null;
      // npm can exit 0 while a changed PATH/launcher resolves another install.
      // Check the exact approved real entry and global prefix before setup,
      // not merely the version of whichever executable now answers.
      const failure =
        !host ||
        !target ||
        host.installKind !== 'npm' ||
        host.bin === null ||
        npmGlobalInstallPrefix(host.bin, target.prefix) === null ||
        samePrefixForm(host.bin) !== target.bin
          ? 'AgentMBX post-upgrade install identity differs from the verified npm target; setup was not run'
          : !mbxVersionAtLeast(host.version, AGENTMBX_MANAGED_MIN) ||
              mbxVersionAtLeast(host.version, AGENTMBX_TESTED_CEILING)
            ? 'AgentMBX post-upgrade version is outside the managed range; setup was not run'
            : null;
      if (failure !== null) {
        result.ran.push({ command: 'agentmbx version --json', exitCode: 1, stderr: failure });
        result.ok = false;
        return result;
      }
    }
  }
  return result;
}

/**
 * Maintain the one existing AgentMBX install during CLEO login or upgrade.
 * Only a positively recognized, below-floor global npm install may be updated.
 * A changed plan is refused; the old identity/store and signed policies remain
 * in place. No new installation, service takeover or fresh-install undo.
 *
 * A launcher whose Node or package was deleted is no install to update, unless it still runs and
 * npm can update it: `cleo login nexus` repairs it with {@link setUpBundledAgentMbx} (T16755).
 */
export async function maintainExistingAgentMbx(opts: {
  confirm: (plan: AgentMbxAdoptionPlan) => Promise<boolean>;
  onStart?: () => void;
  runner?: MbxRunner;
  stepRunner?: HostStepRunner;
  locate?: () => AgentMbxInstallLocation;
  env?: NodeJS.ProcessEnv;
  homeRedirected?: () => boolean;
  /** The caller runs {@link setUpBundledAgentMbx} next: leave a dead launcher to it, with `null`. */
  repairNext?: boolean;
  /** Finds a launcher that points at deleted files (tests). */
  deadLauncher?: () => AgentMbxDeadLauncher | null;
}): Promise<NexusAgentMbxSetupResult | null> {
  const env = opts.env ?? process.env;
  if (env['CLEO_AGENTMBX_DISABLE'] === '1' || env['CLEO_AGENTMBX_BIN']?.trim()) return null;
  if ((opts.homeRedirected ?? isHomeRedirected)()) return null;
  let previousVersion: string | null = null;
  const result = (
    state: 'done' | 'declined' | 'failed',
    version: string | null,
    reason: string | null,
  ): NexusAgentMbxSetupResult => ({
    // Existing install: never expose the fresh-install undo command.
    kind: 'upgrade',
    previousVersion,
    state,
    installed: state === 'done',
    version,
    reason,
    restart: [],
    ...(state !== 'done' && { fix: 'cleo upgrade agentmbx' }),
  });
  /** An install that cannot be updated here; a dead launcher is the cause, not its version. */
  const notUpdated = (version: string | null, reason: string): NexusAgentMbxSetupResult | null => {
    const dead = (opts.deadLauncher ?? findDeadAgentMbxLauncher)();
    if (dead === null) return result('failed', version, reason);
    if (opts.repairNext) return null;
    const why = `the agentmbx command at ${dead.path} needs ${dead.gone}, which no longer exists`;
    return { ...result('failed', version, why), fix: SETUP_AGAIN };
  };
  try {
    const { runner } = opts;
    const preview = await adoptHostAgentMbx({ ...opts, dryRun: true });
    const plan = preview.plan;
    previousVersion = plan.version;
    if (plan.action === 'absent' || plan.action === 'above-range') return null;
    if (plan.action === 'adopt') {
      const doctor = await readAgentMbxDoctor(runner);
      const daemon = doctor.ok ? doctor.report.checks.filter((check) => check.id === 'daemon') : [];
      return doctor.ok &&
        doctor.report.version === plan.version &&
        daemon.length === 1 &&
        daemon[0]?.severity === 'ok'
        ? null
        : notUpdated(
            plan.version,
            'AgentMBX is installed, but its matching daemon is not verified. Run agentmbx doctor; no listener was restarted.',
          );
    }
    if (plan.action !== 'upgrade') return notUpdated(plan.version, plan.reason);
    if (!(await opts.confirm(plan)))
      return result('declined', plan.version, 'Existing AgentMBX update was not approved');
    opts.onStart?.();
    const adopted = await adoptHostAgentMbx({ ...opts, expectedPlan: plan });
    if (!adopted.ok)
      return result(
        'failed',
        adopted.versionAfter,
        adopted.ran.at(-1)?.stderr ||
          'AgentMBX upgrade plan changed or daemon verification failed; no automatic retry',
      );
    return result('done', adopted.versionAfter, null);
  } catch (err) {
    return result('failed', previousVersion, err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// In-process modules (agentmbx/core, agentmbx/relay)
// ---------------------------------------------------------------------------

/** The modules agentmbx publishes for in-process use: file under `dist/` and the first version that has it. */
export const AGENTMBX_MODULES = {
  core: { file: 'core.js', min: '0.5.64' },
  relay: { file: 'relay-stateless.js', min: '0.5.65' },
} as const;

/** Name of an in-process agentmbx module. */
export type AgentMbxModuleName = keyof typeof AGENTMBX_MODULES;

/** What {@link chooseAgentMbxModule} reads. Injected in tests. */
export interface AgentMbxModuleIo {
  /** The host install the agentmbx command runs. */
  locate: () => AgentMbxInstallLocation;
  /** `version` of the package.json in a package directory, or `null`. */
  readVersion: (pkgDir: string) => string | null;
  /** Directory of the agentmbx copy `@cleocode/cleo` depends on, or `null`. */
  bundledDir: () => string | null;
  /** The daemon as that copy's `version --json` reports it, or `null` when it gave no document. */
  bundledDaemon: (pkgDir: string) => Promise<{
    reachable: boolean;
    version: string | null;
    /** Other agentmbx commands it found, also outside the PATH. */
    others?: string[];
    /** The message store of this computer, when there is one, also while it is locked. */
    store?: string | null;
  } | null>;
}

/** The copy {@link chooseAgentMbxModule} picked, or why none may load. */
export type AgentMbxModuleChoice =
  | { ok: true; specifier: string; version: string | null; origin: 'override' | 'host' | 'bundled' }
  | { ok: false; reason: string };

const realModuleIo: AgentMbxModuleIo = {
  locate: () => locateAgentMbxInstall(),
  readVersion: (dir) => {
    try {
      return strOrNull(parseObject(readFileSync(join(dir, 'package.json'), 'utf8')), 'version');
    } catch {
      return null;
    }
  },
  bundledDir: () => {
    try {
      return dirname(createRequire(import.meta.url).resolve('agentmbx/package.json'));
    } catch {
      return null;
    }
  },
  bundledDaemon: (dir) =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        [join(dir, 'bin', 'agentmbx.js'), 'version', '--json'],
        { timeout: AGENTMBX_VERSION_TIMEOUT_MS },
        (_err, stdout) => {
          const doc = parseObject(String(stdout));
          if (doc?.['schema'] !== AGENTMBX_VERSION_SCHEMA) return resolve(null);
          const daemon = asRecord(doc['daemon']);
          const host = parseAgentMbxVersion(String(stdout));
          // `schema_version` is null for a locked store too, so the file itself decides.
          const store = host?.storePath ?? null;
          resolve({
            reachable: daemon?.['reachable'] === true,
            version: strOrNull(daemon, 'version'),
            others: host?.otherInstalls.map(({ path }) => path) ?? [],
            store: store !== null && existsSync(store) ? store : null,
          });
        },
      );
    }),
};

/**
 * Pick the agentmbx copy an in-process module loads from, so CLEO never runs a
 * second copy beside the host's install (ADR-100 invariant 2):
 *
 * 1. an explicit override (a path is version-checked against the module minimum);
 * 2. the host install the agentmbx command runs, whatever its version above the
 *    module minimum; a host install that cannot serve the module is refused,
 *    never replaced by the bundled copy;
 * 3. only with no host install, the copy `@cleocode/cleo` depends on, when it is
 *    in {@link AGENTMBX_TESTED_RANGE} and no daemon of another version answers.
 *
 * @param name - The module.
 * @param override - Specifier or absolute path from the module's override env var.
 * @param io - Reads (tests).
 * @returns The specifier to import and its version, or why none may load.
 */
export async function chooseAgentMbxModule(
  name: AgentMbxModuleName,
  override: string | undefined,
  io: AgentMbxModuleIo = realModuleIo,
): Promise<AgentMbxModuleChoice> {
  const { file, min } = AGENTMBX_MODULES[name];
  const below = (v: string | null): boolean => v === null || !mbxVersionAtLeast(v, min);
  const spec = override?.trim();
  if (spec) {
    if (!spec.startsWith('/'))
      return { ok: true, origin: 'override', version: null, specifier: spec };
    const version = io.readVersion(dirname(dirname(spec)));
    if (version !== null && below(version)) {
      return { ok: false, reason: `override ${spec} is agentmbx ${version}, below ${min}` };
    }
    return { ok: true, origin: 'override', version, specifier: pathToFileURL(spec).href };
  }
  const host = io.locate();
  if (host.bin !== null) {
    if (host.installKind === 'sea' || host.installKind === 'mise') {
      return {
        ok: false,
        reason: `the host agentmbx at ${host.bin} has no in-process ${name} module; point the override at its dist/${file}`,
      };
    }
    const dir = dirname(dirname(host.bin));
    const version = io.readVersion(dir);
    if (below(version)) {
      return {
        ok: false,
        reason: `the host agentmbx at ${dir} is ${version ?? 'of unknown version'}, below ${min}; run cleo upgrade agentmbx`,
      };
    }
    return {
      ok: true,
      origin: 'host',
      version,
      specifier: pathToFileURL(join(dir, 'dist', file)).href,
    };
  }
  const dir = io.bundledDir();
  const version = dir === null ? null : io.readVersion(dir);
  if (dir === null || version === null) {
    return {
      ok: false,
      reason: `agentmbx is not installed; install it once with: ${AGENTMBX_INSTALL_COMMAND}`,
    };
  }
  if (
    !mbxVersionAtLeast(version, AGENTMBX_TESTED_MIN) ||
    mbxVersionAtLeast(version, AGENTMBX_TESTED_CEILING)
  ) {
    return {
      ok: false,
      reason: `the bundled agentmbx ${version} is outside ${AGENTMBX_TESTED_RANGE}`,
    };
  }
  const daemon = await io.bundledDaemon(dir);
  if (daemon === null) {
    return {
      ok: false,
      reason: `the bundled agentmbx ${version} gave no ${AGENTMBX_VERSION_SCHEMA} document`,
    };
  }
  if (daemon.reachable && daemon.version !== version) {
    return {
      ok: false,
      reason: `an agentmbx daemon ${daemon.version ?? '(version unknown)'} runs beside the bundled ${version}; use that install`,
    };
  }
  return {
    ok: true,
    origin: 'bundled',
    version,
    specifier: pathToFileURL(join(dir, 'dist', file)).href,
  };
}

// ---------------------------------------------------------------------------
// First set-up of the bundled copy (T16649)
// ---------------------------------------------------------------------------

/** The next step after a set-up that did not happen: the same command again. */
const SETUP_AGAIN = 'cleo login nexus';

/** Agents `agentmbx setup` writes to, by the name in its result table. */
const SETUP_AGENTS: Readonly<Record<string, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  kimi: 'Kimi',
  grok: 'Grok',
  hermes: 'Hermes',
  agy: 'Antigravity',
};

/** A launcher that names a Node or an AgentMBX that was deleted (T16755). */
export interface AgentMbxDeadLauncher {
  /** The launcher. */
  path: string;
  /** What it names and no longer exists. */
  gone: string;
  /** Whether the copy `@cleocode/cleo` brings wrote it, and not an install of the person. */
  bundled: boolean;
}

/** True only when the path certainly does not exist: one that cannot be read, or lies on a disk that is not there now, may still be there. */
function isGone(path: string): boolean {
  const disk = /^\/(?:Volumes|mnt|(?:run\/)?media\/[^/]+)\/[^/]+/.exec(path)?.[0];
  if (disk !== undefined && !existsSync(disk)) return false;
  try {
    statSync(path);
    return false;
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? err.code : null;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/**
 * Find a launcher of `agentmbx setup` whose Node or package was deleted, as after a switch of Node.
 * Reads files only.
 *
 * @param home - Home directory (os.homedir()).
 * @returns The launcher, or `null` when there is none, it is whole, or it cannot be judged.
 * @task T16755
 */
export function findDeadAgentMbxLauncher(home: string = homedir()): AgentMbxDeadLauncher | null {
  const path = launcherPath(home);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  if (!text.includes('# agentmbx launcher (T728)')) return null;
  const sea = launcherLine(text, 'AGENTMBX_SEA');
  const node = launcherLine(text, 'AGENTMBX_NODE');
  const entry = launcherLine(text, 'AGENTMBX_ENTRY');
  if (sea !== null) return isGone(sea) ? { path, gone: sea, bundled: false } : null;
  if (node === null || entry === null) return null;
  const gone = [node, entry].find(isGone);
  if (gone === undefined) return null;
  return { path, gone, bundled: entry.includes('/@cleocode/cleo/node_modules/agentmbx/') };
}

/** Options for {@link setUpBundledAgentMbx}. */
export interface AgentMbxSetupOptions {
  /**
   * Whether to go on. Called once, only when there is something to set up and it can be done;
   * `again` when an earlier set-up points at deleted files.
   */
  confirm: (again: boolean) => Promise<boolean>;
  /** Called right before the set-up starts. */
  onStart?: () => void;
  /** File and process reads (tests). */
  io?: AgentMbxModuleIo;
  /** Runs the set-up (tests). */
  stepRunner?: HostStepRunner;
  /** Finds a launcher that points at deleted files (tests). */
  deadLauncher?: () => AgentMbxDeadLauncher | null;
  /** Environment. @defaultValue process.env */
  env?: NodeJS.ProcessEnv;
}

/** The agents whose rows in the result table of `agentmbx setup` say that a file changed. */
function changedAgents(stdout: string): string[] {
  const found = [...stdout.matchAll(/^(\w+) +(?:added|updated) /gm)].map(
    ([, id]) => SETUP_AGENTS[id ?? ''],
  );
  return [...new Set(found)].filter((name) => name !== undefined);
}

/** A path with its links resolved, or as it is when it does not exist. */
function resolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Whether CLEO_HOME, or HOME itself, points away from the home of this account, as in a trial or a
 * test. A set-up still changes the agents and services of the real one.
 *
 * @param homes - Each home in use beside the one it should be (tests).
 * @returns True when one differs.
 * @task T16649
 */
export function isHomeRedirected(
  homes: () => readonly (readonly [used: string, own: string])[] = () => [
    [getCleoHome(), getDefaultCleoHome()],
    [homedir(), userInfo().homedir],
  ],
): boolean {
  try {
    return homes().some(([used, own]) => resolved(used) !== resolved(own));
  } catch {
    // A container account without an entry has no other home to protect.
    return false;
  }
}

/** The line of a failed set-up that says why. It reports most failures on stdout. */
function setupFailure(r: Awaited<ReturnType<HostStepRunner>>): string {
  // The app on macOS is only a helper for an owner key: that it was not updated stops nothing. Of the
  // result table only an error is a reason: a row "claude  skipped  -  -  not found" is no failure.
  const lines = `${r.stdout}\n${r.stderr}`
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        !line.startsWith('app: ') &&
        !/^\w+ +(?:added|updated|removed|unchanged|skipped|manual) /.test(line),
    );
  const line =
    lines.find((text) => /fail|error|could not|cannot|skipped|no daemon answers/i.test(text)) ??
    lines.findLast((text) => text !== '');
  return (line ?? `agentmbx setup ended with ${r.exitCode ?? 'no answer in time'}`).slice(0, 300);
}

/**
 * Set up the agentmbx copy `@cleocode/cleo` brings, on a computer that has none: npm puts only
 * CLEO's own commands on PATH, so nothing else would ever start it. Its own `setup` writes the
 * launcher CLEO then finds, the background service and the tools of the agents here.
 *
 * An install of the person, also one outside the PATH, a daemon or a message store without a
 * command, `CLEO_AGENTMBX_BIN` and `CLEO_AGENTMBX_DISABLE=1` are left as they are.
 *
 * A launcher of an earlier set-up by CLEO whose Node or package was deleted is set up again from
 * the present copy, and then asked whether it runs (T16755). One of another install is only named.
 *
 * @param opts - The question, and test seams.
 * @returns What happened, or `null` when there was nothing to set up. Never throws.
 * @task T16649
 */
export async function setUpBundledAgentMbx(
  opts: AgentMbxSetupOptions,
): Promise<NexusAgentMbxSetupResult | null> {
  const {
    io = realModuleIo,
    stepRunner = runHostStep,
    deadLauncher = findDeadAgentMbxLauncher,
    env = process.env,
  } = opts;
  let version: string | null = null;
  const no = (
    state: 'declined' | 'failed',
    reason: string,
    fix: string,
    installed = false,
  ): NexusAgentMbxSetupResult => ({ state, installed, version, reason, restart: [], fix });
  try {
    if (env['CLEO_AGENTMBX_DISABLE'] === '1' || env['CLEO_AGENTMBX_BIN']?.trim()) return null;
    const dead = deadLauncher();
    /** What the launcher itself answers now, or `null` when it does not run. */
    const ask = async (path: string): Promise<AgentMbxHostVersion | null> => {
      const r = await stepRunner([path, 'version', '--json'], AGENTMBX_VERSION_TIMEOUT_MS);
      return r.exitCode === 0 ? parseAgentMbxVersion(r.stdout) : null;
    };
    if (dead === null && io.locate().bin !== null) return null;
    // It may have found another Node by itself. The service has no such search when it starts.
    const alive = dead && (await ask(dead.path));
    if (dead && alive?.daemonReachable)
      return {
        ...no(
          'failed',
          `${dead.gone} no longer exists; AgentMBX works now, but may not start again after this computer restarts`,
          `"${dead.path}" ${AGENTMBX_SETUP_ARGS.join(' ')}`,
          true,
        ),
        command: dead.path,
      };
    const dir = io.bundledDir();
    version = dir === null ? null : io.readVersion(dir);
    const outside =
      version === null ||
      !mbxVersionAtLeast(version, AGENTMBX_TESTED_MIN) ||
      mbxVersionAtLeast(version, AGENTMBX_TESTED_CEILING);
    if (dir === null || outside)
      return no(
        'failed',
        `this CLEO install brings no agentmbx in ${AGENTMBX_TESTED_RANGE}`,
        AGENTMBX_INSTALL_COMMAND,
      );
    // npx and dlx delete their copy again, and the launcher and the service would point at it.
    if (/[\\/](?:_npx|dlx[^\\/]*)[\\/]/.test(dir))
      return no(
        'failed',
        'CLEO runs from a temporary copy',
        'npm install -g @cleocode/cleo && cleo login nexus',
      );
    const daemon = await io.bundledDaemon(dir);
    if (daemon === null)
      return no('failed', `the bundled agentmbx ${version} does not start`, SETUP_AGAIN);
    const entry = join(dir, 'bin', 'agentmbx.js');
    // cmd.exe and PowerShell both take a command that starts without a quote.
    const direct = `${process.platform === 'win32' ? 'node' : `"${process.execPath}"`} "${entry}"`;
    const byHand = [AGENTMBX_INIT_ARGS, AGENTMBX_SETUP_ARGS]
      .map((args) => `${direct} ${args.join(' ')}`)
      .join(' && ');
    const [other] = daemon.others ?? [];
    if (dead !== null) {
      const why = `the agentmbx command at ${dead.path} needs ${dead.gone}, which no longer exists`;
      if (other !== undefined)
        return no(
          'failed',
          `${why}; agentmbx is also installed at ${other}, so it was left as it is`,
          `"${other}" ${AGENTMBX_SETUP_ARGS.join(' ')}`,
        );
      if (daemon.reachable)
        return no(
          'failed',
          `${why}; AgentMBX still runs until this computer restarts, so it was left as it is`,
          byHand,
        );
      if (!dead.bundled)
        // One that found another Node sets its own copy up again, and can be linked now.
        return no(
          'failed',
          `${why}; CLEO did not set it up, so it was left as it is`,
          alive ? `"${dead.path}" ${AGENTMBX_SETUP_ARGS.join(' ')}` : byHand,
          alive !== null,
        );
    }
    if (daemon.reachable)
      return no(
        'failed',
        `agentmbx ${daemon.version ?? '(version unknown)'} already runs here, but its command is not on PATH; it was left as it is`,
        'put its command on PATH, then run cleo login nexus',
      );
    if (other !== undefined)
      return no(
        'failed',
        `agentmbx is installed at ${other}, but it is not on PATH; it was left as it is`,
        `put ${dirname(other)} on PATH, then run cleo login nexus`,
      );
    // An earlier set-up has mail; setting it up again keeps it.
    if (daemon.store && dead === null)
      return no(
        'failed',
        `there is AgentMBX mail at ${daemon.store}, but no agentmbx command; it was left as it is`,
        byHand,
      );
    if (!(await opts.confirm(dead !== null)))
      return no('declined', 'AgentMBX was not set up', SETUP_AGAIN);
    opts.onStart?.();
    const run = (args: readonly string[]) =>
      stepRunner([process.execPath, entry, ...args], AGENTMBX_ADOPT_STEP_TIMEOUT_MS);
    // Without it the set-up below would open the port to the local network.
    const init = await run(AGENTMBX_INIT_ARGS);
    if (init.exitCode !== 0) return no('failed', setupFailure(init), byHand);
    const r = await run(AGENTMBX_SETUP_ARGS);
    const restart = changedAgents(r.stdout);
    // A server without a user service manager: agentmbx says so, and ends with 0 in 0.5.131 and
    // with 1 since 0.5.132. Setting it up again would not help, so this comes before the exit code.
    const told = /^daemon: (.*no background service was installed)/m.exec(r.stdout)?.[1];
    const noService =
      told && process.platform === 'win32'
        ? 'agentmbx installs no background service on Windows yet'
        : told;
    const undoWith = (command: string): string =>
      [
        `${command} setup --uninstall --yes`,
        ...(noService ? [] : [`${command} daemon uninstall`]),
      ].join(' && ');
    const keepWith = (command: string): string =>
      `start it yourself and keep it running, for example from your init system: ${command} daemon`;
    // Checked, not taken from the exit code: the launcher names files that exist, and it runs.
    const now = dead && deadLauncher() === null ? await ask(dead.path) : null;
    if (dead !== null && now === null)
      return {
        ...no(
          'failed',
          r.exitCode === 0
            ? 'AgentMBX was set up again, but its command still does not run'
            : setupFailure(r),
          byHand,
        ),
        restart,
        ...(restart.length > 0 && { undo: undoWith(direct) }),
      };
    if (io.locate().bin === null)
      // Also every set-up on Windows, where agentmbx writes no launcher: the agents run this copy.
      return {
        ...no(
          'failed',
          noService ??
            (r.exitCode === 0 ? 'agentmbx setup left no command CLEO can run' : setupFailure(r)),
          // The next sign-in would find the mail store and leave it alone.
          noService ? keepWith(direct) : r.exitCode === 0 ? AGENTMBX_INSTALL_COMMAND : byHand,
        ),
        restart,
        ...(restart.length > 0 && { undo: undoWith(direct) }),
      };
    const command = resolveAgentMbxBin(env);
    const app = /^app: installed (\S+\.app)/m.exec(r.stdout)?.[1];
    const made = {
      restart,
      command,
      ...(app && { app: `~/Applications/${app}` }),
      ...(dead && { again: true }),
      undo: undoWith(`"${command}"`),
    };
    if (noService) {
      const keep = keepWith(`"${command}"`);
      return { ...no('failed', noService, keep, true), ...made };
    }
    if (r.exitCode !== 0) {
      // The command is there now, so a second sign-in would take it for the person's own.
      const again = `"${command}" ${AGENTMBX_SETUP_ARGS.join(' ')}`;
      return { ...no('failed', setupFailure(r), again, true), ...made };
    }
    if (now && !now.daemonReachable)
      return {
        ...no(
          'failed',
          'AgentMBX was set up again, but its background service does not answer',
          `"${command}" daemon install`,
          true,
        ),
        ...made,
      };
    return { state: 'done', installed: true, version, reason: null, ...made };
  } catch (err) {
    return no('failed', err instanceof Error ? err.message : String(err), SETUP_AGAIN);
  }
}
