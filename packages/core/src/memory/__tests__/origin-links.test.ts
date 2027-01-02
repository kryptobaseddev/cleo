/**
 * A stored learning or pattern is linked to the session, task and document it
 * came from, and the reply says what was not linked (T16078).
 *
 * Real project store in a temp dir.
 *
 * @task T16078
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineResult } from '../../engine-result.js';
import { CleoError } from '../../errors.js';
import { runWithConnectionHandle } from '../../sessions/connection-session-handle.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { awaitBackgroundOps } from '../../store/background-ops.js';
import { getBrainAccessor } from '../../store/memory-accessor.js';
import * as sessions from '../../store/session-store.js';
import {
  memoryGraphNeighbors,
  memoryLearningStore,
  memoryObserve,
  memoryPatternStore,
} from '../engine-compat.js';
import * as graph from '../graph-auto-populate.js';
import {
  type MemoryOriginReport,
  requireOriginTask,
  withoutCallerSession,
} from '../origin-links.js';

vi.mock('../brain-embedding.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../brain-embedding.js')>()),
  isEmbeddingAvailable: () => false,
}));

const SESSION = 'S-origin-links';
const TEXT = 'Compare the project index to the current work queue before resuming.';

let env: TestDbEnv;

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
  env = await createTestDb();
  await seedTasks(env.accessor, [{ id: 'T1' }, { id: 'T2' }]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await env.cleanup();
});

/** Start the caller's session, focused on a task when one is given. */
async function bindSession(taskId?: string): Promise<void> {
  await sessions.createSession(
    {
      id: SESSION,
      name: 'Origin fixture',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: '2026-01-01T00:00:00Z',
    },
    env.tempDir,
  );
  if (taskId) await sessions.startTask(SESSION, taskId, env.tempDir);
  vi.stubEnv('CLEO_SESSION_ID', SESSION);
}

async function attachDocument(): Promise<string> {
  const store = createAttachmentStore();
  const { sha256 } = await store.put(
    Buffer.from('# Design', 'utf8'),
    { kind: 'blob', mime: 'text/markdown' } as Parameters<typeof store.put>[1],
    'task',
    'T1',
    'origin-links-test',
    env.tempDir,
    { slug: 'origin-design', type: 'note' },
  );
  return sha256;
}

describe.each([
  {
    kind: 'learning',
    node: { source: 'manual', confidence: 0.85, actionable: false },
    store: (task?: string, linkedDoc?: string) =>
      memoryLearningStore(
        {
          insight: TEXT,
          source: 'manual',
          confidence: 0.85,
          applicableTypes: task ? [task] : [],
          linkedDoc,
        },
        env.tempDir,
      ),
    count: async () => (await (await getBrainAccessor(env.tempDir)).findLearnings()).length,
  },
  {
    kind: 'pattern',
    node: { type: 'workflow' },
    store: (task?: string, linkedDoc?: string) =>
      memoryPatternStore(
        {
          type: 'workflow',
          pattern: TEXT,
          context: 'On returning after a restart',
          examples: task ? [task] : [],
          linkedDoc,
        },
        env.tempDir,
      ),
    count: async () => (await (await getBrainAccessor(env.tempDir)).findPatterns()).length,
  },
])('$kind origin links (T16078)', ({ kind, node, store, count }) => {
  const NO_SESSION = {
    linked: [],
    notLinked: [{ kind: 'session', reason: 'no active session for this caller' }],
  };

  function stored(result: EngineResult): { id: string; originLinks: MemoryOriginReport } {
    expect(result).toMatchObject({ success: true });
    return result.data as { id: string; originLinks: MemoryOriginReport };
  }

  async function neighbors(id: string, edgeType?: string): Promise<string[]> {
    const result = await memoryGraphNeighbors({ nodeId: `${kind}:${id}`, edgeType }, env.tempDir);
    expect(result.success).toBe(true);
    return (result.data as { neighbors: Array<{ id: string }> }).neighbors.map((n) => n.id).sort();
  }

  it('links the calling session and its focused task', async () => {
    await bindSession('T1');
    const { id, originLinks } = stored(await store());
    expect(originLinks).toEqual({
      linked: [
        { kind: 'session', id: SESSION },
        { kind: 'task', id: 'T1' },
      ],
      notLinked: [],
    });
    expect(await neighbors(id, 'produced_by')).toEqual([`session:${SESSION}`, 'task:T1']);
  });

  it('links a named task and document without a session', async () => {
    const sha256 = await attachDocument();
    const { id, originLinks } = stored(await store('T2', 'origin-design'));
    expect(originLinks.linked).toEqual([
      { kind: 'task', id: 'T2' },
      { kind: 'document', id: 'origin-design' },
    ]);
    expect(await neighbors(id)).toEqual([`llmtxt:${sha256}`, 'task:T2']);
  });

  it('refuses an unknown document before writing', async () => {
    expect(await store(undefined, 'no-such-doc')).toMatchObject({
      success: false,
      error: { code: 'E_NOT_FOUND' },
    });
    expect(await count()).toBe(0);
  });

  it('stores an entry whose free text looks like an unknown task id, and reports it', async () => {
    const { id, originLinks } = stored(await store('T999'));
    expect(originLinks).toMatchObject({
      linked: [],
      notLinked: [
        { kind: 'task', id: 'T999', reason: expect.stringContaining('does not exist') },
        { kind: 'session' },
      ],
    });
    expect(await neighbors(id)).toEqual([]);
    expect(await count()).toBe(1);
  });

  it('gives work recorded for an earlier time no session, also when it merges', async () => {
    await bindSession('T1');
    const first = stored(await withoutCallerSession(() => store()));
    const merged = stored(await withoutCallerSession(() => store()));
    expect(merged).toMatchObject({ id: first.id, stored: false });
    for (const { originLinks } of [first, merged]) expect(originLinks).toEqual(NO_SESSION);
    expect(await neighbors(first.id)).toEqual([]);
  });

  it("never credits a connection's entry to the session of the server's host", async () => {
    await bindSession('T1');
    const { id, originLinks } = stored(await runWithConnectionHandle('conn-1', () => store()));
    expect(originLinks).toEqual(NO_SESSION);
    expect(await neighbors(id)).toEqual([]);
  });

  it("credits a connection's entry to the session the connection names", async () => {
    await bindSession('T1');
    vi.stubEnv('CLEO_SESSION_ID', 'S-host');
    const { id } = stored(await runWithConnectionHandle('conn-2', () => store(), SESSION));
    expect(await neighbors(id)).toEqual([`session:${SESSION}`, 'task:T1']);
  });

  it('does not link an ended session', async () => {
    await bindSession('T1');
    await sessions.updateSession(
      SESSION,
      { status: 'ended', endedAt: '2026-01-02T00:00:00Z' },
      env.tempDir,
    );
    expect(stored(await store()).originLinks).toEqual(NO_SESSION);
  });

  it('keeps the entry and links no session when the caller is ambiguous', async () => {
    await bindSession('T1');
    vi.spyOn(sessions, 'resolveBoundSession').mockRejectedValue(
      new CleoError(ExitCode.SESSION_AMBIGUOUS, 'two agents share this session'),
    );
    expect(stored(await store()).originLinks).toEqual({
      linked: [],
      notLinked: [{ kind: 'session', reason: 'two agents share this session' }],
    });
    expect(await count()).toBe(1);
  });

  it("writes the entry's full graph node without the store's own background write", async () => {
    const write = graph.upsertGraphNode;
    // Only the linker writes explicitly; drop the store's best-effort write of the same node.
    const upsert = vi
      .spyOn(graph, 'upsertGraphNode')
      .mockImplementation(async (...args) => (args[8]?.explicit ? write(...args) : undefined));
    await bindSession('T1');
    const { id } = stored(await store());
    await awaitBackgroundOps();
    expect(upsert.mock.calls.some((args) => !args[8]?.explicit)).toBe(true);
    const row = await (await getBrainAccessor(env.tempDir)).getPageNode(`${kind}:${id}`);
    expect(row).toMatchObject({
      nodeType: kind,
      label: TEXT,
      contentHash: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
    expect(JSON.parse(row?.metadataJson ?? '{}')).toEqual(node);
  });

  it('says that nothing was linked with no session and no source', async () => {
    const { id, originLinks } = stored(await store());
    expect(originLinks).toEqual(NO_SESSION);
    expect(await neighbors(id)).toEqual([]);
  });

  it('reports a session without a focused task', async () => {
    await bindSession();
    const { originLinks } = stored(await store());
    expect(originLinks).toEqual({
      linked: [{ kind: 'session', id: SESSION }],
      notLinked: [{ kind: 'task', reason: 'the session has no focused task' }],
    });
  });

  it('adds the new origin of a merged duplicate', async () => {
    const first = stored(await store('T2'));
    await bindSession('T1');
    const second = stored(await store());
    expect(second).toMatchObject({ id: first.id, stored: false });
    expect(await neighbors(first.id)).toEqual([`session:${SESSION}`, 'task:T1', 'task:T2']);
    expect(await count()).toBe(1);
  });

  it('keeps the entry and reports the reason when a link fails', async () => {
    await bindSession('T1');
    const links = await import('../brain-links.js');
    vi.spyOn(links, 'linkMemoryToTask').mockRejectedValue(new Error('link refused'));
    const { originLinks } = stored(await store());
    expect(originLinks.notLinked).toEqual([{ kind: 'task', id: 'T1', reason: 'link refused' }]);
    expect(await count()).toBe(1);
  });

  it('writes only named links with autoCapture off', async () => {
    writeFileSync(
      join(env.cleoDir, 'config.json'),
      JSON.stringify({ brain: { autoCapture: false } }),
    );
    await bindSession('T1');
    const { id, originLinks } = stored(await store('T2'));
    expect(originLinks).toEqual({
      linked: [{ kind: 'task', id: 'T2' }],
      notLinked: [{ kind: 'session', reason: 'brain.autoCapture is off' }],
    });
    expect(await neighbors(id)).toEqual(['task:T2']);
  });
});

describe('named task check and observations (T16078)', () => {
  it('refuses a malformed or unknown named task and accepts a known one', async () => {
    await expect(requireOriginTask(env.tempDir, 't1')).rejects.toMatchObject({
      codeName: 'E_VALIDATION',
    });
    await expect(requireOriginTask(env.tempDir, 'T999')).rejects.toMatchObject({
      codeName: 'E_NOT_FOUND',
    });
    await expect(requireOriginTask(env.tempDir, 'T1')).resolves.toBeUndefined();
  });

  it("does not credit a connection's observation to the session of the server's host", async () => {
    await bindSession('T1');
    const observe = (text: string) => memoryObserve({ text, type: 'discovery' }, env.tempDir);
    const host = await observe('The queue index is rebuilt when the project resumes.');
    const served = await runWithConnectionHandle('conn-3', () =>
      observe('A served client keeps its own provenance apart from the host process.'),
    );
    const accessor = await getBrainAccessor(env.tempDir);
    const sourceOf = async (result: EngineResult) =>
      (await accessor.getObservation((result.data as { id: string }).id))?.sourceSessionId;
    expect(await sourceOf(host)).toBe(SESSION);
    expect(await sourceOf(served)).toBeNull();
  });
});
