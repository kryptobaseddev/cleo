/**
 * Session list limits (T14876): the follow-ups AgentMBX Dev found reviewing #3122.
 *
 *  a. A negative limit is clamped to at least 1. SQLite reads a negative LIMIT
 *     as "no limit", so core `listSessions` with limit -1 (Studio's ?limit=-1) listed
 *     the whole table.
 *  b. `session list --limit 0` loaded every row with its debrief and handoff blobs
 *     and died building a multi-gigabyte JSON string ("Invalid string length").
 *     A page past 50 rows is now read without the blobs (_meta.lean).
 *  c. `listSessions` without a limit is ordered by the store (newest first, ties by
 *     id descending), not sorted in JS, and an id list past the SQLite bind
 *     limit is read in chunks.
 *  d. The unfiltered newest-first page is served by idx_tasks_sessions_started_at.
 *
 * @task T14876
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Session, SessionLoadFilter } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loadCalls: { filter: SessionLoadFilter | undefined; rows: number }[] = [];

vi.mock('../../store/data-accessor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store/data-accessor.js')>();
  return {
    ...actual,
    getTaskAccessor: async (...args: Parameters<typeof actual.getTaskAccessor>) => {
      const accessor = await actual.getTaskAccessor(...args);
      return new Proxy(accessor, {
        get(target, prop, receiver) {
          if (prop === 'loadSessions') {
            return async (filter?: SessionLoadFilter) => {
              const rows = await target.loadSessions(filter);
              loadCalls.push({ filter, rows: rows.length });
              return rows;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
});

import { sessionList } from '../../session/engine-ops.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { getDbPath } from '../../store/sqlite.js';
import { listSessions, normalizeSessionListLimit } from '../index.js';

const ENDED = 80;
const PADDING = 8192;
let tempDir: string;

function session(id: string, minute: number, status: 'ended' | 'active', padding = 0): Session {
  const startedAt = new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  return {
    id,
    name: id,
    status,
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt,
    ...(status === 'ended' ? { endedAt: startedAt } : {}),
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
    ...(padding > 0
      ? {
          debriefJson: JSON.stringify({ padding: 'x'.repeat(padding) }),
          handoffJson: JSON.stringify({ padding: 'y'.repeat(padding) }),
        }
      : {}),
  } as Session;
}

async function makeProject(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'cleo-t14876-'));
  const cleoDir = join(dir, '.cleo');
  await mkdir(join(cleoDir, 'backups', 'operational'), { recursive: true });
  await writeFile(
    join(cleoDir, 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  return dir;
}

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  vi.stubEnv('CLEO_AGENT_ID', undefined);
  loadCalls.length = 0;
  tempDir = await makeProject();
  const accessor = await getTaskAccessor(tempDir);
  for (let i = 0; i < ENDED; i++) {
    await accessor.upsertSingleSession(
      session('ses_e_' + String(i).padStart(3, '0'), i, 'ended', PADDING),
    );
  }
  await accessor.upsertSingleSession(session('ses_a_000', 500, 'active'));
  loadCalls.length = 0;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  try {
    const { closeAllDatabases } = await import('../../store/sqlite.js');
    await closeAllDatabases();
  } catch {
    /* ignore */
  }
  await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(
    () => {},
  );
});

describe('a negative limit is clamped, not read as no limit (T14876 a)', () => {
  it('normalizeSessionListLimit', () => {
    expect(normalizeSessionListLimit(-1)).toBe(1);
    expect(normalizeSessionListLimit(-0.5)).toBe(1);
    expect(normalizeSessionListLimit(2.7)).toBe(2);
    expect(normalizeSessionListLimit(5)).toBe(5);
    for (const none of [0, undefined, null, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(normalizeSessionListLimit(none)).toBeUndefined();
    }
  });

  it('listSessions with limit -1 returns the newest row only, and reads one row', async () => {
    const rows = await listSessions(tempDir, { limit: -1 });
    expect(rows.map((s) => s.id)).toEqual(['ses_a_000']);
    expect(loadCalls[0]?.filter?.newestStarted).toEqual({ limit: 1 });
    expect(loadCalls[0]?.rows).toBe(1);
  });

  it('a negative limit with a status clamps too', async () => {
    const rows = await listSessions(tempDir, { status: 'ended', limit: -50 });
    expect(rows.map((s) => s.id)).toEqual(['ses_e_079']);
  });
});

describe('session list --limit 0 stays small (T14876 b)', () => {
  it('a page past 50 rows leaves the blobs out and says so', async () => {
    const result = await sessionList(tempDir, { limit: 0 });
    if (!result.success) throw new Error('sessionList failed');
    expect(result.data.sessions).toHaveLength(ENDED + 1);
    expect(result.data._meta.lean).toBe(true);
    for (const s of result.data.sessions) {
      expect(s.debriefJson ?? null).toBeNull();
      expect(s.handoffJson ?? null).toBeNull();
    }
    // 80 sessions each with 16 KB of blobs would be over 1.3 MB; lean rows are small.
    expect(JSON.stringify(result.data).length).toBeLessThan(200_000);
    expect(loadCalls[0]?.filter?.lean).toBe(true);
    expect(loadCalls[0]?.rows).toBe(ENDED + 1);
  });

  it('keeps ids, names, status and timestamps on a lean row', async () => {
    const result = await sessionList(tempDir, { limit: 0 });
    if (!result.success) throw new Error('sessionList failed');
    const newest = result.data.sessions[0];
    expect(newest?.id).toBe('ses_a_000');
    const ended = result.data.sessions.find((s) => s.id === 'ses_e_010');
    expect(ended).toMatchObject({ name: 'ses_e_010', status: 'ended' });
    expect(ended?.startedAt).toBeTruthy();
    expect(ended?.endedAt).toBeTruthy();
  });

  it('a page of 50 or fewer rows is returned in full, as before', async () => {
    const result = await sessionList(tempDir, { limit: 50 });
    if (!result.success) throw new Error('sessionList failed');
    expect(result.data.sessions).toHaveLength(50);
    expect(result.data._meta.lean).toBeUndefined();
    const withBlobs = result.data.sessions.filter((s) => s.debriefJson);
    expect(withBlobs.length).toBe(49);
    expect(loadCalls[0]?.filter?.lean).toBeUndefined();
  });

  it('a limit past 50 is lean even when it is below the total', async () => {
    const result = await sessionList(tempDir, { limit: 60 });
    if (!result.success) throw new Error('sessionList failed');
    expect(result.data.sessions).toHaveLength(60);
    expect(result.data._meta.lean).toBe(true);
  });
});

describe('an unlimited list is ordered by the store (T14876 c)', () => {
  it('asks for the newest-first window with no limit and returns it unsorted by JS', async () => {
    const accessor = await getTaskAccessor(tempDir);
    const tie = 9000;
    await accessor.upsertSingleSession(session('ses_t_a', tie, 'active'));
    await accessor.upsertSingleSession(session('ses_t_b', tie, 'active'));
    await accessor.upsertSingleSession(session('ses_t_c', tie, 'active'));
    loadCalls.length = 0;
    const rows = await listSessions(tempDir, {});
    expect(loadCalls).toHaveLength(1);
    expect(loadCalls[0]?.filter?.newestStarted).toEqual({});
    expect(rows.slice(0, 3).map((s) => s.id)).toEqual(['ses_t_c', 'ses_t_b', 'ses_t_a']);
    expect(rows[3]?.id).toBe('ses_a_000');
    expect(rows).toHaveLength(ENDED + 4);
  });

  it('reads more than the SQLite bind limit in chunks, none lost, in order', async () => {
    const dir = await makeProject();
    try {
      const accessor = await getTaskAccessor(dir);
      const many: Session[] = [];
      for (let i = 0; i < 1300; i++)
        many.push(session('ses_m_' + String(i).padStart(5, '0'), i, 'ended'));
      await accessor.saveSessions(many);
      const rows = await accessor.loadSessions({ newestStarted: {} });
      expect(rows).toHaveLength(1300);
      expect(rows[0]?.id).toBe('ses_m_01299');
      expect(rows[1299]?.id).toBe('ses_m_00000');
      const page = await accessor.loadSessions({ newestStarted: { limit: 5, offset: 600 } });
      expect(page.map((s) => s.id)).toEqual([
        'ses_m_00699',
        'ses_m_00698',
        'ses_m_00697',
        'ses_m_00696',
        'ses_m_00695',
      ]);
      const lean = await accessor.loadSessions({ newestStarted: {}, lean: true });
      expect(lean).toHaveLength(1300);
    } finally {
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      await closeAllDatabases();
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(
        () => {},
      );
    }
  });
});

describe('the newest-first page is served by the started_at indexes (T14876 d)', () => {
  function plan(sql: string, ...params: (string | number)[]): string {
    const db = new DatabaseSync(getDbPath(tempDir), { readOnly: true });
    try {
      return db
        .prepare('EXPLAIN QUERY PLAN ' + sql)
        .all(...params)
        .map((r) => String((r as { detail: string }).detail))
        .join(' | ');
    } finally {
      db.close();
    }
  }

  it('the unfiltered page scans idx_tasks_sessions_started_at', () => {
    const detail = plan(
      'select id from tasks_sessions order by started_at desc, id desc limit ? offset ?',
      10,
      0,
    );
    expect(detail).toContain('idx_tasks_sessions_started_at');
    expect(detail).not.toMatch(/SCAN tasks_sessions(?! USING)/);
  });

  it('a status-filtered page searches idx_tasks_sessions_status_started_at', () => {
    const detail = plan(
      'select id from tasks_sessions where status = ? order by started_at desc, id desc limit ? offset ?',
      'ended',
      10,
      0,
    );
    expect(detail).toContain('idx_tasks_sessions_status_started_at');
  });
});
