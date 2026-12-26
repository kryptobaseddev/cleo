/**
 * CLI tests proving `resume` and `done --plan` open the per-command query cache
 * at startup, while `--from-merge`, `--no-plan`, `--plan=…`, and `--` do not (T15851).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const WARM_DAEMON_FLAG = Symbol.for('cleocode.cli.warmDaemon');

vi.hoisted(() => {
  Reflect.set(globalThis, Symbol.for('cleocode.cli.warmDaemon'), true);
});

vi.mock('@cleocode/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cleocode/paths')>();
  return {
    ...actual,
    withQueryCache: vi.fn(actual.withQueryCache),
  };
});

import * as paths from '@cleocode/paths';
import { runWarmCliRequest, shouldOpenCliQueryCache } from '../index.js';

describe('CLI query cache opening (T15851)', () => {
  const savedArgv = [...process.argv];

  beforeEach(() => {
    Reflect.set(globalThis, WARM_DAEMON_FLAG, true);
    vi.mocked(paths.withQueryCache).mockClear();
  });

  afterEach(() => {
    process.argv = [...savedArgv];
    vi.restoreAllMocks();
  });

  it('predicate opens for resume and done --plan and declines --from-merge, --no-plan, --plan=, and --', () => {
    expect(shouldOpenCliQueryCache(['resume'])).toBe(true);
    expect(shouldOpenCliQueryCache(['resume', '--json'])).toBe(true);
    expect(shouldOpenCliQueryCache(['done', 'T123', '--plan'])).toBe(true);
    expect(shouldOpenCliQueryCache(['done', '--plan', 'T123'])).toBe(true);

    expect(shouldOpenCliQueryCache(['done', 'T123'])).toBe(false);
    expect(shouldOpenCliQueryCache(['done', 'T123', '--plan', '--from-merge', '42'])).toBe(false);
    expect(shouldOpenCliQueryCache(['done', 'T123', '--plan', '--from-merge=42'])).toBe(false);
    expect(shouldOpenCliQueryCache(['done', 'T123', '--plan', '--no-plan'])).toBe(false);
    expect(shouldOpenCliQueryCache(['done', 'T123', '--no-plan'])).toBe(false);
    expect(shouldOpenCliQueryCache(['done', 'T123', '--plan=true'])).toBe(false);
    expect(shouldOpenCliQueryCache(['done', 'T123', '--plan=false'])).toBe(false);
    expect(shouldOpenCliQueryCache(['done', 'T123', '--plan', '--plan=false'])).toBe(false);
    expect(shouldOpenCliQueryCache(['done', '--', '--plan'])).toBe(false);
    expect(shouldOpenCliQueryCache(['show', 'T123'])).toBe(false);
  });

  it.each([
    { label: 'resume', argv: ['resume', '--help'], expected: true },
    { label: 'done --plan', argv: ['done', 'T123', '--plan', '--help'], expected: true },
    {
      label: 'done --from-merge',
      argv: ['done', 'T123', '--plan', '--from-merge', '42', '--help'],
      expected: false,
    },
    {
      label: 'done --from-merge=',
      argv: ['done', 'T123', '--plan', '--from-merge=42', '--help'],
      expected: false,
    },
    {
      label: 'done --no-plan',
      argv: ['done', 'T123', '--plan', '--no-plan', '--help'],
      expected: false,
    },
    {
      label: 'done --plan=true',
      argv: ['done', 'T123', '--plan=true', '--help'],
      expected: false,
    },
    {
      label: 'done --plan=false',
      argv: ['done', 'T123', '--plan=false', '--help'],
      expected: false,
    },
    {
      label: 'done -- --plan',
      argv: ['done', '--', '--plan', '--help'],
      expected: false,
    },
  ])('startCli $label -> withQueryCache called=$expected', async ({ argv, expected }) => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('CLI_EXIT');
    }) as never);
    process.argv = ['node', 'cleo', ...argv];

    try {
      await runWarmCliRequest();
    } catch (err) {
      if (!(err instanceof Error && err.message === 'CLI_EXIT')) throw err;
    }

    expect(vi.mocked(paths.withQueryCache).mock.calls.length > 0).toBe(expected);
  });
});
