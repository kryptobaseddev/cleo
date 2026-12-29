/**
 * The main brain: observations and decisions in the GLOBAL `cleo.db`, which
 * the account's `home:<user>` stream syncs across devices (T13370).
 *
 * Writes go through the global accessors in `store/memory-accessor.ts`, each
 * in one capture frame, so capture records them and the sealer seals them
 * onto the home stream. Reads tag every entry `scope: 'global'` so project
 * memory commands can list them alongside project entries.
 *
 * The project-scope pipeline (writer thread, extraction gate, graph nodes,
 * embeddings) stays project-only: it is bound to a project store.
 *
 * @task T13720
 * @module memory/global-brain
 */

import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  BrainCompactHit,
  FetchedBrainEntry,
  ObserveBrainParams,
  ObserveBrainResult,
  SearchBrainCompactParams,
} from '@cleocode/contracts';
import { memoryFindHitNext } from '../mvi-helpers.js';
import { addGlobalDecision, addGlobalObservation } from '../store/memory-accessor.js';
import type { BrainDecisionRow } from '../store/schema/memory-schema.js';
import { camelRow } from '../store/typed-query.js';
import { ISO_UTC_SQL_FORMAT, toIsoUtc } from './brain-dates.js';
import { resolveDecisionRecorder } from './decision-recorder.js';
import { autoRowExclusionClause, memoryEligibilityClause } from './eligibility.js';
import { classifyObservationTypeByKeywords } from './observation-type-decision.js';
import { computeObservationQuality } from './quality-scoring.js';

/** The `brain_decisions` columns `memory decision-get` reports, in either store (T15597). */
export type DecisionGetRow = Pick<
  BrainDecisionRow,
  | 'id'
  | 'decision'
  | 'rationale'
  | 'decidedBy'
  | 'confirmationState'
  | 'contextTaskId'
  | 'createdAt'
  | 'supersedes'
  | 'supersededBy'
  | 'invalidAt'
  | 'recorderSessionId'
  | 'recorderAgentId'
>;

/** SQLite `datetime('now')` shape, the format the project brain writers use. */
const nowSql = (): string => new Date().toISOString().replace('T', ' ').slice(0, 19);

/**
 * Read the owner store via its shared handle. Writes must use a capture frame.
 * @returns Native main-brain connection.
 * @internal
 */
export async function globalNativeDb(): Promise<DatabaseSync> {
  const { getDualScopeNativeDb, openDualScopeDb } = await import('../store/dual-scope-db.js');
  return getDualScopeNativeDb(await openDualScopeDb('global'));
}

/**
 * Save an observation to the main brain (global store).
 * Capture method does not establish authority: new observations use agent
 * confidence and remain unverified.
 *
 * @param params - Observation text and optional capture provenance; supplied source-session,
 *   project, attachment refs and derivation metadata are preserved without establishing authority.
 * @returns The new observation's id, type and creation time, tagged `scope: 'global'`; when the
 *   same text is already in the main brain, that entry's id with `stored: false` (T13949).
 * @example
 * ```ts
 * const { id } = await observeGlobalBrain({ text: 'pnpm 11 reads only pnpm_config_*' });
 * ```
 */
export async function observeGlobalBrain(
  params: Pick<
    ObserveBrainParams,
    | 'text'
    | 'title'
    | 'project'
    | 'sourceSessionId'
    | 'agent'
    | 'attachmentRefs'
    | 'origin'
    | 'provenanceChain'
  > & { type?: string; sourceType?: string },
): Promise<ObserveBrainResult & { scope: 'global' }> {
  const text = params.text.trim();
  // @sync-invariant none:input-shape empty observation text is rejected before any write
  if (!text) throw new Error('Observation text is required');
  const type = params.type ?? classifyObservationTypeByKeywords(text);
  const title = params.title ?? text.slice(0, 120);
  const sourceType = params.sourceType ?? 'manual';
  const sourceConfidence = 'agent';
  const createdAt = nowSql();
  // Random, not clock-based: two devices observing in one millisecond must not
  // collide, and sync never re-mints O- ids.
  const id = `O-${randomBytes(4).toString('hex')}`;
  const duplicateOf = await addGlobalObservation({
    id,
    type,
    title,
    narrative: text,
    contentHash: createHash('sha256').update(text.toLowerCase()).digest('hex').slice(0, 16),
    project: params.project ?? null,
    sourceSessionId: params.sourceSessionId ?? null,
    sourceType,
    agent: params.agent ?? null,
    attachmentsJson: params.attachmentRefs?.length ? JSON.stringify(params.attachmentRefs) : null,
    origin: params.origin ?? null,
    provenanceChain: params.provenanceChain?.length ? JSON.stringify(params.provenanceChain) : null,
    sourceConfidence,
    verified: false,
    qualityScore: computeObservationQuality({
      text,
      title,
      sourceConfidence,
      memoryTier: 'short',
    }),
    createdAt,
  });
  // T13949: the same text already lives in the main brain; report it, write nothing.
  if (duplicateOf !== null) {
    return {
      id: duplicateOf,
      type,
      createdAt,
      scope: 'global',
      stored: false,
      gateAction: 'merged',
      gateReason: 'same content already in the main brain',
    };
  }
  return { id, type, createdAt, scope: 'global' };
}

/**
 * Store a decision in the main brain (global store) with the next `Dnnn` id.
 * A colliding id from another device is re-minted by sync's collision settle.
 * A call that states a confirmation state re-records a current decision with the
 * same text, so a held replacement can be accepted (T15658).
 *
 * @param params - Decision, rationale and optional lifecycle and supersession fields.
 * @param projectRoot - Project whose bound session recorded it (T15597).
 * @returns The decision's id and creation time, tagged `scope: 'global'`.
 * @example
 * ```ts
 * const { id } = await storeGlobalDecision({ decision: 'Use pnpm', rationale: 'workspaces' });
 * ```
 */
export async function storeGlobalDecision(
  params: {
    decision: string;
    rationale: string;
    alternatives?: string[];
    adrPath?: string | null;
    confirmationState?: 'proposed' | 'accepted' | 'superseded';
    decidedBy?: 'owner' | 'council' | 'agent';
    supersedes?: string | null;
    supersededBy?: string | null;
  },
  projectRoot?: string,
): Promise<{ id: string; type: string; decision: string; createdAt: string; scope: 'global' }> {
  const createdAt = nowSql();
  const recorder = await resolveDecisionRecorder(projectRoot);
  const id = await addGlobalDecision(
    {
      type: 'technical',
      decision: params.decision.trim(),
      rationale: params.rationale.trim(),
      confidence: 'medium',
      outcome: 'pending',
      alternativesJson: params.alternatives?.length ? JSON.stringify(params.alternatives) : null,
      adrPath: params.adrPath ?? null,
      confirmationState: params.confirmationState ?? 'proposed',
      decidedBy: params.decidedBy ?? 'agent',
      createdAt,
      recorderSessionId: recorder.sessionId,
      recorderAgentId: recorder.agentId,
    },
    {
      supersedes: params.supersedes ?? undefined,
      supersededBy: params.supersededBy ?? undefined,
    },
    params.confirmationState !== undefined,
  );
  const stored = await getGlobalDecision(id);
  return {
    id,
    type: 'technical',
    decision: stored?.decision ?? params.decision.trim(),
    createdAt: stored?.createdAt ?? createdAt,
    scope: 'global',
  };
}

/**
 * Read one main-brain decision by its exact id (T15597).
 *
 * @param id - Decision id in the global store.
 * @returns The columns `memory decision-get` reports, or null when absent.
 */
export async function getGlobalDecision(id: string): Promise<DecisionGetRow | null> {
  const row = (await globalNativeDb())
    .prepare(
      `SELECT id, decision, rationale, decided_by AS decidedBy,
              confirmation_state AS confirmationState, context_task_id AS contextTaskId,
              created_at AS createdAt, supersedes, superseded_by AS supersededBy,
              invalid_at AS invalidAt,
              recorder_session_id AS recorderSessionId, recorder_agent_id AS recorderAgentId
       FROM main.brain_decisions WHERE id = ?`,
    )
    .get(id) as DecisionGetRow | undefined;
  return row ?? null;
}

/**
 * Search current owner observations and decisions for all literal query terms.
 * Terms may span the title and body. In decision searches, rank formal records
 * before decision observations. Then prefer title phrases and complete
 * title matches before applying the source limit, so recent body-only noise
 * cannot displace a matching rule before the project and owner hits are merged.
 *
 * @param query - Whitespace-separated terms, including literal LIKE wildcards.
 * @param opts - Result limit, table filter and whether to include retired entries.
 * @param snapshot - Read this open store instead of the main brain.
 * @returns Compact hits tagged `scope: 'global'`, newest first within each rank.
 * @task T15268
 */
export async function findGlobalBrain(
  query: string,
  opts: { limit?: number; tables?: readonly string[]; includeHistory?: boolean } = {},
  snapshot?: DatabaseSync,
): Promise<BrainCompactHit[]> {
  const sources = globalSources(opts);
  if (!sources.length) return [];
  const db = snapshot ?? (await globalNativeDb());
  return matchEntries(db, sources, query, opts.limit).map((entry) => ({
    ...entry,
    scope: 'global',
  }));
}

/** What {@link readGlobalWords} reads: the newest entries, and the start of each text. */
const GLOBAL_WORDS_LIMITS = { entries: 2000, characters: 4000 } as const;

/**
 * The words of the main brain's entries that a search with these options may show, each
 * with the number of entries that hold it (T16467). The main brain is searched
 * without an index, so this reads the texts.
 *
 * @param opts - The options of the search; `lessons`: current lessons only.
 * @returns Lower-case words with their entry counts.
 */
export async function readGlobalWords(opts: {
  tables?: readonly string[];
  includeHistory?: boolean;
  lessons?: boolean;
}): Promise<Map<string, number>> {
  const sources = opts.lessons
    ? [
        `SELECT title, narrative AS body, created_at FROM main.brain_observations
         WHERE type = 'lesson' AND invalid_at IS NULL`,
      ]
    : globalSources(opts);
  const words = new Map<string, number>();
  if (!sources.length) return words;
  const rows = (await globalNativeDb())
    .prepare(
      `WITH entries AS (${sources.join(' UNION ALL ')})
       SELECT substr(concat_ws(' ', title, body), 1, ?) AS text FROM entries
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(GLOBAL_WORDS_LIMITS.characters, GLOBAL_WORDS_LIMITS.entries);
  for (const { text } of rows)
    for (const word of new Set(
      String(text)
        .toLowerCase()
        .match(/[\p{L}\p{M}]+/gu),
    ))
      words.set(word, (words.get(word) ?? 0) + 1);
  return words;
}

/** The main-brain entries that a search with these options may show, as SQL. */
function globalSources(opts: { tables?: readonly string[]; includeHistory?: boolean }): string[] {
  const want = (table: string) => !opts.tables || opts.tables.includes(table);
  const sources: string[] = [];
  if (want('observations')) {
    sources.push(`SELECT 'observation' AS kind, id, title, narrative AS body, created_at, NULL AS verified
      FROM main.brain_observations ${opts.includeHistory ? '' : 'WHERE invalid_at IS NULL'}`);
  } else if (want('decisions')) {
    sources.push(decisionObservationSource(opts.includeHistory));
  }
  if (want('decisions')) {
    sources.push(`SELECT 'decision' AS kind, id, decision AS title, rationale AS body, created_at, NULL AS verified
      FROM main.brain_decisions ${
        opts.includeHistory
          ? ''
          : "WHERE invalid_at IS NULL AND superseded_by IS NULL AND confirmation_state != 'superseded'"
      }`);
  }
  return sources;
}

function decisionObservationSource(includeHistory = false): string {
  return `SELECT 'decision-observation' AS kind, id, title, narrative AS body, created_at, verified
    FROM main.brain_observations WHERE type = 'decision'
    ${memoryEligibilityClause('observations', undefined, includeHistory)}
    ${autoRowExclusionClause('observations')}`;
}

/**
 * Find evidence saved by observe --type decision. Apply category and
 * dates before the limit so unrelated observations cannot displace matches.
 * @param db - Project connection bound by the reader.
 * @param params - Query and project filters shared by both decision readers.
 * @returns Observation hits retaining the stored verification flag.
 * @internal
 */
export function findDecisionObservations(
  db: DatabaseSync,
  params: Pick<
    SearchBrainCompactParams,
    | 'query'
    | 'limit'
    | 'includeHistory'
    | 'dateStart'
    | 'dateEnd'
    | 'since'
    | 'peerId'
    | 'includeGlobal'
  >,
): BrainCompactHit[] {
  let source = decisionObservationSource(params.includeHistory);
  const date = `strftime('${ISO_UTC_SQL_FORMAT}', created_at)`;
  const bounds: Record<string, string> = {};
  if (params.peerId) {
    source +=
      params.includeGlobal === false
        ? ' AND peer_id = $peer'
        : " AND (peer_id = $peer OR peer_id = 'global')";
    bounds.$peer = params.peerId;
  }
  if (params.since) {
    source += ` AND ${date} >= $since`;
    bounds.$since = toIsoUtc(params.since);
  }
  if (params.dateStart) {
    source += ` AND ${date} >= $start`;
    bounds.$start = toIsoUtc(params.dateStart);
  }
  if (params.dateEnd) {
    source += ` AND ${date} <= $end`;
    bounds.$end = toIsoUtc(params.dateEnd);
  }
  return matchEntries(db, [source], params.query, params.limit, bounds);
}

function matchEntries(
  db: DatabaseSync,
  sources: string[],
  query: string,
  limit = 10,
  bounds: Record<string, string> = {},
): BrainCompactHit[] {
  const literal = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  // Screen on the longest term first. Bind the rest as one array rather than
  // growing SQL expression depth and the parameter count with the prompt.
  const words = query.trim().split(/\s+/);
  const [first, ...rest] = [...new Set(words)].sort((a, b) => b.length - a.length);
  const rows = db
    .prepare(`
    WITH entries AS (${sources.join(' UNION ALL ')}),
         terms AS (SELECT value AS pattern FROM json_each($rest))
    SELECT kind, id, title, created_at, verified FROM entries
    WHERE (title LIKE $first ESCAPE '\\' OR body LIKE $first ESCAPE '\\')
      AND NOT EXISTS (
        SELECT 1 FROM terms WHERE coalesce(title, '') NOT LIKE pattern ESCAPE '\\'
          AND coalesce(body, '') NOT LIKE pattern ESCAPE '\\'
      )
    ORDER BY (kind = 'decision-observation') ASC,
      (title LIKE $phrase ESCAPE '\\') DESC,
      (title LIKE $first ESCAPE '\\' AND NOT EXISTS (
        SELECT 1 FROM terms WHERE title NOT LIKE pattern ESCAPE '\\'
      )) DESC, created_at DESC, id DESC
    LIMIT $limit`)
    .all({
      $first: literal(first ?? ''),
      $rest: JSON.stringify(rest.map(literal)),
      $phrase: literal(words.join(' ')),
      $limit: limit,
      ...bounds,
    });
  return rows.map((row) => ({
    id: String(row.id),
    type: row.kind === 'decision' ? 'decision' : 'observation',
    title: String(row.title ?? ''),
    date:
      row.kind === 'decision-observation'
        ? toIsoUtc(String(row.created_at))
        : String(row.created_at),
    _next: memoryFindHitNext(String(row.id)),
    ...(row.kind === 'decision-observation'
      ? { observationType: 'decision', verified: row.verified === 1 }
      : {}),
  }));
}

/**
 * The main brain's accepted, current decisions, newest first (briefing guidance).
 *
 * @param limit - Maximum decisions returned.
 * @returns Compact hits tagged `scope: 'global'`.
 */
export async function listAcceptedGlobalDecisions(limit: number): Promise<BrainCompactHit[]> {
  const db = await globalNativeDb();
  const rows = db
    .prepare(
      `SELECT id, decision, created_at FROM main.brain_decisions
       WHERE confirmation_state = 'accepted' AND invalid_at IS NULL AND superseded_by IS NULL
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(limit) as Array<{ id: string; decision: string; created_at: string }>;
  return rows.map((r) => hit(r.id, 'decision', r.decision, r.created_at));
}

/**
 * Identify IDs that can resolve in the owner store, including when it is offline.
 *
 * @param id - Requested memory identifier.
 * @returns The owner entry type, or null for a project-only or unsupported ID.
 */
export function globalEntryType(id: string): 'observation' | 'decision' | null {
  return id.startsWith('O-') ? 'observation' : id.startsWith('D') ? 'decision' : null;
}

/**
 * Fetch full main-brain rows by id (observations and decisions).
 *
 * @param ids - Entry ids; ids that are neither `O-…` nor `D…` are skipped.
 * @param snapshot - Read this open store instead of the main brain.
 * @returns The rows found, tagged `scope: 'global'`.
 */
export async function fetchGlobalBrain(
  ids: readonly string[],
  snapshot?: DatabaseSync,
): Promise<FetchedBrainEntry[]> {
  if (!ids.some(globalEntryType)) return [];
  const db = snapshot ?? (await globalNativeDb());
  const out: FetchedBrainEntry[] = [];
  for (const id of ids) {
    const type = globalEntryType(id);
    if (!type) continue;
    const table = type === 'observation' ? 'brain_observations' : 'brain_decisions';
    const row = db.prepare(`SELECT * FROM main.${table} WHERE id = ?`).get(id);
    if (row) out.push({ id, type, data: camelRow(row), scope: 'global' });
  }
  return out;
}

function hit(
  id: string,
  type: BrainCompactHit['type'],
  title: string,
  date: string,
): BrainCompactHit {
  return { id, type, title, date, scope: 'global', _next: { fetch: `cleo memory fetch ${id}` } };
}
