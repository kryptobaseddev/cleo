/**
 * Fail-closed CLEO Launchpad onboarding executor (D11298, T15313).
 *
 * Orchestrates the pure state machine ({@link transitionOnboardingRun}),
 * atomic locked run store ({@link OnboardingRunStore}), read-only DETECT,
 * unified PLAN builder, and existing CLEO primitives (portable-bundle,
 * migration-runner/exodus, upgrade, global-delivery, nexus-first-run) without
 * inventing a second migration or workflow framework (Audit C §6.6).
 *
 * Key invariant (AC3): any required upgrade or migration action whose status
 * is not `'applied'` or `'skipped'` immediately halts execution and transitions
 * the persisted run record into `RECOVERY_REQUIRED` with a concrete remedy.
 *
 * @module core/onboarding/executor
 * @task T15313
 * @epic T15310
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  isOnboardingTerminalState,
  type OnboardingBackupReceipt,
  type OnboardingDetectReport,
  type OnboardingEntitlementState,
  type OnboardingErrorRecord,
  type OnboardingEvent,
  type OnboardingMigrationReceipt,
  type OnboardingRunRecord,
  type OnboardingSyncVerificationReceipt,
} from '@cleocode/contracts/onboarding.js';
import type { PortableExportResult } from '@cleocode/contracts/portable-bundle.js';
import { getCleoHome } from '../paths.js';
import { extractManifestFromTar, verifyManifestHash } from '../store/backup-inspect.js';
import { openDualScopeDbAtPath, resolveDualScopeDbPath } from '../store/dual-scope-db.js';
import { exportPortableBundle } from '../store/portable-bundle.js';
import { repairGlobalDelivery } from '../system/global-delivery.js';
import { runUpgrade, type UpgradeResult } from '../upgrade.js';
import { type OnboardingDetectOptions, runOnboardingDetect } from './detect.js';
import { type BuildOnboardingPlanOptions, buildOnboardingPlan } from './plan.js';
import type { OnboardingRunStore } from './run-store.js';
import {
  type CreateOnboardingRunInput,
  createInitialRunRecord,
  findSecretInPayload,
  hasVerifiedLocalInRun,
  hasVerifiedRecovery,
  type OnboardingTransitionResult,
  requiresVerifiedLocal,
  requiresVerifiedRecovery,
  resolveVisualStage,
  transitionOnboardingRun,
} from './state-machine.js';

/** Result of auditing an {@link UpgradeResult} for fail-closed onboarding convergence. */
export interface UpgradeAuditOutcome {
  /** `true` only when every action is `'applied'` or `'skipped'` and `result.errors` is empty. */
  readonly ok: boolean;
  /** Receipts derived from every upgrade action and error. */
  readonly receipts: readonly OnboardingMigrationReceipt[];
  /** First failure record when `ok === false`, else `null`. */
  readonly failureError: OnboardingErrorRecord | null;
}

/** Options for {@link auditUpgradeResultForOnboarding}. */
export interface AuditUpgradeResultOptions {
  /** Scope of the upgrade run. */
  readonly scope: 'global' | 'project';
  /** Opaque project ID for project-scoped upgrades, or `null` for global. */
  readonly projectId: string | null;
  /** Required action names that must appear as `'applied'` or `'skipped'`. */
  readonly requiredActions?: readonly string[];
  /** State attributing any failure (`'MIGRATE'` or `'ORGANIZE'`). */
  readonly state?: 'MIGRATE' | 'ORGANIZE';
  /** Optional ISO timestamp for deterministic receipts. */
  readonly now?: string;
}

/**
 * Audit a {@link UpgradeResult} with zero tolerance for failed, preview-only,
 * or missing required actions (AC3).
 *
 * Every action whose status is neither `'applied'` nor `'skipped'`, every
 * entry in `result.errors`, and every missing required action produces a
 * `'failed'` receipt and an {@link OnboardingErrorRecord} targeting
 * `RECOVERY_REQUIRED`.
 *
 * @param result - Result returned by {@link runUpgrade}.
 * @param options - Scope, project ID, and required action names.
 * @returns Structured audit outcome with receipts and optional failure error.
 */
export function auditUpgradeResultForOnboarding(
  result: UpgradeResult,
  options: AuditUpgradeResultOptions,
): UpgradeAuditOutcome {
  const now = options.now ?? new Date().toISOString();
  const state = options.state ?? 'MIGRATE';
  const stage = state === 'MIGRATE' ? 'update_migrate' : 'organize';
  const receipts: OnboardingMigrationReceipt[] = [];
  let failureError: OnboardingErrorRecord | null = null;

  for (const action of result.actions) {
    const receiptStatus: 'applied' | 'skipped' | 'failed' =
      action.status === 'applied' ? 'applied' : action.status === 'skipped' ? 'skipped' : 'failed';
    const isAcceptable = receiptStatus !== 'failed';
    const receipt: OnboardingMigrationReceipt = {
      receiptId: `rcpt_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      scope: options.scope,
      projectId: options.projectId,
      kind: 'upgrade_action',
      action: action.action,
      status: receiptStatus,
      appliedCount: action.status === 'applied' ? 1 : 0,
      details: action.details,
      remedy: isAcceptable
        ? null
        : (action.fix ?? 'Run `cleo doctor` and `cleo upgrade` to resolve'),
      recordedAt: now,
    };
    receipts.push(receipt);

    if (!isAcceptable && failureError === null) {
      failureError = {
        code: 'E_UPGRADE_ACTION_FAILED',
        state,
        stage,
        message: `Required upgrade action '${action.action}' ended with status '${action.status}': ${action.details}`,
        remedy:
          action.fix ??
          'Inspect the failed upgrade action, fix it, and run `cleo launchpad resume`',
        recoverable: true,
        occurredAt: now,
      };
    }
  }

  for (const errMessage of result.errors) {
    const receipt: OnboardingMigrationReceipt = {
      receiptId: `rcpt_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      scope: options.scope,
      projectId: options.projectId,
      kind: 'upgrade_action',
      action: 'upgrade.error',
      status: 'failed',
      appliedCount: 0,
      details: errMessage,
      remedy: 'Resolve the reported upgrade error and run `cleo launchpad resume`',
      recordedAt: now,
    };
    receipts.push(receipt);
    if (failureError === null) {
      failureError = {
        code: 'E_UPGRADE_ERROR',
        state,
        stage,
        message: `Upgrade reported error: ${errMessage}`,
        remedy: 'Resolve the reported upgrade error and run `cleo launchpad resume`',
        recoverable: true,
        occurredAt: now,
      };
    }
  }

  if (options.requiredActions && options.requiredActions.length > 0) {
    const seen = new Set(
      result.actions
        .filter((a) => a.status === 'applied' || a.status === 'skipped')
        .map((a) => a.action),
    );
    for (const required of options.requiredActions) {
      if (!seen.has(required)) {
        const details = `Required upgrade action '${required}' was neither applied nor skipped`;
        receipts.push({
          receiptId: `rcpt_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
          scope: options.scope,
          projectId: options.projectId,
          kind: 'upgrade_action',
          action: required,
          status: 'failed',
          appliedCount: 0,
          details,
          remedy: `Run \`cleo upgrade\` and verify '${required}' succeeds before resuming`,
          recordedAt: now,
        });
        if (failureError === null) {
          failureError = {
            code: 'E_REQUIRED_UPGRADE_ACTION_MISSING',
            state,
            stage,
            message: details,
            remedy: `Run \`cleo upgrade\` and verify '${required}' succeeds before resuming`,
            recoverable: true,
            occurredAt: now,
          };
        }
      }
    }
  }

  if (!result.success && failureError === null) {
    failureError = {
      code: 'E_UPGRADE_UNSUCCESSFUL',
      state,
      stage,
      message: 'Upgrade reported success=false without a specific failed action',
      remedy: 'Run `cleo upgrade --diagnose` and retry with `cleo launchpad resume`',
      recoverable: true,
      occurredAt: now,
    };
  }

  return {
    ok: failureError === null,
    receipts,
    failureError,
  };
}

/** Result returned by a CLI update adapter invocation. */
export type CliUpdateAdapterOutcome =
  | { readonly kind: 'completed'; readonly newVersion: string }
  | { readonly kind: 'paused_for_restart'; readonly targetVersion: string; readonly reason: string }
  | { readonly kind: 'skipped'; readonly reason: string };

/** Result returned by an account/device enrolment adapter. */
export interface AccountDeviceAdapterOutcome {
  readonly organizationId?: string | null;
  readonly handoffSessionId?: string | null;
  readonly requiresTrialCheckout: boolean;
}

/** Result returned by a trial checkout adapter. */
export type TrialCheckoutAdapterOutcome =
  | { readonly kind: 'completed'; readonly entitlement: OnboardingEntitlementState }
  | { readonly kind: 'declined'; readonly reason?: string }
  | { readonly kind: 'pending'; readonly reason: string };

/** Injectable primitive adapters backing {@link OnboardingExecutor}. */
export interface OnboardingExecutorAdapters {
  /** Read-only DETECT probe adapter (defaults to {@link runOnboardingDetect}). */
  readonly detect?: (options: OnboardingDetectOptions) => Promise<OnboardingDetectReport>;
  /** Recovery backup creation adapter (defaults to `exportPortableBundle` for existing installs). */
  readonly createBackup?: (record: OnboardingRunRecord) => Promise<OnboardingBackupReceipt>;
  /** Recovery artifact verification adapter (defaults to manifest + hash verification). */
  readonly verifyRecovery?: (record: OnboardingRunRecord) => Promise<{
    readonly verified: boolean;
    readonly manifestHash: string | null;
    readonly reason?: string;
  }>;
  /** Optional explicit CLI update adapter. */
  readonly updateCli?: (record: OnboardingRunRecord) => Promise<CliUpdateAdapterOutcome>;
  /** Migration execution adapter (defaults to fail-closed `runUpgrade` audit per project). */
  readonly migrate?: (
    record: OnboardingRunRecord,
  ) => Promise<readonly OnboardingMigrationReceipt[]>;
  /** Local workspace organization adapter (defaults to global delivery repair + project organize). */
  readonly organize?: (
    record: OnboardingRunRecord,
  ) => Promise<readonly OnboardingMigrationReceipt[]>;
  /** Post-mutation local verification adapter (defaults to read-only re-detect). */
  readonly verifyLocal?: (
    record: OnboardingRunRecord,
  ) => Promise<{ readonly healthy: boolean; readonly details: string; readonly remedy?: string }>;
  /** Cleo Nexus device enrolment adapter. */
  readonly accountDevice?: (record: OnboardingRunRecord) => Promise<AccountDeviceAdapterOutcome>;
  /** Cleo Nexus trial checkout / entitlement poll adapter. */
  readonly trialCheckout?: (record: OnboardingRunRecord) => Promise<TrialCheckoutAdapterOutcome>;
  /** Cleo Nexus project link / consented restore-or-upload adapter. */
  readonly linkRestoreOrUpload?: (
    record: OnboardingRunRecord,
  ) => Promise<{ readonly details: string }>;
  /** Cleo Nexus end-to-end sync verification adapter. */
  readonly syncVerify?: (record: OnboardingRunRecord) => Promise<OnboardingSyncVerificationReceipt>;
}

/** Configuration for {@link createOnboardingExecutor}. */
export interface CreateOnboardingExecutorOptions {
  /** Atomic locked local run store under `<cleoHome>`. */
  readonly store: OnboardingRunStore;
  /** Optional override for `<cleoHome>` used by default backup/detect adapters. */
  readonly cleoHome?: string;
  /** Optional clock provider for deterministic golden-trace timestamps. */
  readonly now?: () => string;
  /** Optional adapter overrides for testing or custom runtime wiring. */
  readonly adapters?: OnboardingExecutorAdapters;
}

/** States where automated execution stops to await human/agent input or completion. */
const INTERACTIVE_OR_STOP_STATES: ReadonlySet<OnboardingRunRecord['state']> = new Set([
  'START',
  'OFFER_ONBOARDING',
  'LOCAL_UNCHANGED',
  'CHOOSE_AVENUE',
  'CONFIRM_PLAN',
  'SYNC_CHOICE',
  'INTRO',
  'COMPLETE',
  'PAUSED',
  'RECOVERY_REQUIRED',
  'CANCELLED',
  'PAUSED_SAFE',
]);

/** High-level executor coordinating state machine transitions, persistence, and core primitives. */
export interface OnboardingExecutor {
  /** Create and persist a new run in `START`. */
  startRun(input: CreateOnboardingRunInput): Promise<OnboardingRunRecord>;
  /** Apply one explicit event to a persisted run and atomically save the result. */
  dispatch(runId: string, event: OnboardingEvent): Promise<OnboardingTransitionResult>;
  /** Run strictly read-only DETECT from `START` (or `DETECT`) and persist the report. */
  executeDetect(runId: string, options?: OnboardingDetectOptions): Promise<OnboardingRunRecord>;
  /** Generate the unified PLAN from `PLAN` state and persist into `CONFIRM_PLAN`. */
  executePlan(runId: string, options?: BuildOnboardingPlanOptions): Promise<OnboardingRunRecord>;
  /** Execute the current automated state once, failing closed into `RECOVERY_REQUIRED` on error. */
  executeStep(runId: string): Promise<OnboardingRunRecord>;
  /** Advance automated states until hitting an interactive, paused, recovery, or terminal state. */
  runUntilInteractive(runId: string, maxSteps?: number): Promise<OnboardingRunRecord>;
}

/** Measure free disk space in bytes on the filesystem containing `targetDir`, or `null`. */
function measureFreeDiskBytes(targetDir: string): number | null {
  try {
    const stats = statfsSync(targetDir);
    return Number(stats.bavail ?? stats.bfree ?? 0) * Number(stats.bsize ?? 4096);
  } catch {
    return null;
  }
}

/**
 * Count real capture errors reported by a portable bundle export.
 *
 * Benign skips (`temp-path`, `duplicate-path`, `is-global-home`) do not block
 * onboarding; missing paths (`path-missing`), absent live stores
 * (`no-live-store`), or zero exported sections fail closed.
 *
 * @param exported - Result returned by {@link exportPortableBundle}.
 * @returns Non-negative capture error count (must be `0` to proceed).
 */
export function countBackupCaptureErrors(exported: PortableExportResult): number {
  const skipped = exported.machine?.skippedByReason;
  const missingOrUnreadable = (skipped?.['path-missing'] ?? 0) + (skipped?.['no-live-store'] ?? 0);
  const emptySections = exported.sections.length === 0 ? 1 : 0;
  return missingOrUnreadable + emptySections;
}

/** Default backup adapter reusing `exportPortableBundle` for existing installs. */
async function defaultCreateBackup(
  record: OnboardingRunRecord,
  cleoHome: string,
  now: string,
): Promise<OnboardingBackupReceipt> {
  const backupId = `bkp_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  if (record.detect?.installKind === 'fresh') {
    return {
      backupId,
      createdAt: now,
      scope: 'fresh_baseline',
      bundlePath: null,
      encrypted: false,
      manifestHash: null,
      verified: false,
      verifiedAt: null,
      captureErrorCount: 0,
      restoreHint: 'Fresh install baseline — no pre-existing stores required backup',
      freeDiskBytes: measureFreeDiskBytes(cleoHome),
      requiredDiskBytes: 0,
    };
  }

  const backupDir = join(cleoHome, 'onboarding', 'backups');
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const outputPath = join(backupDir, `${backupId}.cleo-backup.tar.gz`);
  const freeDiskBytes = measureFreeDiskBytes(backupDir);
  const exported = await exportPortableBundle({
    scope: 'machine',
    label: `onboarding-${record.runId}`,
    outputPath,
    cleoHome,
  });
  const bundleDigest = createHash('sha256').update(readFileSync(exported.bundlePath)).digest('hex');

  return {
    backupId,
    createdAt: now,
    scope: 'machine',
    bundlePath: exported.bundlePath,
    encrypted: exported.encrypted,
    manifestHash: `sha256:${bundleDigest}`,
    verified: false,
    verifiedAt: null,
    captureErrorCount: countBackupCaptureErrors(exported),
    restoreHint: `cleo backup import "${exported.bundlePath}"`,
    freeDiskBytes,
    requiredDiskBytes: exported.size,
  };
}

/** Default recovery verification adapter validating bundle presence and manifest hash. */
async function defaultVerifyRecovery(record: OnboardingRunRecord): Promise<{
  readonly verified: boolean;
  readonly manifestHash: string | null;
  readonly reason?: string;
}> {
  const receipt = record.backupReceipt;
  if (receipt === null) {
    return { verified: false, manifestHash: null, reason: 'No backup receipt recorded' };
  }
  if (receipt.captureErrorCount > 0) {
    return {
      verified: false,
      manifestHash: receipt.manifestHash,
      reason: `Backup recorded ${receipt.captureErrorCount} capture error(s)`,
    };
  }
  if (receipt.scope === 'fresh_baseline') {
    return { verified: true, manifestHash: null };
  }
  if (!receipt.bundlePath || !existsSync(receipt.bundlePath)) {
    return {
      verified: false,
      manifestHash: receipt.manifestHash,
      reason: `Backup archive missing at ${receipt.bundlePath ?? '(none)'}`,
    };
  }
  const bundleBytes = readFileSync(receipt.bundlePath);
  const actualDigest = `sha256:${createHash('sha256').update(bundleBytes).digest('hex')}`;
  if (receipt.manifestHash && receipt.manifestHash !== actualDigest) {
    return {
      verified: false,
      manifestHash: actualDigest,
      reason: 'Backup archive digest mismatch',
    };
  }
  if (!receipt.encrypted) {
    const tarBuf = gunzipSync(bundleBytes);
    const rawManifest = extractManifestFromTar(tarBuf);
    if (!rawManifest) {
      return {
        verified: false,
        manifestHash: actualDigest,
        reason: 'Backup archive is missing manifest.json',
      };
    }
    const parsedManifest = JSON.parse(rawManifest) as Record<string, unknown>;
    if (!verifyManifestHash(rawManifest, parsedManifest)) {
      return {
        verified: false,
        manifestHash: actualDigest,
        reason: 'Backup manifest hash mismatch',
      };
    }
  }
  return { verified: true, manifestHash: receipt.manifestHash ?? actualDigest };
}

/**
 * Default migration adapter migrating global scope first (even when 0 projects
 * are registered), then orchestrating `runUpgrade` fail-closed per detected project.
 */
async function defaultMigrate(
  record: OnboardingRunRecord,
  cleoHome: string,
  now: string,
): Promise<readonly OnboardingMigrationReceipt[]> {
  if (record.detect?.installKind === 'fresh') {
    return [
      {
        receiptId: `rcpt_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        scope: 'global',
        projectId: null,
        kind: 'noop',
        action: 'migrate.fresh_noop',
        status: 'skipped',
        appliedCount: 0,
        details: 'Fresh install: no legacy migrations required',
        remedy: null,
        recordedAt: now,
      },
    ];
  }

  const receipts: OnboardingMigrationReceipt[] = [];
  const globalPending = record.detect?.globalPendingMigrations ?? 0;
  const globalDbPath = resolveDualScopeDbPath('global', undefined, cleoHome);
  try {
    const globalHandle = await openDualScopeDbAtPath('global', globalDbPath, undefined, {
      dedicated: true,
    });
    try {
      receipts.push({
        receiptId: `rcpt_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        scope: 'global',
        projectId: null,
        kind: 'schema_migration',
        action: 'migrate.global_store',
        status: globalPending > 0 ? 'applied' : 'skipped',
        appliedCount: globalPending,
        details:
          globalPending > 0
            ? `Applied ${globalPending} pending global store migration(s)`
            : 'Global store schema already up to date',
        remedy: null,
        recordedAt: now,
      });
    } finally {
      await globalHandle.close();
    }
  } catch (err) {
    receipts.push({
      receiptId: `rcpt_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      scope: 'global',
      projectId: null,
      kind: 'schema_migration',
      action: 'migrate.global_store',
      status: 'failed',
      appliedCount: 0,
      details: `Global store migration failed: ${err instanceof Error ? err.message : String(err)}`,
      remedy: 'Run `cleo doctor migrations` and restore from backup if needed',
      recordedAt: now,
    });
    return receipts;
  }

  const projects = record.detect?.projects ?? [];
  for (const project of projects) {
    if (!project.localPath || !project.initialized) continue;
    const upgradeResult = await runUpgrade({
      cwd: project.localPath,
      dryRun: false,
      autoMigrate: true,
    });
    const audit = auditUpgradeResultForOnboarding(upgradeResult, {
      scope: 'project',
      projectId: project.projectId,
      state: 'MIGRATE',
      now,
    });
    receipts.push(...audit.receipts);
    if (!audit.ok) {
      // Fail-closed: stop on first failing project so remaining projects are untouched.
      break;
    }
  }
  return receipts;
}

/** Default organize adapter repairing global delivery when needed. */
async function defaultOrganize(
  record: OnboardingRunRecord,
  cleoHome: string,
  now: string,
): Promise<readonly OnboardingMigrationReceipt[]> {
  const receipts: OnboardingMigrationReceipt[] = [];
  if (record.detect && !record.detect.globalDeliveryHealthy) {
    const { receipt: deliveryReceipt } = await repairGlobalDelivery({ canonicalTarget: cleoHome });
    const failed = deliveryReceipt.phase === 'failed';
    receipts.push({
      receiptId: deliveryReceipt.receiptId,
      scope: 'global',
      projectId: null,
      kind: 'organize',
      action: 'organize.global_delivery',
      status: failed ? 'failed' : 'applied',
      appliedCount: failed
        ? 0
        : deliveryReceipt.skills.filter((s) => s.action !== 'skipped').length,
      details: failed
        ? (deliveryReceipt.error ?? 'Global delivery repair failed')
        : `Global delivery repaired (${deliveryReceipt.skills.length} skill entry/entries checked)`,
      remedy: failed
        ? 'Run `cleo doctor global-delivery --repair` and retry `cleo launchpad resume`'
        : null,
      recordedAt: now,
    });
  } else {
    receipts.push({
      receiptId: `rcpt_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      scope: 'global',
      projectId: null,
      kind: 'organize',
      action: 'organize.global_delivery',
      status: 'skipped',
      appliedCount: 0,
      details: 'Global delivery already healthy',
      remedy: null,
      recordedAt: now,
    });
  }
  return receipts;
}

/** Default post-mutation local verification adapter using read-only DETECT. */
async function defaultVerifyLocal(
  record: OnboardingRunRecord,
  cleoHome: string,
  detectFn: (options: OnboardingDetectOptions) => Promise<OnboardingDetectReport>,
): Promise<{ readonly healthy: boolean; readonly details: string; readonly remedy?: string }> {
  const freshReport = await detectFn({
    cleoHome,
    installedVersion: record.installedVersion,
    projectRoot: record.detect?.projects[0]?.localPath,
  });
  const unmigratedProjects = freshReport.projects.filter((p) => p.pendingMigrations > 0);
  if (freshReport.globalPendingMigrations > 0 || unmigratedProjects.length > 0) {
    return {
      healthy: false,
      details: `Pending migrations remain (global=${freshReport.globalPendingMigrations}, projects=${unmigratedProjects.length})`,
      remedy: 'Run `cleo doctor migrations` and retry `cleo launchpad resume`',
    };
  }
  if (freshReport.warnings.length > 0) {
    return {
      healthy: false,
      details: `Local verification detected ${freshReport.warnings.length} diagnostic warning(s): ${freshReport.warnings.join('; ')}`,
      remedy: 'Resolve the reported diagnostic warnings and retry `cleo launchpad resume`',
    };
  }
  return {
    healthy: true,
    details: `Verified local CLEO (${freshReport.projects.length} project(s), global migrations=0)`,
  };
}

/**
 * Create a fail-closed {@link OnboardingExecutor} backed by an atomic {@link OnboardingRunStore}.
 *
 * @param options - Store, clock, and optional adapter overrides.
 * @returns Configured {@link OnboardingExecutor}.
 */
export function createOnboardingExecutor(
  options: CreateOnboardingExecutorOptions,
): OnboardingExecutor {
  const { store } = options;
  const cleoHome = options.cleoHome ?? getCleoHome();
  const clock = options.now ?? (() => new Date().toISOString());
  const adapters = options.adapters ?? {};
  const detectAdapter = adapters.detect ?? runOnboardingDetect;

  async function requireRun(runId: string): Promise<OnboardingRunRecord> {
    const existing = await store.loadRun(runId);
    if (existing === null) {
      throw new Error(`Onboarding run '${runId}' not found`);
    }
    return existing;
  }

  async function dispatch(
    runId: string,
    event: OnboardingEvent,
  ): Promise<OnboardingTransitionResult> {
    const outcomeBox: { value: OnboardingTransitionResult | null } = { value: null };
    const saved = await store.updateRun(runId, (current) => {
      const res = transitionOnboardingRun(current, event, clock());
      outcomeBox.value = res;
      return res.ok ? res.record : current;
    });
    if (outcomeBox.value === null) {
      throw new Error(`Onboarding run '${runId}' transition did not execute`);
    }
    const finalOutcome = outcomeBox.value;
    if (!finalOutcome.ok) return finalOutcome;
    return { ok: true, record: saved, trace: finalOutcome.trace };
  }

  async function failIntoRecovery(
    runId: string,
    code: string,
    message: string,
    remedy: string,
  ): Promise<OnboardingRunRecord> {
    const safeMessage =
      findSecretInPayload(message) !== null
        ? 'Operation failed with redacted sensitive error detail'
        : message;
    const safeRemedy =
      findSecretInPayload(remedy) !== null
        ? 'Check credentials and retry with `cleo launchpad resume`'
        : remedy;
    const outcomeBox: { value: OnboardingTransitionResult | null } = { value: null };
    const saved = await store.updateRun(runId, (current) => {
      const ts = clock();
      const error: OnboardingErrorRecord = {
        code,
        state: current.state,
        stage: resolveVisualStage(current.state, current.resumeState),
        message: safeMessage,
        remedy: safeRemedy,
        recoverable: true,
        occurredAt: ts,
      };
      const res = transitionOnboardingRun(current, { type: 'FAIL', error }, ts);
      outcomeBox.value = res;
      return res.ok ? res.record : current;
    });
    if (outcomeBox.value === null) {
      throw new Error(`Failed to enter RECOVERY_REQUIRED for '${runId}': no transition outcome`);
    }
    const finalOutcome = outcomeBox.value;
    if (!finalOutcome.ok) {
      throw new Error(
        `Failed to enter RECOVERY_REQUIRED (${finalOutcome.code}): ${finalOutcome.message}`,
      );
    }
    return saved;
  }

  async function dispatchOrRecover(
    runId: string,
    event: OnboardingEvent,
    remedy: string,
  ): Promise<OnboardingRunRecord> {
    const res = await dispatch(runId, event);
    if (res.ok) return res.record;
    return failIntoRecovery(runId, res.code, res.message, remedy);
  }

  async function executeDetect(
    runId: string,
    detectOptions: OnboardingDetectOptions = {},
  ): Promise<OnboardingRunRecord> {
    let current = await requireRun(runId);
    if (current.state === 'START') {
      const started = await dispatch(runId, { type: 'BEGIN_DETECT' });
      if (!started.ok) {
        throw new Error(`Could not enter DETECT: ${started.message}`);
      }
      current = started.record;
    }
    if (current.state !== 'DETECT') {
      throw new Error(`executeDetect requires START or DETECT state, got ${current.state}`);
    }
    try {
      const report = await detectAdapter({
        cleoHome,
        installedVersion: current.installedVersion,
        now: clock(),
        ...detectOptions,
      });
      const completed = await dispatch(runId, { type: 'DETECT_COMPLETED', report });
      if (!completed.ok) {
        throw new Error(`DETECT_COMPLETED rejected (${completed.code}): ${completed.message}`);
      }
      return completed.record;
    } catch (err) {
      return failIntoRecovery(
        runId,
        'E_DETECT_FAILED',
        `Read-only DETECT failed: ${err instanceof Error ? err.message : String(err)}`,
        'Check directory permissions and rerun `cleo launchpad resume`',
      );
    }
  }

  async function executePlan(
    runId: string,
    planOptions: BuildOnboardingPlanOptions = {},
  ): Promise<OnboardingRunRecord> {
    const current = await requireRun(runId);
    if (current.state !== 'PLAN') {
      throw new Error(`executePlan requires PLAN state, got ${current.state}`);
    }
    if (current.detect === null) {
      return failIntoRecovery(
        runId,
        'E_PLAN_MISSING_DETECT',
        'Cannot generate plan without a completed DETECT report',
        'Retry DETECT with `cleo launchpad resume`',
      );
    }
    const plan = buildOnboardingPlan(current.detect, {
      now: clock(),
      ...planOptions,
    });
    const res = await dispatch(runId, { type: 'PLAN_READY', plan });
    if (!res.ok) {
      throw new Error(`PLAN_READY rejected (${res.code}): ${res.message}`);
    }
    return res.record;
  }

  async function executeStep(runId: string): Promise<OnboardingRunRecord> {
    const current = await requireRun(runId);
    if (isOnboardingTerminalState(current.state)) {
      return current;
    }
    const ts = clock();

    // Safe-by-default entry gate: never invoke any post-backup adapter unless
    // a verified recovery backup exists, and never invoke post-VERIFY_LOCAL
    // adapters unless VERIFY_LOCAL passed in this run.
    if (requiresVerifiedRecovery(current.state) && !hasVerifiedRecovery(current)) {
      return failIntoRecovery(
        runId,
        'E_RECOVERY_GATE_UNMET',
        `Blocked executing ${current.state}: verified recovery backup is required`,
        'Complete BACKUP and VERIFY_RECOVERY before resuming (`cleo launchpad resume`)',
      );
    }
    if (requiresVerifiedLocal(current.state) && !hasVerifiedLocalInRun(current)) {
      return failIntoRecovery(
        runId,
        'E_RECOVERY_GATE_UNMET',
        `Blocked executing ${current.state}: VERIFY_LOCAL must pass in this run first`,
        'Complete local verification before continuing (`cleo launchpad resume`)',
      );
    }

    switch (current.state) {
      case 'DETECT':
        return executeDetect(runId);

      case 'PLAN':
        return executePlan(runId);

      case 'BACKUP': {
        try {
          const receipt = adapters.createBackup
            ? await adapters.createBackup(current)
            : await defaultCreateBackup(current, cleoHome, ts);
          return dispatchOrRecover(
            runId,
            { type: 'BACKUP_COMPLETED', receipt },
            'Resolve backup issues and retry `cleo launchpad resume`',
          );
        } catch (err) {
          return failIntoRecovery(
            runId,
            'E_BACKUP_FAILED',
            `Recovery backup failed: ${err instanceof Error ? err.message : String(err)}`,
            'Ensure sufficient free disk space and readable stores, then run `cleo launchpad resume`',
          );
        }
      }

      case 'VERIFY_RECOVERY': {
        try {
          const check = adapters.verifyRecovery
            ? await adapters.verifyRecovery(current)
            : await defaultVerifyRecovery(current);
          if (!check.verified) {
            return failIntoRecovery(
              runId,
              'E_VERIFY_RECOVERY_FAILED',
              check.reason ?? 'Recovery backup failed verification',
              'Re-run backup before allowing any migration (`cleo launchpad resume`)',
            );
          }
          return dispatchOrRecover(
            runId,
            {
              type: 'VERIFY_RECOVERY_PASSED',
              verifiedAt: clock(),
              manifestHash: check.manifestHash,
            },
            'Re-run backup before allowing any migration (`cleo launchpad resume`)',
          );
        } catch (err) {
          return failIntoRecovery(
            runId,
            'E_VERIFY_RECOVERY_FAILED',
            `Recovery verification threw: ${err instanceof Error ? err.message : String(err)}`,
            'Inspect backup integrity and retry `cleo launchpad resume`',
          );
        }
      }

      case 'UPDATE_CLI': {
        const shouldUpdate = Boolean(current.plan?.willUpdateCli && current.targetVersion);
        if (!shouldUpdate) {
          return dispatchOrRecover(
            runId,
            {
              type: 'UPDATE_CLI_SKIPPED',
              reason: 'CLI already at target version or update not selected',
            },
            'Verify recovery backup first and retry `cleo launchpad resume`',
          );
        }

        const targetVersion =
          current.targetVersion ?? current.plan?.targetVersion ?? current.installedVersion;
        const started = await dispatch(runId, { type: 'UPDATE_CLI_STARTED', targetVersion });
        if (!started.ok) {
          return failIntoRecovery(
            runId,
            started.code,
            started.message,
            'Complete verified recovery backup before updating CLI',
          );
        }

        if (!adapters.updateCli) {
          return dispatchOrRecover(
            runId,
            {
              type: 'PAUSE',
              reason: `Awaiting CLI self-update to ${targetVersion} and restart`,
              awaitKind: 'cli_restart',
            },
            'Resume update with `cleo launchpad resume` after CLI restart',
          );
        }

        try {
          const outcome = await adapters.updateCli(started.record);
          if (outcome.kind === 'completed') {
            return dispatchOrRecover(
              runId,
              {
                type: 'UPDATE_CLI_COMPLETED',
                newVersion: outcome.newVersion,
              },
              'Re-run `cleo self-update` or resume with `cleo launchpad resume`',
            );
          }
          if (outcome.kind === 'paused_for_restart') {
            return dispatchOrRecover(
              runId,
              {
                type: 'PAUSE',
                reason: outcome.reason,
                awaitKind: 'cli_restart',
              },
              'Restart CLI and resume with `cleo launchpad resume`',
            );
          }
          return dispatchOrRecover(
            runId,
            {
              type: 'UPDATE_CLI_SKIPPED',
              reason: outcome.reason,
            },
            'Verify recovery backup and retry `cleo launchpad resume`',
          );
        } catch (err) {
          return failIntoRecovery(
            runId,
            'E_UPDATE_CLI_FAILED',
            `CLI update interrupted or failed: ${err instanceof Error ? err.message : String(err)}`,
            'Re-run `cleo self-update` or resume with `cleo launchpad resume`',
          );
        }
      }

      case 'MIGRATE': {
        try {
          const receipts = adapters.migrate
            ? await adapters.migrate(current)
            : await defaultMigrate(current, cleoHome, ts);
          return dispatchOrRecover(
            runId,
            { type: 'MIGRATE_COMPLETED', receipts },
            'Inspect migration receipts and retry `cleo launchpad resume`',
          );
        } catch (err) {
          return failIntoRecovery(
            runId,
            'E_MIGRATE_FAILED',
            `Store migration failed: ${err instanceof Error ? err.message : String(err)}`,
            'Inspect `cleo doctor migrations` and restore from backup if needed',
          );
        }
      }

      case 'ORGANIZE': {
        try {
          const receipts = adapters.organize
            ? await adapters.organize(current)
            : await defaultOrganize(current, cleoHome, ts);
          return dispatchOrRecover(
            runId,
            { type: 'ORGANIZE_COMPLETED', receipts },
            'Inspect organize receipts and retry `cleo launchpad resume`',
          );
        } catch (err) {
          return failIntoRecovery(
            runId,
            'E_ORGANIZE_FAILED',
            `Workspace organization failed: ${err instanceof Error ? err.message : String(err)}`,
            'Run `cleo doctor global-delivery` and retry `cleo launchpad resume`',
          );
        }
      }

      case 'VERIFY_LOCAL': {
        try {
          const verification = adapters.verifyLocal
            ? await adapters.verifyLocal(current)
            : await defaultVerifyLocal(current, cleoHome, detectAdapter);
          if (!verification.healthy) {
            return failIntoRecovery(
              runId,
              'E_VERIFY_LOCAL_FAILED',
              verification.details,
              verification.remedy ?? 'Run `cleo doctor` and retry `cleo launchpad resume`',
            );
          }
          return dispatchOrRecover(
            runId,
            {
              type: 'VERIFY_LOCAL_PASSED',
              details: verification.details,
            },
            'Inspect local verification output and retry `cleo launchpad resume`',
          );
        } catch (err) {
          return failIntoRecovery(
            runId,
            'E_VERIFY_LOCAL_FAILED',
            `Local verification threw: ${err instanceof Error ? err.message : String(err)}`,
            'Run `cleo doctor` and retry `cleo launchpad resume`',
          );
        }
      }

      case 'LOCAL_READY': {
        return dispatchOrRecover(
          runId,
          { type: 'LOCAL_READY_CONFIRMED' },
          'Retry confirming local readiness with `cleo launchpad resume`',
        );
      }

      case 'ACCOUNT_DEVICE': {
        if (!adapters.accountDevice) {
          return dispatchOrRecover(
            runId,
            {
              type: 'PAUSE',
              reason: 'Awaiting Cleo Nexus device sign-in in browser',
              awaitKind: 'browser',
            },
            'Complete browser device sign-in and run `cleo launchpad resume`',
          );
        }
        try {
          const outcome = await adapters.accountDevice(current);
          return dispatchOrRecover(
            runId,
            {
              type: 'ACCOUNT_DEVICE_LINKED',
              organizationId: outcome.organizationId ?? null,
              handoffSessionId: outcome.handoffSessionId ?? null,
              requiresTrialCheckout: outcome.requiresTrialCheckout,
            },
            'Ensure device enrolment payload is secret-free and retry `cleo launchpad resume`',
          );
        } catch (err) {
          return failIntoRecovery(
            runId,
            'E_ACCOUNT_DEVICE_FAILED',
            `Device enrolment failed: ${err instanceof Error ? err.message : String(err)}`,
            'Run `cleo login nexus` or switch to Local only with `cleo launchpad resume`',
          );
        }
      }

      case 'TRIAL_CHECKOUT': {
        if (!adapters.trialCheckout) {
          return dispatchOrRecover(
            runId,
            {
              type: 'PAUSE',
              reason: 'Awaiting Cleo Nexus trial checkout completion in browser',
              awaitKind: 'browser',
            },
            'Complete checkout in browser or decline trial to remain Local only',
          );
        }
        try {
          const outcome = await adapters.trialCheckout(current);
          if (outcome.kind === 'completed') {
            return dispatchOrRecover(
              runId,
              {
                type: 'TRIAL_CHECKOUT_COMPLETED',
                entitlement: outcome.entitlement,
              },
              'Verify entitlement status is secret-free and retry `cleo launchpad resume`',
            );
          }
          if (outcome.kind === 'declined') {
            return dispatchOrRecover(
              runId,
              {
                type: 'TRIAL_CHECKOUT_DECLINED',
                reason: outcome.reason,
              },
              'Return to SYNC_CHOICE and select Local only or retry cloud sync',
            );
          }
          return dispatchOrRecover(
            runId,
            {
              type: 'PAUSE',
              reason: outcome.reason,
              awaitKind: 'browser',
            },
            'Complete checkout in browser and run `cleo launchpad resume`',
          );
        } catch (err) {
          return failIntoRecovery(
            runId,
            'E_TRIAL_CHECKOUT_FAILED',
            `Trial checkout check failed: ${err instanceof Error ? err.message : String(err)}`,
            'Retry entitlement verification or decline trial to remain Local only',
          );
        }
      }

      case 'LINK_RESTORE_OR_UPLOAD': {
        if (!adapters.linkRestoreOrUpload) {
          return dispatchOrRecover(
            runId,
            {
              type: 'PAUSE',
              reason: 'Awaiting explicit project link / initial sync confirmation',
              awaitKind: 'user',
            },
            'Confirm project link or initial sync choice and run `cleo launchpad resume`',
          );
        }
        try {
          const outcome = await adapters.linkRestoreOrUpload(current);
          return dispatchOrRecover(
            runId,
            {
              type: 'LINK_RESTORE_OR_UPLOAD_COMPLETED',
              details: outcome.details,
            },
            'Inspect cloud link details and retry `cleo launchpad resume`',
          );
        } catch (err) {
          return failIntoRecovery(
            runId,
            'E_CLOUD_LINK_FAILED',
            `Project link/upload failed: ${err instanceof Error ? err.message : String(err)}`,
            'Run `cleo cloud status` and retry `cleo launchpad resume`',
          );
        }
      }

      case 'SYNC_VERIFY': {
        if (!adapters.syncVerify) {
          return dispatchOrRecover(
            runId,
            {
              type: 'PAUSE',
              reason: 'Awaiting cloud sync verification',
              awaitKind: 'user',
            },
            'Run `cleo cloud verify` and resume with `cleo launchpad resume`',
          );
        }
        try {
          const receipt = await adapters.syncVerify(current);
          return dispatchOrRecover(
            runId,
            { type: 'SYNC_VERIFY_PASSED', receipt },
            'Run `cleo cloud verify` and retry `cleo launchpad resume`',
          );
        } catch (err) {
          return failIntoRecovery(
            runId,
            'E_SYNC_VERIFY_FAILED',
            `Sync verification failed: ${err instanceof Error ? err.message : String(err)}`,
            'Run `cleo cloud verify` and retry `cleo launchpad resume`',
          );
        }
      }

      default:
        return current;
    }
  }

  async function runUntilInteractive(runId: string, maxSteps = 20): Promise<OnboardingRunRecord> {
    let record = await requireRun(runId);
    for (let step = 0; step < maxSteps; step++) {
      if (INTERACTIVE_OR_STOP_STATES.has(record.state)) {
        return record;
      }
      const next = await executeStep(runId);
      if (next.state === record.state && next.events.length === record.events.length) {
        return next;
      }
      record = next;
    }
    return record;
  }

  return {
    async startRun(input: CreateOnboardingRunInput): Promise<OnboardingRunRecord> {
      const initial = createInitialRunRecord({
        ...input,
        now: input.now ?? clock(),
      });
      return store.saveRun(initial);
    },
    dispatch,
    executeDetect,
    executePlan,
    executeStep,
    runUntilInteractive,
  };
}
