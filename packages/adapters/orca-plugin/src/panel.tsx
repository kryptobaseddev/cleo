/**
 * CLEO Tasks panel of the Orca plugin (T14462): a focused view of one local
 * workspace's epics, tasks, acceptance criteria, evidence gates and worker claim.
 *
 * This file only draws. What is read when, and which answer may still be drawn,
 * is decided in `panel-state.ts`; here its cells become Orca atoms and its
 * requests become `plugin.request` to the plugin worker, which runs the bounded
 * `cleo` reads. Orca loads this file as written: no build step.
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
  type PluginRequestOutput,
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
  Tabs,
  Text,
  Tree,
  type TreeItem,
} from 'orca';
import { createPanelState, KEY_SEPARATOR, STATUS_OPTIONS } from './panel-state.ts';
import type {
  CleoFailure,
  CleoFailureCode,
  TaskDetail,
  TaskRow,
  WorkspaceList,
  WorkspaceOption,
  WorkspaceSelection,
} from './protocol.ts';
import { TaskControls } from './task-controls.tsx';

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
});

const tab = atomCell('epics', 'view');
const portfolio = atomCell<PluginRequestOutput<'cleo.portfolio'> | null>(null);
const agents = atomCell<PluginRequestOutput<'cleo.agents'> | null>(null);
const waves = atomCell<PluginRequestOutput<'cleo.waves'> | null>(null);
const sending = atomCell(false);
const fetching = atomCell(false);
let section = new AbortController();

function stopSection() {
  section.abort();
  waves.set(null);
  fetching.set(false);
}

/** Only request history or cross-project counts when that tab is visible. */
async function openTab(value: string, epicId?: string) {
  stopSection();
  section = new AbortController();
  const { signal } = section;
  tab.set(value);
  const selection = state.selection.get();
  fetching.set(true);
  try {
    if (value === 'portfolio') {
      portfolio.set(null);
      const result = await plugin.request('cleo.portfolio', undefined, { signal });
      if (!signal.aborted) portfolio.set(result);
    } else if (value === 'task' && selection && epicId) {
      const result = await plugin.request('cleo.waves', { selection, epicId }, { signal });
      if (!signal.aborted) waves.set(result);
    } else if (value === 'agents' && selection) {
      agents.set(null);
      const result = await plugin.request('cleo.agents', { selection }, { signal });
      if (!signal.aborted) agents.set(result);
    }
  } catch (error) {
    if (!signal.aborted) state.notice.set(String(error));
  } finally {
    if (!signal.aborted) fetching.set(false);
  }
}

let revision = 0;
async function refresh(taskId?: string, workspaceId?: string) {
  const current = ++revision;
  if (!['epics', 'task', 'portfolio', 'agents'].includes(tab.get())) tab.set('epics');
  stopSection();
  agents.set(null);
  portfolio.set(null);
  await state.refresh();
  if (current !== revision) return;
  if (
    taskId &&
    workspaceId &&
    state.selection.get()?.id === workspaceId &&
    !state.workspaceFailure.get()
  ) {
    tab.set('task');
    await state.selectTask({ key: taskId });
  } else {
    if (tab.get() === 'task' && !state.selectedKey.get()) tab.set('epics');
    await openTab(tab.get());
  }
}

function cancel() {
  revision++;
  stopSection();
  state.cancel();
}

/** Only an explicit button press reaches a write request. */
async function perform(request: () => Promise<{ message: string }>) {
  if (sending.get() || state.pending.get() || state.workspaceFailure.get()) return;
  sending.set(true);
  const current = revision;
  try {
    const { message } = await request();
    if (current === revision) state.notice.set(message);
  } catch (error) {
    if (current === revision) state.notice.set(String(error));
  } finally {
    sending.set(false);
  }
}

/** Follow the host's latest focused workspace and drop late results on close. */
export function setup(ctx: PanelContext): () => void {
  ctx.subscriptions.push(
    plugin.on('cleo.refresh', ({ taskId, workspaceId, portfolio }) => {
      if (portfolio) tab.set('portfolio');
      void refresh(taskId, workspaceId);
    }),
  );
  void refresh();
  return () => {
    revision++;
    stopSection();
    state.dispose();
  };
}

function portfolioSection() {
  const data = portfolio.get();
  if (!data) return null;
  return (
    <Stack gap="sm">
      {data.error ? (
        <Callout tone="warning">
          <Text>{data.error}</Text>
        </Callout>
      ) : null}
      {!data.error && !data.projects.length ? (
        <EmptyState title="No registered CLEO projects" />
      ) : null}
      {data.projects.map((project, index) => (
        <Stack key={String(index)} gap="xs">
          <Heading level={3}>{project.name}</Heading>
          <Text muted size="xs">
            {project.path || 'Unavailable on this device'}
          </Text>
          {project.path ? (
            <Button
              size="sm"
              variant="outline"
              disabled={sending.get()}
              onPress={() =>
                void perform(() =>
                  plugin.request(project.inOrca ? 'cleo.openProject' : 'cleo.addProject', {
                    path: project.path,
                  }),
                )
              }
            >
              {project.inOrca ? 'Open in Orca' : 'Add to Orca'}
            </Button>
          ) : null}
          <Text>
            {[
              project.inOrca ? 'In Orca' : 'Outside Orca',
              ...(project.open != null ? [project.open + ' open'] : []),
              ...(project.done != null ? [project.done + ' done'] : []),
              (project.ready ?? '—') + ' ready',
              (project.active ?? '—') + ' active',
              (project.blocked ?? '—') + ' blocked',
              (project.needsYou ?? '—') + ' need you',
            ].join(' · ')}
          </Text>
        </Stack>
      ))}
    </Stack>
  );
}

function agentSection(selection: WorkspaceSelection) {
  const data = agents.get();
  if (!data) return null;
  return (
    <Stack gap="sm">
      {data.error ? (
        <Callout tone="warning">
          <Text>{data.error}</Text>
        </Callout>
      ) : null}
      <Heading level={3}>Live agents</Heading>
      {data.agents.length === 0 ? <Text muted>No live agents listed.</Text> : null}
      {data.agents.map((agent, index) => (
        <Text key={String(index)}>
          {(agent.title ?? agent.agent ?? 'Agent') + ' · ' + agent.state}
        </Text>
      ))}
      <Heading level={3}>Sessions</Heading>
      {data.sessions.length === 0 ? <Text muted>No sessions listed.</Text> : null}
      {data.sessions.map(({ title, agent, sessionId, running, resumable }) => (
        <Row key={agent + ':' + sessionId} justify="between">
          <Text>{title + ' · ' + agent + (running ? ' · running' : '')}</Text>
          {resumable && !running ? (
            <Button
              size="sm"
              disabled={sending.get() || state.pending.get() > 0 || !!state.workspaceFailure.get()}
              onPress={() =>
                void perform(() => plugin.request('cleo.resume', { selection, sessionId, agent }))
              }
            >
              Resume
            </Button>
          ) : null}
        </Row>
      ))}
      {data.truncated ? <Text muted>Orca returned a partial list.</Text> : null}
    </Stack>
  );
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
  if (state.followFocus.get() && chosen && chosen.id === list.focus.workspaceId) {
    return (
      <Text muted size="xs">
        {chosen.path}
      </Text>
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
      <Select
        label="Workspace"
        placeholder="Choose a workspace"
        value={chosen?.id}
        options={list.workspaces.map(option)}
        onChange={(id) => {
          revision++;
          stopSection();
          agents.set(null);
          tab.set('epics');
          void state.chooseWorkspace(id);
        }}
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
          onSelect={(item) => {
            tab.set('task');
            void state.selectTask(item);
          }}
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

function waveSection(epicId: string) {
  const plan = waves.get();
  if (!plan) {
    return (
      <Button
        size="sm"
        variant="outline"
        disabled={
          fetching.get() ||
          state.pending.get() > 0 ||
          !!state.workspaceFailure.get() ||
          !!state.detailFailure.get()
        }
        onPress={() => void openTab('task', epicId)}
      >
        Show waves
      </Button>
    );
  }
  return (
    <Stack gap="xs">
      <Button size="sm" variant="ghost" onPress={stopSection}>
        Hide waves
      </Button>
      {!plan.ok ? (
        failureCallout(plan, false)
      ) : (
        <Stack gap="sm">
          {!plan.waves.length ? <Text muted>No dependency waves for this epic.</Text> : null}
          {plan.waves.map((wave) => (
            <List key={String(wave.number)} label={`Wave ${wave.number} · ${wave.status}`}>
              {wave.tasks.map((task) => (
                <ListItem
                  key={task.id}
                  title={`${task.id} ${task.title}`}
                  description={[
                    task.status,
                    task.blockedBy.length
                      ? 'Waiting on ' + task.blockedBy.join(', ')
                      : task.ready
                        ? 'Ready'
                        : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                />
              ))}
            </List>
          ))}
          {plan.truncated ? <Text muted>Only part of this dependency plan is shown.</Text> : null}
        </Stack>
      )}
    </Stack>
  );
}

/** Acceptance criteria, evidence gates and worker claim of the selected task. */
function detailSection(shown: TaskDetail, selection: WorkspaceSelection) {
  const { task, claim } = shown;
  function actionButton(action: 'verify' | 'dispatch' | 'adopt' | 'sync', label: string) {
    return (
      <Button
        size="sm"
        variant="outline"
        disabled={
          sending.get() ||
          state.pending.get() > 0 ||
          !!state.workspaceFailure.get() ||
          !!state.detailFailure.get()
        }
        onPress={() =>
          void perform(() =>
            plugin.request(
              'cleo.action',
              { selection, taskId: task.id, action },
              { timeoutMs: 60000 },
            ),
          )
        }
      >
        {label}
      </Button>
    );
  }
  const branch = state.workspaceList
    .get()
    ?.workspaces.find((row) => row.id === selection.id)?.branch;
  return (
    <Stack gap="sm">
      <Heading level={3}>{`${task.id} ${task.title}`}</Heading>
      <Row gap="xs" wrap>
        {actionButton('verify', 'Verify')}
        {task.status === 'pending' && !claim ? actionButton('dispatch', 'Dispatch if ready') : null}
        {branch === 'task/' + task.id ? actionButton('adopt', 'Adopt worktree') : null}
        {actionButton('sync', 'Sync card')}
      </Row>
      {task.type === 'epic' ? waveSection(task.id) : null}
      {TaskControls({
        selection,
        taskId: task.id,
        disabled:
          sending.get() ||
          state.pending.get() > 0 ||
          !!state.workspaceFailure.get() ||
          !!state.detailFailure.get(),
        perform,
      })}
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

/**
 * The CLEO Tasks panel: toolbar, workspace picker, epic and task tree, and the
 * selected task's acceptance criteria, evidence gates and worker claim.
 */
export default function Panel() {
  const loading = state.pending.get() > 0 || fetching.get();
  const list = state.workspaceList.get();
  const listFailure = state.workspaceFailure.get();
  const chosen = state.selection.get();
  const message = state.notice.get();
  const shown = state.detail.get();
  const shownFailure = state.detailFailure.get();
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>CLEO Tasks</Heading>
        <Row gap="xs" align="center">
          {loading ? <Spinner label="Reading CLEO" /> : null}
          <Button variant="ghost" size="sm" icon="stop" disabled={!loading} onPress={cancel}>
            Cancel
          </Button>
          <Button
            variant="outline"
            size="sm"
            icon="refresh"
            disabled={loading}
            onPress={() => void refresh()}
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
      {listFailure ? failureCallout(listFailure, list !== null) : null}
      <Tabs label="CLEO views" value={tab.get()} onChange={(value) => void openTab(value)}>
        <Tab value="portfolio" label="Portfolio">
          {portfolioSection()}
        </Tab>
        <Tab value="epics" label="Epics">
          <Switch
            label="Follow Orca focus"
            checked={state.followFocus.get()}
            disabled={loading}
            onChange={(follow) => {
              state.followFocus.set(follow);
              if (follow) void refresh();
            }}
          />
          {workspaceSection(list, chosen)}
          {chosen ? taskSection(state.epics.get(), state.taskFailure.get()) : null}
        </Tab>
        <Tab value="task" label="Task">
          {chosen ? (
            <Text muted size="xs">
              {chosen.path}
            </Text>
          ) : null}
          {shownFailure ? failureCallout(shownFailure, shown !== null) : null}
          {shown && chosen ? (
            detailSection(shown, chosen)
          ) : !loading && !shownFailure ? (
            <Text muted>Select a task from Epics.</Text>
          ) : null}
        </Tab>
        <Tab value="agents" label="Agents">
          {chosen ? (
            <Text muted size="xs">
              {chosen.path}
            </Text>
          ) : (
            <Text muted>Open a local workspace to view its agents.</Text>
          )}
          {chosen ? agentSection(chosen) : null}
        </Tab>
      </Tabs>
    </Stack>
  );
}
