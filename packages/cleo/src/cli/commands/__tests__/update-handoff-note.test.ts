/**
 * A plain `cleo update --note` never touches the saved lead handoff (T15639).
 * Real commands, dispatcher, store and readers; only the output sink is captured.
 *
 * @task T15639
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { formatProjectManifest } from '@cleocode/paths';
import { runCommand } from 'citty';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../../../../core/src/store/__tests__/test-db-helper.js';
import { linkTaskPr } from '../../../../../core/src/tasks/pr-link.js';
import { resetCliDispatcher } from '../../../dispatch/adapters/cli.js';
import { cliOutput } from '../../renderers/index.js';
import { resumeCommand } from '../resume.js';
import { sessionCommand } from '../session.js';
import { updateCommand } from '../update.js';

vi.mock('../../renderers/index.js', async (original) => ({
  ...(await original<typeof import('../../renderers/index.js')>()),
  cliOutput: vi.fn(),
  cliError: vi.fn(),
  humanInfo: vi.fn(),
  humanWarn: vi.fn(),
}));

const action = 'Merge the linked PR once the review is recorded';
const blockers = ['Keep release on hold', 'Await legal review'];
let env: TestDbEnv;

/** Run one command and return the data it printed. */
async function cli(command: Parameters<typeof runCommand>[0], ...rawArgs: string[]) {
  vi.mocked(cliOutput).mockClear();
  await runCommand(command, { rawArgs });
  return vi.mocked(cliOutput).mock.calls.at(-1)?.[0];
}
const update = (...args: string[]) => cli(updateCommand, 'T001', ...args);
const lead = () => cli(sessionCommand, 'board', '--lead', '--no-mbx');
const resume = () => cli(resumeCommand, '--no-mbx', '--no-prs', '--no-git-page');
const link = (headSha: string) =>
  linkTaskPr(
    env.tempDir,
    { taskId: 'T002', prNumber: 317 },
    { readPr: async () => ({ headSha, state: 'OPEN', ciState: 'success' }) },
  );
const handoff = {
  success: true,
  data: { prNumber: 317, savedNextAction: action, blockers },
};

beforeEach(async () => {
  vi.clearAllMocks();
  env = await createTestDb();
  vi.stubEnv('CLEO_DIR', env.cleoDir);
  vi.stubEnv('CLEO_PROJECT_ROOT', env.tempDir);
  vi.stubEnv('CLEO_ROOT', env.tempDir);
  vi.stubEnv('CLEO_IDENTITY_SEED', 'ab'.repeat(32));
  vi.stubEnv('CLEO_SESSION_GRADE', 'true');
  // No live GitHub: the checkpoint is saved from its local receipt.
  const bin = join(env.tempDir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  vi.stubEnv('PATH', bin + delimiter + process.env.PATH);
  resetCliDispatcher();
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit(${code})`);
  });
  const projectId = 'handoff-note-project';
  writeFileSync(
    join(env.cleoDir, 'project.json'),
    formatProjectManifest({
      schemaVersion: 1,
      id: projectId,
      name: 'Handoff fixture',
      resumeAnchors: {
        schemaVersion: 1,
        projectId,
        rootTaskIds: ['T001', 'T002'],
        continuation: { kind: 'task', id: 'T001' },
        source: { kind: 'task', id: 'T002' },
      },
    }),
  );
  writeFileSync(join(env.cleoDir, 'project-info.json'), JSON.stringify({ projectId }));
  await seedTasks(env.accessor, [
    { id: 'T001', title: 'Continuation' },
    { id: 'T002', title: 'Queue root' },
  ]);
  await link('a3'.repeat(20));
  expect(
    await update(
      '--checkpoint-pr',
      '317',
      '--note',
      action,
      ...blockers.flatMap((hold) => ['--blocker', hold]),
    ),
  ).toMatchObject({ handoff: 'saved' });
  expect(await lead()).toMatchObject({ handoff });
});
afterEach(async () => {
  resetCliDispatcher();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await env.cleanup();
});

it('keeps the handoff on the lead board and in cleo resume after plain notes', async () => {
  const before = (await lead()) as { handoff: unknown };
  for (const note of ['HOLD: wait for the second reviewer', 'Rebased, tests rerun', '']) {
    expect(await update('--note', note)).toMatchObject({ changes: ['notes'], handoff: 'kept' });
    const board = (await lead()) as { handoff: unknown };
    expect(board.handoff).toEqual(before.handoff);
    expect(board).toMatchObject({
      leadTransfer: { authorized: false, reviewHoldsOn: expect.arrayContaining(['T001']) },
    });
    // Later notes are shown beside the handoff, never dropped.
    expect(JSON.stringify(board)).toContain('HOLD: wait for the second reviewer');
  }
  await update('--note', 'x'.repeat(20000));
  expect(await lead()).toMatchObject({ handoff });

  await update('--note', 'Newest status');
  expect(await resume()).toMatchObject({
    summary: {
      projectAnchors: {
        continuation: {
          latestNote: {
            text: expect.stringContaining(action),
            reportedBlockers: blockers,
            laterNote: { count: 5, text: 'Newest status' },
          },
        },
      },
    },
  });
});

it('replaces or retires the handoff only with an explicit flag and says so', async () => {
  for (const forged of ['{"leadHandoff":null}', '{"leadHandoff":{"prNumber":1}}']) {
    await expect(update('--note', forged)).rejects.toThrow('process.exit(6)');
  }
  expect(await lead()).toMatchObject({ handoff });

  expect(await update('--checkpoint-pr', '317', '--note', 'Wait')).toMatchObject({
    handoff: 'replaced',
  });
  await update('--note', 'Plain');
  expect(await lead()).toMatchObject({
    handoff: { success: true, data: { savedNextAction: 'Wait', blockers: [] } },
  });

  expect(await update('--retire-handoff', '--note', 'Merged')).toMatchObject({
    handoff: 'retired',
  });
  expect(await lead()).toMatchObject({
    handoff: { success: false, error: { message: 'No typed handoff.' } },
  });
  await update('--note', 'Plain after retiring');
  expect(await lead()).toMatchObject({ handoff: { success: false } });
  await expect(update('--retire-handoff')).rejects.toThrow('process.exit(6)');
});

it.each([
  ['PR head', () => link('b4'.repeat(20))],
  ['other root note', () => cli(updateCommand, 'T002', '--note', 'New queue order')],
])('shows a handoff as drifted, never hidden, after a changed %s', async (_label, change) => {
  await update('--note', 'Later note');
  await change();
  const board = await lead();
  expect(board).toMatchObject({ handoffState: 'drifted', handoff: { success: false } });
  expect(JSON.stringify(board)).toContain(action);
  expect(await resume()).toMatchObject({
    summary: {
      projectAnchors: {
        continuation: {
          latestNote: {
            handoffState: 'drifted',
            text: expect.stringMatching(/^Drifted, verify before acting: PR #317/),
            reportedBlockers: blockers,
            laterNote: { count: 1, text: 'Later note' },
          },
        },
      },
    },
  });
});
