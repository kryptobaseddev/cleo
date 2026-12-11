/**
 * A small cross-process file lock (T14805): an exclusively created lock file, held for a
 * short read-modify-write, taken over when a crashed holder left it behind.
 *
 * Takeover is exclusive too: a stale lock is removed only by the process that holds the
 * sibling `<lock>.takeover` guard (created with O_EXCL), and only after it looks at the
 * lock's age again under that guard. Two takers can therefore never both remove a lock
 * and then both create one: the loser of the guard waits, and finds the winner's fresh
 * lock. A guard left by a crashed taker is itself removed once it is stale.
 *
 * Leaf module (node builtins only): the lease store loads it on every read path.
 *
 * @task T14805
 */

import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

/** How long to wait for a lock, and how old a lock must be to count as abandoned. */
export interface FileLockOptions {
  readonly waitMs: number;
  readonly staleMs: number;
}

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms: number): void {
  Atomics.wait(sleepCell, 0, 0, ms);
}

function ageMs(path: string): number | null {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return null; // gone
  }
}

/** Remove an abandoned lock, if this process wins the takeover guard and it is still stale. */
function takeOverStale(lock: string, staleMs: number): void {
  const guard = lock + '.takeover';
  try {
    closeSync(openSync(guard, 'wx'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    const guardAge = ageMs(guard);
    if (guardAge !== null && guardAge > staleMs) rmSync(guard, { force: true });
    return;
  }
  try {
    const age = ageMs(lock);
    if (age !== null && age > staleMs) rmSync(lock, { force: true });
  } finally {
    rmSync(guard, { force: true });
  }
}

/**
 * Run `fn` holding the lock file `lock`. Throws (code `E_LOCK_TIMEOUT`) when the lock
 * cannot be had within `opts.waitMs`; callers fail open.
 *
 * @param lock - The lock file path.
 * @param fn - The read-modify-write step.
 * @param opts - The wait and staleness limits.
 */
export function withFileLock<T>(lock: string, fn: () => T, opts: FileLockOptions): T {
  mkdirSync(dirname(lock), { recursive: true });
  const token = process.pid + ':' + randomUUID();
  const deadline = Date.now() + opts.waitMs;
  for (;;) {
    try {
      const fd = openSync(lock, 'wx');
      try {
        writeSync(fd, token);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const age = ageMs(lock);
      if (age === null) continue; // released between the open and the stat
      if (age > opts.staleMs) {
        takeOverStale(lock, opts.staleMs);
        continue;
      }
      if (Date.now() > deadline) {
        const timeout = new Error('lock busy for ' + opts.waitMs + 'ms: ' + lock);
        (timeout as NodeJS.ErrnoException).code = 'E_LOCK_TIMEOUT';
        throw timeout;
      }
      sleepMs(10 + Math.floor(Math.random() * 15));
    }
  }
  try {
    return fn();
  } finally {
    try {
      if (readFileSync(lock, 'utf8') === token) rmSync(lock, { force: true });
    } catch {
      // already gone (taken over as stale)
    }
  }
}
