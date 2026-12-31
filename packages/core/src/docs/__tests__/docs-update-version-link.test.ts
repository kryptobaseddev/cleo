/**
 * T13734 — `docs update` keeps the prior version linked to its doc.
 *
 * The first update moved the slug to a new `attachments` row and the
 * conduit projection recorded only the new bytes, so v1 was reachable from
 * nothing and `docs versions --for <slug>` fell back to the owner-wide blob
 * list (sibling docs included). The update now records the pre-update bytes
 * as the root conduit version, so the doc's conduit history holds v1 → v2.
 * (Listing that history per doc in `docs versions` is T13727's routing.)
 *
 * Isolated temp `.cleo/` per test, seeded through `createAttachmentStore`
 * (same pattern as docs-update-docversion.test.ts).
 *
 * @task T13734
 */

import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let tempDir: string;

/** Seed a slugged doc on owner T9999 and return its sha256. */
async function seedSlug(slug: string, content: string): Promise<string> {
  const { createAttachmentStore } = await import('../../store/attachment-store.js');
  await createAttachmentStore().put(
    Buffer.from(content, 'utf-8'),
    { kind: 'blob', storageKey: '', mime: 'text/markdown', size: content.length },
    'task',
    'T9999',
    'docs-update-version-link-test',
    undefined,
    { slug, type: 'note' },
  );
  return createHash('sha256').update(content, 'utf-8').digest('hex');
}

const sha = (body: string | Buffer): string => createHash('sha256').update(body).digest('hex');

/** Update a doc from inline text or, for bytes, from a file; return the result. */
async function update(slug: string, body: string | Buffer) {
  const { updateDocBySlug } = await import('../docs-update.js');
  const file = join(tempDir, 'body.bin');
  if (typeof body !== 'string') await writeFile(file, body);
  const res = await updateDocBySlug(
    tempDir,
    typeof body === 'string' ? { slug, content: body } : { slug, file },
  );
  if (!res.ok) throw new Error(res.error.message);
  return res.result;
}

/** The doc's content hashes, oldest first; each version names the one before it, the last is the head. */
async function historyOf(slug: string): Promise<string[]> {
  const { getConduitDocHead, listConduitAttachmentVersions, resolveConduitDocUid } = await import(
    '../../store/conduit-doc-history.js'
  );
  const docUid = (await resolveConduitDocUid(tempDir, slug)) ?? '';
  const versions = (await listConduitAttachmentVersions(tempDir, docUid)).reverse();
  expect(versions.map((v) => v.parentVersionUid)).toEqual([
    null,
    ...versions.slice(0, -1).map((v) => v.uid),
  ]);
  expect((await getConduitDocHead(tempDir, docUid))?.headVersionUid).toBe(versions.at(-1)?.uid);
  return versions.map((v) => v.contentHash);
}

/** The content hash a reader of the slug gets; its bytes must be readable. */
async function currentHash(slug: string): Promise<string> {
  const { createAttachmentStore } = await import('../../store/attachment-store.js');
  const store = createAttachmentStore();
  const hash = (await store.findBySlug(slug, tempDir))?.metadata.sha256 ?? '';
  expect(sha((await store.get(hash, tempDir))?.bytes ?? '')).toBe(hash);
  return hash;
}

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'cleo-docs-version-link-'));
  process.env['CLEO_DIR'] = join(tempDir, '.cleo');
  const { closeDb } = await import('../../store/sqlite.js');
  closeDb();
});

afterEach(async () => {
  const { closeDb } = await import('../../store/sqlite.js');
  closeDb();
  delete process.env['CLEO_DIR'];
  await rm(tempDir, { recursive: true, force: true });
});

describe('docs update links the prior version to its doc (T13734)', () => {
  it('add then update yields v1 and v2 in the doc history', async () => {
    const { updateDocBySlug } = await import('../docs-update.js');
    const { listConduitAttachmentVersions, resolveConduitDocUid } = await import(
      '../../store/conduit-doc-history.js'
    );

    const v1Sha = await seedSlug('t13734-doc', '# Doc\n\nv1 body.\n');

    const res = await updateDocBySlug(tempDir, {
      slug: 't13734-doc',
      content: '# Doc\n\nv2 body.\n',
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);

    const docUid = await resolveConduitDocUid(tempDir, 't13734-doc');
    expect(docUid).not.toBeNull();
    const history = await listConduitAttachmentVersions(tempDir, docUid ?? '');
    expect(history).toHaveLength(2);
    const [head, root] = history;
    expect(root?.contentHash).toBe(v1Sha);
    expect(root?.parentVersionUid).toBeNull();
    expect(head?.parentVersionUid).toBe(root?.uid);
  });

  it('a second update extends the same history instead of re-rooting it', async () => {
    const { updateDocBySlug } = await import('../docs-update.js');
    const { listConduitAttachmentVersions, resolveConduitDocUid } = await import(
      '../../store/conduit-doc-history.js'
    );

    const v1Sha = await seedSlug('t13734-three', '# Doc\n\nv1.\n');
    expect(
      (await updateDocBySlug(tempDir, { slug: 't13734-three', content: '# Doc\n\nv2.\n' })).ok,
    ).toBe(true);
    expect(
      (await updateDocBySlug(tempDir, { slug: 't13734-three', content: '# Doc\n\nv3.\n' })).ok,
    ).toBe(true);

    const docUid = await resolveConduitDocUid(tempDir, 't13734-three');
    const history = await listConduitAttachmentVersions(tempDir, docUid ?? '');
    expect(history.map((v) => v.versionNumber)).toEqual([3, 2, 1]);
    expect(history.at(-1)?.contentHash).toBe(v1Sha);
    expect(history[0]?.parentVersionUid).toBe(history[1]?.uid);
    expect(history[1]?.parentVersionUid).toBe(history[2]?.uid);
  });
});

describe('docs update compares with the current version (T16109)', () => {
  const start = '# Doc\n\nstart\n';
  const one = '# Doc\n\none\n';
  const two = '# Doc\n\ntwo\n';
  const bytes = Buffer.from([0, 255, 1]);

  it.each([
    { kind: 'text', first: one, second: two },
    // Text that comes back after bytes leaves the bytes on the doc's row.
    { kind: 'binary after text', first: one, second: bytes },
    { kind: 'binary', first: Buffer.from([0, 255, 0]), second: bytes },
  ])('$kind: v1, v2, v1 and v2 again leaves v2 current', async ({ first, second }) => {
    await seedSlug('doc', start);
    for (const body of [first, second, first, second]) {
      expect((await update('doc', body)).changed).toBe(true);
      expect(await currentHash('doc')).toBe(sha(body));
    }
    expect(await historyOf('doc')).toEqual([start, first, second, first, second].map(sha));
  });

  it.each([
    { kind: 'text', first: one, second: two },
    { kind: 'binary', first: Buffer.from([0, 255, 0]), second: bytes },
  ])('$kind: the current bytes again write no version', async ({ first, second }) => {
    await seedSlug('doc', start);
    for (const body of [first, second, first]) await update('doc', body);

    const again = await update('doc', first);
    expect(again).toMatchObject({ changed: false, sha256: sha(first), previousSha256: sha(first) });
    expect(again.summary).toContain('left untouched');
    expect(await historyOf('doc')).toEqual([start, first, second, first].map(sha));
  });
});

describe('a binary document keeps its versions (T16106)', () => {
  const body = (n: number): Buffer => Buffer.from([0, 255, n]);
  const hashes = (...ns: number[]): string[] => ns.map((n) => sha(body(n)));

  /** Store a binary doc without the version history that docs add records. */
  async function put(slug: string, bytes: Buffer): Promise<void> {
    const { createAttachmentStore } = await import('../../store/attachment-store.js');
    await createAttachmentStore().put(
      bytes,
      { kind: 'blob', storageKey: '', mime: 'application/octet-stream', size: bytes.length },
      'task',
      'T9999',
      'fixture',
      tempDir,
      { slug, type: 'note' },
    );
  }

  it('add and two updates record three versions, each still readable', async () => {
    const { createAttachmentStore } = await import('../../store/attachment-store.js');
    const { recordNewDocIdentity } = await import('../docs-update.js');
    await put('data', body(1));
    await recordNewDocIdentity(tempDir, { slug: 'data', authorAgentId: 'a', bytes: body(1) });
    await update('data', body(2));
    await update('data', body(3));

    expect(await historyOf('data')).toEqual(hashes(1, 2, 3));
    for (const n of [1, 2, 3])
      expect((await createAttachmentStore().get(sha(body(n)), tempDir))?.bytes).toEqual(body(n));
  });

  it('a doc stored without versions gets them from its next update', async () => {
    await put('data', body(1));
    await update('data', body(2));
    expect(await historyOf('data')).toEqual(hashes(1, 2));
  });

  it('a doc updated while no version was recorded resumes its history', async () => {
    const { recordNewDocIdentity } = await import('../docs-update.js');
    const { getNativeDb } = await import('../../store/sqlite.js');
    await put('data', body(1));
    await recordNewDocIdentity(tempDir, { slug: 'data', authorAgentId: 'a', bytes: body(1) });
    // What an earlier release left: the slug on the row of the new bytes, the history at the old.
    await put('other', body(2));
    const db = getNativeDb(tempDir);
    db?.exec('UPDATE docs_attachments SET slug = NULL');
    db?.prepare("UPDATE docs_attachments SET slug = 'data' WHERE sha256 = ?").run(sha(body(2)));
    expect(await currentHash('data')).toBe(sha(body(2)));

    await update('data', body(3));
    await update('data', body(4));
    expect(await historyOf('data')).toEqual(hashes(1, 2, 3, 4));
  });
});
