/**
 * Tests for delivering the heavy-command hook to every provider a project
 * uses (T13124).
 *
 * Coverage:
 *   - providers are independent: a stray `.codex` FILE where Codex's hooks
 *     live (T13124 met it in a project; since T14999 the hooks live in
 *     `$CODEX_HOME`) blocks Codex with a reason and remedy while Claude Code
 *     and opencode still install; a malformed settings file fails only its provider
 *   - Codex's hooks are user-global (T14999): installed once in
 *     `$CODEX_HOME/hooks.json`, migrated out of project and worktree
 *     `.codex/hooks.json` files (user entries and tracked files untouched)
 *   - providers not in use are skipped, Kimi is `unsupported` (global config
 *     only), the home directory is skipped, mode `off` keeps Claude identity hooks
 *   - inspection: installed, outdated (other build, legacy location, present
 *     while off), missing, blocked, unreadable, disabled, not-detected, and a
 *     hand-added Kimi entry
 *
 * Every write goes to a temp directory; detection reads only the injected env.
 *
 * @task T13124
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  NATIVE_OWNER_ANSWER_COMMAND,
  NATIVE_OWNER_PARK_COMMAND,
  NATIVE_OWNER_WAIT_COMMAND,
  NATIVE_PROMPT_WAIT_COMMAND,
} from '../../claude-code/hooks.js';
import {
  detectHeavyHookProvider,
  heavyHookDeliveryApi,
  inspectProjectHeavyCommandHooks,
  probeHeavyHookCli,
  syncProjectHeavyCommandHooks,
} from '../heavy-command-hook-delivery.js';
import {
  heavyCommandHookEntry,
  OLDER_CLEO_MARKER_PREFIX,
  planCodexProjectHookMigration,
  sessionEndHookObject,
  sideFileHookObject,
  stopDispatchHookObject,
  subagentStartHookObject,
} from '../heavy-command-hook-install.js';

let dir: string;
let project: string;
let home: string;
let env: Record<string, string>;
const savedTmp = process.env.TMPDIR;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-heavy-hook-delivery-'));
  project = join(dir, 'project');
  home = join(dir, 'home');
  mkdirSync(project);
  mkdirSync(home);
  // An empty PATH dir: no harness CLI is found unless a test adds one.
  mkdirSync(join(dir, 'bin'));
  env = { HOME: home, PATH: join(dir, 'bin') };
  // The older-CLEO marker sweep runs in $TMPDIR; keep it inside the sandbox.
  process.env.TMPDIR = dir;
});
afterEach(() => {
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  rmSync(dir, { recursive: true, force: true });
});

const status = (outcomes: readonly { provider: string; status: string }[]) =>
  Object.fromEntries(outcomes.map((o) => [o.provider, o.status]));

function useAll(): void {
  mkdirSync(join(project, '.claude'));
  mkdirSync(join(home, '.codex'));
  mkdirSync(join(project, '.opencode'));
  mkdirSync(join(home, '.kimi-code'));
}

it('checks private Kimi home permissions only on POSIX when reinstalling Stop', () => {
  const install = () => heavyHookDeliveryApi.syncProjectKimiStop?.(project).status;
  expect(install()).toBe('installed');
  chmodSync(join(project, '.cleo-kimi'), 0o755);
  const platform = process.platform;
  try {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    expect(install()).toBe('failed');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    expect(install()).toBe('unchanged');
    writeFileSync(join(project, '.cleo-kimi', 'config.toml'), 'custom = true\n');
    expect(install()).toBe('failed');
  } finally {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  }
});

describe('syncProjectHeavyCommandHooks', () => {
  it('installs for every provider in use, each on its own, then is idempotent', async () => {
    useAll();
    const first = await syncProjectHeavyCommandHooks(project, 'rewrite', { env, userGlobal: true });
    expect(status(first)).toEqual({
      'claude-code': 'installed',
      codex: 'installed',
      opencode: 'installed',
      kimi: 'unsupported',
    });
    expect(first.find((o) => o.provider === 'kimi')?.remedy).toMatch(/\[\[hooks\]\]/);
    expect(existsSync(join(project, '.claude', 'settings.local.json'))).toBe(true);
    expect(existsSync(join(home, '.codex', 'hooks.json'))).toBe(true);
    expect(existsSync(join(project, '.codex', 'hooks.json'))).toBe(false);
    expect(existsSync(join(project, '.opencode', 'plugins', 'cleo-heavy-command.js'))).toBe(true);
    const again = await syncProjectHeavyCommandHooks(project, 'rewrite', { env, userGlobal: true });
    expect(status(again)).toEqual({
      'claude-code': 'unchanged',
      codex: 'unchanged',
      opencode: 'unchanged',
      kimi: 'unsupported',
    });
  });

  it('installs ONE Stop dispatcher (goal → ask-enforce → session end) for Claude Code and Codex (T13796)', async () => {
    useAll();
    await syncProjectHeavyCommandHooks(project, 'rewrite', { env, userGlobal: true });
    const stop = (file: string) =>
      JSON.stringify(JSON.parse(readFileSync(file, 'utf-8')).hooks.Stop ?? []);
    const claude = join(project, '.claude', 'settings.local.json');
    const codex = join(home, '.codex', 'hooks.json');
    expect(stop(claude)).toContain('cleo hook stop --provider claude-code');
    expect(stop(codex)).toContain('cleo hook stop --provider codex');
    // Ask-enforce runs inside the dispatcher; there is no separate Stop entry for it.
    expect(stop(claude)).not.toContain('ask-enforce');
    expect(stop(codex)).not.toContain('ask-enforce');
    expect(stop(claude).match(/cleo hook stop/g)).toHaveLength(1);
    // T13913: Claude Code ends the session on SessionEnd, never on Stop; Codex has no such event.
    const sessionEnd = (file: string) =>
      JSON.stringify(JSON.parse(readFileSync(file, 'utf-8')).hooks.SessionEnd ?? []);
    expect(sessionEnd(claude)).toContain('cleo hook session-end --provider claude-code');
    expect(sessionEnd(codex)).toBe('[]');
    // Mode off is per project: Codex's user-global dispatcher serves other projects and
    // reads the mode at run time (T14999). Claude Code keeps its Stop and SessionEnd hooks.
    await syncProjectHeavyCommandHooks(project, 'off', { env, userGlobal: true });
    expect(stop(codex)).toContain('cleo hook stop --provider codex');
    expect(stop(claude)).toContain('cleo hook stop --provider claude-code');
    expect(sessionEnd(claude)).toContain('cleo hook session-end --provider claude-code');
  });

  it('installs the SubagentStart lean hook for Claude Code only (T13667)', async () => {
    useAll();
    await syncProjectHeavyCommandHooks(project, 'rewrite', { env, userGlobal: true });
    const hooks = (file: string) => JSON.parse(readFileSync(file, 'utf-8')).hooks;
    const claude = join(project, '.claude', 'settings.local.json');
    expect(JSON.stringify(hooks(claude).SubagentStart)).toContain('cleo hook subagent-start');
    expect(hooks(join(home, '.codex', 'hooks.json')).SubagentStart).toBeUndefined();
    await syncProjectHeavyCommandHooks(project, 'off', { env, userGlobal: true });
    expect(JSON.stringify(hooks(claude).SubagentStart)).toContain('cleo hook subagent-start');
    expect(hooks(claude).PreToolUse).toContainEqual(heavyCommandHookEntry('claude-code'));
  });

  it('a ~/.codex FILE blocks only Codex, with the reason and remedy; the others install', async () => {
    useAll();
    rmSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex'), '');
    const outcomes = await syncProjectHeavyCommandHooks(project, 'rewrite', {
      env,
      userGlobal: true,
    });
    expect(status(outcomes)).toMatchObject({
      'claude-code': 'installed',
      codex: 'blocked',
      opencode: 'installed',
    });
    const codex = outcomes.find((o) => o.provider === 'codex');
    expect(codex?.reason).toMatch(/\.codex exists but is not a directory/);
    expect(codex?.remedy).toMatch(
      /remove or rename .*\.codex.*cleo doctor heavy-command-hook --fix/,
    );
    // The file is left exactly as it was.
    expect(readFileSync(join(home, '.codex'), 'utf-8')).toBe('');
  });

  it('a malformed settings file fails only Claude Code and is left untouched', async () => {
    useAll();
    const local = join(project, '.claude', 'settings.local.json');
    writeFileSync(local, '{ "permissions": ');
    const outcomes = await syncProjectHeavyCommandHooks(project, 'rewrite', {
      env,
      userGlobal: true,
    });
    expect(status(outcomes)).toMatchObject({
      'claude-code': 'failed',
      codex: 'installed',
      opencode: 'installed',
    });
    const claude = outcomes.find((o) => o.provider === 'claude-code');
    expect(claude?.remedy).toMatch(/fix the JSON in .*settings\.local\.json/);
    expect(readFileSync(local, 'utf-8')).toBe('{ "permissions": ');
  });

  it('a .claude FILE blocks Claude Code instead of throwing', async () => {
    writeFileSync(join(project, '.claude'), 'not a dir');
    const outcomes = await syncProjectHeavyCommandHooks(project, 'rewrite', {
      env,
      providers: ['claude-code'],
    });
    expect(status(outcomes)).toEqual({ 'claude-code': 'blocked' });
  });

  it('skips providers not in use, and skips everything in the home directory', async () => {
    const none = await syncProjectHeavyCommandHooks(project, 'rewrite', { env, userGlobal: true });
    expect(status(none)).toEqual({
      'claude-code': 'skipped',
      codex: 'skipped',
      opencode: 'skipped',
      kimi: 'skipped',
    });
    expect(existsSync(join(project, '.claude'))).toBe(false);
    mkdirSync(join(home, '.claude'));
    const atHome = await syncProjectHeavyCommandHooks(home, 'rewrite', { env, userGlobal: true });
    expect(atHome.every((o) => o.status === 'skipped')).toBe(true);
    expect(existsSync(join(home, '.claude', 'settings.local.json'))).toBe(false);
  });

  it('mode off retains the Claude Code identity hooks and removes the opencode plugin', async () => {
    useAll();
    await syncProjectHeavyCommandHooks(project, 'rewrite', { env, userGlobal: true });
    const off = await syncProjectHeavyCommandHooks(project, 'off', { env, userGlobal: true });
    expect(status(off)).toEqual({
      'claude-code': 'unchanged',
      // Codex's hooks are user-global and read the mode at run time (T14999).
      codex: 'unchanged',
      opencode: 'removed',
      kimi: 'unchanged',
    });
    expect(existsSync(join(home, '.codex', 'hooks.json'))).toBe(true);
  });
});

describe('Claude question hooks reach new and upgraded projects (T15705)', () => {
  const custom = {
    matcher: 'Write',
    hooks: [{ type: 'command', command: 'my-write "$X"  # mine' }],
  };
  const ask = { matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: 'my-ask' }] };
  const observers = {
    PreToolUse: NATIVE_OWNER_PARK_COMMAND,
    PostToolUse: NATIVE_OWNER_ANSWER_COMMAND,
    PostToolUseFailure: NATIVE_OWNER_WAIT_COMMAND,
    PermissionDenied: NATIVE_OWNER_WAIT_COMMAND,
    Interrupt: NATIVE_OWNER_WAIT_COMMAND,
    UserPromptSubmit: NATIVE_PROMPT_WAIT_COMMAND,
  };
  const none = Object.fromEntries(Object.keys(observers).map((event) => [event, 0]));
  const once = Object.fromEntries(Object.keys(observers).map((event) => [event, 1]));
  const local = () => join(project, '.claude', 'settings.local.json');
  const hooks = () => JSON.parse(readFileSync(local(), 'utf-8')).hooks;
  const counts = () =>
    Object.fromEntries(
      Object.entries(observers).map(([event, command]) => [
        event,
        (hooks()[event] ?? [])
          .flatMap((group: { hooks: { command: string }[] }) => group.hooks)
          .filter((hook: { command: string }) => hook.command === command).length,
      ]),
    );
  /** What v2026.12.19 left in a project, beside the user's own hooks. */
  function released(extra: Record<string, unknown> = {}): string {
    mkdirSync(join(project, '.claude'), { recursive: true });
    const text = JSON.stringify({
      permissions: { allow: ['Bash(ls)'] },
      hooks: {
        PreToolUse: [custom, ask, heavyCommandHookEntry('claude-code')],
        Stop: [{ hooks: [stopDispatchHookObject('claude-code')] }],
        SessionEnd: [{ hooks: [sessionEndHookObject()] }],
        SubagentStart: [{ hooks: [subagentStartHookObject()] }],
        ...extra,
      },
    });
    writeFileSync(local(), text);
    return text;
  }
  // What init and upgrade run: no user-global consent.
  const deliver = async () =>
    (
      await syncProjectHeavyCommandHooks(project, 'rewrite', { env, providers: ['claude-code'] })
    )[0];
  const inspect = () =>
    inspectProjectHeavyCommandHooks(project, 'rewrite', { env, providers: ['claude-code'] })[0];

  it('adds them once to a v2026.12.19 project and keeps the user hooks and global settings', async () => {
    released();
    mkdirSync(join(home, '.claude'));
    const global = join(home, '.claude', 'settings.json');
    writeFileSync(global, '{ "hooks": {} }');
    expect(counts()).toEqual(none);
    expect(inspect()).toMatchObject({
      state: 'outdated',
      detail: expect.stringContaining('its owner-question hooks are missing'),
      remedy: 'run: cleo doctor heavy-command-hook --fix',
    });

    expect(await deliver()).toMatchObject({ status: 'updated' });
    expect(counts()).toEqual(once);
    expect(hooks().PreToolUse.slice(0, 2)).toEqual([custom, ask]);
    expect(JSON.parse(readFileSync(local(), 'utf-8')).permissions).toEqual({ allow: ['Bash(ls)'] });
    expect(inspect()?.state).toBe('installed');

    const settled = readFileSync(local(), 'utf-8');
    expect(await deliver()).toMatchObject({ status: 'unchanged' });
    expect(readFileSync(local(), 'utf-8')).toBe(settled);
    expect(readFileSync(global, 'utf-8')).toBe('{ "hooks": {} }');
  });

  it('adds the side-file hook to a project that lacks only that (T16578)', async () => {
    released();
    await deliver();
    const text = readFileSync(local(), 'utf-8');
    const old = JSON.parse(text);
    old.hooks.PreToolUse = old.hooks.PreToolUse.filter(
      (group: { matcher?: string }) => group.matcher !== 'Write|Edit|MultiEdit|Bash',
    );
    writeFileSync(local(), JSON.stringify(old));
    expect(inspect()).toMatchObject({
      state: 'outdated',
      detail: expect.stringContaining('its side-file hook is missing'),
    });
    expect(await deliver()).toMatchObject({ status: 'updated' });
    expect(JSON.parse(readFileSync(local(), 'utf-8'))).toEqual(JSON.parse(text));
    expect(inspect()?.state).toBe('installed');
  });

  it('installs them in a fresh project', async () => {
    mkdirSync(join(project, '.claude'));
    expect(await deliver()).toMatchObject({ status: 'installed' });
    expect(counts()).toEqual(once);
  });

  it.each([
    ['invalid JSON', () => '{ "hooks": '],
    ['an event that is not a list', () => released({ PermissionDenied: 'mine' })],
  ])('reports %s and leaves the file as it was', async (_name, text) => {
    mkdirSync(join(project, '.claude'), { recursive: true });
    const before = text();
    writeFileSync(local(), before);
    expect(await deliver()).toMatchObject({ status: 'failed', reason: expect.any(String) });
    expect(readFileSync(local(), 'utf-8')).toBe(before);
    expect(inspect()?.state).toBe('unreadable');
  });

  describe('a settings file CLEO must not write', () => {
    const old = new Date('2026-01-01T00:00:00Z');
    /** Everything a write, or a rename over the link, would change. */
    const facts = (link: string, target: string) => {
      const at = lstatSync(link);
      const to = statSync(target);
      return {
        link: [at.isSymbolicLink() && readlinkSync(link), at.ino, at.mode, at.mtimeMs],
        target: [readFileSync(target, 'utf-8'), to.ino, to.mode, to.mtimeMs],
      };
    };
    const outside = (name: string) => {
      const target = join(dir, 'elsewhere', name);
      mkdirSync(join(dir, 'elsewhere'), { recursive: true });
      return target;
    };
    const cases: [string, () => { link: string; target: string }, RegExp, RegExp][] = [
      [
        'linked outside the project',
        () => {
          const target = outside('mine.json');
          writeFileSync(target, released());
          rmSync(local());
          symlinkSync(target, local());
          return { link: local(), target };
        },
        /settings\.local\.json is a link to .*mine\.json, outside the project/,
        /^replace the link .*settings\.local\.json with a file of the project's own/,
      ],
      [
        'linked to the user-global settings',
        () => {
          mkdirSync(join(home, '.claude'));
          const target = join(home, '.claude', 'settings.json');
          writeFileSync(target, released());
          rmSync(local());
          symlinkSync(target, local());
          return { link: local(), target };
        },
        /is a link to .*home\/\.claude\/settings\.json, outside the project/,
        /^replace the link/,
      ],
      [
        'in a linked .claude directory',
        () => {
          const target = outside('settings.local.json');
          writeFileSync(target, '{ "mine": true }');
          symlinkSync(join(dir, 'elsewhere'), join(project, '.claude'));
          return { link: join(project, '.claude'), target };
        },
        /\.claude is a link to .*elsewhere, outside the project/,
        /^replace the link .*\.claude with a directory of the project's own/,
      ],
      [
        'read-only (0444)',
        () => {
          released();
          chmodSync(local(), 0o444);
          return { link: local(), target: local() };
        },
        /settings\.local\.json is read-only/,
        /^make .*settings\.local\.json writable \(chmod u\+w\)/,
      ],
    ];
    it.each(
      cases,
    )('refuses one %s, and leaves link and target alone', async (_n, make, why, how) => {
      const { link, target } = make();
      utimesSync(target, old, old);
      const before = facts(link, target);
      const outcome = await deliver();
      expect(facts(link, target)).toEqual(before);
      expect(outcome).toMatchObject({
        status: 'blocked',
        reason: expect.stringMatching(why),
        remedy: expect.stringMatching(how),
      });
      // The doctor names the reason and never a fix that would be refused.
      expect(inspect()).toMatchObject({
        state: 'blocked',
        detail: expect.stringMatching(why),
        remedy: expect.stringMatching(how),
      });
      const goal = await heavyHookDeliveryApi.syncProjectStopDispatch?.(project, 'claude-code');
      expect(goal).toMatchObject({ status: 'failed', remedy: expect.stringMatching(how) });
      expect(facts(link, target)).toEqual(before);
    });

    it('refuses a dangling link and creates nothing', async () => {
      mkdirSync(join(project, '.claude'));
      const target = outside('none.json');
      symlinkSync(target, local());
      expect(await deliver()).toMatchObject({
        status: 'blocked',
        reason: expect.stringContaining('is a link to a missing target'),
      });
      expect(existsSync(target)).toBe(false);
      expect(readlinkSync(local())).toBe(target);
    });

    it('never removes the legacy hook through a linked settings.json', async () => {
      released();
      const target = outside('shared.json');
      const shared = JSON.stringify({
        hooks: { PreToolUse: [heavyCommandHookEntry('claude-code')] },
      });
      writeFileSync(target, shared);
      symlinkSync(target, join(project, '.claude', 'settings.json'));
      expect(await deliver()).toMatchObject({ status: 'updated' });
      expect(readFileSync(target, 'utf-8')).toBe(shared);
      expect(readlinkSync(join(project, '.claude', 'settings.json'))).toBe(target);
    });

    it('writes through a link that stays inside the project, and keeps the link', async () => {
      const text = released();
      const target = join(project, 'config', 'claude.json');
      mkdirSync(join(project, 'config'));
      writeFileSync(target, text);
      rmSync(local());
      symlinkSync('../config/claude.json', local());
      expect(await deliver()).toMatchObject({ status: 'updated' });
      expect(readlinkSync(local())).toBe('../config/claude.json');
      expect(counts()).toEqual(once);
      expect(JSON.parse(readFileSync(target, 'utf-8')).permissions).toEqual({
        allow: ['Bash(ls)'],
      });
    });

    it('says nothing when a read-only file already holds the hooks', async () => {
      released();
      await deliver();
      chmodSync(local(), 0o444);
      expect(await deliver()).toMatchObject({ status: 'unchanged' });
      expect(inspect()?.state).toBe('installed');
    });
  });

  it('leaves the Stop-only goal install without them', async () => {
    mkdirSync(join(project, '.claude'));
    await heavyHookDeliveryApi.syncProjectStopDispatch?.(project, 'claude-code');
    expect(Object.keys(hooks()).sort()).toEqual(['SessionEnd', 'Stop']);
  });
});

describe('detectHeavyHookProvider', () => {
  it('reads project dirs, PATH, user config dirs and the environment', () => {
    expect(detectHeavyHookProvider('claude-code', project, env).detected).toBe(false);
    expect(
      detectHeavyHookProvider('claude-code', project, { ...env, CLAUDECODE: '1' }).why,
    ).toMatch(/inside Claude Code/);
    writeFileSync(join(dir, 'bin', 'codex'), '#!/bin/sh\n', { mode: 0o755 });
    expect(detectHeavyHookProvider('codex', project, env).why).toMatch(/`codex` is on PATH/);
    writeFileSync(join(project, 'opencode.json'), '{}');
    expect(detectHeavyHookProvider('opencode', project, env).detected).toBe(true);
  });
});

describe('inspectProjectHeavyCommandHooks', () => {
  const state = (mode: 'rewrite' | 'warn' | 'off' = 'rewrite') =>
    Object.fromEntries(
      inspectProjectHeavyCommandHooks(project, mode, { env }).map((i) => [i.provider, i.state]),
    );

  it('reports missing for a provider in use, not-detected otherwise, installed after a sync', async () => {
    mkdirSync(join(project, '.claude'));
    expect(state()).toEqual({
      'claude-code': 'missing',
      codex: 'not-detected',
      opencode: 'not-detected',
      kimi: 'not-detected',
    });
    const missing = inspectProjectHeavyCommandHooks(project, 'rewrite', { env })[0];
    expect(missing?.remedy).toBe('run: cleo doctor heavy-command-hook --fix');
    await syncProjectHeavyCommandHooks(project, 'rewrite', { env, userGlobal: true });
    expect(state()['claude-code']).toBe('installed');
  });

  it('reports outdated when a companion hook is missing or stale (T13960)', async () => {
    mkdirSync(join(project, '.claude'));
    await syncProjectHeavyCommandHooks(project, 'rewrite', { env, userGlobal: true });
    const file = join(project, '.claude', 'settings.local.json');
    const synced = readFileSync(file, 'utf-8');
    const inspect = () => inspectProjectHeavyCommandHooks(project, 'rewrite', { env })[0];
    for (const [event, why] of [
      ['SessionEnd', 'its SessionEnd hook is missing'],
      ['SubagentStart', 'its SubagentStart hook is missing'],
      ['Stop', 'its Stop hook is missing'],
    ] as const) {
      const config = JSON.parse(synced);
      delete config.hooks[event];
      writeFileSync(file, JSON.stringify(config));
      expect(inspect()?.state, event).toBe('outdated');
      expect(inspect()?.detail, event).toContain(why);
      expect(inspect()?.remedy).toBe('run: cleo doctor heavy-command-hook --fix');
    }
    // A Stop entry an older build wrote (it still ended the session) is stale too.
    const old = JSON.parse(synced);
    old.hooks.Stop[0].hooks[0].timeout = 1;
    writeFileSync(file, JSON.stringify(old));
    expect(inspect()?.detail).toContain('its Stop hook was written by another CLEO build');
    await syncProjectHeavyCommandHooks(project, 'rewrite', { env, userGlobal: true });
    expect(inspect()?.state).toBe('installed');
  });

  it('with the mode off, the Claude Code Stop and SessionEnd hooks are still audited', async () => {
    mkdirSync(join(project, '.claude'));
    await syncProjectHeavyCommandHooks(project, 'off', { env, userGlobal: true });
    expect(state('off')['claude-code']).toBe('disabled');
    const file = join(project, '.claude', 'settings.local.json');
    const config = JSON.parse(readFileSync(file, 'utf-8'));
    delete config.hooks.SessionEnd;
    writeFileSync(file, JSON.stringify(config));
    const off = inspectProjectHeavyCommandHooks(project, 'off', { env })[0];
    expect(off?.state).toBe('outdated');
    expect(off?.detail).toContain('its SessionEnd hook is missing');
    expect(off?.remedy).toBe('run: cleo doctor heavy-command-hook --fix');
  });

  it('reports outdated builds and legacy locations, and keeps current identity hooks at off', async () => {
    mkdirSync(join(project, '.claude'));
    const local = join(project, '.claude', 'settings.local.json');
    const stale = heavyCommandHookEntry('claude-code');
    const hooks = stale.hooks as Array<Record<string, unknown>>;
    hooks[0] = { ...hooks[0], timeout: 1 };
    writeFileSync(local, JSON.stringify({ hooks: { PreToolUse: [stale] } }));
    expect(state()['claude-code']).toBe('outdated');
    rmSync(local);
    writeFileSync(
      join(project, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { PreToolUse: [heavyCommandHookEntry('claude-code')] } }),
    );
    expect(state()['claude-code']).toBe('outdated');
    rmSync(join(project, '.claude', 'settings.json'));
    await syncProjectHeavyCommandHooks(project, 'rewrite', { env, userGlobal: true });
    expect(state('off')['claude-code']).toBe('disabled');
    await syncProjectHeavyCommandHooks(project, 'off', { env, userGlobal: true });
    expect(state('off')['claude-code']).toBe('disabled');
  });

  it('reports blocked and unreadable with the exact remedy', () => {
    writeFileSync(join(home, '.codex'), '');
    const codex = inspectProjectHeavyCommandHooks(project, 'rewrite', { env }).find(
      (i) => i.provider === 'codex',
    );
    expect(codex?.state).toBe('blocked');
    expect(codex?.remedy).toMatch(/remove or rename .*\.codex/);
    mkdirSync(join(project, '.claude'));
    writeFileSync(join(project, '.claude', 'settings.local.json'), '[');
    expect(state()['claude-code']).toBe('unreadable');
  });

  it("Kimi: unsupported unless the user added the entries to Kimi's config.toml", () => {
    mkdirSync(join(home, '.kimi-code'));
    expect(state().kimi).toBe('unsupported');
    const entry = (hook: string) =>
      `[[hooks]]\nevent = "PreToolUse"\ncommand = "cleo hook ${hook} --provider kimi"\n`;
    const config = join(home, '.kimi-code', 'config.toml');
    writeFileSync(config, entry('heavy-command'));
    expect(state().kimi).toBe('outdated');
    writeFileSync(config, entry('heavy-command') + entry('side-file'));
    expect(state().kimi).toBe('installed');
  });

  it('never writes anything', () => {
    useAll();
    inspectProjectHeavyCommandHooks(project, 'rewrite', { env });
    expect(existsSync(join(project, '.claude', 'settings.local.json'))).toBe(false);
    expect(existsSync(join(project, '.codex'))).toBe(false);
    expect(existsSync(join(home, '.codex', 'hooks.json'))).toBe(false);
  });
});

describe('probeHeavyHookCli', () => {
  /** A fake `cleo` on the test PATH running `body`. */
  const fakeCleo = (body: string): string => {
    const path = join(dir, 'bin', 'cleo');
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path;
  };
  const probeEnv = () => ({ ...env, PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, TMPDIR: dir });

  it('reports a missing cleo', () => {
    expect(probeHeavyHookCli(project, { env }).state).toBe('missing');
  });

  it('reports a cleo that answers the hook as current', () => {
    fakeCleo('cat >/dev/null; exit 0');
    expect(probeHeavyHookCli(project, { env: probeEnv() }).state).toBe('current');
  });

  it('reports a cleo without `cleo hook` as older, with the remedy', () => {
    const path = fakeCleo('echo "Unknown command hook" >&2; exit 127');
    const probe = probeHeavyHookCli(project, { env: probeEnv() });
    expect(probe.state).toBe('older');
    expect(probe.path).toBe(path);
    expect(probe.remedy).toMatch(/upgrade the cleo at .*cleo doctor heavy-command-hook --fix/);
    // Any other failure is unknown, not older.
    fakeCleo('exit 3');
    const broken = probeHeavyHookCli(project, { env: probeEnv() });
    expect(broken.state).toBe('unknown');
    expect(broken.detail).toMatch(/exit 3.*fails open/);
    expect(broken.remedy).toMatch(/hook heavy-command < \/dev\/null/);
  });

  it("trusts the hook's own marker for this binary and directory, within its hour", () => {
    // This cleo would answer, but the hook recorded that it did not.
    const path = fakeCleo('cat >/dev/null; exit 0');
    const key = execFileSync(
      '/bin/sh',
      ['-c', `printf '%s|%s' "$1" "$2" | cksum | tr -c '0-9' '-'`, 'sh', path, project],
      { encoding: 'utf-8' },
    );
    const marker = join(dir, `${OLDER_CLEO_MARKER_PREFIX}${key}`);
    writeFileSync(marker, '');
    const old = new Date(Date.now() - 10_000);
    utimesSync(path, old, old);
    expect(probeHeavyHookCli(project, { env: probeEnv() }).state).toBe('older');
    // A marker older than the binary (CLEO was upgraded since) is ignored.
    utimesSync(marker, old, new Date(Date.now() - 20_000));
    expect(probeHeavyHookCli(project, { env: probeEnv() }).state).toBe('current');
  });
});

describe('every hook file stays out of git (T13124, gh#1805)', () => {
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', project, ...args], { encoding: 'utf-8' });
  const untracked = () =>
    git('status', '--porcelain', '--untracked-files=all')
      .split('\n')
      .filter((l) => l.startsWith('??'))
      .map((l) => l.slice(3));

  it('keeps every installed hook private, including identity hooks at off', async () => {
    git('init', '-q');
    useAll();
    await syncProjectHeavyCommandHooks(project, 'rewrite', { env, userGlobal: true });
    expect(untracked()).toEqual([]);
    const exclude = readFileSync(join(project, '.git', 'info', 'exclude'), 'utf-8');
    for (const line of [
      '/.claude/settings.local.json',
      '/.opencode/plugins/cleo-heavy-command.js',
    ]) {
      expect(exclude.split('\n')).toContain(line);
    }
    // Codex's hooks are user-global (T14999): no project file to exclude.
    expect(exclude).not.toContain('/.codex/hooks.json');
    await syncProjectHeavyCommandHooks(project, 'off', { env, userGlobal: true });
    const after = readFileSync(join(project, '.git', 'info', 'exclude'), 'utf-8');
    expect(after).not.toMatch(/cleo-heavy-command\.js|\.codex\/hooks\.json/);
    expect(after.split('\n')).toContain('/.claude/settings.local.json');
    expect(untracked()).toEqual([]);
  });

  it('flags a hand-written hook file git can see, and the fix excludes it without rewriting it', async () => {
    git('init', '-q');
    mkdirSync(join(project, '.opencode', 'plugins'), { recursive: true });
    const { opencodeHeavyCommandPluginSource } = await import('../heavy-command-hook-install.js');
    writeFileSync(
      join(project, '.opencode', 'plugins', 'cleo-heavy-command.js'),
      opencodeHeavyCommandPluginSource(),
    );
    const before = inspectProjectHeavyCommandHooks(project, 'rewrite', { env }).find(
      (i) => i.provider === 'opencode',
    );
    expect(before?.state).toBe('outdated');
    expect(before?.detail).toMatch(/git sees it as an untracked file/);
    const outcomes = await syncProjectHeavyCommandHooks(project, 'rewrite', {
      env,
      userGlobal: true,
    });
    expect(outcomes.find((o) => o.provider === 'opencode')?.status).toBe('unchanged');
    expect(untracked()).toEqual([]);
    expect(
      inspectProjectHeavyCommandHooks(project, 'rewrite', { env }).find(
        (i) => i.provider === 'opencode',
      )?.state,
    ).toBe('installed');
  });

  it('never adds an exclude line for a hook file the repository tracks', async () => {
    git('init', '-q');
    mkdirSync(join(project, '.opencode'));
    await syncProjectHeavyCommandHooks(project, 'rewrite', { env, providers: ['opencode'] });
    // Drop CLEO's block, then commit the plugin as a team would.
    writeFileSync(join(project, '.git', 'info', 'exclude'), '');
    git('add', '-f', '.opencode/plugins/cleo-heavy-command.js');
    await syncProjectHeavyCommandHooks(project, 'rewrite', { env, providers: ['opencode'] });
    expect(readFileSync(join(project, '.git', 'info', 'exclude'), 'utf-8')).toBe('');
  });

  it("mode off keeps a user's own identical exclude line (only CLEO's marked block goes)", async () => {
    git('init', '-q');
    mkdirSync(join(project, '.opencode', 'plugins'), { recursive: true });
    const exclude = join(project, '.git', 'info', 'exclude');
    writeFileSync(exclude, '# mine\n/.opencode/plugins/cleo-heavy-command.js\n');
    await syncProjectHeavyCommandHooks(project, 'off', { env, providers: ['opencode'] });
    expect(readFileSync(exclude, 'utf-8')).toBe(
      '# mine\n/.opencode/plugins/cleo-heavy-command.js\n',
    );
  });

  it('mode off cleans a provider no longer in use (a vanished plugin left its exclude block)', async () => {
    git('init', '-q');
    mkdirSync(join(project, '.opencode'));
    await syncProjectHeavyCommandHooks(project, 'rewrite', { env, providers: ['opencode'] });
    const exclude = join(project, '.git', 'info', 'exclude');
    expect(readFileSync(exclude, 'utf-8')).toContain('/.opencode/plugins/cleo-heavy-command.js');
    rmSync(join(project, '.opencode'), { recursive: true });
    expect(detectHeavyHookProvider('opencode', project, env).detected).toBe(false);
    await syncProjectHeavyCommandHooks(project, 'off', { env, providers: ['opencode'] });
    expect(readFileSync(exclude, 'utf-8')).not.toContain('cleo-heavy-command.js');
  });

  it('a hook file alone makes its provider in use, so mode off always reaches it', async () => {
    useAll();
    await syncProjectHeavyCommandHooks(project, 'rewrite', { env, userGlobal: true });
    // Every machine-level signal gone: the hook files still count.
    rmSync(join(home, '.codex'), { recursive: true });
    rmSync(join(home, '.kimi-code'), { recursive: true });
    for (const provider of ['claude-code', 'opencode'] as const) {
      expect(detectHeavyHookProvider(provider, project, env).detected, provider).toBe(true);
    }
    const off = await syncProjectHeavyCommandHooks(project, 'off', { env, userGlobal: true });
    expect(status(off)).toMatchObject({ 'claude-code': 'unchanged', opencode: 'removed' });
  });
});

describe("Codex's hooks are user-global; project files migrate (T14999)", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' });
  const commit = (cwd: string, message: string) =>
    git(
      cwd,
      '-c',
      'user.email=t@example.com',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      message,
      '--no-verify',
    );
  const projectHooks = (root = project) => join(root, '.codex', 'hooks.json');
  const globalHooks = () => join(home, '.codex', 'hooks.json');
  const read = (file: string) => JSON.parse(readFileSync(file, 'utf-8'));
  const userHook = { matcher: 'Bash', hooks: [{ type: 'command', command: 'team-lint-hook' }] };
  const sideFileGroup = { matcher: 'apply_patch|Bash', hooks: [sideFileHookObject('codex')] };
  /** What an earlier build wrote to a project's .codex/hooks.json. */
  const legacy = (extra: object[] = []) => ({
    hooks: {
      PreToolUse: [...extra, heavyCommandHookEntry('codex')],
      Stop: [{ hooks: [stopDispatchHookObject('codex')] }],
    },
  });
  const codex = async (mode: 'rewrite' | 'off' = 'rewrite') =>
    (
      await syncProjectHeavyCommandHooks(project, mode, {
        env,
        providers: ['codex'],
        userGlobal: true,
      })
    )[0];
  const inspectCodex = () =>
    inspectProjectHeavyCommandHooks(project, 'rewrite', { env, providers: ['codex'] })[0];

  beforeEach(() => {
    git(project, 'init', '-q');
    mkdirSync(join(home, '.codex'));
  });

  it('installs PreToolUse and Stop once in $CODEX_HOME/hooks.json, idempotently, beside user hooks', async () => {
    const codexHome = join(dir, 'codex-home');
    mkdirSync(codexHome);
    writeFileSync(
      join(codexHome, 'hooks.json'),
      JSON.stringify({ hooks: { PreToolUse: [userHook] } }),
    );
    const withHome = { ...env, CODEX_HOME: codexHome };
    const sync = async () =>
      (
        await syncProjectHeavyCommandHooks(project, 'rewrite', {
          env: withHome,
          providers: ['codex'],
          userGlobal: true,
        })
      )[0];
    expect((await sync())?.status).toBe('installed');
    expect((await sync())?.status).toBe('unchanged');
    const config = read(join(codexHome, 'hooks.json'));
    expect(config.hooks.PreToolUse).toEqual([
      userHook,
      heavyCommandHookEntry('codex'),
      sideFileGroup,
    ]);
    expect(config.hooks.Stop).toEqual([{ hooks: [stopDispatchHookObject('codex')] }]);
    expect(existsSync(globalHooks())).toBe(false);
    expect(existsSync(projectHooks())).toBe(false);
    // A duplicate copy collapses to one.
    config.hooks.PreToolUse.push(heavyCommandHookEntry('codex'));
    writeFileSync(join(codexHome, 'hooks.json'), JSON.stringify(config));
    expect((await sync())?.status).toBe('updated');
    expect(read(join(codexHome, 'hooks.json')).hooks.PreToolUse).toEqual([
      userHook,
      heavyCommandHookEntry('codex'),
      sideFileGroup,
    ]);
    const inspected = inspectProjectHeavyCommandHooks(project, 'rewrite', {
      env: withHome,
      providers: ['codex'],
    })[0];
    expect(inspected?.state).toBe('installed');
  });

  it('doctor reports global hooks from before the side-file hook, and only the fix adds it (T16578)', async () => {
    writeFileSync(globalHooks(), JSON.stringify(legacy()));
    expect(inspectCodex()?.state).toBe('outdated');
    await syncProjectHeavyCommandHooks(project, 'rewrite', { env, providers: ['codex'] });
    expect(read(globalHooks())).toEqual(legacy());
    await codex();
    expect(read(globalHooks()).hooks.PreToolUse).toEqual([
      heavyCommandHookEntry('codex'),
      sideFileGroup,
    ]);
    expect(inspectCodex()?.state).toBe('installed');
  });

  it('doctor reports a CLEO-written project file with the dry-run and fix commands; the fix deletes it and its exclude line', async () => {
    mkdirSync(join(project, '.codex'));
    writeFileSync(projectHooks(), JSON.stringify(legacy()));
    writeFileSync(
      join(project, '.git', 'info', 'exclude'),
      '# cleo-hook: keep a per-machine heavy-command hook file out of git (T13124)\n/.codex/hooks.json\n',
    );
    const flagged = inspectCodex();
    expect(flagged?.state).toBe('outdated');
    expect(flagged?.detail).toContain(projectHooks());
    expect(flagged?.remedy).toBe(
      'preview with: cleo doctor heavy-command-hook --dry-run, then run: cleo doctor heavy-command-hook --fix',
    );
    expect(planCodexProjectHookMigration(project)).toEqual([
      { path: projectHooks(), entries: 2, action: 'delete-file' },
    ]);
    // The plan is read-only.
    expect(existsSync(projectHooks())).toBe(true);
    expect((await codex())?.status).toBe('installed');
    expect(existsSync(projectHooks())).toBe(false);
    expect(readFileSync(join(project, '.git', 'info', 'exclude'), 'utf-8')).not.toContain(
      '.codex/hooks.json',
    );
    expect(inspectCodex()?.state).toBe('installed');
  });

  it("removes only CLEO's entries from a project file that also holds the user's", async () => {
    mkdirSync(join(project, '.codex'));
    writeFileSync(projectHooks(), JSON.stringify({ ...legacy([userHook]), model: 'x' }));
    expect(planCodexProjectHookMigration(project)[0]?.action).toBe('remove-entries');
    await codex();
    expect(read(projectHooks())).toEqual({ hooks: { PreToolUse: [userHook] }, model: 'x' });
  });

  it("a project file without CLEO's hooks is the user's: untouched, and Codex installs globally", async () => {
    mkdirSync(join(project, '.codex'));
    const body = `${JSON.stringify({ hooks: { PreToolUse: [userHook] } }, null, 2)}\n`;
    writeFileSync(projectHooks(), body);
    expect((await codex())?.status).toBe('installed');
    expect(readFileSync(projectHooks(), 'utf-8')).toBe(body);
    expect(inspectCodex()?.state).toBe('installed');
  });

  it('migrates the same file in every linked worktree of the repository', async () => {
    writeFileSync(join(project, 'README.md'), 'x\n');
    git(project, 'add', 'README.md');
    commit(project, 'init');
    const worktree = join(dir, 'wt');
    git(project, 'worktree', 'add', '-q', '-b', 'wt', worktree);
    mkdirSync(join(worktree, '.codex'));
    writeFileSync(projectHooks(worktree), JSON.stringify(legacy()));
    expect(planCodexProjectHookMigration(project).map((step) => step.path)).toEqual([
      projectHooks(worktree),
    ]);
    expect(inspectCodex()?.detail).toContain(projectHooks(worktree));
    await codex();
    expect(existsSync(projectHooks(worktree))).toBe(false);
    expect(planCodexProjectHookMigration(project)).toEqual([]);
  });

  it("a tracked project file holding CLEO's hooks is the team's: left untouched, reported with the team remedy", async () => {
    mkdirSync(join(project, '.codex'));
    writeFileSync(projectHooks(), JSON.stringify(legacy()));
    git(project, 'add', '-f', '.codex/hooks.json');
    commit(project, 'team adopted the hook');
    const committed = readFileSync(projectHooks(), 'utf-8');
    const outcome = await codex();
    expect(outcome?.status).toBe('needs-consent');
    expect(outcome?.reason).toMatch(/is tracked by git and still holds CLEO's Codex hooks/);
    expect(outcome?.remedy).toMatch(/in a team change/);
    expect(readFileSync(projectHooks(), 'utf-8')).toBe(committed);
    // The global install still happened.
    expect(read(globalHooks()).hooks.PreToolUse).toEqual([
      heavyCommandHookEntry('codex'),
      sideFileGroup,
    ]);
    const inspected = inspectCodex();
    expect(inspected?.state).toBe('outdated');
    expect(inspected?.remedy).toMatch(/in a team change/);
    expect(git(project, 'status', '--porcelain', '--', '.codex/hooks.json')).toBe('');
  });

  it('init and upgrade never write the user-global file (T13409): needs-consent, and project hooks stay until it holds them', async () => {
    mkdirSync(join(project, '.codex'));
    writeFileSync(projectHooks(), JSON.stringify(legacy()));
    const before = readFileSync(projectHooks(), 'utf-8');
    const sync = async () =>
      (await syncProjectHeavyCommandHooks(project, 'rewrite', { env, providers: ['codex'] }))[0];
    const waiting = await sync();
    expect(waiting?.status).toBe('needs-consent');
    expect(waiting?.reason).toMatch(
      /hooks are missing from the user-global .* never write \(T13409\)/,
    );
    expect(waiting?.remedy).toBe(
      'preview with: cleo doctor heavy-command-hook --dry-run, then run: cleo doctor heavy-command-hook --fix',
    );
    expect(existsSync(globalHooks())).toBe(false);
    expect(readFileSync(projectHooks(), 'utf-8')).toBe(before);
    // Without a project copy, doctor reports the global hooks missing with the same remedy.
    rmSync(projectHooks());
    const missing = inspectCodex();
    expect(missing?.state).toBe('missing');
    expect(missing?.detail).toContain(globalHooks());
    expect(missing?.remedy).toBe(waiting?.remedy);
    writeFileSync(projectHooks(), before);
    // Once the owner's fix has installed the global hooks, a later upgrade only
    // migrates what is left in the project.
    await codex();
    writeFileSync(projectHooks(), before);
    const globalBefore = readFileSync(globalHooks(), 'utf-8');
    expect((await sync())?.status).toBe('updated');
    expect(existsSync(projectHooks())).toBe(false);
    expect(readFileSync(globalHooks(), 'utf-8')).toBe(globalBefore);
    expect((await sync())?.status).toBe('unchanged');
  });

  it('init and upgrade report a CODEX_HOME that is not a directory as blocked, writing nothing', async () => {
    const notDir = join(dir, 'codex-home-file');
    writeFileSync(notDir, '');
    const outcome = (
      await syncProjectHeavyCommandHooks(project, 'rewrite', {
        env: { ...env, CODEX_HOME: notDir },
        providers: ['codex'],
      })
    )[0];
    expect(outcome?.status).toBe('blocked');
    expect(outcome?.remedy).toMatch(/remove or rename/);
    expect(readFileSync(notDir, 'utf-8')).toBe('');
  });

  it('mode off still migrates a project file and leaves the user-global hooks', async () => {
    await codex();
    mkdirSync(join(project, '.codex'));
    writeFileSync(projectHooks(), JSON.stringify(legacy()));
    expect((await codex('off'))?.status).toBe('removed');
    expect(existsSync(projectHooks())).toBe(false);
    expect(existsSync(globalHooks())).toBe(true);
    expect(
      inspectProjectHeavyCommandHooks(project, 'off', { env, providers: ['codex'] })[0]?.state,
    ).toBe('disabled');
  });
});
