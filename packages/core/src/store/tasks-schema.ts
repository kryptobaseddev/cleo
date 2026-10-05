/**
 * Drizzle ORM schema for CLEO tasks.db (SQLite via node:sqlite + sqlite-proxy).
 *
 * This file is a barrel re-export. All table declarations live in subdomain
 * files under `packages/core/src/store/schema/`.
 *
 * Tables: tasks, task_dependencies, task_relations, sessions,
 *         session_handoff_entries, task_work_history
 * Archive uses the same tasks table with status = 'archived' + archive metadata.
 *
 * @epic T4454
 * @task W1-T2
 * @task T1609 session_handoff_entries — write-once handoff table
 */

export type {
  AgentErrorType,
  AgentInstanceStatus,
  AgentType,
} from './schema/agent-schema.js';
export { AGENT_INSTANCE_STATUSES, AGENT_TYPES } from './schema/agent-schema.js';
// CUTOVER (T13111) — token usage → `tasks_token_usage` (the `tokenUsage` value
// is re-exported with `schemaMeta` just below; these are its row types).
//
// The same FK class as the lifecycle cutover (gh#1107, further down): the bare
// `token_usage.session_id` and `task_id` reference the bare `sessions` and
// `tasks` tables, which the runtime stopped writing in T11578. With FKs on
// (every non-test open), each token row that named a session or a task failed
// `FOREIGN KEY constraint failed`, which `autoRecordDispatchTokenUsage`
// swallowed: nothing was recorded while a session was bound. The prefixed twin
// holds the same columns with plain-text ids (no cross-table FK), so every
// `tokenUsage` reader and writer now uses it. No data moves: the rows the bare
// table did store (only commands run with no session bound) stay there, still
// synced as the bare twin, for the T12535 collapse to fold (T13115).
// CUTOVER (T13118) — ADR family, experiments and manifests → prefixed twins.
//
// The FK class of gh#1107 and T13111, found by review-1785 on #1802: these bare
// tables were still the runtime binding while their FKs point at the bare
// `tasks` / `sessions` / `lifecycle_*` tables, which the runtime stopped writing
// (T11578, T12017). With FKs on (every non-test open) a row naming a live
// `tasks_tasks` id fails `FOREIGN KEY constraint failed`: `cleo adr sync` and
// the lifecycle ADR link (`adrs/sync.ts`, `adrs/link-pipeline.ts`) stored the
// ADR but never its task links. Each prefixed twin has the same columns, with
// the cross-domain ids as plain text, so this is a pure rebinding:
//
// - the ADR family moves TOGETHER: `tasks_adr_task_links.adr_id` and
//   `tasks_adr_relations` reference `tasks_architecture_decisions`, so binding
//   only the links would split the family across two parents. The ADR tables
//   are a write-only index of `.cleo/adrs/*.md` (`cleo adr list|show|find` read
//   the files): `cleo adr sync` upserts every active ADR, so the twin's exodus
//   copy is brought up to date by the next sync, and no reader sees it before;
// - `experiments` → `tasks_experiments` (no runtime writer yet);
// - `manifestEntries` → `docs_manifest_entries` (its bare FKs target the bare
//   `lifecycle_*` tables) and `pipelineManifest` → `docs_pipeline_manifest`,
//   the table `memory/pipeline-manifest-sqlite.ts` already writes (it imports
//   the twin directly, and reads the bare table as legacy).
//
// No data moves; the bare rows stay, still synced as the bare twins. The guard
// `store/__tests__/runtime-fk-binding.test.ts` fails when a bound table's FK
// targets a table the runtime does not bind, and runs these writers with FKs on.
export type {
  NewTasksAdrRelationRow as NewAdrRelationRow,
  NewTasksAdrTaskLinkRow as NewAdrTaskLinkRow,
  NewTasksArchitectureDecisionRow as NewArchitectureDecisionRow,
  NewTasksTokenUsageRow as NewTokenUsageRow,
  TasksAdrRelationRow as AdrRelationRow,
  TasksAdrTaskLinkRow as AdrTaskLinkRow,
  TasksArchitectureDecisionRow as ArchitectureDecisionRow,
  TasksTokenUsageRow as TokenUsageRow,
} from './schema/cleo-project/audit.js';
// TWIN COLLAPSE (T12535, slice 1) — `schema_meta` → `tasks_schema_meta`.
//
// The bare `schema_meta` was still the live tasks-domain key/value store (the
// task-id sequence, focus state, project/file meta, the snapshot gate) while
// its prefixed twin sat frozen. The two tables are physically identical (same
// columns, types, defaults and PK; no FKs or CHECKs), so this is a pure
// rebinding: every drizzle `schema.schemaMeta` reader and writer now uses the
// prefixed table, and the raw-SQL sites (sequence allocation, `seedTasksMeta`,
// the snapshot gate, exodus, split-brain import) name `tasks_schema_meta` in
// the same change. `store/twin-collapse.ts` carries the bare rows into the
// twin (key-aware, atomic) at every open, before any read: the initial
// collapse, then whatever an older build wrote to the bare table since.
export {
  tasksAdrRelations as adrRelations,
  tasksAdrTaskLinks as adrTaskLinks,
  tasksArchitectureDecisions as architectureDecisions,
  tasksSchemaMeta as schemaMeta,
  tasksTokenUsage as tokenUsage,
} from './schema/cleo-project/audit.js';
// TWIN COLLAPSE (T12535, PR 2) — `attachments` / `attachment_refs` →
// `docs_attachments` / `docs_attachment_refs`. The union-shape migration gives
// the twin the bare table's `display_alias` column, and `store/twin-collapse.ts`
// carries the bare rows (bare-authoritative) at every open before any read.
// Direct importers of `schema/attachments.js` were moved to this barrel, so the
// runtime reads and writes only the twins.
export type {
  DocsAttachmentRefRow as AttachmentRefRow,
  DocsAttachmentRow as AttachmentRow,
  DocsManifestEntryRow as ManifestEntryRow,
  DocsPipelineManifestRow as PipelineManifestRow,
  NewDocsAttachmentRefRow as NewAttachmentRefRow,
  NewDocsAttachmentRow as NewAttachmentRow,
  NewDocsManifestEntryRow as NewManifestEntryRow,
  NewDocsPipelineManifestRow as NewPipelineManifestRow,
} from './schema/cleo-project/docs.js';
export {
  docsAttachmentRefs as attachmentRefs,
  docsAttachments as attachments,
  docsManifestEntries as manifestEntries,
  docsPipelineManifest as pipelineManifest,
} from './schema/cleo-project/docs.js';
export type {
  NewTasksLifecycleEvidenceRow as NewLifecycleEvidenceRow,
  NewTasksLifecycleGateResultRow as NewLifecycleGateResultRow,
  NewTasksLifecyclePipelineRow as NewLifecyclePipelineRow,
  NewTasksLifecycleStageRow as NewLifecycleStageRow,
  NewTasksLifecycleTransitionRow as NewLifecycleTransitionRow,
  TasksLifecycleEvidenceRow as LifecycleEvidenceRow,
  TasksLifecycleGateResultRow as LifecycleGateResultRow,
  TasksLifecyclePipelineRow as LifecyclePipelineRow,
  TasksLifecycleStageRow as LifecycleStageRow,
  TasksLifecycleTransitionRow as LifecycleTransitionRow,
} from './schema/cleo-project/lifecycle.js';
// COMPLETE-CUTOVER (T12017 · gh#1107) — lifecycle domain → PREFIXED tables.
//
// Completes the satellite-rebind deferred at the top of this file. The bare
// `lifecycle_pipelines.task_id` carried a FK to the now-DEAD bare `tasks`
// table; with the task family moved to `tasks_tasks`, every lifecycle insert
// hit `FOREIGN KEY constraint failed`, so an epic could never advance past
// `research` (gh#1107). The bare lifecycle_* tables are empty; all 711
// pipelines / 1199 stages already live in the prefixed `tasks_lifecycle_*`
// tables (exodus moved them) — so this is a pure runtime-binding switch with
// NO data migration. Column names are byte-identical (verified), so every
// `schema.lifecycle*` call site keeps compiling and now reads/writes the
// prefixed tables. As with the task-core block, an explicit named re-export
// shadows the `export *` below for the same names. The `.references(() =>
// lifecyclePipelines.id)` sites in schema/lifecycle.ts + schema/manifest.ts
// import the bare OBJECTS directly (not via this barrel) and stay bare for the
// drizzle-tasks migration generator — do not touch them.
export {
  tasksLifecycleEvidence as lifecycleEvidence,
  tasksLifecycleGateResults as lifecycleGateResults,
  tasksLifecyclePipelines as lifecyclePipelines,
  tasksLifecycleStages as lifecycleStages,
  tasksLifecycleTransitions as lifecycleTransitions,
} from './schema/cleo-project/lifecycle.js';
// ── COMPLETE-CUTOVER provenance rebind (T11883 · E3) ──────────────────────────
// Shadow the legacy un-prefixed PROVENANCE drizzle symbols (otherwise exported
// via `export * from './schema/index.js'` below) onto the PREFIXED consolidated
// tables. This retires the DHQ-051 FK class: the prefixed provenance tables carry
// task_id/epic_id as PLAIN TEXT (no cross-domain FK into the bare `tasks` table),
// so `cleo release plan`/`reconcile` write FK-free — the
// `ensureProvenanceTaskFkParents` shim is removed in the same change. Mirrors the
// task-core rebind block above; an explicit named re-export shadows the `export *`.
// (The satellite symbols have all moved: lifecyclePipelines in T12017,
// tokenUsage in T13111, and the ADR family, experiments, the manifests and the
// agent and WarpChain families in T13118.)
export {
  tasksCommitFiles as commitFiles,
  tasksCommits as commits,
  tasksTaskCommits as taskCommits,
} from './schema/cleo-project/provenance-commits.js';
export { tasksBrainReleaseLinks as brainReleaseLinks } from './schema/cleo-project/provenance-orphans.js';
// Provenance Row types consumed by the release module (plan.ts) — repoint to the
// prefixed insert/select types so consumers keep compiling against the new tables.
export type {
  NewTasksReleaseChangesetRow as NewReleaseChangesetRow,
  NewTasksReleaseRow as NewReleaseRow,
  TasksReleaseRow as ReleaseRow,
} from './schema/cleo-project/provenance-rest.js';
export {
  tasksPrCommits as prCommits,
  tasksPrTasks as prTasks,
  tasksPullRequests as pullRequests,
  tasksReleaseArtifacts as releaseArtifacts,
  tasksReleaseChanges as releaseChanges,
  tasksReleaseChangesets as releaseChangesets,
  tasksReleaseCommits as releaseCommits,
  tasksReleases as releases,
} from './schema/cleo-project/provenance-rest.js';
// CUTOVER (T13118) — agent registry and WarpChain families → prefixed twins.
//
// The physical bare tables carry FKs the drizzle definitions never declared
// (migration `20260321000000_t033-connection-health`): `agent_instances`
// `session_id` / `task_id` → the bare `sessions` / `tasks` tables, and
// `warp_chain_instances.epic_id` → the bare `tasks` table. Those twins stay
// empty since T11578, so with FKs on (every non-test open) registering an
// agent bound to a session or a task failed `FOREIGN KEY constraint failed`.
// Each family moves together (`agent_error_log` lives beside its instances,
// `tasks_warp_chain_instances.chain_id` references `tasks_warp_chains`); the
// prefixed twins carry those ids as plain text. The agent modules read and
// write through this binding (`agents/registry.ts`, `capacity.ts`,
// `agent-capacity-tracker.ts`). `agent_instances` is local-only process state,
// and no runtime writer of the WarpChain tables exists yet, so nothing moves.
export type {
  NewTasksAgentErrorLogRow as NewAgentErrorLogRow,
  NewTasksAgentInstanceRow as NewAgentInstanceRow,
  NewTasksWarpChainInstanceRow as NewWarpChainInstanceRow,
  NewTasksWarpChainRow as NewWarpChainRow,
  TasksAgentErrorLogRow as AgentErrorLogRow,
  TasksAgentInstanceRow as AgentInstanceRow,
  TasksWarpChainInstanceRow as WarpChainInstanceRow,
  TasksWarpChainRow as WarpChainRow,
} from './schema/cleo-project/runtime.js';
export {
  tasksAgentErrorLog as agentErrorLog,
  tasksAgentInstances as agentInstances,
  tasksWarpChainInstances as warpChainInstances,
  tasksWarpChains as warpChains,
} from './schema/cleo-project/runtime.js';
// Row types follow the prefixed tables so `converters.ts` / `db-helpers.ts`
// and AC/session/link stores operate on the consolidated row shape.
export type {
  NewTasksExternalTaskLinkRow as NewExternalTaskLinkRow,
  NewTasksSessionRow as NewSessionRow,
  NewTasksTaskAcceptanceCriteriaHistoryRow as NewTaskAcceptanceCriteriaHistoryRow,
  NewTasksTaskRow as NewTaskRow,
  TasksExternalTaskLinkRow as ExternalTaskLinkRow,
  TasksSessionRow as SessionRow,
  TasksTaskAcceptanceCriteriaHistoryRow as TaskAcceptanceCriteriaHistoryRow,
  TasksTaskDependencyRow as TaskDependencyRow,
  TasksTaskRelationRow as TaskRelationRow,
  TasksTaskRow as TaskRow,
  TasksTaskWorkHistoryRow as WorkHistoryRow,
} from './schema/cleo-project/tasks-core.js';
// ===========================================================================
// COMPLETE-CUTOVER (T11578 · AC1) — runtime tasks store → prefixed tables
// ===========================================================================
//
// The full tasks-domain table family is repointed from the BARE legacy tables
// (`tasks`, `task_dependencies`, `task_relations`, `task_labels`, `sessions`,
// `task_acceptance_criteria`, `acceptance_projection_state`,
// `acceptance_projection_dirty`, `session_handoff_entries`, `task_work_history`,
// `task_acceptance_criteria_history`, `external_task_links`,
// `evidence_ac_bindings`) to the PREFIXED consolidated tables (`tasks_tasks`,
// `tasks_task_dependencies`, … `tasks_evidence_ac_bindings`) authored for
// SG-DB-SUBSTRATE-V2 (saga T11242, epic T11245/E2, T11360) and filled by the
// exodus migration (T11248).
//
// ## Why the WHOLE family, not just the 5 named in AC1
//
// The satellite tables carry foreign keys onto the task/session rows
// (`task_acceptance_criteria.task_id → tasks.id`,
// `evidence_ac_bindings.ac_id → task_acceptance_criteria.id`, etc.). Repointing
// only `tasks`/`sessions` while leaving the satellites on the bare tables
// produces a CROSS-TABLE FK split-brain: `cleo add --acceptance` writes the
// task into `tasks_tasks` but its AC rows into bare `task_acceptance_criteria`,
// whose FK references the now-empty bare `tasks` → `FOREIGN KEY constraint
// failed`. The whole family must move together so every intra-domain FK
// resolves within the consolidated substrate.
//
// ## Why an alias-at-the-barrel instead of editing `schema/tasks.ts`
//
// The legacy `tasks` / `sessions` table objects are still referenced by OTHER
// schema files (`audit.ts`, `experiments.ts`, `lifecycle.ts`, `manifest.ts`)
// for FK `.references(() => tasks.id)` and by the `drizzle-tasks` legacy
// migration generator — those must keep pointing at the bare definitions. Only
// the RUNTIME query surface (`import * as schema from './tasks-schema.js'` in
// `sqlite.ts`) needs the prefixed binding, so the swap lives here.
//
// ## Constraint reconciliation
//
// Physical column names are identical between legacy and prefixed tables (so
// `schema.tasks.<field>` access stays byte-identical). The prefixed `tasks_tasks`
// adds one nullable `idempotency_key` column plus CHECK / GLOB constraints (enum
// casing + ISO-8601 timestamps + 0/1 booleans). The tasks write path conforms:
// `converters.ts#taskToRow` emits ISO-8601 `createdAt`; `db-helpers.ts`
// writes `gradeMode` as a boolean and the canonical `ARCHIVE_REASON_TOMBSTONE`
// for completed archives (the legacy `'completed'` literal was out-of-enum and
// only survived because the bare table had no CHECK).
//
// The legacy bare tables are now DEAD for runtime reads/writes; they remain
// physically present (created by `runMigrations` / `drizzle-tasks`) for the
// exodus source-vs-target equivalence check until E6-L7/L8 removes them.
export {
  tasksAcceptanceProjectionDirty as acceptanceProjectionDirty,
  tasksAcceptanceProjectionState as acceptanceProjectionState,
  tasksExternalTaskLinks as externalTaskLinks,
  tasksSessionHandoffEntries as sessionHandoffEntries,
  tasksSessions as sessions,
  tasksTaskAcceptanceCriteria as taskAcceptanceCriteria,
  tasksTaskAcceptanceCriteriaHistory as taskAcceptanceCriteriaHistory,
  tasksTaskDependencies as taskDependencies,
  tasksTaskRelations as taskRelations,
  tasksTasks as tasks,
  tasksTaskWorkHistory as taskWorkHistory,
} from './schema/cleo-project/tasks-core.js';
export type {
  NewTasksEvidenceAcBindingRow as NewEvidenceAcBindingRow,
  NewTasksExperimentRow as NewExperimentRow,
  NewTasksTaskLabelRow as NewTaskLabelRow,
  TasksEvidenceAcBindingRow as EvidenceAcBindingRow,
  TasksExperimentRow as ExperimentRow,
  TasksTaskLabelRow as TaskLabelRow,
} from './schema/cleo-project/tasks-core-batch2.js';
export {
  tasksEvidenceAcBindings as evidenceAcBindings,
  tasksExperiments as experiments,
  tasksTaskLabels as taskLabels,
} from './schema/cleo-project/tasks-core-batch2.js';
// Re-export all domain tables, constants, and types from the schema subdirectory.
// NOTE (T11578 · AC1): `./schema/index.js` re-exports the LEGACY bare-name task
// table objects (`tasks`, `sessions`, `taskDependencies`, `taskRelations`,
// `taskLabels`). The explicit re-exports in the "COMPLETE-CUTOVER" block at the
// bottom of this file SHADOW those five names, repointing the runtime drizzle
// query symbols at the PREFIXED consolidated tables (`tasks_tasks`, …) that the
// exodus migration fills. Per the ES module spec, a local explicit named
// re-export takes precedence over a `export *` re-export for the same name, so
// all 290+ `schema.tasks` / `schema.sessions` call sites keep compiling while
// now reading and writing the prefixed physical tables.
export * from './schema/index.js';
// Re-export status constants and types so existing imports from schema.ts still work.
export {
  ADR_STATUSES,
  type AdrStatus,
  GATE_STATUSES,
  type GateStatus,
  isValidStatus,
  LIFECYCLE_PIPELINE_STATUSES,
  LIFECYCLE_STAGE_STATUSES,
  MANIFEST_STATUSES,
  type ManifestStatus,
  type PipelineStatus,
  SESSION_STATUSES,
  type SessionStatus,
  type StageStatus,
  TASK_STATUSES,
  type TaskStatus,
} from './status-registry.js';
