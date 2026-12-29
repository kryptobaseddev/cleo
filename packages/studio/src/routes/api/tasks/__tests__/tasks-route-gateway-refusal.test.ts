/**
 * The board writes when the daemon refuses, and when it is down (T16144).
 *
 * @task T16144
 */

import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { resetDbState } from '@cleocode/core/store/sqlite';
import { showTask } from '@cleocode/core/tasks';
import { addTask } from '@cleocode/core/tasks/add';
import type { RequestEvent } from '@sveltejs/kit';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as create } from '../+server.js';
import { PATCH as patch, DELETE as remove } from '../[id]/+server.js';
import { POST as dispatch } from '../[id]/dispatch/+server.js';
import { POST as transition } from '../[id]/transition/+server.js';

const REFUSAL = 'This CLEO daemon answers only programs that send its token.';
let root: string;
let epic: string;
let task: string;
let server: Server;
let refusing: string;

/** Calls a route handler as the board does. */
function send(
  handler: (event: never) => Response | Promise<Response>,
  body: Record<string, unknown>,
  id = task,
): Promise<Response> {
  const event = {
    locals: { projectCtx: { projectPath: root, tasksDbExists: true } },
    params: { id },
    request: new Request('http://127.0.0.1/', { method: 'POST', body: JSON.stringify(body) }),
  } as unknown as RequestEvent;
  return Promise.resolve(handler(event as never));
}
const stored = async (id = task) => showTask(id, root, await getTaskAccessor(root));

describe('board writes without a willing daemon (T16144)', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'studio-gateway-refusal-'));
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    vi.stubEnv('CLEO_HOME', join(root, 'home'));
    server = createServer((_req, res) =>
      res
        .writeHead(401, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ success: false, error: { code: 'E_X', message: REFUSAL } })),
    );
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    refusing = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const acceptance = ['one', 'two', 'three', 'four', 'five'];
    // Only a saga may be a root (T11811).
    const saga = await addTask({ title: 'Saga', description: 'S', type: 'saga', acceptance }, root);
    const added = await addTask(
      { title: 'Epic', description: 'E', type: 'epic', parentId: saga.task.id, acceptance },
      root,
    );
    epic = added.task.id;
  });
  beforeEach(async () => {
    const added = await addTask(
      { title: 'Card', description: 'A card', parentId: epic, acceptance: ['a', 'b', 'c'] },
      root,
    );
    task = added.task.id;
  });
  afterAll(() => {
    server.close();
    resetDbState();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('passes a 401 on as a failure and writes nothing', async () => {
    vi.stubEnv('CLEO_GATEWAY_URL', refusing);
    const before = await stored();
    for (const [name, answer] of [
      ['create', await send(create, { title: 'New', parent: epic, acceptance: ['a', 'b', 'c'] })],
      ['patch', await send(patch, { title: 'Other' })],
      ['assignee', await send(patch, { assignee: 'someone' })],
      ['delete', await send(remove, {})],
      ['transition', await send(transition, { fromLane: 'ready', toLane: 'blocked' })],
      ['dispatch', await send(dispatch, {})],
    ] as const) {
      expect(answer.status, name).toBe(409);
      expect(await answer.json(), name).toMatchObject({
        success: false,
        error: { message: REFUSAL },
      });
    }
    expect(await stored()).toEqual(before);
  });

  it('writes through core when no daemon listens', async () => {
    vi.stubEnv('CLEO_GATEWAY_URL', 'http://127.0.0.1:1');
    const patched = await send(patch, { title: 'Renamed', assignee: 'someone' });
    expect(await patched.json()).toMatchObject({ success: true, data: { via: 'core' } });
    expect(await stored()).toMatchObject({ title: 'Renamed', assignee: 'someone' });

    const created = await send(create, { title: 'New', parent: epic, acceptance: ['a', 'b', 'c'] });
    const answer = (await created.json()) as { data: { taskId: string; via: string } };
    expect(answer.data.via).toBe('core');
    expect(await stored(answer.data.taskId)).toMatchObject({ title: 'New' });

    const removed = await send(remove, {});
    expect(await removed.json()).toMatchObject({ success: true, data: { via: 'core' } });
  });

  it('leaves a daemon of another project alone and writes to the selected one', async () => {
    const answers = { code: 'E_HTTP_OTHER_PROJECT', message: 'This CLEO daemon works on /other.' };
    const seen: unknown[] = [];
    const other = createServer((req, res) => {
      seen.push(req.headers['x-cleo-project']);
      res
        .writeHead(409, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ success: false, error: answers }));
    });
    await new Promise<void>((done) => other.listen(0, '127.0.0.1', done));
    // As `cleo web start` sets it: the folder Studio was started in, not the selected project.
    const elsewhere = mkdtempSync(join(tmpdir(), 'studio-elsewhere-'));
    vi.stubEnv('CLEO_ROOT', elsewhere);
    vi.stubEnv('CLEO_GATEWAY_URL', `http://127.0.0.1:${(other.address() as AddressInfo).port}`);
    try {
      const patched = await send(patch, { title: 'Here', assignee: 'someone' });
      expect(await patched.json()).toMatchObject({ success: true, data: { via: 'core' } });
      const moved = await send(transition, { fromLane: 'ready', toLane: 'blocked' });
      expect(await moved.json()).toMatchObject({ success: true, data: { via: 'core' } });
      const worker = await send(dispatch, {});
      expect(worker.status).toBe(503);
      expect(await worker.json()).toMatchObject({ error: { message: answers.message } });
      expect(new Set(seen)).toEqual(new Set([encodeURIComponent(root)]));
      expect(readdirSync(elsewhere)).toEqual([]);
    } finally {
      vi.stubEnv('CLEO_ROOT', undefined);
      other.close();
      rmSync(elsewhere, { recursive: true, force: true });
    }
    expect(await stored()).toMatchObject({ title: 'Here', assignee: 'someone', status: 'blocked' });
  });

  it('says which part of a change was saved', async () => {
    const half = createServer((req, res) => {
      const refused = req.url?.endsWith('/assignee');
      res
        .writeHead(refused ? 409 : 200, { 'Content-Type': 'application/json' })
        .end(
          JSON.stringify(
            refused ? { success: false, error: { message: REFUSAL } } : { success: true, data: {} },
          ),
        );
    });
    await new Promise<void>((done) => half.listen(0, '127.0.0.1', done));
    vi.stubEnv('CLEO_GATEWAY_URL', `http://127.0.0.1:${(half.address() as AddressInfo).port}`);
    try {
      const answer = await send(patch, { title: 'New', priority: 'high', assignee: 'someone' });
      expect(answer.status).toBe(409);
      expect(await answer.json()).toMatchObject({
        error: { message: `Saved: title, priority. Not saved: assignee. ${REFUSAL}` },
      });
    } finally {
      half.close();
    }
  });

  it('starts no worker when no daemon listens', async () => {
    vi.stubEnv('CLEO_GATEWAY_URL', 'http://127.0.0.1:1');
    const answer = await send(dispatch, {});
    expect(answer.status).toBe(503);
    expect(await answer.json()).toMatchObject({ error: { code: 'E_GATEWAY_UNREACHABLE' } });
  });
});
