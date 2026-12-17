/**
 * Index freshness disclosure and bounded inline refresh (T12316).
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { GraphIndexFreshness } from '@cleocode/contracts';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drainWarnings } from '../../output.js';
import { runNexusAnalysis } from '../analyze-orchestrator.js';
import {
  answerFromNexusIndex,
  assessNexusFreshnessForQuery,
  assessNexusIndexFreshness,
  BACKGROUND_REFRESH_LOCK_FILE,
  discloseNexusFreshness,
  ensureNexusIndexFresh,
  inlineRefreshFootprintBytes,
  judgeSymbolFiles,
  probeNexusIndexHealth,
  querySymbolFiles,
  runRefreshInChild,
  runRefreshInProcess,
  startBackgroundNexusRefresh,
} from '../freshness.js';

vi.mock('../../store/nexus-sqlite.js', async () => ({
  getNexusDb: vi.fn(async () => drizzle({ client: native })),
  getNexusNativeDb: vi.fn(() => native),
  nexusSchema: await import('../../store/schema/cleo-project/nexus-graph.js'),
}));
vi.mock('../../resources/spawn-wrapper.js', () => ({ createParserExecutionPort: () => undefined }));
vi.mock('../nexus-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../nexus-bridge.js')>()),
  refreshNexusBridge: vi.fn(),
}));
vi.mock('../registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../registry.js')>()),
  nexusUpdateIndexStats: vi.fn(),
}));
vi.mock('@cleocode/core/nexus', () => ({
  runGitLogTaskLinker: async () => ({ commitsProcessed: 0 }),
}));

// The real owned-process port: the mock above only keeps analysis parsing in-process.
const { createParserExecutionPort } = await vi.importActual<
  typeof import('../../resources/spawn-wrapper.js')
>('../../resources/spawn-wrapper.js');
const port = createParserExecutionPort();

let native: DatabaseSync;
let repo: string;

beforeEach(async () => {
  native = new DatabaseSync(':memory:');
  native.exec(`
    CREATE TABLE nexus_nodes (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT NOT NULL,
      name TEXT, file_path TEXT, start_line INTEGER, end_line INTEGER,
      language TEXT, is_exported INTEGER NOT NULL, parent_id TEXT,
      parameters_json TEXT, return_type TEXT, doc_summary TEXT,
      community_id TEXT, meta_json TEXT, is_external INTEGER DEFAULT 0,
      indexed_at TEXT NOT NULL
    );
    CREATE TABLE nexus_relations (
      id TEXT PRIMARY KEY, source_id TEXT NOT NULL, target_id TEXT NOT NULL,
      type TEXT NOT NULL, confidence REAL NOT NULL, reason TEXT, step INTEGER,
      indexed_at TEXT NOT NULL
    );
    CREATE TABLE _nexus_meta (
      key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER DEFAULT 0
    );
    CREATE TABLE _nexus_parse_cache (
      path TEXT PRIMARY KEY NOT NULL, content_hash TEXT NOT NULL,
      fingerprint TEXT NOT NULL, generation TEXT NOT NULL, payload BLOB NOT NULL
    );
  `);
  repo = await mkdtemp(join(tmpdir(), 'nexus-freshness-'));
  await mkdir(join(repo, '.cleo'));
  await writeFile(
    join(repo, '.cleo/project-info.json'),
    JSON.stringify({ projectId: 'freshness-fixture', projectHash: 'freshness-hash' }),
  );
  await put('src/a.ts', 'export function alpha(): number { return 1; }\n');
  await put('src/b.ts', "import { alpha } from './a';\nexport const beta = () => alpha();\n");
  await put('README.md', '# fixture\n');
  // Enough files that one edit stays under the 30% full-rebuild threshold.
  for (const name of ['d', 'e', 'f'])
    await put(`src/${name}.ts`, `export const ${name} = '${name}';\n`);
});

afterEach(async () => {
  native.close();
  vi.restoreAllMocks();
  await rm(repo, { recursive: true, force: true });
});

/** Write one fixture file, creating parent directories. */
async function put(path: string, content: string): Promise<void> {
  await mkdir(join(repo, path, '..'), { recursive: true });
  await writeFile(join(repo, path), content);
}

const ON = { enabled: true, maxFiles: 25, budgetMs: 60_000 };

/** Admits every heavy refresh (T14014); the real one asks the machine-wide ledger. */
const admitAll = async () => ({ release: async () => undefined });

describe('index freshness (T12316)', () => {
  it('reports unknown — never fresh — before any generation records a manifest', async () => {
    const freshness = await assessNexusIndexFreshness(repo);
    expect(freshness).toMatchObject({ indexed: false, status: 'unknown', staleFileCount: -1 });
    expect(freshness.reason).toMatch(/run cleo nexus analyze once/);
  });

  it('is fresh right after analysis and names the refresh command', async () => {
    await runNexusAnalysis({ repoPath: repo });
    const freshness = await assessNexusIndexFreshness(repo);
    expect(freshness).toMatchObject({
      indexed: true,
      status: 'fresh',
      fileCount: 6,
      staleFileCount: 0,
      refreshCommand: 'cleo nexus analyze',
      refreshEstimate: 'none needed',
      missingFileCount: 0,
      missingPaths: [],
    });
    expect(freshness.lastIndexedAt).toEqual(expect.any(String));
  });

  it('counts modified, added and deleted files, and judges the symbol file', async () => {
    await runNexusAnalysis({ repoPath: repo });
    await put('src/a.ts', 'export function alpha(): number { return 2; }\n');
    await put('src/c.ts', 'export const gamma = 3;\n');
    await unlink(join(repo, 'README.md'));
    const freshness = await assessNexusIndexFreshness(repo, { symbolFiles: ['src/a.ts'] });
    expect(freshness.status).toBe('stale');
    expect(freshness.staleFileCount).toBe(3);
    expect(freshness.stalePaths).toEqual(['README.md', 'src/a.ts', 'src/c.ts']);
    // T14021: only the deleted file is missing; modified and added files are stale, not missing.
    expect(freshness).toMatchObject({ missingFileCount: 1, missingPaths: ['README.md'] });
    expect(freshness).toMatchObject({ symbolFileStale: true, symbolFile: 'src/a.ts' });
    // T14014: re-parse the stale parseable files (not the deleted README); the whole graph is re-resolved.
    expect(freshness.refreshEstimate).toMatch(
      /^~\d+s \(re-parses ~2 file\(s\), re-resolves the whole graph\)$/,
    );
    const other = await assessNexusIndexFreshness(repo, { symbolFiles: ['src/b.ts'] });
    expect(other).toMatchObject({ symbolFileStale: false, symbolFile: 'src/b.ts' });
  });

  it('reports indexed files gone from disk, not files merely excluded since, and warns (T14021)', async () => {
    await runNexusAnalysis({ repoPath: repo });
    // Deleted since indexing (a removed clone looks the same, file by file).
    await unlink(join(repo, 'src/d.ts'));
    await unlink(join(repo, 'src/e.ts'));
    // Excluded since indexing, but still on disk: stale, never missing.
    await put('.gitignore', 'src/f.ts\n');
    const freshness = await assessNexusIndexFreshness(repo);
    expect(freshness).toMatchObject({
      status: 'stale',
      missingFileCount: 2,
      missingPaths: ['src/d.ts', 'src/e.ts'],
    });
    expect(freshness.stalePaths).toContain('src/f.ts');
    drainWarnings();
    discloseNexusFreshness('nexus impact', freshness);
    const warnings = drainWarnings() ?? [];
    expect(warnings.map((w) => w.code)).toContain('W_NEXUS_INDEX_MISSING_PATHS');
    expect(warnings.find((w) => w.code === 'W_NEXUS_INDEX_MISSING_PATHS')?.message).toMatch(
      /2 file\(s\) no longer on disk \(e\.g\. src\/d\.ts, src\/e\.ts\)/,
    );
  });

  it('a budgeted analysis past its deadline skips communities and says so in the summary (T14016)', async () => {
    const { summary } = await runNexusAnalysis({ repoPath: repo, deadlineAt: Date.now() - 1 });
    expect(summary.communitiesSkipped).toMatch(/^community detection skipped: estimated/);
    // Every answer from that generation says it has no communities, and how to fix it.
    const skipped = await assessNexusIndexFreshness(repo);
    expect(skipped.communitiesSkipped).toBe(summary.communitiesSkipped);
    drainWarnings();
    discloseNexusFreshness('nexus context', skipped);
    const warning = (drainWarnings() ?? []).find((w) => w.code === 'W_NEXUS_COMMUNITIES_SKIPPED');
    expect(warning?.message).toMatch(
      /no communities: community detection skipped.*cleo nexus analyze runs without a budget/,
    );
    const unbudgeted = await runNexusAnalysis({ repoPath: repo, full: true });
    expect(unbudgeted.summary.communitiesSkipped).toBeUndefined();
    expect((await assessNexusIndexFreshness(repo)).communitiesSkipped).toBeUndefined();
  });

  it('a skip keeps the last measured community cost, so the next budgeted run still skips (T14016)', async () => {
    await runNexusAnalysis({ repoPath: repo });
    // The last real measurement: Leiden took ten minutes on this graph.
    native.exec(
      "UPDATE _nexus_meta SET value = json_set(value, '$.summary.phaseMs.communities', 600000) WHERE key = 'graph_run_summary'",
    );
    const storedCommunityMs = (): number =>
      Number(
        (
          native
            .prepare(
              "SELECT json_extract(value, '$.summary.phaseMs.communities') AS ms FROM _nexus_meta WHERE key = 'graph_run_summary'",
            )
            .get() as { ms: number }
        ).ms,
      );
    for (const edit of [1, 2]) {
      await put('src/d.ts', `export const d = 'd${edit}';\n`);
      const { summary } = await runNexusAnalysis({
        repoPath: repo,
        deadlineAt: Date.now() + 60_000,
      });
      expect(summary.communitiesSkipped).toMatch(/estimated 600000ms/);
      expect(storedCommunityMs()).toBe(600000);
    }
  });

  it('treats a touched-but-identical file as fresh by falling back to its hash', async () => {
    await runNexusAnalysis({ repoPath: repo });
    const later = new Date(Date.now() + 60_000);
    await utimes(join(repo, 'src/a.ts'), later, later);
    expect((await assessNexusIndexFreshness(repo)).status).toBe('fresh');
  });

  it('refreshes a few stale files inline and discloses it', async () => {
    await runNexusAnalysis({ repoPath: repo });
    await put('src/a.ts', 'export function alpha(): number { return 3; }\n');
    const { freshness } = await ensureNexusIndexFresh(repo, ON, runRefreshInProcess);
    expect(freshness.status).toBe('fresh');
    expect(freshness.autoRefresh).toMatchObject({ refreshed: true, staleFiles: 1 });
    expect(freshness.autoRefresh?.reason).toMatch(/^incremental: 1 changed/);
  });

  it('answers from the stale index, saying why, over budget or when disabled; maxFiles is retired', async () => {
    await runNexusAnalysis({ repoPath: repo });
    await put('src/a.ts', 'export function alpha(): number { return 4; }\n');
    const budget = await ensureNexusIndexFresh(repo, { ...ON, budgetMs: 1 });
    expect(budget.freshness.status).toBe('stale');
    expect(budget.freshness.autoRefresh?.reason).toMatch(/exceeds nexus.autoRefresh.budgetMs = 1/);
    const disabled = await ensureNexusIndexFresh(repo, { ...ON, enabled: false });
    expect(disabled.freshness.autoRefresh?.reason).toMatch(/auto-refresh is disabled/);
    // Neither touched the graph.
    expect((await assessNexusIndexFreshness(repo)).status).toBe('stale');
    // T14014: the file-count cap no longer stops a refresh the budget allows.
    const capped = await ensureNexusIndexFresh(repo, { ...ON, maxFiles: 0 }, runRefreshInProcess);
    expect(capped.freshness.status).toBe('fresh');
    expect(capped.freshness.autoRefresh?.refreshed).toBe(true);
  });

  it('a stale index with no run-cost row answers without running analysis (T13523)', async () => {
    await runNexusAnalysis({ repoPath: repo });
    native.exec("DELETE FROM _nexus_meta WHERE key = 'graph_run_summary'");
    await put('src/a.ts', 'export function alpha(): number { return 5; }\n');
    // The impact/context path, with auto-refresh on by default.
    const { freshness } = await assessNexusFreshnessForQuery(repo);
    expect(freshness.status).toBe('stale');
    expect(freshness.autoRefresh).toMatchObject({ refreshed: false, durationMs: 0 });
    expect(freshness.autoRefresh?.reason).toMatch(/no previous analysis cost recorded/);
    expect((await assessNexusIndexFreshness(repo)).status).toBe('stale');
  });

  it('--no-refresh and CLEO_NEXUS_AUTO_REFRESH=false answer from the stale index and say so (T13523)', async () => {
    await runNexusAnalysis({ repoPath: repo });
    await put('src/a.ts', 'export function alpha(): number { return 6; }\n');
    const flag = await assessNexusFreshnessForQuery(repo, { refresh: false });
    expect(flag.freshness.status).toBe('stale');
    expect(flag.freshness.autoRefresh?.reason).toMatch(/disabled \(--no-refresh\)/);
    try {
      for (const off of ['false', '0', 'no']) {
        vi.stubEnv('CLEO_NEXUS_AUTO_REFRESH', off);
        const env = await assessNexusFreshnessForQuery(repo);
        expect(env.freshness.autoRefresh?.reason).toMatch(/disabled \(CLEO_NEXUS_AUTO_REFRESH\)/);
      }
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await assessNexusIndexFreshness(repo)).status).toBe('stale');
    // Without either, the same index refreshes inline.
    const on = await ensureNexusIndexFresh(repo, undefined, runRefreshInProcess);
    expect(on.freshness.status).toBe('fresh');
  });

  it('refreshes a large stale set, or a rebuild fallback, when the estimate fits the budget (T14014)', async () => {
    await runNexusAnalysis({ repoPath: repo });
    for (const name of ['a', 'd', 'e']) await put(`src/${name}.ts`, `export const ${name}2 = 1;\n`);
    // Half the files are stale: no ratio gate any more; the budget decides.
    const many = await ensureNexusIndexFresh(repo, ON, runRefreshInProcess, admitAll);
    expect(many.freshness.status).toBe('fresh');
    expect(many.freshness.autoRefresh?.refreshed).toBe(true);
    // No parse cache: the pipeline falls back to a rebuild, bounded by the same budget.
    native.exec('DELETE FROM _nexus_parse_cache');
    await put('src/a.ts', 'export const a3 = 1;\n');
    const fallback = await ensureNexusIndexFresh(repo, ON, runRefreshInProcess, admitAll);
    expect(fallback.freshness.status).toBe('fresh');
    expect(fallback.freshness.autoRefresh?.reason).toMatch(/^full: /);
    // The same stale set over budget is refused, not started.
    await put('src/d.ts', 'export const d3 = 1;\n');
    const over = await ensureNexusIndexFresh(repo, { ...ON, budgetMs: 1 }, runRefreshInProcess);
    expect(over.freshness.status).toBe('stale');
    expect(over.freshness.autoRefresh).toMatchObject({ refreshed: false, durationMs: 0 });
  });

  it('an aborted inline refresh pauses inline refresh until the next analysis (T14014)', async () => {
    await runNexusAnalysis({ repoPath: repo });
    await put('src/a.ts', 'export const a5 = 1;\n');
    let runs = 0;
    const abort = async (): Promise<never> => {
      runs++;
      throw new Error('aborted by the budget');
    };
    const first = await ensureNexusIndexFresh(repo, ON, abort, admitAll);
    expect(first.freshness.autoRefresh?.reason).toMatch(/inline refresh paused until/);
    expect(first.freshness.refreshCooldownUntil).toBeDefined();
    const second = await ensureNexusIndexFresh(repo, ON, abort, admitAll);
    expect(second.freshness.autoRefresh?.reason).toMatch(/a recent inline refresh did not finish/);
    expect(second.freshness.refreshCooldownUntil).toBe(first.freshness.refreshCooldownUntil);
    expect(runs).toBe(1);
    // A successful analysis publishes a new generation, which ends the pause.
    await runNexusAnalysis({ repoPath: repo });
    await put('src/a.ts', 'export const a6 = 1;\n');
    const after = await ensureNexusIndexFresh(repo, ON, runRefreshInProcess, admitAll);
    expect(after.freshness.status).toBe('fresh');
  });

  it('a cooldown the store cannot hold is still recorded, and the query still answers (T14014)', async () => {
    await runNexusAnalysis({ repoPath: repo });
    await put('src/a.ts', 'export const a11 = 1;\n');
    // The store refuses the cooldown write, as SQLITE_BUSY would during a publish.
    native.exec(`CREATE TRIGGER refuse_cooldown BEFORE INSERT ON _nexus_meta
      WHEN NEW.key = 'inline_refresh_cooldown' BEGIN SELECT RAISE(ABORT, 'database is locked'); END`);
    let runs = 0;
    const abort = async (): Promise<never> => {
      runs++;
      throw new Error('aborted by the budget');
    };
    const first = await ensureNexusIndexFresh(repo, ON, abort, admitAll);
    expect(first.freshness.refreshCooldownUntil).toBeDefined();
    const second = await ensureNexusIndexFresh(repo, ON, abort, admitAll);
    expect(second.freshness.autoRefresh?.reason).toMatch(/a recent inline refresh did not finish/);
    expect(runs).toBe(1);
  });

  it('one inline refresh at a time: a concurrent query answers from the stale index (T14014)', async () => {
    await runNexusAnalysis({ repoPath: repo });
    await put('src/a.ts', 'export const a7 = 1;\n');
    const { getCleoDirAbsolute } = await import('../../paths.js');
    const { INLINE_REFRESH_LOCK_FILE } = await import('../freshness.js');
    const lock = join(getCleoDirAbsolute(repo), INLINE_REFRESH_LOCK_FILE);
    await mkdir(join(lock, '..'), { recursive: true });
    await writeFile(lock, String(process.pid));
    let runs = 0;
    const result = await ensureNexusIndexFresh(
      repo,
      ON,
      async () => {
        runs++;
        return { mode: 'incremental', reason: 'x' };
      },
      admitAll,
    );
    expect(runs).toBe(0);
    expect(result.freshness.autoRefresh?.reason).toMatch(/an inline refresh is already running/);
    await unlink(lock);
  });

  it('a refresh beyond a small incremental set needs admission and is skipped when refused (T14014)', async () => {
    await runNexusAnalysis({ repoPath: repo });
    for (const name of ['a', 'd', 'e']) await put(`src/${name}.ts`, `export const ${name}8 = 1;\n`);
    let runs = 0;
    const result = await ensureNexusIndexFresh(
      repo,
      ON,
      async () => {
        runs++;
        return { mode: 'incremental', reason: 'x' };
      },
      async () => ({ refused: 'memory pressure 27' }),
    );
    expect(runs).toBe(0);
    expect(result.freshness.autoRefresh?.reason).toMatch(
      /needs cleo run admission.*memory pressure 27/,
    );
    // A small incremental set needs no admission.
    await runNexusAnalysis({ repoPath: repo });
    await put('src/a.ts', 'export const a9 = 1;\n');
    const small = await ensureNexusIndexFresh(repo, ON, runRefreshInProcess, async () => ({
      refused: 'never asked',
    }));
    expect(small.freshness.status).toBe('fresh');
  });

  it('a one-file refresh on a large graph needs admission, sized to the graph (T14019)', async () => {
    await runNexusAnalysis({ repoPath: repo });
    await put('src/a.ts', 'export const a10 = 1;\n');
    const asked: number[] = [];
    let runs = 0;
    // The fixture's 6 indexed files count as a large graph above a threshold of 3.
    const large = await ensureNexusIndexFresh(
      repo,
      { ...ON, admissionGraphFiles: 3 },
      async () => {
        runs++;
        return { mode: 'incremental', reason: 'x' };
      },
      async (_root, indexedFiles) => {
        asked.push(indexedFiles);
        return { refused: 'memory pressure 31' };
      },
    );
    expect(runs).toBe(0);
    expect(asked).toEqual([6]);
    expect(large.freshness.autoRefresh?.reason).toMatch(
      /re-resolving a 6-file graph needs cleo run admission.*memory pressure 31/,
    );
    // The same one-file refresh on a small graph runs without asking.
    const small = await ensureNexusIndexFresh(repo, ON, runRefreshInProcess, async () => ({
      refused: 'never asked',
    }));
    expect(small.freshness.status).toBe('fresh');
  });

  it('scales the refresh footprint with the graph, between a floor and the build class (T14019)', () => {
    const MiB = 1024 * 1024;
    const classBytes = 4096 * MiB;
    expect(inlineRefreshFootprintBytes(10, classBytes)).toBe(256 * MiB);
    expect(inlineRefreshFootprintBytes(4_000, classBytes)).toBe(1000 * MiB);
    expect(inlineRefreshFootprintBytes(8_000, classBytes)).toBe(2000 * MiB);
    expect(inlineRefreshFootprintBytes(100_000, classBytes)).toBe(classBytes);
  });

  it('counts files without a reusable cache entry at the parse rate (T14014)', async () => {
    await runNexusAnalysis({ repoPath: repo });
    await put('src/a.ts', 'export const a10 = 1;\n');
    const cached = await assessNexusFreshnessForQuery(repo, { refresh: false });
    native.exec('DELETE FROM _nexus_parse_cache');
    const uncached = await assessNexusFreshnessForQuery(repo, { refresh: false });
    expect(cached.refreshPlan).toMatchObject({ toParse: 1, reusable: 4 });
    // With the cache wiped every parseable file (the five .ts sources, not the
    // README) must be parsed, not just the stale one.
    expect(uncached.refreshPlan).toMatchObject({ toParse: 5, reusable: 0 });
    expect(uncached.freshness.refreshEstimate).toMatch(/re-parses ~5 file/);
  });

  it('a refresh that exceeds its heap bound answers from the stale index; the process survives (T13537)', async () => {
    await runNexusAnalysis({ repoPath: repo });
    await put('src/a.ts', 'export const a4 = 1;\n');
    const hog = new URL('./fixtures/heap-hog-child.mjs', import.meta.url);
    const { freshness } = await ensureNexusIndexFresh(repo, ON, (input) =>
      runRefreshInChild(input, { entry: hog, heapMb: 32, port }),
    );
    expect(freshness.status).toBe('stale');
    expect(freshness.autoRefresh?.refreshed).toBe(false);
    expect(freshness.autoRefresh?.reason).toMatch(
      /refresh failed, previous graph retained: the refresh exceeded its 32 MB heap bound; run cleo nexus analyze/,
    );
    expect((await assessNexusIndexFreshness(repo)).status).toBe('stale');
  });

  it('never falls back to an unbounded in-process refresh when no worker is built (T13537)', async () => {
    await runNexusAnalysis({ repoPath: repo });
    await put('src/a.ts', 'export const a5 = 1;\n');
    // Tests run from TypeScript source, where no refresh-worker.js sits beside freshness.
    const { freshness } = await assessNexusFreshnessForQuery(repo);
    expect(freshness.status).toBe('stale');
    expect(freshness.autoRefresh?.reason).toMatch(
      /no bounded refresh process at .*refresh-child\.js/,
    );
  });

  it('resolves on the worker result even when the worker keeps a handle open (T13539)', async () => {
    const started = Date.now();
    const summary = await runRefreshInChild(
      { projectRoot: repo, repoPath: repo, budgetMs: 60_000 },
      { entry: new URL('./fixtures/hold-open-child.mjs', import.meta.url), port },
    );
    expect(summary).toEqual({ mode: 'incremental', reason: 'posted, then held open' });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('terminates a synchronously stalled worker after the budget plus a margin (T13539)', async () => {
    await runNexusAnalysis({ repoPath: repo });
    await put('src/a.ts', 'export const a6 = 1;\n');
    const stall = new URL('./fixtures/stall-child.mjs', import.meta.url);
    const started = Date.now();
    const { freshness } = await ensureNexusIndexFresh(repo, { ...ON, budgetMs: 3_000 }, (input) =>
      runRefreshInChild(input, { entry: stall, port }),
    );
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(freshness.status).toBe('stale');
    expect(freshness.autoRefresh?.reason).toMatch(
      /refresh failed, previous graph retained: the refresh did not finish within 4000 ms; run cleo nexus analyze/,
    );
  }, 15_000);

  it('a timer kill mid-publish releases the write lock: a later write does not wait (T13548)', async () => {
    const file = join(repo, 'lock.db');
    const setup = new DatabaseSync(file);
    setup.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (v INTEGER);');
    setup.close();
    const refresh = runRefreshInChild(
      { projectRoot: repo, repoPath: file, budgetMs: 1_000 },
      { entry: new URL('./fixtures/lock-holder-child.mjs', import.meta.url), port },
    );
    const refused = expect(refresh).rejects.toThrow(/did not finish within 2000 ms/);
    // While the child lives it holds the write lock.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const during = new DatabaseSync(file);
    try {
      expect(() => during.exec('INSERT INTO t VALUES (9)')).toThrow(/locked|busy/i);
    } finally {
      during.close();
    }
    await refused;
    const after = new DatabaseSync(file);
    try {
      after.exec('PRAGMA busy_timeout = 10000');
      const started = Date.now();
      after.exec('INSERT INTO t VALUES (2)');
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(after.prepare('SELECT COUNT(*) AS n FROM t').get()).toEqual({ n: 1 });
    } finally {
      after.close();
    }
  }, 20_000);

  it('judges symbol files identified only after the query ran', async () => {
    await runNexusAnalysis({ repoPath: repo });
    await put('src/b.ts', 'export const beta = () => 0;\n');
    const assessment = await ensureNexusIndexFresh(repo, { ...ON, enabled: false });
    const files = querySymbolFiles({
      results: [{ nodeId: 'src/b.ts::beta', callers: [{ nodeId: 'src/a.ts::alpha' }] }],
    });
    expect(files).toEqual(['src/b.ts']);
    expect(judgeSymbolFiles(assessment, files)).toMatchObject({
      symbolFileStale: true,
      symbolFile: 'src/b.ts',
    });
    expect(querySymbolFiles({ targetNodeId: 'src/a.ts::alpha' })).toEqual(['src/a.ts']);
    expect(querySymbolFiles({ total: 3 })).toEqual([]);
  });
});

describe('discloseNexusFreshness keeps stdout/stderr clean (T9775 · T12316)', () => {
  const base: GraphIndexFreshness = {
    indexed: true,
    status: 'fresh',
    lastIndexedAt: '2026-09-24T00:00:00.000Z',
    fileCount: 2,
    staleFileCount: 0,
    stalePaths: [],
    refreshCommand: 'cleo nexus analyze',
    refreshEstimate: 'about 1s',
    checkMs: 1,
  };

  /** Disclose; return the envelope warnings drained and whether stderr was written. */
  const disclose = (freshness: GraphIndexFreshness) => {
    drainWarnings();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      discloseNexusFreshness('nexus impact', freshness);
      return { warnings: drainWarnings() ?? [], stderrCalls: stderr.mock.calls.length };
    } finally {
      stderr.mockRestore();
    }
  };

  it('reports an inline refresh as an info warning, not on stderr', () => {
    const { warnings, stderrCalls } = disclose({
      ...base,
      autoRefresh: { refreshed: true, staleFiles: 1, durationMs: 12, reason: '1 stale file' },
    });
    expect(stderrCalls).toBe(0);
    expect(warnings.map((w) => [w.code, w.severity])).toEqual([
      ['W_NEXUS_INDEX_REFRESHED', 'info'],
    ]);
  });

  it('reports a stale index once, as a warning only', () => {
    const { warnings, stderrCalls } = disclose({
      ...base,
      status: 'stale',
      staleFileCount: 1,
      stalePaths: ['a.ts'],
    });
    expect(stderrCalls).toBe(0);
    expect(warnings.map((w) => w.code)).toEqual(['W_NEXUS_INDEX_STALE']);
  });

  it('names the age of an index stale by age alone (T15043)', () => {
    const { warnings } = disclose({ ...base, status: 'stale', ageDays: 51, maxAgeDays: 7 });
    expect(warnings.map((w) => w.code)).toEqual(['W_NEXUS_INDEX_STALE']);
    expect(warnings[0]?.message).toContain(
      'the index is 51 day(s) old, more than nexus.freshness.maxAgeDays = 7',
    );
    expect(warnings[0]?.message).not.toContain('0 file(s) behind');
  });
});

describe('probeNexusIndexHealth (T14021)', () => {
  /** Copy the analysed index's `_nexus_meta` into a project `cleo.db` file. */
  function writeStore(withMeta = true): string {
    const path = join(repo, '.cleo', 'cleo.db');
    const file = new DatabaseSync(path);
    try {
      file.exec('CREATE TABLE IF NOT EXISTS tasks_tasks (id TEXT PRIMARY KEY)');
      if (withMeta) {
        file.exec(
          'CREATE TABLE _nexus_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER DEFAULT 0)',
        );
        const insert = file.prepare('INSERT INTO _nexus_meta (key, value) VALUES (?, ?)');
        for (const row of native.prepare('SELECT key, value FROM _nexus_meta').all())
          insert.run(String(row.key), String(row.value));
      }
    } finally {
      file.close();
    }
    return path;
  }

  const git = (...args: string[]): string =>
    execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });

  it('is not stale for a project that was never indexed, or has no store', async () => {
    expect((await probeNexusIndexHealth(repo, join(repo, '.cleo', 'cleo.db'))).indexed).toBe(false);
    const health = await probeNexusIndexHealth(repo, writeStore(false));
    expect(health).toMatchObject({ indexed: false, stale: false, missingFileCount: 0 });
  });

  it('reports a fresh index as not stale, and deleted indexed files as stale', async () => {
    await runNexusAnalysis({ repoPath: repo });
    const dbPath = writeStore();
    expect(await probeNexusIndexHealth(repo, dbPath)).toMatchObject({
      indexed: true,
      stale: false,
      missingFileCount: 0,
      ageDays: 0,
    });
    await unlink(join(repo, 'src/d.ts'));
    const health = await probeNexusIndexHealth(repo, dbPath);
    expect(health).toMatchObject({
      stale: true,
      missingFileCount: 1,
      missingPaths: ['src/d.ts'],
      reason: '1 indexed file(s) no longer on disk',
    });
  });

  it('flags an index further behind HEAD than nexus.freshness.maxCommitsBehind', async () => {
    git('init', '-q');
    git('config', 'user.name', 't');
    git('config', 'user.email', 't@example.com');
    git('config', 'commit.gpgsign', 'false');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    await runNexusAnalysis({ repoPath: repo });
    const dbPath = writeStore();
    await writeFile(
      join(repo, '.cleo', 'config.json'),
      JSON.stringify({ nexus: { freshness: { maxCommitsBehind: 1 } } }),
    );
    for (const n of [1, 2]) {
      await put(`src/n${n}.ts`, `export const n${n} = ${n};\n`);
      git('add', '-A');
      git('commit', '-q', '-m', `c${n}`);
    }
    const health = await probeNexusIndexHealth(repo, dbPath);
    expect(health).toMatchObject({ commitsBehindHead: 2, stale: true });
    expect(health.reason).toBe('2 commit(s) behind HEAD (max 1)');
    expect(health.indexedRevision).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('a stale index answers instead of refusing (T14868)', () => {
  const git = (...args: string[]): string =>
    execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });

  /** A git checkout of the fixture, analysed, then `commits` commits ahead of the index. */
  async function behindHead(commits: number, edit: boolean): Promise<void> {
    git('init', '-q');
    git('config', 'user.name', 't');
    git('config', 'user.email', 't@example.com');
    git('config', 'commit.gpgsign', 'false');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    await runNexusAnalysis({ repoPath: repo });
    for (let n = 1; n <= commits; n++) {
      if (edit) await put('src/a.ts', `export function alpha(): number { return ${10 + n}; }\n`);
      git('commit', '-q', '--allow-empty', '-am', `c${n}`);
    }
  }

  it('refreshes inline when HEAD is past maxCommitsBehind though no file differs', async () => {
    await behindHead(2, false);
    const before = await assessNexusIndexFreshness(repo);
    expect(before).toMatchObject({ status: 'fresh', commitsBehindHead: 2 });
    const { freshness } = await ensureNexusIndexFresh(
      repo,
      { ...ON, maxCommitsBehind: 1 },
      runRefreshInProcess,
    );
    expect(freshness.autoRefresh?.reason).toMatch(/^unchanged: /);
    expect(freshness.commitsBehindHead).toBe(0);
  });

  it('marks an index older than nexus.freshness.maxAgeDays stale; a cheap refresh restarts its age (T15043)', async () => {
    await behindHead(0, false);
    expect(await assessNexusIndexFreshness(repo)).toMatchObject({ status: 'fresh', ageDays: 0 });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 10 * 86_400_000);
      const aged = await assessNexusIndexFreshness(repo);
      expect(aged).toMatchObject({
        status: 'stale',
        ageDays: 10,
        maxAgeDays: 7,
        staleFileCount: 0,
      });
      const { freshness } = await ensureNexusIndexFresh(repo, ON, runRefreshInProcess, admitAll);
      expect(freshness.autoRefresh?.reason).toMatch(/^unchanged: /);
      expect(freshness).toMatchObject({ status: 'fresh', ageDays: 0 });
      expect(freshness.maxAgeDays).toBeUndefined();
      await writeFile(
        join(repo, '.cleo', 'config.json'),
        JSON.stringify({ nexus: { freshness: { maxAgeDays: 30 } } }),
      );
      vi.setSystemTime(Date.now() + 10 * 86_400_000);
      expect(await assessNexusIndexFreshness(repo)).toMatchObject({ status: 'fresh', ageDays: 10 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes an index too far behind HEAD even with no recorded cost, within the budget', async () => {
    await behindHead(2, true);
    native.exec("DELETE FROM _nexus_meta WHERE key = 'graph_run_summary'");
    const { freshness } = await ensureNexusIndexFresh(
      repo,
      { ...ON, maxCommitsBehind: 1 },
      runRefreshInProcess,
      admitAll,
    );
    expect(freshness.autoRefresh?.refreshed).toBe(true);
    expect(freshness).toMatchObject({ status: 'fresh', commitsBehindHead: 0 });
  });

  /** Freshness of an index `behind` commits behind HEAD whose inline refresh was skipped. */
  const stale = (behind: number): GraphIndexFreshness => ({
    indexed: true,
    status: 'stale',
    lastIndexedAt: '2026-12-01T00:00:00.000Z',
    commitsBehindHead: behind,
    fileCount: 10,
    staleFileCount: 3,
    stalePaths: ['src/a.ts'],
    refreshCommand: 'cleo nexus analyze',
    refreshEstimate: 'unknown',
    checkMs: 0,
    autoRefresh: { refreshed: false, staleFiles: 3, durationMs: 0, reason: 'admission refused' },
  });
  const policy = { maxCommitsBehind: 50, allowStale: false };

  it('answers past the threshold with the facts and one background refresh; --require-fresh refuses', async () => {
    const assess = vi.fn(async () => ({ staleFiles: new Set<string>(), freshness: stale(198) }));
    const startBackground = vi.fn(async () => ({ started: true, pid: 4242, reason: 'started' }));
    const query = vi.fn(async () => ({ target: 'alpha' }));
    const request = {
      projectRoot: repo,
      policy,
      refresh: true,
      requireFresh: false,
      query,
      isMissing: () => false,
      assess,
      startBackground,
    };

    const outcome = await answerFromNexusIndex(request);
    expect(outcome.kind).toBe('answer');
    if (outcome.kind !== 'answer') return;
    expect(outcome.answer).toEqual({ target: 'alpha' });
    expect(outcome.assessment.freshness.staleAnswer).toMatchObject({
      commitsBehindHead: 198,
      maxCommitsBehind: 50,
      staleFileCount: 3,
      autoRefresh: 'admission refused',
      backgroundRefresh: { started: true, pid: 4242 },
    });
    expect(startBackground).toHaveBeenCalledTimes(1);
    drainWarnings();
    discloseNexusFreshness('nexus impact', outcome.assessment.freshness);
    const warnings = drainWarnings() ?? [];
    expect(warnings.map((w) => w.code)).toEqual(['W_NEXUS_INDEX_STALE']);
    expect(warnings[0]?.message).toMatch(/198 commit\(s\) behind.*background refresh is running/);

    // --no-refresh: the answer stands, but nothing starts in the background.
    const quiet = await answerFromNexusIndex({ ...request, refresh: false });
    expect(quiet.kind === 'answer' && quiet.assessment.freshness.staleAnswer).toMatchObject({
      backgroundRefresh: { started: false },
    });
    expect(startBackground).toHaveBeenCalledTimes(1);

    const refused = await answerFromNexusIndex({ ...request, requireFresh: true });
    expect(refused.kind).toBe('refused');
    expect(refused.kind === 'refused' && refused.refusal.code).toBe('E_NEXUS_INDEX_STALE');
    // Even an accepted stale answer is refused when the caller requires a fresh one.
    const strict = await answerFromNexusIndex({
      ...request,
      requireFresh: true,
      policy: { ...policy, allowStale: true },
    });
    expect(strict.kind).toBe('refused');
  });

  it('a target missing from a stale index forces one refresh, then is a retryable not-found', async () => {
    const assess = vi.fn(async () => ({ staleFiles: new Set<string>(), freshness: stale(3) }));
    const startBackground = vi.fn(async () => ({ started: true, pid: 4242, reason: 'started' }));
    const outcome = await answerFromNexusIndex({
      projectRoot: repo,
      policy,
      refresh: true,
      requireFresh: false,
      query: async () => ({ targetNodeId: null }),
      isMissing: (answer) => answer.targetNodeId === null,
      assess,
      startBackground,
    });
    expect(assess.mock.calls.map(([, options]) => options)).toEqual([
      { refresh: true },
      { refresh: true, force: true },
    ]);
    expect(outcome.kind).toBe('missing');
    if (outcome.kind !== 'missing') return;
    expect(outcome.notFound).toMatchObject({ code: 'E_NOT_FOUND', retryable: true });
    expect(outcome.notFound.message).toMatch(
      /stale for this checkout.*background refresh is running/,
    );

    // Found once the forced refresh makes the index fresh.
    const fresh = { ...stale(0), status: 'fresh' as const, staleFileCount: 0 };
    assess.mockResolvedValueOnce({ staleFiles: new Set(), freshness: stale(3) });
    assess.mockResolvedValueOnce({ staleFiles: new Set(), freshness: fresh });
    let calls = 0;
    const found = await answerFromNexusIndex({
      projectRoot: repo,
      policy,
      refresh: true,
      requireFresh: false,
      query: async () => ({ targetNodeId: calls++ === 0 ? null : 'src/a.ts::alpha' }),
      isMissing: (answer) => answer.targetNodeId === null,
      assess,
      startBackground,
    });
    expect(found.kind === 'answer' && found.answer).toEqual({ targetNodeId: 'src/a.ts::alpha' });
  });

  it('starts one background refresh at a time, and none while a reindex runs', async () => {
    const spawner = vi.fn(() => process.pid);
    const first = await startBackgroundNexusRefresh(repo, spawner);
    expect(first).toMatchObject({ started: true, pid: process.pid });
    const second = await startBackgroundNexusRefresh(repo, spawner);
    expect(second.started).toBe(false);
    expect(second.reason).toMatch(/already running \(pid \d+\)/);
    expect(spawner).toHaveBeenCalledTimes(1);

    const { getCleoDirAbsolute } = await import('../../paths.js');
    await unlink(join(getCleoDirAbsolute(repo), BACKGROUND_REFRESH_LOCK_FILE));
    const reindexLock = join(getCleoDirAbsolute(repo), 'nexus-reindex.lock');
    await writeFile(reindexLock, String(process.pid));
    const busy = await startBackgroundNexusRefresh(repo, spawner);
    expect(busy).toMatchObject({ started: false });
    expect(busy.reason).toMatch(/reindex is already running/);
    await unlink(reindexLock);

    // A spawn that fails leaves the marker free for the next query.
    const failed = await startBackgroundNexusRefresh(repo, () => undefined);
    expect(failed.started).toBe(false);
    expect((await startBackgroundNexusRefresh(repo, spawner)).started).toBe(true);
  });
});
