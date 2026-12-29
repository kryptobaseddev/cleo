/**
 * Unit tests for MVI record projection (T9922 / Saga T9855 / E8.3).
 *
 * Verifies the per-kind allow-lists, the dispatch-level routing table, and
 * the opt-out resolver.
 */

import { TokenEstimator } from '@cleocode/lafs';
import { describe, expect, it } from 'vitest';
import {
  applyProjectionPlan,
  capEnvelopeData,
  PROJECTION_PLANS,
  projectMVI,
  projectMvi,
  projectMviList,
  resolveProjectionMode,
  WITHHELD_KEY,
} from '../mvi-projection.js';

describe('T15483 project workstream reads on capped session start', () => {
  const previousSessionId = 'ses_worker';
  const empty = { sessionId: previousSessionId, agent: 'shared', note: 'Stopped' };
  const writer = {
    sessionId: 'ses_writer',
    agent: 'shared',
    continuation: { nextActions: ['Verify PRs'] },
  };
  const start = (workstreams: unknown[]) => ({
    id: 'ses_new',
    scope: { type: 'global' },
    previousSessionId,
    previousHandoff: { note: 'Worker stopped' },
    briefing: { projectHandoff: { workstreams }, padding: '界'.repeat(12000) },
  });
  const options = { fullView: 'cleo briefing --full' };

  it('keeps the chain and both exact reads without selecting by agent or repeating instructions', () => {
    const source = start([empty, writer, { sessionId: 'ses_older', nextAction: 'Older action' }]);
    const cut = capEnvelopeData(source, options);
    expect(cut.bytes).toBeLessThanOrEqual(8192);
    expect(cut.data).toMatchObject({
      previousSessionId,
      previousHandoff: { note: 'Worker stopped' },
      projectHandoffRead: {
        cli: 'cleo session show ses_writer --include debrief',
        mcp: {
          name: 'cleo_session_show',
          arguments: { sessionId: 'ses_writer', include: 'debrief' },
        },
      },
    });
    expect(source).not.toHaveProperty('projectHandoffRead');
    expect(source.briefing.projectHandoff.workstreams).toHaveLength(3);
  });

  it('T15615 points past generated claim steps to the original written instructions', () => {
    const generated = {
      ...writer,
      sessionId: 'ses_orphan',
      generatedContinuation: true,
      nextAction: 'Adopt claim',
    };
    const cut = capEnvelopeData(start([generated, writer]), options);
    expect(cut.data).toHaveProperty('projectHandoffRead.mcp.arguments.sessionId', 'ses_writer');
    expect(capEnvelopeData(start([generated]), options).data).not.toHaveProperty(
      'projectHandoffRead',
    );
  });

  it('routes an under-cap start only to its own epic and does not alter the full workstream list', () => {
    const other = { ...writer, sessionId: 'ses_foreign', key: 'epic:T11' };
    const local = { ...writer, key: 'epic:T10' };
    const source = start([other, local]);
    const small = {
      ...source,
      scope: { type: 'epic', rootTaskId: 'T10' },
      briefing: { projectHandoff: source.briefing.projectHandoff },
    };
    const result = capEnvelopeData(small, options);
    expect(result.capped).toBe(false);
    expect(result.data).toMatchObject({
      ...small,
      projectHandoffRead: { mcp: { arguments: { sessionId: 'ses_writer' } } },
    });
    for (const scope of [{ type: 'epic', epicId: 'T12' }, { type: 'epic' }, { type: 'invalid' }]) {
      expect(capEnvelopeData({ ...small, scope }, options).data).not.toHaveProperty(
        'projectHandoffRead',
      );
    }
  });

  it('points to blockers even when the projected workstream cannot retain the original instructions', () => {
    const row = { sessionId: 'ses_hold', continuation: { blockers: ['界'.repeat(12000)] } };
    const cut = capEnvelopeData(start([row]), options);
    expect(cut.bytes).toBeLessThanOrEqual(8192);
    expect(cut.data).toHaveProperty('projectHandoffRead.mcp.arguments.sessionId', 'ses_hold');
  });

  it('omits redundant, absent and unsafe reads without substituting an older writer', () => {
    for (const rows of [
      [],
      [empty],
      [{ ...writer, sessionId: previousSessionId }],
      [{ ...writer, sessionId: 'bad; command' }, writer],
      [{ ...writer, sessionId: 'x'.repeat(500) }],
    ]) {
      expect(capEnvelopeData(start(rows), options).data).not.toHaveProperty('projectHandoffRead');
    }
  });
});

it('keeps session identity and live focus intact under a large history (T15400)', () => {
  const options = { fullView: 'cleo session status --full' };
  const identity = {
    hasActiveSession: true,
    unbound: true,
    overrideCount: 2,
    session: { id: 'ses_123', status: 'active', taskWork: { taskId: 'T2', setAt: null } },
    taskWork: { currentTask: 'T1' },
  };
  expect(capEnvelopeData(identity, options).data).toBe(identity);
  const history = JSON.stringify({ note: '界'.repeat(10000) });
  const large = {
    ...identity,
    session: { handoffJson: history, debriefJson: history, ...identity.session },
    taskWork: { sessionNotes: Array(3000).fill('past work'), ...identity.taskWork },
  };
  const result = capEnvelopeData(large, options);
  expect(result.bytes).toBeLessThanOrEqual(8192);
  expect(result.data).toMatchObject(identity);
  expect(result.data).not.toHaveProperty('session.debriefJson');
  expect(result.data).not.toHaveProperty('session.handoffJson');
  expect(large.session.debriefJson).toBe(history);
  expect(large.taskWork.sessionNotes).toHaveLength(3000);
});

it('reserves project evidence before unrelated diagnostics in the byte cap (T15163)', () => {
  const anchorInput = {
    projectAnchors: {
      status: 'valid',
      projectRoot: '/project',
      file: '/project/.cleo/project.json',
      expectedProjectId: 'p',
      projectId: 'p',
      sha256: 'f'.repeat(64),
      authority: 'unassessed',
      conflicts: 'unassessed',
      roots: [
        {
          reference: { kind: 'task', id: 'T10' },
          status: 'resolved',
          task: {
            id: 'T10',
            liveness: 'unknown',
            title: '根'.repeat(17000),
            linkedPrs: [
              {
                prNumber: 5,
                headSha: 'head',
                refreshedAt: 'now',
                staleVerdictCount: 1,
                verdicts: [{ stale: true }],
              },
            ],
          },
        },
      ],
      index: {
        status: 'mismatched',
        reference: { kind: 'document', slug: 'project-index', sha256: 'a'.repeat(64) },
        document: { slug: 'project-index', sha256: 'b'.repeat(64), contentVerified: false },
      },
      continuation: { reference: { kind: 'task', id: 'T11' }, status: 'missing', reason: 'gone' },
      source: {
        reference: { kind: 'decision', id: 'D12' },
        status: 'unavailable',
        reason: '?'.repeat(12000),
      },
    },
    totals: { all: 8000 },
    open: { active: 33 },
    next: 'cleo resume',
  };
  const payload = {
    warnings: ['diagnostic'.repeat(3000)],
    resume: anchorInput,
    knowledgeCoverage: { text: 'other'.repeat(3000) },
  };
  const result = capEnvelopeData(payload, { fullView: 'cleo briefing --full' });
  expect(result.bytes).toBeLessThanOrEqual(8192);
  expect(result.bytes).toBe(Buffer.byteLength(JSON.stringify(result.data)));
  expect(result.data).toMatchObject({
    resume: {
      totals: anchorInput.totals,
      open: anchorInput.open,
      projectAnchors: {
        sha256: anchorInput.projectAnchors.sha256,
        index: anchorInput.projectAnchors.index,
        continuation: anchorInput.projectAnchors.continuation,
        roots: [
          {
            reference: { id: 'T10' },
            task: {
              liveness: 'unknown',
              linkedPrs: anchorInput.projectAnchors.roots[0]?.task.linkedPrs,
            },
          },
        ],
        source: { reference: { id: 'D12' }, status: 'unavailable' },
        authority: 'unassessed',
      },
    },
    _capped: { trimmed: expect.arrayContaining(['/resume']) },
  });
  expect(anchorInput.projectAnchors.roots[0]?.task.title).toHaveLength(17000);
});

it('retains entry points alongside a bounded review history when unrelated fields cannot shrink', () => {
  const verdicts = Array.from({ length: 1000 }, (_, index) => ({
    id: String(index),
    stale: index === 999,
  }));
  const pr = {
    prNumber: 1,
    headSha: 'a'.repeat(40),
    staleVerdictCount: 1,
    refreshedAt: '2026-12-20',
    verdicts,
  };
  const summary = {
    totals: { all: 501 },
    open: { active: 5 },
    projectAnchors: {
      status: 'valid',
      authority: 'unassessed',
      roots: [{ reference: { id: 'T1' }, task: { liveness: 'unknown', linkedPrs: [pr] } }],
    },
  };
  const input = {
    resume: summary,
    ...Object.fromEntries(Array.from({ length: 3000 }, (_, i) => ['tiny' + i, i])),
  };
  const result = capEnvelopeData(input, { fullView: 'cleo briefing --full' });
  expect(result.bytes).toBeLessThanOrEqual(8192);
  expect(result.data).toMatchObject({
    resume: {
      totals: summary.totals,
      projectAnchors: {
        roots: [
          {
            task: {
              liveness: 'unknown',
              linkedPrs: [{ ...pr, verdicts: [verdicts[999], verdicts[0]] }],
            },
          },
        ],
      },
    },
    _capped: { trimmed: ['/'] },
  });
  expect(pr.verdicts).toHaveLength(1000);
});

it('retains nested entry points after the smaller middleware cap and an unshrinkable sibling cut', () => {
  const projectAnchors = {
    projectId: 'axiom',
    roots: [{ reference: { id: 'T12' } }],
    index: { reference: { slug: 'all-work' }, status: 'resolved' },
    continuation: {
      reference: { id: 'T18' },
      status: 'resolved',
      task: { title: 'A'.repeat(96) + ' · cleo show T18 --field /data/task/notes/25' },
    },
  };
  const essential = {
    projectAnchors,
    totals: { all: 4206 },
    open: { active: 19 },
    next: 'cleo resume',
    registeredJobs: {
      available: true,
      counts: { held: 4, running: 1, unknown: 0, gone: 0 },
      preview: Array.from({ length: 4 }, (_, i) => ({
        id: 'job_' + i,
        state: 'gone',
        purpose: 'p'.repeat(96),
        holdReason: 'r'.repeat(96),
      })),
      truncated: true,
      cli: 'cleo session job list',
      mcp: 'cleo_session_job_list {}',
    },
  };
  const ready = Array.from({ length: 900 }, (_, i) => 'T' + i);
  const resume = { ...essential, ready, waitingOn: { owner: { total: 900, ids: ready } } };
  for (const extras of [{}, Object.fromEntries(ready.map((id) => [id, 1]))]) {
    const cut = capEnvelopeData(
      { resume, ...extras },
      { fullView: 'cleo briefing --full', capBytes: 6553 },
    );
    expect(cut.bytes).toBeLessThanOrEqual(6553);
    expect(cut.data).toMatchObject({ resume: essential, _truncated: true });
    expect(ready).toHaveLength(900);
  }
  const tight = capEnvelopeData({ resume }, { fullView: 'cleo briefing --full', capBytes: 1200 });
  expect(tight.bytes).toBeLessThanOrEqual(1200);
  expect(tight.data).toMatchObject({
    resume: { ...essential, registeredJobs: { ...essential.registeredJobs, preview: [] } },
  });
  expect(essential.registeredJobs.preview).toHaveLength(4);
});

it('T15942 fits task-note holds, an owner wait and the recovery warning in the smaller fallback', () => {
  const read = 'cleo session board --lead --crash-checkpoint';
  const leadCheckpoint = {
    ownerWait: { state: 'unknown', read },
    text: 'Derived from local records, unconfirmed. No saved lead action.',
    freshness: 'unknown',
    recovery: { read },
  };
  const resume = {
    projectAnchors: {
      roots: [{ reference: { id: 'T10' } }],
      standingHolds: {
        total: 1,
        notes: [{ taskId: 'T10', beforeNote: 1, text: 'HOLD until T11 is verified.' }],
      },
    },
    totals: { all: 50 },
    open: { active: 2 },
    next: 'cleo resume',
    leadCheckpoint,
  };
  const recovery = {
    read,
    intent: null,
    tasks: ['T10'],
    workers: ['worker-10'],
    jobs: ['job-10'],
    mail: [{ id: '01MAIL', subject: 'Review the hold before proceeding' }],
    openPrHeads: [{ number: 12, headRefOid: 'a'.repeat(40) }],
    available: { tasks: 1, workers: 1, jobs: 1, mail: 1 },
    omitted: { tasks: 0, workers: 0, jobs: 0, mail: 0 },
  };
  const cut = capEnvelopeData(
    {
      resume: { ...resume, leadCheckpoint: { ...leadCheckpoint, recovery } },
      ...Object.fromEntries(Array.from({ length: 400 }, (_, i) => ['x' + i, i])),
    },
    { fullView: 'cleo briefing --full', capBytes: 1024 },
  );
  expect(cut.bytes).toBeLessThanOrEqual(1024);
  expect(cut.data).toMatchObject({ resume, _capped: { trimmed: ['/'] } });
  expect(cut.data).toHaveProperty('resume.leadCheckpoint.recovery', { read });
  expect(recovery.tasks).toEqual(['T10']);
});

it('keeps ranked memory and whole fetch commands through both startup paths (T15394)', () => {
  const lesson = {
    id: 'O-17',
    rule: 'Check ownership before restarting the watcher',
    scope: 'project',
    _next: { fetch: 'cleo memory fetch O-17' },
  };
  const ref = { id: 'D42', scope: 'global', _next: { fetch: 'cleo memory fetch D42' } };
  const input = {
    lastSession: { handoff: { note: 'Keep the hold' } },
    lessons: [lesson, { rule: 'history'.repeat(4000) }],
    currentGuidance: [{ ...ref, title: '長'.repeat(2000) }],
  };
  const expected = { lessons: [lesson], currentGuidance: [ref], lastSession: input.lastSession };
  const direct = capEnvelopeData(input, { fullView: 'cleo briefing --full' });
  const nested = capEnvelopeData({ id: 's', briefing: input }, { fullView: 'cleo session show' });
  expect(direct.data).toMatchObject(expected);
  expect(nested.data).toMatchObject({ id: 's', briefing: expected });
  const crowded = {
    ...input,
    lessons: [{ ...lesson, rule: 'a'.repeat(260) }],
    currentGuidance: [{ ...ref, title: 'b'.repeat(245) }],
    history: Object.fromEntries(Array.from({ length: 500 }, (_, i) => [i, true])),
  };
  const tight = capEnvelopeData(crowded, { fullView: 'cleo briefing --full', capBytes: 680 });
  expect(tight.data).toMatchObject({
    lessons: [{ id: lesson.id, _next: lesson._next }],
    currentGuidance: [ref],
    lastSession: input.lastSession,
  });
  expect(tight.bytes).toBeLessThanOrEqual(680);
  const smaller = capEnvelopeData(crowded, { fullView: 'cleo briefing --full', capBytes: 370 });
  expect(smaller.data).toMatchObject({
    lastSession: input.lastSession,
    _capped: { trimmed: expect.arrayContaining(['/lessons', '/currentGuidance']) },
  });
  expect(smaller.bytes).toBeLessThanOrEqual(370);
  for (const key of ['lessons', 'currentGuidance']) {
    expect(smaller.data).not.toHaveProperty(key);
  }
  expect(direct.bytes).toBeLessThanOrEqual(8192);
  expect(nested.bytes).toBeLessThanOrEqual(8192);
  expect(input.lessons).toHaveLength(2);
});

it('shrinks resume to the holds of the lead, the count and the next action, never drops it (T16129)', () => {
  const read = 'cleo session board --cursor rules';
  const text = (who: string) => `STOP: ${who} ${'x'.repeat(460)}`;
  const own = [
    { id: 'a', text: text('lead') },
    { id: 'b', text: 'Never merge with --admin' },
  ];
  const mine = { id: 'c', text: text('earlier lead'), source: 'session-end', byLead: true };
  const other = (i: number) => ({ id: `o${i}`, text: text(`other ${i}`), source: 'session-end' });
  const latestNote = { text: 'Held by T1: STOP', handoffState: 'held' };
  const briefing = {
    lastSession: {
      endedAt: '2026-12-27',
      handoff: { note: '確'.repeat(400), nextAction: '認'.repeat(400) },
    },
    knowledgeCoverage: { status: 'missing', detailsCommand: 'cleo doctor knowledge' },
    resume: {
      projectAnchors: {
        status: 'valid',
        projectRoot: `/${'p'.repeat(300)}`,
        roots: Array.from({ length: 8 }, (_, i) => ({ reference: { kind: 'task', id: `T${i}` } })),
        continuation: { reference: { kind: 'task', id: 'T1' }, status: 'resolved', latestNote },
        directives: {
          current: [...own, mine, other(8), other(9)],
          omitted: { holds: 8, others: 1, foreign: 7, read },
          cli: read,
        },
      },
      totals: { all: 10 },
      open: { ready: 8 },
      next: 'cleo resume',
    },
    history: 'x'.repeat(30_000),
  };
  const kept = new Set<number>();
  for (let capBytes = 8192; capBytes >= 2400; capBytes -= 50) {
    const cut = capEnvelopeData(briefing, { fullView: 'cleo briefing --full', capBytes });
    expect(cut.bytes).toBeLessThanOrEqual(capBytes);
    const { resume } = cut.data as typeof briefing;
    const { directives, continuation } = resume.projectAnchors;
    const others = directives.current.length - 3;
    kept.add(others);
    // The oldest goes first, and every one that goes is counted.
    expect(directives.current).toEqual(
      [...own, mine, other(8), other(9)].filter((_, i) => i < 3 || i >= 5 - others),
    );
    const gone = 2 - others;
    expect(directives.omitted).toMatchObject({
      holds: 8 + gone,
      others: 1,
      foreign: 7 + gone,
      read,
    });
    if (gone)
      expect(directives.omitted).toMatchObject({
        warning: `${8 + gone} STOP or HOLD did not fit (${7 + gone} from other sessions). Run ${read} before acting.`,
      });
    expect(continuation.latestNote).toMatchObject(latestNote);
    expect(resume.next).toBe('cleo resume');
  }
  expect([...kept]).toEqual([2, 1, 0]);
});

it('keeps the lead handoff ahead of historical coverage in both cold starts (T15369, Axiom bed61a08)', () => {
  const continuation = { nextActions: ['Check queue'], blockers: ['Wait for independent review'] };
  const handoff = {
    note: 'Lead checkpoint',
    nextAction: 'Check queue',
    nextActionTruncation: { step: 2, truncated: true, count: 2, originalChars: 600, limit: 500 },
    actionPrStatus: 'unknown',
    continuation,
  };
  const stored = { knowledgeCoverage: { reasons: ['x'.repeat(3_600_000)] }, ...handoff };
  const roots = Array.from({ length: 8 }, (_, i) => ({ reference: { id: 'T' + i } }));
  const resume = {
    projectAnchors: { roots },
    totals: { all: 4233 },
    open: { ready: 2803 },
    ready: ['T12'],
  };
  const knowledgeCoverage = {
    status: 'stale',
    reasonCount: 20000,
    detailsCommand: 'cleo doctor knowledge',
  };
  const briefing = {
    knowledgeCoverage: { ...knowledgeCoverage, reasons: ['y'.repeat(2100)] },
    lastSession: { endedAt: '2026-12-21', handoff: stored },
    resume,
    unownedClaims: { items: [{ taskId: 'T1', spawn: null }, { taskId: 'T2' }] },
  };
  const expected = {
    resume,
    lastSession: { handoff },
    knowledgeCoverage,
    unownedClaims: { items: [{ taskId: 'T1', spawn: null }] },
  };
  const plain = capEnvelopeData(briefing, { fullView: 'cleo briefing --full', capBytes: 6553 });
  expect(plain.data).toMatchObject(expected);
  expect(plain.bytes).toBeLessThanOrEqual(6553);
  const start = capEnvelopeData(
    { id: 'session', briefing, previousDebrief: { handoff: stored } },
    { fullView: 'cleo session show' },
  );
  expect(start.data).toMatchObject({
    id: 'session',
    briefing: expected,
    previousDebrief: { handoff },
  });
  expect(start.bytes).toBeLessThanOrEqual(8192);
  const { resume: _missing, ...noBoard } = briefing;
  const degraded = capEnvelopeData(
    {
      id: 'session',
      instructionDelivery: { log: 'x'.repeat(50_000) },
      briefing: noBoard,
      previousHandoff: stored,
    },
    { fullView: 'cleo session show' },
  );
  expect(degraded.data).toMatchObject({
    id: 'session',
    briefing: { lastSession: { handoff }, unownedClaims: expected.unownedClaims },
    previousHandoff: handoff,
  });
  expect(degraded.bytes).toBeLessThanOrEqual(8192);
  const heavyRoots = roots.map((root) => ({
    ...root,
    status: 'resolved',
    task: {
      linkedPrs: Array.from({ length: 20 }, (_, prNumber) => ({
        prNumber,
        headSha: 'a'.repeat(40),
      })),
    },
  }));
  const crowded = capEnvelopeData(
    { ...briefing, resume: { ...resume, projectAnchors: { roots: heavyRoots } } },
    { fullView: 'cleo briefing --full', capBytes: 6553 },
  );
  expect(crowded.data).toMatchObject({ ...expected, _capped: { trimmed: ['/'] } });
  expect(Object.keys(crowded.data as object).slice(0, 3)).toEqual([
    'resume',
    'unownedClaims',
    'lastSession',
  ]);
  expect(heavyRoots[0]?.task.linkedPrs).toHaveLength(20);
  expect(stored.knowledgeCoverage.reasons[0]).toHaveLength(3_600_000);
});

describe('T16096 root records of a capped briefing', () => {
  const identity = (i: number) => ({
    id: 'T' + i,
    title: 'Area ' + i,
    status: 'pending',
    stateClass: 'ready',
    claim: i === 5 ? { agentId: 'worker-5' } : null,
  });
  const pr = (prNumber: number, verdicts: object[] = []) => ({
    prNumber,
    headSha: 'a'.repeat(40),
    state: 'OPEN',
    ciState: 'success',
    refreshedAt: '2026-12-28T00:24:30.814Z',
    verdicts,
    staleVerdictCount: 0,
  });
  const verdict = (ac: string, result: string, stale = false) => ({
    id: '060a0d8a-3e50-47b7-a32a-6150f3fd3ec2',
    ac,
    verdict: result,
    reviewer: { sessionId: 'ses_20261228002433_5920af', agentId: 'reviewer' },
    headSha: 'a'.repeat(40),
    stale,
    createdAt: '2026-12-28T00:24:34.616Z',
  });
  const reviewed = [verdict('AC1', 'met'), verdict('AC2', 'met'), verdict('AC3', 'unmet')];
  const briefing = (total: number, holdBytes: number, note = {}, verdicts = reviewed) => {
    const roots = Array.from({ length: total }, (_, i) => ({
      reference: { kind: 'task', id: 'T' + i },
      status: 'resolved',
      task: {
        ...identity(i),
        liveness: 'unknown',
        lastEvidence: null,
        linkedPrs: i === 1 ? [pr(9101, verdicts)] : [],
      },
    }));
    return {
      lastSession: { endedAt: '2026-12-28', handoff: { note: 'STOP: do not publish.' } },
      resume: {
        projectAnchors: {
          projectRoot: '/work/' + 'p'.repeat(90),
          sha256: 'f'.repeat(64),
          roots,
          rootNotes: {
            mcp: 'cleo_tasks_show',
            items: roots.slice(1).map(({ task: { id: taskId } }) => ({
              total: 3,
              params: { taskId, recentNotes: 1, beforeNote: 3 },
              cli: `cleo show ${taskId} --recent-notes 1 --before-note 3 --field /data/task/notePage`,
            })),
          },
          continuation: {
            ...roots[0],
            latestNote: {
              ref: 'T0',
              handoffState: 'drifted',
              text: 'Drifted, verify before acting: PR #9101, 2 blockers. Saved action: Publish.',
              lead: { cli: 'cleo session board --lead' },
              driftCause: 'd'.repeat(600),
              fetch: { cli: 'cleo show T0 --recent-notes 1' },
              ...note,
            },
          },
        },
        totals: { all: 19 },
        open: { ready: 16 },
        registeredJobs: { counts: { held: 1 }, preview: [{ hold: 'h'.repeat(holdBytes) }] },
      },
      projectHandoff: { workstreams: ['w'.repeat(6000)] },
      ...Object.fromEntries(Array.from({ length: 400 }, (_, i) => ['x' + i, i])),
    };
  };
  const cut = (...args: Parameters<typeof briefing>) => {
    const result = capEnvelopeData(briefing(...args), {
      fullView: 'cleo briefing --full',
    });
    expect(result.bytes).toBeLessThanOrEqual(8192);
    expect(result.data).toHaveProperty('lastSession.handoff.note', 'STOP: do not publish.');
    return result.data;
  };
  const records = (total: number) =>
    Array.from({ length: total }, (_, i) => ({ status: 'resolved', task: identity(i) }));

  it('keeps 8 of 8 with the unmet verdict when only the evidence detail is too much', () => {
    const data = cut(8, 3400);
    expect(data).toMatchObject({
      resume: {
        projectAnchors: {
          roots: records(8),
          rootNotes: { items: { length: 7 } },
          continuation: { latestNote: { text: expect.stringContaining('Saved action') } },
        },
      },
    });
    expect(data).toHaveProperty('resume.projectAnchors.roots.1.task.linkedPrs.0.verdicts.2', {
      ac: 'AC3',
      verdict: 'unmet',
      stale: false,
    });
    expect(data).not.toHaveProperty('resume.projectAnchors.rootsWithheld');
  });

  it.each([
    ['the note reads', 4800, 'd'.repeat(600)],
    ['then the checkpoint detail', 5600, undefined],
  ])('gives up %s before any of 8 records', (_what, holdBytes, driftCause) => {
    const data = cut(8, holdBytes);
    expect(data).toMatchObject({
      resume: {
        projectAnchors: {
          roots: records(8),
          continuation: { latestNote: { ref: 'T0', handoffState: 'drifted' } },
        },
      },
    });
    expect(data).not.toHaveProperty('resume.projectAnchors.rootNotes');
    expect(data).toHaveProperty(
      'resume.projectAnchors.continuation.latestNote.text',
      'Drifted, verify before acting: PR #9101, 2 blockers. Saved action: Publish.',
    );
    const { latestNote } = (
      data as {
        resume: { projectAnchors: { continuation: { latestNote: { driftCause?: string } } } };
      }
    ).resume.projectAnchors.continuation;
    expect(latestNote.driftCause).toBe(driftCause);
    // The review detail is gone, the fact that a criterion is unmet is not.
    expect(data).not.toHaveProperty('resume.projectAnchors.roots.1.task.linkedPrs');
    expect(data).toHaveProperty('resume.projectAnchors.roots.1.task.unmet', ['#9101 AC3']);
    expect(data).not.toHaveProperty('resume.projectAnchors.rootsWithheld');
  });

  it.each([
    4800, 5400,
  ])('keeps newer root reads beside a held checkpoint with %i bytes of job holds (T16303)', (holdBytes) => {
    const newerRootTaskIds = ['T2', 'T7'];
    const source = briefing(8, holdBytes, {
      handoffState: 'held',
      text: 'HOLD until the reviewer signs off.',
      newerRootTaskIds,
    });
    const anchors = source.resume.projectAnchors;
    const before = structuredClone(source);
    const cut = capEnvelopeData(source, { fullView: 'cleo briefing --full' });
    expect(cut.bytes).toBeLessThanOrEqual(8192);
    expect(cut.data).toHaveProperty(
      'resume.projectAnchors.continuation.latestNote.newerRootTaskIds',
      newerRootTaskIds,
    );
    expect(cut.data).toHaveProperty('resume.projectAnchors.rootNotes', {
      mcp: 'cleo_tasks_show',
      items: [anchors.rootNotes.items[1], anchors.rootNotes.items[6]],
      omitted: 5,
    });
    expect(cut.data).toHaveProperty(
      'resume.projectAnchors.continuation.latestNote.text',
      'HOLD until the reviewer signs off.',
    );
    expect(cut.data).toHaveProperty('resume.projectAnchors.roots.1.task.unmet', ['#9101 AC3']);
    expect(source).toEqual(before);
  });

  it.each([
    [5100, ['T2', 'T7']],
    [5400, ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']],
  ] as const)('preserves safety evidence and all later IDs if the pages do not fit beside %i bytes of holds (T16303)', (holdBytes, newerRootTaskIds) => {
    const data = cut(8, holdBytes, {
      newerRootTaskIds,
      handoffState: 'held',
      text: 'HOLD until the reviewer signs off.',
    });
    expect(data).toHaveProperty(
      'resume.projectAnchors.continuation.latestNote.newerRootTaskIds',
      newerRootTaskIds,
    );
    expect(data).not.toHaveProperty('resume.projectAnchors.rootNotes');
    expect(data).toHaveProperty('_capped.fullView', 'cleo briefing --full');
    expect(data).toHaveProperty('resume.projectAnchors.roots.5.task.claim.agentId', 'worker-5');
    if (holdBytes === 5100)
      expect(data).toHaveProperty(
        'resume.projectAnchors.continuation.latestNote.driftCause',
        'd'.repeat(600),
      );
  });

  it('never cuts a held note and marks any other cut', () => {
    const text = `Held by T4: 2 blockers. STOP: ${'do not publish. '.repeat(20)}`;
    const path = 'resume.projectAnchors.continuation.latestNote';
    const held = cut(8, 5400, { handoffState: 'held', text });
    expect(held).toHaveProperty(`${path}.text`, text);
    expect(held).not.toHaveProperty(`${path}.driftCause`);
    const opening = 'Unverified PR #9101, 2 blockers.';
    const long = `${opening} Saved action: ${'Publish. '.repeat(30)}`;
    expect(cut(8, 5600, { text: long })).toHaveProperty(`${path}.text`, `${opening}…`);
    expect(cut(8, 5600, { text: long, lead: undefined })).toHaveProperty(
      `${path}.text`,
      `${long.slice(0, 200)}…`,
    );
  });

  it('names the other saves of the handoff when its detail is given up (T16164)', () => {
    const labels = {
      unverified: true,
      lastVerified: {
        author: 'lead (ses_1)',
        text: 'Publish.',
        blockers: 15,
        read: 'cleo show T0',
      },
      unverifiedSave: { author: 'w (ses_2)', text: 'Merge.', read: 'cleo show T0' },
    };
    const path = 'resume.projectAnchors.continuation.latestNote';
    const data = cut(8, 5400, labels);
    expect(data).toHaveProperty(path, expect.objectContaining(labels));
    expect(data).not.toHaveProperty(`${path}.driftCause`);
  });

  it('names every current unmet criterion of a long review history, never a stale one', () => {
    const verdicts = [
      verdict('AC1', 'unmet', true),
      verdict('AC2', 'met'),
      ...Array.from({ length: 10 }, (_, i) => verdict(`AC${i + 3}`, 'unmet')),
    ];
    const unmet = 'resume.projectAnchors.roots.1.task.unmet';
    expect(cut(8, 4800, {}, verdicts.slice(0, 4))).toHaveProperty(unmet, [
      '#9101 AC3',
      '#9101 AC4',
    ]);
    expect(cut(8, 4800, {}, verdicts)).toHaveProperty(unmet, [
      ...Array.from({ length: 8 }, (_, i) => `#9101 AC${i + 3}`),
      '#9101 (+2 more)',
    ]);
    expect(cut(8, 4800, {}, verdicts.slice(0, 2))).not.toHaveProperty(unmet);
  });

  it('counts the records that do not fit and names their read', () => {
    const data = cut(40, 2700) as {
      resume: {
        projectAnchors: {
          roots: { task?: object }[];
          rootsWithheld: { count: number; read: string };
        };
      };
    };
    const { roots, rootsWithheld } = data.resume.projectAnchors;
    const kept = roots.filter((root) => root.task);
    expect(roots).toHaveLength(40);
    expect(kept.length).toBeGreaterThan(8);
    expect(kept).toMatchObject(records(kept.length));
    expect(rootsWithheld).toEqual({ count: 40 - kept.length, read: 'cleo briefing --full' });
  });
});

const FULL_TASK = {
  id: 'T9922',
  title: 'MVI projection default',
  description: 'Long description that should be stripped under MVI.',
  status: 'pending',
  priority: 'high',
  type: 'task',
  parentId: 'T9919',
  kind: 'work',
  acceptance: ['ac1', 'ac2'],
  verification: { passed: false, round: 1 },
  createdAt: '2026-05-21T16:31:48.186Z',
  updatedAt: '2026-05-24T07:17:45.193Z',
  completedAt: null,
  cancelledAt: null,
  position: 3,
  positionVersion: 0,
  relates: [],
  labels: ['e8', 'lafs'],
  size: 'medium',
  epicLifecycle: null,
  noAutoComplete: null,
  origin: null,
  pipelineStage: 'research',
  scope: 'feature',
  severity: null,
} as const;

const FULL_DOC = {
  id: 'att_abc123',
  sha256: 'deadbeef'.repeat(8),
  kind: 'blob',
  mime: 'application/json',
  size: 1024,
  slug: 'my-doc',
  type: 'changeset',
  createdAt: '2026-05-24T00:00:00.000Z',
  refCount: 1,
  description: 'Test doc',
  headVersionUid: 'ver_head',
  labels: ['e8'],
  ownerId: 'T9922',
  ownerType: 'task',
} as const;

describe('projectMvi', () => {
  it('keeps the allow-listed task fields, plus the withheld marker (T12121)', () => {
    const out = projectMvi(FULL_TASK, 'task');
    // `_withheld` is part of the projected surface as of T12121 (GH #1243):
    // a field that exists on the record is either present in the envelope or
    // explicitly named as withheld. See WITHHELD_KEY.
    expect(Object.keys(out).sort()).toEqual(
      [
        '_withheld',
        'id',
        'kind',
        'parentId',
        'priority',
        'scope',
        'status',
        'title',
        'type',
      ].sort(),
    );
    expect(out.id).toBe('T9922');
    expect(out.title).toBe('MVI projection default');
    expect(out.status).toBe('pending');
  });

  it('drops description / verification / acceptance / labels under task mode', () => {
    const out = projectMvi(FULL_TASK, 'task') as Record<string, unknown>;
    expect(out['description']).toBeUndefined();
    expect(out['verification']).toBeUndefined();
    expect(out['acceptance']).toBeUndefined();
    expect(out['labels']).toBeUndefined();
    expect(out['createdAt']).toBeUndefined();
  });

  it('NAMES every dropped field that had content, with its size (T12121)', () => {
    const out = projectMvi(FULL_TASK, 'task') as Record<string, unknown>;
    const withheld = out[WITHHELD_KEY] as Record<string, number>;

    // The field whose silent absence caused a destructive overwrite.
    expect(withheld['description']).toBe(FULL_TASK.description.length);
    expect(withheld['verification']).toBeGreaterThan(0);
    expect(withheld['acceptance']).toBeGreaterThan(0);
    expect(withheld['labels']).toBeGreaterThan(0);
    expect(withheld['createdAt']).toBeGreaterThan(0);

    // Allow-listed (thus present) fields are never reported as withheld.
    for (const kept of ['id', 'title', 'status', 'priority', 'type', 'parentId', 'kind']) {
      expect(withheld).not.toHaveProperty(kept);
    }
  });

  it('does NOT reproduce a withheld value — only its size (T12121)', () => {
    // A truncated copy under the real field name would let a consumer read it
    // and write it back, silently CORRUPTING the record. A size is inert.
    const out = projectMvi(FULL_TASK, 'task') as Record<string, unknown>;
    expect(JSON.stringify(out)).not.toContain('Long description');
    expect(typeof (out[WITHHELD_KEY] as Record<string, unknown>)['description']).toBe('number');
  });

  it('omits the marker entirely for a genuine stub — absence of marker means complete', () => {
    // This is the distinction the 2026-09-12 incident confused: a title-only
    // stub carries NO marker, so an agent can tell "nothing was hidden" from
    // "a 1440-character description was hidden".
    const stub = {
      id: 'T001',
      title: 'stub',
      status: 'pending',
      priority: 'medium',
      type: 'task',
      kind: 'work',
    };
    const out = projectMvi(stub, 'task') as Record<string, unknown>;
    expect(out).not.toHaveProperty(WITHHELD_KEY);
  });

  it('keeps childRollup on epic kind but drops it on task kind', () => {
    const withRollup = { ...FULL_TASK, childRollup: { total: 5, done: 2 } };
    const epic = projectMvi(withRollup, 'epic') as Record<string, unknown>;
    const task = projectMvi(withRollup, 'task') as Record<string, unknown>;
    expect(epic['childRollup']).toEqual({ total: 5, done: 2 });
    expect(task['childRollup']).toBeUndefined();
  });

  it('keeps allow-listed doc fields and drops the rest', () => {
    const out = projectMvi(FULL_DOC, 'doc') as Record<string, unknown>;
    expect(out['id']).toBe('att_abc123');
    expect(out['slug']).toBe('my-doc');
    expect(out['type']).toBe('changeset');
    // T13684: the base an edit must declare survives the default projection.
    expect(out['headVersionUid']).toBe('ver_head');
    // T16616: a list row says whose doc it is.
    expect(out['ownerId']).toBe('T9922');
    expect(out['ownerType']).toBeUndefined();
    expect(out['labels']).toBeUndefined();
  });

  it('passes records through unchanged for unknown kind', () => {
    const out = projectMvi(FULL_TASK, 'unknown');
    expect(out).toBe(FULL_TASK);
  });
});

describe('projectMviList', () => {
  it('projects every element of an array', () => {
    const list = [FULL_TASK, { ...FULL_TASK, id: 'T1' }];
    const out = projectMviList(list, 'task');
    expect(out).toHaveLength(2);
    for (const row of out) {
      expect(row.id).toBeDefined();
      expect((row as Record<string, unknown>)['description']).toBeUndefined();
    }
  });

  it('returns an empty array unchanged in shape', () => {
    expect(projectMviList([], 'task')).toEqual([]);
  });
});

describe('resolveProjectionMode', () => {
  it('returns mvi when the opt-out signal is absent', () => {
    expect(resolveProjectionMode(undefined)).toBe('mvi');
    expect(resolveProjectionMode(false)).toBe('mvi');
  });

  it('returns full when the opt-out signal is true', () => {
    expect(resolveProjectionMode(true)).toBe('full');
  });
});

describe('PROJECTION_PLANS — SSoT for read ops', () => {
  it('declares plans for the T9922 acceptance ops', () => {
    expect(PROJECTION_PLANS['tasks.show']).toBeDefined();
    expect(PROJECTION_PLANS['tasks.list']).toBeDefined();
    expect(PROJECTION_PLANS['tasks.find']).toBeDefined();
    expect(PROJECTION_PLANS['docs.list']).toBeDefined();
    expect(PROJECTION_PLANS['docs.fetch']).toBeDefined();
  });

  it('does not project mutate ops by default', () => {
    expect(PROJECTION_PLANS['tasks.add']).toBeUndefined();
    expect(PROJECTION_PLANS['tasks.update']).toBeUndefined();
    expect(PROJECTION_PLANS['tasks.complete']).toBeUndefined();
  });
});

describe('applyProjectionPlan — the exact `cleo show` path (T12121 · GH #1243)', () => {
  /**
   * This is the end-to-end shape of the 2026-09-12 data-loss incident:
   * `cleo show T289` routes through PROJECTION_PLANS['tasks.show'], which
   * projected `data.task` and dropped `description` with no trace. The second
   * agent read `task.description`, got nothing, concluded "title-only stub",
   * and overwrote a 1440-character description.
   */
  it('marks a withheld description so absence can no longer read as empty', () => {
    const description = 'x'.repeat(1440);
    const data = {
      task: {
        id: 'T289',
        title: 'filed with a full mechanism description',
        status: 'pending',
        priority: 'high',
        type: 'task',
        kind: 'bug',
        description,
        verification: { passed: false },
      },
      view: {},
      attachments: [],
    };

    const out = applyProjectionPlan(data, 'tasks.show', 'mvi') as {
      task: Record<string, unknown>;
    };

    // The pre-fix behaviour: the key is still absent...
    expect(out.task['description']).toBeUndefined();
    // ...but the envelope now SAYS so, with the size that distinguishes a
    // populated field from a genuine stub.
    const withheld = out.task[WITHHELD_KEY] as Record<string, number>;
    expect(withheld['description']).toBe(1440);
    expect(withheld['verification']).toBeGreaterThan(0);

    // And the value itself is not reproduced, so nothing invites a round-trip.
    expect(JSON.stringify(out.task)).not.toContain(description);
  });

  it('leaves a genuine stub unmarked, so "no marker" means "nothing hidden"', () => {
    const data = {
      task: {
        id: 'T290',
        title: 'genuinely a stub',
        status: 'pending',
        priority: 'medium',
        type: 'task',
        kind: 'work',
      },
    };
    const out = applyProjectionPlan(data, 'tasks.show', 'mvi') as {
      task: Record<string, unknown>;
    };
    expect(out.task).not.toHaveProperty(WITHHELD_KEY);
  });

  describe('acRows (T12523)', () => {
    const uuid = (n: number) => `0e121631-9501-5a9f-a24d-b1ff28e6e${String(n).padStart(3, '0')}`;
    const acRows = ['First criterion', 'Second criterion', 'Third criterion'].map(
      (text, index) => ({ id: uuid(index), alias: `AC${index + 1}`, ordinal: index + 1, text }),
    );
    const data = {
      task: { id: 'T1', title: 'ACs', status: 'pending' },
      view: { gatesStatus: { implemented: false } },
      attachments: [],
      acRows,
    };

    it('omits AC row UUIDs and keeps the AC1..n alias, ordinal and text', () => {
      const out = applyProjectionPlan(data, 'tasks.show', 'mvi') as {
        acRows: Record<string, unknown>[];
      };
      expect(out.acRows).toEqual([
        { alias: 'AC1', ordinal: 1, text: 'First criterion' },
        { alias: 'AC2', ordinal: 2, text: 'Second criterion' },
        { alias: 'AC3', ordinal: 3, text: 'Third criterion' },
      ]);
      expect(JSON.stringify(out)).not.toContain(uuid(0));
    });

    it('discloses the withheld UUIDs once on the result, with their byte total', () => {
      const out = applyProjectionPlan(data, 'tasks.show', 'mvi') as Record<string, unknown>;
      // Protocol rule: a withheld field is named in `_withheld` with its UTF-8
      // size. One `acRows/*/id` entry states it for every row.
      expect(out[WITHHELD_KEY]).toEqual({ 'acRows/*/id': 3 * 36 });
      for (const row of out['acRows'] as Record<string, unknown>[]) {
        expect(row).not.toHaveProperty(WITHHELD_KEY);
      }
      // The gate status an agent acts on is untouched.
      expect(out['view']).toEqual({ gatesStatus: { implemented: false } });
    });

    it('--full still returns the UUIDs, unmarked', () => {
      const out = applyProjectionPlan(data, 'tasks.show', 'full') as Record<string, unknown>;
      expect(out['acRows']).toEqual(acRows);
      expect(out).not.toHaveProperty(WITHHELD_KEY);
    });

    it('costs fewer tokens than the unprojected rows', () => {
      const estimator = new TokenEstimator();
      const out = applyProjectionPlan(data, 'tasks.show', 'mvi') as Record<string, unknown>;
      const projected = estimator.estimate({ _withheld: out[WITHHELD_KEY], acRows: out['acRows'] });
      expect(projected).toBeLessThan(estimator.estimate({ acRows }));
    });

    it('leaves a show result without acRows unmarked', () => {
      const out = applyProjectionPlan(
        { task: { id: 'T2', title: 'no ACs', status: 'pending' } },
        'tasks.show',
        'mvi',
      );
      expect(out).not.toHaveProperty(WITHHELD_KEY);
    });
  });

  it('marks withheld fields on every row of a list, not just single records', () => {
    const data = {
      tasks: [
        { id: 'T1', title: 'a', status: 'pending', description: 'some real content' },
        { id: 'T2', title: 'b', status: 'pending' },
      ],
    };
    const out = applyProjectionPlan(data, 'tasks.list', 'mvi') as {
      tasks: Record<string, unknown>[];
    };
    expect((out.tasks[0]?.[WITHHELD_KEY] as Record<string, number>)['description']).toBe(17);
    expect(out.tasks[1]).not.toHaveProperty(WITHHELD_KEY);
  });
});

describe('applyProjectionPlan', () => {
  it('projects tasks.show data.task under mvi mode while preserving relation counts', () => {
    const relationCounts = { depends: 1, blockedBy: 0, relates: 2, children: 3, docs: 4 };
    const data = { task: { ...FULL_TASK, relationCounts }, view: null, attachments: [] };
    const out = applyProjectionPlan(data, 'tasks.show', 'mvi') as {
      task: Record<string, unknown>;
      view: null;
      attachments: unknown[];
    };
    expect(out.task['description']).toBeUndefined();
    expect(out.task['verification']).toBeUndefined();
    expect(out.task['id']).toBe('T9922');
    expect(out.task['relationCounts']).toEqual(relationCounts);
    // sibling fields preserved
    expect(out.view).toBeNull();
    expect(out.attachments).toEqual([]);
  });

  it('is a no-op under full mode', () => {
    const data = { task: FULL_TASK, view: null, attachments: [] };
    const out = applyProjectionPlan(data, 'tasks.show', 'full');
    expect(out).toBe(data);
  });

  it('projects every element of tasks.list data.tasks', () => {
    const data = { tasks: [FULL_TASK, { ...FULL_TASK, id: 'T1' }], total: 2, filtered: 2 };
    const out = applyProjectionPlan(data, 'tasks.list', 'mvi') as {
      tasks: Record<string, unknown>[];
      total: number;
      filtered: number;
    };
    expect(out.tasks).toHaveLength(2);
    for (const t of out.tasks) {
      expect(t['description']).toBeUndefined();
      expect(t['id']).toBeDefined();
    }
    expect(out.total).toBe(2);
  });

  it('projects every element of tasks.find data.results', () => {
    const data = { results: [FULL_TASK], total: 1 };
    const out = applyProjectionPlan(data, 'tasks.find', 'mvi') as {
      results: Record<string, unknown>[];
    };
    expect(out.results[0]['description']).toBeUndefined();
    expect(out.results[0]['id']).toBe('T9922');
  });

  it('projects docs.list data.attachments', () => {
    const data = { ownerId: '', ownerType: 'task', count: 1, attachments: [FULL_DOC] };
    const out = applyProjectionPlan(data, 'docs.list', 'mvi') as {
      attachments: Record<string, unknown>[];
    };
    expect(out.attachments[0]['ownerId']).toBeUndefined();
    expect(out.attachments[0]['ownerType']).toBeUndefined();
    expect(out.attachments[0]['slug']).toBe('my-doc');
  });

  it('projects docs.fetch data.metadata', () => {
    const data = { metadata: FULL_DOC, sizeBytes: 1024, inlined: false };
    const out = applyProjectionPlan(data, 'docs.fetch', 'mvi') as {
      metadata: Record<string, unknown>;
      sizeBytes: number;
      inlined: boolean;
    };
    expect(out.metadata['ownerId']).toBeUndefined();
    expect(out.metadata['ownerType']).toBeUndefined();
    expect(out.metadata['slug']).toBe('my-doc');
    expect(out.sizeBytes).toBe(1024);
    expect(out.inlined).toBe(false);
  });

  it('returns data unchanged when the operation has no plan', () => {
    const data = { foo: 'bar' };
    expect(applyProjectionPlan(data, 'tasks.add', 'mvi')).toBe(data);
    expect(applyProjectionPlan(data, 'memory.find', 'mvi')).toBe(data);
  });

  it('is safe when the target path is missing from the envelope', () => {
    const data = { total: 0 };
    expect(applyProjectionPlan(data, 'tasks.list', 'mvi')).toBe(data);
  });

  it('passes through null / undefined / primitive data', () => {
    expect(applyProjectionPlan(null, 'tasks.show', 'mvi')).toBeNull();
    expect(applyProjectionPlan(undefined, 'tasks.show', 'mvi')).toBeUndefined();
    expect(applyProjectionPlan(42, 'tasks.show', 'mvi')).toBe(42);
  });
});

// ---------------------------------------------------------------------------
// projectMVI — generalized, budget-aware projector (T11351 · Epic T11285)
// ---------------------------------------------------------------------------

describe('projectMVI generalized projector (T11351)', () => {
  it('known kind keeps the same allow-list as projectMvi', () => {
    const viaNew = projectMVI(FULL_TASK, { kind: 'task' });
    const viaOld = projectMvi(FULL_TASK, 'task');
    expect(viaNew).toEqual(viaOld);
    expect(viaNew).not.toHaveProperty('description');
    expect(viaNew).not.toHaveProperty('acceptance');
  });

  it("mode 'full' returns the record unchanged", () => {
    expect(projectMVI(FULL_TASK, { kind: 'task', mode: 'full' })).toBe(FULL_TASK);
  });

  it('UNKNOWN kind degrades to generic identity fields — never the full payload', () => {
    const weird = {
      id: 'X1',
      name: 'widget',
      status: 'active',
      secretBlob: 'x'.repeat(5000),
      internalState: { a: 1, b: 2, c: 3 },
      audit: ['e1', 'e2', 'e3'],
    };
    const projected = projectMVI(weird, { kind: 'unknown' });
    // Identity/routing kept...
    expect(projected).toHaveProperty('id', 'X1');
    expect(projected).toHaveProperty('name', 'widget');
    expect(projected).toHaveProperty('status', 'active');
    // ...full payload NOT leaked.
    expect(projected).not.toHaveProperty('secretBlob');
    expect(projected).not.toHaveProperty('internalState');
    expect(projected).not.toHaveProperty('audit');
  });

  it('an unrecognized kind string is treated as unknown (no leak)', () => {
    const weird = { id: 'Y1', title: 'thing', payload: 'p'.repeat(2000) };
    // `as` only to feign an out-of-band kind value at the boundary.
    const projected = projectMVI(weird, { kind: 'mysteryKind' as never });
    expect(projected).toHaveProperty('id', 'Y1');
    expect(projected).not.toHaveProperty('payload');
  });

  it('honors a real token budget — reduces output below the budget', () => {
    const estimator = new TokenEstimator();
    const verboseTitle = { ...FULL_TASK, title: 'Long title '.repeat(400) };
    const before = estimator.estimate(projectMvi(verboseTitle, 'task'));
    // Pick a budget well below the full MVI field-set estimate.
    const budget = Math.max(1, Math.floor(before / 2));
    const reduced = projectMVI(verboseTitle, { kind: 'task', budget });
    expect(estimator.estimate(reduced)).toBeLessThanOrEqual(budget);
    // id stays routable through reduction.
    expect(reduced).toHaveProperty('id', 'T9922');
  });

  it('rejects tiny budgets that cannot carry the required disclosure', () => {
    expect(() => projectMVI(FULL_TASK, { kind: 'task', budget: 1 })).toThrow(/budget/i);
  });

  it('an unknown-kind over-budget record both avoids leak AND fits the budget', () => {
    const estimator = new TokenEstimator();
    const weird = {
      id: 'Z9',
      title: 'big',
      status: 'open',
      bulk: 'q'.repeat(8000),
    };
    const budget = 80;
    const projected = projectMVI(weird, { kind: 'unknown', budget });
    expect(projected).not.toHaveProperty('bulk');
    expect(estimator.estimate(projected)).toBeLessThanOrEqual(budget);
    expect(projected).toHaveProperty('id', 'Z9');
  });

  it('no budget → pure field-allow-listing (no estimator pass)', () => {
    const projected = projectMVI(FULL_TASK, { kind: 'task' });
    expect(projected).toHaveProperty('priority', 'high');
    expect(projected).toHaveProperty('parentId', 'T9919');
  });

  it('passes through null / primitive / array inputs unchanged', () => {
    expect(projectMVI(null as never, { kind: 'task' })).toBeNull();
    expect(projectMVI(42 as never, { kind: 'task' })).toBe(42);
    const arr = [{ id: 'A' }] as never;
    expect(projectMVI(arr, { kind: 'task' })).toBe(arr);
  });
});

describe('truthful projection boundaries T12199', () => {
  it('measures omitted Unicode as UTF-8 bytes', () => {
    expect(projectMvi({ id: 'T1', description: 'é😀漢' }, 'task')).toMatchObject({
      _withheld: { description: 9 },
    });
  });
  it('retains previous omission facts across repeated projection', () => {
    const first = projectMvi({ id: 'T1', description: 'Original text' }, 'task');
    expect(projectMvi(first, 'task')).toEqual(first);
  });
  it('discloses omitted empty and null fields', () => {
    expect(
      projectMvi({ id: 'T1', description: '', acceptance: [], verification: null }, 'task'),
    ).toMatchObject({ _withheld: { description: 0, acceptance: 2, verification: 4 } });
  });
  it('rejects a budget that would remove the mandatory omission disclosure', () => {
    expect(() =>
      projectMVI({ id: 'T1', description: 'Text' }, { kind: 'task', budget: 1 }),
    ).toThrow(/budget/i);
  });
  it('keeps coverage, failure diagnostics and repair state before examples', () => {
    const record = {
      id: 'T1',
      title: 'x'.repeat(1000),
      coverage: {
        status: 'failed',
        projectId: 'p',
        reasons: ['Git unavailable'],
        limitations: ['Static analysis'],
      },
      knowledgeHealth: {
        findingCount: 2,
        findingStates: { pending: 2 },
        detailsCommand: 'cleo doctor knowledge',
      },
      sourceDiagnostics: { git: { status: 'failed', reasons: ['No repository'] } },
    };
    const result = projectMVI(record, { kind: 'unknown', budget: 180 });
    expect(result).toMatchObject({
      id: 'T1',
      coverage: record.coverage,
      knowledgeHealth: record.knowledgeHealth,
      sourceDiagnostics: record.sourceDiagnostics,
      _withheld: { title: 1000 },
    });
    expect(new TokenEstimator().estimate(result)).toBeLessThanOrEqual(180);
  });
});
