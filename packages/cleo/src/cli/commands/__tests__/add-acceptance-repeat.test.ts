/**
 * cleo add keeps every --acceptance value and refuses stray arguments (T14809).
 *
 * @task T14809
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addCommand } from '../add.js';

const mockDispatchRaw = vi.fn();
const mockCliError = vi.fn();

vi.mock('../../../dispatch/adapters/cli.js', () => ({
  dispatchRaw: (...args: unknown[]) => mockDispatchRaw(...args),
  maybeEmitDescribe: () => false,
  handleRawError: vi.fn(),
}));
vi.mock('../../renderers/index.js', () => ({
  cliOutput: vi.fn(),
  cliError: (...args: unknown[]) => mockCliError(...args),
}));

async function run(args: Record<string, unknown>, rawArgs: string[]): Promise<void> {
  const fn = addCommand.run as (ctx: {
    args: Record<string, unknown>;
    rawArgs: string[];
  }) => Promise<void>;
  await fn({ args, rawArgs });
}

describe('cleo add acceptance handling (T14809)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDispatchRaw.mockResolvedValue({
      success: true,
      data: { id: 'T001' },
      _meta: {
        gateway: 'mutate',
        domain: 'tasks',
        operation: 'add',
        timestamp: '',
        duration_ms: 0,
        source: 'cli',
        requestId: 'r',
      },
    });
  });

  it('a repeated --acceptance adds every criterion, not only the last', async () => {
    await run({ title: 'T', _: ['T'], acceptance: 'AC2: second' }, [
      'T',
      '--acceptance',
      'AC1: first',
      '--acceptance',
      'AC2: second',
    ]);
    const params = mockDispatchRaw.mock.calls[0]?.[3] as { acceptance?: string[] };
    expect(params.acceptance).toEqual(['AC1: first', 'AC2: second']);
  });

  it('a pipe list still works', async () => {
    await run({ title: 'T', _: ['T'], acceptance: 'AC1: a|AC2: b' }, [
      'T',
      '--acceptance',
      'AC1: a|AC2: b',
    ]);
    const params = mockDispatchRaw.mock.calls[0]?.[3] as { acceptance?: string[] };
    expect(params.acceptance).toEqual(['AC1: a', 'AC2: b']);
  });

  it('refuses an extra positional argument instead of ignoring it', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    await run({ title: 'T', _: ['T', 'AC2: second'], acceptance: 'AC1: first' }, [
      'T',
      '--acceptance',
      'AC1: first',
      'AC2: second',
    ]);
    expect(mockDispatchRaw).not.toHaveBeenCalled();
    expect(mockCliError).toHaveBeenCalledOnce();
    expect(String(mockCliError.mock.calls[0]?.[0])).toContain('"AC2: second"');
    expect(exit).toHaveBeenCalledWith(6);
    exit.mockRestore();
  });
});
