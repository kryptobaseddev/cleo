/**
 * CLI Adapter for the CQRS Dispatch Layer.
 *
 * Provides dispatchFromCli() — the single entry point for all CLI commands
 * that route through the dispatch pipeline. Also exports getCliDispatcher()
 * for commands needing custom output handling.
 *
 * @epic T4820
 * @task T4818
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type * as DescribeOperation from '@cleocode/core/dispatch/describe-operation';
import { CleoError } from '@cleocode/core/errors';
import { hooks, RESPONSE_HOOK_BUDGET_MS } from '@cleocode/core/hooks/registry';
import type { HookDispatchOutcome } from '@cleocode/core/hooks/types';
import { pushWarning } from '@cleocode/core/output';
import { getProjectRoot } from '@cleocode/core/project-scope';
import { trackBackgroundOp } from '@cleocode/core/store/background-ops';
import type { GatewayHandler } from '@cleocode/runtime/gateway/dispatch';
import { createDispatchSpinner } from '../../cli/animation-bridge.js';
import { isDescribeMode } from '../../cli/describe-context.js';
import { getFormatContext } from '../../cli/format-context.js';
import { getIdempotencyKeyContext } from '../../cli/idempotency-context.js';
import { loadEsmSync } from '../../cli/lib/load-esm-sync.js';
import { settleThenExit } from '../../cli/lib/settle-then-exit.js';
import { type CliOutputOptions, cliError, cliOutput } from '../../cli/renderers/index.js';
import { Dispatcher } from '../dispatcher.js';
import { createLazyDomainHandlers } from '../domains/lazy.js';
import { createAudit } from '../middleware/audit.js';
import { createBudgetEnforcement } from '../middleware/budget-enforcement.js';
import { createClaimHeartbeat, isPureReadClaimOp } from '../middleware/claim-heartbeat.js';
import { createFieldFilter } from '../middleware/field-filter.js';
import { createIdempotency } from '../middleware/idempotency.js';
import { createLeaseRefusal } from '../middleware/lease-refusal.js';
import { createMutateMinimalEnvelope } from '../middleware/mutate-minimal-envelope.js';
import { createMviRecordProjection } from '../middleware/mvi-record-projection.js';
import { createSanitizer } from '../middleware/sanitizer.js';
import { createSessionResolver } from '../middleware/session-resolver.js';
import { createStoreWriteGuard } from '../middleware/store-write-guard.js';
import { createTaskV1Projection } from '../middleware/task-v1-projection.js';
import { createTelemetry } from '../middleware/telemetry.js';
import { createWriteActor } from '../middleware/write-actor.js';
import type { DispatchRequest, DispatchResponse, Gateway } from '../types.js';

/** Track optional hook work without delaying the command's response. */
function trackDeferredHook(work: Promise<void>): void {
  void trackBackgroundOp(work, undefined, { kind: 'best-effort' });
}

/** A hook dispatch that failed outright deferred nothing it can report. */
const NO_HOOK_DEFERRAL: HookDispatchOutcome = { deferred: [] };

/**
 * Tell the caller, in `meta.warnings`, which work-capture handlers did not
 * finish before the response (T14553). Their observations were spooled and
 * are written by a later capture; nothing was dropped.
 */
function reportDeferredHooks(...outcomes: readonly HookDispatchOutcome[]): void {
  const deferred = outcomes.flatMap((outcome) => outcome.deferred);
  if (deferred.length === 0) return;
  pushWarning({
    // @sync-invariant none:input-shape the warning only reports a deferred observation; the command already ran and nothing is rejected
    code: 'W_WORK_CAPTURE_DEFERRED',
    message:
      `work capture deferred (${deferred.join(', ')}): the brain writer lease stayed held past ` +
      `the ${RESPONSE_HOOK_BUDGET_MS} ms response budget; the observation is spooled and lands on a later capture.`,
  });
}

/** Canonical CLI exit codes for engine failures without an explicit numeric exit code. */
export const ERROR_CODE_TO_EXIT: Readonly<Record<string, number>> = {
  E_NOT_FOUND: 4,
  E_INVALID_INPUT: 2,
  E_FILE_ERROR: 3,
  E_DEPENDENCY: 5,
  E_VALIDATION: 6,
  E_GATE_RUN_FAILED: 6, // Typed acceptance failures use ExitCode.VALIDATION_ERROR.
  E_RETRYABLE: 7,
  E_CONFIG_ERROR: 8,
  E_PROJECT_MOVED: 9,
  E_PARENT_NOT_FOUND: 10,
  E_DEPTH_EXCEEDED: 11,
  E_SIBLING_LIMIT: 12,
  E_CIRCULAR_DEP: 14,
  E_INVALID_PARENT_TYPE: 13,
  E_ORPHAN_DETECTED: 15,
  E_HAS_CHILDREN: 16,
  E_TASK_COMPLETED: 17, // ExitCode.TASK_COMPLETED — canonical value from @cleocode/contracts
  E_HAS_DEPENDENTS: 19,
  E_CHECKSUM_MISMATCH: 20,
  E_CONFLICT: 23,
  E_SESSION_UNBOUND: 24,
  E_WORKTREE_LOCKED: 25,
  E_TASK_RENAMED: 26,
  E_GATE_ADMISSION_REFUSED: 28, // ExitCode.GATE_ADMISSION_REFUSED (T14536)
  E_TWIN_COLLAPSE_FAILED: 55,
  E_OBSERVE_NOT_STORED: 110, // ExitCode.OBSERVE_NOT_STORED (T13949)
  E_NEXUS_INDEX_STALE: 111, // ExitCode.NEXUS_INDEX_STALE (T14008)
  E_SESSION_EXISTS: 30,
  E_SESSION_NOT_FOUND: 31,
  E_SCOPE_CONFLICT: 32,
  E_ACTIVE_TASK_REQUIRED: 38,
  E_INVALID_OPERATION: 2,
  E_MISSING_PARAMS: 2,
  E_NO_HANDLER: 1,
  E_INTERNAL: 1,
  // T9796 — docs canon CI gate: violation = fail-build, invalid = tool-error.
  E_CANON_VIOLATION: 1,
  E_CANON_INVALID: 2,
};

// ---------------------------------------------------------------------------
// CAAMP skill library auto-registration
// ---------------------------------------------------------------------------

/**
 * Best-effort registration of the CAAMP skill library.
 *
 * Resolves the `@cleocode/skills` package via Node module resolution,
 * falling back to workspace monorepo path. Non-fatal: if the library
 * cannot be found, catalog-dependent operations (skills validate/dispatch/deps)
 * will return a helpful error instead of crashing.
 *
 * T13126: runs once per process, before the first operation that may need the
 * catalog (see {@link prepareCoreFor}), and loads `@cleocode/caamp` only then.
 * It used to run while the dispatcher was built, loading CAAMP (and its
 * skills-discovery stack) for every command, `cleo show` included.
 */
let caampLibraryReady: Promise<void> | null = null;
function ensureCaampLibrary(): Promise<void> {
  caampLibraryReady ??= registerCaampLibrary();
  return caampLibraryReady;
}

async function registerCaampLibrary(): Promise<void> {
  let caamp: typeof import('@cleocode/caamp');
  try {
    caamp = await import('@cleocode/caamp');
  } catch {
    return; // Non-fatal, as below.
  }
  const { catalog, registerSkillLibraryFromPath } = caamp;
  // Already registered (e.g. via `cleo init` or env var) — nothing to do
  if (catalog.isCatalogAvailable()) return;

  try {
    // Strategy 1: resolve @cleocode/skills via Node module resolution
    let skillsRoot: string | null = null;
    try {
      const req = createRequire(import.meta.url);
      const skillsPkgJson = req.resolve('@cleocode/skills/package.json');
      const candidate = dirname(skillsPkgJson);
      if (existsSync(join(candidate, 'skills', 'manifest.json'))) {
        skillsRoot = candidate;
      }
    } catch {
      // Not resolvable — try fallback
    }

    // Strategy 2: workspace monorepo path (packages/skills/)
    if (!skillsRoot) {
      const thisFile = fileURLToPath(import.meta.url);
      const packageRoot = join(dirname(thisFile), '..', '..', '..', '..', '..');
      const candidate = join(packageRoot, 'packages', 'skills');
      if (existsSync(join(candidate, 'skills', 'manifest.json'))) {
        skillsRoot = candidate;
      }
    }

    if (skillsRoot) {
      registerSkillLibraryFromPath(skillsRoot);
    }
  } catch {
    // Non-fatal — catalog operations will degrade gracefully
  }
}

// ---------------------------------------------------------------------------
// Lazy singleton dispatcher
// ---------------------------------------------------------------------------

/**
 * Read operations verified to run without CORE's module-load side effects
 * (T13126): `cleo show`, `find`, `list` and `current`, the commands agents call
 * most, plus `session status` and `briefing` (T13166), which every agent runs
 * at session start. They dispatch on narrow CORE modules alone. `briefing`
 * fires no lifecycle hook, runs its opportunistic dream only when a caller opts
 * in (the CLI never does), and loads CAAMP itself for the heavy-hook check.
 *
 * Some CORE modules REGISTER things while they load: the lifecycle hook
 * handlers (`hooks/handlers`), the LLM credential seeders, release invariants,
 * the LLM plugin engines. Every other operation therefore loads
 * `@cleocode/core/registrations` before it is dispatched: exactly those
 * modules, so it runs with the registrations the CORE barrel used to give it
 * without loading the barrel (its own code imports what it uses). An operation
 * joins this set only once its whole path is shown not to depend on one of
 * them.
 */
const BARREL_FREE_OPERATIONS: ReadonlySet<string> = new Set([
  'query:tasks.show',
  'query:tasks.find',
  'query:tasks.list',
  'query:tasks.current',
  // T15800: ranking (including --explain) and worktree classification read
  // tasks, patterns or git state without hooks, release rules or skills.
  'query:tasks.next',
  'query:worktree.list',
  'query:session.status',
  'query:session.briefing.show',
  // Both read through DocsReadModel without the CAAMP skill catalog or its parsers.
  'query:docs.fetch',
  'query:docs.list',
]);

/**
 * Load CORE's module-load registrations (`@cleocode/core/registrations`) and
 * the CAAMP skill library unless the operation is in
 * {@link BARREL_FREE_OPERATIONS}. Call before anything operation-specific
 * runs: hooks, middleware or the domain handler.
 *
 * @param gateway - CQRS gateway of the operation.
 * @param domain - Canonical domain.
 * @param operation - Operation name.
 * @task T13126
 */
export async function prepareCoreFor(
  gateway: Gateway,
  domain: string,
  operation: string,
): Promise<void> {
  if (BARREL_FREE_OPERATIONS.has(`${gateway}:${domain}.${operation}`)) return;
  await import('@cleocode/core/registrations');
  await ensureCaampLibrary();
}

/**
 * Tell CORE which directory this CLI caller runs in (T14869), so a call from
 * a linked git worktree resolves the session bound to that worktree with no
 * `CLEO_SESSION_ID`. Only the CLI registers it: the daemon gateway serves
 * many callers, and its own cwd identifies none of them.
 */
async function registerCliCaller(): Promise<void> {
  let cwd: string;
  try {
    cwd = process.cwd();
  } catch {
    // A deleted cwd identifies no worktree.
    return;
  }
  const { setCallerDirectory } = await import('@cleocode/core/sessions/terminal-identity');
  setCallerDirectory(cwd);
}

let _dispatcher: Dispatcher | null = null;

/**
 * Get or create the singleton CLI dispatcher.
 *
 * Creates a Dispatcher with all 9 domain handlers and sanitizer middleware.
 * No rate limiter — CLI is a single-user tool.
 */
export function getCliDispatcher(): Dispatcher {
  if (!_dispatcher) {
    _dispatcher = createCliDispatcher();
  }
  return _dispatcher;
}

/**
 * Build a transport-neutral {@link GatewayHandler} backed by the singleton CLI
 * dispatcher — the in-process assembly the daemon's HTTP/RPC listeners route
 * through.
 *
 * `cleo daemon serve` (T11919) needs a `GatewayHandler` (the `handle()` surface
 * `startHttpServer` / `defineGatewaySubsystem` expect) rather than the raw
 * {@link Dispatcher}. Wrapping the SAME singleton dispatcher reuses the full
 * configured middleware chain (session-resolver, sanitizer, audit, MVI
 * projection, …) and the domain-handler map — so an operation routed over the
 * `/v1` HTTP facade traverses byte-for-byte the same pipeline as the CLI, with
 * only the request `source` differing (forced to `'http'`/`'rpc'` by the
 * transport adapter). Secrets are never serialized onto the wire: sealed-handle
 * resolution happens server-side inside the dispatched handler, exactly as it
 * does for an in-process CLI call.
 *
 * @returns A `GatewayHandler` whose `handle()` dispatches through the CLI pipeline.
 * @task T11919
 */
export function createCliGatewayHandler(): GatewayHandler {
  const dispatcher = getCliDispatcher();
  return {
    // A daemon serves every operation, so it prepares CORE the way the CLI
    // does for an operation outside BARREL_FREE_OPERATIONS (T13126).
    handle: async (req: DispatchRequest): Promise<DispatchResponse> => {
      await import('@cleocode/core/internal');
      await ensureCaampLibrary();
      return dispatcher.dispatch(req);
    },
  };
}

/**
 * Best-effort lookup of the CALLER's bound session ID for CLI commands.
 *
 * The id is stamped onto every request and attributes its audit row, so it
 * delegates to core's `resolveBoundSessionId` (T12500):
 *
 * 1. the env-named session (`CLEO_SESSION_ID` & co., T11344) — honoured only
 *    when its session row exists (T12499). An env id with no row is rejected
 *    instead of being stamped onto the request as a phantom identity;
 * 2. the session bound to this terminal / harness by `session start` /
 *    `session resume` (T12499 — `CLAUDE_CODE_SESSION_ID`, `TMUX_PANE`, …).
 *
 * There is no newest-active-row tier: from an unbound terminal it names
 * another agent's session, so an unbound request carries NO session id.
 *
 * Ambiguous mutations must stop before implicit start. Session commands
 * resolve their own selectors so explicit inspection and resume still work.
 *
 * @epic T4959
 * @task T11344
 * @task T12499
 * @task T12500
 */
export async function lookupCliSession(
  req?: Pick<DispatchRequest, 'gateway' | 'domain' | 'operation' | 'params'>,
): Promise<string | null> {
  try {
    const { requireBoundSession, resolveBoundSessionId, takeCrashResumeNotices } = await import(
      '@cleocode/core/store/session-store'
    );
    // T14863: a pure-read claim op resolves its caller without writing a binding row.
    const status = req?.domain === 'session' && req.operation === 'status';
    const readOnly = status || (req !== undefined && isPureReadClaimOp(req));
    // The role guard needs the actual caller, even when end names a different target.
    const selected =
      req?.domain === 'session' && req.operation === 'end' && req.params?.['sessionId'];
    if (typeof selected === 'string' && selected) {
      const options = { readOnly: true, skipRestart: true };
      const caller = await resolveBoundSessionId(undefined, undefined, options);
      if (caller) return caller;
      const target = await resolveBoundSessionId(
        undefined,
        { ...process.env, CLEO_SESSION_ID: selected },
        options,
      );
      return target === selected ? target : null;
    }
    const binding =
      req?.domain === 'session' && (req.operation === 'start' || req.operation === 'resume');
    const id =
      req?.gateway === 'mutate' && !binding
        ? ((await requireBoundSession(`run ${req.domain}.${req.operation}`))?.id ?? null)
        : await resolveBoundSessionId(undefined, undefined, { readOnly, reportDispute: !binding });
    // T14996: a session resumed after a crash under the same provider id is reported once.
    for (const notice of takeCrashResumeNotices()) reportSessionNotice(req, notice);
    return id;
  } catch (error) {
    if (
      req?.gateway === 'mutate' &&
      error instanceof CleoError &&
      (error.code === ExitCode.SESSION_UNBOUND ||
        (req.domain !== 'session' && error.code === ExitCode.SESSION_AMBIGUOUS))
    ) {
      if (error.code === ExitCode.SESSION_UNBOUND && (await isUnidentified(req, error)))
        return null;
      throw error;
    }
    return null;
  }
}

/** Parameters that act on another session's claim or the lead's checkpoint. */
const IDENTITY_PARAMS = ['takeOver', 'forceClaim', 'checkpointPr', 'checkpointTask'] as const;

/**
 * Whether nothing says an agent makes this call: a cron or launchd job, a git hook, a person's
 * shell (T15876). It then goes on under no other session, warned as before.
 *
 * @throws CleoError naming the reason when the processes above the call cannot be read.
 */
async function isUnidentified(
  req: Pick<DispatchRequest, 'operation' | 'params'>,
  refusal: CleoError,
): Promise<boolean> {
  if (IDENTITY_PARAMS.some((name) => req.params?.[name] !== undefined)) return false;
  // A decision binds other agents, so it needs an author.
  if (['decision.store', 'record.decision'].includes(req.operation)) return false;
  const [{ harnessAbove, resolveTerminalKeys }, { resolveSessionIdFromEnv }] = await Promise.all([
    import('@cleocode/core/sessions/terminal-identity'),
    import('@cleocode/core/sessions/session-id'),
  ]);
  const agent = ['agent', 'provider', 'harness', 'ambiguous'];
  if (resolveSessionIdFromEnv() || resolveTerminalKeys().some((key) => agent.includes(key.kind)))
    return false;
  const above = harnessAbove();
  // Where `ps` cannot run, no caller is ever told apart: it goes on as before.
  if (above !== 'unread') return above !== 'harness';
  // @sync-invariant none:local-only the caller cannot prove that no agent runs it
  throw new CleoError(
    ExitCode.SESSION_UNBOUND,
    `${refusal.message} The processes above this command could not be read, so CLEO cannot tell whether an agent runs it.`,
    { fix: refusal.fix, alternatives: refusal.alternatives },
  );
}

/**
 * Session heartbeat for the CLI (T12502 · T12540 · T14546). After a bound
 * session's mutation succeeds: refresh its `lastActivity` (at most once a
 * minute), renew every claim lease it holds in the current project, and refresh
 * a lead's crash checkpoint — one best-effort beat, never a second write per
 * command for ordinary workers. Before a bound session's read: renew only a
 * lease whose time is half gone, so a worker that waited on CI or a review
 * round reads its claim as live.
 *
 * @param req - The mutation that just succeeded, or the read about to run.
 * @param sessionId - The bound session that made it.
 * @param output - Closed when this response can no longer take a heartbeat warning.
 * @task T12502
 * @task T12540
 * @task T14546
 */
export async function heartbeatCliSession(
  req: DispatchRequest,
  sessionId: string,
  output?: AbortSignal,
): Promise<void> {
  const projectRoot = getProjectRoot();
  if (req.gateway === 'query') {
    // The probe lives in a module every call already loads; the renewal is
    // loaded only for a stale lease or a potential lead (gate 39).
    const { sessionHoldsStaleClaim } = await import('@cleocode/core/store/session-store');
    if (!(await sessionHoldsStaleClaim(sessionId, projectRoot))) {
      // A lead can spend a whole turn reading without making a mutation or renewing a claim.
      const role = process.env.CLEO_AGENT_ROLE;
      if (role && role !== 'lead') return;
      const { TERMINAL_KEY_SOURCES } = await import('@cleocode/core/sessions/terminal-identity');
      if (
        role === 'lead' ||
        TERMINAL_KEY_SOURCES.some(({ kind, envVar }) => kind === 'provider' && process.env[envVar])
      ) {
        const { heartbeatLeadCheckpoint } = await import('@cleocode/core/task-work/claims');
        await heartbeatLeadCheckpoint(projectRoot, sessionId, Date.now(), output);
      }
      return;
    }
    const { assertSessionHolder } = await import('@cleocode/core/sessions/role-guard.js');
    await assertSessionHolder(projectRoot, sessionId);
    const { renewStaleSessionClaims } = await import('@cleocode/core/task-work/claims');
    await renewStaleSessionClaims(projectRoot, sessionId, Date.now(), output);
    return;
  }
  const { heartbeatProjectSession } = await import('@cleocode/core/task-work/claims');
  await heartbeatProjectSession(projectRoot, sessionId, Date.now(), 'mutation', output);
}

/**
 * Report a CLI mutation that runs with no bound session (T12500, T14866).
 *
 * Without a binding the mutation is attributed to NO session (audit row,
 * completion stamp, memory links) and the lifecycle epic-scope guard has no
 * session to check, so the caller must be told. Only when some session IS
 * active, i.e. when the old newest-row fallback would have attributed the call.
 *
 * Where it goes (T14866): in JSON mode it is a W_SESSION_UNBOUND entry in the
 * envelope's meta.warnings and nothing is written to stderr, so
 * cleo add ... 2>&1 | jq still parses (stdout and stderr both carry only the
 * one envelope). In human mode it stays one stderr line. --quiet drops it.
 *
 * @param req - The unattributed mutation request.
 * @task T12500
 * @task T14866
 */
export async function warnUnboundMutation(req: DispatchRequest): Promise<void> {
  const ctx = getFormatContext();
  if (ctx.quiet) return;
  const { hasActiveSession } = await import('@cleocode/core/store/session-store');
  if (!(await hasActiveSession())) return;
  const message =
    'no session is bound to this terminal; ' +
    req.domain +
    '.' +
    req.operation +
    " is not attributed to any session (bind: 'cleo session start' | " +
    "'cleo session resume <id>', from your worktree when you have one | in a script, CLEO_SESSION_ID=<id>)";
  if (ctx.format === 'human') {
    process.stderr.write('[cleo] warning: ' + message + '\n');
    return;
  }
  pushWarning({
    // @sync-invariant none:input-shape the warning only reports missing attribution; the mutation still runs and nothing is rejected
    code: 'W_SESSION_UNBOUND',
    message,
  });
}

/**
 * Start a session for a CLI mutation that resolved none (T14996): session
 * start is implicit on the first mutation. Core starts and binds it when the
 * caller's terminal identity is unambiguous, closing orphaned sessions first;
 * when one of them ran in the same harness and worktree, the new session
 * continues it and adopts its claims. That is reported once, like the unbound
 * warning: a W_SESSION_CONTINUED entry in meta.warnings in JSON mode, one
 * stderr line in human mode, nothing with --quiet.
 *
 * @param req - The unbound mutation request.
 * @returns The started session id, or `null` when none was started.
 * @task T14996
 */
export async function startImplicitCliSession(req: DispatchRequest): Promise<string | null> {
  const { startImplicitSession } = await import('@cleocode/core/sessions/orphan-recovery');
  const started = await startImplicitSession(getProjectRoot());
  if (!started) return null;
  if (started.notice) reportSessionNotice(req, started.notice);
  return started.sessionId;
}

/**
 * Report a one-time session continuity notice (T14996): a W_SESSION_CONTINUED
 * entry in meta.warnings in JSON mode, one stderr line in human mode, nothing
 * with --quiet.
 *
 * @param req - The request the notice arose in, when known.
 * @param notice - The notice text.
 */
function reportSessionNotice(
  req: Pick<DispatchRequest, 'domain' | 'operation'> | undefined,
  notice: string,
): void {
  const ctx = getFormatContext();
  if (ctx.quiet) return;
  const message = req ? `${req.domain}.${req.operation}: ${notice}` : notice;
  if (ctx.format === 'human') process.stderr.write('[cleo] ' + message + '\n');
  else
    pushWarning({
      // @sync-invariant none:input-shape a one-time notice; the command runs and nothing is rejected
      code: 'W_SESSION_CONTINUED',
      message,
    });
}

/**
 * Factory: creates a Dispatcher with lazily-loaded domain handlers + session-resolver,
 * sanitizer, field-filter, and audit middleware.
 *
 * @epic T4959 — added session-resolver + audit to CLI pipeline
 */
export function createCliDispatcher(): Dispatcher {
  // The CAAMP skill catalog is registered by prepareCoreFor (CLI) or by
  // createCliGatewayHandler (daemon) before an operation that may need it.
  // T13126: one lazy proxy per domain. A command loads its own domain module
  // on first dispatch instead of all 29 (and every CORE subsystem they use).
  const handlers = createLazyDomainHandlers();
  return new Dispatcher({
    handlers,
    middlewares: [
      // T12535: refuse mutating ops while the store's twin collapse is failed
      // (reads stay available, served from the merged TEMP shadows).
      createStoreWriteGuard(() => getProjectRoot()),
      createSessionResolver(lookupCliSession, warnUnboundMutation, startImplicitCliSession), // T4959: session identity first; T14996: start one implicitly; T12500: warn when still unbound
      createWriteActor(), // T13229: local write frames record the command as actor.op
      createClaimHeartbeat(heartbeatCliSession), // T12502 · T12540 · T14546: a bound session's mutation refreshes lastActivity + renews its leases; its read renews a stale lease
      createSanitizer(() => getProjectRoot()),
      createFieldFilter(),
      // T9922 (Saga T9855 / E8.3): MVI record projection default for read ops.
      // Runs AFTER the domain handler returns so it can trim the data payload
      // before audit + telemetry record byte sizes. Sits before audit so the
      // audit trail captures the projected (final) bytes.
      createMviRecordProjection(),
      // T9931 (Saga T9855 / E9.4): minimal envelopes for mutate ops. Mirror
      // policy to the read-side projection — sits in the same pre-audit slot
      // so audit/telemetry record the trimmed bytes.
      createMutateMinimalEnvelope(),
      // T11350 (Epic T11285 EP-MVI-PRIMITIVE): LIVE MVI token-budget chokepoint.
      // Runs AFTER projection/minimal-envelope (measures the trimmed payload)
      // and BEFORE audit/telemetry (so they record the final budget-enforced
      // bytes). Enforces per-op ceilings from BUDGET_POLICIES (e.g. focus ≤1500).
      createBudgetEnforcement(),
      createTaskV1Projection(), // T14981: local ledger results become durable signed task/v1 facts
      createAudit(), // T4959: CLI now gets audit trail
      createIdempotency(), // T10600: duplicate retry protection after audit wraps the response
      createTelemetry(), // T624: opt-in self-improvement telemetry
      createLeaseRefusal(), // T15932: a read that a lease holder kept data from fails instead of omitting it
    ],
  });
}

/**
 * Reset the singleton dispatcher (for testing).
 */
export function resetCliDispatcher(): void {
  _dispatcher = null;
}

// ---------------------------------------------------------------------------
// --describe short-circuit (T11692 / DHQ-057)
// ---------------------------------------------------------------------------

/**
 * When the global `--describe` flag is active, emit the operation's INPUT +
 * OUTPUT contract as a LAFS envelope (per ADR-086: one envelope to stdout) and
 * return `true` to signal the caller to SKIP dispatch entirely.
 *
 * This is the introspection affordance behind `cleo <op> --describe`: instead
 * of running the operation, an agent receives the declared result shape and the
 * exact valid `--field` JSON pointers (e.g. `/data/task/title`), eliminating the
 * trial-and-error that previously produced `E_FIELD_NOT_FOUND`.
 *
 * @param gateway - CQRS gateway of the operation about to be dispatched.
 * @param domain - Canonical domain of the operation.
 * @param operation - Operation name.
 * @param outputOpts - The caller's CLI output options (command label, etc.).
 * @returns `true` when a describe envelope was emitted (caller must return),
 *          `false` when normal dispatch should proceed.
 *
 * @task T11692
 */
export function maybeEmitDescribe(
  gateway: Gateway,
  domain: string,
  operation: string,
  outputOpts?: CliOutputOptions,
): boolean {
  if (!isDescribeMode()) return false;

  const key = `${domain}.${operation}`;
  // Loaded only under --describe (T13126): deriving output contracts loads the
  // zod workgraph schemas, which a command that runs never needs.
  const { describeOperation } = loadEsmSync<typeof DescribeOperation>(
    '@cleocode/core/dispatch/describe-operation',
  );
  const descriptor = describeOperation(key);
  const command = outputOpts?.command ?? operation;

  if (descriptor === null) {
    cliOutput(
      { operation: key, gateway, inputContract: null, outputContract: null },
      {
        command,
        operation: `describe.${key}`,
        message: `No registered operation found for "${key}".`,
      },
    );
    return true;
  }

  cliOutput(descriptor, {
    command,
    operation: `describe.${key}`,
    message: `Schema for ${key} (input + output). Use the outputContract.fieldPointers for --field.`,
  });
  return true;
}

// ---------------------------------------------------------------------------
// Main adapter function
// ---------------------------------------------------------------------------

/**
 * Build a DispatchRequest, dispatch it, and handle output/errors.
 *
 * This is the primary entry point for migrated CLI commands:
 *   await dispatchFromCli('query', 'tasks', 'show', { taskId }, { command: 'show' });
 *
 * Automatically honors global --field/--fields/--mvi flags from the FieldContext:
 * - --field <name>   → plain-text extraction, no JSON envelope
 * - --fields <list>  → field-filter middleware filters the JSON response
 * - --mvi <level>    → envelope verbosity passed to field-filter middleware
 *
 * On success: calls cliOutput(response.data, outputOpts); a health report whose
 * overall result is `error` also sets exit code 2 (T16481)
 * On error: calls cliError(message, exitCode) + process.exit(the code it printed)
 *
 * @epic T4953
 * @task T4955
 */
export async function dispatchFromCli(
  gateway: Gateway,
  domain: string,
  operation: string,
  params?: Record<string, unknown>,
  outputOpts?: CliOutputOptions,
): Promise<void> {
  // T11692 (DHQ-057) — `--describe` short-circuit: print the op's I/O schema
  // envelope and skip execution. Runs BEFORE the dispatcher/session is touched
  // so introspection works with no DB or active session.
  if (maybeEmitDescribe(gateway, domain, operation, outputOpts)) return;

  if (gateway === 'query' && domain === 'admin' && operation === 'health') {
    const { assertDoctorStoreIntegrity } = await import('@cleocode/core/store/open-cleo-db.js');
    try {
      assertDoctorStoreIntegrity();
    } catch (error) {
      if (!(error instanceof Error && 'codeName' in error && error.codeName === 'E_DB_CORRUPT'))
        throw error;
      // @sync-invariant none:local-only read-only doctor preflight reports damage before dispatch
      cliError(
        error.message,
        3,
        {
          name: 'E_DB_CORRUPT',
          // A store another process holds says what to close first (T15933).
          fix:
            'fix' in error && typeof error.fix === 'string'
              ? error.fix
              : 'cleo doctor repair-store',
        },
        { operation: outputOpts?.operation ?? `${domain}.${operation}` },
      );
      process.exitCode = 3;
      return;
    }
  }

  await prepareCoreFor(gateway, domain, operation);
  await registerCliCaller();
  const dispatcher = getCliDispatcher();
  const projectRoot = getProjectRoot();
  const dispatchStart = Date.now();

  // Finish work-capture writes before responding, within the response budget;
  // defer unrelated hooks (T14553).
  const promptHooks = await hooks
    .dispatch(
      'PromptSubmit',
      projectRoot,
      {
        timestamp: new Date().toISOString(),
        gateway,
        domain,
        operation,
        source: 'cli',
      },
      trackDeferredHook,
      RESPONSE_HOOK_BUDGET_MS,
    )
    .catch(() => NO_HOOK_DEFERRAL); // hook errors are non-fatal

  // Spinner is silent on --json/--quiet/non-TTY/NO_COLOR — no branching needed.
  const spinner = createDispatchSpinner(domain, operation);
  spinner.start();

  let response: DispatchResponse;
  const mergedParams = mergeIdempotencyParam(gateway, params);
  try {
    response = await dispatcher.dispatch({
      gateway,
      domain,
      operation,
      params: mergedParams,
      source: 'cli',
      requestId: randomUUID(),
    });
  } finally {
    spinner.stop();
  }

  // Finish work-capture writes before responding, within the response budget;
  // defer unrelated hooks (T14553).
  const responseHooks = await hooks
    .dispatch(
      'ResponseComplete',
      projectRoot,
      {
        timestamp: new Date().toISOString(),
        gateway,
        domain,
        operation,
        success: response.success,
        durationMs: Date.now() - dispatchStart,
        errorCode: response.error?.code,
      },
      trackDeferredHook,
      RESPONSE_HOOK_BUDGET_MS,
    )
    .catch(() => NO_HOOK_DEFERRAL); // hook errors are non-fatal
  reportDeferredHooks(promptHooks, responseHooks);

  if (response.success) {
    // Records mutations only: a read must not write a portable row (T13106).
    // The recorder is loaded only then: its provider detection imports all of
    // CAAMP, which a read verb would otherwise load for nothing (T13126).
    if (gateway === 'mutate') {
      const { autoRecordDispatchTokenUsage } = await import('@cleocode/core/metrics/token-service');
      await autoRecordDispatchTokenUsage({
        requestPayload: mergedParams,
        responsePayload: { data: response.data, page: response.page },
        transport: 'cli',
        gateway,
        domain,
        operation,
        sessionId: response.meta.sessionId,
        requestId: response.meta.requestId,
        cwd: getProjectRoot(),
      });
    }

    const opts: CliOutputOptions = {
      command: outputOpts?.command ?? operation,
      operation: outputOpts?.operation ?? `${domain}.${operation}`,
      ...outputOpts,
    };
    if (opts.page === undefined && response.page !== undefined) {
      opts.page = response.page;
    }
    // T9393: auto-forward decorator-stamped meta fields (e.g. `_nexus`,
    // `deprecated`) so JSON consumers see what the dispatcher decorators
    // attached. Callers can still pass `responseMeta` explicitly to override.
    if (opts.responseMeta === undefined) {
      opts.responseMeta = response.meta;
    }
    cliOutput(response.data, opts);
    // T16481: a health report whose overall result is an error is a failed check.
    if (operation === 'health' && domain === 'admin' && !process.exitCode) {
      const report: unknown = response.data;
      if (
        typeof report === 'object' &&
        report !== null &&
        'overall' in report &&
        report.overall === 'error'
      )
        process.exitCode = 2;
    }
  } else {
    // Derive exit code from the string error code when exitCode is not set
    const errorCode = response.error?.code ?? 'E_GENERAL';
    const exitCode = response.error?.exitCode ?? ERROR_CODE_TO_EXIT[errorCode] ?? 1;
    const printed = cliError(
      response.error?.message ?? 'Unknown error',
      exitCode,
      {
        name: errorCode,
        details: response.error?.details,
        fix: response.error?.fix,
        retryable: response.error?.retryable,
        alternatives: response.error?.alternatives,
      },
      {
        operation: `${domain}.${operation}`,
        requestId: response.meta.requestId,
        duration_ms: response.meta.duration_ms,
        timestamp: response.meta.timestamp,
        ...(response.meta.sessionId ? { sessionId: response.meta.sessionId } : {}),
        ...(response.meta.originSessionId
          ? { originSessionId: response.meta.originSessionId }
          : {}),
        ...(response.meta.executionSessionId
          ? { executionSessionId: response.meta.executionSessionId }
          : {}),
      },
    );
    // T13164: settle best-effort writes (tracked hooks, buffered telemetry)
    // before exiting; a bare process.exit killed them.
    // The printed code wins: a damaged store is always reported as 3 (T16481).
    await settleThenExit(printed ?? exitCode);
  }
}

/**
 * Report an error response from dispatchRaw() without exiting: the mapped
 * exit code (e.g. 111 for `E_NEXUS_INDEX_STALE`), `fix` and `alternatives`
 * reach the envelope, and `process.exitCode` is set (T14008).
 *
 * @param response - A failed dispatch response.
 * @param opts - Operation name, and the code used when the response has none.
 * @returns The exit code set.
 */
export function reportRawError(
  response: DispatchResponse,
  opts: { operation: string; fallbackCode?: string },
): number {
  const errorCode = response.error?.code ?? opts.fallbackCode ?? 'E_GENERAL';
  const exitCode = response.error?.exitCode ?? ERROR_CODE_TO_EXIT[errorCode] ?? 1;
  const printed = emitRawError(response, errorCode, exitCode, opts.operation);
  process.exitCode = printed;
  return printed;
}

/** The shared error envelope for a failed dispatchRaw() response. Returns the code to exit with. */
function emitRawError(
  response: DispatchResponse,
  errorCode: string,
  exitCode: number,
  operation: string,
): number {
  const printed = cliError(
    response.error?.message ?? 'Unknown error',
    exitCode,
    {
      name: errorCode,
      details: response.error?.details,
      fix: response.error?.fix,
      retryable: response.error?.retryable,
      alternatives: response.error?.alternatives,
    },
    {
      operation,
      requestId: response.meta.requestId,
      duration_ms: response.meta.duration_ms,
      timestamp: response.meta.timestamp,
      ...(response.meta.sessionId ? { sessionId: response.meta.sessionId } : {}),
      ...(response.meta.originSessionId ? { originSessionId: response.meta.originSessionId } : {}),
      ...(response.meta.executionSessionId
        ? { executionSessionId: response.meta.executionSessionId }
        : {}),
    },
  );
  return printed ?? exitCode;
}

/**
 * Handle an error response from dispatchRaw().
 *
 * Calls cliError() and process.exit() when the response indicates failure.
 * No-op when response.success is true.
 */
export function handleRawError(
  response: DispatchResponse,
  _opts: { command: string; operation: string },
): void {
  if (response.success) return;
  const errorCode = response.error?.code ?? 'E_GENERAL';
  const exitCode = response.error?.exitCode ?? ERROR_CODE_TO_EXIT[errorCode] ?? 1;
  process.exit(emitRawError(response, errorCode, exitCode, _opts.operation));
}

/**
 * Dispatch and return the raw response without handling output.
 *
 * For commands that need custom output logic (pagination, conditional
 * messages, etc.), call this instead of dispatchFromCli().
 */
export async function dispatchRaw(
  gateway: Gateway,
  domain: string,
  operation: string,
  params?: Record<string, unknown>,
): Promise<DispatchResponse> {
  await prepareCoreFor(gateway, domain, operation);
  await registerCliCaller();
  const dispatcher = getCliDispatcher();
  const projectRoot = getProjectRoot();
  const dispatchStart = Date.now();

  // Finish work-capture writes before responding, within the response budget;
  // defer unrelated hooks (T14553).
  const promptHooks = await hooks
    .dispatch(
      'PromptSubmit',
      projectRoot,
      {
        timestamp: new Date().toISOString(),
        gateway,
        domain,
        operation,
        source: 'cli',
      },
      trackDeferredHook,
      RESPONSE_HOOK_BUDGET_MS,
    )
    .catch(() => NO_HOOK_DEFERRAL); // hook errors are non-fatal

  const spinner = createDispatchSpinner(domain, operation);
  spinner.start();

  let response: DispatchResponse;
  const mergedParams = mergeIdempotencyParam(gateway, params);
  try {
    response = await dispatcher.dispatch({
      gateway,
      domain,
      operation,
      params: mergedParams,
      source: 'cli',
      requestId: randomUUID(),
    });
  } finally {
    spinner.stop();
  }

  // Finish work-capture writes before responding, within the response budget;
  // defer unrelated hooks (T14553).
  const responseHooks = await hooks
    .dispatch(
      'ResponseComplete',
      projectRoot,
      {
        timestamp: new Date().toISOString(),
        gateway,
        domain,
        operation,
        success: response.success,
        durationMs: Date.now() - dispatchStart,
        errorCode: response.error?.code,
      },
      trackDeferredHook,
      RESPONSE_HOOK_BUDGET_MS,
    )
    .catch(() => NO_HOOK_DEFERRAL); // hook errors are non-fatal
  reportDeferredHooks(promptHooks, responseHooks);

  // T13164: a caller may hand a failure to handleRawError, which exits at once;
  // settle best-effort writes first. Bounded, and it closes nothing, so a
  // caller that handles the failure itself continues normally.
  // Loaded only on a failure: core/shutdown pulls in the BRAIN writer,
  // telemetry and the logger, which no successful dispatch needs here.
  if (!response.success) {
    const { settleBeforeExit } = await import('@cleocode/core/shutdown');
    await settleBeforeExit();
  }

  return response;
}

function mergeIdempotencyParam(
  gateway: Gateway,
  params?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (gateway !== 'mutate') return params;
  const idempotencyKey = getIdempotencyKeyContext();
  if (!idempotencyKey || params?.['idempotencyKey'] !== undefined) return params;
  return { ...(params ?? {}), idempotencyKey };
}
