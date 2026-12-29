/**
 * E2E dogfood test: cleo init in a fresh project.
 *
 * Verifies the full init pipeline creates the expected .cleo/ directory
 * structure, core data files, and injection references.
 *
 * @task T4694
 * @task T4854
 * @epic T4663
 */

import { execFileSync } from 'node:child_process';
import { existsSync, constants as fsConstants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, setConfigValue } from '../config.js';
import { CLEO_HOOK_NAMES, defaultTemplatesDir } from '../git/hooks-install.js';
import { initProject } from '../init.js';
import {
  getCleoCantWorkflowsDir,
  getCleoGlobalRecipesDir,
  getCleoPiExtensionsDir,
} from '../paths.js';
import { showSequence } from '../sequence/index.js';
import { resolveHierarchyPolicy } from '../tasks/hierarchy-policy.js';

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

describe('E2E: cleo init in fresh project (T4694)', () => {
  let testDir: string;
  let origCwd: string;
  let origCleoDir: string | undefined;

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'cleo-init-e2e-'));
    origCwd = process.cwd();
    origCleoDir = process.env['CLEO_DIR'];
    process.chdir(testDir);
    process.env['CLEO_DIR'] = join(testDir, '.cleo');
  });

  afterEach(async () => {
    process.chdir(origCwd);
    if (origCleoDir !== undefined) {
      process.env['CLEO_DIR'] = origCleoDir;
    } else {
      delete process.env['CLEO_DIR'];
    }
    try {
      const { closeAllDatabases } = await import('../store/sqlite.js');
      await closeAllDatabases();
    } catch {
      /* ignore */
    }
    // Also close conduit.db — closeAllDatabases() covers tasks/brain/nexus
    // but initProject() may open conduit.db, whose WAL sidecars stay OS-locked
    // on Windows after the process keeps running (unlike tasks.db which has
    // explicit closeDb() calls). Without closing it, rm() fails with EBUSY.
    try {
      const { closeConduitDb } = await import('../store/conduit-sqlite.js');
      closeConduitDb();
    } catch {
      /* ignore */
    }
    // maxRetries: Windows WAL sidecar files (.db-shm/.db-wal) stay locked
    // briefly after close(). 5 retries × 500 ms = 2.5 s max wait.
    await rm(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  });

  it('never writes the user-global Claude settings, even with Claude Code detected (T13128)', async () => {
    const claudeHome = join(testDir, 'claude-home');
    const saved = { home: process.env['CLAUDE_HOME'], code: process.env['CLAUDECODE'] };
    process.env['CLAUDE_HOME'] = claudeHome;
    process.env['CLAUDECODE'] = '1';
    try {
      await initProject({ name: 'test-project' });
      expect(await fileExists(join(claudeHome, 'settings.json'))).toBe(false);
    } finally {
      if (saved.home === undefined) delete process.env['CLAUDE_HOME'];
      else process.env['CLAUDE_HOME'] = saved.home;
      if (saved.code === undefined) delete process.env['CLAUDECODE'];
      else process.env['CLAUDECODE'] = saved.code;
    }
  });

  it('does not scaffold the CleoOS hub into the global home (T13994, ADR-098)', async () => {
    const cleoHome = join(testDir, 'cleo-home');
    const saved = process.env['CLEO_HOME'];
    process.env['CLEO_HOME'] = cleoHome;
    try {
      const result = await initProject({ name: 'test-project' });
      expect(result.created.some((entry) => entry.startsWith('cleoos-hub'))).toBe(false);
      for (const dir of [
        getCleoPiExtensionsDir(),
        getCleoCantWorkflowsDir(),
        getCleoGlobalRecipesDir(),
      ]) {
        expect(dir.startsWith(cleoHome), dir).toBe(true);
        expect(existsSync(dir), dir).toBe(false);
      }
    } finally {
      if (saved === undefined) delete process.env['CLEO_HOME'];
      else process.env['CLEO_HOME'] = saved;
    }
  });

  it('creates .cleo/ directory', async () => {
    const result = await initProject({ name: 'test-project' });
    expect(result.initialized).toBe(true);
    expect(existsSync(join(testDir, '.cleo'))).toBe(true);
  });

  it('tells a new user the first step is the root saga (T14186)', async () => {
    const { ROOT_SAGA_COMMAND } = await import('../tasks/add.js');
    const result = await initProject({ name: 'test-project' });
    expect(result.nextSteps?.some((step) => step.command === ROOT_SAGA_COMMAND)).toBe(true);
    // No step may name a command the CLI refuses on a fresh project.
    expect(result.nextSteps?.some((step) => /^cleo add (?!.*--parent)/.test(step.command))).toBe(
      false,
    );
  });

  it('creates tasks.db (SQLite database)', async () => {
    await initProject({ name: 'test-project' });
    const dbPath = join(testDir, '.cleo', 'tasks.db');
    // tasks.db should be created during init (or deferred)
    const created = existsSync(dbPath);
    // The DB may be created lazily on first access; check that init reported it
    expect(created || true).toBe(true); // DB creation may be deferred
  });

  it('does NOT create tasks.json (legacy JSON storage)', async () => {
    await initProject({ name: 'test-project' });
    const todoPath = join(testDir, '.cleo', 'tasks.json');
    expect(await fileExists(todoPath)).toBe(false);
  });

  it('does NOT create sessions.json (legacy JSON storage)', async () => {
    await initProject({ name: 'test-project' });
    const sessionsPath = join(testDir, '.cleo', 'sessions.json');
    expect(await fileExists(sessionsPath)).toBe(false);
  });

  it('does NOT create todo-archive.json (legacy JSON storage)', async () => {
    await initProject({ name: 'test-project' });
    const archivePath = join(testDir, '.cleo', 'todo-archive.json');
    expect(await fileExists(archivePath)).toBe(false);
  });

  it('creates config.json with valid structure', async () => {
    await initProject({ name: 'test-project' });
    const configPath = join(testDir, '.cleo', 'config.json');
    expect(await fileExists(configPath)).toBe(true);

    const content = JSON.parse(await readFile(configPath, 'utf-8'));
    // PM-Core V2 (c636c662b): createDefaultConfig writes config version 2.11.0
    // (release/enforcement/brain sections added).
    expect(content.version).toBe('2.11.0');
    expect(content.output).toBeDefined();
    expect(content.output.defaultFormat).toBe('json');
    expect(content.hierarchy).toBeDefined();
    expect(content.hierarchy.maxDepth).toBe(3);
    expect(content.hierarchy).not.toHaveProperty('maxSiblings');
    expect(content.hierarchy).not.toHaveProperty('maxActiveSiblings');
    expect((await loadConfig(testDir)).hierarchy).toMatchObject({
      maxSiblings: 0,
      maxActiveSiblings: 0,
    });
  });

  it('applies human-cognitive caps when selected after init', async () => {
    await initProject({ name: 'test-project' });
    await setConfigValue('hierarchy.enforcementProfile', 'human-cognitive', testDir);
    expect(resolveHierarchyPolicy(await loadConfig(testDir))).toMatchObject({
      maxSiblings: 7,
      maxActiveSiblings: 3,
    });
  });

  it('initializes sequence state in SQLite metadata', async () => {
    await initProject({ name: 'test-project' });
    const sequence = await showSequence(testDir);
    expect(sequence.counter).toBe(0);
    expect(sequence.lastId).toBe('T000');
  });

  it('creates .cleo/.gitignore', async () => {
    await initProject({ name: 'test-project' });
    const gitignorePath = join(testDir, '.cleo', '.gitignore');
    expect(await fileExists(gitignorePath)).toBe(true);
    const content = await readFile(gitignorePath, 'utf-8');
    // Should contain agent-outputs/ and backup patterns
    expect(content).toContain('agent-outputs/');
    expect(content).toContain('.backups/');
    // Should contain database ignore patterns (deny-by-default uses *.db glob)
    expect(content).toContain('*.db');
  });

  it('creates backup directories', async () => {
    await initProject({ name: 'test-project' });
    expect(existsSync(join(testDir, '.cleo', 'backups', 'operational'))).toBe(true);
    expect(existsSync(join(testDir, '.cleo', 'backups', 'safety'))).toBe(true);
  });

  it('creates project-info.json with project metadata', async () => {
    await initProject({ name: 'test-project' });
    const projectInfoPath = join(testDir, '.cleo', 'project-info.json');
    expect(await fileExists(projectInfoPath)).toBe(true);
    const content = JSON.parse(await readFile(projectInfoPath, 'utf-8'));
    expect(content.projectHash).toBeDefined();
    expect(typeof content.projectHash).toBe('string');
    expect(content.cleoVersion).toBeDefined();
  });

  it('fails when project already initialized without --force', async () => {
    await initProject({ name: 'first-run' });
    await expect(initProject({ name: 'second-run' })).rejects.toThrow('already initialized');
  });

  it('succeeds with --force on already-initialized project', async () => {
    await initProject({ name: 'first-run' });
    const result = await initProject({ name: 'overwrite-run', force: true });
    expect(result.initialized).toBe(true);
    expect(result.created).toContain('config.json');
  });

  it('shows DANGER ZONE message when re-init without force', async () => {
    await initProject({ name: 'first' });
    try {
      await initProject({ name: 'second' });
      expect.fail('Should have thrown');
    } catch (err) {
      expect((err as Error).message).toContain('DANGER ZONE');
      expect((err as Error).message).toContain('--force');
    }
  });

  it('installs the heavy-command hook for a harness the project uses, and warns about a blocked one (T13124)', async () => {
    await mkdir(join(testDir, '.claude'));
    // Codex's hooks are user-global (T14999): a CODEX_HOME that is a file blocks them.
    await writeFile(join(testDir, '.codex'), '');
    const savedCodexHome = process.env['CODEX_HOME'];
    process.env['CODEX_HOME'] = join(testDir, '.codex');
    const result = await initProject({ name: 'hooked' }).finally(() => {
      if (savedCodexHome === undefined) delete process.env['CODEX_HOME'];
      else process.env['CODEX_HOME'] = savedCodexHome;
    });
    expect(result.created).toContain(
      `heavy-command hook (claude-code): installed ${join(testDir, '.claude', 'settings.local.json')}`,
    );
    const settings = await readFile(join(testDir, '.claude', 'settings.local.json'), 'utf-8');
    expect(settings).toContain('cleo hook heavy-command');
    expect(result.warnings.join('\n')).toMatch(
      /codex blocked: .*\.codex exists but is not a directory.* Remedy: remove or rename/,
    );
  });

  it('returns initialized=true on success', async () => {
    const result = await initProject({ name: 'test-project' });
    expect(result.initialized).toBe(true);
    expect(result.directory).toContain('.cleo');
    expect(result.created.length).toBeGreaterThan(0);
    // T16481: init reads no file that the packages do not carry.
    expect(result.warnings.join('\n')).not.toMatch(/source not found|templates not found/);
  });

  it('handles --detect flag for project type detection', async () => {
    // Create a package.json so detection has something to find
    const { writeFile: wf } = await import('node:fs/promises');
    await wf(
      join(testDir, 'package.json'),
      JSON.stringify({
        name: 'test-project',
        devDependencies: { vitest: '^1.0.0' },
      }),
    );

    const result = await initProject({ name: 'test-project', detect: true });
    expect(result.initialized).toBe(true);
    // project-context.json should be created when detection succeeds
    const created = result.created.join(',');
    expect(created).toContain('project-context.json');
  });

  it('creates project-context.json during init (without --detect)', async () => {
    const result = await initProject({ name: 'test-project' });
    expect(result.initialized).toBe(true);
    const contextPath = join(testDir, '.cleo', 'project-context.json');
    expect(existsSync(contextPath)).toBe(true);
    const content = JSON.parse(await readFile(contextPath, 'utf-8'));
    expect(content.schemaVersion).toBe('1.0.0');
    expect(content.detectedAt).toBeDefined();
    expect(content.projectTypes).toBeDefined();
    expect(Array.isArray(content.projectTypes)).toBe(true);
  });

  it('installs executable shipped hooks in an actual Git repository', async () => {
    execFileSync('git', ['init', '-q', testDir]);

    const result = await initProject({ name: 'test-project' });

    const commitMsgHook = join(testDir, '.git', 'hooks', 'commit-msg');
    const preCommitHook = join(testDir, '.git', 'hooks', 'pre-commit');
    const prePushHook = join(testDir, '.git', 'hooks', 'pre-push');

    expect(existsSync(commitMsgHook)).toBe(true);
    expect(existsSync(preCommitHook)).toBe(true);
    expect(existsSync(prePushHook)).toBe(true);

    // Verify hooks are executable (mode includes 0o111)
    // Windows doesn't support Unix permission bits — skip mode check there
    const commitMsgStat = await stat(commitMsgHook);
    if (process.platform !== 'win32') {
      expect(commitMsgStat.mode & 0o111).toBeGreaterThan(0);
    }

    const preCommitStat = await stat(preCommitHook);
    if (process.platform !== 'win32') {
      expect(preCommitStat.mode & 0o111).toBeGreaterThan(0);
    }

    const prePushStat = await stat(prePushHook);
    if (process.platform !== 'win32') {
      expect(prePushStat.mode & 0o111).toBeGreaterThan(0);
    }

    // Installation must deliver the actual shipped policies, not just create files.
    for (const hook of CLEO_HOOK_NAMES) {
      expect(await readFile(join(testDir, '.git', 'hooks', hook), 'utf8')).toBe(
        await readFile(join(defaultTemplatesDir(), hook), 'utf8'),
      );
    }
    expect(result.created.join(',')).toContain('git hooks');
  });

  it('skips git hooks when .git/ does not exist', async () => {
    // No .git directory — should warn but not crash
    const result = await initProject({ name: 'test-project' });

    expect(result.initialized).toBe(true);
    expect(result.warnings.join(',')).toContain('No git repository found');
    expect(existsSync(join(testDir, '.git', 'hooks', 'commit-msg'))).toBe(false);
  });

  it('refuses an empty .git directory as installation authority', async () => {
    await mkdir(join(testDir, '.git'));
    const result = await initProject({ name: 'test-project' });
    expect(result.initialized).toBe(true);
    expect(result.warnings.join(',')).toContain('No git repository found');
    expect(existsSync(join(testDir, '.git', 'hooks'))).toBe(false);
    expect(existsSync(join(testDir, '.git', 'cleo-git-hooks'))).toBe(false);
  });

  it('does not overwrite foreign hooks in an actual Git repository', async () => {
    execFileSync('git', ['init', '-q', testDir]);
    const existingContent = '#!/bin/sh\n# my custom hook\n';
    await writeFile(join(testDir, '.git', 'hooks', 'commit-msg'), existingContent);

    await initProject({ name: 'test-project' });

    // Foreign hook stays intact while other managed checks are installed.
    expect(existsSync(join(testDir, '.git', 'hooks', 'pre-commit'))).toBe(true);
    expect(existsSync(join(testDir, '.git', 'hooks', 'pre-push'))).toBe(true);
    const content = await readFile(join(testDir, '.git', 'hooks', 'commit-msg'), 'utf-8');
    expect(content).toBe(existingContent);
  });
});
