/**
 * CLEO Launchpad onboarding engine (`@cleocode/core/onboarding`, D11298, T15313).
 *
 * Single core-owned, resumable onboarding state machine, atomic locked run
 * store, read-only DETECT probes, unified PLAN builder, and fail-closed
 * step executor shared across CLI (`cleo launchpad`), AI-guided JSON flows,
 * and Studio (`/launchpad`).
 *
 * @module core/onboarding
 * @task T15313
 * @epic T15310
 */

export {
  type OnboardingDetectOptions,
  probeUpdateCacheReadOnly,
  resolveReleaseChannel,
  runOnboardingDetect,
} from './detect.js';
export {
  type AccountDeviceAdapterOutcome,
  type AuditUpgradeResultOptions,
  auditUpgradeResultForOnboarding,
  type CliUpdateAdapterOutcome,
  type CreateOnboardingExecutorOptions,
  countBackupCaptureErrors,
  createOnboardingExecutor,
  type OnboardingExecutor,
  type OnboardingExecutorAdapters,
  type TrialCheckoutAdapterOutcome,
  type UpgradeAuditOutcome,
} from './executor.js';
export { compareSemverVersions } from './install-facts.js';
export { type BuildOnboardingPlanOptions, buildOnboardingPlan } from './plan.js';
export {
  createOnboardingRunStore,
  getOnboardingDir,
  getOnboardingIndexPath,
  getOnboardingRunPath,
  ONBOARDING_DIR_NAME,
  ONBOARDING_INDEX_FILE,
  ONBOARDING_LOCK_FILE,
  ONBOARDING_RUNS_SUBDIR,
  type OnboardingRunStore,
  type OnboardingRunStoreOptions,
} from './run-store.js';
export {
  assertNoSecretsInRunRecord,
  type CreateOnboardingRunInput,
  createInitialRunRecord,
  findSecretInPayload,
  hasVerifiedLocalInRun,
  hasVerifiedRecovery,
  hasVerifiedSyncInRun,
  type OnboardingTransitionErrorCode,
  type OnboardingTransitionResult,
  PRE_RECOVERY_ALLOWLIST_STATES,
  PRE_VERIFY_LOCAL_ALLOWLIST_STATES,
  requiresVerifiedLocal,
  requiresVerifiedRecovery,
  resolveVisualStage,
  transitionOnboardingRun,
} from './state-machine.js';
export {
  deferOnboardingQuestion,
  type OnboardingStatusOptions,
  readOnboardingStatus,
  resolveOnboardingContext,
} from './status.js';
