import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { allocateScratch, releaseScratch } from '@cleocode/core/paths.js';
import { sessionStatus } from '@cleocode/core/sessions';
import { generateSessionId } from '@cleocode/core/sessions/session-id.js';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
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
    expect(await sessionStatus(root, { sessionId: missing })).toBeNull();
    for (const id of [missing, '', null]) {
      expect(await handler.query('status', { sessionId: id })).toMatchObject({
        success: false,
        error: { fix: 'cleo session list --all' },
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
