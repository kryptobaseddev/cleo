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
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { expect, it, vi } from 'vitest';
import { SessionHandler } from '../session.js';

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

it.each([
  'result',
  'throw',
  'both',
  'existing',
  'same',
  'changed-blocker',
  'empty',
])('T15636 verifies a written handoff after debrief failure (%s)', async (failure) => {
  const root = allocateScratch({ owner: 'session.end', purpose: 'recover-written' });
  const home = join(root, 'home');
  try {
    mkdirSync(join(root, '.cleo'));
    mkdirSync(join(root, '.git'));
    mkdirSync(home);
    vi.stubEnv('CLEO_ROOT', root);
    vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
    vi.stubEnv('CLEO_HOME', home);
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
    const ops = await import('@cleocode/core/session/engine-ops');
    if (failure === 'existing') {
      const prior = await ops.sessionComputeHandoff(root, sessionId, { note: 'Preserve original' });
      expect(prior.success).toBe(true);
    }
    if (failure === 'same' || failure === 'changed-blocker') {
      const prior = await ops.sessionComputeHandoff(root, sessionId, {
        note,
        continuation:
          failure === 'same' ? continuation : { ...continuation, blockers: ['Earlier hold'] },
      });
      expect(prior.success).toBe(true);
    }
    const enrich = vi.spyOn(ops, 'sessionComputeDebrief');
    if (failure === 'throw') enrich.mockRejectedValueOnce(new Error('unavailable'));
    else enrich.mockResolvedValueOnce(engineError('E_INTERNAL', 'debrief failed'));
    const fallback = vi.spyOn(ops, 'sessionComputeHandoff');
    if (failure === 'both') fallback.mockRejectedValueOnce(new Error('private diagnostics'));
    if (failure === 'empty') {
      fallback.mockRejectedValueOnce(new Error('unavailable'));
      const empty = await new SessionHandler().mutate('end', {
        sessionId,
        continuation: { blockers: [], nextActions: [], refs: [' '] },
      });
      expect(empty).toMatchObject({ success: true, data: { ended: true, sessionId } });
      return;
    }
    const result = await new SessionHandler().mutate('end', { sessionId, note, continuation });
    expect(enrich).toHaveBeenCalledOnce();
    expect((await store.loadSessions({ id: sessionId }))[0]?.status).toBe('ended');
    if (failure === 'both' || failure === 'existing' || failure === 'changed-blocker') {
      expect(result).toMatchObject({
        success: false,
        error: {
          details: { sessionId, ended: true, handoffVerified: false },
          fix: expect.stringContaining('session show'),
        },
      });
      expect(JSON.stringify(result)).not.toContain('private diagnostics');
      if (failure === 'existing')
        expect(await ops.sessionDebriefShow(root, sessionId)).toMatchObject({
          data: { handoff: { note: 'Preserve original' } },
        });
      return;
    }
    expect(fallback).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ success: true, data: { sessionId, ended: true } });
    await awaitBackgroundOps();
    await closeAllDatabases();
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    const saved = await new SessionHandler().query('show', { sessionId, include: 'debrief' });
    expect(saved).toMatchObject({
      success: true,
      data: {
        fallback: true,
        handoff: { note, nextAction: continuation.nextActions[0], continuation },
      },
    });
  } finally {
    vi.restoreAllMocks();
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
