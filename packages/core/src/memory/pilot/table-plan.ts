/**
 * Where every memory and document table lives while CLEO's memory is piloted
 * in AKB. The pilot is synthetic and off by default; nothing reads this plan
 * outside it.
 *
 * Keyed on physical names, like the replication registry
 * (`store/table-classification.ts`), which answers what it already knows:
 * which tables exist, which are frozen copies, and which are index shadows.
 * Every other table is named here one by one, so a new table has no plan until
 * someone decides, even when the registry already classifies it. The test over
 * freshly created stores fails on a table without a plan.
 *
 * @task T16114
 * @epic T14723
 * @see docs store `akb-memory-pilot-design`
 * @module memory/pilot/table-plan
 */

import type {
  MemoryDateForm,
  MemoryTableHome,
  MemoryTablePlan,
  TableScope,
} from '@cleocode/contracts';
import { timestampColumns } from '../../store/sync/timestamp-canon.js';
import { classifyTable } from '../../store/table-classification.js';

const stays = (reason: string): MemoryTableHome => ({ home: 'sqlite', reason });
const privateText = (what: string): MemoryTableHome =>
  stays(`${what}: private, and by default AKB cannot erase from a project or shared space`);
const rebuiltBy = (module: string, fn: string, needs?: string): MemoryTableHome => ({
  home: 'derived',
  rebuild: { module, fn, ...(needs === undefined ? {} : { needs }) },
});

const CARRIED: MemoryTableHome = { home: 'carried' };
const LEARNING = stays(
  'learning state: SQL joins it with live memory rows and rewrites it in place',
);
const RUN_LEDGER = stays('a ledger of maintenance runs over the memory rows');
const ONE_DEVICE = stays('state of one device or of one database file');
const DOCUMENT_RULES = stays('the document store resolves and enforces it');
const MESSAGING = stays('messages between agents belong to the messaging domain');
const ADR_INDEX = stays('the ADR index of the task store; the text of an ADR is a document');
const NARRATIVE_TEXT = privateText('a rolling summary of the conversation');
const SESSION_TEXT = privateText('session notes, handoffs and directives in free text');
const RELEASES = stays('the release ledger');
const OTHER_DOMAIN = stays('another domain owns it, and the pilot copies none of it');
const BRAIN_FTS = rebuiltBy('memory/brain-search', 'rebuildFts5Index');
const DOCS_FTS = rebuiltBy('docs/docs-fts', 'rebuildDocsFts');

/** The home of each memory and document table; the same in both scopes. */
const HOMES: Readonly<Record<string, MemoryTableHome>> = {
  // Memory
  brain_decisions: CARRIED,
  brain_patterns: CARRIED,
  brain_learnings: CARRIED,
  brain_observations: CARRIED,
  brain_sticky_notes: CARRIED,
  brain_sticky_tags: CARRIED,
  brain_attention: CARRIED,
  brain_page_nodes: CARRIED,
  brain_page_edges: {
    home: 'carried',
    rowsThatStay: {
      reason: 'learned edge: learning rewrites its weight in place',
      where: { plasticity_class: ['hebbian', 'stdp'], edge_type: ['co_retrieved'] },
    },
  },
  brain_memory_links: CARRIED,
  brain_task_observations: CARRIED,
  // The runtime writes the bare table (memory/session-narrative.ts), never its twin.
  session_narrative: NARRATIVE_TEXT,
  brain_session_narrative: NARRATIVE_TEXT,
  brain_transcript_events: privateText('conversation transcripts'),
  pi_session_entries: privateText('the messages of agent sessions'),
  tasks_sessions: SESSION_TEXT,
  tasks_session_handoff_entries: SESSION_TEXT,
  tasks_lead_records: SESSION_TEXT,
  tasks_saved_records: SESSION_TEXT,
  nexus_user_profile: privateText('personal traits inferred from conversations'),
  nexus_sigils: stays('agent identity and system prompt text, synced from the agent files'),
  brain_retrieval_log: LEARNING,
  brain_usage_log: LEARNING,
  brain_plasticity_events: LEARNING,
  brain_weight_history: LEARNING,
  brain_modulators: LEARNING,
  nexus_relation_weights: LEARNING,
  brain_promotion_log: RUN_LEDGER,
  brain_consolidation_events: RUN_LEDGER,
  brain_backfill_runs: RUN_LEDGER,
  brain_observations_staging: RUN_LEDGER,
  brain_v2_candidate: RUN_LEDGER,
  brain_deriver_queue: ONE_DEVICE,
  deriver_queue: ONE_DEVICE,
  brain_schema_meta: ONE_DEVICE,
  brain_memory_trees: rebuiltBy(
    'memory/surprisal-tree',
    'buildSurprisalTree',
    'populateEmbeddings first; then the caller passes at least two observations with their ' +
      'current-model embeddings, as sleep consolidation does (memory/sleep-consolidation.ts)',
  ),
  brain_embeddings: rebuiltBy('memory/retrieval/observe', 'populateEmbeddings'),
  brain_decisions_fts: BRAIN_FTS,
  brain_patterns_fts: BRAIN_FTS,
  brain_learnings_fts: BRAIN_FTS,
  brain_observations_fts: BRAIN_FTS,

  // Documents
  docs_attachments: CARRIED,
  docs_attachment_refs: CARRIED,
  docs_manifest_entries: CARRIED,
  manifest_entries: stays('no runtime code reads or writes it; docs_manifest_entries is carried'),
  // Manifest reads merge both tables (memory/pipeline-manifest-sqlite.ts).
  docs_pipeline_manifest: CARRIED,
  pipeline_manifest: CARRIED,
  conduit_attachments: CARRIED,
  conduit_attachment_versions: CARRIED,
  conduit_doc_heads: CARRIED,
  decision_adr_links: CARRIED,
  conduit_doc_slug_aliases: DOCUMENT_RULES,
  conduit_doc_migration_ledger: DOCUMENT_RULES,
  conduit_attachment_approvals: DOCUMENT_RULES,
  docs_publications: DOCUMENT_RULES,
  section_crdt_states: ONE_DEVICE,
  conduit_attachment_contributors: rebuiltBy(
    'store/conduit-doc-history',
    'rebuildConduitAttachmentContributors',
  ),
  docs_fts: DOCS_FTS,
  docs_fts_rows: DOCS_FTS,
  // Only a document write derives `links-to` from the body; no rebuild rereads bodies.
  docs_wikilinks: {
    home: 'carried',
    rowsThatStay: {
      reason: 'derived from the columns of the document rows',
      rebuild: { module: 'docs/wikilinks', fn: 'rebuildDocsWikilinks' },
      where: { relation: ['supersedes', 'superseded-by', 'related-task', 'topic'] },
    },
  },
  architecture_decisions: ADR_INDEX,
  tasks_architecture_decisions: ADR_INDEX,
  adr_task_links: ADR_INDEX,
  tasks_adr_task_links: ADR_INDEX,
  adr_relations: ADR_INDEX,
  tasks_adr_relations: ADR_INDEX,
  tasks_brain_release_links: RELEASES,

  // Messages share the conduit_ prefix with documents.
  conduit_conversations: MESSAGING,
  conduit_messages: MESSAGING,
  conduit_messages_fts: stays(
    'the index of messages, which stay; its own triggers keep it current',
  ),
  conduit_message_pins: MESSAGING,
  conduit_topics: MESSAGING,
  conduit_topic_messages: MESSAGING,
  conduit_topic_message_acks: MESSAGING,
  conduit_topic_subscriptions: MESSAGING,
  conduit_project_agent_refs: MESSAGING,
  conduit_delivery_jobs: MESSAGING,
  conduit_dead_letters: MESSAGING,
};

const USE = 'counts how memory was used; no word, right, link or end of an entry comes from it';
const RUNS = 'a ledger or queue of maintenance; what a run changes is in the memory rows';
const TALK = 'sessions, transcripts and messages; the plan makes no entry of them';

/**
 * What everyday work writes all the time and no answer depends on, each table with its
 * reason. A change here does not make an export too old to answer from (T16567). It does
 * mean that the file is no longer a complete copy, which only the full digest says.
 * Of `brain_page_edges` only the learned rows are meant, which its plan leaves in SQLite.
 */
const WORK_LOGS: Readonly<Record<string, string>> = {
  brain_retrieval_log: USE,
  brain_usage_log: USE,
  brain_plasticity_events: USE,
  brain_weight_history: USE,
  brain_modulators: USE,
  nexus_relation_weights: USE,
  brain_page_edges: 'learned edges, which AKB never holds; one that turns learned leaves the file',
  brain_promotion_log: RUNS,
  brain_consolidation_events: RUNS,
  brain_backfill_runs: RUNS,
  brain_observations_staging: RUNS,
  brain_v2_candidate: RUNS,
  brain_deriver_queue: RUNS,
  deriver_queue: RUNS,
  session_narrative: TALK,
  brain_session_narrative: TALK,
  brain_transcript_events: TALK,
  pi_session_entries: TALK,
  tasks_sessions: TALK,
  tasks_session_handoff_entries: TALK,
  tasks_lead_records: TALK,
  tasks_saved_records: TALK,
  conduit_conversations: TALK,
  conduit_messages: TALK,
  conduit_message_pins: TALK,
  conduit_topics: TALK,
  conduit_topic_messages: TALK,
  conduit_topic_message_acks: TALK,
  conduit_topic_subscriptions: TALK,
  conduit_project_agent_refs: TALK,
  conduit_delivery_jobs: TALK,
  conduit_dead_letters: TALK,
};

/**
 * Why no answer depends on the rows of a table that stay in SQLite.
 *
 * @param table - The physical name.
 * @returns The reason; none for a table whose every row counts.
 * @task T16567
 */
export const memoryWorkLog = (table: string): string | undefined =>
  Object.hasOwn(WORK_LOGS, table) ? WORK_LOGS[table] : undefined;

const utc = (...columns: string[]): Record<string, MemoryDateForm> =>
  Object.fromEntries(columns.map((column) => [column, 'utc-text']));
const EXPIRED = utc('expired_at');
const QUEUE = utc('created_at', 'claimed_at', 'completed_at');
const NARRATIVE = { last_updated_at: 'utc-ms' } as const;
const MANIFEST_ENTRY = { ...utc('created_at'), date: 'not-utc' } as const;
// Appends store the entry's `date` text with ' 00:00:00' added, other writers real UTC
// (entryToRow in memory/pipeline-manifest-sqlite.ts; memory/manifest-ingestion.ts).
const MANIFEST = { ...utc('archived_at'), created_at: 'not-utc' } as const;
// `date` and `accepted_at` are copied from the ADR's front matter (adrs/sync.ts).
const ADR = {
  ...utc('created_at', 'updated_at'),
  date: 'not-utc',
  accepted_at: 'not-utc',
} as const;

/**
 * Date columns the sync column map (`timestampColumns`, all UTC text) does not
 * hold: columns that do not sync, integer columns, and calendar dates.
 */
const MORE_DATES: Readonly<Record<string, Readonly<Record<string, MemoryDateForm>>>> = {
  brain_decisions: { ...EXPIRED, validator_run_at: 'utc-ms' },
  brain_patterns: EXPIRED,
  brain_learnings: EXPIRED,
  brain_observations: EXPIRED,
  brain_attention: { created_at: 'utc-ms', expires_at: 'utc-ms' },
  session_narrative: NARRATIVE,
  brain_session_narrative: NARRATIVE,
  // The caller of appendEntry supplies it, unchecked (llm/pi/pi-session-storage.ts).
  pi_session_entries: { ts: 'not-utc' },
  tasks_saved_records: utc('created_at'),
  tasks_sessions: utc('last_activity'),
  nexus_user_profile: utc('first_observed_at', 'last_reinforced_at'),
  nexus_sigils: utc('created_at', 'updated_at'),
  brain_plasticity_events: utc('timestamp'),
  nexus_relation_weights: utc('last_accessed_at'),
  brain_v2_candidate: utc('created_at', 'new_invalid_at'),
  brain_deriver_queue: QUEUE,
  deriver_queue: { ...QUEUE, ...utc('next_attempt_at') },
  brain_memory_trees: utc('created_at', 'updated_at'),
  docs_manifest_entries: MANIFEST_ENTRY,
  manifest_entries: MANIFEST_ENTRY,
  docs_pipeline_manifest: MANIFEST,
  pipeline_manifest: MANIFEST,
  section_crdt_states: utc('updated_at'),
  conduit_attachment_contributors: utc('first_contribution_at', 'last_contribution_at'),
  docs_wikilinks: utc('derived_at'),
  architecture_decisions: ADR,
  tasks_architecture_decisions: ADR,
  conduit_conversations: utc('created_at', 'updated_at', 'last_message_at'),
  conduit_messages: utc('created_at', 'delivered_at', 'read_at'),
  conduit_message_pins: utc('created_at'),
  conduit_topics: utc('created_at'),
  conduit_topic_messages: utc('created_at'),
  conduit_topic_message_acks: utc('delivered_at', 'read_at'),
  conduit_topic_subscriptions: utc('subscribed_at'),
  conduit_project_agent_refs: utc('attached_at', 'last_used_at'),
  conduit_delivery_jobs: utc('created_at', 'updated_at', 'next_attempt_at'),
  conduit_dead_letters: utc('created_at'),
};

/** Tables of the other domains, by exact name: a new table is never taken for one of these. */
const OTHER_TABLES: ReadonlySet<string> = new Set(
  `
  __catalog_meta __drizzle_migrations _agent_registry_meta _agent_registry_migrations
  _conduit_meta _conduit_migrations _exodus_database_identity _fts5_check _nexus_meta
  _nexus_parse_cache _store_generation _writer_leases _writer_queue accounts agent_error_log
  agent_instances agent_registry_accounts agent_registry_agent_capabilities
  agent_registry_agent_connections agent_registry_agent_skills agent_registry_agents
  agent_registry_capabilities agent_registry_claim_codes agent_registry_org_agent_keys
  agent_registry_organization agent_registry_sessions agent_registry_skills agent_registry_users
  agent_registry_verifications agent_service_grants audit_log background_jobs cleo_trigger_suspend
  experiments models_catalog nexus_audit_log nexus_code_index nexus_contracts nexus_devices
  nexus_nodes nexus_project_git_state nexus_project_id_aliases nexus_project_locations
  nexus_project_paths nexus_project_registry nexus_relations nexus_schema_meta nexus_symbols_fts
  office office_event pi_session_leaf providers schedules selfimprove_dhq service_configs
  service_connections session_manifest session_terminal_bindings skills_skill_patches
  skills_skill_reviews skills_skill_usage skills_skills sqlite_sequence status_registry
  tasks_ac_uid_graveyard tasks_acceptance_projection_dirty tasks_acceptance_projection_state
  tasks_agent_credentials tasks_agent_error_log tasks_agent_instances tasks_audit_log
  tasks_background_jobs tasks_commit_files tasks_commits tasks_display_id_aliases
  tasks_evidence_ac_bindings tasks_experiments tasks_external_task_links tasks_goal
  tasks_goal_file tasks_goal_wait tasks_goal_wait_outcome tasks_identity_quarantine tasks_lifecycle_evidence
  tasks_lifecycle_gate_results tasks_lifecycle_pipelines tasks_lifecycle_stages
  tasks_lifecycle_transitions tasks_playbook_approvals tasks_playbook_runs tasks_pr_commits
  tasks_pr_tasks tasks_pull_requests tasks_release_artifacts tasks_release_changes
  tasks_release_changesets tasks_release_commits tasks_releases tasks_row_identity_meta
  tasks_rpc_grant_usage tasks_schema_meta tasks_status_registry tasks_task_acceptance_criteria
  tasks_task_acceptance_criteria_history tasks_task_claim_reservations tasks_task_commits
  tasks_task_dependencies tasks_task_labels tasks_task_operation_results tasks_task_relations
  tasks_task_v1_outbox tasks_task_work_history tasks_tasks tasks_token_usage tasks_uid_aliases
  tasks_warp_chain_instances tasks_warp_chains telemetry_events telemetry_schema_meta token_usage
  warp_chain_instances warp_chains
  `
    .trim()
    .split(/\s+/),
);

/** Families whose members only the sync journal and store recovery create. */
const INTERNAL_FAMILY = /^_(sync|exodus_recovery)_/;

/** `_sync_row_meta`, where a deleted row leaves its mark (store/sync/tombstones.ts). */
const DELETION_RECORDS = stays(
  'sync owns the records of deleted rows, and only a store where sync was set up has them; ' +
    'without them nothing tells of a deletion, in CLEO as in a store rebuilt from AKB, and ' +
    'nothing writes rows back today',
);

const isOther = (table: string): boolean => OTHER_TABLES.has(table) || INTERNAL_FAMILY.test(table);

/**
 * Where one physical table lives during the pilot. Pure: no store is opened.
 *
 * @param scope - Which `cleo.db` the table lives in.
 * @param table - The physical name as `sqlite_master` reports it.
 * @returns The plan, or `undefined` for a table nobody planned; the caller must
 *   then stop rather than skip it.
 * @example
 * ```ts
 * memoryTablePlan('project', 'brain_usage_log')?.home; // 'sqlite'
 * memoryTablePlan('project', 'brain_invented'); // undefined
 * ```
 * @task T16114
 */
export function memoryTablePlan(scope: TableScope, table: string): MemoryTablePlan | undefined {
  const known = classifyTable(scope, table);
  if (known.kind === 'unclassified') return undefined;
  const home = HOMES[table];
  if (home) {
    const dates = { ...utc(...timestampColumns(scope, table)), ...MORE_DATES[table] };
    return { ...home, dates };
  }
  if (known.kind === 'entry' && known.entry.status === 'frozen-legacy') {
    const twin = known.entry.liveTwin;
    const live = twin === undefined ? undefined : memoryTablePlan(scope, twin);
    return live && { ...stays(`frozen copy of ${twin}`), dates: live.dates };
  }
  if (table === '_sync_row_meta') return { ...DELETION_RECORDS, dates: null };
  if (isOther(table)) return { ...OTHER_DOMAIN, dates: null };
  if (known.kind === 'pattern') {
    // An index shadow follows its index: the longest planned name it extends.
    for (let end = table.lastIndexOf('_'); end > 0; end = table.lastIndexOf('_', end - 1)) {
      const name = table.slice(0, end);
      const index = HOMES[name];
      if (index) return { ...index, dates: {} };
      if (isOther(name)) return { ...OTHER_DOMAIN, dates: null };
    }
  }
  return undefined;
}

/**
 * Whether one row stays in SQLite under its table's plan.
 *
 * @param plan - The table's plan.
 * @param row - The row, by physical column name.
 * @returns `true` unless the table is carried and none of its exceptions names the row.
 * @example
 * ```ts
 * memoryRowStays(edges, { edge_type: 'co_retrieved', plasticity_class: 'hebbian' }); // true
 * ```
 * @task T16114
 */
export function memoryRowStays(
  plan: MemoryTablePlan,
  row: Readonly<Record<string, string | number | bigint | Uint8Array | null>>,
): boolean {
  if (plan.home !== 'carried') return true;
  return Object.entries(plan.rowsThatStay?.where ?? {}).some(([column, values]) =>
    values.some((value) => row[column] === value),
  );
}
