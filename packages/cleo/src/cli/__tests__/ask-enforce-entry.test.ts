/**
 * T13420 — `cleo hook ask-enforce`: Stop payload parsing, transcript scan,
 * per-provider answers, loop guard and fail-open behaviour.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ASK_ENFORCE_PROVIDERS,
  type AskToolLookup,
  askEnforceHook,
  askEnforceMode,
  mayBlockTurn,
  parseStopTurn,
  readTranscriptTail,
  scanTranscriptTail,
} from '../ask-enforce-entry.js';
import { type HookIo, runHookCli } from '../hook-entry.js';

const LOOKUP: AskToolLookup = {
  toolFor: (p) => (p === 'kimi' || p === 'claude-code' ? 'AskUserQuestion' : null),
  allNames: () => ['AskUserQuestion', 'request_user_input', 'ask_user', 'question'],
};

const QUESTION = 'Tests pass and CI is green.\n\nShould I merge it now?';

const claudeLine = (type: 'user' | 'assistant', content: unknown) =>
  JSON.stringify({ type, message: { role: type, content } });

describe('scanTranscriptTail (T13420)', () => {
  it('reads the final assistant text and the tools since the last Claude Code prompt', () => {
    const jsonl = [
      claudeLine('user', 'old prompt'),
      claudeLine('assistant', [{ type: 'tool_use', name: 'AskUserQuestion', input: {} }]),
      claudeLine('user', 'new prompt'),
      claudeLine('assistant', [{ type: 'tool_use', name: 'Bash', input: {} }]),
      claudeLine('user', [{ type: 'tool_result', content: 'ok' }]),
      claudeLine('assistant', [{ type: 'text', text: QUESTION }]),
    ].join('\n');
    expect(scanTranscriptTail(jsonl)).toEqual({ lastAssistantText: QUESTION, toolCalls: ['Bash'] });
  });

  it('reads Codex rollout function calls', () => {
    const line = (payload: unknown) => JSON.stringify({ type: 'response_item', payload });
    const jsonl = [
      line({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }),
      line({ type: 'function_call', name: 'request_user_input', arguments: '{}' }),
      line({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Done.' }],
      }),
    ].join('\n');
    expect(scanTranscriptTail(jsonl)).toEqual({
      lastAssistantText: 'Done.',
      toolCalls: ['request_user_input'],
    });
  });

  it('ignores unparseable lines', () => {
    expect(scanTranscriptTail('not json\n{"also": "noise"}')).toEqual({
      lastAssistantText: null,
      toolCalls: [],
    });
  });
});

describe('readTranscriptTail (T13420)', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('drops the partial first line of a tail cut from a large file', () => {
    dir = mkdtempSync(join(tmpdir(), 'ask-enforce-'));
    const file = join(dir, 't.jsonl');
    const filler = claudeLine('user', 'x'.repeat(300 * 1024));
    writeFileSync(
      file,
      `${filler}\n${claudeLine('assistant', [{ type: 'text', text: QUESTION }])}\n`,
    );
    const tail = readTranscriptTail(file);
    expect(tail.length).toBeLessThanOrEqual(256 * 1024);
    expect(scanTranscriptTail(tail).lastAssistantText).toBe(QUESTION);
  });

  it('returns empty for a missing file', () => {
    expect(readTranscriptTail('/nonexistent/ask-enforce.jsonl')).toBe('');
  });
});

describe('askEnforceHook per provider (T13420)', () => {
  const run = (provider: (typeof ASK_ENFORCE_PROVIDERS)[number], payload: object, env = {}) =>
    askEnforceHook(provider, JSON.stringify(payload), env, LOOKUP);

  it.each(
    ASK_ENFORCE_PROVIDERS,
  )('checks requests after a negated status for %s (T15272)', async (provider) => {
    const payload = (text: string) =>
      provider === 'gemini-cli' ? { prompt_response: text } : { last_assistant_message: text };
    const silent = { stdout: '', stderr: '', exitCode: 0 };
    expect(
      await run(provider, payload('No decision needed from you; three things moved:')),
    ).toEqual(silent);
    for (const request of [
      'but please choose a deployment target.',
      'decision needed on release.',
      'Should I merge it?',
    ]) {
      const answer = await run(provider, payload(`No decision needed on the patch, ${request}`));
      expect(answer.stdout + answer.stderr).toContain('ask-enforce');
    }
  });

  it('blocks a prose question with each harness protocol', async () => {
    const msg = { last_assistant_message: QUESTION };
    expect(JSON.parse((await run('claude-code', msg)).stdout)).toMatchObject({
      decision: 'block',
    });
    expect(JSON.parse((await run('codex', msg)).stdout).decision).toBe('block');
    expect(JSON.parse((await run('copilot-cli', msg)).stdout).decision).toBe('block');
    expect(
      JSON.parse((await run('gemini-cli', { prompt_response: QUESTION })).stdout).decision,
    ).toBe('deny');
    expect(
      JSON.parse((await run('cursor', { ...msg, status: 'completed' })).stdout).followup_message,
    ).toContain('ask-enforce');
    expect(JSON.parse((await run('opencode', { ...msg, tool_calls: [] })).stdout).block).toBe(true);
    const kimi = await run('kimi', msg);
    expect(kimi).toMatchObject({ stdout: '', exitCode: 2 });
    expect(kimi.stderr).toContain('`AskUserQuestion`');
  });

  it('names the provider ask tool, or parking with cleo ask (T14302)', async () => {
    const msg = { last_assistant_message: QUESTION };
    expect(JSON.parse((await run('claude-code', msg)).stdout).reason).toContain(
      '`AskUserQuestion`',
    );
    expect(JSON.parse((await run('codex', msg)).stdout).reason).toContain('`cleo ask');
  });

  it('does not direct a worker or unknown runtime to a detached receipt route', async () => {
    const msg = { last_assistant_message: QUESTION };
    const worker = JSON.parse(
      (await run('claude-code', msg, { CLEO_AGENT_ROLE: 'worker' })).stdout,
    ).reason;
    expect(worker).toContain('Never ask the human');
    expect(worker).not.toContain('AskUserQuestion');
    const unknown = JSON.parse((await run('claude-code', msg)).stdout).reason;
    expect(unknown).toContain('unverified');
    expect(unknown).not.toContain('--via mbx-owner');
  });

  it('routes the actual Stop instruction through the bounded current-mode selector', async () => {
    const module = await import('@cleocode/core/tasks/detached-owner-question-proof.js');
    const selector = vi.spyOn(module, 'resolveOwnerAskLane');
    try {
      const payload = JSON.stringify({ last_assistant_message: QUESTION });
      const cwd = '/fixture-project';
      const env = { CLEO_AGENT_ROLE: 'lead' };
      selector.mockResolvedValueOnce('detached');
      const detached = JSON.parse(
        (await askEnforceHook('claude-code', payload, env, LOOKUP, cwd)).stdout,
      ).reason;
      expect(selector).toHaveBeenCalledWith(cwd, env);
      expect(detached).toContain('cleo ask relay');
      expect(detached).not.toContain('AskUserQuestion');
      selector.mockResolvedValueOnce('interactive');
      const interactive = JSON.parse(
        (await askEnforceHook('claude-code', payload, env, LOOKUP, cwd)).stdout,
      ).reason;
      expect(interactive).toContain('AskUserQuestion');
      expect(interactive).not.toContain('--via mbx-owner');
      selector.mockImplementationOnce(() => new Promise(() => {}));
      const timedOut = JSON.parse(
        (await askEnforceHook('claude-code', payload, env, LOOKUP, cwd)).stdout,
      ).reason;
      expect(timedOut).toContain('unverified');
      expect(timedOut).not.toContain('--via mbx-owner');
      const calls = selector.mock.calls.length;
      await askEnforceHook(
        'claude-code',
        JSON.stringify({ last_assistant_message: 'Done.' }),
        env,
        LOOKUP,
        cwd,
      );
      await askEnforceHook('claude-code', payload, { CLEO_AGENT_ROLE: 'worker' }, LOOKUP, cwd);
      expect(selector).toHaveBeenCalledTimes(calls);
    } finally {
      selector.mockRestore();
    }
  });

  it('allows when the turn called an ask tool, on the second stop, and for cursor errors', async () => {
    expect(
      (await run('opencode', { last_assistant_message: QUESTION, tool_calls: ['question'] }))
        .stdout,
    ).toBe('');
    expect(
      (await run('claude-code', { last_assistant_message: QUESTION, stop_hook_active: true }))
        .stdout,
    ).toBe('');
    expect((await run('cursor', { last_assistant_message: QUESTION, loop_count: 1 })).stdout).toBe(
      '',
    );
    expect(
      (await run('cursor', { last_assistant_message: QUESTION, status: 'error' })).stdout,
    ).toBe('');
  });

  it('allows a clean reply and a payload with no message (Kimi today)', async () => {
    expect((await run('claude-code', { last_assistant_message: 'All green.' })).stdout).toBe('');
    expect(await run('kimi', { hook_event_name: 'Stop', stop_hook_active: false })).toMatchObject({
      stdout: '',
      exitCode: 0,
    });
  });

  it('honours CLEO_ASK_ENFORCE warn and off', async () => {
    const msg = { last_assistant_message: QUESTION };
    expect(askEnforceMode({})).toBe('block');
    const warn = JSON.parse((await run('claude-code', msg, { CLEO_ASK_ENFORCE: 'warn' })).stdout);
    expect(warn.decision).toBeUndefined();
    expect(warn.systemMessage).toContain('ask-enforce');
    expect((await run('gemini-cli', msg, { CLEO_ASK_ENFORCE: 'warn' })).stdout).toBe('');
    expect((await run('claude-code', msg, { CLEO_ASK_ENFORCE: 'off' })).stdout).toBe('');
  });

  it('parses nothing from non-JSON stdin', () => {
    expect(parseStopTurn('not json')).toBeNull();
  });
});

describe('mayBlockTurn (T15623)', () => {
  const stop = (extra: object) => JSON.stringify({ last_assistant_message: QUESTION, ...extra });

  it('is false whenever the hook would stay silent, without knowing any ask tool', async () => {
    expect(await mayBlockTurn(stop({}), {})).toBe(true);
    // An ask-tool call: only the full lookup can tell, so this pass must not decide.
    expect(await mayBlockTurn(stop({ tool_calls: ['AskUserQuestion'] }), {})).toBe(true);
    for (const [stdin, env] of [
      [stop({ last_assistant_message: 'All tests pass.' }), {}],
      [stop({ stop_hook_active: true }), {}],
      [stop({}), { CLEO_ASK_ENFORCE: 'off' }],
      ['}{', {}],
    ] as const) {
      expect(await mayBlockTurn(stdin, env), stdin).toBe(false);
      expect((await askEnforceHook('claude-code', stdin, env, LOOKUP)).stdout).toBe('');
    }
  });
});

describe('runHookCli ask-enforce (T13420)', () => {
  function io(stdin: string) {
    const out: string[] = [];
    const err: string[] = [];
    const hookIo: HookIo = {
      readStdin: async () => stdin,
      writeStdout: (t) => out.push(t),
      writeStderr: (t) => err.push(t),
      env: {},
      cwd: tmpdir(),
    };
    return { hookIo, out, err };
  }

  it('fails open on garbage stdin and rejects an unknown provider', async () => {
    const garbage = io('}{');
    expect(await runHookCli(['ask-enforce', '--provider', 'codex'], garbage.hookIo)).toBe(0);
    expect(garbage.out).toEqual([]);
    const bad = io('{}');
    expect(await runHookCli(['ask-enforce', '--provider', 'nope'], bad.hookIo)).toBe(1);
  });

  it('blocks through the real CAAMP lookup', async () => {
    const t = io(JSON.stringify({ last_assistant_message: QUESTION }));
    expect(await runHookCli(['ask-enforce', '--provider', 'claude-code'], t.hookIo)).toBe(0);
    const answer = JSON.parse(t.out.join(''));
    expect(answer.decision).toBe('block');
    expect(answer.reason).toContain('`AskUserQuestion`');
  });
});
