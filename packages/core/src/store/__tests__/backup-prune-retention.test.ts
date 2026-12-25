/**
 * Tests for T15784 — bounded snapshot retention (count, age spacing, byte
 * budget, newest-verified and open-process protection), receipted backup
 * pruning, and session-end short-window snapshot reuse.
 *
 * All fixtures live in isolated temp directories — never touches any live
 * `.cleo/*.db`.
 *
 * @task T15784
 */

import { type ChildProcess, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SESSION_END_COOLDOWN_MS,
  findRecentVerifiedSnapshot,
  requestSessionEndSnapshot,
  resolveSessionEndCooldownMs,
  snapshotAfterSessionEnd,
} from '../../sessions/session-end-snapshot.js';
import { openProcessKeepReason, probeOpenBackupFiles } from '../backup-open-files.js';
import { PRUNE_RECEIPTS_DIR_NAME, runBackupPrune } from '../backup-prune.js';
import {
  DEFAULT_BACKUP_MAX_BYTES_CEILING,
  enforceBackupByteCap,
  resolveBackupMaxBytes,
  rotateBackupDir,
} from '../backup-sidecar.js';

let root: string;
let cleoDir: string;
let backupDir: string;
let savedCleoDirEnv: string | undefined;
let savedCleoRootEnv: string | undefined;
const spawnedChildren: ChildProcess[] = [];

/** Create a small valid SQLite snapshot database with padded rows. */
function seedSqliteSnapshot(filePath: string, rows = 40): void {
  const db = new DatabaseSync(filePath);
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO t (body) VALUES (?)');
  for (let i = 0; i < rows; i++) insert.run('x'.repeat(250));
  db.close();
}

/** Spawn a real child Node process holding an open read descriptor on `filePath`. */
async function holdFileOpenInChild(filePath: string): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    [
      '-e',
      "const fs = require('node:fs'); const fd = fs.openSync(process.argv[1], 'r'); process.stdout.write('READY\\n'); setInterval(() => { if (fd < 0) process.exit(0); }, 1000);",
      filePath,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  spawnedChildren.push(child);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child did not signal READY in time')), 5_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').includes('READY')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`child exited early with code ${code}`));
    });
  });
  return child;
}

/** Terminate any spawned child process cleanly. */
async function killChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.killed) return;
  await new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resolve();
    }, 2_000);
  });
}

beforeEach(() => {
  savedCleoDirEnv = process.env['CLEO_DIR'];
  savedCleoRootEnv = process.env['CLEO_ROOT'];
  // Vitest fork pins CLEO_DIR/CLEO_ROOT to its sandbox; clear so projectRoot resolves cleanly.
  delete process.env['CLEO_DIR'];
  delete process.env['CLEO_ROOT'];
  root = mkdtempSync(join(tmpdir(), 'cleo-t15784-'));
  cleoDir = join(root, '.cleo');
  backupDir = join(cleoDir, 'backups', 'sqlite');
  mkdirSync(backupDir, { recursive: true });
  seedSqliteSnapshot(join(cleoDir, 'cleo.db'));
});

afterEach(async () => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop();
    if (child) await killChild(child);
  }
  if (savedCleoDirEnv === undefined) delete process.env['CLEO_DIR'];
  else process.env['CLEO_DIR'] = savedCleoDirEnv;
  if (savedCleoRootEnv === undefined) delete process.env['CLEO_ROOT'];
  else process.env['CLEO_ROOT'] = savedCleoRootEnv;
  rmSync(root, { recursive: true, force: true });
});

describe('T15784 AC1 — bounded retention (count, age spacing, byte budget, newest verified, open process)', () => {
  it('prunes burst duplicates by age spacing, enforces count cap, and enforces total byte budget', () => {
    // 4 burst snapshots in the same 15-minute bucket (08:01..08:04) plus
    // spaced hourly & daily snapshots across 4 days.
    const burst = [
      'tasks-20261225-080100.db',
      'tasks-20261225-080200.db',
      'tasks-20261225-080300.db',
      'tasks-20261225-080400.db',
    ];
    const spaced = [
      'tasks-20261222-090000.db',
      'tasks-20261223-090000.db',
      'tasks-20261224-090000.db',
      'tasks-20261225-060000.db',
      'tasks-20261225-070000.db',
    ];
    for (const f of [...spaced, ...burst]) seedSqliteSnapshot(join(backupDir, f));

    // 1. Age spacing alone (generous count and byte budget): 4th calendar day
    //    (20261222, since daily=3) and burst[0..2] (same quarter-hour) are pruned.
    const agePlan = runBackupPrune({
      projectRoot: root,
      dryRun: true,
      maxCount: 20,
      maxBytes: 100 * 1024 * 1024,
      now: () => new Date(2026, 11, 25, 8, 5, 0).getTime(),
      openFilesProbe: () => ({ openPaths: new Set(), holdersByPath: new Map(), error: null }),
    });
    expect(agePlan.wouldRemove.map((r) => [r.set, r.reason])).toEqual([
      ['vacuum-20261222-090000', 'age-spacing'],
      ['vacuum-20261225-080100', 'age-spacing'],
      ['vacuum-20261225-080200', 'age-spacing'],
      ['vacuum-20261225-080300', 'age-spacing'],
    ]);
    expect(agePlan.kept.map((k) => k.set)).toContain('vacuum-20261225-080400');

    // 2. Count cap = 3 trims 2 more oldest spaced snapshots after age spacing (5 -> 3).
    const countPlan = runBackupPrune({
      projectRoot: root,
      dryRun: true,
      maxCount: 3,
      maxBytes: 100 * 1024 * 1024,
      now: () => new Date(2026, 11, 25, 8, 5, 0).getTime(),
      openFilesProbe: () => ({ openPaths: new Set(), holdersByPath: new Map(), error: null }),
    });
    expect(countPlan.kept).toHaveLength(3);
    expect(countPlan.wouldRemove.filter((r) => r.reason === 'count-cap')).toHaveLength(2);

    // 3. Byte budget smaller than 2 snapshots trims down to the newest verified snapshot.
    const singleSize = statSync(join(backupDir, 'tasks-20261225-080400.db')).size;
    const bytePlan = runBackupPrune({
      projectRoot: root,
      dryRun: true,
      maxCount: 20,
      maxBytes: singleSize + 100,
      now: () => new Date(2026, 11, 25, 8, 5, 0).getTime(),
      openFilesProbe: () => ({ openPaths: new Set(), holdersByPath: new Map(), error: null }),
    });
    expect(bytePlan.kept.map((k) => k.set)).toEqual(['vacuum-20261225-080400']);
    expect(bytePlan.summary.totalAfterBytes).toBeLessThanOrEqual(singleSize + 100);
    expect(bytePlan.wouldRemove.some((r) => r.reason === 'byte-cap')).toBe(true);
  });

  it('never deletes the newest verified snapshot even when a newer corrupt copy exists and caps are 0/1', () => {
    seedSqliteSnapshot(join(backupDir, 'tasks-20261224-080000.db'));
    seedSqliteSnapshot(join(backupDir, 'tasks-20261225-074900.db'));
    // Newer but corrupt copy — must NOT count as covering the 07:49 verified copy.
    writeFileSync(join(backupDir, 'tasks-20261225-084100.db'), 'corrupt-not-sqlite');

    const result = runBackupPrune({
      projectRoot: root,
      dryRun: false,
      maxCount: 0,
      maxBytes: 1,
      now: () => new Date(2026, 11, 25, 9, 0, 0).getTime(),
      openFilesProbe: () => ({ openPaths: new Set(), holdersByPath: new Map(), error: null }),
    });

    // Only the oldest (20261224) is removed, covered by 20261225-074900.
    expect(result.removed.map((r) => r.set)).toEqual(['vacuum-20261224-080000']);
    expect(result.removed[0]?.coveredBy).toEqual({ 'cleo.db': 'tasks-20261225-074900.db' });
    expect(existsSync(join(backupDir, 'tasks-20261224-080000.db'))).toBe(false);
    // Newest verified snapshot MUST survive.
    expect(existsSync(join(backupDir, 'tasks-20261225-074900.db'))).toBe(true);
    expect(result.kept).toContainEqual(
      expect.objectContaining({
        set: 'vacuum-20261225-074900',
        reason: 'newest verified snapshot of cleo.db',
      }),
    );
  });

  it('never deletes a snapshot held open by a live OS process (real child fd + enforceBackupByteCap + rotateBackupDir)', async () => {
    const heldOld = join(backupDir, 'tasks-20261220-080000.db');
    const unheldOld = join(backupDir, 'tasks-20261221-080000.db');
    const newest = join(backupDir, 'tasks-20261225-084100.db');
    seedSqliteSnapshot(heldOld);
    seedSqliteSnapshot(unheldOld);
    seedSqliteSnapshot(newest);

    const child = await holdFileOpenInChild(heldOld);
    try {
      // Direct open-file probe sees the exact held file and its holder PID.
      const probed = probeOpenBackupFiles([heldOld, unheldOld, newest]);
      expect(probed.error).toBeNull();
      expect(probed.openPaths.has(heldOld)).toBe(true);
      expect(probed.openPaths.has(unheldOld)).toBe(false);
      if (child.pid !== undefined && process.platform !== 'win32') {
        expect(probed.holdersByPath.get(heldOld)).toContain(child.pid);
      }

      // 1. runBackupPrune --apply removes unheldOld, keeps heldOld and newest.
      const pruned = runBackupPrune({
        projectRoot: root,
        dryRun: false,
        maxCount: 1,
        maxBytes: 1,
        now: () => new Date(2026, 11, 25, 9, 0, 0).getTime(),
      });
      expect(existsSync(heldOld)).toBe(true);
      expect(existsSync(unheldOld)).toBe(false);
      expect(existsSync(newest)).toBe(true);
      expect(pruned.kept).toContainEqual(
        expect.objectContaining({
          set: 'vacuum-20261220-080000',
          reason: expect.stringMatching(/^held by open process/),
        }),
      );

      // 2. enforceBackupByteCap also keeps heldOld even at maxBytes=1.
      const capResult = enforceBackupByteCap(backupDir, 1);
      expect(existsSync(heldOld)).toBe(true);
      expect(capResult.kept).toContainEqual(
        expect.objectContaining({
          set: 'vacuum-20261220-080000',
          reason: expect.stringMatching(/^held by open process/),
        }),
      );
    } finally {
      await killChild(child);
    }

    // 3. Once the child closes the file, the next prune removes heldOld cleanly.
    const afterClose = runBackupPrune({
      projectRoot: root,
      dryRun: false,
      maxCount: 1,
      maxBytes: 1,
      now: () => new Date(2026, 11, 25, 9, 0, 0).getTime(),
    });
    expect(afterClose.removed.map((r) => r.set)).toEqual(['vacuum-20261220-080000']);
    expect(existsSync(heldOld)).toBe(false);
  });

  it('fails closed when the open-process probe is unavailable and protects rotateBackupDir', () => {
    const oldSnap = join(backupDir, 'cleo.db.snapshot-20261220-080000');
    const newSnap = join(backupDir, 'cleo.db.snapshot-20261225-080000');
    seedSqliteSnapshot(oldSnap);
    seedSqliteSnapshot(newSnap);

    const failProbe = (paths: readonly string[]) => ({
      openPaths: new Set(paths),
      holdersByPath: new Map<string, readonly number[]>(),
      error: 'open-process probe unavailable: simulated failure',
    });

    const rot = rotateBackupDir(backupDir, 1, 'snapshot', { openFilesProbe: failProbe });
    expect(rot.deleted).toEqual([]);
    expect(existsSync(oldSnap)).toBe(true);

    const prune = runBackupPrune({
      projectRoot: root,
      dryRun: false,
      maxCount: 1,
      maxBytes: 1,
      openFilesProbe: failProbe,
    });
    expect(prune.removed).toEqual([]);
    expect(existsSync(oldSnap)).toBe(true);
    expect(openProcessKeepReason(failProbe([oldSnap]), [oldSnap])).toContain(
      'open-process probe unavailable',
    );
  });

  it('recognizes legacy ISO snapshot stamps and caps default maxBytes at DEFAULT_BACKUP_MAX_BYTES_CEILING', () => {
    // Legacy ISO snapshot from Sep 28 plus a canonical newest snapshot.
    const legacyIso = join(backupDir, 'cleo.db.snapshot-2026-09-28T12-00-00-000Z');
    const legacyMeta = join(backupDir, 'snapshot-2026-09-28T12-00-00-000Z.meta.json');
    const newest = join(backupDir, 'tasks-20261225-084100.db');
    seedSqliteSnapshot(legacyIso);
    writeFileSync(
      legacyMeta,
      JSON.stringify({
        backupId: 'snapshot-2026-09-28T12-00-00-000Z',
        type: 'snapshot',
        timestamp: '2026-09-28T12:00:00.000Z',
        files: ['cleo.db'],
      }),
    );
    seedSqliteSnapshot(newest);

    const plan = runBackupPrune({
      projectRoot: root,
      dryRun: false,
      maxCount: 1,
      maxBytes: 1,
      now: () => new Date(2026, 11, 25, 9, 0, 0).getTime(),
      openFilesProbe: () => ({ openPaths: new Set(), holdersByPath: new Map(), error: null }),
    });
    expect(plan.removed.map((r) => r.set)).toEqual(['snapshot-2026-09-28T12-00-00-000Z']);
    expect(existsSync(legacyIso)).toBe(false);
    expect(existsSync(legacyMeta)).toBe(false);
    expect(existsSync(newest)).toBe(true);

    // Explicit backup.maxBytes overrides the ceiling.
    const huge = DEFAULT_BACKUP_MAX_BYTES_CEILING + 1024;
    writeFileSync(join(cleoDir, 'config.json'), JSON.stringify({ backup: { maxBytes: huge } }));
    expect(resolveBackupMaxBytes(backupDir)).toBe(huge);
  });
});

describe('T15784 AC2 — backup prune --dry-run sizes and --apply receipt + legacy cleo.db.bak-*', () => {
  it('dry-run lists exact sizes and deletes nothing; apply removes covered sets and legacy .bak-* with a durable receipt', () => {
    const oldSnap = join(backupDir, 'tasks-20261220-080000.db');
    const newest = join(backupDir, 'tasks-20261225-084100.db');
    const legacyBak = join(cleoDir, 'cleo.db.bak-20261101-120000');
    seedSqliteSnapshot(oldSnap, 60);
    seedSqliteSnapshot(newest, 60);
    seedSqliteSnapshot(legacyBak, 80);

    const oldBytes = statSync(oldSnap).size;
    const bakBytes = statSync(legacyBak).size;
    const newestBytes = statSync(newest).size;

    const noOpen = () => ({ openPaths: new Set<string>(), holdersByPath: new Map(), error: null });

    // 1. Dry-run preview: reports sizes, touches nothing, writes no receipt.
    const dry = runBackupPrune({
      projectRoot: root,
      dryRun: true,
      maxCount: 1,
      maxBytes: newestBytes + 100,
      now: () => new Date(2026, 11, 25, 9, 0, 0).getTime(),
      openFilesProbe: noOpen,
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.applied).toBe(false);
    expect(dry.receiptPath).toBeNull();
    expect(dry.receipt).toBeNull();
    expect(dry.removed).toEqual([]);
    expect(dry.wouldRemove).toHaveLength(2);
    expect(dry.summary.totalBeforeBytes).toBe(oldBytes + newestBytes + bakBytes);
    expect(dry.summary.reclaimableBytes).toBe(oldBytes + bakBytes);
    expect(dry.summary.reclaimedBytes).toBe(0);
    expect(existsSync(oldSnap)).toBe(true);
    expect(existsSync(legacyBak)).toBe(true);

    // 2. Apply: deletes oldSnap + legacyBak, writes durable receipt under prune-receipts/.
    const applied = runBackupPrune({
      projectRoot: root,
      dryRun: false,
      maxCount: 1,
      maxBytes: newestBytes + 100,
      now: () => new Date(2026, 11, 25, 9, 0, 0).getTime(),
      openFilesProbe: noOpen,
    });
    expect(applied.dryRun).toBe(false);
    expect(applied.applied).toBe(true);
    expect(applied.summary.reclaimedBytes).toBe(oldBytes + bakBytes);
    expect(applied.summary.totalAfterBytes).toBe(newestBytes);
    expect(existsSync(oldSnap)).toBe(false);
    expect(existsSync(legacyBak)).toBe(false);
    expect(existsSync(newest)).toBe(true);

    // Receipt exists on disk inside <backupDir>/prune-receipts/ and parses cleanly.
    expect(applied.receiptPath).not.toBeNull();
    expect(applied.receiptPath).toContain(PRUNE_RECEIPTS_DIR_NAME);
    expect(existsSync(applied.receiptPath ?? '')).toBe(true);
    const onDisk = JSON.parse(readFileSync(applied.receiptPath ?? '', 'utf-8')) as {
      receiptId: string;
      reclaimedBytes: number;
      removed: Array<{ set: string; bytes: number }>;
    };
    expect(onDisk.receiptId).toBe(applied.receipt?.receiptId);
    expect(onDisk.reclaimedBytes).toBe(oldBytes + bakBytes);
    expect(onDisk.removed.map((r) => r.set).sort()).toEqual([
      'legacy-bak:cleo.db.bak-20261101-120000',
      'vacuum-20261220-080000',
    ]);

    // Verify receipt does NOT permanently pin the covering snapshot (tasks-20261225-084100.db)
    // once a still-newer verified snapshot arrives later.
    const newer = join(backupDir, 'tasks-20261226-084100.db');
    seedSqliteSnapshot(newer, 60);
    const secondPrune = runBackupPrune({
      projectRoot: root,
      dryRun: false,
      maxCount: 1,
      maxBytes: 1,
      now: () => new Date(2026, 11, 26, 9, 0, 0).getTime(),
      openFilesProbe: noOpen,
    });
    expect(secondPrune.removed.map((r) => r.set)).toEqual(['vacuum-20261225-084100']);
    expect(existsSync(newest)).toBe(false);
    expect(existsSync(newer)).toBe(true);
  });
});

describe('T15784 AC3 — repeated session ends within a short window reuse/skip full copy', () => {
  const ENV_KEYS = [
    'CLEO_SESSION_END_SNAPSHOT',
    'CLEO_SESSION_END_SNAPSHOT_COOLDOWN_MS',
    'CLEO_HOME',
    'XDG_DATA_HOME',
    'CLEO_DIR',
    'CLEO_ROOT',
  ] as const;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    process.env['CLEO_SESSION_END_SNAPSHOT'] = 'inline';
    delete process.env['CLEO_SESSION_END_SNAPSHOT_COOLDOWN_MS'];
    process.env['CLEO_HOME'] = home;
    process.env['XDG_DATA_HOME'] = home;
    delete process.env['CLEO_DIR'];
    delete process.env['CLEO_ROOT'];
  });

  afterEach(async () => {
    try {
      const { closeDb } = await import('../sqlite.js');
      closeDb();
    } catch {
      /* ignore */
    }
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it('reuses/skips the full copy when repeated session ends land within the cooldown window, and takes a fresh copy after the window elapses', async () => {
    // Initialize a real project store via getDb in the isolated temp root.
    rmSync(join(cleoDir, 'cleo.db'), { force: true });
    const { getDb } = await import('../sqlite.js');
    await getDb(root);

    const listTasksSnaps = (): string[] =>
      readdirSync(backupDir)
        .filter((f) => /^tasks-\d{8}-\d{6}\.db$/.test(f))
        .sort();

    // First session end: writes one full snapshot.
    const first = await requestSessionEndSnapshot(root);
    expect(first.mode).toBe('inline');
    expect(first.result?.snapshotted).toContain('tasks');
    const afterFirst = listTasksSnaps();
    expect(afterFirst).toHaveLength(1);
    const firstSnapName = afterFirst[0] ?? '';

    // Repeated session ends within the short window (e.g. 5 minutes later,
    // default cooldown 30 min) MUST reuse/skip instead of writing more copies.
    const fiveMinLater = Date.now() + 5 * 60_000;
    const second = await requestSessionEndSnapshot(root, { now: () => fiveMinLater });
    expect(second.mode).toBe('reused');
    expect(second.reusedSnapshot).toBe(firstSnapName);
    expect(second.result?.skipped).toBe('covered');

    // Direct snapshotAfterSessionEnd within the window also skips a second copy.
    const third = await snapshotAfterSessionEnd(root, { now: () => fiveMinLater + 60_000 });
    expect(third?.skipped).toBe('covered');
    expect(listTasksSnaps()).toEqual(afterFirst);

    // Log recorded the reuse event.
    const logPath = join(cleoDir, 'logs', 'session-end-snapshot.log');
    expect(existsSync(logPath)).toBe(true);
    const logText = readFileSync(logPath, 'utf-8');
    expect(logText).toContain('"session-end-snapshot-reused"');

    // Once the cooldown window has elapsed, a subsequent session end writes a fresh snapshot.
    // Move the earlier snapshot to an earlier hour bucket too so age-spacing keeps both.
    const agedName = 'tasks-20261224-070000.db';
    const agedPath = join(backupDir, agedName);
    renameSync(join(backupDir, firstSnapName), agedPath);
    const backdated = new Date(Date.now() - DEFAULT_SESSION_END_COOLDOWN_MS - 60_000);
    utimesSync(agedPath, backdated, backdated);
    const fourth = await requestSessionEndSnapshot(root);
    expect(fourth.mode).toBe('inline');
    expect(fourth.result?.snapshotted).toContain('tasks');
    const afterFourth = listTasksSnaps();
    expect(afterFourth).toHaveLength(2);
    expect(afterFourth).toContain(agedName);
  });

  it('never reuses a corrupt recent snapshot and respects config backup.sessionEndCooldownMs', () => {
    const corrupt = join(backupDir, 'tasks-20261225-084000.db');
    writeFileSync(corrupt, 'not-a-sqlite-db');
    expect(findRecentVerifiedSnapshot(backupDir, DEFAULT_SESSION_END_COOLDOWN_MS)).toBeNull();

    // Config override works.
    expect(resolveSessionEndCooldownMs(root)).toBe(DEFAULT_SESSION_END_COOLDOWN_MS);
    writeFileSync(
      join(cleoDir, 'config.json'),
      JSON.stringify({ backup: { sessionEndCooldownMs: 60_000 } }),
    );
    expect(resolveSessionEndCooldownMs(root)).toBe(60_000);
    writeFileSync(
      join(cleoDir, 'config.json'),
      JSON.stringify({ backup: { sessionEndCooldownMs: 0 } }),
    );
    expect(resolveSessionEndCooldownMs(root)).toBe(0);
  });
});
