// Run through an Orca plugin test entry importing this module. All host and CLI calls are simulated.
import { strict as assert } from 'node:assert';
import { mockHost, mountWorker, test } from 'orca/testing';
import { registerActions, registerAddProject } from './actions.ts';
import { registerAgents } from './agents.ts';
import type { CleoRunner } from './cleo-cli.ts';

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
    sessions: [{ ...history, running: true }],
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
    { workspaceId: selection.id, title: 'CLEO dispatch', command: 'cleo resume --human' },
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
