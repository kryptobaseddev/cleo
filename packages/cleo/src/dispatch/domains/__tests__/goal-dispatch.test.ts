/**
 * The goal domain reads the current project's goals and nothing else (T16332).
 *
 * @task T16332
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalHandler } from '../goal.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cleo-goal-dispatch-'));
  mkdirSync(join(root, '.cleo'));
  mkdirSync(join(root, '.opencode', 'goals', 'ship-a'), { recursive: true });
  writeFileSync(
    join(root, '.opencode', 'goals', 'ship-a', 'goal.yaml'),
    'schema: goal/v1\nid: ship-a\ntitle: Ship A\ncleo: {tasks: [T1]}\n',
  );
  vi.stubEnv('CLEO_ROOT', root);
  vi.stubEnv('PATH', join(root, 'no-bins'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('GoalHandler (T16332)', () => {
  it('T16416 exposes a read only, distinguishes missing runtime and refuses invalid input', async () => {
    const handler = new GoalHandler();
    expect(handler.getSupportedOperations()).toMatchObject({
      query: expect.arrayContaining(['list']),
      mutate: [],
    });
    expect((await handler.query('list', { slug: 1 })).error?.code).toBe('E_INVALID_INPUT');
    expect((await handler.query('list', { slug: 'other' })).error?.code).toBe('E_NOT_FOUND');
    expect((await handler.query('list')).error?.code).toBe('E_GOAL_RUNTIME_MISSING');
    expect((await handler.mutate('list')).success).toBe(false);
  });

  it('answers status, progress and draft.show for the current project', async () => {
    const handler = new GoalHandler();
    expect(await handler.query('status', { taskId: 'T1' })).toMatchObject({
      success: true,
      data: { runtime: 'not-installed', live: null, goals: [{ slug: 'ship-a', tasks: ['T1'] }] },
    });
    expect(await handler.query('progress')).toMatchObject({
      success: true,
      data: { runtime: 'not-installed', run: null },
    });
    expect(await handler.query('draft.show', { slug: 'ship-a' })).toMatchObject({
      success: true,
      data: { slug: 'ship-a', tasks: ['T1'] },
    });
  });

  it('refuses a draft read without a slug, an unknown slug and every mutation', async () => {
    const handler = new GoalHandler();
    expect((await handler.query('draft.show')).error?.code).toBe('E_INVALID_INPUT');
    expect((await handler.query('draft.show', { slug: 'nope' })).error?.code).toBe('E_NOT_FOUND');
    for (const op of ['start', 'close', 'approve', 'draft']) {
      expect((await handler.mutate(op)).success, op).toBe(false);
    }
  });
});
