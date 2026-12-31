/**
 * Lexical task search with explicit fuzzy opt-in and match provenance.
 * @task T4460
 * @epic T4454
 */

import type {
  MinimalTaskRecord,
  RecordProjectionDisclosure,
  Task,
  TaskKind,
  TaskMatch,
  TaskPopulation,
  TaskQueryFilters,
  TaskRecord,
  TaskStatus,
  TasksFindResult,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { discloseProjection } from '../dispatch/mvi-projection.js';
import { type EngineResult, engineSuccess } from '../engine-result.js';
import { CleoError } from '../errors.js';
import { cleoErrorToEngineResult } from '../errors-to-engine.js';
import type { NextDirectives } from '../mvi-helpers.js';
import { taskListItemNext } from '../mvi-helpers.js';
import type { DataAccessor } from '../store/data-accessor.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { taskToRecord } from './engine-converters.js';
import { paginateTaskPopulation, readTaskPopulation } from './population.js';

/** Minimal task info for search results. */
export interface FindResult extends RecordProjectionDisclosure {
  id: string;
  title: string;
  status: string;
  priority: string;
  type?: string;
  parentId?: string | null;
  /** Dependency IDs — essential for agents to determine task readiness. @task T091 */
  depends?: string[];
  /** Scope size estimate. @task T091 */
  size?: string;
  /**
   * Bug severity axis — P0|P1|P2|P3, or null/undefined when unset.
   * Surfaced so the unified urgency surface (T9905) can identify P0/P1 tasks
   * without a follow-up `cleo show` per row.
   * @task T9905
   */
  severity?: string | null;
  score: number;
  /** Explicit retrieval basis retained through compact projections. */
  match: TaskMatch;
  /** Progressive disclosure directives for follow-up operations. */
  _next?: NextDirectives;
}

/** Options for finding tasks. */
export interface FindTasksOptions {
  query?: string;
  id?: string;
  exact?: boolean;
  /** Explicitly enable character-subsequence fallback. */
  fuzzy?: boolean;
  status?: TaskStatus;
  field?: string;
  includeArchive?: boolean;
  limit?: number;
  offset?: number;
  /**
   * Filter by task kind axis. Accepts any valid {@link TaskKind} value.
   * @task T944
   * @task T9072
   */
  kind?: TaskKind;
  /**
   * Unified urgency surface (T9905).
   *
   * When `true`, the predicate is
   *
   *   `priority IN ('critical','high') OR severity IN ('P0','P1')`
   *
   * combining the two orthogonal urgency axes (priority + severity) into a
   * single filter so agents don't have to query each axis separately.
   * Composes with other filters via AND (e.g. `--urgent --status pending`).
   *
   * @task T9905
   */
  urgent?: boolean;
  /**
   * Filter by label — selects tasks whose `labels` array contains this
   * value. Composes with other filters via AND (e.g. `--label bug --status pending`).
   * Filter-only mode: passing only `--label` with no `query`/`--id` is valid
   * and returns every task carrying the label.
   *
   * Closes GH#393 — gives `cleo find --label <name>` parity with the
   * positional `cleo labels <name>` surface.
   *
   * @task T9904
   */
  label?: string;
  /**
   * Filter by parent task ID — restricts the result set to tasks whose
   * `parentId` equals this value. Mirrors the `--parent` axis on
   * `cleo list`.
   *
   * When the parent target is a Saga, membership is resolved from canonical
   * `parentId` containment. `task_relations` rows are soft non-containment
   * context only and must not drive parent filtering.
   *
   * Composes with other filters via AND. Filter-only mode is valid:
   * `cleo find --parent <id>` with no query / no --id returns every
   * task that hangs under the parent.
   *
   * @task T10108
   * @saga T9862
   */
  parent?: string;
  /**
   * Leave out terminal tasks (`done`, `cancelled`, and `archived` unless
   * `includeArchive`) unless a status filter asks for one or the search is an
   * id or `exact` title lookup. `cleo find` sets it by default and clears it
   * for `--all`; other callers keep every status.
   *
   * @task T14929
   */
  openOnly?: boolean;
}

/** Result of finding tasks. */
export interface FindTasksResult {
  results: FindResult[];
  total: number;
  population: TaskPopulation;
  query: string;
  searchType: TaskMatch['kind'];
  /** Matches left out by {@link FindTasksOptions.openOnly}; present only when it applied. */
  hiddenTerminal?: number;
}

/**
 * Predicate for the unified urgency surface (T9905).
 *
 * Returns `true` when the task satisfies the disjunctive predicate
 *
 *   `priority IN ('critical','high') OR severity IN ('P0','P1')`
 *
 * Exported for reuse by `coreTaskNext` (scoring boost) and the briefing
 * computation so the three callers share a single definition of "urgent".
 *
 * @task T9905
 */
export function isUrgentTask(task: {
  priority?: string | null;
  severity?: string | null;
}): boolean {
  const p = task.priority ?? '';
  const s = task.severity ?? '';
  return p === 'critical' || p === 'high' || s === 'P0' || s === 'P1';
}

/**
 * Lowest score that counts as a STRONG match (T12067).
 *
 * Scores split into two tiers:
 *
 *   - **Strong** (>= this floor) — exact title (100), full-query substring
 *     (80), or every query word present somewhere in the text (70).
 *   - **Weak** (< this floor) — a partial word match, or a bare character
 *     *subsequence* match. `'deadline'` is a subsequence of a surprising
 *     number of English sentences, so this tier is noise whenever anything
 *     better exists.
 *
 * With explicit fuzzy opt-in, {@link findTasks} keeps the weak tier only when NO strong match was found,
 * which preserves typo tolerance for genuinely obscure queries without
 * letting the weak tier flood a normal search.
 *
 * @task T12067
 */
export const RELEVANCE_STRONG_MIN = 40;

/**
 * Calculate fuzzy match score between query and text.
 * Higher score = better match. 0 = no match.
 *
 * Tiers, highest first — see {@link RELEVANCE_STRONG_MIN}:
 *
 * | Score  | Tier   | Condition                                       |
 * |--------|--------|-------------------------------------------------|
 * | 100    | strong | text equals query                               |
 * | 80     | strong | text contains the whole query as a substring    |
 * | 70     | strong | EVERY query word appears somewhere in the text  |
 * | 10..30 | weak   | SOME query words appear (partial multi-word)    |
 * | 10..30 | weak   | query is a character subsequence of the text    |
 * | 0      | —      | no match                                        |
 *
 * Before T12067 a partial multi-word match scored `40 + share * 40`, so
 * matching just one word of `"saga tree"` returned 60 — a strong-tier score
 * for a weak-tier match. `cleo find "saga tree"` consequently reported 1818
 * matches out of 4980 tasks (37%). Ranking was never the problem (the two
 * genuine `saga tree` tasks already sorted first); the inflated tail was.
 *
 * @param query - the search string.
 * @param text  - the text to score it against (task title or description).
 * @returns a score in [0, 100].
 *
 * @task T4460
 * @task T12067
 *
 * @example
 * ```ts
 * // Exact match returns the maximum score (100)
 * const exact = fuzzyScore('auth', 'auth');
 * console.assert(exact === 100, 'exact match → 100');
 *
 * // Substring match returns a high score (80)
 * const contains = fuzzyScore('auth', 'authentication module');
 * console.assert(contains === 80, 'substring match → 80');
 *
 * // Every query word present, but not contiguously → strong tier (70)
 * const allWords = fuzzyScore('saga tree', 'tree view for a saga');
 * console.assert(allWords === 70, 'all words present → 70');
 *
 * // Only one of two query words present → WEAK tier, below the floor
 * const someWords = fuzzyScore('saga tree', 'convert show/list/tree wrappers');
 * console.assert(someWords < RELEVANCE_STRONG_MIN, 'partial words → weak');
 *
 * // No match at all returns 0
 * const none = fuzzyScore('xyz', 'authentication');
 * console.assert(none === 0, 'no match → 0');
 *
 * // Scores are comparable — substring beats partial character match
 * const partial = fuzzyScore('athn', 'authentication');
 * console.assert(partial < contains, 'partial < full-substring');
 * ```
 */
export function fuzzyScore(query: string, text: string): number {
  const q = query.toLowerCase();
  const t = text.toLowerCase();

  // Exact match
  if (t === q) return 100;

  // Contains full query
  if (t.includes(q)) return 80;

  // Word-boundary match
  const words = t.split(/\s+/);
  const queryWords = q.split(/\s+/);
  let wordMatchCount = 0;
  for (const qw of queryWords) {
    if (words.some((w) => w.startsWith(qw) || w.includes(qw))) {
      wordMatchCount++;
    }
  }
  if (wordMatchCount > 0) {
    // T12067: only a COMPLETE word cover is a strong match. A partial cover
    // shares the weak tier with subsequence matches, so it surfaces only when
    // nothing stronger exists.
    const share = wordMatchCount / queryWords.length;
    return share === 1 ? 70 : 10 + share * 20;
  }

  // Character sequence match
  let qIdx = 0;
  let matched = 0;
  for (let tIdx = 0; tIdx < t.length && qIdx < q.length; tIdx++) {
    if (t[tIdx] === q[qIdx]) {
      matched++;
      qIdx++;
    }
  }
  if (qIdx === q.length) {
    return 10 + (matched / t.length) * 20;
  }

  return 0;
}

/**
 * Parse `status:value` / `kind:value` / `priority:value` tokens embedded in
 * a fuzzy query string and lift them into the filter options.
 *
 * Users naturally type `cleo find "status:pending"` expecting it to filter
 * rather than fuzzy-match against title/description. This helper rewrites
 * the options so the filter lifts out of the query token and only the
 * remaining words stay in the free-text search.
 *
 * Recognised fields: `status`, `kind`, `priority`, `type`, `id`, `label` (T9904).
 * Unrecognised `key:value` tokens pass through as-is (treated as fuzzy
 * text) to preserve user intent.
 *
 * @param options - The raw find options supplied by the caller.
 * @returns A new options object with filters lifted and the fuzzy `query`
 *   reduced to the non-filter tokens, or the same object if nothing
 *   changed.
 *
 * @task T1187-followup / v2026.4.114
 * @task T9072
 *
 * @example
 * ```ts
 * // Inline status token is lifted; remaining text stays as query
 * const result = extractInlineFilters({ query: 'status:pending auth flow' });
 * console.assert(result.status === 'pending', 'status lifted from query');
 * console.assert(result.query === 'auth flow', 'remaining text preserved as query');
 *
 * // Kind token lifted similarly
 * const result2 = extractInlineFilters({ query: 'kind:bug login crash' });
 * console.assert(result2.kind === 'bug', 'kind lifted from query');
 * console.assert(result2.query === 'login crash', 'remaining text preserved');
 *
 * // No inline tokens — options returned unchanged
 * const result3 = extractInlineFilters({ query: 'auth module' });
 * console.assert(result3.query === 'auth module', 'plain query unchanged');
 * console.assert(result3.status === undefined, 'status remains undefined');
 * ```
 */
export function extractInlineFilters(options: FindTasksOptions): FindTasksOptions {
  if (!options.query) return options;
  const tokens = options.query.split(/\s+/);
  const remaining: string[] = [];
  const next: FindTasksOptions = { ...options };
  for (const tok of tokens) {
    const m = tok.match(/^(status|kind|priority|type|id|label):(.+)$/i);
    if (!m) {
      remaining.push(tok);
      continue;
    }
    const [, key, value] = m;
    switch (key.toLowerCase()) {
      case 'status':
        if (!next.status) next.status = value as TaskStatus;
        break;
      case 'kind':
        if (!next.kind) next.kind = value as TaskKind;
        break;
      case 'id':
        if (!next.id) next.id = value;
        break;
      case 'label':
        // T9904 — lift inline `label:<value>` into the filter; explicit
        // --label option wins (matches the precedence rule used by the
        // other inline filters above).
        if (!next.label) next.label = value;
        break;
      default:
        // priority/type aren't in FindTasksOptions today — pass through.
        remaining.push(tok);
        break;
    }
  }
  const newQuery = remaining.join(' ').trim();
  next.query = newQuery || undefined;
  return next;
}

/**
 * The task ids a query names when it is exactly one id: "T123", "t123" or "123". The id as
 * typed comes first, then the zero-stripped form (0852 -> T852) as a fallback.
 *
 * @param query - The raw search query.
 * @returns Candidate ids in lookup order, or an empty list when the query is anything else.
 * @task T14862
 */
export function bareTaskIds(query: string | undefined): string[] {
  const m = /^\s*T?(\d+)\s*$/i.exec(query ?? '');
  if (!m) return [];
  const digits = m[1] as string;
  // The id as typed comes first: a store can hold T002 and T000 (the live one holds T000-T099),
  // and those must not collapse onto T2 / T0. The zero-stripped form is the fallback, so 0852
  // and T0852 still reach T852 when no T0852 exists (T14862 review).
  const typed = 'T' + digits;
  const stripped = 'T' + digits.replace(/^0+(?=\d)/, '');
  return stripped === typed ? [typed] : [typed, stripped];
}

/**
 * Extract safe lowercase ASCII terms that can be pushed down into SQLite's
 * `INSTR(LOWER(col), term)` candidate prefilter without narrowing lexical
 * coverage (T15805). Returns `undefined` when any term is non-ASCII (SQLite
 * `LOWER()` is ASCII-only) or contains JSON-escapable characters while
 * searching `notes_json`, preserving the full summary fallback.
 */
function safeSqlLexicalTerms(
  query: string,
  fields: readonly TaskMatch['fields'][number][],
): readonly string[] | undefined {
  const rawTerms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (rawTerms.length === 0) return undefined;
  const includesNotes = fields.includes('notes');
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const term of rawTerms) {
    if (!/^[\x20-\x7e]+$/.test(term)) return undefined;
    if (includesNotes && /["\\]/.test(term)) return undefined;
    if (!seen.has(term)) {
      seen.add(term);
      unique.push(term);
    }
  }
  return unique;
}

/**
 * Search tasks lexically, by explicit fuzzy matching, ID, exact title, or filters.
 * Returns minimal fields only (context-efficient).
 *
 * Accepts any of:
 *   - positional `query` for lexical title/description search (`fuzzy` opts in)
 *   - `id` prefix
 *   - `status` / `kind` filter (any of these alone is sufficient — no
 *     query required, returns all matches)
 *   - inline `key:value` tokens in `query` (e.g. `status:pending`)
 *     auto-lifted into the corresponding filter
 *
 * @task T4460
 * @task T1187-followup / v2026.4.114 — filter-only mode + inline key:value parsing
 */
export async function findTasks(
  rawOptions: FindTasksOptions,
  cwd?: string,
  accessor?: DataAccessor,
): Promise<FindTasksResult> {
  return (await searchTasks(rawOptions, cwd, accessor)).result;
}

/**
 * {@link findTasks}, plus the whole record of every printed row by id
 * (T15079), so `--verbose` and `--fields` read no row a second time.
 */
async function searchTasks(
  rawOptions: FindTasksOptions,
  cwd?: string,
  accessor?: DataAccessor,
): Promise<{ result: FindTasksResult; records: ReadonlyMap<string, Task> }> {
  const options = extractInlineFilters(rawOptions);
  const supportedFields: TaskMatch['fields'] = ['title', 'description', 'notes', 'id'];
  if (options.field && !supportedFields.includes(options.field as TaskMatch['fields'][number])) {
    throw new CleoError(
      ExitCode.INVALID_INPUT,
      `Unsupported search field '${options.field}'; use title, description, notes, or id`,
    );
  }
  if (options.exact && (options.fuzzy || (options.field && options.field !== 'title'))) {
    throw new CleoError(
      ExitCode.INVALID_INPUT,
      'Exact title search cannot be combined with fuzzy or another field',
    );
  }
  const fields: TaskMatch['fields'] = options.field
    ? [options.field as TaskMatch['fields'][number]]
    : ['title', 'description'];

  // T10108: an empty-string or whitespace-only `query` is the same as no
  // query — without this, `fuzzyScore('', '<any title>')` returns 80 for
  // every task (the empty string is a substring of every string), bypassing
  // every filter and returning the full task set. Normalise to `undefined`
  // so the filter-only branches below take over.
  if (options.query != null && options.query.trim() === '') {
    options.query = undefined;
  }

  const hasFilter = Boolean(
    options.status || options.kind || options.urgent || options.label || options.parent,
  );

  if (options.query == null && !options.id && !hasFilter) {
    throw new CleoError(
      ExitCode.INVALID_INPUT,
      'Search query, --id, or at least one filter (--status, --kind, --urgent, --label, --parent) is required',
      {
        fix: 'cleo find "<query>"  OR  cleo find --label bug  OR  cleo find --urgent  OR  cleo find --status pending  OR  cleo find --parent T123  OR  cleo find --id T123',
        details: { field: 'query' },
      },
    );
  }

  const acc = accessor ?? (await getTaskAccessor(cwd));

  // T15079 / T15805: summary rows with safe SQL candidate filters pushed down
  // so non-matching rows are not materialized before lexical ranking; archive
  // searches, fuzzy searches, and non-ASCII terms retain the full fallback.
  const textSearch = options.query != null && !options.id && !options.exact;
  const summary = !options.includeArchive;
  const deferRelations = summary && typeof acc.loadTaskRelations === 'function';
  const filters: TaskQueryFilters = {
    status: options.status,
    label: options.label,
    parentId: options.parent,
    kind: options.kind,
    ...(summary && {
      summary: true,
      ...(deferRelations && { skipRelations: true }),
      ...(options.urgent && { urgent: true }),
      ...(options.exact && options.query != null && { exactTitle: options.query }),
      ...(options.id && /^[\x20-\x7e]+$/.test(options.id) && { idContains: options.id }),
      summaryKeep: textSearch
        ? fields.filter((f): f is 'description' | 'notes' => f === 'description' || f === 'notes')
        : [],
    }),
  };
  // A bare id hit outranks every text match. Probe just those primary keys
  // before copying the whole warm population. Misses still search free text.
  const candidates =
    !options.id && !options.exact && !options.fuzzy && !options.field
      ? bareTaskIds(options.query)
      : [];
  const byId =
    candidates.length && summary && !options.urgent
      ? await readTaskPopulation(acc, { ...filters, ids: candidates })
      : [];
  const sqlTerms =
    summary &&
    textSearch &&
    !options.fuzzy &&
    options.query != null &&
    !(candidates.length > 0 && options.urgent)
      ? safeSqlLexicalTerms(options.query, fields)
      : undefined;
  const populationFilters: TaskQueryFilters = sqlTerms
    ? { ...filters, anyTerms: { terms: sqlTerms, fields } }
    : filters;
  let allTasks = byId.length
    ? byId
    : await readTaskPopulation(acc, populationFilters, options.includeArchive);

  // T9905: unified urgency filter. Disjunctive across the two orthogonal axes:
  //   priority IN ('critical','high') OR severity IN ('P0','P1')
  if (options.urgent) {
    allTasks = allTasks.filter((t) => isUrgentTask(t));
  }

  let results: FindResult[];
  let searchType: FindTasksResult['searchType'];
  let queryStr: string;

  // T14862: a query that IS a task id ("T123" or "123") resolves that task. Agents typed
  // cleo find T852, got nothing, and fell back to listing 500 tasks. Only an EXACT id
  // hit takes this path; any other query (including digits that match no task) is a
  // normal text search, and --exact / --fuzzy / --field keep their text meaning.
  const bareId = candidates.find((c) => allTasks.some((t) => t.id.toUpperCase() === c));
  const bareIdHit = bareId !== undefined;

  if (options.id || bareIdHit) {
    // ID prefix search (--id), or the exact task a bare id names
    searchType = 'id';
    queryStr = options.id ?? options.query ?? '';
    const idQuery = (options.id ?? bareId ?? '').toUpperCase();
    results = allTasks
      .filter((t) =>
        options.id
          ? t.id.toUpperCase().startsWith(idQuery) || t.id.toUpperCase().includes(idQuery)
          : t.id.toUpperCase() === idQuery,
      )
      .map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        priority: t.priority,
        type: t.type,
        parentId: t.parentId,
        depends: t.depends ?? [],
        size: t.size ?? undefined,
        severity: t.severity ?? undefined,
        match: {
          kind: 'id',
          fields: ['id'],
          terms: [idQuery],
          reason: options.id
            ? 'Case-insensitive ID equality, prefix, or substring'
            : 'Exact task ID (the query is a bare id)',
        },
        score:
          t.id.toUpperCase() === idQuery ? 100 : t.id.toUpperCase().startsWith(idQuery) ? 80 : 50,
      }));
  } else if (options.exact) {
    // Exact title match
    searchType = 'exact';
    queryStr = options.query!;
    results = allTasks
      .filter((t) => t.title === options.query)
      .map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        priority: t.priority,
        type: t.type,
        parentId: t.parentId,
        depends: t.depends ?? [],
        size: t.size ?? undefined,
        severity: t.severity ?? undefined,
        score: 100,
        match: {
          kind: 'exact',
          fields: ['title'],
          terms: [queryStr],
          reason: 'Exact case-sensitive title equality',
        },
      }));
  } else if (options.query == null) {
    // Filter-only mode — return every task the status/kind filter already
    // matched. All-equal score=50 so pagination is stable. T1187-followup.
    searchType = 'filter';
    queryStr = '';
    results = allTasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      priority: t.priority,
      type: t.type,
      parentId: t.parentId,
      depends: t.depends ?? [],
      size: t.size ?? undefined,
      severity: t.severity ?? undefined,
      score: 50,
      match: {
        kind: 'filter',
        fields: [],
        terms: [],
        reason: 'Matched explicit task filters; no text query',
      },
    }));
  } else {
    // Lexical by default; subsequence matching requires explicit opt-in.
    searchType = options.fuzzy ? 'fuzzy' : 'lexical';
    queryStr = options.query;
    const scored: FindResult[] = [];

    for (const t of allTasks) {
      const texts: Record<TaskMatch['fields'][number], string> = {
        title: t.title,
        description: t.description ?? '',
        notes: (t.notes ?? []).join('\n'),
        id: t.id,
      };
      const terms = queryStr.toLowerCase().trim().split(/\s+/);
      const candidates = fields
        .map((field) => {
          const text = texts[field];
          const literalTerms = terms.filter((term) => text.toLowerCase().includes(term));
          const score =
            options.fuzzy || literalTerms.length > 0
              ? fuzzyScore(queryStr, text) * (field === 'description' ? 0.7 : 1)
              : 0;
          return { field, score, literalTerms };
        })
        .filter((candidate) => candidate.score > 0);
      const score = Math.max(0, ...candidates.map((candidate) => candidate.score));
      const literalTerms = [...new Set(candidates.flatMap((candidate) => candidate.literalTerms))];
      const match: TaskMatch = {
        kind: literalTerms.length ? 'lexical' : 'fuzzy',
        fields: candidates
          .filter((candidate) => !literalTerms.length || candidate.literalTerms.length > 0)
          .map((candidate) => candidate.field),
        terms: literalTerms,
        reason: literalTerms.length
          ? 'Case-insensitive literal query terms in the named fields'
          : 'Explicit fuzzy opt-in: character subsequence, not literal query terms',
      };

      if (score > 0) {
        scored.push({
          id: t.id,
          title: t.title,
          status: t.status,
          priority: t.priority,
          type: t.type,
          parentId: t.parentId,
          depends: t.depends ?? [],
          size: t.size ?? undefined,
          severity: t.severity ?? undefined,
          score: Math.round(score),
          match,
        });
      }
    }

    // T12067: two-tier relevance. When ANY strong match exists, discard the
    // weak tier entirely — otherwise a common subsequence like `deadline`
    // drags in a third of the project (1626 of 4977 tasks, measured) and
    // makes `total` useless as a signal. When nothing matches strongly the
    // weak tier is all there is, so keep it rather than return nothing.
    const hasStrong = scored.some((r) => r.score >= RELEVANCE_STRONG_MIN);
    const relevant =
      options.fuzzy && hasStrong ? scored.filter((r) => r.score >= RELEVANCE_STRONG_MIN) : scored;

    results = relevant;
  }

  // T14929: open tasks by default, most recently updated first among equal scores.
  const sourceById = new Map(allTasks.map((task) => [task.id, task]));
  let hiddenTerminal: number | undefined;
  // An explicit --status, an id lookup and an --exact title lookup (dedupe)
  // see every status; --include-archive keeps the archived rows it asked for.
  if (options.openOnly && !options.status && searchType !== 'id' && searchType !== 'exact') {
    const terminal: ReadonlySet<string> = TERMINAL_TASK_STATUSES;
    const hides = (status: string): boolean =>
      terminal.has(status) && !(options.includeArchive && status === 'archived');
    const open = results.filter((r) => !hides(r.status));
    hiddenTerminal = results.length - open.length;
    results = open;
  }
  const updatedAt = (id: string): string => sourceById.get(id)?.updatedAt ?? '';
  results = results.sort(
    (a, b) => b.score - a.score || updatedAt(b.id).localeCompare(updatedAt(a.id)),
  );

  const total = results.length;

  const { rows, population } = paginateTaskPopulation(
    results,
    options.limit ?? 20,
    options.offset ?? 0,
    options.status === 'archived' ? 'only' : options.includeArchive ? 'included' : 'excluded',
  );
  results = rows;

  // T15079 / T15805: a printed row is disclosed against its whole record: the
  // summary row plus its free text and relations, read for the printed rows only.
  // A task deleted since the population read is dropped.
  if (summary) {
    const printedIds = results.map((r) => r.id);
    const [text, relations] = await Promise.all([
      acc.loadTaskText(printedIds),
      deferRelations && acc.loadTaskRelations ? acc.loadTaskRelations(printedIds) : undefined,
    ]);
    results = results.filter((r) => text.has(r.id));
    population.returned = results.length;
    population.truncated = results.length < population.matched;
    for (const r of results) {
      const source = sourceById.get(r.id);
      if (source) {
        sourceById.set(r.id, {
          ...source,
          ...text.get(r.id),
          ...(relations ? { relates: relations.get(r.id) ?? [] } : {}),
        });
      }
    }
  }

  const records = new Map<string, Task>();
  // Enrich each result with _next progressive disclosure directives
  const enrichedResults = results.map((r) => {
    const source = sourceById.get(r.id);
    if (!source) throw new CleoError(ExitCode.GENERAL_ERROR, `Search source missing for ${r.id}`);
    records.set(r.id, source);
    return discloseProjection({ ...source }, { ...r, _next: taskListItemNext(r.id) });
  });

  return {
    result: {
      results: enrichedResults,
      total,
      population,
      query: queryStr,
      searchType,
      ...(hiddenTerminal !== undefined ? { hiddenTerminal } : {}),
    },
    records,
  };
}

// ---------------------------------------------------------------------------
// EngineResult-returning wrapper (T1568 / ADR-057 / ADR-058)
// ---------------------------------------------------------------------------

/**
 * Search tasks with explicit matching provenance, wrapped in EngineResult.
 *
 * @param projectRoot - Absolute path to the project root
 * @param query - Search string to match against title, description, or ID
 * @param limit - Maximum number of results (defaults to 20)
 * @param options - Additional search options
 * @returns EngineResult with matching tasks and total count
 *
 * @task T1568
 * @epic T1566
 */
export async function taskFind(
  projectRoot: string,
  query?: string,
  limit?: number,
  options?: {
    id?: string;
    exact?: boolean;
    fuzzy?: boolean;
    field?: string;
    status?: string;
    includeArchive?: boolean;
    offset?: number;
    fields?: string;
    verbose?: boolean;
    kind?: string;
    /** Unified urgency surface — see {@link FindTasksOptions.urgent}. @task T9905 */
    urgent?: boolean;
    /** Filter by label — see {@link FindTasksOptions.label}. @task T9904 */
    label?: string;
    /** Filter by parent task ID — see {@link FindTasksOptions.parent}. @task T10108 */
    parent?: string;
    /** Leave out terminal tasks — see {@link FindTasksOptions.openOnly}. @task T14929 */
    openOnly?: boolean;
  },
): Promise<EngineResult<TasksFindResult>> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    const { result: findResult, records } = await searchTasks(
      {
        query,
        id: options?.id,
        exact: options?.exact,
        fuzzy: options?.fuzzy,
        field: options?.field,
        status: options?.status as TaskStatus | undefined,
        includeArchive: options?.includeArchive,
        limit: limit ?? 20,
        offset: options?.offset,
        kind: options?.kind as TaskKind | undefined,
        urgent: options?.urgent,
        label: options?.label,
        parent: options?.parent,
        openOnly: options?.openOnly,
      },
      projectRoot,
      accessor,
    );

    const plans = await plansOf(projectRoot, findResult.results.length);
    const planOf = (id: string): { plan?: string } => {
      const plan = plans.get(id);
      return plan === undefined ? {} : { plan };
    };

    if (options?.verbose || options?.fields) {
      // T15079: the records the search already read whole.
      const fullResults: TaskRecord[] = findResult.results.map((r) => {
        const task = records.get(r.id);
        if (!task) throw new CleoError(ExitCode.GENERAL_ERROR, `Search record missing for ${r.id}`);
        return { ...taskToRecord(task), match: r.match, ...planOf(r.id) };
      });
      return engineSuccess({
        results: fullResults,
        total: findResult.total,
        population: findResult.population,
        query: findResult.query,
        searchType: findResult.searchType,
        ...hiddenField(findResult),
      });
    }

    const results: MinimalTaskRecord[] = findResult.results.map((r) =>
      discloseProjection(
        { ...r },
        {
          id: r.id,
          match: r.match,
          title: r.title,
          status: r.status,
          priority: r.priority,
          parentId: r.parentId,
          depends: r.depends,
          type: r.type,
          size: r.size,
          // T9905: surface severity in the minimal projection so agents calling
          // `cleo find --urgent` see the second urgency axis without a follow-up
          // `cleo show` per row.
          ...(r.severity != null ? { severity: r.severity } : {}),
          ...planOf(r.id),
        },
      ),
    );

    return engineSuccess({
      results,
      total: findResult.total,
      population: findResult.population,
      query: findResult.query,
      searchType: findResult.searchType,
      ...hiddenField(findResult),
    });
  } catch (err: unknown) {
    // T9940: preserve CleoError LAFS codes; non-CleoError → E_INTERNAL,
    // never the misleading E_NOT_INITIALIZED blanket label.
    return cleoErrorToEngineResult(err, 'E_INTERNAL', 'Failed to search tasks');
  }
}

/** The plan slugs of the found tasks (T16616). A docs store that cannot be read never fails a search. */
async function plansOf(projectRoot: string, found: number): Promise<Map<string, string>> {
  if (found === 0) return new Map();
  try {
    const { plansByTask } = await import('../docs/lineage.js');
    return await plansByTask(projectRoot);
  } catch {
    return new Map();
  }
}

/** The `hiddenTerminal` count as a spreadable field, absent when open-only did not apply. */
function hiddenField(result: FindTasksResult): { hiddenTerminal?: number } {
  return result.hiddenTerminal !== undefined ? { hiddenTerminal: result.hiddenTerminal } : {};
}
