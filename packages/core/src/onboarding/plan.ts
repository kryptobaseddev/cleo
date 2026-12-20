/**
 * PLAN builder for CLEO Launchpad onboarding (D11298, T15313).
 *
 * Generates the **exact same ordered stage/step skeleton** for both fresh and
 * existing installs (Audit C §6.2 rule 3, AC3). Fresh installs keep the
 * identical backbone with migration/exodus/legacy branches explicitly marked
 * `disposition: 'noop'` so there is never a split between "new user" and
 * "upgrade" wizards.
 *
 * @module core/onboarding/plan
 * @task T15313
 * @epic T15310
 */

import { randomUUID } from 'node:crypto';
import type {
  OnboardingDetectReport,
  OnboardingPlan,
  OnboardingPlanStep,
} from '@cleocode/contracts/onboarding.js';

/** Options controlling plan generation. */
export interface BuildOnboardingPlanOptions {
  /** Whether the user opted in to updating the CLI package (defaults to `report.update.updateAvailable`). */
  readonly updateCli?: boolean;
  /** Optional explicit plan identifier for deterministic tests. */
  readonly planId?: string;
  /** Optional ISO timestamp for deterministic tests. */
  readonly now?: string;
}

/**
 * Build a deterministic {@link OnboardingPlan} from a read-only {@link OnboardingDetectReport}.
 *
 * Invariant (AC3): `steps.map(s => [s.stage, s.state, s.action])` is **identical**
 * whether `report.installKind` is `'fresh'` or `'existing'`. Fresh installs mark
 * backup, exodus, schema migration, and legacy JSON import as `disposition: 'noop'`.
 *
 * @param report - Read-only environment report from {@link runOnboardingDetect}.
 * @param options - Optional CLI update toggle and deterministic metadata.
 * @returns Generated {@link OnboardingPlan}.
 */
export function buildOnboardingPlan(
  report: OnboardingDetectReport,
  options: BuildOnboardingPlanOptions = {},
): OnboardingPlan {
  const now = options.now ?? new Date().toISOString();
  const planId = options.planId ?? `plan_${randomUUID().replace(/-/g, '')}`;
  const isFresh = report.installKind === 'fresh';
  const projectIds = report.projects.map((p) => p.projectId);

  const willUpdateCli =
    Boolean(options.updateCli ?? report.update.updateAvailable) &&
    report.update.updateAvailable &&
    report.update.targetVersion !== null;
  const targetVersion =
    willUpdateCli && report.update.targetVersion !== null
      ? report.update.targetVersion
      : report.update.installedVersion;

  const projectsNeedingSchema = report.projects.filter((p) => p.pendingMigrations > 0);
  const projectsNeedingLegacyJson = report.projects.filter((p) => p.hasLegacyJson);
  const totalPendingMigrations =
    report.globalPendingMigrations +
    projectsNeedingSchema.reduce((sum, p) => sum + p.pendingMigrations, 0);
  const needsSchemaMigration = !isFresh && totalPendingMigrations > 0;
  const needsExodus = !isFresh && report.exodusNeeded;
  const needsLegacyJsonImport = !isFresh && projectsNeedingLegacyJson.length > 0;

  const steps: OnboardingPlanStep[] = [
    // Stage 1: Detect
    {
      stage: 'detect',
      state: 'DETECT',
      action: 'detect.environment',
      disposition: 'required',
      summary: `Scanned ${report.installKind} install (${report.update.installedVersion}, ${projectIds.length} project(s), ${report.providers.filter((p) => p.installed).length} installed provider(s))`,
      projectIds,
      mutatesState: false,
    },
    // Stage 2: Back up & verify recovery
    {
      stage: 'backup',
      state: 'BACKUP',
      action: 'backup.create',
      disposition: isFresh ? 'noop' : 'required',
      summary: isFresh
        ? 'No-op on fresh install: record verified empty baseline receipt'
        : `Create encrypted machine portable backup covering global home and ${projectIds.length} project(s)`,
      projectIds,
      mutatesState: false,
    },
    {
      stage: 'backup',
      state: 'VERIFY_RECOVERY',
      action: 'backup.verify',
      disposition: isFresh ? 'noop' : 'required',
      summary: isFresh
        ? 'No-op on fresh install: confirm fresh-baseline recovery receipt'
        : 'Verify backup manifest hash, checksums, and zero capture errors before any mutation',
      mutatesState: false,
    },
    // Stage 3: Update & migrate (always present; no-op branches on fresh install)
    {
      stage: 'update_migrate',
      state: 'UPDATE_CLI',
      action: 'cli.self_update',
      disposition: willUpdateCli ? 'required' : 'noop',
      summary: willUpdateCli
        ? `Update @cleocode/cleo from ${report.update.installedVersion} to ${targetVersion} and resume with new CLI`
        : `No-op: CLI stays at ${report.update.installedVersion}`,
      mutatesState: willUpdateCli,
    },
    {
      stage: 'update_migrate',
      state: 'MIGRATE',
      action: 'migrate.exodus',
      disposition: needsExodus ? 'required' : 'noop',
      summary: needsExodus
        ? 'Consolidate legacy per-domain SQLite stores into dual-scope cleo.db with parity verification'
        : 'No-op: no legacy six-store exodus consolidation required',
      projectIds,
      mutatesState: needsExodus,
    },
    {
      stage: 'update_migrate',
      state: 'MIGRATE',
      action: 'migrate.legacy_json',
      disposition: needsLegacyJsonImport ? 'required' : 'noop',
      summary: needsLegacyJsonImport
        ? `Import legacy JSON stores into SQLite for ${projectsNeedingLegacyJson.length} project(s)`
        : 'No-op: no legacy JSON task/session files require import',
      projectIds: projectsNeedingLegacyJson.map((p) => p.projectId),
      mutatesState: needsLegacyJsonImport,
    },
    {
      stage: 'update_migrate',
      state: 'MIGRATE',
      action: 'migrate.schema',
      disposition: needsSchemaMigration ? 'required' : 'noop',
      summary: needsSchemaMigration
        ? `Apply ${totalPendingMigrations} pending consolidated migration(s) with pre-migration snapshots`
        : 'No-op: all consolidated store schemas are up to date (or fresh)',
      projectIds: projectsNeedingSchema.map((p) => p.projectId),
      mutatesState: needsSchemaMigration,
    },
    // Stage 4: Organize & verify local
    {
      stage: 'organize',
      state: 'ORGANIZE',
      action: 'organize.workspace',
      disposition: 'required',
      summary: isFresh
        ? 'Initialize global delivery, project structure, and provider instructions/skills'
        : 'Reconcile global delivery, project identities, upgrade actions, providers, and legacy receipts',
      projectIds,
      mutatesState: true,
    },
    {
      stage: 'organize',
      state: 'VERIFY_LOCAL',
      action: 'verify.local',
      disposition: 'required',
      summary:
        'Verify local SQLite stores, global delivery, and project readiness via read-only probes',
      projectIds,
      mutatesState: false,
    },
    // Stage 5: Choose local vs cloud
    {
      stage: 'sync_choice',
      state: 'SYNC_CHOICE',
      action: 'sync.choose',
      disposition: 'required',
      summary:
        'Prompt user to stay Local only or enable Cleo Nexus cloud sync with explicit consent',
      mutatesState: false,
    },
    // Stage 6: Account / Trial (optional; skipped on local-only)
    {
      stage: 'account_trial',
      state: 'ACCOUNT_DEVICE',
      action: 'cloud.account_device',
      disposition: 'optional',
      summary: 'Sign in and enrol this device with Cleo Nexus (skipped if Local only)',
      mutatesState: false,
    },
    {
      stage: 'account_trial',
      state: 'TRIAL_CHECKOUT',
      action: 'cloud.trial_checkout',
      disposition: 'optional',
      summary: 'Complete web trial checkout if required; declining returns safely to SYNC_CHOICE',
      mutatesState: false,
    },
    {
      stage: 'account_trial',
      state: 'LINK_RESTORE_OR_UPLOAD',
      action: 'cloud.link_or_sync',
      disposition: 'optional',
      summary:
        'Link projects and run consented initial upload or restore (never unattended overwrite)',
      projectIds,
      mutatesState: true,
    },
    // Stage 7: Verify sync (optional; skipped on local-only)
    {
      stage: 'verify_sync',
      state: 'SYNC_VERIFY',
      action: 'cloud.verify_sync',
      disposition: 'optional',
      summary:
        'Verify remote head, zero conflicts, and recovery key before marking cloud sync complete',
      mutatesState: false,
    },
    // Stage 8: Intro
    {
      stage: 'intro',
      state: 'INTRO',
      action: 'intro.present',
      disposition: 'required',
      summary: 'Present actionable next steps for local CLEO (and Nexus PWA bookmark when synced)',
      mutatesState: false,
    },
  ];

  return {
    planId,
    generatedAt: now,
    installKind: report.installKind,
    installedVersion: report.update.installedVersion,
    targetVersion,
    willUpdateCli,
    projectIds,
    steps,
  };
}
