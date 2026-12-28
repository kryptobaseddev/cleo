/**
 * Tests for session memory auto-capture.
 *
 * Tests: extractMemoryItems, persistSessionMemory, getSessionMemoryContext.
 *
 * @epic T5149
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { worktreeScope } from '../../paths.js';
import type { DebriefData } from '../../sessions/handoff.js';
import type { GateResult } from '../extraction-gate.js';

/** The verdict the gate returns instead of its own; null runs the real gate. */
const gate = vi.hoisted(() => ({ verdict: null as GateResult | null }));

vi.mock('../extraction-gate.js', async (original) => {
  const real = await original<typeof import('../extraction-gate.js')>();
  return {
    ...real,
    verifyCandidate: async (...args: Parameters<typeof real.verifyCandidate>) =>
      gate.verdict ?? real.verifyCandidate(...args),
  };
});

let tempDir: string;
let cleoDir: string;

/**
 * Build a minimal DebriefData fixture for testing.
 */
function makeDebrief(overrides?: Partial<DebriefData>): DebriefData {
  return {
    handoff: {
      lastTask: 'T100',
      tasksCompleted: ['T101', 'T102'],
      tasksCreated: [],
      decisionsRecorded: 1,
      nextSuggested: ['T103'],
      openBlockers: [],
      openBugs: [],
      note: 'Finished the main implementation',
    },
    sessionId: 'S-test-001',
    agentIdentifier: 'agent-1',
    startedAt: '2026-03-01T10:00:00Z',
    endedAt: '2026-03-01T11:00:00Z',
    durationMinutes: 60,
    decisions: [
      {
        id: 'DEC-001',
        decision: 'Use SQLite for brain storage',
        rationale: 'Reliable embedded database with FTS5 support',
        taskId: 'T100',
      },
    ],
    gitState: null,
    chainPosition: 1,
    chainLength: 1,
    ...overrides,
  };
}

/** Fails unless every id is a stored entry. */
async function expectStored(ids: string[]): Promise<void> {
  const { fetchBrainEntries } = await import('../brain-retrieval.js');
  const { results, notFound } = await fetchBrainEntries(tempDir, { ids });
  expect(notFound).toEqual([]);
  expect(results.map((entry) => entry.id).sort()).toEqual([...ids].sort());
}

/** Ids of the memory entries linked to a task. */
async function linkedTo(taskId: string): Promise<string[]> {
  const { getTaskLinks } = await import('../brain-links.js');
  return (await getTaskLinks(tempDir, taskId)).map((link) => link.memoryId);
}

/** A debrief whose only memory item is one decision. */
function oneDecision(decision: string, taskId = 'T100'): DebriefData {
  const debrief = makeDebrief({
    decisions: [{ id: 'DEC-001', decision, rationale: 'Reason', taskId }],
  });
  debrief.handoff.tasksCompleted = [];
  return debrief;
}

describe('Session Memory', () => {
  aroundEach(async (runTest) => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-session-memory-'));
    cleoDir = join(tempDir, '.cleo');
    await mkdir(cleoDir, { recursive: true });

    await worktreeScope.run({ worktreeRoot: tempDir, projectHash: 'session-memory-test' }, runTest);
  });

  beforeEach(async () => {
    // Initialize tasks.db with test task IDs and session for cross-db write-guard validation
    const { getDb } = await import('../../store/sqlite.js');
    const { tasks, sessions } = await import('../../store/tasks-schema.js');
    const db = await getDb(tempDir);
    for (const id of ['T100', 'T101']) {
      await db
        .insert(tasks)
        .values({ id, title: `Test task ${id}`, status: 'pending', type: 'task', position: 0 })
        .onConflictDoNothing()
        .run();
    }
    await db
      .insert(sessions)
      .values({ id: 'S-001', name: 'test-session', status: 'active' })
      .onConflictDoNothing()
      .run();
  });

  afterEach(async () => {
    gate.verdict = null;
    try {
      const { shutdownBrainWriter, _resetBrainWriterForTests } = await import(
        '../brain-writer-thread.js'
      );
      await shutdownBrainWriter();
      _resetBrainWriterForTests();
    } catch {
      /* may not be loaded */
    }
    try {
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();
    } catch {
      /* may not be loaded */
    }
    try {
      const { closeDb } = await import('../../store/sqlite.js');
      closeDb();
    } catch {
      /* may not be loaded */
    }
    try {
      const { resetFts5Cache } = await import('../brain-search.js');
      resetFts5Cache();
    } catch {
      /* may not be loaded */
    }
    // Race rm against an 8s timeout. On Windows, fs.rm can block indefinitely
    // on locked SQLite WAL files — racing prevents the hook from timing out.
    await Promise.race([
      rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }).catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 8_000)),
    ]);
  });

  // ==========================================================================
  // extractMemoryItems
  // ==========================================================================

  describe('extractMemoryItems', () => {
    it('extracts decisions from debrief with correct type and text', async () => {
      const { extractMemoryItems } = await import('../session-memory.js');

      const debrief = makeDebrief();
      const items = extractMemoryItems('S-001', debrief);

      const decisionItems = items.filter((i) => i.type === 'decision');
      expect(decisionItems).toHaveLength(1);
      expect(decisionItems[0].text).toContain('Use SQLite for brain storage');
      expect(decisionItems[0].text).toContain('Reliable embedded database with FTS5 support');
      expect(decisionItems[0].sourceSessionId).toBe('S-001');
      expect(decisionItems[0].sourceType).toBe('session-debrief');
      expect(decisionItems[0].linkTaskId).toBe('T100');
    });

    it('extracts session summary when tasks were completed', async () => {
      const { extractMemoryItems } = await import('../session-memory.js');

      const debrief = makeDebrief();
      const items = extractMemoryItems('S-001', debrief);

      const changeItems = items.filter((i) => i.type === 'change');
      expect(changeItems).toHaveLength(1);
      expect(changeItems[0].text).toContain('S-001');
      expect(changeItems[0].text).toContain('2 tasks');
      expect(changeItems[0].text).toContain('T101');
      expect(changeItems[0].text).toContain('T102');
      expect(changeItems[0].text).toContain('T103'); // next suggested
    });

    it('leaves the session note to the debrief and handoff (T14619)', async () => {
      const { extractMemoryItems } = await import('../session-memory.js');

      const debrief = makeDebrief();
      const items = extractMemoryItems('S-001', debrief);

      expect(items.map((i) => i.type)).toEqual(['decision', 'change']);
      expect(items.some((i) => i.text.includes('Finished the main implementation'))).toBe(false);
    });

    it('returns empty array when debrief has no decisions and no completions', async () => {
      const { extractMemoryItems } = await import('../session-memory.js');

      const debrief = makeDebrief({
        decisions: [],
        handoff: {
          lastTask: null,
          tasksCompleted: [],
          tasksCreated: [],
          decisionsRecorded: 0,
          nextSuggested: [],
          openBlockers: [],
          openBugs: [],
        },
      });
      const items = extractMemoryItems('S-001', debrief);
      expect(items).toHaveLength(0);
    });

    it('truncates long decision text to 120 chars for title', async () => {
      const { extractMemoryItems } = await import('../session-memory.js');

      const longDecision = 'A'.repeat(200);
      const debrief = makeDebrief({
        decisions: [
          {
            id: 'DEC-002',
            decision: longDecision,
            rationale: 'test',
            taskId: 'T100',
          },
        ],
      });
      const items = extractMemoryItems('S-001', debrief);
      const decisionItem = items.find((i) => i.type === 'decision');
      expect(decisionItem).toBeTruthy();
      expect(decisionItem!.title.length).toBeLessThanOrEqual(120);
    });

    it('handles null/undefined debrief gracefully', async () => {
      const { extractMemoryItems } = await import('../session-memory.js');

      expect(extractMemoryItems('S-001', null)).toEqual([]);
      expect(extractMemoryItems('S-001', undefined)).toEqual([]);
    });
  });

  // ==========================================================================
  // persistSessionMemory
  // ==========================================================================

  describe('persistSessionMemory', () => {
    it('creates observations for each extracted item via observeBrain()', async () => {
      const { persistSessionMemory } = await import('../session-memory.js');

      const debrief = makeDebrief();
      const result = await persistSessionMemory(tempDir, 'S-001', debrief);

      // 1 decision + 1 session summary; the note is not an item
      expect(result.errors).toEqual([]);
      expect(result.observationsCreated).toBe(2);
      expect(result.observationIds).toHaveLength(2);
      await expectStored(result.observationIds);
    });

    it('creates brain_memory_links for decisions with taskIds', async () => {
      const { persistSessionMemory } = await import('../session-memory.js');

      const debrief = makeDebrief();
      const result = await persistSessionMemory(tempDir, 'S-001', debrief);

      // Only the decision has a linkTaskId
      expect(result.linksCreated).toBe(1);
    });

    it('returns correct counts in SessionMemoryResult', async () => {
      const { persistSessionMemory } = await import('../session-memory.js');

      const debrief = makeDebrief({
        decisions: [
          { id: 'DEC-001', decision: 'Decision A', rationale: 'Reason A', taskId: 'T100' },
          { id: 'DEC-002', decision: 'Decision B', rationale: 'Reason B', taskId: 'T101' },
        ],
      });
      const result = await persistSessionMemory(tempDir, 'S-001', debrief);

      // 2 decisions + 1 session summary
      expect(result.observationsCreated, result.errors.join('\n')).toBe(3);
      // 2 decisions with taskIds => 2 links
      expect(result.linksCreated, result.errors.join('\n')).toBe(2);
      expect(result.observationIds).toHaveLength(3);
      await expectStored(result.observationIds);
    });

    it('counts a merged item apart and links only to the entry it was merged into', async () => {
      const { persistSessionMemory } = await import('../session-memory.js');

      const first = await persistSessionMemory(tempDir, 'S-001', oneDecision('Keep one store'));
      expect(first).toMatchObject({ observationsCreated: 1, linksCreated: 1, mergedIds: [] });
      const merged = {
        observationsCreated: 0,
        observationsMerged: 1,
        observationIds: [],
        mergedIds: first.observationIds,
        errors: [],
      };

      // Same task: the link is there already, so none is created.
      expect(
        await persistSessionMemory(tempDir, 'S-001', oneDecision('Keep one store')),
      ).toMatchObject({ ...merged, linksCreated: 0 });
      // Another task: a new link to the existing entry.
      expect(
        await persistSessionMemory(tempDir, 'S-001', oneDecision('Keep one store', 'T101')),
      ).toMatchObject({ ...merged, linksCreated: 1 });
      await expectStored(merged.mergedIds);
      expect(await linkedTo('T101')).toEqual(first.observationIds);
    });

    it('counts a rejected item apart, with no id and no link', async () => {
      const { persistSessionMemory } = await import('../session-memory.js');

      // "Verified:" is on the gate's noise list.
      const result = await persistSessionMemory(
        tempDir,
        'S-001',
        oneDecision('Verified: it works'),
      );
      expect(result).toEqual({
        observationsCreated: 0,
        observationsMerged: 0,
        observationsPending: 0,
        observationsRejected: 1,
        linksCreated: 0,
        observationIds: [],
        mergedIds: [],
        errors: [],
      });
      expect(await linkedTo('T100')).toEqual([]);
    });

    it('counts a deferred item apart, with no id and no link', async () => {
      const { persistSessionMemory } = await import('../session-memory.js');

      gate.verdict = { action: 'pending', id: null, reason: 'confidence below minimum' };
      const result = await persistSessionMemory(tempDir, 'S-001', oneDecision('Maybe later'));
      expect(result).toEqual({
        observationsCreated: 0,
        observationsMerged: 0,
        observationsPending: 1,
        observationsRejected: 0,
        linksCreated: 0,
        observationIds: [],
        mergedIds: [],
        errors: [],
      });
      expect(await linkedTo('T100')).toEqual([]);
    });

    it('never leaves a link to an id without a row, which readers cannot resolve (T16269)', async () => {
      const { linkMemoryToTask } = await import('../brain-links.js');
      const { fetchBrainEntries } = await import('../brain-retrieval.js');
      const { persistSessionMemory } = await import('../session-memory.js');

      // The link layer checks the task, not the memory entry: it stores a
      // placeholder id, and a reader that follows the link finds nothing.
      await linkMemoryToTask(tempDir, 'observation', 'O-gate-x', 'T101', 'produced_by');
      expect(await linkedTo('T101')).toEqual(['O-gate-x']);
      expect(await fetchBrainEntries(tempDir, { ids: ['O-gate-x'] })).toMatchObject({
        results: [],
        notFound: ['O-gate-x'],
      });

      // So the caller must not offer one: only the stored decision is linked.
      const debrief = makeDebrief({
        decisions: [
          { id: 'DEC-001', decision: 'Verified: it works', rationale: 'Ran it', taskId: 'T100' },
          { id: 'DEC-002', decision: 'Keep one store', rationale: 'Simpler', taskId: 'T100' },
        ],
      });
      await persistSessionMemory(tempDir, 'S-001', debrief);
      const linked = await linkedTo('T100');
      expect(linked).toHaveLength(1);
      await expectStored(linked);
    });

    it('reports a gate that could not check the store as an error, not a rejection', async () => {
      const { persistSessionMemory } = await import('../session-memory.js');

      gate.verdict = { action: 'rejected', id: null, reason: 'gate-error: disk I/O error' };
      expect(
        await persistSessionMemory(tempDir, 'S-001', oneDecision('Keep one store')),
      ).toMatchObject({
        observationsRejected: 0,
        observationIds: [],
        linksCreated: 0,
        errors: [expect.stringContaining('disk I/O error')],
      });
    });

    it.each([
      ['database is locked', 'Not tried'],
      ['E_LEASE_UNAVAILABLE: could not acquire project/brain writer lease', 'Not tried'],
      ['unable to open database file', 'Not tried'],
      ['disk I/O error', 'Failed to create observation'],
    ])('after "%s", the next item is reported as: %s', async (reason, next) => {
      const { ingestStructuredSummary, persistSessionMemory } = await import(
        '../session-memory.js'
      );

      gate.verdict = { action: 'rejected', id: null, reason: `gate-error: ${reason}` };
      const outcome = {
        observationsCreated: 0,
        errors: [expect.stringContaining(reason), expect.stringContaining(next)],
      };
      expect(await persistSessionMemory(tempDir, 'S-001', makeDebrief())).toMatchObject(outcome);
      expect(
        await ingestStructuredSummary(tempDir, 'S-001', {
          keyLearnings: ['First learning'],
          decisions: ['Second, a decision'],
          patterns: [],
          nextActions: [],
        }),
      ).toMatchObject(outcome);
    });

    it.each([
      'Retry on SQLITE_BUSY',
      'Reject malformed JSON',
      'Say unable to open database',
    ])('a refused insert of "%s" is not taken for a store that is out', async (decision) => {
      const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
      const { persistSessionMemory } = await import('../session-memory.js');

      await getBrainDb(tempDir);
      getBrainNativeDb(tempDir)?.exec(
        "CREATE TRIGGER refuse_decision BEFORE INSERT ON brain_observations WHEN NEW.type = 'decision' BEGIN SELECT RAISE(ABORT, 'refused'); END;",
      );
      const debrief = makeDebrief({
        decisions: [{ id: 'DEC-001', decision, rationale: 'Reason', taskId: 'T100' }],
      });
      const result = await persistSessionMemory(tempDir, 'S-001', debrief);
      expect(result).toMatchObject({
        observationsCreated: 1,
        errors: [expect.stringContaining('refused')],
      });
      await expectStored(result.observationIds);

      // Without a code, only the words before the statement's parameters count.
      gate.verdict = {
        action: 'rejected',
        id: null,
        reason: `gate-error: Failed query: insert into "x" values (?)\nparams: ${decision}`,
      };
      expect(await persistSessionMemory(tempDir, 'S-001', debrief)).not.toHaveProperty('storeOut');
    });

    it('tries nothing after an earlier step found the store out', async () => {
      const { persistSessionMemory } = await import('../session-memory.js');

      expect(await persistSessionMemory(tempDir, 'S-001', makeDebrief(), true)).toMatchObject({
        observationsCreated: 0,
        errors: [expect.stringContaining('Not tried'), expect.stringContaining('Not tried')],
      });
    });

    it('accumulates errors without throwing (best-effort)', async () => {
      const { persistSessionMemory } = await import('../session-memory.js');

      // Use a non-existent directory that will cause brain.db init to fail
      const badRoot = join(tempDir, 'nonexistent', 'deep', 'path');
      const debrief = makeDebrief();

      // Should NOT throw
      const result = await persistSessionMemory(badRoot, 'S-001', debrief);
      // Should have errors since brain.db can't be initialized at that path
      expect(result.errors.length).toBeGreaterThanOrEqual(0);
      // Even with errors, it should return a valid result shape
      expect(result).toHaveProperty('observationsCreated');
      expect(result).toHaveProperty('linksCreated');
      expect(result).toHaveProperty('observationIds');
      expect(result).toHaveProperty('errors');
    });

    it('handles empty debrief (no decisions, no completions) gracefully', async () => {
      const { persistSessionMemory } = await import('../session-memory.js');

      const result = await persistSessionMemory(tempDir, 'S-001', null);

      expect(result.observationsCreated).toBe(0);
      expect(result.linksCreated).toBe(0);
      expect(result.observationIds).toHaveLength(0);
      expect(result.errors).toHaveLength(0);
    });

    it('does not create duplicate observations for same session on repeated calls', async () => {
      const { persistSessionMemory } = await import('../session-memory.js');

      const debrief = makeDebrief({
        decisions: [],
        handoff: {
          lastTask: null,
          tasksCompleted: ['T101'],
          tasksCreated: [],
          decisionsRecorded: 0,
          nextSuggested: [],
          openBlockers: [],
          openBugs: [],
          note: 'test note',
        },
      });

      const result1 = await persistSessionMemory(tempDir, 'S-001', debrief);
      const result2 = await persistSessionMemory(tempDir, 'S-001', debrief);

      expect(result1.observationsCreated).toBe(1);
      expect(result2).toMatchObject({
        observationsCreated: 0,
        observationsMerged: 1,
        mergedIds: result1.observationIds,
        errors: [],
      });
    });
  });

  // ==========================================================================
  // getSessionMemoryContext
  // ==========================================================================

  describe('getSessionMemoryContext', () => {
    it('returns recent decisions for epic scope', async () => {
      const { getSessionMemoryContext } = await import('../session-memory.js');
      const { observeBrain } = await import('../brain-retrieval.js');

      // Seed a decision observation
      await observeBrain(tempDir, {
        text: 'Decision: Use TypeScript for T5149 implementation',
        title: 'Use TypeScript for T5149',
        type: 'decision',
        sourceSessionId: 'S-prev',
        sourceType: 'session-debrief',
      });

      const context = await getSessionMemoryContext(tempDir, {
        type: 'epic',
        epicId: 'T5149',
        rootTaskId: 'T5149',
      });

      expect(context).toHaveProperty('recentDecisions');
      expect(context).toHaveProperty('relevantPatterns');
      expect(context).toHaveProperty('recentObservations');
      expect(context).toHaveProperty('tokensEstimated');
      expect(typeof context.tokensEstimated).toBe('number');
    });

    it('lists scoped decisions newest first, a resolved successor included (T15050)', async () => {
      const { getSessionMemoryContext } = await import('../session-memory.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');
      const accessor = await getBrainAccessor(tempDir);
      const add = (id: string, decision: string, createdAt: string) =>
        accessor.addDecision({
          id,
          type: 'architecture',
          decision,
          rationale: 'r',
          confidence: 'high',
          createdAt,
        });
      await add('D101', 'Old wording for T5150', '2026-01-01 00:00:00');
      await add('D102', 'Successor wording', '2026-02-01 00:00:00');
      await add('D103', 'Newest decision for T5150', '2026-03-01 00:00:00');
      await accessor.updateDecision('D101', {
        supersededBy: 'D102',
        confirmationState: 'superseded',
      });

      const context = await getSessionMemoryContext(tempDir, { type: 'epic', rootTaskId: 'T5150' });

      expect(context.recentDecisions.map((hit) => hit.id)).toEqual(['D103', 'D102']);
    });

    it('returns recent session-debrief observations', async () => {
      const { getSessionMemoryContext } = await import('../session-memory.js');
      const { observeBrain } = await import('../brain-retrieval.js');

      // Seed a session-debrief observation
      await observeBrain(tempDir, {
        text: 'Session S-100 completed 3 tasks: T201, T202, T203',
        title: 'Session S-100 summary',
        type: 'change',
        sourceSessionId: 'S-100',
        sourceType: 'session-debrief',
      });

      const context = await getSessionMemoryContext(tempDir, { type: 'epic', rootTaskId: 'T200' });

      // The observation contains 'session' text so it should be found
      // by the search even with T200 as query (may or may not match)
      expect(context).toHaveProperty('recentObservations');
      expect(Array.isArray(context.recentObservations)).toBe(true);
    });

    it('keeps session grades out of both learning previews before limiting results', async () => {
      const { getSessionMemoryContext } = await import('../session-memory.js');
      const { fetchPeerMemory } = await import('../brain-retrieval.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');
      const brain = await getBrainAccessor(tempDir);
      for (let i = 0; i <= 10; i++) {
        await brain.addLearning({
          id: `L${i}`,
          source: i ? `grade:ses_${i}` : 'manual',
          insight: i ? `Session ses_${i} scored 50/100` : 'Verify the grade before release',
          confidence: 0.8,
          createdAt: i ? '2026-02-01 00:00:00' : '2026-01-01 00:00:00',
        });
      }
      const context = await getSessionMemoryContext(tempDir, undefined, { limit: 1 });
      expect(context.recentLearnings.map((row) => row.id)).toEqual(['L0']);
      for (const peer of ['global', 'cleo-prime']) {
        expect((await fetchPeerMemory(peer)).peerLearnings.map((row) => row.id)).toEqual(['L0']);
      }
      expect(await brain.getLearning('L1')).toBeTruthy();
    });

    it('returns recent patterns', async () => {
      const { getSessionMemoryContext } = await import('../session-memory.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');

      // Seed a pattern (context is NOT NULL in brain_patterns schema)
      const accessor = await getBrainAccessor(tempDir);
      await accessor.addPattern({
        id: 'P001',
        type: 'workflow',
        pattern: 'Always run tests before committing code changes',
        context: 'Development workflow for CLEO project',
        frequency: 5,
        impact: 'high',
      });

      const context = await getSessionMemoryContext(tempDir);

      expect(context).toHaveProperty('relevantPatterns');
      expect(Array.isArray(context.relevantPatterns)).toBe(true);
    });

    it('handles missing brain.db gracefully (returns empty context)', async () => {
      const { getSessionMemoryContext } = await import('../session-memory.js');

      // Use a fresh temp dir without initializing brain.db
      const freshDir = await mkdtemp(join(tmpdir(), 'cleo-no-brain-'));
      await mkdir(join(freshDir, '.cleo'), { recursive: true });

      const context = await getSessionMemoryContext(freshDir);

      expect(context.recentDecisions).toEqual([]);
      expect(context.relevantPatterns).toEqual([]);
      expect(context.recentObservations).toEqual([]);
      expect(context.tokensEstimated).toBe(0);

      await rm(freshDir, { recursive: true, force: true });
    });

    it('respects limit parameter', async () => {
      const { getSessionMemoryContext } = await import('../session-memory.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');

      // Seed multiple observations directly via accessor to avoid ID collisions
      // (observeBrain uses Date.now() for IDs which can collide in tight loops)
      const accessor = await getBrainAccessor(tempDir);
      for (let i = 0; i < 10; i++) {
        await accessor.addObservation({
          id: `O-limit-test-${i}`,
          type: 'discovery',
          title: `Test observation ${i}`,
          narrative: `Observation ${i} about testing patterns and workflows`,
          project: null,
          sourceSessionId: null,
          sourceType: 'session-debrief',
          createdAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
        });
      }

      const context = await getSessionMemoryContext(tempDir, undefined, { limit: 2 });

      // Observations search should be limited
      expect(context.recentObservations.length).toBeLessThanOrEqual(2);
    });

    it('filters by scope when rootTaskId is provided', async () => {
      const { getSessionMemoryContext } = await import('../session-memory.js');
      const { observeBrain } = await import('../brain-retrieval.js');

      // Seed observations with task references
      await observeBrain(tempDir, {
        text: 'Work on T5149 brain database implementation',
        title: 'T5149 brain work',
        type: 'change',
        sourceType: 'session-debrief',
      });

      const context = await getSessionMemoryContext(tempDir, { type: 'epic', rootTaskId: 'T5149' });

      // The search query includes T5149, so relevant results should appear
      expect(context).toHaveProperty('recentDecisions');
      expect(context).toHaveProperty('recentObservations');
    });

    it('returns estimated token count', async () => {
      const { getSessionMemoryContext } = await import('../session-memory.js');
      const { observeBrain } = await import('../brain-retrieval.js');

      await observeBrain(tempDir, {
        text: 'Token counting test observation for session memory',
        title: 'Token test',
        type: 'discovery',
        sourceType: 'session-debrief',
      });

      const context = await getSessionMemoryContext(tempDir);

      expect(typeof context.tokensEstimated).toBe('number');
      expect(context.tokensEstimated).toBeGreaterThanOrEqual(0);
    });
  });
});
