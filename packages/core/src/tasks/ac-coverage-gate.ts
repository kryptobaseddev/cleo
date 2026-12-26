/**
 * AC-coverage gate — the load-bearing IVTR-closure piece.
 *
 * Runs inside `cleo complete <tid>` BEFORE the status flip and refuses to
 * mark a task done when any acceptance criterion has zero
 * `evidence_ac_bindings` rows pointing at it. Closes the rubber-stamp
 * loophole that let workers complete tasks whose ACs were never tied to
 * evidence.
 *
 * # Binding semantics
 *
 * An AC is "covered" when at least one of the following kinds of binding
 * row exists for its `ac_id`:
 *   - `direct`    — Worker's own evidence atom emitted by the owning task
 *   - `satisfies` — Cross-task atom via ADR-079-r2 `satisfies:<task>#<ac>`
 *   - `coverage`  — Validator-computed transitive coverage marker
 *
 * All three counts contribute equally. Per ADR-079-r4 §3.
 *
 * # Override paths
 *
 * The gate is hard: programmatic evidence is the canonical satisfaction
 * path. Two audited override paths exist for legitimate exceptions:
 *   1. `--waive-ac "<csv>" --waive-reason "<text>"` — per-AC waiver
 *      logged to `.cleo/audit/ac-waiver.jsonl`. Waivers are scoped to a
 *      single `cleo complete` call; the unsatisfied AC list is
 *      recomputed AFTER applying the waiver set so partially-waived
 *      tasks fail when any AC is left unaddressed.
 *   2. `CLEO_OWNER_OVERRIDE=1` (+ `CLEO_OWNER_OVERRIDE_REASON=<text>`)
 *      — full bypass logged to `.cleo/audit/force-bypass.jsonl` per
 *      existing convention (ADR-051 §6.2).
 *
 * # Tasks with zero ACs
 *
 * The gate is a no-op for tasks that declare zero acceptance criteria
 * — nothing to satisfy means nothing to enforce. Operators that want
 * "every task must have ACs" should turn on the existing
 * `enforcement.acceptance.mode='block'` config knob, which fires
 * earlier in the pipeline.
 *
 * # Transactional safety
 *
 * The coverage check is run as a pre-condition inside the caller's
 * transaction context, BEFORE any state mutation. The DB read uses the
 * same accessor handle as the subsequent writes so SQLite snapshot
 * isolation pins the AC + binding rows for the duration of the
 * completion call.
 *
 * @task T10509
 * @saga T10377 (SG-IVTR-AC-BINDING)
 * @epic T10381 (E-AC-MIGRATION)
 * @adr ADR-079-r4
 */

import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
// AcBindingRow is the shape returned by accessor.getAcBindings — kept as a
// type-only import for forward use by callers that build helpers on top of
// `computeAcCoverage`. The current implementation only needs the `acId` field
// (cardinality, not type), so the import is consumed transitively via the
// accessor signature rather than locally. Importing it here pins the public
// contract surface so a downstream re-export stays type-safe.
import type { AcBindingRow as _AcBindingRow, AcRow, DataAccessor } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { isSettledChild } from '@cleocode/contracts/status-registry.js';
import { CleoError } from '../errors.js';
import { assertLiveProjectRoot } from '../paths.js';

/**
 * Re-export so consumers of this module can pull the binding row shape
 * without depending directly on `@cleocode/contracts`. Keeps the dispatch
 * boundary thin per the SG-ARCH-SOLID contracts-fan-out invariant.
 */
export type AcBindingRow = _AcBindingRow;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Per-AC envelope returned on the `unsatisfied` array when the gate
 * rejects completion. Powers the CLI message + JSON details payload.
 */
export interface UnsatisfiedAc {
  /** UUIDv4 of the acceptance-criterion row. */
  acId: string;
  /** Display alias — `AC<ordinal>`. */
  alias: string;
  /** Verbatim AC text from `task_acceptance_criteria.text`. */
  text: string;
  /** For a "Complete child" projection: the child that is not done yet (T14073). */
  childTaskId?: string;
}

/**
 * Outcome of the AC-coverage check.
 *
 * `ok=true` when every AC has at least one binding (or when the task
 * declared zero ACs). `ok=false` carries the offenders so the caller
 * can shape the structured error.
 */
export type AcCoverageResult =
  | { ok: true }
  | {
      ok: false;
      unsatisfied: UnsatisfiedAc[];
    };

/**
 * Result of resolving caller-supplied `--waive-ac` tokens against the
 * task's actual AC rows. Powers the audit-log payload and the post-
 * waiver coverage recompute.
 */
export interface ResolvedWaivers {
  /** AC UUIDs that the operator explicitly waived. */
  acIds: string[];
  /** Display aliases of the waived ACs (`AC<ordinal>`). */
  aliases: string[];
  /** Verbatim AC texts captured at audit time for forensic traceability. */
  texts: string[];
  /** Tokens that did NOT resolve to any AC on the task. */
  unresolved: string[];
}

// ---------------------------------------------------------------------------
// Coverage check
// ---------------------------------------------------------------------------

/**
 * The child task a parent-owned `child_task` projection row ("Complete child
 * T123: …") stands for, or null for any other criterion: the row's
 * `targetTaskId`, else its `child:<id>` source key, else the id in its text.
 *
 * @param row - An AC row of the parent.
 * @returns The child task id, or null.
 * @task T14073
 */
export function childProjectionTarget(row: AcRow): string | null {
  if (row.targetTaskId !== null && row.targetTaskId.length > 0) return row.targetTaskId;
  if (row.sourceKey.startsWith('child:')) return row.sourceKey.slice('child:'.length);
  const match = /^Complete child ([^:]+): /.exec(row.text);
  return match?.[1] ?? null;
}

/**
 * The AC rows that no evidence covers: the one coverage rule, shared by the
 * completion gate and `cleo doctor --coherence` (T12883). A row is covered by
 * a binding (any kind, ADR-079-r4 §3) that is neither stale (T12341) nor the
 * retired `auto-coverage-verification-passed` shortcut (T12254), or — for a
 * "Complete child" projection — by its child being done (T14073).
 *
 * @param rows - The task's AC rows.
 * @param bindings - Bindings for (at least) those rows.
 * @param doneChildren - Ids of done direct children of the task.
 * @returns The uncovered rows, in input order.
 * @task T12883
 */
export function uncoveredAcRows(
  rows: readonly AcRow[],
  bindings: readonly AcBindingRow[],
  doneChildren: ReadonlySet<string>,
): AcRow[] {
  const covered = new Set<string>();
  for (const b of bindings) {
    if (b.evidenceAtomId === 'auto-coverage-verification-passed' || b.stale) continue;
    covered.add(b.acId);
  }
  return rows.filter((r) => {
    if (covered.has(r.id)) return false;
    const child = childProjectionTarget(r);
    return child === null || !doneChildren.has(child);
  });
}

/**
 * Compute coverage for a task. Returns `{ok:true}` when every AC has
 * at least one binding OR the task declared zero ACs; otherwise
 * `{ok:false}` with the offending AC rows.
 *
 * A parent's `child_task` projection ("Complete child T123: …") is covered by
 * the child itself once that direct child is `done` (T14073): it is the child
 * rollup an epic completes through, so it needs no evidence row of its own.
 * A settled child covers it (`isSettledChild`), except that a `cancelled`
 * child covers it only under the audited `--waive-cancelled-children` waiver
 * `cleo complete` and `cleo done` share (`cancelled-child-waiver.ts`, T14266),
 * or when it was cancelled as superseded or duplicate and its replacement is
 * done (T14267, D11229).
 *
 * @param taskId - The task being completed.
 * @param accessor - DataAccessor used for the AC, binding and child reads.
 * @param options - `coverCancelledChildren` when a cancelled-child waiver was given.
 * @returns Coverage outcome.
 */
export async function computeAcCoverage(
  taskId: string,
  accessor: Pick<DataAccessor, 'getAcRows' | 'getAcBindings' | 'getChildren' | 'loadSingleTask'>,
  options: { coverCancelledChildren?: boolean } = {},
): Promise<AcCoverageResult> {
  const acRows = await accessor.getAcRows(taskId);
  if (acRows.length === 0) {
    // No ACs → nothing to cover. Operators that want "every task must
    // have ACs" should set `enforcement.acceptance.mode='block'`.
    return { ok: true };
  }

  const bindings = await accessor.getAcBindings(acRows.map((r) => r.id));
  // T14073: done direct children are read only when a projection row needs them.
  const needsChildren = uncoveredAcRows(acRows, bindings, new Set()).some(
    (r) => childProjectionTarget(r) !== null,
  );
  let coveringChildren = new Set<string>();
  if (needsChildren) {
    const children = await accessor.getChildren(taskId);
    // T14267 (D11229): a superseded or duplicate child whose replacement is done.
    const { replacedCancelledChildIds } = await import('./cancelled-child-waiver.js');
    const replaced = await replacedCancelledChildIds(children, (id) => accessor.loadSingleTask(id));
    coveringChildren = new Set(
      children
        // T14266: a settled child covers its projection; a cancelled one only
        // under a waiver or, T14267, when a done replacement delivered it.
        .filter(
          (c) =>
            isSettledChild(c.status) &&
            (c.status !== 'cancelled' ||
              options.coverCancelledChildren === true ||
              replaced.has(c.id)),
        )
        .map((c) => c.id),
    );
  }

  const unsatisfied = uncoveredAcRows(acRows, bindings, coveringChildren).map<UnsatisfiedAc>(
    (r) => {
      const childTaskId = childProjectionTarget(r);
      return {
        acId: r.id,
        alias: `AC${r.ordinal}`,
        text: r.text,
        ...(childTaskId !== null ? { childTaskId } : {}),
      };
    },
  );

  if (unsatisfied.length === 0) return { ok: true };
  return { ok: false, unsatisfied };
}

// ---------------------------------------------------------------------------
// Waiver resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the comma-separated `--waive-ac` token list against the
 * task's AC rows. Tokens may be:
 *   - A canonical UUIDv4 (`task_acceptance_criteria.id`)
 *   - A display alias (`AC<ordinal>`)
 *
 * Tokens that resolve to neither are surfaced on `unresolved` so the
 * caller can warn — they are NOT silently dropped, but they also do
 * not fail the gate by themselves. The caller decides.
 *
 * @param waiveCsv - Comma-separated token list (may be empty / undefined).
 * @param acRows - The task's AC rows (from `accessor.getAcRows`).
 * @returns Resolved waiver descriptor.
 */
export function resolveWaivers(
  waiveCsv: string | undefined,
  acRows: readonly AcRow[],
): ResolvedWaivers {
  if (waiveCsv === undefined || waiveCsv.trim().length === 0) {
    return { acIds: [], aliases: [], texts: [], unresolved: [] };
  }

  const tokens = waiveCsv
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  const byUuid = new Map<string, AcRow>();
  const byAlias = new Map<string, AcRow>();
  for (const row of acRows) {
    byUuid.set(row.id.toLowerCase(), row);
    byAlias.set(`AC${row.ordinal}`.toLowerCase(), row);
  }

  const acIds: string[] = [];
  const aliases: string[] = [];
  const texts: string[] = [];
  const unresolved: string[] = [];
  const seen = new Set<string>();

  for (const token of tokens) {
    const key = token.toLowerCase();
    const row = byUuid.get(key) ?? byAlias.get(key);
    if (row === undefined) {
      unresolved.push(token);
      continue;
    }
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    acIds.push(row.id);
    aliases.push(`AC${row.ordinal}`);
    texts.push(row.text);
  }

  return { acIds, aliases, texts, unresolved };
}

/**
 * Subtract a waiver set from an unsatisfied list. Returns the residual
 * unsatisfied ACs. When the residual is empty, the gate passes; when
 * non-empty the caller surfaces `E_AC_COVERAGE_INCOMPLETE` with the
 * residual.
 *
 * @param unsatisfied - From {@link computeAcCoverage}.
 * @param waivedAcIds - Set of canonical AC UUIDs the operator waived.
 * @returns Residual unsatisfied list (ACs not covered AND not waived).
 */
export function applyWaivers(
  unsatisfied: readonly UnsatisfiedAc[],
  waivedAcIds: ReadonlySet<string>,
): UnsatisfiedAc[] {
  if (waivedAcIds.size === 0) return [...unsatisfied];
  return unsatisfied.filter((u) => !waivedAcIds.has(u.acId));
}

// ---------------------------------------------------------------------------
// Audit-log writers
// ---------------------------------------------------------------------------

/**
 * One row in `.cleo/audit/ac-waiver.jsonl` — appended whenever a caller
 * supplies `--waive-ac` with a reason. The schema is intentionally flat
 * for grep-friendly post-mortem analysis.
 */
export interface AcWaiverAuditEntry {
  /** ISO-8601 timestamp the waiver was recorded. */
  timestamp: string;
  /** Task that was completed under the waiver. */
  taskId: string;
  /** AC UUIDs that were waived (subset of the task's AC set). */
  waivedAcs: string[];
  /** Display aliases (`AC<n>`) — duplicates `waivedAcs` semantically but is grep-friendly. */
  waivedAliases: string[];
  /** Operator-supplied justification text. Mandatory. */
  reason: string;
  /** Agent / user identity that performed the completion. */
  actor: string;
  /** Tokens passed to `--waive-ac` that did NOT resolve to any AC. */
  unresolvedTokens: string[];
  /** Who approved the waiver (`--approved-by`, T14812), when given. */
  approvedBy?: string;
  /** The closure waiver (`W-…`) that stood in for per-criterion evidence (T14812). */
  closureWaiverId?: string;
}

/**
 * Append a single waiver entry to `.cleo/audit/ac-waiver.jsonl`. Creates
 * the audit directory on first use. Errors propagate — failure to write
 * the audit row MUST block the completion since the audit trail is the
 * forensic guarantee that backs the override.
 *
 * @param entry - Pre-built audit entry.
 * @param projectRoot - Absolute path to the project root.
 */
export async function appendAcWaiverAudit(
  entry: AcWaiverAuditEntry,
  projectRoot: string,
): Promise<void> {
  const auditDir = join(assertLiveProjectRoot(projectRoot), '.cleo', 'audit');
  await mkdir(auditDir, { recursive: true });
  const filePath = join(auditDir, 'ac-waiver.jsonl');
  const line = `${JSON.stringify(entry)}\n`;
  await appendFile(filePath, line, { encoding: 'utf8' });
}

/**
 * One row in `.cleo/audit/force-bypass.jsonl` written when an operator
 * sets `CLEO_OWNER_OVERRIDE=1` to bypass the AC-coverage gate entirely.
 * Mirrors the existing `ForceBypassRecord` shape from `gate-audit.ts`
 * (T832) so the same downstream tools can read both. The `kind` field
 * discriminates AC-coverage entries from the existing evidence-gate
 * entries.
 */
export interface AcCoverageForceBypassEntry {
  /** Discriminator — `'ac-coverage'` for this gate. */
  kind: 'ac-coverage';
  /** ISO-8601 timestamp of the bypass. */
  timestamp: string;
  /** Task that was completed under the override. */
  taskId: string;
  /** Operator-supplied justification (from `CLEO_OWNER_OVERRIDE_REASON`). */
  reason: string;
  /** Agent / user identity that performed the completion. */
  actor: string;
  /** Unsatisfied ACs that were skipped by the bypass — captured for post-mortem. */
  unsatisfied: UnsatisfiedAc[];
}

/**
 * Append an AC-coverage force-bypass entry to `.cleo/audit/force-bypass.jsonl`.
 * Re-uses the canonical force-bypass log per ADR-051 §6.2; the `kind`
 * discriminator on the entry distinguishes AC-coverage bypasses from
 * existing evidence-gate bypasses.
 *
 * Errors propagate — like {@link appendAcWaiverAudit} the audit trail
 * is load-bearing.
 *
 * @param entry - Pre-built audit entry.
 * @param projectRoot - Absolute path to the project root.
 */
export async function appendAcCoverageForceBypass(
  entry: AcCoverageForceBypassEntry,
  projectRoot: string,
): Promise<void> {
  const auditDir = join(assertLiveProjectRoot(projectRoot), '.cleo', 'audit');
  await mkdir(auditDir, { recursive: true });
  const filePath = join(auditDir, 'force-bypass.jsonl');
  const line = `${JSON.stringify(entry)}\n`;
  await appendFile(filePath, line, { encoding: 'utf8' });
}

// ---------------------------------------------------------------------------
// Owner-override env helpers
// ---------------------------------------------------------------------------

/**
 * Inspect the runtime env for the canonical `CLEO_OWNER_OVERRIDE=1`
 * + `CLEO_OWNER_OVERRIDE_REASON=<text>` pair. Returns the reason when
 * BOTH are present; returns `null` when override is off or the reason
 * is missing/blank.
 *
 * Centralised here so the gate, the audit writer, and the dispatch
 * layer agree on the exact semantics. Mirrors the convention used by
 * `gate-audit.ts`.
 */
export function readOwnerOverride(env: NodeJS.ProcessEnv = process.env): string | null {
  const flag = env['CLEO_OWNER_OVERRIDE'];
  if (flag !== '1' && flag !== 'true') return null;
  const reason = env['CLEO_OWNER_OVERRIDE_REASON'];
  if (typeof reason !== 'string') return null;
  const trimmed = reason.trim();
  if (trimmed.length === 0) return null;
  return trimmed;
}

/**
 * Refuse a write that would make `taskId` done while any of its acceptance
 * criteria has no evidence (T12883 R2). `cleo complete` enforces the same
 * coverage with its waiver and owner-override paths; this is the plain guard
 * for every other writer that sets `done` (bulk move, unarchive, saga
 * auto-close). A done child covers its parent's "Complete child" row (T14073).
 *
 * @param taskId - The task about to become done.
 * @param accessor - Reads for the AC rows, bindings and children.
 * @throws {CleoError} {@link ExitCode.AC_COVERAGE_INCOMPLETE} naming the uncovered criteria.
 * @task T12883
 */
export async function assertAcCoveredForDone(
  taskId: string,
  accessor: Pick<DataAccessor, 'getAcRows' | 'getAcBindings' | 'getChildren' | 'loadSingleTask'>,
): Promise<void> {
  const coverage = await computeAcCoverage(taskId, accessor);
  if (coverage.ok) return;
  const list = coverage.unsatisfied.map((u) => u.alias).join(', ');
  // @sync-invariant task.done.evidence
  throw new CleoError(
    ExitCode.AC_COVERAGE_INCOMPLETE,
    `${taskId} cannot become done: ${coverage.unsatisfied.length} acceptance criterion/criteria have no evidence (${list}).`,
    {
      fix: `Record evidence with cleo verify ${taskId} …, then complete it with cleo complete ${taskId}.`,
      details: {
        field: 'acceptance',
        codeName: 'E_AC_COVERAGE_INCOMPLETE',
        unsatisfied: coverage.unsatisfied,
      },
    },
  );
}
