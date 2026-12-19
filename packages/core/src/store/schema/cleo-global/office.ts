/**
 * `office` and `office_event` — the office record: who owns what at every
 * scope (project, saga, epic, task, reviewer seat, deputy, orchestrator), with
 * its designation, claim, duty and history (T15167, epic T15150).
 *
 * Global scope: the orchestrator sits above every project and traverses them,
 * so one device-level table holds every office, keyed by
 * `(scope_kind, project_id, scope_ref)`. The rules live in
 * `agents/office.ts`; contracts in `@cleocode/contracts/office.js`.
 *
 * @task T15167
 * @epic T15150
 */

import { OFFICE_SCOPE_KINDS } from '@cleocode/contracts/office.js';
import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

/**
 * `office` — one row per office. `id` is `<kind>:<projectId>:<ref>`.
 *
 * @task T15167
 */
export const office = sqliteTable(
  'office',
  {
    /** `<scope_kind>:<project_id>:<scope_ref>`. Primary key. */
    id: text('id').primaryKey(),
    /** One of `OFFICE_SCOPE_KINDS`. */
    scopeKind: text('scope_kind', { enum: OFFICE_SCOPE_KINDS }).notNull(),
    /** Owning project id; empty for the orchestrator. */
    projectId: text('project_id').notNull().default(''),
    /** Task id or seat name; empty for project and orchestrator. */
    scopeRef: text('scope_ref').notNull().default(''),
    /** Fencing epoch. */
    epoch: integer('epoch').notNull().default(0),
    /** Agent that claimed the office; null under the caretaker. */
    holder: text('holder'),
    /** ISO time of the holder's claim. */
    claimedAt: text('claimed_at'),
    /** Agent the current designation names. */
    designee: text('designee'),
    /** Who granted the designation. */
    designatedBy: text('designated_by'),
    /** ISO time of the designation. */
    designatedAt: text('designated_at'),
    /** ISO designation expiry; null for none. */
    expiresAt: text('expires_at'),
    /** ISO time the 7-day renewal reminder went out for this designation. */
    reminded7dAt: text('reminded_7d_at'),
    /** ISO time the 48-hour renewal reminder went out for this designation. */
    reminded48hAt: text('reminded_48h_at'),
    /** ISO time the lapse was recorded (owner prompted) for this designation. */
    lapsedAt: text('lapsed_at'),
    /** Agent a pending designation names; it becomes current only when that agent claims. */
    pendingDesignee: text('pending_designee'),
    /** Who granted the pending designation. */
    pendingDesignatedBy: text('pending_designated_by'),
    /** ISO time of the pending designation. */
    pendingDesignatedAt: text('pending_designated_at'),
    /** ISO expiry of the pending designation; null for none. */
    pendingExpiresAt: text('pending_expires_at'),
    /** The designee a promoted designation replaced. */
    priorDesignee: text('prior_designee'),
    /** Agent the open offer names. */
    offerAgent: text('offer_agent'),
    /** Epoch the open offer must be claimed at. */
    offerEpoch: integer('offer_epoch'),
    /** ISO time the offer was made. */
    offeredAt: text('offered_at'),
    /** ISO time after which silence declines the offer. */
    offerExpiresAt: text('offer_expires_at'),
    /** ISO time the office last lost its holder. */
    vacantSince: text('vacant_since'),
    /** Seat backend (`local` or `nexus-lease`, D054). */
    seatBackend: text('seat_backend', { enum: ['local', 'nexus-lease'] })
      .notNull()
      .default('local'),
    /** Duty threshold for the oldest unacknowledged office item, in ms. */
    dutyThresholdMs: integer('duty_threshold_ms').notNull().default(3_600_000),
    /** Last duty verdict. */
    dutyVerdict: text('duty_verdict', { enum: ['ok', 'breach', 'idle-backlog', 'unsampled'] })
      .notNull()
      .default('unsampled'),
    /** Oldest unacknowledged item at the last duty sample. */
    dutyOldestUnackedAt: text('duty_oldest_unacked_at'),
    /** Backlog at the last duty sample. */
    dutyBacklog: integer('duty_backlog'),
    /** ISO time of the last duty sample. */
    dutySampledAt: text('duty_sampled_at'),
    /** ISO creation time. */
    createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
    /** ISO last-change time. */
    updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
  },
  (table) => [
    uniqueIndex('idx_office_scope').on(table.scopeKind, table.projectId, table.scopeRef),
    index('idx_office_holder').on(table.holder),
  ],
);

/**
 * `office_event` — append-only history of every office: designations,
 * renewals, offers, claims, declines (silence included), releases, reminders,
 * lapses and duty samples.
 *
 * @task T15167
 */
export const officeEvent = sqliteTable(
  'office_event',
  {
    /** Monotonic local id. */
    id: integer('id').primaryKey({ autoIncrement: true }),
    /** `office.id`. */
    officeId: text('office_id').notNull(),
    /** Event kind (`OfficeEventKind`). */
    kind: text('kind', {
      enum: [
        'designate',
        'renew',
        'offer',
        'claim',
        'decline',
        'release',
        'remind',
        'lapse',
        'duty',
      ],
    }).notNull(),
    /** Office epoch the event belongs to. */
    epoch: integer('epoch').notNull(),
    /** Agent the event concerns. */
    agent: text('agent'),
    /** Who caused it. */
    actor: text('actor'),
    /** Free-form JSON detail. */
    detail: text('detail'),
    /** ISO event time. */
    at: text('at').notNull(),
  },
  (table) => [index('idx_office_event_office_at').on(table.officeId, table.at)],
);
