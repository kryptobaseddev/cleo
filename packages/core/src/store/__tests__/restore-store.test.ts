/**
 * Restoring the live project `cleo.db` from a named snapshot or a backup id
 * (T13240), attacked: a live writer in another process, truncated, garbage and
 * page-corrupted snapshots, a snapshot with its own WAL, a live store with
 * uncheckpointed WAL commits, another store's file, path traversal, and the
 * kept pre-restore store as the undo.
 *
 * Every store lives in a temp project (createTestDb).
 *
 * @task T13240
 */

import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listSystemBackups, restoreBackup } from '../../system/backup.js';
import * as repairFiles from '../repair-store-files.js';
import { restoreStoreSnapshot } from '../restore-store.js';
import { getNativeTasksDb, resetDbState } from '../sqlite.js';
import { createTestDb, seedTasks, type TestDbEnv } from './test-db-helper.js';

let env: TestDbEnv;
let live: string;
let backups: string;

/** Task ids in a store file, read through a private read-only handle. */
function taskIds(file: string): string[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare('SELECT id FROM tasks_tasks ORDER BY id').all() as { id: string }[]).map(
      (r) => r.id,
    );
  } finally {
    db.close();
  }
}

/** A VACUUM INTO snapshot of the live store, under .cleo/backups/sqlite. */
function snapshot(name: string): string {
  const db = getNativeTasksDb(env.tempDir);
  if (!db) throw new Error('no native handle');
  const file = join(backups, name);
  db.exec(`VACUUM INTO '${file}'`);
  return file;
}

/** Leftover private copies next to the live store. */
const staged = () => readdirSync(join(env.tempDir, '.cleo')).filter((f) => f.includes('.restore-'));

const restore = (o: {
  snapshot?: string;
  backupId?: string;
  dryRun?: boolean;
  allowExternal?: boolean;
  assumeStoppedIfUnverifiable?: boolean;
}) => restoreStoreSnapshot({ projectRoot: env.tempDir, cwd: env.tempDir, ...o });

beforeEach(async () => {
  env = await createTestDb();
  await seedTasks(env.accessor, [{ id: 'T001', title: 'kept in the snapshot', type: 'task' }]);
  live = join(env.tempDir, '.cleo', 'cleo.db');
  backups = join(env.tempDir, '.cleo', 'backups', 'sqlite');
  mkdirSync(backups, { recursive: true });
});

afterEach(async () => {
  resetDbState();
  await env.cleanup();
});

describe('restoreStoreSnapshot (T13240)', () => {
  it('restores a named snapshot, keeps the replaced store, and --id of the kept store undoes it', async () => {
    const snap = snapshot('snap.db');
    await seedTasks(env.accessor, [{ id: 'T002', title: 'after the snapshot', type: 'task' }]);
    const result = await restore({ snapshot: snap });
    expect(result.restored).toBe(true);
    expect(result.verification).toMatchObject({ integrity: 'ok', tasks: 1 });
    expect(taskIds(live)).toEqual(['T001']);
    // The replaced store is kept, listed, and holds what the restore replaced.
    expect(result.kept).not.toBeNull();
    const kept = result.kept as NonNullable<typeof result.kept>;
    expect(taskIds(kept.path)).toEqual(['T001', 'T002']);
    expect(listSystemBackups(env.tempDir).map((b) => b.backupId)).toContain(kept.backupId);
    expect(result.undo).toBe(`cleo restore backup --id ${kept.backupId}`);
    expect(staged()).toEqual([]);

    const undo = await restore({ backupId: kept.backupId });
    expect(undo.restored).toBe(true);
    expect(taskIds(live)).toEqual(['T001', 'T002']);
  });

  it('a dry run verifies and reports, and writes nothing', async () => {
    const snap = snapshot('snap.db');
    await seedTasks(env.accessor, [{ id: 'T002', title: 'after', type: 'task' }]);
    resetDbState();
    const before = readFileSync(live);
    const result = await restore({ snapshot: snap, dryRun: true });
    expect(result).toMatchObject({ dryRun: true, restored: false, kept: null, undo: null });
    expect(result.verification.tasks).toBe(1);
    expect(readFileSync(live).equals(before)).toBe(true);
    expect(readdirSync(backups).filter((f) => f.startsWith('pre-restore'))).toEqual([]);
    expect(staged()).toEqual([]);
  });

  describe('a live writer refuses the restore', () => {
    let child: ChildProcess | undefined;
    afterEach(() => {
      child?.kill('SIGTERM');
      child = undefined;
    });

    it('another process holding the store open: refused, the live store untouched', async () => {
      const snap = snapshot('snap.db');
      await seedTasks(env.accessor, [{ id: 'T002', title: 'live', type: 'task' }]);
      child = spawn(
        process.execPath,
        [
          '-e',
          `const { DatabaseSync } = require('node:sqlite');
           const db = new DatabaseSync(process.argv[1]);
           db.prepare('SELECT count(*) FROM tasks_tasks').get();
           process.stdout.write('ready\\n');
           setInterval(() => db.prepare('SELECT 1').get(), 50);`,
          live,
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      await new Promise<void>((ok, fail) => {
        child?.stdout?.once('data', () => ok());
        child?.once('exit', (code) => fail(new Error(`holder exited ${code}`)));
      });
      await expect(restore({ snapshot: snap })).rejects.toThrow(/E_RESTORE_STORE_BUSY/);
      expect(taskIds(live)).toEqual(['T001', 'T002']);
      expect(staged()).toEqual([]);
      expect(readdirSync(backups).filter((f) => f.startsWith('pre-restore'))).toEqual([]);
    });
  });

  describe.each([
    'header destroyed',
    'pages destroyed in the middle',
    'truncated file',
    'leftover WAL',
  ] as const)('a damaged live store: %s (T16479)', (part) => {
    let writer: ChildProcess | undefined;
    let snap: string;
    let damaged: Buffer;

    beforeEach(async () => {
      snap = snapshot('snap.db');
      await seedTasks(env.accessor, [{ id: 'T002', title: 'live', type: 'task' }]);
      resetDbState();
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      await stopWriter();
    });

    /** Commits that stay in the WAL. */
    const WAL_COMMITS =
      'PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE left_over (x); INSERT INTO left_over VALUES (1);';

    /** Another process inside a write transaction on the still sound store. */
    async function startWriter(): Promise<void> {
      writer = spawn(
        process.execPath,
        [
          '-e',
          `const { DatabaseSync } = require('node:sqlite');
           const db = new DatabaseSync(process.argv[1]);
           db.exec(process.argv[2]);
           db.exec('BEGIN IMMEDIATE; INSERT INTO left_over VALUES (2)');
           process.stdout.write('ready\\n');
           setInterval(() => {}, 1000);`,
          live,
          WAL_COMMITS,
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      await new Promise<void>((ok, fail) => {
        writer?.stdout?.once('data', () => ok());
        writer?.once('exit', (code) => fail(new Error(`writer exited ${code}`)));
      });
    }

    async function stopWriter(): Promise<void> {
      const child = writer;
      writer = undefined;
      if (!child) return;
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }

    /** Damage the live file in place, as a running writer would see it. */
    function damage(): void {
      let bytes = readFileSync(live);
      if (part === 'header destroyed') bytes.fill(0x42, 0, 100);
      else if (part === 'pages destroyed in the middle')
        bytes.fill(
          0xa5,
          4096 * Math.floor(bytes.length / 4096 / 4),
          4096 * Math.floor((bytes.length / 4096 / 4) * 3),
        );
      else if (part === 'truncated file') bytes = bytes.subarray(0, Math.floor(bytes.length / 2));
      else {
        // The WAL of the live store beside the main file of an older one.
        if (!writer) {
          const db = new DatabaseSync(live);
          db.exec(WAL_COMMITS);
          const wal = readFileSync(`${live}-wal`);
          db.close();
          writeFileSync(`${live}-wal`, wal);
        }
        bytes = readFileSync(snap);
        expect(statSync(`${live}-wal`).size).toBeGreaterThan(0);
      }
      writeFileSync(live, bytes);
      damaged = bytes;
    }

    const untouched = () => {
      expect(readFileSync(live).equals(damaged)).toBe(true);
      expect(readdirSync(backups).filter((f) => f.startsWith('cleo.db.pre-restore'))).toEqual([]);
      expect(staged()).toEqual([]);
    };

    async function expectRestored(vouched = false): Promise<void> {
      const result = await restore({ snapshot: snap, assumeStoppedIfUnverifiable: vouched });
      expect(result.restored).toBe(true);
      expect(taskIds(live)).toEqual(['T001']);
      // The replaced store is kept aside and named in the answer.
      const kept = String(result.kept?.path);
      expect(readdirSync(backups)).toContain(basename(kept));
      expect(statSync(kept).size).toBeGreaterThan(0);
      expect(result.undo).toBe(`cleo restore backup --id ${result.kept?.backupId}`);
    }

    it('nobody holds it: restored, and the damaged store is kept and named', async () => {
      damage();
      const plan = await restore({ snapshot: snap, dryRun: true });
      expect(plan.blocked).toBeUndefined();
      untouched();
      await expectRestored();
      // Without a WAL to fold in, the kept file is the damaged one byte for byte.
      if (part !== 'leftover WAL') {
        const kept = readdirSync(backups).filter((f) => /^cleo\.db\.pre-restore-[\d-]+$/.test(f));
        expect(kept).toHaveLength(1);
        expect(readFileSync(join(backups, String(kept[0]))).equals(damaged)).toBe(true);
      }
    });

    it('a live writer: refused, whatever the operator says, and the dry run says so; restored once it is gone', async () => {
      await startWriter();
      damage();
      const plan = await restore({ snapshot: snap, dryRun: true });
      expect(plan).toMatchObject({ dryRun: true, restored: false });
      expect(plan.blocked?.reason).toContain('E_RESTORE_STORE_BUSY');
      for (const assumeStoppedIfUnverifiable of [false, true]) {
        await expect(restore({ snapshot: snap, assumeStoppedIfUnverifiable })).rejects.toThrow(
          /E_RESTORE_STORE_BUSY/,
        );
      }
      untouched();
      await stopWriter();
      await expectRestored();
    });

    it('a backup that does not verify replaces nothing', async () => {
      damage();
      truncateSync(snap, Math.floor(statSync(snap).size / 2));
      await expect(restore({ snapshot: snap })).rejects.toThrow(/E_RESTORE_SNAPSHOT_CORRUPT/);
      untouched();
    });

    it.runIf(part === 'header destroyed')(
      'nothing can say who holds it: refused, unless the operator vouches',
      async () => {
        damage();
        vi.spyOn(repairFiles, 'assertRepairQuiescent').mockRejectedValue(new Error('no lsof'));
        const fix = expect.stringContaining('cleo backup recover tasks --no-delta --from-snapshot');
        await expect(restore({ snapshot: snap })).rejects.toMatchObject({
          message: expect.stringMatching(/cannot check whether another process uses/),
          fix,
        });
        const plan = await restore({ snapshot: snap, dryRun: true });
        expect(plan.blocked).toMatchObject({ fix });
        untouched();
        await expectRestored(true);
      },
    );
  });

  it('a sound store that another process holds without a lock is refused too (T16479)', async () => {
    const snap = snapshot('snap.db');
    resetDbState();
    const child = spawn(
      process.execPath,
      [
        '-e',
        `require('node:fs').openSync(process.argv[1], 'r');
         process.stdout.write('ready\\n');
         setInterval(() => {}, 1000);`,
        live,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    try {
      await new Promise<void>((ok) => child.stdout?.once('data', () => ok()));
      const plan = await restore({ snapshot: snap, dryRun: true });
      expect(plan.blocked?.reason).toContain('E_RESTORE_STORE_BUSY');
      await expect(restore({ snapshot: snap })).rejects.toThrow(/E_RESTORE_STORE_BUSY/);
    } finally {
      child.kill();
    }
  });

  describe('a bad snapshot is refused before anything is touched', () => {
    async function expectRefused(file: string, pattern: RegExp): Promise<void> {
      resetDbState();
      const before = readFileSync(live);
      await expect(restore({ snapshot: file })).rejects.toThrow(pattern);
      expect(readFileSync(live).equals(before)).toBe(true);
      expect(staged()).toEqual([]);
    }

    it('a truncated snapshot', async () => {
      const snap = snapshot('snap.db');
      truncateSync(snap, Math.floor(statSync(snap).size / 2));
      await expectRefused(snap, /E_RESTORE_SNAPSHOT_CORRUPT/);
    });

    it('a file that is not a database', async () => {
      const junk = join(backups, 'junk.db');
      writeFileSync(junk, 'not a database at all, just text that is long enough');
      await expectRefused(junk, /E_RESTORE_SNAPSHOT_CORRUPT/);
    });

    it('an empty file', async () => {
      const empty = join(backups, 'empty.db');
      writeFileSync(empty, '');
      await expectRefused(empty, /E_RESTORE_SNAPSHOT_CORRUPT/);
    });

    it('a snapshot with corrupted pages', async () => {
      const snap = snapshot('snap.db');
      const bytes = readFileSync(snap);
      const page = 4096;
      // Overwrite every page after the first (the schema survives, the b-trees do not).
      for (let off = page; off < bytes.length; off += page) bytes.fill(0xa5, off + 8, off + 200);
      writeFileSync(snap, bytes);
      await expectRefused(snap, /E_RESTORE_SNAPSHOT_CORRUPT/);
    });

    it('a snapshot with a non-empty WAL beside it (its newest commits are not in the file)', async () => {
      const snap = snapshot('snap.db');
      writeFileSync(`${snap}-wal`, Buffer.alloc(4096, 1));
      await expectRefused(snap, /E_RESTORE_SNAPSHOT_INCOMPLETE/);
    });

    it('a database that is not a project store', async () => {
      const other = join(backups, 'other.db');
      const db = new DatabaseSync(other);
      db.exec('CREATE TABLE notes (x TEXT); INSERT INTO notes VALUES (1);');
      db.close();
      await expectRefused(other, /E_RESTORE_SNAPSHOT_SHAPE/);
    });
  });

  describe('the source is checked', () => {
    it("a file outside this project's backups needs --allow-external", async () => {
      const snap = snapshot('snap.db');
      const outside = join(env.tempDir, 'elsewhere.db');
      copyFileSync(snap, outside);
      await expect(restore({ snapshot: outside })).rejects.toThrow(/E_RESTORE_EXTERNAL/);
      const ok = await restore({ snapshot: outside, allowExternal: true });
      expect(ok.restored).toBe(true);
    });

    it('a backup id cannot traverse out of the backup directory', async () => {
      await expect(restore({ backupId: '../../cleo' })).rejects.toThrow(/invalid backup id/);
      await expect(restore({ backupId: 'missing-1' })).rejects.toThrow(/backup not found/);
    });

    it('the live store is not its own snapshot', async () => {
      await expect(restore({ snapshot: live, allowExternal: true })).rejects.toThrow(
        /the source is the live store/,
      );
    });

    it('exactly one source', async () => {
      await expect(restore({})).rejects.toThrow(/E_RESTORE_SOURCE/);
      await expect(restore({ snapshot: 'a.db', backupId: 'b' })).rejects.toThrow(
        /E_RESTORE_SOURCE/,
      );
    });
  });

  it('uncheckpointed WAL commits of the live store go into the kept copy, never into the restored file', async () => {
    const snap = snapshot('snap.db');
    resetDbState();
    // Make a live store whose newest commit (T003) is only in its WAL.
    const writer = new DatabaseSync(live);
    writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    writer.exec(
      "INSERT INTO tasks_tasks (id, title, type, status) VALUES ('T003', 'only in the wal', 'task', 'pending')",
    );
    const frozen = join(env.tempDir, 'frozen');
    mkdirSync(frozen);
    copyFileSync(live, join(frozen, 'cleo.db'));
    copyFileSync(`${live}-wal`, join(frozen, 'cleo.db-wal'));
    writer.close();
    copyFileSync(join(frozen, 'cleo.db'), live);
    copyFileSync(join(frozen, 'cleo.db-wal'), `${live}-wal`);
    expect(statSync(`${live}-wal`).size).toBeGreaterThan(0);

    const result = await restore({ snapshot: snap });
    // The liveness probes may fold the WAL into the live file first (SQLite's
    // close-time checkpoint); either way the commit must reach the kept copy.
    expect(existsSync(`${live}-wal`) && statSync(`${live}-wal`).size > 0).toBe(false);
    expect(taskIds(live)).toEqual(['T001']);
    const kept = result.kept as NonNullable<typeof result.kept>;
    expect(kept.checkpointed).toBe(true);
    // Self-contained: no WAL was kept beside it (the read below may create an empty one).
    expect(existsSync(`${kept.path}-wal`)).toBe(false);
    expect(kept.sidecars).toEqual([]);
    expect(taskIds(kept.path)).toEqual(['T001', 'T003']);
  });

  it('the legacy id restore never plain-copies the live store', async () => {
    const snap = snapshot('snap.db');
    await seedTasks(env.accessor, [{ id: 'T002', title: 'live', type: 'task' }]);
    resetDbState();
    copyFileSync(snap, join(backups, 'cleo.db.legacy-1'));
    writeFileSync(
      join(backups, 'legacy-1.meta.json'),
      JSON.stringify({
        backupId: 'legacy-1',
        type: 'snapshot',
        timestamp: 'now',
        files: ['cleo.db'],
      }),
    );
    const before = readFileSync(live);
    const result = restoreBackup(env.tempDir, { backupId: 'legacy-1', cwd: env.tempDir });
    expect(result.filesRestored).toEqual([]);
    expect(readFileSync(live).equals(before)).toBe(true);
  });

  describe('an open racing the swap (T13258)', () => {
    const CORE_DIST = join(import.meta.dirname, '../../../dist/store/restore-marker.js');

    it('another process opening inside the swap window is refused, and the restored store is intact', async () => {
      const snap = snapshot('snap.db');
      await seedTasks(env.accessor, [{ id: 'T002', title: 'live', type: 'task' }]);
      resetDbState();
      let child: ReturnType<typeof spawnSync> | undefined;
      const result = await restoreStoreSnapshot({
        projectRoot: env.tempDir,
        cwd: env.tempDir,
        snapshot: snap,
        beforeSwap: () => {
          expect(existsSync(`${live}.restoring`)).toBe(true);
          child = spawnSync(
            process.execPath,
            [
              '--input-type=module',
              '-e',
              `const { assertStoreNotRestoring } = await import(${JSON.stringify(`file://${CORE_DIST}`)});
               try { assertStoreNotRestoring(${JSON.stringify(live)}, 100); process.exit(0); }
               catch (e) { process.stdout.write(String(e.message)); process.exit(7); }`,
            ],
            { encoding: 'utf8' },
          );
        },
      });
      expect(child?.status).toBe(7);
      expect(String(child?.stdout)).toMatch(/E_STORE_RESTORING/);
      expect(result.restored).toBe(true);
      expect(taskIds(live)).toEqual(['T001']);
      expect(existsSync(`${live}.restoring`)).toBe(false);
    });

    it('an opener that ignores the marker and leaves a WAL by name fails the restore loudly; the stray WAL is removed', async () => {
      const snap = snapshot('snap.db');
      await seedTasks(env.accessor, [{ id: 'T002', title: 'live', type: 'task' }]);
      resetDbState();
      await expect(
        restoreStoreSnapshot({
          projectRoot: env.tempDir,
          cwd: env.tempDir,
          snapshot: snap,
          // A WAL created by name for the OLD database inside the window.
          beforeSwap: () => writeFileSync(`${live}-wal`, Buffer.alloc(4096, 0x5a)),
        }),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/E_RESTORE_RACED/),
        fix: expect.stringMatching(/kept as backup pre-restore-/),
      });
      // The restored file is whole: the stray WAL never reaches it.
      expect(existsSync(`${live}-wal`) && statSync(`${live}-wal`).size > 0).toBe(false);
      const db = new DatabaseSync(live, { readOnly: true });
      try {
        expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      } finally {
        db.close();
      }
      expect(taskIds(live)).toEqual(['T001']);
      expect(existsSync(`${live}.restoring`)).toBe(false);
    });

    it('verifying a WAL-mode staged copy leaves no staged sidecars behind', async () => {
      const snap = snapshot('snap.db');
      // A raw WAL-mode copy (a pre-restore file, a copied live store): its
      // read-only verification opens -wal/-shm beside the staged copy.
      const w = new DatabaseSync(snap);
      w.exec('PRAGMA journal_mode = WAL');
      w.close();
      resetDbState();
      await restoreStoreSnapshot({ projectRoot: env.tempDir, cwd: env.tempDir, snapshot: snap });
      expect(staged()).toEqual([]);
    });
  });
});
