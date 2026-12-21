/**
 * A truncated `cleo briefing` names the inject command for each withheld
 * recovery section in `_withheldFetch` (T15051).
 *
 * @task T15051
 */

import { describe, expect, it } from 'vitest';
import type { DispatchRequest, DispatchResponse } from '../../types.js';
import { createBudgetEnforcement } from '../budget-enforcement.js';

function briefingRequest(scope?: string): DispatchRequest {
  return {
    gateway: 'query',
    domain: 'session',
    operation: 'briefing.show',
    params: { _budget: 200, _budgetMode: 'truncate', ...(scope ? { scope } : {}) },
    source: 'cli',
    requestId: 'req-t15051',
  };
}

const meta: DispatchResponse['meta'] = {
  gateway: 'query',
  domain: 'session',
  operation: 'briefing.show',
  source: 'cli',
  requestId: 'req-t15051',
  timestamp: '2026-12-17T00:00:00.000Z',
  duration_ms: 0,
};

describe('briefing _withheldFetch (T15051)', () => {
  it('maps each withheld recovery section to its inject command', async () => {
    const response = await createBudgetEnforcement()(briefingRequest(), async () => ({
      success: true,
      meta,
      data: {
        warnings: [],
        projectHandoff: { note: 'h'.repeat(4000) },
        lastSession: { note: 'l'.repeat(4000) },
      },
    }));
    expect(response.success).toBe(true);
    expect(response.data).toMatchObject({
      _withheld: { projectHandoff: expect.any(Number), lastSession: expect.any(Number) },
      _withheldFetch: {
        projectHandoff: 'cleo briefing inject --section projectHandoff',
        lastSession: 'cleo briefing inject --section lastSession',
      },
    });
  });

  it('repeats the briefing scope in each command', async () => {
    const response = await createBudgetEnforcement()(briefingRequest('epic:T1'), async () => ({
      success: true,
      meta,
      data: {
        warnings: [],
        lastSession: { note: 'l'.repeat(4000) },
        lessons: [{ rule: 'x'.repeat(4000) }],
      },
    }));
    expect(response.data).toMatchObject({
      _withheldFetch: {
        lastSession: 'cleo briefing inject --section lastSession --scope epic:T1',
        lessons: 'cleo briefing --field /data/lessons --scope epic:T1',
      },
    });
  });

  it('names the section the envelope byte cap shortened (T15046 path)', async () => {
    const request = briefingRequest();
    request.params = {};
    // ~3000 tokens: under the briefing token budget, over the 8192-byte cap.
    const response = await createBudgetEnforcement()(request, async () => ({
      success: true,
      meta,
      data: { warnings: [], projectHandoff: { note: 'h'.repeat(12_000) } },
    }));
    expect(response.data).toMatchObject({
      _capped: { trimmed: expect.arrayContaining(['/projectHandoff/note']) },
      _withheldFetch: { projectHandoff: 'cleo briefing inject --section projectHandoff' },
    });
  });
});

it('keeps a cold project entry point through both real caps, including fetch metadata (T15163)', async () => {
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
    ready: Array.from({ length: 2000 }, (_, i) => 'T' + i),
    waitingOn: { pr: { total: 2000, ids: Array.from({ length: 2000 }, (_, i) => 'T' + i) } },
    respawn: Array.from({ length: 2000 }, (_, i) => 'T' + i),
    totals: { all: 8000 },
    open: { active: 33, ready: 2000 },
    next: 'cleo resume',
  };
  const spec = {
    gateway: 'query' as const,
    domain: 'session' as const,
    operation: 'briefing.show',
    source: 'cli' as const,
    requestId: 'budget-test',
  };
  const note = 'history'.repeat(20000);
  const result = await createBudgetEnforcement()(
    { ...spec, params: { scope: 'global' } },
    async () => ({
      success: true,
      meta: { ...spec, timestamp: new Date().toISOString(), duration_ms: 0 },
      data: {
        lastSession: { handoff: { note, nextAction: 'Check queue' } },
        lessons: [
          { id: 'O-1', rule: 'Hold', _next: { fetch: 'cleo memory fetch O-1' } },
          { rule: note },
        ],
        currentGuidance: [{ id: 'D1', title: 'Pause' }, { title: note }],
        unownedClaims: { items: [{ taskId: 'T2', spawn: null }] },
        warnings: [note],
        resume: anchorInput,
        knowledgeCoverage: { note },
        projectHandoff: { note },
        memoryContext: { note },
      },
    }),
  );
  expect(result.success).toBe(true);
  expect(result.data).toMatchObject({
    resume: {
      open: anchorInput.open,
      ready: anchorInput.ready.slice(0, 10),
      next: 'cleo resume',
      totals: { all: 8000 },
      projectAnchors: {
        roots: [{ reference: { id: 'T10' }, task: { liveness: 'unknown' } }],
        index: anchorInput.projectAnchors.index,
        continuation: anchorInput.projectAnchors.continuation,
        authority: 'unassessed',
      },
    },
    lastSession: {
      handoff: { note: expect.stringMatching(/^history/), nextAction: 'Check queue' },
    },
    lessons: [{ id: 'O-1', rule: 'Hold', _next: { fetch: 'cleo memory fetch O-1' } }],
    currentGuidance: [{ id: 'D1', title: 'Pause' }],
    unownedClaims: { items: [{ taskId: 'T2', spawn: null }] },
    _withheldFetch: {
      resume: 'cleo briefing inject --section resume --scope global',
      lastSession: 'cleo briefing inject --section lastSession --scope global',
      lessons: 'cleo briefing --field /data/lessons --scope global',
      currentGuidance: 'cleo briefing --field /data/currentGuidance --scope global',
    },
  });
  expect(result.meta['_budgetEnforcement']).toMatchObject({
    budget: 4000,
    withinBudget: true,
    truncated: true,
  });
  expect(Buffer.byteLength(JSON.stringify(result.data))).toBeLessThanOrEqual(8192);
});

it('keeps the handoff through both caps when the board is unavailable (T15369)', async () => {
  const request = briefingRequest();
  request.params = {};
  const continuation = { nextActions: ['Check queue'], blockers: ['Wait for review'] };
  const result = await createBudgetEnforcement()(request, async () => ({
    success: true,
    meta,
    data: {
      knowledgeCoverage: { reasons: ['x'.repeat(50000)] },
      lastSession: { handoff: { note: 'Lead checkpoint', continuation } },
      warnings: ['Resume board unavailable'],
    },
  }));
  expect(result.data).toMatchObject({
    lastSession: { handoff: { note: 'Lead checkpoint', continuation } },
    warnings: ['Resume board unavailable'],
  });
  expect(result.data).not.toHaveProperty('resume');
  for (const key of ['lessons', 'currentGuidance']) {
    expect(result.data).not.toHaveProperty(key);
    expect(result.data).not.toHaveProperty('_withheldFetch.' + key);
  }
});

it.each([
  null,
  { handoff: { note: 'Hold until review' } },
])('keeps scoped memory on a heavy session start with predecessor %j', async (lastSession) => {
  const roots = Array.from({ length: 8 }, (_, i) => ({
    status: 'resolved',
    reference: { kind: 'task', id: 'T' + i },
    task: {
      title: 'x'.repeat(100),
      linkedPrs: [{ headSha: 'a'.repeat(40), verdicts: [{ reason: 'x'.repeat(770) }] }],
    },
  }));
  const jobs = { counts: { held: 1 }, preview: [{ id: 'j1', holdReason: 'Do not restart' }] };
  const scope = 'epic:T4';
  const request = {
    ...briefingRequest(scope),
    gateway: 'mutate' as const,
    operation: 'start',
    params: { scope, briefing: true },
  };
  const lesson = { id: 'O-2', rule: 'Check holds', _next: { fetch: 'cleo memory fetch O-2' } };
  const decision = { id: 'D2', title: 'Owner rule', _next: { fetch: 'cleo memory fetch D2' } };
  const result = await createBudgetEnforcement()(request, async () => ({
    success: true,
    meta: { ...meta, operation: 'start', gateway: 'mutate' },
    data: {
      id: 's1',
      briefing: {
        lastSession,
        resume: {
          projectAnchors: { roots },
          open: { active: 8 },
          totals: { all: 8 },
          registeredJobs: jobs,
        },
        unownedClaims: { items: [{ taskId: 'T2' }] },
        lessons: [lesson, { rule: 'more'.repeat(4000) }],
        currentGuidance: [decision, { title: 'more'.repeat(4000) }],
      },
    },
  }));
  expect(result.data).toMatchObject({
    id: 's1',
    briefing: {
      lastSession,
      unownedClaims: { items: [{ taskId: 'T2' }] },
      resume: {
        projectAnchors: { roots: roots.map(({ status, reference }) => ({ status, reference })) },
        registeredJobs: jobs,
      },
      lessons: [lesson],
      currentGuidance: [decision],
      _withheldFetch: {
        lessons: 'cleo briefing --field /data/lessons --scope epic:T4',
        currentGuidance: 'cleo briefing --field /data/currentGuidance --scope epic:T4',
      },
    },
  });
  expect(Buffer.byteLength(JSON.stringify(result.data))).toBeLessThanOrEqual(8192);
});

it('does not advertise absent or empty memory when a token budget drops fields', async () => {
  const result = await createBudgetEnforcement()(briefingRequest(), async () => ({
    success: true,
    meta,
    data: { warnings: [], lastSession: { note: 'l'.repeat(4000) }, currentGuidance: [] },
  }));
  expect(result.data).toHaveProperty('_withheld.currentGuidance', 2);
  for (const key of ['currentGuidance', 'lessons']) {
    expect(result.data).not.toHaveProperty(key);
    expect(result.data).not.toHaveProperty('_withheldFetch.' + key);
  }
});
