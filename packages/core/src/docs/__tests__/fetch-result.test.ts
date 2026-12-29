/**
 * `buildDocsFetchResult` envelope contract — T13352.
 *
 * The fetch/view envelope surfaces decoded UTF-8 `content` for text docs
 * (no base64 round-trip), the REAL `refCount` from the read model, and a
 * storage path resolved against the doc's actual backing store. Binary
 * docs keep `bytesBase64`.
 *
 * Text envelope tests use fabricated records. Binary byte-fidelity tests use
 * the real attachment/blob store in an isolated native test project.
 *
 * @task T13352
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { getNativeDb } from '../../store/sqlite.js';
import { createDocsReadModel, type ResolvedDoc } from '../docs-read-model.js';
import { updateDocBySlug } from '../docs-update.js';
import { buildDocsFetchResult, docsStoragePath, isTextMime } from '../fetch-result.js';
import { runLegacyDocMigration } from '../legacy-doc-migration.js';
import { renameDocSlug, resolveDocRef } from '../slug-rename.js';

const SHA = 'a'.repeat(64);
const ROOT = '/tmp/t13352-project';

function makeDoc(overrides: Partial<ResolvedDoc> = {}): ResolvedDoc {
  return {
    id: 'att-1',
    sha256: SHA,
    kind: 'spec',
    title: 'A spec',
    slug: 'a-spec',
    displayNumber: null,
    ownerId: 'T1',
    ownerType: 'task',
    blobName: 'a-spec.md',
    sizeBytes: 42,
    refCount: 3,
    mimeType: 'text/markdown',
    summary: null,
    lifecycleStatus: 'draft',
    createdAt: '2026-10-10T00:00:00.000Z',
    publishedPath: null,
    publishedAt: null,
    lastPublishedBlobSha: null,
    publicationDrift: 'unpublished',
    source: 'tasks-db',
    ...overrides,
  };
}

/** Seed the canonical registry and blob bytes through the native store. */
async function seedDoc(
  env: TestDbEnv,
  bytes: Buffer,
  mime = 'application/zip',
): Promise<ResolvedDoc> {
  await createAttachmentStore().put(
    bytes,
    { kind: 'blob', storageKey: '', mime, size: bytes.length },
    'task',
    'T15143',
    'binary-byte-fidelity-test',
    env.tempDir,
    { slug: 'binary-document', type: 'research' },
  );
  const resolved = await createDocsReadModel(env.tempDir).resolveRef('binary-document');
  if (!resolved.ok) throw new Error('Expected the native fixture document');
  return resolved.doc;
}

describe('isTextMime (T13352)', () => {
  it('treats text/*, common text application/* types and null as text', () => {
    expect(isTextMime('text/markdown')).toBe(true);
    expect(isTextMime('text/plain; charset=utf-8')).toBe(true);
    expect(isTextMime('application/json')).toBe(true);
    expect(isTextMime('application/yaml')).toBe(true);
    expect(isTextMime(null)).toBe(true);
  });

  it('treats binary types as non-text', () => {
    expect(isTextMime('application/pdf')).toBe(false);
    expect(isTextMime('application/octet-stream')).toBe(false);
    expect(isTextMime('image/png')).toBe(false);
  });
});

describe('docsStoragePath (T13352 / T13362)', () => {
  it('resolves manifest-db docs into the blob store', () => {
    const path = docsStoragePath(makeDoc({ source: 'manifest-db' }), '/p/.cleo');
    expect(path).toBe(`/p/.cleo/blobs/blobs/${SHA}`);
  });

  it('resolves tasks-db docs into the blob store too (legacy tree retired, T13362)', () => {
    const path = docsStoragePath(makeDoc(), '/p/.cleo');
    expect(path).toBe(`/p/.cleo/blobs/blobs/${SHA}`);
  });
});

describe('buildDocsFetchResult (T13352)', () => {
  it('surfaces decoded content (not base64) and the real refCount for a text doc', async () => {
    const result = await buildDocsFetchResult({
      doc: makeDoc(),
      content: '# A spec\n\nBody.\n',
      projectRoot: ROOT,
    });
    expect(result.content).toBe('# A spec\n\nBody.\n');
    expect(result.bytesBase64).toBeUndefined();
    expect(result.inlined).toBe(true);
    expect(result.metadata.refCount).toBe(3);
    expect(result.metadata.mime).toBe('text/markdown');
    expect(result.metadata.type).toBe('spec');
    expect(result.path).toContain(`.cleo/blobs/blobs/${SHA}`);
  });

  it('keeps bytesBase64 (not content) for a binary doc', async () => {
    const env = await createTestDb();
    try {
      const doc = await seedDoc(env, Buffer.from('%PDF-1.7 fake'), 'application/pdf');
      const result = await buildDocsFetchResult({
        doc,
        content: '%PDF-1.7 fake',
        projectRoot: env.tempDir,
      });
      expect(result.content).toBeUndefined();
      expect(result.bytesBase64).toBe(Buffer.from('%PDF-1.7 fake', 'utf-8').toString('base64'));
      expect(result.inlined).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  it('points manifest-db docs at the blob store path', async () => {
    const result = await buildDocsFetchResult({
      doc: makeDoc({ source: 'manifest-db' }),
      content: 'body',
      projectRoot: ROOT,
    });
    expect(result.path).toContain(`.cleo/blobs/blobs/${SHA}`);
  });

  it('inlines nothing above the 1 MB cap', async () => {
    const result = await buildDocsFetchResult({
      doc: makeDoc(),
      content: 'x'.repeat(1024 * 1024 + 1),
      projectRoot: ROOT,
    });
    expect(result.content).toBeUndefined();
    expect(result.bytesBase64).toBeUndefined();
    expect(result.inlined).toBe(false);
  });

  it('echoes linkedDecisions when the caller supplies them, omits them otherwise (T13359)', async () => {
    const withLinks = await buildDocsFetchResult({
      doc: makeDoc({ kind: 'adr', slug: 'adr-901-x' }),
      content: 'body',
      projectRoot: ROOT,
      linkedDecisions: ['D11165', 'D11166'],
    });
    expect(withLinks.linkedDecisions).toEqual(['D11165', 'D11166']);

    const without = await buildDocsFetchResult({
      doc: makeDoc({ kind: 'adr', slug: 'adr-902-y' }),
      content: 'body',
      projectRoot: ROOT,
    });
    expect(without.linkedDecisions).toBeUndefined();

    const empty = await buildDocsFetchResult({
      doc: makeDoc({ kind: 'adr', slug: 'adr-903-z' }),
      content: 'body',
      projectRoot: ROOT,
      linkedDecisions: [],
    });
    expect('linkedDecisions' in empty).toBe(false);
  });
});

describe('binary byte fidelity (T15143)', () => {
  let env: TestDbEnv;
  const bytes = Buffer.from([0x50, 0x4b, 0, 0xff, 0x80, 0xc3, 0x28, 0, 0xfe]);
  const hash = (body: Buffer): string => createHash('sha256').update(body).digest('hex');

  beforeEach(async () => {
    env = await createTestDb();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('binds the edit base to the body resolved before a concurrent save (T14288)', async () => {
    const root = env.tempDir;
    const slug = 'binary-document';
    const content = '# First\n\nA note.\n';
    await seedDoc(env, Buffer.from(content), 'text/markdown');
    const db = getNativeDb(root);
    if (!db) throw new Error('Expected the native fixture store');
    await runLegacyDocMigration({ projectRoot: root, db, cwd: root });
    const model = createDocsReadModel(root);
    const before = await model.fetchDecoded(slug);
    expect(before.ok).toBe(true);
    if (!before.ok) return;
    const first = before.doc.resolvedHeadVersionUid;
    expect(first).toBeTruthy();
    const saved = await updateDocBySlug(root, {
      slug,
      content: content + '\n## Second\n\nUpdated concurrently.\n',
      baseVersionUid: first,
    });
    expect(saved.ok).toBe(true);
    const old = await buildDocsFetchResult({ projectRoot: root, ...before });
    expect(old.metadata).toMatchObject({
      versionUid: first,
      headVersionUid: first,
      parentVersionUid: null,
    });
    const after = await model.fetchDecoded(slug);
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    const current = await buildDocsFetchResult({ projectRoot: root, ...after });
    expect(current.metadata.docUid).toBe(old.metadata.docUid);
    expect(current.metadata.parentVersionUid).toBe(first);
    expect(current.metadata.versionUid).toBeTruthy();
    expect(current.metadata.versionUid).not.toBe(first);

    const mismatched = await buildDocsFetchResult({
      projectRoot: root,
      content,
      doc: { ...before.doc, resolvedHeadVersionUid: current.metadata.versionUid },
    });
    expect(mismatched.metadata.versionUid).toBeUndefined();
    expect(mismatched.metadata.headVersionUid).toBeUndefined();
  });

  it.each([
    'alias',
    'attachment ID',
    'SHA',
  ])('preserves non-UTF8/NUL bytes resolved by %s for the shared fetch/view builder', async (kind) => {
    const original = await seedDoc(env, bytes);
    const db = getNativeDb(env.tempDir);
    if (!db) throw new Error('Expected the native fixture store');
    const migration = await runLegacyDocMigration({
      projectRoot: env.tempDir,
      db,
      cwd: env.tempDir,
    });
    expect(migration.report.status).toBe('completed');
    await renameDocSlug(env.tempDir, {
      oldSlug: 'binary-document',
      newSlug: 'binary-renamed',
      reason: 'exercise a retained alias',
      authorAgentId: 'binary-byte-fidelity-test',
    });
    const ref =
      kind === 'alias' ? 'binary-document' : kind === 'SHA' ? original.sha256 : original.id;
    const model = createDocsReadModel(env.tempDir);
    const resolved = await model.resolveRef(ref);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error('Expected alias/ID/SHA resolution');
    const content = await model.fetchContent(resolved.doc);
    expect(content).not.toBeNull();
    if (content === null) throw new Error('Expected the fixture bytes');
    const result = await buildDocsFetchResult({
      doc: resolved.doc,
      content,
      projectRoot: env.tempDir,
      linkedDecisions: ['D15143'],
    });
    const roundtrip = Buffer.from(result.bytesBase64 ?? '', 'base64');
    expect(roundtrip).toEqual(bytes);
    expect(hash(roundtrip)).toBe(hash(bytes));
    expect(result.metadata).toMatchObject({
      id: original.id,
      sha256: hash(bytes),
      size: bytes.length,
      slug: 'binary-renamed',
      type: 'research',
    });
    const pinned = await resolveDocRef(env.tempDir, 'binary-document');
    expect(pinned?.docUid).toBeTruthy();
    expect(result.metadata.headVersionUid).toBeTruthy();
    expect(result.metadata).toMatchObject({
      docUid: pinned?.docUid,
      versionUid: pinned?.headVersionUid,
      headVersionUid: pinned?.headVersionUid,
      parentVersionUid: null,
    });
    expect(result.lineage?.currentSlug).toBe('binary-renamed');
    expect(result.linkedDecisions).toEqual(['D15143']);
    expect(result.path).toBe(join(env.cleoDir, 'blobs', 'blobs', hash(bytes)));
    expect(result.sizeBytes).toBe(bytes.length);
    expect(result.content).toBeUndefined();
    expect(result.inlined).toBe(true);
  });

  it('uses actual bytes at the inline cap despite a larger lossy UTF8 encoding', async () => {
    const body = Buffer.alloc(1024 * 1024, 0xff);
    const doc = await seedDoc(env, body);
    const content = await createDocsReadModel(env.tempDir).fetchContent(doc);
    if (content === null) throw new Error('Expected the fixture bytes');
    const result = await buildDocsFetchResult({ doc, content, projectRoot: env.tempDir });
    expect(Buffer.from(result.bytesBase64 ?? '', 'base64')).toEqual(body);
    expect(result.sizeBytes).toBe(body.length);
    expect(result.metadata.size).toBe(body.length);
    expect(result.inlined).toBe(true);
  });

  it('omits bytes above the source-byte inline cap without changing the size or hash', async () => {
    const body = Buffer.alloc(1024 * 1024 + 1, 0xff);
    const doc = await seedDoc(env, body);
    const content = await createDocsReadModel(env.tempDir).fetchContent(doc);
    if (content === null) throw new Error('Expected the fixture bytes');
    const result = await buildDocsFetchResult({ doc, content, projectRoot: env.tempDir });
    expect(result.sizeBytes).toBe(body.length);
    expect(result.metadata).toMatchObject({ size: body.length, sha256: hash(body) });
    expect(result.inlined).toBe(false);
    expect(result.bytesBase64).toBeUndefined();
    expect(result.content).toBeUndefined();
  });

  it('preserves ordinary UTF8 text and metadata', async () => {
    const body = Buffer.from('# Café 🐻\n\nText with a NUL: \0\n');
    const doc = await seedDoc(env, body, 'text/markdown');
    const content = await createDocsReadModel(env.tempDir).fetchContent(doc);
    if (content === null) throw new Error('Expected the fixture text');
    const result = await buildDocsFetchResult({ doc, content, projectRoot: env.tempDir });
    expect(result.content).toBe(body.toString('utf8'));
    expect(result.bytesBase64).toBeUndefined();
    expect(result.sizeBytes).toBe(body.length);
    expect(result.metadata).toMatchObject({ sha256: hash(body), size: body.length });
    expect(result.inlined).toBe(true);
  });

  it('rejects unavailable project bytes rather than manufacturing data from decoded text', async () => {
    const doc = await seedDoc(env, bytes);
    const otherRoot = join(env.tempDir, 'other-project');
    mkdirSync(join(otherRoot, '.cleo'), { recursive: true });
    mkdirSync(join(otherRoot, '.git'));
    await expect(
      buildDocsFetchResult({ doc, content: bytes.toString('utf8'), projectRoot: otherRoot }),
    ).rejects.toThrow(/bytes.*unavailable/i);
  });

  it('rejects corrupt canonical bytes instead of returning data with the original metadata hash', async () => {
    const doc = await seedDoc(env, bytes);
    writeFileSync(join(env.cleoDir, 'blobs', 'blobs', doc.sha256), Buffer.from('corrupt'));
    await expect(
      buildDocsFetchResult({ doc, content: bytes.toString('utf8'), projectRoot: env.tempDir }),
    ).rejects.toThrow(/corrupt blob/);
  });
});
