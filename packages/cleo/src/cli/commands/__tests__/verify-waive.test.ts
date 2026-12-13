/**
 * cleo verify --waive: the CLI error paths and the hand-off to recordClosureWaiver (T14812).
 *
 * @task T14812
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyCommand } from '../verify.js';

const mockRecord = vi.fn();
const mockCliError = vi.fn();
const mockCliOutput = vi.fn();

vi.mock('@cleocode/core/tasks/closure-waiver.js', () => ({
  recordClosureWaiver: (...args: unknown[]) => mockRecord(...args),
  describeClosureWaiver: () => 'Closed by waiver W-abc',
}));
vi.mock('@cleocode/core/paths.js', () => ({ getProjectRoot: () => '/tmp/project' }));
vi.mock('../../../dispatch/adapters/cli.js', () => ({
  dispatchFromCli: vi.fn(),
  dispatchRaw: vi.fn(),
  handleRawError: vi.fn(),
  maybeEmitDescribe: () => false,
}));
vi.mock('../../renderers/index.js', () => ({
  cliOutput: (...args: unknown[]) => mockCliOutput(...args),
  cliError: (...args: unknown[]) => mockCliError(...args),
}));

async function run(args: Record<string, unknown>): Promise<void> {
  const fn = verifyCommand.run as (ctx: {
    args: Record<string, unknown>;
    cmd: unknown;
  }) => Promise<void>;
  await fn({ args: { taskId: 'T1', ...args }, cmd: verifyCommand });
}

describe('cleo verify --waive (T14812)', () => {
  const savedExitCode = process.exitCode;
  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
  });
  afterEach(() => {
    process.exitCode = savedExitCode;
  });

  it('refuses --waive combined with --gate and records nothing', async () => {
    await run({
      waive: 'pr-unverified',
      gate: 'implemented',
      'approved-by': 'owner',
      reason: 'x'.repeat(30),
    });
    expect(mockRecord).not.toHaveBeenCalled();
    expect(mockCliError).toHaveBeenCalledOnce();
    expect(String(mockCliError.mock.calls[0]?.[0])).toContain('go together');
    expect(process.exitCode).toBe(6);
  });

  it('refuses --approved-by or --reason without --waive', async () => {
    await run({ 'approved-by': 'owner' });
    await run({ reason: 'x'.repeat(30) });
    expect(mockRecord).not.toHaveBeenCalled();
    expect(mockCliError).toHaveBeenCalledTimes(2);
  });

  it('passes a missing approver and reason as empty text, for the core check to refuse', async () => {
    mockRecord.mockRejectedValue(
      Object.assign(new Error('--waive requires --approved-by <name>'), { code: 6, fix: 'ask' }),
    );
    await run({ waive: 'pr-unverified' });
    expect(mockRecord.mock.calls[0]?.[0]).toMatchObject({ approvedBy: '', reason: '' });
    expect(String(mockCliError.mock.calls[0]?.[0])).toContain('--approved-by');
    expect(process.exitCode).toBe(6);
  });

  it('reports a refusal from core with its exit code and fix', async () => {
    mockRecord.mockRejectedValue(
      Object.assign(new Error('Task T1 has no pr-unverified blocker'), {
        code: 6,
        fix: 'cleo done T1 --plan',
      }),
    );
    await run({ waive: 'pr-unverified', 'approved-by': 'owner', reason: 'x'.repeat(30) });
    expect(mockCliError).toHaveBeenCalledOnce();
    expect(mockCliError.mock.calls[0]?.[2]).toMatchObject({ fix: 'cleo done T1 --plan' });
    expect(mockCliOutput).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(6);
  });

  it('passes --pr to the waiver so its blocker is judged against that PR (T14820)', async () => {
    mockRecord.mockResolvedValue({
      waiver: { id: 'W-abc', gate: 'pr-unverified' },
      alreadyRecorded: false,
    });
    await run({
      waive: 'pr-unverified',
      'approved-by': 'owner',
      reason: 'x'.repeat(30),
      pr: '792',
    });
    expect(mockRecord.mock.calls[0]?.[0]).toMatchObject({ gate: 'pr-unverified', prNumber: 792 });
  });

  it('names cleo done --pr as the next step when the waiver was judged against a PR (T14821)', async () => {
    mockRecord.mockResolvedValue({
      waiver: { id: 'W-abc', gate: 'pr-unverified', prNumber: 792 },
      alreadyRecorded: false,
    });
    await run({
      taskId: 'T242',
      waive: 'pr-unverified',
      'approved-by': 'owner',
      reason: 'x'.repeat(30),
      pr: '792',
    });
    expect(JSON.stringify(mockCliOutput.mock.calls[0]?.[0])).toContain('cleo done T242 --pr 792');
    expect(JSON.stringify(mockCliOutput.mock.calls[0]?.[0])).not.toContain('cleo complete');
  });

  it('refuses a --pr that is not a positive number and records nothing (T14820)', async () => {
    await run({
      waive: 'pr-unverified',
      'approved-by': 'owner',
      reason: 'x'.repeat(30),
      pr: 'abc',
    });
    expect(mockRecord).not.toHaveBeenCalled();
    expect(String(mockCliError.mock.calls[0]?.[0])).toContain('--pr must be a positive PR number');
    expect(process.exitCode).toBe(6);
  });

  it('prints the waiver and the next step on success, and passes the recording agent', async () => {
    mockRecord.mockResolvedValue({
      waiver: { id: 'W-abc', gate: 'pr-unverified' },
      alreadyRecorded: false,
    });
    await run({
      waive: 'pr-unverified',
      'approved-by': 'owner',
      reason: 'x'.repeat(30),
      agent: 'cleo-dev',
    });
    expect(mockRecord.mock.calls[0]?.[0]).toMatchObject({
      gate: 'pr-unverified',
      approvedBy: 'owner',
      recordedBy: 'cleo-dev',
    });
    expect(mockCliOutput.mock.calls[0]?.[0]).toMatchObject({
      closedByWaiver: true,
      next: 'cleo complete T1',
    });
    expect(process.exitCode).toBeUndefined();
  });
});
