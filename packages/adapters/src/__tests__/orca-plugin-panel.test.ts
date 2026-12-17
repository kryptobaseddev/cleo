/**
 * T14462 — the CLEO Tasks panel's state and behaviour, run in CI.
 *
 * `panel.tsx` only draws; every decision (what is read when, which answer may
 * still be drawn, what a cancel drops) lives in `panel-state.ts`, which has no
 * Orca import. Here plain variables stand in for Orca atoms and controllable
 * promises stand in for the plugin worker, so the order answers arrive in is
 * the test's to choose. The bridge cases also load the real worker and panel
 * over a stand-in for Orca, covering command delivery, drawing and cleanup.
 */

import type { Atom, AtomOptions, PanelContext, PluginBridgeApi, ReadonlyAtom } from 'orca';
import type { HostCallArgs, HostMethodFor, HostResult } from 'orca/host';
import type { OrcaWorkerApi, PanelsApi } from 'orca/worker';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type CellFactory,
  createPanelState,
  describeWrite,
  type PanelRequests,
} from '../../orca-plugin/src/panel-state.ts';
import { createViewState, isPanelView } from '../../orca-plugin/src/panel-views.ts';
import type {
  AgentStarted,
  CleoFailure,
  ProjectSummary,
  TaskActionRequest,
  TaskActionResult,
  TaskDetail,
  TaskDetailRequest,
  TaskListRequest,
  TaskPage,
  WorkspaceList,
  WorkspaceOption,
  WorkspaceSelection,
} from '../../orca-plugin/src/protocol.ts';
import type { HostWorkspace } from '../../orca-plugin/src/workspaces.ts';

const CHOSEN: WorkspaceSelection = { id: 'ws-app', hostId: 'local', path: '/work/app' };

function option(overrides: Partial<WorkspaceOption> = {}): WorkspaceOption {
  return {
    ...CHOSEN,
    name: 'app',
    branch: 'main',
    label: 'app',
    blocked: null,
    focused: false,
    ...overrides,
  };
}

const OTHER = option({ id: 'ws-other', path: '/work/other', name: 'other', label: 'other' });
const REMOTE = option({ id: 'ws-ssh', hostId: 'ssh:build', path: '/srv/app', blocked: 'remote' });

function listing(workspaces: WorkspaceOption[]): WorkspaceList {
  return {
    ok: true,
    workspaces,
    truncated: false,
    focus: { name: null, workspaceId: null, matches: 0 },
  };
}

function page(ids: string[], overrides: Partial<TaskPage> = {}): TaskPage {
  return {
    ok: true,
    tasks: ids.map((id) => ({
      id,
      title: `Task ${id}`,
      status: 'active',
      type: 'epic',
      priority: null,
      parentId: null,
    })),
    matched: ids.length,
    truncated: false,
    offset: 0,
    ...overrides,
  };
}

function detailOf(id: string, children = 0): TaskDetail {
  return {
    ok: true,
    task: {
      id,
      title: `Task ${id}`,
      status: 'active',
      type: 'task',
      priority: null,
      parentId: null,
      description: '',
      size: null,
      pipelineStage: null,
      children,
      updatedAt: null,
    },
    acceptance: [],
    gates: [],
    verificationPassed: false,
    claim: null,
    nextAction: null,
  };
}

const failed = (code: CleoFailure['code']): CleoFailure => ({ ok: false, code, message: code });

/** A promise the test settles when it chooses. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Answers = {
  workspaces?: () => Promise<WorkspaceList | CleoFailure> | WorkspaceList | CleoFailure;
  tasks?: (input: TaskListRequest) => Promise<TaskPage | CleoFailure> | TaskPage | CleoFailure;
  task?: (input: TaskDetailRequest) => Promise<TaskDetail | CleoFailure> | TaskDetail | CleoFailure;
  action?: (
    input: TaskActionRequest,
  ) => Promise<TaskActionResult | CleoFailure> | TaskActionResult | CleoFailure;
};

/** A project summary with no current task. */
const SUMMARY: ProjectSummary = {
  ok: true,
  project: 'app',
  counts: { pending: 1, active: 0, blocked: 0, done: 2, open: 1 },
  current: null,
  seen: [],
};

/** A panel state over plain variables, with every worker request recorded. */
function panel(answers: Answers, saved: Record<string, unknown> = {}) {
  const asked: {
    tasks: TaskListRequest[];
    task: TaskDetailRequest[];
    workspaces: number;
    actions: TaskActionRequest[];
    launches: number;
  } = {
    tasks: [],
    task: [],
    workspaces: 0,
    actions: [],
    launches: 0,
  };
  const persisted: Record<string, unknown> = { ...saved };
  const cell: CellFactory = <T>(initial: T, persistKey?: string) => {
    let value =
      persistKey !== undefined && persistKey in persisted ? (persisted[persistKey] as T) : initial;
    return {
      get: () => value,
      set: (next: T) => {
        value = next;
        if (persistKey !== undefined) persisted[persistKey] = next;
      },
    };
  };
  const requests: PanelRequests = {
    workspaces: async () => {
      asked.workspaces += 1;
      return (answers.workspaces ?? (() => listing([option(), OTHER, REMOTE])))();
    },
    tasks: async (input) => {
      asked.tasks.push(input);
      return (answers.tasks ?? (() => page([])))(input);
    },
    task: async (input) => {
      asked.task.push(input);
      return (answers.task ?? ((request) => detailOf(request.taskId)))(input);
    },
    summary: async () => SUMMARY,
    action: async (input) => {
      asked.actions.push(input);
      return (
        answers.action ??
        ((request) => ({ ok: true, taskId: request.taskId, action: request.action }))
      )(input);
    },
    launch: async (): Promise<AgentStarted> => {
      asked.launches += 1;
      return { ok: true, terminalId: 'term-1', started: true };
    },
  };
  return { state: createPanelState(cell, requests), asked, persisted };
}

describe('workspace choice', () => {
  it('reads nothing until a workspace is chosen, then asks with its id, host and path', async () => {
    const { state, asked, persisted } = panel({ tasks: () => page(['T100']) });
    await state.refresh();
    expect(asked.tasks).toEqual([]);
    expect(state.epics.get()).toBeNull();

    await state.chooseWorkspace('ws-app');
    expect(asked.tasks).toEqual([{ selection: CHOSEN, status: 'active', offset: 0 }]);
    expect(persisted['selection']).toEqual(CHOSEN);
    expect(state.epics.get()?.map((row) => row.id)).toEqual(['T100']);
    expect(state.pending.get()).toBe(0);
  });

  it('ignores a remote or unlisted workspace', async () => {
    const { state, asked } = panel({});
    await state.refresh();
    await state.chooseWorkspace('ws-ssh');
    await state.chooseWorkspace('ws-unknown');
    expect(state.selection.get()).toBeNull();
    expect(asked.tasks).toEqual([]);
  });

  it.each([
    ['moved to another path', option({ path: '/work/moved' })],
    ['moved to another host', option({ hostId: 'ssh:build' })],
    ['now blocked', option({ blocked: 'duplicate-id' })],
    ['gone', OTHER],
  ])('drops a saved choice that is %s before any read', async (_case, listed) => {
    const { state, asked, persisted } = panel(
      { workspaces: () => listing([listed]), tasks: () => page(['T100']) },
      { selection: CHOSEN, task: 'T100' },
    );
    await state.refresh();
    expect(asked.tasks).toEqual([]);
    expect(asked.task).toEqual([]);
    expect(persisted['selection']).toBeNull();
    expect(persisted['task']).toBeNull();
    expect(state.notice.get()).toMatch(/no longer available/);
  });

  it('drops the answer of the workspace that was left', async () => {
    const slow = deferred<TaskPage>();
    const { state } = panel({
      tasks: (input) => (input.selection.id === 'ws-app' ? slow.promise : page(['T200'])),
    });
    await state.refresh();
    const first = state.chooseWorkspace('ws-app');
    await state.chooseWorkspace('ws-other');
    slow.resolve(page(['T100']));
    await first;
    expect(state.selection.get()?.id).toBe('ws-other');
    expect(state.epics.get()?.map((row) => row.id)).toEqual(['T200']);
    expect(state.pending.get()).toBe(0);
  });
});

describe('task tree', () => {
  it('keeps what was loaded when a later read fails', async () => {
    let fail = false;
    const { state } = panel(
      { tasks: () => (fail ? failed('timeout') : page(['T100'])) },
      { selection: CHOSEN },
    );
    await state.refresh();
    fail = true;
    await state.refresh();
    expect(state.taskFailure.get()).toEqual(failed('timeout'));
    expect(state.epics.get()?.map((row) => row.id)).toEqual(['T100']);
  });

  it('turns a rejected worker request into a failure value', async () => {
    const { state } = panel(
      {
        tasks: () =>
          Promise.reject(Object.assign(new Error('worker took too long'), { code: 'timeout' })),
        workspaces: () => listing([option()]),
      },
      { selection: CHOSEN },
    );
    await state.refresh();
    expect(state.taskFailure.get()).toEqual({
      ok: false,
      code: 'timeout',
      message: 'worker took too long',
    });
    expect(state.pending.get()).toBe(0);
  });

  it('loads further pages on request and stops at the last one', async () => {
    const { state, asked } = panel(
      {
        tasks: (input) =>
          input.offset === 2
            ? page(['T300'], { matched: 3, offset: 2 })
            : page(['T100', 'T200'], { matched: 3, truncated: true }),
      },
      { selection: CHOSEN },
    );
    await state.refresh();
    expect(state.epicPage.get()).toEqual({ matched: 3, truncated: true });
    await state.loadMore();
    expect(asked.tasks.at(-1)?.offset).toBe(2);
    expect(state.epics.get()?.map((row) => row.id)).toEqual(['T100', 'T200', 'T300']);
    expect(state.epicPage.get()).toEqual({ matched: 3, truncated: false });
  });

  it('loads a branch once when it is opened', async () => {
    const { state, asked } = panel(
      { tasks: (input) => (input.parentId ? page(['T101']) : page(['T100'])) },
      { selection: CHOSEN },
    );
    await state.refresh();
    await state.toggle({ key: 'T100', expanded: true });
    await state.toggle({ key: 'T100', expanded: false });
    await state.toggle({ key: 'T100', expanded: true });
    expect(asked.tasks.filter((input) => input.parentId === 'T100')).toHaveLength(1);
    expect(state.children.get()['T100']?.tasks.map((row) => row.id)).toEqual(['T101']);
    expect(state.expanded.get()).toEqual(['T100']);
  });

  it('reloads open branches and the open task on refresh', async () => {
    const { state, asked } = panel(
      { tasks: (input) => (input.parentId ? page(['T101']) : page(['T100'])) },
      { selection: CHOSEN },
    );
    await state.refresh();
    await state.toggle({ key: 'T100', expanded: true });
    await state.selectTask({ key: 'T100>T101' });
    asked.tasks.length = 0;
    asked.task.length = 0;
    await state.refresh();
    expect(asked.tasks.map((input) => input.parentId ?? 'epics')).toEqual(['epics', 'T100']);
    expect(asked.task).toEqual([{ selection: CHOSEN, taskId: 'T101' }]);
  });

  it('forgets loaded tasks when the status filter changes', async () => {
    const { state, asked, persisted } = panel(
      { tasks: () => page(['T100']) },
      { selection: CHOSEN },
    );
    await state.refresh();
    await state.selectTask({ key: 'T100' });
    await state.chooseStatus('done');
    expect(persisted['status']).toBe('done');
    expect(asked.tasks.at(-1)).toEqual({ selection: CHOSEN, status: 'done', offset: 0 });
    expect(state.detail.get()).toBeNull();
    expect(state.selectedKey.get()).toBeNull();
    await state.chooseStatus('not-a-status');
    expect(persisted['status']).toBe('done');
  });
});

describe('task detail', () => {
  it('shows the task that was selected last, whatever order the answers arrive in', async () => {
    const slow = deferred<TaskDetail>();
    const { state } = panel(
      { task: (input) => (input.taskId === 'T1' ? slow.promise : detailOf(input.taskId)) },
      { selection: CHOSEN },
    );
    await state.refresh();
    const first = state.selectTask({ key: 'T1' });
    await state.selectTask({ key: 'T2' });
    expect(state.detail.get()?.task.id).toBe('T2');
    // The answer for T1 arrives after T2 is on screen: it must not replace it.
    slow.resolve(detailOf('T1', 4));
    await first;
    expect(state.selectedKey.get()).toBe('T2');
    expect(state.detail.get()?.task.id).toBe('T2');
    expect(state.parents.get()).toEqual([]);
    expect(state.pending.get()).toBe(0);
  });

  it('marks a task with children as expandable once its detail says so', async () => {
    const { state } = panel({ task: (input) => detailOf(input.taskId, 3) }, { selection: CHOSEN });
    await state.refresh();
    await state.selectTask({ key: 'T100>T101' });
    expect(state.parents.get()).toEqual(['T101']);
  });

  it('keeps the open task between panel runs', async () => {
    const { state, asked, persisted } = panel({}, { selection: CHOSEN });
    await state.refresh();
    await state.selectTask({ key: 'T100>T101' });
    expect(persisted['task']).toBe('T100>T101');
    const reopened = panel({ tasks: () => page(['T100']) }, persisted);
    await reopened.state.refresh();
    expect(reopened.asked.task).toEqual([{ selection: CHOSEN, taskId: 'T101' }]);
    expect(asked.task).toHaveLength(1);
  });

  it('reports a failed detail read without touching the tree', async () => {
    const { state } = panel(
      { tasks: () => page(['T100']), task: () => failed('cli-error') },
      { selection: CHOSEN },
    );
    await state.refresh();
    await state.selectTask({ key: 'T100' });
    expect(state.detailFailure.get()).toEqual(failed('cli-error'));
    expect(state.taskFailure.get()).toBeNull();
    expect(state.epics.get()).toHaveLength(1);
  });
});

describe('cancel', () => {
  it('counts a read in flight and drops its answer once cancelled', async () => {
    const slow = deferred<TaskPage>();
    let hold = false;
    const { state, asked } = panel(
      { tasks: () => (hold ? slow.promise : page(['T100'])) },
      { selection: CHOSEN },
    );
    await state.refresh();
    hold = true;
    const refreshing = state.refresh();
    await vi.waitFor(() => expect(asked.tasks).toHaveLength(2));
    expect(state.pending.get()).toBe(1);

    state.cancel();
    slow.resolve(page(['T999']));
    await refreshing;
    expect(state.epics.get()?.map((row) => row.id)).toEqual(['T100']);
    expect(state.taskFailure.get()).toBeNull();
    expect(state.notice.get()).toMatch(/Read cancelled/);
    expect(state.pending.get()).toBe(0);
  });

  it('stops a reload between reads', async () => {
    const slow = deferred<TaskPage>();
    let hold = false;
    const { state, asked } = panel(
      {
        tasks: (input) => {
          if (input.parentId) return page(['T101']);
          return hold ? slow.promise : page(['T100']);
        },
      },
      { selection: CHOSEN },
    );
    await state.refresh();
    await state.toggle({ key: 'T100', expanded: true });
    await state.selectTask({ key: 'T100' });
    asked.tasks.length = 0;
    asked.task.length = 0;
    hold = true;
    const refreshing = state.refresh();
    await vi.waitFor(() => expect(asked.tasks).toHaveLength(1));
    state.dispose();
    slow.resolve(page(['T100']));
    await refreshing;
    expect(asked.tasks.map((input) => input.parentId ?? 'epics')).toEqual(['epics']);
    expect(asked.task).toEqual([]);
  });
});

describe('follow focus', () => {
  const focusedOther = () => ({
    ...listing([option(), { ...OTHER, focused: true }]),
    focus: { name: 'other', workspaceId: 'ws-other', matches: 1 },
  });

  it('switches to the focused workspace while following, and keeps a pick once the person chooses', async () => {
    const { state, asked } = panel({ workspaces: focusedOther }, { selection: CHOSEN });
    await state.refresh();
    expect(state.selection.get()?.id).toBe('ws-other');
    expect(asked.tasks.at(-1)?.selection.id).toBe('ws-other');

    await state.chooseWorkspace('ws-app');
    expect(state.followFocus.get()).toBe(false);
    await state.focusChanged();
    expect(state.selection.get()?.id).toBe('ws-app');

    await state.setFollow(true);
    expect(state.selection.get()?.id).toBe('ws-other');
  });

  it('says so when the focused workspace cannot be read here', async () => {
    const { state } = panel(
      {
        workspaces: () => ({
          ...listing([option(), { ...REMOTE, focused: true }]),
          focus: { name: 'server', workspaceId: 'ws-ssh', matches: 1 },
        }),
      },
      { selection: CHOSEN },
    );
    await state.refresh();
    expect(state.selection.get()?.id).toBe('ws-app');
    expect(state.notice.get()).toMatch(/"server" is not one local workspace/);
  });

  it('loads the summary of the workspace it reads', async () => {
    const { state } = panel({}, { selection: CHOSEN });
    await state.refresh();
    expect(state.summary.get()).toEqual(SUMMARY);
  });
});

describe('task writes', () => {
  /** A panel with task T101 open. */
  async function opened(answers: Answers = {}) {
    const made = panel({ tasks: () => page(['T100']), ...answers }, { selection: CHOSEN });
    await made.state.refresh();
    await made.state.selectTask({ key: 'T100>T101' });
    return made;
  }

  it('starts and notes at once, then reloads the workspace', async () => {
    const { state, asked } = await opened();
    const before = asked.tasks.length;
    await state.requestAction('start');
    await state.requestAction('note', 'Halfway there');
    expect(asked.actions).toEqual([
      { selection: CHOSEN, taskId: 'T101', action: 'start' },
      { selection: CHOSEN, taskId: 'T101', action: 'note', text: 'Halfway there' },
    ]);
    expect(asked.tasks.length).toBeGreaterThan(before);
    expect(state.writeResult.get()).toEqual({ ok: true, message: 'Added a note to T101.' });
  });

  it('holds complete, block and launch until confirmed, and runs nothing when dismissed', async () => {
    const { state, asked } = await opened();
    await state.requestAction('complete');
    expect(state.confirming.get()).toEqual({ kind: 'action', action: 'complete', taskId: 'T101' });
    expect(asked.actions).toEqual([]);
    state.dismiss();
    expect(state.confirming.get()).toBeNull();

    await state.requestAction('block', 'Waiting on T102');
    await state.confirm();
    expect(asked.actions).toEqual([
      { selection: CHOSEN, taskId: 'T101', action: 'block', text: 'Waiting on T102' },
    ]);

    state.requestLaunch('codex');
    expect(asked.launches).toBe(0);
    await state.confirm();
    expect(asked.launches).toBe(1);
    expect(state.writeResult.get()).toEqual({ ok: true, message: 'Launched codex on T101.' });
  });

  it('shows a failed write as a message', async () => {
    const { state } = await opened({ action: () => failed('timeout') });
    await state.requestAction('start');
    expect(state.writeResult.get()).toEqual({ ok: false, message: 'timeout' });
    expect(state.writing.get()).toBe(false);
  });

  it('asks for nothing when no task is open', async () => {
    const { state, asked } = panel({}, { selection: CHOSEN });
    await state.refresh();
    await state.requestAction('start');
    state.requestLaunch('claude');
    expect(asked.actions).toEqual([]);
    expect(state.confirming.get()).toBeNull();
  });

  it('names each write in words', () => {
    expect(describeWrite({ kind: 'action', action: 'start', taskId: 'T1' })).toBe('Started T1.');
    expect(describeWrite({ kind: 'action', action: 'complete', taskId: 'T1' })).toBe(
      'Completed T1.',
    );
    expect(describeWrite({ kind: 'launch', agent: 'claude', taskId: 'T1' })).toBe(
      'Launched claude on T1.',
    );
  });
});

describe('panel views', () => {
  const cell: CellFactory = <T>(initial: T) => {
    let value = initial;
    return {
      get: () => value,
      set: (next: T) => {
        value = next;
      },
    };
  };

  it('knows its four tabs and ignores anything else', () => {
    expect(['tasks', 'waves', 'portfolio', 'agents', 'other'].map(isPanelView)).toEqual([
      true,
      true,
      true,
      true,
      false,
    ]);
    const views = createViewState(cell, {
      waves: async () => failed('timeout'),
      portfolio: async () => failed('timeout'),
      openWorkspace: async () => ({ ok: true }),
      agents: async () => failed('timeout'),
      resume: async () => failed('timeout'),
    });
    views.show('portfolio');
    views.show('elsewhere');
    expect(views.view.get()).toBe('portfolio');
  });

  it('drops the answer of a load that a newer load replaced', async () => {
    const slow = deferred<CleoFailure>();
    let calls = 0;
    const views = createViewState(cell, {
      waves: async () => failed('timeout'),
      portfolio: async () => {
        calls += 1;
        return calls === 1
          ? slow.promise
          : { ok: true as const, projects: [], total: 0, truncated: false };
      },
      openWorkspace: async () => ({ ok: true }),
      agents: async () => failed('timeout'),
      resume: async () => failed('timeout'),
    });
    const first = views.loadPortfolio();
    await views.loadPortfolio();
    slow.resolve(failed('cli-error'));
    await first;
    expect(views.portfolio.failure.get()).toBeNull();
    expect(views.portfolio.data.get()).toMatchObject({ ok: true, total: 0 });
  });

  it('reports opening a workspace and resuming a session, then reloads the agents', async () => {
    let agentReads = 0;
    const views = createViewState(cell, {
      waves: async () => failed('timeout'),
      portfolio: async () => failed('timeout'),
      openWorkspace: async () => failed('workspace-unavailable'),
      agents: async () => {
        agentReads += 1;
        return failed('timeout');
      },
      resume: async () => ({ ok: true, terminalId: 't', started: false }),
    });
    await views.openWorkspace('ws-gone');
    expect(views.message.get()).toEqual({ ok: false, text: 'workspace-unavailable' });
    await views.resume(CHOSEN, 's1', 'codex');
    expect(views.message.get()).toEqual({
      ok: true,
      text: 'An Orca terminal already runs that session.',
    });
    expect(agentReads).toBe(1);
  });
});

/** What stands in for Orca between the worker and the panel. */
const orca = vi.hoisted(() => {
  const state = {
    listeners: new Map<string, Set<Parameters<PluginBridgeApi['on']>[1]>>(),
    handlers: new Map<string, Parameters<PanelsApi['handle']>[1]>(),
    commands: new Map<string, Parameters<OrcaWorkerApi['commands']['register']>[1]>(),
    posts: [] as Parameters<PanelsApi['post']>[],
    hostCalls: [] as string[],
    requests: [] as string[],
    events: [] as string[],
    hooks: [] as string[],
    statusBar: [] as unknown[],
    workspaces: [] as HostWorkspace[],
    workspaceRead: Promise.resolve(),
  };
  const unused = () => {
    throw new Error('Unexpected Orca API call');
  };
  const node = (...[type, props]: Parameters<typeof import('orca/jsx-runtime').jsx>) => ({
    $$typeof: Symbol.for('orca.element'),
    type,
    props,
  });
  return {
    state,
    /** What JSX compiles to: a plain `{ type, props }` node. */
    jsxRuntime: { jsx: node, jsxs: node, jsxDEV: node, Fragment: 'Fragment' },
    /** The `orca` object Orca passes to the worker's `activate`. */
    workerApi: {
      api: { major: 1, minor: 3 },
      grantedCapabilities: ['workspace:read'],
      log: unused,
      events: {
        on: ((event: string) => {
          state.events.push(event);
          return { dispose: () => undefined };
        }) as OrcaWorkerApi['events']['on'],
      },
      hooks: {
        on: ((event: string) => {
          state.hooks.push(event);
          return { dispose: () => undefined };
        }) as OrcaWorkerApi['hooks']['on'],
      },
      storage: {
        get: unused,
        set: unused,
        delete: unused,
        keys: unused,
        onDidChange: unused,
      },
      settings: {
        get: async () => ({}),
        set: unused,
        onDidChange: () => ({ dispose: () => undefined }),
      },
      secrets: {
        get: unused,
        set: unused,
        delete: unused,
      },
      host: {
        has: unused,
        async call<M extends HostMethodFor<'worker'>>(
          method: M,
          ..._args: HostCallArgs<M>
        ): Promise<HostResult<M>> {
          state.hostCalls.push(method);
          if (method === 'workspace.list') {
            await state.workspaceRead;
            return { workspaces: state.workspaces, truncated: false } as HostResult<M>;
          }
          if (method === 'workspace.readContext') return null as HostResult<M>;
          if (method === 'statusBar.update') {
            state.statusBar.push(_args[0]);
            return { ok: true } as HostResult<M>;
          }
          return unused();
        },
      },
      panels: {
        handle: ((name: string, handler: Parameters<PanelsApi['handle']>[1]) => {
          state.handlers.set(name, handler);
          return { dispose: () => state.handlers.delete(name) };
        }) as PanelsApi['handle'],
        post: (...[event, payload = null]: Parameters<PanelsApi['post']>) => {
          state.posts.push([event, payload]);
          for (const listener of state.listeners.get(event) ?? []) listener(payload);
        },
      },
      commands: {
        register: (id: string, run: Parameters<OrcaWorkerApi['commands']['register']>[1]) => {
          state.commands.set(id, run);
          return { dispose: () => state.commands.delete(id) };
        },
      },
    } satisfies OrcaWorkerApi,
    /** The `plugin` bridge a panel imports from `orca`. */
    plugin: {
      request: async (...[name, input, options]: Parameters<PluginBridgeApi['request']>) => {
        state.requests.push(name);
        const handler = state.handlers.get(name);
        if (!handler) throw Object.assign(new Error(name), { code: 'unknown_method' });
        return handler(input, {
          signal: options?.signal ?? new AbortController().signal,
          panel: { id: 'tasks', surface: 'panel', contributionId: 'tasks' },
        });
      },
      on: (event: string, listener: Parameters<PluginBridgeApi['on']>[1]) => {
        const listeners =
          state.listeners.get(event) ?? new Set<Parameters<PluginBridgeApi['on']>[1]>();
        state.listeners.set(event, listeners.add(listener));
        return { dispose: () => listeners.delete(listener) };
      },
    },
  };
});

// The panel runtime Orca provides: atoms are plain boxes and every catalog component is its
// own name, so JSX builds a tree of `{ type, props }` nodes.
vi.mock('orca', () => {
  const tags = [
    'Badge',
    'Button',
    'Callout',
    'EmptyState',
    'Heading',
    'KeyValue',
    'List',
    'ListItem',
    'RelativeTime',
    'Row',
    'Select',
    'Spinner',
    'Stack',
    'Switch',
    'Tab',
    'Table',
    'Tabs',
    'Text',
    'Textarea',
    'Tree',
  ];
  function atom<T>(initial: T): Atom<T>;
  function atom<T>(key: string, initial: T, options?: AtomOptions<T>): Atom<T>;
  function atom<T>(...args: [initial: T] | [key: string, initial: T, options?: AtomOptions<T>]) {
    return { __orcaAtom: args.length === 1 ? args[0] : args[1], __orcaWritable: true };
  }
  return {
    ...Object.fromEntries(tags.map((tag) => [tag, tag])),
    atom,
    read: <T>(box: ReadonlyAtom<T>) => box.__orcaAtom,
    set: <T>(box: Atom<T>, value: T) => {
      Object.assign(box, { __orcaAtom: value });
    },
    plugin: orca.plugin,
  };
});

vi.mock('orca/jsx-runtime', () => orca.jsxRuntime);
vi.mock('orca/jsx-dev-runtime', () => orca.jsxRuntime);

const workspace = (id: string, name: string): HostWorkspace => ({
  id,
  kind: 'worktree',
  name,
  path: `/work/${name}`,
  branch: 'main',
  hostId: 'local',
});

/** Ends the poll loop of the worker the last test started. */
let stopWorker: () => void = () => undefined;

/** Loads fresh copies of the two files Orca loads, and opens the panel. */
async function openPlugin() {
  vi.resetModules();
  const worker = await import('../../orca-plugin/src/worker.ts');
  const panel = await import('../../orca-plugin/src/panel.tsx');
  worker.default(orca.workerApi);
  stopWorker = worker.deactivate;
  const subscriptions: PanelContext['subscriptions'] = [];
  const signal = new AbortController().signal;
  const cleanup = panel.setup({
    subscriptions,
    signal,
    visible: { __orcaAtom: true },
    panel: { id: 'tasks' },
  });
  return {
    /** What the panel draws now, as text. */
    drawn: () => JSON.stringify(panel.default()),
    /** What Orca does when the panel closes. */
    close: () => {
      for (const subscription of subscriptions) subscription.dispose();
      cleanup();
    },
    /** Workspace lists the panel asked for (the worker's own polls also list). */
    lists: () => orca.state.requests.filter((name) => name === 'cleo.workspaces').length,
  };
}

describe('worker to panel bridge', () => {
  beforeEach(() => {
    orca.state.listeners.clear();
    orca.state.handlers.clear();
    orca.state.commands.clear();
    orca.state.posts.length = 0;
    orca.state.hostCalls.length = 0;
    orca.state.requests.length = 0;
    orca.state.events.length = 0;
    orca.state.hooks.length = 0;
    orca.state.statusBar.length = 0;
    orca.state.workspaces = [workspace('ws-app', 'app')];
    orca.state.workspaceRead = Promise.resolve();
  });

  afterEach(() => stopWorker());

  it('registers the panel handlers, the commands, the events and the launch hook', async () => {
    await openPlugin();
    expect([...orca.state.handlers.keys()].sort()).toEqual([
      'cleo.action',
      'cleo.agents',
      'cleo.launch',
      'cleo.openWorkspace',
      'cleo.portfolio',
      'cleo.resume',
      'cleo.summary',
      'cleo.task',
      'cleo.tasks',
      'cleo.waves',
      'cleo.workspaces',
    ]);
    expect([...orca.state.commands.keys()]).toEqual([
      'cleo.refresh',
      'cleo.openPortfolio',
      'cleo.startFocusedTask',
      'cleo.completeFocusedTask',
    ]);
    expect(orca.state.events).toEqual(['workspace.changed', 'agent.status.changed']);
    expect(orca.state.hooks).toEqual(['agent.launch.before']);
  });

  it('puts a status bar item up on start, saying why it has no task', async () => {
    await openPlugin();
    await vi.waitFor(() => expect(orca.state.statusBar.length).toBeGreaterThan(0));
    expect(orca.state.statusBar[0]).toEqual({
      id: 'current-task',
      text: 'CLEO',
      tooltip: 'No workspace is focused.',
      tone: 'neutral',
      icon: 'layers',
    });
  });

  it('the portfolio command asks the open panel to show the portfolio tab', async () => {
    await openPlugin();
    orca.state.commands.get('cleo.openPortfolio')?.(undefined, {
      signal: new AbortController().signal,
    });
    expect(orca.state.posts).toEqual([['cleo.view', { view: 'portfolio' }]]);
  });

  it('draws the workspaces the worker reads from Orca when the panel opens', async () => {
    const plugin = await openPlugin();
    await vi.waitFor(() => expect(plugin.drawn()).toContain('"label":"app"'));
    expect(plugin.lists()).toBe(1);
    expect(orca.state.hostCalls).toContain('workspace.readContext');
    expect(plugin.drawn()).toContain('"label":"Follow the focused workspace"');
  });

  it('the refresh command posts to the open panel, which reloads and draws the update', async () => {
    const plugin = await openPlugin();
    await vi.waitFor(() => expect(plugin.drawn()).toContain('"label":"app"'));
    expect(plugin.drawn()).not.toContain('second');

    orca.state.workspaces = [workspace('ws-app', 'app'), workspace('ws-second', 'second')];
    const shown = orca.state.commands.get('cleo.refresh')?.(undefined, {
      signal: new AbortController().signal,
    });

    expect(typeof shown).toBe('string');
    expect(orca.state.posts).toHaveLength(1);
    expect(orca.state.posts[0]).toEqual(['cleo.refresh', { requestedAt: expect.any(Number) }]);
    await vi.waitFor(() => expect(plugin.drawn()).toContain('"label":"second"'));
    expect(plugin.lists()).toBe(2);
  });

  it('a closed panel no longer hears the refresh command', async () => {
    const plugin = await openPlugin();
    await vi.waitFor(() => expect(plugin.drawn()).toContain('"label":"app"'));
    expect(orca.state.listeners.get('cleo.refresh')?.size).toBe(1);

    plugin.close();
    expect(orca.state.listeners.get('cleo.refresh')?.size).toBe(0);

    orca.state.workspaces = [workspace('ws-second', 'second')];
    orca.state.commands.get('cleo.refresh')?.(undefined, { signal: new AbortController().signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(orca.state.posts).toHaveLength(1);
    expect(plugin.lists()).toBe(1);
    expect(plugin.drawn()).not.toContain('second');
  });

  it('closing the panel drops the answer of a read still in flight', async () => {
    const held = deferred<void>();
    const plugin = await openPlugin();
    await vi.waitFor(() => expect(plugin.drawn()).toContain('"label":"app"'));

    orca.state.workspaces = [workspace('ws-second', 'second')];
    orca.state.workspaceRead = held.promise;
    try {
      orca.state.commands.get('cleo.refresh')?.(undefined, {
        signal: new AbortController().signal,
      });
      plugin.close();
      held.resolve();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(plugin.drawn()).not.toContain('second');
    } finally {
      held.resolve();
    }
  });
});
