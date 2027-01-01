/**
 * MVI (Minimum Viable Information) record projection.
 *
 * Strips verbose record fields down to the essentials agents need for control
 * flow: id, title, status, and a handful of routing keys. The full record is
 * available again via the `--verbose` / `--human` / `--full` opt-out flag, which
 * the CLI translates into `_projection: 'full'` on the dispatch request.
 *
 * This is distinct from the LAFS envelope-level projection in
 * `@cleocode/lafs/mviProjection` (which strips envelope chrome like `$schema`
 * / `_meta`), from the tier-based domain-access gate in
 * `packages/cleo/src/dispatch/middleware/projection.ts` (which gates which
 * domains are reachable), and from the JSON Pointer extractor in
 * `./projection.ts` (T9929 — `--field` flag). This module trims the DATA
 * payload itself per record kind so `cleo show T###` returns ~150 bytes
 * instead of ~1.6 KB.
 *
 * @packageDocumentation
 * @module @cleocode/core/dispatch/mvi-projection
 *
 * @epic T9855 (Saga)
 * @task T9922 (E8.3)
 * @task T11351 (Epic T11285 EP-MVI-PRIMITIVE) — generalized budget-aware projector
 */

import type { RecordProjectionDisclosure } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { CompactResumeBudgetFit, ResumeBudgetFit } from '@cleocode/contracts/resume.js';
import { projectionFieldBytes } from '@cleocode/lafs/budgetEnforcement';
import { TokenEstimator } from '@cleocode/lafs/tokenEstimator';
import { CleoError } from '../errors.js';

/**
 * Mode of projection applied to a single record.
 *
 * - `'mvi'`: only the fields essential for agent control flow are kept.
 * - `'full'`: the record is returned unchanged.
 */
export type ProjectionMode = 'mvi' | 'full';

/**
 * Recognized record kinds for MVI projection.
 *
 * `'unknown'` is the safe fallback — when the dispatcher cannot identify the
 * record shape, the record is passed through untouched (no field stripping).
 */
export type ProjectionKind = 'task' | 'epic' | 'saga' | 'doc' | 'acRow' | 'unknown';

/**
 * Envelope key naming every field the projection withheld.
 *
 * Why this exists (T12121 · GH #1243)
 * -----------------------------------
 * The MVI projection dropped non-allow-listed fields with NO record of having
 * done so, and `description` is not on the task allow-list. So
 * `cleo show <id>` returned a task whose 1440-character description was not
 * truncated, not null — the key was simply ABSENT. An absent key and an empty
 * value are indistinguishable to every consumer, so the idiomatic, careful
 * read reported a populated field as empty:
 *
 * ```python
 * desc = task.get('description') or ''   # -> '' for a 1440-char description
 * ```
 *
 * That turned a read defect into a DATA-LOSS defect on 2026-09-12: one agent
 * filed T289 with a full mechanism description; a second ran `cleo show T289`
 * without `--full`, read nothing, correctly-by-its-own-logic concluded the
 * task was a title-only stub, and overwrote the description. It also broke
 * CLEO's own documented recovery for a killed write ("query before retrying"),
 * because querying without `--full` reports the record as empty — so the
 * recommended recovery step is exactly what authorises the clobber.
 *
 * The invariant this key restores: **a field that exists on the record is
 * present in the envelope, or is explicitly marked as withheld.** The marker
 * carries each withheld field's content size, which is the signal that
 * distinguishes the two cases the incident confused — a genuine stub has no
 * marker at all, while a populated record reports `{ description: 1440 }`.
 *
 * A withheld field's VALUE is deliberately not reproduced here, truncated or
 * otherwise. A truncated copy under the real field name would be worse than
 * absence: a consumer that read it and wrote it back would silently corrupt
 * the record, where absence only risks an overwrite with fresh text.
 *
 * @task T12121
 */
export const WITHHELD_KEY = '_withheld';

/**
 * Domain facts that must survive record projection and envelope budgeting.
 * Uses the shared knowledge coverage, authority, diagnostic and repair field
 * names; callers pass this policy into LAFS's domain-neutral requiredFields.
 */
export const MVI_TRUTH_FIELDS: readonly string[] = [
  'id',
  'identity',
  'scope',
  'projectId',
  'sourceRoot',
  'coverage',
  'knowledgeCoverage',
  'knowledgeHealth',
  'health',
  'sourceDiagnostics',
  'authority',
  'corrections',
  'warnings',
  'findings',
  'reasonCount',
  'evidenceCount',
  'findingCount',
  'findingStates',
  'detailsCommand',
  'maintenanceState',
  'nextAction',
  'limitations',
  'assessedRevision',
  'indexedRevision',
  'assessedAt',
  'precision',
  'population',
  'match',
  'searchType',
  // A population count cannot outlive the rows it describes under a budget.
  'tasks',
  'results',
];
const mandatoryFields = new Set(MVI_TRUTH_FIELDS);

/** Read a previous projection's omission facts without losing its provenance. */
function previousWithheld(record: Record<string, unknown>): Record<string, number> {
  const marker = record[WITHHELD_KEY];
  const withheld: Record<string, number> = {};
  if (marker && typeof marker === 'object' && !Array.isArray(marker)) {
    for (const [key, size] of Object.entries(marker)) {
      if (typeof size === 'number' && Number.isFinite(size) && size >= 0) withheld[key] = size;
    }
  }
  return withheld;
}

/**
 * Allow-list of fields kept for each known kind under `'mvi'` mode.
 *
 * Keep these sets small — every field added here defeats the purpose of MVI
 * projection. The CLI `--verbose` / `--human` / `--full` flag is the
 * documented escape hatch for callers who need the full record.
 */
const MVI_FIELDS: Record<Exclude<ProjectionKind, 'unknown'>, ReadonlySet<string>> = {
  task: new Set([
    'id',
    'title',
    'status',
    'priority',
    'parentId',
    'type',
    'kind',
    'relationCounts',
    // T16624: goals that were split or combined name the ones that go on.
    'goalMoves',
    'notePage',
    // T16616: the plan a task search found on the task.
    'plan',
  ]),
  epic: new Set([
    'id',
    'title',
    'status',
    'priority',
    'parentId',
    'type',
    'kind',
    'childRollup',
    'goalMoves',
  ]),
  saga: new Set(['id', 'title', 'status', 'priority', 'type', 'label', 'childRollup']),
  doc: new Set([
    'id',
    'slug',
    'type',
    'kind',
    'sha256',
    'mime',
    'size',
    'createdAt',
    'refCount',
    'description',
    // T16616: what a list row is called, who owns it and whether it is current.
    'title',
    'ownerId',
    'status',
    'older',
    'revisionOf',
    'revisionGuessed',
    // T13684: the base an edit must declare (docs.update baseVersionUid).
    'headVersionUid',
  ]),
  // T12523: an acceptance-criterion row keeps what an agent acts on — the
  // `AC<n>` alias it cites in `satisfies:` evidence, the ordinal and the text.
  // Its UUID is withheld: see MVI_DENIED_FIELDS.
  acRow: new Set(['alias', 'ordinal', 'text']),
};

/** Empty deny-set: the default, under which every truth field is kept. */
const NO_DENIED_FIELDS: ReadonlySet<string> = new Set();

/**
 * Truth fields a kind withholds anyway, because a cheaper field already
 * identifies the record inside its envelope.
 *
 * `acRow` (T12523): an acceptance-criterion row is identified by its task and
 * its `AC<n>` alias (`satisfies:T1234#AC1`), so its UUID `id` — about a third
 * of every row's tokens — is withheld by default. The row still names `id` in
 * its `_withheld` marker, and `--full` or a `--field /data/acRows/<i>/id`
 * pointer returns it.
 */
const MVI_DENIED_FIELDS: Partial<Record<Exclude<ProjectionKind, 'unknown'>, ReadonlySet<string>>> =
  {
    acRow: new Set(['id']),
  };

/**
 * Generic identity/routing field allow-list applied to UNKNOWN kinds.
 *
 * When the projector meets a record kind that is not in {@link MVI_FIELDS}, it
 * must NOT leak the full payload (the pre-T11351 `projectMvi` passthrough did
 * exactly that). Instead it keeps only these universally-safe identity and
 * control-flow keys — the intersection an agent needs to route on any record.
 *
 * @task T11351
 */
const GENERIC_MVI_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'title',
  'name',
  'slug',
  'status',
  'priority',
  'type',
  'kind',
  'parentId',
]);

/**
 * Retain omission provenance when an SDK constructs its own compact shape.
 * @typeParam Source - Original record shape before compact rendering.
 * @typeParam Projected - Caller-selected compact record shape.
 * @param source - Original record, including prior omission metadata.
 * @param projected - Compact fields and any synthetic fields to retain.
 * @returns Compact record with mandatory truth and exact omission metadata.
 * @example
 * ```ts
 * const compact = discloseProjection({ id: "T001", notes: "details" }, { id: "T001" });
 * ```
 * @remarks
 * Uses the same field accounting, mandatory truth and prior-omission rules as
 * dispatch projection. Synthetic fields remain present; source fields omitted
 * by successive projections remain named with their original byte sizes.
 */
export function discloseProjection<
  Source extends Record<string, unknown>,
  Projected extends Record<string, unknown>,
>(source: Source, projected: Projected): Projected & RecordProjectionDisclosure {
  const { picked, withheld } = pickFields(source, new Set(Object.keys(projected)));
  return { ...projected, ...withWithheldMarker({ ...picked, ...projected }, withheld) };
}

/**
 * Pick the MVI-allow-listed keys out of a record, reporting what was withheld.
 *
 * @returns `picked` — the allow-listed subset; `withheld` — a field→byte-size
 *          map of every key present on the source record but absent from
 *          `picked`, including null/empty fields and previous omissions.
 *
 * @internal
 */
function pickFields<T extends Record<string, unknown>>(
  record: T,
  allow: ReadonlySet<string>,
  deny: ReadonlySet<string> = NO_DENIED_FIELDS,
): { picked: Partial<T>; withheld: Record<string, number> } {
  const picked: Partial<T> = {};
  const withheld = previousWithheld(record);
  for (const key of Object.keys(record)) {
    if (!deny.has(key) && (allow.has(key) || mandatoryFields.has(key))) {
      // Index assertion is safe: `key` came from Object.keys(record).
      (picked as Record<string, unknown>)[key] = record[key];
      delete withheld[key];
      continue;
    }
    if (key === WITHHELD_KEY) continue;
    withheld[key] = projectionFieldBytes(record[key]);
  }
  return { picked, withheld };
}

/**
 * Attach the {@link WITHHELD_KEY} marker to a projected record.
 *
 * The marker is inserted immediately after `id` so that, under a token budget,
 * the drop-from-the-end order sacrifices content fields
 * before the statement of what is missing. A record that admits it is partial
 * is more useful than one extra field with no warning.
 *
 * @internal
 */
function withWithheldMarker<T extends Record<string, unknown>>(
  projected: Partial<T>,
  withheld: Record<string, number>,
): Partial<T> {
  if (Object.keys(withheld).length === 0) return projected;
  const sorted: Record<string, number> = {};
  for (const key of Object.keys(withheld).sort()) {
    const bytes = withheld[key];
    if (bytes !== undefined) sorted[key] = bytes;
  }

  const source = projected as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if ('id' in source) out['id'] = source['id'];
  out[WITHHELD_KEY] = sorted;
  for (const key of Object.keys(source)) {
    if (key === 'id' || key === WITHHELD_KEY) continue;
    out[key] = source[key];
  }
  return out as Partial<T>;
}

/**
 * Project under a hard token budget, retaining every omission and mandatory
 * knowledge fact. Budgets too small for these facts fail explicitly.
 */
function projectWithinBudget<T extends Record<string, unknown>>(
  original: T,
  picked: Partial<T>,
  budget: number,
  estimator: TokenEstimator,
): Partial<T> {
  const candidate = { ...picked };
  const withheld = previousWithheld(original);
  for (const key of Object.keys(original)) {
    if (key === WITHHELD_KEY) continue;
    if (key in candidate) delete withheld[key];
    else withheld[key] = projectionFieldBytes(original[key]);
  }
  const droppable = Object.keys(candidate).filter(
    (key) => key !== WITHHELD_KEY && !mandatoryFields.has(key),
  );
  for (;;) {
    const marked = withWithheldMarker(candidate, withheld);
    if (estimator.estimate(marked) <= budget) return marked;
    const key = droppable.pop();
    if (key === undefined) {
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        'MVI budget is too small for mandatory truth fields and omission disclosure',
        {
          details: { field: 'budget', actual: budget, expected: estimator.estimate(marked) },
          fix: 'Raise the budget or request fewer records; omitted fields cannot be hidden.',
        },
      );
    }
    withheld[key] = projectionFieldBytes(candidate[key]);
    delete candidate[key];
  }
}

/**
 * Project a single record down to its MVI field-set for the given kind.
 *
 * Non-object inputs (null, primitives, arrays) are returned unchanged — this
 * function operates on a single record, not a collection. Use
 * {@link projectMviList} for arrays.
 *
 * @param record - The record to project (typically a task, epic, or doc row).
 * @param kind   - The record kind. Unknown kinds pass through unchanged so
 *                 callers don't accidentally strip fields off shapes the
 *                 projection table does not understand.
 * @returns A new object containing only the MVI-essential fields when `kind`
 *          is recognized, or the original `record` reference otherwise.
 *
 * @example
 * ```ts
 * const mvi = projectMvi(taskRecord, 'task');
 * // { id: 'T9922', title: '...', status: 'pending', priority: 'high', ... }
 * ```
 */
export function projectMvi<T extends Record<string, unknown>>(
  record: T,
  kind: ProjectionKind,
): Partial<T> {
  if (kind === 'unknown') return record;
  const allow = MVI_FIELDS[kind];
  const { picked, withheld } = pickFields(record, allow, MVI_DENIED_FIELDS[kind]);
  return withWithheldMarker(picked, withheld);
}

/**
 * Options for the generalized {@link projectMVI} projector.
 *
 * @task T11351
 */
export interface ProjectMVIOptions {
  /**
   * Record kind. Known kinds (`task`/`epic`/`saga`/`doc`/`acRow`) use their
   * {@link MVI_FIELDS} allow-list; `'unknown'` (or any unrecognized value)
   * degrades to the {@link GENERIC_MVI_FIELDS} identity/routing set rather than
   * leaking the full record.
   */
  kind: ProjectionKind;
  /**
   * Projection mode. `'full'` is a no-op (returns the record unchanged);
   * `'mvi'` applies field selection. Defaults to `'mvi'`.
   */
  mode?: ProjectionMode;
  /**
   * Optional hard token budget. When set, the projected record is measured by
   * the LAFS {@link TokenEstimator} and trailing fields are dropped until it
   * fits without dropping truth fields or omission disclosure. An insufficient
   * budget throws a validation error. Omit for field-allow-listing only.
   */
  budget?: number;
}

/**
 * The single, generalized, budget-aware MVI projector.
 *
 * Supersedes the kind-only {@link projectMvi} for callers that need (a) graceful
 * degradation on unknown kinds and (b) a real token budget rather than pure
 * field-allow-listing:
 *
 * 1. `mode: 'full'` → returns the record unchanged.
 * 2. Known kind → keeps the kind's {@link MVI_FIELDS} allow-list.
 * 3. Unknown kind → keeps only {@link GENERIC_MVI_FIELDS} (never the full
 *    payload — this closes the pre-T11351 unknown-kind leak).
 * 4. If `budget` is set → delegates to the LAFS {@link TokenEstimator} and drops
 *    optional fields until the record fits; fail if mandatory facts cannot fit.
 *
 * @typeParam T - The record shape.
 * @param record  - The record to project. Non-object inputs are returned as-is.
 * @param options - {@link ProjectMVIOptions}.
 * @returns A new projected (and possibly budget-reduced) record.
 *
 * @example
 * ```ts
 * // Known kind, no budget — same field set as projectMvi(record, 'task').
 * projectMVI(taskRecord, { kind: 'task' });
 *
 * // Unknown kind — generic identity fields only, never the full payload.
 * projectMVI(weirdRecord, { kind: 'unknown' });
 *
 * // Budget-aware — keeps mandatory truth fields or rejects the budget.
 * projectMVI(bigRecord, { kind: 'task', budget: 200 });
 * ```
 *
 * @task T11351
 * @epic T11285
 */
export function projectMVI<T extends Record<string, unknown>>(
  record: T,
  options: ProjectMVIOptions,
): Partial<T> {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return record;
  }
  const mode = options.mode ?? 'mvi';
  if (mode === 'full') return record;

  // Step 1+2+3: field selection (known allow-list or generic fallback).
  const known = options.kind !== 'unknown' && options.kind in MVI_FIELDS;
  const kind = options.kind as Exclude<ProjectionKind, 'unknown'>;
  const allow = known ? MVI_FIELDS[kind] : GENERIC_MVI_FIELDS;
  const { picked, withheld } = pickFields(
    record,
    allow,
    known ? MVI_DENIED_FIELDS[kind] : undefined,
  );

  // Budgeting must retain the same omission provenance as field selection.
  if (options.budget !== undefined) {
    if (!Number.isFinite(options.budget) || options.budget < 0) {
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        'MVI budget must be a finite non-negative number',
      );
    }
    return projectWithinBudget(record, picked, options.budget, new TokenEstimator());
  }
  return withWithheldMarker(picked, withheld);
}

/**
 * Project every element of an array via {@link projectMvi}.
 *
 * @param records - Array of records to project. Empty arrays are returned
 *                  as-is.
 * @param kind    - The record kind applied to every element.
 * @returns A new array of projected records.
 *
 * @example
 * ```ts
 * const projected = projectMviList(tasks, 'task');
 * ```
 */
export function projectMviList<T extends Record<string, unknown>>(
  records: readonly T[],
  kind: ProjectionKind,
): Partial<T>[] {
  return records.map((r) => projectMvi(r, kind));
}

/**
 * Routing table that maps a canonical `<domain>.<operation>` identifier to the
 * projection plan for that op's response data.
 *
 * The plan tells the dispatch middleware which key inside the envelope data
 * carries the record(s) to project and what kind they are. A missing entry
 * means "no projection" — the op opts out by default.
 *
 * @remarks
 * Keep this map tight: only the read ops named in the T9922 acceptance
 * criteria (`tasks.show`, `tasks.list`, `tasks.find`, `docs.list`,
 * `docs.fetch`) are wired here. Adding new ops is a deliberate act — the
 * caller must reason about what an agent actually needs from the response.
 */
export interface ProjectionPlan {
  /**
   * The path inside `response.data` to project. Use `'$'` to project the
   * top-level data object itself. Dot-separated paths drill into nested
   * objects (e.g. `'task'` projects `data.task`).
   */
  path: string;
  /** The kind to apply at that path. */
  kind: ProjectionKind;
  /**
   * When `true`, treat the value at `path` as an array and project each
   * element. When `false`, treat it as a single record.
   */
  list: boolean;
  /**
   * Further sibling paths of the same response projected alongside `path`
   * (T12523 — `tasks.show` also projects its `acRows`). Each entry follows
   * the same rules as a top-level plan; nested `also` lists are not followed.
   */
  also?: readonly ProjectionPlan[];
  /**
   * List plans only: move each element's `_withheld` marker onto the
   * containing object as one `<path>/*\/<field>` entry per field, whose size
   * is the total across elements (T12523). Use it when every element withholds
   * the same fields, so one statement replaces a marker per row.
   */
  hoistWithheld?: boolean;
}

/** SSoT for which ops get MVI-projected by default. */
export const PROJECTION_PLANS: Readonly<Record<string, ProjectionPlan>> = {
  'tasks.show': {
    path: 'task',
    kind: 'task',
    list: false,
    also: [{ path: 'acRows', kind: 'acRow', list: true, hoistWithheld: true }],
  },
  'tasks.list': { path: 'tasks', kind: 'task', list: true },
  'tasks.find': { path: 'results', kind: 'task', list: true },
  'docs.list': { path: 'attachments', kind: 'doc', list: true },
  'docs.fetch': { path: 'metadata', kind: 'doc', list: false },
};

/**
 * Apply the {@link PROJECTION_PLANS} entry for a given operation to a data
 * envelope.
 *
 * Mutation safety: the returned value is a new top-level object when the plan
 * matches; the original record references inside arrays are replaced with
 * projected copies. When the operation has no plan, the original `data`
 * reference is returned unchanged.
 *
 * Plans that point at a missing path (e.g. an empty list result that lacks
 * `tasks`) are no-ops — projection never throws on unexpected shapes.
 *
 * @param data      - The dispatch response `data` payload.
 * @param operation - The canonical `<domain>.<operation>` identifier.
 * @param mode      - `'mvi'` applies the plan; `'full'` is a no-op.
 * @returns The (possibly new) data payload after projection.
 */
export function applyProjectionPlan(
  data: unknown,
  operation: string,
  mode: ProjectionMode,
): unknown {
  if (mode === 'full') return data;
  const plan = PROJECTION_PLANS[operation];
  if (!plan) return data;
  // A note read must also withhold unrequested siblings such as AC rows and runbooks.
  if (
    operation === 'tasks.show' &&
    isRecord(data) &&
    isRecord(data.task) &&
    isRecord(data.task.notePage)
  ) {
    const { id, title, status, notePage } = data.task;
    return discloseProjection(data, {
      task: discloseProjection(data.task, { id, title, status, notePage }),
      ...('history' in data && { history: data.history }),
      ...('relations' in data && { relations: data.relations }),
    });
  }
  let projected = applySinglePlan(data, plan);
  for (const sibling of plan.also ?? []) projected = applySinglePlan(projected, sibling);
  return projected;
}

/**
 * Apply one {@link ProjectionPlan} (ignoring its `also` siblings) to a data
 * payload. Missing or mistyped targets are no-ops.
 *
 * @internal
 */
function applySinglePlan(data: unknown, plan: ProjectionPlan): unknown {
  if (data === null || data === undefined) return data;
  // `$` targets the data root directly.
  if (plan.path === '$') {
    if (plan.list && Array.isArray(data)) {
      return projectMviList(data as readonly Record<string, unknown>[], plan.kind);
    }
    if (!plan.list && typeof data === 'object') {
      return projectMvi(data as Record<string, unknown>, plan.kind);
    }
    return data;
  }
  if (typeof data !== 'object') return data;
  const container = data as Record<string, unknown>;
  const target = container[plan.path];
  if (target === undefined || target === null) return data;
  if (plan.list) {
    if (!Array.isArray(target)) return data;
    const rows = projectMviList(target as readonly Record<string, unknown>[], plan.kind);
    if (plan.hoistWithheld === true) return hoistListWithheld(container, plan.path, rows);
    return { ...container, [plan.path]: rows };
  }
  if (typeof target !== 'object') return data;
  return {
    ...container,
    [plan.path]: projectMvi(target as Record<string, unknown>, plan.kind),
  };
}

/**
 * Replace the per-element `_withheld` markers of a projected list with one
 * marker on its container (T12523).
 *
 * Each withheld element field becomes a `<path>/*\/<field>` key — "this field
 * was withheld from the elements of `<path>`" — whose size is the UTF-8 byte
 * total across those elements. The disclosure is the same as a marker per
 * element; only its location changes. The container keeps any marker it
 * already carried.
 *
 * @internal
 */
function hoistListWithheld(
  container: Record<string, unknown>,
  path: string,
  rows: readonly Record<string, unknown>[],
): Record<string, unknown> {
  const withheld = previousWithheld(container);
  const stripped = rows.map((row) => {
    const marker = previousWithheld(row);
    for (const [field, bytes] of Object.entries(marker)) {
      const key = `${path}/*/${field}`;
      withheld[key] = (withheld[key] ?? 0) + bytes;
    }
    const { [WITHHELD_KEY]: _marker, ...rest } = row;
    return rest;
  });
  return withWithheldMarker({ ...container, [path]: stripped }, withheld);
}

/**
 * Resolve the projection mode for a request based on the opt-out signal.
 *
 * The CLI surfaces three flags that all mean "give me the full record":
 * `--verbose`, `--human`, and `--full`. Any of them flips the mode to
 * `'full'`; otherwise MVI is the default for the ops listed in
 * {@link PROJECTION_PLANS}.
 *
 * @param signal - The request-level opt-out signal. May arrive as a boolean
 *                 (when the CLI parsed a flag) or `undefined` (no flag set).
 * @returns The resolved {@link ProjectionMode}.
 */
export function resolveProjectionMode(signal: boolean | undefined): ProjectionMode {
  return signal === true ? 'full' : 'mvi';
}

// ---------------------------------------------------------------------------
// Default-envelope byte cap (T15046)
// ---------------------------------------------------------------------------
//
// The MVI token budget trims a payload by dropping trailing top-level fields,
// and keeps an over-budget payload whole when the oversized value sits inside a
// field it must keep. One careless default call (`cleo session start`,
// `cleo briefing`, `cleo memory find`) then returned more than a megabyte.
// capEnvelopeData is the backstop. It lives here, beside MVI_TRUTH_FIELDS, so
// the dispatch chokepoint loads no extra module (CLI startup budgets, gate 39).

/**
 * Documented cap, in UTF-8 bytes of serialized JSON, on the `data` payload of a
 * default (not `--full`) envelope from a capped operation (T15046).
 */
export const ENVELOPE_DATA_BYTE_CAP = 8192;

/** Disclosure stamped on a payload that {@link capEnvelopeData} cut. */
export interface EnvelopeCapMarker {
  /** The cap the payload was cut to, in bytes. */
  capBytes: number;
  /** Serialized size of the payload before the cut, in bytes. */
  originalBytes: number;
  /** JSON-pointer-like paths of the values that were shortened or emptied (at most 20 listed). */
  trimmed: string[];
  /** How many distinct paths were shortened; above `trimmed.length` when the list was cut. */
  trimmedCount: number;
  /** The command that prints the uncut payload. */
  fullView: string;
}

/** Options for {@link capEnvelopeData}. */
export interface EnvelopeCapOptions {
  /** The command that prints the uncut payload (named in the marker). */
  fullView: string;
  /** Byte cap; defaults to {@link ENVELOPE_DATA_BYTE_CAP}. */
  capBytes?: number;
}

/** Result of {@link capEnvelopeData}. */
export interface EnvelopeCapResult {
  /** The payload: the input unchanged when it fit, else a cut copy. */
  data: unknown;
  /** True when the payload was cut. */
  capped: boolean;
  /** Serialized size of the input, in bytes. */
  originalBytes: number;
  /** Serialized size of the returned payload, in bytes. */
  bytes: number;
}

/** A shortened string keeps at least this many characters; one under twice it is never cut. */
const MIN_STRING_CHARS = 120;
/** At most this many trimmed paths are listed in the marker. */
export const MAX_TRIMMED_PATHS = 20;

/** UTF-8 byte length of a value's JSON serialization. */
function jsonBytes(value: unknown): number {
  const text = JSON.stringify(value);
  return text === undefined ? 0 : Buffer.byteLength(text, 'utf8');
}

/**
 * Share identical records only after all page selection and budget cuts.
 * Every reference targets a retained inline value. Never rewrite user text.
 *
 * @param fit - The final inline page from computeFittedResumeBoard.
 * @returns The same page with smaller repeated values and an updated estimate.
 * @task T15303
 */
export function compactResumeBoard(fit: ResumeBudgetFit): CompactResumeBudgetFit {
  const { board } = fit;
  const projected: CompactResumeBudgetFit['board'] = { ...board };
  let changed = false;
  const handoff = board.projectHandoff;
  if (handoff) {
    const ids = handoff.openBlockers;
    const blockers = { $ref: '#/projectHandoff/openBlockers' } as const;
    const shareBlockers = jsonBytes(ids) > jsonBytes(blockers);
    const workstreams = handoff.workstreams.map((row) => {
      const openBlockers =
        shareBlockers &&
        row.openBlockers.length === ids.length &&
        ids.every((id, i) => row.openBlockers[i] === id)
          ? blockers
          : row.openBlockers;
      // Continuity and workstreams are capped independently. Match the writer
      // and exact text in the returned rows, never by position in the history.
      const index =
        row.note && board.continuity
          ? board.continuity.findIndex(
              (s) =>
                s.id === row.sessionId &&
                s.endedAt === row.endedAt &&
                s.agent === row.agent &&
                s.note === row.note,
            )
          : -1;
      const ref = { $ref: `#/continuity/${index}/note` } as const;
      const note = index >= 0 && jsonBytes(row.note) > jsonBytes(ref) ? ref : row.note;
      if (note === row.note && openBlockers === row.openBlockers) return row;
      changed = true;
      return { ...row, openBlockers, note };
    });
    if (changed) projected.projectHandoff = { ...handoff, workstreams };
  }
  if (board.tasks) {
    const items = board.tasks.items.map((row, i) => {
      const intent = row.intent;
      if (!intent?.latest || !intent.sources[0]) return row;
      if (
        intent.latest !== intent.sources[0] &&
        JSON.stringify(intent.latest) !== JSON.stringify(intent.sources[0])
      )
        return row;
      const latest = { $ref: `#/tasks/items/${i}/intent/sources/0` } as const;
      if (jsonBytes(intent.latest) <= jsonBytes(latest)) return row;
      changed = true;
      return { ...row, intent: { ...intent, latest } };
    });
    projected.tasks = { ...board.tasks, items };
  }
  if (!changed) return fit;
  const estimatedTokens = new TokenEstimator().estimate(projected);
  return estimatedTokens < fit.estimatedTokens
    ? { ...fit, board: projected, estimatedTokens }
    : fit;
}

/** A value that can be shortened, with its size and where it sits. */
interface Candidate {
  parent: Record<string, unknown> | unknown[];
  key: string | number;
  path: string;
  size: number;
  protectedField: boolean;
}

/** Plain-object check (arrays and null excluded). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Walk a value, returning its approximate serialized size (characters) and
 * pushing every shortenable child into `out`.
 */
function collect(
  value: unknown,
  path: string,
  protectedField: boolean,
  parent: Candidate['parent'] | null,
  key: string | number,
  out: Candidate[],
): number {
  let size: number;
  let shortenable = false;
  if (typeof value === 'string') {
    size = value.length + 2;
    shortenable = value.length >= 2 * MIN_STRING_CHARS;
  } else if (Array.isArray(value)) {
    size = 2;
    value.forEach((item, i) => {
      size += collect(item, `${path}/${i}`, protectedField, value, i, out) + 1;
    });
    // A one-item container shrinks through its item, which keeps more of it.
    shortenable = value.length > 1;
  } else if (isRecord(value)) {
    size = 2;
    const keys = Object.keys(value);
    for (const k of keys) {
      // The top level decides which fields are protected; nested ones inherit.
      const prot = parent === null ? MVI_TRUTH_FIELDS.includes(k) : protectedField;
      size += k.length + 4 + collect(value[k], `${path}/${k}`, prot, value, k, out);
    }
    shortenable = parent !== null && keys.length > 1;
  } else {
    size = JSON.stringify(value ?? null).length;
  }
  if (shortenable && parent !== null) out.push({ parent, key, path, size, protectedField });
  return size;
}

/** Halve one value in place (a string keeps its first half, a list or object its first half of items). */
function shorten(c: Candidate): void {
  const holder = c.parent as Record<string | number, unknown>;
  const value = holder[c.key];
  if (typeof value === 'string') {
    const keep = Math.floor(value.length / 2);
    holder[c.key] = `${value.slice(0, keep)}…[${value.length - keep} chars cut]`;
  } else if (Array.isArray(value)) {
    holder[c.key] = value.slice(0, Math.ceil(value.length / 2));
  } else if (isRecord(value)) {
    const keys = Object.keys(value);
    const kept = keys.slice(0, Math.ceil(keys.length / 2));
    holder[c.key] = Object.fromEntries(kept.map((k) => [k, value[k]]));
  }
}

/** Keep identity and freshness atomic. Trim prose before dropping a reference or shortening a hash. */
function reserveResume(
  root: Record<string, unknown>,
  cap: number,
): { paths: string[]; trimmed?: string } {
  const nested = isRecord(root['resume']);
  const summary = nested ? root['resume'] : root;
  if (
    !isRecord(summary) ||
    !isRecord(summary['projectAnchors']) ||
    !isRecord(summary['totals']) ||
    !isRecord(summary['open'])
  )
    return { paths: [] };
  const anchors = summary['projectAnchors'];
  // Reserve the entry point and its ancestors, leaving ready and waiting
  // previews eligible for reduction even when nested inside a briefing.
  const prefix = nested ? '/resume' : '';
  const paths = ['projectAnchors', 'totals', 'open', 'next'].map((key) => prefix + '/' + key);
  // A partial proof, run id or next criterion is misleading after a restart.
  if (isRecord(summary['goal'])) paths.push(prefix + '/goal');
  if (isRecord(summary['plans'])) paths.push(prefix + '/plans');
  // T15942: a missing action is a warning in its own right. The preview lists can shrink.
  const checkpoint = summary['leadCheckpoint'];
  if (
    isRecord(checkpoint) &&
    isRecord(checkpoint['recovery']) &&
    checkpoint['recovery']['intent'] == null
  ) {
    for (const key of ['ownerWait', 'text', 'freshness', 'recovery/read'])
      paths.push(prefix + '/leadCheckpoint/' + key);
  }
  // Keep holds, counts and the registry lookup together, including in the minimal fallback.
  if (isRecord(summary['registeredJobs'])) paths.push(prefix + '/registeredJobs');
  // T15912: crashed and unknown holders never disappear with a cut section.
  for (const key of ['crashedSessions', 'unknownHolders'])
    if (isRecord(summary[key])) paths.push(prefix + '/' + key);
  // Leave room for the cut marker and native section commands.
  const allowance = cap - 1024;
  if (jsonBytes(summary) <= allowance) return { paths };
  const before = jsonBytes(anchors);
  const shortenText = (record: Record<string, unknown>, key: string) => {
    const text = record[key];
    if (typeof text === 'string' && text.length > 100) record[key] = text.slice(0, 96) + '…';
  };
  shortenText(anchors, 'reason');
  const roots = Array.isArray(anchors['roots']) ? anchors['roots'] : [];
  const continuation = anchors['continuation'];
  for (const resolution of [
    ...roots,
    anchors['index'],
    anchors['source'],
    anchors['continuation'],
  ]) {
    if (!isRecord(resolution)) continue;
    shortenText(resolution, 'reason');
    const task = resolution['task'];
    if (!isRecord(task)) continue;
    // The continuation can share a task object with a root. Never shorten its
    // checkpoint command through the other role.
    if (
      !isRecord(continuation) ||
      task !== continuation['task'] ||
      (typeof task['title'] === 'string' && task['title'].length > 256)
    )
      shortenText(task, 'title');
    const evidence = task['lastEvidence'];
    if (
      isRecord(evidence) &&
      Array.isArray(evidence['atoms']) &&
      jsonBytes(evidence['atoms']) > 512
    ) {
      // Keep gate, time and author even when the recorded atoms are too large.
      evidence['atoms'] = evidence['atoms']
        .filter((atom) => typeof atom === 'string' && atom.length <= 160)
        .slice(0, 3);
    }
    // A long review history must not crowd out the current head, observation
    // time, stale count or the other anchors. Preserve one example per state.
    if (Array.isArray(task['linkedPrs']))
      for (const pr of task['linkedPrs']) {
        if (!isRecord(pr) || !Array.isArray(pr['verdicts']) || jsonBytes(pr['verdicts']) <= 1024)
          continue;
        const verdicts = pr['verdicts'];
        const unmet = unmetCriteria(pr);
        if (unmet.length > 0) pr['unmet'] = unmet;
        pr['verdicts'] = [true, false].flatMap((stale) => {
          const verdict = verdicts.find((v) => isRecord(v) && v['stale'] === stale);
          return isRecord(verdict) ? [verdict] : [];
        });
      }
  }
  return {
    paths,
    ...(jsonBytes(anchors) < before ? { trimmed: nested ? '/resume' : '/projectAnchors' } : {}),
  };
}

/** Criteria a current verdict on this PR calls unmet, eight at most plus a count of the rest. */
function unmetCriteria(pr: Record<string, unknown>): unknown[] {
  if (Array.isArray(pr['unmet'])) return pr['unmet'];
  const all = (Array.isArray(pr['verdicts']) ? pr['verdicts'] : []).flatMap((v) =>
    isRecord(v) && v['verdict'] === 'unmet' && v['stale'] !== true ? [v['ac']] : [],
  );
  return all.length > 8 ? [...all.slice(0, 8), `(+${all.length - 8} more)`] : all;
}

/** Read current directives and standing task holds without the retired history. */
export const HOLD_CHECK_BRIEF = 'cleo session board --cursor rules';

/**
 * The one warning resume, briefing and board put beside a saved action (T15916).
 *
 * @param count - How many a read left out.
 * @param read - The command, or the field that names it, which lists them.
 * @param foreign - How many of them other sessions left at their end (T16129).
 * @returns The warning.
 */
export function holdsWarning(count: number, read: string, foreign = 0): string {
  const whose = foreign ? ` (${foreign} from other sessions)` : '';
  return `${count} STOP or HOLD did not fit${whose}. Run ${read} before acting.`;
}

/**
 * Shrink a briefing's resume section to the part that always fits (T16129): the holds and
 * rules of the owner and the lead, how many others were left out with the command that lists
 * them, and the next action. Holds other sessions left go first, oldest first, and are counted.
 */
function fitResumeCore(
  data: Record<string, unknown>,
  anchors: Record<string, unknown>,
  read: string,
  over: () => boolean,
) {
  const directives = anchors['directives'];
  if (over() && isRecord(directives) && Array.isArray(directives['current'])) {
    const rows = [...directives['current']];
    const {
      holds = 0,
      others = 0,
      foreign = 0,
    } = isRecord(directives['omitted']) ? directives['omitted'] : {};
    let dropped = 0;
    while (over()) {
      const oldest = rows.findIndex(
        (d) => isRecord(d) && d['source'] === 'session-end' && !d['byLead'],
      );
      if (oldest < 0) break;
      rows.splice(oldest, 1);
      dropped++;
      const left = Number(holds) + dropped;
      anchors['directives'] = {
        ...directives,
        current: rows,
        omitted: {
          holds: left,
          others,
          foreign: Number(foreign) + dropped,
          read: HOLD_CHECK_BRIEF,
          warning: holdsWarning(left, HOLD_CHECK_BRIEF, Number(foreign) + dropped),
        },
      };
    }
  }
  if (over() && Array.isArray(anchors['roots'])) {
    anchors['rootsWithheld'] = { count: anchors['roots'].length, read };
    for (const key of ['roots', 'index', 'source', 'projectRoot', 'file', 'sha256'])
      Reflect.deleteProperty(anchors, key);
  }
  for (const key of ['knowledgeCoverage', 'sessionNotes', 'worktreeRecovery', 'unownedClaims'])
    if (over()) Reflect.deleteProperty(data, key);
  // The lastSession section command in _withheldFetch reads the rest.
  const last = data['lastSession'];
  if (over() && isRecord(last))
    data['lastSession'] = { endedAt: last['endedAt'], authority: last['authority'] };
}

/** A note preview in short. A hold is never cut, and any other cut is marked. */
function shortNoteText(note: Record<string, unknown>): unknown {
  const { text, handoffState, lead } = note;
  if (typeof text !== 'string' || handoffState === 'held' || text.length <= 200) return text;
  // A checkpoint preview opens with what was not verified and its blocker count.
  const opening = lead ? /^.*?\d+ blockers?\./s.exec(text)?.[0] : undefined;
  return `${opening && opening.length <= 200 ? opening : text.slice(0, 200)}…`;
}

/**
 * Shrink an over-budget briefing around its root records (T16096): evidence detail goes
 * first, then the note reads, then the checkpoint's detail. Only then does a root lose its
 * id, title, status and claim, from the last one, counted beside the command that prints
 * them all.
 */
function fitRootRecords(anchors: Record<string, unknown>, read: string, over: () => boolean) {
  if (!Array.isArray(anchors['roots'])) return;
  const roots = [...anchors['roots']];
  const reduce = (fit: (task: Record<string, unknown>) => Record<string, unknown>) => {
    if (!over()) return;
    for (const [i, entry] of roots.entries())
      if (isRecord(entry) && isRecord(entry['task']))
        roots[i] = { ...entry, task: fit(entry['task']) };
    anchors['roots'] = roots;
  };
  // An unmet verdict stays visible. Empty evidence and reviewer metadata do not.
  reduce(({ lastEvidence, linkedPrs, ...task }) => ({
    ...task,
    ...(lastEvidence != null && { lastEvidence }),
    ...(Array.isArray(linkedPrs) &&
      linkedPrs.length > 0 && {
        linkedPrs: linkedPrs.map((pr) =>
          isRecord(pr) && Array.isArray(pr['verdicts'])
            ? {
                ...pr,
                verdicts: pr['verdicts'].map((v) =>
                  isRecord(v) ? { ac: v['ac'], verdict: v['verdict'], stale: v['stale'] } : v,
                ),
              }
            : pr,
        ),
      }),
  }));
  reduce(({ id, title, status, stateClass, claim, linkedPrs }) => {
    const unmet = (Array.isArray(linkedPrs) ? linkedPrs : []).flatMap((pr) =>
      isRecord(pr) ? unmetCriteria(pr).map((ac) => `#${pr['prNumber']} ${ac}`) : [],
    );
    return { id, title, status, stateClass, claim, ...(unmet.length > 0 && { unmet }) };
  });
  // The resume section command in _withheldFetch lists every note read dropped here.
  if (over()) Reflect.deleteProperty(anchors, 'rootNotes');
  const continuation = anchors['continuation'];
  if (over() && isRecord(continuation) && isRecord(continuation['latestNote'])) {
    const note = continuation['latestNote'];
    const { source, at, ref, handoffState, actionPrStatus, lead, fetch } = note;
    const { unverified, lastVerified, unverifiedSave } = note;
    anchors['continuation'] = {
      ...continuation,
      latestNote: {
        source,
        at,
        ref,
        text: shortNoteText(note),
        handoffState,
        unverified,
        lastVerified,
        unverifiedSave,
        actionPrStatus,
        lead,
        fetch,
      },
    };
  }
  let count = 0;
  for (let i = roots.length - 1; i >= 0 && over(); i--) {
    const entry = roots[i];
    if (!isRecord(entry) || !('task' in entry)) continue;
    const { task: _task, ...reference } = entry;
    roots[i] = reference;
    anchors['rootsWithheld'] = { count: ++count, read };
  }
}

/** Put later note reads back only in spare space. Never trade a hold or a claim for a lookup. */
function restoreNewerRootReads(
  anchors: Record<string, unknown>,
  original: Record<string, unknown>,
  over: () => boolean,
) {
  const reads = original['rootNotes'];
  const before = original['continuation'];
  const after = anchors['continuation'];
  if (anchors['rootNotes'] || !isRecord(reads) || !Array.isArray(reads['items'])) return;
  const note = isRecord(before) && before['latestNote'];
  const latest = isRecord(after) && after['latestNote'];
  if (!isRecord(note) || !isRecord(latest)) return;
  const ids = note['newerRootTaskIds'];
  if (!Array.isArray(ids) || !ids.length) return;
  if (!latest['newerRootTaskIds']) {
    latest['newerRootTaskIds'] = ids;
    if (over()) {
      Reflect.deleteProperty(latest, 'newerRootTaskIds');
      return;
    }
  }
  const newer = new Set(ids);
  const items = reads['items'].filter(
    (item) => isRecord(item) && isRecord(item['params']) && newer.has(item['params']['taskId']),
  );
  if (items.length !== newer.size) return;
  const omitted = reads['items'].length - items.length;
  anchors['rootNotes'] = omitted ? { ...reads, items, omitted } : reads;
  if (over()) Reflect.deleteProperty(anchors, 'rootNotes');
}

function handoffPreview(handoff: Record<string, unknown>) {
  const { note, noteChars, nextAction, nextActionChars, continuation, openBlockers } = handoff;
  const clip = (v: unknown) =>
    typeof v === 'string' && v.length > 140 ? v.slice(0, 139) + '…' : v;
  const first = (rows: unknown) => (Array.isArray(rows) ? rows.slice(0, 2).map(clip) : undefined);
  return {
    note: clip(note),
    noteChars,
    nextAction: clip(nextAction),
    actionPrStatus: handoff['actionPrStatus'],
    nextActionChars,
    nextActionTruncation: handoff['nextActionTruncation'],
    continuation: isRecord(continuation)
      ? {
          nextActions: first(continuation['nextActions']),
          blockers: first(continuation['blockers']),
        }
      : continuation,
    openBlockers: first(openBlockers),
    ...(Array.isArray(handoff['claimedTaskIdsAtEnd']) && {
      claimedTaskIdsAtEnd: handoff['claimedTaskIdsAtEnd'].slice(0, 8),
      claimCountAtEnd: handoff['claimedTaskIdsAtEnd'].length,
    }),
  };
}

// The chronological predecessor may be an empty worker. Point at the newest
// actionable project record independently of agent names and the session chain.
// Use the original workstreams because the inner cap may drop the whole row.
function projectHandoffRead(root: Record<string, unknown>) {
  const previous = root['previousSessionId'];
  const scope = root['scope'];
  if (!isRecord(root['briefing']) || !isRecord(scope)) return;
  const project = root['briefing']['projectHandoff'];
  const epic = scope['rootTaskId'] ?? scope['epicId'];
  if (scope['type'] !== 'global' && (scope['type'] !== 'epic' || typeof epic !== 'string' || !epic))
    return;
  if (typeof previous !== 'string' || !isRecord(project) || !Array.isArray(project['workstreams']))
    return;
  const written = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
  const anyWritten = (value: unknown) => Array.isArray(value) && value.some(written);
  for (const row of project['workstreams']) {
    if (!isRecord(row)) continue;
    if (scope['type'] === 'epic' && row['key'] !== `epic:${epic}`) continue;
    const sessionId = row['sessionId'];
    if (row['generatedContinuation'] === true) continue;
    const saved = row['continuation'];
    if (
      !written(row['nextAction']) &&
      !(isRecord(saved) && (anyWritten(saved['nextActions']) || anyWritten(saved['blockers'])))
    )
      continue;
    // Never interpolate arbitrary stored text or silently pick an older substitute.
    if (
      typeof sessionId !== 'string' ||
      sessionId === previous ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(sessionId)
    )
      return;
    return {
      cli: `cleo session show ${sessionId} --include debrief`,
      mcp: { name: 'cleo_session_show', arguments: { sessionId, include: 'debrief' } },
    };
  }
  return undefined;
}

/** Keep the lead's instructions ahead of the historical knowledge report (T15369). */
function reserveBriefing(root: Record<string, unknown>, paths: string[], trimmed: string[]) {
  if (isRecord(root['worktreeRecovery'])) paths.push('/worktreeRecovery');
  // Bounded where the briefing reads them (T16411).
  if (isRecord(root['sessionNotes'])) paths.push('/sessionNotes');
  if (isRecord(root['savedStates'])) paths.push('/savedStates');
  const resume = root['resume'];
  if (isRecord(resume) && Array.isArray(resume['ready'])) {
    // Match ResumeSummary's ten IDs. open.ready and next carry the total and board command.
    if (resume['ready'].length > 10) {
      resume['ready'] = resume['ready'].slice(0, 10);
      trimmed.push('/resume/ready');
    }
    paths.push('/resume/ready');
  }
  const protect = (key: string, value: unknown) => {
    root[key] = value;
    paths.push('/' + key);
    trimmed.push('/' + key);
  };
  // Remove only anonymous copies of a queue already carried by a writer.
  // Otherwise halving the workstream array can keep only empty recent sessions.
  const project = root['projectHandoff'];
  if (isRecord(project) && Array.isArray(project['workstreams'])) {
    const rows = project['workstreams'];
    const queues = new Set<string>();
    for (const row of rows) {
      if (
        isRecord(row) &&
        (row['nextAction'] || row['continuation']) &&
        Array.isArray(row['openBlockers']) &&
        row['openBlockers'].length === 0 &&
        Array.isArray(row['nextSuggested'])
      )
        queues.add(JSON.stringify(row['nextSuggested']));
    }
    const kept = rows.filter((row) => {
      if (!isRecord(row)) return true;
      const {
        key,
        sessionId,
        endedAt,
        nextSuggested,
        openBlockers,
        tasksCompleted,
        agent,
        lastTask,
        note,
        nextAction,
        ...extra
      } = row;
      return !(
        typeof sessionId === 'string' &&
        key === 'session:' + sessionId &&
        typeof endedAt === 'string' &&
        agent === null &&
        lastTask === null &&
        note === null &&
        nextAction === null &&
        Array.isArray(openBlockers) &&
        openBlockers.length === 0 &&
        Array.isArray(tasksCompleted) &&
        tasksCompleted.length === 0 &&
        Object.keys(extra).length === 0 &&
        queues.has(JSON.stringify(nextSuggested))
      );
    });
    if (kept.length < rows.length) {
      root['projectHandoff'] = { ...project, workstreams: kept, truncated: true };
      trimmed.push('/projectHandoff/workstreams');
    }
  }
  const unowned = root['unownedClaims'];
  if (isRecord(unowned) && Array.isArray(unowned['items'])) {
    protect('unownedClaims', { ...unowned, items: unowned['items'].slice(0, 1) });
  }
  const last = root['lastSession'];
  if (last === null) paths.push('/lastSession');
  if (isRecord(last) && isRecord(last['handoff'])) {
    protect('lastSession', {
      endedAt: last['endedAt'],
      authority: 'historical',
      handoff: handoffPreview(last['handoff']),
    });
  }
  const coverage = root['knowledgeCoverage'];
  if (isRecord(coverage)) {
    const { status, reasonCount, evidenceCount, detailsCommand } = coverage;
    protect('knowledgeCoverage', { status, reasonCount, evidenceCount, detailsCommand });
  }
  // Keep rules and their fetch commands together. A partial rule can reverse its meaning.
  for (const key of ['lessons', 'currentGuidance']) {
    const rows = root[key];
    if (Array.isArray(rows) && !rows.length) Reflect.deleteProperty(root, key);
    if (!Array.isArray(rows) || !isRecord(rows[0])) continue;
    const first = rows[0];
    if (jsonBytes(rows) <= 384) {
      paths.push('/' + key);
    } else if (jsonBytes(first) <= 384) {
      protect(key, [first]);
    } else {
      const { id, scope, _next } = first;
      if (isRecord(_next) && jsonBytes({ id, scope, _next }) <= 384)
        protect(key, [{ id, scope, _next }]);
    }
  }
}

/**
 * Cut a default envelope's `data` payload to a byte cap, disclosing every cut.
 *
 * A payload at or under the cap is returned as-is (same reference). Otherwise a
 * deep copy is shortened, largest value first, until it fits. Fields outside
 * {@link MVI_TRUTH_FIELDS} go first while they alone hold the excess; past that
 * the largest value anywhere is cut; when even that
 * cannot fit, the payload is reduced to its disclosure alone. A cut object
 * payload gains `_truncated: true` and `_capped` ({@link EnvelopeCapMarker});
 * any other payload is wrapped as `{ _truncated, _capped, value }`.
 *
 * @param data - The envelope's `data` payload.
 * @param options - The full-view command and optional cap.
 * @returns The (possibly cut) payload and its sizes.
 *
 * @example
 * ```ts
 * const { data } = capEnvelopeData(briefing, { fullView: 'cleo briefing --full' });
 * ```
 *
 * @task T15046
 */
export function capEnvelopeData(data: unknown, options: EnvelopeCapOptions): EnvelopeCapResult {
  const capBytes = options.capBytes ?? ENVELOPE_DATA_BYTE_CAP;
  const read = isRecord(data) ? projectHandoffRead(data) : undefined;
  if (read && isRecord(data)) data = { ...data, projectHandoffRead: read };
  const originalBytes = jsonBytes(data);
  if (originalBytes <= capBytes) {
    return { data, capped: false, originalBytes, bytes: originalBytes };
  }
  const root: Record<string, unknown> = isRecord(data)
    ? (structuredClone(data) as Record<string, unknown>)
    : { value: structuredClone(data) };
  const reserve = reserveResume(root, capBytes);
  const trimmed: string[] = reserve.trimmed ? [reserve.trimmed] : [];
  const debrief = root['handoff'];
  if (isRecord(debrief)) {
    // A long note must shrink before a short continuation, regardless of key order.
    reserve.paths.push('/sessionId', '/handoff/actionPrStatus');
    const preview = handoffPreview(debrief);
    for (const key of ['continuation', 'nextAction'] as const) {
      if (debrief[key] == null) continue;
      if (jsonBytes(debrief[key]) > capBytes / 2) {
        debrief[key] = preview[key];
        trimmed.push('/handoff/' + key);
      }
      reserve.paths.push('/handoff/' + key);
    }
  }
  const session = root['session'];
  if (typeof root['hasActiveSession'] === 'boolean' && isRecord(session)) {
    // Drop serialized history atomically. A shortened JSON string cannot be replayed.
    for (const key of ['debriefJson', 'handoffJson']) {
      if (typeof session[key] !== 'string') continue;
      Reflect.deleteProperty(session, key);
      trimmed.push('/session/' + key);
    }
    reserve.paths.push(
      '/hasActiveSession',
      '/bindingSource',
      '/unbound',
      '/overrideCount',
      '/memory',
      '/session/id',
      '/session/status',
      '/session/taskWork',
      '/taskWork/currentTask',
    );
  }
  if ('lastSession' in root) {
    reserveBriefing(root, reserve.paths, trimmed);
  }
  const disclosure = {
    _truncated: true,
    _capped: {
      capBytes,
      originalBytes,
      trimmed: ['/'],
      trimmedCount: 1,
      fullView: options.fullView,
    },
  };
  // Session start embeds a briefing and a separate, sometimes different predecessor.
  if (isRecord(root['briefing'])) {
    const prior = root['previousDebrief'];
    const handoff = isRecord(prior) ? prior['handoff'] : root['previousHandoff'];
    if (isRecord(handoff)) {
      const preview = handoffPreview(handoff);
      const key = isRecord(prior) ? 'previousDebrief' : 'previousHandoff';
      root[key] = isRecord(prior) ? { handoff: preview } : preview;
      trimmed.push('/' + key);
      reserve.paths.push('/' + key);
    }
    if (read) reserve.paths.push('/projectHandoffRead');
    // Only the essential receipt competes with the briefing. The outer pass trims the rest.
    reserve.paths.push('/id', '/sessionId', '/previousSessionId', '/boundTo', '/exportCommand');
    const receipt = Object.fromEntries(reserve.paths.map((path) => [path, root[path.slice(1)]]));
    // Charge the actual minimal outer receipt before fitting the inner board.
    const overhead = jsonBytes({ ...receipt, briefing: null, ...disclosure }) - jsonBytes(null);
    root['briefing'] = capEnvelopeData(root['briefing'], {
      fullView: 'cleo briefing --full',
      capBytes: Math.max(1024, capBytes - overhead),
    }).data;
    trimmed.push('/briefing');
    reserve.paths.push('/briefing');
  }
  const trimmedPaths = new Set<string>(trimmed);
  const marker: EnvelopeCapMarker = {
    capBytes,
    originalBytes,
    trimmed,
    trimmedCount: trimmed.length,
    fullView: options.fullView,
  };
  const stamped = (): Record<string, unknown> => ({ ...root, _truncated: true, _capped: marker });
  const unprotectedBytes = (): number =>
    Object.keys(root)
      .filter(
        (k) => !MVI_TRUTH_FIELDS.includes(k) && !reserve.paths.some((p) => p.split('/')[1] === k),
      )
      .reduce((sum, k) => sum + jsonBytes(root[k]), 0);

  // Each pass halves one value, so the loop is bounded by the payload's size.
  for (let pass = 0; pass < 10_000; pass++) {
    const excess = jsonBytes(stamped()) - capBytes;
    if (excess <= 0) break;
    const candidates: Candidate[] = [];
    collect(root, '', false, null, '', candidates);
    // Unprotected fields go first only while cutting them alone can fit the
    // payload; otherwise the largest contributor is cut, wherever it sits.
    const eligible = reserve.paths.length
      ? candidates.filter(
          (c) =>
            !reserve.paths.some(
              (p) => c.path === p || c.path.startsWith(p + '/') || p.startsWith(c.path + '/'),
            ),
        )
      : candidates;
    const unprotected = eligible.filter((c) => !c.protectedField);
    const pool = unprotected.length > 0 && unprotectedBytes() > excess ? unprotected : eligible;
    if (pool.length === 0) break;
    const largest = pool.reduce((a, b) => (b.size > a.size ? b : a));
    shorten(largest);
    trimmedPaths.add(largest.path);
    if (!trimmed.includes(largest.path) && trimmed.length < MAX_TRIMMED_PATHS) {
      trimmed.push(largest.path);
    }
    marker.trimmedCount = trimmedPaths.size;
  }

  let result = stamped();
  if (jsonBytes(result) > capBytes) {
    // Keep the entry point even if thousands of tiny siblings cannot shrink.
    const essential: Record<string, unknown> = {};
    for (const path of reserve.paths) {
      const [, key, child] = path.split('/');
      if (!key) continue;
      const source = root[key];
      if (child && isRecord(source)) {
        essential[key] ??= {};
        const nested = essential[key] as Record<string, unknown>;
        nested[child] = source[child];
      } else essential[key] = source;
    }
    const minimal: Record<string, unknown> = { ...essential, ...disclosure };
    const summary = isRecord(essential['resume']) ? essential['resume'] : essential;
    const anchors = summary['projectAnchors'];
    // The two-level fallback above copies the whole nested checkpoint. A partial list of
    // claims or PR heads would be misleading, so keep only the exact read in this preview.
    const checkpoint = summary['leadCheckpoint'];
    if (isRecord(checkpoint) && isRecord(checkpoint['recovery'])) {
      checkpoint['recovery'] = { read: checkpoint['recovery']['read'] };
    }
    // Try exact memory links before discarding every root task. If they don't
    // buy enough space, keep the original previews for the fallback below.
    const links: Record<string, unknown> = {};
    if ('lastSession' in essential && jsonBytes(minimal) > capBytes) {
      for (const key of ['lessons', 'currentGuidance']) {
        const rows = essential[key];
        if (!Array.isArray(rows) || !isRecord(rows[0])) continue;
        const { id, scope, _next } = rows[0];
        if (isRecord(_next)) links[key] = [{ id, scope, _next }];
      }
      if (jsonBytes({ ...minimal, ...links }) <= capBytes) Object.assign(minimal, links);
    }
    const over = () => jsonBytes(minimal) > capBytes;
    const original = 'lastSession' in essential && isRecord(anchors) ? { ...anchors } : null;
    // All plan lines but the first give way before a root record, that one before a hold or a
    // rule, and the goal never does (T16615). What still fits comes back below.
    const plans = summary['plans'];
    const planLines = isRecord(plans) && Array.isArray(plans['lines']) ? plans['lines'] : [];
    // The goal and step of the first plan go before its line, and never stand without it (T16683).
    const showPlans = (lines: unknown[], whole = lines.length > 0) => {
      if (!isRecord(plans)) return;
      const { current, ...rest } = plans;
      summary['plans'] = { ...rest, ...(whole && current !== undefined && { current }), lines };
    };
    if (over()) showPlans(planLines.slice(0, 1));
    if (over()) showPlans(planLines.slice(0, 1), false);
    if (original && isRecord(anchors)) fitRootRecords(anchors, options.fullView, over);
    // Fall back to exact references before giving up job holds or ownership.
    if ('lastSession' in essential && jsonBytes(minimal) > capBytes) {
      Object.assign(minimal, links);
      if (jsonBytes(minimal) > capBytes) {
        for (const key of ['lessons', 'currentGuidance']) {
          if (key in essential) {
            disclosure._capped.trimmed.push('/' + key);
            Reflect.deleteProperty(minimal, key);
          }
        }
        disclosure._capped.trimmedCount = disclosure._capped.trimmed.length;
      }
    }
    // The rows below can carry a hold, so the last plan line goes first.
    if (over()) showPlans([]);
    if (over()) Reflect.deleteProperty(summary, 'plans');
    const jobs = summary['registeredJobs'];
    if (isRecord(jobs) && Array.isArray(jobs['preview']) && jsonBytes(minimal) > capBytes) {
      jobs['preview'] = [];
      jobs['truncated'] = true;
    }
    // The count and the command that lists the rest stay.
    for (const [key, rows] of [
      ['unknownHolders', 'holders'],
      ['crashedSessions', 'sessions'],
    ] as const) {
      const group = summary[key];
      if (isRecord(group) && jsonBytes(minimal) > capBytes) group[rows] = [];
    }
    if (original && isRecord(anchors)) {
      fitResumeCore(minimal, anchors, options.fullView, over);
      restoreNewerRootReads(anchors, original, over);
    }
    const views = planLines.map((_, i) => ({ shown: planLines.length - i, whole: true }));
    for (const { shown, whole } of [
      ...views,
      { shown: Math.min(1, planLines.length), whole: false },
      { shown: 0, whole: false },
    ]) {
      const before = summary['plans'];
      showPlans(planLines.slice(0, shown), whole);
      if (!over()) break;
      if (before === undefined) Reflect.deleteProperty(summary, 'plans');
      else summary['plans'] = before;
    }
    result = jsonBytes(minimal) <= capBytes ? minimal : disclosure;
  }
  return { data: result, capped: true, originalBytes, bytes: jsonBytes(result) };
}

/** Omit repeated empty evidence pairs in a capped start receipt without changing shared tasks. */
export function compactEmptyRootEvidence(resume: unknown) {
  if (!isRecord(resume)) return;
  const anchors = resume['projectAnchors'];
  if (!isRecord(anchors) || !Array.isArray(anchors['roots'])) return;
  const compact = (entry: unknown) => {
    if (!isRecord(entry) || !isRecord(entry['task'])) return entry;
    const { lastEvidence, linkedPrs, ...task } = entry['task'];
    if (lastEvidence !== null || !Array.isArray(linkedPrs) || linkedPrs.length) return entry;
    return { ...entry, task };
  };
  const roots = anchors['roots'].map(compact);
  return {
    ...resume,
    projectAnchors: { ...anchors, roots, continuation: compact(anchors['continuation']) },
  };
}

/** Restore the latest author's whole change list independently of the step preview. */
export function writtenInstructions(original: unknown, projected: Record<string, unknown>) {
  if (!isRecord(original)) return;
  const source = isRecord(original['briefing']) ? original['briefing'] : original;
  const latest = source['lastSession'];
  const visible = projected['lastSession'];
  if (!isRecord(latest) || !isRecord(visible) || latest['endedAt'] !== visible['endedAt']) return;
  const saved = latest['handoff'];
  const shown = visible['handoff'];
  if (!isRecord(saved) || !isRecord(shown)) return;
  const full = saved['continuation'];
  const preview = shown['continuation'];
  if (!isRecord(full) || !isRecord(preview) || 'changedWork' in preview) return;
  const { changedWork } = full;
  if (!Array.isArray(changedWork) || !changedWork.length) return;
  return { ...visible, handoff: { ...shown, continuation: { ...preview, changedWork } } };
}

/** Earlier writers recorded an input position, before blanks and duplicates
 * were removed. Only the first cut was identified. A retained position cannot
 * be later than that input position. Never assign a cut to an unrelated step.
 * @internal
 */
export function retainedActionReceipt<T>(receipt: T, actions: unknown): T | undefined {
  if (
    !receipt ||
    typeof receipt !== 'object' ||
    'steps' in receipt ||
    !('step' in receipt) ||
    typeof receipt.step !== 'number' ||
    !Array.isArray(actions)
  )
    return receipt;
  const input = receipt.step;
  const candidates: number[] = [];
  for (let i = 0; i < input && i < actions.length; i++) {
    const step = actions[i];
    if (typeof step === 'string' && step.length >= 490 && step.length <= 500)
      candidates.push(i + 1);
  }
  // Lost inputs cannot be reconstructed. Let the reader flag all plausible
  // steps as possibly clipped when the exact one cannot be established.
  if (candidates.length !== 1) return undefined;
  const step = candidates[0]!;
  return step === input
    ? receipt
    : {
        ...receipt,
        step,
        warning: `Step ${step} was shortened. Check the saved evidence before acting.`,
      };
}

/** Keep a shortening warning inseparable from its historical step, even
 * when the caller projects only the step list. A fetch returns the stored
 * evidence, which may itself have been clipped by the original writer.
 * @internal
 */
export function displayedSteps<T>(
  row: { sessionId?: unknown; nextAction?: unknown; nextActionTruncation?: T },
  steps: unknown,
  compact = false,
) {
  const nextActionTruncation = retainedActionReceipt(row.nextActionTruncation, steps);
  const marker = isRecord(nextActionTruncation) ? nextActionTruncation : undefined;
  const hint = typeof row.nextAction === 'string' ? row.nextAction : undefined;
  const source =
    typeof row.sessionId === 'string' && /^[\w-]+$/.test(row.sessionId)
      ? 'cleo session status --session ' + row.sessionId + ' --full'
      : 'cleo briefing inject --section projectHandoff --full';
  const actions = Array.isArray(steps) && steps.length ? steps : undefined;
  const nextActions = actions?.map((step: string, index: number) => {
    if (typeof step !== 'string') return step;
    const n = index + 1;
    const entries = marker?.['steps'];
    const entry = Array.isArray(entries)
      ? entries.find((item) => isRecord(item) && item['step'] === n)
      : marker?.['step'] === n
        ? marker
        : undefined;
    const original =
      typeof entry?.['originalChars'] === 'number' ? entry['originalChars'] : undefined;
    // Reading an old continuation trims trailing spaces after its original cut.
    // With a complete receipt, only the listed positions were clipped.
    // Longer steps were never bounded by the 500-character writer.
    if (
      !original &&
      (Array.isArray(entries) || marker?.['count'] === 1 || step.length < 490 || step.length > 500)
    )
      return step;
    if (
      !index &&
      hint &&
      hint.trim().length > step.length &&
      hint.startsWith(step) &&
      (!original || original === hint.length)
    )
      return hint;
    const status = original ? 'clipped' : 'possibly clipped';
    return compact
      ? `[step ${n} ${status}. Check ${source}]`
      : step +
          ` [${status}: ${step.length}${original ? ' of ' + original : ''} characters. Check ${source}]`;
  });
  const match = hint
    ? actions?.findIndex((step) => step === hint || step === hint.trim())
    : undefined;
  const nextAction = match !== undefined && match >= 0 ? nextActions?.[match] : hint;
  return { nextAction, nextActions, nextActionTruncation };
}

/**
 * Prefer an earlier blocker. When the last writer left no steps, also
 * consider the newest earlier ordered plan. Neither is present authority.
 * @param original - The unabridged briefing or session start receipt.
 * @param projected - The compact briefing with recovery links.
 * @returns The earlier writer's whole instructions, if available.
 * @task T15409
 */
export function historicalHandoffPreview(
  original: unknown,
  projected: Record<string, unknown>,
  compact = false,
) {
  if (!isRecord(original)) return;
  const source = isRecord(original['briefing']) ? original['briefing'] : original;
  const project = source['projectHandoff'];
  const last = projected['lastSession'];
  if (
    !isRecord(last) ||
    typeof last['endedAt'] !== 'string' ||
    !isRecord(project) ||
    !Array.isArray(project['workstreams'])
  )
    return;
  const end = Date.parse(last['endedAt']);
  const prior = project['workstreams'].find(
    (row) =>
      isRecord(row) &&
      row['generatedContinuation'] !== true &&
      typeof row['sessionId'] === 'string' &&
      typeof row['endedAt'] === 'string' &&
      Date.parse(row['endedAt']) < end &&
      isRecord(row['continuation']) &&
      Array.isArray(row['continuation']['blockers']) &&
      row['continuation']['blockers'].length > 0,
  );
  if (prior) {
    const { sessionId, note, continuation } = prior;
    const { changedWork } = continuation;
    const { nextActions, nextAction, nextActionTruncation } = displayedSteps(
      prior,
      continuation.nextActions,
      compact,
    );
    return {
      sessionId,
      note,
      nextAction,
      ...(nextActionTruncation ? { nextActionTruncation } : {}),
      actionPrStatus: prior['actionPrStatus'],
      blockers: [...continuation.blockers],
      ...(Array.isArray(nextActions) && nextActions.length
        ? {
            authority: 'historical',
            endedAt: prior['endedAt'],
            nextActions,
            changedWork,
            ...(!compact && Array.isArray(continuation.prHeads) && continuation.prHeads.length
              ? { prHeads: continuation.prHeads }
              : {}),
          }
        : {}),
    };
  }
  const latest = source['lastSession'];
  const handoff = isRecord(latest) ? latest['handoff'] : undefined;
  if (!isRecord(handoff) || handoff['nextAction']) return;
  const saved = handoff['continuation'];
  if (
    isRecord(saved) &&
    [saved['nextActions'], saved['blockers']].some((items) => Array.isArray(items) && items.length)
  )
    return;
  for (const row of project['workstreams']) {
    if (
      !isRecord(row) ||
      row['generatedContinuation'] === true ||
      typeof row['sessionId'] !== 'string' ||
      !row['sessionId'] ||
      typeof row['endedAt'] !== 'string' ||
      !(Date.parse(row['endedAt']) < end)
    )
      continue;
    const steps = row['continuation'];
    const {
      nextActions: plan,
      nextAction: hint,
      nextActionTruncation,
    } = displayedSteps(row, isRecord(steps) ? steps['nextActions'] : undefined, compact);
    const nextActions = plan ?? (typeof hint === 'string' && hint.trim() ? [hint] : undefined);
    if (!nextActions) continue;
    return {
      authority: 'historical',
      sessionId: row['sessionId'],
      endedAt: row['endedAt'],
      note: row['note'],
      ...(nextActionTruncation ? { nextActionTruncation } : {}),
      actionPrStatus: row['actionPrStatus'] ?? 'unknown',
      nextActions,
      changedWork: isRecord(steps) ? steps['changedWork'] : undefined,
      ...(!compact && isRecord(steps) && Array.isArray(steps['prHeads']) && steps['prHeads'].length
        ? { prHeads: steps['prHeads'] }
        : {}),
      blockers: [],
    };
  }
  return undefined;
}
