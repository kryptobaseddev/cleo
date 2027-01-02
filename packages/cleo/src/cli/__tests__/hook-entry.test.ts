/**
 * Tests for `cleo hook heavy-command` (T12983).
 *
 * Coverage:
 *   - parseHookInput: shell tool calls only, junk is silence
 *   - heavyHookWaitBudget: Claude Code's Bash timeout grows by the queue wait
 *   - renderHeavyHookAnswer: the JSON each harness expects (Claude Code
 *     updatedInput without a permission decision, Codex allow + updatedInput,
 *     Kimi deny with the governed command, opencode `{ command }`)
 *   - heavyCommandHook end to end with the real planner: rewrite, the
 *     fallbacks (`cleo` not on PATH, warn mode, dontAsk), off, light commands,
 *     and the pressure line
 *   - runHookCli: usage errors exit 1, a hook failure exits 0 (fail-open)
 *
 * The pressure sample is stubbed so the answers do not depend on the load of
 * the machine running the tests.
 *
 * @task T12983
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HeavyCommandPlan, ShellToolInput } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const park = vi.hoisted(() => vi.fn(async () => true));
const finish = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@cleocode/core/tasks/owner-ask.js', () => ({
  parkAskToolQuestions: park,
  finishAskToolQuestions: finish,
}));

const recordWait = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@cleocode/core/sessions/owner-wait.js', () => ({ recordOwnerWait: recordWait }));

const pressure = vi.hoisted(() => ({ line: null as string | null }));
vi.mock('@cleocode/core/resources/heavy-command.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('@cleocode/core/resources/heavy-command.js')>();
  return { ...real, heavyPressureNotice: async () => pressure.line };
});

import {
  type ClaudeAllowContext,
  claudeAllowedBashRules,
  claudeManagedFiles,
  claudeSettingsFiles,
  type HookIo,
  heavyCommandHook,
  heavyHookContext,
  heavyHookWaitBudget,
  heavyRuleWords,
  parseHookInput,
  renderHeavyHookAnswer,
  runHookCli,
} from '../hook-entry.js';

let dir: string;
let pathWithCleo: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-hook-entry-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'cleo'), '#!/bin/sh\n');
  chmodSync(join(bin, 'cleo'), 0o755);
  pathWithCleo = `${bin}:/usr/bin:/bin`;
  pressure.line = null;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const payload = (command: string, extra: Record<string, string | number | boolean> = {}) =>
  JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command, description: 'run it', ...extra },
    cwd: dir,
    permission_mode: 'bypassPermissions',
  });

describe('parseHookInput', () => {
  it('keeps a shell tool call and drops everything else', () => {
    expect(parseHookInput(payload('ls'))?.tool_input?.command).toBe('ls');
    expect(parseHookInput('{"tool_name":"Shell","tool_input":{"command":"ls"}}')?.tool_name).toBe(
      'Shell',
    );
    expect(parseHookInput('{"tool_name":"Read","tool_input":{"command":"x"}}')).toBeNull();
    expect(parseHookInput('{"tool_name":"Bash","tool_input":{}}')).toBeNull();
    expect(parseHookInput('not json')).toBeNull();
    expect(parseHookInput('[1,2]')).toBeNull();
  });
});

describe('heavyHookWaitBudget', () => {
  it('adds the queue wait on top of Claude Code’s Bash timeout, within its maximum', () => {
    expect(heavyHookWaitBudget('claude-code', { command: 'x' })).toEqual({
      waitTimeoutSec: 120,
      timeoutMs: 240_000,
    });
    // At the cap the allowance shrinks to the room left (30 s floor), so the
    // command keeps almost all of its own time.
    expect(heavyHookWaitBudget('claude-code', { command: 'x', timeout: 600_000 })).toEqual({
      waitTimeoutSec: 30,
      timeoutMs: 600_000,
    });
    expect(heavyHookWaitBudget('claude-code', { command: 'x', timeout: 500_000 })).toEqual({
      waitTimeoutSec: 100,
      timeoutMs: 600_000,
    });
    // A deliberate short timeout gets a short wait, not five minutes.
    expect(heavyHookWaitBudget('claude-code', { command: 'x', timeout: 5000 })).toEqual({
      waitTimeoutSec: 30,
      timeoutMs: 35_000,
    });
    expect(heavyHookWaitBudget('claude-code', { command: 'x', run_in_background: true })).toEqual(
      {},
    );
    expect(heavyHookWaitBudget('codex', { command: 'x' })).toEqual({ waitTimeoutSec: 60 });
    expect(heavyHookWaitBudget('opencode', { command: 'x' })).toEqual({
      waitTimeoutSec: 120,
      timeoutMs: 240_000,
    });
  });

  it('honours BASH_DEFAULT_TIMEOUT_MS / BASH_MAX_TIMEOUT_MS and never lowers the timeout', () => {
    const env = { BASH_MAX_TIMEOUT_MS: '3600000' };
    expect(heavyHookWaitBudget('claude-code', { command: 'x', timeout: 1_200_000 }, env)).toEqual({
      waitTimeoutSec: 300,
      timeoutMs: 1_500_000,
    });
    expect(
      heavyHookWaitBudget('claude-code', { command: 'x' }, { BASH_DEFAULT_TIMEOUT_MS: '1800000' }),
    ).toEqual({ waitTimeoutSec: 30, timeoutMs: 1_800_000 });
    for (const timeout of [1000, 5000, 120_000, 599_000, 600_000]) {
      const got = heavyHookWaitBudget('claude-code', { command: 'x', timeout });
      expect(got.timeoutMs ?? 0, String(timeout)).toBeGreaterThanOrEqual(timeout);
    }
    // Junk values fall back to the defaults.
    expect(
      heavyHookWaitBudget('claude-code', { command: 'x' }, { BASH_MAX_TIMEOUT_MS: 'lots' }),
    ).toEqual({ waitTimeoutSec: 120, timeoutMs: 240_000 });
  });
});

describe('renderHeavyHookAnswer', () => {
  const input: ShellToolInput = { command: 'pnpm test', description: 'tests' };
  const rewrite: HeavyCommandPlan = {
    action: 'rewrite',
    command: 'cleo run --wait --passthrough --class test -- pnpm test',
    segments: [
      {
        text: 'pnpm test',
        runClass: 'test',
        governed: 'cleo run --wait --passthrough --class test -- pnpm test',
        argv: ['pnpm', 'test'],
      },
    ],
  };
  const warn: HeavyCommandPlan = { action: 'warn', reason: 'x', segments: rewrite.segments };

  it('claude-code: updatedInput keeps the other fields, adds the timeout, decides nothing', () => {
    expect(
      JSON.parse(renderHeavyHookAnswer('claude-code', input, rewrite, 'ctx', 420_000)),
    ).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: {
          command: 'cleo run --wait --passthrough --class test -- pnpm test',
          description: 'tests',
          timeout: 420_000,
        },
        additionalContext: 'ctx',
      },
    });
    expect(JSON.parse(renderHeavyHookAnswer('claude-code', input, warn, 'ctx'))).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'ctx' },
    });
  });

  it('codex: a rewrite needs permissionDecision allow', () => {
    expect(JSON.parse(renderHeavyHookAnswer('codex', input, rewrite, 'ctx'))).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: {
          command: 'cleo run --wait --passthrough --class test -- pnpm test',
          description: 'tests',
        },
        additionalContext: 'ctx',
      },
    });
  });

  it('kimi: cannot rewrite, so it denies with the governed command; warnings are plain text', () => {
    const reason = heavyHookContext(rewrite, null, 'kimi');
    expect(reason).toBe(
      '[cleo] Not run: heavy commands share the machine-wide resource budget. Re-run it as: cleo run --wait --passthrough --class test -- pnpm test',
    );
    expect(reason).not.toMatch(/Routed/);
    const deny = JSON.parse(renderHeavyHookAnswer('kimi', input, rewrite, reason));
    expect(deny.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(deny.hookSpecificOutput.permissionDecisionReason).toBe(reason);
    expect(renderHeavyHookAnswer('kimi', input, warn, 'ctx')).toBe('ctx\n');
  });

  it('opencode: { command, timeout, context }', () => {
    expect(JSON.parse(renderHeavyHookAnswer('opencode', input, rewrite, 'ctx', 240_000))).toEqual({
      command: 'cleo run --wait --passthrough --class test -- pnpm test',
      timeout: 240_000,
      context: 'ctx',
    });
    expect(JSON.parse(renderHeavyHookAnswer('opencode', input, warn, 'ctx', 240_000))).toEqual({
      context: 'ctx',
    });
  });

  it('says nothing for a light command without a pressure line', () => {
    expect(renderHeavyHookAnswer('claude-code', input, { action: 'none' }, '')).toBe('');
  });

  it('claude-code: a pre-approved rewrite carries allow; a warning never does (T13124)', () => {
    const out = JSON.parse(
      renderHeavyHookAnswer('claude-code', input, rewrite, 'ctx', undefined, true),
    ).hookSpecificOutput;
    expect(out.permissionDecision).toBe('allow');
    expect(out.permissionDecisionReason).toMatch(/allow rules approve this command/);
    expect(out.updatedInput.command).toBe(rewrite.command);
    const warned = JSON.parse(
      renderHeavyHookAnswer('claude-code', input, warn, 'ctx', undefined, true),
    ).hookSpecificOutput;
    expect(warned.permissionDecision).toBeUndefined();
    expect(warned.updatedInput).toBeUndefined();
  });
});

describe('heavyCommandHook', () => {
  // HOME and CODEX_HOME point into the temp dir: the user's own settings are never read.
  const io = (env: Record<string, string | undefined> = {}) => ({
    cwd: dir,
    env: {
      PATH: pathWithCleo,
      CLAUDE_PROJECT_DIR: dir,
      HOME: join(dir, 'home'),
      CODEX_HOME: join(dir, 'codex-home'),
      ...env,
    },
  });
  // The temp dir is a CLEO project: Codex's user-global hook acts only inside one (T14999).
  beforeEach(() => {
    mkdirSync(join(dir, '.cleo'), { recursive: true });
  });

  it('Codex: does nothing outside a CLEO project, since its hook is user-global (T14999)', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'cleo-hook-plain-'));
    try {
      const stdin = (cwd: string) =>
        JSON.stringify({
          tool_name: 'Bash',
          tool_input: { command: 'pnpm test' },
          cwd,
          permission_mode: 'bypassPermissions',
        });
      const env = {
        PATH: pathWithCleo,
        HOME: join(dir, 'home'),
        CODEX_HOME: join(dir, 'codex-home'),
      };
      expect(await heavyCommandHook('codex', stdin(plain), { cwd: plain, env })).toBe('');
      const inside = JSON.parse(await heavyCommandHook('codex', stdin(dir), { cwd: dir, env }));
      expect(inside.hookSpecificOutput.updatedInput.command).toMatch(/^cleo run --wait/);
      // Claude Code's hook is project-level, so its behaviour is unchanged.
      expect(await heavyCommandHook('claude-code', stdin(plain), { cwd: plain, env })).not.toBe('');
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('rewrites a heavy command through cleo run with the class and wait', async () => {
    const out = JSON.parse(
      await heavyCommandHook('claude-code', payload('pnpm vitest run a.test.ts'), io()),
    );
    expect(out.hookSpecificOutput.updatedInput).toEqual({
      command:
        'cleo run --wait --passthrough --timeout 120 --class test -- pnpm vitest run a.test.ts',
      description: 'run it',
      timeout: 240_000,
    });
    expect(out.hookSpecificOutput.permissionDecision).toBeUndefined();
    expect(out.hookSpecificOutput.additionalContext).toMatch(/machine-wide budget/);
  });

  it('falls back to a warning when cleo is not on PATH', async () => {
    const out = JSON.parse(
      await heavyCommandHook('claude-code', payload('pnpm test'), io({ PATH: '/usr/bin:/bin' })),
    );
    expect(out.hookSpecificOutput.updatedInput).toBeUndefined();
    expect(out.hookSpecificOutput.additionalContext).toMatch(/not on PATH.*cleo run --wait/s);
  });

  it('honours CLEO_HEAVY_COMMAND_HOOK=warn and =off', async () => {
    const warned = JSON.parse(
      await heavyCommandHook(
        'claude-code',
        payload('pnpm test'),
        io({ CLEO_HEAVY_COMMAND_HOOK: 'warn' }),
      ),
    );
    expect(warned.hookSpecificOutput.updatedInput).toBeUndefined();
    expect(warned.hookSpecificOutput.additionalContext).toMatch(/warn mode/);
    expect(
      await heavyCommandHook(
        'claude-code',
        payload('pnpm test'),
        io({ CLEO_HEAVY_COMMAND_HOOK: 'off' }),
      ),
    ).toBe('');
  });

  it('keeps subagent identity on qualified cleo paths with heavy commands off', async () => {
    const command = 'pnpm test && /opt/homebrew/bin/cleo review verdict 7';
    const stdin = JSON.stringify({ ...JSON.parse(payload(command)), agent_id: 'reviewer-design' });
    const output = JSON.parse(
      await heavyCommandHook('claude-code', stdin, io({ CLEO_HEAVY_COMMAND_HOOK: 'off' })),
    );
    expect(output.hookSpecificOutput.updatedInput.command).toBe(
      `export CLEO_AGENT_ID='reviewer-design'; ${command}`,
    );
    const quoted = '"/my tools/cleo" claim T1';
    writeFileSync(
      join(dir, '.cleo', 'config.json'),
      JSON.stringify({ resources: { heavyCommandHook: 'off' } }),
    );
    const configured = JSON.parse(
      await heavyCommandHook(
        'claude-code',
        JSON.stringify({ ...JSON.parse(payload(quoted)), agent_id: 'a1' }),
        io(),
      ),
    );
    expect(configured.hookSpecificOutput.updatedInput.command).toBe(
      `export CLEO_AGENT_ID='a1'; ${quoted}`,
    );
  });

  it('honours resources.heavyCommandHook in the project config', async () => {
    mkdirSync(join(dir, '.cleo'), { recursive: true });
    writeFileSync(
      join(dir, '.cleo', 'config.json'),
      JSON.stringify({ resources: { heavyCommandHook: 'off' } }),
    );
    expect(await heavyCommandHook('claude-code', payload('pnpm test'), io())).toBe('');
    // An unknown env value does not mask the config.
    expect(
      await heavyCommandHook(
        'claude-code',
        payload('pnpm test'),
        io({ CLEO_HEAVY_COMMAND_HOOK: 'sometimes' }),
      ),
    ).toBe('');
    // The project config applies from a subdirectory too (no CLAUDE_PROJECT_DIR).
    const sub = join(dir, 'packages', 'x');
    mkdirSync(sub, { recursive: true });
    const fromSub = JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'pnpm test' },
      cwd: sub,
    });
    expect(
      await heavyCommandHook('codex', fromSub, { cwd: sub, env: { PATH: pathWithCleo } }),
    ).toBe('');
  });

  it('rewrites in auto mode as in bypassPermissions (owner decision 2026-10-01)', async () => {
    const stdin = JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'pnpm test' },
      cwd: dir,
      permission_mode: 'auto',
    });
    const claude = JSON.parse(await heavyCommandHook('claude-code', stdin, io()));
    expect(claude.hookSpecificOutput.updatedInput.command).toBe(
      'cleo run --wait --passthrough --timeout 120 --class test -- pnpm test',
    );
    expect(claude.hookSpecificOutput.permissionDecision).toBeUndefined();
    // The deny/ask safeguard still applies in auto mode.
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(
      join(dir, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { ask: ['Bash(pnpm test:*)'] } }),
    );
    const guarded = JSON.parse(await heavyCommandHook('claude-code', stdin, io()));
    expect(guarded.hookSpecificOutput.updatedInput).toBeUndefined();
    expect(guarded.hookSpecificOutput.additionalContext).toMatch(/names `pnpm`/);
  });

  it('warns in default, acceptEdits, plan, dontAsk and unknown modes', async () => {
    for (const permission_mode of [
      'default',
      'acceptEdits',
      'plan',
      'dontAsk',
      'bogus',
      undefined,
    ]) {
      const stdin = JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'pnpm test' },
        cwd: dir,
        ...(permission_mode === undefined ? {} : { permission_mode }),
      });
      for (const provider of ['claude-code', 'codex'] as const) {
        const out = JSON.parse(await heavyCommandHook(provider, stdin, io()));
        expect(
          out.hookSpecificOutput.updatedInput,
          `${provider} ${permission_mode}`,
        ).toBeUndefined();
        expect(out.hookSpecificOutput.permissionDecision).toBeUndefined();
        expect(out.hookSpecificOutput.additionalContext).toMatch(
          /bypassPermissions or auto mode.*cleo run --wait --passthrough/s,
        );
      }
      // opencode reports no mode: context only, no command.
      const answer = JSON.parse(await heavyCommandHook('opencode', stdin, io()));
      expect(answer.command).toBeUndefined();
      expect(answer.context).toMatch(/cleo run --wait --passthrough/);
    }
  });

  it('warns instead of rewriting when a Claude Code deny or ask rule names the command', async () => {
    const write = (file: string, permissions: object) => {
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, JSON.stringify({ env: { SECRET: 'never-read' }, permissions }));
    };
    const project = join(dir, '.claude', 'settings.json');
    const user = join(dir, 'home', '.claude', 'settings.json');
    const local = join(dir, '.claude', 'settings.local.json');
    const answer = async (command: string) =>
      JSON.parse(await heavyCommandHook('claude-code', payload(command), io())).hookSpecificOutput;

    // A rule about something else leaves the rewrite alone.
    write(project, { deny: ['Bash(git push:*)', 'Read(./.env)'], allow: ['Bash(pnpm add *)'] });
    expect((await answer('pnpm add left-pad')).updatedInput).toBeDefined();

    write(project, { deny: ['Bash(pnpm add *)'] });
    const denied = await answer('pnpm add left-pad');
    expect(denied.updatedInput).toBeUndefined();
    expect(denied.additionalContext).toMatch(/deny or ask rule .* names `pnpm`/);
    expect(denied.additionalContext).not.toMatch(/never-read|pnpm add \*/);
    rmSync(project);

    write(user, { ask: ['Bash(npm install -g:*)'] });
    expect((await answer('npm install -g typescript')).updatedInput).toBeUndefined();
    rmSync(user);

    write(local, { ask: ['Bash(playwright install:*)'] });
    const pw = await answer('npx playwright install');
    expect(pw.updatedInput).toBeUndefined();
    expect(pw.additionalContext).toMatch(/names `playwright`/);
  });

  it('treats a bare Bash or Bash(*) deny/ask rule as matching every command', async () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    for (const rules of [{ deny: ['Bash'] }, { ask: ['Bash(*)'] }, { deny: ['Bash(*:*)'] }]) {
      writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify({ permissions: rules }));
      const out = JSON.parse(await heavyCommandHook('claude-code', payload('pnpm test'), io()));
      expect(out.hookSpecificOutput.updatedInput, JSON.stringify(rules)).toBeUndefined();
      expect(out.hookSpecificOutput.additionalContext).toMatch(/covers every Bash command/);
    }
  });

  it('fails safe when a settings file exists but cannot be parsed', async () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.local.json'), '{ "permissions": { "deny": [');
    const out = JSON.parse(await heavyCommandHook('claude-code', payload('pnpm test'), io()));
    expect(out.hookSpecificOutput.updatedInput).toBeUndefined();
    expect(out.hookSpecificOutput.additionalContext).toMatch(
      /settings\.local\.json could not be read or parsed/,
    );
  });

  it('warns instead of rewriting when a Codex forbidden or prompt rule names the command', async () => {
    const rules = join(dir, 'codex-home', 'rules');
    mkdirSync(rules, { recursive: true });
    writeFileSync(
      join(rules, 'default.rules'),
      'prefix_rule(pattern = ["yarn", "add"], decision = "forbidden")\n',
    );
    const out = JSON.parse(await heavyCommandHook('codex', payload('yarn add left-pad'), io()));
    expect(out.hookSpecificOutput.updatedInput).toBeUndefined();
    expect(out.hookSpecificOutput.permissionDecision).toBeUndefined();
    expect(out.hookSpecificOutput.additionalContext).toMatch(/Codex rules names `yarn`/);
    // An allow-only rule file does not count.
    writeFileSync(
      join(rules, 'default.rules'),
      'prefix_rule(pattern = ["yarn", "add"], decision = "allow")\n',
    );
    const ok = JSON.parse(await heavyCommandHook('codex', payload('yarn add left-pad'), io()));
    expect(ok.hookSpecificOutput.permissionDecision).toBe('allow');
  });

  it('heavyRuleWords: the leading words a rule could name', () => {
    expect(heavyRuleWords(['CI=1', 'env', 'FOO=2', 'pnpm', '--filter', 'x', 'add', 'y'])).toEqual([
      'env',
      'pnpm',
      'x',
      'add',
    ]);
    expect(heavyRuleWords(['./node_modules/.bin/vitest', 'run'])).toEqual(['vitest', 'run']);
    expect(heavyRuleWords(['nice', '-n', '10', 'npx', 'playwright', 'install'])).toEqual([
      'nice',
      'npx',
      'playwright',
      'install',
    ]);
  });

  it('sees a guarded command behind prefixes and flag values', async () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(
      join(dir, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { deny: ['Bash(npx playwright install:*)'] } }),
    );
    const out = JSON.parse(
      await heavyCommandHook('claude-code', payload('nice -n 10 npx playwright install'), io()),
    );
    expect(out.hookSpecificOutput.updatedInput).toBeUndefined();
    expect(out.hookSpecificOutput.additionalContext).toMatch(/names `npx`/);
  });

  it('uses CLAUDE_PROJECT_DIR for Claude Code only', async () => {
    const other = mkdtempSync(join(tmpdir(), 'cleo-hook-other-'));
    try {
      mkdirSync(join(other, '.cleo'));
      writeFileSync(
        join(other, '.cleo', 'config.json'),
        JSON.stringify({ resources: { heavyCommandHook: 'off' } }),
      );
      const env = { CLAUDE_PROJECT_DIR: other };
      expect(await heavyCommandHook('claude-code', payload('pnpm test'), io(env))).toBe('');
      // Codex ignores CLAUDE_PROJECT_DIR and reads the config at its own cwd (none): it rewrites.
      const codex = JSON.parse(await heavyCommandHook('codex', payload('pnpm test'), io(env)));
      expect(codex.hookSpecificOutput.permissionDecision).toBe('allow');
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('stays silent for light and already-governed commands', async () => {
    for (const command of ['git status', 'cleo run -- pnpm test', 'echo vitest']) {
      expect(await heavyCommandHook('claude-code', payload(command), io()), command).toBe('');
    }
    expect(await heavyCommandHook('claude-code', 'garbage', io())).toBe('');
  });

  it('adds the pressure line when the machine is yellow or red', async () => {
    pressure.line = '[cleo] Machine pressure is red (test).';
    const out = JSON.parse(await heavyCommandHook('codex', payload('npx tsc --noEmit'), io()));
    expect(out.hookSpecificOutput.additionalContext).toMatch(/\n\[cleo\] Machine pressure is red/);
    expect(out.hookSpecificOutput.updatedInput.command).toBe(
      'cleo run --wait --passthrough --timeout 60 --class build -- npx tsc --noEmit',
    );
  });
});

describe('runHookCli', () => {
  const capture = (stdin: string, env: Record<string, string | undefined> = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const io: HookIo = {
      readStdin: async () => stdin,
      writeStdout: (t) => out.push(t),
      writeStderr: (t) => err.push(t),
      env: { PATH: pathWithCleo, ...env },
      cwd: dir,
    };
    return { io, out, err };
  };

  /** What a hook tells the person and the agent at once. It holds no permission decision. */
  const warning = (out: readonly string[]): string => {
    const { systemMessage, hookSpecificOutput, ...rest } = JSON.parse(out.join(''));
    expect(rest).toEqual({});
    expect(hookSpecificOutput).toEqual({
      hookEventName: 'PreToolUse',
      additionalContext: systemMessage,
    });
    return systemMessage;
  };

  it.each([
    ['PreToolUse', 'pending'],
    ['PostToolUse', 'returned'],
    ['PostToolUseFailure', 'interrupted'],
    ['PermissionDenied', 'failed'],
  ])('T15699 observes %s silently and never retains the owner payload', async (hook_event_name, phase) => {
    recordWait.mockClear();
    park.mockClear();
    const event = {
      hook_event_name,
      tool_name: 'AskUserQuestion',
      tool_use_id: 'toolu_1',
      session_id: 'fixture',
      tool_input: { questions: ['PRIVATE'] },
      tool_response: { answers: 'PRIVATE' },
      is_interrupt: hook_event_name === 'PostToolUseFailure',
    };
    const ctx = capture(JSON.stringify(event), { CLAUDE_CODE_SESSION_ID: 'fixture' });
    expect(await runHookCli(['ask-enforce', '--provider', 'claude-code'], ctx.io)).toBe(0);
    expect(recordWait).toHaveBeenCalledWith(dir, ctx.io.env, {
      provider: 'claude-code',
      callId: 'toolu_1',
      phase,
    });
    expect([ctx.out, ctx.err]).toEqual([[], []]);
    for (const override of [
      { session_id: 'other' },
      { tool_name: 'Read' },
      { agent_id: 'child' },
      { tool_use_id: null },
    ]) {
      const c = capture(JSON.stringify({ ...event, ...override }), {
        CLAUDE_CODE_SESSION_ID: 'fixture',
      });
      expect(await runHookCli(['ask-enforce'], c.io)).toBe(0);
      expect([c.out, c.err]).toEqual([[], []]);
    }
    const inherited = capture(JSON.stringify(event), { CLEO_SESSION_ID: 'inherited' });
    expect(await runHookCli(['ask-enforce'], inherited.io)).toBe(0);
    expect(recordWait).toHaveBeenCalledTimes(1);
    expect(park).toHaveBeenCalledTimes(phase === 'pending' ? 1 : 0);
    if (phase === 'pending')
      expect(park).toHaveBeenCalledWith(dir, ctx.io.env, event.tool_use_id, event.tool_input, true);
  });

  it('T16862 opens with a warning on unreadable input, and refuses subagents even then', async () => {
    park.mockClear();
    for (const input of ['', '{']) {
      const ctx = capture(input);
      expect(await runHookCli(['ask-enforce', '--park'], ctx.io)).toBe(0);
      expect(warning(ctx.out)).toContain('no readable input');
      const worker = capture(input, { CLEO_AGENT_ROLE: 'worker' });
      expect(await runHookCli(['ask-enforce', '--park'], worker.io)).toBe(2);
      expect(worker.out).toEqual([]);
    }
    for (const input of [
      JSON.stringify({ hook_event_name: 'PreToolUse', agent_id: 'child' }),
      '{"agent_id": "child", "hook_event_na',
    ]) {
      const ctx = capture(input);
      expect(await runHookCli(['ask-enforce', '--park'], ctx.io)).toBe(2);
      expect(ctx.out).toEqual([]);
    }
    expect(park).not.toHaveBeenCalled();
  });

  it('T15872 warns and allows an unbound main session, mismatched identity or unavailable tool', async () => {
    const event = {
      session_id: 'fixture',
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_use_id: 'toolu_1',
      tool_input: { questions: ['PRIVATE'] },
    };
    park.mockClear().mockResolvedValueOnce(false);
    for (const ctx of [
      capture(JSON.stringify(event)),
      capture(JSON.stringify(event), { CLAUDE_CODE_SESSION_ID: 'other' }),
      capture(JSON.stringify({ ...event, tool_name: undefined }), {
        CLAUDE_CODE_SESSION_ID: 'fixture',
      }),
      capture(JSON.stringify(event), { CLAUDE_CODE_SESSION_ID: 'fixture' }),
    ]) {
      expect(await runHookCli(['ask-enforce', '--park'], ctx.io)).toBe(0);
      expect(warning(ctx.out)).toContain('unavailable');
      expect(ctx.out.join('') + ctx.err.join('')).not.toContain('PRIVATE');
    }
    expect(park).toHaveBeenCalledTimes(1);
  });

  it('T16711 opens the dialog on a write failure and prints the real reason', async () => {
    park.mockRejectedValueOnce(new Error('database is locked'));
    const ctx = capture(
      JSON.stringify({
        session_id: 'fixture',
        hook_event_name: 'PreToolUse',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'toolu_1',
        tool_input: { questions: ['PRIVATE'] },
      }),
      { CLAUDE_CODE_SESSION_ID: 'fixture' },
    );
    expect(await runHookCli(['ask-enforce', '--park'], ctx.io)).toBe(0);
    expect(warning(ctx.out)).toContain('could not save the owner question: database is locked');
    expect(ctx.out.join('') + ctx.err.join('')).not.toContain('PRIVATE');
  });

  it.each([
    'Interrupt',
    'UserPromptSubmit',
  ])('T15699 closes only the same native session on %s', async (hook_event_name) => {
    recordWait.mockClear();
    const event = { hook_event_name, session_id: 'fixture', prompt: 'PRIVATE' };
    for (const input of [
      event,
      { ...event, session_id: 'other' },
      { ...event, agent_id: 'worker' },
    ]) {
      const ctx = capture(JSON.stringify(input), { CLAUDE_CODE_SESSION_ID: 'fixture' });
      expect(await runHookCli(['ask-enforce'], ctx.io)).toBe(0);
      expect([ctx.out, ctx.err]).toEqual([[], []]);
    }
    expect(recordWait).toHaveBeenCalledExactlyOnceWith(dir, expect.any(Object), {
      provider: 'claude-code',
      phase: 'interrupted',
    });
  });

  it('T15699 Stop reconciles a missing marker only for the bound main session and still dispatches', async () => {
    const stop = await import('../stop-dispatch-entry.js');
    const dispatch = vi.spyOn(stop, 'stopDispatch').mockResolvedValue({ stdout: '' });
    recordWait.mockClear();
    try {
      for (const input of [
        { session_id: 'fixture' },
        { session_id: 'other' },
        { session_id: 'fixture', agent_id: 'child' },
      ]) {
        const ctx = capture(JSON.stringify({ hook_event_name: 'Stop', ...input }), {
          CLAUDE_CODE_SESSION_ID: 'fixture',
        });
        expect(await runHookCli(['stop', '--provider', 'claude-code'], ctx.io)).toBe(0);
      }
      expect(dispatch).toHaveBeenCalledTimes(3);
      expect(recordWait).toHaveBeenCalledExactlyOnceWith(dir, expect.any(Object), {
        provider: 'claude-code',
        phase: 'interrupted',
      });
    } finally {
      dispatch.mockRestore();
    }
  });

  it('rejects an unknown hook or provider with exit 1', async () => {
    const a = capture('');
    expect(await runHookCli(['nope'], a.io)).toBe(1);
    expect(await runHookCli(['heavy-command', '--provider', 'vim'], a.io)).toBe(1);
    expect(a.err.join('')).toMatch(/usage: cleo hook heavy-command/);
  });

  it('answers on stdout and exits 0', async () => {
    const c = capture(payload('pnpm test'));
    expect(await runHookCli(['heavy-command', '--provider=opencode'], c.io)).toBe(0);
    expect(JSON.parse(c.out.join(''))).toMatchObject({
      command: 'cleo run --wait --passthrough --timeout 120 --class test -- pnpm test',
      timeout: 240_000,
    });
  });

  it('fails open when reading stdin throws', async () => {
    const c = capture('');
    const io: HookIo = {
      ...c.io,
      readStdin: async () => {
        throw new Error('boom');
      },
    };
    expect(await runHookCli(['heavy-command'], io)).toBe(0);
    expect(c.out).toEqual([]);
    expect(c.err.join('')).toMatch(/skipped: boom/);
  });
});

describe('heavyCommandHook in Claude Code prompting modes (T13124)', () => {
  const managedDir = () => join(dir, 'managed');
  /** Where allow rules are read from: the real settings files, a temp managed dir. */
  const context =
    (overrides: Partial<ClaudeAllowContext> = {}) =>
    (
      projectDir: string,
      env: Readonly<Record<string, string | undefined>>,
    ): ClaudeAllowContext => ({
      managedFiles: claudeManagedFiles(env, managedDir()),
      profiles: [],
      settingsFiles: claudeSettingsFiles(projectDir, env),
      ancestors: 'claude --model x',
      platform: 'darwin',
      ...overrides,
    });
  const env = (extra: Record<string, string | undefined> = {}) => ({
    PATH: pathWithCleo,
    CLAUDE_PROJECT_DIR: dir,
    HOME: join(dir, 'home'),
    ...extra,
  });
  const settings = (file: 'settings.json' | 'settings.local.json', body: object) => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', file), JSON.stringify(body));
  };
  const answer = async (
    command: string,
    permission_mode: string,
    overrides: Partial<ClaudeAllowContext> = {},
    extraEnv: Record<string, string | undefined> = {},
  ) => {
    const stdin = JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command, description: 'run it' },
      cwd: dir,
      permission_mode,
    });
    const text = await heavyCommandHook(
      'claude-code',
      stdin,
      { cwd: dir, env: env(extraEnv) },
      { allowContext: context(overrides) },
    );
    return JSON.parse(text).hookSpecificOutput;
  };

  it('rewrites with allow a command the allow rules approve, in default, acceptEdits, dontAsk and auto', async () => {
    settings('settings.local.json', { permissions: { allow: ['Bash(pnpm test:*)'] } });
    for (const mode of ['default', 'acceptEdits', 'dontAsk', 'auto']) {
      const out = await answer('pnpm test 2>&1 | tail -20', mode);
      expect(out.permissionDecision, mode).toBe('allow');
      expect(out.updatedInput.command).toBe(
        'cleo run --wait --passthrough --timeout 120 --class test -- pnpm test 2>&1 | tail -20',
      );
      expect(out.additionalContext).toMatch(/Routed heavy work/);
    }
    // A user-level rule counts too.
    rmSync(join(dir, '.claude', 'settings.local.json'));
    mkdirSync(join(dir, 'home', '.claude'), { recursive: true });
    writeFileSync(
      join(dir, 'home', '.claude', 'settings.json'),
      JSON.stringify({ permissions: { allow: ['Bash(pnpm test *)'] } }),
    );
    expect((await answer('pnpm test', 'default')).permissionDecision).toBe('allow');
  });

  it('keeps warning in plan mode and for a command no allow rule approves', async () => {
    settings('settings.local.json', { permissions: { allow: ['Bash(pnpm test:*)'] } });
    const plan = await answer('pnpm test', 'plan');
    expect(plan.updatedInput).toBeUndefined();
    expect(plan.permissionDecision).toBeUndefined();
    const mixed = await answer('pnpm test && rm -rf dist', 'default');
    expect(mixed.updatedInput).toBeUndefined();
    expect(mixed.additionalContext).toMatch(
      /in default mode the hook rewrites only a command your Claude Code allow rules already approve, and it is not pre-approved: `rm` is not approved/,
    );
    const other = await answer('pnpm build', 'acceptEdits');
    expect(other.updatedInput).toBeUndefined();
    // ANSI-C quoting hides an absolute path from the read-only check (review HIGH-1),
    // and a partly quoted glob still expands (review MED-2): neither is pre-approved.
    for (const command of [
      "pnpm test && cat $'\\x2fetc\\x2fpasswd'",
      'pnpm test && grep -r secret ""..*',
      'pnpm test \\/etc/passwd',
      'pnpm test "$HOME"',
      'pnpm test $(id)',
      'pnpm test | grep x ~/.ssh/id_rsa',
      'pnpm test > out.txt',
      'pnpm test {a,b}',
      'pnpm test # trailing comment',
    ]) {
      for (const mode of ['default', 'auto']) {
        const out = await answer(command, mode);
        expect(out.permissionDecision, `${mode}: ${command}`).toBeUndefined();
      }
    }
    // auto mode still rewrites an unapproved command, without deciding (owner decision 2026-10-01).
    const auto = await answer('pnpm build', 'auto');
    expect(auto.updatedInput.command).toMatch(/^cleo run --wait/);
    expect(auto.permissionDecision).toBeUndefined();
  });

  it('claims nothing when a deny or ask rule names the command or matches cleo run', async () => {
    settings('settings.local.json', { permissions: { allow: ['Bash(pnpm test:*)'] } });
    settings('settings.json', { permissions: { ask: ['Bash(pnpm test --update*)'] } });
    const named = await answer('pnpm test', 'default');
    expect(named.updatedInput).toBeUndefined();
    expect(named.additionalContext).toMatch(/names `pnpm`/);
    settings('settings.json', { permissions: { deny: ['Bash(cleo run:*)'] } });
    const cleo = await answer('pnpm test', 'default');
    expect(cleo.updatedInput).toBeUndefined();
    expect(cleo.additionalContext).toMatch(/matches `cleo run`, which the rewrite would run/);
    // A rule about another cleo command does not stop the rewrite.
    settings('settings.json', { permissions: { deny: ['Bash(cleo memory dream *)'] } });
    expect((await answer('pnpm test', 'default')).permissionDecision).toBe('allow');
  });

  it('claims nothing when something the hook cannot see may change the rules', async () => {
    settings('settings.local.json', { permissions: { allow: ['Bash(pnpm test:*)'] } });
    const refused = async (
      why: RegExp,
      overrides: Partial<ClaudeAllowContext> = {},
      extraEnv: Record<string, string | undefined> = {},
    ) => {
      const out = await answer('pnpm test', 'default', overrides, extraEnv);
      expect(out.updatedInput, String(why)).toBeUndefined();
      expect(out.permissionDecision).toBeUndefined();
      expect(out.additionalContext).toMatch(why);
    };
    mkdirSync(managedDir(), { recursive: true });
    writeFileSync(
      join(managedDir(), 'managed-settings.json'),
      JSON.stringify({ allowManagedPermissionRulesOnly: true }),
    );
    await refused(/managed permission rules the only ones/);
    // Nested (a cached server payload may wrap the settings) and in a drop-in.
    rmSync(join(managedDir(), 'managed-settings.json'));
    mkdirSync(join(managedDir(), 'managed-settings.d'));
    writeFileSync(
      join(managedDir(), 'managed-settings.d', '20-perms.json'),
      JSON.stringify({ settings: { allowManagedPermissionRulesOnly: true } }),
    );
    await refused(/managed permission rules the only ones/);
    writeFileSync(join(managedDir(), 'managed-settings.d', '20-perms.json'), '{ not json');
    await refused(/20-perms\.json cannot be read or parsed/);
    rmSync(join(managedDir(), 'managed-settings.d'), { recursive: true });
    mkdirSync(join(dir, 'home', '.claude'), { recursive: true });
    writeFileSync(
      join(dir, 'home', '.claude', 'remote-settings.json'),
      JSON.stringify({ allowManagedPermissionRulesOnly: true }),
    );
    await refused(/managed permission rules the only ones/);
    rmSync(join(dir, 'home', '.claude', 'remote-settings.json'));
    // Sanity: with all of that gone, it is approved again.
    expect((await answer('pnpm test', 'default')).permissionDecision).toBe('allow');

    await refused(/configuration profile/, { profiles: ['/Library/Managed Preferences/x.plist'] });
    await refused(/registry/, { platform: 'win32' });
    await refused(/command line cannot be read/, { ancestors: null });
    for (const flag of [
      '--disallowedTools Bash(pnpm *)',
      '--settings ./x.json',
      '--setting-sources project',
    ]) {
      await refused(/--disallowedTools, --settings or --setting-sources/, {
        ancestors: `sh -c hook\nclaude ${flag}`,
      });
    }
    await refused(/Agent SDK/, {}, { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' });
    await refused(/host application/, {}, { CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1' });
    await refused(/CLAUDE_PROJECT_DIR is not set/, {}, { CLAUDE_PROJECT_DIR: undefined });
  });

  it('claudeAllowedBashRules: counts user, project and local allow rules, never managed ones', () => {
    mkdirSync(managedDir(), { recursive: true });
    writeFileSync(
      join(managedDir(), 'managed-settings.json'),
      JSON.stringify({ permissions: { allow: ['Bash(rm *)'] } }),
    );
    settings('settings.json', { permissions: { allow: ['Bash(pnpm build:*)', 'Read(x)'] } });
    settings('settings.local.json', { permissions: { allow: ['Bash', 'Bash(vitest *)'] } });
    const rules = claudeAllowedBashRules(context()(dir, env()), env());
    expect(rules).toEqual({ trusted: true, patterns: ['pnpm build:*', '*', 'vitest *'] });
  });

  it('claudeManagedFiles: the file, its drop-ins in order (hidden skipped), and the server cache', () => {
    mkdirSync(join(managedDir(), 'managed-settings.d'), { recursive: true });
    for (const n of ['20-b.json', '10-a.json', '.hidden.json', 'notes.txt']) {
      writeFileSync(join(managedDir(), 'managed-settings.d', n), '{}');
    }
    expect(claudeManagedFiles(env(), managedDir())).toEqual([
      join(managedDir(), 'managed-settings.json'),
      join(managedDir(), 'managed-settings.d', '10-a.json'),
      join(managedDir(), 'managed-settings.d', '20-b.json'),
      join(dir, 'home', '.claude', 'remote-settings.json'),
    ]);
  });
});

describe('subagent CLEO identity (T14341)', () => {
  const managedDir = () => join(dir, 'managed');
  const context =
    () =>
    (
      projectDir: string,
      env: Readonly<Record<string, string | undefined>>,
    ): ClaudeAllowContext => ({
      managedFiles: claudeManagedFiles(env, managedDir()),
      profiles: [],
      settingsFiles: claudeSettingsFiles(projectDir, env),
      ancestors: 'claude --model x',
      platform: 'darwin',
    });
  const settings = (file: 'settings.json' | 'settings.local.json', body: object) => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', file), JSON.stringify(body));
  };
  const call = async (command: string, permission_mode: string, agent_id?: string) =>
    heavyCommandHook(
      'claude-code',
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command, description: 'run it' },
        cwd: dir,
        permission_mode,
        ...(agent_id === undefined ? {} : { agent_id }),
      }),
      { cwd: dir, env: { PATH: pathWithCleo, CLAUDE_PROJECT_DIR: dir, HOME: join(dir, 'home') } },
      { allowContext: context() },
    );
  const out = async (command: string, mode: string, agent?: string) =>
    JSON.parse(await call(command, mode, agent)).hookSpecificOutput;

  it('exports CLEO_AGENT_ID for a subagent’s cleo command; the main thread is unchanged', async () => {
    const sub = await out('cleo start T1', 'bypassPermissions', 'a1b2c3');
    expect(sub.updatedInput.command).toBe("export CLEO_AGENT_ID='a1b2c3'; cleo start T1");
    expect(sub.updatedInput.description).toBe('run it');
    expect(sub.permissionDecision).toBeUndefined();
    expect(sub.additionalContext).toMatch(/Ran as subagent a1b2c3/);
    // Main thread, non-cleo commands and commands that name their identity: silent.
    expect(await call('cleo start T1', 'bypassPermissions')).toBe('');
    expect(await call('ls -la', 'bypassPermissions', 'a1b2c3')).toBe('');
    expect(await call('CLEO_AGENT_ID=me cleo start T1', 'bypassPermissions', 'a1b2c3')).toBe('');
    expect(await call('cleo start T1', 'bypassPermissions', 'bad id; rm -rf /')).toBe('');
  });

  it('in a prompting mode, rewrites only what the allow rules approve, with allow', async () => {
    settings('settings.local.json', { permissions: { allow: ['Bash(cleo show:*)'] } });
    const approved = await out('cleo show T1', 'default', 'a1b2c3');
    expect(approved.permissionDecision).toBe('allow');
    expect(approved.updatedInput.command).toBe("export CLEO_AGENT_ID='a1b2c3'; cleo show T1");
    const unapproved = await out('cleo start T1', 'default', 'a1b2c3');
    expect(unapproved.updatedInput).toBeUndefined();
    expect(unapproved.permissionDecision).toBeUndefined();
    expect(unapproved.additionalContext).toMatch(
      /Run cleo commands as `export CLEO_AGENT_ID='a1b2c3'; <command>`/,
    );
  });

  it('a denied command stays denied: never rewritten past a deny or ask rule', async () => {
    settings('settings.json', { permissions: { deny: ['Bash(cleo delete:*)'] } });
    for (const mode of ['bypassPermissions', 'auto', 'default']) {
      const denied = await out('cleo delete T1', mode, 'a1b2c3');
      expect(denied.updatedInput, mode).toBeUndefined();
      expect(denied.permissionDecision, mode).toBeUndefined();
      expect(denied.additionalContext).toMatch(/deny or ask rule/);
    }
  });

  it('adds the identity in front of a heavy rewrite', async () => {
    const both = await out('pnpm test && cleo show T1', 'bypassPermissions', 'a1b2c3');
    expect(both.updatedInput.command).toMatch(
      /^export CLEO_AGENT_ID='a1b2c3'; cleo run --wait --passthrough .* -- pnpm test && cleo show T1$/,
    );
  });
});
