/**
 * `cleo brain maintenance` and `cleo memory consolidate --apply` pass a
 * CleoError refusal through with its exit code, code name and fix, instead of
 * re-wrapping it as E_INTERNAL exit 1 (T14748).
 *
 * @task T14748
 */

import { CleoError } from '@cleocode/core/errors';
import type { CommandDef } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockCliOutput = vi.fn();
const mockCliError = vi.fn();
const mockRunBrainMaintenance = vi.fn();
const mockRunConsolidation = vi.fn();

vi.mock('../../renderers/index.js', () => ({
  cliOutput: (...args: unknown[]) => mockCliOutput(...args),
  cliError: (...args: unknown[]) => mockCliError(...args),
  humanInfo: vi.fn(),
  humanProgress: vi.fn(),
}));
vi.mock('@cleocode/core/memory/brain-maintenance', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runBrainMaintenance: (...args: unknown[]) => mockRunBrainMaintenance(...args),
}));
vi.mock('@cleocode/core/memory/brain-lifecycle', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runConsolidation: (...args: unknown[]) => mockRunConsolidation(...args),
}));
vi.mock('@cleocode/core/project-scope', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getProjectRoot: () => '/mock/project',
}));

import { brainCommand } from '../brain.js';
import { memoryCommand } from '../memory.js';

/** The refusal core throws for a project with no brain store. */
function storeMissing(): CleoError {
  return new CleoError(4, 'E_BRAIN_STORE_MISSING: no brain store for project /mock/project', {
    codeName: 'E_BRAIN_STORE_MISSING',
    fix: 'In /mock/project: cleo init',
  });
}

async function runSub(parent: CommandDef, name: string, args: Record<string, unknown>) {
  const subs =
    typeof parent.subCommands === 'function' ? await parent.subCommands() : parent.subCommands;
  const raw = (subs as Record<string, CommandDef | (() => Promise<CommandDef>)>)[name];
  if (!raw) throw new Error(`${name} subcommand missing`);
  const cmd = typeof raw === 'function' ? await raw() : raw;
  await cmd.run?.({ args, rawArgs: [], cmd } as Parameters<NonNullable<CommandDef['run']>>[0]);
}

describe('brain store refusals keep their code and fix (T14748)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('cleo brain maintenance', async () => {
    mockRunBrainMaintenance.mockRejectedValueOnce(storeMissing());
    await runSub(brainCommand, 'maintenance', {});

    const [, code, details] = mockCliError.mock.calls[0] ?? [];
    expect(code).toBe(4);
    expect(details).toEqual({ name: 'E_BRAIN_STORE_MISSING', fix: 'In /mock/project: cleo init' });
    expect(exitSpy).toHaveBeenCalledWith(4);
  });

  it('cleo memory consolidate --apply', async () => {
    mockRunConsolidation.mockRejectedValueOnce(storeMissing());
    await runSub(memoryCommand, 'consolidate', { apply: true });

    const [, code, details] = mockCliError.mock.calls[0] ?? [];
    expect(code).toBe(4);
    expect(details).toEqual({ name: 'E_BRAIN_STORE_MISSING', fix: 'In /mock/project: cleo init' });
    expect(exitSpy).toHaveBeenCalledWith(4);
  });

  it('a plain Error still reports E_INTERNAL exit 1', async () => {
    mockRunBrainMaintenance.mockRejectedValueOnce(new Error('boom'));
    await runSub(brainCommand, 'maintenance', {});

    const [, code, details] = mockCliError.mock.calls[0] ?? [];
    expect(code).toBe('E_INTERNAL');
    expect(details).toEqual({ name: 'E_INTERNAL' });
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});
