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
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getCleoScratchRoot } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as paths from '../../paths.js';
import { listSystemBackups, restoreBackup } from '../../system/backup.js';
import * as lock from '../lock.js';
import * as openDb from '../open-cleo-db.js';
import * as repairFiles from '../repair-store-files.js';
import * as restoreMarker from '../restore-marker.js';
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

/** A store file and its sidecars, byte for byte; null for a file that is not there. */
const storeBytes = (name: (suffix: string) => string) =>
  ['', '-wal', '-shm'].map((s) =>
    existsSync(name(s)) ? readFileSync(name(s)).toString('base64') : null,
  );
const liveBytes = () => storeBytes((s) => live + s);
const keptBytes = (id: string | undefined) => storeBytes((s) => join(backups, `cleo.db${s}.${id}`));

/** Leftover private copies next to the live store. */
const staged = () => readdirSync(join(env.tempDir, '.cleo')).filter((f) => f.includes('.restore-'));

const restore = (o: {
  snapshot?: string;
  backupId?: string;
  dryRun?: boolean;
  allowExternal?: boolean;
  assumeStoppedIfUnverifiable?: boolean;
  now?: Date;
}) => restoreStoreSnapshot({ projectRoot: env.tempDir, cwd: env.tempDir, ...o });

/** What the file system answers when it takes no write. */
const diskError = (code: string, path: string) =>
  Object.assign(new Error(`${code}: write refused, copyfile '${path}'`), {
    code,
    syscall: 'copyfile',
  });

/** The refusal names the space needed, the folder and the error. */
const copyRefused = (folder: string, code: string) =>
  new RegExp(`E_STORE_COPY_FAILED: a copy of \\d+ MiB could not be written to ${folder}: ${code}`);

async function setUp(): Promise<void> {
  env = await createTestDb();
  await seedTasks(env.accessor, [{ id: 'T001', title: 'kept in the snapshot', type: 'task' }]);
  live = join(env.tempDir, '.cleo', 'cleo.db');
  backups = join(env.tempDir, '.cleo', 'backups', 'sqlite');
  mkdirSync(backups, { recursive: true });
}
beforeEach(setUp);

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
    expect(result.damaged).toBeUndefined();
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
    let damaged: ReturnType<typeof liveBytes>;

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
      damaged = liveBytes();
    }

    const untouched = () => {
      expect(liveBytes()).toEqual(damaged);
      expect(readdirSync(backups).filter((f) => f.startsWith('cleo.db.pre-restore'))).toEqual([]);
      expect(staged()).toEqual([]);
    };

    async function expectRestored(vouched = false) {
      const result = await restore({ snapshot: snap, assumeStoppedIfUnverifiable: vouched });
      expect(result.restored).toBe(true);
      expect(taskIds(live)).toEqual(['T001']);
      // The replaced files are kept aside byte for byte, WAL included, and named.
      expect(keptBytes(result.kept?.backupId)).toEqual(damaged);
      const named = [result.kept?.path, ...(result.kept?.sidecars ?? [])].map((f) =>
        basename(String(f)),
      );
      expect(named.sort()).toEqual(
        readdirSync(backups)
          .filter((f) => f.startsWith('cleo.db') && f.endsWith(`.${result.kept?.backupId}`))
          .sort(),
      );
      // The undo is offered only when that command would not refuse the kept store (T16489).
      const undo = `cleo restore backup --id ${result.kept?.backupId}`;
      const kept = [result.kept?.path, ...(result.kept?.sidecars ?? [])];
      const verifies = await restore({ backupId: result.kept?.backupId, dryRun: true }).then(
        () => true,
        () => false,
      );
      if (verifies) expect(result).toMatchObject({ undo });
      else {
        expect(result).toMatchObject({ undo: null, damaged: { files: kept } });
        expect(result.damaged?.next).toContain(`\`${undo}\` would refuse it`);
        // .recover saves nothing from a file without its header, so there it is not advised.
        const helps = /sqlite3 <copy> \.recover \| sqlite3 <new file>.*count the rows/;
        if (part === 'header destroyed') {
          expect(result.damaged?.next).toContain(
            `\`sqlite3 .recover\` does not help for ${result.kept?.path}: the file is empty or its header is destroyed`,
          );
          expect(result.damaged?.next).not.toMatch(helps);
        } else {
          expect(result.damaged?.next).toContain(`To save what is left in ${result.kept?.path}`);
          expect(result.damaged?.next).toMatch(helps);
        }
      }
      // Asking left the kept files as they were, and nothing beside them.
      expect(keptBytes(result.kept?.backupId)).toEqual(damaged);
      expect(
        readdirSync(backups).filter((f) => /\.pre-restore-.*-(?:wal|shm|journal)$/.test(f)),
      ).toEqual([]);
      return result;
    }

    it('nobody holds it: restored, and the damaged store is kept and named', async () => {
      damage();
      const plan = await restore({ snapshot: snap, dryRun: true });
      expect(plan.blocked).toBeUndefined();
      untouched();
      const { undo } = await expectRestored();
      if (part !== 'leftover WAL') expect(undo).toBeNull();
    });

    it('a live writer: refused, whatever the operator says, and the dry run says so; restored once it is gone', async () => {
      await startWriter();
      damage();
      const plan = await restore({ snapshot: snap, dryRun: true });
      expect(plan).toMatchObject({ dryRun: true, restored: false });
      // The holder is named with its pid and program.
      const named = new RegExp(`E_RESTORE_STORE_BUSY.*pid ${writer?.pid} \\(.*node`);
      expect(plan.blocked?.reason).toMatch(named);
      for (const assumeStoppedIfUnverifiable of [false, true]) {
        await expect(restore({ snapshot: snap, assumeStoppedIfUnverifiable })).rejects.toThrow(
          named,
        );
      }
      untouched();
      await stopWriter();
      damaged = liveBytes();
      await expectRestored();
    });

    it('a backup that does not verify replaces nothing', async () => {
      damage();
      truncateSync(snap, Math.floor(statSync(snap).size / 2));
      await expect(restore({ snapshot: snap })).rejects.toThrow(/E_RESTORE_SNAPSHOT_CORRUPT/);
      untouched();
    });

    it.runIf(part === 'header destroyed')(
      'nothing proves that nobody holds it: refused with the reason, unless the operator vouches',
      async () => {
        damage();
        vi.spyOn(repairFiles, 'probeStoreHolders').mockResolvedValue({
          state: 'unseen',
          reason: 'other users can write to it',
        });
        const fix = expect.stringMatching(/--id <backupId> --force.*With --force you vouch/);
        await expect(restore({ snapshot: snap })).rejects.toMatchObject({
          message: expect.stringMatching(/cannot tell whether .* other users can write to it/),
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

  // /tmp is open to everyone, so only the mode of the store decides who may write to it.
  describe.skipIf(process.platform === 'win32')('a store in a folder open to all (T16479)', () => {
    let snap: string;
    let child: ChildProcess | undefined;

    beforeEach(async () => {
      await env.cleanup();
      vi.stubEnv('TMPDIR', '/tmp');
      await setUp();
      chmodSync(env.tempDir, 0o755);
      chmodSync(join(env.tempDir, '.cleo'), 0o755);
      snap = snapshot('snap.db');
      await seedTasks(env.accessor, [{ id: 'T002', title: 'live', type: 'task' }]);
      resetDbState();
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      if (child) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
        child = undefined;
      }
    });

    function prepare(state: 'sound' | 'damaged', mode: number): void {
      if (state === 'damaged') {
        const bytes = readFileSync(live);
        bytes.fill(0x42, 0, 100);
        writeFileSync(live, bytes);
      }
      for (const s of ['', '-wal', '-shm']) if (existsSync(live + s)) chmodSync(live + s, mode);
    }

    /** Another process with an open connection to the still sound store. */
    async function hold(): Promise<void> {
      const holder = spawn(
        process.execPath,
        [
          '-e',
          `const { DatabaseSync } = require('node:sqlite');
           const db = new DatabaseSync(process.argv[1]);
           db.exec('BEGIN IMMEDIATE');
           process.stdout.write('ready\\n');
           setInterval(() => {}, 1000);`,
          live,
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      child = holder;
      await new Promise<void>((ok, fail) => {
        holder.stdout?.once('data', () => ok());
        holder.once('exit', (code) => fail(new Error(`holder exited ${code}`)));
      });
    }

    it.each([
      ['sound', 0o644],
      ['damaged', 0o644],
      ['sound', 0o666],
    ] as const)('%s, mode %o: restored without the flag', async (state, mode) => {
      prepare(state, mode);
      expect((await restore({ snapshot: snap, dryRun: true })).blocked).toBeUndefined();
      expect((await restore({ snapshot: snap })).restored).toBe(true);
      expect(taskIds(live)).toEqual(['T001']);
    });

    it('damaged, and others may write to it: refused, unless the operator vouches', async () => {
      prepare('damaged', 0o666);
      const before = liveBytes();
      const refusal = /cannot tell whether .*other users can write to .*\(mode 0666\)/;
      expect((await restore({ snapshot: snap, dryRun: true })).blocked?.reason).toMatch(refusal);
      await expect(restore({ snapshot: snap })).rejects.toThrow(refusal);
      expect(liveBytes()).toEqual(before);
      const result = await restore({ snapshot: snap, assumeStoppedIfUnverifiable: true });
      expect(result.restored).toBe(true);
    });

    it.each([
      ['sound', 0o644],
      ['damaged', 0o644],
      ['sound', 0o666],
      ['damaged', 0o666],
    ] as const)('%s, mode %o, with a writer: refused, also with the flag', async (state, mode) => {
      await hold();
      prepare(state, mode);
      const before = liveBytes();
      for (const assumeStoppedIfUnverifiable of [false, true]) {
        await expect(restore({ snapshot: snap, assumeStoppedIfUnverifiable })).rejects.toThrow(
          new RegExp(`E_RESTORE_STORE_BUSY.*pid ${child?.pid} \\(`),
        );
      }
      expect(liveBytes()).toEqual(before);
    });

    it("a sound store whose holder is not visible: SQLite's lock refuses, also with the flag", async () => {
      await hold();
      vi.spyOn(repairFiles, 'probeStoreHolders').mockResolvedValue({ state: 'free' });
      const before = liveBytes();
      for (const assumeStoppedIfUnverifiable of [false, true]) {
        await expect(restore({ snapshot: snap, assumeStoppedIfUnverifiable })).rejects.toThrow(
          /E_RESTORE_STORE_BUSY.*not visible to this user holds a lock.*cleo\.db\.pre-restore-/,
        );
      }
      expect(liveBytes()).toEqual(before);
    });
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
    expect(existsSync(`${live}-wal`) && statSync(`${live}-wal`).size > 0).toBe(false);
    expect(taskIds(live)).toEqual(['T001']);
    const kept = result.kept as NonNullable<typeof result.kept>;
    // The kept files are the live ones as they were: the commit is in the kept WAL.
    expect(kept.checkpointed).toBe(false);
    const keptWal = join(backups, `cleo.db-wal.${kept.backupId}`);
    expect(kept.sidecars).toContain(keptWal);
    expect(readFileSync(kept.path).equals(readFileSync(join(frozen, 'cleo.db')))).toBe(true);
    expect(readFileSync(keptWal).equals(readFileSync(join(frozen, 'cleo.db-wal')))).toBe(true);
    // Read together they hold the row, and --id brings it back without touching them.
    const copy = join(env.tempDir, 'copy.db');
    copyFileSync(kept.path, copy);
    copyFileSync(keptWal, `${copy}-wal`);
    expect(taskIds(copy)).toEqual(['T001', 'T003']);
    const before = keptBytes(kept.backupId);
    expect((await restore({ backupId: kept.backupId, dryRun: true })).verification.tasks).toBe(2);
    await restore({ backupId: kept.backupId });
    expect(taskIds(live)).toEqual(['T001', 'T003']);
    expect(keptBytes(kept.backupId)).toEqual(before);

    // When its WAL cannot be folded in, the newest commit would be lost: refused.
    await restore({ snapshot: snap });
    const liveBefore = liveBytes();
    const open = openDb.openCleoDbSnapshot;
    const failingFold = vi
      .spyOn(openDb, 'openCleoDbSnapshot')
      .mockImplementation((path, options) => {
        if (options?.readOnly === false) throw new Error('disk I/O error');
        return open(path, options);
      });
    try {
      for (const dryRun of [true, false]) {
        await expect(restore({ backupId: kept.backupId, dryRun })).rejects.toThrow(
          /E_RESTORE_SNAPSHOT_INCOMPLETE.*disk I\/O error/,
        );
      }
    } finally {
      failingFold.mockRestore();
    }
    expect(liveBytes()).toEqual(liveBefore);
    expect(keptBytes(kept.backupId)).toEqual(before);
    expect(staged()).toEqual([]);
  });

  describe('between the keep and the swap (T16479)', () => {
    let snap: string;
    beforeEach(async () => {
      snap = snapshot('snap.db');
      await seedTasks(env.accessor, [{ id: 'T002', title: 'live', type: 'task' }]);
      resetDbState();
    });
    afterEach(() => vi.restoreAllMocks());

    it.each([
      'the scratch folder takes no copy',
      'SQLite finds the disk full',
    ])('%s when the kept store is verified: that is told, not damage (T16489)', async (name) => {
      const reason = 'no space left';
      if (name === 'SQLite finds the disk full') {
        const open = openDb.openCleoDbSnapshot;
        vi.spyOn(openDb, 'openCleoDbSnapshot').mockImplementation((path, options) => {
          if (path.includes('verify-copy')) throw Object.assign(new Error(reason), { errcode: 13 });
          return open(path, options);
        });
      } else {
        const allocate = paths.allocateScratch;
        vi.spyOn(paths, 'allocateScratch').mockImplementation((options) => {
          if (options.purpose !== 'verify-copy') return allocate(options);
          throw Object.assign(new Error(reason), { code: 'ENOSPC' });
        });
      }
      const result = await restore({ snapshot: snap });
      expect(result).toMatchObject({ restored: true, undo: null });
      expect(result.damaged).toBeUndefined();
      expect(result.undoNote).toContain(reason);
      expect(result.undoNote).toContain(String(result.kept?.path));
      expect(result.undoNote).toContain(`--id ${result.kept?.backupId} --dry-run`);
      expect(result.undoNote).not.toMatch(/damage/);
    });

    it('two restores in the same second keep a store each, and both survive', async () => {
      const now = new Date();
      const first = liveBytes();
      const withLock = lock.withLock;
      let inner: Awaited<ReturnType<typeof restore>> | undefined;
      // The second restore runs after the first one chose its backup id and before it has the lock.
      const spy = vi.spyOn(lock, 'withLock').mockImplementation(async (path, fn, options) => {
        if (path.startsWith(live) && !inner) {
          spy.mockRestore();
          inner = await restore({ snapshot: snap, now });
        }
        return withLock(path, fn, options);
      });
      const outer = await restore({ snapshot: snap, now });
      expect(inner?.kept?.backupId).toBeDefined();
      expect(outer.kept?.backupId).not.toBe(inner?.kept?.backupId);
      expect(keptBytes(inner?.kept?.backupId)).toEqual(first);
      expect(taskIds(String(outer.kept?.path))).toEqual(['T001']);
      expect(taskIds(live)).toEqual(['T001']);
    });

    it.each([
      ['a failed exclusive open', 'Cannot exclusively open the store: access denied'],
      ['a holder that cannot be inspected', 'Cannot inspect possible store holder pid 4242 (node)'],
    ])('%s refuses, also with the flag', async (_name, reason) => {
      vi.spyOn(repairFiles, 'probeStoreHolders').mockResolvedValue({ state: 'unknown', reason });
      await expectCheckFailed(reason);
    });

    it('a store that changes while it is copied for the check refuses, also with the flag', async () => {
      vi.spyOn(openDb, 'copyRepairOriginals').mockImplementation((from) => {
        throw new Error(`Store changed while copying ${from}; repair refused`);
      });
      await expectCheckFailed('Store changed while copying');
    });

    /** Refused with and without the operator's word, on a sound and on a damaged store. */
    async function expectCheckFailed(reason: string): Promise<void> {
      for (const damaged of [false, true]) {
        if (damaged) writeFileSync(live, readFileSync(live).fill(0x42, 0, 100));
        const before = liveBytes();
        for (const assumeStoppedIfUnverifiable of [false, true]) {
          const options = { snapshot: snap, assumeStoppedIfUnverifiable };
          await expect(restore(options)).rejects.toMatchObject({
            message: expect.stringMatching(/E_RESTORE_STORE_BUSY: cannot check/),
            fix: expect.stringContaining('--force does not lift this'),
          });
          await expect(restore(options)).rejects.toThrow(reason);
          expect((await restore({ ...options, dryRun: true })).blocked?.reason).toContain(reason);
        }
        expect(liveBytes()).toEqual(before);
      }
    }

    it('a copy that fails (a full disk) replaces nothing and removes only its own partial copy', async () => {
      const now = new Date();
      const earlier = (await restore({ snapshot: snap, now })).kept?.backupId;
      const earlierBytes = keptBytes(earlier);
      const before = liveBytes();
      const copyOriginals = openDb.copyRepairOriginals;
      vi.spyOn(openDb, 'copyRepairOriginals').mockImplementation((from, to, sidecars) => {
        if (!to.includes('pre-restore')) return copyOriginals(from, to, sidecars);
        writeFileSync(to, 'half');
        throw diskError('ENOSPC', to);
      });
      await expect(restore({ snapshot: snap, now })).rejects.toThrow(
        copyRefused(backups, 'ENOSPC'),
      );
      expect(liveBytes()).toEqual(before);
      expect(keptBytes(earlier)).toEqual(earlierBytes);
      expect(
        readdirSync(backups).filter(
          (f) => f.includes('pre-restore') && !f.includes(String(earlier)),
        ),
      ).toEqual([]);
      expect(staged()).toEqual([]);
    });

    describe.each(['sound', 'damaged'])('no private copy of a %s store (T16490)', (state) => {
      let before: ReturnType<typeof liveBytes>;
      const folder = getCleoScratchRoot();
      beforeEach(() => {
        if (state === 'damaged') writeFileSync(live, readFileSync(live).fill(0x42, 0, 100));
        before = liveBytes();
      });

      /** Dry run and real run name the disk, not a holder, and replace nothing. */
      async function expectNamed(code: string): Promise<void> {
        const message = copyRefused(folder, code);
        const fix = expect.stringMatching(/^Nothing was replaced\..* has \d+ MiB free/);
        const plan = await restore({ snapshot: snap, dryRun: true });
        expect(plan.blocked).toEqual({ reason: expect.stringMatching(message), fix });
        for (const assumeStoppedIfUnverifiable of [false, true]) {
          await expect(
            restore({ snapshot: snap, assumeStoppedIfUnverifiable }),
          ).rejects.toMatchObject({ message: expect.stringMatching(message), fix });
        }
        expect(liveBytes()).toEqual(before);
        expect(readdirSync(backups).filter((f) => f.includes('pre-restore'))).toEqual([]);
        expect(staged()).toEqual([]);
      }

      it.each(['ENOSPC', 'EDQUOT', 'EROFS', 'EIO'])('the copy fails with %s', async (code) => {
        vi.spyOn(openDb, 'copyRepairOriginals').mockImplementation((_from, to) => {
          throw diskError(code, to);
        });
        await expectNamed(code);
      });

      it('the folder for it cannot be made', async () => {
        vi.spyOn(paths, 'allocateScratch').mockImplementation(() => {
          throw diskError('ENOSPC', folder);
        });
        await expectNamed('ENOSPC');
      });
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'a folder that takes no copy of the backup is named (T16490)',
      async () => {
        const before = liveBytes();
        const folder = join(env.tempDir, '.cleo');
        chmodSync(folder, 0o555);
        try {
          await expect(restore({ snapshot: snap })).rejects.toThrow(copyRefused(folder, 'EACCES'));
        } finally {
          chmodSync(folder, 0o755);
        }
        expect(liveBytes()).toEqual(before);
      },
    );

    it('a holder that appears after the keep refuses, and the refusal names the kept files', async () => {
      const before = liveBytes();
      vi.spyOn(repairFiles, 'probeStoreHolders')
        .mockResolvedValueOnce({ state: 'free' })
        .mockResolvedValueOnce({ state: 'held', reason: 'Store is open; pid 4242 (tool)' });
      await expect(restore({ snapshot: snap })).rejects.toThrow(
        /E_RESTORE_STORE_BUSY.*pid 4242 \(tool\).*cleo\.db\.pre-restore-/,
      );
      expect(liveBytes()).toEqual(before);
      const kept = readdirSync(backups).find((f) => f.startsWith('cleo.db.pre-restore-'));
      expect(keptBytes(kept?.slice('cleo.db.'.length))).toEqual(before);
    });

    it('a swap that fails puts the live WAL back and names the kept files', async () => {
      writeFileSync(live, readFileSync(live).fill(0x42, 0, 100));
      writeFileSync(`${live}-wal`, 'commits');
      const before = liveBytes();
      const refused = restoreStoreSnapshot({
        projectRoot: env.tempDir,
        cwd: env.tempDir,
        snapshot: snap,
        beforeSwap: () => {
          expect(existsSync(`${live}-wal`)).toBe(false);
          throw new Error('rename refused');
        },
      });
      await expect(refused).rejects.toThrow(
        /rename refused; nothing was replaced, and the store as it was is kept as backup pre-restore-.*cleo\.db-wal\.pre-restore-/,
      );
      expect(liveBytes()).toEqual(before);
      expect(staged()).toEqual([]);
    });

    it('a failure after the swap says that the store was replaced and where it is kept', async () => {
      const write = restoreMarker.writeStoreRestoreIntentMarker;
      vi.spyOn(restoreMarker, 'writeStoreRestoreIntentMarker').mockImplementation((marker) => {
        if (marker.state === 'committed') throw diskError('ENOSPC', live);
        write(marker);
      });
      await expect(restore({ snapshot: snap })).rejects.toThrow(
        /ENOSPC.*cleo\.db was already replaced from .*, and the store as it was is kept as backup pre-restore-/,
      );
      expect(taskIds(live)).toEqual(['T001']);
    });

    it('an emptied store beside its WAL is called damaged, and no undo is offered', async () => {
      writeFileSync(live, '');
      writeFileSync(`${live}-wal`, Buffer.alloc(4096, 1));
      const before = liveBytes();
      const result = await restore({ snapshot: snap });
      expect(result).toMatchObject({ restored: true, undo: null });
      expect(result.undoNote).toBeUndefined();
      expect(result.damaged?.next).not.toContain('nothing was replaced');
      expect(keptBytes(result.kept?.backupId)).toEqual(before);
    });

    it('a broken WAL of the store is told, with the undo and when it is undone', async () => {
      const db = new DatabaseSync(live);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE late (v);');
      const [main, wal] = [readFileSync(live), readFileSync(`${live}-wal`)];
      db.close();
      wal.fill(0, 32 + 16, 32 + 24); // the checksum of its first frame
      writeFileSync(live, main);
      writeFileSync(`${live}-wal`, wal);

      const result = await restore({ snapshot: snap });
      const kept = result.kept;
      expect(result.undo).toBe(`cleo restore backup --id ${kept?.backupId}`);
      expect(result.damaged?.files).toEqual([kept?.path, ...(kept?.sidecars ?? [])]);
      expect(result.damaged?.next).toContain('without the commits that SQLite cannot read');
      for (const dryRun of [true, false])
        expect(await restore({ backupId: kept?.backupId, dryRun })).toMatchObject({
          partial: true,
          warnings: [expect.stringContaining('is damaged: the commits')],
        });
    });

    it('a store that changed after the keep is not replaced', async () => {
      vi.spyOn(repairFiles, 'probeStoreHolders')
        .mockResolvedValueOnce({ state: 'free' })
        .mockImplementationOnce(async () => {
          writeFileSync(`${live}-wal`, 'written by another program');
          return { state: 'free' };
        });
      await expect(restore({ snapshot: snap })).rejects.toThrow(/E_RESTORE_RACED/);
      expect(readFileSync(`${live}-wal`, 'utf8')).toBe('written by another program');
    });
  });

  it.skipIf(process.platform === 'win32')(
    'seeing nobody proves nothing for a file that other users can write (T16479)',
    () => {
      // /tmp itself is open to everyone; the usual test folder may not be.
      const dir = mkdtempSync('/tmp/cleo-unseen-');
      try {
        const file = join(dir, 'cleo.db');
        writeFileSync(file, '');
        const reason = (folder: number, mode: number) => {
          chmodSync(dir, folder);
          chmodSync(file, mode);
          return repairFiles.unseenHolderReason([file]);
        };
        expect(reason(0o755, 0o600)).toBeNull();
        expect(reason(0o700, 0o644)).toBeNull();
        expect(reason(0o755, 0o644)).toBeNull();
        expect(reason(0o700, 0o666)).toBeNull();
        expect(reason(0o755, 0o666)).toMatch(/other users can write to .*\(mode 0666\)/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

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
