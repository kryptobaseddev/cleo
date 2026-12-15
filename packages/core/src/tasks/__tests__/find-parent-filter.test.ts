/**
 * Tests for the `--parent` filter on `cleo find` (T10108).
 *
 * Closes the T10108 bug class where `cleo find "" --parent T9758` returned
 * the full unfiltered task set (~1216 rows). Two compounding defects were
 * the cause:
 *
 *   1. The CLI `find` command had no `--parent` flag, so the value was
 *      silently dropped before dispatch.
 *   2. The empty-string `""` query short-circuited to fuzzy mode, where
 *      `fuzzyScore('', '<any title>')` returned 80 (substring match of the
 *      empty string), so every row "matched".
 *
 * This file covers the core `findTasks({ parent })` behaviour, the
 * empty-string normalisation that lets the filter compose with no query, and
 * the open-only default `cleo find` uses (T14929). Tasks live in a real test
 * store, so the accessor is the typed one `findTasks` gets in production.
 *
 * @task T10108
 * @task T14929
 * @saga T9862
 */

import type { Task } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { findTasks } from '../find.js';

let env: TestDbEnv;

beforeEach(async () => {
  env = await createTestDb();
});

afterEach(async () => {
  await env.cleanup();
});

/** Seed `tasks` (parents first) and search them with `findTasks`. */
async function seedAndFind(
  tasks: Array<Partial<Task> & { id: string }>,
  options: Parameters<typeof findTasks>[0],
): ReturnType<typeof findTasks> {
  await seedTasks(env.accessor, tasks);
  return findTasks(options, env.tempDir, env.accessor);
}

/** The two parents the `--parent` cases hang tasks under. */
const PARENTS: Array<Partial<Task> & { id: string }> = [
  { id: 'T9758', title: 'Parent under test', type: 'epic' },
  { id: 'T8000', title: 'Other parent', type: 'epic' },
];

describe('findTasks --parent (T10108)', () => {
  it('selects only direct children of the parent', async () => {
    const result = await seedAndFind(
      [
        ...PARENTS,
        { id: 'T001', parentId: 'T9758' },
        { id: 'T002', parentId: 'T9758' },
        { id: 'T003', parentId: 'T8000' },
        { id: 'T004', parentId: null },
      ],
      { parent: 'T9758' },
    );
    expect(result.results.map((r) => r.id).sort()).toEqual(['T001', 'T002']);
  });

  it('returns empty when no task matches the parent', async () => {
    const result = await seedAndFind(
      [...PARENTS, { id: 'T001', parentId: 'T9758' }, { id: 'T002', parentId: null }],
      { parent: 'T8000' },
    );
    expect(result.results).toEqual([]);
    expect(result.total).toBe(0);
  });

  it('composes parent with status filter (AND)', async () => {
    const result = await seedAndFind(
      [
        ...PARENTS,
        { id: 'T001', parentId: 'T9758', status: 'pending' },
        { id: 'T002', parentId: 'T9758', status: 'done' },
        { id: 'T003', parentId: 'T8000', status: 'pending' },
      ],
      { parent: 'T9758', status: 'pending' },
    );
    expect(result.results.map((r) => r.id)).toEqual(['T001']);
  });

  it('composes parent with label filter (AND)', async () => {
    const result = await seedAndFind(
      [
        ...PARENTS,
        { id: 'T001', parentId: 'T9758', labels: ['bug'] },
        { id: 'T002', parentId: 'T9758', labels: ['feature'] },
        { id: 'T003', parentId: 'T8000', labels: ['bug'] },
      ],
      { parent: 'T9758', label: 'bug' },
    );
    expect(result.results.map((r) => r.id)).toEqual(['T001']);
  });

  it('parent filter alone (no query, no id) is valid filter-only mode', async () => {
    // Should NOT throw "query or --id required"
    const result = await seedAndFind([...PARENTS, { id: 'T001', parentId: 'T9758' }], {
      parent: 'T9758',
    });
    expect(result.results.map((r) => r.id)).toEqual(['T001']);
  });

  it('empty-string query with --parent does NOT bypass filter (T10108 regression)', async () => {
    // Empty-string query MUST be treated as "no query" so the parent filter still applies.
    // Pre-T10108: every task matched via fuzzyScore('', '<title>')===80, returning all 3.
    const result = await seedAndFind(
      [
        ...PARENTS,
        { id: 'T001', parentId: 'T9758' },
        { id: 'T002', parentId: 'T8000' },
        { id: 'T003', parentId: null },
      ],
      { query: '', parent: 'T9758' },
    );
    expect(result.results.map((r) => r.id)).toEqual(['T001']);
  });

  it('whitespace-only query is treated as no query', async () => {
    const result = await seedAndFind(
      [...PARENTS, { id: 'T001', parentId: 'T9758' }, { id: 'T002', parentId: 'T8000' }],
      { query: '   ', parent: 'T9758' },
    );
    expect(result.results.map((r) => r.id)).toEqual(['T001']);
  });

  it('routes Saga parents through parentId containment (ADR-073 §1)', async () => {
    const result = await seedAndFind(
      [
        { id: 'T9758', title: 'Saga under test', type: 'saga' },
        { id: 'T501', title: 'Member epic one', type: 'epic', parentId: 'T9758' },
        { id: 'T502', title: 'Member epic two', type: 'epic', parentId: 'T9758' },
        { id: 'T503', title: 'Not a member', type: 'epic', parentId: null },
      ],
      { parent: 'T9758' },
    );
    expect(result.results.map((r) => r.id).sort()).toEqual(['T501', 'T502']);
  });
});

describe('findTasks openOnly (T14929)', () => {
  const WIDGETS: Array<Partial<Task> & { id: string }> = [
    { id: 'T101', title: 'widget old', updatedAt: '2026-01-01T00:00:00.000Z' },
    { id: 'T102', title: 'widget new', updatedAt: '2026-03-01T00:00:00.000Z' },
    { id: 'T103', title: 'widget done', status: 'done' },
    { id: 'T104', title: 'widget dropped', status: 'cancelled' },
  ];

  it('leaves out terminal tasks, ranks equal scores by recency, and counts what it hid', async () => {
    const result = await seedAndFind(WIDGETS, { query: 'widget', openOnly: true });
    expect(result.results.map((r) => r.id)).toEqual(['T102', 'T101']);
    expect(result.hiddenTerminal).toBe(2);
  });

  it('searches every status without openOnly, and an explicit status overrides it', async () => {
    const all = await seedAndFind(WIDGETS, { query: 'widget' });
    expect(all.results).toHaveLength(4);
    expect(all.hiddenTerminal).toBeUndefined();
    const done = await findTasks(
      { query: 'widget', status: 'done', openOnly: true },
      env.tempDir,
      env.accessor,
    );
    expect(done.results.map((r) => r.id)).toEqual(['T103']);
  });

  it('still resolves a terminal task by id', async () => {
    const result = await seedAndFind(WIDGETS, { query: 'T103', openOnly: true });
    expect(result.results.map((r) => r.id)).toEqual(['T103']);
  });

  it('an --exact title lookup sees terminal tasks, so dedupe finds done duplicates', async () => {
    const result = await seedAndFind(WIDGETS, {
      query: 'widget done',
      exact: true,
      openOnly: true,
    });
    expect(result.results.map((r) => r.id)).toEqual(['T103']);
    expect(result.hiddenTerminal).toBeUndefined();
  });

  it('--include-archive keeps archived rows while still hiding done and cancelled', async () => {
    const result = await seedAndFind(
      [...WIDGETS, { id: 'T105', title: 'widget archived', status: 'archived' }],
      { query: 'widget', includeArchive: true, openOnly: true },
    );
    expect(result.results.map((r) => r.id).sort()).toEqual(['T101', 'T102', 'T105']);
    expect(result.hiddenTerminal).toBe(2);
    expect(result.population.archive).toBe('included');
  });
});
