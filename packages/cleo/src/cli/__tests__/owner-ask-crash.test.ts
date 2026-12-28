/** A native dialog stays open until its harness dies. No Stop or tool result. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
import { BrainDataAccessor } from '@cleocode/core/store/memory-accessor.js';
import { bindTerminalToSession, endSession } from '@cleocode/core/store/session-store.js';
import { closeAllDatabases } from '@cleocode/core/store/sqlite.js';
import {
  answerOwner,
  askOwner,
  listOpenOwnerQuestions,
  parkAskToolQuestions,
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

function nativeCall(questions = [question], call = 'toolu_ask') {
  return {
    session_id: native,
    hook_event_name: 'PreToolUse',
    tool_name: 'AskUserQuestion',
    tool_use_id: call,
    tool_input: { questions },
    tool_response: { answers: 'PRIVATE' },
  };
}

async function runDialog(
  event: string,
  questions = [question],
  call = 'toolu_ask',
  answers?: Record<string, string>,
) {
  const input = nativeCall(questions, call);
  const output: string[] = [];
  const code = await runHookCli(
    event === 'PreToolUse' ? ['ask-enforce', '--park'] : ['ask-enforce'],
    {
      cwd: fixture.tempDir,
      env: process.env,
      readStdin: async () =>
        JSON.stringify({
          ...input,
          hook_event_name: event,
          tool_response: answers
            ? { questions, answers, annotations: 'PRIVATE' }
            : input.tool_response,
        }),
      writeStdout: (s) => output.push(s),
      writeStderr: (s) => output.push(s),
    },
  );
  expect(output.join('')).not.toContain('PRIVATE');
  return { code, message: output.join('') };
}

async function preToolUse(questions = [question], call = 'toolu_ask') {
  return (await runDialog('PreToolUse', questions, call)).code;
}

async function postToolUse(
  answers: Record<string, string>,
  questions = [question],
  call = 'toolu_ask',
) {
  const result = await runDialog('PostToolUse', questions, call, answers);
  expect(result.code).toBe(0);
  return result.message;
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

it.each([
  ['missing tool input', undefined, 0],
  ['missing questions', {}, 0],
  ['no questions', { questions: [] }, 0],
  ['a malformed list', { questions: 'PRIVATE' }, 2],
  ['a malformed question', { questions: [question, { question: 'PRIVATE' }] }, 2],
] as const)('handles %s on a bound main session without a partial park', async (_, tool_input, expected) => {
  const stderr: string[] = [];
  const stdout: string[] = [];
  const code = await runHookCli(['ask-enforce', '--park'], {
    cwd: fixture.tempDir,
    env: process.env,
    readStdin: async () => JSON.stringify({ ...nativeCall(), tool_input }),
    writeStdout: (s) => stdout.push(s),
    writeStderr: (s) => stderr.push(s),
  });
  expect(code).toBe(expected);
  expect(stdout).toEqual([]);
  expect(stderr).toEqual([expect.stringMatching(expected === 0 ? /warning/ : /could not save/)]);
  expect(stderr[0]).not.toContain('PRIVATE');
  expect(await listOpenOwnerQuestions(fixture.tempDir)).toEqual([]);
});

it('T16104 keeps the unassigned dialog through a cold read and accepts only its own callback', async () => {
  const root = fixture.tempDir;
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  const exact = { [question.question]: 'Ship' };
  expect(await preToolUse()).toBe(0);
  await closeAllDatabases();
  const [open] = await listOpenOwnerQuestions(root);
  expect(open).toMatchObject({
    question: question.question,
    conversationId: native,
    binding: 'unassigned',
    taskId: null,
    taskSource: 'none',
    askedAt: expect.any(String),
  });
  const decisionId = open!.decisionId;
  expect(await readResumeLead(root, false)).toMatchObject({
    pendingQuestions: { count: 1, read: `cleo ask show ${decisionId}` },
  });
  await expect(
    answerOwner(root, { decisionId, via: 'ask-tool', option: 'Ship' }),
  ).rejects.toThrow();
  expect(await postToolUse(exact, [question], 'wrong-call')).toMatch(/pending/);
  expect(
    await parkAskToolQuestions(
      root,
      { ...process.env, CLAUDE_CODE_SESSION_ID: 'other' },
      'toolu_ask',
      { questions: [question] },
    ),
  ).toBe(true);
  expect(await listOpenOwnerQuestions(root)).toHaveLength(2);
  expect(await postToolUse(exact)).toBe('');
  await closeAllDatabases();
  expect(await showOwnerQuestion(root, decisionId)).toMatchObject({
    id: decisionId,
    conversationId: native,
    binding: 'unassigned',
    askedAt: open!.askedAt,
    sessionId: null,
    answer: { option: 'Ship' },
    via: 'ask-tool',
  });
  expect(await listOpenOwnerQuestions(root)).toMatchObject([{ conversationId: 'other' }]);
  expect(await postToolUse(exact)).toMatch(/pending/);
});

it.each([
  'ended',
  'foreign',
  'unknown',
])('T16104 saves the native dialog without attribution when the exported session is %s', async (kind) => {
  const root = fixture.tempDir;
  if (kind === 'ended') await endSession(asker, undefined, root);
  if (kind === 'foreign') {
    await bindTerminalToSession(asker, root, [
      {
        key: 'env:CLAUDE_CODE_SESSION_ID=other',
        source: 'CLAUDE_CODE_SESSION_ID',
        kind: 'provider',
      },
    ]);
  }
  vi.stubEnv('CLEO_SESSION_ID', kind === 'unknown' ? 'ses_20261225000002_654abc' : asker);
  expect(await preToolUse()).toBe(0);
  await closeAllDatabases();
  const [saved] = await listOpenOwnerQuestions(root);
  expect(saved).toMatchObject({ binding: 'unassigned', conversationId: native });
  expect(await postToolUse({ [question.question]: 'Wait' })).toBe('');
  await closeAllDatabases();
  expect(await showOwnerQuestion(root, saved!.decisionId)).toMatchObject({
    sessionId: null,
    answer: { option: 'Wait' },
    via: 'ask-tool',
    answerConversationId: native,
  });
});

it('T16104 leaves a project with only metadata untouched', async () => {
  const root = resolve(fixture.tempDir, 'metadata-only');
  const dir = resolve(root, '.cleo');
  mkdirSync(dir, { recursive: true });
  vi.stubEnv('CLEO_ROOT', root);
  vi.stubEnv('CLEO_DIR', dir);
  vi.stubEnv('CLAUDE_PROJECT_DIR', root);
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  const { code, message } = await runDialog('PreToolUse');
  expect(code).toBe(2);
  expect(message).toContain('This project has no CLEO store yet');
  expect(message).toContain('cleo init --here');
  expect(message).not.toContain('cleo ask');
  expect(existsSync(resolve(dir, 'cleo.db'))).toBe(false);
});

it('T16104 leaves an interrupted unassigned question open and never accepts a child', async () => {
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  expect(await preToolUse()).toBe(0);
  await runDialog('Interrupt');
  expect(await postToolUse({ [question.question]: 'Wait' })).toMatch(/pending/);
  vi.stubEnv('CLEO_AGENT_ROLE', 'subagent');
  expect(await preToolUse([{ ...question, question: 'Child prompt' }])).toBe(2);
  expect(await listOpenOwnerQuestions(fixture.tempDir)).toMatchObject([{ conversationId: native }]);
});

it('T16104 a project identity mismatch blocks display and gives the model a recovery command', async () => {
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'wrong-conversation');
  const result = await runDialog('PreToolUse');
  expect(result.code).toBe(2);
  expect(result.message).toContain('cleo ask <taskId> --request');
  expect(await listOpenOwnerQuestions(fixture.tempDir)).toEqual([]);
});

it.each([
  true,
  false,
])('T16182 reads header or text without parking the named task (bound %s)', async (bound) => {
  if (!bound) vi.stubEnv('CLEO_SESSION_ID', undefined);
  const root = fixture.tempDir;
  await seedTasks(fixture.accessor, [{ id: 'T011' }, { id: 'T012' }]);
  const before = await fixture.accessor.loadSingleTask('T011');
  const first = { ...question, header: 'T011', question: 'Which box size do we order?' };
  const second = { ...question, question: 'For T011, which tape for T011, not T404?' };
  const both = { ...question, header: 'T012', question: 'What about T011?' };
  const missing = { ...question, question: 'Check T404 or AT011?' };
  const questions = [first, second, both, missing];
  expect(await preToolUse(questions)).toBe(0);
  const { board } = await computeFittedResumeBoard(root, {
    prs: false,
    mbx: false,
    gitPage: false,
  });
  for (const q of questions) {
    const named = q === first || q === second;
    const item = board.ownerInput!.find((r) => r.question === q.question)!;
    expect(item).toMatchObject({
      taskId: named ? 'T011' : null,
      taskSource: named ? 'text' : 'none',
    });
    expect(await showOwnerQuestion(root, item.decisionId)).toMatchObject({
      task: item.taskId,
      taskSource: named ? 'text' : 'none',
    });
  }
  expect(
    await postToolUse(Object.fromEntries(questions.map((q) => [q.question, 'Wait'])), questions),
  ).toBe('');
  expect(await listOpenOwnerQuestions(root)).toHaveLength(0);
  expect(await fixture.accessor.loadSingleTask('T011')).toEqual(before);
});

it('keeps a cancelled question open even if a late answer arrives for that call', async () => {
  expect(await preToolUse()).toBe(0);
  expect((await runDialog('Interrupt')).code).toBe(0);
  expect(await postToolUse({ [question.question]: 'Ship' })).toMatch(/pending/);
  expect(await listOpenOwnerQuestions(fixture.tempDir)).toHaveLength(1);
});

it('records the exact native choices against the original task and project decisions after reopening', async () => {
  const root = fixture.tempDir;
  await seedTasks(fixture.accessor, [{ id: 'T001' }]);
  const { decisionId } = await askOwner(root, 'T001', { ...question, recommended: 'Wait' });
  const second = { ...question, question: 'Which follow-up?' };
  expect(await preToolUse([question, second])).toBe(0);
  const other = (await listOpenOwnerQuestions(root)).find((q) => q.question === second.question)!;
  await closeAllDatabases();
  expect(
    await postToolUse({ [second.question]: 'Wait', [question.question]: 'Ship' }, [
      question,
      second,
    ]),
  ).toBe('');
  await closeAllDatabases();
  expect(await showOwnerQuestion(root, decisionId)).toMatchObject({
    answer: { option: 'Ship', note: null },
    answeredBy: 'owner',
    via: 'ask-tool',
    sessionId: asker,
  });
  expect(await showOwnerQuestion(root, other.decisionId)).toMatchObject({
    answer: { option: 'Wait' },
  });
  expect((await fixture.accessor.loadSingleTask('T001'))?.status).toBe('pending');
  expect(await listOpenOwnerQuestions(root)).toEqual([]);
});

it('refuses stale calls, other questions, changed options and loose or private text', async () => {
  const root = fixture.tempDir;
  const exact = { [question.question]: 'Ship' };
  expect(await preToolUse([question], 'old')).toBe(0);
  expect(await preToolUse()).toBe(0);
  const open = await listOpenOwnerQuestions(root);
  expect(await postToolUse(exact, [question], 'old')).toMatch(/pending/);
  expect(await preToolUse([], 'no-questions')).toBe(0);
  expect(await postToolUse(exact)).toMatch(/pending/);
  expect(await preToolUse()).toBe(0);
  expect(
    await postToolUse(exact, [{ ...question, options: [...question.options].reverse() }]),
  ).toMatch(/pending/);
  const invalid: Record<string, string>[] = [
    { Other: 'Ship' },
    { [question.question]: 'ship' },
    { [question.question]: 'Ship ' },
    { [question.question]: 'PRIVATE I vote Ship' },
  ];
  for (const [i, answers] of invalid.entries()) {
    const call = 'retry-' + i;
    expect(await preToolUse([question], call)).toBe(0);
    expect(await postToolUse(answers, [question], call)).toMatch(/pending/);
  }
  expect(await listOpenOwnerQuestions(root)).toEqual(open);
  expect(await preToolUse([question], 'new')).toBe(0);
  expect(await postToolUse(exact, [question], 'new')).toBe('');
  expect(await preToolUse([question], 'again')).toBe(0);
  expect(await postToolUse(exact, [question], 'new')).toMatch(/pending/);
  const pending = await listOpenOwnerQuestions(root);
  expect(pending).toHaveLength(1);
  expect(pending[0]?.decisionId).not.toBe(open[0]?.decisionId);
});

it('serializes concurrent native parks within a session without reusing another session’s decision', async () => {
  const root = fixture.tempDir;
  const bin = resolve(import.meta.dirname, '../../../bin/cleo.js');
  const park = async () => {
    const child = spawn(process.execPath, [bin, 'hook', 'ask-enforce', '--park'], {
      cwd: root,
      env: { ...process.env, CLEO_ROOT: root, CLEO_PROJECT_ROOT: root, CLAUDE_PROJECT_DIR: root },
    });
    const exited = once(child, 'close');
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdin.end(JSON.stringify(nativeCall()));
    const [code] = await exited;
    expect(code, stderr).toBe(0);
    expect(stderr).not.toContain('Opening without saving');
  };
  await Promise.all([park(), park()]);
  const open = await listOpenOwnerQuestions(root);
  expect(open).toHaveLength(1);
  await bindTestSession(fixture, 'ses_20261225000001_123def');
  // Force a competing writer into the lookup/insert gap regardless of child scheduling.
  const find = BrainDataAccessor.prototype.findDecisions;
  const lookup = vi
    .spyOn(BrainDataAccessor.prototype, 'findDecisions')
    .mockImplementationOnce(async function (this: BrainDataAccessor, params) {
      const rows = await find.call(this, params);
      const contender = new DatabaseSync(resolve(fixture.cleoDir, 'cleo.db'));
      try {
        contender.exec('PRAGMA busy_timeout = 0');
        expect(() => contender.exec('BEGIN IMMEDIATE')).toThrow(/locked|busy/i);
      } finally {
        contender.close();
      }
      return rows;
    });
  const { tool_use_id, tool_input } = nativeCall();
  expect(await parkAskToolQuestions(root, process.env, tool_use_id, tool_input)).toBe(true);
  expect(lookup).toHaveBeenCalled();
  expect(await listOpenOwnerQuestions(root)).toHaveLength(2);
  expect(await postToolUse({ [question.question]: 'Wait' })).toBe('');
  expect(await listOpenOwnerQuestions(root)).toEqual(open);
});
