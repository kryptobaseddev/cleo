/** Whether a person sits at a session (T16862). Every session file here is made up. */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  dialogAdvice,
  dialogRefusal,
  isPersonPrompt,
  personLimitMinutes,
  personPresent,
  rememberUnseen,
} from '../person-present.js';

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

describe('personPresent', () => {
  it('sees a person in a typed prompt and in an answered dialog', () => {
    expect(stateOf(user(5, 'Go on', typed))).toBe('here');
    expect(stateOf(user(5, 'Go on', { origin: { kind: 'human' }, promptSource: 'queued' }))).toBe(
      'here',
    );
    expect(stateOf(dialog(5, { answers: { 'Ship?': 'Wait' } }))).toBe('here');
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
  expect(dialogRefusal('nobody')).toContain('is stored');
  const text = dialogRefusal('nobody', 'database is locked');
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

it('keeps an id once, and nothing without a session', () => {
  const env = { HOME: dir, CLAUDE_CODE_SESSION_ID: 'ses-1' };
  expect(rememberUnseen('/a', ['D1'], env)).toBe(true);
  expect(rememberUnseen('/a', ['D1', 'D2'], env)).toBe(true);
  expect(rememberUnseen('/a', ['D1'], { HOME: dir })).toBe(false);
  expect(rememberUnseen('/a', ['D1'], { HOME: dir, CLAUDE_CODE_SESSION_ID: '../x' })).toBe(false);
});
