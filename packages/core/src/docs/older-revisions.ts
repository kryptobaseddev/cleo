/**
 * Which registry rows are an earlier version of a doc (T16616). An update moves the slug to a new
 * row and keeps the old one without a slug, so it looks like an ordinary unnamed attachment. The
 * doc's version history tells them apart. A row that yielded its slug to another device's row
 * is an earlier version too (T16544).
 */

import { eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { isYieldedDocSlug } from '../store/row-identity.js';
import {
  conduitAttachments,
  conduitAttachmentVersions,
} from '../store/schema/cleo-project/conduit.js';
import type { NodeSQLiteDatabase } from '../store/sqlite.js';
import { attachments } from '../store/tasks-schema.js';

/** Lifecycle states of a doc nobody should follow any more. */
const RETIRED: ReadonlySet<string> = new Set(['superseded', 'archived', 'deprecated']);

/**
 * Map each earlier version to the doc it belongs to.
 *
 * @param db - The project store, or a read snapshot of one.
 * @returns Attachment id to the live slug of its doc.
 */
export async function olderRevisions(db: NodeSQLiteDatabase): Promise<Map<string, string>> {
  const rows = await db
    .select({ id: attachments.id, uid: conduitAttachmentVersions.attachmentUid })
    .from(attachments)
    .innerJoin(
      conduitAttachmentVersions,
      eq(conduitAttachmentVersions.contentHash, attachments.sha256),
    )
    .where(isNull(attachments.slug))
    .all();
  const slugged = await db
    .select({ id: attachments.id, slug: attachments.slug, uid: attachments.uid })
    .from(attachments)
    .where(isNotNull(attachments.slug))
    .all();
  const yielded = slugged.filter((row) => isYieldedDocSlug(row.slug, row.uid));
  if (rows.length === 0 && yielded.length === 0) return new Map();
  const { listDocRefsFromDb } = await import('./slug-rename.js');
  const refs = await listDocRefsFromDb(db);
  const slugs = new Map(refs.flatMap((r) => (r.docUid ? [[r.docUid, r.slug] as const] : [])));
  // A head moved by sync can sit on a row without a slug: that row is current.
  const heads = new Set(refs.flatMap((r) => [r.row.id, r.ownRow.id]));
  const older = new Map(
    rows.flatMap(({ id, uid }) => {
      const slug = uid === null ? undefined : slugs.get(uid);
      return slug === undefined || heads.has(id) ? [] : [[id, slug] as const];
    }),
  );
  if (yielded.length === 0) return older;
  // Loaded here: the CLI imports this module at start.
  const { resolveRegistryRowDocSlug } = await import('../store/conduit-doc-history.js');
  const live = new Set(slugs.values());
  for (const { id, slug: own } of yielded) {
    const slug = await resolveRegistryRowDocSlug(db, id);
    if (slug !== null && slug !== own && live.has(slug) && !heads.has(id)) older.set(id, slug);
  }
  return older;
}

/**
 * The docs whose version history records each text (T16569), read once for all of them.
 *
 * @param db - The project store, or a read snapshot of one.
 * @param hashes - Content hashes to look up.
 * @returns Content hash to the live slugs of those docs; a text no history records is absent.
 */
export async function docSlugsByContent(
  db: NodeSQLiteDatabase,
  hashes: string[],
): Promise<Map<string, string[]>> {
  const rows = await db
    .selectDistinct({ hash: conduitAttachmentVersions.contentHash, slug: conduitAttachments.slug })
    .from(conduitAttachmentVersions)
    .innerJoin(
      conduitAttachments,
      eq(conduitAttachments.uid, conduitAttachmentVersions.attachmentUid),
    )
    .where(inArray(conduitAttachmentVersions.contentHash, hashes))
    .all();
  const slugs = new Map<string, string[]>();
  for (const { hash, slug } of rows) slugs.set(hash, [...(slugs.get(hash) ?? []), slug]);
  return slugs;
}

/**
 * Whether a doc belongs under the current ones: an earlier version, or a retired doc.
 *
 * @param doc - Its lifecycle state, and the doc it is an earlier version of, if any.
 * @returns True when a current doc must stand before it.
 */
export function isOlderDoc(doc: { lifecycleStatus: string; revisionOf?: string }): boolean {
  return doc.revisionOf !== undefined || RETIRED.has(doc.lifecycleStatus);
}

/**
 * A doc name as a person types it: lower case, words split by one space.
 *
 * @param name - A slug, a title or a query.
 * @returns The folded name, comparable across the three.
 */
export function foldDocName(name: string): string {
  return name
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(' ');
}
