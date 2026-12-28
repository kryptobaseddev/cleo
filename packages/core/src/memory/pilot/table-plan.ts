/**
 * Where every memory and document table lives while CLEO's memory is piloted
 * in AKB. The pilot is synthetic and off by default; nothing reads this plan
 * outside it.
 *
 * Keyed on physical names, like the replication registry
 * (`store/table-classification.ts`), which answers what it already knows:
 * which tables exist, which are frozen copies, and which are index shadows.
 * A table neither side knows has no plan, and the test over freshly created
 * stores fails on it.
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
const rebuiltBy = (module: string, fn: string): MemoryTableHome => ({
  home: 'derived',
  rebuild: { module, fn },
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
const UNUSED_TWIN = stays('no runtime code reads or writes it; its twin is the carried table');
const RELEASES = stays('the release ledger');
const OTHER_DOMAIN = stays('not memory or documents: another domain owns it');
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
  session_narrative: CARRIED,
  brain_session_narrative: UNUSED_TWIN,
  brain_transcript_events: stays(
    'private transcripts, which AKB cannot erase from a project space',
  ),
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
  brain_memory_trees: rebuiltBy('memory/surprisal-tree', 'buildSurprisalTree'),
  brain_embeddings: rebuiltBy('memory/retrieval/observe', 'populateEmbeddings'),
  brain_decisions_fts: BRAIN_FTS,
  brain_patterns_fts: BRAIN_FTS,
  brain_learnings_fts: BRAIN_FTS,
  brain_observations_fts: BRAIN_FTS,

  // Documents
  docs_attachments: CARRIED,
  docs_attachment_refs: CARRIED,
  docs_manifest_entries: CARRIED,
  manifest_entries: UNUSED_TWIN,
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
  docs_wikilinks: rebuiltBy('docs/wikilinks', 'rebuildDocsWikilinks'),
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

const utc = (...columns: string[]): Record<string, MemoryDateForm> =>
  Object.fromEntries(columns.map((column) => [column, 'utc-text']));
const EXPIRED = utc('expired_at');
const QUEUE = utc('created_at', 'claimed_at', 'completed_at');
const NARRATIVE = { last_updated_at: 'utc-ms' } as const;
const MANIFEST_ENTRY = { ...utc('created_at'), date: 'not-utc' } as const;
const MANIFEST = utc('created_at', 'archived_at');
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

/**
 * Tables of the other domains. The `tasks_` tables about memory or ADRs are
 * left out, so each needs an entry in {@link HOMES}; so does a new bare name.
 */
const OTHER_DOMAINS = new RegExp(
  '^(_|sqlite_|nexus_|agent_registry_|skills_|telemetry_)' +
    '|^tasks_(?!brain_|docs_|adr_|architecture_)' +
    '|^(accounts|agent_error_log|agent_instances|agent_service_grants|audit_log|background_jobs' +
    '|cleo_trigger_suspend|experiments|models_catalog|office|office_event|pi_session_entries' +
    '|pi_session_leaf|providers|schedules|selfimprove_dhq|service_configs|service_connections' +
    '|session_manifest|session_terminal_bindings|status_registry|token_usage' +
    '|warp_chain_instances|warp_chains)$',
);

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
  if (known.kind === 'pattern') {
    // An index shadow follows its index: the longest planned name it extends.
    for (let end = table.lastIndexOf('_'); end > 0; end = table.lastIndexOf('_', end - 1)) {
      const index = HOMES[table.slice(0, end)];
      if (index) return { ...index, dates: {} };
    }
  }
  return OTHER_DOMAINS.test(table) ? { ...OTHER_DOMAIN, dates: null } : undefined;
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
