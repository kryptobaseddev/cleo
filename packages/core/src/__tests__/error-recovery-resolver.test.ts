/**
 * `resolveErrorRecovery` and `CleoError` (T14867): every error says whether
 * repeating the same command can work and the exact next command.
 *
 * @task T14867
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { describe, expect, it } from 'vitest';
import { CleoError, resolveErrorRecovery } from '../errors.js';
import { formatError } from '../output.js';

describe('resolveErrorRecovery (T14867)', () => {
  it('lets an explicit retryable win over every table', () => {
    expect(resolveErrorRecovery({ codeName: 'E_NOT_FOUND', retryable: true }).retryable).toBe(true);
    expect(
      resolveErrorRecovery({ codeName: 'E_STORE_IN_USE', exitCode: 7, retryable: false }).retryable,
    ).toBe(false);
  });

  it('resolves by code name before exit code', () => {
    expect(resolveErrorRecovery({ codeName: 'E_STORE_IN_USE', exitCode: 1 }).retryable).toBe(true);
    expect(resolveErrorRecovery({ code: 'E_RESOURCE_DEFERRED' }).retryable).toBe(true);
    expect(resolveErrorRecovery({ codeName: 'E_NEXUS_INDEX_STALE', exitCode: 7 }).retryable).toBe(
      false,
    );
    expect(resolveErrorRecovery({ codeName: 'E_VALIDATION_FAILED', exitCode: 7 }).retryable).toBe(
      false,
    );
  });

  it('falls back to the exit-code class, then false', () => {
    expect(resolveErrorRecovery({ code: ExitCode.LOCK_TIMEOUT }).retryable).toBe(true);
    expect(resolveErrorRecovery({ code: ExitCode.VALIDATION_ERROR }).retryable).toBe(false);
    expect(resolveErrorRecovery({ codeName: 'E_SOMETHING_NEW', exitCode: 1 }).retryable).toBe(
      false,
    );
    expect(resolveErrorRecovery({})).toEqual({ retryable: false, fix: null });
  });

  it('returns the given fix trimmed, a runnable default, or null', () => {
    expect(resolveErrorRecovery({ fix: '  cleo find "x"  ' }).fix).toBe('cleo find "x"');
    expect(resolveErrorRecovery({ fix: '   ' }).fix).toBeNull();
    expect(resolveErrorRecovery({ fix: { not: 'a string' } }).fix).toBeNull();
    expect(resolveErrorRecovery({ codeName: 'E_NEXUS_INDEX_STALE' }).fix).toBe(
      'cleo nexus analyze',
    );
    expect(
      resolveErrorRecovery({ codeName: 'E_NEXUS_INDEX_STALE', fix: 'cleo nexus analyze "/r"' }).fix,
    ).toBe('cleo nexus analyze "/r"');
  });
});

describe('CleoError carries the same recovery (T14867)', () => {
  it('toJSON always carries retryable and fix (null when none)', () => {
    const json = new CleoError(ExitCode.NOT_FOUND, 'Task not found').toJSON();
    expect(json['error']).toMatchObject({ retryable: false, fix: null });
  });

  it('toJSON and toLAFSError agree with the resolver', () => {
    const err = new CleoError(ExitCode.VALIDATION_ERROR, 'Bad title', {
      fix: 'cleo add --title "A longer title"',
    });
    expect(err.toJSON()['error']).toMatchObject({
      retryable: false,
      fix: 'cleo add --title "A longer title"',
    });
    // A validation refusal was `retryable: true` before (isRecoverableCode).
    expect(err.toLAFSError().retryable).toBe(false);
    expect(new CleoError(ExitCode.LOCK_TIMEOUT, 'Lock held').toLAFSError().retryable).toBe(true);
  });

  it('prefers the refusal code name over its broad exit class', () => {
    const err = new CleoError(ExitCode.GENERAL_ERROR, 'store busy', {
      codeName: 'E_STORE_IN_USE',
    });
    expect(err.toJSON()['error']).toMatchObject({ retryable: true });
  });
});

describe('formatError (T14867 AC1: cleo web and every formatError caller)', () => {
  it('carries the error fix and retryable verdict', () => {
    const env = JSON.parse(
      formatError(new CleoError(ExitCode.NOT_FOUND, 'Task T9 not found', { fix: 'cleo find T9' })),
    ) as { error: Record<string, unknown> };
    expect(env.error).toMatchObject({ retryable: false, fix: 'cleo find T9' });
  });

  it('carries fix null when none is known', () => {
    const env = JSON.parse(formatError(new CleoError(ExitCode.GENERAL_ERROR, 'boom'))) as {
      error: Record<string, unknown>;
    };
    expect(env.error['fix']).toBeNull();
    expect(typeof env.error['retryable']).toBe('boolean');
  });
});
