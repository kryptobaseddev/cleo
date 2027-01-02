/**
 * Shared row <-> domain conversion functions for SQLite store modules.
 *
 * Eliminates duplication across sqlite-data-accessor.ts, tasks-sqlite.ts,
 * and session-store.ts.
 */

import type {
  AcceptanceGate,
  AcceptanceItem,
  AcRow,
  Session,
  SessionScope,
  SessionStats,
  Task,
  TaskKind,
  TaskPriority,
  TaskScope,
  TaskSeverity,
  TaskSize,
  TaskStatus,
  TaskText,
  TaskType,
} from '@cleocode/contracts';
import { acItemToText } from '../tasks/ac-identity.js';
import { safeParseJson, safeParseJsonArray } from './parsers.js';
import type { SessionStatus } from './status-registry.js';
import { claimFromColumns, isLiveClaim } from './task-claim.js';
import type { NewTaskRow, SessionRow, TaskRow } from './tasks-schema.js';

// ─── Acceptance gate guard (T15077) ──────────────────────────────────────────
//
// Every task read validates its stored acceptance. Building the canonical
// `acceptanceGateSchema` (`@cleocode/contracts/acceptance-gate-schema`) for
// that loaded zod and the contracts schema modules (about 75 modules) on every
// `show`, `find` and `current` of a store holding a structured gate. The
// guard below applies the same rules without zod, in this module so the read
// path gains no module; `__tests__/zod-free-guards.test.ts` holds it to the
// schema. Writes still validate through the schema.

type Fields = Record<string, unknown>;
type Rule = (value: unknown) => boolean;

/** A JSON object: zod's `z.object` rejects arrays and null. */
function isObject(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isString: Rule = (value) => typeof value === 'string';
const nonEmpty: Rule = (value) => typeof value === 'string' && value.length > 0;
const isBoolean: Rule = (value) => typeof value === 'boolean';
/** `z.number().int()`: zod 4 treats `int` as a safe integer. */
const isInt: Rule = (value) => typeof value === 'number' && Number.isSafeInteger(value);
const nonNegativeInt: Rule = (value) => isInt(value) && (value as number) >= 0;
const positiveInt: Rule = (value) => isInt(value) && (value as number) > 0;
const oneOf =
  (...options: readonly string[]): Rule =>
  (value) =>
    typeof value === 'string' && options.includes(value);
const arrayOf =
  (item: Rule, min = 0): Rule =>
  (value) =>
    Array.isArray(value) && value.length >= min && value.every(item);
/** `z.record(z.string(), z.string())`. */
const stringRecord: Rule = (value) =>
  isObject(value) && Object.values(value).every((entry) => typeof entry === 'string');
const matching =
  (pattern: RegExp): Rule =>
  (value) =>
    typeof value === 'string' && pattern.test(value);
/** `z.string().url()` in zod 4: the trimmed string parses as a URL. */
const isUrl: Rule = (value) => {
  if (typeof value !== 'string') return false;
  try {
    new URL(value.trim());
    return true;
  } catch {
    return false;
  }
};

/** Every rule holds; an optional field may be absent (undefined). */
function fieldsMatch(
  record: Fields,
  required: Readonly<Record<string, Rule>>,
  optional: Readonly<Record<string, Rule>>,
): boolean {
  for (const [key, rule] of Object.entries(required)) if (!rule(record[key])) return false;
  for (const [key, rule] of Object.entries(optional)) {
    if (record[key] !== undefined && !rule(record[key])) return false;
  }
  return true;
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHA256_HEX = /^[0-9a-f]{64}$/i;

/** `gateBaseSchema`. */
const BASE_REQUIRED = { description: nonEmpty };
const BASE_OPTIONAL = {
  req: isString,
  advisory: isBoolean,
  timeoutMs: positiveInt,
  repo: matching(REPO),
};

/** `fileAssertionSchema`. */
const isFileAssertion: Rule = (value) => {
  if (!isObject(value)) return false;
  switch (value.type) {
    case 'exists':
    case 'absent':
    case 'nonEmpty':
      return true;
    case 'maxBytes':
    case 'minBytes':
      return nonNegativeInt(value.value);
    case 'contains':
      return isString(value.value);
    case 'matches':
      return fieldsMatch(value, { regex: nonEmpty }, { flags: isString });
    case 'sha256':
      return typeof value.value === 'string' && value.value.length === 64;
    default:
      return false;
  }
};

/** Required and optional fields of each gate variant, beyond the base. */
const VARIANTS: Readonly<
  Record<
    AcceptanceGate['kind'],
    { required: Readonly<Record<string, Rule>>; optional: Readonly<Record<string, Rule>> }
  >
> = {
  test: {
    required: { command: nonEmpty, expect: oneOf('pass', 'exit0') },
    optional: {
      args: arrayOf(isString),
      minCount: nonNegativeInt,
      cwd: isString,
      env: stringRecord,
      envKeys: arrayOf(matching(ENV_KEY)),
    },
  },
  file: {
    required: { assertions: arrayOf(isFileAssertion, 1) },
    optional: { path: nonEmpty, attachmentSha256: matching(SHA256_HEX) },
  },
  command: {
    required: { cmd: nonEmpty },
    optional: {
      args: arrayOf(isString),
      exitCode: isInt,
      stdoutMatches: isString,
      stderrMatches: isString,
      cwd: isString,
      env: stringRecord,
      envKeys: arrayOf(matching(ENV_KEY)),
    },
  },
  lint: {
    required: {
      tool: oneOf('biome', 'eslint', 'tsc', 'prettier', 'rustc', 'clippy'),
      expect: oneOf('clean', 'noErrors'),
    },
    optional: { args: arrayOf(isString), cwd: isString },
  },
  http: {
    required: {
      url: isUrl,
      status: (value) => isInt(value) && (value as number) >= 100 && (value as number) <= 599,
    },
    optional: {
      method: oneOf('GET', 'HEAD', 'POST', 'PUT', 'DELETE'),
      bodyMatches: isString,
      headers: stringRecord,
      startCommand: isString,
      startupDelayMs: nonNegativeInt,
    },
  },
  manual: {
    required: { prompt: nonEmpty },
    optional: { verdicts: arrayOf(oneOf('pass', 'fail', 'warn')) },
  },
};

/**
 * Whether `value` is a valid acceptance gate under `acceptanceGateSchema`,
 * checked without zod. Unknown keys are allowed, as the schema's
 * `z.object` allows them.
 *
 * @param value - A parsed stored acceptance item.
 * @returns True when the schema would accept it.
 */
export function isStoredAcceptanceGate(value: unknown): value is AcceptanceGate {
  if (!isObject(value) || typeof value.kind !== 'string') return false;
  if (!Object.hasOwn(VARIANTS, value.kind)) return false;
  const variant = VARIANTS[value.kind as AcceptanceGate['kind']];
  return (
    fieldsMatch(value, BASE_REQUIRED, BASE_OPTIONAL) &&
    fieldsMatch(value, variant.required, variant.optional)
  );
}

/**
 * Whether one stored item is valid under the canonical `acceptanceItemSchema`
 * union, checked without zod (T15077): a string is valid when it is non-blank
 * after trimming, a gate object when {@link isStoredAcceptanceGate} accepts it.
 */
function isStoredAcceptanceItem(item: unknown): item is AcceptanceItem {
  if (typeof item === 'string') return item.trim().length > 0;
  return isStoredAcceptanceGate(item);
}

// Validate with the canonical stored union, but retain the original values.
// Parsing acceptanceItemSchema directly trims strings and strips object keys.
function isStoredAcceptance(value: unknown): value is NonNullable<Task['acceptance']> {
  return Array.isArray(value) && value.every(isStoredAcceptanceItem);
}

/** The free-text columns of a task row (T15079); omitted columns on summary rows read as empty (T15805). */
type TaskTextRow = Pick<TaskRow, 'id'> &
  Partial<
    Pick<TaskRow, 'description' | 'notesJson' | 'acceptanceJson' | 'filesJson' | 'verificationJson'>
  >;

/**
 * Full or summary database task row accepted by {@link rowToTask} (T15805).
 * Summary projections omit large text columns without allocating a merged copy per row.
 */
export type SummaryTaskRow = Omit<
  TaskRow,
  'description' | 'notesJson' | 'acceptanceJson' | 'filesJson' | 'verificationJson'
> &
  Partial<
    Pick<TaskRow, 'description' | 'notesJson' | 'acceptanceJson' | 'filesJson' | 'verificationJson'>
  >;

/** The child a parent's "Complete child T1: title" criterion stands for, or undefined. */
export function childOfText(text: string): string | undefined {
  return /^Complete child (\S+): /.exec(text)?.[1];
}

/**
 * A task's acceptance text as its criterion rows say it (T16188): the rows in
 * order, then what the text names and no row holds, unless `gone` says that
 * criterion was removed. The text is one field, so after a sync it can name
 * fewer criteria than there are rows.
 *
 * @param stored - The acceptance text as stored.
 * @param rows - The task's criterion rows, by ordinal.
 * @param gone - Whether a criterion the text names was removed; none by default.
 * @returns The items; `stored` itself when it already says so, or when a row cannot be read.
 */
export function acceptanceOfRows(
  stored: readonly AcceptanceItem[],
  rows: ReadonlyArray<Pick<AcRow, 'text' | 'kind' | 'sourceKey'>>,
  gone: (item: AcceptanceItem) => boolean = () => false,
): readonly AcceptanceItem[] {
  const texts = stored.map(acItemToText);
  const items: AcceptanceItem[] = [];
  for (const row of rows) {
    const isGate = row.kind === 'evidence_bound';
    const named = stored.find(
      (x, i) => texts[i] === row.text && (typeof x === 'object') === isGate,
    );
    const item: unknown = named ?? (isGate ? safeParseJson(row.text) : row.text);
    if (!isStoredAcceptanceItem(item)) return stored;
    items.push(item);
  }
  const held = new Set(rows.map((row) => row.text));
  const keys = new Set(rows.map((row) => row.sourceKey));
  for (const item of stored) {
    const text = acItemToText(item);
    // A child's line is held by its row under any title.
    if (held.has(text) || keys.has(`child:${childOfText(text)}`) || gone(item)) continue;
    items.push(item);
  }
  const same =
    items.length === stored.length && items.every((x, i) => acItemToText(x) === texts[i]);
  return same ? stored : items;
}

/**
 * A stored acceptance text as its items.
 *
 * @param text - The `acceptance_json` value; null reads as no criteria.
 * @returns The items, or undefined when the text is not valid acceptance.
 */
export function storedAcceptance(text: string | null): AcceptanceItem[] | undefined {
  const items: unknown = text === null ? [] : safeParseJson(text);
  return isStoredAcceptance(items) ? items : undefined;
}

/** Read stored acceptance without repairing or normalizing historical evidence. */
function readStoredAcceptance(row: TaskTextRow): Task['acceptance'] {
  if (row.acceptanceJson === null || row.acceptanceJson === undefined) return undefined;
  let parsed: unknown;
  let cause: unknown;
  try {
    parsed = JSON.parse(row.acceptanceJson);
  } catch (error) {
    cause = error;
  }
  if (cause === undefined && isStoredAcceptance(parsed)) return parsed;
  throw new Error(
    `Invalid stored acceptance for task ${row.id}`,
    cause === undefined ? undefined : { cause },
  );
}

/** The `claim` entry of a task record: `{ claim }` when leased, else `{}` (T12502). */
function claimEntry(row: SummaryTaskRow): Pick<Task, 'claim'> {
  const claim = claimFromColumns(row);
  return claim ? { claim } : {};
}

/**
 * The status a task reads with (T14268, owner decision D11230): a task that is
 * not settled or blocked is `active` exactly while it carries a live claim
 * lease, and `pending` otherwise, whatever the column says. Stored `active`
 * is retired: an older peer may still sync it, and it reads by the lease.
 */
function derivedStatus(row: SummaryTaskRow): TaskStatus {
  const stored = row.status as TaskStatus;
  if (stored !== 'pending' && stored !== 'active') return stored;
  return isLiveClaim(claimFromColumns(row)) ? 'active' : 'pending';
}

/**
 * The free text of a task row, parsed as {@link rowToTask} parses it (T15079).
 *
 * @param row - The row's id and free-text columns.
 * @returns Description, notes, acceptance, files and verification.
 */
export function taskTextFromRow(row: TaskTextRow): TaskText {
  return {
    description: row.description ?? '',
    notes: safeParseJsonArray(row.notesJson),
    // An explicit clear is a canonical empty array, not an omitted mutation.
    acceptance: readStoredAcceptance(row),
    files: safeParseJsonArray(row.filesJson),
    verification: row.verificationJson ? safeParseJson(row.verificationJson) : undefined,
  };
}

/** Convert a database TaskRow or summary projection row to a domain Task object. */
export function rowToTask(row: SummaryTaskRow): Task {
  const text = taskTextFromRow(row);
  return {
    id: row.id,
    title: row.title,
    status: derivedStatus(row),
    priority: row.priority as TaskPriority,
    type: (row.type as TaskType) ?? undefined,
    parentId: row.parentId ?? undefined,
    phase: row.phase ?? undefined,
    size: (row.size as TaskSize) ?? undefined,
    position: row.position ?? undefined,
    positionVersion: row.positionVersion ?? undefined,
    description: text.description,
    labels: safeParseJsonArray(row.labelsJson),
    notes: text.notes,
    acceptance: text.acceptance,
    files: text.files,
    depends: undefined, // Populated separately from task_dependencies
    origin: (row.origin as Task['origin']) ?? undefined,
    blockedBy: row.blockedBy ?? undefined,
    epicLifecycle: (row.epicLifecycle as Task['epicLifecycle']) ?? undefined,
    noAutoComplete: row.noAutoComplete ?? undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt ?? undefined,
    completedAt: row.completedAt ?? undefined,
    cancelledAt: row.cancelledAt ?? undefined,
    cancellationReason: row.cancellationReason ?? undefined,
    cancellationKind: row.cancellationKind ?? undefined,
    replacedBy: row.replacedBy ?? undefined,
    waitingOn: row.waitingOn ?? undefined,
    waitingFor: row.waitingFor ?? undefined,
    waitingUntil: row.waitingUntil ?? undefined,
    verification: text.verification,
    provenance:
      row.createdBy || row.modifiedBy || row.sessionId
        ? {
            createdBy: row.createdBy ?? null,
            modifiedBy: row.modifiedBy ?? null,
            sessionId: row.sessionId ?? null,
          }
        : undefined,
    pipelineStage: row.pipelineStage ?? undefined,
    assignee: row.assignee ?? undefined,
    // T12502: the agent claim lease — read-only here; taskToRow never writes it.
    // Present only when claimed, so an unclaimed task record is unchanged.
    ...claimEntry(row),
    claimEpoch: row.claimEpoch ?? 0,
    // T944/T9072: orthogonal axes — kind (intent, DB col 'role') and scope (granularity)
    kind: (row.kind as TaskKind) ?? undefined,
    scope: (row.scope as TaskScope) ?? undefined,
    severity: (row.severity as TaskSeverity) ?? undefined,
  };
}

/** Convert a domain Task to a database row for insert/upsert.
 *
 * T877 invariant: when a task has a terminal status but no explicit
 * pipelineStage, derive it so the INSERT satisfies the SQLite trigger
 * `trg_tasks_status_pipeline_insert` (status=done requires
 * pipeline_stage IN (contribution, cancelled); status=cancelled requires
 * pipeline_stage=cancelled). This mirrors the runtime behaviour in
 * complete/cancel-ops and means callers never have to think about the
 * invariant — the canonical converter enforces it.
 */
export function taskToRow(task: Partial<Task> & { id: string }): NewTaskRow {
  // T14268: `active` is derived from the lease on read and never stored.
  const status = task.status === 'active' ? 'pending' : (task.status ?? 'pending');
  let pipelineStage: string | null = task.pipelineStage ?? null;
  if (pipelineStage === null || pipelineStage === undefined) {
    if (status === 'done') pipelineStage = 'contribution';
    else if (status === 'cancelled') pipelineStage = 'cancelled';
  }

  return {
    id: task.id,
    title: task.title ?? '',
    description: task.description ?? null,
    status,
    priority: task.priority ?? 'medium',
    type: task.type ?? null,
    parentId: task.parentId ?? null,
    phase: task.phase ?? null,
    size: task.size ?? null,
    position: task.position ?? null,
    positionVersion: task.positionVersion ?? 0,
    labelsJson: task.labels ? JSON.stringify(task.labels) : '[]',
    notesJson: task.notes ? JSON.stringify(task.notes) : '[]',
    acceptanceJson: task.acceptance ? JSON.stringify(task.acceptance) : '[]',
    filesJson: task.files ? JSON.stringify(task.files) : '[]',
    origin: task.origin ?? null,
    blockedBy: task.blockedBy ?? null,
    epicLifecycle: task.epicLifecycle ?? null,
    noAutoComplete: task.noAutoComplete ?? null,
    createdAt: task.createdAt ?? new Date().toISOString(),
    updatedAt: task.updatedAt ?? null,
    completedAt: task.completedAt ?? null,
    cancelledAt: task.cancelledAt ?? null,
    cancellationReason: task.cancellationReason ?? null,
    cancellationKind: task.cancellationKind ?? null,
    replacedBy: task.replacedBy ?? null,
    waitingOn: task.waitingOn ?? null,
    waitingFor: task.waitingFor ?? null,
    waitingUntil: task.waitingUntil ?? null,
    verificationJson: task.verification ? JSON.stringify(task.verification) : null,
    createdBy: task.provenance?.createdBy ?? null,
    modifiedBy: task.provenance?.modifiedBy ?? null,
    sessionId: task.provenance?.sessionId ?? null,
    pipelineStage,
    assignee: task.assignee ?? null,
    // T944/T9072: orthogonal axes — use undefined so Drizzle applies the column default
    kind: task.kind ?? undefined,
    scope: task.scope ?? undefined,
    severity: task.severity,
  };
}

/** Convert a domain Task to a row suitable for archived tasks. */
export function archivedTaskToRow(task: Task): NewTaskRow {
  const row = taskToRow(task);
  row.status = 'archived';
  if (!(row as Record<string, unknown>)['archivedAt']) {
    (row as Record<string, unknown>)['archivedAt'] = task.completedAt ?? new Date().toISOString();
  }
  return row;
}

/** Convert a SessionRow to a domain Session. */
export function rowToSession(row: SessionRow): Session {
  const taskWork = {
    taskId: row.currentTask ?? null,
    setAt: row.taskStartedAt ?? null,
  };
  return {
    id: row.id,
    name: row.name,
    status: row.status as SessionStatus,
    scope: (safeParseJson<SessionScope>(row.scopeJson) ?? { type: 'global' }) as SessionScope,
    taskWork,
    startedAt: row.startedAt,
    endedAt: row.endedAt ?? undefined,
    agent: row.agent ?? undefined,
    notes: safeParseJsonArray(row.notesJson),
    tasksCompleted: safeParseJsonArray(row.tasksCompletedJson),
    tasksCreated: safeParseJsonArray(row.tasksCreatedJson),
    handoffJson: row.handoffJson ?? null,
    // Session chain fields (T4959)
    previousSessionId: row.previousSessionId ?? null,
    nextSessionId: row.nextSessionId ?? null,
    // Fork-tree parent edge (T11639)
    parentSessionId: row.parentSessionId ?? null,
    // Trusted spawn edge (T12502) — read-only: upsertSession never writes it.
    spawnedBySessionId: row.spawnedBySessionId ?? null,
    agentIdentifier: row.agentIdentifier ?? null,
    handoffConsumedAt: row.handoffConsumedAt ?? null,
    handoffConsumedBy: row.handoffConsumedBy ?? null,
    debriefJson: row.debriefJson ?? null,
    // Session stats fields
    stats: row.statsJson ? safeParseJson<SessionStats>(row.statsJson) : undefined,
    resumeCount: row.resumeCount ?? undefined,
    gradeMode: row.gradeMode ? Boolean(row.gradeMode) : undefined,
    // T9975 — per-agent session isolation fields
    agentHandle: row.agentHandle ?? null,
    scopeKind: row.scopeKind ?? null,
    scopeId: row.scopeId ?? null,
    lastActivity: row.lastActivity ?? null,
    // T14327 — read-only here: written only by setSessionInjectionVersion.
    injectionVersion: row.injectionVersion ?? null,
  };
}
