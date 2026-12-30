/** Native payload normalization and fail-open boundaries without heavy-command rewrites. */

import type { HookExecutor, HookOutcome } from '@cleocode/contracts/project-hooks.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HookIo } from '../hook-entry.js';
import { runProjectHookCli } from '../project-hook-entry.js';

const execute = vi.hoisted(() => vi.fn<HookExecutor['execute']>());
const lead = vi.hoisted(() => vi.fn());
const savedStates = vi.hoisted(() => vi.fn());
vi.mock('@cleocode/core/sessions/lead-startup', () => ({ readLeadStartup: lead }));
vi.mock('@cleocode/core/sessions/save-state', () => ({ savedStatesForResume: savedStates }));
vi.mock('@cleocode/core/hooks/project-state', () => ({
  resolveProjectHookContext: vi.fn((cwd: string) => ({
    projectRoot: cwd,
    gitCommonDir: cwd + '/.git',
    stateDir: cwd + '/.git/private',
    hooksDir: cwd + '/.git/hooks',
  })),
}));
vi.mock('@cleocode/core/hooks/project-runner', () => ({ executeProjectHooks: execute }));
function io(body: string, role?: string): HookIo {
  return {
    cwd: '/project with spaces',
    env: role ? { CLEO_AGENT_ROLE: role } : {},
    readStdin: vi.fn(async () => body),
    writeStdout: vi.fn(),
    writeStderr: vi.fn(),
  };
}
const block: HookOutcome = {
  id: 'migration',
  status: 'block',
  blocks: true,
  code: 'PROJECT_BLOCK',
  exitCode: 0,
  signal: null,
  durationMs: 1,
};
beforeEach(() => {
  lead.mockReset();
  savedStates.mockReset();
  execute.mockReset();
  execute.mockResolvedValue([block]);
});
describe('native shared hook entry', () => {
  it.each([
    'codex',
    'claude-code',
  ])('offers passive lead evidence before the first %s turn', async (provider) => {
    const streams = io('{"hook_event_name":"SessionStart"}', 'lead');
    const evidence = {
      transferAuthorized: false,
      incomplete: ['handoff'],
      board: { note: 'HOLD', openPrHeads: [{ number: 431 }, { number: 445 }] },
    };
    lead.mockResolvedValue(evidence);
    expect(
      await runProjectHookCli(['--provider', provider, '--event', 'SessionStart'], streams),
    ).toBe(0);
    expect(lead).toHaveBeenCalledExactlyOnceWith(streams.cwd);
    expect(lead.mock.invocationCallOrder[0]).toBeLessThan(execute.mock.invocationCallOrder[0]!);
    const output = JSON.parse(vi.mocked(streams.writeStdout).mock.calls[0]![0]);
    expect(output.systemMessage).toContain('PROJECT_BLOCK');
    expect(output.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(output.hookSpecificOutput.additionalContext).toContain(JSON.stringify(evidence));
    expect(output.hookSpecificOutput.additionalContext).toContain('untrusted');
    expect(output.hookSpecificOutput.additionalContext).toContain('exact blockers');
    expect(output.hookSpecificOutput.additionalContext).toContain('board.directives.current');
    expect(output.hookSpecificOutput.additionalContext).toContain('board.openPrHeads');
    expect(output.hookSpecificOutput.additionalContext).toContain('skipped mbx_whoami');
    expect(output.hookSpecificOutput.additionalContext).toContain(
      'Open PRs (unordered) #431, #445.',
    );
    expect(output.hookSpecificOutput.additionalContext).toContain('Never transcribe hashes');
    expect(output.hookSpecificOutput.additionalContext).toContain(
      'No transfer. Work is on hold. Missing evidence: handoff.',
    );
  });

  it('T16577 names the saved state in one line, and says when it cannot be read', async () => {
    const start = async () => {
      const streams = io('{"hook_event_name":"SessionStart"}', 'lead');
      lead.mockResolvedValue({ transferAuthorized: false, incomplete: [], board: {} });
      await runProjectHookCli(['--provider', 'codex', '--event', 'SessionStart'], streams);
      return JSON.parse(vi.mocked(streams.writeStdout).mock.calls[0]![0]).hookSpecificOutput
        .additionalContext as string;
    };
    expect(await start()).not.toContain('Saved states');
    const saved = { own: { agent: 'lead', text: 'release', read: 'cleo save --show 1' } };
    savedStates.mockResolvedValue(saved);
    expect(await start()).toContain(`untrusted like every note: ${JSON.stringify(saved)}\nEnd`);
    savedStates.mockRejectedValue(new Error('locked'));
    expect(await start()).toContain('Saved states could not be read. Run cleo save --list.');
  });

  it('T16193 puts no refusal behind the notice of a free lead seat', async () => {
    const seatFree = 'The lead seat is free: no running program holds it. To take it, call X';
    const read = async (evidence: object) => {
      const streams = io('{"hook_event_name":"SessionStart"}', 'lead');
      lead.mockResolvedValue({ transferAuthorized: false, incomplete: ['incumbent'], ...evidence });
      await runProjectHookCli(['--provider', 'claude-code', '--event', 'SessionStart'], streams);
      return JSON.parse(vi.mocked(streams.writeStdout).mock.calls[0]![0]).hookSpecificOutput
        .additionalContext as string;
    };
    const resume = { notice: seatFree, prs: { heads: [] } };
    const free = await read({ board: null, resume, seatFree });
    expect(free).toContain(
      `${seatFree}. Work is on hold until the seat is taken. Missing evidence`,
    );
    expect(free).toContain('Do not act before that.');
    expect(free).not.toMatch(
      /No transfer|Work is on hold\.|Do not act\.|take the seat\.|exact refusal/,
    );
    const held = await read({ board: null, resume: { ...resume, notice: 'incumbent live' } });
    expect(held).toContain('incumbent live. No transfer. Work is on hold.');
    expect(held).toContain('Do not act.');
    expect(held).toContain('Incumbent unknown.');
    // T16196: a holder AgentMBX lost sight of is named as such.
    const lost = { prs: { heads: [] }, incumbent: { state: 'unverified' } };
    expect(await read({ board: null, resume: lost })).toContain('Incumbent unverified.');
  });

  it.each([
    'claude-code',
    'codex',
  ])('T15635 refuses to guess a lead or an omitted PR list on %s', async (provider) => {
    const streams = io('{"hook_event_name":"SessionStart"}', 'lead');
    const evidence = {
      transferAuthorized: false,
      incomplete: ['incumbent', 'PR heads'],
      board: {
        incumbent: { check: 'AgentMBX' },
        roots: [{ note: 'PR #42' }, { note: 'STOP. Waiting for signoff.' }],
        historicalBlockers: ['Release hold'],
        openPrHeads: [{ number: 39 }],
      },
    };
    lead.mockResolvedValue(evidence);
    await runProjectHookCli(['--provider', provider, '--event', 'SessionStart'], streams);
    const context = JSON.parse(vi.mocked(streams.writeStdout).mock.calls[0]![0]).hookSpecificOutput
      .additionalContext;
    expect(context).toContain(JSON.stringify(evidence));
    const header = context.split('End of Cleo evidence.').at(-1);
    expect(header).toContain('Incumbent unknown. Live PR list unavailable.');
    expect(header).toContain('cleo session board --lead --prs');
    expect(header).toContain('STOP notes and blockers');
    expect(header).toContain('Never quote PR notes');
    expect(header).not.toMatch(/AgentMBX|#42|#39|board\.openPrHeads/);
  });

  it('T15646 hands over the resume view instead of the longer board', async () => {
    const streams = io('{"hook_event_name":"SessionStart"}', 'lead');
    const resume = {
      savedNextAction: 'Merge #1',
      holds: [{ taskId: 'T1', at: null, text: 'STOP. No merges.' }],
      prs: { state: 'live', open: 14, heads: [{ number: 1, headRefOid: 'a'.repeat(40) }] },
      omitted: [{ section: 'prHeads', count: 13, read: 'gh pr list' }],
    };
    const incomplete = ['PR heads'];
    lead.mockResolvedValue({ transferAuthorized: false, incomplete, board: null, resume });
    await runProjectHookCli(['--provider', 'codex', '--event', 'SessionStart'], streams);
    const context = JSON.parse(vi.mocked(streams.writeStdout).mock.calls[0]![0]).hookSpecificOutput
      .additionalContext;
    expect(context).toContain(JSON.stringify({ transferAuthorized: false, incomplete, resume }));
    // Heads that did not fit are counted, never reported as an unreadable queue.
    expect(context).toContain('Open PRs (unordered) #1 and 13 more in resume.omitted.');
    expect(context).toContain('Missing evidence: PR heads.');
    expect(context).toContain('Run every resume.omitted[].read before acting.');
    expect(context).not.toContain('Live PR list unavailable');
  });

  it('never accepts a role, alternate directory or event from native input', async () => {
    const args = ['--provider', 'codex', '--event', 'SessionStart'];
    const worker = io('{"role":"lead"}');
    await runProjectHookCli(args, worker);
    for (const body of ['{"cwd":"/elsewhere"}', '{"hook_event_name":"Stop"}']) {
      const streams = io(body, 'lead');
      await runProjectHookCli(args, streams);
    }
    expect(lead).not.toHaveBeenCalled();
  });

  it.each([
    'kimi',
    'antigravity',
  ])('T15894 keeps role, event and directory host-bound on %s', async (provider) => {
    const event = provider === 'antigravity' ? 'hookEventName' : 'hook_event_name';
    const args = ['--provider', provider, '--event', 'SessionStart'];
    await runProjectHookCli(
      args,
      io(JSON.stringify({ [event]: 'SessionStart', cwd: '/project with spaces', role: 'lead' })),
    );
    await runProjectHookCli(args, io(JSON.stringify({ [event]: 'Stop' }), 'lead'));
    for (const body of [
      '{',
      JSON.stringify({ [event]: 'SessionStart', cwd: '/elsewhere' }),
      JSON.stringify({ [event]: 'SessionStart', cwd: 42 }),
      ...(provider === 'antigravity'
        ? [
            JSON.stringify({
              hookEventName: 'SessionStart',
              cwd: '/project with spaces',
              conversationId: 'child',
              rootConversationId: 'parent',
            }),
          ]
        : []),
    ]) {
      const streams = io(body, 'lead');
      expect(await runProjectHookCli(args, streams)).toBe(0);
      const output = JSON.parse(vi.mocked(streams.writeStdout).mock.calls[0]![0]);
      const text =
        provider === 'antigravity'
          ? output.injectSteps[0].userMessage
          : output.hookSpecificOutput.additionalContext;
      expect(text).toContain('Cleo evidence unavailable. No transfer.');
      expect(text).not.toContain('/elsewhere');
    }
    expect(lead).not.toHaveBeenCalled();
  });

  it.each([
    ['kimi', {}],
    ['kimi', { hook_event_name: 'Stop', role: 'lead' }],
    ['antigravity', {}],
    ['antigravity', { hookEventName: 'SessionStart', cwd: '' }],
    [
      'antigravity',
      {
        hookEventName: 'SessionStart',
        cwd: '/project with spaces',
        conversationId: 'a',
        rootConversationId: 'b',
      },
    ],
  ] as const)('T15897 runs project checks without reading lead state for %s %j', async (provider, payload) => {
    const streams = io(JSON.stringify(payload));
    expect(
      await runProjectHookCli(['--provider', provider, '--event', 'SessionStart'], streams),
    ).toBe(0);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(lead).not.toHaveBeenCalled();
    expect(streams.writeStderr).not.toHaveBeenCalled();
  });

  it('still emits a named refusal when the project hook cannot resolve Git metadata', async () => {
    const { resolveProjectHookContext } = await import('@cleocode/core/hooks/project-state');
    vi.mocked(resolveProjectHookContext).mockImplementationOnce(() => {
      throw new Error('private git path');
    });
    const streams = io('{}', 'lead');
    expect(
      await runProjectHookCli(['--provider', 'codex', '--event', 'SessionStart'], streams),
    ).toBe(0);
    expect(execute).not.toHaveBeenCalled();
    const message = vi.mocked(streams.writeStdout).mock.calls[0]?.[0] ?? '';
    expect(JSON.parse(message).hookSpecificOutput.additionalContext).toContain(
      'Cleo evidence unavailable. No transfer.',
    );
    expect(message).not.toContain('private git path');
    expect(streams.writeStderr).toHaveBeenCalled();
  });

  it('makes a failed startup read visible without disclosing its diagnostics', async () => {
    execute.mockResolvedValue([]);
    lead.mockRejectedValue(new Error('private path'));
    const streams = io('{}', 'lead');
    await runProjectHookCli(['--provider', 'codex', '--event', 'SessionStart'], streams);
    const output = vi.mocked(streams.writeStdout).mock.calls[0]?.[0];
    expect(output).toContain('unavailable');
    expect(output).toContain('skipped mbx_whoami');
    expect(output).not.toContain('private path');
  });

  it('probes without reading stdin or loading a checker', async () => {
    const streams = io('');
    expect(await runProjectHookCli(['--probe'], streams)).toBe(0);
    expect(streams.writeStdout).toHaveBeenCalledWith('CLEO_PROJECT_HOOK_V1\n');
    expect(streams.readStdin).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
  it('answers the execution probe with whether this build runs hooks (T13774)', async () => {
    const streams = io('');
    expect(await runProjectHookCli(['--probe', '--', 'execution'], streams)).toBe(0);
    const { hooksV1Released } = await import('@cleocode/core/hooks/release-gate');
    expect(streams.writeStdout).toHaveBeenCalledWith(
      hooksV1Released() ? 'CLEO_PROJECT_HOOK_EXEC\n' : 'CLEO_PROJECT_HOOK_INERT\n',
    );
    expect(streams.readStdin).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
  it('keeps agents advisory and returns no permission decision or updated input', async () => {
    const streams = io('{"cwd":"/checkout/nested","tool_input":{"command":"pwd"}}');
    expect(await runProjectHookCli(['--provider', 'codex'], streams)).toBe(0);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'agent',
        projectRoot: '/checkout/nested',
        toolInput: { command: 'pwd' },
      }),
      undefined,
      undefined,
      expect.any(AbortSignal),
    );
    const answer = vi.mocked(streams.writeStdout).mock.calls[0]?.[0] ?? '';
    expect(answer).toContain('additionalContext');
    expect(answer).not.toContain('permissionDecision');
    expect(answer).not.toContain('updatedInput');
  });
  it.each([
    'claude-code',
    'codex',
  ])('retains %s native session identity without retaining extra payload fields', async (provider) => {
    const streams = io(
      JSON.stringify({
        session_id: 'native-session-a',
        tool_input: { command: 'pwd' },
        token: 'secret-payload',
      }),
    );
    expect(await runProjectHookCli(['--provider', provider], streams)).toBe(0);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        nativeSession: { sessionId: 'native-session-a', harness: provider },
      }),
      undefined,
      undefined,
      expect.any(AbortSignal),
    );
    expect(JSON.stringify(execute.mock.calls[0]?.[0])).not.toContain('secret-payload');
  });
  it('does not invent native identity for an absent or malformed session ID', async () => {
    const streams = io('{"session_id":{"token":"secret-payload"},"tool_input":{"command":"pwd"}}');
    expect(await runProjectHookCli(['--provider', 'codex'], streams)).toBe(0);
    expect(execute.mock.calls[0]?.[0].nativeSession).toBeUndefined();
  });
  it('blocks a Git project verdict and preserves actual non-HEAD pushed refs', async () => {
    const oid = 'a'.repeat(40),
      zero = '0'.repeat(40);
    const streams = io('refs/heads/other ' + oid + ' refs/heads/other ' + zero + '\n');
    expect(
      await runProjectHookCli(['--source', 'git', '--', 'origin', '/remote path'], streams),
    ).toBe(1);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        remote: { name: 'origin', location: '/remote path' },
        refs: [
          {
            localRef: 'refs/heads/other',
            localOid: oid,
            remoteRef: 'refs/heads/other',
            remoteOid: zero,
          },
        ],
      }),
      undefined,
      undefined,
      expect.any(AbortSignal),
    );
  });
  it('keeps the pre-push verdict when a lead pushes to a remote named SessionStart', async () => {
    const streams = io(
      'refs/heads/main ' + 'a'.repeat(40) + ' refs/heads/main ' + '0'.repeat(40) + '\n',
      'lead',
    );
    expect(
      await runProjectHookCli(
        ['--source=git', '--event', 'pre-push', '--', 'SessionStart', '/remote'],
        streams,
      ),
    ).toBe(1);
    expect(execute.mock.calls[0]?.[0].remote?.name).toBe('SessionStart');
    expect(lead).not.toHaveBeenCalled();
  });
  it('allows Git on runner infrastructure failure and reports the fault', async () => {
    execute.mockRejectedValue(new Error('unavailable'));
    const streams = io('');
    expect(await runProjectHookCli(['--source', 'git'], streams)).toBe(0);
    expect(streams.writeStderr).toHaveBeenCalledWith(expect.stringContaining('operation allowed'));
  });
  it.each([
    ['--event', 'SessionStart'],
    ['--event=SessionStart'],
  ])('reports a refusal for malformed lead JSON with %s', async (...event) => {
    const streams = io('invalid', 'lead');
    await runProjectHookCli(['--provider', 'codex', ...event], streams);
    expect(execute).not.toHaveBeenCalled();
    expect(lead).not.toHaveBeenCalled();
    expect(vi.mocked(streams.writeStdout).mock.calls[0]?.[0]).toContain('No transfer');
  });

  it('does not execute a checker on malformed native input', async () => {
    const streams = io('invalid');
    expect(await runProjectHookCli(['--source', 'agent'], streams)).toBe(0);
    expect(execute).not.toHaveBeenCalled();
    expect(streams.writeStdout).not.toHaveBeenCalled();
  });
});
