/**
 * `cleo self-update` runs post-update maintenance in the CLI it just installed,
 * never in its own process (T13489).
 *
 * The running process imported the previous version's core before
 * `npm install -g` replaced it. Calling that in-memory `runUpgrade` ran the OLD
 * maintenance on 10.5 → 10.6 and rewrote tracked project files the new version
 * leaves alone.
 *
 * @task T13489
 */

import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parseArgs } from 'citty';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockRunUpgrade = vi.fn();
const mockCheckStorageMigration = vi.fn();
const mockSpawn = vi.fn();
const mockRunningStudio = vi.hoisted(() => vi.fn());
vi.mock('../../web-subsystem.js', () => ({ findRunningStudio: mockRunningStudio }));
const npmCalls: string[][] = [];
const cleoHome = mkdtempSync(join(tmpdir(), 'self-update-child-'));

vi.mock('@cleocode/core/internal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/internal')>()),
  runUpgrade: (...a: unknown[]) => mockRunUpgrade(...a),
  checkStorageMigration: (...a: unknown[]) => mockCheckStorageMigration(...a),
  getCleoHome: () => cleoHome,
  getRuntimeDiagnostics: async () => ({
    channel: 'stable',
    invocation: { script: '/usr/lib/node_modules/@cleocode/cleo/bin/cleo.js' },
  }),
  checkAllRegisteredProjects: async () => ({ summary: {}, global: {}, projects: [] }),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const execFile = Object.assign(vi.fn(), {
    [promisify.custom]: async (cmd: string, args: string[]) => {
      npmCalls.push([cmd, ...args]);
      if (args[0] === 'ls') {
        return {
          stdout: JSON.stringify({ dependencies: { '@cleocode/cleo': { version: '2026.10.5' } } }),
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    },
  });
  return { ...actual, execFile, spawn: (...a: unknown[]) => mockSpawn(...a) };
});

vi.mock('../../renderers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../renderers/index.js')>()),
  cliOutput: vi.fn(),
  cliError: vi.fn(),
  humanInfo: vi.fn(),
  humanWarn: vi.fn(),
}));

import { cliOutput, humanWarn } from '../../renderers/index.js';
import { selfUpdateCommand } from '../self-update.js';

async function run(argv: string[]): Promise<void> {
  const def = selfUpdateCommand as unknown as {
    args: Parameters<typeof parseArgs>[1];
    run: (ctx: { args: unknown; rawArgs: string[]; cmd: unknown }) => Promise<void>;
  };
  await def.run({ args: parseArgs(argv, def.args), rawArgs: argv, cmd: def });
}

beforeEach(() => {
  mockRunningStudio.mockReset().mockResolvedValue(undefined);
  mockRunUpgrade.mockReset();
  mockCheckStorageMigration.mockReset();
  mockCheckStorageMigration.mockReturnValue({
    migrationNeeded: false,
    currentEngine: 'sqlite',
    summary: 'SQLite storage active',
    fix: null,
    details: {
      todoJsonExists: false,
      todoJsonTaskCount: 0,
      archiveJsonExists: false,
      archiveJsonTaskCount: 0,
      sessionsJsonExists: false,
      sessionsJsonCount: 0,
      tasksDbExists: true,
      tasksDbSize: 4096,
      configEngine: 'sqlite',
    },
  });
  mockSpawn.mockReset();
  vi.mocked(cliOutput).mockReset();
  vi.mocked(humanWarn).mockReset();
  npmCalls.length = 0;
  mockSpawn.mockImplementation(() => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('close', 0));
    return child;
  });
});

describe('cleo self-update after installing a new version (T13489)', () => {
  it('runs post-update maintenance in the installed CLI, not this process', async () => {
    await run(['--version', '2026.10.7', '--no-check-projects', '--json']);

    expect(npmCalls).toContainEqual(['npm', 'install', '-g', '@cleocode/cleo@2026.10.7']);
    expect(mockRunningStudio).toHaveBeenCalledOnce();
    expect(cliOutput).toHaveBeenCalledWith(
      expect.not.objectContaining({ studio: expect.anything() }),
      expect.objectContaining({ command: 'self-update' }),
    );
    expect(mockRunUpgrade).not.toHaveBeenCalled();
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const [bin, argv] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(bin).toBe(process.execPath);
    expect(argv.slice(1)).toEqual([
      'self-update',
      '--post-update',
      '--no-check-projects',
      '--json',
    ]);
  });

  it('names the managed Studio and preserves its bind address in restart instructions', async () => {
    mockRunningStudio.mockResolvedValue({
      pid: 123,
      host: '127.0.0.1',
      port: 59139,
      url: 'http://127.0.0.1:59139',
    });
    await run(['--version', '2026.10.7', '--json']);
    expect(cliOutput).toHaveBeenCalledWith(
      expect.objectContaining({
        updated: true,
        studio: { pid: 123, restart: 'cleo web restart --host 127.0.0.1 --port 59139' },
      }),
      expect.objectContaining({ command: 'self-update' }),
    );
  });

  it('forwards --no-auto-upgrade to the installed CLI', async () => {
    await run(['--version', '2026.10.7', '--no-auto-upgrade', '--json']);
    const [, argv] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(argv).toContain('--no-auto-upgrade');
    expect(mockRunUpgrade).not.toHaveBeenCalled();
  });

  it('surfaces upgrade action errors during --post-update even when applied === 0 and errors[] is empty (T15313)', async () => {
    mockRunUpgrade.mockResolvedValue({
      success: false,
      upToDate: true,
      dryRun: false,
      applied: 0,
      errors: [],
      actions: [
        {
          action: 'ensure_sqlite_db',
          status: 'error',
          details: 'SQLite database ensure failed: disk full',
          fix: 'cleo doctor migrations',
        },
      ],
      fileChanges: [],
    });

    await run(['--post-update', '--no-check-projects', '--json']);

    expect(mockRunUpgrade).toHaveBeenCalledTimes(1);
    expect(cliOutput).toHaveBeenCalledWith(
      expect.objectContaining({
        postUpdate: true,
        upgrade: expect.objectContaining({
          success: false,
          applied: 0,
          actions: expect.arrayContaining([
            expect.objectContaining({
              action: 'ensure_sqlite_db',
              status: 'error',
            }),
          ]),
        }),
      }),
      expect.objectContaining({
        command: 'self-update',
        message: 'Post-update maintenance had errors.',
      }),
    );
    expect(humanWarn).toHaveBeenCalled();
  });
});
