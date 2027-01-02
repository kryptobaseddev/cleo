/**
 * What this store knows about the bytes of synced docs, without the cloud client: the legs that
 * move them are in `cloud/doc-bytes.ts`.
 *
 * @task T16919
 */

import type { DatabaseSync } from 'node:sqlite';

/**
 * Whether the text of a doc is still on its way to this computer: another one put the row on the
 * stream, and its bytes were never here. A doc made or changed here, or one whose bytes were sent or
 * received before, is not: those bytes are lost, not late.
 *
 * @param db - The project store.
 * @param sha256 - The doc's content address.
 * @returns True when a later sync brings the text.
 * @task T16919
 */
export function docBytesOnTheirWay(db: DatabaseSync, sha256: string): boolean {
  const tables = db
    .prepare(
      "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('_sync_meta', '_sync_row_meta')",
    )
    .get() as { n: number };
  if (tables.n < 2) return false;
  const had = db
    .prepare("SELECT 1 FROM _sync_meta WHERE key LIKE 'doc_bytes_sent:%' AND key LIKE ?")
    .get(`%:${sha256}`);
  if (had !== undefined) return false;
  return (
    db
      .prepare(
        `SELECT 1 FROM docs_attachments d JOIN _sync_row_meta m ON m.tbl = 'docs_attachments' AND m.uid = d.uid
          WHERE d.sha256 = ? AND m.deleted = 0 AND m.sent = 0`,
      )
      .get(sha256) !== undefined
  );
}
