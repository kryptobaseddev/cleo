/**
 * T14867 AC1: error envelopes that skip `cliError` still carry `retryable` and
 * `fix`: a `{ success: false, error }` payload handed to `cliOutput` (as
 * `cleo agent signin` and `cleo orchestrate worker-exit` do) and the
 * `emitLafsViolation` recovery envelope.
 *
 * @task T14867
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cliError, cliOutput } from '../index.js';
import { emitLafsViolation, LafsViolationError, validateLafsShape } from '../lafs-validator.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

/** Everything written to `stream` while `run` executes, as one string. */
function capture(stream: NodeJS.WriteStream, run: () => void): string {
  const spy = vi.spyOn(stream, 'write').mockReturnValue(true);
  run();
  return spy.mock.calls.map((c) => String(c[0])).join('');
}

/** The error object of the one JSON envelope in `text`. */
function envelopeError(text: string): Record<string, unknown> {
  const line = text.split('\n').find((l) => l.includes('"success":false')) ?? '{}';
  return (JSON.parse(line) as { error?: Record<string, unknown> }).error ?? {};
}

describe('cliOutput failure payloads carry retryable and fix (T14867 AC1)', () => {
  it('stamps retryable false and fix null on a bare failure payload', () => {
    const out = capture(process.stdout, () =>
      cliOutput(
        { success: false, error: { code: 'E_SIGNIN', message: 'no credential' } },
        { command: 'agent signin' },
      ),
    );
    expect(envelopeError(out)).toMatchObject({
      code: 'E_SIGNIN',
      message: 'no credential',
      retryable: false,
      fix: null,
    });
  });

  it('keeps the payload data next to the error', () => {
    const out = capture(process.stdout, () =>
      cliOutput(
        {
          success: false,
          error: { code: 'E_VALIDATION', message: 'warnings in --strict mode' },
          data: { agentId: 'a1', warnings: ['w'] },
        },
        { command: 'agent install' },
      ),
    );
    const line = out.split('\n').find((l) => l.includes('"success":false')) ?? '{}';
    const envelope = JSON.parse(line) as { data?: unknown; error?: Record<string, unknown> };
    expect(envelope.data).toEqual({ agentId: 'a1', warnings: ['w'] });
    expect(envelope.error).toMatchObject({ retryable: false, fix: null });
  });

  it('keeps an explicit fix and retryable verdict', () => {
    const out = capture(process.stdout, () =>
      cliOutput(
        {
          success: false,
          error: { code: 'E_X', message: 'busy', retryable: true, fix: 'cleo agent signin' },
        },
        { command: 'agent signin' },
      ),
    );
    expect(envelopeError(out)).toMatchObject({ retryable: true, fix: 'cleo agent signin' });
  });
});

describe('emitLafsViolation carries retryable and fix (T14867 AC1)', () => {
  it('writes the recovery block on its envelope', () => {
    vi.stubEnv('CLEO_DEBUG', '1');
    const out = capture(process.stderr, () =>
      emitLafsViolation(
        new LafsViolationError('bad envelope', validateLafsShape({ not: 'an envelope' })),
      ),
    );
    const error = envelopeError(out);
    expect(error['codeName']).toBe('E_LAFS_VIOLATION');
    expect(typeof error['retryable']).toBe('boolean');
    expect('fix' in error).toBe(true);
  });
});

describe('a printed error fails the process (T16410)', () => {
  it.each([
    ['its numeric code', () => cliError('refused', 6), 6],
    ['1 for a string code', () => cliError('refused', 'E_VALIDATION'), 1],
    ['1 without a code', () => cliError('refused'), 1],
    ['1 for a number that is no exit code', () => cliError('refused', -32600), 1],
    [
      '1 for a failure payload',
      () =>
        cliOutput(
          { success: false, error: { code: 'E_NOT_FOUND', message: 'gone' } },
          { command: 'classify' },
        ),
      1,
    ],
  ])('sets %s', (_name, print, expected) => {
    process.exitCode = undefined;
    capture(process.stdout, print);
    expect(process.exitCode).toBe(expected);
  });

  it('keeps a failure code the command set first', () => {
    process.exitCode = 124;
    capture(process.stdout, () => cliError('refused', 6));
    expect(process.exitCode).toBe(124);
  });
});
