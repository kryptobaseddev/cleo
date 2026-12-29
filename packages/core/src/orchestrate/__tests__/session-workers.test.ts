/**
 * `orchestrate status` lists a worker that a harness started (T15823).
 *
 * A real repository with linked worktrees; the worker starts its CLEO session from its own
 * worktree inside the lead's harness session, as an Agent-tool teammate does. No CLEO spawn
 * and no worker record are involved.
 *
 * @task T15823
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrchestrateSessionWorker } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// session start refreshes GLOBAL provider instruction files; never touch the real ones.
vi.mock('../../injection.js', () => ({
  refreshStaleGlobalInstructions: vi.fn().mockResolvedValue({
    status: 'skipped',
    stale: [],
    duplicates: [],
    updated: [],
  }),
}));

import { sessionStart } from '../../session/engine-ops.js';
import { SESSION_ENV_KEY_PRECEDENCE } from '../../sessions/session-id.js';
import { setCallerDirectory, TERMINAL_KEY_SOURCES } from '../../sessions/terminal-identity.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { endSession, getSession } from '../../store/session-store.js';
import { listWorktrees } from '../../worktree/list.js';
import { orchestrateStatus } from '../query-ops.js';
import { listWorkerRecords } from '../worker-records.js';

describe('workers a harness started (T15823)', () => {
  let env: TestDbEnv;
  let root: string;
  let trees: string;

  const git = (...args: string[]): void => {
    const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.test'];
    execFileSync('git', [...who, '-c', 'commit.gpgsign=false', ...args], {
      cwd: root,
      stdio: 'pipe',
    });
  };

  beforeEach(async () => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    for (const name of [
      'CLEO_AGENT_ID',
      ...SESSION_ENV_KEY_PRECEDENCE,
      ...TERMINAL_KEY_SOURCES.flatMap((s) => [
        s.envVar,
        ...(s.qualifierEnvVar ? [s.qualifierEnvVar] : []),
        ...(s.extraQualifierEnvVars ?? []),
      ]),
    ])
      vi.stubEnv(name, undefined);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'claude-lead');
    vi.spyOn(process, 'ppid', 'get').mockReturnValue(1);
    env = await createTestDb();
    root = env.tempDir;
    trees = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-session-workers-')));
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Epic', type: 'epic', status: 'pending', priority: 'medium' },
      { id: 'T002', title: 'Work', parentId: 'T001', status: 'pending', priority: 'medium' },
    ]);
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'init');
  });

  afterEach(async () => {
    setCallerDirectory(null);
    vi.restoreAllMocks();
    await env.cleanup();
    vi.unstubAllEnvs();
    rmSync(trees, { recursive: true, force: true });
  });

  /** Start a session as an agent of the lead's harness whose directory is `dir`. */
  async function startIn(dir: string, name: string): Promise<string> {
    setCallerDirectory(dir);
    const started = await sessionStart(root, { scope: 'global', name, agentHandle: name });
    if (!started.success) throw new Error(JSON.stringify(started.error));
    return started.data.id;
  }

  async function workers(epicId?: string): Promise<OrchestrateSessionWorker[]> {
    const status = await orchestrateStatus(epicId, root);
    expect(status.success, JSON.stringify(status)).toBe(true);
    return (status.data as { workers: OrchestrateSessionWorker[] }).workers;
  }

  it('lists the worker with the task of its branch and its parent, and stores nothing', async () => {
    const lead = await startIn(root, 'lead');
    const worktree = join(trees, 'work');
    git('worktree', 'add', '-q', '-b', 'feat/T002-slug', worktree);
    const worker = await startIn(worktree, 'worker');

    const listed = await workers();
    expect(listed).toEqual([
      expect.objectContaining({
        source: 'session',
        startedBy: 'harness',
        taskId: 'T002',
        sessionId: worker,
        parentSessionId: lead,
        agentId: 'worker',
        worktree,
        stoppedAt: null,
      }),
    ]);
    expect(await workers('T001')).toEqual(listed);
    // Read from the session only: its focus stays empty and no record appears.
    expect((await getSession(worker, root))?.taskWork.taskId ?? null).toBeNull();
    expect(await listWorkerRecords(root)).toEqual([]);

    await endSession(worker, undefined, root);
    expect(await workers()).toEqual([]);
  });

  it('does not list a session in a worktree whose branch names no task', async () => {
    const worktree = join(trees, 'other');
    git('worktree', 'add', '-q', '-b', 'spike', worktree);
    await startIn(worktree, 'visitor');
    expect(await workers()).toEqual([]);
  });

  it('labels a worktree Claude Code made for its agent, and one made by hand', async () => {
    git('worktree', 'add', '-q', '-b', 'task/T002', join(root, '.claude', 'worktrees', 'agent-1'));
    git('worktree', 'add', '-q', '-b', 'spike', join(trees, 'other'));
    const listed = await listWorktrees({ projectRoot: root });
    if (!listed.success) throw new Error(JSON.stringify(listed.error));
    const source = Object.fromEntries(listed.data.worktrees.map((w) => [w.branch, w.source]));
    expect(source).toMatchObject({ 'task/T002': 'claude-agent', spike: 'manual' });
  });
});
