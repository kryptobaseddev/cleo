/**
 * `cleo login nexus` guided first run glue (T13102): `--yes` passes consent
 * `yes` and never prompts; a terminal is asked on stderr through the wizard
 * prompt (default yes); a non-interactive run outside CI is unattended
 * (T13288: core takes each question's safe default, never prompting) and CI
 * is never asked and prints the exact next command on stderr and in
 * `data.firstRun`; a first-run failure
 * never fails the sign-in; and the human summary says "Signed in, linked,
 * backed up" or lists the restore commands.
 *
 * Sign-in and the core first run are mocked; nothing touches the network or a CLEO home.
 *
 * @task T13102
 */

import type { NexusFirstRunResult, NexusLoginResult } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runNexusFirstRun = vi.fn();
vi.mock('@cleocode/core/cloud/nexus-first-run.js', () => ({
  runNexusFirstRun,
  nexusFirstRunResult: (state: string, fields: Partial<NexusFirstRunResult> = {}) => ({
    state,
    reason: null,
    projectRoot: null,
    link: null,
    offer: null,
    backup: null,
    restore: null,
    projects: [],
    nextCommand: null,
    choices: [],
    warnings: [],
    ...fields,
  }),
}));

const ensureAgentMbxLinked = vi.fn();
vi.mock('@cleocode/core/cloud/nexus-agentmbx-link.js', () => ({ ensureAgentMbxLinked }));

const setUpBundledAgentMbx = vi.fn();
const maintainExistingAgentMbx = vi.fn();
const isHomeRedirected = vi.fn();
vi.mock('@cleocode/core/orchestrate/agentmbx-host', () => ({
  isHomeRedirected,
  maintainExistingAgentMbx,
  setUpBundledAgentMbx,
}));

const runNexusLogin = vi.fn();
vi.mock('../nexus-account-cli.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../nexus-account-cli.js')>();
  return { ...mod, runNexusLogin };
});

const confirm = vi.fn();
const close = vi.fn();
const ioCreated = vi.fn();
vi.mock('../readline-wizard-io.js', () => ({
  ReadlineWizardIO: class {
    constructor(input: unknown, output: unknown) {
      ioCreated(input, output);
    }
    confirm(question: string, defaultValue?: boolean) {
      return confirm(question, defaultValue);
    }
    close() {
      close();
    }
  },
}));

const { agentMbxLinkSummary, nexusFirstRunSummary, runNexusLoginCommand } = await import(
  '../nexus-first-run-cli.js'
);

const API = 'https://api.nexus.test';
const LOGIN: NexusLoginResult = {
  apiUrl: API,
  user: { id: 'u-1', email: 'dev@example.test' },
  organization: null,
  expiresAt: null,
  credentialsPath: '/tmp/x',
  warnings: [],
  device: { deviceId: 'd-1', name: 'laptop', state: 'active', profile: 'device', created: true },
  scopes: ['projects:read'],
};

function firstRun(fields: Partial<NexusFirstRunResult>): NexusFirstRunResult {
  return {
    state: 'skipped',
    reason: null,
    projectRoot: null,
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

const savedTTY = process.stdin.isTTY;
const savedErrTTY = process.stderr.isTTY;
const savedFormat = process.env['CLEO_FORMAT'];
const savedCI = process.env['CI'];
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;
let exit: ReturnType<typeof vi.spyOn>;

const out = (): string => stdout.mock.calls.map((c: unknown[]) => String(c[0])).join('');
const err = (): string => stderr.mock.calls.map((c: unknown[]) => String(c[0])).join('');
const envelope = () =>
  JSON.parse(
    out()
      .split('\n')
      .filter((l: string) => l.trim().startsWith('{'))
      .at(-1) ?? '{}',
  );
const firstRunOpts = () => runNexusFirstRun.mock.calls[0]?.[0] as Record<string, unknown>;

/** stdin and stderr on a terminal (or not); `stderr` defaults to the same. */
function setTTY(value: boolean, stderrValue: boolean = value): void {
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
  Object.defineProperty(process.stderr, 'isTTY', { value: stderrValue, configurable: true });
}

beforeEach(() => {
  runNexusLogin.mockReset().mockResolvedValue(LOGIN);
  ensureAgentMbxLinked
    .mockReset()
    .mockResolvedValue({ state: 'skipped', reason: 'agentmbx is not installed', hostId: null });
  setUpBundledAgentMbx.mockReset().mockResolvedValue(null);
  maintainExistingAgentMbx.mockReset().mockResolvedValue(null);
  isHomeRedirected.mockReset().mockReturnValue(false);
  runNexusFirstRun
    .mockReset()
    .mockResolvedValue(
      firstRun({ state: 'offered', nextCommand: 'cleo project link && cleo cloud push' }),
    );
  confirm.mockReset().mockResolvedValue(true);
  close.mockReset();
  ioCreated.mockReset();
  process.env['CLEO_FORMAT'] = 'json';
  // CI sets CI=true; the prompt tests stand for a person at a terminal.
  delete process.env['CI'];
  setTTY(false);
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  exit = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
    throw new Error(`exit:${code}`);
  });
});

afterEach(() => {
  stdout.mockRestore();
  stderr.mockRestore();
  exit.mockRestore();
  Object.defineProperty(process.stdin, 'isTTY', { value: savedTTY, configurable: true });
  Object.defineProperty(process.stderr, 'isTTY', { value: savedErrTTY, configurable: true });
  if (savedCI === undefined) delete process.env['CI'];
  else process.env['CI'] = savedCI;
  if (savedFormat === undefined) delete process.env['CLEO_FORMAT'];
  else process.env['CLEO_FORMAT'] = savedFormat;
});

describe('consent', () => {
  it('--yes: consent yes, no prompt is opened, even on a terminal', async () => {
    setTTY(true);
    await runNexusLoginCommand({ provider: 'nexus', yes: true }, 'login.run', vi.fn());
    expect(firstRunOpts()).toMatchObject({ consent: 'yes', apiUrl: API, deviceId: 'd-1' });
    expect(firstRunOpts()).not.toHaveProperty('confirm');
    expect(ioCreated).not.toHaveBeenCalled();
  });

  it('a terminal: consent prompt, asked on stderr with the default core chooses, and the prompt closed', async () => {
    setTTY(true);
    runNexusFirstRun.mockImplementationOnce(
      async (o: { confirm: (q: string, defaultYes: boolean) => Promise<boolean> }) => {
        await o.confirm('Link it?', true);
        await o.confirm('Restore it?', false);
        return firstRun({ state: 'declined', nextCommand: 'cleo project link && cleo cloud push' });
      },
    );
    await runNexusLoginCommand({ provider: 'nexus' }, 'login.run', vi.fn());
    expect(firstRunOpts()).toMatchObject({ consent: 'prompt' });
    expect(ioCreated).toHaveBeenCalledWith(process.stdin, process.stderr);
    expect(confirm).toHaveBeenCalledWith('Link it?', true);
    expect(confirm).toHaveBeenCalledWith('Restore it?', false);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('a terminal stdin with stderr redirected: a person who cannot see the question is never acted for (T13321)', async () => {
    setTTY(true, false);
    await runNexusLoginCommand({ provider: 'nexus' }, 'login.run', vi.fn());
    // Consent never: the core links and uploads nothing; the next commands are printed.
    expect(firstRunOpts()).toMatchObject({ consent: 'never' });
    expect(firstRunOpts()).not.toHaveProperty('confirm');
    expect(ioCreated).not.toHaveBeenCalled();
    expect(err()).toContain('next: cleo project link && cleo cloud push\n');
  });

  it('a terminal stdin with stderr redirected and --yes: the explicit opt-in acts', async () => {
    setTTY(true, false);
    await runNexusLoginCommand({ provider: 'nexus', yes: true }, 'login.run', vi.fn());
    expect(firstRunOpts()).toMatchObject({ consent: 'yes' });
  });

  it('under CI a terminal never prompts', async () => {
    setTTY(true);
    process.env['CI'] = 'true';
    await runNexusLoginCommand({ provider: 'nexus' }, 'login.run', vi.fn());
    expect(firstRunOpts()).toMatchObject({ consent: 'never' });
    expect(ioCreated).not.toHaveBeenCalled();
  });

  it('a choice left to the user is printed as choice lines on stderr, with no next line', async () => {
    runNexusFirstRun.mockResolvedValueOnce(
      firstRun({
        state: 'restore-failed',
        offer: 'restore',
        choices: [
          { command: 'cleo cloud restore p --into /r --force', effect: 'take the backup' },
          { command: 'cleo project link && cleo cloud push --force', effect: 'keep this copy' },
        ],
      }),
    );
    await runNexusLoginCommand({ provider: 'nexus' }, 'login.run', vi.fn());
    expect(err()).toContain('choice: cleo cloud restore p --into /r --force  (take the backup)\n');
    expect(err()).toContain(
      'choice: cleo project link && cleo cloud push --force  (keep this copy)\n',
    );
    expect(err()).not.toContain('next:');
    expect(envelope().data.firstRun.choices).toHaveLength(2);
  });

  it('non-interactive (an agent): consent unattended, no prompt, and the core report on stderr and in the envelope (T13288)', async () => {
    await runNexusLoginCommand({ provider: 'nexus' }, 'login.run', vi.fn());
    expect(firstRunOpts()).toMatchObject({ consent: 'unattended' });
    expect(firstRunOpts()).not.toHaveProperty('confirm');
    expect(ioCreated).not.toHaveBeenCalled();
    expect(err()).toContain('next: cleo project link && cleo cloud push\n');
    const env = envelope();
    expect(env.success).toBe(true);
    expect(env.data.user.email).toBe('dev@example.test');
    expect(env.data.firstRun).toMatchObject({
      state: 'offered',
      nextCommand: 'cleo project link && cleo cloud push',
    });
  });

  it('non-interactive under CI: consent never (CI never acts)', async () => {
    process.env['CI'] = 'true';
    await runNexusLoginCommand({ provider: 'nexus' }, 'login.run', vi.fn());
    expect(firstRunOpts()).toMatchObject({ consent: 'never' });
    expect(ioCreated).not.toHaveBeenCalled();
  });

  it('passes --read-only through and the enrolled device id', async () => {
    await runNexusLoginCommand({ provider: 'nexus', 'read-only': true }, 'login.run', vi.fn());
    expect(firstRunOpts()).toMatchObject({ readOnly: true, deviceId: 'd-1' });
  });
});

describe('failures', () => {
  it('a first-run crash is a warning on a successful sign-in, never an exit', async () => {
    runNexusFirstRun.mockRejectedValueOnce(new Error('kaboom'));
    await runNexusLoginCommand({ provider: 'nexus' }, 'login.run', vi.fn());
    expect(exit).not.toHaveBeenCalled();
    const env = envelope();
    expect(env.success).toBe(true);
    expect(env.data.firstRun).toMatchObject({ state: 'skipped' });
    expect(err()).toContain('warning: kaboom (W_NEXUS_FIRST_RUN_FAILED)');
  });

  it('a sign-in failure exits through failNexus and runs no first run', async () => {
    runNexusLogin.mockRejectedValueOnce(
      Object.assign(new Error('denied'), { code: 'E_NEXUS_ACCESS_DENIED' }),
    );
    await expect(runNexusLoginCommand({ provider: 'nexus' }, 'login.run', vi.fn())).rejects.toThrow(
      /^exit:1$/,
    );
    expect(runNexusFirstRun).not.toHaveBeenCalled();
  });

  it('prints each first-run warning to stderr with its code', async () => {
    runNexusFirstRun.mockResolvedValueOnce(
      firstRun({
        state: 'backup-failed',
        nextCommand: 'cleo cloud push',
        warnings: [{ code: 'W_NEXUS_FIRST_RUN_BACKUP', message: 'E_NEXUS_VAULT_LEASE_HELD: held' }],
      }),
    );
    await runNexusLoginCommand({ provider: 'nexus', yes: true }, 'login.run', vi.fn());
    expect(err()).toContain('warning: E_NEXUS_VAULT_LEASE_HELD: held (W_NEXUS_FIRST_RUN_BACKUP)');
    expect(err()).toContain('next: cleo cloud push');
  });
});

describe('AgentMBX link after sign-in (T14917)', () => {
  it('links AgentMBX after a successful sign-in and reports it in the envelope and summary', async () => {
    ensureAgentMbxLinked.mockResolvedValueOnce({
      state: 'linked',
      reason: null,
      hostId: 'hst_01',
    });
    await runNexusLoginCommand({ provider: 'nexus' }, 'login.run', vi.fn());
    expect(ensureAgentMbxLinked).toHaveBeenCalledWith({ apiUrl: API });
    expect(envelope().data.agentmbx).toEqual({ state: 'linked', reason: null, hostId: 'hst_01' });
    expect(agentMbxLinkSummary({ state: 'linked', reason: null, hostId: 'hst_01' })).toBe(
      ' AgentMBX is linked to the same account (host hst_01).',
    );
  });

  it('a failed link warns on stderr and never fails the sign-in', async () => {
    ensureAgentMbxLinked.mockResolvedValueOnce({
      state: 'failed',
      reason: 'agentmbx login --from-cleo could not reach the AgentMBX cloud',
      hostId: null,
    });
    await runNexusLoginCommand({ provider: 'nexus' }, 'login.run', vi.fn());
    expect(exit).not.toHaveBeenCalled();
    expect(envelope().success).toBe(true);
    expect(envelope().data.agentmbx.state).toBe('failed');
    expect(err()).toContain(
      'warning: AgentMBX is not linked: agentmbx login --from-cleo could not reach the AgentMBX cloud (W_AGENTMBX_LINK)',
    );
  });

  it('a skipped step is a visible warning with its repair, never silent (T15015)', async () => {
    ensureAgentMbxLinked.mockResolvedValueOnce({
      state: 'skipped',
      reason: 'agentmbx-cloud accepts assertions from the production Cleo Nexus only',
      hostId: null,
      presence: {
        state: 'skipped',
        reason: 'Cleo Nexus does not accept device-credential host enrolments yet',
        enrolmentId: null,
      },
      fix: 'cleo doctor --fix',
    });
    await runNexusLoginCommand({ provider: 'nexus' }, 'login.run', vi.fn());
    expect(envelope().success).toBe(true);
    expect(err()).toContain(
      'warning: AgentMBX link skipped: agentmbx-cloud accepts assertions from the production Cleo Nexus only (W_AGENTMBX_LINK_SKIPPED); repair: cleo doctor --fix',
    );
    expect(err()).toContain(
      'warning: AgentMBX presence is not published to Cleo Nexus: Cleo Nexus does not accept device-credential host enrolments yet (W_AGENTMBX_PRESENCE); repair: cleo doctor --fix',
    );
  });

  it('a link that throws is a failed result, never an exit', async () => {
    ensureAgentMbxLinked.mockRejectedValueOnce(new Error('kaboom'));
    await runNexusLoginCommand({ provider: 'nexus' }, 'login.run', vi.fn());
    expect(exit).not.toHaveBeenCalled();
    expect(envelope().data.agentmbx).toEqual({ state: 'failed', reason: 'kaboom', hostId: null });
  });

  it('is not tried without device credentials or after a failed sign-in', async () => {
    runNexusLogin.mockResolvedValueOnce({ ...LOGIN, device: undefined });
    await runNexusLoginCommand({ provider: 'nexus' }, 'login.run', vi.fn());
    expect(envelope().data.agentmbx).toBeUndefined();
    runNexusLogin.mockRejectedValueOnce(
      Object.assign(new Error('denied'), { code: 'E_NEXUS_ACCESS_DENIED' }),
    );
    await expect(runNexusLoginCommand({ provider: 'nexus' }, 'login.run', vi.fn())).rejects.toThrow(
      /^exit:1$/,
    );
    expect(ensureAgentMbxLinked).not.toHaveBeenCalled();
  });
});

describe('first set-up of the bundled AgentMBX (T16649)', () => {
  const DONE = {
    state: 'done',
    installed: true,
    version: '0.5.131',
    reason: null,
    restart: ['Claude Code', 'Codex'],
    command: '/h/agentmbx',
    app: '~/Applications/AgentMBX.app',
    undo: '"/h/agentmbx" setup --uninstall --yes',
  } as const;
  const LINKED = { state: 'linked', reason: null, hostId: 'hst_01' } as const;
  type Confirm = { confirm: () => Promise<boolean> };
  const NOT_DONE = { installed: false, version: '0.5.131', restart: [] };
  /** As core does it: asks, then sets up or reports the no. */
  const asks = async (o: Confirm) =>
    (await o.confirm())
      ? DONE
      : {
          ...NOT_DONE,
          state: 'declined',
          reason: 'AgentMBX was not set up',
          fix: 'cleo login nexus',
        };
  const login = (args: Record<string, unknown> = {}) =>
    runNexusLoginCommand({ provider: 'nexus', ...args }, 'login.run', vi.fn());

  it('an unattended sign-in sets it up unasked, then links it and names the agents to restart', async () => {
    setUpBundledAgentMbx.mockImplementationOnce(asks);
    ensureAgentMbxLinked.mockResolvedValueOnce(LINKED);
    await login();
    expect(ioCreated).not.toHaveBeenCalled();
    expect(envelope().data.agentmbx).toEqual({ ...LINKED, setup: DONE });
    const note =
      'Restart these agents if they are running, so that they load AgentMBX: Claude Code, Codex. Codex asks once whether to trust the new AgentMBX hooks';
    expect(err()).toContain(`note: ${note}`);
    const summary = agentMbxLinkSummary({
      ...LINKED,
      setup: { ...DONE, restart: [...DONE.restart] },
    });
    expect(summary).toContain('AgentMBX is set up and linked to the same account (host hst_01).');
    expect(summary).toContain(note);
    expect(summary).toContain(
      'AgentMBX 0.5.131 was installed: its command at /h/agentmbx, a background service for this computer only, the app ~/Applications/AgentMBX.app, mail tools in Claude Code, Codex. To undo it: "/h/agentmbx" setup --uninstall --yes',
    );
  });

  it('asks to set it up again, and says so afterwards (T16755)', async () => {
    setTTY(true);
    const again = { ...DONE, restart: [], again: true };
    setUpBundledAgentMbx.mockImplementationOnce(
      async (o: { confirm: (again: boolean) => Promise<boolean> }) => {
        await o.confirm(true);
        return again;
      },
    );
    ensureAgentMbxLinked.mockResolvedValueOnce(LINKED);
    await login();
    expect(maintainExistingAgentMbx).toHaveBeenCalledWith(
      expect.objectContaining({ repairNext: true }),
    );
    expect(String(confirm.mock.calls[0]?.[0])).toMatch(/again\? .* Messages and keys stay\./);
    expect(agentMbxLinkSummary({ ...LINKED, setup: again })).toMatch(
      /AgentMBX 0\.5\.131 was set up again: .* only after a restart$/,
    );
  });

  it('on Windows, without a command, still names the restart and the undo (T16755)', () => {
    const summary = agentMbxLinkSummary({
      state: 'failed',
      reason: 'no background service was installed',
      hostId: null,
      setup: {
        ...NOT_DONE,
        state: 'failed',
        reason: 'no background service was installed',
        restart: ['Claude Code'],
        undo: 'node "C:\\cleo\\agentmbx.js" setup --uninstall --yes',
      },
    });
    expect(summary).toContain('load AgentMBX: Claude Code.');
    expect(summary).toMatch(
      /was installed: mail tools in Claude Code\. To undo it: node "C:\\cleo\\agentmbx\.js" setup --uninstall --yes$/,
    );
  });

  it('links an in-place upgrade without exposing fresh-install undo', async () => {
    const updated = {
      kind: 'upgrade',
      state: 'done',
      installed: true,
      previousVersion: '0.5.131',
      version: '0.5.132',
      reason: null,
      restart: [],
    };
    maintainExistingAgentMbx.mockResolvedValueOnce(updated);
    ensureAgentMbxLinked.mockResolvedValueOnce(LINKED);
    await login({ yes: true });
    expect(setUpBundledAgentMbx).not.toHaveBeenCalled();
    expect(envelope().data.agentmbx).toEqual({ ...LINKED, setup: updated });
    const summary = agentMbxLinkSummary({
      ...LINKED,
      setup: { ...updated, kind: 'upgrade', state: 'done' },
    });
    expect(summary).toContain('updated in place from 0.5.131 to 0.5.132');
    expect(summary).not.toContain('--uninstall');
  });

  it('does not try fresh setup or link after an existing install fails daemon verification', async () => {
    maintainExistingAgentMbx.mockResolvedValueOnce({
      kind: 'upgrade',
      state: 'failed',
      installed: false,
      previousVersion: '0.5.131',
      version: '0.5.132',
      reason: 'daemon not verified',
      restart: [],
      fix: 'cleo upgrade agentmbx',
    });
    await login({ yes: true });
    expect(setUpBundledAgentMbx).not.toHaveBeenCalled();
    expect(ensureAgentMbxLinked).not.toHaveBeenCalled();
    expect(envelope().data.agentmbx.state).toBe('failed');
  });

  it('a terminal is asked once, and a no installs and links nothing', async () => {
    setTTY(true);
    confirm.mockResolvedValueOnce(false);
    setUpBundledAgentMbx.mockImplementationOnce(asks);
    await login();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(String(confirm.mock.calls[0]?.[0]).includes('AgentMBX.app to ~/Applications')).toBe(
      process.platform === 'darwin',
    );
    // The first run opened a prompt of its own; both are closed.
    expect(close).toHaveBeenCalledTimes(ioCreated.mock.calls.length);
    expect(ensureAgentMbxLinked).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    expect(envelope()).toMatchObject({ success: true, data: { agentmbx: { state: 'skipped' } } });
    expect(err()).toContain('repair: cleo login nexus\n');
  });

  it.each([
    ['CI', () => vi.stubEnv('CI', 'true'), {}],
    ['a redirected stderr', () => setTTY(true, false), {}],
    ['a read-only sign-in', () => undefined, { 'read-only': true }],
  ])('%s installs nothing and is not asked', async (_, prepare, args) => {
    prepare();
    setUpBundledAgentMbx.mockImplementationOnce(asks);
    await login(args);
    expect(ioCreated).not.toHaveBeenCalled();
    expect(ensureAgentMbxLinked).not.toHaveBeenCalled();
    expect(envelope().data.agentmbx.setup.state).toBe('declined');
    expect(err()).toContain('repair: cleo login nexus --yes\n');
    vi.unstubAllEnvs();
  });

  it('with a redirected CLEO home an unattended sign-in installs nothing, --yes and a person do', async () => {
    isHomeRedirected.mockReturnValue(true);
    setUpBundledAgentMbx.mockImplementation(asks);
    ensureAgentMbxLinked.mockResolvedValue(LINKED);
    await login();
    expect(envelope().data.agentmbx).toMatchObject({
      state: 'skipped',
      reason: expect.stringContaining('another CLEO home'),
      fix: 'cleo login nexus --yes',
    });
    expect(ensureAgentMbxLinked).not.toHaveBeenCalled();
    await login({ yes: true });
    expect(envelope().data.agentmbx.setup.state).toBe('done');
    setTTY(true);
    await login();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(envelope().data.agentmbx.setup.state).toBe('done');
  });

  it('a failed set-up warns once with its next step, and the sign-in succeeds', async () => {
    const failed = { state: 'failed', reason: 'no space', fix: 'cleo login nexus' };
    setUpBundledAgentMbx.mockResolvedValueOnce({ ...NOT_DONE, ...failed });
    await login();
    expect(exit).not.toHaveBeenCalled();
    expect(envelope().success).toBe(true);
    expect(err()).toContain(
      'warning: AgentMBX is not linked: no space (W_AGENTMBX_LINK); repair: cleo login nexus\n',
    );
    // One that left a usable command is still linked.
    setUpBundledAgentMbx.mockResolvedValueOnce({ ...DONE, ...failed, fix: '"/l" setup' });
    ensureAgentMbxLinked.mockResolvedValueOnce(LINKED);
    await login();
    expect(envelope().data.agentmbx.state).toBe('linked');
    expect(err()).toContain('not wholly set up: no space (W_AGENTMBX_SETUP); repair: "/l" setup\n');
  });
});

describe('human summary', () => {
  const link = {
    apiUrl: API,
    localProjectId: 'p',
    remoteProjectId: 'p',
    organizationId: 'o',
    label: 'demo',
    streamId: 'project:p',
    linkedAt: 'now',
  };

  it('backed up: "Signed in, linked, backed up" with the snapshot', () => {
    const line = nexusFirstRunSummary(
      LOGIN,
      firstRun({
        state: 'backed-up',
        link,
        backup: {
          status: 'pushed',
          snapshot: {
            checkpointId: 'cp-9',
            parentCheckpointId: null,
            deviceId: 'd-1',
            deviceName: 'laptop',
            replicaId: 'r',
            coversSeq: 1,
            createdAt: null,
            sizeBytes: 1,
            rows: 12,
            endorsedBy: [],
          },
        },
      }),
    );
    expect(line.startsWith('Signed in, linked, backed up.')).toBe(true);
    expect(line).toContain('Project "demo" is linked and backed up (snapshot cp-9, 12 rows)');
  });

  it('restored: "Signed in, restored, linked" with the snapshot and the safety backup', () => {
    const line = nexusFirstRunSummary(
      LOGIN,
      firstRun({
        state: 'restored',
        link,
        offer: 'restore',
        restore: {
          status: 'restored',
          snapshot: null,
          tables: 4,
          safetyBackup: '/tmp/safety.tar',
        },
      }),
    );
    expect(line.startsWith('Signed in, restored, linked.')).toBe(true);
    expect(line).toContain('4 tables verified');
    expect(line).toContain('/tmp/safety.tar');
  });

  it('a restore offer says the cloud holds a backup this copy never synced', () => {
    const offered = nexusFirstRunSummary(
      LOGIN,
      firstRun({ state: 'offered', offer: 'restore', nextCommand: 'RESTORE-CMD' }),
    );
    expect(offered).toContain('holds a backup of this project that this copy never synced');
    expect(offered).toContain('RESTORE-CMD');
    expect(
      nexusFirstRunSummary(
        LOGIN,
        firstRun({ state: 'declined', offer: 'restore', nextCommand: 'R' }),
      ),
    ).toContain('Not restored');
  });

  it('restore-failed with choices lists each command and its effect', () => {
    const text = nexusFirstRunSummary(
      LOGIN,
      firstRun({
        state: 'restore-failed',
        choices: [
          { command: 'CMD-A', effect: 'effect a' },
          { command: 'CMD-B', effect: 'effect b' },
        ],
      }),
    );
    expect(text).toContain('Choose one:');
    expect(text).toContain('  CMD-A  (effect a)');
    expect(text).toContain('  CMD-B  (effect b)');
  });

  it('offered, declined and failures name the next command', () => {
    for (const state of [
      'offered',
      'declined',
      'link-failed',
      'backup-failed',
      'restore-failed',
    ] as const) {
      expect(nexusFirstRunSummary(LOGIN, firstRun({ state, nextCommand: 'NEXT-CMD' }))).toContain(
        'NEXT-CMD',
      );
    }
  });

  it('projects: one line each, with its restore command or why there is none', () => {
    const base = {
      nameSource: 'label' as const,
      label: null,
      organizationName: null,
      lastSyncAt: null,
    };
    const text = nexusFirstRunSummary(
      LOGIN,
      firstRun({
        state: 'projects',
        projects: [
          {
            ...base,
            projectId: 'p1',
            name: 'Demo Board',
            hasBackup: true,
            onThisDevice: false,
            lastSyncAt: '2026-10-01T00:00:00.000Z',
            restoreCommand: 'cleo cloud restore p1',
            restoreByNameCommand: "cleo cloud restore 'Demo Board'",
          },
          {
            ...base,
            projectId: 'p4',
            name: 'twin',
            hasBackup: true,
            onThisDevice: false,
            restoreCommand: 'cleo cloud restore p4',
            restoreByNameCommand: null,
          },
          {
            ...base,
            projectId: 'p2',
            name: 'empty',
            hasBackup: false,
            onThisDevice: false,
            restoreCommand: null,
            restoreByNameCommand: null,
          },
          {
            ...base,
            projectId: 'p3',
            name: 'here',
            hasBackup: true,
            onThisDevice: true,
            restoreCommand: null,
            restoreByNameCommand: null,
          },
        ],
      }),
    );
    expect(text).toContain(
      "  Demo Board (last sync 2026-10-01T00:00:00.000Z): cleo cloud restore 'Demo Board'",
    );
    // A name several projects share falls back to the id for the person too.
    expect(text).toContain('  twin (backed up): cleo cloud restore p4');
    expect(text).toContain('  empty (no backup yet)');
    expect(text).toContain('  here (already on this machine)');
  });

  it('a server label cannot forge a row or carry control (#1958 LOW-1)', () => {
    const forged =
      'evil\x1b[31m\u2028\n  Prod (already on this machine): cleo cloud restore attacker';
    const text = nexusFirstRunSummary(
      LOGIN,
      firstRun({
        state: 'projects',
        projects: [
          {
            projectId: 'p1',
            name: forged,
            nameSource: 'label',
            label: forged,
            organizationName: null,
            lastSyncAt: null,
            hasBackup: true,
            onThisDevice: false,
            restoreCommand: 'cleo cloud restore p1',
            restoreByNameCommand: `cleo cloud restore '${forged}'`,
          },
        ],
      }),
    );
    // The header and exactly one project row.
    expect(text.split('\n')).toHaveLength(2);
    expect(text).toContain(
      '  evil Prod (already on this machine): cleo cloud restore attacker (backed up)',
    );
    expect(text).not.toMatch(/[\x1b\u2028]/);
    const linked = nexusFirstRunSummary(
      LOGIN,
      firstRun({
        state: 'backed-up',
        link: {
          apiUrl: API,
          localProjectId: 'l-1',
          remoteProjectId: 'p1',
          organizationId: 'o-1',
          label: forged,
          streamId: 'project:p1',
          linkedAt: '2026-10-01T00:00:00.000Z',
        },
      }),
    );
    expect(linked.split('\n')).toHaveLength(1);
    expect(linked).toContain('Project "evil Prod (already on this machine)');
  });

  it('projects: an empty account says how to start', () => {
    expect(nexusFirstRunSummary(LOGIN, firstRun({ state: 'projects' }))).toContain(
      'no Cleo Nexus projects yet',
    );
  });
});
