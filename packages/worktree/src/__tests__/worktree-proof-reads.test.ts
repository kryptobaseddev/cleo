/**
 * A listing's concurrent disposal-proof reads are bounded (T15084): at most
 * `concurrency` checkouts are read at once. Each git call is observed through
 * a pass-through `execFile`; the checkouts do not exist, so every read
 * fails fast and answers `null` (fail-closed), which is all this needs.
 *
 * @task T15084
 */

import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** Checkouts (`-C` paths) with a git call in flight, and the most seen at once. */
const inFlight = new Map<string, number>();
let peak = 0;

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const execFile = (
    file: string,
    args: readonly string[],
    options: object,
    callback: (err: Error | null, stdout: string) => void,
  ) => {
    const cwd = args[args.indexOf('-C') + 1] ?? '';
    inFlight.set(cwd, (inFlight.get(cwd) ?? 0) + 1);
    peak = Math.max(peak, inFlight.size);
    return real.execFile(file, args, options, (err, stdout) => {
      const left = (inFlight.get(cwd) ?? 1) - 1;
      if (left === 0) inFlight.delete(cwd);
      else inFlight.set(cwd, left);
      callback(err, String(stdout));
    });
  };
  return { ...real, execFile };
});

const { readWorktreeProofReads } = await import('../worktree-dispose.js');

const paths = Array.from({ length: 6 }, (_, i) => join('/nonexistent-t15084', `T7${i}`));

afterEach(() => {
  peak = 0;
  inFlight.clear();
});

describe('readWorktreeProofReads concurrency (T15084)', () => {
  it.each([1, 2, 3])('reads at most %i checkouts at once', async (concurrency) => {
    const reads = await readWorktreeProofReads(paths, { concurrency });
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(concurrency);
    expect(reads.size).toBe(paths.length);
    // Fail-closed: a checkout git cannot read is never proven.
    for (const read of reads.values()) {
      expect(read).toEqual({
        status: null,
        pnpmStore: false,
        unpreservedCommits: 'git cannot read the checkout',
        commitProof: {},
      });
    }
  });

  it('reads nothing for no checkouts', async () => {
    expect((await readWorktreeProofReads([])).size).toBe(0);
    expect(peak).toBe(0);
  });
});
