/**
 * Which files of the last snapshot are missing, by name (T16798).
 *
 * @task T16798
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { forgetRemovedFiles, noteRemovedFiles, readRemovedFiles } from '../blob-keep.js';
import { documentsByContent, missingFromSnapshot, namedByFolder } from '../snapshot-files.js';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const blob = (sha: string): string => `blobs/blobs/${sha}`;
const legacy = (sha: string): string => `attachments/sha256/${sha.slice(0, 2)}/${sha.slice(2)}.md`;
const keep = (sha: string): string => `attachments/keep/${sha.slice(0, 2)}/${sha.slice(2)}`;
const many = (folder: string, n: number): string[] =>
  Array.from({ length: n }, (_, i) => `${folder}/f${i}.md`);

const compare = (
  known: string[],
  now: string[],
  o: { documents?: Record<string, string>; removed?: string[] } = {},
) =>
  missingFromSnapshot({
    known,
    now: new Set(now),
    documentOf: (sha) => o.documents?.[sha] ?? null,
    removed: new Set(o.removed),
  });

describe('missingFromSnapshot (T16798)', () => {
  it('names a lost document although a new file makes the count the same', () => {
    expect(
      compare([blob(A), 'x/one.md'], ['x/one.md', 'x/two.md'], { documents: { [A]: 'guide' } }),
    ).toMatchObject({
      referred: [{ path: blob(A), document: 'guide' }],
      other: [],
      large: null,
    });
  });

  it('bytes that lie in another place of the store are not lost', () => {
    const o = { documents: { [A]: 'guide' } };
    for (const left of [blob(A), legacy(A), keep(A)]) {
      expect(compare([blob(A), legacy(A), keep(A)], [left], o)).toMatchObject({
        referred: [],
        other: [],
        large: null,
      });
    }
    // One document, whatever number of places held it.
    const lost = compare([blob(A), legacy(A), keep(A)], [], o);
    expect(lost.referred).toHaveLength(1);
    expect(lost.paths).toHaveLength(3);
  });

  it('bytes nothing refers to, and a removal mark, are no lost document', () => {
    expect(compare([blob(B), `${keep(B)}.tomb`], [])).toMatchObject({
      referred: [],
      other: [blob(B)],
      large: null,
    });
  });

  it('a file a CLEO command removed is not missing, but a document is, whoever removed it', () => {
    const known = [blob(A), 'notes/a.md'];
    expect(compare(known, [], { removed: known, documents: { [A]: 'guide' } })).toMatchObject({
      referred: [{ path: blob(A), document: 'guide' }],
      other: [],
      large: null,
    });
  });

  it('more than a fifth of the files, or a whole folder, is a large loss; a few files never are', () => {
    const notes = many('notes', 50);
    expect(compare(notes, notes.slice(10)).large).toBeNull();
    expect(compare(notes, notes.slice(11)).large).toBe('11 of 50 files');
    const small = many('small', 10);
    const known = [...many('big', 200), ...small];
    expect(compare(known, many('big', 200)).large).toBe('the whole folder small (10 files)');
    expect(compare(known, many('big', 200), { removed: small })).toMatchObject({
      referred: [],
      other: [],
      large: null,
    });
    expect(compare(many('tiny', 3), []).large).toBeNull();
  });

  it('names files by folder and count, with up to ten names', () => {
    expect(namedByFolder(['a/1', 'a/2', 'b.md'])).toBe('a: 2 (a/1, a/2); .: 1 (b.md)');
    const text = namedByFolder([...many('a', 12), 'b/x']);
    expect(text).toContain('a: 12 (');
    expect(text).toContain(', …)');
    expect(text.match(/f\d+\.md/g)).toHaveLength(10);
    expect(text).toContain('b: 1');
  });
});

describe('what the store knows (T16798)', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  it('finds the document of current bytes and of a version it still lists', () => {
    const db = new DatabaseSync(':memory:');
    expect(documentsByContent(db)(A)).toBeNull();
    db.exec(`CREATE TABLE docs_attachments (id TEXT, slug TEXT, sha256 TEXT);
      CREATE TABLE conduit_attachments (uid TEXT, slug TEXT);
      CREATE TABLE conduit_attachment_versions (id TEXT, attachment_uid TEXT, slug TEXT, version_number INTEGER, content_hash TEXT);
      INSERT INTO docs_attachments VALUES ('d1', 'guide', '${A}');
      INSERT INTO conduit_attachments VALUES ('u1', 'guide');
      INSERT INTO conduit_attachment_versions VALUES ('v1', 'u1', NULL, 3, '${B}');`);
    const of = documentsByContent(db);
    expect([of(A), of(B), of('c'.repeat(64))]).toEqual(['guide', 'guide, version 3', null]);
    db.close();
  });

  it('keeps what CLEO commands removed until a snapshot is stored', () => {
    dir = mkdtempSync(join(tmpdir(), 'cleo-removed-'));
    expect(readRemovedFiles(dir).size).toBe(0);
    noteRemovedFiles(dir, [join(dir, 'a', 'x.md')]);
    noteRemovedFiles(dir, [join(dir, 'b.md')]);
    expect([...readRemovedFiles(dir)]).toEqual(['a/x.md', 'b.md']);
    forgetRemovedFiles(dir);
    expect(readRemovedFiles(dir).size).toBe(0);
  });
});
