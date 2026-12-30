/**
 * What a handshake has brought to the server so far (T16504): its pages, and
 * the digest last sent of each row, conflict and file. Kept by handshake id and
 * server epoch, so another handshake starts from nothing.
 *
 * A page is stored before it is sent. Until its answer is stored nobody knows
 * whether the server has it, so its entries keep their keys and lose their
 * digests ({@link forgetUnanswered}): they go up again, whatever became of it.
 *
 * @task T16504
 * @module store/sync/upload-progress
 */

import type { DatabaseSync } from 'node:sqlite';
import { SYNC_CATALOG } from './merge/sync-catalog.js';
import { ReadableStepError, recordComparison } from './readable-stream.js';
import { hasTable } from './schema.js';
import type { SentBefore, UploadPage } from './upload-read.js';

/** The handshake the progress belongs to. */
export interface UploadAt {
  readonly epoch: string;
  readonly handshakeId: string;
}

/** The entry of a conflict the server knows as settled: from then on as if never sent. */
const SETTLED = 'settled';
/** An entry whose last page has no answer. */
const UNKNOWN = '';

function inOneStep(db: DatabaseSync, step: () => void): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    step();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** How many pages the server has. They are numbered from 0 without a gap, so this is the next number. */
function storedPages(db: DatabaseSync, at: UploadAt): number {
  return Number(
    db
      .prepare(
        'SELECT count(*) AS n FROM _sync_readable_upload WHERE handshake_id = ? AND epoch = ? AND stored_at IS NOT NULL',
      )
      .get(at.handshakeId, at.epoch)?.n,
  );
}

/**
 * Send again what an unanswered page held. Before each reading.
 *
 * @param db - The store.
 * @param at - The handshake.
 */
export function forgetUnanswered(db: DatabaseSync, at: UploadAt): void {
  db.prepare(
    `UPDATE _sync_readable_upload_item SET digest = '${UNKNOWN}'
      WHERE handshake_id = ? AND epoch = ? AND page >= ?`,
  ).run(at.handshakeId, at.epoch, storedPages(db, at));
}

/**
 * What the reader leaves out because the server has it.
 *
 * @param db - The store.
 * @param at - The handshake.
 * @returns The pages and digests so far.
 */
export function sentBefore(db: DatabaseSync, at: UploadAt): SentBefore {
  const item = db.prepare(
    `SELECT digest FROM _sync_readable_upload_item
      WHERE handshake_id = ? AND epoch = ? AND stream = ? AND kind = ? AND tbl = ? AND key = ?`,
  );
  const digest = (stream: string, kind: string, tbl: string, key: string): string | undefined => {
    const found = item.get(at.handshakeId, at.epoch, stream, kind, tbl, key)?.digest;
    return typeof found === 'string' ? found : undefined;
  };
  return {
    pages: storedPages(db, at),
    highest(stream, table) {
      const sent = digest(stream, 'highest', table, '');
      return sent ? Number(sent) : undefined;
    },
    cutoff: (stream, table) => digest(stream, 'cutoff', table, '') || undefined,
    row(stream, table, uid) {
      const sent = digest(stream, 'row', table, uid);
      if (sent === undefined) return undefined;
      const [rows = '', merge = ''] = sent.split('.');
      return { rows, merge };
    },
    conflict(stream, conflictId) {
      const sent = digest(stream, 'conflict', '', conflictId);
      return sent === SETTLED ? undefined : sent;
    },
  };
}

/**
 * Store a page before it is sent. An earlier comparison counts no more.
 *
 * @param db - The store, outside a transaction.
 * @param at - The handshake.
 * @param streams - The streams of the handshake.
 * @param n - The number of the page.
 * @param sha256 - The hash of its items.
 * @param page - The page.
 */
export function intendPage(
  db: DatabaseSync,
  at: UploadAt,
  streams: readonly string[],
  n: number,
  sha256: string,
  page: UploadPage,
): void {
  const { rows, conflicts, cutoffs, highest } = page.items;
  inOneStep(db, () => {
    recordComparison(db, streams, at.handshakeId, null);
    db.prepare(
      `INSERT INTO _sync_readable_upload (handshake_id, epoch, page, sha256) VALUES (?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET sha256 = excluded.sha256`,
    ).run(at.handshakeId, at.epoch, n, sha256);
    const put = db.prepare(
      `INSERT INTO _sync_readable_upload_item
         (handshake_id, epoch, stream, kind, tbl, key, digest, page) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET digest = excluded.digest, page = excluded.page`,
    );
    const entry = (kind: string, tbl: string, key: string, digest: string) =>
      put.run(at.handshakeId, at.epoch, page.stream, kind, tbl, key, digest, n);
    for (const [tbl, n] of Object.entries(highest)) entry('highest', tbl, '', String(n));
    for (const { tbl, cutoffHlc } of cutoffs) entry('cutoff', tbl, '', cutoffHlc);
    rows.forEach((row, i) => {
      const digests = page.rowDigests[i];
      entry('row', row.tbl, row.uid, digests ? `${digests.rows}.${digests.merge}` : UNKNOWN);
    });
    conflicts.forEach((c, i) => {
      entry(
        'conflict',
        '',
        c.conflictId,
        c.resolved ? SETTLED : (page.conflictDigests[i] ?? UNKNOWN),
      );
    });
  });
}

/**
 * Store that the server has page `n`.
 *
 * @param db - The store, outside a transaction.
 * @param at - The handshake.
 * @param n - The number of the page.
 * @param sha256 - The hash that was sent. Null when the server has an earlier
 *   text under this number: the entries then go up again under the next one.
 * @throws {ReadableStepError} When another process sent something else meanwhile.
 */
export function pageArrived(
  db: DatabaseSync,
  at: UploadAt,
  n: number,
  sha256: string | null,
): void {
  inOneStep(db, () => {
    const { changes } = db
      .prepare(
        `UPDATE _sync_readable_upload SET stored_at = ?
          WHERE handshake_id = ? AND epoch = ? AND page = ? AND sha256 = coalesce(?, sha256)`,
      )
      .run(new Date().toISOString(), at.handshakeId, at.epoch, n, sha256);
    if (Number(changes) !== 1) {
      // @sync-invariant none:local-only this device's own upload progress; no synced row is involved
      throw new ReadableStepError('this store', 'upload', 'another process is uploading it too');
    }
    if (sha256 === null) {
      db.prepare(
        `UPDATE _sync_readable_upload_item SET digest = '${UNKNOWN}'
          WHERE handshake_id = ? AND epoch = ? AND page = ?`,
      ).run(at.handshakeId, at.epoch, n);
    }
  });
}

/** A file that a row on the server names and that is not known to be there. */
export interface NamedFile {
  readonly stream: string;
  readonly sha256: string;
}

/**
 * The files of uploaded rows that the server is not known to have, from every
 * table whose rows name one. A file that two rows name goes up once.
 *
 * @param db - The store.
 * @param at - The handshake.
 * @returns The files, by hash.
 */
export function filesToSend(db: DatabaseSync, at: UploadAt): NamedFile[] {
  const files = new Map<string, NamedFile>();
  for (const [table, facts] of Object.entries(SYNC_CATALOG.project)) {
    if (facts.sync !== 'rows' || !facts.file || !hasTable(db, table)) continue;
    const named = db
      .prepare(
        `SELECT DISTINCT i.stream, d."${facts.file.sha256}" AS sha256
           FROM _sync_readable_upload_item i JOIN main."${table}" d ON d.uid = i.key
          WHERE i.handshake_id = ? AND i.epoch = ? AND i.kind = 'row' AND i.tbl = ?
            AND NOT EXISTS (
              SELECT 1 FROM _sync_readable_upload_item f
               WHERE f.handshake_id = i.handshake_id AND f.epoch = i.epoch AND f.stream = i.stream
                 AND f.kind = 'file' AND f.key = d."${facts.file.sha256}")`,
      )
      .all(at.handshakeId, at.epoch, table);
    for (const f of named) {
      const file = { stream: String(f.stream), sha256: String(f.sha256) };
      files.set(`${file.stream} ${file.sha256}`, file);
    }
  }
  return [...files.values()].sort((a, b) => (a.sha256 < b.sha256 ? -1 : 1));
}

/**
 * Store that the server has these files.
 *
 * @param db - The store, outside a transaction.
 * @param at - The handshake.
 * @param files - The files.
 */
export function filesStored(db: DatabaseSync, at: UploadAt, files: readonly NamedFile[]): void {
  inOneStep(db, () => {
    const put = db.prepare(
      `INSERT INTO _sync_readable_upload_item (handshake_id, epoch, stream, kind, tbl, key, digest)
       VALUES (?, ?, ?, 'file', '', ?, ?) ON CONFLICT DO NOTHING`,
    );
    for (const { stream, sha256 } of files)
      put.run(at.handshakeId, at.epoch, stream, sha256, sha256);
  });
}

/**
 * Offer every file again: the server says that some are missing.
 *
 * @param db - The store.
 * @param at - The handshake.
 */
export function forgetFiles(db: DatabaseSync, at: UploadAt): void {
  db.prepare(
    "DELETE FROM _sync_readable_upload_item WHERE handshake_id = ? AND epoch = ? AND kind = 'file'",
  ).run(at.handshakeId, at.epoch);
}
