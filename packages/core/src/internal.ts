/**
 * @cleocode/core/internal — Internal API for @cleocode/cleo.
 *
 * This entry point is a SUPERSET of the public API. It re-exports everything
 * from `@cleocode/core` plus additional symbols needed by the dispatch layer,
 * CLI commands, and engine adapters inside @cleocode/cleo.
 *
 * External consumers should import from `@cleocode/core` (the public API).
 * Only @cleocode/cleo should import from `@cleocode/core/internal`.
 *
 * @package @cleocode/core
 * @internal
 */

// Runtime guard — warn when the internal barrel is imported outside of the
// known @cleocode/* workspace packages (STABILITY.md §./internal, T1562/V2).
// This guard fires once per process; it does NOT throw so existing callers are
// not disrupted, but it surfaces clearly in logs for any external consumer.
(function warnInternalImport() {
  if (typeof process !== 'undefined' && process.env['CLEO_ALLOW_INTERNAL'] !== '1') {
    // Check for explicit opt-out — workspace packages set this via env or pass silently.
    // External callers will see the warning in stderr on first import.
    const callerHint = process.env['npm_package_name'] ?? '';
    if (callerHint && !callerHint.startsWith('@cleocode/')) {
      process.stderr.write(
        '[CLEO] WARNING: @cleocode/core/internal is an internal API not intended for external ' +
          'consumers. Import from @cleocode/core or a stable subpath instead. ' +
          'Set CLEO_ALLOW_INTERNAL=1 to suppress this warning (STABILITY.md §./internal).\n',
      );
    }
  }
})();

import './lib/suppress-sqlite-warning.js';

// Cantbook stage LLM-profile resolution — the seam the production cantbook
// dispatchers call to resolve a node's `profile:` / `model:` / `provider:` pin
// through the E9 chokepoint (T11759 · M4). Exported here (ahead of the index
// superset, mirroring the Pi-runner wiring above) so the live binding is set
// before the flat re-export cycle.
export type {
  CantbookProfilePin,
  ResolveCantbookNodeProfileInput,
} from './playbooks/cantbook-profile.js';
export {
  cantbookNodeSystemKey,
  hasCantbookProfilePin,
  resolveCantbookNodeProfile,
} from './playbooks/cantbook-profile.js';
// Pi in-process runner wiring — default-OFF, lazy-imported Pi `SkillRunner` the
// production cantbook dispatchers pass into `runSkillNodeOrSpawn`'s `runner` slot
// (T11945 · M4). Exported BEFORE the `export * from './index.js'` superset so the
// live binding is established ahead of the index re-export cycle (vitest source
// resolution otherwise leaves a late flat re-export of a fresh leaf undefined).
export type { MaybePiRunnerDeps } from './playbooks/pi-runner-wiring.js';
export { maybeCreatePiRunner } from './playbooks/pi-runner-wiring.js';

// ---------------------------------------------------------------------------
// Re-export the entire public API (superset)
// ---------------------------------------------------------------------------

export * from './index.js';

// ---------------------------------------------------------------------------
// Extended flat exports (required by @cleocode/cleo)
// ---------------------------------------------------------------------------

// Re-export attachment types from contracts for dispatch layer
export type {
  AttachmentRef,
  LlmsTxtAttachment,
  LocalFileAttachment,
  TaskView,
  TaskViewChildRollup,
  TaskViewGatesStatus,
  TaskViewLifecycleProgress,
  TaskViewNextAction,
  TaskViewPipelineStage,
  UrlAttachment,
} from '@cleocode/contracts';
// Code analysis (Smart Explore) — canonical source: @cleocode/nexus
export {
  batchParse,
  isTreeSitterAvailable,
  parseFile,
  type SmartSearchOptions,
  smartOutline,
  smartSearch,
  smartSearchReport,
  smartUnfold,
} from '@cleocode/nexus';
export { exportTasks } from './admin/export.js';
export { exportTasksPackage } from './admin/export-tasks.js';
// Admin — system help (T1571)
export type { HelpData } from './admin/help.js';
// Admin
export { computeHelp, getSystemHelp, SYSTEM_HELP_TOPICS } from './admin/help.js';
export { importTasks } from './admin/import.js';
export { importFromPackage, importTasksPackage } from './admin/import-tasks.js';
// ADRs
export { findAdrs } from './adrs/find.js';
export { listAdrs, showAdr, syncAdrsToDb, validateAllAdrs } from './adrs/index.js';
export { reconstructLineage } from './audit/reconstruct.js';
// Audit
export type { AuditEntry } from './audit.js';
// Backfill
export type { BackfillOptions, BackfillResult, BackfillTaskChange } from './backfill/index.js';
export { backfillTasks, generateAcFromDescription } from './backfill/index.js';
export type {
  BootstrapContext,
  BootstrapOptions,
  BootstrapVerificationResult,
} from './bootstrap.js';
// Bootstrap (global setup)
export {
  bootstrapGlobalCleo,
  installSkillsGlobally,
  verifyBootstrapComplete,
} from './bootstrap.js';
// Changesets — CLEO-native task-anchored DSL (T9738 / T9793 dual-write)
export type {
  ParseChangesetFrontmatterResult,
  WriteChangesetError,
  WriteChangesetOptions,
  WriteChangesetOutcome,
  WriteChangesetResult,
} from './changesets/index.js';
export {
  parseChangesetDir,
  parseChangesetFile,
  parseChangesetFrontmatter,
  renderChangesetMarkdown,
  writeChangesetEntry,
} from './changesets/index.js';
// T11956 — unified local pre-PR gate runner (cleo check pr)
export {
  buildGateArgv,
  formatPrGateSummary,
  PR_GATES,
  type PrGateDef,
  type PrGateRunResult,
  type PrGateSummary,
  type RunPrGateOptions,
  resolveWorkingTree,
  runPrGate,
  selectPrGates,
} from './check/index.js';
export type { ViolationLogEntry } from './compliance/protocol-enforcement.js';
// Compliance
export { ProtocolEnforcer, protocolEnforcer } from './compliance/protocol-enforcement.js';
export type {
  ProtocolRule,
  ProtocolValidationResult,
  ProtocolViolation,
  RequirementLevel,
  ViolationSeverity,
} from './compliance/protocol-rules.js';
export { PROTOCOL_RULES } from './compliance/protocol-rules.js';
// Context window monitoring (T1571)
export type { ContextData } from './context/index.js';
export { getContextStatus, getContextWindow, listContextSessions } from './context/index.js';
// Diagnostics engine-ops (ENG-MIG-13 / T1580)
export {
  diagnosticsAnalyze,
  diagnosticsDisable,
  diagnosticsEnable,
  diagnosticsExport,
  diagnosticsStatus,
} from './diagnostics/engine-ops.js';
// ADR slug auto-numbering (T10360 / Saga T10288 / Epic T10291 / closes T10153)
export type {
  AdrAllocateErr,
  AdrAllocateOk,
  AdrAllocateResult,
  AllocateAdrOptions,
  AllocateAdrParams,
} from './docs/adr-allocator.js';
export {
  allocateAdrSlug,
  assembleAdrSlug,
  findHighestAdrNumber,
  MAX_ADR_ALLOCATION_ATTEMPTS,
} from './docs/adr-allocator.js';
// Docs provenance graph (T10164 — Epic T10157 / Saga T9855) — typed
// {@link DocProvenanceResponse} envelope built via BFS over `attachments`.
export type { BuildDocProvenanceGraphOptions } from './docs/build-provenance-graph.js';
export {
  buildDocProvenanceGraph,
  DocProvenanceRootNotFoundError,
  renderProvenanceGraphAsDot,
} from './docs/build-provenance-graph.js';
// Display-alias storage (T11875 — decoupled from slug; ADR reconcile T11676)
export type { SetDisplayAliasParams, SetDisplayAliasResult } from './docs/display-alias.js';
export {
  SET_ALIAS_INVALID_CODE,
  SET_ALIAS_NOT_FOUND_CODE,
  SET_ALIAS_TAKEN_CODE,
  setDisplayAlias,
} from './docs/display-alias.js';
// ── T11139 — docs audit trail (Saga T10516) ──────────────────────────────────
export type {
  AuditFinding,
  AuditLogReadResult,
  AuditVerifyResult,
  DocsAuditEntry,
  DocsAuditOp,
  WriteAuditEntryParams,
} from './docs/docs-audit.js';
export {
  countAuditEntriesForSlug,
  readAuditLog,
  verifyAuditTrail,
  writeAuditEntry,
} from './docs/docs-audit.js';
// Docs generator — llms.txt format generation (T798)
export type { GenerateDocsOptions, GenerateDocsResult } from './docs/docs-generator.js';
export { generateDocsLlmsTxt } from './docs/docs-generator.js';
// Docs ops — llmtxt primitive wrappers (search, merge, graph, rank, versions, publish) (T1041)
// + git⇄llmtxt round-trip (publish/sync/status) (T9634 — Saga T9625 / Epic T9626)
export type {
  DocsDriftItem,
  DocsFindSimilarHit,
  DocsFindSimilarResult,
  DocsGraphEdge,
  DocsGraphNode,
  DocsGraphResult,
  DocsMergeResult,
  DocsProjectSearchHit,
  DocsProjectSearchResult,
  DocsPublicationRecord,
  DocsPublishResult,
  DocsRankHit,
  DocsRankResult,
  DocsSearchHit,
  DocsSearchResult,
  DocsStatusResult,
  DocsSyncFromGitResult,
  DocsVersionEntry,
  DocsVersionsResult,
} from './docs/docs-ops.js';
export {
  buildDocsGraph,
  DEFAULT_FIND_SIMILAR_LIMIT,
  DEFAULT_FIND_SIMILAR_THRESHOLD,
  findSimilarDocs,
  listDocVersions,
  listPublications,
  mergeDocs,
  publishDocs,
  rankDocs,
  recordPublication,
  searchAllProjectDocs,
  searchDocs,
  statusDocs,
  syncFromGit,
} from './docs/docs-ops.js';
// DocsReadModel — unified read-side query surface (T11049)
export type { ListProjectDocsOpts, ResolvedDoc } from './docs/docs-read-model.js';
export { createDocsReadModel, DocsReadModel } from './docs/docs-read-model.js';
// Docs UPDATE-in-place via slug (T10161 — E12.C4 · Saga T9855)
export type {
  DocsUpdateError,
  DocsUpdateOk,
  UpdateDocBySlugResult,
} from './docs/docs-update.js';
export {
  DOCS_UPDATE_LIFECYCLE_STATUS_LIST,
  DOCS_UPDATE_SQUASH_WINDOW_MS,
  DOCS_VERSIONING_AUDIT_FILE,
  docsUpdateMimeFromPath,
  isLifecycleStatus,
  updateDocBySlug,
} from './docs/docs-update.js';
// Docs export — rich Markdown export of a task with frontmatter + attachments (T947)
export type { ExportDocumentOptions, ExportDocumentResult } from './docs/export-document.js';
export { exportDocument } from './docs/export-document.js';
// Docs import (T9639) — `cleo docs import <dir>` recursive .md migration
export type {
  DedupDecision,
  DedupOptions,
  DocImportType,
  GenerateSlugOptions,
  ImportAction,
  ImportCounters,
  ImportManifest,
  ImportManifestEntry,
  RunDocsImportOptions,
  RunDocsImportResult,
  ScannedFile,
  ScanOptions,
  SlugResult,
  WriteManifestOptions,
} from './docs/index.js';
export {
  AttachmentStoreDocsAccessor,
  CounterMismatchError,
  classifyByRelPath,
  createAttachmentStoreDocsAccessor,
  createCounters,
  DEFAULT_EXCLUDE_DIRS,
  decideDedupAction,
  defaultManifestPath,
  generateSlug,
  IMPORT_OWNER_TYPE,
  IMPORT_PROJECT_OWNER_ID,
  importTypeToDocKind,
  inferOwnerIdFromPath,
  makeClassifierForScanRoot,
  RESERVED_SLUGS,
  runDocsImport,
  SlugCollisionLimitError,
  SlugReservedError,
  SOURCE_DIR_TO_TYPE,
  scanDirectory,
  slugify,
  stripMdExtension,
  writeAuditManifest,
} from './docs/index.js';
// Agent-outputs migration (T9064) — ingest .cleo/agent-outputs/*.md into DocsAccessor
export type {
  AgentOutputMigrationResult,
  FailedFile,
  MigrateAgentOutputsOptions,
  MigratedFile,
  MigrationManifestEntry,
} from './docs/migrate-agent-outputs.js';
export { migrateAgentOutputs } from './docs/migrate-agent-outputs.js';
// Atomic ID-numbering utility (T10159 — absorbs T10153 / Saga T9855 / Epic T10157)
export type {
  AllocateAutoSlugForDispatchParams,
  AllocateAutoSlugForDispatchResult,
  DocNumberingOptions,
  ResolveNextDocNumberResult,
} from './docs/numbering.js';
export {
  _resetNumberingCache_TESTING_ONLY,
  AUTO_TOKEN,
  allocateAutoSlug,
  allocateAutoSlugForDispatch,
  applyAutoSlug,
  parseSlugSequence,
  resolveDisplayNumber,
  resolveNextDocNumber,
} from './docs/numbering.js';
// Docs publish-pr foundation + new-doc flow (T9716 + T9718 — T9644 / Epic T9630 / Saga T9625)
export type {
  ProvisionResult,
  PublishOwnerRef,
  PublishPrError,
  PublishPrOptions,
  PublishPrResult,
  PublishPrRunners,
  PublishPrSuccess,
} from './docs/publish-pr.js';
export {
  branchForSlug,
  buildPublishCommitMessage,
  buildPublishCommitSubject,
  buildPublishFrontmatter,
  defaultPublishPrBody,
  defaultRun,
  execMsg,
  KNOWN_DOC_TYPES,
  knownDocTypesForProject,
  parseGhPrUrl,
  pickRunner,
  provisionPublishPrWorktree,
  publishDirForType,
  publishDocsAsPr,
  publishPrError,
  resolvePublishTaskId,
  stripExistingFrontmatter,
  teardownPublishPrWorktree,
  tempWorktreeDirForSlug,
  validatePublishSlug,
} from './docs/publish-pr.js';
// Docs slug-similarity check (T10361 — closes T10167)
export type {
  CheckSlugSimilarityOptions,
  SimilarityCheckResult,
  SimilarityConfig,
  SimilarityMode,
} from './docs/similarity-check.js';
export {
  checkSlugSimilarity,
  DEFAULT_SIMILARITY_MODE,
  DEFAULT_SIMILARITY_THRESHOLD,
  parseSimilarityConfig,
} from './docs/similarity-check.js';
// Central slug allocator chokepoint (T10392 / Saga T10288 / Epic T10289)
export type {
  ReserveSlugForDispatchParams,
  ReserveSlugForDispatchResult,
  ReserveSlugOptions,
  SlugReserveErr,
  SlugReserveOk,
  SlugReserveResult,
} from './docs/slug-allocator.js';
export {
  _resetSlugAllocatorState_TESTING_ONLY,
  consumeReservedSlug,
  isSlugReserved,
  normalizeSlug,
  releaseReservedSlug,
  reserveSlug,
  reserveSlugForDispatch,
} from './docs/slug-allocator.js';
// Docs atomic supersede transaction (T10162 — E12.C5 · Saga T9855)
export type {
  SupersedeDocInput,
  SupersedeDocParams,
  SupersedeDocResult,
} from './docs/supersede.js';
export {
  SUPERSEDE_NOT_FOUND_CODE,
  SUPERSEDE_SAME_SLUG_CODE,
  supersedeDoc,
} from './docs/supersede.js';
// Docs body-schema validation per DocKind (T10160 — E12.C3 · Saga T9855)
export type { ValidateDocBodyResult } from './docs/validate-body.js';
export { validateDocBody } from './docs/validate-body.js';
// DocKind Writer Registry (T10366 / Saga T10288 / Epic T10290)
export type {
  WriteArgs,
  WriteOptions,
  WritePayload,
  WriteResult,
  WriterDescriptor,
  WriterMode,
  WriterVerb,
} from './docs/writer-registry.js';
export { WriterRegistry, WriterRegistryCollisionError } from './docs/writer-registry.js';
// Git hooks (T1588) — project-agnostic POSIX commit-msg + pre-push T-ID enforcement
export type {
  CleoHookName,
  InstallCleoHooksOptions,
  InstallCleoHooksResult,
} from './git/hooks-install.js';
export {
  CLEO_HOOK_NAMES,
  CLEO_HOOK_SENTINEL,
  installCleoHooks,
  isCleoManagedHook,
  resolveGitDir,
  resolveHooksDir,
} from './git/hooks-install.js';
// Harness
export type {
  HarnessSpawnCapability,
  HarnessSpawnProviderSelection,
  HarnessSpawnProviderSelectionResult,
} from './harness/index.js';
export { selectHarnessSpawnProvider } from './harness/index.js';
// Hooks engine-ops (ENG-MIG-12 / T1579) — EngineResult wrappers for hook capability queries
export type { HookMatrixResult, ProviderMatrixEntry } from './hooks/engine-ops.js';
export { queryCommonHooks, queryHookProviders, systemHooksMatrix } from './hooks/engine-ops.js';
export type { PayloadValidationResult } from './hooks/payload-schemas.js';
export { validatePayload } from './hooks/payload-schemas.js';
// Hooks
export type { HookEvent, ProviderHookEvent } from './hooks/provider-hooks.js';
export { isProviderHookEvent } from './hooks/types.js';
// Init engine-ops (ENG-MIG-14 / T1581) — EngineResult wrappers for init operations
export { ensureInitialized, getVersion, initProject } from './init/engine-ops.js';
// Init — workflow scaffolder (T9531, Phase 3 of T9494). Renders
// packages/core/templates/workflows/*.yml.tmpl into a consuming project's
// .github/workflows/ via ADR-061 tool resolver + .cleo/release-config.json.
// T9858 relocated templates packages/cleo → packages/core (Package-Boundary).
export type {
  ResolvedToolPlaceholders,
  ScaffoldReleaseConfig,
  ScaffoldWorkflowOutcome,
  ScaffoldWorkflowsOptions,
  ScaffoldWorkflowsResult,
  WorkflowName,
} from './init/scaffold-workflows.js';
export {
  DEFAULT_WORKFLOW_TEMPLATES,
  getGitHookTemplatesDir,
  getWorkflowTemplatesDir,
  listAvailableWorkflowTemplates,
  scaffoldWorkflows,
} from './init/scaffold-workflows.js';
// Init — workflow upgrade primitive (T9536, Phase 4 of T9497). Re-renders
// every shipped template, compares against the on-disk file, and honours
// .workflow-overrides.yml for operator-declared customizations.
export type {
  UpgradeWorkflowOutcome,
  UpgradeWorkflowStatus,
  UpgradeWorkflowsOptions,
  UpgradeWorkflowsResult,
  WorkflowOverrides,
} from './init/upgrade-workflows.js';
export { parseOverridesYamlBody, upgradeWorkflows } from './init/upgrade-workflows.js';
// Init (additional)
export { isAutoInitEnabled } from './init.js';
export type {
  AdaptiveValidationSuggestion,
  GateFocusRecommendation,
  StorePredictionOptions,
  VerificationConfidenceScore,
} from './intelligence/adaptive-validation.js';
// Intelligence — adaptive validation (suggestGateFocus, scoreVerificationConfidence)
export {
  predictAndStore,
  scoreVerificationConfidence,
  storePrediction,
  suggestGateFocus,
} from './intelligence/adaptive-validation.js';
export {
  analyzeChangeImpact,
  analyzeTaskImpact,
  calculateBlastRadius,
  predictImpact,
} from './intelligence/impact.js';
export {
  extractPatternsFromHistory,
  matchPatterns,
  storeDetectedPattern,
  updatePatternStats,
} from './intelligence/patterns.js';
export {
  calculateTaskRisk,
  gatherLearningContext,
  predictValidationOutcome,
} from './intelligence/prediction.js';
// Intelligence — quality prediction and pattern extraction
export type {
  AffectedTask,
  BlastRadius,
  BlastRadiusSeverity,
  ChangeImpact,
  ChangeType,
  DetectedPattern,
  ImpactAssessment,
  ImpactedTask,
  ImpactReport,
  LearningContext,
  PatternExtractionOptions,
  PatternMatch,
  PatternStatsUpdate,
  RiskAssessment,
  RiskFactor,
  ValidationPrediction,
} from './intelligence/types.js';
export {
  type AddIssueParams,
  type AddIssueResult,
  addIssue,
  ISSUE_AREAS,
  ISSUE_SEVERITIES,
} from './issue/create.js';
// Issue
export { collectDiagnostics } from './issue/diagnostics.js';
// Lib — shared primitives
export {
  computeDelay,
  type RetryablePredicate,
  type RetryContext,
  type RetryOptions,
  withRetry as withRetryShared,
} from './lib/retry.js';
// Pipeline-stage invariants: the former TS backfills (T869, T871) were
// replaced in T877 by migration 20260417000000_t877-pipeline-stage-invariants
// which (a) SQL-native one-shot realigns drifted rows and (b) installs
// BEFORE INSERT/UPDATE triggers enforcing the invariants going forward.
// No runtime-callable API is needed anymore; the migration runs once via
// drizzle's __drizzle_migrations journal.
// Lifecycle engine ops (ENG-MIG-9 / T1576 — EngineResult wrappers + scope guard)
// Imported from engine-ops.ts directly (not via index.js) to avoid circular deps.
export {
  enforceScopeForLifecycleMutation,
  lifecycleCheck,
  lifecycleGateFail,
  lifecycleGatePass,
  lifecycleGates,
  lifecycleHistory,
  lifecyclePrerequisites,
  lifecycleProgress,
  lifecycleReset,
  lifecycleSkip,
  lifecycleStatus,
  listRcsdEpics,
} from './lifecycle/engine-ops.js';
// Lifecycle
export {
  buildStageGuidance,
  checkGate,
  checkStagePrerequisites,
  failGate,
  formatStageGuidance,
  getLifecycleGates,
  getLifecycleHistory,
  getLifecycleStatus,
  getStagePrerequisites,
  isValidStage,
  listEpicsWithLifecycle,
  PIPELINE_STAGES,
  passGate,
  recordStageProgress,
  renderStageGuidance,
  resetStage,
  resolveStageAlias,
  STAGE_ALIASES,
  STAGE_SKILL_MAP,
  type Stage,
  type StageGuidance,
  skipStageWithReason,
  TIER_0_SKILLS,
} from './lifecycle/index.js';
export { STAGE_DEFINITIONS } from './lifecycle/stages.js';
// Lifecycle — verify explain (T1013 / T1541 / ADR-051 / ADR-057)
export {
  checkExplainVerification,
  type EvidenceEntry,
  type ExplainVerificationResult,
  type GateStateRecord,
  type GateStatusRawData,
} from './lifecycle/verification/explain.js';
// Memory — Tier-2 attention buffer (T11372 · T11374 · Epic T11288)
export {
  type AttentionDigestOptions,
  type AttentionScope,
  addAttention,
  buildAttentionDigest,
  DEFAULT_DECAY_THRESHOLD,
  expireAttention,
  type ListAttentionOptions,
  type ListAttentionResult,
  listAttention,
  type ResolvedAttentionIdentity,
  renderAttentionDigestLines,
  resolveAttentionIdentity,
  SCOPE_ORDER,
} from './memory/attention.js';
export type { BrainBackfillResult } from './memory/brain-backfill.js';
export { backfillBrainGraph } from './memory/brain-backfill.js';
// Memory — brain export (T626-M6)
export type {
  BrainExportGexfResult,
  BrainExportJsonResult,
  BrainExportResult,
} from './memory/brain-export.js';
export { exportBrainAsGexf, exportBrainAsJson } from './memory/brain-export.js';
// Memory — brain lifecycle (temporal decay + consolidation + tier promotion)
export type {
  ConsolidationResult,
  DecayResult,
  PromotionRecord,
  PromotionResult,
  RunConsolidationResult,
} from './memory/brain-lifecycle.js';
export {
  applyTemporalDecay,
  consolidateMemories,
  runConsolidation,
  runTierPromotion,
} from './memory/brain-lifecycle.js';
// Memory — brain maintenance
export type {
  BrainMaintenanceConsolidationResult,
  BrainMaintenanceDecayResult,
  BrainMaintenanceEmbeddingsResult,
  BrainMaintenanceOptions,
  BrainMaintenanceReconciliationResult,
  BrainMaintenanceResult,
  BrainMaintenanceTierPromotionResult,
} from './memory/brain-maintenance.js';
export { runBrainMaintenance } from './memory/brain-maintenance.js';
export type { PurgeResult } from './memory/brain-purge.js';
export { purgeBrainNoise } from './memory/brain-purge.js';
export type {
  BudgetedEntry,
  BudgetedResult,
  BudgetedRetrievalOptions,
  PopulateEmbeddingsOptions,
  PopulateEmbeddingsResult,
} from './memory/brain-retrieval.js';
export { populateEmbeddings, retrieveWithBudget } from './memory/brain-retrieval.js';
// Memory — STDP plasticity (T626 phase 5)
export type {
  PlasticityStatsSummary,
  RecentPlasticityEvent,
  StdpPlasticityResult,
} from './memory/brain-stdp.js';
export { applyStdpPlasticity, getPlasticityStats } from './memory/brain-stdp.js';
// T12073: targeted content-free observation prune (dry-run by default).
export {
  MAX_STUB_NARRATIVE,
  pruneObservationStubs,
  STUB_PRUNE_RULES,
  type StubPruneResult,
} from './memory/brain-stub-prune.js';
export { migrateClaudeMem } from './memory/claude-mem-migration.js';
// Memory — dream cycle (T628 auto-consolidation)
export type {
  DreamCheckResult,
  DreamCycleOptions,
  DreamStatus,
} from './memory/dream-cycle.js';
export {
  checkAndDream,
  checkIdleTrigger,
  checkVolumeTrigger,
  getDreamStatus,
  triggerManualDream,
} from './memory/dream-cycle.js';
// Memory — engine-compat
export {
  memoryBrainStats,
  memoryContradictions,
  memoryDecisionFind,
  memoryDecisionGet,
  memoryDecisionStore,
  memoryFetch,
  memoryFind,
  memoryGraphAdd,
  memoryGraphContext,
  memoryGraphNeighbors,
  memoryGraphRelated,
  memoryGraphRemove,
  memoryGraphShow,
  memoryGraphStatsFull,
  memoryGraphTrace,
  memoryLearningFind,
  memoryLearningStats,
  memoryLearningStore,
  memoryLink,
  memoryObserve,
  memoryPatternFind,
  memoryPatternStats,
  memoryPatternStore,
  memoryQualityReport,
  memoryReasonSimilar,
  memoryReasonWhy,
  memorySearchHybrid,
  memoryShow,
  memorySuperseded,
  memoryTimeline,
  memoryUnlink,
} from './memory/engine-compat.js';
// Memory — graph traversal query functions (T535)
export type {
  GraphStats,
  NodeContext,
  RelatedNode,
  TraceNode,
} from './memory/graph-queries.js';
// Memory — Observer/Reflector (T745: needed by cleo memory reflect CLI)
export type {
  ObserverResult,
  ReflectorResult,
  RunObserverOptions,
} from './memory/observer-reflector.js';
export { runObserver, runReflector } from './memory/observer-reflector.js';
// Memory — pipeline manifests
export {
  pipelineManifestAppend,
  pipelineManifestArchive,
  pipelineManifestFind,
  pipelineManifestList,
  pipelineManifestPending,
  pipelineManifestShow,
  pipelineManifestStats,
  readManifestEntries,
} from './memory/pipeline-manifest-sqlite.js';
export type {
  CorrelateOutcomesResult,
  MemoryOutcome,
  MemoryQualityReport,
} from './memory/quality-feedback.js';
// Memory — quality feedback loop (T555)
export {
  correlateOutcomes,
  getMemoryQualityReport,
  trackMemoryUsage,
} from './memory/quality-feedback.js';
export type { EvictionRecord } from './memory/stale-eviction.js';
// Metrics
export {
  autoRecordDispatchTokenUsage,
  clearTokenUsage,
  deleteTokenUsage,
  listTokenUsage,
  measureTokenExchange,
  recordTokenExchange,
  showTokenUsage,
  summarizeTokenUsage,
} from './metrics/token-service.js';
// Nexus
export {
  augmentSymbol,
  formatAugmentResults,
  // EngineResult wrappers (T1569 Wave 2)
  nexusAugment,
  nexusSearchCode,
} from './nexus/augment.js';
export {
  blockingAnalysis,
  buildGlobalGraph,
  criticalPath,
  // EngineResult wrappers (T1569 Wave 1)
  nexusBlockers,
  nexusCriticalPath,
  nexusDeps,
  nexusDepsQuery,
  nexusGraph,
  nexusOrphans,
  orphanDetection,
} from './nexus/deps.js';
// Device heartbeat on CLI start (T12510)
export { heartbeatThisDevice } from './nexus/devices.js';
export {
  // EngineResult wrappers (T1569 Wave 2)
  nexusDiscover,
  nexusSearch,
  searchAcrossProjects,
} from './nexus/discover.js';
export {
  assessNexusFreshnessForQuery,
  assessNexusIndexFreshness,
  discloseNexusFreshness,
  ensureNexusIndexFresh,
  judgeSymbolFiles,
  NEXUS_REFRESH_COMMAND,
  type NexusAutoRefreshPolicy,
  type NexusFreshnessAssessment,
  querySymbolFiles,
  readNexusAutoRefreshPolicy,
  withNexusFreshnessMeta,
} from './nexus/freshness.js';
export { installNexusAugmentHook } from './nexus/hooks-augment.js';
// EngineResult wrapper (T1569 Wave 1)
export { nexusImpact } from './nexus/impact.js';
// EngineResult wrappers (T1569 Wave 2 — Living Brain)
export {
  nexusBrainAnchors,
  nexusFullContext,
  nexusImpactFull,
  nexusTaskFootprint,
  nexusWhy,
} from './nexus/living-brain.js';
export { nexusSetPermission, setPermission } from './nexus/permissions.js';
// T1013: plasticity queries over nexus_relations weight/last_accessed_at columns (added in T998)
export {
  getColdSymbols,
  getHotNodes,
  getHotPaths,
  type NexusColdSymbol,
  type NexusHotNode,
  type NexusHotPath,
  type NexusPlasticityResult,
  // EngineResult wrappers (T1569 Wave 3)
  nexusColdSymbols,
  nexusHotNodes,
  nexusHotPaths,
} from './nexus/plasticity-queries.js';
export {
  // EngineResult wrappers (T1569 Wave 1)
  nexusResolve,
  nexusTopEntries,
  resolveTask,
  validateSyntax,
} from './nexus/query.js';
export type { NexusPermissionLevel, NexusProject, NexusProjectStats } from './nexus/registry.js';
export {
  nexusGetProject,
  nexusInit,
  // EngineResult wrappers (T1569 Wave 1)
  nexusInitialize,
  nexusList,
  nexusListProjects,
  nexusMoveProject,
  nexusProjectsFleet,
  nexusProjectsList,
  nexusProjectsRegister,
  nexusProjectsRemove,
  nexusProjectsStatus,
  nexusReconcile,
  nexusReconcileProject,
  nexusRegister,
  nexusRegisterProject,
  nexusRenameProject,
  nexusShowProject,
  nexusStatus,
  nexusSync,
  nexusSyncAll,
  nexusSyncProject,
  nexusUnregister,
  nexusUnregisterProject,
  nexusUpdateIndexStats,
} from './nexus/registry.js';
export {
  getSharingStatus,
  // EngineResult wrapper (T1569 Wave 2)
  nexusShareStatus,
} from './nexus/sharing/index.js';
// EngineResult wrappers (T1569 Wave 2 — Transfer + Snapshot)
export {
  nexusShareSnapshotExport,
  nexusShareSnapshotImport,
  nexusTransferExecute,
  nexusTransferPreview,
} from './nexus/transfer.js';
// Orchestrate handoff ops (T1570 Wave 4 — migrated from orchestrate-engine.ts)
export type {
  HandoffFailureDetails,
  HandoffSessionOps,
  HandoffState,
  HandoffStepState,
  HandoffStepStatus,
} from './orchestrate/handoff-ops.js';
export { orchestrateHandoff } from './orchestrate/handoff-ops.js';
// Orchestrate lifecycle ops (T1570 Wave 1 — migrated from orchestrate-engine.ts)
export {
  orchestrateBootstrap,
  orchestrateCheck,
  orchestrateCriticalPath,
  orchestrateParallel,
  orchestrateParallelEnd,
  orchestrateParallelStart,
  orchestrateSkillInject,
  orchestrateStartup,
  orchestrateUnblockOpportunities,
} from './orchestrate/lifecycle-ops.js';
// Orchestrate (T1596) — context-switch primitives
export type { PivotOptions, PivotResult } from './orchestrate/pivot.js';
export { PIVOT_AUDIT_FILE, pivotTask } from './orchestrate/pivot.js';
// Orchestrate plan (T1570 Wave 2 — migrated from orchestrate-engine.ts)
export type {
  OrchestratePlanInput,
  PlanWarning,
  PlanWave,
  PlanWorkerEntry,
} from './orchestrate/plan.js';
export {
  numericToAgentTier,
  openAgentRegistryDbForComposer,
  orchestratePlan,
} from './orchestrate/plan.js';
// Orchestrate query ops (T1570 Wave 1 — migrated from orchestrate-engine.ts)
export {
  appendDepsValidateBypassAudit,
  loadTasks,
  ORCHESTRATE_DEPS_BYPASS_AUDIT_FILE,
  type OrchestrateDepsAuditEntry,
  type OrchestrateReadyOptions,
  orchestrateAnalyze,
  orchestrateContext,
  orchestrateNext,
  orchestrateReady,
  orchestrateReport,
  orchestrateStatus,
  orchestrateValidate,
  orchestrateWaves,
} from './orchestrate/query-ops.js';
// Orchestrate spawn ops (T1570 Wave 3 — migrated from orchestrate-engine.ts)
export type { SpawnPipelineStep } from './orchestrate/spawn-ops.js';
export {
  composeSpawnForTask,
  orchestrateSpawn,
  orchestrateSpawnExecute,
  orchestrateSpawnSelectProvider,
  // T9545 — overall spawn budget exposed for diagnostics + integration tests.
  SPAWN_BUDGET_MS,
} from './orchestrate/spawn-ops.js';
// Context
export { estimateContext } from './orchestration/context.js';
export type {
  DashboardRateMetric,
  OrchestrateDashboardMetrics,
} from './orchestration/dashboard.js';
export {
  collectOrchestrateDashboard,
  formatDashboardPromptSummary,
} from './orchestration/dashboard.js';
export { analyzeEpic, prepareSpawn } from './orchestration/index.js';
export {
  endParallelExecution,
  getParallelStatus,
  startParallelExecution,
} from './orchestration/parallel.js';
export { getSkillContent } from './orchestration/skill-ops.js';
export type {
  ComposeSpawnPayloadOptions,
  SpawnPayload,
  SpawnPayloadMeta,
} from './orchestration/spawn.js';
// Canonical spawn payload composer (T889 / T891 / T932 — single-path spawn).
export { composeSpawnPayload } from './orchestration/spawn.js';
export {
  computeEpicStatus,
  computeOverallStatus,
  computeProgress,
  computeStartupSummary,
} from './orchestration/status.js';
export type { SpawnTierValue, TierSelectInput } from './orchestration/tier-selector.js';
export { resolveEffectiveTier, selectTier } from './orchestration/tier-selector.js';
export { getUnblockOpportunities } from './orchestration/unblock.js';
export { validateSpawnReadiness } from './orchestration/validate-spawn.js';
export type { EnrichedWave, EnrichedWaveTask, Wave } from './orchestration/waves.js';
export { getEnrichedWaves } from './orchestration/waves.js';
// OTel
export {
  clearOtelData,
  getOtelSessions,
  getOtelSpawns,
  getOtelSummary,
  getRealTokenUsage,
} from './otel/index.js';
// Paths (additional)
export {
  detectStrayCleoDb,
  getAgentOutputsAbsolute,
  getAgentsHome,
  getCleoGlobalCantAgentsDir,
  getProjectRoot,
  type ProjectEncounterOutcome,
  recordProjectEncounter,
  resolveInvokingCheckout,
  resolveOrCwd,
  resolveWorktreeFilePath,
  resolveWorktreeRouting,
  runWithWorktreeScopeFromEnv,
  type WorktreeRouting,
} from './paths.js';
// Phases — dependency graph (taskId-scoped critical path; distinct from tasks/graph-ops getCriticalPath)
export type { CriticalPathResult as DepsCriticalPathResult } from './phases/deps.js';
export { getCriticalPath as depsCriticalPath } from './phases/deps.js';
export type { ListPhasesResult } from './phases/index.js';
// Phases
export { advancePhase, deletePhase, renamePhase, setPhase, startPhase } from './phases/index.js';
// Pipeline engine-ops (ENG-MIG-11 / T1578) — EngineResult wrappers for phase operations
export {
  phaseAdvance,
  phaseComplete,
  phaseDelete,
  phaseList,
  phaseRename,
  phaseSet,
  phaseShow,
  phaseStart,
} from './pipeline/engine-ops.js';
// Pipeline
export { listPhases, showPhase } from './pipeline/index.js';
// Platform (additional)
export { getNodeUpgradeInstructions, getNodeVersionInfo } from './platform.js';
// Guarded deterministic runner — routes every `deterministic` (shell) node
// dispatch in executePlaybook through the guard.ts deny-first chokepoint (T11802).
export type {
  GuardedDeterministicInput,
  GuardedDeterministicResult,
  GuardedDeterministicRunner,
  GuardedDeterministicRunnerOptions,
} from './playbooks/guarded-deterministic-runner.js';
export {
  createGuardedDeterministicRunner,
  DEFAULT_DETERMINISTIC_DENIED_COMMANDS,
} from './playbooks/guarded-deterministic-runner.js';
// Skill-node routing — in-process skill execution + retained subprocess spawn (T11477).
export type { SkillNodeDispatchInput } from './playbooks/skill-node-executor.js';
export { ISOLATION_CONTEXT_KEY, runSkillNodeOrSpawn } from './playbooks/skill-node-executor.js';
// T12733: startup checks stay silent when there is simply no project.
export { isMissingProjectError } from './project-scope.js';
// Reconciliation (additional)
export {
  createLink,
  getLinkByExternalId,
  getLinksByProvider,
  getLinksByTaskId,
  removeLinksByProvider,
  touchLink,
} from './reconciliation/link-store.js';
// T14141: standing release authorization (owner-signed grants for agent cuts)
export {
  grantReleaseAuthorization,
  listReleaseAuthorizations,
  releaseAuthorizationFor,
  revokeReleaseAuthorization,
} from './release/authorization.js';
// T9528: provenance backfill verb — walks historical tags and populates 11 tables.
// Re-exported under `Provenance*` aliases to avoid collision with the
// pre-existing `BackfillOptions`/`BackfillResult` from `./backfill/index.js`
// (legacy task backfill — unrelated to provenance-graph backfill).
export type {
  BackfillOptions as ProvenanceBackfillOptions,
  BackfillResult as ProvenanceBackfillResult,
  BackfillTagResult as ProvenanceBackfillTagResult,
} from './release/backfill.js';
export { provenanceBackfill } from './release/backfill.js';
// Release
export { channelToDistTag, describeChannel, resolveChannelFromBranch } from './release/channel.js';
// T14102: one-command release verbs — exposed via internal for dispatch layer
export type {
  ReleaseChangelogOptions,
  ReleaseChangelogResult,
  ReleaseCutOptions,
  ReleaseCutResult,
  ReleaseCutRunner,
  ReleaseVerifyTagResult,
} from './release/cut.js';
export { releaseChangelog, releaseCut, releaseVerifyTag } from './release/cut.js';
// T9538: release workflow bypass audit logger (SPEC-T9345 §12.3 / R-441)
export type {
  AppendReleaseWorkflowBypassOptions,
  ReleaseWorkflowBypassRecord,
} from './release/escape-hatch.js';
export {
  appendReleaseWorkflowBypass,
  RELEASE_WORKFLOW_BYPASS_FILE,
} from './release/escape-hatch.js';
export type { PRResult } from './release/github-pr.js';
export { buildPRBody, createPullRequest, isGhCliAvailable } from './release/github-pr.js';
export { checkDoubleListing, checkEpicCompleteness } from './release/guards.js';
// T9530: release open verb (Phase 3 of T9494) — exposed via internal for dispatch layer
export type {
  ReleaseOpenOptions,
  ReleaseOpenResult,
  ReleaseOpenRunner,
} from './release/open.js';
export { DEFAULT_OPEN_WORKFLOW, releaseOpen } from './release/open.js';
// T9525: SPEC-T9345 release pipeline v2 verbs — exposed via internal for dispatch layer.
// The legacy 4-step pipeline (releaseStart/Verify/Publish/Reconcile) was
// deleted in T9540 (Phase 6 of T9499); the new 4-verb surface — plan, open,
// reconcile, rollback — is the canonical replacement (SPEC-T9345 §4).
export type {
  ReleasePlanOptions,
  ReleasePlanResult,
  ReleasePlanTaskGateState,
  ReleasePlanTaskGateVerdict,
} from './release/plan.js';
export { releasePlan } from './release/plan.js';
// T9526: new release reconcile v2 (provenance-graph aware)
export { releaseReconcileV2 } from './release/reconcile.js';
export { reconcileLatestRelease } from './release/reconcile-latest.js';
export type { ProjectReleaseConfig, ReleaseConfig, ReleaseGate } from './release/release-config.js';
export {
  getGitFlowConfig,
  getPushMode,
  loadReleaseConfig,
  validateReleaseConfig,
} from './release/release-config.js';
export type { ReleaseListOptions, ReleaseTaskRecord } from './release/release-manifest.js';
export {
  cancelRelease,
  commitRelease,
  listReleases,
  markReleasePushed,
  prepareRelease,
  pushRelease,
  rollbackRelease,
  runReleaseGates,
  showRelease,
} from './release/release-manifest.js';
// T9937: validate-changelog verb (Saga T9862) — canonical CHANGELOG.md header
// validator that replaces the brittle `grep -qF "## [VERSION]"` step in
// .github/workflows/release.yml. Exposed via internal for the dispatch layer.
export type {
  ValidateChangelogOptions,
  ValidateChangelogResult,
} from './release/validate-changelog.js';
export { validateChangelog } from './release/validate-changelog.js';
// T9529: provenance verify verb (Phase 2 of T9493) — READ-ONLY audit of the
// 11 provenance tables for a release tag.
export type {
  StaleEvidenceAtom as ProvenanceStaleEvidenceAtom,
  VerifyProvenanceCategories,
  VerifyProvenanceOptions,
  VerifyProvenanceReleaseResult,
  VerifyProvenanceResult,
} from './release/verify-provenance.js';
export { verifyProvenance } from './release/verify-provenance.js';
export {
  bumpVersionFromConfig,
  discoverWorkspacePackageJsonFiles,
  getVersionBumpConfig,
  resolveVersionBumpTargets,
} from './release/version-bump.js';
// Remote
// Remote git sync status (ahead/behind/branch)
export {
  getSyncStatus as getRemoteSyncStatus,
  listRemotes,
  pull,
  push,
  removeRemote,
} from './remote/index.js';
export type { CommandGroup } from './routing/build-command-groups.js';
export { buildCommandGroups, CLI_COMMAND_CATEGORIES } from './routing/build-command-groups.js';
export type {
  CapabilityReport,
  ExecutionMode,
  GatewayType,
  OperationCapability,
  PreferredChannel,
} from './routing/capability-matrix.js';
// Routing
export {
  canRunNatively,
  generateCapabilityReport,
  getCapabilityMatrix,
  getNativeOperations,
  getOperationMode,
  requiresCLI,
} from './routing/capability-matrix.js';
export type { RateLimitConfig, RateLimitResult } from './security/index.js';
// Security
export {
  ALL_VALID_STATUSES,
  DEFAULT_RATE_LIMITS,
  ensureArray,
  RateLimiter,
  SecurityError,
  sanitizeContent,
  sanitizeParams,
  sanitizePath,
  sanitizeTaskId,
  VALID_DOMAINS,
  VALID_GATEWAYS,
  VALID_PRIORITIES,
  validateEnum,
} from './security/input-sanitization.js';
// Per-session override cap + waiver enforcement (T1501 / P0-5 / T1504)
export type { OverrideCapResult } from './security/override-cap.js';
export {
  checkAndIncrementOverrideCap,
  DEFAULT_OVERRIDE_CAP_PER_SESSION,
  getSessionOverrideCountPath,
  isWorktreeContext,
  isWorktreeExemptionEnabled,
  MAX_OVERRIDE_CAP_PER_SESSION,
  OVERRIDE_CAP_OWNER_COMMAND,
  OVERRIDE_CAP_SETTING,
  readSessionOverrideCount,
  WORKTREE_PATH_SEGMENT,
  writeSessionOverrideCount,
} from './security/override-cap.js';
// Owner override cap setting and authority root (T13787, T15381)
export type {
  DefaultBranchHistoryNode,
  DefaultBranchOwnerAnchor,
  OverrideCapResolution,
  OverrideCapSetResult,
  OwnerAuthorityKeyCheck,
  OwnerCaller,
  OwnerEnrollmentStatus,
  OwnerEnrollResult,
} from './security/override-cap-setting.js';
export {
  confirmOwnerEnrollment,
  enrollOwner,
  judgeOwnerState,
  OWNER_ENROLL_COMMAND,
  ownerEnrollmentStatus,
  readDefaultBranchOwnerSettings,
  refuseOverrideCapWrite,
  resolveOverrideCap,
  setOwnerOverrideCap,
  verifyOwnerAuthorityKey,
} from './security/override-cap-setting.js';
// T14928: owner-signed approval a lead redeems per task and gate
export {
  grantOwnerApproval,
  listOwnerApprovals,
  redeemOwnerApproval,
} from './security/owner-approval.js';
// Out-of-band T15381 owner caller context (T15383)
export { getAmbientOwnerCaller, withOwnerCaller } from './security/owner-caller-context.js';
// Owner-override auth (T1118 L4)
export type { OverrideValidationResult } from './security/owner-override-auth.js';
export {
  appendOwnerOverrideAudit,
  createOwnerAuthVerifier,
  DEFAULT_OVERRIDE_MAX_PER_SESSION,
  deliverOverrideWebhook,
  deriveOwnerAuthToken,
  getOverrideCount,
  isAgentRoleForbidden,
  isOwnerSessionMark,
  isTtyPresent,
  OWNER_SESSION_MARK,
  recordAndCheckOverrideLimit,
  resetOverrideCount,
  validateOwnerOverride,
  verifyOwnerAuthPassword,
  verifyOwnerAuthToken,
} from './security/owner-override-auth.js';
// Owner override authority (T13790)
export type { OwnerOverrideAuthority } from './security/owner-override-authority.js';
export {
  isOwnerOverrideRequested,
  OWNER_SESSION_COMMAND,
  ownerMarkRefusal,
  resolveOwnerOverride,
} from './security/owner-override-authority.js';
// Owner-only review.workers.counted (T14403)
export type { ReviewWorkersCountedSetResult } from './security/review-workers-setting.js';
export {
  REVIEW_WORKERS_COUNTED_KEY,
  refuseReviewWorkersCountedWrite,
  resolveReviewWorkersCounted,
  setOwnerReviewWorkersCounted,
} from './security/review-workers-setting.js';
// Shared-evidence tracker (T1502 / P0-6)
export type {
  SharedEvidenceCheckResult,
  SharedEvidenceEnforceResult,
} from './security/shared-evidence-tracker.js';
export {
  appendAtomUsage,
  atomKey,
  checkAndRecordSharedEvidence,
  enforceSharedEvidence,
  extractAtomKeys,
  getSharedEvidencePath,
  readAtomUsageMap,
  SHARED_EVIDENCE_THRESHOLD,
} from './security/shared-evidence-tracker.js';
// Sequence
export { allocateNextTaskId, repairSequence } from './sequence/index.js';
export { recordAssumption } from './sessions/assumptions.js';
export type { SessionBriefing } from './sessions/briefing.js';
export { computeBriefing } from './sessions/briefing.js';
// T11640 — daemon connection-scoped session handle registry (epic T11638).
// The runtime RPC transport writes this at accept-time; resolveCurrentSession
// reads it as the highest-precedence identity tier.
export type { ConnectionHandleContext } from './sessions/connection-session-handle.js';
export {
  bindConnectionSession,
  connectionRegistrySize,
  getConnectionSessionId,
  getCurrentConnectionSessionId,
  resetConnectionSessionRegistry,
  runWithConnectionHandle,
  unbindConnectionSession,
} from './sessions/connection-session-handle.js';
export {
  getCurrentExecutionSessionId,
  getCurrentOriginSessionId,
  getCurrentSessionId,
} from './sessions/context-alert.js';
export type { ContextInjectionData } from './sessions/context-inject.js';
export { injectContext } from './sessions/context-inject.js';
export { getDecisionLog, recordDecision } from './sessions/decisions.js';
export type { FindSessionsParams, MinimalSessionRecord } from './sessions/find.js';
// Per-session focus_state keying SSoT (T11345 · Epic T11284)
export type {
  FocusStateMetaAccessor,
  LiveFocus,
  LiveFocusAccessor,
} from './sessions/focus-state-store.js';
export {
  focusSessionIdFromRead,
  focusStateKey,
  LEGACY_FOCUS_STATE_KEY,
  readFocusState,
  readLiveFocus,
  releaseLegacyPointer,
  resolveFocusSessionId,
  writeFocusState,
} from './sessions/focus-state-store.js';
export type { DebriefData, HandoffData } from './sessions/handoff.js';
export {
  computeDebrief,
  computeHandoff,
  getLastHandoff,
  persistHandoff,
} from './sessions/handoff.js';
export type { HandoffMarkdownContext } from './sessions/handoff-markdown.js';
export { emitHandoffMarkdown, renderHandoffMarkdown } from './sessions/handoff-markdown.js';
// Sessions (additional)
export {
  archiveSessions,
  cleanupSessions,
  getContextDrift,
  getSessionHistory,
  parseScope,
  showSession,
  switchSession,
} from './sessions/index.js';
// Canonical env-first session/agent identity resolution (T11344 · T11343 · Epic T11284)
// T11629 — fork-tree PARENT session resolution (supervisor-stamped)
export {
  CANONICAL_SESSION_ENV_KEY,
  generateSessionId,
  PARENT_SESSION_ENV_KEY,
  resolveAgentIdFromEnv,
  resolveParentSessionIdFromEnv,
  resolveSessionIdFromEnv,
  SESSION_ENV_KEY_PRECEDENCE,
} from './sessions/session-id.js';
export type { DecisionRecord } from './sessions/types.js';
export { readRegistry } from './skills/agents/registry.js';
// Skills
export { findSkill } from './skills/discovery.js';
// Skill-store doctor (T9652 — read-only health report)
export type {
  BridgeStatus,
  BrokenSymlinkRecord,
  DoctorDiagnoseOptions,
  DoctorDiagnoseReport,
  DriftRecord,
  OrphanRecord,
  SkillSymlinkRecord,
} from './skills/doctor.js';
export { diagnoseSkillStore, renderDoctorDiagnoseReport } from './skills/doctor.js';
// Skills — federation (T9729 / SG-CLEO-SKILLS Sphere B W0)
export type {
  AddFederationResult,
  FederationEntry,
  FederationIndex,
  FederationTrustLevel,
} from './skills/federation-store.js';
export {
  addFederationPeer,
  assertTrustLevel,
  getFederationIndexPath,
  listFederationPeers,
  normaliseFederationUrl,
  readFederationIndex,
  removeFederationPeer,
  writeFederationIndex,
} from './skills/federation-store.js';
export { validateContributionTask } from './skills/manifests/contribution.js';
export { filterEntries } from './skills/manifests/research.js';
export { analyzeDependencies, getNextTask, getReadyTasks } from './skills/orchestrator/startup.js';
// Skill executor — concrete in-process impl of the SkillExecutor DIP seam (T11477).
export type { SkillExecutorAdapterOptions, SkillRunner } from './skills/skill-executor-adapter.js';
export { defaultSkillRunner, SkillExecutorAdapter } from './skills/skill-executor-adapter.js';
export type { ManifestEntry } from './skills/types.js';
// Snapshot
export {
  exportSnapshot,
  getDefaultSnapshotPath,
  importSnapshot,
  writeSnapshot,
} from './snapshot/index.js';
// Stats — extended types and function (T1571)
export type { DashboardData, StatsData } from './stats/index.js';
// System
export { getDashboard, getProjectStats, getProjectStatsExtended } from './stats/index.js';
// Workflow telemetry (T065)
export {
  getWorkflowComplianceReport,
  type WorkflowComplianceReport,
  type WorkflowRuleMetric,
} from './stats/workflow-telemetry.js';
// Sticky
export { archiveSticky } from './sticky/archive.js';
export {
  convertStickyToMemory,
  convertStickyToSessionNote,
  convertStickyToTask,
  convertStickyToTaskNote,
} from './sticky/convert.js';
// Sticky engine-ops (ENG-MIG-10 / T1577) — EngineResult wrappers
export {
  stickyAdd,
  stickyArchive,
  stickyConvertToMemory,
  stickyConvertToSessionNote,
  stickyConvertToTask,
  stickyConvertToTaskNote,
  stickyList,
  stickyListFiltered,
  stickyPurge,
  stickyShow,
} from './sticky/engine-ops.js';
export { listStickies, purgeSticky } from './sticky/index.js';
export type {
  StickyConvertMemoryParams,
  StickyConvertResult,
  StickyConvertSessionNoteParams,
  StickyConvertTaskNoteParams,
  StickyConvertTaskParams,
} from './sticky/ops.js';
export type { CreateStickyParams, ListStickiesParams, StickyNote } from './sticky/types.js';
export {
  _resetGlobalAgentRegistryDb_TESTING_ONLY,
  AGENT_REGISTRY_SCHEMA_VERSION,
  checkAgentRegistryDbHealth,
  checkGlobalAgentRegistryDbHealth,
  ensureAgentRegistryDb,
  ensureGlobalAgentRegistryDb,
  GLOBAL_AGENT_REGISTRY_DB_FILENAME,
  GLOBAL_AGENT_REGISTRY_SCHEMA_VERSION,
  getAgentRegistryDbPath,
  getGlobalAgentRegistryDbPath,
  getGlobalAgentRegistryNativeDb,
  resolveAgentRegistryMigrationsFolder,
} from './store/agent-registry-store.js';
export type {
  AttachmentBackend,
  AttachmentBlobStore,
  AttachmentFileInput,
  AttachmentGetResult,
  AttachmentListEntry,
  AttachmentPutResult,
  CreateAttachmentBlobStoreOptions,
  DerefResult,
  PutAttachmentExtras,
} from './store/attachment-store.js';
// Attachment store (T760 docs domain)
export {
  AttachmentIntegrityError,
  createAttachmentBlobStore,
  createAttachmentStore,
  resolveAttachmentBackend,
  SlugCollisionError,
  SlugNotReservedByAllocatorError,
} from './store/attachment-store.js';
// Store
export { createBackup, listBackups, restoreFromBackup } from './store/backup.js';
// Backup portability — bundle inspect primitives (T363 / T311 / T9985)
export {
  CLEO_ENC_MAGIC,
  detectEncryption,
  ENC_MIN_LENGTH,
  ENC_VERSION_OFFSET,
  ENC_VERSION_SUPPORTED,
  extractManifestFromTar,
  fmtBytes,
  verifyManifestHash,
} from './store/backup-inspect.js';
// Backup portability — bundle packer (T311 / T347)
export type { PackBundleInput, PackBundleResult } from './store/backup-pack.js';
export { packBundle } from './store/backup-pack.js';
// Read-only blob ops façade — content-address read API (T947 step 1)
export type { BlobListEntry } from './store/blob-ops.js';
export { blobList, blobRead, blobReadBySha } from './store/blob-ops.js';
export type { LegacyCleanupResult, StrayNexusCleanupResult } from './store/cleanup-legacy.js';
export {
  detectAndRemoveLegacyGlobalFiles,
  detectAndRemoveStrayProjectNexus,
  getCleanupMarkerPath,
  isCleanupMarkerSet,
  setCleanupMarker,
} from './store/cleanup-legacy.js';
// DocsAccessor — unified llmtxt + manifest interface (T9063 · ADR-068 · ADR-069)
export type { DocsAccessorImplOptions } from './store/docs-accessor-impl.js';
export { createDocsAccessor, DocsAccessorImpl } from './store/docs-accessor-impl.js';
export {
  gitCheckpoint,
  gitCheckpointStatus,
  isCleoGitInitialized,
} from './store/git-checkpoint.js';
export { computeChecksum, readJson } from './store/json.js';
// CleoBlobStore — content-addressed blob store (T9634 idempotency tests + future
// callers that need to seed blobs without going through the full v2 wrapper).
export type {
  CleoBlobAttachResult,
  CleoBlobStoreOptions,
} from './store/llmtxt-blob-adapter.js';
export { CleoBlobStore } from './store/llmtxt-blob-adapter.js';
export type { BrainDataAccessor } from './store/memory-accessor.js';
// Brain accessor — for intelligence domain handler construction
export { getBrainAccessor } from './store/memory-accessor.js';
export { getBrainDb, getBrainNativeDb } from './store/memory-sqlite.js';
export type { MigrationResult } from './store/migrate-signaldock-to-conduit.js';
export {
  migrateSignaldockToConduit,
  needsSignaldockToConduitMigration,
} from './store/migrate-signaldock-to-conduit.js';
export type {
  MigrationHarnessOptions,
  MigrationRollbackParams,
  MigrationRollbackReport,
  MigrationRunReport,
  MigrationRunStatus,
  MigrationStep,
  MigrationStepContext,
  MigrationStepReport,
  MigrationStepStatus,
  MigrationStepVerificationSpec,
  RollbackTableResult,
  StepBackupReceipt,
  TableFingerprint,
  TableVerification,
  UnreadableTable,
} from './store/migration-safety.js';
export {
  countForeignKeyViolations,
  DEFAULT_VERIFICATION_SAMPLE_SIZE,
  fingerprintTable,
  rollbackMigrationStep,
  runMigrationSteps,
} from './store/migration-safety.js';
// T10162 (Saga T9855 · Epic T10157) — canonical DB-open chokepoint re-export
// so dispatch + tests that need a project-scoped tasks.db handle can route
// through `@cleocode/core/internal` without depending on the deep subpath
// `@cleocode/core/store/open-cleo-db`. Snapshot opener was already exported
// from the package root index.ts (T9685-B3); this adds the lifecycle-aware
// opener which is the SSoT for every write-path consumer.
export type { CleoDbHandle, CleoDbRole } from './store/open-cleo-db.js';
export { openCleoDb } from './store/open-cleo-db.js';
export type {
  BoundSessionResolution,
  ReadSessionResolution,
  SessionBindingSource,
} from './store/session-store.js';
export {
  createSession,
  getActiveSession,
  getSessionOwnerAuth,
  hasActiveSession,
  requireBoundSession,
  requireOwnedSessionForEnd,
  resolveBoundSession,
  resolveBoundSessionId,
  resolveCurrentSession,
  resolveCurrentSessionId,
  resolveSessionForRead,
  SESSION_ACTIVITY_THROTTLE_MS,
  SESSION_LIVE_TTL_MS,
  SESSION_UNBOUND_ALTERNATIVES,
  sessionAdoptedEndMessage,
  sessionLastSeenMs,
  sessionUnboundFix,
  sessionUnboundMessage,
  setSessionOwnerAuthToken,
  touchSessionActivity,
} from './store/session-store.js';
export type {
  SnapshotGateMode,
  SnapshotGateResult,
  SnapshotGateSkipReason,
  SnapshotOutcome,
} from './store/snapshot-gate.js';
export { getDb, getNativeDb } from './store/sqlite.js';
export type {
  BackupScope,
  GlobalBackupEntry,
  GlobalSaltBackupEntry,
} from './store/sqlite-backup.js';
export {
  backupGlobalSalt,
  listBrainBackups,
  listGlobalSaltBackups,
  listGlobalSqliteBackups,
  listSqliteBackups,
  listSqliteBackupsAll,
  vacuumIntoBackup,
  vacuumIntoBackupAll,
  vacuumIntoGlobalBackup,
} from './store/sqlite-backup.js';
export { applyPerfPragmas } from './store/sqlite-pragmas.js';
export {
  attachmentRefs,
  attachments,
  auditLog,
  externalTaskLinks,
  releases,
  sessions,
  taskDependencies,
  tasks,
} from './store/tasks-schema.js';
export { addDependency, addRelation, createTask, getTask } from './store/tasks-sqlite.js';
export { AuditLogInsertSchema } from './store/validation-schemas.js';
export type {
  AnalyzeArchiveOptions,
  ArchiveAnalyticsResult,
  ArchiveReportType,
  CycleTimesReportData,
  EmptyArchiveData,
  LabelFrequencyEntry,
  PhaseGroupEntry,
  PriorityGroupEntry,
  SummaryReportData,
  TrendsReportData,
} from './system/archive-analytics.js';
export { analyzeArchive } from './system/archive-analytics.js';
export type { ArchiveStatsResult } from './system/archive-stats.js';
export { getArchiveStats } from './system/archive-stats.js';
export type { AuditResult, LogQueryData } from './system/audit.js';
export { auditData, queryAuditLog } from './system/audit.js';
export type {
  BackupEntry,
  BackupResult,
  FileRestoreResult,
  RestoreResult,
} from './system/backup.js';
export {
  fileRestore,
  listSystemBackups,
  restoreBackup,
  restoreBackupById,
} from './system/backup.js';
export type { CleanupResult } from './system/cleanup.js';
export { cleanupSystem } from './system/cleanup.js';
// System — dependency registry
export {
  checkAllDependencies,
  checkDependency,
  getDependencySpecs,
} from './system/dependencies.js';
export type { DiagnosticsResult, HealthResult } from './system/health.js';
export { getSystemDiagnostics, getSystemHealth, startupHealthCheck } from './system/health.js';
export type {
  InjectGenerateResult,
  LabelsResult,
  PathsData,
  RuntimeDiagnostics,
  SafestopResult,
  SyncData,
  SystemMetricsResult,
  UncancelResult,
} from './system/index.js';
export {
  checkStorageMigration,
  generateInjection,
  getLabels,
  getMigrationStatus,
  getRuntimeDiagnostics,
  getSystemMetrics,
  getSystemPaths,
  safestop,
  systemSync,
  uncancelTask,
} from './system/index.js';
// Cross-project registered-project health probe (T-PROJECT-HEALTH)
export type {
  CheckAllOptions,
  DbProbeResult,
  FullHealthReport,
  GlobalHealthReport,
  JsonFileProbe,
  ProjectHealthReport,
  ProjectHealthStatus,
} from './system/project-health.js';
export {
  checkAllRegisteredProjects,
  checkGlobalHealth,
  checkProjectHealth,
  probeDb,
} from './system/project-health.js';
// T1868: rogue .cleo/ directory forensic scanner + quarantine
export type {
  DrizzleMigrationEntry,
  RogueDbRowCounts,
  RogueDirReport,
  RogueFileEntry,
} from './system/rogue-cleo-detector.js';
export { quarantineRogueCleoDir, scanRogueCleoDirs } from './system/rogue-cleo-detector.js';
// Task work (additional)
export type { TaskWorkHistoryEntry } from './task-work/index.js';
export {
  getTaskHistory,
  heartbeatProjectSession,
  renewProjectSessionClaims,
} from './task-work/index.js';
// Tasks (additional)
export { validateLabels } from './tasks/add.js';
// Canonical task view — unified derivation (T943)
export { computeTaskView, computeTaskViews } from './tasks/compute-task-view.js';
// Evidence-based verification (T832 / ADR-051, T1534 / ADR-061)
export {
  type AtomValidation,
  CALLSITE_COVERAGE_LABEL,
  CANONICAL_TOOLS,
  checkCallsiteCoverageAtom,
  checkEngineMigrationLocDrop,
  checkGateEvidenceMinimum,
  checkGateEvidenceMinimumDetailed,
  composeGateEvidence,
  ENGINE_MIGRATION_MIN_REDUCTION_PCT,
  type EvidenceTool,
  GATE_EVIDENCE_MINIMUMS,
  isValidToolName,
  type ParsedAtom,
  type ParsedEvidence,
  parseEvidence,
  type RevalidateOptions,
  type RevalidationResult,
  revalidateEvidence,
  TOOL_COMMANDS,
  VALID_TOOLS,
  validateAtom,
} from './tasks/evidence.js';
// Gate audit trail (T832 / ADR-051)
export {
  appendForceBypassLine,
  appendGateAuditLine,
  type ForceBypassRecord,
  type GateAuditRecord,
  getForceBypassPath,
  getGateAuditPath,
} from './tasks/gate-audit.js';
// Typed-gate preview — `cleo verify <id> --run` (T12308)
export { previewTaskGates, type TaskGatePreview } from './tasks/gate-preview.js';
export type { RunGatesOptions } from './tasks/gate-runner.js';
// Gate runner (T813)
export { extractTypedGates, runGates } from './tasks/gate-runner.js';
// Generic graph-aware tree walker — parent + groups edges (T10134).
export type {
  BuildGenericTreeOptions,
  GenericTreeEdgeType,
  GenericTreeMetadata,
  GenericTreeResult,
} from './tasks/generic-tree.js';
export { buildGenericTaskTree } from './tasks/generic-tree.js';
export { getCriticalPath } from './tasks/graph-ops.js';
export type { TaskTreeNode } from './tasks/hierarchy.js';
// Project-agnostic tool resolution + cache + admission (T1534 / ADR-061, T13133)
export {
  type AcquireSlotOptions,
  acquireGlobalSlot,
  type CanonicalTool,
  cacheEntryPath,
  captureDirtyFingerprint,
  captureEnvFingerprint,
  captureHead,
  captureResourceEnv,
  captureTreeHash,
  clearToolCache,
  computeCacheKey,
  isEntryUsable,
  listValidToolNames,
  type ReleaseSlotFn,
  type ResolutionSource,
  type ResolvedToolCommand,
  type ResolveToolResult,
  type RunToolOptions,
  readCacheEntry,
  resolveToolCommand,
  resourceKillReason,
  runToolCached,
  TOOL_CACHE_SCHEMA_VERSION,
  TOOL_RUN_IDENTITY_FIELDS,
  type ToolCacheEntry,
  type ToolRunIdentity,
  type ToolRunResult,
  writeCacheEntry,
} from './tasks/index.js';
export type { CompactTask } from './tasks/list.js';
export { toCompact } from './tasks/list.js';
// Tasks domain — ADR-057 D1 normalized ops (projectRoot, params: <Op>Params) shape
export {
  tasksAddOp,
  tasksArchiveOp,
  tasksCompleteOp,
  tasksDeleteOp,
  tasksFindOp,
  tasksListOp,
  tasksShowOp,
  tasksUpdateOp,
} from './tasks/ops.js';
export {
  getPipelineStageOrder,
  isPipelineTransitionForward,
} from './tasks/pipeline-stage.js';
export { discoverRelated } from './tasks/relates.js';
export type { ComplexityFactor, FlatTreeNode } from './tasks/task-ops.js';
export {
  coreTaskAnalyze,
  coreTaskBatchValidate,
  coreTaskBlockers,
  coreTaskCancel,
  coreTaskComplexityEstimate,
  coreTaskDepends,
  coreTaskDeps,
  coreTaskDepsCycles,
  coreTaskDepsOverview,
  coreTaskExport,
  coreTaskHistory,
  coreTaskImport,
  coreTaskLint,
  coreTaskNext,
  coreTaskPromote,
  coreTaskRelates,
  coreTaskRelatesAdd,
  coreTaskReopen,
  coreTaskReorder,
  coreTaskReparent,
  coreTaskRestore,
  coreTaskTree,
  coreTaskUnarchive,
} from './tasks/task-ops.js';
// Self-improvement telemetry (T624)
export type {
  CommandStats as TelemetryCommandStats,
  DiagnosticsReport as TelemetryDiagnosticsReport,
  TelemetryConfig,
  TelemetryEvent,
} from './telemetry/index.js';
export {
  buildDiagnosticsReport,
  disableTelemetry,
  enableTelemetry,
  exportTelemetryEvents,
  flushTelemetryBuffer,
  getTelemetryConfigPath,
  getTelemetryDbPath,
  isTelemetryEnabled,
  loadTelemetryConfig,
  pruneOldTelemetryEvents,
  recordTelemetryEvent,
  resetTelemetryBufferState,
  TELEMETRY_MAX_ROWS,
  TELEMETRY_RETENTION_DAYS,
} from './telemetry/index.js';
export type { IssueTemplate, TemplateConfig, TemplateSection } from './templates/parser.js';
// Templates
export {
  generateTemplateConfig,
  getTemplateForSubcommand,
  parseIssueTemplates,
} from './templates/parser.js';
// Tool guard — deny-first guarded primitive surface (T11407) consumed by the
// in-process skill executor (T11477). The date-gated default-mode mechanism
// (T11474 · AC4) is also surfaced so consumers can read/observe the flip state.
export type { GuardMode, ToolGuard, ToolGuardPolicy } from './tools/guard.js';
export {
  createToolGuard,
  GUARD_ENFORCE_DEADLINE,
  GUARD_ENFORCE_FLIP_ENABLED,
  GuardDeniedError,
  resolveDefaultGuardMode,
} from './tools/guard.js';
export type { DiagnoseFinding, DiagnoseResult, UpgradeSummary } from './upgrade.js';
// Upgrade
export { diagnoseUpgrade, runUpgrade } from './upgrade.js';
// Validation — engine operations (ENG-MIG-7 / T1574)
export type {
  GateVerifyParams,
  GateVerifyResult,
  ProtocolValidationParams,
} from './validation/engine-ops.js';
export {
  validateGateVerify,
  validateProtocolArchitectureDecision,
  validateProtocolArtifactPublish,
  validateProtocolConsensus,
  validateProtocolContribution,
  validateProtocolDecomposition,
  validateProtocolImplementation,
  validateProtocolProvenance,
  validateProtocolRelease,
  validateProtocolResearch,
  validateProtocolSpecification,
  validateProtocolTesting,
  validateProtocolValidation,
} from './validation/engine-ops.js';
// Validation — operation gates
export {
  GATE_VALIDATION_RULES,
  isFieldRequired,
  VALID_WORKFLOW_AGENTS,
  VALID_WORKFLOW_GATE_STATUSES,
  validateLayer1Schema,
  validateLayer2Semantic,
  validateLayer3Referential,
  validateLayer4Protocol,
  validateWorkflowGateName,
  validateWorkflowGateStatus,
  validateWorkflowGateUpdate,
} from './validation/operation-gate-validators.js';
export type {
  GateViolation,
  LayerResult,
  OperationContext,
  VerificationResult,
  WorkflowGateAgent,
  WorkflowGateDefinition,
  WorkflowGateState,
  WorkflowGateStatus,
} from './validation/operation-verification-gates.js';
// Validation — operation verification gates
// Validation — verification gates (additional)
export {
  createVerificationGate,
  GATE_SEQUENCE,
  GateLayer,
  getWorkflowGateDefinition,
  isValidWorkflowGateName,
  WORKFLOW_GATE_DEFINITIONS,
  WORKFLOW_GATE_SEQUENCE,
  WorkflowGateName,
  WorkflowGateTracker,
} from './validation/operation-verification-gates.js';
// Validation — ADR-057 D1 normalized ops (T1452)
export type {
  CheckRevalidateEvidenceParams,
  CheckRevalidateEvidenceResult,
} from './validation/ops.js';
export {
  checkArchiveStats,
  checkBatchValidate,
  checkCoherence,
  checkComplianceRecord,
  checkComplianceSummary,
  checkComplianceSync,
  checkGradeSession,
  checkReadGrades,
  checkRevalidateEvidence,
  checkTestCoverage,
  checkTestRun,
  checkTestStatus,
  checkValidateManifest,
  checkValidateOutput,
  checkValidateProtocol,
  checkValidateSchema,
  checkValidateTask,
  checkWorkflowCompliance,
} from './validation/ops.js';
export type {
  CommanderArgSplit,
  JSONSchemaObject,
  JsonSchemaProperty,
  JsonSchemaType,
} from './validation/param-utils.js';
// Validation — param utils
export {
  buildCommanderArgs,
  buildCommanderOptionString,
  buildDispatchInputSchema,
  camelToKebab,
  validateRequiredParamsDef,
} from './validation/param-utils.js';
// Validation — protocols (thin wrappers around orchestration/protocol-validators)
// Covers all 9 pipeline stages + 3 cross-cutting protocols (12 total).
export {
  checkArchitectureDecisionManifest,
  validateArchitectureDecisionTask,
} from './validation/protocols/architecture-decision.js';
export {
  checkArtifactPublishManifest,
  validateArtifactPublishTask,
} from './validation/protocols/artifact-publish.js';
export { checkConsensusManifest, validateConsensusTask } from './validation/protocols/consensus.js';
export {
  checkContributionManifest,
  validateContributionTask as validateContributionProtocol,
} from './validation/protocols/contribution.js';
export {
  checkDecompositionManifest,
  validateDecompositionTask,
} from './validation/protocols/decomposition.js';
export {
  checkImplementationManifest,
  validateImplementationTask,
} from './validation/protocols/implementation.js';
export {
  checkProvenanceManifest,
  validateProvenanceTask,
} from './validation/protocols/provenance.js';
export { checkReleaseManifest, validateReleaseTask } from './validation/protocols/release.js';
export { checkResearchManifest, validateResearchTask } from './validation/protocols/research.js';
export {
  checkSpecificationManifest,
  validateSpecificationTask,
} from './validation/protocols/specification.js';
export { checkTestingManifest, validateTestingTask } from './validation/protocols/testing.js';
export {
  checkValidationManifest,
  validateValidationTask,
} from './validation/protocols/validation.js';
export type { CoherenceIssue } from './validation/validate-ops.js';
// Validation — validate-ops
export {
  coreBatchValidate,
  coreCoherenceCheck,
  coreComplianceRecord,
  coreComplianceSummary,
  coreComplianceViolations,
  coreTestCoverage,
  coreTestRun,
  coreTestStatus,
  coreValidateManifest,
  coreValidateOutput,
  coreValidateProtocol,
  coreValidateSchema,
  coreValidateTask,
} from './validation/validate-ops.js';
// LOC-drop gate helpers + metrics-delta atom extensions + callsite-coverage gate (T1604 / T1023 / T1605)
export {
  CALLSITE_COVERAGE_GATE_LABEL,
  ENGINE_MIGRATION_LABEL,
  hasCallsiteCoverageLabel,
  hasEngineMigrationLabel,
  isMetricImproved,
  type MetricsDeltaValidation,
  type ParsedMetricsDeltaAtom,
  parseMetricsDeltaAtom,
  type ValidatedMetricsDeltaAtom,
  validateMetricsDeltaAtom,
} from './verification/evidence-atoms.js';

// ---------------------------------------------------------------------------
// Additional flat exports (TS2724 resolution for @cleocode/cleo)
// ---------------------------------------------------------------------------

// Orchestration (additional)
export { buildBrainState } from './orchestration/bootstrap.js';
// OTel (additional)
export { getOtelStatus } from './otel/index.js';
// Phases (additional)
export { completePhase } from './phases/index.js';
// Release engine operations (T1572 — ENG-MIG-5: migrated from dispatch layer)
export {
  releaseCancel,
  releaseCommit,
  releaseGatesRun,
  releaseList,
  releasePrepare,
  releasePrStatus,
  releasePush,
  releaseRollback,
  releaseRollbackFull,
  releaseShow,
  releaseTag,
} from './release/engine-ops.js';
// Release (additional)
export { tagRelease } from './release/release-manifest.js';
// Remote (additional)
export { addRemote } from './remote/index.js';
// Roadmap
export { getRoadmap } from './roadmap/index.js';
// Security (additional)
export {
  VALID_LIFECYCLE_STAGE_STATUSES,
  VALID_MANIFEST_STATUSES,
} from './security/input-sanitization.js';
// Session — canon-lint agent-accountability harness (T9797)
export {
  type CanonKindEntry as CanonLintKindEntry,
  type CanonLintResult,
  type CanonLintViolation,
  type CanonLintViolationKind,
  type CanonRegistry as CanonLintRegistry,
  type LintSessionParams,
  lintSessionForCanonViolations,
  loadCanonRegistry as loadCanonRegistryForLint,
} from './session/canon-lint.js';
// Session engine ops — EngineResult-wrapped session functions (ENG-MIG-6 / T1573)
export {
  sessionAdopt,
  sessionArchive,
  sessionBriefing,
  sessionChainShow,
  sessionCleanup,
  sessionComputeDebrief,
  sessionComputeHandoff,
  sessionContextDrift,
  sessionContextInject,
  sessionDebriefShow,
  sessionDecisionLog,
  sessionEnd,
  sessionFind,
  sessionGc,
  sessionHandoff,
  sessionHistory,
  sessionList,
  sessionRecordAssumption,
  sessionRecordDecision,
  sessionResume,
  sessionShow,
  sessionStart,
  sessionStats,
  sessionStatus,
  sessionSuspend,
  sessionSwitch,
  taskCurrentGet,
  taskStart,
  taskStop,
  taskWorkHistory,
} from './session/index.js';
// Sessions (additional)
export { findSessions } from './sessions/find.js';
export { getSessionStats, suspendSession } from './sessions/index.js';
// Snapshot (additional)
export { readSnapshot } from './snapshot/index.js';
// Sticky (additional)
export { addSticky } from './sticky/create.js';
export { getSticky } from './sticky/index.js';

// Store — backup crypto (T363)
export { decryptBundle, encryptBundle, isEncryptedBundle } from './store/backup-crypto.js';
// T12326 — portable credentials: seal/unseal under a passphrase, list for re-entry,
// redact staged snapshots, migrate the project KDF off the project path.
export type {
  AgentRegistryKeyAudit,
  CredentialSources,
  CredentialTargets,
  CredentialTransferErrorCode,
  ProjectRootCredentialMigration,
} from './store/credential-transfer.js';
export {
  auditAgentRegistryKeys,
  CredentialTransferError,
  listCredentialsForReentry,
  liveLlmCredentialStorePath,
  migrateProjectCredentials,
  migrateProjectCredentialsAtRoot,
  redactCredentialCiphertexts,
  reentryFor,
  sealCredentials,
  unsealCredentials,
} from './store/credential-transfer.js';

// Store (additional)
export { resolveProjectRoot } from './store/file-utils.js';
export { TASK_PRIORITIES } from './store/tasks-schema.js';
// System (additional)
export type { MigrateResult } from './system/index.js';

// ---------------------------------------------------------------------------
// T311 Backup portability — unpack + verify + A/B restore (T350, T352, T354, T357)
// ---------------------------------------------------------------------------

// Unpack + verify (T350)
export type {
  SchemaCompatWarning as BundleSchemaCompatWarning,
  UnpackBundleInput,
  UnpackBundleResult,
} from './store/backup-unpack.js';
export { BundleError, cleanupStaging, unpackBundle } from './store/backup-unpack.js';
// Dry-run JSON file generators (T352)
export type { RegeneratedFile } from './store/regenerators.js';
export {
  regenerateAllJson,
  regenerateConfigJson,
  regenerateProjectContextJson,
  regenerateProjectInfoJson,
} from './store/regenerators.js';
// Conflict report PARSER — sister to the formatter (T9985 / E8-CLI-LAYERING)
export type {
  ParsedResolution,
  RestoreConflictFilename,
} from './store/restore-conflict-parser.js';
export {
  parseConflictReport,
  parseMarkdownValue,
  RESTORE_VALID_JSON_FILENAMES,
  setAtPath,
} from './store/restore-conflict-parser.js';
// Conflict report formatter (T357)
export type {
  BuildConflictReportInput,
  ReauthWarning,
  SchemaCompatWarning as RestoreSchemaCompatWarning,
} from './store/restore-conflict-report.js';
export { buildConflictReport, writeConflictReport } from './store/restore-conflict-report.js';
// A/B regenerate-and-compare engine (T354)
export type {
  FieldCategory,
  FieldClassification,
  FilenameForRestore,
  JsonRestoreReport,
  RegenerateAndCompareInput,
  Resolution,
} from './store/restore-json-merge.js';
export { regenerateAndCompare, regenerateAndCompareAll } from './store/restore-json-merge.js';
// Batch task creation with single-transaction atomicity (T9814)
export { tasksAddBatchOp } from './tasks/add-batch.js';
export { taskArchive } from './tasks/archive.js';
export {
  completeTaskStrict,
  type TaskCompleteEngineOptions,
  taskComplete,
} from './tasks/complete.js';
export { taskDecompose } from './tasks/decompose.js';
export { taskDelete } from './tasks/delete.js';
// Engine-layer converters and types (T1568 / ADR-057 / ADR-058)
export {
  type LifecycleStageEntry,
  tasksToRecords,
  taskToRecord,
} from './tasks/engine-converters.js';
export { taskContext } from './tasks/engine-wrap-ops.js';
export { taskFind } from './tasks/find.js';
export { taskLabelList, taskLabelShow } from './tasks/labels.js';
export { taskList } from './tasks/list.js';
export { taskPlan } from './tasks/plan.js';
export { taskReconcileScope } from './tasks/reconcile-scope.js';
// Complex mutations + strict completion (T1568 / ADR-057 / ADR-058) — Wave 4
export { addTaskWithSessionScope, resolveParentFromSession } from './tasks/session-scope.js';
// Engine-layer EngineResult-returning wrappers (T1568 / ADR-057 / ADR-058) — Wave 2
export {
  taskExists,
  taskShow,
  taskShowOperation,
  taskShowWithHistory,
} from './tasks/show.js';
// Sync sub-domain (T1568 / ADR-057 / ADR-058) — Wave 3
export { taskSyncLinks, taskSyncLinksRemove, taskSyncReconcile } from './tasks/sync-ops.js';
// Tasks (additional — stats)
export {
  coreTaskStats,
  taskAnalyze,
  // T11786 (epic T11556) — bulk task mutate ops Studio's Kanban binds to.
  taskAssignee,
  taskBatchValidate,
  taskBlockers,
  taskBulkMove,
  taskCancel,
  taskClaim,
  taskComplexityEstimate,
  taskDepends,
  taskDeps,
  taskDepsCycles,
  taskDepsOverview,
  taskDepsTree,
  taskDepsValidate,
  taskExport,
  taskHistory,
  taskImpact,
  taskImport,
  taskLint,
  taskNext,
  taskPromote,
  taskRankingHistory,
  taskRankingRevert,
  taskRelates,
  taskRelatesAdd,
  taskRelatesAddBatch,
  taskRelatesFind,
  taskRelatesRemove,
  taskReopen,
  taskReorder,
  taskReorderRank,
  taskReparent,
  taskRestore,
  taskSlice,
  taskStats,
  taskTree,
  taskUnarchive,
  taskUnclaim,
} from './tasks/task-ops.js';
export { taskUpdate } from './tasks/update.js';

// ---------------------------------------------------------------------------
// Additional flat exports (required by @cleocode/cleo)
// ---------------------------------------------------------------------------

// Worktree destroy — re-export from @cleocode/worktree so the cleo CLI funnels
// through core per the AGENTS.md Package-Boundary Check (T9985 / E8-CLI-LAYERING).
// T10876: the git-root helper is the worktree facade's, not branch-lock's.
export { destroyWorktree, getGitRoot, recoverPartialWorktree } from '@cleocode/worktree';
export type {
  AgentExecutionEvent,
  AgentExecutionOutcome,
  AgentHealthReport,
  AgentHealthStatus,
  AgentPerformanceSummary,
  AgentRecoveryResult,
  CapacitySummary,
  HealingSuggestion,
  ListAgentFilters,
  RegisterAgentOptions,
  RetryPolicy,
  RetryResult,
  UpdateStatusOptions,
} from './agents/index.js';
// Agents — runtime registry, health, retry, capacity
export {
  // health-monitor functions (T039)
  checkAgentHealth,
  // registry / capacity / retry
  classifyError,
  createRetryPolicy,
  DEFAULT_RETRY_POLICY,
  deregisterAgent,
  detectCrashedAgents,
  detectStaleAgents,
  findLeastLoadedAgent,
  findStaleAgentRows,
  generateAgentId,
  getAgentErrorHistory,
  getAgentInstance,
  getAgentPerformanceHistory,
  getAvailableCapacity,
  getCapacitySummary,
  getHealthReport,
  getSelfHealingSuggestions,
  HEARTBEAT_INTERVAL_MS,
  heartbeat,
  incrementTasksCompleted,
  isOverloaded,
  listAgentInstances,
  markCrashed,
  processAgentLifecycleEvent,
  recordAgentExecution,
  recordFailurePattern,
  recordHeartbeat,
  recoverCrashedAgents,
  registerAgent as registerAgentInstance,
  STALE_THRESHOLD_MS,
  storeHealingStrategy,
  updateAgentStatus,
  updateCapacity,
  withRetry,
} from './agents/index.js';
export type {
  LoadProjectContextResult,
  SubstituteCantAgentBodyResult,
} from './agents/variable-substitution.js';
// T1238 — mustache variable substitution for CANT agent bodies at spawn time
export {
  DefaultVariableResolver,
  defaultResolver as defaultVariableResolver,
  loadProjectContext,
  substituteCantAgentBody,
} from './agents/variable-substitution.js';
// Code engine-ops (ENG-MIG-16 / T1583) — EngineResult wrappers for code analysis operations
export { codeOutline, codeParse, codeSearch, codeUnfold } from './code/engine-ops.js';
// Codebase map (additional)
export { mapCodebase } from './codebase-map/index.js';
// Compliance — system stats (T1571)
export type { ComplianceData } from './compliance/index.js';
// Compliance (additional)
export { getComplianceStats, syncComplianceMetrics } from './compliance/index.js';
// Compliance — protocol types
export { ProtocolType } from './compliance/protocol-enforcement.js';
export type { BuildConfig } from './config/build-config.js';
// Build config
export { BUILD_CONFIG } from './config/build-config.js';
// Config engine-ops (ENG-MIG-15 / T1582 / T1677) — EngineResult wrappers for config operations
export {
  configGet,
  configListPresets,
  configLlmDaemonModel,
  configLlmDaemonProvider,
  configSet,
  configSetPreset,
} from './config/engine-ops.js';
// Tools engine ops — ENG-MIG-8 / T1575
export {
  toolsAdapterActivate,
  toolsAdapterCapabilities,
  toolsAdapterDetect,
  toolsAdapterDispose,
  toolsAdapterHealth,
  toolsAdapterList,
  toolsAdapterShow,
  toolsIssueDiagnostics,
  toolsProviderDetect,
  toolsProviderHooks,
  toolsProviderInject,
  toolsProviderInjectStatus,
  toolsProviderList,
  toolsProviderSupports,
  toolsSkillCatalogInfo,
  toolsSkillCatalogProfiles,
  toolsSkillCatalogProtocols,
  toolsSkillCatalogResources,
  toolsSkillDependencies,
  toolsSkillDispatch,
  toolsSkillDoctorDiagnose,
  toolsSkillFederatedFind,
  toolsSkillFind,
  toolsSkillImportHermes,
  toolsSkillInstall,
  toolsSkillList,
  toolsSkillMigrate,
  toolsSkillPrecedenceResolve,
  toolsSkillPrecedenceShow,
  toolsSkillPruneTelemetry,
  toolsSkillRefresh,
  toolsSkillShow,
  toolsSkillSpawnProviders,
  toolsSkillStats,
  toolsSkillUninstall,
  toolsSkillVerify,
} from './engine/engine-ops.js';
// Init (additional)
export { initCoreSkills, installHandoffRedirectStubs } from './init.js';
export {
  llmAdd,
  llmAuxiliaryStatus,
  llmList,
  llmProfile,
  llmRemove,
  llmSystemsOfUse,
  llmTest,
  llmUse,
  llmWhoami,
  resolveAuxiliaryFallbackChain,
} from './llm/cli-ops.js';
export type {
  CredentialResolveOptions,
  CredentialResult,
  CredentialSource,
} from './llm/credentials.js';
// LLM — credential resolver (T1677: moved from memory/anthropic-key-resolver.ts)
// T9403: `cleoHomeDir` removed — callers MUST use `getCleoHome` from
// `@cleocode/paths` directly so the `CLEO_HOME` env override applies.
export {
  authHeaders,
  clearAnthropicKeyCache,
  OAUTH_STATUS_PROVIDERS,
  resolveCredentials,
  resolveModelCredentials,
  resolveProviderStatus,
  storeAnthropicApiKey,
} from './llm/credentials.js';
export type {
  CredentialsStoreData,
  CredentialsStoreStrategy,
  StoredAuthType,
  StoredCredential,
} from './llm/credentials-store.js';
// LLM — credentials-store + role-resolver + `cleo llm` engine ops (T9257 / T9255 / T9258)
export {
  addCredential,
  credentialsStorePath,
  getCredentialByLabel,
  listCredentials,
  pickCredentialForProvider,
  removeCredential,
} from './llm/credentials-store.js';
// 5-entity provider-experience engine ops (T11700 · epic T11666) — the CORE
// composition layer behind `cleo provider|account|model|profile`. Thin delegates
// to the merged credential-store / providers-table / models_catalog / config
// accessors. NO raw secret EVER leaves these ops (account views are tokenPreview-only).
export {
  type AccountAddParams,
  type AccountListParams,
  type AccountRemoveParams,
  accountAdd,
  accountList,
  accountRemove,
  type ModelQueryParams,
  type ModelShowParams,
  modelQuery,
  modelShow,
  type ProfileCreateParams,
  type ProfileListParams,
  type ProfilePinParams,
  type ProfileUseParams,
  type ProviderConnectParams,
  type ProviderListParams,
  type ProviderShowParams,
  profileCreate,
  profileList,
  profilePin,
  profileUse,
  providerConnect,
  providerList,
  providerShow,
} from './llm/entity-ops.js';
export type { ResolvedLLM } from './llm/role-resolver.js';
export {
  IMPLICIT_FALLBACK_MODEL,
  IMPLICIT_FALLBACK_PROVIDER,
  resolveLLMForRole,
} from './llm/role-resolver.js';
// E9 System-of-Use codec + runtime registry (T11751)
export { formatSystemKey, parseSystemKey, systemKeyKind } from './llm/system-key.js';
export {
  clearRegisteredSystemsOfUse,
  getRegisteredSystemDefault,
  isResolvableSystemDefault,
  listSystemsOfUse,
  registerSystemOfUse,
  registerSystemOfUseDescriptor,
} from './llm/system-of-use-registry.js';
// Memory — auto-extract (additional)
export { extractFromTranscript } from './memory/auto-extract.js';
// Memory — brain embedding (additional)
export { initDefaultProvider } from './memory/brain-embedding.js';
export type {
  CanonicalSentienceEdgeType,
  GetImpactParams,
  GetRelatedParams,
  MaterializeXfkResult,
  SentienceGraphEdge,
  SentienceGraphNode,
  SentienceGraphResponse,
  SentienceNodeType,
} from './memory/brain-page-nodes.js';
// Memory — sentience layer SDK (T945 universal semantic graph)
export {
  checkNexusForeignKeys,
  getContext,
  getImpact,
  getRelated,
  listEdgeTypes,
  materializeXfkEdges,
  queryGraphNodes,
  validateEdgeTypes,
} from './memory/brain-page-nodes.js';
// Memory — brain row types
export type {
  BrainAnchor,
  BrainConsolidationObservationRow,
  BrainDecisionNode,
  BrainEmbeddingSourceRow,
  BrainFtsRow,
  BrainIdCheckRow,
  BrainKnnRow,
  BrainSearchHit,
  BrainTimelineNeighborRow,
} from './memory/brain-row-types.js';
// Memory — auto-populate graph hooks (T537 + T945 Stage A)
export {
  addGraphEdge,
  ensureCommitNode,
  ensureLlmtxtNode,
  ensureMessageNode,
  ensureTaskNode,
  upsertGraphNode,
} from './memory/graph-auto-populate.js';
export {
  autoLinkMemories,
  linkMemoryToCode,
  listCodeLinks,
  queryCodeForMemory,
  queryMemoriesForCode,
} from './memory/graph-memory-bridge.js';
// Memory — LLM extraction gate (additional)
export type {
  ExtractedMemory,
  ExtractFromTranscriptOptions,
  ExtractionReport,
  ExtractionType,
} from './memory/llm-extraction.js';
export { extractFromTranscript as llmExtractFromTranscript } from './memory/llm-extraction.js';
// Memory (additional)
export {
  generateContextAwareContent,
  generateMemoryBridgeContent,
  refreshMemoryBridge,
  writeMemoryBridge,
} from './memory/memory-bridge.js';
export type { SessionMemoryContext } from './memory/session-memory.js';
export {
  buildSummarizationPrompt,
  getSessionMemoryContext,
  ingestStructuredSummary,
  persistSessionMemory,
} from './memory/session-memory.js';
// Nexus Wave 3 — code intelligence EngineResult wrappers
export {
  nexusContractsLinkTasks,
  nexusContractsShow,
  nexusContractsSync,
  nexusTaskSymbols,
} from './nexus/api-contracts.js';
export { nexusClusters } from './nexus/clusters.js';
export { nexusContext } from './nexus/context.js';
export { nexusDiff } from './nexus/diff.js';
// Nexus — discoverRelated (exported as nexusDiscoverRelated to avoid name clash with tasks discoverRelated)
// Nexus — searchAcrossProjects
export {
  discoverRelated as nexusDiscoverRelated,
  searchAcrossProjects as nexusSearchAcrossProjects,
} from './nexus/discover.js';
export { nexusFlows } from './nexus/flows.js';
// Nexus — bridge (code intelligence summary for agents)
export {
  generateNexusBridgeContent,
  // EngineResult wrapper (T1569 Wave 3)
  nexusRefreshBridge,
  refreshNexusBridge,
  writeNexusBridge,
} from './nexus/nexus-bridge.js';
export { nexusProjectsClean } from './nexus/projects-clean.js';
export { nexusProjectsScan } from './nexus/projects-scan.js';
export { nexusQueryCte } from './nexus/query-dsl.js';
// Nexus — readRegistry (exported as nexusReadRegistry to avoid name clash with skills readRegistry)
export { readRegistry as nexusReadRegistry } from './nexus/registry.js';
export { nexusRouteMap, nexusShapeCheck } from './nexus/route-analysis.js';
// Nexus — sigil (peer-card) SDK (T1148 Wave 8)
export type { SigilCard, SigilInput } from './nexus/sigil.js';
export {
  getSigil,
  listSigils,
  // EngineResult wrapper (T1569 Wave 4)
  nexusSigilList,
  upsertSigil,
} from './nexus/sigil.js';
// Nexus — sigil sync (T1386): populate sigils from canonical CANT agents
export type { CanonicalCantFiles, SigilSyncResult } from './nexus/sigil-sync.js';
export {
  // EngineResult wrapper (T1569 Wave 4)
  nexusSigilSync,
  parseSigilFromCant,
  resolveCanonicalCantFiles,
  syncCanonicalSigils,
} from './nexus/sigil-sync.js';
export type {
  ExportUserProfileResult,
  ImportUserProfileResult,
} from './nexus/transfer.js';
// Nexus — transfer + user-profile import/export (T1079)
export {
  executeTransfer,
  exportUserProfile,
  getDefaultUserProfilePath,
  importUserProfile,
  previewTransfer,
} from './nexus/transfer.js';
export type {
  TransferParams,
  TransferResult,
} from './nexus/transfer-types.js';
// Nexus — user-profile CRUD SDK (T1078)
export {
  getUserProfileTrait,
  listUserProfile,
  // EngineResult wrappers (T1569 Wave 4)
  nexusProfileExport,
  nexusProfileGet,
  nexusProfileImport,
  nexusProfileReinforce,
  nexusProfileSupersede,
  nexusProfileUpsert,
  nexusProfileView,
  reinforceTrait,
  resolveTraitProjectId,
  setUserProfileTraitScope,
  supersedeTrait,
  upsertUserProfileTrait,
} from './nexus/user-profile.js';
// Nexus — user-profile hygiene: receipt classifier + reversible repair (T12543)
export {
  classifyReceiptTrait,
  OPERATION_ENVELOPE_RULE,
  pruneReceiptTraits,
  restorePrunedTraits,
  type TraitPruneCandidate,
  type TraitPruneOptions,
  type TraitPruneResult,
  type TraitRestoreResult,
} from './nexus/user-profile-hygiene.js';
export { nexusWiki } from './nexus/wiki-index.js';
// Worktree completion SDK (T9548)
export type {
  CompleteWorktreeForTaskOpts,
  CompleteWorktreeForTaskResult,
  WorktreeCompleteResolveMode,
} from './orchestrate/worktree-complete.js';
export {
  AUTO_WORKTREE_COMPLETE_ENV,
  completeWorktreeForTask,
  integrationDisabledReason,
  isAutoWorktreeCompleteDisabled,
} from './orchestrate/worktree-complete.js';
export type { DependencyAnalysis } from './orchestration/analyze.js';
export { analyzeDependencies as orchestrationAnalyzeDependencies } from './orchestration/analyze.js';
export { getCriticalPath as orchestrationGetCriticalPath } from './orchestration/critical-path.js';
export type { TaskReadiness } from './orchestration/index.js';
// Orchestration — core versions (different signatures from skills versions)
export {
  getNextTask as orchestrationGetNextTask,
  getReadyTasks as orchestrationGetReadyTasks,
} from './orchestration/index.js';
// Paths (additional)
export { getBackupDir, getCleoHome, getConfigPath, getTaskPath } from './paths.js';
// Scaffold — hub data type (T1571)
export type { ScaffoldHubData } from './scaffold.js';
// Scaffold (additional)
export {
  ensureCleoOsHub,
  ensureContributorMcp,
  ensureGlobalTemplates,
  ensureProjectContext,
} from './scaffold.js';
// Worktree dispatch — SDK-first wrapper for orchestrate.spawn (T1140 / ADR-055)
export {
  listProjectWorktrees,
  pruneWorktreesForProject,
  spawnWorktree,
  teardownWorktree,
  warmupWorktreeBackend,
} from './sentient/worktree-dispatch.js';
// Sequence (additional)
export { checkSequence, showSequence } from './sequence/index.js';
// Sessions — grading
export { gradeSession, readGrades } from './sessions/session-grade.js';
// Skills — precedence
export {
  determineInstallationTargets,
  getSkillsMapWithPrecedence,
  resolveSkillPathsForProvider,
} from './skills/precedence-integration.js';
// Spawn
export { initializeDefaultAdapters, spawnRegistry } from './spawn/adapter-registry.js';
// Branch integration (T10862: split out of the branch-lock engine)
export {
  completeAgentWorktreeIntegration,
  completeAgentWorktreeViaMerge,
  getDefaultBranch,
} from './spawn/branch-integration.js';
// Branch-lock engine (T1118, T1462, T1587, T1601, T1624)
export type { PruneWorktreeResult } from './spawn/branch-lock.js';
export {
  applyFsHarden,
  buildAgentEnv,
  buildWorktreeSpawnResult,
  createAgentWorktree,
  detectFsHardenCapabilities,
  ensureGitShimDir,
  pruneOrphanedWorktrees,
  pruneWorktree,
  removeFsHarden,
  resolveAgentWorktreeRoot,
} from './spawn/branch-lock.js';
// Nexus DB paths — graph (project scope, ADR-090 T11648) + registry (global) —
// plus native handle for Tier-2 ingesters (T1008).
export {
  getNexusDb,
  getNexusDbPath,
  getNexusNativeDb,
  getNexusRegistryDbPath,
} from './store/nexus-sqlite.js';
// System — backup (different from store/backup.ts)
export { createBackup as systemCreateBackup } from './system/backup.js';
export type { DoctorReport, FixResult } from './system/health.js';
// System — doctor
export { coreDoctorReport, runDoctorFixes } from './system/health.js';
export { listLabels, showLabelTasks } from './tasks/labels.js';
// Tasks — plan, labels, suggests
export { coreTaskPlan } from './tasks/plan.js';
export { suggestRelated } from './tasks/relates.js';
// Verification gates — enums/classes
export { GateStatus, VerificationGate } from './validation/operation-verification-gates.js';
// Worktree lifecycle — audit log + prune + force-unlock (T9547 / T9515)
export {
  appendWorktreeAuditEntry,
  resolveWorktreeAuditActor,
  WORKTREE_LIFECYCLE_AUDIT_FILE,
} from './worktree/audit.js';
// Worktree effective HEAD — branch-aware ref resolution for evidence validation (T9600 / T-WT-1)
export { getEffectiveHead } from './worktree/effective-head.js';
export { forceUnlockWorktree } from './worktree/force-unlock.js';
// Worktree process-use probe — a cwd or open file keeps a worktree (T14627)
export { worktreeProcessUse } from './worktree/in-use-probe.js';
// Worktree listing — structured enumeration with status classification (T9546 / T9515)
export { listWorktrees } from './worktree/list.js';
/**
 * Merged-work cleanup (T14142, T14803). Loaded on first call: a static re-export
 * would add the sweep's modules to every CLI command's startup graph.
 */
export async function cleanupMergedWork(
  ...args: Parameters<typeof import('./worktree/merged-cleanup.js').cleanupMergedWork>
): ReturnType<typeof import('./worktree/merged-cleanup.js').cleanupMergedWork> {
  const { cleanupMergedWork: run } = await import('./worktree/merged-cleanup.js');
  return run(...args);
}
// Preserve stray worker reports as task attachments (T14694)
export { preserveWorkerReports } from './worktree/preserve-reports.js';
export { pruneOrphanedWorktreesByStatus } from './worktree/prune.js';
export type {
  PublishTaskBranchOpts,
  PublishTaskBranchResult,
} from './worktree/publish.js';
export { PublishError, publishTaskBranch, publishTaskBranchOp } from './worktree/publish.js';
export type { SentinelWorktreeEntry, SentinelWorktreeSource } from './worktree/sentinel-index.js';
// Worktree sentinel index — in-project worktrees.json tracking (T9804 / D009)
export {
  readSentinelIndex,
  resolveWorktreeIndexPath,
  upsertSentinelEntry,
  WORKTREE_SENTINEL_INDEX_PATH,
  writeSentinelIndex,
} from './worktree/sentinel-index.js';
// Worktree adopt — Claude Code Agent isolation:worktree bridge (T9804 / T9800)
export { adoptWorktree } from './worktree/worktree-adopt.js';

// ---------------------------------------------------------------------------
// Test helpers (used by cleo test files)
// ---------------------------------------------------------------------------

// GC cleanup utilities — exposed for cleo gc worktrees and cleo gc temp (T9043)
export {
  CLEO_TEMP_PREFIXES,
  DEFAULT_TEMP_MAX_AGE_MS,
  listOrphanTempDirs,
  listOrphanWorktrees,
  pruneOrphanTempDirs,
  pruneOrphanWorktrees,
} from './gc/cleanup.js';
// T15068 — scratch API: every CLEO temp dir, with owner, purpose and expiry.
export {
  type AllocateScratchOptions,
  allocateScratch,
  DEFAULT_SCRATCH_TTL_MS,
  releaseScratch,
  SCRATCH_ORPHAN_GRACE_MS,
  type ScratchRecord,
  type ScratchRemovalReason,
  type SweepScratchOptions,
  type SweepScratchResult,
  sweepScratch,
} from './paths.js';
// T11568 — coordinated CLI teardown: terminates the brain-writer worker thread
// + log file + DB handles so short-lived commands exit rc:0 instead
// of hanging on a live MessagePort.
export { settleBeforeExit, shutdownCliRuntime } from './shutdown.js';
export {
  activeHandleSummary,
  armExitBackstop,
  EXIT_BACKSTOP_MS,
  STEP_DEADLINE_MS,
  type StepOutcome,
  withDeadline,
} from './shutdown-deadline.js';
// T13164 — the CLI tracks its best-effort hook dispatches so teardown, or the
// settle before an error exit, waits for them.
export { trackBackgroundOp } from './store/background-ops.js';
// Store — project detection (used by cleo init tests)
export { detectProjectType } from './store/project-detect.js';
export { closeAllDatabases, closeDb, resetDbState } from './store/sqlite.js';
export { createSqliteDataAccessor } from './store/sqlite-data-accessor.js';
// T1434 — Typed sqlite query helpers exported for dispatch consumers that
// need to centralize the `as unknown as T[]` cast across node:sqlite calls.
export { typedAll, typedGet } from './store/typed-query.js';
// Validation — doctor checks (used by cleo init tests and doctor CLI)
export {
  auditOrphanTempDirs,
  auditOrphanWorktrees,
  checkRootGitignore,
} from './validation/doctor/checks.js';

// ---------------------------------------------------------------------------
// T310 startup sequence exports (required by cli/index.ts T360 wire-up)
// ---------------------------------------------------------------------------

// Conduit DB lifecycle — ensureConduitDb is called at every CLI startup (step 3)
// ProjectAgentRef lives in @cleocode/contracts; conduit-sqlite.ts only imports it.
// We re-export from the canonical source here to keep the internal barrel stable.
export type { ProjectAgentRef } from '@cleocode/contracts';
export {
  CONDUIT_DB_FILENAME,
  CONDUIT_SCHEMA_VERSION,
  checkConduitDbHealth,
  closeConduitDb,
  ensureConduitDb,
  getConduitDbPath,
  getConduitNativeDb,
} from './store/conduit-sqlite.js';

// Global-salt lifecycle — validateGlobalSalt and getGlobalSalt used at startup (step 5)
export {
  GLOBAL_SALT_FILENAME,
  GLOBAL_SALT_SIZE,
  getGlobalSalt,
  getGlobalSaltPath,
  validateGlobalSalt,
} from './store/global-salt.js';

// ---------------------------------------------------------------------------
// Agent Registry + Conduit (T170 Unification)
// ---------------------------------------------------------------------------

export { ConduitClient } from './conduit/conduit-client.js';
export { createConduit } from './conduit/factory.js';
export { HttpTransport } from './conduit/http-transport.js';
export {
  decryptGlobal,
  decryptProjectSecret,
  encryptGlobal,
  encryptProjectSecret,
  getMachineKeyPath,
} from './crypto/credentials.js';
// T11917 (M5/AC3) — config-as-domain handler. Re-exported from the internal
// barrel so the CLI admin DomainHandler (which imports from
// @cleocode/core/internal) can delegate config.{get,list,validate,unset} to the
// ConfigManifest cascade resolver.
export {
  ConfigDomainHandler,
  type ConfigGetResult,
  type ConfigListResult,
  type ConfigUnsetResult,
  type ConfigValidateResult,
  configDomainHandler,
} from './dispatch/config-domain-handler.js';
export { getOutputContract, OUTPUT_CONTRACTS } from './dispatch/contracts/output-contracts.js';
// T11692 (DHQ-057) — SDK describeOperation + OUTPUT contract accessor.
// Re-exported from the internal barrel so the CLI dispatch adapter
// (dispatchFromCli, which already imports from @cleocode/core/internal) can
// resolve the I/O descriptor for the `--describe` short-circuit.
export {
  describeOperation,
  type OperationDescriptor,
} from './dispatch/describe-operation.js';
// T9915 (Saga T9855 / E7.2) — SSoT input validator over OperationInputContract
// Re-exported explicitly so CLI transport adapter (T9916) can resolve from
// the internal barrel without traversing the public re-export chain.
export { validateOperationInput } from './dispatch/validation.js';
// Brain health dashboard (T1908 / BBTT-W2-4)
export {
  type BrainHealthDashboard,
  computeBrainHealthDashboard,
  type HealthFlag,
  type HealthFlagStatus,
} from './memory/brain-health-dashboard.js';
// Self-improvement probe op (T11988) — exposes the patchable probe helper for
// the seeded-code-regression scenario (selfimprove.probe query).
export { buildProbePayload } from './selfimprove/probe-helper.js';
export type {
  ReplayDispatch,
  ReplayDispatchOp,
  ReplayEnvelope,
} from './selfimprove/replay.js';
// ---------------------------------------------------------------------------
// Self-improvement loop engine (T11889 · T11889-D)
// ---------------------------------------------------------------------------
// `runSelfImprove` is the CORE engine the thin `cleo selfimprove run` CLI verb
// delegates to (Gate-6 — engine in core, handler thin). The cleo dispatch
// handler supplies the concrete `ReplayDispatch` port (dependency inversion;
// `core` never imports the cleo-resident dispatcher — P5 spec §B.0.1).
export type {
  RunOutcome,
  RunSelfImproveOptions,
  SelfImproveResult,
} from './selfimprove/run-loop.js';
export { runSelfImprove } from './selfimprove/run-loop.js';
// assertBriefingContract — BriefingFieldContract assertion (T1905 / BBTT-W1-3)
export { assertBriefingContract } from './sessions/briefing.js';
export type {
  BuildDoctorReportOptions,
  ReconcileDoctorOptions,
  ReconcileDoctorResult,
} from './store/agent-doctor.js';
export { buildDoctorReport, reconcileDoctor } from './store/agent-doctor.js';
export type {
  InstallAgentFromCantInput,
  InstallAgentFromCantResult,
} from './store/agent-install.js';
export { installAgentFromCant } from './store/agent-install.js';
export {
  AgentRegistryAccessor,
  attachAgentToProject,
  createProjectAgent,
  detachAgentFromProject,
  getProjectAgentRef,
  listAgentsForProject,
  lookupAgent,
} from './store/agent-registry-accessor.js';
export type { ResolveAgentOptions } from './store/agent-resolver.js';
export {
  AGENT_TIER_UNIVERSAL,
  AGENT_UNIVERSAL_BASE_ID,
  AgentNotFoundError,
  DEPRECATED_ALIASES,
  getAgentSkills,
  resolveAgent,
  resolveAgentsBatch,
} from './store/agent-resolver.js';
// assertTestEnv — test-DB isolation guard (T1906 / BBTT-W3-4)
// getTaskAccessor — canonical task DataAccessor factory (T10508 — surface
// `getAcRows` to dispatch-layer `tasks.show` handler).
export { assertTestEnv, getTaskAccessor } from './store/data-accessor.js';
