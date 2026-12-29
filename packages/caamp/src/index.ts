/**
 * @packageDocumentation
 * Provides the public API surface for the CAAMP library, re-exporting types,
 * registry functions, detection utilities, skill management,
 * instruction file injection, marketplace search, and
 * format-agnostic config read/write operations.
 */

// Canonical atomic write primitive lives in core (tools-vs-skills boundary).
// Skills doctor helpers moved to `@cleocode/core` by T9744 (Wave B of T9740).
// Import from `@cleocode/core` directly:
//   - runDoctorBridge, AgentsSkillsRealDirError, buildBackupTimestamp,
//     DoctorBridgeOptions, DoctorBridgeResult, BridgeSymlinkRecord,
//     PerSkillSymlinkRemoval
//   - runDoctorAdopt, applyDecision, discoverOrphans, writeAuditLog,
//     caampStandaloneAdapters, AdoptedSkillRowData, DoctorAdoptCliAdapters,
//     DoctorAdoptOptions, DoctorAdoptResult, DoctorAdoptOrphanRecord,
//     OrphanActionResult, OrphanDecision, OrphanRefusal, RecordRowFn,
//     RegisteredNamesLoader
export type {
  BatchInstallOptions,
  BatchInstallResult,
  InstructionUpdateSummary,
  SkillBatchOperation,
} from './core/advanced/orchestration.js';
// Advanced orchestration
export {
  installBatchWithRollback,
  selectProvidersByMinimumPriority,
  updateInstructionsSingleOperation,
} from './core/advanced/orchestration.js';
// Agent definitions rendered into provider agent files (T14378)
export type {
  AgentDefinition,
  AgentMcpServer,
  RenderedAgentDefinition,
} from './core/agents/agent-definitions.js';
export {
  AGENT_DEFINITION_MARKER,
  agentDefinitionUnsupportedReason,
  isGeneratedAgentDefinition,
  parseAgentDefinition,
  renderAgentDefinition,
} from './core/agents/agent-definitions.js';
export {
  assertCleoShippedBuildShape,
  CLEO_ARTIFACT_BUDGETS,
  CLEO_ARTIFACT_REQUIREMENTS,
  classifyPackageFilesEntry,
  validatePackageArtifact,
} from './core/artifacts/validation.js';
// Exclusivity / CAAMP-wide configuration (ADR-035 §D7)
export {
  DEFAULT_EXCLUSIVITY_MODE,
  EXCLUSIVITY_MODE_ENV_VAR,
  getExclusivityMode,
  isExclusivityMode,
  PiRequiredError,
  resetExclusivityModeOverride,
  setExclusivityMode,
} from './core/config/caamp-config.js';
// Formats
export { readConfig, removeConfig, writeConfig } from './core/formats/index.js';
export { deepMerge, ensureDir, getNestedValue } from './core/formats/utils.js';
// Atomic write + cross-process file lock primitives (T12051)
export type { FileLockOptions } from './core/fs/atomic.js';
export {
  assertNotTornRead,
  JsonConfigParseError,
  updateJsonConfigFile,
  withFileLock,
} from './core/fs/atomic.js';
export type {
  Harness,
  HarnessScope,
  SubagentHandle,
  SubagentResult,
  SubagentTask,
} from './core/harness/index.js';
// Harness layer
export {
  getAllHarnesses,
  getHarnessFor,
  getPrimaryHarness,
  PiHarness,
  resolveDefaultTargetProviders,
} from './core/harness/index.js';
export type {
  CantProfileCounts,
  CantProfileEntry,
  CantValidationDiagnostic,
  ExclusivityMode,
  ResolveDefaultTargetProvidersOptions,
  ValidateCantProfileResult,
} from './core/harness/types.js';
// Hooks normalizer
export type {
  CanonicalEventDefinition,
  CanonicalHookEvent,
  CrossProviderMatrix,
  HookCategory,
  HookHandlerType,
  HookMapping,
  HookSupportResult,
  HookSystemType,
  NormalizedHookEvent,
  ProviderHookProfile,
  ProviderHookSummary,
} from './core/hooks/index.js';
export {
  buildHookMatrix,
  CANONICAL_HOOK_EVENTS,
  getAllCanonicalEvents,
  getCanonicalEvent,
  getCanonicalEventsByCategory,
  getCommonEvents,
  getHookConfigPath,
  getHookMappingsVersion,
  getHookSupport,
  getHookSystemType,
  getMappedProviderIds,
  getProviderHookProfile,
  getProviderOnlyEvents,
  getProviderSummary,
  getProvidersForEvent,
  getSupportedEvents,
  getUnsupportedEvents,
  HOOK_CATEGORIES,
  resolveNativeEvent,
  supportsHook,
  toCanonical,
  toNative,
  toNativeBatch,
  translateToAll,
} from './core/hooks/index.js';
// Global instruction delivery — the one regenerator + staleness check (T12377 · T12378)
export type {
  GlobalInstructionOptions,
  InstructionFileTarget,
  SyncGlobalInstructionsOptions,
} from './core/instructions/global-sync.js';
export {
  checkGlobalInstructionStaleness,
  listedInstructionFiles,
  syncGlobalInstructions,
  syncInstructionFiles,
} from './core/instructions/global-sync.js';
// Instructions
export { isHomeProject } from './core/instructions/home-project.js';
export type {
  CaampBlock,
  DedupeResult,
  EnsureProviderInstructionFileOptions,
  EnsureProviderInstructionFileResult,
  EnsureProviderRuleFileOptions,
  EnsureProviderRuleFileResult,
  KnownProviderAgentFolderId,
  RepairResult,
  WriteAgentFileOptions,
  WriteAgentFileResult,
} from './core/instructions/injector.js';
export {
  checkAllInjections,
  checkInjection,
  dedupeFile,
  dedupeFiles,
  ensureAllProviderInstructionFiles,
  ensureProviderInstructionFile,
  ensureProviderRuleFile,
  getProviderAgentFolder,
  HomeInstructionFileError,
  inject,
  injectAll,
  instructionFileCascade,
  parseCaampBlocks,
  removeInjection,
  repairInstructionFiles,
  resolveGlobalInstructionPath,
  writeAgentFileToAllProviders,
} from './core/instructions/injector.js';
export { undoGlobalInstructions } from './core/instructions/instruction-receipts.js';
// Marker engine — parsing, damage repair, canonical reconciliation (T12051)
export type {
  BlockInsertPosition,
  NormalizeResult,
  ReconcileResult,
} from './core/instructions/markers.js';
export {
  blockPattern,
  buildBlock,
  EmbeddedDeliveryDowngradeError,
  isEmbeddedDelivery,
  mergeBlockBodies,
  normalizeMarkers,
  parseBlocks,
  reconcile,
  repairContent,
} from './core/instructions/markers.js';
export type { InjectionTemplate } from './core/instructions/templates.js';
export {
  buildInjectionContent,
  generateInjectionContent,
  generateSkillsSection,
  groupByInstructFile,
  parseInjectionContent,
  resolveInstructionDelivery,
} from './core/instructions/templates.js';
// Logger
export { isQuiet, isVerbose, setQuiet, setVerbose } from './core/logger.js';
// Marketplace
export { MarketplaceClient } from './core/marketplace/client.js';
export type { MarketplaceResult } from './core/marketplace/types.js';
// MCP server config management
export type {
  InstallMcpServerOptions,
  InstallMcpServerResult,
  McpDetectionEntry,
  McpScope,
  McpServerEntriesByProvider,
  RemoveMcpServerOptions,
  RemoveMcpServerResult,
} from './core/mcp/index.js';
export {
  detectMcpInstallations,
  installMcpServer,
  listAllMcpServers,
  listMcpServers,
  removeMcpServer,
  removeMcpServerFromAll,
  resolveMcpConfigPath,
} from './core/mcp/index.js';
// Canonical path utilities
export {
  getAgentsConfigPath,
  getAgentsHome,
  getAgentsInstructFile,
  getAgentsLinksDir,
  getAgentsMcpDir,
  getAgentsMcpServersPath,
  getAgentsSpecDir,
  getAgentsWikiDir,
  getLockFilePath,
  getPlatformLocations,
  getProjectAgentsDir,
  resolveProviderSkillsDirs,
  resolveRegistryTemplatePath,
} from './core/paths/standard.js';
// Platform path resolution
export type { PlatformPaths, SystemInfo } from './core/platform-paths.js';
export {
  _resetPlatformPathsCache,
  getPlatformPaths,
  getSystemInfo,
} from './core/platform-paths.js';
// Result types from core modules
export type { DetectionCacheOptions, DetectionResult } from './core/registry/detection.js';
// Detection
export {
  detectAllProviders,
  detectProjectProviders,
  detectProvider,
  getInstalledProviders,
  getPresentProviders,
  resetDetectionCache,
} from './core/registry/detection.js';
// Registry
export {
  buildSkillsMap,
  getAllProviders,
  getCommonHookEvents,
  getEffectiveSkillsPaths,
  getInstructionFiles,
  getPrimaryProvider,
  getProvider,
  getProviderAskTool,
  getProviderCapabilities,
  getProviderCount,
  getProviderInstructionReferences,
  getProvidersByHookEvent,
  getProvidersByInstructFile,
  getProvidersByPriority,
  getProvidersBySkillsPrecedence,
  getProvidersBySpawnCapability,
  getProvidersByStatus,
  getRegistryVersion,
  getSpawnCapableProviders,
  HITL_REQUEST_FALLBACK,
  PROVIDER_ASK_TOOLS,
  providerSupports,
  providerSupportsById,
  resetRegistry,
  resolveAlias,
} from './core/registry/providers.js';
// Spawn adapter
export type { SpawnAdapter, SpawnOptions, SpawnResult } from './core/registry/spawn-adapter.js';
export type {
  AgentDefinitionFormat,
  AskToolStatus,
  HitlRequestFallback,
  ProviderAgentDefinitions,
  ProviderAskTool,
  ResolvedProviderAskTool,
} from './core/registry/types.js';
export { scanDirectory, scanFile, toSarif } from './core/skills/audit/scanner.js';
// Skills catalog (pluggable library)
export * as catalog from './core/skills/catalog.js';
// Skills library registration
export {
  clearRegisteredLibrary,
  registerSkillLibrary,
  registerSkillLibraryFromPath,
} from './core/skills/catalog.js';
export { discoverSkill, discoverSkills, parseSkillFile } from './core/skills/discovery.js';
// Gated install pipeline — the one entry point for placing a skill (T12383/T12384)
export type {
  GatedSkillInstallOptions,
  GatedSkillInstallResult,
  ResolvedSkillSource,
  SkillGateModules,
  SkillInstallErrorCode,
  SkillInstallErrorDetails,
  SkillInstallGateOptions,
  SkillInstallGateReport,
  SkillSourceProgress,
} from './core/skills/install-pipeline.js';
export {
  installResolvedSkill,
  installSkillFromSource,
  resolveSkillSource,
  runSkillInstallGate,
  SkillInstallError,
} from './core/skills/install-pipeline.js';
export type {
  InstallSkillOptions,
  SkillInstallResult,
  SkillRowData,
  SkillRowSourceType,
} from './core/skills/installer.js';
// Skills
export {
  inferSkillSourceType,
  installSkill,
  listCanonicalSkills,
  removeSkill,
  replaceDirectoryFromSource,
  stageSkillCopy,
  swapIntoPlace,
} from './core/skills/installer.js';
// Skills integrity
export type { SkillIntegrityResult, SkillIntegrityStatus } from './core/skills/integrity.js';
export {
  checkAllSkillIntegrity,
  checkSkillIntegrity,
  isCaampOwnedSkill,
  shouldOverrideSkill,
  validateInstructionIntegrity,
} from './core/skills/integrity.js';
// Skills library loaders
export {
  buildLibraryFromFiles,
  catalogEntryFromManifest,
  loadLibraryFromModule,
} from './core/skills/library-loader.js';
// Skills lock
export {
  checkAllSkillUpdates,
  checkSkillUpdate,
  getTrackedSkills,
  recordSkillInstall,
  removeSkillFromLock,
} from './core/skills/lock.js';
export type {
  NormalizedRecommendationCriteria,
  RankedSkillRecommendation,
  RecommendationCriteriaInput,
  RecommendationErrorCode,
  RecommendationOptions,
  RecommendationReason,
  RecommendationReasonCode,
  RecommendationScoreBreakdown,
  RecommendationValidationIssue,
  RecommendationValidationResult,
  RecommendationWeights,
  RecommendSkillsResult,
} from './core/skills/recommendation.js';
export {
  normalizeRecommendationCriteria,
  RECOMMENDATION_ERROR_CODES,
  rankSkills,
  scoreSkillRecommendation,
  tokenizeCriteriaValue,
  validateRecommendationCriteria,
} from './core/skills/recommendation.js';
export {
  formatSkillRecommendations,
  recommendSkills,
  searchSkills,
} from './core/skills/recommendation-api.js';
export type { ValidationIssue, ValidationResult } from './core/skills/validator.js';
export { validateSkill } from './core/skills/validator.js';
// Source parsing
export { isMarketplaceScoped, parseSource } from './core/sources/parser.js';
// Types
export type {
  AuditFinding,
  AuditResult,
  AuditRule,
  AuditSeverity,
  CaampLockFile,
  ConfigFormat,
  CtDispatchMatrix,
  CtManifest,
  CtManifestSkill,
  CtProfileDefinition,
  // Backward-compat aliases (deprecated)
  CtSkillEntry,
  CtValidationIssue,
  CtValidationResult,
  GlobalOptions,
  HookEvent,
  InjectionCheckResult,
  InjectionStatus,
  LockEntry,
  MarketplaceSearchResult,
  MarketplaceSkill,
  McpConfigFormat,
  McpServerConfig,
  McpServerEntry,
  McpTransportType,
  ParsedSource,
  Provider,
  ProviderCapabilities,
  ProviderHarnessCapability,
  ProviderHooksCapability,
  ProviderMcpCapability,
  ProviderPriority,
  ProviderSkillsCapability,
  ProviderSpawnCapability,
  ProviderStatus,
  RegistryHarnessKind,
  RegistryHookCatalog,
  RegistryHookFormat,
  SkillEntry,
  // Primary SkillLibrary types
  SkillLibrary,
  SkillLibraryDispatchMatrix,
  SkillLibraryEntry,
  SkillLibraryManifest,
  SkillLibraryManifestSkill,
  SkillLibraryProfile,
  SkillLibraryValidationIssue,
  SkillLibraryValidationResult,
  SkillMetadata,
  // Capability types
  SkillsPrecedence,
  SourceType,
  SpawnMechanism,
  TransportType,
} from './types.js';
