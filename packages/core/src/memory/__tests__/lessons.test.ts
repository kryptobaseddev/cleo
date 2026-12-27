/**
 * Lessons index and rule validation (T13949, owner decision D11181).
 *
 * @task T13949
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, assert, beforeEach, describe, expect, it } from 'vitest';
import {
  LESSON_RULE_MAX,
  lessonRuleError,
  listLessons,
  readTaskMemoryPreview,
} from '../lessons.js';

describe('lessonRuleError (T13949)', () => {
  it('accepts a one-line rule and refuses a missing, multi-line or overlong one', () => {
    expect(lessonRuleError('Run biome on the exact changed files before push')).toBeNull();
    expect(lessonRuleError(undefined)).toMatch(/--title/);
    expect(lessonRuleError('   ')).toMatch(/--title/);
    expect(lessonRuleError('first line\nsecond line')).toMatch(/one line/);
    expect(lessonRuleError('x'.repeat(LESSON_RULE_MAX + 1))).toMatch(/at most/);
  });
});

describe('listLessons (T13949)', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cleo-lessons-'));
    await mkdir(join(root, '.cleo'), { recursive: true });
    process.env['CLEO_DIR'] = join(root, '.cleo');
  });

  afterEach(async () => {
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    delete process.env['CLEO_DIR'];
    await rm(root, { recursive: true, force: true });
  });

  it('lists current project lessons newest first and hides superseded ones', async () => {
    const { getBrainAccessor } = await import('../../store/memory-accessor.js');
    const { getBrainNativeDb } = await import('../../store/memory-sqlite.js');
    const accessor = await getBrainAccessor(root);
    const add = (id: string, type: 'lesson' | 'discovery', title: string, createdAt: string) =>
      accessor.addObservation({
        id,
        type,
        title,
        narrative: `why ${id}`,
        sourceType: 'manual',
        createdAt,
      });
    await add('O-old', 'lesson', 'Old rule', '2026-10-01 00:00:00');
    await add('O-new', 'lesson', 'New rule', '2026-10-20 00:00:00');
    await add('O-gone', 'lesson', 'Superseded rule', '2026-10-21 00:00:00');
    await add('O-note', 'discovery', 'Not a lesson', '2026-10-22 00:00:00');
    getBrainNativeDb(root)!
      .prepare(
        "UPDATE brain_observations SET invalid_at = '2026-10-22 00:00:00' WHERE id = 'O-gone'",
      )
      .run();

    const lessons = await listLessons(root, { scope: 'project' });

    expect(lessons.map((l) => l.id)).toEqual(['O-new', 'O-old']);
    expect(lessons[0]).toMatchObject({ rule: 'New rule', why: 'why O-new', scope: 'project' });
    const history = await listLessons(root, { scope: 'project', includeHistory: true });
    expect(history).toEqual([
      expect.objectContaining({ id: 'O-gone', historical: true }),
      ...lessons,
    ]);
  });

  it('keeps project lessons when 50 newer global lessons fill the pool, with perStore (T15050)', async () => {
    const { _resetDualScopeDbCache } = await import('../../store/dual-scope-db.js');
    const { getBrainAccessor } = await import('../../store/memory-accessor.js');
    const { observeGlobalBrain } = await import('../global-brain.js');
    const accessor = await getBrainAccessor(root);
    await accessor.addObservation({
      id: 'O-project-rule',
      type: 'lesson',
      title: 'Older project rule',
      narrative: 'why',
      sourceType: 'manual',
      createdAt: '2026-01-01 00:00:00',
    });
    _resetDualScopeDbCache();
    process.env['CLEO_HOME'] = join(root, 'home');
    try {
      for (let i = 0; i < 50; i++) {
        await observeGlobalBrain({
          text: `global incident number ${i} with its own cause`,
          title: `Global rule ${i}`,
          type: 'lesson',
        });
      }
      const merged = await listLessons(root, { scope: 'all', limit: 50 });
      expect(merged.map((lesson) => lesson.id)).not.toContain('O-project-rule');
      const perStore = await listLessons(root, { scope: 'all', limit: 50, perStore: true });
      expect(perStore).toHaveLength(51);
      expect(perStore.filter((lesson) => lesson.scope === 'project').map((l) => l.id)).toEqual([
        'O-project-rule',
      ]);
    } finally {
      delete process.env['CLEO_HOME'];
      _resetDualScopeDbCache();
    }
  });

  it('still lists project lessons when the global brain fails under scope all (T14003)', async () => {
    const { writeFile } = await import('node:fs/promises');
    const { _resetDualScopeDbCache } = await import('../../store/dual-scope-db.js');
    const { getBrainAccessor } = await import('../../store/memory-accessor.js');
    const accessor = await getBrainAccessor(root);
    await accessor.addObservation({
      id: 'O-rule',
      type: 'lesson',
      title: 'Project rule',
      narrative: 'why',
      sourceType: 'manual',
    });
    // CLEO_HOME is a file, so the global store cannot open.
    const home = join(root, 'home-is-a-file');
    await writeFile(home, '');
    _resetDualScopeDbCache();
    process.env['CLEO_HOME'] = home;
    try {
      const failed: string[] = [];
      const lessons = await listLessons(root, {
        scope: 'all',
        onStoreError: (store) => failed.push(store),
      });
      expect(lessons.map((lesson) => lesson.id)).toEqual(['O-rule']);
      expect(failed).toEqual(['global']);
      await expect(listLessons(root, { scope: 'global' })).rejects.toThrow();
      // T14005: with both stores broken, one error names each, and no per-store report.
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();
      const savedDir = process.env['CLEO_DIR'];
      process.env['CLEO_DIR'] = home;
      failed.length = 0;
      try {
        await expect(
          listLessons(join(root, 'nowhere'), {
            scope: 'all',
            onStoreError: (store) => failed.push(store),
          }),
        ).rejects.toThrow(/^project brain: .+; global brain: /);
        expect(failed).toEqual([]);
      } finally {
        process.env['CLEO_DIR'] = savedDir;
      }
    } finally {
      delete process.env['CLEO_HOME'];
      _resetDualScopeDbCache();
    }
  });
});

describe('project-scope lessons keep their kind through the extraction gate (T13989)', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cleo-lessons-dedup-'));
    await mkdir(join(root, '.cleo'), { recursive: true });
    process.env['CLEO_DIR'] = join(root, '.cleo');
  });

  afterEach(async () => {
    const { closeBrainDb, resetBrainDbState } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    resetBrainDbState();
    delete process.env['CLEO_DIR'];
    await rm(root, { recursive: true, force: true });
  });

  const why = 'Two PRs went red because biome was skipped on scripts/ before the push.';

  it('stores a lesson whose text already exists as a plain observation, and lists it', async () => {
    const { observeBrain } = await import('../retrieval/observe.js');
    const plain = await observeBrain(root, { text: why, type: 'discovery', sourceType: 'manual' });
    expect(plain.stored).not.toBe(false);
    const lesson = await observeBrain(root, {
      text: why,
      title: 'Biome the exact changed set before every push',
      type: 'lesson',
      sourceType: 'manual',
    });
    expect(lesson.stored).not.toBe(false);
    expect(lesson.id).not.toBe(plain.id);
    const lessons = await listLessons(root, { scope: 'project' });
    expect(lessons.map((l) => [l.id, l.rule])).toEqual([
      [lesson.id, 'Biome the exact changed set before every push'],
    ]);
  });

  it('still merges an identical lesson, and keeps a plain duplicate out of the lesson', async () => {
    const { observeBrain } = await import('../retrieval/observe.js');
    const first = await observeBrain(root, {
      text: why,
      title: 'Biome the exact changed set before every push',
      type: 'lesson',
      sourceType: 'manual',
    });
    const again = await observeBrain(root, {
      text: why,
      title: 'Biome the exact changed set before every push',
      type: 'lesson',
      sourceType: 'manual',
    });
    expect(again).toMatchObject({ id: first.id, stored: false, gateAction: 'merged' });
    // A plain observation of the same text is stored on its own, not merged into the lesson.
    const plain = await observeBrain(root, { text: why, type: 'discovery', sourceType: 'manual' });
    expect(plain.stored).not.toBe(false);
    expect(plain.id).not.toBe(first.id);
    expect((await listLessons(root, { scope: 'project' })).map((l) => l.id)).toEqual([first.id]);
  });
});

describe('readTaskMemoryPreview prefiltering and equivalence (T15808)', () => {
  let root: string;
  let db: DatabaseSync;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cleo-lessons-preview-'));
    await mkdir(join(root, '.cleo'), { recursive: true });
    process.env['CLEO_DIR'] = join(root, '.cleo');
    const { getBrainAccessor } = await import('../../store/memory-accessor.js');
    const { getBrainNativeDb } = await import('../../store/memory-sqlite.js');
    const { ensureFts5Tables } = await import('../brain-search.js');
    await getBrainAccessor(root);
    const nativeDb = getBrainNativeDb(root);
    assert.isNotNull(nativeDb);
    db = nativeDb;
    expect(ensureFts5Tables(db)).toBe(true);
  });

  afterEach(async () => {
    const { closeBrainDb, resetBrainDbState } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    resetBrainDbState();
    delete process.env['CLEO_DIR'];
    await rm(root, { recursive: true, force: true });
  });

  // Keep the pre-T15808 SQL independent of the candidate filter under test.
  function referenceIds(taskId: string, epicId?: string) {
    const mentions = (id: string | undefined) =>
      id && /^T[0-9]+$/.test(id) ? `*[^a-zA-Z0-9_]${id}[^a-zA-Z0-9_]*` : null;
    const matches: string[] = [];
    for (const type of ['decision', 'lesson'] as const) {
      const source =
        type === 'decision'
          ? `SELECT id, decision AS title, decision || ' ' || rationale AS body,
           context_task_id AS task, context_epic_id AS epic, created_at,
           confirmation_state = 'proposed' AS proposed,
           superseded_by IS NOT NULL OR confirmation_state = 'superseded' AS superseded
         FROM main.brain_decisions WHERE (invalid_at IS NULL OR superseded_by IS NOT NULL)`
          : `SELECT id, title, title || ' ' || COALESCE(narrative, '') AS body,
           NULL AS task, NULL AS epic, created_at, 0 AS proposed, superseded_by IS NOT NULL AS superseded
         FROM main.brain_observations WHERE type = 'lesson' AND (invalid_at IS NULL OR superseded_by IS NOT NULL)`;
      const rows = db
        .prepare(`
      WITH candidates AS (${source}), links AS (
        SELECT task_id, memory_id FROM main.brain_memory_links
        WHERE memory_type = :kind AND task_id IN (:task, :epic)
      ), ranked AS (
        SELECT id, title, proposed, superseded, created_at,
          CASE
            WHEN task = :task OR epic = :task OR id IN (SELECT memory_id FROM links WHERE task_id = :task)
              OR (' ' || body || ' ') GLOB :taskMention THEN 1
            WHEN epic = :epic OR task = :epic OR id IN (SELECT memory_id FROM links WHERE task_id = :epic)
              OR (' ' || body || ' ') GLOB :epicMention THEN 2
          END AS relevance
        FROM candidates
      )
      SELECT id, title, proposed, superseded FROM ranked WHERE relevance IS NOT NULL
      ORDER BY superseded, relevance, proposed, created_at DESC, id DESC LIMIT 2
    `)
        .all({
          kind: type === 'decision' ? 'decision' : 'observation',
          task: taskId,
          epic: epicId ?? null,
          taskMention: mentions(taskId),
          epicMention: mentions(epicId),
        });
      for (const row of rows) matches.push(String(row.id));
    }
    return matches;
  }

  it('ranks links, context and whole IDs before epic matches, preserving status and order', () => {
    db.exec(`
      INSERT INTO main.brain_observations (id, type, title, narrative, source_type, created_at)
      VALUES
        ('O-boundary-ext', 'lesson', 'T90050', 'foo_T9005 and T9005_bar', 'manual', '2026-10-20'),
        ('O-task-mention', 'lesson', 'Lesson mentioning T9005', NULL, 'manual', '2026-10-15'),
        ('O-task-link', 'lesson', 'Linked lesson', NULL, 'manual', '2026-10-18'),
        ('O-epic-mention', 'lesson', 'Epic T9000 rule', NULL, 'manual', '2026-10-19'),
        ('O-superseded', 'lesson', 'Old T9005 lesson', NULL, 'manual', '2026-10-25');
      UPDATE main.brain_observations SET superseded_by = 'O-task-link', invalid_at = '2026-10-25'
        WHERE id = 'O-superseded';
      INSERT INTO main.brain_memory_links (memory_type, memory_id, task_id, link_type, created_at)
        VALUES ('observation', 'O-task-link', 'T9005', 'applies_to', '2026-10-18');
      INSERT INTO main.brain_decisions
        (id, type, decision, rationale, confidence, context_task_id, confirmation_state, created_at)
      VALUES
        ('D-accepted', 'technical', 'Via context', 'Rationale', 'high', 'T9005', 'accepted', '2026-10-10'),
        ('D-proposed', 'technical', 'Via text', 'See T9005', 'medium', NULL, 'proposed', '2026-10-20'),
        ('D-superseded', 'technical', 'Old decision', 'Rationale', 'low', 'T9005', 'superseded', '2026-10-25');
    `);

    const result = readTaskMemoryPreview(db, 'T9005', 'T9000');
    expect(result?.taskId).toBe('T9005');
    const decisions = result?.matches.filter((m) => m.type === 'decision') ?? [];
    const lessons = result?.matches.filter((m) => m.type === 'lesson') ?? [];
    expect(
      decisions.map((d) => ({ id: d.id, proposed: d.proposed, superseded: d.superseded })),
    ).toEqual([
      { id: 'D-accepted', proposed: false, superseded: false },
      { id: 'D-proposed', proposed: true, superseded: false },
    ]);
    expect(lessons.map((l) => l.id)).toEqual(['O-task-link', 'O-task-mention']);
  });

  it('matches IDs next to non-ASCII text in both lessons and decisions', () => {
    db.exec(`
      INSERT INTO main.brain_observations (id, type, title, narrative, source_type, created_at)
      VALUES ('O-unicode', 'lesson', 'Unicode', '修复T100的问题', 'manual', '2026-10-20');
      INSERT INTO main.brain_decisions (id, type, decision, rationale, confidence, created_at)
      VALUES ('D-unicode', 'technical', 'éT100٣', '', 'high', '2026-10-20');
    `);
    expect(readTaskMemoryPreview(db, 'T100')?.matches.map((m) => m.id)).toEqual([
      'D-unicode',
      'O-unicode',
    ]);
  });

  it('matches the original ordered IDs for 256 queries on seeded randomized records', () => {
    let seed = 15808;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const pick = (values: string[]) => values[Math.floor(rand() * values.length)] as string;
    const seps = [' ', '(', ')', ':', '-', '_', '/', '.', ',', '—', 'é', '修复', '²', '٣', ''];
    const ids = Array.from({ length: 256 }, (_, i) => `T${100 + i}`);
    const tokens = [...ids, 'T1000', 'T10', 't100', 'xT100', 'T100x', 'T100_1', 'alpha'];
    const mkText = () => {
      const parts = 2 + Math.floor(rand() * 3);
      let out = '';
      for (let i = 0; i < parts; i++) out += `${pick(seps)}${pick(tokens)}${pick(seps)}`;
      return out.trim();
    };

    const insDecision = db.prepare(
      `INSERT INTO main.brain_decisions
        (id, type, decision, rationale, confidence, context_task_id, context_epic_id, created_at, confirmation_state, superseded_by, invalid_at)
       VALUES (?, 'technical', ?, ?, 'medium', ?, ?, ?, ?, ?, ?)`,
    );
    const insObs = db.prepare(
      `INSERT INTO main.brain_observations
        (id, type, title, narrative, source_type, created_at, superseded_by, invalid_at)
       VALUES (?, ?, ?, ?, 'manual', ?, ?, ?)`,
    );
    const insLink = db.prepare(
      `INSERT OR IGNORE INTO main.brain_memory_links (memory_type, memory_id, task_id, link_type, created_at)
       VALUES (?, ?, ?, 'applies_to', '2026-01-15 00:00:00')`,
    );

    for (let i = 0; i < 300; i++) {
      const created = `2026-01-${String(1 + (i % 28)).padStart(2, '0')} 12:00:00`;
      insDecision.run(
        `D${i}`,
        mkText(),
        mkText(),
        rand() < 0.1 ? pick(ids) : null,
        rand() < 0.1 ? pick(ids) : null,
        created,
        pick(['accepted', 'proposed', 'superseded']),
        i > 0 && rand() < 0.2 ? 'D0' : null,
        rand() < 0.2 ? '2026-02-01 00:00:00' : null,
      );
      if (rand() < 0.1) insLink.run('decision', `D${i}`, pick(ids));
      insObs.run(
        `O${i}`,
        rand() < 0.75 ? 'lesson' : 'discovery',
        mkText(),
        rand() < 0.2 ? null : mkText(),
        created,
        i > 0 && rand() < 0.2 ? 'O0' : null,
        rand() < 0.2 ? '2026-02-01 00:00:00' : null,
      );
      if (rand() < 0.1) insLink.run('observation', `O${i}`, pick(ids));
    }

    for (const task of ids) {
      const epic = rand() < 0.25 ? undefined : pick(ids);
      const actual = readTaskMemoryPreview(db, task, epic)?.matches.map((m) => m.id) ?? [];
      expect(actual, `task=${task}, epic=${epic}`).toEqual(referenceIds(task, epic));
    }
  });

  it('reads live text when FTS triggers drift or the index is stale or missing', async () => {
    const { getBrainAccessor } = await import('../../store/memory-accessor.js');
    const accessor = await getBrainAccessor(root);
    await accessor.addObservation({
      id: 'O-drift',
      type: 'lesson',
      title: 'Initial unrelated lesson',
      narrative: 'Nothing here yet',
      sourceType: 'manual',
      createdAt: '2026-10-01 00:00:00',
    });
    // A no-op with the right name and columns leaves counts and rowids unchanged.
    db.exec(`
      DROP TRIGGER main.brain_observations_au;
      CREATE TRIGGER brain_observations_au AFTER UPDATE OF id, title, narrative
        ON brain_observations BEGIN SELECT 1; END;
      UPDATE main.brain_observations SET narrative = 'Now covers T9112 in full' WHERE id = 'O-drift';
    `);
    expect(
      db
        .prepare(
          "SELECT rowid FROM main.brain_observations_fts WHERE brain_observations_fts MATCH 'T9112'",
        )
        .get(),
    ).toBeUndefined();
    const driftRes = readTaskMemoryPreview(db, 'T9112');
    expect(driftRes?.matches.map((m) => m.id)).toEqual(['O-drift']);

    // Simulate stale index: drop sync trigger and insert a matching row not present in FTS5.
    db.exec('DROP TRIGGER brain_observations_ai');
    db.prepare(
      `INSERT INTO main.brain_observations (id, type, title, narrative, source_type, created_at)
       VALUES ('O-unindexed', 'lesson', 'Missed by stale FTS for T9111', 'Critical T9111 fix', 'manual', '2026-10-20 00:00:00')`,
    ).run();

    const staleRes = readTaskMemoryPreview(db, 'T9111');
    expect(staleRes?.matches.map((m) => m.id)).toEqual(['O-unindexed']);

    // Simulate missing FTS5 table completely.
    db.exec('DROP TABLE brain_observations_fts');
    db.exec('DROP TABLE brain_decisions_fts');
    const missingRes = readTaskMemoryPreview(db, 'T9111');
    expect(missingRes?.matches.map((m) => m.id)).toEqual(['O-unindexed']);
  });
});
