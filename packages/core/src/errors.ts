/**
 * CLEO error types with exit code integration, LAFS error shape,
 * and RFC 9457 Problem Details support.
 *
 * @epic T4654
 * @task T4655
 * @task T5240
 */

import type { ProblemDetails } from '@cleocode/contracts';
import {
  DEFAULT_FIX_BY_CODE_NAME,
  type ErrorRecovery,
  type ErrorRecoveryInput,
  ExitCode,
  getExitCodeName,
  isRecoverableCode,
  NON_RETRYABLE_CODE_NAME_PREFIXES,
  RETRYABLE_BY_CODE_NAME,
  RETRYABLE_EXIT_CODES,
} from '@cleocode/contracts/exit-codes.js';
import type { DispatchResponse } from '@cleocode/contracts/gateway';
import type { LAFSError, LAFSErrorCategory } from '@cleocode/lafs';
import { getErrorDefinition } from './error-catalog.js';

// Re-export ProblemDetails from contracts so existing importers from
// '@cleocode/core' keep resolving without change (T1685 W1 migration).
export type { ProblemDetails } from '@cleocode/contracts';

// ---------------------------------------------------------------------------
// Error recovery (T14867): the one resolver every error surface calls (CLI
// envelope, human text, Dispatcher, MCP, CleoError), so the same error says
// the same thing everywhere. It lives in this module, not its own file,
// because every CLI path already loads it (gate 39 module budgets).
// ---------------------------------------------------------------------------
/** The code name an input names, from `codeName` or a string `code`. */
function codeNameOf(input: ErrorRecoveryInput): string | undefined {
  if (input.codeName) return input.codeName;
  return typeof input.code === 'string' && input.code.length > 0 ? input.code : undefined;
}

/** The numeric exit code an input names, from `exitCode` or a numeric `code`. */
function exitCodeOf(input: ErrorRecoveryInput): number | undefined {
  if (typeof input.exitCode === 'number') return input.exitCode;
  return typeof input.code === 'number' ? input.code : undefined;
}

/** Retryability from the code-name table, or `undefined` when it has no entry. */
function retryableByName(name: string | undefined): boolean | undefined {
  if (name === undefined) return undefined;
  const entry = RETRYABLE_BY_CODE_NAME[name];
  if (entry !== undefined) return entry;
  return NON_RETRYABLE_CODE_NAME_PREFIXES.some((prefix) => name.startsWith(prefix))
    ? false
    : undefined;
}

/**
 * Resolve whether retrying the same command can work and the exact next
 * command for one error.
 *
 * An explicit `retryable` wins; then the code-name table; then the exit-code
 * class; otherwise `false`. The fix is the error's own fix (trimmed) or, when
 * it carries none, the runnable default for its code name, else `null`.
 *
 * @param input - What is known about the error.
 * @returns The recovery block to stamp on the error output.
 *
 * @example
 * ```ts
 * resolveErrorRecovery({ codeName: 'E_STORE_IN_USE', exitCode: 7 });
 * // → { retryable: true, fix: null }
 * resolveErrorRecovery({ codeName: 'E_NEXUS_INDEX_STALE' });
 * // → { retryable: false, fix: 'cleo nexus analyze' }
 * ```
 *
 * @task T14867
 */
export function resolveErrorRecovery(input: ErrorRecoveryInput): ErrorRecovery {
  const name = codeNameOf(input);
  const exitCode = exitCodeOf(input);
  const retryable =
    typeof input.retryable === 'boolean'
      ? input.retryable
      : (retryableByName(name) ??
        (exitCode !== undefined ? RETRYABLE_EXIT_CODES.has(exitCode) : false));
  const given = typeof input.fix === 'string' ? input.fix.trim() : '';
  const fallback = name !== undefined ? DEFAULT_FIX_BY_CODE_NAME[name] : undefined;
  return { retryable, fix: given.length > 0 ? given : (fallback ?? null) };
}

/**
 * Stamp `error.retryable` and `error.fix` (`null` when none is known) on a
 * failed dispatch response (MCP / HTTP / cleo-rpc / CLI all read it), resolved
 * by {@link resolveErrorRecovery}; a successful
 * response is returned unchanged. Idempotent: an explicit `retryable` or `fix`
 * already on the error wins.
 *
 * @param response - A dispatch response.
 * @returns The same response, its error carrying the recovery block.
 *
 * @task T14867
 */
export function withErrorRecovery(response: DispatchResponse): DispatchResponse {
  if (response.success || !response.error) return response;
  const error = response.error;
  const recovery = resolveErrorRecovery({
    code: error.code,
    exitCode: error.exitCode,
    retryable: error.retryable,
    fix: error.fix,
  });
  response.error = { ...error, retryable: recovery.retryable, fix: recovery.fix };
  return response;
}

/**
 * Map numeric exit codes to LAFS error category.
 *
 * @task T4655
 */
function exitCodeToCategory(code: ExitCode): LAFSErrorCategory {
  const def = getErrorDefinition(code);
  if (def) return def.category;

  if (code >= 1 && code <= 9) {
    switch (code) {
      case ExitCode.NOT_FOUND:
        return 'NOT_FOUND';
      case ExitCode.VALIDATION_ERROR:
        return 'VALIDATION';
      case ExitCode.CONFIG_ERROR:
        return 'VALIDATION';
      case ExitCode.LOCK_TIMEOUT:
        return 'CONFLICT';
      default:
        return 'INTERNAL';
    }
  }
  if (code >= 10 && code <= 19) return 'VALIDATION'; // hierarchy
  if (code >= 20 && code <= 29) return 'CONFLICT'; // concurrency
  if (code >= 30 && code <= 39) return 'CONTRACT'; // session
  if (code >= 40 && code <= 47) return 'VALIDATION'; // verification
  if (code >= 50 && code <= 54) return 'CONTRACT'; // context safeguard
  if (code >= 60 && code <= 67) return 'CONTRACT'; // orchestrator
  if (code >= 70 && code <= 79) return 'INTERNAL'; // nexus
  if (code >= 80 && code <= 84) return 'CONTRACT'; // lifecycle
  if (code >= 85 && code <= 89) return 'VALIDATION'; // artifact
  if (code >= 90 && code <= 94) return 'VALIDATION'; // provenance
  if (code >= 95 && code <= 99) return 'INTERNAL'; // adapter
  return 'INTERNAL';
}

/**
 * Map numeric exit code to LAFS string error code (E_CATEGORY_DETAIL).
 *
 * @task T4655
 */
function exitCodeToLafsCode(code: ExitCode): string {
  const def = getErrorDefinition(code);
  if (def) return def.lafsCode;

  const name = getExitCodeName(code);
  const category = exitCodeToCategory(code);
  return `E_${category}_${name}`;
}

/**
 * Structured field-level details for constraint-violation errors.
 * Surfaces in the LAFS envelope so agents can recover programmatically.
 *
 * @task T341
 */
export interface CleoErrorDetails {
  /** The specific field that failed validation. */
  field: string;
  /** The expected value or constraint (e.g. max length, valid enum members). */
  expected?: unknown;
  /** The actual value that was provided. */
  actual?: unknown;
  /** Additional context keys. */
  [key: string]: unknown;
}

/**
 * Structured error class for CLEO operations.
 * Carries an exit code, human-readable message, and optional fix suggestions.
 * Produces LAFS-conformant error shapes via toLAFSError() and RFC 9457
 * Problem Details via toProblemDetails().
 */
export class CleoError extends Error {
  readonly code: ExitCode;
  /**
   * The refusal's own stable code name when its numeric exit class is broader
   * than its reason (e.g. `E_STORE_RESTORING` on `LOCK_TIMEOUT`). Error
   * envelopes and `cleoErrorToEngineResult` prefer it over the LAFS code
   * derived from `code`; subclasses may also declare it as a class field.
   *
   * @task T14490
   */
  readonly codeName?: string;
  readonly fix?: string;
  readonly alternatives?: Array<{ action: string; command: string }>;
  /** Field-level details for constraint-violation errors. @task T341 */
  readonly details?: CleoErrorDetails;

  constructor(
    code: ExitCode,
    message: string,
    options?: {
      fix?: string;
      alternatives?: Array<{ action: string; command: string }>;
      details?: CleoErrorDetails;
      cause?: unknown;
      /**
       * Stable code name to surface instead of the exit class's LAFS code
       * (e.g. `E_STORE_RESTORING`). @task T14490
       */
      codeName?: string;
    },
  ) {
    super(message, { cause: options?.cause });
    this.name = 'CleoError';
    this.code = code;
    this.codeName = options?.codeName;
    this.fix = options?.fix;
    this.alternatives = options?.alternatives;
    this.details = options?.details;
  }

  /**
   * Produce a LAFS-conformant error object.
   *
   * @task T4655
   */
  toLAFSError(): LAFSError {
    return {
      code: exitCodeToLafsCode(this.code),
      message: this.message,
      category: exitCodeToCategory(this.code),
      // T14867: the same verdict every other error surface carries.
      retryable: this.recovery().retryable,
      retryAfterMs: null,
      details: {
        exitCode: this.code,
        name: getExitCodeName(this.code),
        ...(this.fix && { fix: this.fix }),
        ...(this.alternatives && { alternatives: this.alternatives }),
        ...(this.details && { fieldDetails: this.details }),
      },
    };
  }

  /**
   * Produce an RFC 9457 Problem Details object.
   *
   * @task T5240
   */
  toProblemDetails(): ProblemDetails {
    const def = getErrorDefinition(this.code);
    return {
      type: `urn:cleo:error:${this.code}`,
      title: getExitCodeName(this.code),
      status: def?.httpStatus ?? this.getHttpStatus(),
      detail: this.message,
      instance: undefined,
      extensions: {
        code: this.code,
        lafsCode: exitCodeToLafsCode(this.code),
        category: exitCodeToCategory(this.code),
        recoverable: isRecoverableCode(this.code),
        ...(this.fix && { fix: this.fix }),
        ...(this.alternatives && { alternatives: this.alternatives }),
        ...(this.details && { fieldDetails: this.details }),
      },
    };
  }

  /**
   * Whether retrying the same command can work and the exact next command,
   * resolved by the shared recovery table (T14867).
   */
  recovery(): { retryable: boolean; fix: string | null } {
    return resolveErrorRecovery({ codeName: this.codeName, exitCode: this.code, fix: this.fix });
  }

  /**
   * Structured JSON representation for LAFS output (backward compatible).
   * Always carries `retryable` and `fix` (`null` when none, T14867).
   */
  toJSON(): Record<string, unknown> {
    const recovery = this.recovery();
    return {
      success: false,
      error: {
        code: this.code,
        name: getExitCodeName(this.code),
        message: this.message,
        retryable: recovery.retryable,
        fix: recovery.fix,
        ...(this.alternatives && { alternatives: this.alternatives }),
        ...(this.details && { details: this.details }),
      },
    };
  }

  /**
   * Derive HTTP status from exit code range.
   * Used as fallback when catalog lookup misses.
   */
  private getHttpStatus(): number {
    const c = this.code;
    if (c === 0 || c >= 100) return 200;
    if (
      c === ExitCode.NOT_FOUND ||
      c === ExitCode.PARENT_NOT_FOUND ||
      c === ExitCode.SESSION_NOT_FOUND
    )
      return 404;
    if (c >= 20 && c <= 29) return 409; // conflict
    if (c === ExitCode.LOCK_TIMEOUT) return 409;
    if (c >= 50 && c <= 54) return 429; // rate limit / context
    if (c >= 1 && c <= 9) return 500;
    return 422;
  }
}
