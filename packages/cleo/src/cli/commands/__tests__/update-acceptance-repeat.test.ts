/**
 * cleo update keeps every --acceptance value and refuses stray arguments (T14813, from the T14809 review).
 *
 * @task T14813
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { updateCommand } from '../update.js';

const mockDispatch = vi.fn();
const mockCliError = vi.fn();

vi.mock('../../../dispatch/adapters/cli.js', () => ({
  dispatchFromCli: (...args: unknown[]) => mockDispatch(...args),
  maybeEmitDescribe: () => false,
  handleRawError: vi.fn(),
}));
vi.mock('../../renderers/index.js', () => ({
  cliOutput: vi.fn(),
  cliError: (...args: unknown[]) => mockCliError(...args),
}));

async function run(args: Record<string, unknown>, rawArgs: string[]): Promise<void> {
  const fn = updateCommand.run as (ctx: {
    args: Record<string, unknown>;
    rawArgs: string[];
  }) => Promise<void>;
  await fn({ args, rawArgs });
}

function acceptanceParam(): unknown {
  const call = mockDispatch.mock.calls[0];
  return (call?.[3] as { acceptance?: unknown } | undefined)?.acceptance;
}

describe('cleo update acceptance handling (T14813)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDispatch.mockResolvedValue({
      success: true,
      data: { id: 'T001' },
      _meta: {
        gateway: 'mutate',
        domain: 'tasks',
        operation: 'update',
        timestamp: '',
        duration_ms: 0,
        source: 'cli',
        requestId: 'r',
      },
    });
  });

  it('T15509 forwards one task and every hold without synthesizing a PR', async () => {
    await run(
      { taskId: 'T001', _: ['T001'], note: 'Resume', 'checkpoint-task': 'T500', blocker: 'B' },
      ['T001', '--checkpoint-task=T500', '--note', 'Resume', '--blocker', 'A', '--blocker=B'],
    );
    expect(mockDispatch.mock.calls[0]?.[3]).toEqual({
      taskId: 'T001',
      notes: 'Resume',
      checkpointTask: 'T500',
      checkpointBlockers: ['A', 'B'],
    });
  });

  it('T15486 forwards one explicit PR, the exact next action and every hold', async () => {
    const note = 'Review  Δ.\nKeep spacing.';
    await run({ taskId: 'T001', _: ['T001'], note, 'checkpoint-pr': '430', blocker: 'B' }, [
      'T001',
      '--checkpoint-pr=430',
      '--note',
      note,
      '--blocker',
      'A, B',
      '--blocker=B',
    ]);
    expect(mockDispatch.mock.calls[0]?.[3]).toMatchObject({
      taskId: 'T001',
      notes: note,
      checkpointPr: 430,
      checkpointBlockers: ['A, B', 'B'],
    });
  });
  it.each([
    ['no PR', ['--blocker', 'A']],
    ['missing hold', ['--checkpoint-pr', '430', '--blocker']],
    ['duplicate PR', ['--checkpoint-pr', '430', '--checkpoint-pr', '43']],
    ['mixed checkpoints', ['--checkpoint-pr', '430', '--checkpoint-task', 'T500']],
    ['duplicate task', ['--checkpoint-task', 'T500', '--checkpoint-task', 'T500']],
    ['missing target', ['--checkpoint-task']],
    ['invalid PR', ['--checkpoint-pr', '4b']],
  ] as const)('T15486 refuses %s before appending any note', async (_label, flags) => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw Error('exit');
    });
    try {
      await expect(
        run({ taskId: 'T001', _: ['T001'], note: 'Check', blocker: 'A' }, [
          'T001',
          '--note',
          'Check',
          ...flags,
        ]),
      ).rejects.toThrow('exit');
      expect(exit).toHaveBeenCalledWith(6);
      expect(mockDispatch).not.toHaveBeenCalled();
    } finally {
      exit.mockRestore();
    }
  });

  it('a repeated --acceptance sets every criterion, not only the last', async () => {
    await run({ taskId: 'T001', _: ['T001'], acceptance: 'AC2: second' }, [
      'T001',
      '--acceptance',
      'AC1: first',
      '--acceptance',
      'AC2: second',
    ]);
    expect(acceptanceParam()).toEqual(['AC1: first', 'AC2: second']);
  });

  it('a repeated identical --acceptance is kept once', async () => {
    await run({ taskId: 'T001', _: ['T001'], acceptance: 'AC1: first' }, [
      'T001',
      '--acceptance',
      'AC1: first',
      '--acceptance',
      'AC1: first',
    ]);
    expect(acceptanceParam()).toEqual(['AC1: first']);
  });

  it('a criterion that starts with -- is kept, even when the parser read it as a flag', async () => {
    await run({ taskId: 'T001', _: ['T001'], acceptance: '' }, [
      'T001',
      '--acceptance',
      '--files only the named files',
    ]);
    expect(acceptanceParam()).toEqual(['--files only the named files']);
  });

  it('refuses an extra positional argument instead of ignoring it', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    await run({ taskId: 'T001', _: ['T001', 'AC2: second'], acceptance: 'AC1: first' }, [
      'T001',
      '--acceptance',
      'AC1: first',
      'AC2: second',
    ]);
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockCliError).toHaveBeenCalledOnce();
    expect(String(mockCliError.mock.calls[0]?.[0])).toContain('"AC2: second"');
    expect(exit).toHaveBeenCalledWith(6);
    exit.mockRestore();
  });
});
