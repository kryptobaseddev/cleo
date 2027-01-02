/**
 * Claude Code's native Stop hook is the one Stop dispatcher (T13796): a fresh
 * project gets `cleo hook stop`, and a project carrying the pre-dispatcher
 * `cleo session end --quiet` Stop entry has it replaced in place, the user's
 * own hooks untouched. The Stop never ends the session; the `SessionEnd`
 * hook does (T13913).
 *
 * @task T13796
 * @task T13913
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  askEnforceHookObject,
  installQuestionObservers,
  NATIVE_SIDE_FILE_COMMAND,
  SILENT_PROMPT_WAIT_COMMAND,
  STRICT_OWNER_PARK_COMMAND,
} from '../../shared/heavy-command-hook-install.js';
import {
  ClaudeCodeHookProvider,
  LEGACY_NATIVE_STOP_HOOK_COMMAND,
  NATIVE_NEXUS_HOOK_COMMAND,
  NATIVE_OBSERVE_HOOK_COMMAND,
  NATIVE_OWNER_ANSWER_COMMAND,
  NATIVE_OWNER_PARK_COMMAND,
  NATIVE_OWNER_WAIT_COMMAND,
  NATIVE_PROMPT_WAIT_COMMAND,
  NATIVE_SESSION_END_HOOK_COMMAND,
  NATIVE_STOP_HOOK_COMMAND,
} from '../hooks.js';

let root: string;
let projectDir: string;
let savedHome: string | undefined;

beforeEach(() => {
  savedHome = process.env.HOME;
  root = mkdtempSync(join(tmpdir(), 'cleo-stop-dispatch-'));
  projectDir = join(root, 'project');
  mkdirSync(join(projectDir, '.claude'), { recursive: true });
  execFileSync('git', ['init', '-q', projectDir]);
  process.env.HOME = join(root, 'home');
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
});

type Settings = { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
const read = (): Settings =>
  JSON.parse(readFileSync(join(projectDir, '.claude', 'settings.local.json'), 'utf-8'));
const stopCommands = (s: Settings) =>
  (s.hooks.Stop ?? []).flatMap((e) => e.hooks.map((h) => h.command));
const sessionEndCommands = (s: Settings) =>
  (s.hooks.SessionEnd ?? []).flatMap((e) => e.hooks.map((h) => h.command));

describe('Claude Code Stop dispatcher hook (T13796)', () => {
  it('T15705 observes only the native question and preserves a user hook on upgrade and removal', async () => {
    const user = { matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: 'my-wait' }] };
    writeFileSync(
      join(projectDir, '.claude', 'settings.local.json'),
      JSON.stringify({ hooks: { PreToolUse: [user] } }),
    );
    const provider = new ClaudeCodeHookProvider();
    await provider.registerNativeHooks(projectDir);
    await provider.registerNativeHooks(projectDir);
    for (const key of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionDenied']) {
      const rows = read().hooks[key]?.filter((row) =>
        row.hooks.some(
          (h) =>
            h.command ===
            (key === 'PreToolUse'
              ? NATIVE_OWNER_PARK_COMMAND
              : key === 'PostToolUse'
                ? NATIVE_OWNER_ANSWER_COMMAND
                : NATIVE_OWNER_WAIT_COMMAND),
        ),
      );
      expect(rows).toHaveLength(1);
      expect(rows?.[0]).toMatchObject({ matcher: 'AskUserQuestion' });
    }
    expect(NATIVE_OWNER_WAIT_COMMAND).toContain('>/dev/null 2>&1; exit 0');
    await provider.unregisterNativeHooks();
    expect(read().hooks).toEqual({ PreToolUse: [user] });
  });

  it('T16862 keeps a dialog closed only on a clear no: a dead or missing CLI opens it with a warning', () => {
    const bin = join(root, 'park-bin');
    mkdirSync(bin);
    const run = (cli: string | null, input = '{}', env = {}) => {
      rmSync(join(bin, 'cleo'), { force: true });
      if (cli !== null) writeFileSync(join(bin, 'cleo'), `#!/bin/sh\n${cli}\n`, { mode: 0o700 });
      return spawnSync('/bin/sh', ['-c', NATIVE_OWNER_PARK_COMMAND], {
        env: { PATH: bin, ...env },
        input,
        encoding: 'utf8',
      });
    };
    for (const cli of [null, 'kill -9 $$', 'echo broken; exit 1', 'exit 127']) {
      const main = run(cli);
      expect(main.status).toBe(0);
      const { systemMessage, hookSpecificOutput } = JSON.parse(main.stdout);
      expect(systemMessage).toMatch(/warning.*may not be stored/);
      expect(hookSpecificOutput).toEqual({
        hookEventName: 'PreToolUse',
        additionalContext: systemMessage,
      });
      for (const child of [
        run(cli, '{"agent_id": "child"}'),
        run(cli, '', { CLEO_AGENT_ROLE: 'worker' }),
      ])
        expect(child).toMatchObject({ status: 2, stdout: '' });
    }
    expect(run('echo no >&2; exit 2')).toMatchObject({ status: 2, stdout: '', stderr: 'no\n' });
    // Ended at its time limit where nobody sits: it could not exit with 2, so it said so.
    const ended = run("echo no >&2; printf 'cleo-refused'; kill -9 $$");
    expect(ended).toMatchObject({ status: 2, stdout: '' });
    expect(ended.stderr).toContain('no\n');
    // The CLI gets the whole input, and what it says reaches Claude Code.
    const input = '{"q":"50% \\\\n $HOME `x` \'y\'"}';
    expect(run('/bin/cat', input)).toMatchObject({ status: 0, stdout: input, stderr: '' });
  });

  it('replaces the question hook that kept a dialog closed on every failure (T16862)', () => {
    const strict = { type: 'command', command: STRICT_OWNER_PARK_COMMAND };
    const hooks: Record<string, unknown> = {
      PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [strict] }],
    };
    expect(installQuestionObservers(hooks)).toBe(true);
    expect(hooks.PreToolUse).toEqual([
      { matcher: 'AskUserQuestion', hooks: [{ ...strict, command: NATIVE_OWNER_PARK_COMMAND }] },
    ]);
    expect(installQuestionObservers(hooks)).toBe(false);
  });

  it('T15705 skips the CLI on normal prompts and checks just the marked conversation', () => {
    const bin = join(root, 'bin');
    const markers = join(root, '.cache', 'cleo', 'owner-wait');
    mkdirSync(bin);
    mkdirSync(markers, { recursive: true });
    const called = join(root, 'called');
    writeFileSync(join(bin, 'cleo'), '#!/bin/sh\ntouch "$HOME/called"\nexit 1\n', { mode: 0o700 });
    const submit = (session: string) =>
      execFileSync('/bin/sh', ['-c', NATIVE_PROMPT_WAIT_COMMAND], {
        env: { PATH: bin + ':/usr/bin:/bin', HOME: root, CLAUDE_CODE_SESSION_ID: session },
        encoding: 'utf8',
      });
    expect(submit('other')).toBe('');
    writeFileSync(join(markers, 'open'), '');
    expect(submit('other')).toBe('');
    expect(existsSync(called)).toBe(false);
    expect(submit('open')).toBe('');
    expect(existsSync(called)).toBe(true);
    // Questions stored while nobody was there (T16862): what the hook says reaches Claude Code.
    writeFileSync(join(bin, 'cleo'), '#!/bin/sh\necho shown\necho noise >&2\nexit 1\n', {
      mode: 0o700,
    });
    mkdirSync(join(markers, 'later.stored'));
    expect(submit('later')).toBe('shown\n');
    expect(submit('other')).toBe('');
  });

  describe('the side-file hook in the shell (T16578)', () => {
    const ran = (payload: object, env: Record<string, string> = {}) => {
      const bin = join(root, 'bin');
      mkdirSync(bin, { recursive: true });
      const called = join(root, 'called');
      rmSync(called, { force: true });
      writeFileSync(
        join(bin, 'cleo'),
        '#!/bin/sh\ncat > "$HOME/called"\necho \'{"hookSpecificOutput":{}}\'\nexit 3\n',
        { mode: 0o700 },
      );
      const input = JSON.stringify(payload);
      const run = spawnSync('/bin/sh', ['-c', NATIVE_SIDE_FILE_COMMAND], {
        env: { PATH: bin + ':/usr/bin:/bin', HOME: root, ...env },
        input,
        encoding: 'utf8',
      });
      expect(run.status).toBe(0);
      const passed = existsSync(called) ? readFileSync(called, 'utf-8') : null;
      if (passed !== null) expect(passed).toBe(input);
      return { started: passed !== null, stdout: run.stdout };
    };
    const wrote = (file: string, content = '') =>
      ran({ tool_name: 'Write', tool_input: { file_path: file, content } });
    const shell = (command: string) => ran({ tool_name: 'Bash', tool_input: { command } });

    it.each([
      '/r/open-items.md',
      '/r/OPEN_ITEMS.md',
      '/r/TODO',
      '/r/to-do.txt',
      '/r/STATUS.md',
      '/r/waiting-on-owner.md',
      '/r/SESSION-HANDOFF-2026-05-08-v2026.5.51.md',
      '/r/hand over.md',
    ])('starts cleo for %s and forwards its answer', (file) => {
      expect(wrote(file, 'a "quoted" \\ line\n')).toEqual({
        started: true,
        stdout: '{"hookSpecificOutput":{}}\n',
      });
    });

    it.each([
      '/r/src/status.ts',
      '/r/package.lock',
      '/r/index.svelte',
    ])('does not start it for %s', (file) => {
      expect(wrote(file, '{"file_path": "/r/STATUS.md"}')).toEqual({
        started: false,
        stdout: '',
      });
    });

    it.each([
      "cat > RESUME.md <<'E'\nx\nE",
      'echo x | tee -a notes.txt',
      'cp draft.md plan.md',
      "python3 -c \"open('a.md', 'w')\"",
    ])('starts cleo for the shell line %s', (command) => {
      expect(shell(command).started).toBe(true);
    });

    it.each([
      ['notes/RESUME.md', true],
      ['TODO', true],
      ['src/status.ts', false],
      ['src/todo-list.svelte', false],
    ])('reads the file of a Codex patch: %s', (file, started) => {
      const command = `*** Begin Patch\n*** Add File: ${file}\n+see RESUME.md\n*** End Patch`;
      expect(ran({ tool_name: 'apply_patch', tool_input: { command } }).started).toBe(started);
    });

    it.each([
      'git status',
      'cat README.md',
      'pnpm test > /dev/null',
    ])('does not start it for the shell line %s', (command) => {
      expect(shell(command).started).toBe(false);
    });

    it('leaves it to cleo to record that it is turned off', () => {
      const payload = { tool_input: { file_path: '/r/TODO.md' } };
      expect(ran(payload, { CLEO_SIDE_FILES: 'off' }).started).toBe(true);
    });

    it('adds less than 200 ms to an ordinary write', () => {
      const text = 'x'.repeat(200_000);
      const times = Array.from({ length: 11 }, () => {
        const start = performance.now();
        wrote('/r/src/a.ts', text);
        return performance.now() - start;
      });
      expect(times.sort((a, b) => a - b)[5]).toBeLessThan(200);
    });
  });

  it('T15705 repairs partially installed observers and leaves unrelated prompts intact', async () => {
    const observer = { type: 'command', command: NATIVE_OWNER_WAIT_COMMAND, timeout: 5 };
    const user = { hooks: [{ type: 'command', command: 'user-prompt' }] };
    writeFileSync(
      join(projectDir, '.claude', 'settings.local.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: 'AskUserQuestion',
              hooks: [
                {
                  type: 'command',
                  command:
                    'cleo hook ask-enforce --provider claude-code --park >/dev/null || exit 2 # cleo-owner-park',
                },
              ],
            },
          ],
          PostToolUse: [{ matcher: 'AskUserQuestion', hooks: [observer] }],
          Interrupt: [{ hooks: [observer] }],
          UserPromptSubmit: [user, { hooks: [observer] }],
        },
      }),
    );
    const provider = new ClaudeCodeHookProvider();
    await provider.registerNativeHooks(projectDir);
    await provider.registerNativeHooks(projectDir);
    for (const event of [
      'PreToolUse',
      'PostToolUse',
      'PostToolUseFailure',
      'PermissionDenied',
      'Interrupt',
      'UserPromptSubmit',
    ]) {
      const rows = read().hooks[event]?.filter((row) =>
        row.hooks.some(
          (h) =>
            h.command ===
            (event === 'PreToolUse'
              ? NATIVE_OWNER_PARK_COMMAND
              : event === 'PostToolUse'
                ? NATIVE_OWNER_ANSWER_COMMAND
                : event === 'UserPromptSubmit'
                  ? NATIVE_PROMPT_WAIT_COMMAND
                  : observer.command),
        ),
      );
      expect(rows).toHaveLength(1);
      if (event === 'PreToolUse' || event === 'PostToolUse')
        expect(rows?.[0]?.hooks[0]).not.toHaveProperty('timeout');
      if (event === 'Interrupt' || event === 'UserPromptSubmit')
        expect(rows?.[0]).not.toHaveProperty('matcher');
    }
    await provider.unregisterNativeHooks();
    expect(read().hooks).toEqual({ UserPromptSubmit: [user] });
  });

  it('replaces the prompt hook that could show nothing (T16862)', () => {
    const silent = { type: 'command', command: SILENT_PROMPT_WAIT_COMMAND, timeout: 5 };
    const hooks: Record<string, unknown> = { UserPromptSubmit: [{ hooks: [silent] }] };
    expect(installQuestionObservers(hooks)).toBe(true);
    expect(hooks.UserPromptSubmit).toEqual([
      { hooks: [{ ...silent, command: NATIVE_PROMPT_WAIT_COMMAND }] },
    ]);
    expect(installQuestionObservers(hooks)).toBe(false);
  });

  it('registers cleo hook stop as the Stop command', async () => {
    expect(NATIVE_STOP_HOOK_COMMAND).toContain('cleo hook stop --provider claude-code 2>/dev/null');
    expect(NATIVE_STOP_HOOK_COMMAND.endsWith('exit 0 # cleo-hook')).toBe(true);
    await new ClaudeCodeHookProvider().registerNativeHooks(projectDir);
    expect(stopCommands(read())).toEqual([NATIVE_STOP_HOOK_COMMAND]);
  });

  it('ends the CLEO session on SessionEnd, never on Stop (T13913)', async () => {
    expect(NATIVE_STOP_HOOK_COMMAND).not.toContain('session end');
    expect(NATIVE_SESSION_END_HOOK_COMMAND).toContain(
      'cleo hook session-end --provider claude-code >/dev/null; [ $? -eq 2 ] && exit 2; exit 0',
    );
    expect(NATIVE_SESSION_END_HOOK_COMMAND.endsWith('# cleo-hook')).toBe(true);
    const provider = new ClaudeCodeHookProvider();
    await provider.registerNativeHooks(projectDir);
    expect(sessionEndCommands(read())).toEqual([NATIVE_SESSION_END_HOOK_COMMAND]);
    // Dispose removes it with the other native hooks.
    await provider.unregisterNativeHooks();
    expect(read().hooks.SessionEnd).toBeUndefined();
  });

  it('folds the old session-end and ask-enforce Stop entries into one dispatcher, keeping user hooks', async () => {
    writeFileSync(
      join(projectDir, '.claude', 'settings.local.json'),
      JSON.stringify({
        hooks: {
          Stop: [
            { matcher: '', hooks: [{ type: 'command', command: LEGACY_NATIVE_STOP_HOOK_COMMAND }] },
            { matcher: '', hooks: [{ type: 'command', command: 'my-stop.sh' }] },
            { hooks: [askEnforceHookObject('claude-code')] },
          ],
          PostToolUse: [
            {
              matcher: 'Write|Edit',
              hooks: [
                { type: 'command', command: NATIVE_OBSERVE_HOOK_COMMAND },
                { type: 'command', command: NATIVE_NEXUS_HOOK_COMMAND },
              ],
            },
          ],
        },
      }),
    );
    const provider = new ClaudeCodeHookProvider();
    await provider.registerNativeHooks(projectDir);
    const after = read();
    expect(stopCommands(after).sort()).toEqual([NATIVE_STOP_HOOK_COMMAND, 'my-stop.sh'].sort());
    // A wired project gains the SessionEnd hook that replaces the Stop's session end.
    expect(sessionEndCommands(after)).toEqual([NATIVE_SESSION_END_HOOK_COMMAND]);
    expect(JSON.stringify(after)).not.toContain(LEGACY_NATIVE_STOP_HOOK_COMMAND);
    expect(JSON.stringify(after.hooks.Stop)).not.toContain('cleo hook ask-enforce');
    expect(after.hooks.PostToolUse?.flatMap((e) => e.hooks.map((h) => h.command))).toEqual([
      NATIVE_OBSERVE_HOOK_COMMAND,
      NATIVE_NEXUS_HOOK_COMMAND,
      NATIVE_OWNER_ANSWER_COMMAND,
    ]);
    expect(JSON.stringify(after.hooks.PreToolUse)).toContain('cleo hook side-file ');
    // Idempotent once migrated.
    const bytes = readFileSync(join(projectDir, '.claude', 'settings.local.json'), 'utf-8');
    await provider.registerNativeHooks(projectDir);
    expect(readFileSync(join(projectDir, '.claude', 'settings.local.json'), 'utf-8')).toBe(bytes);
  });
});
