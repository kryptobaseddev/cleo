/**
 * Safe supersession of decisions and lessons (T15658): each defect found by the
 * lead-continuity memory audit, reproduced through the engine the CLI calls.
 *
 * @task T15658
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainCompactHit } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeBriefing } from '../../sessions/briefing.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { _resetDualScopeDbCache } from '../../store/dual-scope-db.js';
import { BrainDataAccessor, getBrainAccessor } from '../../store/memory-accessor.js';
import { getBrainNativeDb } from '../../store/memory-sqlite.js';
import {
  memoryDecisionGet,
  memoryDecisionStore,
  memoryFetch,
  memoryFind,
  memoryLessonReplace,
  memoryLessonRetire,
  memoryObserve,
} from '../engine-compat.js';
import { listLessons, readProjectLessonPreview } from '../lessons.js';

type StoreParams = Parameters<typeof memoryDecisionStore>[0];
type Scope = 'project' | 'global';

let env: TestDbEnv;

beforeEach(async () => {
  env = await createTestDb();
  mkdirSync(join(env.tempDir, 'home'), { recursive: true });
  vi.stubEnv('CLEO_DIR', env.cleoDir);
  vi.stubEnv('CLEO_HOME', join(env.tempDir, 'home'));
  _resetDualScopeDbCache();
});

afterEach(async () => {
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  await env.cleanup();
});

/** Store a decision, unchecked. */
const tryStore = (params: Partial<StoreParams> & { decision: string }) =>
  memoryDecisionStore({ rationale: `why: ${params.decision}`, ...params }, env.tempDir);

/** Store a decision that must succeed. */
async function store(params: Partial<StoreParams> & { decision: string }) {
  const result = await tryStore(params);
  expect(result.error).toBeUndefined();
  return result.data as {
    id: string;
    supersededId?: string;
    heldSupersedeId?: string;
    supersededBy?: string;
  };
}

/** Ids of the decisions a lead is given as current guidance. */
const guidance = async () =>
  (await computeBriefing(env.tempDir, {})).currentGuidance?.map((hit) => hit.id);

/** Ids of the current decisions a search returns. */
async function found(query: string) {
  const result = await memoryFind({ query, tables: ['decisions'] }, env.tempDir);
  return (result.data as { results: BrainCompactHit[] }).results.map((hit) => hit.id).sort();
}

const get = async (id: string, scope: Scope) =>
  (await memoryDecisionGet({ id, scope }, env.tempDir)).data;

describe.each<Scope>(['project', 'global'])('decision supersede, %s store (T15658)', (scope) => {
  const owner = { decision: 'Release train leaves weekly', scope } as const;
  const proposal = { decision: 'Release train leaves daily', scope } as const;
  const accepted = { confirmationState: 'accepted', decidedBy: 'owner' } as const;

  it('holds a proposal against an accepted decision until it is accepted', async () => {
    const old = await store({ ...owner, ...accepted });
    const next = await store({ ...proposal, supersedes: old.id });
    expect(next).toMatchObject({ heldSupersedeId: old.id });
    expect(next.supersededId).toBeUndefined();
    expect(await get(old.id, scope)).toMatchObject({
      confirmationState: 'accepted',
      supersededBy: null,
    });
    expect(await guidance()).toEqual([old.id]);
    expect(await found('release train')).toEqual([old.id, next.id]);

    const settled = await store({ ...proposal, ...accepted });
    expect(settled).toMatchObject({ id: next.id, supersededId: old.id });
    expect(settled.heldSupersedeId).toBeUndefined();
    expect(await get(old.id, scope)).toMatchObject({ supersededBy: next.id });
    expect(await guidance()).toEqual([next.id]);
    expect(await found('release train')).toEqual([next.id]);
  });

  it('an accepted successor retires its target at once', async () => {
    const old = await store({ ...owner, ...accepted });
    const next = await store({ ...proposal, ...accepted, supersedes: old.id });
    expect(next).toMatchObject({ supersededId: old.id });
    expect(await guidance()).toEqual([next.id]);
  });

  it('refuses a decision that names itself, which stays served', async () => {
    const old = await store({ ...owner, ...accepted });
    const self = await tryStore({ ...owner, ...accepted, supersedes: old.id });
    expect(self.error).toMatchObject({ code: 'E_SELF_SUPERSEDE', fix: expect.any(String) });
    expect(await guidance()).toEqual([old.id]);
  });

  it('refuses a missing target by name and stores nothing', async () => {
    // D001 is also the id the refused decision would have been given.
    for (const link of [{ supersedes: 'D001' }, { supersededBy: 'D999' }]) {
      const missing = await tryStore({ ...proposal, ...link });
      expect(missing.error).toMatchObject({ code: 'E_NOT_FOUND', fix: expect.any(String) });
    }
    expect(await found('release train')).toEqual([]);
  });

  it('applies --superseded-by, or refuses it', async () => {
    const current = await store({ ...proposal, ...accepted });
    const history = await store({ ...owner, ...accepted, supersededBy: current.id });
    expect(history).toMatchObject({ supersededBy: current.id });
    expect(await guidance()).toEqual([current.id]);

    const proposed = await store({ decision: 'Release train leaves hourly', scope });
    const refused = await tryStore({
      decision: 'Release train leaves monthly',
      scope,
      ...accepted,
      supersededBy: proposed.id,
    });
    expect(refused.error).toMatchObject({
      code: 'E_SUPERSEDE_UNACCEPTED',
      fix: expect.stringContaining(proposed.id),
    });
    expect(await found('monthly')).toEqual([]);
  });

  it('refuses a stale target and names the decision that replaced it', async () => {
    const old = await store({ ...owner, ...accepted });
    const held = await store({ ...proposal, supersedes: old.id });
    const winner = await store({
      decision: 'Release train leaves hourly',
      scope,
      ...accepted,
      supersedes: old.id,
    });
    const stale = { code: 'E_DECISION_RETIRED', fix: expect.stringContaining(winner.id) };
    const again = { decision: 'Release train leaves monthly', scope, supersedes: old.id };
    expect((await tryStore(again)).error).toMatchObject(stale);
    // The held proposal was written against the decision that is gone.
    expect((await tryStore({ ...proposal, ...accepted })).error).toMatchObject(stale);
    expect(await get(held.id, scope)).toMatchObject({ confirmationState: 'proposed' });
    expect(await guidance()).toEqual([winner.id]);
  });

  it('refuses to withdraw the acceptance of a decision that retired an accepted one', async () => {
    const old = await store({ ...owner, ...accepted });
    const next = await store({ ...proposal, ...accepted, supersedes: old.id });
    const withdrawn = await tryStore({ ...proposal, confirmationState: 'proposed' });
    expect(withdrawn.error).toMatchObject({ code: 'E_SUPERSEDE_UNACCEPTED' });
    expect(await guidance()).toEqual([next.id]);
  });
});

it('reads only the latest five eligible project decisions for briefing (T16319)', async () => {
  const brain = await getBrainAccessor(env.tempDir);
  const row = {
    type: 'technical',
    decision: 'Use the signed manifest',
    rationale: 'Preserve provenance',
    confidence: 'high',
    confirmationState: 'accepted',
    createdAt: '2026-01-01T00:00:00Z',
  } as const;
  for (let i = 1; i <= 6; i++) await brain.addDecision({ ...row, id: `D00${i}` });
  await brain.addDecision({ ...row, id: 'D007', supersededBy: 'D006' });
  await brain.addDecision({ ...row, id: 'D008', invalidAt: '2026-01-02T00:00:00Z' });
  await brain.addDecision({ ...row, id: 'D009', decisionCategory: 'agent_dispatch' });
  await brain.addDecision({ ...row, id: 'D010', confirmationState: 'proposed' });
  const expected = ['D006', 'D005', 'D004', 'D003', 'D002'];
  const find = vi.spyOn(BrainDataAccessor.prototype, 'findDecisions');
  try {
    expect(await guidance()).toEqual(expected);
    expect(await find.mock.results[0]?.value).toMatchObject(expected.map((id) => ({ id })));
  } finally {
    find.mockRestore();
  }
  expect((await brain.findDecisions()).map((d) => d.id)).toEqual(['D010', ...expected, 'D001']);
});

it('refuses both supersede links in one call', async () => {
  const both = await tryStore({ decision: 'Both', supersedes: 'D001', supersededBy: 'D002' });
  expect(both.error).toMatchObject({ code: 'E_INVALID_INPUT', fix: expect.any(String) });
});

describe.each<Scope>([
  'project',
  'global',
])('lesson replace and retire, %s store (T15658)', (scope) => {
  const lesson = async (title: string) => {
    const saved = await memoryObserve(
      { text: `why: ${title}`, title, type: 'lesson', scope },
      env.tempDir,
    );
    return (saved.data as { id: string }).id;
  };
  const served = async () => (await listLessons(env.tempDir, { scope })).map((l) => l.id);
  /** The lesson `cleo resume` shows: the project store's newest current one. */
  const resumed = async () => {
    await getBrainAccessor(env.tempDir);
    return readProjectLessonPreview(getBrainNativeDb(env.tempDir)!)?.id;
  };

  it('replace serves the new lesson and never the old one', async () => {
    const id = await lesson('Run builds in parallel');
    const replaced = await memoryLessonReplace(
      { id, title: 'Run builds one at a time', text: 'parallel builds froze the machine' },
      env.tempDir,
    );
    const next = replaced.data?.id;
    expect(replaced.data).toEqual({ id: next, replacedId: id, scope });
    expect(await served()).toEqual([next]);
    if (scope === 'project') expect(await resumed()).toBe(next);

    const stale = await memoryLessonReplace({ id, title: 'x', text: 'y' }, env.tempDir);
    expect(stale.error).toMatchObject({ code: 'E_LESSON_RETIRED', fix: expect.any(String) });
    expect(await served()).toEqual([next]);
  });

  it('retire hides a contradicting newer lesson and serves the one before it', async () => {
    const kept = await lesson('Run builds one at a time');
    const wrong = await lesson('Run builds in parallel, never one at a time');
    const retired = await memoryLessonRetire({ id: wrong }, env.tempDir);
    expect(retired.data).toMatchObject({ id: wrong, scope });
    expect(await served()).toEqual([kept]);
    if (scope === 'project') expect(await resumed()).toBe(kept);
    const again = await memoryLessonRetire({ id: wrong }, env.tempDir);
    expect(again.error?.code).toBe('E_LESSON_RETIRED');
  });

  it('merges into a lesson that already says it, and refuses to replace itself', async () => {
    const good = await lesson('Run builds one at a time');
    const bad = await lesson('Run builds in parallel');
    const same = { title: 'Run builds one at a time', text: 'why: Run builds one at a time' };
    const self = await memoryLessonReplace({ id: good, ...same }, env.tempDir);
    expect(self.error).toMatchObject({ code: 'E_SELF_SUPERSEDE', fix: expect.any(String) });
    const merged = await memoryLessonReplace({ id: bad, ...same }, env.tempDir);
    expect(merged.data).toMatchObject({ id: good, replacedId: bad });
    expect(await served()).toEqual([good]);
  });

  it('follows each historical citation through a replacement and a merge without redirecting it', async () => {
    const first = await lesson('Compile all targets concurrently');
    const second = await memoryLessonReplace(
      {
        id: first,
        title: 'Limit concurrent builds',
        text: 'Avoid exhausting the build host',
        scope,
      },
      env.tempDir,
    );
    const middle = second.data?.id;
    if (!middle) throw new Error('Expected a replacement lesson');
    const last = await lesson('Queue builds one at a time');
    const merged = await memoryLessonReplace(
      {
        id: middle,
        title: 'Queue builds one at a time',
        text: 'why: Queue builds one at a time',
        scope,
      },
      env.tempDir,
    );
    expect(merged.data?.id).toBe(last);
    expect((await memoryLessonRetire({ id: last, scope }, env.tempDir)).success).toBe(true);

    const history = await memoryFetch({ ids: [first, middle, last] }, env.tempDir);
    expect(history.data).toMatchObject({
      results: [
        {
          id: first,
          data: {
            title: 'Compile all targets concurrently',
            invalidAt: expect.any(String),
            supersededBy: middle,
          },
        },
        {
          id: middle,
          data: {
            title: 'Limit concurrent builds',
            invalidAt: expect.any(String),
            supersededBy: last,
          },
        },
        { id: last, data: { invalidAt: expect.any(String), supersededBy: null } },
      ],
      notFound: [],
    });
    const stale = await memoryLessonRetire({ id: first, scope }, env.tempDir);
    expect(stale.error?.fix).toBe(`cleo memory fetch ${middle}`);
    expect(await served()).toEqual([]);
  });

  it('refuses an unknown id and an observation that is not a lesson', async () => {
    const note = await memoryObserve(
      { text: 'a plain note', type: 'discovery', scope },
      env.tempDir,
    );
    for (const id of ['O-missing', (note.data as { id: string }).id]) {
      const refused = await memoryLessonRetire({ id }, env.tempDir);
      expect(refused.error).toMatchObject({ code: 'E_NOT_FOUND', fix: expect.any(String) });
    }
  });
});
