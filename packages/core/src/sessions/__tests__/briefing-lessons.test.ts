/**
 * Tests for the lessons index in session briefing.
 *
 * Validates that computeBriefing lists current lessons as one-line rules with a
 * fetch pointer, omits the key when there are none, and warns when the read fails.
 *
 * @task T13949
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../store/data-accessor.js', () => ({
  getAccessor: vi.fn(),
  getTaskAccessor: vi.fn(),
  createDataAccessor: vi.fn(),
}));

vi.mock('../handoff.js', () => ({
  getLastHandoff: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../lifecycle/pipeline.js', () => ({
  getPipeline: vi.fn().mockResolvedValue(null),
}));

const mockListLessons = vi.fn();
vi.mock('../../memory/lessons.js', () => ({
  listLessons: mockListLessons,
}));

const mockSearchBrainCompact = vi.fn();
vi.mock('../../memory/brain-retrieval.js', () => ({
  searchBrainCompact: mockSearchBrainCompact,
}));

import { getTaskAccessor } from '../../store/data-accessor.js';
import { computeBriefing, rankBriefingLessons } from '../briefing.js';

/** Install a task accessor with no tasks and no focus. */
function setupMockAccessor(): void {
  const meta: Record<string, unknown> = {
    focus_state: { currentTask: null, currentPhase: null },
    file_meta: { schemaVersion: '2.10.0' },
  };
  (getTaskAccessor as ReturnType<typeof vi.fn>).mockResolvedValue({
    loadSessions: vi.fn().mockResolvedValue([]),
    saveSessions: vi.fn().mockResolvedValue(undefined),
    getActiveSession: vi.fn().mockResolvedValue(null),
    resolveCurrentSession: vi.fn().mockResolvedValue(null),
    upsertSingleSession: vi.fn().mockResolvedValue(undefined),
    removeSingleSession: vi.fn().mockResolvedValue(undefined),
    queryTasks: vi.fn().mockResolvedValue({ tasks: [], total: 0 }),
    loadSingleTask: vi.fn().mockResolvedValue(null),
    getMetaValue: vi.fn().mockImplementation((key: string) => Promise.resolve(meta[key] ?? null)),
    setMetaValue: vi.fn().mockResolvedValue(undefined),
    loadArchive: vi.fn().mockResolvedValue(null),
    saveArchive: vi.fn().mockResolvedValue(undefined),
    appendLog: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    engine: 'sqlite' as const,
  });
}

describe('computeBriefing lessons index', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupMockAccessor();
    mockSearchBrainCompact.mockResolvedValue({ results: [], total: 0, tokensEstimated: 0 });
  });

  it('keeps half the slots for curated lessons when recent observations abound (T15050)', async () => {
    mockListLessons.mockResolvedValue([
      {
        id: 'O-lesson',
        rule: 'curated rule',
        why: '',
        createdAt: '2026-11-20 08:00:00',
        scope: 'project',
      },
      {
        id: 'GO-rule',
        rule: 'global rule',
        why: '',
        createdAt: '2026-11-19 08:00:00',
        scope: 'global',
      },
    ]);
    mockSearchBrainCompact.mockResolvedValue({
      results: Array.from({ length: 8 }, (_, i) => ({
        id: `O-recent-${i}`,
        type: 'observation',
        title: `recent ${i}`,
        date: '2026-12-17T18:48:00.000Z',
      })),
      total: 8,
      tokensEstimated: 400,
    });

    const briefing = await computeBriefing('/fake/project', { scope: 'global' });

    expect(briefing.lessons?.map((l) => l.id)).toEqual([
      'O-recent-0',
      'O-recent-1',
      'O-recent-2',
      'O-recent-3',
      'O-lesson',
      'GO-rule',
    ]);
  });

  it('ranks project records, newest first, above newer global lessons (T15050)', async () => {
    mockListLessons.mockResolvedValue([
      {
        id: 'GO-new',
        rule: 'Roblox hub rule',
        why: '',
        createdAt: '2026-12-17T18:40:00.000Z',
        scope: 'global',
      },
      {
        id: 'GO-old',
        rule: 'railway rule',
        why: '',
        createdAt: '2026-12-01T09:00:00.000Z',
        scope: 'global',
      },
      {
        id: 'O-lesson',
        rule: 'older project rule',
        why: '',
        createdAt: '2026-11-20 08:00:00',
        scope: 'project',
      },
    ]);
    mockSearchBrainCompact.mockResolvedValue({
      results: [
        {
          id: 'O-wrap',
          type: 'observation',
          title: 'Studio wrap',
          date: '2026-12-17T18:48:00.000Z',
        },
      ],
      total: 1,
      tokensEstimated: 50,
    });

    const briefing = await computeBriefing('/fake/project', { scope: 'global' });

    expect(mockListLessons).toHaveBeenCalledWith(
      '/fake/project',
      expect.objectContaining({ scope: 'all', perStore: true }),
    );
    expect(mockSearchBrainCompact).toHaveBeenCalledWith(
      '/fake/project',
      expect.objectContaining({ tables: ['observations'], mode: 'recency' }),
    );
    const since = Date.parse(mockSearchBrainCompact.mock.calls[0]?.[1].since);
    expect(Date.now() - since).toBeGreaterThanOrEqual(60 * 60 * 1000 - 1000);
    expect(Date.now() - since).toBeLessThanOrEqual(60 * 60 * 1000 + 60 * 1000);
    expect(briefing.lessons?.map((l) => [l.id, l.scope])).toEqual([
      ['O-wrap', 'project'],
      ['O-lesson', 'project'],
      ['GO-new', 'global'],
      ['GO-old', 'global'],
    ]);
    expect(briefing.lessons?.[0]?.rule).toBe('Studio wrap');
  });

  it('lists lessons as rules with a fetch pointer, without the why', async () => {
    mockListLessons.mockResolvedValue([
      {
        id: 'O-abc',
        rule: 'Run biome before every push',
        why: 'Two PRs went red on format',
        createdAt: '2026-10-23 10:00:00',
        scope: 'project',
      },
      {
        id: 'GO-def',
        rule: 'Never run unreleased source on the live store',
        why: 'Owner directive',
        createdAt: '2026-10-22 09:00:00',
        scope: 'global',
      },
    ]);

    const briefing = await computeBriefing('/fake/project', { scope: 'global' });

    expect(mockListLessons).toHaveBeenCalledWith(
      '/fake/project',
      expect.objectContaining({ scope: 'all', limit: 50 }),
    );
    expect(briefing.lessons).toEqual([
      {
        id: 'O-abc',
        rule: 'Run biome before every push',
        scope: 'project',
        date: '2026-10-23 10:00:00',
        _next: { fetch: 'cleo memory fetch O-abc' },
      },
      {
        id: 'GO-def',
        rule: 'Never run unreleased source on the live store',
        scope: 'global',
        date: '2026-10-22 09:00:00',
        _next: { fetch: 'cleo memory fetch GO-def' },
      },
    ]);
  });

  it('truncates a long rule and warns about a failing store (T14003)', async () => {
    mockListLessons.mockImplementation(
      async (
        _root: string,
        options: { onStoreError?: (store: 'project' | 'global', error: Error) => void },
      ) => {
        options.onStoreError?.('project', new Error('project brain locked'));
        return [
          {
            id: 'GO-long',
            rule: 'r'.repeat(400),
            why: '',
            createdAt: '2026-10-22 09:00:00',
            scope: 'global',
          },
        ];
      },
    );

    const briefing = await computeBriefing('/fake/project', { scope: 'global' });

    expect(briefing.lessons?.[0]?.rule.length).toBeLessThanOrEqual(240);
    expect(briefing.warnings).toContain(
      'Lessons unavailable from the project brain: project brain locked',
    );
  });

  it('omits lessons when there are none', async () => {
    mockListLessons.mockResolvedValue([]);

    const briefing = await computeBriefing('/fake/project', { scope: 'global' });

    expect(briefing.lessons).toBeUndefined();
  });

  it('warns instead of failing when lessons cannot be read', async () => {
    mockListLessons.mockRejectedValue(new Error('BRAIN database unavailable'));

    const briefing = await computeBriefing('/fake/project', { scope: 'global' });

    expect(briefing.lessons).toBeUndefined();
    expect(briefing.warnings).toContain('Lessons unavailable: BRAIN database unavailable');
  });
});

describe('rankBriefingLessons (T14305)', () => {
  const lesson = (id: string, scope: 'project' | 'global', rule: string, why = '') => ({
    id,
    rule,
    why,
    createdAt: '2026-11-05 00:00:00',
    scope,
  });

  it('puts lessons naming the focused task or its parent first, then project, then global', () => {
    const pool = [
      lesson('O-g1', 'global', 'newest global rule'),
      lesson('O-p1', 'project', 'project rule'),
      lesson('O-g2', 'global', 'older rule', 'broke T14305 before'),
      lesson('O-g3', 'global', 'rule about T143050, not the focus'),
      lesson('O-p2', 'project', 'epic rule', 'seen under T14245'),
    ];
    // T15050: within the focus matches, this project's lesson leads the global one.
    expect(rankBriefingLessons(pool, ['T14305', 'T14245']).map((l) => l.id)).toEqual([
      'O-p2',
      'O-g2',
      'O-p1',
      'O-g1',
      'O-g3',
    ]);
    // With no focus, project lessons lead and each group stays newest first.
    expect(rankBriefingLessons(pool, []).map((l) => l.id)).toEqual([
      'O-p1',
      'O-p2',
      'O-g1',
      'O-g2',
      'O-g3',
    ]);
  });
});
