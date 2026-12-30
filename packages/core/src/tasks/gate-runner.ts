/**
 * Acceptance gate runner — executes typed `AcceptanceGate` items from a
 * task's `acceptance` array and returns structured `AcceptanceGateResult[]`.
 *
 * Supported gate kinds:
 *   - `test`    — spawn a command, assert exit code / stdout
 *   - `file`    — assert file properties (exists, bytes, content)
 *   - `command` — spawn any CLI, assert exit code / stdout / stderr
 *   - `lint`    — run biome/eslint/tsc/prettier/rustc/clippy, assert clean
 *   - `http`    — fetch URL, assert status + optional body
 *   - `manual`  — always returns `skipped` (requires explicit human verdict)
 *
 * Design constraints:
 *   - Each gate is self-contained (no cross-gate state).
 *   - Gates run sequentially under ONE captured operation deadline. The caller admits it
 *     with {@link typedGateAdmissionMs}: the ADR-061 tool deadline of every executing gate
 *     plus {@link TYPED_GATE_BOOKKEEPING_MS} for the surrounding bookkeeping (T12516).
 *   - Per-gate timeouts can only tighten the captured deadline, never renew it.
 *   - Passing process gates can be served from the ADR-061 evidence cache
 *     (`options.cache`, see `gate-result-cache.ts`); failures are never cached (T12621).
 *   - Structured test-count evidence and HTTP service startup require separate capabilities.
 *   - Results are observations; this module does not persist completion authority.
 *
 * @epic T760
 * @task T781
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  type Stats,
  writeFileSync,
} from 'node:fs';
import { lstat, open, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  AcceptanceGate,
  AcceptanceGateResult,
  AcRow,
  CommandGate,
  DataAccessor,
  FileAssertion,
  FileGate,
  HttpGate,
  LintGate,
  ManualGate,
  Task,
  TestGate,
} from '@cleocode/contracts';
import type {
  AcceptanceGateArtifact,
  AcceptanceGateBinding,
  AcceptanceGateCacheInputs,
  AcceptanceGateInvocation,
  AcceptanceGateRunOptions,
  AcceptanceGateTreeBinding,
  AcceptanceGateVerificationReceipt,
} from '@cleocode/contracts/acceptance-gate';
import {
  acceptanceGateResultSchema,
  acceptanceGateSchema,
  testCountSummarySchema,
} from '@cleocode/contracts/acceptance-gate-schema.js';
import type { OperationExecutionContext } from '@cleocode/contracts/jobs';
import type {
  ProcessCaptureOptions,
  ProcessCaptureResult,
} from '@cleocode/contracts/resource-governor';
import { boundedExecOptions, findOnPath, getCleoScratchRoot } from '@cleocode/paths';
import { workerInstallCommand } from '@cleocode/worktree/worktree-pnpm.js';
import { resolveDefaultBranchRef } from '../git/base-ref.js';
import { discoveryEnv } from '../git/work-tree.js';
import { shellQuoteAlways } from '../lib/shell-quote.js';
import { DEFAULT_SCRATCH_TTL_MS, getProjectRoot } from '../paths.js';
import { captureProjectScope, worktreeScope } from '../project-scope.js';
import { truncateString } from '../render/helpers.js';
import {
  ADMISSION_ENV,
  footprintForClass,
  planRunFootprint,
} from '../resources/admission-ledger.js';
import { captureWrapped } from '../resources/spawn-wrapper.js';
import { createAttachmentStore } from '../store/attachment-store.js';
import { registerTeardownAbort } from '../teardown-signal.js';
import { acItemToText, acTextHash } from './ac-table.js';
import { createTaskCommandContext } from './command-context.js';
import { commandGateCmdProblem } from './command-gate-cmd.js';
import { testGateArgv } from './command-line.js';
import { resolveCanonicalProjectRoot } from './evidence.js';
import {
  evidenceChangeDrift,
  gitOut,
  resolveEvidenceRepository,
  resolveEvidenceTree,
} from './evidence-tree.js';
import {
  buildGateCacheEntryBody,
  captureGateCacheState,
  describeGateCacheMiss,
  evidenceCacheKeyPath,
  type GateCacheState,
  gateCacheEntryPath,
  gateInputsHash,
  isCacheableGate,
  readGateCacheEntry,
  sealGateCacheEntry,
} from './gate-result-cache.js';
import { planHeavyToolEnv, vitestWorkerCeiling } from './heavy-tool-env.js';
import {
  type ReadTestReport,
  type RefusedTestReport,
  readParsedTestReport,
  readTestReport,
  TEST_REPORT_FORMATS,
  testReporterFlag,
} from './test-report-counts.js';
import { resolveSpawnTimeoutMs } from './tool-cache.js';
import { AdmissionTimeoutError, acquireGlobalSlot } from './tool-semaphore.js';

// ─── Constants ────────────────────────────────────────────────────────────────

/**
 * Shared budget for the bookkeeping around typed gates: task and criterion
 * reads, input snapshots, result binding and the persisting transaction.
 *
 * It is the same two seconds the maintenance paths use, and it is ADDED to the
 * tool deadlines rather than bounding them. Before T12516 it was the whole
 * lifetime of a typed verification, so any gate whose tool ran longer than two
 * seconds — every real test suite — stopped with `E_OPERATION_DEADLINE`.
 *
 * @task T12516
 */
export const TYPED_GATE_BOOKKEEPING_MS = 2000;

/** Gate kinds that execute a tool (a process or a request) and so carry an ADR-061 deadline. */
const TOOL_GATE_KINDS: ReadonlySet<AcceptanceGate['kind']> = new Set([
  'test',
  'command',
  'lint',
  'http',
]);

/** Maximum evidence string character count retained per gate result. */
const MAX_EVIDENCE_CHARS = 2_000;

/** Agent identifier written into `checkedBy`. */
const CHECKED_BY = process.env['CLEO_AGENT_ID'] ?? 'cleo-verify';

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Captured gate-runner options from the canonical shared contract.
 * @remarks Nested invocations retain their original operation authority and deadline.
 * @example
 * ```typescript
 * const options: RunGatesOptions = { projectRoot: '/project' };
 * ```
 */
export type RunGatesOptions = AcceptanceGateRunOptions;

/**
 * Resolve the wall-clock deadline for one gate's tool execution.
 *
 * Precedence: the gate's own `timeoutMs`; then the legacy blanket
 * `CLEO_GATE_TIMEOUT_MS`; then the ADR-061 tool deadline for the gate kind,
 * resolved by {@link resolveSpawnTimeoutMs} — `CLEO_TOOL_TIMEOUT_<KIND>`, else
 * 1,800,000 ms for `test` and 300,000 ms for every other kind.
 *
 * @param gate - Gate whose tool deadline is needed.
 * @param env - Environment to read the overrides from.
 * @returns Deadline in milliseconds.
 * @throws When a declared or configured deadline is not a positive safe integer.
 * @example
 * ```typescript
 * resolveGateTimeoutMs({ kind: 'test', description: 'suite', command: 'npm', args: ['test'], expect: 'exit0' }); // 1_800_000
 * ```
 * @task T12516
 */
export function resolveGateTimeoutMs(
  gate: AcceptanceGate,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const legacy = env['CLEO_GATE_TIMEOUT_MS']?.trim();
  const timeout =
    gate.timeoutMs ??
    (legacy ? Number(legacy) : undefined) ??
    resolveSpawnTimeoutMs(gate.kind, env);
  if (!Number.isSafeInteger(timeout) || timeout < 1)
    throw new Error('Gate timeout must be a positive safe integer');
  return timeout;
}

/**
 * Wall-clock lifetime to admit for running a set of typed gates.
 *
 * The sum of every tool-executing gate's ADR-061 deadline plus
 * {@link TYPED_GATE_BOOKKEEPING_MS}. Callers that own the operation lifetime
 * create it with this budget so the two-second shared budget covers the
 * bookkeeping only and never bounds a tool (T12516).
 *
 * @param gates - Gates that will run.
 * @param env - Environment to read deadline overrides from.
 * @returns Budget in milliseconds, clamped to the safe-integer range.
 * @throws When a gate deadline override is invalid (see {@link resolveGateTimeoutMs}).
 * @example
 * ```typescript
 * const execution = createOperationExecutionContext(identity, { budgetMs: typedGateAdmissionMs(gates) });
 * ```
 * @task T12516
 */
export function typedGateAdmissionMs(
  gates: readonly AcceptanceGate[],
  env: NodeJS.ProcessEnv = process.env,
): number {
  const total = gates.reduce(
    (sum, gate) => sum + (TOOL_GATE_KINDS.has(gate.kind) ? resolveGateTimeoutMs(gate, env) : 0),
    TYPED_GATE_BOOKKEEPING_MS,
  );
  return Math.min(total, Number.MAX_SAFE_INTEGER);
}

/**
 * Actionable refusal for `cache: 'only'` — every evidence write by default
 * (T13521, owner decision: writes read the cache, `cleo verify --run` executes)
 * and `--no-run` — when a gate would have to execute. Names the gate and the
 * command that fills the cache.
 */
function gateNotCachedMessage(
  gate: AcceptanceGate,
  cacheable: boolean,
  keyAvailable: boolean,
): string {
  const name = gate.req ?? gate.description;
  const run = gate.req
    ? `cleo verify <taskId> --run --req ${gate.req}`
    : 'cleo verify <taskId> --run';
  if (gate.kind === 'http')
    return `${GATE_NOT_CACHED_PREFIX} http gate "${name}" observes a live service and is never cached; pass --run-typed to execute it on this write`;
  if (!cacheable)
    return `${GATE_NOT_CACHED_PREFIX} gate "${name}" has no cached result because the project root is not a git checkout (results are keyed by HEAD + dirty-tree fingerprint); pass --run-typed to execute it on this write`;
  if (!keyAvailable)
    return `${GATE_NOT_CACHED_PREFIX} gate "${name}" cannot use the cache because the machine key ${evidenceCacheKeyPath()} is unreadable; pass --run-typed to execute it on this write`;
  return (
    `${GATE_NOT_CACHED_PREFIX} gate "${name}" has no cached pass for the current HEAD, working tree and inputs. ` +
    `Evidence writes do not execute typed gates: run \`${run}\` first (it caches passing results), ` +
    'or pass --run-typed to execute it on this write'
  );
}

/**
 * Prefix of the `errorMessage` a gate carries when `cache: 'only'` refused to
 * execute it. The verifier matches it to refuse the write with
 * `E_GATE_NOT_CACHED` (a gate the write links) or to record it as not run.
 * @task T12621
 * @task T13521
 */
export const GATE_NOT_CACHED_PREFIX = 'typed gate not cached:';

/**
 * Prefix of the `errorMessage` a gate carries when `cache: 'only'` found an
 * entry that failed authentication. The verifier refuses the write with
 * `E_GATE_CACHE_INVALID`: a forged or tampered pass is never recorded.
 * @task T12621
 */
export const GATE_CACHE_INVALID_PREFIX = 'typed gate cache entry invalid:';

/**
 * Prefix of the `errorMessage` a process gate carries when the machine-wide
 * admission ledger refused to start it (T14534); the ledger's reason and
 * holders follow. The verifier refuses a write that links such a gate with
 * `E_GATE_ADMISSION_REFUSED`: no process ran, so there is no verdict to record.
 * @task T14536
 */
export const GATE_ADMISSION_REFUSED_PREFIX = 'E_GATE_ADMISSION_REFUSED:';

/**
 * Time a gate batch keeps before its shared deadline so a refused admission is
 * still recorded and reported (T14534, T14536): 10% of the budget the batch
 * started with, at most {@link TYPED_GATE_BOOKKEEPING_MS}. It is fixed when the
 * batch starts, so later gates never wait into it however little time is left.
 */
function admissionReserveMs(budgetMs: number): number {
  return Math.min(TYPED_GATE_BOOKKEEPING_MS, Math.max(0, Math.floor(budgetMs / 10)));
}

/** Capture options for one gate, with the batch's fixed {@link admissionReserveMs}. */
type GateCaptureContext = ProcessCaptureOptions & { readonly admissionReserveMs: number };

/**
 * Load (creating on first use, mode 0600) the per-machine key that seals
 * evidence cache entries. Deliberately NOT exported: a caller that could load
 * the key through core could seal any result it liked, which is the forgery
 * this key exists to stop. Returns `null` when the key cannot be established;
 * the cache is then simply not used.
 */
/**
 * Open `keyPath` with `O_RDONLY | O_NOFOLLOW`, verify `fstatSync` (`isFile()`
 * and exact POSIX mode `0o600`), and read its UTF-8 hex bytes directly from
 * the verified file descriptor (zero TOCTOU window, T15383). Inlined here to
 * keep the gate-runner startup graph free of extra identity module loads
 * (gate 39).
 */
function readVerifiedEvidenceCacheKeySync(keyPath: string): Buffer | null {
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = openSync(keyPath, constants.O_RDONLY | noFollow);
  } catch {
    return null;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return null;
    if (process.platform !== 'win32' && (stats.mode & 0o777) !== 0o600) return null;
    const hex = readFileSync(fd, 'utf-8').trim();
    return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : null;
  } finally {
    closeSync(fd);
  }
}

function loadEvidenceCacheKey(): Buffer | null {
  const path = evidenceCacheKeyPath();
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(path, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return readVerifiedEvidenceCacheKeySync(path);
  } catch {
    return null;
  }
}

/**
 * Read (never create) the per-machine evidence cache key, for a read-only
 * probe (T14138). `null` when it does not exist yet, is a symlink, has unsafe
 * permissions (T15383), or cannot be read.
 */
function readEvidenceCacheKey(): Buffer | null {
  return readVerifiedEvidenceCacheKeySync(evidenceCacheKeyPath());
}

/** What {@link probeTypedGateCache} found for one typed gate (T14138). */
export type TypedGateCacheProbe =
  | { readonly status: 'hit'; readonly cachedAt: string }
  | { readonly status: 'miss'; readonly why: string | null }
  | { readonly status: 'unavailable'; readonly reason: string };

/**
 * Whether the evidence cache holds a sealed pass for one typed gate in the
 * tree and environment the next evidence write would use (T14138), so
 * `cleo done --plan` can report a pass `cleo verify --run` cached instead of
 * calling it not-run. Read-only: it runs no gate, writes no entry and never
 * creates the machine key. The inputs digest is computed as
 * {@link runTaskGates} computes it, so a hit here is a hit for the write.
 *
 * @param task - Task that owns the gate.
 * @param gate - The typed gate.
 * @param execution - Admitted lifetime whose project root scopes the probe.
 * @param env - Environment the gate would launch with.
 * @returns A hit with its time, a miss naming the key part that moved (when a
 *   recent entry explains it), or why the cache cannot be consulted.
 * @task T14138
 */
export async function probeTypedGateCache(
  task: Task,
  gate: AcceptanceGate,
  execution: OperationExecutionContext,
  env: NodeJS.ProcessEnv = process.env,
): Promise<TypedGateCacheProbe> {
  if (!TOOL_GATE_KINDS.has(gate.kind) || !isCacheableGate(gate))
    return { status: 'unavailable', reason: `a ${gate.kind} gate is never cached` };
  const root = resolve(execution.identity.projectRoot);
  let gateRoot: string;
  try {
    gateRoot = gateTreeFor(gate, resolveTypedGateRoot(root, undefined, undefined, task.id), root);
  } catch (error) {
    return {
      status: 'unavailable',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const state = await captureGateCacheState(gateRoot, mergedGateCommit(gateRoot), task.id);
  if (state === null)
    return { status: 'unavailable', reason: 'the gate tree is not a git checkout' };
  const key = readEvidenceCacheKey();
  if (key === null)
    return {
      status: 'unavailable',
      reason: `no readable machine key at ${evidenceCacheKeyPath()}`,
    };
  const { invocation, refusal } = resolveInvocation(gate, gateRoot, { ...env });
  if (refusal !== undefined) return { status: 'unavailable', reason: refusal };
  let artifacts: AcceptanceGateArtifact[];
  try {
    artifacts = await snapshotGateInputs(task, gate, invocation, execution, gateRoot);
  } catch (error) {
    return {
      status: 'unavailable',
      reason: `its inputs could not be captured: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const inputsHash = gateInputsHash(invocation, artifacts);
  const lookup = readGateCacheEntry(
    root,
    gate,
    state,
    inputsHash,
    key,
    mergedGateCommit(gateRoot) && gate.repo === undefined
      ? { invocation, environmentHash: invocation?.environmentHash ?? null, artifacts }
      : undefined,
  );
  if (lookup.status === 'hit') return { status: 'hit', cachedAt: lookup.createdAt };
  if (lookup.status === 'invalid') return { status: 'unavailable', reason: lookup.reason };
  return {
    status: 'miss',
    why: describeGateCacheMiss(root, gate, state, inputsHash, {
      environmentHash: invocation?.environmentHash ?? null,
      artifacts,
    }),
  };
}

/**
 * Seal a runner execution or carry an authenticated pass to a named merge.
 * Only this module holds the key; a carry preserves its original tree and timestamp.
 */
function writeGatePass(
  projectRoot: string,
  gate: AcceptanceGate,
  state: GateCacheState,
  inputsHash: string,
  observed: AcceptanceGateResult,
  key: Buffer,
  inputs?: AcceptanceGateCacheInputs,
  createdAt?: string,
): void {
  const body = buildGateCacheEntryBody(gate, state, inputsHash, observed, inputs);
  if (!body) return;
  if (createdAt) body.createdAt = createdAt;
  try {
    const path = gateCacheEntryPath(projectRoot, gate, state, inputsHash);
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(sealGateCacheEntry(body, key), null, 2), 'utf-8');
    renameSync(tmp, path);
  } catch {
    // A cache is an optimisation: failing to persist one never fails the gate.
  }
}

/**
 * Compute a gate's cache inputs digest the same way the attesting verifier does.
 * @param task - Task that owns the gate; its `files` are verifier inputs.
 * @param gate - Gate whose invocation and inputs are captured.
 * @param execution - Admitted lifetime whose project root scopes the capture.
 * @param env - Environment the gate will launch with.
 * @returns Digest to pass as `cacheInputsHash` to {@link runGates}.
 * @example
 * ```typescript
 * const cacheInputsHash = await captureGateInputsHash(task, gate, execution);
 * ```
 * @task T12621
 */
export async function captureGateInputsHash(
  task: Task,
  gate: AcceptanceGate,
  execution: OperationExecutionContext,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  return (await captureGateInputs(task, gate, execution, env)).hash;
}

/**
 * {@link captureGateInputsHash} with the parts behind the digest, which a
 * stored pass keeps so a later miss can say what moved (T13693).
 *
 * @param task - Task that owns the gate; its `files` are verifier inputs.
 * @param gate - Gate whose invocation and inputs are captured.
 * @param execution - Admitted lifetime whose project root scopes the capture.
 * @param env - Environment the gate will launch with.
 * @returns The digest and its parts.
 * @task T13693
 */
export async function captureGateInputs(
  task: Task,
  gate: AcceptanceGate,
  execution: OperationExecutionContext,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ hash: string; inputs: AcceptanceGateCacheInputs }> {
  const storeRoot = resolve(execution.identity.projectRoot);
  const tree = gateTreeFor(
    gate,
    resolveTypedGateRoot(storeRoot, undefined, undefined, task.id),
    storeRoot,
  );
  const invocation = executableInvocation(gate, tree, { ...env });
  const artifacts = await snapshotGateInputs(task, gate, invocation, execution, tree);
  return {
    hash: gateInputsHash(invocation, artifacts),
    inputs: { invocation, environmentHash: invocation?.environmentHash ?? null, artifacts },
  };
}

/**
 * The tree a typed gate runs in and is fingerprinted against.
 *
 * `projectRoot` is the CLEO store root, which for a git worktree is the MAIN
 * checkout (all worktrees share one `.cleo/`). Evidence tools already run in the
 * caller's own worktree (gh#1220); typed gates ran in the store root, so from a
 * worktree `cleo done` measured the task's code with its tools and the main
 * checkout with its typed gates (T12625 review). The caller's git toplevel is
 * used only when it is a linked worktree OF THIS project — any other cwd
 * (an unrelated repo, a test harness, a declared child repo in a multi-repo
 * root) keeps `projectRoot`, so typed-gate paths written against the CLEO root
 * keep resolving exactly as before.
 *
 * Known limit (documented, accepted): "linked worktree of this project" is read
 * from the `.git` gitlink, so a plain directory carrying a forged gitlink that
 * points into this project's `.git/worktrees/` is treated as a worktree. That
 * grants nothing a copy of the checkout would not: its typed results are only
 * carried to another tree by content (tracked inputs must hash identically and
 * the recorded change must be merged there).
 *
 * T13649: the evidence declaration (`CLEO_EVIDENCE_GIT_ROOT`, `GIT_WORK_TREE`
 * or `evidence.gitRoot`) is consulted first, as `resolveEvidenceExecutionRoot`
 * does for evidence tools. Without it, a run whose cwd had been moved to the
 * store root keyed the gate cache to the primary checkout's HEAD even when the
 * caller named its worktree.
 *
 * T14058: the tree comes from {@link resolveEvidenceTree}, the resolver
 * change-set binding uses, so typed gates and a bound test-run never measure
 * different checkouts: the invocation's linked worktree of the declared
 * repository wins, and with `taskId` the task's `task/<id>` worktree is chosen
 * from the main checkout. Only this project's checkout or one of its linked
 * worktrees is accepted; any other candidate is skipped.
 *
 * The merge sweep uses the store's repository to read immutable merge inputs;
 * it neither enters a worker's old checkout nor executes a historical gate.
 *
 * @param projectRoot - CLEO store root (the typed gate's authority).
 * @param cwd - Invocation directory. Defaults to `process.cwd()`.
 * @param env - Where the evidence declaration is read. Defaults to `process.env`.
 * @param taskId - Task whose `task/<id>` worktree may be the tree; null skips that tier.
 * @returns The realpath of the tree typed gates execute in.
 * @task T12625
 * @task T13649
 * @task T14058
 */
export function resolveTypedGateRoot(
  projectRoot: string,
  cwd: string = process.cwd(), // CWD-OK: the invocation tree is the subject (gh#1220)
  env: NodeJS.ProcessEnv = process.env,
  taskId: string | null = null,
): string {
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const root = real(projectRoot);
  if (mergedGateCommit(root)) return projectRoot;
  const ofThisProject = (top: string): boolean =>
    real(top) === root || real(resolveCanonicalProjectRoot(top)) === root;
  const tree = real(resolveEvidenceTree(projectRoot, taskId, cwd, env, ofThisProject).root);
  return tree === root ? projectRoot : tree;
}

/**
 * The tree ONE typed gate runs in, captures its inputs in and is revalidated
 * in: the declared evidence repository its `repo` names (T14078), else
 * `tree` ({@link resolveTypedGateRoot}).
 *
 * @param gate - The typed gate.
 * @param tree - The task's typed-gate tree.
 * @param storeRoot - CLEO store root, whose project context declares repositories.
 * @returns The checkout root the gate uses.
 * @throws When `repo` names a repository the project does not declare, or
 *   one whose path is not a checkout's root.
 * @task T14078
 */
export function gateTreeFor(gate: AcceptanceGate, tree: string, storeRoot: string): string {
  if (gate.repo === undefined) return tree;
  const repo = resolveEvidenceRepository(storeRoot, gate.repo);
  // @sync-invariant none:input-shape a typed gate naming an undeclared repository is refused before it runs; nothing is written
  if (!repo.ok) throw new Error(`Typed gate ${gate.req ?? gate.description}: ${repo.reason}`);
  return repo.root;
}

/**
 * Admission for a batch run without a caller-owned lifetime.
 * An invalid deadline override is not swallowed: {@link runOneGate} resolves it
 * again and reports it as that gate's `error` result, as it always has.
 */
function unownedAdmissionMs(gates: readonly AcceptanceGate[], env?: NodeJS.ProcessEnv): number {
  try {
    return typedGateAdmissionMs(gates, env);
  } catch {
    return TYPED_GATE_BOOKKEEPING_MS;
  }
}

/**
 * Execute all typed `AcceptanceGate` entries and return results.
 *
 * Free-text strings in the acceptance array MUST be filtered by the caller
 * before invoking this function. Only `AcceptanceGate` objects are accepted.
 *
 * @param gates   - Typed gate objects (strings pre-filtered by caller).
 * @param options - Execution options.
 * @returns       Ordered `AcceptanceGateResult[]`, one per gate.
 * @throws If explicit project authority conflicts, metadata is invalid, or admission options are invalid.
 * @remarks Results retain the original gate requirement ID. Process outcomes include target,
 * transport and cleanup observations; they do not by themselves authorize task completion.
 * Declared operation bytes reserve the per-gate capture ceiling before admission. Filesystem
 * calls and regular-expression CPU work are cooperatively checked, not synchronously preempted.
 * Canonical attachment retrieval validates its declared size but is not a streaming read API.
 * @example
 * ```typescript
 * const results = await runGates([{ kind: 'command', description: 'check', cmd: 'node', args: ['check.mjs'] }], { projectRoot: '/project' });
 * ```
 *
 * @epic T760
 * @task T781
 */
export async function runGates(
  gates: AcceptanceGate[],
  options: RunGatesOptions = {},
): Promise<AcceptanceGateResult[]> {
  return runGateBatch(gates, options);
}

/**
 * {@link runGates} with the admission reserve of an enclosing batch: a caller
 * that runs one gate per call (runTaskGates) passes the reserve it fixed at its
 * start, so the reserve does not shrink as the shared deadline nears (T14536).
 */
async function runGateBatch(
  gates: AcceptanceGate[],
  options: RunGatesOptions,
  reserveMs?: number,
  binding?: AcceptanceGateBinding,
): Promise<AcceptanceGateResult[]> {
  const inherited = worktreeScope.getStore();
  if (inherited?.execution && options.execution && inherited.execution !== options.execution)
    throw new Error('Gate execution cannot replace an active captured operation');
  const execution = options.execution ?? inherited?.execution;
  const projectRoot = resolve(
    options.projectRoot ?? execution?.identity.projectRoot ?? getProjectRoot(),
  );
  if (execution && resolve(execution.identity.projectRoot) !== projectRoot)
    throw new Error('Gate execution project does not match captured operation authority');
  const scope = captureProjectScope(projectRoot, {
    ...captureProjectScope(projectRoot, inherited),
    execution,
  });
  const maxOutputBytes = options.maxOutputBytes ?? 1_048_576;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1)
    throw new RangeError('Gate capture byte limit must be a positive safe integer');
  // T12625: execute and fingerprint in the caller's worktree of this project.
  const treeRoot = resolveTypedGateRoot(projectRoot, undefined, undefined, options.taskId ?? null);
  const snapshot = structuredClone(gates);
  const controller = new AbortController();
  const deregister = registerTeardownAbort(controller);
  const deadlineAt =
    execution?.deadlineAt ?? Date.now() + unownedAdmissionMs(snapshot, options.env);
  const processContext = createTaskCommandContext(projectRoot, treeRoot).process(
    options.env ?? process.env,
  );
  const batch: GateCaptureContext = {
    admissionReserveMs: reserveMs ?? admissionReserveMs(deadlineAt - Date.now()),
    cwd: processContext.cwd,
    env: processContext.env,
    execution: {
      deadlineAt,
      signal: execution
        ? AbortSignal.any([execution.signal, controller.signal])
        : controller.signal,
    },
    maxOutputBytes,
    memoryMaxMb: options.memoryMaxMb,
    tasksMax: options.tasksMax,
    systemdControl: options.systemdControl,
  };
  const checkedBy = execution?.identity.actor ?? batch.env['CLEO_AGENT_ID'] ?? CHECKED_BY;
  const cacheMode = options.cache ?? 'off';
  const cacheInputsHash = options.cacheInputsHash;
  if (cacheMode !== 'off' && (snapshot.length !== 1 || !cacheInputsHash))
    throw new Error('Typed gate caching requires one gate per batch and its inputs digest');
  // T12621: the repo state is captured only when the policy reads or writes.
  let cacheState: Awaited<ReturnType<typeof captureGateCacheState>> = null;
  if (cacheMode !== 'off' && TOOL_GATE_KINDS.has(snapshot[0]!.kind)) {
    // T14078: keyed to the HEAD of the tree the gate runs in; a refused
    // repository leaves the state unset and the loop reports the refusal.
    let cacheTree: string | null = null;
    try {
      cacheTree = gateTreeFor(snapshot[0]!, treeRoot, projectRoot);
    } catch {
      cacheTree = null;
    }
    cacheState =
      cacheTree === null
        ? null
        : await captureGateCacheState(cacheTree, mergedGateCommit(cacheTree), options.taskId);
  }
  const cacheKey = cacheState ? loadEvidenceCacheKey() : null;
  const results: AcceptanceGateResult[] = [];
  try {
    return await worktreeScope.run(scope, async () => {
      for (let i = 0; i < snapshot.length; i++) {
        const gate = snapshot[i]!;
        const startMs = Date.now();
        try {
          execution?.assertActive();
          execution?.consume({
            items: 1,
            bytes: gate.kind === 'manual' ? 0 : maxOutputBytes,
          });
          assertGateActive(batch);
          const parsed = acceptanceGateSchema.parse(gate);
          if (!isDeepStrictEqual(parsed, gate))
            throw new Error('Gate includes unsupported or noncanonical fields');
          const gateRoot = gateTreeFor(parsed, treeRoot, projectRoot);
          if (cacheState && cacheKey && (cacheMode === 'use' || cacheMode === 'only')) {
            const lookup = readGateCacheEntry(
              projectRoot,
              parsed,
              cacheState,
              cacheInputsHash!,
              cacheKey,
              mergedGateCommit(gateRoot) && parsed.repo === undefined
                ? options.cacheInputs
                : undefined,
            );
            if (lookup.status === 'hit') {
              const mergeSha = mergedGateCommit(gateRoot);
              const origin = lookup.state;
              if (mergeSha && origin.mergeSha !== mergeSha)
                writeGatePass(
                  projectRoot,
                  parsed,
                  { ...origin, mergeSha },
                  lookup.inputsHash,
                  { ...lookup.observation, index: i },
                  cacheKey,
                  undefined,
                  lookup.createdAt,
                );
              // Re-dated to now (the reuse is this run's check; a bound result
              // may not precede its input capture) and marked, never disguised.
              results.push({
                ...lookup.observation,
                index: i,
                checkedAt: new Date().toISOString(),
                source: 'cache',
                cachedAt: lookup.createdAt,
                ...(mergeSha && binding && origin.treeHash
                  ? {
                      binding: {
                        ...binding,
                        tree: {
                          headSha: origin.head,
                          treeHash: origin.treeHash,
                          clean: origin.clean === true,
                          mergeSha,
                          cwd: binding.invocation
                            ? relative(gateRoot, binding.invocation.cwd) || '.'
                            : '.',
                          inputsHash: treeInputsHash(
                            gateRoot,
                            binding.invocation,
                            binding.artifacts,
                          ),
                        },
                      },
                    }
                  : {}),
              });
              continue;
            }
            // `use` treats an unauthenticated entry as a miss and overwrites it.
            if (lookup.status === 'invalid' && cacheMode === 'only')
              throw new Error(
                `${GATE_CACHE_INVALID_PREFIX} gate "${parsed.req ?? parsed.description}": ${lookup.reason}. ` +
                  'It was not used. Run `cleo verify <taskId> --run` (a pass replaces the entry), or pass --run-typed on this write',
              );
          }
          if (cacheMode === 'only' && TOOL_GATE_KINDS.has(parsed.kind)) {
            // T13693: say which key part moved since the last stored pass.
            const why =
              cacheState && cacheKey
                ? describeGateCacheMiss(
                    projectRoot,
                    parsed,
                    cacheState,
                    cacheInputsHash!,
                    options.cacheInputs,
                  )
                : null;
            const { taskId } = options;
            const mergeSha = mergedGateCommit(gateRoot);
            const remedy =
              mergeSha &&
              taskId &&
              mergedGateRemedy(taskId, parsed.req ?? String(i), () =>
                mergedGateVerifyCommand(taskId, projectRoot, gateRoot, mergeSha, parsed.req),
              );
            throw new Error(
              `${gateNotCachedMessage(parsed, cacheState !== null, cacheKey !== null)}${why ? ` ${why}` : ''}${remedy ? ` Run \`${remedy}\`.` : ''}`,
            );
          }
          if (mergedGateCommit(gateRoot) && isCacheableGate(parsed))
            // @sync-invariant none:input-shape the merge sweep cannot execute a historical gate against the live checkout
            throw new Error('Merge-tree verification only reads cached typed-gate passes');
          const observed: AcceptanceGateResult = {
            ...(await runOneGate(
              parsed,
              i,
              gateRoot,
              options.skipManual ?? true,
              {
                ...batch,
                ...createTaskCommandContext(projectRoot, gateRoot).process(batch.env),
              },
              projectRoot,
            )),
            source: 'executed',
          };
          if (cacheState && cacheKey && cacheMode !== 'only') {
            const after = await captureGateCacheState(gateRoot, undefined, options.taskId);
            writeGatePass(
              projectRoot,
              parsed,
              {
                ...cacheState,
                clean:
                  cacheState.clean === true &&
                  after?.clean === true &&
                  after.head === cacheState.head &&
                  after.treeHash === cacheState.treeHash,
              },
              cacheInputsHash!,
              observed,
              cacheKey,
              options.cacheInputs,
            );
          }
          results.push(observed);
        } catch (error) {
          results.push(
            makeResult(
              i,
              gate,
              'error',
              Date.now() - startMs,
              undefined,
              error instanceof AdmissionTimeoutError
                ? `${GATE_ADMISSION_REFUSED_PREFIX} ${error.message}`
                : error instanceof Error
                  ? error.message
                  : String(error),
            ),
          );
        }
      }
      return results.map((result) => ({ ...result, checkedBy }));
    });
  } finally {
    deregister();
  }
}

/**
 * The key a merged-CI proof of one typed gate is stored under (T14484): the
 * task and the gate's requirement id (its acceptance index when it has none).
 *
 * @param taskId - Task that owns the gate.
 * @param gate - The typed gate.
 * @param index - Its acceptance index.
 * @returns The proof key.
 * @example
 * ```ts
 * typedGateProofKey('T1', gate, 2); // 'T1#REQ-1'
 * ```
 */
export function typedGateProofKey(taskId: string, gate: AcceptanceGate, index: number): string {
  return `${taskId}#${gate.req ?? `index:${index}`}`;
}

/**
 * The merge sweep's proof that the merge commit's green CI ran this task's
 * typed gate (T14484); undefined outside the sweep, for an advisory gate, or
 * for another task's gate.
 *
 * @param taskId - Task that owns the gate.
 * @param gate - The typed gate.
 * @param index - Its acceptance index.
 * @returns The proof text, or undefined.
 */
export function ciProofFor(
  taskId: string,
  gate: AcceptanceGate,
  index: number,
): string | undefined {
  if (gate.advisory) return undefined;
  return worktreeScope.getStore()?.typedGateCiProven?.get(typedGateProofKey(taskId, gate, index));
}

/**
 * What a typed gate without proof needs in the merge sweep: the review command when its test file
 * changed after the merge (T15622), else a run on the merge tree ({@link mergedGateVerifyCommand}).
 *
 * @param taskId - Task that owns the gate.
 * @param label - Its requirement, or its acceptance index when it has none.
 * @param run - Builds the command that runs the gate on the merge tree.
 * @returns The command to print.
 * @task T15622
 */
export function mergedGateRemedy(taskId: string, label: string, run: () => string): string {
  return worktreeScope.getStore()?.typedGateReview?.get(`${taskId}#${label}`) ?? run();
}

/** Immutable commit only while the merge sweep is judging this project's own repository. */
function mergedGateCommit(tree: string): string | undefined {
  const scope = worktreeScope.getStore();
  return scope?.typedGateCommit &&
    resolve(resolveCanonicalProjectRoot(tree)) === resolve(scope.worktreeRoot)
    ? scope.typedGateCommit
    : undefined;
}

/** Digest of a gate's inputs with every path made relative to `tree` (T12625). */
function treeInputsHash(
  tree: string,
  invocation: AcceptanceGateInvocation | undefined,
  artifacts: readonly AcceptanceGateArtifact[],
): string {
  const rel = (path: string): string => relative(tree, path) || '.';
  // T14063: an executable inside the tree (node_modules/.bin) is tree-relative too.
  const exe = invocation?.executable;
  return createHash('sha256')
    .update(
      JSON.stringify({
        invocation: invocation
          ? {
              ...invocation,
              cwd: rel(invocation.cwd),
              ...(exe && isWithin(tree, exe) ? { executable: rel(exe) } : {}),
            }
          : null,
        artifacts: artifacts.map((a) => ({ ...a, path: rel(a.path) })),
      }),
    )
    .digest('hex');
}

/**
 * Content binding for a result verified in `tree`, or `undefined` when the tree
 * is not a git checkout (the result then keeps exact path-bound revalidation).
 */
function captureTreeBinding(
  tree: string,
  invocation: AcceptanceGateInvocation | undefined,
  artifacts: readonly AcceptanceGateArtifact[],
): AcceptanceGateTreeBinding | undefined {
  const headSha = gitOut(tree, ['rev-parse', 'HEAD']);
  if (headSha === null || !/^[0-9a-f]{40}$/.test(headSha)) return undefined;
  const treeHash = gitOut(tree, ['rev-parse', `${headSha}^{tree}`]);
  const dirty = gitOut(tree, ['status', '--porcelain', '--untracked-files=no']);
  const base = resolveDefaultBranchRef(tree)?.ref ?? null;
  const baseSha = base ? gitOut(tree, ['merge-base', base, headSha]) : null;
  return {
    headSha,
    clean: dirty === '',
    ...(treeHash && /^[0-9a-f]{40}$/.test(treeHash) ? { treeHash } : {}),
    cwd: invocation ? relative(tree, invocation.cwd) || '.' : '.',
    inputsHash: treeInputsHash(tree, invocation, artifacts),
    ...(baseSha && /^[0-9a-f]{40}$/.test(baseSha) ? { baseSha } : {}),
  };
}

/**
 * A typed result was verified in another tree of this project and cannot be
 * accepted from the completing tree. Carries the exact re-verify command.
 *
 * @task T12625
 */
export class TypedRevalidationError extends Error {
  /** The command that re-verifies the task's typed gates in the completing tree. */
  readonly fix: string;

  constructor(message: string, fix: string) {
    super(message);
    this.name = 'TypedRevalidationError';
    this.fix = fix;
  }
}

/**
 * Build the exact command that caches a pass in a fresh checkout of the merge.
 *
 * The checkout gets dependencies the way a provisioned worktree does (T14625):
 * when the merge tracks `pnpm-lock.yaml`, the worker install recipe
 * ({@link workerInstallCommand}) runs inside it with a frozen lockfile and the
 * checkout's own store. Linking only the root `node_modules` left every
 * workspace package's own `node_modules` missing. Without a pnpm lockfile
 * (npm, Yarn, Bun keep one root `node_modules`) the source checkout's root
 * `node_modules` is linked, as before. The install writes only
 * untracked paths, so the checkout stays clean and equal to the merge tree.
 *
 * After the gate run, pass or fail, the checkout is removed with
 * `git worktree remove` WITHOUT `--force` (T14628): git refuses when the
 * checkout holds a tracked change or a non-ignored untracked file, and then
 * the checkout is kept and its path printed to stderr. Untracked install
 * artefacts the command made are deleted first, since a project need not
 * ignore them: the `.pnpm-store` the install writes, its `node_modules`
 * directories, and the root `node_modules` link (a `node_modules/` ignore
 * rule misses a symlink). Only untracked, non-ignored paths named
 * `node_modules` or `.pnpm-store` are deleted, never tracked content. An
 * INT or TERM during the run removes the checkout the same way and exits 130
 * or 143; otherwise the command exits with the gate run's own status (75
 * stays 75). Everything runs in a subshell, so the caller's shell keeps its
 * directory and traps. A recorded pass stays valid after removal: it binds
 * to the merge's tree hash and tree-relative inputs, never to the path.
 *
 * @param taskId - Task whose gate must run.
 * @param storeRoot - CLEO project root that owns the task store.
 * @param root - Existing repository from which to create the checkout.
 * @param mergeSha - Immutable merge commit to verify.
 * @param req - Optional requirement to run alone.
 * @returns Shell command that leaves the existing checkout untouched.
 */
export function mergedGateVerifyCommand(
  taskId: string,
  storeRoot: string,
  root: string,
  mergeSha: string,
  req?: string,
): string {
  const context = createTaskCommandContext(storeRoot, root);
  const nodeModules = join(root, 'node_modules');
  const checkout = '"$cleo_gate_checkout"';
  // T15068: the checkout lives in CLEO's scratch root with a registry record
  // (owner pid and start time = this shell), so when the shell dies cleo gc and
  // the janitor dispose of it through disposeWorktree (reclaimScratch).
  const scratchRoot = getCleoScratchRoot();
  // The record is written when the shell runs (not when this string is
  // built), so the printed command stays the same between calls.
  const record =
    `node -e 'const [d, p, s = ""] = process.argv.slice(1); const n = Date.now(); ` +
    `require("fs").writeFileSync(d + ".json", JSON.stringify({ schemaVersion: 1, ` +
    `owner: "tasks/gate-runner", purpose: "gate-checkout", pid: Number(p), ` +
    `host: require("os").hostname(), createdAt: new Date(n).toISOString(), ` +
    `expiresAt: new Date(n + ${DEFAULT_SCRATCH_TTL_MS}).toISOString(), ` +
    `pidStart: s.trim().replace(/\\s+/g, " ") || null }))' "$cleo_gate_checkout" "$$" ` +
    // The owner's start time, so a reused pid is not mistaken for the owner.
    `"$(TZ=UTC LC_ALL=C LANG=C ps -o lstart= -p $$ 2>/dev/null)"`;
  return (
    `( mkdir -p ${shellQuoteAlways(scratchRoot)} && ` +
    `cleo_gate_checkout=$(mktemp -d ${shellQuoteAlways(join(scratchRoot, 'tasks-gate-runner-gate-checkout-XXXXXX'))}) && ` +
    `${record} && git -C ${shellQuoteAlways(root)} worktree add --detach ${checkout} ${shellQuoteAlways(mergeSha)} || exit; ` +
    `cleo_gate_cleanup() { ` +
    // Untracked, non-ignored install artefacts only; a quoted (unusual) path matches no pattern and is kept.
    `git -C ${checkout} ls-files --others --exclude-standard --directory | while IFS= read -r p; do ` +
    `case "$p" in node_modules|node_modules/|*/node_modules|*/node_modules/|.pnpm-store|.pnpm-store/) ` +
    // No trailing slash: rm -rf on "link/" could follow the root node_modules link.
    `rm -rf "$cleo_gate_checkout/\${p%/}";; esac; done; ` +
    `git -C ${shellQuoteAlways(root)} worktree remove ${checkout} && rm -f "$cleo_gate_checkout.json" || ` +
    `echo "cleo: kept the gate checkout $cleo_gate_checkout (git worktree remove refused)" >&2; }; ` +
    `trap 'cleo_gate_cleanup; exit 130' INT; trap 'cleo_gate_cleanup; exit 143' TERM; ` +
    `( cd ${checkout} && ` +
    // The store path is relative: the shell, not this string, knows the checkout.
    `if [ -f pnpm-lock.yaml ]; then ${workerInstallCommand('.')}; ` +
    // Other managers (npm, Yarn, Bun) keep one root node_modules: link the source checkout's.
    `elif [ -d ${shellQuoteAlways(nodeModules)} ] && [ ! -e node_modules ]; then ln -s ${shellQuoteAlways(nodeModules)} node_modules; fi && ` +
    `${context.cleoInShellDir(checkout, `cleo verify ${taskId} --run${req ? ` --req ${shellQuoteAlways(req)}` : ''}`)} ); ` +
    `cleo_gate_status=$?; trap - INT TERM; cleo_gate_cleanup; exit "$cleo_gate_status" )`
  );
}

/** Exact command that re-records testsPassed (re-running typed gates) in `tree`. */
function reverifyCommand(task: Task, tree: string, storeRoot: string): string {
  const atoms = (task.verification?.evidence?.testsPassed?.atoms ?? []).flatMap((atom) => {
    switch (atom.kind) {
      case 'tool':
        return [`tool:${atom.tool}`];
      case 'test-run':
        return [`test-run:${atom.path}`];
      case 'satisfies':
        return [
          `satisfies:${atom.targetTaskId}#${atom.targetAcAlias ?? atom.resolvedAcUuid ?? ''}`,
        ];
      default:
        return [];
    }
  });
  const evidence = atoms.length > 0 ? atoms.join(';') : 'tool:test';
  return createTaskCommandContext(storeRoot, tree).cleo(
    `cleo verify ${task.id} --gate testsPassed --evidence ${shellQuoteAlways(evidence)}`,
  );
}

/** A squash or rebase must carry the clean tree or every path of the verified change. */
function mergeCarriesPass(tree: string, bound: AcceptanceGateTreeBinding, merge: string): boolean {
  if (!bound.clean || !bound.treeHash || (bound.mergeSha && bound.mergeSha !== merge)) return false;
  if (gitOut(tree, ['rev-parse', `${bound.headSha}^{tree}`]) !== bound.treeHash) return false;
  if (gitOut(tree, ['rev-parse', `${merge}^{tree}`]) === bound.treeHash) return true;
  return (
    !!bound.baseSha &&
    gitOut(tree, ['merge-base', bound.headSha, merge]) === bound.baseSha &&
    evidenceChangeDrift(tree, bound.baseSha, bound.headSha, merge)?.length === 0
  );
}

/** Revalidate the clean change and its inputs, returning the PR merge used in place of ancestry. */
function assertTreeEquivalent(
  task: Task,
  gateLabel: string,
  bound: AcceptanceGateTreeBinding,
  tree: string,
  projectRoot: string,
  invocation: AcceptanceGateInvocation | undefined,
  artifacts: readonly AcceptanceGateArtifact[],
): string | undefined {
  const implemented = task.verification?.evidence?.implemented?.atoms ?? [];
  const fix = implemented.some((atom) => atom.kind === 'pr')
    ? rebindCommand(task, tree, projectRoot)
    : `${reverifyCommand(task, tree, projectRoot)} --run-typed`;
  const mergeCommit = mergedGateCommit(tree);
  if (mergeCommit) {
    if (
      mergeCarriesPass(tree, bound, mergeCommit) &&
      treeInputsHash(tree, invocation, artifacts) === bound.inputsHash
    )
      return mergeCommit;
    // @sync-invariant none:input-shape a stored typed pass must prove the immutable merge inputs before completion
    throw new TypedRevalidationError(
      `Typed requirement ${gateLabel} ${bound.treeHash ? `inputs do not match merge commit ${mergeCommit.slice(0, 12)}` : 'has no recorded tree hash; re-run verification to migrate the stored pass'}`,
      mergedGateRemedy(task.id, gateLabel, () =>
        mergedGateVerifyCommand(task.id, projectRoot, tree, mergeCommit, gateLabel),
      ),
    );
  }
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  if (real(resolveCanonicalProjectRoot(tree)) !== real(projectRoot))
    throw new TypedRevalidationError(
      `Typed requirement ${gateLabel}: ${tree} is not a checkout of this project`,
      fix,
    );
  if (!bound.clean)
    throw new TypedRevalidationError(
      `Typed requirement ${gateLabel} was verified on a dirty tree at ${bound.headSha.slice(0, 12)}; its result cannot be carried to ${tree}`,
      fix,
    );
  let carried: string | undefined;
  if (gitOut(tree, ['merge-base', '--is-ancestor', bound.headSha, 'HEAD']) === null) {
    for (const atom of implemented) {
      if (
        atom.kind === 'pr' &&
        atom.taskId === task.id &&
        atom.headSha === bound.headSha &&
        /^[0-9a-f]{40}$/.test(atom.mergeCommitSha) &&
        gitOut(tree, ['merge-base', '--is-ancestor', atom.mergeCommitSha, 'HEAD']) !== null &&
        mergeCarriesPass(tree, bound, atom.mergeCommitSha)
      ) {
        carried = atom.mergeCommitSha;
        break;
      }
    }
    if (!carried)
      throw new TypedRevalidationError(
        `Typed requirement ${gateLabel} was verified at ${bound.headSha.slice(0, 12)}, which is not in ${tree}'s HEAD — record the merged PR or re-run the typed gates here`,
        fix,
      );
  }
  if (treeInputsHash(tree, invocation, artifacts) !== bound.inputsHash)
    throw new TypedRevalidationError(
      `Typed requirement ${gateLabel} inputs changed since verification (${tree})`,
      fix,
    );
  // Round 3: the merge being an ancestor proves the change ARRIVED, not that it
  // is still there — a later revert leaves the ancestry and the declared gate
  // inputs intact. Every path the verified change touched must still hold the
  // verified bytes here. Without a recorded fork point the change set is
  // unknown, so only an exact tree match on the recorded PR can stand.
  if (carried && gitOut(tree, ['rev-parse', 'HEAD^{tree}']) === bound.treeHash) return carried;
  if (!carried && bound.baseSha === bound.headSha) return;
  if (!bound.baseSha)
    throw new TypedRevalidationError(
      `Typed requirement ${gateLabel} has no recorded fork point, so the verified change cannot be compared in ${tree}`,
      fix,
    );
  const drift = evidenceChangeDrift(tree, bound.baseSha, bound.headSha, 'HEAD');
  if (drift === null)
    throw new TypedRevalidationError(
      `Typed requirement ${gateLabel}: cannot read the verified change ${bound.baseSha.slice(0, 12)}..${bound.headSha.slice(0, 12)} in ${tree}`,
      fix,
    );
  if (drift.length)
    throw new TypedRevalidationError(
      `Typed requirement ${gateLabel}: the verified change was changed on ${tree} since verification: ${drift.join(', ')}`,
      fix,
    );
  return carried;
}

/**
 * Run task requirements with their canonical AC and bounded input snapshots.
 * @param task - Captured task, including its complete mixed acceptance array.
 * @param criteria - Current normalized acceptance rows from the same task snapshot.
 * @param options - Existing explicitly admitted verification lifetime and process limits.
 * @returns Results bound to original mixed-array indexes, identities and input bytes.
 * @remarks This function never writes a result. The canonical verifier must compare
 * task/criterion freshness again and persist results plus receipt in one transaction.
 * Untracked harnesses are included; undeclared runtime dependencies are not inferred.
 * @example
 * ```typescript
 * const results = await runTaskGates(task, rows, { projectRoot, execution });
 * ```
 */
export async function runTaskGates(
  task: Task,
  criteria: readonly AcRow[],
  options: RunGatesOptions,
): Promise<AcceptanceGateResult[]> {
  const execution = options.execution ?? worktreeScope.getStore()?.execution;
  if (!execution || execution.identity.operation !== 'check.gate.verify')
    throw new Error(
      'Typed verification requires an explicitly admitted check.gate.verify lifetime',
    );
  const root = resolve(options.projectRoot ?? execution.identity.projectRoot);
  const scope = captureProjectScope(root, {
    ...captureProjectScope(root, worktreeScope.getStore()),
    execution,
  });
  const snapshot = structuredClone(task);
  const rows = structuredClone([...criteria]).sort((a, b) => a.ordinal - b.ordinal);
  assertCriterionProjection(snapshot, rows);
  const env = { ...(options.env ?? process.env) };
  const verificationId = randomUUID();
  const tree = resolveTypedGateRoot(root, undefined, undefined, snapshot.id);
  // T14536: one reserve for every gate, fixed from the budget at the start.
  const reserveMs = admissionReserveMs(execution.remainingMs());
  return worktreeScope.run(scope, async () => {
    const results: AcceptanceGateResult[] = [];
    for (const [index, gate] of (snapshot.acceptance ?? []).entries()) {
      if (typeof gate === 'string') continue;
      execution.assertActive();
      const capturedAt = new Date().toISOString();
      // T12718 review: a gate whose command is refused (shell syntax, open
      // quote) becomes ITS OWN `error` result. Throwing here rejected the whole
      // batch, and the verify engine turned that into E_GENERAL, discarding
      // every other gate's verdict.
      // T14078: a gate naming a declared evidence repository runs there; an
      // undeclared one is this gate's error, never a run in another tree.
      let gateRoot = tree;
      let repoRefusal: string | undefined;
      try {
        gateRoot = gateTreeFor(gate, tree, root);
      } catch (error) {
        repoRefusal = error instanceof Error ? error.message : String(error);
      }
      const { invocation, refusal: invocationRefusal } = resolveInvocation(gate, gateRoot, env);
      // T13527: an input that cannot be captured (an ambiguous symlink, an
      // escape) is THIS gate's error, not a rejection of every gate in the
      // batch. A cancellation still propagates.
      let artifacts: AcceptanceGateArtifact[] = [];
      let snapshotRefusal: string | undefined;
      try {
        artifacts = await snapshotGateInputs(snapshot, gate, invocation, execution, gateRoot);
      } catch (error) {
        execution.assertActive();
        snapshotRefusal = `Typed gate inputs could not be captured: ${error instanceof Error ? error.message : String(error)}`;
      }
      const refusal = repoRefusal ?? invocationRefusal ?? snapshotRefusal;
      const binding: AcceptanceGateBinding = {
        version: 1,
        verificationId,
        identity: { ...execution.identity },
        taskId: snapshot.id,
        criterionId: rows[index]!.id,
        criterionHash: acTextHash(rows[index]!.text),
        gateHash: createHash('sha256').update(acItemToText(gate)).digest('hex'),
        capturedAt,
        deadlineAt: execution.deadlineAt,
        ...(invocation ? { invocation } : {}),
        artifacts,
      };
      const treeBinding = captureTreeBinding(gateRoot, invocation, artifacts);
      if (treeBinding) binding.tree = treeBinding;
      const observed = refusal
        ? {
            ...makeResult(index, gate, 'error', 0, undefined, refusal),
            checkedBy: execution.identity.actor,
          }
        : (
            await runGateBatch(
              [gate],
              {
                ...options,
                projectRoot: root,
                taskId: snapshot.id,
                env,
                execution,
                ...(options.cache && options.cache !== 'off'
                  ? {
                      cacheInputsHash: gateInputsHash(invocation, artifacts),
                      cacheInputs: {
                        invocation,
                        environmentHash: invocation?.environmentHash ?? null,
                        artifacts,
                      },
                    }
                  : {}),
              },
              reserveMs,
              binding,
            )
          )[0]!;
      let result: AcceptanceGateResult = {
        ...observed,
        index,
        binding: observed.binding ?? binding,
      };
      if (observed.source === 'executed' && binding.tree) {
        const afterTree = captureTreeBinding(gateRoot, invocation, artifacts);
        binding.tree.clean =
          binding.tree.clean &&
          afterTree?.clean === true &&
          afterTree.headSha === binding.tree.headSha &&
          afterTree.treeHash === binding.tree.treeHash;
      }
      // T13525: a cache-only run must not wipe a stored pass that still proves
      // this exact gate on these exact inputs (a commit moved HEAD, which keys
      // the cache, but changed nothing the gate reads).
      if (result.errorMessage?.startsWith(GATE_NOT_CACHED_PREFIX)) {
        const reused = reusableStoredPass(
          options.priorResults,
          index,
          gate,
          binding,
          snapshot,
          gateRoot,
          root,
        );
        if (reused) result = reused;
      }
      try {
        // A gate whose inputs were never captured has nothing to compare.
        const after = snapshotRefusal
          ? artifacts
          : await snapshotGateInputs(snapshot, gate, invocation, execution, gateRoot);
        if (!isDeepStrictEqual(after, artifacts))
          throw new Error('Verification inputs changed during execution');
      } catch (error) {
        result = {
          ...result,
          result: 'error',
          errorMessage: error instanceof Error ? error.message : String(error),
        };
      }
      results.push(acceptanceGateResultSchema.parse(result));
    }
    return results;
  });
}

/**
 * The stored pass for `index`, re-bound to this run, when it proves the same
 * thing a cache entry would: same gate kind and REQ-ID, criterion id and text
 * hash, gate definition hash, invocation and input bytes (T13525). Marked
 * `source: 'cache'` with the original capture time, like a cache hit.
 */
function reusableStoredPass(
  prior: readonly AcceptanceGateResult[] | undefined,
  index: number,
  gate: AcceptanceGate,
  binding: AcceptanceGateBinding,
  task: Task,
  tree: string,
  projectRoot: string,
): AcceptanceGateResult | null {
  const stored = prior?.find((r) => r.index === index);
  const was = stored?.binding;
  if (
    !stored ||
    !was ||
    stored.result !== 'pass' ||
    stored.kind !== gate.kind ||
    stored.req !== gate.req ||
    was.taskId !== binding.taskId ||
    was.criterionId !== binding.criterionId ||
    was.criterionHash !== binding.criterionHash ||
    was.gateHash !== binding.gateHash ||
    was.identity?.projectId !== binding.identity.projectId ||
    was.identity?.projectRoot !== binding.identity.projectRoot
  )
    return null;
  const sameInputs =
    isDeepStrictEqual(was.invocation, binding.invocation) &&
    isDeepStrictEqual(was.artifacts, binding.artifacts);
  if (!sameInputs && !isCacheableGate(gate)) return null;
  // The same checkout path can also have switched from the PR head to its squash.
  const rewritten =
    was.tree &&
    binding.tree &&
    was.tree.headSha !== binding.tree.headSha &&
    gitOut(tree, ['merge-base', '--is-ancestor', was.tree.headSha, binding.tree.headSha]) === null;
  let mergeSha: string | undefined;
  if (mergedGateCommit(tree) || !sameInputs || was.tree?.mergeSha || rewritten) {
    if (!was.tree) return null;
    try {
      mergeSha = assertTreeEquivalent(
        task,
        gate.req ?? String(index),
        was.tree,
        tree,
        projectRoot,
        binding.invocation,
        binding.artifacts,
      );
      if (!sameInputs && !mergeSha) return null;
    } catch {
      return null;
    }
  }
  // Re-dated to now, as a cache hit is: a bound result may not precede its capture.
  return {
    ...stored,
    index,
    binding: {
      ...binding,
      ...(was.tree ? { tree: { ...was.tree, ...(mergeSha ? { mergeSha } : {}) } } : {}),
    },
    checkedAt: new Date().toISOString(),
    checkedBy: binding.identity.actor,
    source: 'cache',
    cachedAt: stored.cachedAt ?? was.capturedAt,
  };
}

/**
 * Build the existing audit detail payload for one validated typed-result batch.
 * @param results - Exact result array that is persisted alongside this receipt.
 * @param passed - Overall verification outcome at the time of recording.
 * @returns The canonical receipt detail shape with deterministic result-byte hash.
 * @throws Error when results are absent, unbound, duplicated or belong to different batches.
 * @remarks This serializer establishes shape and byte identity, not execution authority.
 * The caller must persist the receipt and results in the same owning transaction.
 * @example
 * ```ts
 * const details = createTaskGateReceipt(results, verification.passed);
 * await transaction.appendLog({ action: 'gate.verify.typed', taskId, details });
 * ```
 */
export function createTaskGateReceipt(
  results: readonly AcceptanceGateResult[],
  passed: boolean,
): AcceptanceGateVerificationReceipt {
  const first = results[0]?.binding;
  if (!first) throw new Error('Typed receipt requires a bound result batch');
  const indexes = new Set<number>();
  const criteria = new Set<string>();
  for (const candidate of results) {
    const result = acceptanceGateResultSchema.parse(candidate);
    const binding = result.binding;
    if (
      !binding ||
      binding.verificationId !== first.verificationId ||
      binding.taskId !== first.taskId ||
      !isDeepStrictEqual(binding.identity, first.identity) ||
      binding.deadlineAt !== first.deadlineAt ||
      indexes.has(result.index) ||
      criteria.has(binding.criterionId)
    )
      throw new Error('Typed receipt requires one batch owner and unique criterion results');
    indexes.add(result.index);
    criteria.add(binding.criterionId);
  }
  const cached = results
    .filter((result) => result.source === 'cache')
    .map((result) => ({ index: result.index, cachedAt: result.cachedAt! }));
  return {
    verificationId: first.verificationId,
    resultHash: createHash('sha256').update(JSON.stringify(results)).digest('hex'),
    operation: 'check.gate.verify',
    passed,
    // T12621: omitted when nothing was reused, so earlier receipts still match.
    ...(cached.length > 0 ? { cached } : {}),
  };
}

/**
 * Why a stored typed result no longer stands for `gate` on `task`, or null
 * when its result, kind, REQ-ID and binding (task, owner, criterion id,
 * criterion text hash, gate definition hash) all match. The one predicate
 * `cleo complete`'s revalidation and `cleo done --plan` share (T13502), so
 * the plan never reads as a pass what completion refuses.
 *
 * @param result - The stored typed result for the gate's index.
 * @param task - The task (its id).
 * @param gate - The gate at that index now.
 * @param row - The AC row at that index now.
 * @param owner - The project identity and root completing; omitted, the owner is not compared.
 * @param requirePassing - True when only a pass may stand (completion, planning).
 * @returns The reason, worded to follow "Typed requirement <id> ", or null.
 * @task T13502
 */
export function typedResultStaleReason(
  result: AcceptanceGateResult,
  task: Pick<Task, 'id'>,
  gate: AcceptanceGate,
  row: Pick<AcRow, 'id' | 'text'>,
  owner?: { projectId: string; projectRoot: string },
  requirePassing = true,
): string | null {
  const binding = result.binding;
  if (
    (requirePassing && result.result !== 'pass') ||
    !binding ||
    result.kind !== gate.kind ||
    result.req !== gate.req
  )
    return 'lacks a passing bound result';
  if (
    binding.taskId !== task.id ||
    (owner !== undefined &&
      (binding.identity.projectId !== owner.projectId ||
        binding.identity.projectRoot !== owner.projectRoot)) ||
    binding.criterionId !== row.id ||
    binding.criterionHash !== acTextHash(row.text) ||
    binding.gateHash !== createHash('sha256').update(acItemToText(gate)).digest('hex')
  )
    return 'binding is stale or belongs to another owner';
  return null;
}

/** One revalidation pass over a task's stored typed results. */
interface TypedRevalidationScope {
  task: Task;
  rows: readonly AcRow[];
  results: readonly AcceptanceGateResult[];
  execution: OperationExecutionContext;
  /** CLEO store root completing the task. */
  root: string;
  /** Tree the typed gates are revalidated in ({@link resolveTypedGateRoot}). */
  tree: string;
  env: NodeJS.ProcessEnv;
  requirePassing: boolean;
}

/** Whether `path` is `dir` or lies under it. */
function isWithin(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Whether `binding` was verified in `tree` itself (T14063). The bound tree is
 * the invocation's cwd less its recorded tree-relative part; a gate without an
 * invocation was verified here when every input it captured lies in `tree`.
 */
function boundInTree(binding: AcceptanceGateBinding, tree: string): boolean {
  if (binding.invocation && binding.tree) {
    const up = binding.tree.cwd === '.' ? [] : binding.tree.cwd.split(/[\\/]/).map(() => '..');
    return resolve(binding.invocation.cwd, ...up) === tree;
  }
  if (binding.invocation) return isWithin(tree, binding.invocation.cwd);
  return binding.artifacts.every((artifact) => isWithin(tree, artifact.path));
}

/**
 * What moved between a result verified in this tree and the inputs now
 * (T14063): the invocation, the named environment entries and executable, or
 * the input files. Worded to follow "Typed requirement <id> ".
 */
function describeTypedDrift(
  bound: AcceptanceGateBinding,
  current: AcceptanceGateInvocation | undefined,
  artifacts: readonly AcceptanceGateArtifact[],
  tree: string,
): string {
  const parts: string[] = [];
  const was = bound.invocation;
  if (!was || !current) {
    if (was !== current) parts.push('invocation changed (it now runs no process)');
  } else {
    const moved = [
      ...(was.command !== current.command ? ['command'] : []),
      ...(!isDeepStrictEqual(was.args, current.args) ? ['arguments'] : []),
      ...(was.cwd !== current.cwd ? ['working directory'] : []),
    ];
    if (moved.length > 0) parts.push(`invocation changed (${moved.join(', ')})`);
    else if (was.environmentHash !== current.environmentHash) {
      if (!was.environmentKeys) {
        parts.push(
          'environment changed (verified before T14063, when the whole PATH was an input)',
        );
      } else {
        const now = current.environmentKeys ?? {};
        const names = [...new Set([...Object.keys(was.environmentKeys), ...Object.keys(now)])]
          .filter((name) => was.environmentKeys?.[name] !== now[name])
          .sort();
        if (was.executable !== current.executable)
          names.push(
            `executable ${was.executable ?? '(none)'} -> ${current.executable ?? '(none)'}`,
          );
        parts.push(`environment changed (${names.join(', ') || 'unknown'})`);
      }
    }
  }
  const before = new Map(bound.artifacts.map((a) => [a.path, a.sha256]));
  const after = new Map(artifacts.map((a) => [a.path, a.sha256]));
  const changed = [...new Set([...before.keys(), ...after.keys()])]
    .filter((path) => before.get(path) !== after.get(path))
    .map((path) => relative(tree, path) || path)
    .sort();
  if (changed.length > 0) parts.push(`input bytes changed (${changed.join(', ')})`);
  return `${parts.join('; ') || 'inputs changed'} since verification`;
}

/**
 * The cheapest command that re-binds a task's typed results in `tree`
 * (T14063): re-record a gate whose evidence runs nothing (`implemented`, when
 * its atoms are commits, files, PRs, decisions and criterion links) with
 * `--run-typed`, which re-runs only the typed gates no current pass covers.
 * Otherwise it re-records testsPassed ({@link reverifyCommand}).
 */
function rebindCommand(task: Task, tree: string, storeRoot: string): string {
  const atoms = task.verification?.evidence?.implemented?.atoms ?? [];
  const cheap = atoms.map((atom) => {
    switch (atom.kind) {
      case 'commit':
        return `commit:${atom.sha}`;
      case 'files':
        return `files:${atom.files.map((f) => f.path).join(',')}`;
      case 'decision':
        return `decision:${atom.decisionId}`;
      case 'pr':
        return `pr:${atom.prNumber}`;
      case 'satisfies':
        return `satisfies:${atom.targetTaskId}#${atom.targetAcAlias ?? atom.resolvedAcUuid ?? atom.targetAcId ?? ''}`;
      default:
        return null;
    }
  });
  const context = createTaskCommandContext(storeRoot, tree);
  if (cheap.length === 0 || cheap.some((atom) => atom === null))
    return `${reverifyCommand(task, tree, storeRoot)} --run-typed`;
  return context.cleo(
    `cleo verify ${task.id} --gate implemented --evidence ${shellQuoteAlways(cheap.join(';'))} --run-typed`,
  );
}

/** Revalidate the stored result of the typed gate at `index`; throws when it does not stand. */
async function revalidateTypedResult(
  scope: TypedRevalidationScope,
  index: number,
  gate: AcceptanceGate,
): Promise<void> {
  const { task, rows, results, execution, root, env, requirePassing } = scope;
  execution.assertActive();
  const matches = results.filter((result) => result.index === index);
  if (matches.length !== 1)
    throw new Error(`Typed requirement ${gate.req ?? index} has no unique verified result`);
  // Judged before its shape: a result synced from another device names no
  // absolute path (T16407), and belongs to another owner, not to a broken store.
  const stale = typedResultStaleReason(
    matches[0]!,
    task,
    gate,
    rows[index]!,
    { projectId: execution.identity.projectId, projectRoot: root },
    requirePassing,
  );
  if (stale) throw new Error(`Typed requirement ${gate.req ?? index} ${stale}`);
  const result = acceptanceGateResultSchema.parse(matches[0]);
  const binding = result.binding!;
  // T14078: revalidated in the tree it runs in, its declared repository when it names one.
  const tree = gateTreeFor(gate, scope.tree, root);
  // A refused command is bound without an invocation (T12718 review), so it
  // revalidates as the unmet `error` it was recorded as.
  const { invocation: resolved } = resolveInvocation(gate, tree, env);
  // T13527: an unmet result recorded because its inputs could not be
  // captured has nothing to re-capture; completion (requirePassing) never
  // reaches here with it, because only a pass stands there.
  let artifacts: AcceptanceGateArtifact[];
  try {
    artifacts = await snapshotGateInputs(task, gate, resolved, execution, tree);
  } catch (error) {
    execution.assertActive();
    if (!requirePassing && result.result !== 'pass') return;
    throw error;
  }
  // T14063: a receipt recorded before T14063 is compared in its own shape.
  const invocation =
    resolved && binding.invocation && !binding.invocation.environmentKeys
      ? legacyInvocation(gate, resolved, env)
      : resolved;
  if ((mergedGateCommit(tree) || binding.tree?.mergeSha) && isCacheableGate(gate)) {
    if (!binding.tree)
      // @sync-invariant none:input-shape legacy receipts without a captured tree cannot prove the merge tree
      throw new TypedRevalidationError(
        `Typed requirement ${gate.req ?? index} has no clean-tree proof; re-run verification to migrate the stored pass`,
        mergedGateRemedy(task.id, gate.req ?? String(index), () =>
          mergedGateVerifyCommand(task.id, root, tree, mergedGateCommit(tree)!, gate.req),
        ),
      );
    assertTreeEquivalent(
      task,
      gate.req ?? String(index),
      binding.tree,
      tree,
      root,
      invocation,
      artifacts,
    );
    return;
  }
  if (
    isDeepStrictEqual(binding.invocation, invocation) &&
    isDeepStrictEqual(binding.artifacts, artifacts)
  )
    return;
  const label = gate.req ?? String(index);
  // T12625: a result bound in another tree of this project (a worker's
  // worktree) is accepted by CONTENT, not by path. T14063: never for the tree
  // it was verified in, where a mismatch is drift to name, not a carry.
  if (binding.tree && !boundInTree(binding, tree)) {
    assertTreeEquivalent(task, label, binding.tree, tree, root, invocation, artifacts);
    return;
  }
  // @sync-invariant none:input-shape a typed result whose inputs moved in its own tree is refused before the completion write; nothing is written
  throw new TypedRevalidationError(
    `Typed requirement ${label} ${binding.artifacts.length < artifacts.length ? 'input inventory predates test-file capture; re-run verification to migrate the stored pass' : describeTypedDrift(binding, invocation, artifacts, tree)}`,
    rebindCommand(task, tree, root),
  );
}

/**
 * Open a revalidation scope over `task`'s typed results, or throw when its
 * acceptance array and normalized rows disagree.
 */
function typedRevalidationScope(
  task: Task,
  criteria: readonly AcRow[],
  results: readonly AcceptanceGateResult[],
  options: RunGatesOptions,
  requirePassing: boolean,
  cwd?: string,
): { scope: TypedRevalidationScope; project: ReturnType<typeof captureProjectScope> } {
  const execution = options.execution ?? worktreeScope.getStore()?.execution;
  if (!execution)
    throw new Error('Typed result revalidation requires a captured execution lifetime');
  const root = resolve(options.projectRoot ?? execution.identity.projectRoot);
  const project = captureProjectScope(root, {
    ...captureProjectScope(root, worktreeScope.getStore()),
    execution,
  });
  const rows = [...criteria].sort((a, b) => a.ordinal - b.ordinal);
  assertCriterionProjection(task, rows);
  return {
    scope: {
      task,
      rows,
      results,
      execution,
      root,
      // No task id: completion judges a stored result in the invocation's own
      // tree, so completing from main before the merge stays refused (T12625).
      tree: resolveTypedGateRoot(root, cwd),
      env: { ...(options.env ?? process.env) },
      requirePassing,
    },
    project,
  };
}

/**
 * Revalidate persisted typed results against current canonical task and input state.
 * @param task - Current task read under the caller's transaction ownership.
 * @param criteria - Current normalized AC rows from that transaction.
 * @param results - Authentic stored results, never caller-submitted verdicts.
 * @param options - Current captured lifetime bounding revalidation work.
 * @param requirePassing - True for completion; false only when recording actual unmet verification outcomes.
 * @returns Resolves when bound inputs are current and the requested verdict policy holds.
 * @remarks Historical unbound results and generic text-AC evidence cannot substitute.
 * Filesystem checks are cooperative and cannot make external file writes atomic with SQLite.
 * A result verified in the completing tree whose inputs moved is refused with a
 * {@link TypedRevalidationError} naming what moved and the re-bind command (T14063).
 * @example
 * ```typescript
 * await revalidateTaskGateResults(task, rows, task.verification?.gateResults ?? [], { execution });
 * ```
 */
export async function revalidateTaskGateResults(
  task: Task,
  criteria: readonly AcRow[],
  results: readonly AcceptanceGateResult[],
  options: RunGatesOptions,
  requirePassing = true,
): Promise<void> {
  const { scope, project } = typedRevalidationScope(
    task,
    criteria,
    results,
    options,
    requirePassing,
  );
  // T14484: in the merge sweep an advisory gate never blocks, and a gate the merge
  // commit's green CI ran owes no stored result, on the write path too.
  const sweep = worktreeScope.getStore()?.typedGateCommit !== undefined;
  await worktreeScope.run(project, async () => {
    for (const [index, gate] of (task.acceptance ?? []).entries()) {
      if (typeof gate === 'string' || (gate.advisory && (requirePassing || sweep))) continue;
      if (ciProofFor(task.id, gate, index) !== undefined) continue;
      await revalidateTypedResult(scope, index, gate);
    }
  });
}

/** Why a stored typed pass would not stand at completion, and how to re-bind it (T14063). */
export interface TypedResultDrift {
  /** The refusal `cleo complete` would raise, after "Typed requirement <id> ". */
  reason: string;
  /** Command that re-binds the result, when one is known. */
  fix?: string;
}

/**
 * Run completion's input revalidation over every stored typed PASS without
 * refusing (T14063), so `cleo done --plan` never reports a pass that
 * `cleo complete` would refuse.
 *
 * @param task - The task as stored.
 * @param criteria - Its normalized AC rows.
 * @param options - Execution lifetime, store root and environment, as completion passes them.
 * @param cwd - Directory `cleo complete` would run in; it selects the tree.
 * @returns The refusal per acceptance index; an index absent from the map stands.
 * @example
 * ```typescript
 * const drift = await typedResultDrift(task, rows, { execution, projectRoot }, runFrom);
 * ```
 * @task T14063
 */
export async function typedResultDrift(
  task: Task,
  criteria: readonly AcRow[],
  options: RunGatesOptions,
  cwd?: string,
): Promise<Map<number, TypedResultDrift>> {
  const results = task.verification?.gateResults ?? [];
  const { scope, project } = typedRevalidationScope(task, criteria, results, options, true, cwd);
  const drift = new Map<number, TypedResultDrift>();
  await worktreeScope.run(project, async () => {
    for (const [index, gate] of (task.acceptance ?? []).entries()) {
      if (typeof gate === 'string' || gate.advisory) continue;
      if (!results.some((r) => r.index === index && r.result === 'pass')) continue;
      try {
        await revalidateTypedResult(scope, index, gate);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        drift.set(index, {
          reason: message.replace(/^Typed requirement \S+ /, ''),
          ...(error instanceof TypedRevalidationError ? { fix: error.fix } : {}),
        });
      }
    }
  });
  return drift;
}

/**
 * Validate completion authority from current typed inputs and the canonical verification receipt.
 * @param task - Task snapshot owned by the caller's write transaction.
 * @param criteria - Normalized criteria from that same transaction.
 * @param options - Captured original execution lifetime and project scope.
 * @param accessor - Canonical receipt reader bound to the same project store.
 * @param policy - Project evidence policy; `allowCachedGates: false` refuses cached passes (T12621).
 * @returns Resolves only when every hard typed requirement has current authentic proof.
 * @throws When typed representations, results, inputs or canonical receipts disagree.
 * @remarks Callers retain transaction ownership and must check their execution context before
 * committing. Advisory gates retain their existing semantics; generic evidence cannot replace
 * hard typed proof. Filesystem hashing is cooperative, not atomic with external file writes.
 * @example
 * ```typescript
 * await validateTaskGateCompletion(task, rows, { execution }, accessor);
 * ```
 */
export async function validateTaskGateCompletion(
  task: Task,
  criteria: readonly AcRow[],
  options: RunGatesOptions,
  accessor: Pick<DataAccessor, 'queryAuditLog'>,
  policy: { allowCachedGates?: boolean } = {},
): Promise<void> {
  const results = task.verification?.gateResults ?? [];
  // T12621: `evidence.allowCachedGates: false` — a hard typed requirement must
  // have been executed, not reused from the evidence cache.
  if (policy.allowCachedGates === false) {
    for (const [index, gate] of (task.acceptance ?? []).entries()) {
      if (typeof gate === 'string' || gate.advisory) continue;
      const reused = results.find((result) => result.index === index && result.source === 'cache');
      if (reused)
        throw new Error(
          `Typed requirement ${gate.req ?? index} passed from the evidence cache (cached ${reused.cachedAt}) ` +
            'and this project sets evidence.allowCachedGates to false; re-verify so the gate executes',
        );
    }
  }
  await revalidateTaskGateResults(task, criteria, results, options);
  // T14484: a gate the merge commit's green CI proved relies on no stored result or receipt.
  if (
    !(task.acceptance ?? []).some(
      (item, index) =>
        typeof item !== 'string' &&
        !item.advisory &&
        ciProofFor(task.id, item, index) === undefined,
    )
  )
    return;
  const passingDetails = JSON.stringify(createTaskGateReceipt(results, true));
  const failingDetails = JSON.stringify(createTaskGateReceipt(results, false));
  const receipts = await accessor.queryAuditLog({
    taskIds: [task.id],
    actions: ['gate.verify.typed'],
    limit: 100,
  });
  if (
    !receipts.some(
      (receipt) =>
        receipt.actor === results[0]!.binding!.identity.actor &&
        (receipt.detailsJson === passingDetails || receipt.detailsJson === failingDetails),
    )
  )
    throw new Error('Typed requirement result has no authentic matching canonical receipt');
  (options.execution ?? worktreeScope.getStore()?.execution)?.assertActive();
}

/** Require the stored mixed acceptance array and ordered normalized rows to agree. */
function assertCriterionProjection(task: Task, rows: readonly AcRow[]): void {
  const acceptance = task.acceptance ?? [];
  if (
    rows.length !== acceptance.length ||
    rows.some(
      (row, index) =>
        row.taskId !== task.id ||
        row.text !== acItemToText(acceptance[index]!) ||
        (row.kind === 'evidence_bound') !== (typeof acceptance[index] !== 'string') ||
        (row.kind !== 'child_task' &&
          row.contentHash !== null &&
          row.contentHash !== acTextHash(row.text)),
    )
  )
    throw new Error(
      'Typed verification refused inconsistent acceptance JSON and normalized AC rows',
    );
}

/**
 * The heavy-run overlay a gate gets: its workers never exceed the project's own
 * vitest limit (T14033), and launch and cache key both read it from here.
 */
function gateHeavyOverlay(
  merged: NodeJS.ProcessEnv,
  cwd: string,
  argv: readonly string[],
): Readonly<Record<string, string>> {
  const ceiling = vitestWorkerCeiling(cwd, argv) ?? undefined;
  return planHeavyToolEnv('test', merged, undefined, ceiling).overlay;
}

/** Effective child environment a gate launches with; its cache key is {@link gateEnvironmentDigest}. */
function gateEnvironment(
  env: NodeJS.ProcessEnv,
  overlay: Readonly<Record<string, string>> | undefined,
  cwd: string,
  argv: readonly string[],
): NodeJS.ProcessEnv {
  const merged = { ...env, ...overlay };
  return { ...merged, ...gateHeavyOverlay(merged, cwd, argv) };
}

/**
 * Inherited variables every process gate's cache key covers (T14034).
 *
 * T14063: `PATH` is not one of them. It differs between shells for reasons that
 * never reach the gate (mise, nvm and direnv shims, `cleo run`, a harness
 * prepending its own bin), and a pass verified in one shell was refused at
 * completion from another. What `PATH` decides for the gate is which program
 * runs, so the resolved executable is hashed instead ({@link resolveGateExecutable});
 * a gate whose result depends on the whole search path lists `PATH` in
 * `envKeys`. The rest change results: `NODE_OPTIONS` sets the V8 flags of
 * every node process the gate starts, `CI` switches test runners (vitest
 * refuses `.only` and suites branch on it), and `LANG`/`LC_*` set the locale
 * that ICU collation, `Intl` formatting and tool messages follow.
 */
const GATE_HASHED_ENV_KEYS: readonly string[] = ['NODE_OPTIONS', 'CI', 'LANG'];

/**
 * Real path of the program a gate's `command` runs, searched on the gate's own
 * launch `PATH` (T14063), or `undefined` when nothing resolves. A command
 * naming a path resolves against the gate's `cwd`, as the launch does.
 */
function resolveGateExecutable(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const named = /[\\/]/.test(command) ? resolve(cwd, command) : command;
  const found = findOnPath(named, { env });
  if (found === null) return undefined;
  try {
    return realpathSync(found);
  } catch {
    return found;
  }
}

/**
 * A gate's effective launch environment and, sorted by name, the entries its
 * digest covers: the fixed tool inputs, `LC_*`, the gate's `env` keys, its
 * `envKeys`, the heavy-run overlay and any `extra` names.
 */
function hashedGateEnvironment(
  env: NodeJS.ProcessEnv,
  overlay: Readonly<Record<string, string>> | undefined,
  envKeys: readonly string[] | undefined,
  cwd: string,
  argv: readonly string[],
  extra: readonly string[] = [],
): { effective: NodeJS.ProcessEnv; entries: [string, string][] } {
  const merged = { ...env, ...overlay };
  const heavy = gateHeavyOverlay(merged, cwd, argv);
  const effective: NodeJS.ProcessEnv = { ...merged, ...heavy };
  const keys = new Set([
    ...extra,
    ...GATE_HASHED_ENV_KEYS,
    ...Object.keys(overlay ?? {}),
    ...(envKeys ?? []),
    ...Object.keys(heavy),
  ]);
  const entries = Object.entries(effective)
    .filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && (keys.has(entry[0]) || entry[0].startsWith('LC_')),
    )
    .sort(([a], [b]) => a.localeCompare(b));
  return { effective, entries };
}

/** The hashed environment of a process gate and the digest of each entry (T14063). */
interface GateEnvironmentDigest {
  /** Digest of the executable and every hashed entry. */
  hash: string;
  /** Resolved executable, when one resolves. */
  executable?: string;
  /** SHA-256 of each hashed `[name, value]` entry, by name. */
  keys: Record<string, string>;
}

/**
 * Digest of the environment a gate's cached pass depends on (T14034).
 *
 * Hashing the whole launch env made a `--run` pass unusable from any other
 * shell (`PWD`, `SHLVL`, `TERM_SESSION_ID`, harness ids differ), so evidence
 * writes refused with `E_GATE_NOT_CACHED`. Only the gate's `env` keys, its
 * declared `envKeys`, the heavy-run overlay, a fixed tool-input set and the
 * resolved executable count (T14063); the launch env stays whole.
 */
function gateEnvironmentDigest(
  env: NodeJS.ProcessEnv,
  overlay: Readonly<Record<string, string>> | undefined,
  envKeys: readonly string[] | undefined,
  command: string,
  root: string,
  cwd: string,
  argv: readonly string[],
): GateEnvironmentDigest {
  const { effective, entries } = hashedGateEnvironment(env, overlay, envKeys, cwd, argv);
  const executable = resolveGateExecutable(command, cwd, effective);
  // Hashed relative to the tree when inside it, so another worktree of the
  // project, with its own node_modules, digests the same (T12625 carry).
  const hashed = executable && isWithin(root, executable) ? relative(root, executable) : executable;
  return {
    hash: createHash('sha256')
      .update(JSON.stringify({ executable: hashed ?? null, entries }))
      .digest('hex'),
    ...(executable ? { executable } : {}),
    keys: Object.fromEntries(
      entries.map((entry) => [
        entry[0],
        createHash('sha256').update(JSON.stringify(entry)).digest('hex'),
      ]),
    ),
  };
}

/**
 * The environment digest receipts recorded before T14063 carry: the same
 * entries plus the whole `PATH`, and no executable. Completion compares such a
 * receipt against it, so a task verified before the upgrade still completes
 * from an unchanged shell.
 */
function legacyEnvironmentHash(
  env: NodeJS.ProcessEnv,
  overlay: Readonly<Record<string, string>> | undefined,
  envKeys: readonly string[] | undefined,
  cwd: string,
  argv: readonly string[],
): string {
  const { entries } = hashedGateEnvironment(env, overlay, envKeys, cwd, argv, ['PATH']);
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

/**
 * Resolve the actual executable inputs once using the same rules as process
 * launch. Exported so `cleo goal draft` spells a gate's command exactly as it
 * runs (T13793).
 *
 * @param gate - The gate.
 * @param root - Project root its `cwd` resolves against.
 * @param env - Environment the gate's `env` overlays.
 * @returns The invocation, or undefined for a gate that runs no process.
 */
export function executableInvocation(
  gate: AcceptanceGate,
  root: string,
  env: NodeJS.ProcessEnv,
): AcceptanceGateInvocation | undefined {
  if (gate.kind !== 'test' && gate.kind !== 'command' && gate.kind !== 'lint') return undefined;
  // T12718: quoted words are honoured and shell syntax is refused. A plain
  // whitespace split handed `"` characters to the target, so
  // `node -e "setTimeout(()=>process.exit(1),6000)"` evaluated a string
  // literal, exited 0 at once and recorded a false PASS.
  // T14526: the same argv write-time checks judge (testGateArgv).
  const [testCommand, ...testArgs] = gate.kind === 'test' ? testGateArgv(gate) : [];
  // T14155: a stored command gate whose cmd carries its arguments would spawn
  // a program named the whole line and fail with a bare ENOENT. Every run path
  // (preview, verify --run, done) resolves its invocation here first.
  const cmdProblem = commandGateCmdProblem(gate, root);
  // @sync-invariant none:input-shape a stored gate's cmd shape is refused before it spawns; nothing is written
  if (cmdProblem !== null) throw new Error(cmdProblem);
  const command =
    gate.kind === 'test'
      ? testCommand!
      : gate.kind === 'command'
        ? gate.cmd
        : LINT_TOOL_DEFAULTS[gate.tool].cmd;
  const args =
    gate.kind === 'test'
      ? testArgs
      : (gate.args ?? (gate.kind === 'lint' ? LINT_TOOL_DEFAULTS[gate.tool].defaultArgs : []));
  const cwd = resolveCwd(root, gate.cwd);
  const argv = [command, ...args];
  const digest =
    gate.kind === 'lint'
      ? gateEnvironmentDigest(env, undefined, undefined, command, root, cwd, argv)
      : gateEnvironmentDigest(env, gate.env, gate.envKeys, command, root, cwd, argv);
  return {
    command,
    args: [...args],
    cwd,
    environmentHash: digest.hash,
    ...(digest.executable ? { executable: digest.executable } : {}),
    environmentKeys: digest.keys,
  };
}

/**
 * `current` in the shape a receipt recorded before T14063 carries: no
 * executable or per-key digests, and the environment hash that still covered
 * the whole `PATH` ({@link legacyEnvironmentHash}).
 */
function legacyInvocation(
  gate: AcceptanceGate,
  current: AcceptanceGateInvocation,
  env: NodeJS.ProcessEnv,
): AcceptanceGateInvocation {
  const argv = [current.command, ...current.args];
  return {
    command: current.command,
    args: current.args,
    cwd: current.cwd,
    environmentHash:
      gate.kind === 'test' || gate.kind === 'command'
        ? legacyEnvironmentHash(env, gate.env, gate.envKeys, current.cwd, argv)
        : legacyEnvironmentHash(env, undefined, undefined, current.cwd, argv),
  };
}

/**
 * Resolve a gate's invocation, turning a refused command line into a message.
 *
 * `executableInvocation` throws when a test gate's `command` cannot be split
 * (shell syntax, unterminated quote, empty). Batch callers need that as one
 * gate's `error` verdict, not as a rejection of every gate (T12718 review).
 */
function resolveInvocation(
  gate: AcceptanceGate,
  root: string,
  env: NodeJS.ProcessEnv,
): { invocation: AcceptanceGateInvocation | undefined; refusal?: string } {
  try {
    return { invocation: executableInvocation(gate, root, env) };
  } catch (error) {
    return {
      invocation: undefined,
      refusal: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * T13527: an interpreter script reached through a package manager's
 * `node_modules` link (pnpm resolves `node_modules/vitest` to
 * `node_modules/.pnpm/vitest@x/node_modules/vitest`) is captured at its real
 * path, so the ambiguous-parent guard below sees a plain path inside the
 * project. Only a link that resolves into this project's `.pnpm` virtual store
 * is followed; any other link is left for the guard to refuse.
 */
async function packageStoreRealPath(root: string, path: string): Promise<string> {
  const rel = relative(root, path).split('\\').join('/');
  if (!/(^|\/)node_modules\//.test(rel)) return path;
  try {
    const real = await realpath(path);
    const realRel = relative(root, real).split('\\').join('/');
    if (
      realRel !== '' &&
      !realRel.startsWith('../') &&
      !isAbsolute(realRel) &&
      /(^|\/)node_modules\/\.pnpm\//.test(realRel)
    )
      return real;
  } catch {
    // absent or unreadable: the guard below decides
  }
  return path;
}

/** bun subcommands: the word after `bun` that is not a script (T13566). */
const BUN_SUBCOMMANDS: ReadonlySet<string> = new Set(['test', 'run', 'x', 'exec', 'build']);

/**
 * bun options whose value names a file that changes what the gate runs (a
 * preload, env file, bunfig, tsconfig): never the script, but captured as an
 * input when it names an existing file, so editing it invalidates a cached
 * pass (T13574 review).
 */
const BUN_FILE_FLAGS: ReadonlySet<string> = new Set([
  '-c',
  '--config',
  '-r',
  '--preload',
  '--env-file',
  '--tsconfig-override',
]);

/** bun options whose next argument is their value, never a script or a positional (T13574). */
const BUN_VALUE_FLAGS: ReadonlySet<string> = new Set([...BUN_FILE_FLAGS, '--cwd']);

/** Flags that make an interpreter evaluate inline code, so it runs no script file. */
function evalFlags(command: string): readonly string[] {
  // bun's `-c` is `--config` (T13574); for python, bash and sh it is inline code.
  return command === 'bun' || command === 'bunx'
    ? ['-e', '--eval', '-p', '--print']
    : ['-e', '--eval', '-c', '--print', '-p'];
}

/**
 * The script an interpreter invocation runs, the argument indexes that are
 * never inputs, and the directory its file arguments resolve from (T13566,
 * T13574). The first positional argument is the script — `node a.js` — with
 * bun's exceptions:
 *  - a subcommand (`bun test a.test.ts b.test.ts`, `bun run file.ts`) leaves no
 *    implicit script; the named files are captured as file-like arguments, and
 *    the package `bun x <pkg>` / `bunx <pkg>` runs is not a project file;
 *  - otherwise the first positional is the script only when it is an existing
 *    regular file (`bun a.ts`); any other word (`install`, `add`, `pm`,
 *    `create`, …) is a subcommand whose arguments name packages, not inputs;
 *  - the values of bun's value flags (`-c bunfig.toml`, `--cwd dir`) are never
 *    the script; a file flag's value (`--preload ./setup.ts`, `--env-file`,
 *    `-c`, `--tsconfig-override`) is returned as an input when it names an
 *    existing regular file, and `--cwd` moves where file arguments resolve.
 *
 * @param command - Basename of the interpreter.
 * @param args - Its arguments.
 * @param cwd - The invocation's working directory.
 * @returns The implicit script, the indexes to leave out, the resolution base,
 *   and the absolute paths of files named by bun's file flags.
 */
async function interpreterScript(
  command: string,
  args: readonly string[],
  cwd: string,
): Promise<{
  script: string | undefined;
  notInputs: ReadonlySet<number>;
  base: string;
  flagFiles: readonly string[];
}> {
  const bun = command === 'bun' || command === 'bunx';
  const notInputs = new Set<number>();
  let base = cwd;
  const flagValues: string[] = [];
  if (bun) {
    args.forEach((arg, index) => {
      const eq = arg.indexOf('=');
      const flag = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg;
      const inline = flag === arg ? undefined : arg.slice(eq + 1);
      if (!BUN_VALUE_FLAGS.has(flag)) return;
      const value = inline ?? args[index + 1];
      if (value === undefined) return;
      if (inline === undefined) notInputs.add(index + 1);
      if (flag === '--cwd') base = resolve(cwd, value);
      else flagValues.push(value);
    });
  }
  const regularFile = (path: string): Promise<boolean> =>
    stat(path).then(
      (st) => st.isFile(),
      () => false,
    );
  const flagFiles: string[] = [];
  for (const value of flagValues) {
    const path = resolve(base, value);
    if (await regularFile(path)) flagFiles.push(path);
  }
  const positional = args.flatMap((arg, index) =>
    arg.startsWith('-') || notInputs.has(index) ? [] : [index],
  );
  const word = (n: number): string | undefined => {
    const index = positional[n];
    return index === undefined ? undefined : args[index];
  };
  const exclude = (n: number): void => {
    const index = positional[n];
    if (index !== undefined) notInputs.add(index);
  };
  if (command === 'bunx') {
    exclude(0);
    return { script: undefined, notInputs, base, flagFiles };
  }
  if (command !== 'bun') return { script: word(0), notInputs, base, flagFiles };
  const first = word(0);
  if (first !== undefined && BUN_SUBCOMMANDS.has(first)) {
    exclude(0);
    if (first === 'x') exclude(1);
    return { script: undefined, notInputs, base, flagFiles };
  }
  if (first !== undefined && (await regularFile(resolve(base, first))))
    return { script: first, notInputs, base, flagFiles };
  for (const index of positional) notInputs.add(index);
  return { script: undefined, notInputs, base, flagFiles };
}

/** Read a tracked input from the immutable merge tree; untracked harnesses retain live checks. */
function snapshotMergedInput(
  root: string,
  commit: string,
  path: string,
  execution: OperationExecutionContext,
): AcceptanceGateArtifact | undefined {
  const rel = relative(root, path);
  const listed = gitOut(root, ['ls-tree', '-z', commit, '--', `:(literal)${rel}`]);
  if (listed === null)
    // @sync-invariant none:input-shape an unreadable merge tree cannot establish typed gate inputs
    throw new Error(`Cannot read typed input ${rel} at merge commit ${commit}`);
  if (listed === '') {
    return gitOut(root, ['ls-files', '--error-unmatch', '--', `:(literal)${rel}`]) === null
      ? undefined
      : { path, sha256: null, bytes: null };
  }
  const blob = /^100(?:644|755) blob ([a-f0-9]{40})\t/.exec(listed)?.[1];
  if (!blob)
    // @sync-invariant none:input-shape a merge-tree input must be an unambiguous regular file
    throw new Error(`Typed input is not a regular file at merge commit ${commit}: ${rel}`);
  const ceiling = execution.resources.maxBytes ?? 1_048_576;
  const bytes = execFileSync(
    'git',
    ['cat-file', 'blob', blob],
    boundedExecOptions({
      cwd: root,
      env: discoveryEnv(),
      maxBuffer: ceiling,
      stdio: ['ignore', 'pipe', 'ignore'],
    }),
  );
  execution.assertActive();
  execution.consume({ bytes: bytes.length });
  return { path, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
}

/** Capture declared task inputs and an interpreter's explicit harness argument. */
async function snapshotGateInputs(
  task: Task,
  gate: AcceptanceGate,
  invocation: AcceptanceGateInvocation | undefined,
  execution: OperationExecutionContext,
  /** T12625: the tree the gate runs in ({@link resolveTypedGateRoot}). */
  treeRoot: string = resolve(execution.identity.projectRoot),
): Promise<AcceptanceGateArtifact[]> {
  const root = resolve(treeRoot);
  if (invocation) {
    const cwdRelative = relative(root, invocation.cwd);
    if (cwdRelative === '..' || cwdRelative.startsWith('../') || isAbsolute(cwdRelative))
      throw new Error('Typed invocation working directory escapes the captured project');
    if ((await realpath(invocation.cwd)) !== invocation.cwd)
      throw new Error('Typed invocation working directory has ambiguous symlink ownership');
  }
  const paths = new Set((task.files ?? []).map((path) => resolve(root, path)));
  // T13690: a declared task file is a literal path; `app/[id]/page.tsx` is a
  // Next.js route, not a glob. Only paths from other sources are refused.
  const literal = new Set(paths);
  // A targeted package-manager test command names its input just as an interpreter does.
  for (const arg of invocation?.args ?? []) {
    if (arg.startsWith('-') || !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(arg)) continue;
    const path = resolve(invocation!.cwd, arg);
    if (/[?*[\]{}]/.test(arg) && !existsSync(path)) {
      const mergeSha = mergedGateCommit(root);
      if (
        !mergeSha ||
        gitOut(root, ['cat-file', '-e', `${mergeSha}:${relative(root, path)}`]) === null
      )
        continue;
    }
    paths.add(path);
    literal.add(path);
  }
  if (gate.kind === 'file' && gate.path) paths.add(resolve(root, gate.path));
  if (
    invocation &&
    /^(node(?:\.exe)?|python[0-9.]*(?:\.exe)?|bun|bunx|deno|tsx|ts-node|bash|sh|ruby|perl)$/.test(
      basename(invocation.command),
    )
  ) {
    const command = basename(invocation.command);
    if (!invocation.args.some((arg) => evalFlags(command).includes(arg))) {
      const scripts: string[] = [];
      const { script, notInputs, base, flagFiles } = await interpreterScript(
        command,
        invocation.args,
        invocation.cwd,
      );
      if (script) scripts.push(resolve(base, script));
      scripts.push(...flagFiles);
      invocation.args.forEach((arg, index) => {
        if (
          !notInputs.has(index) &&
          !arg.startsWith('-') &&
          (arg.includes('/') || /\.(?:[cm]?[jt]sx?|py|sh|rb|pl)$/.test(arg))
        )
          scripts.push(resolve(base, arg));
      });
      for (const path of scripts) paths.add(await packageStoreRealPath(root, path));
    }
  }
  const artifacts: AcceptanceGateArtifact[] = [];
  for (const path of [...paths].sort()) {
    execution.assertActive();
    execution.consume({ items: 1 });
    const globLike = /[?*[\]{}]/.test(path);
    if (!literal.has(path) && globLike)
      throw new Error(`Typed input requires an explicit file path: ${path}`);
    const rel = relative(root, path);
    if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel))
      throw new Error(`Typed input escapes the captured project: ${path}`);
    const mergeCommit = isCacheableGate(gate) ? mergedGateCommit(root) : undefined;
    if (mergeCommit) {
      const merged = snapshotMergedInput(root, mergeCommit, path, execution);
      if (merged) {
        artifacts.push(merged);
        continue;
      }
    }
    // Refuse redirected parents even for absent files; absence must belong to this project.
    let parent = dirname(path);
    for (;;) {
      try {
        if ((await realpath(parent)) !== parent)
          throw new Error(`Typed input has an ambiguous symlink parent: ${path}`);
        break;
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
        if (parent === root) throw error;
        parent = dirname(parent);
      }
    }
    let before: Stats;
    try {
      before = await lstat(path);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        // T13691: an absent glob-looking entry is a pattern written by mistake
        // (task.files are literal); recorded absent, its hash would never move.
        if (globLike)
          // @sync-invariant none:input-shape a declared task path that is a mistaken glob is refused before the gate runs; nothing is written
          throw new Error(
            `declared task file ${relative(root, path)} does not exist; list explicit paths, task.files are literal`,
          );
        artifacts.push({ path, sha256: null, bytes: null });
        continue;
      }
      throw error;
    }
    if (!before.isFile() || before.isSymbolicLink())
      throw new Error(`Typed input is not an unambiguous regular file: ${path}`);
    const ceiling = execution.resources.maxBytes ?? 1_048_576;
    if (before.size > ceiling) throw new Error(`Typed input exceeds admitted byte limit: ${path}`);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = await file.stat();
      if (opened.dev !== before.dev || opened.ino !== before.ino)
        throw new Error(`Typed input replaced while opening: ${path}`);
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(65_536);
      let bytes = 0;
      for (;;) {
        execution.assertActive();
        const chunk = await file.read(buffer, 0, buffer.length, null);
        if (chunk.bytesRead === 0) break;
        bytes += chunk.bytesRead;
        if (bytes > ceiling)
          throw new Error(`Typed input grew beyond admitted byte limit: ${path}`);
        execution.consume({ bytes: chunk.bytesRead });
        hash.update(buffer.subarray(0, chunk.bytesRead));
      }
      const after = await file.stat();
      const named = await lstat(path);
      if (
        bytes !== before.size ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs ||
        named.dev !== before.dev ||
        named.ino !== before.ino
      )
        throw new Error(`Typed input changed while hashing: ${path}`);
      execution.assertActive();
      artifacts.push({ path, sha256: hash.digest('hex'), bytes });
    } finally {
      await file.close();
    }
  }
  return artifacts;
}

/** Check the shared boundary without pretending to preempt synchronous operations. */
function assertGateActive(context: ProcessCaptureOptions): void {
  context.execution.signal?.throwIfAborted();
  if (Date.now() >= context.execution.deadlineAt)
    throw new Error(
      'Gate did not finish: original shared deadline expired. This is NOT a failure verdict.',
    );
}

// ─── Internal dispatcher ──────────────────────────────────────────────────────

async function runOneGate(
  gate: AcceptanceGate,
  index: number,
  projectRoot: string,
  skipManual: boolean,
  context: GateCaptureContext,
  /** CLEO store root for attachment lookups; defaults to `projectRoot`. */
  storeRoot: string = projectRoot,
): Promise<AcceptanceGateResult> {
  const timeout = resolveGateTimeoutMs(gate, context.env ?? process.env);

  switch (gate.kind) {
    case 'test':
      return runTestGate(gate, index, projectRoot, timeout, context);
    case 'file':
      return runFileGate(gate, index, projectRoot, context, storeRoot);
    case 'command':
      return runCommandGate(gate, index, projectRoot, timeout, context);
    case 'lint':
      return runLintGate(gate, index, projectRoot, timeout, context);
    case 'http':
      return runHttpGate(gate, index, projectRoot, timeout, context);
    case 'manual':
      return runManualGate(gate, index, skipManual);
  }
}

// ─── Test gate ────────────────────────────────────────────────────────────────

/**
 * Execute a process gate through the existing captured resource service,
 * admitted first through the machine-wide ledger (T13573).
 *
 * A typed gate is charged what `cleo run` would charge the same command
 * ({@link planRunFootprint} for its class) and waits on the same ledger and
 * pressure predicate as `cleo run` and `tool:` evidence, so a gate cannot run
 * while the budget is full. Admission waits at most 90% of the gate's own
 * timeout (at most {@link TYPED_GATE_BOOKKEEPING_MS} less, T14534) and ends the
 * batch's fixed {@link admissionReserveMs} before the shared deadline: a small
 * budget keeps a bounded non-zero wait (T14534), and a later gate in a batch
 * never waits into the reserve (T14536), so the verifier can still record and
 * report the named refusal ({@link GATE_ADMISSION_REFUSED_PREFIX}) rather than
 * `E_OPERATION_DEADLINE`.
 * The child inherits the admission token, so a governed command it starts is
 * not charged twice.
 */
async function captureGateCommand(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  cls: 'test-run' | 'scoped-build',
  context: GateCaptureContext,
  overlay?: Readonly<Record<string, string>>,
): Promise<ProcessCaptureResult> {
  const env = gateEnvironment(context.env ?? process.env, overlay, cwd, [command, ...args]);
  // T14033: the plan reads the project's vitest limit from the gate's own cwd.
  const plan = planRunFootprint(cls, [command, ...args], env, undefined, undefined, undefined, cwd);
  // The gate spawns with the whole heavy-run env (gateEnvironment), not the
  // plan's overlay, so a worker-pool plan is charged the whole heavy run (T13759).
  const footprintBytes =
    plan.resources !== null && plan.resources.workers > 1
      ? footprintForClass(cls)
      : (plan.footprintBytes ?? footprintForClass(cls));
  const { admissionReserveMs: reserveMs, ...capture } = context;
  const ownWaitMs = timeoutMs - Math.min(TYPED_GATE_BOOKKEEPING_MS, Math.floor(timeoutMs / 10));
  const sharedWaitMs = capture.execution.deadlineAt - Date.now() - reserveMs;
  const release = await acquireGlobalSlot(cls === 'test-run' ? 'test' : 'lint', {
    label: `gate:${cls === 'test-run' ? 'test' : 'command'}`,
    footprintBytes,
    // End the wait while the bookkeeping budget remains, so the refusal is recorded.
    timeoutMs: Math.max(0, Math.min(ownWaitMs, sharedWaitMs)),
  });
  try {
    return await captureWrapped(command, args, {
      ...capture,
      cwd,
      env: release.admission ? { ...env, [ADMISSION_ENV]: release.admission } : env,
      execution: {
        ...capture.execution,
        deadlineAt: Math.min(capture.execution.deadlineAt, Date.now() + timeoutMs),
      },
    });
  } finally {
    await release();
  }
}

/** Preserve target failure independently from launch, cancellation and cleanup failures. */
function processGateResult(
  index: number,
  gate: AcceptanceGate,
  captured: ProcessCaptureResult,
  verdict: 'pass' | 'fail' | 'error',
  reason?: string,
): AcceptanceGateResult {
  const incomplete =
    !captured.started ||
    !captured.targetCloseObserved ||
    captured.exitCode === null ||
    captured.signal !== null ||
    captured.error !== null ||
    captured.stopped !== null ||
    captured.outputTruncated ||
    captured.cleanupErrors.length > 0;
  return {
    ...makeResult(
      index,
      gate,
      incomplete ? 'error' : verdict,
      captured.durationMs,
      truncateString(`${captured.stdout}\n${captured.stderr}`.trim(), MAX_EVIDENCE_CHARS),
      incomplete
        ? `Gate did not finish: ${captured.error ?? captured.stopped ?? captured.signal ?? (captured.cleanupErrors.join('; ') || 'target outcome missing')}. This is NOT a failure verdict.`
        : reason,
    ),
    execution: captured,
  };
}

/**
 * Index of the `}` closing the `{` at `start`, or `-1`.
 *
 * String literals are tracked so a brace inside a test NAME — which reports
 * are full of — cannot terminate the object early.
 */
function matchingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
  }
  return -1;
}

/** The counts a structured report (full, summary or node:test TAP) proves. */
interface StructuredTestCounts {
  numPassedTests: number;
  numFailedTests?: number;
  numTotalTests?: number;
  success?: boolean;
}

/**
 * A report the shared reader (T14124) read, as gate counts; a refusal is
 * recorded in `refusals` (prefixed with where it was found) and yields null.
 */
function gateCounts(
  read: ReadTestReport | RefusedTestReport | null,
  where: string,
  refusals: string[],
): StructuredTestCounts | null {
  if (read === null) return null;
  if (!read.ok) {
    refusals.push(`${where} is a ${read.format} report that was refused: ${read.reason}`);
    return null;
  }
  const { passed, failed, total, failure } = read.counts;
  return {
    numPassedTests: passed,
    numFailedTests: failed,
    numTotalTests: total,
    success: failed === 0 && failure === undefined,
  };
}

/**
 * Whether a read report is a bare counter summary (runner summary or
 * node --test counters with no per-test results), which a gate accepts only as
 * its whole stdout or its report file (T14132).
 */
function isBareSummary(read: ReadTestReport): boolean {
  if (read.format !== 'runner summary JSON' && read.format !== 'node --test summary JSON')
    return false;
  const files = read.report.testResults;
  return !(
    Array.isArray(files) &&
    files.some((f) => Array.isArray(f.assertionResults) && f.assertionResults.length > 0)
  );
}

/** Top-level keys that mark a JSON object as an attempted test-count report. */
const COUNT_REPORT_KEYS = ['numTotalTests', 'numPassedTests', 'numFailedTests', 'testResults'];

/**
 * Why a parsed candidate was refused: its first schema issue, by field path
 * (T14060). A report that parsed but failed validation used to be dropped
 * silently, so the author was told no report existed at all.
 */
function firstSchemaIssue(error: {
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}): string {
  const issue = error.issues[0];
  if (issue === undefined) return 'invalid';
  return issue.path.length > 0
    ? `${issue.path.map(String).join('.')}: ${issue.message}`
    : issue.message;
}

/** Whether `value` is a JSON object carrying any {@link COUNT_REPORT_KEYS}. */
function looksLikeCountReport(value: unknown): value is object {
  return (
    typeof value === 'object' &&
    value !== null &&
    COUNT_REPORT_KEYS.some((key) => Object.hasOwn(value, key))
  );
}

/**
 * Structured test counts emitted by THIS gate's own process, or `null`.
 *
 * Read by the shared count reader ({@link readParsedTestReport}, T14124),
 * which cross-checks the counters against the individual test results, so a
 * report cannot claim a total its own details contradict.
 *
 * The whole captured stream is searched rather than requiring `stdout` to BE
 * the document, because a runner that writes a JSON report to stdout routinely
 * prefixes it with progress output. Candidates are tried newest-first, since a
 * summary is emitted after its noise.
 *
 * Provenance is the reason this reads the gate's OWN capture and nothing else:
 * a report file named by the task could have been produced by any run, of any
 * code, at any time. Only the bytes this invocation emitted are bound to it.
 *
 * A non-runner command (a wrapper script) may instead print a bare count
 * summary ({@link testCountSummarySchema}) as its last stdout line (T13753),
 * and node:test may print TAP (T14051). TAP and every JSON candidate are read
 * by the reader `test-run:` uses ({@link readTestReport}, T14124).
 *
 * A candidate that parses as a count report but fails its schema is recorded
 * in `refusals` with its first issue (T14060), so the error can say which
 * report was found and why it was refused.
 *
 * @param captured - Result of running the gate command.
 * @param refusals - Receives why each report-like candidate was refused, in the order the
 *   candidates are tried (last stdout line, TAP, then the output newest-first); the
 *   first is the one reported.
 * @param cwd - The run's cwd, where TAP test file names resolve (T14161).
 * @returns Validated counts, or `null` when the run emitted no usable report.
 * @task T12308
 * @task T13753
 * @task T14051
 * @task T14060
 * @task T14161
 */
function structuredTestCounts(
  captured: ProcessCaptureResult,
  refusals: string[],
  cwd: string,
): StructuredTestCounts | null {
  const lastLine = captured.stdout.trimEnd().split('\n').at(-1)?.trim() ?? '';
  if (lastLine.startsWith('{')) {
    try {
      const raw: unknown = JSON.parse(lastLine);
      const summary = testCountSummarySchema.safeParse(raw);
      if (summary.success) return summary.data;
      // A line carrying testResults is a full report: the search below judges it.
      if (looksLikeCountReport(raw) && !Object.hasOwn(raw, 'testResults'))
        refusals.push(
          `the last stdout line is not a count summary (${firstSchemaIssue(summary.error)})`,
        );
    } catch {
      // Not JSON: fall through to the full-report search.
    }
  }
  // T14124: TAP through the reader `test-run:` uses.
  if (/^TAP version \d+$/m.test(captured.stdout))
    return gateCounts(readTestReport(captured.stdout, { cwd }), 'its TAP output', refusals);
  // T14124: a report that IS the whole stdout, in any format `test-run:` reads
  // (JUnit XML and libtest JSON lines included).
  const whole = readTestReport(captured.stdout.trim());
  if (whole !== null) return gateCounts(whole, 'its output', refusals);
  const text = `${captured.stdout}\n${captured.stderr}`.trim();
  if (text.length === 0) return null;
  let embeddedSummary = false;
  const tryParse = (candidate: string): StructuredTestCounts | null => {
    try {
      const raw: unknown = JSON.parse(candidate);
      // T14124: the reader `test-run:` uses, so every shape it reads counts here.
      const read = readParsedTestReport(raw);
      // T14132: a bare counter summary found INSIDE the output (any test can
      // print `{"total":5,"passed":5}`) proves nothing; only the whole stdout or
      // the gate's report file may be one. Full reports embedded in noise count.
      if (read?.ok && isBareSummary(read)) {
        if (!embeddedSummary)
          refusals.push(
            `a ${read.format} object inside its output is not counted; only the whole stdout ` +
              "or the gate's report file may be a summary-shaped report. Make the summary the " +
              "command's entire stdout (nothing else printed), or write it to a file the gate " +
              'names (--outputFile) or announces ("JSON report written to <path>")',
          );
        embeddedSummary = true;
        return null;
      }
      return gateCounts(read, 'a JSON report in its output', refusals);
    } catch {
      return null;
    }
  };
  const direct = tryParse(text);
  if (direct !== null) return direct;
  // `lastIndexOf(s, -1)` searches from index 0 and returns 0 for a leading
  // brace, so decrementing past the start yields the SAME index forever. The
  // loop is synchronous, so a vitest `testTimeout` cannot interrupt it — the
  // run just dies on the job's wall clock with no failing assertion. Terminate
  // on `start === 0` explicitly rather than relying on the search to run out.
  let start = text.lastIndexOf('{');
  while (start > -1) {
    const end = matchingBrace(text, start);
    if (end !== -1) {
      const parsed = tryParse(text.slice(start, end + 1));
      if (parsed !== null) return parsed;
    }
    if (start === 0) break;
    start = text.lastIndexOf('{', start - 1);
  }
  return null;
}

/**
 * Where vitest writes `--reporter=json` when the config sets `outputFile`
 * (VidaPeps T2027: `.vitest/json/output.json`), relative to the gate's cwd.
 */
const REDIRECTED_JSON_REPORT = join('.vitest', 'json', 'output.json');

/**
 * The line vitest 5 prints after writing its JSON report to a file. With no
 * `outputFile` it writes `.vitest/json/output.json` under its own root, which
 * is the child's cwd (`pnpm --filter <pkg> exec vitest` runs in the package),
 * not the gate's (T13874).
 */
const REPORT_WRITTEN_LINE = /^JSON report written to (.+?)\s*$/gm;

/**
 * The report file the run's own output says it wrote (T13874), or null. Only
 * the LAST announcement counts: vitest prints its line at the end, so an
 * earlier one a test printed cannot stand in for it. The path is realpathed
 * before the containment check, so a symlink inside the project that points
 * outside it is refused.
 *
 * @param stdout - The run's captured stdout.
 * @param projectRoot - The project the gate belongs to.
 * @returns The announced report's real path inside the project, or null.
 * @task T13874
 * @task T13883
 */
async function announcedReportFile(stdout: string, projectRoot: string): Promise<string | null> {
  const announced = [...stdout.matchAll(REPORT_WRITTEN_LINE)].at(-1)?.[1];
  if (announced === undefined) return null;
  try {
    const [root, path] = await Promise.all([
      realpath(projectRoot),
      realpath(resolve(projectRoot, announced)),
    ]);
    const rel = relative(root, path);
    return rel.startsWith('..') || isAbsolute(rel) ? null : path;
  } catch {
    return null; // missing or unreadable: not a report of this run
  }
}

/**
 * Report files a gate's JSON reporter may write instead of stdout (T13782):
 * every `--outputFile[.json]` the gate names, and {@link REDIRECTED_JSON_REPORT}.
 *
 * @param args - The gate's resolved arguments.
 * @param cwd - The gate's working directory.
 * @returns Absolute candidate paths.
 */
function reportFileCandidates(args: readonly string[], cwd: string): string[] {
  const named = args.flatMap((arg, i) => {
    const inline = arg.match(/^--outputFile(?:\.json)?=(.+)$/);
    if (inline) return [inline[1]!];
    return (arg === '--outputFile' || arg === '--outputFile.json') && args[i + 1]
      ? [args[i + 1]!]
      : [];
  });
  return [...new Set([...named, REDIRECTED_JSON_REPORT].map((p) => resolve(cwd, p)))];
}

/** A file's content hash and mtime, or null when it cannot be read. */
async function fileStamp(path: string): Promise<{ mtimeMs: number; sha256: string } | null> {
  try {
    const [info, bytes] = await Promise.all([stat(path), readFile(path)]);
    return { mtimeMs: info.mtimeMs, sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch {
    return null;
  }
}

/**
 * Counts from a report file THIS run wrote (T13782), or null. A candidate
 * counts only when its bytes changed since just before the spawn (or it did
 * not exist), its mtime is not older than the spawn, and the report's own
 * `startTime`, when present, is not older than the spawn: a report left by an
 * earlier run is never read as this run's result.
 * shortcut: another process writing the same path during this run could be
 * read; a checkout runs one gate at a time, so a shared path is not expected.
 *
 * @param before - Each candidate's stamp just before the spawn.
 * @param startedAt - Epoch ms just before the spawn.
 * @param refusals - Receives why a fresh report that failed its schema was refused (T14060).
 * @param cwd - The run's cwd, where TAP test file names resolve (T14161).
 * @returns Validated counts, or null.
 * @task T13782
 * @task T14060
 */
async function freshReportCounts(
  before: ReadonlyMap<string, { mtimeMs: number; sha256: string } | null>,
  startedAt: number,
  refusals: string[],
  cwd: string,
): Promise<StructuredTestCounts | null> {
  for (const [path, was] of before) {
    const now = await fileStamp(path);
    if (now === null || now.mtimeMs < startedAt || (was !== null && was.sha256 === now.sha256))
      continue;
    try {
      // T14124: any format `test-run:` reads (JUnit XML, libtest, JSON, TAP).
      const read = readTestReport(await readFile(path, 'utf-8'), { cwd });
      if (
        read?.ok &&
        typeof read.report.startTime === 'number' &&
        read.report.startTime < startedAt
      )
        continue;
      const counts = gateCounts(read, path, refusals);
      if (counts !== null) return counts;
    } catch {
      // Unreadable or not JSON: not a report of this run.
    }
  }
  return null;
}

/**
 * The `minCount` remediation, naming the exact reporter flag for this runner.
 *
 * The message this replaced said only that a structured count was required. A
 * reader had no way to learn what "supported" meant, what shape was expected,
 * or which flag produced it — so the reported resolution was to delete the
 * `minCount` from the gate, which removes the guarantee rather than meeting it.
 * node:test (`node --test`, `tsx --test`) is detected before the package
 * managers, which run it too and whose `--reporter=json` it rejects (T14051);
 * a report that was found but refused is named with its first issue (T14060).
 * The flag comes from {@link testReporterFlag}, which write-time refusals share (T14526).
 *
 * @param gate - Gate whose command needs a machine-readable reporter.
 * @param refusal - Why the newest report-like candidate was refused, if any.
 * @task T12308
 * @task T14051
 * @task T14060
 */
function describeMissingTestCount(gate: TestGate, refusal?: string): string {
  const invoked = [gate.command, ...(gate.args ?? [])].join(' ');
  const flag = testReporterFlag(testGateArgv(gate)) ?? '<your runner\u2019s JSON reporter flag>';
  const found =
    refusal === undefined
      ? `\`${invoked}\` emitted no machine-readable test report`
      : `\`${invoked}\` emitted a test report that was refused: ${refusal}`;
  return (
    `minCount ${gate.minCount} cannot be proved: ${found}, and an exit code alone carries no ` +
    `count. Formats tried: ${TEST_REPORT_FORMATS.join(', ')}, and a bare count summary as the ` +
    `LAST stdout line (at minimum {"numPassedTests":N}). These are the formats \`test-run:\` ` +
    `reads, among them a full Vitest/Jest JSON report (numTotalTests, numPassedTests, ` +
    `numFailedTests, numPendingTests, numTodoTests, testResults[].assertionResults); a report's ` +
    `counters must add up and agree with its own test results. Add a reporter ` +
    `to the gate command itself (e.g. \`${invoked} ${flag}\`) so the run that is being attested ` +
    `is the run that is counted. ` +
    `A report file this run writes (its --outputFile, or ${REDIRECTED_JSON_REPORT}) is read too, ` +
    `but one produced by a separate invocation is deliberately not accepted \u2014 it is not bound ` +
    `to this execution; record that as \`test-run:<path>\` evidence instead, or drop minCount if ` +
    `an exit code is the guarantee you want.`
  );
}

/**
 * Zero-count runner summaries that name failure without reporting any: node:test
 * (`ℹ fail 0`), TAP (`# fail 0`), `0 failed`, `0 failing`, `failures: 0`. They
 * are removed before the failure pattern looks at the output (T13511).
 */
const ZERO_FAILURE_COUNT =
  /\b0\s+(?:fail(?:ed|ing|ures?)?)\b|\bfail(?:ed|ing|ures?)?\s*[:=]?\s*0(?![\d.])/gi;

/**
 * A runner's line for one PASSING test (vitest/jest `✓`, mocha `✔`/`√`, TAP
 * `ok 3 - name`, jest `PASS file`): its text is a test name, never a verdict
 * (T13752). TAP `not ok` does not match.
 */
const PASSING_TEST_LINE = /^\s*(?:[✓✔√]|ok\s+\d|PASS\s).*$/gmu;

/**
 * Whether a test command's output reports a failure, for `expect: 'pass'`:
 * a `FAIL`, `failing` or `Error:` token, after removing summaries that report
 * zero failures (T13511 — `node --test` prints `ℹ fail 0` on success, which
 * the bare pattern read as a failure) and passing-test lines, whose test names
 * routinely say "failure" (T13752). A non-zero count still matches.
 * Only consulted when the run emitted no structured report.
 *
 * @param stdout - The command's captured stdout.
 * @returns True when the output reports a failure.
 * @example
 * ```ts
 * outputReportsFailure('ℹ pass 3\nℹ fail 0'); // false
 * outputReportsFailure('ℹ pass 2\nℹ fail 1'); // true
 * ```
 * @task T13511
 * @task T13752
 */
export function outputReportsFailure(stdout: string): boolean {
  // T13516: a non-zero count (`3 failed`, `1 failure`) is a failure too; the
  // FAIL token alone needs a word boundary, so `failed` never matched it.
  return /\bFAIL\b|failing|Error:|\b[1-9]\d*\s+fail(?:ed|ures?)\b/i.test(
    stdout.replace(PASSING_TEST_LINE, '').replace(ZERO_FAILURE_COUNT, ''),
  );
}

async function runTestGate(
  gate: TestGate,
  index: number,
  projectRoot: string,
  timeoutMs: number,
  context: GateCaptureContext,
): Promise<AcceptanceGateResult> {
  // Keep a direct call's refusal (T14155) an error verdict, not a rejection.
  const cmdProblem = commandGateCmdProblem(gate, projectRoot);
  if (cmdProblem !== null) return makeResult(index, gate, 'error', 0, undefined, cmdProblem);
  const invocation = executableInvocation(gate, projectRoot, context.env ?? process.env)!;
  // T13782: a JSON reporter redirected to a file still yields this run's counts.
  const reportFiles = reportFileCandidates(invocation.args, invocation.cwd);
  const before = new Map(
    await Promise.all(reportFiles.map(async (p) => [p, await fileStamp(p)] as const)),
  );
  const startedAt = Date.now();
  const captured = await captureGateCommand(
    invocation.command,
    invocation.args,
    invocation.cwd,
    timeoutMs,
    'test-run',
    context,
    gate.env,
  );
  // T13752: a structured report decides the verdict; the text heuristic only
  // runs without one, since report JSON and test names are full of "failure".
  // T13874: a path the run announced has no pre-spawn stamp; mtime and the
  // report's startTime still have to postdate the spawn.
  const announced = await announcedReportFile(captured.stdout, projectRoot);
  if (announced !== null && !before.has(announced)) before.set(announced, null);
  const refusals: string[] = [];
  const counts =
    structuredTestCounts(captured, refusals, invocation.cwd) ??
    (await freshReportCounts(before, startedAt, refusals, invocation.cwd));

  // T12308: the counts come from this run's own validated report; only their
  // ABSENCE is an error, because inferring a count from exit zero is the thing
  // that must not happen. T13753: the error keeps the run's execution record.
  if (gate.minCount !== undefined && gate.minCount > 0) {
    if (counts === null)
      return processGateResult(
        index,
        gate,
        captured,
        'error',
        describeMissingTestCount(gate, refusals[0]),
      );
    if (counts.numPassedTests < gate.minCount)
      return processGateResult(
        index,
        gate,
        captured,
        'fail',
        `Structured report counts ${counts.numPassedTests} passing tests, below the required minimum of ${gate.minCount}`,
      );
  }
  if (captured.exitCode !== 0)
    return processGateResult(index, gate, captured, 'fail', `Exit code ${captured.exitCode}`);
  if (gate.expect === 'pass') {
    if (counts !== null && ((counts.numFailedTests ?? 0) > 0 || counts.success === false))
      return processGateResult(
        index,
        gate,
        captured,
        'fail',
        `Structured report counts ${counts.numFailedTests ?? 0} failing tests (success: ${counts.success ?? 'unreported'})`,
      );
    if (counts === null && outputReportsFailure(captured.stdout))
      return processGateResult(index, gate, captured, 'fail', 'Failure pattern detected in output');
  }
  return processGateResult(index, gate, captured, 'pass');
}

// ─── File gate ────────────────────────────────────────────────────────────────

async function runFileGate(
  gate: FileGate,
  index: number,
  projectRoot: string,
  context: ProcessCaptureOptions,
  storeRoot: string = projectRoot,
): Promise<AcceptanceGateResult> {
  const startMs = Date.now();

  let attachmentBytes: Buffer | undefined;
  let filePath: string;
  if (gate.attachmentSha256) {
    const store = createAttachmentStore();
    const metadata = await store.getMetadata(gate.attachmentSha256, storeRoot);
    assertGateActive(context);
    if (!metadata)
      return makeResult(
        index,
        gate,
        'fail',
        Date.now() - startMs,
        undefined,
        'Attachment not found',
      );
    const attachment = metadata.attachment;
    if (!('size' in attachment) || !Number.isSafeInteger(attachment.size) || attachment.size < 0)
      throw new Error('Attachment gate requires declared byte size for bounded retrieval');
    if (attachment.size > (context.maxOutputBytes ?? 1_048_576))
      throw new Error('Attachment gate exceeds declared byte limit');
    const result = await store.get(gate.attachmentSha256, storeRoot);
    assertGateActive(context);
    if (!result)
      throw new Error('Attachment metadata exists but authenticated bytes are unavailable');
    if (result.bytes.length > (context.maxOutputBytes ?? 1_048_576))
      throw new Error('Attachment bytes exceed declared limit');
    attachmentBytes = result.bytes;
    filePath = `sha256:${gate.attachmentSha256}`;
  } else if (gate.path) {
    filePath = isAbsolute(gate.path) ? gate.path : join(projectRoot, gate.path);
  } else throw new Error('FileGate requires path or attachmentSha256');

  const failures: string[] = [];
  let fileContent: Buffer | undefined = attachmentBytes;
  let fileSize = 0;
  let fileExists = false;

  // Check existence first
  try {
    const st = attachmentBytes ? { size: attachmentBytes.length } : await stat(filePath);
    fileExists = true;
    fileSize = st.size;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    fileExists = false;
  }

  for (const assertion of gate.assertions) {
    assertGateActive(context);
    if (
      ['contains', 'matches', 'sha256'].includes(assertion.type) &&
      fileSize > (context.maxOutputBytes ?? 1_048_576)
    )
      throw new Error('File gate content exceeds declared byte limit');
    const failure = await checkFileAssertion(
      assertion,
      filePath,
      fileExists,
      fileSize,
      async () => {
        if (fileContent === undefined) {
          const limit = context.maxOutputBytes ?? 1_048_576;
          const handle = await open(filePath, 'r');
          try {
            const chunks: Buffer[] = [];
            let bytes = 0;
            for (;;) {
              assertGateActive(context);
              const chunk = Buffer.alloc(Math.min(65536, limit - bytes + 1));
              const read = await handle.read(chunk, 0, chunk.length, null);
              assertGateActive(context);
              if (read.bytesRead === 0) break;
              bytes += read.bytesRead;
              if (bytes > limit) throw new Error('File content exceeds declared byte limit');
              chunks.push(chunk.subarray(0, read.bytesRead));
            }
            fileContent = Buffer.concat(chunks);
          } finally {
            await handle.close();
          }
        }
        return fileContent;
      },
    );
    assertGateActive(context);
    if (failure) {
      failures.push(failure);
    }
  }

  const durationMs = Date.now() - startMs;

  if (failures.length > 0) {
    const evidence = `path=${filePath}\n${failures.join('\n')}`;
    return makeResult(
      index,
      gate,
      'fail',
      durationMs,
      truncateString(evidence, MAX_EVIDENCE_CHARS),
      failures[0],
    );
  }

  return makeResult(index, gate, 'pass', durationMs, `path=${filePath} — all assertions passed`);
}

/**
 * Run a single file assertion.
 *
 * @returns Error message string when the assertion fails, `null` when it passes.
 */
async function checkFileAssertion(
  assertion: FileAssertion,
  filePath: string,
  fileExists: boolean,
  fileSize: number,
  getContent: () => Promise<Buffer>,
): Promise<string | null> {
  switch (assertion.type) {
    case 'exists':
      return fileExists ? null : `File does not exist: ${filePath}`;

    case 'absent':
      return fileExists ? `File should be absent but exists: ${filePath}` : null;

    case 'nonEmpty':
      if (!fileExists) return `File does not exist: ${filePath}`;
      return fileSize > 0 ? null : `File is empty: ${filePath}`;

    case 'maxBytes':
      if (!fileExists) return `File does not exist: ${filePath}`;
      return fileSize <= assertion.value
        ? null
        : `File size ${fileSize} exceeds max ${assertion.value} bytes`;

    case 'minBytes':
      if (!fileExists) return `File does not exist: ${filePath}`;
      return fileSize >= assertion.value
        ? null
        : `File size ${fileSize} is below min ${assertion.value} bytes`;

    case 'contains': {
      if (!fileExists) return `File does not exist: ${filePath}`;
      const content = (await getContent()).toString('utf8');
      return content.includes(assertion.value)
        ? null
        : `File does not contain: ${JSON.stringify(assertion.value)}`;
    }

    case 'matches': {
      if (!fileExists) return `File does not exist: ${filePath}`;
      const content = (await getContent()).toString('utf8');
      const re = new RegExp(assertion.regex, assertion.flags);
      return re.test(content)
        ? null
        : `File does not match regex /${assertion.regex}/${assertion.flags ?? ''}`;
    }

    case 'sha256': {
      if (!fileExists) return `File does not exist: ${filePath}`;
      const raw = await getContent();
      const hash = createHash('sha256').update(raw).digest('hex');
      return hash === assertion.value
        ? null
        : `SHA-256 mismatch: expected ${assertion.value}, got ${hash}`;
    }

    default: {
      // Exhaustive check — TypeScript narrows FileAssertion to `never` here
      const _exhaustive: never = assertion;
      return `Unknown assertion type: ${JSON.stringify(_exhaustive)}`;
    }
  }
}

// ─── Command gate ─────────────────────────────────────────────────────────────

async function runCommandGate(
  gate: CommandGate,
  index: number,
  projectRoot: string,
  timeoutMs: number,
  context: GateCaptureContext,
): Promise<AcceptanceGateResult> {
  const invocation = executableInvocation(gate, projectRoot, context.env ?? process.env)!;
  const captured = await captureGateCommand(
    invocation.command,
    invocation.args,
    invocation.cwd,
    timeoutMs,
    'scoped-build',
    context,
    gate.env,
  );
  const expected = gate.exitCode ?? 0;
  let reason =
    captured.exitCode === expected
      ? undefined
      : `Exit code ${captured.exitCode} (expected ${expected})`;
  if (!reason && gate.stdoutMatches && !new RegExp(gate.stdoutMatches).test(captured.stdout))
    reason = 'stdout pattern did not match';
  if (!reason && gate.stderrMatches && !new RegExp(gate.stderrMatches).test(captured.stderr))
    reason = 'stderr pattern did not match';
  return processGateResult(index, gate, captured, reason ? 'fail' : 'pass', reason);
}

/**
 * Tool-specific executable, default arguments and failure pattern of a typed
 * lint gate. A gate fails on a non-zero exit, and with `expect: 'clean'` also
 * when the output matches `errorPattern`. Shared with `cleo goal draft` (T13793).
 */
export const LINT_TOOL_DEFAULTS: Record<
  LintGate['tool'],
  { cmd: string; defaultArgs: string[]; errorPattern?: RegExp }
> = {
  biome: { cmd: 'biome', defaultArgs: ['check', '.'] },
  eslint: { cmd: 'eslint', defaultArgs: ['.'] },
  tsc: { cmd: 'tsc', defaultArgs: ['--noEmit'] },
  prettier: { cmd: 'prettier', defaultArgs: ['--check', '.'] },
  rustc: { cmd: 'rustc', defaultArgs: ['--edition', '2021', '--crate-type', 'lib'] },
  clippy: {
    cmd: 'cargo',
    defaultArgs: ['clippy', '--', '-D', 'warnings'],
    errorPattern: /^error/m,
  },
};

async function runLintGate(
  gate: LintGate,
  index: number,
  projectRoot: string,
  timeoutMs: number,
  context: GateCaptureContext,
): Promise<AcceptanceGateResult> {
  const tool = LINT_TOOL_DEFAULTS[gate.tool];
  const invocation = executableInvocation(gate, projectRoot, context.env ?? process.env)!;
  const captured = await captureGateCommand(
    invocation.command,
    invocation.args,
    invocation.cwd,
    timeoutMs,
    'scoped-build',
    context,
  );
  const passed =
    captured.exitCode === 0 &&
    (gate.expect === 'noErrors' || !tool.errorPattern?.test(captured.stdout + captured.stderr));
  return processGateResult(
    index,
    gate,
    captured,
    passed ? 'pass' : 'fail',
    `${gate.tool} reported errors (exit ${captured.exitCode})`,
  );
}

// ─── HTTP gate ────────────────────────────────────────────────────────────────

async function runHttpGate(
  gate: HttpGate,
  index: number,
  _projectRoot: string,
  timeoutMs: number,
  context: ProcessCaptureOptions,
): Promise<AcceptanceGateResult> {
  const startMs = Date.now();
  if (gate.startCommand)
    throw new Error(
      'HTTP server startup requires an admitted owned service lifetime; unowned detached startup is unavailable',
    );
  let statusCode = 0;
  let body = '';
  let errorMsg: string | undefined;

  try {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      Math.max(0, Math.min(timeoutMs, context.execution.deadlineAt - Date.now())),
    );

    try {
      const response = await fetch(gate.url, {
        method: gate.method ?? 'GET',
        headers: gate.headers,
        signal: context.execution.signal
          ? AbortSignal.any([controller.signal, context.execution.signal])
          : controller.signal,
      });
      statusCode = response.status;
      if (response.body) {
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        try {
          for (;;) {
            assertGateActive(context);
            const next = await reader.read();
            if (next.done) break;
            bytes += next.value.byteLength;
            if (bytes > (context.maxOutputBytes ?? 1_048_576))
              throw new Error('HTTP body exceeds declared byte limit');
            chunks.push(next.value);
          }
          body = Buffer.concat(chunks).toString('utf8');
        } finally {
          await reader.cancel();
          reader.releaseLock();
        }
      }
      assertGateActive(context);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
  }

  const durationMs = Date.now() - startMs;

  if (errorMsg) {
    return makeResult(
      index,
      gate,
      'error',
      durationMs,
      errorMsg,
      `HTTP gate did not finish: ${errorMsg}`,
    );
  }

  if (statusCode !== gate.status) {
    return makeResult(
      index,
      gate,
      'fail',
      durationMs,
      `HTTP ${statusCode}`,
      `Expected status ${gate.status}, got ${statusCode}`,
    );
  }

  if (gate.bodyMatches) {
    const re = new RegExp(gate.bodyMatches);
    if (!re.test(body)) {
      return makeResult(
        index,
        gate,
        'fail',
        durationMs,
        truncateString(body, 500),
        `Response body did not match /${gate.bodyMatches}/`,
      );
    }
  }

  const evidence = `HTTP ${statusCode} — ${gate.url}`;
  return makeResult(index, gate, 'pass', durationMs, evidence);
}

// ─── Manual gate ──────────────────────────────────────────────────────────────

function runManualGate(
  gate: ManualGate,
  index: number,
  _skipManual: boolean,
): AcceptanceGateResult {
  // Manual gates always return skipped; a human or different agent must
  // set the verdict explicitly via `cleo verify --manual`.
  return {
    index,
    req: gate.req,
    kind: 'manual',
    result: 'skipped',
    durationMs: 0,
    evidence: `Manual gate requires explicit acceptance. Prompt: ${gate.prompt}`,
    checkedAt: new Date().toISOString(),
    checkedBy: CHECKED_BY,
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Build a resolved working-directory path.
 * Relative `cwd` values are resolved relative to `projectRoot`.
 */
function resolveCwd(projectRoot: string, cwd?: string): string {
  if (!cwd) return projectRoot;
  return isAbsolute(cwd) ? cwd : join(projectRoot, cwd);
}

/** Construct an `AcceptanceGateResult` record. */
function makeResult(
  index: number,
  gate: AcceptanceGate,
  result: AcceptanceGateResult['result'],
  durationMs: number,
  evidence?: string,
  errorMessage?: string,
): AcceptanceGateResult {
  // Apply advisory override: a failed advisory gate becomes 'warn'.
  //
  // Deliberately keyed on 'fail' alone. An 'error' result (gh#1270 — the gate
  // was killed and produced no verdict) must NOT be downgraded to 'warn': a
  // warning reads as "we looked and it was nearly fine", which is the opposite
  // of "we never finished looking". Advisory is a statement about how much a
  // verdict matters, and a killed gate has no verdict to soften.
  const finalResult = result === 'fail' && gate.advisory === true ? 'warn' : result;

  return {
    index,
    req: gate.req,
    kind: gate.kind,
    result: finalResult,
    durationMs,
    evidence: evidence ? evidence.trim() : undefined,
    errorMessage: finalResult !== 'pass' ? errorMessage : undefined,
    checkedAt: new Date().toISOString(),
    checkedBy: CHECKED_BY,
  };
}

/**
 * Filter a mixed acceptance array to only typed `AcceptanceGate` objects.
 * Free-text strings are silently dropped with their original index preserved
 * via the `index` field of each result.
 *
 * @param items  - Mixed `(string | AcceptanceGate)[]` from `task.acceptance`.
 * @returns      Typed gates with their original indices.
 */
export function extractTypedGates(
  items: (string | AcceptanceGate)[],
): Array<{ gate: AcceptanceGate; originalIndex: number }> {
  return items
    .map((item, i) => ({ item, i }))
    .filter(
      (x): x is { item: AcceptanceGate; i: number } =>
        typeof x.item === 'object' && x.item !== null && 'kind' in x.item,
    )
    .map(({ item, i }) => ({ gate: item, originalIndex: i }));
}
