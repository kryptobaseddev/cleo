/**
 * Pure CLEO Launchpad onboarding state machine and secret-free guard (D11298, T15313).
 *
 * Strictly pure and synchronous: no filesystem, database, or network side effects.
 * Both the CLI JSON/interactive avenue (`cleo launchpad`) and Studio HTTP (`/launchpad`)
 * drive identical transitions through {@link transitionOnboardingRun}.
 *
 * @module core/onboarding/state-machine
 * @task T15313
 * @epic T15310
 */

import { randomUUID } from 'node:crypto';
import {
  isOnboardingTerminalState,
  ONBOARDING_RUN_SCHEMA_VERSION,
  ONBOARDING_STATE_TO_STAGE,
  ONBOARDING_VISUAL_STAGE_META,
  type OnboardingEntitlementState,
  type OnboardingErrorRecord,
  type OnboardingEvent,
  type OnboardingRunRecord,
  type OnboardingStageStatus,
  type OnboardingState,
  type OnboardingTraceEntry,
  type OnboardingVisualStageId,
  type OnboardingVisualStageProgress,
} from '@cleocode/contracts/onboarding.js';

/** Input required to initialize a new onboarding run record. */
export interface CreateOnboardingRunInput {
  /** Optional explicit run ID (defaults to `onb_<uuid>`). */
  readonly runId?: string;
  /** Currently installed CLEO CLI version. */
  readonly installedVersion: string;
  /** Runtime OS platform (defaults to `process.platform`). */
  readonly platform?: string;
  /** Optional creation ISO timestamp (defaults to `new Date().toISOString()`). */
  readonly now?: string;
}

/** Failure codes returned when {@link transitionOnboardingRun} refuses an event. */
export type OnboardingTransitionErrorCode =
  | 'E_INVALID_TRANSITION'
  | 'E_RECOVERY_GATE_UNMET'
  | 'E_SECRET_DETECTED';

/** Discriminated result of {@link transitionOnboardingRun}. */
export type OnboardingTransitionResult =
  | {
      readonly ok: true;
      readonly record: OnboardingRunRecord;
      readonly trace: OnboardingTraceEntry;
    }
  | {
      readonly ok: false;
      readonly code: OnboardingTransitionErrorCode;
      readonly message: string;
      readonly record: OnboardingRunRecord;
    };

/** Object key names that must never appear inside a persisted onboarding run record. */
const FORBIDDEN_SECRET_KEY_PATTERN =
  /^(api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|session[-_]?token|bearer[-_]?token|client[-_]?secret|webhook[-_]?secret|stripe[-_]?secret|password|passphrase|private[-_]?key|secret[-_]?key|authorization|cookie)$/i;

/** Value patterns indicating leaked credentials, tokens, or private keys. */
const FORBIDDEN_SECRET_VALUE_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly pattern: RegExp;
}> = [
  {
    label: 'Anthropic/OpenAI/Stripe secret key',
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}\b/,
  },
  { label: 'API key prefix (sk-)', pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/ },
  { label: 'Stripe webhook secret', pattern: /\bwhsec_[A-Za-z0-9]{12,}\b/ },
  { label: 'GitHub token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { label: 'GitHub PAT', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: 'Bearer authorization header', pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}\b/i },
  {
    label: 'JWT token',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  },
  { label: 'PEM private key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
];

/**
 * Recursively inspect a candidate payload for secret key names or secret value patterns.
 *
 * @param value - Any JSON-serializable value.
 * @param path - Current dotted path for diagnostics.
 * @returns A safe description of the first secret violation found, or `null` when clean.
 */
export function findSecretInPayload(value: unknown, path = '$'): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    for (const rule of FORBIDDEN_SECRET_VALUE_PATTERNS) {
      if (rule.pattern.test(value)) {
        return `${path} matches forbidden secret pattern (${rule.label})`;
      }
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findSecretInPayload(value[i], `${path}[${i}]`);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_SECRET_KEY_PATTERN.test(key)) {
        return `${path}.${key} uses a forbidden secret key name`;
      }
      const hit = findSecretInPayload(nested, `${path}.${key}`);
      if (hit !== null) return hit;
    }
  }
  return null;
}

/**
 * Assert that an onboarding run record contains zero secret keys or secret values.
 *
 * @param record - Run record to validate.
 * @throws Error naming the offending path (never echoing the secret value).
 */
export function assertNoSecretsInRunRecord(record: OnboardingRunRecord): void {
  const violation = findSecretInPayload(record);
  if (violation !== null) {
    throw new Error(`Onboarding run record rejected by secret guard: ${violation}`);
  }
}

/** Build the initial 8-stage progress map in canonical order. */
function createInitialStages(): Record<OnboardingVisualStageId, OnboardingVisualStageProgress> {
  const entries = ONBOARDING_VISUAL_STAGE_META.map((meta) => [
    meta.stage,
    {
      stage: meta.stage,
      index: meta.index,
      label: meta.label,
      status: 'pending' as OnboardingStageStatus,
      detail: null,
      receipt: null,
      remedy: null,
      progress: null,
      updatedAt: null,
    },
  ]);
  return Object.fromEntries(entries) as Record<
    OnboardingVisualStageId,
    OnboardingVisualStageProgress
  >;
}

/** Build the default secret-free entitlement record. */
function createDefaultEntitlement(): OnboardingEntitlementState {
  return {
    status: 'unknown',
    organizationId: null,
    planTier: null,
    trialEndsAt: null,
    verifiedAt: null,
    handoffSessionId: null,
  };
}

/**
 * Resolve the visual stage belonging to a state, falling back to `resumeState`
 * for overlay states (`PAUSED`, `RECOVERY_REQUIRED`, `PAUSED_SAFE`, `CANCELLED`).
 *
 * @param state - Current state.
 * @param resumeState - Underlying state when paused/recovering.
 * @returns Canonical visual stage id.
 */
export function resolveVisualStage(
  state: OnboardingState,
  resumeState: OnboardingState | null = null,
): OnboardingVisualStageId {
  if (
    (state === 'PAUSED' ||
      state === 'RECOVERY_REQUIRED' ||
      state === 'PAUSED_SAFE' ||
      state === 'CANCELLED') &&
    resumeState !== null
  ) {
    return ONBOARDING_STATE_TO_STAGE[resumeState];
  }
  return ONBOARDING_STATE_TO_STAGE[state];
}

/** Immutable helper updating a single visual stage entry. */
function patchStage(
  stages: Readonly<Record<OnboardingVisualStageId, OnboardingVisualStageProgress>>,
  stageId: OnboardingVisualStageId,
  patch: Partial<Omit<OnboardingVisualStageProgress, 'stage' | 'index' | 'label'>>,
  now: string,
): Record<OnboardingVisualStageId, OnboardingVisualStageProgress> {
  return {
    ...stages,
    [stageId]: {
      ...stages[stageId],
      ...patch,
      updatedAt: now,
    },
  };
}

/**
 * Create a brand-new onboarding run record in the `START` state.
 *
 * @param input - Initial metadata (installed version, optional runId/platform/timestamp).
 * @returns Initialized {@link OnboardingRunRecord}.
 */
export function createInitialRunRecord(input: CreateOnboardingRunInput): OnboardingRunRecord {
  const now = input.now ?? new Date().toISOString();
  const runId = input.runId ?? `onb_${randomUUID().replace(/-/g, '')}`;
  return {
    schemaVersion: ONBOARDING_RUN_SCHEMA_VERSION,
    runId,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    platform: input.platform ?? process.platform,
    installedVersion: input.installedVersion,
    targetVersion: null,
    state: 'START',
    resumeState: null,
    mutationCommitted: false,
    preference: 'ask',
    avenue: null,
    selectedProviderId: null,
    projectIds: [],
    stages: createInitialStages(),
    detect: null,
    plan: null,
    backupReceipt: null,
    migrationReceipts: [],
    syncChoice: {
      mode: 'undecided',
      decidedAt: null,
      uploadConsent: false,
      restoreConsent: false,
    },
    entitlement: createDefaultEntitlement(),
    syncVerification: null,
    lastError: null,
    pauseReason: null,
    events: [],
  };
}

/**
 * Explicit, reviewed allowlist of pre-recovery states that never mutate user
 * data and may be entered without a verified recovery backup artifact.
 *
 * Safe-by-default invariant: EVERY state not in this allowlist requires a
 * verified, capture-error-free recovery receipt before entry, retry, resume,
 * or completion.
 */
export const PRE_RECOVERY_ALLOWLIST_STATES: ReadonlySet<OnboardingState> = new Set([
  'START',
  'DETECT',
  'OFFER_ONBOARDING',
  'LOCAL_UNCHANGED',
  'CHOOSE_AVENUE',
  'PLAN',
  'CONFIRM_PLAN',
  'BACKUP',
  'VERIFY_RECOVERY',
  'PAUSED',
  'RECOVERY_REQUIRED',
  'CANCELLED',
  'PAUSED_SAFE',
]);

/**
 * Explicit allowlist of states reachable before `VERIFY_LOCAL` has passed in
 * the current run. Every state outside this set (`SYNC_CHOICE`, `LOCAL_READY`,
 * `ACCOUNT_DEVICE`, `TRIAL_CHECKOUT`, `LINK_RESTORE_OR_UPLOAD`, `SYNC_VERIFY`,
 * `INTRO`, `COMPLETE`) requires `VERIFY_LOCAL_PASSED` to have occurred in this run.
 */
export const PRE_VERIFY_LOCAL_ALLOWLIST_STATES: ReadonlySet<OnboardingState> = new Set([
  ...PRE_RECOVERY_ALLOWLIST_STATES,
  'UPDATE_CLI',
  'MIGRATE',
  'ORGANIZE',
  'VERIFY_LOCAL',
]);

/** States that may safely be retried from `RECOVERY_REQUIRED`. */
const SAFE_RECOVERY_RETRY_STATES: ReadonlySet<OnboardingState> = new Set([
  'DETECT',
  'PLAN',
  'BACKUP',
  'VERIFY_RECOVERY',
  'UPDATE_CLI',
  'MIGRATE',
  'ORGANIZE',
  'VERIFY_LOCAL',
  'SYNC_CHOICE',
  'ACCOUNT_DEVICE',
  'TRIAL_CHECKOUT',
  'LINK_RESTORE_OR_UPLOAD',
  'SYNC_VERIFY',
]);

/**
 * Return `true` when entering or executing `state` requires a verified
 * recovery backup artifact (inverted safe-by-default allowlist).
 *
 * @param state - Onboarding state to check.
 * @returns `true` for every state not in {@link PRE_RECOVERY_ALLOWLIST_STATES}.
 */
export function requiresVerifiedRecovery(state: OnboardingState): boolean {
  return !PRE_RECOVERY_ALLOWLIST_STATES.has(state);
}

/**
 * Return `true` when entering or executing `state` requires `VERIFY_LOCAL`
 * to have already passed in this run.
 *
 * @param state - Onboarding state to check.
 * @returns `true` for every state not in {@link PRE_VERIFY_LOCAL_ALLOWLIST_STATES}.
 */
export function requiresVerifiedLocal(state: OnboardingState): boolean {
  return !PRE_VERIFY_LOCAL_ALLOWLIST_STATES.has(state);
}

/**
 * Verify that a verified, capture-error-free recovery receipt exists on `record`.
 *
 * @param record - Onboarding run record to check.
 * @returns `true` when `backupReceipt.verified === true` and `captureErrorCount === 0`.
 */
export function hasVerifiedRecovery(record: OnboardingRunRecord): boolean {
  return record.backupReceipt?.verified === true && record.backupReceipt.captureErrorCount === 0;
}

/**
 * Verify that `VERIFY_LOCAL_PASSED` has already succeeded in this run.
 *
 * @param record - Onboarding run record to check.
 * @returns `true` when this run's event trace contains a `VERIFY_LOCAL_PASSED -> SYNC_CHOICE` entry.
 */
export function hasVerifiedLocalInRun(record: OnboardingRunRecord): boolean {
  return record.events.some(
    (entry) => entry.eventType === 'VERIFY_LOCAL_PASSED' && entry.toState === 'SYNC_CHOICE',
  );
}

/**
 * Verify that `SYNC_VERIFY_PASSED` has succeeded in this run with zero conflicts.
 *
 * @param record - Onboarding run record to check.
 * @returns `true` when sync verification passed in this run with `conflictCount === 0`.
 */
export function hasVerifiedSyncInRun(record: OnboardingRunRecord): boolean {
  return (
    record.syncVerification?.verified === true &&
    record.syncVerification.conflictCount === 0 &&
    record.events.some(
      (entry) => entry.eventType === 'SYNC_VERIFY_PASSED' && entry.toState === 'INTRO',
    )
  );
}

/** Build a rejected transition result without mutating `record`. */
function reject(
  record: OnboardingRunRecord,
  code: OnboardingTransitionErrorCode,
  message: string,
): OnboardingTransitionResult {
  return { ok: false, code, message, record };
}

/** Finalize a valid transition, enforcing recovery/verification invariants and secret safety. */
function commit(
  previous: OnboardingRunRecord,
  nextDraft: Omit<OnboardingRunRecord, 'updatedAt' | 'events'>,
  eventType: OnboardingEvent['type'],
  stage: OnboardingVisualStageId,
  summary: string,
  now: string,
  errorInfo?: { readonly code: string; readonly remedy: string },
): OnboardingTransitionResult {
  const trace: OnboardingTraceEntry = {
    seq: previous.events.length + 1,
    at: now,
    eventType,
    fromState: previous.state,
    toState: nextDraft.state,
    stage,
    mutated: nextDraft.mutationCommitted,
    summary,
    errorCode: errorInfo?.code ?? null,
    remedy: errorInfo?.remedy ?? null,
  };
  const nextRecord: OnboardingRunRecord = {
    ...nextDraft,
    updatedAt: now,
    events: [...previous.events, trace],
  };

  // Safe-by-default recovery gate: every state outside PRE_RECOVERY_ALLOWLIST_STATES
  // requires a verified, capture-error-free recovery receipt.
  if (requiresVerifiedRecovery(nextRecord.state) && !hasVerifiedRecovery(nextRecord)) {
    return reject(
      previous,
      'E_RECOVERY_GATE_UNMET',
      `Transition ${eventType} -> ${nextRecord.state} blocked: verified recovery backup is required`,
    );
  }

  // Post-VERIFY_LOCAL gate: no state after VERIFY_LOCAL may be entered unless
  // VERIFY_LOCAL_PASSED occurred in this run (or is occurring right now).
  if (
    requiresVerifiedLocal(nextRecord.state) &&
    eventType !== 'VERIFY_LOCAL_PASSED' &&
    !hasVerifiedLocalInRun(previous)
  ) {
    return reject(
      previous,
      'E_RECOVERY_GATE_UNMET',
      `Transition ${eventType} -> ${nextRecord.state} blocked: VERIFY_LOCAL must pass in this run first`,
    );
  }

  // Completion gate: COMPLETE requires VERIFY_LOCAL (and SYNC_VERIFY when cloud_sync).
  if (nextRecord.state === 'COMPLETE') {
    if (!hasVerifiedLocalInRun(previous)) {
      return reject(
        previous,
        'E_RECOVERY_GATE_UNMET',
        'COMPLETE blocked: VERIFY_LOCAL must pass in this run before completion',
      );
    }
    if (nextRecord.syncChoice.mode === 'cloud_sync' && !hasVerifiedSyncInRun(previous)) {
      return reject(
        previous,
        'E_RECOVERY_GATE_UNMET',
        'COMPLETE blocked: SYNC_VERIFY must pass in this run before cloud sync completion',
      );
    }
    if (nextRecord.syncChoice.mode === 'undecided') {
      return reject(
        previous,
        'E_RECOVERY_GATE_UNMET',
        'COMPLETE blocked: explicit sync choice (local_only or cloud_sync) is required',
      );
    }
  }

  const secretHit = findSecretInPayload(nextRecord);
  if (secretHit !== null) {
    return reject(
      previous,
      'E_SECRET_DETECTED',
      `Transition ${eventType} rejected because payload contains secret data (${secretHit})`,
    );
  }
  return { ok: true, record: nextRecord, trace };
}

/** Enter `RECOVERY_REQUIRED` cleanly with an error record and failed visual stage. */
function enterRecovery(
  record: OnboardingRunRecord,
  eventType: OnboardingEvent['type'],
  error: OnboardingErrorRecord,
  now: string,
  extraPatch?: Partial<Omit<OnboardingRunRecord, 'updatedAt' | 'events'>>,
): OnboardingTransitionResult {
  const stage = error.stage;
  const stages = patchStage(
    record.stages,
    stage,
    {
      status: 'failed',
      detail: error.message,
      remedy: error.remedy,
    },
    now,
  );
  const preservedResumeState: OnboardingState | null =
    record.state === 'RECOVERY_REQUIRED' ||
    record.state === 'PAUSED' ||
    record.state === 'PAUSED_SAFE'
      ? record.resumeState
      : record.state;
  return commit(
    record,
    {
      ...record,
      ...extraPatch,
      state: 'RECOVERY_REQUIRED',
      resumeState: preservedResumeState,
      lastError: error,
      pauseReason: null,
      stages,
    },
    eventType,
    stage,
    `Entered RECOVERY_REQUIRED from ${record.state}: ${error.code}`,
    now,
    { code: error.code, remedy: error.remedy },
  );
}

/**
 * Pure transition function for the CLEO Launchpad onboarding state machine.
 *
 * Enforces every Audit C §6.2 invariant:
 * - Strictly ordered progression across all 25 states and 8 visual stages.
 * - `BACKUP` and `VERIFY_RECOVERY` gate every mutation; any capture error enters `RECOVERY_REQUIRED`.
 * - `MIGRATE` and `ORGANIZE` enter `RECOVERY_REQUIRED` on any failed receipt.
 * - `TRIAL_CHECKOUT_DECLINED` returns cleanly to `SYNC_CHOICE` without altering local data.
 * - `CANCEL` transitions to `CANCELLED` before mutation and `PAUSED_SAFE` after mutation (never claiming unperformed rollback).
 * - Rejects any event payload containing secrets (`E_SECRET_DETECTED`).
 *
 * @param record - Current immutable onboarding run record.
 * @param event - Incoming state-machine event.
 * @param now - Optional ISO-8601 timestamp for deterministic golden traces.
 * @returns Transition result carrying either the updated record + trace or a typed rejection.
 */
export function transitionOnboardingRun(
  record: OnboardingRunRecord,
  event: OnboardingEvent,
  now: string = new Date().toISOString(),
): OnboardingTransitionResult {
  // Secret-guard incoming event before evaluating transitions.
  const secretHit = findSecretInPayload(event);
  if (secretHit !== null) {
    return reject(
      record,
      'E_SECRET_DETECTED',
      `Event ${event.type} rejected because it contains secret data (${secretHit})`,
    );
  }

  // Terminal states never accept further transitions.
  if (isOnboardingTerminalState(record.state)) {
    return reject(
      record,
      'E_INVALID_TRANSITION',
      `Cannot apply ${event.type} to terminal state ${record.state}`,
    );
  }

  // Global cross-cutting events: PAUSE, RESUME, FAIL, RETRY_FROM_RECOVERY, CANCEL.
  switch (event.type) {
    case 'PAUSE': {
      if (
        record.state === 'PAUSED' ||
        record.state === 'PAUSED_SAFE' ||
        record.state === 'RECOVERY_REQUIRED'
      ) {
        return reject(record, 'E_INVALID_TRANSITION', `Cannot PAUSE from state ${record.state}`);
      }
      const stage = resolveVisualStage(record.state, record.resumeState);
      const stages = patchStage(
        record.stages,
        stage,
        {
          status: 'waiting',
          detail: event.reason,
        },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'PAUSED',
          resumeState: record.state,
          pauseReason: event.reason,
          stages,
        },
        event.type,
        stage,
        `Paused at ${record.state}: ${event.reason}`,
        now,
      );
    }

    case 'RESUME': {
      if (record.state !== 'PAUSED' && record.state !== 'PAUSED_SAFE') {
        return reject(record, 'E_INVALID_TRANSITION', `Cannot RESUME from state ${record.state}`);
      }
      if (record.resumeState === null) {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `Cannot RESUME from ${record.state}: no resumeState recorded`,
        );
      }
      const target = record.resumeState;
      if (requiresVerifiedRecovery(target) && !hasVerifiedRecovery(record)) {
        return reject(
          record,
          'E_RECOVERY_GATE_UNMET',
          `Cannot RESUME into ${target}: verified recovery backup is required`,
        );
      }
      if (requiresVerifiedLocal(target) && !hasVerifiedLocalInRun(record)) {
        return reject(
          record,
          'E_RECOVERY_GATE_UNMET',
          `Cannot RESUME into ${target}: VERIFY_LOCAL must pass in this run first`,
        );
      }
      const stage = resolveVisualStage(target);
      const stages = patchStage(
        record.stages,
        stage,
        {
          status: 'active',
          detail: `Resumed at ${target}`,
          remedy: null,
        },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: target,
          resumeState: null,
          pauseReason: null,
          stages,
        },
        event.type,
        stage,
        `Resumed ${target} from ${record.state}`,
        now,
      );
    }

    case 'FAIL': {
      return enterRecovery(record, event.type, event.error, now);
    }

    case 'RETRY_FROM_RECOVERY': {
      if (record.state !== 'RECOVERY_REQUIRED') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `Cannot RETRY_FROM_RECOVERY from state ${record.state}`,
        );
      }
      const target = event.targetState ?? record.resumeState;
      if (target === null || !SAFE_RECOVERY_RETRY_STATES.has(target)) {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `Cannot retry recovery into unsafe or missing state ${String(target)}`,
        );
      }
      if (requiresVerifiedRecovery(target) && !hasVerifiedRecovery(record)) {
        return reject(
          record,
          'E_RECOVERY_GATE_UNMET',
          `Cannot RETRY_FROM_RECOVERY into ${target}: verified recovery backup is required`,
        );
      }
      if (requiresVerifiedLocal(target) && !hasVerifiedLocalInRun(record)) {
        return reject(
          record,
          'E_RECOVERY_GATE_UNMET',
          `Cannot RETRY_FROM_RECOVERY into ${target}: VERIFY_LOCAL must pass in this run first`,
        );
      }
      const stage = resolveVisualStage(target);
      const stages = patchStage(
        record.stages,
        stage,
        {
          status: 'active',
          detail: `Retrying ${target} after recovery`,
          remedy: null,
        },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: target,
          resumeState: null,
          lastError: null,
          pauseReason: null,
          stages,
        },
        event.type,
        stage,
        `Retrying ${target} from RECOVERY_REQUIRED`,
        now,
      );
    }

    case 'CANCEL': {
      const stage = resolveVisualStage(record.state, record.resumeState);
      if (record.mutationCommitted) {
        const preservedResume =
          record.state === 'PAUSED' ||
          record.state === 'PAUSED_SAFE' ||
          record.state === 'RECOVERY_REQUIRED'
            ? record.resumeState
            : record.state;
        const reason =
          event.reason ??
          'Cancelled after local mutations began; stopped safely without claiming unperformed rollback';
        const stages = patchStage(
          record.stages,
          stage,
          {
            status: 'warning',
            detail: reason,
            remedy:
              record.backupReceipt?.restoreHint ??
              'Resume with `cleo launchpad resume` or restore from your verified backup',
          },
          now,
        );
        return commit(
          record,
          {
            ...record,
            state: 'PAUSED_SAFE',
            resumeState: preservedResume,
            pauseReason: reason,
            stages,
          },
          event.type,
          stage,
          `Cancelled after mutation -> PAUSED_SAFE (${reason})`,
          now,
        );
      }

      const reason = event.reason ?? 'Cancelled by user before any mutation';
      const stages = patchStage(
        record.stages,
        stage,
        {
          status: 'skipped',
          detail: reason,
        },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'CANCELLED',
          resumeState: null,
          pauseReason: reason,
          stages,
        },
        event.type,
        stage,
        `Cancelled before mutation -> CANCELLED (${reason})`,
        now,
      );
    }

    default:
      break;
  }

  // State-specific transitions along the canonical Launchpad graph.
  switch (event.type) {
    case 'BEGIN_DETECT': {
      if (record.state !== 'START') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `BEGIN_DETECT requires START, got ${record.state}`,
        );
      }
      const stages = patchStage(
        record.stages,
        'detect',
        { status: 'active', detail: 'Scanning package metadata, providers, and read-only probes' },
        now,
      );
      return commit(
        record,
        { ...record, state: 'DETECT', stages },
        event.type,
        'detect',
        'Started read-only DETECT stage',
        now,
      );
    }

    case 'DETECT_COMPLETED': {
      if (record.state !== 'DETECT') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `DETECT_COMPLETED requires DETECT, got ${record.state}`,
        );
      }
      const { report } = event;
      const projectIds = report.projects.map((p) => p.projectId);
      const installedVersion = report.update.installedVersion;
      const targetVersion = report.update.updateAvailable ? report.update.targetVersion : null;
      const versionNote = targetVersion
        ? `${installedVersion} -> ${targetVersion}`
        : `${installedVersion} (current)`;
      const stages = patchStage(
        record.stages,
        'detect',
        {
          status: 'done',
          detail: `${report.installKind}; ${versionNote}; ${projectIds.length} project(s)`,
        },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'OFFER_ONBOARDING',
          installedVersion,
          targetVersion,
          projectIds,
          detect: report,
          stages,
        },
        event.type,
        'detect',
        `Detected ${report.installKind} install (${projectIds.length} project(s))`,
        now,
      );
    }

    case 'DECLINE_ONBOARDING': {
      if (record.state !== 'OFFER_ONBOARDING') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `DECLINE_ONBOARDING requires OFFER_ONBOARDING, got ${record.state}`,
        );
      }
      const stages = patchStage(
        record.stages,
        'detect',
        {
          status: 'skipped',
          detail: event.reason ?? 'Onboarding declined; local installation left unchanged',
        },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'LOCAL_UNCHANGED',
          preference: 'declined',
          stages,
        },
        event.type,
        'detect',
        'Declined onboarding and persisted preference -> LOCAL_UNCHANGED',
        now,
      );
    }

    case 'ACCEPT_ONBOARDING': {
      if (record.state !== 'OFFER_ONBOARDING') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `ACCEPT_ONBOARDING requires OFFER_ONBOARDING, got ${record.state}`,
        );
      }
      return commit(
        record,
        { ...record, state: 'CHOOSE_AVENUE' },
        event.type,
        'detect',
        'Accepted onboarding offer -> CHOOSE_AVENUE',
        now,
      );
    }

    case 'SELECT_AVENUE': {
      if (record.state !== 'CHOOSE_AVENUE') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `SELECT_AVENUE requires CHOOSE_AVENUE, got ${record.state}`,
        );
      }
      const stages = patchStage(
        record.stages,
        'detect',
        {
          status: 'done',
          detail:
            event.avenue === 'ai_guided'
              ? `Avenue: AI-guided (${event.providerId ?? 'auto'})`
              : 'Avenue: CLEO Launchpad',
        },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'PLAN',
          avenue: event.avenue,
          selectedProviderId: event.avenue === 'ai_guided' ? (event.providerId ?? null) : null,
          stages,
        },
        event.type,
        'detect',
        `Selected avenue ${event.avenue} -> PLAN`,
        now,
      );
    }

    case 'PLAN_READY': {
      if (record.state !== 'PLAN') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `PLAN_READY requires PLAN, got ${record.state}`,
        );
      }
      return commit(
        record,
        {
          ...record,
          state: 'CONFIRM_PLAN',
          plan: event.plan,
          targetVersion: event.plan.willUpdateCli ? event.plan.targetVersion : null,
          projectIds: [...event.plan.projectIds],
        },
        event.type,
        'detect',
        `Generated plan ${event.plan.planId} (${event.plan.steps.length} steps) -> CONFIRM_PLAN`,
        now,
      );
    }

    case 'CONFIRM_PLAN': {
      if (record.state !== 'CONFIRM_PLAN') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `CONFIRM_PLAN requires CONFIRM_PLAN, got ${record.state}`,
        );
      }
      const plan =
        record.plan && event.updateCli !== undefined
          ? { ...record.plan, willUpdateCli: event.updateCli }
          : record.plan;
      const stages = patchStage(
        record.stages,
        'backup',
        { status: 'active', detail: 'Creating recovery backup before any mutation' },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'BACKUP',
          plan,
          stages,
        },
        event.type,
        'backup',
        'Confirmed plan -> BACKUP',
        now,
      );
    }

    case 'BACKUP_COMPLETED': {
      if (record.state !== 'BACKUP') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `BACKUP_COMPLETED requires BACKUP, got ${record.state}`,
        );
      }
      const { receipt } = event;
      if (receipt.captureErrorCount > 0) {
        return enterRecovery(
          record,
          event.type,
          {
            code: 'E_BACKUP_CAPTURE_ERRORS',
            state: 'BACKUP',
            stage: 'backup',
            message: `Backup ${receipt.backupId} reported ${receipt.captureErrorCount} capture error(s); refusing to proceed`,
            remedy:
              'Resolve disk/file access issues and retry backup with `cleo launchpad resume` before any migration',
            recoverable: true,
            occurredAt: now,
          },
          now,
          { backupReceipt: receipt },
        );
      }
      const stages = patchStage(
        record.stages,
        'backup',
        {
          status: 'active',
          detail: `Backup ${receipt.backupId} created (${receipt.scope}); verifying recovery artifact`,
          receipt: receipt.backupId,
        },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'VERIFY_RECOVERY',
          backupReceipt: receipt,
          stages,
        },
        event.type,
        'backup',
        `Backup ${receipt.backupId} completed -> VERIFY_RECOVERY`,
        now,
      );
    }

    case 'VERIFY_RECOVERY_PASSED': {
      if (record.state !== 'VERIFY_RECOVERY') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `VERIFY_RECOVERY_PASSED requires VERIFY_RECOVERY, got ${record.state}`,
        );
      }
      if (record.backupReceipt === null || record.backupReceipt.captureErrorCount > 0) {
        return reject(
          record,
          'E_RECOVERY_GATE_UNMET',
          'VERIFY_RECOVERY_PASSED requires a capture-error-free backup receipt',
        );
      }
      const verifiedReceipt = {
        ...record.backupReceipt,
        verified: true,
        verifiedAt: event.verifiedAt,
        manifestHash: event.manifestHash ?? record.backupReceipt.manifestHash,
      };
      let stages = patchStage(
        record.stages,
        'backup',
        {
          status: verifiedReceipt.scope === 'fresh_baseline' ? 'skipped' : 'done',
          detail:
            verifiedReceipt.scope === 'fresh_baseline'
              ? 'Fresh install baseline verified (no existing stores to snapshot)'
              : `Verified ${verifiedReceipt.scope} backup (${verifiedReceipt.backupId})`,
          receipt: verifiedReceipt.backupId,
          remedy: null,
        },
        now,
      );
      stages = patchStage(
        stages,
        'update_migrate',
        { status: 'active', detail: 'Checking CLI update step' },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'UPDATE_CLI',
          backupReceipt: verifiedReceipt,
          stages,
        },
        event.type,
        'backup',
        `Recovery verified (${verifiedReceipt.backupId}) -> UPDATE_CLI`,
        now,
      );
    }

    case 'UPDATE_CLI_STARTED': {
      if (record.state !== 'UPDATE_CLI') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `UPDATE_CLI_STARTED requires UPDATE_CLI, got ${record.state}`,
        );
      }
      if (!hasVerifiedRecovery(record)) {
        return reject(
          record,
          'E_RECOVERY_GATE_UNMET',
          'UPDATE_CLI_STARTED blocked: verified recovery backup is required before mutating CLI',
        );
      }
      const stages = patchStage(
        record.stages,
        'update_migrate',
        {
          status: 'active',
          detail: `Updating CLI ${record.installedVersion} -> ${event.targetVersion}`,
        },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'UPDATE_CLI',
          targetVersion: event.targetVersion,
          mutationCommitted: true,
          stages,
        },
        event.type,
        'update_migrate',
        `Started CLI update to ${event.targetVersion}`,
        now,
      );
    }

    case 'UPDATE_CLI_COMPLETED': {
      if (record.state !== 'UPDATE_CLI') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `UPDATE_CLI_COMPLETED requires UPDATE_CLI, got ${record.state}`,
        );
      }
      if (!hasVerifiedRecovery(record)) {
        return reject(
          record,
          'E_RECOVERY_GATE_UNMET',
          'UPDATE_CLI_COMPLETED blocked: verified recovery backup is required before MIGRATE',
        );
      }
      const stages = patchStage(
        record.stages,
        'update_migrate',
        {
          status: 'active',
          detail: `CLI updated to ${event.newVersion}; running store migrations`,
        },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'MIGRATE',
          installedVersion: event.newVersion,
          targetVersion: event.newVersion,
          mutationCommitted: true,
          stages,
        },
        event.type,
        'update_migrate',
        `CLI updated to ${event.newVersion} -> MIGRATE`,
        now,
      );
    }

    case 'UPDATE_CLI_SKIPPED': {
      if (record.state !== 'UPDATE_CLI') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `UPDATE_CLI_SKIPPED requires UPDATE_CLI, got ${record.state}`,
        );
      }
      if (!hasVerifiedRecovery(record)) {
        return reject(
          record,
          'E_RECOVERY_GATE_UNMET',
          'UPDATE_CLI_SKIPPED blocked: verified recovery backup is required before MIGRATE',
        );
      }
      const stages = patchStage(
        record.stages,
        'update_migrate',
        {
          status: 'active',
          detail: `CLI update skipped (${event.reason}); checking migrations`,
        },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'MIGRATE',
          stages,
        },
        event.type,
        'update_migrate',
        `Skipped CLI update (${event.reason}) -> MIGRATE`,
        now,
      );
    }

    case 'MIGRATE_COMPLETED': {
      if (record.state !== 'MIGRATE') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `MIGRATE_COMPLETED requires MIGRATE, got ${record.state}`,
        );
      }
      if (!hasVerifiedRecovery(record)) {
        return reject(
          record,
          'E_RECOVERY_GATE_UNMET',
          'MIGRATE_COMPLETED blocked: verified recovery backup is required before mutating stores',
        );
      }
      const combinedReceipts = [...record.migrationReceipts, ...event.receipts];
      const appliedCount = event.receipts.filter((r) => r.status === 'applied').length;
      const mutated = record.mutationCommitted || appliedCount > 0;
      const failed = event.receipts.find((r) => r.status === 'failed');
      if (failed) {
        return enterRecovery(
          record,
          event.type,
          {
            code: 'E_MIGRATION_ACTION_FAILED',
            state: 'MIGRATE',
            stage: 'update_migrate',
            message: `Migration action '${failed.action}' failed: ${failed.details}`,
            remedy:
              failed.remedy ??
              'Inspect migration failure and retry with `cleo launchpad resume` or restore from backup',
            recoverable: true,
            occurredAt: now,
          },
          now,
          {
            mutationCommitted: mutated,
            migrationReceipts: combinedReceipts,
          },
        );
      }
      const allNoop =
        event.receipts.length === 0 ||
        event.receipts.every((r) => r.kind === 'noop' || r.status === 'skipped');
      let stages = patchStage(
        record.stages,
        'update_migrate',
        {
          status: allNoop && !record.plan?.willUpdateCli ? 'skipped' : 'done',
          detail: allNoop
            ? 'No store migrations required'
            : `Applied ${appliedCount} migration action(s)`,
          receipt: event.receipts.at(-1)?.receiptId ?? null,
          remedy: null,
        },
        now,
      );
      stages = patchStage(
        stages,
        'organize',
        {
          status: 'active',
          detail: 'Organizing identities, registry, providers, and legacy receipts',
        },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'ORGANIZE',
          mutationCommitted: mutated,
          migrationReceipts: combinedReceipts,
          stages,
        },
        event.type,
        'update_migrate',
        `MIGRATE completed (${event.receipts.length} receipt(s)) -> ORGANIZE`,
        now,
      );
    }

    case 'ORGANIZE_COMPLETED': {
      if (record.state !== 'ORGANIZE') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `ORGANIZE_COMPLETED requires ORGANIZE, got ${record.state}`,
        );
      }
      if (!hasVerifiedRecovery(record)) {
        return reject(
          record,
          'E_RECOVERY_GATE_UNMET',
          'ORGANIZE_COMPLETED blocked: verified recovery backup is required before organizing workspace',
        );
      }
      const combinedReceipts = [...record.migrationReceipts, ...event.receipts];
      const appliedCount = event.receipts.filter((r) => r.status === 'applied').length;
      const mutated = record.mutationCommitted || appliedCount > 0;
      const failed = event.receipts.find((r) => r.status === 'failed');
      if (failed) {
        return enterRecovery(
          record,
          event.type,
          {
            code: 'E_ORGANIZE_ACTION_FAILED',
            state: 'ORGANIZE',
            stage: 'organize',
            message: `Organize action '${failed.action}' failed: ${failed.details}`,
            remedy:
              failed.remedy ??
              'Resolve the organize conflict and retry with `cleo launchpad resume`',
            recoverable: true,
            occurredAt: now,
          },
          now,
          {
            mutationCommitted: mutated,
            migrationReceipts: combinedReceipts,
          },
        );
      }
      const stages = patchStage(
        record.stages,
        'organize',
        {
          status: 'active',
          detail: `Organized ${appliedCount} item(s); verifying local installation`,
          receipt: event.receipts.at(-1)?.receiptId ?? null,
        },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'VERIFY_LOCAL',
          mutationCommitted: mutated,
          migrationReceipts: combinedReceipts,
          stages,
        },
        event.type,
        'organize',
        `ORGANIZE completed (${event.receipts.length} receipt(s)) -> VERIFY_LOCAL`,
        now,
      );
    }

    case 'VERIFY_LOCAL_PASSED': {
      if (record.state !== 'VERIFY_LOCAL') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `VERIFY_LOCAL_PASSED requires VERIFY_LOCAL, got ${record.state}`,
        );
      }
      let stages = patchStage(
        record.stages,
        'organize',
        { status: 'done', detail: event.details, remedy: null },
        now,
      );
      stages = patchStage(
        stages,
        'sync_choice',
        { status: 'waiting', detail: 'Choose Local only or Sync with Cleo Nexus' },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'SYNC_CHOICE',
          stages,
        },
        event.type,
        'sync_choice',
        `Local verification passed -> SYNC_CHOICE`,
        now,
      );
    }

    case 'CHOOSE_SYNC': {
      if (record.state !== 'SYNC_CHOICE') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `CHOOSE_SYNC requires SYNC_CHOICE, got ${record.state}`,
        );
      }
      const syncChoice = {
        mode: event.mode,
        decidedAt: now,
        uploadConsent: event.mode === 'cloud_sync' ? (event.uploadConsent ?? false) : false,
        restoreConsent: event.mode === 'cloud_sync' ? (event.restoreConsent ?? false) : false,
      };
      if (event.mode === 'local_only') {
        let stages = patchStage(
          record.stages,
          'sync_choice',
          { status: 'done', detail: 'Local only (no cloud account required)' },
          now,
        );
        stages = patchStage(
          stages,
          'account_trial',
          { status: 'skipped', detail: 'Skipped (local-only mode)' },
          now,
        );
        stages = patchStage(
          stages,
          'verify_sync',
          { status: 'skipped', detail: 'Skipped (local-only mode)' },
          now,
        );
        return commit(
          record,
          {
            ...record,
            state: 'LOCAL_READY',
            syncChoice,
            entitlement: {
              ...record.entitlement,
              status: record.entitlement.status === 'declined' ? 'declined' : 'not_required',
            },
            stages,
          },
          event.type,
          'sync_choice',
          'Selected local-only mode -> LOCAL_READY',
          now,
        );
      }

      let stages = patchStage(
        record.stages,
        'sync_choice',
        { status: 'done', detail: 'Sync with Cleo Nexus selected' },
        now,
      );
      stages = patchStage(
        stages,
        'account_trial',
        { status: 'active', detail: 'Awaiting Cleo Nexus device sign-in' },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'ACCOUNT_DEVICE',
          syncChoice,
          stages,
        },
        event.type,
        'account_trial',
        'Selected cloud sync -> ACCOUNT_DEVICE',
        now,
      );
    }

    case 'LOCAL_READY_CONFIRMED': {
      if (record.state !== 'LOCAL_READY') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `LOCAL_READY_CONFIRMED requires LOCAL_READY, got ${record.state}`,
        );
      }
      const stages = patchStage(
        record.stages,
        'intro',
        { status: 'active', detail: 'Local CLEO ready (briefing, Studio, first task)' },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'INTRO',
          stages,
        },
        event.type,
        'intro',
        'Local installation confirmed ready -> INTRO',
        now,
      );
    }

    case 'ACCOUNT_DEVICE_LINKED': {
      if (record.state !== 'ACCOUNT_DEVICE') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `ACCOUNT_DEVICE_LINKED requires ACCOUNT_DEVICE, got ${record.state}`,
        );
      }
      const nextState: OnboardingState = event.requiresTrialCheckout
        ? 'TRIAL_CHECKOUT'
        : 'LINK_RESTORE_OR_UPLOAD';
      const entitlement: OnboardingEntitlementState = {
        ...record.entitlement,
        organizationId: event.organizationId ?? record.entitlement.organizationId,
        handoffSessionId: event.handoffSessionId ?? record.entitlement.handoffSessionId,
        status: event.requiresTrialCheckout ? 'pending_checkout' : record.entitlement.status,
      };
      const stages = patchStage(
        record.stages,
        'account_trial',
        {
          status: event.requiresTrialCheckout ? 'waiting' : 'active',
          detail: event.requiresTrialCheckout
            ? 'Device linked; awaiting Nexus web trial checkout'
            : 'Device linked; linking project for restore or initial upload',
        },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: nextState,
          entitlement,
          stages,
        },
        event.type,
        'account_trial',
        `Device enrolled -> ${nextState}`,
        now,
      );
    }

    case 'TRIAL_CHECKOUT_COMPLETED': {
      if (record.state !== 'TRIAL_CHECKOUT') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `TRIAL_CHECKOUT_COMPLETED requires TRIAL_CHECKOUT, got ${record.state}`,
        );
      }
      const stages = patchStage(
        record.stages,
        'account_trial',
        {
          status: 'active',
          detail: `Entitlement active (${event.entitlement.status}); linking project`,
        },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'LINK_RESTORE_OR_UPLOAD',
          entitlement: event.entitlement,
          stages,
        },
        event.type,
        'account_trial',
        `Trial checkout completed (${event.entitlement.status}) -> LINK_RESTORE_OR_UPLOAD`,
        now,
      );
    }

    case 'TRIAL_CHECKOUT_DECLINED': {
      if (record.state !== 'TRIAL_CHECKOUT') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `TRIAL_CHECKOUT_DECLINED requires TRIAL_CHECKOUT, got ${record.state}`,
        );
      }
      const reason = event.reason ?? 'Trial checkout declined; local CLEO remains unchanged';
      let stages = patchStage(
        record.stages,
        'account_trial',
        { status: 'skipped', detail: reason },
        now,
      );
      stages = patchStage(
        stages,
        'sync_choice',
        { status: 'waiting', detail: 'Choose Local only or retry Sync with Cleo Nexus' },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'SYNC_CHOICE',
          syncChoice: {
            mode: 'undecided',
            decidedAt: null,
            uploadConsent: false,
            restoreConsent: false,
          },
          entitlement: {
            ...record.entitlement,
            status: 'declined',
            verifiedAt: now,
          },
          stages,
        },
        event.type,
        'sync_choice',
        `Trial checkout declined -> SYNC_CHOICE (${reason})`,
        now,
      );
    }

    case 'LINK_RESTORE_OR_UPLOAD_COMPLETED': {
      if (record.state !== 'LINK_RESTORE_OR_UPLOAD') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `LINK_RESTORE_OR_UPLOAD_COMPLETED requires LINK_RESTORE_OR_UPLOAD, got ${record.state}`,
        );
      }
      if (!hasVerifiedRecovery(record)) {
        return reject(
          record,
          'E_RECOVERY_GATE_UNMET',
          'LINK_RESTORE_OR_UPLOAD_COMPLETED blocked: verified recovery backup is required before cloud sync mutations',
        );
      }
      let stages = patchStage(
        record.stages,
        'account_trial',
        { status: 'done', detail: event.details },
        now,
      );
      stages = patchStage(
        stages,
        'verify_sync',
        { status: 'active', detail: 'Verifying remote head, conflicts, and recovery key' },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'SYNC_VERIFY',
          mutationCommitted: true,
          stages,
        },
        event.type,
        'verify_sync',
        `Link/sync setup complete -> SYNC_VERIFY`,
        now,
      );
    }

    case 'SYNC_VERIFY_PASSED': {
      if (record.state !== 'SYNC_VERIFY') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `SYNC_VERIFY_PASSED requires SYNC_VERIFY, got ${record.state}`,
        );
      }
      if (!event.receipt.verified || event.receipt.conflictCount > 0) {
        return enterRecovery(
          record,
          event.type,
          {
            code: 'E_SYNC_VERIFY_FAILED',
            state: 'SYNC_VERIFY',
            stage: 'verify_sync',
            message: `Sync verification incomplete (verified=${String(event.receipt.verified)}, conflicts=${event.receipt.conflictCount})`,
            remedy: 'Run `cleo cloud status` and `cleo cloud verify`, then resume onboarding',
            recoverable: true,
            occurredAt: now,
          },
          now,
          { syncVerification: event.receipt },
        );
      }
      let stages = patchStage(
        record.stages,
        'verify_sync',
        { status: 'done', detail: event.receipt.details, remedy: null },
        now,
      );
      stages = patchStage(
        stages,
        'intro',
        { status: 'active', detail: 'Synced workspace ready (Studio, Nexus PWA bookmark)' },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'INTRO',
          syncVerification: event.receipt,
          stages,
        },
        event.type,
        'verify_sync',
        'Sync verification passed -> INTRO',
        now,
      );
    }

    case 'INTRO_COMPLETED': {
      if (record.state !== 'INTRO') {
        return reject(
          record,
          'E_INVALID_TRANSITION',
          `INTRO_COMPLETED requires INTRO, got ${record.state}`,
        );
      }
      const stages = patchStage(
        record.stages,
        'intro',
        {
          status: 'done',
          detail:
            record.syncChoice.mode === 'cloud_sync'
              ? 'CLEO Launchpad complete (cloud sync active)'
              : 'CLEO Launchpad complete (local mode active)',
        },
        now,
      );
      return commit(
        record,
        {
          ...record,
          state: 'COMPLETE',
          preference: 'completed',
          completedAt: now,
          resumeState: null,
          lastError: null,
          pauseReason: null,
          stages,
        },
        event.type,
        'intro',
        'Onboarding intro completed -> COMPLETE',
        now,
      );
    }
  }
}
