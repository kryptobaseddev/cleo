/**
 * The main brain write and read paths (T13720): `memory observe` and
 * `memory decision-store` with `scope: 'global'` write the GLOBAL store in a
 * capture frame; project `memory find`, `memory fetch` and the briefing list
 * global entries beside project ones, tagged `scope: 'global'`.
 *
 * @task T13720
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  BrainCompactHit,
  FetchedBrainEntry,
  ObserveBrainResult,
  SearchBrainCompactResult,
} from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeBriefing } from '../../sessions/briefing.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDb,
} from '../../store/dual-scope-db.js';
import { addGlobalObservation, getBrainAccessor } from '../../store/memory-accessor.js';
import { closeBrainDb } from '../../store/memory-sqlite.js';
import { closeAllDatabases, getDb } from '../../store/sqlite.js';
import { setCaptureEnabled } from '../../store/sync/capture.js';
import { sessions } from '../../store/tasks-schema.js';
import { memoryDecisionStore, memoryFetch, memoryFind, memoryObserve } from '../engine-compat.js';
import { observeBrain } from '../retrieval/observe.js';

vi.setConfig({ testTimeout: 30_000 });

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../migrations/sync-journal');
let dir: string;
let project: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-global-brain-'));
  project = join(dir, 'project');
  mkdirSync(join(project, '.cleo'), { recursive: true });
  mkdirSync(join(dir, 'home'), { recursive: true });
  vi.stubEnv('CLEO_HOME', join(dir, 'home'));
  vi.stubEnv('CLEO_DIR', join(project, '.cleo'));
  vi.stubEnv('CLEO_ROOT', project);
});

afterEach(() => {
  closeBrainDb();
  _resetDualScopeDbCache();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const globalDb = async () => getDualScopeNativeDb(await openDualScopeDb('global'));

describe('main brain (global store) memory (T13720)', () => {
  it('observe --scope global writes the global store in one capture frame, with a row uid', async () => {
    setCaptureEnabled(await globalDb(), 'global', true, { schemaRoot: SYNC_SCHEMA });
    const res = await memoryObserve({
      text: 'zebra facts live in the main brain',
      scope: 'global',
    });
    expect(res.success).toBe(true);
    const { id, scope } = res.data as { id: string; scope: string };
    expect(scope).toBe('global');
    // Random suffix, never clock-derived: two devices in one millisecond must not collide.
    expect(id).toMatch(/^O-[0-9a-f]{8}$/);

    const db = await globalDb();
    const row = db.prepare('SELECT * FROM brain_observations WHERE id = ?').get(id);
    expect(row).toMatchObject({
      narrative: 'zebra facts live in the main brain',
      source_type: 'manual',
      source_confidence: 'agent',
      verified: 0,
    });
    expect(row?.uid).toBeTruthy();
    const captures = db
      .prepare("SELECT frame, kind FROM _sync_capture WHERE tbl = 'brain_observations'")
      .all() as Array<{ frame: string | null; kind: string | null }>;
    expect(captures).toHaveLength(1);
    expect(captures[0]?.frame).toBeTruthy();
    expect(captures[0]?.kind).toBe('write');

    // Never in the project store.
    const projectDb = getDualScopeNativeDb(await openDualScopeDb('project', project));
    expect(projectDb.prepare('SELECT id FROM brain_observations WHERE id = ?').get(id)).toBe(
      undefined,
    );
  });

  describe.each(['project', 'global'] as const)('manual capture in %s memory (T15116)', (scope) => {
    it.each([
      undefined,
      'capture-agent',
    ])('keeps a manual lesson unverified with agent %s', async (agent) => {
      const text =
        'After a canonical work-index update, a fresh resume with agent and session selectors removed omitted shared project roots and returned a limited worker window. Preserve project-level continuation independent of recent worker sessions and expose coverage and cursors. Do not infer useful memory application from retrieval or completion counters.';
      const title =
        'Prove project recovery after worker sessions; storing a handoff is insufficient';
      const gate = vi.spyOn(await import('../extraction-gate.js'), 'verifyCandidate');
      const observed = await memoryObserve(
        { text, title, type: 'lesson', sourceType: 'manual', agent, scope },
        project,
      );
      expect(observed.success).toBe(true);
      const { id } = observed.data as { id: string };
      const db =
        scope === 'global'
          ? await globalDb()
          : getDualScopeNativeDb(await openDualScopeDb('project', project));
      expect(db.prepare('SELECT * FROM brain_observations WHERE id = ?').get(id)).toMatchObject({
        type: 'lesson',
        title,
        narrative: text,
        source_type: 'manual',
        agent: agent ?? null,
        source_confidence: 'agent',
        verified: 0,
      });
      expect(await memoryFetch({ ids: [id] }, project)).toMatchObject({
        success: true,
        data: {
          notFound: [],
          results: [
            {
              id,
              ...(scope === 'global' ? { scope } : {}),
              data: {
                type: 'lesson',
                title,
                narrative: text,
                sourceType: 'manual',
                agent: agent ?? null,
                sourceConfidence: 'agent',
                verified: false,
              },
            },
          ],
        },
      });
      if (scope === 'project') {
        expect(gate).toHaveBeenCalledWith(
          project,
          expect.objectContaining({ source: 'manual', sourceConfidence: 'agent', trusted: false }),
        );
      }
    });

    it('preserves a historical owner-verified manual observation', async () => {
      const narrative = 'The owner explicitly verified this historical observation before capture.';
      const historical = {
        id: 'O-historical-manual',
        type: 'lesson' as const,
        title: 'Previously verified owner memory',
        narrative,
        contentHash: createHash('sha256')
          .update(narrative.toLowerCase())
          .digest('hex')
          .slice(0, 16),
        sourceType: 'manual' as const,
        agent: null,
        sourceConfidence: 'owner' as const,
        verified: true,
        qualityScore: 0.8,
        createdAt: '2026-01-01 00:00:00',
      };
      if (scope === 'global') await addGlobalObservation(historical);
      else await (await getBrainAccessor(project)).addObservation(historical);
      const db =
        scope === 'global'
          ? await globalDb()
          : getDualScopeNativeDb(await openDualScopeDb('project', project));
      const before = db.prepare('SELECT * FROM brain_observations WHERE id = ?').get(historical.id);
      expect(before).toMatchObject({ source_confidence: 'owner', verified: 1 });

      const observed = await memoryObserve(
        { text: 'A later manual observation is a separate capture.', sourceType: 'manual', scope },
        project,
      );
      expect(observed.success).toBe(true);
      expect(
        db.prepare('SELECT * FROM brain_observations WHERE id = ?').get(historical.id),
      ).toEqual(before);
      expect(await memoryFetch({ ids: [historical.id] }, project)).toMatchObject({
        success: true,
        data: {
          results: [{ id: historical.id, data: { sourceConfidence: 'owner', verified: true } }],
        },
      });
    });
  });

  it.each([
    { sourceType: 'manual', sourceConfidence: 'owner', expectedConfidence: 'owner' },
    {
      sourceType: 'session-debrief',
      sourceConfidence: undefined,
      expectedConfidence: 'task-outcome',
    },
  ] as const)('preserves supported $expectedConfidence verification', async (control) => {
    const observed = await observeBrain(project, {
      text: 'Positive control for supported observation confidence and verification.',
      title: 'Explicit confidence control',
      sourceType: control.sourceType,
      sourceConfidence: control.sourceConfidence,
      agent: 'confidence-control-agent',
    });
    await expect(
      (await getBrainAccessor(project)).getObservation(observed.id),
    ).resolves.toMatchObject({
      sourceType: control.sourceType,
      agent: 'confidence-control-agent',
      sourceConfidence: control.expectedConfidence,
      verified: true,
    });
  });

  describe('global capture provenance roundtrip (T15136)', () => {
    describe.each(['project', 'global'] as const)('%s scope', (scope) => {
      it.each([
        true,
        false,
      ])('preserves supplied metadata %s after native reopen', async (supplied) => {
        const sourceSessionId = 'S-provenance-source';
        await (await getDb(project))
          .insert(sessions)
          .values({ id: sourceSessionId, name: 'Synthetic source session', status: 'ended' })
          .run();
        const db =
          scope === 'global'
            ? await globalDb()
            : getDualScopeNativeDb(await openDualScopeDb('project', project));
        expect(db.prepare('PRAGMA database_list').all()).toContainEqual(
          expect.objectContaining({
            name: 'main',
            file:
              scope === 'global' ? join(dir, 'home', 'cleo.db') : join(project, '.cleo', 'cleo.db'),
          }),
        );
        const source = {
          id: 'O-provenance-source',
          type: 'discovery' as const,
          title: 'Original source identity',
          narrative: 'A distinct synthetic source observation retains its original identity.',
          contentHash: 'source-fixture-hash',
          sourceType: 'manual' as const,
          agent: 'original-source-agent',
          sourceConfidence: 'owner' as const,
          verified: true,
          qualityScore: 0.8,
          createdAt: '2026-01-01 00:00:00',
        };
        if (scope === 'global') await addGlobalObservation(source);
        else await (await getBrainAccessor(project)).addObservation(source);
        const sourceBefore = db
          .prepare('SELECT * FROM brain_observations WHERE id = ?')
          .get(source.id);
        const metadata = {
          project: 'synthetic-source-project',
          sourceSessionId,
          agent: 'capture-agent',
          attachmentRefs: ['a'.repeat(64), 'b'.repeat(64)],
          origin: 'test',
          provenanceChain: [source.id],
        };
        const observed = await memoryObserve(
          {
            text: 'Preserve the supplied source session and attachment references as provenance data without inferring authority or rewriting the original observation.',
            title: 'Keep capture provenance separate from authority',
            type: 'lesson',
            sourceType: 'manual',
            scope,
            ...(supplied ? metadata : {}),
          },
          project,
        );
        expect(observed.success).toBe(true);
        expect(observed.data).toMatchObject(scope === 'global' ? { scope } : {});
        const { id } = observed.data as ObserveBrainResult;
        const before = db.prepare('SELECT * FROM brain_observations WHERE id = ?').get(id);
        expect(before).toMatchObject({
          project: supplied ? metadata.project : null,
          source_session_id: supplied ? sourceSessionId : null,
          source_type: 'manual',
          agent: supplied ? metadata.agent : null,
          attachments_json: supplied ? JSON.stringify(metadata.attachmentRefs) : null,
          origin: supplied ? metadata.origin : null,
          provenance_chain: supplied ? JSON.stringify(metadata.provenanceChain) : null,
          source_confidence: 'agent',
          verified: 0,
        });
        expect(before?.uid).toBeTruthy();

        await closeAllDatabases();
        _resetDualScopeDbCache();
        expect(db.isOpen).toBe(false);
        const reopened =
          scope === 'global'
            ? await globalDb()
            : getDualScopeNativeDb(await openDualScopeDb('project', project));
        expect(reopened === db).toBe(false);
        expect(reopened.prepare('SELECT * FROM brain_observations WHERE id = ?').get(id)).toEqual(
          before,
        );
        expect(
          reopened.prepare('SELECT * FROM brain_observations WHERE id = ?').get(source.id),
        ).toEqual(sourceBefore);
        expect(await memoryFetch({ ids: [id] }, project)).toMatchObject({
          success: true,
          data: {
            notFound: [],
            results: [
              {
                id,
                ...(scope === 'global' ? { scope } : {}),
                data: {
                  project: supplied ? metadata.project : null,
                  sourceSessionId: supplied ? sourceSessionId : null,
                  agent: supplied ? metadata.agent : null,
                  attachmentsJson: supplied ? JSON.stringify(metadata.attachmentRefs) : null,
                  origin: supplied ? metadata.origin : null,
                  provenanceChain: supplied ? JSON.stringify(metadata.provenanceChain) : null,
                  sourceConfidence: 'agent',
                  verified: false,
                },
              },
            ],
          },
        });
      });
    });

    it('keeps supplied provenance when a lesson implicitly routes global', async () => {
      const observed = await memoryObserve(
        {
          text: 'Lessons without an explicit scope keep their supplied source identity in the main brain.',
          title: 'Preserve provenance on the default lesson route',
          type: 'lesson',
          sourceSessionId: 'S-foreign-source',
          sourceType: 'session-debrief',
          attachmentRefs: ['c'.repeat(64)],
          origin: 'session-debrief',
          provenanceChain: ['O-foreign-source'],
        },
        project,
      );
      expect(observed.success).toBe(true);
      expect(observed.data).toMatchObject({ scope: 'global' });
      const { id } = observed.data as ObserveBrainResult;
      await closeAllDatabases();
      _resetDualScopeDbCache();
      expect(
        (await globalDb()).prepare('SELECT * FROM brain_observations WHERE id = ?').get(id),
      ).toMatchObject({
        source_session_id: 'S-foreign-source',
        source_type: 'session-debrief',
        attachments_json: JSON.stringify(['c'.repeat(64)]),
        origin: 'session-debrief',
        provenance_chain: JSON.stringify(['O-foreign-source']),
        project: null,
        agent: null,
        source_confidence: 'agent',
        verified: 0,
      });
    });
  });

  it('a lesson defaults to the main brain and is stored once (T13949)', async () => {
    const lesson = {
      text: 'cancel destroys the worktree named by the task id',
      title: 'One task per worktree directory',
      type: 'lesson',
    };
    const first = await memoryObserve(lesson, project);
    expect(first.success).toBe(true);
    expect(first.data).toMatchObject({ scope: 'global' });
    expect((first.data as { stored?: boolean }).stored).toBeUndefined();
    const firstId = (first.data as { id: string }).id;

    // Same text again: nothing new is written; the existing id comes back.
    const again = await memoryObserve(lesson, project);
    expect(again.data).toMatchObject({ id: firstId, stored: false, gateAction: 'merged' });
    const db = await globalDb();
    expect(db.prepare("SELECT id FROM brain_observations WHERE type = 'lesson'").all()).toEqual([
      { id: firstId },
    ]);

    const noRule = await memoryObserve({ text: 'why', type: 'lesson' }, project);
    expect(noRule.error?.code).toBe('E_INVALID_INPUT');
  });

  it('stores a lesson whose text already exists as a plain observation (T13988)', async () => {
    const text = 'a lesson text first observed as a plain discovery';
    const plain = await memoryObserve({ text, type: 'discovery', scope: 'global' }, project);
    const lesson = await memoryObserve({ text, title: 'Rule', type: 'lesson' }, project);
    expect((lesson.data as { stored?: boolean }).stored).toBeUndefined();
    expect((lesson.data as { id: string }).id).not.toBe((plain.data as { id: string }).id);
    const db = await globalDb();
    expect(db.prepare("SELECT id FROM brain_observations WHERE type = 'lesson'").all()).toEqual([
      { id: (lesson.data as { id: string }).id },
    ]);
  });

  it('validates SDK fetch IDs before retrieval and preserves unknown IDs (T15606)', async () => {
    const { Cleo } = await import('../../cleo.js');
    const memory = Cleo.forProject(project).memory;
    for (const ids of [[], ['O-1', ' '], ['O-1,O-2']]) {
      await expect(memory.fetch({ ids })).rejects.toThrow();
    }
    await expect(memory.fetch({ ids: ['first', 'second'] })).resolves.toMatchObject({
      notFound: ['first', 'second'],
    });
  });

  it('rejects a malformed fetch before reading either scope (T15606)', async () => {
    expect(await memoryFetch({ ids: ['O-1', ' '] }, project)).toMatchObject({
      success: false,
      error: { code: 'E_INVALID_INPUT' },
    });
  });

  it('find and fetch return global entries beside project ones, tagged scope global', async () => {
    const local = await memoryObserve({ text: 'zebra notes for this project' }, project);
    expect(local.success).toBe(true);
    const global = await memoryObserve({ text: 'zebra notes for every project', scope: 'global' });
    const globalId = (global.data as { id: string }).id;
    const localId = (local.data as { id: string }).id;

    const found = await memoryFind({ query: 'zebra' }, project);
    expect(found.success).toBe(true);
    const hits = (found.data as { results: BrainCompactHit[] }).results;
    expect(hits.find((h) => h.id === localId)?.scope).toBeUndefined();
    expect(hits.find((h) => h.id === globalId)).toMatchObject({
      type: 'observation',
      scope: 'global',
    });

    const fetched = await memoryFetch({ ids: [globalId] }, project);
    const data = fetched.data as { results: FetchedBrainEntry[]; notFound: string[] };
    expect(data.notFound).toEqual([]);
    expect(data.results).toEqual([
      expect.objectContaining({ id: globalId, type: 'observation', scope: 'global' }),
    ]);
    // Same row shape as project fetch: camelCase keys, boolean verified.
    expect(data.results[0]?.data).toMatchObject({
      sourceType: 'manual',
      sourceConfidence: 'agent',
      createdAt: expect.any(String),
      verified: false,
    });
    expect(data.results[0]?.data).not.toHaveProperty('source_type');
  });

  describe('ordinary owner recall (T15268)', () => {
    it('recovers a non-contiguous lesson in both projects without a lesson hint', async () => {
      const title = 'Check the MCP tool schema in each client';
      const saved = await memoryObserve({
        title,
        text: 'A fresh client can advertise different parameters from a running session.',
        type: 'lesson',
        scope: 'global',
      });
      expect(saved.success).toBe(true);
      const id = (saved.data as ObserveBrainResult).id;
      const query = 'MCP schema';
      const filtered = await memoryFind({ query, lessons: true }, project);
      expect(filtered.data).toMatchObject({ results: [{ id, scope: 'global' }] });
      for (const root of [project, join(dir, 'other')]) {
        await closeAllDatabases();
        _resetDualScopeDbCache();
        mkdirSync(join(root, '.cleo'), { recursive: true });
        vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
        vi.stubEnv('CLEO_ROOT', root);
        for (const compact of [false, true]) {
          const found = await memoryFind({ query, compact, limit: 5 }, root);
          expect(found.data).toMatchObject({ results: [{ id, title, scope: 'global' }] });
        }
      }
    });

    it('requires every literal term and prefers a title phrase before cutting the pool', async () => {
      const exact = 'Check MCP schema';
      for (const title of [exact, 'MCP client schema', 'Check MCP only', 'Schema only']) {
        await memoryObserve({ title, text: title, scope: 'global' });
      }
      for (let n = 0; n < 6; n++) {
        await memoryObserve({ title: 'MCP rollout', text: `Schema change ${n}`, scope: 'global' });
      }
      const found = await memoryFind({ query: 'mcp schema', limit: 2 }, project);
      expect(found.data).toMatchObject({
        results: [{ title: exact }, { title: 'MCP client schema' }],
        truncated: { shown: 2 },
      });
      const all = await memoryFind({ query: 'schema MCP', limit: 0 }, project);
      expect((all.data as SearchBrainCompactResult).results).toHaveLength(8);
      const miss = await memoryFind({ query: 'schema nonexistent', limit: 5 }, project);
      expect(miss.data).toMatchObject({ results: [] });
    });

    it('prefers an exact phrase across stores and preserves project priority on a tie', async () => {
      const local = await getBrainAccessor(project);
      await local.addObservation({
        id: 'O-project',
        type: 'discovery',
        title: 'MCP tool schema',
        narrative: 'Project note about the MCP tool schema',
        sourceType: 'manual',
      });
      const exact = await memoryObserve({ text: 'MCP schema for every client', scope: 'global' });
      const query = { query: 'MCP schema', limit: 2 };
      const ranked = await memoryFind(query, project);
      expect(ranked.data).toMatchObject({
        results: [
          { id: (exact.data as ObserveBrainResult).id, scope: 'global' },
          { id: 'O-project' },
        ],
      });
      await local.addObservation({
        id: 'O-exact',
        type: 'discovery',
        title: 'Local MCP schema',
        narrative: 'Current client parameters',
        sourceType: 'manual',
      });
      const tied = await memoryFind({ ...query, limit: 1 }, project);
      expect(tied.data).toMatchObject({ results: [{ id: 'O-exact' }] });
    });

    it('preserves literal wildcards, table filters, retirement and project-only filters', async () => {
      const title = 'Lookup key_100%';
      const saved = await memoryObserve({ title, text: 'Handle renewals', scope: 'global' });
      const id = (saved.data as ObserveBrainResult).id;
      await memoryObserve({ title: 'Lookup keyX1000', text: 'Other renewals', scope: 'global' });
      await memoryDecisionStore({
        decision: title,
        rationale: 'Record renewals',
        scope: 'global',
      });
      const query = 'key_100% renewals';
      const lookup = { query, tables: ['observations'] };
      expect((await memoryFind(lookup, project)).data).toMatchObject({ results: [{ id }] });
      expect((await memoryFind({ query, tables: ['decisions'] }, project)).data).toMatchObject({
        results: [{ type: 'decision', scope: 'global' }],
      });
      expect((await memoryFind({ ...lookup, agent: 'other' }, project)).data).toMatchObject({
        results: [],
      });
      (await globalDb())
        .prepare("UPDATE main.brain_observations SET invalid_at = datetime('now') WHERE id = ?")
        .run(id);
      expect((await memoryFind(lookup, project)).data).toMatchObject({ results: [] });
      expect((await memoryFind({ ...lookup, includeHistory: true }, project)).data).toMatchObject({
        results: [{ id }],
      });
    });
  });

  it('a LIKE wildcard in the query matches literally', async () => {
    await memoryObserve({ text: 'coverage reached 100% today', scope: 'global' });
    await memoryObserve({ text: 'coverage reached 1000 lines', scope: 'global' });
    const found = await memoryFind({ query: '100%', tables: ['observations'] }, project);
    const titles = (found.data as { results: BrainCompactHit[] }).results
      .filter((h) => h.scope === 'global')
      .map((h) => h.title);
    expect(titles).toEqual(['coverage reached 100% today']);
  });

  it('an accepted global decision is current guidance in the project briefing', async () => {
    const res = await memoryDecisionStore({
      decision: 'Prefer pnpm in every repo',
      rationale: 'one lockfile format everywhere',
      confirmationState: 'accepted',
      scope: 'global',
    });
    expect(res.success).toBe(true);
    const { id } = res.data as { id: string };
    expect(id).toBe('D001');
    const briefing = await computeBriefing(project, {});
    expect(briefing.currentGuidance).toContainEqual(
      expect.objectContaining({ id, type: 'decision', scope: 'global' }),
    );
  });

  it('briefing delivers seeded lessons to any harness: project first, with a fetch pointer (T14305)', async () => {
    const global = await memoryObserve(
      { text: 'why: a main-brain incident', title: 'Main brain rule', type: 'lesson' },
      project,
    );
    const local = await memoryObserve(
      { text: 'why: a project incident', title: 'Project rule', type: 'lesson', scope: 'project' },
      project,
    );
    const globalId = (global.data as { id: string }).id;
    const localId = (local.data as { id: string }).id;

    const briefing = await computeBriefing(project, {});

    expect(briefing.lessons?.map((l) => [l.id, l.scope])).toEqual([
      [localId, 'project'],
      [globalId, 'global'],
    ]);
    expect(briefing.lessons?.[0]).toMatchObject({
      rule: 'Project rule',
      _next: { fetch: `cleo memory fetch ${localId}` },
    });
  });

  it('rejects an unknown scope and project-only links with --scope global', async () => {
    const bad = await memoryObserve({ text: 'x', scope: 'galaxy' });
    expect(bad.error?.code).toBe('E_INVALID_INPUT');
    const linked = await memoryDecisionStore({
      decision: 'd',
      rationale: 'r',
      taskId: 'T1',
      scope: 'global',
    });
    expect(linked.error?.code).toBe('E_INVALID_INPUT');
  });
});
