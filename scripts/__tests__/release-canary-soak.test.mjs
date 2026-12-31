/**
 * Tests for scripts/release-canary-soak.mjs (T13144).
 *
 * The installed CLI is replaced by a fake `run` that answers each command the
 * way the real one does (one LAFS envelope, or a bare value for `--output id`
 * and `--field`), and the fake `npm install` lays down a package tree. Every
 * failing case is paired with the passing case it differs from by one fact,
 * so a check that always passed would fail the pair.
 *
 * @task T13144
 */

import { spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sandbox from '../lib/sandbox-env.mjs';
import {
  INSTALL_CONVERGE_MS,
  installedCleocodePackages,
  isPropagationPending,
  main,
  parseArgs,
  resolveTag,
  runCommand,
  SOAK_CHECKS,
  SOAK_EPIC_TITLE,
  soak,
} from '../release-canary-soak.mjs';

const VERSION = '2026.10.5';

let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'canary-soak-test-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * Write a package.json under `dir`.
 *
 * @param {string} dir
 * @param {string} name
 * @param {string} version
 */
function writePackage(dir, name, version) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }));
}

/**
 * A fake runner for the soak's commands.
 *
 * @param {object} [opts]
 * @param {Record<string, string>} [opts.versions] - Installed @cleocode versions by
 *   short name; defaults to cleo, core and lafs at VERSION.
 * @param {string} [opts.reportedVersion] - What `cleo --version` reports.
 * @param {Record<string, { status: number, stdout?: string }>} [opts.override] - By cleo verb.
 * @param {Array<{ name: string, status: string }>} [opts.doctorChecks]
 * @returns {{ run: Function, calls: string[][] }}
 */
function fakeRunner(opts = {}) {
  const {
    versions = { cleo: VERSION, core: VERSION, lafs: VERSION },
    reportedVersion = VERSION,
    override = {},
    doctorChecks = [
      { name: 'cleo_dir', status: 'pass' },
      { name: 'tasks_wipe_guard', status: 'warn' },
    ],
  } = opts;
  const calls = [];
  const ok = (stdout) => ({ status: 0, signal: null, stdout, stderr: '' });
  const env = (data) => ok(JSON.stringify({ success: true, data }));
  const run = (file, args) => {
    calls.push([file, ...args]);
    if (file === 'npm') {
      const prefix = args[args.indexOf('--prefix') + 1];
      const cleoDir = join(prefix, 'lib', 'node_modules', '@cleocode', 'cleo');
      writePackage(cleoDir, '@cleocode/cleo', versions.cleo);
      for (const [name, version] of Object.entries(versions))
        if (name !== 'cleo')
          writePackage(
            join(cleoDir, 'node_modules', '@cleocode', name),
            `@cleocode/${name}`,
            version,
          );
      mkdirSync(join(prefix, 'bin'), { recursive: true });
      writeFileSync(join(prefix, 'bin', 'cleo'), '');
      return ok('');
    }
    if (file === 'git') return ok('');
    if (file === process.execPath && args[0]?.endsWith('release-hooks-soak.mjs')) {
      return ok(
        'installed activation, native ordinary command, actual allow/block pushes, worktree port and executable drift verified\n',
      );
    }
    const verb = args[0];
    if (override[verb]) return { signal: null, stdout: '', stderr: '', ...override[verb] };
    switch (verb) {
      case '--version':
        return env({ version: reportedVersion });
      case 'init':
        return env({ initialized: true });
      case 'session':
        return env({ id: 'ses_1' });
      case 'saga':
        return ok('T001\n');
      case 'add':
        return ok('T002\n');
      case 'show':
        return ok(`${SOAK_EPIC_TITLE}\n`);
      case 'find':
        return ok('T002\nT001\n');
      case 'doctor':
        return env({ checks: doctorChecks });
      default:
        throw new Error(`unexpected command ${file} ${args.join(' ')}`);
    }
  };
  return { run, calls };
}

describe('installedCleocodePackages', () => {
  it('finds hoisted, nested and scoped @cleocode packages and skips the rest', () => {
    const cleo = join(root, 'cleo');
    writePackage(cleo, '@cleocode/cleo', '1');
    writePackage(join(cleo, 'node_modules', '@cleocode', 'core'), '@cleocode/core', '1');
    writePackage(join(cleo, 'node_modules', 'yaml'), 'yaml', '2.8.3');
    writePackage(
      join(cleo, 'node_modules', 'yaml', 'node_modules', '@cleocode', 'lafs'),
      '@cleocode/lafs',
      '0',
    );
    mkdirSync(join(cleo, 'node_modules', '.bin'), { recursive: true });
    const found = installedCleocodePackages(cleo).map((p) => `${p.name}@${p.version}`);
    expect(found).toEqual(['@cleocode/cleo@1', '@cleocode/core@1', '@cleocode/lafs@0']);
  });
});

describe('soak', () => {
  it('passes every check against a coherent install', async () => {
    const { run, calls } = fakeRunner();
    const report = await soak({ version: VERSION, root, run });
    expect(report.ok, JSON.stringify(report.checks, null, 2)).toBe(true);
    expect(report.checks.map((c) => c.name)).toEqual(SOAK_CHECKS.map((c) => c.name));
    expect(report.checks.find((c) => c.name === 'doctor')?.detail).toContain('tasks_wipe_guard');
    // The install is the published version, globally, into the sandbox prefix.
    expect(calls[0]).toEqual([
      'npm',
      'install',
      '--global',
      '--prefix',
      join(root, 'prefix'),
      '--no-audit',
      '--no-fund',
      '--prefer-online',
      '--loglevel',
      'error',
      `@cleocode/cleo@${VERSION}`,
    ]);
    // The epic is filed under the saga the previous check created.
    expect(calls.find((c) => c[1] === 'add')).toContain('T001');
  });

  it('fails on a mixed @cleocode tree and skips everything after it', async () => {
    const { run, calls } = fakeRunner({
      versions: { cleo: VERSION, core: '2026.10.4', lafs: VERSION },
    });
    const report = await soak({ version: VERSION, root, run });
    expect(report.ok).toBe(false);
    const coherence = report.checks.find((c) => c.name === 'coherent-versions');
    expect(coherence?.ok).toBe(false);
    expect(coherence?.detail).toContain('@cleocode/core@2026.10.4');
    expect(report.checks.filter((c) => c.skipped).length).toBe(SOAK_CHECKS.length - 2);
    expect(calls).toHaveLength(1);
  });

  it('fails when only cleo itself is installed', async () => {
    const { run } = fakeRunner({ versions: { cleo: VERSION } });
    const report = await soak({ version: VERSION, root, run });
    expect(report.checks.find((c) => c.name === 'coherent-versions')?.ok).toBe(false);
  });

  it('fails when the installed binary reports another version', async () => {
    const { run } = fakeRunner({ reportedVersion: '2026.10.4' });
    const report = await soak({ version: VERSION, root, run });
    const check = report.checks.find((c) => c.name === 'version');
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain('2026.10.4');
  });

  it('fails on a nonzero exit and names the status', async () => {
    const { run } = fakeRunner({
      override: { init: { status: 1, stdout: '{"success":false}' } },
    });
    const report = await soak({ version: VERSION, root, run });
    const check = report.checks.find((c) => c.name === 'init');
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain('exited 1');
  });

  it('fails when the write cannot be read back', async () => {
    const { run } = fakeRunner({ override: { show: { status: 0, stdout: 'other title\n' } } });
    const report = await soak({ version: VERSION, root, run });
    expect(report.checks.find((c) => c.name === 'show')?.ok).toBe(false);
  });

  it('fails when find does not return the epic', async () => {
    const { run } = fakeRunner({ override: { find: { status: 0, stdout: 'T001\n' } } });
    const report = await soak({ version: VERSION, root, run });
    expect(report.checks.find((c) => c.name === 'find')?.ok).toBe(false);
  });

  it('fails when a doctor check fails, not when one warns', async () => {
    const { run } = fakeRunner({
      doctorChecks: [
        { name: 'tasks_db', status: 'fail' },
        { name: 'tasks_wipe_guard', status: 'warn' },
      ],
    });
    const check = (await soak({ version: VERSION, root, run })).checks.find(
      (c) => c.name === 'doctor',
    );
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain('tasks_db');
  });

  it('names the failing check when doctor exits 2, and never passes that exit (T16481)', async () => {
    for (const [checks, detail] of [
      [[{ name: 'tasks_db', status: 'fail' }], 'cleo doctor failed: tasks_db'],
      [[{ name: 'tasks_db', status: 'pass' }], 'names no failing check'],
    ]) {
      const stdout = JSON.stringify({ success: true, data: { checks } });
      const { run } = fakeRunner({ override: { doctor: { status: 2, stdout } } });
      const report = await soak({ version: VERSION, root, run });
      expect(report.ok).toBe(false);
      expect(report.checks.find((c) => c.name === 'doctor')).toMatchObject({
        ok: false,
        detail: expect.stringContaining(detail),
      });
    }
  });
});

describe.skipIf(process.platform === 'win32')('T16334 sandbox writers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('requires process inspection for the soak without changing other callers', async () => {
    vi.stubEnv('PATH', join(root, 'empty'));
    expect(sandbox.waitForSandboxProcesses(root)).toBe(true);
    const { run, calls } = fakeRunner();
    const report = await soak({ version: VERSION, root, run });
    expect(report.ok).toBe(false);
    expect(calls.at(-1)[1]).toBe('find');
  });

  it('lets a real writer finish before the doctor copies its file', async () => {
    const { run } = fakeRunner();
    const file = join(root, 'fixture-wal');
    const copy = join(root, 'copy');
    const report = await soak({
      version: VERSION,
      root,
      run: (bin, args, opts) => {
        if (args[0] === 'find') {
          writeFileSync(file, 'before');
          spawn(
            process.execPath,
            [
              '-e',
              "setTimeout(() => require('node:fs').appendFileSync(process.argv[1], ' after'), 200)",
              file,
            ],
            { stdio: 'ignore' },
          );
        }
        if (args[0] === 'doctor') {
          copyFileSync(file, copy);
          if (!sandbox.waitForSandboxProcesses(root, { timeoutMs: 3000 }))
            throw Error('writer stayed');
          if (readFileSync(file, 'utf8') !== readFileSync(copy, 'utf8'))
            throw Error('file changed while copying');
        }
        return run(bin, args, opts);
      },
    });
    expect(report.ok).toBe(true);
    expect(readFileSync(copy, 'utf8')).toBe('before after');
  });

  it('does not start doctor or hooks when the writer never settles', async () => {
    const { run, calls } = fakeRunner();
    vi.spyOn(sandbox, 'waitForSandboxProcesses').mockReturnValue(false);
    const report = await soak({ version: VERSION, root, run });
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name === 'doctor')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('sandbox'),
    });
    expect(calls.at(-1)[1]).toBe('find');
  });

  it.each([
    true,
    false,
  ])('fails cleanup and retains sandbox and doctor result (passed=%s)', async (passed) => {
    vi.stubEnv('GITHUB_STEP_SUMMARY', undefined);
    const { run } = fakeRunner(
      passed ? {} : { override: { doctor: { status: 3, stdout: 'E_DB_CORRUPT' } } },
    );
    const out = join(root, 'report.json');
    const wait = vi
      .spyOn(sandbox, 'waitForSandboxProcesses')
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      expect(await main(['--version', VERSION, '--out', out], run)).toBe(1);
      const report = JSON.parse(readFileSync(out, 'utf8'));
      expect(report.ok).toBe(false);
      const doctor = report.checks.find((c) => c.name === 'doctor');
      expect(doctor.ok).toBe(passed);
      if (!passed) expect(doctor.detail).toContain('E_DB_CORRUPT');
      expect(report.checks.at(-1)).toMatchObject({ name: 'cleanup', ok: false });
      expect(report.sandbox).toBe(wait.mock.calls[1][0]);
      expect(existsSync(report.sandbox)).toBe(true);
    } finally {
      const dir = wait.mock.calls[0]?.[0];
      if (dir?.startsWith(join(tmpdir(), 'cleo-canary-soak-')))
        rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('install retries registry propagation (T13328)', () => {
  const etarget = {
    status: 1,
    signal: null,
    stdout: '',
    stderr: `npm error code ETARGET\nnpm error notarget No matching version found for @cleocode/core@${VERSION}.\n`,
  };
  const e404 = {
    ...etarget,
    stderr:
      'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@cleocode%2fcore - Not found\n',
  };
  const eacces = { ...etarget, stderr: 'npm error code EACCES\nnpm error syscall mkdir\n' };

  /** Fail the first `failures.length` installs with those results, then install normally. */
  function flakyInstall(failures) {
    const inner = fakeRunner();
    let installs = 0;
    const run = (file, args, options) => {
      if (file === 'npm' && installs++ < failures.length) {
        inner.calls.push([file, ...args]);
        return failures[installs - 1];
      }
      return inner.run(file, args, options);
    };
    return { run, installs: () => installs, calls: inner.calls };
  }

  /** A clock that each sleep advances, so the window is measured without waiting. */
  function fakeClock() {
    let t = 0;
    const waits = [];
    return {
      now: () => t,
      sleepImpl: async (ms) => {
        waits.push(ms);
        t += ms;
      },
      waits,
    };
  }

  it('classifies ETARGET and E404 as propagation, anything else as a failure', () => {
    expect(isPropagationPending(etarget)).toBe(true);
    expect(isPropagationPending(e404)).toBe(true);
    expect(isPropagationPending(eacces)).toBe(false);
    expect(isPropagationPending({ ...etarget, status: 0 })).toBe(false);
  });

  it('an ETARGET then E404 install is retried with backoff and the soak passes once npm resolves it', async () => {
    const { run, installs } = flakyInstall([etarget, e404]);
    const clock = fakeClock();
    const report = await soak({ version: VERSION, root, run, retry: clock });
    expect(report.ok).toBe(true);
    expect(installs()).toBe(3);
    const install = report.checks.find((c) => c.name === 'install');
    expect(install?.attempts).toBe(3);
    expect(install?.detail).toContain('after 3 attempts');
    expect(clock.waits).toEqual([15_000, 30_000]);
  });

  it('every install asks npm to re-read the registry (--prefer-online)', async () => {
    const { run, calls } = flakyInstall([etarget]);
    await soak({ version: VERSION, root, run, retry: fakeClock() });
    const npmCalls = calls.filter((c) => c[0] === 'npm');
    expect(npmCalls).toHaveLength(2);
    for (const c of npmCalls) expect(c).toContain('--prefer-online');
  });

  it('a version still missing when the window closes fails the soak, naming the retries', async () => {
    const { run, installs } = flakyInstall(Array.from({ length: 100 }, () => etarget));
    const clock = fakeClock();
    const report = await soak({ version: VERSION, root, run, retry: clock });
    expect(report.ok).toBe(false);
    const install = report.checks.find((c) => c.name === 'install');
    expect(install?.ok).toBe(false);
    expect(install?.detail).toContain('ETARGET');
    expect(install?.detail).toContain('still unresolved after');
    expect(install?.detail).toContain('publish defect');
    expect(clock.waits.reduce((a, b) => a + b, 0)).toBe(INSTALL_CONVERGE_MS);
    expect(installs()).toBeGreaterThan(2);
    expect(installs()).toBeLessThan(100);
    expect(report.checks.filter((c) => c.skipped)).toHaveLength(report.checks.length - 1);
  });

  it('a non-propagation install failure fails at once, without retry', async () => {
    const { run, installs } = flakyInstall([eacces]);
    const clock = fakeClock();
    const report = await soak({ version: VERSION, root, run, retry: clock });
    expect(report.ok).toBe(false);
    expect(installs()).toBe(1);
    expect(clock.waits).toEqual([]);
    expect(report.checks[0].detail).toContain('EACCES');
  });
});

describe('soak environment isolation (T13181 review)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('the install and every CLI run get a sandbox-only env: no OIDC request, Actions or npm token variables', async () => {
    // release.yml grants id-token: write; a transitive install script must not
    // be able to mint an OIDC token, so none of these may reach the children.
    for (const [k, v] of Object.entries({
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.example/req',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'secret-request-token',
      ACTIONS_RUNTIME_TOKEN: 'secret-runtime',
      GITHUB_TOKEN: 'secret-gh',
      NODE_AUTH_TOKEN: 'secret-npm',
      NPM_TOKEN: 'secret-npm2',
      npm_config__authToken: 'secret-npm3',
    }))
      vi.stubEnv(k, v);
    const { run } = fakeRunner();
    const envs = [];
    const report = await soak({
      version: VERSION,
      root,
      run: (file, args, opts) => {
        envs.push(opts.env);
        return run(file, args, opts);
      },
    });
    expect(report.ok, JSON.stringify(report.checks)).toBe(true);
    expect(envs.length).toBe(SOAK_CHECKS.filter((c) => c.command).length);
    for (const env of envs) {
      const leaked = Object.keys(env).filter(
        (k) => /^(ACTIONS_|GITHUB_)/.test(k) || /token/i.test(k),
      );
      expect(leaked).toEqual([]);
      expect(JSON.stringify(env)).not.toMatch(/secret-/);
      expect(env.HOME?.startsWith(root)).toBe(true);
      expect(env.PATH?.startsWith(join(root, 'prefix', 'bin'))).toBe(true);
    }
  });
});

describe('runCommand', () => {
  it('returns the exit status of the child', () => {
    const r = runCommand(process.execPath, ['-e', 'process.exit(3)'], {
      cwd: root,
      env: process.env,
      timeoutMs: 30_000,
    });
    expect(r.status).toBe(3);
  });

  it('kills a child that outlives its timeout', () => {
    const r = runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      cwd: root,
      env: process.env,
      timeoutMs: 300,
    });
    expect(r.status).toBeNull();
    expect(r.signal).toBe('SIGKILL');
    expect(r.error).toBeDefined();
  });
});

describe('parseArgs', () => {
  it('accepts a version with or without a leading v', () => {
    expect(parseArgs(['--version', 'v2026.10.5']).version).toBe('2026.10.5');
    expect(parseArgs(['--version', '2026.10.5-beta.1']).error).toBeUndefined();
  });

  it('rejects anything that is not a CalVer version or a dist-tag', () => {
    expect(parseArgs(['--version', '2026.10.5 --registry=evil']).error).toBeDefined();
    expect(parseArgs(['--version', 'latest']).error).toBeDefined();
    expect(parseArgs(['--tag', 'Canary!']).error).toBeDefined();
    expect(parseArgs(['--bogus']).error).toBeDefined();
  });

  it('defaults to the canary tag', () => {
    expect(parseArgs([])).toEqual({ tag: 'canary', keep: false });
  });
});

describe('resolveTag', () => {
  const tagsFetch = (tags) => async () => ({ ok: true, status: 200, json: async () => tags });

  it('resolves the requested dist-tag of @cleocode/cleo', async () => {
    expect(await resolveTag('canary', tagsFetch({ latest: '2026.10.4', canary: VERSION }))).toBe(
      VERSION,
    );
  });

  it('refuses an absent tag', async () => {
    await expect(resolveTag('canary', tagsFetch({ latest: '2026.10.4' }))).rejects.toThrow(
      /absent/,
    );
  });
});
