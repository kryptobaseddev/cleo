/**
 * Declared row identity (T12341): which syncing tables carry a uid and how it
 * is made. Data only, with type-only imports, so the Gate B scripts
 * (`scripts/fingerprint-store.mjs`) load it straight from source, like the
 * Gate A registry. The uid recipes and the fill live in `row-identity.ts`.
 * Spec: `cleo docs fetch t12341-uid-scheme`.
 *
 * @module
 * @task T12341
 * @task T12897
 * @epic T12323
 */

import { createHash } from 'node:crypto';
import type { RowIdentityRef, RowIdentitySpec, TableScope } from '@cleocode/contracts';

/** Physical name of every uid column. */
export const UID_COLUMN = 'uid';

/**
 * The rows of a declared table that should carry a uid but lack one (a SQL
 * predicate over `main.<table>`): not kept local by a NULL key column
 * (`localWhenNull`), nor by an earlier row holding the same natural key
 * (`localUnlessFirst`, T13777).
 *
 * @param spec - A declared table's spec.
 * @returns The predicate, for a `WHERE` over `main.<table>`.
 */
export function uidMissingWhere(spec: RowIdentitySpec): string {
  const local = (spec.localWhenNull ?? []).map((c) => ` AND ${quoteId(c)} IS NOT NULL`).join('');
  const table = `main.${quoteId(spec.table)}`;
  const first = spec.localUnlessFirst
    ? ` AND NOT EXISTS (SELECT 1 FROM ${table} AS _f WHERE ${spec.key
        .map((k) => `_f.${quoteId(k)} IS ${table}.${quoteId(k)}`)
        .join(' AND ')} AND _f.${quoteId(UID_COLUMN)} IS NOT NULL)`
    : '';
  return `${quoteId(UID_COLUMN)} IS NULL${local}${first}`;
}

/**
 * The rows of a declared table that sync (T13777): every row with a uid, and
 * the rows still waiting for one. A row local by spec ({@link uidMissingWhere})
 * is not one of them. `null` for a table with no local rule (all rows sync).
 *
 * @param spec - A declared table's spec.
 * @returns The predicate, for a `WHERE` over `main.<table>`, or `null`.
 */
export function syncedRowsWhere(spec: RowIdentitySpec): string | null {
  if (!spec.localWhenNull && !spec.localUnlessFirst) return null;
  return `${quoteId(UID_COLUMN)} IS NOT NULL OR (${uidMissingWhere(spec)})`;
}

function quoteId(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Physical name of the birth fingerprint column of every minted table. */
export const BIRTH_FP_COLUMN = 'birth_fp';

const TASKS: RowIdentityRef['table'] = 'tasks_tasks';
const SESSIONS: RowIdentityRef['table'] = 'tasks_sessions';
const ACS: RowIdentityRef['table'] = 'tasks_task_acceptance_criteria';
const BRAIN_DECISIONS: RowIdentityRef['table'] = 'brain_decisions';
const DOCS_ATTACHMENTS: RowIdentityRef['table'] = 'docs_attachments';

/**
 * Brain text-keyed tables (T12894) in both scopes: minted from their
 * TEXT id and birth column, with creation facts no edit changes. Brain ids are
 * random (`O-`, `L-`, `P-` hex) or counter-allocated (`D####`, `SN-###`); a
 * counter id another device also allocated is held as a key collision on
 * receive, never merged (no display-id re-mint for brain ids yet).
 * `brain_attention.created_at` is INTEGER epoch ms (read as the birth as is).
 * `brain_session_narrative` is one row per session: natural on its session id.
 *
 * `birthFacts` are FROZEN for recipe v2 like every other entry.
 */
function brainTextKeyed(scope: TableScope): RowIdentitySpec[] {
  return [
    {
      table: BRAIN_DECISIONS,
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      birthFacts: ['type', 'decision'],
      refs: [
        { column: 'supersedes', table: BRAIN_DECISIONS },
        { column: 'superseded_by', table: BRAIN_DECISIONS },
      ],
      task: 'T12894',
    },
    {
      table: 'brain_patterns',
      kind: 'minted',
      key: ['id'],
      birth: 'extracted_at',
      birthFacts: ['type', 'pattern'],
      task: 'T12894',
    },
    {
      table: 'brain_learnings',
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      birthFacts: ['insight', 'source'],
      task: 'T12894',
    },
    {
      table: 'brain_observations',
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      birthFacts: ['type', 'title'],
      // T15772: the new owner link travels by uid. Preserve the established
      // project wire format, where observation ids travel verbatim (T13061).
      ...(scope === 'global'
        ? { refs: [{ column: 'superseded_by', table: 'brain_observations' }] }
        : {}),
      task: 'T12894',
    },
    {
      table: 'brain_page_nodes',
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      birthFacts: ['node_type', 'label'],
      task: 'T12894',
    },
    {
      table: 'brain_attention',
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      birthFacts: ['scope_kind', 'scope_id', 'content'],
      task: 'T12894',
    },
    {
      table: 'brain_backfill_runs',
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      birthFacts: ['kind', 'source', 'target_table'],
      task: 'T12894',
    },
    {
      table: 'brain_observations_staging',
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      birthFacts: ['source_table', 'source_id', 'sweep_run_id', 'action'],
      task: 'T12894',
    },
    {
      table: 'brain_promotion_log',
      kind: 'minted',
      key: ['id'],
      birth: 'decided_at',
      birthFacts: ['observation_id', 'from_tier', 'to_tier'],
      task: 'T12894',
    },
    {
      table: 'brain_transcript_events',
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      birthFacts: ['session_id', 'seq', 'role', 'block_type'],
      task: 'T12894',
    },
    {
      table: 'brain_session_narrative',
      kind: 'natural',
      key: ['session_id'],
      task: 'T12894',
    },
  ];
}

/**
 * Brain natural-composite-key tables (T12895): a UUIDv8 over the primary key,
 * so every device derives the same uid for the same edge or link.
 *
 * - `brain_page_edges` keys on its RAW node ids, not on `brain_page_nodes`
 *   uids: about 93% of edges point at ids with no page-node row (code symbols,
 *   tasks), so a node reference would hash `dangling:<id>` until the node
 *   appears, and an edge filled before the node versus after it would get two
 *   uids for one edge. Node ids are themselves natural (`<type>:<source-id>`),
 *   so the raw key is stable across devices. Edges are directed, and so are
 *   the two rows of a `co_retrieved`/`contradicts` pair stored both ways: no
 *   symmetric rule, both rows keep their own uid and a merge unions them.
 * - `brain_memory_links.memory_id` is polymorphic (by `memory_type`), so it
 *   stays raw; `task_id` follows the task's uid where the store has tasks
 *   (project scope). The global store has no tasks table: raw there.
 * - `tasks_brain_release_links` (project only): both ids are soft and
 *   polymorphic, so raw (a release id is device-local since T12914).
 */
function brainNaturalKeyed(scope: TableScope): RowIdentitySpec[] {
  return [
    {
      table: 'brain_page_edges',
      kind: 'natural',
      key: ['from_id', 'to_id', 'edge_type'],
      task: 'T12895',
    },
    {
      table: 'brain_memory_links',
      kind: 'natural',
      key: ['memory_type', 'memory_id', 'task_id', 'link_type'],
      ...(scope === 'project' ? { keyRefs: [{ column: 'task_id', table: TASKS }] } : {}),
      task: 'T12895',
    },
    // Project only: the join exists in the project store alone. Its INTEGER id
    // is a local key (captureTableDef keeps it off the wire); observation ids
    // are random, so the observation side stays raw (T12896).
    ...(scope === 'project'
      ? [
          {
            table: 'brain_task_observations',
            kind: 'natural' as const,
            key: ['observation_id', 'task_id'],
            keyRefs: [{ column: 'task_id', table: TASKS }],
            task: 'T12896',
          },
        ]
      : []),
  ];
}

/**
 * Sticky notes and their tags, the same in both scopes. `SN-###` ids are
 * counter-allocated, so notes are minted; a tag follows its note's uid. The
 * project tables joined the sync set once the twin collapse's degraded-mode
 * shadow of `brain_sticky_tags` carried every column (T12535).
 */
function brainSticky(): RowIdentitySpec[] {
  return [
    {
      table: 'brain_sticky_notes',
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      birthFacts: ['content'],
      task: 'T12894',
    },
    {
      table: 'brain_sticky_tags',
      kind: 'natural',
      key: ['sticky_id', 'tag'],
      keyRefs: [{ column: 'sticky_id', table: 'brain_sticky_notes' }],
      task: 'T12895',
    },
  ];
}

const PLAYBOOK_RUNS: RowIdentityRef['table'] = 'tasks_playbook_runs';

/**
 * Playbook runs and their HITL approvals (T12535), project scope only. Both
 * ids are random UUIDs minted once, so each is a natural key as it is; the
 * approval's run travels as the run's uid. The bare twins are frozen by the
 * twin collapse and never written.
 */
function playbooks(): RowIdentitySpec[] {
  return [
    { table: PLAYBOOK_RUNS, kind: 'natural', key: ['run_id'], task: 'T12535' },
    {
      table: 'tasks_playbook_approvals',
      kind: 'natural',
      key: ['approval_id'],
      refs: [{ column: 'run_id', table: PLAYBOOK_RUNS }],
      task: 'T12535',
    },
  ];
}

const RETRIEVAL_LOG: RowIdentityRef['table'] = 'brain_retrieval_log';
const PLASTICITY_EVENTS: RowIdentityRef['table'] = 'brain_plasticity_events';

/**
 * Brain tables keyed by an INTEGER AUTOINCREMENT id (T12896), the same in both
 * scopes. The id numbers from 1 on every device, so it is a LOCAL key: it never
 * travels (`captureTableDef` keeps an INTEGER PRIMARY KEY off the wire) and a
 * received row gets the next local id; integer references between these
 * tables travel as uids (`refs`). Spec §4: minted, append-only, with a frozen
 * content list per table.
 *
 * - Append-only (insert, plus the retention prune's deletes; never updated):
 *   plasticity events, weight history, modulators, consolidation events and
 *   usage log. Their uid hashes the frozen `content`, and `birthFacts` repeat
 *   it, as AC history does.
 * - `brain_retrieval_log` is minted but NOT append-only: the session reward
 *   pass labels `reward_signal` after the insert (`brain-stdp.ts`), and an
 *   append-only row keeps no undo image for an update.
 * - `brain_memory_trees` is not here: it is derived (team-lead decision
 *   2026-10-10). The surprisal pass deletes and rebuilds the whole tree every
 *   cycle, so each device recomputes it from the synced observations, as
 *   `brain_observations.tree_id` already is (ops strip it).
 *
 * `content` and `birthFacts` are FROZEN for recipe v2 like every other entry.
 */
function brainIntegerKeyed(): RowIdentitySpec[] {
  return [
    {
      table: RETRIEVAL_LOG,
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      birthFacts: ['query', 'source', 'session_id', 'retrieval_order'],
      task: 'T12896',
    },
    {
      table: PLASTICITY_EVENTS,
      kind: 'minted',
      key: ['id'],
      birth: 'timestamp',
      content: ['source_node', 'target_node', 'kind', 'delta_w', 'session_id'],
      birthFacts: ['source_node', 'target_node', 'kind', 'delta_w', 'session_id'],
      refs: [{ column: 'retrieval_log_id', table: RETRIEVAL_LOG }],
      task: 'T12896',
    },
    {
      table: 'brain_weight_history',
      kind: 'minted',
      key: ['id'],
      birth: 'changed_at',
      content: ['edge_from_id', 'edge_to_id', 'edge_type', 'event_kind', 'delta_weight'],
      birthFacts: ['edge_from_id', 'edge_to_id', 'edge_type', 'event_kind', 'delta_weight'],
      refs: [
        { column: 'source_plasticity_event_id', table: PLASTICITY_EVENTS },
        { column: 'retrieval_log_id', table: RETRIEVAL_LOG },
      ],
      task: 'T12896',
    },
    {
      table: 'brain_modulators',
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      content: ['modulator_type', 'valence', 'source_event_id', 'session_id'],
      birthFacts: ['modulator_type', 'valence', 'source_event_id', 'session_id'],
      task: 'T12896',
    },
    {
      table: 'brain_consolidation_events',
      kind: 'minted',
      key: ['id'],
      birth: 'started_at',
      content: ['trigger', 'session_id', 'step_results_json'],
      birthFacts: ['trigger', 'session_id', 'step_results_json'],
      task: 'T12896',
    },
    {
      table: 'brain_usage_log',
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      content: ['entry_id', 'task_id', 'used', 'outcome'],
      birthFacts: ['entry_id', 'task_id', 'used', 'outcome'],
      task: 'T12896',
    },
  ];
}

const PIPELINES: RowIdentityRef['table'] = 'tasks_lifecycle_pipelines';
const STAGES: RowIdentityRef['table'] = 'tasks_lifecycle_stages';
const RELEASES: RowIdentityRef['table'] = 'tasks_releases';
const PULL_REQUESTS: RowIdentityRef['table'] = 'tasks_pull_requests';
const COMMITS: RowIdentityRef['table'] = 'tasks_commits';

/**
 * Lifecycle, release, PR and commit tables (T12914), project scope only.
 *
 * - Natural on `id` where the writer derives the id from the entity alone
 *   (`pipeline-<task>` or `<task>`, `<pipeline>_<stage>` or
 *   `stage-<task>-<stage>`, `gate-<task>-<stage>-<gate>`), so two devices
 *   that record the same entity derive one uid and merge field by field. A
 *   sha is a natural key as is.
 * - Minted where the id is random or clock-made (evidence, transitions).
 * - `tasks_releases` is natural on its UNIQUE `version`: the id embeds the
 *   path-derived project hash, which differs per device, so keying on it
 *   would void one device's row on the UNIQUE version index. `id` is a local
 *   key (a received release takes its uid as id); every reader and writer
 *   finds a release by version. The same holds for ids built from it or from
 *   the hash: `tasks_pull_requests` (`<projectHash>:<pr>`) is natural on
 *   (repo, number) and `tasks_release_changes` (a hash over the release id)
 *   on (release, task, change type), each with a local `id` that reconcile
 *   looks up before minting one.
 * - `tasks_release_changesets` is natural on (release, changeset slug): plan
 *   rewrites the set with fresh random ids on every run, so a re-plan on
 *   either device lands on the same rows.
 * - Hard FK columns (stage → pipeline, … → release, … → PR, … → commit)
 *   travel as uids, so a child of a parent deleted elsewhere is a dangling
 *   ref, never an orphan. Soft ids (`task_id`, `epic_id`, `pr_id`, the
 *   `commit_sha` of PR and release commits) stay raw, as
 *   `tasks_brain_release_links` does: a target that never syncs must not hold
 *   the row pending. A NULL task id (a legacy orphaned link or change) keeps
 *   its row local (`localWhenNull`): two of them would share one uid.
 *
 * `birthFacts` are FROZEN for recipe v2 like every other entry.
 */
function lifecycleReleaseGit(): RowIdentitySpec[] {
  return [
    { table: PIPELINES, kind: 'natural', key: ['id'], task: 'T12914' },
    {
      table: STAGES,
      kind: 'natural',
      key: ['id'],
      refs: [{ column: 'pipeline_id', table: PIPELINES }],
      task: 'T12914',
    },
    {
      table: 'tasks_lifecycle_gate_results',
      kind: 'natural',
      key: ['id'],
      refs: [{ column: 'stage_id', table: STAGES }],
      task: 'T12914',
    },
    {
      table: 'tasks_lifecycle_evidence',
      kind: 'minted',
      key: ['id'],
      birth: 'recorded_at',
      birthFacts: ['uri', 'type'],
      refs: [{ column: 'stage_id', table: STAGES }],
      task: 'T12914',
    },
    {
      table: 'tasks_lifecycle_transitions',
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      birthFacts: ['from_stage_id', 'to_stage_id', 'transition_type'],
      refs: [
        { column: 'pipeline_id', table: PIPELINES },
        { column: 'from_stage_id', table: STAGES },
        { column: 'to_stage_id', table: STAGES },
      ],
      task: 'T12914',
    },
    { table: RELEASES, kind: 'natural', key: ['version'], localKey: 'id', task: 'T12914' },
    {
      table: 'tasks_release_commits',
      kind: 'natural',
      key: ['release_id', 'commit_sha'],
      keyRefs: [{ column: 'release_id', table: RELEASES }],
      task: 'T12914',
    },
    {
      table: 'tasks_release_changes',
      kind: 'natural',
      key: ['release_id', 'task_id', 'change_type'],
      keyRefs: [{ column: 'release_id', table: RELEASES }],
      localWhenNull: ['task_id'],
      localKey: 'id',
      task: 'T12914',
    },
    {
      table: 'tasks_release_changesets',
      kind: 'natural',
      key: ['release_id', 'changeset_id'],
      keyRefs: [{ column: 'release_id', table: RELEASES }],
      localKey: 'id',
      task: 'T12914',
    },
    {
      table: 'tasks_release_artifacts',
      kind: 'natural',
      key: ['release_id', 'artifact_type', 'identifier'],
      keyRefs: [{ column: 'release_id', table: RELEASES }],
      task: 'T12914',
    },
    {
      table: PULL_REQUESTS,
      kind: 'natural',
      key: ['repo_url', 'pr_number'],
      localKey: 'id',
      task: 'T12914',
    },
    {
      table: 'tasks_pr_commits',
      kind: 'natural',
      key: ['pr_id', 'commit_sha'],
      keyRefs: [{ column: 'pr_id', table: PULL_REQUESTS }],
      task: 'T12914',
    },
    {
      table: 'tasks_pr_tasks',
      kind: 'natural',
      key: ['pr_id', 'task_id', 'link_kind'],
      keyRefs: [{ column: 'pr_id', table: PULL_REQUESTS }],
      localWhenNull: ['task_id'],
      task: 'T12914',
    },
    { table: COMMITS, kind: 'natural', key: ['sha'], task: 'T12914' },
    {
      table: 'tasks_commit_files',
      kind: 'natural',
      key: ['commit_sha', 'path'],
      keyRefs: [{ column: 'commit_sha', table: COMMITS }],
      task: 'T12914',
    },
    {
      table: 'tasks_task_commits',
      kind: 'natural',
      key: ['task_id', 'commit_sha', 'link_kind'],
      keyRefs: [{ column: 'commit_sha', table: COMMITS }],
      localWhenNull: ['task_id'],
      task: 'T12914',
    },
  ];
}

/**
 * The logs every command writes (T13777), project scope. Portable, so every
 * vault snapshot lists them; without row identity the change journal never
 * carried them, and a journal checkpoint could not account for their rows on
 * any real store (T12999 staging, 2026-10-16).
 *
 * - `tasks_audit_log`: both audits (task mutations, and since T13777 part 2
 *   the dispatch audit, which the twin collapse drains out of the bare
 *   `audit_log`), natural over the id (a UUID, or `log-<ms>-<hex>`) with no
 *   refs: task and session ids stay raw. The uid is a pure function of the id,
 *   so a drained row keeps it. The bare `audit_log` stays exempt as a drained
 *   twin, as `token_usage` does.
 * - `tasks_token_usage`: a UUID id, so natural over it. Its session and task
 *   ids are soft (a session or task that never syncs must not hold the row
 *   pending) and stay raw. The bare `token_usage` drains into it (T13115) and
 *   stays exempt as a twin.
 * - `tasks_session_handoff_entries`: one write-once row per session, keyed by
 *   its INTEGER id locally (which never travels), so natural over the session
 *   it belongs to: a hard FK, so it travels as the session's uid. Its
 *   write-once guard covers the content columns only, so the uid can be filled.
 *   The legacy DDL has no UNIQUE on the session, so the first row of a session
 *   (earliest `created_at`, then lowest id) takes the uid and a later one stays
 *   local (`localUnlessFirst`): a duplicate never wedges the fill.
 */
function commandLogs(): RowIdentitySpec[] {
  return [
    { table: 'tasks_audit_log', kind: 'natural', key: ['id'], task: 'T13777' },
    { table: 'tasks_token_usage', kind: 'natural', key: ['id'], task: 'T13777' },
    {
      table: 'tasks_session_handoff_entries',
      kind: 'natural',
      key: ['session_id'],
      keyRefs: [{ column: 'session_id', table: SESSIONS }],
      localUnlessFirst: ['created_at', 'id'],
      task: 'T13777',
    },
  ];
}

/**
 * Declared row identity, per scope. Every syncing table is either declared
 * here or exempt with a reason in {@link ROW_IDENTITY_EXEMPT} (T12897); the
 * row-identity coverage gate fails on a table in neither.
 *
 * Tables whose bare twin is still the live write target (attachments, ADRs,
 * token usage, …) are declared when their twin collapse lands (spec §10).
 *
 * `content` and `birthFacts` lists are FROZEN for recipe v1: changing one is a
 * new recipe version, never an edit here.
 */
export const ROW_IDENTITY: Readonly<Record<TableScope, readonly RowIdentitySpec[]>> = {
  project: [
    {
      // T16589: a parent goal's key is the same on every device, so it stays raw.
      table: 'tasks_goal',
      kind: 'natural',
      key: ['idempotency_key'],
      task: 'T16589',
    },
    {
      table: 'tasks_goal_file',
      kind: 'natural',
      key: ['id'],
      task: 'T16589',
    },
    {
      table: 'tasks_goal_wait',
      kind: 'natural',
      key: ['wait_id'],
      task: 'T15869',
    },
    {
      table: 'tasks_goal_wait_outcome',
      kind: 'natural',
      key: ['event_id'],
      task: 'T15869',
    },
    {
      table: TASKS,
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      birthFacts: ['title', 'type'],
      displayId: true,
      refs: [
        { column: 'parent_id', table: TASKS },
        { column: 'session_id', table: SESSIONS },
        // T14267: a cancelled task's replacement follows a display-id re-mint.
        { column: 'replaced_by', table: TASKS },
      ],
      task: 'T12341',
    },
    {
      table: SESSIONS,
      kind: 'minted',
      key: ['id'],
      birth: 'started_at',
      birthFacts: ['name'],
      refs: [
        { column: 'current_task', table: TASKS },
        { column: 'previous_session_id', table: SESSIONS },
        { column: 'next_session_id', table: SESSIONS },
        { column: 'parent_session_id', table: SESSIONS },
      ],
      jsonArrayRefs: [
        { column: 'tasks_completed_json', table: TASKS },
        { column: 'tasks_created_json', table: TASKS },
      ],
      task: 'T12341',
    },
    {
      table: ACS,
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      birthFacts: ['text', '@ownerFp:task_id'],
      owners: [{ column: 'task_id', table: TASKS }],
      refs: [{ column: 'target_task_id', table: TASKS }],
      task: 'T12341',
    },
    {
      table: 'tasks_task_acceptance_criteria_history',
      kind: 'minted',
      key: ['id'],
      birth: 'recorded_at',
      content: ['ac_id', 'previous_text', 'reason'],
      // v2 (T12802): no @refFp: the criterion's fingerprint is unknowable when
      // it was gone before this row got its identity, so it made the value
      // depend on fill timing. ac_id is always known.
      birthFacts: ['ac_id', 'previous_text', 'reason'],
      storedRefUids: [{ column: 'ac_uid', from: 'ac_id', table: ACS }],
      task: 'T12341',
    },
    {
      table: 'tasks_evidence_ac_bindings',
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      // v2 (T12802): ac_id in place of @refFp:ac_uid and ac_text_hash. Both
      // were filled from the criterion, so a backfilled binding whose
      // criterion was already gone got a different value (see AC history).
      birthFacts: ['evidence_atom_id', 'binding_type', 'ac_id'],
      storedRefUids: [
        { column: 'ac_uid', from: 'ac_id', table: ACS },
        { column: 'ac_text_hash', from: 'ac_id', table: ACS, source: 'text_hash' },
      ],
      task: 'T12341',
    },
    {
      table: 'tasks_task_dependencies',
      kind: 'natural',
      key: ['task_id', 'depends_on'],
      keyRefs: [
        { column: 'task_id', table: TASKS },
        { column: 'depends_on', table: TASKS },
      ],
      task: 'T12341',
    },
    {
      table: 'tasks_task_relations',
      kind: 'natural',
      key: ['task_id', 'related_to', 'relation_type'],
      keyRefs: [
        { column: 'task_id', table: TASKS },
        { column: 'related_to', table: TASKS },
      ],
      // TASK_RELATION_TYPES (contracts/src/enums.ts): only `related` is a
      // symmetric association; blocks, duplicates, absorbs, fixes, extends,
      // supersedes and groups (grouper → member) are directional.
      symmetric: { column: 'relation_type', values: ['related'] },
      task: 'T12341',
    },
    {
      table: 'tasks_task_labels',
      kind: 'natural',
      key: ['task_id', 'label'],
      keyRefs: [{ column: 'task_id', table: TASKS }],
      task: 'T12341',
    },
    {
      table: 'tasks_task_operation_results',
      kind: 'natural',
      key: ['key'],
      task: 'T14981',
    },
    {
      // T15642: `supersedes` holds another record's UUID, the same on every device, so it stays raw.
      table: 'tasks_lead_records',
      kind: 'natural',
      key: ['id'],
      refs: [{ column: 'task_id', table: TASKS }],
      task: 'T15642',
    },
    {
      table: 'tasks_rpc_grant_usage',
      kind: 'natural',
      key: ['jti'],
      task: 'T14981',
    },
    {
      table: 'tasks_task_claim_reservations',
      kind: 'natural',
      key: ['task_id'],
      keyRefs: [{ column: 'task_id', table: TASKS }],
      task: 'T14981',
    },
    {
      // The uid IS the primary key: display-id-alias.ts computes it on write.
      table: 'tasks_display_id_aliases',
      kind: 'natural',
      // T12800: the reason is part of the key (collision-remint and
      // remint-assigned of one id and row are distinct facts).
      key: ['entity_table', 'display_id', 'entity_uid', 'reason'],
      task: 'T12341',
    },
    {
      // The uid IS the primary key: display-id-alias.ts computes it on write.
      table: 'tasks_uid_aliases',
      kind: 'natural',
      key: ['entity_table', 'old_uid', 'old_birth_fp'],
      task: 'T12341',
    },
    ...brainTextKeyed('project'),
    ...brainNaturalKeyed('project'),
    ...brainIntegerKeyed(),
    {
      table: 'tasks_brain_release_links',
      kind: 'natural',
      key: ['brain_entry_id', 'release_id', 'link_type'],
      task: 'T12895',
    },
    // CleoDocs schema re-key (T13354 · spec cleodocs-rearch-design §3/§10 ·
    // D11165): the conduit history family keys on the immutable doc row uid.
    {
      table: 'conduit_attachments',
      kind: 'minted',
      key: ['slug'],
      birth: 'created_at',
      birthFacts: ['conversation_id', 'from_agent_id'],
      // T14336: a doc's supersession names another doc by uid, and follows its re-key.
      uidRefs: [
        { column: 'supersedes_uid', table: 'conduit_attachments' },
        { column: 'superseded_by_uid', table: 'conduit_attachments' },
      ],
      task: 'T13354',
    },
    {
      // Append-only: version identity is the uid + parent_version_uid DAG;
      // the local UUIDv4 id never travels and cannot collide across devices.
      // attachment_uid / parent_version_uid already hold uids, so they travel
      // verbatim like conduit_doc_heads: `refs` map LOCAL keys (slug, id) and
      // sealed them as NULL on every peer (T13868).
      table: 'conduit_attachment_versions',
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      birthFacts: ['author_agent_id', 'content_hash'],
      // T14335: the doc uid follows the doc's re-key; T14336: the parent
      // follows a re-keyed version.
      uidRefs: [
        { column: 'attachment_uid', table: 'conduit_attachments' },
        { column: 'parent_version_uid', table: 'conduit_attachment_versions' },
      ],
      task: 'T13354',
    },
    {
      // Append-only: a revoke is a new row (tombstone), never an UPDATE/DELETE.
      // attachment_uid / version_uid hold uids and travel verbatim (T13868).
      table: 'conduit_attachment_approvals',
      kind: 'minted',
      key: ['id'],
      birth: 'created_at',
      birthFacts: ['reviewer_agent_id'],
      // T14335: the doc uid follows the doc's re-key; T14336: the reviewed
      // version follows a re-keyed version.
      uidRefs: [
        { column: 'attachment_uid', table: 'conduit_attachments' },
        { column: 'version_uid', table: 'conduit_attachment_versions' },
      ],
      task: 'T13354',
    },
    {
      // Natural over the pair: both devices derive one uid for one alias.
      table: 'conduit_doc_slug_aliases',
      kind: 'natural',
      key: ['slug', 'doc_uid'],
      task: 'T13354',
    },
    {
      // One projection row per doc; the key column already holds the doc uid.
      table: 'conduit_doc_heads',
      kind: 'natural',
      key: ['attachment_uid'],
      task: 'T13354',
    },
    {
      // Natural over the pair (spec §10): both devices derive one uid for one
      // link, so concurrent identical links coalesce on apply. The revoke is
      // a one-way tombstone latch on the same row, never a second row.
      table: 'decision_adr_links',
      kind: 'natural',
      key: ['decision_id', 'adr_slug'],
      task: 'T13359',
    },
    {
      // Natural over the slug: one migration receipt per doc, so a re-run on
      // either device coalesces onto the same row (the idempotency key).
      table: 'conduit_doc_migration_ledger',
      kind: 'natural',
      key: ['slug'],
      task: 'T13360',
    },
    {
      // Natural over the published triple: one ledger row per (owner, blob,
      // path), so a re-publish on either device coalesces onto the same row
      // (the idempotency key the T13362 upsert relies on).
      table: 'docs_publications',
      kind: 'natural',
      key: ['owner_id', 'blob_name', 'published_path'],
      task: 'T13362',
    },
    {
      // T12919: the doc registry. Natural on its content address: sha256 is
      // UNIQUE and no writer changes it (a new version is a new row), so two
      // devices that store the same bytes derive ONE uid and merge field by
      // field instead of one losing its row to the UNIQUE index. The random
      // UUIDv4 `id` is a local key that never travels (a received row takes
      // its uid as id); references to it travel as uids.
      table: DOCS_ATTACHMENTS,
      kind: 'natural',
      key: ['sha256'],
      localKey: 'id',
      refs: [
        { column: 'supersedes', table: DOCS_ATTACHMENTS },
        { column: 'superseded_by', table: DOCS_ATTACHMENTS },
      ],
      task: 'T12919',
    },
    {
      // Natural over the primary key, the attachment by its uid (its local id
      // differs per device), so a ref to a doc deleted elsewhere is held or
      // raised as a dangling ref, never written as an orphan. The owner id is
      // polymorphic (task, session, …) and stays raw (T13731).
      table: 'docs_attachment_refs',
      kind: 'natural',
      key: ['attachment_id', 'owner_type', 'owner_id'],
      keyRefs: [{ column: 'attachment_id', table: DOCS_ATTACHMENTS }],
      task: 'T12919',
    },
    ...lifecycleReleaseGit(),
    ...commandLogs(),
    ...brainSticky(),
    ...playbooks(),
  ],
  global: [
    ...brainTextKeyed('global'),
    ...brainNaturalKeyed('global'),
    ...brainIntegerKeyed(),
    ...brainSticky(),
    {
      // T12915: one agent per slug (`agent_id`, UNIQUE), and seed-install creates
      // the same slug on every machine, so the slug is the natural key. The
      // random text `id` is minted per device: a local key that never travels.
      table: 'agent_registry_agents',
      kind: 'natural',
      key: ['agent_id'],
      localKey: 'id',
      task: 'T12915',
    },
    // T13467 (uid spec D4 amended 2026-10-11): the credential tables are natural
    // on their non-secret identifiers, so the same credential held on two
    // devices is one row. Their INTEGER `id` is a local key; every other column
    // is sealed on the home stream (§2.7), never sent in the clear.
    {
      table: 'accounts',
      kind: 'natural',
      key: ['provider', 'label'],
      localKey: 'id',
      task: 'T13467',
    },
    {
      table: 'service_connections',
      kind: 'natural',
      key: ['provider', 'label'],
      localKey: 'id',
      task: 'T13467',
    },
    {
      table: 'service_configs',
      kind: 'natural',
      key: ['provider'],
      localKey: 'id',
      task: 'T13467',
    },
    {
      table: 'agent_service_grants',
      kind: 'natural',
      key: ['agent_id', 'service_connection_id'],
      keyRefs: [
        { column: 'agent_id', table: 'agent_registry_agents' },
        { column: 'service_connection_id', table: 'service_connections' },
      ],
      task: 'T13467',
    },
    // The Nexus audit log (T13777): a UUID id, so natural over it; the
    // project and session ids are soft and stay raw.
    { table: 'nexus_audit_log', kind: 'natural', key: ['id'], task: 'T13777' },
  ],
};

/**
 * Tables that exist only to support row identity (added by the uid migration
 * itself). A replay of a store from before that migration leaves them out,
 * with the identity columns (`fingerprint-store.mjs --omit-row-identity`).
 * Includes the local-only AC uid graveyard (spec §6.5).
 */
export const ROW_IDENTITY_TABLES: Readonly<Record<TableScope, readonly string[]>> = {
  project: [
    'tasks_display_id_aliases',
    'tasks_uid_aliases',
    'tasks_ac_uid_graveyard',
    'tasks_row_identity_meta',
    'tasks_identity_quarantine',
  ],
  global: [],
};

/**
 * Why a syncing table syncs without declared row identity (T12897).
 *
 * - `planned` — a filed task gives the table its uid; it syncs without one
 *   until then.
 * - `twin-collapse` — one of a live exodus twin pair that both sync, or a
 *   table the collapse must change first; the uid goes on the survivor once
 *   T12535 collapses the pair (spec §10).
 * - `not-row-replicated` — the table does not travel as rows at all.
 *
 * @task T12897
 */
export type RowIdentityExemptionCategory = 'planned' | 'twin-collapse' | 'not-row-replicated';

/**
 * A syncing table's declared reason for having no {@link ROW_IDENTITY} entry.
 *
 * @task T12897
 */
export interface RowIdentityExemption {
  /** Kind of reason. */
  readonly category: RowIdentityExemptionCategory;
  /** Why the table syncs without row identity, and what ends the exemption. */
  readonly reason: string;
  /** The task that ends the exemption; it must exist and be open. */
  readonly task: string;
}

const TWIN: RowIdentityExemption = {
  category: 'twin-collapse',
  reason:
    'one of a live exodus twin pair (store/exodus/table-name-map.ts) whose twins both sync; row identity is declared on the survivor when the pair collapses (spec §10)',
  task: 'T12535',
};

/** A cluster of tables whose row identity one filed task plans (#1764 review M2). */
function cluster(task: string): RowIdentityExemption {
  return {
    category: 'planned',
    reason: `uid scheme not designed yet; rows merge on their local primary key until ${task} lands`,
    task,
  };
}

const CONDUIT = cluster('T12913');
const NEXUS_REGISTRY = cluster('T12916');
const SKILLS = cluster('T12917');
const PROJECT_MISC = cluster('T12920');

function exempt(
  tables: readonly string[],
  exemption: RowIdentityExemption,
): Record<string, RowIdentityExemption> {
  return Object.fromEntries(tables.map((table) => [table, exemption]));
}

/**
 * Bare tables the twin collapse DRAINS into their prefixed twin (T13115,
 * T13777, T14399), bare name → twin name. Kept here, a module every open already loads, so
 * the bare-twin strand check (`sync/flags.ts`) adds nothing to the CLI's
 * startup graph (gate 39).
 *
 * A drained bare table is the inbox of rows an older build writes: every open
 * moves them into the twin losslessly, and a row the drain must leave behind
 * is reported by `cleo doctor twin-collapse`. So its rows are never a legacy
 * strand that should refuse capture or sealing: the next open carries them.
 *
 * @task T13777
 */
export const DRAINED_TWINS: Readonly<Record<string, string>> = {
  token_usage: 'tasks_token_usage',
  audit_log: 'tasks_audit_log',
  agent_error_log: 'tasks_agent_error_log',
};

/**
 * Every syncing table WITHOUT a {@link ROW_IDENTITY} entry, with the reason it
 * syncs without one. A syncing table in neither place fails the row-identity
 * coverage gate (`scripts/lint-row-identity-coverage.mjs` against the
 * classification registry, `__tests__/row-identity-gate.test.ts` against
 * fresh stores), and so does an exemption whose table is declared, no longer
 * exists or no longer syncs. Declaring a table drops its exemption in the
 * same change.
 *
 * @task T12897
 */
export const ROW_IDENTITY_EXEMPT: Readonly<
  Record<TableScope, Readonly<Record<string, RowIdentityExemption>>>
> = {
  project: {
    // Both twins of each pair. brain_session_narrative (twin of
    // session_narrative) and brain_observations_staging already have a uid
    // plan (T12894), so only their bare sides wait on the collapse.
    ...exempt(
      [
        'adr_relations',
        'tasks_adr_relations',
        'adr_task_links',
        'tasks_adr_task_links',
        'agent_error_log',
        'tasks_agent_error_log',
        'architecture_decisions',
        'tasks_architecture_decisions',
        'audit_log',
        'experiments',
        'tasks_experiments',
        'manifest_entries',
        'docs_manifest_entries',
        'pipeline_manifest',
        'docs_pipeline_manifest',
        'token_usage',
        'warp_chains',
        'tasks_warp_chains',
        'warp_chain_instances',
        'tasks_warp_chain_instances',
        'session_narrative',
      ],
      TWIN,
    ),
    brain_v2_candidate: {
      category: 'twin-collapse',
      reason:
        'pre-T1402 name of brain_observations_staging; dropped by the twin collapse, never given a uid',
      task: 'T12535',
    },
    ...exempt(
      [
        'conduit_conversations',
        'conduit_message_pins',
        'conduit_messages',
        'conduit_project_agent_refs',
        'conduit_topic_message_acks',
        'conduit_topic_messages',
        'conduit_topic_subscriptions',
        'conduit_topics',
      ],
      CONDUIT,
    ),
    ...exempt(
      [
        'nexus_relation_weights',
        'pi_session_entries',
        'pi_session_leaf',
        'schedules',
        'selfimprove_dhq',
        'tasks_acceptance_projection_dirty',
        'tasks_acceptance_projection_state',
        'tasks_agent_credentials',
        'tasks_external_task_links',
        'tasks_task_work_history',
      ],
      PROJECT_MISC,
    ),
  },
  global: {
    ...exempt(
      [
        'nexus_devices',
        'nexus_project_git_state',
        'nexus_project_id_aliases',
        'nexus_project_locations',
        'nexus_project_registry',
        'nexus_sigils',
        'nexus_user_profile',
      ],
      NEXUS_REGISTRY,
    ),
    ...exempt(
      ['skills_skill_patches', 'skills_skill_reviews', 'skills_skill_usage', 'skills_skills'],
      SKILLS,
    ),
  },
};

/**
 * The exemption count per scope. Only ever lowered: a change that declares
 * tables lowers it in the same change, so the allowance cannot be spent again,
 * and a new syncing table is declared rather than exempted unless the change
 * raises this on purpose.
 *
 * Since T12894 declared the brain text-keyed tables (11 project, 12 global),
 * T12895 the brain natural-key tables (3 project, 3 global) and T12896 the
 * brain integer-keyed tables (6 project, 6 global), T12915 declared the
 * agent registry (1 global; 6 more reclassified derived or local-only),
 * T13354 declared the re-keyed conduit doc family (5 project, dropping 4
 * exemptions — contributors became derived and not syncing), T13467 the
 * credential tables (4 global), and T12919 the doc registry and its refs
 * (2 project; docs_wikilinks became derived and not syncing), and T13729
 * reclassified brain_embeddings derived in both scopes (owner decision
 * 2026-10-14: vectors are a local cache), closing the T12918 blob exemption,
 * and T12914 the lifecycle, release, PR and commit tables (16 project),
 * and T13777 declared the command logs (3 project: the audit log, token
 * usage, handoff entries; 1 global: the Nexus audit log),
 * and T12535 the project sticky tables and the playbook tables (2 + 4
 * project: the bare playbook twins became frozen-legacy and not syncing)
 * ({@link rowIdentityExemptionSummary} prints the live numbers):
 *
 * | category             | task   | project | global |
 * |----------------------|--------|---------|--------|
 * | planned              | T12894 | 0       | 0      |
 * | planned              | T12895 | 0       | 0      |
 * | planned              | T12896 | 2       | 1      |
 * | planned (conduit)    | T12913 | 8       | 0      |
 * | planned (lifecycle…) | T12914 | 0       | 0      |
 * | planned (nexus)      | T12916 | 0       | 7      |
 * | planned (skills)     | T12917 | 0       | 4      |
 * | planned (misc)       | T12920 | 11      | 0      |
 * | twin-collapse        | T12535 | 22      | 0      |
 * | total                |        | 41      | 11     |
 *
 * @task T12897
 */
export const ROW_IDENTITY_EXEMPT_PINNED: Readonly<Record<TableScope, number>> = {
  project: 41,
  global: 11,
};

/**
 * sha256 of each scope's sorted exempt table names
 * ({@link rowIdentityExemptDigest}), pinned with the count so swapping one
 * exempt table for another fails too (#1764 review L4). Update it in the same
 * change that drops an exemption; the gate prints the new value.
 *
 * @task T12897
 */
export const ROW_IDENTITY_EXEMPT_NAMES_SHA256: Readonly<Record<TableScope, string>> = {
  project: '7084ba7ec76d64abe52b5b1e1cbade75708d43814b82b215f4d2156a8f1ca530',
  global: '2c46fe6fed00b5e15dc9323b48d448d51d2f475fe6c9480703830efb0dc63cfb',
};

/**
 * sha256 (hex) of a set of table names, sorted and newline-joined.
 *
 * @param names - Table names.
 * @returns The hex digest.
 * @task T12897
 */
export function rowIdentityExemptDigest(names: Iterable<string>): string {
  return createHash('sha256')
    .update([...names].sort().join('\n'))
    .digest('hex');
}

/**
 * Exemption counts of one scope, by category and by `category task`.
 *
 * @param scope - Store scope.
 * @returns `total`, `byCategory` and `byTask` (key `<category> <task>`),
 *   keys sorted.
 * @task T12897
 */
export function rowIdentityExemptionSummary(scope: TableScope): {
  total: number;
  byCategory: Record<string, number>;
  byTask: Record<string, number>;
} {
  const byCategory: Record<string, number> = {};
  const byTask: Record<string, number> = {};
  const exemptions = Object.values(ROW_IDENTITY_EXEMPT[scope]);
  for (const { category, task } of exemptions) {
    byCategory[category] = (byCategory[category] ?? 0) + 1;
    byTask[`${category} ${task}`] = (byTask[`${category} ${task}`] ?? 0) + 1;
  }
  const sorted = (o: Record<string, number>) =>
    Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
  return { total: exemptions.length, byCategory: sorted(byCategory), byTask: sorted(byTask) };
}

/**
 * One problem the row-identity coverage gate reports.
 *
 * - `missing` — a syncing table with neither a declared uid nor an exemption.
 * - `stale` — an exemption whose table is not a syncing table (gone, or
 *   reclassified to a class that does not sync).
 * - `declared` — an exemption whose table is also declared.
 * - `invalid` — an exemption without a reason or a `T<digits>` task.
 * - `pinned` — the exemption count or the digest of the exempt names differs
 *   from its pin.
 *
 * @task T12897
 */
export interface RowIdentityCoverageProblem {
  readonly kind: 'missing' | 'stale' | 'declared' | 'invalid' | 'pinned';
  readonly table?: string;
  readonly message: string;
}

/**
 * Check that every syncing table is declared or exempt, and that every
 * exemption still names an undeclared syncing table. Pure: the caller supplies
 * the syncing set (from the classification registry or a physical store).
 *
 * @param input - `syncing`: the scope's syncing tables; `declared`: tables
 *   with a {@link ROW_IDENTITY} entry; `exempt`: the scope's exemptions;
 *   `pinned`: the expected exemption count (omit to skip); `pinnedDigest`:
 *   the expected {@link rowIdentityExemptDigest} of the exempt names (omit to
 *   skip); `mayBeAbsent`:
 *   exempt tables allowed to be missing from `syncing` (a fresh store leaves
 *   out optional-transient tables).
 * @returns The problems; empty when every syncing table is covered.
 * @task T12897
 */
export function checkRowIdentityCoverage(input: {
  readonly syncing: Iterable<string>;
  readonly declared: Iterable<string>;
  readonly exempt: Readonly<Record<string, RowIdentityExemption>>;
  readonly pinned?: number;
  readonly pinnedDigest?: string;
  readonly mayBeAbsent?: Iterable<string>;
}): RowIdentityCoverageProblem[] {
  const syncing = new Set(input.syncing);
  const declared = new Set(input.declared);
  const mayBeAbsent = new Set(input.mayBeAbsent ?? []);
  const problems: RowIdentityCoverageProblem[] = [];
  for (const table of [...syncing].sort()) {
    if (!declared.has(table) && !Object.hasOwn(input.exempt, table)) {
      problems.push({
        kind: 'missing',
        table,
        message: `${table} syncs with neither a ROW_IDENTITY entry nor a ROW_IDENTITY_EXEMPT reason`,
      });
    }
  }
  const exemptTables = Object.keys(input.exempt).sort();
  for (const table of exemptTables) {
    const exemption = input.exempt[table];
    if (declared.has(table)) {
      problems.push({
        kind: 'declared',
        table,
        message: `${table} is declared in ROW_IDENTITY; drop its exemption`,
      });
    } else if (!syncing.has(table) && !mayBeAbsent.has(table)) {
      problems.push({
        kind: 'stale',
        table,
        message: `${table} is exempt but is not a syncing table (gone or reclassified); drop its exemption`,
      });
    }
    if (!exemption?.reason.trim() || !/^T\d+$/.test(exemption.task)) {
      problems.push({
        kind: 'invalid',
        table,
        message: `${table}: an exemption needs a reason and a T<digits> task`,
      });
    }
  }
  if (input.pinned !== undefined && exemptTables.length !== input.pinned) {
    problems.push({
      kind: 'pinned',
      message:
        exemptTables.length > input.pinned
          ? `${exemptTables.length} exemptions, pinned at ${input.pinned}: declare the new table's row identity instead of exempting it`
          : `${exemptTables.length} exemptions, pinned at ${input.pinned}: lower ROW_IDENTITY_EXEMPT_PINNED to ${exemptTables.length}`,
    });
  }
  if (input.pinnedDigest !== undefined && exemptTables.length === input.pinned) {
    const digest = rowIdentityExemptDigest(exemptTables);
    if (digest !== input.pinnedDigest) {
      problems.push({
        kind: 'pinned',
        message: `the exempt table names changed at the same count (a swap): their digest is ${digest}, pinned ${input.pinnedDigest}. Declare the new table instead; if the change is a reviewed reclassification, update ROW_IDENTITY_EXEMPT_NAMES_SHA256`,
      });
    }
  }
  return problems;
}

/**
 * The declared identity of a table, or `undefined` when it has none (yet).
 *
 * @param scope - Store scope.
 * @param table - Physical table name.
 * @returns The spec, or `undefined`.
 */
export function rowIdentitySpec(scope: TableScope, table: string): RowIdentitySpec | undefined {
  return ROW_IDENTITY[scope].find((spec) => spec.table === table);
}

/**
 * The identity columns of a table: `uid`, `birth_fp` (minted tables) and its
 * stored reference facts. Replay comparisons of a store before and after the
 * uid migration leave these out (`fingerprint-store.mjs --omit-row-identity`).
 *
 * @param scope - Store scope.
 * @param table - Physical table name.
 * @returns Column names; empty for an undeclared table.
 */
export function rowIdentityColumns(scope: TableScope, table: string): string[] {
  const spec = rowIdentitySpec(scope, table);
  if (!spec) return [];
  return [
    UID_COLUMN,
    ...(spec.kind === 'minted' ? [BIRTH_FP_COLUMN] : []),
    ...(spec.storedRefUids ?? []).map((ref) => ref.column),
  ];
}

/** A table whose local key is a counter display id. */
export interface DisplayKeyTable {
  /** The key column. */
  readonly column: string;
  /** Prefix of the counter (`T`, `D`, `SN-`). */
  readonly prefix: string;
  /** Minimum digits (zero-padded). */
  readonly width: number;
}

/** Tables whose key the origin re-mints (T13405). */
export const DISPLAY_KEYS: Readonly<Record<string, DisplayKeyTable>> = {
  tasks_tasks: { column: 'id', prefix: 'T', width: 3 },
  brain_decisions: { column: 'id', prefix: 'D', width: 3 },
  brain_sticky_notes: { column: 'id', prefix: 'SN-', width: 3 },
};

/**
 * What an own row carries behind its number while a row that won the number
 * holds it (T16060): `T005~held`. It lasts from the apply that places the row
 * to the re-mint right after it, or to a later sync when that one is cut off.
 */
export const HELD_KEY_SUFFIX = '~held';

/** The table whose rows hold a place, unique per task. */
export const CRITERIA = 'tasks_task_acceptance_criteria';

/** Parked ordinals of one place are this far apart; no task has as many criteria. */
export const PARK_STEP = 1_000_000;

/**
 * The place a criterion's stored or sealed ordinal stands for (T16060).
 *
 * `UNIQUE(task_id, ordinal)` gives a place to one criterion, but two devices
 * can give it to two while offline. A place is therefore never a reason to
 * refuse or hold a write. The merge knows the place the newest write gave each
 * criterion; the store shows it there, or parks it off the list while a
 * criterion with a better claim has that place. A parked ordinal is negative
 * and still tells the place, so which criterion is shown where depends only on
 * the merged rows, never on the order they came in. The device that finds one
 * parked then writes it a free place.
 *
 * @param ordinal - The ordinal.
 * @returns The place.
 */
export function placeOf(ordinal: number): number {
  return ordinal < 0 ? -ordinal % PARK_STEP : ordinal;
}

/**
 * The counter display-key column of `table`, or null when its key is not a
 * counter (T13405).
 *
 * @param table - A sync-set table.
 * @returns The key column, or null.
 */
export function displayKeyColumn(table: string): string | null {
  return DISPLAY_KEYS[table]?.column ?? null;
}
