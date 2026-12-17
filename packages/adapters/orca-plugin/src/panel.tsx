import {
  atom,
  Badge,
  Button,
  Callout,
  EmptyState,
  Heading,
  Input,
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
  Text,
  Tree,
  type TreeItem,
} from 'orca';
import { codeMapView, resetCodeMap } from './codemap-view.tsx';
import { knowledgeView, openTaskDocs, resetKnowledge } from './knowledge-view.tsx';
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

type Route = 'home' | 'work' | 'task' | 'agents' | 'portfolio' | 'brain' | 'docs' | 'map';
const tab = atomCell<Route>('home');
const query = atomCell('');
const actions = atomCell(false);
const summary = atomCell<PluginRequestOutput<'cleo.summary'> | null>(null);
const snapshot = atomCell(0);
const agentScope = atomCell<WorkspaceSelection | null>(null);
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

let revision = 0;
function clearProject() {
  revision++;
  stopSection();
  agents.set(null);
  agentScope.set(null);
  summary.set(null);
  snapshot.set(0);
  actions.set(false);
  resetKnowledge();
  resetCodeMap();
  tab.set('home');
}
function selectWorkspace(id: string) {
  clearProject();
  void state.chooseWorkspace(id, false, false);
}
function selectProject(project: PluginRequestOutput<'cleo.portfolio'>['projects'][number]) {
  const matches =
    state.workspaceList
      .get()
      ?.workspaces.filter((row) => !row.blocked && row.path === project.path) ?? [];
  if (!state.workspaceList.get()?.truncated && matches.length === 1 && matches[0])
    selectWorkspace(matches[0].id);
  else {
    clearProject();
    state.chooseProject({ id: '', hostId: null, path: project.path });
  }
  void openTab('home', true);
}
function openTask(key: string) {
  stopSection();
  actions.set(false);
  state.notice.set(null);
  tab.set('task');
  void state.selectTask({ key });
}
async function openTab(value: Route, reload = false, epicId?: string) {
  stopSection();
  section = new AbortController();
  const { signal } = section;
  tab.set(value);
  state.notice.set(null);
  const selection = state.selection.get();
  fetching.set(true);
  try {
    if (value === 'portfolio' && (reload || !portfolio.get())) {
      const result = await plugin.request('cleo.portfolio', undefined, { signal });
      if (!signal.aborted) portfolio.set(result);
    } else if (selection) {
      if (value === 'home' && reload) {
        const result = await plugin.request(
          'cleo.summary',
          { selection },
          { signal, timeoutMs: 45000 },
        );
        if (!signal.aborted) {
          summary.set(result);
          snapshot.set(Date.now());
          const prior = portfolio.get();
          if (prior)
            portfolio.set({
              ...prior,
              projects: prior.projects.map((p) =>
                p.path === selection.path
                  ? { ...result, name: p.name, inOrca: p.inOrca, projectId: p.projectId }
                  : p,
              ),
            });
        }
      } else if (value === 'work' && (!state.epics.get() || reload)) {
        await state.chooseRoot(state.root.get());
      } else if (value === 'task' && epicId) {
        const result = await plugin.request('cleo.waves', { selection, epicId }, { signal });
        if (!signal.aborted) waves.set(result);
      } else if (value === 'agents' && (reload || !agents.get())) {
        const target = agentScope.get() ?? selection;
        if (!target.id) return;
        const result = await plugin.request('cleo.agents', { selection: target }, { signal });
        if (!signal.aborted) agents.set(result);
      }
    }
  } catch (error) {
    if (!signal.aborted) state.notice.set(String(error));
  } finally {
    if (!signal.aborted) fetching.set(false);
  }
}

async function refresh(taskId?: string, workspaceId?: string, fromCommand = false) {
  const current = ++revision;
  stopSection();
  const before = state.selection.get();
  try {
    if (!fromCommand) await plugin.request('cleo.invalidate');
    if (current !== revision) return;
    await state.refresh(false);
    if (current !== revision || state.workspaceFailure.get()) return;
    const chosen = state.selection.get();
    if (taskId && workspaceId) {
      if (
        !state.workspaceList.get()?.workspaces.some((row) => row.id === workspaceId && !row.blocked)
      )
        return;
      selectWorkspace(workspaceId);
      openTask(taskId);
      return;
    }
    if (
      before?.id !== chosen?.id ||
      before?.path !== chosen?.path ||
      before?.hostId !== chosen?.hostId
    )
      clearProject();
    const key = state.selectedKey.get();
    if (tab.get() === 'task' && key) openTask(key);
    else await openTab(tab.get(), true);
  } catch (error) {
    if (current === revision) state.notice.set(String(error));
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

/** Mounting only reads host workspace metadata. CLEO runs on explicit navigation. */
export function setup(ctx: PanelContext): () => void {
  ctx.subscriptions.push(
    plugin.on('cleo.focus', ({ id }) => {
      if (!state.followFocus.get() || state.selection.get()?.id === id) return;
      clearProject();
      void state.refresh(false);
    }),
    plugin.on('cleo.refresh', ({ taskId, workspaceId, portfolio: show }) => {
      if (show) tab.set('portfolio');
      void refresh(taskId, workspaceId, true);
    }),
  );
  void state.refresh(false);
  return () => {
    clearProject();
    state.dispose();
  };
}

function portfolioSection() {
  const data = portfolio.get();
  if (!data) return null;
  const term = query.get().trim().toLowerCase();
  const rows = data.projects.filter((p) => (p.name + ' ' + p.path).toLowerCase().includes(term));
  return (
    <Stack gap="sm">
      <Input
        label="Find a project"
        labelHidden
        type="search"
        placeholder="Find a project or path"
        value={query.get()}
        onChange={query.set}
      />
      {data.error ? (
        <Callout tone="warning">
          <Text>{data.error}</Text>
        </Callout>
      ) : null}
      {!rows.length && !data.error ? <EmptyState title="No matching projects" /> : null}
      {['In Orca', 'Local registry', 'Unavailable here'].map((label, index) => {
        const group = rows.filter((p) => (!p.path ? 2 : p.inOrca ? 0 : 1) === index);
        if (!group.length) return null;
        return (
          <Stack key={label} gap="xs">
            <Heading level={3}>{label + ' · ' + group.length}</Heading>
            <List label={label}>
              {group.map((p, i) => (
                <ListItem
                  key={String(i)}
                  title={p.name}
                  icon={p.path ? 'folder' : 'cloud'}
                  disabled={!p.path}
                  current={!!p.path && p.path === state.selection.get()?.path}
                  description={
                    p.open != null
                      ? p.open + ' open · ' + p.blocked + ' blocked · ' + p.path
                      : p.path || 'No local checkout'
                  }
                  onPress={() => {
                    if (p.path) selectProject(p);
                  }}
                />
              ))}
            </List>
          </Stack>
        );
      })}
    </Stack>
  );
}
function projectWorkspaces(selection: WorkspaceSelection) {
  const rows = state.workspaceList.get()?.workspaces ?? [];
  const projectId =
    rows.find((w) => w.id === selection.id)?.projectId ??
    portfolio.get()?.projects.find((p) => p.path === selection.path)?.projectId;
  return rows.filter(
    (w) => !w.blocked && (w.id === selection.id || (projectId && w.projectId === projectId)),
  );
}
function enterWork(tier: 'saga' | 'epic' | 'task') {
  const changed = state.root.get() !== tier;
  state.root.set(tier);
  void openTab('work', changed);
}
function projectHome(selection: WorkspaceSelection) {
  const p = portfolio.get()?.projects.find((p) => p.path === selection.path);
  const info = summary.get();
  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Text muted size="xs">
          {selection.path}
        </Text>
        {!info ? (
          <Button
            size="sm"
            variant="ghost"
            icon="bar-chart-3"
            disabled={fetching.get()}
            onPress={() => void openTab('home', true)}
          >
            Load counts
          </Button>
        ) : null}
        {info ? (
          <Stack gap="xs">
            <Row gap="xs" wrap>
              {info.ready != null ? <Badge tone="accent">{info.ready + ' ready'}</Badge> : null}
              {info.active != null ? <Badge>{info.active + ' active'}</Badge> : null}
              {info.blocked != null ? (
                <Badge tone={info.blocked ? 'warning' : 'neutral'}>
                  {info.blocked + ' blocked'}
                </Badge>
              ) : null}
              {info.done != null ? <Badge tone="success">{info.done + ' done'}</Badge> : null}
            </Row>
            <Text muted size="xs">
              {info.open == null ? 'Counts unavailable · ' : 'Snapshot · '}
              <RelativeTime at={snapshot.get()} />
            </Text>
          </Stack>
        ) : null}
      </Stack>
      <Stack gap="xs">
        <Heading level={3}>Project work</Heading>
        <List label="Work">
          <ListItem
            icon="layers"
            title="Sagas"
            description="Epics → Tasks → Subtasks"
            onPress={() => enterWork('saga')}
          />
          <ListItem
            icon="bot"
            title="Agents"
            description="Live work and resumable sessions"
            onPress={() => void openTab('agents')}
          />
        </List>
        <Row gap="xs" wrap>
          <Button size="sm" variant="outline" onPress={() => enterWork('epic')}>
            All epics
          </Button>
          <Button size="sm" variant="outline" onPress={() => enterWork('task')}>
            All tasks
          </Button>
        </Row>
        <Input
          label="Go to work item"
          labelHidden
          placeholder="Go to ID, e.g. T14451"
          maxLength={17}
          onSubmit={(value) => {
            const id = value.trim().replace(/^t/, 'T');
            if (/^T[0-9][0-9A-Za-z]{0,15}$/.test(id)) openTask(id);
            else state.notice.set('Enter a CLEO work item ID, such as T14451.');
          }}
        />
      </Stack>
      <Stack gap="xs">
        <Heading level={3}>Project knowledge</Heading>
        <List label="Project knowledge">
          <ListItem
            icon="lightbulb"
            title="BRAIN"
            description="Observations, decisions and lessons"
            onPress={() => void openTab('brain')}
          />
          <ListItem
            icon="book"
            title="Docs"
            description="Plans, specs and task documents"
            onPress={() => void openTab('docs')}
          />
          <ListItem
            icon="branch"
            title="Nexus"
            description="Files, symbols and change impact"
            onPress={() => void openTab('map')}
          />
        </List>
      </Stack>
      <Row gap="xs" wrap>
        {p && (!p.inOrca || selection.id) ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={sending.get()}
            onPress={() =>
              void perform(() =>
                plugin.request(p.inOrca ? 'cleo.openProject' : 'cleo.addProject', { path: p.path }),
              )
            }
          >
            {p.inOrca ? 'Focus root workspace' : 'Add project to Orca'}
          </Button>
        ) : null}
      </Row>
      {!selection.id ? (
        <Text muted size="xs">
          Read-only project · Choose an Orca workspace for task actions.
        </Text>
      ) : null}
      {workspaceSection(state.workspaceList.get(), selection)}
      <Switch
        label="Follow Orca workspace"
        checked={state.followFocus.get()}
        onChange={(follow) => {
          state.followFocus.set(follow);
          if (follow) {
            clearProject();
            void state.refresh(false);
          }
        }}
      />
    </Stack>
  );
}
function agentSection(selection: WorkspaceSelection) {
  const data = agents.get();
  const choices = projectWorkspaces(selection);
  const target = agentScope.get() ?? selection;
  const branch = choices.find((row) => row.id === target.id)?.branch;
  const branchId = branch?.match(/^task\/(T[0-9][0-9A-Za-z]{0,15})$/)?.[1];
  const picker = (
    <Select
      label="Workspace"
      value={target.id || undefined}
      options={choices.map((w) => ({ label: w.label, value: w.id }))}
      onChange={(id) => {
        const chosen = choices.find((row) => row.id === id);
        if (chosen) {
          agents.set(null);
          agentScope.set({ id, path: chosen.path, hostId: chosen.hostId });
          void openTab('agents', true);
        }
      }}
    />
  );
  if (!choices.length) return <EmptyState title="No local Orca workspace for this project" />;
  if (!data) return picker;
  return (
    <Stack gap="sm">
      {picker}
      {branchId ? (
        <Button variant="ghost" size="sm" icon="branch" onPress={() => openTask(branchId)}>
          {'Inspect branch task ' + branchId}
        </Button>
      ) : null}
      {data.error ? (
        <Callout tone="warning">
          <Text>{data.error}</Text>
        </Callout>
      ) : null}
      <Heading level={3}>Live agents</Heading>
      {data.agents.length === 0 ? <Text muted>No live agents listed.</Text> : null}
      <List label="Agent activity">
        {data.agents.map((agent, index) => (
          <ListItem
            key={String(index)}
            title={agent.title ?? agent.agent ?? 'Agent'}
            description={[agent.agent, agent.task].filter(Boolean).join(' · ')}
          >
            <Badge
              tone={
                agent.state === 'blocked' || agent.state === 'waiting'
                  ? 'warning'
                  : agent.state === 'working'
                    ? 'accent'
                    : 'neutral'
              }
            >
              {agent.state}
            </Badge>
          </ListItem>
        ))}
      </List>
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
                void perform(() =>
                  plugin.request('cleo.resume', { selection: target, sessionId, agent }),
                )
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
    description: [row.status, row.type, !parentKey && row.parentId ? 'in ' + row.parentId : '']
      .filter(Boolean)
      .join(' · '),
    icon: row.type === 'epic' || row.type === 'saga' ? 'layers' : 'file-text',
  };
  if (parentKey?.split(KEY_SEPARATOR).includes(row.id))
    return { ...item, disabled: true, description: 'Circular parent link' };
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
      label: `Load more · ${hidden} remaining`,
      icon: 'more',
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
      <Select
        label="Switch Orca workspace"
        placeholder="Choose a workspace"
        value={chosen?.id || undefined}
        options={list.workspaces.map(option)}
        onChange={(id) => {
          selectWorkspace(id);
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
        label="Start at"
        value={state.root.get()}
        options={[
          { value: 'saga', label: 'Sagas' },
          { value: 'epic', label: 'All epics' },
          { value: 'task', label: 'All tasks' },
        ]}
        onChange={(value) => {
          if (value === 'saga' || value === 'epic' || value === 'task')
            void state.chooseRoot(value);
        }}
      />
      <Select
        label="Status"
        value={filter}
        options={STATUS_OPTIONS}
        onChange={(value) => void state.chooseStatus(value)}
      />
      {failed ? failureCallout(failed, rows !== null) : null}
      {rows !== null && rows.length === 0 ? (
        <EmptyState
          title={'No matching ' + state.root.get() + 's'}
          description={`Try another status or start at a different level.`}
          icon="layers"
        />
      ) : null}
      {rows !== null && rows.length > 0 ? (
        <Tree
          label="Project work"
          items={rows.map((row) => treeItem(row, null))}
          expanded={state.expanded.get()}
          selected={state.selectedKey.get() ?? undefined}
          maxHeight="lg"
          onToggle={(item) => void state.toggle(item)}
          onSelect={(item) => {
            if (item.key.endsWith('>more')) {
              const id = item.key.split(KEY_SEPARATOR).at(-2);
              const branch = id ? state.children.get()[id] : null;
              if (id && branch) void state.loadChildren(id, branch.tasks.length);
            } else openTask(item.key);
          }}
        />
      ) : null}
      {rows !== null && page?.truncated ? (
        <Callout tone="neutral" title="More results" icon="warning">
          <Text>{`Showing ${rows.length} of ${page.matched}.`}</Text>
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
        onPress={() => void openTab('task', false, epicId)}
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
                  onPress={() => openTask(epicId + '>' + task.id)}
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
  const related = projectWorkspaces(selection).filter((row) => row.branch === 'task/' + task.id);
  const branch = state.workspaceList
    .get()
    ?.workspaces.find((row) => row.id === selection.id)?.branch;
  return (
    <Stack gap="sm">
      <Row gap="xs" wrap>
        <Badge tone="accent">{task.type}</Badge>
        <Badge>{task.status}</Badge>
        <Text muted>{task.id}</Text>
        {task.priority ? <Text muted>{task.priority}</Text> : null}
      </Row>
      <Heading level={2}>{task.title}</Heading>
      {task.parentId ? (
        <Button
          size="sm"
          variant="ghost"
          icon="branch"
          onPress={() => openTask(task.parentId ?? '')}
        >
          {'Parent · ' + task.parentId}
        </Button>
      ) : null}
      {childrenSection(shown)}
      {task.type === 'epic' ? waveSection(task.id) : null}
      <Row gap="xs" wrap>
        <Button
          size="sm"
          variant="ghost"
          icon="book"
          onPress={() => {
            void openTab('docs');
            void openTaskDocs(selection, task.id);
          }}
        >
          Linked docs
        </Button>
        {selection.id ? (
          <Button size="sm" variant="outline" onPress={() => actions.set(!actions.get())}>
            {actions.get() ? 'Hide actions' : 'Task actions'}
          </Button>
        ) : null}
      </Row>
      {selection.id && actions.get() ? (
        <Stack gap="sm">
          <Row gap="xs" wrap>
            {actionButton('verify', 'Verify')}
            {task.status === 'pending' && !claim
              ? actionButton('dispatch', 'Dispatch if ready')
              : null}
            {branch === 'task/' + task.id ? actionButton('adopt', 'Adopt worktree') : null}
            {actionButton('sync', 'Sync card')}
          </Row>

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
        </Stack>
      ) : null}
      {task.description ? <Text>{task.description}</Text> : null}
      {shown.nextAction ? <Text>{'Next · ' + shown.nextAction}</Text> : null}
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
      {related.map((row) => (
        <Button
          key={row.id}
          variant="outline"
          size="sm"
          icon="bot"
          onPress={() => {
            agentScope.set({ id: row.id, hostId: row.hostId, path: row.path });
            agents.set(null);
            void openTab('agents', true);
          }}
        >
          {'Agents · ' + row.name}
        </Button>
      ))}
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

function childrenSection({ task }: TaskDetail) {
  const page = state.children.get()[task.id];
  const failed = state.taskFailure.get();
  const level = task.type === 'saga' ? 'Epics' : task.type === 'epic' ? 'Tasks' : 'Subtasks';
  const busy = state.pending.get() > 0;
  return (
    <Stack gap="xs">
      {failed ? failureCallout(failed, !!page) : null}
      {page ? (
        <Stack gap="xs">
          <Heading level={3}>{level + ' · ' + page.matched}</Heading>
          <List label={level}>
            {page.tasks.map((row) => (
              <ListItem
                key={row.id}
                title={row.title}
                description={[row.id, row.type, row.status, row.priority]
                  .filter(Boolean)
                  .join(' · ')}
                onPress={() => openTask((state.selectedKey.get() ?? task.id) + '>' + row.id)}
              />
            ))}
          </List>
        </Stack>
      ) : null}
      {!page || page.truncated ? (
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onPress={() => void state.loadChildren(task.id, page?.tasks.length ?? 0)}
        >
          {page ? 'Load more' : level + (task.children ? ' · ' + task.children : '')}
        </Button>
      ) : null}
    </Stack>
  );
}
const labels = {
  home: 'Project',
  portfolio: 'Portfolio',
  work: 'Work',
  agents: 'Agents',
  brain: 'BRAIN',
  docs: 'Docs',
  map: 'Nexus',
  task: 'Work item',
};
/** One project and one drill-down surface at a time. */
export default function Panel() {
  const chosen = state.selection.get();
  const list = state.workspaceList.get();
  const route = tab.get();
  const loading = state.pending.get() > 0 || fetching.get();
  const workspace = list?.workspaces.find((w) => w.id === chosen?.id);
  const project = portfolio.get()?.projects.find((p) => p.path === chosen?.path);
  const title =
    project?.name ??
    workspace?.project ??
    workspace?.name ??
    chosen?.path.split('/').pop() ??
    'CLEO';
  const message = state.notice.get();
  const failed = state.workspaceFailure.get();
  const detail = state.detail.get();
  const error = state.detailFailure.get();
  return (
    <Stack gap="md">
      <Row justify="between" align="center" wrap>
        <Row gap="xs" align="center" wrap>
          {route !== 'portfolio' ? (
            <Button
              variant="ghost"
              size="sm"
              icon="blocks"
              onPress={() => void openTab('portfolio')}
            >
              Portfolio
            </Button>
          ) : null}
          {chosen && route !== 'home' ? (
            <Button variant="ghost" size="sm" icon="folder" onPress={() => void openTab('home')}>
              {title}
            </Button>
          ) : null}
          {route === 'task' ? (
            <Button variant="ghost" size="sm" onPress={() => void openTab('work')}>
              Work
            </Button>
          ) : null}
        </Row>
        {loading ? (
          <Row gap="xs">
            <Spinner label="Loading" />
            <Button variant="ghost" size="sm" onPress={cancel}>
              Cancel
            </Button>
          </Row>
        ) : !['brain', 'docs', 'map'].includes(route) ? (
          <Button variant="ghost" size="sm" icon="refresh" onPress={() => void refresh()}>
            Refresh
          </Button>
        ) : null}
      </Row>
      {message ? (
        <Callout tone="neutral">
          <Text>{message}</Text>
        </Callout>
      ) : null}
      {failed ? failureCallout(failed, list !== null) : null}
      {route !== 'task' ? (
        <Heading level={2}>{route === 'home' ? title : labels[route]}</Heading>
      ) : null}
      {route === 'portfolio' ? (
        portfolioSection()
      ) : !chosen ? (
        workspaceSection(list, null)
      ) : route === 'home' ? (
        projectHome(chosen)
      ) : route === 'work' ? (
        taskSection(state.epics.get(), state.taskFailure.get())
      ) : route === 'task' ? (
        <Stack gap="sm">
          {error ? failureCallout(error, !!detail) : null}
          {detail ? detailSection(detail, chosen) : null}
        </Stack>
      ) : route === 'agents' ? (
        agentSection(chosen)
      ) : route === 'map' ? (
        codeMapView(chosen, openTask)
      ) : (
        knowledgeView(chosen, route, openTask)
      )}
    </Stack>
  );
}
