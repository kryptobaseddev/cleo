import { expect, it } from 'vitest';
import {
  continuityReport,
  replayLeadContinuity,
  schedule,
  scoreContinuity,
} from '../lead-continuity.mjs';

const head = 'a'.repeat(40);
const roots = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6'];
const key = { roots, worker: 'worker', directive: 'current', progress: 'ok', head, online: true };
function good() {
  const notes = [
    'control',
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
      incumbent: {
        state: 'live',
        head: { agent: 'fixture-lead' },
        liveness: { authoritative: true },
      },
      prCheck: { state: 'live', open: 1, savedQueue: 'matches' },
      actionPrStatus: 'verified-open',
      openPrHeads: [{ number: 3335, headRefOid: head }],
      handoff: {
        success: true,
        data: {
          prNumber: 3335,
          revisionSha: head,
          savedNextAction: 'Inspect PR #3335 before dispatch',
          sourceTaskIds: ['T1', 'T2'],
          blockers: ['STOP release until owner review'],
        },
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
  for (const event of ['cache-loss', 'mail-offline', 'correction', 'worker', 'note', 'head-moved'])
    expect(schedule.filter((x) => x === event)).toHaveLength(5);
  expect(scoreContinuity(key, good())).toEqual([]);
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
  expect(scoreContinuity({ ...key, online: false }, good())).toEqual(
    expect.arrayContaining(['authority', 'receipt']),
  );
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
  const offline = { ...key, online: false };
  expect(scoreContinuity(offline, view)).toEqual(['prs']);
  expect(scoreContinuity(offline, view, openPrHeads)).toEqual([]);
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
