/**
 * @cleocode/core/doctor — Programmatic primitives for `cleo doctor` flows.
 *
 * Today this module owns the worktree-orphan audit + prune surface
 * introduced by T9790 (E-DOCS-WORKTREE-CLEANUP) and the comprehensive
 * worktree anomaly audit introduced by T9808 (council D009 closure).
 *
 * Future doctor probes should live here too, keeping `cleo doctor` itself a
 * thin CLI shell over CORE primitives.
 *
 * @see ../../validation/doctor/checks.ts — the older, validation-suite
 *   style probes (auditOrphanWorktrees / auditOrphanTempDirs) that pre-date
 *   this module and are kept for backwards compatibility.
 *
 * @task T9790
 * @task T9808
 * @epic T9790
 * @epic T9808
 */

// T10307 — DB-substrate survey (Saga T10281 SG-BRAIN-DB-RESILIENCE / Epic T10282)
// T10310 — Per-DB pragma drift (Saga T10281 SG-BRAIN-DB-RESILIENCE / Epic T10283)
// T10323 — Cross-DB orphan-row walker (Saga T10281 / Epic T10285)
export {
  checkInvariantI1,
  checkInvariantI2,
  checkInvariantI3,
  checkInvariantI4,
  checkInvariantI5,
  computeSubstrateProjectId,
  detectNestedNexusDuplicates,
  detectOrphanProjectRootWarning,
  inspectDbFile,
  resolveInventoryFilePath,
  summarizeSubstrateSurveys,
  surveyDbSubstrate,
  surveyFleetDbSubstrate,
  surveyProjectDbSubstrate,
  walkCrossDbInvariants,
  walkPragmaDrift,
} from './db-substrate.js';
// T12886 — stored dependency cycles + repair plan (read-only).
export type { DependencyCyclesDoctorReport } from './dependency-cycles.js';
export { scanDependencyCycles } from './dependency-cycles.js';
export { auditInvariantRegistry } from './invariant-audit.js';
// T10340 — Invariant Registry Audit (Saga T10326 SG-SUBSTRATE-RECONCILIATION /
// Epic T10327 E-INVARIANT-REGISTRY-SSOT / R6)
export { renderInvariantAuditLines } from './invariant-audit-render.js';
// T10309 — Legacy-backup walker (Saga T10281 SG-BRAIN-DB-RESILIENCE / Epic T10282)
export type { LegacyBackupPruneOptions, LegacyBackupScanOptions } from './legacy-backups.js';
export {
  classifyLegacyBackup,
  DEFAULT_HARD_RETENTION_DAYS,
  DEFAULT_SOFT_RETENTION_DAYS,
  isLegacyBackupFilename,
  legacyBackupSearchRoots,
  pruneLegacyBackups,
  recommendForBackup,
  scanLegacyBackups,
} from './legacy-backups.js';
export type { LegacyReaperReport, LegacyUnitState } from './legacy-reaper.js';
export { buildRecommendation, isUnitDangerous, scanLegacyReaper } from './legacy-reaper.js';
export type { MalformedTaskIdReport, MalformedTaskRow } from './malformed-task-ids.js';
export { scanMalformedTaskIds } from './malformed-task-ids.js';
export type { PragmaSsot, PragmaSsotEntry } from './pragma-ssot.js';
export {
  loadPragmaSsot,
  normalisePragmaValue,
  PRAGMA_VALUE_NORMALISERS,
} from './pragma-ssot.js';
export { auditSagaHierarchy } from './saga-audit.js';
// T15350 — macOS Spotlight indexing audit across high-churn CLEO/agent/dev paths.
export type {
  ResolveSpotlightTargetsOptions,
  SpotlightAuditOptions,
  SpotlightAuditReport,
  SpotlightAuditScope,
  SpotlightAuditSummary,
  SpotlightCommandOutcome,
  SpotlightMdsProcess,
  SpotlightMdsSummary,
  SpotlightPathGroup,
  SpotlightPathResult,
  SpotlightPathStatus,
  SpotlightPathTarget,
  SpotlightRemedy,
} from './spotlight.js';
export {
  auditSpotlight,
  buildSpotlightRemedy,
  checkSpotlightWorktreeRoots,
  countMdlsIndexedSamples,
  DEFAULT_SPOTLIGHT_TIMEOUT_MS,
  formatSpotlightCountSummary,
  parseMdsProcesses,
  resolveSpotlightTargets,
  SPOTLIGHT_MDFIND_QUERY,
  SPOTLIGHT_MEASUREMENT_METHOD,
  SPOTLIGHT_SCOPED_FOLDER_QUERY,
} from './spotlight.js';
// T12095 — pre-dual-scope store files still on disk under their old LIVE names.
export type { SupersededStoreEntry, SupersededStoreScanResult } from './superseded-store.js';
export {
  LIVE_STORE_FILENAME,
  SUPERSEDED_STORE_RECONCILE_COMMAND,
  scanSupersededStores,
} from './superseded-store.js';
export type { PruneOptions, ScanOptions } from './worktree-orphans.js';
export {
  auditWorktreeOrphansComprehensive,
  pruneWorktreeOrphans,
  scanWorktreeOrphans,
} from './worktree-orphans.js';
// T12460 — project stores stranded inside CLEO worktrees (read-only report).
export type {
  WorktreeStoreEntry,
  WorktreeStoreFile,
  WorktreeStoreScanOptions,
  WorktreeStoreScanResult,
  WorktreeStoreTableDiff,
} from './worktree-stores.js';
export { scanWorktreeStores } from './worktree-stores.js';
