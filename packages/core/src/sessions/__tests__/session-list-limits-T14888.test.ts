/**
 * Session list limits (T14888): the follow-ups AgentMBX Dev found reviewing #3122.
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
 * @task T14888
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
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
  const dir = await mkdtemp(join(tmpdir(), 'cleo-t14888-'));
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

describe('a negative limit is clamped, not read as no limit (T14888 a)', () => {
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

describe('session list --limit 0 stays small (T14888 b)', () => {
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

describe('an unlimited list is ordered by the store (T14888 c)', () => {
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
      // Past SQLITE_MAX_VARIABLE_NUMBER (32,766 on node:sqlite here and in CI): one
      // id-in list over every id fails with "too many SQL variables", so this
      // fails on the unchunked read and passes only when ids are read in chunks.
      const count = bindLimit(dir) + 234;
      expect(count).toBeGreaterThan(1300);
      const many: Session[] = [];
      for (let i = 0; i < count; i++)
        many.push(session('ses_m_' + String(i).padStart(6, '0'), i, 'ended'));
      await accessor.saveSessions(many);
      const sid = (i: number) => 'ses_m_' + String(i).padStart(6, '0');
      const rows = await accessor.loadSessions({ newestStarted: {} });
      expect(rows).toHaveLength(count);
      expect(rows[0]?.id).toBe(sid(count - 1));
      expect(rows[count - 1]?.id).toBe(sid(0));
      const page = await accessor.loadSessions({ newestStarted: { limit: 5, offset: 600 } });
      expect(page.map((s) => s.id)).toEqual([
        sid(count - 601),
        sid(count - 602),
        sid(count - 603),
        sid(count - 604),
        sid(count - 605),
      ]);
      const lean = await accessor.loadSessions({ newestStarted: {}, lean: true });
      expect(lean).toHaveLength(count);
      const listed = await listSessions(dir, {});
      expect(listed).toHaveLength(count);
      expect(listed[0]?.id).toBe(sid(count - 1));
    } finally {
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      await closeAllDatabases();
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(
        () => {},
      );
    }
  }, 120_000);
});

/** The most bound parameters one statement accepts on this SQLite build. */
function bindLimit(dir: string): number {
  const db = new DatabaseSync(getDbPath(dir), { readOnly: true });
  try {
    const works = (n: number): boolean => {
      try {
        const stmt = db.prepare(`select 1 where 1 in (${Array(n).fill('?').join(',')})`);
        Reflect.apply(stmt.all, stmt, new Array(n).fill(1));
        return true;
      } catch {
        return false;
      }
    };
    let lo = 1;
    let hi = 1_000_000;
    if (works(hi)) return hi;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (works(mid)) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  } finally {
    db.close();
  }
}

describe('the newest-first page is served by the started_at indexes (T14888 d)', () => {
  type Captured = { sql: string; params: unknown[] };

  /**
   * Runs the read and returns every statement the accessor executed, captured at
   * the node:sqlite boundary, so EXPLAIN QUERY PLAN runs on the accessor's own
   * SQL and bound parameters rather than on hand-written SQL.
   */
  async function captureStatements(read: () => Promise<unknown>): Promise<Captured[]> {
    const seen: Captured[] = [];
    const sqlOf = new WeakMap<object, string>();
    const dbProto = DatabaseSync.prototype as unknown as { prepare: (sql: string) => object };
    const origPrepare = dbProto.prepare;
    dbProto.prepare = function (sql: string) {
      const stmt = origPrepare.call(this, sql);
      sqlOf.set(stmt, sql);
      return stmt;
    };
    const stmtProto = StatementSync.prototype as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    const saved: Record<string, (...args: unknown[]) => unknown> = {};
    for (const method of ['all', 'get', 'run']) {
      saved[method] = stmtProto[method] as (...args: unknown[]) => unknown;
      stmtProto[method] = function (this: object, ...args: unknown[]) {
        seen.push({ sql: sqlOf.get(this) ?? '', params: args });
        return (saved[method] as (...a: unknown[]) => unknown).apply(this, args);
      };
    }
    try {
      await read();
    } finally {
      dbProto.prepare = origPrepare;
      for (const method of ['all', 'get', 'run']) {
        stmtProto[method] = saved[method] as (...args: unknown[]) => unknown;
      }
    }
    return seen;
  }

  function planOf(stmt: Captured): string {
    const db = new DatabaseSync(getDbPath(tempDir), { readOnly: true });
    try {
      return db
        .prepare('EXPLAIN QUERY PLAN ' + stmt.sql)
        .all(...(stmt.params as (string | number)[]))
        .map((r) => String((r as { detail: string }).detail))
        .join(' | ');
    } finally {
      db.close();
    }
  }

  /** The accessor's statement that picks the page's session ids. */
  async function idPageStatement(filter: SessionLoadFilter): Promise<Captured> {
    const accessor = await getTaskAccessor(tempDir);
    const seen = await captureStatements(() => accessor.loadSessions(filter));
    const pages = seen.filter(
      (c) => /^select "id" from "tasks_sessions"/.test(c.sql) && /order by/.test(c.sql),
    );
    expect(pages).toHaveLength(1);
    return pages[0] as Captured;
  }

  it('the unfiltered page scans idx_tasks_sessions_started_at', async () => {
    const stmt = await idPageStatement({ newestStarted: { limit: 10, offset: 3 } });
    expect(stmt.sql).toContain('order by "tasks_sessions"."started_at" desc');
    expect(stmt.params).toEqual([10, 3]);
    const detail = planOf(stmt);
    expect(detail).toContain('idx_tasks_sessions_started_at');
    expect(detail).not.toMatch(/SCAN tasks_sessions(?! USING)/);
  });

  it('the newest-ended page reads idx_tasks_sessions_status_ended_at in order, unsorted (T15476)', async () => {
    const stmt = await idPageStatement({ status: 'ended', newestEnded: { limit: 10 } });
    const detail = planOf(stmt);
    expect(detail).toContain('idx_tasks_sessions_status_ended_at');
    expect(detail).not.toContain('TEMP B-TREE');
  });

  it('a status-filtered page searches idx_tasks_sessions_status_started_at', async () => {
    const stmt = await idPageStatement({ newestStarted: { limit: 10 }, status: 'ended' });
    expect(stmt.sql).toContain('"tasks_sessions"."status" = ?');
    expect(stmt.params).toEqual(['ended', 10]);
    const detail = planOf(stmt);
    expect(detail).toContain('idx_tasks_sessions_status_started_at');
  });
});
