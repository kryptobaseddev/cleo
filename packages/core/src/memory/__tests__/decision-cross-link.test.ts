/**
 * Tests for decision-cross-link module.
 *
 * Covers:
 *  - extractReferencedSymbols: file-path detection, symbol detection, dedup,
 *    stop-word filtering, short-name filtering.
 *  - linkDecisionToTargets: verifies edges are written to brain_page_edges
 *    when autoCapture is enabled.
 *  - autoCrossLinkDecision: end-to-end smoke test (never throws).
 *
 * @task T626
 * @epic T626
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let tempDir: string;
let cleoDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'cleo-decision-cross-link-'));
  cleoDir = join(tempDir, '.cleo');
  await mkdir(cleoDir, { recursive: true });
  process.env['CLEO_DIR'] = cleoDir;
});

afterEach(async () => {
  const { closeBrainDb } = await import('../../store/memory-sqlite.js');
  closeBrainDb();
  delete process.env['CLEO_DIR'];
  await rm(tempDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// extractReferencedSymbols
// ---------------------------------------------------------------------------

describe('extractReferencedSymbols', () => {
  it('extracts a relative TypeScript file path', async () => {
    const { extractReferencedSymbols } = await import('../decision-cross-link.js');
    const refs = extractReferencedSymbols('Changed src/store/memory-schema.ts to add new column');
    const fileRefs = refs.filter((r) => r.nodeType === 'file');
    expect(fileRefs.length).toBeGreaterThanOrEqual(1);
    expect(fileRefs.some((r) => r.raw === 'src/store/memory-schema.ts')).toBe(true);
  });

  it('extracts an absolute TypeScript file path', async () => {
    const { extractReferencedSymbols } = await import('../decision-cross-link.js');
    const refs = extractReferencedSymbols(
      'See /mnt/projects/cleocode/packages/core/src/memory/decisions.ts for details',
    );
    const fileRefs = refs.filter((r) => r.nodeType === 'file');
    expect(fileRefs.some((r) => r.raw.endsWith('decisions.ts'))).toBe(true);
  });

  it('extracts a PascalCase class reference', async () => {
    const { extractReferencedSymbols } = await import('../decision-cross-link.js');
    const refs = extractReferencedSymbols('BrainDataAccessor must expose the new query method');
    const symRefs = refs.filter((r) => r.nodeType === 'symbol');
    expect(symRefs.some((r) => r.raw === 'BrainDataAccessor')).toBe(true);
  });

  it('extracts a camelCase function reference', async () => {
    const { extractReferencedSymbols } = await import('../decision-cross-link.js');
    const refs = extractReferencedSymbols('Call upsertGraphNode before addGraphEdge');
    const symRefs = refs.filter((r) => r.nodeType === 'symbol');
    const names = symRefs.map((r) => r.raw);
    expect(names).toContain('upsertGraphNode');
    expect(names).toContain('addGraphEdge');
  });

  it('deduplicates identical references', async () => {
    const { extractReferencedSymbols } = await import('../decision-cross-link.js');
    const refs = extractReferencedSymbols(
      'upsertGraphNode is called twice: upsertGraphNode for nodes, upsertGraphNode for edges',
    );
    const symRefs = refs.filter((r) => r.raw === 'upsertGraphNode');
    expect(symRefs).toHaveLength(1);
  });

  it('filters out stop-words', async () => {
    const { extractReferencedSymbols } = await import('../decision-cross-link.js');
    // "always", "should", "never" are in the stop-word list
    const refs = extractReferencedSymbols('always should never with this that from into');
    const symRefs = refs.filter((r) => r.nodeType === 'symbol');
    const names = symRefs.map((r) => r.raw.toLowerCase());
    expect(names).not.toContain('always');
    expect(names).not.toContain('should');
    expect(names).not.toContain('never');
  });

  it('filters out symbols shorter than 4 characters', async () => {
    const { extractReferencedSymbols } = await import('../decision-cross-link.js');
    const refs = extractReferencedSymbols('Use DB to store it');
    const symRefs = refs.filter((r) => r.nodeType === 'symbol' && r.raw.length < 4);
    expect(symRefs).toHaveLength(0);
  });

  it('returns empty array for plain-English text with no references', async () => {
    const { extractReferencedSymbols } = await import('../decision-cross-link.js');
    const refs = extractReferencedSymbols('We decided to use a relational database.');
    // May have some false positives for symbols, but no file refs
    const fileRefs = refs.filter((r) => r.nodeType === 'file');
    expect(fileRefs).toHaveLength(0);
  });

  it('assigns correct nodeIds', async () => {
    const { extractReferencedSymbols } = await import('../decision-cross-link.js');
    const refs = extractReferencedSymbols(
      'Updated src/memory/decisions.ts and called storeDecision',
    );
    const fileRef = refs.find((r) => r.nodeType === 'file');
    const symRef = refs.find((r) => r.nodeType === 'symbol' && r.raw === 'storeDecision');
    expect(fileRef?.nodeId).toMatch(/^file:/);
    expect(symRef?.nodeId).toBe('symbol:storeDecision');
  });
});

// ---------------------------------------------------------------------------
// linkDecisionToTargets — graph writes
// ---------------------------------------------------------------------------

describe('linkDecisionToTargets', () => {
  it('creates applies_to edges in brain_page_edges when autoCapture is enabled', async () => {
    // Stub shouldAutoPopulateGraph to return true by setting autoCapture config
    // The easiest approach: write a minimal config.json so isAutoCaptureEnabled returns true
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(cleoDir, 'config.json'), JSON.stringify({ brain: { autoCapture: true } }));

    const { closeBrainDb, getBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();

    // Initialise DB
    const db = await getBrainDb(tempDir);

    const { extractReferencedSymbols, linkDecisionToTargets } = await import(
      '../decision-cross-link.js'
    );
    const { brainPageEdges } = await import('../../store/schema/memory-schema.js');

    const refs = extractReferencedSymbols(
      'Refactored src/store/memory-schema.ts to add BrainPageNodes column',
    );
    expect(refs.length).toBeGreaterThan(0);

    await linkDecisionToTargets(tempDir, 'D001', refs);

    // Check that at least one applies_to edge was created
    const edges = await db.select().from(brainPageEdges);
    const affectsEdges = edges.filter(
      (e) => e.fromId === 'decision:D001' && e.edgeType === 'applies_to',
    );
    expect(affectsEdges.length).toBeGreaterThanOrEqual(1);
  });

  it('is a no-op when refs array is empty', async () => {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(cleoDir, 'config.json'), JSON.stringify({ brain: { autoCapture: true } }));

    const { closeBrainDb, getBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    const db = await getBrainDb(tempDir);
    const { brainPageEdges } = await import('../../store/schema/memory-schema.js');

    const { linkDecisionToTargets } = await import('../decision-cross-link.js');
    await linkDecisionToTargets(tempDir, 'D001', []);

    const edges = await db.select().from(brainPageEdges);
    expect(edges.filter((e) => e.fromId === 'decision:D001')).toHaveLength(0);
  });

  it('does not throw when autoCapture is disabled', async () => {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(
      join(cleoDir, 'config.json'),
      JSON.stringify({ brain: { autoCapture: false } }),
    );

    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();

    const { extractReferencedSymbols, linkDecisionToTargets } = await import(
      '../decision-cross-link.js'
    );
    const refs = extractReferencedSymbols('Changed src/store/memory-schema.ts');
    // Should not throw even when autoCapture is off
    await expect(linkDecisionToTargets(tempDir, 'D001', refs)).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// autoCrossLinkDecision — convenience facade
// ---------------------------------------------------------------------------

describe('autoCrossLinkDecision', () => {
  it('never throws for any input', async () => {
    const { autoCrossLinkDecision } = await import('../decision-cross-link.js');

    // Should not throw even without a DB or config
    await expect(
      autoCrossLinkDecision(tempDir, 'D001', 'some decision text', 'some rationale'),
    ).resolves.toBeUndefined();

    // Empty strings
    await expect(autoCrossLinkDecision(tempDir, 'D001', '', '')).resolves.toBeUndefined();
  });

  it('creates edges when decision text mentions a known file path', async () => {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(cleoDir, 'config.json'), JSON.stringify({ brain: { autoCapture: true } }));

    const { closeBrainDb, getBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    const db = await getBrainDb(tempDir);
    const { brainPageEdges } = await import('../../store/schema/memory-schema.js');

    const { autoCrossLinkDecision } = await import('../decision-cross-link.js');
    await autoCrossLinkDecision(
      tempDir,
      'D042',
      'Use packages/core/src/memory/decisions.ts as the write gate',
      'Centralises all decision writes in one module',
    );

    const edges = await db.select().from(brainPageEdges);
    const decisionsEdges = edges.filter(
      (e) =>
        e.fromId === 'decision:D042' && e.edgeType === 'applies_to' && e.toId.startsWith('file:'),
    );
    expect(decisionsEdges.length).toBeGreaterThanOrEqual(1);
  });

  describe('single capitalised words (T16327)', () => {
    /** Open the store with an index that names `Engine` as a class and `Compare` as a folder. */
    async function openIndexed() {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(
        join(cleoDir, 'config.json'),
        JSON.stringify({ brain: { autoCapture: true } }),
      );
      const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
      await getBrainDb(tempDir);
      const db = getBrainNativeDb(tempDir);
      if (!db) throw new Error('Missing store');
      db.exec(
        "INSERT INTO main.nexus_nodes (id, kind, name, label, file_path) VALUES ('src/engine.ts::Engine', 'class', 'Engine', 'Engine', 'src/engine.ts'), ('Compare', 'folder', 'Compare', 'Compare', 'Compare')",
      );
      return (decisionId: string) =>
        db
          .prepare('SELECT to_id FROM main.brain_page_edges WHERE from_id = ? ORDER BY to_id')
          .all(`decision:${decisionId}`)
          .map((row) => row.to_id);
    }

    it('links no ordinary word, whatever its place in the sentence', async () => {
      const targets = await openIndexed();
      const { autoCrossLinkDecision } = await import('../decision-cross-link.js');
      await autoCrossLinkDecision(
        tempDir,
        'D001',
        'Compare the project index with the store. Postpone the rest until Monday',
        'Nobody reads it: Keeping both costs more. See T1234',
      );
      expect(targets('D001')).toEqual([]);
    });

    it('links a word the index names, and every name with an inner capital or two underscores', async () => {
      const targets = await openIndexed();
      const { autoCrossLinkDecision } = await import('../decision-cross-link.js');
      await autoCrossLinkDecision(
        tempDir,
        'D002',
        'Engine owns the write. BrainStore and storeDecision call it',
        'Rows go to brain_page_edges',
      );
      expect(targets('D002')).toEqual([
        'symbol:BrainStore',
        'symbol:Engine',
        'symbol:brain_page_edges',
        'symbol:storeDecision',
      ]);
    });

    // A guard, not a proof of the fix: it passes on the old code too. It fails when storing
    // decisions starts to remove links that an earlier release made (T16328 is that repair).
    it('guard: keeps the 30 links an earlier release made for ten plain decisions', async () => {
      await openIndexed();
      const { getBrainNativeDb } = await import('../../store/memory-sqlite.js');
      const { autoCrossLinkDecision, extractReferencedSymbols, linkDecisionToTargets } =
        await import('../decision-cross-link.js');
      const decisions = [
        'Compare the project index with the store before each release. Nobody noticed the drift for weeks. Checking it early is cheap',
        'Keep one writer at a time. Two writers corrupted a table. Recovery took a day',
        'Postpone the new dashboard until spring. Customers asked for exports first. Designers are busy',
        'Send invoices on Monday morning. Payments arrive faster then. Accounting agrees',
        'Store photos outside the database. Backups grew too large. Restores were slow',
        'Review every change by a second person. Mistakes were found late. Reviews take minutes',
        'Drop support for old browsers. Fewer than one percent use them. Testing costs time',
        'Rename the lobby screen. Visitors confused it with the entrance. Signs already use the new name',
        'Answer support mail within a day. Slow answers lose customers. Volume is low',
        'Print labels in the warehouse. Couriers wait less. Printers are already there',
      ];
      const count = () =>
        getBrainNativeDb(tempDir)
          ?.prepare(
            "SELECT (SELECT count(*) FROM main.brain_page_nodes WHERE id LIKE 'symbol:%') AS nodes, (SELECT count(*) FROM main.brain_page_edges WHERE provenance = 'auto:decision-cross-link') AS links",
          )
          .get();
      // What an earlier release stored: every capitalised word of four or more letters.
      for (const [i, text] of decisions.entries())
        await linkDecisionToTargets(tempDir, `D${i}`, extractReferencedSymbols(text));
      expect(count()).toMatchObject({ nodes: 30, links: 30 });
      for (const [i, text] of decisions.entries())
        await autoCrossLinkDecision(tempDir, `D${i}`, text, '');
      expect(count()).toMatchObject({ nodes: 30, links: 30 });
    });
  });
});
