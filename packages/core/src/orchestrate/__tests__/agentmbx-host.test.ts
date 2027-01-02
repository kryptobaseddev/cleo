/**
 * The host's one AgentMBX install (T14980, ADR-100 sections 2.1 and 2.2).
 *
 * @task T14980
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkAgentMbxHost } from '../../system/health.js';
import { type MbxRunner, type MbxRunResult, mbxVersionAtLeast } from '../agentmbx.js';
import {
  AGENTMBX_MANAGED_RANGE,
  AGENTMBX_SETUP_ARGS,
  AGENTMBX_TESTED_CEILING,
  AGENTMBX_TESTED_MIN,
  type AgentMbxInstallLocation,
  type AgentMbxLocateIo,
  type AgentMbxModuleIo,
  adoptHostAgentMbx,
  chooseAgentMbxModule,
  type HostStepRunner,
  isHomeRedirected,
  locateAgentMbxInstall,
  maintainExistingAgentMbx,
  npmGlobalInstallPrefix,
  npmPrefixOfBin,
  planAgentMbxAdoption,
  planHostAgentMbxAdoption,
  probeAgentMbxHost,
  readAgentMbxDoctor,
  setUpBundledAgentMbx,
} from '../agentmbx-host.js';

const NPM_BIN = '/opt/homebrew/lib/node_modules/agentmbx/bin/agentmbx.js';
const WIN_NPM_BIN =
  'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\agentmbx\\bin\\agentmbx.js';

/** What a real release below 0.5.67 prints: `version --json` is a usage error (exit 2, no stdout). */
const OLD_066 = {
  '--version': {
    missing: false,
    exitCode: 0,
    stdout: 'agentmbx 0.5.66 (npm, node 24, darwin-arm64)\n',
    stderr: '',
  },
};

/** A locator that answers without touching the file system. */
const located =
  (bin: string | null, installKind: AgentMbxInstallLocation['installKind']) =>
  (): AgentMbxInstallLocation => ({ bin, installKind });

function versionDoc(version: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: 'agentmbx.version/v1',
    version,
    protocol: '3',
    install_kind: 'npm',
    bin: NPM_BIN,
    daemon: { running: true, reachable: true, version, pid: 1 },
    store: { path: '/home/me/.local/share/agentmbx/mbx.db', schema_version: 3 },
    harnesses: {},
    other_installs: [{ path: '/home/me/.local/share/mise/shims/agentmbx', version: null }],
    ...extra,
  });
}

const DOCTOR_WARN = JSON.stringify({
  schema: 'agentmbx.doctor/v1',
  version: '0.5.67',
  host: 'mac',
  status: 'warn',
  checks: [
    { id: 'harness-mcp', subject: 'claude', severity: 'ok', label: 'wired' },
    {
      id: 'statusline',
      subject: 'claude',
      severity: 'warn',
      label: 'older form',
      fix: 'agentmbx identity takeover --force',
      fix_command: ['agentmbx', 'identity', 'takeover', '--force'],
    },
  ],
});

const ok = (stdout: string, exitCode = 0): MbxRunResult => ({
  missing: false,
  exitCode,
  stdout,
  stderr: '',
});

/** A runner answering by subcommand, recording every argv. */
function fakeRunner(
  answers: Record<string, MbxRunResult | MbxRunResult[]>,
  calls: string[][],
): MbxRunner {
  return async (args) => {
    calls.push([...args]);
    const key = args.join(' ');
    const a = answers[key];
    if (a === undefined) return ok('', 2);
    if (Array.isArray(a)) return (a.length > 1 ? a.shift() : a[0]) as MbxRunResult;
    return a;
  };
}

describe('probeAgentMbxHost', () => {
  it('reads version --json and ignores a shim as a second install', async () => {
    const probe = await probeAgentMbxHost(
      fakeRunner({ 'version --json': ok(versionDoc('0.5.132')) }, []),
    );
    expect(probe.state).toBe('found');
    const plan = planAgentMbxAdoption(probe);
    expect(plan.action).toBe('adopt');
    expect(plan.secondInstalls).toEqual([]);
    expect(plan.steps).toEqual([
      ['agentmbx', ...AGENTMBX_SETUP_ARGS],
      ['agentmbx', 'doctor', '--json'],
    ]);
  });

  it('degrades on an install without version --json (usage error, nothing on stdout)', async () => {
    const probe = await probeAgentMbxHost(fakeRunner(OLD_066, []), located(NPM_BIN, 'npm'));
    expect(probe).toMatchObject({
      state: 'no-contract',
      version: '0.5.66',
      location: { bin: NPM_BIN, installKind: 'npm' },
    });
    if (probe.state === 'no-contract')
      expect(probe.warning).toContain('upgrade agentmbx to >=0.5.67');
  });

  it('reports absent when the binary is missing', async () => {
    const probe = await probeAgentMbxHost(async () => ({
      missing: true,
      exitCode: null,
      stdout: '',
      stderr: '',
    }));
    expect(probe.state).toBe('absent');
    expect(planAgentMbxAdoption(probe)).toMatchObject({ action: 'absent', steps: [] });
  });
});

describe('planAgentMbxAdoption', () => {
  const found = (version: string, kind: string, bin = NPM_BIN, others: unknown[] = []) =>
    probeAgentMbxHost(
      fakeRunner(
        {
          'version --json': ok(
            versionDoc(version, { install_kind: kind, bin, other_installs: others }),
          ),
        },
        [],
      ),
    );

  it('upgrades a real pre-0.5.67 npm install (no version --json) in place under its own prefix', async () => {
    const plan = planAgentMbxAdoption(
      await probeAgentMbxHost(fakeRunner(OLD_066, []), located(NPM_BIN, 'npm')),
      '/opt/homebrew',
    );
    expect(plan.action).toBe('upgrade');
    expect(plan.steps[0]).toEqual([
      'npm',
      'install',
      '-g',
      '--prefix',
      '/opt/homebrew',
      `agentmbx@${AGENTMBX_MANAGED_RANGE}`,
    ]);
  });

  it('upgrades older contract-capable npm installs to the bundled mail generation', async () => {
    for (const version of ['0.5.67', '0.5.131']) {
      const plan = planAgentMbxAdoption(await found(version, 'npm'), '/opt/homebrew');
      expect(plan.action).toBe('upgrade');
      expect(plan.steps[0]).toEqual([
        'npm',
        'install',
        '-g',
        '--prefix',
        '/opt/homebrew',
        'agentmbx@^0.5.132',
      ]);
    }
    expect(planAgentMbxAdoption(await found('0.5.132', 'npm')).action).toBe('adopt');
  });

  it('never upgrades a single binary, a git checkout, a mise shim or an unknown install itself', async () => {
    const cases: [string | null, AgentMbxInstallLocation['installKind'], RegExp][] = [
      ['/usr/local/bin/agentmbx', 'sea', /install script/],
      ['/src/agentmbx/bin/agentmbx.js', 'dev', /git checkout/],
      ['/opt/homebrew/Cellar/mise/2026.9.12/bin/mise', 'mise', /mise/],
      [null, null, /where it was installed/],
    ];
    for (const [bin, kind, how] of cases) {
      const plan = planAgentMbxAdoption(
        await probeAgentMbxHost(fakeRunner(OLD_066, []), located(bin, kind)),
      );
      expect(plan).toMatchObject({ action: 'upgrade-manually', steps: [] });
      expect(plan.reason).toMatch(how);
    }
  });

  it('leaves a newer install alone and names a real second install', async () => {
    expect(planAgentMbxAdoption(await found('0.6.1', 'npm')).action).toBe('above-range');
    const plan = planAgentMbxAdoption(
      await found('0.5.67', 'npm', NPM_BIN, [
        { path: '/usr/local/bin/agentmbx', version: '0.5.40' },
      ]),
    );
    expect(plan.secondInstalls).toEqual(['/usr/local/bin/agentmbx']);
  });

  it('finds the install from the realpath of the agentmbx command', () => {
    const home = '/home/me';
    const launcher = '/home/me/.local/share/agentmbx/bin/agentmbx';
    const io = (
      files: Record<string, string>,
      links: Record<string, string> = {},
    ): AgentMbxLocateIo => ({
      exists: (p) => p in files || p in links,
      realpath: (p) => {
        if (p in links) return links[p] as string;
        if (p in files) return p;
        throw new Error('ENOENT');
      },
      read: (p) => {
        const f = files[p];
        if (f === undefined) throw new Error('ENOENT');
        return f;
      },
    });
    const env = { PATH: '/home/me/.local/share/mise/shims:/opt/homebrew/bin' };
    // npm global install, reached through a PATH symlink.
    expect(
      locateAgentMbxInstall(
        env,
        io({ [NPM_BIN]: '' }, { '/opt/homebrew/bin/agentmbx': NPM_BIN }),
        home,
      ),
    ).toEqual({ bin: NPM_BIN, installKind: 'npm' });
    // A mise shim first on PATH resolves to the mise binary.
    expect(
      locateAgentMbxInstall(
        env,
        io(
          {},
          {
            '/home/me/.local/share/mise/shims/agentmbx':
              '/opt/homebrew/Cellar/mise/2026.9.12/bin/mise',
          },
        ),
        home,
      ).installKind,
    ).toBe('mise');
    // The agentmbx setup launcher names the entry or the single binary it runs.
    const entry = `#!/bin/sh\nAGENTMBX_SEA=''\nAGENTMBX_NODE='/opt/homebrew/bin/node'\nAGENTMBX_ENTRY='${NPM_BIN}'\n`;
    expect(locateAgentMbxInstall({}, io({ [launcher]: entry, [NPM_BIN]: '' }), home)).toEqual({
      bin: NPM_BIN,
      installKind: 'npm',
    });
    const sea = `#!/bin/sh\nAGENTMBX_SEA='/home/me/.local/bin/agentmbx-sea'\nAGENTMBX_ENTRY=''\n`;
    expect(locateAgentMbxInstall({}, io({ [launcher]: sea }), home)).toEqual({
      bin: '/home/me/.local/bin/agentmbx-sea',
      installKind: 'sea',
    });
    // CLEO_AGENTMBX_BIN pointing at a git checkout.
    expect(
      locateAgentMbxInstall(
        { CLEO_AGENTMBX_BIN: '/src/agentmbx/bin/agentmbx.js' },
        io({ '/src/agentmbx/bin/agentmbx.js': '' }),
        home,
      ),
    ).toEqual({ bin: '/src/agentmbx/bin/agentmbx.js', installKind: 'dev' });
    expect(locateAgentMbxInstall(env, io({}), home)).toEqual({ bin: null, installKind: null });
  });

  it('finds the npm prefix on POSIX and Windows layouts', () => {
    expect(npmPrefixOfBin(NPM_BIN)).toBe('/opt/homebrew');
    expect(npmPrefixOfBin(WIN_NPM_BIN)).toBe('C:/Users/me/AppData/Roaming/npm');
    expect(npmPrefixOfBin('/usr/local/bin/agentmbx')).toBeNull();
  });

  it('plans an npm install only for the true npm global install under npm prefix -g (one copy per host)', async () => {
    // [realpath of the entry, what `npm prefix -g` prints, expected --prefix or null]
    const cases: [string, string, string | null][] = [
      [NPM_BIN, '/opt/homebrew\n', '/opt/homebrew'],
      [WIN_NPM_BIN, 'C:\\Users\\me\\AppData\\Roaming\\npm\r\n', 'C:/Users/me/AppData/Roaming/npm'],
      // pnpm global store
      [
        '/home/me/.local/share/pnpm/global/5/.pnpm/agentmbx@0.5.66/node_modules/agentmbx/bin/agentmbx.js',
        '/usr/local',
        null,
      ],
      // bun global
      ['/home/me/.bun/install/global/node_modules/agentmbx/bin/agentmbx.js', '/usr/local', null],
      // yarn classic global
      ['/home/me/.config/yarn/global/node_modules/agentmbx/bin/agentmbx.js', '/usr/local', null],
      // a project's node_modules/.bin on PATH
      ['/repo/node_modules/agentmbx/bin/agentmbx.js', '/usr/local', null],
      // npm layout, but not the prefix npm reports: installing there would add a second copy
      ['/srv/tools/lib/node_modules/agentmbx/bin/agentmbx.js', '/usr/local', null],
      // Windows project-local node_modules: the layout matches, the prefix does not
      [
        'C:\\repo\\node_modules\\agentmbx\\bin\\agentmbx.js',
        'C:\\Users\\me\\AppData\\Roaming\\npm',
        null,
      ],
    ];
    for (const [bin, npmPrefix, expected] of cases) {
      const steps: string[][] = [];
      const stepRunner: HostStepRunner = async (argv) => {
        steps.push([...argv]);
        return { exitCode: 0, stdout: npmPrefix, stderr: '' };
      };
      expect(npmGlobalInstallPrefix(bin, npmPrefix)).toBe(expected);
      for (const kind of ['npm', null] as const) {
        const probe = await probeAgentMbxHost(fakeRunner(OLD_066, []), located(bin, kind));
        const plan = await planHostAgentMbxAdoption(probe, stepRunner);
        const npmSteps = plan.steps.filter((s) => s[0] === 'npm');
        if (expected !== null && kind === 'npm') {
          expect(plan.action).toBe('upgrade');
          expect(npmSteps).toEqual([
            ['npm', 'install', '-g', '--prefix', expected, `agentmbx@${AGENTMBX_MANAGED_RANGE}`],
          ]);
        } else {
          expect(plan).toMatchObject({ action: 'upgrade-manually', steps: [] });
        }
      }
      // A found 0.5.x install reporting install_kind npm from a foreign path is never upgraded either.
      const found = await probeAgentMbxHost(
        fakeRunner({ 'version --json': ok(versionDoc('0.5.60', { bin })) }, []),
      );
      const plan = await planHostAgentMbxAdoption(found, stepRunner);
      expect(plan.action).toBe(expected === null ? 'upgrade-manually' : 'upgrade');
      if (expected === null) expect(plan.reason).toMatch(/package manager that installed it/);
      // Nothing but `npm prefix -g` ran: planning never installs.
      expect(steps.every((s) => s.join(' ') === 'npm prefix -g')).toBe(true);
    }
  });

  it('classifies pnpm, yarn, bun and project node_modules entries as no known kind', () => {
    const io: AgentMbxLocateIo = { exists: () => true, realpath: (p) => p, read: () => '' };
    for (const bin of [
      '/home/me/.bun/install/global/node_modules/agentmbx/bin/agentmbx.js',
      '/repo/node_modules/agentmbx/bin/agentmbx.js',
    ]) {
      expect(locateAgentMbxInstall({ CLEO_AGENTMBX_BIN: bin }, io, '/home/me')).toEqual({
        bin,
        installKind: null,
      });
    }
  });
});

describe('readAgentMbxDoctor', () => {
  it('keeps a warn document (exit 2) as reported', async () => {
    const r = await readAgentMbxDoctor(fakeRunner({ 'doctor --json': ok(DOCTOR_WARN, 2) }, []));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.report.status).toBe('warn');
      expect(r.report.checks[1]?.fix_command).toEqual([
        'agentmbx',
        'identity',
        'takeover',
        '--force',
      ]);
    }
  });

  it('treats an exit without a document as an error', async () => {
    const r = await readAgentMbxDoctor(fakeRunner({ 'doctor --json': ok('', 2) }, []));
    expect(r).toMatchObject({ ok: false, missing: false });
  });
});

describe('adoptHostAgentMbx', () => {
  it('upgrades a real pre-0.5.67 npm install in place, re-probes, runs setup and doctor, and never runs a fix_command', async () => {
    const calls: string[][] = [];
    const steps: string[][] = [];
    const runner = fakeRunner(
      {
        // 0.5.66 refuses --json (exit 2, no stdout); the upgraded 0.5.132 answers it.
        'version --json': [ok('', 2), ok(versionDoc('0.5.132'))],
        ...OLD_066,
        [AGENTMBX_SETUP_ARGS.join(' ')]: ok('done'),
        'doctor --json': ok(
          JSON.stringify({
            ...JSON.parse(DOCTOR_WARN),
            version: '0.5.132',
            checks: [
              ...JSON.parse(DOCTOR_WARN).checks,
              { id: 'daemon', severity: 'ok', label: 'matching daemon (receipt not tested)' },
            ],
          }),
          2,
        ),
      },
      calls,
    );
    const stepRunner: HostStepRunner = async (argv) => {
      steps.push([...argv]);
      return { exitCode: 0, stdout: argv[1] === 'prefix' ? '/opt/homebrew\n' : '', stderr: '' };
    };
    const result = await adoptHostAgentMbx({ runner, stepRunner, locate: located(NPM_BIN, 'npm') });
    expect(result.ok).toBe(true);
    expect(result.versionAfter).toBe('0.5.132');
    expect(steps).toHaveLength(2);
    expect(steps[0]).toEqual(['npm', 'prefix', '-g']);
    expect(steps[1]?.slice(0, 5)).toEqual(['npm', 'install', '-g', '--prefix', '/opt/homebrew']);
    expect(calls).toEqual([
      ['version', '--json'],
      ['--version'],
      ['version', '--json'],
      [...AGENTMBX_SETUP_ARGS],
      ['doctor', '--json'],
    ]);
    expect(result.doctor?.status).toBe('warn');
    // AC4: nothing CLEO runs removes the agentmbx store, keys or registrations.
    expect(calls.flat()).not.toContain('--uninstall');
    expect(calls.flat()).not.toContain('takeover');
  });

  it.each([
    ['changed prefix', '0.5.132', { bin: '/other/lib/node_modules/agentmbx/bin/agentmbx.js' }],
    [
      'changed entry under same prefix',
      '0.5.132',
      { bin: '/opt/homebrew/lib/node_modules/agentmbx/bin/other.js' },
    ],
    ['foreign installer', '0.5.132', { install_kind: 'sea', bin: NPM_BIN }],
    ['unknown entry', '0.5.132', { bin: null }],
    ['below floor', '0.5.131', {}],
    ['above ceiling', '0.6.0', {}],
  ] as const)('refuses setup after npm succeeds with %s', async (_label, version, extra) => {
    const calls: string[][] = [];
    const steps: string[][] = [];
    const result = await adoptHostAgentMbx({
      runner: fakeRunner(
        { 'version --json': [ok(versionDoc('0.5.131')), ok(versionDoc(version, extra))] },
        calls,
      ),
      stepRunner: async (argv) => {
        steps.push([...argv]);
        return { exitCode: 0, stdout: argv[1] === 'prefix' ? '/opt/homebrew' : '', stderr: '' };
      },
    });
    expect(result.ok).toBe(false);
    expect(result.versionAfter).toBe(version);
    expect(result.doctor).toBeNull();
    expect(result.ran.at(-1)).toMatchObject({
      command: 'agentmbx version --json',
      exitCode: 1,
      stderr: expect.stringContaining('setup was not run'),
    });
    expect(calls).toEqual([
      ['version', '--json'],
      ['version', '--json'],
    ]);
    expect(steps).toEqual([
      ['npm', 'prefix', '-g'],
      ['npm', 'install', '-g', '--prefix', '/opt/homebrew', 'agentmbx@^0.5.132'],
    ]);
  });

  it('refuses same-prefix entry drift between approval and executing npm', async () => {
    const calls: string[][] = [];
    const result = await maintainExistingAgentMbx({
      env: {},
      homeRedirected: () => false,
      runner: fakeRunner(
        {
          'version --json': [
            ok(versionDoc('0.5.131')),
            ok(
              versionDoc('0.5.131', {
                bin: '/opt/homebrew/lib/node_modules/agentmbx/bin/other.js',
              }),
            ),
          ],
        },
        calls,
      ),
      stepRunner: async (argv) => {
        expect(argv).toEqual(['npm', 'prefix', '-g']);
        return { exitCode: 0, stdout: '/opt/homebrew', stderr: '' };
      },
      confirm: async () => true,
    });
    expect(result).toMatchObject({ state: 'failed', installed: false });
    expect(calls).toEqual([
      ['version', '--json'],
      ['version', '--json'],
    ]);
  });

  it.each([
    'warn',
    'fail',
    'missing',
  ] as const)('does not claim adoption succeeded when the daemon check is %s', async (severity) => {
    const calls: string[][] = [];
    const report = {
      ...JSON.parse(DOCTOR_WARN),
      version: '0.5.132',
      checks: [
        ...JSON.parse(DOCTOR_WARN).checks,
        ...(severity === 'missing'
          ? []
          : [{ id: 'daemon', severity, label: 'daemon version differs from CLI' }]),
      ],
    };
    const result = await adoptHostAgentMbx({
      runner: fakeRunner(
        {
          'version --json': ok(versionDoc('0.5.132')),
          [AGENTMBX_SETUP_ARGS.join(' ')]: ok('done'),
          'doctor --json': ok(JSON.stringify(report), 2),
        },
        calls,
      ),
      stepRunner: async () => {
        throw new Error('must not run a restart or install');
      },
    });
    expect(result.ok).toBe(false);
    expect(result.doctor?.version).toBe('0.5.132');
    expect(result.ran.at(-1)?.exitCode).toBe(1);
    expect(calls).toEqual([['version', '--json'], [...AGENTMBX_SETUP_ARGS], ['doctor', '--json']]);
  });

  it('installs nothing on a host without agentmbx, and plans only on --dry-run', async () => {
    const absent = await adoptHostAgentMbx({
      runner: async () => ({ missing: true, exitCode: null, stdout: '', stderr: '' }),
      stepRunner: async () => {
        throw new Error('must not run');
      },
    });
    expect(absent).toMatchObject({ ok: false, ran: [] });
    const calls: string[][] = [];
    const dry = await adoptHostAgentMbx({
      dryRun: true,
      runner: fakeRunner({ 'version --json': ok(versionDoc('0.5.132')) }, calls),
    });
    expect(dry.ran).toEqual([]);
    expect(calls).toEqual([['version', '--json']]);
  });

  it('leaves an install above the tested range alone and reports success', async () => {
    const result = await adoptHostAgentMbx({
      runner: fakeRunner({ 'version --json': ok(versionDoc('0.6.1')) }, []),
      stepRunner: async () => {
        throw new Error('must not run');
      },
    });
    expect(result).toMatchObject({ ok: true, ran: [], plan: { action: 'above-range' } });
  });
});

describe('automatic existing AgentMBX maintenance', () => {
  const home = { env: {}, homeRedirected: () => false };
  const readyDoctor = JSON.stringify({
    schema: 'agentmbx.doctor/v1',
    version: '0.5.132',
    host: 'fixture',
    status: 'ok',
    checks: [{ id: 'daemon', severity: 'ok', label: 'matching daemon' }],
  });
  it('updates a known old npm install once, confirms daemon, never offers fresh uninstall', async () => {
    const calls: string[][] = [];
    const steps: string[][] = [];
    const result = await maintainExistingAgentMbx({
      ...home,
      runner: fakeRunner(
        {
          'version --json': [
            ok(versionDoc('0.5.131')),
            ok(versionDoc('0.5.131')),
            ok(versionDoc('0.5.132')),
          ],
          [AGENTMBX_SETUP_ARGS.join(' ')]: ok('done'),
          'doctor --json': ok(readyDoctor),
        },
        calls,
      ),
      stepRunner: async (argv) => {
        steps.push([...argv]);
        return { exitCode: 0, stdout: argv[1] === 'prefix' ? '/opt/homebrew' : '', stderr: '' };
      },
      confirm: async () => true,
    });
    expect(result).toMatchObject({
      kind: 'upgrade',
      state: 'done',
      installed: true,
      previousVersion: '0.5.131',
      version: '0.5.132',
    });
    expect(result?.undo).toBeUndefined();
    expect(steps.filter((step) => step[1] === 'install')).toEqual([
      ['npm', 'install', '-g', '--prefix', '/opt/homebrew', 'agentmbx@^0.5.132'],
    ]);
    expect(calls).toContainEqual([...AGENTMBX_SETUP_ARGS]);
    expect(calls.flat()).not.toContain('--uninstall');
    expect(calls.flat()).not.toContain('takeover');
    expect(calls.flat()).not.toContain('revoke');
  });

  it('checks a current install without rerunning setup or installing', async () => {
    const calls: string[][] = [];
    const result = await maintainExistingAgentMbx({
      ...home,
      runner: fakeRunner(
        {
          'version --json': ok(versionDoc('0.5.132')),
          'doctor --json': ok(readyDoctor),
        },
        calls,
      ),
      stepRunner: async () => {
        throw new Error('must not install');
      },
      confirm: async () => {
        throw new Error('must not ask');
      },
    });
    expect(result).toBeNull();
    expect(calls).toEqual([
      ['version', '--json'],
      ['doctor', '--json'],
    ]);
  });

  it('names the daemon restart while the old daemon runs, after the update and on every later run', async () => {
    const running = { daemon: { running: true, reachable: true, version: '0.5.131', pid: 1 } };
    const refused = { ...ok('', 1), stderr: "Run 'agentmbx doctor' and inspect the listener" };
    const expected = {
      state: 'failed',
      version: '0.5.132',
      reason: expect.stringContaining('its daemon still runs 0.5.131'),
      fix: expect.stringMatching(/start.*daemon.*, then cleo upgrade agentmbx$/),
    };
    const steps: string[][] = [];
    const answers = {
      'version --json': [
        ok(versionDoc('0.5.131')),
        ok(versionDoc('0.5.131')),
        ok(versionDoc('0.5.132', running)),
      ],
      [AGENTMBX_SETUP_ARGS.join(' ')]: refused,
      'doctor --json': ok(DOCTOR_WARN.replace('0.5.67', '0.5.132'), 2),
    };
    const calls: string[][] = [];
    const opts = {
      runner: fakeRunner(answers, calls),
      stepRunner: async (argv: readonly string[]) => {
        steps.push([...argv]);
        return { exitCode: 0, stdout: argv[1] === 'prefix' ? '/opt/homebrew' : '', stderr: '' };
      },
    };
    const maintain = () =>
      maintainExistingAgentMbx({ ...home, ...opts, confirm: async () => true });
    expect(await maintain()).toMatchObject(expected);
    expect(await maintain()).toMatchObject(expected);
    // The explicit command names the same step.
    expect(await adoptHostAgentMbx(opts)).toMatchObject({
      ok: false,
      staleDaemon: { reason: expected.reason, fix: expected.fix },
    });
    // Nothing but npm and the three agentmbx reads and setup ran: no restart.
    expect(steps.every(([command]) => command === 'npm')).toBe(true);
    expect(new Set(calls.map(([command]) => command))).toEqual(
      new Set(['version', 'setup', 'doctor']),
    );
  });

  it('declines a planned upgrade without installing and refuses an override or redirected home', async () => {
    const calls: string[][] = [];
    const result = await maintainExistingAgentMbx({
      ...home,
      runner: fakeRunner({ 'version --json': ok(versionDoc('0.5.131')) }, calls),
      stepRunner: async (argv) => {
        expect(argv).toEqual(['npm', 'prefix', '-g']);
        return { exitCode: 0, stdout: '/opt/homebrew', stderr: '' };
      },
      confirm: async () => false,
    });
    expect(result).toMatchObject({ state: 'declined', installed: false });
    expect(calls).toEqual([['version', '--json']]);
    for (const guard of [
      { env: { CLEO_AGENTMBX_BIN: '/chosen/agentmbx' } },
      { homeRedirected: () => true },
    ]) {
      expect(
        await maintainExistingAgentMbx({
          ...home,
          ...guard,
          runner: async () => {
            throw new Error('must not probe');
          },
          confirm: async () => {
            throw new Error('must not ask');
          },
        }),
      ).toBeNull();
    }
  });

  it('does not replace a foreign installer or proceed after plan drift', async () => {
    const calls: string[][] = [];
    const blocked = await maintainExistingAgentMbx({
      ...home,
      runner: fakeRunner(
        {
          'version --json': ok(
            versionDoc('0.5.131', { install_kind: 'sea', bin: '/foreign/agentmbx' }),
          ),
        },
        calls,
      ),
      stepRunner: async () => {
        throw new Error('must not install');
      },
      confirm: async () => {
        throw new Error('must not ask');
      },
    });
    expect(blocked).toMatchObject({
      state: 'failed',
      installed: false,
      fix: 'upgrade agentmbx to ^0.5.132 where it was installed',
    });
    const drifted = await maintainExistingAgentMbx({
      ...home,
      runner: fakeRunner(
        {
          'version --json': [ok(versionDoc('0.5.131')), ok(versionDoc('0.5.132'))],
        },
        calls,
      ),
      stepRunner: async (argv) => {
        expect(argv).toEqual(['npm', 'prefix', '-g']);
        return { exitCode: 0, stdout: '/opt/homebrew', stderr: '' };
      },
      confirm: async () => true,
    });
    expect(drifted).toMatchObject({ state: 'failed', installed: false });
  });
});

describe('cleo doctor agentmbx check', () => {
  it('embeds agentmbx doctor --json as reported and only displays its fixes', async () => {
    const calls: string[][] = [];
    const check = await checkAgentMbxHost(
      fakeRunner(
        { 'version --json': ok(versionDoc('0.5.132')), 'doctor --json': ok(DOCTOR_WARN, 2) },
        calls,
      ),
    );
    expect(check.status).toBe('warning');
    expect(check.details?.['agentmbxDoctor']).toMatchObject({
      schema: 'agentmbx.doctor/v1',
      status: 'warn',
    });
    expect(check.message).toContain('statusline:claude');
    expect(calls).toEqual([
      ['version', '--json'],
      ['doctor', '--json'],
    ]);
  });

  it('reports an error when agentmbx doctor --json exits with no document', async () => {
    const check = await checkAgentMbxHost(
      fakeRunner({ 'version --json': ok(versionDoc('0.5.132')), 'doctor --json': ok('', 2) }, []),
    );
    expect(check.status).toBe('error');
    expect(check.message).toContain('gave no agentmbx.doctor/v1 document');
  });
});

describe('@cleocode/cleo package (AC1, AC4)', () => {
  const pkg = JSON.parse(
    readFileSync(fileURLToPath(new URL('../../../../cleo/package.json', import.meta.url)), 'utf8'),
  ) as { dependencies: Record<string, string>; scripts: Record<string, string> };

  it('declares agentmbx as a regular dependency inside the tested range', () => {
    const range = pkg.dependencies['agentmbx'] ?? '';
    expect(range).toBe(AGENTMBX_MANAGED_RANGE);
    expect(range).toMatch(/^\^0\.5\.\d+$/);
    const floor = range.slice(1);
    expect(mbxVersionAtLeast(floor, AGENTMBX_TESTED_MIN)).toBe(true);
    expect(mbxVersionAtLeast(floor, AGENTMBX_TESTED_CEILING)).toBe(false);
  });

  it('has no uninstall hook that could touch the agentmbx store', () => {
    expect(Object.keys(pkg.scripts).filter((s) => /uninstall/.test(s))).toEqual([]);
  });
});

describe('chooseAgentMbxModule (in-process agentmbx/core and agentmbx/relay)', () => {
  const HOST_DIR = '/opt/homebrew/lib/node_modules/agentmbx';
  const BUNDLED_DIR = '/g/lib/node_modules/@cleocode/cleo/node_modules/agentmbx';
  const io = (
    o: {
      host?: AgentMbxInstallLocation;
      versions?: Record<string, string>;
      bundled?: string | null;
      daemon?: { reachable: boolean; version: string | null } | null;
    },
    asked: string[] = [],
  ): AgentMbxModuleIo => ({
    locate: () => o.host ?? { bin: null, installKind: null },
    readVersion: (dir) => o.versions?.[dir] ?? null,
    bundledDir: () => (o.bundled === undefined ? BUNDLED_DIR : o.bundled),
    bundledDaemon: async (dir) => {
      asked.push(dir);
      return o.daemon === undefined ? { reachable: false, version: null } : o.daemon;
    },
  });
  const npmHost: AgentMbxInstallLocation = {
    bin: `${HOST_DIR}/bin/agentmbx.js`,
    installKind: 'npm',
  };

  it('loads the host install, even when it is newer than the bundled copy, and never asks the bundled copy', async () => {
    const asked: string[] = [];
    const choice = await chooseAgentMbxModule(
      'relay',
      undefined,
      io({ host: npmHost, versions: { [HOST_DIR]: '0.6.1', [BUNDLED_DIR]: '0.5.69' } }, asked),
    );
    expect(choice).toEqual({
      ok: true,
      origin: 'host',
      version: '0.6.1',
      specifier: `file://${HOST_DIR}/dist/relay-stateless.js`,
    });
    expect(asked).toEqual([]);
  });

  it('refuses a host install below the module minimum instead of falling back to the bundled copy', async () => {
    const choice = await chooseAgentMbxModule(
      'core',
      undefined,
      io({ host: npmHost, versions: { [HOST_DIR]: '0.5.63', [BUNDLED_DIR]: '0.5.69' } }),
    );
    expect(choice.ok).toBe(false);
  });

  it('refuses a single-binary host install (no in-process module) instead of the bundled copy', async () => {
    const choice = await chooseAgentMbxModule(
      'core',
      undefined,
      io({
        host: { bin: '/usr/local/bin/agentmbx', installKind: 'sea' },
        versions: { [BUNDLED_DIR]: '0.5.69' },
      }),
    );
    expect(choice.ok).toBe(false);
  });

  it('loads the bundled copy only when no host install exists, it is in range and no other daemon runs', async () => {
    const asked: string[] = [];
    const choice = await chooseAgentMbxModule(
      'core',
      undefined,
      io({ versions: { [BUNDLED_DIR]: '0.5.69' } }, asked),
    );
    expect(choice).toEqual({
      ok: true,
      origin: 'bundled',
      version: '0.5.69',
      specifier: `file://${BUNDLED_DIR}/dist/core.js`,
    });
    expect(asked).toEqual([BUNDLED_DIR]);
  });

  it('accepts a reachable daemon of the same version as the bundled copy', async () => {
    const choice = await chooseAgentMbxModule(
      'core',
      undefined,
      io({ versions: { [BUNDLED_DIR]: '0.5.69' }, daemon: { reachable: true, version: '0.5.69' } }),
    );
    expect(choice.ok).toBe(true);
  });

  it('refuses the bundled copy when a daemon of another version answers', async () => {
    const choice = await chooseAgentMbxModule(
      'core',
      undefined,
      io({ versions: { [BUNDLED_DIR]: '0.5.69' }, daemon: { reachable: true, version: '0.5.70' } }),
    );
    expect(choice.ok).toBe(false);
  });

  it('refuses a bundled copy outside the tested range, or one it cannot ask', async () => {
    expect(
      (await chooseAgentMbxModule('core', undefined, io({ versions: { [BUNDLED_DIR]: '0.5.66' } })))
        .ok,
    ).toBe(false);
    expect(
      (await chooseAgentMbxModule('core', undefined, io({ versions: { [BUNDLED_DIR]: '0.6.0' } })))
        .ok,
    ).toBe(false);
    expect(
      (
        await chooseAgentMbxModule(
          'core',
          undefined,
          io({ versions: { [BUNDLED_DIR]: '0.5.69' }, daemon: null }),
        )
      ).ok,
    ).toBe(false);
    expect((await chooseAgentMbxModule('core', undefined, io({ bundled: null }))).ok).toBe(false);
  });

  it('takes an override first and version-checks it when it is a path', async () => {
    expect(
      await chooseAgentMbxModule(
        'relay',
        '/x/agentmbx/dist/relay-stateless.js',
        io({ host: npmHost, versions: { '/x/agentmbx': '0.5.66' } }),
      ),
    ).toEqual({
      ok: true,
      origin: 'override',
      version: '0.5.66',
      specifier: 'file:///x/agentmbx/dist/relay-stateless.js',
    });
    expect(
      (
        await chooseAgentMbxModule(
          'relay',
          '/x/agentmbx/dist/relay-stateless.js',
          io({ versions: { '/x/agentmbx': '0.5.64' } }),
        )
      ).ok,
    ).toBe(false);
  });
});

describe('setUpBundledAgentMbx (T16649)', () => {
  const DIR = '/g/lib/node_modules/@cleocode/cleo/node_modules/agentmbx';
  const LAUNCHER = '/home/me/.local/share/agentmbx/bin/agentmbx';
  const TABLE = [
    'app: installed AgentMBX.app 0.5.131 from the signed release',
    'CLI     RESULT     WHAT        FILE',
    'claude  added      mcp server  ~/.claude.json',
    'claude  updated    hooks       ~/.claude/settings.json',
    'codex   added      hooks       ~/.codex/hooks.json',
    'kimi    unchanged  mcp server  ~/.kimi-code/mcp.json',
    'skill   added      agentmbx    ~/.agents/skills/agentmbx',
  ].join('\n');

  /** A computer without agentmbx; the set-up writes the launcher unless `leaves` is null. */
  async function setUp(
    o: {
      has?: string | null;
      dir?: string | null;
      version?: string;
      daemon?: Awaited<ReturnType<AgentMbxModuleIo['bundledDaemon']>>;
      yes?: boolean;
      initCode?: number;
      exitCode?: number | null;
      stdout?: string;
      stderr?: string;
      leaves?: string | null;
      env?: NodeJS.ProcessEnv;
    } = {},
  ) {
    let bin = o.has ?? null;
    const ran: string[][] = [];
    let asked = 0;
    const result = await setUpBundledAgentMbx({
      env: o.env ?? {},
      confirm: async () => {
        asked += 1;
        return o.yes ?? true;
      },
      io: {
        locate: () => ({ bin, installKind: null }),
        readVersion: () => o.version ?? '0.5.131',
        bundledDir: () => (o.dir === undefined ? DIR : o.dir),
        bundledDaemon: async () =>
          o.daemon === undefined ? { reachable: false, version: null } : o.daemon,
      },
      stepRunner: async (argv) => {
        ran.push([...argv]);
        if (argv[2] === 'init')
          return { exitCode: o.initCode ?? 0, stdout: '', stderr: 'no space' };
        bin = o.leaves === undefined ? LAUNCHER : o.leaves;
        const exitCode = o.exitCode === undefined ? 0 : o.exitCode;
        return { exitCode, stdout: o.stdout ?? TABLE, stderr: o.stderr ?? '' };
      },
    });
    return { result, ran, asked };
  }

  it('sets up the bundled copy once, without an owner key, and names the changed agents', async () => {
    const { result, ran, asked } = await setUp();
    expect(asked).toBe(1);
    const entry = [process.execPath, `${DIR}/bin/agentmbx.js`];
    // First this computer only: the set-up alone would listen in the local network.
    expect(ran).toEqual([
      [...entry, 'init', '--bind', '127.0.0.1'],
      [...entry, ...AGENTMBX_SETUP_ARGS],
    ]);
    // Without these a system dialog or a passphrase prompt appears.
    expect(ran[1]).toEqual(expect.arrayContaining(['--yes', '--no-owner', '--policy', 'ask']));
    expect(result).toEqual({
      state: 'done',
      installed: true,
      version: '0.5.131',
      reason: null,
      restart: ['Claude Code', 'Codex'],
      command: expect.stringMatching(/agentmbx$/),
      app: '~/Applications/AgentMBX.app',
      undo: expect.stringMatching(
        /agentmbx" setup --uninstall --yes && ".*agentmbx" daemon uninstall$/,
      ),
    });
  });

  it.each([
    ['an install of the person', { has: '/usr/local/bin/agentmbx' }],
    ['a command named by hand', { env: { CLEO_AGENTMBX_BIN: '/x/agentmbx' } }],
    ['AgentMBX switched off', { env: { CLEO_AGENTMBX_DISABLE: '1' } }],
  ])('leaves %s alone and asks nothing', async (_, o) => {
    expect(await setUp(o)).toEqual({ result: null, ran: [], asked: 0 });
  });

  it('runs nothing when declined', async () => {
    const { result, ran } = await setUp({ yes: false });
    expect(ran).toEqual([]);
    expect(result).toMatchObject({ state: 'declined', installed: false, fix: 'cleo login nexus' });
  });

  it.each([
    ['no bundled copy', { dir: null }, 'brings no agentmbx'],
    ['one outside the tested range', { version: '0.6.0' }, 'brings no agentmbx'],
    ['a copy npx deletes again', { dir: '/h/.npm/_npx/1/node_modules/agentmbx' }, 'temporary'],
    ['a copy that does not start', { daemon: null }, 'does not start'],
    [
      'an install outside the PATH whose daemon is stopped',
      { daemon: { reachable: false, version: null, others: ['/opt/x/bin/agentmbx'] } },
      '/opt/x/bin/agentmbx',
    ],
    [
      'the mail of an install whose daemon is stopped or busy',
      { daemon: { reachable: false, version: null, others: [], store: '/h/mbx.db' } },
      '/h/mbx.db',
    ],
    ['a daemon without its command', { daemon: { reachable: true, version: '0.5.131' } }, 'runs'],
  ])('with %s runs nothing, asks nothing and says what to do', async (_, o, reason) => {
    const { result, ran, asked } = await setUp(o);
    expect([ran, asked]).toEqual([[], 0]);
    expect(result).toMatchObject({
      state: 'failed',
      installed: false,
      reason: expect.stringContaining(reason),
      fix: expect.any(String),
    });
  });

  it('knows a redirected home, also through a link or without an account entry', () => {
    const same = ['/h', '/h'] as const;
    expect(isHomeRedirected(() => [same, same])).toBe(false);
    expect(isHomeRedirected(() => [['/tmp/trial', '/h/cleo'], same])).toBe(true);
    expect(isHomeRedirected(() => [same, ['/tmp/trial', '/h']])).toBe(true);
    expect(
      isHomeRedirected(() => {
        throw new Error('no entry');
      }),
    ).toBe(false);
  });

  it.each([
    ['0.5.131', 0, ''],
    ['0.5.132', 1, '\nSetup is not complete.'],
  ])('without a user service manager names the start command, not a second set-up (%s)', async (_, exitCode, end) => {
    const line =
      'daemon: this computer has no systemd user session, so no background service was installed. Start it yourself';
    const { result } = await setUp({ exitCode, stdout: `${TABLE}\n${line}${end}` });
    expect(result).toMatchObject({
      state: 'failed',
      installed: true,
      reason: expect.stringMatching(/no background service was installed$/),
      fix: expect.stringMatching(/agentmbx" daemon$/),
      undo: expect.not.stringContaining('daemon uninstall'),
    });
  });

  it('names why a set-up failed, and one next step that works', async () => {
    const stdout = `app: warning: could not refresh the app\n${TABLE}\ndaemon: install failed (no systemd); run 'agentmbx daemon install' later`;
    const partly = await setUp({ exitCode: 1, stdout });
    expect(partly.result).toMatchObject({
      state: 'failed',
      installed: true,
      reason: expect.stringMatching(/^daemon: install failed/),
      restart: ['Claude Code', 'Codex'],
      fix: expect.stringContaining('setup --yes --no-owner'),
    });
    // 0.5.132: the service is there, but nothing answers.
    const silent = await setUp({
      exitCode: 1,
      stdout: `${TABLE}\ndaemon: the service was installed, but no daemon answers on port 7373; see /h/daemon.log\nSetup is not complete.`,
    });
    expect(silent.result).toMatchObject({
      state: 'failed',
      installed: true,
      reason: expect.stringMatching(/^daemon: .*no daemon answers on port 7373/),
      fix: expect.stringContaining('setup --yes'),
    });
    // An agent that is not installed is no reason; the real one comes on stderr, or as an error row.
    const absent = `claude  skipped    -           -  not found\n${TABLE}`;
    const port = await setUp({
      exitCode: 1,
      stdout: absent,
      stderr: 'port 7373 on 127.0.0.1 is in use by another program: error EADDRINUSE',
    });
    expect(port.result).toMatchObject({ reason: expect.stringMatching(/^port 7373 .* in use/) });
    const row = 'codex   error      hooks       ~/.codex/hooks.json  permission denied';
    const unwritable = await setUp({ exitCode: 1, stdout: `${absent}\n${row}` });
    expect(unwritable.result).toMatchObject({ reason: row });
    const late = await setUp({ exitCode: null, stdout: '', leaves: null });
    expect(late.result).toMatchObject({
      state: 'failed',
      installed: false,
      reason: expect.stringContaining('no answer in time'),
      fix: expect.stringMatching(/init --bind 127\.0\.0\.1 && .* setup --yes/),
    });
    const closed = await setUp({ initCode: 1 });
    expect(closed.ran).toHaveLength(1);
    expect(closed.result).toMatchObject({ state: 'failed', installed: false, reason: 'no space' });
  });
});
