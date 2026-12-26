/**
 * End-to-end `cleo goal wait` command coverage (T15869).
 *
 * @task T15869
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GoalTimerWait, GoalWaitOutcome } from '@cleocode/contracts/goal-wait.js';
import { closeDb } from '@cleocode/core/store/sqlite.js';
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
  setFormatContext({ ...format, format: 'json', quiet: false });
  out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  process.exitCode = undefined;
});

afterEach(() => {
  closeDb();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setFormatContext(format);
  rmSync(state.root, { recursive: true, force: true });
  process.exitCode = undefined;
});

type WaitVerb = 'record' | 'show' | 'due' | 'outcome' | 'resume';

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
  error?: { code: string; fix?: string | null; details?: { currentGeneration?: number } };
} {
  const call = out.mock.calls.at(-1)?.[0];
  return JSON.parse(String(call)) as {
    success: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; fix?: string | null; details?: { currentGeneration?: number } };
  };
}

describe('cleo goal wait', () => {
  it('records, shows, lists, resolves and resumes through LAFS envelopes', async () => {
    await runWait('record', { descriptor: JSON.stringify(WAIT) });
    expect(envelope().error).toBeUndefined();
    expect(envelope()).toMatchObject({ success: true, data: { wait: WAIT } });

    await runWait('show', { _: [WAIT.waitId], waitId: WAIT.waitId });
    expect(envelope()).toMatchObject({ success: true, data: { wait: WAIT } });

    await runWait('due', { goal: 'goal-a', run: 'run-a', now: String(T0 + 1_000) });
    expect(envelope()).toMatchObject({ success: true, data: { waits: [WAIT] } });

    await runWait('outcome', { outcome: JSON.stringify(OUTCOME) });
    expect(envelope()).toMatchObject({ success: true, data: { outcome: OUTCOME } });

    await runWait('resume', { wait: WAIT.waitId, generation: '4' });
    expect(envelope()).toMatchObject({
      success: true,
      data: { holder: WAIT.holder, outcome: OUTCOME, generation: 5 },
    });

    await runWait('show', { _: [WAIT.waitId], waitId: WAIT.waitId });
    expect(envelope()).toMatchObject({
      success: true,
      data: { wait: { ...WAIT, generation: 5 }, outcome: OUTCOME },
    });

    await runWait('resume', { wait: WAIT.waitId, generation: '4' });
    expect(process.exitCode).toBe(1);
    expect(envelope()).toMatchObject({
      success: false,
      error: { code: 'E_WAIT_STALE_GENERATION', details: { currentGeneration: 5 } },
    });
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
