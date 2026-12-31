/**
 * `cleo docs list` shows each document once, and `cleo docs remove` leaves none of its copies
 * listed and says what is left of its bytes, all through the real command (T16544).
 *
 * @task T16544
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  DocsAddResult,
  DocsListResult,
  DocsRemoveResult,
} from '@cleocode/contracts/operations/docs';
import { searchAllProjectDocs } from '@cleocode/core/docs/docs-ops';
import { renameDocSlug } from '@cleocode/core/docs/slug-rename';
import { createAttachmentStore } from '@cleocode/core/store/attachment-store';
import { CleoBlobStore } from '@cleocode/core/store/llmtxt-blob-adapter';
import { yieldedDocSlug } from '@cleocode/core/store/row-identity';
import { getNativeTasksDb } from '@cleocode/core/store/sqlite';
import { runCommand } from 'citty';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createTestDb,
  type TestDbEnv,
} from '../../../../../core/src/store/__tests__/test-db-helper.js';
import { resetCliDispatcher } from '../../../dispatch/adapters/cli.js';
import { setFormatContext } from '../../format-context.js';
import { docsCommand } from '../docs.js';

const COURIER = '# Courier cutoff\n\nParcels leave at noon.\n';
const PRINTER = '# Printer setup\n\nInstall the driver first.\n';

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
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit(${code})`);
  });
});

afterEach(async () => {
  resetCliDispatcher();
  setFormatContext({ format: 'json', source: 'default', quiet: false });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await env.cleanup();
});

/** Run `cleo docs <argv>` and return the data of its printed reply. */
async function docs<T>(...argv: string[]): Promise<T> {
  stdout = [];
  await runCommand(docsCommand, { rawArgs: argv });
  const line = stdout
    .join('')
    .split('\n')
    .find((text) => text.startsWith('{'));
  const reply = JSON.parse(line ?? '{}') as { success?: boolean; data?: T };
  expect(reply.success, line).toBe(true);
  return reply.data as T;
}

const add = (owner: string, slug: string, content: string) =>
  docs<{ attachmentId: string; sha256: string }>(
    ...['add', owner, '--content', content, '--slug', slug, '--type', 'note'],
  );
const remove = (id: string, owner: string) => docs<DocsRemoveResult>('remove', id, '--from', owner);

/** Slug, or the id of a row without one, of every listed row; `<slug> (older)` for a version. */
async function listed(...scope: string[]): Promise<string[]> {
  const { attachments } = await docs<DocsListResult>('list', ...scope, '--limit', '0');
  return attachments
    .map((doc) => {
      expect(doc.older === true).toBe(doc.revisionOf !== undefined);
      return doc.revisionOf ? `${doc.revisionOf} (older)` : (doc.slug ?? doc.id);
    })
    .sort();
}

/** Put bytes in the blob store only, as before the store kept documents. */
async function mirrorOnly(owner: string, name: string, content: string): Promise<void> {
  const blobs = new CleoBlobStore({ projectRoot: env.tempDir });
  await blobs.open();
  try {
    await blobs.attach(owner, name, new TextEncoder().encode(content), 'text/markdown');
  } finally {
    await blobs.close();
  }
}

const bytesOnDisk = (sha256: string) => existsSync(join(env.cleoDir, 'blobs', 'blobs', sha256));

it('lists each document and each earlier version once, never again through its file entry', async () => {
  const courier = await add('T100', 'courier', COURIER);
  await add('T100', 'printer', PRINTER);
  await createAttachmentStore().ref(courier.attachmentId, 'task', 'T200', 'test', env.tempDir);
  await docs('update', 'courier', '--content', `${COURIER}\nLate parcels wait.\n`);

  expect(await listed('--project')).toEqual(['courier', 'courier (older)', 'printer']);
  expect(await listed('--task', 'T100')).toEqual(['courier', 'courier (older)', 'printer']);
  expect(await listed('--task', 'T200')).toEqual(['courier', 'courier (older)']);
});

/** What a rename on one device and an update on another leave: the live row has the earlier slug. */
async function renamedElsewhere(): Promise<{ first: string; current: string }> {
  const first = (await add('T100', 'courier', COURIER)).attachmentId;
  await docs('update', 'courier', '--content', PRINTER);
  const names = { oldSlug: 'courier', newSlug: 'pickup', reason: 'test', authorAgentId: 'test' };
  await renameDocSlug(env.tempDir, names);
  const current = (await docs<DocsListResult>('list', '--task', 'T100')).attachments[0]?.id ?? '';
  getNativeTasksDb(env.tempDir)
    ?.prepare("UPDATE docs_attachments SET slug = 'courier' WHERE id = ?")
    .run(current);
  return { first, current };
}

it('a renamed document whose row still has the earlier slug is reached by both names', async () => {
  await renamedElsewhere();
  for (const name of ['pickup', 'courier']) {
    expect(await docs('fetch', name)).toMatchObject({ content: PRINTER });
    await docs('publish', name, '--for', 'T100', '--attachment', name, '--to', `${name}.md`);
    expect(readFileSync(join(env.tempDir, `${name}.md`), 'utf8')).toBe(PRINTER);
  }
  for (const name of ['courier', 'pickup']) {
    expect(await docs('update', name, '--content', `# By ${name}\n`)).toMatchObject({
      slug: 'pickup',
      changed: true,
    });
  }
});

it('remove takes such a document with its versions, or hands them to an owner who stays', async () => {
  const { first, current } = await renamedElsewhere();
  const store = createAttachmentStore();
  await store.ref(current, 'task', 'T200', 'test', env.tempDir);

  expect((await remove(current, 'T100')).versionsRemoved).toEqual([first]);
  expect(await listed('--task', 'T100')).toEqual([]);
  expect(await store.listRefs(first, env.tempDir)).toEqual([
    { ownerType: 'task', ownerId: 'T200' },
  ]);
  expect((await remove(current, 'T200')).versionsRemoved).toEqual([first]);
  expect(await listed('--project')).toEqual([]);
});

it.each([
  ['nobody', [] as string[]],
  ['another owner', ['T300']],
])('the version of a renamed document goes to %s who has it, never to the document with its earlier slug', async (_, others) => {
  const first = (await add('T100', 'courier', COURIER)).attachmentId;
  await docs('update', 'courier', '--content', `${COURIER}\nLate parcels wait.\n`);
  const names = { oldSlug: 'courier', newSlug: 'pickup', reason: 'test', authorAgentId: 'test' };
  await renameDocSlug(env.tempDir, names);
  const current = (await docs<DocsListResult>('list', '--task', 'T100')).attachments[0]?.id ?? '';
  // Another device gave the free name to a document of its own.
  await add('T200', 'printer', PRINTER);
  for (const table of ['docs_attachments', 'conduit_attachments']) {
    getNativeTasksDb(env.tempDir)?.exec(
      `UPDATE ${table} SET slug = 'courier' WHERE slug = 'printer'`,
    );
  }
  const store = createAttachmentStore();
  for (const owner of others) await store.ref(current, 'task', owner, 'test', env.tempDir);
  const stranger = await listed('--task', 'T200');

  await remove(current, 'T100');
  expect(await store.listRefs(first, env.tempDir)).toEqual(
    others.map((ownerId) => ({ ownerType: 'task', ownerId })),
  );
  for (const owner of others) {
    expect(await listed('--task', owner)).toEqual(['pickup', 'pickup (older)']);
    await remove(current, owner);
  }
  expect(await store.getMetadata(first, env.tempDir)).toBeNull();
  expect(await listed('--task', 'T200')).toEqual(stranger);
  expect(await docs('fetch', 'courier')).toMatchObject({ content: PRINTER });
});

it('an update that is merged leaves no row for the text that was sent', async () => {
  await add('T100', 'courier', COURIER);
  const fetched = await docs<{ metadata: { headVersionUid?: string } }>('fetch', 'courier');
  const base = fetched.metadata.headVersionUid ?? '';
  const send = (line: string) =>
    docs<{ staleBaseMerged?: boolean }>(
      ...['update', 'courier', '--content', `${COURIER}\n${line}\n`, '--base-version-uid', base],
    );
  await send('Late parcels wait.');
  expect((await send('Heavy parcels go by van.')).staleBaseMerged).toBe(true);
  for (const scope of [['--task', 'T100'], ['--project']]) {
    expect(await listed(...scope)).toEqual(['courier', 'courier (older)', 'courier (older)']);
  }
});

it('remove leaves no copy of the document listed and says where its bytes are', async () => {
  const courier = await add('T100', 'courier', COURIER);
  await add('T100', 'printer', PRINTER);

  const reply = await remove(courier.attachmentId, 'T100');
  expect(await listed('--project')).toEqual(['printer']);
  expect(await listed('--task', 'T100')).toEqual(['printer']);
  expect(reply).toMatchObject({
    removed: true,
    blobPurged: false,
    bytes: { sha256: courier.sha256, kept: true, fetchableByHash: false },
  });
  expect(reply.bytes?.reason).toContain('deletes no file');
  expect(bytesOnDisk(courier.sha256)).toBe(true);
  await expect(docs('fetch', courier.sha256)).rejects.toThrow('process.exit(4)');
});

it('remove takes the earlier versions of the document along', async () => {
  const first = await add('T100', 'courier', COURIER);
  await docs('update', 'courier', '--content', `${COURIER}\nLate parcels wait.\n`);
  const { attachments } = await docs<DocsListResult>('list', '--task', 'T100');

  const reply = await remove(attachments[0]?.id ?? '', 'T100');
  expect(reply.versionsRemoved).toEqual([first.attachmentId]);
  expect(await listed('--project')).toEqual([]);
  expect(await listed('--task', 'T100')).toEqual([]);
  expect(bytesOnDisk(first.sha256)).toBe(true);
});

it('remove hands the earlier versions to an owner who joined later (T16544)', async () => {
  const first = await add('T100', 'courier', COURIER);
  await docs('update', 'courier', '--content', `${COURIER}\nLate parcels wait.\n`);
  const current = (await docs<DocsListResult>('list', '--task', 'T100')).attachments[0]?.id ?? '';
  const store = createAttachmentStore();
  await store.ref(current, 'task', 'T200', 'test', env.tempDir);

  await remove(current, 'T100');
  expect(await store.listRefs(first.attachmentId, env.tempDir)).toEqual([
    { ownerType: 'task', ownerId: 'T200' },
  ]);
  await docs('fetch', first.sha256);
  expect(await listed('--project')).toEqual(['courier', 'courier (older)']);
  expect(await listed('--task', 'T100')).toEqual([]);
  expect(await listed('--task', 'T200')).toEqual(['courier', 'courier (older)']);
  // Nor does naming the version itself take its row while the document has an owner.
  await remove(first.attachmentId, 'T200');
  await docs('fetch', first.sha256);

  await remove(current, 'T200');
  expect(await listed('--project')).toEqual([]);
  expect(await store.getMetadata(first.attachmentId, env.tempDir)).toBeNull();
});

/** The row lost its slug to another device's row in a sync, and carries the name it got then. */
function yieldSlug(attachmentId: string, slug: string): void {
  const native = getNativeTasksDb(env.tempDir);
  const uid = native
    ?.prepare('SELECT uid FROM docs_attachments WHERE id = ?')
    .get(attachmentId)?.uid;
  if (typeof uid !== 'string') throw new Error('no row');
  native
    ?.prepare('UPDATE docs_attachments SET slug = ? WHERE id = ?')
    .run(yieldedDocSlug(slug, uid), attachmentId);
}

it('a version that yielded its slug to another device is a version, and goes with the document', async () => {
  const first = await add('T100', 'courier', COURIER);
  await docs('update', 'courier', '--content', `${COURIER}\nLate parcels wait.\n`);
  const current = (await docs<DocsListResult>('list', '--task', 'T100')).attachments[0]?.id ?? '';
  yieldSlug(first.attachmentId, 'courier');
  expect(await listed('--task', 'T100')).toEqual(['courier', 'courier (older)']);
  expect(await listed('--project')).toEqual(['courier', 'courier (older)']);
  const { hits } = await searchAllProjectDocs('parcels leave at noon', {
    projectRoot: env.tempDir,
  });
  expect(hits.find((hit) => hit.id === first.attachmentId)).toMatchObject({
    slug: null,
    revisionOf: 'courier',
  });

  const store = createAttachmentStore();
  await store.ref(current, 'task', 'T200', 'test', env.tempDir);
  await remove(current, 'T100');
  expect(await listed('--task', 'T100')).toEqual([]);
  expect(await store.listRefs(first.attachmentId, env.tempDir)).toEqual([
    { ownerType: 'task', ownerId: 'T200' },
  ]);

  const reply = await remove(current, 'T200');
  expect(reply.versionsRemoved).toEqual([first.attachmentId]);
  expect(await listed('--task', 'T200')).toEqual([]);
  expect(await store.getMetadata(first.attachmentId, env.tempDir)).toBeNull();
  expect(bytesOnDisk(first.sha256)).toBe(true);
});

// A guard: no release took such a document; a rule that only looks at the shape of the slug would.
it('guard: a document whose slug only looks like a yielded one stays, also when its text was a version', async () => {
  await add('T100', 'courier', COURIER);
  const real = await add('T100', 'courier-deadbeef', PRINTER);
  for (const text of [PRINTER, `${COURIER}\nLate parcels wait.\n`]) {
    await docs('update', 'courier', '--content', text);
  }
  expect(await listed('--task', 'T100')).toEqual([
    'courier',
    'courier (older)',
    'courier-deadbeef',
  ]);

  const { attachments } = await docs<DocsListResult>('list', '--task', 'T100');
  const reply = await remove(attachments.find((doc) => doc.slug === 'courier')?.id ?? '', 'T100');
  expect(reply.versionsRemoved).not.toContain(real.attachmentId);
  expect(await listed('--task', 'T100')).toEqual(['courier-deadbeef']);
  expect(await listed('--project')).toEqual(['courier-deadbeef']);
  await docs('fetch', 'courier-deadbeef');
});

/** `cleo docs add <owner> <file>` with a file of this name and content. */
function addFile(owner: string, name: string, content: string, ...flags: string[]) {
  const path = join(env.tempDir, name);
  writeFileSync(path, content);
  return docs<DocsAddResult>('add', owner, path, ...flags);
}

it('a file synced with a later text of its document is a copy; another text of that name is not', async () => {
  const later = `${COURIER}\nLate parcels wait.\n`;
  await addFile('T100', 'notes.md', COURIER, '--slug', 'courier', '--type', 'note');
  await docs('update', 'courier', '--content', later);
  writeFileSync(join(env.tempDir, 'notes.md'), later);
  await docs('sync', '--from', 'notes.md', '--for', 'T100');
  expect(await listed('--task', 'T100')).toEqual(['courier', 'courier (older)']);
  expect(await listed('--project')).toEqual(['courier', 'courier (older)']);

  const current = (await docs<DocsListResult>('list', '--task', 'T100')).attachments[0]?.id ?? '';
  await createAttachmentStore().ref(current, 'task', 'T200', 'test', env.tempDir);
  await mirrorOnly('T200', 'notes.md', PRINTER);
  expect(await listed('--task', 'T200')).toHaveLength(2);

  await remove(current, 'T100');
  expect(await listed('--task', 'T100')).toEqual([]);
  await remove(current, 'T200');
  expect(await listed('--task', 'T200')).toHaveLength(1);
  const blobs = new CleoBlobStore({ projectRoot: env.tempDir });
  await blobs.open();
  const kept = await blobs.get('T200', 'notes.md');
  await blobs.close();
  expect(Buffer.from(kept?.data ?? []).toString()).toBe(PRINTER);
});

it('a version that yielded its slug before the document was renamed goes with the document', async () => {
  const first = await add('T100', 'courier', COURIER);
  await docs('update', 'courier', '--content', `${COURIER}\nLate parcels wait.\n`);
  yieldSlug(first.attachmentId, 'courier');
  const names = { oldSlug: 'courier', newSlug: 'pickup', reason: 'test', authorAgentId: 'test' };
  await renameDocSlug(env.tempDir, names);
  expect(await listed('--task', 'T100')).toEqual(['pickup', 'pickup (older)']);

  const current = (await docs<DocsListResult>('list', '--task', 'T100')).attachments[0]?.id ?? '';
  expect((await remove(current, 'T100')).versionsRemoved).toEqual([first.attachmentId]);
  expect(await listed('--task', 'T100')).toEqual([]);
});

it.each([
  'first.md',
  'second.md',
])('two texts of a removed document added again as files are two files; removing %s leaves the other', async (gone) => {
  const later = `${COURIER}\nLate parcels wait.\n`;
  await add('T100', 'courier', COURIER);
  await docs('update', 'courier', '--content', later);
  const current = (await docs<DocsListResult>('list', '--task', 'T100')).attachments[0]?.id ?? '';
  await remove(current, 'T100');

  const files = [
    await addFile('T100', 'first.md', COURIER),
    await addFile('T100', 'second.md', later),
  ];
  const [removed, kept] = gone === 'first.md' ? files : files.reverse();
  expect(await listed('--task', 'T100')).toHaveLength(2);
  expect(await listed('--project')).toHaveLength(2);

  const reply = await remove(removed?.attachmentId ?? '', 'T100');
  expect(reply.removed).toBe(true);
  // The answer has the field only when versions went along.
  expect(reply.versionsRemoved).toBeUndefined();
  for (const scope of [['--task', 'T100'], ['--project']]) {
    const { attachments } = await docs<DocsListResult>('list', ...scope);
    expect(attachments.map((doc) => doc.id)).toEqual([kept?.attachmentId]);
  }
  await docs('fetch', kept?.sha256 ?? '');
  const blobs = new CleoBlobStore({ projectRoot: env.tempDir });
  await blobs.open();
  expect((await blobs.list('T100')).map((blob) => blob.hash)).toEqual([kept?.sha256]);
  await blobs.close();
});

it.each([
  ['before', ['T200', 'T100']],
  ['after', ['T100', 'T200']],
])('a file of its own that a task synced stays when the task leaves the document %s its first owner', async (_, leaving) => {
  const later = `${COURIER}\nLate parcels wait.\n`;
  await addFile('T100', 'notes.md', COURIER, '--slug', 'courier', '--type', 'note');
  await docs('update', 'courier', '--content', later);
  const current = (await docs<DocsListResult>('list', '--task', 'T100')).attachments[0]?.id ?? '';
  writeFileSync(join(env.tempDir, 'notes.md'), later);
  await docs('sync', '--from', 'notes.md', '--for', 'T200');
  await createAttachmentStore().ref(current, 'task', 'T200', 'test', env.tempDir);
  expect(await listed('--task', 'T200')).toEqual(['courier', 'notes']);

  for (const owner of leaving) await remove(current, owner);
  expect(await listed('--task', 'T100')).toEqual([]);
  expect(await listed('--task', 'T200')).toEqual(['notes']);
  expect(await listed('--project')).toEqual(['notes']);
  expect(JSON.stringify(await docs('fetch', 'notes'))).toContain('Late parcels wait.');
});

it('a handed-over version that its new owner adds itself is a copy of the document again', async () => {
  await addFile('T100', 'notes.md', COURIER, '--slug', 'courier', '--type', 'note');
  await docs('update', 'courier', '--content', `${COURIER}\nLate parcels wait.\n`);
  const current = (await docs<DocsListResult>('list', '--task', 'T100')).attachments[0]?.id ?? '';
  await createAttachmentStore().ref(current, 'task', 'T200', 'test', env.tempDir);
  await remove(current, 'T100');

  await addFile('T200', 'notes.md', COURIER);
  expect(await listed('--task', 'T200')).toEqual(['courier', 'courier (older)']);
  await remove(current, 'T200');
  expect(await listed('--task', 'T200')).toEqual([]);
  expect(await listed('--project')).toEqual([]);
});

it('the text of a removed document added again as a file is listed', async () => {
  const courier = await add('T100', 'courier', COURIER);
  await remove(courier.attachmentId, 'T100');
  await addFile('T100', 'plain.md', COURIER);
  expect(await listed('--task', 'T100')).toHaveLength(1);
  expect(await listed('--project')).toHaveLength(1);
});

it('docs sync takes a file back to the bytes it was added with', async () => {
  const { attachmentId } = await addFile('T200', 'b.md', COURIER);
  for (const text of [PRINTER, COURIER]) {
    writeFileSync(join(env.tempDir, 'b.md'), text);
    const synced = await docs('sync', '--from', 'b.md', '--for', 'T200');
    expect(synced).toMatchObject({ action: 'updated', blobName: 'b.md' });
    await docs('publish', 'b.md', '--for', 'T200', '--attachment', 'b.md', '--to', 'out.md');
    expect(readFileSync(join(env.tempDir, 'out.md'), 'utf8')).toBe(text);
  }
  expect(await listed('--task', 'T200')).toEqual([attachmentId]);
});

it('the last removal of a document that went back to earlier bytes leaves no version', async () => {
  const text = (n: number) => `${COURIER}\nVersion ${n}.\n`;
  await add('T100', 'courier', text(1));
  for (const n of [2, 3, 2]) await docs('update', 'courier', '--content', text(n));
  const current = (await docs<DocsListResult>('list', '--task', 'T100')).attachments[0]?.id ?? '';

  await remove(current, 'T100');
  expect(await listed('--task', 'T100')).toEqual([]);
  expect(await listed('--project')).toEqual([]);
  expect(await createAttachmentStore().listAllInProject(env.tempDir)).toEqual([]);
});

it('an update that lands just before the removal does not lose the version it replaced', async () => {
  const first = await add('T100', 'courier', COURIER);
  await docs('update', 'courier', '--content', `${COURIER}\nLate parcels wait.\n`);
  const store = createAttachmentStore();
  const second = (await docs<DocsListResult>('list', '--task', 'T100')).attachments[0]?.id ?? '';
  await store.ref(second, 'task', 'T200', 'test', env.tempDir);
  const native = getNativeTasksDb(env.tempDir);
  if (!native) throw new Error('no store');
  const giveSlugTo = (id: string) => {
    native.exec('UPDATE docs_attachments SET slug = NULL');
    native.exec(`UPDATE docs_attachments SET slug = 'courier' WHERE id = '${id}'`);
  };
  // The slug is still on the first version when the removal reads the row, and moves to the
  // second one before its transaction starts.
  giveSlugTo(first.attachmentId);
  const prepare = native.prepare.bind(native);
  let landed = false;
  vi.spyOn(native, 'prepare').mockImplementation((sql) => {
    if (sql === 'BEGIN IMMEDIATE' && !landed) {
      landed = true;
      giveSlugTo(second);
    }
    return prepare(sql);
  });

  const keep = { keepVersions: true };
  await store.deref(first.attachmentId, 'task', 'T100', env.tempDir, keep);
  expect(landed).toBe(true);
  expect(await store.getMetadata(first.attachmentId, env.tempDir)).not.toBeNull();
});

it('an entry of the blob store with a name of its own is no copy, whatever its bytes', async () => {
  const courier = await add('T100', 'courier', COURIER);
  await docs('update', 'courier', '--content', `${COURIER}\nLate parcels wait.\n`);
  const own = 'SPEC-COURIER-notes-of-its-own';
  await mirrorOnly('T100', `${own}.md`, COURIER);
  expect(await listed('--task', 'T100')).toEqual([own, 'courier', 'courier (older)']);
  expect(await listed('--project')).toEqual([own, 'courier', 'courier (older)']);

  const { attachments } = await docs<DocsListResult>('list', '--task', 'T100');
  await remove(attachments.find((doc) => doc.slug === 'courier')?.id ?? '', 'T100');
  expect(await listed('--task', 'T100')).toEqual([own]);
  expect(await listed('--project')).toEqual([own]);
  await docs('fetch', own);
  await docs('fetch', courier.sha256);
});

it('remove keeps what another task still uses, and says so', async () => {
  const courier = await add('T100', 'courier', COURIER);
  await createAttachmentStore().ref(courier.attachmentId, 'task', 'T200', 'test', env.tempDir);
  await mirrorOnly('T200', 'courier', COURIER);

  const reply = await remove(courier.attachmentId, 'T100');
  expect(reply).toMatchObject({
    removed: false,
    refCountAfter: 1,
    bytes: { kept: true, fetchableByHash: true, reason: 'Still used by task T200.' },
  });
  expect(await listed('--task', 'T100')).toEqual([]);
  expect(await listed('--task', 'T200')).toEqual(['courier']);
  expect(await listed('--project')).toEqual(['courier']);
  await docs('fetch', courier.sha256);
  const blobs = new CleoBlobStore({ projectRoot: env.tempDir });
  await blobs.open();
  expect((await blobs.list('T200')).map((blob) => blob.hash)).toEqual([courier.sha256]);
  await blobs.close();
});

it('remove keeps the copy another document of the same task needs', async () => {
  const courier = await add('T100', 'courier', COURIER);
  const printer = await add('T100', 'printer', PRINTER);
  // Both documents now have the same bytes; the printer document keeps its own row.
  await docs('update', 'printer', '--content', COURIER);

  await remove(courier.attachmentId, 'T100');
  const blobs = new CleoBlobStore({ projectRoot: env.tempDir });
  await blobs.open();
  expect((await blobs.list('T100')).map((blob) => blob.hash)).toContain(courier.sha256);
  await blobs.close();
  expect(await listed('--task', 'T100')).toEqual(['printer']);
  expect(printer.sha256).not.toBe(courier.sha256);
});

it('documents that exist only in the blob store stay listed and fetchable', async () => {
  const courier = await add('T100', 'courier', COURIER);
  const old = 'SPEC-OLD-only-in-the-blob-store';
  // The second one has the same name as a registry document but other bytes.
  await mirrorOnly('T100', `${old}.md`, '# Old text\n');
  await mirrorOnly('T200', 'courier', '# Another courier text\n');
  await createAttachmentStore().ref(courier.attachmentId, 'task', 'T200', 'test', env.tempDir);

  expect(await listed('--task', 'T100')).toEqual([old, 'courier']);
  expect(await listed('--task', 'T200')).toHaveLength(2);
  expect(await listed('--project')).toHaveLength(3);

  await remove(courier.attachmentId, 'T100');
  expect(await listed('--task', 'T100')).toEqual([old]);
  expect(await listed('--project')).toContain(old);
  expect(JSON.stringify(await docs('fetch', old))).toContain('# Old text');
});

const TEXT = {
  A: '# Text A\n\nalpha one\n',
  B: '# Text B\n\nbeta two\n',
  C: '# Text C\n\ngamma three\n',
};
type Text = keyof typeof TEXT;
const textOf = (sha256: string) =>
  Object.keys(TEXT).find(
    (key) =>
      createHash('sha256')
        .update(TEXT[key as Text])
        .digest('hex') === sha256,
  );

/** `docs add` of a document that has the text of another one on purpose. */
const SAME = ['--type', 'note', '--allow-similar', '--new-because', 'the same text on purpose'];
const put = (owner: string, slug: string, text: Text) =>
  docs<DocsAddResult>('add', owner, '--content', TEXT[text], '--slug', slug, ...SAME);
const putFile = (owner: string, name: string, text: Text, slug: string) =>
  addFile(owner, name, TEXT[text], '--slug', slug, ...SAME);
const change = (slug: string, text: Text) => docs('update', slug, '--content', TEXT[text]);
const idOf = async (slug: string, owner: string) => {
  const { attachments } = await docs<DocsListResult>('list', '--task', owner, '--limit', '0');
  return attachments.find((doc) => doc.slug === slug)?.id ?? '';
};
const run = (sql: string, ...values: string[]) =>
  getNativeTasksDb(env.tempDir)
    ?.prepare(sql)
    .run(...values);

/** Every listed row as `<name> <text> <owner>`; a file entry is `file`, a version `older:<slug>`. */
async function rowsOf(...scope: string[]): Promise<string[]> {
  const { attachments } = await docs<DocsListResult>('list', ...scope, '--limit', '0');
  return attachments
    .map((doc) => {
      const file = doc.id === doc.sha256;
      const name = doc.revisionOf
        ? `older:${doc.revisionOf}`
        : file
          ? `file${doc.slug ? `:${doc.slug}` : ''}`
          : (doc.slug ?? 'unnamed');
      return `${name} ${textOf(doc.sha256)} ${doc.ownerId}`;
    })
    .sort();
}

interface State {
  readonly state: string;
  readonly make: () => Promise<unknown>;
  readonly project: readonly string[];
  readonly owners: Readonly<Record<string, readonly string[]>>;
  /** What each name opens; null for a name that opens nothing. */
  readonly opens: Readonly<Record<string, Text | null>>;
}

const rename = (oldSlug: string, newSlug: string) =>
  renameDocSlug(env.tempDir, { oldSlug, newSlug, reason: 'test', authorAgentId: 'test' });

// Compared with main, where every name opens the same: these lists lack only the file entries
// whose text a row of the same owner shows under the entry's name (T16544).
const STATES: readonly State[] = [
  {
    state: 'x updated to the text of y, two owners',
    make: async () => {
      await put('T1', 'x', 'A');
      await put('T2', 'y', 'B');
      await change('x', 'B');
    },
    project: ['x B T1', 'y B T2'],
    owners: { T1: ['x B T1'], T2: ['y B T2'] },
    opens: { x: 'B', y: 'B' },
  },
  {
    state: 'x updated to the text of y, one owner',
    make: async () => {
      await put('T1', 'x', 'A');
      await put('T1', 'y', 'B');
      await change('x', 'B');
    },
    project: ['x B T1', 'y B T1'],
    owners: { T1: ['x B T1', 'y B T1'] },
    opens: { x: 'B', y: 'B' },
  },
  {
    state: 'y added with the text of x, same owner',
    make: async () => {
      await put('T1', 'x', 'A');
      await put('T1', 'y', 'A');
    },
    project: ['x A T1', 'y A T1'],
    owners: { T1: ['file A T1', 'y A T1'] },
    opens: { x: 'A', y: 'A' },
  },
  {
    state: 'y added with the text of x, another owner',
    make: async () => {
      await put('T1', 'x', 'A');
      await put('T2', 'y', 'A');
    },
    project: ['x A T1', 'y A T1'],
    owners: { T1: ['file A T1', 'y A T1'], T2: ['y A T2'] },
    opens: { x: 'A', y: 'A' },
  },
  {
    state: 'y added with the text of x, each from a file',
    make: async () => {
      await putFile('T1', 'xfile.md', 'A', 'x');
      await putFile('T1', 'yfile.md', 'A', 'y');
    },
    project: ['file A T1', 'x A T1', 'y A T1'],
    owners: { T1: ['file A T1', 'y A T1'] },
    opens: { x: 'A', y: 'A', xfile: null, yfile: null },
  },
  {
    state: 'y added with the text of x, no task as owner',
    make: async () => {
      await put('T1', 'x', 'A');
      await put('__project__', 'y', 'A');
    },
    project: ['x A T1', 'y A T1'],
    owners: { T1: ['file A T1', 'y A T1'], __project__: ['y A __project__'] },
    opens: { x: 'A', y: 'A' },
  },
  {
    state: 'three documents, one text',
    make: async () => {
      await put('T1', 'x', 'A');
      await put('T2', 'y', 'A');
      await put('T1', 'z', 'A');
    },
    project: ['x A T1', 'y A T1', 'z A T1'],
    owners: { T1: ['file A T1', 'z A T1'], T2: ['file A T2', 'z A T2'] },
    opens: { x: 'A', y: 'A', z: 'A' },
  },
  {
    state: 'x with an earlier version, y added with its current text',
    make: async () => {
      await put('T1', 'x', 'A');
      await change('x', 'B');
      await put('T2', 'y', 'B');
    },
    project: ['older:x A T1', 'x B T1', 'y B T1'],
    owners: { T1: ['file B T1', 'older:x A T1', 'y B T1'], T2: ['y B T2'] },
    opens: { x: 'B', y: 'B' },
  },
  {
    state: 'x with an earlier version, y added with the earlier text',
    make: async () => {
      await put('T1', 'x', 'A');
      await change('x', 'B');
      await put('T1', 'y', 'A');
    },
    project: ['x B T1', 'y A T1'],
    owners: { T1: ['x B T1', 'y A T1'] },
    opens: { x: 'B', y: 'A' },
  },
  {
    state: 'x updated to y text, both with earlier versions',
    make: async () => {
      await put('T1', 'x', 'A');
      await put('T2', 'y', 'C');
      await change('y', 'B');
      await change('x', 'B');
    },
    project: ['older:y C T2', 'x B T1', 'y B T2'],
    owners: { T1: ['x B T1'], T2: ['older:y C T2', 'y B T2'] },
    opens: { x: 'B', y: 'B' },
  },
  {
    state: 'file name differs from the slug',
    make: async () => {
      await putFile('T1', 'handoff.md', 'A', 'long-name');
    },
    project: ['long-name A T1'],
    owners: { T1: ['long-name A T1'] },
    opens: { 'long-name': 'A', handoff: 'A' },
  },
  {
    state: 'known text under another file name',
    make: async () => {
      await put('T1', 'x', 'A');
      await addFile('T2', 'other.md', TEXT.A);
    },
    project: ['file A T2', 'x A T1'],
    owners: { T1: ['x A T1'], T2: ['file A T2', 'x A T2'] },
    opens: { x: 'A', other: null },
  },
  {
    state: 'renamed',
    make: async () => {
      await put('T1', 'x', 'A');
      await change('x', 'B');
      await rename('x', 'newx');
    },
    project: ['newx B T1', 'older:newx A T1'],
    owners: { T1: ['newx B T1', 'older:newx A T1'] },
    opens: { newx: 'B', x: 'B' },
  },
  {
    state: 'renamed, the row still has the old slug',
    make: async () => {
      await put('T1', 'x', 'A');
      await change('x', 'B');
      await rename('x', 'newx');
      run("UPDATE docs_attachments SET slug = 'x' WHERE slug = 'newx'");
    },
    project: ['newx B T1', 'older:newx A T1', 'x B T1'],
    owners: { T1: ['older:newx A T1', 'x B T1'] },
    opens: { newx: 'B', x: 'B' },
  },
  {
    state: 'removed',
    make: async () => {
      await putFile('T1', 'xfile.md', 'A', 'x');
      await change('x', 'B');
      await put('T1', 'y', 'C');
      await remove(await idOf('x', 'T1'), 'T1');
    },
    project: ['y C T1'],
    owners: { T1: ['y C T1'] },
    opens: { x: null, y: 'C', xfile: null },
  },
  {
    state: 'removed, but y has its text: x still opens, as nothing records the removal',
    make: async () => {
      const { attachmentId } = await put('T1', 'x', 'A');
      await put('T2', 'y', 'B');
      await change('x', 'B');
      await remove(attachmentId, 'T1');
    },
    project: ['x B T2', 'y B T2'],
    owners: { T1: [], T2: ['y B T2'] },
    opens: { x: 'B', y: 'B' },
  },
  {
    state: 'rows without history',
    make: async () => {
      await put('T1', 'x', 'A');
      await change('x', 'B');
      await put('T2', 'y', 'C');
      const native = getNativeTasksDb(env.tempDir);
      native?.exec('PRAGMA foreign_keys = OFF');
      for (const table of ['doc_heads', 'attachment_versions', 'doc_slug_aliases', 'attachments']) {
        native?.exec(`DELETE FROM conduit_${table}`);
      }
      native?.exec('PRAGMA foreign_keys = ON');
    },
    project: ['unnamed A T1', 'x B T1', 'y C T2'],
    owners: { T1: ['unnamed A T1', 'x B T1'], T2: ['y C T2'] },
    opens: { x: 'B', y: 'C' },
  },
  {
    state: 'a version without a row',
    make: async () => {
      const { attachmentId } = await put('T1', 'x', 'A');
      await change('x', 'B');
      run('DELETE FROM docs_attachment_refs WHERE attachment_id = ?', attachmentId);
      run('DELETE FROM docs_attachments WHERE id = ?', attachmentId);
      for (const name of ['x.md', 'Old Name.md']) await mirrorOnly('T1', name, TEXT.A);
    },
    project: ['file A T1', 'file A T1', 'x B T1'],
    owners: { T1: ['file A T1', 'file A T1', 'x B T1'] },
    opens: { x: 'B', 'old name': null },
  },
  {
    state: 'two owners have a file of one name: the row that comes first by its id decides',
    make: async () => {
      const first = await putFile('T1', 'handoff.md', 'A', 'x');
      const second = await putFile('T2', 'handoff.md', 'B', 'y');
      for (const [from, to] of [
        [first.attachmentId, 'b'],
        [second.attachmentId, 'a'],
      ] as const) {
        run('UPDATE docs_attachments SET id = ? WHERE id = ?', to, from);
        run('UPDATE docs_attachment_refs SET attachment_id = ? WHERE attachment_id = ?', to, from);
      }
    },
    project: ['x A T1', 'y B T2'],
    owners: { T1: ['x A T1'], T2: ['y B T2'] },
    opens: { x: 'A', y: 'B', handoff: 'B' },
  },
  {
    state: 'an earlier version from a file yielded its slug: the name of the file still opens',
    make: async () => {
      const { attachmentId } = await putFile('T1', 'research-van.md', 'A', 'spec-cut');
      await change('spec-cut', 'B');
      yieldSlug(attachmentId, 'spec-cut');
    },
    project: ['older:spec-cut A T1', 'spec-cut B T1'],
    owners: { T1: ['older:spec-cut A T1', 'spec-cut B T1'] },
    opens: { 'spec-cut': 'B', 'research-van': 'A' },
  },
  {
    state: 'words that fit a document and a file entry open the document',
    make: async () => {
      await putFile('T1', 'x.md', 'A', 'x');
      await mirrorOnly('__project__', 'research-text-a.md', TEXT.C);
    },
    project: ['file:research-text-a C __project__', 'x A T1'],
    owners: { T1: ['x A T1'], __project__: ['file:research-text-a C __project__'] },
    opens: { x: 'A', 'a text': 'A', 'research a': 'C', 'research-text-a': 'C' },
  },
];

it.each(STATES)('lists every document, and opens every name: $state', async ({
  make,
  project,
  owners,
  opens,
}) => {
  await make();
  expect(await rowsOf('--project')).toEqual(project);
  for (const [owner, rows] of Object.entries(owners)) {
    expect(await rowsOf('--task', owner), owner).toEqual(rows);
  }
  for (const [name, text] of Object.entries(opens)) {
    if (text === null) await expect(docs('fetch', name), name).rejects.toThrow('process.exit(4)');
    else expect(await docs('fetch', name), name).toMatchObject({ content: TEXT[text] });
  }
});

it('T16569: publish without a name takes such a renamed document, for each of its owners', async () => {
  const { current } = await renamedElsewhere();
  await createAttachmentStore().ref(current, 'task', 'T200', 'test', env.tempDir);
  for (const owner of ['T100', 'T200']) {
    for (const name of [[], ['pickup'], ['courier']]) {
      const to = `${[owner, ...name].join('-')}.md`;
      await docs('publish', ...name, '--for', owner, '--to', to);
      expect(readFileSync(join(env.tempDir, to), 'utf8')).toBe(PRINTER);
    }
  }
});

it('T16569: an earlier slug that another document uses now publishes that document', async () => {
  const { current } = await renamedElsewhere();
  const depot = '# Depot\n\nOpen until six.\n';
  await add('T100', 'depot', depot);
  // Another device gave the slug to its own document, so the renamed one's row yielded it.
  yieldSlug(current, 'courier');
  const native = getNativeTasksDb(env.tempDir);
  native?.exec("UPDATE conduit_attachments SET slug = 'courier' WHERE slug = 'depot'");
  native?.exec("UPDATE docs_attachments SET slug = 'courier' WHERE slug = 'depot'");

  await expect(docs('publish', '--for', 'T100', '--to', 'any.md')).rejects.toThrow();
  // The mocked exit throws into the command, which then prints a second envelope.
  const [reply] = stdout.join('').split('\n');
  const { error } = JSON.parse(reply ?? '{}') as {
    error: { codeName: string; details: { documents: string[] } };
  };
  expect(error.codeName).toBe('E_DOC_AMBIGUOUS');
  expect(error.details.documents).toEqual(['courier', 'pickup']);
  for (const [name, text] of [
    ['courier', depot],
    ['pickup', PRINTER],
  ] as const) {
    await docs('publish', name, '--for', 'T100', '--to', `${name}.md`);
    expect(readFileSync(join(env.tempDir, `${name}.md`), 'utf8')).toBe(text);
  }
});

it.each(STATES)('T16569: publishes by name the text that name opens: $state', async ({
  make,
  owners,
  opens,
}) => {
  await make();
  for (const [owner, rows] of Object.entries(owners)) {
    const names = rows.map((row) => row.split(' ')[0] ?? '').filter((name) => name in opens);
    for (const name of names) {
      const to = `${owner}-${name}.md`;
      await docs('publish', name, '--for', owner, '--to', to);
      expect(readFileSync(join(env.tempDir, to), 'utf8'), to).toBe(TEXT[opens[name] as Text]);
    }
  }
});

it('T16569: documents with one text share a row, and each name publishes its own document', async () => {
  await put('T1', 'x', 'A');
  await put('T1', 'y', 'A');
  await change('y', 'B');
  await put('T2', 'z', 'A');
  for (const [name, text] of [
    ['x', 'A'],
    ['y', 'B'],
    ['z', 'A'],
  ] as const) {
    await docs('publish', name, '--for', 'T1', '--to', `${name}.md`);
    expect(readFileSync(join(env.tempDir, `${name}.md`), 'utf8'), name).toBe(TEXT[text]);
  }
});
