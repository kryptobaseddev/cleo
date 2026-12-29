/**
 * T16080: a graph projection that failed after `cleo docs update` is on the printed reply,
 * and `docs remove` by content hash can be repeated to finish a failed graph step.
 *
 * @task T16080
 */
import { createHash } from 'node:crypto';
import { readAuditLog } from '@cleocode/core/docs/docs-audit';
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
