/**
 * `cleo goal` exposes only the goal protocol verbs (T13797): CLEO's own goal
 * loop (`set`/`status`/`advance`/`subgoal`/`append`) is retired, and the
 * protocol verbs drive the standalone runtime. Behaviour is covered by
 * `packages/core/src/goal/__tests__/`.
 *
 * @task T13797
 */

import { engineError } from '@cleocode/contracts/engine-result.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { goalCommand } from '../commands/goal.js';
import { getFormatContext, setFormatContext } from '../format-context.js';

const { startGoal } = vi.hoisted(() => ({ startGoal: vi.fn() }));
vi.mock('@cleocode/core/goal/start.js', () => ({ startGoal }));

describe('cleo goal — protocol verbs only (T13797)', () => {
  it('exposes the runtime commands and none of the retired goal-loop verbs', () => {
    expect(Object.keys(goalCommand.subCommands ?? {}).sort()).toEqual([
      'close',
      'draft',
      'end',
      'install',
      'list',
      'resume',
      'start',
      'status',
      'store',
      'wait',
    ]);
  });
});

describe('cleo goal start — runtime failures (T15448)', () => {
  const format = getFormatContext();
  afterEach(() => {
    setFormatContext(format);
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it.each(['json', 'human'] as const)('shows the runtime stderr in %s output', async (kind) => {
    const details = { runtimeCode: null, runtimeExitCode: 70, runtimeStderr: 'fatal: the cause' };
    startGoal.mockResolvedValue(
      engineError('E_GOAL_RUNTIME_FAILED', 'No receipt.', {
        exitCode: 1,
        fix: 'Check it.',
        details,
      }),
    );
    setFormatContext({ ...format, format: kind, quiet: false });
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const start = await goalCommand.subCommands?.start;
    if (!start || typeof start === 'function') throw new Error('goal start is not registered');
    await start.run?.({ args: { _: ['g'], slug: 'g' }, rawArgs: ['g'], cmd: start });
    if (kind === 'json') {
      expect(JSON.parse(String(out.mock.calls[0]?.[0]))).toMatchObject({ error: { details } });
    } else {
      expect(err.mock.calls.join('')).toContain('fatal: the cause');
    }
    expect(process.exitCode).toBe(1);
  });
});
