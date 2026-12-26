// Run through an Orca plugin test entry importing this module. All host and CLI calls are simulated.
import { strict as assert } from 'node:assert';
import { mockHost, mount, mountWorker, test } from 'orca/testing';
import { registerActions, registerAddProject } from './actions.ts';
import { registerAgents } from './agents.ts';
import type { CleoRunner } from './cleo-cli.ts';
import { registerCodeMap } from './codemap.ts';
import { registerKnowledge } from './knowledge.ts';
import * as panelModule from './panel.tsx';
import type { TaskDetail, TaskRow, WorkspaceList } from './protocol.ts';
import activate from './worker.ts';

const selection = { id: 'ws-app', path: '/work/app', hostId: 'local' };
const workspace = { ...selection, kind: 'worktree', branch: 'task/T1', name: 'app' };
const history = {
  workspaceId: selection.id,
  hostId: 'local',
  branch: workspace.branch,
  sessionId: 's1',
  agent: 'codex',
  running: false,
  createdAt: 1,
  updatedAt: 2,
  messageCount: 1,
  totalTokens: 1,
  title: 'Build',
};

async function setup(readyTasks: { id: string }[] = [{ id: 'T1' }]) {
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [workspace], truncated: false },
      'agent.listSessions': {
        sessions: [history, { ...history, hostId: 'ssh:other' }],
        truncated: false,
      },
      'agents.list': { agents: [] },
      'agent.resume': { terminalId: 'new-agent', started: true },
      'terminal.list': { terminals: [{ id: 'agent' }], truncated: false },
      'terminal.create': { terminalId: 'dispatch' },
      'terminal.focus': { focused: true },
    },
  });
  const read: CleoRunner = async (argv) => {
    if (argv[0] === 'show') return { ok: true, data: { task: { id: 'T1', parentId: 'T2' } } };
    assert.deepEqual(argv, ['orchestrate', 'ready', 'T2']);
    return { ok: true, data: { epicId: 'T2', readyTasks } };
  };
  return mountWorker(
    {
      default(orca) {
        registerAgents(orca);
        const act = registerActions(
          orca,
          async () => assert.fail(),
          () => {},
          read,
        );
        orca.commands.register(
          'cleo.board',
          async () => (await act(selection, '', 'board')).message,
        );
        registerAddProject(
          orca,
          { invalidate: () => {}, load: async () => ({ projects: [] }) },
          () => assert.fail(),
        );
      },
    },
    { host, commands: ['cleo.board'] },
  );
}

test('resume checks live local history and suppresses duplicates', async () => {
  const worker = await setup();
  const listed = await worker.request('cleo.agents', { selection });
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0]?.resumable, true);
  const resume = () =>
    worker.request('cleo.resume', { selection, sessionId: 's1', agent: 'codex' });
  await Promise.all([resume(), resume()]);
  worker.host.respond('agent.listSessions', {
    sessions: [history, { ...history, running: true }],
    truncated: false,
  });
  const live = await worker.request('cleo.agents', { selection });
  assert.equal(live.sessions.length, 1);
  assert.equal(live.sessions[0]?.running, true);
  assert.equal(live.sessions[0]?.resumable, false);
  await resume();
  worker.host.respond('agent.listSessions', {
    sessions: [history, { ...history, branch: 'other' }],
    truncated: false,
  });
  await resume();
  assert.equal(worker.host.callsOf('agent.resume').length, 1);
  assert.deepEqual(worker.refusals, []);
  await worker.deactivate();
});

test('only ready tasks reach a new dedicated terminal, never an agent pane', async () => {
  const ready: { id: string }[] = [];
  const worker = await setup(ready);
  const dispatch = () =>
    worker.request('cleo.action', { selection, action: 'dispatch', taskId: 'T1' });
  assert.match((await dispatch()).message, /not list/);
  ready.push({ id: 'T1' });
  await Promise.all([dispatch(), dispatch()]);
  worker.host.respond('terminal.list', {
    terminals: [{ id: 'dispatch', title: 'renamed' }],
    truncated: false,
  });
  await dispatch();
  assert.deepEqual(worker.host.callsOf('terminal.create'), [
    {
      workspaceId: selection.id,
      title: 'CLEO dispatch',
      command: 'printenv ORCA_TERMINAL_HANDLE | grep -q . && cleo orchestrate spawn-execute T1',
    },
  ]);
  assert.deepEqual(worker.host.callsOf('terminal.sendText'), []);
  assert.deepEqual(worker.refusals, []);
  await worker.deactivate();
});

test('malformed task ids, switched workspaces and mismatched adoption branches fail closed', async () => {
  const worker = await setup();
  await worker.request('cleo.action', { selection, taskId: 'T1;exit', action: 'verify' });
  await worker.request('cleo.action', {
    selection: { ...selection, path: '/wrong' },
    taskId: 'T1',
    action: 'dispatch',
  });
  worker.host.respond('workspace.list', {
    workspaces: [{ ...workspace, branch: 'main' }],
    truncated: false,
  });
  await worker.request('cleo.action', { selection, taskId: 'T1', action: 'adopt' });
  assert.deepEqual(worker.host.callsOf('terminal.create'), []);
  await worker.deactivate();
});

test('the project resume board has no task prerequisite and opens its own terminal', async () => {
  const worker = await setup();
  await worker.command('cleo.board');
  assert.deepEqual(worker.host.callsOf('terminal.create'), [
    { workspaceId: selection.id, title: 'CLEO dispatch', command: 'cleo resume --board --human' },
  ]);
  assert.deepEqual(worker.host.callsOf('terminal.focus'), [{ terminalId: 'dispatch' }]);
  assert.deepEqual(worker.host.callsOf('terminal.sendText'), []);
  assert.deepEqual(worker.refusals, []);
  await worker.deactivate();
});

test('the panel cannot add an unregistered local directory', async () => {
  const worker = await setup();
  const answer = await worker.request('cleo.addProject', { path: '/unregistered' });
  assert.match(answer.message, /registered project/);
  await worker.deactivate();
});

test('task edits require confirmation for block and completion and refuse shell input', async () => {
  const worker = await setup();
  const task = { selection, taskId: 'T1' };
  await worker.request('cleo.action', { ...task, action: 'complete' });
  await worker.request('cleo.action', { ...task, action: 'block', text: 'Waiting' });
  for (const text of [
    '  ',
    'bad"quote',
    '$(echo no)',
    'bad\nline',
    'bad\\slash',
    '`echo no`',
    'A'.repeat(2001),
  ]) {
    for (const action of ['note', 'block'] as const) {
      await worker.request('cleo.action', { ...task, action, text, confirmed: true });
    }
  }
  assert.deepEqual(worker.host.callsOf('terminal.create'), []);
  await worker.request('cleo.action', { ...task, action: 'start' });
  await worker.request('cleo.action', { ...task, action: 'note', text: "It's ready" });
  await worker.request('cleo.action', {
    ...task,
    action: 'block',
    text: 'Waiting for T2',
    confirmed: true,
  });
  await worker.request('cleo.action', { ...task, action: 'complete', confirmed: true });
  assert.deepEqual(
    worker.host.callsOf('terminal.create'),
    [
      'cleo start T1',
      `cleo update T1 --notes="It's ready"`,
      'cleo update T1 --status blocked --blocked-by="Waiting for T2"',
      'cleo complete T1 --no-integrate',
    ].map((command) => ({ workspaceId: selection.id, title: 'CLEO dispatch', command })),
  );
  assert.deepEqual(worker.host.callsOf('terminal.sendText'), []);
  assert.deepEqual(worker.refusals, []);
  await worker.deactivate();
});

function knowledgeWorker(run: CleoRunner) {
  return mountWorker({
    default(orca) {
      registerKnowledge(orca, run, async (chosen) => {
        assert.deepEqual(chosen, selection);
        return selection.path;
      });
    },
  });
}

test('knowledge opens task documents in bounded plain text pages and refuses unsafe arguments', async () => {
  const worker = await knowledgeWorker(async (args, { cwd }) => {
    assert.equal(cwd, selection.path);
    if (args[1] === 'list') {
      assert.deepEqual(args, ['docs', 'list', '--task', 'T1', '--full', '--limit', '11']);
      return { ok: true, data: { attachments: [{ id: 'att_1', slug: 'plan', ownerId: 'T1' }] } };
    }
    assert.deepEqual(args, ['docs', 'fetch', 'att_1', '--full']);
    return {
      ok: true,
      data: { metadata: { id: 'att_1' }, content: 'a'.repeat(8000) + 'T42', path: 'private' },
    };
  });
  const input = { selection, collection: 'docs', query: 'T1', page: 0 } as const;
  const list = await worker.request('cleo.knowledge', input);
  assert.ok(list.ok);
  assert.deepEqual(JSON.parse(JSON.stringify(list)), list);
  assert.deepEqual(list.rows[0]?.tasks, ['T1']);
  const page = await worker.request('cleo.knowledge', { ...input, id: 'att_1', page: 1 });
  assert.ok(page.ok);
  assert.equal(page.body, 'T42');
  assert.deepEqual(page.tasks, ['T42']);
  assert.equal(page.more, false);
  assert.equal('path' in page, false);
  for (const malformed of [{ query: '--project' }, { id: '../x' }, { page: 10 }]) {
    const refused = await worker.request('cleo.knowledge', { ...input, ...malformed });
    assert.ok(!refused.ok);
    assert.equal(refused.code, 'invalid-request');
  }
});

test('BRAIN excludes global search hits and global records sharing a project decision ID', async () => {
  const worker = await knowledgeWorker(async (args) => {
    const global = { id: 'D1', scope: 'global', title: 'private', data: { decision: 'private' } };
    if (args[1] === 'find') {
      assert.deepEqual(args, ['memory', 'find', 'launch', '--no-docs', '--limit', '11']);
      return { ok: true, data: { results: [global, { id: 'D1', title: 'Project decision' }] } };
    }
    assert.deepEqual(args, ['memory', 'fetch', 'D1']);
    return {
      ok: true,
      data: {
        results: [
          global,
          { id: 'D1', data: { decision: 'Launch', rationale: 'Ready', contextEpicId: 'T2' } },
        ],
      },
    };
  });
  const input = { selection, collection: 'brain', query: 'launch', page: 0 } as const;
  const list = await worker.request('cleo.knowledge', input);
  assert.ok(list.ok);
  assert.deepEqual(JSON.parse(JSON.stringify(list)), list);
  assert.deepEqual(
    list.rows.map((row) => row.title),
    ['Project decision'],
  );
  const record = await worker.request('cleo.knowledge', { ...input, id: 'D1' });
  assert.ok(record.ok);
  assert.equal(record.body, 'Launch\n\nReady');
  assert.deepEqual(record.tasks, ['T2']);
});

test('Nexus reuses a file inventory until reload and refuses unsafe paths', async () => {
  let reads = 0;
  const run: CleoRunner = async (args) => {
    reads++;
    assert.deepEqual(args, ['nexus', 'status', '--files', '--json']);
    const files = [{ path: 'scripts/build.ts' }, { path: '../private' }, { path: '.cleo/db' }];
    return { ok: true, data: { assessment: { files } } };
  };
  const worker = await mountWorker({
    default(orca) {
      registerCodeMap(orca, run, async () => selection.path);
    },
  });
  const root = { selection, mode: 'tree', value: '' } as const;
  assert.equal(reads, 0);
  const page = await worker.request('cleo.codeMap', root);
  assert.deepEqual(JSON.parse(JSON.stringify(page)), page);
  assert.deepEqual(
    page.rows.map((row) => row.title),
    ['scripts/'],
  );
  const child = await worker.request('cleo.codeMap', { ...root, value: 'scripts' });
  assert.equal(child.rows[0]?.title, 'build.ts');
  for (const value of ['../private', '/etc/passwd', '--help', '.cleo/db']) {
    await assert.rejects(worker.request('cleo.codeMap', { selection, mode: 'file', value }));
  }
  assert.equal(reads, 1);
  await worker.request('cleo.codeMap', { ...root, reload: true });
  assert.equal(reads, 2);
  await worker.deactivate();
});

const detail: TaskDetail = {
  ok: true,
  task: {
    id: 'T101',
    title: 'Build the panel',
    status: 'active',
    type: 'task',
    priority: 'high',
    parentId: 'T100',
    description: 'A read-only view of CLEO tasks.',
    size: 'medium',
    pipelineStage: 'implementation',
    children: 1,
    updatedAt: '2026-11-10T19:00:00.000Z',
  },
  acceptance: [
    { alias: 'AC1', text: 'The panel renders.', gates: ['implemented'] },
    { alias: 'AC2', text: 'The worker is bounded.', gates: [] },
  ],
  gates: [
    { gate: 'implemented', passed: true, atoms: 'commit, files, satisfies', capturedAt: null },
    { gate: 'testsPassed', passed: false, atoms: '', capturedAt: null },
  ],
  verificationPassed: false,
  claim: {
    agentId: 'agent-t101',
    sessionId: 'ses_1',
    claimedAt: '2026-11-10T19:00:00.000Z',
    leaseExpiresAt: '2026-11-10T19:30:00.000Z',
  },
  nextAction: 'verify',
};

const local: WorkspaceList = {
  ok: true,
  focus: { workspaceId: selection.id, name: workspace.name, matches: 1 },
  workspaces: [{ ...workspace, label: workspace.name, blocked: null, focused: true }],
  truncated: false,
};

test('focus and visibility changes never start idle CLEO reads', async () => {
  const host = mockHost({ requests: { 'cleo.workspaces': local } });
  const panel = await mount(panelModule, { host });
  try {
    assert.ok(panel.find({ text: selection.path }));
    await panel.emit('workspace.changed', {
      context: {
        workspaceId: selection.id,
        branch: workspace.branch,
        displayName: 'app',
        terminals: [],
      },
    });
    await panel.setVisible(false);
    await panel.setVisible(true);
    await panel.rerender();
    assert.deepEqual(host.callsOf('plugin.request'), [{ name: 'cleo.workspaces' }]);
    assert.deepEqual(panel.errors, []);
    assert.deepEqual(panel.refusals, []);
  } finally {
    await panel.unmount();
  }
});

test('open a Saga, expand its Epic, inspect a task and open its subtask', async () => {
  const rows: TaskRow[] = [
    { ...detail.task, id: 'T1', parentId: null, type: 'saga', title: 'Ship Orca' },
    { ...detail.task, id: 'T100', parentId: 'T1', type: 'epic', title: 'Integration' },
    detail.task,
    { ...detail.task, id: 'T102', parentId: 'T101', type: 'subtask', title: 'Render gates' },
  ];
  const reads: string[] = [];
  const host = mockHost({
    requests: {
      'cleo.workspaces': local,
      'cleo.tasks': ({ parentId, root }) => {
        reads.push(parentId ?? root ?? 'missing');
        const tasks = rows.filter((row) => row.parentId === (parentId ?? null));
        return { ok: true, tasks, matched: tasks.length, truncated: false, offset: 0 };
      },
      'cleo.task': ({ taskId }) => {
        reads.push(taskId);
        const row = rows.find((item) => item.id === taskId);
        assert.ok(row);
        return { ...detail, task: { ...detail.task, ...row, children: taskId === 'T101' ? 1 : 0 } };
      },
    },
  });
  const panel = await mount(panelModule, { host });
  try {
    await panel.press({ text: /Sagas/ });
    const tree = { label: 'Project work' };
    await panel.expand(tree, 'T1');
    await panel.expand(tree, 'T1>T100');
    await panel.selectItem(tree, 'T1>T100>T101');
    assert.ok(panel.find({ text: 'Build the panel' }));
    await panel.press({ text: /Subtasks/ });
    await panel.press({ text: /Render gates/ });
    assert.ok(panel.find({ text: 'Parent · T101' }));
    assert.deepEqual(reads, ['saga', 'T1', 'T100', 'T101', 'T101', 'T102']);
    assert.deepEqual(panel.errors, []);
    assert.deepEqual(panel.refusals, []);
  } finally {
    await panel.unmount();
  }
});

test('Portfolio opens a project summary before agent history is requested', async () => {
  const project = {
    name: 'Orca app',
    path: selection.path,
    ready: 3,
    blocked: 2,
    active: 1,
    needsYou: null,
    inOrca: true,
  };
  const reads: string[] = [];
  const host = mockHost({
    requests: {
      'cleo.workspaces': local,
      'cleo.portfolio': { projects: [project] },
      'cleo.summary': (input) => {
        assert.deepEqual(input.selection, selection);
        reads.push('summary');
        return { ...project, open: 4, done: 6 };
      },
      'cleo.agents': (input) => {
        assert.deepEqual(input.selection, selection);
        reads.push('agents');
        return { agents: [], sessions: [{ ...history, resumable: true }], truncated: false };
      },
    },
  });
  const panel = await mount(panelModule, { host });
  try {
    await panel.press({ text: 'Portfolio' });
    await panel.press({ type: 'ListItem', text: /Orca app/ });
    assert.ok(panel.find({ text: '6 done' }));
    assert.deepEqual(reads, ['summary']);
    await panel.press({ text: /Agents/ });
    assert.ok(panel.find({ text: 'Build · codex' }));
    assert.deepEqual(reads, ['summary', 'agents']);
    assert.deepEqual(panel.errors, []);
    assert.deepEqual(panel.refusals, []);
  } finally {
    await panel.unmount();
  }
});

test('terminal and agent event bursts do not refresh panels or resolve workspaces by default', async () => {
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [workspace], truncated: false },
      'workspace.readContext': {
        workspaceId: selection.id,
        branch: workspace.branch,
        displayName: workspace.name,
        terminals: [],
      },
    },
  });
  const worker = await mountWorker({ default: activate }, { host });
  try {
    for (const state of ['working', 'waiting', 'working', 'done'] as const) {
      await worker.emit('workspace.changed', {
        context: {
          workspaceId: selection.id,
          branch: workspace.branch,
          displayName: workspace.name,
          terminals: [],
        },
      });
      await worker.emit('agent.status.changed', {
        workspaceId: selection.id,
        paneKey: 'pane',
        state,
        receivedAt: Date.now(),
      });
    }
    assert.equal(worker.posts.length, 0);
    await worker.emit('workspace.changed', { context: null });
    assert.deepEqual(
      worker.posts.map((p) => p.event),
      ['cleo.focus'],
    );
    assert.deepEqual(host.callsOf('workspace.list'), []);
    assert.deepEqual(worker.refusals, []);
    assert.deepEqual(worker.logs, []);
  } finally {
    await worker.deactivate();
  }
});
test('Docs and Nexus are idle until an explicit query, with JSON-safe bridge values', async () => {
  const calls: string[] = [];
  const host = mockHost({
    requests: {
      'cleo.workspaces': local,
      'cleo.knowledge': (input) => {
        assert.deepEqual(JSON.parse(JSON.stringify(input)), input);
        calls.push(input.collection);
        return {
          ok: true,
          rows: [{ id: 'guide', title: 'Guide', description: 'Plan', tasks: [] }],
          tasks: [],
          more: false,
        };
      },
      'cleo.codeMap': (input) => {
        calls.push(input.mode);
        return { title: 'Project files', note: 'Indexed', rows: [] };
      },
    },
  });
  const panel = await mount(panelModule, { host });
  try {
    await panel.press({ type: 'ListItem', text: /Docs/ });
    assert.equal(calls.length, 0);
    await panel.press({ text: 'Browse latest documents' });
    assert.ok(panel.find({ text: /Guide/ }));
    await panel.press({ type: 'Button', text: 'app' });
    await panel.press({ type: 'ListItem', text: /Nexus/ });
    assert.deepEqual(calls, ['docs']);
    await panel.press({ text: 'Browse files' });
    assert.deepEqual(calls, ['docs', 'tree']);
    assert.deepEqual(panel.errors, []);
  } finally {
    await panel.unmount();
  }
});
