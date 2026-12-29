/**
 * The decision, learning and pattern store routes and the verify route write
 * through core (T16184): the entry has the row and the links core gives it, no
 * session is credited, and a refusal or a duplicate is core's own answer.
 *
 * Real project stores in a temp dir. An ambient CLEO_DIR names a third project
 * throughout, as it can when Studio shows another project than its own.
 *
 * @task T16184
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  memoryDecisionStore,
  memoryGraphNeighbors,
  memoryLearningStore,
  memoryPatternStore,
} from '@cleocode/core/memory/engine-compat.js';
import type { MemoryOriginReport } from '@cleocode/core/memory/origin-links.js';
import { runWithConnectionHandle } from '@cleocode/core/sessions/connection-session-handle.js';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { _resetDualScopeDbCache } from '@cleocode/core/store/dual-scope-db';
import { getBrainAccessor } from '@cleocode/core/store/memory-accessor';
import { getBrainNativeDb } from '@cleocode/core/store/memory-sqlite';
import { createSession } from '@cleocode/core/store/session-store';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withStudioProjectScope } from '$lib/server/cleo-home.js';
import type { ProjectContext } from '$lib/server/project-context.js';
import { POST as decisionPOST } from '../decision-store/+server.js';
import { POST as learningPOST } from '../learning-store/+server.js';
import { GET as learningsGET } from '../learnings/+server.js';
import { POST as patternPOST } from '../pattern-store/+server.js';
import { POST as verifyPOST } from '../verify/+server.js';

vi.mock('@cleocode/core/memory/brain-embedding.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/memory/brain-embedding.js')>()),
  isEmbeddingAvailable: () => false,
}));

const SESSION = 'S-studio-host';
/** Core links a decision to each capitalised word of four letters or more as a code symbol; this has none. */
const TEXT = 'The project index can lag behind the work queue, so compare both before resuming.';
const NO_SESSION = { kind: 'session', reason: 'no active session for this caller' };

/** The reply of a store route. */
interface StoreReply {
  success: boolean;
  data?: {
    id: string;
    createdAt: string;
    deduplicated?: boolean;
    originLinks?: MemoryOriginReport;
    table?: string;
    promotedAt?: string | null;
  };
  error?: { code: string; message: string };
}

let root: string;
/** The project Studio shows. */
let shown: string;
/** A project with the same tasks, written through core alone. */
let twin: string;

beforeEach(async () => {
  // No ambient identity of the process running the tests may resolve a session.
  for (const key of [
    'CLEO_SESSION_ID',
    'CLEO_SESSION',
    'CLAUDE_SESSION_ID',
    'AIDER_SESSION_ID',
    'CLEO_AGENT_ID',
    'CLEO_SENTIENT_DAEMON',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_THREAD_ID',
    'GEMINI_SESSION_ID',
    'KIMI_CODE_SESSION_ID',
    'OPENCODE_SESSION_ID',
    'ANTIGRAVITY_CONVERSATION_ID',
    'TMUX',
    'TMUX_PANE',
    'ZELLIJ_PANE_ID',
    'WEZTERM_PANE',
    'WT_SESSION',
    'TERM_SESSION_ID',
    'ITERM_SESSION_ID',
  ])
    vi.stubEnv(key, '');
  root = mkdtempSync(join(tmpdir(), 'studio-memory-store-'));
  shown = join(root, 'shown');
  twin = join(root, 'twin');
  const host = join(root, 'host');
  mkdirSync(join(root, 'cleo'));
  mkdirSync(join(host, '.cleo'), { recursive: true });
  vi.stubEnv('CLEO_HOME', join(root, 'cleo'));
  vi.stubEnv('CLEO_ROOT', host);
  vi.stubEnv('CLEO_DIR', join(host, '.cleo'));
  for (const [project, projectId] of [
    [shown, 'aaaaaaaaaaaa'],
    [twin, 'bbbbbbbbbbbb'],
  ]) {
    mkdirSync(join(project, '.cleo'), { recursive: true });
    writeFileSync(
      join(project, '.cleo/project-info.json'),
      JSON.stringify({ projectId, projectHash: projectId }),
    );
    await withStudioProjectScope(project, async () => {
      const accessor = await getTaskAccessor(project);
      for (const id of ['T1', 'T2']) {
        await accessor.upsertSingleTask({
          id,
          title: `Task ${id}`,
          status: 'pending',
          priority: 'medium',
          createdAt: '2026-01-01T00:00:00Z',
        });
      }
    });
  }
});

afterEach(async () => {
  await closeAllDatabases();
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function context(projectPath: string): ProjectContext {
  const store = join(projectPath, '.cleo/cleo.db');
  return {
    projectId: 'shown',
    name: 'shown',
    projectPath,
    brainDbPath: store,
    tasksDbPath: store,
    brainDbExists: existsSync(store),
    tasksDbExists: existsSync(store),
  };
}

async function post(
  handler: (event: never) => Response | Promise<Response>,
  body: Record<string, unknown>,
  projectPath = shown,
): Promise<{ status: number; reply: StoreReply }> {
  const event = {
    locals: { projectCtx: context(projectPath) },
    request: new Request('http://localhost/api/memory', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  };
  const response = await handler(event as never);
  return { status: response.status, reply: (await response.json()) as StoreReply };
}

/** Start the session of the process that serves Studio, in the shown project. */
async function bindHostSession(): Promise<void> {
  await withStudioProjectScope(shown, () =>
    createSession(
      {
        id: SESSION,
        name: 'Studio host',
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: '2026-01-01T00:00:00Z',
      },
      shown,
    ),
  );
  vi.stubEnv('CLEO_SESSION_ID', SESSION);
}

type Kind = 'decision' | 'learning' | 'pattern';

async function rows(kind: Kind, project: string): Promise<Array<{ id: string }>> {
  return withStudioProjectScope(project, async () => {
    const accessor = await getBrainAccessor(project);
    if (kind === 'decision') return accessor.findDecisions({});
    return kind === 'learning' ? accessor.findLearnings() : accessor.findPatterns();
  });
}

/** What an entry holds and is linked to, without its own id and times. */
async function entry(kind: Kind, project: string) {
  const stored = await rows(kind, project);
  expect(stored).toHaveLength(1);
  const { id } = stored[0];
  const { graph, links } = await withStudioProjectScope(project, async () => ({
    graph: await memoryGraphNeighbors({ nodeId: `${kind}:${id}` }, project),
    links: await (await getBrainAccessor(project)).getLinksForMemory(kind, id),
  }));
  if (!graph.success) throw new Error(graph.error.message);
  const { neighbors } = graph.data as { neighbors: Array<{ id: string }> };
  return {
    row: Object.fromEntries(
      Object.entries(stored[0]).filter(([key]) => key !== 'id' && !key.endsWith('At')),
    ),
    neighbors: neighbors.map((n) => n.id).sort(),
    links: links.map((l) => `${l.linkType} ${l.taskId}`).sort(),
  };
}

const decision = { decision: TEXT, rationale: 'The index can be stale after a restart.' };
const learning = { insight: TEXT, source: 'review', confidence: 0.85, actionable: true };
const pattern = { pattern: TEXT, context: 'After a restart', type: 'success', impact: 'high' };

const KINDS = [
  {
    kind: 'decision' as const,
    route: (body = {}, project?: string) =>
      post(decisionPOST, { ...decision, alternatives: ['Trust it'], ...body }, project),
    task: { taskId: 'T1' },
    core: () =>
      memoryDecisionStore({ ...decision, alternatives: ['Trust it'], taskId: 'T1' }, twin),
  },
  {
    kind: 'learning' as const,
    route: (body = {}, project?: string) => post(learningPOST, { ...learning, ...body }, project),
    task: { applicableTypes: ['T1', 'release'] },
    core: () => memoryLearningStore({ ...learning, applicableTypes: ['T1', 'release'] }, twin),
  },
  {
    kind: 'pattern' as const,
    route: (body = {}, project?: string) => post(patternPOST, { ...pattern, ...body }, project),
    task: { examples: ['T1'] },
    core: () =>
      memoryPatternStore({ ...pattern, type: 'success', impact: 'high', examples: ['T1'] }, twin),
  },
];

describe.each(KINDS)('POST /api/memory/$kind-store (T16184)', ({ kind, route, task, core }) => {
  it('stores the row and links that core stores', async () => {
    const { status, reply } = await route(task);
    expect(reply).toMatchObject({ success: true });
    expect(status).toBe(200);
    expect(reply.data?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect((await rows(kind, shown)).map((r) => r.id)).toEqual([reply.data?.id]);

    const direct = await runWithConnectionHandle('twin', () => withStudioProjectScope(twin, core));
    expect(direct).toMatchObject({ success: true });
    const stored = await entry(kind, shown);
    expect(stored.neighbors).toEqual(['task:T1']);
    expect(stored).toEqual(await entry(kind, twin));
  });

  it('credits neither the session nor the agent that serves Studio', async () => {
    await bindHostSession();
    vi.stubEnv('CLEO_AGENT_ID', 'studio-host');
    const { reply } = await route();
    expect(reply).toMatchObject({ success: true });
    const stored = await entry(kind, shown);
    expect(stored.neighbors).toEqual([]);
    if (kind === 'decision')
      expect(stored.row).toMatchObject({ recorderSessionId: null, recorderAgentId: null });
    else expect(reply.data?.originLinks).toEqual({ linked: [], notLinked: [NO_SESSION] });
  });

  it('returns the existing entry for a duplicate', async () => {
    const first = await route();
    const again = await route();
    expect(again.status).toBe(200);
    expect(again.reply.data?.id).toBe(first.reply.data?.id);
    if (kind !== 'decision') {
      expect(first.reply.data?.deduplicated).toBe(false);
      expect(again.reply.data?.deduplicated).toBe(true);
    }
    expect(await rows(kind, shown)).toHaveLength(1);
  });

  it('answers 503 for a project without a store, and creates none', async () => {
    const empty = join(root, 'empty');
    mkdirSync(join(empty, '.cleo'), { recursive: true });
    const { status, reply } = await route({}, empty);
    expect(status).toBe(503);
    expect(reply.error?.code).toBe('E_BRAIN_UNAVAILABLE');
    expect(existsSync(join(empty, '.cleo/cleo.db'))).toBe(false);
  });
});

it('core itself credits the bound session, so the check above can fail', async () => {
  await bindHostSession();
  await withStudioProjectScope(shown, () => memoryLearningStore(learning, shown));
  expect((await entry('learning', shown)).neighbors).toEqual([`session:${SESSION}`]);
});

describe('refusals (T16184)', () => {
  it.each([
    [{ taskId: 'T999' }, 404, 'E_NOT_FOUND'],
    [{ contextEpicId: 'T999' }, 404, 'E_NOT_FOUND'],
    [{ taskId: 'the release task' }, 422, 'E_VALIDATION'],
  ])('refuses a decision with %j and stores nothing', async (named, status, code) => {
    const result = await post(decisionPOST, { ...decision, ...named });
    expect(result.status).toBe(status);
    expect(result.reply).toMatchObject({ success: false, error: { code } });
    expect(await rows('decision', shown)).toEqual([]);
  });

  it('links a repeated decision to the task named now, and refuses an unknown one', async () => {
    const first = await post(decisionPOST, decision);
    const again = await post(decisionPOST, { ...decision, taskId: 'T1' });
    expect(again.reply.data).toMatchObject({
      id: first.reply.data?.id,
      originLinks: { linked: [{ kind: 'task', id: 'T1' }], notLinked: [] },
    });
    const before = await entry('decision', shown);
    expect(before.neighbors).toEqual(['task:T1']);

    const unknown = await post(decisionPOST, { ...decision, rationale: 'Other', taskId: 'T999' });
    expect(unknown.status).toBe(404);
    expect(await entry('decision', shown)).toEqual(before);
  });

  it('keeps the epic and the phase of a decision', async () => {
    await post(decisionPOST, { ...decision, contextEpicId: 'T2', contextPhase: 'build' });
    const stored = await entry('decision', shown);
    expect(stored.row).toMatchObject({ contextEpicId: 'T2', contextPhase: 'build' });
    expect(stored.neighbors).toEqual(['epic:T2']);
  });

  it('stores an entry that names an unknown task, and says it was not linked', async () => {
    for (const [handler, body] of [
      [learningPOST, { ...learning, applicableTypes: ['T999'] }],
      [patternPOST, { ...pattern, examples: ['T999'] }],
    ] as const) {
      const { status, reply } = await post(handler, body);
      expect(status).toBe(200);
      expect(reply.data?.originLinks).toMatchObject({
        linked: [],
        notLinked: [{ kind: 'task', id: 'T999' }, NO_SESSION],
      });
    }
  });

  it('finds a stored learning by its tag', async () => {
    await post(learningPOST, { ...learning, applicableTypes: ['storage'] });
    const event = {
      locals: { projectCtx: context(shown) },
      url: new URL('http://localhost/api/memory/learnings?q=storage'),
    };
    const list = await learningsGET(event as never);
    expect(await list.json()).toMatchObject({
      filtered: 1,
      learnings: [{ insight: TEXT, applicableTypes: ['storage'] }],
    });
  });

  it('answers 422 when core turns a learning down', async () => {
    const { status, reply } = await post(learningPOST, { ...learning, confidence: 0.1 });
    expect(status).toBe(422);
    expect(reply.error).toMatchObject({
      code: 'E_LEARNING_STORE',
      message: expect.stringContaining('confidence 0.10'),
    });
    expect(await rows('learning', shown)).toEqual([]);
  });
});

describe('POST /api/memory/verify (T16184)', () => {
  const isVerified = (kind: Kind | 'observation', id: string) =>
    withStudioProjectScope(shown, async () => {
      const accessor = await getBrainAccessor(shown);
      if (kind === 'observation') return (await accessor.getObservation(id))?.verified;
      if (kind === 'decision') return (await accessor.getDecision(id))?.verified;
      return kind === 'learning'
        ? (await accessor.getLearning(id))?.verified
        : (await accessor.getPattern(id))?.verified;
    });

  it.each(KINDS)('verifies a $kind the store route wrote', async ({ kind, route }) => {
    const id = (await route()).reply.data?.id ?? '';
    expect(await isVerified(kind, id)).toBe(false);
    const { status, reply } = await post(verifyPOST, { id });
    expect(reply).toMatchObject({ success: true, data: { id, table: `brain_${kind}s` } });
    expect(status).toBe(200);
    expect(reply.data?.promotedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(await isVerified(kind, id)).toBe(true);

    const again = await post(verifyPOST, { id });
    expect(again.status).toBe(200);
    expect(again.reply.data?.promotedAt).toBeNull();
  });

  it('verifies an observation, and a decision with an id from an older Studio', async () => {
    await withStudioProjectScope(shown, async () => {
      const accessor = await getBrainAccessor(shown);
      await accessor.addObservation({
        id: 'O-1a2b3c4d',
        type: 'discovery',
        title: 'Index age',
        sourceType: 'manual',
      });
      await accessor.addDecision({
        id: 'D-1a2b3c4d',
        type: 'technical',
        ...decision,
        confidence: 'medium',
      });
    });
    for (const [kind, id] of [
      ['observation', 'O-1a2b3c4d'],
      ['decision', 'D-1a2b3c4d'],
    ] as const) {
      expect((await post(verifyPOST, { id })).status).toBe(200);
      expect(await isVerified(kind, id)).toBe(true);
    }
  });

  it('answers 500, not 404, when the store refuses the update', async () => {
    const id = (await post(decisionPOST, decision)).reply.data?.id ?? '';
    await withStudioProjectScope(shown, async () => {
      await getBrainAccessor(shown);
      getBrainNativeDb(shown)?.exec(
        `CREATE TRIGGER refuse_verify BEFORE UPDATE OF verified ON brain_decisions
         BEGIN SELECT RAISE(ABORT, 'database is locked'); END`,
      );
    });
    const { status, reply } = await post(verifyPOST, { id });
    expect(status).toBe(500);
    expect(reply.error).toMatchObject({ code: 'E_BRAIN_WRITE', message: 'database is locked' });
    expect(await isVerified('decision', id)).toBe(false);
  });

  it('answers 404 for an unknown id and 503 without a store', async () => {
    for (const id of ['D999', 'O-ghost', 'X-unknown']) {
      const { status, reply } = await post(verifyPOST, { id });
      expect(status).toBe(404);
      expect(reply.error?.code).toBe('E_NOT_FOUND');
    }
    const empty = join(root, 'empty');
    mkdirSync(join(empty, '.cleo'), { recursive: true });
    expect((await post(verifyPOST, { id: 'D001' }, empty)).status).toBe(503);
    expect(existsSync(join(empty, '.cleo/cleo.db'))).toBe(false);
  });
});
