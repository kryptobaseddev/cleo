/**
 * NEXUS - Cross-project intelligence system for CLEO.
 *
 * Provides project registration, permission enforcement,
 * cross-project query resolution, and global dependency analysis.
 *
 * @task T4574
 * @epic T4540
 */

export type {
  NexusDiscoverHit as DiscoverResult,
  NexusDiscoverResult,
  NexusSearchHit as SearchResult,
  NexusSearchResult,
} from '@cleocode/contracts/operations/nexus';
// API Contracts + Ingestion Bridge EngineResult wrappers (T1569)
export {
  nexusContractsLinkTasks,
  nexusContractsShow,
  nexusContractsSync,
  nexusTaskSymbols,
} from './api-contracts.js';
// Clusters - Louvain community detection results (T1473)
export {
  getProjectClusters,
  type NexusClustersResult,
  type NexusCommunityEntry,
  // EngineResult wrapper (T1569)
  nexusClusters,
} from './clusters.js';
// Context - symbol caller/callee/process context (T1473)
export {
  getSymbolContext,
  type NexusContextNode,
  type NexusContextOptions,
  type NexusContextProcess,
  type NexusContextRelation,
  type NexusContextResult,
  type NexusSourceContent,
  // EngineResult wrapper (T1569)
  nexusContext,
} from './context.js';
// Deps - global dependency graph and analysis
export {
  type BlockingAnalysisResult,
  blockingAnalysis,
  buildGlobalGraph,
  type CriticalPathResult,
  criticalPath,
  type DepsEntry,
  type DepsResult,
  // Operations
  invalidateGraphCache,
  type NexusGlobalGraph,
  type NexusGraphEdge,
  type NexusGraphNode,
  // EngineResult wrappers (T1569)
  nexusBlockers,
  nexusCriticalPath,
  nexusDeps,
  nexusDepsQuery,
  nexusGraph,
  nexusOrphans,
  type OrphanEntry,
  orphanDetection,
  resolveCrossDeps,
} from './deps.js';
// Devices (T12510)
export {
  DEVICE_HEARTBEAT_INTERVAL_MS,
  DEVICE_HEARTBEAT_STAMP,
  type DeviceFacts,
  type DeviceHeartbeatOutcome,
  type DeviceStartupHeartbeatOutcome,
  heartbeatThisDevice,
  listNexusDevices,
  recordDeviceHeartbeat,
} from './devices.js';
// Index diff - compare node/relation counts between git commits (T1473)
export {
  diffNexusIndex,
  type NexusDiffHealth,
  type NexusDiffOptions,
  type NexusDiffResult,
  // EngineResult wrapper (T1569)
  nexusDiff,
} from './diff.js';
// Discovery - cross-project task discovery and search
export {
  discoverRelated,
  extractKeywords,
  // EngineResult wrappers (T1569)
  nexusDiscover,
  nexusSearch,
  searchAcrossProjects,
} from './discover.js';
// Fleet view - every project on every device with recorded git state (T12513)
export {
  FLEET_DEFAULTS,
  type FleetStoreHandle,
  listFleetStatus,
  locationFlags,
} from './fleet-status.js';
// Flows - execution flow (process) nodes (T1473)
export {
  getProjectFlows,
  type NexusFlowEntry,
  type NexusFlowsResult,
  // EngineResult wrapper (T1569)
  nexusFlows,
} from './flows.js';
// GEXF export - graph serialization (T1473)
export { escapeXml, generateGexf, hexToRgb } from './gexf-export.js';
// Git state probe per project location (T12511)
export {
  GIT_STATE_DEFAULTS,
  type GitProbeTarget,
  type GitStateProbeOptions,
  isRemoteStale,
  listGitStates,
  listLocalProbeTargets,
  parsePorcelainV2Status,
  probeGitState,
  probeGitStates,
  recordGitStates,
  runProjectsGitStatus,
} from './git-state.js';
// Hash - canonical project identity hash
export { generateProjectHash } from './hash.js';
// Identity - path fingerprints, alias keys only (T9149, demoted by T12470)
export {
  type CanonicalProjectIdResult,
  canonicalProjectId,
  computeLegacyAliases,
  findGitRemoteUrl,
  findGitRoot,
  legacyProjectId,
  type ProjectIdentityComponents,
  projectPathFingerprint,
} from './identity.js';
// Impact - BFS upstream blast radius (T1473)
export {
  getSymbolImpact,
  type NexusImpactLayer,
  type NexusImpactNode,
  type NexusImpactOptions,
  type NexusImpactResult,
  type NexusRiskLevel,
  // EngineResult wrapper (T1569)
  nexusImpact,
} from './impact.js';
// Living Brain EngineResult wrappers (T1569)
export {
  nexusBrainAnchors,
  nexusFullContext,
  nexusImpactFull,
  nexusTaskFootprint,
  nexusWhy,
} from './living-brain.js';
// Ops registry — type source for OpsFromCore<typeof nexus.nexusCoreOps> (T1440)
export type { nexusCoreOps } from './ops.js';
// Permissions - three-tier access control
export {
  canExecute,
  canRead,
  canWrite,
  checkPermission,
  checkPermissionDetail,
  getPermission,
  nexusSetPermission,
  type PermissionCheckResult,
  // Operations
  permissionLevel,
  requirePermission,
  setPermission,
} from './permissions.js';
// Project activity - last probed vs last opened (T12512)
export {
  markProjectOpened,
  markProjectsProbed,
  OPENED_WRITE_INTERVAL_MS,
  type ProjectActivityHandle,
} from './project-activity.js';
// Projects clean - bulk purge project registry rows (T1473)
export {
  type CleanProjectsOptions,
  type CleanProjectsResult,
  cleanProjects,
  InvalidPatternError,
  NoCriteriaError,
  // EngineResult wrapper (T1569)
  nexusProjectsClean,
} from './projects-clean.js';
// Projects scan - filesystem walker for CLEO project discovery (T1473)
export {
  getDevice,
  // EngineResult wrapper (T1569)
  nexusProjectsScan,
  type ProjectsScanOptions,
  type ProjectsScanResult,
  type ScanAutoRegisterError,
  scanForProjects,
  walkForCleo,
} from './projects-scan.js';
// Query - cross-project task resolution
export {
  getCurrentProject,
  getProjectFromQuery,
  type NexusParsedQuery,
  type NexusResolvedTask,
  // EngineResult wrappers (T1569)
  nexusResolve,
  nexusTopEntries,
  parseQuery,
  resolveProjectPath,
  resolveTask,
  // Operations
  validateSyntax,
} from './query.js';
// Registry - project registration and management
export {
  getNexusCacheDir,
  // Path helpers
  getNexusHome,
  type NexusHealthStatus,
  type NexusPermissionLevel,
  // Types
  type NexusProject,
  NexusProjectAmbiguityError,
  type NexusProjectStats,
  type NexusRegistryFile,
  nexusGetProject,
  nexusGetProjectById,
  nexusInit,
  // EngineResult wrappers (T1569)
  nexusInitialize,
  nexusList,
  nexusListProjects,
  nexusMoveProject,
  nexusProjectExists,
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
  // Operations
  readRegistry,
  readRegistryRequired,
  resetNexusDbState,
  resolveNexusQueryProjectId,
} from './registry.js';
// Registry errors - typed read failures (T12512 · T12513)
export {
  NexusDeviceNotFoundError,
  NexusRegistryReadError,
  toRegistryReadError,
} from './registry-errors.js';
// Registry-derived default search roots (T12476)
export { listRegistryParentRoots, parentRootsOf } from './registry-roots.js';
// Sharing - multi-contributor .cleo/ state management
export {
  // Operations
  getSharingStatus,
  // EngineResult wrapper (T1569)
  nexusShareStatus,
  // Types
  type SharingStatus,
  syncGitignore,
} from './sharing/index.js';
export type { SigilCard, SigilInput } from './sigil.js';
// Sigil (peer-card identity) SDK (T1148 Wave 8)
export {
  getSigil,
  listSigils,
  // EngineResult wrapper (T1569)
  nexusSigilList,
  upsertSigil,
} from './sigil.js';
// Sigil sync — populate sigils table from canonical CANT agents (T1386)
export type { CanonicalCantFiles, SigilSyncResult } from './sigil-sync.js';
export {
  // EngineResult wrapper (T1569)
  nexusSigilSync,
  parseSigilFromCant,
  resolveCanonicalCantFiles,
  syncCanonicalSigils,
} from './sigil-sync.js';
// Symbol ranking - priority scores for search results (T1473)
export { NODE_KIND_PRIORITY, sortMatchingNodes } from './symbol-ranking.js';
// Tasks Bridge - git-log sweeper linking task IDs to nexus symbols
export {
  getSymbolsForTask,
  getTasksForSymbol,
  linkTaskToSymbols,
  runGitLogTaskLinker,
} from './tasks-bridge.js';
export type {
  ExportUserProfileResult,
  ImportUserProfileResult,
} from './transfer.js';
// Transfer - cross-project task transfer + user-profile import/export (T1079)
export {
  executeTransfer,
  exportUserProfile,
  getDefaultUserProfilePath,
  importUserProfile,
  // EngineResult wrappers (T1569)
  nexusShareSnapshotExport,
  nexusShareSnapshotImport,
  nexusTransferExecute,
  nexusTransferPreview,
  previewTransfer,
} from './transfer.js';
export type {
  ImportFromPackageOptions,
  ImportFromPackageResult,
  TransferManifest,
  TransferManifestEntry,
  TransferMode,
  TransferOnConflict,
  TransferOnMissingDep,
  TransferParams,
  TransferResult,
  TransferScope,
} from './transfer-types.js';
export type {
  RestoreUnregisteredProjectResult,
  UnregisterProjectReceipt,
  UnregisterProjectSnapshot,
  UnregisterWithReceiptOptions,
} from './unregister-receipt.js';
// Reversible project unregister receipts (T15340)
export {
  restoreUnregisteredProject,
  UNREGISTER_RECEIPT_ACTION,
  UNREGISTER_ROLLBACK_ACTION,
  UnregisterReceiptError,
  unregisterProjectWithReceipt,
} from './unregister-receipt.js';
// User-profile CRUD SDK (T1078)
export {
  getUserProfileTrait,
  listUserProfile,
  // EngineResult wrappers (T1569)
  nexusProfileExport,
  nexusProfileGet,
  nexusProfileImport,
  nexusProfileReinforce,
  nexusProfileSupersede,
  nexusProfileUpsert,
  nexusProfileView,
  reinforceTrait,
  supersedeTrait,
  upsertUserProfileTrait,
} from './user-profile.js';
export type {
  ParsedDirective,
  ProjectACL,
  RouteResult,
  WorkspaceAgent,
  WorkspaceProjectSummary,
  WorkspaceStatus,
} from './workspace.js';
// Workspace - cross-project orchestration (ORCH-PLAN Phase B)
export {
  parseDirective,
  routeDirective,
  workspaceAgents,
  workspaceStatus,
} from './workspace.js';
