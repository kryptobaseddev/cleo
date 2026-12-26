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

import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { ResumeBoard } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';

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
  return preview(row);
}

function preview(row: Record<string, SQLOutputValue>) {
  const id = row.id;
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) {
    // @sync-invariant none:input-shape a malformed imported reference cannot form a CLI command
    throw new Error('Invalid project memory identifier');
  }
  const title = typeof row.title === 'string' ? row.title.trim() : '';
  return {
    id,
    rule: lessonRuleError(title) ? null : title,
    _next: { fetch: `cleo memory fetch ${id}` },
  };
}

/** Return a valid `T<digits>` token for mention matching, or `null`. */
function validTaskMentionToken(id: string | undefined): string | null {
  return id && /^T[0-9]+$/.test(id) ? id : null;
}

/**
 * Whether `main.<table>_fts` exists, has all three content-sync triggers, and
 * matches `main.<table>`'s row count and max rowid (read-only, T15808).
 * Any absence, drift, or error returns `false` so callers fall back to a full
 * `INSTR`-prefiltered scan and can never hide a match.
 */
function isFts5IndexFresh(
  db: DatabaseSync,
  table: 'brain_decisions' | 'brain_observations',
): boolean {
  try {
    const fts = `${table}_fts`;
    const docsize = `${fts}_docsize`;
    const objs = db
      .prepare(
        `SELECT COUNT(*) AS found FROM main.sqlite_master
         WHERE (type = 'table' AND name IN (?, ?))
            OR (type = 'trigger' AND name IN (?, ?, ?))`,
      )
      .get(fts, docsize, `${table}_ai`, `${table}_ad`, `${table}_au`) as
      | { found: number }
      | undefined;
    if (!objs || objs.found !== 5) return false;
    const counts = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM main.${table}) AS rows,
           (SELECT COALESCE(MAX(rowid), 0) FROM main.${table}) AS maxRowid,
           (SELECT COUNT(*) FROM main.${docsize}) AS indexed,
           (SELECT COALESCE(MAX(id), 0) FROM main.${docsize}) AS maxIndexed`,
      )
      .get() as { rows: number; maxRowid: number; indexed: number; maxIndexed: number };
    return counts.rows === counts.indexed && counts.maxRowid === counts.maxIndexed;
  } catch {
    return false;
  }
}

/** Build an FTS5 column-scoped disjunction for valid `T<digits>` mention tokens. */
function buildFtsMentionQuery(
  columns: 'decision rationale' | 'title narrative',
  taskToken: string | null,
  epicToken: string | null,
): string | null {
  const tokens: string[] = [];
  if (taskToken) tokens.push(`"${taskToken}"`);
  if (epicToken && epicToken !== taskToken) tokens.push(`"${epicToken}"`);
  if (tokens.length === 0) return null;
  const expr = tokens.length === 1 ? tokens[0] : `(${tokens.join(' OR ')})`;
  return `{${columns}} : ${expr}`;
}

/**
 * Read a bounded project preview by explicit context, link or whole task id.
 *
 * @remarks Match private incident text in SQLite without returning it to the board.
 * Uses indexed links, explicit decision context columns, and fresh FTS5 indexes
 * to prefilter candidates before checking exact word-boundary `GLOB` mentions,
 * falling back to an `INSTR`-prefiltered scan whenever FTS5 is absent or stale
 * (T15808).
 *
 * @param db - The open project connection.
 * @param taskId - The live focus, continuation or first task on the board.
 * @param epicId - Its nearest epic, if known.
 * @returns Up to two entries of each kind, or undefined without a match.
 * @example
 * ```ts
 * const memory = readTaskMemoryPreview(db, 'T9005', 'T9000');
 * ```
 */
export function readTaskMemoryPreview(
  db: DatabaseSync,
  taskId: string,
  epicId?: string,
): ResumeBoard['taskMemory'] {
  const taskToken = validTaskMentionToken(taskId);
  const epicToken = validTaskMentionToken(epicId);
  const taskMention = taskToken ? `*[^a-zA-Z0-9_]${taskToken}[^a-zA-Z0-9_]*` : null;
  const epicMention = epicToken ? `*[^a-zA-Z0-9_]${epicToken}[^a-zA-Z0-9_]*` : null;
  const matches: NonNullable<ResumeBoard['taskMemory']>['matches'] = [];

  for (const type of ['decision', 'lesson'] as const) {
    const table = type === 'decision' ? 'brain_decisions' : 'brain_observations';
    const ftsQuery = buildFtsMentionQuery(
      type === 'decision' ? 'decision rationale' : 'title narrative',
      taskToken,
      epicToken,
    );
    const useFts = ftsQuery !== null && isFts5IndexFresh(db, table);
    const runPreviewQuery = (withFts: boolean): Array<Record<string, SQLOutputValue>> => {
      const ftsCte = withFts
        ? `, fts_hits AS (
             SELECT rowid FROM main.${table}_fts
             WHERE ${table}_fts MATCH :ftsQuery
           )`
        : '';
      const decisionScanFilter = withFts
        ? `context_task_id IN (:task, :epic)
             OR context_epic_id IN (:task, :epic)
             OR id IN (SELECT memory_id FROM links)
             OR rowid IN (SELECT rowid FROM fts_hits)`
        : ftsQuery === null
          ? `context_task_id IN (:task, :epic)
               OR context_epic_id IN (:task, :epic)
               OR id IN (SELECT memory_id FROM links)`
          : `context_task_id IN (:task, :epic)
               OR context_epic_id IN (:task, :epic)
               OR id IN (SELECT memory_id FROM links)
               OR (:taskToken IS NOT NULL AND (INSTR(decision, :taskToken) > 0 OR INSTR(rationale, :taskToken) > 0))
               OR (:epicToken IS NOT NULL AND (INSTR(decision, :epicToken) > 0 OR INSTR(rationale, :epicToken) > 0))`;
      const lessonScanFilter = withFts
        ? `id IN (SELECT memory_id FROM links)
             OR rowid IN (SELECT rowid FROM fts_hits)`
        : ftsQuery === null
          ? `id IN (SELECT memory_id FROM links)`
          : `id IN (SELECT memory_id FROM links)
               OR (:taskToken IS NOT NULL AND (INSTR(title, :taskToken) > 0 OR INSTR(COALESCE(narrative, ''), :taskToken) > 0))
               OR (:epicToken IS NOT NULL AND (INSTR(title, :epicToken) > 0 OR INSTR(COALESCE(narrative, ''), :epicToken) > 0))`;
      const source =
        type === 'decision'
          ? `SELECT id, decision AS title, decision || ' ' || rationale AS body,
               context_task_id AS task, context_epic_id AS epic, created_at,
               confirmation_state = 'proposed' AS proposed,
               superseded_by IS NOT NULL OR confirmation_state = 'superseded' AS superseded
             FROM main.brain_decisions
             WHERE (invalid_at IS NULL OR superseded_by IS NOT NULL)
               AND (${decisionScanFilter})`
          : `SELECT id, title, title || ' ' || COALESCE(narrative, '') AS body,
               NULL AS task, NULL AS epic, created_at, 0 AS proposed, superseded_by IS NOT NULL AS superseded
             FROM main.brain_observations
             WHERE type = 'lesson'
               AND (invalid_at IS NULL OR superseded_by IS NOT NULL)
               AND (${lessonScanFilter})`;
      const baseParams = {
        kind: type === 'decision' ? 'decision' : 'observation',
        task: taskId,
        epic: epicId ?? null,
        taskToken,
        epicToken,
        taskMention,
        epicMention,
      };
      const params = withFts ? { ...baseParams, ftsQuery } : baseParams;
      return db
        .prepare(`
        WITH links AS (
          SELECT task_id, memory_id FROM main.brain_memory_links
          WHERE memory_type = :kind AND task_id IN (:task, :epic)
        )${ftsCte}, candidates AS (${source}), ranked AS (
          SELECT id, title, proposed, superseded, created_at,
            CASE
              WHEN task = :task OR epic = :task OR id IN (SELECT memory_id FROM links WHERE task_id = :task)
                OR (:taskToken IS NOT NULL AND INSTR(body, :taskToken) > 0 AND (' ' || body || ' ') GLOB :taskMention) THEN 1
              WHEN epic = :epic OR task = :epic OR id IN (SELECT memory_id FROM links WHERE task_id = :epic)
                OR (:epicToken IS NOT NULL AND INSTR(body, :epicToken) > 0 AND (' ' || body || ' ') GLOB :epicMention) THEN 2
            END AS relevance
          FROM candidates
        )
        SELECT id, title, proposed, superseded FROM ranked WHERE relevance IS NOT NULL
        ORDER BY superseded, relevance, proposed, created_at DESC, id DESC LIMIT 2
      `)
        .all(params) as Array<Record<string, SQLOutputValue>>;
    };

    let rows: Array<Record<string, SQLOutputValue>>;
    if (useFts) {
      try {
        rows = runPreviewQuery(true);
      } catch {
        rows = runPreviewQuery(false);
      }
    } else {
      rows = runPreviewQuery(false);
    }

    for (const row of rows) {
      const { id, rule, _next } = preview(row);
      matches.push({
        id,
        type,
        title: rule,
        proposed: !!row.proposed,
        superseded: !!row.superseded,
        _next,
      });
    }
  }
  return matches.length ? { taskId, matches } : undefined;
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

/** The project brain's native handle. */
async function projectBrain(projectRoot: string): Promise<DatabaseSync> {
  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const db = getBrainNativeDb(projectRoot);
  // @sync-invariant none:local-only an unopened local store refuses the operation
  if (!db) throw new Error('BRAIN database unavailable while reading lessons');
  return db;
}

/** The main brain's native handle. */
async function globalBrain(): Promise<DatabaseSync> {
  const { getDualScopeNativeDb, openDualScopeDb } = await import('../store/dual-scope-db.js');
  return getDualScopeNativeDb(await openDualScopeDb('global'));
}

/**
 * Find the store holding a current lesson (T15658), the project brain first.
 *
 * @param projectRoot - Project whose brain is searched.
 * @param id - Lesson id.
 * @param scope - Search only this store.
 * @returns The store the lesson lives in.
 * @throws CleoError `E_NOT_FOUND` when no store holds such a lesson, or
 *   `E_LESSON_RETIRED` when it is no longer current.
 */
export async function requireCurrentLesson(
  projectRoot: string,
  id: string,
  scope?: 'project' | 'global',
): Promise<'project' | 'global'> {
  const stores = scope ? [scope] : (['project', 'global'] as const);
  for (const store of stores) {
    const db = store === 'project' ? await projectBrain(projectRoot) : await globalBrain();
    const row = db
      .prepare("SELECT * FROM main.brain_observations WHERE id = ? AND type = 'lesson'")
      .get(id);
    if (!row) continue;
    if (row.invalid_at === null) return store;
    // @sync-invariant none:input-shape a stale lesson id is refused before any write
    throw lessonRetiredError(id, row.superseded_by);
  }
  // @sync-invariant none:input-shape an unknown lesson id is refused before any write
  throw new CleoError(
    ExitCode.NOT_FOUND,
    `Lesson not found in the ${scope ?? 'project or global'} store: ${id}`,
    { codeName: 'E_NOT_FOUND', fix: 'cleo memory lessons --limit 200' },
  );
}

/** The refusal for a lesson that is no longer current, naming its replacement when known. */
function lessonRetiredError(id: string, successor?: unknown): CleoError {
  // @sync-invariant none:input-shape a stale lesson id is refused before any write
  return new CleoError(
    ExitCode.VERSION_CONFLICT,
    typeof successor === 'string'
      ? `Lesson ${id} was already replaced by ${successor}`
      : `Lesson ${id} is already retired`,
    {
      codeName: 'E_LESSON_RETIRED',
      fix: typeof successor === 'string' ? `cleo memory fetch ${successor}` : 'cleo memory lessons',
    },
  );
}

/**
 * Retire a current lesson, keeping its row as history (T15658). In either
 * store a replacement points the old row at its immediate successor and
 * transfers citations. Derivation alone never establishes a replacement.
 *
 * @param projectRoot - Project whose brain holds a project lesson.
 * @param id - Lesson id.
 * @param scope - Store the lesson lives in, from {@link requireCurrentLesson}.
 * @param successorId - The lesson that replaces it, if any.
 * @returns When it was retired.
 * @throws CleoError `E_LESSON_RETIRED` when another writer retired it first.
 */
export async function retireLesson(
  projectRoot: string,
  id: string,
  scope: 'project' | 'global',
  successorId?: string,
): Promise<string> {
  const store = await import('../store/memory-accessor.js');
  const at = new Date().toISOString().replace('T', ' ').slice(0, 19);
  let retired: number;
  if (successorId) {
    const replace = (db: DatabaseSync) =>
      store.supersedeObservationsNative(db, [{ id, survivorId: successorId }], at).length;
    retired =
      scope === 'global'
        ? await store.inGlobalCaptureFrame(replace)
        : replace(await projectBrain(projectRoot));
  } else if (scope === 'global') {
    retired = (await store.setGlobalInvalidAtWhere('observations', [id], at, null)).length;
  } else {
    const accessor = await store.getBrainAccessor(projectRoot);
    retired = (await accessor.setInvalidAtWhere('observations', [id], at, null)).length;
  }
  // @sync-invariant none:input-shape a lesson another writer retired first is refused; nothing changed
  if (retired === 0) throw lessonRetiredError(id);
  return at;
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
      async () => readLessons(await projectBrain(projectRoot), 'project', limit),
    ]);
  }
  if (scope !== 'project') {
    readers.push(['global', async () => readLessons(await globalBrain(), 'global', limit)]);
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
