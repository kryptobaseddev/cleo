/**
 * The pre-compact hook script, run by bash against a stub `cleo` (T16411).
 *
 * The stub records its arguments, so this proves what the hook asks for and what it does with
 * each answer. That the note reaches the briefing of the right session is proven with the real
 * CLI in `packages/cleo/src/cli/__tests__/session-end-snapshot-cli.test.ts`.
 *
 * @task T16411
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type HookTemplateProviderId,
  installProviderHookTemplates,
} from '../hook-template-installer.js';

const SHIMS: readonly (readonly [HookTemplateProviderId, string])[] = [
  ['claude-code', 'precompact-safestop.sh'],
  ['cursor', 'precompact.sh'],
  ['gemini-cli', 'precompact.sh'],
  ['opencode', 'precompact.sh'],
];

describe.skipIf(process.platform === 'win32')('pre-compact hook (T16411)', () => {
  let root: string;
  let project: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cleo-precompact-'));
    project = join(root, 'project');
    mkdirSync(join(project, '.cleo'), { recursive: true });
    mkdirSync(join(root, 'home', 'bin'), { recursive: true });
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /** Run a provider's installed shim; the stub `cleo safestop` exits with `exit`. */
  function run(
    exit: number,
    input = '{"session_id":"c-1","trigger":"auto"}',
    [provider, shim]: (typeof SHIMS)[number] = SHIMS[0]!,
    cwd = project,
  ) {
    const calls = join(root, 'calls');
    const home = join(root, 'home');
    writeFileSync(
      join(home, 'bin', 'cleo'),
      `#!/bin/sh\necho "$*" >>'${calls}'\necho STUB-ANSWER\n[ "$1" = safestop ] && exit ${exit}\nexit 0\n`,
      { mode: 0o755 },
    );
    const targetDir = join(root, 'hooks', provider);
    installProviderHookTemplates({ provider, targetDir });
    const ran = spawnSync('bash', [join(targetDir, shim)], {
      cwd,
      env: { PATH: process.env.PATH, HOME: home, CLEO_HOME: home },
      input,
      encoding: 'utf-8',
      timeout: 20_000,
    });
    return { ...ran, calls: existsSync(calls) ? readFileSync(calls, 'utf-8') : '' };
  }

  it.each(SHIMS)('%s: leaves a note and never asks to end the session', (...shim) => {
    const ran = run(0, undefined, shim);
    expect(ran.status).toBe(0);
    expect(ran.calls).toMatch(/^safestop .*--no-session-end --handoff The context was compacted/);
    expect(ran.calls).toContain('memory precompact-flush');
    expect(ran.stdout).toContain('stays open');
    expect(ran.stdout).not.toContain('STUB-ANSWER');
  });

  it.each([24, 31])('is silent when the caller has no session (exit %i)', (exit) => {
    const ran = run(exit);
    expect(ran).toMatchObject({ status: 0, stdout: '', stderr: '' });
    expect(ran.calls).not.toContain('precompact-flush');
  });

  it('says that the note was not stored on any other failure, and still exits 0', () => {
    const ran = run(1);
    expect(ran).toMatchObject({ status: 0, stdout: '' });
    expect(ran.stderr).toContain('not noted (exit 1): STUB-ANSWER');
  });

  it('does nothing for a subagent, which shares the session id of its parent', () => {
    const ran = run(0, '{"session_id":"c-1","agent_id":"a-1","trigger":"auto"}');
    expect(ran).toMatchObject({ status: 0, stdout: '', stderr: '', calls: '' });
  });

  it('does nothing outside a project, also below a home folder that holds .cleo', () => {
    const elsewhere = join(root, 'home', 'notes');
    mkdirSync(elsewhere);
    mkdirSync(join(root, 'home', '.cleo'));
    expect(run(0, undefined, undefined, elsewhere)).toMatchObject({
      status: 0,
      stdout: '',
      stderr: '',
      calls: '',
    });
  });
});
