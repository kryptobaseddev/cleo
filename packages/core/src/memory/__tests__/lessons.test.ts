/**
 * Lessons index and rule validation (T13949, owner decision D11181).
 *
 * @task T13949
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LESSON_RULE_MAX, lessonRuleError, listLessons } from '../lessons.js';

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
