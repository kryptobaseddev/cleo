/**
 * The mailbox of a finished worker is given back once, and only its own claim (T16364).
 *
 * Real task store and the real AgentMBX adapter over a fake `agentmbx` process.
 *
 * @task T16364
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';

// Isolate the synthetic harness from the one that runs the tests.
vi.mock('../../sessions/terminal-identity.js', async (original) => {
  const real = await original<typeof import('../../sessions/terminal-identity.js')>();
  return {
    ...real,
    resolveTerminalKeys: (options: Parameters<typeof real.resolveTerminalKeys>[0]) =>
      real.resolveTerminalKeys({ ...options, ppid: 0 }),
  };
});

import { bindTerminalToSession } from '../../store/session-store.js';
import { createAgentMbxClient, type MbxRunner } from '../agentmbx.js';
import { endWorkerMailbox } from '../worker-mailbox.js';
import {
  isWorkerMailboxOpen,
  listWorkerRecords,
  markWorkerExited,
  recordWorker,
  type WorkerRecord,
} from '../worker-records.js';

const WORKER = 'ses_20261228000001_worker';
const HARNESS = 'worker-conversation';
const MAILBOX = 'proj-t001';
const GENERATION = 'a'.repeat(64);

/** A fake `agentmbx` with one worker mailbox. */
function agentmbx(over: { held?: boolean; exists?: boolean; unread?: number } = {}) {
  const box = {
    exists: over.exists ?? true,
    held: over.held ?? true,
    holder: { cli: 'claude', session_id: HARNESS },
    unread: over.unread ?? 0,
    /** Release takes effect, but its answer never arrives. */
    loseAnswer: false,
    /** Send fails without an answer. */
    failSend: false,
    released: [] as string[],
    sent: [] as string[][],
  };
  const ok = (data: object) => ({
    missing: false,
    exitCode: 0,
    stdout: JSON.stringify(data),
    stderr: '',
  });
  const refused = { missing: false, exitCode: 1, stdout: '', stderr: 'no answer' };
  const receipt = (id: string) => ({
    id,
    action: 'release',
    status: 'completed',
    expected_epoch: 0,
    expected_generation: GENERATION,
    target: { cli: 'claude', session_id: HARNESS, agent: MAILBOX, generation: GENERATION },
    result: { agent: MAILBOX, released: true, detached: true, seat_epoch: 0 },
  });
  const runner: MbxRunner = async (args) => {
    if (args[0] === '--version') return { ...ok({}), stdout: '0.5.111' };
    const arg = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
    if (args[0] === 'send') {
      if (box.failSend) return refused;
      box.sent.push([...args]);
      return ok({ id: 'message-1' });
    }
    if (args[1] === 'list') {
      const state = box.held
        ? { state: 'held', claimable: false, holder: box.holder }
        : { state: 'available', claimable: true, holder: box.holder };
      const row = {
        name: MAILBOX,
        registered: true,
        retired: false,
        unread: box.unread,
        messages: box.unread + 1,
        ...state,
      };
      return ok({
        host: 'here',
        project: arg('--project'),
        ...(args.includes('--release-for') && {
          release_proof: { generation: GENERATION, seat_epoch: 0 },
          release_request_id: true,
        }),
        identities: box.exists ? [row] : [],
      });
    }
    if (args[1] === 'result') return ok(receipt(args[2] ?? ''));
    expect(args.slice(0, 2)).toEqual(['identity', 'release']);
    box.released.push(arg('--session'));
    box.held = false;
    return box.loseAnswer ? refused : ok(receipt(arg('--request-id')));
  };
  return { box, deps: { client: createAgentMbxClient(runner, null), runner, env: {} } };
}

describe('mailbox of a finished worker (T16364)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    env = await createTestDb();
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Worker task', status: 'active', priority: 'medium' },
    ]);
    await env.accessor.upsertSingleSession({
      id: WORKER,
      name: 'worker',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
    });
  });

  afterEach(async () => {
    await env.cleanup();
    vi.unstubAllEnvs();
  });

  /** Tie the harness conversation to the worker's CLEO session. */
  const bind = () =>
    bindTerminalToSession(WORKER, env.tempDir, [
      {
        key: `env:CLAUDE_CODE_SESSION_ID=${HARNESS}`,
        source: 'CLAUDE_CODE_SESSION_ID',
        kind: 'provider',
      },
    ]);

  /** The record as the store holds it. */
  async function stored(): Promise<WorkerRecord> {
    const [record] = await listWorkerRecords(env.tempDir);
    if (!record) throw new Error('no worker record');
    return record;
  }

  /** A worker that has stopped. AgentMBX is off in tests, so its exit settles nothing. */
  async function stopped(): Promise<WorkerRecord> {
    await recordWorker(
      {
        taskId: 'T001',
        instanceId: 'inst-1',
        agentId: 'worker-T001',
        provider: 'claude-code',
        pid: null,
        pgid: null,
        worktree: env.tempDir,
        leadMailbox: 'proj-lead',
        mailbox: MAILBOX,
        sessionId: WORKER,
      },
      env.tempDir,
    );
    expect(await stored()).toMatchObject({ mailbox: MAILBOX, stoppedAt: null });
    await markWorkerExited({ instanceId: 'inst-1' }, 'complete', env.tempDir);
    return stored();
  }

  it('releases the claim of the worker once, however often its end is checked', async () => {
    await bind();
    const { box, deps } = agentmbx();
    const record = await stopped();
    await Promise.all([
      endWorkerMailbox(record, env.tempDir, deps),
      endWorkerMailbox(record, env.tempDir, deps),
    ]);
    await endWorkerMailbox(await stored(), env.tempDir, deps);
    expect(box.released).toEqual([HARNESS]);
    const end = await stored();
    expect(end.mailboxEnd).toMatchObject({ state: 'released', unread: 0 });
    expect(isWorkerMailboxOpen(end)).toBe(false);
    expect(box.sent).toEqual([]);
  });

  it('releases for the exit hook, which runs as the worker itself', async () => {
    const { box, deps } = agentmbx();
    await endWorkerMailbox(await stopped(), env.tempDir, {
      ...deps,
      env: { CLEO_SESSION_ID: WORKER, CLAUDE_CODE_SESSION_ID: HARNESS },
    });
    expect(box.released).toEqual([HARNESS]);
  });

  it('looks a lost release answer up by its receipt and never sends a second release', async () => {
    await bind();
    const { box, deps } = agentmbx();
    box.loseAnswer = true;
    await endWorkerMailbox(await stopped(), env.tempDir, deps);
    expect((await stored()).mailboxEnd?.state).toBe('unconfirmed');
    await endWorkerMailbox(await stored(), env.tempDir, deps);
    expect((await stored()).mailboxEnd?.state).toBe('released');
    expect(box.released).toEqual([HARNESS]);
  });

  it('leaves a mailbox alone when nothing ties its holder to the worker', async () => {
    const { box, deps } = agentmbx({ unread: 2 });
    await endWorkerMailbox(await stopped(), env.tempDir, deps);
    expect((await stored()).mailboxEnd).toMatchObject({
      state: 'held',
      reason: expect.stringContaining(HARNESS),
    });
    expect(box.released).toEqual([]);
    expect(box.sent).toEqual([]);
  });

  it('tells the lead once about unread mail and repeats only an unconfirmed message', async () => {
    const { box, deps } = agentmbx({ held: false, unread: 2 });
    box.failSend = true;
    await endWorkerMailbox(await stopped(), env.tempDir, deps);
    const open = await stored();
    expect(open.mailboxEnd).toMatchObject({
      state: 'free',
      unread: 2,
      reason: expect.stringContaining('Not confirmed'),
    });
    expect(isWorkerMailboxOpen(open)).toBe(true);
    box.failSend = false;
    await endWorkerMailbox(open, env.tempDir, deps);
    await endWorkerMailbox(await stored(), env.tempDir, deps);
    expect((await stored()).mailboxEnd).toMatchObject({ noticeId: 'message-1' });
    expect(box.sent).toHaveLength(1);
    expect(box.sent[0]).toContain(`cleo-worker-end:${open.recordId}`);
    expect(box.sent[0]?.join(' ')).toContain(`agentmbx identity forward ${MAILBOX} proj-lead`);
    expect(box.released).toEqual([]);
  });

  it('settles a mailbox that never existed without a message', async () => {
    const { box, deps } = agentmbx({ exists: false });
    await endWorkerMailbox(await stopped(), env.tempDir, deps);
    const end = await stored();
    expect(end.mailboxEnd).toMatchObject({ state: 'free', unread: 0 });
    expect(isWorkerMailboxOpen(end)).toBe(false);
    expect(box.sent).toEqual([]);
  });

  it('stops checking after five attempts that settle nothing', async () => {
    const { deps } = agentmbx();
    await stopped();
    for (let n = 0; n < 6; n += 1) await endWorkerMailbox(await stored(), env.tempDir, deps);
    const end = await stored();
    expect(end.mailboxEnd?.checks).toBe(5);
    expect(isWorkerMailboxOpen(end)).toBe(false);
  });
});
