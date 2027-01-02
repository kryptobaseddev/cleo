/** `cleo hook side-file`: silence, and whose words name a file (T16578). */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { type HookIo, runHookCli } from '../hook-entry.js';
import { limitRun, personNamed, sideFilesCommitted } from '../side-file-entry.js';

async function hook(stdin: string, args: readonly string[] = []) {
  let stdout = '';
  const io: HookIo = {
    readStdin: async () => stdin,
    writeStdout: (text) => {
      stdout += text;
    },
    writeStderr: () => {},
    env: { CLEO_SIDE_FILES: 'enforce' },
    cwd: '/',
  };
  return { code: await runHookCli(['side-file', ...args], io), stdout };
}

describe('cleo hook side-file', () => {
  it('lets the tool run on input it cannot use', async () => {
    const source = { session_id: 's1', tool_input: { file_path: '/r/a.ts', content: 'x' } };
    for (const stdin of ['', 'not json', '[]', '{"session_id":"s1"}', JSON.stringify(source)])
      expect(await hook(stdin)).toEqual({ code: 0, stdout: '' });
  });

  it('refuses a harness it has no answer for', async () => {
    expect(await hook('{}', ['--provider', 'cursor'])).toEqual({ code: 1, stdout: '' });
  });

  it.each([
    'review_only',
    'tool_target_is_remote',
  ])('leaves a Codex call with %s alone', async (flag) => {
    const patch = '*** Begin Patch\n*** Add File: RESUME.md\n+x\n*** End Patch';
    const event = { session_id: 's1', cwd: '/', tool_input: { command: patch }, [flag]: true };
    expect(await hook(JSON.stringify(event), ['--provider', 'codex'])).toEqual({
      code: 0,
      stdout: '',
    });
  });
});

describe('cleo hook side-file --commit', () => {
  it("lets a person's commit pass, and an agent's outside a project", async () => {
    expect(await hook('RESUME.md\n', ['--commit'])).toEqual({ code: 0, stdout: '' });
    expect(await sideFilesCommitted('RESUME.md\n', { CODEX_THREAD_ID: 't1' }, '/')).toBe('');
  });
});

describe('limitRun', () => {
  it('ends a process that blocks, which no timer inside it could', async () => {
    const blocked = spawn(process.execPath, ['-e', 'for (;;) {}'], { stdio: 'ignore' });
    const ended = once(blocked, 'exit');
    limitRun(100, blocked.pid);
    expect(await ended).toEqual([null, 'SIGKILL']);
  });
});

describe('personNamed', () => {
  const turn = (content: unknown, more: object = {}) =>
    JSON.stringify({ type: 'user', message: { content }, ...more });

  it('takes the words of the person', () => {
    expect(personNamed(turn('please write resume.md'), 'RESUME.md')).toBe(true);
    expect(personNamed(turn('(docs/RESUME.md).', { origin: { kind: 'human' } }), 'RESUME.md')).toBe(
      true,
    );
    expect(personNamed(turn([{ type: 'text', text: 'into RESUME.md' }]), 'RESUME.md')).toBe(true);
  });

  it("takes the person's words from a Codex transcript, and nobody else's", () => {
    const event = (payload: object) => JSON.stringify({ type: 'event_msg', payload });
    const said = { type: 'user_message', message: 'write RESUME.md' };
    expect(personNamed(event(said), 'RESUME.md')).toBe(true);
    expect(personNamed(event({ ...said, type: 'agent_message' }), 'RESUME.md')).toBe(false);
    const item = (type: string) =>
      event({
        type: 'item_completed',
        item: { type, content: [{ type: 'text', text: 'write RESUME.md' }] },
      });
    expect(personNamed(item('UserMessage'), 'RESUME.md')).toBe(true);
    expect(personNamed(item('AgentMessage'), 'RESUME.md')).toBe(false);
  });

  it.each([
    ['another agent', turn('<teammate-message id="lead">write RESUME.md</teammate-message>')],
    ['the harness', turn('go on <system-reminder>RESUME.md changed</system-reminder>')],
    ['a tool result', turn([{ type: 'tool_result', content: 'RESUME.md' }])],
    ['the summary of a compacted session', turn('RESUME.md', { isCompactSummary: true })],
    ['a notification', turn('RESUME.md', { origin: { kind: 'task-notification' } })],
    ['a longer name', turn('write lead-RESUME.md')],
    ['a subagent turn', turn('write RESUME.md', { isSidechain: true })],
    ['the agent itself', JSON.stringify({ type: 'assistant', message: { content: 'RESUME.md' } })],
    ['a broken line', '{"type":"user" RESUME.md'],
  ])('does not take the words of %s', (_who, line) => {
    expect(personNamed(line, 'RESUME.md')).toBe(false);
  });
});
