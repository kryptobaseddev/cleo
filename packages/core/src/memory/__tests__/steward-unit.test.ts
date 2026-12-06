/**
 * Steward scheduler unit (T14750): templates render with absolute paths, and
 * install, re-pin, failure recording and uninstall run against temporary
 * directories and a fake launchctl/systemctl — never the real user agent dirs.
 *
 * @task T14750
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  capStewardLog,
  ensureStewardUnit,
  installRefusal,
  readStewardUnitRecord,
  renderStewardLaunchdPlist,
  renderStewardSystemdService,
  renderStewardSystemdTimer,
  resolveCliEntry,
  STEWARD_INTERVAL_SECONDS,
  type StewardRunResult,
  type StewardUnitEnv,
  stewardUnitBriefingLine,
  uninstallStewardUnit,
} from '../steward-unit.js';

let root: string;
let calls: string[];
let loaded: boolean;
let failLoad: boolean;

/** Fake launchctl / systemctl that tracks whether the unit is loaded. */
function fakeRun(bin: string, args: string[]): StewardRunResult {
  const line = `${bin} ${args.join(' ')}`;
  calls.push(line);
  if (/launchctl print|is-enabled/.test(line)) {
    return { ok: loaded, output: loaded ? 'enabled' : 'disabled' };
  }
  if (/bootstrap|enable --now/.test(line)) {
    if (failLoad) return { ok: false, output: 'Bootstrap failed: 5: Input/output error' };
    loaded = true;
  }
  if (/bootout|disable/.test(line)) loaded = false;
  return { ok: true, output: '' };
}

/** Create an empty file (and its directory) under the temp root; returns its path. */
function touch(...parts: string[]): string {
  const file = join(root, ...parts);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, '');
  return file;
}

/** A global install in a temp prefix, with a real HOME; no real dir is touched. */
function makeEnv(platform: NodeJS.Platform, over: Partial<StewardUnitEnv> = {}): StewardUnitEnv {
  return {
    platform,
    nodePath: touch('nvm', 'v24.16.0', 'bin', 'node'),
    cliPath: touch('prefix', 'lib', 'node_modules', '@cleocode', 'cleo', 'bin', 'cleo.js'),
    homeDir: '/home/me',
    realHomeDir: '/home/me',
    worktreesDir: join(root, 'cleo-home', 'worktrees'),
    launchAgentsDir: join(root, 'LaunchAgents'),
    systemdUserDir: join(root, 'systemd', 'user'),
    stateDir: join(root, 'state'),
    uid: 501,
    run: fakeRun,
    sleep: () => {},
    env: {},
    ...over,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'steward-unit-'));
  calls = [];
  loaded = false;
  failLoad = false;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('templates', () => {
  it('pins absolute node and CLI paths in the plist, XML-escaped', () => {
    const plist = renderStewardLaunchdPlist({
      nodePath: '/opt/node&co/bin/node',
      cliPath: '/a b/cleo.js',
      stateDir: '/s',
    });
    expect(plist).toContain('<string>/opt/node&amp;co/bin/node</string>');
    expect(plist).toContain('<string>/a b/cleo.js</string>');
    expect(plist).toContain('<string>maintain</string>');
    expect(plist).toContain(`<integer>${STEWARD_INTERVAL_SECONDS}</integer>`);
    expect(plist).toContain('<string>/s/maintain.log</string>');
  });

  it('quotes systemd ExecStart arguments with spaces and renders a persistent timer', () => {
    const service = renderStewardSystemdService({
      nodePath: '/usr/bin/node',
      cliPath: '/home/me/my apps/cleo.js',
      stateDir: '/s',
    });
    expect(service).toContain('ExecStart=/usr/bin/node "/home/me/my apps/cleo.js" maintain');
    expect(service).toContain('Type=oneshot');
    const timer = renderStewardSystemdTimer();
    expect(timer).toContain('Persistent=true');
    expect(timer).toContain(`OnUnitActiveSec=${STEWARD_INTERVAL_SECONDS}s`);
    expect(timer).toContain('WantedBy=timers.target');
  });
});

describe('macOS LaunchAgent', () => {
  it('installs, stays unchanged on a second run, and re-pins a new node path', () => {
    const env = makeEnv('darwin');
    const first = ensureStewardUnit({ env });
    expect(first.status).toBe('installed');
    const plist = join(root, 'LaunchAgents', 'io.cleocode.maintain.plist');
    expect(readFileSync(plist, 'utf8')).toContain(env.nodePath);
    expect(calls).toContain(`launchctl bootstrap gui/501 ${plist}`);

    calls = [];
    expect(ensureStewardUnit({ env }).status).toBe('unchanged');
    expect(calls.some((c) => c.includes('bootstrap'))).toBe(false);

    const moved = makeEnv('darwin', { nodePath: touch('nvm', 'v25.0.0', 'bin', 'node') });
    expect(ensureStewardUnit({ env: moved }).status).toBe('repinned');
    expect(readFileSync(plist, 'utf8')).toContain('v25.0.0');
    expect(calls).toContain('launchctl bootout gui/501/io.cleocode.maintain');
    // bootstrap only after launchd reports the label gone.
    const bootout = calls.indexOf('launchctl bootout gui/501/io.cleocode.maintain');
    expect(calls[bootout + 1]).toBe('launchctl print gui/501/io.cleocode.maintain');
    expect(calls[bootout + 2]).toMatch(/^launchctl bootstrap/);
    expect(readStewardUnitRecord(env.stateDir)?.status).toBe('repinned');
  });

  it('records a failed load and reports it in the briefing', () => {
    failLoad = true;
    const env = makeEnv('darwin');
    const result = ensureStewardUnit({ env });
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('Bootstrap failed');
    expect(readStewardUnitRecord(env.stateDir)?.status).toBe('failed');
    expect(stewardUnitBriefingLine(env.stateDir)).toMatch(/^W_STEWARD_UNIT: .*failed/);
  });
});

describe('Linux systemd user timer', () => {
  it('installs service and timer, enables the timer, then stays unchanged', () => {
    const env = makeEnv('linux');
    expect(ensureStewardUnit({ env }).status).toBe('installed');
    expect(existsSync(join(root, 'systemd', 'user', 'cleo-maintain.service'))).toBe(true);
    expect(existsSync(join(root, 'systemd', 'user', 'cleo-maintain.timer'))).toBe(true);
    expect(calls).toContain('systemctl --user enable --now cleo-maintain.timer');
    expect(ensureStewardUnit({ env }).status).toBe('unchanged');
    expect(stewardUnitBriefingLine(env.stateDir)).toBeNull();
  });

  it('records a machine with no user manager as failed, never skipped', () => {
    failLoad = true;
    const env = makeEnv('linux');
    const result = ensureStewardUnit({ env });
    expect(result.status).toBe('failed');
    expect(result.instructions).toContain('systemctl --user enable --now cleo-maintain.timer');
    expect(stewardUnitBriefingLine(env.stateDir)).toContain('failed');
  });
});

describe('Windows and skips', () => {
  it('writes no unit on Windows and records the Task Scheduler steps', () => {
    const env = makeEnv('win32');
    const result = ensureStewardUnit({ env });
    expect(result.status).toBe('unsupported');
    expect(result.instructions?.[0]).toContain('schtasks /Create /TN "CLEO\\maintain"');
    expect(result.instructions?.[0]).toContain(env.nodePath);
    expect(calls).toEqual([]);
    expect(stewardUnitBriefingLine(env.stateDir)).toContain('schtasks');
  });

  it('skips a test run or CI job without writing anything', () => {
    for (const vars of [{ VITEST: 'true' }, { CI: 'true' }, { CLEO_STEWARD_UNIT_DISABLE: '1' }]) {
      const env = makeEnv('darwin', { env: vars });
      expect(ensureStewardUnit({ env }).status).toBe('skipped');
    }
    expect(existsSync(join(root, 'LaunchAgents'))).toBe(false);
    expect(existsSync(join(root, 'state'))).toBe(false);
  });
});

describe('uninstall', () => {
  it('removes the unit, records the opt-out that init and upgrade respect, and --install-unit reinstalls', () => {
    const env = makeEnv('linux');
    ensureStewardUnit({ env });
    const removed = uninstallStewardUnit(env);
    expect(removed.status).toBe('uninstalled');
    expect(removed.files).toHaveLength(2);
    expect(existsSync(join(root, 'systemd', 'user', 'cleo-maintain.timer'))).toBe(false);
    expect(calls).toContain('systemctl --user disable --now cleo-maintain.timer');

    expect(ensureStewardUnit({ env }).status).toBe('opted-out');
    expect(existsSync(join(root, 'systemd', 'user', 'cleo-maintain.timer'))).toBe(false);
    expect(stewardUnitBriefingLine(env.stateDir)).toContain('uninstalled');

    expect(ensureStewardUnit({ env, force: true }).status).toBe('installed');
  });

  it('is idempotent when nothing is installed', () => {
    const env = makeEnv('darwin');
    expect(uninstallStewardUnit(env).files).toEqual([]);
    expect(uninstallStewardUnit(env).status).toBe('uninstalled');
  });
});

describe('resolveCliEntry', () => {
  it('pins the bin shim when the running script is the bundled dist/cli/index.js', () => {
    const pkg = join(root, 'cleo');
    mkdirSync(join(pkg, 'dist', 'cli'), { recursive: true });
    mkdirSync(join(pkg, 'bin'), { recursive: true });
    writeFileSync(join(pkg, 'dist', 'cli', 'index.js'), '');
    writeFileSync(join(pkg, 'bin', 'cleo.js'), '');
    expect(resolveCliEntry(join(pkg, 'dist', 'cli', 'index.js'))).toMatch(/bin[/\\]cleo\.js$/);
    expect(resolveCliEntry(join(pkg, 'bin', 'cleo.js'))).toMatch(/bin[/\\]cleo\.js$/);
  });
});

describe('structural guard', () => {
  it('never runs launchctl or systemctl for a CLI inside a git checkout, a worktree or outside node_modules', () => {
    const checkout = join(root, 'repo');
    mkdirSync(join(checkout, '.git'), { recursive: true });
    const cases: Partial<StewardUnitEnv>[] = [
      { cliPath: touch('repo', 'node_modules', '@cleocode', 'cleo', 'bin', 'cleo.js') },
      { cliPath: touch('repo', 'packages', 'cleo', 'bin', 'cleo.js') },
      { cliPath: touch('cleo-home', 'worktrees', 'abc', 'T1', 'node_modules', 'cleo.js') },
      { cliPath: touch('dev', 'packages', 'cleo', 'bin', 'cleo.js') },
    ];
    for (const platform of ['darwin', 'linux'] as const) {
      for (const over of cases) {
        const env = makeEnv(platform, over);
        const result = ensureStewardUnit({ env, force: true });
        expect(result.status).toBe('skipped');
        expect(installRefusal(env)).not.toBeNull();
      }
    }
    expect(calls).toEqual([]);
    expect(existsSync(join(root, 'LaunchAgents'))).toBe(false);
    expect(existsSync(join(root, 'systemd'))).toBe(false);
    expect(readStewardUnitRecord(join(root, 'state'))).toBeNull();
  });

  it('never installs or uninstalls with a sandbox HOME', () => {
    for (const over of [{ homeDir: join(root, 'home') }, { homeDir: '/home/other' }]) {
      const env = makeEnv('darwin', over);
      expect(ensureStewardUnit({ env }).status).toBe('skipped');
      expect(uninstallStewardUnit(env).status).toBe('skipped');
    }
    expect(calls).toEqual([]);
  });
});

describe('briefing stale-path', () => {
  it('reports W_STEWARD_UNIT stale-path when the pinned node or CLI vanished', () => {
    const env = makeEnv('linux');
    ensureStewardUnit({ env });
    expect(stewardUnitBriefingLine(env.stateDir)).toBeNull();
    rmSync(env.nodePath);
    const line = stewardUnitBriefingLine(env.stateDir);
    expect(line).toMatch(/^W_STEWARD_UNIT stale-path: /);
    expect(line).toContain(env.nodePath);
    expect(line).not.toContain(env.cliPath);
  });
});

describe('capStewardLog', () => {
  it('rotates maintain.log once it passes the cap', () => {
    const dir = join(root, 'state');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'maintain.log'), 'x'.repeat(10));
    expect(capStewardLog(dir, 100)).toBe(false);
    writeFileSync(join(dir, 'maintain.log'), 'x'.repeat(200));
    expect(capStewardLog(dir, 100)).toBe(true);
    expect(existsSync(join(dir, 'maintain.log'))).toBe(false);
    expect(readFileSync(join(dir, 'maintain.log.1'), 'utf8')).toHaveLength(200);
  });
});
