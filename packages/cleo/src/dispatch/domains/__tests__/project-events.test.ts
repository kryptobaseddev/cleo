import { markWorkerExited, recordWorker } from '@cleocode/core/orchestrate/worker-records';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { createProjectEvents } from '@cleocode/core/store/project-events';
import { serveGateway } from '@cleocode/runtime/gateway';
import { expect, it, vi } from 'vitest';
import { withContainmentFixture } from './helpers/containment-fixture.js';

const TOKEN = 'test-token';

async function subscribe(port: number, route: string) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/${route}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  expect(res.ok).toBe(true);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  return async () => {
    while (!pending.includes('\n\n')) {
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      pending += decoder.decode(value, { stream: true });
    }
    const end = pending.indexOf('\n\n');
    const frame = pending.slice(0, end);
    pending = pending.slice(end + 2);
    expect(frame).not.toMatch(/private|T201|T102|worktree|metadata_json/);
    return JSON.parse(frame.slice(frame.indexOf('data: ') + 6));
  };
}

async function nextChange(read: Awaited<ReturnType<typeof subscribe>>) {
  // A busy runner can legitimately tick between the independent commits.
  for (let i = 0; i < 5; i++) {
    const frame = await read();
    if (frame.data?.event !== 'heartbeat' && frame.data?.tick === undefined) return frame;
  }
  throw new Error('No change after five frames');
}

it('T15007 streams only committed changes in the selected subtree from a separate connection', async () => {
  await withContainmentFixture(async (root) => {
    const accessor = await getTaskAccessor(root);
    const edit = async (id: string) => {
      const task = await accessor.loadSingleTask(id);
      await accessor.upsertSingleTask({ ...task!, title: 'private ' + id });
    };
    const start = (taskId: string) =>
      recordWorker(
        {
          taskId,
          instanceId: 'private-' + taskId,
          agentId: 'agent',
          provider: 'test',
          pid: null,
          pgid: null,
          worktree: root,
          leadMailbox: null,
          sessionId: 'fixture-' + taskId,
        },
        root,
      );
    const projectEvents = createProjectEvents(root);
    const server = await serveGateway({
      handler: { handle: vi.fn() },
      projectEvents,
      port: 0,
      token: TOKEN,
    });
    try {
      const tasks = await subscribe(server.port, 'tasks/subscribe?root=T100');
      const events = await subscribe(server.port, 'orchestrate/events?taskId=T101');
      const scoped = await subscribe(server.port, 'orchestrate/events?root=T100&taskId=T201');
      expect(await tasks()).toMatchObject({ seq: 0, data: { event: 'heartbeat', root: 'T100' } });
      expect(await events()).toMatchObject({ seq: 0, data: { tick: 0 } });
      await edit('T201');
      await start('T201');
      await start('T102');
      await edit('T103');
      await start('T101');
      expect(await nextChange(tasks)).toMatchObject({ data: { event: 'updated', taskId: 'T103' } });
      expect(await nextChange(events)).toMatchObject({
        data: { event: 'worker.created', taskId: 'T101', status: 'active' },
      });
      await markWorkerExited({ instanceId: 'private-T101' }, 'complete', root);
      expect(await nextChange(events)).toMatchObject({
        data: { event: 'worker.updated', taskId: 'T101', status: 'stopped' },
      });
      expect(await tasks()).toMatchObject({ data: { event: 'heartbeat' } });
      expect(await scoped()).toMatchObject({ data: { tick: 0 } });
      expect(await scoped()).toMatchObject({ data: { tick: 1 } });
      expect(await scoped()).toMatchObject({ data: { tick: 2 } });
    } finally {
      await server.close();
    }
  });
}, 20000);

it('T15007 pins the store when another project has identical task IDs', async () => {
  await withContainmentFixture(async (first) => {
    const project = createProjectEvents(first);
    await withContainmentFixture(async (second) => {
      const a = project.open('tasks', 'T100');
      const b = createProjectEvents(second).open('tasks', 'T100');
      try {
        const accessor = await getTaskAccessor(second);
        const task = await accessor.loadSingleTask('T101');
        await accessor.upsertSingleTask({ ...task!, title: 'second only' });
        expect(b.changes(1)).toMatchObject([{ event: 'updated', taskId: 'T101' }]);
        expect(a.changes(1)).toEqual([]);
      } finally {
        a.close();
        b.close();
      }
    });
  });
}, 20000);

it('T15007 limits each subscriber separately and never replays a missed batch as fresh', async () => {
  await withContainmentFixture(async (root) => {
    const accessor = await getTaskAccessor(root);
    const project = createProjectEvents(root);
    const small = project.open('tasks', 'T100');
    const large = project.open('tasks', 'T100');
    try {
      for (const id of ['T101', 'T102']) {
        const task = await accessor.loadSingleTask(id);
        await accessor.upsertSingleTask({ ...task!, priority: 'high' });
      }
      expect(small.changes(1)).toBeNull();
      expect(small.changes(1)).toEqual([]);
      small.close();
      expect(
        large
          .changes(2)
          ?.map((e) => e.taskId)
          .sort(),
      ).toEqual(['T101', 'T102']);
      expect(large.changes(2)).toEqual([]);
    } finally {
      small.close();
      large.close();
    }
  });
}, 20000);
