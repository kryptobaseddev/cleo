/**
 * T16080: a graph projection that failed after `cleo docs update` is on the printed reply,
 * and `docs remove` by content hash can be repeated to finish a failed graph step.
 * T16754: an update is compared with the document's current text.
 *
 * @task T16080
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DocsListResult } from '@cleocode/contracts/operations/docs';
import { readAuditLog } from '@cleocode/core/docs/docs-audit';
import { createAttachmentStore } from '@cleocode/core/store/attachment-store';
import { getNativeDb } from '@cleocode/core/store/sqlite';
import { runCommand } from 'citty';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createTestDb,
  type TestDbEnv,
} from '../../../../../core/src/store/__tests__/test-db-helper.js';
import { resetCliDispatcher } from '../../../dispatch/adapters/cli.js';
import { DocsHandler } from '../../../dispatch/domains/docs.js';
import { setFormatContext } from '../../format-context.js';
import { docsCommand } from '../docs.js';

let env: TestDbEnv;
let stdout: string[];

beforeEach(async () => {
  env = await createTestDb();
  vi.stubEnv('CLEO_DIR', env.cleoDir);
  vi.stubEnv('CLEO_PROJECT_ROOT', env.tempDir);
  vi.stubEnv('CLEO_ROOT', env.tempDir);
  vi.stubEnv('CLEO_IDENTITY_SEED', 'ab'.repeat(32));
  vi.stubEnv('CLEO_SESSION_GRADE', 'true');
  vi.stubEnv('CLEO_BRAIN_BYPASS_WRITER_THREAD', '1');
  resetCliDispatcher();
  setFormatContext({ format: 'json', source: 'flag', quiet: false });
  stdout = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stdout.push(String(chunk));
    return true;
  });
});

afterEach(async () => {
  resetCliDispatcher();
  setFormatContext({ format: 'json', source: 'default', quiet: false });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await env.cleanup();
});

it('a failed projection is a warning on a successful docs update reply', async () => {
  const added = await new DocsHandler().mutate('add', {
    ownerId: 'T100',
    content: '# Spec\n\none\n',
    slug: 'spec',
    type: 'note',
  });
  expect(added.success, JSON.stringify(added)).toBe(true);
  getNativeDb(env.tempDir)!.exec(`CREATE TRIGGER refuse_edges BEFORE INSERT ON brain_page_edges
    BEGIN SELECT RAISE(ABORT, 'edge fault'); END`);

  await runCommand(docsCommand, {
    rawArgs: ['update', 'spec', '--content', '# Spec\n\ntwo\n'],
  });

  const line =
    stdout
      .join('')
      .split('\n')
      .find((text) => text.startsWith('{')) ?? '{}';
  const reply = JSON.parse(line) as {
    success?: boolean;
    data?: { changed?: boolean };
    meta?: { warnings?: Array<{ code: string; message: string }> };
  };
  expect(reply.success).toBe(true);
  expect(reply.data?.changed).toBe(true);
  const warning = reply.meta?.warnings?.find((w) => w.code === 'W_DOC_GRAPH_PROJECTION_FAILED');
  expect(warning?.message).toContain('edge fault');
});

it('docs update back to the first text is kept after the document had the text of another one (T16754)', async () => {
  const docs = async <T>(...rawArgs: string[]): Promise<T> => {
    stdout = [];
    await runCommand(docsCommand, { rawArgs });
    const line = stdout
      .join('')
      .split('\n')
      .find((text) => text.startsWith('{'));
    const reply = JSON.parse(line ?? '{}') as { success?: boolean; data?: T };
    expect(reply.success, line).toBe(true);
    return reply.data as T;
  };
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const first = '# Courier cutoff\n\nParcels leave at noon.\n';
  const other = '# Printer setup\n\nInstall the driver first.\n';
  const add = (owner: string, slug: string, content: string) =>
    docs<{ attachmentId: string }>(
      ...['add', owner, '--content', content, '--slug', slug, '--type', 'note'],
    );
  const update = (content: string) =>
    docs<{ changed: boolean; sha256: string; previousSha256: string }>(
      ...['update', 'courier', '--content', content],
    );
  /** What fetch, list (by task and project-wide) and the store say of a document. */
  const expectDoc = async (slug: string, owner: string, text: string, id: string) => {
    expect(await docs('fetch', slug)).toMatchObject({ content: text });
    for (const scope of [['--task', owner], ['--project']]) {
      const { attachments } = await docs<DocsListResult>('list', ...scope, '--limit', '0');
      expect(attachments.filter((doc) => doc.slug === slug)).toMatchObject([
        { sha256: sha(text), ownerId: owner },
      ]);
    }
    const store = createAttachmentStore();
    expect((await store.getExtras(id, env.tempDir))?.slug).toBe(slug);
    expect(await store.listRefs(id, env.tempDir)).toEqual([{ ownerType: 'task', ownerId: owner }]);
  };

  const courier = (await add('T100', 'courier', first)).attachmentId;
  const printer = (await add('T200', 'printer', other)).attachmentId;
  expect(await update(other)).toMatchObject({ changed: true, sha256: sha(other) });

  // The text it has now: nothing to change, although its own row holds the first text.
  const same = { changed: false, sha256: sha(other), previousSha256: sha(other) };
  expect(await update(other)).toMatchObject(same);
  await expectDoc('courier', 'T100', other, courier);
  await expectDoc('printer', 'T200', other, printer);

  const back = { changed: true, sha256: sha(first), previousSha256: sha(other) };
  expect(await update(first)).toMatchObject(back);
  await expectDoc('courier', 'T100', first, courier);
  await expectDoc('printer', 'T200', other, printer);
  for (const [slug, owner, text] of [
    ['courier', 'T100', first],
    ['printer', 'T200', other],
  ] as const) {
    await docs('publish', slug, '--for', owner, '--attachment', slug, '--to', `${slug}.md`);
    expect(readFileSync(join(env.tempDir, `${slug}.md`), 'utf8')).toBe(text);
  }
});

it('docs remove by content hash finishes a failed graph step when repeated', async () => {
  const content = '# Spec\n\none\n';
  const docs = new DocsHandler();
  const added = await docs.mutate('add', { ownerId: 'T100', content, slug: 'spec', type: 'note' });
  expect(added.success, JSON.stringify(added)).toBe(true);
  const native = getNativeDb(env.tempDir)!;
  const links = () =>
    native
      .prepare(
        "SELECT 1 FROM brain_page_edges WHERE edge_type = 'documents' AND to_id = 'task:T100'",
      )
      .all().length;
  expect(links()).toBe(1);
  native.exec(`CREATE TRIGGER keep_edges BEFORE DELETE ON brain_page_edges
    BEGIN SELECT RAISE(ABORT, 'edge fault'); END`);

  const params = {
    attachmentRef: createHash('sha256').update(content).digest('hex'),
    from: 'T100',
  };
  expect((await docs.mutate('remove', params)).success).toBe(true);
  expect(links()).toBe(1);

  native.exec('DROP TRIGGER keep_edges');
  const repeated = await docs.mutate('remove', params);
  expect(repeated.error?.code).toBe('E_NOT_FOUND');
  expect(repeated.error?.message).toContain('are now cleared');
  expect(links()).toBe(0);
  expect((await docs.mutate('remove', params)).error?.message).not.toContain('cleared');
});

it('docs remove with an unknown name removes nothing, says so and audits nothing', async () => {
  const docs = new DocsHandler();
  for (const [slug, content] of [
    ['old', '# Courier cutoff\n\nParcels leave at noon.\n'],
    ['kept', '# Printer setup\n\nInstall the driver first.\n'],
  ]) {
    const added = await docs.mutate('add', { ownerId: 'T100', content, slug, type: 'note' });
    expect(added.success, JSON.stringify(added)).toBe(true);
  }
  const native = getNativeDb(env.tempDir)!;
  // What a removal by an earlier release left: the row is gone, its graph links are not.
  native.exec(`DELETE FROM docs_attachment_refs WHERE attachment_id IN
      (SELECT id FROM docs_attachments WHERE slug = 'old');
    DELETE FROM docs_attachments WHERE slug = 'old'`);
  const links = () =>
    native.prepare("SELECT from_id FROM brain_page_edges WHERE edge_type = 'documents'").all()
      .length;
  const audited = () => readAuditLog(env.tempDir).entries.length;
  const before = audited();
  expect(links()).toBe(2);

  for (const attachmentRef of ['att_wrong', 'f'.repeat(64)]) {
    const reply = await docs.mutate('remove', { attachmentRef, from: 'T100' });
    expect(reply.success).toBe(false);
    expect(reply.error?.code).toBe('E_NOT_FOUND');
    expect(reply.error?.message).not.toContain('cleared');
  }
  expect(links()).toBe(2);
  expect(audited()).toBe(before);
});

it('docs remove names the owners when --from does not hold the document, and changes nothing (T16262)', async () => {
  const added = await new DocsHandler().mutate('add', {
    ownerId: 'T100',
    content: '# Spec\n',
    slug: 'spec',
    type: 'note',
  });
  expect(added.success, JSON.stringify(added)).toBe(true);
  const { attachmentId, sha256 } = added.data as { attachmentId: string; sha256: string };
  const native = getNativeDb(env.tempDir)!;
  const state = () =>
    JSON.stringify([
      native.prepare('SELECT * FROM docs_attachments').all(),
      native.prepare('SELECT * FROM docs_attachment_refs').all(),
      native.prepare('SELECT from_id, to_id, edge_type FROM brain_page_edges').all(),
      readAuditLog(env.tempDir).entries,
    ]);
  const before = state();
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit(${code})`);
  });
  for (const ref of [attachmentId, sha256]) {
    stdout = [];
    await expect(
      runCommand(docsCommand, { rawArgs: ['remove', ref, '--from', 'T999'] }),
    ).rejects.toThrow('process.exit(4)');
    const line = stdout
      .join('')
      .split('\n')
      .find((text) => text.startsWith('{'));
    const reply = JSON.parse(line ?? '{}') as {
      success?: boolean;
      error?: { codeName?: string; message?: string };
    };
    expect(reply.success).toBe(false);
    expect(reply.error?.codeName).toBe('E_NOT_FOUND');
    expect(reply.error?.message).toContain('is not attached to task T999');
    expect(reply.error?.message).toContain('it is attached to task T100');
  }
  expect(state()).toBe(before);
});

it('docs remove of a document no owner holds gives the steps that remove it (T16262)', async () => {
  const docs = new DocsHandler();
  const added = await docs.mutate('add', {
    ownerId: 'T100',
    content: '# Spec',
    slug: 'spec',
    type: 'note',
  });
  expect(added.success, JSON.stringify(added)).toBe(true);
  const { attachmentId } = added.data as { attachmentId: string };
  const native = getNativeDb(env.tempDir)!;
  // Two devices each removed a different last owner: both refs are gone, the row and its count stay.
  native.exec('DELETE FROM docs_attachment_refs');

  const params = { attachmentRef: attachmentId, from: 'T100' };
  const refused = await docs.mutate('remove', params);
  expect(refused.error?.message).toContain('it is attached to no owner');
  expect(refused.error?.fix).toBe(
    `cleo docs add T100 "$(cleo docs fetch ${attachmentId} --field /data/path)" && ` +
      `cleo docs remove ${attachmentId} --from T100`,
  );

  const { path } = (await docs.query('fetch', { attachmentRef: attachmentId })).data as {
    path: string;
  };
  const again = await docs.mutate('add', { ownerId: 'T100', file: path });
  expect((again.data as { attachmentId: string }).attachmentId).toBe(attachmentId);
  expect((await docs.mutate('remove', params)).data).toMatchObject({ removed: true });
  expect(native.prepare('SELECT id FROM docs_attachments').all()).toEqual([]);
});

/** Three unrelated texts, so no add is taken for a near-duplicate of another. */
const CHAIN = [
  ['courier', '# Courier cutoff\n\nParcels leave at noon.\n'],
  ['printer', '# Printer setup\n\nInstall the driver first.\n'],
  ['garden', '# Garden watering\n\nTomatoes need water every evening.\n'],
] as const;

/** Add the first `count` texts to T100, each superseding the one before it; returns the row ids. */
async function addChain(count: number): Promise<string[]> {
  const docs = new DocsHandler();
  const ids: string[] = [];
  for (const [slug, content] of CHAIN.slice(0, count)) {
    const added = await docs.mutate('add', { ownerId: 'T100', content, slug, type: 'note' });
    expect(added.success, JSON.stringify(added)).toBe(true);
    ids.push((added.data as { attachmentId: string }).attachmentId);
    if (ids.length === 1) continue;
    const oldSlug = CHAIN[ids.length - 2]?.[0];
    const replaced = await docs.mutate('supersede', { oldSlug, newSlug: slug });
    expect(replaced.success, JSON.stringify(replaced)).toBe(true);
  }
  return ids;
}

/** Run `cleo docs remove <ref> --from T100` and parse the printed reply. */
async function removeByCli(ref: string) {
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit(${code})`);
  });
  stdout = [];
  await runCommand(docsCommand, { rawArgs: ['remove', ref, '--from', 'T100'] }).catch(
    (err: Error) => {
      if (!err.message.startsWith('process.exit(')) throw err;
    },
  );
  const line = stdout
    .join('')
    .split('\n')
    .find((text) => text.startsWith('{'));
  return JSON.parse(line ?? '{}') as {
    success?: boolean;
    data?: { removed?: boolean };
    meta?: { warnings?: Array<{ code: string }> };
    error?: { codeName?: string; message?: string };
  };
}

/** The lineage `cleo docs fetch` answers for a slug. */
async function lineageOf(slug: string) {
  const fetched = await new DocsHandler().query('fetch', { attachmentRef: slug });
  expect(fetched.success, JSON.stringify(fetched)).toBe(true);
  return (fetched.data as { lineage?: Record<string, unknown> }).lineage;
}

it('docs remove of a successor leaves the replaced document superseded and naming it (T16409)', async () => {
  const [, printer] = await addChain(2);
  const native = getNativeDb(env.tempDir)!;
  const links = () =>
    native.prepare("SELECT from_id FROM brain_page_edges WHERE edge_type = 'documents'").all()
      .length;
  expect(links()).toBe(2);

  const reply = await removeByCli(printer ?? '');
  expect(reply.success, JSON.stringify(reply)).toBe(true);
  expect(reply.data?.removed).toBe(true);
  expect(links()).toBe(1);
  expect(await lineageOf('courier')).toMatchObject({
    lifecycleStatus: 'superseded',
    supersededBy: 'printer',
    currentSlug: 'courier',
    successorRemoved: 'printer',
  });

  // A later write to the replaced document does not forget it.
  const again = await new DocsHandler().mutate('update', {
    slug: 'courier',
    status: 'superseded',
  });
  expect(again.success, JSON.stringify(again)).toBe(true);
  expect(await lineageOf('courier')).toMatchObject({ successorRemoved: 'printer' });
  expect(native.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

it('docs remove inside a chain of three joins its neighbours, then keeps the last name (T16409)', async () => {
  const [, printer, garden] = await addChain(3);

  expect((await removeByCli(printer ?? '')).success).toBe(true);
  const joined = await lineageOf('courier');
  expect(joined).toMatchObject({
    lifecycleStatus: 'superseded',
    supersededBy: 'garden',
    currentSlug: 'garden',
  });
  expect(joined).not.toHaveProperty('successorRemoved');
  expect(await lineageOf('garden')).toMatchObject({
    supersedes: 'courier',
    predecessors: ['courier'],
  });

  expect((await removeByCli(garden ?? '')).success).toBe(true);
  expect(await lineageOf('courier')).toMatchObject({
    lifecycleStatus: 'superseded',
    supersededBy: 'garden',
    successorRemoved: 'garden',
  });
});

it('docs remove of a replaced document leaves its successor in force (T16409)', async () => {
  const [courier] = await addChain(2);
  expect((await removeByCli(courier ?? '')).success).toBe(true);
  const left = await lineageOf('printer');
  expect(left).toMatchObject({ supersedes: null, supersededBy: null, currentSlug: 'printer' });
  expect(left?.lifecycleStatus).not.toBe('superseded');
});

it('docs remove of the start of a chain of three keeps the other two linked (T16409)', async () => {
  const [courier] = await addChain(3);
  expect((await removeByCli(courier ?? '')).success).toBe(true);
  expect(await lineageOf('printer')).toMatchObject({
    lifecycleStatus: 'superseded',
    supersedes: null,
    predecessors: [],
    currentSlug: 'garden',
  });
  expect(await lineageOf('garden')).toMatchObject({ supersedes: 'printer', supersededBy: null });
});

it('docs remove for one of two owners keeps the supersession until the last one goes (T16409)', async () => {
  const [, printer] = await addChain(2);
  const docs = new DocsHandler();
  const shared = await docs.mutate('add', { ownerId: 'T200', content: CHAIN[1][1] });
  expect((shared.data as { attachmentId: string }).attachmentId).toBe(printer);

  expect((await removeByCli(printer ?? '')).data?.removed).toBe(false);
  const kept = await lineageOf('courier');
  expect(kept).toMatchObject({ supersededBy: 'printer', currentSlug: 'printer' });
  expect(kept).not.toHaveProperty('successorRemoved');

  const last = await docs.mutate('remove', { attachmentRef: printer, from: 'T200' });
  expect(last.data, JSON.stringify(last)).toMatchObject({ removed: true });
  expect(await lineageOf('courier')).toMatchObject({ successorRemoved: 'printer' });
});

it('docs remove goes through without version history; the replaced document stays superseded (T16409)', async () => {
  // Rows written straight to the registry have no version history yet.
  const store = createAttachmentStore();
  for (const [slug, content] of CHAIN.slice(0, 2)) {
    const bytes = Buffer.from(content);
    const blob = {
      kind: 'blob',
      storageKey: '',
      mime: 'text/markdown',
      size: bytes.length,
    } as const;
    await store.put(bytes, blob, 'task', 'T100', 'test', env.tempDir, { slug, type: 'note' });
  }
  await new DocsHandler().mutate('supersede', { oldSlug: 'courier', newSlug: 'printer' });
  const native = getNativeDb(env.tempDir)!;
  // Foreign keys on, as in production: this is the delete that answered E_INTERNAL.
  expect(native.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
  const printer = (await store.findBySlug('printer', env.tempDir))?.metadata.id ?? '';

  const reply = await removeByCli(printer);
  expect(reply.success, JSON.stringify(reply)).toBe(true);
  expect(reply.data?.removed).toBe(true);
  expect(reply.meta?.warnings?.map((w) => w.code)).toContain('W_DOC_SUCCESSOR_UNNAMED');
  expect(await lineageOf('courier')).toMatchObject({
    lifecycleStatus: 'superseded',
    supersededBy: null,
    noCurrentDoc: true,
  });
  expect(native.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
