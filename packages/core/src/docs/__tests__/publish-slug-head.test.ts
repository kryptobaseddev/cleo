/**
 * `cleo docs publish <slug>` resolves the slug through the doc's identity to
 * its head (T14288 AC1), never through the owner's manifest entry that merely
 * carries the slug as its name: the manifest keeps the last write per
 * (owner, name), so that entry can hold an older version's bytes.
 *
 * @task T14288
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../store/blob-ops.js', async () => ({
  ...(await vi.importActual<typeof import('../../store/blob-ops.js')>('../../store/blob-ops.js')),
  blobList: vi.fn(),
  blobRead: vi.fn(),
  blobReadBySha: vi.fn(),
}));

import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import * as blobOps from '../../store/blob-ops.js';
import { getDb, getNativeDb } from '../../store/sqlite.js';
import { docsAttachments } from '../../store/tasks-schema.js';
import {
  listPublications,
  publishDocs,
  recordPublication,
  statusDocs,
  syncFromGit,
} from '../docs-ops.js';
import { updateDocBySlug } from '../docs-update.js';
import { runLegacyDocMigration } from '../legacy-doc-migration.js';
import { renameDocSlug, resolveDocRef } from '../slug-rename.js';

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
  it('pins a generated export to the owned head and detects edited bytes or provenance', async () => {
    const projectRoot = env.tempDir;
    const ownerId = 'T123';
    const slug = 'export-test';
    const body = Buffer.from('---\ntitle: A source\n---\n# Example\r\n\n☀');
    const store = createAttachmentStore();
    const attachment = await store.put(
      body,
      { kind: 'blob', storageKey: '', mime: 'text/markdown', size: body.length },
      'task',
      ownerId,
      'test',
      projectRoot,
      { slug, type: 'note' },
    );
    const ref = await resolveDocRef(projectRoot, slug);
    const options = { projectRoot, ownerId, slugOrId: slug, toPath: 'generated/document.md' };
    const dry = await publishDocs({ ...options, dryRun: true });
    expect(existsSync(dirname(dry.publishedPath))).toBe(false);
    await expect(publishDocs({ ...options, ownerId: 'T999' })).rejects.toThrow();
    await expect(publishDocs({ ...options, slugOrId: 'missing-doc' })).rejects.toThrow();
    await expect(publishDocs({ ...options, attachmentId: attachment.id })).rejects.toThrow();
    expect(existsSync(dry.publishedPath)).toBe(false);
    const output = await publishDocs(options);
    const record = {
      projectRoot,
      ownerId,
      blobName: output.blobName,
      publishedPath: output.relativePath,
      lastBlobSha: output.blobSha256,
    };
    await recordPublication(record);
    const firstLedger = await listPublications({ projectRoot });
    expect(firstLedger).toHaveLength(1);
    const bytes = readFileSync(output.publishedPath);
    const prefix = Buffer.from(
      `---\ngenerated-from: ${slug}@${ref?.headVersionUid}\ndocument-uid: ${ref?.docUid}\nsha256: ${sha(body)}\ndo-not-edit: true\n---\n`,
    );
    expect(bytes).toEqual(Buffer.concat([prefix, body]));
    expect(sha(bytes)).toBe(dry.sha256);
    expect(output.blobSha256).toBe(sha(body));
    expect((await statusDocs({ projectRoot })).allInSync).toBe(true);
    const inode = statSync(output.publishedPath).ino;
    expect((await publishDocs(options)).unchanged).toBe(true);
    await recordPublication(record);
    expect(await listPublications({ projectRoot })).toEqual(firstLedger);
    expect(statSync(output.publishedPath).ino).toBe(inode);
    for (const edit of [
      Buffer.concat([bytes, Buffer.from('!')]),
      body,
      Buffer.from(bytes.toString().replace(slug, 'another')),
    ]) {
      writeFileSync(output.publishedPath, edit);
      expect((await statusDocs({ projectRoot })).items[0]?.drift).toBe('modified');
      await expect(
        syncFromGit({ projectRoot, ownerId, fromPath: output.publishedPath }),
      ).rejects.toThrow('read-only');
    }
    expect((await updateDocBySlug(projectRoot, { slug, content: '# Later\n' })).ok).toBe(true);
    const next = await publishDocs(options);
    expect(next.blobName).toBe(output.blobName);
    expect(next.blobSha256).toBe(sha(Buffer.from('# Later\n')));
    await recordPublication({ ...record, lastBlobSha: next.blobSha256 });
    expect(await listPublications({ projectRoot })).toHaveLength(1);
    expect((await statusDocs({ projectRoot })).allInSync).toBe(true);
  });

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
