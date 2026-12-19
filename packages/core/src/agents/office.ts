/**
 * Office record — who owns what at every scope, under the council's rules
 * (T15167, epic T15150; council verdict `council-run-850d1128`).
 *
 * An agent holds an office only when it is designated, has claimed it, and
 * does the job:
 *
 * - **Designation** ({@link designateOffice}): an owner grant (or a lead's
 *   grant within its own scope) with an expiry. Renewal reminders fall due
 *   7 days and 48 hours before expiry ({@link dueOfficeReminder}). A lapse
 *   keeps the holder: state `lapsed`, holder retained, owner prompted
 *   ({@link sweepOfficeDesignations}). Expiry is never a vacancy.
 * - **Claim** ({@link offerOffice}, {@link claimOffice}): succession offers and
 *   never assigns. A holder exists only through an explicit claim of an open
 *   offer at its epoch; nothing in this module sets a holder any other way.
 *   The prior designee is offered first ({@link orderSuccessionOffers}), and
 *   silence declines ({@link expireSilentOffers}).
 * - **Duty** ({@link evaluateOfficeDuty}, {@link recordOfficeDuty}): the oldest
 *   unacknowledged office item against a threshold, whatever the heartbeat
 *   (`health-monitor.ts` measures liveness, not duty). Idle with a growing
 *   backlog fails.
 *
 * An office with no holder and no open offer is held by Cleo as caretaker
 * (owner ruling 2026-12-19). The seat backend is `local` today; the Nexus
 * lease (T14935) plugs in as `nexus-lease` per D054.
 *
 * @task T15167
 * @epic T15150
 * @module agents/office
 */

import type {
  OfficeDutySample,
  OfficeDutyVerdict,
  OfficeEvent,
  OfficeEventKind,
  OfficeListResult,
  OfficeRecord,
  OfficeReminder,
  OfficeScope,
  OfficeScopeKind,
  OfficeSeatBackend,
  OfficeShowResult,
  OfficeState,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { OFFICE_SCOPE_KINDS } from '@cleocode/contracts/office.js';
import { and, desc, eq, isNotNull, lt, type SQL } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { CleoError } from '../errors.js';
import { office, officeEvent } from '../store/schema/cleo-global/office.js';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** Default duty threshold for the oldest unacknowledged office item (1 h). */
export const DEFAULT_OFFICE_DUTY_THRESHOLD_MS = HOUR_MS;

/** Default time an offer stays open before silence declines it (1 h). */
export const DEFAULT_OFFICE_OFFER_TTL_MS = HOUR_MS;

/** How long before expiry each renewal reminder falls due. */
export const OFFICE_REMINDER_LEAD_MS: Readonly<Record<OfficeReminder, number>> = {
  '7d': 7 * DAY_MS,
  '48h': 48 * HOUR_MS,
};

/** Agent name of the caretaker that holds an office no agent claimed. */
export const OFFICE_CARETAKER = 'cleo';

/** Global-store handle subset the office functions need. */
export type OfficeStoreHandle = Pick<NodeSQLiteDatabase, 'select' | 'insert' | 'update'>;

/** One `office` row. */
type OfficeRow = typeof office.$inferSelect;

// ============================================================================
// Scope addressing
// ============================================================================

/**
 * Stable office id for a scope: `<kind>:<projectId>:<ref>`.
 *
 * @param scope - The office scope.
 * @returns The office id.
 * @example
 * ```ts
 * officeId({ kind: 'epic', projectId: 'p1', ref: 'T15150' }); // 'epic:p1:T15150'
 * ```
 */
export function officeId(scope: OfficeScope): string {
  return `${scope.kind}:${scope.projectId}:${scope.ref}`;
}

/**
 * Parse a CLI scope address into an {@link OfficeScope}.
 *
 * Accepted forms: `orchestrator`, `project`, `project:<projectId>`, and
 * `<kind>:<ref>` for saga, epic, task, reviewer-seat and deputy (the project
 * is the current one). A project-bound address with no current project fails.
 *
 * @param text - The address (`epic:T15150`, `project`, `orchestrator`).
 * @param currentProjectId - The current project's id, or null outside one.
 * @returns The parsed scope.
 * @throws {CleoError} On an unknown kind, a missing ref, or no project.
 * @example
 * ```ts
 * parseOfficeScope('task:T15167', 'p1'); // { kind: 'task', projectId: 'p1', ref: 'T15167' }
 * ```
 */
export function parseOfficeScope(text: string, currentProjectId: string | null): OfficeScope {
  const [head = '', ...rest] = text.trim().split(':');
  const tail = rest.join(':').trim();
  const kind = parseOfficeScopeKind(head);
  if (kind === 'orchestrator') return { kind, projectId: '', ref: '' };
  if (kind === 'project') {
    const projectId = tail || currentProjectId;
    if (!projectId) throw noProject(text);
    return { kind, projectId, ref: '' };
  }
  if (!tail) {
    throw new CleoError(ExitCode.INVALID_INPUT, `Office scope "${text}" needs a reference.`, {
      fix: `cleo office show ${kind}:<ref>`,
    });
  }
  if (!currentProjectId) throw noProject(text);
  return { kind, projectId: currentProjectId, ref: tail };
}

/**
 * Validate an office scope kind.
 *
 * @param text - The kind (`epic`, `reviewer-seat`, …).
 * @returns The kind.
 * @throws {CleoError} On an unknown kind.
 */
export function parseOfficeScopeKind(text: string): OfficeScopeKind {
  const kind = OFFICE_SCOPE_KINDS.find((k) => k === text);
  if (!kind) {
    throw new CleoError(ExitCode.INVALID_INPUT, `Unknown office scope kind "${text}".`, {
      fix: `Use one of: ${OFFICE_SCOPE_KINDS.join(', ')}`,
    });
  }
  return kind;
}

function noProject(text: string): CleoError {
  return new CleoError(ExitCode.INVALID_INPUT, `Office scope "${text}" needs a project.`, {
    fix: 'Run it inside a CLEO project, or name the project: cleo office show project:<projectId>',
  });
}

// ============================================================================
// Pure rules
// ============================================================================

function ms(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

function isLapsed(row: OfficeRow, now: Date): boolean {
  const exp = ms(row.expiresAt);
  return exp !== null && exp <= now.getTime();
}

function offerOpen(row: OfficeRow, now: Date): boolean {
  const exp = ms(row.offerExpiresAt);
  return row.offerAgent !== null && exp !== null && exp > now.getTime();
}

/**
 * Derive an office's state. No row means the caretaker holds it.
 *
 * A held office whose designation expired is `lapsed` and keeps its holder;
 * an offer past its expiry no longer counts (silence declines).
 *
 * @param row - The office row, or undefined when none exists.
 * @param now - Evaluation time.
 * @returns The state.
 */
export function officeStateOf(row: OfficeRow | undefined, now: Date): OfficeState {
  if (!row) return 'caretaker';
  if (row.holder) return isLapsed(row, now) ? 'lapsed' : 'held';
  return offerOpen(row, now) ? 'offered' : 'caretaker';
}

/**
 * The renewal reminder that is due now and not yet sent, if any.
 *
 * The 48-hour reminder wins when both windows are open, so a designation
 * granted inside the 7-day window still gets exactly one reminder.
 *
 * @param row - The office row.
 * @param now - Evaluation time.
 * @returns `'48h'`, `'7d'` or null.
 */
export function dueOfficeReminder(row: OfficeRow, now: Date): OfficeReminder | null {
  const exp = ms(row.expiresAt);
  if (exp === null || exp <= now.getTime()) return null;
  const left = exp - now.getTime();
  if (left <= OFFICE_REMINDER_LEAD_MS['48h']) return row.reminded48hAt ? null : '48h';
  if (left <= OFFICE_REMINDER_LEAD_MS['7d']) return row.reminded7dAt ? null : '7d';
  return null;
}

/**
 * Order succession offers: the prior designee first, then the remaining
 * candidates in the caller's order (responsiveness evidence orders offers; it
 * never appoints). Duplicates are dropped.
 *
 * @param candidates - Candidate agents, best first.
 * @param priorDesignee - The office's prior designee, if any.
 * @returns The order offers are made in.
 * @example
 * ```ts
 * orderSuccessionOffers(['axiom-cleanup', 'axiom-lead'], 'axiom-lead');
 * // ['axiom-lead', 'axiom-cleanup']
 * ```
 */
export function orderSuccessionOffers(
  candidates: readonly string[],
  priorDesignee: string | null,
): string[] {
  const order = priorDesignee ? [priorDesignee, ...candidates] : [...candidates];
  return [...new Set(order)];
}

/**
 * Judge an office holder's duty from office mail, never from heartbeat.
 *
 * - `breach`: the oldest unacknowledged item is older than the threshold.
 * - `idle-backlog`: the backlog grew since the last sample and the holder
 *   showed no office activity within the threshold.
 * - `ok`: otherwise.
 *
 * `sample.heartbeatAt` never changes the verdict.
 *
 * @param sample - The duty sample.
 * @param previousBacklog - Backlog at the previous sample; null when none.
 * @param thresholdMs - Duty threshold in ms.
 * @param now - Evaluation time.
 * @returns The verdict.
 */
export function evaluateOfficeDuty(
  sample: OfficeDutySample,
  previousBacklog: number | null,
  thresholdMs: number,
  now: Date,
): OfficeDutyVerdict {
  const oldest = ms(sample.oldestUnackedAt);
  if (oldest !== null && now.getTime() - oldest > thresholdMs) return 'breach';
  const activity = ms(sample.lastActivityAt);
  const idle = activity === null || now.getTime() - activity > thresholdMs;
  const growing = previousBacklog !== null && sample.backlog > previousBacklog;
  return idle && growing ? 'idle-backlog' : 'ok';
}

// ============================================================================
// Projection
// ============================================================================

/**
 * Project an office row (or its absence) into the contract record.
 *
 * @param row - The row, or undefined.
 * @param scope - The office scope.
 * @param now - Evaluation time.
 * @returns The office record.
 */
export function toOfficeRecord(
  row: OfficeRow | undefined,
  scope: OfficeScope,
  now: Date,
): OfficeRecord {
  const reminders: OfficeReminder[] = [];
  if (row?.reminded7dAt) reminders.push('7d');
  if (row?.reminded48hAt) reminders.push('48h');
  const open = row !== undefined && offerOpen(row, now);
  return {
    id: officeId(scope),
    scope,
    state: officeStateOf(row, now),
    exists: row !== undefined,
    epoch: row?.epoch ?? 0,
    holder: row?.holder ?? null,
    claimedAt: row?.claimedAt ?? null,
    designee: row?.designee ?? null,
    designatedBy: row?.designatedBy ?? null,
    designatedAt: row?.designatedAt ?? null,
    expiresAt: row?.expiresAt ?? null,
    remindersSent: reminders,
    offer:
      open && row?.offerAgent && row.offerEpoch !== null && row.offeredAt && row.offerExpiresAt
        ? {
            agent: row.offerAgent,
            epoch: row.offerEpoch,
            offeredAt: row.offeredAt,
            expiresAt: row.offerExpiresAt,
          }
        : null,
    vacantSince: row?.vacantSince ?? null,
    seatBackend: (row?.seatBackend ?? 'local') as OfficeSeatBackend,
    duty: {
      thresholdMs: row?.dutyThresholdMs ?? DEFAULT_OFFICE_DUTY_THRESHOLD_MS,
      verdict: (row?.dutyVerdict ?? 'unsampled') as OfficeDutyVerdict,
      oldestUnackedAt: row?.dutyOldestUnackedAt ?? null,
      backlog: row?.dutyBacklog ?? null,
      sampledAt: row?.dutySampledAt ?? null,
    },
    updatedAt: row?.updatedAt ?? null,
  };
}

function scopeOf(row: OfficeRow): OfficeScope {
  return { kind: row.scopeKind as OfficeScopeKind, projectId: row.projectId, ref: row.scopeRef };
}

// ============================================================================
// Store operations
// ============================================================================

function readRow(db: OfficeStoreHandle, id: string): OfficeRow | undefined {
  return db.select().from(office).where(eq(office.id, id)).get();
}

function requireRow(db: OfficeStoreHandle, scope: OfficeScope): OfficeRow {
  const row = readRow(db, officeId(scope));
  if (!row) {
    throw new CleoError(ExitCode.NOT_FOUND, `No office at ${officeId(scope)}.`, {
      fix: 'cleo office list',
    });
  }
  return row;
}

function appendEvent(
  db: OfficeStoreHandle,
  ev: {
    officeId: string;
    kind: OfficeEventKind;
    epoch: number;
    agent?: string | null;
    actor?: string | null;
    detail?: Record<string, unknown> | null;
    at: Date;
  },
): void {
  db.insert(officeEvent)
    .values({
      officeId: ev.officeId,
      kind: ev.kind,
      epoch: ev.epoch,
      agent: ev.agent ?? null,
      actor: ev.actor ?? null,
      detail: ev.detail ? JSON.stringify(ev.detail) : null,
      at: ev.at.toISOString(),
    })
    .run();
}

/** Input to {@link designateOffice}. */
export interface DesignateOfficeInput {
  /** The office scope. */
  scope: OfficeScope;
  /** Agent being designated. */
  designee: string;
  /** Who grants it (the owner, or a lead within its own scope). */
  designatedBy: string;
  /** ISO expiry; null for none. */
  expiresAt: string | null;
  /** How long the offer stays open before silence declines it. */
  offerTtlMs?: number;
  /** Duty threshold to set; keeps the current one when omitted. */
  dutyThresholdMs?: number;
  /** Evaluation time. */
  now?: Date;
}

/**
 * Grant a designation.
 *
 * Re-designating the current holder renews it in place (new expiry, reminders
 * reset, same epoch). Designating anyone else records the designation and
 * opens an offer at the next epoch; the current holder keeps the office until
 * the designee claims, so a designation never creates a vacancy and never
 * appoints.
 *
 * @param db - Global store handle.
 * @param input - Designation input.
 * @returns The office record after the grant.
 */
export function designateOffice(db: OfficeStoreHandle, input: DesignateOfficeInput): OfficeRecord {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const id = officeId(input.scope);
  let row = readRow(db, id);
  if (!row) {
    db.insert(office)
      .values({
        id,
        scopeKind: input.scope.kind,
        projectId: input.scope.projectId,
        scopeRef: input.scope.ref,
        vacantSince: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .run();
    row = requireRow(db, input.scope);
  }
  const designation = {
    designee: input.designee,
    designatedBy: input.designatedBy,
    designatedAt: nowIso,
    expiresAt: input.expiresAt,
    reminded7dAt: null,
    reminded48hAt: null,
    lapsedAt: null,
    dutyThresholdMs: input.dutyThresholdMs ?? row.dutyThresholdMs,
    updatedAt: nowIso,
  };
  if (row.holder === input.designee) {
    db.update(office).set(designation).where(eq(office.id, id)).run();
    appendEvent(db, {
      officeId: id,
      kind: 'renew',
      epoch: row.epoch,
      agent: input.designee,
      actor: input.designatedBy,
      detail: { expiresAt: input.expiresAt },
      at: now,
    });
    return toOfficeRecord(readRow(db, id), input.scope, now);
  }
  db.update(office).set(designation).where(eq(office.id, id)).run();
  appendEvent(db, {
    officeId: id,
    kind: 'designate',
    epoch: row.epoch,
    agent: input.designee,
    actor: input.designatedBy,
    detail: { expiresAt: input.expiresAt },
    at: now,
  });
  return offerOffice(db, {
    scope: input.scope,
    agent: input.designee,
    actor: input.designatedBy,
    ttlMs: input.offerTtlMs,
    now,
  });
}

/** Input to {@link offerOffice}. */
export interface OfferOfficeInput {
  /** The office scope. */
  scope: OfficeScope;
  /** Agent the office is offered to. */
  agent: string;
  /** Who makes the offer (owner, lead, or `cleo` as caretaker). */
  actor: string;
  /** How long the offer stays open; silence after it declines. */
  ttlMs?: number;
  /** Evaluation time. */
  now?: Date;
}

/**
 * Offer an office to one agent at the next epoch. An offer never assigns: the
 * agent holds the office only after {@link claimOffice}.
 *
 * @param db - Global store handle.
 * @param input - Offer input.
 * @returns The office record with the open offer.
 * @throws {CleoError} When the agent already holds the office or another
 *   agent's offer is still open.
 */
export function offerOffice(db: OfficeStoreHandle, input: OfferOfficeInput): OfficeRecord {
  const now = input.now ?? new Date();
  const row = requireRow(db, input.scope);
  if (row.holder === input.agent) {
    throw new CleoError(ExitCode.VALIDATION_ERROR, `${input.agent} already holds ${row.id}.`, {
      fix: `cleo office show ${input.scope.kind}`,
    });
  }
  if (offerOpen(row, now) && row.offerAgent !== input.agent) {
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `${row.id} is already offered to ${row.offerAgent} until ${row.offerExpiresAt}.`,
      { fix: 'Wait for a claim, a decline, or the offer to lapse (silence declines).' },
    );
  }
  const epoch = row.epoch + 1;
  const expiresAt = new Date(
    now.getTime() + (input.ttlMs ?? DEFAULT_OFFICE_OFFER_TTL_MS),
  ).toISOString();
  db.update(office)
    .set({
      offerAgent: input.agent,
      offerEpoch: epoch,
      offeredAt: now.toISOString(),
      offerExpiresAt: expiresAt,
      updatedAt: now.toISOString(),
    })
    .where(eq(office.id, row.id))
    .run();
  appendEvent(db, {
    officeId: row.id,
    kind: 'offer',
    epoch,
    agent: input.agent,
    actor: input.actor,
    detail: { expiresAt },
    at: now,
  });
  return toOfficeRecord(readRow(db, row.id), input.scope, now);
}

/**
 * Explicitly accept an open offer at its epoch. This is the only way an
 * office gains a holder.
 *
 * @param db - Global store handle.
 * @param input - The scope, the claiming agent and the offered epoch.
 * @returns The office record, held by the agent at the new epoch.
 * @throws {CleoError} When no open offer names this agent at this epoch.
 */
export function claimOffice(
  db: OfficeStoreHandle,
  input: { scope: OfficeScope; agent: string; epoch: number; now?: Date },
): OfficeRecord {
  const now = input.now ?? new Date();
  const row = requireRow(db, input.scope);
  if (!offerOpen(row, now) || row.offerAgent !== input.agent || row.offerEpoch !== input.epoch) {
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `No open offer of ${row.id} to ${input.agent} at epoch ${input.epoch}.`,
      {
        fix: `cleo office show ${input.scope.kind} — an office is held only by claiming an open offer`,
      },
    );
  }
  db.update(office)
    .set({
      holder: input.agent,
      claimedAt: now.toISOString(),
      epoch: input.epoch,
      offerAgent: null,
      offerEpoch: null,
      offeredAt: null,
      offerExpiresAt: null,
      vacantSince: null,
      updatedAt: now.toISOString(),
    })
    .where(eq(office.id, row.id))
    .run();
  appendEvent(db, {
    officeId: row.id,
    kind: 'claim',
    epoch: input.epoch,
    agent: input.agent,
    actor: input.agent,
    detail: row.holder ? { previousHolder: row.holder } : null,
    at: now,
  });
  return toOfficeRecord(readRow(db, row.id), input.scope, now);
}

function clearOffer(
  db: OfficeStoreHandle,
  row: OfficeRow,
  agent: string,
  reason: string,
  now: Date,
): void {
  db.update(office)
    .set({
      offerAgent: null,
      offerEpoch: null,
      offeredAt: null,
      offerExpiresAt: null,
      updatedAt: now.toISOString(),
    })
    .where(eq(office.id, row.id))
    .run();
  appendEvent(db, {
    officeId: row.id,
    kind: 'decline',
    epoch: row.offerEpoch ?? row.epoch,
    agent,
    actor: reason === 'silence' ? 'system' : agent,
    detail: { reason },
    at: now,
  });
}

/**
 * Decline an open offer explicitly.
 *
 * @param db - Global store handle.
 * @param input - The scope and the declining agent.
 * @returns The office record.
 * @throws {CleoError} When no open offer names this agent.
 */
export function declineOffice(
  db: OfficeStoreHandle,
  input: { scope: OfficeScope; agent: string; now?: Date },
): OfficeRecord {
  const now = input.now ?? new Date();
  const row = requireRow(db, input.scope);
  if (!offerOpen(row, now) || row.offerAgent !== input.agent) {
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `No open offer of ${row.id} to ${input.agent}.`,
      {
        fix: `cleo office show ${input.scope.kind}`,
      },
    );
  }
  clearOffer(db, row, input.agent, 'declined', now);
  return toOfficeRecord(readRow(db, row.id), input.scope, now);
}

/**
 * Silence declines: close every offer past its expiry with a `decline` event
 * (reason `silence`). The holder, if any, is untouched; an office with no
 * holder falls back to the caretaker.
 *
 * @param db - Global store handle.
 * @param now - Evaluation time.
 * @returns The office ids and agents whose offers were declined by silence.
 */
export function expireSilentOffers(
  db: OfficeStoreHandle,
  now: Date = new Date(),
): Array<{ officeId: string; agent: string }> {
  const rows = db
    .select()
    .from(office)
    .where(and(isNotNull(office.offerAgent), lt(office.offerExpiresAt, now.toISOString())))
    .all();
  const declined: Array<{ officeId: string; agent: string }> = [];
  for (const row of rows) {
    if (!row.offerAgent) continue;
    clearOffer(db, row, row.offerAgent, 'silence', now);
    declined.push({ officeId: row.id, agent: row.offerAgent });
  }
  return declined;
}

/**
 * Release an office (check-out). The office falls to the caretaker.
 *
 * @param db - Global store handle.
 * @param input - The scope and the releasing holder.
 * @returns The office record.
 * @throws {CleoError} When the agent is not the holder.
 */
export function releaseOffice(
  db: OfficeStoreHandle,
  input: { scope: OfficeScope; agent: string; now?: Date },
): OfficeRecord {
  const now = input.now ?? new Date();
  const row = requireRow(db, input.scope);
  if (row.holder !== input.agent) {
    throw new CleoError(ExitCode.VALIDATION_ERROR, `${input.agent} does not hold ${row.id}.`, {
      fix: `cleo office show ${input.scope.kind}`,
    });
  }
  db.update(office)
    .set({
      holder: null,
      claimedAt: null,
      vacantSince: now.toISOString(),
      updatedAt: now.toISOString(),
    })
    .where(eq(office.id, row.id))
    .run();
  appendEvent(db, {
    officeId: row.id,
    kind: 'release',
    epoch: row.epoch,
    agent: input.agent,
    actor: input.agent,
    at: now,
  });
  return toOfficeRecord(readRow(db, row.id), input.scope, now);
}

/** One action {@link sweepOfficeDesignations} took. */
export interface OfficeSweepAction {
  /** Office id. */
  officeId: string;
  /** `remind` (renewal due) or `lapse` (expired, holder retained, owner prompted). */
  kind: 'remind' | 'lapse';
  /** The reminder sent, for `remind`. */
  reminder?: OfficeReminder;
  /** The holder retained, for `lapse`. */
  holder?: string | null;
}

/**
 * Send due renewal reminders and record lapses, each at most once per
 * designation. A lapse never clears the holder.
 *
 * @param db - Global store handle.
 * @param now - Evaluation time.
 * @returns What was done.
 */
export function sweepOfficeDesignations(
  db: OfficeStoreHandle,
  now: Date = new Date(),
): OfficeSweepAction[] {
  const nowIso = now.toISOString();
  const actions: OfficeSweepAction[] = [];
  for (const row of db.select().from(office).where(isNotNull(office.expiresAt)).all()) {
    if (isLapsed(row, now)) {
      if (row.lapsedAt) continue;
      db.update(office)
        .set({ lapsedAt: nowIso, updatedAt: nowIso })
        .where(eq(office.id, row.id))
        .run();
      appendEvent(db, {
        officeId: row.id,
        kind: 'lapse',
        epoch: row.epoch,
        agent: row.holder,
        actor: 'system',
        detail: {
          expiresAt: row.expiresAt,
          holderRetained: row.holder !== null,
          ownerPrompted: true,
        },
        at: now,
      });
      actions.push({ officeId: row.id, kind: 'lapse', holder: row.holder });
      continue;
    }
    const reminder = dueOfficeReminder(row, now);
    if (!reminder) continue;
    db.update(office)
      .set(reminder === '48h' ? { reminded48hAt: nowIso } : { reminded7dAt: nowIso })
      .where(eq(office.id, row.id))
      .run();
    appendEvent(db, {
      officeId: row.id,
      kind: 'remind',
      epoch: row.epoch,
      agent: row.designee,
      actor: 'system',
      detail: { reminder, expiresAt: row.expiresAt },
      at: now,
    });
    actions.push({ officeId: row.id, kind: 'remind', reminder });
  }
  return actions;
}

/**
 * Record a duty sample from office mail and store its verdict.
 *
 * @param db - Global store handle.
 * @param input - The scope and the sample.
 * @returns The verdict.
 */
export function recordOfficeDuty(
  db: OfficeStoreHandle,
  input: { scope: OfficeScope; sample: OfficeDutySample; now?: Date },
): OfficeDutyVerdict {
  const now = input.now ?? new Date();
  const row = requireRow(db, input.scope);
  const verdict = evaluateOfficeDuty(input.sample, row.dutyBacklog, row.dutyThresholdMs, now);
  db.update(office)
    .set({
      dutyVerdict: verdict,
      dutyOldestUnackedAt: input.sample.oldestUnackedAt,
      dutyBacklog: input.sample.backlog,
      dutySampledAt: now.toISOString(),
      updatedAt: now.toISOString(),
    })
    .where(eq(office.id, row.id))
    .run();
  appendEvent(db, {
    officeId: row.id,
    kind: 'duty',
    epoch: row.epoch,
    agent: row.holder,
    actor: 'system',
    detail: { verdict, ...input.sample },
    at: now,
  });
  return verdict;
}

// ============================================================================
// Queries
// ============================================================================

/**
 * One office with its history, newest first. A scope with no row is reported
 * as held by the caretaker (`exists: false`).
 *
 * @param db - Global store handle.
 * @param scope - The office scope.
 * @param options - `now` and the event limit (default 50).
 * @returns The office and its events.
 */
export function showOffice(
  db: OfficeStoreHandle,
  scope: OfficeScope,
  options: { now?: Date; eventLimit?: number } = {},
): OfficeShowResult {
  const now = options.now ?? new Date();
  const id = officeId(scope);
  const events = db
    .select()
    .from(officeEvent)
    .where(eq(officeEvent.officeId, id))
    .orderBy(desc(officeEvent.id))
    .limit(options.eventLimit ?? 50)
    .all()
    .map((e): OfficeEvent => ({ ...e, kind: e.kind as OfficeEventKind }));
  return { office: toOfficeRecord(readRow(db, id), scope, now), events };
}

/**
 * Every office, optionally filtered by scope kind and project.
 *
 * @param db - Global store handle.
 * @param filter - Optional `kind` and `projectId`.
 * @param now - Evaluation time.
 * @returns The offices, ordered by id.
 */
export function listOffices(
  db: OfficeStoreHandle,
  filter: { kind?: OfficeScopeKind; projectId?: string } = {},
  now: Date = new Date(),
): OfficeListResult {
  const where: SQL[] = [];
  if (filter.kind) where.push(eq(office.scopeKind, filter.kind));
  if (filter.projectId !== undefined) where.push(eq(office.projectId, filter.projectId));
  const offices = db
    .select()
    .from(office)
    .where(where.length ? and(...where) : undefined)
    .orderBy(office.id)
    .all()
    .map((row) => toOfficeRecord(row, scopeOf(row), now));
  return { offices, total: offices.length };
}

/**
 * Open the global store that holds every office.
 *
 * @param cleoHome - Global CLEO home; defaults to the ambient one.
 * @returns The store handle.
 */
export async function openOfficeStore(cleoHome?: string): Promise<OfficeStoreHandle> {
  const { getCleoHome } = await import('@cleocode/paths');
  const { getNexusRegistryDb } = await import('../store/nexus-sqlite.js');
  return getNexusRegistryDb(cleoHome ?? getCleoHome());
}

/**
 * The current project's portable id, or null outside a project.
 *
 * @param projectRoot - Project root.
 * @returns The project id or null.
 */
export async function currentOfficeProjectId(projectRoot: string): Promise<string | null> {
  const { resolveTraitProjectId } = await import('../nexus/user-profile.js');
  try {
    return resolveTraitProjectId(projectRoot);
  } catch {
    // Outside a CLEO project there is no project id; project-bound scopes then fail to parse.
    return null;
  }
}
