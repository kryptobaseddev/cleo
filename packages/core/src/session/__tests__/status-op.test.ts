import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { expect, it, vi } from 'vitest';
import { allocateScratch, releaseScratch } from '../../paths.js';
import { focusStateKey, LEGACY_FOCUS_STATE_KEY } from '../../sessions/focus-state-store.js';
import { generateSessionId } from '../../sessions/session-id.js';
import { awaitBackgroundOps } from '../../store/background-ops.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { getSession } from '../../store/session-store.js';
import { closeAllDatabases } from '../../store/sqlite.js';
import { sessionStatus } from '../status-op.js';

it('reads only the named session and leaves both caller and legacy focus alone', async () => {
  const root = allocateScratch({ owner: 'session.status', purpose: 'explicit-read' });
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
    const target: Session = {
      ...caller,
      id: generateSessionId(),
      name: 'target',
      status: 'ended',
      endedAt: caller.startedAt,
    };
    vi.stubEnv('CLEO_SESSION_ID', caller.id);
    const acc = await getTaskAccessor(root);
    await acc.upsertSingleSession(caller);
    await acc.upsertSingleSession(target);
    await acc.upsertSingleTask({
      id: 'T1',
      title: 'Live focus',
      description: 'Shared pointer',
      type: 'task',
      status: 'pending',
      priority: 'medium',
      createdAt: caller.startedAt,
    });
    const saved = await getSession(target.id, root);
    const legacy = { currentTask: 'T1' };
    await acc.setMetaValue(focusStateKey(caller.id), legacy);
    await acc.setMetaValue(LEGACY_FOCUS_STATE_KEY, legacy);
    expect(await sessionStatus(root, target.id)).toMatchObject({
      success: true,
      data: {
        callerSessionId: caller.id,
        session: { id: target.id, status: 'ended' },
        hasActiveSession: false,
        taskWork: null,
      },
    });
    expect(await acc.getMetaValue(LEGACY_FOCUS_STATE_KEY)).toEqual(legacy);
    expect(await acc.getMetaValue(focusStateKey(target.id))).toBeNull();
    await acc.setMetaValue(focusStateKey(target.id), { currentTask: 'T2' });
    expect(await sessionStatus(root, target.id)).toMatchObject({
      data: { taskWork: { currentTask: null }, staleFocus: { taskId: 'T2' } },
    });
    await acc.setMetaValue(focusStateKey(target.id), legacy);
    expect(await sessionStatus(root, target.id)).toMatchObject({ data: { taskWork: legacy } });
    for (const [id, code] of [
      [generateSessionId(), 'E_NOT_FOUND'],
      ['', 'E_INVALID_INPUT'],
      ['invalid', 'E_INVALID_INPUT'],
    ] as const) {
      expect(await sessionStatus(root, id)).toMatchObject({
        success: false,
        error: { code, fix: 'cleo session list --all' },
      });
    }
    expect(await getSession(target.id, root)).toEqual(saved);
    expect(await sessionStatus(root)).toMatchObject({
      data: { session: { id: caller.id }, hasActiveSession: true, taskWork: legacy },
    });
  } finally {
    await awaitBackgroundOps();
    await closeAllDatabases();
    vi.unstubAllEnvs();
    releaseScratch(root);
  }
}, 15000);
