/**
 * Real CLI and MCP recovery against the same store, with no board mock.
 * @task T15342
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as mbx from '@cleocode/core/orchestrate/agentmbx';
import { getProjectRoot } from '@cleocode/core/project-scope';
import { createTestDb, seedTasks } from '@cleocode/core/store/__tests__/test-db-helper';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { createGatewayHandler } from '@cleocode/runtime/gateway/dispatch';
import { callTool } from '@cleocode/runtime/gateway/mcp';
import { runCommand } from 'citty';
import { expect, it, vi } from 'vitest';
import { unclaimCommand } from '../../../cli/commands/claim.js';
import { resumeCommand } from '../../../cli/commands/resume.js';
import { SessionHandler } from '../session.js';

const output = vi.hoisted(() => vi.fn());
vi.mock('../../../cli/renderers/index.js', () => ({ cliOutput: output, cliError: vi.fn() }));

it('T16001 returns the eleventh task’s mail through both CLI resume and MCP board', async () => {
  const env = await createTestDb();
  try {
    vi.stubEnv('CLEO_ROOT', env.tempDir);
    vi.stubEnv('CLEO_DIR', env.cleoDir);
    await seedTasks(
      env.accessor,
      Array.from({ length: 11 }, (_, i) => ({
        id: `T${300 + i}`,
        status: 'blocked' as const,
        position: i,
        createdAt: '2026-12-01T00:00:00.000Z',
      })),
    );
    const batches: number[] = [];
    vi.spyOn(mbx, 'runnerOf').mockReturnValue(async (args) => {
      const ok = { missing: false, exitCode: 0, stderr: '' };
      if (args[0] !== 'search') return { ...ok, stdout: '[]' };
      const ids = args[2]!.split(',');
      batches.push(ids.length);
      const results = ids.map((task) => ({
        task,
        message:
          task !== 'T310'
            ? null
            : {
                id: '01MA8TXKMD2FHB58SV8ABYAGJ3',
                ts: '2026-12-21T00:00:00Z',
                from: 'peer@host',
                subject: 'Review the final change',
              },
      }));
      return { ...ok, stdout: JSON.stringify({ schema: 'mbx.task-search/v1', results }) };
    });
    output.mockClear();
    await runCommand(resumeCommand, { rawArgs: ['--no-prs', '--no-git-page', '--limit', '50'] });
    const gateway = createGatewayHandler({
      handlers: new Map([['session', new SessionHandler()]]),
    });
    const result = await callTool(gateway, 'cleo_session_board', {
      prs: false,
      gitPage: false,
      limit: 50,
    });
    expect(result.isError).toBeFalsy();
    expect(batches).toEqual([10, 1, 10, 1]);
    for (const board of [output.mock.calls[0]?.[0], JSON.parse(result.content[0]!.text).data]) {
      expect(board.tasks.items[10]).toMatchObject({
        id: 'T310',
        intent: {
          sources: expect.arrayContaining([
            expect.objectContaining({ source: 'mbx', text: 'peer@host: Review the final change' }),
          ]),
        },
      });
    }
  } finally {
    vi.restoreAllMocks();
    await env.cleanup();
    vi.unstubAllEnvs();
  }
});

it('T15342 checks the same holder on both sides of a real lease renewal', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-resume-claims-')));
  const sessionId = 'ses_20261213000001_aaaaaa';
  const id = 'T001';
  const past = new Date(Date.now() - 6 * 60 * 60_000).toISOString();
  try {
    mkdirSync(join(root, '.cleo'));
    mkdirSync(join(root, '.git'));
    vi.stubEnv('CLEO_ROOT', root);
    vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
    vi.stubEnv('CLEO_SESSION_ID', sessionId);
    vi.stubEnv('CLEO_UNOWNED_AFTER_MINUTES', '60');
    expect(getProjectRoot()).toBe(root);
    const accessor = await getTaskAccessor(root);
    await accessor.upsertSingleSession({
      id: sessionId,
      name: 'Still running',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: past,
      lastActivity: past,
    });
    await accessor.upsertSingleTask({
      id,
      title: 'In progress',
      description: 'Lease renewal',
      status: 'pending',
      priority: 'medium',
      type: 'task',
      createdAt: past,
    });
    const claim = (now: string) =>
      accessor.claimTask(id, { sessionId, agentId: null, mode: 'acquire', now });
    const initial = await claim(past);
    const handler = new SessionHandler();
    const checkClaim = 'cleo claim show T001';
    const renewClaim = 'cleo claim T001 --renew';
    const readBoth = async (paused: boolean) => {
      const stateClass = paused ? 'paused' : 'active';
      const task = {
        id,
        stateClass,
        spawn: null,
        ...(paused && { checkClaim, renewClaim, pauseReason: 'lease-expired' }),
      };
      const check = {
        taskId: id,
        reason: 'lease-expired',
        spawn: null,
        checkClaim,
        renewClaim,
      };
      const expected = {
        summary: {
          open: { paused: Number(paused), active: Number(!paused) },
          respawn: [],
          ...(paused && { claimChecks: { reason: 'unverified', commands: [checkClaim] } }),
        },
        tasks: { items: [task] },
        respawn: paused ? [check] : [],
        spawnCommands: [],
      };
      output.mockClear();
      await runCommand(resumeCommand, { rawArgs: ['--no-prs', '--no-git-page', '--no-mbx'] });
      expect(output).toHaveBeenCalledTimes(1);
      const cli = output.mock.calls[0]?.[0];
      expect(cli).toMatchObject(expected);
      expect(cli.recovery).toMatchObject({ released: [], closed: [], continued: null });
      const mcp = await handler.query('board', { prs: false, gitPage: false, mbx: false });
      expect(mcp).toMatchObject({ success: true, data: expected });
      expect(mcp.data).not.toHaveProperty('recovery');
      if (!paused) {
        expect(cli.summary).not.toHaveProperty('claimChecks');
        expect(mcp.data).not.toHaveProperty('summary.claimChecks');
      }
    };
    await readBoth(true);
    output.mockClear();
    await runCommand(unclaimCommand, { rawArgs: ['--unowned', '--dry-run'] });
    expect(output.mock.calls[0]?.[0]).toMatchObject({
      reassign: 'cleo unclaim --unowned --dry-run',
      items: [{ taskId: id, sessionStatus: 'active', spawn: null, checkClaim }],
    });
    expect((await accessor.loadSingleTask(id))?.claim).toEqual(initial);
    const renewed = await claim(new Date().toISOString());
    expect(renewed?.leaseExpiresAt).not.toBe(initial?.leaseExpiresAt);
    await readBoth(false);
    expect((await accessor.loadSingleTask(id))?.claim).toEqual(renewed);
  } finally {
    await awaitBackgroundOps();
    await closeAllDatabases();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
