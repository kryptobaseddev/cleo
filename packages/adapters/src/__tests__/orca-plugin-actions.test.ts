/**
 * T14451 — the CLEO Orca plugin worker modules, run in CI.
 *
 * Covers the worker features without an Orca import: the write and summary argv
 * builders, the dash and wave mapping, the read cache, the settings, the
 * focused selection, the task action handler, the portfolio join, the agent
 * handlers with the launch hook's task env, and the focus watcher behind the
 * status bar item and the status-change notifications.
 */

import { describe, expect, it } from 'vitest';
import { createActionHandler } from '../../orca-plugin/src/actions.ts';
import {
  createAgentHandlers,
  createLaunchRegistry,
  type HostAgent,
  type HostSession,
  LAUNCH_CLAIM_TTL_MS,
  launchEnvironment,
  launchPrompt,
  TASK_ENV_NAME,
} from '../../orca-plugin/src/agents.ts';
import {
  actionArgv,
  type CleoRunOptions,
  type CleoRunResult,
  dashArgv,
  MAX_ACTION_TEXT_LENGTH,
  portfolioArgv,
  wavesArgv,
} from '../../orca-plugin/src/cleo-cli.ts';
import {
  CONFIRM_WINDOW_MS,
  createConfirmGate,
  createFocusWatcher,
  MAX_NOTICES_PER_POLL,
  STATUS_TEXT_MAX,
  type StatusPatch,
  statusChanges,
  statusPatch,
} from '../../orca-plugin/src/focus.ts';
import { createWorkspaceResolver } from '../../orca-plugin/src/handlers.ts';
import {
  createPortfolioHandlers,
  type HostProject,
  joinPortfolio,
  PORTFOLIO_COUNTED,
  samePath,
} from '../../orca-plugin/src/portfolio.ts';
import type { ProjectSummary } from '../../orca-plugin/src/protocol.ts';
import { createReadCache } from '../../orca-plugin/src/read-cache.ts';
import { DEFAULT_SETTINGS, isCleoPath, parseSettings } from '../../orca-plugin/src/settings.ts';
import { toStatusCounts, toSummary, toWavePlan } from '../../orca-plugin/src/views.ts';
import {
  type FocusContext,
  focusedSelection,
  type HostWorkspace,
} from '../../orca-plugin/src/workspaces.ts';

const local: HostWorkspace = {
  id: 'ws-app',
  kind: 'worktree',
  name: 'app',
  path: '/work/app',
  branch: 'main',
  hostId: 'local',
};
const other: HostWorkspace = { ...local, id: 'ws-lib', name: 'lib', path: '/work/lib' };
const remote: HostWorkspace = { ...local, id: 'ws-ssh', name: 'server', hostId: 'ssh:build' };
const chosen = { id: 'ws-app', hostId: 'local', path: '/work/app' };
const { signal } = new AbortController();

/** A runner that records each call and answers from a function of its argv and cwd. */
function recorder(answer: (argv: readonly string[], cwd: string) => CleoRunResult) {
  const runs: { argv: readonly string[]; options: CleoRunOptions }[] = [];
  const run = async (argv: readonly string[], options: CleoRunOptions) => {
    runs.push({ argv, options });
    return answer(argv, options.cwd);
  };
  return { run, runs };
}

/** A resolver over a fixed workspace list. */
const resolverOver = (workspaces: HostWorkspace[]) =>
  createWorkspaceResolver({ list: async () => ({ workspaces, truncated: false }) });

/** `data` of a dash envelope. */
function dash(current: { id: string; status: string } | null, extra: object = {}) {
  return {
    project: 'app',
    summary: { pending: 3, active: 1, blocked: 1, done: 7 },
    taskWork: {
      currentTask: current?.id ?? null,
      task: current ? { id: current.id, title: 'Ship the plugin', status: current.status } : null,
    },
    ...extra,
  };
}

describe('argv builders', () => {
  it('builds the summary, wave and portfolio reads', () => {
    expect(dashArgv()).toEqual(['dash', '--blocked-limit', '20', '--no-hygiene']);
    expect(wavesArgv('T14451')).toEqual(['deps', 'waves', 'T14451']);
    expect(wavesArgv('--all')).toBeNull();
    expect(portfolioArgv()).toEqual([
      'nexus',
      'projects',
      'status',
      '--device',
      'current',
      '--limit',
      '100',
      '--json',
    ]);
  });

  it('maps each task action onto an existing cleo verb', () => {
    expect(actionArgv('start', 'T1')).toEqual(['start', 'T1']);
    expect(actionArgv('complete', 'T1')).toEqual(['complete', 'T1']);
    expect(actionArgv('block', 'T1', ' waiting on T2 ')).toEqual([
      'update',
      'T1',
      '--status',
      'blocked',
      '--blocked-by=waiting on T2',
    ]);
    expect(actionArgv('note', 'T1', '--force')).toEqual(['update', 'T1', '--notes=--force']);
  });

  it.each([
    ['delete', 'T1', undefined],
    ['start', '--all', undefined],
    ['block', 'T1', undefined],
    ['note', 'T1', '   '],
    ['note', 'T1', 'a\0b'],
    ['note', 'T1', 'x'.repeat(MAX_ACTION_TEXT_LENGTH + 1)],
  ])('refuses %s on %s with text %j', (action, taskId, text) => {
    expect(actionArgv(action, taskId, text)).toBeNull();
  });
});

describe('view mapping', () => {
  it('reads status counts and refuses a partial summary', () => {
    expect(toStatusCounts({ pending: 2, active: 1, blocked: 0, done: 4 })).toEqual({
      pending: 2,
      active: 1,
      blocked: 0,
      done: 4,
      open: 3,
    });
    expect(toStatusCounts({ pending: 2 })).toBeNull();
    expect(toStatusCounts('2')).toBeNull();
  });

  it('reads a dash summary with the current task and the tasks it saw, once each', () => {
    const summary = toSummary(
      dash(
        { id: 'T1', status: 'active' },
        {
          blockedTasks: { tasks: [{ id: 'T2', title: 'Wait', status: 'blocked' }] },
          highPriority: { tasks: [{ id: 'T1', title: 'Ship the plugin', status: 'active' }] },
          recentCompletions: [{ id: 'T3', title: 'Done', status: 'done' }, { title: 'no id' }],
        },
      ),
    );
    if (!summary.ok) throw new Error(summary.message);
    expect(summary.current?.id).toBe('T1');
    expect(summary.counts.open).toBe(5);
    expect(summary.seen.map((task) => task.id)).toEqual(['T1', 'T2', 'T3']);
    expect(toSummary({ project: 'app' })).toMatchObject({ ok: false, code: 'malformed-envelope' });
  });

  it('reads a wave plan and refuses one without waves', () => {
    const plan = toWavePlan({
      epicId: 'T100',
      totalTasks: 2,
      waves: [
        {
          waveNumber: 1,
          status: 'in_progress',
          tasks: [
            { id: 'T101', title: 'A', status: 'done', ready: false, blockedBy: [] },
            { id: 'T102', title: 'B', status: 'pending', ready: true, blockedBy: ['T101', 7] },
          ],
        },
      ],
    });
    expect(plan).toMatchObject({
      ok: true,
      epicId: 'T100',
      totalTasks: 2,
      truncated: false,
      waves: [
        { number: 1, status: 'in_progress', tasks: [{ id: 'T101' }, { blockedBy: ['T101'] }] },
      ],
    });
    expect(toWavePlan({ epicId: 'T100' })).toMatchObject({ ok: false });
  });
});

describe('read cache', () => {
  const options = { cwd: '/work/app' };

  it('answers a repeat read from the cache until its TTL runs out', async () => {
    let clock = 0;
    const { run, runs } = recorder(() => ({ ok: true, data: { n: runs.length } }));
    const cache = createReadCache(run, { ttlMs: 1000, now: () => clock });
    await cache.run(['dash'], options);
    await cache.run(['dash'], options);
    expect(runs).toHaveLength(1);
    clock = 1000;
    await cache.run(['dash'], options);
    expect(runs).toHaveLength(2);
  });

  it('never caches a failure', async () => {
    const { run, runs } = recorder(() => ({ ok: false, code: 'timeout', message: 'slow' }));
    const cache = createReadCache(run);
    await cache.run(['dash'], options);
    await cache.run(['dash'], options);
    expect(runs).toHaveLength(2);
    expect(cache.size()).toBe(0);
  });

  it('shares one subprocess between concurrent identical reads', async () => {
    const { run, runs } = recorder(() => ({ ok: true, data: {} }));
    const cache = createReadCache(run);
    await Promise.all([cache.run(['dash'], options), cache.run(['dash'], options)]);
    expect(runs).toHaveLength(1);
  });

  it('stops the shared read only when every caller has cancelled', async () => {
    let inner: AbortSignal | undefined;
    const cache = createReadCache(
      (_argv, runOptions) =>
        new Promise((resolve) => {
          inner = runOptions.signal;
          runOptions.signal?.addEventListener('abort', () =>
            resolve({ ok: false, code: 'cancelled', message: 'stopped' }),
          );
        }),
    );
    const first = new AbortController();
    const second = new AbortController();
    const answers = [
      cache.run(['dash'], { ...options, signal: first.signal }),
      cache.run(['dash'], { ...options, signal: second.signal }),
    ];
    first.abort();
    expect(inner?.aborted).toBe(false);
    second.abort();
    expect(inner?.aborted).toBe(true);
    expect((await Promise.all(answers)).map((answer) => answer.ok)).toEqual([false, false]);
  });

  it('drops a folder’s reads after a write, including one still in flight', async () => {
    let release: (() => void) | undefined;
    const { run, runs } = recorder(() => ({ ok: true, data: {} }));
    const slow = (argv: readonly string[], runOptions: CleoRunOptions) =>
      new Promise<CleoRunResult>((resolve) => {
        release = () => void run(argv, runOptions).then(resolve);
      });
    const cache = createReadCache(slow);
    const before = cache.run(['dash'], options);
    cache.invalidate('/work/app');
    release?.();
    await before;
    expect(cache.size()).toBe(0);
    expect(runs).toHaveLength(1);
  });
});

describe('settings', () => {
  it('accepts a bare command name or an absolute path for cleo', () => {
    expect(['cleo', '/opt/cleo/bin/cleo'].map(isCleoPath)).toEqual([true, true]);
    expect(['./cleo', 'bin/cleo', ' cleo', '', 'cleo\n', 7].map(isCleoPath)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it('falls back to the defaults for anything out of range', () => {
    expect(parseSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings({ cleoPath: '/usr/bin/cleo', pollSeconds: 60 })).toEqual({
      cleoPath: '/usr/bin/cleo',
      pollSeconds: 60,
    });
    expect(parseSettings({ cleoPath: 'x/y', pollSeconds: 5 })).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings({ pollSeconds: 30.5 }).pollSeconds).toBe(30);
    expect(parseSettings({ pollSeconds: 601 }).pollSeconds).toBe(30);
  });
});

describe('focused selection', () => {
  it('follows Orca’s workspace id when the context carries one', () => {
    const focus: FocusContext = { workspaceId: 'ws-lib', displayName: 'app', branch: 'main' };
    expect(focusedSelection([local, other], focus)).toEqual({
      id: 'ws-lib',
      hostId: 'local',
      path: '/work/lib',
    });
  });

  it('gives no selection when nothing, a remote or an ambiguous name is focused', () => {
    expect(focusedSelection([local], null)).toBeNull();
    expect(
      focusedSelection([remote], { workspaceId: 'ws-ssh', displayName: 'server', branch: 'main' }),
    ).toBeNull();
    const twin = { ...local, id: 'ws-twin', path: '/work/app-2' };
    expect(focusedSelection([local, twin], { displayName: 'app', branch: 'main' })).toBeNull();
  });
});

describe('task actions', () => {
  it('runs the verb in the resolved folder without the panel’s signal, then drops cached reads', async () => {
    const written: string[] = [];
    const { run, runs } = recorder(() => ({ ok: true, data: {} }));
    const act = createActionHandler(resolverOver([local]), run, (cwd) => written.push(cwd));
    expect(await act({ selection: chosen, action: 'complete', taskId: 'T7' }, signal)).toEqual({
      ok: true,
      taskId: 'T7',
      action: 'complete',
    });
    expect(runs).toEqual([{ argv: ['complete', 'T7'], options: { cwd: '/work/app' } }]);
    expect(written).toEqual(['/work/app']);
  });

  it('drops cached reads even when the write fails, and hands back the failure', async () => {
    const written: string[] = [];
    const failed = { ok: false as const, code: 'timeout' as const, message: 'slow' };
    const act = createActionHandler(
      resolverOver([local]),
      async () => failed,
      (cwd) => written.push(cwd),
    );
    expect(await act({ selection: chosen, action: 'start', taskId: 'T7' }, signal)).toEqual(failed);
    expect(written).toEqual(['/work/app']);
  });

  it('runs nothing for a malformed, remote or vanished request', async () => {
    const { run, runs } = recorder(() => ({ ok: true, data: {} }));
    const act = createActionHandler(resolverOver([local, remote]), run, () => undefined);
    const answers = await Promise.all([
      act({ selection: chosen, action: 'delete', taskId: 'T7' }, signal),
      act({ selection: chosen, action: 'block', taskId: 'T7' }, signal),
      act(
        {
          selection: { ...chosen, id: 'ws-ssh', hostId: 'ssh:build' },
          action: 'start',
          taskId: 'T7',
        },
        signal,
      ),
      act({ selection: { ...chosen, id: 'ws-gone' }, action: 'start', taskId: 'T7' }, signal),
    ]);
    expect(answers.map((answer) => (answer.ok ? 'ok' : answer.code))).toEqual([
      'invalid-request',
      'invalid-request',
      'workspace-remote',
      'workspace-unavailable',
    ]);
    expect(runs).toEqual([]);
  });
});

describe('portfolio', () => {
  const project: HostProject = {
    id: 'p-app',
    name: 'app',
    kind: 'git',
    hostId: 'local',
    path: '/work/app/',
  };
  const fleet = (paths: (string | null)[]) => ({
    total: paths.length,
    hasMore: false,
    projects: paths.map((path, index) => ({
      projectId: `proj-${index}`,
      name: `Project ${index}`,
      locations: path === null ? [] : [{ current: true, state: 'live', path }],
    })),
  });

  it('compares folders without a trailing separator', () => {
    expect(samePath('/work/app/', '/work/app')).toBe(true);
    expect(samePath('/', '/')).toBe(true);
    expect(samePath('/work/app', '/work/app-2')).toBe(false);
  });

  it('joins CLEO’s registry to Orca’s projects and workspaces by folder', () => {
    const rows = joinPortfolio(
      [
        { projectId: 'a', name: 'app', path: '/work/app' },
        { projectId: 'b', name: 'lib', path: '/work/elsewhere' },
        { projectId: 'c', name: 'gone', path: null },
      ],
      [project],
      [local, remote],
    );
    expect(rows.map(({ workspaceId, inOrca, note }) => [workspaceId, inOrca, note])).toEqual([
      ['ws-app', true, null],
      [null, false, null],
      [null, false, 'No checkout on this machine.'],
    ]);
  });

  it('reads the registry from the home folder and counts each local project with dash', async () => {
    const { run, runs } = recorder((argv, cwd) =>
      argv[0] === 'nexus'
        ? { ok: true, data: fleet(['/work/app', null]) }
        : cwd === '/work/app'
          ? { ok: true, data: dash(null) }
          : { ok: false, code: 'not-a-project', message: 'no' },
    );
    const handlers = createPortfolioHandlers(
      {
        projects: async () => ({ projects: [project], truncated: false }),
        workspaces: async () => ({ workspaces: [local], truncated: false }),
        open: async () => undefined,
      },
      run,
      '/home/me',
    );
    const answer = await handlers.portfolio(signal);
    if (!answer.ok) throw new Error(answer.message);
    expect(runs.map(({ argv, options }) => [argv[0], options.cwd])).toEqual([
      ['nexus', '/home/me'],
      ['dash', '/work/app'],
    ]);
    expect(answer.projects[0]).toMatchObject({
      workspaceId: 'ws-app',
      counts: { open: 5, blocked: 1, done: 7 },
    });
    expect(answer.projects[1]?.counts).toBeNull();
  });

  it(`counts only the first ${PORTFOLIO_COUNTED} projects`, async () => {
    const paths = Array.from({ length: PORTFOLIO_COUNTED + 2 }, (_, index) => `/p/${index}`);
    const { run, runs } = recorder((argv) =>
      argv[0] === 'nexus' ? { ok: true, data: fleet(paths) } : { ok: true, data: dash(null) },
    );
    const handlers = createPortfolioHandlers(
      {
        projects: async () => ({ projects: [], truncated: false }),
        workspaces: async () => ({ workspaces: [], truncated: false }),
        open: async () => undefined,
      },
      run,
      '/home/me',
    );
    const answer = await handlers.portfolio(signal);
    if (!answer.ok) throw new Error(answer.message);
    expect(runs).toHaveLength(PORTFOLIO_COUNTED + 1);
    expect(answer.projects.at(-1)?.note).toMatch(/Not counted/);
  });

  it('opens only a workspace Orca still lists', async () => {
    const opened: string[] = [];
    const handlers = createPortfolioHandlers(
      {
        projects: async () => ({ projects: [], truncated: false }),
        workspaces: async () => ({ workspaces: [local], truncated: false }),
        open: async (id) => {
          opened.push(id);
        },
      },
      async () => ({ ok: true, data: {} }),
    );
    expect(await handlers.openWorkspace({ workspaceId: 'ws-app' }, signal)).toEqual({ ok: true });
    expect(await handlers.openWorkspace({ workspaceId: 'ws-gone' }, signal)).toMatchObject({
      code: 'workspace-unavailable',
    });
    expect(await handlers.openWorkspace({}, signal)).toMatchObject({ code: 'invalid-request' });
    expect(opened).toEqual(['ws-app']);
  });
});

describe('agents', () => {
  const agent: HostAgent = {
    terminalId: 'term-1',
    title: 'Fix the build',
    agent: 'claude',
    state: 'working',
    stateStartedAt: 10,
    task: { title: 'T7' },
  };
  const session = (overrides: Partial<HostSession>): HostSession => ({
    sessionId: 's1',
    agent: 'codex',
    title: 'Earlier work',
    workspaceId: 'ws-app',
    updatedAt: 5,
    running: false,
    ...overrides,
  });

  /** Agent handlers over a recording host. */
  function agentsOver(
    overrides: {
      sessions?: () => Promise<{ sessions: HostSession[]; truncated: boolean }>;
      launch?: () => Promise<{ terminalId: string }>;
    } = {},
  ) {
    const calls: { method: string; params: object }[] = [];
    const launches = createLaunchRegistry();
    const handlers = createAgentHandlers(
      resolverOver([local, remote]),
      {
        agents: async (workspaceId) => {
          calls.push({ method: 'agents', params: { workspaceId } });
          return [agent];
        },
        sessions:
          overrides.sessions ??
          (async () => ({
            sessions: [
              session({}),
              session({ sessionId: 's2', running: true }),
              session({ sessionId: 's3', agent: 'unknown-agent' }),
            ],
            truncated: true,
          })),
        resume: async (params) => {
          calls.push({ method: 'resume', params });
          return { terminalId: 'term-2', started: true };
        },
        launch:
          overrides.launch ??
          (async (params) => {
            calls.push({ method: 'launch', params });
            return { terminalId: 'term-3' };
          }),
      },
      launches,
    );
    return { handlers, calls, launches };
  }

  it('lists running agents and marks which past sessions can be resumed', async () => {
    const { handlers, calls } = agentsOver();
    const view = await handlers.agents({ selection: chosen }, signal);
    if (!view.ok) throw new Error(view.message);
    expect(calls).toEqual([{ method: 'agents', params: { workspaceId: 'ws-app' } }]);
    expect(view.agents).toEqual([
      {
        key: 'term-1',
        terminalId: 'term-1',
        agent: 'claude',
        title: 'Fix the build',
        state: 'working',
        since: 10,
        task: 'T7',
      },
    ]);
    expect(view.sessions.map((row) => row.resumable)).toEqual([true, false, false]);
    expect(view.sessionsTruncated).toBe(true);
  });

  it('still lists agents when past sessions cannot be read', async () => {
    const { handlers } = agentsOver({
      sessions: async () => {
        throw new Error('capability_denied');
      },
    });
    expect(await handlers.agents({ selection: chosen }, signal)).toMatchObject({
      ok: true,
      sessions: [],
      sessionsError: expect.stringMatching(/capability_denied/),
    });
  });

  it('resumes a session of a known agent in the resolved workspace only', async () => {
    const { handlers, calls } = agentsOver();
    expect(
      await handlers.resume({ selection: chosen, agent: 'codex', sessionId: 's1' }, signal),
    ).toEqual({ ok: true, terminalId: 'term-2', started: true });
    expect(
      await handlers.resume({ selection: chosen, agent: 'rm -rf', sessionId: 's1' }, signal),
    ).toMatchObject({ code: 'invalid-request' });
    expect(
      await handlers.resume(
        {
          selection: { ...chosen, id: 'ws-ssh', hostId: 'ssh:build' },
          agent: 'codex',
          sessionId: 's1',
        },
        signal,
      ),
    ).toMatchObject({ code: 'workspace-remote' });
    expect(calls.filter((call) => call.method === 'resume')).toHaveLength(1);
  });

  it('launches an agent on a task in the existing workspace and tags its launch with the task id', async () => {
    const { handlers, calls, launches } = agentsOver();
    expect(
      await handlers.launch({ selection: chosen, agent: 'claude', taskId: 'T7' }, signal),
    ).toEqual({ ok: true, terminalId: 'term-3', started: true });
    expect(calls.at(-1)).toEqual({
      method: 'launch',
      params: { workspaceId: 'ws-app', agent: 'claude', prompt: launchPrompt('T7') },
    });
    expect(launchEnvironment(launches, { agent: 'claude', env: { A: '1' } })).toEqual({
      A: '1',
      [TASK_ENV_NAME]: 'T7',
    });
    expect(launchEnvironment(launches, { agent: 'claude', env: {} })).toBeNull();
  });

  it('forgets the task of a launch Orca refused', async () => {
    const { handlers, launches } = agentsOver({
      launch: async () => {
        throw new Error('no terminal');
      },
    });
    expect(
      await handlers.launch({ selection: chosen, agent: 'codex', taskId: 'T7' }, signal),
    ).toMatchObject({ ok: false, code: 'host-error' });
    expect(launches.claim('codex')).toBeNull();
    expect(
      await handlers.launch({ selection: chosen, agent: 'bash', taskId: 'T7' }, signal),
    ).toMatchObject({ code: 'invalid-request' });
  });

  it('lets a launch claim lapse after its TTL and hands claims out oldest first', () => {
    let clock = 0;
    const launches = createLaunchRegistry(() => clock);
    launches.expect('claude', 'T1');
    launches.expect('claude', 'T2');
    expect(launches.claim('codex')).toBeNull();
    expect(launches.claim('claude')).toBe('T1');
    clock = LAUNCH_CLAIM_TTL_MS + 1;
    expect(launches.claim('claude')).toBeNull();
  });
});

describe('focus watcher and status bar', () => {
  const summary = (
    status: string,
    seen: { id: string; status: string }[] = [],
  ): ProjectSummary => ({
    ok: true,
    project: 'app',
    counts: { pending: 3, active: 1, blocked: 1, done: 7, open: 5 },
    current: {
      id: 'T1',
      title: 'Ship the plugin',
      status,
      type: 'task',
      priority: null,
      parentId: null,
    },
    seen: seen.map((task) => ({
      ...task,
      title: `Task ${task.id}`,
      type: 'task',
      priority: null,
      parentId: null,
    })),
  });

  it('shows the current task, a warning tone when it is blocked, and clips to the host limit', () => {
    const shown = statusPatch({ selection: chosen, summary: summary('active'), reason: null });
    expect(shown).toMatchObject({ text: 'T1 Ship the plugin', tone: 'accent' });
    expect(shown.tooltip).toMatch(/5 open · 1 active · 1 blocked/);
    expect(statusPatch({ selection: chosen, summary: summary('blocked'), reason: null }).tone).toBe(
      'warning',
    );
    const long = summary('active');
    if (long.current) long.current.title = 'x'.repeat(200);
    expect(statusPatch({ selection: chosen, summary: long, reason: null }).text).toHaveLength(
      STATUS_TEXT_MAX,
    );
    expect(
      statusPatch({ selection: null, summary: null, reason: 'No workspace is focused.' }),
    ).toEqual({
      text: 'CLEO',
      tooltip: 'No workspace is focused.',
      tone: 'neutral',
      icon: 'layers',
    });
  });

  it('reports only tasks whose status moved since the last poll', () => {
    const before = new Map([
      ['T1', 'active'],
      ['T2', 'pending'],
    ]);
    expect(
      statusChanges(
        before,
        summary('active', [
          { id: 'T1', status: 'done' },
          { id: 'T2', status: 'pending' },
          { id: 'T3', status: 'blocked' },
        ]).seen,
      ),
    ).toEqual([{ id: 'T1', title: 'Task T1', from: 'active', to: 'done' }]);
  });

  /** A watcher over one focused workspace whose dash answers change per poll. */
  function watcherOver(answers: CleoRunResult[], workspaces: HostWorkspace[] = [local, other]) {
    const patches: StatusPatch[] = [];
    const notices: string[] = [];
    let changed = 0;
    const runs: string[] = [];
    const watcher = createFocusWatcher({
      readFocus: async () => ({ workspaceId: 'ws-app', displayName: 'app', branch: 'main' }),
      list: async () => ({ workspaces, truncated: false }),
      run: async (_argv, options) => {
        runs.push(options.cwd);
        return answers.shift() ?? { ok: false, code: 'timeout', message: 'slow' };
      },
      statusBar: async (patch) => {
        patches.push(patch);
      },
      notify: async (title) => {
        notices.push(title);
      },
      changed: () => {
        changed += 1;
      },
    });
    return { watcher, patches, notices, runs, changes: () => changed };
  }

  it('updates the status bar every poll and notifies on a status change between polls', async () => {
    const tasks = (status: string) => ({
      ...dash({ id: 'T1', status }),
      blockedTasks: [{ id: 'T2', title: 'Wait', status: 'blocked' }],
    });
    const { watcher, patches, notices, runs, changes } = watcherOver([
      { ok: true, data: tasks('active') },
      { ok: true, data: tasks('done') },
    ]);
    await watcher.poll();
    expect(notices).toEqual([]);
    await watcher.poll();
    expect(runs).toEqual(['/work/app', '/work/app']);
    expect(patches.map((patch) => patch.text)).toEqual([
      'T1 Ship the plugin',
      'T1 Ship the plugin',
    ]);
    expect(notices).toEqual(['CLEO T1: active → done']);
    expect(changes()).toBe(1);
  });

  it('caps notices per poll and sums up the rest', async () => {
    const many = (status: string) =>
      dash(null, {
        recentCompletions: Array.from({ length: MAX_NOTICES_PER_POLL + 2 }, (_, index) => ({
          id: `T${index + 10}`,
          title: 'x',
          status,
        })),
      });
    const { watcher, notices } = watcherOver([
      { ok: true, data: many('active') },
      { ok: true, data: many('done') },
    ]);
    await watcher.poll();
    await watcher.poll();
    expect(notices).toHaveLength(MAX_NOTICES_PER_POLL + 1);
    expect(notices.at(-1)).toBe('CLEO: 2 more task status changes');
  });

  it('does not call a focus switch to another project a status change', async () => {
    const { watcher, notices } = watcherOver([
      { ok: true, data: dash({ id: 'T1', status: 'active' }) },
      { ok: true, data: dash({ id: 'T1', status: 'done' }) },
    ]);
    await watcher.poll();
    expect(
      watcher.focusChanged({ workspaceId: 'ws-lib', displayName: 'lib', branch: 'main' }),
    ).toBe(true);
    expect(watcher.focusChanged({ workspaceId: 'ws-lib', displayName: 'lib', branch: 'dev' })).toBe(
      false,
    );
    const next = await watcher.poll();
    expect(next.selection?.path).toBe('/work/lib');
    expect(notices).toEqual([]);
  });

  it('explains a focus it cannot read instead of failing the poll', async () => {
    const { watcher, patches } = watcherOver([], [remote]);
    const snapshot = await watcher.poll();
    expect(snapshot.summary).toBeNull();
    expect(patches[0]?.tooltip).toMatch(/not a single workspace on this machine/);
  });
});

describe('confirm gate', () => {
  it('runs a command only when it is asked twice within the window', () => {
    let clock = 0;
    const gate = createConfirmGate(() => clock);
    expect(gate.confirm('complete:T1')).toBe(false);
    expect(gate.confirm('complete:T1')).toBe(true);
    expect(gate.confirm('complete:T1')).toBe(false);
    clock = CONFIRM_WINDOW_MS + 1;
    expect(gate.confirm('complete:T1')).toBe(false);
    expect(gate.confirm('complete:T2')).toBe(false);
  });
});
