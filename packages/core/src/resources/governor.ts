/**
 * ResourceGovernor — Never-OOM class-based admission (T11999, Epic T11992).
 *
 * Admits resource-intensive work through priority classes whose slot budgets
 * are computed at acquire time from host memory + memory-pressure (PSI). A
 * denial returns a structured, retryable {@link ResourceDeferral} — never a
 * silent drop, never a crash. Existing grants are NEVER revoked.
 *
 * Three modes (verbatim writer-lease shape, `writer-lease.ts` `resolveLeaseMode`):
 * - `supervisor` — defer to the Rust `cleo-supervisor` `resource_admit` verb.
 *   Demotes to `local` (log-once) until the IPC client is wired — a
 *   dead/absent arbiter must never deadlock work.
 * - `local` — DEFAULT, daemon-off. Per-class slot directories under
 *   `getCleoHome()/locks/resource-<class>/` arbitrated by `proper-lockfile`
 *   (crash-stale auto-release ⇒ genuinely cross-process without a daemon),
 *   plus a point-sample of the {@link ResourceMonitor} taken INSIDE acquire.
 * - `off` — pure pass-through.
 *
 * `interactive-cli` is NEVER gated. The heavy classes (`test-run`,
 * `scoped-build`, `full-build`) are not slot classes any more: they are
 * admitted by the admission ledger (`admission-ledger.ts`, T13133), one byte
 * budget and one FIFO queue shared with evidence runs, gated by memory
 * pressure (T13127) and re-entrant for nested runs. The governor delegates to
 * it, so there is one admission point for heavy work.
 *
 * A local slot whose holder process is provably gone is reaped at once instead
 * of waiting out the 10 min stale timeout (T12963), as the tool semaphore does
 * for its slots (gh#1222).
 *
 * @task T11999
 * @task T12963
 * @task T13127
 * @task T13133
 * @epic T11992
 * @adr resource-governor-never-oom-architecture §3.4
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { availableParallelism, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  AdmissionResult,
  ExternalPressureDetails,
  GovernorMode,
  MemoryConsumer,
  ResourceClass,
  ResourceDeferral,
  ResourceGrant,
} from '@cleocode/contracts';
import { DEFAULT_RESOURCE_RETRY_AFTER_MS } from '@cleocode/contracts/resource-governor.js';
import { getLogger } from '../logger.js';
import { getCleoHome } from '../paths.js';
import {
  _resetAdmissionLedgerForTest,
  type AdmissionIoError,
  admissionCapacityBytes,
  admissionCostBytes,
  admissionIoError,
  admit,
  budgetShare,
  describeAdmissionIoError,
  externalPressureDetails,
  footprintForClass,
  isLedgerClass,
  readLedger,
} from './admission-ledger.js';
import type { AgentSessionLease } from './agent-lease.js';
import type { ResourceSample } from './backend.js';
import { renewInvokingSessionClaims } from './claim-keepalive.js';
import { pressureScore, ResourceMonitor } from './monitor.js';
import {
  _resetMemoryGateForTest,
  checkMemoryGate,
  criticalMemoryReading,
  evaluateMemoryGate,
  externalPressureFix,
  isCriticalMemoryForLight,
  LIGHT_PRESSURE_MIN_RECLAIMABLE_BYTES,
  type MemoryGateReporter,
} from './pressure-gate.js';
import { parentRunJob } from './run-admission.js';
import { _resetSlotHolderStateForTest, describeSlotHolders, lockSlot } from './slot-holder.js';
import {
  resolveSupervisorSocketPath,
  sendResourceAdmit,
  sendResourceRelease,
} from './supervisor-admit.js';
import {
  aggregateMemoryConsumers,
  TOP_MEMORY_COUNT,
  topMemoryConsumers,
  withProjects,
} from './top-memory.js';

let _log: ReturnType<typeof getLogger> | null = null;
function log(): ReturnType<typeof getLogger> {
  if (_log === null) _log = getLogger('resource-governor');
  return _log;
}

// ---------------------------------------------------------------------------
// Mode resolution (mirrors writer-lease.ts:192)
// ---------------------------------------------------------------------------

let _cachedMode: GovernorMode | null = null;
let _supervisorDegradeLogged = false;

/**
 * Resolve the governor mode from `CLEO_RESOURCES_MODE`, once per process.
 * Unknown / unset values resolve to `'local'` — the production-safe default
 * while the supervisor daemon is disabled.
 *
 * @task T11999
 */
export function resolveGovernorMode(): GovernorMode {
  if (_cachedMode !== null) return _cachedMode;
  const raw = process.env.CLEO_RESOURCES_MODE;
  _cachedMode = raw === 'supervisor' || raw === 'local' || raw === 'off' ? raw : 'local';
  return _cachedMode;
}

/**
 * Log (once) that `supervisor` mode degraded to the local slot engine because
 * the arbiter was unreachable — a dead/absent supervisor must never deadlock
 * work (T12001). Mirrors the writer-lease degrade-once behaviour.
 */
function logSupervisorDegradeOnce(reason: string): void {
  if (_supervisorDegradeLogged) return;
  _supervisorDegradeLogged = true;
  log().info(
    `CLEO_RESOURCES_MODE=supervisor but the arbiter is unreachable (${reason}); ` +
      'degrading to local-mode admission for the process lifetime.',
  );
}

/**
 * Reset cached process-global state (mode + degrade flag). Tests only.
 * @internal
 */
export function _resetGovernorStateForTest(): void {
  _cachedMode = null;
  _supervisorDegradeLogged = false;
  _resetSlotHolderStateForTest();
  _resetMemoryGateForTest();
  _resetAdmissionLedgerForTest();
}

// ---------------------------------------------------------------------------
// Budget computation — f(totalRAM, MemAvailable, PSI)
// ---------------------------------------------------------------------------

/** Tunables for budget computation. All optional; sane defaults applied. */
export interface BudgetOptions {
  /**
   * The `agent-session` budget (`resources.agentSession.maxSessions`, T14227,
   * T14283): how many spawned sessions hold a lease at once.
   * @defaultValue `max(1, cpus - 2)`
   */
  readonly agentMaxSessions?: number;
  /** `some avg10` (pp) above which background work is refused. Default 10. */
  readonly holdSomeAvg10?: number;
  /** `some avg10` (pp) above which db-heavy work is refused. Default 25. */
  readonly floorSomeAvg10?: number;
  /** Override CPU count (tests). Default {@link availableParallelism}. */
  readonly cpuCount?: number;
  /** Override total RAM bytes (tests). Default {@link totalmem}. */
  readonly totalMemBytes?: number;
}

/** Extract `some avg10` (0–100) from a sample; 0 when unavailable. */
function someAvg10(sample: ResourceSample): number {
  // T12981: memory or CPU, whichever is worse (CPU rescaled to this scale).
  return pressureScore(sample);
}

/** Memory `some avg10` (0–100) alone; 0 when unavailable. */
function memorySomeAvg10(sample: ResourceSample): number {
  return (sample.globalPressure?.some ?? sample.slicePressure?.some)?.avg10 ?? 0;
}

/**
 * Classes whose budget CPU saturation may narrow: the multi-process heavy runs,
 * where piling more workers onto saturated cores only slows every one of them.
 * Every other class is budgeted on memory alone (T13170): CPU saturation slows
 * work, it cannot exhaust memory, which is what the governor exists to
 * prevent. On macOS the CPU signal is the load average (T12981), which reads a
 * busy but healthy machine (a CI runner under vitest, a Mac running agents) as
 * `backoff`; gating db-heavy on it skipped the sentient tick and exodus.
 */
const CPU_NARROWED_CLASSES: ReadonlySet<ResourceClass> = new Set<ResourceClass>([
  'test-run',
  'scoped-build',
]);

/** The pressure a class's budget is computed from, and its label for a deferral reason. */
function budgetSignal(
  cls: ResourceClass,
  sample: ResourceSample,
): { readonly value: number; readonly label: string } {
  if (CPU_NARROWED_CLASSES.has(cls)) {
    const value = someAvg10(sample);
    return { value, label: `some avg10=${value.toFixed(1)}` };
  }
  const value = memorySomeAvg10(sample);
  return { value, label: `memory some avg10=${value.toFixed(1)}` };
}

/**
 * Compute the slot budget for a class given a point-sample.
 *
 * - `interactive-cli` → `Infinity` (never gated).
 * - `test-run` / `scoped-build` / `full-build` → admitted by the admission
 *   ledger in bytes (T13133); the number here is a count view of that budget:
 *   how many default-footprint runs it holds under the current pressure share
 *   (`0` while the memory gate refuses, `1` when CPU-saturated, half at hold,
 *   at least `1` otherwise).
 * - `agent-session` → `resources.agentSession.maxSessions`, default `max(1, cpus−2)`
 *   (T14283): a count of leases, never memory. Free memory already excludes
 *   the sessions it would count, and memory outside CLEO drove it to 1; only
 *   critical memory vetoes a spawn ({@link takeAgentSessionLease}).
 * - `llm-call` → `max(1, cpus−2)` (primarily gated by the llm-queue elsewhere).
 * - `db-heavy` → `1`, deferred (→0) under `backoff`-level MEMORY pressure.
 * - `background-autonomous` → `1` only when MEMORY pressure is `ok`, else `0`.
 *
 * Only `test-run`/`scoped-build` count CPU saturation (the combined
 * {@link pressureScore}); every other class is budgeted on memory alone
 * (T13170), so a busy machine never defers a store migration or the sentient
 * tick.
 *
 * @adr resource-governor-never-oom-architecture §3.4 (budgets)
 */
export function computeClassBudget(
  cls: ResourceClass,
  sample: ResourceSample,
  opts: BudgetOptions = {},
): number {
  if (cls === 'interactive-cli') return Number.POSITIVE_INFINITY;

  const cpus = Math.max(1, opts.cpuCount ?? availableParallelism());
  const totalBytes = opts.totalMemBytes ?? totalmem();
  const hold = opts.holdSomeAvg10 ?? 10;
  const floor = opts.floorSomeAvg10 ?? 25;
  const some = budgetSignal(cls, sample).value;
  const fullStall = sample.globalPressure?.full?.avg10 ?? sample.slicePressure?.full?.avg10 ?? 0;
  const backoff = some > floor || fullStall > 10;

  if (isLedgerClass(cls)) {
    const share = budgetShare(sample, evaluateMemoryGate(sample, false).refuse);
    if (share === 'none') {
      if (cls === 'light') {
        const reclaimable = sample.darwinMemory?.reclaimableBytes ?? sample.memAvailableBytes;
        return !isCriticalMemoryForLight(sample) &&
          reclaimable !== null &&
          reclaimable >= LIGHT_PRESSURE_MIN_RECLAIMABLE_BYTES
          ? 1
          : 0;
      }
      return 0;
    }
    if (share === 'one') return 1;
    const capacity = admissionCapacityBytes(totalBytes);
    const footprint = Math.min(footprintForClass(cls, totalBytes), capacity);
    const budget = share === 'half' ? capacity / 2 : capacity;
    return Math.max(1, Math.floor(budget / footprint));
  }

  switch (cls) {
    case 'agent-session':
      return opts.agentMaxSessions ?? Math.max(1, cpus - 2);
    case 'llm-call':
      return Math.max(1, cpus - 2);
    case 'db-heavy':
      return backoff ? 0 : 1;
    case 'background-autonomous':
      return some > hold || fullStall > 5 ? 0 : 1;
    default:
      return 1;
  }
}

/**
 * The config key that sets the `agent-session` budget (T14227, T14283), at
 * project and global scope. Unset, the budget is `max(1, cpus - 2)`.
 */
export const AGENT_SESSION_CONFIG_KEYS = {
  maxSessions: 'resources.agentSession.maxSessions',
} as const;

/**
 * Keys that set the old memory formula of the `agent-session` budget: accepted
 * and ignored, with a deprecation note, for one release (T14283).
 */
export const IGNORED_AGENT_SESSION_KEYS = [
  'resources.agentSession.estRamMb',
  'resources.agentSession.headroomMb',
] as const;

let ignoredKeysNoted = false;

/** The configured budget and the ignored keys a project's config sets. */
async function readAgentSessionConfig(projectRoot: string): Promise<{
  readonly agentMaxSessions?: number;
  readonly ignoredKeys: readonly string[];
}> {
  try {
    const { getConfigValue } = await import('../config/registry.js');
    const [maxSessions, ...ignored] = await Promise.all(
      [AGENT_SESSION_CONFIG_KEYS.maxSessions, ...IGNORED_AGENT_SESSION_KEYS].map((key) =>
        getConfigValue<number>(key, { projectRoot }),
      ),
    );
    const ignoredKeys = IGNORED_AGENT_SESSION_KEYS.filter((_, i) => ignored[i] !== undefined);
    return typeof maxSessions === 'number' && Number.isInteger(maxSessions) && maxSessions >= 1
      ? { agentMaxSessions: maxSessions, ignoredKeys }
      : { ignoredKeys };
  } catch {
    return { ignoredKeys: [] };
  }
}

/**
 * The `agent-session` budget a project's config sets (T14227, T14283):
 * `resources.agentSession.maxSessions` when it holds an integer of at least 1;
 * otherwise none, so the default applies. A config that still sets the old
 * memory keys gets one deprecation line on stderr per process; they are
 * ignored.
 *
 * @param projectRoot - The project whose merged global + project config to read.
 * @param note - Where the deprecation line goes. @defaultValue stderr
 * @returns The configured budget options.
 * @task T14227
 * @task T14283
 */
export async function agentSessionBudgetConfig(
  projectRoot: string,
  note: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): Promise<Pick<BudgetOptions, 'agentMaxSessions'>> {
  const { ignoredKeys, ...config } = await readAgentSessionConfig(projectRoot);
  if (ignoredKeys.length > 0 && !ignoredKeysNoted) {
    ignoredKeysNoted = true;
    note(
      `[cleo] ${ignoredKeys.join(' and ')} ${ignoredKeys.length === 1 ? 'is' : 'are'} ignored ` +
        `(deprecated, T14283): the agent-session budget is ${AGENT_SESSION_CONFIG_KEYS.maxSessions} ` +
        '(default cpus - 2), and only critical memory stops a spawn.',
    );
  }
  return config;
}

/** Forget the deprecation note. Tests only. @internal */
export function _resetAgentSessionConfigNoteForTest(): void {
  ignoredKeysNoted = false;
}

/** What `cleo doctor tool-locks` reports about the `agent-session` budget (T14227). */
export interface AgentSessionBudgetStatus {
  /** Spawned sessions the budget admits now. */
  readonly budget: number;
  /** Live agent-session leases, and the tasks holding them. */
  readonly leases: number;
  readonly leaseTasks: readonly string[];
  /** The inputs in force; `configured` names those a config key set. */
  readonly inputs: {
    readonly maxSessions: number | null;
    readonly cpus: number;
  };
  readonly configured: {
    readonly maxSessions: boolean;
  };
  /** The config key that sets it. */
  readonly keys: typeof AGENT_SESSION_CONFIG_KEYS;
  /** Deprecated keys the config still sets, which are ignored (T14283). */
  readonly ignoredKeys: readonly string[];
}

/**
 * The `agent-session` budget for a project with its inputs and live leases
 * (T14227), as `orchestrate spawn` computes it.
 *
 * @param projectRoot - The project whose config sets the budget.
 * @param opts - A pressure sample to use (tests); sampled when absent.
 * @returns The budget, its inputs and the leases holding it.
 * @task T14227
 */
export async function agentSessionBudgetStatus(
  projectRoot: string,
  opts: { readonly sample?: ResourceSample } = {},
): Promise<AgentSessionBudgetStatus> {
  const { ignoredKeys, ...config } = await readAgentSessionConfig(projectRoot);
  const sample = opts.sample ?? (await new ResourceMonitor().sample());
  const { liveAgentLeases } = await import('./agent-lease.js');
  const leases = liveAgentLeases();
  return {
    budget: computeClassBudget('agent-session', sample, config),
    leases: leases.length,
    leaseTasks: leases.map((l) => l.taskId),
    inputs: {
      maxSessions: config.agentMaxSessions ?? null,
      cpus: Math.max(1, availableParallelism()),
    },
    configured: { maxSessions: config.agentMaxSessions !== undefined },
    keys: AGENT_SESSION_CONFIG_KEYS,
    ignoredKeys,
  };
}

/**
 * The config key an at-capacity `agent-session` deferral names, with the value
 * in force (T14227, T14283), so the operator raises the budget with a setting.
 */
function agentSessionKeysHint(opts: BudgetOptions): string {
  return `; raise it with ${AGENT_SESSION_CONFIG_KEYS.maxSessions} (now ${opts.agentMaxSessions ?? 'unset: cpus - 2'})`;
}

/** Most lease holders a deferral names. */
const NAMED_HOLDERS = 5;

/** Who holds the spawned-session slots, for how long, and when the next one is freed (T15947). */
async function agentLeaseHoldersHint(): Promise<string> {
  const { agentLeaseFreesAtMs, liveAgentLeases } = await import('./agent-lease.js');
  const now = Date.now();
  const leases = liveAgentLeases(now).sort((a, b) => a.takenAtMs - b.takenAtMs);
  if (leases.length === 0) return '';
  const minutes = (ms: number): number => Math.max(0, Math.round(ms / 60_000));
  const names = leases
    .slice(0, NAMED_HOLDERS)
    .map((l) => `${l.taskId} (${l.sessionId ?? 'starting'}, ${minutes(now - l.takenAtMs)} min)`);
  if (leases.length > NAMED_HOLDERS) names.push(`${leases.length - NAMED_HOLDERS} more`);
  const next = new Date(Math.min(...leases.map(agentLeaseFreesAtMs))).toISOString();
  return `; held by ${names.join(', ')}; the next slot is freed at ${next}, or when a session ends, unless its session renews it`;
}

// ---------------------------------------------------------------------------
// Local-mode slot engine (classes outside the admission ledger)
// ---------------------------------------------------------------------------

/**
 * Machine-wide slot directory for a class, under
 * `getCleoHome()/locks/resource-<class>/`. Shared across projects, worktrees,
 * and PIDs — exactly like the tool semaphore.
 */
export function governorSlotDir(cls: ResourceClass): string {
  return join(getCleoHome(), 'locks', `resource-${cls}`);
}

function ensureSlotFiles(dir: string, count: number): string[] {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const paths: string[] = [];
  for (let i = 0; i < count; i++) {
    const p = join(dir, `slot-${i}.lock`);
    if (!existsSync(p)) writeFileSync(p, '', { flag: 'a' });
    paths.push(p);
  }
  return paths;
}

// The slot timing constants live with the slot locks (T12963); re-exported
// for existing importers.
export { SLOT_LOCK_STALE_MS, SLOT_LOCK_UPDATE_MS } from './slot-holder.js';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** An ungated grant (no slot held, `slot: -1`): `off` mode, `interactive-cli`, a nested run, fail-open. */
export function passThroughGrant(cls: ResourceClass): ResourceGrant {
  return {
    deferred: false,
    class: cls,
    slot: -1,
    acquiredAtMs: Date.now(),
    release: async () => {},
  };
}

function deferral(cls: ResourceClass, reason: string, retryAfterMs: number): ResourceDeferral {
  return { deferred: true, class: cls, retryAfterMs, reason };
}

/** Why the governor could not keep its state: the errno code and the path, when known. */
export type GovernorIoError = AdmissionIoError;

/**
 * The code and path of an error that means "the governor cannot keep state here" (a sandbox that
 * blocks writes to the CLEO home, a read-only or full disk, a broken CLEO home), or null for any
 * other error, which is a bug and must not be hidden. The same rule as the admission ledger's.
 *
 * @param err - a caught error.
 */
export function governorIoError(err: unknown): GovernorIoError | null {
  return admissionIoError(err);
}

/**
 * Run an admission, failing OPEN when the governor cannot write its state
 * ({@link governorIoError}): the work proceeds ungated with a
 * {@link passThroughGrant}, and `ungoverned` says why. A sandboxed or
 * read-only CLEO home must never turn into a deferral that never clears.
 * Any other error is a bug and propagates.
 *
 * @example
 * ```ts
 * const { admission, ungoverned } = await admitFailOpen('agent-session', () =>
 *   governor.tryAcquire('agent-session'),
 * );
 * ```
 */
export async function admitFailOpen(
  cls: ResourceClass,
  acquire: () => Promise<AdmissionResult>,
): Promise<{ readonly admission: AdmissionResult; readonly ungoverned: GovernorIoError | null }> {
  try {
    return { admission: await acquire(), ungoverned: null };
  } catch (err) {
    const io = governorIoError(err);
    if (io === null) throw err;
    return { admission: passThroughGrant(cls), ungoverned: io };
  }
}

/**
 * Take an `agent-session` lease for a packet spawn (T14133). A slot is
 * acquired as the write guard, the live leases are counted again while it is
 * held (another spawn may have written one since the budget was computed),
 * the lease is written only when that count is still under the budget, and
 * the slot is released. Call it before any claim or worktree exists.
 *
 * A task that already holds a live lease (a `--resume`, or a re-spawn of a
 * task still being worked) reuses it, renewed: it never takes a second slot,
 * and is never refused because its own lease fills the budget.
 *
 * @param taskId - The task being spawned.
 * @param projectRoot - Its project.
 * @param ttlMs - How long the lease lasts unless renewed (the claim lease length).
 * @param opts - Budget inputs (tests inject a pressure sample and host size).
 * @returns The lease and whether it was reused (`lease: null` when the
 *   governor is ungated or cannot write its state: the spawn proceeds
 *   ungoverned), or the deferral to return as a retryable refusal.
 */
export async function takeAgentSessionLease(
  taskId: string,
  projectRoot: string,
  ttlMs: number,
  opts: AcquireOptions = {},
): Promise<
  | { readonly lease: AgentSessionLease | null; readonly reused: boolean }
  | {
      readonly deferral: ResourceDeferral;
      /**
       * Set when critical memory, not the lease count, refused it (T14283): the
       * caller reports E_RESOURCE_EXTERNAL_PRESSURE naming these programs.
       */
      readonly externalPressure?: ExternalPressureDetails;
    }
> {
  // Loaded here, not at module load: only spawns and admission read leases (gate 39).
  const {
    isAgentLeaseProcessGone,
    liveAgentLeases,
    NO_PROCESS,
    updateAgentLease,
    writeAgentLease,
  } = await import('./agent-lease.js');
  // T14154: leases store an absolute root, so a removed project can be detected.
  const root = resolve(projectRoot);
  const held = liveAgentLeases().find((l) => l.taskId === taskId && l.projectRoot === root);
  if (held !== undefined) {
    const renewed = updateAgentLease(held.id, (cur) => ({
      ...cur,
      // The worker being started has recorded no process yet (T15947).
      ...(isAgentLeaseProcessGone(cur) ? { ...NO_PROCESS, procProbed: false } : {}),
      expiresAtMs: Math.max(cur.expiresAtMs, Date.now() + ttlMs),
    }));
    return { lease: renewed ?? held, reused: true };
  }
  const sample = opts.sample ?? (await (opts.monitor ?? new ResourceMonitor()).sample());
  const reading = resolveGovernorMode() === 'off' ? null : criticalMemoryReading(sample);
  // The critical-memory veto has its own criterion, independent of the heavy gate's latch.
  if (reading !== null) {
    const top = opts.topMemory ?? (() => topMemoryConsumers(TOP_MEMORY_COUNT * 5));
    const listed = (top() ?? []).filter((p) => p.pid !== process.pid);
    // Name each one's project (T14206); an injected list holds no real pids.
    const named = opts.topMemory === undefined ? withProjects(listed) : listed;
    const processes = aggregateMemoryConsumers(named, TOP_MEMORY_COUNT);
    const details = externalPressureDetails(
      { ...reading, topConsumers: { sampledAtMs: Date.now(), processes } },
      0,
    );
    return {
      deferral: deferral(
        'agent-session',
        `memory is critical: ${externalPressureFix(details)}`,
        DEFAULT_RESOURCE_RETRY_AFTER_MS,
      ),
      externalPressure: details,
    };
  }
  const { admission, ungoverned } = await admitFailOpen('agent-session', () =>
    governor.tryAcquire('agent-session', { ...opts, sample }),
  );
  if (admission.deferred) return { deferral: admission };
  try {
    if (ungoverned !== null || resolveGovernorMode() === 'off')
      return { lease: null, reused: false };
    const budget = computeClassBudget('agent-session', sample, opts);
    const leases = liveAgentLeases().length;
    if (Number.isFinite(budget) && leases >= budget) {
      return {
        deferral: deferral(
          'agent-session',
          `class 'agent-session' is at capacity: ${leases} spawned session lease(s) hold the budget of ${budget}${await agentLeaseHoldersHint()}${agentSessionKeysHint(opts)}`,
          DEFAULT_RESOURCE_RETRY_AFTER_MS,
        ),
      };
    }
    const now = Date.now();
    const lease: AgentSessionLease = {
      id: randomUUID(),
      taskId,
      projectRoot: root,
      sessionId: null,
      takenAtMs: now,
      expiresAtMs: now + ttlMs,
    };
    try {
      writeAgentLease(lease);
    } catch (err) {
      if (governorIoError(err) === null) throw err;
      return { lease: null, reused: false };
    }
    return { lease, reused: false };
  } finally {
    await admission.release().catch(() => {
      // Idempotent: the slot was only the lease's write guard.
    });
  }
}

let _supervisorHolderSeq = 0;

/**
 * A process-unique holder id for a supervisor `resource_admit`, so each acquire
 * is a distinct slot (matched 1:1 by its `release`). `pid` scopes the holder to
 * this process; the sequence distinguishes concurrent holds of the same class.
 */
function supervisorHolderId(cls: ResourceClass): string {
  _supervisorHolderSeq += 1;
  return `${process.pid}:${cls}:${_supervisorHolderSeq}`;
}

/** Options for {@link ResourceGovernor.acquire}. */
export interface AcquireOptions extends BudgetOptions {
  /**
   * When `false`, a single non-blocking pass — returns a {@link ResourceDeferral}
   * immediately if no slot is free (admission semantics; spawn/wave clamp).
   * When `true` (default), polls until a slot frees or `timeoutMs` elapses
   * (queue semantics; heavy ops). On timeout, returns a deferral. A zero
   * budget (pressure) defers at once.
   */
  readonly blocking?: boolean;
  /** Max wall-clock to wait in blocking mode (ms). Default 3_600_000. */
  readonly timeoutMs?: number;
  /** Poll interval in blocking mode (ms). Default 200. */
  readonly pollMs?: number;
  /**
   * Inject a pre-taken sample (tests, or to avoid re-sampling). When omitted,
   * a fresh point-sample is taken inside acquire.
   */
  readonly sample?: ResourceSample;
  /** Inject a monitor (tests). Default a fresh {@link ResourceMonitor}. */
  readonly monitor?: ResourceMonitor;
  /**
   * Told when a blocking acquire waits on the memory gate, and when that wait
   * ends in an admission (T13127).
   */
  readonly memoryPressure?: MemoryGateReporter;
  /**
   * The host's largest memory users, listed when critical memory vetoes a
   * spawn (T14283). @defaultValue {@link topMemoryConsumers}
   */
  readonly topMemory?: () => readonly MemoryConsumer[] | null;
}

/**
 * Admit a ledger class (`test-run`, `scoped-build`, `full-build`) through the
 * admission ledger, as a governor {@link AdmissionResult}.
 */
async function admitThroughLedger(
  cls: ResourceClass,
  opts: AcquireOptions,
): Promise<AdmissionResult> {
  const fixed = opts.sample;
  const monitor = opts.monitor;
  const out = await admit(
    {
      label: `class:${cls}`,
      footprintBytes: footprintForClass(cls, opts.totalMemBytes),
      ...(cls === 'light' ? { boundedLight: true } : {}),
    },
    {
      wait: opts.blocking ?? true,
      timeoutMs: opts.timeoutMs ?? 3_600_000,
      ...(opts.pollMs !== undefined ? { pollMs: opts.pollMs } : {}),
      ...(opts.totalMemBytes !== undefined
        ? { capacityBytes: admissionCapacityBytes(opts.totalMemBytes) }
        : {}),
      ...(fixed
        ? { sample: async () => fixed }
        : monitor
          ? { sample: () => monitor.sample() }
          : {}),
      ...(opts.memoryPressure ? { memoryPressure: opts.memoryPressure } : {}),
      // T13492: a queued `cleo run --wait` keeps its own session's claims alive.
      keepAlive: () => renewInvokingSessionClaims(),
    },
  );
  if (!out.admitted) {
    return {
      ...deferral(
        cls,
        out.refusal.holders.length > 0
          ? `${out.refusal.reason}; held by ${out.refusal.holders.join(' | ')}`
          : out.refusal.reason,
        out.refusal.retryAfterMs,
      ),
      ...(out.refusal.memoryPressure ? { memoryPressure: out.refusal.memoryPressure } : {}),
    };
  }
  const { grant } = out;
  if (grant.ungoverned) {
    // Same contract as a local slot dir that cannot be written: callers fail open.
    const err: NodeJS.ErrnoException = new Error(describeAdmissionIoError(grant.ungoverned));
    err.code = grant.ungoverned.code;
    if (grant.ungoverned.path) err.path = grant.ungoverned.path;
    throw err;
  }
  return {
    deferred: false,
    class: cls,
    slot: grant.id === null ? -1 : 0,
    acquiredAtMs: Date.now(),
    release: () => grant.release(),
  };
}

/**
 * The Never-OOM admission gate. Stateless wrapper over the mode-resolved
 * backend (local slot dirs today; supervisor IPC when wired). Construct once
 * and share, or use the module-level {@link governor} singleton.
 */
export class ResourceGovernor {
  /**
   * Acquire one slot of `cls`. Returns a {@link ResourceGrant} on success or a
   * {@link ResourceDeferral} on denial. Never throws for admission control;
   * only genuinely unexpected I/O errors propagate.
   *
   * Only a held lock (`ELOCKED`) counts as a busy slot. Any other lock error
   * (EACCES from a sandbox that can't write the slot dir, EROFS, ENOSPC…) is
   * thrown once a pass found no free slot, never read as "busy": a slot that
   * can never be taken would otherwise defer every caller until it times out
   * (#1777 round 8, R8-1). Callers fail open with {@link admitFailOpen}.
   */
  async acquire(cls: ResourceClass, opts: AcquireOptions = {}): Promise<AdmissionResult> {
    // Ungated fast paths: off mode + interactive-cli are pure pass-through.
    const mode = resolveGovernorMode();
    if (mode === 'off' || cls === 'interactive-cli') {
      return passThroughGrant(cls);
    }
    // T13133: test, build and full-build runs share the admission ledger's
    // one byte budget and FIFO queue; its re-entrancy covers nested runs.
    if (isLedgerClass(cls)) return admitThroughLedger(cls, opts);
    // Inside a running `cleo run` job (e.g. `cleo run -- cleo verify`), the
    // job's slot already covers this process tree: waiting for another slot
    // of a budget-1 class would wait on ourselves (#1777 round 3, M-2). The
    // env var only says "look"; parentRunJob's group + start-time check is
    // what decides, so setting it by hand grants nothing.
    // Only a parent holding THIS class covers it (#1777 round 4, MED-1).
    if (process.env.CLEO_RUN_CLASS !== undefined && parentRunJob({ pid: process.pid, cls })) {
      return passThroughGrant(cls);
    }

    const sample = opts.sample ?? (await (opts.monitor ?? new ResourceMonitor()).sample());
    // T14133: spawned sessions hold their slots through leases, not processes.
    const leases = await heldLeases(cls);
    const budget = computeClassBudget(cls, sample, opts) - leases;

    if (!Number.isFinite(budget)) return passThroughGrant(cls);
    if (budget <= 0) {
      // Name the signal the budget was computed from (T13158, T13170).
      return deferral(
        cls,
        (leases > 0
          ? `class '${cls}' is at capacity: ${leases} spawned session lease(s) hold the budget of ${budget + leases} (${budgetSignal(cls, sample).label})`
          : `class '${cls}' budget is 0 under current pressure (${budgetSignal(cls, sample).label})`) +
          (cls === 'agent-session'
            ? (await agentLeaseHoldersHint()) + agentSessionKeysHint(opts)
            : ''),
        DEFAULT_RESOURCE_RETRY_AFTER_MS,
      );
    }

    // Supervisor mode (T12001): route the count enforcement through the central
    // Rust arbiter so heavy ops are bounded machine-wide. The client computes the
    // budget (above) from its local pressure sample; the supervisor enforces the
    // in-flight COUNT. An unreachable supervisor degrades to the local slot
    // engine below — never a deadlock.
    if (mode === 'supervisor') {
      const viaSupervisor = await this.acquireViaSupervisor(cls, Math.floor(budget));
      if (viaSupervisor !== null) return viaSupervisor;
    }

    const dir = governorSlotDir(cls);
    const slots = ensureSlotFiles(dir, budget);
    const blocking = opts.blocking ?? true;
    const timeoutMs = opts.timeoutMs ?? 3_600_000;
    const pollMs = opts.pollMs ?? 200;
    const startedAt = Date.now();

    do {
      // Re-shuffle each pass so concurrent acquirers don't collide on slot 0.
      const order = shuffledIndices(slots.length);
      let lockError: { readonly err: unknown } | null = null;
      for (const idx of order) {
        const path = slots[idx];
        if (!path) continue;
        try {
          // T12963: a busy slot whose holder is provably dead is reaped here.
          const release = await lockSlot(path, cls);
          if (release) {
            return { deferred: false, class: cls, slot: idx, acquiredAtMs: Date.now(), release };
          }
        } catch (err) {
          // Anything but a held lock is not "busy" (#1777 round 8, R8-1).
          lockError ??= { err };
        }
      }
      if (lockError !== null) throw lockError.err;
      if (!blocking) break;
      await sleep(pollMs);
    } while (Date.now() - startedAt < timeoutMs);

    return deferral(
      cls,
      `class '${cls}' is at capacity (${budget} slot(s)); ` +
        (blocking ? `timed out after ${timeoutMs}ms` : 'no slot free') +
        describeSlotHolders(slots),
      Math.min(pollMs * 4, DEFAULT_RESOURCE_RETRY_AFTER_MS),
    );
  }

  /**
   * Route an admission through the supervisor's central `resource_admit` verb.
   * Returns a grant (whose `release` calls `resource_release`) or a deferral, or
   * `null` when the supervisor is unreachable so the caller degrades to the
   * local slot engine. Never throws — a dead arbiter never deadlocks work.
   *
   * @task T12001
   */
  private async acquireViaSupervisor(
    cls: ResourceClass,
    budget: number,
  ): Promise<AdmissionResult | null> {
    const socketPath = resolveSupervisorSocketPath();
    const holderId = supervisorHolderId(cls);
    const reply = await sendResourceAdmit(socketPath, cls, holderId, budget);
    if ('unavailable' in reply) {
      logSupervisorDegradeOnce(reply.reason);
      return null;
    }
    if (reply.disposition === 'deferred') {
      return deferral(
        cls,
        `class '${cls}' deferred by supervisor (budget ${budget})`,
        reply.retry_after_ms || DEFAULT_RESOURCE_RETRY_AFTER_MS,
      );
    }
    let released = false;
    return {
      deferred: false,
      class: cls,
      slot: 0,
      acquiredAtMs: Date.now(),
      release: async () => {
        if (released) return;
        released = true;
        await sendResourceRelease(socketPath, cls, holderId).catch(() => {
          // Best-effort: the arbiter reclaims the slot on process death anyway.
        });
      },
    };
  }

  /** Non-blocking single-pass acquire (admission semantics). */
  async tryAcquire(cls: ResourceClass, opts: AcquireOptions = {}): Promise<AdmissionResult> {
    return this.acquire(cls, { ...opts, blocking: false });
  }

  /**
   * Currently-grantable slot count for `cls` = budget − held. Held is the count
   * of slot files currently locked. `Infinity` for ungated classes.
   */
  async available(cls: ResourceClass, opts: AcquireOptions = {}): Promise<number> {
    if (resolveGovernorMode() === 'off' || cls === 'interactive-cli') {
      return Number.POSITIVE_INFINITY;
    }
    const sample = opts.sample ?? (await (opts.monitor ?? new ResourceMonitor()).sample());
    if (isLedgerClass(cls)) return ledgerRunsAvailable(cls, sample, opts);
    const budget = computeClassBudget(cls, sample, opts) - (await heldLeases(cls));
    if (!Number.isFinite(budget)) return Number.POSITIVE_INFINITY;
    if (budget <= 0) return 0;
    const held = await countHeldSlots(cls, budget);
    return Math.max(0, budget - held);
  }
}

function shuffledIndices(n: number): number[] {
  const order = Array.from({ length: n }, (_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const a = order[i];
    const b = order[j];
    if (a !== undefined && b !== undefined) {
      order[i] = b;
      order[j] = a;
    }
  }
  return order;
}

/**
 * How many more default-footprint runs of a ledger class the admission
 * ledger would admit now (read without its lock): the free share of the byte
 * budget under the current pressure, `1` when nothing is running and the
 * memory gate is open, `0` while it refuses.
 */
function ledgerRunsAvailable(
  cls: ResourceClass,
  sample: ResourceSample,
  opts: AcquireOptions,
): number {
  const totalBytes = opts.totalMemBytes ?? totalmem();
  const share = budgetShare(sample, checkMemoryGate(sample).refuse);
  if (share === 'none') return 0;
  const capacity = admissionCapacityBytes(totalBytes);
  const admitted = readLedger().filter((e) => e.state === 'admitted');
  if (admitted.length === 0) return Math.max(1, computeClassBudget(cls, sample, opts));
  if (share === 'one') return 0;
  const used = admitted.reduce((n, e) => n + admissionCostBytes(e, capacity), 0);
  const budget = share === 'half' ? capacity / 2 : capacity;
  const footprint = Math.min(footprintForClass(cls, totalBytes), capacity);
  return Math.max(0, Math.floor((budget - used) / footprint));
}

/**
 * Count how many of `budget` slots are currently held, by probing each with a
 * non-blocking lock. A successful probe-lock is released immediately — it never
 * holds the slot, so it cannot starve a real acquirer. A slot held by a dead
 * process is reaped, not counted (T12963).
 */
async function countHeldSlots(cls: ResourceClass, budget: number): Promise<number> {
  const dir = governorSlotDir(cls);
  if (!existsSync(dir)) return 0;
  const slots = ensureSlotFiles(dir, budget);
  let held = 0;
  for (const path of slots) {
    try {
      const release = await lockSlot(path, cls);
      if (release) await release();
      else held++;
    } catch {
      // Only a held lock is a holder; an unwritable slot dir is not (R8-1).
    }
  }
  return held;
}

/**
 * Slots of `cls` held by spawned sessions' leases (T14133): only
 * `agent-session` has them.
 */
async function heldLeases(cls: ResourceClass): Promise<number> {
  if (cls !== 'agent-session') return 0;
  const { liveAgentLeases } = await import('./agent-lease.js');
  return liveAgentLeases().length;
}

/** Count of slot files for a class (debug/introspection). */
export function slotFileCount(cls: ResourceClass): number {
  const dir = governorSlotDir(cls);
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).filter((f) => f.startsWith('slot-') && f.endsWith('.lock')).length;
}

/** Process-wide governor singleton. */
export const governor = new ResourceGovernor();
