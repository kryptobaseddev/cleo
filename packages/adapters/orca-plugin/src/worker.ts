/**
 * Worker of the CLEO Orca plugin (T14462, T14451): binds the handlers to
 * Orca's worker API, follows the focused workspace, keeps the status bar item
 * current, and serves the palette commands.
 *
 * Orca loads this file as written; there is no build step. Every Orca call it
 * makes, and the capability each needs, is listed in the plugin README.
 */

import type { HostCallOptions } from 'orca/host';
import type { OrcaWorkerApi } from 'orca/worker';
import { createActionHandler } from './actions.ts';
import { createAgentHandlers, createLaunchRegistry, launchEnvironment } from './agents.ts';
import { type CleoRunner, isRecord, isTaskId, runCleo } from './cleo-cli.ts';
import { createConfirmGate, createFocusWatcher, STATUS_ITEM_ID } from './focus.ts';
import { createHandlers, createWorkspaceResolver } from './handlers.ts';
import { createPortfolioHandlers } from './portfolio.ts';
import type { TaskAction } from './protocol.ts';
import { createReadCache } from './read-cache.ts';
import { DEFAULT_SETTINGS, type PluginSettings, parseSettings } from './settings.ts';
import { isWorkspaceSelection } from './workspaces.ts';

/** Stops the poll timer; set while the worker runs. */
let stopPolling: (() => void) | null = null;

/** Host call options for a signal. */
const withSignal = (signal: AbortSignal): HostCallOptions => ({ signal });

/**
 * Entry point Orca calls once when the worker starts.
 *
 * @param orca - The worker API Orca passes in.
 */
export default function activate(orca: OrcaWorkerApi): void {
  let settings: PluginSettings = DEFAULT_SETTINGS;
  const cache = createReadCache(runCleo);
  const read: CleoRunner = (argv, options) =>
    cache.run(argv, { ...options, bin: settings.cleoPath });
  const write: CleoRunner = (argv, options) =>
    runCleo(argv, { ...options, bin: settings.cleoPath });

  const list = (signal: AbortSignal) =>
    orca.host.call('workspace.list', undefined, withSignal(signal));
  const readFocus = (signal: AbortSignal) =>
    orca.host.call('workspace.readContext', undefined, withSignal(signal));
  const resolver = createWorkspaceResolver({ list });
  const handlers = createHandlers({ list, focus: readFocus }, read);

  const watcher = createFocusWatcher({
    readFocus,
    list,
    run: read,
    statusBar: async (patch) => {
      await orca.host.call('statusBar.update', { id: STATUS_ITEM_ID, ...patch });
    },
    notify: async (title, body) => {
      await orca.host.call('notifications.show', { title, body });
    },
    changed: () => orca.panels.post('cleo.changed', { reason: 'poll' }),
  });

  const act = createActionHandler(resolver, write, (cwd) => {
    cache.invalidate(cwd);
    orca.panels.post('cleo.changed', { reason: 'write' });
    void watcher.poll();
  });

  const portfolio = createPortfolioHandlers(
    {
      projects: (signal) => orca.host.call('project.list', undefined, withSignal(signal)),
      workspaces: list,
      open: async (workspaceId, signal) => {
        await orca.host.call('workspace.open', { workspaceId }, withSignal(signal));
      },
    },
    read,
  );

  const launches = createLaunchRegistry();
  const agents = createAgentHandlers(
    resolver,
    {
      agents: async (workspaceId, signal) =>
        (await orca.host.call('agents.list', { workspaceId }, withSignal(signal))).agents,
      sessions: (workspaceId, signal) =>
        orca.host.call('agent.listSessions', { workspaceId, limit: 20 }, withSignal(signal)),
      resume: (params, signal) => orca.host.call('agent.resume', params, withSignal(signal)),
      launch: (params, signal) => orca.host.call('agent.launch', params, withSignal(signal)),
    },
    launches,
  );

  /** The task the panel last opened, per workspace: what "the focused task" means first. */
  let openTask: { workspaceId: string; taskId: string } | null = null;

  orca.panels.handle('cleo.workspaces', (_input, { signal }) => handlers.workspaces(signal));
  orca.panels.handle('cleo.tasks', (input, { signal }) => handlers.tasks(input, signal));
  orca.panels.handle('cleo.task', (input, { signal }) => {
    const selection: unknown = isRecord(input) ? input['selection'] : null;
    if (isWorkspaceSelection(selection) && isTaskId(input.taskId)) {
      openTask = { workspaceId: selection.id, taskId: input.taskId };
    }
    return handlers.task(input, signal);
  });
  orca.panels.handle('cleo.summary', (input, { signal }) => handlers.summary(input, signal));
  orca.panels.handle('cleo.waves', (input, { signal }) => handlers.waves(input, signal));
  orca.panels.handle('cleo.action', (input, { signal }) => act(input, signal));
  orca.panels.handle('cleo.portfolio', (_input, { signal }) => portfolio.portfolio(signal));
  orca.panels.handle('cleo.openWorkspace', (input, { signal }) =>
    portfolio.openWorkspace(input, signal),
  );
  orca.panels.handle('cleo.agents', (input, { signal }) => agents.agents(input, signal));
  orca.panels.handle('cleo.resume', (input, { signal }) => agents.resume(input, signal));
  orca.panels.handle('cleo.launch', (input, { signal }) => agents.launch(input, signal));

  // A launch from "launch agent on task" gets CLEO_TASK_ID; every other launch passes untouched.
  orca.hooks.on('agent.launch.before', (event, next) => {
    const env = launchEnvironment(launches, event);
    return env === null ? undefined : next({ ...event, env });
  });

  orca.events.on('workspace.changed', ({ context }) => {
    if (!watcher.focusChanged(context)) return;
    orca.panels.post('cleo.focus', { workspaceId: context?.workspaceId ?? null });
    void watcher.poll();
  });
  orca.events.on('agent.status.changed', (event) => {
    orca.panels.post('cleo.agents', { workspaceId: event.workspaceListId ?? null });
  });

  /** The focused workspace and its task: the one the panel has open there, else CLEO's current. */
  async function focusedTask() {
    const snapshot = await watcher.poll();
    const { selection, summary } = snapshot;
    if (selection === null) return { error: snapshot.reason ?? 'No CLEO project is focused.' };
    const taskId =
      openTask?.workspaceId === selection.id ? openTask.taskId : (summary?.current?.id ?? null);
    if (taskId === null)
      return { error: 'The focused workspace has no current or open CLEO task.' };
    return { selection, taskId };
  }

  /** Runs one write on the focused task and says what happened. */
  async function onFocused(action: TaskAction): Promise<string> {
    const focused = await focusedTask();
    if ('error' in focused) return `CLEO: ${focused.error}`;
    const answer = await act(
      { selection: focused.selection, taskId: focused.taskId, action },
      new AbortController().signal,
    );
    return answer.ok
      ? `CLEO: ${action === 'start' ? 'started' : 'completed'} ${focused.taskId}.`
      : `CLEO could not ${action} ${focused.taskId}: ${answer.message}`;
  }

  const confirmations = createConfirmGate();

  orca.commands.register('cleo.refresh', () => {
    cache.invalidate();
    orca.panels.post('cleo.refresh', { requestedAt: Date.now() });
    void watcher.poll();
    return 'CLEO: refresh sent to the open CLEO panel.';
  });
  orca.commands.register('cleo.openPortfolio', () => {
    orca.panels.post('cleo.view', { view: 'portfolio' });
    return 'CLEO: the open CLEO panel now shows the portfolio. Open the CLEO panel if it is closed.';
  });
  orca.commands.register('cleo.startFocusedTask', () => onFocused('start'));
  orca.commands.register('cleo.completeFocusedTask', async () => {
    const focused = await focusedTask();
    if ('error' in focused) return `CLEO: ${focused.error}`;
    if (!confirmations.confirm(`complete:${focused.selection.id}:${focused.taskId}`)) {
      return `CLEO: run "Complete Focused Task" again within 10 seconds to complete ${focused.taskId}.`;
    }
    return onFocused('complete');
  });

  /** Polls now, then every `pollSeconds`, until the worker stops. */
  function schedule(): void {
    stopPolling?.();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const tick = async () => {
      await watcher.poll();
      if (!stopped) timer = setTimeout(() => void tick(), settings.pollSeconds * 1000);
    };
    stopPolling = () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
    };
    void tick();
  }

  const loadSettings = async () => {
    settings = parseSettings(await orca.settings.get().catch(() => ({})));
  };
  orca.settings.onDidChange(() => {
    void loadSettings().then(() => {
      cache.invalidate();
      schedule();
    });
  });
  void loadSettings().then(schedule);
}

/** Called by Orca before the worker stops: ends the poll loop. */
export function deactivate(): void {
  stopPolling?.();
  stopPolling = null;
}
