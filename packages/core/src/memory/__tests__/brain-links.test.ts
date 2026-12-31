/**
 * Tests for brain_memory_links management.
 *
 * @task T5156
 * @epic T5149
 */

import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tempDir: string;
let cleoDir: string;

describe('Brain Memory Links', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-brain-links-'));
    cleoDir = join(tempDir, '.cleo');
    await mkdir(cleoDir, { recursive: true });
    process.env['CLEO_DIR'] = cleoDir;

    // Initialize tasks.db with test task IDs for cross-db write-guard validation
    const { getDb } = await import('../../store/sqlite.js');
    const { tasks } = await import('../../store/tasks-schema.js');
    const db = await getDb(tempDir);
    for (const id of ['T1000', 'T2000', 'T9999']) {
      await db
        .insert(tasks)
        .values({ id, title: `Test task ${id}`, status: 'pending', type: 'task', position: 0 })
        .onConflictDoNothing()
        .run();
    }
  });

  afterEach(async () => {
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    const { resetDbState } = await import('../../store/sqlite.js');
    closeBrainDb();
    resetDbState();
    delete process.env['CLEO_DIR'];
    await rm(tempDir, { recursive: true, force: true });
  });

  describe('linkMemoryToTask', () => {
    it('should create a link between a decision and a task', async () => {
      const { linkMemoryToTask } = await import('../brain-links.js');
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');
      closeBrainDb();

      // Create a decision first
      const accessor = await getBrainAccessor(tempDir);
      await accessor.addDecision({
        id: 'D001',
        type: 'architecture',
        decision: 'Test decision',
        rationale: 'Test rationale',
        confidence: 'high',
      });

      const link = await linkMemoryToTask(tempDir, 'decision', 'D001', 'T1000', 'produced_by');
      expect(link.memoryType).toBe('decision');
      expect(link.memoryId).toBe('D001');
      expect(link.taskId).toBe('T1000');
      expect(link.linkType).toBe('produced_by');
    });

    it('should return existing link instead of duplicating', async () => {
      const { linkMemoryToTask } = await import('../brain-links.js');
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();

      const first = await linkMemoryToTask(tempDir, 'decision', 'D001', 'T1000', 'produced_by');
      const second = await linkMemoryToTask(tempDir, 'decision', 'D001', 'T1000', 'produced_by');

      expect(first.memoryId).toBe(second.memoryId);
      expect(first.taskId).toBe(second.taskId);
    });

    it('validates through a retained task handle after its database path moves', async () => {
      const { linkMemoryToTask } = await import('../brain-links.js');
      const { getDb } = await import('../../store/sqlite.js');
      const tasksDb = await getDb(tempDir);
      const dbPath = tasksDb.$client.location();
      await rename(dbPath, `${dbPath}.moved`);

      const link = await linkMemoryToTask(
        tempDir,
        'decision',
        'D-retained',
        'T1000',
        'produced_by',
        tasksDb,
      );

      expect(link.taskId).toBe('T1000');
      expect(tasksDb.$client.isOpen).toBe(true);
      expect(
        tasksDb.$client
          .prepare('SELECT memory_id FROM main.brain_memory_links WHERE task_id = ?')
          .get('T1000')?.memory_id,
      ).toBe('D-retained');
    });

    it('rejects a retained handle bound to another explicit project', async () => {
      const { linkMemoryToTask } = await import('../brain-links.js');
      const { getDb } = await import('../../store/sqlite.js');
      const tasksDb = await getDb(tempDir);
      const otherRoot = join(tempDir, 'other-project');
      await mkdir(join(otherRoot, '.cleo'), { recursive: true });
      await expect(
        linkMemoryToTask(otherRoot, 'decision', 'D-wrong', 'T1000', 'produced_by', tasksDb),
      ).rejects.toThrow('does not belong');
      expect(tasksDb.$client.isOpen).toBe(true);
    });

    it('rejects a replacement generation before accessing the retained database', async () => {
      const { linkMemoryToTask } = await import('../brain-links.js');
      const { getDb } = await import('../../store/sqlite.js');
      const tasksDb = await getDb(tempDir);
      const path = tasksDb.$client.location();
      await rename(path, `${path}.moved`);
      await writeFile(path, Buffer.alloc(0), { flag: 'wx' });
      await expect(
        linkMemoryToTask(tempDir, 'decision', 'D-replacement', 'T1000', 'produced_by', tasksDb),
      ).rejects.toThrow('replaced database generation');
      expect(tasksDb.$client.isOpen).toBe(true);
    });

    it('refuses a closed retained handle without reopening or assuming its schema', async () => {
      const { linkMemoryToTask } = await import('../brain-links.js');
      const { getDb } = await import('../../store/sqlite.js');
      const tasksDb = await getDb(tempDir);
      tasksDb.$client.close();
      await expect(
        linkMemoryToTask(tempDir, 'decision', 'D-closed', 'T1000', 'produced_by', tasksDb),
      ).rejects.toThrow('closed');
      expect(tasksDb.$client.isOpen).toBe(false);
    });

    it('reports missing retained schema without recreating it', async () => {
      const { linkMemoryToTask } = await import('../brain-links.js');
      const { getDb } = await import('../../store/sqlite.js');
      const tasksDb = await getDb(tempDir);
      tasksDb.$client.exec('DROP TABLE main.brain_memory_links');
      await expect(
        linkMemoryToTask(tempDir, 'decision', 'D-schema', 'T1000', 'produced_by', tasksDb),
      ).rejects.toThrow('lacks required brain_memory_links');
      expect(
        tasksDb.$client
          .prepare("SELECT name FROM main.sqlite_schema WHERE name = 'brain_memory_links'")
          .all(),
      ).toEqual([]);
    });

    it('should throw on empty memoryId or taskId', async () => {
      const { linkMemoryToTask } = await import('../brain-links.js');
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();

      await expect(
        linkMemoryToTask(tempDir, 'decision', '', 'T1000', 'produced_by'),
      ).rejects.toThrow('memoryId and taskId are required');

      await expect(
        linkMemoryToTask(tempDir, 'decision', 'D001', '', 'produced_by'),
      ).rejects.toThrow('memoryId and taskId are required');
    });
  });

  describe('unlinkMemoryFromTask', () => {
    it('should remove an existing link', async () => {
      const { linkMemoryToTask, unlinkMemoryFromTask, getMemoryLinks } = await import(
        '../brain-links.js'
      );
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();

      await linkMemoryToTask(tempDir, 'pattern', 'P001', 'T2000', 'applies_to');
      const beforeUnlink = await getMemoryLinks(tempDir, 'pattern', 'P001');
      expect(beforeUnlink).toHaveLength(1);

      await unlinkMemoryFromTask(tempDir, 'pattern', 'P001', 'T2000', 'applies_to');
      const afterUnlink = await getMemoryLinks(tempDir, 'pattern', 'P001');
      expect(afterUnlink).toHaveLength(0);
    });
  });

  describe('getTaskLinks', () => {
    it('should return all memory entries linked to a task', async () => {
      const { linkMemoryToTask, getTaskLinks } = await import('../brain-links.js');
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();

      await linkMemoryToTask(tempDir, 'decision', 'D001', 'T1000', 'produced_by');
      await linkMemoryToTask(tempDir, 'pattern', 'P001', 'T1000', 'applies_to');
      await linkMemoryToTask(tempDir, 'learning', 'L001', 'T1000', 'informed_by');

      const links = await getTaskLinks(tempDir, 'T1000');
      expect(links).toHaveLength(3);
    });

    it('should return empty array for task with no links', async () => {
      const { getTaskLinks } = await import('../brain-links.js');
      const { closeBrainDb, getBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();
      await getBrainDb(tempDir);

      const links = await getTaskLinks(tempDir, 'T9999');
      expect(links).toHaveLength(0);
    });
  });

  describe('getMemoryLinks', () => {
    it('should return all tasks linked to a memory entry', async () => {
      const { linkMemoryToTask, getMemoryLinks } = await import('../brain-links.js');
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();

      await linkMemoryToTask(tempDir, 'decision', 'D001', 'T1000', 'produced_by');
      await linkMemoryToTask(tempDir, 'decision', 'D001', 'T2000', 'applies_to');

      const links = await getMemoryLinks(tempDir, 'decision', 'D001');
      expect(links).toHaveLength(2);
    });
  });

  describe('bulkLink', () => {
    it('should create multiple links at once', async () => {
      const { bulkLink, getTaskLinks } = await import('../brain-links.js');
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();

      const result = await bulkLink(tempDir, [
        { memoryType: 'decision', memoryId: 'D001', taskId: 'T1000', linkType: 'produced_by' },
        { memoryType: 'pattern', memoryId: 'P001', taskId: 'T1000', linkType: 'applies_to' },
        { memoryType: 'learning', memoryId: 'L001', taskId: 'T1000', linkType: 'informed_by' },
      ]);

      expect(result.created).toBe(3);
      expect(result.skipped).toBe(0);

      const links = await getTaskLinks(tempDir, 'T1000');
      expect(links).toHaveLength(3);
    });

    it('should skip duplicate links in bulk', async () => {
      const { linkMemoryToTask, bulkLink } = await import('../brain-links.js');
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();

      await linkMemoryToTask(tempDir, 'decision', 'D001', 'T1000', 'produced_by');

      const result = await bulkLink(tempDir, [
        { memoryType: 'decision', memoryId: 'D001', taskId: 'T1000', linkType: 'produced_by' },
        { memoryType: 'pattern', memoryId: 'P001', taskId: 'T1000', linkType: 'applies_to' },
      ]);

      expect(result.created).toBe(1);
      expect(result.skipped).toBe(1);
    });
  });

  describe('graph edges (T16478)', () => {
    /** The store, holding one entry of each memory type. */
    async function seed() {
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');
      const accessor = await getBrainAccessor(tempDir);
      await accessor.addDecision({
        id: 'D001',
        type: 'architecture',
        decision: 'Keep one ledger',
        rationale: 'Two disagree',
        confidence: 'high',
      });
      await accessor.addPattern({
        id: 'P001',
        type: 'success',
        pattern: 'Small steps',
        context: 'Any',
        frequency: 1,
      });
      await accessor.addLearning({
        id: 'L001',
        insight: 'Ledgers drift',
        source: 'fixture',
        confidence: 0.8,
      });
      await accessor.addObservation({
        id: 'O-1',
        type: 'discovery',
        title: 'The ledger moved',
        sourceType: 'agent',
      });
      return { accessor, db: await store() };
    }

    async function store() {
      const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
      await getBrainDb(tempDir);
      const db = getBrainNativeDb(tempDir);
      if (!db) throw new Error('no store');
      return db;
    }

    /** What `memory related` shows for a node: neighbour, edge type and direction. */
    async function related(nodeId: string): Promise<string[]> {
      const { relatedBrainNodes } = await import('../graph-queries.js');
      return (await relatedBrainNodes(tempDir, nodeId))
        .map((r) => `${r.direction} ${r.edgeType} ${r.node.id}`)
        .sort();
    }

    it('shows a link of every memory type from both sides, whichever writer stored it', async () => {
      const { bulkLink, linkMemoryToTask, linkPrevalidatedMemoryToTask } = await import(
        '../brain-links.js'
      );
      const { traceBrainGraph } = await import('../graph-queries.js');
      const { accessor } = await seed();
      await linkMemoryToTask(tempDir, 'decision', 'D001', 'T1000', 'applies_to');
      await linkPrevalidatedMemoryToTask(tempDir, 'pattern', 'P001', 'T1000', 'informed_by');
      await bulkLink(tempDir, [
        { memoryType: 'learning', memoryId: 'L001', taskId: 'T1000', linkType: 'produced_by' },
      ]);
      await accessor.addLink({
        memoryType: 'observation',
        memoryId: 'O-1',
        taskId: 'T1000',
        linkType: 'produced_by',
      });

      expect(await related('task:T1000')).toEqual([
        'in applies_to decision:D001',
        'in informed_by pattern:P001',
        'in produced_by learning:L001',
        'in produced_by observation:O-1',
      ]);
      expect(await related('observation:O-1')).toEqual(['out produced_by task:T1000']);
      const traced = await traceBrainGraph(tempDir, 'decision:D001', 1);
      expect(traced.map((n) => [n.id, n.label])).toEqual([
        ['decision:D001', 'Keep one ledger'],
        ['task:T1000', 'T1000: Test task T1000'],
      ]);
    });

    it('unlink removes the edge the link made and no other', async () => {
      const { linkMemoryToTask, unlinkMemoryFromTask } = await import('../brain-links.js');
      const { writeGraphBatch } = await import('../graph-auto-populate.js');
      await seed();
      // Another writer's edge between the same nodes, stored before the link.
      await writeGraphBatch(
        tempDir,
        [],
        [
          {
            fromId: 'decision:D001',
            toId: 'task:T1000',
            edgeType: 'applies_to',
            provenance: 'manual',
          },
        ],
      );
      for (const type of ['applies_to', 'produced_by', 'informed_by'] as const)
        await linkMemoryToTask(tempDir, 'decision', 'D001', 'T1000', type);
      await linkMemoryToTask(tempDir, 'decision', 'D001', 'T2000', 'produced_by');

      await unlinkMemoryFromTask(tempDir, 'decision', 'D001', 'T1000', 'applies_to');
      await unlinkMemoryFromTask(tempDir, 'decision', 'D001', 'T1000', 'produced_by');

      expect(await related('decision:D001')).toEqual([
        'out applies_to task:T1000',
        'out informed_by task:T1000',
        'out produced_by task:T2000',
      ]);
    });

    it('never stores a contradicts edge, which would retire the linked entry', async () => {
      const { linkMemoryToTask, unlinkMemoryFromTask } = await import('../brain-links.js');
      await seed();
      await linkMemoryToTask(tempDir, 'learning', 'L001', 'T1000', 'contradicts');
      expect(await related('learning:L001')).toEqual(['out references task:T1000']);
      await unlinkMemoryFromTask(tempDir, 'learning', 'L001', 'T1000', 'contradicts');
      expect(await related('learning:L001')).toEqual([]);
    });

    it('stores neither the link nor the edge when one of them fails', async () => {
      const { accessor, db } = await seed();
      db.exec(`CREATE TEMP TRIGGER refuse_edge BEFORE INSERT ON main.brain_page_edges
        BEGIN SELECT RAISE(ABORT, 'refused'); END`);
      await expect(
        accessor.addLink({
          memoryType: 'decision',
          memoryId: 'D001',
          taskId: 'T1000',
          linkType: 'applies_to',
        }),
      ).rejects.toThrow('refused');
      db.exec('DROP TRIGGER temp.refuse_edge');
      expect(await accessor.getLinksForTask('T1000')).toEqual([]);
    });

    it('shows older links from their own rows, once, and writes nothing', async () => {
      const { traceBrainGraph } = await import('../graph-queries.js');
      const { linkMemoryToTask } = await import('../brain-links.js');
      const { db } = await seed();
      // As an older release left them: link rows without edges.
      db.exec(`
        INSERT INTO main.brain_memory_links (memory_type, memory_id, task_id, link_type) VALUES
          ('decision', 'D001', 'T1000', 'applies_to'),
          ('decision', 'D001', 'T2000', 'applies_to'),
          ('observation', 'O-1', 'T1000', 'produced_by'),
          ('learning', 'L001', 'T1000', 'applies_to'),
          ('pattern', 'P-gone', 'T1000', 'applies_to'),
          ('decision', 'D001', 'T-gone', 'applies_to');
        UPDATE main.brain_learnings SET invalid_at = '2026-01-01 00:00:00' WHERE id = 'L001';`);
      const stored = () => [
        db.prepare('SELECT * FROM main.brain_page_nodes ORDER BY id').all(),
        db.prepare('SELECT * FROM main.brain_page_edges ORDER BY from_id, to_id').all(),
      ];
      const before = stored();
      db.exec('PRAGMA query_only = 1');
      try {
        expect(await related('task:T1000')).toEqual([
          'in applies_to decision:D001',
          'in produced_by observation:O-1',
        ]);
        expect(await related('decision:D001')).toEqual([
          'out applies_to task:T1000',
          'out applies_to task:T2000',
        ]);
        const traced = await traceBrainGraph(tempDir, 'observation:O-1', 3);
        expect(traced.map((n) => [n.depth, n.id, n.label])).toEqual([
          [0, 'observation:O-1', 'The ledger moved'],
          [1, 'task:T1000', 'T1000: Test task T1000'],
          [2, 'decision:D001', 'Keep one ledger'],
          [3, 'task:T2000', 'T2000: Test task T2000'],
        ]);
        expect(await traceBrainGraph(tempDir, 'learning:L001', 1)).toEqual([]);
      } finally {
        db.exec('PRAGMA query_only = 0');
      }
      expect(stored()).toEqual(before);

      // Every step of a trace searches an index, none scans the links per path.
      let asked = '';
      const original = db.prepare.bind(db);
      const prepare = vi.spyOn(db, 'prepare').mockImplementation((text) => {
        if (text.includes('RECURSIVE')) asked = text;
        return original(text);
      });
      await traceBrainGraph(tempDir, 'task:T1000', 3, db);
      prepare.mockRestore();
      const steps = db
        .prepare(`EXPLAIN QUERY PLAN ${asked}`)
        .all('task:T1000', 3)
        .map((row) =>
          /^SEARCH ([el]) USING (?:COVERING )?INDEX \w+ \((.*)\)$/.exec(String(row['detail'])),
        )
        .filter((found) => found && /from_id|to_id|memory_id|task_id/.test(found[2] ?? ''))
        .map((found) => found?.slice(1).join(' '));
      expect(steps).toEqual(
        expect.arrayContaining([
          'e from_id=?',
          'e to_id=?',
          'l memory_type=? AND memory_id=?',
          'l task_id=?',
        ]),
      );

      // A link with a stored edge is shown once, beside one without.
      await linkMemoryToTask(tempDir, 'decision', 'D001', 'T1000', 'informed_by');
      expect(await related('decision:D001')).toEqual([
        'out applies_to task:T1000',
        'out applies_to task:T2000',
        'out informed_by task:T1000',
      ]);
    });

    it('hides an edge whose link is gone, as an older release leaves it', async () => {
      const { traceBrainGraph, contextBrainNode } = await import('../graph-queries.js');
      const { getImpact } = await import('../brain-page-nodes.js');
      const { memoryGraphNeighbors, memoryGraphShow } = await import('../engine-compat.js');
      const { linkMemoryToTask } = await import('../brain-links.js');
      const { db } = await seed();
      const from = { nodeId: 'learning:L001' };
      const shown = async () => [
        (await getImpact(tempDir, 'task:T1000', { direction: 'upstream' })).map((n) => n.id),
        (await memoryGraphNeighbors(from, tempDir)).data,
        (await memoryGraphShow(from, tempDir)).data,
        await related('task:T1000'),
        (await traceBrainGraph(tempDir, 'task:T1000', 1)).map((n) => n.id),
        (await contextBrainNode(tempDir, 'task:T1000'))?.inEdges.map((e) => e.fromId),
      ];
      await linkMemoryToTask(tempDir, 'learning', 'L001', 'T1000', 'contradicts');
      expect(await shown()).toEqual([
        ['task:T1000', 'learning:L001'],
        expect.objectContaining({ total: 1 }),
        expect.objectContaining({ edges: [expect.objectContaining({ toId: 'task:T1000' })] }),
        ['in references learning:L001'],
        ['task:T1000', 'learning:L001'],
        ['learning:L001'],
      ]);
      // An older release, or one that synced, removes the link alone.
      db.exec('DELETE FROM main.brain_memory_links');
      expect(db.prepare('SELECT 1 FROM main.brain_page_edges').all()).toHaveLength(1);
      expect(await shown()).toEqual([
        ['task:T1000'],
        { neighbors: [], total: 0 },
        expect.objectContaining({ edges: [] }),
        [],
        ['task:T1000'],
        [],
      ]);
    });

    it('an edge added by hand takes over the one a link made', async () => {
      const { linkMemoryToTask, unlinkMemoryFromTask } = await import('../brain-links.js');
      const { accessor } = await seed();
      await linkMemoryToTask(tempDir, 'decision', 'D001', 'T1000', 'applies_to');
      const edge = {
        fromId: 'decision:D001',
        toId: 'task:T1000',
        edgeType: 'applies_to',
        weight: 0.4,
      } as const;
      expect(await accessor.addPageEdge(edge)).toMatchObject({ weight: 0.4, provenance: null });
      await expect(accessor.addPageEdge(edge)).rejects.toThrow();
      await unlinkMemoryFromTask(tempDir, 'decision', 'D001', 'T1000', 'applies_to');
      expect(await related('decision:D001')).toEqual(['out applies_to task:T1000']);
    });

    it.each([
      'link first',
      'link last',
    ])('unlink keeps an edge evidence and a decision-store also stand for: %s', async (order) => {
      const { linkMemoryToTask, unlinkMemoryFromTask } = await import('../brain-links.js');
      const { storeDecision } = await import('../decisions.js');
      const { writeGraphBatch } = await import('../graph-auto-populate.js');
      const { accessor, db } = await seed();
      const other = {
        type: 'architecture',
        decision: 'Number the pages',
        rationale: 'Pages get lost',
        confidence: 'high',
      } as const;
      const { id } = await accessor.addDecision({ id: 'D002', ...other });
      const link = async () => {
        for (const entry of ['D001', id])
          await linkMemoryToTask(tempDir, 'decision', entry, 'T1000', 'applies_to');
      };
      if (order === 'link first') await link();
      // What `verify` writes for a `decision:` atom.
      await writeGraphBatch(
        tempDir,
        [],
        [
          {
            fromId: 'decision:D001',
            toId: 'task:T1000',
            edgeType: 'applies_to',
            provenance: 'evidence:verify',
          },
        ],
      );
      const again = await storeDecision(tempDir, { ...other, contextTaskId: 'T1000' });
      expect(again.id).toBe(id);
      if (order === 'link last') await link();

      for (const entry of ['D001', id])
        await unlinkMemoryFromTask(tempDir, 'decision', entry, 'T1000', 'applies_to');

      expect(await accessor.getLinksForTask('T1000')).toEqual([]);
      expect(await related('task:T1000')).toEqual([
        'in applies_to decision:D001',
        'in applies_to decision:D002',
      ]);
      // The node a link made first still got what the later writer knows of it.
      expect(
        db
          .prepare(
            "SELECT metadata_json IS NOT NULL AS has FROM main.brain_page_nodes WHERE id = 'decision:D002'",
          )
          .get(),
      ).toEqual({ has: 1 });
    });
  });

  describe('orphan reconciliation (T14395)', () => {
    it('the db-substrate I1 remedy removes the link I1 reported', async () => {
      const { linkMemoryToTask } = await import('../brain-links.js');
      const { reconcileOrphanedRefs } = await import('../../store/cross-db-cleanup.js');
      const { walkCrossDbInvariants } = await import('../../doctor/db-substrate.js');
      const { getDb } = await import('../../store/sqlite.js');
      const { tasks } = await import('../../store/tasks-schema.js');
      const { eq } = await import('drizzle-orm');
      const i1Of = () => walkCrossDbInvariants(tempDir).find((r) => r.invariant === 'I1');

      await linkMemoryToTask(tempDir, 'decision', 'D-kept', 'T1000', 'produced_by');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');
      await (await getBrainAccessor(tempDir)).addDecision({
        id: 'D-orphan',
        type: 'architecture',
        decision: 'Linked to a task that goes',
        rationale: 'Fixture',
        confidence: 'high',
      });
      await linkMemoryToTask(tempDir, 'decision', 'D-orphan', 'T9999', 'produced_by');
      expect(i1Of()?.orphanCount).toBe(0);

      // The task row goes without its cleanup hook, leaving the link behind.
      const db = await getDb(tempDir);
      await db.delete(tasks).where(eq(tasks.id, 'T9999')).run();
      const before = i1Of();
      expect(before?.sample).toEqual(['T9999']);
      expect(before?.suggestedFix).toContain('`cleo brain maintenance`');

      // The reconciliation step of `cleo brain maintenance`.
      const result = await reconcileOrphanedRefs(tempDir);

      expect(result.linksRemoved).toBe(1);
      const after = i1Of();
      expect(after?.skipped).toBe(false);
      expect(after?.orphanCount).toBe(0);
      const kept = db.$client
        .prepare('SELECT task_id FROM main.brain_memory_links ORDER BY task_id')
        .all();
      expect(kept.map((r) => r['task_id'])).toEqual(['T1000']);
      // The link's graph edge goes with it (T16478).
      expect(
        db.$client.prepare("SELECT 1 FROM main.brain_page_edges WHERE to_id = 'task:T9999'").all(),
      ).toEqual([]);
    });
  });

  describe('convenience methods', () => {
    it('getLinkedDecisions should return full decision rows', async () => {
      const { linkMemoryToTask, getLinkedDecisions } = await import('../brain-links.js');
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');
      closeBrainDb();

      const accessor = await getBrainAccessor(tempDir);
      await accessor.addDecision({
        id: 'D001',
        type: 'architecture',
        decision: 'Use SQLite',
        rationale: 'Embedded DB',
        confidence: 'high',
      });
      await linkMemoryToTask(tempDir, 'decision', 'D001', 'T1000', 'produced_by');

      const decisions = await getLinkedDecisions(tempDir, 'T1000');
      expect(decisions).toHaveLength(1);
      expect(decisions[0].id).toBe('D001');
      expect(decisions[0].decision).toBe('Use SQLite');
    });

    it('getLinkedPatterns should return full pattern rows', async () => {
      const { linkMemoryToTask, getLinkedPatterns } = await import('../brain-links.js');
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');
      closeBrainDb();

      const accessor = await getBrainAccessor(tempDir);
      await accessor.addPattern({
        id: 'P001',
        type: 'workflow',
        pattern: 'Validate input first',
        context: 'API handlers',
        frequency: 3,
      });
      await linkMemoryToTask(tempDir, 'pattern', 'P001', 'T1000', 'applies_to');

      const patterns = await getLinkedPatterns(tempDir, 'T1000');
      expect(patterns).toHaveLength(1);
      expect(patterns[0].id).toBe('P001');
      expect(patterns[0].pattern).toBe('Validate input first');
    });

    it('getLinkedLearnings should return full learning rows', async () => {
      const { linkMemoryToTask, getLinkedLearnings } = await import('../brain-links.js');
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');
      closeBrainDb();

      const accessor = await getBrainAccessor(tempDir);
      await accessor.addLearning({
        id: 'L001',
        insight: 'Atomic writes are essential',
        source: 'T4500',
        confidence: 0.9,
        actionable: true,
      });
      await linkMemoryToTask(tempDir, 'learning', 'L001', 'T1000', 'informed_by');

      const learnings = await getLinkedLearnings(tempDir, 'T1000');
      expect(learnings).toHaveLength(1);
      expect(learnings[0].id).toBe('L001');
      expect(learnings[0].insight).toBe('Atomic writes are essential');
    });

    it('should return empty array when no linked entries exist', async () => {
      const { getLinkedDecisions, getLinkedPatterns, getLinkedLearnings } = await import(
        '../brain-links.js'
      );
      const { closeBrainDb, getBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();
      await getBrainDb(tempDir);

      const decisions = await getLinkedDecisions(tempDir, 'T9999');
      const patterns = await getLinkedPatterns(tempDir, 'T9999');
      const learnings = await getLinkedLearnings(tempDir, 'T9999');

      expect(decisions).toHaveLength(0);
      expect(patterns).toHaveLength(0);
      expect(learnings).toHaveLength(0);
    });
  });
});
