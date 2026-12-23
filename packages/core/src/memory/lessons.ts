/**
 * Lessons: the curated, one-line-per-rule index of what went wrong and what
 * to do instead (T13949, owner decision D11181).
 *
 * A lesson is an observation of type `lesson`: the title holds the one-line
 * rule and the narrative holds why (the incident). Process lessons default to
 * the global (main) brain so every project and device reads them. The index
 * lists current lessons newest first; an invalidated (superseded) lesson is
 * hidden.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @module memory/lessons
 * @task T13949
 */

import type { DatabaseSync } from 'node:sqlite';

/** Longest one-line rule a lesson title may hold. */
export const LESSON_RULE_MAX = 200;

/** Which store a lessons read covers. */
export type LessonScope = 'project' | 'global' | 'all';

/** One row of the lessons index. */
export interface LessonEntry {
  /** Observation id. */
  id: string;
  /** The one-line rule (the observation title). */
  rule: string;
  /** Why: the incident behind the rule (the observation narrative). */
  why: string;
  /** Creation time, SQLite `datetime` shape. */
  createdAt: string;
  /** Store the lesson lives in. */
  scope: 'project' | 'global';
}

/**
 * Validate the one-line rule of a lesson before it is stored.
 *
 * @param title - The proposed rule; required for a lesson.
 * @returns An error message, or `null` when the rule is acceptable.
 * @example
 * ```ts
 * lessonRuleError('Run biome on the exact changed files before push'); // null
 * ```
 */
export function lessonRuleError(title: string | undefined): string | null {
  const rule = title?.trim() ?? '';
  if (!rule) return 'A lesson needs --title: the one-line rule (the text is the why)';
  if (/[\r\n]/.test(rule)) return 'A lesson rule (--title) must be one line';
  if (rule.length > LESSON_RULE_MAX)
    return `A lesson rule (--title) must be at most ${LESSON_RULE_MAX} characters`;
  return null;
}

const CURRENT_LESSONS = `FROM main.brain_observations
  WHERE type = 'lesson' AND invalid_at IS NULL
  ORDER BY created_at DESC, id DESC LIMIT ?`;

/**
 * Read the newest current lesson on the open project connection. Leave incident
 * narratives in BRAIN and withhold malformed legacy rules in their entirety.
 *
 * @param db - The project store used by this resume snapshot.
 * @returns A bounded reference or undefined when the project has no lesson.
 * @example
 * ```ts
 * const lesson = readProjectLessonPreview(db);
 * ```
 */
export function readProjectLessonPreview(db: DatabaseSync) {
  const row = db.prepare(`SELECT id, title ${CURRENT_LESSONS}`).get(1);
  if (!row) return undefined;
  const id = row.id;
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) {
    // @sync-invariant none:input-shape a malformed imported reference cannot form a CLI command
    throw new Error('Invalid project lesson identifier');
  }
  const title = typeof row.title === 'string' ? row.title.trim() : '';
  return {
    id,
    rule: lessonRuleError(title) ? null : title,
    _next: { fetch: `cleo memory fetch ${id}` },
  };
}

/** Read current lessons from one store, newest first. */
function readLessons(db: DatabaseSync, scope: 'project' | 'global', limit: number): LessonEntry[] {
  return db
    .prepare(`SELECT id, title, narrative, created_at ${CURRENT_LESSONS}`)
    .all(limit)
    .map((row) => ({
      id: String(row.id),
      rule: String(row.title ?? ''),
      why: String(row.narrative ?? ''),
      createdAt: String(row.created_at ?? ''),
      scope,
    }));
}

/**
 * List current lessons, newest first, from the project brain, the global
 * (main) brain, or both.
 *
 * With scope `all` each store is read on its own: a store that fails is
 * reported to `onStoreError` and the other store's lessons are still listed.
 * When every store fails the call throws one error naming each store's cause,
 * and `onStoreError` is not called.
 *
 * @param projectRoot - Project whose brain is read for `project` / `all`.
 * @param options - `scope` (default `all`), `limit` (default 50),
 *   `perStore` (keep each store's `limit` newest rather than the `limit`
 *   newest overall, so one store never crowds the other out; T15050) and
 *   `onStoreError`, told which store failed under scope `all`.
 * @returns Lessons merged across the requested stores, newest first.
 * @example
 * ```ts
 * const lessons = await listLessons(root, { scope: 'all', limit: 20 });
 * ```
 */
export async function listLessons(
  projectRoot: string,
  options: {
    scope?: LessonScope;
    limit?: number;
    perStore?: boolean;
    onStoreError?: (scope: 'project' | 'global', error: Error) => void;
  } = {},
): Promise<LessonEntry[]> {
  const scope = options.scope ?? 'all';
  const limit = options.limit ?? 50;
  const readers: Array<['project' | 'global', () => Promise<LessonEntry[]>]> = [];
  if (scope !== 'global') {
    readers.push([
      'project',
      async () => {
        const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
        await getBrainDb(projectRoot);
        const db = getBrainNativeDb(projectRoot);
        // @sync-invariant none:local-only a read that cannot open the brain writes nothing
        if (!db) throw new Error('BRAIN database unavailable while listing lessons');
        return readLessons(db, 'project', limit);
      },
    ]);
  }
  if (scope !== 'project') {
    readers.push([
      'global',
      async () => {
        const { getDualScopeNativeDb, openDualScopeDb } = await import('../store/dual-scope-db.js');
        return readLessons(getDualScopeNativeDb(await openDualScopeDb('global')), 'global', limit);
      },
    ]);
  }
  const lessons: LessonEntry[] = [];
  const errors: Array<['project' | 'global', Error]> = [];
  for (const [store, read] of readers) {
    try {
      lessons.push(...(await read()));
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (readers.length === 1) throw error;
      errors.push([store, error]);
    }
  }
  if (errors.length === readers.length) {
    // @sync-invariant none:local-only a read that reached no store writes nothing
    throw new Error(errors.map(([store, error]) => `${store} brain: ${error.message}`).join('; '));
  }
  for (const [store, error] of errors) options.onStoreError?.(store, error);
  const newestFirst = lessons.sort((a, b) =>
    a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0,
  );
  return options.perStore ? newestFirst : newestFirst.slice(0, limit);
}
