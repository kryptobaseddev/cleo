/**
 * `cleo done` handler (T12623 · T12625): one envelope per call, record before
 * complete, and every stop is `E_DONE_BLOCKED` with one next step.
 *
 * Supersedes the T12623 guard test: `--satisfies` / `--pr` were refused
 * without `--plan` only until the write path existed; they now shape the
 * recorded evidence, and an invalid `--pr` is still refused before anything
 * runs.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const recordTaskDone = vi.fn();
const recordTasksDone = vi.fn();
const planTaskDone = vi.fn();
const dispatchRaw = vi.fn();
const cliError = vi.fn();
const cliOutput = vi.fn();
const sweepMergedClosures = vi.fn();

vi.mock('@cleocode/core/tasks/done-record.js', () => ({ recordTaskDone, recordTasksDone }));
vi.mock('@cleocode/core/tasks/done-plan.js', async (orig) => ({
  ...(await orig<typeof import('@cleocode/core/tasks/done-plan.js')>()),
  planTaskDone,
}));
vi.mock('@cleocode/core/tasks/merge-close.js', () => ({
  sweepMergedClosures,
  mergeReceiptFor: vi.fn(),
  MERGE_SWEEP_CHILD_TIMEOUT_MS: 1,
}));
vi.mock('@cleocode/core/paths.js', () => ({ getProjectRoot: () => '/p' }));
vi.mock('../../../dispatch/adapters/cli.js', () => ({ dispatchRaw }));
vi.mock('../../renderers/index.js', () => ({ cliError, cliOutput }));

const { doneCommand } = await import('../done.js');
const { getFieldContext, resolveFieldContext, setFieldContext } = await import(
  '../../field-context.js'
);

async function runDone(args: Record<string, unknown>): Promise<void> {
  await doneCommand.run?.({ args, rawArgs: [], cmd: doneCommand } as never);
}

const recorded = {
  success: true,
  data: { taskId: 'T1', recordedGates: ['implemented'], plan: { big: true } },
};

afterEach(() => {
  for (const fn of [
    recordTaskDone,
    recordTasksDone,
    planTaskDone,
    dispatchRaw,
    cliError,
    cliOutput,
    sweepMergedClosures,
  ])
    fn.mockReset();
  process.exitCode = undefined;
  setFieldContext(resolveFieldContext({}));
});

describe('cleo done', () => {
  it('--if-match is checked by the record step and never forwarded to complete (T12503)', async () => {
    recordTaskDone.mockResolvedValue(recorded);
    dispatchRaw.mockResolvedValue({ success: true, data: { updated: ['T1'] } });
    await runDone({ taskId: 'T1', 'if-match': '2026-09-29T00:00:00.000Z' });
    expect(recordTaskDone).toHaveBeenCalledWith('T1', {
      projectRoot: '/p',
      expectedUpdatedAt: '2026-09-29T00:00:00.000Z',
    });
    const params = dispatchRaw.mock.calls[0]?.[3] as Record<string, unknown>;
    expect(params['expectedUpdatedAt']).toBeUndefined();
  });

  it('T14072: --shared-evidence, the remedy the shared-atom warning names, is a done flag and reaches the record step', async () => {
    expect(Object.keys(doneCommand.args ?? {})).toContain('shared-evidence');
    recordTaskDone.mockResolvedValue(recorded);
    dispatchRaw.mockResolvedValue({ success: true, data: { updated: ['T1'] } });
    await runDone({ taskId: 'T1', pr: '2488', 'shared-evidence': true });
    expect(cliError).not.toHaveBeenCalled();
    expect(recordTaskDone.mock.calls[0]?.[1]).toMatchObject({ sharedEvidence: true });
    recordTaskDone.mockClear();
    await runDone({ taskId: 'T1', pr: '2488' });
    expect(recordTaskDone.mock.calls[0]?.[1]).not.toHaveProperty('sharedEvidence');
  });

  it('refuses --if-match with several task ids before recording anything (T12503)', async () => {
    await runDone({ taskId: 'T1', _: ['T2'], 'if-match': '2026-09-29T00:00:00.000Z' });
    expect(recordTasksDone).not.toHaveBeenCalled();
    expect(recordTaskDone).not.toHaveBeenCalled();
    expect(cliError.mock.calls[0]?.[1]).toBe('E_INVALID_INPUT');
    expect(process.exitCode).toBe(2);
  });

  it('T14361: --report without proof is refused before recording; with proof it records', async () => {
    const head = 'Implementation complete. manifest:e1\nconclusion: done\nblocker: none';
    await runDone({ taskId: 'T1', report: head });
    expect(recordTaskDone).not.toHaveBeenCalled();
    expect(cliError.mock.calls[0]?.[1]).toBe('E_WORKER_REPORT_PROOF');
    expect(process.exitCode).toBe(61);

    cliError.mockReset();
    process.exitCode = undefined;
    recordTaskDone.mockResolvedValue(recorded);
    dispatchRaw.mockResolvedValue({ success: true, data: { updated: ['T1'] } });
    await runDone({ taskId: 'T1', report: `${head}\nproof: https://github.com/o/r/pull/1` });
    expect(cliError).not.toHaveBeenCalled();
    expect(recordTaskDone).toHaveBeenCalledOnce();
  });

  it('T14361: --report over 100 words is refused, pointing the detail at the PR body', async () => {
    const long = `Implementation complete. manifest:e1\nconclusion: ${'word '.repeat(100)}\nblocker: none\nproof: abc1234`;
    await runDone({ taskId: 'T1', report: long });
    expect(recordTaskDone).not.toHaveBeenCalled();
    expect(cliError.mock.calls[0]?.[1]).toBe('E_VALIDATION');
    expect(cliError.mock.calls[0]?.[2]).toMatchObject({ fix: expect.stringContaining('PR body') });
    expect(process.exitCode).toBe(6);
  });

  it('refuses an invalid --pr before recording anything', async () => {
    await runDone({ taskId: 'T1', pr: 'abc' });
    expect(recordTaskDone).not.toHaveBeenCalled();
    expect(cliError.mock.calls[0]?.[1]).toBe('E_INVALID_INPUT');
    expect(process.exitCode).toBe(2);
  });

  it('records with --satisfies/--pr, then completes through tasks.complete, in one envelope', async () => {
    recordTaskDone.mockResolvedValue(recorded);
    dispatchRaw.mockResolvedValue({ success: true, data: { updated: ['T1'] } });
    await runDone({ taskId: 'T1', satisfies: 'AC1,AC2', pr: '42', notes: 'n' });
    expect(recordTaskDone).toHaveBeenCalledWith('T1', {
      projectRoot: '/p',
      satisfies: ['AC1', 'AC2'],
      prNumber: 42,
    });
    expect(dispatchRaw).toHaveBeenCalledWith(
      'mutate',
      'tasks',
      'complete',
      // T13637: completion judges the same PR the plan did
      expect.objectContaining({ taskId: 'T1', notes: 'n', prNumber: 42 }),
    );
    expect(recordTaskDone.mock.invocationCallOrder[0]).toBeLessThan(
      dispatchRaw.mock.invocationCallOrder[0] as number,
    );
    expect(cliOutput).toHaveBeenCalledTimes(1);
    expect(cliOutput.mock.calls[0]?.[0]).toEqual({
      taskId: 'T1',
      recordedGates: ['implemented'],
      completed: true,
      complete: { updated: ['T1'] },
    });
    expect(cliError).not.toHaveBeenCalled();
  });

  it('a blocked record never completes and passes the next step through', async () => {
    recordTaskDone.mockResolvedValue({
      success: false,
      error: {
        code: 'E_DONE_BLOCKED',
        message: 'm',
        fix: 'cleo done T1 --plan --satisfies AC2',
        details: { blocker: 'ac-mapping-needed' },
      },
    });
    await runDone({ taskId: 'T1' });
    expect(dispatchRaw).not.toHaveBeenCalled();
    expect(cliError).toHaveBeenCalledWith('m', 'E_DONE_BLOCKED', {
      fix: 'cleo done T1 --plan --satisfies AC2',
      details: { blocker: 'ac-mapping-needed' },
    });
    expect(process.exitCode).toBe(1);
  });

  it('a refused completion is E_DONE_BLOCKED completion-refused, naming the recorded gates', async () => {
    recordTaskDone.mockResolvedValue(recorded);
    dispatchRaw.mockResolvedValue({
      success: false,
      error: {
        code: 'E_SESSION_REQUIRED',
        message: 'no session',
        exitCode: 7,
        fix: 'cleo session start',
      },
    });
    await runDone({ taskId: 'T1' });
    expect(cliOutput).not.toHaveBeenCalled();
    const [message, code, details] = cliError.mock.calls[0] ?? [];
    expect([message, code]).toEqual(['no session', 'E_DONE_BLOCKED']);
    expect(details.fix).toBe(
      'cd /p && CLEO_PROJECT_ROOT=/p CLEO_EVIDENCE_GIT_ROOT=/p cleo session start',
    );
    expect(details.details).toMatchObject({
      blocker: 'completion-refused',
      cause: 'E_SESSION_REQUIRED',
      recordedGates: ['implemented'],
    });
    expect(process.exitCode).toBe(7);
  });

  it('routes completion-refused fallback commands through the task command context and keeps prose verbatim (T15244)', async () => {
    const executionRoot = "/tmp/external code' worktree";
    const recordedExternal = {
      success: true,
      data: {
        taskId: 'T1',
        recordedGates: ['implemented'],
        plan: { changeSet: { executionRoot }, runFrom: executionRoot },
      },
    };
    const { createTaskCommandContext } = await import('@cleocode/core/tasks/command-context.js');
    const context = createTaskCommandContext('/p', executionRoot);

    recordTaskDone.mockResolvedValue(recordedExternal);
    dispatchRaw.mockResolvedValue({
      success: false,
      error: { code: 'E_LIFECYCLE_GATE_FAILED', message: 'refused', exitCode: 80 },
    });
    await runDone({ taskId: 'T1' });
    expect(cliError.mock.calls[0]?.[2]).toMatchObject({
      fix: context.cleo('cleo complete T1'),
      details: {
        blocker: 'completion-refused',
        next: { command: context.cleo('cleo complete T1') },
      },
    });

    cliError.mockReset();
    await runDone({ taskId: 'T1', pr: '42' });
    expect(cliError.mock.calls[0]?.[2]).toMatchObject({
      fix: context.cleo('cleo done T1 --pr 42'),
      details: {
        blocker: 'completion-refused',
        next: { command: context.cleo('cleo done T1 --pr 42') },
      },
    });

    cliError.mockReset();
    const prose = 'Either fix the CRITICAL symbols or pass --acknowledge-risk "<reason>"';
    dispatchRaw.mockResolvedValue({
      success: false,
      error: { code: 'E_LIFECYCLE_GATE_FAILED', message: 'refused', exitCode: 80, fix: prose },
    });
    await runDone({ taskId: 'T1' });
    expect(cliError.mock.calls[0]?.[2]).toMatchObject({
      fix: prose,
      details: { blocker: 'completion-refused', next: { command: prose } },
    });
  });

  it('--field is never applied to the internal complete dispatch, only to the done envelope (T12839)', async () => {
    // `cleo done T1 --field /data/completed`: the pointer names a field of the
    // DONE envelope. The mutate-projection middleware prevalidates the global
    // pointer against `tasks.complete`, which has no `/data/completed`, and
    // refused the completion after every gate was recorded.
    setFieldContext(resolveFieldContext({ field: '/data/completed' }));
    const seen: Array<string | undefined> = [];
    recordTaskDone.mockResolvedValue(recorded);
    dispatchRaw.mockImplementation(async () => {
      seen.push(getFieldContext().field);
      return { success: true, data: { updated: ['T1'] } };
    });
    cliOutput.mockImplementation(() => seen.push(getFieldContext().field));
    await runDone({ taskId: 'T1' });
    expect(seen).toEqual([undefined, '/data/completed']);
    expect(cliOutput.mock.calls[0]?.[0]).toMatchObject({ completed: true });
    expect(cliError).not.toHaveBeenCalled();

    // Batch close uses the same internal step.
    seen.length = 0;
    recordTasksDone.mockResolvedValue([
      { taskId: 'T1', result: recorded },
      { taskId: 'T2', result: { ...recorded, data: { ...recorded.data, taskId: 'T2' } } },
    ]);
    await runDone({ taskId: 'T1', _: ['T1', 'T2'] });
    expect(seen).toEqual([undefined, undefined, '/data/completed']);
    expect(getFieldContext().field).toBe('/data/completed');
  });

  it('--plan plans and records nothing', async () => {
    planTaskDone.mockResolvedValue({ success: true, data: { taskId: 'T1' } });
    await runDone({ taskId: 'T1', plan: true, satisfies: 'all' });
    expect(planTaskDone).toHaveBeenCalledWith('T1', { projectRoot: '/p', satisfies: 'all' });
    expect(recordTaskDone).not.toHaveBeenCalled();
    expect(dispatchRaw).not.toHaveBeenCalled();
  });

  it('--from-merge --plan is refused naming --dry-run, and never sweeps live (T14722)', async () => {
    await runDone({ 'from-merge': '3047', plan: true });
    expect(sweepMergedClosures).not.toHaveBeenCalled();
    expect(cliError).toHaveBeenCalledWith(expect.stringMatching(/--dry-run/), 'E_INVALID_INPUT', {
      fix: 'cleo done --from-merge 3047 --dry-run',
    });
    expect(process.exitCode).toBe(2);
    // The preview it names reaches the sweep as a dry run.
    sweepMergedClosures.mockResolvedValue({ swept: true });
    await runDone({ 'from-merge': '3047', 'dry-run': true });
    expect(sweepMergedClosures).toHaveBeenCalledWith('/p', {
      force: true,
      prNumbers: [3047],
      dryRun: true,
    });
  });

  it("the 'all' target: --plan is refused naming its own --dry-run; --dry-run sweeps every PR (T14722)", async () => {
    await runDone({ 'from-merge': 'all', plan: true });
    expect(sweepMergedClosures).not.toHaveBeenCalled();
    expect(cliError).toHaveBeenCalledWith(expect.stringMatching(/--dry-run/), 'E_INVALID_INPUT', {
      fix: 'cleo done --from-merge all --dry-run',
    });
    expect(process.exitCode).toBe(2);
    sweepMergedClosures.mockResolvedValue({ swept: true });
    await runDone({ 'from-merge': 'all', 'dry-run': true });
    expect(sweepMergedClosures).toHaveBeenCalledWith('/p', { force: true, dryRun: true });
  });

  it('several ids: one batch record, completes only the recorded tasks, reports each (T12628)', async () => {
    recordTasksDone.mockResolvedValue([
      { taskId: 'T1', result: recorded },
      {
        taskId: 'T2',
        result: {
          success: false,
          error: { code: 'E_DONE_BLOCKED', message: 'no', fix: 'cleo done T2 --plan' },
        },
      },
      { taskId: 'T3', result: { ...recorded, data: { ...recorded.data, taskId: 'T3' } } },
    ]);
    dispatchRaw.mockResolvedValue({ success: true, data: {} });
    await runDone({ taskId: 'T1', _: ['T1', 'T2', 'T3'], pr: '42' });
    expect(recordTasksDone).toHaveBeenCalledWith(['T1', 'T2', 'T3'], {
      projectRoot: '/p',
      prNumber: 42,
    });
    expect(recordTaskDone).not.toHaveBeenCalled();
    expect(dispatchRaw.mock.calls.map((c) => c[3].taskId)).toEqual(['T1', 'T3']);
    const [message, code, details] = cliError.mock.calls[0] ?? [];
    expect(code).toBe('E_DONE_PARTIAL');
    expect(message).toMatch(/1 of 3 tasks not completed: T2/);
    expect(
      details.details.results.map((r: { taskId: string; completed: boolean }) => [
        r.taskId,
        r.completed,
      ]),
    ).toEqual([
      ['T1', true],
      ['T2', false],
      ['T3', true],
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('rejects an argument that is not a task id instead of dropping it (review LOW)', async () => {
    await runDone({ taskId: 'T1', _: ['T1', 't2'] });
    expect(recordTasksDone).not.toHaveBeenCalled();
    expect(recordTaskDone).not.toHaveBeenCalled();
    expect(cliError.mock.calls[0]?.[0]).toMatch(/Not task ids: t2/);
    expect(cliError.mock.calls[0]?.[1]).toBe('E_INVALID_INPUT');
    expect(process.exitCode).toBe(2);
  });
});
