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
}));

import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import * as blobOps from '../../store/blob-ops.js';
import { getDb, getNativeDb } from '../../store/sqlite.js';
import { docsAttachments } from '../../store/tasks-schema.js';
import { publishDocs } from '../docs-ops.js';
import { updateDocBySlug } from '../docs-update.js';
import { runLegacyDocMigration } from '../legacy-doc-migration.js';
import { renameDocSlug } from '../slug-rename.js';

let env: TestDbEnv;

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

beforeEach(async () => {
  env = await createTestDb();
  vi.mocked(blobOps.blobList).mockResolvedValue([]);
  vi.mocked(blobOps.blobRead).mockResolvedValue(null);
});

afterEach(async () => {
  vi.mocked(blobOps.blobList).mockReset();
  vi.mocked(blobOps.blobRead).mockReset();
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
});
