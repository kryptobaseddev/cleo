/**
 * `cleo doctor sync-journal` and `cleo doctor sync-triggers` take
 * `--scope project|global` (T15146): an unknown scope is refused, and
 * `--scope global` never resolves a project (it runs outside one).
 *
 * Core is mocked: no store is opened. The store-level behaviour is covered by
 * `packages/core/src/doctor/__tests__/sync-repair-scope.test.ts` and
 * `packages/core/src/store/sync/__tests__/sync-triggers-repair.test.ts`.
 *
 * @task T15146
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const journal = vi.hoisted(() => ({ runSyncRepair: vi.fn() }));
const triggers = vi.hoisted(() => ({
  repairSyncTriggers: vi.fn(),
  syncTriggersDoctorCheck: vi.fn(),
}));
const paths = vi.hoisted(() => ({ getProjectRoot: vi.fn(() => '/tmp/no-such-project') }));
const lines = vi.hoisted(() => ({ cliOutput: vi.fn(), cliError: vi.fn() }));

vi.mock('@cleocode/core/doctor/sync-repair.js', () => journal);
vi.mock('@cleocode/core/doctor/sync-triggers.js', () => triggers);
vi.mock('@cleocode/core/paths.js', () => paths);
vi.mock('../../renderers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../renderers/index.js')>()),
  ...lines,
}));

import { doctorSyncJournalCommand } from '../doctor-sync-journal.js';
import { doctorSyncTriggersCommand } from '../doctor-sync-triggers.js';

type Run = (ctx: {
  args: Record<string, unknown>;
  rawArgs: string[];
  cmd: object;
}) => Promise<void>;
const runOf = (command: unknown) => (command as { run: Run }).run;
const run = (command: unknown, args: Record<string, unknown>) =>
  runOf(command)({ args, rawArgs: [], cmd: {} });

const CLEAN_REPAIR = { report: { refused: null }, suspect: [] };

beforeEach(() => {
  process.exitCode = undefined;
  journal.runSyncRepair.mockResolvedValue(CLEAN_REPAIR);
  triggers.syncTriggersDoctorCheck.mockReturnValue({ check: 'sync_triggers', status: 'ok' });
  triggers.repairSyncTriggers.mockResolvedValue({ after: { status: 'ok' } });
});

afterEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
});

describe('cleo doctor sync-journal --scope (T15146)', () => {
  it('--scope global repairs the global store without resolving a project', async () => {
    await run(doctorSyncJournalCommand, { scope: 'global', repair: true });
    expect(journal.runSyncRepair).toHaveBeenCalledWith(undefined, {
      repair: true,
      scope: 'global',
    });
    expect(paths.getProjectRoot).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it('defaults to the project store', async () => {
    await run(doctorSyncJournalCommand, {});
    expect(journal.runSyncRepair).toHaveBeenCalledWith('/tmp/no-such-project', {
      repair: false,
      scope: 'project',
    });
  });

  it('refuses an unknown scope with exit 6 and touches no store', async () => {
    await run(doctorSyncJournalCommand, { scope: 'home' });
    expect(lines.cliError).toHaveBeenCalledWith(
      "--scope must be 'project' or 'global' (received: home)",
      'E_INVALID_INPUT',
      expect.objectContaining({ fix: expect.stringContaining('--scope global') }),
    );
    expect(journal.runSyncRepair).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(6);
  });
});

describe('cleo doctor sync-triggers --scope (T15146)', () => {
  it('--scope global checks and repairs the global store without resolving a project', async () => {
    await run(doctorSyncTriggersCommand, { scope: 'global' });
    expect(triggers.syncTriggersDoctorCheck).toHaveBeenCalledWith(undefined, 'global');
    await run(doctorSyncTriggersCommand, { scope: 'global', repair: true });
    expect(triggers.repairSyncTriggers).toHaveBeenCalledWith(undefined, 'global');
    expect(paths.getProjectRoot).not.toHaveBeenCalled();
  });

  it('refuses an unknown scope with exit 6 and touches no store', async () => {
    await run(doctorSyncTriggersCommand, { scope: 'home', repair: true });
    expect(lines.cliError).toHaveBeenCalledWith(
      "--scope must be 'project' or 'global' (received: home)",
      'E_INVALID_INPUT',
      expect.objectContaining({ fix: expect.stringContaining('--scope global') }),
    );
    expect(triggers.repairSyncTriggers).not.toHaveBeenCalled();
    expect(triggers.syncTriggersDoctorCheck).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(6);
  });
});
