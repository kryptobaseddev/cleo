/**
 * `cleo orchestrator status` and `register` against a real CLEO home (T15166).
 *
 * @task T15166
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  OrchestratorRegisterResult,
  OrchestratorStatus,
} from '@cleocode/contracts/orchestrator.js';
import type { CommandDef } from 'citty';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { orchestratorTailSub } from '../event.js';
import { systemOrchestratorCommand } from '../orchestrator.js';

const mockCliOutput = vi.fn();

vi.mock('../../renderers/index.js', () => ({
  cliOutput: (...args: unknown[]) => mockCliOutput(...args),
  cliError: vi.fn(),
}));

const root = mkdtempSync(join(process.env['CLEO_HOME'] ?? tmpdir(), 'orchestrator-cli-'));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('CLEO_HOME', mkdtempSync(join(root, 'home-')));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Run one `cleo orchestrator <sub>` with parsed args. */
async function invoke(
  sub: 'status' | 'register',
  args: Record<string, unknown> = {},
): Promise<void> {
  const subs = systemOrchestratorCommand.subCommands as Record<string, CommandDef>;
  const cmd = subs[sub];
  await cmd?.run?.({ args: { _: [], ...args }, rawArgs: [], cmd } as Parameters<
    NonNullable<CommandDef['run']>
  >[0]);
}

describe('cleo orchestrator (T15166)', () => {
  it('status reports an unregistered device, register creates the record, status then shows it', async () => {
    await invoke('status');
    const before = mockCliOutput.mock.calls[0]?.[0] as OrchestratorStatus;
    expect(before.registered).toBe(false);
    expect(before.fix).toBe('cleo orchestrator register');

    await invoke('register');
    const created = mockCliOutput.mock.calls[1]?.[0] as OrchestratorRegisterResult;
    expect(created.outcome).toBe('created');
    expect(created.record?.name).toBe('cleo');

    await invoke('register', { name: 'atlas' });
    const renamed = mockCliOutput.mock.calls[2]?.[0] as OrchestratorRegisterResult;
    expect(renamed.outcome).toBe('renamed');

    await invoke('status');
    const after = mockCliOutput.mock.calls[3]?.[0] as OrchestratorStatus;
    expect(after.registered).toBe(true);
    expect(after.orchestrator?.name).toBe('atlas');
    expect(after.nameConfirmed).toBe(true);
    expect(after.device.hostname.length).toBeGreaterThan(0);
    expect(mockCliOutput.mock.calls[3]?.[1]).toMatchObject({ operation: 'orchestrator.status' });
  });

  it('register refuses a bad name with the validation exit code', async () => {
    await invoke('register', { name: 'Bad Name' });
    expect(mockCliOutput).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(6);
    process.exitCode = 0;
  });

  it('keeps cleo orchestrator tail (ADR-071 event bus) under the same group', () => {
    const subs = systemOrchestratorCommand.subCommands as Record<string, CommandDef>;
    expect(Object.keys(subs).sort()).toEqual(['register', 'status', 'tail']);
    expect(subs['tail']).toBe(orchestratorTailSub);
    expect(Object.keys(orchestratorTailSub.args ?? {})).toEqual(
      expect.arrayContaining(['project', 'json', 'epic', 'follow', 'lines']),
    );
  });
});
