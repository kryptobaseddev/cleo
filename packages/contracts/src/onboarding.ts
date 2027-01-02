/**
 * Shared CLEO Launchpad onboarding contracts (D11298, T15313).
 *
 * Defines the canonical state machine states, 8-stage visual progress model,
 * event union, receipts, secret-free entitlement state, and persistent run
 * record schema shared across `@cleocode/core`, CLI (`cleo launchpad`),
 * AI-guided onboarding, and Studio (`/launchpad`).
 *
 * Strictly types, const tables, Zod schemas, and type guards (Gate 10).
 *
 * @module contracts/onboarding
 * @task T15313
 * @epic T15310
 */

import { z } from 'zod';

/** Schema version for persisted onboarding run records and preference files. */
export const ONBOARDING_RUN_SCHEMA_VERSION = 1 as const;

/**
 * All valid states of the CLEO Launchpad onboarding state machine (Audit C §6.2).
 *
 * Linear backbone:
 * `START -> DETECT -> OFFER_ONBOARDING -> CHOOSE_AVENUE -> PLAN -> CONFIRM_PLAN
 *  -> BACKUP -> VERIFY_RECOVERY -> UPDATE_CLI -> MIGRATE -> ORGANIZE
 *  -> VERIFY_LOCAL -> SYNC_CHOICE -> (LOCAL_READY | ACCOUNT_DEVICE
 *  -> TRIAL_CHECKOUT -> LINK_RESTORE_OR_UPLOAD -> SYNC_VERIFY) -> INTRO -> COMPLETE`
 *
 * Side states:
 * - `LOCAL_UNCHANGED`: user declined onboarding at `OFFER_ONBOARDING`
 * - `PAUSED`: paused awaiting user, browser, lock, or post-update CLI restart
 * - `RECOVERY_REQUIRED`: fail-closed error stop with explicit remedy
 * - `CANCELLED`: cancelled before any mutating state ran
 * - `PAUSED_SAFE`: cancelled after a mutation ran (never claims unperformed rollback)
 */
export const ONBOARDING_STATES = [
  'START',
  'DETECT',
  'OFFER_ONBOARDING',
  'LOCAL_UNCHANGED',
  'CHOOSE_AVENUE',
  'PLAN',
  'CONFIRM_PLAN',
  'BACKUP',
  'VERIFY_RECOVERY',
  'UPDATE_CLI',
  'MIGRATE',
  'ORGANIZE',
  'VERIFY_LOCAL',
  'SYNC_CHOICE',
  'LOCAL_READY',
  'ACCOUNT_DEVICE',
  'TRIAL_CHECKOUT',
  'LINK_RESTORE_OR_UPLOAD',
  'SYNC_VERIFY',
  'INTRO',
  'COMPLETE',
  'PAUSED',
  'RECOVERY_REQUIRED',
  'CANCELLED',
  'PAUSED_SAFE',
] as const;

/** Union of all Launchpad onboarding state machine states. */
export type OnboardingState = (typeof ONBOARDING_STATES)[number];

/** States that terminate a run with no further automatic progression. */
export const ONBOARDING_TERMINAL_STATES = ['LOCAL_UNCHANGED', 'COMPLETE', 'CANCELLED'] as const;

/** Union of terminal onboarding states. */
export type OnboardingTerminalState = (typeof ONBOARDING_TERMINAL_STATES)[number];

/** The 8 top-level visual stages rendered identically across CLI and Studio (Audit C §6.4). */
export const ONBOARDING_VISUAL_STAGES = [
  'detect',
  'backup',
  'update_migrate',
  'organize',
  'sync_choice',
  'account_trial',
  'verify_sync',
  'intro',
] as const;

/** Identifier for one of the 8 visual onboarding stages. */
export type OnboardingVisualStageId = (typeof ONBOARDING_VISUAL_STAGES)[number];

/** Ordered metadata for the 8 visual stages. */
export const ONBOARDING_VISUAL_STAGE_META: ReadonlyArray<{
  readonly stage: OnboardingVisualStageId;
  readonly index: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
  readonly label: string;
}> = [
  { stage: 'detect', index: 1, label: 'Detect' },
  { stage: 'backup', index: 2, label: 'Back up' },
  { stage: 'update_migrate', index: 3, label: 'Update & migrate' },
  { stage: 'organize', index: 4, label: 'Organize' },
  { stage: 'sync_choice', index: 5, label: 'Choose local vs cloud' },
  { stage: 'account_trial', index: 6, label: 'Account / Trial' },
  { stage: 'verify_sync', index: 7, label: 'Verify sync' },
  { stage: 'intro', index: 8, label: 'Intro' },
] as const;

/** Canonical mapping from every fine-grained state to its top-level visual stage. */
export const ONBOARDING_STATE_TO_STAGE: Readonly<Record<OnboardingState, OnboardingVisualStageId>> =
  {
    START: 'detect',
    DETECT: 'detect',
    OFFER_ONBOARDING: 'detect',
    LOCAL_UNCHANGED: 'detect',
    CHOOSE_AVENUE: 'detect',
    PLAN: 'detect',
    CONFIRM_PLAN: 'detect',
    BACKUP: 'backup',
    VERIFY_RECOVERY: 'backup',
    UPDATE_CLI: 'update_migrate',
    MIGRATE: 'update_migrate',
    ORGANIZE: 'organize',
    VERIFY_LOCAL: 'organize',
    SYNC_CHOICE: 'sync_choice',
    LOCAL_READY: 'sync_choice',
    ACCOUNT_DEVICE: 'account_trial',
    TRIAL_CHECKOUT: 'account_trial',
    LINK_RESTORE_OR_UPLOAD: 'account_trial',
    SYNC_VERIFY: 'verify_sync',
    INTRO: 'intro',
    COMPLETE: 'intro',
    PAUSED: 'detect',
    RECOVERY_REQUIRED: 'detect',
    CANCELLED: 'detect',
    PAUSED_SAFE: 'detect',
  } as const;

/** Status values for each of the 8 visual stages (Audit C §6.4). */
export const ONBOARDING_STAGE_STATUSES = [
  'pending',
  'active',
  'done',
  'skipped',
  'warning',
  'failed',
  'waiting',
] as const;

/** Status of one visual stage in the progress rail. */
export type OnboardingStageStatus = (typeof ONBOARDING_STAGE_STATUSES)[number];

/** Onboarding interaction avenues (D11298). */
export const ONBOARDING_AVENUES = ['launchpad', 'ai_guided'] as const;

/** Selected onboarding avenue (`launchpad` = Studio/CLI interactive, `ai_guided` = provider-driven). */
export type OnboardingAvenue = (typeof ONBOARDING_AVENUES)[number];

/** Persisted first-run onboarding offer preference (Audit C §6.2 rule 2). */
export const ONBOARDING_OFFER_PREFERENCES = ['ask', 'completed', 'declined'] as const;

/** Persisted preference controlling first-run onboarding offers. */
export type OnboardingOfferPreference = (typeof ONBOARDING_OFFER_PREFERENCES)[number];

/** Sync choice recorded at `SYNC_CHOICE`. */
export const ONBOARDING_SYNC_CHOICES = ['undecided', 'local_only', 'cloud_sync'] as const;

/** User's sync choice. */
export type OnboardingSyncChoice = (typeof ONBOARDING_SYNC_CHOICES)[number];

/** Secret-free cloud entitlement status (D11300). */
export const ONBOARDING_ENTITLEMENT_STATUSES = [
  'unknown',
  'not_required',
  'pending_checkout',
  'trial_active',
  'subscribed',
  'declined',
  'lapsed',
] as const;

/** Entitlement standing stored in the run record (never holds tokens or billing secrets). */
export type OnboardingEntitlementStatus = (typeof ONBOARDING_ENTITLEMENT_STATUSES)[number];

/** Disposition of a step in an onboarding plan. */
export const ONBOARDING_PLAN_DISPOSITIONS = ['required', 'optional', 'noop'] as const;

/** Whether a planned step mutates/runs, is optional, or is a no-op (e.g. migrations on fresh install). */
export type OnboardingPlanDisposition = (typeof ONBOARDING_PLAN_DISPOSITIONS)[number];

/** Real numerator/denominator progress counter for a visual stage. */
export interface OnboardingStageProgressCounter {
  /** Completed items so far. */
  readonly current: number;
  /** Total items in the batch (must be > 0). */
  readonly total: number;
  /** Unit label (e.g. `"projects"`, `"files"`, `"bytes"`). */
  readonly unit: string;
}

/** State of one of the 8 visual stages. */
export interface OnboardingVisualStageProgress {
  /** Visual stage identifier. */
  readonly stage: OnboardingVisualStageId;
  /** 1-based stage index. */
  readonly index: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
  /** Human-readable stage label. */
  readonly label: string;
  /** Current stage status. */
  readonly status: OnboardingStageStatus;
  /** Safe, secret-free summary line for CLI/Studio rendering. */
  readonly detail: string | null;
  /** Optional receipt reference id. */
  readonly receipt: string | null;
  /** Optional exact remedy when status is `warning` or `failed`. */
  readonly remedy: string | null;
  /** Real progress numerator/denominator when known; `null` for indeterminate activity. */
  readonly progress: OnboardingStageProgressCounter | null;
  /** ISO-8601 timestamp of last stage update, or `null` while untouched. */
  readonly updatedAt: string | null;
}

/** Opaque reference to a detected CLEO project (local path kept optional and local-only). */
export interface OnboardingProjectRef {
  /** Opaque project identifier (tracked manifest id, registry id, or deterministic opaque handle). */
  readonly projectId: string;
  /** Safe display name of the project. */
  readonly displayName: string;
  /** Local filesystem path (kept only in local run state; never included in cloud handoff URLs). */
  readonly localPath?: string;
  /** Whether `.cleo/` is initialized at this location. */
  readonly initialized: boolean;
  /** Whether consolidated `.cleo/cleo.db` exists. */
  readonly hasConsolidatedDb: boolean;
  /** Whether pre-E6 legacy SQLite stores (`tasks.db`, `brain.db`, `conduit.db`) exist. */
  readonly hasLegacyStores: boolean;
  /** Whether legacy JSON data (`todo.json`, `todo-archive.json`, `sessions.json`) exists. */
  readonly hasLegacyJson: boolean;
  /** Count of pending consolidated migrations reported by read-only journal inspection. */
  readonly pendingMigrations: number;
  /** Identity inspection state (e.g. `'healthy'`, `'not-adopted'`, `'missing'`, `'invalid'`). */
  readonly identityState: string;
}

/** Per-provider capability probe returned by CAAMP detection during DETECT. */
export interface OnboardingProviderProbe {
  /** Canonical CAAMP provider id (e.g. `'claude-code'`, `'codex'`, `'opencode'`). */
  readonly id: string;
  /** Human-readable provider display name. */
  readonly name: string;
  /** Whether the provider was detected on this machine. */
  readonly installed: boolean;
  /** Provider instruction filename (e.g. `'CLAUDE.md'`, `'AGENTS.md'`), or `null`. */
  readonly instructionFile: string | null;
  /** Whether the provider supports CLEO skills delivery. */
  readonly supportsSkills: boolean;
  /** Whether the provider supports project agent definitions. */
  readonly supportsAgents: boolean;
  /** Whether the provider supports heavy-command hook delivery. */
  readonly supportsHooks: boolean;
  /** Whether the provider declares MCP support in CAAMP. */
  readonly supportsMcp: boolean;
}

/** Read-only CLI version & update cache summary gathered during DETECT. */
export interface OnboardingUpdateProbe {
  /** Currently installed CLEO version from package metadata. */
  readonly installedVersion: string;
  /** Target release version from update cache or override, if any. */
  readonly targetVersion: string | null;
  /** Release channel dist-tag (`'latest'` or `'beta'`), or `null` for dev/alpha builds. */
  readonly channel: 'latest' | 'beta' | null;
  /** True only when `targetVersion` is strictly newer than `installedVersion` by semver precedence. */
  readonly updateAvailable: boolean;
  /** True when a hotfix strictly newer than `installedVersion` is flagged in cache. */
  readonly hotfixAvailable: boolean;
  /** Hotfix version string when `hotfixAvailable` is true, else `null`. */
  readonly hotfixVersion: string | null;
  /** ISO-8601 timestamp from `update-check.json`, or `null` if unavailable. */
  readonly checkedAt: string | null;
  /** Where the update metadata came from. */
  readonly source: 'cache' | 'override' | 'unavailable';
}

/** Aggregated read-only environment report produced by the DETECT stage. */
export interface OnboardingDetectReport {
  /** ISO-8601 timestamp when detection completed. */
  readonly detectedAt: string;
  /** Runtime OS platform (`process.platform`). */
  readonly platform: string;
  /** Node.js runtime version (`process.version`). */
  readonly nodeVersion: string;
  /** Whether existing CLEO stores/data were found or this is a fresh install. */
  readonly installKind: 'fresh' | 'existing';
  /** Package metadata & cached npm update check state. */
  readonly update: OnboardingUpdateProbe;
  /** Detected CAAMP providers and their declared capabilities. */
  readonly providers: readonly OnboardingProviderProbe[];
  /** Detected projects referenced by opaque `projectId`. */
  readonly projects: readonly OnboardingProjectRef[];
  /** Whether `~/.cleo`, `~/.agents/AGENTS.md`, skills, and global instructions are healthy. */
  readonly globalDeliveryHealthy: boolean;
  /** Exact global delivery remedy command when unhealthy, else `null`. */
  readonly globalDeliveryRemedy: string | null;
  /** Count of pending migrations on global `<cleoHome>/cleo.db`. */
  readonly globalPendingMigrations: number;
  /** Whether six-store exodus consolidation is required for project or global scope. */
  readonly exodusNeeded: boolean;
  /** Number of superseded legacy store files found alongside live `cleo.db`. */
  readonly supersededStoresCount: number;
  /** Whether a legacy non-symlink `~/.cleo` directory was detected. */
  readonly legacyHomeDetected: boolean;
  /** Non-fatal read-only probe warnings collected during DETECT. */
  readonly warnings: readonly string[];
}

/** One ordered step in the onboarding execution plan. */
export interface OnboardingPlanStep {
  /** Top-level visual stage this step belongs to. */
  readonly stage: OnboardingVisualStageId;
  /** Exact state machine state executing this step. */
  readonly state: OnboardingState;
  /** Stable machine-readable action identifier. */
  readonly action: string;
  /** Whether this step is required, optional, or a no-op (e.g. fresh install migrations). */
  readonly disposition: OnboardingPlanDisposition;
  /** Human-readable explanation of what will happen (or why it is a no-op). */
  readonly summary: string;
  /** Opaque project IDs affected by this step, if project-scoped. */
  readonly projectIds?: readonly string[];
  /** True if executing this step mutates local or remote persistent state. */
  readonly mutatesState: boolean;
}

/** Execution plan produced by PLAN before any user-data mutation. */
export interface OnboardingPlan {
  /** Unique identifier for this plan revision. */
  readonly planId: string;
  /** ISO-8601 timestamp when the plan was generated. */
  readonly generatedAt: string;
  /** Fresh vs existing install classification from DETECT. */
  readonly installKind: 'fresh' | 'existing';
  /** Installed version at planning time. */
  readonly installedVersion: string;
  /** Target version (equals `installedVersion` when not updating CLI). */
  readonly targetVersion: string;
  /** Whether the plan includes a CLI self-update step. */
  readonly willUpdateCli: boolean;
  /** Opaque project IDs covered by this plan. */
  readonly projectIds: readonly string[];
  /** Ordered step list sharing the identical backbone across fresh and existing installs. */
  readonly steps: readonly OnboardingPlanStep[];
}

/** Receipt produced by BACKUP and verified in VERIFY_RECOVERY. */
export interface OnboardingBackupReceipt {
  /** Unique backup receipt identifier. */
  readonly backupId: string;
  /** ISO-8601 creation timestamp. */
  readonly createdAt: string;
  /** Backup scope (`machine`, `global`, `project`, or `fresh_baseline` for no-op fresh installs). */
  readonly scope: 'machine' | 'global' | 'project' | 'fresh_baseline';
  /** Local bundle path if a physical archive was written, else `null`. */
  readonly bundlePath: string | null;
  /** Whether the bundle is encrypted (required when secrets are present). */
  readonly encrypted: boolean;
  /** SHA-256 manifest digest of the exported bundle, or `null` for fresh baseline. */
  readonly manifestHash: string | null;
  /** True only after VERIFY_RECOVERY passes with zero capture errors. */
  readonly verified: boolean;
  /** ISO-8601 verification timestamp, or `null` before verification. */
  readonly verifiedAt: string | null;
  /** Number of capture errors reported during backup (must be 0 to proceed). */
  readonly captureErrorCount: number;
  /** Actionable restore command/instructions for the operator. */
  readonly restoreHint: string;
  /** Available free disk bytes measured before backup, or `null` if unmeasured. */
  readonly freeDiskBytes: number | null;
  /** Estimated required bytes for backup, or `null` if unmeasured. */
  readonly requiredDiskBytes: number | null;
}

/** Receipt for one migration, exodus, JSON import, or organize/upgrade action. */
export interface OnboardingMigrationReceipt {
  /** Unique receipt identifier. */
  readonly receiptId: string;
  /** Scope of the action (`global` or `project`). */
  readonly scope: 'global' | 'project';
  /** Opaque project ID for project-scoped receipts, or `null` for global. */
  readonly projectId: string | null;
  /** Category of migration or organization action. */
  readonly kind:
    | 'schema_migration'
    | 'exodus'
    | 'json_import'
    | 'upgrade_action'
    | 'organize'
    | 'noop';
  /** Stable action identifier (e.g. `upgrade.config_file`, `exodus.project`). */
  readonly action: string;
  /** Execution outcome. Any `failed` status halts execution into `RECOVERY_REQUIRED`. */
  readonly status: 'applied' | 'skipped' | 'failed';
  /** Number of items/migrations/files applied. */
  readonly appliedCount: number;
  /** Safe human-readable summary of the outcome. */
  readonly details: string;
  /** Exact fix/remedy command when `status === 'failed'`, else `null`. */
  readonly remedy: string | null;
  /** ISO-8601 timestamp when the receipt was recorded. */
  readonly recordedAt: string;
}

/** Recorded local-only vs cloud-sync decision and explicit consent flags. */
export interface OnboardingSyncChoiceState {
  /** Selected sync mode (`undecided`, `local_only`, `cloud_sync`). */
  readonly mode: OnboardingSyncChoice;
  /** ISO-8601 timestamp when the user recorded their choice, or `null`. */
  readonly decidedAt: string | null;
  /** Explicit consent to upload local state to Cleo Nexus (never default-on unattended). */
  readonly uploadConsent: boolean;
  /** Explicit consent to restore cloud state over local (always defaults to `false`). */
  readonly restoreConsent: boolean;
}

/**
 * Secret-free entitlement state persisted in the onboarding run record.
 *
 * MUST NEVER contain API keys, bearer tokens, refresh tokens, session cookies,
 * Stripe checkout secrets, or passphrases.
 */
export interface OnboardingEntitlementState {
  /** Current entitlement standing. */
  readonly status: OnboardingEntitlementStatus;
  /** Opaque Cleo Nexus organization identifier, or `null`. */
  readonly organizationId: string | null;
  /** Plan/tier label (e.g. `'trial'`, `'pro'`, `'team'`), or `null`. */
  readonly planTier: string | null;
  /** ISO-8601 trial expiration timestamp, or `null`. */
  readonly trialEndsAt: string | null;
  /** ISO-8601 timestamp when entitlement was last verified, or `null`. */
  readonly verifiedAt: string | null;
  /** Opaque non-secret handoff correlation id, or `null`. */
  readonly handoffSessionId: string | null;
}

/** Receipt produced by SYNC_VERIFY confirming end-to-end sync readiness. */
export interface OnboardingSyncVerificationReceipt {
  /** True only when status, verify, and sync checks all succeeded. */
  readonly verified: boolean;
  /** ISO-8601 verification timestamp, or `null`. */
  readonly verifiedAt: string | null;
  /** Remote head cursor/commit identifier, or `null`. */
  readonly remoteHead: string | null;
  /** Unresolved conflict count (must be 0 for clean verification). */
  readonly conflictCount: number;
  /** Whether a recovery key is confirmed present for encrypted cloud state. */
  readonly recoveryKeyReady: boolean;
  /** Safe summary of the sync verification result. */
  readonly details: string;
}

/** Safe, structured error record stored when entering `RECOVERY_REQUIRED`. */
export interface OnboardingErrorRecord {
  /** Symbolic error code (e.g. `E_BACKUP_FAILED`, `E_UPGRADE_ACTION_FAILED`). */
  readonly code: string;
  /** State that failed. */
  readonly state: OnboardingState;
  /** Visual stage that failed. */
  readonly stage: OnboardingVisualStageId;
  /** Safe, secret-free error message. */
  readonly message: string;
  /** Exact, actionable recovery or retry instruction. */
  readonly remedy: string;
  /** Whether retrying from recovery is safe. */
  readonly recoverable: boolean;
  /** ISO-8601 timestamp when the failure occurred. */
  readonly occurredAt: string;
}

/** Discriminated union of every event accepted by the pure onboarding state machine. */
export type OnboardingEvent =
  | { readonly type: 'BEGIN_DETECT' }
  | { readonly type: 'DETECT_COMPLETED'; readonly report: OnboardingDetectReport }
  | { readonly type: 'DECLINE_ONBOARDING'; readonly reason?: string }
  | { readonly type: 'ACCEPT_ONBOARDING' }
  | {
      readonly type: 'SELECT_AVENUE';
      readonly avenue: OnboardingAvenue;
      readonly providerId?: string | null;
    }
  | { readonly type: 'PLAN_READY'; readonly plan: OnboardingPlan }
  | { readonly type: 'CONFIRM_PLAN'; readonly updateCli?: boolean }
  | { readonly type: 'BACKUP_COMPLETED'; readonly receipt: OnboardingBackupReceipt }
  | {
      readonly type: 'VERIFY_RECOVERY_PASSED';
      readonly verifiedAt: string;
      readonly manifestHash?: string | null;
    }
  | { readonly type: 'UPDATE_CLI_STARTED'; readonly targetVersion: string }
  | { readonly type: 'UPDATE_CLI_COMPLETED'; readonly newVersion: string }
  | { readonly type: 'UPDATE_CLI_SKIPPED'; readonly reason: string }
  | {
      readonly type: 'MIGRATE_COMPLETED';
      readonly receipts: readonly OnboardingMigrationReceipt[];
    }
  | {
      readonly type: 'ORGANIZE_COMPLETED';
      readonly receipts: readonly OnboardingMigrationReceipt[];
    }
  | { readonly type: 'VERIFY_LOCAL_PASSED'; readonly details: string }
  | {
      readonly type: 'CHOOSE_SYNC';
      readonly mode: 'local_only' | 'cloud_sync';
      readonly uploadConsent?: boolean;
      readonly restoreConsent?: boolean;
    }
  | { readonly type: 'LOCAL_READY_CONFIRMED' }
  | {
      readonly type: 'ACCOUNT_DEVICE_LINKED';
      readonly organizationId?: string | null;
      readonly handoffSessionId?: string | null;
      readonly requiresTrialCheckout: boolean;
    }
  | {
      readonly type: 'TRIAL_CHECKOUT_COMPLETED';
      readonly entitlement: OnboardingEntitlementState;
    }
  | { readonly type: 'TRIAL_CHECKOUT_DECLINED'; readonly reason?: string }
  | { readonly type: 'LINK_RESTORE_OR_UPLOAD_COMPLETED'; readonly details: string }
  | {
      readonly type: 'SYNC_VERIFY_PASSED';
      readonly receipt: OnboardingSyncVerificationReceipt;
    }
  | { readonly type: 'INTRO_COMPLETED' }
  | {
      readonly type: 'PAUSE';
      readonly reason: string;
      readonly awaitKind?: 'user' | 'browser' | 'lock' | 'cli_restart';
    }
  | { readonly type: 'RESUME' }
  | { readonly type: 'FAIL'; readonly error: OnboardingErrorRecord }
  | { readonly type: 'RETRY_FROM_RECOVERY'; readonly targetState?: OnboardingState }
  | { readonly type: 'CANCEL'; readonly reason?: string };

/** All canonical event type discriminants accepted by the onboarding state machine. */
export const ONBOARDING_EVENT_TYPES = [
  'BEGIN_DETECT',
  'DETECT_COMPLETED',
  'DECLINE_ONBOARDING',
  'ACCEPT_ONBOARDING',
  'SELECT_AVENUE',
  'PLAN_READY',
  'CONFIRM_PLAN',
  'BACKUP_COMPLETED',
  'VERIFY_RECOVERY_PASSED',
  'UPDATE_CLI_STARTED',
  'UPDATE_CLI_COMPLETED',
  'UPDATE_CLI_SKIPPED',
  'MIGRATE_COMPLETED',
  'ORGANIZE_COMPLETED',
  'VERIFY_LOCAL_PASSED',
  'CHOOSE_SYNC',
  'LOCAL_READY_CONFIRMED',
  'ACCOUNT_DEVICE_LINKED',
  'TRIAL_CHECKOUT_COMPLETED',
  'TRIAL_CHECKOUT_DECLINED',
  'LINK_RESTORE_OR_UPLOAD_COMPLETED',
  'SYNC_VERIFY_PASSED',
  'INTRO_COMPLETED',
  'PAUSE',
  'RESUME',
  'FAIL',
  'RETRY_FROM_RECOVERY',
  'CANCEL',
] as const;

/** Union of all onboarding event type discriminants. */
export type OnboardingEventType = (typeof ONBOARDING_EVENT_TYPES)[number];

/** One append-only event trace entry recorded on every valid state transition. */
export interface OnboardingTraceEntry {
  /** Monotonic 1-based sequence number within the run. */
  readonly seq: number;
  /** ISO-8601 timestamp when the transition occurred. */
  readonly at: string;
  /** Event type that triggered the transition. */
  readonly eventType: OnboardingEvent['type'];
  /** State prior to the transition. */
  readonly fromState: OnboardingState;
  /** State after the transition. */
  readonly toState: OnboardingState;
  /** Visual stage affected by this transition. */
  readonly stage: OnboardingVisualStageId;
  /** Whether `mutationCommitted` was true after this transition. */
  readonly mutated: boolean;
  /** Safe, concise transition summary. */
  readonly summary: string;
  /** Symbolic error code if this transition entered `RECOVERY_REQUIRED`, else `null`. */
  readonly errorCode: string | null;
  /** Remedy string if this transition entered `RECOVERY_REQUIRED`, else `null`. */
  readonly remedy: string | null;
}

/** Complete, resumable, secret-free local onboarding run record persisted under `<cleoHome>`. */
export interface OnboardingRunRecord {
  /** Record format version. */
  readonly schemaVersion: typeof ONBOARDING_RUN_SCHEMA_VERSION;
  /** Unique run identifier. */
  readonly runId: string;
  /** ISO-8601 creation timestamp. */
  readonly createdAt: string;
  /** ISO-8601 last-update timestamp. */
  readonly updatedAt: string;
  /** ISO-8601 completion timestamp when `state === 'COMPLETE'`, else `null`. */
  readonly completedAt: string | null;
  /** OS platform where the run was created. */
  readonly platform: string;
  /** Installed CLI version (updated after `UPDATE_CLI_COMPLETED`). */
  readonly installedVersion: string;
  /** Target CLI version when an update is planned/selected, else `null`. */
  readonly targetVersion: string | null;
  /** Current state of the state machine. */
  readonly state: OnboardingState;
  /** State to return to on `RESUME` or `RETRY_FROM_RECOVERY`, or `null`. */
  readonly resumeState: OnboardingState | null;
  /** True once any state has mutated user/CLI state; governs `CANCELLED` vs `PAUSED_SAFE`. */
  readonly mutationCommitted: boolean;
  /** Persisted first-run offer preference (`ask` | `completed` | `declined`). */
  readonly preference: OnboardingOfferPreference;
  /** Selected avenue (`launchpad` | `ai_guided`), or `null` before `CHOOSE_AVENUE`. */
  readonly avenue: OnboardingAvenue | null;
  /** Selected AI provider id when `avenue === 'ai_guided'`, else `null`. */
  readonly selectedProviderId: string | null;
  /** Opaque project IDs participating in this run. */
  readonly projectIds: readonly string[];
  /** Per-stage visual progress table keyed by the 8 visual stage IDs. */
  readonly stages: Readonly<Record<OnboardingVisualStageId, OnboardingVisualStageProgress>>;
  /** Latest read-only DETECT report, or `null` before DETECT completes. */
  readonly detect: OnboardingDetectReport | null;
  /** Latest generated PLAN, or `null` before PLAN completes. */
  readonly plan: OnboardingPlan | null;
  /** Backup manifest & verification receipt, or `null` before BACKUP completes. */
  readonly backupReceipt: OnboardingBackupReceipt | null;
  /** Ordered migration and organization receipts recorded during MIGRATE and ORGANIZE. */
  readonly migrationReceipts: readonly OnboardingMigrationReceipt[];
  /** Sync choice and explicit consent flags. */
  readonly syncChoice: OnboardingSyncChoiceState;
  /** Secret-free cloud entitlement standing. */
  readonly entitlement: OnboardingEntitlementState;
  /** Sync verification receipt, or `null` before SYNC_VERIFY passes. */
  readonly syncVerification: OnboardingSyncVerificationReceipt | null;
  /** Most recent failure record when in (or recovering from) `RECOVERY_REQUIRED`, else `null`. */
  readonly lastError: OnboardingErrorRecord | null;
  /** Human-readable pause reason when in `PAUSED` or `PAUSED_SAFE`, else `null`. */
  readonly pauseReason: string | null;
  /** Ordered golden trace of state transitions for cross-avenue parity verification. */
  readonly events: readonly OnboardingTraceEntry[];
}

/** Local pointer and persisted offer preference stored at `<cleoHome>/onboarding/current-run.json`. */
export interface OnboardingIndexRecord {
  /** Index schema version. */
  readonly schemaVersion: typeof ONBOARDING_RUN_SCHEMA_VERSION;
  /** Persisted onboarding offer preference (`ask` | `completed` | `declined`). */
  readonly preference: OnboardingOfferPreference;
  /** Most recent run ID, or `null` if no run exists yet. */
  readonly currentRunId: string | null;
  /** ISO-8601 timestamp of last index write. */
  readonly updatedAt: string;
  /** The person answered "later": no question before this ISO-8601 time. Absent = may ask. */
  readonly askAgainAt?: string;
}

// ---------------------------------------------------------------------------
// Launchpad status (`cleo launchpad status`, T15316)
// ---------------------------------------------------------------------------

/** Version of {@link OnboardingStatus}. */
export const ONBOARDING_STATUS_SCHEMA_VERSION = 1 as const;

/**
 * What this CLEO home says about the installation: `none` (no data yet),
 * `legacy` (data of a layout before `cleo.db`), `current` (a `cleo.db`).
 * `older` is kept for readers and not given any more: no version leaves a mark
 * of its first use (T16898), so that first use is not recognised.
 */
export type OnboardingInstallState = 'none' | 'legacy' | 'older' | 'current';

/** Progress of the Launchpad run recorded in this home. */
export type OnboardingRunStatus = 'none' | 'started' | 'done';

/**
 * Cloud account of this home. `signed_in` (the server accepted the stored
 * sign-in) and `expired` (it no longer does) need an authenticated receipt
 * ({@link OnboardingAccountReceipt}); a stored token never proves them.
 */
export type OnboardingAccountState = 'none' | 'signed_in' | 'expired' | 'unknown';

/**
 * Registration of this computer. Everything but `none` and `unknown` needs a
 * receipt. `missing`: signed out or revoked at the server. `copied`: a later
 * sign-in with this same device identity replaced this one, so there is another
 * copy of this home (another computer, or this home restored from a backup).
 */
export type OnboardingDeviceRegistration = 'none' | 'valid' | 'missing' | 'copied' | 'unknown';

/** Who can show the question. `non_interactive` covers CI, pipes and scripts. */
export type OnboardingContext = 'terminal' | 'agent_harness' | 'studio' | 'non_interactive';

/**
 * Why `account` and `deviceRegistration` have their value:
 * - `no_credential`: this home stores no sign-in.
 * - `receipt`: the server's last answer about the stored sign-in, in `accountReceipt`.
 * - `no_receipt`: a sign-in is stored, but no server answer about it is.
 * - `several_sign_ins`: more than one sign-in is stored; none is picked.
 * - `store_unreadable`: the sign-in files could not be read, or this home lacks the
 *   machine key that sealed them.
 */
export type OnboardingAccountReason =
  | 'no_credential'
  | 'receipt'
  | 'no_receipt'
  | 'several_sign_ins'
  | 'store_unreadable';

/** The last authenticated server answer about this account and computer. */
export interface OnboardingAccountReceipt {
  /** ISO-8601 time of the server's answer. */
  readonly checkedAt: string;
  /** Age of that answer in seconds when the status was read. */
  readonly ageSeconds: number;
  /** Receipt format version. */
  readonly schema: number;
  /** Account key version the server certified this device under; `null` when it named none. */
  readonly keyGeneration: number | null;
  /** The server's reason for refusing the sign-in, as sent; `null` when it accepted it. */
  readonly refusal: string | null;
}

/** Stable id of each question Launchpad can ask. */
export type OnboardingQuestionId = 'legacy_stores' | 'legacy_home' | 'account' | 'sign_in_again';

/** Every action an answer can name. Each has one fixed command in the code. */
export type OnboardingAction =
  | 'inspect_legacy_stores'
  | 'migrate_legacy_stores'
  | 'inspect_legacy_home'
  | 'sign_in'
  | 'create_account'
  | 'later';

/** One answer to an {@link OnboardingQuestion}. */
export interface OnboardingQuestionOption {
  /** Stable action id. */
  readonly action: OnboardingAction;
  /** Short answer text. */
  readonly label: string;
  /** What happens when it is chosen. */
  readonly description: string;
  /** The exact command that does it. */
  readonly command: string;
}

/** The one question to put to the person, recommended answer first. */
export interface OnboardingQuestion {
  /** Stable question id. */
  readonly id: OnboardingQuestionId;
  /** Question text. */
  readonly question: string;
  /** Two to four answers; the last is always `later`. */
  readonly options: readonly OnboardingQuestionOption[];
}

/** Read-only answer of `cleo launchpad status`, shown as is by every surface. */
export interface OnboardingStatus {
  /** Contract version. */
  readonly schemaVersion: typeof ONBOARDING_STATUS_SCHEMA_VERSION;
  /** ISO-8601 time the local facts were read. */
  readonly checkedAt: string;
  /** State of the installation. */
  readonly install: OnboardingInstallState;
  /** Version of the running CLEO. */
  readonly installedVersion: string;
  /** Another version that ran normal commands here before, else `null`. */
  readonly previousVersion: string | null;
  /** Launchpad run progress. */
  readonly onboardingRun: OnboardingRunStatus;
  /** Cloud account. */
  readonly account: OnboardingAccountState;
  /** Registration of this computer. */
  readonly deviceRegistration: OnboardingDeviceRegistration;
  /** Why the two fields above have their value. */
  readonly accountReason: OnboardingAccountReason;
  /** Last authenticated server answer about the stored sign-in, else `null`. */
  readonly accountReceipt: OnboardingAccountReceipt | null;
  /** ISO-8601 time the newest stored sign-in was saved: its age, not a proof. */
  readonly credentialStoredAt: string | null;
  /** Form of agent addresses. Only `old` exists today. */
  readonly addressForm: 'old';
  /** Who can show the question. */
  readonly context: OnboardingContext;
  /** After "later": no question before this ISO-8601 time; else `null`. */
  readonly askAgainAt: string | null;
  /** The next question, or `null` when there is none to ask now. */
  readonly next: OnboardingQuestion | null;
  /** Local files that could not be read. */
  readonly warnings: readonly string[];
}

// ---------------------------------------------------------------------------
// Zod schemas (runtime validation at persistence & API boundaries)
// ---------------------------------------------------------------------------

/** Zod schema for {@link OnboardingState}. */
export const onboardingStateSchema = z.enum(ONBOARDING_STATES);

/** Zod schema for {@link OnboardingVisualStageId}. */
export const onboardingVisualStageIdSchema = z.enum(ONBOARDING_VISUAL_STAGES);

/** Zod schema for {@link OnboardingStageStatus}. */
export const onboardingStageStatusSchema = z.enum(ONBOARDING_STAGE_STATUSES);

/** Zod schema for {@link OnboardingAvenue}. */
export const onboardingAvenueSchema = z.enum(ONBOARDING_AVENUES);

/** Zod schema for {@link OnboardingOfferPreference}. */
export const onboardingOfferPreferenceSchema = z.enum(ONBOARDING_OFFER_PREFERENCES);

/** Zod schema for {@link OnboardingSyncChoice}. */
export const onboardingSyncChoiceSchema = z.enum(ONBOARDING_SYNC_CHOICES);

/** Zod schema for {@link OnboardingEntitlementStatus}. */
export const onboardingEntitlementStatusSchema = z.enum(ONBOARDING_ENTITLEMENT_STATUSES);

/** Zod schema for {@link OnboardingPlanDisposition}. */
export const onboardingPlanDispositionSchema = z.enum(ONBOARDING_PLAN_DISPOSITIONS);

/** Zod schema for {@link OnboardingStageProgressCounter}. */
export const onboardingStageProgressCounterSchema = z.object({
  current: z.number().int().min(0),
  total: z.number().int().min(1),
  unit: z.string().min(1),
});

/** Zod schema for {@link OnboardingVisualStageProgress}. */
export const onboardingVisualStageProgressSchema = z.object({
  stage: onboardingVisualStageIdSchema,
  index: z.union([
    z.literal(1),
    z.literal(2),
    z.literal(3),
    z.literal(4),
    z.literal(5),
    z.literal(6),
    z.literal(7),
    z.literal(8),
  ]),
  label: z.string().min(1),
  status: onboardingStageStatusSchema,
  detail: z.string().nullable(),
  receipt: z.string().nullable(),
  remedy: z.string().nullable(),
  progress: onboardingStageProgressCounterSchema.nullable(),
  updatedAt: z.string().nullable(),
});

/** Zod schema for {@link OnboardingProjectRef}. */
export const onboardingProjectRefSchema = z.object({
  projectId: z.string().min(1),
  displayName: z.string().min(1),
  localPath: z.string().min(1).optional(),
  initialized: z.boolean(),
  hasConsolidatedDb: z.boolean(),
  hasLegacyStores: z.boolean(),
  hasLegacyJson: z.boolean(),
  pendingMigrations: z.number().int().min(0),
  identityState: z.string().min(1),
});

/** Zod schema for {@link OnboardingProviderProbe}. */
export const onboardingProviderProbeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  installed: z.boolean(),
  instructionFile: z.string().nullable(),
  supportsSkills: z.boolean(),
  supportsAgents: z.boolean(),
  supportsHooks: z.boolean(),
  supportsMcp: z.boolean(),
});

/** Zod schema for {@link OnboardingUpdateProbe}. */
export const onboardingUpdateProbeSchema = z.object({
  installedVersion: z.string().min(1),
  targetVersion: z.string().nullable(),
  channel: z.enum(['latest', 'beta']).nullable(),
  updateAvailable: z.boolean(),
  hotfixAvailable: z.boolean(),
  hotfixVersion: z.string().nullable(),
  checkedAt: z.string().nullable(),
  source: z.enum(['cache', 'override', 'unavailable']),
});

/** Zod schema for {@link OnboardingDetectReport}. */
export const onboardingDetectReportSchema = z.object({
  detectedAt: z.string().min(1),
  platform: z.string().min(1),
  nodeVersion: z.string().min(1),
  installKind: z.enum(['fresh', 'existing']),
  update: onboardingUpdateProbeSchema,
  providers: z.array(onboardingProviderProbeSchema),
  projects: z.array(onboardingProjectRefSchema),
  globalDeliveryHealthy: z.boolean(),
  globalDeliveryRemedy: z.string().nullable(),
  globalPendingMigrations: z.number().int().min(0),
  exodusNeeded: z.boolean(),
  supersededStoresCount: z.number().int().min(0),
  legacyHomeDetected: z.boolean(),
  warnings: z.array(z.string()),
});

/** Zod schema for {@link OnboardingPlanStep}. */
export const onboardingPlanStepSchema = z.object({
  stage: onboardingVisualStageIdSchema,
  state: onboardingStateSchema,
  action: z.string().min(1),
  disposition: onboardingPlanDispositionSchema,
  summary: z.string().min(1),
  projectIds: z.array(z.string().min(1)).optional(),
  mutatesState: z.boolean(),
});

/** Zod schema for {@link OnboardingPlan}. */
export const onboardingPlanSchema = z.object({
  planId: z.string().min(1),
  generatedAt: z.string().min(1),
  installKind: z.enum(['fresh', 'existing']),
  installedVersion: z.string().min(1),
  targetVersion: z.string().min(1),
  willUpdateCli: z.boolean(),
  projectIds: z.array(z.string().min(1)),
  steps: z.array(onboardingPlanStepSchema),
});

/** Zod schema for {@link OnboardingBackupReceipt}. */
export const onboardingBackupReceiptSchema = z.object({
  backupId: z.string().min(1),
  createdAt: z.string().min(1),
  scope: z.enum(['machine', 'global', 'project', 'fresh_baseline']),
  bundlePath: z.string().nullable(),
  encrypted: z.boolean(),
  manifestHash: z.string().nullable(),
  verified: z.boolean(),
  verifiedAt: z.string().nullable(),
  captureErrorCount: z.number().int().min(0),
  restoreHint: z.string().min(1),
  freeDiskBytes: z.number().min(0).nullable(),
  requiredDiskBytes: z.number().min(0).nullable(),
});

/** Zod schema for {@link OnboardingMigrationReceipt}. */
export const onboardingMigrationReceiptSchema = z.object({
  receiptId: z.string().min(1),
  scope: z.enum(['global', 'project']),
  projectId: z.string().nullable(),
  kind: z.enum(['schema_migration', 'exodus', 'json_import', 'upgrade_action', 'organize', 'noop']),
  action: z.string().min(1),
  status: z.enum(['applied', 'skipped', 'failed']),
  appliedCount: z.number().int().min(0),
  details: z.string(),
  remedy: z.string().nullable(),
  recordedAt: z.string().min(1),
});

/** Zod schema for {@link OnboardingSyncChoiceState}. */
export const onboardingSyncChoiceStateSchema = z.object({
  mode: onboardingSyncChoiceSchema,
  decidedAt: z.string().nullable(),
  uploadConsent: z.boolean(),
  restoreConsent: z.boolean(),
});

/** Strict Zod schema for {@link OnboardingEntitlementState} (rejects unknown secret fields). */
export const onboardingEntitlementStateSchema = z
  .object({
    status: onboardingEntitlementStatusSchema,
    organizationId: z.string().nullable(),
    planTier: z.string().nullable(),
    trialEndsAt: z.string().nullable(),
    verifiedAt: z.string().nullable(),
    handoffSessionId: z.string().nullable(),
  })
  .strict();

/** Zod schema for {@link OnboardingSyncVerificationReceipt}. */
export const onboardingSyncVerificationReceiptSchema = z.object({
  verified: z.boolean(),
  verifiedAt: z.string().nullable(),
  remoteHead: z.string().nullable(),
  conflictCount: z.number().int().min(0),
  recoveryKeyReady: z.boolean(),
  details: z.string(),
});

/** Zod schema for {@link OnboardingErrorRecord}. */
export const onboardingErrorRecordSchema = z.object({
  code: z.string().min(1),
  state: onboardingStateSchema,
  stage: onboardingVisualStageIdSchema,
  message: z.string().min(1),
  remedy: z.string().min(1),
  recoverable: z.boolean(),
  occurredAt: z.string().min(1),
});

/** Zod schema for {@link OnboardingEventType}. */
export const onboardingEventTypeSchema = z.enum(ONBOARDING_EVENT_TYPES);

/** Zod schema for {@link OnboardingTraceEntry}. */
export const onboardingTraceEntrySchema = z.object({
  seq: z.number().int().min(1),
  at: z.string().min(1),
  eventType: onboardingEventTypeSchema,
  fromState: onboardingStateSchema,
  toState: onboardingStateSchema,
  stage: onboardingVisualStageIdSchema,
  mutated: z.boolean(),
  summary: z.string(),
  errorCode: z.string().nullable(),
  remedy: z.string().nullable(),
});

/** Zod schema for {@link OnboardingRunRecord}. */
export const onboardingRunRecordSchema = z
  .object({
    schemaVersion: z.literal(ONBOARDING_RUN_SCHEMA_VERSION),
    runId: z.string().regex(/^[a-zA-Z0-9_-]{4,128}$/),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    completedAt: z.string().nullable(),
    platform: z.string().min(1),
    installedVersion: z.string().min(1),
    targetVersion: z.string().nullable(),
    state: onboardingStateSchema,
    resumeState: onboardingStateSchema.nullable(),
    mutationCommitted: z.boolean(),
    preference: onboardingOfferPreferenceSchema,
    avenue: onboardingAvenueSchema.nullable(),
    selectedProviderId: z.string().nullable(),
    projectIds: z.array(z.string().min(1)),
    stages: z.object({
      detect: onboardingVisualStageProgressSchema,
      backup: onboardingVisualStageProgressSchema,
      update_migrate: onboardingVisualStageProgressSchema,
      organize: onboardingVisualStageProgressSchema,
      sync_choice: onboardingVisualStageProgressSchema,
      account_trial: onboardingVisualStageProgressSchema,
      verify_sync: onboardingVisualStageProgressSchema,
      intro: onboardingVisualStageProgressSchema,
    }),
    detect: onboardingDetectReportSchema.nullable(),
    plan: onboardingPlanSchema.nullable(),
    backupReceipt: onboardingBackupReceiptSchema.nullable(),
    migrationReceipts: z.array(onboardingMigrationReceiptSchema),
    syncChoice: onboardingSyncChoiceStateSchema,
    entitlement: onboardingEntitlementStateSchema,
    syncVerification: onboardingSyncVerificationReceiptSchema.nullable(),
    lastError: onboardingErrorRecordSchema.nullable(),
    pauseReason: z.string().nullable(),
    events: z.array(onboardingTraceEntrySchema),
  })
  .strict();

/** Zod schema for {@link OnboardingIndexRecord}. */
export const onboardingIndexRecordSchema = z
  .object({
    schemaVersion: z.literal(ONBOARDING_RUN_SCHEMA_VERSION),
    preference: onboardingOfferPreferenceSchema,
    currentRunId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{4,128}$/)
      .nullable(),
    updatedAt: z.string().min(1),
    askAgainAt: z.iso.datetime().optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Type guards (allowed by Gate 10)
// ---------------------------------------------------------------------------

/**
 * Type guard verifying whether an unknown string is a valid {@link OnboardingState}.
 *
 * @param value - Candidate value to check.
 * @returns `true` if `value` is a canonical onboarding state.
 */
export function isOnboardingState(value: unknown): value is OnboardingState {
  return typeof value === 'string' && (ONBOARDING_STATES as readonly string[]).includes(value);
}

/**
 * Type guard verifying whether an onboarding state is terminal.
 *
 * @param state - Onboarding state to test.
 * @returns `true` when `state` is `LOCAL_UNCHANGED`, `COMPLETE`, or `CANCELLED`.
 */
export function isOnboardingTerminalState(
  state: OnboardingState,
): state is OnboardingTerminalState {
  return (ONBOARDING_TERMINAL_STATES as readonly string[]).includes(state);
}
