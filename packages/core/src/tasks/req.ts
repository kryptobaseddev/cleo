/**
 * REQ-ID acceptance gate operations for `cleo req add|replace|move|list|migrate`.
 *
 * Each operation reads/writes the `Task.acceptance` mixed array
 * (`(string | AcceptanceGate)[]`) via the DataAccessor without touching
 * any other task fields.
 *
 * @epic T760
 * @task T782
 */

import { isDeepStrictEqual } from 'node:util';
import type { AcceptanceGate, AcceptanceItem, TransactionAccessor } from '@cleocode/contracts';
import { acceptanceGateSchema } from '@cleocode/contracts/acceptance-gate-schema.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { CleoError } from '../errors.js';
import { pushWarning } from '../output.js';
import { acceptanceOfRows } from '../store/converters.js';
import type { DataAccessor } from '../store/data-accessor.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { resolveAuditActor } from '../store/sync/write-actor.js';
import { enforceAcceptanceImmutability, recordAcceptanceMove } from './ac-immutability.js';
import {
  acItemToText,
  applyAcPlan,
  buildAcRowId,
  convertGateTextRowsPlan,
  directTextSourceKey,
  planAcUpdate,
  replaceAcRowPlan,
} from './ac-table.js';
import { isTypedGateJson } from './acceptance-input.js';
import { commandGateCmdProblem } from './command-gate-cmd.js';
import { joinCommandLine, splitCommandLine } from './command-line.js';
import { minCountReporterProblem } from './test-report-counts.js';

// ─── Heuristic regex patterns ─────────────────────────────────────────────────

const RE_TEST = /\b(tests?\s+pass(es)?|npm\s+test|pnpm\s+test|yarn\s+test)\b/i;
const RE_FILE_EXISTS = /^(?:file\s+(?:at\s+)?([^\s]+)|([^\s]+)\s+exists?)$/i;
const RE_LINT = /\b(lint\s+clean|biome\s+check|eslint|tsc\s+--noEmit)\b/i;
const RE_EXIT_ZERO = /\b(?:(.+?)\s+returns?\s+(?:exit\s+)?0|(.+?)\s+exit\s+(?:code\s+)?0)\b/i;

// ─── Types ────────────────────────────────────────────────────────────────────

/** Shape returned by `reqList`. */
export interface ReqListEntry {
  /** Zero-based index in the task's acceptance array. */
  index: number;
  /** The REQ-ID (always present — strings are filtered out). */
  req: string;
  /** Gate kind discriminant. */
  kind: AcceptanceGate['kind'];
  /** Human-readable description. */
  description: string;
  /** Advisory flag. */
  advisory: boolean;
}

/** Proposal produced by `reqMigrate`. */
export interface MigrationProposal {
  /** Zero-based index in the original acceptance array. */
  index: number;
  /** Original free-text string. */
  original: string;
  /** Proposed gate (null means no heuristic matched — item is left as-is). */
  proposed: AcceptanceGate | null;
  /** Auto-generated REQ-ID for the proposed gate. */
  reqId: string | null;
  /** Short label for the matched heuristic ('test'|'file'|'lint'|'command'|'manual'). */
  heuristic: string | null;
}

/** Result of `reqMigrate` with `apply: true`. */
export interface MigrationApplyResult {
  /** Proposed replacements evaluated against the transaction snapshot. */
  proposals: MigrationProposal[];
  /** Number of free-text criteria replaced by validated gates. */
  applied: number;
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

async function loadTask(accessor: DataAccessor, taskId: string) {
  const task = await accessor.loadSingleTask(taskId);
  if (!task) {
    throw new CleoError(ExitCode.NOT_FOUND, `Task not found: ${taskId}`, {
      fix: `Run 'cleo find "${taskId}"' to verify the task ID`,
    });
  }
  // The rows decide: a list written back from a text that lacks one would delete it (T16188).
  const acceptance = acceptanceOfRows(task.acceptance ?? [], await accessor.getAcRows(taskId));
  return { ...task, acceptance: [...acceptance] };
}

async function persistAcceptanceProjection(
  tx: TransactionAccessor,
  taskId: string,
  acceptance: readonly AcceptanceItem[],
  updatedAt: string,
): Promise<void> {
  await tx.updateTaskFields(taskId, {
    acceptanceJson: JSON.stringify(acceptance),
    updatedAt,
  });
  const existing = await tx.getAcRows(taskId);
  const plan = planAcUpdate(taskId, existing, acceptance);
  await applyAcPlan(tx, taskId, plan);
}

/**
 * Classify a free-text acceptance string into a gate proposal using heuristics.
 *
 * @internal
 */
/** Split prose into a gate's argv (T14155), or null when it needs a shell. */
function splitCommandWords(raw: string): string[] | null {
  try {
    return splitCommandLine(raw);
  } catch {
    return null;
  }
}

function heuristicClassify(text: string, reqId: string): MigrationProposal['proposed'] {
  const t = text.trim();

  // test pass
  if (RE_TEST.test(t)) {
    const command = t.match(/npm\s+test/i)
      ? 'npm test'
      : t.match(/pnpm\s+test/i)
        ? 'pnpm test'
        : t.match(/yarn\s+test/i)
          ? 'yarn test'
          : 'pnpm test';
    return {
      kind: 'test',
      command,
      expect: 'pass',
      description: t,
      req: reqId,
    };
  }

  // file exists
  const fileMatch = t.match(RE_FILE_EXISTS);
  if (fileMatch) {
    const path = (fileMatch[1] ?? fileMatch[2] ?? '').trim();
    if (path) {
      return {
        kind: 'file',
        path,
        assertions: [{ type: 'exists' }],
        description: t,
        req: reqId,
      };
    }
  }

  // lint clean
  if (RE_LINT.test(t)) {
    const tool: import('@cleocode/contracts').LintGate['tool'] = t.match(/biome/i)
      ? 'biome'
      : t.match(/eslint/i)
        ? 'eslint'
        : t.match(/tsc/i)
          ? 'tsc'
          : 'biome';
    return {
      kind: 'lint',
      tool,
      expect: 'clean',
      description: t,
      req: reqId,
    };
  }

  // command returns exit 0
  const exitMatch = t.match(RE_EXIT_ZERO);
  if (exitMatch) {
    const words = splitCommandWords((exitMatch[1] ?? exitMatch[2] ?? '').trim());
    const [cmd, ...args] = words ?? [];
    if (cmd) {
      return {
        kind: 'command',
        cmd,
        ...(args.length > 0 ? { args } : {}),
        exitCode: 0,
        description: t,
        req: reqId,
      };
    }
  }

  // manual fallback
  return {
    kind: 'manual',
    prompt: t,
    description: t,
    req: reqId,
  };
}

/**
 * Warn when a stored vitest gate can never be proven by merged CI (T16394): the
 * merge sweep would leave its task open until someone runs the gate. Only a
 * project that lets CI satisfy evidence is told.
 */
async function warnIfCiCannotProve(projectRoot: string, gate: AcceptanceGate): Promise<void> {
  if (gate.kind !== 'test' || !/\bvitest\b/.test([gate.command, ...(gate.args ?? [])].join(' ')))
    return;
  const { typedGateCiObstacle } = await import('./typed-gate-ci.js');
  const obstacle = typedGateCiObstacle(gate);
  if (!obstacle) return;
  const { readCiSatisfies } = await import('../release/ci-evidence.js');
  if (!readCiSatisfies(projectRoot)) return;
  pushWarning({
    // @sync-invariant none:local-only a hint after the write; nothing is refused
    code: 'W_GATE_NOT_PROVABLE_BY_CI',
    message: `Merged CI cannot prove gate "${gate.req ?? gate.description}", so its task waits for a local run: ${obstacle}.`,
  });
}

// ─── Public operations ────────────────────────────────────────────────────────

/**
 * Add a typed `AcceptanceGate` (with a REQ-ID) to a task's acceptance array.
 *
 * @remarks
 * Validates before opening storage. Reading existing acceptance, checking REQ-ID
 * uniqueness and persisting the task/AC projection share one transaction, so
 * competing appends cannot overwrite each other. This records a gate; it does
 * not execute it or record passing verification evidence.
 *
 * @returns The committed acceptance array and its owning task identity.
 * @example
 * ```typescript
 * const gate: AcceptanceGate = {
 *   kind: 'test', command: 'node', args: ['verify.mjs'], expect: 'exit0',
 *   req: 'PARTNER-121', description: 'Task-specific checks pass',
 * };
 * await reqAdd(projectRoot, 'T121', gate, undefined);
 * ```
 *
 * @param projectRoot - Absolute path to project root
 * @param taskId - Target task ID
 * @param gate - Typed gate; runtime schema validation also applies to SDK callers
 * @param accessor - Optional pre-created accessor (for testing)
 *
 * @throws CleoError E_NOT_FOUND when the task does not exist
 * @throws CleoError E_VALIDATION when the REQ-ID already exists on the task
 *
 * @task T782
 */
export async function reqAdd(
  projectRoot: string,
  taskId: string,
  gate: AcceptanceGate,
  accessor?: DataAccessor,
): Promise<{ task: { id: string; acceptance: AcceptanceItem[] } }> {
  const validated = validateGate(gate);
  if (validated.req) refuseOrdinalName(validated.req);
  refuseArgsInCmd(validated, projectRoot);
  refuseUncountableMinCount(validated);
  const acc = accessor ?? (await getTaskAccessor(projectRoot));
  const result = await acc.transaction(async (tx) => {
    const task = await loadTask(acc, taskId);

    const existing = (task.acceptance ?? []) as AcceptanceItem[];

    // Check REQ-ID uniqueness
    if (validated.req) {
      const dup = existing.find(
        (item): item is AcceptanceGate => typeof item === 'object' && item.req === validated.req,
      );
      if (dup) {
        throw new CleoError(
          ExitCode.VALIDATION_ERROR,
          `REQ-ID "${validated.req}" already exists on task ${taskId}`,
          {
            fix: `Choose a unique REQ-ID or remove the existing gate with 'cleo req list ${taskId}'`,
          },
        );
      }
    }

    const updated: AcceptanceItem[] = [...existing, validated];
    await persistAcceptanceProjection(tx, taskId, updated, new Date().toISOString());

    return { task: { id: taskId, acceptance: updated } };
  });
  await warnIfCiCannotProve(projectRoot, validated);
  return result;
}

/** Result of {@link reqReplace}. */
export interface ReqReplaceResult {
  /** The task and its committed acceptance array. */
  task: { id: string; acceptance: AcceptanceItem[] };
  /** The replaced REQ-ID. */
  req: string;
  /** Zero-based index of the gate in the acceptance array (unchanged). */
  index: number;
  /** The gate that was superseded, kept in the AC history and the audit row. */
  superseded: AcceptanceGate;
  /** False when the new gate equals the current one (nothing was written). */
  changed: boolean;
}

/**
 * Replace a typed gate by REQ-ID or give an unnamed gate its first ID by AC number.
 *
 * @remarks
 * The gate keeps its index, stored ordinal, UID and evidence bindings.
 * Assigning its first REQ-ID changes the derived row ID. Typed results
 * and criterion links are pinned to the criterion text hash, so the replaced
 * gate must be verified again. The superseded gate is kept as an AC history row
 * (reason `replace`) and in the task audit row, with its last typed result. In
 * a locked pipeline stage the change needs `reason`, exactly as `cleo update
 * --acceptance` does.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param taskId - Target task ID.
 * @param req - Existing REQ-ID or the stored AC number of an unnamed gate.
 * @param gate - Supply a unique `req` for an unnamed gate. Otherwise omit it or repeat the ID.
 * @param options - `reason` for a locked stage; `accessor` for tests.
 * @returns The committed acceptance array and the superseded gate.
 * @throws CleoError E_NOT_FOUND for an unknown task or REQ-ID, E_VALIDATION for
 *   an invalid gate or a REQ-ID mismatch, AC_LOCKED in a locked stage without `reason`.
 * @example
 * ```typescript
 * await reqReplace(root, 'T42', 'TIMER-01', {
 *   kind: 'test', command: 'pnpm', args: ['--filter', 'app', 'exec', 'vitest', 'run'],
 *   expect: 'pass', description: 'Timer tests pass', req: 'TIMER-01',
 * });
 * ```
 * @task T12988
 */
export async function reqReplace(
  projectRoot: string,
  taskId: string,
  req: string,
  gate: AcceptanceGate,
  options: { reason?: string; accessor?: DataAccessor } = {},
): Promise<ReqReplaceResult> {
  const selector = req.trim();
  const ordinal = /^AC([1-9]\d*)$/i.exec(selector)?.[1];
  const reqId = gate.req === undefined ? selector : gate.req;
  const validated = validateGate({ ...gate, req: reqId });
  refuseArgsInCmd(validated, projectRoot);
  refuseUncountableMinCount(validated);
  const acc = options.accessor ?? (await getTaskAccessor(projectRoot));
  const result = await acc.transaction(async (tx) => {
    const task = await loadTask(acc, taskId);
    const existing = (task.acceptance ?? []) as AcceptanceItem[];
    const rows = await tx.getAcRows(taskId);
    const named = existing.findIndex((item) => typeof item === 'object' && item.req === selector);
    // Rows are ordered by stored ordinal, with gaps after a criterion moves.
    const position = ordinal ? rows.findIndex((row) => String(row.ordinal) === ordinal) : -1;
    const naming = ordinal !== undefined && named < 0;
    const index = naming ? position : named;
    if (position >= 0 && !(named >= 0 && gate.req === selector)) {
      const legacy = existing.find(
        (item, i): item is AcceptanceGate =>
          i !== position &&
          typeof item === 'object' &&
          item.req?.trim().toUpperCase() === selector.toUpperCase(),
      );
      if (legacy) {
        // @sync-invariant none:input-shape an AC alias cannot silently select a different legacy gate
        throw new CleoError(
          ExitCode.VALIDATION_ERROR,
          `Ambiguous ${selector} on ${taskId}: a different gate has REQ-ID "${legacy.req}"`,
          {
            fix: `For the legacy gate use ${legacy.req} and repeat "req":"${legacy.req}". Check cleo show ${taskId} --full before selecting another gate.`,
          },
        );
      }
    }
    if (naming) {
      if (!gate.req?.trim() || gate.req !== gate.req.trim()) {
        // @sync-invariant none:input-shape naming a gate requires an explicit nonblank REQ-ID
        throw new CleoError(ExitCode.VALIDATION_ERROR, `Naming ${selector} requires a new REQ-ID`, {
          fix: 'Set "req" in the gate JSON to a unique ID such as "HOOK-01" without surrounding spaces',
        });
      }
      refuseOrdinalName(reqId);
      const target = existing[index];
      if (
        typeof target !== 'object' ||
        target.req?.trim() ||
        existing.some((item) => typeof item === 'object' && item.req?.trim() === reqId)
      ) {
        // @sync-invariant none:input-shape only an unnamed typed gate can acquire an unused name
        throw new CleoError(
          ExitCode.VALIDATION_ERROR,
          `Cannot assign REQ-ID "${reqId}" to ${selector} on ${taskId}. Choose an unnamed gate and an unused REQ-ID.`,
          { fix: `Run cleo show ${taskId} --full. Replace named gates by their existing REQ-ID.` },
        );
      }
    } else if (reqId !== selector) {
      // @sync-invariant none:input-shape replacing a named gate cannot rename it
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `Gate JSON names REQ-ID "${gate.req}", but it replaces "${selector}"`,
        { fix: `Set "req":"${selector}" in the gate JSON, or omit it` },
      );
    }
    if (index < 0) {
      const known = existing.flatMap((item) =>
        typeof item === 'object' && item.req ? [item.req] : [],
      );
      // @sync-invariant none:input-shape an unknown REQ-ID is refused before any write; nothing is written
      throw new CleoError(ExitCode.NOT_FOUND, `REQ-ID "${reqId}" is not a gate on task ${taskId}`, {
        fix: known.length
          ? `REQ-IDs on ${taskId}: ${known.join(', ')} (cleo req list ${taskId})`
          : `${taskId} has no REQ-ID gates; add one with cleo req add ${taskId} --gate '<json>'`,
      });
    }
    const superseded = existing[index] as AcceptanceGate;
    if (acItemToText(superseded) === acItemToText(validated)) {
      return {
        task: { id: taskId, acceptance: existing },
        req: reqId,
        index,
        superseded,
        changed: false,
      };
    }
    const updated: AcceptanceItem[] = existing.map((item, i) => (i === index ? validated : item));
    // Same guard as `cleo update --acceptance`: a locked stage needs a reason.
    const authorization = enforceAcceptanceImmutability({
      task,
      newAcceptance: updated,
      reason: options.reason,
      projectRoot,
    });
    const plan = replaceAcRowPlan(taskId, rows, index, validated, naming ? superseded : undefined);
    const now = new Date().toISOString();
    await tx.updateTaskFields(taskId, { acceptanceJson: JSON.stringify(updated), updatedAt: now });
    await applyAcPlan(tx, taskId, plan);
    const lastResult = task.verification?.gateResults?.find((r) => r.index === index);
    await tx.appendLog({
      timestamp: now,
      action: 'req_replaced',
      taskId,
      actor: resolveAuditActor(),
      details: {
        req: reqId,
        index,
        ...(options.reason?.trim() ? { reason: options.reason.trim() } : {}),
        ...(authorization ? { acceptanceOverride: { ...authorization, status: 'committed' } } : {}),
      },
      before: { gate: superseded, ...(lastResult ? { lastResult } : {}) },
      after: { gate: validated },
    });
    return {
      task: { id: taskId, acceptance: updated },
      req: reqId,
      index,
      superseded,
      changed: true,
    };
  });
  if (result.changed) await warnIfCiCannotProve(projectRoot, validated);
  return result;
}

/** Result of {@link reqMove}. */
export interface ReqMoveResult {
  /** Where the criterion was: its task, `AC<n>` alias and row id. */
  from: { taskId: string; criterion: string; acId: string };
  /** Where it is now: its new task, its next `AC<n>` there and its row id. */
  to: { taskId: string; criterion: string; acId: string };
  /** The criterion's uid (T12341), kept across the move; its history joins on it. */
  uid: string | null;
}

/**
 * Move one acceptance criterion to another task (T14200, `cleo req move`).
 *
 * @remarks
 * The target gains the criterion as its next `AC<n>`. The criterion keeps its
 * uid (and birth fingerprint), the identity its history rows join on; its row
 * id is re-derived for the target task as a task rename does (T12799), so the
 * source can never collide with it by re-adding the same text. The source
 * records the move as an AC history row (reason `move`) instead of a removal,
 * and the acceptance lock audits it as `change: 'move'`, moved rather than
 * weakened, so no reason is needed; for the target it is a pure append. One
 * `ac_moved` audit row is written on each task naming the criterion, both
 * tasks and the actor.
 *
 * Refused: a done, cancelled or archived task on either side; a criterion
 * with recorded evidence bindings (it is proven where it stands); a
 * child-task projection; a criterion the target already has (same text or
 * REQ-ID).
 *
 * @param projectRoot - Absolute path to the project root.
 * @param taskId - The task the criterion leaves.
 * @param criterion - Its `AC<n>` alias on that task.
 * @param toTaskId - The task that gains it.
 * @param options - `accessor` for tests.
 * @returns Both locations and the kept uid.
 * @throws CleoError E_NOT_FOUND for an unknown task or criterion, E_VALIDATION
 *   for any refusal above.
 * @task T14200
 */
export async function reqMove(
  projectRoot: string,
  taskId: string,
  criterion: string,
  toTaskId: string,
  options: { accessor?: DataAccessor } = {},
): Promise<ReqMoveResult> {
  const alias = criterion.trim().toUpperCase();
  const ordinal = /^AC([1-9]\d*)$/.exec(alias)?.[1];
  if (ordinal === undefined)
    // @sync-invariant none:input-shape a malformed criterion alias is refused before any read; nothing is written
    throw new CleoError(ExitCode.VALIDATION_ERROR, `"${criterion}" is not an AC<n> alias`, {
      fix: `cleo show ${taskId} --full  # list its criteria`,
    });
  if (toTaskId === taskId)
    // @sync-invariant none:input-shape a move onto the same task is refused before any read; nothing is written
    throw new CleoError(ExitCode.VALIDATION_ERROR, `${alias} is already on ${taskId}`);
  const acc = options.accessor ?? (await getTaskAccessor(projectRoot));
  return acc.transaction(async (tx) => {
    const source = await loadTask(acc, taskId);
    const target = await loadTask(acc, toTaskId);
    for (const task of [source, target])
      if (TERMINAL_TASK_STATUSES.has(task.status))
        // @sync-invariant none:input-shape a criterion moves only between open tasks; nothing is written
        throw new CleoError(
          ExitCode.VALIDATION_ERROR,
          `${task.id} is ${task.status}; a criterion moves only between open tasks`,
        );
    const rows = [...(await tx.getAcRows(taskId))].sort((a, b) => a.ordinal - b.ordinal);
    const index = rows.findIndex((r) => r.ordinal === Number(ordinal));
    const row = rows[index];
    const acceptance = (source.acceptance ?? []) as AcceptanceItem[];
    const item = acceptance[index];
    if (!row || item === undefined)
      // @sync-invariant none:input-shape an unknown criterion is refused before any write; nothing is written
      throw new CleoError(ExitCode.NOT_FOUND, `${taskId} has no ${alias}`, {
        fix: `cleo show ${taskId} --full  # list its criteria`,
      });
    if (row.kind === 'child_task' || acItemToText(item) !== row.text)
      // @sync-invariant none:input-shape a child projection or an unmatched row is refused before any write
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        row.kind === 'child_task'
          ? `${taskId} ${alias} projects child ${row.targetTaskId}; it follows that child, not a move`
          : `${taskId} ${alias} does not match its stored row; refusing to move it`,
        { fix: `cleo show ${taskId} --full` },
      );
    const bindings = await tx.getAcBindings([row.id]);
    if (bindings.length > 0)
      // @sync-invariant none:input-shape a criterion with evidence stays where its evidence was recorded; nothing is written
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `${taskId} ${alias} has ${bindings.length} recorded evidence binding(s); a proven criterion stays on the task it was proven for`,
        { fix: `cleo verify ${taskId} --explain  # see the evidence bound to ${alias}` },
      );
    const targetAcceptance = (target.acceptance ?? []) as AcceptanceItem[];
    const req = typeof item === 'object' ? item.req : undefined;
    if (
      targetAcceptance.some(
        (other) =>
          acItemToText(other) === row.text ||
          (req !== undefined && typeof other === 'object' && other.req === req),
      )
    )
      // @sync-invariant none:input-shape a criterion the target already carries is refused before any write
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `${toTaskId} already has ${taskId} ${alias}${req ? ` (REQ-ID ${req})` : ''}`,
      );

    const targetRows = await tx.getAcRows(toTaskId);
    const nextOrdinal = targetRows.reduce((m, r) => (r.ordinal > m ? r.ordinal : m), 0) + 1;
    const sourceKey =
      row.kind === 'text' ? directTextSourceKey(nextOrdinal, row.text) : row.sourceKey;
    const toAcId = buildAcRowId(toTaskId, row.kind === 'text' ? row.text : sourceKey);
    const toCriterion = `AC${nextOrdinal}`;
    const nextSource = acceptance.filter((_, i) => i !== index);
    const nextTarget = [...targetAcceptance, item];
    // The target only gains a criterion: a pure append, audited without a reason.
    enforceAcceptanceImmutability({
      task: target,
      newAcceptance: nextTarget,
      reason: undefined,
      projectRoot,
    });
    recordAcceptanceMove({
      task: source,
      newAcceptance: nextSource,
      reason: `moved ${alias} to ${toTaskId} as ${toCriterion}`,
      projectRoot,
    });

    const now = new Date().toISOString();
    await tx.appendAcHistory([
      { acId: row.id, acUid: row.uid ?? null, previousText: row.text, reason: 'move' },
    ]);
    await tx.deleteAcRowsByIds(taskId, [row.id]);
    await tx.insertAcRows([
      {
        id: toAcId,
        taskId: toTaskId,
        ordinal: nextOrdinal,
        text: row.text,
        kind: row.kind,
        sourceKey,
        targetTaskId: row.targetTaskId,
        projection: row.projection,
        contentHash: row.contentHash,
        ...(row.uid ? { uid: row.uid, ...(row.birthFp ? { birthFp: row.birthFp } : {}) } : {}),
      },
    ]);
    await tx.updateTaskFields(taskId, {
      acceptanceJson: JSON.stringify(nextSource),
      updatedAt: now,
    });
    await tx.updateTaskFields(toTaskId, {
      acceptanceJson: JSON.stringify(nextTarget),
      updatedAt: now,
    });
    const actor = resolveAuditActor();
    const details = {
      criterion: alias,
      fromTaskId: taskId,
      toTaskId,
      toCriterion,
      acUid: row.uid ?? null,
      fromAcId: row.id,
      toAcId,
    };
    await tx.appendLog({
      timestamp: now,
      action: 'ac_moved',
      taskId,
      actor,
      details,
      before: { item },
    });
    await tx.appendLog({
      timestamp: now,
      action: 'ac_moved',
      taskId: toTaskId,
      actor,
      details,
      after: { item },
    });
    return {
      from: { taskId, criterion: alias, acId: row.id },
      to: { taskId: toTaskId, criterion: toCriterion, acId: toAcId },
      uid: row.uid ?? null,
    };
  });
}

/**
 * List all REQ-ID–addressed acceptance gates on a task.
 *
 * @remarks
 * Free-text strings are skipped because they have no REQ-ID. This summary does
 * not execute gates or establish verification; full payloads remain on the task.
 *
 * @returns Requirement identity, index, kind and description for each named gate.
 * @example
 * ```typescript
 * const { gates } = await reqList(projectRoot, 'T121', undefined);
 * ```
 *
 * @param projectRoot - Absolute path to project root
 * @param taskId - Target task ID
 * @param accessor - Optional pre-created accessor (for testing)
 *
 * @throws CleoError E_NOT_FOUND when the task does not exist
 *
 * @task T782
 */
export async function reqList(
  projectRoot: string,
  taskId: string,
  accessor?: DataAccessor,
): Promise<{ taskId: string; gates: ReqListEntry[] }> {
  const acc = accessor ?? (await getTaskAccessor(projectRoot));
  const task = await loadTask(acc, taskId);

  const acceptance = (task.acceptance ?? []) as AcceptanceItem[];
  const gates: ReqListEntry[] = [];

  for (let i = 0; i < acceptance.length; i++) {
    const item = acceptance[i];
    if (typeof item === 'object' && item !== null && (item as AcceptanceGate).req) {
      const gate = item as AcceptanceGate;
      gates.push({
        index: i,
        req: gate.req!,
        kind: gate.kind,
        description: gate.description,
        advisory: gate.advisory ?? false,
      });
    }
  }

  return { taskId, gates };
}

/**
 * Heuristic migrator: reads free-text acceptance strings and proposes typed
 * `AcceptanceGate` replacements.
 *
 * @remarks
 * Without `apply: true` only proposals are returned. With `apply: true` the
 * matched strings are replaced in the task's acceptance array and the updated
 * array is persisted.
 *
 * Auto-generated REQ-IDs use the pattern `MIGRATED-001`, `MIGRATED-002`, etc.
 * Existing structured gates and their requirement identities are preserved.
 * Apply plans and persists under one transaction; preview does not write.
 *
 * @returns Proposed replacements and, when applied, the committed replacement count.
 * @example
 * ```typescript
 * const preview = await reqMigrate(projectRoot, 'T121', false, undefined);
 * ```
 *
 * @param projectRoot - Absolute path to project root
 * @param taskId - Target task ID
 * @param apply - When true, writes the proposals back to the task
 * @param accessor - Optional pre-created accessor (for testing)
 *
 * @throws CleoError E_NOT_FOUND when the task does not exist
 *
 * @task T782
 */
export async function reqMigrate(
  projectRoot: string,
  taskId: string,
  apply: boolean,
  accessor?: DataAccessor,
): Promise<{ proposals: MigrationProposal[]; applied?: number }> {
  const acc = accessor ?? (await getTaskAccessor(projectRoot));
  const migrate = async (tx?: TransactionAccessor) => {
    const task = await loadTask(acc, taskId);

    const acceptance = (task.acceptance ?? []) as AcceptanceItem[];
    const proposals: MigrationProposal[] = [];
    let counter = 1;
    const usedRequirements = new Set(
      acceptance.flatMap((item) => (typeof item === 'object' && item.req ? [item.req] : [])),
    );

    // Collect free-text indices only
    for (let i = 0; i < acceptance.length; i++) {
      const item = acceptance[i];
      if (typeof item !== 'string') continue; // skip existing gates

      let reqId: string;
      do {
        reqId = `MIGRATED-${String(counter++).padStart(3, '0')}`;
      } while (usedRequirements.has(reqId));
      usedRequirements.add(reqId);

      const classified = heuristicClassify(item, reqId);
      const proposed = classified ? validateGate(classified) : null;
      proposals.push({
        index: i,
        original: item,
        proposed,
        reqId: proposed ? reqId : null,
        heuristic: proposed ? proposed.kind : null,
      });
    }

    if (!tx) {
      return { proposals };
    }

    // Apply: replace matched strings with their proposed gates
    // Unmatched strings (where proposed is null) are left as-is
    const updated: AcceptanceItem[] = acceptance.map((item, i) => {
      const proposal = proposals.find((p) => p.index === i);
      if (proposal?.proposed) return proposal.proposed;
      return item;
    });

    await persistAcceptanceProjection(tx, taskId, updated, new Date().toISOString());

    return {
      proposals,
      applied: proposals.filter((p) => p.proposed !== null).length,
    };
  };
  return apply ? acc.transaction(migrate) : migrate();
}

/** One text criterion holding a typed gate's JSON, found by {@link reqConvertGateText}. */
export interface GateTextConversion {
  /** Zero-based index in the task's acceptance array. */
  index: number;
  /** The stored text criterion. */
  original: string;
  /** The validated gate it converts to; null when it cannot be converted. */
  gate: AcceptanceGate | null;
  /** Why the criterion cannot be converted; null when it can. */
  problem: string | null;
}

/** Result of {@link reqConvertGateText}. */
export interface GateTextConversionResult {
  /** The task inspected. */
  taskId: string;
  /** Every gate-JSON text criterion on the task. */
  conversions: GateTextConversion[];
  /** Criteria converted to typed gates (0 without `apply`). */
  applied: number;
}

/**
 * Convert text criteria stored as a typed gate's JSON into the typed gate
 * (T14635).
 *
 * @remarks
 * Before T12292, `cleo add --acceptance '<gate-json>'` stored the gate as prose,
 * which carries no gate meaning; writes now refuse that input, so `cleo
 * decompose` refuses such a task. This parses each such criterion through the
 * same checks as `cleo req add` (schema, command shape, countable `minCount`,
 * a REQ-ID unique on the task) and, with `apply`, replaces it in place: the
 * criterion keeps its position, ordinal and uid, and the old text is kept in
 * the AC history (reason `convert`). Criteria that fail a check are reported
 * with the problem and left as they are, and so is a row with evidence
 * bindings but no uid, whose bindings the conversion could not carry.
 *
 * The rewrite is an acceptance change: in a locked pipeline stage it needs
 * `reason`, exactly as `cleo update --acceptance` does, and it is audited in
 * `.cleo/audit/ac-changes.jsonl`. Terminal tasks are refused. The task audit
 * row carries a receipt per criterion (old text, new gate) for reversal.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param taskId - Task to inspect.
 * @param apply - When true, writes the conversions in one transaction.
 * @param options - `reason` for a locked stage; `accessor` for tests.
 * @returns Every gate-JSON text criterion and how many were converted.
 * @throws CleoError E_NOT_FOUND for an unknown task; E_VALIDATION for a
 *   terminal task on apply or when the AC rows do not project the acceptance
 *   array; AC_LOCKED in a locked stage without `reason` (nothing is written).
 * @example
 * ```typescript
 * const preview = await reqConvertGateText(root, 'T42', false);
 * if (preview.conversions.every((c) => c.gate)) await reqConvertGateText(root, 'T42', true);
 * ```
 * @task T14635
 */
export async function reqConvertGateText(
  projectRoot: string,
  taskId: string,
  apply: boolean,
  options: { reason?: string; accessor?: DataAccessor } = {},
): Promise<GateTextConversionResult> {
  const acc = options.accessor ?? (await getTaskAccessor(projectRoot));
  const convert = async (tx?: TransactionAccessor): Promise<GateTextConversionResult> => {
    const task = await loadTask(acc, taskId);
    const acceptance = (task.acceptance ?? []) as AcceptanceItem[];
    const rows = [...(await (tx ?? acc).getAcRows(taskId))].sort((a, b) => a.ordinal - b.ordinal);
    const usedRequirements = new Set(
      acceptance.flatMap((item) => (typeof item === 'object' && item.req ? [item.req] : [])),
    );
    const conversions: GateTextConversion[] = [];
    for (const [index, item] of acceptance.entries()) {
      if (typeof item !== 'string' || !isTypedGateJson(item.trim())) continue;
      const refuse = (problem: string): void => {
        conversions.push({ index, original: item, gate: null, problem });
      };
      try {
        const gate = parseGateJson(item.trim());
        refuseArgsInCmd(gate, projectRoot);
        refuseUncountableMinCount(gate);
        if (gate.req && usedRequirements.has(gate.req)) {
          refuse(`REQ-ID "${gate.req}" already exists on task ${taskId}`);
          continue;
        }
        const row = rows[index];
        if (row && !row.uid && (await (tx ?? acc).getAcBindings([row.id])).length > 0) {
          refuse(
            `AC${row.ordinal} has evidence bindings but no uid, so converting it would drop them`,
          );
          continue;
        }
        if (gate.req) usedRequirements.add(gate.req);
        conversions.push({ index, original: item, gate, problem: null });
      } catch (err) {
        if (!(err instanceof CleoError)) throw err;
        refuse(err.message);
      }
    }
    const convertible = new Map(
      conversions.flatMap((c) =>
        c.gate ? [[c.index, { original: c.original, gate: c.gate }]] : [],
      ),
    );
    if (!tx || convertible.size === 0) return { taskId, conversions, applied: 0 };

    if (TERMINAL_TASK_STATUSES.has(task.status))
      // @sync-invariant none:input-shape a terminal task's acceptance is never rewritten; nothing is written
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `${taskId} is ${task.status}; its acceptance is not rewritten`,
        { fix: `cleo show ${taskId} --full  # a terminal task keeps the criteria it closed with` },
      );
    const updated = acceptance.map((item, i) => convertible.get(i)?.gate ?? item);
    // Same guard as `cleo update --acceptance`: a locked stage needs a reason.
    const authorization = enforceAcceptanceImmutability({
      task,
      newAcceptance: updated,
      reason: options.reason,
      projectRoot,
    });
    const now = new Date().toISOString();
    await tx.updateTaskFields(taskId, { acceptanceJson: JSON.stringify(updated), updatedAt: now });
    await applyAcPlan(tx, taskId, convertGateTextRowsPlan(taskId, rows, convertible));
    await tx.appendLog({
      timestamp: now,
      action: 'req_gate_text_converted',
      taskId,
      actor: resolveAuditActor(),
      details: {
        receipts: [...convertible].map(([index, { original, gate }]) => ({
          taskId,
          criterion: `AC${rows[index]?.ordinal ?? index + 1}`,
          acId: rows[index]?.id ?? null,
          oldText: original,
          newGate: gate,
        })),
        ...(options.reason?.trim() ? { reason: options.reason.trim() } : {}),
        ...(authorization ? { acceptanceOverride: { ...authorization, status: 'committed' } } : {}),
      },
      before: { acceptance },
      after: { acceptance: updated },
    });
    return { taskId, conversions, applied: convertible.size };
  };
  return apply ? acc.transaction(convert) : convert();
}

/**
 * Validate a raw JSON string against the `acceptanceGateSchema` Zod schema.
 *
 * Returns the parsed `AcceptanceGate` on success or throws a `CleoError`
 * with exit code `E_VALIDATION` on failure.
 *
 * @remarks
 * Uses the same schema boundary as direct SDK writes and rejects unsupported
 * fields, including nested fields that the schema would otherwise strip.
 *
 * @returns The validated gate without executing its command.
 * @example
 * ```typescript
 * const raw = '{"kind":"manual","description":"Review","prompt":"Approve?"}';
 * const gate = parseGateJson(raw);
 * ```
 * @param raw - Raw JSON string from `--gate` CLI flag
 *
 * @throws CleoError E_VALIDATION when JSON is malformed or schema invalid
 *
 * @task T782
 */
export function parseGateJson(raw: string): AcceptanceGate {
  let parsed: AcceptanceGate;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CleoError(ExitCode.VALIDATION_ERROR, `--gate value is not valid JSON: ${raw}`, {
      fix: 'Wrap the gate JSON in single quotes, e.g. --gate \'{"kind":"test","command":"pnpm test","expect":"pass","description":"Tests pass"}\'',
    });
  }

  return validateGate(parsed);
}

// Existing AC-shaped names remain usable, but new names must not hide AC selectors.
function refuseOrdinalName(name: string): void {
  if (/^AC\d+$/i.test(name.trim())) {
    // @sync-invariant none:input-shape reserved names are refused before any write
    throw new CleoError(ExitCode.VALIDATION_ERROR, `REQ-ID "${name}" is reserved for AC numbers`, {
      fix: 'Choose a distinct REQ-ID such as "HOOK-01"',
    });
  }
}

/**
 * Refuse a written command gate whose `cmd` carries its arguments (T14155).
 * Only writes call this: parsing and running a stored gate never refuse here.
 */
function refuseArgsInCmd(gate: AcceptanceGate, projectRoot: string): void {
  const problem = commandGateCmdProblem(gate, projectRoot);
  if (problem === null) return;
  // @sync-invariant none:input-shape a command gate whose cmd carries arguments is refused before any write
  throw new CleoError(ExitCode.VALIDATION_ERROR, problem, {
    fix: 'Put the executable alone in "cmd" and each argument in "args", e.g. {"kind":"command","cmd":"node","args":["-e","0"]}',
  });
}

/**
 * Refuse a written `minCount` test gate whose command prints no report
 * `cleo verify --run` can count (T14526), naming the corrected gate. Only writes
 * call this; the gate is never changed on the caller's behalf.
 */
function refuseUncountableMinCount(gate: AcceptanceGate): void {
  const found = minCountReporterProblem(gate);
  if (found === null) return;
  // @sync-invariant none:input-shape a minCount test gate with no countable reporter is refused before any write
  throw new CleoError(ExitCode.VALIDATION_ERROR, found.problem, {
    fix: `Use the gate with the reporter flag added: ${joinCommandLine(['--gate', JSON.stringify(found.correctedGate)])}`,
  });
}

/** Validate the canonical schema without silently dropping unsupported gate fields. */
function validateGate(gate: AcceptanceGate): AcceptanceGate {
  const result = acceptanceGateSchema.safeParse(gate);
  if (!result.success) {
    const issues = result.error.issues.map((e) => `${e.path.join('.')}: ${e.message}`).join('; ');
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Gate JSON failed schema validation: ${issues}`,
      {
        fix: 'Check AcceptanceGate schema: kind, description, and kind-specific required fields',
      },
    );
  }

  if (!isDeepStrictEqual(gate, result.data)) {
    throw new CleoError(ExitCode.VALIDATION_ERROR, 'Gate includes unsupported fields', {
      fix: 'Use only fields supported by the canonical AcceptanceGate schema; unsupported nested fields are also rejected.',
    });
  }
  return result.data;
}
