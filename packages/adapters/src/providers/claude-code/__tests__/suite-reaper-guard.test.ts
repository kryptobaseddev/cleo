import { ownProcessGroup } from '@cleocode/core/resources/safe-signal';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reapAgentSuite } from '../suite-reaper.js';

// T14909: the pgid is read from an ownership file. An empty or corrupt read is 0 or 1, and a stale one
// can be this process's own group; process.kill(-pgid) would signal the runner (or every process the
// user owns). The reaper must refuse those and send nothing.
describe.skipIf(process.platform === 'win32')('suite-reaper pgid guard (T14909)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('never signals 0, 1, NaN, this process or its own group', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const own = ownProcessGroup();
    expect(own).not.toBeNull();
    for (const pgid of [0, 1, Number.NaN, process.pid, own as number]) {
      await reapAgentSuite({ mode: 'pgid', pgid });
    }
    expect(kill).not.toHaveBeenCalled();
    expect(
      stderr.mock.calls.filter((c) => String(c[0]).includes('refused unsafe pgid')),
    ).toHaveLength(5);
  });

  it('still signals the group of a real pgid', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    });
    await reapAgentSuite({ mode: 'pgid', pgid: 987_654 });
    expect(kill).toHaveBeenCalledWith(-987_654, 'SIGTERM');
  });
});
