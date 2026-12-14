import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

// T14909: a safe-signal guard that fails to load must be logged once and must not leak the git child.
vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>();
  return {
    ...actual,
    createRequire: () => () => {
      throw new Error('cannot load the guard');
    },
  };
});

describe.skipIf(process.platform === 'win32')('bounded-git guard load failure (T14909)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('logs the failure once and still kills the child itself, never the group', async () => {
    const { killTree } = await import('../bounded-git.js');
    const groupKill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const childKill = vi.fn(() => true);
    const child = { pid: 987_654, kill: childKill } as unknown as ChildProcess;

    killTree(child, true);
    killTree(child, true);

    expect(childKill).toHaveBeenCalledTimes(2);
    expect(childKill).toHaveBeenCalledWith('SIGKILL');
    expect(groupKill).not.toHaveBeenCalled();
    const logged = stderr.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes('safe-signal guard failed to load'));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('cannot load the guard');
  });
});
