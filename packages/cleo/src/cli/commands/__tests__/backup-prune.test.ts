/**
 * CLI tests for `cleo backup prune` (T15784 AC2).
 *
 * Exercises the thin citty wrapper (`backupPruneSubCommand`) mounted on
 * `backupCommand`: `--dry-run` size preview, `--apply` removal + receipt,
 * flag validation (`--dry-run --apply`, invalid `--max-bytes`/`--max-count`).
 *
 * @task T15784
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backupCommand } from '../backup.js';
import { backupPruneSubCommand } from '../backup-prune.js';

// Exercise the CLI on closed fixture files even on Linux runners with restricted /proc.
vi.mock(import('@cleocode/core/store/backup-open-files.js'), async (original) => {
  const probes = await original();
  if (process.platform !== 'linux') return probes;
  return {
    ...probes,
    probeOpenBackupFiles: () => ({
      openPaths: new Set<string>(),
      holdersByPath: new Map(),
      error: null,
    }),
  };
});

let root: string;
let cleoDir: string;
let backupDir: string;
let savedCwd: string;
let savedCleoRoot: string | undefined;
let savedCleoDir: string | undefined;

/** Seed a small valid SQLite snapshot file. */
function seedDb(filePath: string, rows = 40): void {
  const db = new DatabaseSync(filePath);
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  const stmt = db.prepare('INSERT INTO t (body) VALUES (?)');
  for (let i = 0; i < rows; i++) stmt.run('x'.repeat(250));
  db.close();
}

/** Invoke `backupPruneSubCommand.run` and capture its JSON stdout/stderr envelope. */
async function invokePrune(
  args: Record<string, unknown>,
): Promise<{ stdout: string; stderr: string; exitCode: number | undefined }> {
  let stdout = '';
  let stderr = '';
  const prevExitCode = process.exitCode;
  process.exitCode = undefined;
  const stdoutSpy = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk: string | Uint8Array): boolean => {
      stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    });
  const stderrSpy = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation((chunk: string | Uint8Array): boolean => {
      stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    });
  try {
    const run = backupPruneSubCommand.run;
    if (typeof run !== 'function') throw new Error('backupPruneSubCommand.run missing');
    await run({
      args: { _: [], ...args } as never,
      rawArgs: [],
      cmd: backupPruneSubCommand,
      data: undefined,
    });
    return { stdout, stderr, exitCode: process.exitCode };
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    process.exitCode = prevExitCode;
  }
}

beforeEach(() => {
  savedCwd = process.cwd();
  savedCleoRoot = process.env['CLEO_ROOT'];
  savedCleoDir = process.env['CLEO_DIR'];
  root = mkdtempSync(join(tmpdir(), 'cleo-cli-backup-prune-'));
  cleoDir = join(root, '.cleo');
  backupDir = join(cleoDir, 'backups', 'sqlite');
  mkdirSync(backupDir, { recursive: true });
  seedDb(join(cleoDir, 'cleo.db'));
  process.env['CLEO_ROOT'] = root;
  process.env['CLEO_DIR'] = cleoDir;
  process.chdir(root);
});

afterEach(() => {
  process.chdir(savedCwd);
  if (savedCleoRoot === undefined) delete process.env['CLEO_ROOT'];
  else process.env['CLEO_ROOT'] = savedCleoRoot;
  if (savedCleoDir === undefined) delete process.env['CLEO_DIR'];
  else process.env['CLEO_DIR'] = savedCleoDir;
  rmSync(root, { recursive: true, force: true });
});

describe('cleo backup prune CLI (T15784 AC2)', () => {
  it('is mounted as backupCommand.subCommands.prune', () => {
    expect(backupCommand.subCommands).toBeDefined();
    expect((backupCommand.subCommands as Record<string, unknown>)['prune']).toBe(
      backupPruneSubCommand,
    );
  });

  it('--dry-run lists candidates with sizes without deleting files, and --apply removes them with a receipt', async () => {
    const oldSnap = join(backupDir, 'tasks-20261220-080000.db');
    const newest = join(backupDir, 'tasks-20261225-084100.db');
    const legacyBak = join(cleoDir, 'cleo.db.bak-20261101-120000');
    seedDb(oldSnap, 50);
    seedDb(newest, 50);
    seedDb(legacyBak, 50);
    const old = new Date('2026-11-01T12:00:00Z');
    utimesSync(legacyBak, old, old);

    const oldSize = statSync(oldSnap).size;
    const bakSize = statSync(legacyBak).size;

    // Dry-run
    const dryRun = await invokePrune({ 'dry-run': true, 'max-count': '1', json: true });
    expect(dryRun.exitCode).toBeUndefined();
    const dryEnvelope = JSON.parse(dryRun.stdout) as {
      success: boolean;
      data: {
        planHash: string;
        dryRun: boolean;
        applied: boolean;
        receiptPath: string | null;
        summary: { reclaimableBytes: number; reclaimedBytes: number; removeCount: number };
        wouldRemove: Array<{ set: string; bytes: number }>;
      };
    };
    expect(dryEnvelope.success).toBe(true);
    expect(dryEnvelope.data.dryRun).toBe(true);
    expect(dryEnvelope.data.applied).toBe(false);
    expect(dryEnvelope.data.receiptPath).toBeNull();
    expect(dryEnvelope.data.summary.removeCount).toBe(2);
    expect(dryEnvelope.data.summary.reclaimableBytes).toBe(oldSize + bakSize);
    expect(dryEnvelope.data.summary.reclaimedBytes).toBe(0);
    expect(existsSync(oldSnap)).toBe(true);
    expect(existsSync(legacyBak)).toBe(true);

    expect(dryEnvelope.data.planHash).toMatch(/^[a-f0-9]{64}$/);
    const applyRun = await invokePrune({
      apply: true,
      'plan-hash': dryEnvelope.data.planHash,
      'max-count': '1',
      json: true,
    });
    expect(applyRun.exitCode).toBeUndefined();
    const applyEnvelope = JSON.parse(applyRun.stdout) as {
      success: boolean;
      data: {
        dryRun: boolean;
        applied: boolean;
        receiptPath: string | null;
        summary: { reclaimedBytes: number; removeCount: number };
        removed: Array<{ set: string; bytes: number }>;
      };
    };
    expect(applyEnvelope.success).toBe(true);
    expect(applyEnvelope.data.dryRun).toBe(false);
    expect(applyEnvelope.data.applied).toBe(true);
    expect(applyEnvelope.data.summary.removeCount).toBe(2);
    expect(applyEnvelope.data.summary.reclaimedBytes).toBe(oldSize + bakSize);
    expect(applyEnvelope.data.receiptPath).toBeTruthy();
    expect(existsSync(applyEnvelope.data.receiptPath ?? '')).toBe(true);
    const receipt = JSON.parse(readFileSync(applyEnvelope.data.receiptPath ?? '', 'utf-8')) as {
      reclaimedBytes: number;
    };
    expect(receipt).toMatchObject({
      status: 'complete',
      planHash: dryEnvelope.data.planHash,
      planned: dryEnvelope.data.wouldRemove,
    });
    expect(receipt.reclaimedBytes).toBe(oldSize + bakSize);
    expect(existsSync(oldSnap)).toBe(false);
    expect(existsSync(legacyBak)).toBe(false);
    expect(existsSync(newest)).toBe(true);
  });

  it('refuses apply without the dry-run hash or with a stale hash', async () => {
    const old = join(backupDir, 'tasks-20260101-010000.db');
    seedDb(old);
    seedDb(join(backupDir, 'tasks-20260102-010000.db'));
    const opts = { apply: true, 'max-count': '1', json: true };
    expect((await invokePrune(opts)).exitCode).toBe(6);
    const stale = await invokePrune({ ...opts, 'plan-hash': '0'.repeat(64) });
    expect(stale.exitCode).toBeGreaterThan(0);
    expect(stale.stdout + stale.stderr).toContain('--dry-run');
    expect(existsSync(old)).toBe(true);
  });

  it('rejects conflicting --dry-run + --apply and invalid numeric flags with exit 6', async () => {
    const conflict = await invokePrune({ 'dry-run': true, apply: true, json: true });
    expect(conflict.exitCode).toBe(6);

    const badBytes = await invokePrune({ 'dry-run': true, 'max-bytes': 'not-a-size', json: true });
    expect(badBytes.exitCode).toBe(6);

    const badCount = await invokePrune({ 'dry-run': true, 'max-count': '-3', json: true });
    expect(badCount.exitCode).toBe(6);
  });
});
