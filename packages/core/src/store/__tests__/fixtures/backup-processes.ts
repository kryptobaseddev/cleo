import { vi } from 'vitest';

// These isolated fixtures have no external readers. A Linux runner may not
// inspect other users' processes. The probe tests exercise real child FDs.
vi.mock(import('../../backup-open-files.js'), async (original) => {
  const probes = await original();
  if (process.platform !== 'linux') return probes;
  return {
    ...probes,
    probeOpenBackupFiles: () => ({
      openPaths: new Set<string>(),
      holdersByPath: new Map(),
      error: null,
    }),
  };
});
