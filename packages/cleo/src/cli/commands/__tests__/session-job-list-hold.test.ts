/**
 * T16039: every read of a job on hold leaves out the command, restart hint and server argv and
 * shows the hold with its reason and how to lift it. A job without a hold keeps both.
 *
 * @task T16039
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from 'citty';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const root = mkdtempSync(join(tmpdir(), 'cleo-job-hold-'));

vi.mock('@cleocode/core', () => ({ getProjectRoot: () => root }));
// These modules load from CORE's build; read them from source here.
vi.mock('../../lib/load-esm-sync.js', async () => {
  const render = await import('@cleocode/core/render/index');
  const contracts = await import('@cleocode/core/dispatch/contracts/output-contracts');
  return { loadEsmSync: () => ({ ...render, ...contracts }) };
});
vi.mock('@cleocode/core/project-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/project-scope')>()),
  getProjectRoot: () => root,
}));

import { SessionHandler } from '../../../dispatch/domains/session.js';
import { resolveFieldContext, setFieldContext } from '../../field-context.js';
import { setFormatContext } from '../../format-context.js';
import { cliOutput } from '../../renderers/index.js';
import { sessionCommand } from '../session.js';

const registry = join(root, '.cleo', 'background-jobs.json');
const HOLD = { id: 'hold-1', reason: 'Wait for the owner', heldAt: '2000-01-02T00:00:00.000Z' };
const RELEASE = 'cleo session job release job_0000held --hold-id hold-1';

/** A job a reboot killed: its boot time is long before this machine's. */
const job = (id: string, label: string) => ({
  id,
  owner: 'lead',
  target: '#42',
  command: `./${label}-command`,
  purpose: `${label} watcher`,
  restartHint: `./${label}-restart`,
  pid: null,
  sessionId: 'ses_x',
  registeredAt: '2000-01-01T00:00:00.000Z',
  bootAt: '2000-01-01T00:00:00.000Z',
  server: { argv: [`./${label}-server`], logPath: 'server.log', stoppedAt: null },
});
const HELD_COMMAND = /held-(?:command|restart|server)/;

const list = (...rawArgs: string[]): Promise<string> => run('list', ...rawArgs);

/** Run `cleo session job <verb>` and return its stdout. */
async function run(...rawArgs: string[]): Promise<string> {
  const chunks: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  const print = vi.spyOn(console, 'log').mockImplementation((...args) => {
    chunks.push(args.join(' '));
  });
  try {
    await runCommand(sessionCommand, { rawArgs: ['job', ...rawArgs] });
  } finally {
    write.mockRestore();
    print.mockRestore();
  }
  return chunks.join('');
}

describe('cleo session job list and a restart hold (T16039)', () => {
  beforeAll(() => mkdirSync(join(root, '.cleo')));

  beforeEach(() => {
    writeFileSync(
      registry,
      JSON.stringify({
        jobs: [{ ...job('job_0000held', 'held'), restartHold: HOLD }, job('job_0000free', 'free')],
      }),
    );
  });

  afterEach(() => {
    setFormatContext({ format: 'json', source: 'default', quiet: false });
    setFieldContext(resolveFieldContext({}));
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it.each([
    { read: 'list', args: [] },
    { read: '--gone', args: ['--gone'] },
  ])('$read hides the held job command and keeps the other', async ({ args }) => {
    const out = await list(...args);
    expect(out).not.toMatch(HELD_COMMAND);
    expect(out).toContain(HOLD.reason);
    expect(out).toContain(RELEASE);
    expect(out).toContain('./free-command');
    expect(out).toContain('./free-restart');
    expect(out).toContain('./free-server');
  });

  it('--human shows the hold and how to lift it, for the held job only', async () => {
    setFormatContext({ format: 'human', source: 'flag', quiet: false });
    const out = await list();
    expect(out).not.toMatch(HELD_COMMAND);
    expect(out).toContain('job_0000free');
    expect(out).toContain(HOLD.reason);
    expect(out).toContain(RELEASE);
    expect(await list('--id', 'job_0000free')).not.toContain('hold');
  });

  it('--id shows the hold, or the whole job without one', async () => {
    const [held] = JSON.parse(await list('--id', 'job_0000held')).data.jobs;
    expect(held).toMatchObject({
      state: 'gone',
      owner: 'lead',
      target: '#42',
      restartHold: HOLD,
      releaseCommand: RELEASE,
    });
    expect(held).not.toHaveProperty('command');
    expect(held).not.toHaveProperty('restartHint');
    const [free] = JSON.parse(await list('--id', 'job_0000free')).data.jobs;
    expect(free).toEqual({
      ...job('job_0000free', 'free'),
      state: 'gone',
      goneReason: 'reboot',
      nonDurable: false,
    });
  });

  it('--field reads the hold and never the held command', async () => {
    const field = async (id: string, pointer: string) => {
      setFieldContext(resolveFieldContext({ field: pointer }));
      return (await list('--id', id)).trim();
    };
    expect(await field('job_0000held', '/data/jobs/0/releaseCommand')).toBe(RELEASE);
    expect(await field('job_0000held', '/data/jobs')).not.toMatch(HELD_COMMAND);
    expect(await field('job_0000free', '/data/jobs/0/restartHint')).toBe('./free-restart');
  });

  it('the MCP read names how to lift the hold and shows no command', async () => {
    for (const params of [{}, { gone: true }, { id: 'job_0000held' }]) {
      const { data } = await new SessionHandler().query('job.list', params);
      expect(data).toMatchObject({
        jobs: expect.arrayContaining([
          expect.objectContaining({ restartHold: HOLD, releaseCommand: RELEASE }),
        ]),
      });
      expect(JSON.stringify(data)).not.toMatch(/-(?:command|restart|server)"/);
    }
    const { data } = await new SessionHandler().query('job.list', { id: 'job_0000free' });
    expect(JSON.stringify(data)).not.toContain('releaseCommand');
  });

  it('lifting exactly that hold brings the command, restart hint and server argv back', async () => {
    const release = (holdId: string) =>
      new SessionHandler().mutate('job.release', { id: 'job_0000held', holdId });
    expect((await release('other-hold')).success).toBe(false);
    expect(await list('--id', 'job_0000held')).not.toMatch(HELD_COMMAND);
    expect((await release(HOLD.id)).success).toBe(true);
    const [lifted] = JSON.parse(await list('--id', 'job_0000held')).data.jobs;
    expect(lifted).toMatchObject(job('job_0000held', 'held'));
    expect(lifted).not.toHaveProperty('restartHold');
  });

  it('remove shows no command for a held job and the whole job without a hold', async () => {
    const out = await run('remove', 'job_0000held');
    expect(out).not.toMatch(HELD_COMMAND);
    const { removed } = JSON.parse(out).data;
    expect(removed).toMatchObject({ id: 'job_0000held', restartHold: HOLD });
    expect(removed).not.toHaveProperty('releaseCommand');
    expect(JSON.parse(await run('remove', 'job_0000free')).data.removed).toEqual(
      job('job_0000free', 'free'),
    );
  });

  it('remove --human shows no command for a held job', async () => {
    setFormatContext({ format: 'human', source: 'flag', quiet: false });
    const out = await run('remove', 'job_0000held');
    expect(out).not.toMatch(HELD_COMMAND);
    expect(out).toContain(HOLD.reason);
    expect(out).not.toMatch(/\[object Object\]|undefined/);
  });

  it('a crash checkpoint shown with --human names the hold and how to lift it (T16040)', () => {
    setFormatContext({ format: 'human', source: 'flag', quiet: false });
    const print = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      cliOutput(
        { jobs: [{ id: 'job_0000held', restartHold: HOLD, releaseCommand: RELEASE }] },
        { command: 'session board', operation: 'session.board' },
      );
      const out = [...print.mock.calls, ...write.mock.calls].join('');
      expect(out).toContain(HOLD.reason);
      expect(out).toContain(RELEASE);
    } finally {
      print.mockRestore();
      write.mockRestore();
    }
  });

  it('the registry read keeps the stored values', async () => {
    const { listBackgroundJobs } = await import('@cleocode/core/sessions/background-jobs.js');
    expect((await listBackgroundJobs(root))[0]).toMatchObject({
      command: './held-command',
      restartHint: './held-restart',
      restartHold: HOLD,
    });
    expect(readFileSync(registry, 'utf8')).toContain('./held-restart');
  });
});
