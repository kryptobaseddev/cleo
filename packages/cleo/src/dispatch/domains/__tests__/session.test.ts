import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { engineError } from '@cleocode/contracts/engine-result.js';
import { Cleo } from '@cleocode/core';
import { allocateScratch, releaseScratch } from '@cleocode/core/paths.js';
import { sessionStatus } from '@cleocode/core/sessions';
import { generateSessionId } from '@cleocode/core/sessions/session-id.js';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { createStoreProvider } from '@cleocode/core/store/provider';
import { closeAllDatabases, getNativeTasksDb } from '@cleocode/core/store/sqlite';
import { expect, it, vi } from 'vitest';
import { SessionHandler } from '../session.js';

it('accepts a release page on the shared worker board and refuses to replay it offline', async () => {
  const { OrcaExecutionBackend } = await import('@cleocode/adapters/orca-execution');
  const probe = vi
    .spyOn(OrcaExecutionBackend.prototype, 'activeWorkers')
    .mockResolvedValue('orca-timeout');
  try {
    const board = new SessionHandler();
    const digest = 'a'.repeat(43);
    expect(await board.query('board', { workers: true, crashCheckpoint: true })).toMatchObject({
      success: false,
      error: { code: 'E_VALIDATION' },
    });
    for (const cursor of [
      'releases.0.' + digest,
      'releases.10.short',
      'releases.-1.' + digest,
      'ack-retries.short',
    ]) {
      expect(await board.query('board', { workers: true, cursor })).toMatchObject({
        success: false,
        error: { code: 'E_VALIDATION' },
      });
    }
    expect(probe).not.toHaveBeenCalled();
    expect(
      await board.query('board', { workers: true, cursor: 'releases.10.' + digest }),
    ).toMatchObject({
      success: false,
      error: { code: 'E_CURSOR_STALE' },
    });
    expect(
      await board.query('board', { workers: true, cursor: 'ack-retries.' + digest }),
    ).toMatchObject({
      success: false,
      error: { code: 'E_CURSOR_STALE' },
    });
    expect(probe).toHaveBeenCalledTimes(2);
  } finally {
    probe.mockRestore();
  }
});

it('dispatch and the session reader honor an explicit session without changing the caller', async () => {
  const root = allocateScratch({ owner: 'session.status', purpose: 'dispatch' });
  try {
    mkdirSync(join(root, '.cleo'));
    vi.stubEnv('CLEO_ROOT', root);
    vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
    const caller: Session = {
      id: generateSessionId(),
      name: 'caller',
      scope: { type: 'global' },
      status: 'active',
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
    };
    const sessionId = generateSessionId();
    vi.stubEnv('CLEO_SESSION_ID', caller.id);
    const store = await getTaskAccessor(root);
    await store.upsertSingleSession(caller);
    await store.upsertSingleSession({
      ...caller,
      id: sessionId,
      name: 'past',
      status: 'ended',
      endedAt: caller.startedAt,
    });
    const handler = new SessionHandler();
    const own = await handler.query('status');
    expect(own).toMatchObject({
      success: true,
      data: { session: { id: caller.id }, hasActiveSession: true },
    });
    expect(await handler.query('status', { sessionId })).toMatchObject({
      success: true,
      data: {
        callerSessionId: caller.id,
        session: { id: sessionId, status: 'ended' },
        hasActiveSession: false,
      },
    });
    expect(await sessionStatus(root, { sessionId })).toMatchObject({
      id: sessionId,
      status: 'ended',
    });
    const missing = generateSessionId();
    const api = Cleo.forProject(root).sessions;
    const provider = await createStoreProvider('sqlite', root);
    for (const status of [api.status, provider.sessionStatus]) {
      expect(await status({ sessionId })).toMatchObject({ id: sessionId, status: 'ended' });
      for (const id of [missing, '', null, [sessionId]]) {
        expect(await status({ sessionId: id as string })).toBeNull();
      }
      expect(await status()).toMatchObject({ id: caller.id });
    }
    for (const id of [missing, '', null, [sessionId]]) {
      expect(await handler.query('status', { sessionId: id })).toMatchObject({
        success: false,
        error: {
          code: id === missing ? 'E_NOT_FOUND' : 'E_INVALID_INPUT',
          fix: 'cleo session list --all',
        },
      });
    }
    expect((await handler.query('status')).data).toEqual(own.data);
    expect((await sessionStatus(root, {}))?.id).toBe(caller.id);
  } finally {
    await awaitBackgroundOps();
    await closeAllDatabases();
    vi.unstubAllEnvs();
    releaseScratch(root);
  }
}, 15000);

it('session end passes the instructions through, and a failed step keeps its name and fix', async () => {
  const root = allocateScratch({ owner: 'session.end', purpose: 'dispatch' });
  try {
    mkdirSync(join(root, '.cleo'));
    mkdirSync(join(root, '.git'));
    vi.stubEnv('CLEO_ROOT', root);
    vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
    vi.stubEnv('CLEO_HOME', join(root, 'home'));
    vi.stubEnv('CLEO_SESSION_END_SNAPSHOT', 'inline');
    vi.stubEnv('CLEO_DISABLE_AUTO_SYNC', '1');
    const sessionId = generateSessionId();
    vi.stubEnv('CLEO_SESSION_ID', sessionId);
    const store = await getTaskAccessor(root);
    await store.upsertSingleSession({
      id: sessionId,
      name: 'writer',
      status: 'active',
      scope: { type: 'global' },
      startedAt: new Date().toISOString(),
      taskWork: { taskId: null, setAt: null },
    });
    const note = 'HOLD for inventory Δ';
    const continuation = {
      nextActions: ['Read the board', 'Check the owner hold'],
      blockers: ['Release is on hold'],
    };
    const end = () => new SessionHandler().mutate('end', { sessionId, note, continuation });

    getNativeTasksDb(root)?.exec(
      "CREATE TRIGGER probe BEFORE INSERT ON tasks_session_handoff_entries BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    const failed = await end();
    expect(failed).toMatchObject({
      success: false,
      error: {
        message: expect.stringContaining('commit'),
        fix: expect.stringContaining('cleo session end'),
        details: { sessionId, failedStep: 'commit', ended: false, saved: true },
      },
    });
    // A store error echoes the statement's values; the note must not leak into the message.
    expect(failed.error?.message).not.toContain(note);
    expect((await store.loadSessions({ id: sessionId }))[0]?.status).toBe('active');

    getNativeTasksDb(root)?.exec('DROP TRIGGER probe');
    expect(await end()).toMatchObject({
      success: true,
      data: { sessionId, ended: true, handoffVerified: true },
    });
    await awaitBackgroundOps();
    await closeAllDatabases();
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    expect(
      await new SessionHandler().query('show', { sessionId, include: 'debrief' }),
    ).toMatchObject({
      success: true,
      data: { handoff: { note, nextAction: continuation.nextActions[0], continuation } },
    });
  } finally {
    await awaitBackgroundOps();
    await closeAllDatabases();
    vi.unstubAllEnvs();
    releaseScratch(root);
  }
}, 30000);

it('session end keeps the refusal fix from core (T15661)', async () => {
  const ops = await import('@cleocode/core/session/engine-ops');
  const fix = 'cleo session end --session <id>';
  const end = vi.spyOn(ops, 'sessionEnd').mockResolvedValueOnce(
    engineError('E_SESSION_AMBIGUOUS', 'Two sessions match this caller', {
      fix,
      details: { candidates: 2 },
    }),
  );
  try {
    expect(await new SessionHandler().mutate('end', {})).toMatchObject({
      success: false,
      error: { code: 'E_SESSION_AMBIGUOUS', fix, details: { candidates: 2 } },
    });
    expect(end).toHaveBeenCalledOnce();
  } finally {
    end.mockRestore();
  }
});
