/**
 * Office record contracts: who owns what, at every scope (T15167, epic T15150).
 *
 * An office is one ownership primitive for every level: a project lead, a
 * saga, epic or task owner, a reviewer seat, a deputy or the orchestrator.
 * An agent holds an office only when all three hold:
 *
 * - **Designation:** an owner grant (or a lead's grant within its own scope)
 *   with an epoch and an expiry. A lapse keeps the holder ("lapsed, holder
 *   retained, owner prompted"); it is never a vacancy.
 * - **Claim:** the agent explicitly accepts an offer at that epoch.
 *   Succession offers and never assigns; the prior designee is offered first,
 *   and silence is a decline.
 * - **Duty:** the oldest unacknowledged office item measured against a
 *   threshold, whatever the heartbeat says. Idle with a growing backlog fails.
 *
 * Source: the owner brief `cleo-orchestrator-office-brief` (agentmbx project)
 * and the council verdict `council-run-850d1128`; decisions D049, D051, D054.
 *
 * @task T15167
 * @epic T15150
 */

/** Every scope an office can be held at. */
export const OFFICE_SCOPE_KINDS = [
  'project',
  'saga',
  'epic',
  'task',
  'reviewer-seat',
  'deputy',
  'orchestrator',
] as const;

/** The scope an office is held at. */
export type OfficeScopeKind = (typeof OFFICE_SCOPE_KINDS)[number];

/**
 * The address of one office.
 *
 * `projectId` is empty only for the `orchestrator` scope, which sits above
 * every project. `ref` is empty for `project` and `orchestrator`; it is a
 * task id for `saga`, `epic` and `task`, and a seat name for
 * `reviewer-seat` and `deputy`.
 */
export interface OfficeScope {
  /** Scope kind. */
  kind: OfficeScopeKind;
  /** Owning project id; empty for the orchestrator. */
  projectId: string;
  /** Scope reference within the project (task id or seat name); may be empty. */
  ref: string;
}

/**
 * Who holds an office right now.
 *
 * - `unassigned`: no office record exists for the scope yet (never
 *   designated); Cleo is its caretaker.
 * - `held`: a holder claimed it and its designation is current.
 * - `lapsed`: the designation expired; the holder is retained and the owner
 *   is prompted. Never a vacancy.
 * - `offered`: no holder; an offer is open and awaits an explicit claim.
 * - `caretaker`: no holder and no open offer; Cleo holds it as caretaker,
 *   reads and triages its mail and offers it (owner ruling 2026-12-19).
 */
export type OfficeState = 'unassigned' | 'held' | 'lapsed' | 'offered' | 'caretaker';

/** Where an office's seat is fenced (D054: the Nexus lease plugs in later). */
export type OfficeSeatBackend = 'local' | 'nexus-lease';

/**
 * The duty verdict for an office's holder.
 *
 * - `ok`: the oldest unacknowledged item is within the threshold.
 * - `breach`: the oldest unacknowledged item is older than the threshold.
 * - `idle-backlog`: the backlog grew while the holder showed no activity
 *   within the threshold.
 * - `unsampled`: no duty sample was recorded yet.
 */
export type OfficeDutyVerdict = 'ok' | 'breach' | 'idle-backlog' | 'unsampled';

/** A renewal reminder before a designation expires. */
export type OfficeReminder = '7d' | '48h';

/**
 * One duty measurement of an office, taken from its mail.
 *
 * The verdict comes from office mail age and backlog only. `heartbeatAt` is
 * accepted so callers can pass what they have, and never changes the verdict:
 * a fresh heartbeat does not excuse an unread office (council condition 3).
 */
export interface OfficeDutySample {
  /** ISO time of the oldest unacknowledged office item; null when none. */
  oldestUnackedAt: string | null;
  /** Count of unacknowledged office items. */
  backlog: number;
  /** ISO time of the holder's last office activity (read, ack, reply); null when none. */
  lastActivityAt: string | null;
  /** ISO time of the holder's last heartbeat. Ignored by the verdict. */
  heartbeatAt?: string | null;
}

/** An open offer of an office to one agent. */
export interface OfficeOffer {
  /** Agent the office is offered to. */
  agent: string;
  /** Epoch the agent must claim at. */
  epoch: number;
  /** ISO time the offer was made. */
  offeredAt: string;
  /** ISO time after which silence counts as a decline. */
  expiresAt: string;
}

/**
 * A designation granted to an agent other than the holder. It sits beside
 * the holder's current designation and becomes current only when its designee
 * claims the office at the offered epoch.
 */
export interface OfficePendingDesignation {
  /** Agent the pending designation names. */
  designee: string;
  /** Who granted it. */
  designatedBy: string | null;
  /** ISO time of the grant. */
  designatedAt: string | null;
  /** ISO expiry; null for none. */
  expiresAt: string | null;
}

/** Duty fields of an office record. */
export interface OfficeDuty {
  /** Threshold in milliseconds for the oldest unacknowledged item. */
  thresholdMs: number;
  /** Last verdict. */
  verdict: OfficeDutyVerdict;
  /** Oldest unacknowledged item at the last sample. */
  oldestUnackedAt: string | null;
  /** Backlog at the last sample; null when never sampled. */
  backlog: number | null;
  /** ISO time of the last sample. */
  sampledAt: string | null;
}

/** One office: who owns this scope, at which epoch, and whether they do the job. */
export interface OfficeRecord {
  /** Stable office id, `<kind>:<projectId>:<ref>`. */
  id: string;
  /** The office's scope. */
  scope: OfficeScope;
  /** Derived state at read time. */
  state: OfficeState;
  /** Whether a row exists; an office never designated is held by the caretaker. */
  exists: boolean;
  /** Fencing epoch; rises each time an agent claims an offer, so a stale holder is refused. */
  epoch: number;
  /** Agent that claimed the office; null under the caretaker. */
  holder: string | null;
  /** ISO time of the holder's claim. */
  claimedAt: string | null;
  /** Agent the current designation names (the holder's own designation until a pending one is claimed). */
  designee: string | null;
  /** Who granted the designation (owner, or a lead within its own scope). */
  designatedBy: string | null;
  /** ISO time of the designation. */
  designatedAt: string | null;
  /** ISO expiry of the designation; null for no expiry. */
  expiresAt: string | null;
  /** Renewal reminders already sent for this designation. */
  remindersSent: OfficeReminder[];
  /** A designation of another agent awaiting its claim; the holder keeps its own until then. */
  pendingDesignation: OfficePendingDesignation | null;
  /** The designee replaced when a pending designation was claimed. */
  priorDesignee: string | null;
  /** The open offer, if any. */
  offer: OfficeOffer | null;
  /** ISO time the office last lost its holder; null while held. */
  vacantSince: string | null;
  /** Seat backend that fences the office (D054). */
  seatBackend: OfficeSeatBackend;
  /** Duty state. */
  duty: OfficeDuty;
  /** ISO time the row last changed. */
  updatedAt: string | null;
}

/** Kinds of office history events. */
export type OfficeEventKind =
  | 'designate'
  | 'renew'
  | 'offer'
  | 'claim'
  | 'decline'
  | 'release'
  | 'remind'
  | 'lapse'
  | 'duty';

/** One row of an office's history (`office_event`). */
export interface OfficeEvent {
  /** Monotonic event id. */
  id: number;
  /** Office id. */
  officeId: string;
  /** What happened. */
  kind: OfficeEventKind;
  /** Office epoch the event belongs to. */
  epoch: number;
  /** Agent the event concerns (designee, claimant, holder). */
  agent: string | null;
  /** Who caused it (owner, lead, `cleo` for the caretaker, `system`). */
  actor: string | null;
  /** Free-form detail (JSON text). */
  detail: string | null;
  /** ISO time. */
  at: string;
}

/** `cleo office show` result. */
export interface OfficeShowResult {
  /** The office. */
  office: OfficeRecord;
  /** Its history, newest first. */
  events: OfficeEvent[];
}

/** `cleo office list` result. */
export interface OfficeListResult {
  /** Every office matching the filter, plus every known scope without one (`unassigned`). */
  offices: OfficeRecord[];
  /** Count returned. */
  total: number;
  /** How many of them are `unassigned`. */
  unassigned: number;
  /** Scope sources that could not be read; a scope missing from `offices` is then unknown, not absent. */
  gaps: string[];
}
