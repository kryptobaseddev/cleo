/**
 * The host's one AgentMBX install (T14980, ADR-100 sections 2.1 and 2.2).
 *
 * @task T14980
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkAgentMbxHost } from '../../system/health.js';
import type { MbxRunner, MbxRunResult } from '../agentmbx.js';
import {
  AGENTMBX_TESTED_RANGE,
  adoptHostAgentMbx,
  type HostStepRunner,
  npmPrefixOfBin,
  planAgentMbxAdoption,
  probeAgentMbxHost,
  readAgentMbxDoctor,
} from '../agentmbx-host.js';

const NPM_BIN = '/opt/homebrew/lib/node_modules/agentmbx/bin/agentmbx.js';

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
      fakeRunner({ 'version --json': ok(versionDoc('0.5.67')) }, []),
    );
    expect(probe.state).toBe('found');
    const plan = planAgentMbxAdoption(probe);
    expect(plan.action).toBe('adopt');
    expect(plan.secondInstalls).toEqual([]);
    expect(plan.steps).toEqual([
      ['agentmbx', 'setup', '--yes'],
      ['agentmbx', 'doctor', '--json'],
    ]);
  });

  it('degrades on an install without version --json (usage error, nothing on stdout)', async () => {
    const probe = await probeAgentMbxHost(
      fakeRunner({ '--version': ok('agentmbx 0.5.66 (npm, node 24, darwin-arm64)\n') }, []),
    );
    expect(probe).toMatchObject({ state: 'no-contract', version: '0.5.66' });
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

  it('upgrades a below-range npm install in place under its own prefix', async () => {
    const plan = planAgentMbxAdoption(await found('0.5.60', 'npm'));
    expect(plan.action).toBe('upgrade');
    expect(plan.steps[0]).toEqual([
      'npm',
      'install',
      '-g',
      '--prefix',
      '/opt/homebrew',
      `agentmbx@${AGENTMBX_TESTED_RANGE}`,
    ]);
  });

  it('never upgrades a single binary or a git checkout itself', async () => {
    expect(
      planAgentMbxAdoption(await found('0.5.60', 'sea', '/usr/local/bin/agentmbx')),
    ).toMatchObject({
      action: 'upgrade-manually',
      steps: [],
    });
    expect(
      planAgentMbxAdoption(await found('0.5.60', 'dev', '/src/agentmbx/bin/agentmbx.js')),
    ).toMatchObject({
      action: 'upgrade-manually',
      steps: [],
    });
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

  it('finds the npm prefix on POSIX and Windows layouts', () => {
    expect(npmPrefixOfBin(NPM_BIN)).toBe('/opt/homebrew');
    expect(npmPrefixOfBin('C:\\npm\\node_modules\\agentmbx\\bin\\agentmbx.js')).toBe('C:/npm');
    expect(npmPrefixOfBin('/usr/local/bin/agentmbx')).toBeNull();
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
  it('upgrades in place, re-probes, runs setup and doctor, and never runs a fix_command', async () => {
    const calls: string[][] = [];
    const steps: string[][] = [];
    const runner = fakeRunner(
      {
        'version --json': [ok(versionDoc('0.5.60')), ok(versionDoc('0.5.67'))],
        'setup --yes': ok('done'),
        'doctor --json': ok(DOCTOR_WARN, 2),
      },
      calls,
    );
    const stepRunner: HostStepRunner = async (argv) => {
      steps.push([...argv]);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const result = await adoptHostAgentMbx({ runner, stepRunner });
    expect(result.ok).toBe(true);
    expect(result.versionAfter).toBe('0.5.67');
    expect(steps).toHaveLength(1);
    expect(steps[0]?.slice(0, 5)).toEqual(['npm', 'install', '-g', '--prefix', '/opt/homebrew']);
    expect(calls).toEqual([
      ['version', '--json'],
      ['version', '--json'],
      ['setup', '--yes'],
      ['doctor', '--json'],
    ]);
    expect(result.doctor?.status).toBe('warn');
    // AC4: nothing CLEO runs removes the agentmbx store, keys or registrations.
    expect(calls.flat()).not.toContain('--uninstall');
    expect(calls.flat()).not.toContain('takeover');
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
      runner: fakeRunner({ 'version --json': ok(versionDoc('0.5.67')) }, calls),
    });
    expect(dry.ran).toEqual([]);
    expect(calls).toEqual([['version', '--json']]);
  });
});

describe('cleo doctor agentmbx check', () => {
  it('embeds agentmbx doctor --json as reported and only displays its fixes', async () => {
    const calls: string[][] = [];
    const check = await checkAgentMbxHost(
      fakeRunner(
        { 'version --json': ok(versionDoc('0.5.67')), 'doctor --json': ok(DOCTOR_WARN, 2) },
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
});

describe('@cleocode/cleo dependency (AC1, AC4)', () => {
  const pkg = JSON.parse(
    readFileSync(fileURLToPath(new URL('../../../../cleo/package.json', import.meta.url)), 'utf8'),
  ) as { dependencies: Record<string, string>; scripts: Record<string, string> };

  it('declares agentmbx in the tested range as a regular dependency', () => {
    expect(pkg.dependencies['agentmbx']).toBe(AGENTMBX_TESTED_RANGE);
  });

  it('has no uninstall hook that could touch the agentmbx store', () => {
    expect(Object.keys(pkg.scripts).filter((s) => /uninstall/.test(s))).toEqual([]);
  });
});
