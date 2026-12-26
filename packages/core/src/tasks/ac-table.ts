/**
 * Helpers that compute the diff between an existing AC row set and an
 * incoming mixed acceptance list, then apply row/history mutations inside
 * a caller-owned transaction. Parent projection mutations also preserve the
 * canonical typed gates in the JSON compatibility view; literal strings
 * never gain gate semantics merely because their bytes resemble JSON.
 *
 * @adr ADR-079-r1 §2.2 — ordinal monotonicity, never reused
 * @epic T10381 E-AC-MIGRATION
 * @saga T10377 SG-IVTR-AC-BINDING
 * @task T10508
 * @decision D013
 */

import { createHash } from 'node:crypto';
import type {
  AcceptanceGate,
  AcceptanceItem,
  AcProjectionAuditFinding,
  AcProjectionAuditResult,
  AcRow,
  DataAccessor,
  Task,
  TransactionAccessor,
} from '@cleocode/contracts';
import { acceptanceGateSchema } from '@cleocode/contracts/acceptance-gate-schema.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import { childProjectionTarget } from './ac-coverage-gate.js';
import { acTextHash, buildAcRowId, canonicalizeAcText } from './ac-identity.js';

// The identity helpers live in `./ac-identity.js`, a leaf without zod: the store
// computes row identities on every open (T13126).
export { acTextHash, buildAcRowId, canonicalizeAcText };

/**
 * Coerce an {@link AcceptanceItem} into the canonical row `text` form.
 *
 * Plain strings pass through; structured {@link import('@cleocode/contracts').AcceptanceGate}
 * objects are JSON-serialised so the row preserves the structured payload
 * for future round-tripping (decision D013 § "structured-gate retention").
 *
 * @param item — AC item from the in-memory Task.acceptance array
 * @returns canonical text string for the `task_acceptance_criteria.text` column
 */
export function acItemToText(item: AcceptanceItem): string {
  if (typeof item === 'string') return item.trim();
  // Structured gate — preserve full shape as canonical JSON. Readers may
  // JSON-parse when they detect a leading `{`.
  return stableStringify(item as unknown as CanonicalJson);
}

/**
 * Compute the row payload for a fresh task with no pre-existing AC rows.
 *
 * Generates deterministic UUID-shaped AC ids from task id + source key and
 * assigns 1-based ordinals matching insertion order. Returns the empty array
 * if the input is empty/undefined.
 *
 * @param taskId — owning task ID
 * @param acceptance — pipe-split AC items in display order
 * @returns rows ready for {@link TransactionAccessor.insertAcRows}
 */
export type AcInsertRow = {
  id: string;
  taskId: string;
  ordinal: number;
  text: string;
  kind?: 'text' | 'child_task' | 'evidence_bound';
  sourceKey?: string;
  targetTaskId?: string | null;
  projection?: string;
  contentHash?: string | null;
  /** Row uid to keep (T12341); omitted → the writer mints a new one. */
  uid?: string | null;
  /** Birth fingerprint to keep with the uid (T12341): write-once, never re-derived. */
  birthFp?: string | null;
};

/**
 * The identity a re-inserted criterion keeps (T12341): its uid AND its birth
 * fingerprint. The fingerprint is write-once; dropping it on a delete-and-
 * reinsert would let the fill re-derive it from the NEW text, and every edit
 * would then sync as a uid collision.
 */
function carriedIdentity(row: Pick<AcRow, 'uid' | 'birthFp'> | undefined): {
  uid?: string;
  birthFp?: string;
} {
  if (!row?.uid) return {};
  return { uid: row.uid, ...(row.birthFp ? { birthFp: row.birthFp } : {}) };
}

type AcCriterionKind = NonNullable<AcInsertRow['kind']>;

type CanonicalJson =
  | null
  | boolean
  | number
  | string
  | CanonicalJson[]
  | { [key: string]: CanonicalJson };

/** Deterministically stringify structured AC objects by sorting object keys recursively. */
function stableStringify(value: CanonicalJson): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
    .join(',')}}`;
}

/** Default direct-text source key. Deterministic from monotonic ordinal + canonical content only. */
export function directTextSourceKey(ordinal: number, text: string): string {
  return `text:${ordinal}:${acTextHash(text).slice(0, 32)}`;
}

/** Stable source key for a T760 structured gate projected into an evidence-bound AC row. */
export function evidenceBoundSourceKey(gate: AcceptanceGate, canonicalText: string): string {
  const req = typeof gate.req === 'string' ? gate.req.trim() : '';
  if (req.length > 0) return `evidence:${req}`;
  return `evidence:${acTextHash(canonicalText).slice(0, 32)}`;
}

/** Source key for parent-owned child projections. Excludes child title/status. */
export function childProjectionSourceKey(childId: string): string {
  return `child:${childId}`;
}

function assertUniqueGeneratedRows(taskId: string, rows: readonly AcInsertRow[]): void {
  const seenSourceKeys = new Map<string, number>();
  const seenIds = new Map<string, number>();
  for (const row of rows) {
    const previousIdOrdinal = seenIds.get(row.id);
    if (previousIdOrdinal !== undefined) {
      throw new CleoError(ExitCode.VALIDATION_ERROR, 'Duplicate acceptance criterion id', {
        fix: 'Make each acceptance criterion semantically distinct; duplicate canonical AC bodies now fail before DB write.',
        details: {
          field: 'acceptance',
          taskId,
          acId: row.id,
          firstOrdinal: previousIdOrdinal,
          duplicateOrdinal: row.ordinal,
        },
      });
    }
    seenIds.set(row.id, row.ordinal);

    if (!row.sourceKey) continue;
    const previousOrdinal = seenSourceKeys.get(row.sourceKey);
    if (previousOrdinal !== undefined) {
      throw new CleoError(ExitCode.VALIDATION_ERROR, 'Duplicate acceptance criterion source_key', {
        fix: 'Make each acceptance criterion semantically distinct; duplicate canonical AC source keys now fail before DB write.',
        details: {
          field: 'acceptance',
          taskId,
          sourceKey: row.sourceKey,
          firstOrdinal: previousOrdinal,
          duplicateOrdinal: row.ordinal,
        },
      });
    }
    seenSourceKeys.set(row.sourceKey, row.ordinal);
  }
}

function criterionKindForItem(item: AcceptanceItem): AcCriterionKind {
  return typeof item === 'string' ? 'text' : 'evidence_bound';
}

function sourceKeyForItem(ordinal: number, item: AcceptanceItem, text: string): string {
  return typeof item === 'string'
    ? directTextSourceKey(ordinal, text)
    : evidenceBoundSourceKey(item, text);
}

function buildInsertRow(
  taskId: string,
  item: AcceptanceItem,
  ordinal: number,
  idOverride?: string,
): AcInsertRow {
  const text = acItemToText(item);
  const kind = criterionKindForItem(item);
  const sourceKey = sourceKeyForItem(ordinal, item, text);
  const canonicalIdentity = kind === 'text' ? text : sourceKey;

  return {
    id: idOverride ?? buildAcRowId(taskId, canonicalIdentity),
    taskId,
    ordinal,
    text,
    kind,
    sourceKey,
    targetTaskId: null,
    projection: 'legacy',
    contentHash: acTextHash(text),
  };
}

export function buildFreshAcRows(
  taskId: string,
  acceptance: readonly AcceptanceItem[] | undefined,
): AcInsertRow[] {
  if (!acceptance || acceptance.length === 0) return [];
  const rows = acceptance.map((item, idx) => {
    const ordinal = idx + 1;
    return buildInsertRow(taskId, item, ordinal);
  });
  assertUniqueGeneratedRows(taskId, rows);
  return rows;
}

/** Parent-owned AC projection text for a direct child task. */
export function buildChildProjectionAcText(childId: string, childTitle: string): string {
  return `Complete child ${childId}: ${childTitle.trim()}`;
}

/** Minimal direct child state needed to audit parent-owned child_task AC projections. */
export interface ChildProjectionAuditInput {
  readonly id: string;
  readonly title: string;
}

type ExpectedChildProjection = {
  childId: string;
  text: string;
  sourceKey: string;
  contentHash: string;
};

/** Result emitted after an idempotent child-projection rebuild attempt. */
export interface ChildProjectionRebuildResult {
  parentId: string;
  rebuilt: boolean;
  auditBefore: AcProjectionAuditResult;
  auditAfter: AcProjectionAuditResult;
}

/** Freshness fingerprint for one parent-owned child projection row. */
export function childProjectionFreshnessFingerprint(childId: string, childTitle: string): string {
  const text = buildChildProjectionAcText(childId, childTitle);
  return acTextHash(`${childProjectionSourceKey(childId)}\0${text}`);
}

function expectedChildProjection(child: ChildProjectionAuditInput): ExpectedChildProjection {
  const text = buildChildProjectionAcText(child.id, child.title);
  return {
    childId: child.id,
    text,
    sourceKey: childProjectionSourceKey(child.id),
    contentHash: childProjectionFreshnessFingerprint(child.id, child.title),
  };
}

function isChildProjectionCandidate(row: AcRow): boolean {
  return (
    row.kind === 'child_task' ||
    row.projection === 'parent-child' ||
    row.sourceKey.startsWith('child:') ||
    row.targetTaskId !== null
  );
}

function acRowToInsertRow(row: AcRow): AcInsertRow {
  return {
    id: row.id,
    taskId: row.taskId,
    ordinal: row.ordinal,
    text: row.text,
    kind: row.kind,
    sourceKey: row.sourceKey,
    targetTaskId: row.targetTaskId,
    projection: row.projection,
    contentHash: row.contentHash,
    ...carriedIdentity(row),
  };
}

function buildChildProjectionInsertRow(
  parentId: string,
  child: ChildProjectionAuditInput,
  ordinal: number,
  carried?: Pick<AcRow, 'uid' | 'birthFp'>,
): AcInsertRow {
  const sourceKey = childProjectionSourceKey(child.id);
  return {
    ...carriedIdentity(carried),
    id: buildAcRowId(parentId, sourceKey),
    taskId: parentId,
    ordinal,
    kind: 'child_task',
    sourceKey,
    targetTaskId: child.id,
    projection: 'parent-child',
    text: buildChildProjectionAcText(child.id, child.title),
    contentHash: childProjectionFreshnessFingerprint(child.id, child.title),
  };
}

/** Reconstruct the mixed view only from canonical row kind and validated gate identity. */
function acceptanceFromRows(rows: readonly AcInsertRow[]): AcceptanceItem[] {
  return rows
    .slice()
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((row) => {
      // Literal JSON-looking text remains literal. Row kind is the discriminator.
      if (row.kind !== 'evidence_bound') return row.text;
      let gate: AcceptanceGate;
      try {
        gate = acceptanceGateSchema.parse(JSON.parse(row.text));
      } catch {
        throw new CleoError(
          ExitCode.VALIDATION_ERROR,
          `Cannot project malformed typed acceptance row ${row.id}`,
        );
      }
      if (
        acItemToText(gate) !== row.text ||
        row.sourceKey !== evidenceBoundSourceKey(gate, row.text) ||
        (row.contentHash != null && row.contentHash !== acTextHash(row.text))
      )
        throw new CleoError(
          ExitCode.VALIDATION_ERROR,
          `Cannot project inconsistent typed acceptance row ${row.id}`,
        );
      return gate;
    });
}

function acFinding(finding: Omit<AcProjectionAuditFinding, 'dirty'>): AcProjectionAuditFinding {
  return { ...finding, dirty: true };
}

/**
 * Audit parent-owned `child_task` AC projections against current WorkGraph direct children.
 *
 * The result is intentionally typed for doctor/audit JSON output: missing rows,
 * extra rows, field mismatches, and stale text/fingerprint projections are all
 * surfaced as stable finding codes with a `dirty` flag.
 */
export function auditChildProjectionAcRows(
  parentId: string,
  children: readonly ChildProjectionAuditInput[],
  rows: readonly AcRow[],
): AcProjectionAuditResult {
  const expected = children
    .map(expectedChildProjection)
    .sort((a, b) => a.childId.localeCompare(b.childId));
  const expectedByChild = new Map(expected.map((projection) => [projection.childId, projection]));
  const actualRows = rows.filter(isChildProjectionCandidate);
  const actualByChild = new Map<string, AcRow[]>();

  for (const row of actualRows) {
    const childId = childProjectionTarget(row);
    if (childId === null) continue;
    const bucket = actualByChild.get(childId) ?? [];
    bucket.push(row);
    actualByChild.set(childId, bucket);
  }

  const findings: AcProjectionAuditFinding[] = [];

  for (const projection of expected) {
    const matchingRows = actualByChild.get(projection.childId) ?? [];
    const row = matchingRows[0];
    if (row === undefined) {
      findings.push(
        acFinding({
          code: 'missing_child_task_row',
          parentId,
          childId: projection.childId,
          field: 'row',
          expected: projection.sourceKey,
          actual: null,
        }),
      );
      continue;
    }

    for (const extraRow of matchingRows.slice(1)) {
      findings.push(
        acFinding({
          code: 'extra_child_task_row',
          parentId,
          childId: projection.childId,
          acId: extraRow.id,
          field: 'row',
          expected: projection.sourceKey,
          actual: extraRow.sourceKey,
        }),
      );
    }

    const comparisons: Array<{
      field: AcProjectionAuditFinding['field'];
      expected: string | null;
      actual: string | null;
    }> = [
      { field: 'kind', expected: 'child_task', actual: row.kind },
      { field: 'sourceKey', expected: projection.sourceKey, actual: row.sourceKey },
      { field: 'targetTaskId', expected: projection.childId, actual: row.targetTaskId },
      { field: 'projection', expected: 'parent-child', actual: row.projection },
      { field: 'text', expected: projection.text, actual: row.text },
    ];

    if (row.contentHash !== null) {
      comparisons.push({
        field: 'contentHash',
        expected: projection.contentHash,
        actual: row.contentHash,
      });
    }

    for (const comparison of comparisons) {
      if (comparison.expected === comparison.actual) continue;
      findings.push(
        acFinding({
          code:
            comparison.field === 'text' || comparison.field === 'contentHash'
              ? 'stale_child_task_projection'
              : 'mismatched_child_task_row',
          parentId,
          childId: projection.childId,
          acId: row.id,
          field: comparison.field,
          expected: comparison.expected,
          actual: comparison.actual,
        }),
      );
    }
  }

  for (const row of actualRows) {
    const childId = childProjectionTarget(row);
    if (childId !== null && expectedByChild.has(childId)) continue;
    findings.push(
      acFinding({
        code: 'extra_child_task_row',
        parentId,
        childId: childId ?? undefined,
        acId: row.id,
        field: 'row',
        expected: null,
        actual: row.sourceKey,
      }),
    );
  }

  const freshnessFingerprint = createHash('sha256')
    .update(expected.map((projection) => projection.contentHash).join('\n'))
    .digest('hex');
  const dirty = findings.length > 0;

  return {
    parentId,
    status: dirty ? 'dirty' : 'clean',
    dirty,
    expectedRows: expected.length,
    actualRows: actualRows.length,
    freshnessFingerprint,
    staleProjection: dirty,
    findings,
  };
}

/**
 * Plan a full parent-owned child_task projection rebuild.
 *
 * The function is idempotent: a clean audit emits a no-op plan. Dirty parents
 * get a delete/reinsert plan that preserves non-child AC rows, rewrites the
 * complete child_task set from current direct children, and records previous
 * child projection rows to history before deletion.
 */
export function planChildProjectionRebuild(
  parentId: string,
  children: readonly ChildProjectionAuditInput[],
  existing: readonly AcRow[],
): {
  plan: AcUpdatePlan;
  legacyAcceptance: AcceptanceItem[];
  auditBefore: AcProjectionAuditResult;
} {
  const auditBefore = auditChildProjectionAcRows(parentId, children, existing);
  if (!auditBefore.dirty) {
    return {
      plan: { inserts: [], history: [], fullDelete: false },
      legacyAcceptance: [],
      auditBefore,
    };
  }

  const nonChildRows = existing.filter((row) => !isChildProjectionCandidate(row));
  const childRows = existing.filter(isChildProjectionCandidate);
  const nonChildInserts = nonChildRows.map(acRowToInsertRow);
  const maxNonChildOrdinal = nonChildInserts.reduce(
    (max, row) => (row.ordinal > max ? row.ordinal : max),
    0,
  );
  // A child's projection row keeps its uid across rebuilds (T12341).
  const childUids = new Map(childRows.map((row) => [row.targetTaskId ?? row.sourceKey, row]));
  const childInserts = children.map((child, index) =>
    buildChildProjectionInsertRow(
      parentId,
      child,
      maxNonChildOrdinal + index + 1,
      childUids.get(child.id) ?? childUids.get(childProjectionSourceKey(child.id)),
    ),
  );
  const inserts = [...nonChildInserts, ...childInserts];
  assertUniqueGeneratedRows(parentId, inserts);

  return {
    plan: {
      inserts,
      history: childRows.map((row) => ({
        acId: row.id,
        ...(row.uid ? { acUid: row.uid } : {}),
        previousText: row.text,
        reason: 'projection_rebuild',
      })),
      fullDelete: true,
    },
    legacyAcceptance: acceptanceFromRows(inserts),
    auditBefore,
  };
}

/** Rebuild one parent's child_task projection rows inside a caller-owned transaction. */
export async function rebuildChildProjectionAc(
  tx: TransactionAccessor,
  parentId: string,
  children: readonly ChildProjectionAuditInput[],
  updatedAt: string,
): Promise<ChildProjectionRebuildResult> {
  const existing = await tx.getAcRows(parentId);
  const { plan, legacyAcceptance, auditBefore } = planChildProjectionRebuild(
    parentId,
    children,
    existing,
  );
  if (!auditBefore.dirty) {
    return { parentId, rebuilt: false, auditBefore, auditAfter: auditBefore };
  }

  await applyAcPlan(tx, parentId, plan);
  await tx.updateTaskFields(parentId, {
    acceptanceJson: JSON.stringify(legacyAcceptance),
    updatedAt,
  });

  const rebuiltRows = await tx.getAcRows(parentId);
  const auditAfter = auditChildProjectionAcRows(parentId, children, rebuiltRows);
  return { parentId, rebuilt: true, auditBefore, auditAfter };
}

/** Returns true when an AC row is the compatibility/typed projection for `childId`. */
export function isChildProjectionAcRow(row: AcRow, childId: string): boolean {
  return (
    row.targetTaskId === childId ||
    row.sourceKey === `child:${childId}` ||
    row.text.startsWith(`Complete child ${childId}: `)
  );
}

/**
 * Which existing criterion each incoming AC continues, as uids (T12341): an
 * incoming AC with the same text as an existing one keeps that one's uid (a
 * reorder keeps identity); the rest take the uid of the unclaimed existing AC
 * at the same position (an in-place edit keeps identity, so its evidence
 * bindings follow it); anything left gets `null` and a new uid.
 *
 * @param existing - Current AC rows, ordered by ordinal.
 * @param incomingTexts - Incoming AC texts, in their new order.
 * @returns One uid (or `null`) per incoming AC.
 */
export function carryAcUids(
  existing: readonly AcRow[],
  incomingTexts: readonly string[],
): Array<string | null> {
  const out: Array<string | null> = incomingTexts.map(() => null);
  const claimed = new Set<number>();
  incomingTexts.forEach((text, i) => {
    const j = existing.findIndex((row, k) => !claimed.has(k) && row.uid && row.text === text);
    if (j >= 0) {
      claimed.add(j);
      out[i] = existing[j]?.uid ?? null;
    }
  });
  incomingTexts.forEach((_, i) => {
    if (out[i] !== null || claimed.has(i)) return;
    const row = existing[i];
    if (!row?.uid) return;
    claimed.add(i);
    out[i] = row.uid;
  });
  return out;
}

/**
 * Result of `planAcUpdate` — the row + history mutations the caller must
 * apply inside a transaction.
 */
export interface AcUpdatePlan {
  /** AC rows to INSERT (new, never-before-seen AC text). */
  inserts: AcInsertRow[];
  /** History rows to append BEFORE deleting any rows. */
  history: Array<{ acId: string; previousText: string; reason: string; acUid?: string | null }>;
  /**
   * When true `inserts` is the task's COMPLETE AC set: {@link applyAcPlan}
   * deletes rows whose id is absent from it, updates kept ids in place and
   * inserts the rest (a diff, never delete-all-then-reinsert — T12789, so
   * evidence bindings on surviving ACs are never cascade-deleted). Used by
   * replace-all, shrink and child-projection rebuild/removal paths. When
   * false `inserts` are appended as new rows.
   */
  fullDelete: boolean;
}

/**
 * Plan the AC table mutations for a `cleo update --acceptance` call.
 *
 * Update semantics (per ADR-079-r1 §2.2 + task spec):
 *   - **extend** (was 2, now 3): new AC gets ordinal=3; existing 1,2 unchanged.
 *   - **shrink** (was 3, now 1): ACs 2 and 3 → history (reason='edit'); AC 1 stays.
 *   - **replace-all**: ALL existing rows → history; new rows inserted from ordinal=1.
 *
 * "Replace-all" is detected when ANY of the in-place ordinals would change
 * text — we can't tell from the input which existing AC each new AC maps
 * to, so any text drift implies the operator wants a wholesale rewrite.
 *
 * "Extend" is the safe path: only when the new AC list is a strict prefix
 * extension of the existing rows (all existing texts retained in order),
 * we preserve the existing rows and append the new tail with continuing
 * ordinals.
 *
 * "Shrink" is detected when the new list is a strict prefix of the
 * existing texts (length N < existing length M, and texts 1..N match).
 * The tail rows (N+1..M) are appended to history and then deleted.
 *
 * Any other shape (mid-edit, reorder, mixed) falls back to full
 * replace-all — the safest semantic for the schema's "no ordinal reuse"
 * invariant within a single transaction (ordinals only have to be unique
 * after COMMIT, so a delete-then-insert in one tx is sound).
 *
 * @param taskId — task being updated
 * @param existing — current AC rows from the table (ordered by ordinal ASC)
 * @param incoming — new AC items from `--acceptance "a|b|c"`
 * @returns plan to be applied with {@link applyAcPlan}
 */
export function planAcUpdate(
  taskId: string,
  existing: readonly AcRow[],
  incoming: readonly AcceptanceItem[],
): AcUpdatePlan {
  const incomingTexts = incoming.map(acItemToText);

  // Case 1: extend — new list strictly extends the existing prefix.
  if (incomingTexts.length >= existing.length) {
    const isPrefixMatch = existing.every((row, idx) => row.text === incomingTexts[idx]);
    if (isPrefixMatch) {
      // Compute the starting ordinal for the new tail: highest existing
      // ordinal + 1, OR 1 if there were none. Ordinals are NEVER reused,
      // and the schema's UNIQUE (task_id, ordinal) enforces this.
      const maxOrdinal = existing.reduce((m, row) => (row.ordinal > m ? row.ordinal : m), 0);
      const tail = incoming.slice(existing.length).map((item, i) => {
        const ordinal = maxOrdinal + 1 + i;
        return buildInsertRow(taskId, item, ordinal);
      });
      assertUniqueGeneratedRows(taskId, tail);
      return { inserts: tail, history: [], fullDelete: false };
    }
  }

  // Case 2: shrink — new list is a strict prefix of existing (no text drift).
  if (incomingTexts.length < existing.length) {
    const isStrictPrefix = incomingTexts.every((text, idx) => existing[idx]?.text === text);
    if (isStrictPrefix) {
      const tailRows = existing.slice(incomingTexts.length);
      const history = tailRows.map((row) => ({
        acId: row.id,
        ...(row.uid ? { acUid: row.uid } : {}),
        previousText: row.text,
        reason: 'edit',
      }));
      // For shrink we DO need to delete the tail. The plan lists the kept
      // prefix rows with their EXISTING ids + ordinals as the complete set;
      // applyAcPlan's diff deletes only the tail ids, so the kept rows (and
      // their evidence bindings) are never touched.
      const keepInserts = existing.slice(0, incomingTexts.length).map((row) => ({
        id: row.id,
        taskId,
        ordinal: row.ordinal,
        text: row.text,
        kind: row.kind,
        sourceKey: row.sourceKey,
        targetTaskId: row.targetTaskId,
        projection: row.projection,
        contentHash: row.contentHash,
        ...carriedIdentity(row),
      }));
      return { inserts: keepInserts, history, fullDelete: true };
    }
  }

  // Case 3: replace-all (mid-edit, reorder, mixed, or text drift).
  const history = existing.map((row) => ({
    acId: row.id,
    ...(row.uid ? { acUid: row.uid } : {}),
    previousText: row.text,
    reason: 'edit',
  }));
  const uids = carryAcUids(existing, incomingTexts);
  const inserts = incoming.map((item, idx) => {
    const ordinal = idx + 1;
    const uid = uids[idx];
    const carried = uid ? existing.find((row) => row.uid === uid) : undefined;
    return { ...buildInsertRow(taskId, item, ordinal), ...carriedIdentity(carried) };
  });
  assertUniqueGeneratedRows(taskId, inserts);
  return { inserts, history, fullDelete: true };
}

/**
 * Plan replacing the typed gate at acceptance `index` in place (T12988,
 * `cleo req replace`): every other row is kept exactly; the target row keeps
 * its ordinal and uid. Assigning the first REQ-ID changes the derived row id.
 * Evidence bindings follow the uid and go stale on the new text.
 * The superseded text is kept as one history row, reason `replace`.
 *
 * @param taskId - Task whose row is replaced.
 * @param existing - Current AC rows.
 * @param index - Zero-based acceptance index of the gate.
 * @param gate - The replacement gate.
 * @param unnamed - Original gate when assigning its first REQ-ID.
 * @returns A full-set plan for {@link applyAcPlan}.
 * @throws CleoError when the rows do not project the acceptance array, or the
 *   replacement would change the row's identity.
 * @task T12988
 */
export function replaceAcRowPlan(
  taskId: string,
  existing: readonly AcRow[],
  index: number,
  gate: AcceptanceGate,
  unnamed?: AcceptanceGate,
): AcUpdatePlan {
  const sorted = [...existing].sort((a, b) => a.ordinal - b.ordinal);
  const target = sorted[index];
  const next = target ? buildInsertRow(taskId, gate, target.ordinal) : undefined;
  const prior = unnamed && target && buildInsertRow(taskId, unnamed, target.ordinal);
  const canName =
    prior &&
    !unnamed?.req?.trim() &&
    gate.req?.trim() &&
    target?.uid &&
    target.kind === 'evidence_bound' &&
    target.text === prior.text &&
    target.id === prior.id &&
    target.sourceKey === prior.sourceKey &&
    !sorted.some((row) => row.id === next?.id || row.sourceKey === next?.sourceKey);
  if (!target || !next || (unnamed ? !canName : next.id !== target.id)) {
    // @sync-invariant none:input-shape a gate whose stored row does not match is refused before any write; nothing is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Acceptance criterion ${index + 1} of ${taskId} does not match its stored row; refusing to replace it`,
      { fix: `cleo show ${taskId} --full  # check the acceptance array and its AC rows agree` },
    );
  }
  const keep = (row: AcRow): AcInsertRow => ({
    id: row.id,
    taskId,
    ordinal: row.ordinal,
    text: row.text,
    kind: row.kind,
    sourceKey: row.sourceKey,
    targetTaskId: row.targetTaskId,
    projection: row.projection,
    contentHash: row.contentHash,
    ...carriedIdentity(row),
  });
  return {
    inserts: sorted.map((row) =>
      row.id === target.id ? { ...next, ...carriedIdentity(row) } : keep(row),
    ),
    history: [
      {
        acId: target.id,
        ...(target.uid ? { acUid: target.uid } : {}),
        previousText: target.text,
        reason: 'replace',
      },
    ],
    fullDelete: true,
  };
}

/**
 * Plan converting legacy text rows that hold a typed gate's JSON into typed
 * (`evidence_bound`) rows, in place (T14635, `cleo doctor gate-text`). Every
 * other row is kept exactly; each converted row keeps its ordinal and uid, so
 * its evidence bindings survive and go stale on the gate text. The superseded
 * text is kept as a history row, reason `convert`.
 *
 * @param taskId - Task whose rows are converted.
 * @param existing - Current AC rows.
 * @param conversions - Zero-based acceptance index → the gate parsed from that row's text.
 * @returns A full-set plan for {@link applyAcPlan}.
 * @throws CleoError when a target row is not a text row projecting the acceptance entry.
 * @task T14635
 */
export function convertGateTextRowsPlan(
  taskId: string,
  existing: readonly AcRow[],
  conversions: ReadonlyMap<number, { original: string; gate: AcceptanceGate }>,
): AcUpdatePlan {
  const sorted = [...existing].sort((a, b) => a.ordinal - b.ordinal);
  const inserts: AcInsertRow[] = [];
  const history: AcUpdatePlan['history'] = [];
  for (const [index, row] of sorted.entries()) {
    const conversion = conversions.get(index);
    if (!conversion) {
      inserts.push({
        id: row.id,
        taskId,
        ordinal: row.ordinal,
        text: row.text,
        kind: row.kind,
        sourceKey: row.sourceKey,
        targetTaskId: row.targetTaskId,
        projection: row.projection,
        contentHash: row.contentHash,
        ...carriedIdentity(row),
      });
      continue;
    }
    if (row.kind !== 'text' || row.text !== conversion.original.trim()) {
      // @sync-invariant none:input-shape a gate-text row that does not match its acceptance entry is refused before any write; nothing is written
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `Acceptance criterion ${index + 1} of ${taskId} does not match its stored text row; refusing to convert it`,
        { fix: `cleo show ${taskId} --full  # check the acceptance array and its AC rows agree` },
      );
    }
    inserts.push({
      ...buildInsertRow(taskId, conversion.gate, row.ordinal),
      ...carriedIdentity(row),
    });
    history.push({
      acId: row.id,
      ...(row.uid ? { acUid: row.uid } : {}),
      previousText: row.text,
      reason: 'convert',
    });
  }
  if (history.length !== conversions.size) {
    // @sync-invariant none:input-shape a conversion index past the stored rows is refused before any write; nothing is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `${taskId} has fewer AC rows than acceptance entries; refusing to convert gate text`,
      { fix: `cleo doctor acceptance-drift  # the two acceptance stores disagree for ${taskId}` },
    );
  }
  assertUniqueGeneratedRows(taskId, inserts);
  return { inserts, history, fullDelete: true };
}

/**
 * Plan removal of a parent-owned child projection row while preserving the
 * remaining AC UUIDs, ordinals, kind/source metadata, and bindings.
 */
export function planChildProjectionRemoval(
  parentId: string,
  existing: readonly AcRow[],
  childId: string,
  reason: 'delete' | 'archive',
): AcUpdatePlan {
  const removed = existing.filter((row) => isChildProjectionAcRow(row, childId));
  if (removed.length === 0) return { inserts: [], history: [], fullDelete: false };

  const inserts = existing
    .filter((row) => !isChildProjectionAcRow(row, childId))
    .map((row) => ({
      id: row.id,
      taskId: parentId,
      ordinal: row.ordinal,
      text: row.text,
      kind: row.kind,
      sourceKey: row.sourceKey,
      targetTaskId: row.targetTaskId,
      projection: row.projection,
      contentHash: row.contentHash,
      ...carriedIdentity(row),
    }));
  const history = removed.map((row) => ({
    acId: row.id,
    ...(row.uid ? { acUid: row.uid } : {}),
    previousText: row.text,
    reason,
  }));

  return { inserts, history, fullDelete: true };
}

/** Remove a direct child's parent-owned AC projection from row + legacy views. */
export async function removeChildProjectionAc(
  tx: TransactionAccessor,
  parentId: string,
  childId: string,
  reason: 'delete' | 'archive',
  updatedAt: string,
): Promise<boolean> {
  const existing = await tx.getAcRows(parentId);
  const plan = planChildProjectionRemoval(parentId, existing, childId, reason);
  if (plan.history.length === 0) return false;

  const legacyAcceptance = acceptanceFromRows(plan.inserts);
  await applyAcPlan(tx, parentId, plan);
  await tx.updateTaskFields(parentId, {
    acceptanceJson: JSON.stringify(legacyAcceptance),
    updatedAt,
  });
  return true;
}

/**
 * The subset of {@link TransactionAccessor} that {@link applyAcPlan} writes
 * through — any open transaction accessor satisfies it.
 *
 * @task T12789
 */
export type AcPlanWriter = Pick<
  TransactionAccessor,
  'appendAcHistory' | 'getAcRows' | 'deleteAcRowsByIds' | 'updateAcRows' | 'insertAcRows'
>;

/**
 * Convenience executor — apply an {@link AcUpdatePlan} against a transaction
 * accessor in the required order: history append → (for `fullDelete`) delete
 * the ids that leave the set, update kept ids in place → insert new ids.
 * Caller MUST have already opened a transaction.
 *
 * @param tx — open transaction accessor
 * @param taskId — task whose AC rows are being mutated
 * @param plan — pre-computed plan from {@link planAcUpdate} or {@link buildFreshAcRows}
 */
export async function applyAcPlan(
  tx: AcPlanWriter,
  taskId: string,
  plan: AcUpdatePlan,
): Promise<void> {
  if (plan.history.length > 0) {
    await tx.appendAcHistory(plan.history);
  }
  if (!plan.fullDelete) {
    if (plan.inserts.length > 0) {
      await tx.insertAcRows(plan.inserts);
    }
    return;
  }

  // `fullDelete` means "the task's AC set becomes exactly `plan.inserts`".
  // It is applied as a DIFF, never as delete-all-then-reinsert (T12789):
  // deleting a row fires `ON DELETE CASCADE` on its evidence bindings wherever
  // that FK is declared and enforced, so a wholesale delete would wipe the
  // bindings of every AC that survives the edit unchanged under the same id.
  // Only ids that leave the set are deleted; kept ids are updated in place.
  const existing = await tx.getAcRows(taskId);
  const existingById = new Map(existing.map((row) => [row.id, row]));
  const targetIds = new Set(plan.inserts.map((row) => row.id));

  const removedIds = existing.filter((row) => !targetIds.has(row.id)).map((row) => row.id);
  const changed = plan.inserts.filter((row) => {
    const current = existingById.get(row.id);
    return current !== undefined && acRowDiffers(current, row);
  });
  const fresh = plan.inserts.filter((row) => !existingById.has(row.id));

  if (removedIds.length > 0) {
    // An edited criterion leaves under its old id and returns under a new id
    // with the same uid: its bindings stay (stale until re-verified, T12341).
    const carried = new Set(fresh.map((row) => row.uid).filter((u): u is string => !!u));
    const keep = existing
      .filter((row) => removedIds.includes(row.id) && row.uid && carried.has(row.uid))
      .map((row) => row.uid as string);
    await tx.deleteAcRowsByIds(taskId, removedIds, keep);
  }
  if (changed.length > 0) {
    // Park every changed row on a unique negative ordinal and a unique source
    // key first: UNIQUE (task_id, ordinal) / (task_id, source_key) are checked
    // per statement, so a reorder (A:1→2, B:2→1) collides mid-way otherwise.
    await tx.updateAcRows(
      changed.map((row, index) => ({
        ...row,
        ordinal: -(index + 1),
        sourceKey: `reorder:${row.id}`,
      })),
    );
    await tx.updateAcRows(changed);
  }
  if (fresh.length > 0) {
    await tx.insertAcRows(fresh);
  }
}

/** True when applying `next` to the stored row `current` would change any column. */
function acRowDiffers(current: AcRow, next: AcInsertRow): boolean {
  return (
    current.ordinal !== next.ordinal ||
    current.text !== next.text ||
    current.kind !== (next.kind ?? 'text') ||
    current.sourceKey !== (next.sourceKey ?? `text:${next.ordinal}`) ||
    current.targetTaskId !== (next.targetTaskId ?? null) ||
    current.projection !== (next.projection ?? 'legacy') ||
    current.contentHash !== (next.contentHash ?? null)
  );
}

/** The reads AC coverage takes: criteria, their bindings and the task's children. */
export type AcCoverageAccessor = Pick<
  DataAccessor,
  'getAcRows' | 'getAcBindings' | 'getChildren' | 'loadSingleTask'
>;

/**
 * The criteria AC coverage counts for `task`, as `cleo complete` checks them:
 * every row except an explicitly advisory typed gate (validated before this
 * runs). `cleo done --plan` reads coverage through the same accessor, so the
 * plan and complete agree on which criteria owe a binding (T14198).
 *
 * @param task - The task whose acceptance marks advisory gates.
 * @param accessor - Where rows, bindings and children are read (a transaction
 *   accessor in `cleo complete`).
 * @param loadTask - Reads a replacement task by id (T14267): a superseded or
 *   duplicate child is covered once its replacement is done.
 * @param capturedRows - Rows already read in the completing transaction.
 * @returns A coverage accessor for `computeAcCoverage`.
 */
export function completionCoverageAccessor(
  task: Pick<Task, 'acceptance'>,
  accessor: Omit<AcCoverageAccessor, 'loadSingleTask'>,
  loadTask: AcCoverageAccessor['loadSingleTask'],
  capturedRows?: readonly AcRow[],
): AcCoverageAccessor {
  const optional = new Map(
    (task.acceptance ?? []).flatMap((item, index) =>
      typeof item !== 'string' && item.advisory ? [[index, acItemToText(item)] as const] : [],
    ),
  );
  return {
    getAcRows: async (taskId) =>
      (capturedRows ? [...capturedRows] : await accessor.getAcRows(taskId))
        .sort((a, b) => a.ordinal - b.ordinal)
        .filter((row, index) => optional.get(index) !== row.text),
    getAcBindings: (ids) => accessor.getAcBindings(ids),
    getChildren: (parentId) => accessor.getChildren(parentId),
    loadSingleTask: loadTask,
  };
}
