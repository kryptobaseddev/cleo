/**
 * T14365: `nexus impact` judges coverage by the files an answer rests on.
 *
 * A failed file elsewhere in the project makes the answer `partial` (callers
 * may be missing) instead of hiding every caller; a failed target or caller
 * file keeps the answer UNKNOWN with its reason; the default reply is bounded.
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GraphIndexFileReport } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDirSync } from '../../__tests__/test-cleanup.js';
import { getNexusDb, getNexusNativeDb, resetNexusDbState } from '../../store/nexus-sqlite.js';
import { getSymbolImpact, nexusImpact } from '../impact.js';
import { assessKnowledgeCoverage } from '../knowledge.js';
import { resolveSourceRoots } from '../source-roots.js';

/** T15476: block the event loop in the next source stat, or make the file listing hang. */
const fault = vi.hoisted(() => ({
  blockMs: 0,
  hangListing: false,
  listings: [] as { killed: boolean }[],
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const statSync = (...args: Parameters<typeof actual.statSync>) => {
    if (fault.blockMs > 0 && String(args[0]).includes('/src/')) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, fault.blockMs);
      fault.blockMs = 0;
    }
    return actual.statSync(...args);
  };
  return { ...actual, statSync };
});
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const run = promisify(actual.execFile);
  const execFile = Object.assign(actual.execFile.bind(null), {
    [promisify.custom]: (file: string, args: string[], options: object) => {
      if (!args.includes('ls-files')) return run(file, args, options);
      // `cat-file --batch` waits on stdin for as long as it is left open.
      // Otherwise answer late enough that a blocked event loop has not read it yet.
      const listing = fault.hangListing
        ? run(file, ['cat-file', '--batch'], options)
        : run('sh', ['-c', 'sleep 0.3; exec git "$@"', 'sh', ...args], options);
      fault.listings.push(listing.child);
      return listing;
    },
  });
  return { ...actual, execFile };
});

const PROJECT_ID = 'fixture-project';
const TARGET_FILE = 'src/target.ts';
const CALLER_FILE = 'src/caller.ts';
const BROKEN_FILE = 'src/broken.ts';
const TARGET_ID = `${TARGET_FILE}::target`;
const CALLER_ID = `${CALLER_FILE}::caller`;
const BROKEN_ID = `${BROKEN_FILE}::brokenSymbol`;

const capabilities = (): NonNullable<GraphIndexFileReport['capabilities']> => {
  const all = [
    'file-evidence',
    'declarations',
    'imports',
    'call-references',
    'access-references',
    'type-heritage',
  ] as const;
  return {
    role: 'executable',
    classification: { basis: 'path-and-content', reason: 'Fixture TypeScript source' },
    requested: [...all],
    completed: [...all],
    limitations: ['Static extraction does not prove all runtime calls.'],
  };
};

describe('nexus impact scoped coverage (T14365)', () => {
  let projectRoot: string;
  let prevCleoDir: string | undefined;
  let prevCleoHome: string | undefined;

  beforeEach(async () => {
    Object.assign(fault, { blockMs: 0, hangListing: false, listings: [] });
    projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'impact-scoped-')));
    mkdirSync(join(projectRoot, '.cleo'), { recursive: true });
    prevCleoDir = process.env['CLEO_DIR'];
    prevCleoHome = process.env['CLEO_HOME'];
    process.env['CLEO_DIR'] = join(projectRoot, '.cleo');
    process.env['CLEO_HOME'] = join(projectRoot, 'home');
    await getNexusDb();
  });

  afterEach(() => {
    resetNexusDbState();
    if (prevCleoDir === undefined) delete process.env['CLEO_DIR'];
    else process.env['CLEO_DIR'] = prevCleoDir;
    if (prevCleoHome === undefined) delete process.env['CLEO_HOME'];
    else process.env['CLEO_HOME'] = prevCleoHome;
    removeTempDirSync(projectRoot);
  });

  /** Commit the source files, publish an assessment, and seed target ← caller (← brokenSymbol). */
  async function seed(opts: {
    failed: string[];
    extraFailed?: number;
    excluded?: number;
    /** Source root as a subdirectory of the project root (graph paths are relative to it). */
    sourceDir?: string;
  }): Promise<void> {
    const sourceRoot = opts.sourceDir ? join(projectRoot, opts.sourceDir) : projectRoot;
    mkdirSync(join(sourceRoot, 'src'), { recursive: true });
    execFileSync('git', ['init', '--quiet', sourceRoot]);
    writeFileSync(join(sourceRoot, '.git/info/exclude'), '.cleo/\nhome/\n');
    const paths = [TARGET_FILE, CALLER_FILE, BROKEN_FILE];
    for (let index = 0; index < (opts.extraFailed ?? 0); index++)
      paths.push(`src/unrelated-${index}.ts`);
    const files: GraphIndexFileReport[] = paths.map((path) => {
      const content = `// ${path}\nexport const value = 1;\n`;
      const absolute = join(sourceRoot, path);
      writeFileSync(absolute, content);
      const stat = statSync(absolute);
      const failed = opts.failed.includes(path) || path.startsWith('src/unrelated-');
      return {
        path,
        status: failed ? 'failed' : 'analyzed',
        ...(failed ? { reason: `E_PARSE_SYNTAX: ${'unexpected token '.repeat(12)}` } : {}),
        capabilities: capabilities(),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        contentHash: createHash('sha256').update(content).digest('hex'),
      };
    });
    for (let index = 0; index < (opts.excluded ?? 0); index++)
      files.push({
        path: `vendor/excluded-${index}`,
        status: 'excluded',
        reason: `Excluded by fixture policy ${'padding '.repeat(20)}`,
      });
    execFileSync('git', ['add', '.'], { cwd: sourceRoot });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '--quiet',
        '--no-gpg-sign',
        '--no-verify',
        '-m',
        'fixture',
      ],
      { cwd: sourceRoot },
    );
    const sourceRoots = await resolveSourceRoots({
      projectId: PROJECT_ID,
      projectRoot,
      sourceRoot,
    });
    const native = getNexusNativeDb();
    if (!native) throw new Error('Missing fixture database');
    native
      .prepare("INSERT OR REPLACE INTO main._nexus_meta (key,value) VALUES ('graph_assessment',?)")
      .run(
        JSON.stringify({
          sourceRoots,
          sourceRoot,
          assessedRevision: sourceRoots.roots[0]?.revision,
          assessedAt: new Date().toISOString(),
          files,
        }),
      );
    const node = native.prepare(
      'INSERT INTO nexus_nodes (id, kind, name, file_path, label, indexed_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const now = new Date().toISOString();
    node.run(TARGET_ID, 'function', 'target', TARGET_FILE, 'target', now);
    node.run(CALLER_ID, 'function', 'caller', CALLER_FILE, 'caller', now);
    node.run(BROKEN_ID, 'function', 'brokenSymbol', BROKEN_FILE, 'brokenSymbol', now);
    const relation = native.prepare(
      "INSERT INTO nexus_relations (id, source_id, target_id, type, confidence) VALUES (?, ?, ?, 'calls', 1)",
    );
    relation.run('rel-caller-target', CALLER_ID, TARGET_ID);
  }

  it('T11870 reuses a transaction held by the shared project connection and leaves it open', async () => {
    await seed({ failed: [] });
    const native = getNexusNativeDb(projectRoot);
    if (!native) throw new Error('Missing fixture database');
    native.exec('BEGIN IMMEDIATE');
    try {
      native.prepare('DELETE FROM nexus_relations WHERE id = ?').run('rel-caller-target');
      const impact = await getSymbolImpact(TARGET_ID, PROJECT_ID, projectRoot);
      expect(impact.targetNodeId).toBe(TARGET_ID);
      expect(impact.totalImpactedNodes).toBe(0);
      expect(native.isTransaction).toBe(true);
    } finally {
      if (native.isTransaction) native.exec('ROLLBACK');
    }
    expect(
      native.prepare('SELECT id FROM nexus_relations WHERE id = ?').get('rel-caller-target'),
    ).toBeDefined();
  });

  it('T11870 matches the old reverse adjacency walk on a seeded random graph', async () => {
    await seed({ failed: [] });
    const native = getNexusNativeDb(projectRoot);
    if (!native) throw new Error('Missing fixture database');
    let state = 11870;
    const pick = (size: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * size);
    };
    const ids = Array.from({ length: 32 }, (_, n) => 'symbol-' + n);
    const node = native.prepare(
      "INSERT INTO nexus_nodes (id,kind,name,label,file_path) VALUES (?, 'function', ?, ?, ?)",
    );
    for (const id of ids) node.run(id, id, id, TARGET_FILE);
    const edge = native.prepare(
      'INSERT INTO nexus_relations (id,source_id,target_id,type,confidence) VALUES (?,?,?,?,1)',
    );
    const reverse = new Map<string, string[]>();
    for (let i = 0; i < 160; i++) {
      const source = ids[pick(ids.length)]!;
      const target = ids[pick(ids.length)]!;
      const type = ['calls', 'accesses', 'imports', 'defines'][pick(4)]!;
      edge.run('edge-' + i, source, target, type);
      if (type === 'defines') continue;
      if (!reverse.has(target)) reverse.set(target, []);
      reverse.get(target)!.push(source);
    }
    for (const maxDepth of [1, 3, 5]) {
      const target = ids[pick(ids.length)]!;
      const seen = new Set([target]);
      const expected: string[][] = [];
      let current = [target];
      while (current.length && expected.length < maxDepth) {
        const next: string[] = [];
        for (const id of current) {
          for (const source of reverse.get(id) ?? []) {
            if (seen.has(source)) continue;
            seen.add(source);
            next.push(source);
          }
        }
        if (next.length) expected.push(next);
        current = next;
      }
      const impact = await getSymbolImpact(target, PROJECT_ID, projectRoot, { maxDepth });
      expect(impact.coverage.status).toBe('current');
      expect(impact.totalImpactedNodes).toBe(seen.size - 1);
      expect(impact.impactByDepth.map((layer) => layer.nodes.map((n) => n.nodeId))).toEqual(
        expected,
      );
    }
  }, 20000);

  it('T11870 fetches indexed incoming edges instead of loading the graph', async () => {
    await seed({ failed: [] });
    const native = getNexusNativeDb(projectRoot);
    if (!native) throw new Error('Missing fixture database');
    const spy = vi.spyOn(native, 'prepare');
    let reads: string[];
    try {
      const impact = await getSymbolImpact(TARGET_ID, PROJECT_ID, projectRoot);
      expect(impact.totalImpactedNodes).toBe(1);
      reads = spy.mock.calls.map(([sql]) => sql);
    } finally {
      spy.mockRestore();
    }
    expect(
      reads.some(
        (sql) => /from "?nexus_nodes"?/i.test(sql) && /where .*"?id"?\s*=\s*\?/is.test(sql),
      ),
    ).toBe(true);
    expect(reads.some((sql) => /as display from nexus_nodes/i.test(sql))).toBe(false);
    const edges = reads.find(
      (sql) => /from "?nexus_relations"?\s/i.test(sql) && /source_id/i.test(sql),
    );
    if (!edges) throw new Error('No incoming edge read');
    expect(edges).toMatch(/where .*target_id\s*=\s*\?/is);
    const plan = native.prepare('EXPLAIN QUERY PLAN ' + edges).all(TARGET_ID);
    expect(JSON.stringify(plan)).toContain('idx_nexus_relations_target');
    expect(JSON.stringify(plan)).not.toContain('TEMP B-TREE');
  });

  it('T11870 keeps first-edge explanations, cycles, dangling callers and depth boundaries', async () => {
    await seed({ failed: [] });
    const native = getNexusNativeDb(projectRoot);
    if (!native) throw new Error('Missing fixture database');
    native.exec(
      "INSERT INTO nexus_relation_weights (relation_id,weight) VALUES ('rel-caller-target',0.625)",
    );
    const link = native.prepare(
      'INSERT INTO nexus_relations (id, source_id, target_id, type, confidence) VALUES (?, ?, ?, ?, 1)',
    );
    link.run('duplicate', CALLER_ID, TARGET_ID, 'accesses');
    link.run('ignored', BROKEN_ID, TARGET_ID, 'defines');
    link.run('second', BROKEN_ID, CALLER_ID, 'imports');
    link.run('cycle', TARGET_ID, CALLER_ID, 'calls');
    link.run('dangling', 'absent', BROKEN_ID, 'accesses');
    const compact = await getSymbolImpact(TARGET_ID, PROJECT_ID, projectRoot, { maxDepth: 1 });
    expect(compact.impactByDepth).toMatchObject([{ nodes: [{ nodeId: CALLER_ID, reasons: [] }] }]);
    const result = await nexusImpact(projectRoot, {
      symbol: 'tarGET',
      projectId: PROJECT_ID,
      why: true,
    });
    expect(result).toMatchObject({
      success: true,
      data: {
        projectId: PROJECT_ID,
        totalImpact: 3,
        affected: [
          {
            depth: 1,
            nodeId: CALLER_ID,
            reasons: [
              'called by 2 places',
              'strength=0.625 via calls',
              'depth=1 hop from target target',
            ],
          },
          {
            depth: 2,
            nodeId: BROKEN_ID,
            reasons: [
              'called by 1 place',
              'edge type imports (weight=0 — no plasticity yet)',
              'depth=2 hop from target target',
            ],
          },
          { depth: 3, nodeId: 'absent', label: 'absent', kind: 'unknown', filePath: null },
        ],
      },
    });
  });

  it('T11870 streams folded names, preserving label fallback, ID precedence and qualified ties', async () => {
    await seed({ failed: [] });
    const native = getNexusNativeDb(projectRoot);
    if (!native) throw new Error('Missing fixture database');
    const add = native.prepare(
      'INSERT INTO nexus_nodes (id,kind,name,label,file_path) VALUES (?,?,?,?,?)',
    );
    add.run('prefix', 'function', 'Übungen', 'Übungen', CALLER_FILE);
    add.run('dir', 'folder', null, 'Übung', TARGET_FILE);
    add.run('proc', 'process', 'Übung', 'Übung', null);
    add.run('file', 'file', null, 'Übung', TARGET_FILE);
    add.run('decoy', 'function', TARGET_ID, TARGET_ID, CALLER_FILE);
    const exact = await getSymbolImpact('üBUNG', PROJECT_ID, projectRoot);
    expect(exact.targetNodeId).toBe('file');
    const partial = await getSymbolImpact('Übunge', PROJECT_ID, projectRoot);
    expect(partial.targetNodeId).toBe('prefix');
    expect((await getSymbolImpact(TARGET_ID, PROJECT_ID, projectRoot)).targetNodeId).toBe(
      TARGET_ID,
    );
    add.run('another', 'function', 'übung', 'übung', CALLER_FILE);
    expect(
      await nexusImpact(projectRoot, { symbol: 'Übung', projectId: PROJECT_ID }),
    ).toMatchObject({
      success: false,
      error: {
        code: 'E_AMBIGUOUS_SYMBOL',
        details: {
          candidates: [
            { id: 'file', filePath: TARGET_FILE },
            { id: 'another', filePath: CALLER_FILE },
          ],
        },
      },
    });
  });

  it('control: with every file analyzed the answer is current and tiered', async () => {
    await seed({ failed: [] });
    const impact = await getSymbolImpact('target', PROJECT_ID, projectRoot);
    expect(impact.coverage.status).toBe('current');
    expect(impact.targetNodeId).toBe(TARGET_ID);
    expect(impact.totalImpactedNodes).toBe(1);
    expect(impact.riskLevel).toBe('LOW');
  });

  it('T15476: a listing that finished while the inventory blocked the event loop still counts', async () => {
    await seed({ failed: [] });
    writeFileSync(join(projectRoot, 'src/unindexed.ts'), 'export {};\n');
    fault.blockMs = 800;
    const coverage = await assessKnowledgeCoverage(projectRoot, PROJECT_ID, 10_000);
    expect(fault.blockMs).toBe(0);
    // An expired timeout either fails the listing or drops its unread output.
    expect(coverage.reasons).toEqual(['Unindexed files exist in the configured source root.']);
  });

  it('T15476: a hung listing is bounded, and stopped on an early deadline return', async () => {
    await seed({ failed: [] });
    fault.hangListing = true;
    const bounded = await assessKnowledgeCoverage(projectRoot, PROJECT_ID, 10_000);
    expect(bounded.reasons).toEqual(['Unindexed-file detection was unavailable.']);
    fault.blockMs = 2100;
    const late = await assessKnowledgeCoverage(projectRoot, PROJECT_ID, 2000);
    expect(late.maintenanceState).toBe('pending');
    expect(fault.listings).toHaveLength(2);
    await vi.waitFor(() =>
      expect(fault.listings.map((child) => child.killed)).toEqual([true, true]),
    );
  });

  it('AC1: an unrelated failed file leaves callers visible and reports partial with the failed count', async () => {
    await seed({ failed: [BROKEN_FILE] });
    // The project-wide assessment is failed — the state that used to empty every answer.
    expect((await assessKnowledgeCoverage(projectRoot, PROJECT_ID)).status).toBe('failed');
    const impact = await getSymbolImpact('target', PROJECT_ID, projectRoot);
    expect(impact.targetNodeId).toBe(TARGET_ID);
    expect(impact.totalImpactedNodes).toBe(1);
    expect(impact.impactByDepth[0]?.nodes.map((node) => node.nodeId)).toEqual([CALLER_ID]);
    expect(impact.coverage.status).toBe('partial');
    expect(impact.coverage.capabilities?.extractionFailedFiles).toBe(1);
    expect(impact.coverage.reasons).toContain(
      '1 indexed file(s) outside this answer have coverage gaps, 1 of them failed; callers in those files may be missing.',
    );
    expect(impact.coverage.reasons.join(' ')).not.toContain(`Extraction failed: ${BROKEN_FILE}`);
    // Partial coverage never claims a tier, and never NONE.
    expect(impact.riskLevel).toBe('UNKNOWN');
  });

  it('AC2: a target in a failed file stays UNKNOWN with the failure reason', async () => {
    await seed({ failed: [TARGET_FILE] });
    const impact = await getSymbolImpact('target', PROJECT_ID, projectRoot);
    expect(impact.riskLevel).toBe('UNKNOWN');
    expect(impact.coverage.status).toBe('failed');
    expect(impact.coverage.reasons[0]).toContain(
      `Extraction failed: ${TARGET_FILE}: E_PARSE_SYNTAX`,
    );
  });

  it('AC2: a traversed caller in a failed file keeps the answer UNKNOWN with its reason', async () => {
    await seed({ failed: [CALLER_FILE] });
    const impact = await getSymbolImpact('target', PROJECT_ID, projectRoot);
    expect(impact.totalImpactedNodes).toBe(1);
    expect(impact.riskLevel).toBe('UNKNOWN');
    expect(impact.coverage.status).toBe('failed');
    expect(impact.coverage.reasons.join(' ')).toContain(`Extraction failed: ${CALLER_FILE}`);
  });

  it('AC2: with a source root below the project root, a failed target file is still in scope (D11237)', async () => {
    await seed({ failed: [TARGET_FILE], sourceDir: 'app' });
    const impact = await getSymbolImpact('target', PROJECT_ID, projectRoot);
    expect(impact.targetNodeId).toBe(TARGET_ID);
    expect(impact.riskLevel).toBe('UNKNOWN');
    expect(impact.coverage.status).toBe('failed');
    expect(impact.coverage.reasons[0]).toContain(
      `Extraction failed: ${TARGET_FILE}: E_PARSE_SYNTAX`,
    );
  });

  it('AC1: with a source root below the project root, an unrelated failure is still partial', async () => {
    await seed({ failed: [BROKEN_FILE], sourceDir: 'app' });
    const impact = await getSymbolImpact('target', PROJECT_ID, projectRoot);
    expect(impact.totalImpactedNodes).toBe(1);
    expect(impact.coverage.status).toBe('partial');
    expect(impact.coverage.reasons.join(' ')).not.toContain(`Extraction failed: ${BROKEN_FILE}`);
  });

  it('AC3: the default reply stays under 50 KB; --coverage-detail returns every reason', async () => {
    await seed({ failed: [BROKEN_FILE], extraFailed: 150, excluded: 2000 });
    const full = await assessKnowledgeCoverage(projectRoot, PROJECT_ID);
    expect(JSON.stringify(full).length).toBeGreaterThan(200_000);
    const compact = await getSymbolImpact('target', PROJECT_ID, projectRoot);
    expect(JSON.stringify(compact).length).toBeLessThan(50_000);
    expect(compact.coverage.status).toBe('partial');
    // Unrelated files collapse to one counted reason; limitations are a bounded sample.
    expect(compact.coverage.reasons).toHaveLength(1);
    expect(full.limitations.length).toBeGreaterThan(2000);
    expect(compact.coverage.limitations.length).toBeLessThanOrEqual(3);
    expect(compact.coverage.detailsCommand).toBe('cleo nexus impact <symbol> --coverage-detail');
    expect(compact.coverage.reasons.join(' ')).toContain('151 of them failed');
    const detailed = await getSymbolImpact('target', PROJECT_ID, projectRoot, {
      coverageDetail: true,
    });
    expect(detailed.coverage.status).toBe('partial');
    expect(detailed.coverage.reasons.join(' ')).toContain(`Extraction failed: ${BROKEN_FILE}`);
    expect(detailed.coverage.limitations.length).toBe(full.limitations.length);
  });
});
