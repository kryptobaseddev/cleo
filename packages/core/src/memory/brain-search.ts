/**
 * Full-text search across BRAIN memory using SQLite FTS5.
 * Uses raw SQL via nativeDb because drizzle doesn't support FTS5 virtual tables.
 *
 * Falls back to LIKE queries if FTS5 is not available (some SQLite builds lack it).
 *
 * @task T5130
 * @epic T5149
 */

import type { DatabaseSync, SQLInputValue, SQLOutputValue, StatementSync } from 'node:sqlite';
import type { SearchBrainCompactParams } from '@cleocode/contracts';
import type { LearningDetail, PatternDetail } from '@cleocode/contracts/memory';
import type { MeaningSearchStatus } from '@cleocode/contracts/memory/search.js';
import { pushWarning } from '@cleocode/lafs';
import { getLogger } from '../logger.js';
import { getBrainAccessor } from '../store/memory-accessor.js';
import { brainFtsUpdateTriggerSql, upgradeBrainFtsUpdateTriggers } from '../store/row-identity.js';
import type {
  BrainDecisionRow,
  BrainLearningRow,
  BrainObservationRow,
  BrainPatternRow,
} from '../store/schema/memory-schema.js';
import { camelRow, typedAll } from '../store/typed-query.js';
import type { SimilaritySearch } from './brain-similarity.js';
import { searchSimilarAfterWords } from './brain-similarity.js';
import { autoRowExclusionClause, memoryEligibilityClause } from './eligibility.js';
import { QUALITY_SCORE_THRESHOLD } from './quality-scoring.js';
import {
  countWordsHeld,
  indexWords,
  isQuestionFiller,
  isWeakMatch,
  questionWords,
  rankFtsAcrossTables,
  recentSince,
  scoreTexts,
  setMatchRank,
  setMatchScore,
  titleHolds,
  weighMatchSql,
} from './recall-ranking.js';

/** Search result grouped by backing memory table. */
export interface BrainMemorySearchResult {
  /** Project tables that returned matches only on the disjunctive retry. */
  partialTypes?: Array<'observation' | 'learning' | 'pattern' | 'decision'>;
  decisions: BrainDecisionRow[];
  patterns: BrainPatternRow[];
  learnings: BrainLearningRow[];
  observations: BrainObservationRow[];
}

/** Search options. */
export interface BrainSearchOptions {
  /** Remove question framing only from an explicitly requested partial candidate pool. */
  questionFallback?: boolean;
  /** Max results per table. Default 10. */
  limit?: number;
  /** Which tables to search. Default: all four. */
  tables?: Array<'decisions' | 'patterns' | 'learnings' | 'observations'>;
  /**
   * T1085: Peer ID filter for CANT agent memory isolation (PSYCHE Wave 2).
   *
   * When provided, search results are scoped to entries where:
   *   `peer_id = peerId OR peer_id = 'global'`
   *
   * This ensures a peer always sees its own memories plus the global pool,
   * but never sees another peer's private memories.
   *
   * When omitted (undefined), all entries are returned regardless of peer_id —
   * preserving backward-compatible behavior for callers that predate Wave 2.
   */
  peerId?: string;
  /**
   * T1085: When true (default when peerId is provided), include entries with
   * `peer_id = 'global'` in addition to `peer_id = peerId`.
   *
   * Set to false for strict per-peer isolation (no global pool bleed-through).
   * Defaults to true — omitting this is equivalent to `includeGlobal: true`.
   */
  includeGlobal?: boolean;
  /** Include superseded and invalidated records for explicit historical retrieval. */
  includeHistory?: boolean;
}

/** Track whether FTS5 is available in the current SQLite build. */
let _fts5Available: boolean | null = null;

/**
 * Track WHICH brain database has had its FTS tables created and index rebuilt
 * this session — keyed by the resolved `cleo.db` file PATH, NOT a process-wide
 * boolean (and deliberately not by `DatabaseSync` handle identity: a cached
 * handle reference is exactly the per-domain DB singleton the T12041 DB Open
 * Guard exists to prevent).
 *
 * The dual-scope cache guarantees one `DatabaseSync` per `cleo.db` path, so a
 * different path means a different database whose FTS index may not yet
 * contain rows inserted before the content-sync triggers existed. The old
 * process-wide boolean skipped the rebuild for every database after the
 * first: in a multi-project process — and in vitest `--retry` re-attempts,
 * which mint a fresh temp DB per attempt while module state survives —
 * `memory find` then returned zero hits for committed rows (T12101, macOS CI
 * shard 1 flake on PRs #1188/#1191/#1202).
 *
 * Same-path file recreation (close + delete + recreate one `cleo.db` in a
 * single process) is the one case path-keying cannot distinguish; tests that
 * do this already call {@link resetFts5Cache} explicitly.
 *
 * Naming note: the identifier must NOT contain `Db`/`Database`/`Connection`/
 * `Handle` — the T12041 gate regexes module-level `let … = null` declarations
 * for exactly those tokens (scripts/lint-no-domain-db-singleton.mjs).
 *
 * @task T12101
 */
let _fts5RebuiltForPath: string | null = null;

/**
 * Check if FTS5 is available in the current SQLite build. Read-only when FTS5
 * is compiled in (T14202): the create-and-drop probe, a write that waits on any
 * other writer, runs only when the compile options do not say.
 */
function checkFts5Available(nativeDb: DatabaseSync): boolean {
  if (_fts5Available !== null) return _fts5Available;
  try {
    const compiled = nativeDb
      .prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS enabled")
      .get() as { enabled?: number } | undefined;
    if (compiled?.enabled === 1) {
      _fts5Available = true;
      return true;
    }
  } catch {
    // Fall through to the probe.
  }
  try {
    // Use run() to execute DDL statements
    nativeDb.prepare('CREATE VIRTUAL TABLE IF NOT EXISTS _fts5_check USING fts5(test)').run();
    nativeDb.prepare('DROP TABLE IF EXISTS _fts5_check').run();
    _fts5Available = true;
  } catch {
    _fts5Available = false;
  }
  return _fts5Available;
}

/**
 * Execute a DDL statement using the native database.
 * Wraps nativeDb.prepare().run() for consistent usage.
 */
function execDDL(nativeDb: DatabaseSync, sql: string): void {
  nativeDb.prepare(sql).run();
}

/**
 * Create FTS5 virtual tables and content-sync triggers if they don't exist.
 *
 * Uses content= to sync from main tables, so inserts to main tables
 * auto-populate FTS. UPDATE/DELETE require triggers.
 *
 * @task T5130
 */
export function ensureFts5Tables(nativeDb: DatabaseSync): boolean {
  if (!checkFts5Available(nativeDb)) {
    return false;
  }

  // Decisions FTS
  execDDL(
    nativeDb,
    `
    CREATE VIRTUAL TABLE IF NOT EXISTS brain_decisions_fts
    USING fts5(id, decision, rationale, content=brain_decisions, content_rowid=rowid)
  `,
  );

  // Patterns FTS
  execDDL(
    nativeDb,
    `
    CREATE VIRTUAL TABLE IF NOT EXISTS brain_patterns_fts
    USING fts5(id, pattern, context, content=brain_patterns, content_rowid=rowid)
  `,
  );

  // Learnings FTS
  execDDL(
    nativeDb,
    `
    CREATE VIRTUAL TABLE IF NOT EXISTS brain_learnings_fts
    USING fts5(id, insight, source, content=brain_learnings, content_rowid=rowid)
  `,
  );

  // Content-sync triggers for decisions
  execDDL(
    nativeDb,
    `
    CREATE TRIGGER IF NOT EXISTS brain_decisions_ai AFTER INSERT ON brain_decisions BEGIN
      INSERT INTO brain_decisions_fts(rowid, id, decision, rationale)
      VALUES (new.rowid, new.id, new.decision, new.rationale);
    END
  `,
  );
  execDDL(
    nativeDb,
    `
    CREATE TRIGGER IF NOT EXISTS brain_decisions_ad AFTER DELETE ON brain_decisions BEGIN
      INSERT INTO brain_decisions_fts(brain_decisions_fts, rowid, id, decision, rationale)
      VALUES('delete', old.rowid, old.id, old.decision, old.rationale);
    END
  `,
  );
  execDDL(nativeDb, brainFtsUpdateTriggerSql('brain_decisions'));

  // Content-sync triggers for patterns
  execDDL(
    nativeDb,
    `
    CREATE TRIGGER IF NOT EXISTS brain_patterns_ai AFTER INSERT ON brain_patterns BEGIN
      INSERT INTO brain_patterns_fts(rowid, id, pattern, context)
      VALUES (new.rowid, new.id, new.pattern, new.context);
    END
  `,
  );
  execDDL(
    nativeDb,
    `
    CREATE TRIGGER IF NOT EXISTS brain_patterns_ad AFTER DELETE ON brain_patterns BEGIN
      INSERT INTO brain_patterns_fts(brain_patterns_fts, rowid, id, pattern, context)
      VALUES('delete', old.rowid, old.id, old.pattern, old.context);
    END
  `,
  );
  execDDL(nativeDb, brainFtsUpdateTriggerSql('brain_patterns'));

  // Content-sync triggers for learnings
  execDDL(
    nativeDb,
    `
    CREATE TRIGGER IF NOT EXISTS brain_learnings_ai AFTER INSERT ON brain_learnings BEGIN
      INSERT INTO brain_learnings_fts(rowid, id, insight, source)
      VALUES (new.rowid, new.id, new.insight, new.source);
    END
  `,
  );
  execDDL(
    nativeDb,
    `
    CREATE TRIGGER IF NOT EXISTS brain_learnings_ad AFTER DELETE ON brain_learnings BEGIN
      INSERT INTO brain_learnings_fts(brain_learnings_fts, rowid, id, insight, source)
      VALUES('delete', old.rowid, old.id, old.insight, old.source);
    END
  `,
  );
  execDDL(nativeDb, brainFtsUpdateTriggerSql('brain_learnings'));

  // Observations FTS
  execDDL(
    nativeDb,
    `
    CREATE VIRTUAL TABLE IF NOT EXISTS brain_observations_fts
    USING fts5(id, title, narrative, content=brain_observations, content_rowid=rowid)
  `,
  );

  // Content-sync triggers for observations
  execDDL(
    nativeDb,
    `
    CREATE TRIGGER IF NOT EXISTS brain_observations_ai AFTER INSERT ON brain_observations BEGIN
      INSERT INTO brain_observations_fts(rowid, id, title, narrative)
      VALUES (new.rowid, new.id, new.title, new.narrative);
    END
  `,
  );
  execDDL(
    nativeDb,
    `
    CREATE TRIGGER IF NOT EXISTS brain_observations_ad AFTER DELETE ON brain_observations BEGIN
      INSERT INTO brain_observations_fts(brain_observations_fts, rowid, id, title, narrative)
      VALUES('delete', old.rowid, old.id, old.title, old.narrative);
    END
  `,
  );
  execDDL(nativeDb, brainFtsUpdateTriggerSql('brain_observations'));

  // Stores created before T12894 hold unscoped update triggers.
  upgradeBrainFtsUpdateTriggers(nativeDb);

  return true;
}

/** The brain content tables each FTS5 index mirrors (`<table>_fts`). */
const BRAIN_FTS_CONTENT_TABLES = [
  'brain_decisions',
  'brain_patterns',
  'brain_learnings',
  'brain_observations',
] as const;

/**
 * The brain content tables whose FTS5 index is missing, or holds a different
 * row count than its content table (rows written before the content-sync
 * triggers existed, or past them). Read-only (T14202): it counts each
 * content table against its index's `_docsize` shadow. A content table this
 * store does not have is skipped.
 *
 * @param nativeDb - The brain store handle.
 * @returns The content tables whose index needs a rebuild.
 * @task T14202
 */
export function staleFts5Tables(nativeDb: DatabaseSync): string[] {
  const exists = nativeDb.prepare(
    "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?",
  );
  const stale: string[] = [];
  for (const table of BRAIN_FTS_CONTENT_TABLES) {
    if (exists.get(table) === undefined) continue;
    if (
      exists.get(`${table}_fts`) === undefined ||
      exists.get(`${table}_fts_docsize`) === undefined
    ) {
      stale.push(table);
      continue;
    }
    const counts = nativeDb
      .prepare(
        `SELECT (SELECT count(*) FROM ${table}) AS rows, (SELECT count(*) FROM ${table}_fts_docsize) AS indexed`,
      )
      .get() as { rows: number; indexed: number };
    if (counts.rows !== counts.indexed) stale.push(table);
  }
  return stale;
}

/**
 * Disable busy retries during opportunistic FTS repair: a read never waits
 * behind another writer. A positive SQLite timeout budgets requested sleeps,
 * not elapsed time, so scheduling can stretch it beyond the read budget.
 */
export const BRAIN_FTS_READ_BUSY_TIMEOUT_MS = 0;

/**
 * Make the brain FTS5 indexes searchable for a read (T14202). A store whose
 * indexes are present and in step is left untouched: the search writes
 * nothing. A missing or stale index is created and rebuilt with busy retries
 * disabled ({@link BRAIN_FTS_READ_BUSY_TIMEOUT_MS}); when the store
 * cannot be written now, the indexes are left as they are and the caller
 * searches without FTS5 (LIKE) only if an index is missing. Never throws.
 *
 * @param nativeDb - The brain store handle.
 * @returns `searchable`: every index the search reads exists; `inStep`: none
 *   is stale either, so later searches in this process need not check again.
 * @task T14202
 */
function prepareFts5ForRead(nativeDb: DatabaseSync): { searchable: boolean; inStep: boolean } {
  const no = { searchable: false, inStep: false };
  if (!checkFts5Available(nativeDb)) return no;
  try {
    if (staleFts5Tables(nativeDb).length === 0) return { searchable: true, inStep: true };
  } catch {
    return no;
  }
  const prior = (nativeDb.prepare('PRAGMA busy_timeout').get() as { timeout?: number } | undefined)
    ?.timeout;
  nativeDb.exec(`PRAGMA busy_timeout = ${BRAIN_FTS_READ_BUSY_TIMEOUT_MS}`);
  try {
    ensureFts5Tables(nativeDb);
    rebuildFts5Index(nativeDb);
  } catch {
    // Another writer holds the store, or it is read-only: search as it is.
  } finally {
    if (typeof prior === 'number') nativeDb.exec(`PRAGMA busy_timeout = ${prior}`);
  }
  try {
    const stale = staleFts5Tables(nativeDb);
    const exists = nativeDb.prepare(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?",
    );
    // Present but behind is still searchable; only a missing index is not.
    return {
      searchable: stale.every((table) => exists.get(`${table}_fts`) !== undefined),
      inStep: stale.length === 0,
    };
  } catch {
    return no;
  }
}

/**
 * Rebuild FTS5 indexes from the content tables.
 * Useful after bulk inserts that bypass triggers.
 *
 * @task T5130
 */
export function rebuildFts5Index(nativeDb: DatabaseSync): void {
  if (!checkFts5Available(nativeDb)) {
    return;
  }

  nativeDb.prepare("INSERT INTO brain_decisions_fts(brain_decisions_fts) VALUES('rebuild')").run();
  nativeDb.prepare("INSERT INTO brain_patterns_fts(brain_patterns_fts) VALUES('rebuild')").run();
  nativeDb.prepare("INSERT INTO brain_learnings_fts(brain_learnings_fts) VALUES('rebuild')").run();

  // Observations FTS rebuild — table may not exist yet in older DBs
  try {
    nativeDb
      .prepare("INSERT INTO brain_observations_fts(brain_observations_fts) VALUES('rebuild')")
      .run();
  } catch {
    // brain_observations_fts not created yet — skip
  }
}

/**
 * Unified search across all BRAIN memory tables.
 *
 * Uses FTS5 MATCH for full-text search with BM25 ranking when available,
 * falls back to LIKE queries otherwise.
 *
 * @task T5130
 */
export async function searchBrain(
  projectRoot: string,
  query: string,
  options?: BrainSearchOptions,
): Promise<BrainMemorySearchResult> {
  if (!query?.trim()) {
    return { decisions: [], patterns: [], learnings: [], observations: [] };
  }

  // Ensure brain.db is initialized
  const { getBrainDb, getBrainDbPath, getBrainNativeDb } = await import(
    '../store/memory-sqlite.js'
  );
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);

  if (!nativeDb) throw new Error('BRAIN database unavailable during search');

  const limit = options?.limit ?? 10;
  const tables = options?.tables ?? ['decisions', 'patterns', 'learnings', 'observations'];
  const peerId = options?.peerId;
  const includeGlobal = options?.includeGlobal ?? true;
  const includeHistory = options?.includeHistory ?? false;

  // T14202: a read writes nothing when the indexes are present and in step.
  // They are checked once per database per process (path-keyed, T12101); a
  // missing or stale index is repaired then, never waiting on another writer.
  let ftsAvailable = _fts5RebuiltForPath === getBrainDbPath(projectRoot);
  if (!ftsAvailable) {
    const fts = prepareFts5ForRead(nativeDb);
    ftsAvailable = fts.searchable;
    if (fts.inStep) _fts5RebuiltForPath = getBrainDbPath(projectRoot);
  }

  if (ftsAvailable) {
    return searchWithFts5(
      nativeDb,
      query,
      tables,
      limit,
      peerId,
      includeGlobal,
      includeHistory,
      options?.questionFallback,
    );
  }

  return searchWithLike(nativeDb, query, tables, limit, peerId, includeGlobal, includeHistory);
}

/**
 * Build a SQL peer isolation clause and the corresponding bind parameters.
 *
 * When `peerId` is undefined the clause is empty string (no filter applied).
 * When `peerId` is provided and `includeGlobal` is true (default), the clause
 * is `AND (t.peer_id = ? OR t.peer_id = 'global')`.
 * When `includeGlobal` is false, the clause is `AND t.peer_id = ?`.
 *
 * The `tableAlias` must match the alias used for the main table in the query.
 *
 * @internal
 */
function buildPeerClause(
  tableAlias: string,
  peerId: string | undefined,
  includeGlobal: boolean,
): { clause: string; params: string[] } {
  if (!peerId) return { clause: '', params: [] };
  if (includeGlobal) {
    return {
      clause: ` AND (${tableAlias}.peer_id = ? OR ${tableAlias}.peer_id = 'global')`,
      params: [peerId],
    };
  }
  return {
    clause: ` AND ${tableAlias}.peer_id = ?`,
    params: [peerId],
  };
}

/** Filter a project's patterns or learnings before sorting and taking a bounded page.
 * The caller owns the read snapshot. Only fixed identifiers enter the SQL.
 */
export function browseMemoryRecords(
  db: DatabaseSync,
  kind: 'patterns' | 'learnings',
  filters: ReadonlyMap<string, string>,
) {
  const patterns = kind === 'patterns';
  const table = patterns ? 'brain_patterns' : 'brain_learnings';
  const timestamp = patterns ? 'extracted_at' : 'created_at';
  const type = patterns ? 'type' : 'memory_type';
  const limit = Math.min(200, Math.max(1, Number.parseInt(filters.get('limit') ?? '', 10) || 50));
  const requested = Number(filters.get('offset'));
  const offset = Number.isSafeInteger(requested) && requested > 0 ? requested : 0;
  const status = filters.get('status');
  const clauses = ['1' + memoryEligibilityClause(kind, table, status === 'invalidated')];
  const args: (string | number)[] = [];
  function bind(clause: string, value: string | number | undefined) {
    if (value === undefined || value === '') return;
    clauses.push(clause);
    args.push(value);
  }
  if (status === 'invalidated') clauses.push('invalid_at IS NOT NULL');
  if (status === 'verified') clauses.push('verified = 1');
  if (status === 'prune') clauses.push('prune_candidate = 1');
  bind('memory_tier = ?', filters.get('tier'));
  bind(type + ' = ?', filters.get('type'));
  const quality = Number(filters.get('min_quality') || NaN);
  if (Number.isFinite(quality)) bind('quality_score >= ?', quality);
  if (patterns) bind('impact = ?', filters.get('impact'));
  else {
    if (filters.get('actionable') === '1') clauses.push('actionable = 1');
    const confidence = filters.get('confidence');
    if (confidence === 'low') clauses.push('confidence < 0.4');
    if (confidence === 'medium') clauses.push('confidence >= 0.4 AND confidence < 0.7');
    if (confidence === 'high') clauses.push('confidence >= 0.7');
    if (confidence === 'unknown') clauses.push('confidence IS NULL');
    const floor = Number(filters.get('min_confidence') || NaN);
    if (Number.isFinite(floor)) bind('confidence >= ?', floor);
  }
  const text = patterns
    ? 'pattern, context, anti_pattern, mitigation'
    : 'insight, source, application, applicable_types_json';
  bind(
    `instr(lower(concat_ws(char(10), id, ${text})),lower(?)) > 0`,
    filters.get('q')?.trim().slice(0, 256),
  );
  const sort = filters.get('sort');
  const order =
    sort === 'quality_desc'
      ? 'quality_score DESC'
      : sort === 'citation_desc'
        ? 'citation_count DESC'
        : sort === 'created_asc'
          ? timestamp + ' ASC'
          : timestamp + ' DESC';
  const from = ' FROM main.' + table;
  const where = from + ' WHERE ' + clauses.join(' AND ');
  const total = Number(db.prepare('SELECT count(*) AS n' + from).get()?.n);
  const filtered = Number(db.prepare('SELECT count(*) AS n' + where).get(...args)?.n);
  const columns = patterns
    ? 'pattern, context, type AS patternType, impact, extracted_at AS extractedAt, frequency, anti_pattern AS antiPattern, mitigation, success_rate AS successRate'
    : 'insight, source, memory_type AS learningType, created_at AS createdAt, confidence, actionable, application, applicable_types_json AS tags';
  const stmt = db.prepare(`SELECT id, memory_tier AS memoryTier, citation_count AS citationCount,
    quality_score AS qualityScore, verified, valid_at AS validAt, invalid_at AS invalidAt,
    coalesce(prune_candidate, 0) AS pruneCandidate, ${columns}${where}
    ORDER BY ${order}, id LIMIT ? OFFSET ?`);
  if (patterns)
    return { total, filtered, patterns: typedAll<PatternDetail>(stmt, ...args, limit, offset) };
  const learnings = typedAll<LearningDetailRow>(stmt, ...args, limit, offset).map(
    ({ tags, ...record }) => ({
      ...record,
      applicableTypes: learningTags(tags),
    }),
  );
  return { total, filtered, learnings };
}

type LearningDetailRow = Omit<LearningDetail, 'applicableTypes'> & { tags: string | null };

function learningTags(tags: string | null): string[] {
  if (!tags) return [];
  try {
    const parsed: unknown = JSON.parse(tags);
    if (Array.isArray(parsed))
      return parsed.filter((value): value is string => typeof value === 'string');
  } catch {
    // A legacy non-JSON label must not hide the rest of the page.
  }
  return [];
}

/** How alike a stored word must be to stand in for a misspelled one: one wrong letter in five. */
const RESPELL_MIN_SCORE = 0.8;

/**
 * What one second try may cost: a longer question or word is left as it is, and only
 * this many stored words of each index are looked at, in alphabetical order.
 */
const RESPELL_LIMITS = { words: 10, letters: 32, storedWords: 100_000 } as const;

/** The filters of the search that found nothing. */
type RespellOptions = Pick<
  SearchBrainCompactParams,
  'includeHistory' | 'agent' | 'dateStart' | 'dateEnd' | 'peerId' | 'includeGlobal'
> & { tables?: readonly string[]; lessons?: boolean };

/**
 * Replace each word of a query that no memory holds by the nearest word that one does
 * (T16467). For a search that found nothing. The words come from the full-text indexes
 * of the project and from the main brain's entries. An index also lists the words of
 * hidden rows, so a word counts only when a row that this very search may show holds
 * it. Words under four letters, question framing and anything written with a digit, such as a
 * task id, stay as they are.
 *
 * @param projectRoot - Project root, after a search has opened its brain.
 * @param query - The query that found nothing.
 * @param options - The filters of that search.
 * @returns The query to ask instead and what it replaces, or null when nothing is near.
 * @task T16467
 */
export async function respellQuery(
  projectRoot: string,
  query: string,
  options: RespellOptions,
): Promise<{ query: string; replaced: Array<{ word: string; used: string }> } | null> {
  const letters = /[\p{L}\p{M}]+/gu;
  const asked = new Set(
    query
      .split(/\s+/)
      .filter((part) => !/\p{N}/u.test(part))
      .flatMap((part) => part.toLowerCase().match(letters) ?? [])
      .filter(
        (word) =>
          word.length >= 4 && word.length <= RESPELL_LIMITS.letters && !isQuestionFiller(word),
      ),
  );
  if (!asked.size || asked.size > RESPELL_LIMITS.words) return null;
  const { getBrainNativeDb } = await import('../store/memory-sqlite.js');
  const db = getBrainNativeDb(projectRoot);
  if (!db) return null;
  const { ISO_UTC_SQL_FORMAT, isoBound } = await import('./brain-dates.js');
  const { agent, lessons, includeHistory } = options;
  const dateStart = isoBound(options.dateStart);
  const dateEnd = isoBound(options.dateEnd);
  const tables = (['decisions', 'patterns', 'learnings', 'observations'] as const).filter(
    (table) =>
      (options.tables?.includes(table) ?? true) &&
      (table === 'observations' || (agent === undefined && !lessons)),
  );
  /** How many project rows that the search may show match the expression. */
  const shown = (match: string) =>
    tables.reduce((sum, table) => {
      const peer = buildPeerClause('t', options.peerId, options.includeGlobal ?? true);
      const column = table === 'patterns' ? 't.extracted_at' : 't.created_at';
      const date = `COALESCE(strftime('${ISO_UTC_SQL_FORMAT}', ${column}), ${column})`;
      const filters: Array<[clause: string, value: string | undefined]> = [
        [' AND t.agent = ?', agent],
        [` AND ${date} >= ?`, dateStart || undefined],
        [` AND ${date} <= ?`, dateEnd || undefined],
      ];
      const set = filters.flatMap(([clause, value]) =>
        value === undefined ? [] : [{ clause, value }],
      );
      const row = db
        .prepare(
          `SELECT count(*) AS n FROM main.brain_${table}_fts fts
           JOIN main.brain_${table} t ON t.rowid = fts.rowid
           WHERE brain_${table}_fts MATCH ? AND (t.quality_score IS NULL OR t.quality_score >= ?)
           ${memoryEligibilityClause(table, 't', includeHistory)}${autoRowExclusionClause(table, 't')}
           ${lessons ? "AND t.type = 'lesson'" : ''}${peer.clause}${set.map(({ clause }) => clause).join('')}`,
        )
        .get(match, QUALITY_SCORE_THRESHOLD, ...peer.params, ...set.map(({ value }) => value));
      return sum + Number(row?.n);
    }, 0);
  // A search with one of these filters, or for documents only, does not read the main brain.
  const projectOnly =
    !tables.length || agent !== undefined || dateStart || dateEnd || options.peerId;
  const global = projectOnly
    ? new Map<string, number>()
    : await import('./global-brain.js')
        .then(({ readGlobalWords }) => readGlobalWords({ ...options, tables }))
        .catch(() => new Map<string, number>());
  const globalWords = [...global.keys()];
  const unknown = [...asked].filter(
    (word) => !shown(`"${word}"*`) && !globalWords.some((held) => held.includes(word)),
  );
  if (!unknown.length) return null;

  // Words whose lengths differ by more than this cannot be alike enough.
  const lengths = unknown.map((word) => word.length);
  const shortest = Math.max(4, Math.ceil(Math.min(...lengths) * RESPELL_MIN_SCORE));
  const longest = Math.floor(Math.max(...lengths) / RESPELL_MIN_SCORE);
  const stored = new Set(globalWords);
  for (const table of tables) {
    // A temporary view of the index: it writes nothing to the store.
    db.exec(
      `CREATE VIRTUAL TABLE temp.brain_words USING fts5vocab(main, brain_${table}_fts, 'row')`,
    );
    try {
      const terms = db
        .prepare(
          `SELECT term FROM (SELECT term FROM temp.brain_words LIMIT ?)
           WHERE length(term) BETWEEN ? AND ?`,
        )
        .all(RESPELL_LIMITS.storedWords, shortest, longest);
      for (const { term } of terms) if (typeof term === 'string') stored.add(term);
    } finally {
      db.exec('DROP TABLE temp.brain_words');
    }
  }
  const candidates = [...stored].filter(
    (term) => term.length >= shortest && term.length <= longest && /^[\p{L}\p{M}]{4,}$/u.test(term),
  );
  if (!candidates.length) return null;

  const { similarityScore } = await import('../docs/slug-similarity.js');
  const used = new Map<string, string>();
  for (const word of unknown) {
    // Two neighbouring letters in the wrong order are one mistake, not two.
    const swapped = new Set(
      Array.from(
        { length: word.length - 1 },
        (_, i) => word.slice(0, i) + word.charAt(i + 1) + word.charAt(i) + word.slice(i + 2),
      ),
    );
    const [near] = candidates
      .filter(
        ({ length }) =>
          Math.min(length, word.length) >= Math.max(length, word.length) * RESPELL_MIN_SCORE,
      )
      .map((term) => ({
        term,
        score: swapped.has(term) ? RESPELL_MIN_SCORE : similarityScore(word, term),
      }))
      .filter(({ score }) => score >= RESPELL_MIN_SCORE)
      .map(({ term, score }) => ({
        term,
        score,
        rows: shown(`"${term}"`) + (global.get(term) ?? 0),
      }))
      .filter(({ rows }) => rows > 0)
      .sort((a, b) => b.score - a.score || b.rows - a.rows);
    if (near) used.set(word, near.term);
  }
  if (!used.size) return null;
  return {
    query: query.replace(/\S+/g, (part) =>
      /\p{N}/u.test(part)
        ? part
        : part.replace(letters, (word) => used.get(word.toLowerCase()) ?? word),
    ),
    replaced: [...used].map(([word, term]) => ({ word, used: term })),
  };
}

/** Rank current project memories on an existing snapshot without repair or telemetry. */
export function searchBrainSnapshot(db: DatabaseSync, query: string, limit: number) {
  // @sync-invariant none:local-only report a missing or incomplete derived memory index to the reader
  if (staleFts5Tables(db).length) throw new Error('Memory index unavailable');
  const found = searchWithFts5(
    db,
    query,
    ['decisions', 'patterns', 'learnings', 'observations'],
    limit,
  );
  return rankFtsAcrossTables(found)
    .filter((hit) => !found.partialTypes?.some((type) => type === hit.type))
    .slice(0, limit);
}

/**
 * Run a `SELECT *` over a memory table. The one place a searched row becomes
 * typed: raw rows carry column names (`quality_score`), which the row types
 * do not have, so readers saw them as missing (T16113).
 *
 * Columns named `match_*` say how well a row matched the words. Rows arrive
 * sorted by them, so equal neighbours share a rank; the row itself drops them.
 */
function memoryRows<T extends Record<string, SQLOutputValue | boolean>>(
  stmt: StatementSync,
  ...params: SQLInputValue[]
): T[] {
  let last: string | undefined;
  let rank = 0;
  return stmt.all(...params).map((raw, index) => {
    const isMatch = ([name]: [string, SQLOutputValue]) => name.startsWith('match_');
    const columns = Object.entries(raw);
    const match = columns.filter(isMatch).join();
    if (match !== last) rank = index;
    last = match;
    const row = camelRow(Object.fromEntries(columns.filter((column) => !isMatch(column)))) as T;
    setMatchRank(row, rank);
    return row;
  });
}

/**
 * ORDER BY term for rows that match the words equally (T16285). It follows the
 * match terms and precedes LIMIT, so a tie never drops the better row.
 */
function weightOrder(tableAlias: string): string {
  return `${weighMatchSql(tableAlias, recentSince())} DESC`;
}

/**
 * Give every found row its score on one scale for all tables (T16941). How rare a word is comes from
 * the word lists of the indexes. Without them the places in each table decide, as before.
 */
function scoreAcrossTables(
  nativeDb: DatabaseSync,
  query: string,
  tables: ReadonlyArray<'decisions' | 'patterns' | 'learnings' | 'observations'>,
  found: BrainMemorySearchResult,
): void {
  const texts = new Map<object, string>([
    ...found.decisions.map((r) => [r, `${r.id} ${r.decision} ${r.rationale}`] as const),
    ...found.patterns.map((r) => [r, `${r.id} ${r.pattern} ${r.context}`] as const),
    ...found.learnings.map((r) => [r, `${r.id} ${r.insight} ${r.source}`] as const),
    ...found.observations.map((r) => [r, `${r.id} ${r.title} ${r.narrative ?? ''}`] as const),
  ]);
  if (texts.size < 2) return;
  const holders = new Map<string, number>();
  let stored = 0;
  try {
    for (const table of tables) {
      // A temporary view of the index: it writes nothing to the store.
      nativeDb.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS temp.brain_${table}_words
         USING fts5vocab(main, brain_${table}_fts, 'row')`,
      );
      stored += Number(nativeDb.prepare(`SELECT count(*) AS n FROM main.brain_${table}`).get()?.n);
      const held = nativeDb.prepare(`SELECT doc FROM temp.brain_${table}_words WHERE term = ?`);
      for (const word of new Set(indexWords(query)))
        holders.set(word, (holders.get(word) ?? 0) + Number(held.get(word)?.doc ?? 0));
    }
  } catch (err) {
    getLogger('brain-search').warn({ err }, 'No common score: the word lists cannot be read');
    return;
  }
  const scores = scoreTexts(query, [...texts.values()], holders, stored);
  const best = Math.max(...scores);
  const titles = new Map<object, string>([
    ...found.decisions.map((r) => [r, r.decision] as const),
    ...found.patterns.map((r) => [r, r.pattern] as const),
    ...found.learnings.map((r) => [r, r.insight] as const),
    ...found.observations.map((r) => [r, r.title] as const),
  ]);
  for (const [i, row] of [...texts.keys()].entries())
    setMatchScore(row, (scores[i] ?? 0) + best * titleHolds(query, titles.get(row) ?? ''));
}

/**
 * Search using FTS5 MATCH with BM25 ranking.
 */
function searchWithFts5(
  nativeDb: DatabaseSync,
  query: string,
  tables: Array<'decisions' | 'patterns' | 'learnings' | 'observations'>,
  limit: number,
  peerId?: string,
  includeGlobal = true,
  includeHistory = false,
  questionFallback = false,
): BrainMemorySearchResult {
  const result: BrainMemorySearchResult = {
    decisions: [],
    patterns: [],
    learnings: [],
    observations: [],
  };

  // T12073: conjunctive-first. `fts5Queries.and` requires every term (high
  // precision); the OR form is used only when AND matches nothing, preserving
  // the recall the disjunctive builder was introduced for (T553).
  const fts5Queries = buildFts5Queries(query, { regularPlurals: true, questionFallback });
  const partialTypes: NonNullable<BrainMemorySearchResult['partialTypes']> = [];

  if (tables.includes('decisions')) {
    const { clause, params } = buildPeerClause('d', peerId, includeGlobal);
    try {
      const stmt = nativeDb.prepare(`
        SELECT d.*, (d.decision_category IS 'agent_dispatch') AS match_dispatch,
          bm25(brain_decisions_fts) AS match_words
        FROM brain_decisions_fts fts
        JOIN brain_decisions d ON d.rowid = fts.rowid
        WHERE brain_decisions_fts MATCH ?
          AND (d.quality_score IS NULL OR d.quality_score >= ?)
          ${memoryEligibilityClause('decisions', 'd', includeHistory)}
          ${clause}
        ORDER BY match_dispatch, match_words, ${weightOrder('d')}
        LIMIT ?
      `);
      const rows = matchConjunctiveFirst<BrainDecisionRow>(
        (matchExpr) =>
          memoryRows<BrainDecisionRow>(stmt, matchExpr, QUALITY_SCORE_THRESHOLD, ...params, limit),
        fts5Queries,
        () => partialTypes.push('decision'),
      );
      result.decisions = rows;
    } catch {
      // FTS query failed, fall back to LIKE for this table
      result.decisions = likeSearchDecisions(
        nativeDb,
        query,
        limit,
        peerId,
        includeGlobal,
        includeHistory,
      );
    }
  }

  if (tables.includes('patterns')) {
    const { clause, params } = buildPeerClause('p', peerId, includeGlobal);
    try {
      const stmt = nativeDb.prepare(`
        SELECT p.*, bm25(brain_patterns_fts) AS match_words
        FROM brain_patterns_fts fts
        JOIN brain_patterns p ON p.rowid = fts.rowid
        WHERE brain_patterns_fts MATCH ?
          AND (p.quality_score IS NULL OR p.quality_score >= ?)
          ${memoryEligibilityClause('patterns', 'p', includeHistory)}
          ${autoRowExclusionClause('patterns', 'p')}
          ${clause}
        ORDER BY match_words, ${weightOrder('p')}
        LIMIT ?
      `);
      const rows = matchConjunctiveFirst<BrainPatternRow>(
        (matchExpr) =>
          memoryRows<BrainPatternRow>(stmt, matchExpr, QUALITY_SCORE_THRESHOLD, ...params, limit),
        fts5Queries,
        () => partialTypes.push('pattern'),
      );
      result.patterns = rows;
    } catch {
      result.patterns = likeSearchPatterns(
        nativeDb,
        query,
        limit,
        peerId,
        includeGlobal,
        includeHistory,
      );
    }
  }

  if (tables.includes('learnings')) {
    const { clause, params } = buildPeerClause('l', peerId, includeGlobal);
    try {
      const stmt = nativeDb.prepare(`
        SELECT l.*, bm25(brain_learnings_fts) AS match_words
        FROM brain_learnings_fts fts
        JOIN brain_learnings l ON l.rowid = fts.rowid
        WHERE brain_learnings_fts MATCH ?
          AND (l.quality_score IS NULL OR l.quality_score >= ?)
          ${memoryEligibilityClause('learnings', 'l', includeHistory)}
          ${clause}
        ORDER BY match_words, ${weightOrder('l')}
        LIMIT ?
      `);
      const rows = matchConjunctiveFirst<BrainLearningRow>(
        (matchExpr) =>
          memoryRows<BrainLearningRow>(stmt, matchExpr, QUALITY_SCORE_THRESHOLD, ...params, limit),
        fts5Queries,
        () => partialTypes.push('learning'),
      );
      result.learnings = rows;
    } catch {
      result.learnings = likeSearchLearnings(
        nativeDb,
        query,
        limit,
        peerId,
        includeGlobal,
        includeHistory,
      );
    }
  }

  if (tables.includes('observations')) {
    const { clause, params } = buildPeerClause('o', peerId, includeGlobal);
    try {
      const stmt = nativeDb.prepare(`
        SELECT o.*,
          (o.title LIKE 'Task start:%' OR o.title LIKE 'Task complete:%') AS match_stub,
          (instr(lower(o.title), ?) > 0) AS match_title,
          bm25(brain_observations_fts) AS match_words
        FROM brain_observations_fts fts
        JOIN brain_observations o ON o.rowid = fts.rowid
        WHERE brain_observations_fts MATCH ?
          AND (o.quality_score IS NULL OR o.quality_score >= ?)
          ${memoryEligibilityClause('observations', 'o', includeHistory)}
          ${autoRowExclusionClause('observations', 'o')}
          ${clause}
        ORDER BY match_stub, match_title DESC, match_words, ${weightOrder('o')}
        LIMIT ?
      `);
      // Apply the title preference before LIMIT. The final cross-source rank
      // cannot restore a long lesson displaced by short narrative matches.
      const phrase = query.trim().toLowerCase().replace(/\s+/g, ' ');
      const rows = matchConjunctiveFirst<BrainObservationRow>(
        (matchExpr) =>
          memoryRows<BrainObservationRow>(
            stmt,
            phrase,
            matchExpr,
            QUALITY_SCORE_THRESHOLD,
            ...params,
            limit,
          ),
        fts5Queries,
        () => partialTypes.push('observation'),
      );
      result.observations = rows;
    } catch {
      result.observations = likeSearchObservations(
        nativeDb,
        query,
        limit,
        peerId,
        includeGlobal,
        includeHistory,
      );
    }
  }

  if (partialTypes.length) result.partialTypes = partialTypes;
  scoreAcrossTables(nativeDb, query, tables, result);
  return result;
}

/**
 * Search using LIKE queries as fallback when FTS5 is unavailable. Every hit
 * holds the whole query, so {@link weightOrder} decides before date or frequency.
 */
function searchWithLike(
  nativeDb: DatabaseSync,
  query: string,
  tables: Array<'decisions' | 'patterns' | 'learnings' | 'observations'>,
  limit: number,
  peerId?: string,
  includeGlobal = true,
  includeHistory = false,
): BrainMemorySearchResult {
  const result: BrainMemorySearchResult = {
    decisions: [],
    patterns: [],
    learnings: [],
    observations: [],
  };

  if (tables.includes('decisions')) {
    result.decisions = likeSearchDecisions(
      nativeDb,
      query,
      limit,
      peerId,
      includeGlobal,
      includeHistory,
    );
  }

  if (tables.includes('patterns')) {
    result.patterns = likeSearchPatterns(
      nativeDb,
      query,
      limit,
      peerId,
      includeGlobal,
      includeHistory,
    );
  }

  if (tables.includes('learnings')) {
    result.learnings = likeSearchLearnings(
      nativeDb,
      query,
      limit,
      peerId,
      includeGlobal,
      includeHistory,
    );
  }

  if (tables.includes('observations')) {
    result.observations = likeSearchObservations(
      nativeDb,
      query,
      limit,
      peerId,
      includeGlobal,
      includeHistory,
    );
  }

  return result;
}

function likeSearchDecisions(
  nativeDb: DatabaseSync,
  query: string,
  limit: number,
  peerId?: string,
  includeGlobal = true,
  includeHistory = false,
): BrainDecisionRow[] {
  const likePattern = `%${query}%`;
  const { clause, params } = buildPeerClause('brain_decisions', peerId, includeGlobal);
  const eligibility = memoryEligibilityClause('decisions', 'brain_decisions', includeHistory);
  return memoryRows<BrainDecisionRow>(
    nativeDb.prepare(`
    SELECT * FROM brain_decisions
    WHERE (decision LIKE ? OR rationale LIKE ?)
      AND (quality_score IS NULL OR quality_score >= ?)
      ${eligibility}
      ${clause}
    ORDER BY ${weightOrder('brain_decisions')}, created_at DESC
    LIMIT ?
  `),
    likePattern,
    likePattern,
    QUALITY_SCORE_THRESHOLD,
    ...params,
    limit,
  );
}

function likeSearchPatterns(
  nativeDb: DatabaseSync,
  query: string,
  limit: number,
  peerId?: string,
  includeGlobal = true,
  includeHistory = false,
): BrainPatternRow[] {
  const likePattern = `%${query}%`;
  const { clause, params } = buildPeerClause('brain_patterns', peerId, includeGlobal);
  const eligibility = `${memoryEligibilityClause('patterns', 'brain_patterns', includeHistory)}${autoRowExclusionClause('patterns')}`;
  return memoryRows<BrainPatternRow>(
    nativeDb.prepare(`
    SELECT * FROM brain_patterns
    WHERE (pattern LIKE ? OR context LIKE ?)
      AND (quality_score IS NULL OR quality_score >= ?)
      ${eligibility}
      ${clause}
    ORDER BY ${weightOrder('brain_patterns')}, frequency DESC
    LIMIT ?
  `),
    likePattern,
    likePattern,
    QUALITY_SCORE_THRESHOLD,
    ...params,
    limit,
  );
}

function likeSearchLearnings(
  nativeDb: DatabaseSync,
  query: string,
  limit: number,
  peerId?: string,
  includeGlobal = true,
  includeHistory = false,
): BrainLearningRow[] {
  const likePattern = `%${query}%`;
  const { clause, params } = buildPeerClause('brain_learnings', peerId, includeGlobal);
  const eligibility = memoryEligibilityClause('learnings', 'brain_learnings', includeHistory);
  return memoryRows<BrainLearningRow>(
    nativeDb.prepare(`
    SELECT * FROM brain_learnings
    WHERE (insight LIKE ? OR source LIKE ?)
      AND (quality_score IS NULL OR quality_score >= ?)
      ${eligibility}
      ${clause}
    ORDER BY ${weightOrder('brain_learnings')}, confidence DESC
    LIMIT ?
  `),
    likePattern,
    likePattern,
    QUALITY_SCORE_THRESHOLD,
    ...params,
    limit,
  );
}

function likeSearchObservations(
  nativeDb: DatabaseSync,
  query: string,
  limit: number,
  peerId?: string,
  includeGlobal = true,
  includeHistory = false,
): BrainObservationRow[] {
  const likePattern = `%${query}%`;
  const { clause, params } = buildPeerClause('brain_observations', peerId, includeGlobal);
  const eligibility = `${memoryEligibilityClause('observations', 'brain_observations', includeHistory)}${autoRowExclusionClause('observations')}`;
  return memoryRows<BrainObservationRow>(
    nativeDb.prepare(`
    SELECT *, (instr(lower(title), ?) > 0) AS match_title FROM brain_observations
    WHERE (title LIKE ? OR narrative LIKE ?)
      AND (quality_score IS NULL OR quality_score >= ?)
      ${eligibility}
      ${clause}
    ORDER BY match_title DESC, ${weightOrder('brain_observations')}, created_at DESC
    LIMIT ?
  `),
    query.trim().toLowerCase().replace(/\s+/g, ' '),
    likePattern,
    likePattern,
    QUALITY_SCORE_THRESHOLD,
    ...params,
    limit,
  );
}

/**
 * Escape special FTS5 characters in query string.
 *
 * Wraps each meaningful token in double quotes and joins with OR so that
 * partial matches are returned even when some tokens are not indexable
 * (e.g. task prefixes like "EPIC:", em-dashes "—", or short stop-words).
 *
 * Strategy:
 *   1. Split on whitespace.
 *   2. Keep only tokens that contain a letter or digit of any script, which
 *      ensures punctuation-only tokens (em dashes, colons standalone, etc.)
 *      are dropped before they zero-out the entire result set.
 *   3. Deduplicate case-insensitively.
 *   4. Join with OR so the query broadens rather than requiring ALL tokens.
 *
 * Using AND (implicit FTS5 join) caused empty results whenever a task title
 * contained non-word tokens such as em dashes ("—") or trailing colons
 * ("EPIC:"), because FTS5's default tokenizer cannot index them and the
 * AND semantics then guaranteed zero matches for the whole query. (T553 bug fix)
 */
export function escapeFts5Query(query: string): string {
  return buildFts5Queries(query).or;
}

/**
 * The two MATCH expressions used by the conjunctive-first retrieval strategy.
 *
 * @task T12073
 */
export interface Fts5QueryPair {
  /** All terms required — high precision, may return nothing. */
  readonly and: string;
  /** Optional project retry. Every term still has to match the same row. */
  readonly allForms?: string;
  /** Any term matches — high recall, used only as a fallback. */
  readonly or: string;
  /** Number of usable terms extracted from the query. */
  readonly termCount: number;
}

/** Recognize questions without treating ordinary multiword keyword searches as questions. */
export function isMemoryQuestion(query: string): boolean {
  return (
    query.trimEnd().endsWith('?') || /^\s*(?:how|when|where|why|what|which|who)\s/i.test(query)
  );
}

/**
 * Build the AND and OR MATCH expressions for a natural-language query.
 *
 * ## Why both, and why prefixes (T12073)
 *
 * The previous builder emitted `"tok1" OR "tok2"` — quoted terms joined by OR.
 * Measured against the live 6,985-observation corpus, that has two failure
 * modes that together make recall useless for anything but an exact rare token:
 *
 * **Quoted terms are exact, so morphological variants are invisible.** A search
 * for `orphan` matched 113 documents; `orphan*` matched 189. Seventy-six
 * documents saying "orphaned" or "orphans" could not be found by searching for
 * "orphan". SQLite FTS5 has no stemmer on the `unicode61` tokenizer, so a
 * prefix wildcard is the available substitute — and it is a good one, because
 * it costs nothing on a prefix-indexed b-tree.
 *
 * **Pure OR plus BM25 ranks by term rarity, not by term coverage.** A short
 * document matching ONE query term outranks a long one matching ALL of them,
 * because BM25 normalises for length. On this corpus that is catastrophic:
 * 30% of observations are sub-60-character auto-capture stubs, so the
 * shortest, emptiest records win. Searching `nexus_symbols_fts orphan` under
 * the old builder returned *"Consolidated: change observations (5 entries)"*
 * as the top hit — a record with no content at all — while the conjunctive
 * form returns only documents about orphans in nexus.
 *
 * So: require all terms first, and fall back to ANY only when the conjunction
 * finds nothing. That preserves the recall the OR form was introduced for
 * (T553: non-word tokens like em dashes zeroing out an implicit-AND query)
 * without letting it dominate the common case.
 *
 * A script without spaces (Chinese, Japanese) is one word to the index up to the
 * next punctuation mark, so a search finds what such a run starts with and nothing
 * further inside (T16337).
 *
 * @param query - the raw user query.
 * @param options - Allow regular plurals and omit question framing from the disjunctive retry.
 * @returns AND/OR MATCH expressions and the usable term count.
 *
 * @example
 * ```ts
 * const q = buildFts5Queries('nexus_symbols_fts orphan');
 * // q.and === 'nexus_symbols_fts* AND orphan*'
 * // q.or  === 'nexus_symbols_fts* OR orphan*'
 * ```
 *
 * @task T553
 * @task T12073
 */
export function buildFts5Queries(
  query: string,
  options?: { regularPlurals?: boolean; questionFallback?: boolean },
): Fts5QueryPair {
  const rawTokens = query.trim().split(/\s+/).filter(Boolean);
  const seen = new Set<string>();
  const terms: string[] = [];
  const forms: string[] = [];
  const fallback: string[] = [];
  const question = options?.questionFallback && isMemoryQuestion(query);

  for (const t of rawTokens) {
    // From the first letter or digit to the last (e.g. "EPIC:" → "EPIC", "—" → ""), in any
    // script. Only a letter keeps the marks after it (पानी): "1️⃣" stays the digit 1.
    // The index's tokenizer decides about the rest.
    const [stripped = ''] =
      t.match(/(?=[\p{L}\p{Nd}_]).*(?:\p{L}[^\P{M}\p{VS}]*|[\p{Nd}_])/su) ?? [];
    if (stripped.length < 2) continue; // skip very short or empty tokens
    const lower = stripped.toLowerCase();
    if (seen.has(lower)) continue; // deduplicate
    seen.add(lower);

    // Quote to neutralise FTS5 syntax characters, then append the prefix
    // operator OUTSIDE the quotes — `"foo"*` is the documented way to combine
    // a quoted string with a prefix match.
    const term = `"${stripped.replace(/"/g, '""')}"*`;
    terms.push(term);
    if (!question || !isQuestionFiller(lower)) fallback.push(term);
    // Prefixes find "counts" from "count" but not the reverse. Only retry
    // simple words, never shorten IDs, and never turn "counts" into "counter".
    const plural =
      options?.regularPlurals &&
      /^[A-Za-z][a-z]{3,}s$/.test(stripped) &&
      !/(ss|us|is|ies)$/.test(lower);
    forms.push(plural ? `(${term} OR "${lower.slice(0, -1)}")` : term);
  }

  if (terms.length === 0) return { and: '""', or: '""', termCount: 0 };
  const and = terms.join(' AND ');
  const allForms = forms.join(' AND ');
  return {
    and,
    or: fallback.join(' OR ') || '""',
    termCount: terms.length,
    ...(terms.length > 1 && allForms !== and ? { allForms } : {}),
  };
}

/**
 * Run an FTS5-backed query conjunctively, falling back to disjunctive.
 *
 * Single-term queries skip the fallback entirely (AND and OR are identical).
 *
 * @param run - executes one MATCH expression and returns its rows.
 * @param queries - the pair from {@link buildFts5Queries}.
 * @param onPartial - Called only if a disjunctive retry returned rows.
 * @returns conjunctive rows when non-empty, else disjunctive rows.
 *
 * @task T12073
 */
export function matchConjunctiveFirst<T>(
  run: (matchExpr: string) => T[],
  queries: Fts5QueryPair,
  onPartial?: () => void,
): T[] {
  const conjunctive = run(queries.and);
  if (conjunctive.length > 0 || queries.termCount < 2) return conjunctive;
  if (queries.allForms) {
    const matches = run(queries.allForms);
    if (matches.length) return matches;
  }
  const partial = run(queries.or);
  if (partial.length) onPartial?.();
  return partial;
}

/**
 * Reset the cached FTS5 availability flag and the initialized-path marker.
 * Used in tests to force re-detection and a rebuild on the next search.
 *
 * @task T12101 — also clears the per-path rebuild marker (was a
 * process-wide boolean before T12101).
 */
export function resetFts5Cache(): void {
  _fts5Available = null;
  _fts5RebuiltForPath = null;
}

// ============================================================================
// Reciprocal Rank Fusion (RRF) — Hybrid Retrieval
// ============================================================================

/**
 * The RRF smoothing constant (research-proven at 60).
 *
 * Balances noise vs. signal: small values amplify top-rank differences;
 * large values compress ranks toward a flat distribution. 60 is the
 * standard value from Cormack, Clarke & Buettcher (SIGIR 2009).
 */
export const RRF_K = 60;

/** A single ranked hit from one retrieval source before fusion. */
export interface RrfHit {
  id: string;
  type: string;
  title: string;
  text: string;
}

/** Fused result produced by reciprocalRankFusion. */
export interface RrfResult {
  id: string;
  /** Combined RRF score: sum of 1/(rank+RRF_K) across all source lists. */
  rrfScore: number;
  type: string;
  title: string;
  text: string;
  /** Which retrieval sources contributed to this result. */
  sources: Array<'fts' | 'vec' | 'graph' | 'code'>;
  /** BM25-derived FTS rank (0-based) — undefined if not in FTS results. */
  ftsRank?: number;
  /** Vector distance rank (0-based) — undefined if not in vector results. */
  vecRank?: number;
}

/**
 * Fuse ranked lists from multiple retrieval sources using Reciprocal Rank Fusion.
 *
 * Implements the RRF algorithm from Cormack, Clarke & Buettcher (SIGIR 2009):
 *
 *   score(d) = Σ 1 / (k + rank(d, list))  for each list containing d
 *
 * where k=60 is the research-proven smoothing constant.
 *
 * Properties:
 * - Rank-based: actual scores from each source are ignored (only rank matters).
 * - Additive: items appearing in multiple lists accumulate higher scores.
 * - Robust: the +60 constant prevents rank-1 items from dominating.
 *
 * @param sources - Named arrays of ranked hits (order = rank, index 0 = best)
 * @param k - RRF smoothing constant (default: RRF_K = 60)
 * @returns Array of fused results sorted by rrfScore descending
 *
 * @example
 * ```ts
 * const fused = reciprocalRankFusion([
 *   { source: 'fts', hits: ftsHits },
 *   { source: 'vec', hits: vecHits },
 * ]);
 * ```
 */
export function reciprocalRankFusion(
  sources: Array<{
    source: 'fts' | 'vec' | 'graph' | 'code';
    hits: RrfHit[];
  }>,
  k: number = RRF_K,
): RrfResult[] {
  // Accumulator: id -> mutable result record
  const accum = new Map<
    string,
    {
      rrfScore: number;
      type: string;
      title: string;
      text: string;
      sources: Set<'fts' | 'vec' | 'graph' | 'code'>;
      ftsRank?: number;
      vecRank?: number;
    }
  >();

  for (const { source, hits } of sources) {
    for (let rank = 0; rank < hits.length; rank++) {
      const hit = hits[rank]!;
      const contribution = 1 / (k + rank);

      const existing = accum.get(hit.id);
      if (existing) {
        existing.rrfScore += contribution;
        existing.sources.add(source);
        if (source === 'fts') existing.ftsRank = rank;
        if (source === 'vec') existing.vecRank = rank;
      } else {
        accum.set(hit.id, {
          rrfScore: contribution,
          type: hit.type,
          title: hit.title,
          text: hit.text,
          sources: new Set([source]),
          ftsRank: source === 'fts' ? rank : undefined,
          vecRank: source === 'vec' ? rank : undefined,
        });
      }
    }
  }

  return [...accum.entries()]
    .map(([id, data]) => ({
      id,
      rrfScore: data.rrfScore,
      type: data.type,
      title: data.title,
      text: data.text,
      sources: [...data.sources] as Array<'fts' | 'vec' | 'graph' | 'code'>,
      ftsRank: data.ftsRank,
      vecRank: data.vecRank,
    }))
    .sort((a, b) => b.rrfScore - a.rrfScore);
}

// ============================================================================
// Hybrid Search (FTS5 + Vector + Graph) — RRF-powered
// ============================================================================

/** Result from hybridSearch combining multiple search signals. */
export interface HybridResult {
  /** The only supporting source is a disjunctive FTS retry. */
  partial?: true;
  id: string;
  /** RRF-fused score: sum of 1/(rank+60) across all source lists. */
  score: number;
  type: string;
  title: string;
  text: string;
  sources: Array<'fts' | 'vec' | 'graph' | 'code'>;
  /** Raw FTS rank (0-based) for transparency — undefined if FTS did not return this item. */
  ftsRank?: number;
  /** Raw vector rank (0-based) for transparency — undefined if vector did not return this item. */
  vecRank?: number;
  /** Row date (`created_at`, or `extracted_at` for patterns); undefined for code symbols. */
  date?: string;
}

/** Options for hybridSearch. */
export interface HybridSearchOptions {
  /** Forward the compact reader's partial candidate policy to the FTS retry. */
  questionFallback?: boolean;
  limit?: number;
  /**
   * RRF smoothing constant k. Default: 60 (research-proven).
   * Larger k flattens rank differences; smaller k amplifies top-rank advantage.
   */
  rrfK?: number;
  /**
   * When true, also search code symbols via @cleocode/nexus smartSearch.
   * Default: false. Code symbol hits are mapped to memory-compatible type/title.
   *
   * @task T1058
   */
  includeCode?: boolean;
  /**
   * Restrict every memory source (FTS, vector and graph) to these tables,
   * before fusion and the limit, so a filtered search still fills its limit
   * (T13978). Code-symbol hits are not memory rows and are unaffected.
   */
  tables?: BrainSearchOptions['tables'];
  /** Peer isolation, applied to every source (see {@link BrainSearchOptions.peerId}). */
  peerId?: string;
  /** Include the `global` peer pool when `peerId` is set. Default true. */
  includeGlobal?: boolean;
  /** Leave the vectors out without a warning: the caller searches them itself (T16150). */
  skipVectors?: boolean;
  /**
   * The stored dates that the caller keeps when it filters the results. Words of any
   * other row do not count as enough to leave the vectors out (T16150).
   */
  keepsDate?: (date: string) => boolean;
}

/** Graph node types that are BRAIN memory rows, mapped to their table. */
const MEMORY_NODE_TABLES: Readonly<
  Record<string, 'decisions' | 'patterns' | 'learnings' | 'observations'>
> = {
  decision: 'decisions',
  pattern: 'patterns',
  learning: 'learnings',
  observation: 'observations',
};

/**
 * The date of a memory row recall may show, or `null` when it may not: below
 * the quality threshold, not current, or an auto row (T13968). Hits from any
 * source (FTS, vector, graph) pass this one gate before they are returned.
 *
 * @param nativeDb - The project brain.
 * @param type - Hit type (`decision`, `pattern`, `learning`, `observation`).
 * @param id - Row id.
 * @param peer - Optional peer clause over `brain_<table>` with its parameters.
 * @param statements - Optional cache of prepared statements, keyed by table and
 *   peer clause, reused across the hits of one search (T13978).
 * @returns The row's date, `''` when the type is not a memory table, or `null`.
 * @example
 * ```ts
 * if (recallEligibleDate(db, 'pattern', 'P-1') === null) continue;
 * ```
 */
export function recallEligibleDate(
  nativeDb: DatabaseSync,
  type: string,
  id: string,
  peer: { clause: string; params: string[] } = { clause: '', params: [] },
  statements?: Map<string, StatementSync>,
): string | null {
  const table = MEMORY_NODE_TABLES[type];
  if (!table) return '';
  const key = `${table}\0${peer.clause}`;
  let statement = statements?.get(key);
  if (!statement) {
    statement = nativeDb.prepare(
      `SELECT ${table === 'patterns' ? 'extracted_at' : 'created_at'} AS date FROM main.brain_${table}
       WHERE id = ? AND (quality_score IS NULL OR quality_score >= ?)${memoryEligibilityClause(table)}${autoRowExclusionClause(table)}${peer.clause}`,
    );
    statements?.set(key, statement);
  }
  const row = statement.get(id, QUALITY_SCORE_THRESHOLD, ...peer.params);
  if (!row) return null;
  return typeof row.date === 'string' ? row.date : '';
}

/** The vector part of a search whose caller leaves it out. */
const NO_VECTORS: Partial<Awaited<ReturnType<typeof searchSimilarAfterWords>>> &
  Pick<SimilaritySearch, 'results'> = { results: [] };

/**
 * Whether the words found more than a weak match, by the rule of `memory find`
 * ({@link isWeakMatch}, T16150).
 *
 * @param query - The question.
 * @param found - What {@link searchBrain} returned, without rows that a filter drops.
 * @param keepsDate - Which row dates the caller keeps; all when absent.
 * @returns `false` when nothing is left, or only weak matches.
 * @task T16150
 */
export function wordsFoundEnough(
  query: string,
  found: BrainMemorySearchResult,
  keepsDate: (date: string) => boolean = () => true,
): boolean {
  const hits = rankFtsAcrossTables(found).filter((hit) => keepsDate(hit.date));
  // A whole match is never weak, so nothing needs to be counted for it.
  if (hits.some((hit) => !found.partialTypes?.some((type) => type === hit.type))) return true;
  const words = questionWords(query);
  return hits.some(
    (hit) => !isWeakMatch(words, countWordsHeld(words, `${hit.id} ${hit.title} ${hit.text}`), true),
  );
}

/**
 * Tell the caller why its answer comes without the stored vectors (T13948, T16150).
 *
 * @param reason - The missing piece.
 * @task T16150
 */
export function warnNotByMeaning(reason: string): void {
  pushWarning({
    // @sync-invariant none:local-only a read-path warning; nothing is written
    code: 'W_MEMORY_VECTOR_UNAVAILABLE',
    severity: 'warn',
    message: `Not searched by meaning (${reason}); results come from full-text and graph only`,
    context: { reason },
  });
}

/** How many top FTS hits seed graph-neighbour expansion. */
const GRAPH_SEED_HITS = 3;

/**
 * How many neighbours one FTS hit may add, the strongest links first (T16896). With 3, 5 or 10 the
 * rank of the entry somebody opened was the same in 148 real searches; 5 keeps one hit with many
 * links from filling the list alone.
 */
const NEIGHBOURS_PER_HIT = 5;

/**
 * Hybrid search across FTS5, vector similarity, graph neighbors, and optionally code symbols.
 * Uses Reciprocal Rank Fusion (RRF) for result combination.
 *
 * Algorithm:
 * 1. Run FTS5, then vector similarity, and optionally code symbol search beside them.
 *    A process without an embedding provider loads the model for the vectors only when
 *    the words found too little (T16150, {@link searchSimilarAfterWords}).
 * 2. Rank the FTS hits of all four tables as ONE list by BM25 order, recency
 *    and source (T13948, {@link rankFtsAcrossTables}) — no per-type quota.
 * 3. Expand graph neighbours of the query's own nodes and of the top FTS hits, the strongest
 *    link first. Those of a hit only fill places the other sources leave free (T16896).
 *    Only memory rows are returned: task, concept and doc nodes seed the
 *    expansion but are never results (T13948, documented in T13978).
 * 4. Fuse all ranked lists with RRF: score = Σ 1/(rank+rrfK).
 * 5. Keep current, quality-passing, peer-visible, non-auto memory rows; return top-N.
 *
 * An unavailable vector layer is reported as a `W_MEMORY_VECTOR_UNAVAILABLE`
 * envelope warning naming the missing piece (T13948), never silently dropped:
 * the owner decided on 2026-10-15 to keep vectors (O-mv9luqgk-0). Graph and
 * code sources are best-effort.
 *
 * @param query - Search query text
 * @param projectRoot - Project root directory
 * @param options - Limit, RRF tuning, table and peer scope, and includeCode
 * @returns Array of hybrid results ranked by RRF score descending. The list has no room
 *   for a status, so vectors that were not needed are reported as the note
 *   `W_MEMORY_VECTOR_NOT_NEEDED` (severity `info`); use {@link hybridSearchWithStatus}
 *   to get the status as a field.
 *
 * @task T5130 (hybrid search), T1058 (code symbol integration), T13948 (ranking)
 */
export async function hybridSearch(
  query: string,
  projectRoot: string,
  options?: HybridSearchOptions,
): Promise<HybridResult[]> {
  const { results, meaningSearch } = await hybridSearchWithStatus(query, projectRoot, options);
  if (meaningSearch === 'not-needed')
    pushWarning({
      // @sync-invariant none:local-only a read-path note; nothing is written
      code: 'W_MEMORY_VECTOR_NOT_NEEDED',
      severity: 'info',
      message:
        'Not searched by meaning: the words found enough, so the embedding model was not loaded',
    });
  return results;
}

/**
 * {@link hybridSearch} that also says what became of the vectors (T16150).
 *
 * @param query - Search query text
 * @param projectRoot - Project root directory
 * @param options - As for {@link hybridSearch}
 * @returns The ranked results, and `meaningSearch` unless the query is empty or
 *   `skipVectors` is set. An unavailable vector layer is a warning as well, with the
 *   exact reason.
 * @example
 * ```ts
 * const { results, meaningSearch } = await hybridSearchWithStatus('worktree', root);
 * ```
 * @task T16150
 */
export async function hybridSearchWithStatus(
  query: string,
  projectRoot: string,
  options?: HybridSearchOptions,
): Promise<{ results: HybridResult[]; meaningSearch?: MeaningSearchStatus }> {
  if (!query?.trim()) return { results: [] };

  const maxResults = options?.limit ?? 10;
  const rrfK = options?.rrfK ?? RRF_K;
  const includeCode = options?.includeCode ?? false;
  const peerId = options?.peerId;
  const includeGlobal = options?.includeGlobal ?? true;

  // --- 1. Run FTS5, then vector, and code symbol search beside them ---
  const codeSearch = async (): Promise<
    Array<{ id: string; title: string; kind: string; score: number }>
  > => {
    if (!includeCode) return [];
    try {
      const { smartSearch } = await import('@cleocode/nexus');
      return smartSearch(query, { maxResults: maxResults * 2, rootDir: projectRoot }).map((r) => ({
        id: `code:${r.symbol.filePath}:${r.symbol.name}:${r.symbol.startLine}`,
        title: r.symbol.name,
        kind: r.symbol.kind,
        score: r.score,
      }));
    } catch {
      return [];
    }
  };
  const words = searchBrain(projectRoot, query, {
    limit: maxResults * 3,
    questionFallback: options?.questionFallback,
    tables: options?.tables,
    peerId,
    includeGlobal,
  });
  const [ftsResults, vector, codeResults] = await Promise.all([
    words,
    options?.skipVectors
      ? NO_VECTORS
      : words.then((found) =>
          searchSimilarAfterWords(query, projectRoot, maxResults * 3, () =>
            wordsFoundEnough(query, found, options?.keepsDate),
          ),
        ),
    codeSearch(),
  ]);

  if (vector.unavailable) warnNotByMeaning(vector.unavailable);

  // --- 2. FTS hits of all tables as one ranked list (T13948) ---
  const ftsHits = rankFtsAcrossTables(ftsResults);

  // --- 3. Vector and code hits in their own rank order ---
  // T13978: a table filter applies to every memory source before the limit.
  const wanted = (type: string): boolean => {
    const table = MEMORY_NODE_TABLES[type];
    return !table || !options?.tables?.length || options.tables.includes(table);
  };
  const vecHits: RrfHit[] = vector.results
    .filter((r) => wanted(r.type))
    .map((r) => ({
      id: r.id,
      type: r.type,
      title: r.title,
      text: r.text,
    }));
  const codeHits: RrfHit[] = codeResults.map((r) => ({
    id: r.id,
    type: 'code-symbol',
    title: r.title,
    text: `${r.title} (${r.kind})`,
  }));

  const rrfSources: Array<{ source: 'fts' | 'vec' | 'graph' | 'code'; hits: RrfHit[] }> = [];
  if (ftsHits.length > 0) rrfSources.push({ source: 'fts', hits: ftsHits });
  if (vecHits.length > 0) rrfSources.push({ source: 'vec', hits: vecHits });
  if (codeHits.length > 0) rrfSources.push({ source: 'code', hits: codeHits });

  // --- 4. Graph neighbours of the query's nodes and of the top FTS hits (best-effort) ---
  // T16896: a neighbour of a hit matches nothing the query says. Ranked beside the hits it pushed
  // them down: in 148 real searches the entry opened next stood higher without it 12 times and
  // lower twice. It was among the neighbours of only 1 of the 66 searches whose hits missed it.
  const fillers: RrfHit[] = [];
  try {
    const accessor = await getBrainAccessor(projectRoot);
    const named = [
      `concept:${query.toLowerCase().replace(/\s+/g, '-')}`,
      `task:${query}`,
      `doc:${query}`,
    ];
    const seeds = [
      ...named,
      ...ftsHits.slice(0, GRAPH_SEED_HITS).map((hit) => `${hit.type}:${hit.id}`),
    ];
    const graphHits: RrfHit[] = [];
    const seen = new Set<string>();
    for (const [i, nodeId] of seeds.entries()) {
      const node = await accessor.getPageNode(nodeId);
      if (!node) continue;
      const ofHit = i >= named.length;
      let taken = 0;
      for (const neighbor of await accessor.getNeighbors(nodeId)) {
        // Only memory rows: recall returns decisions, patterns, learnings and
        // observations; task, concept and doc nodes are seeds, not results (T13948).
        if (!MEMORY_NODE_TABLES[neighbor.nodeType] || !wanted(neighbor.nodeType)) continue;
        const id = neighbor.id.startsWith(`${neighbor.nodeType}:`)
          ? neighbor.id.slice(neighbor.nodeType.length + 1)
          : neighbor.id;
        if (seen.has(id)) continue;
        if (ofHit && ++taken > NEIGHBOURS_PER_HIT) break;
        seen.add(id);
        (ofHit ? fillers : graphHits).push({
          id,
          type: neighbor.nodeType,
          title: neighbor.label,
          text: neighbor.label,
        });
      }
    }
    if (graphHits.length > 0) rrfSources.push({ source: 'graph', hits: graphHits });
  } catch {
    // Graph unavailable — RRF handles gracefully with remaining sources
  }

  // --- 5. Fuse with RRF; keep only rows recall may show ---
  const fused = reciprocalRankFusion(rrfSources, rrfK);
  const ranked = new Map(fused.map((hit) => [hit.id, hit]));
  for (const hit of fillers) {
    // A link is evidence for a hit that matches only part of the words, but lifts no score.
    const known = ranked.get(hit.id);
    if (!known) fused.push({ ...hit, rrfScore: 0, sources: ['graph'] });
    else if (!known.sources.includes('graph')) known.sources.push('graph');
  }
  // Keep the graph seeds and every independently supported hit. A lexical
  // fallback must never crowd those out before the caller can filter it.
  const partial = (hit: RrfResult) =>
    hit.sources.length === 1 &&
    hit.sources[0] === 'fts' &&
    ftsResults.partialTypes?.some((t) => t === hit.type) === true;
  if (ftsResults.partialTypes) fused.sort((a, b) => Number(partial(a)) - Number(partial(b)));

  const { getBrainNativeDb } = await import('../store/memory-sqlite.js');
  const nativeDb = getBrainNativeDb(projectRoot);
  if (!nativeDb) throw new Error('BRAIN database unavailable while checking retrieval eligibility');
  const results: HybridResult[] = [];
  const statements = new Map<string, StatementSync>();
  for (const hit of fused) {
    if (results.length >= maxResults) break;
    const table = MEMORY_NODE_TABLES[hit.type];
    let date: string | undefined;
    if (table) {
      const eligible = recallEligibleDate(
        nativeDb,
        hit.type,
        hit.id,
        buildPeerClause(`brain_${table}`, peerId, includeGlobal),
        statements,
      );
      if (eligible === null) continue;
      date = eligible;
    }
    results.push({
      id: hit.id,
      ...(partial(hit) ? { partial: true as const } : {}),
      score: hit.rrfScore,
      type: hit.type,
      title: hit.title,
      text: hit.text,
      sources: hit.sources,
      ftsRank: hit.ftsRank,
      vecRank: hit.vecRank,
      ...(date !== undefined ? { date } : {}),
    });
  }
  return { results, ...(vector.status ? { meaningSearch: vector.status } : {}) };
}
