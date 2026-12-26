import type { AcceptanceGateResult } from '@cleocode/contracts';
import { engineError } from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { trackTaskMemoryOutcome } from '@cleocode/core/memory/quality-feedback';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { previewTaskGates } from '@cleocode/core/tasks/gate-preview';
import { type GateVerifyResult, validateGateVerify } from '@cleocode/core/validation/engine-ops';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reportRawError } from '../../adapters/cli.js';

vi.mock('@cleocode/core/tasks/gate-preview', () => ({ previewTaskGates: vi.fn() }));
vi.mock('@cleocode/core/memory/quality-feedback', () => ({
  trackTaskMemoryOutcome: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../lib/engine.js', () => ({
  validateSchemaOp: vi.fn(),
  validateTaskOp: vi.fn(),
  validateProtocol: vi.fn(),
  validateManifestOp: vi.fn(),
  validateOutput: vi.fn(),
  validateComplianceSummary: vi.fn(),
  validateComplianceViolations: vi.fn(),
  validateComplianceRecord: vi.fn(),
  validateTestStatus: vi.fn(),
  validateTestCoverage: vi.fn(),
  validateCoherenceCheck: vi.fn(),
  validateTestRun: vi.fn(),
  validateProtocolConsensus: vi.fn(),
  validateProtocolContribution: vi.fn(),
  validateProtocolDecomposition: vi.fn(),
  validateProtocolImplementation: vi.fn(),
  validateProtocolSpecification: vi.fn(),
  validateGateVerify: vi.fn(),
  // T1571: systemArchiveStats removed from barrel (moved to @cleocode/core/internal as getArchiveStats)
}));

vi.mock('@cleocode/core/validation/engine-ops', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/validation/engine-ops')>()),
  validateGateVerify: vi.fn(),
}));

vi.mock('../../../../../core/src/paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../../core/src/paths.js')>(
    '../../../../../core/src/paths.js',
  );
  return {
    ...actual,
    getProjectRoot: vi.fn(() => '/mock/project'),
  };
});

import { CheckHandler } from '../check.js';

/** A typed engine response, including the action it actually performed. */
function gateResult(
  action: NonNullable<GateVerifyResult['action']>,
  value = true,
): GateVerifyResult {
  const writes = action === 'set_gate' || action === 'set_all';
  const gates: GateVerifyResult['verification']['gates'] = {
    implemented: writes && value,
    testsPassed: action === 'set_all' && value,
    qaPassed: action === 'set_all' && value,
  };
  const passed = Object.values(gates).every(Boolean);
  const requiredGates: GateVerifyResult['requiredGates'] = [
    'implemented',
    'testsPassed',
    'qaPassed',
  ];
  return {
    taskId: 'T100',
    action,
    verification: {
      passed,
      round: 1,
      gates,
      lastAgent: null,
      lastUpdated: null,
      failureLog: [],
      initializedAt: new Date().toISOString(),
    },
    verificationStatus: passed ? 'passed' : 'pending',
    passed,
    round: 1,
    requiredGates,
    missingGates: requiredGates.filter((gate) => !gates[gate]),
  };
}

describe('CheckHandler operations', () => {
  let handler: CheckHandler;

  beforeEach(() => {
    vi.clearAllMocks();
    handler = new CheckHandler();
  });

  it('includes grade in supported query operations', () => {
    const ops = handler.getSupportedOperations();
    expect(ops.query).toContain('grade');
    expect(ops.query).toContain('grade.list');
    // chain.validate / chain.gate removed in T11807 (Tessera/WarpChain collapse, T11764).
    expect(ops.query).not.toContain('chain.validate');
    expect(ops.query).not.toContain('chain.gate');
  });

  it.each(['set_gate', 'set_all'] as const)('correlates a successful %s write', async (action) => {
    vi.mocked(validateGateVerify).mockResolvedValue({ success: true, data: gateResult(action) });
    const response = await handler.mutate('gate.set', {
      taskId: 'T100',
      ...(action === 'set_gate' ? { gate: 'implemented' } : { all: true }),
      value: true,
    });
    await awaitBackgroundOps();
    expect(response.success).toBe(true);
    expect(trackTaskMemoryOutcome).toHaveBeenCalledWith(expect.any(String), 'T100', 'verified');
  });

  it.each([
    { params: { reset: true }, action: 'reset', value: true },
    { params: { gate: 'implemented', value: false }, action: 'set_gate', value: false },
    { params: {}, action: 'view', value: true },
    { params: { runTyped: true }, action: 'view', value: true },
  ] as const)('does not treat a reset, false gate or view as verification: %j', async ({
    params,
    action,
    value,
  }) => {
    vi.mocked(validateGateVerify).mockResolvedValue({
      success: true,
      data: gateResult(action, value),
    });
    await handler.mutate('gate.set', { taskId: 'T100', ...params });
    await awaitBackgroundOps();
    expect(trackTaskMemoryOutcome).not.toHaveBeenCalled();
  });

  it('returns E_INTERNAL for chain.gate (removed from check)', async () => {
    const result = await handler.query('chain.gate', { instanceId: 'wci-1', gateId: 'g-1' });

    // chain.gate is not in CheckOps, so typedDispatch will fail to find the operation
    expect(result.success).toBe(false);
    // The error will be E_INTERNAL since the operation doesn't exist in the typed handler
    expect(result.error?.code).toBe('E_INTERNAL');
  });

  it.each([
    {
      name: 'a collection failure',
      exitCode: 1,
      stdout: 'Test Files 1 failed\nTests 0 tests',
      stderr: 'Cannot find package @cleocode/nexus/reference-spool',
    },
    {
      name: 'an unprovable test count after exit zero',
      exitCode: 0,
      stdout: 'Tests 2 passed',
      stderr: '',
    },
  ])('gate.run refuses $name and preserves its evidence', async ({ exitCode, stdout, stderr }) => {
    const result: AcceptanceGateResult = {
      index: 0,
      req: 'MERGED-CHECKOUT',
      kind: 'test',
      result: 'error',
      durationMs: 10,
      checkedAt: new Date().toISOString(),
      checkedBy: 'test',
      errorMessage: 'minCount 2 cannot be proved: pnpm emitted no machine-readable test report',
      details: { kind: 'test', exitCode, stdout, stderr, duration: 10 },
      evidence: stdout,
    };
    const preview = {
      taskId: 'T14524',
      gateCount: 1,
      passed: false,
      persisted: false as const,
      results: [result],
      cache: {
        head: 'abc123',
        entries: [{ index: 0, req: result.req, cached: false, reason: 'only a pass is cached' }],
      },
    };
    vi.mocked(previewTaskGates).mockResolvedValue(preview);

    const response = await handler.query('gate.run', { taskId: 'T14524', req: result.req });

    expect(response.success).toBe(false);
    expect(response.error).toMatchObject({
      code: 'E_GATE_RUN_FAILED',
      message: expect.stringContaining(result.errorMessage!),
      fix: expect.stringContaining('Resolve the execution error: minCount 2 cannot be proved'),
      details: {
        ...preview,
        failures: [{ ...result, fix: expect.stringContaining('--run --req MERGED-CHECKOUT') }],
      },
    });
    expect(previewTaskGates).toHaveBeenCalledWith(expect.any(String), {
      taskId: 'T14524',
      req: result.req,
    });
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const previousExitCode = process.exitCode;
    try {
      expect(reportRawError(response, { operation: 'check.gate.run' })).toBe(
        ExitCode.VALIDATION_ERROR,
      );
      expect(process.exitCode).toBe(ExitCode.VALIDATION_ERROR);
      const written = stdoutSpy.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(JSON.parse(written)).toMatchObject({
        success: false,
        error: {
          code: ExitCode.VALIDATION_ERROR,
          codeName: 'E_GATE_RUN_FAILED',
          details: expect.objectContaining(preview),
        },
      });
    } finally {
      stdoutSpy.mockRestore();
      process.exitCode = previousExitCode;
    }
  });

  it.each([
    { name: 'its own exit code', exitCode: ExitCode.GATE_ADMISSION_REFUSED },
    { name: 'no exit code (mapped from the code)', exitCode: undefined },
  ])('gate.set carries E_GATE_ADMISSION_REFUSED with $name to CLI exit 28 (T14536)', async ({
    exitCode,
  }) => {
    vi.mocked(validateGateVerify).mockResolvedValue(
      engineError('E_GATE_ADMISSION_REFUSED', 'E_GATE_ADMISSION_REFUSED: Timed out waiting', {
        ...(exitCode !== undefined ? { exitCode } : {}),
        fix: 'cleo verify T14536 --run',
      }),
    );

    const response = await handler.mutate('gate.set', {
      taskId: 'T14536',
      gate: 'implemented',
      value: true,
      evidence: 'note:x',
      runTyped: true,
    });

    expect(response.success).toBe(false);
    await awaitBackgroundOps();
    expect(trackTaskMemoryOutcome).not.toHaveBeenCalled();
    expect(response.error).toMatchObject({
      code: 'E_GATE_ADMISSION_REFUSED',
      fix: 'cleo verify T14536 --run',
      ...(exitCode !== undefined ? { exitCode } : {}),
    });
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const previousExitCode = process.exitCode;
    try {
      expect(reportRawError(response, { operation: 'check.gate.set' })).toBe(28);
      expect(process.exitCode).toBe(28);
    } finally {
      stdoutSpy.mockRestore();
      process.exitCode = previousExitCode;
    }
  });

  it.each<AcceptanceGateResult['result']>([
    'pass',
    'fail',
    'warn',
    'skipped',
  ])('gate.run reports %s accurately even when the preview passed flag is true', async (result) => {
    const preview = {
      taskId: 'T14524',
      gateCount: 1,
      passed: true,
      persisted: false as const,
      results: [
        {
          index: 0,
          kind: 'test' as const,
          result,
          durationMs: 1,
          checkedAt: new Date().toISOString(),
          checkedBy: 'test',
        },
      ],
    };
    vi.mocked(previewTaskGates).mockResolvedValue(preview);

    const response = await handler.query('gate.run', { taskId: 'T14524' });

    expect(response.success).toBe(result !== 'fail');
    if (result !== 'fail') expect(response.data).toEqual(preview);
    else {
      expect(response.error?.code).toBe('E_GATE_RUN_FAILED');
      expect(response.error?.details).toMatchObject(preview);
      expect(response.error?.fix).toContain('Fix the failed check');
    }
  });

  it('gate.run bounds raw evidence in the fix when errorMessage is absent (T14528)', async () => {
    const stdout = Array.from(
      { length: 500 },
      (_, line) => `FAIL test ${line} ${'x'.repeat(80)}`,
    ).join('\n');
    const result: AcceptanceGateResult = {
      index: 0,
      kind: 'test',
      result: 'fail',
      durationMs: 1,
      checkedAt: new Date().toISOString(),
      checkedBy: 'test',
      evidence: stdout,
    };
    const preview = {
      taskId: 'T14528',
      gateCount: 1,
      passed: false,
      persisted: false as const,
      results: [result],
    };
    vi.mocked(previewTaskGates).mockResolvedValue(preview);

    const response = await handler.query('gate.run', { taskId: 'T14528' });

    const fix = response.error?.fix ?? '';
    expect(fix).toContain('Fix the failed check: FAIL test 0');
    expect(fix).toContain('(full output in error.details.failures[0].evidence)');
    expect(fix).not.toContain('FAIL test 3 ');
    expect(fix.length).toBeLessThan(500);
    expect(response.error?.details).toMatchObject({ failures: [{ evidence: stdout }] });
  });

  it('gate.run keeps the no-typed-gates response successful', async () => {
    const preview = {
      taskId: 'T14524',
      gateCount: 0,
      passed: true,
      persisted: false as const,
      results: [],
      note: 'T14524 has no typed acceptance gates',
    };
    vi.mocked(previewTaskGates).mockResolvedValue(preview);

    const response = await handler.query('gate.run', { taskId: 'T14524' });

    expect(response.success).toBe(true);
    expect(response.data).toEqual(preview);
  });

  it('a manual-only skipped gate succeeds and remains visible', async () => {
    const result: AcceptanceGateResult = {
      index: 0,
      req: 'MANUAL-REVIEW',
      kind: 'manual',
      result: 'skipped',
      durationMs: 0,
      checkedAt: new Date().toISOString(),
      checkedBy: 'test',
      details: { kind: 'manual', prompt: 'Review this change', accepted: false },
    };
    vi.mocked(previewTaskGates).mockResolvedValue({
      taskId: 'T14524',
      gateCount: 1,
      passed: true,
      persisted: false,
      results: [result],
    });

    const response = await handler.query('gate.run', { taskId: 'T14524' });

    expect(response.success).toBe(true);
    expect(response.data).toMatchObject({ passed: true, results: [result] });
  });

  it('each failed check retains its own remedy while other results stay visible', async () => {
    const result: AcceptanceGateResult = {
      index: 0,
      req: 'FILE-CHECK',
      kind: 'file',
      result: 'fail',
      durationMs: 1,
      checkedAt: new Date().toISOString(),
      checkedBy: 'test',
      errorMessage: 'Create src/output.ts with the required export',
    };
    vi.mocked(previewTaskGates).mockResolvedValue({
      taskId: 'T14524',
      gateCount: 2,
      passed: false,
      persisted: false,
      results: [result, { ...result, index: 1, req: 'ADVISORY', result: 'warn' }],
    });

    const response = await handler.query('gate.run', { taskId: 'T14524' });

    expect(response.success).toBe(false);
    expect(response.error?.fix).toContain('Fix the failed check: Create src/output.ts');
    expect(response.error?.fix).toContain('cleo verify T14524 --run --req FILE-CHECK');
    expect(response.error?.details).toMatchObject({
      results: [result, expect.objectContaining({ result: 'warn' })],
      failures: [{ ...result, fix: response.error?.fix }],
    });
  });
});
