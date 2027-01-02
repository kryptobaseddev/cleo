/**
 * T9647 — project-wide doc search tests.
 *
 * Exercises `searchAllProjectDocs` end-to-end against a real temp project
 * root (so the AttachmentStore + blob filesystem layer participate) with
 * `llmtxt/similarity.rankBySimilarity` mocked to a deterministic ordering.
 *
 * @task T9647
 * @epic T9631
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('llmtxt/similarity', () => ({
  rankBySimilarity: vi.fn(),
}));

import * as simMod from 'llmtxt/similarity';
import { seedTasks } from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { closeAllDatabases } from '../../store/sqlite.js';
import { searchAllProjectDocs } from '../docs-ops.js';
import { updateDocBySlug } from '../docs-update.js';

let tmpRoot: string;
let prevCwd: string;

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  tmpRoot = await mkdtemp(join(tmpdir(), 'cleo-search-test-'));
  prevCwd = process.cwd();
  await mkdir(join(tmpRoot, '.cleo'), { recursive: true });
  await mkdir(join(tmpRoot, '.git'), { recursive: true });
  process.chdir(tmpRoot);
  vi.mocked(simMod.rankBySimilarity).mockReset();
});

afterEach(async () => {
  await closeAllDatabases();
  process.chdir(prevCwd);
  await rm(tmpRoot, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function publishDoc(
  store: ReturnType<typeof createAttachmentStore>,
  body: string,
  slug: string,
  type: string,
  mime = 'text/markdown',
  owner = 'T9647',
) {
  await store.put(
    Buffer.from(body, 'utf8'),
    { kind: 'blob', mime } as Parameters<typeof store.put>[1],
    'task',
    owner,
    'search-test',
    tmpRoot,
    { slug, type },
  );
}

describe('T9647 — searchAllProjectDocs', () => {
  it('prefers an exact slug even without a body match and preserves the filtered population', async () => {
    const store = createAttachmentStore();
    await publishDoc(store, '# Continue from the queue', 'project-work-index', 'guide');
    await publishDoc(store, '# Mentions project-work-index', 'older-guide', 'guide');
    await publishDoc(store, 'Private binary', 'other-file', 'note', 'image/png');
    const args = { projectRoot: tmpRoot, type: 'guide' };
    vi.mocked(simMod.rankBySimilarity).mockReturnValue([]);
    const [first] = await store.listAllInProject(tmpRoot, { type: 'guide' });
    if (!first) throw new Error('Missing seeded guide');
    await store.ref(first.metadata.id, 'task', 'T9648', 'second-owner', tmpRoot);
    const one = await searchAllProjectDocs('project-work-index', { ...args, limit: 1 });
    expect(one).toMatchObject({
      totalDocs: 2,
      hits: [{ slug: 'project-work-index', score: 1, ownerId: 'T9647', type: 'guide' }],
    });
    expect(one.hits[0]?.snippet).toContain('Continue from the queue');
    const unfiltered = await searchAllProjectDocs('project-work-index', {
      projectRoot: tmpRoot,
      limit: 1,
    });
    expect(unfiltered.totalDocs).toBe(3);
    expect(unfiltered.hits).toEqual(one.hits);
    expect(simMod.rankBySimilarity).not.toHaveBeenCalled();

    vi.mocked(simMod.rankBySimilarity).mockImplementation((_q, bodies) =>
      bodies.map((_text, index) => ({ index, score: 0.8 })),
    );
    const many = await searchAllProjectDocs('project-work-index', args);
    expect(many.hits.map((h) => h.slug)).toEqual(['project-work-index', 'older-guide']);
    const note = { projectRoot: tmpRoot, type: 'note', limit: 1 };
    expect((await searchAllProjectDocs('project-work-index', note)).hits).toEqual([]);
    expect((await searchAllProjectDocs('other-file', note)).hits).toEqual([]);
  });

  it('finds whole words in Docs and Pages below the similarity cutoff (T16275)', async () => {
    const store = createAttachmentStore();
    await publishDoc(store, '# Spices\n\nCinnamon orchard', 'tree-guide', 'guide');
    await publishDoc(store, '<p>cinnamon orchard</p>', 'dashboard-page', 'note', 'text/html');
    await publishDoc(store, 'cinnamonroll', 'bakery', 'note');
    vi.mocked(simMod.rankBySimilarity).mockReturnValue([]);

    const opts = { projectRoot: tmpRoot };
    const { hits } = await searchAllProjectDocs('CINNAMON', opts);
    expect(hits.map((hit) => hit.slug).sort()).toEqual(['dashboard-page', 'tree-guide']);
    expect(hits.every((hit) => /cinnamon/i.test(hit.snippet))).toBe(true);
    const filtered = await searchAllProjectDocs('cinnamon', { ...opts, type: 'guide', limit: 1 });
    expect(filtered.hits.map((hit) => hit.slug)).toEqual(['tree-guide']);
    expect((await searchAllProjectDocs('saffron', opts)).hits).toEqual([]);
    vi.mocked(simMod.rankBySimilarity).mockReturnValue([{ index: 0, score: 0.73 }]);
    const one = await searchAllProjectDocs('cinnamon', { ...opts, type: 'guide', limit: 1 });
    expect(one.hits).toMatchObject([{ slug: 'tree-guide', score: 0.73 }]);
  });

  it('finds an exact title without reading every doc that has the words (T16616)', async () => {
    const store = createAttachmentStore();
    for (let i = 0; i < 60; i++)
      await publishDoc(store, `# Note ${i}\n\nlab report reader ${i}`, `note-${i}`, 'note');
    // Last in the store: every note before it holds the words.
    await publishDoc(store, '# Lab Report Reader\n\nSteps.', 'steps-doc', 'note');
    const read: number[] = [];
    vi.mocked(simMod.rankBySimilarity).mockImplementation((_q, bodies) => {
      read.push(bodies.length);
      return bodies.map((_text, index) => ({ index, score: 0.5 }));
    });
    const opts = { projectRoot: tmpRoot, limit: 2 };
    const { hits, totalDocs } = await searchAllProjectDocs('lab report reader', opts);
    expect(hits[0]).toMatchObject({ slug: 'steps-doc', score: 1 });
    expect(hits).toHaveLength(2);
    expect(totalDocs).toBe(61);
    expect(read).toHaveLength(1);
    expect(read[0]).toBeLessThan(10);
  });

  it('ranks the current plan of the work first when it is asked for in everyday words (T16683)', async () => {
    const store = createAttachmentStore();
    const query = 'recover goals after a crash';
    // The words as asked stand in other docs, and more of them than the limit.
    for (const n of [1, 2, 3])
      await publishDoc(store, `# Audit ${n}\n\nCan an agent ${query}?\n`, `audit-${n}`, 'research');
    await publishDoc(store, '# Goal wording\n\nNothing about it.\n', 'goal-wording', 'plan');
    await publishDoc(
      store,
      '# Plan and goal recovery across providers\n\nWhat to do when a machine crashed.\n',
      'plan-goal-recovery',
      'plan',
    );
    vi.mocked(simMod.rankBySimilarity).mockReturnValue([]);
    for (const asked of [
      query,
      'how do we recover a goal when it crashes',
      'goal recovery crash',
    ]) {
      const { hits } = await searchAllProjectDocs(asked, { projectRoot: tmpRoot, limit: 2 });
      expect(hits[0]?.slug, asked).toBe('plan-goal-recovery');
      expect(hits.map(({ slug }) => slug)).not.toContain('goal-wording');
    }
    // An exact name still wins, and a plan about other work never does.
    const named = await searchAllProjectDocs('audit-2', { projectRoot: tmpRoot, limit: 2 });
    expect(named.hits[0]?.slug).toBe('audit-2');
    const other = await searchAllProjectDocs('recover mail after a crash', {
      projectRoot: tmpRoot,
      limit: 2,
    });
    expect(other.hits.map(({ slug }) => slug)).not.toContain('plan-goal-recovery');
  });

  it('never loses a current plan over a word it lacks, and puts it before old versions (T16683)', async () => {
    const store = createAttachmentStore();
    const accessor = await getTaskAccessor(tmpRoot);
    await seedTasks(accessor, [
      { id: 'T1', title: 'Finished', status: 'done', completedAt: '2026-12-01T00:00:00Z' },
    ]);
    const query = 'recover goals after a crash';
    // Seen on v2026.12.30: only the old version still says "crash".
    await publishDoc(store, '# Goal recovery\n\nAfter a crash.\n', 'plan-goal-recovery', 'plan');
    const update = await updateDocBySlug(tmpRoot, {
      slug: 'plan-goal-recovery',
      content: '# Goal recovery\n\nAfter a killed writer.\n',
    });
    expect(update.ok, JSON.stringify(update)).toBe(true);
    await publishDoc(store, '# Agent-first recovery and durable goals\n', 'agent-first', 'plan');
    await publishDoc(store, '# Machines\n\nWhat a crash costs.\n', 'machines', 'plan');
    await publishDoc(store, '# Colours\n\nNothing of it.\n', 'colours', 'plan');
    const done = '# Goal recovery, first try\n\nAfter a crash.\n';
    await publishDoc(store, done, 'first-try', 'plan', 'text/markdown', 'T1');
    vi.mocked(simMod.rankBySimilarity).mockReturnValue([]);

    const { hits } = await searchAllProjectDocs(query, {
      projectRoot: tmpRoot,
      type: 'plan',
      limit: 30,
    });
    const slugs = hits.map(({ slug, revisionOf }) => (revisionOf ? 'old version' : slug));
    // Open work by its words, then finished work; what only an old version says comes last.
    expect(slugs.slice(0, 2).sort()).toEqual(['agent-first', 'plan-goal-recovery']);
    expect(slugs.slice(2, 4)).toEqual(['machines', 'first-try']);
    expect(slugs.slice(4)).not.toContain('plan-goal-recovery');
    expect(slugs).not.toContain('colours');
    // Over all documents too, the plans of that work lead.
    const all = await searchAllProjectDocs(query, { projectRoot: tmpRoot, limit: 2 });
    expect(all.hits.map(({ slug }) => slug).sort()).toEqual(['agent-first', 'plan-goal-recovery']);
  });

  it('leaves a plan of finished or other work to the ordinary rules (T16683)', async () => {
    const store = createAttachmentStore();
    const accessor = await getTaskAccessor(tmpRoot);
    await seedTasks(accessor, [
      { id: 'T1', title: 'Finished', status: 'done', completedAt: '2026-12-01T00:00:00Z' },
      { id: 'T2', title: 'Going on', status: 'pending' },
    ]);
    const publish = (body: string, slug: string, type: string, owner: string) =>
      publishDoc(store, body, slug, type, 'text/markdown', owner);
    vi.mocked(simMod.rankBySimilarity).mockReturnValue([]);
    const first = async (query: string) =>
      (await searchAllProjectDocs(query, { projectRoot: tmpRoot, limit: 1 })).hits[0]?.slug;

    await publish('# Audit\n\nHow to recover goals after a crash.\n', 'audit', 'research', 'T2');
    const done = '# Goal recovery\n\nAfter a crash.\n';
    await publish(done, 'goal-recovery', 'plan', 'T1');
    expect(await first('recover goals after a crash')).toBe('audit');
    // The same plan also belongs to work that goes on.
    await publish(done, 'goal-recovery', 'plan', 'T2');
    expect(await first('recover goals after a crash')).toBe('goal-recovery');

    // Every plan is a plan: the word says nothing about the work.
    await publish('# Notes\n\nWe plan the mailbox cleanup.\n', 'notes', 'note', 'T2');
    await publish('# Plan and mailbox rights\n\nNo cleanup.\n', 'mailbox-rights', 'plan', 'T2');
    expect(await first('plan the mailbox cleanup')).toBe('notes');
  });

  it('filters before ranking words, phrases and exact slugs, including multi-owner docs', async () => {
    const store = createAttachmentStore();
    const body = 'Cinnamon  orchard\n' + 'ripe pears '.repeat(100);
    await publishDoc(store, 'Hidden cinnamon orchard', 'private-page', 'note', 'text/html', 'T111');
    await publishDoc(store, body, 'harvest', 'note');
    vi.mocked(simMod.rankBySimilarity).mockReturnValue([]);
    const opts = { projectRoot: tmpRoot, ownerId: 'T9647', limit: 1 };
    for (const q of ['CINNAMON', 'cinnamon orchard', 'harvest']) {
      const found = await searchAllProjectDocs(q, opts);
      expect(found.totalDocs).toBe(1);
      expect(found.hits).toMatchObject([{ slug: 'harvest', ownerId: 'T9647' }]);
    }
    expect((await searchAllProjectDocs('private-page', opts)).hits).toEqual([]);
    expect((await searchAllProjectDocs('harvest', { ...opts, type: 'guide' })).hits).toEqual([]);
    await publishDoc(store, body, 'harvest', 'note', 'text/markdown', 'T222');
    expect(
      (await searchAllProjectDocs('harvest', { ...opts, ownerId: 'T222' })).hits,
    ).toMatchObject([{ slug: 'harvest', ownerId: 'T222' }]);
  });

  it('opens only the selected registered store, read-only, under a different active scope', async () => {
    vi.stubEnv('CLEO_HOME', join(tmpRoot, 'home'));
    const { nexusRegister, resetNexusDbState } = await import('../../nexus/registry.js');
    const { worktreeScope } = await import('../../paths.js');
    const { registryStorePath } = await import('../../nexus/registry-hygiene.js');
    const { awaitBackgroundOps } = await import('../../store/background-ops.js');
    const id = '7f6b09d3-0b65-487d-a35e-e251b6c5df50';
    await writeFile(join(tmpRoot, '.cleo/project-id'), id + '\n');
    resetNexusDbState();
    try {
      await nexusRegister(tmpRoot, { path: tmpRoot, name: 'orchard', permission: 'read' });
      await publishDoc(createAttachmentStore(), 'Green quince', 'fruit-page', 'note', 'text/html');
      await awaitBackgroundOps();
      vi.mocked(simMod.rankBySimilarity).mockReturnValue([]);
      const file = registryStorePath(tmpRoot);
      const before = await readFile(file);
      const active = join(tmpRoot, 'active');
      await mkdir(join(active, '.cleo'), { recursive: true });
      await worktreeScope.run({ worktreeRoot: active, projectHash: 'local' }, async () => {
        for (const project of ['orchard', id]) {
          for (const query of ['fruit-page', 'green quince']) {
            const found = await searchAllProjectDocs(query, {
              project,
              ownerId: 'T9647',
              limit: 1,
            });
            expect(found.hits).toMatchObject([
              { slug: 'fruit-page', snippet: expect.stringContaining('Green quince') },
            ]);
          }
        }
        await expect(searchAllProjectDocs('fruit-page', { project: 'absent' })).rejects.toThrow();
        await writeFile(
          join(tmpRoot, '.cleo/project-id'),
          'd663d489-3d2d-488b-8637-b191ce83456b\n',
        );
        await expect(searchAllProjectDocs('fruit-page', { project: id })).rejects.toThrow();
      });
      expect((await readFile(file)).equals(before)).toBe(true);
    } finally {
      resetNexusDbState();
    }
  });

  it('returns an empty hit list with totalDocs=0 on a fresh project', async () => {
    const result = await searchAllProjectDocs('anything', { projectRoot: tmpRoot });
    expect(result.query).toBe('anything');
    expect(result.totalDocs).toBe(0);
    expect(result.hits).toEqual([]);
    expect(simMod.rankBySimilarity).not.toHaveBeenCalled();
  });

  it('passes text content (not just slugs) to rankBySimilarity', async () => {
    const store = createAttachmentStore();
    await publishDoc(
      store,
      '# Release pipeline\n\nThis spec describes the release flow.\n',
      'release-pipeline',
      'spec',
    );
    await publishDoc(store, '# Auth flow\n\nLogin via OAuth.\n', 'auth-flow', 'note');

    vi.mocked(simMod.rankBySimilarity).mockImplementation((q, candidates) => {
      // Order: by index — first doc first.
      return candidates.map((_c, i) => ({ index: i, score: 1 - i * 0.1 }));
    });

    const result = await searchAllProjectDocs('release', { projectRoot: tmpRoot, limit: 10 });

    expect(simMod.rankBySimilarity).toHaveBeenCalledTimes(1);
    const callArgs = vi.mocked(simMod.rankBySimilarity).mock.calls[0];
    expect(callArgs[0]).toBe('release');
    // Two text docs ranked by content; both bodies should appear in candidate list.
    expect(callArgs[1]).toHaveLength(2);
    expect(callArgs[1].some((c: string) => c.includes('release flow'))).toBe(true);
    expect(callArgs[1].some((c: string) => c.includes('Login via OAuth'))).toBe(true);

    expect(result.totalDocs).toBe(2);
    expect(result.hits).toHaveLength(2);
  });

  it('returns hits ordered by score with slug, type, name, and a snippet', async () => {
    const store = createAttachmentStore();
    const bodyA =
      'Lots of leading filler so the snippet has to be windowed around the matching term. '.repeat(
        4,
      ) + 'The marker term is RELEASE PIPELINE and here is more context after it.';
    const bodyB = '# Auth flow\n\nOAuth login details.\n';
    await publishDoc(store, bodyA, 'release-pipeline', 'spec');
    await publishDoc(store, bodyB, 'auth-flow', 'note');

    // Force the release doc to rank higher (whichever index it landed at).
    vi.mocked(simMod.rankBySimilarity).mockImplementation((_q, candidates) => {
      const idxRelease = candidates.findIndex((c) => c.includes('RELEASE PIPELINE'));
      const idxOther = idxRelease === 0 ? 1 : 0;
      return [
        { index: idxRelease, score: 0.92 },
        { index: idxOther, score: 0.31 },
      ];
    });

    // A word of the body: the slug typed as words is an exact match of its own (T16616).
    const result = await searchAllProjectDocs('marker', {
      projectRoot: tmpRoot,
      limit: 10,
    });

    expect(result.hits).toHaveLength(2);
    expect(result.hits[0].score).toBeGreaterThan(result.hits[1].score);
    expect(result.hits[0].slug).toBe('release-pipeline');
    expect(result.hits[0].type).toBe('spec');
    expect(result.hits[0].ownerType).toBe('task');
    expect(result.hits[0].ownerId).toBe('T9647');
    expect(result.hits[0].snippet).toContain('RELEASE PIPELINE');
    // Long bodies are windowed.
    expect(result.hits[0].snippet.length).toBeLessThan(bodyA.length);
  });

  it('honors limit by slicing the ranked list', async () => {
    const store = createAttachmentStore();
    await publishDoc(store, 'doc one body', 'one', 'note');
    await publishDoc(store, 'doc two body', 'two', 'note');
    await publishDoc(store, 'doc three body', 'three', 'note');

    vi.mocked(simMod.rankBySimilarity).mockImplementation((_q, candidates) =>
      candidates.map((_c, i) => ({ index: i, score: 1 - i * 0.1 })),
    );

    const result = await searchAllProjectDocs('doc', { projectRoot: tmpRoot, limit: 2 });
    expect(result.totalDocs).toBe(3);
    expect(result.hits).toHaveLength(2);
  });

  it('filters by type when opts.type is set', async () => {
    const store = createAttachmentStore();
    await publishDoc(store, 'spec body content', 'a-spec', 'spec');
    await publishDoc(store, 'note body content', 'a-note', 'note');

    vi.mocked(simMod.rankBySimilarity).mockImplementation((_q, candidates) =>
      candidates.map((_c, i) => ({ index: i, score: 1 - i * 0.1 })),
    );

    const result = await searchAllProjectDocs('body', {
      projectRoot: tmpRoot,
      type: 'spec',
      limit: 10,
    });

    expect(result.totalDocs).toBe(1);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0].type).toBe('spec');
  });

  it('skips non-text attachments so binary bytes never enter the corpus', async () => {
    const store = createAttachmentStore();
    await publishDoc(store, 'real markdown text', 'md-doc', 'note', 'text/markdown');
    // PNG-like bytes — not a real PNG but mime is image/png so it must be skipped.
    await store.put(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      { kind: 'blob', mime: 'image/png' } as Parameters<typeof store.put>[1],
      'task',
      'T9647',
      'binary-test',
      tmpRoot,
      { slug: 'logo', type: 'note' },
    );

    vi.mocked(simMod.rankBySimilarity).mockImplementation((_q, candidates) =>
      candidates.map((_c, i) => ({ index: i, score: 1 - i * 0.1 })),
    );

    const result = await searchAllProjectDocs('markdown', { projectRoot: tmpRoot, limit: 10 });

    // totalDocs counts every dedup-distinct attachment, but only text ones go
    // to rankBySimilarity.
    expect(result.totalDocs).toBe(2);
    const rankArgs = vi.mocked(simMod.rankBySimilarity).mock.calls[0];
    expect(rankArgs[1]).toHaveLength(1);
    expect(rankArgs[1][0]).toContain('real markdown text');
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0].slug).toBe('md-doc');
  });

  it('returns hits=[] without calling rankBySimilarity for an empty query string', async () => {
    const store = createAttachmentStore();
    await publishDoc(store, 'a body', 'a-doc', 'note');
    const result = await searchAllProjectDocs('   ', { projectRoot: tmpRoot });
    expect(result.hits).toEqual([]);
    expect(simMod.rankBySimilarity).not.toHaveBeenCalled();
  });
});
