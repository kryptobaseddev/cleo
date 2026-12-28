/**
 * No command stores hand-written handoff text, because only the checkpoint flags check who
 * saves one (T16164).
 *
 * @task T16164
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  bindTestSession,
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import { addTask } from '../add.js';
import { completeTask } from '../complete.js';
import { updateTask } from '../update.js';

const SESSION = 'ses_20261228000000_guard0';
const TEXT = JSON.stringify({ leadHandoff: null });
let env: TestDbEnv;

beforeEach(async () => {
  env = await createTestDb();
  await bindTestSession(env, SESSION);
  await seedTasks(env.accessor, [{ id: 'T001', title: 'Continuation', notes: ['First'] }]);
});
afterEach(() => env.cleanup());

const claim = (note?: string) =>
  env.accessor.claimTask('T001', {
    sessionId: SESSION,
    agentId: null,
    leaseMs: 60_000,
    mode: 'acquire',
    note,
  });

it.each<[string, () => Promise<unknown>]>([
  ['update --note', () => updateTask({ taskId: 'T001', notes: TEXT }, env.tempDir, env.accessor)],
  [
    'complete --notes',
    () => completeTask({ taskId: 'T001', notes: TEXT }, env.tempDir, env.accessor),
  ],
  ['add --notes', () => addTask({ title: 'New task', notes: TEXT }, env.tempDir, env.accessor)],
  ['claim --note', () => claim(TEXT)],
  [
    'unclaim --note',
    async () => {
      await claim();
      await env.accessor.unclaimTask('T001', { sessionId: SESSION, note: TEXT });
    },
  ],
])('%s refuses raw handoff text and writes nothing', async (_, run) => {
  await expect(run()).rejects.toThrow('A plain note cannot save or retire a lead handoff.');
  expect((await env.accessor.loadSingleTask('T001'))?.notes).toEqual(['First']);
});
