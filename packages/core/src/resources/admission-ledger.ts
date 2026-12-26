/**
 * The admission ledger: ONE machine-wide budget and ONE FIFO queue for every
 * heavy run (T13133, epic T13121).
 *
 * It replaces the layers that admitted heavy work before it: the tool
 * semaphore's per-tool slot directories, the governor's `test-run`,
 * `scoped-build` and `full-build` slots, `cleo run`'s per-class queues and the
 * darwin one-slot rule. Each layer bounded only what it could see, and two of
 * them taken in opposite orders deadlocked the machine queue (T13133). Here
 * every heavy run — a `cleo verify` evidence run, a `cleo run` job, the vitest
 * project probe — asks one ledger for a share of one budget.
 *
 * ## Budget
 *
 * Bytes, not runs: `capacity = totalRAM − max(4 GiB, 25%)`. A run asks for its
 * footprint ({@link footprintForTool}, {@link footprintForClass}); a run larger
 * than the capacity is clamped to it and runs alone, so nothing waits forever
 * on its size. Pressure scales the budget: the memory gate (`pressure-gate.ts`,
 * T13127) refusing means nothing starts; a `hold` verdict halves the budget and
 * a CPU-saturated `backoff` admits one run at a time (each keeps one run
 * going when nothing else is running).
 *
 * ## Exclusive runs
 *
 * A `full-build` (`cleo run --class full-build`: a workspace-wide build,
 * turbo/nx across every package) is EXCLUSIVE: at most one exclusive run is
 * admitted machine-wide at a time, whatever its footprint (T13237). Bytes
 * alone stopped guaranteeing that once T13132 charged a heavy run half the
 * budget: two whole-workspace builds fit and ran at once, the saturation
 * shape behind the P0 crash. Other runs still share the budget beside it.
 *
 * ## Queue
 *
 * FIFO with backfill: the oldest waiting run starts when it fits; a later run
 * may start ahead of it while it is young, if it fits now. Each reservation
 * window narrows backfill until even tiny arrivals wait for the head to start.
 * Any process that enters the ledger (an arrival, a waiter's
 * periodic pass, a release) runs the scheduling pass for everyone; waiters see
 * their admission by reading the file.
 *
 * ## Re-entrancy
 *
 * A grant exports `CLEO_ADMISSION=<id>.<nonce>` to its children. A request
 * made inside an admitted run's process tree rides that grant (no new budget,
 * no queue), so a `cleo verify` under `cleo run`, or a `cleo run` under an
 * evidence run, never waits for the budget its own ancestor holds. Only a
 * heavy grant, or one at least as big as the request, carries it: under a
 * light grant (a `node` script charged 1 GiB) a heavy run queues for its own
 * footprint (T13452). The token
 * only says which grant to check: the caller must descend from the holder
 * (ancestry, or membership of a tool process group it started), with the
 * holder's start time matching, so the env var alone grants nothing. A wrapper
 * that scrubs the environment is caught by the same ancestry scan.
 *
 * ## The file
 *
 * `<cleoHome>/admission/ledger.json`, rewritten by tmp + rename inside a
 * `proper-lockfile` critical section that only reads, decides and writes:
 * pressure samples and process probes happen before it is entered, and it is
 * never held across a spawn or a wait. An entry is dropped once its holder is
 * provably gone: pid gone (or recycled, by start time) and every tool group it
 * started gone; a fresh heartbeat or an unreadable probe keeps it.
 *
 * @module resources/admission-ledger
 * @task T13133
 * @epic T13121
 */

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  appendFileSync,
  constants as fsConstants,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname, totalmem } from 'node:os';
import { join, matchesGlob, relative, resolve } from 'node:path';
import type {
  ExternalPressureDetails,
  HeavyToolResourcePlan,
  MemoryConsumer,
  MemoryPressureReading,
  ResourceClass,
} from '@cleocode/contracts';
import { boundedExecOptions } from '@cleocode/paths';
import lockfile from 'proper-lockfile';
import { isDetachedCleoHook } from '../git/hooks-install.js';
import { getLogger } from '../logger.js';
import { getCleoHome } from '../paths.js';
import {
  admissionCapacityBytes,
  admissionReserveBytes,
  defaultSingleProcessHeapMb,
  GIB_PER_WORKER,
  HEAVY_TOOL_HEAP_MB,
  heavyToolWorkers,
  isHeavyTool,
  isMemoryBoundTool,
  planHeavyToolEnv,
  planLightToolEnv,
  projectSettingOverrides,
  vitestWorkerCeiling,
} from '../tasks/heavy-tool-env.js';
import type { CanonicalTool } from '../tasks/tool-resolver.js';
import type { ResourceSample } from './backend.js';
import {
  commandChargeKey,
  gitAlias,
  gitHookPath,
  hookFootprintKey,
  MEASURED_MIN_RUNS,
  MEASURED_MIN_SAMPLES,
  MEASURED_PEAK_MARGIN,
  readCountedPeak,
  readMeasuredPeak,
  type ScriptFootprint,
  scriptFootprint,
} from './hook-footprint.js';
import { classifyPressure, pressureScore, ResourceMonitor } from './monitor.js';
import {
  checkMemoryGate,
  EXTERNAL_PRESSURE_AFTER_MS,
  isCriticalMemory,
  isCriticalMemoryForLight,
  LIGHT_PRESSURE_MIN_RECLAIMABLE_BYTES,
  MEMORY_GATE_RETRY_AFTER_MS,
  type MemoryGateQueuePosition,
  type MemoryGateReporter,
} from './pressure-gate.js';
import {
  listRunJobs,
  processAncestors,
  processGroupOf,
  processGroupsOf,
  redactCommandLine,
  runAdmissionEntries,
} from './run-admission.js';
import {
  canonicalForClass,
  type GitAliasLookup,
  gitHookFor,
  heavyScriptReason,
  isRemoteWaitClient,
  lightCommandReason,
  namedTestFileCount,
  nativeLightToolOf,
  runFootprint,
  scriptRunOf,
} from './run-class.js';
import { ownProcessStartedAt, type PidProbe, systemPidProbe } from './slot-holder.js';
import { followToolGroups, isProbeableId } from './tool-groups.js';
import {
  aggregateMemoryConsumers,
  type CwdLookup,
  memoryPressureCause,
  processCwds,
  TOP_MEMORY_COUNT,
  TOP_MEMORY_FAILED_REUSE_MS,
  TOP_MEMORY_REUSE_MS,
  topMemoryConsumers,
  withProjects,
} from './top-memory.js';

let _log: ReturnType<typeof getLogger> | null = null;
function log(): ReturnType<typeof getLogger> {
  if (_log === null) _log = getLogger('admission-ledger');
  return _log;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The env var a grant exports to its children: `<id>.<nonce>`. */
export const ADMISSION_ENV = 'CLEO_ADMISSION';

/** After this long a blocked head stops multi-worker backfill. */
export const LEDGER_RESERVATION_MS = 120_000;

/** An admitted run refreshes its heartbeat this often. */
export const LEDGER_HEARTBEAT_MS = 15_000;

/** A heartbeat older than this no longer proves its holder alive on its own. */
export const LEDGER_HEARTBEAT_STALE_MS = 60_000;

/** A waiter names the holders (and any suspected cycle) after this long, then this often. */
export const LEDGER_HOLDER_REPORT_MS = 60_000;

/** A crashed process's critical-section lock is taken over after this long. */
export const LEDGER_CRITICAL_STALE_MS = 10_000;

/** How often a waiter re-reads the ledger to see whether it was admitted. */
const READ_POLL_MS = 250;

/** How often a waiter runs a scheduling pass of its own when nobody has sampled pressure lately. */
const PASS_EVERY_MS = 2_000;

/** A pressure verdict written to the ledger this recently is reused instead of sampling again. */
const PRESSURE_REUSE_MS = PASS_EVERY_MS;

/**
 * The ledger file format this CLEO reads and writes. A file with a newer
 * version is never rewritten by this one: admission runs ungoverned instead.
 */
export const LEDGER_VERSION = 1;

/**
 * An entry whose holder cannot be positively identified (pid gone, recycled,
 * unprobeable, or no recorded start time) is dropped once its heartbeat is
 * this old. A live holder heartbeats every {@link LEDGER_HEARTBEAT_MS}. The
 * old slot locks had the same 10-minute takeover as a backstop.
 */
export const LEDGER_ORPHAN_MS = 600_000;

/** One GiB in bytes. */
export const GIB = 1024 ** 3;

/** What {@link nextCharge} needs to know about an admitted run (T14116, T14281). */
export interface ChargeObservation {
  /** The class plan: the entry's `planBytes`, or its `footprintBytes` when not lowered. */
  readonly planBytes: number;
  /** The current reservation. */
  readonly chargedBytes: number;
  /** Peak tree memory so far, including physical footprint when available. */
  readonly rssBytes: number;
  /** Positive, swap-aware samples of this run. */
  readonly samples?: number;
  /** Running time between footprint samples, excluding queue time and pauses. */
  readonly observedMs?: number;
  /** Ledger class label, for late-peaking compilers and test runners. */
  readonly label?: string;
  /** Override warm-up window before shrinking, in ms (tests; default {@link observationWindowMs}). */
  readonly warmupMs?: number;
}

function measuredFootprint(peakBytes: number): number {
  return Math.max(LIGHT_FOOTPRINT_BYTES, Math.ceil(peakBytes * MEASURED_PEAK_MARGIN));
}

/**
 * Bounded warm-up duration before a running reservation may shrink to
 * `max(1 GiB, ceil(peak * MEASURED_PEAK_MARGIN))` (T14116, T15853).
 *
 * @param label - Ledger class label (e.g. `'run:full-build'`).
 * @returns Warm-up window in milliseconds.
 */
export function observationWindowMs(label: string | undefined): number {
  switch (label) {
    case 'run:full-build':
      return 180_000;
    case 'run:scoped-build': // Includes tsc.
    case 'run:test-run':
      return 120_000;
    default:
      return 60_000;
  }
}

/**
 * Right-size an unmeasured plan after warm-up. Grow with the peak before it
 * hits the reservation. A burst past the reservation restores the full plan.
 *
 * @param o - the plan, the current charge and the measurement.
 * @returns the new charge in bytes, or `null` when it stays.
 *
 * @example
 * ```ts
 * // Admitted at 1 GiB from three measured runs; this one climbs to 3 GiB.
 * nextCharge({ planBytes: 12 * GIB, chargedBytes: GIB, rssBytes: 3 * GIB }); // 12 GiB
 * ```
 */
export function nextCharge(o: ChargeObservation): number | null {
  if (!Number.isFinite(o.rssBytes) || o.rssBytes <= 0) return null;
  const target =
    o.rssBytes > o.chargedBytes
      ? Math.max(o.planBytes, o.rssBytes)
      : Math.max(o.rssBytes, Math.min(o.planBytes, measuredFootprint(o.rssBytes)));
  if (target > o.chargedBytes) return target;
  const windowMs = o.warmupMs ?? observationWindowMs(o.label);
  return (o.samples ?? 0) >= MEASURED_MIN_SAMPLES &&
    (o.observedMs ?? 0) >= windowMs &&
    target < o.chargedBytes
    ? target
    : null;
}

/** Minimum caller-declared footprint for `cleo run --plan-mb` (256 MiB, T15853). */
export const DECLARED_PLAN_MIN_MB = 256;

/** Audit log filename under the admission directory for `--plan-mb` declarations (T15853). */
export const DECLARED_PLAN_AUDIT_FILE = 'plan-mb-audit.jsonl';

/** Resolved caller-declared `--plan-mb` sizing metadata (T15853). */
export interface DeclaredPlanResolution {
  /** MiB originally requested by the caller. */
  readonly requestedMb: number;
  /** MiB applied after applying floor and host capacity ceiling. */
  readonly appliedMb: number;
  /** Floor in MiB ({@link DECLARED_PLAN_MIN_MB}). */
  readonly floorMb: number;
  /** Host admission capacity ceiling in MiB. */
  readonly ceilingMb: number;
  /** Whether the requested value was clamped to `[floorMb, ceilingMb]`. */
  readonly clamped: boolean;
  /** Underlying class plan in bytes (restored if runtime RSS bursts above appliedBytes). */
  readonly classPlanBytes: number;
}

/** Audit record written when a caller declares `--plan-mb` (T15853). */
export interface DeclaredPlanAuditEntry extends DeclaredPlanResolution {
  /** ISO-8601 timestamp. */
  readonly timestamp: string;
  /** Process id of the `cleo run` invocation. */
  readonly pid: number;
  /** Active CLEO session id, when bound. */
  readonly sessionId: string | null;
  /** Resource class of the run. */
  readonly cls: ResourceClass;
  /** Redacted command line. */
  readonly command: string;
}

/**
 * Append one JSONL audit line recording a caller-declared `--plan-mb` size (T15853).
 * Best-effort: filesystem errors never block the run.
 *
 * @param entry - Audit fields to persist.
 * @param dir - Admission directory override (tests). @defaultValue admissionDir()
 */
export function auditDeclaredPlanMb(entry: DeclaredPlanAuditEntry, dir?: string): void {
  try {
    const targetDir = dir ?? admissionDir();
    mkdirSync(targetDir, { recursive: true });
    appendFileSync(join(targetDir, DECLARED_PLAN_AUDIT_FILE), `${JSON.stringify(entry)}\n`);
  } catch {
    // Read-only or sandboxed admission directory must not fail the run.
  }
}

/** What a light run (audit, security scan, single-file test under `--class light`) or a config probe is charged. */
export const LIGHT_FOOTPRINT_BYTES = GIB;

/** Static charge for a native linter/formatter under `--class light` (512 MiB, T15243, D11296 Q9). */
export const LIGHT_NATIVE_FOOTPRINT_BYTES = 512 * 1024 ** 2;

/**
 * Hard process-tree physical footprint ceiling enforced on bounded `--class light`
 * runs (1.5 GiB, T15243, D11296 Q9). Any `--class light` child tree exceeding
 * this ceiling is stopped by the watchdog.
 */
export const LIGHT_TREE_CEILING_BYTES = 1536 * 1024 ** 2;

/** Minimum calibrated charge for a measured `--class light` command (4 MiB, D11296 Q9). */
export const LIGHT_CALIBRATED_MIN_BYTES = 4 * 1024 ** 2;

/** Margin multiplier for a calibrated `--class light` command peak (`ceil(peak * 1.5)`, D11296 Q9). */
export const LIGHT_CALIBRATED_MARGIN = 1.5;

/**
 * Continuous non-held duration required before cumulative external-pressure
 * hold time resets to zero (T15243). Shorter flickers preserve accumulated
 * hold time so heavy waiters fail fast instead of stalling 10-20 minutes.
 */
export const EXTERNAL_HOLD_DECAY_MS = 30_000;

/** Cumulative external-pressure hold tracker (T15243). */
export interface ExternalHoldState {
  /** Total accumulated milliseconds held by external pressure. */
  readonly accumulatedMs: number;
  /** Timestamp of the previous tick, or `null` before the first tick. */
  readonly lastTickAtMs: number | null;
  /** Whether the previous tick was externally held. */
  readonly wasHeld: boolean;
  /** When continuous non-held began, or `null` while held (or before ever held). */
  readonly nonHeldSinceMs: number | null;
}

/** Initial state for {@link updateExternalHold}. */
export const INITIAL_EXTERNAL_HOLD: ExternalHoldState = Object.freeze({
  accumulatedMs: 0,
  lastTickAtMs: null,
  wasHeld: false,
  nonHeldSinceMs: null,
});

/**
 * Advance the cumulative external-pressure hold tracker by one tick (T15243).
 *
 * - While `held` stays `true`, elapsed time since the previous tick accumulates.
 * - When `held` dips to `false` briefly (less than `decayMs`), accumulated time
 *   is preserved and resumes once `held` returns to `true`.
 * - Once `held` stays `false` continuously for at least `decayMs`, accumulated
 *   time resets to `0`.
 *
 * @param state - Previous tracker state.
 * @param held - Whether the current tick is externally held ({@link isExternallyHeld}).
 * @param nowMs - Current timestamp in epoch ms.
 * @param decayMs - Continuous non-held duration before resetting. @defaultValue {@link EXTERNAL_HOLD_DECAY_MS}
 * @returns Next tracker state.
 */
export function updateExternalHold(
  state: ExternalHoldState,
  held: boolean,
  nowMs: number,
  decayMs: number = EXTERNAL_HOLD_DECAY_MS,
): ExternalHoldState {
  if (held) {
    if (state.nonHeldSinceMs !== null && nowMs - state.nonHeldSinceMs >= decayMs) {
      return {
        accumulatedMs: 0,
        lastTickAtMs: nowMs,
        wasHeld: true,
        nonHeldSinceMs: null,
      };
    }
    const delta =
      state.wasHeld && state.lastTickAtMs !== null ? Math.max(0, nowMs - state.lastTickAtMs) : 0;
    return {
      accumulatedMs: state.accumulatedMs + delta,
      lastTickAtMs: nowMs,
      wasHeld: true,
      nonHeldSinceMs: null,
    };
  }
  const carried =
    state.wasHeld && state.lastTickAtMs !== null
      ? state.accumulatedMs + Math.max(0, nowMs - state.lastTickAtMs)
      : state.accumulatedMs;
  if (carried === 0) {
    return {
      accumulatedMs: 0,
      lastTickAtMs: nowMs,
      wasHeld: false,
      nonHeldSinceMs: null,
    };
  }
  const nonHeldSinceMs = state.nonHeldSinceMs ?? nowMs;
  if (nowMs - nonHeldSinceMs >= decayMs) {
    return {
      accumulatedMs: 0,
      lastTickAtMs: nowMs,
      wasHeld: false,
      nonHeldSinceMs: null,
    };
  }
  return {
    accumulatedMs: carried,
    lastTickAtMs: nowMs,
    wasHeld: false,
    nonHeldSinceMs,
  };
}

/**
 * Resident memory one Node process holds beyond its V8 heap ceiling, in MiB:
 * code, native allocations, buffers (the same allowance the heavy worker count
 * makes: {@link GIB_PER_WORKER} minus the default heap).
 */
export const PROCESS_OVERHEAD_MB = GIB_PER_WORKER * 1024 - HEAVY_TOOL_HEAP_MB;

/** Lock retries for the critical section: up to ~15 s, longer than the stale takeover. */
/**
 * Lock attempts while another process is inside the critical section, and the
 * backoff between them (ms, growing by 1.2, randomized up to 2x): about 15 s
 * in all. Only contention (`ELOCKED`) is retried; any other error (a
 * read-only CLEO home) fails at once, so a sandbox runs ungoverned without
 * first waiting out the retries.
 */
const LOCK_ATTEMPTS = 400;
const LOCK_BACKOFF_MS: readonly [number, number] = [2, 40];

// ---------------------------------------------------------------------------
// Budget and footprints
// ---------------------------------------------------------------------------

/** The machine budget and the reserve it leaves (owned by the heavy-tool plan, which sizes runs to it). */
export { admissionCapacityBytes, admissionReserveBytes };

/**
 * What one heavy test or build run is charged: the worker count the heavy-tool
 * overlay gives it (`heavyToolWorkers`) × {@link GIB_PER_WORKER}.
 *
 * @param totalBytes - physical RAM. @defaultValue os.totalmem()
 * @param env - the environment (the per-run share). @defaultValue process.env
 */
export function heavyRunFootprintBytes(
  totalBytes: number = totalmem(),
  env: NodeJS.ProcessEnv = process.env,
): number {
  return heavyToolWorkers(totalBytes / GIB, env) * GIB_PER_WORKER * GIB;
}

/**
 * What an evidence run of a canonical tool is charged: a heavy test or build
 * run its workers × {@link GIB_PER_WORKER}; a single-process memory-bound run
 * (`typecheck`, `lint`) its heap ceiling plus {@link PROCESS_OVERHEAD_MB} (the
 * heap the run is planned with, T13122, or the machine's default for a single
 * process); anything else {@link LIGHT_FOOTPRINT_BYTES}.
 *
 * @param canonical - the canonical tool.
 * @param totalBytes - physical RAM. @defaultValue os.totalmem()
 * @param heapMb - the heap ceiling the run is spawned with, in MiB, when known.
 *
 * @example
 * ```ts
 * footprintForTool('test', 48 * GIB);            // 36 GiB (6 workers × 6 GiB)
 * footprintForTool('typecheck', 48 * GIB);       // 6 GiB (4096 MiB heap + 2048 MiB)
 * footprintForTool('typecheck', 48 * GIB, 8192); // 10 GiB
 * ```
 */
export function footprintForTool(
  canonical: CanonicalTool,
  totalBytes: number = totalmem(),
  heapMb?: number,
): number {
  if (isHeavyTool(canonical)) return heavyRunFootprintBytes(totalBytes);
  if (isMemoryBoundTool(canonical)) {
    const heap = heapMb ?? defaultSingleProcessHeapMb(totalBytes / GIB);
    return (Math.max(0, heap) + PROCESS_OVERHEAD_MB) * 1024 * 1024;
  }
  return LIGHT_FOOTPRINT_BYTES;
}

/**
 * What a planned memory-bound run is charged: every process it may start ×
 * (its heap ceiling + {@link PROCESS_OVERHEAD_MB}), i.e. workspace packages in
 * flight × workers × per-process cost. The plan's limits are what the child is
 * spawned with, so the charge is enforced, not estimated (T13132).
 *
 * @param plan - the `resources` of `planHeavyToolEnv`.
 *
 * @example
 * ```ts
 * // 1 package × 3 workers × (4096 + 2048) MiB
 * planFootprintBytes({ workspaceConcurrency: 1, workers: 3, heapMb: 4096 }); // 18 GiB
 * ```
 */
export function planFootprintBytes(
  plan: Pick<HeavyToolResourcePlan, 'workspaceConcurrency' | 'workers' | 'heapMb'>,
): number {
  const processes = Math.max(1, plan.workspaceConcurrency) * Math.max(1, plan.workers);
  return processes * (Math.max(0, plan.heapMb) + PROCESS_OVERHEAD_MB) * 1024 * 1024;
}

/**
 * Whether a git client hook is installed for the repository at `cwd`
 * (T13452): `git rev-parse --git-path hooks/<name>` honours `core.hooksPath`,
 * and the file must exist and be executable. Any failure reads as installed,
 * which keeps the heavier charge. CLEO's own detached NEXUS refresh hook
 * ({@link isDetachedCleoHook}) reads as not installed: it does no heavy work
 * in the git command, and the refresh is admitted separately (T14384).
 *
 * @param cwd - Where the command runs.
 * @param hook - Hook name (`pre-push`, `pre-commit`).
 * @param globals - The command's git global options (`-C`, `-c`), passed through.
 */
export function gitHookInstalled(
  cwd: string,
  hook: string,
  globals: readonly string[] = [],
): boolean {
  try {
    const file = gitHookPath(cwd, hook, globals);
    accessSync(file, fsConstants.X_OK);
    return !isDetachedCleoHook(hook, file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'EACCES';
  }
}

/**
 * Workers a scoped build plans for (T13759): half of {@link heavyToolWorkers},
 * rounded up, so a run that was multi-process stays multi-process (and heavy).
 * On a 64 GiB Mac that is 2 workers (12 GiB) instead of 4 (24 GiB), so two
 * scoped builds fit a pressure-halved budget together.
 */
function scopedBuildWorkers(totalRamGib: number, env: NodeJS.ProcessEnv): number {
  return Math.ceil(heavyToolWorkers(totalRamGib, env) / 2);
}

/** What a `cleo run` job is planned with and charged (T13367). */
export interface RunFootprintPlan {
  /** Env overlay for the child (heap ceiling, workers); empty for a light run. */
  readonly overlay: Readonly<Record<string, string>>;
  /** The heap and worker plan, or `null` for a light run. */
  readonly resources: HeavyToolResourcePlan | null;
  /** Bytes to ask the ledger for; absent means the class default. */
  readonly footprintBytes?: number;
  /** Why, for the ledger entry and `doctor tool-locks`. */
  readonly footprintReason: string;
  /** Test files the run names, when it names them (T13132). */
  readonly namedFiles: number | null;
  /**
   * The charge key of this run (T13921 a hook, T14050 a script, T14281 any
   * other command): record the run's measured peak under it so the next run
   * is charged by it.
   */
  readonly hookKey?: string;
  /** The class plan, when a measured peak lowered the charge below it (T14281). */
  readonly planBytes?: number;
  /**
   * Hard process-tree physical footprint ceiling enforced by the runner
   * watchdog, in bytes (T15243: 1.5 GiB for `--class light`).
   */
  readonly treeCeilingBytes?: number;
  /** Present when the caller declared `--plan-mb` (T15853). */
  readonly declaredPlan?: DeclaredPlanResolution;
}

/** A hook's content key and its measured peak, when measured (T13921). */
export interface HookPeak {
  readonly key: string;
  readonly peakBytes: number | null;
}

/** A `node` script's key, the heavy tool it loads, and its measured peak (T14050). */
export interface ScriptPeak extends ScriptFootprint {
  /** The peak once {@link MEASURED_MIN_RUNS} runs are measured (lowers a charge). */
  readonly peakBytes: number | null;
  /** The largest peak any counted run recorded (raises a charge, T14162). @defaultValue null */
  readonly lastPeakBytes?: number | null;
}

/** What else `planRunFootprint` knows about the run (T14162). */
export interface RunFootprintOptions {
  /** The push's pre-push hook is wrapped in its own admission (T14555). */
  readonly separatePushHook?: boolean;
  /**
   * The class was given explicitly (`cleo run --class build`): a script the
   * guess calls light is charged its class plan until a measurement lowers it.
   * @defaultValue false
   */
  readonly explicitClass?: boolean;
  /**
   * The project root, whose `.cleo/project-context.json` may declare heavy
   * scripts (`build.heavyScripts`, globs relative to it). @defaultValue none
   */
  readonly projectRoot?: string;
  /**
   * A plain command's counted peak, by its {@link commandChargeKey} (T14281).
   * @defaultValue reads the measured-charge store
   */
  readonly commandPeak?: (key: string) => number | null;
  /**
   * What a git alias expands to (T14405): a `!` shell alias keeps the class
   * plan. @defaultValue asks git in the run's cwd
   */
  readonly gitAlias?: GitAliasLookup;
  /**
   * Caller-declared memory footprint in MiB (`cleo run --plan-mb`, T15853).
   * Floored at {@link DECLARED_PLAN_MIN_MB}, capped at host admission capacity,
   * and audited via {@link auditDeclaredPlanMb}.
   */
  readonly declaredPlanMb?: number;
}

/**
 * The project's declared heavy-script globs (`build.heavyScripts` in
 * `.cleo/project-context.json`, T14162), or none when unset or unreadable.
 *
 * @param projectRoot - The project root.
 */
export function declaredHeavyScripts(projectRoot: string): string[] {
  try {
    const ctx = JSON.parse(
      readFileSync(join(projectRoot, '.cleo', 'project-context.json'), 'utf8'),
    ) as { build?: { heavyScripts?: unknown } };
    const globs = ctx.build?.heavyScripts;
    return Array.isArray(globs) ? globs.filter((g): g is string => typeof g === 'string') : [];
  } catch {
    return [];
  }
}

/** Why a script is heavy because the project says so (T14162), or `null`. */
function declaredHeavy(script: string, cwd: string, projectRoot?: string): string | null {
  if (projectRoot === undefined) return null;
  const rel = relative(projectRoot, resolve(cwd, script));
  return declaredHeavyScripts(projectRoot).some((glob) => matchesGlob(rel, glob))
    ? 'the project declares it heavy (build.heavyScripts)'
    : null;
}

/**
 * Plan and charge a `cleo run` job by its real scope (T13367).
 *
 * A formatter on named files is charged {@link LIGHT_FOOTPRINT_BYTES} with no
 * heap plan. A single Node linter on files, or a one-project `tsc -p`, is
 * charged one process. A scoped build of a command that runs no heavy tool
 * (`node x.mjs`, a hook-free `git push`) is charged light (T13452), unless
 * the script hosts a heavy tool: its path names a heavy job or it loads a
 * compiler or test runner (T14050). Such a script, like a hook, is charged its
 * measured peak once measured, and the class plan until then. Anything
 * else gets the class's heavy-run plan, with a named-file test run capped at
 * one worker per file (T13132) and a scoped build at half a heavy run's
 * workers (T13759). A test run is also capped at the project's own vitest
 * limit ({@link vitestWorkerCeiling}, T14033). An explicit `full-build` is
 * never shrunk.
 *
 * @param cls - the resolved class.
 * @param argv - the command.
 * @param env - the environment the child would inherit. @defaultValue process.env
 * @param totalRamGib - total RAM in GiB, for tests. @defaultValue os.totalmem()
 * @param hookInstalled - whether a git hook is installed. @defaultValue probes the cwd
 * @param hookPeak - a hook's measured peak. @defaultValue reads the hook footprint store
 * @param cwd - the directory the command runs in, read for the project's vitest
 *   limit (T14033). @defaultValue process.cwd()
 * @param scriptPeak - a `node` script's key, loaded heavy tool and measured
 *   peak (T14050). @defaultValue reads the script and the footprint store
 *
 * @example
 * ```ts
 * planRunFootprint('scoped-build', ['pnpm', 'biome', 'check', 'a.ts', 'b.ts']).footprintBytes; // 1 GiB
 * ```
 */
export function planRunFootprint(
  cls: ResourceClass,
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  totalRamGib: number = totalmem() / GIB,
  hookInstalled: (hook: string, globals: readonly string[]) => boolean = (hook, globals) =>
    gitHookInstalled(process.cwd(), hook, globals), // CWD-OK: cleo run runs the command in its own cwd
  hookPeak: (hook: string, globals: readonly string[]) => HookPeak | null = (hook, globals) => {
    const key = hookFootprintKey(process.cwd(), hook, globals, env); // CWD-OK: as above
    return key === null ? null : { key, peakBytes: readCountedPeak(key) };
  },
  cwd: string = process.cwd(), // CWD-OK: cleo run runs the command in its own cwd
  scriptPeak: (script: string) => ScriptPeak | null = (script) => {
    const found = scriptFootprint(cwd, script);
    return found === null
      ? null
      : {
          ...found,
          peakBytes: readCountedPeak(found.key),
          lastPeakBytes: readMeasuredPeak(found.key),
        };
  },
  options: RunFootprintOptions = {},
): RunFootprintPlan {
  const applyDeclaredPlan = (basePlan: RunFootprintPlan): RunFootprintPlan => {
    const requestedMb = options.declaredPlanMb;
    if (requestedMb === undefined) return basePlan;
    if (!Number.isFinite(requestedMb) || requestedMb <= 0) {
      // @sync-invariant none:input-shape invalid --plan-mb CLI argument; rejected before any ledger write
      throw new Error(`--plan-mb must be a positive number of MiB (got ${String(requestedMb)})`);
    }
    const ceilingMb = Math.max(
      DECLARED_PLAN_MIN_MB,
      Math.floor(admissionCapacityBytes(totalRamGib * GIB) / (1024 * 1024)),
    );
    const rounded = Math.round(requestedMb);
    const appliedMb = Math.min(ceilingMb, Math.max(DECLARED_PLAN_MIN_MB, rounded));
    const clamped = appliedMb !== rounded;
    const appliedBytes = appliedMb * 1024 * 1024;
    const classPlanBytes =
      basePlan.planBytes ?? basePlan.footprintBytes ?? footprintForClass(cls, totalRamGib * GIB);
    const declaredPlan: DeclaredPlanResolution = {
      requestedMb,
      appliedMb,
      floorMb: DECLARED_PLAN_MIN_MB,
      ceilingMb,
      clamped,
      classPlanBytes,
    };
    return {
      ...basePlan,
      footprintBytes: appliedBytes,
      footprintReason: clamped
        ? `declared --plan-mb ${appliedMb} MiB (clamped from ${requestedMb} MiB; bounds ${DECLARED_PLAN_MIN_MB}..${ceilingMb} MiB)`
        : `declared --plan-mb ${appliedMb} MiB`,
      ...(appliedBytes < classPlanBytes ? { planBytes: classPlanBytes } : {}),
      declaredPlan,
    };
  };

  // T15243 + D11296 Q9: bounded `--class light` (aliases `lint`, `check`):
  // 512 MiB static budget for native linters or 1 GiB for single-file unit
  // tests / Node linters, calibrating to max(4 MiB, ceil(peak * 1.5)) once
  // measured, with 1 GiB V8 heap, 1 worker, and 1.5 GiB tree ceiling.
  if (cls === 'light') {
    const nativeTool = nativeLightToolOf(argv);
    const staticBytes = nativeTool !== null ? LIGHT_NATIVE_FOOTPRINT_BYTES : LIGHT_FOOTPRINT_BYTES;
    const baseReason =
      nativeTool !== null
        ? `light plan (${nativeTool} native linter)`
        : 'light plan (bounded 1 GiB heap, 1 worker, 1.5 GiB tree ceiling)';
    const commandKey = commandChargeKey(options.projectRoot ?? cwd, argv);
    const commandPeak =
      commandKey === null ? null : (options.commandPeak ?? ((k) => readCountedPeak(k)))(commandKey);
    // T15385 observed 145 MiB locally with wrappers, above the child tree alone.
    const minimum = isRemoteWaitClient(argv, cwd, env)
      ? 256 * 1024 ** 2
      : LIGHT_CALIBRATED_MIN_BYTES;
    const charged =
      commandPeak !== null
        ? Math.min(staticBytes, Math.max(minimum, Math.ceil(commandPeak * LIGHT_CALIBRATED_MARGIN)))
        : staticBytes;
    const { overlay, resources } = planLightToolEnv(env, totalRamGib);
    return applyDeclaredPlan({
      overlay,
      resources: withProjectOverrides(resources, overlay, cwd),
      footprintBytes: charged,
      footprintReason:
        commandPeak !== null && charged !== staticBytes
          ? `${baseReason}, calibrated peak ${gib(commandPeak)} × ${LIGHT_CALIBRATED_MARGIN}`
          : baseReason,
      namedFiles: null,
      treeCeilingBytes: LIGHT_TREE_CEILING_BYTES,
      ...(commandKey !== null ? { hookKey: commandKey } : {}),
    });
  }
  const aliasOf: GitAliasLookup =
    options.gitAlias ?? ((name, globals) => gitAlias(cwd, name, globals));
  let scope = cls === 'full-build' ? null : runFootprint(argv, aliasOf);
  const sized = cls === 'scoped-build' && scope?.size === 'class';
  // T14050: a node script that hosts a heavy tool (its path names one, or it
  // loads a compiler or test runner in-process) is never light. T14079: so
  // is a Python or shell script that runs one, or one that cannot be read.
  const run = sized ? scriptRunOf(argv) : null;
  const script = run?.script ?? null;
  const scripted = script !== null ? scriptPeak(script) : null;
  // T14162: a run measured above the light charge is heavy from its next run.
  const lastPeak = scripted?.lastPeakBytes ?? null;
  const raised =
    lastPeak !== null && lastPeak * MEASURED_PEAK_MARGIN > LIGHT_FOOTPRINT_BYTES ? lastPeak : null;
  const host =
    script === null
      ? null
      : (heavyScriptReason(script) ??
        declaredHeavy(script, cwd, options.projectRoot) ??
        (scripted?.heavyTool
          ? `it ${run?.runner === 'node' ? 'loads' : 'runs'} ${scripted.heavyTool}`
          : run?.runner !== 'node' && scripted === null
            ? 'it cannot be read'
            : raised !== null
              ? `a run measured ${gib(raised)}`
              : null));
  // T13452: a scoped build of a command that runs no heavy tool (`node x.mjs`,
  // `ls`) is charged light. An explicit test run keeps its class plan.
  // T14162: so does an explicit `--class build`, until a measurement lowers it.
  const guess = sized && host === null ? lightCommandReason(argv) : null;
  const light = guess !== null && options.explicitClass !== true ? guess : null;
  if (light !== null) scope = { size: 'light', reason: light };
  else if (host !== null)
    scope = { size: 'class', reason: `${run?.runner} ${script} hosts a heavy tool (${host})` };
  else if (guess !== null)
    scope = { size: 'class', reason: `--class given; not lowered by the guess that ${guess}` };
  // A hook keeps the class plan unless the push delegates it to its own admission.
  const probe = scope?.size === 'light' && !options.separatePushHook ? gitHookFor(argv) : null;
  const hook = probe?.hooks.find((h) => hookInstalled(h, probe.globals));
  // T14162: every script run is measured, light ones included, so a peak above
  // its charge is recorded and raises the next run's charge.
  const measured = hook !== undefined && probe !== null ? hookPeak(hook, probe.globals) : scripted;
  if (hook !== undefined) {
    scope = { size: 'class', reason: `runs the ${hook} hook` };
  }
  if (scope?.size === 'light') {
    return applyDeclaredPlan({
      overlay: {},
      resources: null,
      footprintBytes: LIGHT_FOOTPRINT_BYTES,
      footprintReason: scope.reason,
      namedFiles: null,
      ...(measured !== null ? { hookKey: measured.key } : {}),
    });
  }
  if (scope?.size === 'single-process') {
    const { overlay, resources } = planHeavyToolEnv('typecheck', env, totalRamGib);
    return applyDeclaredPlan({
      overlay,
      resources: withProjectOverrides(resources, overlay, cwd),
      ...(resources !== null ? { footprintBytes: planFootprintBytes(resources) } : {}),
      footprintReason: scope.reason,
      namedFiles: null,
    });
  }
  const namedFiles = namedTestFileCount(cls, argv);
  // T13759: a scoped build is one package; it plans half a heavy run's workers
  // (and is spawned with them), so two fit where one whole-suite run would.
  const cap =
    namedFiles ?? (cls === 'scoped-build' ? scopedBuildWorkers(totalRamGib, env) : undefined);
  // T14033: a test run never exceeds the project's own vitest limit, which
  // VITEST_MAX_WORKERS would otherwise override.
  const ceiling = cls === 'test-run' ? vitestWorkerCeiling(cwd, argv) : null;
  const maxWorkers = ceiling === null ? cap : Math.min(cap ?? ceiling, ceiling);
  const { overlay, resources } = planHeavyToolEnv(
    canonicalForClass(cls),
    env,
    totalRamGib,
    maxWorkers,
  );
  const reason =
    namedFiles !== null
      ? `${namedFiles} named test file${namedFiles === 1 ? '' : 's'}`
      : scope?.size === 'class' && scope.reason !== 'sized by its class'
        ? `${cls} plan: ${scope.reason}`
        : `${cls} plan`;
  const planned = resources !== null ? planFootprintBytes(resources) : undefined;
  // T14281: any other command is measured too, keyed by project and argv.
  const commandKey = measured === null ? commandChargeKey(options.projectRoot ?? cwd, argv) : null;
  const commandPeak =
    commandKey === null ? null : (options.commandPeak ?? ((k) => readCountedPeak(k)))(commandKey);
  // T13921: a measured run is charged its peak plus a margin, never more than
  // the plan it runs under (which still bounds its heap and workers).
  // T14162: a raise needs one measured run; a lowering still waits for three.
  const peak =
    measured?.peakBytes ?? commandPeak ?? (host !== null && raised !== null ? raised : null);
  const charged =
    peak !== null && planned !== undefined ? Math.min(planned, measuredFootprint(peak)) : planned;
  return applyDeclaredPlan({
    overlay,
    resources: withProjectOverrides(resources, overlay, cwd),
    ...(charged !== undefined ? { footprintBytes: charged } : {}),
    footprintReason:
      peak !== null && charged !== planned
        ? `${reason}, measured peak ${gib(peak)} + ${Math.round((MEASURED_PEAK_MARGIN - 1) * 100)}%`
        : measured !== null && peak === null && scope?.size === 'class' && script !== null
          ? `${reason}; charged the plan until ${MEASURED_MIN_RUNS} runs are measured`
          : reason,
    namedFiles,
    ...(measured !== null ? { hookKey: measured.key } : {}),
    ...(commandKey !== null ? { hookKey: commandKey } : {}),
    ...(charged !== undefined && planned !== undefined && charged < planned
      ? { planBytes: planned }
      : {}),
  });
}

/**
 * The charge `cleo run` prints before admission (T14050): the bytes asked of
 * the ledger and how they were derived.
 *
 * @param cls - the resolved class.
 * @param plan - from {@link planRunFootprint}.
 *
 * @example
 * ```ts
 * describeCharge('scoped-build', plan); // '1.0 GiB: biome check on 2 named paths'
 * ```
 */
export function describeCharge(
  cls: ResourceClass,
  plan: Pick<RunFootprintPlan, 'footprintBytes' | 'footprintReason'>,
): string {
  return `${gib(plan.footprintBytes ?? footprintForClass(cls))}: ${plan.footprintReason}`;
}

/** A plan with the project-file settings its overlay overrides (T14038). */
function withProjectOverrides(
  resources: HeavyToolResourcePlan | null,
  overlay: Readonly<Record<string, string>>,
  cwd: string,
): HeavyToolResourcePlan | null {
  if (resources === null) return null;
  const projectOverrides = projectSettingOverrides(cwd, overlay);
  return projectOverrides.length > 0 ? { ...resources, projectOverrides } : resources;
}

/** Governor classes whose admission is the ledger's. */
export const LEDGER_CLASSES: ReadonlySet<ResourceClass> = new Set<ResourceClass>([
  'light',
  'test-run',
  'scoped-build',
  'full-build',
]);

/**
 * Whether the ledger admits a governor class.
 *
 * @param cls - the governor class.
 */
export function isLedgerClass(cls: ResourceClass): boolean {
  return LEDGER_CLASSES.has(cls);
}

/**
 * What a `cleo run` job of a ledger class is charged.
 *
 * @param cls - the governor class.
 * @param totalBytes - physical RAM. @defaultValue os.totalmem()
 */
export function footprintForClass(cls: ResourceClass, totalBytes: number = totalmem()): number {
  if (cls === 'light') return LIGHT_FOOTPRINT_BYTES;
  return isLedgerClass(cls) ? heavyRunFootprintBytes(totalBytes) : LIGHT_FOOTPRINT_BYTES;
}

// ---------------------------------------------------------------------------
// The ledger file
// ---------------------------------------------------------------------------

/** One run in the ledger. */
export interface LedgerEntry {
  /** Unique id: `<pid>-<ms>-<rand>`. */
  readonly id: string;
  /** Secret half of the {@link ADMISSION_ENV} token. */
  readonly nonce: string;
  /** The holder (or waiter) process. */
  readonly pid: number;
  /** Host the pid belongs to. */
  readonly host: string;
  /** The holder's process start time, or `null` when `ps` could not say. */
  readonly startedAt: string | null;
  /** What is running: `tool:test`, `run:test-run`, `probe:vitest-projects`. */
  readonly label: string;
  /** The command line, redacted on write and on read (T14208), for status and reports. */
  readonly command: string;
  /** Working directory, when known. */
  readonly cwd: string | null;
  /** Bytes requested. */
  readonly footprintBytes: number;
  /** `waiting` in the queue, or `admitted` and holding its share. */
  readonly state: 'waiting' | 'admitted';
  /** Why a pending run waits, attached by the diagnostic run-registry view. */
  readonly waitingReason?: string;
  /** When it joined the queue (FIFO order). */
  readonly enqueuedAtMs: number;
  /** When it was admitted. */
  readonly admittedAtMs: number | null;
  /** Last proof of life. */
  readonly heartbeatAtMs: number;
  /** Process groups of the tools the holder started while admitted and that still run. */
  readonly toolGroups: readonly number[];
  /**
   * The process the holder spawned, recorded right after the spawn (T13046):
   * a foreground or nested child leads no group, so without it a SIGKILLed
   * holder's live child would hold no charge.
   */
  readonly child?: LedgerChild;
  /** How much of the project the run covers, when known (T13132). */
  readonly scope?: AdmissionScope;
  /** The CLEO task the run is evidence for, when known (T13132). */
  readonly task?: string;
  /** Why the run is charged `footprintBytes` (`biome check on 2 named paths`), when known (T13367). */
  readonly footprintReason?: string;
  /**
   * Holds the machine-wide exclusive slot: no other exclusive entry is
   * admitted while it is (T13237). Set for the `full-build` class.
   */
  readonly exclusive?: boolean;
  /**
   * The admitted entry this run is nested in, when its grant was too small to
   * carry it (T13452). Scheduling never makes it wait on that ancestor.
   */
  readonly parentId?: string;
  /**
   * `urgent` queues ahead of every routine waiter (T13921): a one-file fix for
   * a red main does not wait behind routine pushes. It is still admitted only
   * within the budget; nothing running is paused or displaced for it.
   */
  readonly priority?: 'urgent';
  /**
   * Never SIGSTOPped once running (`--no-pause`, a test run; T14075, T14093).
   * While the machine is at backoff it starts only by the idle rule (T14098):
   * one at a time, in queue order, when no CLEO run is admitted and its charge
   * fits the reclaimable memory.
   */
  readonly neverPause?: boolean;
  /**
   * `idle` when the idle rule admitted it (T14088, T14098): CLEO held nothing
   * while pressure outside CLEO kept the budget closed.
   */
  readonly admittedBy?: 'idle' | 'latch';
  /**
   * The class plan, when a measured peak lowered `footprintBytes` below it
   * (T14281). Absent when the run is charged its plan.
   */
  readonly planBytes?: number;
  /** Current reservation after a live adjustment. Defaults to `footprintBytes`. */
  readonly chargedBytes?: number;
  /** The largest tree memory measurement while admitted (T14116). */
  readonly measuredPeakBytes?: number;
  /**
   * True for a bounded `--class light` run with enforced heap, single-worker,
   * and 1.5 GiB tree ceiling (T15243, D11296 Q9 Option C).
   */
  readonly boundedLight?: boolean;
}

/** A holder's child process: its pid and start time (`null` when `ps` could not say). */
export interface LedgerChild {
  readonly pid: number;
  readonly startedAt: string | null;
}

/**
 * A routine waiter that has waited this long ranks with urgent ones (T13921):
 * a stream of urgent jobs can delay routine work, never starve it.
 */
export const URGENT_AGING_MS = 10 * 60_000;

/**
 * Queue order at `nowMs` (T13921): urgent entries, and routine ones that have
 * waited {@link URGENT_AGING_MS}, first; then FIFO by `enqueuedAtMs`, then id.
 * The comparator is negative when `a` is ahead of `b`.
 *
 * @param nowMs - the clock.
 */
function queueOrder(nowMs: number): (a: LedgerEntry, b: LedgerEntry) => number {
  const rank = (e: LedgerEntry): number =>
    e.priority === 'urgent' || nowMs - e.enqueuedAtMs >= URGENT_AGING_MS ? 0 : 1;
  const byId = (a: LedgerEntry, b: LedgerEntry): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return (a, b) => rank(a) - rank(b) || a.enqueuedAtMs - b.enqueuedAtMs || byId(a, b);
}

/** Waiting entries queued ahead of `mine` at `nowMs` (its queue position is this plus one). */
function waitingAhead(entries: readonly LedgerEntry[], mine: LedgerEntry, nowMs: number): number {
  const order = queueOrder(nowMs);
  return entries.filter((e) => e.state === 'waiting' && e.id !== mine.id && order(e, mine) < 0)
    .length;
}

/**
 * How much of a project a run covers, shown in status so an operator can see
 * what holds the budget (T13132): `full` is a whole-suite run, `affected` the
 * changed packages and their dependents, `focused` a failed-first rerun of
 * named files, `narrowed` a command that names its test files.
 */
export type AdmissionScope = 'full' | 'affected' | 'focused' | 'narrowed';

/**
 * The ledger directory under the CLEO home.
 *
 * @param cleoHome - the CLEO home. @defaultValue {@link getCleoHome}
 */
export function admissionDir(cleoHome: string = getCleoHome()): string {
  return join(cleoHome, 'admission');
}

function ledgerFile(dir: string): string {
  return join(dir, 'ledger.json');
}

function isEntry(v: unknown): v is LedgerEntry {
  if (typeof v !== 'object' || v === null) return false;
  const e = v as Record<string, unknown>;
  return (
    typeof e.id === 'string' &&
    typeof e.nonce === 'string' &&
    isProbeableId(e.pid) &&
    typeof e.host === 'string' &&
    (e.startedAt === null || typeof e.startedAt === 'string') &&
    typeof e.label === 'string' &&
    typeof e.command === 'string' &&
    typeof e.footprintBytes === 'number' &&
    Number.isFinite(e.footprintBytes) &&
    (e.state === 'waiting' || e.state === 'admitted') &&
    typeof e.enqueuedAtMs === 'number' &&
    typeof e.heartbeatAtMs === 'number' &&
    Array.isArray(e.toolGroups) &&
    (e.chargedBytes === undefined ||
      (typeof e.chargedBytes === 'number' && Number.isFinite(e.chargedBytes))) &&
    (e.planBytes === undefined ||
      (typeof e.planBytes === 'number' && Number.isFinite(e.planBytes))) &&
    (e.boundedLight === undefined || typeof e.boundedLight === 'boolean')
  );
}

/** A ledger entry in a format this CLEO does not know: kept verbatim, charged conservatively. */
export type ForeignEntry = Readonly<Record<string, unknown>>;

/** The last pressure verdict a pass computed, shared with every waiter. */
interface CachedPressure {
  readonly share: BudgetShare;
  /** The share for light runs (memory alone); absent in caches written before T13132. */
  readonly lightShare?: BudgetShare;
  readonly reading: MemoryPressureReading | null;
  readonly sampledAtMs: number;
  /** The sample was at backoff (memory or CPU; T14098). Absent in caches written before it. */
  readonly backoff?: boolean;
  /** The sample's available or reclaimable memory, in bytes (T14098). */
  readonly memAvailableBytes?: number | null;
  /** Memory was critical ({@link isCriticalMemory}, T14206). Absent in caches written before it. */
  readonly critical?: boolean;
  /**
   * Memory was critical for bounded `--class light` ({@link isCriticalMemoryForLight},
   * T15243, D11296 Q9 Option C). Absent in caches written before it.
   */
  readonly criticalForLight?: boolean;
}

/** The ledger file, read. */
interface LedgerDoc {
  /** The format version the file was written with. */
  readonly version: number;
  readonly entries: LedgerEntry[];
  /** Entries this CLEO cannot parse (another version's): written back into `entries` untouched. */
  readonly foreign: ForeignEntry[];
  readonly pressure: CachedPressure | null;
  /** The file existed but was not valid JSON. */
  readonly corrupt: boolean;
}

const SHARES: ReadonlySet<string> = new Set(['full', 'half', 'one', 'none']);

function isCachedPressure(v: unknown): v is CachedPressure {
  if (typeof v !== 'object' || v === null) return false;
  const c = v as Record<string, unknown>;
  return (
    typeof c.share === 'string' &&
    SHARES.has(c.share) &&
    (c.lightShare === undefined ||
      (typeof c.lightShare === 'string' && SHARES.has(c.lightShare))) &&
    typeof c.sampledAtMs === 'number' &&
    (c.backoff === undefined || typeof c.backoff === 'boolean') &&
    (c.critical === undefined || typeof c.critical === 'boolean') &&
    (c.criticalForLight === undefined || typeof c.criticalForLight === 'boolean') &&
    (c.memAvailableBytes === undefined ||
      c.memAvailableBytes === null ||
      typeof c.memAvailableBytes === 'number') &&
    (c.reading === null || (typeof c.reading === 'object' && c.reading !== null))
  );
}

function readLedgerDoc(dir: string, strictRead = false): LedgerDoc {
  const empty: LedgerDoc = {
    version: LEDGER_VERSION,
    entries: [],
    foreign: [],
    pressure: null,
    corrupt: false,
  };
  let raw: string;
  try {
    raw = readFileSync(ledgerFile(dir), 'utf-8');
  } catch (err) {
    if (strictRead && (err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw err;
    return empty;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (strictRead) throw err;
    return { ...empty, corrupt: true };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    // @sync-invariant none:local-only admission cleanup must not replace an unreadable machine-local ledger
    if (strictRead) throw new SyntaxError('admission ledger is not a valid document');
    return { ...empty, corrupt: true };
  }
  const o = parsed as Record<string, unknown>;
  const version =
    typeof o.version === 'number' && Number.isFinite(o.version) ? o.version : LEDGER_VERSION;
  if (strictRead && version > LEDGER_VERSION) {
    // @sync-invariant none:local-only admission cleanup cannot interpret a newer machine-local ledger
    throw new LedgerVersionError(version, ledgerFile(dir));
  }
  if (strictRead && !Array.isArray(o.entries)) {
    // @sync-invariant none:local-only admission cleanup needs a complete machine-local entry list
    throw new SyntaxError('admission ledger entries are not an array');
  }
  const entries: LedgerEntry[] = [];
  const foreign: ForeignEntry[] = [];
  for (const v of Array.isArray(o.entries) ? o.entries : []) {
    // T14208: an entry an older CLEO stored unredacted is redacted on read, so
    // it is never shown, and the next write persists the redacted form.
    if (isEntry(v)) entries.push({ ...v, command: redactCommandLine(v.command) });
    else if (typeof v === 'object' && v !== null && !Array.isArray(v))
      foreign.push(redactForeignCommand(v as ForeignEntry));
    else if (strictRead) {
      // @sync-invariant none:local-only admission cleanup cannot discard malformed machine-local entries
      throw new SyntaxError('admission ledger contains an invalid entry');
    }
  }
  return {
    version,
    entries,
    foreign,
    pressure: isCachedPressure(o.pressure) ? o.pressure : null,
    corrupt: false,
  };
}

/**
 * Read the ledger's entries without the lock (writes are atomic renames, so a
 * reader sees a whole file). A missing or corrupt file has no entries;
 * entries of a format this CLEO does not know are left out (they are kept in
 * the file and still charged).
 *
 * @param dir - the ledger directory. @defaultValue {@link admissionDir}
 */
export function readLedger(dir: string = admissionDir()): LedgerEntry[] {
  return readLedgerDoc(dir).entries;
}

/**
 * Read the local admission snapshot for recovery. Never infer an idle machine
 * from a corrupt, unreadable or newer ledger. This path never reaps a holder.
 * @internal
 */
export function readRecoveryLedger(dir: string = admissionDir()) {
  const { entries, foreign } = readLedgerDoc(dir, true);
  return { entries, incomplete: foreign.length > 0 };
}

/**
 * Entries of a format this CLEO does not know (written by another CLEO
 * version sharing the CLEO home), read without the lock.
 *
 * @param dir - the ledger directory. @defaultValue {@link admissionDir}
 */
export function readForeignEntries(dir: string = admissionDir()): ForeignEntry[] {
  return readLedgerDoc(dir).foreign;
}

/** A foreign entry kept verbatim except its `command`, which is redacted (T14208). */
function redactForeignCommand(entry: ForeignEntry): ForeignEntry {
  const command = entry.command;
  return typeof command === 'string' ? { ...entry, command: redactCommandLine(command) } : entry;
}

function writeLedgerDoc(dir: string, doc: LedgerDoc): void {
  const file = ledgerFile(dir);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(
      tmp,
      JSON.stringify({
        version: LEDGER_VERSION,
        // Foreign entries go back where they were found, verbatim.
        entries: [...doc.entries, ...doc.foreign],
        pressure: doc.pressure,
      }),
      'utf-8',
    );
    renameSync(tmp, file);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Nothing more to do.
    }
    throw err;
  }
}

/**
 * The ledger file was written by a newer CLEO: this one never rewrites it.
 * Admission treats it like unwritable state and runs ungoverned.
 */
export class LedgerVersionError extends Error {
  /** Error code, matched by {@link admissionIoError}. */
  readonly code = 'E_LEDGER_VERSION';
  /** The ledger file. */
  readonly path: string;

  /**
   * @param version - the version found in the file.
   * @param path - the ledger file.
   */
  constructor(version: number, path: string) {
    super(
      `admission ledger ${path} has format version ${version}; this CLEO understands ${LEDGER_VERSION} and will not rewrite it`,
    );
    this.name = 'LedgerVersionError';
    this.path = path;
  }
}

/** Take the ledger lock, retrying only while another process holds it. */
async function lockLedger(file: string, signal?: AbortSignal): Promise<() => Promise<void>> {
  signal?.throwIfAborted();
  let onAbort = (): void => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    for (let attempt = 1; ; attempt++) {
      // The lock call in flight. Exactly one path owns its unlock (T14508): the
      // caller when it wins the race unaborted, the awaited unlock below when
      // it wins and the signal fired since, or the abort handler registered
      // synchronously in the catch when the abort wins. No microtask sits
      // between the acquisition and the race, so no abort can fall between them.
      let pending: Promise<() => Promise<void>> | null = null;
      let won = false;
      try {
        pending = lockfile.lock(file, {
          lockfilePath: `${file}.lock`,
          realpath: false,
          stale: LEDGER_CRITICAL_STALE_MS,
          retries: 0,
          onCompromised: (err: Error) => {
            log().warn({ err: err.message }, 'admission ledger lock compromised; continuing');
          },
        });
        const unlock = await Promise.race([pending, aborted]);
        won = true;
        if (signal?.aborted) {
          // Acquired, then aborted: unlock before rejecting, so the caller's
          // own deadline race bounds the wait and no unlock outlives it.
          await unlock().catch(() => {});
          signal.throwIfAborted();
        }
        return unlock;
      } catch (err) {
        if (signal?.aborted) {
          // The abort won the race (or the lock failed after it): a lock that
          // is still acquired is unlocked the moment it settles. Nobody awaits
          // it — the caller left at its deadline — which is harmless: nothing
          // is written, and an unlock failure is swallowed.
          if (pending !== null && !won) {
            void pending.then(
              (unlock) => unlock().catch(() => {}),
              () => {},
            );
          }
          signal.throwIfAborted();
        }
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== 'ELOCKED' || attempt >= LOCK_ATTEMPTS) throw err;
        const backoff = Math.min(LOCK_BACKOFF_MS[1], LOCK_BACKOFF_MS[0] * 1.2 ** attempt);
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, backoff * (1 + Math.random()));
            }),
            aborted,
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Run `fn` inside the ledger's critical section: read, decide, write. `fn`
 * must be synchronous and do no I/O of its own; its `doc` (or `null` for no
 * change) is written back before the lock is released. A file of a newer
 * format throws {@link LedgerVersionError} and is left untouched; a corrupt
 * file is moved aside before it is replaced. Cleanup uses a strict read so
 * unavailable or malformed state is retried without replacing the ledger.
 */
async function withLedger<T>(
  dir: string,
  fn: (doc: LedgerDoc) => { readonly doc: LedgerDoc | null; readonly result: T },
  signal?: AbortSignal,
  strictRead = false,
): Promise<T> {
  signal?.throwIfAborted();
  mkdirSync(dir, { recursive: true });
  const file = ledgerFile(dir);
  const unlock = await lockLedger(file, signal);
  try {
    signal?.throwIfAborted();
    const current = readLedgerDoc(dir, strictRead);
    if (current.version > LEDGER_VERSION) {
      // @sync-invariant none:local-only the admission ledger is a machine-local file, not a store write
      throw new LedgerVersionError(current.version, file);
    }
    const { doc, result } = fn(current);
    if (doc !== null) {
      if (current.corrupt) {
        log().warn({ file }, 'admission ledger was not valid JSON; moved aside and replaced');
        renameSync(file, `${file}.corrupt-${Date.now()}`);
      }
      writeLedgerDoc(dir, doc);
    }
    return result;
  } finally {
    try {
      await unlock();
    } catch {
      // Already released (stale takeover): the post-condition holds.
    }
  }
}

// ---------------------------------------------------------------------------
// Liveness
// ---------------------------------------------------------------------------

/**
 * A liveness verdict and the evidence it rests on (T14066). Alive reasons:
 * `pid-alive`, `heartbeat-fresh`, `child-alive:<pid>`, `group-alive:<pgid>`,
 * `group-unknown:<pgid>` (the group probe failed), `unidentifiable` (no start
 * time to tell the holder from a recycled pid) and `other-host:<host>`. Dead
 * reasons: `pid-gone`, `pid-recycled`, `orphaned` (heartbeat
 * {@link LEDGER_ORPHAN_MS} old) and `other-host-stale:<host>`.
 */
export interface LivenessVerdict {
  readonly state: 'alive' | 'dead';
  readonly reason: string;
}

/**
 * Whether an entry's holder is still there, and why.
 *
 * - A pid that is provably gone (or recycled: alive with another start time,
 *   once the heartbeat is stale) is dead as soon as its recorded child and
 *   every tool group it started are gone too; a detached tool outlives a
 *   SIGKILLed cleo, and so does a foreground child (T13046).
 * - A fresh heartbeat, or a live pid whose start time matches the recorded
 *   one, is alive.
 * - A holder that cannot be identified (the probe fails, or no start time was
 *   recorded or can be read) is alive until its heartbeat is
 *   {@link LEDGER_ORPHAN_MS} old, and so is a gone holder whose child or tool
 *   group id still runs (a group id carries no start time, so it may be
 *   recycled). Past that bound both are dead: nothing holds the budget forever.
 * - An entry of another host is judged by its heartbeat alone.
 *
 * @param entry - the ledger entry.
 * @param nowMs - the clock.
 * @param probe - pid probe (tests inject one).
 */
export function entryVerdict(
  entry: LedgerEntry,
  nowMs: number,
  probe: PidProbe = systemPidProbe,
): LivenessVerdict {
  const alive = (reason: string): LivenessVerdict => ({ state: 'alive', reason });
  const dead = (reason: string): LivenessVerdict => ({ state: 'dead', reason });
  const age = nowMs - entry.heartbeatAtMs;
  if (entry.host !== hostname()) {
    return age < LEDGER_HEARTBEAT_STALE_MS
      ? alive(`other-host:${entry.host}`)
      : dead(`other-host-stale:${entry.host}`);
  }
  const orphaned = age >= LEDGER_ORPHAN_MS;
  /** What the holder left running: its child, then its tool groups. */
  const survivor = (): string | null => {
    const child = entry.child;
    if (child !== undefined && isProbeableId(child.pid) && probe.liveness(child.pid) !== 'gone') {
      const started = child.startedAt === null ? null : probe.startedAt(child.pid);
      if (started === null || started === child.startedAt) return `child-alive:${child.pid}`;
    }
    for (const g of entry.toolGroups) {
      const state = isProbeableId(g) ? probe.groupLiveness(g) : 'unknown';
      if (state !== 'gone') return `group-${state}:${g}`;
    }
    return null;
  };
  const goneUnlessSurvivor = (reason: string): LivenessVerdict => {
    if (orphaned) return dead('orphaned');
    const left = survivor();
    return left === null ? dead(reason) : alive(left);
  };
  const pid = probe.liveness(entry.pid);
  if (pid === 'gone') return goneUnlessSurvivor('pid-gone');
  if (age < LEDGER_HEARTBEAT_STALE_MS)
    return alive(pid === 'alive' ? 'pid-alive' : 'heartbeat-fresh');
  if (pid === 'alive' && entry.startedAt !== null) {
    const startedAt = probe.startedAt(entry.pid);
    if (startedAt === entry.startedAt) return alive('pid-alive');
    if (startedAt !== null) return goneUnlessSurvivor('pid-recycled');
  }
  return orphaned ? dead('orphaned') : alive('unidentifiable');
}

/**
 * Whether an entry's holder is still there: {@link entryVerdict}'s state.
 *
 * @param entry - the ledger entry.
 * @param nowMs - the clock.
 * @param probe - pid probe (tests inject one).
 */
export function entryLiveness(
  entry: LedgerEntry,
  nowMs: number,
  probe: PidProbe = systemPidProbe,
): 'alive' | 'dead' {
  return entryVerdict(entry, nowMs, probe).state;
}

/**
 * The budget an entry of an unknown format is charged: its numeric
 * `footprintBytes` when it has one, else the whole capacity.
 */
function foreignCharge(f: ForeignEntry, capacityBytes: number): number {
  const fp = f.footprintBytes;
  return typeof fp === 'number' && Number.isFinite(fp) && fp >= 0
    ? Math.min(fp, capacityBytes)
    : capacityBytes;
}

/**
 * Whether an entry of an unknown format is provably finished: its heartbeat
 * (when it has one) is {@link LEDGER_ORPHAN_MS} old, or its pid on this host
 * is gone.
 */
function foreignLiveness(f: ForeignEntry, nowMs: number, probe: PidProbe): 'alive' | 'dead' {
  const hb = f.heartbeatAtMs;
  if (typeof hb === 'number' && Number.isFinite(hb) && nowMs - hb >= LEDGER_ORPHAN_MS)
    return 'dead';
  if (isProbeableId(f.pid) && f.host === hostname() && probe.liveness(f.pid) === 'gone') {
    return 'dead';
  }
  return 'alive';
}

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

/**
 * How much of the budget pressure leaves: `full`; `half` (memory or CPU at
 * hold); `one` run at a time (CPU saturated); `none` (the memory gate refuses).
 */
export type BudgetShare = 'full' | 'half' | 'one' | 'none';

/**
 * A run larger than this is heavy: more than one worker's footprint
 * ({@link GIB_PER_WORKER}), i.e. a multi-process test or build run. CPU
 * saturation narrows only heavy runs (T13132): a single-process typecheck or
 * lint, a single-file test run and the config probe are one process each, and
 * serialising them behind a whole suite only starved them.
 */
export const HEAVY_FOOTPRINT_BYTES = GIB_PER_WORKER * GIB;

/**
 * The budget share for light runs ({@link HEAVY_FOOTPRINT_BYTES} or less): the
 * memory signal alone — `none` while the memory gate refuses, `half` at memory
 * hold, else `full`. CPU pressure never narrows it (T13132, T13170).
 *
 * @param sample - a backend sample.
 * @param gateRefuses - the memory gate's verdict for the sample.
 */
export function lightBudgetShare(sample: ResourceSample, gateRefuses: boolean): BudgetShare {
  if (gateRefuses) return 'none';
  const memory = (sample.globalPressure?.some ?? sample.slicePressure?.some)?.avg10 ?? 0;
  return memory > 10 ? 'half' : 'full';
}

/**
 * The budget share for HEAVY runs (above {@link HEAVY_FOOTPRINT_BYTES}), from
 * the memory gate's verdict and the pressure score (memory, or CPU rescaled;
 * see `pressureScore`). Light runs use {@link lightBudgetShare}.
 *
 * @param sample - a backend sample.
 * @param gateRefuses - the memory gate's verdict for the sample.
 */
export function budgetShare(sample: ResourceSample, gateRefuses: boolean): BudgetShare {
  if (gateRefuses) return 'none';
  const score = pressureScore(sample);
  if (score > 25) return 'one';
  if (score > 10) return 'half';
  return 'full';
}

/** What some admitted entries hold, for leaving them out of a check. */
interface Held {
  readonly used: number;
  readonly reserved: number;
  readonly running: number;
  readonly heavy: number;
  readonly exclusive: number;
}

const NOTHING_HELD: Held = { used: 0, reserved: 0, running: 0, heavy: 0, exclusive: 0 };

/** Inputs to one scheduling pass. */
export interface PassContext {
  /** The machine-wide budget in bytes. */
  readonly capacityBytes: number;
  /** What pressure leaves of it for heavy runs ({@link budgetShare}). */
  readonly share: BudgetShare;
  /**
   * What memory pressure leaves of it for light runs ({@link lightBudgetShare}).
   * @defaultValue `share`
   */
  readonly lightShare?: BudgetShare;
  /** The clock. */
  readonly nowMs: number;
  /** @defaultValue {@link LEDGER_RESERVATION_MS} */
  readonly reservationMs?: number;
  /** Entries of an unknown format, counted as admitted with their charge. */
  readonly foreign?: { readonly bytes: number; readonly count: number };
  /**
   * The memory gate is latched shut but pressure is at or below its refuse
   * line (T14088): it is waiting for the resume line. With nothing of CLEO's
   * admitted, refusing every run relieves nothing (the pressure is outside
   * CLEO), so one run at a time is admitted in queue order.
   */
  readonly latchedBelowRefuse?: boolean;
  /**
   * Memory the gate's reading reports as available or reclaimable, in bytes
   * (T14088). While {@link PassContext.latchedBelowRefuse}, only a run charged
   * no more than this may start; `null` or absent starts nothing.
   */
  readonly reclaimableBytes?: number | null;
  /**
   * The machine is at backoff (T14098): a waiting run that is never paused
   * ({@link LedgerEntry.neverPause}) starts only by the idle rule, since
   * pressure could not pause it later.
   */
  readonly backoff?: boolean;
  /**
   * Memory is critical ({@link isCriticalMemory}, T14206): while the gate
   * refuses, not even a small run starts through the latch.
   */
  readonly criticalMemory?: boolean;
  /**
   * Memory is critical for bounded `--class light` ({@link isCriticalMemoryForLight},
   * T15243, D11296 Q9 Option C). Defaults to {@link criticalMemory} when absent.
   */
  readonly criticalMemoryForLight?: boolean;
}

/**
 * The run a latched-below-refuse pass may start (T14088): the first waiting
 * run in queue order whose charge fits the reclaimable memory, or `null`.
 *
 * @param entries - the ledger.
 * @param reclaimableBytes - the reading's available or reclaimable bytes.
 * @param capacityBytes - the machine budget.
 * @param nowMs - the clock.
 */
function firstFittingWaiter(
  entries: readonly LedgerEntry[],
  reclaimableBytes: number | null | undefined,
  capacityBytes: number,
  nowMs: number,
): LedgerEntry | null {
  if (typeof reclaimableBytes !== 'number' || !(reclaimableBytes > 0)) return null;
  return (
    entries
      .filter(
        (e) => e.state === 'waiting' && admissionCostBytes(e, capacityBytes) <= reclaimableBytes,
      )
      .sort(queueOrder(nowMs))[0] ?? null
  );
}

/**
 * Whether a memory-gate reading is latched shut while pressure sits at or
 * below the refuse line, waiting for the resume line (T14088).
 *
 * @param reading - the gate's refusing reading, or `null` while it admits.
 */
export function isLatchedBelowRefuse(reading: MemoryPressureReading | null | undefined): boolean {
  return reading?.latched === true && reading.score <= reading.refuseAbove;
}

/**
 * The idle rule (T14088, T14098): with nothing of CLEO's admitted, the
 * pressure that keeps the budget closed is someone else's, so the first of
 * `candidates` in queue order whose charge fits the reclaimable memory starts
 * (never a whole-suite run into a nearly full swap). It holds the budget
 * alone until it releases; nothing else starts beside it.
 *
 * @param entries - the ledger.
 * @param ctx - the pass context (capacity, clock, reclaimable memory).
 * @param candidates - the waiters the rule may start.
 */
function admitOneWhenIdle(
  entries: readonly LedgerEntry[],
  ctx: PassContext,
  candidates: readonly LedgerEntry[],
): LedgerEntry[] {
  const idle = (ctx.foreign?.count ?? 0) === 0 && !entries.some((e) => e.state === 'admitted');
  if (!idle) return [...entries];
  const fitting = firstFittingWaiter(
    candidates,
    ctx.reclaimableBytes,
    ctx.capacityBytes,
    ctx.nowMs,
  );
  if (fitting === null) return [...entries];
  const opened = schedulePass(
    entries.filter((e) => e.state !== 'waiting' || e.id === fitting.id),
    { ...ctx, share: 'one', lightShare: 'one', latchedBelowRefuse: false, backoff: false },
  );
  const started = opened.find((e) => e.id === fitting.id && e.state === 'admitted');
  return entries.map((e) =>
    e.id === started?.id ? { ...started, admittedBy: 'idle' as const } : e,
  );
}

/**
 * The progress guarantee while the memory gate refuses (T14206, T15243): one
 * small run at a time passes the latch, in queue order, when its charge fits
 * the reclaimable memory.
 *
 * - A bounded `--class light` run (`boundedLight === true`, T15243, D11296 Q9
 *   Option C) passes whenever `criticalMemoryForLight !== true` and
 *   `reclaimableBytes >= LIGHT_PRESSURE_MIN_RECLAIMABLE_BYTES` (2 GiB), even
 *   when macOS dynamic swap >= 90% at `warning` level with >= 4 GiB reclaimable.
 * - A light run (charged {@link LIGHT_FOOTPRINT_BYTES} or less, not lowered
 *   from a heavier plan: a git push with no heavy hook, a global install,
 *   biome on named paths) passes while `criticalMemory !== true`.
 * - A run whose measured charge (T14281) is at or below
 *   {@link LIGHT_FOOTPRINT_BYTES} (`<= LIGHT_FOOTPRINT_BYTES`, fixed in T15243)
 *   passes while CLEO holds nothing and `criticalMemory !== true`.
 *
 * Larger waiters keep waiting, and get the external-pressure verdict (T14282).
 *
 * @param entries - the ledger.
 * @param ctx - the pass context (capacity, clock, reclaimable memory).
 */
function admitSmallThroughLatch(entries: readonly LedgerEntry[], ctx: PassContext): LedgerEntry[] {
  if (entries.some((e) => e.state === 'admitted' && e.admittedBy === 'latch')) return [...entries];
  const criticalGeneral = ctx.criticalMemory === true;
  const criticalLight = ctx.criticalMemoryForLight ?? criticalGeneral;
  if (criticalGeneral && criticalLight) return [...entries];
  const idle = (ctx.foreign?.count ?? 0) === 0 && !entries.some((e) => e.state === 'admitted');
  const reclaimable = ctx.reclaimableBytes;
  const lightReclaimableOk =
    typeof reclaimable === 'number' && reclaimable >= LIGHT_PRESSURE_MIN_RECLAIMABLE_BYTES;
  const boundedLight = (e: LedgerEntry): boolean =>
    e.boundedLight === true &&
    !criticalLight &&
    lightReclaimableOk &&
    e.footprintBytes <= LIGHT_FOOTPRINT_BYTES;
  const light = (e: LedgerEntry): boolean =>
    !criticalGeneral &&
    e.boundedLight !== true &&
    e.planBytes === undefined &&
    e.footprintBytes <= LIGHT_FOOTPRINT_BYTES;
  const measuredSmall = (e: LedgerEntry): boolean =>
    !criticalGeneral && e.planBytes !== undefined && e.footprintBytes <= LIGHT_FOOTPRINT_BYTES;
  const candidates = entries.filter(
    (e) => e.state === 'waiting' && (boundedLight(e) || light(e) || (idle && measuredSmall(e))),
  );
  const used = entries.reduce(
    (sum, e) => (e.state === 'admitted' ? sum + admissionCostBytes(e, ctx.capacityBytes) : sum),
    ctx.foreign?.bytes ?? 0,
  );
  const fitting = firstFittingWaiter(
    candidates,
    Math.min(ctx.reclaimableBytes ?? 0, ctx.capacityBytes - used),
    ctx.capacityBytes,
    ctx.nowMs,
  );
  if (fitting === null) return [...entries];
  return entries.map((e) =>
    e.id === fitting.id
      ? {
          ...e,
          state: 'admitted' as const,
          admittedAtMs: ctx.nowMs,
          heartbeatAtMs: ctx.nowMs,
          admittedBy: 'latch' as const,
        }
      : e,
  );
}

/** Keep half of every live reduction unavailable for admission between tree samples. */
export function admissionCostBytes(entry: LedgerEntry, capacityBytes: number): number {
  const { chargedBytes } = entryCharge(entry);
  const freed = Math.max(0, Math.min(entry.footprintBytes, capacityBytes) - chargedBytes);
  return Math.min(chargedBytes + Math.ceil(freed / 2), capacityBytes);
}

/**
 * What a pressure share leaves of the capacity: `half` halves it, `none`
 * leaves nothing, `full` and `one` (one heavy run at a time) leave it whole.
 *
 * @param share - the share.
 * @param capacityBytes - the machine budget.
 * @returns the budget in bytes.
 * @task T13572
 */
export function shareBudgetBytes(share: BudgetShare, capacityBytes: number): number {
  return share === 'full' || share === 'one'
    ? capacityBytes
    : share === 'half'
      ? capacityBytes / 2
      : 0;
}

/** The budget pressure leaves, as the ledger last judged it (T13572). */
export interface LedgerBudget {
  /** The machine budget. */
  readonly capacityBytes: number;
  /** The share for heavy runs (memory and CPU pressure). */
  readonly share: BudgetShare;
  /** The share for light runs (memory pressure alone). */
  readonly lightShare: BudgetShare;
  /** What light runs may take. */
  readonly lightBudgetBytes: number;
  /** What heavy runs may take. */
  readonly heavyBudgetBytes: number;
  /** When the pressure behind the shares was sampled (epoch ms), or null when none is cached. */
  readonly sampledAtMs: number | null;
  /**
   * Why the memory gate closed the budget, with the host's largest memory
   * users and how to free them (T13914); null while it admits.
   */
  readonly cause: string | null;
}

/** {@link LedgerBudget} from a ledger doc's cached pressure verdict. */
function ledgerBudget(
  pressure: CachedPressure | null,
  capacityBytes: number,
  entries: readonly LedgerEntry[] | null = null,
): LedgerBudget {
  const share = pressure?.share ?? 'full';
  const lightShare = pressure?.lightShare ?? share;
  const lightBudgetBytes = shareBudgetBytes(lightShare, capacityBytes);
  return {
    capacityBytes,
    share,
    lightShare,
    lightBudgetBytes,
    heavyBudgetBytes: Math.min(lightBudgetBytes, shareBudgetBytes(share, capacityBytes)),
    sampledAtMs: pressure?.sampledAtMs ?? null,
    cause: pressure?.reading ? latchCause(pressure.reading, entries, capacityBytes) : null,
  };
}

/**
 * {@link gateCause}, and when CLEO holds nothing while the latch waits below
 * the refuse line, that the memory is outside CLEO and one run at a time
 * still starts (T14088).
 *
 * @param reading - the gate's refusing reading.
 * @param entries - the ledger, when known.
 */
function latchCause(
  reading: MemoryPressureReading,
  entries: readonly LedgerEntry[] | null,
  capacityBytes: number = admissionCapacityBytes(),
  nowMs: number = Date.now(),
): string {
  const cause = gateCause(reading);
  const cleoHoldsNothing = entries !== null && !entries.some((e) => e.state === 'admitted');
  if (!cleoHoldsNothing || !isLatchedBelowRefuse(reading)) return cause;
  const reclaimable = reading.memAvailableBytes;
  const fitting = firstFittingWaiter(entries ?? [], reclaimable, capacityBytes, nowMs);
  const reclaim = reclaimable === null ? 'unknown' : gib(reclaimable);
  return (
    `${cause}. CLEO holds nothing, so the latch is held by memory outside CLEO (the largest users above); ` +
    `one run at a time that fits the reclaimable memory is still admitted, in queue order, until pressure resumes ` +
    (fitting === null
      ? `(largest fitting run: none; reclaimable ${reclaim})`
      : `(next run that fits: ${fitting.label} ${gib(admissionCostBytes(fitting, capacityBytes))}; reclaimable ${reclaim})`)
  );
}

/** The memory gate's refusal in words, with its cause (T13914). */
function gateCause(reading: MemoryPressureReading): string {
  const criterion =
    reading.refusalReason ??
    `memory pressure ${reading.score} (refused above ${reading.refuseAbove}, resumes at ${reading.resumeAtOrBelow} or below)`;
  return `${criterion}: ${memoryPressureCause(reading)}`;
}

/**
 * The budget pressure leaves right now, as the ledger last judged it, without
 * the lock. For `cleo doctor tool-locks` (T13572).
 *
 * @param dir - the ledger directory. @defaultValue {@link admissionDir}
 * @param capacityBytes - the machine budget. @defaultValue {@link admissionCapacityBytes}
 * @returns the shares and the light/heavy budgets they leave.
 */
export function readLedgerBudget(
  dir: string = admissionDir(),
  capacityBytes: number = admissionCapacityBytes(),
): LedgerBudget {
  const doc = readLedgerDoc(dir);
  return ledgerBudget(doc.pressure, capacityBytes, doc.entries);
}

/**
 * The budget a waiting entry is held to, in words: the capacity when no share
 * narrows it, else the narrowed budget with its share and the capacity, e.g.
 * `24 GiB light budget (light share half from memory pressure; capacity 48 GiB)`.
 * When `usedBytes` is above it, the phrase says the budget was narrowed after
 * those runs were admitted (T13967), so "48 GiB of 24 GiB" is not a puzzle.
 */
function budgetPhrase(entry: LedgerEntry, budget: LedgerBudget, usedBytes = 0): string {
  const heavy = isHeavy(entry);
  const share = heavy ? budget.share : budget.lightShare;
  const bytes = heavy ? budget.heavyBudgetBytes : budget.lightBudgetBytes;
  if (bytes >= budget.capacityBytes && share !== 'one') return gib(budget.capacityBytes);
  const kind = heavy ? 'heavy' : 'light';
  const cause = heavy ? 'memory or CPU pressure' : 'memory pressure';
  const narrowed =
    usedBytes > bytes ? '; narrowed after the running jobs were admitted, so they hold more' : '';
  return (
    `${gib(bytes)} ${kind} budget (${kind} share ${share}` +
    `${share === 'one' ? ', one heavy run at a time' : ''} from ${cause}; capacity ${gib(budget.capacityBytes)}${narrowed})`
  );
}

/**
 * One scheduling pass: admit every waiting entry the budget and the queue
 * order allow. Pure.
 *
 * - Urgent entries first (T13921), then FIFO by `enqueuedAtMs`
 *   ({@link queueOrder}). A later entry may be admitted ahead of an older
 *   one that does not fit (backfill), subject to the aging rules below.
 * - A footprint above the capacity is charged the capacity (it runs alone).
 * - Heavy runs (above {@link HEAVY_FOOTPRINT_BYTES}) take `share`: `half`
 *   halves the budget, `one` admits a single heavy run at a time (CPU
 *   saturated). Light runs take `lightShare` (memory alone), so CPU saturation
 *   never serialises them behind a heavy run (T13132). Either still admits the
 *   oldest waiting entry when nothing is admitted; `none` admits nothing.
 * - After one reservation window a byte-blocked head allows only single-worker
 *   runs that fit now and can coexist with it once holders drain. After two,
 *   only the bounded tiny lane remains. After {@link TINY_LANE_WINDOWS}, or
 *   when the reserved head needs the whole budget, even that lane closes.
 * - A run nested in an admitted run (`parentId`, T13452) is considered first,
 *   past any blocked head, and its ancestors are left out of every check: its
 *   parent cannot finish until it runs, so it starts once it fits beside
 *   everything else, or once nothing but its ancestors runs. Every left-out
 *   ancestor is non-heavy (≤ {@link HEAVY_FOOTPRINT_BYTES}; a heavy grant is
 *   ridden, never queued under), so the worst case runs depth × 6 GiB over
 *   the budget, and over the capacity too.
 * - Up to {@link TINY_LANE_SLOTS} tiny runs are admitted from a reserve outside
 *   the pressure share, wherever they wait, while the capacity has room for
 *   them, or, when holders admitted before the share narrowed hold more than
 *   the narrowed budget, past the capacity unless an exclusive run holds the
 *   machine (T13587, T13967): their bytes do not count against the share budget, and
 *   other runs never use the reserve. Like the tiny lane, the reserve closes
 *   while the oldest non-tiny run waits past {@link TINY_LANE_WINDOWS}
 *   reservation windows or needs the whole capacity (T13591). The memory gate
 *   (`none`) still admits nothing.
 *
 * @param entries - the ledger.
 * @param ctx - capacity, pressure share and clock.
 * @returns the ledger with admissions applied (same order).
 *
 * @example
 * ```ts
 * schedulePass(entries, { capacityBytes: 36 * GIB, share: 'full', nowMs: Date.now() });
 * ```
 */
export function schedulePass(entries: readonly LedgerEntry[], ctx: PassContext): LedgerEntry[] {
  const lightShare = ctx.lightShare ?? ctx.share;
  if (ctx.share === 'none' && lightShare === 'none') {
    // T14088: latched below the refuse line with nothing of CLEO's running: the
    // pressure is someone else's, so the idle rule admits one run.
    if (ctx.latchedBelowRefuse === true) {
      const idle = admitOneWhenIdle(entries, ctx, entries);
      if (idle.some((e, i) => e !== entries[i])) return idle;
    }
    // T14206 + T15243: a small or bounded `--class light` run passes the latch,
    // one at a time, unless memory is critical for its tier.
    return admitSmallThroughLatch(entries, ctx);
  }
  if (ctx.backoff === true) {
    // T14098: pressure cannot pause a never-paused run later, so at backoff it
    // starts only by the same idle rule. A nested one (its ancestors admitted)
    // is never held: CLEO is never idle for it. Non-tiny runs queued behind
    // the first one that fits keep their place, so a stream of pausable runs
    // cannot starve it; the rest are scheduled as usual.
    const held = entries.filter(
      (e) => e.state === 'waiting' && e.neverPause === true && e.parentId === undefined,
    );
    if (held.length > 0) {
      const heldIds = new Set(held.map((e) => e.id));
      const head = firstFittingWaiter(held, ctx.reclaimableBytes, ctx.capacityBytes, ctx.nowMs);
      const order = queueOrder(ctx.nowMs);
      const waitsBehind = (e: LedgerEntry): boolean =>
        head !== null && e.state === 'waiting' && !isTiny(e) && order(head, e) < 0;
      const scheduled = new Map(
        schedulePass(
          entries.filter((e) => !heldIds.has(e.id) && !waitsBehind(e)),
          { ...ctx, backoff: false },
        ).map((e) => [e.id, e]),
      );
      return admitOneWhenIdle(
        entries.map((e) => scheduled.get(e.id) ?? e),
        ctx,
        held,
      );
    }
  }
  const reservationMs = ctx.reservationMs ?? LEDGER_RESERVATION_MS;
  const bytesFor = (share: BudgetShare): number => shareBudgetBytes(share, ctx.capacityBytes);
  // Light runs see the memory budget. Heavy runs see the narrower of it and
  // their own share; `one` admits a single heavy run at a time.
  const lightBudget = bytesFor(lightShare);
  const heavyBudget = Math.min(lightBudget, bytesFor(ctx.share));
  let used = ctx.foreign?.bytes ?? 0;
  let running = ctx.foreign?.count ?? 0;
  // Conservative: an entry of an unknown format counts as heavy under `one`.
  let heavyRunning = ctx.foreign?.count ?? 0;
  // T13237: admitted exclusive runs (a full-build holds the machine-wide slot).
  let exclusiveRunning = 0;
  // T13367: admitted tiny runs, for the tiny lane past a blocked head.
  let tinyRunning = 0;
  // T13587: up to TINY_LANE_SLOTS tiny runs sit in a reserve outside the
  // pressure share. Their bytes are not `used`, so a holder that fills a
  // halved budget exactly cannot starve a formatter.
  let reserved = 0;
  let reservedBytes = 0;
  const reserveTakes = (e: LedgerEntry, cost: number): boolean =>
    isTiny(e) &&
    e.exclusive !== true &&
    reserved < TINY_LANE_SLOTS &&
    used + reservedBytes + cost <= ctx.capacityBytes;
  // T13967: holders admitted before memory pressure narrowed the light share
  // can hold the whole capacity, more than the narrowed budget allows; a
  // two-file formatter must not wait behind them. Only then may a waiting
  // tiny run take the reserve past the capacity (at most TINY_LANE_SLOTS
  // gigabytes), and never beside an exclusive run or into a burst reserve. At a full share the
  // capacity bounds the reserve as before (T13367), and the memory gate
  // (`none`) still admits nothing.
  let hasBurstReserve = false;
  const narrowedOverfull = (): boolean =>
    lightBudget < ctx.capacityBytes &&
    used > lightBudget &&
    exclusiveRunning === 0 &&
    !hasBurstReserve;
  const reservedIds = new Set<string>();
  for (const e of entries) {
    if (e.state === 'admitted') {
      const cost = admissionCostBytes(e, ctx.capacityBytes);
      if (cost < Math.min(e.footprintBytes, ctx.capacityBytes)) hasBurstReserve = true;
      if (isTiny(e)) tinyRunning++;
      // A reserve run still counts as running: the oldest-starts-when-idle rule
      // must not put a capacity-sized run beside it.
      running++;
      if (reserveTakes(e, cost)) {
        reserved++;
        reservedBytes += cost;
        reservedIds.add(e.id);
        continue;
      }
      used += cost;
      if (isHeavy(e)) heavyRunning++;
      if (e.exclusive === true) exclusiveRunning++;
    }
  }
  // T13452: what a nested entry's admitted ancestors hold. The ancestors wait
  // on the nested run, so it is never held back by them: the budget, the `one`
  // and exclusive rules and the idle rule all leave them out.
  const byId = new Map(entries.map((e) => [e.id, e]));
  const ancestorsHeld = (w: LedgerEntry): Held => {
    const held = { used: 0, reserved: 0, running: 0, heavy: 0, exclusive: 0 };
    const seen = new Set<string>();
    let a = w.parentId === undefined ? undefined : byId.get(w.parentId);
    while (a !== undefined && a.state === 'admitted' && !seen.has(a.id)) {
      seen.add(a.id);
      const cost = admissionCostBytes(a, ctx.capacityBytes);
      held.running++;
      if (reservedIds.has(a.id)) {
        held.reserved += cost;
      } else {
        held.used += cost;
        if (isHeavy(a)) held.heavy++;
        if (a.exclusive === true) held.exclusive++;
      }
      a = a.parentId === undefined ? undefined : byId.get(a.parentId);
    }
    return held;
  };
  /** Whether `cost` more fits `budget`, and the capacity beside the tiny reserve. */
  const within = (budget: number, cost: number, h: Held = NOTHING_HELD): boolean =>
    used - h.used + cost <= budget &&
    used - h.used + reservedBytes - h.reserved + cost <= ctx.capacityBytes;
  const fits = (w: LedgerEntry, cost: number, h: Held = NOTHING_HELD): boolean => {
    if (w.exclusive === true && exclusiveRunning - h.exclusive > 0) return false;
    if (!isHeavy(w)) return lightShare !== 'none' && within(lightBudget, cost, h);
    if (ctx.share === 'none') return false;
    if (ctx.share === 'one' && heavyRunning - h.heavy > 0) return false;
    return within(heavyBudget, cost, h);
  };
  /** Admissible now: it fits, or nothing but its own ancestors runs. */
  const startable = (w: LedgerEntry, cost: number, h: Held): boolean =>
    fits(w, cost, h) ||
    (running - h.running === 0 && (isHeavy(w) ? ctx.share : lightShare) !== 'none');
  const waiting = entries.filter((e) => e.state === 'waiting').sort(queueOrder(ctx.nowMs));
  // T13591: the reserve is bounded like the tiny lane (T13389). While the
  // oldest non-tiny run waits, it stays open only for TINY_LANE_WINDOWS
  // reservation windows, and never for a run charged the whole capacity: its
  // bytes would keep that run out, and steady tiny arrivals would starve it.
  // By enqueue time, not queue order: an urgent arrival never resets it (T13971).
  const byAge = [...waiting].sort((a, b) => a.enqueuedAtMs - b.enqueuedAtMs);
  const oldestHead = byAge.find((w) => !isTiny(w));
  // The FIFO head: only it, or a routine waiter, may take the reservation. A
  // young urgent run that does not fit never removes the reservation an older
  // routine head has earned (T13971).
  const fifoHeadId = byAge[0]?.id;
  const reserveOpen =
    oldestHead === undefined ||
    (admissionCostBytes(oldestHead, ctx.capacityBytes) < ctx.capacityBytes &&
      ctx.nowMs - oldestHead.enqueuedAtMs < reservationMs * TINY_LANE_WINDOWS);
  const admit = new Set<string>();
  let blocked = false;
  // Bytes held for a reserved heavy head that only the `one` rule blocks: light
  // runs may still pass it, but only within what is left after its share.
  let reservedForHead: number | null = null;
  // Remaining space beside a byte-blocked head for single-worker backfill.
  let backfillBytes: number | null = null;
  let tinyOnly = false;
  /** Admit `w` (every admission goes through here, so the counters stay true). */
  const take = (w: LedgerEntry, cost: number): void => {
    admit.add(w.id);
    used += cost;
    running++;
    if (isHeavy(w)) heavyRunning++;
    if (w.exclusive === true) exclusiveRunning++;
    if (isTiny(w)) tinyRunning++;
  };
  // T13452: a run nested in an admitted run goes first, past any blocked head:
  // its parent cannot finish (and free its share) until it has run.
  for (const w of waiting) {
    const held = ancestorsHeld(w);
    if (held.running === 0) continue;
    const cost = admissionCostBytes(w, ctx.capacityBytes);
    if (startable(w, cost, held)) take(w, cost);
  }
  for (const w of waiting) {
    if (admit.has(w.id)) continue;
    const cost = admissionCostBytes(w, ctx.capacityBytes);
    // T13587: the tiny reserve admits a tiny run wherever it waits; the memory
    // gate (`none`) still admits nothing.
    if (
      reserveOpen &&
      (backfillBytes === null || cost <= backfillBytes) &&
      lightShare !== 'none' &&
      (reserveTakes(w, cost) ||
        (isTiny(w) && w.exclusive !== true && reserved < TINY_LANE_SLOTS && narrowedOverfull()))
    ) {
      admit.add(w.id);
      reserved++;
      reservedBytes += cost;
      if (backfillBytes !== null) backfillBytes -= cost;
      tinyRunning++;
      running++;
      continue;
    }
    if (backfillBytes !== null) {
      if (
        w.exclusive !== true &&
        !isHeavy(w) &&
        cost <= backfillBytes &&
        (isTiny(w) ? tinyRunning < TINY_LANE_SLOTS : !tinyOnly) &&
        fits(w, cost)
      ) {
        take(w, cost);
        backfillBytes -= cost;
      }
      continue;
    }
    if (reservedForHead !== null) {
      // Only light runs pass a reserved head, within what its share leaves —
      // and never a second exclusive run (T13237, #1899 review HIGH: a full
      // build is "light" at exactly HEAVY_FOOTPRINT_BYTES on a 16 GiB host).
      if (
        !isHeavy(w) &&
        !(w.exclusive === true && exclusiveRunning > 0) &&
        lightShare !== 'none' &&
        within(lightBudget, cost + reservedForHead)
      ) {
        take(w, cost);
      }
      continue;
    }
    // With nothing running, the oldest waiting run always starts (it is
    // charged at most the capacity), so pressure narrows but never stops work;
    // only the memory gate (`none`) stops it.
    if (startable(w, cost, NOTHING_HELD)) {
      take(w, cost);
      continue;
    }
    if (!blocked && (w.priority !== 'urgent' || w.id === fifoHeadId)) {
      blocked = true;
      if (ctx.nowMs - w.enqueuedAtMs >= reservationMs) {
        // A head blocked only by CPU saturation (`one`) would starve light runs that cannot
        // delay it, so its bytes are reserved and light runs keep backfilling
        // around them (T13132, #1865 review MED-1).
        const cpuOnly =
          isHeavy(w) && ctx.share === 'one' && heavyRunning > 0 && within(heavyBudget, cost);
        // Likewise a head blocked only because another exclusive run holds
        // the slot (T13237): reserve its bytes, let light runs pass around it.
        const exclusiveOnly =
          w.exclusive === true &&
          exclusiveRunning > 0 &&
          within(isHeavy(w) ? heavyBudget : lightBudget, cost);
        if (!cpuOnly && !exclusiveOnly) {
          // T13367, #2005 review HIGH (T13389): the tiny lane may pass a
          // byte-blocked head only for a bounded window, and never a head that
          // needs the whole budget (it starts only once nothing runs). Then
          // the lane closes, running work drains and the head starts: steady
          // small arrivals cannot starve it.
          const ageMs = ctx.nowMs - w.enqueuedAtMs;
          if (cost >= lightBudget || ageMs >= reservationMs * TINY_LANE_WINDOWS) break;
          const headBudget = isHeavy(w) ? heavyBudget : lightBudget;
          // Only holders already running when the head queued are assumed to drain.
          const backfilled = entries.reduce(
            (sum, e) =>
              admit.has(e.id) ||
              (e.state === 'admitted' && (e.admittedAtMs ?? e.enqueuedAtMs) > w.enqueuedAtMs)
                ? sum + admissionCostBytes(e, ctx.capacityBytes)
                : sum,
            0,
          );
          backfillBytes = headBudget - cost - backfilled;
          tinyOnly = ageMs >= 2 * reservationMs;
          continue;
        }
        reservedForHead = cost;
      }
    }
  }
  return entries.map((e) =>
    admit.has(e.id)
      ? { ...e, state: 'admitted', admittedAtMs: ctx.nowMs, heartbeatAtMs: ctx.nowMs }
      : e,
  );
}

/**
 * At most this many tiny runs ({@link LIGHT_FOOTPRINT_BYTES} or less) may pass
 * a queue head that has been reserved (T13367). A two-file formatter run then
 * never waits minutes behind a blocked heavy build, and the head is delayed by
 * at most this many gigabytes of short runs.
 */
export const TINY_LANE_SLOTS = 3;

/**
 * The tiny lane stays open until the blocked head has waited this many
 * reservation windows ({@link LEDGER_RESERVATION_MS} each; 6 minutes), then
 * closes so the head cannot be starved (T13389).
 */
export const TINY_LANE_WINDOWS = 3;

/** Shrinking a reservation never qualifies a heavy run for the tiny reserve. */
function isTiny(e: LedgerEntry): boolean {
  return Math.max(e.footprintBytes, e.chargedBytes ?? 0) <= LIGHT_FOOTPRINT_BYTES;
}

/** A smaller memory reservation does not reduce a run's worker count. */
function isHeavy(e: LedgerEntry): boolean {
  return Math.max(e.footprintBytes, e.chargedBytes ?? 0) > HEAVY_FOOTPRINT_BYTES;
}

// ---------------------------------------------------------------------------
// Re-entrancy
// ---------------------------------------------------------------------------

/**
 * Split a {@link ADMISSION_ENV} value into its id and nonce, or `null`.
 *
 * @param value - the env value.
 */
export function parseAdmissionToken(
  value: string | undefined,
): { id: string; nonce: string } | null {
  if (!value) return null;
  const at = value.lastIndexOf('.');
  if (at <= 0 || at === value.length - 1) return null;
  return { id: value.slice(0, at), nonce: value.slice(at + 1) };
}

/** The process facts the re-entrancy check needs (tests inject them). */
export interface ProcessFacts {
  /** Ancestors of a pid, nearest first, or `null` when `ps` fails. */
  readonly ancestorsOf: (pid: number) => readonly number[] | null;
  /** Process group of a pid, or `null`. */
  readonly groupOf: (pid: number) => number | null;
  /** Start time of a pid (the ledger's format), or `null`. */
  readonly startedAt: (pid: number) => string | null;
}

const systemProcessFacts: ProcessFacts = {
  ancestorsOf: processAncestors,
  groupOf: processGroupOf,
  startedAt: (pid) => systemPidProbe.startedAt(pid),
};

/**
 * The admitted entry whose process tree `pid` belongs to, or `null`.
 *
 * Proof is ancestry: the holder is an ancestor of `pid`, with its recorded
 * start time matching. A holder recorded without a start time (`ps` failed)
 * proves nothing by ancestry alone, since its pid may have been recycled into
 * an ancestor: it also needs the token to name it (T13188). The token in `env`
 * only narrows which entry is checked
 * first; a missing or foreign token falls back to checking every admitted
 * entry by ancestry, so a wrapper that scrubs the environment cannot deadlock
 * a nested run — except under a holder recorded without a start time, which
 * needs the token: such a nested run waits for its own parent until it times
 * out or the entry is reaped as unidentifiable ({@link LEDGER_ORPHAN_MS}). A
 * rare case (`ps` failed at admission), and safer than letting a recycled pid
 * ride a dead grant.
 *
 * Group membership (`pid` runs in a tool process group the holder started,
 * which covers a tool that outlived a killed holder) is accepted only for the
 * entry the token names on this host: a process group id carries no start
 * time, so a recycled group id alone proves nothing.
 *
 * @param entries - the ledger.
 * @param pid - the requesting process.
 * @param env - its environment.
 * @param facts - process probes (tests inject them).
 */
export function enclosingGrant(
  entries: readonly LedgerEntry[],
  pid: number,
  env: NodeJS.ProcessEnv,
  facts: ProcessFacts = systemProcessFacts,
): LedgerEntry | null {
  const host = hostname();
  // No host filter for ancestry: an ancestor is local by definition, and a
  // laptop's hostname follows the network (LOW-4 of the #1829 review).
  const admitted = entries.filter((e) => e.state === 'admitted' && e.pid !== pid);
  if (admitted.length === 0) return null;
  const token = parseAdmissionToken(env[ADMISSION_ENV]);
  const hinted = token ? admitted.filter((e) => e.id === token.id && e.nonce === token.nonce) : [];
  const ancestors = facts.ancestorsOf(pid);
  // T13452: unhinted candidates nearest ancestor first, so a scrubbed token
  // finds the enclosing run, not an older one further up the tree.
  const depth = (e: LedgerEntry): number => {
    const at = ancestors?.indexOf(e.pid) ?? -1;
    return at < 0 ? Number.POSITIVE_INFINITY : at;
  };
  const unhinted = admitted.filter((e) => !hinted.includes(e));
  const ordered = [...hinted, ...unhinted.sort((a, b) => depth(a) - depth(b))];
  let group: number | null | undefined;
  for (const e of ordered) {
    group ??= facts.groupOf(pid);
    const byAncestry =
      ancestors?.includes(e.pid) === true &&
      (e.startedAt === null ? hinted.includes(e) : facts.startedAt(e.pid) === e.startedAt);
    const byGroup =
      e.host === host &&
      hinted.includes(e) &&
      group !== null &&
      isProbeableId(group) &&
      e.toolGroups.includes(group);
    if (!byAncestry && !byGroup) continue;
    // A known start time that differs means a recycled pid: never this holder.
    if (ancestors?.includes(e.pid) === true && e.startedAt !== null && !byAncestry) continue;
    return e;
  }
  return null;
}

/** The {@link ADMISSION_ENV} value of an entry. */
export function admissionToken(entry: Pick<LedgerEntry, 'id' | 'nonce'>): string {
  return `${entry.id}.${entry.nonce}`;
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

function gib(bytes: number): string {
  return `${(bytes / GIB).toFixed(bytes < 10 * GIB ? 1 : 0)} GiB`;
}

function age(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

/**
 * ` [scope=full, task T1043]` for an entry that says what it covers, else ''.
 *
 * @param e - a ledger entry.
 */
export function describeScope(e: Pick<LedgerEntry, 'scope' | 'task'>): string {
  const parts = [
    ...(e.scope !== undefined ? [`scope=${e.scope}`] : []),
    ...(e.task !== undefined ? [`task ${e.task}`] : []),
  ];
  return parts.length > 0 ? ` [${parts.join(', ')}]` : '';
}

/**
 * One line per admitted run: label, scope and task, pid and host, command,
 * directory, charge and age, then its heartbeat age, child, tool groups and
 * liveness verdict with the reason (T14066), so a waiter can tell a stale
 * holder from a real one.
 *
 * @param entries - the ledger.
 * @param nowMs - the clock.
 * @param probe - pid probe for the verdict (tests inject one).
 */
export function describeHolders(
  entries: readonly LedgerEntry[],
  nowMs: number,
  probe: PidProbe = systemPidProbe,
): string[] {
  return entries
    .filter((e) => e.state === 'admitted')
    .map((e) => {
      const verdict = entryVerdict(e, nowMs, probe);
      const child = e.child !== undefined ? `, child ${e.child.pid}` : '';
      const groups = e.toolGroups.length > 0 ? `, groups ${e.toolGroups.join(',')}` : '';
      return (
        `${e.label}${describeScope(e)} pid ${e.pid} on ${e.host} (${e.command})${e.cwd ? ` in ${e.cwd}` : ''}, ` +
        `${describeHolderCharge(e)}, for ${age(nowMs - (e.admittedAtMs ?? e.enqueuedAtMs))}; ` +
        `heartbeat ${age(nowMs - e.heartbeatAtMs)} ago${child}${groups}, ${verdict.state} (${verdict.reason})`
      );
    });
}

/** What a ledger entry is charged, for status (T14116, T14281). */
export interface EntryCharge {
  /** Current reservation, including live adjustments. */
  readonly chargedBytes: number;
  /** Its class plan (`planBytes`, else `footprintBytes`). */
  readonly plannedBytes: number;
  /** The largest tree memory measurement while admitted, or `null` before any. */
  readonly measuredPeakBytes: number | null;
}

/**
 * An entry's current charge, its plan and its measured peak (T14116).
 * Even a peak above the initial plan must count against the budget.
 *
 * @param e - a ledger entry.
 */
export function entryCharge(e: LedgerEntry): EntryCharge {
  const asked = Math.max(0, e.footprintBytes);
  const plannedBytes = Math.max(asked, e.planBytes ?? asked);
  // Only trust a reduction backed by a real measurement of a running tree.
  const peak =
    e.state === 'admitted' && Number.isFinite(e.measuredPeakBytes) ? (e.measuredPeakBytes ?? 0) : 0;
  const floor = peak > 0 ? Math.min(asked, measuredFootprint(peak)) : asked;
  return {
    chargedBytes: Math.max(peak, Math.min(Math.max(floor, e.chargedBytes ?? asked), plannedBytes)),
    plannedBytes,
    measuredPeakBytes: e.measuredPeakBytes ?? null,
  };
}

/** Read-only queue snapshot for `cleo run status`. Only ledger waiters have a position. */
export function runStatus() {
  const entries = readLedger();
  const jobs = listRunJobs();
  const capacityBytes = admissionCapacityBytes();
  const waiting = entries.filter((e) => e.state === 'waiting').sort(queueOrder(Date.now()));
  const positions = new Map(waiting.map((e, i) => [e.id, i + 1]));
  const runners = new Map(jobs.map((job) => [job.pid, job]));
  const rows = runAdmissionEntries(entries, jobs).map((e) => {
    const charge = entryCharge(e);
    const reservedBytes = e.state === 'admitted' ? Math.min(capacityBytes, charge.chargedBytes) : 0;
    const measuredRssBytes = runners.get(e.pid)?.measuredRssBytes ?? null;
    runners.delete(e.pid);
    return {
      id: e.id,
      pid: e.pid,
      label: e.label,
      state: e.state,
      queuePosition: positions.get(e.id) ?? null,
      plannedBytes: charge.plannedBytes,
      requestedBytes: e.footprintBytes,
      reservedBytes,
      burstReserveBytes:
        e.state === 'admitted' ? admissionCostBytes(e, capacityBytes) - reservedBytes : 0,
      measuredRssBytes,
      measuredPeakBytes: charge.measuredPeakBytes,
    };
  });
  // Nested runs sharing a grant and governor-only jobs hold no ledger bytes.
  for (const job of runners.values()) {
    rows.push({
      id: job.id,
      pid: job.pid,
      label: `run:${job.class}`,
      state: 'admitted',
      queuePosition: null,
      plannedBytes: 0,
      requestedBytes: 0,
      reservedBytes: 0,
      burstReserveBytes: 0,
      measuredRssBytes: job.measuredRssBytes ?? null,
      measuredPeakBytes: null,
    });
  }
  return { capacityBytes, jobs: rows };
}

/**
 * A holder's charge for status: the plan and its reason, and once the run is
 * measured, the current charge, the plan and the measured peak (T14116).
 */
function describeHolderCharge(e: LedgerEntry): string {
  const reason = e.footprintReason ? ` (${e.footprintReason})` : '';
  const c = entryCharge(e);
  if (c.measuredPeakBytes === null && c.chargedBytes === c.plannedBytes) {
    return `${gib(c.plannedBytes)}${reason}`;
  }
  const peak = c.measuredPeakBytes === null ? '' : `; measured peak ${gib(c.measuredPeakBytes)}`;
  return `charged ${gib(c.chargedBytes)} (planned ${gib(c.plannedBytes)}${reason}${peak})`;
}

/** Commands too generic to name a lock-taking wrapper. */
const GENERIC_PROGRAMS = new Set([
  'node',
  'cleo',
  'ct',
  'sh',
  'bash',
  'zsh',
  'env',
  'nice',
  'nohup',
  'time',
  'npm',
  'pnpm',
  'npx',
  'yarn',
  'bun',
  'vitest',
  'tsc',
  'login',
  'tmux',
  'claude',
]);

/** The program a command line runs: the first argument that is not an interpreter or a flag. */
function programOf(command: string): string | null {
  for (const token of command.trim().split(/\s+/)) {
    if (token.startsWith('-') || token.includes('=')) continue;
    const base = token.split('/').pop() ?? token;
    if (/^(node|bash|dash|sh|zsh|env|nice|nohup|time|python3?)$/.test(base)) continue;
    return base;
  }
  return null;
}

/** `ps -A -o pid=,ppid=,command=`, or `null` when `ps` fails. */
function processTable(): Map<number, { ppid: number; command: string }> | null {
  let out: string;
  try {
    out = execFileSync(
      '/bin/ps',
      ['-A', '-o', 'pid=,ppid=,command='],
      boundedExecOptions({
        encoding: 'utf-8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, LC_ALL: 'C' },
      }),
    );
  } catch {
    return null;
  }
  const table = new Map<number, { ppid: number; command: string }>();
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m?.[1] && m[2]) table.set(Number(m[1]), { ppid: Number(m[2]), command: m[3] ?? '' });
  }
  return table;
}

/**
 * A suspected wait cycle through a lock outside CLEO: a holder's process tree
 * and this waiter's ancestry run the same (non-generic) program, such as a
 * wrapper script that takes its own lock. `null` when nothing points to one.
 *
 * @param pid - the waiting process.
 * @param holders - admitted entries.
 * @param table - the process table (`pid → {ppid, command}`).
 */
export function suspectCycle(
  pid: number,
  holders: readonly LedgerEntry[],
  table: ReadonlyMap<number, { ppid: number; command: string }>,
): string | null {
  const ours = new Map<string, number>();
  for (let at = table.get(pid)?.ppid, n = 0; at !== undefined && at > 1 && n < 64; n++) {
    const row = table.get(at);
    if (!row) break;
    const prog = programOf(row.command);
    if (prog && !GENERIC_PROGRAMS.has(prog) && !ours.has(prog)) ours.set(prog, at);
    at = row.ppid;
  }
  if (ours.size === 0) return null;
  const children = new Map<number, number[]>();
  for (const [child, row] of table) {
    const list = children.get(row.ppid) ?? [];
    list.push(child);
    children.set(row.ppid, list);
  }
  for (const h of holders) {
    const stack = [...(children.get(h.pid) ?? [])];
    const seen = new Set<number>();
    while (stack.length > 0) {
      const at = stack.pop() as number;
      if (seen.has(at) || seen.size > 4096) continue;
      seen.add(at);
      const prog = programOf(table.get(at)?.command ?? '');
      const mine = prog ? ours.get(prog) : undefined;
      if (prog && mine !== undefined) {
        return (
          `suspected wait cycle: holder pid ${h.pid} (${h.label}) runs ${prog} (pid ${at}), and this ` +
          `waiter runs under ${prog} (pid ${mine}). If ${prog} takes a lock of its own, neither can ` +
          `proceed: run heavy work under one of them, not both.`
        );
      }
      stack.push(...(children.get(at) ?? []));
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Admission
// ---------------------------------------------------------------------------

/** What a request asks for. */
export interface AdmissionRequest {
  /** What is running: `tool:test`, `run:test-run`, `probe:vitest-projects`. */
  readonly label: string;
  /** Bytes it needs (see {@link footprintForTool}, {@link footprintForClass}). */
  readonly footprintBytes: number;
  /** The command line, redacted. @defaultValue this process's argv */
  readonly command?: string;
  /** Working directory. @defaultValue process.cwd() */
  readonly cwd?: string | null;
  /** How much of the project it covers, for status (T13132). */
  readonly scope?: AdmissionScope;
  /** The CLEO task it is evidence for, for status (T13132). */
  readonly task?: string;
  /** Why it is charged `footprintBytes`, for status (T13367). */
  readonly footprintReason?: string;
  /** The class plan, when a measured peak lowered `footprintBytes` below it (T14281). */
  readonly planBytes?: number;
  /** Take the machine-wide exclusive slot (T13237: a `full-build`). */
  readonly exclusive?: boolean;
  /** Queue ahead of routine waiters, within the budget (T13921). */
  readonly urgent?: boolean;
  /** Never paused once running: at backoff it starts only by the idle rule (T14098). */
  readonly neverPause?: boolean;
  /** Bounded `--class light` run (T15243, D11296 Q9 Option C). */
  readonly boundedLight?: boolean;
}

/** How to wait, and where to report. */
export interface AdmitOptions {
  /** Wait in the queue (`true`) or return a deferral at once. */
  readonly wait: boolean;
  /** Give up after this long; zero attempts one pass without queueing. @defaultValue 60 min */
  readonly timeoutMs?: number;
  /** Re-read cadence while waiting. @defaultValue 250 ms */
  readonly pollMs?: number;
  /**
   * One pressure sample; a throw counts as no signal. A sampler given here is
   * always called: it bypasses the verdict another process wrote to the
   * ledger in the last 2 s, which the default reuses.
   * @defaultValue a ResourceMonitor sample (in the test sandbox, `CLEO_RESOURCE_SAMPLE_FILE`'s fixture)
   */
  readonly sample?: () => Promise<ResourceSample>;
  /** The machine budget in bytes. @defaultValue {@link admissionCapacityBytes} */
  readonly capacityBytes?: number;
  /** The requester's environment (for {@link ADMISSION_ENV}). @defaultValue process.env */
  readonly env?: NodeJS.ProcessEnv;
  /** Told while the memory gate holds the run back, and when it admits. */
  readonly memoryPressure?: MemoryGateReporter;
  /** Where the holder report goes while waiting. */
  readonly notice?: (line: string) => void;
  /**
   * The host's largest memory users, probed when the memory gate refuses
   * (T13914). @defaultValue {@link topMemoryConsumers}
   */
  readonly topMemory?: () => readonly MemoryConsumer[] | null;
  /** Override warm-up duration before shrinking a running reservation, in ms (tests, T15853). */
  readonly shrinkWarmupMs?: number;
  /**
   * Working directories of the memory users named, to give each its project
   * (T14206). @defaultValue {@link processCwds} for the default probe; none for
   * an injected {@link topMemory}, whose pids are not real processes
   */
  readonly cwdOf?: CwdLookup;
  /** The ledger directory. @defaultValue {@link admissionDir} */
  readonly dir?: string;
  /** Process probes for re-entrancy (tests). */
  readonly facts?: ProcessFacts;
  /** Pid probe for liveness (tests). */
  readonly probe?: PidProbe;
  /**
   * Process-table reader for wait-cycle detection in holder reports (tests, T15301).
   * @defaultValue reads the host process table via `ps`
   */
  readonly processTable?: () => ReadonlyMap<number, { ppid: number; command: string }> | null;
  /** The requesting pid (tests). @defaultValue process.pid */
  readonly pid?: number;
  /** Clock (tests). @defaultValue Date.now */
  readonly now?: () => number;
  /** Wait (tests). @defaultValue setTimeout */
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * Called on entering the wait and every {@link AdmitOptions.keepAliveMs}
   * while queued: callers renew the invoking session's claim leases so a long
   * wait does not let them expire (T13492). Failures are ignored.
   */
  readonly keepAlive?: () => Promise<unknown>;
  /**
   * Stop waiting: an aborted signal leaves the queue as a timeout does (T13681).
   * The caller decides what a grant raced in at that moment means.
   */
  readonly signal?: AbortSignal;
  /** Interval for {@link AdmitOptions.keepAlive}. @defaultValue 5 minutes */
  readonly keepAliveMs?: number;
  /**
   * Called before each pass probes the holders (T14066): `cleo run` stops a
   * dead runner's orphaned children here, so a waiter is not held for up to
   * {@link LEDGER_ORPHAN_MS} by a child nobody waits for. A throw is ignored.
   */
  readonly onPass?: () => void;
  /**
   * How long a waiter is held above the refuse line, with CLEO holding
   * nothing, before it gets the external-pressure verdict (T14282).
   * @defaultValue {@link EXTERNAL_PRESSURE_AFTER_MS}
   */
  readonly externalPressureAfterMs?: number;
}

/** An admission: the share is held until `release`. */
export interface AdmissionGrant {
  /** The ledger entry, or `null` for a pass-through (nested, off, ungoverned). */
  readonly id: string | null;
  /** The {@link ADMISSION_ENV} value to export to children; `''` when there is none. */
  readonly token: string;
  /** `true` when it rides an enclosing grant. */
  readonly nested: boolean;
  /** Set when the ledger could not be written here: the run proceeds ungoverned. */
  readonly ungoverned: { readonly code: string; readonly path: string | null } | null;
  /** How long it waited. */
  readonly waitedMs: number;
  /** Bytes charged. */
  readonly footprintBytes: number;
  /** `idle` when the idle rule admitted it (T14088, T14098). */
  readonly admittedBy?: 'idle' | 'latch';
  /**
   * Report tree memory to adjust the reservation against the running peak.
   * Supply elapsed running time only for a complete physical footprint.
   * RSS alone can raise the reservation but cannot lower it.
   * Absent or a no-op on a pass-through grant.
   */
  observeRss?(rssBytes: number, footprintRunMs?: number): void;
  /**
   * Drain queued updates and give the share back within the cleanup bound.
   * On timeout the retry, or the reaper after process exit, owns retirement.
   * Concurrent calls await the same cleanup. Idempotent.
   */
  release(): Promise<void>;
  /**
   * Record the process the holder spawned, called right after the spawn
   * (T13046): the share stays charged while that child runs, even when the
   * holder dies without releasing. Absent or a no-op on a pass-through grant.
   */
  recordChild?(child: LedgerChild): void;
}

/** A refusal: nothing was started. */
export interface AdmissionRefusal {
  /** Why, with the numbers. */
  readonly reason: string;
  /** Back-off hint. */
  readonly retryAfterMs: number;
  /** The memory gate's readings when it was the reason. */
  readonly memoryPressure: MemoryPressureReading | null;
  /** Waiting runs ahead of this one. */
  readonly ahead: number;
  /** One line per admitted run. */
  readonly holders: readonly string[];
  /**
   * Set when a waiter gave up because the pressure is another program's: the
   * memory gate refused above its refuse line while CLEO held nothing, for
   * {@link AdmitOptions.externalPressureAfterMs} (T14282).
   */
  readonly externalPressure?: ExternalPressureDetails;
}

/** {@link admit}'s result. */
export type AdmissionOutcome =
  | { readonly admitted: true; readonly grant: AdmissionGrant }
  | { readonly admitted: false; readonly refusal: AdmissionRefusal };

/** Filesystem errors meaning the ledger cannot be kept here. */
const STATE_IO_CODES = new Set([
  'EACCES',
  'EPERM',
  'EROFS',
  'ENOSPC',
  'EDQUOT',
  'ENOTDIR',
  'ELOOP',
  // A ledger written by a newer CLEO: never rewritten, so admission runs ungoverned.
  'E_LEDGER_VERSION',
]);

/** Why admission state cannot be written: the errno code and the path, when known. */
export interface AdmissionIoError {
  readonly code: string;
  readonly path: string | null;
}

/**
 * The code and path of an error that means "admission state cannot be kept
 * here" (a sandbox that blocks writes to the CLEO home, a read-only or full
 * disk, a broken CLEO home), or `null` for any other error, which is a bug and
 * must not be hidden.
 *
 * @param err - a caught error.
 */
export function admissionIoError(err: unknown): AdmissionIoError | null {
  const e = err as NodeJS.ErrnoException | null;
  if (!e || typeof e !== 'object' || typeof e.code !== 'string') return null;
  if (!STATE_IO_CODES.has(e.code)) return null;
  return { code: e.code, path: typeof e.path === 'string' ? e.path : null };
}

/**
 * Why a run is ungoverned, in words: `admission state is not writable (EACCES
 * /path)`, or, for a ledger a newer CLEO wrote, that this CLEO will not
 * rewrite it. Callers append what they do about it.
 *
 * @param io - from {@link admissionIoError} or a grant's `ungoverned`.
 */
export function describeAdmissionIoError(io: AdmissionIoError): string {
  const at = io.path ? ` ${io.path}` : '';
  return io.code === 'E_LEDGER_VERSION'
    ? `the admission ledger${at} was written by a newer CLEO, which this one never rewrites (upgrade CLEO to share the machine budget)`
    : `admission state is not writable (${io.code}${at})`;
}

function passThrough(
  token: string,
  nested: boolean,
  ungoverned: AdmissionGrant['ungoverned'],
): AdmissionGrant {
  return {
    id: null,
    token,
    nested,
    ungoverned,
    waitedMs: 0,
    footprintBytes: 0,
    release: async () => {},
  };
}

function newId(pid: number, nowMs: number): string {
  return `${pid}-${nowMs}-${randomBytes(3).toString('hex')}`;
}

/** A pressure verdict, and the record to write back when it was freshly sampled. */
interface ShareVerdict {
  readonly share: BudgetShare;
  readonly lightShare: BudgetShare;
  readonly reading: MemoryPressureReading | null;
  readonly sampled: CachedPressure | null;
}

/**
 * Sample pressure and ask the memory gate, outside the critical section. A
 * verdict another process wrote to the ledger less than
 * {@link PRESSURE_REUSE_MS} ago is reused instead, unless `opts.sample` is
 * given, so a crowd of waiters costs one sample per interval, not one each.
 */
async function sampleShare(
  opts: AdmitOptions,
  cached: CachedPressure | null,
  nowMs: number,
  probeFor: readonly LedgerEntry[] | null = null,
): Promise<ShareVerdict> {
  if (!opts.sample) {
    if (cached !== null && isFresh(cached, nowMs)) {
      return {
        share: cached.share,
        lightShare: cached.lightShare ?? cached.share,
        reading: cached.reading,
        sampled: null,
      };
    }
  }
  let sample: ResourceSample | null;
  try {
    sample = await (opts.sample ?? (() => new ResourceMonitor().sample()))();
  } catch {
    sample = null;
  }
  if (sample === null) return { share: 'full', lightShare: 'full', reading: null, sampled: null };
  const gate = checkMemoryGate(sample, opts.now ? { now: opts.now } : {});
  const share = budgetShare(sample, gate.refuse);
  const lightShare = lightBudgetShare(sample, gate.refuse);
  const reading =
    gate.refuse && gate.reading !== null
      ? withTopConsumers(gate.reading, cached, nowMs, opts, probeFor)
      : null;
  const backoff = classifyPressure(sample).state === 'backoff';
  return {
    share,
    lightShare,
    reading,
    sampled: {
      share,
      lightShare,
      reading,
      sampledAtMs: nowMs,
      backoff,
      memAvailableBytes: sample.darwinMemory?.reclaimableBytes ?? sample.memAvailableBytes,
      critical: isCriticalMemory(sample),
      criticalForLight: isCriticalMemoryForLight(sample),
    },
  };
}

/**
 * A refusing reading with the host's largest memory users (T13914, T15243),
 * reusing the last probe for {@link TOP_MEMORY_REUSE_MS} (a failed one for
 * {@link TOP_MEMORY_FAILED_REUSE_MS}) so a long refusal costs one probe per
 * window, not one per pass. Multi-process apps (e.g. multiple Roblox Studio
 * windows) are aggregated after filtering out CLEO's own processes. Only a
 * waiting admission probes (`probe`); release, reap and remove carry the last
 * list forward and never run the probe (T13964).
 */
function withTopConsumers(
  reading: MemoryPressureReading,
  cached: CachedPressure | null,
  nowMs: number,
  opts: AdmitOptions,
  cleoEntries: readonly LedgerEntry[] | null,
): MemoryPressureReading {
  const last = cached?.reading?.topConsumers;
  if (last !== undefined) {
    // A failure is reused for a shorter window, never every pass: a probe that
    // hangs until its timeout must not block each waiter's event loop.
    const window = last.failed === true ? TOP_MEMORY_FAILED_REUSE_MS : TOP_MEMORY_REUSE_MS;
    const age = nowMs - last.sampledAtMs;
    if (age >= 0 && age < window) return { ...reading, topConsumers: last };
  }
  if (cleoEntries === null) {
    return last !== undefined ? { ...reading, topConsumers: last } : reading;
  }
  // Ask for enough raw rows so multi-process apps aggregate accurately after
  // leaving out CLEO's own runs (T13965, T15243).
  const probed = (opts.topMemory ?? (() => topMemoryConsumers(TOP_MEMORY_COUNT * 10)))();
  const outside = probed === null ? null : outsideCleo(probed, cleoEntries, opts);
  const cwdOf = opts.cwdOf ?? (opts.topMemory === undefined ? processCwds : undefined);
  const named =
    outside === null
      ? null
      : cwdOf === undefined
        ? outside
        : withProjects(outside.slice(0, TOP_MEMORY_COUNT * 5), cwdOf);
  const processes = named === null ? null : aggregateMemoryConsumers(named, TOP_MEMORY_COUNT);
  return {
    ...reading,
    topConsumers:
      processes === null
        ? { sampledAtMs: nowMs, processes: [], failed: true }
        : { sampledAtMs: nowMs, processes },
  };
}

/**
 * The memory users outside CLEO's own runs (T13965): a ledger entry's pid,
 * a process in one of its tool groups, and this process are CLEO's, so a
 * wait names what else took the memory. Returned un-truncated so callers can
 * aggregate multi-process apps before taking the top {@link TOP_MEMORY_COUNT}
 * (T15243).
 */
function outsideCleo(
  processes: readonly MemoryConsumer[],
  entries: readonly LedgerEntry[],
  opts: AdmitOptions,
): MemoryConsumer[] {
  const pids = new Set([opts.pid ?? process.pid, ...entries.map((e) => e.pid)]);
  const left = processes.filter((p) => !pids.has(p.pid));
  const groups = new Set(entries.flatMap((e) => e.toolGroups));
  if (groups.size === 0) return left;
  // One `ps` for every candidate's group, never one per process (T13965).
  const injected = opts.facts?.groupOf;
  const batch = injected === undefined ? processGroupsOf(left.map((p) => p.pid)) : null;
  const groupOf = (pid: number): number | undefined =>
    batch !== null ? batch.get(pid) : (injected?.(pid) ?? undefined);
  return left.filter((p) => {
    const g = groupOf(p.pid);
    return g === undefined || !groups.has(g);
  });
}

function isFresh(cached: CachedPressure, nowMs: number): boolean {
  const age = nowMs - cached.sampledAtMs;
  return age >= 0 && age < PRESSURE_REUSE_MS;
}

/** What a pass may drop: entries (with the heartbeat probed) and foreign entries (by content). */
interface DeadSet {
  readonly entries: ReadonlyMap<string, number>;
  readonly foreign: ReadonlySet<string>;
}

/** The provably finished entries of a ledger, probed outside the critical section. */
function findDead(doc: LedgerDoc, nowMs: number, probe: PidProbe): DeadSet {
  const entries = new Map<string, number>();
  for (const e of doc.entries) {
    if (entryLiveness(e, nowMs, probe) === 'dead') entries.set(e.id, e.heartbeatAtMs);
  }
  const foreign = new Set<string>();
  for (const f of doc.foreign) {
    if (foreignLiveness(f, nowMs, probe) === 'dead') foreign.add(JSON.stringify(f));
  }
  return { entries, foreign };
}

const NO_DEAD: DeadSet = { entries: new Map(), foreign: new Set() };

/** The budget foreign entries take, counted as running. */
function foreignLoad(
  foreign: readonly ForeignEntry[],
  capacityBytes: number,
): { readonly bytes: number; readonly count: number } {
  let bytes = 0;
  for (const f of foreign) bytes += foreignCharge(f, capacityBytes);
  return { bytes, count: foreign.length };
}

/**
 * Drop the dead (unless they heartbeated since the probe), charge foreign
 * entries, schedule, and keep the freshest pressure verdict.
 */
function reapAndSchedule(
  doc: LedgerDoc,
  dead: DeadSet,
  ctx: Omit<PassContext, 'foreign'>,
  sampled: CachedPressure | null,
): LedgerDoc {
  const live = doc.entries.filter((e) => dead.entries.get(e.id) !== e.heartbeatAtMs);
  const foreign = doc.foreign.filter((f) => !dead.foreign.has(JSON.stringify(f)));
  const cached = sampled ?? doc.pressure;
  const reading = cached?.reading;
  const latchedBelowRefuse = isLatchedBelowRefuse(reading);
  return {
    ...doc,
    entries: schedulePass(live, {
      ...ctx,
      foreign: foreignLoad(foreign, ctx.capacityBytes),
      latchedBelowRefuse,
      reclaimableBytes: reading?.memAvailableBytes ?? cached?.memAvailableBytes ?? null,
      backoff: cached?.backoff === true,
      criticalMemory: cached?.critical === true,
      criticalMemoryForLight: cached?.criticalForLight ?? cached?.critical === true,
    }),
    foreign,
    pressure: sampled ?? doc.pressure,
  };
}

/**
 * Ask the ledger for a share of the machine budget.
 *
 * `CLEO_RESOURCES_MODE=off` admits everything. Re-entrant: inside an admitted
 * run's process tree it returns a pass-through grant at once. Otherwise it joins the FIFO queue; with `wait: false` it
 * leaves again unless admitted on the spot, and with `wait: true` it waits
 * (reporting memory-pressure waits and, after a minute, the holders and any
 * suspected cycle) until admitted or `timeoutMs`. Never throws for admission
 * control. An unwritable ledger, or one written by a newer CLEO, is a
 * pass-through grant with `ungoverned` set (callers say so with
 * {@link describeAdmissionIoError}); any other error propagates.
 *
 * @param req - what is asked for.
 * @param opts - waiting and reporting.
 *
 * @example
 * ```ts
 * const out = await admit({ label: 'tool:test', footprintBytes: footprintForTool('test') }, { wait: true });
 * if (out.admitted) {
 *   try { await run({ env: { [ADMISSION_ENV]: out.grant.token } }); } finally { await out.grant.release(); }
 * }
 * ```
 */
export async function admit(req: AdmissionRequest, opts: AdmitOptions): Promise<AdmissionOutcome> {
  // The governor's off switch turns admission off here too.
  if (process.env.CLEO_RESOURCES_MODE === 'off') {
    return { admitted: true, grant: passThrough('', false, null) };
  }
  try {
    return await admitInner(req, opts);
  } catch (err) {
    const io = admissionIoError(err);
    if (io === null) throw err;
    return { admitted: true, grant: passThrough('', false, io) };
  }
}

async function admitInner(req: AdmissionRequest, opts: AdmitOptions): Promise<AdmissionOutcome> {
  const now = opts.now ?? Date.now;
  const sleep =
    opts.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const dir = opts.dir ?? admissionDir();
  const pid = opts.pid ?? process.pid;
  const env = opts.env ?? process.env;
  const probe = opts.probe ?? systemPidProbe;
  const capacityBytes = opts.capacityBytes ?? admissionCapacityBytes();
  const timeoutMs = opts.timeoutMs ?? 3_600_000;
  const t0 = now();

  // Re-entrant: a request inside an admitted run's tree rides its grant, when
  // that grant is a heavy run's or covers the request. Under a light or
  // single-process grant a bigger run queues for itself (T13452), naming the
  // parent: schedulePass never makes it wait on its own ancestors.
  // T12994: note whether a `ps` probe failed, so a nested run whose first
  // detection could not see its parent re-checks on every queue poll instead
  // of waiting on its own parent until it times out.
  const baseFacts = opts.facts ?? systemProcessFacts;
  let factsFailed = false;
  const facts: ProcessFacts = {
    ancestorsOf: (p) => {
      const a = baseFacts.ancestorsOf(p);
      if (a === null) factsFailed = true;
      return a;
    },
    groupOf: (p) => {
      const g = baseFacts.groupOf(p);
      if (g === null) factsFailed = true;
      return g;
    },
    startedAt: (p) => {
      const at = baseFacts.startedAt(p);
      if (at === null) factsFailed = true;
      return at;
    },
  };
  const rides = (p: LedgerEntry): boolean => {
    const held = entryCharge(p).chargedBytes;
    return held > HEAVY_FOOTPRINT_BYTES || held >= req.footprintBytes;
  };
  const parent = enclosingGrant(readLedger(dir), pid, env, facts);
  if (
    parent !== null &&
    rides(parent) &&
    !opts.signal?.aborted &&
    (!opts.wait || timeoutMs <= 0 || now() - t0 < timeoutMs)
  ) {
    return { admitted: true, grant: passThrough(admissionToken(parent), true, null) };
  }
  let parentUnknown = parent === null && factsFailed;

  const entry: LedgerEntry = {
    id: newId(pid, t0),
    nonce: randomBytes(12).toString('hex'),
    pid,
    host: hostname(),
    startedAt:
      opts.probe !== undefined
        ? opts.probe.startedAt(pid)
        : pid === process.pid
          ? ownProcessStartedAt()
          : probe.startedAt(pid),
    label: req.label,
    // T14208: never persist an environment assignment or a secret.
    command: redactCommandLine(req.command ?? process.argv.slice(1).join(' ')),
    cwd: req.cwd === undefined ? process.cwd() : req.cwd, // CWD-OK: display only — where the run was started, shown in status and reports
    footprintBytes: Math.max(0, req.footprintBytes),
    ...(req.planBytes !== undefined && req.planBytes > req.footprintBytes
      ? { planBytes: req.planBytes }
      : {}),
    ...(parent !== null ? { parentId: parent.id } : {}),
    state: 'waiting',
    enqueuedAtMs: t0,
    admittedAtMs: null,
    heartbeatAtMs: t0,
    toolGroups: [],
    ...(req.scope !== undefined ? { scope: req.scope } : {}),
    ...(req.task !== undefined ? { task: req.task } : {}),
    ...(req.footprintReason !== undefined ? { footprintReason: req.footprintReason } : {}),
    ...(req.exclusive === true ? { exclusive: true } : {}),
    ...(req.urgent === true ? { priority: 'urgent' as const } : {}),
    ...(req.neverPause === true ? { neverPause: true } : {}),
    ...(req.boundedLight === true ? { boundedLight: true } : {}),
  };

  const deadline = t0 + timeoutMs;
  const stop = new AbortController();
  const onAbort = (): void => stop.abort();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  if (opts.signal?.aborted) stop.abort();
  let timer: NodeJS.Timeout | undefined;
  const expire = (): void => {
    const remaining = deadline - now();
    if (remaining <= 0) stop.abort();
    else timer = setTimeout(expire, Math.min(2_147_483_647, remaining));
  };
  // Zero is the existing one-pass contract used by captured gate executions.
  if (opts.wait && timeoutMs > 0) expire();
  const checkDeadline = (): void => {
    if (opts.wait && timeoutMs > 0 && now() >= deadline) stop.abort();
  };
  const checkQueue = (): void => {
    checkDeadline();
    stop.signal.throwIfAborted();
  };
  let lastDoc = readLedgerDoc(dir);
  let lastReading: MemoryPressureReading | null = null;
  /** One pass: reap, (re-)enqueue ourselves, schedule; returns our entry's state. */
  const pass = async (): Promise<{
    mine: LedgerEntry | null;
    doc: LedgerDoc;
    reading: MemoryPressureReading | null;
  }> => {
    const before = readLedgerDoc(dir);
    lastDoc = before;
    const nowMs = now();
    const { share, lightShare, reading, sampled } = await sampleShare(
      opts,
      before.pressure,
      nowMs,
      before.entries,
    );
    lastReading = reading;
    checkQueue();
    try {
      opts.onPass?.();
    } catch {
      // Best effort: the orphan bound still frees what this could not.
    }
    const dead = findDead(before, now(), probe);
    return withLedger(
      dir,
      (doc) => {
        checkQueue();
        const nowMs = now();
        let entries = doc.entries;
        const at = entries.findIndex((e) => e.id === entry.id);
        if (at < 0) entries = [...entries, { ...entry, heartbeatAtMs: nowMs }];
        else if (entries[at]?.state === 'waiting') {
          entries = entries.map((e) => (e.id === entry.id ? { ...e, heartbeatAtMs: nowMs } : e));
        }
        const next = reapAndSchedule(
          { ...doc, entries },
          dead,
          { capacityBytes, share, lightShare, nowMs },
          sampled,
        );
        lastDoc = next;
        return {
          doc: next,
          result: { mine: next.entries.find((e) => e.id === entry.id) ?? null, doc: next, reading },
        };
      },
      stop.signal,
    );
  };

  const leave = async (): Promise<LedgerEntry | null> =>
    withLedger(
      dir,
      (doc) => {
        const mine = doc.entries.find((e) => e.id === entry.id) ?? null;
        if (mine?.state === 'admitted') return { doc: null, result: mine };
        return {
          doc: { ...doc, entries: doc.entries.filter((e) => e.id !== entry.id) },
          result: null,
        };
      },
      stop.signal,
    );

  const refusal = (doc: LedgerDoc, reading: MemoryPressureReading | null): AdmissionRefusal => {
    const nowMs = now();
    const ahead = waitingAhead(doc.entries, entry, nowMs);
    const load = budgetLoad(doc, capacityBytes);
    const exclusiveHolder =
      entry.exclusive === true
        ? doc.entries.find(
            (e) => e.state === 'admitted' && e.exclusive === true && e.id !== entry.id,
          )
        : undefined;
    const hold = neverPauseHold(doc, entry);
    const holders = describeLoad(doc, nowMs, probe);
    const sizePhrase = `${gib(admissionCostBytes(entry, capacityBytes))}${entry.footprintReason ? ` (${entry.footprintReason})` : ''}`;
    const holdersPhrase = holders.length > 0 ? `; holders: ${holders.join(' | ')}` : '';
    const reason =
      reading !== null
        ? latchCause(reading, doc.entries, capacityBytes, nowMs)
        : hold !== null
          ? `${hold}; this run needs ${sizePhrase}${ahead > 0 ? `; ${ahead} waiting ahead` : ''}${holdersPhrase}`
          : exclusiveHolder !== undefined
            ? `another full build holds the machine-wide full-build slot (${exclusiveHolder.label} pid ` +
              `${exclusiveHolder.pid}); one runs at a time, whatever its size; this run needs ${sizePhrase}${ahead > 0 ? `; ${ahead} waiting ahead` : ''}${holdersPhrase}`
            : `machine budget in use: ${gib(load.bytes)} of ${budgetPhrase(entry, ledgerBudget(doc.pressure, capacityBytes), load.bytes)} by ${load.runs} run(s); ` +
              `this run needs ${sizePhrase}${ahead > 0 ? `; ${ahead} waiting ahead` : ''}${holdersPhrase}`;
    return {
      reason,
      retryAfterMs: reading !== null ? MEMORY_GATE_RETRY_AFTER_MS : 2_000,
      memoryPressure: reading,
      ahead,
      holders,
    };
  };

  const attempt = async (): Promise<AdmissionOutcome> => {
    checkQueue();
    let first = await pass();
    checkQueue();
    if (first.mine?.state === 'admitted') {
      return { admitted: true, grant: holdGrant(first.mine, dir, now() - t0, opts) };
    }
    if (!opts.wait) {
      const raced = await leave();
      checkQueue();
      if (raced !== null) return { admitted: true, grant: holdGrant(raced, dir, now() - t0, opts) };
      return { admitted: false, refusal: refusal(first.doc, first.reading) };
    }

    let reportedState: string | null = null;
    const reportWait = (): void => {
      const reason = first.reading === null ? refusal(first.doc, first.reading).reason : null;
      const state =
        first.reading !== null
          ? 'pressure'
          : neverPauseHold(first.doc, first.mine ?? entry) !== null
            ? 'backoff'
            : entry.exclusive === true &&
                first.doc.entries.some(
                  (e) => e.id !== entry.id && e.state === 'admitted' && e.exclusive === true,
                )
              ? 'exclusive'
              : 'budget';
      if (reason !== null && state !== reportedState) opts.notice?.(`waiting: ${reason}`);
      reportedState = state;
    };
    reportWait();
    let lastPassAt = now();
    let lastReportAt = t0;
    let lastKeepAliveAt = Number.NEGATIVE_INFINITY;
    let reading = first.reading;
    let seenDoc = first.doc;
    // T14282 + T15243: cumulative time held by external memory pressure
    // (ignores latch-admitted light runs and tolerates brief <30s flickers).
    let externalHold = INITIAL_EXTERNAL_HOLD;
    const externalAfterMs = opts.externalPressureAfterMs ?? EXTERNAL_PRESSURE_AFTER_MS;
    for (;;) {
      const tickNow = now();
      const liveReading = reading !== null ? (seenDoc.pressure?.reading ?? reading) : null;
      externalHold = updateExternalHold(
        externalHold,
        isExternallyHeld(liveReading, seenDoc.entries, seenDoc.foreign.length),
        tickNow,
      );
      if (
        liveReading !== null &&
        externalHold.wasHeld &&
        externalHold.accumulatedMs >= externalAfterMs
      ) {
        const raced = await leave();
        checkQueue();
        if (raced !== null)
          return { admitted: true, grant: holdGrant(raced, dir, now() - t0, opts) };
        return {
          admitted: false,
          refusal: {
            ...refusal(seenDoc, liveReading),
            externalPressure: externalPressureDetails(liveReading, now() - t0),
          },
        };
      }
      if (opts.keepAlive && now() - lastKeepAliveAt >= (opts.keepAliveMs ?? 300_000)) {
        lastKeepAliveAt = now();
        await opts.keepAlive().catch(() => undefined);
        checkQueue();
      }
      // T13965 + T15243: report queue position (position N of M) and live
      // aggregated external holders immediately on t=0 and each notice interval.
      if (liveReading !== null) {
        opts.memoryPressure?.waiting(
          liveReading,
          now() - t0,
          timeoutMs - (now() - t0),
          queuePositionOf(seenDoc.entries, entry, now()),
        );
      }
      if (now() - lastReportAt >= LEDGER_HOLDER_REPORT_MS && opts.notice) {
        lastReportAt = now();
        opts.notice(
          holderReport(
            seenDoc,
            entry,
            pid,
            now() - t0,
            capacityBytes,
            now(),
            timeoutMs,
            probe,
            opts.processTable,
          ),
        );
      }
      const remaining = timeoutMs - (now() - t0);
      if (remaining <= 0) stop.abort();
      checkQueue();
      await sleep(Math.min(opts.pollMs ?? READ_POLL_MS, remaining));
      checkQueue();
      const seen = readLedgerDoc(dir);
      seenDoc = seen;
      const mine = seen.entries.find((e) => e.id === entry.id);
      if (mine?.state === 'admitted') {
        opts.memoryPressure?.admitted(now() - t0, null);
        checkQueue();
        return { admitted: true, grant: holdGrant(mine, dir, now() - t0, opts) };
      }
      if (parentUnknown) {
        // T12994: the first detection could not see the process tree; try again.
        factsFailed = false;
        const found = enclosingGrant(seen.entries, pid, env, facts);
        parentUnknown = found === null && factsFailed;
        if (found !== null && rides(found)) {
          const raced = await leave();
          checkQueue();
          if (raced !== null) {
            return { admitted: true, grant: holdGrant(raced, dir, now() - t0, opts) };
          }
          opts.memoryPressure?.admitted(now() - t0, null);
          return { admitted: true, grant: passThrough(admissionToken(found), true, null) };
        }
      }
      if (seen.pressure !== null && isFresh(seen.pressure, now())) reading = seen.pressure.reading;
      if (passDue(mine === undefined, now() - lastPassAt, seen.pressure, now(), opts)) {
        lastPassAt = now();
        first = await pass();
        checkQueue();
        reading = first.reading;
        seenDoc = first.doc;
        if (first.mine?.state === 'admitted') {
          opts.memoryPressure?.admitted(now() - t0, null);
          checkQueue();
          return { admitted: true, grant: holdGrant(first.mine, dir, now() - t0, opts) };
        }
        reportWait();
      }
    }
  };
  const aborted = new Promise<never>((_resolve, reject) => {
    const rejectAbort = (): void => reject(stop.signal.reason);
    if (stop.signal.aborted) rejectAbort();
    else stop.signal.addEventListener('abort', rejectAbort, { once: true });
  });
  try {
    return await Promise.race([attempt(), aborted]);
  } catch (err) {
    checkDeadline();
    if (!stop.signal.aborted) throw err;
    return { admitted: false, refusal: refusal(lastDoc, lastReading) };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
    if (stop.signal.aborted) {
      // A bounded deferral does not prove removal while the ledger is unavailable.
      // Awaited (T14495): the removal writes the ledger, so no writer may outlive
      // this call — a caller that removes the ledger dir after the refusal (a
      // test tearing down its tmpdir) raced an un-awaited write and saw
      // ENOTEMPTY. The first attempt is bounded (RELEASE_AWAITED_MS): a busy or
      // stalled lock hands the entry to the background retry instead of holding
      // an already-aborted admit for the lock's ~15 s retry budget.
      await releaseLedgerEntry(entry, dir, { ...opts, signal: stop.signal });
    }
  }
}

/**
 * Whether a waiter runs a pass of its own now: its entry is gone (reaped or
 * never written), its heartbeat is due, or a pass is due and nobody has
 * sampled pressure lately (a fresh verdict in the ledger means another
 * process just ran a pass, which scheduled everyone).
 */
function passDue(
  missing: boolean,
  sinceLastPassMs: number,
  pressure: CachedPressure | null,
  nowMs: number,
  opts: AdmitOptions,
): boolean {
  if (missing || sinceLastPassMs >= LEDGER_HEARTBEAT_MS) return true;
  if (sinceLastPassMs < PASS_EVERY_MS) return false;
  // An injected sampler never reads the cache, so it never waits on it either.
  return opts.sample !== undefined || pressure === null || !isFresh(pressure, nowMs);
}

/** Compute 1-based queue position and total waiting count for `mine` from `entries` (T15243). */
function queuePositionOf(
  entries: readonly LedgerEntry[],
  mine: LedgerEntry,
  nowMs: number,
): MemoryGateQueuePosition {
  const ahead = waitingAhead(entries, mine, nowMs);
  const waitingCount = entries.filter((e) => e.state === 'waiting').length;
  const includesMine = entries.some((e) => e.id === mine.id && e.state === 'waiting');
  return {
    position: ahead + 1,
    total: Math.max(ahead + 1, includesMine ? waitingCount : waitingCount + 1),
  };
}

/**
 * Whether the memory gate holds the queue for a program outside CLEO
 * (T14282, T15243): it refuses above its refuse line (not merely latched below
 * it), and CLEO holds no blocking run — ignoring small/bounded light runs
 * admitted through the latch (`admittedBy === 'latch'`) so light checks cannot
 * reset a heavy waiter's external-pressure fail-fast timer.
 *
 * @param reading - Current memory gate reading, or `null` when admitting.
 * @param entries - Current ledger entries.
 * @param foreignCount - Count of entries from another CLEO version.
 * @returns `true` when external memory pressure holds heavy waiters.
 */
export function isExternallyHeld(
  reading: MemoryPressureReading | null,
  entries: readonly LedgerEntry[],
  foreignCount = 0,
): boolean {
  if (reading === null || isLatchedBelowRefuse(reading)) return false;
  return (
    foreignCount === 0 && !entries.some((e) => e.state === 'admitted' && e.admittedBy !== 'latch')
  );
}

/**
 * The external-pressure verdict's details (T14282): the largest memory users
 * outside CLEO (CLEO's own runs are already left out of the reading's list).
 *
 * @param reading - the gate's refusing reading.
 * @param waitedMs - how long the run waited.
 */
export function externalPressureDetails(
  reading: MemoryPressureReading,
  waitedMs: number,
): ExternalPressureDetails {
  const top = reading.topConsumers?.processes;
  return {
    topProcesses: (Array.isArray(top) ? top : []).map((p) => ({
      pid: p.pid,
      command: p.command,
      rssBytes: p.footprintBytes,
      // Read back from the shared ledger file: only a string is a project.
      ...(typeof p.project === 'string' && p.project !== '' ? { project: p.project } : {}),
      ...(typeof p.count === 'number' && p.count > 1 ? { count: p.count } : {}),
      ...(Array.isArray(p.pids) && p.pids.length > 1 ? { pids: p.pids } : {}),
    })),
    expectedAdmitAt: null,
    waitedMs,
    memoryPressure: reading,
  };
}

/** What the admitted runs and foreign entries take from the budget. */
function budgetLoad(
  doc: LedgerDoc,
  capacityBytes: number,
): { readonly bytes: number; readonly runs: number } {
  const admitted = doc.entries.filter((e) => e.state === 'admitted');
  const foreign = foreignLoad(doc.foreign, capacityBytes);
  return {
    bytes: admitted.reduce((n, e) => n + admissionCostBytes(e, capacityBytes), 0) + foreign.bytes,
    runs: admitted.length + foreign.count,
  };
}

/** {@link describeHolders}, plus a line for entries of another CLEO version. */
function describeLoad(doc: LedgerDoc, nowMs: number, probe: PidProbe): string[] {
  const lines = describeHolders(doc.entries, nowMs, probe);
  if (doc.foreign.length > 0) {
    lines.push(
      `${doc.foreign.length} entr${doc.foreign.length === 1 ? 'y' : 'ies'} of another CLEO version`,
    );
  }
  return lines;
}

/**
 * Why a never-paused waiter is held at backoff (T14098), naming the rule, or
 * `null` when that rule does not hold it.
 */
function neverPauseHold(doc: LedgerDoc, mine: LedgerEntry): string | null {
  if (mine.neverPause !== true || mine.parentId !== undefined || doc.pressure?.backoff !== true) {
    return null;
  }
  const admitted = doc.entries.filter((e) => e.state === 'admitted').length + doc.foreign.length;
  const reclaimable = doc.pressure.memAvailableBytes;
  return (
    `machine at backoff; this run is never paused, so it starts only when no CLEO run is admitted ` +
    `and its charge fits the reclaimable memory, one at a time in queue order (${admitted} CLEO run(s) admitted; ` +
    `reclaimable ${typeof reclaimable === 'number' ? gib(reclaimable) : 'unknown'})`
  );
}

/**
 * The holder report a long waiter prints. When the memory gate closed the
 * budget, it names the cause (the host's largest memory users, CLEO or not)
 * and when the wait gives up (T13914).
 */
function holderReport(
  doc: LedgerDoc,
  mine: LedgerEntry,
  pid: number,
  waitedMs: number,
  capacityBytes: number,
  nowMs: number,
  timeoutMs: number,
  probe: PidProbe,
  readProcessTable: () => ReadonlyMap<
    number,
    { ppid: number; command: string }
  > | null = processTable,
): string {
  const holders = doc.entries.filter((e) => e.state === 'admitted');
  const used = budgetLoad(doc, capacityBytes).bytes;
  const ahead = waitingAhead(doc.entries, mine, nowMs);
  const lines = [
    `still waiting after ${age(waitedMs)} for the machine budget (${gib(used)} of ${budgetPhrase(mine, ledgerBudget(doc.pressure, capacityBytes), used)} in use, ` +
      `queue position ${ahead + 1}${mine.priority === 'urgent' ? ' (urgent)' : ''}, ${ahead} waiting ahead). Holders: ${describeLoad(doc, nowMs, probe).join(' | ') || 'none'}.`,
  ];
  const reading = doc.pressure?.reading ?? null;
  const hold = reading === null ? neverPauseHold(doc, mine) : null;
  if (hold !== null) lines.push(`Held by the backoff rule: ${hold}.`);
  if (reading !== null) {
    lines.push(
      `The budget is closed by ${latchCause(reading, doc.entries, capacityBytes, nowMs)}. Admission resumes by itself; this wait ` +
        `gives up in ${age(Math.max(0, timeoutMs - waitedMs))}.`,
    );
  }
  const table = holders.length > 0 ? readProcessTable() : null;
  const cycle = table ? suspectCycle(pid, holders, table) : null;
  if (cycle) lines.push(cycle);
  return lines.join(' ');
}

/** First and longest delay between attempts to remove a released entry that failed. */
const RELEASE_RETRY_MS: readonly [number, number] = [1_000, LEDGER_HEARTBEAT_MS];

/**
 * How long admission cleanup may wait on
 * **asynchronous** work (T14495): the lock acquisition (which retries for about
 * 15 s, {@link LOCK_ATTEMPTS}), the awaited {@link lockLedger} unlock, and the
 * pending grant updates and scheduling of the attempt itself.
 *
 * An abort that was already enqueued must not wait out a contended lock or a
 * stalled unlock — proper-lockfile removes the lock directory asynchronously,
 * so an awaited unlock can hang past the deadline. Past this bound the caller
 * stops waiting and the attempt plus the background retry carry on until the
 * entry is retired.
 *
 * The bound is cooperative, not absolute: the ledger is a plain file read and
 * written synchronously ({@link readLedgerDoc}, {@link writeLedgerDoc}), and a
 * synchronous read or write blocks the event loop, so the deadline timer
 * cannot fire until it returns. A blocked or very slow filesystem therefore
 * extends the caller's wait past this bound; only asynchronous waits are
 * preemptible.
 */
const RELEASE_AWAITED_MS = 250;

/**
 * Await admission cleanup within one cooperative 250 ms deadline (T14498).
 * Work must check the supplied signal before writing after an asynchronous wait.
 * A timeout leaves retirement to the retry and, after process exit, the reaper;
 * synchronous filesystem operations cannot be preempted by this deadline.
 *
 * @param work - Cleanup that observes cancellation before starting another write.
 * @returns Whether cleanup finished before the deadline.
 */
export async function awaitAdmissionCleanup(
  work: (signal: AbortSignal) => Promise<void>,
): Promise<boolean> {
  const attempt = new AbortController();
  let deadline: NodeJS.Timeout | undefined;
  const deadlineHit = new Promise<false>((resolve) => {
    deadline = setTimeout(() => {
      attempt.abort(new Error('admission cleanup deadline'));
      resolve(false);
    }, RELEASE_AWAITED_MS);
    deadline.unref();
  });
  const running = Promise.resolve()
    .then(() => work(attempt.signal))
    .then(() => true);
  try {
    return await Promise.race([running, deadlineHit]);
  } finally {
    clearTimeout(deadline);
  }
}

/** Freeing bytes never reopens the queue on a stale or missing pressure reading. */
function scheduleIfFresh(doc: LedgerDoc, capacityBytes: number, nowMs: number): LedgerDoc {
  const verdict = doc.pressure;
  if (verdict === null || !isFresh(verdict, nowMs)) return doc;
  return reapAndSchedule(
    doc,
    NO_DEAD,
    { capacityBytes, share: verdict.share, lightShare: verdict.lightShare ?? verdict.share, nowMs },
    null,
  );
}

/**
 * Change an admitted entry's charge and schedule in the same pass (T14116):
 * budget a lowered charge frees admits waiters at once. Best effort: a failed
 * write keeps the old charge, and the next measurement tries again.
 *
 * @returns whether the new charge was written.
 */
async function rechargeLedgerEntry(
  entry: LedgerEntry,
  dir: string,
  opts: AdmitOptions,
  patch: (e: LedgerEntry) => LedgerEntry,
  signal: AbortSignal,
): Promise<boolean> {
  const now = opts.now ?? Date.now;
  try {
    signal.throwIfAborted();
    const before = readLedgerDoc(dir);
    if (!before.entries.some((e) => e.id === entry.id && e.state === 'admitted')) return false;
    const { sampled } = await sampleShare(opts, before.pressure, now());
    const capacityBytes = opts.capacityBytes ?? admissionCapacityBytes();
    return await withLedger(
      dir,
      (doc) => {
        if (!doc.entries.some((e) => e.id === entry.id && e.state === 'admitted')) {
          return { doc: null, result: false };
        }
        const pressure =
          sampled && (!doc.pressure || sampled.sampledAtMs >= doc.pressure.sampledAtMs)
            ? sampled
            : doc.pressure;
        const entries = doc.entries.map((e) => (e.id === entry.id ? patch(e) : e));
        return {
          doc: scheduleIfFresh({ ...doc, entries, pressure }, capacityBytes, now()),
          result: true,
        };
      },
      signal,
    );
  } catch (err) {
    log().warn(
      { err: err instanceof Error ? err.message : String(err), id: entry.id },
      'admission charge update failed; the old charge stands until the next measurement',
    );
    return false;
  }
}

/**
 * Retire an admission, retrying unavailable storage without keeping the runner
 * alive. Pending updates and removal share one {@link RELEASE_AWAITED_MS}
 * deadline; a contended lock or unlock hands the entry to the retry and the
 * reaper after process exit. Retirement never samples pressure, on the
 * awaited attempt or on any retry (T14508): sampling can stall in the monitor
 * under exactly the memory pressure that makes a freed slot matter. The slot
 * is always freed at once; the queue is scheduled only on a verdict still
 * within {@link PRESSURE_REUSE_MS}. A stale verdict never admits anyone
 * (it could say "ok" during critical pressure): the waiters' next pass
 * samples afresh and schedules.
 */
async function releaseLedgerEntry(
  entry: LedgerEntry,
  dir: string,
  opts: AdmitOptions,
  settleWrites?: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const now = opts.now ?? Date.now;
  /**
   * Remove the entry and, on a fresh verdict, schedule the queue. Only a
   * successful read can establish absence. `signal` bounds the attempt's
   * asynchronous waits (the bounded attempt passes its deadline; the retry
   * passes none and keeps retrying the lock).
   */
  const removeAttempt = async (signal?: AbortSignal): Promise<boolean> => {
    try {
      const before = readLedgerDoc(dir, true);
      if (
        !before.entries.some((e) => e.id === entry.id) &&
        !before.foreign.some((e) => e.id === entry.id)
      )
        return true;
      const capacityBytes = opts.capacityBytes ?? admissionCapacityBytes();
      await withLedger(
        dir,
        (doc) => {
          const removed: LedgerDoc = {
            ...doc,
            entries: doc.entries.filter((e) => e.id !== entry.id),
            foreign: doc.foreign.filter((e) => e.id !== entry.id),
          };
          return { doc: scheduleIfFresh(removed, capacityBytes, now()), result: undefined };
        },
        signal,
        true,
      );
      return true;
    } catch (err) {
      log().warn(
        { err: err instanceof Error ? err.message : String(err), id: entry.id },
        'admission release failed; retrying in the background',
      );
      return false;
    }
  };
  /**
   * One removal attempt. Pending updates, lock acquisition and unlock are
   * raced against a single {@link RELEASE_AWAITED_MS} deadline: a stalled lock
   * or unlock (proper-lockfile's removal is asynchronous) must not hold an
   * aborted admit past it. The race is installed before the attempt starts so
   * no asynchronous step runs unwatched; the attempt's synchronous read and
   * write are not preemptible and can outlast the deadline. A timed-out
   * attempt cannot start another write after cancellation; an unlock already
   * running still completes. `false` hands the entry to the retry, so no queue
   * slot leaks. The retry itself is not bounded.
   */
  const removeOnce = async (boundedAttempt: boolean): Promise<boolean> => {
    if (!boundedAttempt) return removeAttempt();
    let removed = false;
    const finished = await awaitAdmissionCleanup(async (signal) => {
      await settleWrites?.(signal);
      signal.throwIfAborted();
      removed = await removeAttempt(signal);
    });
    if (!finished) {
      log().warn(
        { id: entry.id },
        'admission release did not finish within its bound; the retry or reaper owns retirement',
      );
    }
    return finished && removed;
  };
  /** Keep trying in the background (never keeping the process alive) until removed. */
  const retry = (delayMs: number): void => {
    const t = setTimeout(() => {
      void removeOnce(false).then((done) => {
        if (!done) retry(Math.min(delayMs * 2, RELEASE_RETRY_MS[1]));
      });
    }, delayMs);
    t.unref();
  };

  if (!(await removeOnce(true))) retry(RELEASE_RETRY_MS[0]);
}

/** Hold an admitted entry: heartbeat, follow tool groups, release. */
function holdGrant(
  entry: LedgerEntry,
  dir: string,
  waitedMs: number,
  opts: AdmitOptions,
): AdmissionGrant {
  let released = false;
  let releasing: Promise<void> | undefined;
  let writes: Promise<void> = Promise.resolve();
  const updates = new Set<Promise<void>>();
  const stopWrites = new AbortController();
  const update = (patch: (e: LedgerEntry) => LedgerEntry): void => {
    if (released) return;
    const pending = withLedger(
      dir,
      (doc) => {
        if (!doc.entries.some((e) => e.id === entry.id)) return { doc: null, result: undefined };
        return {
          doc: { ...doc, entries: doc.entries.map((e) => (e.id === entry.id ? patch(e) : e)) },
          result: undefined,
        };
      },
      stopWrites.signal,
    )
      .catch(() => {
        // Best effort: a missed heartbeat only means the next probe asks ps.
      })
      .finally(() => {
        updates.delete(pending);
      });
    updates.add(pending);
  };
  const now = opts.now ?? Date.now;
  // T14116: what the run's tree measured, and the charge it holds now.
  let peakBytes = 0;
  let samples = 0;
  let firstFootprintRunMs: number | undefined;
  // Keep historical charges and a restored plan as floors for the rest of the run.
  let canShrink = entry.planBytes === undefined && entry.footprintBytes > LIGHT_FOOTPRINT_BYTES;
  let chargedBytes = entry.footprintBytes;
  let writtenBytes = entry.footprintBytes;
  const measured = (e: LedgerEntry): LedgerEntry =>
    peakBytes > 0 ? { ...e, measuredPeakBytes: peakBytes } : e;
  const timer = setInterval(() => {
    update((e) => measured({ ...e, heartbeatAtMs: now() }));
  }, LEDGER_HEARTBEAT_MS);
  timer.unref();
  const following = followToolGroups((groups) => {
    update((e) => ({ ...e, toolGroups: [...groups] }));
  });
  if (following.groups.length > 0) update((e) => ({ ...e, toolGroups: [...following.groups] }));
  return {
    id: entry.id,
    token: admissionToken(entry),
    nested: false,
    ungoverned: null,
    waitedMs,
    footprintBytes: entry.footprintBytes,
    ...(entry.admittedBy !== undefined ? { admittedBy: entry.admittedBy } : {}),
    observeRss: (rssBytes, footprintRunMs) => {
      if (released || !Number.isFinite(rssBytes) || rssBytes <= 0) return;
      peakBytes = Math.max(peakBytes, rssBytes);
      let observedMs = 0;
      if (canShrink && footprintRunMs !== undefined && Number.isFinite(footprintRunMs)) {
        firstFootprintRunMs ??= footprintRunMs;
        samples++;
        observedMs = footprintRunMs - firstFootprintRunMs;
      }
      const next = nextCharge({
        planBytes: entry.planBytes ?? entry.footprintBytes,
        chargedBytes,
        rssBytes: peakBytes,
        samples,
        label: entry.label,
        observedMs,
        ...(opts.shrinkWarmupMs !== undefined ? { warmupMs: opts.shrinkWarmupMs } : {}),
      });
      if (next !== null) {
        chargedBytes = next;
        canShrink = false;
      }
      if (chargedBytes === writtenBytes && next === null) return;
      writes = writes.then(async () => {
        if (chargedBytes === writtenBytes) return;
        // A burst during pressure sampling or lock contention supersedes a pending cut.
        let applied = writtenBytes;
        const patch = (e: LedgerEntry): LedgerEntry => {
          applied = chargedBytes;
          return { ...measured(e), chargedBytes: applied };
        };
        if (await rechargeLedgerEntry(entry, dir, opts, patch, stopWrites.signal))
          writtenBytes = applied;
      });
    },
    recordChild: (child) => {
      update((e) => ({ ...e, child }));
    },
    release: () => {
      if (releasing) return releasing;
      released = true;
      clearInterval(timer);
      following.stop();
      releasing = releaseLedgerEntry(entry, dir, opts, async (signal) => {
        const stop = (): void => stopWrites.abort(signal.reason);
        signal.addEventListener('abort', stop, { once: true });
        try {
          await Promise.all([...updates, writes]);
        } finally {
          signal.removeEventListener('abort', stop);
        }
      });
      return releasing;
    },
  };
}

/** Remove the ledger file (tests). @internal */
export function _resetAdmissionLedgerForTest(dir?: string): void {
  try {
    rmSync(ledgerFile(dir ?? admissionDir()), { force: true });
  } catch {
    // Absent already, or no CLEO home to clean.
  }
}

/** The id shown for an entry of an unknown format. */
function foreignId(f: ForeignEntry): string {
  return typeof f.id === 'string' ? f.id : `foreign:${JSON.stringify(f).slice(0, 60)}`;
}

/**
 * Drop every entry whose holder is provably gone, and schedule. For
 * `cleo doctor tool-locks --reap`; admission does this on every pass.
 *
 * @param opts - ledger directory, capacity and probes (tests).
 * @returns the ids removed (entries of another CLEO version included).
 */
export async function reapLedger(
  opts: Pick<AdmitOptions, 'dir' | 'capacityBytes' | 'probe' | 'now' | 'sample' | 'topMemory'> = {},
): Promise<string[]> {
  const dir = opts.dir ?? admissionDir();
  const now = opts.now ?? Date.now;
  const before = readLedgerDoc(dir);
  const nowMs = now();
  const dead = findDead(before, nowMs, opts.probe ?? systemPidProbe);
  if (dead.entries.size === 0 && dead.foreign.size === 0) return [];
  const { share, lightShare, sampled } = await sampleShare(
    { wait: false, ...opts },
    before.pressure,
    nowMs,
  );
  const capacityBytes = opts.capacityBytes ?? admissionCapacityBytes();
  return withLedger(dir, (doc) => {
    const removed = [
      ...doc.entries.filter((e) => dead.entries.get(e.id) === e.heartbeatAtMs).map((e) => e.id),
      ...doc.foreign.filter((f) => dead.foreign.has(JSON.stringify(f))).map(foreignId),
    ];
    return {
      doc: reapAndSchedule(doc, dead, { capacityBytes, share, lightShare, nowMs }, sampled),
      result: removed,
    };
  });
}

/**
 * Remove one entry by id, whatever its liveness, and schedule. For
 * `cleo doctor tool-locks --remove <id>`, when an entry cannot be proven dead
 * (its holder is unidentifiable) but the operator knows it is.
 *
 * @param id - the entry id (as `cleo doctor tool-locks` lists it).
 * @param opts - ledger directory, capacity and probes (tests).
 * @returns whether an entry was removed.
 */
export async function removeLedgerEntry(
  id: string,
  opts: Pick<AdmitOptions, 'dir' | 'capacityBytes' | 'now' | 'sample'> = {},
): Promise<boolean> {
  const dir = opts.dir ?? admissionDir();
  const now = opts.now ?? Date.now;
  const before = readLedgerDoc(dir);
  if (
    !before.entries.some((e) => e.id === id) &&
    !before.foreign.some((f) => foreignId(f) === id)
  ) {
    return false;
  }
  const nowMs = now();
  const { share, lightShare, sampled } = await sampleShare(
    { wait: false, ...opts },
    before.pressure,
    nowMs,
  );
  const capacityBytes = opts.capacityBytes ?? admissionCapacityBytes();
  return withLedger(dir, (doc) => {
    const entries = doc.entries.filter((e) => e.id !== id);
    const foreign = doc.foreign.filter((f) => foreignId(f) !== id);
    if (entries.length === doc.entries.length && foreign.length === doc.foreign.length) {
      return { doc: null, result: false };
    }
    return {
      doc: reapAndSchedule(
        { ...doc, entries, foreign },
        NO_DEAD,
        { capacityBytes, share, lightShare, nowMs },
        sampled,
      ),
      result: true,
    };
  });
}
