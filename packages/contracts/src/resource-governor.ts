/**
 * Resource Governor — shared types for the Never-OOM admission layer.
 *
 * The {@link ResourceGovernor} (in `@cleocode/core`) admits resource-intensive
 * work through priority classes whose budgets are computed from host memory and
 * memory-pressure (PSI). A denial returns a structured, retryable
 * {@link ResourceDeferral} (code {@link RESOURCE_DEFERRED_CODE}) rather than a
 * silent drop or a crash — orchestrators treat it like a lifecycle gate: wait
 * and retry, never fail the task.
 *
 * Mirrors the llm-queue deferral contract (`retry_after_ms`, degrade-to-direct)
 * so the two admission surfaces share one shape.
 *
 * @task T11999
 * @epic T11992
 * @adr resource-governor-never-oom-architecture §3.4
 */

import type { OperationExecutionContext } from './jobs.js';

/** A push whose pre-push hook takes its own admission, plus temporary-hook cleanup. */
export interface PreparedGitPushHook {
  /** Git argv with a temporary hooks directory; the original command is otherwise preserved. */
  readonly argv: readonly string[];
  /** Remove the temporary directory after Git exits or fails to start. */
  readonly release: () => void;
}

/**
 * Governor arbitration mode. Mirrors the writer-lease mode shape
 * (`writer-lease.ts` {@link LeaseMode}).
 *
 * - `supervisor` — defer to the Rust `cleo-supervisor` `resource_admit` verb
 *   (continuous PSI, priority wakeups). Demotes to `local` when the supervisor
 *   IPC client is not wired/reachable (never deadlocks).
 * - `local` — DEFAULT. Daemon-off arbitration through shared per-class slot
 *   directories (proper-lockfile crash-stale auto-release) + a point-sample of
 *   {@link ResourceSample} taken inside `acquire`. Genuinely cross-process
 *   without a daemon, mirroring the tool-semaphore engine.
 * - `off` — pure pass-through; every acquire is granted immediately.
 */
export type GovernorMode = 'supervisor' | 'local' | 'off';

/**
 * Priority classes (highest priority first). `interactive-cli` is NEVER gated;
 * `full-build` is pinned to one machine-wide slot regardless of pressure.
 *
 * @adr resource-governor-never-oom-architecture §3.4 (classes)
 */
export type ResourceClass =
  | 'interactive-cli'
  | 'agent-session'
  | 'llm-call'
  | 'light'
  | 'install'
  | 'test-run'
  | 'scoped-build'
  | 'full-build'
  | 'db-heavy'
  | 'background-autonomous';

/**
 * All resource classes in descending priority order. Single source of truth for
 * iteration + validation.
 */
export const RESOURCE_CLASSES: readonly ResourceClass[] = Object.freeze([
  'interactive-cli',
  'agent-session',
  'llm-call',
  'light',
  'install',
  'test-run',
  'scoped-build',
  'full-build',
  'db-heavy',
  'background-autonomous',
]);

/** Error code emitted when an acquire is denied because no slot is available. */
export const RESOURCE_DEFERRED_CODE = 'E_RESOURCE_DEFERRED' as const;

/**
 * `cleo run --wait` (and a queued evidence run): memory pressure held the
 * queue above the refuse line while CLEO itself held nothing, for two notice
 * intervals. The pressure is another program's, so waiting longer is not a
 * plan: the verdict names those programs ({@link ExternalPressureDetails}).
 * Nothing was started.
 *
 * @task T14282
 */
export const RESOURCE_EXTERNAL_PRESSURE_CODE = 'E_RESOURCE_EXTERNAL_PRESSURE' as const;

/**
 * `cleo run`: the admitted command exited non-zero, was killed by a signal, or
 * could not be started. The envelope's `details` carry the exit code/signal.
 * @task T12979
 */
export const RUN_COMMAND_FAILED_CODE = 'E_COMMAND_FAILED' as const;

/**
 * `cleo run`: a SIGINT, SIGTERM or SIGHUP reached the runner while it waited
 * in the queue; it left the queue and started nothing. It exits 128 + the
 * signal number. @task T13681
 */
export const RUN_INTERRUPTED_CODE = 'E_RUN_INTERRUPTED' as const;

/**
 * `cleo run` exit code for "not admitted, nothing started"
 * (sysexits EX_TEMPFAIL). Note a child may itself exit 75; the envelope's
 * `error.code` tells the two apart.
 * @task T12980
 */
export const RUN_DEFERRED_EXIT_CODE = 75;

/**
 * Soft-signal code raised on the next admit when the host enters `backoff` —
 * asks granted work to checkpoint. Existing grants are NEVER revoked.
 */
export const RESOURCE_BACKPRESSURE_CODE = 'E_RESOURCE_BACKPRESSURE' as const;

/**
 * The numbers behind a memory-pressure refusal of a heavy class (T13127).
 *
 * The memory gate refuses `test-run`, `scoped-build` and `full-build` while
 * memory pressure is above {@link MemoryPressureReading.refuseAbove}; once it
 * has refused, it admits again only when pressure falls to
 * {@link MemoryPressureReading.resumeAtOrBelow} (hysteresis), so admission
 * does not flap at the threshold.
 *
 * @example
 * ```ts
 * const r: MemoryPressureReading = {
 *   score: 31, fullStall: 0, refuseAbove: 25, resumeAtOrBelow: 15, latched: false,
 *   memAvailableBytes: 21_000_000_000,
 *   summary: 'kernel level warn; 59% of RAM wired or compressed; swap 11.4 GiB used (24% of RAM)',
 * };
 * ```
 */
export interface MemoryPressureReading {
  /** Memory pressure on the PSI `some avg10` scale (0–100). */
  readonly score: number;
  /** Memory `full avg10` stall (0–100); 0 when the platform reports none. */
  readonly fullStall: number;
  /** Heavy classes are refused while {@link score} is above this. */
  readonly refuseAbove: number;
  /** A refusing gate admits again once {@link score} is at or below this. */
  readonly resumeAtOrBelow: number;
  /** `true` when the gate was already refusing, so the resume threshold applied. */
  readonly latched: boolean;
  /** Available memory in bytes, when the platform reports it. */
  readonly memAvailableBytes: number | null;
  /** The platform signals in one line (kernel level, swap, compressor, PSI). */
  readonly summary: string;
  /**
   * The measurement and threshold that refused admission; absent in older readings.
   * @defaultValue undefined
   */
  readonly refusalReason?: string;
  /**
   * The host's largest memory users when the gate refused (T13914), so a wait
   * names what took the memory, CLEO or not. Absent when not probed.
   */
  readonly topConsumers?: MemoryConsumers;
}

/** One process (or aggregated multi-process app) holding host memory (T13914, T15243). */
export interface MemoryConsumer {
  /** Process id (largest instance when aggregated across multiple processes). */
  readonly pid: number;
  /** Command name, as the process table shows it. */
  readonly command: string;
  /**
   * Memory it holds in bytes: on macOS its footprint (`top` MEM: resident plus
   * compressed and swapped pages, which `ps` RSS leaves out), on Linux its RSS.
   * Summed across all instances when aggregated.
   */
  readonly footprintBytes: number;
  /** The project it runs in (its working directory's), when known (T14206). */
  readonly project?: string;
  /** Number of processes aggregated under this command, when more than one (T15243). */
  readonly count?: number;
  /** All process ids aggregated under this command, largest first, when more than one (T15243). */
  readonly pids?: readonly number[];
}

/** The largest memory users at one moment (T13914). */
export interface MemoryConsumers {
  /** When they were probed (epoch ms). */
  readonly sampledAtMs: number;
  /** Largest first; empty when the probe failed. */
  readonly processes: readonly MemoryConsumer[];
  /** `true` when no probe could list them (the cause is then UNKNOWN). */
  readonly failed?: boolean;
}

/**
 * Structured, retryable deferral returned when admission is denied. Never a
 * silent drop; callers back off `retryAfterMs` and re-request, or annotate the
 * unit as deferred and let a pull-based retry pick it up.
 */
export interface ResourceDeferral {
  /** Discriminant for narrowing against the success grant. */
  readonly deferred: true;
  /** The class whose budget was exhausted. */
  readonly class: ResourceClass;
  /** Suggested back-off before re-requesting, in milliseconds. */
  readonly retryAfterMs: number;
  /** Human-readable reason (pressure state, budget, held count). */
  readonly reason: string;
  /**
   * Set when the deferral is a memory-pressure refusal of a heavy class rather
   * than a full budget: the readings behind it (T13127).
   */
  readonly memoryPressure?: MemoryPressureReading;
}

/**
 * One process (or aggregated multi-process app) outside CLEO holding the memory
 * behind an {@link RESOURCE_EXTERNAL_PRESSURE_CODE} verdict.
 *
 * @task T14282
 */
export interface ExternalPressureProcess {
  /** Process id (largest instance when aggregated across multiple processes). */
  readonly pid: number;
  /** Command name, as the process table shows it. */
  readonly command: string;
  /** Memory it holds in bytes (macOS footprint, Linux RSS; see {@link MemoryConsumer}). */
  readonly rssBytes: number;
  /** The project it runs in, when known. */
  readonly project?: string;
  /** Number of processes aggregated under this command, when more than one (T15243). */
  readonly count?: number;
  /** All process ids aggregated under this command, largest first, when more than one (T15243). */
  readonly pids?: readonly number[];
}

/**
 * Why admission gave up on a wait: pressure from processes outside CLEO
 * ({@link RESOURCE_EXTERNAL_PRESSURE_CODE}).
 *
 * @task T14282
 */
export interface ExternalPressureDetails {
  /** The largest memory users outside CLEO, largest first; empty when none could be listed. */
  readonly topProcesses: readonly ExternalPressureProcess[];
  /** Always `null`: CLEO cannot say when another program frees its memory. */
  readonly expectedAdmitAt: null;
  /** How long the run waited before the verdict. */
  readonly waitedMs: number;
  /** The memory gate's readings at the verdict. */
  readonly memoryPressure: MemoryPressureReading;
}

/**
 * A granted admission slot. Hold it for the lifetime of the work, then
 * {@link ResourceGrant.release}. Releasing reaps the slot so the next acquirer
 * can proceed; releasing twice is a no-op.
 */
export interface ResourceGrant {
  /** Discriminant for narrowing against {@link ResourceDeferral}. */
  readonly deferred: false;
  /** The class this grant belongs to. */
  readonly class: ResourceClass;
  /**
   * Slot index held (local mode), or `-1` for an ungated pass-through grant
   * (`interactive-cli`, `off` mode, or an unbounded budget).
   */
  readonly slot: number;
  /** Monotonic timestamp (ms) when the grant was acquired. */
  readonly acquiredAtMs: number;
  /** Release the slot. Idempotent. */
  release(): Promise<void>;
}

/** Discriminated union returned by a non-blocking `tryAcquire`. */
export type AdmissionResult = ResourceGrant | ResourceDeferral;

/**
 * Default back-off hint when a class is saturated, in milliseconds. Aligned
 * with the llm-queue `DEFAULT_ADMIT_DEADLINE_MS` so the two surfaces agree.
 */
export const DEFAULT_RESOURCE_RETRY_AFTER_MS = 2_000;

/** Type guard: did an admission attempt produce a usable grant? */
export function isResourceGrant(r: AdmissionResult): r is ResourceGrant {
  return r.deferred === false;
}

/**
 * Where the heap ceiling of a heavy tool run came from (T13122).
 *
 * - `default` — no heap in the caller's `NODE_OPTIONS`; CLEO's default applies.
 * - `inherited` — the caller's `NODE_OPTIONS` heap fits the run's budget and is
 *   kept; the worker count shrinks so the run still fits.
 * - `clamped` — the caller's `NODE_OPTIONS` heap exceeds the run's budget (a
 *   shell-profile export is not a per-project choice) and was lowered to it.
 * - `override` — `CLEO_HEAVY_HEAP_MB` set it explicitly; never clamped.
 */
export type HeavyHeapSource = 'default' | 'inherited' | 'clamped' | 'override';

/** One inherited environment value CLEO replaced because it exceeded the plan (T13122). */
export interface HeavyLeverChange {
  /** Variable name, e.g. `VITEST_MAX_WORKERS` or `NODE_OPTIONS`. */
  readonly name: string;
  /** The inherited value, as the caller's environment carried it. */
  readonly from: string;
  /** The value the tool was spawned with. */
  readonly to: string;
}

/**
 * A setting from a project file that the heavy-run overlay overrides (T14038),
 * so a run that behaves differently from the project's own setup says why.
 */
export interface ProjectSettingOverride {
  /** What the project set, e.g. `vitest maxWorkers` or `pnpm workspace-concurrency`. */
  readonly setting: string;
  /** The file that sets it, relative to the run's directory. */
  readonly file: string;
  /** The project's value. */
  readonly projectValue: string;
  /** The overlay variable that overrides it, e.g. `VITEST_MAX_WORKERS`. */
  readonly variable: string;
  /** The value the run gets. */
  readonly appliedValue: string;
}

/**
 * The resource plan a memory-bound tool (`test`, `build`, and since T13123
 * `typecheck`, `lint`) was spawned with, and why (T13122). Reported by
 * `cleo verify` (on the `tool` evidence atom and in a resource-kill message)
 * and by `cleo run`, so an operator can see when an inherited value was
 * clamped. A single-process tool's plan has one worker.
 *
 * The invariant it describes: `workspaceConcurrency × workers × heapMb` stays
 * within `budgetMb`, unless an explicit `CLEO_HEAVY_*` override asked for more
 * (`overBudget`).
 */
export interface HeavyToolResourcePlan {
  /** V8 old-space ceiling given to every Node process in the tool's tree, in MiB. */
  readonly heapMb: number;
  /** Where {@link heapMb} came from. */
  readonly heapSource: HeavyHeapSource;
  /** The heap the caller's `NODE_OPTIONS` asked for, in MiB; `null` when it set none. */
  readonly inheritedHeapMb: number | null;
  /** Worker count given to every runner that reads one (`VITEST_MAX_WORKERS`, `GOMAXPROCS`, …). */
  readonly workers: number;
  /** `plan` when derived from the heap and budget; `override` when `CLEO_HEAVY_WORKERS` set it. */
  readonly workersSource: 'plan' | 'override';
  /** Workspace packages allowed to run their script at once (`npm_config_workspace_concurrency`). */
  readonly workspaceConcurrency: number;
  /** Heap budget for the whole run, in MiB: the default worker count times the default heap. */
  readonly budgetMb: number;
  /** Total RAM the budget derives from, in MiB. */
  readonly totalRamMb: number;
  /** Inherited values replaced because they exceeded the plan. Empty when nothing was clamped. */
  readonly clamped: readonly HeavyLeverChange[];
  /** Inherited worker or concurrency values kept because they were within the plan, as `NAME=value`. */
  readonly kept: readonly string[];
  /** `true` when explicit `CLEO_HEAVY_*` overrides put the run over {@link budgetMb}. */
  readonly overBudget: boolean;
  /**
   * Settings the project's own files make that the overlay overrides (T14038):
   * vitest `maxWorkers`, pnpm `workspace-concurrency`. Absent when none.
   */
  readonly projectOverrides?: readonly ProjectSettingOverride[];
  /** One line naming the heap and worker count chosen and why. */
  readonly summary: string;
}

/** Explicit local user-manager connection for resource-controlled process launch. */
export interface SystemdControlContext {
  /** Absolute existing runtime directory used only by the manager probe and launcher. */
  runtimeDirectory: string;
  /**
   * Optional local Unix bus address.
   * @defaultValue The bus socket in runtimeDirectory.
   */
  busAddress?: string;
}

/** Original execution deadline and optional cancellation observed at process-launch boundaries. */
export type ProcessLaunchExecution = Pick<OperationExecutionContext, 'deadlineAt'> &
  Partial<Pick<OperationExecutionContext, 'signal'>>;

/**
 * Captured inputs for a bounded process invocation; environment is copied before launch.
 * @remarks The original absolute deadline covers launcher discovery and target execution;
 * bounded cleanup may finish later. No caller environment is implicitly merged.
 * @example
 * ```typescript
 * const options: ProcessCaptureOptions = { cwd: '/project', env: {}, execution: { deadlineAt: Date.now() + 2000 } };
 * ```
 */
export interface ProcessCaptureOptions {
  /** Explicit working directory for the requested executable. */
  readonly cwd: string;
  /** Explicit child environment; caller credentials are not added implicitly. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Original shared deadline and cancellation, never reset between gates. */
  readonly execution: ProcessLaunchExecution;
  /** Aggregate stdout/stderr byte limit; exceeding it stops execution without a verdict. */
  readonly maxOutputBytes?: number;
  /** Requested hard native-memory ceiling in MiB; target admission requires observed cgroup enforcement. */
  readonly memoryMaxMb?: number;
  /** Requested kernel task ceiling (processes and threads); target admission requires observed cgroup enforcement. */
  readonly tasksMax?: number;
  /** Existing manager connection used only for launcher/control operations. */
  readonly systemdControl?: SystemdControlContext;
}

/**
 * Why capture stopped without a complete target verdict.
 * @remarks Cancellation, deadline and malformed transport are not target test failures.
 * @example
 * ```typescript
 * const stopped: ProcessCaptureStop = 'deadline';
 * ```
 */
export type ProcessCaptureStop =
  | 'deadline'
  | 'cancelled'
  | 'teardown'
  | 'output-limit'
  | 'resource-limit'
  | 'transport-error';

/**
 * Kernel limits observed inside the owned cgroup before target admission.
 * @remarks Values describe the capture scope, including its transport and descendants.
 * They are observations at admission, not protection against later privileged reconfiguration.
 * Null means the corresponding cgroup file contains an unlimited value.
 * @example
 * ```typescript
 * const bounded = result.resourceLimits?.memoryMaxBytes === 4096 * 1024 * 1024;
 * ```
 */
export interface ProcessCaptureResourceObservation {
  /** Exact unified cgroup path containing the capture transport. */
  readonly cgroup: string;
  /** Observed memory.max bytes, or null when no finite ceiling was observed. */
  readonly memoryMaxBytes: number | null;
  /** Observed pids.max, counting kernel tasks including threads, or null. */
  readonly tasksMax: number | null;
}

/**
 * Observed target result, kept separate from wrapper and cleanup outcomes.
 * @remarks A numeric exit alone is insufficient: started, stop/error and output completeness
 * must also be checked. Cleanup scope does not cover descendants deliberately escaping it.
 * @example
 * ```typescript
 * const completed = result.started && result.stopped === null && result.error === null;
 * ```
 */
export interface ProcessCaptureResult {
  /** True only after the transport observed the requested executable's spawn event. */
  readonly started: boolean;
  /** Requested executable PID when observed; distinct from the scope launcher. */
  readonly targetPid: number | null;
  /** Actual target close code, never synthesized from a wrapper or launch error. */
  readonly exitCode: number | null;
  /** Actual target terminating signal, if reported before transport termination. */
  readonly signal: string | null;
  /** Missing executable, permission or transport failure diagnostic. */
  readonly error: string | null;
  /** Original stop condition; stopped executions cannot establish a passing verdict. */
  readonly stopped: ProcessCaptureStop | null;
  /** Bounded UTF-8 standard output. */
  readonly stdout: string;
  /** Bounded UTF-8 standard error. */
  readonly stderr: string;
  /** Whether output exceeded the capture limit. */
  readonly outputTruncated: boolean;
  /** Total wall time including cleanup, which may exceed the execution deadline. */
  readonly durationMs: number;
  /** Actual selected launcher mode; does not establish observed memory containment. */
  readonly mode: 'systemd' | 'pgid';
  /** Exact scope name, where the launcher selected systemd. */
  readonly unitName?: string;
  /** Only a finite kernel ceiling observed inside the exact owned scope establishes this claim. */
  readonly nativeMemory: 'unverified' | 'observed-cgroup';
  /** Present only after validated pre-target observation of requested hard limits. */
  readonly resourceLimits?: ProcessCaptureResourceObservation;
  /** POSIX group cleanup covers members, not descendants that deliberately escape it. */
  readonly cleanupScope: 'process-group' | 'direct-child';
  /** Returned only after the owned transport emitted close; not a claim about escaped descendants. */
  readonly transportClosed: true;
  /** Whether the transport observed the requested target close before stopping. */
  readonly targetCloseObserved: boolean;
  /** Exact observed cleanup evidence, distinct from mere absence of an error. */
  readonly cleanupObservation:
    | 'scope-terminal'
    | 'process-group-absent'
    | 'process-group-signalled'
    | 'unverified';
  /** Cleanup failures remain visible; no successful cleanup claim is inferred from exit. */
  readonly cleanupErrors: readonly string[];
}
