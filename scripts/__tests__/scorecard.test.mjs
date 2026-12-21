/**
 * Unit, isolation, comparator, spawn-tracer and CI-wiring tests for the
 * system-wide CLEO performance scorecard (T15341).
 *
 * @task T15341
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { FORK_HEAP_MB } from '../../vitest.memory-safe.ts';
import {
  buildWorkloadCatalog,
  CHILD_PROCESS_SHIM_SOURCE,
  collectHardwareInfo,
  compareScorecards,
  countO200kTokens,
  formatBaselineCitation,
  formatComparisonMarkdown,
  formatScorecardMarkdown,
  geometricMean,
  parseSpawnLog,
  SCORECARD_SCHEMA_VERSION,
  SPAWN_TRACER_SOURCE,
  WORKLOAD_SET_VERSION,
} from '../bench/scorecard.mjs';
import {
  generateSyntheticDataset,
  hashSnapshotFixture,
  SYNTHETIC_FIXTURE_SPEC,
} from '../bench/scorecard-fixture.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCORECARD_SCRIPT = join(REPO_ROOT, 'scripts/bench/scorecard.mjs');
const WORKFLOW_FILE = join(REPO_ROOT, '.github/workflows/perf-scorecard.yml');

const cleanup = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

/** Build a valid synthetic scorecard fixture for comparator tests. */
function makeScorecard(overrides = {}) {
  const workloads = overrides.workloads ?? {
    'bare:version': {
      id: 'bare:version',
      mode: 'bare',
      command: 'cleo --version',
      iterations: 5,
      wallMs: { p50: 100, p95: 120, samples: [100, 100, 100, 110, 120] },
      spawns: { total: 1, outer: 1, child: 0, commands: {} },
      bytes: 400,
      o200kTokens: 100,
    },
    'bare:show': {
      id: 'bare:show',
      mode: 'bare',
      command: 'cleo show T003',
      iterations: 5,
      wallMs: { p50: 400, p95: 480, samples: [380, 400, 400, 440, 480] },
      spawns: { total: 2, outer: 1, child: 1, commands: { git: 1 } },
      bytes: 2000,
      o200kTokens: 500,
    },
    'warm:show': {
      id: 'warm:show',
      mode: 'warm',
      command: 'cleo show T003 (warm)',
      iterations: 5,
      wallMs: { p50: 20, p95: 24, samples: [18, 20, 20, 22, 24] },
      spawns: { total: 1, outer: 1, child: 0, commands: {} },
      bytes: 2000,
      o200kTokens: 500,
    },
    'mcp:session-board': {
      id: 'mcp:session-board',
      mode: 'mcp',
      command: 'mcp tools/call cleo_session_board',
      iterations: 5,
      wallMs: { p50: 80, p95: 100, samples: [70, 80, 80, 90, 100] },
      spawns: { total: 4, outer: 0, child: 4, commands: { git: 4 } },
      bytes: 40000,
      o200kTokens: 10000,
    },
  };
  const hw = collectHardwareInfo({
    platform: 'linux',
    arch: 'x64',
    cpuModel: 'AMD EPYC 7763 64-Core Processor',
    cpuCores: 4,
    totalMemoryBytes: 16 * 1024 ** 3,
    runner: 'Linux-X64-ubuntu24',
    ...overrides.hardware,
  });
  const base = {
    schemaVersion: overrides.schemaVersion ?? SCORECARD_SCHEMA_VERSION,
    workloadSetVersion: overrides.workloadSetVersion ?? WORKLOAD_SET_VERSION,
    timestamp: overrides.timestamp ?? '2026-12-21T00:00:00.000Z',
    build: {
      cleoVersion: '2026.12.14',
      gitSha: '1111111111111111111111111111111111111111',
      gitBranch: 'main',
      gitDirty: false,
      cliLabel: 'packages/cleo',
      warmClientMode: 'native',
      ...overrides.build,
    },
    runtime: {
      nodeVersion: 'v24.16.0',
      v8Version: '13.6',
      platform: hw.platform,
      arch: hw.arch,
      heapCapMb: 1536,
    },
    hardware: hw,
    fixture: {
      kind: 'synthetic',
      specVersion: '1.0.0',
      hash: 'a'.repeat(64),
      counts: { tasks: 400 },
      targets: { taskId: 'T003' },
      ...overrides.fixture,
    },
    config: { runs: 5, warmupRuns: 2, memorySafeHeapMb: 1536 },
    summary: {
      workloadCount: Object.keys(workloads).length,
      nodeFloorMs: { p50: 30, p95: 35 },
      totalP50Ms: 600,
      totalP95Ms: 724,
      geometricMeanP50Ms: 89.44,
      geometricMeanP95Ms: 108.4,
      totalSpawns: 8,
      totalBytes: 44400,
      totalO200kTokens: 11100,
    },
    workloads,
  };
  base.citation = formatBaselineCitation(base);
  return base;
}

describe('scorecard pinned synthetic fixture (AC1)', () => {
  it('generates a deterministic dataset with a pinned SHA-256 hash', () => {
    const a = generateSyntheticDataset();
    const b = generateSyntheticDataset();
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hash).toBe(b.hash);
    expect(a.tasks).toHaveLength(SYNTHETIC_FIXTURE_SPEC.counts.tasks);
    expect(a.epics).toHaveLength(SYNTHETIC_FIXTURE_SPEC.counts.epics);
    expect(a.observations).toHaveLength(SYNTHETIC_FIXTURE_SPEC.counts.observations);
    expect(a.decisions).toHaveLength(SYNTHETIC_FIXTURE_SPEC.counts.decisions);
    expect(a.patterns).toHaveLength(SYNTHETIC_FIXTURE_SPEC.counts.patterns);
    expect(a.docs).toHaveLength(SYNTHETIC_FIXTURE_SPEC.counts.docs);
    expect(a.sessions).toHaveLength(SYNTHETIC_FIXTURE_SPEC.counts.historicalSessions);

    // Changing any spec parameter changes the fixture hash.
    const modified = generateSyntheticDataset({
      ...SYNTHETIC_FIXTURE_SPEC,
      seed: SYNTHETIC_FIXTURE_SPEC.seed + 1,
    });
    expect(modified.hash).not.toBe(a.hash);
  });

  it('produces an acyclic dependency graph and valid workload targets', () => {
    const ds = generateSyntheticDataset();
    const adj = new Map();
    for (const dep of ds.dependencies) {
      expect(dep.taskId).not.toBe(dep.dependsOn);
      if (!adj.has(dep.taskId)) adj.set(dep.taskId, []);
      adj.get(dep.taskId).push(dep.dependsOn);
    }
    const state = new Map(); // 0=unvisited, 1=visiting, 2=done
    const dfs = (node) => {
      if (state.get(node) === 1) throw new Error(`cycle at ${node}`);
      if (state.get(node) === 2) return;
      state.set(node, 1);
      for (const next of adj.get(node) ?? []) dfs(next);
      state.set(node, 2);
    };
    for (const node of adj.keys()) dfs(node);

    expect(ds.sagas.some((s) => s.id === ds.targets.sagaId)).toBe(true);
    expect(ds.epics.some((e) => e.id === ds.targets.epicId)).toBe(true);
    expect(ds.tasks.some((t) => t.id === ds.targets.taskId)).toBe(true);
    expect(ds.docs.some((d) => d.slug === ds.targets.docSlug)).toBe(true);
    expect(
      ds.tasks.filter((t) => t.title.includes(ds.targets.findQuery)).length,
    ).toBeGreaterThanOrEqual(20);
    expect(
      ds.observations.filter((o) => o.title.includes(ds.targets.memoryQuery)).length,
    ).toBeGreaterThanOrEqual(15);
  });

  it('pins snapshot directories by deterministic content hash', () => {
    const dir = tempDir('sc-snap-');
    mkdirSync(join(dir, 'global'));
    writeFileSync(join(dir, 'cleo.db.snapshot-1'), 'project-bytes');
    writeFileSync(join(dir, 'global', 'cleo.db.snapshot-1'), 'global-bytes');
    const targets = { taskId: 'T1', docSlug: 'd1' };
    const h1 = hashSnapshotFixture(dir, targets);
    const h2 = hashSnapshotFixture(dir, targets);
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(join(dir, 'cleo.db.snapshot-1'), 'project-bytes-v2');
    expect(hashSnapshotFixture(dir, targets)).not.toBe(h1);
  });
});

describe('scorecard workload catalog, tokens, and spawn tracing (AC1)', () => {
  it('covers every required bare, warm and MCP workload', () => {
    const catalog = buildWorkloadCatalog(SYNTHETIC_FIXTURE_SPEC.targets, 'cursor-page-2');
    const ids = catalog.map((w) => w.id);
    for (const required of [
      'bare:version',
      'bare:show',
      'bare:find',
      'bare:list',
      'bare:current',
      'bare:next',
      'bare:resume-default',
      'bare:resume-paged',
      'bare:briefing',
      'bare:memory-find',
      'bare:docs-fetch',
      'bare:verify-plan',
      'bare:orchestrate-status',
      'warm:version',
      'warm:show',
      'warm:find',
      'warm:list',
      'warm:current',
      'warm:next',
      'mcp:session-board',
    ]) {
      expect(ids, `missing workload ${required}`).toContain(required);
    }
  });

  it('counts exact o200k_base tokens and computes geometric means accurately', () => {
    expect(countO200kTokens('')).toBe(0);
    expect(countO200kTokens('{"success":true,"data":{"id":"T003"}}')).toBeGreaterThan(5);
    expect(geometricMean([2, 8])).toBeCloseTo(4, 6);
    expect(geometricMean([1, 4, 16])).toBeCloseTo(4, 6);
    expect(geometricMean([])).toBe(0);
  });

  it('counts child_process spawns via SPAWN_TRACER_SOURCE without altering behavior', () => {
    const dir = tempDir('sc-spawn-');
    const tracer = join(dir, 'tracer.mjs');
    const shim = join(dir, 'cp-shim.mjs');
    const log = join(dir, 'spawns.jsonl');
    const prog = join(dir, 'prog.mjs');
    writeFileSync(tracer, SPAWN_TRACER_SOURCE, 'utf8');
    writeFileSync(shim, CHILD_PROCESS_SHIM_SOURCE, 'utf8');
    writeFileSync(
      prog,
      `import { spawnSync, execFileSync } from 'node:child_process';
spawnSync(process.execPath, ['-e', '0']);
execFileSync(process.execPath, ['-e', '0']);
`,
      'utf8',
    );
    const run = spawnSync(process.execPath, ['--import', pathToFileURL(tracer).href, prog], {
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        CLEO_SCORECARD_SPAWN_LOG: log,
        CLEO_SCORECARD_CP_SHIM: pathToFileURL(shim).href,
      },
    });
    expect(run.status, run.stderr).toBe(0);
    const parsed = parseSpawnLog(log);
    expect(parsed.child).toBe(2);
    expect(Object.values(parsed.commands).reduce((a, b) => a + b, 0)).toBe(2);
  });
});

describe('scorecard compare mode and strict comparability guards (AC2)', () => {
  it('computes per-workload ratios and geometric-mean speed ratio accurately', () => {
    const before = makeScorecard();
    // Make two workloads 2x faster and two workloads 8x faster -> geomean = sqrt(2 * 8) = 4.000x.
    const afterWorkloads = structuredClone(before.workloads);
    afterWorkloads['bare:version'].wallMs = { p50: 50, p95: 60, samples: [50] }; // 2x
    afterWorkloads['bare:show'].wallMs = { p50: 50, p95: 60, samples: [50] }; // 8x
    afterWorkloads['bare:show'].spawns.total = 1; // -1 spawn
    afterWorkloads['bare:show'].o200kTokens = 250; // 2x fewer tokens
    afterWorkloads['warm:show'].wallMs = { p50: 10, p95: 12, samples: [10] }; // 2x
    afterWorkloads['mcp:session-board'].wallMs = { p50: 10, p95: 12.5, samples: [10] }; // 8x
    afterWorkloads['mcp:session-board'].spawns.total = 1; // -3 spawns

    const after = makeScorecard({
      build: { gitSha: '2222222222222222222222222222222222222222' },
      workloads: afterWorkloads,
    });

    const cmp = compareScorecards(before, after);
    expect(cmp.comparable).toBe(true);
    expect(cmp.mismatches).toEqual([]);
    expect(cmp.overall.geometricMeanSpeedupP50).toBe(4);
    expect(cmp.overall.geometricMeanSpeedupP95).toBe(4);
    expect(cmp.overall.deltaSpawns).toBe(-4);
    expect(cmp.workloads['bare:show'].speedupP50).toBe(8);
    expect(cmp.workloads['bare:show'].tokensRatio).toBe(2);
    expect(cmp.overall.byMode.bare.geometricMeanSpeedupP50).toBe(4);

    const md = formatComparisonMarkdown(cmp);
    expect(md).toContain(before.fixture.hash);
    expect(md).toContain(before.hardware.fingerprint);
    expect(md).toContain('4.000x');

    const singleMd = formatScorecardMarkdown(before);
    expect(singleMd).toContain(before.fixture.hash);
    expect(singleMd).toContain(before.hardware.fingerprint);
    expect(singleMd).toContain(before.build.gitSha);
  });

  it('rejects scorecards whose fixture hash, hardware, workload set, or warm mode differ', () => {
    const base = makeScorecard();

    const diffFixture = makeScorecard({ fixture: { hash: 'b'.repeat(64) } });
    const cmpFixture = compareScorecards(base, diffFixture);
    expect(cmpFixture.comparable).toBe(false);
    expect(cmpFixture.mismatches.join('\n')).toMatch(/fixture hash mismatch/);

    const diffHw = makeScorecard({
      hardware: { cpuModel: 'Apple M5 Pro', platform: 'darwin', arch: 'arm64' },
    });
    const cmpHw = compareScorecards(base, diffHw);
    expect(cmpHw.comparable).toBe(false);
    expect(cmpHw.mismatches.join('\n')).toMatch(/hardware mismatch/);

    const diffWorkloadVersion = makeScorecard({ workloadSetVersion: '2.0.0' });
    const cmpVer = compareScorecards(base, diffWorkloadVersion);
    expect(cmpVer.comparable).toBe(false);
    expect(cmpVer.mismatches.join('\n')).toMatch(/workloadSetVersion mismatch/);

    const fewerWorkloads = structuredClone(base.workloads);
    delete fewerWorkloads['warm:show'];
    const cmpKeys = compareScorecards(base, makeScorecard({ workloads: fewerWorkloads }));
    expect(cmpKeys.comparable).toBe(false);
    expect(cmpKeys.mismatches.join('\n')).toMatch(/workload set mismatch/);

    const diffWarmMode = makeScorecard({ build: { warmClientMode: 'node' } });
    const cmpWarm = compareScorecards(base, diffWarmMode);
    expect(cmpWarm.comparable).toBe(false);
    expect(cmpWarm.mismatches.join('\n')).toMatch(/warmClientMode mismatch/);
  });

  it('CLI compare exits 0 on comparable scorecards and exits 2 on mismatched runs', () => {
    const dir = tempDir('sc-cli-');
    const aPath = join(dir, 'a.json');
    const bPath = join(dir, 'b.json');
    const badPath = join(dir, 'bad.json');
    writeFileSync(aPath, JSON.stringify(makeScorecard()));
    writeFileSync(bPath, JSON.stringify(makeScorecard()));
    writeFileSync(badPath, JSON.stringify(makeScorecard({ fixture: { hash: 'f'.repeat(64) } })));

    const ok = spawnSync(process.execPath, [SCORECARD_SCRIPT, 'compare', aPath, bPath], {
      encoding: 'utf8',
    });
    expect(ok.status, ok.stderr).toBe(0);
    expect(JSON.parse(ok.stdout).comparable).toBe(true);

    const rejected = spawnSync(process.execPath, [SCORECARD_SCRIPT, 'compare', aPath, badPath], {
      encoding: 'utf8',
    });
    expect(rejected.status).toBe(2);
    expect(JSON.parse(rejected.stdout).comparable).toBe(false);
  });
});

describe('perf-scorecard CI workflow (AC3, AC4)', () => {
  const raw = readFileSync(WORKFLOW_FILE, 'utf8');
  const wf = parseYaml(raw);

  it('is strictly opt-in (workflow_dispatch or PR label perf-scorecard) and never runs on every PR', () => {
    expect(wf.on).toHaveProperty('workflow_dispatch');
    expect(wf.on.pull_request).toEqual({ types: ['labeled'] });
    expect(wf.on).not.toHaveProperty('push');

    const job = wf.jobs.scorecard;
    expect(job.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(job.if).toContain("github.event.label.name == 'perf-scorecard'");
    expect(job.if).toContain('!github.event.pull_request.draft');
    expect(wf.concurrency['cancel-in-progress']).toBe(false);
  });

  it('stays within memory-safe limits and publishes scorecard artifacts + baseline comparison', () => {
    const job = wf.jobs.scorecard;
    expect(job['runs-on']).toBe('ubuntu-latest');
    const heapMatch = /--max-old-space-size=(\d+)/.exec(String(job.env?.NODE_OPTIONS ?? ''));
    expect(heapMatch, 'NODE_OPTIONS must pin a memory-safe heap cap').not.toBeNull();
    expect(Number(heapMatch[1])).toBeLessThanOrEqual(FORK_HEAP_MB);
    expect(Number(job.env?.SCORECARD_HEAP_MB)).toBeLessThanOrEqual(FORK_HEAP_MB);
    expect(Number(job.env?.CARGO_BUILD_JOBS)).toBeLessThanOrEqual(2);

    const stepRuns = job.steps.map((s) => s.run ?? '').join('\n');
    expect(stepRuns).toContain('node scripts/bench/scorecard.mjs');
    expect(stepRuns).toContain('scripts/bench/scorecard-baseline.json');
    expect(stepRuns).toContain('perf-scorecard-main');
    expect(stepRuns).not.toContain('~/.cleo');

    const upload = job.steps.find((s) => s.uses === 'actions/upload-artifact@v4');
    expect(upload).toBeDefined();
    expect(upload.with.path).toContain('perf-scorecard');
  });

  it('stores a valid published baseline scorecard matching the pinned synthetic fixture (AC4)', () => {
    const baselinePath = join(REPO_ROOT, 'scripts/bench/scorecard-baseline.json');
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
    const dataset = generateSyntheticDataset();

    expect(baseline.schemaVersion).toBe(SCORECARD_SCHEMA_VERSION);
    expect(baseline.workloadSetVersion).toBe(WORKLOAD_SET_VERSION);
    expect(baseline.fixture.kind).toBe('synthetic');
    expect(baseline.fixture.hash).toBe(dataset.hash);
    expect(baseline.hardware.platform).toBe('linux');
    expect(baseline.hardware.fingerprint).toMatch(/^linux-x64:/);
    expect(baseline.build.warmClientMode).toBe('native');
    expect(typeof baseline.citation).toBe('string');
    expect(baseline.citation).toContain(dataset.hash.slice(0, 12));
    expect(baseline.citation).toContain(baseline.hardware.fingerprint);

    const catalogIds = buildWorkloadCatalog(SYNTHETIC_FIXTURE_SPEC.targets, 'cursor').map(
      (w) => w.id,
    );
    expect(Object.keys(baseline.workloads)).toEqual(catalogIds);
    for (const w of Object.values(baseline.workloads)) {
      expect(w.wallMs.p50).toBeGreaterThan(0);
      expect(w.wallMs.p95).toBeGreaterThanOrEqual(w.wallMs.p50);
      expect(w.bytes).toBeGreaterThan(0);
      expect(w.o200kTokens).toBeGreaterThan(0);
      expect(w.spawns.total).toBeGreaterThanOrEqual(0);
    }

    // Comparing the baseline against itself must pass comparability with 1.000x ratio.
    const selfCmp = compareScorecards(baseline, baseline);
    expect(selfCmp.comparable).toBe(true);
    expect(selfCmp.overall.geometricMeanSpeedupP50).toBe(1);
  });
});
