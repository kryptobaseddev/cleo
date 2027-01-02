/**
 * Snapshot file-loss guard for known, content-addressed document bytes.
 *
 * A keyed inventory hash detects change, but cannot say whether one expected
 * blob disappeared while an unrelated file replaced its count. Compare the
 * actual named files of the last known snapshot against the extracted new
 * snapshot and the references in its own staged database. A removed reference
 * is not corruption; an extant reference with no surviving verified bytes is.
 *
 * Partial T16798 AC1. Unknown prior inventory, arbitrary plain-file warnings,
 * old/unrecognized reference layouts and missing databases are separate gates.
 */
import type { DatabaseSync } from 'node:sqlite';
import { openNativeDatabase, tableColumns } from '../store/sqlite-native.js';

export interface MissingSnapshotDocumentBlob {
  sha256: string;
  paths: string[];
  documents: string[];
}

/** A path whose exact name is a supported content-address, never a random file. */
export function blobAddress(relativePath: string): string | null {
  const modern = /^blobs\/blobs\/([0-9a-f]{64})$/.exec(relativePath);
  if (modern) return modern[1] ?? null;
  const legacy = /^attachments\/sha256\/([0-9a-f]{2})\/([0-9a-f]{62})(?:\.[^./]+)?$/.exec(
    relativePath,
  );
  if (legacy) return `${legacy[1]}${legacy[2]}`;
  const keep = /^attachments\/keep\/([0-9a-f]{2})\/([0-9a-f]{62})$/.exec(relativePath);
  return keep ? `${keep[1]}${keep[2]}` : null;
}

/** Index verified byte locations. The old state records 32 hex digest characters. */
function availableBlobs(files: ReadonlyMap<string, string>, prior: boolean): Map<string, string[]> {
  const bySha = new Map<string, string[]>();
  for (const [file, digest] of files) {
    const sha = blobAddress(file);
    if (sha === null || (file.startsWith('attachments/keep/') && files.has(`${file}.tomb`)))
      continue;
    // Blob files use the raw SHA-256, unlike relocation-aware config digests.
    if (digest !== sha && (!prior || digest !== sha.slice(0, 32))) continue;
    const paths = bySha.get(sha) ?? [];
    paths.push(file);
    bySha.set(sha, paths);
  }
  return bySha;
}

function hasColumns(db: DatabaseSync, table: string, wanted: readonly string[]): boolean {
  const names = new Set(tableColumns(db, table).map((c) => c.name));
  return wanted.every((name) => names.has(name));
}

function attachmentNamesBytes(json: string): boolean {
  try {
    const attachment: unknown = JSON.parse(json);
    if (typeof attachment !== 'object' || attachment === null || !('kind' in attachment))
      return false;
    return attachment.kind === 'blob' || attachment.kind === 'local-file';
  } catch {
    return false;
  }
}

/** The documents of a snapshot's own database that refer to a content hash `wanted` picks. Read-only. */
function referencesTo(
  snapshotDbPath: string,
  wanted: (sha256: string) => boolean,
): Map<string, Set<string>> {
  const documents = new Map<string, Set<string>>();
  const record = (sha: string, label: string): void => {
    const labels = documents.get(sha) ?? new Set<string>();
    labels.add(label);
    documents.set(sha, labels);
  };
  const db = openNativeDatabase(snapshotDbPath, { readonly: true, enableWal: false });
  try {
    if (hasColumns(db, 'docs_attachments', ['id', 'sha256', 'slug', 'attachment_json'])) {
      const rows = db
        .prepare('SELECT id, sha256, slug, attachment_json FROM docs_attachments')
        .iterate() as Iterable<{
        id: string;
        sha256: string;
        slug: string | null;
        attachment_json: string;
      }>;
      for (const row of rows) {
        if (wanted(row.sha256) && attachmentNamesBytes(row.attachment_json))
          record(row.sha256, row.slug ?? row.id);
      }
    }
    if (hasColumns(db, 'conduit_attachment_versions', ['id', 'slug', 'content_hash'])) {
      // Include earlier versions, not only the current head. A newer doc
      // version does not authorize deletion of still-referenced history. The
      // content hash names the bytes, whatever layout the storage key has.
      const rows = db
        .prepare('SELECT id, slug, content_hash FROM conduit_attachment_versions')
        .iterate() as Iterable<{
        id: string;
        slug: string | null;
        content_hash: string;
      }>;
      for (const row of rows) {
        if (wanted(row.content_hash))
          record(row.content_hash, `${row.slug ?? 'document'} (version ${row.id})`);
      }
    }
  } finally {
    db.close();
  }
  return documents;
}

/**
 * Identify previously present document blobs that the new snapshot still
 * references and cannot supply. Database access is read-only; the caller passes
 * the extracted snapshot's primary store, NOT a live changing database.
 *
 * A verified byte copy at an equivalent supported content-addressed path
 * preserves the content, so migration from legacy to modern is not flagged.
 * File count is deliberately irrelevant. The current reference must still
 * exist; authoritative deletion of the reference is not refused here.
 */
export function missingSnapshotDocumentBlobs(
  snapshotDbPath: string,
  previous: Readonly<Record<string, string>> | undefined,
  files: ReadonlyMap<string, string>,
): MissingSnapshotDocumentBlob[] {
  if (previous === undefined) return [];
  const old = availableBlobs(new Map(Object.entries(previous)), true);
  const current = availableBlobs(files, false);
  const lost = new Map([...old].filter(([sha]) => !current.has(sha)));
  if (lost.size === 0) return [];
  return [...referencesTo(snapshotDbPath, (sha) => lost.has(sha))]
    .map(([sha256, labels]) => ({
      sha256,
      paths: [...(lost.get(sha256) ?? [])].sort(),
      documents: [...labels].sort(),
    }))
    .sort((a, b) => a.sha256.localeCompare(b.sha256));
}

/**
 * The content hashes a snapshot's documents refer to and the snapshot has no
 * verified bytes for, whether or not any snapshot ever had them (T16798).
 *
 * @param snapshotDbPath - The extracted snapshot's `cleo.db`. Read-only.
 * @param files - Its plain files with their digests.
 * @returns The content hashes, sorted.
 */
export function documentBlobsWithoutBytes(
  snapshotDbPath: string,
  files: ReadonlyMap<string, string>,
): string[] {
  const current = availableBlobs(files, false);
  return [
    ...referencesTo(
      snapshotDbPath,
      (sha) => /^[0-9a-f]{64}$/.test(sha) && !current.has(sha),
    ).keys(),
  ].sort();
}
