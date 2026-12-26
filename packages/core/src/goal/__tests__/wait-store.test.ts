/**
 * Durable goal-wait persistence, crash recovery and generation fencing (T15869).
 *
 * @task T15869
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GoalTimerWait, GoalWaitOutcome } from '@cleocode/contracts/goal-wait.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb } from '../../store/sqlite.js';
import {
  getGoalWait,
  listDueGoalWaits,
  recordGoalWait,
  recordGoalWaitOutcome,
  resumeGoalWait,
} from '../wait-store.js';

let projectRoot: string;

const WAIT: GoalTimerWait = {
  version: 1,
  waitId: 'wait-1',
  generation: 4,
  holder: { goalSlug: 'goal-a', runId: 'run-a', taskId: 'T15869' },
  createdAt: 1_000,
  checks: 0,
  nextCheckAt: 2_000,
  expiresAt: 5_000,
  cadence: { minIntervalMs: 10, maxIntervalMs: 100, factor: 2 },
  evaluation: 'host',
  wake: 'poll',
  onIdentityChange: 'supersede',
  reason: 'wait for the host condition',
  kind: 'timer',
  until: 2_000,
};

const OUTCOME: GoalWaitOutcome = {
  version: 1,
  waitId: WAIT.waitId,
  generation: WAIT.generation,
  outcome: 'resolved',
  observedAt: 3_000,
  evidence: ['test-run:goal-wait'],
};

beforeEach(() => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  projectRoot = mkdtempSync(join(tmpdir(), 'cleo-goal-wait-store-'));
  mkdirSync(join(projectRoot, '.cleo'), { recursive: true });
});

afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
  rmSync(projectRoot, { recursive: true, force: true });
});

describe('goal wait store', () => {
  it('restores a persisted wait and lists only the exact run due for evaluation', async () => {
    await recordGoalWait(WAIT, projectRoot);
    await recordGoalWait(
      {
        ...WAIT,
        waitId: 'wait-other-run',
        holder: { ...WAIT.holder, runId: 'run-b' },
      },
      projectRoot,
    );

    closeDb();

    expect(await getGoalWait(WAIT.waitId, projectRoot)).toEqual(WAIT);
    expect(await listDueGoalWaits(WAIT.holder, 1_999, projectRoot)).toEqual([]);
    expect(await listDueGoalWaits(WAIT.holder, 2_000, projectRoot)).toEqual([WAIT]);
    expect(await listDueGoalWaits({ goalSlug: 'goal-a' }, 2_000, projectRoot)).toHaveLength(2);
  });

  it('survives a crash after the outcome and resumes the exact holder once', async () => {
    await recordGoalWait(WAIT, projectRoot);
    await recordGoalWaitOutcome(OUTCOME, projectRoot);

    closeDb();

    const resumed = await resumeGoalWait(
      { version: 1, waitId: WAIT.waitId, generation: WAIT.generation },
      projectRoot,
    );
    expect(resumed).toEqual({
      ok: true,
      waitId: WAIT.waitId,
      generation: WAIT.generation + 1,
      holder: WAIT.holder,
      outcome: OUTCOME,
    });
    expect(
      await resumeGoalWait(
        { version: 1, waitId: WAIT.waitId, generation: WAIT.generation },
        projectRoot,
      ),
    ).toEqual({
      ok: false,
      refusal: { code: 'E_WAIT_ALREADY_RESUMED', currentGeneration: WAIT.generation + 1 },
    });
    expect(await listDueGoalWaits(WAIT.holder, 3_000, projectRoot)).toEqual([]);
  });

  it('refuses non-terminal resume, stale writers and stale continuations', async () => {
    await recordGoalWait(WAIT, projectRoot);
    expect(
      await resumeGoalWait(
        { version: 1, waitId: WAIT.waitId, generation: WAIT.generation },
        projectRoot,
      ),
    ).toEqual({
      ok: false,
      refusal: { code: 'E_WAIT_NOT_TERMINAL', currentGeneration: WAIT.generation },
    });

    await expect(
      recordGoalWaitOutcome({ ...OUTCOME, generation: WAIT.generation - 1 }, projectRoot),
    ).rejects.toMatchObject({ code: 'E_WAIT_STALE_GENERATION' });

    await recordGoalWaitOutcome(OUTCOME, projectRoot);
    await expect(
      recordGoalWaitOutcome({ ...OUTCOME, observedAt: 3_001, evidence: ['retry'] }, projectRoot),
    ).resolves.toEqual(OUTCOME);
    expect(
      await resumeGoalWait(
        { version: 1, waitId: WAIT.waitId, generation: WAIT.generation - 1 },
        projectRoot,
      ),
    ).toEqual({
      ok: false,
      refusal: { code: 'E_WAIT_STALE_GENERATION', currentGeneration: WAIT.generation },
    });
  });
});
