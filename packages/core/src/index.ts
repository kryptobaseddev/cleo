/**
 * @cleocode/core — CLEO core business logic kernel.
 *
 * This is the standalone package consumers install for programmatic
 * task management, sessions, memory, orchestration, and lifecycle.
 *
 * Import patterns:
 *   // Pattern 1: Facade (recommended)
 *   import { Cleo } from '@cleocode/core';
 *   const cleo = await Cleo.init('./project');
 *
 *   // Pattern 2: Namespace access
 *   import { tasks, sessions, memory } from '@cleocode/core';
 *
 *   // Pattern 3: Direct function imports (tree-shakeable)
 *   import { addTask, startSession, observeBrain } from '@cleocode/core';
 *
 * @package @cleocode/core
 */

import './lib/suppress-sqlite-warning.js';

// ---------------------------------------------------------------------------
// Re-export ALL contracts types (consumers get types from @cleocode/core)
// ---------------------------------------------------------------------------

export * from '@cleocode/contracts';

// ---------------------------------------------------------------------------
// Submodule namespace re-exports
// ---------------------------------------------------------------------------

export * as adapters from './adapters/index.js';
export * as admin from './admin/index.js';
export * as adrs from './adrs/index.js';
export * as agents from './agents/index.js';
export * as caamp from './caamp/index.js';
export * as changesets from './changesets/index.js';
// T11956 — local CI-gate runners (cleo check pr). Namespaced `checkGates` to
// avoid colliding with the `check` validation-module alias below (line ~120).
export * as checkGates from './check/index.js';
export * as code from './code/index.js';
export * as codebaseMap from './codebase-map/index.js';
export * as compliance from './compliance/index.js';
export * as conduit from './conduit/index.js';
export * as context from './context/index.js';
export * as gc from './gc/index.js';
// SG-AUTOPILOT — `cleo go` driver (T11494 · Saga T11492).
export * as go from './go/index.js';
// CLEO-native goal system (T11290 · Saga T11283 · SG-COGNITIVE-SUBSTRATE).
export * as goal from './goal/index.js';
export * as harness from './harness/index.js';
export * as coreHooks from './hooks/index.js';
export * as identity from './identity/index.js';
export * as inject from './inject/index.js';
export * as intelligence from './intelligence/index.js';
export * as issue from './issue/index.js';
export * as lib from './lib/index.js';
export * as lifecycle from './lifecycle/index.js';
export * as llm from './llm/index.js';
// (removed: former coreMcp export — Phase 2 production readiness)
export * as memory from './memory/index.js';
export * as metrics from './metrics/index.js';
export * as migration from './migration/index.js';
export * as nexus from './nexus/index.js';
export * as observability from './observability/index.js';
export * as orchestration from './orchestration/index.js';
export * as otel from './otel/index.js';
export * as phases from './phases/index.js';
export * as pipeline from './pipeline/index.js';
/**
 * Canonical dispatch-domain alias for the `playbooks` module (ADR-057 D5 · T1470).
 * Consumers can do: `import { playbook } from '@cleocode/core'`.
 * DO NOT REMOVE — complements (does not replace) the `playbooks` export below.
 */
export * as playbook from './playbooks/index.js';
export * as playbooks from './playbooks/index.js';
// T1937: direct top-level exports for the tier-aware playbook resolver so the
// CLI dispatch handler can import them as `from '@cleocode/core'`.
export {
  listPlaybooks,
  PlaybookNotFoundError,
  type PlaybookTier,
  type ResolvedPlaybook,
  type ResolvePlaybookOptions,
  resolvePlaybook,
} from './playbooks/playbook-resolver.js';
export * as reconciliation from './reconciliation/index.js';
export * as release from './release/index.js';
export * as remote from './remote/index.js';
export * as research from './research/index.js';
export * as roadmap from './roadmap/index.js';
export * as routing from './routing/index.js';
export * as sagas from './sagas/index.js';
export * as security from './security/index.js';
export * as sentient from './sentient/index.js';
export * as sequence from './sequence/index.js';
/**
 * Canonical dispatch-domain alias for the `sessions` module (ADR-057 D5 · T1470).
 * Consumers can do: `import { session } from '@cleocode/core'`.
 * DO NOT REMOVE — complements (does not replace) the `sessions` export below.
 */
export * as session from './sessions/index.js';
export * as sessions from './sessions/index.js';
// signaldock/ removed — use conduit/ instead (T170 unification)
export * as skills from './skills/index.js';
export * as snapshot from './snapshot/index.js';
export * as spawn from './spawn/index.js';
export * as stats from './stats/index.js';
export * as sticky from './sticky/index.js';
export * as system from './system/index.js';
export * as taskWork from './task-work/index.js';
export * as tasks from './tasks/index.js';
export * as telemetry from './telemetry/index.js';
export * as templates from './templates/index.js';
export * as ui from './ui/index.js';
/**
 * Canonical dispatch-domain alias for the `validation` module (ADR-057 D5 · T1470).
 * Consumers can do: `import { check } from '@cleocode/core'`.
 * DO NOT REMOVE — complements (does not replace) the `validation` export below.
 */
export * as check from './validation/index.js';
export * as validation from './validation/index.js';
export * as workGraph from './workgraph/index.js';

// ---------------------------------------------------------------------------
// Canonical Zod enum schemas (flat re-exports for Pattern 3 imports)
// ---------------------------------------------------------------------------

export {
  // Governance enums
  adrStatusSchema,
  // Agent enums
  agentInstanceStatusSchema,
  agentTypeSchema,
  brainConfidenceLevelSchema,
  brainDecisionTypeSchema,
  brainEdgeTypeSchema,
  brainImpactLevelSchema,
  brainLinkTypeSchema,
  brainMemoryTypeSchema,
  brainNodeTypeSchema,
  brainObservationSourceTypeSchema,
  // Brain enums
  brainObservationTypeSchema,
  brainOutcomeTypeSchema,
  brainPatternTypeSchema,
  brainStickyColorSchema,
  brainStickyPrioritySchema,
  brainStickyStatusSchema,
  externalLinkTypeSchema,
  gateStatusSchema,
  insertAgentErrorLogSchema,
  // Agent insert/select schemas
  insertAgentInstanceSchema,
  insertExternalTaskLinkSchema,
  insertPipelineManifestSchema,
  insertReleaseSchema,
  insertSessionSchema,
  // Insert/select schemas
  insertTaskSchema,
  lifecycleEvidenceTypeSchema,
  lifecycleGateResultSchema,
  // Lifecycle enums
  lifecyclePipelineStatusSchema,
  lifecycleStageNameSchema,
  lifecycleStageStatusSchema,
  lifecycleTransitionTypeSchema,
  manifestStatusSchema,
  selectAgentErrorLogSchema,
  selectAgentInstanceSchema,
  selectExternalTaskLinkSchema,
  selectPipelineManifestSchema,
  selectReleaseSchema,
  selectSessionSchema,
  selectTaskSchema,
  // Session enums
  sessionStatusSchema,
  syncDirectionSchema,
  taskPrioritySchema,
  // Relation / link enums
  taskRelationTypeSchema,
  taskSizeSchema,
  // Task enums
  taskStatusSchema,
  taskTypeSchema,
  tokenUsageConfidenceSchema,
  // Token usage enums
  tokenUsageMethodSchema,
  tokenUsageTransportSchema,
} from './store/validation-schemas.js';

// ---------------------------------------------------------------------------
// Store layer (bundled inside core)
// ---------------------------------------------------------------------------

// Doctor — adopt-orphans helper (T9744 — flat re-exports for cleo CLI dispatch)
export type {
  AdoptedSkillRowData,
  DoctorAdoptCliAdapters,
  DoctorAdoptOptions,
  DoctorAdoptOrphanRecord,
  DoctorAdoptResult,
} from './skills/doctor-adopt.js';
export { runDoctorAdopt } from './skills/doctor-adopt.js';
// Doctor — bridge helper (T9744 — flat re-exports for cleo CLI dispatch)
export {
  AgentsSkillsRealDirError,
  type DoctorBridgeOptions,
  type DoctorBridgeResult,
  runDoctorBridge,
} from './skills/doctor-bridge.js';
// T12678: bundled-skill prune (quarantine) + restore for `cleo skills doctor prune|restore`.
// T12699: `restore --unkeep` hands a kept skill back to CLEO.
export type { BundledSkillPruneReceipt, UnkeepResult } from './skills/prune-bundled.js';
export {
  restoreBundledSkillQuarantine,
  runBundledSkillPrune,
  unkeepBundledSkill,
} from './skills/prune-bundled.js';
export {
  createDataAccessor,
  // @deprecated — use getTaskAccessor (T9054). Retained for one minor version.
  getAccessor,
  getTaskAccessor,
} from './store/data-accessor.js';
// Snapshot opener — readonly + no-migration DB opens that route through the
// chokepoint API instead of bare DatabaseSync calls (T9685-B3, ADR-068).
export {
  type CleoDbSnapshotHandle,
  type CleoDbSnapshotOptions,
  openCleoDbSnapshot,
} from './store/open-cleo-db.js';
// Universal service-vault — store-level CRUD + policy-before-decrypt egress (T11937, epic T11765).
export type {
  AgentServiceGrantRow,
  NewAgentServiceGrantRow,
  NewServiceConfigRow,
  NewServiceConnectionRow,
  ServiceConfigRow,
  ServiceConnectionRow,
  ServiceConnectionStatus,
} from './store/schema/cleo-global/services.js';
// Skills DB chokepoint helpers — exposed for cleo dispatch (T9657 adopt-orphans wiring)
export type { NewSkillRow, SkillRow, SkillSourceType } from './store/schema/skills-schema.js';
export {
  type ConnectServiceParams,
  connectService,
  type DecryptedConnection,
  type DeleteConnectionResult,
  deleteConnectionCascade,
  getConnection,
  grantAgentAccess,
  listConnections,
  loadDecryptedTokenBlob,
  openServiceVaultAtPath,
  type ResolveServiceParams,
  resolveSealedConnection,
  revokeConnection,
  type ServiceConnectionView,
  type ServiceTokenBlob,
  type ServiceVaultDeps,
  updateConnectionTokens,
} from './store/service-connections-accessor.js';
export {
  matchServiceHost,
  matchServiceUrl,
  type ServiceHostMatch,
} from './store/service-host-matcher.js';
export {
  type InjectedRequest,
  type InjectionDiagnostic,
  type InjectionResult,
  type InjectServiceCredentialsParams,
  injectionRulesForStrategy,
  injectServiceCredentials,
  type OutboundRequest,
} from './store/service-injection.js';
export {
  type BuildAuthUrlOptions,
  type BuildAuthUrlResult,
  buildAuthUrl,
  type ExchangeCodeOptions,
  type ExchangeCodeResult,
  exchangeCode,
  type FetchLike,
  type RefreshAccessTokenOptions,
  type RefreshClientCredentials,
  type RefreshVariantSecrets,
  refreshAccessToken,
  resolveProviderDef,
  type SelfHealOptions,
  type SelfHealResult,
  type ServiceOAuthDeps,
  selfHealConnection,
} from './store/service-oauth.js';
export {
  evaluateServiceAccess,
  parseSessionPolicy,
  type ServiceGrant,
  type SessionPolicy,
  type SessionRateLimit,
  type TrustDecision,
  type TrustDenyReason,
  type TrustEvalContext,
} from './store/service-trust-gate.js';
export {
  getSkillRow,
  listSkillsBySource,
  openSkillsDb,
  upsertSkillRow,
} from './store/skills-db.js';
// Canonical pragma application — exposed for cross-package consumers (brain, studio, cleo)
// that cannot access @cleocode/core/internal (T9045).
export {
  applyPerfPragmas,
  type PerfPragmaOptions,
} from './store/sqlite-pragmas.js';

// ---------------------------------------------------------------------------
// Top-level utility exports (widely used, unique names)
// ---------------------------------------------------------------------------

// Audit
export { appendContractViolation, CONTRACT_VIOLATIONS_FILE, queryAudit } from './audit.js';
export { pruneAuditLog } from './audit-prune.js';
// Config
export {
  type ApplyPresetResult,
  applyStrictnessPreset,
  getConfigValue,
  getRawConfig,
  getRawConfigValue,
  listStrictnessPresets,
  loadConfig,
  type PresetDefinition,
  parseConfigValue,
  STRICTNESS_PRESETS,
  type StrictnessPreset,
  setConfigValue,
} from './config.js';
// Constants
export { CORE_PROTECTED_FILES } from './constants.js';
// Discovery (Phase 5)
export {
  type ClassificationSignal,
  classifyProject,
  type ProjectClassification,
} from './discovery.js';
// Engine result type + canonical constructors (used by dispatch layer)
export type {
  EngineErrorPayload,
  EngineFailure,
  EngineResult,
  EngineSuccess,
} from './engine-result.js';
export { EngineResultError, engineError, engineSuccess, unwrap } from './engine-result.js';
export type { ErrorDefinition } from './error-catalog.js';
// Error catalog (RFC 9457)
export {
  ERROR_CATALOG,
  getAllErrorDefinitions,
  getErrorDefinition,
  getErrorDefinitionByLafsCode,
} from './error-catalog.js';
// Error registry
export {
  getCleoErrorRegistry,
  getRegistryEntry,
  getRegistryEntryByLafsCode,
  isCleoRegisteredCode,
} from './error-registry.js';
export type { ProblemDetails } from './errors.js';
// Errors
export { CleoError } from './errors.js';
// Identity (T947 · T15383) — per-agent signing identities, broker & audit verification
export {
  type AgentIdentity,
  type AuditSignature,
  areDistinctSigningIdentities,
  attributeSignatureWithRegistry,
  type CleoIdentityFile,
  canonicalSessionSigningPayload,
  createPublicIdentityLookup,
  createSigningBroker,
  defaultSigningBrokerSocketPath,
  detectOsKeychainSupport,
  getCleoIdentity,
  getCleoIdentityPath,
  getInProcessSigningBroker,
  isParentNewerThanChild,
  KeychainPersistenceUnsupportedError,
  KeyFilePermissionError,
  type KeyFilePermissionErrorCode,
  type KeyPermissionCheckResult,
  type KeyPermissionOptions,
  type LinuxPeerResolutionOptions,
  type LoadCleoIdentityOptions,
  MemorySigningKeyStore,
  mergeSanitizedChildSigningEnv,
  OsKeychainKeyStore,
  type OsKeychainStoreOptions,
  type ProcessTreeReader,
  REQUIRED_KEY_DIR_MODE,
  REQUIRED_KEY_FILE_MODE,
  type RegisteredSpawnSigningRoot,
  type RegisterSpawnSigningRootInput,
  readCleoIdentity,
  readLinuxProcessNodeFromProc,
  readProcessNodeInfo,
  readProcessStartTimeForBroker,
  readVerifiedKeyFile,
  readVerifiedKeyFileSync,
  registerSpawnSigningRoot,
  resetResolvedBrokerClients,
  resolveBrokerClientFromEnv,
  resolveLinuxPeerCredentialsFromProc,
  resolveSocketPeerCredentials,
  runDetachedSigningBrokerMain,
  SigningBroker,
  SigningBrokerClient,
  type SigningBrokerClientOptions,
  SigningBrokerError,
  type SigningBrokerOptions,
  type SigningBrokerServerHandle,
  type SigningBrokerServerOptions,
  type SigningKeyStore,
  type SignPayloadOptions,
  type SocketPeerCredentialsResolver,
  type StartSigningBrokerServerOptions,
  sanitizeChildSigningEnv,
  setInProcessSigningBroker,
  signAuditLine,
  signPayloadForBoundSession,
  spawnDetachedSigningBroker,
  startSigningBrokerServer,
  verifyAuditLine,
  verifyKeyFilePermissions,
  verifyKeyFilePermissionsSync,
  verifySessionSignatureEnvelope,
} from './identity/index.js';
// Init — workflow scaffolder (T9531)
export type {
  ResolvedToolPlaceholders,
  ScaffoldReleaseConfig,
  ScaffoldWorkflowOutcome,
  ScaffoldWorkflowsOptions,
  ScaffoldWorkflowsResult,
  WorkflowName,
} from './init/scaffold-workflows.js';
export {
  getGitHookTemplatesDir,
  getWorkflowTemplatesDir,
  listAvailableWorkflowTemplates,
  scaffoldWorkflows,
} from './init/scaffold-workflows.js';
export type { InitOptions, InitResult } from './init.js';
// Init
export {
  ensureInitialized,
  getVersion,
  INIT_ERROR_CODES,
  initErrorCodeName,
  initProject,
  resolveInitTarget,
} from './init.js';
// JSON Schema validation
export { checkSchema, validateAgainstSchema } from './json-schema-validator.js';
export type { LoggerConfig } from './logger.js';
// Logger
export {
  closeLogger,
  getLogDir,
  getLogger,
  initLogger,
  isLoggerQuiet,
  setLoggerQuiet,
} from './logger.js';
export type { FormatOptions } from './output.js';
// Output formatting (LAFS envelope)
export { drainWarnings, formatError, formatOutput, formatSuccess, pushWarning } from './output.js';
// Pagination
export { createPage, paginate } from './pagination.js';
// Paths
export {
  assertProjectInitialized,
  detectStrayCleoDb,
  getCanonicalTemplatesTildePath,
  getCleoCacheDir,
  getCleoCantWorkflowsDir,
  getCleoConfigDir,
  getCleoDir,
  getCleoDirAbsolute,
  getCleoGlobalAgentsDir,
  getCleoGlobalJustfilePath,
  getCleoGlobalRecipesDir,
  getCleoHome,
  getCleoLogDir,
  getCleoPiExtensionsDir,
  getCleoTempDir,
  getCleoTemplatesTildePath,
  getConfigPath,
  getGlobalConfigPath,
  getProjectRoot,
  isProjectInitialized,
  resolveCanonicalCleoDir,
  resolveOrCwd,
  resolveProjectByCwd,
  resolveProjectPath,
  resolveWorktreeFilePath,
  resolveWorktreeRouting,
  runWithWorktreeScopeFromEnv,
  validateProjectRoot,
  type WorktreeRouting,
} from './paths.js';
export type { Platform, SystemInfo } from './platform.js';
// Platform
export {
  detectPlatform,
  getIsoTimestamp,
  getSystemInfo,
  MINIMUM_NODE_MAJOR,
  PLATFORM,
  sha256,
} from './platform.js';
export type { ProjectInfo } from './project-info.js';
// Project info
export {
  getProjectDisplayName,
  getProjectInfo,
  getProjectInfoSync,
  updateProjectName,
} from './project-info.js';
export type {
  MoveProjectResult,
  RelocateProjectOptions,
  RenameProjectResult,
  ReregisterProjectResult,
} from './project-lifecycle.js';
export * as projectLifecycle from './project-lifecycle.js';
// Project lifecycle (T10295)
export {
  moveProject,
  renameProject,
  reregisterProject,
  rerootProject,
} from './project-lifecycle.js';
// Relocation tombstone (T12558)
export {
  PROJECT_TOMBSTONE_FILE,
  readValidProjectTombstone,
  setProjectMovedRefusal,
} from './project-tombstone.js';
// Scaffold
export {
  ensureCleoOsHub,
  ensureCleoStructure,
  ensureGlobalHome,
  ensureGlobalScaffold,
  ensureSqliteDb,
  fileExists,
  getCleoVersion,
  getPackageRoot,
  type MigrateWorktreeIncludeResult,
  migrateWorktreeIncludeFile,
} from './scaffold.js';

// ---------------------------------------------------------------------------
// Flat function re-exports for direct imports (Pattern 3)
// ---------------------------------------------------------------------------

// Adapter manager
export { AdapterManager } from './adapters/index.js';
// Agents public API (T9615 — CORE-first promotion): flat direct exports
// registerAgent is already flat-exported via the existing direct exports below;
// the new exports here add the higher-level wrappers: listAgents, getAgent,
// removeAgent, rotateAgentKey.
export type {
  ListAgentsOptions,
  ListAgentsResult,
  RotateAgentKeyResult,
} from './agents/public-api.js';
export {
  getAgent,
  listAgents,
  removeAgent,
  rotateAgentKey,
} from './agents/public-api.js';
export type { BootstrapContext, BootstrapOptions } from './bootstrap.js';
// Bootstrap — used by postinstall and self-update
export { bootstrapGlobalCleo } from './bootstrap.js';
export type {
  AdminAPI,
  AgentsAPI,
  CleoInitOptions,
  IntelligenceAPI,
  LifecycleAPI,
  MemoryAPI,
  NexusAPI,
  OrchestrationAPI,
  ReleaseAPI,
  SessionsAPI,
  StickyAPI,
  SyncAPI,
  TasksAPI,
} from './cleo.js';
// Cleo facade class
export { Cleo } from './cleo.js';
// Git hooks (T1588) — project-agnostic POSIX commit-msg + pre-push T-ID enforcement
export {
  CLEO_HOOK_NAMES,
  CLEO_HOOK_SENTINEL,
  type CleoHookName,
  type InstallCleoHooksOptions,
  type InstallCleoHooksResult,
  installCleoHooks,
  isCleoManagedHook,
  resolveGitDir,
  resolveHooksDir,
} from './git/hooks-install.js';
// T9621 — HookMatrixResult promoted to public API for doctor.ts CORE-first migration
export type { HookMatrixResult } from './hooks/engine-ops.js';
// Hooks
export { HookRegistry, hooks } from './hooks/registry.js';
// Lifecycle
export {
  computeTaskRollup,
  computeTaskRollups,
  type RollupExecStatus,
  type TaskRollup,
} from './lifecycle/rollup.js';
export type {
  PopulateEmbeddingsOptions,
  PopulateEmbeddingsResult,
} from './memory/brain-retrieval.js';
// Memory
export {
  buildRetrievalBundle,
  fetchBrainEntries,
  observeBrain,
  populateEmbeddings,
  searchBrainCompact,
  timelineBrain,
} from './memory/brain-retrieval.js';
export { searchBrain } from './memory/brain-search.js';
// Memory public API (T9615 — CORE-first promotion): flat direct exports
// Note: MemoryQualityReport and getMemoryQualityReport are already exported
// from the main barrel via the existing memory domain namespace.
export type {
  BrainObservation,
  DecisionRecord,
  FindMemoryEntriesOptions,
  FindMemoryEntriesResult,
  GetDecisionsOptions,
  GetLearningsOptions,
  GetMemoryGraphOptions,
  GetObservationsOptions,
  GetObservationsResult,
  GetPatternsOptions,
  GetPendingVerifyOptions,
  LearningRecord,
  MemoryGraphStats,
  MemorySearchHit,
  PatternRecord,
  PendingVerifyEntry,
  PendingVerifyResult,
  TableTierCounts,
  TierStatsResult,
  UpcomingPromotion,
} from './memory/public-api.js';
export {
  findMemoryEntries,
  getDecisions,
  getLearnings,
  getMemoryGraph,
  getObservations,
  getPatterns,
  getPendingVerify,
  getTierStats,
} from './memory/public-api.js';
export type {
  DecisionQualityInput,
  LearningQualityInput,
  ObservationQualityInput,
  PatternQualityInput,
} from './memory/quality-scoring.js';
// Quality scoring (T531) — exported for backfill (T530) and future hooks
export {
  computeDecisionQuality,
  computeLearningQuality,
  computeObservationQuality,
  computePatternQuality,
  QUALITY_SCORE_THRESHOLD,
} from './memory/quality-scoring.js';
// Migration (flat re-exports for backward compatibility)
export {
  compareSemver,
  detectVersion,
  getMigrationStatus,
  runAllMigrations,
  runMigration,
} from './migration/index.js';
// MVI progressive disclosure helpers
export type { NextDirectives } from './mvi-helpers.js';
export {
  memoryFindHitNext,
  sessionListItemNext,
  sessionStartNext,
  taskListItemNext,
  taskShowNext,
} from './mvi-helpers.js';
// Reconciliation
export { reconcile } from './reconciliation/index.js';
// Render — shared --human formatting primitives (T10129)
export * from './render/index.js';
export type {
  BootstrapDaemonOptions,
  StudioStatus,
  StudioSupervisorOptions,
} from './sentient/daemon.js';
export { StudioSupervisor } from './sentient/daemon.js';
// Daemon control API (T1683) — SDK-level programmatic daemon management.
// Equivalent to every `cleo daemon <subcommand>` without the CLI.
export type {
  DaemonInstallResult,
  DaemonStatus,
  InstallDaemonOptions,
} from './sentient/daemon-api.js';
export {
  getDaemonStatus,
  installDaemon,
  startDaemon,
  stopDaemon,
  uninstallDaemon,
  updateDaemon,
} from './sentient/daemon-api.js';
export type { DriftReport } from './sessions/index.js';
// Sessions
export {
  detectSessionDrift,
  endSession,
  listSessions,
  resumeSession,
  sessionStatus,
  startSession,
} from './sessions/index.js';
export type {
  RestoreOptions,
  SerializeOptions,
  SessionSnapshot,
  SnapshotDecision,
  SnapshotObservation,
  SnapshotTaskContext,
} from './sessions/snapshot.js';
// Session snapshots (Phase 3: persistence)
export { restoreSession, serializeSession } from './sessions/snapshot.js';
export { getMigrationStatus as getSystemMigrationStatus } from './system/migrate.js';
export { checkStorageMigration } from './system/storage-preflight.js';
// Task work
export { currentTask, startTask, stopTask } from './task-work/index.js';
// Tasks
export { addTask } from './tasks/add.js';
export { archiveTasks } from './tasks/archive.js';
export { completeTask } from './tasks/complete.js';
export { deleteTask } from './tasks/delete.js';
// Dep-graph validation helpers (T1857 — T1855 guardrails)
export {
  type DepGraphIssue,
  type DepGraphIssueCode,
  type DepGraphValidateResult,
  type DepValidateScope,
  detectCrossEpicGaps,
  detectOrphans,
  detectStaleDeps,
  nearestEpic,
  runValidation,
  validateDepGraph,
} from './tasks/dep-graph-validator.js';
export { findTasks } from './tasks/find.js';
export { normalizeTaskId } from './tasks/id-generator.js';
export {
  type InferAddParamsInput,
  type InferAddParamsResult,
  inferFilesViaGitNexus,
  inferTaskAddParams,
  parseAcceptanceCriteria,
} from './tasks/infer-add-params.js';
export { listTasks } from './tasks/list.js';
// Pipeline-stage canonical helpers (T060, T871, T10341)
//
// Re-exported from the PUBLIC barrel so CLI commands can validate
// --pipeline-stage arguments at dispatch entry without violating the
// lint-core-first RULE-3 ban on `@cleocode/core/internal` imports.
//
// @task T10341
// @epic T10327
// @saga T10326
export {
  getPipelineStageOrder,
  isPipelineTransitionForward,
  isTerminalPipelineStage,
  isValidPipelineStage,
  TASK_PIPELINE_STAGES,
  type TaskPipelineStage,
  TERMINAL_PIPELINE_STAGES,
  validatePipelineStage,
  validatePipelineTransition,
} from './tasks/pipeline-stage.js';
// System-wide severity attestation primitive (T9071 / ADR-054 draft)
export {
  type AppendSeverityAttestationOptions,
  appendSignedSeverityAttestation,
  canonicalAttestationJson,
  LEGACY_BUG_SEVERITY_AUDIT_FILE,
  loadOwnerPubkeys,
  SEVERITY_ATTESTATION_AUDIT_FILE,
  type SeverityAttestation,
} from './tasks/severity-attestation.js';
export { showTask } from './tasks/show.js';
export { updateTask } from './tasks/update.js';

// ---------------------------------------------------------------------------
// T9985 (E8-CLI-LAYERING) — public SDK surface for CLI thin wrappers
// ---------------------------------------------------------------------------
//
// These primitives were extracted from packages/cleo per the AGENTS.md
// Package-Boundary Check. Exported from the PUBLIC barrel so CLI commands
// can import them without violating lint-core-first RULE-3 (which bans
// `@cleocode/core/internal` from CLI command files).

// T1944 (M4 cantbook done-gate) — canonical mustache `{{var}}` resolver
// (T1238 SSoT). Re-exported from the main entrypoint so the playbook runtime
// can resolve `PlaybookAgenticNode.inputs` templates at the dispatch boundary
// without reaching into `@cleocode/core/internal` (lint-core-first RULE-3).
export {
  DefaultVariableResolver,
  defaultResolver as defaultVariableResolver,
} from './agents/variable-substitution.js';
// T11917 (M5/AC3 · EP-API-STANDARD-FOUNDATION T11769) — config-as-domain handler
// routing config.{get,list,validate,unset} to the ConfigManifest cascade resolver.
export {
  ConfigDomainHandler,
  type ConfigGetResult,
  type ConfigListResult,
  type ConfigUnsetResult,
  type ConfigValidateResult,
  configDomainHandler,
} from './dispatch/config-domain-handler.js';
// T11762 (T11901 ST-1b · Lane A) — bodied accessors over the cantbook
// ensures.schema Zod registry (registry DATA lives in @cleocode/contracts ST-1).
// The playbook runtime resolves a schema name → validator via these instead of
// hardcoding `if (schema === 'task_tree') … else if (=== 'evidence')`.
export {
  defineEnsuresSchema,
  type EnsuresSchemaSpec,
  getEnsuresSchema,
  listEnsuresSchemaNames,
} from './dispatch/contracts/ensures-schema.js';
// T9918 (Saga T9855 / E7.5) — OperationInputContract registry seed
// T9917 (Saga T9855 / E7.4) — extended with tasks.add + tasks.update via contracts package
export { getInputContract, INPUT_CONTRACTS } from './dispatch/contracts/input-contracts.js';
// T11692 (DHQ-057 / EP-DHQ-CORE-FIXES T11679) — per-operation OUTPUT contract
// registry + the SDK describeOperation() introspection surface behind
// `cleo <op> --describe`. OUTPUT-side mirror of getInputContract.
export { getOutputContract, OUTPUT_CONTRACTS } from './dispatch/contracts/output-contracts.js';
export {
  describeOperation,
  type OperationDescriptor,
} from './dispatch/describe-operation.js';
// T9931 (Saga T9855 / E9.4) — minimal mutate envelopes (default for mutate ops)
export {
  applyMutateProjection,
  type MinimalMutateEnvelope,
  MUTATE_PROJECTION_PLANS,
  type MutateProjectionPlan,
} from './dispatch/mutate-projection.js';
// T9922 (Saga T9855 / E8.3) — MVI record projection (default for read ops)
// T11351 (Epic T11285) — generalized budget-aware projectMVI + ProjectMVIOptions
export {
  applyProjectionPlan,
  PROJECTION_PLANS,
  type ProjectionKind,
  type ProjectionMode,
  type ProjectionPlan,
  type ProjectMVIOptions,
  projectMVI,
  projectMvi,
  projectMviList,
  resolveProjectionMode,
} from './dispatch/mvi-projection.js';
// T9929 (Saga T9855 / E9) — RFC 6901 JSON Pointer extractor for --field flag
export {
  extractByJsonPointer,
  isJsonPointer,
  type PointerResult,
  serializePointerValue,
} from './dispatch/projection.js';
// T9920 (Saga T9855 / E8.1) — envelope-wide meta.suggestedNext attach helper
// T9921 (Saga T9855 / E8.2) — per-op suggestion builders + tasks.* registry
export {
  attachSuggestedNext,
  buildTasksAddBatchSuggestedNext,
  buildTasksAddSuggestedNext,
  buildTasksCompleteSuggestedNext,
  buildTasksFindSuggestedNext,
  buildTasksUpdateSuggestedNext,
  type SuggestedNextBuilder,
  TASKS_SUGGESTED_NEXT_BUILDERS,
} from './dispatch/suggested-next.js';
// T9915 (Saga T9855 / E7.2) — SSoT input validator over OperationInputContract
export { validateOperationInput } from './dispatch/validation.js';
// ---------------------------------------------------------------------------
// Orchestration flat re-exports (T11499 E7-CLOSE-LOOPS — classify CLI surface)
// ---------------------------------------------------------------------------
// classifyReadiness and classifyTask are also accessible via the `orchestration`
// namespace but are promoted here as flat exports so CLI command files can
// import them directly from '@cleocode/core' (lint-core-first RULE-3).
export type {
  ClassifyOptions,
  ClassifyResult,
  GrillTrigger,
  OwnerDecisionOptions,
  OwnerDecisionSignal,
  ReadinessResult,
  ReadinessSignals,
  ReadinessVerdict,
} from './orchestration/index.js';
export {
  classifyReadiness,
  classifyReadinessWithDecision,
  classifyTask,
} from './orchestration/index.js';
// T11918 (M5 / E-API-STANDARD-FOUNDATION T11769) — zod→OpenAPI 3.1 bridge:
// projects the OPERATIONS registry into an OpenAPI 3.1 document (POST
// /v1/<domain>/<operation>) for `cleo gateway openapi` + the generated SDK client.
export {
  type GenerateOpenApiOptions,
  generateOpenApi,
  type OpenApiDocument,
  type OpenApiInfo,
  type OpenApiMediaType,
  type OpenApiOperation,
  type OpenApiPathItem,
  type OpenApiRequestBody,
  type OpenApiResponse,
} from './runtime/openapi/index.js';
// Setup wizard `--config-json` merger
export { mergeConfigJson, WIZARD_SECTION_IDS } from './setup/config-json-merge.js';
// Backup bundle inspect primitives (tar parser, encryption detect, byte fmt)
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
// Restore conflict-report markdown parser (sister to writeConflictReport)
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
