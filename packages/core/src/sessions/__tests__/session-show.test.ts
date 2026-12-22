/**
 * Cold discovery, targeted reads and active-scope conflict checks (T14686).
 * An accessor spy verifies the storage boundary even when output is tiny.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as store from '../../store/data-accessor.js';
import { closeAllDatabases } from '../../store/sqlite.js';
import { findSessions } from '../find.js';
import { showSession } from '../session-show.js';
import { restoreSession, serializeSession } from '../snapshot.js';

const bound = vi.hoisted(() => vi.fn());
vi.mock('../../store/session-store.js', async (original) => ({
  ...(await original<typeof import('../../store/session-store.js')>()),
  requireBoundSession: bound,
}));
vi.mock('../handoff.js', () => ({ computeHandoff: async () => ({}) }));
vi.mock('../decisions.js', () => ({ getDecisionLog: async () => [] }));
vi.mock('../../memory/brain-retrieval.js', () => ({ searchBrainCompact: async () => [] }));

describe('snapshot recovery reads (T14686)', () => {
  let root: string;
  let db: Awaited<ReturnType<typeof store.getTaskAccessor>>;
  const history = JSON.stringify({ note: 'hold', padding: 'x'.repeat(65536) });
  const old: Session = {
    id: 'ses_old',
    name: 'Older match',
    status: 'ended',
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T01:00:00.000Z',
    scope: { type: 'epic', epicId: 'T1' },
    taskWork: { taskId: null, setAt: null },
    notes: [],
    handoffJson: history,
    debriefJson: history,
  };
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'cleo-t14686-'));
    await mkdir(join(root, '.cleo'));
    db = await store.getTaskAccessor(root);
    await db.upsertSingleSession(old);
    await db.upsertSingleSession({
      ...old,
      id: 'ses_recent',
      name: 'Recent',
      startedAt: '2026-01-02T00:00:00.000Z',
      endedAt: '2026-01-02T01:00:00.000Z',
      scope: { type: 'epic', rootTaskId: 'T2' },
    });
    await db.upsertSingleSession({
      ...old,
      id: 'ses_busy',
      status: 'active',
      startedAt: '2026-01-03T00:00:00.000Z',
    });
  });
  beforeEach(() => {
    vi.spyOn(store, 'getTaskAccessor').mockResolvedValue(db);
    vi.spyOn(db, 'loadSessions');
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await closeAllDatabases();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('limits lean status reads in storage and offers a small follow-up before the full record', async () => {
    const rows = await findSessions(root, { status: 'ended', limit: 1 });
    expect(rows.map((r) => r.id)).toEqual(['ses_recent']);
    expect(db.loadSessions).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'ended', lean: true, newestEnded: { limit: 1 } }),
    );
    expect(rows[0]?._next).toMatchObject({
      status: 'cleo session status --session ses_recent',
      show: 'cleo session show ses_recent',
    });
  });

  it('applies the limit after scope id and search filters, and keeps limit zero unrestricted', async () => {
    for (const selector of [{ scope: 'epic:T1' }, { query: 'OLDER' }, { query: 's_OLD' }]) {
      const rows = await findSessions(root, { status: 'ended', ...selector, limit: 1 });
      expect(rows.map((r) => r.id)).toEqual(['ses_old']);
    }
    const rows = await findSessions(root, { scope: 'epic', limit: 0 });
    expect(rows.map((r) => r.id)).toEqual(['ses_busy', 'ses_recent', 'ses_old']);
    expect(vi.mocked(db.loadSessions).mock.calls.every(([f]) => f?.lean && f.newestStarted)).toBe(
      true,
    );
  });

  it('returns both history strings from one selected row and rejects a missing id', async () => {
    const record = await showSession(root, { sessionId: old.id });
    expect(record).toMatchObject({ handoffJson: history, debriefJson: history });
    expect(db.loadSessions).toHaveBeenCalledWith({ id: old.id });
    await expect(showSession(root, { sessionId: 'absent' })).rejects.toThrow('not found');
  });

  it('uses the bound id, never the newest session, and leaves an unbound caller unbound', async () => {
    bound.mockResolvedValueOnce({ id: old.id }).mockResolvedValueOnce(null);
    const snapshot = await serializeSession(root, {}, db);
    expect(snapshot.session.id).toBe(old.id);
    expect(db.loadSessions).toHaveBeenCalledWith({ id: old.id });
    await expect(serializeSession(root, {}, db)).rejects.toThrow('No active session');
    expect(db.loadSessions).toHaveBeenCalledTimes(1);
  });

  it('checks only the active scope before restore and preserves a matching conflict', async () => {
    const snapshot = await serializeSession(root, { sessionId: old.id }, db);
    expect(snapshot.session.handoffJson).toBe(history);
    await expect(restoreSession(root, snapshot, {}, db)).rejects.toThrow('ses_busy');
    expect(db.loadSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: 'active',
        scopeType: 'epic',
        lean: true,
        newestStarted: {},
      }),
    );
  });
});
