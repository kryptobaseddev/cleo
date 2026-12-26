import { killProcessGroup } from '@cleocode/core/resources/safe-signal';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTickKillable } from '../stop-dispatch-entry.js';

// T14909: the stop-dispatch tick timeout group-killed -child.pid directly. It must go through the shared
// guard like every other group kill.
vi.mock('@cleocode/core/resources/safe-signal', { spy: true });

describe.skipIf(process.platform === 'win32')('stop-dispatch tick kill guard (T14909)', () => {
  afterEach(() => vi.clearAllMocks());

  it('a timed-out tick is killed through killProcessGroup, and the sleep is gone', async () => {
    const run = await runTickKillable('sleep 30', '', 150);
    expect(run.status).toBeNull();
    expect(run.started).toBe(true);
    expect(killProcessGroup).toHaveBeenCalledTimes(2);
    const [pid, sig] = vi.mocked(killProcessGroup).mock.calls[0] ?? [];
    expect(sig).toBe('SIGTERM');
    expect(killProcessGroup).toHaveBeenNthCalledWith(2, pid, 'SIGKILL');
    expect(Number.isInteger(pid) && (pid as number) > 1).toBe(true);
    // The guard let a real detached child through: its group no longer exists.
    await new Promise((r) => setTimeout(r, 200));
    expect(() => process.kill(-(pid as number), 0)).toThrow();
  });
});
