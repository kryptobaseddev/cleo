/** CLEO cockpit worker. Only Orca's current local workspace can drive the status bar. */
import { createHash } from 'node:crypto';
import type { OrcaWorkerApi } from 'orca/worker';
import { registerActions, registerAddProject } from './actions.ts';
import { registerAgents } from './agents.ts';
import { binding, syncCard } from './cards.ts';
import { createHandlers } from './handlers.ts';
import { createPortfolio } from './portfolio.ts';

import { registerWaves } from './waves.ts';
import { isLocalHost } from './workspaces.ts';

let timer: ReturnType<typeof setTimeout> | undefined;

/** Stop the focused-task poll when Orca unloads this worker. */
export function deactivate(): void {
  clearTimeout(timer);
  timer = undefined;
}

/** Register the worker once per Orca activation. */
export default function activate(orca: OrcaWorkerApi): void {
  const refresh = () => orca.panels.post('cleo.refresh', { requestedAt: Date.now() });
  const portfolio = createPortfolio(orca, refresh);
  const source = {
    list: (signal: AbortSignal) => orca.host.call('workspace.list', undefined, { signal }),
    focus: (signal: AbortSignal) => orca.host.call('workspace.readContext', undefined, { signal }),
  };
  const handlers = createHandlers(source, portfolio.run);
  orca.panels.handle('cleo.workspaces', (_input, { signal }) => handlers.workspaces(signal));
  orca.panels.handle('cleo.tasks', (input, { signal }) => handlers.tasks(input, signal));
  orca.panels.handle('cleo.task', (input, { signal }) => handlers.task(input, signal));
  orca.panels.handle('cleo.portfolio', (_, { signal }) => portfolio.load(signal));
  registerAgents(orca);
  registerWaves(orca, portfolio.run);

  async function local(id: string | undefined, signal: AbortSignal) {
    if (!id) return;
    const { workspaces, truncated } = await source.list(signal);
    const matches = workspaces.filter((w) => w.id === id);
    const row = matches[0];
    if (!truncated && matches.length === 1 && row && isLocalHost(row.hostId)) return row;
  }

  let statusRead: AbortController | undefined;
  type LocalRow = NonNullable<Awaited<ReturnType<typeof local>>>;
  const launches = new Map<
    string,
    { row: LocalRow; taskId: string | null; expires: number; pending: Promise<string | null> }
  >();
  async function remember(row: LocalRow) {
    const old = launches.get(row.id);
    if (
      old &&
      old.expires > Date.now() &&
      old.row.path === row.path &&
      old.row.branch === row.branch
    )
      return old.pending;
    const pending = binding(portfolio.run, row);
    const entry = { row, taskId: null as string | null, expires: Date.now() + 45_000, pending };
    launches.set(row.id, entry);
    const taskId = await pending;
    if (launches.get(row.id) !== entry) return null;
    entry.taskId = taskId;
    entry.expires = Date.now() + 60_000;
    if (!taskId) launches.delete(row.id);
    return taskId;
  }
  let lastTask: { key: string; status: string } | undefined;
  async function watch(row: LocalRow, signal: AbortSignal) {
    const taskId = await remember(row);
    if (!taskId || signal.aborted) return;
    const detail = await handlers.task({ selection: row, taskId }, signal);
    if (signal.aborted || !detail.ok || detail.task.id !== taskId) return;
    const { title, status } = detail.task;
    const key = JSON.stringify([row.id, row.path, taskId]);
    const previous = lastTask;
    lastTask = { key, status };
    await orca.host.call(
      'statusBar.update',
      { id: 'summary', tooltip: `${taskId} · ${status} · ${title.slice(0, 120)}` },
      { signal },
    );
    if (previous?.key === key && previous.status !== status && !signal.aborted) {
      refresh();
      await orca.host.call('notifications.show', {
        title: `CLEO · ${taskId}`,
        body: `${previous.status} → ${status} · ${title.slice(0, 120)}`,
      });
    }
  }
  async function updateStatus(reload = false) {
    deactivate();
    statusRead?.abort();
    statusRead = new AbortController();
    const { signal } = statusRead;
    const id = 'summary';
    try {
      const row = await local((await source.focus(signal))?.workspaceId, signal);
      if (!row) {
        if (!signal.aborted) await orca.host.call('statusBar.update', { id, visible: false });
        return;
      }
      if (signal.aborted) return;
      if (reload) portfolio.invalidate(row.path);
      if (row.kind === 'worktree') void watch(row, signal).catch(() => undefined);
      const [summary, live] = await Promise.all([
        portfolio.summary(row.path, signal),
        orca.host.call('agents.list', { workspaceId: row.id }, { signal }),
      ]);
      if (signal.aborted) return;
      const waiting = live.agents.filter(
        (a) => a.state === 'waiting' || a.state === 'blocked',
      ).length;
      await orca.host.call('statusBar.update', {
        id,
        visible: true,
        icon: 'layers',
        tone: waiting ? 'danger' : 'neutral',
        text: `${summary.ready ?? '–'} ready · ${summary.blocked ?? '–'} blocked · ${waiting} need you`,
        tooltip: `${row.name} · CLEO tasks and agents waiting in this workspace`,
      });
    } catch {
      if (!signal.aborted)
        await orca.host.call('statusBar.update', { id, visible: false }).catch(() => undefined);
    } finally {
      if (!signal.aborted) {
        const configured = await orca.settings.get('pollSeconds').catch(() => undefined);
        const seconds =
          typeof configured === 'number' && configured >= 10 && configured <= 600 ? configured : 60;
        if (!signal.aborted) timer = setTimeout(() => void updateStatus(), seconds * 1000);
      }
    }
  }
  function changed() {
    launches.clear();
    portfolio.invalidate();
    refresh();
    void updateStatus();
  }
  const act = registerActions(
    orca,
    async (selection, taskId) => {
      portfolio.invalidate(selection.path);
      return syncCard(orca, portfolio.run, selection, taskId);
    },
    changed,
  );
  registerAddProject(orca, portfolio, changed);
  orca.settings.onDidChange(changed);
  orca.commands.register('cleo.addProject', () => {
    orca.panels.post('cleo.refresh', { requestedAt: Date.now(), portfolio: true });
    return 'Choose Add to Orca in the CLEO Portfolio panel.';
  });
  orca.commands.register('cleo.refresh', () => {
    changed();
    return 'CLEO: refresh sent to the open CLEO Tasks panel.';
  });
  let confirmation: { key: string; expires: number } | undefined;
  for (const action of ['open', 'verify', 'dispatch', 'board', 'start', 'complete'] as const) {
    orca.commands.register('cleo.' + action, async (_, { signal }) => {
      const row = await local((await source.focus(signal))?.workspaceId, signal);
      if (!row) return 'Focus a local CLEO worktree.';
      if (action === 'board') return (await act(row, '', 'board', signal)).message;
      const taskId = await remember(row);
      const latest = await local((await source.focus(signal))?.workspaceId, signal);
      if (
        !latest ||
        latest.id !== row.id ||
        latest.path !== row.path ||
        latest.branch !== row.branch ||
        !taskId ||
        signal.aborted
      )
        return 'No confirmed CLEO task binding.';
      if (action === 'complete') {
        const key = JSON.stringify([row.id, row.path, row.branch, taskId]);
        if (confirmation?.key !== key || confirmation.expires < Date.now()) {
          confirmation = { key, expires: Date.now() + 10000 };
          return `Run Complete Focused Task again within 10 seconds to complete ${taskId}. CLEO may prune its safe worktree.`;
        }
        confirmation = undefined;
        return (await act(row, taskId, action, signal, undefined, true)).message;
      }
      if (action !== 'open') return (await act(row, taskId, action, signal)).message;
      orca.panels.post('cleo.refresh', { requestedAt: Date.now(), taskId, workspaceId: row.id });
      return `Showing ${taskId} in the CLEO panel.`;
    });
  }
  orca.events.on('workspace.changed', ({ context }) => {
    const previous = context?.workspaceId ? launches.get(context.workspaceId) : undefined;
    if (previous && previous.row.branch !== context?.branch) launches.delete(previous.row.id);
    refresh();
    void updateStatus(true);
  });
  orca.events.on('workspace.created', changed);
  orca.events.on('workspace.removed', changed);
  const lastState = new Map<string, string>();
  orca.events.on('agent.status.changed', async (event) => {
    const row = await local(
      event.workspaceListId ?? event.workspaceId ?? undefined,
      AbortSignal.timeout(3000),
    );
    if (!row) return;
    const key = JSON.stringify([row.id, event.paneKey, event.sessionId]);
    const state = event.mainAgent?.state ?? event.state;
    if (lastState.get(key) === state) return;
    if (lastState.size >= 500) lastState.delete(lastState.keys().next().value ?? '');
    lastState.set(key, state);
    portfolio.invalidate(row.path);
    launches.delete(row.id);
    refresh();
    void updateStatus();
    const taskId = await remember(row);
    if (!taskId || lastState.get(key) !== state) return;
    if (state !== 'working')
      await orca.host
        .call('notifications.show', {
          title: `CLEO · ${taskId}`,
          body: `${row.name} · Agent ${state}. Check CLEO for verified task status.`,
        })
        .catch(() => undefined);
    if (row.kind === 'worktree' && (await orca.settings.get('syncCards')) === true) {
      await syncCard(orca, portfolio.run, row, taskId);
    }
  });
  orca.hooks.on('agent.launch.before', async (event, next) => {
    const entry = event.workspaceId ? launches.get(event.workspaceId) : undefined;
    if (
      !entry?.taskId ||
      entry.expires <= Date.now() ||
      event.workspaceKind !== 'worktree' ||
      event.env.CLEO_TASK_ID
    )
      return next(event);
    const current = await local(entry.row.id, AbortSignal.timeout(800)).catch(() => undefined);
    if (
      !current ||
      current.path !== entry.row.path ||
      current.branch !== entry.row.branch ||
      launches.get(current.id) !== entry
    )
      return next(event);
    const project = (current.project || 'cleo')
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .slice(0, 20);
    const suffix = createHash('sha256')
      .update(current.projectId || current.path)
      .digest('hex')
      .slice(0, 6);
    const persona = `${project.slice(0, 14)}-${suffix}-${entry.taskId.toLowerCase()}-worker`;
    return next({
      ...event,
      env: {
        ...event.env,
        CLEO_TASK_ID: entry.taskId,
        ...(!event.env.MBX_AGENT && /^[a-z][a-z0-9-]{1,39}$/.test(persona)
          ? { MBX_AGENT: persona }
          : {}),
      },
    });
  });
}
