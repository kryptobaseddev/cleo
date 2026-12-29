/**
 * `cleo docs publish <slug>` resolves the slug through the doc's identity to
 * its head (T14288 AC1), never through the owner's manifest entry that merely
 * carries the slug as its name: the manifest keeps the last write per
 * (owner, name), so that entry can hold an older version's bytes.
 *
 * @task T14288
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../store/blob-ops.js', async () => ({
  ...(await vi.importActual<typeof import('../../store/blob-ops.js')>('../../store/blob-ops.js')),
  blobList: vi.fn(),
  blobRead: vi.fn(),
  blobReadBySha: vi.fn(),
}));

import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import * as attachmentStore from '../../store/attachment-store.js';
import * as blobOps from '../../store/blob-ops.js';
import { getDb, getNativeDb } from '../../store/sqlite.js';
import { docsAttachments } from '../../store/tasks-schema.js';
import { publishDocs } from '../docs-ops.js';
import { updateDocBySlug } from '../docs-update.js';
import { runLegacyDocMigration } from '../legacy-doc-migration.js';
import * as resolver from '../slug-rename.js';
import { renameDocSlug } from '../slug-rename.js';

let env: TestDbEnv;

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

const realBlobOps =
  await vi.importActual<typeof import('../../store/blob-ops.js')>('../../store/blob-ops.js');

beforeEach(async () => {
  env = await createTestDb();
  vi.mocked(blobOps.blobList).mockResolvedValue([]);
  vi.mocked(blobOps.blobRead).mockResolvedValue(null);
  vi.mocked(blobOps.blobReadBySha).mockImplementation(realBlobOps.blobReadBySha);
});

afterEach(async () => {
  vi.mocked(blobOps.blobList).mockReset();
  vi.mocked(blobOps.blobRead).mockReset();
  vi.mocked(blobOps.blobReadBySha).mockReset();
  await env.cleanup();
});

describe('publish resolves a slug through the doc identity (T14288 AC1)', () => {
  it('publishes the head, not the owner blob named after the slug, also through an alias', async () => {
    const v1 = Buffer.from('# Pub\n\nthe first text.\n');
    const v1Hash = sha(v1);
    const blobPath = join(env.cleoDir, 'blobs', 'blobs', v1Hash);
    mkdirSync(dirname(blobPath), { recursive: true });
    writeFileSync(blobPath, v1);
    const db = await getDb(env.tempDir);
    await db
      .insert(docsAttachments)
      .values({
        id: 'att-pub',
        sha256: v1Hash,
        attachmentJson: JSON.stringify({ kind: 'blob', mime: 'text/markdown', sha256: v1Hash }),
        slug: 'pub-doc',
        createdAt: '2026-09-01T00:00:00.000Z',
      })
      .run();
    const native = getNativeDb(env.tempDir);
    if (!native) throw new Error('expected a native handle');
    await runLegacyDocMigration({ projectRoot: env.tempDir, db: native, cwd: env.tempDir });

    const v2 = '# Pub\n\nthe head text.\n';
    const v2Hash = sha(Buffer.from(v2));
    expect((await updateDocBySlug(env.tempDir, { slug: 'pub-doc', content: v2 })).ok).toBe(true);
    await renameDocSlug(env.tempDir, {
      oldSlug: 'pub-doc',
      newSlug: 'pub-doc-renamed',
      authorAgentId: 'tester',
      reason: 'test',
    });

    // The owner's manifest: an entry named after the old slug still holds v1
    // (the newest upload), and the head's bytes sit under another name.
    vi.mocked(blobOps.blobList).mockResolvedValue([
      {
        name: 'pub-doc',
        sha256: v1Hash,
        sizeBytes: v1.length,
        mimeType: 'text/markdown',
        uploadedAt: 2000,
      },
      {
        name: 'pub-doc.md',
        sha256: v2Hash,
        sizeBytes: v2.length,
        mimeType: 'text/markdown',
        uploadedAt: 1000,
      },
    ]);
    vi.mocked(blobOps.blobRead).mockImplementation(async (_owner, name) =>
      name === 'pub-doc' ? new Uint8Array(v1) : new Uint8Array(Buffer.from(v2)),
    );

    const publishOldName = () =>
      publishDocs({
        ownerId: 'T1',
        attachmentId: 'pub-doc',
        toPath: 'out.md',
        projectRoot: env.tempDir,
        dryRun: true,
      });
    const lookup = vi
      .spyOn(resolver, 'resolveDocRef')
      .mockRejectedValueOnce(new Error('failed lookup'));
    try {
      await expect(publishOldName()).rejects.toThrow('failed lookup');
    } finally {
      lookup.mockRestore();
    }
    const store = attachmentStore.createAttachmentStore();
    const factory = vi.spyOn(attachmentStore, 'createAttachmentStore').mockReturnValue(store);
    try {
      vi.spyOn(store, 'getMetadata')
        .mockRejectedValueOnce(new Error('failed metadata'))
        .mockResolvedValueOnce(null);
      await expect(publishOldName()).rejects.toThrow('failed metadata');
      await expect(publishOldName()).rejects.toThrow('resolved document row is missing');
    } finally {
      factory.mockRestore();
    }
    expect(blobOps.blobRead).not.toHaveBeenCalled();
    for (const slug of ['pub-doc', 'pub-doc-renamed']) {
      const out = await publishDocs({
        ownerId: 'T1',
        attachmentId: slug,
        toPath: join(env.tempDir, `${slug}.md`),
        projectRoot: env.tempDir,
      });
      expect(out.sha256).toBe(v2Hash);
      expect(readFileSync(out.publishedPath, 'utf-8')).toBe(v2);
    }
  });

  it('refuses with E_DOC_BYTES_MISSING when the head bytes are not local, never reading a blob by name', async () => {
    const body = Buffer.from('# Gone\n\nthe head text.\n');
    const hash = sha(body);
    const blobPath = join(env.cleoDir, 'blobs', 'blobs', hash);
    mkdirSync(dirname(blobPath), { recursive: true });
    writeFileSync(blobPath, body);
    await (await getDb(env.tempDir))
      .insert(docsAttachments)
      .values({
        id: 'att-gone',
        sha256: hash,
        attachmentJson: JSON.stringify({ kind: 'blob', mime: 'text/markdown', sha256: hash }),
        slug: 'gone-doc',
        createdAt: '2026-09-01T00:00:00.000Z',
      })
      .run();
    const native = getNativeDb(env.tempDir);
    if (!native) throw new Error('expected a native handle');
    await runLegacyDocMigration({ projectRoot: env.tempDir, db: native, cwd: env.tempDir });

    // The manifest still names the head by content, under a name that now
    // holds other bytes; the content address has nothing on this device.
    vi.mocked(blobOps.blobList).mockResolvedValue([
      {
        name: 'gone-doc',
        sha256: hash,
        sizeBytes: body.length,
        mimeType: 'text/markdown',
        uploadedAt: 1,
      },
    ]);
    vi.mocked(blobOps.blobRead).mockResolvedValue(new Uint8Array(Buffer.from('# stale\n')));
    vi.mocked(blobOps.blobReadBySha).mockResolvedValue(null);

    await expect(
      publishDocs({
        ownerId: 'T1',
        attachmentId: 'gone-doc',
        toPath: join(env.tempDir, 'gone-doc.md'),
        projectRoot: env.tempDir,
      }),
    ).rejects.toMatchObject({ codeName: 'E_DOC_BYTES_MISSING' });
    expect(blobOps.blobRead).not.toHaveBeenCalled();
  });
});
