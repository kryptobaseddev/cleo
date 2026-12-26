import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ownProcessGroup } from '../../resources/safe-signal.js';
import { killTree } from '../bounded-git.js';

// T14907: killTree group-killed -pid with only an undefined check. A pid of 0 or 1, ours, or our own
// group signals the runner (or init); it must be refused like every other group kill.
describe.skipIf(process.platform === 'win32')('bounded-git killTree guard (T14907)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('never signals 0, 1, this process or its own group', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const own = ownProcessGroup();
    expect(own).not.toBeNull();
    for (const pid of [0, 1, process.pid, own as number]) {
      killTree({ pid } as ChildProcess, false);
    }
    expect(kill).not.toHaveBeenCalled();
  });

  it('still kills the group of a real detached git child', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    killTree({ pid: 987_654 } as ChildProcess, true);
    expect(kill).toHaveBeenCalledWith(-987_654, 'SIGKILL');
  });

  it('ignores a child with no pid', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    killTree({ pid: undefined } as ChildProcess, false);
    expect(kill).not.toHaveBeenCalled();
  });
});
