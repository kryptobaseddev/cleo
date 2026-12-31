/**
 * Steward scheduler unit (T14750): templates render with absolute paths, and
 * install, re-pin, failure recording and uninstall run against temporary
 * directories and a fake launchctl/systemctl — never the real user agent dirs.
 *
 * @task T14750
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  capStewardLog,
  cliRefusal,
  defaultGlobalRoots,
  defaultStewardUnitEnv,
  ensureStewardUnit,
  homeRefusal,
  installRefusal,
  isScheduledPass,
  readStewardRun,
  readStewardUnitRecord,
  readStewardUnitRefusal,
  recordStewardRun,
  renderStewardLaunchdPlist,
  renderStewardSystemdService,
  renderStewardSystemdTimer,
  resolveCliEntry,
  runStewardTool,
  STEWARD_INTERVAL_SECONDS,
  STEWARD_SILENT_MS,
  STEWARD_STUCK_MS,
  type StewardRunResult,
  type StewardUnitEnv,
  stableNodePath,
  stewardUnitBriefingLine,
  uninstallStewardUnit,
} from '../steward-unit.js';

/** Set while the system refuses the uptime, as a sandbox does (T16665). */
const sandbox = vi.hoisted(() => ({ refuses: false }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const uptime = (): number => {
    if (sandbox.refuses) throw new Error('uv_uptime returned EPERM');
    return actual.uptime();
  };
  return { ...actual, default: { ...actual, uptime }, uptime };
});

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
    cleoHomeDir: '/home/me/.local/share/cleo',
    defaultCleoHomeDir: '/home/me/.local/share/cleo',
    worktreesDir: join(root, 'cleo-home', 'worktrees'),
    globalRoots: () => [join(root, 'prefix', 'lib', 'node_modules')],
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
  sandbox.refuses = false;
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

  it('skips a test run, CI job or the off switch, recording the refusal of a real install', () => {
    for (const vars of [{ VITEST: 'true' }, { CI: 'true' }, { CLEO_STEWARD_UNIT_DISABLE: '1' }]) {
      // A disabled run never probes the global roots (no npm or pnpm spawn).
      const env = makeEnv('darwin', {
        env: vars,
        globalRoots: () => {
          throw new Error('globalRoots probed on a disabled run');
        },
      });
      expect(ensureStewardUnit({ env }).status).toBe('skipped');
      expect(readStewardUnitRefusal(env.stateDir)?.realInstall).toBe(true);
    }
    expect(existsSync(join(root, 'LaunchAgents'))).toBe(false);
    expect(calls).toEqual([]);
    const line = stewardUnitBriefingLine(join(root, 'state'));
    expect(line).toMatch(/^W_STEWARD_UNIT not-installed: CLEO_STEWARD_UNIT_DISABLE=1/);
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
  /** A global install of the CLI under `prefix`, with that prefix's node_modules as a root. */
  function globalLayout(...prefix: string[]): Partial<StewardUnitEnv> {
    const modules = join(root, ...prefix);
    const cliPath = touch(...prefix, '@cleocode', 'cleo', 'bin', 'cleo.js');
    return { cliPath, globalRoots: () => [modules] };
  }

  it('accepts Homebrew (with /opt/homebrew/.git), npm, pnpm and mise global installs', () => {
    mkdirSync(join(root, 'opt', 'homebrew', '.git'), { recursive: true });
    mkdirSync(join(root, '.git'), { recursive: true });
    const layouts = [
      globalLayout('opt', 'homebrew', 'lib', 'node_modules'),
      globalLayout('npm-global', 'lib', 'node_modules'),
    ];
    // pnpm: the real path sits in the .pnpm virtual store inside `pnpm root -g`.
    const pnpmRoot = join(root, 'pnpm', 'global', '5', 'node_modules');
    layouts.push({
      cliPath: touch(
        'pnpm',
        'global',
        '5',
        'node_modules',
        '.pnpm',
        '@cleocode+cleo@1.0.0',
        'node_modules',
        '@cleocode',
        'cleo',
        'bin',
        'cleo.js',
      ),
      globalRoots: () => [pnpmRoot],
    });
    // mise: the root comes from the running node's own prefix.
    const miseNode = touch('mise', 'installs', 'node', '24.16.0', 'bin', 'node');
    layouts.push({
      nodePath: miseNode,
      cliPath: touch(
        'mise',
        'installs',
        'node',
        '24.16.0',
        'lib',
        'node_modules',
        '@cleocode',
        'cleo',
        'bin',
        'cleo.js',
      ),
      globalRoots: () =>
        defaultGlobalRoots(miseNode, () => ({ ok: false, output: '' }), {}, '/home/me'),
    });
    for (const over of layouts) {
      const env = makeEnv('darwin', over);
      expect(cliRefusal(env)).toBeNull();
      expect(installRefusal(env)).toBeNull();
    }
    expect(ensureStewardUnit({ env: makeEnv('darwin', layouts[0]) }).status).toBe('installed');
  });

  it('takes npm and pnpm roots from `npm root -g` and `pnpm root -g`', () => {
    const npmRoot = join(root, 'npm-root');
    mkdirSync(npmRoot, { recursive: true });
    const roots = defaultGlobalRoots(
      join(root, 'n', 'bin', 'node'),
      (bin) => ({ ok: bin === 'npm', output: npmRoot }),
      {},
      '/home/me',
    );
    expect(roots).toContain(realpathSync(npmRoot));
  });

  it('never runs launchctl or systemctl for a worktree or checkout dist or a workspace node_modules', () => {
    const repo = join(root, 'repo');
    touch('repo', 'package.json');
    touch('repo', 'packages', 'cleo', 'package.json');
    const cases: Partial<StewardUnitEnv>[] = [
      { cliPath: touch('repo', 'packages', 'cleo', 'bin', 'cleo.js') },
      // pnpm workspace link (node_modules/.bin/cleo -> packages/cleo), even with the
      // workspace node_modules listed as a root.
      {
        cliPath: touch('repo', 'node_modules', '@cleocode', 'cleo', 'bin', 'cleo.js'),
        globalRoots: () => [join(repo, 'node_modules')],
      },
      {
        cliPath: touch('cleo-home', 'worktrees', 'abc', 'T1', 'packages', 'cleo', 'bin', 'cleo.js'),
      },
      { cliPath: touch('dev', 'cleo', 'bin', 'cleo.js') },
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
    // A dev checkout's refusal is recorded but stays quiet in the briefing.
    expect(readStewardUnitRefusal(join(root, 'state'))?.realInstall).toBe(false);
    expect(stewardUnitBriefingLine(join(root, 'state'))).toBeNull();
  });

  it('never installs or uninstalls with a sandbox HOME, and reports the refused real install', () => {
    for (const over of [{ homeDir: join(root, 'home') }, { homeDir: '/home/other' }]) {
      const env = makeEnv('darwin', over);
      expect(ensureStewardUnit({ env }).status).toBe('skipped');
      expect(uninstallStewardUnit(env).status).toBe('skipped');
    }
    expect(calls).toEqual([]);
    expect(stewardUnitBriefingLine(join(root, 'state'))).toMatch(
      /^W_STEWARD_UNIT not-installed: HOME/,
    );
  });

  it('a later successful install clears the refusal', () => {
    const env = makeEnv('linux');
    ensureStewardUnit({ env: makeEnv('linux', { env: { CI: 'true' } }) });
    expect(readStewardUnitRefusal(env.stateDir)).not.toBeNull();
    expect(ensureStewardUnit({ env }).status).toBe('installed');
    expect(readStewardUnitRefusal(env.stateDir)).toBeNull();
    expect(stewardUnitBriefingLine(env.stateDir)).toBeNull();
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

describe('tool timeout', () => {
  it('kills a hanging tool and reports a failed probe', () => {
    const bin = join(root, 'hang.sh');
    writeFileSync(bin, '#!/bin/sh\nsleep 30 &\nwait\n', { mode: 0o755 });
    const started = Date.now();
    const result = runStewardTool(bin, ['root', '-g'], 300);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('timed out');
  });

  it('a timed-out root probe refuses the install instead of blocking it', () => {
    const bin = join(root, 'npm');
    writeFileSync(bin, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
    const roots = defaultGlobalRoots(
      join(root, 'n', 'bin', 'node'),
      (b, args) => runStewardTool(b === 'npm' ? bin : b, args, 300),
      {},
      '/home/me',
    );
    expect(roots).toEqual([]);
    const env = makeEnv('darwin', { globalRoots: () => roots });
    expect(ensureStewardUnit({ env }).status).toBe('skipped');
    expect(calls).toEqual([]);
  });
});

describe('review fixes', () => {
  it('a dev build never uninstalls the real unit or records the opt-out', () => {
    const env = makeEnv('linux');
    ensureStewardUnit({ env });
    touch('repo', 'packages', 'cleo', 'package.json');
    const dev = makeEnv('linux', { cliPath: touch('repo', 'packages', 'cleo', 'bin', 'cleo.js') });
    calls = [];
    expect(uninstallStewardUnit(dev).status).toBe('skipped');
    expect(calls).toEqual([]);
    expect(existsSync(join(root, 'systemd', 'user', 'cleo-maintain.timer'))).toBe(true);
    expect(readStewardUnitRecord(env.stateDir)?.status).toBe('installed');
  });

  it('a dev-checkout refusal never replaces a real-install refusal', () => {
    ensureStewardUnit({ env: makeEnv('darwin', { homeDir: '/home/other' }) });
    touch('repo', 'packages', 'cleo', 'package.json');
    const dev = makeEnv('darwin', { cliPath: touch('repo', 'packages', 'cleo', 'bin', 'cleo.js') });
    expect(ensureStewardUnit({ env: dev }).status).toBe('skipped');
    expect(readStewardUnitRefusal(dev.stateDir)?.realInstall).toBe(true);
    expect(stewardUnitBriefingLine(dev.stateDir)).toMatch(/^W_STEWARD_UNIT not-installed: HOME/);
  });
});

describe('T15926: the unit on disk is the one the owner installed', () => {
  it('a sandbox CLEO_HOME under the real HOME never replaces or removes the unit', () => {
    const env = makeEnv('darwin');
    ensureStewardUnit({ env });
    const plist = join(root, 'LaunchAgents', 'io.cleocode.maintain.plist');
    const before = readFileSync(plist, 'utf8');
    calls = [];
    const sandbox = makeEnv('darwin', {
      cleoHomeDir: join(root, 'sandbox'),
      stateDir: join(root, 'sandbox', 'state'),
    });
    const result = ensureStewardUnit({ env: sandbox, force: true });
    expect(result.status).toBe('skipped');
    expect(result.reason).toContain(join(root, 'sandbox'));
    expect(uninstallStewardUnit(sandbox).status).toBe('skipped');
    expect(calls).toEqual([]);
    expect(readFileSync(plist, 'utf8')).toBe(before);
  });

  it.each([
    [{ XDG_STATE_HOME: '/srv/sandbox' }, /^XDG_STATE_HOME .* is not the default/],
    [{ XDG_DATA_HOME: '/srv/sandbox' }, /^XDG_DATA_HOME .* is not the default/],
    [{ XDG_CONFIG_HOME: join(tmpdir(), 'xdg') }, /^XDG_CONFIG_HOME .* temporary directory$/],
  ])('refuses redirected XDG dirs on Linux: %j', (xdg, reason) => {
    const env = makeEnv('linux', { env: xdg });
    expect(ensureStewardUnit({ env }).reason).toMatch(reason);
    expect(uninstallStewardUnit(env).status).toBe('skipped');
    expect(calls).toEqual([]);
    const { homeDir } = makeEnv('linux');
    const standard = { XDG_STATE_HOME: join(homeDir, '.local', 'state') };
    expect(ensureStewardUnit({ env: makeEnv('linux', { env: standard }) }).status).toBe(
      'installed',
    );
  });

  it('reads the redirected CLEO home from the real environment', () => {
    vi.stubEnv('CLEO_HOME', join(root, 'sandbox'));
    const env = defaultStewardUnitEnv('/x/cleo.js');
    vi.unstubAllEnvs();
    expect(env.cleoHomeDir).toBe(join(root, 'sandbox'));
    expect(env.defaultCleoHomeDir).not.toBe(env.cleoHomeDir);
    expect(homeRefusal({ ...env, homeDir: '/home/u', realHomeDir: '/home/u' })).toContain(
      join(root, 'sandbox'),
    );
  });

  it('knows a pass its scheduler started from one run by hand', () => {
    expect(isScheduledPass({ XPC_SERVICE_NAME: 'io.cleocode.maintain' }, [7, 6])).toBe(true);
    expect(isScheduledPass({ SYSTEMD_EXEC_PID: '7' }, [7, 6])).toBe(true);
    expect(isScheduledPass({ SYSTEMD_EXEC_PID: '6' }, [7, 6])).toBe(true);
    expect(isScheduledPass({ XPC_SERVICE_NAME: '0', SYSTEMD_EXEC_PID: '5' }, [7, 6])).toBe(false);
    expect(isScheduledPass({}, [7, 6])).toBe(false);
  });

  it('ignores a run from before the unit was installed again', () => {
    const env = makeEnv('darwin');
    const old = new Date(Date.now() - 30 * STEWARD_SILENT_MS).toISOString();
    recordStewardRun({ startedAt: old, ok: false, error: 'old' }, env.stateDir);
    ensureStewardUnit({ env });
    expect(stewardUnitBriefingLine(env.stateDir)).toBeNull();
  });

  it.each([
    'darwin',
    'linux',
  ] as const)('reports a %s unit rewritten or deleted behind the record', (platform) => {
    const env = makeEnv(platform);
    const unit = ensureStewardUnit({ env }).files[0] ?? '';
    expect(stewardUnitBriefingLine(env.stateDir)).toBeNull();
    const text = readFileSync(unit, 'utf8');
    writeFileSync(unit, text.replaceAll(env.stateDir, '/private/tmp/sandbox/state'));
    expect(stewardUnitBriefingLine(env.stateDir)).toMatch(
      /^W_STEWARD_UNIT drift: .*maintain\.log; fix: cleo maintain --install-unit$/,
    );
    rmSync(unit);
    expect(stewardUnitBriefingLine(env.stateDir)).toMatch(/drift: .* is missing/);
    ensureStewardUnit({ env });
    expect(stewardUnitBriefingLine(env.stateDir)).toBeNull();
  });

  it('reports a failed last pass until one succeeds, and a unit that never ran', () => {
    const env = makeEnv('darwin');
    ensureStewardUnit({ env });
    const later = Date.now() + STEWARD_SILENT_MS + 60_000;
    expect(stewardUnitBriefingLine(env.stateDir, later)).toContain(
      'no pass has run since the unit',
    );
    // Without the boot time nobody knows whether the machine was off (T16665).
    sandbox.refuses = true;
    expect(stewardUnitBriefingLine(env.stateDir, later)).toBeNull();
    sandbox.refuses = false;
    // A later init reports the unit unchanged; that must not restart the clock.
    const installedAt = readStewardUnitRecord(env.stateDir)?.installedAt;
    ensureStewardUnit({ env });
    expect(readStewardUnitRecord(env.stateDir)?.installedAt).toBe(installedAt);

    const startedAt = new Date().toISOString();
    recordStewardRun({ startedAt, ok: false, error: 'No CLEO project found' }, env.stateDir);
    expect(stewardUnitBriefingLine(env.stateDir)).toMatch(
      /^W_STEWARD_UNIT not-running: the last pass .* failed: No CLEO project found/,
    );
    recordStewardRun({ startedAt }, env.stateDir);
    expect(stewardUnitBriefingLine(env.stateDir)).toBeNull();
    expect(stewardUnitBriefingLine(env.stateDir, Date.now() + STEWARD_STUCK_MS + 1000)).toContain(
      'never finished',
    );
    recordStewardRun({ startedAt, finishedAt: startedAt, ok: true }, env.stateDir);
    expect(readStewardRun(env.stateDir)?.ok).toBe(true);
    expect(stewardUnitBriefingLine(env.stateDir)).toBeNull();
    expect(stewardUnitBriefingLine(env.stateDir, later)).toContain(
      `no pass has run since ${startedAt}`,
    );
  });

  it('clears a not-running report when the owner installs the unit again', () => {
    const env = makeEnv('darwin');
    ensureStewardUnit({ env });
    const startedAt = new Date().toISOString();
    recordStewardRun({ startedAt, ok: false, error: 'boom' }, env.stateDir);
    expect(stewardUnitBriefingLine(env.stateDir)).toMatch(/fix: cleo maintain --install-unit$/);
    vi.useFakeTimers({ now: Date.now() + 1000, toFake: ['Date'] });
    ensureStewardUnit({ env, force: true });
    vi.useRealTimers();
    expect(stewardUnitBriefingLine(env.stateDir)).toBeNull();
  });

  it('pins the stable node link in the real environment', () => {
    const cellar = realpathSync(touch('brew', 'Cellar', 'node', '26.12.1', 'bin', 'node'));
    const prefix = realpathSync(join(root, 'brew'));
    mkdirSync(join(prefix, 'opt'));
    symlinkSync(join(prefix, 'Cellar', 'node', '26.12.1'), join(prefix, 'opt', 'node'));
    const execPath = process.execPath;
    process.execPath = cellar;
    try {
      expect(defaultStewardUnitEnv('/x/cleo.js').nodePath).toBe(
        join(prefix, 'opt', 'node', 'bin', 'node'),
      );
    } finally {
      process.execPath = execPath;
    }
  });

  it('pins the Homebrew opt link instead of the versioned Cellar path', () => {
    const cellar = realpathSync(touch('brew', 'Cellar', 'node', '26.12.1', 'bin', 'node'));
    expect(stableNodePath(cellar)).toBe(cellar);
    const prefix = realpathSync(join(root, 'brew'));
    mkdirSync(join(prefix, 'opt'));
    symlinkSync(join(prefix, 'Cellar', 'node', '26.12.1'), join(prefix, 'opt', 'node'));
    expect(stableNodePath(cellar)).toBe(join(prefix, 'opt', 'node', 'bin', 'node'));
    const other = realpathSync(touch('brew', 'Cellar', 'node', '25.0.0', 'bin', 'node'));
    expect(stableNodePath(other)).toBe(other);
    expect(stableNodePath('/usr/bin/node')).toBe('/usr/bin/node');
  });
});
