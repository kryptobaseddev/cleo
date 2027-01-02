/**
 * Tests for core upgrade module.
 * @task T4699
 * @task T4723
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, setConfigValue } from '../config.js';
import type { MbxRunner } from '../orchestrate/agentmbx.js';
import { getCleoHome } from '../paths.js';
import { acquireLock } from '../store/lock.js';
import { checkStorageMigration } from '../system/storage-preflight.js';
import { diagnoseUpgrade, runUpgrade } from '../upgrade.js';

/**
 * runUpgrade writes global state: the CLEO home (cleo.db, templates, skills)
 * and, through initCoreSkills, every detected harness's skills dir. This
 * file gives it its own HOME, CLEO_HOME, XDG and harness roots, so nothing
 * depends on the shared fork sandbox — or on the real dirs, which the
 * vitest.setup.ts write guard refuses (T12688). The root sits under the fork
 * sandbox because the SQLite path guard only allows opens there.
 */
let isolatedRoot: string;

beforeAll(() => {
  isolatedRoot = mkdtempSync(join(process.env['CLEO_HOME'] ?? tmpdir(), 'upgrade-test-'));
});

afterAll(() => {
  rmSync(isolatedRoot, { recursive: true, force: true });
});

beforeEach(() => {
  // Each explicit cwd belongs to its synthetic fixture, not the shared setup project.
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  const home = join(isolatedRoot, 'home');
  const roots: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    CLEO_HOME: join(isolatedRoot, 'cleo'),
    XDG_DATA_HOME: join(isolatedRoot, 'data-home'),
    XDG_CONFIG_HOME: join(isolatedRoot, 'config-home'),
    XDG_CACHE_HOME: join(isolatedRoot, 'cache-home'),
    AGENTS_HOME: join(isolatedRoot, 'agents'),
  };
  for (const [name, dir] of Object.entries(roots)) {
    mkdirSync(dir, { recursive: true });
    vi.stubEnv(name, dir);
  }
  // Harness homes then resolve under the isolated HOME.
  for (const name of [
    'CLAUDE_HOME',
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
    'HERMES_HOME',
    'PI_CODING_AGENT_DIR',
    'PI_HOME',
  ]) {
    vi.stubEnv(name, undefined);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('runUpgrade test isolation (T12688)', () => {
  it("resolves HOME, the CLEO home and the harness dirs inside this file's root", () => {
    const inside = (path: string) => path.startsWith(`${isolatedRoot}${sep}`);
    expect(inside(homedir())).toBe(true);
    expect(inside(getCleoHome())).toBe(true);
    expect(inside(join(homedir(), '.claude', 'skills'))).toBe(true);
    expect(process.env['CLAUDE_HOME']).toBeUndefined();
    expect(process.env['PI_CODING_AGENT_DIR']).toBeUndefined();
  });
});

describe('checkStorageMigration', () => {
  let tmpDir: string;
  let cleoDir: string;

  beforeEach(() => {
    tmpDir = join(
      tmpdir(),
      `cleo-upgrade-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    cleoDir = join(tmpDir, '.cleo');
    mkdirSync(cleoDir, { recursive: true });
  });

  afterEach(() => {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it('detects JSON data with no config (v1→v2 upgrade)', () => {
    writeFileSync(
      join(cleoDir, 'todo.json'),
      JSON.stringify({
        tasks: [{ id: 'T1', title: 'Test', status: 'pending', createdAt: '2026-01-01' }],
        _meta: { schemaVersion: '2.10.0' },
      }),
    );
    writeFileSync(join(cleoDir, 'config.json'), '{}');

    const result = checkStorageMigration(tmpDir);
    expect(result.migrationNeeded).toBe(true);
    expect(result.summary).toContain('SQLite is the only supported storage engine');
    expect(result.fix).toContain('upgrade');
  });

  it('flags migration for legacy explicit JSON engine config (ADR-006)', () => {
    // Per ADR-006, JSON is no longer a valid engine. Even if config says json,
    // migration is needed because the DB doesn't exist.
    writeFileSync(
      join(cleoDir, 'todo.json'),
      JSON.stringify({
        tasks: [{ id: 'T1', title: 'Test', status: 'pending', createdAt: '2026-01-01' }],
        _meta: { schemaVersion: '2.10.0' },
      }),
    );
    writeFileSync(join(cleoDir, 'config.json'), JSON.stringify({ storage: { engine: 'json' } }));

    const result = checkStorageMigration(tmpDir);
    expect(result.migrationNeeded).toBe(true);
    expect(result.currentEngine).toBe('none');
  });

  it('flags broken state: config says sqlite but no DB', () => {
    writeFileSync(
      join(cleoDir, 'todo.json'),
      JSON.stringify({
        tasks: [{ id: 'T1', title: 'Test', status: 'pending', createdAt: '2026-01-01' }],
        _meta: { schemaVersion: '2.10.0' },
      }),
    );
    writeFileSync(join(cleoDir, 'config.json'), JSON.stringify({ storage: { engine: 'sqlite' } }));

    const result = checkStorageMigration(tmpDir);
    expect(result.migrationNeeded).toBe(true);
    expect(result.summary).toContain('no SQLite database');
  });

  it('flags when config says sqlite and DB exists but legacy files exist', () => {
    writeFileSync(
      join(cleoDir, 'todo.json'),
      JSON.stringify({
        tasks: [{ id: 'T1', title: 'Test', status: 'pending', createdAt: '2026-01-01' }],
        _meta: { schemaVersion: '2.10.0' },
      }),
    );
    writeFileSync(join(cleoDir, 'config.json'), JSON.stringify({ storage: { engine: 'sqlite' } }));
    // Create a tiny DB file (simulating post-migration)
    writeFileSync(join(cleoDir, 'tasks.db'), Buffer.alloc(4096));

    const result = checkStorageMigration(tmpDir);
    expect(result.migrationNeeded).toBe(true);
    expect(result.currentEngine).toBe('sqlite');
  });

  it('reports no data for empty project', () => {
    writeFileSync(join(cleoDir, 'config.json'), '{}');

    const result = checkStorageMigration(tmpDir);
    expect(result.migrationNeeded).toBe(false);
    expect(result.summary).toContain('No data found');
  });

  it('ignores legacy tasks.json for stale-file migration checks', () => {
    writeFileSync(join(cleoDir, 'tasks.json'), JSON.stringify({ tasks: [] }));
    writeFileSync(join(cleoDir, 'config.json'), JSON.stringify({ storage: { engine: 'sqlite' } }));
    writeFileSync(join(cleoDir, 'tasks.db'), Buffer.alloc(4096));

    const result = checkStorageMigration(tmpDir);
    expect(result.migrationNeeded).toBe(false);
    expect(result.summary).toContain('SQLite storage active');
  });

  it('counts archive tasks in total', () => {
    writeFileSync(
      join(cleoDir, 'todo.json'),
      JSON.stringify({
        tasks: [],
        _meta: { schemaVersion: '2.10.0' },
      }),
    );
    writeFileSync(
      join(cleoDir, 'todo-archive.json'),
      JSON.stringify({
        tasks: [
          { id: 'T1', title: 'Done', status: 'done' },
          { id: 'T2', title: 'Done2', status: 'done' },
        ],
      }),
    );
    writeFileSync(join(cleoDir, 'config.json'), '{}');

    const result = checkStorageMigration(tmpDir);
    expect(result.migrationNeeded).toBe(true);
    expect(result.details.archiveJsonTaskCount).toBe(2);
    expect(result.summary).toContain('2 task(s)');
  });
});

describe('runUpgrade locking (T4723)', () => {
  let tmpDir: string;
  let cleoDir: string;

  beforeEach(() => {
    tmpDir = join(
      tmpdir(),
      `cleo-upgrade-lock-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    cleoDir = join(tmpDir, '.cleo');
    mkdirSync(cleoDir, { recursive: true });
    // validateProjectRoot requires .git/ sibling (legacy-fallback path).
    mkdirSync(join(tmpDir, '.git'), { recursive: true });
  });

  afterEach(async () => {
    // Close ALL SQLite connections before cleanup — Windows locks open files
    try {
      const { closeAllDatabases } = await import('../store/sqlite.js');
      await closeAllDatabases();
    } catch {
      /* module may not be loaded */
    }
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      await new Promise((r) => setTimeout(r, 200));
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  });

  it('should succeed when no concurrent migration', async () => {
    // Setup: Create valid JSON files that need migration
    writeFileSync(
      join(cleoDir, 'todo.json'),
      JSON.stringify({
        tasks: [
          {
            id: 'T1',
            title: 'Test Task',
            status: 'pending',
            createdAt: '2026-01-01',
            size: 'medium',
          },
        ],
        _meta: { schemaVersion: '2.10.0' },
      }),
    );
    writeFileSync(join(cleoDir, 'config.json'), '{}');
    writeFileSync(join(cleoDir, '.gitignore'), 'tasks.db\ntodo.json\n');

    // Run upgrade with dryRun first to ensure it doesn't crash
    const result = await runUpgrade({ cwd: tmpDir, dryRun: true });

    // Should succeed and detect migration needed
    expect(result.success).toBe(true);
    expect(
      result.actions.some((a) => a.action === 'storage_migration' && a.status === 'preview'),
    ).toBe(true);
  });

  it('registers the system-tier orchestrator once (T15166)', async () => {
    writeFileSync(join(cleoDir, 'config.json'), '{}');
    const record = join(getCleoHome(), 'orchestrator.json');
    rmSync(record, { force: true });
    const registration = (r: Awaited<ReturnType<typeof runUpgrade>>) =>
      r.actions.find((a) => a.action === 'orchestrator_registration');

    const preview = await runUpgrade({ cwd: tmpDir, dryRun: true });
    expect(registration(preview)?.status).toBe('preview');
    expect(existsSync(record)).toBe(false);

    const first = await runUpgrade({ cwd: tmpDir });
    expect(registration(first)?.status).toBe('applied');
    const bytes = readFileSync(record, 'utf8');
    expect(JSON.parse(bytes)).toMatchObject({ name: 'cleo', registeredBy: 'upgrade' });

    const second = await runUpgrade({ cwd: tmpDir });
    expect(registration(second)?.status).toBe('skipped');
    expect(readFileSync(record, 'utf8')).toBe(bytes);
  });

  it.each([
    ['corrupt', '{not json'],
    ['foreign', JSON.stringify({ schemaVersion: 9, owner: 'someone-else' })],
  ])('reports a %s orchestrator record as skipped and still succeeds (T15166)', async (_kind, body) => {
    writeFileSync(join(cleoDir, 'config.json'), '{}');
    const record = join(getCleoHome(), 'orchestrator.json');
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(record, body);

    const result = await runUpgrade({ cwd: tmpDir });
    const step = result.actions.find((a) => a.action === 'orchestrator_registration');
    expect(step?.status).toBe('skipped');
    expect(step?.reason).toContain(record);
    expect(step?.fix).toContain('cleo orchestrator register');
    expect(
      result.actions.some((a) => a.status === 'error' && a.action === 'orchestrator_registration'),
    ).toBe(false);
    expect(result.errors.some((e) => e.includes('orchestrator'))).toBe(false);
    expect(readFileSync(record, 'utf8')).toBe(body);
    rmSync(record, { force: true });
  });

  it('should block concurrent migration when lock is held', async () => {
    // Setup: Create valid JSON files that indicate migration needed
    // When config has no engine specified and no tasks.db exists,
    // preflight returns migrationNeeded: true
    writeFileSync(
      join(cleoDir, 'todo.json'),
      JSON.stringify({
        tasks: [
          {
            id: 'T1',
            title: 'Test Task',
            status: 'pending',
            createdAt: '2026-01-01',
            size: 'medium',
          },
        ],
        _meta: { schemaVersion: '2.10.0' },
      }),
    );
    // Config with no engine specified - should trigger migration
    writeFileSync(join(cleoDir, 'config.json'), '{}');
    writeFileSync(join(cleoDir, '.gitignore'), 'tasks.db\ntodo.json\n');

    // First check preflight to ensure migration is needed
    const preflight = checkStorageMigration(tmpDir);
    expect(preflight.migrationNeeded).toBe(true);

    // Acquire lock on tasks.db path (file doesn't need to exist for locking)
    // This simulates another migration process holding the lock
    const dbPath = join(cleoDir, 'tasks.db');
    const release = await acquireLock(dbPath, { stale: 5000, retries: 0 });

    try {
      // Attempt to run upgrade while lock is held
      const result = await runUpgrade({ cwd: tmpDir, dryRun: false, autoMigrate: true });

      // Should fail with lock error
      expect(result.success).toBe(false);
      expect(result.errors.some((e) => e.includes('Cannot acquire migration lock'))).toBe(true);
      expect(
        result.actions.some((a) => a.action === 'storage_migration' && a.status === 'error'),
      ).toBe(true);
    } finally {
      // Release lock
      await release();
    }
  });

  it('should provide clear error message on lock failure', async () => {
    // Setup: Create valid JSON files that indicate migration needed
    writeFileSync(
      join(cleoDir, 'todo.json'),
      JSON.stringify({
        tasks: [
          {
            id: 'T1',
            title: 'Test Task',
            status: 'pending',
            createdAt: '2026-01-01',
            size: 'medium',
          },
        ],
        _meta: { schemaVersion: '2.10.0' },
      }),
    );
    // Config with no engine specified - should trigger migration
    writeFileSync(join(cleoDir, 'config.json'), '{}');
    writeFileSync(join(cleoDir, '.gitignore'), 'tasks.db\ntodo.json\n');

    // Verify migration is needed
    const preflight = checkStorageMigration(tmpDir);
    expect(preflight.migrationNeeded).toBe(true);

    // Acquire lock on tasks.db path (simulating another migration process)
    const dbPath = join(cleoDir, 'tasks.db');
    const release = await acquireLock(dbPath, { stale: 5000, retries: 0 });

    try {
      const result = await runUpgrade({ cwd: tmpDir, autoMigrate: true });

      // Verify error message content
      const migrationAction = result.actions.find((a) => a.action === 'storage_migration');
      expect(migrationAction).toBeDefined();
      expect(migrationAction?.status).toBe('error');
      expect(migrationAction?.details).toContain('Cannot acquire migration lock');
      expect(migrationAction?.details).toContain('Another migration is currently in progress');
      expect(migrationAction?.fix).toContain('Wait for the other migration to complete');
    } finally {
      await release();
    }
  });

  it('should release lock after migration completes', async () => {
    // Setup: Create valid JSON files
    writeFileSync(
      join(cleoDir, 'todo.json'),
      JSON.stringify({
        tasks: [
          {
            id: 'T1',
            title: 'Test Task',
            status: 'pending',
            createdAt: '2026-01-01',
            size: 'medium',
          },
        ],
        _meta: { schemaVersion: '2.10.0' },
      }),
    );
    writeFileSync(join(cleoDir, 'config.json'), '{}');
    writeFileSync(join(cleoDir, '.gitignore'), 'tasks.db\ntodo.json\n');

    // First upgrade (dry run - no actual migration)
    const result1 = await runUpgrade({ cwd: tmpDir, dryRun: true });
    expect(result1.success).toBe(true);

    // Second upgrade should also succeed (lock released)
    const result2 = await runUpgrade({ cwd: tmpDir, dryRun: true });
    expect(result2.success).toBe(true);
  });
});

describe('runUpgrade structural parity', () => {
  let tmpDir: string;
  let cleoDir: string;

  beforeEach(() => {
    tmpDir = join(
      tmpdir(),
      `cleo-upgrade-structure-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    cleoDir = join(tmpDir, '.cleo');
    mkdirSync(cleoDir, { recursive: true });
    // validateProjectRoot requires .git/ sibling (legacy-fallback path).
    mkdirSync(join(tmpDir, '.git'), { recursive: true });
  });

  afterEach(async () => {
    // Close ALL SQLite connections before cleanup — Windows locks open files
    try {
      const { closeAllDatabases } = await import('../store/sqlite.js');
      await closeAllDatabases();
    } catch {
      /* module may not be loaded */
    }
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      await new Promise((r) => setTimeout(r, 200));
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  });

  it('creates missing config.json during upgrade', async () => {
    // Simulate partially initialized project: structure exists but config missing.
    const result = await runUpgrade({ cwd: tmpDir, dryRun: false });

    expect(existsSync(join(cleoDir, 'config.json'))).toBe(true);
    expect(result.actions.some((a) => a.action === 'config_file' && a.status === 'applied')).toBe(
      true,
    );
  });

  /** Create the project's live store through the store API and return it. */
  async function openLiveStore() {
    const { getDb } = await import('../store/sqlite.js');
    return getDb(tmpDir);
  }

  /** Ids of the tasks the live store holds. */
  async function storeTaskIds(): Promise<string[]> {
    const { tasks } = await import('../store/tasks-schema.js');
    const db = await openLiveStore();
    return (await db.select({ id: tasks.id }).from(tasks)).map((r) => r.id).sort();
  }

  /** Write a legacy todo.json holding the given task ids. */
  function writeLegacyTodo(ids: string[]): void {
    writeFileSync(
      join(cleoDir, 'todo.json'),
      JSON.stringify({
        tasks: ids.map((id) => ({
          id,
          title: `Legacy ${id}`,
          status: 'pending',
          createdAt: '2026-01-01',
          size: 'medium',
        })),
        _meta: { schemaVersion: '2.10.0' },
      }),
    );
  }

  it('recognises a project whose only store is a real cleo.db (T16897)', async () => {
    await openLiveStore();
    expect(existsSync(join(cleoDir, 'cleo.db'))).toBe(true);
    expect(existsSync(join(cleoDir, 'tasks.db'))).toBe(false);

    const result = checkStorageMigration(tmpDir);
    expect(result.currentEngine).toBe('sqlite');
    expect(result.details.tasksDbExists).toBe(true);
    expect(result.details.tasksDbSize).toBeGreaterThan(0);
    expect(result.summary).toContain('SQLite storage active');
    expect(result.summary).not.toContain('No data found');
  });

  it('old task files beside a cleo.db are no pending migration for the pre-flight (T16897)', async () => {
    await openLiveStore();
    writeLegacyTodo(['T1', 'T2']);

    const result = checkStorageMigration(tmpDir);

    expect(result.migrationNeeded).toBe(false);
    expect(result.fix).toBeNull();
    expect(result.summary).toContain('Old task files are kept beside it');
    expect(result.summary).toContain('todo.json (2)');
    expect(result.summary).toContain('legacy_json_files');
  });

  it('refuses the JSON migration when the import into cleo.db is switched off (T16897)', async () => {
    await openLiveStore();
    writeLegacyTodo(['T1', 'T2']);
    const before = readFileSync(join(cleoDir, 'todo.json'), 'utf-8');
    vi.stubEnv('CLEO_DISABLE_EXODUS_ON_OPEN', '1');

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false });

    expect(result.success).toBe(false);
    const refused = result.actions.find((a) => a.action === 'storage_migration');
    expect(refused?.status).toBe('error');
    expect(refused?.details).toContain('hold 2 entries that are not in cleo.db');
    expect(refused?.details).toContain('CLEO_DISABLE_EXODUS_ON_OPEN is set');
    expect(refused?.fix).toContain('Unset CLEO_DISABLE_EXODUS_ON_OPEN');
    // No tasks.db decoy, the old file untouched, the store still empty.
    expect(existsSync(join(cleoDir, 'tasks.db'))).toBe(false);
    expect(readFileSync(join(cleoDir, 'todo.json'), 'utf-8')).toBe(before);
    expect(await storeTaskIds()).toEqual([]);
  });

  it.each([
    ['a marker that seals the store', 'sealed'],
    ['a marker that cannot be read', 'malformed'],
  ])('refuses the JSON migration beside %s, and names the files (T16897)', async (_name, kind) => {
    const { exodusMarkerPath, writeExodusCompleteMarker } = await import(
      '../store/exodus/archive.js'
    );
    await openLiveStore();
    writeLegacyTodo(['T1', 'T2']);
    const before = readFileSync(join(cleoDir, 'todo.json'), 'utf-8');
    if (kind === 'sealed') writeExodusCompleteMarker('project', [], tmpDir);
    else writeFileSync(exodusMarkerPath('project', tmpDir), '{not a marker');

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false });

    expect(result.success).toBe(false);
    const refused = result.actions.find((a) => a.action === 'storage_migration');
    expect(refused?.status).toBe('error');
    expect(refused?.details).toContain('hold 2 entries that are not in cleo.db');
    expect(refused?.details).toContain('cannot be taken over');
    expect(refused?.details).toContain(join(realpathSync(cleoDir), 'todo.json'));
    // No command is named that does not take the files over.
    expect(refused?.fix).toContain('T16888');
    expect(refused?.fix).not.toContain('superseded-store');
    expect(existsSync(join(cleoDir, 'tasks.db'))).toBe(false);
    expect(readFileSync(join(cleoDir, 'todo.json'), 'utf-8')).toBe(before);
  });

  it('with autoMigrate off, entries missing from an empty cleo.db are skipped with a reason (T16897)', async () => {
    await openLiveStore();
    writeLegacyTodo(['T1', 'T2']);

    // What `cleo self-update` runs after an update.
    const result = await runUpgrade({ cwd: tmpDir, dryRun: false, autoMigrate: false });

    const skipped = result.actions.find((a) => a.action === 'storage_migration');
    expect(skipped).toMatchObject({
      status: 'skipped',
      reason: '2 entries in old task files are not in cleo.db (todo.json (2 entries))',
      fix: 'cleo upgrade',
    });
    expect(result.summary?.warnings.some((w) => w.includes('are not in cleo.db'))).toBe(true);
    expect(existsSync(join(cleoDir, 'tasks.db'))).toBe(false);
    expect(existsSync(join(cleoDir, 'todo.json'))).toBe(true);
  });

  it('the health check warns only while the store lacks entries of the old task files (T16897)', async () => {
    const { getSystemDiagnostics } = await import('../system/health.js');
    const { tasks } = await import('../store/tasks-schema.js');
    const db = await openLiveStore();
    db.insert(tasks).values({ id: 'T1', title: 'One', type: 'task' }).run();
    const check = async () =>
      (await getSystemDiagnostics(tmpDir)).checks.find((c) => c.name === 'storage_migration');

    writeLegacyTodo(['T1', 'T2']);
    const lacking = await check();
    expect(lacking?.status).toBe('warn');
    expect(lacking?.details).toContain('1 entries in old task files are not in the store');

    writeLegacyTodo(['T1']);
    expect((await check())?.status).toBe('pass');
  });

  it('an entry without an id stops the import into cleo.db, and the migration says so (T16897)', async () => {
    await openLiveStore();
    writeFileSync(
      join(cleoDir, 'todo.json'),
      JSON.stringify({
        tasks: [
          { id: 'T1', title: 'One', status: 'pending', createdAt: '2026-01-01', size: 'medium' },
          { title: 'No id', status: 'pending', createdAt: '2026-01-01', size: 'medium' },
        ],
        _meta: { schemaVersion: '2.10.0' },
      }),
    );
    const before = readFileSync(join(cleoDir, 'todo.json'), 'utf-8');

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false });

    // Like with like: one entry has an id, and that one is not in cleo.db.
    const migration = result.actions.find((a) => a.action === 'storage_migration');
    expect(migration?.status).toBe('error');
    expect(migration?.details).toContain(join(realpathSync(cleoDir), 'tasks.db'));
    expect(migration?.details).toContain('cleo.db still lacks 1 of 1 entries');
    expect(result.success).toBe(false);
    expect(result.storageMigration?.migrated).toBe(false);
    expect(readFileSync(join(cleoDir, 'todo.json'), 'utf-8')).toBe(before);
  });

  it('migrates archive and session files too, with no false error (T16897)', async () => {
    await openLiveStore();
    writeFileSync(
      join(cleoDir, 'todo.json'),
      JSON.stringify({
        tasks: [
          { id: 'T1', title: 'One', status: 'pending', createdAt: '2026-01-01', size: 'medium' },
        ],
        _meta: { schemaVersion: '2.10.0' },
      }),
    );
    writeFileSync(
      join(cleoDir, 'todo-archive.json'),
      JSON.stringify({
        tasks: [{ id: 'T2', title: 'Old', status: 'done', createdAt: '2026-01-01', size: 'small' }],
      }),
    );
    writeFileSync(
      join(cleoDir, 'sessions.json'),
      JSON.stringify({
        sessions: [
          {
            id: 'session-1',
            name: 'Old session',
            status: 'ended',
            startedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
    );

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false });

    const migration = result.actions.find((a) => a.action === 'storage_migration');
    expect(migration?.details).not.toContain('still lacks');
    expect(migration?.status).toBe('applied');
    expect(result.storageMigration?.migrated).toBe(true);
    expect(await storeTaskIds()).toEqual(['T1', 'T2']);
  });

  it('never deletes legacy JSON beside an empty cleo.db: it migrates it (T16897)', async () => {
    await openLiveStore();
    expect(await storeTaskIds()).toEqual([]);
    writeLegacyTodo(['T1', 'T2']);
    const before = readFileSync(join(cleoDir, 'todo.json'), 'utf-8');

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false });

    expect(readFileSync(join(cleoDir, 'todo.json'), 'utf-8')).toBe(before);
    expect(result.actions.find((a) => a.action === 'storage_migration')).toMatchObject({
      status: 'applied',
    });
    expect(await storeTaskIds()).toEqual(['T1', 'T2']);

    // The next run finds every entry in the store, names the file and still keeps it.
    const again = await runUpgrade({ cwd: tmpDir, dryRun: false });
    expect(again.actions.find((a) => a.action === 'legacy_json_files')?.details).toContain(
      'Old task files, all entry ids present in the store (ids compared, not contents): todo.json (2 entries)',
    );
    expect(readFileSync(join(cleoDir, 'todo.json'), 'utf-8')).toBe(before);
  });

  it('names legacy JSON whose every entry is in the store, and does not delete it (T16897)', async () => {
    const { tasks } = await import('../store/tasks-schema.js');
    const db = await openLiveStore();
    db.insert(tasks)
      .values([
        { id: 'T1', title: 'One', type: 'task' },
        { id: 'T2', title: 'Two', type: 'task' },
        { id: 'T3', title: 'Three', type: 'task' },
      ])
      .run();
    writeLegacyTodo(['T1', 'T2']);
    const before = readFileSync(join(cleoDir, 'todo.json'), 'utf-8');

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false });

    const named = result.actions.find((a) => a.action === 'legacy_json_files');
    expect(named?.status).toBe('skipped');
    expect(named?.details).toBe(
      'Old task files, all entry ids present in the store (ids compared, not contents): todo.json (2 entries). Nothing was deleted.',
    );
    expect(readFileSync(join(cleoDir, 'todo.json'), 'utf-8')).toBe(before);
    expect(existsSync(join(cleoDir, '.backups'))).toBe(false);
    expect(result.actions.some((a) => a.action === 'storage_migration')).toBe(false);
    expect(existsSync(join(cleoDir, 'tasks.db'))).toBe(false);
    expect(await storeTaskIds()).toEqual(['T1', 'T2', 'T3']);
  });

  it('leaves legacy JSON untouched when the store lacks some of its records (T16897)', async () => {
    const { tasks } = await import('../store/tasks-schema.js');
    const db = await openLiveStore();
    db.insert(tasks).values({ id: 'T1', title: 'One', type: 'task' }).run();
    writeLegacyTodo(['T1', 'T2', 'T3']);
    const before = readFileSync(join(cleoDir, 'todo.json'), 'utf-8');

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false });

    expect(readFileSync(join(cleoDir, 'todo.json'), 'utf-8')).toBe(before);
    expect(existsSync(join(cleoDir, '.backups'))).toBe(false);
    expect(existsSync(join(cleoDir, 'tasks.db'))).toBe(false);
    expect(result.actions.some((a) => a.action === 'storage_migration')).toBe(false);
    const kept = result.actions.find((a) => a.action === 'legacy_json_files');
    expect(kept?.status).toBe('skipped');
    expect(kept?.details).toBe(
      'Old task files, maybe never taken over: todo.json (3 entries). 2 of 3 entries are not in the store. Nothing was deleted.',
    );
    expect(result.summary?.warnings.some((w) => w.includes('maybe never taken over'))).toBe(true);
    expect(await storeTaskIds()).toEqual(['T1']);
  });

  it('leaves an empty or corrupt legacy JSON alone beside a cleo.db (T16897)', async () => {
    await openLiveStore();
    writeFileSync(join(cleoDir, 'todo.json'), JSON.stringify({ tasks: [] }));
    writeFileSync(join(cleoDir, 'sessions.json'), '{not json');

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false });

    expect(existsSync(join(cleoDir, 'todo.json'))).toBe(true);
    expect(readFileSync(join(cleoDir, 'sessions.json'), 'utf-8')).toBe('{not json');
    expect(result.actions.some((a) => a.action === 'storage_migration')).toBe(false);
    expect(existsSync(join(cleoDir, '.backups'))).toBe(false);
  });

  it('keeps and names legacy JSON in a project that still has only tasks.db (T16897)', async () => {
    writeFileSync(join(cleoDir, 'tasks.db'), Buffer.alloc(4096));
    writeLegacyTodo(['T1']);

    const result = await runUpgrade({ cwd: tmpDir, dryRun: true });

    expect(existsSync(join(cleoDir, 'todo.json'))).toBe(true);
    expect(result.actions.find((a) => a.action === 'legacy_json_files')?.details).toContain(
      'Old task files, maybe never taken over: todo.json (1 entry)',
    );
  });

  it('gives a done task its last update as completedAt and leaves a cancelled task alone (T16897)', async () => {
    const { tasks } = await import('../store/tasks-schema.js');
    const { runAllRepairs } = await import('../repair.js');
    const db = await openLiveStore();
    db.insert(tasks)
      .values([
        {
          id: 'T1',
          title: 'Done',
          type: 'task',
          status: 'done',
          pipelineStage: 'contribution',
          updatedAt: '2026-03-04T05:06:07.000Z',
        },
        {
          id: 'T2',
          title: 'Cancelled',
          type: 'task',
          status: 'cancelled',
          pipelineStage: 'cancelled',
          cancelledAt: '2026-03-05T00:00:00.000Z',
          updatedAt: '2026-03-05T00:00:00.000Z',
        },
      ])
      .run();

    // A dry run says what each repair would change, and changes nothing.
    const preview = await runAllRepairs(tmpDir, true);
    expect(preview.map((r) => [r.action, r.status])).toEqual([
      ['fix_missing_sizes', 'preview'],
      ['fix_completed_at', 'preview'],
    ]);
    expect(preview[1]?.details).toContain('Would set completedAt for 1 done task(s)');
    expect(existsSync(join(cleoDir, 'backups', 'sqlite'))).toBe(false);

    const repairs = await runAllRepairs(tmpDir, false);

    // The store is backed up before the first repair writes, and the backup is named.
    expect(repairs.map((r) => [r.action, r.status])).toEqual([
      ['repair_snapshot', 'applied'],
      ['fix_missing_sizes', 'applied'],
      ['fix_completed_at', 'applied'],
    ]);
    const backupId = /Backed up the store as (\S+) before/.exec(repairs[0]?.details ?? '')?.[1];
    expect(backupId).toBeDefined();
    // The backup holds the store itself, not only config.json.
    expect(readdirSync(join(cleoDir, 'backups', 'sqlite'))).toContain(`cleo.db.${backupId}`);
    expect(repairs[2]?.details).toContain('Set completedAt for 1 done task(s)');
    const rows = await db
      .select({ id: tasks.id, completedAt: tasks.completedAt })
      .from(tasks)
      .orderBy(tasks.id);
    expect(rows).toEqual([
      { id: 'T1', completedAt: '2026-03-04T05:06:07.000Z' },
      { id: 'T2', completedAt: null },
    ]);

    // Nothing left to repair: no second backup.
    expect((await runAllRepairs(tmpDir, false)).map((r) => r.status)).toEqual([
      'skipped',
      'skipped',
    ]);
  });

  it('writes no repair when the store itself could not be backed up (T16897)', async () => {
    const { tasks } = await import('../store/tasks-schema.js');
    const { runAllRepairs } = await import('../repair.js');
    const db = await openLiveStore();
    const cancelled = { type: 'task', status: 'cancelled', pipelineStage: 'cancelled' } as const;
    db.insert(tasks)
      .values([
        { id: 'T1', title: 'Done', type: 'task', status: 'done', pipelineStage: 'contribution' },
        {
          ...cancelled,
          id: 'T2',
          title: 'Stamped',
          cancelledAt: '2026-03-05T00:00:00.000Z',
          completedAt: '2026-06-01T10:00:00.000Z',
        },
      ])
      .run();
    // config.json is captured, so the backup lists a file; the store copy fails.
    writeFileSync(join(cleoDir, 'config.json'), '{}');
    const { getNativeDb } = await import('../store/sqlite.js');
    const native = getNativeDb(tmpDir);
    if (!native) throw new Error('no native store handle');
    const exec = native.exec.bind(native);
    const snapshot = vi.spyOn(native, 'exec').mockImplementation((sql: string) => {
      if (/VACUUM\s+INTO/i.test(sql)) throw new Error('VACUUM INTO failed');
      return exec(sql);
    });
    const state = async () =>
      db
        .select({ id: tasks.id, size: tasks.size, completedAt: tasks.completedAt })
        .from(tasks)
        .orderBy(tasks.id);
    const before = await state();
    try {
      const repairs = await runAllRepairs(tmpDir, false);
      expect(snapshot).toHaveBeenCalled();
      expect(repairs.map((r) => [r.action, r.status])).toEqual([
        ['repair_snapshot', 'skipped'],
        ['fix_missing_sizes', 'skipped'],
        ['fix_completed_at', 'skipped'],
      ]);
      expect(repairs[0]?.details).toContain('VACUUM INTO failed');
      expect(repairs[0]?.details).toContain('no repair was applied');
      expect(repairs[1]?.reason).toContain('fix_missing_sizes was not applied');
      expect(await state()).toEqual(before);

      // The repair asked for by name fails the run when it cannot back up.
      const result = await runUpgrade({ cwd: tmpDir, dryRun: false, clearFalseCompletedAt: true });
      const cleared = result.actions.find((a) => a.action === 'clear_false_completed_at');
      expect(cleared?.status).toBe('error');
      expect(cleared?.details).toContain('VACUUM INTO failed');
      expect(result.success).toBe(false);
      expect(
        result.summary?.warnings.some((w) => w.includes('fix_completed_at was not applied')),
      ).toBe(true);
      expect(await state()).toEqual(before);
    } finally {
      snapshot.mockRestore();
    }
  });

  it('showing the sequence changes no file; the upgrade renames the legacy files once (T16897)', async () => {
    const { checkSequence, showSequence } = await import('../sequence/index.js');
    await openLiveStore();
    const legacy = JSON.stringify({ counter: 41, lastId: 'T041', checksum: 'legacy' });
    writeFileSync(join(cleoDir, '.sequence.json'), legacy);
    writeFileSync(join(cleoDir, '.sequence'), legacy);
    const listing = () =>
      readdirSync(cleoDir)
        .filter((f) => f.startsWith('.sequence'))
        .sort();

    // A command that shows or checks reports the legacy counter and leaves the files alone.
    expect((await showSequence(tmpDir)).counter).toBe(41);
    await checkSequence(tmpDir);
    expect(listing()).toEqual(['.sequence', '.sequence.json']);
    expect(readFileSync(join(cleoDir, '.sequence.json'), 'utf-8')).toBe(legacy);
    expect(readFileSync(join(cleoDir, '.sequence'), 'utf-8')).toBe(legacy);

    // The upgrade is the step that takes them over: renamed, same bytes, nothing deleted.
    const first = await runUpgrade({ cwd: tmpDir, dryRun: false });
    expect(first.actions.find((a) => a.action === 'sequence_migration')).toMatchObject({
      status: 'applied',
      details: 'Migrated legacy sequence state to SQLite (counter=41).',
    });
    expect(listing()).toEqual(['.sequence.json.migrated', '.sequence.migrated']);
    expect(readFileSync(join(cleoDir, '.sequence.json.migrated'), 'utf-8')).toBe(legacy);
    expect((await showSequence(tmpDir)).counter).toBe(41);

    // Once: the next run has nothing to migrate, and the counter is not raised again.
    const second = await runUpgrade({ cwd: tmpDir, dryRun: false });
    expect(second.actions.some((a) => a.action === 'sequence_migration')).toBe(false);
    expect((await showSequence(tmpDir)).counter).toBe(41);
  });

  it('a left-over tasks.db beside a live cleo.db changes nothing: only cleo.db is read and repaired (T16897)', async () => {
    const { tasks } = await import('../store/tasks-schema.js');
    const db = await openLiveStore();
    db.insert(tasks).values({ id: 'T1', title: 'No size', type: 'task' }).run();
    const stale = Buffer.from('a left-over tasks.db that nothing may read or write'.repeat(64));
    writeFileSync(join(cleoDir, 'tasks.db'), stale);

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false });

    expect(result.success).toBe(true);
    expect(readFileSync(join(cleoDir, 'tasks.db')).equals(stale)).toBe(true);
    expect(readdirSync(cleoDir).filter((f) => f.startsWith('tasks.db'))).toEqual(['tasks.db']);
    expect(result.actions.some((a) => a.action === 'storage_migration')).toBe(false);
    expect(result.actions.find((a) => a.action === 'storage_preflight')?.details).toContain(
      'SQLite storage active',
    );
    // The repair ran on cleo.db.
    expect(result.actions.find((a) => a.action === 'fix_missing_sizes')?.status).toBe('applied');
    expect(await db.select({ id: tasks.id, size: tasks.size }).from(tasks)).toEqual([
      { id: 'T1', size: 'medium' },
    ]);
    const check = checkStorageMigration(tmpDir);
    expect(check.details.tasksDbSize).not.toBe(stale.length);
  });

  it('a repair that throws after the backup fails the run and keeps the backup in the result (T16897)', async () => {
    const { tasks } = await import('../store/tasks-schema.js');
    const { getNativeDb } = await import('../store/sqlite.js');
    const db = await openLiveStore();
    db.insert(tasks)
      .values({
        id: 'T1',
        title: 'Done',
        type: 'task',
        status: 'done',
        pipelineStage: 'contribution',
      })
      .run();
    // The size repair writes; the completion-time write after it is refused by the store.
    getNativeDb(tmpDir)?.exec(
      "CREATE TRIGGER test_refuse_completed_at BEFORE UPDATE OF completed_at ON tasks_tasks BEGIN SELECT RAISE(ABORT, 'store is busy'); END",
    );

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false });

    expect(result.success).toBe(false);
    const byAction = new Map(result.actions.map((a) => [a.action, a]));
    const backupId = /Backed up the store as (\S+) before/.exec(
      byAction.get('repair_snapshot')?.details ?? '',
    )?.[1];
    expect(readdirSync(join(cleoDir, 'backups', 'sqlite'))).toContain(`cleo.db.${backupId}`);
    expect(byAction.get('fix_missing_sizes')?.status).toBe('applied');
    expect(byAction.get('fix_completed_at')?.status).toBe('error');
    expect(byAction.get('fix_completed_at')?.details).toContain('store is busy');
    expect(byAction.get('fix_completed_at')?.details).toContain(backupId);
    expect(result.errors.some((e) => e.includes('fix_completed_at failed'))).toBe(true);
  });

  it('the backup taken before a repair rotates no older backup out (T16897)', async () => {
    const { tasks } = await import('../store/tasks-schema.js');
    const { createBackup } = await import('../system/backup.js');
    const { runAllRepairs } = await import('../repair.js');
    const db = await openLiveStore();
    db.insert(tasks).values({ id: 'T1', title: 'One', type: 'task', size: 'small' }).run();
    // Fill the rotating window: plain snapshots rotate among themselves.
    for (let i = 0; i < 10; i++) await createBackup(tmpDir);
    const stored = () =>
      readdirSync(join(cleoDir, 'backups', 'sqlite')).filter((f) => f.startsWith('cleo.db.'));
    const older = stored();
    expect(older.length).toBeGreaterThan(1);

    db.insert(tasks).values({ id: 'T2', title: 'No size', type: 'task' }).run();
    const repairs = await runAllRepairs(tmpDir, false);

    expect(repairs[0]).toMatchObject({ action: 'repair_snapshot', status: 'applied' });
    // Every backup that was there is still there, and the new one beside them.
    expect(older.filter((file) => !stored().includes(file))).toEqual([]);
    expect(stored()).toHaveLength(older.length + 1);
  });

  it('--clear-false-completed-at without any task store is an error that names it (T16897)', async () => {
    const result = await runUpgrade({ cwd: tmpDir, dryRun: true, clearFalseCompletedAt: true });

    expect(result.success).toBe(false);
    expect(result.actions.find((a) => a.action === 'clear_false_completed_at')).toMatchObject({
      status: 'error',
      details: `--clear-false-completed-at found no task store in ${realpathSync(cleoDir)}, so nothing could be cleared`,
    });
  });

  it('clears a completion time stamped on a cancelled task only when asked, with a receipt (T16897)', async () => {
    const { tasks } = await import('../store/tasks-schema.js');
    const db = await openLiveStore();
    const cancelled = { type: 'task', status: 'cancelled', pipelineStage: 'cancelled' } as const;
    db.insert(tasks)
      .values([
        // Stamped by the old repair: after the cancellation, two sharing one instant.
        {
          ...cancelled,
          id: 'T1',
          title: 'Stamped',
          size: 'small',
          cancelledAt: '2026-03-05T00:00:00.000Z',
          completedAt: '2026-06-01T10:00:00.000Z',
        },
        {
          ...cancelled,
          id: 'T2',
          title: 'Stamped too',
          size: 'small',
          cancelledAt: '2026-04-01T00:00:00.000Z',
          completedAt: '2026-06-01T10:00:00.000Z',
        },
        // Completed, then cancelled: a true completion time.
        {
          ...cancelled,
          id: 'T3',
          title: 'Done first',
          size: 'small',
          cancelledAt: '2026-03-05T00:00:00.000Z',
          completedAt: '2026-03-01T00:00:00.000Z',
        },
        // No cancellation time: cannot be judged.
        {
          ...cancelled,
          id: 'T4',
          title: 'Undated',
          size: 'small',
          completedAt: '2026-06-01T10:00:00.000Z',
        },
        // A date without a time, and a time that cannot be read (the schema
        // only demands a leading YYYY-MM-DD): not comparable.
        {
          ...cancelled,
          id: 'T5',
          title: 'Date only',
          size: 'small',
          cancelledAt: '2026-03-05',
          completedAt: '2026-06-01T10:00:00.000Z',
        },
        {
          ...cancelled,
          id: 'T6',
          title: 'Unreadable',
          size: 'small',
          cancelledAt: '2026-13-45T99:99:99',
          completedAt: '2026-06-01T10:00:00.000Z',
        },
      ])
      .run();
    const completedAt = async () =>
      (
        await db
          .select({ id: tasks.id, completedAt: tasks.completedAt })
          .from(tasks)
          .orderBy(tasks.id)
      ).map((r) => r.completedAt);
    const untouched = await completedAt();

    // An ordinary upgrade never runs it.
    const ordinary = await runUpgrade({ cwd: tmpDir, dryRun: false });
    expect(ordinary.actions.some((a) => a.action === 'clear_false_completed_at')).toBe(false);
    expect(await completedAt()).toEqual(untouched);

    const preview = await runUpgrade({ cwd: tmpDir, dryRun: true, clearFalseCompletedAt: true });
    expect(preview.actions.find((a) => a.action === 'clear_false_completed_at')).toMatchObject({
      status: 'preview',
      details:
        'Would clear completedAt on 2 cancelled task(s) with a completion time later than their cancellation (1 distinct time(s)); 4 cancelled task(s) with a completion time left alone',
    });
    expect(await completedAt()).toEqual(untouched);

    const applied = await runUpgrade({ cwd: tmpDir, dryRun: false, clearFalseCompletedAt: true });
    const receipt = applied.actions.find((a) => a.action === 'clear_false_completed_at');
    expect(receipt?.status).toBe('applied');
    expect(receipt?.details).toContain('Cleared completedAt on 2 cancelled task(s)');
    const backupId = /Backed up the store as (\S+) before/.exec(receipt?.details ?? '')?.[1];
    expect(readdirSync(join(cleoDir, 'backups', 'sqlite'))).toContain(`cleo.db.${backupId}`);
    // The backup is kept from rotation, and the receipt lists each task with the time it held.
    const { listSystemBackups } = await import('../system/backup.js');
    const kept = listSystemBackups(tmpDir).find((b) => b.backupId === backupId);
    expect(JSON.stringify(kept)).toContain('before clear-false-completed-at');
    expect(receipt?.receipt).toEqual([
      { id: 'T1', completedAt: '2026-06-01T10:00:00.000Z' },
      { id: 'T2', completedAt: '2026-06-01T10:00:00.000Z' },
    ]);
    expect(await completedAt()).toEqual([
      null,
      null,
      '2026-03-01T00:00:00.000Z',
      '2026-06-01T10:00:00.000Z',
      '2026-06-01T10:00:00.000Z',
      '2026-06-01T10:00:00.000Z',
    ]);
  });

  it('diagnoses a project whose only store is cleo.db (T16897)', async () => {
    await runUpgrade({ cwd: tmpDir, dryRun: false });
    expect(existsSync(join(cleoDir, 'tasks.db'))).toBe(false);

    const result = await diagnoseUpgrade({ cwd: tmpDir });

    const byCheck = new Map(result.findings.map((f) => [f.check, f]));
    expect(byCheck.has('tasks.db')).toBe(false);
    expect(byCheck.get('tasks.db.columns')?.status).toBe('ok');
    expect(byCheck.get('tasks.db.journal')?.status).toBe('ok');
    expect(byCheck.get('tasks.db.integrity')?.status).toBe('ok');
    expect(byCheck.get('brain.db.tables')?.status).toBe('ok');
    expect(byCheck.get('brain.db.schema_columns')?.status).toBe('ok');
    expect(byCheck.get('signaldock.db')?.status).toBe('ok');
    expect(byCheck.get('conduit.db')?.status).toBe('ok');
    expect(result.findings.filter((f) => f.status === 'error')).toEqual([]);
    expect(result.success).toBe(true);
  });

  // Root reads every directory, so the condition cannot be made there.
  it.skipIf(process.getuid?.() === 0)(
    'a .cleo that cannot be read is an error that names it, never a global-only run (T16902)',
    async () => {
      const locked = join(realpathSync(tmpDir), '..', `cleo-upgrade-locked-${Date.now()}`);
      mkdirSync(join(locked, '.cleo'), { recursive: true });
      mkdirSync(join(locked, '.git'), { recursive: true });
      chmodSync(join(locked, '.cleo'), 0o000);
      const steps: string[] = [];
      try {
        const result = await runUpgrade({
          cwd: locked,
          dryRun: false,
          globalWhenNoProject: true,
          onStep: (step) => steps.push(`${step.scope}:${step.phase}`),
        });
        expect(result.scope).toBe('project');
        expect(result.success).toBe(false);
        expect(result.actions).toHaveLength(1);
        expect(result.actions[0]?.status).toBe('error');
        expect(result.actions[0]?.details).toContain(join(locked, '.cleo'));
        expect(result.actions[0]?.details).toContain('cannot be read (EACCES)');
        expect(steps).toEqual(['project:storage']);
      } finally {
        chmodSync(join(locked, '.cleo'), 0o755);
        rmSync(locked, { recursive: true, force: true });
      }
    },
  );

  it('outside a project, a flag that needs a project is refused by name (T16902)', async () => {
    const outside = join(tmpDir, '..', `cleo-upgrade-outside-${Date.now()}`);
    mkdirSync(outside, { recursive: true });
    const steps: string[] = [];
    try {
      const result = await runUpgrade({
        cwd: outside,
        dryRun: false,
        globalWhenNoProject: true,
        projectOnlyFlags: ['--name'],
        onStep: (step) => steps.push(`${step.scope}:${step.phase}`),
      });
      expect(result.success).toBe(false);
      expect(result.actions).toHaveLength(1);
      expect(result.actions[0]?.details).toBe(
        `--name needs a CLEO project, and none was found in ${realpathSync(outside)} or above it`,
      );
      // Nothing ran: no global step either.
      expect(steps).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('runs the structural repairs in a project whose only store is cleo.db (T16897)', async () => {
    // The first run creates the live store; it never creates the tasks.db decoy.
    await runUpgrade({ cwd: tmpDir, dryRun: false });
    expect(existsSync(join(cleoDir, 'cleo.db'))).toBe(true);
    expect(existsSync(join(cleoDir, 'tasks.db'))).toBe(false);

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false });

    const preflight = result.actions.find((a) => a.action === 'storage_preflight');
    expect(preflight?.details).toContain('SQLite storage active');
    expect(preflight?.details).not.toContain('No data found');
    const repairs = result.actions.map((a) => a.action);
    expect(repairs).toContain('fix_missing_sizes');
    expect(repairs).toContain('fix_completed_at');
    expect(result.scope).toBe('project');
  });

  it('outside every project it upgrades the global data alone and says so (T16902)', async () => {
    const outside = join(tmpDir, '..', `cleo-upgrade-outside-${Date.now()}`);
    mkdirSync(outside, { recursive: true });
    const steps: string[] = [];
    try {
      const result = await runUpgrade({
        cwd: outside,
        dryRun: false,
        globalWhenNoProject: true,
        onStep: (step) => steps.push(`${step.scope}:${step.phase}`),
      });

      expect(result.scope).toBe('global');
      expect(result.success).toBe(true);
      expect(result.errors).toEqual([]);
      expect(steps).toEqual(['global:global']);
      const notice = result.actions.find((a) => a.action === 'project_upgrade');
      expect(notice?.status).toBe('skipped');
      expect(notice?.details).toContain(`No CLEO project found in ${realpathSync(outside)}`);
      expect(notice?.fix).toContain('cd into a CLEO project');
      const ran = result.actions.map((a) => a.action);
      expect(ran).toContain('orchestrator_registration');
      expect(ran).toContain('global_schemas');
      expect(ran).toContain('ensure_signaldock_db');
      // No project step ran, and nothing was created where the run started.
      expect(ran).not.toContain('storage_preflight');
      expect(ran).not.toContain('gitignore_integrity');
      expect(existsSync(join(outside, '.cleo'))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('a caller that names a project still fails outside one, at the first step (T16902)', async () => {
    const outside = join(tmpDir, '..', `cleo-upgrade-outside-${Date.now()}`);
    mkdirSync(outside, { recursive: true });
    const steps: string[] = [];
    try {
      const result = await runUpgrade({
        cwd: outside,
        dryRun: false,
        onStep: (step) => steps.push(`${step.scope}:${step.phase}`),
      });

      expect(result.success).toBe(false);
      expect(result.actions).toEqual([
        expect.objectContaining({ action: 'storage_preflight', status: 'error' }),
      ]);
      expect(steps).toEqual(['project:storage']);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('reports the steps of a project run in the order they start (T16902)', async () => {
    const steps: string[] = [];
    await runUpgrade({
      cwd: tmpDir,
      dryRun: true,
      onStep: (step) => steps.push(`${step.scope}:${step.phase}`),
    });
    expect(steps).toEqual(['project:storage', 'project:repairs', 'project:maintenance']);
  });

  it('repairs legacy sibling defaults only with the explicit migration option and reports the backup', async () => {
    const path = join(cleoDir, 'config.json');
    writeFileSync(path, JSON.stringify({ hierarchy: { maxDepth: 3, maxSiblings: 0 } }));
    const options = { cwd: tmpDir, migrateHierarchyDefaults: true };
    const preview = await runUpgrade({ ...options, dryRun: true });
    expect(preview.actions).toContainEqual(
      expect.objectContaining({
        action: 'hierarchy_defaults',
        status: 'preview',
        details: expect.stringContaining('hierarchy.maxSiblings'),
      }),
    );
    expect(preview.fileChanges).toEqual([]);
    expect(JSON.parse(readFileSync(path, 'utf8')).hierarchy.maxSiblings).toBe(0);
    const repaired = await runUpgrade(options);
    expect(repaired.actions).toContainEqual(
      expect.objectContaining({
        action: 'hierarchy_defaults',
        status: 'applied',
        details: expect.stringContaining('Previous config backed up'),
      }),
    );
    expect(repaired.fileChanges).toContainEqual(
      expect.objectContaining({ path, backupPath: expect.any(String) }),
    );
    await setConfigValue('hierarchy.enforcementProfile', 'human-cognitive', tmpDir);
    expect((await loadConfig(tmpDir)).hierarchy).toMatchObject({
      maxSiblings: 7,
      maxActiveSiblings: 3,
    });
  });

  it('preserves explicit unlimited caps during an ordinary upgrade', async () => {
    writeFileSync(
      join(cleoDir, 'config.json'),
      JSON.stringify({
        hierarchy: { enforcementProfile: 'human-cognitive', maxSiblings: 0, maxActiveSiblings: 0 },
      }),
    );
    const result = await runUpgrade({ cwd: tmpDir });
    expect(result.actions.some((action) => action.action === 'hierarchy_defaults')).toBe(false);
    expect((await loadConfig(tmpDir)).hierarchy).toMatchObject({
      maxSiblings: 0,
      maxActiveSiblings: 0,
    });
  });

  it('records the lead mailbox for an already-initialized project (T14448)', async () => {
    // An initialized project: `cleo init` refuses here, so `cleo upgrade`
    // records the mailbox instead. The fake runner stands in for agentmbx.
    writeFileSync(
      join(cleoDir, 'config.json'),
      JSON.stringify({ orchestrate: { leadWorker: { v1: true } } }),
    );
    let probes = 0;
    const runner: MbxRunner = async (args) => {
      if (args[0] === '--version') {
        probes += 1;
        return { missing: false, exitCode: 0, stdout: '0.5.58', stderr: '' };
      }
      return { missing: false, exitCode: 2, stdout: '', stderr: 'unknown command\n' };
    };

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false, agentMbxRunner: runner });
    expect(result.success).toBe(true);
    const action = result.actions.find((a) => a.action === 'lead_mailbox');
    expect(action?.status).toBe('applied');
    expect(action?.details).toMatch(/Recorded lead mailbox: .+-lead$/);
    const config = JSON.parse(readFileSync(join(cleoDir, 'config.json'), 'utf-8'));
    expect(config.orchestrate.leadMailbox.name).toMatch(/-lead$/);
    expect(typeof config.orchestrate.leadMailbox.projectId).toBe('string');

    // Idempotent: the existing record is kept and agentmbx is not probed again.
    const probesAfterFirst = probes;
    const again = await runUpgrade({ cwd: tmpDir, dryRun: false, agentMbxRunner: runner });
    expect(again.actions.some((a) => a.action === 'lead_mailbox')).toBe(false);
    expect(probes).toBe(probesAfterFirst);
  });

  it('with orchestrate.leadWorker.v1 off, upgrade records no lead mailbox and never probes agentmbx', async () => {
    writeFileSync(
      join(cleoDir, 'config.json'),
      JSON.stringify({ orchestrate: { leadWorker: { v1: false } } }),
    );
    let probes = 0;
    const runner: MbxRunner = async (args) => {
      if (args[0] === '--version') {
        probes += 1;
        return { missing: false, exitCode: 0, stdout: '0.5.58', stderr: '' };
      }
      return { missing: false, exitCode: 2, stdout: '', stderr: 'unknown command\n' };
    };

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false, agentMbxRunner: runner });
    expect(result.success).toBe(true);
    expect(result.actions.some((a) => a.action === 'lead_mailbox')).toBe(false);
    expect(probes).toBe(0);
  });

  it('without agentmbx, upgrade surfaces the skipped warning naming `cleo upgrade` (T14448)', async () => {
    writeFileSync(
      join(cleoDir, 'config.json'),
      JSON.stringify({ orchestrate: { leadWorker: { v1: true } } }),
    );
    const absent: MbxRunner = async () => ({
      missing: true,
      exitCode: null,
      stdout: '',
      stderr: '',
    });

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false, agentMbxRunner: absent });
    const action = result.actions.find((a) => a.action === 'lead_mailbox');
    expect(action?.status).toBe('skipped');
    expect(action?.details).toContain('`cleo upgrade`');
    expect(
      JSON.parse(readFileSync(join(cleoDir, 'config.json'), 'utf-8')).orchestrate.leadMailbox,
    ).toBeUndefined();
  });

  it('a lead-mailbox failure surfaces as an error action, not a swallowed success (T14448)', async () => {
    writeFileSync(
      join(cleoDir, 'config.json'),
      JSON.stringify({ orchestrate: { leadWorker: { v1: true } } }),
    );
    const throwing: MbxRunner = async () => {
      throw new Error('mbx exploded');
    };

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false, agentMbxRunner: throwing });
    const action = result.actions.find((a) => a.action === 'lead_mailbox');
    expect(action?.status).toBe('error');
    expect(action?.details).toContain('mbx exploded');
  });

  it('an unreadable config file surfaces as a lead-mailbox error action too (T14448)', async () => {
    writeFileSync(join(cleoDir, 'config.json'), '{not json');
    const runner: MbxRunner = async (args) => {
      if (args[0] === '--version')
        return { missing: false, exitCode: 0, stdout: '0.5.58', stderr: '' };
      return { missing: false, exitCode: 2, stdout: '', stderr: 'unknown command\n' };
    };

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false, agentMbxRunner: runner });
    const action = result.actions.find((a) => a.action === 'lead_mailbox');
    expect(action?.status).toBe('error');
    expect(action?.details).toContain('Lead mailbox:');
  });

  it('installs the heavy-command hook as its own step and reports a blocked provider (T13124)', async () => {
    mkdirSync(join(tmpDir, '.claude'));
    // Codex's hooks are user-global (T14999): a CODEX_HOME that is a file blocks them.
    writeFileSync(join(tmpDir, '.codex'), '');
    vi.stubEnv('CODEX_HOME', join(tmpDir, '.codex'));
    const preview = await runUpgrade({ cwd: tmpDir, dryRun: true });
    expect(
      preview.actions.some(
        (a) =>
          a.action === 'heavy_command_hook' &&
          a.status === 'preview' &&
          a.details.includes('(claude-code, missing)'),
      ),
    ).toBe(true);
    expect(existsSync(join(tmpDir, '.claude', 'settings.local.json'))).toBe(false);

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false });
    const hook = result.actions.filter((a) => a.action === 'heavy_command_hook');
    expect(hook.find((a) => a.details.includes('(claude-code): installed'))?.status).toBe(
      'applied',
    );
    const codex = hook.find((a) => a.details.includes('(codex): blocked'));
    expect(codex?.status).toBe('skipped');
    expect(codex?.reason).toMatch(/\.codex exists but is not a directory/);
    expect(codex?.fix).toMatch(/remove or rename/);
    expect(readFileSync(join(tmpDir, '.claude', 'settings.local.json'), 'utf-8')).toContain(
      'cleo hook heavy-command',
    );
    // Idempotent: a second upgrade writes nothing more for the hook.
    const again = await runUpgrade({ cwd: tmpDir, dryRun: false });
    expect(
      again.actions.some((a) => a.action === 'heavy_command_hook' && a.status === 'applied'),
    ).toBe(false);
  });

  it('does not treat tasks.json as stale cleanup target', async () => {
    writeFileSync(join(cleoDir, 'tasks.db'), Buffer.alloc(4096));
    writeFileSync(join(cleoDir, 'tasks.json'), JSON.stringify({ tasks: [] }));

    const result = await runUpgrade({ cwd: tmpDir, dryRun: true });

    expect(result.success).toBe(true);
    expect(result.actions.some((a) => a.action === 'legacy_json_files')).toBe(false);
    expect(existsSync(join(cleoDir, 'tasks.json'))).toBe(true);
  });

  it('detects migration from archive data without todo.json', async () => {
    writeFileSync(
      join(cleoDir, 'todo-archive.json'),
      JSON.stringify({
        tasks: [{ id: 'T2', title: 'Archived Task', status: 'done' }],
      }),
    );
    writeFileSync(join(cleoDir, 'config.json'), '{}');

    const result = await runUpgrade({ cwd: tmpDir, dryRun: true });

    expect(result.success).toBe(true);
    expect(
      result.actions.some((a) => a.action === 'storage_migration' && a.status === 'preview'),
    ).toBe(true);
  });

  it('detects migration from sessions data without todo.json', async () => {
    writeFileSync(
      join(cleoDir, 'sessions.json'),
      JSON.stringify({
        sessions: [{ id: 'S1', startedAt: '2026-01-01T00:00:00.000Z' }],
      }),
    );
    writeFileSync(join(cleoDir, 'config.json'), '{}');

    const result = await runUpgrade({ cwd: tmpDir, dryRun: true });

    expect(result.success).toBe(true);
    expect(
      result.actions.some((a) => a.action === 'storage_migration' && a.status === 'preview'),
    ).toBe(true);
  });
});

describe('runUpgrade storage migration from a linked worktree (T12708)', () => {
  let tmpDir: string;

  /** A committed scratch repo at `<tmpDir>/main` with a linked worktree at `<tmpDir>/wt`. */
  function repoWithWorktree(): { main: string; wt: string } {
    const main = join(tmpDir, 'main');
    const wt = join(tmpDir, 'wt');
    mkdirSync(main, { recursive: true });
    const git = (...args: string[]): void => {
      execFileSync(
        'git',
        [
          '-c',
          'user.email=t@example.com',
          '-c',
          'user.name=t',
          '-c',
          'commit.gpgsign=false',
          ...args,
        ],
        { cwd: main, stdio: 'ignore' },
      );
    };
    git('init', '-q', '-b', 'main');
    writeFileSync(join(main, 'README'), 'x');
    git('add', 'README');
    git('commit', '-qm', 'init', '--no-verify');
    git('worktree', 'add', '-q', wt);
    return { main, wt };
  }

  /** Legacy JSON data that needs the storage migration. */
  function seedLegacyJson(cleoDir: string): void {
    mkdirSync(cleoDir, { recursive: true });
    writeFileSync(
      join(cleoDir, 'todo.json'),
      JSON.stringify({
        tasks: [
          {
            id: 'T1',
            title: 'Test Task',
            status: 'pending',
            createdAt: '2026-01-01',
            size: 'medium',
          },
        ],
        _meta: { schemaVersion: '2.10.0' },
      }),
    );
    writeFileSync(join(cleoDir, 'config.json'), '{}');
    writeFileSync(join(cleoDir, '.gitignore'), 'tasks.db\ntodo.json\n');
  }

  beforeEach(() => {
    tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-upgrade-t12708-')));
  });

  afterEach(async () => {
    try {
      const { closeAllDatabases } = await import('../store/sqlite.js');
      await closeAllDatabases();
    } catch {
      /* module may not be loaded */
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('migrates the OWNER store and audits the run', async () => {
    const { main, wt } = repoWithWorktree();
    const cleoDir = join(main, '.cleo');
    seedLegacyJson(cleoDir);
    writeFileSync(join(cleoDir, 'project-info.json'), JSON.stringify({ projectId: 'proj-up' }));

    const result = await runUpgrade({ cwd: wt, dryRun: false, autoMigrate: true });
    const migration = result.actions.find((a) => a.action === 'storage_migration');
    expect(migration?.status, JSON.stringify(migration)).toBe('applied');
    expect(existsSync(join(wt, '.cleo', 'tasks.db'))).toBe(false);
    const audit = readFileSync(join(cleoDir, 'audit', 'owner-store-rewrite.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    // The storage migration, then the exodus first-open fill of the new
    // consolidated store from the migrated tasks.db: both audited.
    expect(audit.map((row) => row['operation'])).toEqual(['storage migration', 'exodus migration']);
    expect(audit[0]).toMatchObject({ trigger: 'open-time', worktree: wt });
  });

  it('refuses a worktree-resident store', async () => {
    const { wt } = repoWithWorktree(); // the owner is not a CLEO project
    seedLegacyJson(join(wt, '.cleo'));

    const result = await runUpgrade({ cwd: wt, dryRun: false, autoMigrate: true });
    expect(result.success).toBe(false);
    const migration = result.actions.find((a) => a.action === 'storage_migration');
    expect(migration?.status).toBe('error');
    expect(migration?.details).toMatch(
      /^E_WT_STORE_REWRITE_REFUSED: storage migration run from git worktree/,
    );
    expect(existsSync(join(wt, '.cleo', 'tasks.db'))).toBe(false);
  });
});

describe('runUpgrade gives legacy docs their identity (T14288)', () => {
  let tmpDir: string;
  let cleoDir: string;

  beforeEach(() => {
    tmpDir = join(
      tmpdir(),
      `cleo-upgrade-docs-identity-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    cleoDir = join(tmpDir, '.cleo');
    mkdirSync(cleoDir, { recursive: true });
    mkdirSync(join(tmpDir, '.git'), { recursive: true });
  });

  afterEach(async () => {
    const { closeAllDatabases } = await import('../store/sqlite.js');
    await closeAllDatabases();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('an unmigrated doc resolves as legacy with a warning; after upgrade it resolves by uid without one', async () => {
    const { getDb } = await import('../store/sqlite.js');
    const { docsAttachments } = await import('../store/tasks-schema.js');
    const { drainWarnings } = await import('../output.js');
    const { resolveDocRef } = await import('../docs/slug-rename.js');

    const body = Buffer.from('# Legacy research\n\nwritten before doc identity.\n');
    const hash = createHash('sha256').update(body).digest('hex');
    const blob = join(cleoDir, 'blobs', 'blobs', hash);
    mkdirSync(dirname(blob), { recursive: true });
    writeFileSync(blob, body);
    const db = await getDb(tmpDir);
    await db
      .insert(docsAttachments)
      .values({
        id: 'att-legacy-research',
        sha256: hash,
        attachmentJson: JSON.stringify({ kind: 'blob', mime: 'text/markdown', sha256: hash }),
        slug: 'legacy-research',
        createdAt: '2026-09-01T00:00:00.000Z',
      })
      .run();

    drainWarnings();
    const before = await resolveDocRef(tmpDir, 'legacy-research');
    expect(before?.identity).toBe('legacy');
    expect(drainWarnings()?.map((w) => w.code)).toContain('W_DOC_NOT_MIGRATED');

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false });
    expect(
      result.actions.find((a) => a.action === 'docs_migrate')?.status,
      JSON.stringify(result.actions.filter((a) => a.action === 'docs_migrate')),
    ).toBe('applied');

    drainWarnings();
    const after = await resolveDocRef(tmpDir, 'legacy-research');
    expect(after?.identity).toBe('uid');
    expect(after?.sha256).toBe(hash);
    expect(after?.headVersionUid).toBeTruthy();
    expect(drainWarnings()?.map((w) => w.code) ?? []).not.toContain('W_DOC_NOT_MIGRATED');

    // A second upgrade has nothing to migrate: no action, no snapshot.
    const again = await runUpgrade({ cwd: tmpDir, dryRun: false });
    expect(again.actions.some((a) => a.action === 'docs_migrate')).toBe(false);
  });

  it('with a change journal it migrates; when the migration halts, returned texts are still repaired (T16739)', async () => {
    const { getDb, getNativeDb } = await import('../store/sqlite.js');
    const { setCaptureEnabled } = await import('../store/sync/capture.js');
    const { createAttachmentStore } = await import('../store/attachment-store.js');
    const { updateDocBySlug } = await import('../docs/docs-update.js');
    const { findReturnedDocs } = await import('../docs/returned-row.js');
    await getDb(tmpDir);

    const put = (slug: string, body: string) => {
      const bytes = Buffer.from(body, 'utf-8');
      return createAttachmentStore().put(
        bytes,
        { kind: 'blob', storageKey: '', mime: 'text/markdown', size: bytes.byteLength },
        'task',
        'T1',
        'test',
        tmpDir,
        { slug, type: 'plan' },
      );
    };
    // A doc that went from A to B and back to A, as v2026.12.30 left it.
    const a = (await put('returned-plan', '# Plan\n\ntext A\n')).id;
    const updated = await updateDocBySlug(tmpDir, {
      slug: 'returned-plan',
      content: '# Plan\n\ntext B\n',
    });
    if (!updated.ok) throw new Error(JSON.stringify(updated));
    const b = updated.result.attachmentId;
    await updateDocBySlug(tmpDir, { slug: 'returned-plan', content: '# Plan\n\ntext A\n' });
    const db = getNativeDb(tmpDir);
    if (!db) throw new Error('expected a native handle');
    db.prepare('UPDATE docs_attachments SET slug = NULL WHERE id = ?').run(a);
    db.prepare("UPDATE docs_attachments SET slug = 'returned-plan' WHERE id = ?").run(b);
    expect(await findReturnedDocs(tmpDir)).toHaveLength(1);
    // A doc that waits for its identity, whose text is gone.
    db.prepare(
      `INSERT INTO docs_attachments (id, sha256, attachment_json, slug, created_at)
       VALUES ('att-waiting', ?, ?, 'waiting-doc', '2026-09-01T00:00:00.000Z')`,
    ).run('f'.repeat(64), JSON.stringify({ kind: 'local-file', path: '/nonexistent-gone/a.md' }));
    setCaptureEnabled(db, 'project', true, {
      schemaRoot: join(import.meta.dirname, '../../migrations/sync-journal'),
    });
    db.exec(
      `CREATE TRIGGER stop_docs_migration BEFORE INSERT ON conduit_doc_migration_ledger
       BEGIN SELECT RAISE(ABORT, 'stopped by the test'); END`,
    );

    const docsActions = async () =>
      (await runUpgrade({ cwd: tmpDir, dryRun: false })).actions.filter((x) =>
        x.action.startsWith('docs_'),
      );
    const halted = await docsActions();
    expect(halted).toContainEqual(
      expect.objectContaining({ action: 'docs_migrate', status: 'error' }),
    );
    expect(halted).toContainEqual(
      expect.objectContaining({ action: 'docs_returned_text', status: 'applied' }),
    );
    expect(await findReturnedDocs(tmpDir)).toEqual([]);

    getNativeDb(tmpDir)?.exec('DROP TRIGGER stop_docs_migration');
    expect(await docsActions()).toContainEqual(
      expect.objectContaining({ action: 'docs_migrate', status: 'applied' }),
    );
  });
});

// T14655: `cleo upgrade` passes the CANT parser, so a seed that no longer
// parses is refreshed when provably unedited and reported when edited.
describe('runUpgrade refreshes unparseable unedited agent seeds (T14655)', () => {
  const AGENT = 'project-code-worker';
  const OLD_SEED = `---
kind: agent
version: 1
---

agent ${AGENT}:
  role: worker
  parent: cleo-prime
  description: "Seed in the retired syntax."
  prompt: "Old prompt."
  skills: ["ct-cleo"]
# legacy-syntax
`;
  /** Stand-in for the CLI's real parser: only the fixture's old syntax fails. */
  const cantParses = async (path: string): Promise<boolean> =>
    !readFileSync(path, 'utf8').includes('# legacy-syntax');
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-upgrade-t14655-')));
    mkdirSync(join(tmpDir, '.cleo'), { recursive: true });
    mkdirSync(join(tmpDir, '.git'), { recursive: true });
  });

  afterEach(async () => {
    const { closeAllDatabases } = await import('../store/sqlite.js');
    await closeAllDatabases();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Install the old seed as `cleo init` would, recording its seed digest. */
  async function installOldSeed(): Promise<string> {
    const { installAgentFromCant } = await import('../store/agent-install.js');
    const store = await import('../store/agent-registry-store.js');
    store._resetGlobalAgentRegistryDb_TESTING_ONLY();
    await store.ensureGlobalAgentRegistryDb();
    const db = store.getGlobalAgentRegistryNativeDb();
    if (!db) throw new Error('no agent registry handle');
    const src = join(tmpDir, 'old', `${AGENT}.cant`);
    mkdirSync(dirname(src), { recursive: true });
    writeFileSync(src, OLD_SEED);
    return installAgentFromCant(db, {
      cantSource: src,
      targetTier: 'project',
      installedFrom: 'seed',
      projectRoot: tmpDir,
      force: true,
      packagedSeed: true,
    }).cantPath;
  }

  it('refreshes an unedited seed from its packaged template and keeps a backup', async () => {
    const { resolveAgentTemplates } = await import('../agents/resolveAgentTemplates.js');
    const template = join(resolveAgentTemplates() ?? '', `${AGENT}.cant`);
    const cantPath = await installOldSeed();

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false, cantParses });
    const sync = result.actions.find((a) => a.action === 'agent_registry_sync');
    expect(sync?.details, JSON.stringify(sync)).toMatch(/repaired: [^;]*D-007/);
    expect(readFileSync(cantPath, 'utf8')).toBe(readFileSync(template, 'utf8'));
    const backups = readdirSync(dirname(cantPath)).filter((f) =>
      f.startsWith(`${AGENT}.cant.bak-`),
    );
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dirname(cantPath), backups[0] ?? ''), 'utf8')).toBe(OLD_SEED);
    expect(result.actions.some((a) => a.action === 'agent_cant_parse')).toBe(false);
  });

  it('reports an edited unparseable seed with the fix command and never overwrites it', async () => {
    const { resolveAgentTemplates } = await import('../agents/resolveAgentTemplates.js');
    const template = join(resolveAgentTemplates() ?? '', `${AGENT}.cant`);
    const cantPath = await installOldSeed();
    const edited = `${OLD_SEED}# user edit\n`;
    writeFileSync(cantPath, edited);

    const result = await runUpgrade({ cwd: tmpDir, dryRun: false, cantParses });
    const report = result.actions.find(
      (a) => a.action === 'agent_cant_parse' && a.details.includes(`project:${AGENT}`),
    );
    expect(report, JSON.stringify(result.actions)).toBeDefined();
    expect(report?.fix).toBe(`cleo agent install ${template} --force`);
    expect(readFileSync(cantPath, 'utf8')).toBe(edited);
  });
});
