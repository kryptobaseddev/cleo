/**
 * Saga hierarchy audit primitive for `cleo doctor`.
 *
 * Walks every Saga (`type='epic'` + `label='saga'`) and surfaces violations
 * of the ADR-073 §1.2 invariant ladder:
 *
 *   - **I5** — saga `parentId` MUST be NULL.
 *   - **I7** — saga members MUST NOT themselves carry `label='saga'`
 *     (no nested sagas).
 *   - **depth** — saga → member → member-children depth ladder MUST
 *     stay ≤ 3 hops (saga is hop 0, member-Epic is hop 1, the Epic's
 *     direct task children are hop 2, subtasks are hop 3 — anything
 *     deeper is structurally invalid for the saga hierarchy).
 *
 * Plus one soft-drift detector:
 *
 *   - **auto-close-drift** — every member is `status='done'` but the
 *     saga still says `pending` or `active`. ADR-073 §1.3 says a saga
 *     auto-completes when all members do; T10116 implements that closure
 *     hook at the rollup layer, so this branch becomes a regression
 *     detector once T10116 ships.
 *
 * Each violation is actionable — the result carries the offending IDs and
 * the canonical `cleo` command an operator should run to repair it. The
 * doctor CLI converts these into one-line summary rows; the LAFS envelope
 * carries the full structured `SagaAuditResult` payload.
 *
 * One read-only query loads the task tree, so the audit sees every saga and
 * costs milliseconds; `cleo doctor` bases its exit code on it (T16481).
 *
 * @task T10119
 * @saga T10113 — SG-SAGA-FIRST-CLASS
 * @epic T10209 — E-SAGA-ENFORCEMENT
 * @see ADR-073-above-epic-naming.md §1.2
 */

import { existsSync } from 'node:fs';
import type { SagaAuditEntry, SagaAuditResult, SagaAuditViolation } from '@cleocode/contracts';
import { resolveDualScopeDbPath } from '../store/dual-scope-db.js';
import { openCleoDbSnapshot } from '../store/open-cleo-db.js';

/**
 * Maximum saga-hierarchy depth permitted by ADR-073 §1.2 (I5/I7 depth
 * ladder).
 *
 * The hop count is counted FROM the saga row:
 *   - hop 0: the saga itself.
 *   - hop 1: a member Epic linked via `task_relations.type='groups'`.
 *   - hop 2: a direct child of the member Epic (task or subtask).
 *   - hop 3: a grandchild of the member Epic (subtask of subtask is
 *            already over-budget).
 *
 * Anything that lives strictly deeper than the member Epic's direct
 * children violates the depth ladder — sagas are not meant to host
 * deeply-nested trees beneath each member.
 */
const SAGA_HIERARCHY_MAX_DEPTH = 3;

/** What the audit reads of a task. */
interface TaskRow {
  id: string;
  title: string;
  type: string | null;
  status: string;
  parentId: string | null;
}

/**
 * Every task that is not archived, in list order. Read-only: a missing store is
 * not created and has none.
 */
function readTaskTree(projectRoot: string): TaskRow[] {
  const dbPath = resolveDualScopeDbPath('project', projectRoot);
  if (!existsSync(dbPath)) return [];
  const snap = openCleoDbSnapshot(dbPath, { readOnly: true });
  try {
    return snap.db
      .prepare(
        `SELECT id, title, type, status, parent_id FROM tasks_tasks
          WHERE status != 'archived' ORDER BY position, created_at, id`,
      )
      .all()
      .map((row) => ({
        id: String(row['id']),
        title: String(row['title'] ?? ''),
        type: row['type'] === null ? null : String(row['type']),
        status: String(row['status']),
        parentId: row['parent_id'] === null ? null : String(row['parent_id']),
      }));
  } finally {
    snap.close();
  }
}

/**
 * Walk a saga member's sub-tree and return the maximum hop count
 * encountered relative to the saga root.
 *
 * Bounded by `maxDepth + 1`, which also ends a cyclic parent chain.
 *
 * @param childrenOf - The children of a task.
 * @param rootMember - The saga member Epic (hop 1 from the saga).
 * @param maxDepth - The hop-budget; iteration stops one level beyond.
 * @returns The deepest hop count reached. Returns `1` for a leaf member,
 *          `maxDepth + 1` if the tree exceeds the budget.
 */
function measureMemberSubtreeDepth(
  childrenOf: (id: string) => readonly TaskRow[],
  rootMember: TaskRow,
  maxDepth: number,
): number {
  let frontier: readonly TaskRow[] = [rootMember];
  let depth = 1; // hop 1: the member Epic itself.
  while (depth <= maxDepth) {
    frontier = frontier.flatMap((task) => childrenOf(task.id));
    if (frontier.length === 0) return depth;
    depth += 1;
  }
  return depth;
}

/**
 * Audit every Saga in the project's task store for ADR-073 §1.2
 * invariant violations and auto-close drift.
 *
 * Read-only — performs zero writes. Safe to invoke from `cleo doctor`
 * without any `--fix`-style flag.
 *
 * @param projectRoot - Absolute path to the project root.
 * @returns Aggregated result. `count` is the I-invariant + depth
 *          violation total (drives non-zero exit). `driftCount` is the
 *          soft auto-close-drift warning total (does NOT drive exit on
 *          its own).
 *
 * @example
 * ```typescript
 * const audit = await auditSagaHierarchy(projectRoot);
 * for (const v of audit.sagas.flatMap((s) => s.violations)) {
 *   console.log(v.message); // includes offending IDs + repair command
 * }
 * if (audit.count > 0) process.exitCode = 2;
 * ```
 */
export async function auditSagaHierarchy(projectRoot: string): Promise<SagaAuditResult> {
  const children = new Map<string, TaskRow[]>();
  const sagaRows: TaskRow[] = [];
  for (const task of readTaskTree(projectRoot)) {
    if (task.type === 'saga') sagaRows.push(task);
    if (!task.parentId) continue;
    const siblings = children.get(task.parentId);
    if (siblings) siblings.push(task);
    else children.set(task.parentId, [task]);
  }
  const childrenOf = (id: string): readonly TaskRow[] => children.get(id) ?? [];

  let totalInvariantViolations = 0;
  let totalDrift = 0;
  const sagas: SagaAuditEntry[] = [];

  for (const sagaRow of sagaRows) {
    const violations: SagaAuditViolation[] = [];

    // --- I5 check (sagaRow.parentId IS NULL) ---
    // T10638 (E10.W5): sagas are identified by type='saga'. The I5 invariant —
    // `parentId MUST be NULL` (ADR-073 §1.2) — reduces to a direct field check.
    if (sagaRow.parentId) {
      violations.push({
        kind: 'I5',
        sagaId: sagaRow.id,
        offendingId: sagaRow.id,
        message:
          `Saga ${sagaRow.id} violates I5: parentId=${sagaRow.parentId}` +
          ` — run \`cleo saga repair ${sagaRow.id}\``,
        repairCommand: `cleo saga repair ${sagaRow.id}`,
      });
    }

    // --- Members via parent_id containment (T10638) ---
    const members = childrenOf(sagaRow.id);
    let doneCount = 0;

    for (const member of members) {
      if (member.status === 'done') doneCount += 1;

      // --- I7 check (member must NOT be type='saga') ---
      if (member.type === 'saga') {
        violations.push({
          kind: 'I7',
          sagaId: sagaRow.id,
          offendingId: member.id,
          message:
            `Saga ${sagaRow.id} violates I7: member ${member.id} has type=saga` +
            ` — run \`cleo saga detach ${sagaRow.id} ${member.id}\``,
          repairCommand: `cleo saga detach ${sagaRow.id} ${member.id}`,
        });
      }

      // --- depth check (member sub-tree must stay ≤ MAX hops) ---
      const observedDepth = measureMemberSubtreeDepth(childrenOf, member, SAGA_HIERARCHY_MAX_DEPTH);
      if (observedDepth > SAGA_HIERARCHY_MAX_DEPTH) {
        violations.push({
          kind: 'depth',
          sagaId: sagaRow.id,
          offendingId: member.id,
          message:
            `Saga ${sagaRow.id} violates depth ladder: member ${member.id} sub-tree exceeds ` +
            `${SAGA_HIERARCHY_MAX_DEPTH} hops — flatten via \`cleo show ${member.id}\` then ` +
            `reorganize`,
          repairCommand: `cleo show ${member.id}`,
        });
      }
    }

    // --- auto-close-drift (soft warning, does NOT count as invariant break) ---
    const totalMembers = members.length;
    const sagaStatus = sagaRow.status;
    if (totalMembers > 0 && doneCount === totalMembers && sagaStatus !== 'done') {
      violations.push({
        kind: 'auto-close-drift',
        sagaId: sagaRow.id,
        offendingId: sagaRow.id,
        message:
          `Saga ${sagaRow.id} auto-close drift: ${doneCount}/${totalMembers} members done` +
          ` but status=${sagaStatus} — run \`cleo saga reconcile ${sagaRow.id}\``,
        repairCommand: `cleo saga reconcile ${sagaRow.id}`,
      });
      totalDrift += 1;
    }

    // Tally only hard invariant violations toward the exit-driving total.
    for (const v of violations) {
      if (v.kind !== 'auto-close-drift') {
        totalInvariantViolations += 1;
      }
    }

    sagas.push({
      sagaId: sagaRow.id,
      title: sagaRow.title,
      status: sagaStatus,
      memberCount: totalMembers,
      doneCount,
      violations,
    });
  }

  return { sagas, count: totalInvariantViolations, driftCount: totalDrift };
}
