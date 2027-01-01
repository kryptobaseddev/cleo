/**
 * What a snapshot would lose of the last one, by name (T16798). Cleo Nexus sees
 * only how many files a snapshot holds, so one lost and one new file look like
 * no change to it. This store knows the names: the list its last sync recorded.
 *
 * A missing file stops the snapshot when the store still refers to its bytes,
 * and any sudden large loss does. Other missing files are named and the
 * snapshot goes on: CLEO keeps no common record of what was deleted on purpose,
 * and a real project has thousands of such files.
 *
 * @task T16798
 * @module store/snapshot-files
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

/** Fewer missing files than this are never a large loss: they are named instead. */
const LARGE_LOSS_MIN = 10;
/** The part of the last snapshot's files whose loss stops a snapshot. */
const LARGE_LOSS_PART = 1 / 5;
/** Most names a message gives. */
const NAMES_SHOWN = 10;

/** What {@link missingFromSnapshot} found. */
export interface MissingFiles {
  /** Bytes the store still refers to, each with the document it belongs to. */
  readonly referred: ReadonlyArray<{ readonly path: string; readonly document: string }>;
  /** Every other missing file. */
  readonly other: readonly string[];
  /** A sudden large loss, in words, or null. */
  readonly large: string | null;
  /** Every path of the two lists, with each place that held the bytes of a document. */
  readonly paths: readonly string[];
}

/**
 * The content hash a stored path stands for, or null for any other file. One
 * content can lie in the attachment tree, its keep-link and the blob store.
 */
function contentOf(path: string): string | null {
  const m =
    /^(?:attachments\/(?:sha256|keep)\/([0-9a-f]{2})\/|blobs\/blobs\/)([0-9a-f]{62,64})(?:\.[a-z0-9]+)?$/.exec(
      path,
    );
  const hash = `${m?.[1] ?? ''}${m?.[2] ?? ''}`;
  return hash.length === 64 ? hash : null;
}

const folderOf = (path: string): string =>
  path.includes('/') ? path.slice(0, path.indexOf('/')) : '.';

/**
 * Compare the files of the last snapshot with those of the next one.
 *
 * @param o - The last snapshot's paths, the paths there are now, the document a
 *   content hash belongs to (null when nothing refers to it), and the paths a
 *   CLEO command said it removed.
 * @returns The missing files.
 */
export function missingFromSnapshot(o: {
  readonly known: readonly string[];
  readonly now: ReadonlySet<string>;
  readonly documentOf: (sha256: string) => string | null;
  readonly removed: ReadonlySet<string>;
}): MissingFiles {
  const held = new Set([...o.now].map(contentOf));
  // A removal mark goes with its grace period; it is no content.
  const known = o.known.filter((p) => !p.endsWith('.tomb'));
  const lost = known.filter((p) => {
    if (o.now.has(p)) return false;
    const hash = contentOf(p);
    return hash === null || !held.has(hash);
  });
  const referred = new Map<string, { path: string; document: string }>();
  const other: string[] = [];
  const paths: string[] = [];
  for (const path of lost) {
    const hash = contentOf(path);
    const document = hash === null ? null : o.documentOf(hash);
    if (hash !== null && document !== null) {
      if (!referred.has(hash)) referred.set(hash, { path, document });
      paths.push(path);
    } else if (!o.removed.has(path)) {
      other.push(path);
      paths.push(path);
    }
  }
  const unexplained = referred.size + other.length;
  const gone = new Set(lost.filter((p) => !o.removed.has(p)));
  const folders = Map.groupBy(known, folderOf);
  const emptied = [...folders]
    .filter(
      ([f, all]) => f !== '.' && all.length >= LARGE_LOSS_MIN && all.every((p) => gone.has(p)),
    )
    .map(([f, all]) => `the whole folder ${f} (${all.length} files)`);
  const part = unexplained >= LARGE_LOSS_MIN && unexplained > known.length * LARGE_LOSS_PART;
  return {
    referred: [...referred.values()],
    other,
    large:
      emptied.length > 0
        ? emptied.join(', ')
        : part
          ? `${unexplained} of ${known.length} files`
          : null,
    paths,
  };
}

/** Name files by folder and count, with up to ten names. */
export function namedByFolder(paths: readonly string[]): string {
  const shown = new Set(paths.slice(0, NAMES_SHOWN));
  return [...Map.groupBy(paths, folderOf)]
    .map(([folder, all]) => {
      const names = all.filter((p) => shown.has(p));
      const list =
        names.length > 0 ? ` (${names.join(', ')}${names.length < all.length ? ', …' : ''})` : '';
      return `${folder}: ${all.length}${list}`;
    })
    .join('; ');
}

/**
 * The document each content hash of a store belongs to: an attachment row, or a
 * version the store still lists.
 *
 * @param db - The store, or a snapshot of it. Read-only.
 * @returns A lookup by content hash.
 */
export function documentsByContent(db: DatabaseSync): (sha256: string) => string | null {
  // Read at once: no index has the content hash, so a look-up per file would read each table again.
  const queries = [
    ['docs_attachments', 'SELECT sha256 AS hash, coalesce(slug, id) AS name FROM docs_attachments'],
    [
      'conduit_attachment_versions',
      `SELECT v.content_hash AS hash, coalesce(a.slug, v.slug, v.id) || ', version ' || v.version_number AS name
         FROM conduit_attachment_versions v LEFT JOIN conduit_attachments a ON a.uid = v.attachment_uid
        ORDER BY v.version_number DESC`,
    ],
  ] as const;
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  const names = new Map<string, string>();
  for (const [table, sql] of queries) {
    if (has.get(table) === undefined) continue;
    for (const row of db.prepare(sql).iterate() as Iterable<{ hash: string; name: string }>)
      if (!names.has(row.hash)) names.set(row.hash, row.name);
  }
  return (sha256) => names.get(sha256) ?? null;
}

/**
 * Where CLEO commands say what they removed. A project snapshot carries `state/`, and no store compares it or
 * lets it replace its own.
 */
const removedFile = (sectionRoot: string): string =>
  join(sectionRoot, 'state', 'removed-files.json');

/** The files CLEO commands said they removed since the last snapshot. */
export function readRemovedFiles(sectionRoot: string): Set<string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(removedFile(sectionRoot), 'utf8'));
    return new Set(Array.isArray(parsed) ? parsed.filter((p) => typeof p === 'string') : []);
  } catch {
    return new Set();
  }
}

/**
 * Say that a CLEO command removed these files on purpose, so their absence
 * stops no snapshot and is no warning. Best effort: without it they are named.
 *
 * @param sectionRoot - The `.cleo` directory (or the CLEO home).
 * @param paths - The removed files, absolute.
 */
export function noteRemovedFiles(sectionRoot: string, paths: readonly string[]): void {
  if (paths.length === 0) return;
  try {
    const file = removedFile(sectionRoot);
    const said = paths.map((p) => relative(sectionRoot, p).split(sep).join('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify([...readRemovedFiles(sectionRoot).union(new Set(said))].sort())}\n`,
    );
  } catch {
    // The snapshot names the files instead.
  }
}

/** Forget what was said: a snapshot without those files is stored. */
export function forgetRemovedFiles(sectionRoot: string): void {
  if (existsSync(removedFile(sectionRoot))) rmSync(removedFile(sectionRoot), { force: true });
}
