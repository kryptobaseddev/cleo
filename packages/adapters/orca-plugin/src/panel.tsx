/**
 * CLEO panel of the Orca plugin (T14462, T14451). Four tabs:
 *
 * - Tasks: the CLEO project of the focused (or chosen) local workspace, its
 *   epics and tasks, and the open task's acceptance, evidence and claim, with
 *   the task actions (start, complete, block, add a note, launch an agent).
 * - Waves: the dependency waves of the open epic.
 * - Portfolio: every registered CLEO project, counted; a row opens its workspace.
 * - Agents: the agents and past sessions of the workspace; resume a session.
 *
 * This file only draws. What is read when, and which answer may still be drawn,
 * is decided in `panel-state.ts` and `panel-views.ts`; here their cells become
 * Orca atoms and their requests become `plugin.request` to the plugin worker,
 * which runs the bounded `cleo` calls and the Orca host calls. Orca loads this
 * file as written: no build step.
 */

import {
  atom,
  Badge,
  Button,
  Callout,
  EmptyState,
  Heading,
  KeyValue,
  List,
  ListItem,
  type PanelContext,
  plugin,
  RelativeTime,
  Row,
  read,
  Select,
  Spinner,
  Stack,
  Switch,
  set,
  Tab,
  Table,
  Tabs,
  Text,
  Textarea,
  Tree,
  type TreeItem,
} from 'orca';
import {
  CONFIRMED_ACTIONS,
  createPanelState,
  KEY_SEPARATOR,
  type PendingConfirm,
  STATUS_OPTIONS,
} from './panel-state.ts';
import { createViewState, PANEL_VIEWS } from './panel-views.ts';
import type {
  AgentsView,
  CleoFailure,
  CleoFailureCode,
  Portfolio,
  ProjectSummary,
  TaskDetail,
  TaskRow,
  WavePlan,
  WorkspaceList,
  WorkspaceOption,
  WorkspaceSelection,
} from './protocol.ts';

/** Heading shown for each failure code. */
const FAILURE_TITLES: Record<CleoFailureCode, string> = {
  'cleo-missing': 'CLEO CLI not found',
  'not-a-project': 'Not a CLEO project',
  timeout: 'CLEO did not answer in time',
  cancelled: 'Read cancelled',
  'malformed-envelope': 'CLEO answered in an unexpected format',
  'output-too-large': 'Answer too large',
  'cli-error': 'CLEO reported an error',
  'workspace-unavailable': 'Workspace not available',
  'workspace-remote': 'Remote workspace',
  'workspace-changed': 'Workspace changed',
  'invalid-request': 'Request refused',
  'host-error': 'Orca could not complete the request',
};

/** How each task action is named on its button and in its confirmation. */
const ACTION_LABELS = {
  start: 'Start',
  complete: 'Complete',
  block: 'Block',
  note: 'Add note',
} as const;

/** Backs one piece of panel state with an Orca atom; a `persistKey` keeps it between runs. */
function atomCell<T>(initial: T, persistKey?: string) {
  const store =
    persistKey === undefined ? atom(initial) : atom(persistKey, initial, { persist: 'plugin' });
  return { get: () => read(store), set: (value: T) => set(store, value) };
}

/** The panel's state and actions, bound to Orca atoms and to the plugin worker. */
const state = createPanelState(atomCell, {
  workspaces: (signal) => plugin.request('cleo.workspaces', undefined, { signal }),
  tasks: (input, signal) => plugin.request('cleo.tasks', input, { signal }),
  task: (input, signal) => plugin.request('cleo.task', input, { signal }),
  summary: (input, signal) => plugin.request('cleo.summary', input, { signal }),
  action: (input, signal) => plugin.request('cleo.action', input, { signal, timeoutMs: 60_000 }),
  launch: (input, signal) => plugin.request('cleo.launch', input, { signal }),
});

/** The Waves, Portfolio and Agents tabs, bound the same way. */
const views = createViewState(atomCell, {
  waves: (input, signal) => plugin.request('cleo.waves', input, { signal }),
  portfolio: (signal) =>
    plugin.request('cleo.portfolio', undefined, { signal, timeoutMs: 120_000 }),
  openWorkspace: (input, signal) => plugin.request('cleo.openWorkspace', input, { signal }),
  agents: (input, signal) => plugin.request('cleo.agents', input, { signal }),
  resume: (input, signal) => plugin.request('cleo.resume', input, { signal }),
});

/** The text typed for a note or a block reason. */
const draft = atomCell('');

/** The agent "launch on task" starts. */
const launchAgent = atomCell('claude');

/** The epic the Waves tab shows: the open task when it is an epic, else its parent. */
function waveEpic(): string | null {
  const task = state.detail.get()?.task;
  if (task === undefined) return null;
  return task.type === 'epic' || task.type === 'saga' ? task.id : task.parentId;
}

/** Loads what a tab shows when it is opened. */
function openView(view: string): void {
  views.show(view);
  const chosen = state.selection.get();
  const shown = views.view.get();
  if (shown === 'portfolio') void views.loadPortfolio();
  if (shown === 'agents' && chosen) void views.loadAgents(chosen);
  const epic = waveEpic();
  if (shown === 'waves' && chosen && epic) void views.loadWaves(chosen, epic);
}

/**
 * Runs once before the first render: listens to the worker, and loads the
 * first view. The returned cleanup stops the reads in flight when the panel
 * closes.
 *
 * @param ctx - Orca's panel context.
 */
export function setup(ctx: PanelContext): () => void {
  ctx.subscriptions.push(
    plugin.on('cleo.refresh', () => void state.refresh()),
    plugin.on('cleo.focus', () => void state.focusChanged()),
    plugin.on('cleo.changed', () => void state.refresh()),
    plugin.on('cleo.view', ({ view }) => openView(view)),
    plugin.on('cleo.agents', () => {
      const chosen = state.selection.get();
      if (views.view.get() === 'agents' && chosen) void views.loadAgents(chosen);
    }),
  );
  void state.refresh().then(() => openView(views.view.get()));
  return () => {
    state.dispose();
    views.dispose();
  };
}

/** One task as a tree item, with its loaded children below it. */
function treeItem(row: TaskRow, parentKey: string | null): TreeItem {
  const key = parentKey === null ? row.id : `${parentKey}${KEY_SEPARATOR}${row.id}`;
  const item: TreeItem = {
    key,
    label: `${row.id} ${row.title}`,
    description: `${row.status} · ${row.type}`,
    icon: row.type === 'epic' || row.type === 'saga' ? 'layers' : 'file-text',
  };
  const page = state.children.get()[row.id];
  if (page === undefined) {
    const expandable =
      row.type === 'epic' || row.type === 'saga' || state.parents.get().includes(row.id);
    return { ...item, hasChildren: expandable };
  }
  const items = page.tasks.map((child) => treeItem(child, key));
  if (page.truncated) {
    const hidden = Math.max(page.matched - page.tasks.length, 0);
    items.push({
      key: `${key}${KEY_SEPARATOR}more`,
      label: `${hidden} more children not shown`,
      icon: 'more',
      disabled: true,
    });
  }
  return { ...item, children: items };
}

/** A failure, and whether older data is still drawn below it. */
function failureCallout(failed: CleoFailure, stale: boolean) {
  return (
    <Callout tone="danger" title={FAILURE_TITLES[failed.code]} icon="error">
      <Text>{failed.message}</Text>
      {stale ? (
        <Text muted size="xs">
          Showing what was loaded before.
        </Text>
      ) : null}
    </Callout>
  );
}

/** The workspace picker and what is known about the chosen workspace. */
function workspaceSection(list: WorkspaceList | null, chosen: WorkspaceSelection | null) {
  if (list === null) return null;
  if (list.workspaces.length === 0) {
    return (
      <EmptyState
        title="No workspaces"
        description="Orca lists no workspace. Open a project in Orca, then refresh."
        icon="folder"
      />
    );
  }
  const remote = list.workspaces.filter((workspace) => workspace.blocked === 'remote').length;
  const option = (workspace: WorkspaceOption) => ({
    value: workspace.id,
    label: workspace.focused ? `${workspace.label} (focused)` : workspace.label,
    disabled: workspace.blocked !== null,
  });
  return (
    <Stack gap="sm">
      <Switch
        label="Follow the focused workspace"
        checked={state.followFocus.get()}
        onChange={(on) => void state.setFollow(on)}
      />
      <Select
        label="Workspace"
        placeholder="Choose a workspace"
        value={chosen?.id}
        options={list.workspaces.map(option)}
        onChange={(id) => void state.chooseWorkspace(id)}
      />
      {list.truncated ? (
        <Callout tone="warning" title="Workspace list truncated" icon="warning">
          <Text>Orca listed only part of its workspaces. One you expect may be missing here.</Text>
        </Callout>
      ) : null}
      {list.focus.matches > 1 ? (
        <Callout tone="warning" title="Focused workspace is ambiguous" icon="warning">
          <Text>
            {`"${list.focus.name}" matches ${list.focus.matches} workspaces, so none is chosen for you.`}
          </Text>
        </Callout>
      ) : null}
      {remote > 0 ? (
        <Text muted size="xs">
          {`${remote} remote workspace(s) are listed but cannot be chosen: CLEO is only read on this machine.`}
        </Text>
      ) : null}
      {chosen ? (
        <KeyValue
          label="Chosen workspace"
          items={[
            { label: 'Workspace id', value: chosen.id, code: true },
            { label: 'Host', value: chosen.hostId ?? 'this machine' },
            { label: 'Path', value: chosen.path, code: true },
          ]}
        />
      ) : (
        <Text muted>Choose a workspace to read its CLEO tasks.</Text>
      )}
    </Stack>
  );
}

/** The epic and task tree of the chosen workspace. */
function taskSection(rows: TaskRow[] | null, failed: CleoFailure | null) {
  const page = state.epicPage.get();
  const filter = state.statusFilter.get();
  return (
    <Stack gap="sm">
      <Select
        label="Epic status"
        value={filter}
        options={STATUS_OPTIONS}
        onChange={(value) => void state.chooseStatus(value)}
      />
      {failed ? failureCallout(failed, rows !== null) : null}
      {rows !== null && rows.length === 0 ? (
        <EmptyState
          title="No epics"
          description={`This workspace has no epics with status "${filter}". Try another status.`}
          icon="layers"
        />
      ) : null}
      {rows !== null && rows.length > 0 ? (
        <Tree
          label="CLEO epics and tasks"
          items={rows.map((row) => treeItem(row, null))}
          expanded={state.expanded.get()}
          selected={state.selectedKey.get() ?? undefined}
          maxHeight="lg"
          onToggle={(item) => void state.toggle(item)}
          onSelect={(item) => void state.selectTask(item)}
        />
      ) : null}
      {rows !== null && page?.truncated ? (
        <Callout tone="warning" title="Epic list truncated" icon="warning">
          <Text>{`Showing ${rows.length} of ${page.matched} epics.`}</Text>
          <Button variant="outline" size="sm" onPress={() => void state.loadMore()}>
            Load more
          </Button>
        </Callout>
      ) : null}
    </Stack>
  );
}

/** A timestamp CLEO printed, as a time Orca keeps current; the raw text when unreadable. */
function time(iso: string | null) {
  if (iso === null) return 'unknown';
  const at = Date.parse(iso);
  return Number.isNaN(at) ? iso : <RelativeTime at={at} />;
}

/** Acceptance criteria, evidence gates and worker claim of the selected task. */
function detailSection(shown: TaskDetail) {
  const { task, claim } = shown;
  return (
    <Stack gap="sm">
      <Heading level={3}>{`${task.id} ${task.title}`}</Heading>
      <KeyValue
        label="Task"
        items={[
          { label: 'Status', value: task.status },
          { label: 'Type', value: task.type },
          { label: 'Priority', value: task.priority },
          { label: 'Size', value: task.size },
          { label: 'Stage', value: task.pipelineStage },
          { label: 'Parent', value: task.parentId },
          { label: 'Children', value: task.children },
          { label: 'Next action', value: shown.nextAction },
        ]}
      />
      {task.description ? <Text>{task.description}</Text> : null}
      <Heading level={3}>Acceptance</Heading>
      {shown.acceptance.length === 0 ? (
        <Text muted>No acceptance criteria recorded.</Text>
      ) : (
        <List label="Acceptance criteria">
          {shown.acceptance.map((criterion) => (
            <ListItem key={criterion.alias} title={criterion.alias} description={criterion.text}>
              {criterion.gates.map((gate) => (
                <Badge key={gate} tone="success">
                  {gate}
                </Badge>
              ))}
            </ListItem>
          ))}
        </List>
      )}
      <Heading level={3}>Evidence</Heading>
      {shown.gates.length === 0 ? (
        <Text muted>No evidence gates recorded.</Text>
      ) : (
        <KeyValue
          label={shown.verificationPassed ? 'Gates (verification passed)' : 'Gates'}
          items={shown.gates.map((gate) => ({
            label: gate.gate,
            value: `${gate.passed ? 'passed' : 'not passed'}${gate.atoms ? ` · ${gate.atoms}` : ''}`,
            tone: gate.passed ? ('success' as const) : ('neutral' as const),
          }))}
        />
      )}
      <Heading level={3}>Worker</Heading>
      {claim === null ? (
        <Text muted>No worker holds this task.</Text>
      ) : (
        <Stack gap="xs">
          <KeyValue
            label="Claim"
            items={[
              { label: 'Agent', value: claim.agentId, code: true },
              { label: 'Session', value: claim.sessionId, code: true },
            ]}
          />
          <Text size="xs" muted>
            Claimed {time(claim.claimedAt)} · lease ends {time(claim.leaseExpiresAt)}
          </Text>
        </Stack>
      )}
    </Stack>
  );
}

/** The project of the chosen workspace: its name, counts and current task. */
function summarySection(summary: ProjectSummary | null, failed: CleoFailure | null) {
  if (failed) return failureCallout(failed, summary !== null);
  if (summary === null) return null;
  const { counts, current } = summary;
  return (
    <KeyValue
      label={`CLEO project ${summary.project}`}
      items={[
        { label: 'Current task', value: current ? `${current.id} ${current.title}` : 'none' },
        { label: 'Open', value: counts.open },
        { label: 'Active', value: counts.active },
        {
          label: 'Blocked',
          value: counts.blocked,
          tone: counts.blocked > 0 ? ('warning' as const) : ('neutral' as const),
        },
      ]}
    />
  );
}

/** What a pending write will do, in words. */
function confirmText(write: PendingConfirm): string {
  if (write.kind === 'launch') {
    return `Launch ${write.agent} in this workspace on ${write.taskId}, with CLEO_TASK_ID set?`;
  }
  if (write.action === 'block') return `Mark ${write.taskId} blocked: "${write.text ?? ''}"?`;
  return `Complete ${write.taskId}? CLEO re-checks its evidence gates first.`;
}

/** Start, complete, block, add a note, launch an agent; with the confirmation in line. */
function actionSection(shown: TaskDetail) {
  const busy = state.writing.get();
  const pending = state.confirming.get();
  const result = state.writeResult.get();
  const text = draft.get().trim();
  const agents = views.agents.data.get()?.launchable ?? ['claude', 'codex', 'opencode'];
  return (
    <Stack gap="sm">
      <Heading level={3}>Actions</Heading>
      <Row gap="xs">
        {(['start', 'complete'] as const).map((action) => (
          <Button
            key={action}
            size="sm"
            variant={action === 'start' ? 'solid' : 'outline'}
            disabled={busy || pending !== null}
            onPress={() => void state.requestAction(action)}
          >
            {ACTION_LABELS[action]}
          </Button>
        ))}
      </Row>
      <Textarea
        label="Note or block reason"
        rows={2}
        maxLength={2000}
        value={draft.get()}
        onChange={(value) => draft.set(value)}
      />
      <Row gap="xs">
        {(['note', 'block'] as const).map((action) => (
          <Button
            key={action}
            size="sm"
            variant="outline"
            tone={action === 'block' ? 'warning' : 'neutral'}
            disabled={busy || pending !== null || text === ''}
            onPress={() => {
              void state.requestAction(action, text);
              if (!CONFIRMED_ACTIONS.includes(action)) draft.set('');
            }}
          >
            {ACTION_LABELS[action]}
          </Button>
        ))}
      </Row>
      <Row gap="xs" align="end">
        <Select
          label="Agent"
          value={launchAgent.get()}
          options={agents.map((agent) => ({ value: agent, label: agent }))}
          onChange={(value) => launchAgent.set(value)}
        />
        <Button
          size="sm"
          variant="outline"
          icon="agent"
          disabled={busy || pending !== null}
          onPress={() => state.requestLaunch(launchAgent.get())}
        >
          {`Launch on ${shown.task.id}`}
        </Button>
      </Row>
      {pending ? (
        <Callout tone="warning" title="Confirm" icon="warning">
          <Text>{confirmText(pending)}</Text>
          <Row gap="xs">
            <Button
              size="sm"
              tone="warning"
              onPress={() => {
                void state.confirm();
                if (pending.kind === 'action' && pending.action === 'block') draft.set('');
              }}
            >
              Confirm
            </Button>
            <Button size="sm" variant="ghost" onPress={state.dismiss}>
              Cancel
            </Button>
          </Row>
        </Callout>
      ) : null}
      {result ? (
        <Callout tone={result.ok ? 'success' : 'danger'} icon={result.ok ? 'check' : 'error'}>
          <Text>{result.message}</Text>
        </Callout>
      ) : null}
    </Stack>
  );
}

/** The Tasks tab: workspace, project summary, tree, and the open task with its actions. */
function tasksTab() {
  const list = state.workspaceList.get();
  const listFailure = state.workspaceFailure.get();
  const chosen = state.selection.get();
  const shown = state.detail.get();
  const shownFailure = state.detailFailure.get();
  return (
    <Stack gap="md">
      {listFailure ? failureCallout(listFailure, list !== null) : null}
      {workspaceSection(list, chosen)}
      {chosen ? summarySection(state.summary.get(), state.summaryFailure.get()) : null}
      {chosen ? taskSection(state.epics.get(), state.taskFailure.get()) : null}
      {shownFailure ? failureCallout(shownFailure, shown !== null) : null}
      {shown ? detailSection(shown) : null}
      {shown ? actionSection(shown) : null}
    </Stack>
  );
}

/** The Waves tab: the dependency waves of the open epic. */
function wavesTab(plan: WavePlan | null, failed: CleoFailure | null) {
  const epic = waveEpic();
  if (epic === null) {
    return (
      <EmptyState
        title="No epic open"
        description="Open an epic, or a task of one, in the Tasks tab to see its waves."
        icon="layers"
      />
    );
  }
  return (
    <Stack gap="sm">
      {failed ? failureCallout(failed, plan !== null) : null}
      {plan ? (
        <Text muted size="xs">
          {`${plan.epicId}: ${plan.waves.length} waves, ${plan.totalTasks} tasks${plan.truncated ? ' (only part shown)' : ''}.`}
        </Text>
      ) : null}
      {plan?.waves.map((wave) => (
        <List key={String(wave.number)} label={`Wave ${wave.number} · ${wave.status}`}>
          {wave.tasks.map((task) => (
            <ListItem
              key={task.id}
              title={`${task.id} ${task.title}`}
              description={
                task.blockedBy.length > 0
                  ? `${task.status} · waits on ${task.blockedBy.join(', ')}`
                  : `${task.status}${task.ready ? ' · ready' : ''}`
              }
              icon={task.ready ? 'play' : 'file-text'}
              onPress={() => {
                views.show('tasks');
                void state.selectTask({ key: task.id });
              }}
            />
          ))}
        </List>
      ))}
    </Stack>
  );
}

/** The Portfolio tab: every registered CLEO project, counted. */
function portfolioTab(shown: Portfolio | null, failed: CleoFailure | null) {
  return (
    <Stack gap="sm">
      {failed ? failureCallout(failed, shown !== null) : null}
      {shown?.truncated ? (
        <Text
          muted
          size="xs"
        >{`Showing ${shown.projects.length} of ${shown.total} projects.`}</Text>
      ) : null}
      <Table
        label="CLEO projects"
        loading={views.portfolio.loading.get()}
        emptyText="CLEO's registry lists no projects."
        maxHeight="lg"
        columns={[
          { key: 'name', label: 'Project' },
          { key: 'open', label: 'Open', align: 'end', width: 'xs' },
          { key: 'active', label: 'Active', align: 'end', width: 'xs' },
          { key: 'blocked', label: 'Blocked', align: 'end', width: 'xs' },
          { key: 'orca', label: 'In Orca', width: 'sm', hideBelow: 'sm' },
        ]}
        rows={(shown?.projects ?? []).map((project) => ({
          key: project.projectId,
          disabled: project.workspaceId === null,
          cells: {
            name: project.note ? `${project.name} (${project.note})` : project.name,
            open: project.counts?.open ?? null,
            active: project.counts?.active ?? null,
            blocked: project.counts?.blocked ?? null,
            orca: project.workspaceId ? 'open' : project.inOrca ? 'no workspace' : 'no',
          },
        }))}
        onRowAction={({ key }) => {
          const project = shown?.projects.find((row) => row.projectId === key);
          if (project?.workspaceId) void views.openWorkspace(project.workspaceId);
        }}
      />
      <Text muted size="xs">
        Press Enter or double-click a project to open its Orca workspace.
      </Text>
    </Stack>
  );
}

/** The Agents tab: running agents, and past sessions to resume. */
function agentsTab(shown: AgentsView | null, failed: CleoFailure | null) {
  const chosen = state.selection.get();
  if (chosen === null) return <Text muted>Choose a workspace in the Tasks tab first.</Text>;
  return (
    <Stack gap="sm">
      {failed ? failureCallout(failed, shown !== null) : null}
      <Table
        label="Agents in this workspace"
        emptyText="No agent runs in this workspace."
        loading={views.agents.loading.get()}
        columns={[
          { key: 'agent', label: 'Agent', width: 'sm' },
          { key: 'title', label: 'Title' },
          { key: 'state', label: 'State', width: 'sm' },
          { key: 'since', label: 'Since', width: 'sm', hideBelow: 'sm' },
        ]}
        rows={(shown?.agents ?? []).map((agent) => ({
          key: agent.key,
          cells: {
            agent: agent.agent,
            title: agent.task ?? agent.title,
            state: agent.state,
            since: { type: 'relative', at: agent.since, format: 'short' },
          },
        }))}
      />
      <Heading level={3}>Past sessions</Heading>
      {shown?.sessionsError ? (
        <Text muted size="xs">
          {shown.sessionsError}
        </Text>
      ) : null}
      <List label="Past agent sessions">
        {(shown?.sessions ?? []).map((session) => (
          <ListItem
            key={session.sessionId}
            title={session.title || session.sessionId}
            description={`${session.agent}${session.running ? ' · running' : ''}`}
            icon="agent"
            disabled={!session.resumable}
            onPress={() => void views.resume(chosen, session.sessionId, session.agent)}
          />
        ))}
      </List>
      <Text muted size="xs">
        Press a past session to resume it in a new terminal.
      </Text>
    </Stack>
  );
}

/** The selected tab's content; the others draw nothing, to stay well under Orca's node limit. */
function viewContent() {
  switch (views.view.get()) {
    case 'waves':
      return wavesTab(views.waves.data.get(), views.waves.failure.get());
    case 'portfolio':
      return portfolioTab(views.portfolio.data.get(), views.portfolio.failure.get());
    case 'agents':
      return agentsTab(views.agents.data.get(), views.agents.failure.get());
    default:
      return tasksTab();
  }
}

/**
 * The CLEO panel: toolbar, then the Tasks, Waves, Portfolio and Agents tabs.
 */
export default function Panel() {
  const loading = state.pending.get() > 0;
  const message = state.notice.get();
  const viewMessage = views.message.get();
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>CLEO</Heading>
        <Row gap="xs" align="center">
          {loading ? <Spinner label="Reading CLEO" /> : null}
          <Button variant="ghost" size="sm" icon="stop" disabled={!loading} onPress={state.cancel}>
            Cancel
          </Button>
          <Button
            variant="outline"
            size="sm"
            icon="refresh"
            disabled={loading}
            onPress={() => {
              void state.refresh();
              openView(views.view.get());
            }}
          >
            Refresh
          </Button>
        </Row>
      </Row>
      {message ? (
        <Callout tone="neutral" icon="info">
          <Text>{message}</Text>
        </Callout>
      ) : null}
      {viewMessage ? (
        <Callout
          tone={viewMessage.ok ? 'success' : 'danger'}
          icon={viewMessage.ok ? 'check' : 'error'}
        >
          <Text>{viewMessage.text}</Text>
        </Callout>
      ) : null}
      <Tabs label="CLEO views" value={views.view.get()} onChange={openView}>
        {PANEL_VIEWS.map((view) => (
          <Tab key={view.value} value={view.value} label={view.label}>
            {view.value === views.view.get() ? viewContent() : null}
          </Tab>
        ))}
      </Tabs>
    </Stack>
  );
}
