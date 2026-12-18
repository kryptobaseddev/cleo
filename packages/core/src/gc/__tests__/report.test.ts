/**
 * Tests for `cleo gc --report` (T15067): the pure report on a fixture
 * machine state, and the bounded temp-dir scan on real directories.
 *
 * @task T15067
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionEndStaleResult } from '@cleocode/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import type { SystemHealthReport } from '../../doctor/system-health.js';
import type { CensusRecord } from '../../hygiene/census.js';
import { buildGcReport, type GcMachineState, scanTempRoots, taskOfCwd } from '../report.js';

const NOW = Date.parse('2026-12-18T06:00:00.000Z');
const GIB = 1024 ** 3;
const ROOT = '/wt';

const census: CensusRecord = {
  schemaVersion: 2,
  mode: 'report',
  startedAt: '2026-12-18T05:00:00.000Z',
  finishedAt: '2026-12-18T05:01:00.000Z',
  machineRoot: ROOT,
  applyProjects: [],
  counts: { active: 1, redundant: 1, keep: 1, unknown: 0 },
  apparentBytes: 9 * GIB,
  reclaimedApparentBytes: 0,
  dfFreeBefore: null,
  dfFreeAfter: null,
  dfDelta: null,
  kept: [],
  rows: [
    row('T1', 'active', 'active', GIB),
    row('T2', 'done', 'redundant', 3 * GIB),
    row('T3', 'cancelled', 'keep', 5 * GIB, 'dirty'),
  ],
  partial: false,
  projects: [
    {
      project: '/p/app',
      projectHash: 'h1',
      worktrees: 3,
      apparentBytes: 9 * GIB,
      mergedLocalBranches: 0,
      mergedRemoteBranches: 0,
      orphan: false,
      storeRead: 'read',
    },
    {
      project: null,
      projectHash: 'h9',
      worktrees: 2,
      apparentBytes: GIB,
      mergedLocalBranches: null,
      mergedRemoteBranches: null,
      orphan: true,
      storeRead: 'none',
    },
  ],
  orphanFolders: [],
  pnpmStore: { path: '/store', apparentBytes: 2 * GIB },
};

function row(
  taskId: string,
  taskStatus: string,
  category: 'active' | 'redundant' | 'keep',
  apparentBytes: number,
  keepReason?: string,
): CensusRecord['rows'][number] {
  return {
    project: '/p/app',
    projectHash: 'h1',
    path: `${ROOT}/h1/${taskId}`,
    taskId,
    category,
    ...(keepReason ? { keepReason } : {}),
    apparentBytes,
    taskStatus,
    createdAt: null,
    gitLocked: false,
    taskLocked: false,
    dirtyFiles: 0,
    nodeModules: 'absent',
    nodeModulesBytes: 0,
  };
}

const system: SystemHealthReport = {
  platform: 'darwin',
  sampledAt: '2026-12-18T06:00:00.000Z',
  summary: { critical: 0, warning: 1, info: 0 },
  findings: [
    {
      id: 'mcp-fanout:playwright-mcp',
      category: 'mcp-fanout',
      severity: 'warning',
      title: '34 copies of MCP server playwright-mcp',
      evidence: { server: 'playwright-mcp', processes: 34 },
      impactBytes: 1.2 * GIB,
      remedy: { command: 'claude mcp remove playwright-mcp --scope user', description: 'scope it' },
      needsOwnerChoice: true,
    },
  ],
  coverage: [],
  sessions: [
    session(101, `${ROOT}/h1/T2/packages`, true, 4096),
    session(102, '/p/app', false, 1024),
  ],
};

function session(pid: number, cwd: string, quiet: boolean, rssMib: number) {
  return {
    pid,
    harness: 'claude',
    project: '/p/app',
    cwd,
    elapsedSec: 7200,
    rssMib,
    signals: { ttySilentSec: 3600, cpuDeltaSec: 0, activeChildren: 0, lastWriteSec: 3600 },
    quiet,
  };
}

const staleSessions: SessionEndStaleResult = {
  stale: '24h',
  ended: ['ses_a', 'ses_b'],
  excluded: [{ sessionId: 'ses_c', reason: 'live-claim' }],
  recent: 4,
  locksReleased: [],
  backupRequested: false,
  dryRun: true,
};

const fixture: GcMachineState = {
  now: NOW,
  budgetMs: 20_000,
  worktreesRoot: ROOT,
  census,
  tempRoots: [
    {
      root: '/tmp',
      scannedByGcTemp: false,
      entries: [
        { name: 'cleo-vitest-fork-abc123', bytes: 100, partial: false, mtimeMs: NOW - 7_200_000 },
        { name: 'cleo-vitest-fork-def456', bytes: 50, partial: true, mtimeMs: NOW - 3_600_000 },
      ],
    },
    {
      root: '/var/t',
      scannedByGcTemp: true,
      entries: [{ name: 'cleo-unpack-xyz789', bytes: 10, partial: false, mtimeMs: NOW }],
    },
  ],
  caches: [],
  system,
  staleSessions,
  staleAge: '24h',
  skipped: [],
};

describe('buildGcReport on a fixture machine state', () => {
  const report = buildGcReport(fixture);
  const all = [...report.disk.items, ...report.ram.items, ...report.stale.items];
  const byId = (id: string) => all.find((i) => i.id === id);

  it('is read-only and has disk, RAM and stale sections with sizes and owners', () => {
    expect(report.readOnly).toBe(true);
    expect(byId('worktrees:h1')).toMatchObject({ owner: '/p/app', bytes: 9 * GIB, count: 3 });
    expect(byId('worktrees:h9')?.owner).toContain('unregistered');
    expect(byId('cache:pnpm-store')?.bytes).toBe(2 * GIB);
    expect(byId('session:101')).toMatchObject({ bytes: 4096 * 1024 ** 2 });
    expect(byId('mcp-fanout:playwright-mcp')).toMatchObject({ count: 34, bytes: 1.2 * GIB });
    expect(byId('stale-sessions')?.count).toBe(2);
    expect(report.disk.items[0]?.id).toBe('worktrees:h1');
    expect(report.disk.totalBytes).toBe(9 * GIB + GIB + 2 * GIB + 160);
  });

  it('names a dry-run command for every item, and an apply command only when it is safe', () => {
    for (const item of all) expect(item.remedy.dryRun).toMatch(/\S/);
    expect(byId('stale-sessions')?.remedy).toMatchObject({
      dryRun: 'cleo session end --stale 24h --dry-run',
      apply: 'cleo session end --stale 24h --apply',
    });
    expect(byId('worktrees:h9')?.remedy.apply).toBeNull();
    expect(byId('tmp:/var/t/cleo-unpack-')?.remedy).toMatchObject({
      dryRun: 'cleo gc temp --dry-run',
      apply: 'cleo gc temp',
    });
  });

  it('groups temp dirs by prefix and flags an unregistered prefix with no CLEO remedy', () => {
    const fork = byId('tmp:/tmp/cleo-vitest-fork-');
    expect(fork).toMatchObject({ count: 2, bytes: 150, partial: true, needsOwnerChoice: true });
    expect(fork?.remedy.apply).toBeNull();
    expect(fork?.remedy.note).toContain('CLEO_TEMP_PREFIXES');
  });

  it('attributes agent sessions to tasks and asks before stopping a quiet one', () => {
    expect(byId('session:101')?.owner).toContain('task T2');
    expect(byId('session:101')).toMatchObject({ needsOwnerChoice: true });
    expect(byId('session:101')?.remedy.apply).toBe('kill -TERM 101');
    expect(byId('session:102')?.remedy.apply).toBeNull();
  });

  it('reports done-task worktrees, removable only when proven redundant', () => {
    expect(byId(`done-worktree:${ROOT}/h1/T1`)).toBeUndefined();
    expect(byId(`done-worktree:${ROOT}/h1/T2`)?.remedy.apply).toBe(
      'cleo worktree prune --orphaned --yes',
    );
    const kept = byId(`done-worktree:${ROOT}/h1/T3`);
    expect(kept?.remedy.apply).toBeNull();
    expect(kept?.detail).toContain('dirty');
  });

  it('marks sources it could not read instead of reporting them empty', () => {
    const bare = buildGcReport({
      ...fixture,
      census: null,
      system: null,
      staleSessions: null,
      skipped: [{ section: 'ram', source: 'cleo doctor system', status: 'skipped', reason: 'x' }],
    });
    expect(bare.ram.items).toEqual([]);
    expect(bare.coverage).toContainEqual(
      expect.objectContaining({ section: 'ram', status: 'skipped' }),
    );
    expect(bare.coverage.some((c) => c.source === 'worktree census')).toBe(false);
  });
});

describe('taskOfCwd', () => {
  it('reads the task segment of a worktree path only', () => {
    expect(taskOfCwd('/wt/h1/T7/src', '/wt')).toBe('T7');
    expect(taskOfCwd('/elsewhere/T7', '/wt')).toBeNull();
    expect(taskOfCwd(null, '/wt')).toBeNull();
  });
});

describe('scanTempRoots', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('lists cleo-* directories only, sized until the deadline', () => {
    dir = mkdtempSync(join(tmpdir(), 'gc-report-'));
    mkdirSync(join(dir, 'cleo-test-a1b2c3'));
    writeFileSync(join(dir, 'cleo-test-a1b2c3', 'f'), 'x'.repeat(10));
    mkdirSync(join(dir, 'other-dir'));
    writeFileSync(join(dir, 'cleo-file'), 'x');
    const measured: string[] = [];
    const [root] = scanTempRoots([dir, dir], Date.now() + 60_000, (p) => {
      measured.push(p);
      return 10;
    });
    expect(root?.entries.map((e) => e.name)).toEqual(['cleo-test-a1b2c3']);
    expect(root?.entries[0]).toMatchObject({ bytes: 10, partial: false });
    expect(measured).toHaveLength(1);
  });

  it('stops measuring past the deadline and marks the entry partial', () => {
    dir = mkdtempSync(join(tmpdir(), 'gc-report-'));
    mkdirSync(join(dir, 'cleo-test-zzz999'));
    const [root] = scanTempRoots([dir], Date.now() - 1, () => 99);
    expect(root?.entries[0]).toMatchObject({ bytes: 0, partial: true });
  });
});
