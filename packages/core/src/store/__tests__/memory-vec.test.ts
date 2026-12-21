/**
 * Tests for sqlite-vec extension loading and vec0 virtual table in brain.db.
 *
 * Verifies that the sqlite-vec extension loads successfully and that
 * the brain_embeddings vec0 virtual table is created and functional.
 *
 * @epic T5149
 * @task T5157
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Check if sqlite-vec native extension is available in this environment. */
function isSqliteVecAvailable(): boolean {
  try {
    const _require = createRequire(import.meta.url);
    _require('sqlite-vec');
    return true;
  } catch {
    return false;
  }
}

let tempDir: string;
let cleoDir: string;

describe.skipIf(!isSqliteVecAvailable())('brain.db sqlite-vec integration', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-brain-vec-'));
    cleoDir = join(tempDir, '.cleo');
    process.env['CLEO_DIR'] = cleoDir;
  });

  afterEach(async () => {
    const { closeBrainDb } = await import('../memory-sqlite.js');
    closeBrainDb();
    delete process.env['CLEO_DIR'];
    await rm(tempDir, { recursive: true, force: true });
  });

  it('loads sqlite-vec extension successfully', async () => {
    const {
      getBrainDb,
      isBrainVecLoaded,
      closeBrainDb: close,
    } = await import('../memory-sqlite.js');
    close();

    await getBrainDb();
    expect(isBrainVecLoaded()).toBe(true);
  });

  it('creates brain_embeddings vec0 virtual table', async () => {
    const {
      getBrainDb,
      getBrainNativeDb,
      closeBrainDb: close,
    } = await import('../memory-sqlite.js');
    close();

    await getBrainDb();
    const nativeDb = getBrainNativeDb();
    expect(nativeDb).toBeTruthy();

    // vec0 virtual tables appear in sqlite_master as type='table'
    const result = nativeDb!
      .prepare("SELECT name, type FROM sqlite_master WHERE name = 'brain_embeddings'")
      .get() as { name: string; type: string } | undefined;

    expect(result).toBeTruthy();
    expect(result!.name).toBe('brain_embeddings');
  });

  it('vec_version() returns a version string', async () => {
    const {
      getBrainDb,
      getBrainNativeDb,
      closeBrainDb: close,
    } = await import('../memory-sqlite.js');
    close();

    await getBrainDb();
    const nativeDb = getBrainNativeDb();
    expect(nativeDb).toBeTruthy();

    const result = nativeDb!.prepare('SELECT vec_version()').get() as Record<string, string>;
    const version = Object.values(result)[0];
    expect(version).toMatch(/^v?\d+\.\d+/);
  });

  it('can insert and query vectors in brain_embeddings', async () => {
    const {
      getBrainDb,
      getBrainNativeDb,
      closeBrainDb: close,
    } = await import('../memory-sqlite.js');
    close();

    await getBrainDb();
    const nativeDb = getBrainNativeDb();
    expect(nativeDb).toBeTruthy();

    // Insert a test vector (384 dimensions, all zeros except first few)
    const dims = 384;
    const vec = new Float32Array(dims);
    vec[0] = 1.0;
    vec[1] = 0.5;
    vec[2] = 0.25;

    nativeDb!
      .prepare("INSERT INTO brain_embeddings (id, embedding, model) VALUES (?, ?, 'test-model')")
      .run('test-obs-1', Buffer.from(vec.buffer));

    // Query: check we can read it back
    const rows = nativeDb!
      .prepare('SELECT id FROM brain_embeddings WHERE id = ?')
      .all('test-obs-1') as Array<{ id: string }>;

    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe('test-obs-1');
  });

  it('isBrainVecLoaded returns false after closeBrainDb', async () => {
    const {
      getBrainDb,
      isBrainVecLoaded,
      closeBrainDb: close,
    } = await import('../memory-sqlite.js');
    close();

    await getBrainDb();
    expect(isBrainVecLoaded()).toBe(true);

    close();
    expect(isBrainVecLoaded()).toBe(false);
  });
});

describe.skipIf(!isSqliteVecAvailable())('vec0 table init and the write lock (T13740)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cleo-vec-lock-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function openVec(file: string) {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const db = new DatabaseSync(file, { allowExtension: true });
    createRequire(import.meta.url)('sqlite-vec').load(db);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 0');
    return db;
  }

  it('a tagged table takes no write lock, so init succeeds while another writer holds one', async () => {
    const { initializeBrainVec } = await import('../memory-sqlite.js');
    const file = join(dir, 'cleo.db');
    const a = openVec(file);
    const b = openVec(file);
    try {
      initializeBrainVec(a);
      b.exec('BEGIN IMMEDIATE');
      expect(() => initializeBrainVec(a)).not.toThrow();
      b.exec('ROLLBACK');
    } finally {
      a.close();
      b.close();
    }
  });

  it('an untagged table is rebuilt under the lock', async () => {
    const { initializeBrainVec } = await import('../memory-sqlite.js');
    const a = openVec(join(dir, 'cleo.db'));
    try {
      a.exec(
        'CREATE VIRTUAL TABLE brain_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[384])',
      );
      initializeBrainVec(a);
      const cols = a.prepare('PRAGMA table_info(brain_embeddings)').all() as Array<{
        name: string;
      }>;
      expect(cols.map((c) => c.name)).toEqual(['id', 'embedding', 'model']);
      expect(a.isTransaction).toBe(false);
    } finally {
      a.close();
    }
  });
});

describe('extension-loading capability fallback (T15378)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cleo-omit-ext-'));
    process.env['CLEO_DIR'] = join(dir, '.cleo');
  });
  afterEach(async () => {
    const { closeBrainDb } = await import('../memory-sqlite.js');
    const { closeDb } = await import('../sqlite.js');
    const { _setDatabaseSyncCtorForTest } = await import('../dual-scope-db.js');
    const { setWorktreeBuildGuardForTests } = await import('../worktree-build-guard.js');
    closeBrainDb();
    closeDb();
    _setDatabaseSyncCtorForTest(undefined);
    setWorktreeBuildGuardForTests(null);
    delete process.env['CLEO_DIR'];
    await rm(dir, { recursive: true, force: true });
  });

  it('a SQLite without extension loading reopens plain once, remembers it, and brain reports vecLoaded:false', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const asks: boolean[] = [];
    const guarded = new Set<object>();
    // Simulates Bun's macOS system SQLite (built with SQLITE_OMIT_LOAD_EXTENSION).
    class OmitLoadExtension extends DatabaseSync {
      constructor(path: string, options?: { allowExtension?: boolean }) {
        asks.push(options?.allowExtension === true);
        if (options?.allowExtension) {
          throw new Error('the loaded SQLite library was built with SQLITE_OMIT_LOAD_EXTENSION.');
        }
        super(path, options ?? {});
      }
      override setAuthorizer(...args: Parameters<DatabaseSync['setAuthorizer']>): void {
        guarded.add(this);
        super.setAuthorizer(...args);
      }
    }
    const { _setDatabaseSyncCtorForTest } = await import('../dual-scope-db.js');
    _setDatabaseSyncCtorForTest(OmitLoadExtension);
    // T12687: act as a worktree build (whose worktree holds the store), so the
    // schema-write guard installs its authorizer on every writable open.
    const { setWorktreeBuildGuardForTests } = await import('../worktree-build-guard.js');
    setWorktreeBuildGuardForTests({ provenance: { linkedWorktree: dir } });

    const { getBrainDb, getBrainNativeDb, isBrainVecLoaded } = await import('../memory-sqlite.js');
    await getBrainDb();
    expect(asks).toEqual([true, false]);
    expect(getBrainNativeDb()?.isOpen).toBe(true);
    // The reopened plain handle carries the schema-write guard.
    expect(guarded.has(getBrainNativeDb() as object)).toBe(true);
    expect(isBrainVecLoaded()).toBe(false);

    // The memory search's vector status names the reason.
    const { searchSimilarWithStatus, SQLITE_WITHOUT_EXTENSIONS_REASON } = await import(
      '../../memory/brain-similarity.js'
    );
    expect(SQLITE_WITHOUT_EXTENSIONS_REASON).toBe('SQLite built without extension loading');
    expect(await searchSimilarWithStatus('worktree', dir, 5)).toEqual({
      results: [],
      unavailable: SQLITE_WITHOUT_EXTENSIONS_REASON,
    });

    // The refusal is cached: a reopen goes straight to a plain handle.
    const { closeDb, getDb } = await import('../sqlite.js');
    closeDb();
    await getDb();
    expect(asks).toEqual([true, false, false]);
  });

  it('a restore marker that appears during the open blocks it before any pragma or guard runs (T13258)', async () => {
    const { existsSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { hostname } = await import('node:os');
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const { RESTORE_MARKER_SUFFIX } = await import('../restore-marker.js');
    vi.stubEnv('CLEO_RESTORE_WAIT_MS', '50');
    const store = join(dir, '.cleo', 'cleo.db');
    mkdirSync(join(dir, '.cleo'), { recursive: true });
    const calls: string[] = [];
    let opens = 0;
    // The restore (another live process) takes the marker while this open is in flight.
    class RacedOpen extends DatabaseSync {
      constructor(path: string, options?: { allowExtension?: boolean }) {
        super(path, options ?? {});
        opens++;
        writeFileSync(
          path + RESTORE_MARKER_SUFFIX,
          JSON.stringify({
            pid: process.ppid,
            host: hostname(),
            startedAt: new Date().toISOString(),
            kind: 'restore',
          }),
        );
      }
      override exec(sql: string): void {
        calls.push(`exec:${sql}`);
        super.exec(sql);
      }
      override prepare(sql: string) {
        calls.push(`prepare:${sql}`);
        return super.prepare(sql);
      }
      override setAuthorizer(...args: Parameters<DatabaseSync['setAuthorizer']>): void {
        calls.push('setAuthorizer');
        super.setAuthorizer(...args);
      }
    }
    const { _setDatabaseSyncCtorForTest } = await import('../dual-scope-db.js');
    _setDatabaseSyncCtorForTest(RacedOpen);
    const { setWorktreeBuildGuardForTests } = await import('../worktree-build-guard.js');
    setWorktreeBuildGuardForTests({ provenance: { linkedWorktree: dir } });

    const { getDb } = await import('../sqlite.js');
    await expect(getDb()).rejects.toThrow(/E_STORE_RESTORING/);
    expect(opens).toBe(1);
    // No pragma, no schema read and no guard ran on the handle the re-check closed.
    expect(calls).toEqual([]);
    expect(existsSync(`${store}-wal`)).toBe(false);
    expect(existsSync(`${store}-shm`)).toBe(false);
    vi.unstubAllEnvs();
  });

  it('rethrows any other open error instead of falling back to a plain handle', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const asks: boolean[] = [];
    class FailingOpen extends DatabaseSync {
      constructor(path: string, options?: { allowExtension?: boolean }) {
        asks.push(options?.allowExtension === true);
        if (options?.allowExtension) throw new Error('SQLITE_CANTOPEN: simulated open failure');
        super(path, options ?? {});
      }
    }
    const { _setDatabaseSyncCtorForTest, sqliteExtensionLoadingUnsupported } = await import(
      '../dual-scope-db.js'
    );
    _setDatabaseSyncCtorForTest(FailingOpen);

    const { getDb } = await import('../sqlite.js');
    await expect(getDb()).rejects.toThrow('SQLITE_CANTOPEN: simulated open failure');
    expect(asks.length).toBeGreaterThan(0);
    expect(asks.every((ask) => ask)).toBe(true);
    expect(sqliteExtensionLoadingUnsupported()).toBe(false);
  });

  it('a corrupt store takes the corruption path, never the plain-handle fallback', async () => {
    const { writeFile, mkdir } = await import('node:fs/promises');
    const { _setDatabaseSyncCtorForTest, sqliteExtensionLoadingUnsupported } = await import(
      '../dual-scope-db.js'
    );
    _setDatabaseSyncCtorForTest(undefined);
    await mkdir(join(dir, '.cleo'), { recursive: true });
    await writeFile(join(dir, '.cleo', 'cleo.db'), 'this is not a sqlite database'.repeat(200));

    // node:sqlite opens a non-database file and fails at the first read; the
    // chokepoint's own corruption handling owns that, so the refusal stays unset
    // and the handle still permits extension loading.
    const { getDb, getNativeDb } = await import('../sqlite.js');
    await getDb().catch(() => undefined);
    expect(sqliteExtensionLoadingUnsupported()).toBe(false);
    const native = getNativeDb();
    if (native) expect(() => native.enableLoadExtension(true)).not.toThrow();
  });
});
