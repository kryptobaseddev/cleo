import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSafeSignalTarget, killProcessGroup, ownProcessGroup } from '../safe-signal.js';

describe('killProcessGroup (T14907)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('refuses 0, 1, negatives, non-integers, this process and its own group, and sends nothing', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const own = ownProcessGroup();
    expect(own, 'the test needs its own group id').not.toBeNull();
    for (const pid of [0, 1, -1, -5, Number.NaN, 12.5, process.pid, own as number]) {
      expect(killProcessGroup(pid, 'SIGKILL'), String(pid)).toBe(false);
    }
    expect(kill).not.toHaveBeenCalled();
  });

  it('signals the negated group of a foreign leader', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    expect(killProcessGroup(987_654, 'SIGTERM')).toBe(true);
    expect(kill).toHaveBeenCalledWith(-987_654, 'SIGTERM');
  });

  it('treats a group that is already gone as sent, and rethrows any other error', () => {
    vi.spyOn(process, 'kill').mockImplementationOnce(() => {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    });
    expect(killProcessGroup(987_654, 'SIGKILL')).toBe(true);
    vi.spyOn(process, 'kill').mockImplementationOnce(() => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' });
    });
    expect(() => killProcessGroup(987_654, 'SIGKILL')).toThrow('denied');
  });

  it('shares its rule with isSafeSignalTarget', () => {
    expect(isSafeSignalTarget(-4200, { pid: 4242, pgid: 4200 })).toBe(false);
    expect(isSafeSignalTarget(-4201, { pid: 4242, pgid: 4200 })).toBe(true);
  });
});
