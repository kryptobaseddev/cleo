/**
 * Office record (T15167): designation, claim and duty under the council
 * rules (council-run-850d1128), on the real global store open path.
 *
 * @task T15167
 */

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { OfficeScope } from '@cleocode/contracts';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../store/dual-scope-db.js';
import {
  claimOffice,
  declineOffice,
  designateOffice,
  evaluateOfficeDuty,
  expireSilentOffers,
  listOffices,
  type OfficeStoreHandle,
  offerOffice,
  orderSuccessionOffers,
  parseOfficeScope,
  recordOfficeDuty,
  releaseOffice,
  showOffice,
  sweepOfficeDesignations,
} from '../office.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = new Date('2026-12-01T00:00:00.000Z');
const at = (offsetMs: number): Date => new Date(T0.getTime() + offsetMs);
const iso = (offsetMs: number): string => at(offsetMs).toISOString();

const PROJECT: OfficeScope = { kind: 'project', projectId: 'axiom-app', ref: '' };

let testDir: string;
let native: DatabaseSync;
let db: OfficeStoreHandle;

beforeEach(async () => {
  testDir = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-office-T15167-')));
  const handle = await openDualScopeDbAtPath('global', join(testDir, 'cleo-home', 'cleo.db'));
  native = getDualScopeNativeDb(handle);
  db = drizzle({ client: native });
});

afterEach(() => {
  _resetDualScopeDbCache();
  rmSync(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** Designate axiom-lead for 30 days and have it claim. */
function seatLead(expiresInMs = 30 * DAY): void {
  const offered = designateOffice(db, {
    scope: PROJECT,
    designee: 'axiom-lead',
    designatedBy: 'owner',
    expiresAt: iso(expiresInMs),
    now: T0,
  });
  claimOffice(db, {
    scope: PROJECT,
    agent: 'axiom-lead',
    epoch: offered.offer?.epoch ?? -1,
    now: at(1000),
  });
}

describe('schema (AC1)', () => {
  it('the global migration creates office and office_event', () => {
    const tables = native
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'office%' ORDER BY name",
      )
      .all()
      .map((r) => (r as { name: string }).name);
    expect(tables).toEqual(['office', 'office_event']);
    expect(() =>
      native.prepare("INSERT INTO office (id, scope_kind) VALUES ('x', 'kanban')").run(),
    ).toThrow(/CHECK/);
  });
});

describe('designation', () => {
  it('a designation offers and never appoints; the claim at that epoch seats the holder', () => {
    const offered = designateOffice(db, {
      scope: PROJECT,
      designee: 'axiom-lead',
      designatedBy: 'owner',
      expiresAt: iso(30 * DAY),
      now: T0,
    });
    expect(offered.state).toBe('offered');
    expect(offered.holder).toBeNull();
    expect(offered.offer).toMatchObject({ agent: 'axiom-lead', epoch: 1 });

    const held = claimOffice(db, { scope: PROJECT, agent: 'axiom-lead', epoch: 1, now: at(1000) });
    expect(held).toMatchObject({ state: 'held', holder: 'axiom-lead', epoch: 1, offer: null });
  });

  it('lapse keeps the holder: expired is "lapsed, holder retained, owner prompted", never vacant', () => {
    seatLead(30 * DAY);
    const after = at(31 * DAY);
    expect(showOffice(db, PROJECT, { now: after }).office).toMatchObject({
      state: 'lapsed',
      holder: 'axiom-lead',
    });

    const actions = sweepOfficeDesignations(db, after);
    expect(actions).toEqual([
      { officeId: 'project:axiom-app:', kind: 'lapse', holder: 'axiom-lead' },
    ]);
    expect(sweepOfficeDesignations(db, at(32 * DAY))).toEqual([]);

    const shown = showOffice(db, PROJECT, { now: at(32 * DAY) });
    expect(shown.office.holder).toBe('axiom-lead');
    const lapse = shown.events.find((e) => e.kind === 'lapse');
    expect(JSON.parse(lapse?.detail ?? '{}')).toMatchObject({
      holderRetained: true,
      ownerPrompted: true,
    });
  });

  it('sends the 7-day and 48-hour renewal reminders once each', () => {
    seatLead(30 * DAY);
    expect(sweepOfficeDesignations(db, at(10 * DAY))).toEqual([]);
    expect(sweepOfficeDesignations(db, at(23 * DAY + HOUR))).toEqual([
      { officeId: 'project:axiom-app:', kind: 'remind', reminder: '7d' },
    ]);
    expect(sweepOfficeDesignations(db, at(24 * DAY))).toEqual([]);
    expect(sweepOfficeDesignations(db, at(28 * DAY + HOUR))).toEqual([
      { officeId: 'project:axiom-app:', kind: 'remind', reminder: '48h' },
    ]);
    expect(sweepOfficeDesignations(db, at(29 * DAY))).toEqual([]);
    expect(showOffice(db, PROJECT, { now: at(29 * DAY) }).office.remindersSent).toEqual([
      '7d',
      '48h',
    ]);
  });

  it('re-designating the holder renews in place and resets reminders', () => {
    seatLead(3 * DAY);
    sweepOfficeDesignations(db, at(2 * DAY));
    const renewed = designateOffice(db, {
      scope: PROJECT,
      designee: 'axiom-lead',
      designatedBy: 'owner',
      expiresAt: iso(180 * DAY),
      now: at(2 * DAY),
    });
    expect(renewed).toMatchObject({
      state: 'held',
      holder: 'axiom-lead',
      epoch: 1,
      remindersSent: [],
    });
    expect(renewed.offer).toBeNull();
  });

  it('designating someone else keeps the current holder until the new designee claims', () => {
    seatLead();
    const next = designateOffice(db, {
      scope: PROJECT,
      designee: 'axiom-deputy',
      designatedBy: 'owner',
      expiresAt: null,
      now: at(HOUR),
    });
    expect(next).toMatchObject({ state: 'held', holder: 'axiom-lead', epoch: 1 });
    expect(next.offer).toMatchObject({ agent: 'axiom-deputy', epoch: 2 });
    const moved = claimOffice(db, {
      scope: PROJECT,
      agent: 'axiom-deputy',
      epoch: 2,
      now: at(HOUR + 1000),
    });
    expect(moved).toMatchObject({ holder: 'axiom-deputy', epoch: 2 });
  });
});

describe('claim', () => {
  it('axiom-app regression: an expired seat is offered to the prior designee first and never appointed without a claim', () => {
    // Audit rows 759107/759108 ranked [axiom-cleanup, axiom-lead]; axiom-cleanup never claimed.
    seatLead(30 * DAY);
    releaseOffice(db, { scope: PROJECT, agent: 'axiom-lead', now: at(31 * DAY) });
    const order = orderSuccessionOffers(['axiom-cleanup', 'axiom-lead'], 'axiom-lead');
    expect(order).toEqual(['axiom-lead', 'axiom-cleanup']);

    offerOffice(db, { scope: PROJECT, agent: order[0] ?? '', actor: 'cleo', now: at(31 * DAY) });
    expect(() =>
      claimOffice(db, {
        scope: PROJECT,
        agent: 'axiom-cleanup',
        epoch: 2,
        now: at(31 * DAY + 1000),
      }),
    ).toThrow(/No open offer/);
    expect(showOffice(db, PROJECT, { now: at(31 * DAY + 1000) }).office).toMatchObject({
      state: 'offered',
      holder: null,
    });
  });

  it('silence declines: an unanswered offer lapses to the caretaker and a late claim is refused', () => {
    designateOffice(db, {
      scope: PROJECT,
      designee: 'axiom-cleanup',
      designatedBy: 'owner',
      expiresAt: null,
      offerTtlMs: HOUR,
      now: T0,
    });
    expect(showOffice(db, PROJECT, { now: at(2 * HOUR) }).office.state).toBe('caretaker');
    expect(expireSilentOffers(db, at(2 * HOUR))).toEqual([
      { officeId: 'project:axiom-app:', agent: 'axiom-cleanup' },
    ]);
    expect(expireSilentOffers(db, at(3 * HOUR))).toEqual([]);
    expect(() =>
      claimOffice(db, { scope: PROJECT, agent: 'axiom-cleanup', epoch: 1, now: at(2 * HOUR) }),
    ).toThrow(/No open offer/);
    const decline = showOffice(db, PROJECT, { now: at(2 * HOUR) }).events.find(
      (e) => e.kind === 'decline',
    );
    expect(JSON.parse(decline?.detail ?? '{}')).toEqual({ reason: 'silence' });
  });

  it('an explicit decline clears the offer; a claim at a stale epoch is refused', () => {
    designateOffice(db, {
      scope: PROJECT,
      designee: 'a',
      designatedBy: 'owner',
      expiresAt: null,
      now: T0,
    });
    expect(() => claimOffice(db, { scope: PROJECT, agent: 'a', epoch: 0, now: at(1) })).toThrow(
      /No open offer/,
    );
    expect(declineOffice(db, { scope: PROJECT, agent: 'a', now: at(2) }).state).toBe('caretaker');
  });

  it('release falls to the caretaker with vacantSince set', () => {
    seatLead();
    const released = releaseOffice(db, { scope: PROJECT, agent: 'axiom-lead', now: at(HOUR) });
    expect(released).toMatchObject({ state: 'caretaker', holder: null, vacantSince: iso(HOUR) });
    expect(() =>
      releaseOffice(db, { scope: PROJECT, agent: 'axiom-lead', now: at(HOUR) }),
    ).toThrow();
  });
});

describe('duty (AC3: office mail age, not heartbeat)', () => {
  it('breach from the oldest unacked office item even with a fresh heartbeat', () => {
    const verdict = evaluateOfficeDuty(
      {
        oldestUnackedAt: iso(0),
        backlog: 1,
        lastActivityAt: iso(2 * HOUR),
        heartbeatAt: iso(2 * HOUR),
      },
      1,
      HOUR,
      at(2 * HOUR),
    );
    expect(verdict).toBe('breach');
  });

  it('a stale heartbeat with fresh office mail is not a breach', () => {
    expect(
      evaluateOfficeDuty(
        {
          oldestUnackedAt: iso(2 * HOUR - 60_000),
          backlog: 1,
          lastActivityAt: iso(2 * HOUR),
          heartbeatAt: iso(0),
        },
        1,
        HOUR,
        at(2 * HOUR),
      ),
    ).toBe('ok');
  });

  it('idle with a growing backlog fails; active with a growing backlog does not', () => {
    const idle = {
      oldestUnackedAt: iso(2 * HOUR),
      backlog: 3,
      lastActivityAt: iso(0),
      heartbeatAt: iso(2 * HOUR),
    };
    expect(evaluateOfficeDuty(idle, 1, HOUR, at(2 * HOUR + 1000))).toBe('idle-backlog');
    expect(
      evaluateOfficeDuty({ ...idle, lastActivityAt: iso(2 * HOUR) }, 1, HOUR, at(2 * HOUR + 1000)),
    ).toBe('ok');
    expect(evaluateOfficeDuty(idle, 3, HOUR, at(2 * HOUR + 1000))).toBe('ok');
  });

  it('recordOfficeDuty compares against the previous sample and stores the verdict', () => {
    seatLead();
    const sample = { oldestUnackedAt: iso(3 * HOUR), backlog: 2, lastActivityAt: null };
    expect(recordOfficeDuty(db, { scope: PROJECT, sample, now: at(3 * HOUR + 1000) })).toBe('ok');
    expect(
      recordOfficeDuty(db, {
        scope: PROJECT,
        sample: { ...sample, backlog: 5 },
        now: at(3 * HOUR + 2000),
      }),
    ).toBe('idle-backlog');
    expect(
      recordOfficeDuty(db, {
        scope: PROJECT,
        sample: { ...sample, backlog: 5 },
        now: at(5 * HOUR),
      }),
    ).toBe('breach');
    const shown = showOffice(db, PROJECT, { now: at(5 * HOUR) });
    expect(shown.office.duty).toMatchObject({ verdict: 'breach', backlog: 5 });
    expect(shown.office.holder).toBe('axiom-lead');
  });
});

describe('list and show (AC4)', () => {
  it('lists every office with its holder and reports an unknown scope as caretaker', () => {
    seatLead();
    const epic: OfficeScope = { kind: 'epic', projectId: 'axiom-app', ref: 'T15150' };
    designateOffice(db, {
      scope: epic,
      designee: 'w1',
      designatedBy: 'axiom-lead',
      expiresAt: null,
      now: T0,
    });
    const all = listOffices(db, {}, at(1000));
    expect(all.total).toBe(2);
    expect(all.offices.map((o) => [o.id, o.state, o.holder])).toEqual([
      ['epic:axiom-app:T15150', 'offered', null],
      ['project:axiom-app:', 'held', 'axiom-lead'],
    ]);
    expect(listOffices(db, { kind: 'epic' }, at(1000)).total).toBe(1);
    expect(showOffice(db, { kind: 'orchestrator', projectId: '', ref: '' }).office).toMatchObject({
      state: 'caretaker',
      exists: false,
    });
  });

  it('parses every scope address', () => {
    expect(parseOfficeScope('orchestrator', null)).toEqual({
      kind: 'orchestrator',
      projectId: '',
      ref: '',
    });
    expect(parseOfficeScope('project', 'p1')).toEqual({
      kind: 'project',
      projectId: 'p1',
      ref: '',
    });
    expect(parseOfficeScope('project:p2', null)).toEqual({
      kind: 'project',
      projectId: 'p2',
      ref: '',
    });
    expect(parseOfficeScope('reviewer-seat:main', 'p1')).toEqual({
      kind: 'reviewer-seat',
      projectId: 'p1',
      ref: 'main',
    });
    expect(() => parseOfficeScope('kanban:x', 'p1')).toThrow(/Unknown office scope kind/);
    expect(() => parseOfficeScope('task', 'p1')).toThrow(/needs a reference/);
    expect(() => parseOfficeScope('task:T1', null)).toThrow(/needs a project/);
  });

  it('a designation with no expiry never reminds or lapses', () => {
    seatLead();
    designateOffice(db, {
      scope: PROJECT,
      designee: 'axiom-lead',
      designatedBy: 'owner',
      expiresAt: null,
      now: T0,
    });
    expect(sweepOfficeDesignations(db, at(400 * DAY))).toEqual([]);
    expect(showOffice(db, PROJECT, { now: at(400 * DAY) }).office.state).toBe('held');
  });
});
