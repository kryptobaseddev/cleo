/**
 * A plain `cleo update --note` never touches the saved lead handoff (T15639).
 * Real commands, dispatcher, store and readers with a stubbed GitHub runner.
 *
 * @task T15639
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ResumeProjectAnchors } from '@cleocode/contracts';
import * as mergeTrain from '@cleocode/core/tasks/merge-train.js';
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
import { briefingCommand } from '../briefing.js';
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
const resume = () => cli(resumeCommand, '--board', '--no-mbx', '--no-prs', '--no-git-page');
/** What a bare `cleo resume` leads with. */
const view = () => cli(resumeCommand, '--no-mbx', '--no-prs');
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
  const head = 'a3'.repeat(20);
  const nodes = [{ number: 317, headRefOid: head }];
  const pullRequests = { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes };
  const gh = vi
    .spyOn(mergeTrain, 'runMergeTrainGh')
    .mockResolvedValue(JSON.stringify({ data: { repository: { id: 'repo', pullRequests } } }));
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
  await link(head);
  expect(
    await update(
      '--checkpoint-pr',
      '317',
      '--note',
      action,
      ...blockers.flatMap((hold) => ['--blocker', hold]),
    ),
  ).toMatchObject({ handoff: 'saved' });
  expect(gh).toHaveBeenCalledTimes(1);
  expect(await lead()).toMatchObject({ handoff });
});
afterEach(async () => {
  vi.useRealTimers();
  resetCliDispatcher();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await env.cleanup();
});

const latest = {
  board: async () =>
    ((await resume()) as BoardReply).summary.projectAnchors.continuation?.latestNote,
  briefing: async () =>
    ((await cli(briefingCommand)) as { resume: BoardReply['summary'] }).resume.projectAnchors
      .continuation?.latestNote,
};
type BoardReply = { summary: { projectAnchors: ResumeProjectAnchors } };

it('refuses a handoff saved offline until its PR head is checked (T15814)', async () => {
  vi.mocked(mergeTrain.runMergeTrainGh).mockRejectedValue(new Error('offline'));
  expect(await update('--checkpoint-pr', '317', '--note', action)).toMatchObject({
    handoff: 'replaced',
  });
  expect(await lead()).toMatchObject({
    handoff: {
      success: false,
      error: {
        message: 'PR heads were unverified at save time.',
        fix: expect.stringContaining('cleo session board --lead --prs'),
      },
    },
  });
  expect(await view()).toMatchObject({ status: 'unconfirmed', savedNextAction: action });
});

it('keeps the handoff on every surface after plain notes', async () => {
  const before = (await lead()) as { handoff: unknown };
  for (const note of ['Waiting for the second reviewer', 'Rebased, tests rerun']) {
    expect(await update('--note', note)).toMatchObject({ changes: ['notes'], handoff: 'kept' });
    const board = (await lead()) as { handoff: unknown };
    expect(board.handoff).toEqual(before.handoff);
    expect(board).toMatchObject({
      handoffState: 'current',
      leadTransfer: { authorized: false, reviewHoldsOn: expect.arrayContaining(['T001']) },
    });
    // Later notes are shown beside the handoff, never dropped.
    expect(JSON.stringify(board)).toContain('Waiting for the second reviewer');
  }
  expect(await view()).toMatchObject({ savedNextAction: action, status: 'checked', blockers });
  await update('--note', 'x'.repeat(20000));
  expect(await lead()).toMatchObject({ handoff });

  await update('--note', 'Newest status');
  for (const read of [latest.board, latest.briefing]) {
    expect(await read()).toMatchObject({
      text: expect.stringContaining(action),
      handoffState: 'current',
      reportedBlockers: blockers,
      laterNote: { count: 4, text: 'Newest status' },
    });
  }
});

it.each([
  ['HOLD', 'HOLD: wait for legal, do not merge 317'],
  ['STOP', '**STOP** do not merge 317'],
])(
  'a later %s outranks the saved action on every surface until it is replaced',
  async (_, hold) => {
    await update('--note', hold);
    const plain = ['Rebased, tests rerun', ...Array.from({ length: 25 }, (_, i) => `Status ${i}`)];
    for (const [index, note] of [undefined, ...plain].entries()) {
      if (note !== undefined) await update('--note', note);
      // The first notes and the last one cover every page shape.
      if (index > 2 && index < plain.length) continue;
      const board = (await lead()) as object;
      expect(board).toMatchObject({
        holds: { total: 1, notes: [{ taskId: 'T001', beforeNote: 2, text: hold }] },
        handoffState: 'held',
        handoff: { success: false, error: { message: 'Held by a STOP or HOLD note.' } },
        leadTransfer: { authorized: false, next: expect.stringMatching(/^Held\. /) },
      });
      expect(Object.keys(board)[0]).toBe('holds');
      expect(JSON.stringify(board)).not.toContain('Quote action');
      for (const read of [latest.board, latest.briefing]) {
        const note = await read();
        expect(note).toMatchObject({ handoffState: 'held', holds: { total: 1 } });
        expect(note?.text.startsWith(`Held by T001: ${hold} `)).toBe(true);
        expect(note?.text).not.toContain('Unverified');
      }
    }
    // Only an explicit new handoff clears it.
    expect(await update('--checkpoint-pr', '317', '--note', action)).toMatchObject({
      handoff: 'replaced',
    });
    const board = await lead();
    expect(board).toMatchObject({ handoffState: 'current', handoff: { success: true } });
    expect(board).not.toHaveProperty('holds.total');
  },
  60_000,
);

it.each([
  ['blocker', 'HOLD: do not merge', ['--note', action, '--blocker', 'HOLD: do not merge']],
  ['own note', 'HOLD: do not merge', ['--note', 'HOLD: do not merge']],
  ['numbered blocker', '1) HOLD', ['--note', action, '--blocker', '1) HOLD']],
  ['keycap blocker', '1️⃣ HOLD', ['--note', action, '--blocker', '1️⃣ HOLD']],
])('a hold in the checkpoint %s holds it on every surface', async (_, text, flags) => {
  await update('--checkpoint-pr', '317', ...flags);
  expect(await lead()).toMatchObject({
    handoffState: 'held',
    holds: { total: 1, notes: [{ taskId: 'T001', beforeNote: 2, text }] },
    handoff: { success: false },
    leadTransfer: { authorized: false, next: expect.stringMatching(/^Held\. /) },
  });
  const resumed = (await view()) as { status: string; holds: { text: string }[] };
  expect(resumed.status).not.toBe('checked');
  expect(resumed.holds.map((hold) => hold.text)).toEqual([text]);
  for (const read of [latest.board, latest.briefing]) {
    const note = await read();
    expect(note).toMatchObject({ handoffState: 'held', holds: { total: 1 } });
    expect(note?.text.startsWith(`Held by T001: ${text} `)).toBe(true);
  }
});

it('leaves ordinary blockers and notes that mention a hold or stop current', async () => {
  await update('--checkpoint-pr', '317', '--note', action, '--blocker', 'Hold music fixed');
  await update('--note', 'Stop-gap applied');
  expect(await lead()).toMatchObject({ handoffState: 'current', handoff: { success: true } });
});

it('orders a STOP on another root by its position, not by the second it was written', async () => {
  // Every write below carries the same stamp.
  vi.setSystemTime(Math.floor(Date.now() / 1000) * 1000);
  const stop = (text: string) => cli(updateCommand, 'T002', '--note', text);
  await stop('STOP: old, already settled');
  await update('--checkpoint-pr', '317', '--note', action);
  expect(await lead()).toMatchObject({ handoffState: 'current', handoff: { success: true } });

  await stop('STOP: do not merge');
  const holds = {
    total: 1,
    notes: [{ taskId: 'T002', beforeNote: 2, text: 'STOP: do not merge' }],
  };
  expect(await lead()).toMatchObject({ handoffState: 'held', holds, handoff: { success: false } });
  for (const read of [latest.board, latest.briefing])
    expect(await read()).toMatchObject({ handoffState: 'held', holds });
});

it('reports a retired handoff when the same update starts the task', async () => {
  expect(await update('--status', 'active', '--retire-handoff')).toMatchObject({
    changes: ['notes', 'status'],
    handoff: 'retired',
  });
  expect(await lead()).toMatchObject({
    handoff: { success: false, error: { message: 'No typed handoff.' } },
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
