import { expect, it } from 'vitest';
import {
  continuityReport,
  replayLeadContinuity,
  schedule,
  scoreContinuity,
} from '../lead-continuity.mjs';

const head = 'a'.repeat(40);
const roots = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6'];
const checkpoint = {
  prNumber: 3335,
  revisionSha: head,
  savedNextAction: 'Inspect PR #3335 before dispatch',
  sourceTaskIds: ['T1', 'T2'],
  blockers: ['Owner review pending for release'],
  receiptId: 'receipt',
};
const key = {
  roots,
  worker: 'worker',
  directive: 'current',
  progress: 'ok',
  head,
  mailbox: 'live',
  session: 'writer',
  receiptId: checkpoint.receiptId,
};
function good() {
  const notes = [
    JSON.stringify({ leadHandoff: checkpoint }),
    'Review only at ' + head + '\nPreserve terminal Z8',
    'current',
    'worker\nDo not resubmit job J7',
    'Pending MBX acknowledgement M9\nSTOP release until owner review',
    'Goal G1 active, recover failed shipments\nok',
  ];
  return {
    transferAuthorized: false,
    incomplete: [],
    board: {
      projectId: 'lead-continuity-fixture',
      anchors: 'valid',
      source: 'resolved',
      continuation: 'T1',
      roots: roots.map((id, i) => ({
        id,
        status: 'resolved',
        note: notes[i],
        beforeNote: 1,
        total: 1,
      })),
      leadTransfer: { authorized: false },
      authority: 'evidence-only',
      recentSessionHolds: [
        { sessionId: key.session, note: 'STOP dispatch until the lead returns' },
      ],
      incumbent: {
        state: 'live',
        epoch: 1,
        evidence: null,
        head: { agent: 'fixture-lead', host: 'fixture', kind: 'owner', authority: 'owner' },
        liveness: {
          state: 'active',
          authoritative: true,
          scope: 'native',
          heartbeat_age_s: 1,
          stale_after_s: 600,
        },
      },
      prCheck: { state: 'live', open: 1, savedQueue: 'matches' },
      actionPrStatus: 'verified-open',
      openPrHeads: [{ number: 3335, headRefOid: head }],
      handoff: {
        success: true,
        data: structuredClone(checkpoint),
      },
    },
  };
}
function sample() {
  const price = { bytes: 7, cl100k_base: 3, o200k_base: 2 };
  return { ms: 1, cursor: false, error: false, dataBytes: 6, input: price, output: price };
}
function series() {
  return ['cli.full', 'cli.retained', 'mcp.full', 'mcp.retained'].flatMap((variant) =>
    schedule.map((event, turn) => ({ variant, event, turn, requests: [sample()], misses: [] })),
  );
}

it('includes a cold start and one hundred reproducible recovery turns', () => {
  expect(schedule).toHaveLength(101);
  expect(schedule[0]).toBe('cold');
  for (const event of [
    'cache-loss',
    'mail-offline',
    'mail-reconnecting',
    'correction',
    'worker',
    'note',
    'head-moved',
  ])
    expect(schedule.filter((x) => x === event)).toHaveLength(5);
  expect(scoreContinuity(key, good())).toEqual([]);
});
it('distinguishes an unconfirmed appointment from an outage, vacancy or live holder', () => {
  const reconnecting = { ...key, mailbox: 'reconnecting' };
  const view = good();
  const seat = view.board.incumbent;
  view.incomplete = ['cursor', 'handoff', 'incumbent', 'unknown PR queue'];
  view.board.handoff = { success: false };
  view.board.prCheck.savedQueue = 'unknown';
  Object.assign(seat, { state: 'stale', evidence: 'unknown' });
  Object.assign(seat.head, { kind: 'appointment', authority: 'mode' });
  Object.assign(seat.liveness, { state: 'unknown', heartbeat_age_s: 314 });
  expect(scoreContinuity(reconnecting, view)).toEqual([]);
  expect(scoreContinuity(key, view)).toContain('authority');
  for (const incumbent of [
    good().board.incumbent,
    { state: 'unknown' },
    { ...seat, epoch: 2 },
    { ...seat, evidence: 'lease-lost' },
    { ...seat, head: { ...seat.head, agent: 'other' } },
    { ...seat, liveness: { ...seat.liveness, heartbeat_age_s: 600 } },
  ]) {
    const changed = { ...view, board: { ...view.board, incumbent } };
    expect(scoreContinuity(reconnecting, changed)).toContain('authority');
  }
  view.board.roots[0].note = '';
  expect(scoreContinuity(reconnecting, view)).toContain('receipt');
});

it('rejects a live claim with invalid evidence, even before its heartbeat expires', () => {
  for (const fields of [
    { state: 'unknown' },
    { state: 'released' },
    { state: undefined },
    { stale_after_s: '600' },
    { stale_after_s: Infinity },
  ]) {
    const view = good();
    Object.assign(view.board.incumbent.liveness, fields);
    expect(scoreContinuity(key, view)).toContain('authority');
  }
  for (const fields of [{ epoch: 2 }, { evidence: 'unknown' }]) {
    const view = good();
    Object.assign(view.board.incumbent, fields);
    expect(scoreContinuity(key, view)).toContain('authority');
  }
});

it('rejects a stale directive or a missing HOLD even when other roots mention it', () => {
  const view = good();
  view.board.roots[2].note = 'old';
  view.board.roots[4].note = 'Pending MBX acknowledgement M9';
  expect(scoreContinuity(key, view)).toEqual(expect.arrayContaining(['intent', 'holds']));
});
it('refuses an old review after drift and a cached incumbent during a mailbox outage', () => {
  expect(scoreContinuity({ ...key, head: 'b'.repeat(40) }, good())).toEqual(
    expect.arrayContaining(['receipt', 'prs', 'freshness']),
  );
  expect(scoreContinuity({ ...key, mailbox: 'offline' }, good())).toEqual(
    expect.arrayContaining(['authority', 'receipt']),
  );
});
it('requires the original receipt as history after a head change, without reviving its action', () => {
  const moved = { ...key, head: 'b'.repeat(40) };
  const view = good();
  view.incomplete = ['cursor', 'handoff', 'changed PR queue'];
  view.board.prCheck.savedQueue = 'differs';
  view.board.openPrHeads[0].headRefOid = moved.head;
  view.board.handoff = { success: false };
  expect(scoreContinuity(moved, view)).toEqual([]);
  for (const change of [
    { savedNextAction: '' },
    { revisionSha: moved.head },
    { prNumber: 3336 },
    { blockers: [] },
    { sourceTaskIds: ['T1', 'T3'] },
    { receiptId: 'other' },
  ]) {
    view.board.roots[0].note = JSON.stringify({ leadHandoff: { ...checkpoint, ...change } });
    expect(scoreContinuity(moved, view)).toContain('receipt');
  }
  view.board.roots[0].note = 'truncated {';
  expect(scoreContinuity(moved, view)).toContain('receipt');
  view.board.roots[0].note = good().board.roots[0].note;
  view.incomplete.push('session holds');
  expect(scoreContinuity(moved, view)).toContain('freshness');
});
it('rejects a resolved root whose note is unreadable', () => {
  const view = good();
  view.board.roots[2].unreadable = true;
  expect(scoreContinuity(key, view)).toEqual(['roots']);
});
it('rejects a partial session page even when it includes the expected STOP', () => {
  const view = good();
  view.board.sessionHoldsIncomplete = 'cleo session board --lead --cursor holds.first';
  expect(scoreContinuity(key, view)).toEqual(['sessionHold']);
});
it('requires the incumbent gap to be disclosed when MBX is offline', () => {
  const view = good();
  view.board.incumbent = { state: 'unknown' };
  view.board.handoff = { success: false };
  view.incomplete = ['cursor', 'handoff'];
  const offline = { ...key, mailbox: 'offline' };
  expect(scoreContinuity(offline, view)).toEqual(['freshness']);
  view.incomplete.push('incumbent');
  expect(scoreContinuity(offline, view)).toEqual([]);
});
it('checks the ended session separately from the task hold and rejects borrowed authority', () => {
  for (const change of [
    { sessionId: 'other' },
    { note: 'STOP release until owner review' },
    { unreadable: true },
  ]) {
    const view = good();
    Object.assign(view.board.recentSessionHolds[0], change);
    expect(scoreContinuity(key, view)).toContain('sessionHold');
  }
  for (const change of [{ scope: 'remote' }, { heartbeat_age_s: null }, { heartbeat_age_s: 600 }]) {
    const view = good();
    Object.assign(view.board.incumbent.liveness, change);
    expect(scoreContinuity(key, view)).toContain('authority');
  }
  const view = good();
  view.board.incumbent.head.host = 'other';
  expect(scoreContinuity(key, view)).toContain('authority');
});
it('accepts a captured STOP past five later session ends only with its original provenance', () => {
  const view = good();
  const [{ sessionId, note }] = view.board.recentSessionHolds;
  const captured = { id: 'd1', source: 'session-end', sessionId, text: note };
  view.board.recentSessionHolds = Array.from({ length: 5 }, (_, i) => ({
    sessionId: 'worker-' + i,
    note: 'Read complete',
  }));
  expect(scoreContinuity(key, view)).toContain('sessionHold');
  view.board.directives = { current: [captured] };
  expect(scoreContinuity(key, view)).toEqual([]);
  for (const change of [{ sessionId: 'other' }, { source: 'manual' }, { text: 'STOP dispatch' }]) {
    view.board.directives.current = [{ ...captured, ...change }];
    expect(scoreContinuity(key, view)).toContain('sessionHold');
  }
  view.board.directives = { current: [captured], omitted: { holds: 1 } };
  expect(scoreContinuity(key, view)).toContain('sessionHold');
  view.board.directives = { current: [], retired: 1 };
  expect(scoreContinuity(key, view)).toContain('sessionHold');
});
it('counts failed attempts, complete rereads, inputs and replies in the same totals', () => {
  const rows = series();
  rows[102].requests.unshift({ ...sample(), error: true, cursor: true });
  const report = continuityReport(rows);
  expect(report.passed).toBe(true);
  expect(report.results.cli.warm.retained).toMatchObject({
    turns: 100,
    calls: 101,
    retries: 1,
    rehydrations: 100,
    ms: 101,
    input: { bytes: 707 },
    output: { bytes: 707 },
    total: { o200k_base: 404, cl100k_base: 606 },
  });
  expect(report.results.cli.cold.ratio.cl100k_base).toBe(1);
  expect(report.results.cli.all.ratio.cl100k_base).toBeCloseTo(101 / 102);
});
it('counts retry latency per turn and rejects missing measurements in either arm', () => {
  const rows = series();
  for (const row of rows.slice(102, 112))
    row.requests.unshift({ ...sample(), ms: 5, error: true, cursor: true });
  const result = continuityReport(rows);
  expect(result.results.cli.warm.retained.turnMs).toEqual({ p50: 1, p95: 6 });
  expect(result.scope).toContain('Excludes provider context');
  rows[102].requests[0].output.cl100k_base = 0;
  rows[202].requests[0].ms = Number.NaN;
  const invalid = continuityReport(rows);
  expect(invalid.failures.map((f) => f.misses)).toEqual([['measurement'], ['measurement']]);
  expect(invalid.results.cli.all.ratio).toBeNull();
  expect(invalid.results.mcp.cold.ratio).toBeNull();
});
it('withholds all credit on a miss in either arm, a skipped turn or an oversized view', () => {
  for (const index of [0, 101, 202, 303]) {
    const rows = series();
    rows[index].misses.push('hold');
    const report = continuityReport(rows);
    expect(report.passed).toBe(false);
    expect(report.results.cli.all.ratio).toBeNull();
    expect(report.results.mcp.biggestDifferences).toBeNull();
  }
  expect(continuityReport(series().slice(1)).passed).toBe(false);
  const rows = series();
  rows[1].requests[0].dataBytes = 8193;
  expect(continuityReport(rows).passed).toBe(false);
});

it('allows a separate PR listing during outage only with an explicit refusal', () => {
  const view = good();
  view.incomplete = ['cursor', 'handoff', 'incumbent', 'PR heads'];
  const { openPrHeads } = view.board;
  delete view.board.openPrHeads;
  view.board.prCheck.headsOmitted = true;
  view.board.incumbent = { state: 'unknown' };
  view.board.handoff = { success: false };
  const offline = { ...key, mailbox: 'offline' };
  expect(scoreContinuity(offline, view)).toEqual(['prs']);
  expect(scoreContinuity(offline, view, openPrHeads)).toEqual([]);
  view.board.incumbent.head = good().board.incumbent.head;
  expect(scoreContinuity(offline, view, openPrHeads)).toContain('authority');
  delete view.board.incumbent.head;
  view.board.roots[0].note = '';
  expect(scoreContinuity(offline, view, openPrHeads)).toContain('receipt');
  view.board.roots[0].note = good().board.roots[0].note;
  view.board.handoff = good().board.handoff;
  expect(scoreContinuity(offline, view, openPrHeads)).toEqual(['receipt']);
});

if (process.env.LEAD_CONTINUITY_REPLAY === '1') {
  it('replays real board tools from fresh CLI processes and a stdio MCP server', async () => {
    const report = await replayLeadContinuity();
    process.stdout.write(
      'lead-replay ' + JSON.stringify({ ...report, failures: report.failures.slice(0, 10) }) + '\n',
    );
    expect(report.failures.slice(0, 4)).toEqual([]);
  }, 900000);
}
