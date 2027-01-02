/** Whether a person sits at a session (T16862). Every session file here is made up. */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as ownerAsk from '../../tasks/owner-ask.js';
import {
  dialogAdvice,
  dialogRefusal,
  isPersonPrompt,
  personLimitMinutes,
  personPresent,
  rememberUnseen,
  unseenQuestions,
} from '../person-present.js';

/** The built module, for processes of their own. */
const BUILT = new URL('../../../dist/harness/person-present.js', import.meta.url).href;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-person-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
const user = (ago: number, content: unknown, over: object = {}) => ({
  type: 'user',
  timestamp: minutesAgo(ago),
  message: { role: 'user', content },
  ...over,
});
const typed = { origin: { kind: 'human' }, promptSource: 'typed' };
const old = user(300, 'Please start', typed);
const write = (lines: readonly object[], name = 'session.jsonl') => {
  const file = join(dir, name);
  writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  return file;
};
const stateOf = (...lines: object[]) => personPresent(write([old, ...lines]), {}).state;
const dialog = (ago: number, result: object) =>
  user(ago, [{ type: 'tool_result', tool_use_id: 't', content: 'x' }], {
    toolUseResult: { questions: [{ question: 'Ship?' }], ...result },
  });

/** What Claude Code 2.1 writes when a plan was approved. */
const plan = (ago: number, isAgent: boolean) =>
  user(ago, [{ type: 'tool_result', tool_use_id: 't', content: 'User has approved your plan.' }], {
    toolUseResult: { plan: '# Plan', isAgent, filePath: '/p.md', hasTaskTool: true },
  });

describe('personPresent', () => {
  it('sees a person in a typed prompt, an answered dialog and an approved plan', () => {
    expect(stateOf(user(5, 'Go on', typed))).toBe('here');
    expect(stateOf(user(5, 'Go on', { origin: { kind: 'human' }, promptSource: 'queued' }))).toBe(
      'here',
    );
    expect(stateOf(dialog(5, { answers: { 'Ship?': 'Wait' } }))).toBe('here');
    expect(stateOf(plan(5, false))).toBe('here');
  });

  it.each([
    [
      'a task notification',
      user(2, '<task-notification>x</task-notification>', {
        origin: { kind: 'task-notification' },
        promptSource: 'system',
      }),
    ],
    ['a message of another agent', user(2, 'Hello', { origin: { kind: 'peer' }, isMeta: true })],
    ['the line that announces mail', user(2, '[mbx] 2 new: from a-b', typed)],
    ['a tool result', user(2, [{ type: 'tool_result', content: 'Go on' }])],
    ['a turn of a subagent', user(2, 'Go on', { ...typed, isSidechain: true })],
    [
      'the summary of a compacted session',
      user(2, 'The person said go on', { isCompactSummary: true }),
    ],
    [
      'a dialog that closed by itself',
      dialog(2, { answers: { 'Ship?': 'Ship' }, afkTimeoutMs: 300_000 }),
    ],
    ['the plan of a teammate, which its lead approved', plan(2, true)],
    ['a dialog without an answer', dialog(2, { answers: {} })],
  ])('does not take %s for a person', (_what, line) => {
    expect(stateOf(line)).toBe('away');
  });

  it('never guesses from an input that names no author, but uses its age', () => {
    const sdk = (ago: number) => user(ago, 'Go on', { promptSource: 'sdk' });
    expect(personPresent(write([old, sdk(5)]), {})).toMatchObject({
      state: 'unknown',
      reason: expect.stringContaining('does not say whether a person wrote it'),
    });
    expect(stateOf(sdk(45))).toBe('away');
    // A person before it is still there.
    expect(stateOf(user(10, 'Go on', typed), sdk(5))).toBe('here');
  });

  it('takes an input that was queued for a person only when its origin says so', () => {
    const queued = (origin?: object, over: object = {}) => ({
      type: 'attachment',
      timestamp: minutesAgo(5),
      attachment: {
        type: 'queued_command',
        prompt: 'Go on',
        commandMode: 'prompt',
        origin,
        ...over,
      },
    });
    // Typed while the agent worked: Claude Code writes it as an attachment, or as a turn of its own.
    expect(stateOf(queued({ kind: 'human' }))).toBe('here');
    for (const kind of ['task-notification', 'peer', 'auto-continuation'])
      expect(stateOf(queued({ kind })), kind).toBe('away');
    expect(stateOf(queued({ kind: 'human' }, { prompt: '[mbx] 1 new: from a' }))).toBe('away');
    // Nobody can tell who queued these.
    expect(stateOf(queued())).toBe('unknown');
    expect(stateOf(user(5, 'Go on', { promptSource: 'queued' }))).toBe('unknown');
  });

  it('takes the limit from the environment', () => {
    const file = write([old, user(45, 'Go on', typed)]);
    expect(personPresent(file, {}).state).toBe('away');
    expect(personPresent(file, { CLEO_ASK_PERSON_MINUTES: '60' }).state).toBe('here');
    for (const bad of [undefined, '', '0', '-5', 'never'])
      expect(personLimitMinutes({ CLEO_ASK_PERSON_MINUTES: bad })).toBe(30);
  });

  it('says unknown without a file, and for a young session without an input', () => {
    expect(personPresent(undefined, {}).state).toBe('unknown');
    expect(personPresent(join(dir, 'gone.jsonl'), {}).state).toBe('unknown');
    const young = { type: 'assistant', timestamp: minutesAgo(3), message: { content: [] } };
    expect(personPresent(write([young]), {}).state).toBe('unknown');
  });

  it('is not misled by an older time inside a newer line, and reads past long answers', () => {
    const nested = {
      type: 'assistant',
      detail: { timestamp: minutesAgo(900) },
      timestamp: minutesAgo(1),
    };
    const snapshot = { type: 'file-history-snapshot', timestamp: minutesAgo(900) };
    const long = { type: 'assistant', timestamp: minutesAgo(2), text: 'x'.repeat(3 * 1024 * 1024) };
    expect(stateOf(user(5, 'Go on', typed), long, snapshot, nested)).toBe('here');
  });

  it('reads the inputs of Codex, which names no author', () => {
    const said = (ago: number) => ({
      type: 'event_msg',
      timestamp: minutesAgo(ago),
      payload: {
        type: 'item_completed',
        item: { type: 'UserMessage', content: [{ type: 'text', text: 'Go on' }] },
      },
    });
    expect(personPresent(write([said(300), said(5)]), {}).state).toBe('unknown');
    expect(personPresent(write([said(300), said(45)]), {}).state).toBe('away');
  });
});

describe('dialogAdvice', () => {
  const root = '/made/up';
  const env = (over: object = {}) => ({ HOME: dir, CLAUDE_CODE_SESSION_ID: 'ses-1', ...over });
  const session = (...lines: object[]) => {
    // Started in another folder than the project.
    const folder = join(dir, '.claude', 'projects', '-somewhere-else');
    mkdirSync(folder, { recursive: true });
    write(lines, join('.claude', 'projects', '-somewhere-else', 'ses-1.jsonl'));
  };
  const stored = () => existsSync(join(dir, '.cache', 'cleo', 'owner-wait', 'ses-1.stored'));

  it('opens where a person is, and keeps nothing for later', () => {
    session(old, user(5, 'Go on', typed));
    expect(dialogAdvice(root, 'D1', 'AskUserQuestion', env())).toMatchObject({
      open: 'open',
      reason: expect.stringContaining('5 minutes ago'),
      next: expect.stringContaining('AskUserQuestion'),
    });
    expect(stored()).toBe(false);
  });

  it('goes on without a dialog where nobody is, and leaves the matter undone', () => {
    session(old);
    const advice = dialogAdvice(root, 'D1', 'AskUserQuestion', env());
    expect(advice).toMatchObject({ open: 'skip', reason: expect.stringContaining('30 minutes') });
    expect(advice.next).toContain('Open no dialog');
    expect(advice.next).toContain('undone until it is answered');
    expect(advice.next).toContain("the person's next input");
    expect(stored()).toBe(true);
  });

  it('names what it does not know', () => {
    expect(dialogAdvice(root, 'D1', 'AskUserQuestion', env()).open).toBe('unknown');
    const other = dialogAdvice(root, 'D1', 'question', { HOME: dir, OPENCODE_SESSION_ID: 'x' });
    expect(other).toMatchObject({
      open: 'unknown',
      next: expect.not.stringContaining('next input'),
    });
  });

  it('sends a subagent to its orchestrator, and opens nothing without a tool', () => {
    session(old, user(5, 'Go on', typed));
    expect(
      dialogAdvice(root, 'D1', 'AskUserQuestion', env({ CLEO_AGENT_ROLE: 'worker' })),
    ).toMatchObject({ open: 'skip', reason: expect.stringContaining('orchestrator') });
    expect(dialogAdvice(root, 'D1', null, env()).open).toBe('skip');
  });
});

it('never says that an unsaved question is safe', () => {
  expect(dialogRefusal('nobody', 'shown')).toContain(
    "is stored and shown at the person's next input",
  );
  const text = dialogRefusal('nobody', { notStored: 'database is locked' });
  expect(text).toContain('NOT stored (database is locked)');
  expect(text).toContain('cleo ask');
  expect(text).toContain('next report');
  expect(text).not.toContain('is stored');
});

it('shows stored questions at the prompt of a person, not at mail or a notification', () => {
  expect(isPersonPrompt({ source: 'user', prompt: 'Hello' })).toBe(true);
  expect(isPersonPrompt({ source: 'sdk', prompt: 'Hello' })).toBe(true);
  expect(isPersonPrompt({ prompt: 'Hello' })).toBe(true);
  for (const input of [
    { source: 'system', prompt: 'Hello' },
    { source: 'loop_wakeup', prompt: 'Hello' },
    { source: 'user', prompt: '[mbx] 1 new: from a' },
    { prompt: '<task-notification>done</task-notification>' },
    {},
  ])
    expect(isPersonPrompt(input), JSON.stringify(input)).toBe(false);
});

describe('the questions that wait for a person', () => {
  const env = () => ({ HOME: dir, CLAUDE_CODE_SESSION_ID: 'ses-1' });
  const folder = () => join(dir, '.cache', 'cleo', 'owner-wait', 'ses-1.stored');
  const openNow = (...ids: string[]) =>
    vi.spyOn(ownerAsk, 'listOpenOwnerQuestions').mockResolvedValue(
      ids.map((decisionId) => ({
        decisionId,
        taskId: null,
        question: `Question ${decisionId}?`,
        options: ['Yes', 'No'],
        askedAt: minutesAgo(1),
      })),
    );
  afterEach(() => vi.restoreAllMocks());

  it('keeps an id once, and nothing without a session', () => {
    expect(rememberUnseen('/a', ['D1'], env())).toBe(true);
    expect(rememberUnseen('/a', ['D1', 'D2'], env())).toBe(true);
    expect(readdirSync(folder())).toHaveLength(2);
    expect(rememberUnseen('/a', ['D1'], { HOME: dir })).toBe(false);
    expect(rememberUnseen('/a', ['D1'], { HOME: dir, CLAUDE_CODE_SESSION_ID: '../x' })).toBe(false);
  });

  it('loses no question that is stored while another prompt shows the earlier ones', async () => {
    openNow('D1', 'D2', 'D3');
    rememberUnseen('/a', ['D1'], env());
    const first = await unseenQuestions('/a', env());
    expect(first?.forPerson).toContain('D1');
    // Stored after the prompt read the folder, and before it cleared what it showed.
    rememberUnseen('/a', ['D2'], env());
    first?.shown();
    const second = await unseenQuestions('/a', env());
    expect(second?.forPerson).toContain('D2');
    expect(second?.forPerson).not.toContain('D1');
    second?.shown();
    expect(existsSync(folder())).toBe(false);
    rememberUnseen('/a', ['D3'], env());
    expect((await unseenQuestions('/a', env()))?.forPerson).toContain('D3');
  });

  it('shows a question again when the prompt died before it was handed over', async () => {
    openNow('D1');
    rememberUnseen('/a', ['D1'], env());
    await unseenQuestions('/a', env());
    expect((await unseenQuestions('/a', env()))?.forPerson).toContain('D1');
  });

  it('leaves the questions of another project and an unfinished entry', async () => {
    openNow('D1');
    rememberUnseen('/a', ['D1'], env());
    rememberUnseen('/b', ['D9'], env());
    writeFileSync(join(folder(), 'half'), '{"id":"D5",');
    (await unseenQuestions('/a', env()))?.shown();
    expect(readdirSync(folder())).toHaveLength(2);
    expect(await unseenQuestions('/a', env())).toBeNull();
  });

  it('loses none of many processes that store while others show', async () => {
    const script = `
      import { rememberUnseen } from ${JSON.stringify(BUILT)};
      for (let i = 0; i < 40; i++)
        if (!rememberUnseen('/a', [process.argv[1] + i], process.env)) process.exitCode = 1;`;
    const writers = ['x', 'y', 'z'].map(
      (who) =>
        new Promise((done) =>
          spawn(process.execPath, ['--input-type=module', '-e', script, who], {
            env: { ...process.env, ...env() },
            stdio: 'inherit',
          }).on('exit', done),
        ),
    );
    const all = ['x', 'y', 'z'].flatMap((who) => Array.from({ length: 40 }, (_, i) => who + i));
    openNow(...all);
    const seen = new Set<string>();
    const take = async () => {
      const unseen = await unseenQuestions('/a', env());
      for (const [id] of unseen?.forPerson?.matchAll(/^[xyz]\d+/gm) ?? []) seen.add(id);
      unseen?.shown();
    };
    let running = true;
    const exits = Promise.all(writers).then((codes) => {
      running = false;
      return codes;
    });
    while (running) {
      await take();
      await new Promise((next) => setTimeout(next, 1));
    }
    expect(await exits).toEqual([0, 0, 0]);
    await take();
    expect([...seen].sort()).toEqual([...all].sort());
  });
});
