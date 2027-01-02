/**
 * Atomic, cross-process locked local store for CLEO Launchpad onboarding runs
 * under `<cleoHome>/onboarding/` (D11298, T15313).
 *
 * Replaces stateless wizard execution and browser-local Studio progress with a
 * single durable, secret-free, schema-validated run record and offer preference
 * persisted atomically under `<cleoHome>`.
 *
 * @module core/onboarding/run-store
 * @task T15313
 * @epic T15310
 */

import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  ONBOARDING_RUN_SCHEMA_VERSION,
  type OnboardingIndexRecord,
  type OnboardingOfferPreference,
  type OnboardingRunRecord,
  onboardingIndexRecordSchema,
  onboardingRunRecordSchema,
} from '@cleocode/contracts/onboarding.js';
import { CleoError } from '../errors.js';
import { getCleoHome } from '../paths.js';
import { atomicWriteJson, safeReadFile } from '../store/atomic.js';
import { acquireAbandonableLock } from '../store/lock.js';
import { assertNoSecretsInRunRecord } from './state-machine.js';

/** Strict pattern preventing path traversal in run IDs. */
const RUN_ID_PATTERN = /^[a-zA-Z0-9_-]{4,128}$/;

/** Directory name under `<cleoHome>` storing onboarding runs and preferences. */
export const ONBOARDING_DIR_NAME = 'onboarding';

/** Subdirectory under `<cleoHome>/onboarding/` holding individual run files. */
export const ONBOARDING_RUNS_SUBDIR = 'runs';

/** Index filename under `<cleoHome>/onboarding/` holding current run pointer and preference. */
export const ONBOARDING_INDEX_FILE = 'current-run.json';

/** Lock sentinel filename under `<cleoHome>/onboarding/`. */
export const ONBOARDING_LOCK_FILE = '.lock';

/** Options for constructing an {@link OnboardingRunStore}. */
export interface OnboardingRunStoreOptions {
  /** Override `<cleoHome>` (defaults to {@link getCleoHome}). */
  readonly cleoHome?: string;
  /** Lock stale threshold in milliseconds (defaults to `15_000`). */
  readonly lockStaleMs?: number;
  /** Lock acquisition retry count (defaults to `5`). */
  readonly lockRetries?: number;
}

/** Public interface for the atomic locked onboarding run-record store. */
export interface OnboardingRunStore {
  /** Absolute directory `<cleoHome>/onboarding`. */
  readonly rootDir: string;
  /** Read a specific run record by ID without creating any files; returns `null` if absent. */
  loadRun(runId: string): Promise<OnboardingRunRecord | null>;
  /** Read the current/latest run record without creating any files; returns `null` if absent. */
  loadCurrentRun(): Promise<OnboardingRunRecord | null>;
  /** Read persisted onboarding preference and current run pointer without creating any files. */
  loadIndex(): Promise<OnboardingIndexRecord>;
  /** List all persisted run IDs sorted newest-last (lexicographic). Read-only. */
  listRunIds(): Promise<string[]>;
  /**
   * Atomically persist a validated, secret-free run record under exclusive lock,
   * update `current-run.json`, and read back the written record to confirm durability.
   */
  saveRun(record: OnboardingRunRecord): Promise<OnboardingRunRecord>;
  /**
   * Execute an atomic read-modify-write update on an existing run under exclusive lock.
   */
  updateRun(
    runId: string,
    updater: (current: OnboardingRunRecord) => OnboardingRunRecord,
  ): Promise<OnboardingRunRecord>;
  /**
   * Persist only the first-run onboarding offer preference (`ask` | `completed` | `declined`)
   * atomically under exclusive lock.
   */
  savePreference(
    preference: OnboardingOfferPreference,
    now?: string,
  ): Promise<OnboardingIndexRecord>;
  /** Persist that no question is due before `askAgainAt` (the person answered "later"). */
  saveAskAgainAt(askAgainAt: string): Promise<OnboardingIndexRecord>;
}

/** Validate a run ID against {@link RUN_ID_PATTERN}. */
function assertValidRunId(runId: string): void {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new CleoError(
      ExitCode.INVALID_INPUT,
      `Invalid onboarding runId '${runId}': expected 4-128 alphanumeric, underscore, or hyphen characters`,
    );
  }
}

/**
 * Resolve `<cleoHome>/onboarding`.
 *
 * @param cleoHome - Optional CLEO home override.
 * @returns Absolute path to the onboarding state directory.
 */
export function getOnboardingDir(cleoHome?: string): string {
  return join(cleoHome ?? getCleoHome(), ONBOARDING_DIR_NAME);
}

/**
 * Resolve `<cleoHome>/onboarding/runs/<runId>.json`.
 *
 * @param runId - Validated onboarding run identifier.
 * @param cleoHome - Optional CLEO home override.
 * @returns Absolute path to the run record file.
 */
export function getOnboardingRunPath(runId: string, cleoHome?: string): string {
  assertValidRunId(runId);
  return join(getOnboardingDir(cleoHome), ONBOARDING_RUNS_SUBDIR, `${runId}.json`);
}

/**
 * Resolve `<cleoHome>/onboarding/current-run.json`.
 *
 * @param cleoHome - Optional CLEO home override.
 * @returns Absolute path to the onboarding index file.
 */
export function getOnboardingIndexPath(cleoHome?: string): string {
  return join(getOnboardingDir(cleoHome), ONBOARDING_INDEX_FILE);
}

/** Parse and validate a persisted run record JSON string. */
function parseRunRecordJson(raw: string, filePath: string): OnboardingRunRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CleoError(ExitCode.FILE_ERROR, `Corrupt onboarding run record JSON at ${filePath}`, {
      cause: err,
    });
  }
  const result = onboardingRunRecordSchema.safeParse(parsed);
  if (!result.success) {
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Onboarding run record schema validation failed at ${filePath}: ${result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  return result.data;
}

/** The way on from a damaged index, which CLEO never rewrites itself. */
function damagedIndexFix(filePath: string): string {
  return `Move the damaged file away (mv '${filePath}' '${filePath}.damaged'), then run the command again`;
}

/** Parse and validate the persisted onboarding index JSON string. */
function parseIndexRecordJson(raw: string, filePath: string): OnboardingIndexRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CleoError(ExitCode.FILE_ERROR, `Corrupt onboarding index JSON at ${filePath}`, {
      cause: err,
      fix: damagedIndexFix(filePath),
    });
  }
  const result = onboardingIndexRecordSchema.safeParse(parsed);
  if (!result.success) {
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Onboarding index schema validation failed at ${filePath}: ${result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      { fix: damagedIndexFix(filePath) },
    );
  }
  return result.data;
}

/**
 * Create an atomic, cross-process locked {@link OnboardingRunStore} rooted at `<cleoHome>/onboarding`.
 *
 * Read operations (`loadRun`, `loadCurrentRun`, `loadIndex`, `listRunIds`) are
 * strictly read-only and create no directories or lock files when state is absent.
 * Write operations (`saveRun`, `updateRun`, `savePreference`) acquire a `proper-lockfile`
 * lock, enforce schema + secret checks, write atomically with owner-only `0o600` mode,
 * and verify durability by reading back the persisted file.
 *
 * @param options - Optional home directory and lock tuning.
 * @returns Configured {@link OnboardingRunStore}.
 */
export function createOnboardingRunStore(
  options: OnboardingRunStoreOptions = {},
): OnboardingRunStore {
  const cleoHome = options.cleoHome ?? getCleoHome();
  const rootDir = getOnboardingDir(cleoHome);
  const runsDir = join(rootDir, ONBOARDING_RUNS_SUBDIR);
  const indexPath = join(rootDir, ONBOARDING_INDEX_FILE);
  const lockSentinelPath = join(rootDir, ONBOARDING_LOCK_FILE);
  const lockStaleMs = options.lockStaleMs ?? 15_000;
  const lockRetries = options.lockRetries ?? 5;

  async function withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(runsDir, { recursive: true, mode: 0o700 });
    if (!existsSync(lockSentinelPath)) {
      await writeFile(lockSentinelPath, '', { encoding: 'utf8', mode: 0o600, flag: 'a' });
    }
    let compromised = false;
    const lock = await acquireAbandonableLock(lockSentinelPath, {
      stale: lockStaleMs,
      retries: lockRetries,
      onCompromised: () => {
        compromised = true;
      },
    });
    try {
      return await fn();
    } finally {
      if (compromised) {
        await lock.abandon();
      } else {
        await lock.release();
      }
    }
  }

  async function readIndexRaw(): Promise<OnboardingIndexRecord> {
    const raw = await safeReadFile(indexPath);
    if (raw === null) {
      return {
        schemaVersion: ONBOARDING_RUN_SCHEMA_VERSION,
        preference: 'ask',
        currentRunId: null,
        updatedAt: new Date(0).toISOString(),
      };
    }
    return parseIndexRecordJson(raw, indexPath);
  }

  async function readRunRaw(runId: string): Promise<OnboardingRunRecord | null> {
    const filePath = getOnboardingRunPath(runId, cleoHome);
    const raw = await safeReadFile(filePath);
    if (raw === null) return null;
    return parseRunRecordJson(raw, filePath);
  }

  async function writeValidatedRunUnlocked(
    record: OnboardingRunRecord,
  ): Promise<OnboardingRunRecord> {
    const validated = onboardingRunRecordSchema.safeParse(record);
    if (!validated.success) {
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `Refusing to persist invalid onboarding run record: ${validated.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      );
    }
    assertNoSecretsInRunRecord(validated.data);

    const runPath = getOnboardingRunPath(validated.data.runId, cleoHome);
    await atomicWriteJson(runPath, validated.data, { mode: 0o600 });

    const existingIndex = await readIndexRaw();
    const nextPreference: OnboardingOfferPreference =
      validated.data.preference !== 'ask' ? validated.data.preference : existingIndex.preference;

    const nextIndex: OnboardingIndexRecord = {
      ...existingIndex,
      schemaVersion: ONBOARDING_RUN_SCHEMA_VERSION,
      preference: nextPreference,
      currentRunId: validated.data.runId,
      updatedAt: validated.data.updatedAt,
    };
    await atomicWriteJson(indexPath, nextIndex, { mode: 0o600 });

    // Durable readback verification (replaces silent marker write catch in wizard.ts).
    const readback = await readRunRaw(validated.data.runId);
    if (readback === null || readback.updatedAt !== validated.data.updatedAt) {
      throw new CleoError(
        ExitCode.FILE_ERROR,
        `Onboarding run record readback verification failed for ${validated.data.runId}`,
      );
    }
    return readback;
  }

  return {
    rootDir,

    async loadRun(runId: string): Promise<OnboardingRunRecord | null> {
      return readRunRaw(runId);
    },

    async loadCurrentRun(): Promise<OnboardingRunRecord | null> {
      const index = await readIndexRaw();
      if (index.currentRunId === null) return null;
      return readRunRaw(index.currentRunId);
    },

    async loadIndex(): Promise<OnboardingIndexRecord> {
      return readIndexRaw();
    },

    async listRunIds(): Promise<string[]> {
      if (!existsSync(runsDir)) return [];
      const entries = await readdir(runsDir);
      return entries
        .filter((name) => name.endsWith('.json'))
        .map((name) => name.slice(0, -'.json'.length))
        .filter((id) => RUN_ID_PATTERN.test(id))
        .sort((a, b) => a.localeCompare(b));
    },

    async saveRun(record: OnboardingRunRecord): Promise<OnboardingRunRecord> {
      return withWriteLock(() => writeValidatedRunUnlocked(record));
    },

    async updateRun(
      runId: string,
      updater: (current: OnboardingRunRecord) => OnboardingRunRecord,
    ): Promise<OnboardingRunRecord> {
      assertValidRunId(runId);
      return withWriteLock(async () => {
        const current = await readRunRaw(runId);
        if (current === null) {
          throw new CleoError(
            ExitCode.NOT_FOUND,
            `Onboarding run '${runId}' does not exist in ${runsDir}`,
          );
        }
        const updated = updater(current);
        if (updated === current) {
          return current;
        }
        return writeValidatedRunUnlocked(updated);
      });
    },

    async savePreference(
      preference: OnboardingOfferPreference,
      now: string = new Date().toISOString(),
    ): Promise<OnboardingIndexRecord> {
      return withWriteLock(async () => {
        const current = await readIndexRaw();
        const nextIndex: OnboardingIndexRecord = { ...current, preference, updatedAt: now };
        await atomicWriteJson(indexPath, nextIndex, { mode: 0o600 });
        return nextIndex;
      });
    },

    async saveAskAgainAt(askAgainAt: string): Promise<OnboardingIndexRecord> {
      return withWriteLock(async () => {
        const nextIndex: OnboardingIndexRecord = {
          ...(await readIndexRaw()),
          updatedAt: new Date().toISOString(),
          askAgainAt,
        };
        await atomicWriteJson(indexPath, nextIndex, { mode: 0o600 });
        return nextIndex;
      });
    },
  };
}
