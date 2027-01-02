/**
 * CLEO Goal runtime (T13819, T13820): `cleo doctor` reports the bin, its
 * version and status schema without touching the network (npm only on
 * opt-in), an `ocg` that is not CLEO Goal is never run, and `cleo goal
 * install` drives a fake `cleo-goal` bin per harness, writing project config
 * only.
 *
 * @task T13819
 * @task T13820
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkGoalRuntime } from '../../system/health.js';
import {
  goalTickCommand,
  inspectGoalRuntime,
  installGoalForHarness,
  readGoalStatus,
} from '../runtime.js';

let dir: string;

/** Write an executable `/bin/sh` script named `name` into `into` (default the fake PATH dir). */
function bin(name: string, body: string, into: string = dir): string {
  const file = join(into, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

/** An `ocg` installed by the `@cleocode/goal` package; returns its bin dir. */
function packagedOcg(body: string): string {
  const pkg = join(dir, 'node_modules', '@cleocode', 'goal');
  mkdirSync(join(pkg, 'bin'), { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@cleocode/goal' }));
  bin('ocg', body, join(pkg, 'bin'));
  return join(pkg, 'bin');
}

const INSTALL_V1 =
  '{"schemaVersion":1,"action":"installed","file":".opencode/opencode.json","spec":"github:kryptobaseddev/opencode-goal#v0.8.0","plugins":["github:kryptobaseddev/opencode-goal#v0.8.0"]}';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-goal-bin-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('cleo doctor goal_runtime check', () => {
  it('explains how to provision signing when an orchestrator cannot close a goal', async () => {
    bin(
      'cleo-goal',
      'case "$1" in --version) echo "cleo-goal 0.5.0";; *) echo \'{"schemaVersion":1,"goal":null,"status":"none"}\';; esac',
    );
    vi.stubEnv('PATH', dir);
    vi.stubEnv('CLEO_HOME', dir);
    vi.stubEnv('CLEO_AGENT_ROLE', 'orchestrator');
    vi.stubEnv('CLEO_SIGNING_BROKER_SOCKET', undefined);
    expect(await checkGoalRuntime(dir)).toMatchObject({
      status: 'warning',
      message: expect.stringContaining('signing broker'),
      fix: expect.stringMatching(/cleo orchestrate lead .*CLEO_SIGNING_BROKER_SOCKET/),
    });
  });

  it('bare doctor never spawns npm; --check-updates does', async () => {
    bin('npm', `: > "${dir}/npm-ran"; echo 0.6.0`);
    bin(
      'cleo-goal',
      'case "$1" in --version) echo "cleo-goal 0.5.0";; *) echo \'{"schemaVersion":1,"goal":null,"status":"none"}\';; esac',
    );
    vi.stubEnv('PATH', dir);
    const bare = await checkGoalRuntime(dir);
    expect(bare).toMatchObject({ status: 'ok', details: { version: '0.5.0', latest: null } });
    expect(existsSync(join(dir, 'npm-ran'))).toBe(false);
    const opted = await checkGoalRuntime(dir, { checkUpdates: true });
    expect(opted).toMatchObject({ status: 'warning', details: { latest: '0.6.0' } });
    expect(existsSync(join(dir, 'npm-ran'))).toBe(true);
  });

  it('accepts an ocg from the @cleocode/goal package and reports a newer npm release', () => {
    const binDir = packagedOcg('echo "cleo-goal 0.5.0"');
    bin('npm', 'echo 0.6.0');
    expect(inspectGoalRuntime({ PATH: `${binDir}:${dir}` }, { checkUpdates: true })).toEqual({
      bin: join(binDir, 'ocg'),
      foreign: null,
      version: '0.5.0',
      latest: '0.6.0',
      updateAvailable: true,
    });
    expect(goalTickCommand({ PATH: binDir })).toBe(`${join(binDir, 'ocg')} tick`);
  });

  it('never runs an ocg that is not CLEO Goal, and says so', async () => {
    const foreign = bin('ocg', `: > "${dir}/ocg-ran"`);
    vi.stubEnv('PATH', dir);
    const check = await checkGoalRuntime(dir);
    expect(check.status).toBe('warning');
    expect(check.message).toContain(`found ${foreign}, which is not CLEO Goal`);
    expect(existsSync(join(dir, 'ocg-ran'))).toBe(false);
    const install = await installGoalForHarness(dir, 'opencode', { PATH: dir });
    expect(install.success ? null : install.error.code).toBe('E_GOAL_RUNTIME_MISSING');
    expect(existsSync(join(dir, 'ocg-ran'))).toBe(false);
  });

  it('treats a missing bin and an unpublished package as info, not a failure', async () => {
    bin('npm', 'echo "npm error 404 Not Found" >&2; exit 1');
    vi.stubEnv('PATH', dir);
    const check = await checkGoalRuntime(dir, { checkUpdates: true });
    expect(check.status).toBe('ok');
    expect(check.message).toContain('not installed (not found on npm)');
    expect(check.fix).toBeUndefined();
  });
});

describe('cleo-goal status --json', () => {
  it('reads a no-goal status and refuses an unknown schemaVersion', async () => {
    bin('cleo-goal', 'echo \'{"schemaVersion":1,"goal":null,"runId":null,"status":"none"}\'');
    expect(await readGoalStatus(dir, { PATH: dir })).toMatchObject({
      success: true,
      data: { status: 'none' },
    });
    bin('cleo-goal', 'echo \'{"schemaVersion":2,"goal":null}\'');
    const refused = await readGoalStatus(dir, { PATH: dir });
    expect(refused.success ? null : refused.error.code).toBe('E_GOAL_RUNTIME_SCHEMA');
    expect(refused.success ? '' : refused.error.fix).not.toContain('@latest');
  });

  it('T15665: preserves the last criterion of a complete large spawned status', async () => {
    const criteria = Array.from({ length: 117 }, (_, i) => ({
      id: `C${i + 1}`,
      statement: 'retain '.repeat(90),
    }));
    const body = JSON.stringify({ schemaVersion: 1, goal: 'large', status: 'running', criteria });
    expect(Buffer.byteLength(body)).toBeGreaterThan(71_000);
    bin('cleo-goal', `printf '%s' '${body}'`);
    const result = await readGoalStatus(dir, { PATH: dir });
    if (!result.success) throw new Error(result.error.message);
    expect(result.data.criteria).toEqual(criteria);
  });

  it('T15665: diagnoses an incomplete 64 KiB reply without prescribing a global upgrade', async () => {
    const prefix = '{"schemaVersion":1,"goal":"large","criteria":["'.padEnd(65_536, 'x');
    bin('cleo-goal', `printf '%s' '${prefix}'`);
    const result = await readGoalStatus(dir, { PATH: dir });
    if (result.success) throw new Error('Expected a truncated status to fail');
    expect(result.error.code).toBe('E_GOAL_RUNTIME_FAILED');
    expect(result.error.message).toContain('65536 bytes');
    expect(result.error.message).not.toContain('xxxx');
    expect(result.error.fix).toContain('--version');
    expect(result.error.fix).not.toContain('@latest');
  });

  it('passes an unjudged criterion through with null by and detail (T13870)', async () => {
    const live = {
      schemaVersion: 1,
      goal: 'g',
      status: 'running',
      criteria: [
        {
          id: 'C1',
          statement: 's',
          status: 'unknown',
          essential: true,
          invariant: false,
          by: null,
          detail: null,
        },
      ],
    };
    bin('cleo-goal', `echo '${JSON.stringify(live)}'`);
    const read = await readGoalStatus(dir, { PATH: dir });
    expect(read.success && read.data.criteria[0]).toEqual(live.criteria[0]);
  });

  it('doctor reports the goal as unknown when status --json is slow', async () => {
    bin(
      'cleo-goal',
      'case "$1" in --version) echo "cleo-goal 0.8.0";; *) exec /bin/sleep 5;; esac',
    );
    vi.stubEnv('PATH', dir);
    const check = await checkGoalRuntime(dir);
    expect(check).toMatchObject({ status: 'ok', details: { version: '0.8.0', goalStatus: null } });
    expect(check.message).toContain('goal unknown');
  });
});

describe('cleo goal install --harness', () => {
  it('opencode: runs install --project --json in the project and accepts schemaVersion 1', async () => {
    bin('cleo-goal', `echo "$@" > "$PWD/args"; echo '${INSTALL_V1}'`);
    const result = await installGoalForHarness(dir, 'opencode', { PATH: dir });
    expect(result).toEqual({
      success: true,
      data: { harness: 'opencode', bin: join(dir, 'cleo-goal'), goal: JSON.parse(INSTALL_V1) },
    });
    expect(readFileSync(join(dir, 'args'), 'utf-8').trim()).toBe('install --project --json');
  });

  it('opencode: --dry-run passes through and reports the planned action (T13869)', async () => {
    const planned = INSTALL_V1.replace('"installed"', '"dry-run"');
    bin('cleo-goal', `echo "$@" > "$PWD/args"; echo '${planned}'`);
    const result = await installGoalForHarness(dir, 'opencode', { PATH: dir }, { dryRun: true });
    expect(result.success && result.data.goal?.action).toBe('dry-run');
    expect(readFileSync(join(dir, 'args'), 'utf-8').trim()).toBe(
      'install --project --json --dry-run',
    );
    const claude = await installGoalForHarness(dir, 'claude', { PATH: dir }, { dryRun: true });
    expect(claude.success ? null : claude.error.code).toBe('E_VALIDATION');
    expect(existsSync(join(dir, '.claude'))).toBe(false);
  });

  it.each([
    ['schemaVersion 2', `echo '{"schemaVersion":2,"action":"installed"}'`, 'schemaVersion 2'],
    ['plain text', 'echo "plugin added"', 'non-JSON output: plugin added'],
    [
      'an exit-1 error',
      `echo '{"schemaVersion":1,"error":"opencode.json is not valid JSON"}'; exit 1`,
      'opencode.json is not valid JSON',
    ],
  ])('opencode: refuses %s with E_GOAL_INSTALL_FAILED', async (_name, body, cause) => {
    bin('cleo-goal', body);
    const result = await installGoalForHarness(dir, 'opencode', { PATH: dir });
    expect(result.success ? null : result.error.code).toBe('E_GOAL_INSTALL_FAILED');
    expect(result.success ? null : result.error.message).toContain(cause);
  });

  it.each([
    ['claude', 'project', '.claude/settings.local.json'],
    ['antigravity', 'project', '.agents/hooks.json'],
    // Codex's hooks are user-global, trusted once per machine (T14999).
    ['codex', 'home', '.codex/hooks.json'],
  ] as const)('%s: installs only the Stop dispatcher, in its %s config', async (harness, where, file) => {
    const home = join(dir, 'home');
    const project = join(dir, 'project');
    mkdirSync(home);
    mkdirSync(project);
    vi.stubEnv('HOME', home);
    vi.stubEnv('CLAUDE_HOME', undefined);
    vi.stubEnv('CODEX_HOME', undefined);
    vi.stubEnv('XDG_CONFIG_HOME', undefined);
    bin('cleo-goal', 'exit 0');
    const result = await installGoalForHarness(project, harness, { PATH: dir });
    expect(result.success && result.data.delivery?.status).toBe('installed');
    const config = readFileSync(join(where === 'home' ? home : project, file), 'utf-8');
    expect(config).toContain('cleo hook stop');
    expect(config).not.toContain('PreToolUse');
    // The answer says at once that Codex skips the entry until it is trusted (T16503).
    const notice = result.success ? result.data.notice : undefined;
    if (harness === 'codex') expect(notice).toMatch(/skips.*\/hooks/);
    else expect(notice).toBeUndefined();
    const others = ['.claude', '.codex', '.config'].filter((global) => !file.startsWith(global));
    for (const global of where === 'home' ? others : [...others, file.split('/')[0] ?? '']) {
      expect(existsSync(join(home, global))).toBe(false);
    }
  });

  it('merges the flat Antigravity Stop once and leaves malformed or redirected config alone', async () => {
    bin('cleo-goal', 'exit 0');
    const install = () => installGoalForHarness(dir, 'antigravity', { PATH: dir });
    const config = join(dir, '.agents', 'hooks.json');
    mkdirSync(join(dir, '.agents'));
    const user = { type: 'command', command: 'echo ok' };
    writeFileSync(config, JSON.stringify({ hooks: { Stop: [user] }, custom: 1 }));
    expect(await install()).toMatchObject({
      data: { delivery: { provider: 'antigravity', status: 'installed', target: config } },
    });
    expect(await install()).toMatchObject({ data: { delivery: { status: 'unchanged' } } });
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({
      custom: 1,
      hooks: {
        Stop: [
          user,
          { type: 'command', command: 'cleo hook stop --provider antigravity', timeout: 120 },
        ],
      },
    });
    for (const bad of ['{', '{"hooks":{"Stop":{}}}']) {
      writeFileSync(config, bad);
      expect(await install()).toMatchObject({ error: { code: 'E_GOAL_INSTALL_FAILED' } });
      expect(readFileSync(config, 'utf8')).toBe(bad);
    }
    const elsewhere = join(dir, 'elsewhere');
    mkdirSync(elsewhere);
    rmSync(config);
    symlinkSync(join(elsewhere, 'hooks.json'), config);
    expect(await install()).toMatchObject({ error: { code: 'E_GOAL_INSTALL_FAILED' } });
    rmSync(dirname(config), { recursive: true });
    symlinkSync(elsewhere, dirname(config), 'dir');
    expect(await install()).toMatchObject({ error: { code: 'E_GOAL_INSTALL_FAILED' } });
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it('diagnoses a missing bin without assuming a global install is needed', async () => {
    const result = await installGoalForHarness(dir, 'opencode', { PATH: dir });
    expect(result.success ? null : result.error.code).toBe('E_GOAL_RUNTIME_MISSING');
    if (result.success) throw new Error('Expected a missing runtime');
    expect(result.error.fix).toContain('PATH');
    expect(result.error.fix).not.toContain('@latest');
  });

  it('kimi installs only Stop in a project home and returns the launch command', async () => {
    const home = join(dir, 'home');
    const project = join(dir, 'project');
    mkdirSync(home);
    mkdirSync(project);
    vi.stubEnv('HOME', home);
    vi.stubEnv('KIMI_CODE_HOME', join(home, 'custom'));
    bin('cleo-goal', 'exit 0');
    const install = () => installGoalForHarness(project, 'kimi', { PATH: dir });
    const target = join(project, '.cleo-kimi', 'config.toml');
    expect(await install()).toMatchObject({
      success: true,
      data: {
        harness: 'kimi',
        delivery: { provider: 'kimi', status: 'installed', target },
        launch: `env KIMI_CODE_HOME=${project}/.cleo-kimi kimi`,
      },
    });
    expect(readFileSync(target, 'utf8')).toBe(
      '[[hooks]]\nevent = "Stop"\ncommand = "cleo hook stop --provider kimi"\ntimeout = 120\n',
    );
    expect(await install()).toMatchObject({ data: { delivery: { status: 'unchanged' } } });
    expect(readFileSync(join(project, '.cleo-kimi', '.gitignore'), 'utf8')).toBe('*\n');
    writeFileSync(target, 'custom = true\n');
    expect(await install()).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_INSTALL_FAILED' },
    });
    expect(readFileSync(target, 'utf8')).toBe('custom = true\n');
    expect(readdirSync(home)).toEqual([]);
  });

  it('kimi refuses a redirected home without touching global config', async () => {
    const home = join(dir, 'home');
    mkdirSync(home);
    vi.stubEnv('HOME', home);
    bin('cleo-goal', 'exit 0');
    symlinkSync(home, join(dir, '.cleo-kimi'), 'dir');
    expect(await installGoalForHarness(dir, 'kimi', { PATH: dir })).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_INSTALL_FAILED' },
    });
    expect(readdirSync(home)).toEqual([]);
  });

  it('hermes names the pilot task', async () => {
    const result = await installGoalForHarness(dir, 'hermes', { PATH: dir });
    expect(result.success ? null : result.error.code).toBe('E_NOT_IMPLEMENTED');
    expect(result.success ? null : result.error.message).toContain('T13822');
  });
});
