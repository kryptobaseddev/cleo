/**
 * Data accessor for brain.db — CRUD operations for decisions, patterns,
 * learnings, and memory links.
 *
 * Wraps drizzle ORM queries over the brain.db singleton. All methods are
 * async (sqlite-proxy) and return typed rows from memory-schema.ts.
 *
 * @epic T5149
 * @task T5128
 */

import type { DatabaseSync } from 'node:sqlite';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { OperationExecutionContext } from '@cleocode/contracts/jobs';
import type { ObservationLinkChange } from '@cleocode/contracts/knowledge-health';
import type { SQL } from 'drizzle-orm';
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { CleoError } from '../errors.js';
import { type AutoRowRuleId, autoRowGuard } from '../memory/auto-row-rules.js';
import {
  linkEdgeTypeSql,
  linkStandsSql,
  MEMORY_LINK_EDGE_PROVENANCE,
} from '../memory/edge-types.js';
import { memoryEligibilityClause } from '../memory/eligibility.js';
import { assertOperationWriteFence } from './background-jobs.js';
import { getBrainDb, getBrainNativeDb } from './memory-sqlite.js';
// TWIN COLLAPSE (T12535, slice 1): the sticky→tag junction reads and writes the
// prefixed `brain_sticky_tags`, not the bare `sticky_tags` twin that
// `memory-schema.ts` still declares for the legacy drizzle-brain lineage. The
// two tables are physically identical (columns, PK, FK to `brain_sticky_notes`,
// tag index); `store/twin-collapse.ts` carries the bare rows (and the tag
// removals an older build makes) into the twin at every open, before any read.
import { brainStickyTags } from './schema/cleo-shared/brain.js';
import { jsonbText } from './schema/jsonb.js';
import type {
  BrainAttentionRow,
  BrainConsolidationEventRow,
  BrainDecisionRow,
  BrainLearningRow,
  BrainMemoryLinkRow,
  BrainModulatorInsert,
  BrainModulatorRow,
  BrainObservationRow,
  BrainPageEdgeRow,
  BrainPageNodeRow,
  BrainPatternRow,
  BrainStickyNoteRow,
  BrainWeightHistoryInsert,
  BrainWeightHistoryRow,
  NewBrainAttentionRow,
  NewBrainDecisionRow,
  NewBrainLearningRow,
  NewBrainMemoryLinkRow,
  NewBrainObservationRow,
  NewBrainPageEdgeRow,
  NewBrainPageNodeRow,
  NewBrainPatternRow,
  NewBrainStickyNoteRow,
} from './schema/memory-schema.js';
import * as brainSchema from './schema/memory-schema.js';
import { assertTwinCollapseWritable } from './twin-collapse.js';

/**
 * Upsert computed embeddings into `brain_embeddings` on the given handle,
 * tagged with the model that produced them (T13740).
 *
 * Lives with the brain accessor because it is a raw write on a brain table
 * (gate 28). Callers must be the brain single-writer chokepoint: the `embed` write op's
 * handler (`brain-writer-handlers.ts`, worker or inline under the lease and
 * mutex) and the host's write-time embed, which runs inside the writer.
 *
 * @param nativeDb - The writer's brain handle.
 * @param model - `EmbeddingProvider.model` of the provider that computed the vectors.
 * @param rows - Memory row ids and their vectors.
 * @returns Rows written.
 * @task T13218
 * @task T13740
 */
export function upsertEmbeddingRowsNative(
  nativeDb: DatabaseSync,
  model: string,
  rows: ReadonlyArray<{ id: string; vector: Float32Array }>,
): number {
  // vec0 rejects both UPSERT and REPLACE on its primary key, so a re-embed
  // (model change, edited row) deletes the old vector first.
  const del = nativeDb.prepare('DELETE FROM brain_embeddings WHERE id = ?');
  const ins = nativeDb.prepare(
    'INSERT INTO brain_embeddings (id, embedding, model) VALUES (?, ?, ?)',
  );
  // One transaction per batch: a failure leaves no row deleted but not re-inserted.
  nativeDb.prepare('SAVEPOINT embed_upsert').run();
  let written = 0;
  try {
    for (const row of rows) {
      del.run(row.id);
      ins.run(
        row.id,
        Buffer.from(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength),
        model,
      );
      written++;
    }
    nativeDb.prepare('RELEASE embed_upsert').run();
  } catch (err) {
    nativeDb.prepare('ROLLBACK TO embed_upsert').run();
    nativeDb.prepare('RELEASE embed_upsert').run();
    throw err;
  }
  return written;
}

/** One retired observation and the row that replaces it (T13061). */
export interface ObservationSupersedeLink {
  /** The retired observation; its content is never changed. */
  id: string;
  /** The survivor (dedup) or summary (consolidation) it now points at. */
  survivorId: string;
}

/** The columns a supersede changes on one observation, as they were before it (T13061). */
export interface ObservationSupersedeImage {
  /** Observation id. */
  id: string;
  /** `superseded_by` before the run. */
  supersededBy: string | null;
  /** `invalid_at` before the run. */
  invalidAt: string | null;
  /** `citation_count` before the run. */
  citationCount: number;
  /** `updated_at` before the run. */
  updatedAt: string | null;
}

/** Native row shape of {@link ObservationSupersedeImage}. */
type SupersedeImageRow = {
  id: string;
  superseded_by: string | null;
  invalid_at: string | null;
  citation_count: number;
  updated_at: string | null;
};

/**
 * Read the supersede-relevant columns of listed observations (T13061).
 *
 * @param nativeDb - The project brain handle.
 * @param ids - Observation ids; missing ids are left out.
 * @returns One image per existing row.
 * @example
 * ```ts
 * const before = readObservationSupersedeImages(nativeDb, ['O-1', 'O-2']);
 * ```
 */
export function readObservationSupersedeImages(
  nativeDb: DatabaseSync,
  ids: readonly string[],
): ObservationSupersedeImage[] {
  const read = nativeDb.prepare(
    'SELECT id, superseded_by, invalid_at, citation_count, updated_at FROM main.brain_observations WHERE id = ?',
  );
  const images: ObservationSupersedeImage[] = [];
  for (const id of new Set(ids)) {
    const row = read.get(id) as SupersedeImageRow | undefined;
    if (!row) continue;
    images.push({
      id: row.id,
      supersededBy: row.superseded_by,
      invalidAt: row.invalid_at,
      citationCount: row.citation_count,
      updatedAt: row.updated_at,
    });
  }
  return images;
}

/** Run `body` inside a savepoint: all of it commits, or none of it. */
function inSavepoint<T>(nativeDb: DatabaseSync, name: string, body: () => T): T {
  nativeDb.prepare(`SAVEPOINT ${name}`).run();
  try {
    const result = body();
    nativeDb.prepare(`RELEASE ${name}`).run();
    return result;
  } catch (err) {
    nativeDb.prepare(`ROLLBACK TO ${name}`).run();
    nativeDb.prepare(`RELEASE ${name}`).run();
    throw err;
  }
}

/** Memory type, its table, and the column that labels its graph node. */
const LINKABLE_MEMORY = [
  ['decision', 'decisions', 'decision'],
  ['pattern', 'patterns', 'pattern'],
  ['learning', 'learnings', 'insight'],
  ['observation', 'observations', 'title'],
] as const;

/**
 * The nodes and edge memory links stand for, as selects per memory type
 * (T16478). This is the only place that turns `brain_memory_links` into graph
 * rows. A link whose entry is missing or withdrawn, or whose task is missing,
 * stands for none.
 *
 * @param only - Condition on the link `l` that narrows which links count.
 */
function linkGraphSelects([type, table, label]: (typeof LINKABLE_MEMORY)[number], only: string) {
  const from = `FROM main.brain_memory_links AS l
      JOIN main.brain_${table} AS e ON e.id = l.memory_id
      JOIN main.tasks_tasks AS t ON t.id = l.task_id
      WHERE l.memory_type = '${type}'${memoryEligibilityClause(table, 'e')} AND ${only}`;
  const node = (id: string, nodeType: string, text: string, quality: string) =>
    `SELECT ${id} AS id, '${nodeType}' AS node_type, substr(${text}, 1, 200) AS label,
        ${quality} AS quality_score, NULL AS content_hash, l.created_at AS last_activity_at,
        NULL AS metadata_json, l.created_at AS created_at, l.created_at AS updated_at ${from}`;
  return {
    nodes: [
      node(`'${type}:' || e.id`, type, `e.${label}`, 'COALESCE(e.quality_score, 0.5)'),
      node("'task:' || t.id", 'task', "t.id || ': ' || t.title", '0.7'),
    ],
    edge: `SELECT '${type}:' || e.id AS from_id, 'task:' || t.id AS to_id,
        ${linkEdgeTypeSql('l.link_type')} AS edge_type, 1.0 AS weight,
        '${MEMORY_LINK_EDGE_PROVENANCE}' AS provenance, l.created_at AS created_at ${from}`,
  };
}

/**
 * Write the `<memory> -> task` graph edge of one memory link, with the two
 * nodes when absent (T16478). An existing edge is kept.
 *
 * @param nativeDb - The project store; the caller owns the transaction.
 * @param link - The link to write.
 * @example
 * ```ts
 * writeMemoryLinkEdge(db, { memoryType: 'decision', memoryId: 'D001', taskId: 'T1', linkType: 'applies_to' });
 * ```
 */
export function writeMemoryLinkEdge(
  nativeDb: DatabaseSync,
  link: { memoryType: string; memoryId: string; taskId: string; linkType: string },
): void {
  const memory = LINKABLE_MEMORY.find(([type]) => type === link.memoryType);
  if (!memory) return;
  const { nodes, edge } = linkGraphSelects(
    memory,
    'l.memory_id = ? AND l.task_id = ? AND l.link_type = ?',
  );
  const key = [link.memoryId, link.taskId, link.linkType];
  for (const node of nodes) {
    nativeDb
      .prepare(
        `INSERT INTO main.brain_page_nodes (id, node_type, label, quality_score, content_hash,
           last_activity_at, metadata_json, created_at, updated_at)
         ${node} ON CONFLICT DO NOTHING`,
      )
      .run(...key);
  }
  nativeDb
    .prepare(
      `INSERT INTO main.brain_page_edges (from_id, to_id, edge_type, weight, provenance, created_at)
       ${edge} ON CONFLICT DO NOTHING`,
    )
    .run(...key);
}

/**
 * Two CTEs that show the memory links without a stored edge, such as those an
 * older release wrote, from their own rows (T16478): `link_edges` (`from_id`,
 * `to_id`, `edge_type`, `weight`) and `link_nodes`, the nodes they need that
 * are not stored. Graph readers add them to the stored tables; nothing is
 * written.
 *
 * Left out: a link to a decision number that two devices gave out, written
 * before the other decision got a new one, unless the device that made the
 * decision which kept the number wrote it. Such a link can mean the other one.
 * The device that wrote it puts it right at its next sync
 * (`repointEarlierLinksNative`).
 *
 * @param db - The store to read; without one the two CTEs have no row and read no table.
 * @returns SQL for a `WITH` list, with no bind parameters.
 * @example
 * ```ts
 * db.prepare(`WITH ${edgelessLinksSql(db)} SELECT * FROM link_edges WHERE from_id = ?`);
 * ```
 */
export function edgelessLinksSql(db?: DatabaseSync): string {
  if (!db) {
    return `link_edges(from_id, to_id, edge_type, weight) AS (SELECT NULL, NULL, NULL, NULL WHERE 0),
    link_nodes(id, node_type, label, quality_score, content_hash, last_activity_at, metadata_json,
      created_at, updated_at) AS (SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL WHERE 0)`;
  }
  const synced = db.prepare("SELECT 1 FROM main.sqlite_master WHERE name = '_sync_row_meta'").get();
  const written = (table: string, alias: string) =>
    `(SELECT coalesce(json_extract(m.fhlc, '$.created_at'), m.hlc) FROM main._sync_row_meta m
       WHERE m.tbl = '${table}' AND m.uid = ${alias}.uid)`;
  const mayMeanAnother = ` AND NOT EXISTS (SELECT 1 FROM main.tasks_display_id_aliases AS given
         WHERE given.entity_table = 'brain_decisions' AND given.display_id = l.memory_id
           AND given.reason = 'collision-remint'
           AND ${written('brain_memory_links', 'l')} < ${written('tasks_display_id_aliases', 'given')}
           AND substr(${written('brain_memory_links', 'l')}, 22)
             IS NOT substr(${written('brain_decisions', 'e')}, 22))`;
  const selects = LINKABLE_MEMORY.map((memory) =>
    linkGraphSelects(
      memory,
      `NOT EXISTS (SELECT 1 FROM main.brain_page_edges AS stored
         WHERE stored.from_id = l.memory_type || ':' || l.memory_id
           AND stored.to_id = 'task:' || l.task_id
           AND stored.edge_type = ${linkEdgeTypeSql('l.link_type')})${synced && memory[0] === 'decision' ? mayMeanAnother : ''}`,
    ),
  );
  return `link_edges AS MATERIALIZED (
      SELECT DISTINCT from_id, to_id, edge_type, weight
      FROM (${selects.map((s) => s.edge).join(' UNION ALL ')})
    ),
    link_nodes AS MATERIALIZED (
      SELECT id, node_type, label, quality_score, content_hash, last_activity_at, metadata_json,
             MIN(created_at) AS created_at, updated_at
      FROM (${selects.flatMap((s) => s.nodes).join(' UNION ALL ')})
      WHERE id NOT IN (SELECT id FROM main.brain_page_nodes)
      GROUP BY id
    )`;
}

/**
 * Supersede observations in one transaction (T13061): each retired row gains
 * `superseded_by` and `invalid_at`, and its citations move to the survivor.
 * Content columns are never written.
 *
 * A link applies only while both rows are current (no `superseded_by`, no
 * `invalid_at`), so citations move exactly once: a repeated call is a no-op.
 *
 * @param nativeDb - The project brain handle.
 * @param links - Retired rows and their survivors, applied in order.
 * @param at - Timestamp written to `invalid_at` and `updated_at`; rollback matches on it.
 * @returns The links that applied.
 * @example
 * ```ts
 * supersedeObservationsNative(nativeDb, [{ id: 'O-dup', survivorId: 'O-keep' }], at);
 * ```
 */
export function supersedeObservationsNative(
  nativeDb: DatabaseSync,
  links: readonly ObservationSupersedeLink[],
  at: string,
): ObservationSupersedeLink[] {
  const current = nativeDb.prepare(
    'SELECT citation_count FROM main.brain_observations WHERE id = ? AND superseded_by IS NULL AND invalid_at IS NULL',
  );
  const write = nativeDb.prepare(
    'UPDATE main.brain_observations SET superseded_by = ?, invalid_at = ?, citation_count = ?, updated_at = ? WHERE id = ?',
  );
  return inSavepoint(nativeDb, 'observation_supersede', () => {
    const applied: ObservationSupersedeLink[] = [];
    for (const link of links) {
      if (link.id === link.survivorId) continue;
      const retired = current.get(link.id) as { citation_count: number } | undefined;
      const survivor = current.get(link.survivorId) as { citation_count: number } | undefined;
      if (!retired || !survivor) continue;
      write.run(null, null, survivor.citation_count + retired.citation_count, at, link.survivorId);
      write.run(link.survivorId, at, 0, at, link.id);
      applied.push(link);
    }
    return applied;
  });
}

/**
 * Reverse a supersede run (T13061): restore each retired row's pre-run image,
 * take its moved citations back from the survivor, and delete the rows the run
 * created (consolidation summaries). One transaction.
 *
 * A retired row is restored only while it still carries the run's pointer and
 * timestamp, so a repeated rollback changes nothing and a later invalidation
 * is never undone. A survivor keeps citations it gained after the run.
 *
 * @param nativeDb - The project brain handle.
 * @param links - The links the run applied.
 * @param before - Pre-run images of the retired rows and survivors.
 * @param created - Rows the run inserted.
 * @param at - The run's timestamp.
 * @returns Rows restored and rows deleted.
 * @example
 * ```ts
 * restoreObservationSupersedesNative(nativeDb, receipt.applied, receipt.before, receipt.created, receipt.supersededAt);
 * ```
 */
export function restoreObservationSupersedesNative(
  nativeDb: DatabaseSync,
  links: readonly ObservationSupersedeLink[],
  before: readonly ObservationSupersedeImage[],
  created: readonly string[],
  at: string,
): { restored: number; deleted: number } {
  const images = new Map(before.map((image) => [image.id, image]));
  const read = nativeDb.prepare(
    'SELECT id, superseded_by, invalid_at, citation_count, updated_at FROM main.brain_observations WHERE id = ?',
  );
  const write = nativeDb.prepare(
    'UPDATE main.brain_observations SET superseded_by = ?, invalid_at = ?, citation_count = ?, updated_at = ? WHERE id = ?',
  );
  const remove = nativeDb.prepare('DELETE FROM main.brain_observations WHERE id = ?');
  return inSavepoint(nativeDb, 'observation_supersede_restore', () => {
    let restored = 0;
    for (const link of [...links].reverse()) {
      const image = images.get(link.id);
      const row = read.get(link.id) as SupersedeImageRow | undefined;
      if (!image || !row || row.superseded_by !== link.survivorId || row.invalid_at !== at) {
        continue;
      }
      write.run(image.supersededBy, image.invalidAt, image.citationCount, image.updatedAt, link.id);
      restored++;
      const survivor = read.get(link.survivorId) as SupersedeImageRow | undefined;
      if (!survivor) continue;
      const survivorImage = images.get(link.survivorId);
      write.run(
        survivor.superseded_by,
        survivor.invalid_at,
        Math.max(0, survivor.citation_count - image.citationCount),
        survivor.updated_at === at && survivorImage ? survivorImage.updatedAt : survivor.updated_at,
        link.survivorId,
      );
    }
    let deleted = 0;
    for (const id of created) deleted += Number(remove.run(id).changes);
    return { restored, deleted };
  });
}

/**
 * Write the successor and end date of listed observations, each only while the row still
 * holds the `before` values (T16390). No other column is written.
 *
 * @param nativeDb - The store's handle, inside the caller's transaction.
 * @param changes - The columns of each row before and after.
 * @returns Ids of the rows that changed.
 * @example
 * ```ts
 * const changed = writeObservationLinksNative(db, plan.changes);
 * ```
 */
export function writeObservationLinksNative(
  nativeDb: DatabaseSync,
  changes: readonly ObservationLinkChange[],
): string[] {
  const write = nativeDb.prepare(
    `UPDATE main.brain_observations SET superseded_by = ?, invalid_at = ?
     WHERE id = ? AND superseded_by IS ? AND invalid_at IS ?`,
  );
  return changes
    .filter(
      ({ id, before, after }) =>
        write.run(after.supersededBy, after.invalidAt, id, before.supersededBy, before.invalidAt)
          .changes > 0,
    )
    .map(({ id }) => id);
}

/** The supersession links one `decision-store` call asks for (T15658). */
export interface DecisionLinks {
  /** Decision the stored one replaces. */
  supersedes?: string;
  /** Decision that replaces the stored one. */
  supersededBy?: string;
}

/** The supersession columns of one decision. */
type DecisionLinkRow = {
  id: string;
  confirmation_state: string;
  supersedes: string | null;
  superseded_by: string | null;
  invalid_at: string | null;
};

const isCurrentDecision = (row: DecisionLinkRow): boolean =>
  !row.superseded_by && !row.invalid_at && row.confirmation_state !== 'superseded';

/**
 * Read a decision a supersede names, refusing an id the store does not hold (T15658).
 *
 * @param nativeDb - The store's handle, project or global: ids are numbered per store.
 * @param id - Decision id.
 * @returns The row's supersession columns.
 * @throws CleoError `E_NOT_FOUND` when the store has no such decision.
 */
export function requireDecisionNative(nativeDb: DatabaseSync, id: string): DecisionLinkRow {
  const row = nativeDb
    .prepare(
      'SELECT id, confirmation_state, supersedes, superseded_by, invalid_at FROM main.brain_decisions WHERE id = ?',
    )
    .get(id) as DecisionLinkRow | undefined;
  if (row) return row;
  // @sync-invariant none:input-shape an unknown decision id is refused before any write
  throw new CleoError(ExitCode.NOT_FOUND, `Decision not found in this store: ${id}`, {
    codeName: 'E_NOT_FOUND',
    fix: 'cleo memory decision-find "<words of the decision>" (project and global decisions are numbered separately: --scope picks the store)',
  });
}

/** The refusal for a decision that is already retired, naming the current one that replaced it. */
function retiredDecisionError(nativeDb: DatabaseSync, row: DecisionLinkRow): CleoError {
  const seen = new Set([row.id]);
  let head = row;
  while (head.superseded_by && !seen.has(head.superseded_by)) {
    head = requireDecisionNative(nativeDb, head.superseded_by);
    seen.add(head.id);
  }
  const current = isCurrentDecision(head) ? head.id : null;
  // @sync-invariant supersession.graph
  return new CleoError(
    ExitCode.VERSION_CONFLICT,
    current ? `${row.id} was already replaced by ${current}` : `${row.id} is already retired`,
    {
      codeName: 'E_DECISION_RETIRED',
      fix: current
        ? `Read it with cleo memory decision-get ${current}, then name ${current} instead of ${row.id}`
        : `Store the decision without naming ${row.id}`,
    },
  );
}

/**
 * Replace one decision by another (T15658). Both must be current, which also
 * keeps chains acyclic. An accepted decision is retired only by an accepted
 * one: until then the successor's `supersedes` records the held replacement.
 */
function replaceDecision(
  nativeDb: DatabaseSync,
  oldId: string,
  newId: string,
  at: string,
): 'applied' | 'held' {
  if (oldId === newId) {
    // @sync-invariant supersession.graph
    throw new CleoError(ExitCode.VALIDATION_ERROR, `Decision ${oldId} cannot supersede itself`, {
      codeName: 'E_SELF_SUPERSEDE',
      fix: `To replace ${oldId}, store different --decision text; to re-record it, omit --supersedes and --superseded-by`,
    });
  }
  const old = requireDecisionNative(nativeDb, oldId);
  if (old.superseded_by === newId) return 'applied';
  const successor = requireDecisionNative(nativeDb, newId);
  for (const row of [old, successor]) {
    // @sync-invariant supersession.graph
    if (!isCurrentDecision(row)) throw retiredDecisionError(nativeDb, row);
  }
  if (old.confirmation_state === 'accepted' && successor.confirmation_state !== 'accepted') {
    return 'held';
  }
  nativeDb
    .prepare(
      'UPDATE main.brain_decisions SET superseded_by = ?, invalid_at = ?, updated_at = ? WHERE id = ?',
    )
    .run(newId, at, at, oldId);
  return 'applied';
}

/**
 * Apply a stored decision's supersession links (T15658). Run it inside the
 * transaction that wrote the row, so a refusal stores nothing.
 *
 * `supersedes` retires the target, or holds the replacement while the target
 * is accepted and this decision is not. With no `supersedes`, an accepted
 * decision settles the replacement it held.
 *
 * @param nativeDb - The store's handle, project or global.
 * @param id - The decision just inserted or re-recorded.
 * @param links - The links the call asked for.
 * @param at - Timestamp written to retired rows.
 * @throws CleoError `E_NOT_FOUND`, `E_SELF_SUPERSEDE`, `E_DECISION_RETIRED` or `E_SUPERSEDE_UNACCEPTED`.
 */
export function linkDecisionNative(
  nativeDb: DatabaseSync,
  id: string,
  links: DecisionLinks,
  at: string,
): void {
  const point = nativeDb.prepare('UPDATE main.brain_decisions SET supersedes = ? WHERE id = ?');
  const row = requireDecisionNative(nativeDb, id);
  if (links.supersedes) {
    replaceDecision(nativeDb, links.supersedes, id, at);
    point.run(links.supersedes, id);
  } else if (row.supersedes && row.confirmation_state === 'accepted') {
    const target = requireDecisionNative(nativeDb, row.supersedes);
    // A target swept with no successor left nothing to retire.
    if (target.superseded_by || isCurrentDecision(target)) {
      replaceDecision(nativeDb, target.id, id, at);
    }
  }
  if (links.supersededBy) {
    if (replaceDecision(nativeDb, id, links.supersededBy, at) === 'held') {
      // @sync-invariant supersession.graph
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `${links.supersededBy} is not accepted, so it cannot retire an accepted decision`,
        {
          codeName: 'E_SUPERSEDE_UNACCEPTED',
          fix: `Accept ${links.supersededBy} first: store its decision text again with --confirmation-state accepted`,
        },
      );
    }
    if (!requireDecisionNative(nativeDb, links.supersededBy).supersedes) {
      point.run(id, links.supersededBy);
    }
  }
}

/**
 * Refuse to withdraw the acceptance of a decision that retired an accepted one:
 * neither would be served (T15658).
 *
 * @param nativeDb - The store's handle, project or global.
 * @param id - The accepted decision being re-recorded as not accepted.
 * @throws CleoError `E_SUPERSEDE_UNACCEPTED` when it replaced an accepted decision.
 */
export function assertDecisionDemotable(nativeDb: DatabaseSync, id: string): void {
  const replaced = nativeDb
    .prepare(
      "SELECT id FROM main.brain_decisions WHERE superseded_by = ? AND confirmation_state = 'accepted' LIMIT 1",
    )
    .get(id);
  if (!replaced) return;
  // @sync-invariant supersession.graph
  throw new CleoError(
    ExitCode.VALIDATION_ERROR,
    `${id} replaced the accepted ${replaced.id}, so it must stay accepted`,
    {
      codeName: 'E_SUPERSEDE_UNACCEPTED',
      fix: `Store the corrected decision as accepted with --supersedes ${id}`,
    },
  );
}

/** Synchronous work that must commit with a decision write, on the same connection (T15658). */
export interface DecisionWriteStep {
  /** The project brain handle the accessor writes through. */
  nativeDb: DatabaseSync;
  /** Runs after the row is written; a throw rolls the write back. */
  run: (id: string) => void;
}

/** One decision row's supersede-link correction (T15660). */
export interface DecisionSupersedeLinkRepair {
  /** Decision row to correct. */
  decisionId: string;
  /** Clear `superseded_by`, which makes the decision current again. */
  clearSupersededBy: boolean;
  /** New `supersedes` value; omit to leave the column alone. */
  supersedes?: string | null;
}

/** Captured decision supersede fields for exact rollback restoration (T15660). */
export interface DecisionSupersedeSnapshot {
  /** Decision identifier. */
  id: string;
  /** Previous `invalid_at` timestamp. */
  invalid_at: string | null;
  /** Previous `superseded_by` pointer. */
  superseded_by: string | null;
  /** Previous `supersedes` pointer. */
  supersedes: string | null;
  /** Previous `confirmation_state` value. */
  confirmation_state: string;
  /** Previous `outcome`; absent when the repair did not write it. */
  outcome?: string | null;
}

/**
 * Correct decision supersede links inside one savepoint without modifying
 * decision text, rationale, or `updated_at` (T15660).
 *
 * Clearing `superseded_by` also clears `invalid_at` and undoes the markers a
 * supersede wrote: `outcome` returns from `'superseded'` to the `'pending'`
 * default, and a `'superseded'` confirmation state returns to `'proposed'`,
 * since the store cannot prove an earlier acceptance.
 *
 * @param nativeDb - Project database handle holding `main.brain_decisions`.
 * @param repairs - Validated link corrections, at most one per decision.
 * @example
 * ```ts
 * repairDecisionSupersedeLinksNative(nativeDb, [{ decisionId: 'D11208', clearSupersededBy: true }]);
 * ```
 */
export function repairDecisionSupersedeLinksNative(
  nativeDb: DatabaseSync,
  repairs: readonly DecisionSupersedeLinkRepair[],
): void {
  const clear = nativeDb.prepare(
    `UPDATE main.brain_decisions
     SET superseded_by = NULL,
         invalid_at = NULL,
         outcome = CASE WHEN outcome = 'superseded' THEN 'pending' ELSE outcome END,
         confirmation_state = CASE WHEN confirmation_state = 'superseded' THEN 'proposed' ELSE confirmation_state END
     WHERE id = ?`,
  );
  const point = nativeDb.prepare('UPDATE main.brain_decisions SET supersedes = ? WHERE id = ?');
  inSavepoint(nativeDb, 'decision_supersede_link_repair', () => {
    for (const repair of repairs) {
      if (repair.clearSupersededBy) clear.run(repair.decisionId);
      if (repair.supersedes !== undefined) point.run(repair.supersedes, repair.decisionId);
    }
  });
}

/**
 * Restore captured decision supersede columns inside one savepoint (T15660).
 *
 * `outcome` is put back only where the repair changed it and nothing has
 * recorded a real outcome since.
 *
 * @param nativeDb - Project database handle holding `main.brain_decisions`.
 * @param snapshots - Prior decision column images captured before mutation.
 * @example
 * ```ts
 * restoreDecisionSupersedeSnapshotsNative(nativeDb, snapshots);
 * ```
 */
export function restoreDecisionSupersedeSnapshotsNative(
  nativeDb: DatabaseSync,
  snapshots: readonly DecisionSupersedeSnapshot[],
): void {
  const restore = nativeDb.prepare(
    `UPDATE main.brain_decisions
     SET invalid_at = ?, superseded_by = ?, supersedes = ?, confirmation_state = ?,
         outcome = CASE WHEN ? = 'superseded' AND outcome = 'pending' THEN 'superseded' ELSE outcome END
     WHERE id = ?`,
  );
  inSavepoint(nativeDb, 'decision_supersede_restore', () => {
    for (const row of snapshots) {
      restore.run(
        row.invalid_at,
        row.superseded_by,
        row.supersedes,
        row.confirmation_state,
        row.outcome ?? null,
        row.id,
      );
    }
  });
}

/** Tables the contradiction detector penalises (T13060). */
export const CONTRADICTION_PENALTY_TABLES = [
  'brain_observations',
  'brain_learnings',
  'brain_patterns',
  'brain_decisions',
] as const;

/** A table the contradiction detector penalises (T13060). */
export type ContradictionPenaltyTable = (typeof CONTRADICTION_PENALTY_TABLES)[number];

/** Provenance of the `contradicts` edges that record a penalised pair (T13060). */
export const CONTRADICTION_EDGE_PROVENANCE = 'consolidation:contradiction';

/**
 * Provenance a rollback gives a penalised pair's edges (T13060): the pair stays
 * recorded, so it is never penalised again, and the edges weigh 0.
 */
export const CONTRADICTION_EDGE_REVERSED_PROVENANCE = 'consolidation:contradiction:reversed';

/**
 * Provenance of the `contradicts` edge that leaves the entry a penalty lowered
 * (T13059). Its twin edge back carries {@link CONTRADICTION_EDGE_PROVENANCE}.
 * The derived quality score counts these edges, so a recompute keeps the
 * penalty; a rollback marks both edges reversed, which drops it.
 */
export const CONTRADICTION_EDGE_PENALISED_PROVENANCE = 'consolidation:contradiction:penalised';

/**
 * One contradiction penalty (T13060): the pair, the entry whose quality was
 * lowered, and its quality before and after. The pair's two `contradicts`
 * edges are the durable record that the penalty applied, so a pair is
 * penalised once.
 */
export interface ContradictionPenalty {
  /** Table both entries live in. */
  table: ContradictionPenaltyTable;
  /** First entry of the pair. */
  entryAId: string;
  /** Second entry of the pair. */
  entryBId: string;
  /** The entry whose quality was lowered (the lower-quality one). */
  contradictedId: string;
  /** Graph node id of entry A. */
  nodeA: string;
  /** Graph node id of entry B. */
  nodeB: string;
  /** `quality_score` before the penalty (null = unset, read as 0.5). */
  qualityBefore: number | null;
  /** `quality_score` after the penalty. */
  qualityAfter: number;
  /** `updated_at` before the penalty. */
  updatedAtBefore: string | null;
}

/**
 * Whether a pair already carries a detector `contradicts` edge in either
 * direction, i.e. its penalty was applied by an earlier run (T13060).
 *
 * @param nativeDb - The project brain handle.
 * @param nodeA - Graph node id of one entry.
 * @param nodeB - Graph node id of the other entry.
 * @returns True when the pair is already recorded.
 * @example
 * ```ts
 * if (!hasContradictionEdgeNative(nativeDb, 'observation:O-1', 'observation:O-2')) { … }
 * ```
 */
export function hasContradictionEdgeNative(
  nativeDb: DatabaseSync,
  nodeA: string,
  nodeB: string,
): boolean {
  const row = nativeDb
    .prepare(
      `SELECT 1 AS hit FROM main.brain_page_edges
       WHERE edge_type = 'contradicts' AND provenance IN (?, ?, ?)
         AND ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?))
       LIMIT 1`,
    )
    .get(
      CONTRADICTION_EDGE_PROVENANCE,
      CONTRADICTION_EDGE_PENALISED_PROVENANCE,
      CONTRADICTION_EDGE_REVERSED_PROVENANCE,
      nodeA,
      nodeB,
      nodeB,
      nodeA,
    );
  return row !== undefined;
}

/**
 * Apply planned contradiction penalties in one transaction (T13060): each
 * pair gains its two `contradicts` edges (created at `at`) and the
 * contradicted entry's `quality_score` becomes the planned `qualityAfter`.
 *
 * A pair already recorded by an edge is skipped, so a repeated call applies
 * no further penalty.
 *
 * @sync-side-effect ref.soft-orphans the pair's contradicts edges and the contradicted entry's quality change together in one transaction; the edges reference the pair's memory nodes (T13060)
 *
 * @param nativeDb - The project brain handle.
 * @param penalties - Planned penalties, applied in order.
 * @param at - Timestamp written to the edges and `updated_at`; rollback matches on it.
 * @returns The penalties that applied.
 * @example
 * ```ts
 * const applied = applyContradictionPenaltiesNative(nativeDb, plan, at);
 * ```
 */
export function applyContradictionPenaltiesNative(
  nativeDb: DatabaseSync,
  penalties: readonly ContradictionPenalty[],
  at: string,
): ContradictionPenalty[] {
  const edge = nativeDb.prepare(
    `INSERT INTO main.brain_page_edges (from_id, to_id, edge_type, weight, provenance, created_at)
     VALUES (?, ?, 'contradicts', 0.8, ?, ?)
     ON CONFLICT (from_id, to_id, edge_type) DO NOTHING`,
  );
  return inSavepoint(nativeDb, 'contradiction_penalty', () => {
    const applied: ContradictionPenalty[] = [];
    for (const penalty of penalties) {
      if (!CONTRADICTION_PENALTY_TABLES.includes(penalty.table)) continue;
      if (hasContradictionEdgeNative(nativeDb, penalty.nodeA, penalty.nodeB)) continue;
      // The edge leaving the contradicted entry records who was penalised (T13059).
      const [penalisedNode, otherNode] =
        penalty.contradictedId === penalty.entryAId
          ? [penalty.nodeA, penalty.nodeB]
          : [penalty.nodeB, penalty.nodeA];
      edge.run(penalisedNode, otherNode, CONTRADICTION_EDGE_PENALISED_PROVENANCE, at);
      edge.run(otherNode, penalisedNode, CONTRADICTION_EDGE_PROVENANCE, at);
      nativeDb
        .prepare(`UPDATE main.${penalty.table} SET quality_score = ?, updated_at = ? WHERE id = ?`)
        .run(penalty.qualityAfter, at, penalty.contradictedId);
      applied.push(penalty);
    }
    return applied;
  });
}

/**
 * Reverse contradiction penalties (T13060), last first, in one transaction:
 * the pair's edges created at `at` are kept but marked reversed
 * ({@link CONTRADICTION_EDGE_REVERSED_PROVENANCE}, weight 0), so the pair stays
 * recorded and a later run never penalises it again. Only when they were
 * marked (so a repeated rollback changes nothing) the entry's quality comes back. An entry
 * still at `qualityAfter` gets its exact pre-penalty quality and `updated_at`;
 * one changed since gets the penalty added back, keeping the later change.
 *
 * @sync-side-effect ref.soft-orphans the run's contradicts edges are marked reversed (never deleted) and the entry's quality comes back in one transaction (T13060)
 *
 * @param nativeDb - The project brain handle.
 * @param penalties - The penalties the run planned or applied.
 * @param at - The run's timestamp.
 * @returns Penalties reversed.
 * @example
 * ```ts
 * restoreContradictionPenaltiesNative(nativeDb, receipt.applied, receipt.penalisedAt);
 * ```
 */
export function restoreContradictionPenaltiesNative(
  nativeDb: DatabaseSync,
  penalties: readonly ContradictionPenalty[],
  at: string,
): number {
  const reverseEdge = nativeDb.prepare(
    `UPDATE main.brain_page_edges SET provenance = ?, weight = 0
     WHERE from_id = ? AND to_id = ? AND edge_type = 'contradicts'
       AND provenance IN (?, ?) AND created_at = ?`,
  );
  const reverse = (from: string, to: string): number =>
    Number(
      reverseEdge.run(
        CONTRADICTION_EDGE_REVERSED_PROVENANCE,
        from,
        to,
        CONTRADICTION_EDGE_PROVENANCE,
        CONTRADICTION_EDGE_PENALISED_PROVENANCE,
        at,
      ).changes,
    );
  return inSavepoint(nativeDb, 'contradiction_penalty_restore', () => {
    let restored = 0;
    for (const penalty of [...penalties].reverse()) {
      if (!CONTRADICTION_PENALTY_TABLES.includes(penalty.table)) continue;
      const reversed =
        reverse(penalty.nodeA, penalty.nodeB) + reverse(penalty.nodeB, penalty.nodeA);
      if (reversed === 0) continue;
      const row = nativeDb
        .prepare(`SELECT quality_score FROM main.${penalty.table} WHERE id = ?`)
        .get(penalty.contradictedId) as { quality_score: number | null } | undefined;
      if (!row) continue;
      if (row.quality_score === penalty.qualityAfter) {
        nativeDb
          .prepare(
            `UPDATE main.${penalty.table} SET quality_score = ?, updated_at = ? WHERE id = ?`,
          )
          .run(penalty.qualityBefore, penalty.updatedAtBefore, penalty.contradictedId);
      } else {
        const delta = (penalty.qualityBefore ?? 0.5) - penalty.qualityAfter;
        nativeDb
          .prepare(
            `UPDATE main.${penalty.table}
             SET quality_score = MIN(1.0, MAX(0.0, COALESCE(quality_score, 0.5) + ?)) WHERE id = ?`,
          )
          .run(delta, penalty.contradictedId);
      }
      restored++;
    }
    return restored;
  });
}

/**
 * Delete `brain_embeddings` rows by id, all or none (T13062).
 *
 * Lives with the brain accessor because it is a raw write on a brain table
 * (gate 28). The only caller is the explicit, receipted compaction
 * (`compactInvalidatedMemory`), which writes its receipt first.
 *
 * @param nativeDb - The brain handle.
 * @param ids - Memory row ids whose vectors to delete.
 * @returns Rows deleted.
 * @task T13062
 */
export function deleteEmbeddingRowsNative(nativeDb: DatabaseSync, ids: readonly string[]): number {
  const del = nativeDb.prepare('DELETE FROM brain_embeddings WHERE id = ?');
  return inSavepoint(nativeDb, 'embed_delete', () => {
    let deleted = 0;
    for (const id of ids) deleted += Number(del.run(id).changes);
    return deleted;
  });
}

/** Tables whose live entries carry a derived quality score (T13059). */
export const DERIVED_QUALITY_TABLES = [
  'brain_observations',
  'brain_learnings',
  'brain_decisions',
  'brain_patterns',
] as const;

/** A table whose live entries carry a derived quality score. */
export type DerivedQualityTable = (typeof DERIVED_QUALITY_TABLES)[number];

/** One derived quality score to store (T13059). */
export interface DerivedQualityWrite {
  /** Table the entry lives in. */
  table: DerivedQualityTable;
  /** Entry id. */
  id: string;
  /** Derived score. */
  score: number;
}

/**
 * Store derived quality scores in one transaction (T13059). The caller
 * (`memory/quality-recompute.ts`) passes only entries whose derived score
 * differs from the stored one, so an unchanged entry is never written.
 *
 * @param nativeDb - The project brain handle.
 * @param writes - Scores to store.
 * @param at - Timestamp written to `updated_at`.
 * @returns Rows written.
 * @example
 * ```ts
 * writeDerivedQualitiesNative(nativeDb, [{ table: 'brain_observations', id: 'O-1', score: 0.5 }], at);
 * ```
 */
export function writeDerivedQualitiesNative(
  nativeDb: DatabaseSync,
  writes: readonly DerivedQualityWrite[],
  at: string,
): number {
  if (writes.length === 0) return 0;
  return inSavepoint(nativeDb, 'derived_quality', () => {
    let written = 0;
    for (const w of writes) {
      if (!DERIVED_QUALITY_TABLES.includes(w.table)) continue;
      written += Number(
        nativeDb
          .prepare(`UPDATE main.${w.table} SET quality_score = ?, updated_at = ? WHERE id = ?`)
          .run(w.score, at, w.id).changes,
      );
    }
    return written;
  });
}

export class BrainDataAccessor {
  constructor(private db: NodeSQLiteDatabase & { $client?: DatabaseSync }) {}

  // =========================================================================
  // Decisions CRUD
  // =========================================================================

  async addDecision(row: NewBrainDecisionRow): Promise<BrainDecisionRow> {
    await this.db.insert(brainSchema.brainDecisions).values(row);
    const result = await this.db
      .select()
      .from(brainSchema.brainDecisions)
      .where(eq(brainSchema.brainDecisions.id, row.id));
    return result[0]!;
  }

  /**
   * Insert a decision while allocating the next sequential `Dnnn` id
   * **atomically inside the INSERT statement** (T11552).
   *
   * The `id` value is computed by an in-SQL subquery
   * (`MAX(numeric suffix) + 1`) evaluated as part of the same INSERT, so the
   * id read and the row write are a single indivisible operation. Two
   * concurrent callers therefore can never read the same `MAX(id)` and collide
   * on the primary key — unlike a read-then-write in application code, which
   * yields the event loop between the `SELECT MAX(id)` and the `INSERT` and so
   * races (the original defect).
   *
   * Properties:
   * - **Race-free under concurrency** — node:sqlite executes the statement
   *   synchronously and atomically; no JS `await` boundary splits read from write.
   * - **Numeric ordering** — `CAST(substr(id,2) AS INTEGER)` so the sequence
   *   advances correctly past `D999 → D1000` (lexical ordering would regress).
   * - **Legacy-id tolerant** — `GLOB 'D[0-9]*'` restricts the max scan to
   *   canonical `Dnnn` ids, ignoring foreign shapes like `D-abcd`.
   * - **Never silently drops** — uses a real INSERT (not `INSERT OR IGNORE`)
   *   and returns the persisted row.
   *
   * The caller MUST NOT pre-set a meaningful `row.id`; any value present is
   * overridden by the computed id.
   *
   * @param row - The decision row to insert (its `id` field is ignored).
   * @param step - Work that commits with the insert, or rolls it back (T15658).
   * @returns The persisted decision row, including the allocated `id`.
   *
   * @task T11552
   */
  async addDecisionWithSequentialId(
    row: NewBrainDecisionRow,
    step?: DecisionWriteStep,
  ): Promise<BrainDecisionRow> {
    const nextId = sql`'D' || printf('%03d', COALESCE((SELECT MAX(CAST(substr(${brainSchema.brainDecisions.id}, 2) AS INTEGER)) FROM ${brainSchema.brainDecisions} WHERE ${brainSchema.brainDecisions.id} GLOB 'D[0-9]*'), 0) + 1)`;
    const insert = this.db
      .insert(brainSchema.brainDecisions)
      .values({ ...row, id: nextId })
      .returning();
    if (!step) return (await insert)[0]!;
    const id = inSavepoint(step.nativeDb, 'decision_store', () => {
      const inserted = insert.all()[0]!;
      step.run(inserted.id);
      return inserted.id;
    });
    return (await this.getDecision(id))!;
  }

  async getDecision(id: string): Promise<BrainDecisionRow | null> {
    const result = await this.db
      .select()
      .from(brainSchema.brainDecisions)
      .where(eq(brainSchema.brainDecisions.id, id));
    return result[0] ?? null;
  }

  async findDecisions(
    params: {
      type?: (typeof brainSchema.BRAIN_DECISION_TYPES)[number];
      confidence?: (typeof brainSchema.BRAIN_CONFIDENCE_LEVELS)[number];
      outcome?: (typeof brainSchema.BRAIN_OUTCOME_TYPES)[number];
      confirmationState?: BrainDecisionRow['confirmationState'];
      contextTaskId?: string;
      limit?: number;
      /** Include invalidated and superseded records for historical inspection. */
      includeHistory?: boolean;
      /**
       * T1830: when false (default), AGT-* agent dispatch rows
       * (`decision_category = 'agent_dispatch'`) are excluded from results.
       * Pass true to include all categories.
       */
      includeAgentDispatch?: boolean;
      /**
       * T14930: only decisions inside an epic: its own `context_epic_id`, or a
       * `context_task_id` among `taskIds` (the epic and its descendants).
       */
      withinEpic?: { epicId: string; taskIds: string[] };
    } = {},
  ): Promise<BrainDecisionRow[]> {
    const conditions: SQL[] = params.includeHistory
      ? []
      : [sql.raw(memoryEligibilityClause('decisions').replace(/^ AND /, ''))];

    if (params.type) {
      conditions.push(eq(brainSchema.brainDecisions.type, params.type));
    }
    if (params.confidence) {
      conditions.push(eq(brainSchema.brainDecisions.confidence, params.confidence));
    }
    if (params.outcome) {
      conditions.push(eq(brainSchema.brainDecisions.outcome, params.outcome));
    }
    if (params.confirmationState) {
      conditions.push(eq(brainSchema.brainDecisions.confirmationState, params.confirmationState));
    }
    if (params.contextTaskId) {
      conditions.push(eq(brainSchema.brainDecisions.contextTaskId, params.contextTaskId));
    }
    // T1830: exclude agent_dispatch rows unless explicitly opted-in
    if (!params.includeAgentDispatch) {
      conditions.push(ne(brainSchema.brainDecisions.decisionCategory, 'agent_dispatch'));
    }
    if (params.withinEpic) {
      const epicMatch = eq(brainSchema.brainDecisions.contextEpicId, params.withinEpic.epicId);
      conditions.push(
        params.withinEpic.taskIds.length > 0
          ? (or(
              epicMatch,
              inArray(brainSchema.brainDecisions.contextTaskId, params.withinEpic.taskIds),
            ) as SQL)
          : epicMatch,
      );
    }

    let query = this.db
      .select()
      .from(brainSchema.brainDecisions)
      // Decisions have second precision. Break ties by local insertion order.
      .orderBy(desc(brainSchema.brainDecisions.createdAt), desc(sql`rowid`));

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    if (params.limit) {
      query = query.limit(params.limit) as typeof query;
    }

    return query;
  }

  async updateDecision(
    id: string,
    updates: Partial<NewBrainDecisionRow>,
    step?: DecisionWriteStep,
  ): Promise<void> {
    const update = this.db
      .update(brainSchema.brainDecisions)
      .set({ ...updates, updatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) })
      .where(eq(brainSchema.brainDecisions.id, id));
    if (!step) {
      await update;
      return;
    }
    inSavepoint(step.nativeDb, 'decision_update', () => {
      update.run();
      step.run(id);
    });
  }

  // =========================================================================
  // Patterns CRUD
  // =========================================================================

  /**
   * Insert and read back a pattern within an optional captured write boundary.
   * @param row - Caller-selected complete pattern row.
   * @param execution - Original lifetime and optional job fence, never renewed.
   * @returns The actual stored row after successful commit.
   * @remarks Scoped insertion and readback share a synchronous transaction. Failure
   * rolls back the transaction; cancellation after commit cannot undo its result.
   * @example
   * ```ts
   * const stored = await accessor.addPattern(row, execution);
   * ```
   */
  async addPattern(
    row: NewBrainPatternRow,
    execution?: OperationExecutionContext,
  ): Promise<BrainPatternRow> {
    if (execution) {
      execution.assertActive();
      return this.db.transaction((tx) => {
        assertOperationWriteFence(tx, execution);
        tx.insert(brainSchema.brainPatterns).values(row).run();
        const stored = tx
          .select()
          .from(brainSchema.brainPatterns)
          .where(eq(brainSchema.brainPatterns.id, row.id))
          .get();
        if (!stored) throw new Error('Inserted pattern could not be read back');
        return stored;
      });
    }
    await this.db.insert(brainSchema.brainPatterns).values(row);
    const result = await this.db
      .select()
      .from(brainSchema.brainPatterns)
      .where(eq(brainSchema.brainPatterns.id, row.id));
    return result[0]!;
  }

  async getPattern(id: string): Promise<BrainPatternRow | null> {
    const result = await this.db
      .select()
      .from(brainSchema.brainPatterns)
      .where(eq(brainSchema.brainPatterns.id, id));
    return result[0] ?? null;
  }

  async findPatterns(
    params: {
      type?: (typeof brainSchema.BRAIN_PATTERN_TYPES)[number];
      impact?: (typeof brainSchema.BRAIN_IMPACT_LEVELS)[number];
      minFrequency?: number;
      limit?: number;
      /** Include invalidated and superseded records for historical inspection. */
      includeHistory?: boolean;
    } = {},
  ): Promise<BrainPatternRow[]> {
    const conditions: SQL[] = params.includeHistory
      ? []
      : [sql.raw(memoryEligibilityClause('patterns').replace(/^ AND /, ''))];

    if (params.type) {
      conditions.push(eq(brainSchema.brainPatterns.type, params.type));
    }
    if (params.impact) {
      conditions.push(eq(brainSchema.brainPatterns.impact, params.impact));
    }
    if (params.minFrequency !== undefined) {
      conditions.push(gte(brainSchema.brainPatterns.frequency, params.minFrequency));
    }

    let query = this.db
      .select()
      .from(brainSchema.brainPatterns)
      .orderBy(desc(brainSchema.brainPatterns.frequency));

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    if (params.limit) {
      query = query.limit(params.limit) as typeof query;
    }

    return query;
  }

  /**
   * Update a pattern within an optional original operation lifetime.
   * @param id - Existing pattern identity.
   * @param updates - Requested row fields.
   * @param execution - Captured deadline, cancellation and optional job fence.
   * @returns Completion of the committed update, or an explicit failure.
   * @remarks Scoped writes check cancellation and the persisted job fence immediately
   * before synchronous SQL. No timer can preempt a committed synchronous statement.
   * @example
   * ```ts
   * await accessor.updatePattern(id, { frequency: 2 }, execution);
   * ```
   */
  async updatePattern(
    id: string,
    updates: Partial<NewBrainPatternRow>,
    execution?: OperationExecutionContext,
  ): Promise<void> {
    if (execution) {
      execution.assertActive();
      this.db.transaction((tx) => {
        assertOperationWriteFence(tx, execution);
        const result = tx
          .update(brainSchema.brainPatterns)
          .set({ ...updates, updatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) })
          .where(eq(brainSchema.brainPatterns.id, id))
          .run();
        if (Number(result.changes) !== 1) throw new Error('Pattern update target is unavailable');
      });
      return;
    }
    await this.db
      .update(brainSchema.brainPatterns)
      .set({ ...updates, updatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) })
      .where(eq(brainSchema.brainPatterns.id, id));
  }

  // =========================================================================
  // Learnings CRUD
  // =========================================================================

  async addLearning(row: NewBrainLearningRow): Promise<BrainLearningRow> {
    await this.db.insert(brainSchema.brainLearnings).values(row);
    const result = await this.db
      .select()
      .from(brainSchema.brainLearnings)
      .where(eq(brainSchema.brainLearnings.id, row.id));
    return result[0]!;
  }

  async getLearning(id: string): Promise<BrainLearningRow | null> {
    const result = await this.db
      .select()
      .from(brainSchema.brainLearnings)
      .where(eq(brainSchema.brainLearnings.id, id));
    return result[0] ?? null;
  }

  async findLearnings(
    params: {
      minConfidence?: number;
      actionable?: boolean;
      limit?: number;
      includeHistory?: boolean;
    } = {},
  ): Promise<BrainLearningRow[]> {
    const conditions: SQL[] = params.includeHistory
      ? []
      : [sql.raw(memoryEligibilityClause('learnings').replace(/^ AND /, ''))];

    if (params.minConfidence !== undefined) {
      conditions.push(gte(brainSchema.brainLearnings.confidence, params.minConfidence));
    }
    if (params.actionable !== undefined) {
      conditions.push(eq(brainSchema.brainLearnings.actionable, params.actionable));
    }

    let query = this.db
      .select()
      .from(brainSchema.brainLearnings)
      .orderBy(desc(brainSchema.brainLearnings.confidence));

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    if (params.limit) {
      query = query.limit(params.limit) as typeof query;
    }

    return query;
  }

  async updateLearning(id: string, updates: Partial<NewBrainLearningRow>): Promise<void> {
    await this.db
      .update(brainSchema.brainLearnings)
      .set({ ...updates, updatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) })
      .where(eq(brainSchema.brainLearnings.id, id));
  }

  // =========================================================================
  // Observations CRUD
  // =========================================================================

  /**
   * Insert and read back one observation with an optional guarded synchronous boundary.
   * @param row - Complete observation payload, including its caller-selected identity.
   * @param execution - Captured lifetime checked immediately before SQL execution.
   * @returns The actual stored row after insertion or an exact fenced replay.
   * @throws Error if cancellation, an existing native transaction, or SQL prevents insertion.
   * @remarks Scoped writes use one synchronous transaction and cannot join an unrelated
   * native transaction. Cancellation during admitted synchronous SQL cannot preempt it;
   * its committed row remains the result. Fenced replay checks all supplied fields
   * except the new attempt timestamp and preserves the original stored timestamp.
   * Conflicting or retracted rows are never overwritten. Legacy callers retain their async path.
   * @example
   * ```ts
   * const stored = await accessor.addObservation(row, execution);
   * ```
   */
  async addObservation(
    row: NewBrainObservationRow,
    execution?: OperationExecutionContext,
  ): Promise<BrainObservationRow> {
    if (execution) {
      execution.assertActive();
      return this.db.transaction((tx) => {
        assertOperationWriteFence(tx, execution);
        if (execution.writeFence) {
          const previous = tx
            .select()
            .from(brainSchema.brainObservations)
            .where(eq(brainSchema.brainObservations.id, row.id))
            .get();
          if (previous) {
            if (previous.invalidAt !== null || previous.expiredAt !== null) {
              throw new Error('Observation replay conflicts with a retracted record');
            }
            for (const key of Object.keys(row) as (keyof NewBrainObservationRow)[]) {
              // The first durable insertion owns its creation timestamp. A retry
              // cannot replace it with the later attempt's clock.
              if (key !== 'createdAt' && row[key] !== undefined && previous[key] !== row[key]) {
                throw new Error(`Observation replay conflicts with stored ${key}`);
              }
            }
            return previous;
          }
        }
        tx.insert(brainSchema.brainObservations).values(row).run();
        const stored = tx
          .select()
          .from(brainSchema.brainObservations)
          .where(eq(brainSchema.brainObservations.id, row.id))
          .get();
        if (!stored) throw new Error('Inserted observation could not be read back');
        return stored;
      });
    }
    await this.db.insert(brainSchema.brainObservations).values(row);
    const result = await this.db
      .select()
      .from(brainSchema.brainObservations)
      .where(eq(brainSchema.brainObservations.id, row.id));
    return result[0]!;
  }

  async getObservation(id: string): Promise<BrainObservationRow | null> {
    const result = await this.db
      .select()
      .from(brainSchema.brainObservations)
      .where(eq(brainSchema.brainObservations.id, id));
    return result[0] ?? null;
  }

  async findObservations(
    params: {
      type?: (typeof brainSchema.BRAIN_OBSERVATION_TYPES)[number];
      project?: string;
      sourceType?: (typeof brainSchema.BRAIN_OBSERVATION_SOURCE_TYPES)[number];
      sourceSessionId?: string;
      /** T417: filter by agent provenance name (Wave 8 mental models). */
      agent?: string;
      limit?: number;
      /** Include invalidated and superseded records for historical inspection. */
      includeHistory?: boolean;
    } = {},
  ): Promise<BrainObservationRow[]> {
    const conditions: SQL[] = params.includeHistory
      ? []
      : [sql.raw(memoryEligibilityClause('observations').replace(/^ AND /, ''))];

    if (params.type) {
      conditions.push(eq(brainSchema.brainObservations.type, params.type));
    }
    if (params.project) {
      conditions.push(eq(brainSchema.brainObservations.project, params.project));
    }
    if (params.sourceType) {
      conditions.push(eq(brainSchema.brainObservations.sourceType, params.sourceType));
    }
    if (params.sourceSessionId) {
      conditions.push(eq(brainSchema.brainObservations.sourceSessionId, params.sourceSessionId));
    }
    if (params.agent) {
      conditions.push(eq(brainSchema.brainObservations.agent, params.agent));
    }

    let query = this.db
      .select()
      .from(brainSchema.brainObservations)
      .orderBy(desc(brainSchema.brainObservations.createdAt));

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    if (params.limit) {
      query = query.limit(params.limit) as typeof query;
    }

    return query;
  }

  async updateObservation(id: string, updates: Partial<NewBrainObservationRow>): Promise<void> {
    await this.db
      .update(brainSchema.brainObservations)
      .set({ ...updates, updatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) })
      .where(eq(brainSchema.brainObservations.id, id));
  }

  /**
   * Set or clear `invalid_at` on listed rows of one memory table, changing only
   * rows whose current `invalid_at` equals `expected` (T13951 auto-row
   * quarantine). Nothing else on the row is written.
   *
   * @param table - `patterns` or `observations`.
   * @param ids - Row ids, written in one transaction.
   * @param invalidAt - New value: the quarantine timestamp, or `null` to restore.
   *   A restore leaves an observation that was replaced meanwhile retired (T14732).
   * @param expected - Required current value: `null` to quarantine, the timestamp to restore.
   * @param guardRules - Optional auto-row rule ids; a row must still match one of them,
   *   current and unverified, in the same statement (a row that stopped matching is skipped).
   * @returns Ids of the rows that changed.
   * @example
   * ```ts
   * await accessor.setInvalidAtWhere('patterns', ['P-1'], quarantinedAt, null);
   * ```
   */
  async setInvalidAtWhere(
    table: 'patterns' | 'observations',
    ids: readonly string[],
    invalidAt: string | null,
    expected: string | null,
    guardRules?: readonly AutoRowRuleId[],
  ): Promise<string[]> {
    if (ids.length === 0) return [];
    const guard = guardRules ? sql.raw(`(${autoRowGuard(table, guardRules)})`) : undefined;
    const target = table === 'patterns' ? brainSchema.brainPatterns : brainSchema.brainObservations;
    const current = expected === null ? isNull(target.invalidAt) : eq(target.invalidAt, expected);
    const unreplaced =
      invalidAt === null && table === 'observations'
        ? isNull(brainSchema.brainObservations.supersededBy)
        : undefined;
    return this.db.transaction((tx) =>
      tx
        .update(target)
        .set({ invalidAt })
        .where(and(inArray(target.id, [...ids]), current, guard, unreplaced))
        .returning({ id: target.id })
        .all()
        .map((row) => row.id),
    );
  }

  // =========================================================================
  // Memory Links CRUD
  // =========================================================================

  /** The connection under the drizzle handle, for a write that spans tables. */
  private native(): DatabaseSync {
    // @sync-invariant none:local-only a handle without its connection cannot write both rows
    if (!this.db.$client) throw new Error('Memory link write needs the native connection');
    return this.db.$client;
  }

  /** Store a link and its graph edge, or neither (T16478). */
  async addLink(row: NewBrainMemoryLinkRow): Promise<void> {
    const native = this.native();
    // @sync-side-effect ref.soft-orphans a link and the edge that shows it commit together (T16478)
    inSavepoint(native, 'memory_link_add', () => {
      this.db.insert(brainSchema.brainMemoryLinks).values(row).run();
      writeMemoryLinkEdge(native, row);
    });
  }

  async getLinksForMemory(
    memoryType: (typeof brainSchema.BRAIN_MEMORY_TYPES)[number],
    memoryId: string,
  ): Promise<BrainMemoryLinkRow[]> {
    return this.db
      .select()
      .from(brainSchema.brainMemoryLinks)
      .where(
        and(
          eq(brainSchema.brainMemoryLinks.memoryType, memoryType),
          eq(brainSchema.brainMemoryLinks.memoryId, memoryId),
        ),
      )
      .orderBy(asc(brainSchema.brainMemoryLinks.createdAt));
  }

  async getLinksForTask(taskId: string): Promise<BrainMemoryLinkRow[]> {
    return this.db
      .select()
      .from(brainSchema.brainMemoryLinks)
      .where(eq(brainSchema.brainMemoryLinks.taskId, taskId))
      .orderBy(asc(brainSchema.brainMemoryLinks.createdAt));
  }

  async removeLink(
    memoryType: (typeof brainSchema.BRAIN_MEMORY_TYPES)[number],
    memoryId: string,
    taskId: string,
    linkType: (typeof brainSchema.BRAIN_LINK_TYPES)[number],
  ): Promise<void> {
    const native = this.native();
    // @sync-side-effect ref.soft-orphans a link takes only the edge it made with it (T16478)
    inSavepoint(native, 'memory_link_remove', () => {
      native
        .prepare(
          `DELETE FROM main.brain_memory_links
           WHERE memory_type = ? AND memory_id = ? AND task_id = ? AND link_type = ?`,
        )
        .run(memoryType, memoryId, taskId, linkType);
      native
        .prepare(
          `DELETE FROM main.brain_page_edges
           WHERE from_id = ? AND to_id = ? AND edge_type = ${linkEdgeTypeSql('?')} AND provenance = ?`,
        )
        .run(
          `${memoryType}:${memoryId}`,
          `task:${taskId}`,
          linkType,
          linkType,
          MEMORY_LINK_EDGE_PROVENANCE,
        );
    });
  }

  // =========================================================================
  // Sticky Notes CRUD
  // =========================================================================

  /**
   * Parse a `tags_json` text column into a deduplicated string-array.
   *
   * Used to keep the {@link brainStickyTags} junction in sync with the
   * legacy whole-array column. Invalid / non-array JSON yields an empty list.
   */
  private static parseStickyTags(tagsJson: string | null | undefined): string[] {
    if (!tagsJson) return [];
    try {
      const parsed: unknown = JSON.parse(tagsJson);
      if (!Array.isArray(parsed)) return [];
      const seen = new Set<string>();
      for (const t of parsed) {
        if (typeof t === 'string' && t.length > 0) seen.add(t);
      }
      return [...seen];
    } catch {
      return [];
    }
  }

  /**
   * Replace the junction rows for one sticky so they exactly mirror its tags.
   *
   * Delete-then-insert keeps `brain_sticky_tags` authoritative without RMW races:
   * the prior tag set is dropped and the supplied set re-inserted. Called on
   * every sticky create/update (T11355).
   *
   * @param stickyId - The owning sticky note id.
   * @param tags - The full tag set the junction should reflect.
   */
  private async syncStickyTags(stickyId: string, tags: string[]): Promise<void> {
    await this.db.delete(brainStickyTags).where(eq(brainStickyTags.stickyId, stickyId));
    if (tags.length === 0) return;
    await this.db.insert(brainStickyTags).values(tags.map((tag) => ({ stickyId, tag })));
  }

  /**
   * Refuse a sticky write before its first statement while the store is
   * degraded by a failed twin collapse (T12535): no note row without its tags.
   */
  private assertStickyWritable(): void {
    assertTwinCollapseWritable(this.db, 'sticky_tags');
  }

  async addStickyNote(row: NewBrainStickyNoteRow): Promise<BrainStickyNoteRow> {
    this.assertStickyWritable();
    await this.db.insert(brainSchema.brainStickyNotes).values(row);
    await this.syncStickyTags(row.id, BrainDataAccessor.parseStickyTags(row.tagsJson));
    const result = await this.db
      .select()
      .from(brainSchema.brainStickyNotes)
      .where(eq(brainSchema.brainStickyNotes.id, row.id));
    return result[0]!;
  }

  async getStickyNote(id: string): Promise<BrainStickyNoteRow | null> {
    const result = await this.db
      .select()
      .from(brainSchema.brainStickyNotes)
      .where(eq(brainSchema.brainStickyNotes.id, id));
    return result[0] ?? null;
  }

  /**
   * Find sticky notes with optional column filters and an index-backed,
   * SQL-side tag filter via the {@link brainStickyTags} junction.
   *
   * When `tags` is supplied the query keeps only notes that contain ALL of the
   * requested tags (membership runs through a junction subquery, never a
   * load-all-then-JS-filter). The `limit` is applied at the SQL layer in every
   * case — including with a tag filter — so callers never over-fetch.
   *
   * @param params - Status/color/priority equality filters, an all-of `tags`
   *   membership filter, and an optional row `limit`.
   * @returns Matching sticky-note rows, newest first.
   */
  async findStickyNotes(
    params: {
      status?: (typeof brainSchema.BRAIN_STICKY_STATUSES)[number];
      color?: (typeof brainSchema.BRAIN_STICKY_COLORS)[number];
      priority?: (typeof brainSchema.BRAIN_STICKY_PRIORITIES)[number];
      tags?: string[];
      limit?: number;
    } = {},
  ): Promise<BrainStickyNoteRow[]> {
    const conditions: SQL[] = [];

    if (params.status) {
      conditions.push(eq(brainSchema.brainStickyNotes.status, params.status));
    }
    if (params.color) {
      conditions.push(eq(brainSchema.brainStickyNotes.color, params.color));
    }
    if (params.priority) {
      conditions.push(eq(brainSchema.brainStickyNotes.priority, params.priority));
    }

    // SQL-side tag membership: notes whose junction rows cover every requested
    // tag. GROUP BY + HAVING COUNT(DISTINCT tag) = N implements "contains ALL".
    if (params.tags && params.tags.length > 0) {
      const wantedTags = [...new Set(params.tags)];
      const matchingIds = this.db
        .select({ stickyId: brainStickyTags.stickyId })
        .from(brainStickyTags)
        .where(inArray(brainStickyTags.tag, wantedTags))
        .groupBy(brainStickyTags.stickyId)
        .having(sql`count(distinct ${brainStickyTags.tag}) = ${wantedTags.length}`);
      conditions.push(inArray(brainSchema.brainStickyNotes.id, matchingIds));
    }

    let query = this.db
      .select()
      .from(brainSchema.brainStickyNotes)
      .orderBy(desc(brainSchema.brainStickyNotes.createdAt));

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    if (params.limit) {
      query = query.limit(params.limit) as typeof query;
    }

    return query;
  }

  async updateStickyNote(id: string, updates: Partial<NewBrainStickyNoteRow>): Promise<void> {
    this.assertStickyWritable();
    await this.db
      .update(brainSchema.brainStickyNotes)
      .set({ ...updates, updatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) })
      .where(eq(brainSchema.brainStickyNotes.id, id));
    // Keep the junction in sync when tags_json changes.
    if (updates.tagsJson !== undefined) {
      await this.syncStickyTags(id, BrainDataAccessor.parseStickyTags(updates.tagsJson));
    }
  }

  async deleteStickyNote(id: string): Promise<void> {
    this.assertStickyWritable();
    // ON DELETE CASCADE removes junction rows, but PRAGMA foreign_keys may be
    // off on some handles — delete explicitly to guarantee no orphans.
    await this.db.delete(brainStickyTags).where(eq(brainStickyTags.stickyId, id));
    await this.db
      .delete(brainSchema.brainStickyNotes)
      .where(eq(brainSchema.brainStickyNotes.id, id));
  }

  // =========================================================================
  // Attention CRUD (T11372 · Epic T11288 — Tier-2 working memory)
  // =========================================================================

  /**
   * Insert one attention (jot) row.
   *
   * Row-per-item: each jot is its own row so it decays and scopes
   * independently. `tags` is a JSONB BLOB written via the {@link jsonb} helper
   * (`toDriver` wraps in `jsonb()`), never serialized TEXT. Reads MUST use
   * `json_each` / `json(col)` — never the raw BLOB.
   *
   * @param row - New attention row (scope already resolved by the caller).
   * @returns The persisted row (tags read back via `json(col)` to satisfy the
   *   JSONB read rule).
   * @task T11372
   */
  async addAttention(row: NewBrainAttentionRow): Promise<BrainAttentionRow> {
    await this.db.insert(brainSchema.brainAttention).values(row);
    return this.getAttention(row.id) as Promise<BrainAttentionRow>;
  }

  /**
   * Fetch one attention row by id, reading `tags` whole-value via `json(col)`.
   *
   * A plain `select()` of the JSONB column would hit the {@link jsonb}
   * `fromDriver` guard and throw, so `tags` is projected with `jsonbText`.
   *
   * @param id - Attention item id.
   * @returns The row, or `null` when absent.
   * @task T11372
   */
  async getAttention(id: string): Promise<BrainAttentionRow | null> {
    const rows = await this.selectAttention(eq(brainSchema.brainAttention.id, id));
    return rows[0] ?? null;
  }

  /**
   * List attention items for a scope set, applying live-item + tag filters
   * entirely in SQL (never load-all-then-JS-filter).
   *
   * Scope filtering is by exact `(scope_kind, scope_id)` pairs — the visible
   * scope chain the caller resolved (narrowest → broader ancestors). Because
   * visibility is the scope key, items outside the chain are never read, so
   * cross-agent leakage is impossible by construction.
   *
   * Tag filtering uses `json_each(tags)` membership ("contains ALL" requested
   * tags) — a GROUP BY + HAVING COUNT(DISTINCT) subquery, exactly mirroring the
   * index-backed sticky-tags pattern but over the JSONB column directly.
   *
   * The default (`openOnly`, the common path) excludes items that are
   * `consolidated`/`discarded`, past `expires_at`, or below `decayThreshold`.
   *
   * @param params - Scope chain, optional tag filter, liveness controls, limit.
   * @returns Matching rows, newest first, `tags` read via `json(col)`.
   * @task T11372
   */
  async findAttention(params: {
    /** Visible scope chain as `(kind, id)` pairs. Empty ⇒ no scope restriction. */
    scopes?: Array<{
      kind: (typeof brainSchema.BRAIN_ATTENTION_SCOPE_KINDS)[number];
      id: string;
    }>;
    /** "Contains ALL" tag membership filter via `json_each`. */
    tags?: string[];
    /** When true (default) only live `open` items are returned. */
    openOnly?: boolean;
    /** Decay floor; items with `decay_score < threshold` are excluded. */
    decayThreshold?: number;
    /** Reference time (unix ms) for the TTL predicate. Defaults to `Date.now()`. */
    now?: number;
    /** Max rows (SQL LIMIT — applied even with a tag filter). */
    limit?: number;
  }): Promise<BrainAttentionRow[]> {
    const conditions: SQL[] = [];
    const t = brainSchema.brainAttention;

    // Scope chain — exact (kind, id) membership. This is the leakage boundary.
    if (params.scopes && params.scopes.length > 0) {
      const scopeClauses = params.scopes.map((s) =>
        and(eq(t.scopeKind, s.kind), eq(t.scopeId, s.id)),
      );
      const combined = scopeClauses.length === 1 ? scopeClauses[0] : or(...scopeClauses);
      if (combined) conditions.push(combined);
    }

    // Liveness: open status + TTL not past + decay above threshold.
    if (params.openOnly !== false) {
      conditions.push(eq(t.status, 'open'));
      const nowMs = params.now ?? Date.now();
      // expires_at IS NULL OR expires_at > now
      const ttl = or(isNull(t.expiresAt), gt(t.expiresAt, nowMs));
      if (ttl) conditions.push(ttl);
      if (typeof params.decayThreshold === 'number') {
        // decay_score IS NULL OR decay_score >= threshold
        const decay = or(isNull(t.decayScore), gte(t.decayScore, params.decayThreshold));
        if (decay) conditions.push(decay);
      }
    }

    // Tag membership via json_each — contains ALL requested tags.
    if (params.tags && params.tags.length > 0) {
      const wanted = [...new Set(params.tags)];
      const matchingIds = this.db
        .select({ id: sql<string>`a.id` })
        .from(sql`${t} AS a, json_each(a.tags) AS je`)
        .where(inArray(sql`je.value`, wanted))
        .groupBy(sql`a.id`)
        .having(sql`count(distinct je.value) = ${wanted.length}`);
      conditions.push(inArray(t.id, matchingIds));
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;
    return this.selectAttention(where, params.limit);
  }

  /**
   * Sweep expired / decayed open items to `status = 'discarded'`.
   *
   * Idempotent: only flips rows that are currently `open` AND past
   * `expires_at` (or, when `decayThreshold` is given, below the floor). Returns
   * the number of rows discarded so callers can log the sweep.
   *
   * @param params - Reference time + optional decay floor.
   * @returns Count of rows transitioned to `discarded`.
   * @task T11372
   */
  async expireAttention(params: { now?: number; decayThreshold?: number } = {}): Promise<number> {
    const t = brainSchema.brainAttention;
    const nowMs = params.now ?? Date.now();
    const expiredByTtl = and(eq(t.status, 'open'), lt(t.expiresAt, nowMs));
    const clauses: SQL[] = [];
    if (expiredByTtl) clauses.push(expiredByTtl);
    if (typeof params.decayThreshold === 'number') {
      const decayed = and(eq(t.status, 'open'), lt(t.decayScore, params.decayThreshold));
      if (decayed) clauses.push(decayed);
    }
    const where = clauses.length === 1 ? clauses[0] : or(...clauses);
    // Count first so we can report without a RETURNING dependency.
    const before = await this.db
      .select({ id: t.id })
      .from(t)
      .where(where ?? sql`0`);
    if (before.length === 0) return 0;
    await this.db
      .update(t)
      .set({ status: 'discarded' })
      .where(where ?? sql`0`);
    return before.length;
  }

  /**
   * Set the lifecycle status of one attention item (e.g. `consolidated`).
   *
   * @param id - Attention item id.
   * @param status - New status.
   * @task T11372
   */
  async setAttentionStatus(
    id: string,
    status: (typeof brainSchema.BRAIN_ATTENTION_STATUSES)[number],
  ): Promise<void> {
    await this.db
      .update(brainSchema.brainAttention)
      .set({ status })
      .where(eq(brainSchema.brainAttention.id, id));
  }

  /**
   * Shared SELECT that projects `tags` whole-value via `json(col)` so the
   * JSONB `fromDriver` guard is never hit. Newest-first ordering.
   *
   * @internal
   */
  private async selectAttention(
    where: SQL | undefined,
    limit?: number,
  ): Promise<BrainAttentionRow[]> {
    const t = brainSchema.brainAttention;
    // Explicit projection: every JSONB-safe column plus `tags` read whole-value
    // via json(col) (jsonbText). The selected shape is field-identical to
    // BrainAttentionRow, so the awaited rows satisfy the declared return type
    // without an `as unknown as` cast — each field is typed by its column.
    let query = this.db
      .select({
        id: t.id,
        content: t.content,
        sessionId: t.sessionId,
        agentId: t.agentId,
        scopeKind: t.scopeKind,
        scopeId: t.scopeId,
        // Whole-value JSONB read — emits canonical TEXT, parsed to string[].
        // Wrap the column in `sql` so the jsonbText helper receives an SQL
        // expression (its param type is SQL | SQL.Aliased, not a column).
        tags: jsonbText<string[]>(sql`${t.tags}`),
        createdAt: t.createdAt,
        expiresAt: t.expiresAt,
        decayScore: t.decayScore,
        status: t.status,
      })
      .from(t)
      .orderBy(desc(t.createdAt));
    if (where) query = query.where(where) as typeof query;
    if (limit) query = query.limit(limit) as typeof query;
    const rows = await query;
    return rows.map(
      (r): BrainAttentionRow => ({
        id: r.id,
        content: r.content,
        sessionId: r.sessionId,
        agentId: r.agentId,
        scopeKind: r.scopeKind,
        scopeId: r.scopeId,
        tags: r.tags,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
        decayScore: r.decayScore,
        status: r.status,
      }),
    );
  }

  // =========================================================================
  // PageIndex Node CRUD (T5383)
  // =========================================================================

  async addPageNode(node: NewBrainPageNodeRow): Promise<BrainPageNodeRow> {
    await this.db.insert(brainSchema.brainPageNodes).values(node);
    const result = await this.db
      .select()
      .from(brainSchema.brainPageNodes)
      .where(eq(brainSchema.brainPageNodes.id, node.id));
    return result[0]!;
  }

  async getPageNode(id: string): Promise<BrainPageNodeRow | null> {
    const result = await this.db
      .select()
      .from(brainSchema.brainPageNodes)
      .where(eq(brainSchema.brainPageNodes.id, id));
    return result[0] ?? null;
  }

  async findPageNodes(
    params: {
      nodeType?: (typeof brainSchema.BRAIN_NODE_TYPES)[number];
      minQualityScore?: number;
      limit?: number;
    } = {},
  ): Promise<BrainPageNodeRow[]> {
    const conditions: SQL[] = [];

    if (params.nodeType) {
      conditions.push(eq(brainSchema.brainPageNodes.nodeType, params.nodeType));
    }
    if (params.minQualityScore !== undefined) {
      conditions.push(gte(brainSchema.brainPageNodes.qualityScore, params.minQualityScore));
    }

    let query = this.db
      .select()
      .from(brainSchema.brainPageNodes)
      .orderBy(desc(brainSchema.brainPageNodes.lastActivityAt));

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    if (params.limit) {
      query = query.limit(params.limit) as typeof query;
    }

    return query;
  }

  async updatePageNode(id: string, updates: Partial<NewBrainPageNodeRow>): Promise<void> {
    await this.db
      .update(brainSchema.brainPageNodes)
      .set({ ...updates, updatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) })
      .where(eq(brainSchema.brainPageNodes.id, id));
  }

  async removePageNode(id: string): Promise<void> {
    // Remove associated edges first (both directions)
    await this.db
      .delete(brainSchema.brainPageEdges)
      .where(
        or(eq(brainSchema.brainPageEdges.fromId, id), eq(brainSchema.brainPageEdges.toId, id)),
      );
    // Remove the node
    await this.db.delete(brainSchema.brainPageNodes).where(eq(brainSchema.brainPageNodes.id, id));
  }

  // =========================================================================
  // PageIndex Edge CRUD (T5383)
  // =========================================================================

  async addPageEdge(edge: NewBrainPageEdgeRow): Promise<BrainPageEdgeRow> {
    const same = and(
      eq(brainSchema.brainPageEdges.fromId, edge.fromId),
      eq(brainSchema.brainPageEdges.toId, edge.toId),
      eq(brainSchema.brainPageEdges.edgeType, edge.edgeType),
    );
    // An edge only a memory link stood for becomes this one, and outlives the link (T16478).
    const taken = await this.db
      .update(brainSchema.brainPageEdges)
      .set({ provenance: edge.provenance ?? null, weight: edge.weight ?? 1 })
      .where(and(same, eq(brainSchema.brainPageEdges.provenance, MEMORY_LINK_EDGE_PROVENANCE)))
      .returning({ fromId: brainSchema.brainPageEdges.fromId });
    if (taken.length === 0) await this.db.insert(brainSchema.brainPageEdges).values(edge);
    const result = await this.db.select().from(brainSchema.brainPageEdges).where(same);
    return result[0]!;
  }

  async findPageEdges(
    params: {
      edgeType?: (typeof brainSchema.BRAIN_EDGE_TYPES)[number];
      provenance?: string;
      limit?: number;
    } = {},
  ): Promise<BrainPageEdgeRow[]> {
    const conditions: SQL[] = [];

    if (params.edgeType) {
      conditions.push(eq(brainSchema.brainPageEdges.edgeType, params.edgeType));
    }
    if (params.provenance) {
      conditions.push(eq(brainSchema.brainPageEdges.provenance, params.provenance));
    }

    let query = this.db
      .select()
      .from(brainSchema.brainPageEdges)
      .orderBy(desc(brainSchema.brainPageEdges.createdAt));

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    if (params.limit) {
      query = query.limit(params.limit) as typeof query;
    }

    return query;
  }

  async getPageEdges(
    nodeId: string,
    direction: 'in' | 'out' | 'both' = 'both',
  ): Promise<BrainPageEdgeRow[]> {
    const stands = sql.raw(linkStandsSql('brain_page_edges'));
    if (direction === 'out') {
      return this.db
        .select()
        .from(brainSchema.brainPageEdges)
        .where(and(eq(brainSchema.brainPageEdges.fromId, nodeId), stands))
        .orderBy(asc(brainSchema.brainPageEdges.createdAt));
    }
    if (direction === 'in') {
      return this.db
        .select()
        .from(brainSchema.brainPageEdges)
        .where(and(eq(brainSchema.brainPageEdges.toId, nodeId), stands))
        .orderBy(asc(brainSchema.brainPageEdges.createdAt));
    }
    // both
    return this.db
      .select()
      .from(brainSchema.brainPageEdges)
      .where(
        and(
          or(
            eq(brainSchema.brainPageEdges.fromId, nodeId),
            eq(brainSchema.brainPageEdges.toId, nodeId),
          ),
          stands,
        ),
      )
      .orderBy(asc(brainSchema.brainPageEdges.createdAt));
  }

  async getNeighbors(
    nodeId: string,
    edgeType?: (typeof brainSchema.BRAIN_EDGE_TYPES)[number],
  ): Promise<BrainPageNodeRow[]> {
    // Get edges from this node
    const conditions: SQL[] = [
      eq(brainSchema.brainPageEdges.fromId, nodeId),
      sql.raw(linkStandsSql('brain_page_edges')),
    ];
    if (edgeType) {
      conditions.push(eq(brainSchema.brainPageEdges.edgeType, edgeType));
    }

    const edges = await this.db
      .select()
      .from(brainSchema.brainPageEdges)
      .where(and(...conditions));

    if (edges.length === 0) return [];

    const neighborIds = edges.map((e) => e.toId);
    const nodes: BrainPageNodeRow[] = [];
    for (const nid of neighborIds) {
      const node = await this.getPageNode(nid);
      if (node) nodes.push(node);
    }
    return nodes;
  }

  async removePageEdge(
    fromId: string,
    toId: string,
    edgeType: (typeof brainSchema.BRAIN_EDGE_TYPES)[number],
  ): Promise<void> {
    await this.db
      .delete(brainSchema.brainPageEdges)
      .where(
        and(
          eq(brainSchema.brainPageEdges.fromId, fromId),
          eq(brainSchema.brainPageEdges.toId, toId),
          eq(brainSchema.brainPageEdges.edgeType, edgeType),
        ),
      );
  }
}

/**
 * Factory: get a BrainDataAccessor backed by the brain.db singleton.
 */
export async function getBrainAccessor(cwd?: string): Promise<BrainDataAccessor> {
  const db = await getBrainDb(cwd);
  return new BrainDataAccessor(db);
}

// ============================================================================
// GLOBAL (MAIN BRAIN) WRITERS (T13720)
//
// Raw SQL rather than BrainDataAccessor: the global store's brain tables carry
// the consolidated column set only (no drizzle-brain `expired_at` / `network`),
// and drizzle names every schema column in an INSERT.
// ============================================================================

/** The columns a main-brain observation is written with. */
export interface GlobalObservationInsert
  extends Pick<
    NewBrainObservationRow,
    'project' | 'sourceSessionId' | 'attachmentsJson' | 'origin' | 'provenanceChain'
  > {
  id: string;
  type: string;
  title: string;
  narrative: string;
  contentHash: string;
  sourceType: string;
  agent: string | null;
  sourceConfidence: string;
  verified: boolean;
  qualityScore: number;
  createdAt: string;
}

/** The columns a main-brain decision is written with (its id is allocated in SQL). */
export interface GlobalDecisionInsert {
  type: string;
  decision: string;
  rationale: string;
  confidence: string;
  outcome: string;
  alternativesJson: string | null;
  adrPath: string | null;
  confirmationState: string;
  decidedBy: string;
  createdAt: string;
  /** Bound CLEO session of the recording call, or null (T15597). */
  recorderSessionId: string | null;
  /** `CLEO_AGENT_ID` of the recording call, or null (T15597). */
  recorderAgentId: string | null;
}

/** Load what runs one write inside `BEGIN IMMEDIATE` and one capture frame of an open store. */
async function loadCaptureFrame() {
  const { finishCaptureFrame, openCaptureFrame } = await import('./sync/capture.js');
  const { currentWriteActorJson } = await import('./sync/write-actor.js');
  const { withImmediateTransaction } = await import('./sync/clock-store.js');
  return <T>(db: DatabaseSync, write: (db: DatabaseSync) => T): T =>
    withImmediateTransaction(db, () => {
      const frame = openCaptureFrame(db, 'write', currentWriteActorJson());
      const out = write(db);
      finishCaptureFrame(db, frame);
      return out;
    });
}

/**
 * Run one write on the project store as {@link inGlobalCaptureFrame} does on the global one.
 * @param projectRoot - Project whose store is written.
 * @param write - Synchronous operation in the open frame.
 * @returns The operation result after commit.
 * @internal
 */
export async function inProjectCaptureFrame<T>(
  projectRoot: string,
  write: (db: DatabaseSync) => T,
): Promise<T> {
  await getBrainDb(projectRoot);
  const db = getBrainNativeDb(projectRoot);
  // @sync-invariant none:local-only no store handle, so nothing is read or written
  if (!db) throw new Error('BRAIN database unavailable for the write');
  return (await loadCaptureFrame())(db, write);
}

/**
 * Run one write on the global store inside `BEGIN IMMEDIATE` and one capture
 * frame, so the sealer seals it as one transaction (no frame when capture is off).
 * @param write - Synchronous operation in the open frame.
 * @param busyTimeoutMs - Optional shorter lock wait for best-effort telemetry.
 * @returns The operation result after commit.
 * @internal
 */
export async function inGlobalCaptureFrame<T>(
  write: (db: DatabaseSync) => T,
  busyTimeoutMs?: number,
): Promise<T> {
  const { getDualScopeNativeDb, openDualScopeDb } = await import('./dual-scope-db.js');
  const db = getDualScopeNativeDb(await openDualScopeDb('global'));
  const inFrame = await loadCaptureFrame();
  const prior =
    busyTimeoutMs === undefined ? undefined : db.prepare('PRAGMA busy_timeout').get()?.timeout;
  try {
    if (typeof prior === 'number' && Number.isSafeInteger(busyTimeoutMs))
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    return inFrame(db, write);
  } finally {
    if (typeof prior === 'number') db.exec(`PRAGMA busy_timeout = ${prior}`);
  }
}

/**
 * Insert one observation into the global store's `brain_observations`, unless a
 * current observation of the same type with the same content hash already exists
 * there. The type is part of the match, so a lesson whose text also lives as a
 * plain observation is still stored as a lesson (T13988).
 *
 * The check and the insert run in one `BEGIN IMMEDIATE` transaction, so two
 * writers observing the same text cannot both insert (T13949).
 *
 * @param row - The observation's columns.
 * @returns The id of the existing duplicate (nothing inserted), or `null` when
 *   the row was inserted.
 * @task T13720
 * @task T13949
 */
export async function addGlobalObservation(row: GlobalObservationInsert): Promise<string | null> {
  // @sync-invariant none:input-shape the content_hash read only refuses a duplicate insert
  return inGlobalCaptureFrame((db) => {
    const existing = db
      .prepare(
        `SELECT id FROM main.brain_observations
         WHERE content_hash = ? AND type = ?${memoryEligibilityClause('observations')} LIMIT 1`,
      )
      .get(row.contentHash, row.type);
    if (existing) return String(existing.id);
    db.prepare(
      `INSERT INTO main.brain_observations
         (id, type, title, narrative, content_hash, project, source_session_id, source_type, agent,
          attachments_json, origin, provenance_chain,
          source_confidence, verified, quality_score, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.type,
      row.title,
      row.narrative,
      row.contentHash,
      row.project ?? null,
      row.sourceSessionId ?? null,
      row.sourceType,
      row.agent,
      row.attachmentsJson ?? null,
      row.origin ?? null,
      row.provenanceChain ?? null,
      row.sourceConfidence,
      row.verified ? 1 : 0,
      row.qualityScore,
      row.createdAt,
    );
    return null;
  });
}

/**
 * Set or clear `invalid_at` on listed rows of one main-brain memory table,
 * changing only rows whose current `invalid_at` equals `expected` (T13951).
 * Runs in one capture frame so the change syncs as one transaction.
 *
 * @param table - `patterns` or `observations`.
 * @param ids - Row ids.
 * @param invalidAt - New value: the quarantine timestamp, or `null` to restore.
 *   A restore leaves an observation that was replaced meanwhile retired (T14732).
 * @param expected - Required current value: `null` to quarantine, the timestamp to restore.
 * @param guardRules - Optional auto-row rule ids; a row must still match one of them,
 *   current and unverified, in the same statement (a row that stopped matching is skipped).
 * @returns Ids of the rows that changed.
 * @task T13951
 */
export async function setGlobalInvalidAtWhere(
  table: 'patterns' | 'observations',
  ids: readonly string[],
  invalidAt: string | null,
  expected: string | null,
  guardRules?: readonly AutoRowRuleId[],
): Promise<string[]> {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  const recheck = guardRules ? ` AND (${autoRowGuard(table, guardRules)})` : '';
  const unreplaced =
    invalidAt === null && table === 'observations' ? ' AND superseded_by IS NULL' : '';
  return inGlobalCaptureFrame((db) =>
    db
      .prepare(
        `UPDATE main.brain_${table} SET invalid_at = ?
         WHERE id IN (${placeholders}) AND invalid_at IS ?${recheck}${unreplaced} RETURNING id`,
      )
      .all(invalidAt, ...ids, expected)
      .map((row) => String(row.id)),
  );
}

/**
 * Insert one decision into the global store's `brain_decisions`, allocating
 * the next `Dnnn` id inside the INSERT (race-free, as
 * {@link BrainDataAccessor.addDecisionWithSequentialId}).
 *
 * With `restate`, a current decision with the same text is re-recorded in place
 * instead, which is how a held replacement is accepted (T15658).
 *
 * @param row - The decision's columns.
 * @param links - Supersession links, applied in the same capture frame.
 * @param restate - The call states a confirmation state, so it may re-record a decision.
 * @returns The id of the decision written.
 * @task T13720
 * @task T15658
 */
export async function addGlobalDecision(
  row: GlobalDecisionInsert,
  links: DecisionLinks = {},
  restate = false,
): Promise<string> {
  // @sync-side-effect supersession.graph the decision and its supersession links commit in one capture frame
  return inGlobalCaptureFrame((db) => {
    // Before the insert, which could otherwise allocate the missing id.
    if (links.supersedes) requireDecisionNative(db, links.supersedes);
    if (links.supersededBy) requireDecisionNative(db, links.supersededBy);
    const recorded = restate
      ? db
          .prepare(
            `SELECT id, confirmation_state FROM main.brain_decisions
             WHERE lower(decision) = lower(?) AND superseded_by IS NULL AND invalid_at IS NULL
               AND confirmation_state != 'superseded' ORDER BY created_at DESC, id DESC LIMIT 1`,
          )
          .get(row.decision)
      : undefined;
    if (recorded) {
      const id = String(recorded.id);
      if (recorded.confirmation_state === 'accepted' && row.confirmationState !== 'accepted') {
        assertDecisionDemotable(db, id);
      }
      db.prepare(
        `UPDATE main.brain_decisions
         SET rationale = ?, alternatives_json = COALESCE(?, alternatives_json),
             adr_path = COALESCE(?, adr_path), confirmation_state = ?, decided_by = ?,
             recorder_session_id = ?, recorder_agent_id = ?, updated_at = ? WHERE id = ?`,
      ).run(
        row.rationale,
        row.alternativesJson,
        row.adrPath,
        row.confirmationState,
        row.decidedBy,
        row.recorderSessionId,
        row.recorderAgentId,
        row.createdAt,
        id,
      );
      linkDecisionNative(db, id, links, row.createdAt);
      return id;
    }
    const inserted = db
      .prepare(
        `INSERT INTO main.brain_decisions
           (id, type, decision, rationale, confidence, outcome, alternatives_json,
            adr_path, confirmation_state, decided_by, created_at,
            recorder_session_id, recorder_agent_id)
         VALUES ('D' || printf('%03d', COALESCE((SELECT MAX(CAST(substr(id, 2) AS INTEGER))
                   FROM main.brain_decisions WHERE id GLOB 'D[0-9]*'), 0) + 1),
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id`,
      )
      .get(
        row.type,
        row.decision,
        row.rationale,
        row.confidence,
        row.outcome,
        row.alternativesJson,
        row.adrPath,
        row.confirmationState,
        row.decidedBy,
        row.createdAt,
        row.recorderSessionId,
        row.recorderAgentId,
      ) as { id: string };
    linkDecisionNative(db, inserted.id, links, row.createdAt);
    return inserted.id;
  });
}

// ============================================================================
// M4 PLASTICITY AUX TABLE ACCESSORS (T673-M4)
// Minimal writers — Wave 1+ workers wire the full call paths.
// ============================================================================

/**
 * Insert one row into brain_weight_history.
 * Called by writeWeightHistory() in brain-stdp.ts for each LTP, LTD, Hebbian,
 * or prune event that crosses the 1e-6 negligibility threshold.
 *
 * @param cwd - Project root (locates brain.db). Defaults to process.cwd().
 * @param input - Row data. `changedAt` defaults to SQLite datetime('now').
 * @returns The inserted row with its generated id.
 *
 * @task T697
 * @epic T673
 */
export async function insertWeightHistoryRow(
  cwd: string | undefined,
  input: BrainWeightHistoryInsert,
): Promise<BrainWeightHistoryRow> {
  const db = await getBrainDb(cwd);
  const result = await db.insert(brainSchema.brainWeightHistory).values(input).returning();
  return result[0]!;
}

/**
 * Insert one row into brain_modulators.
 * Called by backfillRewardSignals() for each task outcome it processes.
 * Both this INSERT and the retrieval_log UPDATE MUST run in the same logical
 * pass but in separate transactions (no ATTACH) — see spec §4.3.
 *
 * @param cwd - Project root (locates brain.db). Defaults to process.cwd().
 * @param input - Row data. `createdAt` defaults to SQLite datetime('now').
 * @returns The inserted row with its generated id.
 *
 * @task T699
 * @epic T673
 */
export async function insertModulatorRow(
  cwd: string | undefined,
  input: BrainModulatorInsert,
): Promise<BrainModulatorRow> {
  const db = await getBrainDb(cwd);
  const result = await db.insert(brainSchema.brainModulators).values(input).returning();
  return result[0]!;
}

/**
 * Open a consolidation event row in brain_consolidation_events.
 * Call this at the START of runConsolidation before any steps execute.
 * Returns the new row id — pass it to logConsolidationComplete() when done.
 *
 * @param cwd - Project root (locates brain.db).
 * @param trigger - What initiated this consolidation run.
 * @param sessionId - Active session ID, if any.
 * @returns The id of the newly inserted row.
 *
 * @task T701
 * @epic T673
 */
export async function logConsolidationStart(
  cwd: string | undefined,
  trigger: string,
  sessionId?: string,
): Promise<number> {
  const db = await getBrainDb(cwd);
  const result = await db
    .insert(brainSchema.brainConsolidationEvents)
    .values({
      trigger,
      sessionId: sessionId ?? null,
      // stepResultsJson is required NOT NULL — use empty object as placeholder
      // until logConsolidationComplete updates it with final step results.
      stepResultsJson: '{}',
      succeeded: true,
    })
    .returning({ id: brainSchema.brainConsolidationEvents.id });
  return result[0]!.id;
}

/**
 * Complete a consolidation event row by updating it with final results.
 * Call this at the END of runConsolidation after all steps complete.
 *
 * @param cwd - Project root (locates brain.db).
 * @param id - Row id returned by logConsolidationStart.
 * @param stats - JSON-serializable step results object.
 * @param durationMs - Total wall-clock duration in milliseconds.
 * @param succeeded - Whether the run completed without error.
 * @returns The updated row.
 *
 * @task T701
 * @epic T673
 */
export async function logConsolidationComplete(
  cwd: string | undefined,
  id: number,
  stats: Record<string, unknown>,
  durationMs: number,
  succeeded = true,
): Promise<BrainConsolidationEventRow> {
  const db = await getBrainDb(cwd);
  const result = await db
    .update(brainSchema.brainConsolidationEvents)
    .set({
      stepResultsJson: JSON.stringify(stats),
      durationMs,
      succeeded,
    })
    .where(eq(brainSchema.brainConsolidationEvents.id, id))
    .returning();
  return result[0]!;
}
