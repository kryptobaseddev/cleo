import { afterEach, describe, expect, it, vi } from 'vitest';
import { ownProcessGroup } from '../../resources/safe-signal.js';
import { _resetToolGroupsForTest, trackToolGroup } from '../../resources/tool-groups.js';
import { terminateToolGroupsOnExit } from '../tool-cache.js';

// T14909 AC2: on exit, tool-cache group-kills every tool group it started. A recorded group that is
// this process's own group (a stale or reused id) must be refused: signalling it kills the runner.
describe.skipIf(process.platform === 'win32')(
  'tool-cache exit cleanup group-kill guard (T14909)',
  () => {
    afterEach(() => {
      _resetToolGroupsForTest();
      vi.restoreAllMocks();
    });

    it('never signals this process group, and still signals a real tool group', () => {
      const own = ownProcessGroup();
      expect(own).not.toBeNull();
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);

      trackToolGroup(own as number);
      terminateToolGroupsOnExit();
      expect(kill.mock.calls.filter((c) => (c[0] as number) < 0)).toEqual([]);

      _resetToolGroupsForTest();
      trackToolGroup(987_654);
      terminateToolGroupsOnExit();
      expect(kill).toHaveBeenCalledWith(-987_654, 'SIGTERM');
    });
  },
);
