/**
 * `@cleocode/paths` — XDG / env-paths SSoT for the CLEO ecosystem.
 *
 * Zero-dep leaf package consumed by `@cleocode/core`, `@cleocode/worktree`,
 * `@cleocode/brain`, `@cleocode/adapters`, and `@cleocode/caamp` to eliminate
 * the env-paths and platform-path duplication that previously existed in
 * each of those packages.
 *
 * Exposes:
 * - {@link createPlatformPathsResolver} — generic factory bindable to any app
 * - CLEO-bound helpers: {@link getCleoHome}, {@link getCleoPlatformPaths},
 *   {@link getCleoSystemInfo}, {@link getCleoTemplatesTildePath}
 * - Project resolution: {@link resolveProjectByCwd}, {@link resolveCanonicalCleoDir}
 * - Worktree primitives: {@link computeProjectHash},
 *   {@link resolveWorktreeRootForHash}, {@link resolveTaskWorktreePath},
 *   {@link getCleoWorktreesRoot}, {@link resolveWorktreeIndexPath}
 * - {@link getCleoStateDir} — CLEO state dir (XDG state on Linux, `<cleoHome>/state` elsewhere)
 * - {@link resolveSyncReplicaRegistryPath} — this device's sync replica registry (state dir, never synced)
 * - {@link expandTildePath} — `~` expansion via `os.homedir()`
 * - {@link isAbsolutePath} — cross-platform abs-path check; {@link isVaultRemotePath} — the cloud
 *   vault's placeholder for a path on another machine
 * - Executable search: {@link findOnPath}, {@link prependPathEntry},
 *   {@link splitPathEnv} (PATH delimiter + PATHEXT aware, T12605)
 * - Portable identity: {@link readPortableProjectId} (tracked `.cleo/project.json`, then the
 *   legacy `.cleo/project-id`; T12325 · T12716) and {@link readProjectManifest}
 *
 * @packageDocumentation
 * @task T1883
 * @task T11008
 */

export { isAbsolutePath, isVaultRemotePath, VAULT_REMOTE_PATH_PREFIX } from './abs-path.js';
export {
  _resetCleoPlatformPathsCache,
  BACKGROUND_JOBS_FILE,
  canonicalizePath,
  computeCanonicalProjectId,
  computePathFingerprintId,
  type DeclaredProjectIdentity,
  getCanonicalTemplatesTildePath,
  getCleoHome,
  getCleoPlatformPaths,
  getCleoScratchRoot,
  getCleoStateDir,
  getCleoSystemInfo,
  getCleoTemplatesTildePath,
  getDefaultCleoHome,
  getGlobalConfigPath,
  getLegacyGlobalConfigPaths,
  getWarmSocketKey,
  getWarmSocketPath,
  legacyAliasClaimants,
  legacyProjectId,
  MERGE_SWEEP_STATE_FILE,
  type RecordedProjectPath,
  type ResolvedProject,
  readDeclaredProjectIdentity,
  releaseCanonicalCleoDirLookup,
  resolveCanonicalCleoDir,
  resolveLegacyCleoDir,
  resolveNexusCredentialsPath,
  resolveNexusDevicePath,
  resolveNexusVaultStatePath,
  resolveProjectByCwd,
  resolveStableDeviceIdPath,
  resolveSyncReplicaRegistryPath,
  WARM_SOCKET_MAX_BYTES,
  type WarmSocketPathOptions,
} from './cleo-paths.js';
export {
  BOUNDED_EXEC_DEFAULT_TIMEOUT_MS,
  type BoundedExecDefaults,
  boundedExecOptions,
  boundedGitExec,
  cachedGitRead,
  clearQueryCache,
  type ExecPathOptions,
  execGitSync,
  execQuerySync,
  executableNames,
  findOnPath,
  forgetGhAnswers,
  GRACEFUL_KILL_GRACE_MS,
  GRACEFUL_KILL_TIMEOUT_STATUS,
  gracefulKillExec,
  isGitWriteInvocation,
  NON_INTERACTIVE_EXEC_ENV,
  pathDelimiterFor,
  pathEnvKey,
  prependPathEntry,
  quoteCmdArg,
  resolveSpawnInvocation,
  type ShellInvocation,
  type SpawnInvocation,
  settleGitReads,
  shellInvocation,
  splitPathEnv,
  withQueryCache,
} from './exec-path.js';
export {
  type EnforceOptions,
  enforceNodeVersion,
  evaluateNodeVersion,
  FALLBACK_MIN_NODE,
  getRequiredNodeVersion,
  type NodeManager,
  type NodeVersionVerdict,
  parseSemver,
  type Semver,
  type UpgradeHint,
} from './node-version-gate.js';
export {
  createPlatformPathsResolver,
  expandTildePath,
  type PlatformPaths,
  type PlatformPathsResolver,
  type SystemInfo,
} from './platform-paths.js';
export {
  formatPortableProjectId,
  formatProjectManifest,
  isValidPortableProjectId,
  isValidProjectDisplayName,
  PORTABLE_PROJECT_ID_FILE,
  type PortableProjectIdRead,
  PROJECT_DISPLAY_NAME_MAX,
  PROJECT_MANIFEST_FILE,
  PROJECT_MANIFEST_SCHEMA_VERSION,
  type ProjectManifest,
  type ProjectManifestRead,
  type ProjectResumeAnchors,
  type ProjectResumeAnchorsRead,
  type ProjectResumeReference,
  parsePortableProjectId,
  parseProjectManifest,
  parseProjectResumeAnchors,
  portableProjectIdPath,
  projectManifestPath,
  readPortableProjectId,
  readProjectIdFile,
  readProjectManifest,
  type TrackedIdentityFile,
} from './portable-project-id.js';
export {
  computeProjectHash,
  findNoindexWorktreeRootForHash,
  getCleoWorktreesRoot,
  getCleoWorktreesRoots,
  getNoindexWorktreesBase,
  gitFolderOf,
  isWorkerMcpClaudeSettings,
  listProjectWorktreeRoots,
  NOINDEX_WORKTREES_DIR,
  projectWorktreeSlug,
  resolveLegacyWorktreeRootForHash,
  resolveNoindexWorktreeRoot,
  resolveTaskWorktreePath,
  resolveWorktreeIndexPath,
  resolveWorktreeRootForHash,
  resolveWorktreeRootsForHash,
  resolveWorktreeTaskLockPath,
  sharedGitFolderOf,
  WORKER_MCP_CLAUDE_IGNORE,
  WORKER_MCP_CODEX_IGNORE,
  WORKER_MCP_CODEX_MARKER,
  WORKER_MCP_PROFILE_FILES,
  WORKTREE_AUTO_REMOVED_FILE,
  WORKTREE_LIFECYCLE_AUDIT_FILE,
  WORKTREE_ROOT_MARKER,
  type WorktreeRootMarker,
  workerMcpClaudeSettings,
  worktreeOwnerFromPath,
  worktreeRemovalHeld,
} from './worktree-paths.js';
