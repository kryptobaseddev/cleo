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

import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SESSION_END_COOLDOWN_MS,
  findRecentVerifiedSnapshot,
  requestSessionEndSnapshot,
  resolveSessionEndCooldownMs,
  snapshotAfterSessionEnd,
} from '../../sessions/session-end-snapshot.js';
import { openProcessKeepReason, probeOpenBackupFiles } from '../backup-open-files.js';
import {
  type BackupPruneOptions,
  PRUNE_RECEIPTS_DIR_NAME,
  runBackupPrune,
} from '../backup-prune.js';
import {
  DEFAULT_BACKUP_MAX_BYTES_CEILING,
  enforceBackupByteCap,
  normalizeBackupStamp,
  resolveBackupMaxBytes,
  rotateBackupDir,
} from '../backup-sidecar.js';

vi.mock(import('node:fs'), async (original) => {
  const fs = await original();
  return { ...fs, readdirSync: vi.fn(fs.readdirSync), readFileSync: vi.fn(fs.readFileSync) };
});
vi.mock(import('node:child_process'), async (original) => {
  const cp = await original();
  return { ...cp, spawnSync: vi.fn(cp.spawnSync) };
});

const noOpen = () => ({ openPaths: new Set<string>(), holdersByPath: new Map(), error: null });

async function applyPreview(opts: BackupPruneOptions) {
  const { planHash } = await runBackupPrune(opts);
  return runBackupPrune({ ...opts, dryRun: false, planHash });
}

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
  it('quarantines future stamps in both prune and automatic rotation', async () => {
    const real = 'tasks-20260102-010000.db';
    const skewed = 'tasks-20990101-000000.db';
    for (const name of ['tasks-20260101-010000.db', real, skewed])
      seedSqliteSnapshot(join(backupDir, name));
    const plan = await runBackupPrune({
      projectRoot: root,
      maxBytes: 1,
      maxCount: 0,
      openFilesProbe: noOpen,
    });
    const cap = enforceBackupByteCap(backupDir, 1, { openFilesProbe: noOpen });
    for (const removals of [plan.wouldRemove, cap.removed]) {
      expect(removals.map((r) => r.set)).toEqual(['vacuum-20260101-010000']);
      expect(removals[0]?.coveredBy).toEqual({ 'cleo.db': real });
    }
    expect(existsSync(join(backupDir, real))).toBe(true);
    expect(existsSync(join(backupDir, skewed))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'never uses a newer symlink as coverage for its only copy',
    async () => {
      const real = join(backupDir, 'tasks-20260101-010000.db');
      seedSqliteSnapshot(real);
      symlinkSync(real, join(backupDir, 'tasks-20260102-010000.db'));
      const plan = await runBackupPrune({ projectRoot: root, maxBytes: 1, openFilesProbe: noOpen });
      expect(plan.wouldRemove).toEqual([]);
      expect(enforceBackupByteCap(backupDir, 1, { openFilesProbe: noOpen }).removed).toEqual([]);
      expect(existsSync(real)).toBe(true);
    },
  );

  it('orders ISO UTC milliseconds and local stamps on one timeline in UTC-8', async () => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    try {
      const iso = '2026-01-02T12-00-00-123Z';
      expect(normalizeBackupStamp(iso)).toBe(Date.parse('2026-01-02T12:00:00.123Z'));
      expect(normalizeBackupStamp('20260102-050000')).toBe(Date.parse('2026-01-02T13:00:00Z'));
      expect(normalizeBackupStamp('20260230-050000')).toBeNull();
      seedSqliteSnapshot(join(backupDir, 'tasks-20260102-050000.db'));
      seedSqliteSnapshot(join(backupDir, 'cleo.db.snapshot-' + iso));
      const plan = await runBackupPrune({ projectRoot: root, maxBytes: 1, openFilesProbe: noOpen });
      expect(plan.wouldRemove.map((r) => r.set)).toEqual(['snapshot-' + iso]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reserves safety and ISO sets and their sidecars for explicit prune', async () => {
    const ids = ['safety-20260101-010000', 'snapshot-2026-01-02T01-00-00-000Z'];
    for (const id of ids) {
      seedSqliteSnapshot(join(backupDir, 'cleo.db.' + id));
      writeFileSync(join(backupDir, id + '.meta.json'), '{}');
    }
    seedSqliteSnapshot(join(backupDir, 'tasks-20260104-010000.db'));
    const cap = enforceBackupByteCap(backupDir, 1, { openFilesProbe: noOpen });
    expect(cap.removed).toEqual([]);
    for (const kind of ['snapshot', 'safety']) {
      expect(rotateBackupDir(backupDir, 0, kind, { openFilesProbe: noOpen }).deleted).toEqual([]);
    }
    const applied = await applyPreview({ projectRoot: root, maxBytes: 1, openFilesProbe: noOpen });
    expect(applied.removed.map((r) => r.set)).toEqual(ids);
    expect(applied.removed.every((r) => r.files.length === 2)).toBe(true);
  });

  it('fails closed on unreadable Linux fd directories', () => {
    const file = join(backupDir, 'tasks-20260101-010000.db');
    seedSqliteSnapshot(file);
    const platform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      vi.mocked(readFileSync).mockReturnValueOnce('proc /proc proc rw 0 0');
      vi.mocked(readdirSync)
        .mockImplementationOnce(() => ['123'])
        .mockImplementationOnce(() => {
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        });
      const probe = probeOpenBackupFiles([file]);
      expect(probe.error).toMatch(/denied/);
      expect(probe.openPaths.has(file)).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
      vi.mocked(readFileSync).mockReset();
      vi.mocked(readdirSync).mockReset();
    }
  });

  it('batches Windows probes and fails closed on incomplete output', () => {
    const files = ['tasks-20260101-010000.db', 'tasks-20260102-010000.db'].map((n) =>
      join(backupDir, n),
    );
    for (const file of files) seedSqliteSnapshot(file);
    const platform = process.platform;
    const response = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      vi.mocked(spawnSync)
        .mockClear()
        .mockReturnValue({ ...response, stdout: '01' });
      expect(probeOpenBackupFiles(files).openPaths).toEqual(new Set([files[1]]));
      expect(spawnSync).toHaveBeenCalledTimes(1);
      vi.mocked(spawnSync).mockReturnValue({ ...response, stdout: '0' });
      expect(probeOpenBackupFiles(files).openPaths).toEqual(new Set(files));
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
      vi.mocked(spawnSync).mockReset();
    }
  });

  it('prunes burst duplicates by age spacing, enforces count cap, and enforces total byte budget', async () => {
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
    const agePlan = await runBackupPrune({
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
    const countPlan = await runBackupPrune({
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
    const bytePlan = await runBackupPrune({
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

  it('never deletes the newest verified snapshot even when a newer corrupt copy exists and caps are 0/1', async () => {
    seedSqliteSnapshot(join(backupDir, 'tasks-20261224-080000.db'));
    seedSqliteSnapshot(join(backupDir, 'tasks-20261225-074900.db'));
    // Newer but corrupt copy — must NOT count as covering the 07:49 verified copy.
    writeFileSync(join(backupDir, 'tasks-20261225-084100.db'), 'corrupt-not-sqlite');

    const result = await applyPreview({
      projectRoot: root,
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
    const inspectChild = (paths: readonly string[]) => {
      if (process.platform === 'linux') {
        // Bound procfs to the real fixture child. Other users' processes may be hidden on CI.
        vi.mocked(readFileSync).mockReturnValueOnce('proc /proc proc rw 0 0');
        vi.mocked(readdirSync).mockImplementationOnce(() => [String(child.pid)]);
      }
      return probeOpenBackupFiles(paths);
    };
    try {
      // Direct open-file probe sees the exact held file and its holder PID.
      const probed = inspectChild([heldOld, unheldOld, newest]);
      expect(probed.error).toBeNull();
      expect(probed.openPaths.has(heldOld)).toBe(true);
      expect(probed.openPaths.has(unheldOld)).toBe(false);
      if (child.pid !== undefined && process.platform !== 'win32') {
        expect(probed.holdersByPath.get(heldOld)).toContain(child.pid);
      }

      // 1. runBackupPrune --apply removes unheldOld, keeps heldOld and newest.
      const pruned = await applyPreview({
        projectRoot: root,
        openFilesProbe: inspectChild,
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
      const capResult = enforceBackupByteCap(backupDir, 1, { openFilesProbe: inspectChild });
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
    const afterClose = await applyPreview({
      projectRoot: root,
      openFilesProbe: inspectChild,
      maxCount: 1,
      maxBytes: 1,
      now: () => new Date(2026, 11, 25, 9, 0, 0).getTime(),
    });
    expect(afterClose.removed.map((r) => r.set)).toEqual(['vacuum-20261220-080000']);
    expect(existsSync(heldOld)).toBe(false);
  });

  it('fails closed when the open-process probe is unavailable and protects rotateBackupDir', async () => {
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

    const prune = await applyPreview({
      projectRoot: root,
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

  it('recognizes legacy ISO snapshot stamps and caps default maxBytes at DEFAULT_BACKUP_MAX_BYTES_CEILING', async () => {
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

    const plan = await applyPreview({
      projectRoot: root,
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
  it('requires newer coverage by mtime and keeps pre-cleo and recent legacy backups', async () => {
    const now = Date.UTC(2026, 11, 25);
    const seed = (file: string, days: number) => {
      seedSqliteSnapshot(file);
      const when = new Date(now - days * 86400000);
      utimesSync(file, when, when);
    };
    // Even a later filename cannot prove coverage if the copy's mtime predates the backup.
    seed(join(backupDir, 'tasks-20261224-010000.db'), 54);
    seed(join(cleoDir, 'cleo.db.bak-later'), 40);
    seed(join(cleoDir, 'cleo.db.bak-boundary'), 30);
    seed(join(cleoDir, 'cleo.db.bak-new'), 1);
    seed(join(cleoDir, 'tasks-pre-cleo.db.bak'), 100);
    seed(join(cleoDir, 'cleo.db.bak-old'), 90);
    const plan = await runBackupPrune({
      projectRoot: root,
      now: () => now,
      maxBytes: 1,
      openFilesProbe: noOpen,
    });
    expect(plan.wouldRemove.map((r) => r.set)).toEqual(['legacy-bak:cleo.db.bak-old']);
    expect(plan.kept.map((r) => r.set)).toContain('legacy-bak:cleo.db.bak-later');
    expect(plan.kept.map((r) => r.set)).toContain('legacy-bak:tasks-pre-cleo.db.bak');
    expect(plan.kept.map((r) => r.set)).not.toContain('legacy-bak:cleo.db.bak-boundary');
    expect(plan.kept.map((r) => r.set)).not.toContain('legacy-bak:cleo.db.bak-new');
  });

  it('rejects changed plans, including same-size replacements', async () => {
    const old = join(backupDir, 'tasks-20260101-010000.db');
    seedSqliteSnapshot(old);
    seedSqliteSnapshot(join(backupDir, 'tasks-20260102-010000.db'));
    const opts = { projectRoot: root, maxBytes: 1, openFilesProbe: noOpen };
    const { planHash } = await runBackupPrune(opts);
    renameSync(old, old + '.saved');
    seedSqliteSnapshot(old);
    await expect(runBackupPrune({ ...opts, dryRun: false, planHash })).rejects.toThrow(/plan/i);
    expect(existsSync(old)).toBe(true);
  });

  it('refuses apply while the snapshot gate is held', async () => {
    const old = join(backupDir, 'tasks-20260101-010000.db');
    seedSqliteSnapshot(old);
    seedSqliteSnapshot(join(backupDir, 'tasks-20260102-010000.db'));
    mkdirSync(join(backupDir, '.snapshot-gate.lock'));
    await expect(
      applyPreview({ projectRoot: root, maxBytes: 1, openFilesProbe: noOpen }),
    ).rejects.toThrow(/lock/);
    expect(existsSync(old)).toBe(true);
  });

  it('writes receipt intent before unlinking any snapshot', async () => {
    const old = join(backupDir, 'tasks-20260101-010000.db');
    seedSqliteSnapshot(old);
    seedSqliteSnapshot(join(backupDir, 'tasks-20260102-010000.db'));
    writeFileSync(join(backupDir, PRUNE_RECEIPTS_DIR_NAME), 'unwritable');
    await expect(
      applyPreview({ projectRoot: root, maxBytes: 1, openFilesProbe: noOpen }),
    ).rejects.toThrow();
    expect(existsSync(old)).toBe(true);
  });

  it('dry-run lists exact sizes and deletes nothing; apply removes covered sets and legacy .bak-* with a durable receipt', async () => {
    const oldSnap = join(backupDir, 'tasks-20261220-080000.db');
    const newest = join(backupDir, 'tasks-20261225-084100.db');
    const legacyBak = join(cleoDir, 'cleo.db.bak-20261101-120000');
    seedSqliteSnapshot(oldSnap, 60);
    seedSqliteSnapshot(newest, 60);
    seedSqliteSnapshot(legacyBak, 80);
    const old = new Date('2026-11-01T12:00:00Z');
    utimesSync(legacyBak, old, old);

    const oldBytes = statSync(oldSnap).size;
    const bakBytes = statSync(legacyBak).size;
    const newestBytes = statSync(newest).size;

    // 1. Dry-run preview: reports sizes, touches nothing, writes no receipt.
    const dry = await runBackupPrune({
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
    const applied = await runBackupPrune({
      dryRun: false,
      planHash: dry.planHash,
      projectRoot: root,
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
    const secondPrune = await applyPreview({
      projectRoot: root,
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

  it('still attempts the required snapshot and daily prune if the cooldown generation read fails', async () => {
    rmSync(join(cleoDir, 'cleo.db'));
    const { getDb } = await import('../sqlite.js');
    await getDb(root);
    const backup = await import('../sqlite-backup.js');
    const { AUTO_AUDIT_PRUNE_STAMP } = await import('../../audit-prune.js');
    const generation = vi.spyOn(backup, 'readProjectSnapshotGeneration');
    try {
      generation.mockRejectedValueOnce(new Error('generation unavailable'));
      const result = await snapshotAfterSessionEnd(root);
      expect(result?.snapshotted).toContain('tasks');
      expect(existsSync(join(cleoDir, 'logs', AUTO_AUDIT_PRUNE_STAMP))).toBe(true);
    } finally {
      generation.mockRestore();
    }
  });

  it('backs up SQL writes made 25 minutes inside the cooldown even when the gate generation is unchanged', async () => {
    rmSync(join(cleoDir, 'cleo.db'));
    const { getDb } = await import('../sqlite.js');
    await getDb(root);
    const first = await requestSessionEndSnapshot(root);
    expect(first.result?.snapshotted).toContain('tasks');
    const writer = new DatabaseSync(join(cleoDir, 'cleo.db'));
    writer.exec('CREATE TABLE after_snapshot (v INTEGER); INSERT INTO after_snapshot VALUES (42)');
    writer.close();
    const now = () => Date.now() + 25 * 60_000;
    const next = await requestSessionEndSnapshot(root, { now });
    expect(next.result?.snapshotted).toContain('tasks');
    const newest = readdirSync(backupDir)
      .filter((n) => n.startsWith('tasks-') && n.endsWith('.db'))
      .sort()
      .pop();
    const copy = new DatabaseSync(join(backupDir, newest ?? ''), { readOnly: true });
    try {
      expect(copy.prepare('SELECT v FROM after_snapshot').get()?.v).toBe(42);
    } finally {
      copy.close();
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

    // Make the daily prune due again without changing the snapshot's source database.
    const { AUTO_AUDIT_PRUNE_STAMP } = await import('../../audit-prune.js');
    const pruneStamp = join(cleoDir, 'logs', AUTO_AUDIT_PRUNE_STAMP);
    rmSync(pruneStamp);

    // Repeated session ends within the short window (e.g. 5 minutes later,
    // default cooldown 30 min) MUST reuse/skip instead of writing more copies.
    const fiveMinLater = Date.now() + 5 * 60_000;
    const second = await requestSessionEndSnapshot(root, { now: () => fiveMinLater });
    expect(second.mode).toBe('reused');
    expect(existsSync(pruneStamp)).toBe(true);
    expect(
      findRecentVerifiedSnapshot(
        backupDir,
        DEFAULT_SESSION_END_COOLDOWN_MS,
        fiveMinLater,
        (second.seenGeneration ?? 0) + 1,
      ),
    ).toBeNull();
    expect(
      findRecentVerifiedSnapshot(backupDir, DEFAULT_SESSION_END_COOLDOWN_MS, fiveMinLater, null),
    ).toBeNull();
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
    expect(
      findRecentVerifiedSnapshot(backupDir, DEFAULT_SESSION_END_COOLDOWN_MS, Date.now(), 1),
    ).toBeNull();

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
