import { vi } from 'vitest';
import { hostBackgroundJobProbe } from '../../background-jobs.js';

/** Give registration and resume the same boot and process table until vi.restoreAllMocks(). */
export function mockJobHost() {
  const livePid = 101;
  const exitedPid = 102;
  vi.spyOn(hostBackgroundJobProbe, 'bootId').mockReturnValue('current-boot');
  vi.spyOn(hostBackgroundJobProbe, 'bootAtMs').mockReturnValue(Date.parse('2026-12-01T00:00:00Z'));
  vi.spyOn(hostBackgroundJobProbe, 'isAlive').mockImplementation((pid) => pid === livePid);
  vi.spyOn(hostBackgroundJobProbe, 'startedAt').mockImplementation((pid) => `start-${pid}`);
  const previousBoot = { ...hostBackgroundJobProbe, bootId: () => 'previous-boot' };
  return { livePid, exitedPid, previousBoot };
}
