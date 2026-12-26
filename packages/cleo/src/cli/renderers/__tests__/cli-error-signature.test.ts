/**
 * Regression test: cliError signature compatibility.
 *
 * Guards against T4808 regression where the cliError function signature
 * in src/cli/renderers/index.ts diverged from the call sites in:
 *   - src/dispatch/adapters/cli.ts (dispatchFromCli error path)
 *   - src/cli/commands/add.ts (add command error path)
 *
 * Also covers T336 regression: cliError was discarding its third
 * CliErrorDetails argument (_details unused prefix) and stripping
 * fix/alternatives/details/codeName from every error envelope.
 *
 * @task T4808
 * @task T336
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getFormatContext } from '../../format-context.js';
import { type CliErrorDetails, cliError } from '../index.js';

// Mock format context so cliError can run without side effects
vi.mock('../../format-context.js', () => ({
  getFormatContext: vi.fn(() => ({ format: 'json', quiet: false })),
}));

// Mock @cleocode/lafs and @cleocode/core to prevent the a2a/bridge.ts import
// chain from trying to load @a2a-js/sdk (not installed in this worktree).
// These modules are not exercised by cliError tests — cliError only calls
// getFormatContext() and console.log/error.
//
// T9769: cliError now drains `getCurrentWarningCollector()` into
// `meta.warnings[]`; mock it as a no-op (returns undefined, matching the
// "no active scope" path) so these signature tests continue to exercise
// only the call-pattern surface they care about.
vi.mock('@cleocode/lafs', () => ({
  applyFieldFilter: vi.fn(),
  extractFieldFromResult: vi.fn(),
  getCurrentWarningCollector: vi.fn(() => undefined),
}));
// T10131/B6 + T10132/B7 — the renderer dispatcher now imports many symbols
// from `@cleocode/core` (renderStart, renderBriefing, renderNexus*, etc. —
// migrated from the deleted `./system.js` and `./nexus.js`). Use
// importOriginal to preserve the real exports and only override
// `formatSuccess` so the cliError envelope path stays stubbed. These tests
// never invoke the migrated renderers — they just need the symbols to
// resolve so the dispatcher module loads.
vi.mock('@cleocode/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cleocode/core')>();
  return {
    ...actual,
    formatSuccess: vi.fn(() => '{}'),
  };
});

describe('cliError signature compatibility (T4808 regression)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  // -----------------------------------------------------------------------
  // 1. The adapter call pattern: cliError(message, exitCode, { name, details, fix })
  //    See: src/dispatch/adapters/cli.ts:130-138
  // -----------------------------------------------------------------------
  it('accepts the dispatchFromCli call pattern: (string, number, CliErrorDetails)', () => {
    // This mirrors the exact call in cli.ts adapter
    expect(() => {
      cliError('Task not found', 4, {
        name: 'E_NOT_FOUND',
        details: { taskId: 'T999' },
        fix: 'Use ct find to verify task exists',
      });
    }).not.toThrow();
  });

  // -----------------------------------------------------------------------
  // 2. The add.ts call pattern: cliError(message, exitCode, { name, details, fix })
  //    See: src/cli/commands/add.ts:61-65
  // -----------------------------------------------------------------------
  it('accepts the add command call pattern: (string, number, { name?: string })', () => {
    // add.ts passes response.error?.code which can be undefined
    expect(() => {
      cliError('Validation error', 6, {
        name: undefined,
        details: undefined,
        fix: undefined,
      });
    }).not.toThrow();
  });

  // -----------------------------------------------------------------------
  // 3. Simple call pattern used by list.ts, find.ts, etc.
  //    cliError(message, exitCode) with no details
  // -----------------------------------------------------------------------
  it('accepts the simple call pattern: (string, number)', () => {
    expect(() => {
      cliError('Unknown error', 1);
    }).not.toThrow();
  });

  // -----------------------------------------------------------------------
  // 4. Message-only call pattern
  // -----------------------------------------------------------------------
  it('accepts message-only call: (string)', () => {
    expect(() => {
      cliError('Something failed');
    }).not.toThrow();
  });

  // -----------------------------------------------------------------------
  // 5. CliErrorDetails type contract
  //    All three fields (name, details, fix) must be optional
  // -----------------------------------------------------------------------
  it('CliErrorDetails allows all fields to be optional', () => {
    const empty: CliErrorDetails = {};
    expect(empty).toBeDefined();

    const partial: CliErrorDetails = { name: 'E_TEST' };
    expect(partial.name).toBe('E_TEST');

    const full: CliErrorDetails = {
      name: 'E_VALIDATION',
      details: { field: 'title', reason: 'too short' },
      fix: 'Provide a longer title',
    };
    expect(full.name).toBe('E_VALIDATION');
    expect(full.details).toBeDefined();
    expect(full.fix).toBeDefined();
  });

  // -----------------------------------------------------------------------
  // 6. Second arg accepts both number and string codes
  //    (adapters pass numeric exit codes, but the type allows string too)
  // -----------------------------------------------------------------------
  it('accepts string error code as second argument', () => {
    expect(() => {
      cliError('Config error', 'E_CONFIG_ERROR');
    }).not.toThrow();
  });

  // -----------------------------------------------------------------------
  // 7. Verify output includes message and code
  // -----------------------------------------------------------------------
  it('outputs message and code in JSON format', () => {
    let written = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: unknown): boolean => {
      written += String(chunk);
      return true;
    };

    try {
      cliError('Not found', 4);
    } finally {
      process.stdout.write = origWrite;
    }

    const output = JSON.parse(written);
    expect(output.success).toBe(false);
    expect(output.error.message).toBe('Not found');
    expect(output.error.code).toBe(4);
  });

  it('preserves the one-command corruption fix when a domain wrapped the SQLite error', () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      cliError('Task store open failed: database disk image is malformed', 1, {
        name: 'E_INTERNAL',
      });
      const envelope = JSON.parse(String(stdout.mock.calls[0]?.[0]));
      expect(envelope.error).toMatchObject({
        code: 3,
        codeName: 'E_DB_CORRUPT',
        fix: 'cleo doctor repair-store',
      });
    } finally {
      stdout.mockRestore();
    }
  });

  it('preserves a store-holder refusal even when the holder command mentions corruption', () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      cliError('E_STORE_IN_USE: pid 42 (cleo add "malformed database")', 7, {
        name: 'E_STORE_IN_USE',
        fix: 'Close pid 42 using its normal shutdown.',
      });
      const envelope = JSON.parse(String(stdout.mock.calls[0]?.[0]));
      expect(envelope.error).toMatchObject({
        code: 7,
        codeName: 'E_STORE_IN_USE',
        fix: 'Close pid 42 using its normal shutdown.',
      });
    } finally {
      stdout.mockRestore();
    }
  });

  // -----------------------------------------------------------------------
  // T336 regression: third argument was previously ignored (_details)
  // -----------------------------------------------------------------------

  it('emits codeName, fix, details, and alternatives when all are provided', () => {
    let written = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: unknown): boolean => {
      written += String(chunk);
      return true;
    };

    try {
      cliError('Validation failed', 6, {
        name: 'E_VALIDATION',
        fix: 'do X',
        details: { field: 'title' },
        alternatives: [{ action: 'A', command: 'c' }],
      });
    } finally {
      process.stdout.write = origWrite;
    }

    const output = JSON.parse(written);
    expect(output.success).toBe(false);
    expect(output.error.codeName).toBe('E_VALIDATION');
    expect(output.error.fix).toBe('do X');
    expect(output.error.details).toEqual({ field: 'title' });
    expect(output.error.alternatives).toEqual([{ action: 'A', command: 'c' }]);
  });

  it('omits optional fields from JSON when they are not provided', () => {
    let written = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: unknown): boolean => {
      written += String(chunk);
      return true;
    };

    try {
      cliError('Something failed', 1);
    } finally {
      process.stdout.write = origWrite;
    }

    const output = JSON.parse(written);
    expect('codeName' in output.error).toBe(false);
    // T14867: retryable and fix are always present; fix is null when none is known.
    expect(output.error.fix).toBeNull();
    expect(output.error.retryable).toBe(false);
    expect('alternatives' in output.error).toBe(false);
    expect('details' in output.error).toBe(false);
  });

  it('omits optional fields when details object has all-undefined values', () => {
    let written = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: unknown): boolean => {
      written += String(chunk);
      return true;
    };

    try {
      cliError('Validation error', 6, {
        name: undefined,
        details: undefined,
        fix: undefined,
        alternatives: undefined,
      });
    } finally {
      process.stdout.write = origWrite;
    }

    const output = JSON.parse(written);
    expect('codeName' in output.error).toBe(false);
    expect(output.error.fix).toBeNull();
    expect(output.error.retryable).toBe(false);
    expect('alternatives' in output.error).toBe(false);
    expect('details' in output.error).toBe(false);
  });

  // -----------------------------------------------------------------------
  // T14867: every error envelope says whether an unchanged retry can work
  // and the exact next command; human text prints the same fix.
  // -----------------------------------------------------------------------
  describe('retryable and fix on every error (T14867)', () => {
    function captureJson(run: () => void): { error: Record<string, unknown> } {
      const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      try {
        run();
        return JSON.parse(String(stdout.mock.calls[0]?.[0]));
      } finally {
        stdout.mockRestore();
      }
    }

    it('carries retryable false and fix null on an error without a fix', () => {
      const envelope = captureJson(() =>
        cliError('Task T999 not found', 4, { name: 'E_NOT_FOUND' }),
      );
      expect(envelope.error).toMatchObject({ retryable: false, fix: null });
    });

    it('marks a busy store retryable', () => {
      const envelope = captureJson(() =>
        cliError('store held by pid 42', 7, { name: 'E_STORE_IN_USE' }),
      );
      expect(envelope.error['retryable']).toBe(true);
    });

    // The real `cleo add` refusals (runnable fixes from addTask) are covered
    // end to end in commands/__tests__/add-validation-fix-T14867.test.ts.
    it('marks a validation refusal not retryable, keeping the fix it was given', () => {
      const envelope = captureJson(() =>
        cliError('Title too short', 6, {
          name: 'E_VALIDATION',
          fix: 'cleo add --title "A longer title" --acceptance "..."',
        }),
      );
      expect(envelope.error).toMatchObject({
        retryable: false,
        fix: 'cleo add --title "A longer title" --acceptance "..."',
      });
    });

    it('lets the raising code set retryable explicitly', () => {
      const envelope = captureJson(() =>
        cliError('transient', 1, { name: 'E_SOMETHING', retryable: true }),
      );
      expect(envelope.error['retryable']).toBe(true);
    });

    it('marks a stale index not retryable and supplies the reindex command', () => {
      const envelope = captureJson(() =>
        cliError('index is stale', 111, { name: 'E_NEXUS_INDEX_STALE' }),
      );
      expect(envelope.error).toMatchObject({ retryable: false, fix: 'cleo nexus analyze' });
    });

    it('prints the envelope fix in human mode, including a table-supplied fix', () => {
      const json = captureJson(() =>
        cliError('index is stale', 111, { name: 'E_NEXUS_INDEX_STALE' }),
      );
      vi.mocked(getFormatContext).mockReturnValueOnce({
        format: 'human',
        quiet: false,
      } as ReturnType<typeof getFormatContext>);
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        cliError('index is stale', 111, { name: 'E_NEXUS_INDEX_STALE' });
        const text = stderr.mock.calls.map((c) => String(c[0])).join('');
        expect(text).toContain(`Fix: ${String(json.error['fix'])}\n`);
      } finally {
        stderr.mockRestore();
      }
    });
  });

  // -----------------------------------------------------------------------
  // T11762 ST-4: the `alternatives` remediation array (the DHQ-057 fix in
  // cliOutput's E_FIELD_NOT_FOUND branch) flows through cliError as a
  // structured `{action, command}[]` — each entry preserved verbatim, in
  // order, with both keys intact (no flattening / stringification).
  // -----------------------------------------------------------------------
  it('preserves the alternatives {action,command}[] shape verbatim through cliError', () => {
    let written = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: unknown): boolean => {
      written += String(chunk);
      return true;
    };

    const alternatives: Array<{ action: string; command: string }> = [
      { action: 'extract /data/task/id', command: 'cleo show --field /data/task/id' },
      { action: 'extract /data/task/title', command: 'cleo show --field /data/task/title' },
    ];

    try {
      cliError('Pointer "/data/title" did not resolve', 4, {
        name: 'E_FIELD_NOT_FOUND',
        fix: 'Valid pointers for tasks.show: /data/task/id, /data/task/title',
        alternatives,
      });
    } finally {
      process.stdout.write = origWrite;
    }

    const output = JSON.parse(written);
    expect(output.success).toBe(false);
    expect(output.error.codeName).toBe('E_FIELD_NOT_FOUND');
    // The array is emitted as-is: same length, same order, both keys per entry.
    expect(Array.isArray(output.error.alternatives)).toBe(true);
    expect(output.error.alternatives).toEqual(alternatives);
    expect(output.error.alternatives).toHaveLength(2);
    for (const alt of output.error.alternatives) {
      expect(Object.keys(alt).sort()).toEqual(['action', 'command']);
      expect(typeof alt.action).toBe('string');
      expect(typeof alt.command).toBe('string');
    }
  });

  it('prints Fix hint on second line in human format', () => {
    vi.mocked(getFormatContext).mockReturnValueOnce({
      format: 'human',
      source: 'flag',
      quiet: false,
    });

    let stderrBuf = '';
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: unknown): boolean => {
      stderrBuf += String(chunk);
      return true;
    };

    try {
      cliError('Bad input', 6, { fix: 'run cleo doctor' });
    } finally {
      process.stderr.write = origWrite;
    }

    // Each write ends with '\n'; split to get individual lines (filter empty)
    const lines = stderrBuf.split('\n').filter((l) => l.length > 0);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines[0]).toContain('Bad input');
    expect(lines[1]).toBe('Fix: run cleo doctor');
  });

  it('does not print Fix hint in human format when fix is not a string', () => {
    vi.mocked(getFormatContext).mockReturnValueOnce({
      format: 'human',
      source: 'flag',
      quiet: false,
    });

    let stderrBuf = '';
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: unknown): boolean => {
      stderrBuf += String(chunk);
      return true;
    };

    try {
      cliError('Bad input', 6, { fix: { nested: 'object' } });
    } finally {
      process.stderr.write = origWrite;
    }

    // Only one line — the error line; no Fix: line
    const lines = stderrBuf.split('\n').filter((l) => l.length > 0);
    expect(lines.length).toBe(1);
  });
});
