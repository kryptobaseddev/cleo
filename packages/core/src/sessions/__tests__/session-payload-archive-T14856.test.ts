/**
 * T14856: `cleo session archive` moves old ended-session payloads to a JSONL
 * file, keeps every row, and `archive-restore` puts them back exactly.
 *
 * @task T14856
 */

import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { getTableName } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import * as schema from '../../store/tasks-schema.js';
import { checkStoreSize, storeSizeHealthCheck } from '../../system/store-size-check.js';
import { archiveSessionPayloads, restoreSessionPayloads } from '../session-payload-archive.js';

let tempDir: string;

async function makeProject(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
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

function endedSession(index: number, endedAt: string, padding: number): Session {
  return {
    id: `ses_t14856_${String(index).padStart(4, '0')}`,
    name: `seed-${index}`,
    status: 'ended',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: endedAt,
    endedAt,
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
    debriefJson: JSON.stringify({ handoff: { note: `h-${index}` }, padding: 'x'.repeat(padding) }),
  } as Session;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  try {
    const { closeAllDatabases } = await import('../../store/sqlite.js');
    await closeAllDatabases();
  } catch {
    /* ignore */
  }
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

const NOW = new Date('2026-12-13T00:00:00.000Z');
const OLD = 6;
const RECENT = 3;

function native() {
  const db = getNativeTasksDb(tempDir);
  if (!db) throw new Error('no native db');
  return db;
}

function snapshot(): { sessions: unknown[]; entries: unknown[] } {
  const S = getTableName(schema.sessions);
  const H = getTableName(schema.sessionHandoffEntries);
  return {
    sessions: native()
      .prepare(`SELECT id, debrief_json, handoff_json FROM "${S}" ORDER BY id`)
      .all(),
    entries: native().prepare(`SELECT id, session_id, handoff_json FROM "${H}" ORDER BY id`).all(),
  };
}

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  tempDir = await makeProject('cleo-t14856-archive-');
  const accessor = await getTaskAccessor(tempDir);
  for (let i = 0; i < OLD; i++) {
    await accessor.upsertSingleSession(
      endedSession(i, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), 4096),
    );
  }
  for (let i = OLD; i < OLD + RECENT; i++) {
    await accessor.upsertSingleSession(
      endedSession(i, new Date(Date.UTC(2026, 11, 12, 0, i)).toISOString(), 4096),
    );
  }
  const H = getTableName(schema.sessionHandoffEntries);
  const insert = native().prepare(`INSERT INTO "${H}" (session_id, handoff_json) VALUES (?, ?)`);
  for (let i = 0; i < OLD + RECENT; i++) {
    insert.run(
      `ses_t14856_${String(i).padStart(4, '0')}`,
      JSON.stringify({ entry: i, pad: 'y'.repeat(2048) }),
    );
  }
});

describe('archiveSessionPayloads / restoreSessionPayloads (T14856)', () => {
  it('dry run reports old sessions only and writes nothing', async () => {
    const before = snapshot();
    const plan = await archiveSessionPayloads(tempDir, { now: NOW, keepNewest: 0, dryRun: true });
    expect(plan.sessions).toBe(OLD);
    expect(plan.bytes).toBeGreaterThan(OLD * 4096);
    expect(plan.file).toBeNull();
    expect(snapshot()).toEqual(before);
  });

  it('moves payloads to a file, keeps every row, and restores them exactly', async () => {
    const before = snapshot();
    const result = await archiveSessionPayloads(tempDir, { now: NOW, keepNewest: 0 });
    expect(result.sessions).toBe(OLD);
    expect(result.file).toMatch(/^\.cleo\/archive\/session-payloads\/sessions-.*\.jsonl$/);
    expect(result.restoreCommand).toBe(`cleo session archive-restore ${result.file}`);
    const file = join(tempDir, result.file as string);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(OLD);

    const after = snapshot();
    // No row is deleted, and write-once handoff entries are untouched (T1609).
    expect(after.sessions).toHaveLength(before.sessions.length);
    expect(after.entries).toEqual(before.entries);
    const debriefs = after.sessions as { id: string; debrief_json: string | null }[];
    expect(debriefs.filter((s) => s.debrief_json === null)).toHaveLength(OLD);
    // Recent sessions are untouched.
    expect(debriefs.filter((s) => s.debrief_json !== null)).toHaveLength(RECENT);

    // A second archive finds nothing left to move.
    expect(
      (await archiveSessionPayloads(tempDir, { now: NOW, keepNewest: 0, dryRun: true })).sessions,
    ).toBe(0);

    const restored = await restoreSessionPayloads(tempDir, result.file as string);
    expect(restored).toMatchObject({ sessions: OLD });
    expect(snapshot()).toEqual(before);
    // Restoring again changes nothing.
    expect(await restoreSessionPayloads(tempDir, result.file as string)).toMatchObject({
      sessions: 0,
    });
    expect(snapshot()).toEqual(before);
  });

  it('always keeps the newest N ended sessions whole', async () => {
    const plan = await archiveSessionPayloads(tempDir, {
      now: NOW,
      keepNewest: OLD + RECENT - 2,
      dryRun: true,
    });
    expect(plan.sessions).toBe(2);
  });
});

describe('checkStoreSize doctor check (T14856)', () => {
  it('is ok under the default thresholds and reports sizes', async () => {
    const check = await checkStoreSize(tempDir);
    expect(check.check).toBe('store_size');
    expect(check.status).toBe('ok');
    expect(check.details).toMatchObject({
      sessionRows: OLD + RECENT,
      handoffEntryRows: OLD + RECENT,
    });
  });

  it('feeds the default cleo doctor (getSystemHealth) as a store_size check', async () => {
    const health = await storeSizeHealthCheck(tempDir);
    expect(health).toMatchObject({ name: 'store_size', status: 'pass' });
    expect(health.details).toMatchObject({ sessionRows: OLD + RECENT });
  });

  it('warns on a bloated store and offers the reversible archive', async () => {
    const check = await checkStoreSize(tempDir, { fileBytes: 1, sessionPayloadBytes: 1 });
    expect(check.status).toBe('warning');
    expect(check.fix).toContain('cleo session archive');
  });
});
