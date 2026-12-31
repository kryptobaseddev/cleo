/**
 * A project that keeps `.cleo/` out of Git by its own rule keeps that rule (T16780).
 *
 * `cleo init`, `cleo upgrade` and `cleo doctor --fix` run end to end on a real repository.
 * Global state (CLEO home, XDG, harness homes) is isolated per run.
 *
 * @task T16780
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoveryEnv } from '../git/work-tree.js';
import { initProject } from '../init.js';
import { sessionStart } from '../session/engine-ops.js';
import { SESSION_ENV_KEY_PRECEDENCE } from '../sessions/session-id.js';
import { TERMINAL_KEY_SOURCES } from '../sessions/terminal-identity.js';
import { coreDoctorReport, runDoctorFixes } from '../system/health.js';
import { runUpgrade } from '../upgrade.js';

let isolatedRoot: string;
let project: string;
let origCwd: string;

/** Run git in the project with no ambient repo variables; hooks bypassed (a clone's history). */
function git(...args: string[]): void {
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: project,
    env: discoveryEnv(),
    stdio: 'ignore',
  });
}

beforeEach(() => {
  isolatedRoot = mkdtempSync(join(tmpdir(), 'cleo-t16780-'));
  const home = join(isolatedRoot, 'home');
  const roots: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    CLEO_HOME: join(isolatedRoot, 'cleo'),
    XDG_DATA_HOME: join(isolatedRoot, 'data-home'),
    XDG_CONFIG_HOME: join(isolatedRoot, 'config-home'),
    XDG_CACHE_HOME: join(isolatedRoot, 'cache-home'),
    AGENTS_HOME: join(isolatedRoot, 'agents'),
  };
  for (const [name, dir] of Object.entries(roots)) {
    mkdirSync(dir, { recursive: true });
    vi.stubEnv(name, dir);
  }
  for (const name of [
    'CLEO_ROOT',
    'CLEO_DIR',
    'CLAUDE_HOME',
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
    'HERMES_HOME',
    'PI_CODING_AGENT_DIR',
    'PI_HOME',
    ...SESSION_ENV_KEY_PRECEDENCE,
    ...TERMINAL_KEY_SOURCES.flatMap((s) =>
      s.qualifierEnvVar ? [s.envVar, s.qualifierEnvVar] : [s.envVar],
    ),
  ]) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv('TERM_SESSION_ID', 'w0t0p0:T16780');

  project = join(isolatedRoot, 'project');
  mkdirSync(project, { recursive: true });
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  origCwd = process.cwd();
  process.chdir(project);
});

afterEach(async () => {
  process.chdir(origCwd);
  vi.unstubAllEnvs();
  try {
    const { closeAllDatabases } = await import('../store/sqlite.js');
    await closeAllDatabases();
  } catch {
    /* ignore */
  }
  rmSync(isolatedRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** What `git status` shows of `.cleo/`, one path per untracked file. */
function visible(): string[] {
  return execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: project,
    env: discoveryEnv(),
    encoding: 'utf-8',
  })
    .split('\n')
    .filter((line) => line.includes('.cleo/'));
}

const OPTION = 'cleo upgrade --track-cleo-files';

describe('T16780: a project that ignores .cleo/ itself', () => {
  it.each([
    '.cleo/',
    '/.cleo/*',
  ])('keeps %s through init, upgrade and doctor --fix, and commits', async (rule) => {
    const own = `node_modules/\n${rule}\n# mine\n`;
    const kept = (): void => {
      expect(readFileSync(join(project, '.gitignore'), 'utf-8')).toBe(own);
      expect(visible()).toEqual([]);
    };
    writeFileSync(join(project, '.gitignore'), own);

    const init = await initProject({ name: 't16780' });
    kept();
    expect(existsSync(join(project, '.cleo', 'project-id'))).toBe(true);
    const said = init.warnings.filter((w) => w.includes(OPTION));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('.cleo/project-id');

    const upgrade = await runUpgrade({ cwd: project });
    kept();
    expect(upgrade.actions.filter((a) => a.details.includes(OPTION))).toHaveLength(1);

    await runDoctorFixes(project);
    kept();
    const { checks } = await coreDoctorReport(project);
    expect(checks.filter((c) => c.message.includes(OPTION))).toHaveLength(1);
    for (const id of [
      'root_gitignore',
      'cleo_gitignore',
      'vital_files_tracked',
      'core_files_not_ignored',
    ])
      expect(checks.find((c) => c.check === id)?.status, id).toBe('ok');

    // Through CLEO's own hooks, without --no-verify.
    expect(existsSync(join(project, '.git', 'hooks', 'pre-commit'))).toBe(true);
    writeFileSync(join(project, 'work.txt'), 'work\n');
    const run = (...args: string[]) =>
      execFileSync('git', args, { cwd: project, env: discoveryEnv(), stdio: 'pipe' });
    run('add', 'work.txt');
    run('commit', '-q', '-m', 'feat: T001 work');
    kept();
  }, 180_000);

  it.each([
    ['names only the identity file', ['.cleo/project-id']],
    ['is taken back by a later line', ['.cleo/', '!/.cleo/']],
    ['is taken back for the store', ['/.cleo/*', '!/.cleo/cleo.db']],
  ])(
    'covers the store when the rule of the project %s',
    async (_, rules) => {
      const own = `${rules.join('\n')}\n`;
      writeFileSync(join(project, '.gitignore'), own);
      const init = await initProject({ name: 't16780' });
      expect(readFileSync(join(project, '.gitignore'), 'utf-8')).toBe(own);
      expect(existsSync(join(project, '.cleo', '.gitignore'))).toBe(true);
      expect(visible().join('\n')).not.toContain('.db');
      expect(init.warnings.join('\n')).not.toContain('keeps .cleo/ out of git');
      // Without that file the next session start covers it again.
      rmSync(join(project, '.cleo', '.gitignore'));
      const started = await sessionStart(project, { scope: 'global', name: 't16780' });
      expect(started.data?.storeSafetyWarnings?.join('\n')).toContain('.cleo/.gitignore');
      expect(visible().join('\n')).not.toContain('.db');
    },
    120_000,
  );

  it('never keeps silent about a store that stays uncovered', async () => {
    await initProject({ name: 't16780' });
    const file = join(project, '.cleo', '.gitignore');
    writeFileSync(file, `${readFileSync(file, 'utf-8')}!cleo.db\n`);
    const started = await sessionStart(project, { scope: 'global', name: 't16780' });
    expect(started.data?.storeSafetyWarnings?.join('\n')).toContain('.cleo/cleo.db');
    const upgrade = await runUpgrade({ cwd: project });
    expect(upgrade.summary?.warnings.join('\n')).toContain('.cleo/cleo.db');
    const { checks } = await coreDoctorReport(project);
    expect(checks.find((c) => c.check === 'cleo_gitignore')).toMatchObject({ status: 'warning' });
  }, 120_000);

  it('names the files that .cleo/.gitignore of an earlier upgrade still shows under /.cleo/*', async () => {
    await initProject({ name: 't16780' });
    const template = readFileSync(join(project, '.cleo', '.gitignore'), 'utf-8');
    writeFileSync(join(project, '.gitignore'), '/.cleo/*\n');
    const upgrade = await runUpgrade({ cwd: project });
    const said = upgrade.actions.filter((a) => a.action === 'root_gitignore');
    expect(said).toHaveLength(1);
    expect(said[0]?.details).toContain('.cleo/project-id');
    expect(said[0]?.details).toContain('`/.cleo/`');
    expect(said[0]?.details).not.toContain('keeps .cleo/ out of git');
    const { checks } = await coreDoctorReport(project);
    expect(checks.find((c) => c.check === 'root_gitignore')).toMatchObject({ status: 'warning' });
    // Neither file was changed, and the advice holds.
    expect(readFileSync(join(project, '.gitignore'), 'utf-8')).toBe('/.cleo/*\n');
    expect(readFileSync(join(project, '.cleo', '.gitignore'), 'utf-8')).toBe(template);
    expect(visible()).not.toEqual([]);
    writeFileSync(join(project, '.gitignore'), '/.cleo/\n');
    expect(visible()).toEqual([]);
  }, 180_000);

  it('reports an error of --track-cleo-files, and a rule it cannot remove', async () => {
    writeFileSync(join(project, '.git', 'info', 'exclude'), '.cleo/\n');
    await initProject({ name: 't16780' });
    const elsewhere = await runUpgrade({ cwd: project, trackCleoFiles: true });
    const kept = elsewhere.actions.find((a) => a.action === 'root_gitignore_cleanup');
    expect(kept).toMatchObject({ status: 'error' });
    expect(kept?.details).toContain('info/exclude');
    expect(elsewhere.success).toBe(false);
  }, 120_000);

  it('tracks the CLEO files only when asked, and never the store', async () => {
    writeFileSync(join(project, '.gitignore'), 'node_modules/\n.cleo/\n');
    await initProject({ name: 't16780' });
    const upgrade = await runUpgrade({ cwd: project, trackCleoFiles: true });
    expect(readFileSync(join(project, '.gitignore'), 'utf-8')).toBe('node_modules/\n');
    expect(upgrade.fileChanges.some((c) => c.path.endsWith('.gitignore') && c.backupPath)).toBe(
      true,
    );
    const shown = visible().join('\n');
    expect(shown).toContain('.cleo/project-id');
    expect(shown).not.toContain('.db');
  }, 120_000);

  it('upgrade writes nothing under .github unless asked', async () => {
    await initProject({ name: 't16780' });
    rmSync(join(project, '.github'), { recursive: true, force: true });
    await runUpgrade({ cwd: project });
    expect(existsSync(join(project, '.github'))).toBe(false);
    await runUpgrade({ cwd: project, githubTemplates: true });
    expect(existsSync(join(project, '.github', 'ISSUE_TEMPLATE'))).toBe(true);
  }, 120_000);

  it('covers a store that no rule covers at the next session start, and says so', async () => {
    await initProject({ name: 't16780' });
    rmSync(join(project, '.cleo', '.gitignore'));
    expect(visible().join('\n')).toContain('.cleo/cleo.db');
    const started = await sessionStart(project, { scope: 'global', name: 't16780' });
    expect(started.data?.storeSafetyWarnings?.join('\n')).toContain('.cleo/.gitignore');
    expect(visible().join('\n')).not.toContain('.db');
  }, 120_000);

  it('writes no .cleo/.gitignore at a session start when the project ignores .cleo/ itself', async () => {
    writeFileSync(join(project, '.gitignore'), '.cleo/\n');
    await initProject({ name: 't16780' });
    const started = await sessionStart(project, { scope: 'global', name: 't16780' });
    expect(started.success).toBe(true);
    expect(started.data?.storeSafetyWarnings).toBeUndefined();
    expect(existsSync(join(project, '.cleo', '.gitignore'))).toBe(false);
  }, 120_000);
});
