/**
 * CLEO edits Codex hook files surgically (T14999 review): user text stays
 * byte-identical, and no user hook moves. Codex keys hook trust by
 * `<hooks.json path>:<event>:<group>:<handler>`, so moving a user's group
 * would make Codex ask them to trust their own hooks again.
 *
 * @task T14999
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HeavyHookSharedConfigError,
  heavyCommandHookEntry,
  migrateProjectCodexHooks,
  planCodexGlobalHooks,
  planCodexProjectHookMigration,
  sideFileHookObject,
  stopDispatchHookObject,
  syncCodexGlobalHooks,
  syncCodexHeavyCommandHook,
} from '../heavy-command-hook-install.js';

let dir: string;
let project: string;
let codexHome: string;
let env: Record<string, string>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-codex-order-'));
  project = join(dir, 'project');
  codexHome = join(dir, 'codex-home');
  mkdirSync(join(project, '.codex'), { recursive: true });
  mkdirSync(codexHome);
  env = { HOME: join(dir, 'home'), CODEX_HOME: codexHome };
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A user's groups, in their own formatting. */
const USER_PRE =
  '{ "matcher": "Bash",   "hooks": [ { "type": "command", "command": "team-lint" } ] }';
const USER_STOP = '{"hooks":[{"type":"command","command":"say done"}]}';
const cleoPre = () => JSON.stringify(heavyCommandHookEntry('codex'));
const sideFileGroup = () => ({
  matcher: 'apply_patch|Bash',
  hooks: [sideFileHookObject('codex')],
});
const cleoSide = () => JSON.stringify(sideFileGroup());
const cleoStop = () => JSON.stringify({ hooks: [stopDispatchHookObject('codex')] });

/** A hooks file in a user's own layout: four-space indents, an extra top-level key. */
function userFile(pre: readonly string[], stop: readonly string[]): string {
  const list = (groups: readonly string[]) => groups.map((g) => `            ${g}`).join(',\n');
  return `{\n    "model": "x",\n    "hooks": {\n        "PreToolUse": [\n${list(pre)}\n        ],\n        "Stop": [\n${list(stop)}\n        ]\n    }\n}\n`;
}
const globalFile = () => join(codexHome, 'hooks.json');
const projectFile = () => join(project, '.codex', 'hooks.json');
const read = (file: string) => readFileSync(file, 'utf-8');
const groups = (file: string, event: string): unknown[] => JSON.parse(read(file)).hooks[event];
/** Everything up to and including the end of `text` is byte-identical. */
const prefixThrough = (raw: string, text: string) => raw.slice(0, raw.indexOf(text) + text.length);

describe("the user-global hooks.json keeps the user's bytes and indexes", () => {
  it('appends CLEO groups after the user groups without reformatting them', async () => {
    const before = userFile([USER_PRE], [USER_STOP]);
    writeFileSync(globalFile(), before);
    expect(await syncCodexGlobalHooks(env)).toBe('installed');
    const after = read(globalFile());
    expect(after.startsWith(prefixThrough(before, USER_PRE))).toBe(true);
    expect(after).toContain(USER_STOP);
    expect(after).toContain('\n    "model": "x",\n');
    expect(groups(globalFile(), 'PreToolUse')[0]).toStrictEqual(JSON.parse(USER_PRE));
    expect(groups(globalFile(), 'PreToolUse').slice(1)).toStrictEqual([
      heavyCommandHookEntry('codex'),
      sideFileGroup(),
    ]);
    expect(groups(globalFile(), 'Stop')[0]).toStrictEqual(JSON.parse(USER_STOP));
    expect(groups(globalFile(), 'Stop')[1]).toStrictEqual({
      hooks: [stopDispatchHookObject('codex')],
    });
    // Idempotent: a second sync writes nothing.
    expect(await syncCodexGlobalHooks(env)).toBe('unchanged');
    expect(read(globalFile())).toBe(after);
  });

  it('refreshes a stale CLEO group in place, leaving the user group after it at its index', async () => {
    const stale = JSON.stringify({
      matcher: 'Bash',
      hooks: [{ ...stopless(heavyCommandHookEntry('codex')), timeout: 5 }],
    });
    const before = userFile([stale, USER_PRE, cleoSide()], [USER_STOP, cleoStop()]);
    writeFileSync(globalFile(), before);
    expect(await syncCodexGlobalHooks(env)).toBe('updated');
    const after = read(globalFile());
    expect(after).toContain(USER_PRE);
    expect(after).toContain(USER_STOP);
    const pre = groups(globalFile(), 'PreToolUse');
    expect(pre).toHaveLength(3);
    expect(pre[0]).toStrictEqual(heavyCommandHookEntry('codex'));
    expect(pre[1]).toStrictEqual(JSON.parse(USER_PRE));
  });

  it('removes a duplicate CLEO group only when no user group follows it', async () => {
    writeFileSync(
      globalFile(),
      userFile([cleoPre(), USER_PRE, cleoSide(), cleoPre()], [USER_STOP, cleoStop()]),
    );
    expect(await syncCodexGlobalHooks(env)).toBe('updated');
    expect(groups(globalFile(), 'PreToolUse')).toHaveLength(3);
    expect(groups(globalFile(), 'PreToolUse')[1]).toStrictEqual(JSON.parse(USER_PRE));

    const held = userFile([cleoPre(), cleoPre(), USER_PRE, cleoSide()], [USER_STOP, cleoStop()]);
    writeFileSync(globalFile(), held);
    expect(await syncCodexGlobalHooks(env)).toBe('unchanged');
    expect(read(globalFile())).toBe(held);
    expect(await planCodexGlobalHooks(env)).toStrictEqual({
      path: globalFile(),
      action: 'unchanged',
      held: 1,
    });
  });

  it('adds the side-file group to a file that has only the older hooks (T16578)', async () => {
    writeFileSync(globalFile(), userFile([USER_PRE, cleoPre(), cleoPre()], [cleoStop()]));
    expect(await syncCodexGlobalHooks(env)).toBe('installed');
    expect(groups(globalFile(), 'PreToolUse')).toStrictEqual([
      JSON.parse(USER_PRE),
      heavyCommandHookEntry('codex'),
      sideFileGroup(),
    ]);
    expect(await syncCodexGlobalHooks(env)).toBe('unchanged');
  });

  it('the dry-run plan names the global write before it happens', async () => {
    expect(await planCodexGlobalHooks(env)).toStrictEqual({
      path: globalFile(),
      action: 'install',
      held: 0,
    });
    await syncCodexGlobalHooks(env);
    expect((await planCodexGlobalHooks(env)).action).toBe('unchanged');
    writeFileSync(
      globalFile(),
      userFile([cleoPre().replace('"timeout":20', '"timeout":5'), cleoSide()], [cleoStop()]),
    );
    expect((await planCodexGlobalHooks(env)).action).toBe('update');
  });
});

describe("migrating a project hooks.json keeps the user's bytes and indexes", () => {
  it('removes CLEO groups that trail the user groups, leaving the user text byte-identical', async () => {
    const before = userFile([USER_PRE, cleoPre()], [USER_STOP, cleoStop()]);
    writeFileSync(projectFile(), before);
    expect(planCodexProjectHookMigration(project).map((step) => step.action)).toStrictEqual([
      'remove-entries',
    ]);
    await migrateProjectCodexHooks(project);
    const after = read(projectFile());
    expect(after.startsWith(prefixThrough(before, USER_PRE))).toBe(true);
    expect(after).toContain(USER_STOP);
    expect(groups(projectFile(), 'PreToolUse')).toStrictEqual([JSON.parse(USER_PRE)]);
    expect(groups(projectFile(), 'Stop')).toStrictEqual([JSON.parse(USER_STOP)]);
  });

  it('leaves a file whose CLEO group sits before a user group, and says why', async () => {
    const before = userFile([cleoPre(), USER_PRE], [USER_STOP]);
    writeFileSync(projectFile(), before);
    expect(planCodexProjectHookMigration(project).map((step) => step.action)).toStrictEqual([
      'keep-user-order',
    ]);
    await migrateProjectCodexHooks(project);
    expect(read(projectFile())).toBe(before);
    await syncCodexGlobalHooks(env);
    const error = await syncCodexHeavyCommandHook(project, 'rewrite', env).catch(
      (err: Error) => err,
    );
    expect(error).toBeInstanceOf(HeavyHookSharedConfigError);
    expect(error instanceof HeavyHookSharedConfigError ? error.remedy : '').toMatch(
      /by hand.*trust them again/,
    );
    expect(read(projectFile())).toBe(before);
  });
});

describe('syncCodexHeavyCommandHook writes the user-global file only when asked', () => {
  it('defaults to project-only work, and keeps project hooks while the global file lacks them', async () => {
    const before = JSON.stringify({ hooks: { PreToolUse: [heavyCommandHookEntry('codex')] } });
    writeFileSync(projectFile(), before);
    expect(await syncCodexHeavyCommandHook(project, 'rewrite', env)).toBe('unchanged');
    expect(() => read(globalFile())).toThrow();
    expect(read(projectFile())).toBe(before);
    expect(await syncCodexHeavyCommandHook(project, 'rewrite', env, true)).toBe('installed');
    expect(() => read(projectFile())).toThrow();
  });
});

/** A hook group's single hook object. */
function stopless(entry: Record<string, unknown>): Record<string, unknown> {
  const hooks = entry.hooks;
  const first = Array.isArray(hooks) ? hooks[0] : undefined;
  return typeof first === 'object' && first !== null && !Array.isArray(first)
    ? Object.fromEntries(Object.entries(first))
    : {};
}
