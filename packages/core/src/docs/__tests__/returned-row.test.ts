/**
 * A doc that returns to an earlier text is read, named, listed and searched as that text (T16705).
 * The store, the update path, the search and the repair are real.
 */

import { rm } from 'node:fs/promises';
import type { BlobAttachment } from '@cleocode/contracts';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { getDb, getNativeDb } from '../../store/sqlite.js';
import { listDocVersions, searchAllProjectDocs } from '../docs-ops.js';
import { createDocsReadModel } from '../docs-read-model.js';
import { updateDocBySlug } from '../docs-update.js';
import { runDocsDoctor } from '../doctor.js';
import { olderRevisions } from '../older-revisions.js';
import { findReturnedDocs, settleReturnedDoc } from '../returned-row.js';
import { resolveDocRef } from '../slug-rename.js';

const SLUG = 'recovery-routing-plan';
const A = '# Recovery routing\n\nUse AZUREPONY for the next recovery action.\n';
const B = '# Recovery routing\n\nUse COPPERROSE for the next recovery action.\n';

let env: TestDbEnv;

const add = (slug: string | null, body: string, owner = 'T1') => {
  const bytes = Buffer.from(body, 'utf-8');
  const blob: Omit<BlobAttachment, 'sha256'> = {
    kind: 'blob',
    storageKey: '',
    mime: 'text/markdown',
    size: bytes.byteLength,
  };
  return createAttachmentStore().put(bytes, blob, 'task', owner, 'test', env.tempDir, {
    ...(slug !== null && { slug }),
    type: 'plan',
  });
};

const update = async (content: string, slug = SLUG) => {
  const res = await updateDocBySlug(env.tempDir, { slug, content });
  expect(res.ok, JSON.stringify(res)).toBe(true);
  return res.ok ? res.result.attachmentId : '';
};

const search = async (query: string) =>
  (await searchAllProjectDocs(query, { projectRoot: env.tempDir, type: 'plan', limit: 5 })).hits;

const history = async () =>
  (await listDocVersions({ ownerId: SLUG, projectRoot: env.tempDir })).versions;

/** Every surface names the row of `current`; the other text is an earlier version of the doc. */
async function expectCurrent(current: string, other: string, otherId: string) {
  const store = createAttachmentStore();
  const fetched = await createDocsReadModel(env.tempDir).fetchDecoded(SLUG);
  if (!fetched.ok) throw new Error('not fetched');
  expect(fetched.content).toBe(current);
  const { id, sha256 } = fetched.doc;
  // The returned id gives the returned text.
  expect((await store.getMetadata(id, env.tempDir))?.sha256).toBe(sha256);
  expect((await store.get(sha256, env.tempDir))?.bytes.toString()).toBe(current);
  expect(id).not.toBe(otherId);
  const named = (await store.listAllInProject(env.tempDir)).filter(({ slug }) => slug === SLUG);
  // One entry for each owner.
  expect([...new Set(named.map(({ metadata }) => metadata.id))]).toEqual([id]);
  expect((await olderRevisions(await getDb(env.tempDir))).get(otherId)).toBe(SLUG);

  const word = (text: string) => /[A-Z]{6,}/.exec(text)?.[0] ?? '';
  const hit = (await search(word(current))).find(({ slug }) => slug === SLUG);
  expect(hit).toMatchObject({ id, snippet: expect.stringContaining(word(current)) });
  // A word only the other text has never leads to the current doc.
  for (const found of await search(word(other)))
    if (found.snippet.includes(word(other)))
      expect(found).toMatchObject({ id: otherId, slug: null, revisionOf: SLUG });
}

beforeEach(async () => {
  env = await createTestDb();
});

afterEach(async () => {
  await env.cleanup();
  await rm(env.tempDir, { recursive: true, force: true });
});

it('names the doc by its current text after A, B, A and after A, B, A, B', async () => {
  const a = (await add(SLUG, A)).id;
  const b = await update(B);
  await expectCurrent(B, A, a);
  expect(await update(A)).toBe(a);
  await expectCurrent(A, B, b);
  expect(await update(B)).toBe(b);
  await expectCurrent(B, A, a);
  const versions = await history();
  expect(new Set(versions.map(({ sha256 }) => sha256)).size).toBe(2);
  expect(versions).toHaveLength(4);
});

it('leaves the row of a text that another doc holds too with that doc', async () => {
  await add(SLUG, A);
  await update(B);
  const other = await add('another-plan', A, 'T2');
  await update(A);
  expect((await resolveDocRef(env.tempDir, 'another-plan'))?.ownRow.id).toBe(other.id);
  expect((await resolveDocRef(env.tempDir, SLUG))?.slug).toBe(SLUG);
  expect(await findReturnedDocs(env.tempDir)).toEqual([]);
});

it('repairs a doc an earlier version left on the wrong row, and loses no version', async () => {
  const a = (await add(SLUG, A)).id;
  const b = await update(B);
  await update(A);
  // As v2026.12.30 left it: the slug and a later owner stand on the row of B.
  const db = getNativeDb(env.tempDir);
  db?.prepare('UPDATE docs_attachments SET slug = NULL WHERE id = ?').run(a);
  db?.prepare("UPDATE docs_attachments SET slug = ?, summary = 'Routing' WHERE id = ?").run(
    SLUG,
    b,
  );
  await createAttachmentStore().ref(b, 'task', 'T9', 'test', env.tempDir);
  const before = await history();

  const found = await findReturnedDocs(env.tempDir);
  expect(found).toEqual([{ slug: SLUG, from: b, to: a }]);
  const plan = await runDocsDoctor(env.tempDir, { only: ['returned-text'] });
  expect(plan.ok && plan.report.repairs).toEqual([
    expect.objectContaining({ slug: SLUG, attachmentId: a, applied: false }),
  ]);

  for (const doc of found) expect(await settleReturnedDoc(env.tempDir, doc)).toBe(true);
  await expectCurrent(A, B, b);
  const refs = await createAttachmentStore().listRefs(a, env.tempDir);
  expect(refs.map(({ ownerId }) => ownerId).sort()).toEqual(['T1', 'T9']);
  expect((await resolveDocRef(env.tempDir, SLUG))?.ownRow.summary).toBe('Routing');
  expect(await history()).toEqual(before);
  expect(await findReturnedDocs(env.tempDir)).toEqual([]);
  // A second run finds the doc changed and writes nothing.
  for (const doc of found) expect(await settleReturnedDoc(env.tempDir, doc)).toBe(false);
});
