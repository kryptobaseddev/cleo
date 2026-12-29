/**
 * `cleo hook status-file`: the Claude Code answer, silence on everything else,
 * and the time one write costs (T16511).
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type HookIo, runHookCli } from '../hook-entry.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-status-file-entry-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function hook(stdin: string, args: readonly string[] = []) {
  let stdout = '';
  let stderr = '';
  const io: HookIo = {
    readStdin: async () => stdin,
    writeStdout: (text) => {
      stdout += text;
    },
    writeStderr: (text) => {
      stderr += text;
    },
    env: { HOME: dir, CLAUDE_PROJECT_DIR: dir },
    cwd: dir,
  };
  return { code: await runHookCli(['status-file', ...args], io), stdout, stderr };
}

const write = (name: string, content = 'secret text') =>
  JSON.stringify({
    session_id: 's1',
    hook_event_name: 'PostToolUse',
    tool_name: 'Write',
    tool_input: { file_path: join(dir, name), content },
  });

describe('cleo hook status-file', () => {
  it('answers the second write with context only, never a decision', async () => {
    expect(await hook(write('open-items.md'))).toEqual({ code: 0, stdout: '', stderr: '' });
    const second = await hook(write('open-items.md'));
    expect(second.code).toBe(0);
    expect(JSON.parse(second.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: expect.stringContaining('cleo add '),
      },
    });
    expect(second.stdout).not.toContain('secret text');
    expect((await hook(write('open-items.md'))).stdout).toBe('');
  });

  it('exits 0 with no answer on input it cannot use', async () => {
    for (const stdin of ['', 'not json', '[]', '{"session_id":"s1"}']) {
      expect(await hook(stdin)).toMatchObject({ code: 0, stdout: '' });
    }
  });

  it('refuses a harness it has no answer for', async () => {
    expect(await hook('{}', ['--provider', 'codex'])).toMatchObject({ code: 1, stdout: '' });
  });

  it('adds less than 50 ms to a write of a status-like file once loaded', async () => {
    await hook(write('warm-up.md'));
    const times: number[] = [];
    for (let i = 0; i < 21; i++) {
      const start = performance.now();
      await hook(write(`status-${i}.md`, 'x'.repeat(200_000)));
      times.push(performance.now() - start);
    }
    expect(times.sort((a, b) => a - b)[10]).toBeLessThan(50);
  });
});
