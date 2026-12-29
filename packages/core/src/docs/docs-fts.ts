/**
 * Full-text index over the docs store (T14197).
 *
 * `memory find --docs` ranked every doc body per query with n-gram
 * similarity (`searchAllProjectDocs`): about 3.5 s on a 3,312-doc store, so
 * docs stayed an opt-in source. This index lives in the project `cleo.db`:
 * one row per slugged text doc (the slug's current body, superseded docs
 * included, so a match on one can surface its current doc), ranked by BM25.
 *
 * Two tables, rowid for rowid: `docs_fts`, a contentless FTS5 table (title
 * and body are tokenized, not stored a second time), and `docs_fts_rows`,
 * which names the slug and sha256 each rowid holds. FTS5's
 * `contentless_unindexed` would keep those in one table, but dropping such a
 * table leaves its `_content` shadow behind (SQLite 3.51 to 3.54), which can
 * neither be dropped nor let the table be created again: a lost index could
 * never be rebuilt.
 *
 * The index is derived: it holds nothing the store cannot rebuild, and both
 * tables are classified `derived` (Gate A, never synced). {@link syncDocsFts} keeps it in
 * step by diffing the slug → sha256 map of `attachments` against the index
 * and re-reading only the bodies that changed. The docs mutations (add,
 * update, supersede, remove, merge, import) call it after they succeed, and
 * every search calls it first, so rows another writer or device added are
 * picked up too. A missing table is created and filled from the store by the
 * same diff.
 *
 * @task T14197
 * @epic T14106
 */

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CatalogDoc,
  CatalogFilter,
  DocChange,
  DocChanges,
} from '@cleocode/contracts/docs-library.js';
import { resolveCleoDir } from '../paths.js';
import { readVerifiedBlobBytes } from '../store/blob-keep.js';
import { loadNodeSqliteDrizzle } from '../store/drizzle-node-sqlite.js';
import { bindTasksDomain } from '../store/sqlite.js';
import type { DocRef } from './slug-rename.js';

/** The FTS5 table (project `cleo.db`, class `derived`). */
export const DOCS_FTS_TABLE = 'docs_fts';

/** The slug and sha256 each `docs_fts` rowid holds (class `derived`). */
export const DOCS_FTS_ROWS_TABLE = 'docs_fts_rows';

/** Bytes of a doc body indexed (the n-gram search read the same window). */
export const DOCS_FTS_MAX_BYTES = 64 * 1024;

/** BM25 column weights: the title outweighs the body. */
const BM25_WEIGHTS = '4.0, 1.0';

/**
 * How long a search waits for the write lock before it gives up syncing and
 * reads the index as it is: a read never blocks behind another writer.
 */
export const DOCS_FTS_READ_BUSY_TIMEOUT_MS = 250;

/** What one {@link syncDocsFts} did. */
export interface DocsFtsSync {
  /** False when this SQLite build has no FTS5 (the caller falls back). */
  readonly available: boolean;
  /** Docs (re)indexed. */
  readonly indexed: number;
  /** Index rows removed (doc gone, renamed or re-versioned). */
  readonly removed: number;
  /** Docs in the index afterwards. */
  readonly total: number;
}

function catalogOf(refs: DocRef[]) {
  const docs = new Map<string, CatalogDoc>();
  for (const ref of refs) {
    const mime = textAttachmentMime(ref.row.attachmentJson);
    if (mime) docs.set(ref.slug, describe(ref, mime));
  }
  return docs;
}

function describe(ref: DocRef, mime: string): CatalogDoc {
  return {
    docUid: ref.docUid,
    versionUid: ref.headVersionUid,
    slug: ref.slug,
    sha256: ref.sha256,
    summary: ref.meta.summary,
    kind: ref.meta.docType ?? ref.ownRow.type,
    status: ref.meta.lifecycleStatus ?? ref.ownRow.lifecycleStatus,
    page: ref.slug.endsWith('-page') || mime.split(';')[0] === 'text/html',
  };
}

// SQLite data_version covers peer commits, total_changes our own writes, and
// schema_version local DDL. Never publish an in-flight or partial scan.
const catalogs = new WeakMap<
  DatabaseSync,
  { root: string; stamp: string; docs: Map<string, CatalogDoc>; indexed: boolean }
>();

function stamp(db: DatabaseSync): string {
  const row = db
    .prepare(
      "SELECT printf('%lld:%lld:%lld',total_changes(),data_version,schema_version) AS revision FROM pragma_data_version, pragma_schema_version",
    )
    .get();
  return String(row?.revision);
}

function currentCatalog(root: string, db: DatabaseSync) {
  const saved = catalogs.get(db);
  if (!db.isTransaction && saved?.root === root && saved.stamp === stamp(db)) return saved;
  return undefined;
}

/** Whether an attachment's JSON describes text the index should read. */
export function isTextAttachment(attachmentJson: string): boolean {
  return textAttachmentMime(attachmentJson) !== null;
}

/** Resolve the text media type without treating binary blobs or URLs as editor input. */
export function textAttachmentMime(attachmentJson: string): string | null {
  let parsed: { kind?: unknown; mime?: unknown };
  try {
    parsed = JSON.parse(attachmentJson) as { kind?: unknown; mime?: unknown };
  } catch {
    return null;
  }
  const mime =
    parsed?.kind === 'blob'
      ? parsed.mime
      : parsed?.kind === 'local-file'
        ? (parsed.mime ?? 'text/plain')
        : null;
  if (typeof mime !== 'string') return null;
  return mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/yaml' ||
    mime === 'application/x-yaml'
    ? mime
    : null;
}

/** Whether a table exists. */
function tableExists(native: DatabaseSync, name: string): boolean {
  return (
    native
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== undefined
  );
}

/** Whether both index tables exist. */
function indexExists(native: DatabaseSync): boolean {
  return tableExists(native, DOCS_FTS_TABLE) && tableExists(native, DOCS_FTS_ROWS_TABLE);
}

/**
 * Create the index when either table is missing, dropping the other so the
 * pair always starts empty together; false when FTS5 is not compiled in or
 * the store cannot be written now.
 */
function ensureIndex(native: DatabaseSync): boolean {
  if (indexExists(native)) return true;
  native.exec('SAVEPOINT docs_fts_create');
  try {
    native.exec(`DROP TABLE IF EXISTS ${DOCS_FTS_TABLE}`);
    native.exec(`DROP TABLE IF EXISTS ${DOCS_FTS_ROWS_TABLE}`);
    // Literal names: Gate A pins this runtime DDL (table-classification-gate.test.ts).
    native.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(title, body, content='', " +
        "contentless_delete=1, tokenize='porter unicode61')",
    );
    native.exec(
      'CREATE TABLE IF NOT EXISTS docs_fts_rows (' +
        'rowid INTEGER PRIMARY KEY, slug TEXT NOT NULL, sha256 TEXT NOT NULL)',
    );
    native.exec('RELEASE docs_fts_create');
    return true;
  } catch {
    native.exec('ROLLBACK TO docs_fts_create');
    native.exec('RELEASE docs_fts_create');
    return false;
  }
}

/**
 * Bring the docs index in step with the store: index every slugged text doc
 * whose body the index lacks or holds at another sha256, and drop rows whose
 * slug is gone. Creates (and so rebuilds) the table when it is missing. A
 * doc whose bytes cannot be read stays out until a later sync can read them.
 * Throws when the store cannot be written (another writer past
 * `busyTimeoutMs`, a read-only store); the index is then left as it was.
 *
 * @param projectRoot - Project root.
 * @param opts - `busyTimeoutMs`: how long to wait for the write lock (default:
 *   the connection's own busy timeout).
 * @returns What changed.
 * @example
 * ```ts
 * const { indexed, total } = await syncDocsFts(projectRoot);
 * ```
 */
export async function syncDocsFts(
  projectRoot: string,
  opts: { busyTimeoutMs?: number } = {},
): Promise<DocsFtsSync> {
  const { native } = await bindTasksDomain(projectRoot);
  return syncBound(projectRoot, native, opts.busyTimeoutMs);
}

async function syncBound(
  projectRoot: string,
  native: DatabaseSync,
  timeout?: number,
): Promise<DocsFtsSync> {
  const cached = currentCatalog(projectRoot, native);
  if (cached?.indexed) return { available: true, indexed: 0, removed: 0, total: cached.docs.size };
  if (timeout === undefined) return syncWith(projectRoot, native);
  const prior = (native.prepare('PRAGMA busy_timeout').get() as { timeout?: number } | undefined)
    ?.timeout;
  native.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(timeout))}`);
  try {
    return await syncWith(projectRoot, native);
  } finally {
    if (typeof prior === 'number') native.exec(`PRAGMA busy_timeout = ${prior}`);
  }
}

/** {@link syncDocsFts} on a bound connection. */
async function syncWith(projectRoot: string, native: DatabaseSync): Promise<DocsFtsSync> {
  if (!ensureIndex(native)) return { available: false, indexed: 0, removed: 0, total: 0 };

  const before = native.isTransaction ? null : stamp(native);
  // T14288: every doc through its identity: the head's bytes, the identity's
  // summary (a legacy doc through its registry row).
  const { listDocRefsFromDb } = await import('./slug-rename.js');
  const store = catalogOf(await listDocRefsFromDb(loadNodeSqliteDrizzle()({ client: native })));

  // FTS5 can leave a 64-bit last_insert_rowid on this connection. Node also
  // returns that value from DELETE.run(), even when we ignore the result.
  function prepare(sql: string) {
    const statement = native.prepare(sql);
    statement.setReadBigInts(true);
    return statement;
  }
  const indexedRows = prepare(
    `SELECT rowid, slug, sha256 FROM ${DOCS_FTS_ROWS_TABLE}`,
  ).all() as Array<{
    rowid: bigint;
    slug: string;
    sha256: string;
  }>;
  const current = new Set<string>();
  const stale: bigint[] = [];
  for (const row of indexedRows) {
    if (store.get(row.slug)?.sha256 === row.sha256 && !current.has(row.slug)) current.add(row.slug);
    else stale.push(row.rowid);
  }
  const missing = [...store.values()].filter((doc) => !current.has(doc.slug));
  if (stale.length === 0 && missing.length === 0) {
    if (before !== null && !native.isTransaction && before === stamp(native)) {
      catalogs.set(native, { root: projectRoot, stamp: before, docs: store, indexed: true });
    }
    return { available: true, indexed: 0, removed: 0, total: current.size };
  }

  const bodies: Array<{ doc: CatalogDoc; body: string }> = [];
  if (missing.length > 0) {
    for (const doc of missing) {
      const fetched = readVerifiedBlobBytes(resolveCleoDir(projectRoot), doc.sha256);
      if (!fetched) continue;
      bodies.push({
        doc,
        body: fetched.toString('utf8', 0, 4 * DOCS_FTS_MAX_BYTES).slice(0, DOCS_FTS_MAX_BYTES),
      });
    }
  }

  native.exec('SAVEPOINT docs_fts_sync');
  try {
    const removeText = prepare(`DELETE FROM ${DOCS_FTS_TABLE} WHERE rowid = ?`);
    const removeRow = prepare(`DELETE FROM ${DOCS_FTS_ROWS_TABLE} WHERE rowid = ?`);
    for (const rowid of stale) {
      removeText.run(rowid);
      removeRow.run(rowid);
    }
    const insertRow = prepare(`INSERT INTO ${DOCS_FTS_ROWS_TABLE}(slug, sha256) VALUES (?, ?)`);
    const insertText = prepare(
      `INSERT INTO ${DOCS_FTS_TABLE}(rowid, title, body) VALUES (?, ?, ?)`,
    );
    for (const { doc, body } of bodies) {
      const { lastInsertRowid } = insertRow.run(doc.slug, doc.sha256);
      const title = [doc.summary ?? '', doc.slug.replace(/[-_]+/g, ' ')].join(' ').trim();
      insertText.run(lastInsertRowid, title, body);
    }
    native.exec('RELEASE docs_fts_sync');
  } catch (err) {
    native.exec('ROLLBACK TO docs_fts_sync');
    native.exec('RELEASE docs_fts_sync');
    throw err;
  }
  return {
    available: true,
    indexed: bodies.length,
    removed: stale.length,
    total: current.size + bodies.length,
  };
}

/**
 * Rebuild the contentless docs index from this store's canonical heads and verified blob bytes.
 * Recovery passes its staged connection: neither metadata reads nor blob reads open the live store.
 * Missing bytes stay unindexed until the ordinary docs sync can read them.
 */
export async function rebuildDocsFts(
  projectRoot: string,
  native: DatabaseSync,
): Promise<DocsFtsSync> {
  if (!ensureIndex(native)) return { available: false, indexed: 0, removed: 0, total: 0 };
  native.exec('SAVEPOINT docs_fts_rebuild');
  try {
    native.exec("INSERT INTO docs_fts(docs_fts) VALUES ('delete-all')");
    native.exec('DELETE FROM docs_fts_rows');
    const result = await syncWith(projectRoot, native);
    native.exec('RELEASE docs_fts_rebuild');
    return result;
  } catch (error) {
    native.exec('ROLLBACK TO docs_fts_rebuild; RELEASE docs_fts_rebuild');
    throw error;
  }
}

/**
 * An FTS5 MATCH expression for free text: each word quoted (so FTS5 syntax in
 * the query is inert), OR-joined so BM25 ranks docs matching more words higher.
 *
 * @param query - The search text.
 * @returns The expression, or null when the text has no searchable word.
 */
export function docsFtsMatch(query: string): string | null {
  const words = [
    ...new Set(
      query
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((w) => w.length >= 2),
    ),
  ];
  return words.length === 0 ? null : words.map((w) => `"${w}"`).join(' OR ');
}

/**
 * Slugs of the docs matching `query`, best BM25 rank first. Superseded docs
 * are included: the caller resolves each to its current doc.
 *
 * A read never fails or blocks on the index write: the search first tries a
 * {@link syncDocsFts} that waits at most {@link DOCS_FTS_READ_BUSY_TIMEOUT_MS}
 * for the write lock. When that sync cannot write (another writer, a
 * read-only store), the index is searched as it stands; when there is no
 * index to search, or anything else fails, the result is null and the caller
 * falls back. Never throws.
 *
 * @param projectRoot - Project root.
 * @param query - The search text.
 * @param limit - Maximum slugs.
 * @param onPartial - For memory recall, prefer all terms and report an OR-only retry.
 * @returns The slugs, or null when there is no usable index (no FTS5, not
 *   yet built and not buildable now, or unreadable).
 * @example
 * ```ts
 * const slugs = await searchDocsFts(projectRoot, 'backup retention', 10);
 * ```
 */
export async function searchDocsFts(
  projectRoot: string,
  query: string,
  limit: number,
  onPartial?: () => void,
): Promise<string[] | null> {
  try {
    const { native } = await bindTasksDomain(projectRoot);
    const sync = await syncBound(projectRoot, native, DOCS_FTS_READ_BUSY_TIMEOUT_MS).catch(
      () => null,
    );
    // A failed write may still leave a readable index.
    if (!(sync?.available ?? indexExists(native))) return null;
    return queryIndex(native, query, limit, onPartial);
  } catch {
    return null;
  }
}

function queryIndex(native: DatabaseSync, query: string, limit: number, onPartial?: () => void) {
  const match = docsFtsMatch(query);
  if (match === null || limit <= 0) return [];
  const stmt = native.prepare(
    `SELECT r.slug FROM ${DOCS_FTS_TABLE} JOIN ${DOCS_FTS_ROWS_TABLE} r ` +
      `ON r.rowid = ${DOCS_FTS_TABLE}.rowid WHERE ${DOCS_FTS_TABLE} MATCH ? ` +
      `ORDER BY bm25(${DOCS_FTS_TABLE}, ${BM25_WEIGHTS}) LIMIT ?`,
  );
  const search = (expression: string) =>
    (stmt.all(expression, limit) as Array<{ slug: string }>).map((row) => row.slug);
  // Only the generated separators are unquoted. User terms are single
  // alphanumeric words, so they cannot supply an operator here.
  if (!onPartial || !match.includes(' OR ')) return search(match);
  const all = search(match.replaceAll(' OR ', ' AND '));
  if (all.length) return all;
  const some = search(match);
  if (some.length) onPartial();
  return some;
}

/** Retain bounded, process-local cursors. They grant no authority to open a store. */
const checkpoints = new Map<
  string,
  {
    root: string;
    project: string;
    heads: Map<string, CatalogDoc>;
  }
>();

function remember(cursor: string, root: string, project: string, heads: Map<string, CatalogDoc>) {
  checkpoints.delete(cursor);
  checkpoints.set(cursor, { root, project, heads });
  let rows = 0;
  for (const entry of checkpoints.values()) rows += entry.heads.size;
  for (const [key, entry] of checkpoints) {
    if (checkpoints.size === 1 || (checkpoints.size <= 32 && rows <= 50_000)) break;
    rows -= entry.heads.size;
    checkpoints.delete(key);
  }
}

async function readCatalog(root: string, native: DatabaseSync, committedOnly: boolean) {
  const cached = currentCatalog(root, native);
  if (cached) return cached.docs;
  const before = native.isTransaction ? null : stamp(native);
  if (before === null && committedOnly) return null;
  const { listDocRefsFromDb } = await import('./slug-rename.js');
  const docs = catalogOf(await listDocRefsFromDb(loadNodeSqliteDrizzle()({ client: native })));
  if (before !== null && !native.isTransaction && before === stamp(native)) {
    catalogs.set(native, { root, stamp: before, docs, indexed: false });
  } else if (committedOnly) return null;
  return docs;
}

/**
 * Resume an authorized project reader at the current committed set of visible text heads.
 * Changes since a cursor are coalesced to the final head. No bytes, paths or historical
 * titles are returned. An expired, foreign or restarted cursor requires a fresh baseline.
 * A supplied snapshot must be a read-only transaction opened for this project.
 */
export async function readDocChanges(
  root: string,
  project: string,
  cursor?: string,
  snapshot?: DatabaseSync,
): Promise<DocChanges> {
  const previous = cursor !== undefined ? checkpoints.get(cursor) : undefined;
  if (cursor !== undefined && (!previous || previous.project !== project || previous.root !== root))
    return { state: 'reset' };
  const native = snapshot ?? (await bindTasksDomain(root)).native;
  const heads = await readCatalog(root, native, !snapshot);
  if (!heads) return { state: 'busy' };
  const changes: DocChange[] = [];
  if (previous && previous.heads !== heads) {
    const prior = new Map<string, CatalogDoc>();
    for (const doc of previous.heads.values()) {
      if (doc.status !== 'superseded') prior.set(doc.docUid ?? 'legacy:' + doc.slug, doc);
    }
    for (const doc of heads.values()) {
      if (doc.status === 'superseded') continue;
      // A poll can land between registration and identity creation. Prefer the UID
      // across renames, then match by slug when either snapshot lacks a UID.
      const legacyKey = 'legacy:' + doc.slug;
      const key = doc.docUid ?? previous.heads.get(doc.slug)?.docUid ?? legacyKey;
      const old = prior.get(key) ?? prior.get(legacyKey);
      if (old) prior.delete(old.docUid ?? legacyKey);
      if (
        old &&
        doc.docUid === old.docUid &&
        doc.slug === old.slug &&
        doc.sha256 === old.sha256 &&
        doc.versionUid === old.versionUid &&
        doc.kind === old.kind &&
        doc.summary === old.summary &&
        doc.status === old.status &&
        doc.page === old.page
      )
        continue;
      changes.push({
        kind: !old ? 'added' : old.slug === doc.slug ? 'updated' : 'renamed',
        slug: doc.slug,
        ...(old && old.slug !== doc.slug ? { previousSlug: old.slug } : {}),
        docUid: doc.docUid,
        versionUid: doc.versionUid,
        sha256: doc.sha256,
      });
    }
    for (const old of prior.values()) {
      const current = heads.get(old.slug);
      if (!current || current.status === 'superseded')
        changes.push({ kind: 'removed', slug: old.slug, docUid: old.docUid });
    }
  }
  const next = cursor && !changes.length ? cursor : randomUUID();
  remember(next, root, project, heads);
  return { state: previous ? 'delta' : 'baseline', cursor: next, changes };
}

/**
 * The most of `words` that one of these docs holds, from the index: it keeps no
 * body to read (T16268). Call it after a search, which brings the index up to date.
 *
 * @param projectRoot - Project root.
 * @param slugs - The docs to look at.
 * @param words - Words of letters and digits only, with their accents: the index
 *   folds them as it folded the doc. A word in the doc may go on.
 * @returns The count of the best doc. Throws when there is no index.
 */
export async function bestDocWordCount(
  projectRoot: string,
  slugs: readonly string[],
  words: readonly string[],
): Promise<number> {
  const { native } = await bindTasksDomain(projectRoot);
  const holding = native.prepare(
    `SELECT DISTINCT r.slug FROM ${DOCS_FTS_TABLE} JOIN ${DOCS_FTS_ROWS_TABLE} r ` +
      `ON r.rowid = ${DOCS_FTS_TABLE}.rowid WHERE ${DOCS_FTS_TABLE} MATCH ? ` +
      'AND r.slug IN (SELECT value FROM json_each(?))',
  );
  const counts = new Map<unknown, number>();
  for (const word of words)
    for (const { slug } of holding.all(`"${word}"*`, JSON.stringify(slugs)))
      counts.set(slug, (counts.get(slug) ?? 0) + 1);
  return Math.max(0, ...counts.values());
}

/** Browse live text heads or resolve a ranked full-text query, with no body copies. */
export async function browseDocs(
  projectRoot: string,
  query = '',
  filter: CatalogFilter = {},
  snapshot?: DatabaseSync,
): Promise<CatalogDoc[]> {
  // @sync-invariant none:local-only an inactive project must build its own index
  if (snapshot && !indexExists(snapshot)) throw new Error('Document index unavailable');
  const term = query.trim();
  const { limit = 100, offset = 0 } = filter;
  let take = Math.max(32, limit + offset);
  async function ranked() {
    if (snapshot) return queryIndex(snapshot, term, take);
    const hits = await searchDocsFts(projectRoot, term, take);
    // @sync-invariant none:local-only unavailable derived FTS reads must not look like empty results
    if (hits === null) throw new Error('Document index unavailable');
    return hits;
  }
  let slugs = term ? await ranked() : null;
  const native = snapshot ?? (await bindTasksDomain(projectRoot)).native;
  const docs = await readCatalog(projectRoot, native, false);
  // @sync-invariant none:local-only an unavailable snapshot cannot be presented as empty
  if (!docs) throw new Error('Document catalog unavailable');
  for (;;) {
    const matches: CatalogDoc[] = [];
    let skip = offset;
    for (const slug of slugs ? new Set([term, ...slugs]) : docs.keys()) {
      const doc = docs.get(slug);
      if (!doc || doc.status === 'superseded') continue;
      if (filter.page !== undefined && doc.page !== filter.page) continue;
      if (filter.sha256 && doc.sha256 !== filter.sha256) continue;
      if (skip > 0) {
        skip--;
        continue;
      }
      if (matches.length >= limit) break;
      matches.push({ ...doc });
    }
    if (!slugs || slugs.length < take || matches.length >= limit) return matches;
    take *= 2;
    slugs = await ranked();
  }
}
