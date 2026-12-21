/**
 * Tests for `cleo doctor spotlight` (T15350): platform gating, high-churn path
 * resolution, two-signal Spotlight measurement (`mdfind` content-type + `mdls`
 * sample verification), `mds` CPU/RSS parsing, read-only remedies, and the
 * compact `cleo doctor` health check.
 *
 * All probes are injected — deterministic and fast on Linux CI and macOS.
 *
 * @task T15350
 */

import { describe, expect, it, vi } from 'vitest';
import {
  auditSpotlight,
  buildSpotlightRemedy,
  checkSpotlightWorktreeRoots,
  countMdlsIndexedSamples,
  formatSpotlightCountSummary,
  parseMdsProcesses,
  resolveSpotlightTargets,
  SPOTLIGHT_MDFIND_QUERY,
  SPOTLIGHT_MEASUREMENT_METHOD,
  SPOTLIGHT_SCOPED_FOLDER_QUERY,
  type SpotlightCommandOutcome,
} from '../spotlight.js';

const INDEXED_MDLS = [
  '_kMDItemDisplayNameWithExtensions = "cleo.db"',
  'kMDItemContentType                = "dyn.ah62d4rv4ge80k2u"',
  'kMDItemDateAdded                  = 2026-10-03 07:17:18 +0000',
  'kMDItemFSName                     = "cleo.db"',
].join('\n');

const UNINDEXED_MDLS = [
  'kMDItemFSContentChangeDate = 2026-12-21 07:44:32 +0000',
  'kMDItemFSCreationDate      = 2026-12-21 07:44:32 +0000',
  'kMDItemFSName              = "package.json"',
  'kMDItemFSSize              = 6461',
].join('\n');

const COMPACT_PS = [
  '  134  66.2 114224 /System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/Metadata.framework/Versions/A/Support/mds',
  '  297  12.4 1048576 /System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/Metadata.framework/Versions/A/Support/mds_stores',
  '59707   4.1  20480 /System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/Metadata.framework/Versions/A/Support/mdworker_shared',
  '  539   0.0 149200 /System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/Metadata.framework/Versions/A/Support/corespotlightd',
  '    1   0.0  10240 /sbin/launchd',
].join('\n');

describe('resolveSpotlightTargets', () => {
  it('includes every CLEO root, discovered ~/.local/share/cleo*, agent home, and dev cache', () => {
    const targets = resolveSpotlightTargets({
      home: '/Users/u',
      worktreesBase: '/Users/u/Worktrees.noindex',
      cleoHome: '/Users/u/Library/Application Support/cleo',
      legacyWorktreesRoot: '/Users/u/Library/Application Support/cleo/worktrees',
      scratchRoot: '/Users/u/Library/Caches/cleo/scratch',
      listDir: (dir) =>
        dir === '/Users/u/.local/share'
          ? ['agentmbx', 'cleo', 'cleo-lead', 'cleo-dev-pr-gates', 'unrelated']
          : [],
    });

    const paths = targets.map((t) => t.path);
    expect(paths).toEqual([
      '/Users/u/Worktrees.noindex',
      '/Users/u/Library/Application Support/cleo',
      '/Users/u/Library/Application Support/cleo/worktrees',
      '/Users/u/.local/share/cleo',
      '/Users/u/.local/share/cleo-dev-pr-gates',
      '/Users/u/.local/share/cleo-lead',
      '/Users/u/Library/Caches/cleo/scratch',
      '/Users/u/.local/share/agentmbx',
      '/Users/u/.claude',
      '/Users/u/.codex',
      '/Users/u/.npm',
      '/Users/u/.cargo',
      '/Users/u/Library/Caches',
      '/Users/u/Library/Developer',
    ]);
  });

  it('deduplicates overlapping roots and respects cleo-roots scope', () => {
    const targets = resolveSpotlightTargets({
      scope: 'cleo-roots',
      home: '/Users/u',
      worktreesBase: '/Users/u/Worktrees.noindex',
      cleoHome: '/Users/u/.local/share/cleo',
      legacyWorktreesRoot: '/Users/u/.local/share/cleo/worktrees',
      scratchRoot: '/Users/u/.cache/cleo/scratch',
    });
    expect(targets.map((t) => t.id)).toEqual(['worktrees-root', 'cleo-home', 'legacy-worktrees']);
  });
});

describe('parseMdsProcesses', () => {
  it('parses compact 4-column ps output and aggregates CPU and RSS', () => {
    const { processes, summary } = parseMdsProcesses(COMPACT_PS);
    expect(processes.map((p) => p.name)).toEqual(['mds', 'mds_stores', 'mdworker_shared']);
    expect(summary.processCount).toBe(3);
    expect(summary.totalCpuPercent).toBe(82.7);
    expect(summary.totalRssMib).toBe(Math.round(((114224 + 1048576 + 20480) * 1024) / 1024 ** 2));
  });

  it('parses wide 8-column system-health ps output', () => {
    const wide = [
      '   134      1    134   114224  47.8  2-00:00:00 ??       /System/Library/Frameworks/CoreServices.framework/Support/mds',
      '   297      1    297   731248   1.2  2-00:00:00 ??       /System/Library/Frameworks/CoreServices.framework/Support/mds_stores',
    ].join('\n');
    const { processes, summary } = parseMdsProcesses(wide);
    expect(processes).toHaveLength(2);
    expect(processes[0]).toMatchObject({ pid: 134, name: 'mds', cpuPercent: 47.8 });
    expect(summary.totalCpuPercent).toBe(49);
  });
});

describe('countMdlsIndexedSamples', () => {
  it('counts only files carrying real Spotlight attributes (not kMDItemFS* alone)', () => {
    expect(countMdlsIndexedSamples(UNINDEXED_MDLS, 1)).toBe(0);
    expect(countMdlsIndexedSamples(INDEXED_MDLS, 1)).toBe(1);
    expect(countMdlsIndexedSamples(`${INDEXED_MDLS}\n${UNINDEXED_MDLS}\n${INDEXED_MDLS}`, 3)).toBe(
      2,
    );
  });
});

describe('buildSpotlightRemedy', () => {
  it('notes ignored .metadata_never_index and .noindex markers and gives exact read-only instructions', () => {
    const r = buildSpotlightRemedy(
      {
        id: 'worktrees-root',
        label: 'CLEO worktree root',
        path: '/Users/u/Worktrees.noindex',
        group: 'cleo',
      },
      {
        indexedCount: 1_890_261,
        countTimedOut: false,
        hasNoindexSuffix: true,
        hasNeverIndexMarker: true,
      },
    );
    expect(r.needsOwnerChoice).toBe(true);
    expect(r.requiresManualOrSudo).toBe(true);
    expect(r.summary).toContain('1,890,261');
    expect(r.summary).toContain('.metadata_never_index');
    expect(r.summary).toContain('.noindex');
    expect(r.privacySetting).toContain('Search Privacy');
    expect(r.commands).toContain('sudo mdutil -E /');
    expect(r.verifyCommand).toBe(
      `mdfind -onlyin '/Users/u/Worktrees.noindex' -count '${SPOTLIGHT_MDFIND_QUERY}'`,
    );
  });

  it('adds Cmd+Shift+G hint for Library and dot-prefixed paths', () => {
    const r = buildSpotlightRemedy(
      {
        id: 'cleo-home',
        label: 'CLEO home',
        path: '/Users/u/Library/Application Support/cleo',
        group: 'cleo',
      },
      {
        indexedCount: 434_606,
        countTimedOut: false,
        hasNoindexSuffix: false,
        hasNeverIndexMarker: false,
      },
    );
    expect(r.privacySetting).toContain('Cmd+Shift+G');
    expect(r.verifyCommand).toContain("'/Users/u/Library/Application Support/cleo'");
  });
});

describe('auditSpotlight', () => {
  it('reports supported: false on non-macOS platforms without invoking commands', async () => {
    const runCommand = vi.fn();
    for (const platform of ['linux', 'win32'] as const) {
      const report = await auditSpotlight({ platform, runCommand });
      expect(report.supported).toBe(false);
      expect(report.platform).toBe(platform);
      expect(report.ok).toBe(true);
      expect(report.paths).toEqual([]);
      expect(report.readOnly).toBe(true);
    }
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('detects indexed paths via mdfind count and via mdls timeout backstop', async () => {
    const existing = new Set([
      '/Users/u/Worktrees.noindex',
      '/Users/u/Worktrees.noindex/.metadata_never_index',
      '/Users/u/Library/Application Support/cleo',
      '/Users/u/Library/Application Support/cleo/worktrees',
      '/Users/u/Library/Application Support/cleo/worktrees/.metadata_never_index',
      '/Users/u/.npm',
    ]);

    const runCommand = vi.fn(
      async (cmd: string, args: readonly string[]): Promise<SpotlightCommandOutcome> => {
        if (cmd === 'ps') return { stdout: COMPACT_PS, timedOut: false };
        if (cmd === 'mdfind') {
          const dir = args[1] as string;
          const query = args[3] as string;
          expect([SPOTLIGHT_MDFIND_QUERY, SPOTLIGHT_SCOPED_FOLDER_QUERY]).toContain(query);
          if (query === SPOTLIGHT_SCOPED_FOLDER_QUERY) {
            return { stdout: '47289\n', timedOut: false };
          }
          if (dir === '/Users/u/Worktrees.noindex') return { stdout: '0\n', timedOut: false };
          if (dir === '/Users/u/Library/Application Support/cleo') {
            return { stdout: '434606\n', timedOut: false };
          }
          if (dir === '/Users/u/Library/Application Support/cleo/worktrees') {
            // Simulate timeout on a huge indexed directory — scoped folder query + mdls backstop catch it.
            return { stdout: null, timedOut: true };
          }
          return { stdout: '0\n', timedOut: false };
        }
        if (cmd === 'mdls') {
          const first = args[0] ?? '';
          if (first.startsWith('/Users/u/Library/Application Support/cleo')) {
            return { stdout: INDEXED_MDLS, timedOut: false };
          }
          return { stdout: UNINDEXED_MDLS, timedOut: false };
        }
        return { stdout: null, timedOut: false };
      },
    );

    const report = await auditSpotlight({
      platform: 'darwin',
      home: '/Users/u',
      worktreesBase: '/Users/u/Worktrees.noindex',
      cleoHome: '/Users/u/Library/Application Support/cleo',
      legacyWorktreesRoot: '/Users/u/Library/Application Support/cleo/worktrees',
      scratchRoot: '/Users/u/Library/Caches/cleo/scratch',
      listDir: () => [],
      exists: (p) => existing.has(p),
      sampleFiles: (dir) => [`${dir}/sample.json`],
      runCommand,
      now: () => Date.parse('2026-12-21T08:00:00Z'),
    });

    expect(report.supported).toBe(true);
    expect(report.measurementMethod).toBe(SPOTLIGHT_MEASUREMENT_METHOD);
    expect(report.ok).toBe(false);
    expect(report.summary).toMatchObject({
      checked: 4,
      indexed: 2,
      clean: 2,
      timedOut: 1,
      totalIndexedEntries: 434_606,
    });
    expect(report.mdsSummary.processCount).toBe(3);
    expect(report.mdsSummary.totalCpuPercent).toBe(82.7);

    const byId = new Map(report.paths.map((p) => [p.id, p]));
    expect(byId.get('worktrees-root')).toMatchObject({
      status: 'clean',
      indexed: false,
      indexedCount: 0,
      hasNoindexSuffix: true,
      hasNeverIndexMarker: true,
      remedy: null,
    });
    expect(byId.get('cleo-home')).toMatchObject({
      status: 'indexed',
      indexed: true,
      indexedCount: 434_606,
      mdlsIndexed: 1,
    });
    expect(byId.get('legacy-worktrees')).toMatchObject({
      status: 'indexed',
      indexed: true,
      indexedCount: null,
      countTimedOut: true,
      scopedFolderCount: 47_289,
      mdlsIndexed: 1,
      hasNeverIndexMarker: true,
    });
    expect(byId.get('legacy-worktrees')?.remedy?.summary).toContain('.metadata_never_index');
    expect(byId.get('legacy-worktrees')?.remedy?.summary).toContain('47,289 indexed folders');
    expect(byId.get('legacy-worktrees')?.remedy?.summary).toContain('too large to count in 20s');
    expect(byId.get('npm-cache')).toMatchObject({ status: 'clean', indexed: false });
    expect(byId.get('cargo-home')).toMatchObject({ status: 'missing', exists: false });
  });

  it('does not double-count nested indexed directories in summary.totalIndexedEntries', async () => {
    const report = await auditSpotlight({
      platform: 'darwin',
      scope: 'cleo-roots',
      worktreesBase: '/Users/u/Worktrees.noindex',
      cleoHome: '/Users/u/Library/Application Support/cleo',
      legacyWorktreesRoot: '/Users/u/Library/Application Support/cleo/worktrees',
      exists: () => true,
      sampleFiles: () => [],
      psOutput: '',
      runCommand: async (_cmd, args) => {
        const dir = args[1] as string;
        if (dir === '/Users/u/Library/Application Support/cleo') {
          return { stdout: '434598\n', timedOut: false };
        }
        if (dir === '/Users/u/Library/Application Support/cleo/worktrees') {
          return { stdout: '419505\n', timedOut: false };
        }
        return { stdout: '0\n', timedOut: false };
      },
    });

    expect(report.summary.indexed).toBe(2);
    expect(report.summary.totalIndexedEntries).toBe(434_598);
  });

  it('catches freshly indexed files via mdls when mdfind returns 0 and reports count unknown (never 0 indexed)', async () => {
    const report = await auditSpotlight({
      platform: 'darwin',
      scope: 'cleo-roots',
      worktreesBase: '/Users/u/Worktrees.noindex',
      cleoHome: '/Users/u/Library/Application Support/cleo',
      legacyWorktreesRoot: '/Users/u/Library/Application Support/cleo/worktrees',
      exists: (p) => p === '/Users/u/Worktrees.noindex',
      sampleFiles: () => ['/Users/u/Worktrees.noindex/fresh.txt'],
      psOutput: '',
      runCommand: async (cmd) =>
        cmd === 'mdfind'
          ? { stdout: '0\n', timedOut: false }
          : { stdout: INDEXED_MDLS, timedOut: false },
    });

    expect(report.ok).toBe(false);
    expect(report.paths[0]).toMatchObject({
      id: 'worktrees-root',
      status: 'indexed',
      indexed: true,
      indexedCount: null,
      mdlsIndexed: 1,
    });
    expect(report.paths[0]?.remedy?.summary).toContain('indexed, count unknown');
    expect(report.paths[0]?.remedy?.summary).not.toContain('0 indexed');
  });

  it('reports unknown with no remedy and ok: false when mdfind errors without mdls hits', async () => {
    const report = await auditSpotlight({
      platform: 'darwin',
      scope: 'cleo-roots',
      worktreesBase: '/Users/u/Worktrees.noindex',
      cleoHome: '/Users/u/Library/Application Support/cleo',
      legacyWorktreesRoot: '/Users/u/Library/Application Support/cleo/worktrees',
      exists: (p) => p === '/Users/u/Worktrees.noindex',
      sampleFiles: () => ['/Users/u/Worktrees.noindex/a.ts'],
      psOutput: '',
      runCommand: async (cmd) =>
        cmd === 'mdfind'
          ? { stdout: null, timedOut: false }
          : { stdout: UNINDEXED_MDLS, timedOut: false },
    });

    expect(report.ok).toBe(false);
    expect(report.summary).toMatchObject({ checked: 1, indexed: 0, clean: 0, unknown: 1 });
    expect(report.paths[0]).toMatchObject({
      id: 'worktrees-root',
      status: 'unknown',
      indexed: false,
      indexedCount: null,
      countTimedOut: false,
      remedy: null,
    });
  });

  it('reports explicit "too large to count in Ns" when both full and scoped mdfind queries time out', async () => {
    const report = await auditSpotlight({
      platform: 'darwin',
      scope: 'cleo-roots',
      timeoutMs: 2_000,
      worktreesBase: '/Users/u/Worktrees.noindex',
      cleoHome: '/Users/u/Library/Application Support/cleo',
      legacyWorktreesRoot: '/Users/u/Library/Application Support/cleo/worktrees',
      exists: (p) => p === '/Users/u/Library/Application Support/cleo/worktrees',
      sampleFiles: () => ['/Users/u/Library/Application Support/cleo/worktrees/a.json'],
      psOutput: '',
      runCommand: async (cmd) =>
        cmd === 'mdfind'
          ? { stdout: null, timedOut: true }
          : { stdout: INDEXED_MDLS, timedOut: false },
    });

    const entry = report.paths.find((p) => p.id === 'legacy-worktrees');
    expect(entry).toMatchObject({
      status: 'indexed',
      indexed: true,
      indexedCount: null,
      countTimedOut: true,
      countTimeoutMs: 2_000,
      scopedFolderCount: null,
    });
    expect(entry?.remedy?.summary).toContain('too large to count in 2s');
    expect(formatSpotlightCountSummary(entry as NonNullable<typeof entry>)).toBe(
      'too large to count in 2s (1/1 mdls samples indexed)',
    );
  });
});

describe('checkSpotlightWorktreeRoots', () => {
  it('warns with measured count, mds usage, and exact remedy when a CLEO root is indexed', async () => {
    const check = await checkSpotlightWorktreeRoots({
      platform: 'darwin',
      worktreesBase: '/Users/u/Worktrees.noindex',
      cleoHome: '/Users/u/Library/Application Support/cleo',
      legacyWorktreesRoot: '/Users/u/Library/Application Support/cleo/worktrees',
      exists: (p) => p === '/Users/u/Worktrees.noindex',
      sampleFiles: () => ['/Users/u/Worktrees.noindex/a.ts'],
      psOutput: COMPACT_PS,
      runCommand: async (cmd) =>
        cmd === 'mdfind'
          ? { stdout: '1890261\n', timedOut: false }
          : { stdout: INDEXED_MDLS, timedOut: false },
    });

    expect(check.id).toBe('spotlight_worktree_indexing');
    expect(check.status).toBe('warning');
    expect(check.message).toContain('1,890,261 indexed entries');
    expect(check.message).toContain('82.7% CPU');
    expect(check.fix).toContain('Search Privacy');
    expect(check.fix).toContain('sudo mdutil -E /');
  });

  it('reports indexed, count unknown (never 0 indexed) when mdls hits while mdfind returns 0', async () => {
    const check = await checkSpotlightWorktreeRoots({
      platform: 'darwin',
      worktreesBase: '/Users/u/Worktrees.noindex',
      cleoHome: '/Users/u/Library/Application Support/cleo',
      legacyWorktreesRoot: '/Users/u/Library/Application Support/cleo/worktrees',
      exists: (p) => p === '/Users/u/Worktrees.noindex',
      sampleFiles: () => ['/Users/u/Worktrees.noindex/a.ts'],
      psOutput: COMPACT_PS,
      runCommand: async (cmd) =>
        cmd === 'mdfind'
          ? { stdout: '0\n', timedOut: false }
          : { stdout: INDEXED_MDLS, timedOut: false },
    });

    expect(check.status).toBe('warning');
    expect(check.message).toContain('indexed, count unknown');
    expect(check.message).not.toContain('0 indexed');
  });

  it('reports scoped folder count + explicit timeout when legacy worktrees times out at 2s', async () => {
    const check = await checkSpotlightWorktreeRoots({
      platform: 'darwin',
      worktreesBase: '/Users/u/Worktrees.noindex',
      cleoHome: '/Users/u/Library/Application Support/cleo',
      legacyWorktreesRoot: '/Users/u/Library/Application Support/cleo/worktrees',
      exists: (p) => p === '/Users/u/Library/Application Support/cleo/worktrees',
      sampleFiles: () => ['/Users/u/Library/Application Support/cleo/worktrees/a.json'],
      psOutput: COMPACT_PS,
      runCommand: async (cmd, args) => {
        if (cmd === 'mdfind' && args[3] === SPOTLIGHT_SCOPED_FOLDER_QUERY) {
          return { stdout: '47289\n', timedOut: false };
        }
        if (cmd === 'mdfind') return { stdout: null, timedOut: true };
        return { stdout: INDEXED_MDLS, timedOut: false };
      },
    });

    expect(check.status).toBe('warning');
    expect(check.message).toContain('at least 47,289 indexed folders');
    expect(check.message).toContain('too large to count in 2s');
  });

  it('passes on non-macOS with supported: false', async () => {
    const check = await checkSpotlightWorktreeRoots({ platform: 'linux' });
    expect(check.status).toBe('passed');
    expect(check.details['supported']).toBe(false);
  });
});
