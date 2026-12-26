/** A native dialog stays open until its harness dies. No Stop or tool result. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as mbx from '@cleocode/core/orchestrate/agentmbx.js';
import { computeFittedResumeBoard, readResumeLead } from '@cleocode/core/sessions/resume-board.js';
import {
  readProcessEntry,
  TERMINAL_KEY_SOURCES,
} from '@cleocode/core/sessions/terminal-identity.js';
import {
  bindTestSession,
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '@cleocode/core/store/__tests__/test-db-helper';
import { bindTerminalToSession } from '@cleocode/core/store/session-store.js';
import { closeAllDatabases } from '@cleocode/core/store/sqlite.js';
import {
  answerOwner,
  askOwner,
  listOpenOwnerQuestions,
  showOwnerQuestion,
} from '@cleocode/core/tasks/owner-ask.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runHookCli } from '../hook-entry.js';

const question = {
  question: 'Which release?\nKeep Δ intact.',
  options: [
    { label: 'Wait', description: 'Keep the hold — no interruption.' },
    { label: 'Ship', description: 'Restart workers now.' },
  ],
};
const native = 'fixture-lead';
const asker = 'ses_20261225000000_123abc';
let fixture: TestDbEnv;

beforeEach(async () => {
  for (const { envVar } of TERMINAL_KEY_SOURCES) vi.stubEnv(envVar, undefined);
  for (const key of ['CLEO_ROOT', 'CLEO_AGENT_ID', 'CLEO_SESSION_ID']) vi.stubEnv(key, undefined);
  fixture = await createTestDb();
  vi.stubEnv('HOME', fixture.tempDir);
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', native);
  vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
  vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => ({
    missing: true,
    exitCode: 1,
    stdout: '',
    stderr: '',
  }));
  await bindTestSession(fixture, asker);
});

afterEach(async () => {
  await fixture.cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function preToolUse(questions = [question]) {
  const input = {
    session_id: native,
    hook_event_name: 'PreToolUse',
    tool_name: 'AskUserQuestion',
    tool_use_id: 'toolu_ask',
    tool_input: { questions },
    tool_response: { answers: 'PRIVATE' },
  };
  const output: string[] = [];
  const code = await runHookCli(['ask-enforce', '--provider', 'claude-code', '--park'], {
    cwd: fixture.tempDir,
    env: process.env,
    readStdin: async () => JSON.stringify(input),
    writeStdout: (s) => output.push(s),
    writeStderr: (s) => output.push(s),
  });
  expect(output.join('')).not.toContain('PRIVATE');
  return code;
}

it('T15872 recovers the exact ask after SIGKILL without a live seat or an answer', async () => {
  const root = fixture.tempDir;
  // The harness waits for the pre-hook, opens the dialog, then waits for an answer.
  const dialog = `
    const ask = JSON.parse(process.argv[1]);
    process.once('message', () => {
      process.send({ open: ask });
      process.once('message', answer => process.send({ answer }));
    });
  `;
  const harness = spawn(process.execPath, ['-e', dialog, JSON.stringify(question)], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const exited = once(harness, 'exit');
  let originalId: string | undefined;
  try {
    const key = 'env:CLAUDE_CODE_SESSION_ID=' + native;
    const started = readProcessEntry(harness.pid!)?.startedAt;
    await bindTerminalToSession(asker, root, [
      { key, source: 'CLAUDE_CODE_SESSION_ID', kind: 'provider' },
      { key: `harness:node:${harness.pid}@${started}|${key}`, source: 'process', kind: 'harness' },
    ]);
    expect(await preToolUse()).toBe(0);
    const [saved] = await listOpenOwnerQuestions(root);
    expect(saved?.question).toBe(question.question);
    originalId = saved?.decisionId;
    const opened = once(harness, 'message');
    harness.send('show');
    const [message] = await opened;
    expect(message).toEqual({ open: question });
  } finally {
    harness.kill('SIGKILL');
    expect(await exited).toEqual([null, 'SIGKILL']);
  }

  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'fresh-lead');
  await bindTestSession(fixture, 'ses_20261225000001_123def');
  await closeAllDatabases();
  const { board } = await computeFittedResumeBoard(root, {
    prs: false,
    mbx: false,
    gitPage: false,
    reconcile: true,
  });
  expect(board.ownerInput).toMatchObject([
    { question: question.question, options: ['Wait', 'Ship'] },
  ]);
  const decisionId = board.ownerInput![0]!.decisionId;
  expect(decisionId).toBe(originalId);
  expect(board.pendingQuestions).toEqual({ count: 1, read: `cleo ask show ${decisionId}` });
  expect(await readResumeLead(root, false)).toMatchObject({
    pendingQuestions: { count: 1, read: `cleo ask show ${decisionId}` },
  });
  expect(await showOwnerQuestion(root, decisionId)).toMatchObject({ ...question, answer: null });
  await answerOwner(root, { decisionId, via: 'ask-tool', option: 'Wait' });
  expect(await readResumeLead(root, false)).not.toHaveProperty('pendingQuestions');
});

it('T15872 reuses an explicit park, stores each additional question once and refuses invalid options', async () => {
  const root = fixture.tempDir;
  await seedTasks(fixture.accessor, [{ id: 'T001' }]);
  const { decisionId } = await askOwner(root, 'T001', { ...question, recommended: 'Wait' });
  const second = { ...question, question: 'Which follow-up?' };
  expect(await preToolUse([question, second])).toBe(0);
  expect(await preToolUse([question, second])).toBe(0);
  const open = await listOpenOwnerQuestions(root);
  expect(open).toHaveLength(2);
  expect(open).toContainEqual(expect.objectContaining({ decisionId, taskId: 'T001' }));
  expect((await readResumeLead(root, false)).pendingQuestions).toEqual({
    count: 2,
    read: 'cleo briefing --field /data/openQuestions',
  });
  expect(
    await preToolUse([
      { ...question, question: 'Do not write' },
      { ...question, options: [] },
    ]),
  ).toBe(2);
  vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
  expect(await preToolUse([{ ...question, question: 'Worker must relay' }])).toBe(2);
  expect(await listOpenOwnerQuestions(root)).toEqual(open);
});
