/**
 * The first setup's question (T16373): asked once, never without a terminal,
 * an aborted sign-in stays local, matches are shown for choice, and one line
 * says the result. Core, sign-in and prompts are mocked; the stored answer is
 * a real file in a temporary CLEO home.
 *
 * @task T16373
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NexusFirstRunResult, NexusLoginResult, NexusNamedProject } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pullExistingNexusProject = vi.fn();
vi.mock('@cleocode/core/cloud/nexus-first-run.js', () => ({ pullExistingNexusProject }));

const deviceEnabled = vi.fn(() => true);
const devices = vi.fn(async (): Promise<unknown[]> => []);
class SealedNexusDevice {
  origin = 'https://api.nexus.test';
  currentBearer(): string {
    return 'set';
  }
}
vi.mock('@cleocode/core/cloud/nexus-device.js', () => ({
  isNexusDeviceEnabled: deviceEnabled,
  SealedNexusDevice,
  NexusDeviceStore: class {
    list = devices;
  },
}));
vi.mock('@cleocode/core/cloud/nexus-auth.js', () => ({
  resolveNexusApiUrl: () => 'https://api.nexus.test',
}));

const runNexusLogin = vi.fn();
vi.mock('../nexus-account-cli.js', () => ({ runNexusLogin }));
vi.mock('../../commands/web.js', () => ({ openBrowser: vi.fn() }));
vi.mock('../nexus-first-run-cli.js', () => ({
  agentMbxLinkWarnings: () => [],
  runAgentMbxLinkCli: async () => null,
  runNexusFirstRunCli: vi.fn(),
  nexusFirstRunSummary: () => 'Restoring failed.',
}));

const promptAllowed = vi.fn(() => true);
vi.mock('../prompt-allowed.js', () => ({ promptAllowed }));
const select = vi.fn();
const confirm = vi.fn();
vi.mock('../readline-wizard-io.js', () => ({
  ReadlineWizardIO: class {
    select = select;
    confirm = confirm;
    close(): void {}
  },
}));

const { askNexusSetup, nexusSetupLine, pullNexusProject } = await import('../nexus-setup-cli.js');
const { readNexusSetupAnswer } = await import('@cleocode/core/cloud/nexus-setup-answer.js');

const LOGIN: NexusLoginResult = {
  apiUrl: 'https://api.nexus.test',
  user: { id: 'u-1', email: 'dev@example.test' },
  organization: null,
  expiresAt: null,
  credentialsPath: '/tmp/x',
  warnings: [],
  device: { deviceId: 'd-1', name: 'laptop', state: 'active', profile: 'device', created: true },
  scopes: ['projects:read'],
};

function result(fields: Partial<NexusFirstRunResult>): NexusFirstRunResult {
  return {
    state: 'restored',
    reason: null,
    projectRoot: '/p',
    link: null,
    offer: null,
    backup: null,
    restore: null,
    projects: [],
    nextCommand: null,
    choices: [],
    warnings: [],
    ...fields,
  };
}

let home: string;
let savedHome: string | undefined;
let said: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'nexus-setup-'));
  savedHome = process.env['CLEO_HOME'];
  process.env['CLEO_HOME'] = home;
  vi.clearAllMocks();
  promptAllowed.mockReturnValue(true);
  deviceEnabled.mockReturnValue(true);
  devices.mockResolvedValue([]);
  said = '';
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    said += String(chunk);
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  if (savedHome === undefined) delete process.env['CLEO_HOME'];
  else process.env['CLEO_HOME'] = savedHome;
  rmSync(home, { recursive: true, force: true });
});

const pick = (index: number) =>
  select.mockImplementationOnce(async (_q: string, options: string[]) => options[index]);

describe('the question', () => {
  it('only this computer is stored and never asked again', async () => {
    pick(1);
    expect(await askNexusSetup()).toEqual({ state: 'local', login: null });
    expect(readNexusSetupAnswer()).toBe('local_only');
    expect(await askNexusSetup()).toEqual({ state: 'local', login: null });
    expect(select).toHaveBeenCalledTimes(1);
    expect(runNexusLogin).not.toHaveBeenCalled();
  });

  it('Cleo Nexus says what is sent unencrypted, then signs in', async () => {
    pick(0);
    runNexusLogin.mockResolvedValueOnce(LOGIN);
    expect(await askNexusSetup()).toEqual({ state: 'signed-in', login: LOGIN });
    expect(select.mock.calls[0]?.[1][0]).toContain('name and Git address');
    expect(readNexusSetupAnswer()).toBe('cloud_sync');
  });

  it('an aborted sign-in stays local, names the command, and does not ask again', async () => {
    pick(0);
    runNexusLogin.mockRejectedValueOnce(new Error('stopped'));
    expect(await askNexusSetup()).toEqual({ state: 'later', login: null });
    expect(said).toContain('cleo login nexus');
    expect(await askNexusSetup()).toEqual({ state: 'later', login: null });
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('without a terminal nothing is asked or stored', async () => {
    promptAllowed.mockReturnValue(false);
    expect(await askNexusSetup()).toEqual({ state: 'later', login: null });
    expect(select).not.toHaveBeenCalled();
    expect(readNexusSetupAnswer()).toBeNull();
  });

  it('a computer that is already signed in is not asked', async () => {
    devices.mockResolvedValue([new SealedNexusDevice()]);
    expect(await askNexusSetup()).toEqual({ state: 'later', login: null });
    expect(select).not.toHaveBeenCalled();
  });

  it('an interrupted question stores nothing and does not throw', async () => {
    select.mockRejectedValueOnce(new Error('Interrupted (Ctrl-C)'));
    expect(await askNexusSetup()).toEqual({ state: 'later', login: null });
    expect(readNexusSetupAnswer()).toBeNull();
  });
});

describe('the choice between projects with the same Git address', () => {
  const project = (projectId: string): NexusNamedProject => ({
    projectId,
    name: 'demo',
    nameSource: 'label',
    label: 'demo',
    organizationName: 'Personal',
    lastSyncAt: null,
    hasBackup: true,
    onThisDevice: false,
    restoreCommand: 'x',
    restoreByNameCommand: null,
  });

  async function choose(matches: NexusNamedProject[], incomplete = false) {
    await pullNexusProject(LOGIN, '/p');
    return pullExistingNexusProject.mock.calls[0]?.[1](matches, incomplete);
  }

  it('lists every match with its id, and "none of these" last', async () => {
    pick(1);
    const two = [project('id-1'), project('id-2')];
    expect(await choose(two)).toBe(two[1]);
    const options = select.mock.calls[0]?.[1];
    expect(options).toHaveLength(3);
    expect(options[0]).toContain('id-1');
    pick(1);
    pullExistingNexusProject.mockClear();
    expect(await choose([project('id-1')])).toBeNull();
  });

  it('a list cut short with no match is only a new project when the person says so', async () => {
    confirm.mockResolvedValueOnce(true);
    expect(await choose([], true)).toBeNull();
    confirm.mockResolvedValueOnce(false);
    pullExistingNexusProject.mockClear();
    await expect(choose([], true)).rejects.toThrow('cut short');
  });
});

describe('the result line', () => {
  const snapshot = {
    checkpointId: 'cp-1',
    parentCheckpointId: null,
    deviceId: 'd-1',
    deviceName: 'laptop',
    replicaId: 'r-1',
    coversSeq: 1,
    createdAt: '2026-10-02T12:00:00.000Z',
    sizeBytes: 10,
    rows: 7,
    endorsedBy: [],
  };
  const restore = { status: 'restored' as const, snapshot, tables: 4, safetyBackup: null };

  it('a pull gives the counts, the check and the sync state', () => {
    const line = nexusSetupLine(LOGIN, result({ restore, syncOn: true }));
    expect(line).toContain('7 rows in 4 tables, checked');
    expect(line).toContain('Sync is on.');
  });

  it('a project on hold gives the reason and never claims that sync is on', () => {
    const line = nexusSetupLine(
      LOGIN,
      result({
        restore,
        syncOn: false,
        warnings: [{ code: 'W_SYNC_HELD', message: 'sync is on hold in Cleo Nexus' }],
      }),
    );
    expect(line).toContain('sync is on hold in Cleo Nexus');
    expect(line).not.toContain('Sync is on.');
  });

  it('a new project is said to be new, a failure gives its reason', () => {
    expect(
      nexusSetupLine(
        LOGIN,
        result({ state: 'backed-up', backup: { status: 'pushed', snapshot }, syncOn: true }),
      ),
    ).toContain('new in Cleo Nexus: 7 rows backed up. Sync is on.');
    expect(
      nexusSetupLine(
        LOGIN,
        result({ state: 'restore-failed', warnings: [{ code: 'X', message: 'other content' }] }),
      ),
    ).toBe('Restoring failed. (other content)');
  });
});
