/**
 * cleo find <bare id> resolves the task (T14862).
 *
 * Reproduced on 2026.12.4: find T852 and find 852 returned nothing, so agents
 * fell back to list --all --full --limit 500.
 *
 * @task T14862
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import type { DataAccessor } from '../../store/data-accessor.js';
import { bareTaskIds, findTasks, taskFind } from '../find.js';
import { coreTaskNext } from '../task-next.js';

describe('bareTaskIds', () => {
  it('lists the id as typed first, then the zero-stripped form, and rejects everything else', () => {
    expect(bareTaskIds('T123')).toEqual(['T123']);
    expect(bareTaskIds(' t123 ')).toEqual(['T123']);
    expect(bareTaskIds('123')).toEqual(['T123']);
    expect(bareTaskIds('0852')).toEqual(['T0852', 'T852']);
    expect(bareTaskIds('T002')).toEqual(['T002', 'T2']);
    expect(bareTaskIds('000')).toEqual(['T000', 'T0']);
    expect(bareTaskIds('0')).toEqual(['T0']);
    for (const q of ['', undefined, 'T', 'T12a', 'auth', 'T12 T13', 'T-12']) {
      expect(bareTaskIds(q)).toEqual([]);
    }
  });
});

describe('findTasks with a bare id', () => {
  let env: TestDbEnv;
  let accessor: DataAccessor;
  const now = new Date().toISOString();

  beforeEach(async () => {
    env = await createTestDb();
    accessor = env.accessor;
    await seedTasks(accessor, [
      {
        id: 'T852',
        title: 'Wire the claims report',
        status: 'pending',
        priority: 'high',
        createdAt: now,
      },
      {
        id: 'T8520',
        title: 'Another task with a longer id',
        status: 'pending',
        priority: 'low',
        createdAt: now,
      },
      {
        id: 'T900',
        title: 'An archived task',
        status: 'archived',
        priority: 'low',
        createdAt: now,
      },
      // The live store holds T000-T099: an id with leading zeros is a real, different id.
      { id: 'T000', title: 'Zero task', status: 'pending', priority: 'low', createdAt: now },
      {
        id: 'T002',
        title: 'Second zero-padded task',
        status: 'pending',
        priority: 'low',
        createdAt: now,
      },
      { id: 'T2', title: 'Plain two', status: 'pending', priority: 'low', createdAt: now },
      {
        id: 'T085',
        title: 'An archived zero-padded task',
        status: 'archived',
        priority: 'low',
        createdAt: now,
      },
      {
        id: 'T10',
        title: 'Mentions T852 in the title',
        status: 'pending',
        priority: 'low',
        createdAt: now,
      },
    ]);
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('reads only the candidate ids on an exact hit', async () => {
    const result = await findTasks({ query: '0852' }, env.tempDir, {
      ...accessor,
      queryTasks(filters) {
        expect(filters.ids).toEqual(['T0852', 'T852']);
        return accessor.queryTasks(filters);
      },
      loadTaskText: (ids) => accessor.loadTaskText(ids),
    });
    expect(result.results.map((task) => task.id)).toEqual(['T852']);
  });

  it.each([
    'T852',
    't852',
    '852',
    '0852',
    'T0852',
  ])('find %s returns exactly that task as an id match', async (query) => {
    const res = await findTasks({ query }, env.tempDir, accessor);
    expect(res.results.map((r) => r.id)).toEqual(['T852']);
    expect(res.searchType).toBe('id');
    expect(res.results[0]?.match?.kind).toBe('id');
  });

  it.each([
    ['T002', 'T002'],
    ['002', 'T002'],
    ['T000', 'T000'],
    ['000', 'T000'],
    ['T2', 'T2'],
    ['2', 'T2'],
  ])('a stored leading-zero id is found as typed: find %s returns %s, not its stripped twin', async (query, id) => {
    const res = await findTasks({ query }, env.tempDir, accessor);
    expect(res.results.map((r) => r.id)).toEqual([id]);
    expect(res.searchType).toBe('id');
  });

  it('an archived leading-zero id is found as typed with the archive included', async () => {
    const hidden = await findTasks({ query: 'T085' }, env.tempDir, accessor);
    expect(hidden.results.map((r) => r.id)).not.toContain('T085');
    const shown = await findTasks({ query: 'T085', includeArchive: true }, env.tempDir, accessor);
    expect(shown.results.map((r) => r.id)).toEqual(['T085']);
    expect(shown.searchType).toBe('id');
  });

  it('an exact bare-id hit carries its own match reason, not the --id prefix one', async () => {
    const res = await findTasks({ query: '852' }, env.tempDir, accessor);
    expect(res.results[0]?.match?.reason).toBe('Exact task ID (the query is a bare id)');
    const byId = await findTasks({ id: 'T852' }, env.tempDir, accessor);
    expect(byId.results[0]?.match?.reason).toBe(
      'Case-insensitive ID equality, prefix, or substring',
    );
  });

  it('an archived task is found by bare id only when the archive is included', async () => {
    const hidden = await findTasks({ query: 'T900' }, env.tempDir, accessor);
    expect(hidden.results.map((r) => r.id)).not.toContain('T900');
    const shown = await findTasks({ query: '900', includeArchive: true }, env.tempDir, accessor);
    expect(shown.results.map((r) => r.id)).toEqual(['T900']);
    expect(shown.searchType).toBe('id');
  });

  it('a bare id that names no task is an ordinary text search, as before', async () => {
    const res = await findTasks({ query: 'T999999' }, env.tempDir, accessor);
    expect(res.results).toEqual([]);
    expect(res.searchType).not.toBe('id');
  });

  it('a text query is unchanged', async () => {
    const res = await findTasks({ query: 'claims' }, env.tempDir, accessor);
    expect(res.results.map((r) => r.id)).toContain('T852');
    expect(res.searchType).not.toBe('id');
  });

  it('--exact keeps its title meaning even when the query looks like an id', async () => {
    const res = await findTasks({ query: 'T852', exact: true }, env.tempDir, accessor);
    expect(res.results).toEqual([]);
    expect(res.searchType).toBe('exact');
  });

  it('--id keeps its prefix/substring meaning', async () => {
    const res = await findTasks({ id: 'T852' }, env.tempDir, accessor);
    expect(res.results.map((r) => r.id).sort()).toEqual(['T852', 'T8520']);
  });
});

describe('T15805: summary candidate filter pushdown for find and next', () => {
  let env: TestDbEnv;
  let accessor: DataAccessor;
  const now = new Date().toISOString();

  beforeEach(async () => {
    env = await createTestDb();
    accessor = env.accessor;
    const bulkDone = Array.from({ length: 30 }, (_, i) => ({
      id: `T${100 + i}`,
      title: `Completed background item ${i}`,
      status: 'done' as const,
      priority: 'low' as const,
      createdAt: now,
    }));
    await seedTasks(accessor, [
      ...bulkDone,
      {
        id: 'T200',
        title: 'Wire the claims report',
        description: 'Generate structured claims summary',
        status: 'pending',
        priority: 'high',
        createdAt: now,
      },
      {
        id: 'T201',
        title: 'Closed claims report',
        status: 'done',
        priority: 'low',
        createdAt: now,
      },
      {
        id: 'T202',
        title: 'Severity P1 non-high task',
        status: 'pending',
        priority: 'low',
        severity: 'P1',
        createdAt: now,
      },
      {
        id: 'T203',
        title: 'Café résumé sync',
        status: 'pending',
        priority: 'medium',
        createdAt: now,
      },
      {
        id: 'T204',
        title: 'Notes quote edge case',
        notes: ['verify "token" header'],
        status: 'pending',
        priority: 'medium',
        createdAt: now,
      },
      {
        id: 'T205',
        title: 'Cancelled prerequisite',
        status: 'cancelled',
        priority: 'medium',
        createdAt: now,
      },
      {
        id: 'T206',
        title: 'Ready task depending on done T100',
        status: 'pending',
        priority: 'critical',
        depends: ['T100'],
        createdAt: now,
      },
      {
        id: 'T207',
        title: 'Blocked task depending on cancelled T205',
        status: 'pending',
        priority: 'critical',
        depends: ['T205'],
        createdAt: now,
      },
      {
        id: 'T208',
        title: 'Archived claims archive record',
        status: 'archived',
        priority: 'low',
        createdAt: now,
      },
    ]);
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('AC1/AC2: lexical, urgent, exact, and id find materialize only matching summary rows while preserving hiddenTerminal and ranking', async () => {
    let materialized = 0;
    let lastFilters: Parameters<DataAccessor['queryTasks']>[0] | undefined;
    const spyAccessor: DataAccessor = {
      ...accessor,
      async queryTasks(filters) {
        lastFilters = filters;
        const res = await accessor.queryTasks(filters);
        materialized = res.tasks.length;
        return res;
      },
    };

    const lexical = await findTasks({ query: 'claims', openOnly: true }, env.tempDir, spyAccessor);
    expect(lastFilters?.anyTerms).toEqual({
      terms: ['claims'],
      fields: ['title', 'description'],
    });
    expect(lastFilters?.skipRelations).toBe(true);
    expect(materialized).toBe(2);
    expect(lexical.results.map((r) => r.id)).toEqual(['T200']);
    expect(lexical.hiddenTerminal).toBe(1);

    const urgent = await findTasks({ urgent: true }, env.tempDir, spyAccessor);
    expect(lastFilters?.urgent).toBe(true);
    expect(materialized).toBe(4);
    expect(urgent.results.map((r) => r.id).sort()).toEqual(['T200', 'T202', 'T206', 'T207']);

    const exact = await findTasks(
      { query: 'Wire the claims report', exact: true },
      env.tempDir,
      spyAccessor,
    );
    expect(lastFilters?.exactTitle).toBe('Wire the claims report');
    expect(materialized).toBe(1);
    expect(exact.results.map((r) => r.id)).toEqual(['T200']);

    const byId = await findTasks({ id: 'T206' }, env.tempDir, spyAccessor);
    expect(lastFilters?.idContains).toBe('T206');
    expect(materialized).toBe(1);
    expect(byId.results.map((r) => r.id)).toEqual(['T206']);
  });

  it('AC3: retains full fallback for fuzzy, non-ASCII, JSON-escapable notes, and archive searches', async () => {
    let lastFilters: Parameters<DataAccessor['queryTasks']>[0] | undefined;
    const spyAccessor: DataAccessor = {
      ...accessor,
      async queryTasks(filters) {
        lastFilters = filters;
        return accessor.queryTasks(filters);
      },
    };

    const fuzzy = await findTasks({ query: 'wclms', fuzzy: true }, env.tempDir, spyAccessor);
    expect(lastFilters?.anyTerms).toBeUndefined();
    expect(fuzzy.results.map((r) => r.id)).toContain('T200');

    const unicode = await findTasks({ query: 'CAFÉ' }, env.tempDir, spyAccessor);
    expect(lastFilters?.anyTerms).toBeUndefined();
    expect(unicode.results.map((r) => r.id)).toEqual(['T203']);

    const notesQuote = await findTasks(
      { query: '"token"', field: 'notes' },
      env.tempDir,
      spyAccessor,
    );
    expect(lastFilters?.anyTerms).toBeUndefined();
    expect(notesQuote.results.map((r) => r.id)).toEqual(['T204']);

    const archived = await findTasks(
      { query: 'claims', includeArchive: true },
      env.tempDir,
      spyAccessor,
    );
    expect(lastFilters?.summary).toBeUndefined();
    expect(archived.results.map((r) => r.id)).toContain('T208');
  });

  it('AC1/AC2: coreTaskNext excludes terminal rows from the summary scan while preserving done/cancelled dependency readiness', async () => {
    const next = await coreTaskNext(env.tempDir, { count: 10, brain: false });
    const ids = next.suggestions.map((s) => s.id);
    // T206 depends on done T100 (ready, critical -> first); T207 depends on cancelled T205 (blocked).
    expect(ids[0]).toBe('T206');
    expect(ids).not.toContain('T207');
    expect(ids).not.toContain('T100');
    expect(ids).not.toContain('T201');
    expect(ids).not.toContain('T205');
    expect(ids).not.toContain('T208');
    // Verify the SQLite summary query with excludeStatus materializes only open rows (6 vs 38 total).
    const openOnly = await accessor.queryTasks({
      summary: true,
      excludeStatus: ['done', 'cancelled', 'archived'],
      skipRelations: true,
    });
    expect(openOnly.tasks.length).toBe(6);
    expect(openOnly.total).toBe(6);
  });

  it('AC2: preserves relates in _withheld and --fields disclosure while deferring relation loads to printed rows only', async () => {
    await accessor.addRelation('T200', 'T202', 'related', 'shared report');
    const loadRelations = accessor.loadTaskRelations?.bind(accessor);
    expect(loadRelations).toBeDefined();
    if (!loadRelations) return;
    let relationQueryIds: readonly string[] = [];
    const spyAccessor: DataAccessor = {
      ...accessor,
      async loadTaskRelations(ids) {
        relationQueryIds = ids;
        return loadRelations(ids);
      },
    };
    const res = await findTasks({ query: 'claims', openOnly: true }, env.tempDir, spyAccessor);
    expect(res.results.map((r) => r.id)).toEqual(['T200']);
    // Only the printed row was queried for relations, never the full candidate set.
    expect(relationQueryIds).toEqual(['T200']);
    const firstResult = res.results[0];
    const withheld =
      firstResult && '_withheld' in firstResult
        ? (firstResult as { _withheld?: Record<string, number> })._withheld
        : undefined;
    expect(withheld?.relates).toBeGreaterThan(0);

    // Explicit --fields relates disclosure also returns the relation entry via taskFind.
    const withFields = await taskFind(env.tempDir, 'claims', 20, { fields: 'relates' });
    expect(withFields.success).toBe(true);
    const data = withFields.data;
    const disclosed =
      data && typeof data === 'object' && 'results' in data && Array.isArray(data.results)
        ? (data.results[0] as { relates?: unknown } | undefined)
        : undefined;
    expect(disclosed?.relates).toEqual([
      { taskId: 'T202', type: 'related', reason: 'shared report' },
    ]);
  });

  it('AC1/AC2: loadReadinessDependencyLookup loads external done, cancelled, and archived dependencies via summary loadTasks', async () => {
    const { loadReadinessDependencyLookup } = await import('../dependency-check.js');
    const loadCalls: Array<{ ids: string[]; summary?: boolean }> = [];
    const spyAccessor: DataAccessor = {
      ...accessor,
      async loadTasks(ids, options) {
        loadCalls.push({ ids: [...ids], summary: options?.summary });
        return accessor.loadTasks(ids, options);
      },
    };
    const open = (
      await accessor.queryTasks({
        summary: true,
        excludeStatus: ['done', 'cancelled', 'archived'],
        skipRelations: true,
      })
    ).tasks;
    const sample = open[0];
    expect(sample).toBeDefined();
    if (!sample) return;
    // Include a synthetic open task depending on archived T208 alongside T100 (done) and T205 (cancelled).
    const lookup = await loadReadinessDependencyLookup(
      [...open, { ...sample, id: 'T299', depends: ['T208'] }],
      spyAccessor,
      { summary: true },
    );
    expect(loadCalls).toHaveLength(1);
    expect(loadCalls[0]?.summary).toBe(true);
    expect([...(loadCalls[0]?.ids ?? [])].sort()).toEqual(['T100', 'T205', 'T208']);
    expect(lookup.get('T100')?.status).toBe('done');
    expect(lookup.get('T205')?.status).toBe('cancelled');
    expect(lookup.get('T208')?.status).toBe('archived');
    // Summary mode skips free-text hydration.
    expect(lookup.get('T100')?.description).toBe('');
  });
});
