/**
 * The newest backup that holds the tasks outlives every rotation while the newer
 * ones hold none, or far fewer (T16817), whoever deletes: the count cap, the byte
 * cap, the session-end retention, `admin cleanup backups` and the legacy prune.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pruneLegacyBackups } from '../../doctor/legacy-backups.js';
import { createBackup, createGlobalBackup, listSystemBackups } from '../../system/backup.js';
import { cleanupSystem } from '../../system/cleanup.js';
import { enforceBackupByteCap, formatBackupTimestamp, rotateBackupDir } from '../backup-sidecar.js';
import { getDualScopeNativeDb, openDualScopeDb } from '../dual-scope-db.js';
import { getNativeTasksDb, resetDbState } from '../sqlite.js';
import { vacuumIntoBackup } from '../sqlite-backup.js';
import { createTestDb, seedTasks, type TestDbEnv } from './test-db-helper.js';

const DAY = 86_400_000;
const NOW = Date.now();

describe('rotation of made-up backups', () => {
  let root: string;
  let dir: string;

  beforeEach(() => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    root = mkdtempSync(join(tmpdir(), 'cleo-last-content-'));
    dir = join(root, '.cleo', 'backups', 'sqlite');
    mkdirSync(dir, { recursive: true });
    vi.stubEnv('CLEO_HOME', join(root, 'home'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function store(path: string, tasks: number): void {
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE tasks_tasks(id INTEGER)');
    for (let i = 0; i < tasks; i++) db.exec(`INSERT INTO tasks_tasks VALUES (${i})`);
    db.close();
  }
  /** A backup of `tasks` tasks, made `age` days ago; without a count in its record, as older versions wrote it. */
  function backup(age: number, tasks: number, type = 'snapshot', recorded?: object): string {
    const at = new Date(NOW - age * DAY);
    const backupId = `${type}-${formatBackupTimestamp(at)}`;
    store(join(dir, `cleo.db.${backupId}`), tasks);
    writeFileSync(
      join(dir, `${backupId}.meta.json`),
      JSON.stringify({
        backupId,
        type,
        timestamp: at.toISOString(),
        files: ['cleo.db'],
        ...recorded,
      }),
    );
    return backupId;
  }
  const left = (type = 'snapshot') =>
    readdirSync(dir)
      .filter((name) => name.startsWith(`cleo.db.${type}-`))
      .map((name) => name.slice('cleo.db.'.length))
      .sort();

  it('keeps one backup more, the newest with tasks, until they are back', () => {
    backup(30, 3);
    const good = backup(20, 4);
    const empty = [9, 8, 7, 6].map((age) => backup(age, 0));
    rotateBackupDir(dir, 3, 'snapshot');
    expect(left()).toEqual([good, ...empty.slice(1)]);

    const back = backup(5, 2);
    rotateBackupDir(dir, 3, 'snapshot');
    expect(left()).toEqual([...empty.slice(2), back]);
  });

  it('takes less than half of four or more for a loss, and any smaller drop for none', () => {
    for (const [had, has, kept] of [
      [60, 29, true],
      [60, 30, false],
      [19, 9, true],
      [19, 10, false],
      [4, 1, true],
      [3, 1, false],
      [1, 0, true],
    ] as const) {
      for (const name of readdirSync(dir)) rmSync(join(dir, name));
      const good = backup(20, had);
      for (const age of [3, 2, 1]) backup(age, has);
      rotateBackupDir(dir, 2, 'snapshot');
      expect(left().includes(good), `${had} to ${has}`).toBe(kept);
      expect(left()).toHaveLength(kept ? 3 : 2);
    }
  });

  it('keeps nineteen lost tasks when one new task and some more backups follow, and lose it again', () => {
    const good = backup(20, 19);
    for (const age of [9, 8]) backup(age, 0);
    for (const age of [7, 6, 5]) backup(age, 1);
    rotateBackupDir(dir, 2, 'snapshot');
    expect(left()[0]).toBe(good);
    expect(left()).toHaveLength(3);
    for (const age of [3, 2, 1]) backup(age, 0);
    rotateBackupDir(dir, 2, 'snapshot');
    expect(left()[0]).toBe(good);
    expect(left()).toHaveLength(3);
  });

  it('prefers the many tasks of an older backup to a few that were lost after them', () => {
    const many = backup(20, 100);
    backup(10, 3);
    for (const age of [3, 2, 1]) backup(age, 0);
    rotateBackupDir(dir, 2, 'snapshot');
    expect(left()[0]).toBe(many);
    expect(left()).toHaveLength(3);
  });

  it('trusts no newer backup that is damaged, or of another project', () => {
    writeFileSync(
      join(root, '.cleo', 'project.json'),
      JSON.stringify({ schemaVersion: 1, id: 'a1722720-1e62-43dc-87a3-b103490afdaf', name: 'p' }),
    );
    const good = backup(20, 4);
    const foreign = backup(4, 9);
    writeFileSync(
      join(dir, `project-info.json.${foreign}`),
      JSON.stringify({ projectId: '11111111-2222-4333-8444-555555555555' }),
    );
    // Its record speaks of tasks, but its pages are gone.
    const damaged = join(dir, `cleo.db.${backup(3, 50, 'snapshot', { holds: { tasks: 50 } })}`);
    const bytes = readFileSync(damaged);
    writeFileSync(damaged, bytes.fill(0xff, 4096));
    for (const age of [2, 1]) backup(age, 0);
    rotateBackupDir(dir, 2, 'snapshot');
    expect(left()[0]).toBe(good);
    expect(left()).toHaveLength(3);
  });

  it('goes by the time in the record, not by the time of the file', () => {
    const ids = [4, 3, 2, 1].map((age) => backup(age, 5));
    ids.forEach((id, i) => {
      const at = new Date(NOW - (i + 1) * DAY);
      utimesSync(join(dir, `cleo.db.${id}`), at, at);
    });
    rotateBackupDir(dir, 2, 'snapshot');
    expect(left()).toEqual(ids.slice(2));
  });

  it('holds against the byte cap, across kinds, and takes no room of the others', () => {
    const good = backup(20, 4, 'migration');
    const size = readFileSync(join(dir, `cleo.db.${good}`)).length;
    for (const age of [5, 4, 3, 2, 1]) backup(age, 0);
    const result = enforceBackupByteCap(dir, size * 3);
    expect(left('migration')).toEqual([good]);
    expect(left().length).toBeGreaterThan(1);
    expect(left().length).toBeLessThan(5);
    expect(result.kept.map(({ reason }) => reason).join()).toContain(
      'the newest backup with 4 task(s)',
    );
  });

  it('holds against a clean-up by age, which names it, and against the legacy prune', async () => {
    const older = backup(200, 4);
    const good = backup(120, 4);
    backup(100, 0);
    expect(pruneLegacyBackups(root, { dryRun: false, nowMs: NOW }).errors).toEqual([]);
    for (const id of [older, good]) {
      const at = new Date(NOW - 120 * DAY);
      utimesSync(join(dir, `cleo.db.${id}`), at, at);
    }
    pruneLegacyBackups(root, { dryRun: false, nowMs: NOW });
    expect(left()).toContain(good);
    expect(left()).not.toContain(older);

    const olderThan = new Date(NOW).toISOString();
    const cleaned = await cleanupSystem(root, { target: 'backups', olderThan });
    expect(cleaned.kept).toEqual([
      { id: good, reason: expect.stringContaining('the newest backup with 4 task(s)') },
    ]);
    expect(left()).toEqual([good]);
    expect(existsSync(join(dir, `${good}.meta.json`))).toBe(true);
  });
});

describe('backups of a real store', () => {
  let env: TestDbEnv;
  let dir: string;

  beforeEach(async () => {
    env = await createTestDb();
    dir = join(env.cleoDir, 'backups', 'sqlite');
  });
  afterEach(async () => {
    resetDbState();
    await env.cleanup();
  });

  const wipe = () => {
    const db = getNativeTasksDb(env.tempDir);
    if (!db) throw new Error('no native handle');
    db.exec('PRAGMA foreign_keys=OFF; DELETE FROM tasks_tasks; PRAGMA foreign_keys=ON');
  };

  it('says once that the tasks are gone, and keeps the backup that has them', async () => {
    await seedTasks(env.accessor, [{ id: 'T001', title: 'one', type: 'task' }]);
    const good = await createBackup(env.tempDir, { maxSnapshots: 2 });
    expect(good.dropped).toBeUndefined();
    expect(listSystemBackups(env.tempDir)[0]?.holds).toEqual({ tasks: 1 });
    wipe();
    const said: (string | undefined)[] = [];
    for (let i = 0; i < 4; i++)
      said.push((await createBackup(env.tempDir, { maxSnapshots: 2 })).dropped);
    expect(said[0]).toContain(`${good.backupId} holds 1 task(s) and is kept from rotation`);
    expect(said[0]).toContain(`cleo restore backup --id ${good.backupId} --dry-run`);
    expect(said.slice(1)).toEqual([undefined, undefined, undefined]);
    expect(existsSync(join(dir, `cleo.db.${good.backupId}`))).toBe(true);
    expect(listSystemBackups(env.tempDir)).toHaveLength(3);
  });

  it('holds against the retention of the session-end snapshots', async () => {
    await seedTasks(env.accessor, [{ id: 'T001', title: 'one', type: 'task' }]);
    const made = await createBackup(env.tempDir, {});
    wipe();
    const empty = await createBackup(env.tempDir, {});
    const name = (age: number) => `tasks-${formatBackupTimestamp(new Date(NOW - age * DAY))}.db`;
    mkdirSync(dir, { recursive: true });
    copyFileSync(join(made.path, `cleo.db.${made.backupId}`), join(dir, name(60)));
    for (const id of [made.backupId])
      for (const file of readdirSync(dir)) if (file.includes(id)) rmSync(join(dir, file));
    for (let age = 1; age < 30; age++)
      copyFileSync(join(empty.path, `cleo.db.${empty.backupId}`), join(dir, name(age)));
    await vacuumIntoBackup({ cwd: env.tempDir, mode: 'required' });
    const snapshots = readdirSync(dir).filter((file) => /^tasks-.*\.db$/.test(file));
    expect(snapshots).toContain(name(60));
    expect(snapshots.length).toBeLessThan(15);
  });

  it('keeps the global backup that holds the memory', async () => {
    const db = getDualScopeNativeDb(await openDualScopeDb('global'));
    db.exec(
      "INSERT INTO brain_observations (id, type, title, narrative, content_hash, source_type, quality_score, created_at) VALUES ('O-1', 'discovery', 't', 'n', 'h', 'manual', 0.5, '2026-12-01 00:00:00')",
    );
    const good = await createGlobalBackup({ maxSnapshots: 2 });
    db.exec('DELETE FROM brain_observations');
    const said: (string | undefined)[] = [];
    for (let i = 0; i < 3; i++) said.push((await createGlobalBackup({ maxSnapshots: 2 })).dropped);
    expect(said[0]).toContain(`--scope global --id ${good.backupId}`);
    expect(said.slice(1)).toEqual([undefined, undefined]);
    expect(existsSync(join(good.path, `cleo.db.${good.backupId}`))).toBe(true);
  });
});
