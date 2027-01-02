/**
 * AgentMBX adapter against a fake `agentmbx` CLI (T14379).
 *
 * @task T14379
 */

import * as childProcess from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../config.js';
import { CleoError } from '../../errors.js';
import { buildSpawnPrompt } from '../../orchestration/spawn-prompt.js';
import { getProjectRoot } from '../../paths.js';
import { validateSchema } from '../../validation/schema-validator.js';
import {
  createAgentMbxClient,
  ensureLeadMailbox,
  isMbxReleaseProof,
  leadMailboxName,
  MBX_NAME,
  type MbxRunner,
  planWorkerMailbox,
  resolveAgentMbxBin,
  resolveLeadMailbox,
  runAgentMbx,
  workerMailReport,
} from '../agentmbx.js';

const { mailboxWarning } = vi.hoisted(() => ({ mailboxWarning: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});
vi.mock('../../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger.js')>();
  return {
    ...actual,
    getLogger: (subsystem: string) => {
      const logger = actual.getLogger(subsystem);
      logger.warn = mailboxWarning;
      return logger;
    },
  };
});

/** A fake CLI that delivers each idempotency key once, like agentmbx does. */
function fakeCli(): { runner: MbxRunner; calls: string[][]; delivered: string[] } {
  const calls: string[][] = [];
  const delivered: string[] = [];
  const byKey = new Map<string, string>();
  const runner: MbxRunner = async (args) => {
    calls.push([...args]);
    if (args[0] === '--version')
      return { missing: false, exitCode: 0, stdout: '0.5.58', stderr: '' };
    if (args[0] === 'send') {
      const key = args[args.indexOf('--idempotency-key') + 1] ?? '';
      let id = byKey.get(key);
      if (!id) {
        id = `msg-${byKey.size + 1}`;
        byKey.set(key, id);
        delivered.push(args[args.indexOf('-m') + 1] ?? '');
      }
      return { missing: false, exitCode: 0, stdout: JSON.stringify({ id }), stderr: '' };
    }
    return { missing: false, exitCode: 2, stdout: '', stderr: 'unknown command\n' };
  };
  return { runner, calls, delivered };
}

const absent: MbxRunner = async () => ({ missing: true, exitCode: null, stdout: '', stderr: '' });

/** The actual configured project's mailbox for the real parent epic. */
async function liveEpicMailbox(): Promise<string> {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  const base = (await loadConfig(getProjectRoot())).orchestrate?.leadMailbox;
  if (!base) throw new Error('The live project needs a recorded lead mailbox');
  return leadMailboxName(base.name, base.projectId, 'T14351');
}

describe('createAgentMbxClient.send', () => {
  it('passes argv and the caller key; a retried send is delivered once', async () => {
    const cli = fakeCli();
    const mbx = createAgentMbxClient(cli.runner);
    const msg = {
      as: 'w1',
      to: 'proj-lead',
      subject: 'done',
      body: 'T1 done',
      idempotencyKey: 'k1',
    };
    const first = await mbx.send(msg);
    const retry = await mbx.send(msg);
    expect(first).toEqual({ ok: true, value: { id: 'msg-1' } });
    expect(retry).toEqual(first);
    expect(cli.delivered).toEqual(['T1 done']);
    expect(cli.calls[0]?.slice(0, 5)).toEqual(['send', '--as', 'w1', '--to', 'proj-lead']);
    expect(cli.calls[0]).toContain('k1');
  });

  it('sends no key unless given, so legitimate repeats are delivered', async () => {
    const cli = fakeCli();
    const mbx = createAgentMbxClient(cli.runner);
    const msg = { as: 'a', to: 'b', subject: 'stuck', body: 'again' };
    await mbx.send(msg);
    await mbx.send(msg);
    expect(cli.calls[0]).not.toContain('--idempotency-key');
  });

  it('shares an unavailable role check in flight, warns once, and still sends', async () => {
    const cli = fakeCli();
    const guard = vi
      .spyOn(await import('../../sessions/role-guard.js'), 'assertSessionHolder')
      .mockRejectedValue(new Error('store unavailable'));
    mailboxWarning.mockClear();
    try {
      const mbx = createAgentMbxClient(cli.runner);
      const msg = { as: 'a', to: 'b', subject: 's', body: 'm' };
      const results = await Promise.all([mbx.send(msg), mbx.send(msg)]);
      expect(results.map((result) => result.ok)).toEqual([true, true]);
      expect(guard).toHaveBeenCalledTimes(1);
      expect(mailboxWarning).toHaveBeenCalledTimes(1);
      expect(cli.calls).toHaveLength(2);
    } finally {
      guard.mockRestore();
      mailboxWarning.mockClear();
    }
  });

  it('shares a typed duplicate-holder refusal in flight', async () => {
    const cli = fakeCli();
    const guard = vi
      .spyOn(await import('../../sessions/role-guard.js'), 'assertSessionHolder')
      .mockRejectedValue(
        new CleoError(ExitCode.SESSION_AMBIGUOUS, 'ses_holder holds agent:worker', {
          codeName: 'E_SESSION_DUPLICATE_HOLDER',
        }),
      );
    try {
      const mbx = createAgentMbxClient(cli.runner);
      const msg = { as: 'worker', to: 'lead', subject: 's', body: 'm' };
      const results = await Promise.all([mbx.send(msg), mbx.send(msg)]);
      expect(results.map((result) => result.ok)).toEqual([false, false]);
      expect(guard).toHaveBeenCalledTimes(1);
      expect(cli.calls).toHaveLength(0);
    } finally {
      guard.mockRestore();
    }
  });

  it.each([
    { name: 'allow then duplicate', sequence: ['allow', 'duplicate'], expected: [true, false] },
    {
      name: 'transient failure then duplicate',
      sequence: ['unavailable', 'duplicate'],
      expected: [true, false],
    },
    { name: 'duplicate then valid', sequence: ['duplicate', 'allow'], expected: [false, true] },
  ])('rechecks the settled guard: $name', async ({ sequence, expected }) => {
    const cli = fakeCli();
    const outcomes = [...sequence];
    const guard = vi
      .spyOn(await import('../../sessions/role-guard.js'), 'assertSessionHolder')
      .mockImplementation(async () => {
        const next = outcomes.shift() ?? 'allow';
        if (next === 'duplicate') {
          throw new CleoError(ExitCode.SESSION_AMBIGUOUS, 'ses_holder holds agent:worker', {
            codeName: 'E_SESSION_DUPLICATE_HOLDER',
          });
        }
        if (next === 'unavailable') throw new Error('store unavailable');
      });
    try {
      const mbx = createAgentMbxClient(cli.runner);
      const msg = { as: 'worker', to: 'lead', subject: 's', body: 'm' };
      const first = await mbx.send(msg);
      const second = await mbx.send(msg);
      expect([first.ok, second.ok]).toEqual(expected);
      expect(guard).toHaveBeenCalledTimes(2);
      expect(cli.calls).toHaveLength(expected.filter(Boolean).length);
    } finally {
      guard.mockRestore();
      mailboxWarning.mockClear();
    }
  });

  it('fails closed with a warning', async () => {
    const missing = await createAgentMbxClient(absent).send({
      as: 'a',
      to: 'b',
      subject: 's',
      body: 'm',
    });
    expect(missing).toEqual({ ok: false, warning: 'agentmbx is not installed (not on PATH)' });
    const failed = await createAgentMbxClient(fakeCli().runner).status({ cli: 'claude' });
    expect(failed.ok ? '' : failed.warning).toBe(
      'agentmbx status failed (exit 2): unknown command',
    );
  });

  it('refuses a claim name that would parse as a flag', async () => {
    const cli = fakeCli();
    const r = await createAgentMbxClient(cli.runner).claim('--all', {
      cli: 'claude',
      session: 's',
    });
    expect(r.ok).toBe(false);
    expect(cli.calls).toHaveLength(0);
  });

  it('the default client never reaches a real install under vitest', async () => {
    expect(process.env['CLEO_AGENTMBX_DISABLE']).toBe('1');
    expect(await createAgentMbxClient().available()).toBe(false);
  });
});

describe('AgentMBX lead epochs (T15774)', () => {
  const session = { cli: 'claude', session: 's1' };
  const name = 'fixture-lead';
  const identity = { name, state: 'bound' };
  const claimed = (seat_epoch: number, cli = session.cli) => ({
    identity,
    seat_epoch,
    name,
    action: 'claim',
    status: 'completed',
    target: { cli, session_id: session.session },
    result: { agent: name, seat_epoch },
  });
  const receipt = (seat_epoch: number) => ({
    action: 'release',
    status: 'completed',
    target: { cli: session.cli, session_id: session.session, agent: name },
    expected_epoch: seat_epoch,
    seat_epoch,
    result: { agent: name, released: true, seat_epoch },
  });
  const output = (data: unknown) => ({
    missing: false,
    exitCode: 0,
    stderr: '',
    stdout: JSON.stringify(data),
  });
  const version = output('0.5.110');

  it('keeps zero from a plain CLI claim even after a fresh status and a refused release', async () => {
    const calls: string[][] = [];
    const client = createAgentMbxClient(async (args) => {
      calls.push(args);
      if (args[0] === '--version') return version;
      if (args[0] === 'status') return output({ identity, seat_epoch: 1 });
      if (args[1] === 'claim') return output(claimed(0));
      return { ...output({}), exitCode: 1, stderr: 'LEAD_EPOCH_STALE' };
    });
    expect(await client.claim(name, session)).toMatchObject({ ok: true, value: { seatEpoch: 0 } });
    expect(calls[0]).not.toContain('--expected-epoch');
    expect(await client.status(session)).toMatchObject({ ok: true, value: { seatEpoch: 1 } });
    expect((await client.release(session, 'different')).ok).toBe(false);
    expect((await client.release(session, name, 1)).ok).toBe(false);
    expect((await client.claim(name, session, 1)).ok).toBe(false);
    expect(await client.release(session, name)).toMatchObject({
      ok: false,
      warning: expect.stringContaining('STALE'),
    });
    expect((await client.release(session)).ok).toBe(false);
    const writes = calls.filter((args) => args[0] === 'identity');
    expect(writes).toHaveLength(3);
    for (const args of writes.slice(1))
      expect(
        args.slice(args.indexOf('--expected-epoch'), args.indexOf('--expected-epoch') + 2),
      ).toEqual(['--expected-epoch', '0']);
  });

  it('pins a confirmed RPC succession to the issued next epoch and requires proof for that epoch', async () => {
    const run = vi.fn(absent);
    const call = vi
      .fn<import('../agentmbx-rpc.js').MbxRpcClient['call']>()
      .mockResolvedValueOnce({
        ok: true,
        data: { ...claimed(1), expected_epoch: 0, succeeded_to: true },
      })
      .mockResolvedValueOnce({ ok: true, data: receipt(0) })
      .mockResolvedValueOnce({ ok: true, data: receipt(1) });
    const client = createAgentMbxClient(run, {
      capabilities: async () => ({
        agentmbx: '0.5.110',
        verbs: ['identity.claim', 'identity.release'],
        rpc: [1],
        rpcRevision: 1,
      }),
      call,
    });
    expect(await client.claim(name, session, 0)).toMatchObject({
      ok: true,
      value: { seatEpoch: 1 },
    });
    expect((await client.release(session, name)).ok).toBe(false);
    expect((await client.release(session, name)).ok).toBe(true);
    expect(call.mock.calls.map(([r]) => [r.verb, r.args['expected_epoch']])).toEqual([
      ['identity.claim', 0],
      ['identity.release', 1],
      ['identity.release', 1],
    ]);
    expect(run).not.toHaveBeenCalled();
  });

  it('never promotes malformed persisted request-id support', () => {
    const proof = { generation: 'a'.repeat(64), seatEpoch: 0 };
    expect(isMbxReleaseProof(proof)).toBe(true);
    expect(isMbxReleaseProof({ ...proof, callerRequestId: true })).toBe(true);
    for (const value of [false, 'true', 'false', 1, null])
      expect(isMbxReleaseProof({ ...proof, callerRequestId: value })).toBe(false);
  });

  it('blocks a fresh unfenced release and never treats an unrelated epoch as proof', async () => {
    const id = '3bd70bed-407f-4f31-a039-d8bb6323f0fe';
    const run = vi.fn(async () => output({ ...receipt(7), id }));
    const client = createAgentMbxClient(run);
    expect((await client.release(session, name)).ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect((await client.releaseReceipt(id, session, name)).ok).toBe(false);
  });

  it('accepts an explicit epoch in a fresh client and isolates provider sessions', async () => {
    const calls: string[][] = [];
    const client = createAgentMbxClient(async (args) => {
      calls.push(args);
      if (args[0] === '--version') return version;
      if (args[1] === 'claim') return output(claimed(2, 'kimi'));
      return output(receipt(0));
    });
    await client.claim(name, { ...session, cli: 'kimi' });
    expect((await client.release(session, name, 0)).ok).toBe(true);
    expect(calls.at(-1)).toEqual(expect.arrayContaining(['--expected-epoch', '0']));
  });

  it('refuses a legacy transport and invalid generations before writing', async () => {
    const cli = fakeCli();
    const call = vi.fn();
    const client = createAgentMbxClient(cli.runner, {
      capabilities: async () => ({
        agentmbx: '0.5.109',
        verbs: ['identity.release'],
        rpc: [1],
        rpcRevision: 1,
      }),
      call,
    });
    for (const epoch of [0, -1, 1.5, NaN, 2 ** 31 + 1])
      expect((await client.release(session, name, epoch)).ok).toBe(false);
    expect(call).not.toHaveBeenCalled();
    expect(cli.calls.every((args) => args[0] === '--version')).toBe(true);
  });

  it('does not release after a refused claim or a receipt from another session', async () => {
    for (const answer of [
      { ...output({ error_code: 'LEAD_EPOCH_STALE' }), exitCode: 1 },
      output({ ...claimed(0), expected_epoch: 0, target: { cli: session.cli, session_id: 's2' } }),
      output({ ...claimed(0), expected_epoch: 0, seat_epoch: 0.5 }),
      output({ ...claimed(1), expected_epoch: 0, succeeded_to: false }),
    ]) {
      const calls: string[][] = [];
      const client = createAgentMbxClient(async (args) => {
        calls.push(args);
        if (args[0] === '--version') return version;
        if (args[1] === 'claim') return answer;
        return output(receipt(0));
      });
      expect((await client.claim(name, session, 0)).ok).toBe(false);
      expect((await client.release(session, name)).ok).toBe(false);
      expect(calls.some((args) => args[1] === 'release')).toBe(false);
    }
  });

  it('leaves a legacy claim and release unchanged when no generation was issued', async () => {
    const calls: string[][] = [];
    const client = createAgentMbxClient(async (args) => {
      calls.push(args);
      return output(
        args[1] === 'claim'
          ? { identity }
          : {
              ...receipt(0),
              expected_epoch: undefined,
              seat_epoch: undefined,
              result: { agent: name, released: true },
            },
      );
    });
    expect((await client.claim(name, session)).ok).toBe(true);
    expect((await client.release(session, name)).ok).toBe(true);
    expect((await client.release(session, name)).ok).toBe(false);
    expect(calls.map((args) => args[1])).toEqual(['claim', 'release']);
    expect(calls.flat()).not.toContain('--expected-epoch');
  });

  it('requires broker generation support before either transport can release or look up a claim', async () => {
    const run = vi.fn(async () => version);
    const call = vi.fn();
    const client = createAgentMbxClient(run, {
      capabilities: async () => ({
        agentmbx: '0.5.110',
        verbs: ['identity.release', 'identity.list'],
        rpc: [1],
        rpcRevision: 1,
      }),
      call,
    });
    expect((await client.release(session, name, 0, 'a'.repeat(64))).ok).toBe(false);
    expect((await client.holder(name, '.', 'release')).ok).toBe(false);
    expect(call).not.toHaveBeenCalled();
    expect(run.mock.calls).toEqual([[['--version']], [['--version']]]);
  });

  it('does not resend a fenced request after an uncertain RPC write', async () => {
    const run = vi.fn(absent);
    const client = createAgentMbxClient(run, {
      capabilities: async () => ({
        agentmbx: '0.5.110',
        verbs: ['identity.release'],
        rpc: [1],
        rpcRevision: 1,
      }),
      call: async () => {
        throw new Error('disconnected');
      },
    });
    expect((await client.release(session, name, 0)).ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('runAgentMbx', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('T16209 preserves the timeout when a killed seat read reports a clean exit', async () => {
    const exec = vi.mocked(childProcess.execFile).mockImplementation((...args: unknown[]) => {
      const done = args.at(-1) as (err: null, stdout: string, stderr: string) => void;
      queueMicrotask(() => done(null, '', ''));
      return { killed: true } as childProcess.ChildProcess;
    });
    try {
      expect((await runAgentMbx(['lead', 'state'])).exitCode).toBeNull();
      expect((await runAgentMbx(['send'])).exitCode).toBe(0);
    } finally {
      exec.mockRestore();
    }
  });
  it.skipIf(!process.env['CLEO_MBX_LIVE_NAME'])(
    'verifies an existing Claude MCP holder from a CLI and names it in the worker prompt (T14559)',
    async () => {
      vi.stubEnv('CLEO_ROOT', undefined);
      vi.stubEnv('CLEO_DIR', undefined);
      const name = process.env['CLEO_MBX_LIVE_NAME'];
      const session = process.env['CLEO_MBX_LIVE_SESSION'];
      if (!name || !session || !process.env['MBX_HOME'])
        throw new Error('Set CLEO_MBX_LIVE_NAME, CLEO_MBX_LIVE_SESSION and the real MBX_HOME');
      const client = createAgentMbxClient(runAgentMbx);
      const projectRoot = process.cwd();
      const selector = { cli: 'claude', session };
      expect(await client.holder(name, projectRoot)).toEqual({ ok: true, value: selector });
      expect(await client.status(selector)).toMatchObject({
        ok: true,
        value: { name, state: 'bound', role: 'lead' },
      });
      const mailbox = await resolveLeadMailbox(projectRoot, name, client);
      expect(mailbox).toBe(name);
      const { prompt } = buildSpawnPrompt({
        task: {
          id: 'T14559',
          title: 'Mailbox verification',
          status: 'pending',
          priority: 'high',
          createdAt: '2026-11-14T00:00:00Z',
        },
        protocol: 'implementation',
        tier: 0,
        projectRoot,
        leadWorkerV1: true,
        leadMailbox: mailbox,
      });
      expect(prompt).toContain(`**Report to your lead:** \`mbx_send\` to \`${name}\``);
      process.stderr.write(
        `Read-only AgentMBX verification: ${JSON.stringify({ selector, mailbox })}\n`,
      );
    },
  );
  it.skipIf(!process.env['CLEO_MBX_LIVE_PACKAGE'])(
    'pins the installed AgentMBX rule and generates the real epic mailbox (T14477)',
    async () => {
      const packageRoot = process.env['CLEO_MBX_LIVE_PACKAGE'];
      if (!packageRoot)
        throw new Error('Set CLEO_MBX_LIVE_PACKAGE to the installed AgentMBX package');
      expect(await readFile(join(packageRoot, 'dist', 'envelope.js'), 'utf-8')).toContain(
        `export const NAME_RE = ${MBX_NAME.toString()};`,
      );
      const name = await liveEpicMailbox();
      expect(name).toMatch(MBX_NAME);
      process.stderr.write(`Generated T14351 mailbox: ${name}\n`);
    },
  );
  it.skipIf(!process.env['CLEO_MBX_LIVE_PACKAGE'] || !process.env['CLEO_MBX_LIVE_SESSION'])(
    'verifies a real MCP-registered lead and its exact provider holder (T14477)',
    async () => {
      const session = process.env['CLEO_MBX_LIVE_SESSION'];
      const packageRoot = process.env['CLEO_MBX_LIVE_PACKAGE'];
      if (!session || !packageRoot)
        throw new Error(
          'Set CLEO_MBX_LIVE_SESSION and CLEO_MBX_LIVE_PACKAGE after registering the generated T14351 mailbox through mbx_identity with role lead',
        );
      const name = await liveEpicMailbox();
      const projectRoot = getProjectRoot();
      expect(await readFile(join(packageRoot, 'dist', 'envelope.js'), 'utf-8')).toContain(
        `export const NAME_RE = ${MBX_NAME.toString()};`,
      );
      const client = createAgentMbxClient(runAgentMbx);
      const selector = { cli: 'codex', session };
      expect(await client.status(selector)).toMatchObject({
        ok: true,
        value: { name, state: 'bound', role: 'lead' },
      });
      expect(await client.status({ ...selector, session: `${session}-missing` })).toMatchObject({
        ok: true,
        value: { name: null, state: 'unbound' },
      });
      expect(await client.holder(name, projectRoot)).toEqual({ ok: true, value: selector });
      expect(await resolveLeadMailbox(projectRoot, name, client)).toBe(name);
    },
  );

  it('reports a missing binary instead of throwing', async () => {
    vi.stubEnv('PATH', '');
    expect(await runAgentMbx(['--version'])).toMatchObject({ missing: true, exitCode: null });
  });
});

describe('lead mailbox config', () => {
  let root: string;
  const configPath = () => join(root, '.cleo', 'config.json');
  const writeConfig = (v1: boolean) =>
    writeFile(configPath(), JSON.stringify({ orchestrate: { leadWorker: { v1 } } }));
  beforeEach(async () => {
    // The config path must resolve to this temp project, not the fork's pin.
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    root = await mkdtemp(join(tmpdir(), 'cleo-t14379-'));
    await mkdir(join(root, '.cleo'), { recursive: true });
    await mkdir(join(root, '.git'), { recursive: true });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  const project = { projectName: 'My Project', projectId: 'pid-1' };

  it('with leadWorker.v1 on, records a schema-valid <project>-<hash>-lead, then keeps it', async () => {
    await writeConfig(true);
    const result = await ensureLeadMailbox(root, project, createAgentMbxClient(fakeCli().runner), {
      CLEO_HOOK_PROVIDER: 'codex',
    });
    const expected = {
      name: leadMailboxName(project.projectName, project.projectId),
      projectId: 'pid-1',
      cli: 'codex',
    };
    expect(result).toEqual({ action: 'recorded', leadMailbox: expected });
    const config = JSON.parse(await readFile(configPath(), 'utf-8'));
    expect(config.orchestrate.leadMailbox).toEqual(expected);
    expect(validateSchema('config', { version: '2.0.0', ...config }).errors).toEqual([]);
    // Recording is not registration or proof of a live holder.
    expect(await resolveLeadMailbox(root)).toBeUndefined();
    await expect(resolveLeadMailbox(root, 'explicit')).rejects.toThrow('live holder');

    const again = await ensureLeadMailbox(root, project, createAgentMbxClient(absent));
    expect(again.action).toBe('kept');
  });

  it('with leadWorker.v1 on and no agentmbx, warns and writes nothing', async () => {
    await writeConfig(true);
    const result = await ensureLeadMailbox(root, project, createAgentMbxClient(absent));
    expect(result).toMatchObject({
      action: 'skipped',
      warning: expect.stringContaining('`cleo upgrade`'),
    });
    expect(
      JSON.parse(await readFile(configPath(), 'utf-8')).orchestrate.leadMailbox,
    ).toBeUndefined();
    expect(await resolveLeadMailbox(root)).toBeUndefined();
  });

  it('with leadWorker.v1 off, never probes agentmbx and spawns name no mailbox', async () => {
    await writeFile(
      configPath(),
      JSON.stringify({
        orchestrate: { leadMailbox: { name: 'old-lead', projectId: 'pid-1', cli: 'claude' } },
      }),
    );
    const cli = fakeCli();
    const result = await ensureLeadMailbox(root, project, createAgentMbxClient(cli.runner));
    expect(result).toEqual({ action: 'disabled' });
    expect(cli.calls).toHaveLength(0);
    expect(await resolveLeadMailbox(root)).toBeUndefined();
    await expect(resolveLeadMailbox(root, 'explicit')).rejects.toThrow('live holder');
  });
});

describe('AgentMBX registration names (T14477)', () => {
  it('pins the adapter and config schema to AgentMBX 0.5.58 NAME_RE', async () => {
    const oracle = /^[a-z0-9][a-z0-9-]{1,39}$/;
    expect(MBX_NAME.toString()).toBe(oracle.toString());
    const schema = JSON.parse(
      await readFile(new URL('../../../schemas/config.schema.json', import.meta.url), 'utf-8'),
    );
    expect(schema.properties.orchestrate.properties.leadMailbox.properties.name.pattern).toBe(
      oracle.source,
    );
    for (const name of [
      'aa',
      'a-',
      'a'.repeat(40),
      'a',
      '-a',
      'Lead',
      'a_b',
      'a.b',
      'a@b',
      'a:b',
      'a'.repeat(41),
    ]) {
      expect(MBX_NAME.test(name)).toBe(oracle.test(name));
    }
  });

  it.each([
    'Uppercase',
    'a',
    'a_b',
    'a.b',
    'a@b',
    'epic-lead@',
    'a'.repeat(41),
  ])('refuses an unregistrable explicit destination: %s', async (name) => {
    const cli = fakeCli();
    await expect(
      resolveLeadMailbox(getProjectRoot(), name, createAgentMbxClient(cli.runner)),
    ).rejects.toMatchObject({
      codeName: 'E_LEAD_MAILBOX_INVALID',
      fix: expect.stringContaining('2–40'),
    });
    expect(cli.calls).toHaveLength(0);
  });

  it.each([
    'cleocode',
    '--',
    'CAPS.With_Underscores@host',
    'a'.repeat(200),
  ])('generates registerable project and real epic names from %s', (project) => {
    for (const epicId of [undefined, 'T14351', `T${'1'.repeat(63)}`]) {
      const name = leadMailboxName(project, 'project-id', epicId);
      expect(name).toMatch(/^[a-z0-9][a-z0-9-]{1,39}$/);
      expect(leadMailboxName(project, 'project-id', epicId)).toBe(name);
    }
  });

  it('retains full-input identity across normalization and truncation', () => {
    const prefix = 'project'.repeat(20);
    const names = [
      leadMailboxName(`${prefix}-one`, 'id', 'T14351'),
      leadMailboxName(`${prefix}-two`, 'id', 'T14351'),
      leadMailboxName(`${prefix}-one`, 'other-id', 'T14351'),
      leadMailboxName(`${prefix}-one`, 'id', 'T14352'),
      leadMailboxName('project.a', 'id', 'T14351'),
      leadMailboxName('project-a', 'id', 'T14351'),
      leadMailboxName(prefix, 'id', `${'T'.repeat(30)}1`),
      leadMailboxName(prefix, 'id', `${'T'.repeat(30)}2`),
    ];
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('worker start receipt and full lead address (T16360)', () => {
  /** A machine called `macbook` where a codex session holds `epic-lead`. */
  const machine: MbxRunner = async (args) => ({
    missing: false,
    exitCode: 0,
    stderr: '',
    stdout: JSON.stringify(
      args[0] === 'status'
        ? { identity: { name: 'epic-lead', role: 'lead', state: 'bound' }, unread: 0 }
        : {
            host: 'macbook',
            identities: [
              {
                name: 'epic-lead',
                registered: true,
                retired: false,
                state: 'held',
                holder: { cli: 'codex', session_id: 's1' },
              },
            ],
          },
    ),
  });

  it.each([
    'epic-lead',
    'epic-lead@macbook',
  ])('accepts %s and returns the bare name', async (to) => {
    const client = createAgentMbxClient(machine);
    expect(await resolveLeadMailbox(getProjectRoot(), to, client)).toBe('epic-lead');
  });

  it('refuses the same name on another machine, naming this one', async () => {
    await expect(
      resolveLeadMailbox(getProjectRoot(), 'epic-lead@other', createAgentMbxClient(machine)),
    ).rejects.toMatchObject({
      codeName: 'E_LEAD_MAILBOX_UNHELD',
      message: expect.stringContaining('epic-lead@other is not on this machine (macbook)'),
    });
  });

  const root = '/work/Fixture App';
  /** AgentMBX's list of every name on this machine. */
  const names =
    (...identities: object[]): MbxRunner =>
    async () => ({
      missing: false,
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify({ host: 'macbook', identities }),
    });
  const plan = (runner: MbxRunner) =>
    planWorkerMailbox('T454', { root, id: 'ab12cd34ef56' }, runner);

  it('gives a follow-up the name of the ended worker, and counts up past any other (T16374)', async () => {
    const follow = (row: object, ended: string[]) =>
      planWorkerMailbox(
        'T454',
        { root, id: 'ab12cd34ef56', ended: new Set(ended) },
        names({ name: 'fixture-app-t454', projects: [root], ...row }),
      );
    const again = { name: 'fixture-app-t454', host: 'macbook' };
    expect(await follow({ claimable: true }, ['fixture-app-t454'])).toEqual(again);
    const next = { name: 'fixture-app-t454-2', host: 'macbook' };
    expect(await follow({ claimable: false }, ['fixture-app-t454'])).toEqual(next);
    expect(await follow({ claimable: true, retired: true }, ['fixture-app-t454'])).toEqual(next);
    expect(await follow({ claimable: true }, [])).toEqual(next);
  });

  it('names a worker by project and task, and counts up while the name is in use', async () => {
    expect(await plan(names())).toEqual({ name: 'fixture-app-t454', host: 'macbook' });
    const started = { name: 'fixture-app-t454', projects: [], repo: null };
    expect((await plan(names(started)))?.name).toBe('fixture-app-t454-2');
    const finished = { name: 'fixture-app-t454-2', projects: [root], retired: true };
    expect((await plan(names(started, finished)))?.name).toBe('fixture-app-t454-3');
  });

  it('adds the project id only when another project owns the name', async () => {
    const other = { name: 'fixture-app-t454', projects: ['/elsewhere/fixture-app'] };
    expect((await plan(names(other)))?.name).toBe('fixture-app-ab12cd-t454');
    const own = { name: 'fixture-app-ab12cd-t454', projects: [] };
    expect((await plan(names(other, own)))?.name).toBe('fixture-app-ab12cd-t454-2');
  });

  it('keeps a long project name inside the mailbox limit and names nothing without a list', async () => {
    const long = await planWorkerMailbox('T454', { root: `/work/${'a'.repeat(60)}` }, names());
    expect(long?.name).toMatch(MBX_NAME);
    expect(long?.name).toMatch(/-t454$/);
    expect(await plan(absent)).toBeNull();
    expect(await plan(names({ state: 'held' }))).toBeNull();
  });

  it('keeps the mailbox of a persistent role, unless it is held or a lead has it (T16374)', async () => {
    const role = (...rows: object[]) =>
      planWorkerMailbox('T454', { root, id: 'ab12cd34ef56', role: 'docs' }, names(...rows));
    const name = 'fixture-app-docs';
    expect(await role()).toEqual({ name, host: 'macbook' });
    expect(await role({ name, projects: [root], claimable: true })).toEqual({
      name,
      host: 'macbook',
    });
    expect(await role({ name, projects: [root], claimable: false })).toMatchObject({
      name,
      taken: 'another session holds it',
    });
    expect(await role({ name, projects: [root], claimable: true, role: 'lead' })).toMatchObject({
      taken: 'it is a lead mailbox',
    });
    expect((await role({ name, projects: ['/elsewhere/fixture-app'] }))?.name).toBe(
      'fixture-app-ab12cd-docs',
    );
  });

  const start = {
    projectRoot: getProjectRoot(),
    mailbox: { name: 'fixture-app-t454', host: 'macbook' },
    leadMailbox: 'epic-lead',
    key: 'cleo-worker-start:ses_1',
  };

  it('names the address once AgentMBX took the start message, once per dispatch', async () => {
    const cli = fakeCli();
    const client = createAgentMbxClient(cli.runner);
    const report = await workerMailReport('T454', start, client);
    expect(report).toMatchObject({
      address: 'fixture-app-t454@macbook',
      state: 'registered_unclaimed',
      reason: expect.stringContaining('not claimed yet'),
    });
    expect(await workerMailReport('T454', start, client)).toEqual(report);
    expect(cli.delivered).toHaveLength(1);
    const sends = cli.calls.filter(([verb]) => verb === 'send');
    expect(sends[0]?.slice(0, 5)).toEqual([
      'send',
      '--as',
      'epic-lead',
      '--to',
      'fixture-app-t454',
    ]);
    expect(sends[0]).toContain('--new-mailbox');
    expect(cli.calls.some((args) => args.includes('claim'))).toBe(false);
  });

  it('passes lifetime, role and task to an AgentMBX that stores them, and names an older one (T16374)', async () => {
    const list: MbxRunner = async () => ({
      missing: false,
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify({
        host: 'macbook',
        identities: [],
        mailbox_lifetimes: ['persistent', 'ephemeral'],
      }),
    });
    const mailbox = await plan(list);
    expect(mailbox?.storesLifetime).toBe(true);
    const sent = async (over: object) => {
      const cli = fakeCli();
      const report = await workerMailReport(
        'T454',
        { ...start, ...over },
        createAgentMbxClient(cli.runner),
      );
      const args = cli.calls.find(([verb]) => verb === 'send') ?? [];
      const at = args.indexOf('--mailbox-lifetime');
      return { report, flags: at < 0 ? null : args.slice(at, at + 6) };
    };
    const current = await sent({ mailbox });
    expect(current.flags).toEqual([
      '--mailbox-lifetime',
      'ephemeral',
      '--mailbox-role',
      'worker',
      '--mailbox-task',
      'T454',
    ]);
    expect(current.report.lifetimeNote).toBeUndefined();
    expect((await sent({ mailbox, role: 'docs' })).flags).toEqual([
      '--mailbox-lifetime',
      'persistent',
      '--mailbox-role',
      'docs',
      '--mailbox-task',
      'T454',
    ]);
    const longId = createAgentMbxClient(fakeCli().runner);
    const other = vi.spyOn(longId, 'send');
    await workerMailReport('T12345678', { ...start, mailbox }, longId);
    expect(other.mock.calls[0]?.[0].mailbox).toEqual({ lifetime: 'ephemeral', role: 'worker' });
    const older = await sent({});
    expect(older.flags).toBeNull();
    expect(older.report).toMatchObject({
      state: 'registered_unclaimed',
      lifetimeNote: expect.stringContaining('does not store'),
    });
  });

  it('opens a new mailbox through the CLI, never through the daemon', async () => {
    const cli = fakeCli();
    const call = vi.fn();
    const client = createAgentMbxClient(cli.runner, {
      call,
      capabilities: async () => ({
        agentmbx: '0.5.126',
        rpc: [1],
        rpcRevision: 1,
        verbs: ['send'],
      }),
    });
    expect((await workerMailReport('T454', start, client)).state).toBe('registered_unclaimed');
    expect(call).not.toHaveBeenCalled();
  });

  it.each([
    ['no lead is known', undefined, fakeCli().runner, 'No live lead mailbox'],
    [
      'AgentMBX refuses the message',
      'epic-lead',
      (async () => ({
        missing: false,
        exitCode: 1,
        stdout: '',
        stderr: 'this sender name is leased',
      })) satisfies MbxRunner,
      'this sender name is leased',
    ],
  ])('names no address when %s', async (_case, leadMailbox, runner, why) => {
    const report = await workerMailReport(
      'T454',
      { ...start, leadMailbox },
      createAgentMbxClient(runner),
    );
    expect(report).toMatchObject({ address: null, state: 'not_registered' });
    expect(report.reason).toContain(why);
    expect(report.reach).toContain('claim fixture-app-t454');
    expect(report.reach).toContain('cleo update T454 --note');
  });

  it('says that mail is unavailable when AgentMBX does not answer', async () => {
    const report = await workerMailReport(
      'T454',
      { ...start, mailbox: null },
      createAgentMbxClient(absent),
    );
    expect(report).toMatchObject({ address: null, state: 'unavailable' });
    expect(report.reach).toContain('cleo update T454 --note');
  });
});

describe('live report destinations (T14477)', () => {
  beforeEach(() => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    mailboxWarning.mockClear();
  });
  afterEach(() => vi.unstubAllEnvs());
  it.each([
    { held: true, state: 'bound', actual: 'epic-lead', expected: 'epic-lead' },
    { held: false, state: 'bound', actual: 'epic-lead', expected: undefined },
    { held: true, state: 'unbound', actual: 'epic-lead', expected: undefined },
    { held: true, state: 'bound', actual: 'other-lead', expected: undefined },
  ])('requires a registered live holder and matching session status: %j', async ({
    held,
    state,
    actual,
    expected,
  }) => {
    const calls: string[][] = [];
    const runner: MbxRunner = async (args) => {
      calls.push([...args]);
      return {
        missing: false,
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify(
          args[0] === 'identity'
            ? {
                identities: [
                  {
                    name: 'epic-lead',
                    registered: true,
                    retired: false,
                    state: held ? 'held' : 'available',
                    holder: { cli: 'claude', session_id: 'mcp-session' },
                  },
                ],
              }
            : { identity: { name: actual, state, role: 'lead' }, unread: 0 },
        ),
      };
    };
    const client = createAgentMbxClient(runner);
    const root = await mkdtemp(join(tmpdir(), 'cleo-mbx-held-'));
    try {
      await mkdir(join(root, '.cleo'));
      await mkdir(join(root, '.git'));
      await writeFile(
        join(root, '.cleo', 'config.json'),
        JSON.stringify({
          orchestrate: {
            leadWorker: { v1: true },
            leadMailbox: { name: 'epic-lead', projectId: 'p1', cli: 'codex' },
          },
        }),
      );
      expect(await resolveLeadMailbox(root, undefined, client)).toBe(expected);
      if (held)
        expect(calls[1]).toEqual([
          'status',
          '--cli',
          'claude',
          '--session',
          'mcp-session',
          '--json',
          '--schema',
          'mbx.status/v1',
        ]);
      if (!expected)
        expect(mailboxWarning).toHaveBeenCalledWith(
          expect.objectContaining({ mailbox: 'epic-lead' }),
          expect.stringContaining('omitted from worker prompts'),
        );
      if (expected) expect(await resolveLeadMailbox(root, expected, client)).toBe(expected);
      else
        await expect(resolveLeadMailbox(root, 'epic-lead', client)).rejects.toThrow('live holder');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    'holder',
    'identity',
    'status',
    'mismatch',
  ])('reports the exact failed %s check and recovery command (T14559)', async (failure) => {
    const calls: string[][] = [];
    const runner: MbxRunner = async (args) => {
      calls.push([...args]);
      return {
        missing: false,
        exitCode: failure === args[0] ? 2 : 0,
        stderr: 'daemon unavailable',
        stdout: JSON.stringify(
          args[0] === 'identity'
            ? {
                identities:
                  failure === 'holder'
                    ? []
                    : [
                        {
                          name: 'project-lead',
                          registered: true,
                          retired: false,
                          state: 'held',
                          holder: { cli: 'claude', session_id: 'mcp-lead-session' },
                        },
                      ],
              }
            : { identity: { name: 'other-lead', state: 'bound' } },
        ),
      };
    };
    const root = await mkdtemp(join(tmpdir(), 'cleo-mbx-check-'));
    try {
      await mkdir(join(root, '.cleo'));
      await mkdir(join(root, '.git'));
      await writeFile(
        join(root, '.cleo', 'config.json'),
        JSON.stringify({
          orchestrate: {
            leadWorker: { v1: true },
            leadMailbox: {
              name: 'project-lead',
              projectId: 'p1',
              cli: 'claude',
            },
          },
        }),
      );
      const client = createAgentMbxClient(runner);
      expect(await resolveLeadMailbox(root, undefined, client)).toBeUndefined();
      const check =
        failure === 'holder' || failure === 'identity'
          ? `agentmbx identity list --project ${JSON.stringify(root)} --json`
          : 'agentmbx status --cli "claude" --session "mcp-lead-session" --json --schema mbx.status/v1';
      expect(mailboxWarning).toHaveBeenCalledWith(
        expect.objectContaining({
          mailbox: 'project-lead',
          check,
          fix: expect.stringContaining('agentmbx identity claim project-lead'),
        }),
        expect.stringContaining(check),
      );
      await expect(resolveLeadMailbox(root, 'project-lead', client)).rejects.toMatchObject({
        codeName: 'E_LEAD_MAILBOX_UNHELD',
        message: expect.stringContaining(check),
        fix: expect.stringContaining('"action":"register"'),
      });
      expect(
        calls.every((args) => (args[0] === 'identity' ? args[1] === 'list' : args[0] === 'status')),
      ).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('resolveAgentMbxBin (absolute launcher, no mise shim)', () => {
  const home = '/home/u';
  const launcher = '/home/u/.local/share/agentmbx/bin/agentmbx';
  it('uses the installed launcher by absolute path', () => {
    expect(resolveAgentMbxBin({}, (p) => p === launcher, home)).toBe(launcher);
  });
  it('falls back to agentmbx on PATH when the launcher is missing', () => {
    expect(resolveAgentMbxBin({}, () => false, home)).toBe('agentmbx');
  });
  it('CLEO_AGENTMBX_BIN overrides both', () => {
    expect(resolveAgentMbxBin({ CLEO_AGENTMBX_BIN: '/opt/mbx/agentmbx' }, () => true, home)).toBe(
      '/opt/mbx/agentmbx',
    );
    expect(resolveAgentMbxBin({ CLEO_AGENTMBX_BIN: '  ' }, () => false, home)).toBe('agentmbx');
  });
});
