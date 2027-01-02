/** Isolated, read-only snapshot identity checks (T16798 AC1, partial). */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { vaultFilesEntry } from '../../store/vault-manifest.js';
import { missingSnapshotDocumentBlobs } from '../snapshot-file-loss.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const oldSha = sha('old synthetic document bytes');
const newSha = sha('unrelated new synthetic file');
const oldPath = `blobs/blobs/${oldSha}`;
const newPath = `blobs/blobs/${newSha}`;
const recorded = { [oldPath]: oldSha.slice(0, 32) };
let work: string;
let dbPath: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'snapshot-blob-loss-'));
  dbPath = join(work, 'snapshot.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE docs_attachments (id TEXT, sha256 TEXT, slug TEXT, attachment_json TEXT);
      CREATE TABLE conduit_attachment_versions (id TEXT, slug TEXT, storage_key TEXT, content_hash TEXT);
    `);
    db.prepare('INSERT INTO docs_attachments VALUES (?, ?, ?, ?)').run(
      'doc-1',
      oldSha,
      'synthetic-guide',
      JSON.stringify({ kind: 'blob' }),
    );
    db.prepare('INSERT INTO conduit_attachment_versions VALUES (?, ?, ?, ?)').run(
      'v-old',
      'synthetic-history',
      `sha256:${oldSha}`,
      oldSha,
    );
  } finally {
    db.close();
  }
});

afterEach(() => rmSync(work, { recursive: true, force: true }));

describe('known referenced snapshot blob loss', () => {
  it('names old referenced bytes lost while one unrelated new file preserves the count', () => {
    const key = Buffer.alloc(32, 7);
    const before = vaultFilesEntry([{ relPath: oldPath, sha256: oldSha }], key);
    const after = vaultFilesEntry([{ relPath: newPath, sha256: newSha }], key);
    expect(before.rows).toBe(after.rows);
    expect(before.hash).not.toBe(after.hash);
    const missing = missingSnapshotDocumentBlobs(dbPath, recorded, new Map([[newPath, newSha]]));
    expect(missing).toEqual([
      {
        sha256: oldSha,
        paths: [oldPath],
        documents: ['synthetic-guide', 'synthetic-history (version v-old)'],
      },
    ]);
  });

  it('still protects an earlier document version after its current attachment reference changes', () => {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare('UPDATE docs_attachments SET sha256 = ?').run(newSha);
    } finally {
      db.close();
    }
    expect(missingSnapshotDocumentBlobs(dbPath, recorded, new Map([[newPath, newSha]]))).toEqual([
      {
        sha256: oldSha,
        paths: [oldPath],
        documents: ['synthetic-history (version v-old)'],
      },
    ]);
  });

  it('protects a version whose storage key has the path layout of `docs update`', () => {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('DELETE FROM docs_attachments');
      db.prepare('UPDATE conduit_attachment_versions SET storage_key = ?').run(
        `${oldSha.slice(0, 2)}/${oldSha.slice(2)}.md`,
      );
    } finally {
      db.close();
    }
    expect(
      missingSnapshotDocumentBlobs(dbPath, recorded, new Map([[newPath, newSha]])),
    ).toMatchObject([{ sha256: oldSha, documents: ['synthetic-history (version v-old)'] }]);
  });

  it('does not block removal when the staged snapshot no longer has a byte reference', () => {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('DELETE FROM docs_attachments; DELETE FROM conduit_attachment_versions;');
    } finally {
      db.close();
    }
    expect(missingSnapshotDocumentBlobs(dbPath, recorded, new Map([[newPath, newSha]]))).toEqual(
      [],
    );
  });

  it('accepts a verified equivalent content-addressed byte copy, but not a wrong digest', () => {
    const legacy = `attachments/sha256/${oldSha.slice(0, 2)}/${oldSha.slice(2)}.md`;
    expect(missingSnapshotDocumentBlobs(dbPath, recorded, new Map([[legacy, oldSha]]))).toEqual([]);
    expect(
      missingSnapshotDocumentBlobs(dbPath, recorded, new Map([[oldPath, newSha]])),
    ).toHaveLength(1);
    // Same bytes at an arbitrary unrelated path are not a supported blob source.
    expect(
      missingSnapshotDocumentBlobs(dbPath, recorded, new Map([['unrelated.md', oldSha]])),
    ).toHaveLength(1);
    const keep = `attachments/keep/${oldSha.slice(0, 2)}/${oldSha.slice(2)}`;
    expect(
      missingSnapshotDocumentBlobs(
        dbPath,
        recorded,
        new Map([
          [keep, oldSha],
          [`${keep}.tomb`, newSha],
        ]),
      ),
    ).toHaveLength(1);
  });

  it('does not claim prior inventory comparison when it was not recorded', () => {
    expect(missingSnapshotDocumentBlobs(dbPath, undefined, new Map())).toEqual([]);
  });
});
