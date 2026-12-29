/**
 * Tests for `cleo gc --report` (T15067): the pure report on a fixture
 * machine state, and the bounded temp-dir scan on real directories.
 *
 * @task T15067
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionEndStaleResult } from '@cleocode/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import type { SystemHealthReport } from '../../doctor/system-health.js';
import type { CensusRecord } from '../../hygiene/census.js';
import {
  buildGcReport,
  cachedSizeReader,
  collectGcReport,
  type GcMachineState,
  scanTempRoots,
  taskOfCwd,
} from '../report.js';
import type { ScratchEntry } from '../scratch.js';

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
      evidence: { server: 'playwright-mcp', processes: 34, outsideSessionsRssMib: 100 },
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
        {
          name: 'cleo-vitest-fork-abc123',
          bytes: 100,
          partial: false,
          sizeAgeSec: 0,
          mtimeMs: NOW - 7_200_000,
        },
        {
          name: 'cleo-vitest-fork-def456',
          bytes: 50,
          partial: true,
          sizeAgeSec: 0,
          mtimeMs: NOW - 3_600_000,
        },
      ],
    },
    {
      root: '/var/t',
      scannedByGcTemp: true,
      entries: [
        { name: 'cleo-unpack-xyz789', bytes: 10, partial: false, sizeAgeSec: 0, mtimeMs: NOW },
      ],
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

  it('counts each pid once in the RAM total: only MCP RSS outside session trees is added', () => {
    // Sessions 4096 + 1024 MiB already hold their MCP servers; 100 MiB run outside any session.
    expect(report.ram.totalBytes).toBe((4096 + 1024 + 100) * 1024 ** 2);
    // The fan-out item still shows the server's whole footprint.
    expect(byId('mcp-fanout:playwright-mcp')?.bytes).toBe(1.2 * GIB);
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

describe('agent scratch folders (T16368)', () => {
  const folder: ScratchEntry = {
    path: '/pads/42/scratchpad/helper',
    session: '42',
    helper: 'helper',
    duBytes: 100 * GIB,
    freesNow: 2 * GIB,
    sharedHere: 30 * GIB,
    heldElsewhere: 4 * GIB,
    files: 9,
    newestMs: NOW - 3_600_000,
    partial: false,
    unreadable: 0,
    checkouts: 2,
    stores: { count: 3, names: ['cleo.db'], bytes: 90 * GIB },
    keyFiles: { count: 1, names: ['home/nexus-vault.json'] },
    state: 'unknown',
    reason: 'no open file; its maker is not recorded',
    unsaved: { count: 1, unchecked: 1, list: [] },
  };
  const { freesNow, sharedHere, heldElsewhere, duBytes } = folder;
  const scratch = {
    folders: [folder],
    total: { freesNow, sharedHere, heldElsewhere, duBytes },
    snapshots: ['com.apple.TimeMachine.2026-12-28-010233.local'],
    partial: false,
    notReached: 0,
  };
  const itemOf = (s: GcMachineState) =>
    buildGcReport(s).disk.items.find((i) => i.id === `scratch:${folder.path}`);

  it('counts only what deleting frees now and keeps the other sizes apart', () => {
    const item = itemOf({ ...fixture, scratch });
    expect(item).toMatchObject({ bytes: 2 * GIB, needsOwnerChoice: true, remedy: { apply: null } });
    for (const part of [
      'frees now 2.0 GiB',
      'shared between copies here 30.0 GiB',
      'held by a local snapshot (com.apple.TimeMachine.2026-12-28-010233.local) or by a file elsewhere 4.0 GiB',
      '100.0 GiB by du',
      'unknown: no open file',
      'contains 1 key or login files: home/nexus-vault.json',
      '1 with work found nowhere else, 1 not checked',
    ])
      expect(item?.detail).toContain(part);
    expect(buildGcReport({ ...fixture, scratch }).disk.totalBytes).toBe(
      buildGcReport(fixture).disk.totalBytes + 2 * GIB,
    );
  });

  it('says unknown when the system cannot tell what frees', () => {
    const item = itemOf({
      ...fixture,
      scratch: { ...scratch, folders: [{ ...folder, freesNow: null }] },
    });
    expect(item?.bytes).toBeNull();
    expect(item?.detail).toContain('unknown on this system');
  });

  it('says when the snapshots could not be read', () => {
    const item = itemOf({ ...fixture, scratch: { ...scratch, snapshots: null } });
    expect(item?.detail).toContain('the snapshots could not be read');
  });

  it('says how to allow more time when it ran out', () => {
    const report = buildGcReport({
      ...fixture,
      scratch: { ...scratch, partial: true, notReached: 4 },
    });
    expect(report.coverage).toContainEqual(
      expect.objectContaining({
        source: 'agent scratch',
        status: 'partial',
        reason: expect.stringContaining('4 folders were not reached'),
      }),
    );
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

  it('lists cleo-* directories only, measured through the size reader', () => {
    dir = mkdtempSync(join(tmpdir(), 'gc-report-'));
    mkdirSync(join(dir, 'cleo-test-a1b2c3'));
    writeFileSync(join(dir, 'cleo-test-a1b2c3', 'f'), 'x'.repeat(10));
    mkdirSync(join(dir, 'other-dir'));
    writeFileSync(join(dir, 'cleo-file'), 'x');
    const measured: string[] = [];
    const [root] = scanTempRoots([dir, dir], Date.now() + 60_000, (p) => {
      measured.push(p);
      return { bytes: 10, partial: false, ageSec: 0 };
    });
    expect(root?.entries.map((e) => e.name)).toEqual(['cleo-test-a1b2c3']);
    expect(root?.entries[0]).toMatchObject({ bytes: 10, partial: false, sizeAgeSec: 0 });
    expect(measured).toHaveLength(1);
  });
});

describe('cachedSizeReader', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reuses a size while the mtime is unchanged and the TTL holds, and reports its age', () => {
    dir = mkdtempSync(join(tmpdir(), 'gc-cache-'));
    const target = join(dir, 'tree');
    mkdirSync(target);
    const cachePath = join(dir, 'cache', 'sizes.json');
    let walks = 0;
    const walk = () => {
      walks++;
      return 42;
    };
    const t0 = Date.now();
    const first = cachedSizeReader(cachePath, walk, t0);
    expect(first.read(target, t0 + 60_000)).toEqual({ bytes: 42, partial: false, ageSec: 0 });
    first.save();

    const later = cachedSizeReader(cachePath, walk, t0 + 30_000);
    expect(later.read(target, t0 + 90_000)).toEqual({ bytes: 42, partial: false, ageSec: 30 });
    expect(walks).toBe(1);

    // Past the TTL, or after the directory changed, it walks again.
    const expired = cachedSizeReader(cachePath, walk, t0 + 11 * 60_000);
    expect(expired.read(target, Date.now() + 60_000).ageSec).toBe(0);
    mkdirSync(join(target, 'new'));
    const changed = cachedSizeReader(cachePath, walk, t0 + 30_000);
    expect(changed.read(target, Date.now() + 60_000).ageSec).toBe(0);
    expect(walks).toBe(3);
  });

  it('never caches a walk the deadline cut short', () => {
    dir = mkdtempSync(join(tmpdir(), 'gc-cache-'));
    const cachePath = join(dir, 'sizes.json');
    const reader = cachedSizeReader(cachePath, () => 7, Date.now());
    expect(reader.read(dir, Date.now() - 1)).toEqual({ bytes: 0, partial: true, ageSec: 0 });
    reader.save();
    expect(existsSync(cachePath)).toBe(false);
  });
});

/** Every file and directory under `root` with its size, mtime and content. */
function snapshot(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (p: string): void => {
    const st = statSync(p);
    out.set(p, `${st.size}:${st.mtimeMs}:${st.isFile() ? readFileSync(p, 'utf-8') : 'dir'}`);
    if (st.isDirectory()) for (const n of readdirSync(p)) walk(join(p, n));
  };
  walk(root);
  return out;
}

describe('collectGcReport end to end on a fixture machine', () => {
  let base: string;
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it('reports the fixture, changes no file under its roots, and serves the second call from cache', async () => {
    base = mkdtempSync(join(tmpdir(), 'gc-e2e-'));
    const tmpRoot = join(base, 'tmp');
    const transcripts = join(base, 'claude-projects');
    const censusDir = join(base, 'census');
    const worktrees = join(base, 'worktrees');
    mkdirSync(join(tmpRoot, 'cleo-vitest-fork-aaa111'), { recursive: true });
    writeFileSync(join(tmpRoot, 'cleo-vitest-fork-aaa111', 'f'), 'x'.repeat(100));
    mkdirSync(join(tmpRoot, 'unrelated'), { recursive: true });
    mkdirSync(join(transcripts, 'proj'), { recursive: true });
    writeFileSync(join(transcripts, 'proj', 's.jsonl'), 'y'.repeat(50));
    mkdirSync(censusDir, { recursive: true });
    writeFileSync(join(censusDir, 'latest.json'), JSON.stringify(census));
    mkdirSync(join(worktrees, 'h1', 'T2'), { recursive: true });
    const pad = join(base, 's', '1', 'scratchpad');
    mkdirSync(join(pad, 'helper'), { recursive: true });
    const before = snapshot(base);

    const opts = {
      projectRoot: null,
      scratchPads: [pad],
      tempRoots: [tmpRoot],
      transcriptsDir: transcripts,
      censusDir,
      worktreesRoot: worktrees,
      sizeCachePath: join(mkdtempSync(join(tmpdir(), 'gc-e2e-cache-')), 'sizes.json'),
      readSystem: async () => system,
    };
    const report = await collectGcReport(opts);
    expect(snapshot(base)).toEqual(before);

    const fork = report.disk.items.find((i) => i.id.endsWith('cleo-vitest-fork-'));
    expect(fork).toMatchObject({ count: 1, partial: false, sizeAgeSec: 0 });
    expect(fork?.bytes).toBeGreaterThanOrEqual(100);
    const tx = report.disk.items.find((i) => i.id === 'cache:transcripts');
    expect(tx?.bytes).toBeGreaterThanOrEqual(50);
    expect(report.disk.items.some((i) => i.id === 'worktrees:h1')).toBe(true);
    expect(report.ram.items.some((i) => i.id === 'session:101')).toBe(true);
    expect(report.coverage).toContainEqual(
      expect.objectContaining({ section: 'stale', status: 'skipped' }),
    );

    await new Promise((r) => setTimeout(r, 1100));
    const again = await collectGcReport(opts);
    expect(again.disk.items.find((i) => i.id === 'cache:transcripts')?.sizeAgeSec).toBeGreaterThan(
      0,
    );
    expect(snapshot(base)).toEqual(before);
    rmSync(join(opts.sizeCachePath, '..'), { recursive: true, force: true });
  });
});
