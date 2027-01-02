/** A native dialog stays open until its harness dies. No Stop or tool result. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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
import { bindTerminalToSession } from '@cleocode/core/store/session-store.js';
import { closeAllDatabases } from '@cleocode/core/store/sqlite.js';
import {
  answerOwner,
  askOwner,
  listOpenOwnerQuestions,
  parkAskToolQuestions,
  showOwnerQuestion,
} from '@cleocode/core/tasks/owner-ask.js';
import { runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_OWNER_PARK_COMMAND } from '../../../../adapters/src/providers/shared/heavy-command-hook-install.js';
import { askCommand } from '../commands/ask.js';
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
  ).toBe(0);
  vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
  expect(await preToolUse([{ ...question, question: 'Worker must relay' }])).toBe(2);
  expect(await listOpenOwnerQuestions(root)).toEqual(open);
});

it.each([
  ['missing tool input', undefined, /no owner questions/],
  ['missing questions', {}, /no owner questions/],
  ['no questions', { questions: [] }, /no owner questions/],
  ['a malformed list', { questions: 'PRIVATE' }, /could not save/],
  ['a malformed question', { questions: [question, { question: 'PRIVATE' }] }, /could not save/],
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
  expect(code).toBe(0);
  expect(stderr).toEqual([]);
  expect(JSON.parse(stdout.join('')).systemMessage).toMatch(expected);
  expect(stdout.join('')).not.toContain('PRIVATE');
  expect(await listOpenOwnerQuestions(fixture.tempDir)).toEqual([]);
});

it('T16711 opens and says why when a helper session has taken the conversation', async () => {
  vi.stubEnv('CLEO_AGENT_ROLE', undefined);
  const [session] = await fixture.accessor.loadSessions({ id: asker });
  await fixture.accessor.upsertSingleSession({
    ...session!,
    parentSessionId: 'ses_20261225000009_1ead00',
  });
  const result = await runDialog('PreToolUse');
  expect(result.code).toBe(0);
  expect(result.message).toContain('could not save the owner question: Subagents must relay');
  expect(await listOpenOwnerQuestions(fixture.tempDir)).toEqual([]);
});

it('warns and allows a main session with no CLEO binding without writing a decision', async () => {
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  const result = await runDialog('PreToolUse');
  expect(result.code).toBe(0);
  expect(result.message).toMatch(/warning/);
  expect(await listOpenOwnerQuestions(fixture.tempDir)).toEqual([]);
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
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdin.end(JSON.stringify(nativeCall()));
    const [code] = await exited;
    expect(code, stderr).toBe(0);
    expect(stdout + stderr).toBe('');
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

it('T16862 gives up on a locked store after about ten seconds, without a no', async () => {
  const root = fixture.tempDir;
  const writer = new DatabaseSync(resolve(fixture.cleoDir, 'cleo.db'));
  writer.exec('BEGIN IMMEDIATE');
  try {
    const bin = resolve(import.meta.dirname, '../../../bin/cleo.js');
    const started = Date.now();
    const child = spawn(
      process.execPath,
      [bin, 'hook', 'ask-enforce', '--park', '--open-on-failure'],
      {
        cwd: root,
        env: { ...process.env, CLEO_ROOT: root, CLEO_PROJECT_ROOT: root, CLAUDE_PROJECT_DIR: root },
        stdio: ['pipe', 'ignore', 'ignore'],
      },
    );
    child.stdin.end(JSON.stringify(nativeCall()));
    // The shell takes any end but exit 2 for "open the dialog with a warning".
    expect(await once(child, 'close')).toEqual([null, 'SIGKILL']);
    expect(Date.now() - started).toBeLessThan(15_000);
  } finally {
    writer.exec('ROLLBACK');
    writer.close();
  }
  expect(await listOpenOwnerQuestions(root)).toEqual([]);
}, 30_000);

describe('a dialog where nobody sits (T16862)', () => {
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
  /** The session file, whose last input a person typed so many minutes ago. */
  const typedAt = (minutes: number): string => {
    const file = join(fixture.tempDir, 'session.jsonl');
    const row = (ago: number) => ({
      type: 'user',
      timestamp: minutesAgo(ago),
      origin: { kind: 'human' },
      message: { role: 'user', content: 'Go on' },
    });
    writeFileSync(file, [row(600), row(minutes)].map((r) => `${JSON.stringify(r)}\n`).join(''));
    return file;
  };
  const hook = async (input: object, flags: string[] = [], env = process.env) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runHookCli(['ask-enforce', ...flags], {
      cwd: fixture.tempDir,
      env,
      readStdin: async () => JSON.stringify({ session_id: native, ...input }),
      writeStdout: (s) => out.push(s),
      writeStderr: (s) => err.push(s),
    });
    return { code, out: out.join(''), err: err.join('') };
  };
  const open = (transcript_path: string, env = process.env) =>
    hook({ ...nativeCall(), transcript_path }, ['--park'], env);
  const prompt = (text: string, source?: string) =>
    hook({ hook_event_name: 'UserPromptSubmit', prompt: text, ...(source && { source }) });
  const openIds = async () =>
    (await listOpenOwnerQuestions(fixture.tempDir)).map(({ decisionId }) => decisionId);

  // The installed shell command and the real CLI, against a store that stays locked for longer.
  it.each([
    ['refuses at the time limit where nobody sits', 45, 2],
    ['opens at the time limit where somebody sits', 1, 0],
  ] as const)(
    'with a locked store %s',
    async (_, minutes, expected) => {
      const bin = join(fixture.tempDir, 'bin');
      mkdirSync(bin);
      const cli = resolve(import.meta.dirname, '../../../bin/cleo.js');
      writeFileSync(join(bin, 'cleo'), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, {
        mode: 0o700,
      });
      const transcript_path = typedAt(minutes);
      const writer = new DatabaseSync(resolve(fixture.cleoDir, 'cleo.db'));
      writer.exec('BEGIN IMMEDIATE');
      const said = { stdout: '', stderr: '' };
      try {
        const started = Date.now();
        const child = spawn('/bin/sh', ['-c', NATIVE_OWNER_PARK_COMMAND], {
          cwd: fixture.tempDir,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            CLEO_ROOT: fixture.tempDir,
            CLEO_PROJECT_ROOT: fixture.tempDir,
            CLAUDE_PROJECT_DIR: fixture.tempDir,
          },
        });
        child.stdout.on('data', (chunk) => (said.stdout += chunk));
        child.stderr.on('data', (chunk) => (said.stderr += chunk));
        child.stdin.end(JSON.stringify({ ...nativeCall(), transcript_path }));
        expect(await once(child, 'close')).toEqual([expected, null]);
        // It was the limit that ended it, not an early failure.
        expect(Date.now() - started).toBeGreaterThan(8_500);
        expect(Date.now() - started).toBeLessThan(15_000);
      } finally {
        writer.exec('ROLLBACK');
        writer.close();
      }
      if (expected === 2) {
        expect(said.stdout).toBe('');
        expect(said.stderr).toContain('CLEO keeps this question dialog closed: no person typed');
        expect(said.stderr).toContain('NOT stored (the store gave no answer within 9 seconds)');
      } else expect(JSON.parse(said.stdout).systemMessage).toContain('may not be stored');
      expect(await openIds()).toEqual([]);
    },
    30_000,
  );

  it('is refused and stored once, then shown once at the next prompt of a person', async () => {
    const away = typedAt(45);
    const refused = await open(away);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain(
      'no person typed or answered in this session in the last 30 minutes',
    );
    expect(refused.err).toContain('The question is stored');
    expect(refused.err).toContain('undone until it is answered');
    const [id] = await openIds();
    expect((await open(away)).code).toBe(2);
    expect(await openIds()).toEqual([id]);

    expect((await prompt('[mbx] 1 new: from a')).out).toBe('');
    expect((await prompt('<task-notification>x</task-notification>', 'system')).out).toBe('');
    const shown = JSON.parse((await prompt('I am back', 'user')).out);
    expect(shown.systemMessage).toContain(id);
    expect(shown.systemMessage).toContain('Which release?');
    expect(shown.hookSpecificOutput.additionalContext).toContain('answers none of them');
    expect((await prompt('And now?', 'user')).out).toBe('');
    // Shown is not answered.
    expect(await openIds()).toEqual([id]);

    // Somebody is here again, so the same question opens.
    expect(await open(typedAt(1))).toMatchObject({ code: 0, err: '' });
    expect(await openIds()).toEqual([id]);
  });

  it('shows nothing that was answered meanwhile', async () => {
    await open(typedAt(45));
    const [id] = await openIds();
    await open(typedAt(1));
    await postToolUse({ [question.question]: 'Wait' });
    expect(await openIds()).not.toContain(id);
    expect((await prompt('Hello', 'user')).out).toBe('');
  });

  it('leaves the task of a question blocked until the owner answers', async () => {
    await seedTasks(fixture.accessor, [{ id: 'T001', title: 'Delete the archive' }]);
    await askOwner(fixture.tempDir, 'T001', { ...question, recommended: 'Wait' });
    expect((await open(typedAt(45))).code).toBe(2);
    await prompt('I am back', 'user');
    expect(await fixture.accessor.loadSingleTask('T001')).toMatchObject({ status: 'blocked' });
  });

  it('says so plainly when the question could not be saved', async () => {
    const away = typedAt(45);
    const failing = vi
      .spyOn(BrainDataAccessor.prototype, 'findDecisions')
      .mockRejectedValue(new Error('disk is full'));
    const refused = await open(away);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('NOT stored (disk is full)');
    expect(refused.err).toContain('next report');
    // With a person there it opens with the real reason, as before (T16711).
    const opened = await open(typedAt(1));
    expect(opened.code).toBe(0);
    expect(JSON.parse(opened.out).systemMessage).toContain(
      'could not save the owner question: disk is full',
    );
    failing.mockRestore();

    const unbound = { ...process.env, CLAUDE_CODE_SESSION_ID: 'somebody-else' };
    const lost = await open(typedAt(45), unbound);
    expect(lost).toMatchObject({ code: 2, err: expect.stringContaining('NOT stored (no main') });
    expect((await open(typedAt(1), unbound)).code).toBe(0);
    expect(await openIds()).toEqual([]);
  });

  it('refuses nothing when enforcing is off or nobody can tell', async () => {
    const away = typedAt(45);
    for (const mode of ['off', 'warn'])
      expect((await open(away, { ...process.env, CLEO_ASK_ENFORCE: mode })).code).toBe(0);
    expect((await open(join(fixture.tempDir, 'gone.jsonl'))).code).toBe(0);
    expect((await open(away, { ...process.env, CLEO_ASK_PERSON_MINUTES: '60' })).code).toBe(0);
  });

  it('never records what a dialog returned by itself as the answer', async () => {
    const here = typedAt(1);
    await open(here);
    const [id] = await openIds();
    const closed = {
      ...nativeCall(),
      hook_event_name: 'PostToolUse',
      tool_response: {
        questions: [question],
        answers: { [question.question]: 'Ship' },
        afkTimeoutMs: 300_000,
      },
    };
    expect((await hook(closed)).code).toBe(0);
    expect(await openIds()).toEqual([id]);
    const relay = () =>
      answerOwner(fixture.tempDir, { decisionId: id!, option: 'Ship', via: 'ask-tool' });
    await expect(relay()).rejects.toThrow('nobody chose');
    expect(await openIds()).toEqual([id]);

    // Put to the owner again. An open dialog is no answer yet either.
    await open(here);
    await expect(relay()).rejects.toThrow('nobody chose');
    await postToolUse({ [question.question]: 'Wait' });
    expect(await openIds()).toEqual([]);
  });

  it('takes no relayed answer after a refused dialog until the owner answered one', async () => {
    await open(typedAt(45));
    const [id] = await openIds();
    const relay = () =>
      answerOwner(fixture.tempDir, { decisionId: id!, option: 'Wait', via: 'ask-tool' });
    await expect(relay()).rejects.toThrow('nobody chose');
    // A late answer to the refused call is none.
    await postToolUse({ [question.question]: 'Ship' });
    await expect(relay()).rejects.toThrow('nobody chose');
    expect(await openIds()).toEqual([id]);

    // The owner answers in words of their own, and the agent names the option they meant.
    await open(typedAt(1));
    await postToolUse({ [question.question]: 'Better not yet' });
    expect(await openIds()).toEqual([id]);
    await relay();
    expect(await openIds()).toEqual([]);
  });

  it('frees only the questions of a dialog that got an answer', async () => {
    const second = { ...question, question: 'Which day?' };
    const away = { ...nativeCall([question, second]), transcript_path: typedAt(45) };
    expect((await hook(away, ['--park'])).code).toBe(2);
    const open2 = await listOpenOwnerQuestions(fixture.tempDir);
    const idOf = (q: string) => open2.find((row) => row.question === q)!.decisionId;
    await hook({ ...away, transcript_path: typedAt(1) }, ['--park']);
    await postToolUse({ [question.question]: 'In my own words' }, [question, second]);
    const relay = (decisionId: string) =>
      answerOwner(fixture.tempDir, { decisionId, option: 'Wait', via: 'ask-tool' });
    await expect(relay(idOf('Which day?'))).rejects.toThrow('nobody chose');
    await relay(idOf(question.question));
    expect(await openIds()).toEqual([idOf('Which day?')]);
  });

  it('promises the next input only when the question will be shown there', async () => {
    // A file lies where the folder of the marks would be.
    mkdirSync(join(fixture.tempDir, '.cache', 'cleo'), { recursive: true });
    writeFileSync(join(fixture.tempDir, '.cache', 'cleo', 'owner-wait'), '');
    const refused = await open(typedAt(45));
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('stored and listed in `cleo briefing`');
    expect(refused.err).not.toContain('next input');
    expect(await openIds()).toHaveLength(1);
  });

  it('cleo ask says with the stored question whether to open a dialog', async () => {
    await seedTasks(fixture.accessor, [{ id: 'T001', title: 'Delete the archive' }]);
    const sessions = join(fixture.tempDir, '.claude', 'projects', 'made-up');
    mkdirSync(sessions, { recursive: true });
    const request = JSON.stringify({ ...question, recommended: 'Wait' });
    const ask = async () => {
      const out: string[] = [];
      const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        out.push(String(chunk));
        return true;
      });
      await runCommand(askCommand, { rawArgs: ['T001', '--request', request] }).finally(() =>
        write.mockRestore(),
      );
      return JSON.parse(out.join('')).data;
    };
    renameSync(typedAt(45), join(sessions, `${native}.jsonl`));
    const away = await ask();
    expect(away.dialog).toMatchObject({ open: 'skip', next: expect.stringContaining('no dialog') });
    expect(await openIds()).toContain(away.decisionId);
    // Stored where nobody sits, so no relayed answer counts before a dialog was answered.
    const relay = () =>
      answerOwner(fixture.tempDir, {
        decisionId: away.decisionId,
        option: 'Wait',
        via: 'ask-tool',
      });
    await expect(relay()).rejects.toThrow('nobody chose');
    expect(JSON.parse((await prompt('I am back', 'user')).out).systemMessage).toContain(
      `${away.decisionId} (T001)`,
    );
    renameSync(typedAt(1), join(sessions, `${native}.jsonl`));
    expect((await ask()).dialog).toMatchObject({
      open: 'open',
      next: expect.stringContaining('AskUserQuestion'),
    });
    // Another session puts it to the owner: the answer there frees the question of this one, too.
    await bindTestSession(fixture, 'ses_20261225000001_123def');
    await open(typedAt(1));
    await postToolUse({ [question.question]: 'In my own words' });
    await relay();
    expect(await openIds()).not.toContain(away.decisionId);
  });

  it('gives the same advice at the end of a turn', async () => {
    const stop = async (minutes: number) =>
      JSON.parse(
        (
          await hook({
            hook_event_name: 'Stop',
            last_assistant_message: 'Done. Should I delete the old archive?',
            transcript_path: typedAt(minutes),
          })
        ).out || '{}',
      ).reason as string;
    const away = await stop(45);
    expect(away).toContain('Nobody is at this session');
    expect(away).toContain('cleo ask');
    expect(away).not.toContain('AskUserQuestion');
    expect(await stop(1)).toContain('AskUserQuestion');
  });
});
