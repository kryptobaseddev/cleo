/**
 * T14867 AC1: `cleo backup import` writes its errors by hand to stderr, so
 * they skipped the shared error envelope. Each one now carries `retryable`
 * and `fix`, like every other CLI JSON error. Runs the real handler against
 * real temp files (backup-import.test.ts is quarantined).
 *
 * @task T14867
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backupCommand } from '../backup.js';

let dir: string;
let project: string;
let prevCwd: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleo-backup-recovery-'));
  project = path.join(dir, 'project');
  fs.mkdirSync(path.join(project, '.cleo'), { recursive: true });
  prevCwd = process.cwd();
  process.chdir(project);
  for (const k of ['CLEO_DIR', 'CLEO_PROJECT_ROOT', 'CLEO_ROOT', 'CLEO_HOME']) {
    savedEnv[k] = process.env[k];
  }
  process.env['CLEO_PROJECT_ROOT'] = project;
  process.env['CLEO_ROOT'] = project;
  process.env['CLEO_DIR'] = path.join(project, '.cleo');
  process.env['CLEO_HOME'] = path.join(dir, 'home');
  process.exitCode = undefined;
});

afterEach(() => {
  process.chdir(prevCwd);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  process.exitCode = undefined;
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function runImport(
  bundle: string,
  extra: Record<string, unknown> = {},
): Promise<{
  exitCode: number | string | undefined;
  error: { code?: number; codeName?: string; message?: string; retryable?: boolean; fix?: unknown };
}> {
  const importCmd = backupCommand.subCommands?.['import'];
  if (!importCmd || typeof importCmd !== 'object' || !('run' in importCmd)) {
    throw new Error('backup import subcommand not found');
  }
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  await (
    importCmd as {
      run: (ctx: { args: Record<string, unknown>; rawArgs: string[] }) => Promise<void>;
    }
  ).run({ args: { bundle, force: false, ...extra }, rawArgs: [] });
  const written = [...stderrSpy.mock.calls, ...stdoutSpy.mock.calls]
    .map((c) => String(c[0]))
    .join('');
  stderrSpy.mockRestore();
  stdoutSpy.mockRestore();
  const line = written
    .split('\n')
    .find((l) => l.includes('"success":false') || l.includes('"success": false'));
  const parsed = JSON.parse(line ?? '{}') as { error?: Record<string, unknown> };
  return { exitCode: process.exitCode, error: parsed.error ?? {} };
}

describe('T14867 AC1: backup import error envelopes carry retryable and fix', () => {
  it('E_DATA_EXISTS carries retryable and the --force retry', async () => {
    fs.writeFileSync(path.join(project, '.cleo', 'tasks.db'), 'existing');
    // A path with a space proves the fix quotes the caller's bundle path.
    fs.mkdirSync(path.join(dir, 'my bundles'));
    const bundle = path.join(dir, 'my bundles', 'legacy.cleobundle.tar.gz');
    fs.writeFileSync(bundle, 'not a bundle');
    const { exitCode, error } = await runImport(bundle, { 'confirm-owner-store': true });
    expect(exitCode).toBe(78);
    expect(error.codeName).toBe('E_DATA_EXISTS');
    expect(typeof error.retryable).toBe('boolean');
    expect(error.retryable).toBe(false);
    // Agents run a fix verbatim: it snapshots the live data first, and `&&`
    // runs the overwrite only when that snapshot succeeded. The import is the
    // caller's own command: bundle path shell-quoted, flags kept.
    expect(error.fix).toBe(
      `cleo backup add --global --note 'before backup import' && cleo backup import '${bundle}' --force --confirm-owner-store`,
    );
    // Never a bare destructive overwrite.
    expect(String(error.fix)).not.toMatch(/^cleo backup import/);
    expect(error.message).toContain('snapshot it first');
  });

  it('an unreadable bundle error carries retryable and a fix field', async () => {
    const bundle = path.join(dir, 'legacy.cleobundle.tar.gz');
    fs.writeFileSync(bundle, 'not a bundle');
    const { exitCode, error } = await runImport(bundle, {
      force: true,
      'confirm-owner-store': true,
    });
    expect(exitCode).not.toBe(0);
    expect(exitCode).toBeDefined();
    expect(typeof error.retryable).toBe('boolean');
    expect('fix' in error).toBe(true);
  });
});
