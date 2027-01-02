/**
 * `cleo memory dream` never runs its destructive cycle by default (T14237).
 *
 * A bare run must refuse, exit non-zero and touch nothing: the dream cycle
 * (`triggerManualDream`) is the command's only writer, and the BRAIN store
 * handle is never opened. `--apply` runs the cycle and `--status` stays a
 * read-only liveness check. The help text names the destructive effects and
 * the flag instead of calling the command safe.
 *
 * `cleo memory consolidate` follows the same contract (T13058): a bare run
 * refuses and never calls `runConsolidation`; `--apply` runs it.
 *
 * @task T14237
 * @task T13058
 */

import type { CommandDef } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockCliOutput = vi.fn();
const mockCliError = vi.fn();
const mockTriggerManualDream = vi.fn();
const mockGetDreamStatus = vi.fn();
const mockGetBrainDb = vi.fn();
const mockRunConsolidation = vi.fn();

vi.mock('../../renderers/index.js', () => ({
  cliOutput: (...args: unknown[]) => mockCliOutput(...args),
  cliError: (...args: unknown[]) => mockCliError(...args),
}));
vi.mock('@cleocode/core/memory/dream-cycle', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  triggerManualDream: (...args: unknown[]) => mockTriggerManualDream(...args),
  getDreamStatus: (...args: unknown[]) => mockGetDreamStatus(...args),
}));
// T14747: the CLI consolidates under the store's dream lock.
vi.mock('@cleocode/core/memory/dream-lock', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runLockedConsolidation: (...args: unknown[]) => mockRunConsolidation(...args),
}));
vi.mock('@cleocode/core/store/memory-sqlite', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getBrainDb: (...args: unknown[]) => mockGetBrainDb(...args),
}));
vi.mock('@cleocode/core/project-scope', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getProjectRoot: () => '/mock/project',
}));

import { memoryCommand } from '../memory.js';

async function subCommand(name: string): Promise<CommandDef> {
  const subs =
    typeof memoryCommand.subCommands === 'function'
      ? await memoryCommand.subCommands()
      : memoryCommand.subCommands;
  const sub = (subs as Record<string, CommandDef | (() => Promise<CommandDef>)>)[name];
  if (!sub) throw new Error(`${name} subcommand missing`);
  return typeof sub === 'function' ? await sub() : sub;
}

async function dreamCommand(): Promise<CommandDef> {
  return subCommand('dream');
}

async function runCommand(name: string, args: Record<string, unknown>): Promise<void> {
  const cmd = await subCommand(name);
  await cmd.run?.({ args, rawArgs: [], cmd } as Parameters<NonNullable<CommandDef['run']>>[0]);
}

async function run(args: Record<string, unknown>): Promise<void> {
  await runCommand('dream', args);
}

describe('cleo memory dream refuses by default (T14237)', () => {
  let savedExitCode: typeof process.exitCode;

  beforeEach(() => {
    vi.clearAllMocks();
    savedExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = savedExitCode;
  });

  it('a bare run refuses, exits non-zero and leaves the store untouched', async () => {
    await run({});

    expect(mockTriggerManualDream).not.toHaveBeenCalled();
    expect(mockGetBrainDb).not.toHaveBeenCalled();
    expect(mockCliOutput).not.toHaveBeenCalled();
    expect(mockCliError).toHaveBeenCalledOnce();
    const [message, code] = mockCliError.mock.calls[0] ?? [];
    expect(String(message)).toContain('--apply');
    expect(String(message)).toContain('Nothing was run');
    expect(code).toBe('E_VALIDATION');
    expect(process.exitCode).toBe(1);
  });

  it('--apply runs the dream cycle', async () => {
    mockTriggerManualDream.mockResolvedValueOnce({ deduplicated: 0 });
    await run({ apply: true });

    expect(mockTriggerManualDream).toHaveBeenCalledWith('/mock/project');
    expect(mockCliOutput).toHaveBeenCalledOnce();
    expect(process.exitCode).toBeUndefined();
  });

  it('--status stays read-only and never runs the cycle', async () => {
    mockGetDreamStatus.mockResolvedValueOnce({ isOverdue: false });
    await run({ status: true });

    expect(mockGetDreamStatus).toHaveBeenCalledWith('/mock/project');
    expect(mockTriggerManualDream).not.toHaveBeenCalled();
  });

  it('--status exits 0 and reports overdue in the payload (T13058)', async () => {
    const status = {
      isOverdue: true,
      autoDreamEnabled: false,
      autoDreamSkippedReason: 'automatic dream runs are off (brain.dream.auto=false)',
    };
    mockGetDreamStatus.mockResolvedValueOnce(status);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await run({ status: true });

      expect(exitSpy).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
      expect(mockCliError).not.toHaveBeenCalled();
      expect(mockCliOutput).toHaveBeenCalledOnce();
      expect(mockCliOutput.mock.calls[0]?.[0]).toEqual(status);
    } finally {
      exitSpy.mockRestore();
    }
  });

  it('--status exits 1 only when the status cannot be read (T13058)', async () => {
    mockGetDreamStatus.mockRejectedValueOnce(new Error('store locked'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await run({ status: true });

      expect(mockCliError).toHaveBeenCalledOnce();
      expect(String(mockCliError.mock.calls[0]?.[0])).toContain('store locked');
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      exitSpy.mockRestore();
    }
  });

  it('--status help lists the auto-dream fields and the exit contract (T13058)', async () => {
    const cmd = await dreamCommand();
    const args = typeof cmd.args === 'function' ? await cmd.args() : cmd.args;
    const help = String((args as Record<string, { description?: string }>)['status']?.description);

    expect(help).toContain('autoDreamEnabled');
    expect(help).toContain('autoDreamSkippedReason');
    expect(help).toContain('exits 0');
    expect(help).not.toContain('Exits with code 1 when isOverdue');
  });

  it('help names the destructive effects and --apply, and no longer calls the command safe', async () => {
    const cmd = await dreamCommand();
    const meta = typeof cmd.meta === 'function' ? await cmd.meta() : cmd.meta;
    const help = (meta as { description?: string } | undefined)?.description ?? '';

    expect(help).toContain('DESTRUCTIVE');
    expect(help).toMatch(/hard-delet/);
    expect(help).toContain('--apply');
    expect(help).not.toMatch(/safe to run/i);
    const args = typeof cmd.args === 'function' ? await cmd.args() : cmd.args;
    expect(args).toHaveProperty('apply');
  });
});

describe('cleo memory consolidate refuses by default (T13058)', () => {
  let savedExitCode: typeof process.exitCode;

  beforeEach(() => {
    vi.clearAllMocks();
    savedExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = savedExitCode;
  });

  it('a bare run refuses, exits non-zero, prints the reason and writes nothing', async () => {
    await runCommand('consolidate', {});

    expect(mockRunConsolidation).not.toHaveBeenCalled();
    expect(mockGetBrainDb).not.toHaveBeenCalled();
    expect(mockCliOutput).not.toHaveBeenCalled();
    expect(mockCliError).toHaveBeenCalledOnce();
    const [message, code] = mockCliError.mock.calls[0] ?? [];
    expect(String(message)).toContain('destructive');
    expect(String(message)).toContain('Nothing was run');
    expect(String(message)).toContain('--apply');
    expect(code).toBe('E_VALIDATION');
    expect(process.exitCode).toBe(1);
  });

  it('--apply runs the consolidation pipeline', async () => {
    mockRunConsolidation.mockResolvedValueOnce({ deduplicated: 0 });
    await runCommand('consolidate', { apply: true });

    expect(mockRunConsolidation).toHaveBeenCalledWith('/mock/project', null, 'session_end', {
      learnWeights: true,
    });
    expect(mockCliOutput).toHaveBeenCalledOnce();
    expect(process.exitCode).toBeUndefined();
  });

  it('help names the destructive effects and --apply', async () => {
    const cmd = await subCommand('consolidate');
    const meta = typeof cmd.meta === 'function' ? await cmd.meta() : cmd.meta;
    const help = (meta as { description?: string } | undefined)?.description ?? '';

    expect(help).toContain('DESTRUCTIVE');
    expect(help).toMatch(/hard-delet/);
    expect(help).toContain('--apply');
    const args = typeof cmd.args === 'function' ? await cmd.args() : cmd.args;
    expect(args).toHaveProperty('apply');
  });
});
