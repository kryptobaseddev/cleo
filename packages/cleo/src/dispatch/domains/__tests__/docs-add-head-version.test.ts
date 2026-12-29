/**
 * `docs add` records the doc's identity, first version and head (T14329).
 *
 * Before T14329 a doc had no conduit identity until its first update, so
 * `docs fetch` carried no `metadata.headVersionUid` and the expected-base
 * fence (`docs update --base-version-uid`) was unavailable. Every add branch
 * with a slug (inline content, a text file, a binary file, a URL) now returns
 * `headVersionUid`, fetch shows the same uid, and an update declaring it as
 * its base lands.
 *
 * @task T14329
 */

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  DocsAddResult,
  DocsFetchResult,
  DocsListResult,
} from '@cleocode/contracts/operations/docs';
import { recordNewDocIdentity } from '@cleocode/core/docs/docs-update';
import { getDocsWikilinks, rebuildDocsWikilinks } from '@cleocode/core/docs/wikilinks';
import { backfillAdrIndex } from '@cleocode/core/migration/manual/T10165-backfill-adr-index';
import { createAttachmentStore } from '@cleocode/core/store/attachment-store';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { MAX_DOC_TEXT_BYTES, MAX_DOC_UPLOAD_BYTES } from '@cleocode/core/store/blob-keep';
import { resolveConduitDocUid } from '@cleocode/core/store/conduit-doc-history';
import { yieldedDocSlug } from '@cleocode/core/store/row-identity';
import { closeAllDatabases, getNativeDb } from '@cleocode/core/store/sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DispatchResponse } from '../../types.js';
import { DocsHandler } from '../docs.js';

let tempDir: string;

/** Add through the dispatch handler and return the result envelope's data. */
async function add(params: Record<string, unknown>): Promise<DocsAddResult> {
  const response = await new DocsHandler().mutate('add', {
    ownerId: 'T14329',
    attachedBy: 'head-test',
    ...params,
  });
  expect(response.error).toBeUndefined();
  expect(response.success).toBe(true);
  return response.data as DocsAddResult;
}

/** The fetched doc's head version uid. */
async function fetchedHead(slug: string): Promise<string | undefined> {
  const response = await new DocsHandler().query('fetch', { attachmentRef: slug });
  expect(response.success).toBe(true);
  return (response.data as DocsFetchResult).metadata.headVersionUid;
}

describe('docs.add records a head version for every doc it adds (T14329)', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-docs-add-head-'));
    vi.stubEnv('CLEO_ROOT', tempDir);
    vi.stubEnv('CLEO_DIR', join(tempDir, '.cleo'));
    vi.stubEnv('CLEO_BRAIN_BYPASS_WRITER_THREAD', '1');
    await mkdir(join(tempDir, '.cleo'));
    await writeFile(
      join(tempDir, '.cleo/project-info.json'),
      JSON.stringify({ projectId: 'head-test', projectRoot: tempDir }),
    );
  });

  afterEach(async () => {
    await awaitBackgroundOps();
    const { shutdownBrainWriter, _resetBrainWriterForTests } = await import(
      '@cleocode/core/memory/brain-writer-thread'
    );
    await shutdownBrainWriter();
    _resetBrainWriterForTests();
    await closeAllDatabases();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('inline content: add returns the head, fetch shows it, and an update on that base lands', async () => {
    const body = '# Research note\n\nFirst findings.\n';
    const added = await add({ content: body, slug: 'inline-research-note' });
    expect(added.headVersionUid).toMatch(/^[0-9a-f-]{36}$/);
    expect(await fetchedHead('inline-research-note')).toBe(added.headVersionUid);

    const updated = await new DocsHandler().mutate('update', {
      slug: 'inline-research-note',
      content: `${body}\n## More\n\nSecond pass.\n`,
      baseVersionUid: added.headVersionUid,
    });
    expect(updated.error).toBeUndefined();
    expect(updated.success).toBe(true);
    const nextHead = await fetchedHead('inline-research-note');
    expect(nextHead).toBeDefined();
    expect(nextHead).not.toBe(added.headVersionUid);
  });

  it('a text file, a binary file and a URL each get a head', async () => {
    const textPath = join(tempDir, 'spec.md');
    await writeFile(textPath, '# Spec\n\nBody.\n');
    const binaryPath = join(tempDir, 'diagram.png');
    await writeFile(binaryPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xff, 0x00]));

    const text = await add({ file: textPath, slug: 'text-file-spec' });
    const binary = await add({ file: binaryPath, slug: 'binary-file-diagram' });
    const url = await add({ url: 'https://example.com/t14329', slug: 'external-reference' });

    for (const [slug, result] of [
      ['text-file-spec', text],
      ['binary-file-diagram', binary],
      ['external-reference', url],
    ] as const) {
      expect(result.headVersionUid, slug).toBeDefined();
      expect(await fetchedHead(slug), slug).toBe(result.headVersionUid);
    }
  });

  it('rejects an oversized file before reserving its slug or allocating the declared size', async () => {
    const file = join(tempDir, 'large.bin');
    const slug = 'oversize-probe';
    await writeFile(file, '');
    await truncate(file, MAX_DOC_UPLOAD_BYTES + 1);
    const response = await new DocsHandler().mutate('add', {
      ownerId: 'T14329',
      slug,
      type: 'note',
      file,
    });
    expect(response.error?.code).toBe('E_DOC_TOO_LARGE');
    expect(response.error?.message).toContain(String(MAX_DOC_UPLOAD_BYTES));
    expect(response.error?.fix).toBeTruthy();
    expect((await add({ slug, content: '# Smaller' })).headVersionUid).toBeTruthy();
  });

  it('round-trips a typed 110 MB binary under a misleading text extension', {
    timeout: 120_000,
  }, async () => {
    const file = join(tempDir, 'archive.md');
    const slug = 'binary-archive';
    const prefix = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00]);
    const size = 110_880_491;
    await writeFile(file, prefix);
    await truncate(file, size);
    const digest = async (path: string) => {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      return hash.digest('hex');
    };
    const expected = await digest(file);
    const stored = await add({ file, slug, type: 'note' });
    expect(stored.headVersionUid).toBeTruthy();
    expect(stored.sha256).toBe(expected);
    const result = await new DocsHandler().query('fetch', { attachmentRef: slug });
    expect(result.success).toBe(true);
    const fetched = result.data as DocsFetchResult;
    expect(fetched.metadata.headVersionUid).toBe(stored.headVersionUid);
    expect(fetched.inlined).toBe(false);
    expect(fetched.sizeBytes).toBe(size);
    if (!fetched.path) throw new Error('no stored bytes');
    expect(await digest(fetched.path)).toBe(expected);
  });

  it('gives an HTML page with a large embedded image a whole-file head and detects an exact duplicate', async () => {
    const file = join(tempDir, 'page.html');
    const slug = 'sample-gallery';
    const text = '<img src="data:image/png;base64,' + 'YWJj'.repeat(MAX_DOC_TEXT_BYTES / 4) + '">';
    await writeFile(file, text);
    const stored = await add({ slug, file, type: 'note' });
    expect(stored.sha256).toBe(createHash('sha256').update(text).digest('hex'));
    expect(stored.headVersionUid).toBeTruthy();
    expect(await fetchedHead(slug)).toBe(stored.headVersionUid);
    const duplicate = await new DocsHandler().mutate('add', {
      ownerId: 'T14329',
      slug: 'another-gallery',
      type: 'note',
      file,
    });
    expect(duplicate.error?.code).toBe('E_DOC_DUPLICATE');
  });

  it('a slug-less attachment carries no head (it is not addressable as a doc)', async () => {
    const added = await add({ content: '# Untitled scratch\n\nno slug\n' });
    expect(added.headVersionUid).toBeUndefined();
  });

  it.each([
    'add-content',
    'add-file',
    'update',
  ] as const)('unsafe %s reuse returns the lineage code and fix in its dispatch envelope (T14584)', async (writer) => {
    const first = '# Guide\n\nv1\n';
    const handler = new DocsHandler();
    await add({ slug: 'old-guide', content: '# Old guide\n' });
    await add({ slug: 'guide', content: first });
    const version = await createAttachmentStore().findBySlug('guide', tempDir);
    expect(
      (await handler.mutate('update', { slug: 'guide', content: '# Guide\n\nv2\n' })).success,
    ).toBe(true);
    await add({ slug: 'other', content: first });
    expect((await handler.mutate('update', { slug: 'other', content: '# Other\n' })).success).toBe(
      true,
    );
    expect(
      (await handler.mutate('supersede', { oldSlug: 'old-guide', newSlug: 'guide' })).success,
    ).toBe(true);
    const native = getNativeDb(tempDir);
    if (!native || !version) throw new Error('expected the retired version');
    native
      .prepare("UPDATE docs_attachments SET superseded_by = ? WHERE slug = 'old-guide'")
      .run(version.metadata.id);

    let response: DispatchResponse;
    if (writer === 'update') {
      await add({ slug: 'target', content: '# Target\n' });
      response = await handler.mutate('update', { slug: 'target', content: first });
    } else if (writer === 'add-file') {
      const file = join(tempDir, 'reuse.md');
      await writeFile(file, first);
      response = await handler.mutate('add', { ownerId: 'T14329', slug: 'target', file });
    } else {
      response = await handler.mutate('add', { ownerId: 'T14329', slug: 'target', content: first });
    }

    expect(response).toMatchObject({
      success: false,
      error: {
        code: 'E_DOC_LINEAGE_AMBIGUOUS',
        fix: "Use different content bytes for 'target'; incoming supersession requires a distinct, uniquely identified live row for the original document.",
      },
    });
  });

  it.each([
    false,
    true,
  ])('migrate never adopts or lists a yielded version; already adopted=%s (T14584)', async (adopted) => {
    const first = '# Guide\n\nv1\n';
    const handler = new DocsHandler();
    await add({ slug: 'guide', content: first });
    const version = await createAttachmentStore().findBySlug('guide', tempDir);
    expect(
      (await handler.mutate('update', { slug: 'guide', content: '# Guide\n\nv2\n' })).success,
    ).toBe(true);
    const native = getNativeDb(tempDir);
    if (!native || !version) throw new Error('expected the retired version');
    const uid = native
      .prepare('SELECT uid FROM docs_attachments WHERE id = ?')
      .get(version.metadata.id)?.uid;
    if (typeof uid !== 'string') throw new Error('expected a version uid');
    const yielded = yieldedDocSlug('guide', uid);
    native
      .prepare('UPDATE docs_attachments SET slug = ?, related_tasks = ? WHERE id = ?')
      .run(yielded, '["T14329"]', version.metadata.id);
    if (adopted) {
      await recordNewDocIdentity(tempDir, {
        slug: yielded,
        authorAgentId: 'old-migration',
        bytes: Buffer.from(first),
      });
    }

    const migration = await handler.mutate('migrate', {});
    expect(migration).toMatchObject({ success: true, data: { status: 'completed', captured: 0 } });
    if (!adopted) expect(await resolveConduitDocUid(tempDir, yielded)).toBeNull();
    const listed = await handler.query('list', { project: true });
    expect(listed.success).toBe(true);
    expect((listed.data as DocsListResult).attachments.map((doc) => doc.slug)).not.toContain(
      yielded,
    );
    await rebuildDocsWikilinks({ projectRoot: tempDir });
    expect(await getDocsWikilinks(yielded, { projectRoot: tempDir })).toEqual([]);
  });

  it('update reclaims its own shared history with stale incoming pointers through the dispatch envelope (T14584)', async () => {
    const first = '# Guide\n\nv1\n';
    const handler = new DocsHandler();
    await add({ slug: 'old-guide', content: '# Old guide\n' });
    await add({ slug: 'guide', content: first });
    const version = await createAttachmentStore().findBySlug('guide', tempDir);
    expect(
      (await handler.mutate('update', { slug: 'guide', content: '# Guide\n\nv2\n' })).success,
    ).toBe(true);
    await add({ slug: 'other', content: first });
    expect((await handler.mutate('update', { slug: 'other', content: '# Other\n' })).success).toBe(
      true,
    );
    expect(
      (await handler.mutate('supersede', { oldSlug: 'old-guide', newSlug: 'guide' })).success,
    ).toBe(true);
    const native = getNativeDb(tempDir);
    if (!native || !version) throw new Error('expected the retired version');
    native
      .prepare("UPDATE docs_attachments SET superseded_by = ? WHERE slug = 'old-guide'")
      .run(version.metadata.id);

    expect(await handler.mutate('update', { slug: 'guide', content: first })).toMatchObject({
      success: true,
      data: { changed: true },
    });
    expect(
      native.prepare('SELECT slug FROM docs_attachments WHERE id = ?').get(version.metadata.id),
    ).toMatchObject({ slug: null });
    const fetched = await handler.query('fetch', { attachmentRef: 'old-guide' });
    expect(fetched).toMatchObject({
      success: true,
      data: { lineage: { supersededBy: 'guide', currentSlug: 'guide' } },
    });
  });

  it('ADR backfill reuse keeps the original successor in the fetch envelope (T14584)', async () => {
    const first = '# Guide\n\nv1\n';
    const handler = new DocsHandler();
    const legacy = Buffer.from('# Old guide\n');
    await createAttachmentStore().put(
      legacy,
      {
        kind: 'blob',
        storageKey: 'fixture',
        mime: 'text/markdown',
        size: legacy.length,
      },
      'task',
      'T14329',
      'head-test',
      tempDir,
      { slug: 'old-guide', type: 'guide' },
    );
    await add({ slug: 'guide', content: first });
    const version = await createAttachmentStore().findBySlug('guide', tempDir);
    expect(
      (await handler.mutate('update', { slug: 'guide', content: '# Guide\n\nv2\n' })).success,
    ).toBe(true);
    expect(
      (await handler.mutate('supersede', { oldSlug: 'old-guide', newSlug: 'guide' })).success,
    ).toBe(true);
    const native = getNativeDb(tempDir);
    if (!native || !version) throw new Error('expected the retired version');
    native
      .prepare("UPDATE docs_attachments SET superseded_by = ? WHERE slug = 'old-guide'")
      .run(version.metadata.id);
    await mkdir(join(tempDir, '.cleo', 'adrs'));
    await writeFile(join(tempDir, '.cleo', 'adrs', 'adr-101.md'), first);
    await writeFile(
      join(tempDir, '.cleo', 'adrs', 'adr-index.jsonl'),
      JSON.stringify({ id: 'ADR-101', file: '.cleo/adrs/adr-101.md', title: 'Guide replacement' }) +
        '\n',
    );

    expect((await backfillAdrIndex(tempDir, { dryRun: false })).updated).toBe(1);
    const fetched = await handler.query('fetch', { attachmentRef: 'old-guide' });
    expect(fetched).toMatchObject({
      success: true,
      data: { lineage: { supersededBy: 'guide', currentSlug: 'guide' } },
    });
    const current = await createAttachmentStore().findBySlug('guide', tempDir);
    expect(
      native.prepare("SELECT superseded_by FROM docs_attachments WHERE slug = 'old-guide'").get(),
    ).toMatchObject({ superseded_by: current?.metadata.id });
  });
});
