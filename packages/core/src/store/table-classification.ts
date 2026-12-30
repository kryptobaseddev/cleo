/**
 * Table classification registry — the replication class of every physical
 * table in the project and global `cleo.db` (Gate A).
 *
 * Every table a store can hold is either classified here (by an explicit
 * entry or a pattern rule) or listed as pending an owner ruling. A table in
 * neither place is UNCLASSIFIED, and the Gate A test
 * (`__tests__/table-classification-gate.test.ts`) fails on it. That test
 * enumerates `sqlite_master` of freshly migrated stores and of the committed
 * live-store shape, so a table born in a migration, in runtime DDL, or in a
 * legacy lineage cannot slip through.
 *
 * ## Keyed on physical names, not the Drizzle schema
 *
 * The runtime often writes the BARE legacy twin (
 * `architecture_decisions`, `session_narrative`, …) rather than the prefixed
 * table, while other bare twins are frozen copies nobody reads. A registry
 * keyed on the Drizzle schema would classify the frozen copy and miss the
 * live one, so both twins are listed here and the frozen ones carry
 * `status: 'frozen-legacy'`, `liveTwin` and `dropTask` (T12535 collapses them).
 *
 * ## Two tiers: every table is backed up, portable tables also sync
 *
 * - **Tier 1, backup (the invariant).** Every table in both stores, with every
 *   row, whatever its class (including `local-only`, `derived`, pending and
 *   even unclassified tables), is backed up: encrypted client-side and
 *   versioned per device, so any machine can be restored bit-for-bit. A class
 *   NEVER exempts a table from backup. {@link TABLE_CLASS_POLICY} encodes this
 *   as `backup: true` for every class, and the Gate A test asserts it.
 * - **Tier 2, sync/merge across the owner's devices.** Only the portable
 *   classes. `portable-personal` merges across the owner's own devices;
 *   `portable-project` also merges into the project's shared space for
 *   collaborators; `portable-secret` travels sealed end-to-end. `peer_scope`
 *   governs sharing with OTHER people, never the owner's own machines.
 *
 * The test for a table: if this device died and the owner opened a new one,
 * would an agent have to redo work or lose knowledge? If yes, it is portable.
 *
 * `derived` is deliberately NARROW: only what is rebuilt deterministically,
 * cheaply and without an LLM. That is the FTS5/sqlite-vec shadow tables and
 * the nexus code graph (rebuilt from source by `cleo nexus analyze`).
 * Embeddings, sleep-cycle output and anything an LLM produced are NOT
 * derived: regenerating them costs money or time. `local-only` is for state
 * that is meaningless off-device: leases, queues, pids, paths, locations and
 * fs-keyed caches.
 *
 * ## STDP event history syncs (cleo-dev ruling 2026-09-29)
 *
 * `brain_plasticity_events` and `brain_weight_history` are `portable-personal`
 * (journal spec review, Q11, under the owner's direction that the cloud backs
 * up everything). The 2026-09-28 ruling had them local-only, with the current
 * learned weights to follow as a projection or snapshot blob. They are
 * append-only with 14M+ lifetime inserts, so they set the change journal's
 * op-rate ceiling; how much event history replicates is the journal spec's
 * open retention question (Q15).
 *
 * ## Sources
 *
 * The classes come from the classification draft
 * (`docs/research/table-classification-draft.md` in the cleo-nexus repo), the
 * core owner's rulings in its §F, and the core owner's two-tier ruling of
 * 2026-09-28, its follow-up rulings on the STDP tables, and its journal spec
 * review rulings of 2026-09-29 (STDP and `token_usage`). Table
 * classification was delegated to agents by the owner, so these are cleo-dev
 * rulings; the ruling supersedes earlier ones where they conflict (each such
 * entry carries the old reasoning in its `note`). Rows marked
 * `needs-owner-call` are provisional. Tables on the `pending` list have no
 * class and never sync (they are still backed up), and the Gate A test fails
 * while the list is non-empty: pending is a working state, never a merged
 * one.
 *
 * @task T12332
 * @epic T12322
 * @module store/table-classification
 */

import type {
  ColumnOverride,
  PendingTableClassification,
  RetiredSyncColumn,
  TableClass,
  TableClassification,
  TablePatternRule,
  TableRegistryEntry,
  TableScope,
  TableScopeRegistry,
} from '@cleocode/contracts';

const PROJECT_TABLES: Readonly<Record<string, TableRegistryEntry>> = {
  _store_generation: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'T14572',
    note: 'bounded checkpoint ancestry for retained store snapshots; never a replicated user row',
  },

  __drizzle_migrations: {
    class: 'local-only',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  _conduit_meta: { class: 'local-only', status: 'draft', source: 'table-classification-draft.md' },
  _conduit_migrations: {
    class: 'local-only',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  _exodus_database_identity: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'table-classification-draft.md',
  },
  _fts5_check: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'table-classification-draft.md',
  },
  _nexus_meta: { class: 'local-only', status: 'draft', source: 'table-classification-draft.md' },
  _nexus_parse_cache: {
    class: 'local-only',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  _sync_capture: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §2.3, §3.5 Rule 2 (T12343)',
    note: 'the capture outbox: one row per captured change, until sealed; this device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12343)',
  },
  _sync_frame: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §2.3, §3.5 Rule 2 (T12343)',
    note: 'one row per chokepoint transaction frame, deleted when unused; this device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12343)',
  },
  _sync_undo: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §2.3, §3.5 Rule 2 (T12343)',
    note: 'full before/after images for rewind, written only while push is on; this device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12343)',
  },
  _sync_txn: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §2.5, §2.6 (T12984)',
    note: 'sealed transactions of this replica, in local commit order, until a persisted segment carries them (S4); the stream carries their content. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12984)',
  },
  _sync_op: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §2.5, §2.6 (T12984)',
    note: 'the ops of each sealed transaction; the stream carries their content. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12984)',
  },
  _sync_apply_intent: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.3 (T12757)',
    note: "what an apply frame wrote, per (tbl, uid, col), for the sealer to subtract from that frame's captures; deleted with the frame. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12757)",
  },
  _sync_inbox: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.1, §3.2 (T12344)',
    note: 'every received transaction with its apply status; applied rows go once a verified checkpoint covers them, the rest stay until resolved. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12344)',
  },
  _sync_conflict: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.2 (T12344)',
    note: 'one row per conflict an apply recorded, kept until resolved; `cleo cloud conflicts` reads it. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12344)',
  },
  _sync_field_leave: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.6 (T12344)',
    note: 'the HLC of the latest explicit leave of an absorbing state per (tbl, uid, col), which the merge reads; rebuilt from the stream. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12344)',
  },
  _sync_row_undo: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.5 Rule 2 (T13193)',
    note: "per sealed local op, the row's merge state (row meta, leaves, frontiers) just before it, so a rebase rewind restores values and merge state together; dropped with the transaction's undo once its echo is sequenced. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13193)",
  },
  _sync_foreign_touch: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.5 Rule 3 (T13193)',
    note: 'rows each applied foreign transaction touched, at its capture position, for the own-echo fast path; pruned past the oldest unsequenced local transaction. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13193)',
  },
  _sync_sequenced: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.5 (T13193)',
    note: 'own transactions whose echo the stream sequenced; a sealed local transaction without a row here is unsequenced. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13193)',
  },
  _sync_segment: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §2.8 Persist before push (T12343)',
    note: "segments this replica built for a stream, at their replicaSeq: the exact sealed bytes a push sends (never re-sealed) and whether the server stored them. This device's outbox only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12343)",
  },
  _sync_uid_alias: {
    class: 'local-only',
    status: 'optional-transient',
    source:
      'journal spec t12342-t12343-journal-design §2.6 K ops; t12341-uid-scheme §6.4 step 1 (T13397)',
    note: "uid re-keys this replica applied, by (table, old uid, old birth fingerprint): a held collision loser's ops and its origin's earlier references follow them to the new uid. Derived from applied K ops, this device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13397)",
  },
  _sync_uid_ref_alias: {
    class: 'local-only',
    status: 'optional-transient',
    source:
      'journal spec t12342-t12343-journal-design §2.6 K ops; t12341-uid-scheme §6.4 step 1 (T13399)',
    note: "one reference boundary per (table, old uid, writer): references to a re-keyed uid written by a replica that had placed the row, before that replica's K or announcement, follow it to the new uid. Derived from applied K ops, this device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13399)",
  },
  _sync_authored: {
    class: 'local-only',
    status: 'optional-transient',
    source: 't12341-uid-scheme §6.4 / §9.2 origin rule (T13399)',
    note: "minted rows this replica sealed an insert of, by (table, uid, birth fingerprint): the collision settle path's origin test, kept after the sealed ops are folded. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13399)",
  },
  _sync_segment_txn: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §2.8 (T12343)',
    note: 'the transactions each persisted segment carries, in order. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12343)',
  },
  _sync_cursor: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.1 Receive (T12343)',
    note: "where this store's pull stands per stream: the PullCursor the journal client verifies the next page against, advanced in the transaction that stages what it covers. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12343)",
  },
  _sync_seen_txn: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.1 Receive (T12343 S5-1)',
    note: 'every transaction id staged from a stream, so a re-delivered transaction is never staged twice (a counter delta would double). This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12343)',
  },
  _sync_seen_floor: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.1 Receive (T13318)',
    note: 'per stream and origin replica: the highest local_seq staged, how far its seen-txn rows were pruned, and their row and byte counts. A txn at or below the floor with no seen row is refused. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13318)',
  },
  _sync_retired: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §1.5 Retirement, §3.5 D5 (T13278)',
    note: "replicas a stream's retire transactions retired: successor, last replicaSeq, and the stream seq of the retire, so a late segment applies as history and the fold horizon and remint authority leave them out. Rebuilt from the stream by every receiver. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13278)",
  },
  _sync_readable_store: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'cleo-nexus doc cloud-source-of-truth §6.6 (T15185)',
    note: 'the replica id readable sync knows this store by, and a change of it under way. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T15185)',
  },
  _sync_readable_stream: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'cleo-nexus doc cloud-source-of-truth §6.6 (T15185)',
    note: 'per stream where this device stands in readable sync: state, epochs, handshake, pull cursor and last comparison. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T15185)',
  },
  _sync_readable_outbox: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'cleo-nexus doc cloud-source-of-truth §6.6 (T15185)',
    note: 'signed readable transactions, their exact text stored before the first send, and the outcome the server gave. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T15185)',
  },
  _sync_readable_page: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'cleo-nexus doc cloud-source-of-truth §6.6 (T15185)',
    note: 'pulled pages, kept until all of them are here and are applied in one step. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T15185)',
  },
  _sync_readable_aside: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'cleo-nexus doc cloud-source-of-truth §6.6 (T15185)',
    note: 'pulled rows this version cannot write, whole, with the reason; the only copy this device gets. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T15185)',
  },
  _sync_readable_upload: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'cleo-nexus doc cloud-source-of-truth §6.6 (T15185)',
    note: 'the pages of a running handshake and whether the server stored them. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T15185)',
  },
  _sync_readable_upload_item: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'cleo-nexus doc cloud-source-of-truth §6.6 (T15185)',
    note: 'per row, conflict, cutoff and file the digest a running handshake last sent, so only what changed goes up again. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T15185)',
  },
  _sync_readable_numbers: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'cleo-nexus doc cloud-source-of-truth §6.6 (T15185)',
    note: "number blocks the server lent this store's replica, and the next free number of each. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T15185)",
  },
  _sync_row_meta: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §1.6, §1.7 (T12984)',
    note: 'per-row replication metadata (hlc, fhlc, version, tombstones, chash); rebuilt from the stream and carried in checkpoint bundles with shash stripped, never synced as rows. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12984)',
  },
  _sync_ledger: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §4.3, §3.5 Rule 5 (T12984)',
    note: 'per sync-set table, the sealed live row count and the rows a rebase holds; the ledger check compares count(*) + held with it on this device. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12984)',
  },
  _sync_quarantine: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §2.5, §4.4 (T13036)',
    note: 'captures the sealer could not read, moved out of the outbox so they never stall it; a table with rows here is suspect for the repair diff. Describes this store only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13036)',
  },
  _sync_clock: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §1.4-§1.5 (T12342)',
    note: "the HLC clock of this store's replica; describes this physical file, so meaningless on another device. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled",
  },
  _sync_meta: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §1.4-§1.5 (T12342)',
    note: 'store-level sync.* flags and journal bookkeeping; describes this physical file, so meaningless on another device. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled',
  },
  _sync_replica: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §1.4-§1.5 (T12342)',
    note: 'the replica binding (inode, birthtime, nonce, device) of this store file; describes this physical file, so meaningless on another device. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled',
  },
  _writer_leases: { class: 'local-only', status: 'draft', source: 'table-classification-draft.md' },
  _writer_queue: { class: 'local-only', status: 'draft', source: 'table-classification-draft.md' },
  acceptance_projection_dirty: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_acceptance_projection_dirty',
  },
  acceptance_projection_state: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_acceptance_projection_state',
  },
  adr_relations: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  adr_task_links: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  agent_credentials: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_agent_credentials',
    columns: [
      {
        column: 'api_key_encrypted',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
    ],
  },
  agent_error_log: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28 (round 2)',
    note: 'bare twin of tasks_agent_error_log (exodus map); same ruling',
  },
  agent_instances: {
    class: 'local-only',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  architecture_decisions: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  attachment_refs: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'T12535 PR 2 (docs/attachments twin collapse)',
    dropTask: 'T12535',
    liveTwin: 'docs_attachment_refs',
    note: 'was the live table while portable-project; physically the same rows as its live twin after the collapse; store/twin-collapse.ts carries its rows there at every open (initial collapse, then incremental re-merge while an older build still writes it) and never writes this table',
  },
  attachments: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'T12535 PR 2 (docs/attachments twin collapse)',
    dropTask: 'T12535',
    liveTwin: 'docs_attachments',
    note: 'was the live table while portable-project; physically the same rows as its live twin after the collapse; store/twin-collapse.ts carries its rows there at every open (initial collapse, then incremental re-merge while an older build still writes it) and never writes this table',
  },
  audit_log: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev §F.8 (union into tasks_audit_log by T12535)',
  },
  background_jobs: {
    class: 'local-only',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  brain_attention: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'named in the ruling',
  },
  brain_backfill_runs: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'operator workflow history',
  },
  brain_consolidation_events: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'sleep-cycle run history. Identity (T12896): minted append-only uid over frozen content, INTEGER id local (never travels)',
  },
  brain_decisions: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev §F.9 (brain_decisions defaults to project)',
    rowRouting: {
      column: 'peer_scope',
      routes: {},
      reason:
        "draft §0.3 / §F.9: peer_scope is the per-row personal/project switch. The value→class map is pending: the column defaults to 'project' on every row today, so a value route would promote every memory",
    },
    columns: [
      {
        column: 'prune_candidate',
        class: 'local-only',
        reason:
          'T13719: a per-device curation flag; correlateOutcomes sets it from synced citation_count and its own clock, and each device sweeps by its own',
      },
    ],
  },
  brain_decisions_fts: {
    class: 'derived',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  brain_deriver_queue: {
    class: 'local-only',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  brain_embeddings: {
    class: 'derived',
    status: 'resolved',
    source: 'owner decision 2026-10-14 (T13729)',
    note: 'memory-search vectors are a local cache rebuilt from the synced memory text on each machine (ADR-093 lists embeddings as derived); every vector carries its model tag and the backfill re-embeds missing or other-model rows (T13740). Supersedes the cleo-dev ruling of 2026-09-28 (portable-personal, shipped as a cache blob, T12918). Its _rowids/_chunks/_vector_chunks/_metadata*/_info shadows are derived by pattern',
  },
  brain_learnings: {
    class: 'portable-personal',
    status: 'draft',
    source: 'table-classification-draft.md',
    rowRouting: {
      column: 'peer_scope',
      routes: {},
      reason:
        "draft §0.3 / §F.9: peer_scope is the per-row personal/project switch. The value→class map is pending: the column defaults to 'project' on every row today, so a value route would promote every memory",
    },
    columns: [
      {
        column: 'prune_candidate',
        class: 'local-only',
        reason:
          'T13719: a per-device curation flag; correlateOutcomes sets it from synced citation_count and its own clock, and each device sweeps by its own',
      },
    ],
  },
  brain_learnings_fts: {
    class: 'derived',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  brain_memory_links: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'named in the ruling',
  },
  brain_memory_trees: {
    class: 'derived',
    status: 'resolved',
    source: 'team-lead decision 2026-10-10 (T12896)',
    note: 'surprisal clustering output that the surprisal pass deletes and rebuilds every cycle (surprisal-tree.ts), so each device recomputes it from the synced brain_observations; brain_observations.tree_id stays stripped from ops and is recomputed with it. Never captured, never replicated',
  },
  brain_modulators: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'cleo-dev ruling (final, 2026-09-28): learned modulator state syncs. Identity (T12896): minted append-only uid over frozen content, INTEGER id local (never travels)',
  },
  brain_observations: {
    class: 'portable-personal',
    status: 'draft',
    source: 'table-classification-draft.md',
    rowRouting: {
      column: 'peer_scope',
      routes: {},
      reason:
        "draft §0.3 / §F.9: peer_scope is the per-row personal/project switch. The value→class map is pending: the column defaults to 'project' on every row today, so a value route would promote every memory",
    },
    columns: [
      {
        column: 'tree_id',
        class: 'strip',
        reason: '§F.10: points at derived brain_memory_trees (AI id); null it in ops and recompute',
      },
      {
        column: 'prune_candidate',
        class: 'local-only',
        reason:
          'T13719: a per-device curation flag; correlateOutcomes sets it from synced citation_count and its own clock, and each device sweeps by its own',
      },
    ],
  },
  brain_observations_fts: {
    class: 'derived',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  brain_observations_staging: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'sweep staging; same family as brain_v2_candidate, which the ruling names',
  },
  brain_page_edges: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'brain graph written by consolidation (163,969 rows live); weight/reinforcement_count are in-place counters',
  },
  brain_page_nodes: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'brain graph written by consolidation and graph-auto-populate, not by nexus analyze; carries reinforcement counters',
  },
  brain_patterns: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'writer verified: memory/specialists.ts (LLM Induction/CodePattern specialists) and sleep-consolidation.ts',
    columns: [
      {
        column: 'prune_candidate',
        class: 'local-only',
        reason:
          'T13719: a per-device curation flag; correlateOutcomes sets it from synced citation_count and its own clock, and each device sweeps by its own',
      },
    ],
  },
  brain_patterns_fts: {
    class: 'derived',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  brain_plasticity_events: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-29 (journal spec review, Q11)',
    note: "supersedes the 2026-09-28 local-only ruling under the owner's direction that the cloud backs up everything: STDP event history is learned state a new device would otherwise lose. Append-only with 14M+ lifetime inserts, so it sets the journal's op-rate ceiling; retention is journal spec Q15. Identity (T12896): minted append-only uid over frozen content, INTEGER id local (never travels), integer refs travel as uids",
  },
  brain_promotion_log: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'named in the ruling',
  },
  brain_release_links: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_brain_release_links',
  },
  brain_retrieval_log: {
    class: 'portable-personal',
    status: 'needs-owner-call',
    source: 'cleo-dev ruling 2026-09-28',
    note: '"all brain_*" per the ruling, but it is retrieval telemetry (2,030 rows); confirm it carries knowledge. Identity (T12896): minted uid, INTEGER id local (never travels); not append-only, the reward pass labels reward_signal later',
  },
  brain_schema_meta: {
    class: 'local-only',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  brain_session_narrative: {
    class: 'portable-personal',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  brain_sticky_notes: {
    class: 'portable-personal',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  brain_sticky_tags: {
    class: 'portable-personal',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  brain_task_observations: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'named in the ruling. T12896: joins the consolidated project schema (migration 20261010170000_t12896b-brain-task-observations) and is declared natural on (observation_id, task uid); its INTEGER id is a local key that never travels',
  },
  brain_transcript_events: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'named in the ruling; raw transcripts are PII-heavy',
  },
  brain_usage_log: {
    class: 'portable-personal',
    status: 'needs-owner-call',
    source: 'cleo-dev ruling 2026-09-28',
    note: '"all brain_*" per the ruling, but it is feedback telemetry (10,152 rows) that drives quality scores; confirm. Identity (T12896): minted append-only uid over frozen content, INTEGER id local (never travels)',
  },
  brain_v2_candidate: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'named in the ruling; pre-T1402 name of brain_observations_staging, dropped by T12535',
  },
  brain_weight_history: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-29 (journal spec review, Q11)',
    note: "supersedes the 2026-09-28 local-only ruling under the owner's direction that the cloud backs up everything: STDP event history is learned state a new device would otherwise lose. Append-only with 14M+ lifetime inserts, so it sets the journal's op-rate ceiling; retention is journal spec Q15. Identity (T12896): minted append-only uid over frozen content, INTEGER id local (never travels), integer refs travel as uids",
  },
  cleo_trigger_suspend: {
    class: 'local-only',
    status: 'resolved',
    source: 'journal spec t12342-t12343-journal-design §3.5 Rule 4, C2 (T12819)',
    note: 'trigger-suspension flag rows, present only inside a rebase frame transaction on this device; schema-owned and never dropped',
  },
  commit_files: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_commit_files',
  },
  commits: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_commits',
  },
  conduit_attachment_approvals: {
    class: 'portable-project',
    status: 'resolved',
    source: 'T13365 team-sync verdict (D11165), decided in T13354',
    note: 'append-only, keyed by version uid (+ section id); a revoke is a tombstone row, never an UPDATE/DELETE',
  },
  conduit_attachment_contributors: {
    class: 'derived',
    status: 'resolved',
    source: 'T13365 team-sync verdict (D11165), decided in T13354',
    note: 'rebuilt from conduit_attachment_versions after apply (store/conduit-doc-history.ts); NOT synced — a recomputable rollup must not be a second source of truth',
  },
  conduit_attachment_versions: {
    class: 'portable-project',
    status: 'resolved',
    source: 'T13365 team-sync verdict (D11165), decided in T13354',
    note: 'append-only; identity = row uid + parent_version_uid DAG, version_number is a display ordinal only; large bodies are content-addressed blob refs (T12918)',
  },
  conduit_attachments: {
    class: 'portable-project',
    status: 'resolved',
    source: 'T13365 team-sync verdict (D11165), decided in T13354',
    note: 'doc identity is the Stage C row uid (T13354); the slug is a mutable alias (lookup: conduit_doc_slug_aliases)',
  },
  conduit_doc_heads: {
    class: 'portable-project',
    status: 'resolved',
    source: 'T13354 (spec cleodocs-rearch-design §10)',
    note: 'current-version projection per doc; whole-row merge via typed rule docs.head.max-hlc, losing concurrent heads recorded as conflicts',
  },
  conduit_doc_slug_aliases: {
    class: 'portable-project',
    status: 'resolved',
    source: 'T13354 (spec cleodocs-rearch-design §10)',
    note: 'append-only old-slug → doc uid aliases; natural identity over (slug, doc_uid) so both devices derive one uid per pair',
  },
  section_crdt_states: {
    class: 'local-only',
    status: 'resolved',
    source: 'T13354 (spec cleodocs-rearch-design §2 option b / §10)',
    note: 'local Loro snapshot per doc section; content moves cross-device only through landed versions; no FK into a syncing table (T12778)',
  },
  conduit_conversations: {
    class: 'portable-project',
    status: 'needs-owner-call',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: conduit_* sync (agents need handoff history across devices). No secret column found. Merge scope project (not personal) is my proposal',
  },
  conduit_dead_letters: {
    class: 'local-only',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling keeps queues/delivery state device-local',
  },
  conduit_delivery_jobs: {
    class: 'local-only',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling keeps queues/delivery state device-local',
  },
  conduit_message_pins: {
    class: 'portable-project',
    status: 'needs-owner-call',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: conduit_* sync (agents need handoff history across devices). No secret column found. Merge scope project (not personal) is my proposal',
  },
  conduit_messages: {
    class: 'portable-project',
    status: 'needs-owner-call',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: conduit_* sync (agents need handoff history across devices). No secret column found. Merge scope project (not personal) is my proposal',
  },
  conduit_messages_fts: {
    class: 'derived',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  conduit_project_agent_refs: {
    class: 'portable-project',
    status: 'needs-owner-call',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: conduit_* sync (agents need handoff history across devices). No secret column found. Merge scope project (not personal) is my proposal',
  },
  conduit_topic_message_acks: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28 (round 2)',
    note: "supersedes the first ruling (queues device-local): an ack is the owner's read state, and a message acked on one device must not re-deliver on another",
  },
  conduit_topic_messages: {
    class: 'portable-project',
    status: 'needs-owner-call',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: conduit_* sync (agents need handoff history across devices). No secret column found. Merge scope project (not personal) is my proposal',
  },
  conduit_topic_subscriptions: {
    class: 'portable-project',
    status: 'needs-owner-call',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: conduit_* sync (agents need handoff history across devices). No secret column found. Merge scope project (not personal) is my proposal',
  },
  conduit_topics: {
    class: 'portable-project',
    status: 'needs-owner-call',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: conduit_* sync (agents need handoff history across devices). No secret column found. Merge scope project (not personal) is my proposal',
  },
  deriver_queue: { class: 'local-only', status: 'draft', source: 'table-classification-draft.md' },
  decision_adr_links: {
    class: 'portable-project',
    status: 'resolved',
    source: 'T13359 (spec cleodocs-rearch-design §4/§10, D11165)',
    note: 'syncing, append-only two-way links D#### decisions ↔ ADR doc slugs; natural composite key (decision_id, adr_slug) in ROW_IDENTITY so both devices derive one uid per pair; unlink is a one-way revoked tombstone latch, never DELETE/re-link',
  },
  conduit_doc_migration_ledger: {
    class: 'portable-project',
    status: 'resolved',
    source: 'T13360 (spec cleodocs-rearch-design §5, D11165)',
    note: 'syncing, append-only migration audit receipts — one row per migrated doc slug (natural key in ROW_IDENTITY); the T13360 accessor never UPDATEs/DELETEs; dangling docs are recorded here with status dangling + reason, never silently imported',
  },
  docs_attachment_refs: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  docs_attachments: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  docs_fts_rows: {
    class: 'derived',
    status: 'optional-transient',
    source: 'T14197 (docs full-text index)',
    note: 'the slug and sha256 each docs_fts rowid holds; syncDocsFts (docs/docs-fts.ts) rebuilds both tables from the synced docs_attachments rows and blob bodies, cheaply and without an LLM. Never captured, never replicated',
  },
  docs_publications: {
    class: 'portable-project',
    status: 'resolved',
    source: 'T13362 (docs-publications.json retirement)',
    note: 'ruling: docs_*; the publication ledger is metadata about which blob was published to which git-tracked path — every column is device-meaningful (owner, blob name, path, sha, timestamp), so the whole row syncs; upsert on the (owner_id, blob_name, published_path) natural key, never a partial update of a single column outside the accessor',
  },
  docs_manifest_entries: {
    class: 'portable-project',
    status: 'needs-owner-call',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: manifests. output_file was not verified to be repo-relative, so it is held device-local until confirmed',
    columns: [
      {
        column: 'output_file',
        class: 'local-only',
        reason: 'may hold an absolute path; unverified',
      },
    ],
  },
  docs_pipeline_manifest: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: manifests; source_file is written repo-relative (memory/manifest-ingestion.ts)',
  },
  docs_wikilinks: {
    class: 'derived',
    status: 'resolved',
    source: 'T12919 (docs sync coverage)',
    note: 'the 2026-09-28 ruling kept it portable as parsed links, but nothing parses bodies (T11826 AC4): rebuildDocsWikilinks (docs/wikilinks.ts) truncates and re-derives every edge from the supersedes/superseded_by/related_tasks/topics columns of the synced docs_attachments rows, cheaply and without an LLM. Syncing it would replay a full delete and re-insert on every docs write and make a second source of truth. Never captured, never replicated',
  },
  evidence_ac_bindings: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_evidence_ac_bindings',
  },
  experiments: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: experiments (both twins)',
  },
  external_task_links: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_external_task_links',
  },
  lifecycle_evidence: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_lifecycle_evidence',
  },
  lifecycle_gate_results: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_lifecycle_gate_results',
  },
  lifecycle_pipelines: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_lifecycle_pipelines',
  },
  lifecycle_stages: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_lifecycle_stages',
  },
  lifecycle_transitions: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_lifecycle_transitions',
  },
  manifest_entries: {
    class: 'portable-project',
    status: 'needs-owner-call',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: manifests. output_file was not verified to be repo-relative, so it is held device-local until confirmed',
    columns: [
      {
        column: 'output_file',
        class: 'local-only',
        reason: 'may hold an absolute path; unverified',
      },
    ],
  },
  nexus_code_index: {
    class: 'derived',
    status: 'draft',
    source: 'draft §1.9 (rebuilt by cleo nexus analyze)',
  },
  nexus_contracts: {
    class: 'derived',
    status: 'draft',
    source: 'draft §1.9 (rebuilt by cleo nexus analyze)',
  },
  nexus_nodes: {
    class: 'derived',
    status: 'draft',
    source: 'draft §1.9 (rebuilt by cleo nexus analyze)',
  },
  nexus_relation_weights: {
    class: 'portable-personal',
    status: 'needs-owner-call',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'co-access weights come from usage, not from `nexus analyze`, so they are outside the narrow derived set; confirm whether they carry knowledge',
  },
  nexus_relations: {
    class: 'derived',
    status: 'draft',
    source: 'draft §1.9 (rebuilt by cleo nexus analyze)',
  },
  nexus_symbols_fts: { class: 'derived', status: 'draft', source: 'table-classification-draft.md' },
  pi_session_entries: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: agent session history; personal like sessions',
  },
  pi_session_leaf: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: agent session history; personal like sessions',
  },
  pipeline_manifest: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'live bare twin; ruling: pipeline_manifest',
  },
  playbook_approvals: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'T12535 (playbook twin collapse)',
    dropTask: 'T12535',
    liveTwin: 'tasks_playbook_approvals',
    note: 'store/twin-collapse.ts carries its rows into the live twin at every open and freezes it (an older build writing it gets the upgrade message); nothing writes it',
    columns: [
      {
        column: 'token',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
    ],
  },
  playbook_runs: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'T12535 (playbook twin collapse)',
    dropTask: 'T12535',
    liveTwin: 'tasks_playbook_runs',
    note: 'store/twin-collapse.ts carries its rows into the live twin at every open and freezes it (an older build writing it gets the upgrade message); nothing writes it',
  },
  pr_commits: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_pr_commits',
  },
  pr_tasks: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_pr_tasks',
  },
  pull_requests: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_pull_requests',
  },
  release_artifacts: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_release_artifacts',
    note: 'The JSON seed applied §F.11 to this bare twin; §F.11 rules on the live prefixed tasks_release_artifacts, and §2.2 lists the bare table as frozen',
  },
  release_changes: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_release_changes',
    note: 'The JSON seed applied §F.11 to this bare twin; §F.11 rules on the live prefixed tasks_release_changes, and §2.2 lists the bare table as frozen',
  },
  release_changesets: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_release_changesets',
  },
  release_commits: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_release_commits',
  },
  releases: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_releases',
  },
  schedules: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: definitions sync. The table has no lease/claim column (schedule_id, cron_expr, title, description, enabled, timestamps); execution claims live elsewhere',
  },
  schema_meta: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'T12535 PR 1 (atomic twin collapse)',
    dropTask: 'T12535',
    liveTwin: 'tasks_schema_meta',
    note: 'physically identical to its live twin; store/twin-collapse.ts carries its rows there at every open (initial collapse, then incremental re-merge while an older build still writes it). One sanctioned write-through reaches this table: mirrorCounterToBare raises only the counter field of a counter key (task_id_sequence, sqlite_snapshot_gate, file_meta) to the twin value, in the same transaction as the twin write, so the 2026.9.20 build, which still allocates from this bare counter, cannot reissue an id; nothing else writes it (T12724)',
  },
  selfimprove_dhq: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: selfimprove_dhq; INTEGER id, key the uid on dhq_id',
  },
  session_handoff_entries: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_session_handoff_entries',
  },
  session_narrative: {
    class: 'portable-personal',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  session_terminal_bindings: {
    class: 'local-only',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'terminal identity keys (env/ppid) are meaningless off-device',
  },
  sessions: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_sessions',
    columns: [
      {
        column: 'owner_auth_token',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
    ],
  },
  sqlite_sequence: {
    class: 'local-only',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  status_registry: {
    class: 'local-only',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'static seed recreated by migrations; not in the narrow derived set',
  },
  sticky_tags: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'T12535 PR 1 (atomic twin collapse)',
    dropTask: 'T12535',
    liveTwin: 'brain_sticky_tags',
    note: 'physically identical to its live twin (was portable-personal while live); store/twin-collapse.ts carries its rows there at every open (initial collapse, then incremental re-merge while an older build still writes it) and never writes this table',
  },
  task_acceptance_criteria: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_task_acceptance_criteria',
  },
  task_acceptance_criteria_history: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_task_acceptance_criteria_history',
  },
  task_commits: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_task_commits',
  },
  task_dependencies: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_task_dependencies',
  },
  task_labels: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_task_labels',
  },
  task_relations: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_task_relations',
  },
  task_work_history: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_task_work_history',
  },
  tasks: {
    class: 'local-only',
    status: 'frozen-legacy',
    source: 'draft §2.2',
    dropTask: 'T12535',
    liveTwin: 'tasks_tasks',
  },
  tasks_acceptance_projection_dirty: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28 (round 2)',
    note: 'derived only if a deterministic rebuild path exists, and none does: the only writer is the seed INSERT in migrations/drizzle-tasks/20260525000070_t10570-acceptance-projection-state/migration.sql:27; tasks/ac-table.ts:531 rebuildChildProjectionAc rebuilds child_task criterion rows, never this table, and doctor/acceptance-drift.ts:46 documents it as unmaintained since 2026-05-26',
  },
  tasks_acceptance_projection_state: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28 (round 2)',
    note: 'derived only if a deterministic rebuild path exists, and none does: the only writer is the seed INSERT in migrations/drizzle-tasks/20260525000070_t10570-acceptance-projection-state/migration.sql:27; tasks/ac-table.ts:531 rebuildChildProjectionAc rebuilds child_task criterion rows, never this table, and doctor/acceptance-drift.ts:46 documents it as unmaintained since 2026-05-26',
  },
  tasks_adr_relations: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_adr_task_links: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_agent_credentials: {
    class: 'portable-secret',
    status: 'draft',
    source: 'table-classification-draft.md',
    columns: [
      {
        column: 'api_key_encrypted',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
    ],
  },
  tasks_agent_error_log: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28 (round 2)',
  },
  tasks_agent_instances: {
    class: 'local-only',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_architecture_decisions: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_audit_log: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev §F.8',
    rowRouting: {
      column: 'domain',
      routes: {
        tasks: 'portable-project',
        session: 'portable-personal',
        memory: 'portable-personal',
        check: 'portable-project',
        pipeline: 'portable-project',
        orchestrate: 'portable-personal',
        tools: 'portable-personal',
        admin: 'portable-personal',
        nexus: 'portable-personal',
        sticky: 'portable-personal',
        intelligence: 'portable-personal',
        diagnostics: 'portable-personal',
        docs: 'portable-project',
        playbook: 'portable-project',
        sentient: 'portable-project',
        release: 'portable-project',
        llm: 'portable-personal',
        provenance: 'portable-project',
        upgrade: 'portable-project',
        worktree: 'portable-personal',
        focus: 'portable-personal',
        attention: 'portable-personal',
        selfimprove: 'portable-personal',
        service: 'portable-personal',
        account: 'portable-personal',
        provider: 'portable-personal',
        model: 'portable-personal',
        profile: 'portable-personal',
        // The files of a goal never leave the device, and its text is one person's.
        goal: 'portable-personal',
        // Removed domains: old rows still carry them.
        conduit: 'portable-personal',
        issues: 'portable-personal',
        lifecycle: 'portable-personal',
        providers: 'portable-personal',
        research: 'portable-personal',
        sharing: 'portable-personal',
        skills: 'portable-personal',
        system: 'portable-personal',
        validate: 'portable-personal',
      },
      otherwise: 'portable-personal',
      reason:
        'cloud-source-of-truth §6.5: an audit row repeats the parameters of its command, so it has the class of what the command writes. A domain is shared only when all its commands write shared rows; a removed or unknown one is personal. Rows without a domain are task history (T16087)',
    },
  },
  tasks_background_jobs: {
    class: 'local-only',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_brain_release_links: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_commit_files: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: PR/commit/release links replicate, ALL rows (history is cheap)',
  },
  tasks_commits: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: PR/commit/release links replicate, ALL rows (history is cheap)',
    columns: [
      {
        column: 'project_hash',
        class: 'local-only',
        reason: 'path-derived hash of the project root on this device (ADR-094)',
      },
    ],
  },
  tasks_display_id_aliases: {
    class: 'portable-project',
    status: 'resolved',
    source: 'T12341 (row uids; spec t12341-uid-scheme §9)',
    note: 'displaced display ids (a T#### re-minted on a merge collision) must resolve on every device and for every collaborator; ADR-094 alias pattern',
  },
  tasks_ac_uid_graveyard: {
    class: 'local-only',
    status: 'resolved',
    source: 'T12341 (row uids; spec t12341-uid-scheme §6.5)',
    note: 'repair scratch: uids of deleted acceptance criteria, so the next open re-links a criterion an older build recreated; pruned at every open',
  },
  tasks_evidence_ac_bindings: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_experiments: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: experiments (both twins)',
  },
  tasks_external_task_links: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_goal: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28 (round 2)',
    note: 'per-agent goal state (turn budget, verdict); an agent resuming on another device needs it. No bare `goal` twin exists',
  },
  tasks_goal_file: {
    class: 'local-only',
    status: 'resolved',
    source: 'T16589 (a goal lives in the CLEO store)',
    note: 'the bytes of a goal, whose ledger and evidence hold home paths and command output; backups carry them, sync does not until those paths are taken out (T16413)',
  },
  tasks_goal_wait: {
    class: 'portable-project',
    status: 'resolved',
    source: 'T15869 CLEO/OpenGoal durable-wait contract',
    note: 'goal waits must survive harness and device transitions without losing the holder or generation fence',
  },
  tasks_goal_wait_outcome: {
    class: 'portable-project',
    status: 'resolved',
    source: 'T15869 CLEO/OpenGoal durable-wait contract',
    note: 'terminal wait observations are portable evidence and must replay once after a restart or device move',
  },
  tasks_identity_quarantine: {
    class: 'local-only',
    status: 'resolved',
    source: 'T12341 (row uids; spec t12341-uid-scheme §6.4)',
    note: 'staging for incoming rows a merge cannot place yet (uid or display-id collision awaiting its authority, or a reference awaiting one); re-pulled from sync if lost',
  },
  tasks_lifecycle_evidence: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_lifecycle_gate_results: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_lifecycle_pipelines: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_lifecycle_stages: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_lifecycle_transitions: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_playbook_approvals: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28 (round 2)',
    columns: [
      {
        column: 'token',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
    ],
  },
  tasks_playbook_runs: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28 (round 2)',
  },
  tasks_pr_commits: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: PR/commit/release links replicate, ALL rows (history is cheap)',
  },
  tasks_pr_tasks: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: PR/commit/release links replicate, ALL rows (history is cheap)',
  },
  tasks_pull_requests: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: PR/commit/release links replicate, ALL rows (history is cheap)',
    columns: [
      {
        column: 'project_hash',
        class: 'local-only',
        reason: 'path-derived hash of the project root on this device (ADR-094)',
      },
    ],
  },
  tasks_release_artifacts: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev §F.11',
  },
  tasks_release_changes: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev §F.11',
  },
  tasks_release_changesets: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: PR/commit/release links replicate, ALL rows (history is cheap)',
  },
  tasks_release_commits: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: PR/commit/release links replicate, ALL rows (history is cheap)',
  },
  tasks_releases: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev §F.11',
    columns: [
      {
        column: 'project_hash',
        class: 'local-only',
        reason: 'path-derived hash of the project root on this device (ADR-094)',
      },
    ],
  },
  tasks_schema_meta: {
    class: 'local-only',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_row_identity_meta: {
    class: 'local-only',
    status: 'resolved',
    source: 'T12341 (row uids; spec t12341-uid-scheme §12.1)',
    note: 'the identity recipe version this store derived its uids with, and the sync layer marker; per-store state',
  },
  tasks_saved_records: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'T16577 saved agent state; lead ruling 2026-12-29',
    note: 'append-only text agents save or a hook captures, private like sessions; rows merge as a union',
  },
  tasks_session_handoff_entries: {
    class: 'portable-personal',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_sessions: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev §F.7',
    columns: [
      {
        column: 'owner_auth_token',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
    ],
  },
  tasks_status_registry: {
    class: 'local-only',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'static seed recreated by migrations; not in the narrow derived set',
  },
  tasks_task_acceptance_criteria: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_task_acceptance_criteria_history: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_task_commits: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: PR/commit/release links replicate, ALL rows (history is cheap)',
  },
  tasks_task_dependencies: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_task_labels: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_task_operation_results: {
    class: 'portable-project',
    status: 'resolved',
    source: 'T14981 durable task/v1 idempotency and single-use grant consumption',
    note: 'one verified sender/project/task/sequence result and one consumed grant jti per operation; replay prevents duplicate ledger mutations across restarts and devices',
  },
  tasks_task_claim_reservations: {
    class: 'portable-project',
    status: 'resolved',
    source: 'T14981 bounded task/v1 handoff reservation',
    note: 'one live target reservation per task; only the named persona may acquire before the bounded expiry',
  },
  tasks_lead_records: {
    class: 'portable-project',
    status: 'resolved',
    source: 'T15642 standing directives (design lead-continuity-crash-proof-design §3.2)',
    note: 'append-only lead intent; rows merge as a union, so a directive written on one device is never lost to another',
  },
  tasks_rpc_grant_usage: {
    class: 'portable-project',
    status: 'resolved',
    source: 'T14981 durable cleo-rpc single-use authorization',
    note: 'one consumed grant or confirm ticket per jti, with its operation response for replay after restart',
  },
  tasks_task_v1_outbox: {
    class: 'local-only',
    status: 'resolved',
    source: 'T14981 durable outbound task/v1 projection',
    note: 'host-local sender sequences, sealed facts and delivery receipts; AgentMBX owns cross-host mailbox replication',
  },
  tasks_task_relations: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  tasks_task_work_history: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'ruling: work history syncs; personal per §F.7 (sessions are personal)',
  },
  tasks_tasks: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
    columns: [
      ...(
        [
          '$.evidence.*.atoms[*].resolvedPath',
          '$.evidence.*.atoms[*].files[*].resolvedPath',
        ] as const
      ).map((jsonPath) => ({
        column: 'verification_json',
        class: 'strip' as const,
        jsonPath,
        reason:
          '§F.14 / PR #1570: evidence resolvedPath is an absolute path on the verifying device (ADR-094)',
      })),
      ...(
        [
          '$.evidence.*.atoms[*].path',
          '$.evidence.*.atoms[*].files[*].path',
          '$.evidence.*.atoms[*].testFiles[*]',
          '$.gateResults[*].binding.identity.projectRoot',
          '$.gateResults[*].binding.invocation.cwd',
          '$.gateResults[*].binding.invocation.executable',
          '$.gateResults[*].binding.artifacts[*].path',
        ] as const
      ).map((jsonPath) => ({
        column: 'verification_json',
        class: 'strip' as const,
        jsonPath,
        absoluteOnly: true as const,
        reason: 'T16407: an absolute path here names a directory of the verifying device',
      })),
      ...(
        [
          'claimed_by_session',
          'claimed_by_agent',
          'claimed_at',
          'lease_expires_at',
          'claim_epoch',
        ] as const
      ).map((column) => ({
        column,
        class: 'local-only' as const,
        reason:
          'T12502: the agent claim lease names a session on this device and a wall-clock expiry; meaningless on a peer',
      })),
    ],
  },
  tasks_token_usage: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-29 (journal spec review, Q9)',
    note: 'ruling: token_usage is portable (cost history), merged per person (keyed by session, and sessions are personal)',
  },
  tasks_uid_aliases: {
    class: 'portable-project',
    status: 'resolved',
    source: 'T12341 (row uids; spec t12341-uid-scheme §6.4)',
    note: 'uid re-keys after a detected uid collision; every device must resolve the old uid',
  },
  tasks_warp_chain_instances: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28 (round 2)',
  },
  tasks_warp_chains: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
  token_usage: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-29 (journal spec review, Q9)',
    note: 'live bare twin of tasks_token_usage; same ruling',
  },
  warp_chain_instances: {
    class: 'portable-project',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28 (round 2)',
    note: 'supersedes draft §2.1 (P / L): running chain instances resume on another device. Both twins carry the ruling',
  },
  warp_chains: {
    class: 'portable-project',
    status: 'draft',
    source: 'table-classification-draft.md',
  },
};

/**
 * The project store's free text that other devices and Cleo Nexus receive with
 * every home directory as `~` (T16413). The gate test
 * `home-path-columns.test.ts` fails for a synced text column that is neither
 * here nor named there with the reason why it travels as it is.
 *
 * The global store is one person's own and has no list.
 */
const HOME_PATH_TEXT: Readonly<Record<string, readonly string[]>> = {
  brain_attention: ['content'],
  brain_backfill_runs: ['rollback_snapshot_json', 'source'],
  brain_consolidation_events: ['step_results_json'],
  brain_decisions: [
    'decision',
    'rationale',
    'outcome',
    'alternatives_json',
    'tier_promotion_reason',
    'adr_path',
  ],
  brain_learnings: ['insight', 'source', 'application', 'tier_promotion_reason'],
  brain_modulators: ['description'],
  brain_observations: [
    'title',
    'subtitle',
    'narrative',
    'facts_json',
    'concepts_json',
    'project',
    'files_read_json',
    'files_modified_json',
    'tier_promotion_reason',
    'attachments_json',
    'origin',
    'provenance_chain',
  ],
  brain_page_edges: ['provenance'],
  brain_page_nodes: ['label', 'metadata_json'],
  brain_patterns: [
    'pattern',
    'context',
    'impact',
    'anti_pattern',
    'mitigation',
    'examples_json',
    'tier_promotion_reason',
  ],
  brain_promotion_log: ['rationale_json'],
  brain_retrieval_log: ['query'],
  brain_session_narrative: ['narrative'],
  brain_sticky_notes: ['content', 'converted_to_json'],
  brain_transcript_events: ['content'],
  conduit_attachment_approvals: ['comment'],
  conduit_attachment_versions: ['change_summary'],
  conduit_attachments: ['title', 'summary'],
  conduit_doc_heads: ['last_conflict_json'],
  conduit_doc_migration_ledger: ['reason'],
  conduit_doc_slug_aliases: ['reason'],
  docs_attachments: ['attachment_json', 'summary'],
  tasks_audit_log: ['details_json', 'before_json', 'after_json', 'error_message'],
  tasks_commits: ['message', 'subject'],
  tasks_goal_wait: ['abandonment_reason'],
  tasks_lead_records: ['body_json'],
  tasks_lifecycle_evidence: ['uri', 'description'],
  tasks_lifecycle_gate_results: ['details', 'reason'],
  tasks_lifecycle_stages: [
    'block_reason',
    'skip_reason',
    'notes_json',
    'metadata_json',
    'output_file',
    'provenance_chain_json',
  ],
  tasks_playbook_approvals: ['reason'],
  tasks_playbook_runs: ['bindings', 'error_context'],
  tasks_pull_requests: ['title', 'body'],
  tasks_release_artifacts: ['url', 'metadata'],
  tasks_release_changes: ['summary', 'description'],
  tasks_release_changesets: ['summary', 'notes', 'breaking'],
  tasks_releases: ['failure_reason', 'tasks_json', 'changelog', 'notes'],
  tasks_rpc_grant_usage: ['response_json'],
  // `source` can be `file:<path>`. Nothing compares `digest` with `text`.
  tasks_saved_records: ['text', 'source', 'parts_json', 'origin_json'],
  tasks_session_handoff_entries: ['handoff_json'],
  tasks_sessions: [
    'name',
    'scope_json',
    'notes_json',
    'handoff_json',
    'debrief_json',
    'stats_json',
  ],
  tasks_task_acceptance_criteria_history: ['previous_text', 'reason'],
  tasks_task_operation_results: ['response_json'],
  tasks_task_relations: ['reason'],
  tasks_tasks: [
    'description',
    'files_json',
    'notes_json',
    'origin',
    'cancellation_reason',
    'verification_json',
    'waiting_for',
  ],
  tasks_token_usage: ['metadata_json'],
};

/**
 * The project store's text that travels with its home directories as written
 * (T16413): a stored hash covers the exact text. Rewritten, another device
 * would read the criterion as changed and its evidence as void, and a patch
 * would not build the document. The path of a publication is part of its row's
 * identity: rewritten, it would name another row. The sync catalog marks these columns, so that a
 * readable stream can refuse them until the person has edited the text.
 */
export const HOME_PATH_KEPT: Readonly<Record<string, readonly string[]>> = {
  conduit_attachment_versions: ['patch_text'],
  docs_publications: ['published_path'],
  tasks_task_acceptance_criteria: ['text'],
  tasks_tasks: ['acceptance_json', 'title'],
};

/** Parts that hold one whole path of the device (T16413), kept as its last segment. */
const PATH_PARTS: Readonly<Record<string, ReadonlyArray<readonly [column: string, path: string]>>> =
  {
    conduit_doc_migration_ledger: [['legacy_path', '$']],
    docs_attachments: [['attachment_json', '$.path']],
    tasks_audit_log: [
      ['details_json', '$.file'],
      ['details_json', '$.worktreePath'],
      ['details_json', '$.toPath'],
    ],
    tasks_session_handoff_entries: [['handoff_json', '$.continuation.worktrees[*]']],
    tasks_sessions: [['handoff_json', '$.continuation.worktrees[*]']],
  };

/** `tables` with the columns of {@link HOME_PATH_TEXT} and {@link PATH_PARTS}. */
function withPathRules(
  tables: Readonly<Record<string, TableRegistryEntry>>,
): Readonly<Record<string, TableRegistryEntry>> {
  const rules = (table: string): ColumnOverride[] => [
    ...(table === 'tasks_audit_log'
      ? [
          {
            column: 'details_json',
            class: 'strip' as const,
            jsonPath: '$.atoms[*].files[*].resolvedPath',
            reason: 'T16413: an absolute path on the verifying device, as in verification_json',
          },
        ]
      : []),
    ...(PATH_PARTS[table] ?? []).map(([column, jsonPath]) => ({
      column,
      class: 'strip' as const,
      jsonPath,
      absoluteOnly: true as const,
      reason: 'T16413: an absolute path here names a directory of the device that wrote it',
    })),
    ...(HOME_PATH_TEXT[table] ?? []).map((column) => ({
      column,
      class: 'strip' as const,
      jsonPath: '$',
      homePaths: true as const,
      reason: "T16413: free text can hold a home directory, which names the device's user",
    })),
  ];
  return Object.fromEntries(
    Object.entries(tables).map(([table, entry]) => {
      const more = rules(table);
      return [
        table,
        more.length === 0 ? entry : { ...entry, columns: [...(entry.columns ?? []), ...more] },
      ];
    }),
  );
}

const GLOBAL_TABLES: Readonly<Record<string, TableRegistryEntry>> = {
  _store_generation: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'T14572',
    note: 'bounded checkpoint ancestry for retained store snapshots; never a replicated user row',
  },

  __catalog_meta: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'draft §3',
    note: 'created lazily by llm/catalog-seeder.ts',
  },
  __drizzle_migrations: { class: 'local-only', status: 'draft', source: 'draft §3' },
  _agent_registry_meta: { class: 'local-only', status: 'draft', source: 'draft §3' },
  _agent_registry_migrations: { class: 'local-only', status: 'draft', source: 'draft §3' },
  cleo_trigger_suspend: {
    class: 'local-only',
    status: 'resolved',
    source:
      'journal spec t12342-t12343-journal-design §3.5 Rule 4, C2 (T12819); global scope T13398',
    note: 'trigger-suspension flag rows, present only inside a suspension frame transaction on this device; read by every global capture trigger; schema-owned and never dropped',
  },
  _sync_capture: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §2.3, §3.5 Rule 2 (T12343)',
    note: 'the capture outbox: one row per captured change, until sealed; this device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12343)',
  },
  _sync_frame: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §2.3, §3.5 Rule 2 (T12343)',
    note: 'one row per chokepoint transaction frame, deleted when unused; this device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12343)',
  },
  _sync_undo: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §2.3, §3.5 Rule 2 (T12343)',
    note: 'full before/after images for rewind, written only while push is on; this device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12343)',
  },
  _sync_txn: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §2.5, §2.6 (T12984)',
    note: 'sealed transactions of this replica, in local commit order, until a persisted segment carries them (S4); the stream carries their content. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12984)',
  },
  _sync_op: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §2.5, §2.6 (T12984)',
    note: 'the ops of each sealed transaction; the stream carries their content. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12984)',
  },
  _sync_apply_intent: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.3 (T12757)',
    note: "what an apply frame wrote, per (tbl, uid, col), for the sealer to subtract from that frame's captures; deleted with the frame. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12757)",
  },
  _sync_inbox: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.1, §3.2 (T12344)',
    note: 'every received transaction with its apply status; applied rows go once a verified checkpoint covers them, the rest stay until resolved. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12344)',
  },
  _sync_conflict: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.2 (T12344)',
    note: 'one row per conflict an apply recorded, kept until resolved; `cleo cloud conflicts` reads it. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12344)',
  },
  _sync_field_leave: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.6 (T12344)',
    note: 'the HLC of the latest explicit leave of an absorbing state per (tbl, uid, col), which the merge reads; rebuilt from the stream. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12344)',
  },
  _sync_row_undo: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.5 Rule 2 (T13193)',
    note: "per sealed local op, the row's merge state (row meta, leaves, frontiers) just before it, so a rebase rewind restores values and merge state together; dropped with the transaction's undo once its echo is sequenced. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13193)",
  },
  _sync_foreign_touch: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.5 Rule 3 (T13193)',
    note: 'rows each applied foreign transaction touched, at its capture position, for the own-echo fast path; pruned past the oldest unsequenced local transaction. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13193)',
  },
  _sync_sequenced: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.5 (T13193)',
    note: 'own transactions whose echo the stream sequenced; a sealed local transaction without a row here is unsequenced. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13193)',
  },
  _sync_segment: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §2.8 Persist before push (T12343)',
    note: "segments this replica built for a stream, at their replicaSeq: the exact sealed bytes a push sends (never re-sealed) and whether the server stored them. This device's outbox only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12343)",
  },
  _sync_uid_alias: {
    class: 'local-only',
    status: 'optional-transient',
    source:
      'journal spec t12342-t12343-journal-design §2.6 K ops; t12341-uid-scheme §6.4 step 1 (T13397)',
    note: "uid re-keys this replica applied, by (table, old uid, old birth fingerprint): a held collision loser's ops and its origin's earlier references follow them to the new uid. Derived from applied K ops, this device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13397)",
  },
  _sync_uid_ref_alias: {
    class: 'local-only',
    status: 'optional-transient',
    source:
      'journal spec t12342-t12343-journal-design §2.6 K ops; t12341-uid-scheme §6.4 step 1 (T13399)',
    note: "one reference boundary per (table, old uid, writer): references to a re-keyed uid written by a replica that had placed the row, before that replica's K or announcement, follow it to the new uid. Derived from applied K ops, this device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13399)",
  },
  _sync_authored: {
    class: 'local-only',
    status: 'optional-transient',
    source: 't12341-uid-scheme §6.4 / §9.2 origin rule (T13399)',
    note: "minted rows this replica sealed an insert of, by (table, uid, birth fingerprint): the collision settle path's origin test, kept after the sealed ops are folded. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13399)",
  },
  _sync_segment_txn: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §2.8 (T12343)',
    note: 'the transactions each persisted segment carries, in order. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12343)',
  },
  _sync_cursor: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.1 Receive (T12343)',
    note: "where this store's pull stands per stream: the PullCursor the journal client verifies the next page against, advanced in the transaction that stages what it covers. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12343)",
  },
  _sync_seen_txn: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.1 Receive (T12343 S5-1)',
    note: 'every transaction id staged from a stream, so a re-delivered transaction is never staged twice (a counter delta would double). This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12343)',
  },
  _sync_seen_floor: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §3.1 Receive (T13318)',
    note: 'per stream and origin replica: the highest local_seq staged, how far its seen-txn rows were pruned, and their row and byte counts. A txn at or below the floor with no seen row is refused. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13318)',
  },
  _sync_retired: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §1.5 Retirement, §3.5 D5 (T13278)',
    note: "replicas a stream's retire transactions retired: successor, last replicaSeq, and the stream seq of the retire, so a late segment applies as history and the fold horizon and remint authority leave them out. Rebuilt from the stream by every receiver. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13278)",
  },
  _sync_readable_store: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'cleo-nexus doc cloud-source-of-truth §6.6 (T15185)',
    note: 'the replica id readable sync knows this store by, and a change of it under way. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T15185)',
  },
  _sync_readable_stream: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'cleo-nexus doc cloud-source-of-truth §6.6 (T15185)',
    note: 'per stream where this device stands in readable sync: state, epochs, handshake, pull cursor and last comparison. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T15185)',
  },
  _sync_readable_outbox: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'cleo-nexus doc cloud-source-of-truth §6.6 (T15185)',
    note: 'signed readable transactions, their exact text stored before the first send, and the outcome the server gave. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T15185)',
  },
  _sync_readable_page: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'cleo-nexus doc cloud-source-of-truth §6.6 (T15185)',
    note: 'pulled pages, kept until all of them are here and are applied in one step. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T15185)',
  },
  _sync_readable_aside: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'cleo-nexus doc cloud-source-of-truth §6.6 (T15185)',
    note: 'pulled rows this version cannot write, whole, with the reason; the only copy this device gets. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T15185)',
  },
  _sync_readable_upload: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'cleo-nexus doc cloud-source-of-truth §6.6 (T15185)',
    note: 'the pages of a running handshake and whether the server stored them. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T15185)',
  },
  _sync_readable_upload_item: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'cleo-nexus doc cloud-source-of-truth §6.6 (T15185)',
    note: 'per row, conflict, cutoff and file the digest a running handshake last sent, so only what changed goes up again. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T15185)',
  },
  _sync_readable_numbers: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'cleo-nexus doc cloud-source-of-truth §6.6 (T15185)',
    note: "number blocks the server lent this store's replica, and the next free number of each. This device only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T15185)",
  },
  _sync_row_meta: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §1.6, §1.7 (T12984)',
    note: 'per-row replication metadata (hlc, fhlc, version, tombstones, chash); rebuilt from the stream and carried in checkpoint bundles with shash stripped, never synced as rows. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12984)',
  },
  _sync_ledger: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §4.3, §3.5 Rule 5 (T12984)',
    note: 'per sync-set table, the sealed live row count and the rows a rebase holds; the ledger check compares count(*) + held with it on this device. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T12984)',
  },
  _sync_quarantine: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §2.5, §4.4 (T13036)',
    note: 'captures the sealer could not read, moved out of the outbox so they never stall it; a table with rows here is suspect for the repair diff. Describes this store only. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled (T13036)',
  },
  _sync_clock: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §1.4-§1.5 (T12342)',
    note: "the HLC clock of this store's replica; describes this physical file, so meaningless on another device. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled",
  },
  _sync_meta: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §1.4-§1.5 (T12342)',
    note: 'store-level sync.* flags and journal bookkeeping; describes this physical file, so meaningless on another device. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled',
  },
  _sync_replica: {
    class: 'local-only',
    status: 'optional-transient',
    source: 'journal spec t12342-t12343-journal-design §1.4-§1.5 (T12342)',
    note: 'the replica binding (inode, birthtime, nonce, device) of this store file; describes this physical file, so meaningless on another device. Created lazily by store/sync/schema.ts when a sync.* flag is first enabled',
  },
  _writer_leases: { class: 'local-only', status: 'draft', source: 'draft §3' },
  _writer_queue: { class: 'local-only', status: 'draft', source: 'draft §3' },
  accounts: {
    class: 'portable-secret',
    status: 'draft',
    source: 'draft §3',
    columns: [
      {
        column: 'secret_enc',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
      {
        column: 'refresh_enc',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
    ],
  },
  agent_registry_accounts: {
    class: 'local-only',
    status: 'resolved',
    source: 'owner decision 2026-10-11 (T12915, cleo docs fetch t13467-global-secrets-sync-design)',
    note: 'its parent agent_registry_users (dormant better-auth mirror) is local-only, so its rows cannot sync',
    columns: [
      {
        column: 'access_token',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
      {
        column: 'refresh_token',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
      {
        column: 'id_token',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
      {
        column: 'password',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
    ],
  },
  agent_registry_agent_capabilities: {
    class: 'derived',
    status: 'resolved',
    source: 'owner decision 2026-10-11 (T12915, cleo docs fetch t13467-global-secrets-sync-design)',
    note: 'rebuilt from agent_registry_agents.capabilities: by syncJunctionTables on a local agent write, and by the apply write API (refreshAgentJunctions) on a received agent insert or capabilities change (T13519)',
  },
  agent_registry_agent_connections: { class: 'local-only', status: 'draft', source: 'draft §3' },
  agent_registry_agent_skills: {
    class: 'derived',
    status: 'resolved',
    source: 'owner decision 2026-10-11 (T12915, cleo docs fetch t13467-global-secrets-sync-design)',
    note: "derived from agent_registry_agents.skills plus this device's local source='cant' rows (agent-install, from the local .cant file): syncJunctionTables on a local write; the apply write API (refreshAgentJunctions) on a received insert or skills change rebuilds the non-cant rows and keeps the cant rows (T13519)",
  },
  agent_registry_agents: {
    class: 'portable-personal',
    status: 'draft',
    source: 'draft §3',
    columns: [
      {
        column: 'owner_id',
        class: 'local-only',
        reason:
          'FK into agent_registry_users, a local-only better-auth mirror (owner decision 2026-10-11, T12915)',
      },
      {
        column: 'organization_id',
        class: 'local-only',
        reason:
          'FK into agent_registry_organization, a local-only better-auth mirror (owner decision 2026-10-11, T12915)',
      },
      {
        column: 'cant_path',
        class: 'local-only',
        reason: 'draft §3: device path or per-device counter',
      },
      {
        column: 'seed_sha256',
        class: 'local-only',
        reason:
          'digest of the packaged seed this device installed at cant_path; proves the local file is unedited (T14654)',
      },
      {
        column: 'messages_sent',
        class: 'local-only',
        reason: 'draft §3: device path or per-device counter',
      },
      {
        column: 'messages_received',
        class: 'local-only',
        reason: 'draft §3: device path or per-device counter',
      },
      {
        column: 'conversation_count',
        class: 'local-only',
        reason: 'draft §3: device path or per-device counter',
      },
      {
        column: 'friend_count',
        class: 'local-only',
        reason: 'draft §3: device path or per-device counter',
      },
      {
        column: 'last_seen',
        class: 'local-only',
        reason: 'draft §3: device path or per-device counter',
      },
      {
        column: 'last_used_at',
        class: 'local-only',
        reason: 'draft §3: device path or per-device counter',
      },
      {
        column: 'webhook_secret',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
      {
        column: 'api_key_hash',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
      {
        column: 'api_key_encrypted',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
    ],
  },
  agent_registry_capabilities: {
    class: 'local-only',
    status: 'resolved',
    source: 'owner decision 2026-10-11 (T12915, cleo docs fetch t13467-global-secrets-sync-design)',
    note: 'frozen legacy catalog carried over from signaldock: no current writer, so nothing to sync',
  },
  agent_registry_claim_codes: {
    class: 'local-only',
    status: 'draft',
    source: 'draft §3',
    note: 'dormant better-auth mirror; server-authoritative if ever used',
  },
  agent_registry_org_agent_keys: {
    class: 'local-only',
    status: 'resolved',
    source: 'owner decision 2026-10-11 (T12915, cleo docs fetch t13467-global-secrets-sync-design)',
    note: 'its parent agent_registry_organization (dormant better-auth mirror) is local-only, so its rows cannot sync',
  },
  agent_registry_organization: {
    class: 'local-only',
    status: 'draft',
    source: 'draft §3',
    note: 'dormant better-auth mirror; server-authoritative if ever used',
  },
  agent_registry_sessions: {
    class: 'local-only',
    status: 'draft',
    source: 'draft §3',
    note: 'dormant better-auth mirror; server-authoritative if ever used',
    columns: [
      {
        column: 'token',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
    ],
  },
  agent_registry_skills: {
    class: 'local-only',
    status: 'resolved',
    source: 'owner decision 2026-10-11 (T12915, cleo docs fetch t13467-global-secrets-sync-design)',
    note: 'frozen legacy catalog carried over from signaldock: no current writer, so nothing to sync',
  },
  agent_registry_users: {
    class: 'local-only',
    status: 'draft',
    source: 'draft §3',
    note: 'dormant better-auth mirror; server-authoritative if ever used',
    columns: [
      {
        column: 'password_hash',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
    ],
  },
  agent_registry_verifications: {
    class: 'local-only',
    status: 'draft',
    source: 'draft §3',
    note: 'dormant better-auth mirror; server-authoritative if ever used',
  },
  agent_service_grants: { class: 'portable-secret', status: 'draft', source: 'draft §3' },
  brain_attention: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'named in the ruling',
  },
  brain_backfill_runs: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'operator workflow history',
  },
  brain_consolidation_events: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'sleep-cycle run history. Identity (T12896): minted append-only uid over frozen content, INTEGER id local (never travels)',
  },
  brain_decisions: {
    class: 'portable-personal',
    status: 'draft',
    source: "draft §3 (the global brain is the user's)",
    rowRouting: {
      column: 'peer_scope',
      routes: {},
      reason:
        "draft §0.3 / §F.9: peer_scope is the per-row personal/project switch. The value→class map is pending: the column defaults to 'project' on every row today, so a value route would promote every memory",
    },
  },
  brain_deriver_queue: {
    class: 'local-only',
    status: 'draft',
    source: 'draft §3 (same split as project §1.8)',
  },
  brain_embeddings: {
    class: 'derived',
    status: 'optional-transient',
    source: 'owner decision 2026-10-14 (T13729)',
    note: 'no global binder creates the vec0 table today (store/memory-sqlite.ts initializeBrainVec runs for the project brain only), so this entry is pinned optional-transient by the Gate A test. Like its project twin it is a local cache rebuilt per machine; supersedes the cleo-dev ruling of 2026-09-28 (round 2) that made it portable-personal',
  },
  brain_learnings: {
    class: 'portable-personal',
    status: 'draft',
    source: "draft §3 (the global brain is the user's)",
    rowRouting: {
      column: 'peer_scope',
      routes: {},
      reason:
        "draft §0.3 / §F.9: peer_scope is the per-row personal/project switch. The value→class map is pending: the column defaults to 'project' on every row today, so a value route would promote every memory",
    },
  },
  brain_memory_links: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'named in the ruling',
  },
  brain_memory_trees: {
    class: 'derived',
    status: 'resolved',
    source: 'team-lead decision 2026-10-10 (T12896)',
    note: 'surprisal clustering output that the surprisal pass deletes and rebuilds every cycle (surprisal-tree.ts), so each device recomputes it from the synced brain_observations; brain_observations.tree_id stays stripped from ops and is recomputed with it. Never captured, never replicated',
  },
  brain_modulators: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'cleo-dev ruling (final, 2026-09-28): learned modulator state syncs. Identity (T12896): minted append-only uid over frozen content, INTEGER id local (never travels)',
  },
  brain_observations: {
    class: 'portable-personal',
    status: 'draft',
    source: "draft §3 (the global brain is the user's)",
    rowRouting: {
      column: 'peer_scope',
      routes: {},
      reason:
        "draft §0.3 / §F.9: peer_scope is the per-row personal/project switch. The value→class map is pending: the column defaults to 'project' on every row today, so a value route would promote every memory",
    },
    columns: [
      {
        column: 'tree_id',
        class: 'strip',
        reason: '§F.10: points at derived brain_memory_trees (AI id); null it in ops and recompute',
      },
    ],
  },
  brain_observations_staging: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'sweep staging; same family as brain_v2_candidate, which the ruling names',
  },
  brain_page_edges: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'brain graph written by consolidation (163,969 rows live); weight/reinforcement_count are in-place counters',
  },
  brain_page_nodes: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'brain graph written by consolidation and graph-auto-populate, not by nexus analyze; carries reinforcement counters',
  },
  brain_patterns: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'writer verified: memory/specialists.ts (LLM Induction/CodePattern specialists) and sleep-consolidation.ts',
  },
  brain_plasticity_events: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-29 (journal spec review, Q11)',
    note: "supersedes the 2026-09-28 local-only ruling under the owner's direction that the cloud backs up everything: STDP event history is learned state a new device would otherwise lose. Append-only with 14M+ lifetime inserts, so it sets the journal's op-rate ceiling; retention is journal spec Q15. Identity (T12896): minted append-only uid over frozen content, INTEGER id local (never travels), integer refs travel as uids",
  },
  brain_promotion_log: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'named in the ruling',
  },
  brain_retrieval_log: {
    class: 'portable-personal',
    status: 'needs-owner-call',
    source: 'cleo-dev ruling 2026-09-28',
    note: '"all brain_*" per the ruling, but it is retrieval telemetry (2,030 rows); confirm it carries knowledge. Identity (T12896): minted uid, INTEGER id local (never travels); not append-only, the reward pass labels reward_signal later',
  },
  brain_schema_meta: {
    class: 'local-only',
    status: 'draft',
    source: 'draft §3 (same split as project §1.8)',
  },
  brain_session_narrative: {
    class: 'portable-personal',
    status: 'draft',
    source: "draft §3 (the global brain is the user's)",
  },
  brain_sticky_notes: {
    class: 'portable-personal',
    status: 'draft',
    source: "draft §3 (the global brain is the user's)",
  },
  brain_sticky_tags: {
    class: 'portable-personal',
    status: 'draft',
    source: "draft §3 (the global brain is the user's)",
  },
  brain_transcript_events: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'named in the ruling; raw transcripts are PII-heavy',
  },
  brain_usage_log: {
    class: 'portable-personal',
    status: 'needs-owner-call',
    source: 'cleo-dev ruling 2026-09-28',
    note: '"all brain_*" per the ruling, but it is feedback telemetry (10,152 rows) that drives quality scores; confirm. Identity (T12896): minted append-only uid over frozen content, INTEGER id local (never travels)',
  },
  brain_weight_history: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-29 (journal spec review, Q11)',
    note: "supersedes the 2026-09-28 local-only ruling under the owner's direction that the cloud backs up everything: STDP event history is learned state a new device would otherwise lose. Append-only with 14M+ lifetime inserts, so it sets the journal's op-rate ceiling; retention is journal spec Q15. Identity (T12896): minted append-only uid over frozen content, INTEGER id local (never travels), integer refs travel as uids",
  },
  models_catalog: {
    class: 'local-only',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'seeded from models.dev by llm/catalog-seeder.ts; not in the narrow derived set',
  },
  nexus_audit_log: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28 (round 2)',
    note: "the owner's nexus audit history; supersedes draft §3 (local-only)",
  },
  nexus_code_index: {
    class: 'derived',
    status: 'draft',
    source: 'draft §3',
    note: 'orphaned global copy (ADR-090); the graph lives in project scope',
  },
  nexus_contracts: {
    class: 'derived',
    status: 'draft',
    source: 'draft §3',
    note: 'orphaned global copy (ADR-090); the graph lives in project scope',
  },
  nexus_nodes: {
    class: 'derived',
    status: 'draft',
    source: 'draft §3',
    note: 'orphaned global copy (ADR-090); the graph lives in project scope',
  },
  nexus_project_id_aliases: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28 (round 2)',
    note: 'old project ids resolve on every device the owner uses; supersedes draft §3 (local-only)',
  },
  nexus_devices: {
    class: 'portable-personal',
    status: 'resolved',
    source:
      'cleo-dev ruling 2026-09-28 (round 2); drizzle-cleo-global t12510 (T12510, epic T12496)',
    note: "the owner's device list: one row per machine, so each device sees the others",
  },
  nexus_project_git_state: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'drizzle-cleo-global t12511 (T12511)',
    note: 'per-device probe rows; other-device view requires sync',
    columns: [
      {
        column: 'remote_url',
        class: 'strip',
        reason:
          'cleo-dev ruling 2026-09-28 (round 2): a remote URL can embed credentials (https://user:token@host); stripped from outgoing ops and re-probed on the receiver',
      },
      {
        column: 'head_committed_at',
        class: 'local-only',
        reason:
          'T12721 (drizzle-cleo-global t12721): per-device probe observation; the cloud receives it only as ReplicaPresence.git.lastCommitAt through the path-free presence mapper, never through store sync',
      },
    ],
  },
  nexus_project_locations: {
    class: 'portable-personal',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28 (round 2); drizzle-cleo-global t12469 / t12470 (T12469)',
    note: "per-device rows keyed (project_id, device_id, path): each device syncs its own rows so the owner can see where a project lives elsewhere; a peer never overwrites this device's path",
  },
  nexus_project_paths: { class: 'local-only', status: 'draft', source: 'draft §3' },
  nexus_project_registry: {
    class: 'portable-personal',
    status: 'draft',
    source: 'draft §3',
    columns: [
      {
        column: 'project_path',
        class: 'local-only',
        reason: 'draft §3: path, host or per-device health/counter value',
      },
      {
        column: 'brain_db_path',
        class: 'local-only',
        reason: 'draft §3: path, host or per-device health/counter value',
      },
      {
        column: 'tasks_db_path',
        class: 'local-only',
        reason: 'draft §3: path, host or per-device health/counter value',
      },
      {
        column: 'project_hash',
        class: 'local-only',
        reason: 'draft §3: path, host or per-device health/counter value',
      },
      {
        column: 'stats_json',
        class: 'local-only',
        reason: 'draft §3: path, host or per-device health/counter value',
      },
      {
        column: 'last_indexed',
        class: 'local-only',
        reason: 'draft §3: path, host or per-device health/counter value',
      },
      {
        column: 'last_seen',
        class: 'local-only',
        reason: 'draft §3: path, host or per-device health/counter value',
      },
      {
        column: 'last_sync',
        class: 'local-only',
        reason: 'draft §3: path, host or per-device health/counter value',
      },
      {
        column: 'task_count',
        class: 'local-only',
        reason: 'draft §3: path, host or per-device health/counter value',
      },
      {
        column: 'last_probed_at',
        class: 'local-only',
        reason: 'T12512: per-device probe instant (health, sync, git probe)',
      },
      {
        column: 'last_opened_at',
        class: 'local-only',
        reason: 'T12512: per-device instant of the last real CLI use',
      },
    ],
  },
  nexus_relations: {
    class: 'derived',
    status: 'draft',
    source: 'draft §3',
    note: 'orphaned global copy (ADR-090); the graph lives in project scope',
  },
  nexus_schema_meta: { class: 'local-only', status: 'draft', source: 'draft §3' },
  nexus_sigils: { class: 'portable-personal', status: 'draft', source: 'draft §3' },
  nexus_user_profile: { class: 'portable-personal', status: 'draft', source: 'draft §3' },
  office: {
    class: 'local-only',
    status: 'resolved',
    source: 'drizzle-cleo-global t15167 (T15167, epic T15150)',
    note: 'the office record (who owns what at every scope) on this device; becomes portable with the Nexus office mirror and cross-device directory, a follow-up of epic T15150. Backed up like every table',
  },
  office_event: {
    class: 'local-only',
    status: 'resolved',
    source: 'drizzle-cleo-global t15167 (T15167, epic T15150)',
    note: 'append-only office history (designations, offers, claims, declines, releases, reminders, lapses, duty samples); syncs with the office mirror follow-up of epic T15150',
  },
  pi_session_entries: {
    class: 'local-only',
    status: 'draft',
    source: 'draft §3',
    note: 'global copy exists only for DDL convergence; the store opens project scope',
  },
  pi_session_leaf: {
    class: 'local-only',
    status: 'draft',
    source: 'draft §3',
    note: 'global copy exists only for DDL convergence; the store opens project scope',
  },
  providers: {
    class: 'local-only',
    status: 'needs-owner-call',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'seeded from models.dev and recreated locally; not in the narrow derived set. User-added rows (source column) would need portable-personal',
  },
  schedules: {
    class: 'local-only',
    status: 'draft',
    source: 'draft §3',
    note: 'global copy exists only for DDL convergence; the store opens project scope',
  },
  selfimprove_dhq: {
    class: 'local-only',
    status: 'draft',
    source: 'draft §3',
    note: 'global copy exists only for DDL convergence; the store opens project scope',
  },
  service_configs: {
    class: 'portable-secret',
    status: 'draft',
    source: 'draft §3',
    columns: [
      {
        column: 'client_secret_enc',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
    ],
  },
  service_connections: {
    class: 'portable-secret',
    status: 'draft',
    source: 'draft §3',
    columns: [
      {
        column: 'credentials_enc',
        class: 'portable-secret',
        reason: 'credential column (CREDENTIAL_COLUMNS, store/portable-bundle-scan.ts)',
      },
    ],
  },
  session_manifest: {
    class: 'local-only',
    status: 'resolved',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'mirror of project sessions (which sync via the project store); carries project_path',
  },
  skills_skill_patches: { class: 'portable-personal', status: 'draft', source: 'draft §3' },
  skills_skill_reviews: {
    class: 'portable-personal',
    status: 'needs-owner-call',
    source: 'draft §3',
  },
  skills_skill_usage: {
    class: 'portable-personal',
    status: 'needs-owner-call',
    source: 'cleo-dev ruling 2026-09-28',
    note: 'usage history, by analogy with token_usage (cost history is portable); confirm',
  },
  skills_skills: {
    class: 'portable-personal',
    status: 'draft',
    source: 'draft §3',
    columns: [
      {
        column: 'install_path',
        class: 'local-only',
        reason: 'draft §3: install path on this device',
      },
      {
        column: 'canonical_path',
        class: 'local-only',
        reason: 'draft §3: install path on this device',
      },
      {
        column: 'archived_from_path',
        class: 'local-only',
        reason: 'draft §3: install path on this device',
      },
    ],
  },
  sqlite_sequence: { class: 'local-only', status: 'draft', source: 'draft §3' },
  telemetry_events: { class: 'local-only', status: 'draft', source: 'draft §3' },
  telemetry_schema_meta: { class: 'local-only', status: 'draft', source: 'draft §3' },
};

/**
 * FTS5 tables by their explicit base names. A pattern never classifies by a
 * bare `_fts` suffix: a future table that merely ends in `_fts` must fail
 * Gate A until someone decides it is really an index. Each base covers the
 * FTS5 virtual table itself plus its five known shadow tables.
 */
const FTS5_BASES = [
  'brain_decisions_fts',
  'brain_learnings_fts',
  'brain_observations_fts',
  'brain_patterns_fts',
  'conduit_messages_fts',
  // T14197: the docs store's full-text index, rebuilt from `attachments` by syncDocsFts.
  'docs_fts',
  'nexus_symbols_fts',
] as const;

/** The FTS5 virtual tables above and their `_config/_content/_data/_docsize/_idx` shadows. */
const FTS5_RULE: TablePatternRule = {
  match: `^(${FTS5_BASES.join('|')})(_(config|content|data|docsize|idx))?$`,
  class: 'derived',
  reason: 'FTS5 virtual table or shadow; rebuilt by triggers on the replica',
};

/**
 * The sqlite-vec (vec0) shadow tables of `brain_embeddings`, by their known
 * names (`metadata*` back the `model` metadata column, T13740). The `brain_embeddings` virtual table itself is an explicit
 * derived entry in both scopes (owner decision 2026-10-14, T13729).
 */
const VEC0_SHADOW_RULE: TablePatternRule = {
  match:
    '^brain_embeddings_(chunks|info|rowids|vector_chunks[0-9]{2}|metadatachunks[0-9]{2}|metadatatext[0-9]{2})$',
  class: 'derived',
  reason: 'sqlite-vec shadow table of brain_embeddings; rebuilt from the virtual table',
};

/** FTS5 and sqlite-vec shadow families plus exodus recovery scratch (project). */
const PROJECT_PATTERNS: readonly TablePatternRule[] = [
  FTS5_RULE,
  VEC0_SHADOW_RULE,
  {
    match: '^_exodus_recovery_.+$',
    class: 'local-only',
    reason: 'exodus recovery scratch (draft §2.3)',
  },
];

/** FTS5 and sqlite-vec shadow families (global). */
const GLOBAL_PATTERNS: readonly TablePatternRule[] = [FTS5_RULE, VEC0_SHADOW_RULE];

/** Project tables that exist but await an owner ruling; they have no class. */
const PROJECT_PENDING: readonly PendingTableClassification[] = [];

/** Global tables that exist but await an owner ruling; they have no class. */
const GLOBAL_PENDING: readonly PendingTableClassification[] = [];

/**
 * The classification registry for the project `cleo.db`.
 *
 * @task T12332
 */
export const PROJECT_TABLE_REGISTRY: TableScopeRegistry = {
  scope: 'project',
  tables: withPathRules(PROJECT_TABLES),
  patterns: PROJECT_PATTERNS,
  pending: PROJECT_PENDING,
};

/**
 * The classification registry for the global `cleo.db`.
 *
 * @task T12332
 */
export const GLOBAL_TABLE_REGISTRY: TableScopeRegistry = {
  scope: 'global',
  tables: GLOBAL_TABLES,
  patterns: GLOBAL_PATTERNS,
  pending: GLOBAL_PENDING,
};

/**
 * Every class a table can carry, in a stable order for reports.
 *
 * @task T12332
 */
export const TABLE_CLASSES: readonly TableClass[] = [
  'portable-project',
  'portable-personal',
  'portable-secret',
  'local-only',
  'derived',
];

/**
 * What each class means for the two tiers.
 *
 * `backup` is `true` for EVERY class: that is the tier-1 invariant, and it is
 * typed as the literal `true` so a class can never opt out. `sync` is tier 2.
 *
 * @task T12332
 */
export const TABLE_CLASS_POLICY: Readonly<Record<TableClass, { backup: true; sync: boolean }>> = {
  'portable-project': { backup: true, sync: true },
  'portable-personal': { backup: true, sync: true },
  'portable-secret': { backup: true, sync: true },
  'local-only': { backup: true, sync: false },
  derived: { backup: true, sync: false },
};

/**
 * Return the registry for a scope.
 *
 * @param scope - Which `cleo.db` the table lives in.
 * @returns That scope's registry.
 * @task T12332
 */
export function getTableRegistry(scope: TableScope): TableScopeRegistry {
  return scope === 'project' ? PROJECT_TABLE_REGISTRY : GLOBAL_TABLE_REGISTRY;
}

/** Compiled pattern rules, built once per scope. */
const compiledPatterns = new Map<TableScope, ReadonlyArray<[RegExp, TablePatternRule]>>();

function patternsFor(scope: TableScope): ReadonlyArray<[RegExp, TablePatternRule]> {
  let compiled = compiledPatterns.get(scope);
  if (!compiled) {
    compiled = getTableRegistry(scope).patterns.map((rule) => [new RegExp(rule.match), rule]);
    compiledPatterns.set(scope, compiled);
  }
  return compiled;
}

/**
 * Classify one physical table name.
 *
 * Lookup order: explicit entry, then pattern rule, then the pending list.
 * Pure: no database is opened.
 *
 * @param scope - Which `cleo.db` the table lives in.
 * @param name - The physical name as `sqlite_master` reports it.
 * @returns The classification; `kind: 'unclassified'` fails Gate A.
 *
 * @example
 * ```ts
 * classifyTable('project', 'tasks_tasks'); // { kind: 'entry', class: 'portable-project', … }
 * classifyTable('project', 'brain_observations_fts_idx'); // { kind: 'pattern', class: 'derived', … }
 * ```
 * @task T12332
 */
export function classifyTable(scope: TableScope, name: string): TableClassification {
  const registry = getTableRegistry(scope);
  const entry: TableRegistryEntry | undefined = Object.hasOwn(registry.tables, name)
    ? registry.tables[name]
    : undefined;
  if (entry) return { kind: 'entry', scope, table: name, class: entry.class, entry };
  for (const [re, rule] of patternsFor(scope)) {
    if (re.test(name)) return { kind: 'pattern', scope, table: name, class: rule.class, rule };
  }
  const pending = registry.pending.find((p) => p.table === name);
  if (pending) return { kind: 'pending', scope, table: name, pending };
  return { kind: 'unclassified', scope, table: name };
}

/**
 * Whether a class syncs across devices (tier 2; sealed for secrets).
 *
 * A sync journal includes a table only when this is true for its class.
 * Pending and unclassified tables have no class and never sync. Backup
 * (tier 1) is not gated by this: every table is backed up.
 *
 * @param tableClass - The class to test.
 * @returns `true` for the three portable classes.
 * @task T12332
 */
export function isPortableTableClass(tableClass: TableClass): boolean {
  return TABLE_CLASS_POLICY[tableClass].sync;
}

/**
 * The `local-only` tables whose rows record the schema state of the database
 * file itself: migration journals and schema-version sentinels.
 *
 * They never sync (each device migrates its own file), but they are not
 * machine state either: they describe the file they sit in. A vault restore
 * therefore keeps the snapshot's rows for them, because the snapshot's file is
 * the one placed. Carrying another file's journal (or none, on a new machine)
 * makes the migrator stamp migrations applied without running them and re-run
 * old ones (T13104).
 *
 * Every name here is classified `local-only` in its scope (asserted by the
 * classification tests).
 *
 * @task T13104
 */
export const SCHEMA_STATE_TABLES: Readonly<Record<TableScope, readonly string[]>> = {
  project: ['__drizzle_migrations', '_conduit_migrations', '_conduit_meta'],
  global: ['__drizzle_migrations', '_agent_registry_migrations', '_agent_registry_meta'],
};

/**
 * Whether a table records the schema state of its database file
 * ({@link SCHEMA_STATE_TABLES}).
 *
 * @param scope - Which `cleo.db` the table lives in.
 * @param name - The physical name as `sqlite_master` reports it.
 * @returns `true` for a migration journal or schema-version sentinel.
 * @task T13104
 */
export function isSchemaStateTable(scope: TableScope, name: string): boolean {
  return SCHEMA_STATE_TABLES[scope].includes(name);
}

/**
 * The `local-only` tables whose rows record facts about OTHER rows of the same
 * file, so they are consistent only with the snapshot that holds those rows:
 * `_exodus_recovery_bare_accounts`, the key digests of the bare legacy tables
 * a reconcile carried (T13320; `BARE_ACCOUNTS_TABLE` in `store/sync/flags.ts`).
 *
 * They never sync, but a snapshot or bundle carries them with the rows they
 * describe, and a vault restore does not carry this machine's rows whole: it
 * keeps, per bare table, the record (the snapshot's, else this machine's) that
 * still matches the bare table as restored. Carrying only this machine's
 * record would refuse as a strand a restored store whose twins the snapshot's
 * reconcile settled (T13324).
 *
 * Every name here is classified `local-only` in its scope (asserted by the
 * classification tests).
 *
 * @task T13324
 */
export const SNAPSHOT_STATE_TABLES: Readonly<Record<TableScope, readonly string[]>> = {
  project: ['_exodus_recovery_bare_accounts'],
  global: [],
};

/**
 * Whether a table records facts about the rows of its own file
 * ({@link SNAPSHOT_STATE_TABLES}).
 *
 * @param scope - Which `cleo.db` the table lives in.
 * @param name - The physical name as `sqlite_master` reports it.
 * @returns `true` for a table a restore keeps as the snapshot has it.
 * @task T13324
 */
export function isSnapshotStateTable(scope: TableScope, name: string): boolean {
  return SNAPSHOT_STATE_TABLES[scope].includes(name);
}

/**
 * Columns a migration dropped from a syncing table, per scope.
 *
 * The sync contract for a retired column: an op from a peer that has not run
 * the migration yet may still name it in an image (an insert or delete image
 * carries every non-NULL column). A receiver whose table no longer has the
 * column drops it from the op's images and applies the rest
 * (`withoutLocalColumns` in `store/sync/apply/applier.ts`), because a store
 * that dropped a column never gains it back, so refusing the op as schema
 * skew would hold the stream forever. A receiver whose table still has the
 * column (not migrated yet) applies it as before. A column unknown to the
 * receiver and absent from this list is still refused (`E_SCHEMA_AHEAD`).
 *
 * Every migration that drops a column of a syncing table adds an entry here
 * in the same change; entries are never removed while an older build may
 * still send the column.
 *
 * @task T14311
 */
export const RETIRED_SYNC_COLUMNS: Readonly<Record<TableScope, readonly RetiredSyncColumn[]>> = {
  project: [
    {
      table: 'tasks_tasks',
      column: 'ivtr_state',
      retiredBy: 'T14311',
      reason: 'the IVTR loop state was retired; its migration drops the column',
    },
  ],
  global: [],
};

/**
 * The retired columns of one table ({@link RETIRED_SYNC_COLUMNS}).
 *
 * @param scope - Which `cleo.db` the table lives in.
 * @param table - The physical table name.
 * @returns The names of the columns retired from the table, possibly empty.
 * @task T14311
 */
export function retiredSyncColumns(scope: TableScope, table: string): readonly string[] {
  return RETIRED_SYNC_COLUMNS[scope].filter((r) => r.table === table).map((r) => r.column);
}

/**
 * The keys of a `local-only` key/value table (column `key`) that describe the
 * database file's own data or schema, among keys that describe this machine.
 */
export interface FileStateKeyRule {
  /** Keys that describe the file. */
  readonly exact: readonly string[];
  /** Key prefixes that describe the file. */
  readonly prefixes: readonly string[];
  /**
   * When the placed file lacks the table, create it (with this machine's DDL)
   * so this machine's keys are not lost: its schema is applied lazily from the
   * keys themselves (`_sync_meta`: the `sync.*` flags apply the sync schema).
   */
  readonly createIfAbsent: boolean;
}

/**
 * `local-only` key/value tables that mix keys describing the database file
 * with keys describing this machine. A vault restore takes the file's keys
 * from the snapshot and this machine's keys from the live store (T13107,
 * T13108):
 *
 * - `tasks_row_identity_meta`: the uid recipe the rows were derived with, the
 *   "uids have left the device" marker and the canonical-timestamp rewrite
 *   marker describe the rows, and so does the audit-secret scrub marker
 *   (`audit_secret_scrub_v1`, T13864: the rows it vouches for are the file's);
 *   the local rename records (`renamed_from:*`) are this store's history.
 * - `_sync_meta`: the sync-schema ledger (`schema:<folder>`) describes which
 *   sync tables the file has, and the suspect marks (`suspect:<table>`) name
 *   tables whose rows the file holds writes never captured, so its repair
 *   signal travels with those rows (T13677); the `sync.*` flags,
 *   `min_writer_version` (it follows the capture flag), replica seqs and
 *   sealer counters are this machine's.
 * - `tasks_schema_meta`, `brain_schema_meta`: the twin-collapse keys
 *   (`twin_collapse*`) say which bare rows were merged into their twins and
 *   which release froze them, and the freeze guards carry that release. Without
 *   them a restore refuses its own intact guards, and a reopened store merges
 *   the frozen history over the current rows again (T16056).
 * - What the file remembers of rows that are gone (`gone-rows.ts`, T16505):
 *   `highest_deleted:<table>` in `brain_schema_meta` and `prune_cutoff:<table>:<replica>`
 *   in `_sync_meta`. Without them a restored store gives a deleted number out
 *   again and takes its pruned rows for rows it never had.
 *
 * Every table here is classified `local-only` (asserted by the classification
 * tests), so none of it syncs or is hashed by the manifest.
 *
 * @task T13107
 * @task T13108
 */
export const FILE_STATE_KEYS: Readonly<
  Record<TableScope, Readonly<Record<string, FileStateKeyRule>>>
> = {
  project: {
    tasks_schema_meta: { exact: [], prefixes: ['twin_collapse'], createIfAbsent: false },
    brain_schema_meta: {
      exact: [],
      prefixes: ['twin_collapse', 'highest_deleted:'],
      createIfAbsent: false,
    },
    tasks_row_identity_meta: {
      exact: ['row_identity_recipe', 'row_identity_synced', 'audit_secret_scrub_v1'],
      prefixes: ['timestamp_canon_'],
      createIfAbsent: false,
    },
    _sync_meta: {
      exact: ['audit_secret_scrub_v1'],
      prefixes: ['schema:', 'suspect:', 'prune_cutoff:'],
      createIfAbsent: true,
    },
  },
  global: {
    brain_schema_meta: { exact: [], prefixes: ['highest_deleted:'], createIfAbsent: false },
    _sync_meta: {
      exact: ['audit_secret_scrub_v1'],
      prefixes: ['schema:', 'suspect:', 'prune_cutoff:'],
      createIfAbsent: true,
    },
  },
};

/**
 * The file-state key rule of a table ({@link FILE_STATE_KEYS}), or `null`.
 *
 * @param scope - Which `cleo.db` the table lives in.
 * @param name - The physical name as `sqlite_master` reports it.
 * @returns The rule, or `null` when the table has none.
 * @task T13107
 */
export function fileStateKeyRule(scope: TableScope, name: string): FileStateKeyRule | null {
  return Object.hasOwn(FILE_STATE_KEYS[scope], name)
    ? (FILE_STATE_KEYS[scope][name] ?? null)
    : null;
}

/**
 * Whether `key` describes the file under `rule`.
 *
 * @param rule - A table's file-state key rule.
 * @param key - A value of the table's `key` column.
 * @returns `true` for a key the snapshot supplies on restore.
 * @task T13107
 */
export function isFileStateKey(rule: FileStateKeyRule, key: string): boolean {
  return rule.exact.includes(key) || rule.prefixes.some((p) => key.startsWith(p));
}

/** One JSON part a copy leaves out, or carries without its directory. */
export interface StripRule {
  /** Keys to follow; `*` is every key, `[*]` every array element. */
  readonly steps: readonly string[];
  /** Only an absolute path is changed, to its last segment. */
  readonly absoluteOnly: boolean;
  /** Every home directory in the text is changed to `~` (T16413). */
  readonly homePaths?: true;
}

/** A table's stripped columns: the JSON parts of each, or null for the whole column. */
export type StripRules = ReadonlyMap<string, readonly StripRule[] | null>;

/**
 * The steps of a registry JSONPath: `$` followed by `.name`, `.*` and `[*]`.
 * `$` alone is the whole text, which need not be JSON.
 *
 * @throws {Error} On any other syntax, or a removed part that is not a named key.
 */
function stripRule(o: ColumnOverride, jsonPath: string): StripRule {
  const steps = [...jsonPath.matchAll(/\.([A-Za-z_][A-Za-z0-9_]*|\*)|(\[\*\])/g)];
  const last = steps.at(-1)?.[1] ?? '';
  const absoluteOnly = o.absoluteOnly === true;
  if (jsonPath === '$' && (absoluteOnly || o.homePaths)) {
    return { steps: [], absoluteOnly, ...(o.homePaths ? { homePaths: true } : {}) };
  }
  if (
    o.homePaths ||
    `$${steps.map((s) => s[0]).join('')}` !== jsonPath ||
    steps.length === 0 ||
    (!absoluteOnly && (last === '' || last === '*'))
  ) {
    // @sync-invariant none:input-shape a registry path this build cannot follow is refused before any row is read
    throw new Error(`table registry: unsupported strip path ${o.column} ${jsonPath}`);
  }
  return { steps: steps.map((s) => s[1] ?? '[*]'), absoluteOnly };
}

const stripRuleCache = new Map<string, StripRules | undefined>();

/**
 * The columns and JSON parts of `table` that never leave the device.
 *
 * @param scope - The store's scope.
 * @param table - Physical table name.
 * @returns The rules, or undefined when every value of the table may travel.
 */
export function stripRulesOf(scope: TableScope, table: string): StripRules | undefined {
  const key = `${scope}\u0000${table}`;
  if (stripRuleCache.has(key)) return stripRuleCache.get(key);
  const known = classifyTable(scope, table);
  const rules = new Map<string, StripRule[] | null>();
  for (const o of known.kind === 'entry' ? (known.entry.columns ?? []) : []) {
    if (o.class !== 'strip') continue;
    const parts = rules.get(o.column);
    if (o.jsonPath === undefined) rules.set(o.column, null);
    else if (parts) parts.push(stripRule(o, o.jsonPath));
    else if (parts === undefined) rules.set(o.column, [stripRule(o, o.jsonPath)]);
  }
  const out = rules.size > 0 ? rules : undefined;
  stripRuleCache.set(key, out);
  return out;
}
