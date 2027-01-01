/**
 * Finding a doc by what it is called (T16616): titles, exact names first, earlier versions under
 * the current one, the words of a name, and the plan of a found task. The store, the update path
 * and the ranking are real.
 */

import { rm } from 'node:fs/promises';
import type { BlobAttachment } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { taskFind } from '../../tasks/find.js';
import { searchAllProjectDocs } from '../docs-ops.js';
import { createDocsReadModel } from '../docs-read-model.js';
import { updateDocBySlug } from '../docs-update.js';
import { isOlderDoc } from '../older-revisions.js';
import { supersedeDoc } from '../supersede.js';

let env: TestDbEnv;

const add = async (
  slug: string | null,
  body: string | Buffer,
  type = 'plan',
  owner = 'T1',
  mime = 'text/markdown',
) => {
  const bytes = Buffer.from(body);
  const blob: Omit<BlobAttachment, 'sha256'> = {
    kind: 'blob',
    storageKey: '',
    mime,
    size: bytes.byteLength,
  };
  return createAttachmentStore().put(bytes, blob, 'task', owner, 'test', env.tempDir, {
    ...(slug !== null ? { slug } : {}),
    type,
  });
};

const update = async (slug: string, content: string) => {
  const res = await updateDocBySlug(env.tempDir, { slug, content });
  expect(res.ok, JSON.stringify(res)).toBe(true);
};

const search = async (query: string, limit = 10) =>
  (await searchAllProjectDocs(query, { projectRoot: env.tempDir, type: 'plan', limit })).hits;

beforeEach(async () => {
  env = await createTestDb();
});

afterEach(async () => {
  await env.cleanup();
  await rm(env.tempDir, { recursive: true, force: true });
});

describe('doc discovery (T16616)', () => {
  it('puts every current doc before an earlier version, and keeps the history', async () => {
    const first = await add('goal-recovery-plan', '# Agent goal recovery\n\nagent goal recovery\n');
    await update('goal-recovery-plan', '# Agent goal recovery\n\nWhat changed since.\n');
    const loose = await add(null, '# Scratch\n\nagent goal recovery, loose thoughts\n');

    const hits = await search('goal recovery agent');
    const ids = hits.map((hit) => hit.id);
    const current = hits.findIndex((hit) => hit.slug === 'goal-recovery-plan');
    const old = ids.indexOf(first.id);
    expect(current).toBeGreaterThanOrEqual(0);
    expect(old).toBeGreaterThan(current);
    expect(hits[old]).toMatchObject({ slug: null, revisionOf: 'goal-recovery-plan' });
    // An ordinary attachment without a slug is no earlier version: still found, not demoted.
    expect(ids).toContain(loose.id);
    expect(ids.indexOf(loose.id)).toBeLessThan(old);
    expect(hits.find((hit) => hit.id === loose.id)).not.toHaveProperty('revisionOf');

    expect(await search('goal recovery agent', 1)).toMatchObject([{ slug: expect.any(String) }]);
  });

  it('ranks an exact title, and the words of a slug, first', async () => {
    for (const n of [1, 2, 3])
      await add(`note-${n}`, `# Note ${n}\n\nlab report reader, lab report reader ${n}\n`);
    await add('reader-plan', '# Lab report reader\n\nThe steps.\n');
    expect((await search('lab report reader', 2))[0]).toMatchObject({ slug: 'reader-plan' });
    expect((await search('reader plan', 2))[0]).toMatchObject({ slug: 'reader-plan', score: 1 });
  });

  it('never lets an old row without history lead on the same title', async () => {
    // Its document knows nothing of this row, so it looks like any loose attachment.
    const lost = await add(null, '# Agent goal recovery\n\nfirst draft\n');
    await add('goal-plan', '# Agent goal recovery\n\nthe current steps\n');
    const hits = await search('agent goal recovery');
    expect(hits[0]).toMatchObject({ slug: 'goal-plan' });
    expect(hits.map((hit) => hit.id)).toContain(lost.id);
  });

  it('still finds a long archived doc that holds the words, after the current ones', async () => {
    const filler = 'Unrelated sentences about shipping crates. '.repeat(200);
    await add('crate-plan', `# Crates\n\n${filler}walnut ledger\n`);
    const archived = await updateDocBySlug(env.tempDir, { slug: 'crate-plan', status: 'archived' });
    expect(archived.ok, JSON.stringify(archived)).toBe(true);
    expect((await search('walnut ledger')).map((hit) => hit.slug)).toEqual(['crate-plan']);
    await add('ledger-plan', '# Ledger\n\nThe walnut ledger, today.\n');
    expect((await search('walnut ledger')).map((hit) => hit.slug)).toEqual([
      'ledger-plan',
      'crate-plan',
    ]);
  });

  it('gives a title, owner and state, and marks earlier versions and retired docs', async () => {
    const first = await add('queue-plan', '# Queue plan\n\none\n');
    await update('queue-plan', '# The queue\n\ntwo\n');
    await add('old-plan', '# Old plan\n');
    await supersedeDoc(env.tempDir, { oldSlug: 'old-plan', newSlug: 'queue-plan' });
    await add('bare', 'no heading\n');

    const model = createDocsReadModel(env.tempDir);
    for (const docs of [await model.listProjectDocs(), await model.resolveByOwner('T1')]) {
      const bySlug = new Map(docs.map((doc) => [doc.slug ?? doc.id, doc]));
      const now = bySlug.get('queue-plan');
      const before = bySlug.get(first.id);
      const retired = bySlug.get('old-plan');
      const bare = bySlug.get('bare');
      if (!now || !before || !retired || !bare) throw new Error('a seeded doc is not listed');
      expect(await model.titleOf(now)).toBe('The queue');
      expect(await model.titleOf(before)).toBe('Queue plan');
      expect(await model.titleOf(bare)).toBe('bare');
      expect(before.revisionOf).toBe('queue-plan');
      expect(retired.lifecycleStatus).toBe('superseded');
      expect([now, before, retired, bare].map(isOlderDoc)).toEqual([false, true, true, false]);
    }
    const listed = await model.listProjectDocs();
    expect(listed.map((doc) => doc.ownerId)).toEqual(listed.map(() => 'T1'));
  });

  it('guesses an old plan from owner, title and date only, and says it is a guess', async () => {
    const day = new Map<string, string>();
    const seed = async (at: string, ...doc: Parameters<typeof add>) => {
      const { id } = await add(...doc);
      day.set(id, `2026-05-${at}T00:00:00.000Z`);
      return id;
    };
    // Stored without a text type, as old documents are.
    const old = ['plan', 'T1', 'application/octet-stream'] as const;
    const lost = await seed('01', null, '# The north star\n\none\n', ...old);
    await seed('02', 'star-plan', '# The North Star\n\ntwo\n');
    await seed('03', 'star-plan-2', '# The north star\n\nthree\n');
    const independent = [
      await seed('01', null, '# Another plan\n'),
      await seed('01', null, '# The north star\n\nof someone else\n', 'plan', 'T2'),
      await seed('09', null, '# The north star\n\nwritten later\n'),
      await seed('01', null, 'no heading, one\n'),
      await seed('01', null, Buffer.from('# The north star\n\0\xff', 'latin1'), ...old),
      await seed('01', null, '# Handoff\n\none\n', 'note'),
    ];
    await seed('02', 'bare-plan', 'no heading, two\n');
    await seed('02', 'handoff-note', '# Handoff\n\ntwo\n', 'note');

    const model = createDocsReadModel(env.tempDir);
    const listed = (await model.listProjectDocs()).map((doc) => ({
      ...doc,
      createdAt: day.get(doc.id) ?? doc.createdAt,
    }));
    const marked = await model.markLikelyOldPlans(listed);
    expect(marked.map((doc) => doc.id)).toEqual(listed.map((doc) => doc.id));
    expect(marked.filter((doc) => doc.revisionGuessed)).toMatchObject([
      { id: lost, revisionOf: 'star-plan-2' },
    ]);
    for (const id of independent)
      expect(marked.find((doc) => doc.id === id)).not.toHaveProperty('revisionOf');
  });

  it('opens the one doc some words name, says so, and lists several', async () => {
    await add('goal-recovery-plan', '# How agents resume\n');
    await add('goal-budget-plan', '# Budgets\n');
    const model = createDocsReadModel(env.tempDir);

    const bySlug = await model.fetchDecoded('goal recovery');
    expect(bySlug).toMatchObject({ ok: true, doc: { slug: 'goal-recovery-plan' } });
    expect(bySlug.ok && bySlug.note).toContain("to slug 'goal-recovery-plan'");
    expect(await model.fetchDecoded('How agents resume')).toMatchObject({
      ok: true,
      doc: { slug: 'goal-recovery-plan' },
    });

    const several = await model.resolveRef('goal plan');
    if (several.ok) throw new Error('two docs fit these words');
    expect([...several.candidates].sort()).toEqual(['goal-budget-plan', 'goal-recovery-plan']);
    // One doc by its slug and another by its title are two.
    await add('rules', '# Goal recovery rules\n');
    const mixed = await model.resolveRef('goal recovery');
    if (mixed.ok) throw new Error('two docs fit these words');
    expect([...mixed.candidates].sort()).toEqual(['goal-recovery-plan', 'rules']);
    expect((await model.resolveRef('no such words')).ok).toBe(false);
    // A mistyped slug never opens another doc.
    expect((await model.resolveRef('goal-recovery')).ok).toBe(false);
  });

  it('cleo find names the current plan of a task', async () => {
    const at = new Date().toISOString();
    await seedTasks(env.accessor, [
      { id: 'T1', title: 'Rework the queue', status: 'pending', priority: 'high', createdAt: at },
      { id: 'T2', title: 'Queue docs', status: 'pending', priority: 'high', createdAt: at },
    ]);
    await add('old-plan', '# Old plan\n');
    await add('queue-plan', '# Queue plan\n\none\n');
    await update('queue-plan', '# Queue plan\n\ntwo\n');
    await supersedeDoc(env.tempDir, { oldSlug: 'old-plan', newSlug: 'queue-plan' });
    await add('queue-note', '# Queue note\n', 'note', 'T2');

    const plans = (found: Awaited<ReturnType<typeof taskFind>>) => {
      if (!found.success) throw new Error('the search failed');
      return Object.fromEntries(found.data.results.map((row) => [row.id, row.plan]));
    };
    const expected = { T1: 'queue-plan', T2: undefined };
    expect(plans(await taskFind(env.tempDir, 'queue'))).toEqual(expected);
    expect(plans(await taskFind(env.tempDir, 'queue', 20, { verbose: true }))).toEqual(expected);
  });
});
