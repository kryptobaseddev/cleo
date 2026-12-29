import { createHash } from 'node:crypto';
import { link, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { readTaskPack, writeTaskPack } from '../task-pack.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, link: vi.fn(fs.link) };
});

let env: TestDbEnv;
let path: string;
const task = 'T9647';

beforeEach(async () => {
  env = await createTestDb();
  path = join(env.tempDir, 'notes.zst');
});

afterEach(async () => env.cleanup());

async function put(slug: string, content: string, mime = 'text/markdown', owner = task) {
  const bytes = Buffer.from(content);
  await createAttachmentStore().put(
    bytes,
    { kind: 'blob', storageKey: '', mime, size: bytes.byteLength },
    'task',
    owner,
    'pack-test',
    env.tempDir,
    { slug, type: 'note' },
  );
}

it('retrieves exact selected bytes and verifies indexed hits without inflating unrelated frames', async () => {
  const markdown = '\uFEFF# Orchard 🍐\r\n\r\n[[fruit-page]]\r\nמטע · 園 · e\u0301\r\n';
  const html =
    '<!doctype html>\n<button>sélectionner</button>\n' +
    '<tr><td>fruit</td></tr>\n'.repeat(4000) +
    'Harvest at dusk';
  await put('guide', markdown);
  await put('fruit-page', html, 'text/html');
  await put('other', 'Private note', 'text/plain', 'T999');
  const saved = await writeTaskPack(env.tempDir, task, path);
  expect(saved.documents).toBe(2);
  expect(saved.sourceBytes).toBe(Buffer.byteLength(html + markdown));
  expect(saved.packedBytes).toBe((await stat(path)).size);
  expect(saved.packedBytes).toBeLessThan(saved.sourceBytes);
  if (process.platform !== 'win32') expect((await stat(path)).mode & 0o077).toBe(0);
  await expect(writeTaskPack(env.tempDir, task, path)).rejects.toMatchObject({ code: 'EEXIST' });
  await expect(readTaskPack(path, 'T999')).rejects.toThrow();
  await expect(readTaskPack(path, task, 'other')).rejects.toThrow();
  const list = await readTaskPack(path, task);
  expect(list.decoded).toBe(0);
  expect(list.hits.map((h) => h.slug).sort()).toEqual(['fruit-page', 'guide']);
  for (const [slug, source] of [
    ['guide', markdown],
    ['fruit-page', html],
  ]) {
    const result = await readTaskPack(path, task, slug);
    expect(result.decoded).toBe(1);
    expect(result.hits).toMatchObject([
      { slug, content: source, sha256: createHash('sha256').update(source).digest('hex') },
    ]);
  }
  for (const term of [
    '🍐',
    '園',
    'e\u0301',
    '\r\nמטע',
    '[[fruit-page]]',
    'H',
    'Harvest at dusk',
    'HARVEST',
    'fruit',
    '</td>\n',
    'Private note',
  ]) {
    const result = await readTaskPack(path, task, undefined, term);
    const expected = [
      markdown.includes(term) && 'guide',
      html.includes(term) && 'fruit-page',
    ].filter(Boolean);
    expect(result.hits.map((h) => h.slug).sort()).toEqual(expected.sort());
  }
  expect((await readTaskPack(path, task, undefined, 'Harvest at dusk')).decoded).toBe(1);
});

it('can save where hard links are unavailable without clobbering an existing file', async () => {
  await put('guide', '# Test');
  const unsupported = Object.assign(new Error('links unsupported'), { code: 'ENOTSUP' });
  vi.mocked(link).mockRejectedValueOnce(unsupported);
  await writeTaskPack(env.tempDir, task, path);
  const original = await readFile(path);
  vi.mocked(link).mockRejectedValueOnce(unsupported);
  await expect(writeTaskPack(env.tempDir, task, path)).rejects.toMatchObject({ code: 'EEXIST' });
  expect(await readFile(path)).toEqual(original);
  expect((await readTaskPack(path, task, 'guide')).hits).toMatchObject([{ content: '# Test' }]);
});

it('fails closed on a damaged frame, directory or truncated file and leaves no pack on empty export', async () => {
  await expect(writeTaskPack(env.tempDir, task, path)).rejects.toThrow();
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  await put('guide', 'An exact string.');
  await writeTaskPack(env.tempDir, task, path);
  const good = await readFile(path);
  for (const position of [0, good.length - 45, good.length - 1]) {
    const bad = Buffer.from(good);
    bad[position] ^= 1;
    await writeFile(path, bad);
    await expect(readTaskPack(path, task, 'guide')).rejects.toThrow();
  }
  await writeFile(path, good.subarray(0, 10));
  await expect(readTaskPack(path, task)).rejects.toThrow();
});
