/**
 * Sentient Loop State — Persistent state for the Tier-1 autonomous daemon.
 *
 * Stored in `.cleo/sentient-state.json` (plain JSON, not SQLite) to avoid
 * SQLite WAL conflicts between the long-running daemon process and the
 * main CLEO CLI process. Human-readable for debugging.
 *
 * The file is gitignored (see .gitignore §.cleo/ section) and survives
 * restarts. Only `killSwitch`, `pid`, and `stats` fields are load-bearing
 * across process boundaries.
 *
 * @see ADR-054 — Sentient Loop Tier-1 (autonomous task execution)
 * @task T946
 */

import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Tier2Stats } from '@cleocode/contracts';

/** Schema version for sentient-state.json. Bump on breaking field changes. */
export const SENTIENT_STATE_SCHEMA_VERSION = '1.0' as const;

/**
 * Per-task failure/backoff tracking for stuck detection.
 * Keyed by task id in {@link SentientState.stuckTasks}.
 */
export interface StuckTaskRecord {
  /** Number of consecutive failed spawn attempts for this task. */
  attempts: number;
  /** ISO-8601 timestamp of the most recent failure. */
  lastFailureAt: string;
  /** Unix epoch ms when the next retry becomes eligible. */
  nextRetryAt: number;
  /** Last captured failure reason (truncated to 500 chars). */
  lastReason: string;
  /**
   * Consecutive re-verifications that could not run (test slot busy) since
   * the worker last exited 0. While set, the next attempt re-runs only the
   * verification, not the worker; past `MAX_PENDING_VERIFY` it counts as a
   * failed attempt (T12962).
   */
  pendingVerify?: number;
  /** The worker whose end this entry records, so that one end is never counted twice (T16849). */
  worker?: string;
  /** The start was refused, so no worker ran; it is tried again after `nextRetryAt` (T16849). */
  refused?: true;
}

/** The switch that lets ticks start workers, which costs money (T16849). */
export interface WorkerRunnerSwitch {
  /** Spawn adapter of every worker it starts. */
  adapter: string;
  /** Most workers that may run in the project at once, whoever started them. */
  limit: number;
  /** The epic whose tasks it starts; `null` only when every ready task was allowed on purpose. */
  epicId: string | null;
  /** Most workers it starts in one day. */
  perDay: number;
  /** ISO time it was switched on; it also names this setting, so that no start outlives it. */
  enabledAt: string;
  /** How many of its workers in a row ended without a result. */
  emptyEnds: number;
  /** Why it starts nothing until it is switched on again; `null` while it may start workers. */
  pausedReason: string | null;
}

/**
 * Rolling counters persisted across daemon restarts.
 */
export interface SentientStats {
  /** Total tasks picked by the loop since creation. */
  tasksPicked: number;
  /** Total tasks that completed successfully. */
  tasksCompleted: number;
  /** Total tasks whose spawn exited non-zero. */
  tasksFailed: number;
  /** Total ticks executed (including no-op ticks). */
  ticksExecuted: number;
  /** Total ticks aborted early because kill switch was active. */
  ticksKilled: number;
}

/**
 * Persistent sentient daemon state.
 *
 * Design principles:
 * - `killSwitch` is the single load-bearing kill signal — the daemon re-checks
 *   it between every step of a tick, not just at tick start (Round 2 audit).
 * - `stuckTasks` keys are task ids; values encode backoff + failure counts.
 * - `stuckTimestamps` is a rolling 1-hour window used for the self-pause rule
 *   (5 stucks in 1 hour → killSwitch=true).
 * - `stats` fields are monotonic counters that only ever increase.
 */
export interface SentientState {
  /** JSON schema version for forward-compatibility checks. */
  schemaVersion: typeof SENTIENT_STATE_SCHEMA_VERSION;
  /** PID of the currently running daemon process. null = daemon not running. */
  pid: number | null;
  /** ISO-8601 timestamp when the daemon was last started. */
  startedAt: string | null;
  /** ISO-8601 timestamp of the last completed tick (any outcome). */
  lastTickAt: string | null;
  /**
   * ISO-8601 timestamp of the last cron-callback dispatch — written BEFORE
   * `safeRunTick` is invoked. Distinguishes "cron did not fire" from "cron
   * fired but tick hung" when diagnosing stale `lastTickAt`:
   *
   *   - both stale → cron timer dead (node-cron lock leak, GC'd handle).
   *   - heartbeat fresh + tick stale → tick hung mid-execution.
   *
   * Surfaced by `cleo sentient status` so `lastTickAt - lastCronFiredAt`
   * exposes per-tick duration trend.
   *
   * @task T-DAEMON-LASTTICKAT (T9320 follow-up)
   */
  lastCronFiredAt: string | null;
  /**
   * Kill-switch flag. When true, the daemon re-checks at every step of a tick
   * and exits cleanly without picking or spawning a task.
   */
  killSwitch: boolean;
  /** Reason supplied when killSwitch was last set (diagnostic only). */
  killSwitchReason: string | null;
  /**
   * Consolidation high-water mark — the newest observation `created_at` the
   * dream cycle has already synthesised (T12088).
   *
   * `null`/absent on a fresh state means "nothing consolidated yet", and the
   * cycle falls back to its nominal lookback window.
   *
   * Why this is persisted rather than recomputed: the cycle previously used a
   * fixed `now - 24h` window with no record of its own progress, so each run
   * re-clustered and re-sent material it had already consolidated, while
   * anything that aged past the window was consolidated NEVER rather than
   * later. The watermark makes intake incremental AND lets a pass widen its
   * window to catch up after the daemon has been off.
   *
   * @task T12088
   */
  dreamWatermark?: string | null;
  /**
   * T1074: true when the daemon was paused by `pauseAllTiers(...)` as part of
   * an owner-triggered revert. Separate from `killSwitch` because resume
   * requires owner attestation (not just `cleo sentient resume`).
   */
  pausedByRevert: boolean;
  /**
   * T1074: receipt id of the revert event that triggered the pause. Must match
   * the `afterRevertReceiptId` field in the owner attestation used to resume.
   */
  revertReceiptId: string | null;
  /** Rolling counters; see {@link SentientStats}. */
  stats: SentientStats;
  /** Per-task backoff + failure metadata for retry/stuck detection. */
  stuckTasks: Record<string, StuckTaskRecord>;
  /**
   * Unix-epoch-ms timestamps of `stuck` events within the last hour.
   * When length ≥ 5 the daemon self-pauses (killSwitch=true).
   */
  stuckTimestamps: number[];
  /**
   * Currently-active task id (set while a spawn is in-flight, cleared afterward).
   * Enables `status` to show the in-progress task during a long-running tick.
   */
  activeTaskId: string | null;
  /** Set while ticks may start workers; `null`, the default, means they start none (T16849). */
  workerRunner: WorkerRunnerSwitch | null;
  /**
   * Tier-2 proposal queue enabled flag.
   *
   * Default: `false` — Tier 2 is OFF by default to prevent surprise proposal
   * floods on first daemon start. Owner enables via `cleo sentient propose enable`
   * (patches this flag). See ADR-054 §Tier-2.
   *
   * @task T1008
   */
  tier2Enabled: boolean;
  /**
   * Rolling counters for Tier-2 proposal activity.
   *
   * @task T1008
   */
  tier2Stats: Tier2Stats;
  /**
   * T1030: Tier-3 autonomous auto-merge tick enabled flag.
   *
   * Default: `false` — Tier 3 is OFF by default. Owner opts in via
   * configuration or `cleo sentient tier3 enable`.
   */
  tier3Enabled: boolean;
  /**
   * T1030: ISO-8601 timestamp of the last Tier-3 tick completion (any outcome).
   * Used for cadence gating — next tick only eligible after
   * {@link TIER3_CADENCE_MS} milliseconds.
   */
  tier3LastTickAt: string | null;
  /**
   * T1030: Rolling counters for Tier-3 ritual outcomes.
   */
  tier3Stats: Tier3Stats;
  /**
   * T1637: ISO-8601 timestamp of the last completed cross-project hygiene loop.
   * Null when the loop has never run. Surfaced by `cleo daemon status`.
   */
  hygieneLastRunAt: string | null;
  /**
   * T1637: One-line human-readable summary of the last hygiene run.
   * Surfaced by `cleo daemon status` for quick diagnostics.
   */
  hygieneSummary: string | null;
  /**
   * T1637: Rolling counts from the last hygiene loop.
   */
  hygieneStats: HygieneStats;
  /** Set while a brain sweep holds the daemon back; see `memory/brain-sweep-executor.ts`. */
  sweepGateActive?: boolean;
  /** The sweep that holds it back. */
  sweepRunId?: string;
}

/**
 * T1637: Rolling counts from the last cross-project hygiene loop.
 */
export interface HygieneStats {
  /** Total projects checked in the last NEXUS integrity scan. */
  projectsChecked: number;
  /** Projects reported healthy in the last scan. */
  projectsHealthy: number;
  /** Temp-project GC candidates flagged in the last scan. */
  tempGcCandidates: number;
  /** Duplicate-epic groups detected in the last scan. */
  duplicateEpicGroups: number;
  /** Stale agent worktrees pruned in the last scan. */
  worktreesPruned: number;
}

/**
 * T1030: Rolling counters for Tier-3 merge ritual outcomes.
 */
export interface Tier3Stats {
  /** Total ticks killed mid-ritual by the kill-switch. */
  ticksKilled: number;
  /** Total ticks aborted (verify failed OR FF merge failed). */
  abortsTotal: number;
  /** Total successful FF merges. */
  mergesCompleted: number;
}

/** Default (empty) sentient state for fresh initialisation. */
export const DEFAULT_SENTIENT_STATE: SentientState = {
  schemaVersion: SENTIENT_STATE_SCHEMA_VERSION,
  pid: null,
  startedAt: null,
  lastTickAt: null,
  lastCronFiredAt: null,
  killSwitch: false,
  killSwitchReason: null,
  pausedByRevert: false,
  revertReceiptId: null,
  stats: {
    tasksPicked: 0,
    tasksCompleted: 0,
    tasksFailed: 0,
    ticksExecuted: 0,
    ticksKilled: 0,
  },
  stuckTasks: {},
  stuckTimestamps: [],
  activeTaskId: null,
  workerRunner: null,
  tier2Enabled: false,
  tier2Stats: {
    proposalsGenerated: 0,
    proposalsAccepted: 0,
    proposalsRejected: 0,
  },
  tier3Enabled: false,
  tier3LastTickAt: null,
  tier3Stats: {
    ticksKilled: 0,
    abortsTotal: 0,
    mergesCompleted: 0,
  },
  hygieneLastRunAt: null,
  hygieneSummary: null,
  hygieneStats: {
    projectsChecked: 0,
    projectsHealthy: 0,
    tempGcCandidates: 0,
    duplicateEpicGroups: 0,
    worktreesPruned: 0,
  },
};

/**
 * T1074: Error code thrown when `resumeSentientDaemon()` is called but the
 * state has `pausedByRevert=true`. Owner must provide a valid attestation
 * via `resumeAfterRevert()` first.
 */
export const E_OWNER_ATTESTATION_REQUIRED = 'E_OWNER_ATTESTATION_REQUIRED' as const;

/**
 * T1074: Owner attestation payload required to resume the sentient daemon
 * after an owner-triggered revert. The attestation is a signed commitment
 * that the owner has verified the revert receipt and authorises resumption.
 *
 * Canonical serialisation for signing: `JSON.stringify(sortedKeys)` of the
 * `{afterRevertReceiptId, issuedAt, ownerPubkey}` triple (alphabetically
 * sorted keys). The `sig` is the hex-encoded Ed25519 signature over those
 * serialised bytes.
 */
export interface OwnerRevertAttestation {
  /** Revert event receipt id being attested. Must match `state.revertReceiptId`. */
  afterRevertReceiptId: string;
  /** ISO-8601 timestamp when the attestation was issued. */
  issuedAt: string;
  /** Hex-encoded 32-byte Ed25519 public key of the signing owner. */
  ownerPubkey: string;
  /** Hex-encoded 64-byte Ed25519 signature over the canonical payload. */
  sig: string;
}

/**
 * Read the sentient state from disk.
 *
 * Returns the default state if the file does not exist or is malformed.
 * Never throws — absence is not an error.
 *
 * @param statePath - Absolute path to sentient-state.json
 */
export async function readSentientState(statePath: string): Promise<SentientState> {
  return parseSentientState(await readFile(statePath, 'utf-8').catch(() => ''));
}

/** A stored switch with a gap is off: a missing limit must never mean no limit (T16849). */
function parseRunnerSwitch(stored: Partial<WorkerRunnerSwitch> | null | undefined) {
  if (!stored?.adapter || !stored.limit || !stored.perDay || !stored.enabledAt) return null;
  const { adapter, limit, perDay, enabledAt, epicId, emptyEnds, pausedReason } = stored;
  // Without the field nobody said "every task", so nothing is allowed.
  if (epicId === undefined) return null;
  return {
    adapter,
    limit,
    perDay,
    enabledAt,
    epicId,
    emptyEnds: emptyEnds ?? 0,
    pausedReason: pausedReason ?? null,
  };
}

/** The state in the text of its file; the default state for no or malformed text. */
function parseSentientState(raw: string): SentientState {
  try {
    const parsed = JSON.parse(raw) as Partial<SentientState>;
    return {
      ...DEFAULT_SENTIENT_STATE,
      ...parsed,
      stats: { ...DEFAULT_SENTIENT_STATE.stats, ...(parsed.stats ?? {}) },
      stuckTasks: parsed.stuckTasks ?? {},
      stuckTimestamps: parsed.stuckTimestamps ?? [],
      workerRunner: parseRunnerSwitch(parsed.workerRunner),
      tier2Enabled: parsed.tier2Enabled ?? false,
      tier2Stats: { ...DEFAULT_SENTIENT_STATE.tier2Stats, ...(parsed.tier2Stats ?? {}) },
      pausedByRevert: parsed.pausedByRevert ?? false,
      revertReceiptId: parsed.revertReceiptId ?? null,
      tier3Enabled: parsed.tier3Enabled ?? false,
      tier3LastTickAt: parsed.tier3LastTickAt ?? null,
      tier3Stats: { ...DEFAULT_SENTIENT_STATE.tier3Stats, ...(parsed.tier3Stats ?? {}) },
      hygieneLastRunAt: parsed.hygieneLastRunAt ?? null,
      hygieneSummary: parsed.hygieneSummary ?? null,
      hygieneStats: {
        ...DEFAULT_SENTIENT_STATE.hygieneStats,
        ...(parsed.hygieneStats ?? {}),
      },
    };
  } catch {
    return { ...DEFAULT_SENTIENT_STATE };
  }
}

/**
 * Write the sentient state to disk atomically via tmp-then-rename.
 *
 * Atomic write prevents partial reads if the daemon crashes mid-write.
 *
 * @param statePath - Absolute path to sentient-state.json
 * @param state - State to persist
 */
export async function writeSentientState(statePath: string, state: SentientState): Promise<void> {
  const dir = dirname(statePath);
  await mkdir(dir, { recursive: true });

  // T12075: the scratch name must be unique per WRITE, not per process.
  //
  // Keyed on `process.pid` alone, two overlapping writes inside one process
  // share the same tmp path: A writes it, B overwrites it, A renames it away,
  // and B's rename then fails with
  //   ENOENT: rename '.cleo/.sentient-state-<pid>.tmp' -> '.cleo/sentient-state.json'
  // The whole point of tmp-then-rename is atomicity, and a colliding scratch
  // name destroys exactly that guarantee — intermittently, which is why it read
  // as a flake. Surfaced by the `cleo setup` wizard, whose sentient section
  // writes concurrently with the rest of the run.
  const unique = `${process.pid}-${randomUUID()}`;
  const tmpPath = join(dir, `.sentient-state-${unique}.tmp`);
  const json = JSON.stringify(state, null, 2);

  await writeFile(tmpPath, json, 'utf-8');
  try {
    await rename(tmpPath, statePath);
  } catch (err) {
    // Never leave a scratch file behind if the rename fails.
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Patch a subset of fields in the sentient state file.
 *
 * Reads current state, merges patch, writes back, under one lock: the daemon and the CLI write
 * this file at the same time, and a lost switch-off or hold would start a paid worker (T16849).
 * Nested `stats` merges with existing stats (never clobbered wholesale).
 *
 * @param statePath - Absolute path to sentient-state.json
 * @param patch - Partial state to merge over the existing state, or a function that derives it
 *   from the current one; needed when the new value depends on the old, as for `stuckTasks`.
 * @returns The merged state that was written to disk.
 * @throws When the lock cannot be had; nothing is written then.
 */
export async function patchSentientState(
  statePath: string,
  patch: Partial<SentientState> | ((current: SentientState) => Partial<SentientState>),
): Promise<SentientState> {
  const { withLockSync } = await import('../store/lock.js');
  return withLockSync(
    statePath,
    () => {
      let raw = '';
      try {
        raw = readFileSync(statePath, 'utf-8');
      } catch {
        // No file yet: the default state.
      }
      const current = parseSentientState(raw);
      const change = typeof patch === 'function' ? patch(current) : patch;
      const updated: SentientState = {
        ...current,
        ...change,
        stats: { ...current.stats, ...(change.stats ?? {}) },
      };
      const tmpPath = join(
        dirname(statePath),
        `.sentient-state-${process.pid}-${randomUUID()}.tmp`,
      );
      try {
        writeFileSync(tmpPath, JSON.stringify(updated, null, 2), 'utf-8');
        renameSync(tmpPath, statePath);
      } catch (err) {
        rmSync(tmpPath, { force: true });
        throw err;
      }
      return updated;
    },
    { label: 'the sentient state' },
  );
}

/**
 * Increment stats counters atomically.
 *
 * @param statePath - Absolute path to sentient-state.json
 * @param delta - Partial stats to add to current counters
 */
export async function incrementStats(
  statePath: string,
  delta: Partial<SentientStats>,
): Promise<SentientState> {
  return patchSentientState(statePath, ({ stats }) => ({
    stats: {
      tasksPicked: stats.tasksPicked + (delta.tasksPicked ?? 0),
      tasksCompleted: stats.tasksCompleted + (delta.tasksCompleted ?? 0),
      tasksFailed: stats.tasksFailed + (delta.tasksFailed ?? 0),
      ticksExecuted: stats.ticksExecuted + (delta.ticksExecuted ?? 0),
      ticksKilled: stats.ticksKilled + (delta.ticksKilled ?? 0),
    },
  }));
}

/**
 * Set the global kill-switch to pause ALL sentient tiers (1/2/3) after an
 * owner-triggered revert. Mirrors `cleo revert --from <receiptId>` semantics:
 * no new ticks start until owner runs `cleo sentient resume`.
 *
 * @param statePath - Absolute path to sentient-state.json
 * @param receiptId - Revert event receiptId for audit trail
 * @task T1036-T1040
 */
export async function pauseAllTiers(statePath: string, receiptId: string): Promise<SentientState> {
  return patchSentientState(statePath, {
    killSwitch: true,
    killSwitchReason: `owner-revert:${receiptId}`,
    tier2Enabled: false,
    pausedByRevert: true,
    revertReceiptId: receiptId,
  });
}

/**
 * T1074: Resume the sentient daemon after an owner-triggered revert.
 *
 * Requires a valid owner attestation signed by a pubkey in `allowedPubkeys`.
 * The attestation's `afterRevertReceiptId` MUST match `state.revertReceiptId`.
 * On success clears `killSwitch`, `pausedByRevert`, and `revertReceiptId`.
 *
 * Rejects with `E_OWNER_ATTESTATION_REQUIRED` (via thrown Error) when:
 *   - state is not in `pausedByRevert=true` mode
 *   - `attestation.afterRevertReceiptId` is empty or mismatched
 *   - `attestation.ownerPubkey` is not in `allowedPubkeys`
 *   - signature verification fails
 *
 * @param statePath - Absolute path to sentient-state.json
 * @param attestation - Owner attestation payload (must pass `verifySignature`)
 * @param allowedPubkeys - Set of hex pubkeys authorised to resume
 * @task T1074
 */
export async function resumeAfterRevert(
  statePath: string,
  attestation: OwnerRevertAttestation,
  allowedPubkeys: Set<string>,
): Promise<SentientState> {
  const current = await readSentientState(statePath);

  if (!current.pausedByRevert) {
    throw new Error(`${E_OWNER_ATTESTATION_REQUIRED}: state is not in pausedByRevert mode`);
  }

  if (!attestation.afterRevertReceiptId || attestation.afterRevertReceiptId.length === 0) {
    throw new Error(`${E_OWNER_ATTESTATION_REQUIRED}: attestation.afterRevertReceiptId is missing`);
  }

  if (attestation.afterRevertReceiptId !== current.revertReceiptId) {
    throw new Error(
      `${E_OWNER_ATTESTATION_REQUIRED}: attestation.afterRevertReceiptId ("${attestation.afterRevertReceiptId}") does not match stored revertReceiptId ("${current.revertReceiptId}")`,
    );
  }

  if (!allowedPubkeys.has(attestation.ownerPubkey)) {
    throw new Error(`${E_OWNER_ATTESTATION_REQUIRED}: ownerPubkey is not in the allowlist`);
  }

  // Verify signature over the canonical payload. Canonical = alphabetically
  // sorted keys of {afterRevertReceiptId, issuedAt, ownerPubkey}.
  const unsigned: Record<string, string> = {
    afterRevertReceiptId: attestation.afterRevertReceiptId,
    issuedAt: attestation.issuedAt,
    ownerPubkey: attestation.ownerPubkey,
  };
  const sorted: Record<string, string> = {};
  for (const k of Object.keys(unsigned).sort()) {
    sorted[k] = unsigned[k] as string;
  }
  const bytes = Buffer.from(JSON.stringify(sorted), 'utf-8');

  const { verifySignature } = await import('llmtxt/identity');
  const valid = await verifySignature(bytes, attestation.sig, attestation.ownerPubkey);
  if (!valid) {
    throw new Error(`${E_OWNER_ATTESTATION_REQUIRED}: signature verification failed`);
  }

  return patchSentientState(statePath, {
    killSwitch: false,
    killSwitchReason: null,
    pausedByRevert: false,
    revertReceiptId: null,
  });
}
