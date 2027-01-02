/**
 * End-to-end `cleo goal wait` command coverage (T15869).
 *
 * @task T15869
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GoalTimerWait, GoalWaitOutcome } from '@cleocode/contracts/goal-wait.js';
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { goalCommand } from '../commands/goal.js';
import { getFormatContext, setFormatContext } from '../format-context.js';

const state = vi.hoisted(() => ({ root: '' }));
vi.mock('@cleocode/core/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cleocode/core/paths.js')>();
  return { ...actual, getProjectRoot: () => state.root };
});

const T0 = 1_798_000_000_000;
const WAIT: GoalTimerWait = {
  version: 1,
  waitId: 'wait-cli',
  generation: 4,
  holder: { goalSlug: 'goal-a', runId: 'run-a', taskId: 'T15869' },
  createdAt: T0,
  checks: 0,
  nextCheckAt: T0 + 1_000,
  cadence: { minIntervalMs: 10, maxIntervalMs: 100, factor: 2 },
  evaluation: 'host',
  wake: 'poll',
  onIdentityChange: 'supersede',
  reason: 'CLI integration',
  kind: 'timer',
  until: T0 + 1_000,
};

const OUTCOME: GoalWaitOutcome = {
  version: 1,
  waitId: WAIT.waitId,
  generation: WAIT.generation,
  outcome: 'resolved',
  observedAt: T0 + 2_000,
};

const format = getFormatContext();
let out: MockInstance<typeof process.stdout.write>;

beforeEach(() => {
  vi.stubEnv('CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS', '1');
  state.root = mkdtempSync(join(tmpdir(), 'cleo-goal-wait-cli-'));
  mkdirSync(join(state.root, '.cleo'), { recursive: true });
  // The test setup pins one store for the whole file, and that pin wins over the root.
  vi.stubEnv('CLEO_ROOT', state.root);
  vi.stubEnv('CLEO_DIR', join(state.root, '.cleo'));
  setFormatContext({ ...format, format: 'json', quiet: false });
  out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  process.exitCode = undefined;
});

afterEach(async () => {
  const { closeDb } = await import('@cleocode/core/internal');
  closeDb();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setFormatContext(format);
  rmSync(state.root, { recursive: true, force: true });
  process.exitCode = undefined;
});

type WaitVerb = 'record' | 'show' | 'due' | 'outcome' | 'resume' | 'cancel';

async function runWait(verb: WaitVerb, args: Record<string, unknown>): Promise<void> {
  const wait = goalCommand.subCommands?.wait;
  if (!wait || typeof wait === 'function') throw new Error('goal wait is not registered');
  const command = wait.subCommands?.[verb];
  if (!command || typeof command === 'function') throw new Error(`goal wait ${verb} is missing`);
  await command.run?.({ args, rawArgs: [], cmd: command });
}

function envelope(): {
  success: boolean;
  data?: Record<string, unknown>;
  error?: {
    code: string;
    fix?: string | null;
    details?: { currentGeneration?: number; waitStatus?: string };
  };
} {
  const call = out.mock.calls.at(-1)?.[0];
  return JSON.parse(String(call)) as {
    success: boolean;
    data?: Record<string, unknown>;
    error?: {
      code: string;
      fix?: string | null;
      details?: { currentGeneration?: number; waitStatus?: string };
    };
  };
}

describe('cleo goal wait', () => {
  it('cancels, records, shows, lists, resolves and resumes through LAFS envelopes', async () => {
    const cancelWait: GoalTimerWait = {
      ...WAIT,
      waitId: 'wait-cli-cancel',
      holder: { ...WAIT.holder, runId: 'run-cancel' },
    };
    await runWait('record', { descriptor: JSON.stringify(cancelWait) });
    expect(envelope().error).toBeUndefined();
    await runWait('cancel', {
      wait: cancelWait.waitId,
      generation: String(cancelWait.generation),
    });
    expect(envelope().error).toBeUndefined();
    expect(envelope()).toMatchObject({
      success: true,
      data: {
        waitId: cancelWait.waitId,
        generation: cancelWait.generation,
        status: 'cancelled',
        outcome: { outcome: 'cancelled' },
      },
    });
    await runWait('show', { _: [cancelWait.waitId], waitId: cancelWait.waitId });
    expect(envelope()).toMatchObject({
      success: true,
      data: { status: 'cancelled', wait: cancelWait, outcome: { outcome: 'cancelled' } },
    });

    await runWait('resume', { wait: cancelWait.waitId, generation: '4' });
    expect(envelope().error).toMatchObject({
      code: 'E_WAIT_NOT_TERMINAL',
      details: { currentGeneration: 4, waitStatus: 'cancelled' },
    });
    expect(envelope().error?.fix).toContain('cancelled');
    expect(envelope().error?.fix).not.toContain('retry with its current generation');
    process.exitCode = undefined;

    const terminalWait: GoalTimerWait = {
      ...WAIT,
      waitId: 'wait-cli-terminal',
      holder: { ...WAIT.holder, runId: 'run-terminal' },
    };
    const terminalOutcome: GoalWaitOutcome = { ...OUTCOME, waitId: terminalWait.waitId };
    await runWait('record', { descriptor: JSON.stringify(terminalWait) });
    await runWait('outcome', { outcome: JSON.stringify(terminalOutcome) });
    await runWait('cancel', {
      wait: terminalWait.waitId,
      generation: String(terminalWait.generation),
    });
    expect(envelope()).toMatchObject({
      success: false,
      error: { code: 'E_WAIT_ABANDON_REASON_REQUIRED' },
    });
    process.exitCode = undefined;
    await runWait('cancel', {
      wait: terminalWait.waitId,
      generation: String(terminalWait.generation),
      reason: 'Goal closed by the owner',
    });
    expect(envelope()).toMatchObject({
      success: true,
      data: { status: 'abandoned', abandonmentReason: 'Goal closed by the owner' },
    });
    await runWait('show', { _: [terminalWait.waitId], waitId: terminalWait.waitId });
    expect(envelope()).toMatchObject({
      success: true,
      data: {
        status: 'abandoned',
        outcome: terminalOutcome,
        abandonmentReason: 'Goal closed by the owner',
      },
    });
    await runWait('resume', {
      wait: terminalWait.waitId,
      generation: String(terminalWait.generation),
    });
    expect(envelope()).toMatchObject({
      success: false,
      error: { code: 'E_WAIT_ABANDONED' },
    });
    expect(envelope().error?.fix).toContain('will not resume');
    expect(envelope().error?.fix).not.toContain('retry with its current generation');
    process.exitCode = undefined;

    await runWait('record', { descriptor: JSON.stringify(WAIT) });
    expect(envelope().error).toBeUndefined();
    expect(envelope()).toMatchObject({ success: true, data: { wait: WAIT } });

    await runWait('show', { _: [WAIT.waitId], waitId: WAIT.waitId });
    expect(envelope()).toMatchObject({ success: true, data: { status: 'waiting', wait: WAIT } });

    await runWait('due', { goal: 'goal-a', run: 'run-a', now: String(T0 + 1_000) });
    expect(envelope()).toMatchObject({ success: true, data: { waits: [WAIT] } });

    await runWait('outcome', { outcome: JSON.stringify(OUTCOME) });
    expect(envelope()).toMatchObject({ success: true, data: { outcome: OUTCOME } });

    await runWait('show', { waitId: WAIT.waitId });
    expect(envelope().data).toMatchObject({ status: 'outcome', wait: WAIT, outcome: OUTCOME });

    await runWait('resume', { wait: WAIT.waitId, generation: '4' });
    expect(envelope()).toMatchObject({
      success: true,
      data: { holder: WAIT.holder, outcome: OUTCOME, generation: 5 },
    });

    await runWait('show', { _: [WAIT.waitId], waitId: WAIT.waitId });
    expect(envelope()).toMatchObject({
      success: true,
      data: { status: 'resumed', wait: { ...WAIT, generation: 5 }, outcome: OUTCOME },
    });

    await runWait('resume', { wait: WAIT.waitId, generation: '4' });
    expect(process.exitCode).toBe(1);
    expect(envelope()).toMatchObject({
      success: false,
      error: {
        code: 'E_WAIT_STALE_GENERATION',
        details: { currentGeneration: 5, waitStatus: 'resumed' },
      },
    });
    expect(envelope().error?.fix).toContain('cleo goal wait show wait-cli');
    expect(envelope().error?.fix).not.toContain('retry with its current generation');
    for (const verb of ['cancel', 'resume'] as const) {
      process.exitCode = undefined;
      await runWait(verb, { wait: WAIT.waitId, generation: '5' });
      expect(envelope().error).toMatchObject({
        code: 'E_WAIT_ALREADY_RESUMED',
        details: { currentGeneration: 5, waitStatus: 'resumed' },
      });
      expect(envelope().error?.fix).toContain('already resumed');
      expect(envelope().error?.fix).not.toContain('retry with its current generation');
    }
  });

  it('gives safe advice while waiting and follows a successor after supersession', async () => {
    const waitId = 'wait; echo unsafe';
    const wait = { ...WAIT, waitId, holder: { ...WAIT.holder, runId: 'run-another' } };
    await runWait('record', { descriptor: JSON.stringify(wait) });
    expect(envelope()).toMatchObject({ success: true });
    await runWait('resume', { wait: waitId, generation: '4' });
    expect(envelope().error).toMatchObject({
      code: 'E_WAIT_NOT_TERMINAL',
      details: { waitStatus: 'waiting' },
    });
    expect(envelope().error?.fix).toContain('terminal outcome');
    expect(envelope().error?.fix).not.toContain(waitId);
    process.exitCode = undefined;
    await runWait('record', {
      descriptor: JSON.stringify({
        ...wait,
        waitId: 'successor',
        generation: 5,
        supersedesWaitId: waitId,
      }),
    });
    await runWait('resume', { wait: waitId, generation: '4' });
    expect(envelope().error).toMatchObject({
      code: 'E_WAIT_STALE_GENERATION',
      details: { currentGeneration: 5, waitStatus: 'superseded' },
    });
    expect(envelope().error?.fix).toContain('successorWaitId');
  });

  it('numbers a wait by itself and names the exact command after a stale generation (T16503)', async () => {
    const { generation: _generation, ...unnumbered } = WAIT;
    const descriptor = JSON.stringify(unnumbered);
    await runWait('record', { descriptor });
    expect(envelope()).toMatchObject({
      success: true,
      data: { wait: { generation: 1 }, nextGeneration: 2 },
    });
    await runWait('outcome', { outcome: JSON.stringify({ ...OUTCOME, generation: 1 }) });
    await runWait('resume', { wait: WAIT.waitId, generation: '1' });
    expect(envelope()).toMatchObject({ data: { generation: 2, nextGeneration: 3 } });
    await runWait('show', { wait: WAIT.waitId });
    expect(envelope()).toMatchObject({ data: { wait: { generation: 2 }, nextGeneration: 3 } });

    await runWait('record', { descriptor, wait: 'wait-next', generation: '2' });
    expect(process.exitCode).toBe(1);
    const refused = envelope();
    expect(refused).toMatchObject({
      success: false,
      error: {
        code: 'E_WAIT_STALE_GENERATION',
        fix: `cleo goal wait record --descriptor '${descriptor}' --wait wait-next --generation 3`,
        details: { nextGeneration: 3 },
      },
    });
    process.exitCode = undefined;
    await runWait('record', { descriptor, wait: 'wait-next', generation: '3' });
    expect(envelope()).toMatchObject({
      success: true,
      data: { wait: { waitId: 'wait-next', generation: 3 }, nextGeneration: 4 },
    });
  });

  it('returns a typed error for an unreadable @file', async () => {
    await runWait('record', { descriptor: '@missing-goal-wait.json' });
    expect(envelope()).toMatchObject({
      success: false,
      error: { code: 'E_WAIT_INPUT_FILE_UNREADABLE' },
    });
    expect(envelope().error?.fix).toContain('inline JSON');
  });

  it.each([
    {
      name: 'unsupported versions',
      descriptor: { ...WAIT, version: 99 },
      code: 'E_WAIT_VERSION_UNSUPPORTED',
    },
    {
      name: 'empty task targets',
      descriptor: { ...WAIT, kind: 'task', ref: 'T15869', awaits: [] },
      code: 'E_WAIT_EMPTY_TARGET',
    },
    {
      name: 'empty CI targets',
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
    {
      name: 'unknown kinds',
      descriptor: { ...WAIT, kind: 'future-condition' },
      code: 'E_WAIT_KIND_UNSUPPORTED',
    },
    {
      name: 'missing holders',
      descriptor: { ...WAIT, holder: undefined },
      code: 'E_WAIT_HOLDER_INVALID',
    },
    {
      name: 'seconds-scale timestamps',
      descriptor: { ...WAIT, createdAt: 1_798_000_000 },
      code: 'E_WAIT_TIMESTAMP_INVALID',
    },
  ])('refuses $name through an error envelope', async ({ descriptor, code }) => {
    await runWait('record', { descriptor: JSON.stringify(descriptor) });
    expect(process.exitCode).toBe(1);
    expect(envelope()).toMatchObject({ success: false, error: { code } });
    expect(envelope().error?.fix).toContain('cleo goal wait');
  });
});
