/**
 * Durable goal-wait persistence, crash recovery and generation fencing (T15869).
 *
 * @task T15869
 */

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type {
  GoalExternalWait,
  GoalTimerWait,
  GoalWaitOutcome,
} from '@cleocode/contracts/goal-wait.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, getNativeDb } from '../../store/sqlite.js';
import {
  cancelGoalWait,
  getGoalWait,
  getGoalWaitSnapshot,
  listDueGoalWaits,
  nextGoalWaitGeneration,
  recordGoalWait,
  recordGoalWaitOutcome,
  resumeGoalWait,
} from '../wait-store.js';

let projectRoot: string;
const T0 = 1_798_000_000_000;
const execFileAsync = promisify(execFile);

const WAIT: GoalTimerWait = {
  version: 1,
  waitId: 'wait-1',
  generation: 4,
  holder: { goalSlug: 'goal-a', runId: 'run-a', taskId: 'T15869' },
  createdAt: T0,
  checks: 0,
  nextCheckAt: T0 + 1_000,
  expiresAt: T0 + 4_000,
  cadence: { minIntervalMs: 10, maxIntervalMs: 100, factor: 2 },
  evaluation: 'host',
  wake: 'poll',
  onIdentityChange: 'supersede',
  reason: 'wait for the host condition',
  kind: 'timer',
  until: T0 + 1_000,
};

const OUTCOME: GoalWaitOutcome = {
  version: 1,
  waitId: WAIT.waitId,
  generation: WAIT.generation,
  outcome: 'resolved',
  observedAt: T0 + 2_000,
  evidence: ['test-run:goal-wait'],
};

function malformedWait(value: object): GoalExternalWait {
  return JSON.parse(JSON.stringify(value)) as GoalExternalWait;
}

function malformedOutcome(value: object): GoalWaitOutcome {
  return JSON.parse(JSON.stringify(value)) as GoalWaitOutcome;
}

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
    expect(await listDueGoalWaits(WAIT.holder, T0 + 999, projectRoot)).toEqual([]);
    expect(await listDueGoalWaits(WAIT.holder, T0 + 1_000, projectRoot)).toEqual([WAIT]);
    expect(await listDueGoalWaits({ goalSlug: 'goal-a' }, T0 + 1_000, projectRoot)).toHaveLength(2);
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
    expect(await getGoalWait(WAIT.waitId, projectRoot)).toEqual({
      ...WAIT,
      generation: WAIT.generation + 1,
    });
    expect(
      await resumeGoalWait(
        { version: 1, waitId: WAIT.waitId, generation: WAIT.generation },
        projectRoot,
      ),
    ).toEqual({
      ok: false,
      status: 'resumed',
      refusal: { code: 'E_WAIT_STALE_GENERATION', currentGeneration: WAIT.generation + 1 },
    });
    expect(await listDueGoalWaits(WAIT.holder, T0 + 2_000, projectRoot)).toEqual([]);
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
      status: 'waiting',
      refusal: { code: 'E_WAIT_NOT_TERMINAL', currentGeneration: WAIT.generation },
    });

    await expect(
      recordGoalWaitOutcome({ ...OUTCOME, generation: WAIT.generation - 1 }, projectRoot),
    ).rejects.toMatchObject({ code: 'E_WAIT_STALE_GENERATION' });

    await recordGoalWaitOutcome(OUTCOME, projectRoot);
    await expect(
      recordGoalWaitOutcome({ ...OUTCOME, observedAt: T0 + 2_001 }, projectRoot),
    ).resolves.toEqual(OUTCOME);
    await expect(
      recordGoalWaitOutcome(
        { ...OUTCOME, observedAt: T0 + 2_001, evidence: ['retry'] },
        projectRoot,
      ),
    ).rejects.toMatchObject({ code: 'E_WAIT_ALREADY_RESOLVED' });
    expect(
      await resumeGoalWait(
        { version: 1, waitId: WAIT.waitId, generation: WAIT.generation - 1 },
        projectRoot,
      ),
    ).toEqual({
      ok: false,
      status: 'outcome',
      refusal: { code: 'E_WAIT_STALE_GENERATION', currentGeneration: WAIT.generation },
    });
  });

  it('refuses conflicting retries, holder-busy writes and stale superseding generations', async () => {
    await recordGoalWait(WAIT, projectRoot);
    await expect(
      recordGoalWait({ ...WAIT, reason: 'a different condition' }, projectRoot),
    ).rejects.toMatchObject({ code: 'E_WAIT_CONFLICT' });
    await expect(
      recordGoalWait({ ...WAIT, waitId: 'wait-busy', generation: 5 }, projectRoot),
    ).rejects.toMatchObject({ code: 'E_WAIT_HOLDER_BUSY' });
    await expect(
      recordGoalWait(
        { ...WAIT, waitId: 'wait-stale', generation: 3, supersedesWaitId: WAIT.waitId },
        projectRoot,
      ),
    ).rejects.toMatchObject({ code: 'E_WAIT_STALE_GENERATION' });
    expect(await listDueGoalWaits(WAIT.holder, T0 + 1_000, projectRoot)).toEqual([WAIT]);
  });

  it('refuses a successor that names a missing predecessor', async () => {
    await expect(
      recordGoalWait({ ...WAIT, supersedesWaitId: 'wait-ghost' }, projectRoot),
    ).rejects.toMatchObject({ code: 'E_WAIT_SUPERSEDES_NOT_FOUND' });
    expect(await getGoalWait(WAIT.waitId, projectRoot)).toBeNull();
  });

  it('refuses a successor whose holder differs from its predecessor', async () => {
    await recordGoalWait(WAIT, projectRoot);
    await expect(
      recordGoalWait(
        {
          ...WAIT,
          waitId: 'wait-foreign',
          generation: 5,
          holder: { ...WAIT.holder, runId: 'run-b' },
          supersedesWaitId: WAIT.waitId,
        },
        projectRoot,
      ),
    ).rejects.toMatchObject({ code: 'E_WAIT_SUPERSEDES_HOLDER_MISMATCH' });
    expect(await getGoalWait('wait-foreign', projectRoot)).toBeNull();
    expect(await getGoalWaitSnapshot(WAIT.waitId, projectRoot)).toEqual({
      status: 'waiting',
      wait: WAIT,
    });
  });

  it('refuses direct superseded outcomes for missing or foreign successors', async () => {
    await recordGoalWait(WAIT, projectRoot);
    const missing: GoalWaitOutcome = {
      ...OUTCOME,
      outcome: 'superseded',
      successorWaitId: 'wait-ghost',
    };
    await expect(recordGoalWaitOutcome(missing, projectRoot)).rejects.toMatchObject({
      code: 'E_WAIT_SUPERSEDES_NOT_FOUND',
    });
    const foreign: GoalTimerWait = {
      ...WAIT,
      waitId: 'wait-foreign',
      holder: { ...WAIT.holder, runId: 'run-b' },
    };
    await recordGoalWait(foreign, projectRoot);
    await expect(
      recordGoalWaitOutcome({ ...missing, successorWaitId: foreign.waitId }, projectRoot),
    ).rejects.toMatchObject({ code: 'E_WAIT_SUPERSEDES_HOLDER_MISMATCH' });
    expect(await getGoalWaitSnapshot(WAIT.waitId, projectRoot)).toEqual({
      status: 'waiting',
      wait: WAIT,
    });
    expect(
      await resumeGoalWait(
        { version: 1, waitId: WAIT.waitId, generation: WAIT.generation },
        projectRoot,
      ),
    ).toEqual({
      ok: false,
      status: 'waiting',
      refusal: { code: 'E_WAIT_NOT_TERMINAL', currentGeneration: WAIT.generation },
    });
  });

  it('records a linked superseding outcome idempotently and fences its predecessor', async () => {
    await recordGoalWait(WAIT, projectRoot);
    const successor: GoalTimerWait = {
      ...WAIT,
      waitId: 'wait-2',
      generation: WAIT.generation + 1,
      supersedesWaitId: WAIT.waitId,
    };
    const native = getNativeDb(projectRoot);
    if (!native) throw new Error('Goal wait test store did not open');
    native
      .prepare(
        `INSERT INTO tasks_goal_wait
          (wait_id, goal_slug, run_id, generation, kind, descriptor, status, next_check_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'resumed', ?, ?, ?)`,
      )
      .run(
        successor.waitId,
        successor.holder.goalSlug,
        successor.holder.runId,
        successor.generation,
        successor.kind,
        JSON.stringify(successor),
        successor.nextCheckAt,
        successor.createdAt,
        successor.createdAt,
      );
    const outcome: GoalWaitOutcome = {
      ...OUTCOME,
      outcome: 'superseded',
      successorWaitId: successor.waitId,
    };
    await expect(recordGoalWaitOutcome(outcome, projectRoot)).resolves.toEqual(outcome);
    await expect(
      recordGoalWaitOutcome({ ...outcome, observedAt: outcome.observedAt + 1 }, projectRoot),
    ).resolves.toEqual(outcome);
    expect(
      await resumeGoalWait(
        { version: 1, waitId: WAIT.waitId, generation: WAIT.generation },
        projectRoot,
      ),
    ).toEqual({
      ok: false,
      status: 'superseded',
      refusal: { code: 'E_WAIT_STALE_GENERATION', currentGeneration: successor.generation },
    });
  });

  it('supersedes a waiting row atomically and points its stale resume at the successor', async () => {
    const successor: GoalTimerWait = {
      ...WAIT,
      waitId: 'wait-2',
      generation: WAIT.generation + 1,
      supersedesWaitId: WAIT.waitId,
    };
    await recordGoalWait(WAIT, projectRoot);
    await recordGoalWait(successor, projectRoot);
    expect(await getGoalWaitSnapshot(WAIT.waitId, projectRoot)).toMatchObject({
      status: 'superseded',
      outcome: { outcome: 'superseded', successorWaitId: successor.waitId },
    });
    expect(await listDueGoalWaits(WAIT.holder, T0 + 1_000, projectRoot)).toEqual([successor]);
    expect(
      await resumeGoalWait(
        { version: 1, waitId: WAIT.waitId, generation: WAIT.generation },
        projectRoot,
      ),
    ).toEqual({
      ok: false,
      status: 'superseded',
      refusal: { code: 'E_WAIT_STALE_GENERATION', currentGeneration: successor.generation },
    });
  });

  it('abandons a terminal wait for a named successor without changing its outcome', async () => {
    await recordGoalWait(WAIT, projectRoot);
    await recordGoalWaitOutcome(OUTCOME, projectRoot);
    await expect(
      recordGoalWait({ ...WAIT, waitId: 'wait-terminal-busy', generation: 5 }, projectRoot),
    ).rejects.toMatchObject({ code: 'E_WAIT_HOLDER_BUSY' });
    const successor: GoalTimerWait = {
      ...WAIT,
      waitId: 'wait-terminal-successor',
      generation: 5,
      supersedesWaitId: WAIT.waitId,
    };
    await recordGoalWait(successor, projectRoot);
    expect(await getGoalWaitSnapshot(WAIT.waitId, projectRoot)).toEqual({
      status: 'abandoned',
      wait: WAIT,
      outcome: OUTCOME,
    });
    expect(
      await resumeGoalWait(
        { version: 1, waitId: WAIT.waitId, generation: WAIT.generation },
        projectRoot,
      ),
    ).toEqual({
      ok: false,
      status: 'abandoned',
      refusal: { code: 'E_WAIT_ABANDONED', currentGeneration: successor.generation },
    });
    expect(await listDueGoalWaits(WAIT.holder, T0 + 1_000, projectRoot)).toEqual([successor]);
  });

  it('advances the holder fence after resume', async () => {
    await recordGoalWait(WAIT, projectRoot);
    await recordGoalWaitOutcome(OUTCOME, projectRoot);
    expect(
      await resumeGoalWait(
        { version: 1, waitId: WAIT.waitId, generation: WAIT.generation },
        projectRoot,
      ),
    ).toMatchObject({ ok: true, generation: 5, outcome: OUTCOME });
    await expect(
      recordGoalWait(
        { ...WAIT, waitId: 'wait-after-resume', generation: 5, supersedesWaitId: WAIT.waitId },
        projectRoot,
      ),
    ).rejects.toMatchObject({
      code: 'E_WAIT_STALE_GENERATION',
      nextGeneration: 6,
      fix: expect.stringContaining('generation 6'),
    });
    expect(await nextGoalWaitGeneration(WAIT.holder, projectRoot)).toBe(6);
    const next: GoalTimerWait = {
      ...WAIT,
      waitId: 'wait-after-resume',
      generation: 6,
      supersedesWaitId: WAIT.waitId,
    };
    expect(await recordGoalWait(next, projectRoot)).toEqual(next);
  });

  it('gives a wait without a generation the next one, and the same one on a retry (T16503)', async () => {
    const { generation: _generation, ...unnumbered } = WAIT;
    const first = await recordGoalWait(unnumbered, projectRoot);
    expect(first).toEqual({ ...WAIT, generation: 1 });
    expect(await recordGoalWait(unnumbered, projectRoot)).toEqual(first);
    await recordGoalWaitOutcome({ ...OUTCOME, generation: 1 }, projectRoot);
    await resumeGoalWait({ version: 1, waitId: WAIT.waitId, generation: 1 }, projectRoot);
    expect(await recordGoalWait({ ...unnumbered, waitId: 'wait-2' }, projectRoot)).toMatchObject({
      waitId: 'wait-2',
      generation: 3,
    });
  });

  it('cancels a waiting row idempotently', async () => {
    const request = { version: 1 as const, waitId: WAIT.waitId, generation: WAIT.generation };
    await recordGoalWait(WAIT, projectRoot);
    const cancelled = await cancelGoalWait(request, projectRoot);
    expect(cancelled).toMatchObject({
      ok: true,
      status: 'cancelled',
      outcome: { outcome: 'cancelled' },
    });
    expect(await cancelGoalWait(request, projectRoot)).toEqual(cancelled);
    expect(await getGoalWaitSnapshot(WAIT.waitId, projectRoot)).toMatchObject({
      status: 'cancelled',
      outcome: { outcome: 'cancelled' },
    });
  });

  it('rolls back a cancellation outcome when the wait update is lost', async () => {
    const request = { version: 1 as const, waitId: WAIT.waitId, generation: WAIT.generation };
    await recordGoalWait(WAIT, projectRoot);
    const native = getNativeDb(projectRoot);
    if (!native) throw new Error('Goal wait test store did not open');
    native.exec(
      "CREATE TRIGGER ignore_wait_cancel BEFORE UPDATE ON tasks_goal_wait WHEN NEW.status = 'cancelled' BEGIN SELECT RAISE(IGNORE); END;",
    );

    await expect(cancelGoalWait(request, projectRoot)).rejects.toMatchObject({
      code: 'E_WAIT_STALE_GENERATION',
    });
    native.exec('DROP TRIGGER ignore_wait_cancel;');
    expect(await getGoalWaitSnapshot(WAIT.waitId, projectRoot)).toEqual({
      status: 'waiting',
      wait: WAIT,
    });
    expect(await listDueGoalWaits(WAIT.holder, T0 + 1_000, projectRoot)).toEqual([WAIT]);
  });

  it('requires a durable reason to abandon a terminal row without a successor', async () => {
    const request = { version: 1 as const, waitId: WAIT.waitId, generation: WAIT.generation };
    await recordGoalWait(WAIT, projectRoot);
    await recordGoalWaitOutcome(OUTCOME, projectRoot);
    await expect(cancelGoalWait(request, projectRoot)).rejects.toMatchObject({
      code: 'E_WAIT_ABANDON_REASON_REQUIRED',
    });
    expect(await getGoalWaitSnapshot(WAIT.waitId, projectRoot)).toEqual({
      status: 'outcome',
      wait: WAIT,
      outcome: OUTCOME,
    });
    const abandoned = await cancelGoalWait(
      { ...request, reason: 'Goal closed by the owner' },
      projectRoot,
    );
    expect(abandoned).toEqual({
      ok: true,
      waitId: WAIT.waitId,
      generation: WAIT.generation,
      status: 'abandoned',
      outcome: OUTCOME,
      abandonmentReason: 'Goal closed by the owner',
    });
    expect(await getGoalWaitSnapshot(WAIT.waitId, projectRoot)).toEqual({
      status: 'abandoned',
      wait: WAIT,
      outcome: OUTCOME,
      abandonmentReason: 'Goal closed by the owner',
    });
    expect(await resumeGoalWait(request, projectRoot)).toEqual({
      ok: false,
      status: 'abandoned',
      refusal: { code: 'E_WAIT_ABANDONED', currentGeneration: WAIT.generation },
    });
  });

  it.each([
    { descriptor: { ...WAIT, holder: undefined }, code: 'E_WAIT_HOLDER_INVALID' },
    { descriptor: { ...WAIT, kind: 'future-condition' }, code: 'E_WAIT_KIND_UNSUPPORTED' },
    {
      descriptor: {
        ...WAIT,
        kind: 'ci',
        ref: 'run-1',
        repository: 'owner/repo',
        workflow: 'CI',
        headSha: 'a'.repeat(40),
        awaits: '',
      },
      code: 'E_WAIT_EMPTY_TARGET',
    },
    { descriptor: { ...WAIT, createdAt: 1_798_000_000 }, code: 'E_WAIT_TIMESTAMP_INVALID' },
  ])('refuses a malformed descriptor with $code and a fix', async ({ descriptor, code }) => {
    await expect(recordGoalWait(malformedWait(descriptor), projectRoot)).rejects.toMatchObject({
      code,
      fix: expect.stringContaining('cleo goal wait'),
    });
  });

  it.each([
    {
      outcome: { ...OUTCOME, outcome: 'superseded', successorWaitId: undefined },
      code: 'E_WAIT_INPUT_INVALID',
    },
    { outcome: { ...OUTCOME, outcome: 'unexpected' }, code: 'E_WAIT_INPUT_INVALID' },
    {
      outcome: { ...OUTCOME, outcome: 'failed', evidence: undefined },
      code: 'E_WAIT_EVIDENCE_REQUIRED',
    },
    {
      outcome: { ...OUTCOME, observedAt: 1_798_000_000 },
      code: 'E_WAIT_TIMESTAMP_INVALID',
    },
  ])('refuses a malformed outcome with $code', async ({ outcome, code }) => {
    await recordGoalWait(WAIT, projectRoot);
    await expect(
      recordGoalWaitOutcome(malformedOutcome(outcome), projectRoot),
    ).rejects.toMatchObject({ code, fix: expect.stringContaining('cleo goal wait') });
  });

  it('lets exactly one competing record win a holder', async () => {
    const results = await Promise.allSettled([
      recordGoalWait({ ...WAIT, waitId: 'race-a' }, projectRoot),
      recordGoalWait({ ...WAIT, waitId: 'race-b', generation: 5 }, projectRoot),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected).toMatchObject({ reason: { code: 'E_WAIT_HOLDER_BUSY' } });
  });

  it('gives one winner and one typed stale loser in a real two-process resume race', async () => {
    await recordGoalWait(WAIT, projectRoot);
    await recordGoalWaitOutcome(OUTCOME, projectRoot);
    closeDb();
    const moduleUrl = new URL('../../../dist/goal/wait-store.js', import.meta.url).href;
    const source =
      `const { resumeGoalWait } = await import(${JSON.stringify(moduleUrl)});\n` +
      `const result = await resumeGoalWait(${JSON.stringify({ version: 1, waitId: WAIT.waitId, generation: WAIT.generation })}, ${JSON.stringify(projectRoot)});\n` +
      'process.stdout.write(JSON.stringify(result));';
    const run = () =>
      execFileAsync(process.execPath, ['--input-type=module', '--eval', source], {
        cwd: projectRoot,
        env: { ...process.env, CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1' },
        timeout: 30_000,
      });
    const runs = await Promise.all([run(), run()]);
    const results = runs.map(
      ({ stdout }) => JSON.parse(stdout) as Awaited<ReturnType<typeof resumeGoalWait>>,
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([
      {
        ok: false,
        status: 'resumed',
        refusal: { code: 'E_WAIT_STALE_GENERATION', currentGeneration: WAIT.generation + 1 },
      },
    ]);
  });
});
