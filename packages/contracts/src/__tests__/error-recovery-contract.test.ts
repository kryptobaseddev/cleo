/**
 * Error recovery tables (T14867): every error says whether an unchanged retry
 * can work. The resolver that applies these tables is covered in
 * `packages/core/src/__tests__/error-recovery-resolver.test.ts`.
 *
 * @task T14867
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FIX_BY_CODE_NAME,
  ExitCode,
  NON_RETRYABLE_CODE_NAME_PREFIXES,
  RETRYABLE_BY_CODE_NAME,
  RETRYABLE_EXIT_CODES,
} from '../exit-codes.js';
import * as contracts from '../index.js';

describe('error recovery tables (T14867)', () => {
  it('marks refusals no unchanged retry can pass as not retryable', () => {
    for (const name of [
      'E_NEXUS_INDEX_STALE',
      'E_UNKNOWN_FLAG',
      'E_NOT_FOUND',
      'E_INVALID_INPUT',
    ]) {
      expect(RETRYABLE_BY_CODE_NAME[name], name).toBe(false);
    }
    expect(NON_RETRYABLE_CODE_NAME_PREFIXES).toContain('E_VALIDATION');
  });

  it('marks lock, busy-store and deferral refusals as retryable', () => {
    for (const name of ['E_LOCK_TIMEOUT', 'E_STORE_IN_USE', 'E_RESOURCE_DEFERRED']) {
      expect(RETRYABLE_BY_CODE_NAME[name], name).toBe(true);
    }
  });

  it('treats only transient exit classes as retryable', () => {
    expect(RETRYABLE_EXIT_CODES.has(ExitCode.LOCK_TIMEOUT)).toBe(true);
    expect(RETRYABLE_EXIT_CODES.has(ExitCode.VALIDATION_ERROR)).toBe(false);
    expect(RETRYABLE_EXIT_CODES.has(ExitCode.NOT_FOUND)).toBe(false);
    expect(RETRYABLE_EXIT_CODES.has(ExitCode.NEXUS_INDEX_STALE)).toBe(false);
    expect(RETRYABLE_EXIT_CODES.has(ExitCode.GENERAL_ERROR)).toBe(false);
  });

  it('gives a runnable default fix for a stale index', () => {
    expect(DEFAULT_FIX_BY_CODE_NAME['E_NEXUS_INDEX_STALE']).toBe('cleo nexus analyze');
  });

  it('is exported from the package barrel', () => {
    expect(contracts.RETRYABLE_BY_CODE_NAME).toBe(RETRYABLE_BY_CODE_NAME);
    expect(contracts.RETRYABLE_EXIT_CODES).toBe(RETRYABLE_EXIT_CODES);
  });
});
