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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineResult } from '../../engine-result.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { getBrainAccessor } from '../../store/memory-accessor.js';
import { createSession, startTask } from '../../store/session-store.js';
import { memoryGraphNeighbors, memoryLearningStore, memoryPatternStore } from '../engine-compat.js';
import type { MemoryOriginReport } from '../origin-links.js';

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
  vi.unstubAllEnvs();
  await env.cleanup();
});

/** Start the caller's session, focused on a task when one is given. */
async function bindSession(taskId?: string): Promise<void> {
  await createSession(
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
  if (taskId) await startTask(SESSION, taskId, env.tempDir);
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
])('$kind origin links (T16078)', ({ kind, store, count }) => {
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

  it('refuses an unknown named task or document before writing', async () => {
    for (const result of [await store('T999'), await store(undefined, 'no-such-doc')]) {
      expect(result).toMatchObject({ success: false, error: { code: 'E_NOT_FOUND' } });
    }
    expect(await count()).toBe(0);
  });

  it('says that nothing was linked with no session and no source', async () => {
    const { id, originLinks } = stored(await store());
    expect(originLinks).toEqual({
      linked: [],
      notLinked: [{ kind: 'session', reason: 'no active session for this caller' }],
    });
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
    const spy = vi.spyOn(links, 'linkMemoryToTask').mockRejectedValue(new Error('link refused'));
    try {
      const { originLinks } = stored(await store());
      expect(originLinks.notLinked).toEqual([{ kind: 'task', id: 'T1', reason: 'link refused' }]);
      expect(await count()).toBe(1);
    } finally {
      spy.mockRestore();
    }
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
