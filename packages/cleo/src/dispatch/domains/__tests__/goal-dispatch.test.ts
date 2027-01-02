/**
 * The goal domain reads the current project's goals and nothing else (T16332).
 *
 * @task T16332
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createGatewayHandler } from '@cleocode/runtime/gateway/dispatch';
import { callTool, createCleoRpcHandler } from '@cleocode/runtime/gateway/mcp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalHandler } from '../goal.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cleo-goal-dispatch-'));
  mkdirSync(join(root, '.cleo'));
  mkdirSync(join(root, '.opencode', 'goals', 'ship-a'), { recursive: true });
  writeFileSync(
    join(root, '.opencode', 'goals', 'ship-a', 'goal.yaml'),
    'schema: goal/v1\nid: ship-a\ntitle: Ship A\ncleo: {tasks: [T1]}\n',
  );
  vi.stubEnv('CLEO_ROOT', root);
  vi.stubEnv('PATH', join(root, 'no-bins'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('GoalHandler (T16332)', () => {
  it('T16416 exposes a read only, distinguishes missing runtime and refuses invalid input', async () => {
    const handler = new GoalHandler();
    expect(handler.getSupportedOperations()).toMatchObject({
      query: expect.arrayContaining(['list']),
      mutate: [],
    });
    expect((await handler.query('list', { slug: 1 })).error?.code).toBe('E_INVALID_INPUT');
    expect((await handler.query('list', { slug: 'other' })).error?.code).toBe('E_NOT_FOUND');
    expect((await handler.query('list')).data).toMatchObject({ goals: [], total: 0 });
    writeFileSync(join(root, '.opencode/goals/ship-a/run.json'), '{}');
    expect((await handler.query('list')).error?.code).toBe('E_GOAL_RUNTIME_MISSING');
    expect((await handler.mutate('list')).success).toBe(false);
  });

  it('T16416 reads a goal without a caller session over MCP, RPC and the built CLI in CI', async () => {
    const project = join(root, 'project');
    const other = join(root, 'other');
    const home = join(root, 'home');
    const bin = join(root, 'bin');
    const built = process.env['CLEO_TEST_GOAL_CLI'];
    for (const dir of [project, other, home, bin]) mkdirSync(dir);
    const core = createRequire(new URL('../../../../../core/package.json', import.meta.url));
    const goal = join(dirname(core.resolve('@cleocode/goal/status')), 'cli.js');
    symlinkSync(goal, join(bin, 'cleo-goal'));
    // Only this PATH and HOME cross the process boundary. No harness or Cleo identity.
    const clean = {
      HOME: home,
      PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
    };
    const run = (cwd: string, args: string[], env: NodeJS.ProcessEnv = clean) => {
      const child = spawnSync(process.execPath, [built!, ...args], {
        cwd,
        env,
        encoding: 'utf8',
        timeout: 30000,
      });
      if (child.error) throw child.error;
      const result = JSON.parse(child.stdout);
      expect(child.status).not.toBeNull();
      expect(child.status === 0).toBe(result.success);
      return result;
    };
    for (const dir of [project, other]) {
      execFileSync('git', ['init', '-q'], { cwd: dir, env: clean });
      if (built)
        expect(
          run(dir, ['init', dir === project ? 'one' : 'two'], {
            ...clean,
            CLEO_HOME: join(home, 'cleo'),
          }).success,
        ).toBe(true);
      else mkdirSync(join(dir, '.cleo'));
    }
    const store = join(project, '.opencode/goals');
    mkdirSync(join(store, 'ship-a'), { recursive: true });
    writeFileSync(
      join(store, 'ship-a/goal.yaml'),
      [
        'schema: goal/v1',
        'id: ship-a',
        'title: CI/CD',
        'intent: {verbatim: Ship A}',
        'outcome: done.txt exists',
        'non_goals: [anything else]',
        'criteria:',
        '  - {id: C1, statement: Ship, essential: true, check: {kind: command, run: "test -f done.txt"}}',
        '',
      ].join('\n'),
    );
    execFileSync(
      'git',
      [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--allow-empty',
        '-qm',
        'T16416: initialize the goal fixture',
      ],
      { cwd: project, env: clean },
    );
    execFileSync(process.execPath, [goal, 'start', 'ship-a', '--session', 'writer', '--json'], {
      cwd: project,
      env: { ...clean, CLEO_HOOK_PROVIDER: 'claude-code' },
    });
    const files = () =>
      readdirSync(store, { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile())
        .map((f) => [join(f.parentPath, f.name), readFileSync(join(f.parentPath, f.name), 'utf8')])
        .sort();
    const before = files();
    const sessions = () => {
      const result = run(project, ['session', 'list', '--all']);
      expect(result.success).toBe(true);
      return result.data;
    };
    const original = built && sessions();
    vi.stubEnv('CLEO_ROOT', project);
    vi.stubEnv('PATH', clean.PATH);
    const gateway = createGatewayHandler({ handlers: new Map([['goal', new GoalHandler()]]) });
    const rpc = createCleoRpcHandler(gateway, {
      expectedOrgId: 'org',
      expectedProjectId: 'project',
      allowedSenderKeyIds: ['k1'],
    });
    const answer = await rpc.handle(
      {
        rpc_id: 'read',
        gateway: 'query',
        domain: 'goal',
        operation: 'list',
        params: {},
        caller: {
          org_id: 'org',
          project_id: 'project',
          agent_label: 'reader',
          scopes: ['cleo:read'],
          owner_certified: false,
        },
      },
      { senderKeyId: 'k1' },
    );
    if (answer.status !== 'ok') throw Error('RPC refused');
    const data = answer.response.data;
    expect(data).toStrictEqual({
      version: 1,
      view: 'project',
      total: 1,
      truncated: false,
      goals: [
        {
          slug: 'ship-a',
          state: 'running',
          title: 'CI/CD',
          progress: { proven: 0, total: 1 },
          harness: 'claude',
          startedBy: null,
          holder: null,
          driven: 'unknown',
          lastTurnAt: null,
          quietSince: expect.any(Number),
        },
      ],
    });
    const mcp = await callTool(gateway, 'cleo_goal_list', {});
    expect(JSON.parse(mcp.content[0]!.text).data).toEqual(data);
    if (built) {
      const fresh = run(project, ['goal', 'list']);
      expect(fresh.success).toBe(true);
      expect(fresh.data).toEqual(data);
      expect(run(other, ['goal', 'list', '--slug', 'ship-a'])).toMatchObject({
        success: false,
        error: { code: 'E_NOT_FOUND' },
      });
      expect(sessions()).toEqual(original);
    }
    expect(files()).toEqual(before);
  }, 120000);

  it('answers status, progress and draft.show for the current project', async () => {
    const handler = new GoalHandler();
    expect(await handler.query('status', { taskId: 'T1' })).toMatchObject({
      success: true,
      data: { runtime: 'not-installed', live: null, goals: [{ slug: 'ship-a', tasks: ['T1'] }] },
    });
    expect(await handler.query('progress')).toMatchObject({
      success: true,
      data: { runtime: 'not-installed', run: null },
    });
    expect(await handler.query('draft.show', { slug: 'ship-a' })).toMatchObject({
      success: true,
      data: { slug: 'ship-a', tasks: ['T1'] },
    });
  });

  it('refuses a draft read without a slug, an unknown slug and every mutation', async () => {
    const handler = new GoalHandler();
    expect((await handler.query('draft.show')).error?.code).toBe('E_INVALID_INPUT');
    expect((await handler.query('draft.show', { slug: 'nope' })).error?.code).toBe('E_NOT_FOUND');
    for (const op of ['start', 'close', 'approve', 'draft']) {
      expect((await handler.mutate(op)).success, op).toBe(false);
    }
  });
});
