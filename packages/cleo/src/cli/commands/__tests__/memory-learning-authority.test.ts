/** Capture labels are provenance, not owner authority (T15149). */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { LafsEnvelope } from '@cleocode/contracts/lafs';
import * as embedding from '@cleocode/core/memory/brain-embedding';
import * as similarity from '@cleocode/core/memory/brain-similarity';
import * as backfill from '@cleocode/core/memory/embedding-backfill';
import { memoryLearningStore, memoryPatternStore } from '@cleocode/core/memory/engine-compat';
import * as admission from '@cleocode/core/memory/extraction-gate';
import * as graph from '@cleocode/core/memory/graph-auto-populate';
import { storeLearning } from '@cleocode/core/memory/learnings';
import { storePattern } from '@cleocode/core/memory/patterns';
import { captureProjectScope, worktreeScope } from '@cleocode/core/project-scope';
import { createAttachmentStore } from '@cleocode/core/store/attachment-store';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDb,
} from '@cleocode/core/store/dual-scope-db';
import { getBrainAccessor } from '@cleocode/core/store/memory-accessor';
import { getBrainDb, getBrainNativeDb } from '@cleocode/core/store/memory-sqlite';
import type { BrainLearningRow } from '@cleocode/core/store/schema/memory-schema';
import { createSession } from '@cleocode/core/store/session-store';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetCliDispatcher } from '../../../dispatch/adapters/cli.js';
import { MemoryHandler } from '../../../dispatch/domains/memory.js';
import * as exits from '../../lib/settle-then-exit.js';
import { memoryCommand } from '../memory.js';

let directory: string;
let project: string;
let db: DatabaseSync;

function scoped<T>(run: () => Promise<T>) {
  return worktreeScope.run(captureProjectScope(project, undefined), run);
}

// Resolve the public store API from the CLI package and open only this synthetic project.
function freshTypedRows() {
  const script = `
    import { getBrainAccessor } from '@cleocode/core/store/memory-accessor';
    import { closeAllDatabases } from '@cleocode/core/store/sqlite';
    const store = await getBrainAccessor(process.argv[1]);
    try {
      const rows = [...await store.findLearnings(), ...await store.findPatterns()];
      process.stdout.write(JSON.stringify(rows.map(({ id, citationCount }) => ({ id, citationCount }))));
    } finally {
      await closeAllDatabases();
    }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, project], {
    cwd: import.meta.dirname,
    encoding: 'utf8',
    timeout: 15000,
  });
  expect(child.status, child.stderr).toBe(0);
  return JSON.parse(child.stdout);
}

function rawLearning(id: string) {
  return db.prepare('SELECT * FROM main.brain_learnings WHERE id = ?').get(id);
}

async function reopenStore() {
  await awaitBackgroundOps();
  const previous = db;
  await closeAllDatabases();
  _resetDualScopeDbCache();
  expect(previous.isOpen).toBe(false);
  await getBrainDb(project);
  const native = getBrainNativeDb(project);
  if (!native) throw new Error('Synthetic learning store did not reopen');
  expect(native === previous).toBe(false);
  db = native;
  expect(db.prepare('PRAGMA database_list').all()).toContainEqual(
    expect.objectContaining({ name: 'main', file: join(project, '.cleo', 'cleo.db') }),
  );
  const global = getDualScopeNativeDb(await openDualScopeDb('global'));
  expect(global.prepare('PRAGMA database_list').all()).toContainEqual(
    expect.objectContaining({ name: 'main', file: join(directory, 'home', 'cleo.db') }),
  );
  expect(global.prepare('SELECT id FROM main.brain_learnings').all()).toEqual([]);
}

async function reopen(id: string) {
  await reopenStore();
  const row = await (await getBrainAccessor(project)).getLearning(id);
  if (!row) throw new Error('Committed learning missing after physical reopen');
  expect(rawLearning(id)).toMatchObject({ uid: expect.any(String), birth_fp: expect.any(String) });
  return row;
}

async function seedHistorical() {
  const insight = 'Keep explicit historical owner authority while recording duplicate citations';
  await (await getBrainAccessor(project)).addLearning({
    id: 'L-historical',
    insight,
    source: 'historical-owner-directive',
    confidence: 0.61,
    actionable: true,
    application: 'Historical source remains attributable',
    applicableTypesJson: '["implementation"]',
    sourceConfidence: 'owner',
    memoryTier: 'medium',
    memoryType: 'semantic',
    verified: true,
    citationCount: 7,
    createdAt: '2024-01-02 03:04:05',
    updatedAt: '2024-01-03 03:04:05',
    tierPromotedAt: '2024-01-03 03:04:05',
    tierPromotionReason: 'Historical explicit verification',
    contentHash: createHash('sha256').update(insight.toLowerCase()).digest('hex').slice(0, 16),
  });
  return { insight, before: rawLearning('L-historical') };
}

beforeEach(async () => {
  const sandbox = process.env.CLEO_TEST_ALLOWED_DB_ROOTS;
  if (!sandbox) throw new Error('Learning fixtures require the standard Vitest sandbox');
  expect(basename(sandbox)).toMatch(/^cleo-vitest-fork-/);
  expect(existsSync(join(sandbox, '.cleo-test-sandbox'))).toBe(true);
  expect(process.env.CLEO_TEST_ALLOW_PROJECT_DB).toBeUndefined();
  expect(process.env.CLEO_SESSION_ID).toBeUndefined();
  directory = mkdtempSync(join(tmpdir(), 'cleo-learning-authority-'));
  const nested = relative(sandbox, directory);
  expect(isAbsolute(nested)).toBe(false);
  expect(nested).not.toMatch(/^\.\.(?:[/\\]|$)/);
  project = join(directory, 'project');
  mkdirSync(join(project, '.cleo'), { recursive: true });
  mkdirSync(join(directory, 'home'));
  writeFileSync(join(project, '.cleo', 'project-id'), 'a1722720-1e62-43dc-87a3-b103490afdaf\n');
  vi.stubEnv('CLEO_HOME', join(directory, 'home'));
  vi.stubEnv('CLEO_ROOT', project);
  vi.stubEnv('CLEO_DIR', join(project, '.cleo'));
  // Only optional provider/graph work is replaced; CLI, admission and SQLite stay real.
  vi.spyOn(embedding, 'isEmbeddingAvailable').mockReturnValue(false);
  vi.spyOn(backfill, 'scheduleEmbedding').mockImplementation(() => {});
  vi.spyOn(graph, 'upsertGraphNode').mockResolvedValue();
  resetCliDispatcher();
  await getBrainDb(project);
  const native = getBrainNativeDb(project);
  if (!native) throw new Error('Synthetic learning store did not open');
  db = native;
  const global = getDualScopeNativeDb(await openDualScopeDb('global'));
  for (const [handle, path] of [
    [db, join(project, '.cleo', 'cleo.db')],
    [global, join(directory, 'home', 'cleo.db')],
  ] as const) {
    expect(handle.prepare('PRAGMA database_list').all()).toContainEqual(
      expect.objectContaining({ name: 'main', file: path }),
    );
  }
});

afterEach(async () => {
  await awaitBackgroundOps();
  await closeAllDatabases();
  _resetDualScopeDbCache();
  resetCliDispatcher();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

describe('capture source authority', () => {
  it.each([
    ['manual', false],
    ['owner', false],
    ['manual:owner-notes', false],
    ['manual', true],
    ['owner', true],
  ] as const)('persists %s with _skipGate=%s as unverified agent capture', async (source, _skipGate) => {
    await scoped(async () => {
      const gate = vi.spyOn(admission, 'verifyCandidate');
      const insight = 'Preserve sourced lessons independently of the capture label';
      const saved = await storeLearning(project, {
        insight,
        source,
        confidence: 0.73,
        actionable: true,
        application: 'Keep provenance separate from authority',
        applicableTypes: ['implementation'],
        _skipGate,
      });
      expect(await reopen(saved.id)).toMatchObject({
        insight,
        source,
        confidence: 0.73,
        actionable: true,
        application: 'Keep provenance separate from authority',
        applicableTypesJson: '["implementation"]',
        sourceConfidence: 'agent',
        memoryTier: 'short',
        memoryType: 'semantic',
        verified: false,
      });
      if (_skipGate) expect(gate).not.toHaveBeenCalled();
      else {
        expect(gate).toHaveBeenCalledWith(
          project,
          expect.objectContaining({ sourceConfidence: 'agent', tier: 'short', trusted: false }),
        );
      }
    });
  });

  it('keeps transcript-derived learning speculative across physical reopen', async () => {
    await scoped(async () => {
      const saved = await storeLearning(project, {
        insight: 'A transcript capture retains its speculative provenance',
        source: 'transcript:ses_fixture',
        confidence: 0.67,
      });
      expect(await reopen(saved.id)).toMatchObject({
        source: 'transcript:ses_fixture',
        confidence: 0.67,
        sourceConfidence: 'speculative',
        memoryType: 'episodic',
        memoryTier: 'short',
        verified: false,
      });
    });
  });

  it('retains historical fields and increments the real exact-hash citation', async () => {
    await scoped(async () => {
      const { insight, before } = await seedHistorical();
      const duplicate = await storeLearning(project, {
        insight: `  ${insight.toUpperCase()}  `,
        source: 'manual',
        confidence: 0.94,
      });
      expect(duplicate.id).toBe('L-historical');
      await reopen(duplicate.id);
      expect(rawLearning(duplicate.id)).toEqual({ ...before, citation_count: 8 });
      expect(db.prepare('SELECT id FROM main.brain_learnings').all()).toEqual([
        { id: 'L-historical' },
      ]);
    });
  });

  it('retains historical authority while _skipGate updates only max confidence and timestamp', async () => {
    await scoped(async () => {
      const { insight, before } = await seedHistorical();
      for (const confidence of [0.92, 0.5]) {
        const duplicate = await storeLearning(project, {
          insight: insight.toUpperCase(),
          source: 'owner',
          confidence,
          actionable: false,
          _skipGate: true,
        });
        expect(duplicate.id).toBe('L-historical');
        expect(duplicate.confidence).toBe(0.92);
      }
      const row = await reopen('L-historical');
      expect(row.updatedAt).not.toBe(before?.updated_at);
      expect(rawLearning(row.id)).toEqual({
        ...before,
        confidence: 0.92,
        updated_at: row.updatedAt,
      });
    });
  });
});

describe('native learning CLI', () => {
  it('T15308 rejects a noise pattern without making a placeholder entry', async () => {
    await scoped(async () => {
      const result = await memoryPatternStore(
        {
          type: 'workflow',
          pattern: 'Check the shared queue on resume.',
          context: 'Task start: check the queue',
        },
        project,
      );
      expect(result).toMatchObject({
        success: false,
        error: {
          code: 'E_PATTERN_STORE',
          fix: expect.stringContaining('meaningful context'),
          details: { stored: false, gateAction: 'rejected', gateReason: 'noise-prefix' },
        },
      });
      await reopenStore();
      expect(await (await getBrainAccessor(project)).findPatterns()).toEqual([]);
      expect(freshTypedRows()).toEqual([]);
    });
  });

  it('T15308 marks only new rows as stored and retains real citation targets after reopen', async () => {
    await scoped(async () => {
      const saveLearning = () =>
        storeLearning(project, {
          insight: 'A read-only project resume should leave claims untouched.',
          source: 'manual',
          confidence: 0.85,
        });
      const savePattern = () =>
        storePattern(project, {
          type: 'workflow',
          pattern: 'Compare the project index to the current work queue.',
          context: 'On returning after a restart',
        });
      const l = await saveLearning();
      const p = await savePattern();
      expect(l).toMatchObject({ stored: true, id: expect.stringMatching(/^L-/) });
      expect(p).toMatchObject({ stored: true, id: expect.stringMatching(/^P-/) });
      await reopenStore();
      expect(await saveLearning()).toMatchObject({ stored: false, gateAction: 'merged', id: l.id });
      expect(await savePattern()).toMatchObject({ stored: false, gateAction: 'merged', id: p.id });
      await reopenStore();
      expect(freshTypedRows()).toEqual([
        { id: l.id, citationCount: 1 },
        { id: p.id, citationCount: 1 },
      ]);
      const accessor = await getBrainAccessor(project);
      expect(await accessor.findLearnings()).toMatchObject([
        { id: l.id, citationCount: 1, verified: false, source: 'manual' },
      ]);
      expect(await accessor.findPatterns()).toMatchObject([
        { id: p.id, citationCount: 1, verified: false },
      ]);
    });
  });

  it('T15308 reports normalized matches on historical rows without hashes as merges', async () => {
    await scoped(async () => {
      const { insight } = await seedHistorical();
      const pattern = 'Read task links before relying on matching words';
      const row = await storePattern(project, {
        type: 'workflow',
        pattern,
        context: 'Before resuming work',
      });
      const accessor = await getBrainAccessor(project);
      await accessor.updateLearning('L-historical', { contentHash: null });
      await accessor.updatePattern(row.id, { contentHash: null });
      await reopenStore();
      const candidates = [
        {
          text: insight.toUpperCase(),
          memoryType: 'semantic',
          tier: 'short',
          confidence: 0.61,
          source: 'transcript',
        },
        {
          text: pattern.toUpperCase(),
          memoryType: 'procedural',
          tier: 'medium',
          confidence: 0.7,
          source: 'transcript',
        },
      ] satisfies admission.MemoryCandidate[];
      expect(await admission.verifyAndStoreBatch(project, candidates)).toMatchObject([
        {
          action: 'merged',
          id: 'L-historical',
          reason: 'normalized-duplicate (same text, so not compared by meaning)',
        },
        {
          action: 'merged',
          id: row.id,
          reason: 'normalized-duplicate (same text, so not compared by meaning)',
        },
      ]);
      expect(await admission.storeVerifiedCandidate(project, candidates[0])).toBe('L-historical');
      expect(await reopen('L-historical')).toMatchObject({
        source: 'historical-owner-directive',
        verified: true,
      });
      expect(await (await getBrainAccessor(project)).findPatterns()).toMatchObject([
        { id: row.id, frequency: 2 },
      ]);
    });
  });

  it('T15308 does not invent a row if the cited merge target is unavailable', async () => {
    await scoped(async () => {
      vi.spyOn(admission, 'verifyCandidate').mockResolvedValueOnce({
        action: 'merged',
        id: 'L-missing',
        reason: 'fixture',
      });
      const result = await memoryLearningStore(
        { insight: 'Existing citation', source: 'manual', confidence: 0.8 },
        project,
      );
      expect(result).toMatchObject({
        success: false,
        error: {
          fix: expect.stringContaining('L-missing'),
          details: { id: 'L-missing', stored: false, gateAction: 'merged' },
        },
      });
      expect(result).not.toHaveProperty('data');
    });
  });

  it('T15308 does not persist a default manual confidence 0.2 learning despite a similar candidate', async () => {
    await scoped(async () => {
      vi.mocked(embedding.isEmbeddingAvailable).mockReturnValue(true);
      const comparison = vi.spyOn(similarity, 'searchSimilarWithStatus').mockResolvedValue({
        results: [
          {
            id: 'L-related',
            distance: 0.1,
            type: 'learning',
            title: 'Related',
            text: 'Related claim',
          },
        ],
      });
      const writes: string[] = [];
      const stdout = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          writes.push(String(chunk));
          return true;
        });
      const exit = vi.spyOn(exits, 'settleThenExit').mockImplementation(async () => {
        throw new Error('stop after refusal');
      });
      const insight = 'Low confidence cannot be bypassed by a manual capture comparison';
      try {
        await expect(
          runCommand(memoryCommand, {
            rawArgs: ['store', '--type', 'learning', '--content', insight, '--confidence', '0.2'],
          }),
        ).rejects.toThrow('stop after refusal');
      } finally {
        stdout.mockRestore();
      }
      expect(exit).toHaveBeenCalledWith(expect.any(Number));
      expect(exit.mock.calls[0][0]).toBeGreaterThan(0);
      const envelope = JSON.parse(writes.join('')) as LafsEnvelope<BrainLearningRow>;
      expect(envelope).toMatchObject({
        success: false,
        error: {
          codeName: 'E_LEARNING_STORE',
          fix: expect.stringContaining('source evidence'),
          details: {
            stored: false,
            gateAction: 'pending',
            gateReason: expect.stringContaining('below minimum'),
          },
        },
      });
      expect(envelope).not.toHaveProperty('data');
      await reopenStore();
      expect(db.prepare('SELECT * FROM main.brain_learnings').all()).toEqual([]);
      expect(freshTypedRows()).toEqual([]);
      expect(comparison).not.toHaveBeenCalled();
    });
  });

  it.each([
    [undefined, 'manual', 'agent', 'semantic'],
    ['manual', 'manual', 'agent', 'semantic'],
    ['owner', 'owner', 'agent', 'semantic'],
    ['transcript:ses_cli', 'transcript:ses_cli', 'speculative', 'episodic'],
  ] as const)('stores source %s through the real parser and dispatch pipeline', async (source, expectedSource, sourceConfidence, memoryType) => {
    await scoped(async () => {
      const writes: string[] = [];
      const stdout = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          writes.push(String(chunk));
          return true;
        });
      const insight = 'The CLI capture mode cannot establish owner verification';
      try {
        await runCommand(memoryCommand, {
          rawArgs: [
            'store',
            '--type',
            'learning',
            '--content',
            insight,
            '--confidence',
            '0.76',
            ...(source === undefined ? [] : ['--source', source]),
          ],
        });
      } finally {
        stdout.mockRestore();
      }
      const envelope = JSON.parse(writes.join('')) as LafsEnvelope<BrainLearningRow>;
      expect(envelope.success).toBe(true);
      if (!envelope.success) throw new Error(envelope.error.message);
      const rows = db.prepare('SELECT id FROM main.brain_learnings').all();
      expect(rows).toHaveLength(1);
      expect(envelope.data.id).toBe(rows[0]?.id);
      expect(await reopen(envelope.data.id)).toMatchObject({
        insight,
        source: expectedSource,
        confidence: 0.76,
        sourceConfidence,
        memoryType,
        memoryTier: 'short',
        verified: false,
      });
    });
  });
});

describe('origin of a CLI memory write (T16078)', () => {
  /** Run a memory command and return its one envelope; an exit ends it. */
  async function run(rawArgs: string[]) {
    const writes: string[] = [];
    const stdout = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        writes.push(String(chunk));
        return true;
      });
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    try {
      await runCommand(memoryCommand, { rawArgs }).catch((error: unknown) => {
        if (!String(error).includes('exit ')) throw error;
      });
    } finally {
      stdout.mockRestore();
      exit.mockRestore();
    }
    return JSON.parse(writes.join(''));
  }

  const storeArgs = (content: string, ...rest: string[]) => [
    'store',
    '--type',
    'learning',
    '--content',
    content,
    '--confidence',
    '0.8',
    ...rest,
  ];
  const links = () =>
    db
      .prepare('SELECT to_id FROM main.brain_page_edges')
      .all()
      .map((row) => row.to_id);

  it.each([
    ['--linked-task', 'T1', 'T2'],
    ['--doc', 'first-doc', 'second-doc'],
  ])('refuses a repeated %s and stores nothing (T16179)', async (flag, first, second) => {
    await scoped(async () => {
      const envelope = await run(storeArgs('One origin of each kind', flag, first, flag, second));
      expect(envelope).toMatchObject({
        success: false,
        error: { codeName: 'E_VALIDATION', message: expect.stringContaining(`${flag} once`) },
      });
      expect(db.prepare('SELECT id FROM main.brain_learnings').all()).toEqual([]);
    });
  });

  it.each([
    ['', 'E_VALIDATION'],
    ['t1', 'E_VALIDATION'],
    ['T999', 'E_NOT_FOUND'],
  ])('refuses --linked-task "%s" and stores nothing', async (task, codeName) => {
    await scoped(async () => {
      const envelope = await run(storeArgs('A named origin must exist', '--linked-task', task));
      expect(envelope).toMatchObject({ success: false, error: { codeName } });
      expect(db.prepare('SELECT id FROM main.brain_learnings').all()).toEqual([]);
    });
  });

  it('refuses a decision for an unknown task by CLI and gateway, and stores nothing (T16190)', async () => {
    const exit = vi
      .spyOn(exits, 'settleThenExit')
      .mockRejectedValue(new Error('exit after refusal'));
    const decision = 'Keep one store';
    const rationale = 'One file to back up';
    const named = ['--decision', decision, '--rationale', rationale, '--linked-task', 'T999'];
    await scoped(async () => {
      expect(await run(['decision-store', ...named])).toMatchObject({
        success: false,
        error: {
          codeName: 'E_NOT_FOUND',
          message: expect.stringContaining('T999'),
          fix: expect.stringContaining('store the entry without it'),
        },
      });
      expect(exit).toHaveBeenCalledWith(4);
      for (const [taskId, code] of [
        ['T999', 'E_NOT_FOUND'],
        ['t1', 'E_VALIDATION'],
        ['', 'E_VALIDATION'],
        [123, 'E_INVALID_INPUT'],
        [null, 'E_INVALID_INPUT'],
        [['T1'], 'E_INVALID_INPUT'],
      ]) {
        expect(
          await new MemoryHandler().mutate('decision.store', { decision, rationale, taskId }),
        ).toMatchObject({ success: false, error: { code } });
      }
      expect(db.prepare('SELECT id FROM main.brain_decisions').all()).toEqual([]);
    });
  });

  describe.each([
    ['learning', 'brain_learnings'],
    ['pattern', 'brain_patterns'],
  ])('--doc on a %s (T16179)', (type, table) => {
    const storeWithDoc = (reference: string) =>
      run(storeArgs('Read the design before changing the store', '--doc', reference).with(2, type));

    it.each(['slug', 'id', 'sha256'] as const)('links the document named by %s', async (by) => {
      await scoped(async () => {
        const store = createAttachmentStore();
        const { id, sha256 } = await store.put(
          Buffer.from('# Design', 'utf8'),
          { kind: 'blob', storageKey: '', mime: 'text/markdown', size: 8 },
          'task',
          'T1',
          'memory-doc-test',
          project,
          { slug: 'origin-design', type: 'note' },
        );
        const envelope = await storeWithDoc({ slug: 'origin-design', id, sha256 }[by]);
        expect(envelope).toMatchObject({ success: true });
        expect(
          db
            .prepare('SELECT to_id, edge_type FROM main.brain_page_edges WHERE from_id = ?')
            .all(`${type}:${envelope.data.id}`),
        ).toContainEqual({ to_id: `llmtxt:${sha256}`, edge_type: 'derived_from' });
      });
    });

    it('refuses an unknown document and stores nothing', async () => {
      vi.spyOn(exits, 'settleThenExit').mockRejectedValue(new Error('exit after refusal'));
      await scoped(async () => {
        expect(await storeWithDoc('no-such-doc')).toMatchObject({
          success: false,
          error: { codeName: 'E_NOT_FOUND' },
        });
        expect(db.prepare(`SELECT id FROM main.${table}`).all()).toEqual([]);
      });
    });
  });

  it('links a stored learning to the session, and an imported one to nothing', async () => {
    await scoped(async () => {
      await createSession(
        {
          id: 'S-import',
          name: 'Import fixture',
          status: 'active',
          scope: { type: 'global' },
          taskWork: { taskId: null, setAt: null },
          startedAt: '2026-01-01T00:00:00Z',
        },
        project,
      );
      vi.stubEnv('CLEO_SESSION_ID', 'S-import');
      const files = join(directory, 'memory');
      mkdirSync(files);
      writeFileSync(
        join(files, 'old.md'),
        '---\nname: Old lesson\ntype: feedback\n---\n\nWritten long ago, in another place.\n',
      );
      expect(await run(['import', '--from', files])).toMatchObject({
        success: true,
        data: { imported: 1, errors: 0 },
      });
      expect(db.prepare('SELECT id FROM main.brain_learnings').all()).toHaveLength(1);
      expect(links()).toEqual([]);

      expect(await run(storeArgs('Stored in the running session'))).toMatchObject({
        success: true,
        data: { originLinks: { linked: [{ kind: 'session', id: 'S-import' }] } },
      });
      expect(links()).toEqual(['session:S-import']);
    });
  });
});
