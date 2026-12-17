/**
 * `cleo note` through the real command and dispatcher (T15044 review of #3213):
 * it stores and audits a note exactly as `cleo update --note` does, refuses an
 * unquoted note instead of keeping its first word, and answers --describe.
 *
 * @task T15044
 */
import { runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../../../../core/src/store/__tests__/test-db-helper.js';
import { resetCliDispatcher } from '../../../dispatch/adapters/cli.js';
import { setDescribeMode } from '../../describe-context.js';
import { cliError, cliOutput } from '../../renderers/index.js';
import { noteCommand } from '../note.js';
import { updateCommand } from '../update.js';

// --describe loads core's describer from the built dist at runtime; point it at
// the source so this test needs no build.
vi.mock('../../lib/load-esm-sync.js', async (original) => {
  const actual = await original<typeof import('../../lib/load-esm-sync.js')>();
  const describer = await import('../../../../../core/src/dispatch/describe-operation.js');
  return {
    ...actual,
    loadEsmSync: <T>(specifier: string): T =>
      specifier === '@cleocode/core/dispatch/describe-operation'
        ? (describer as T)
        : actual.loadEsmSync<T>(specifier),
  };
});

vi.mock('../../renderers/index.js', async (original) => ({
  ...(await original<typeof import('../../renderers/index.js')>()),
  cliOutput: vi.fn(),
  cliError: vi.fn(),
  humanInfo: vi.fn(),
  humanWarn: vi.fn(),
}));

let env: TestDbEnv;
beforeEach(async () => {
  vi.clearAllMocks();
  env = await createTestDb();
  vi.stubEnv('CLEO_DIR', env.cleoDir);
  vi.stubEnv('CLEO_PROJECT_ROOT', env.tempDir);
  vi.stubEnv('CLEO_ROOT', env.tempDir);
  vi.stubEnv('CLEO_IDENTITY_SEED', 'ab'.repeat(32));
  // Grade mode awaits dispatch audit writes before fixture teardown.
  vi.stubEnv('CLEO_SESSION_GRADE', 'true');
  resetCliDispatcher();
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit(${code})`);
  });
  await seedTasks(env.accessor, [
    { id: 'T001', title: 'Noted by cleo note' },
    { id: 'T002', title: 'Noted by cleo update --note' },
  ]);
});
afterEach(async () => {
  setDescribeMode(false);
  resetCliDispatcher();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await env.cleanup();
});

/** The stored notes with their timestamp prefix removed. */
async function notesOf(id: string): Promise<string[]> {
  const task = (await env.accessor.queryTasks({})).tasks.find((t) => t.id === id);
  return (task?.notes ?? []).map((n) => n.replace(/^.*? UTC: /, ''));
}

/** The audit actions recorded for one task. */
async function auditActionsOf(id: string): Promise<string[]> {
  const rows = await env.accessor.queryAuditLog({});
  return rows.filter((r) => r.taskId === id).map((r) => r.action);
}

describe('cleo note (T15044)', () => {
  it('stores and audits the note exactly as cleo update --note does', async () => {
    await runCommand(noteCommand, { rawArgs: ['T001', 'found the bug'] });
    await runCommand(updateCommand, { rawArgs: ['T002', '--note', 'found the bug'] });

    expect(await notesOf('T001')).toEqual(['found the bug']);
    expect(await notesOf('T002')).toEqual(['found the bug']);
    const noteAudit = await auditActionsOf('T001');
    expect(noteAudit.length).toBeGreaterThan(0);
    expect(noteAudit).toEqual(await auditActionsOf('T002'));
  });

  it('refuses an unquoted note instead of keeping only its first word', async () => {
    await expect(
      runCommand(noteCommand, { rawArgs: ['T001', 'found', 'the', 'bug'] }),
    ).rejects.toThrow('process.exit(6)');

    expect(await notesOf('T001')).toEqual([]);
    const [message, , details] = vi.mocked(cliError).mock.calls[0] ?? [];
    expect(String(message)).toContain('"the", "bug"');
    expect(details).toMatchObject({
      name: 'E_VALIDATION_FAILED',
      fix: expect.stringContaining('cleo note <taskId> "<text>"'),
    });
  });

  it('answers --describe without writing a note', async () => {
    setDescribeMode(true);
    await runCommand(noteCommand, { rawArgs: ['__cleo_describe__'] });

    expect(vi.mocked(cliOutput)).toHaveBeenCalledOnce();
    expect(JSON.stringify(vi.mocked(cliOutput).mock.calls[0])).toContain('tasks.update');
    expect(await notesOf('T001')).toEqual([]);
  });
});
