/**
 * T15803 — Defer unnecessary global scope opens on steady-state CLI starts via
 * DB+WAL-fingerprint-validated project encounter stamps.
 *
 * Proves:
 * - Repeat `recordProjectEncounter` after clean teardown returns `'current'`
 *   without constructing a `DatabaseSync` handle on `home/.cleo/cleo.db`.
 * - `markOpened: false` (e.g. `doctor`) does not suppress a subsequent
 *   `markOpened: true` refresh when `last_opened_at` is unset or stale.
 * - Any DB mutation, project move, TTL expiry, or in-process mutation before
 *   teardown invalidates the stamp and falls back to the authoritative DB check.
 * - Candidate / secondary checkouts never write a `'current'` stamp.
 *
 * @task T15803
 */

import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { _resetDeviceIdCacheForTests } from '../../llm/stable-device-id.js';
import {
  getCleoDirAbsolute,
  getCleoHome,
  PROJECT_ENCOUNTER_STAMPS_DIR,
  recordProjectEncounter,
} from '../../paths.js';
import { awaitBackgroundOps } from '../../store/background-ops.js';
import { _setDatabaseSyncCtorForTest } from '../../store/dual-scope-db.js';
import { getNexusRegistryDb, resetNexusDbState } from '../../store/nexus-sqlite.js';
import { projectRegistry } from '../../store/schema/nexus-schema.js';
import { closeAllDatabases } from '../../store/sqlite.js';

let testDir: string;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  testDir = realpathSync(await mkdtemp(join(tmpdir(), 'cleo-encounter-stamp-T15803-')));
  saved['CLEO_HOME'] = process.env['CLEO_HOME'];
  saved['CLEO_ROOT'] = process.env['CLEO_ROOT'];
  saved['CLEO_PROJECT_ROOT'] = process.env['CLEO_PROJECT_ROOT'];
  saved['CLEO_DIR'] = process.env['CLEO_DIR'];
  delete process.env['CLEO_ROOT'];
  delete process.env['CLEO_PROJECT_ROOT'];
  delete process.env['CLEO_DIR'];
  process.env['CLEO_HOME'] = join(testDir, 'cleo-home');
  mkdirSync(process.env['CLEO_HOME'], { recursive: true });
  _resetDeviceIdCacheForTests();
});

afterEach(async () => {
  _setDatabaseSyncCtorForTest(undefined);
  await awaitBackgroundOps();
  await closeAllDatabases();
  resetNexusDbState();
  _resetDeviceIdCacheForTests();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
});

/** Create a minimal project checkout with an immutable id. */
function makeProject(root: string, projectId: string, remote?: string): string {
  mkdirSync(join(root, '.cleo'), { recursive: true });
  if (remote) {
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: root, stdio: 'ignore' });
  } else {
    mkdirSync(join(root, '.git'), { recursive: true });
  }
  writeFileSync(join(root, '.cleo', 'project-info.json'), JSON.stringify({ projectId }));
  return root;
}

/** Count `DatabaseSync` opens via the dual-scope chokepoint test seam. */
function installOpenCounter(): string[] {
  const opened: string[] = [];
  class CountingDatabaseSync extends DatabaseSync {
    constructor(location: string, options?: ConstructorParameters<typeof DatabaseSync>[1]) {
      opened.push(location);
      super(location, options);
    }
  }
  _setDatabaseSyncCtorForTest(CountingDatabaseSync);
  return opened;
}

/** Return every encounter stamp file under the current `CLEO_HOME`. */
function listStampFiles(): string[] {
  const dir = join(getCleoHome(), PROJECT_ENCOUNTER_STAMPS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => join(dir, f));
}

describe('recordProjectEncounter stamp fast path (T15803)', () => {
  it('skips opening home/.cleo/cleo.db on repeat encounter after clean teardown', async () => {
    const root = makeProject(join(testDir, 'proj'), 'stamp-fast-T15803');
    expect(await recordProjectEncounter(root, { markOpened: true })).toBe('recorded');
    // Simulate CLI exit: closes and checkpoints home/.cleo/cleo.db, refreshing stamp.
    await closeAllDatabases();
    resetNexusDbState();

    expect(listStampFiles()).toHaveLength(1);

    // Simulate a second CLI process: zero DatabaseSync opens on the global store,
    // even when a command subsequently calls `getCleoDirAbsolute` (legacy encounter hook).
    const opened = installOpenCounter();
    expect(await recordProjectEncounter(root, { markOpened: true })).toBe('current');
    expect(getCleoDirAbsolute(root)).toBe(join(root, '.cleo'));
    await awaitBackgroundOps();
    expect(opened).toEqual([]);
  });

  it('requires last_opened_at freshness when markOpened transitions false -> true', async () => {
    const root = makeProject(join(testDir, 'proj-doctor'), 'stamp-doctor-T15803');
    // First encounter without markOpened (e.g. `cleo doctor`): last_opened_at stays null.
    expect(await recordProjectEncounter(root, { markOpened: false })).toBe('recorded');
    await closeAllDatabases();
    resetNexusDbState();

    // Another markOpened: false call hits the stamp without opening the DB.
    const openedDoctor = installOpenCounter();
    expect(await recordProjectEncounter(root, { markOpened: false })).toBe('current');
    expect(openedDoctor).toEqual([]);

    // Real CLI command (`markOpened: true`) MUST miss the stamp, open the DB, and write last_opened_at.
    const openedReal = installOpenCounter();
    expect(await recordProjectEncounter(root, { markOpened: true })).toBe('current');
    expect(openedReal).toHaveLength(1);
    const db = await getNexusRegistryDb(getCleoHome());
    const row = db
      .select({ lastOpenedAt: projectRegistry.lastOpenedAt })
      .from(projectRegistry)
      .where(eq(projectRegistry.projectId, 'stamp-doctor-T15803'))
      .get();
    expect(row?.lastOpenedAt).not.toBeNull();
    await closeAllDatabases();
    resetNexusDbState();

    // Subsequent markOpened: true call now hits the refreshed stamp with zero DB opens.
    const openedNext = installOpenCounter();
    expect(await recordProjectEncounter(root, { markOpened: true })).toBe('current');
    expect(openedNext).toEqual([]);
  });

  it('invalidates the stamp on external DB mutation, expiry, or project move', async () => {
    const before = makeProject(
      join(testDir, 'before-move'),
      'stamp-inval-T15803',
      'https://example.invalid/stamp.git',
    );
    expect(await recordProjectEncounter(before, { markOpened: true })).toBe('recorded');
    await closeAllDatabases();
    resetNexusDbState();

    // 1. External mutation to home/.cleo/cleo.db invalidates the DB fingerprint.
    const raw = new DatabaseSync(join(getCleoHome(), 'cleo.db'));
    raw
      .prepare(
        "UPDATE nexus_project_registry SET last_opened_at = '2000-01-01T00:00:00.000Z' WHERE project_id = ?",
      )
      .run('stamp-inval-T15803');
    raw.close();

    const openedAfterMutation = installOpenCounter();
    expect(await recordProjectEncounter(before, { markOpened: true })).toBe('current');
    expect(openedAfterMutation).toHaveLength(1);
    const dbAfter = await getNexusRegistryDb(getCleoHome());
    const refreshedRow = dbAfter
      .select({ lastOpenedAt: projectRegistry.lastOpenedAt })
      .from(projectRegistry)
      .where(eq(projectRegistry.projectId, 'stamp-inval-T15803'))
      .get();
    expect(refreshedRow?.lastOpenedAt).not.toBe('2000-01-01T00:00:00.000Z');
    await closeAllDatabases();
    resetNexusDbState();

    // 2. Expiry past TTL forces a DB check.
    const stamps = listStampFiles();
    expect(stamps).toHaveLength(1);
    const stampFile = stamps[0] ?? '';
    const stalePayload = JSON.parse(readFileSync(stampFile, 'utf-8')) as Record<string, unknown>;
    stalePayload['verifiedAt'] = Date.now() - 120_000;
    stalePayload['openedAt'] = Date.now() - 120_000;
    writeFileSync(stampFile, JSON.stringify(stalePayload));

    const openedAfterExpiry = installOpenCounter();
    expect(await recordProjectEncounter(before, { markOpened: true })).toBe('current');
    expect(openedAfterExpiry).toHaveLength(1);
    await closeAllDatabases();
    resetNexusDbState();

    // 3. Project move changes the checkout key -> misses stamp and re-points registry.
    const after = join(testDir, 'after-move');
    renameSync(before, after);
    const openedAfterMove = installOpenCounter();
    expect(await recordProjectEncounter(after, { markOpened: true })).toBe('recorded');
    expect(openedAfterMove).toHaveLength(1);
  });

  it('deletes the stamp at teardown when the command itself mutates the global store', async () => {
    const root = makeProject(join(testDir, 'proj-unreg'), 'stamp-unreg-T15803');
    expect(await recordProjectEncounter(root, { markOpened: true })).toBe('recorded');
    expect(listStampFiles()).toHaveLength(1);

    // Mutate the global store on the open handle before teardown (like `nexus unregister`).
    const db = await getNexusRegistryDb(getCleoHome());
    db.delete(projectRegistry).where(eq(projectRegistry.projectId, 'stamp-unreg-T15803')).run();
    await closeAllDatabases();
    resetNexusDbState();

    // Teardown detected total_changes() increased and removed the stamp instead of refreshing it.
    expect(listStampFiles()).toHaveLength(0);
    expect(await recordProjectEncounter(root, { markOpened: true })).toBe('recorded');
  });

  it('never stamps an unconfirmed candidate checkout as current', async () => {
    const first = makeProject(join(testDir, 'first'), 'stamp-cand-T15803');
    expect(await recordProjectEncounter(first, { markOpened: true })).toBe('recorded');
    const second = join(testDir, 'second');
    cpSync(first, second, { recursive: true });
    expect(await recordProjectEncounter(second, { markOpened: true })).toBe('recorded');
    await closeAllDatabases();
    resetNexusDbState();

    // Candidate checkout must still re-enter the DB path and return 'recorded'.
    const opened = installOpenCounter();
    expect(await recordProjectEncounter(second, { markOpened: true })).toBe('recorded');
    expect(opened).toHaveLength(1);
  });
});
