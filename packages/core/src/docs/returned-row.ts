/**
 * A doc that returns to an earlier text (T16705).
 *
 * The registry holds one row for each content. A doc's slug, owners and links sit on the row of its
 * current text, so when a doc goes from A to B and back to A they must go back to the row of A.
 * An update left them on the row of B: the doc was then read as A but named, listed and searched as B.
 *
 * @task T16705
 */

import { eq } from 'drizzle-orm';
import { mirrorConduitDocMeta } from '../store/conduit-doc-history.js';
import { conduitAttachmentVersions } from '../store/schema/cleo-project/conduit.js';
import { getDb, getNativeTasksDb, type NodeSQLiteDatabase } from '../store/sqlite.js';
import { attachmentRefs, docsAttachments } from '../store/tasks-schema.js';
import { preserveIncomingSupersessionOnReuse, rehomeSupersessionEdges } from './supersede.js';

type Row = typeof docsAttachments.$inferSelect;

/** A doc whose name stands on the row of a text it no longer has. */
export interface ReturnedDoc {
  /** The doc's live slug. */
  readonly slug: string;
  /** The row that has the slug now. It stays, as an earlier version. */
  readonly from: string;
  /** The row of the doc's current text. */
  readonly to: string;
}

/**
 * Whether a row without a slug holds the text of this doc's history and of no other doc's. Only
 * then may the doc's slug move onto it.
 *
 * @param db - The project store.
 * @param docUid - The doc's identity.
 * @param row - The content row.
 * @returns True when the row belongs to this doc alone.
 */
export async function isOwnEarlierRow(
  db: NodeSQLiteDatabase,
  docUid: string,
  row: Pick<Row, 'slug' | 'sha256'>,
): Promise<boolean> {
  if (row.slug !== null) return false;
  const holders = await db
    .selectDistinct({ uid: conduitAttachmentVersions.attachmentUid })
    .from(conduitAttachmentVersions)
    .where(eq(conduitAttachmentVersions.contentHash, row.sha256))
    .all();
  return holders.length > 0 && holders.every(({ uid }) => uid === docUid);
}

/**
 * Carry a doc's owners, supersession links and identity metadata to the row that has just taken its
 * slug. Call it inside the writer's transaction.
 *
 * @param db - The caller's transaction handle.
 * @param projectRoot - Absolute project root.
 * @param fromId - The row that had the slug.
 * @param toId - The row that has it now.
 * @param by - Who writes, and when.
 */
export async function carryDocToRow(
  db: NodeSQLiteDatabase,
  projectRoot: string,
  fromId: string,
  toId: string,
  by: { readonly at: string; readonly agent: string },
): Promise<void> {
  const refsOf = (id: string) =>
    db.select().from(attachmentRefs).where(eq(attachmentRefs.attachmentId, id)).all();
  const key = (ref: { ownerType: string; ownerId: string }) => `${ref.ownerType}|${ref.ownerId}`;
  const there = await refsOf(toId);
  const has = new Set(there.map(key));
  const missing = (await refsOf(fromId)).filter((ref) => !has.has(key(ref)));
  for (const { ownerType, ownerId } of missing)
    await db
      .insert(attachmentRefs)
      .values({ attachmentId: toId, ownerType, ownerId, attachedAt: by.at, attachedBy: by.agent })
      .run();
  if (missing.length > 0)
    await db
      .update(docsAttachments)
      .set({ refCount: there.length + missing.length })
      .where(eq(docsAttachments.id, toId))
      .run();
  // T14565: the doc's supersession edges move with its slug. The new row takes the old row's
  // pointers, and every doc that names this one names the new row.
  const repointed = rehomeSupersessionEdges(db, fromId, toId);
  // T14288: the identity rows of the doc and of those docs carry the new pointers.
  for (const rowId of [toId, ...repointed]) await mirrorConduitDocMeta(projectRoot, { rowId });
}

/**
 * The docs an earlier version of `cleo docs update` left named by a text they no longer have. A doc
 * whose current text another doc holds too is not one: the shared row stays the other doc's.
 *
 * @param projectRoot - Absolute project root.
 * @returns One entry for each such doc.
 */
export async function findReturnedDocs(projectRoot: string): Promise<ReturnedDoc[]> {
  const { listDocRefs } = await import('./slug-rename.js');
  const db = await getDb(projectRoot);
  const found: ReturnedDoc[] = [];
  for (const { slug, docUid, sha256, row, ownRow } of await listDocRefs(projectRoot)) {
    if (docUid === null || row.id === ownRow.id || row.sha256 !== sha256) continue;
    if (await isOwnEarlierRow(db, docUid, row)) found.push({ slug, from: ownRow.id, to: row.id });
  }
  return found;
}

/**
 * Put the name, owners, links and metadata of such a doc on the row of its current text. No row and
 * no version is removed: the other text stays, as an earlier version.
 *
 * @param projectRoot - Absolute project root.
 * @param doc - An entry of {@link findReturnedDocs}.
 * @returns False when the doc changed since it was found: nothing was written then.
 */
export async function settleReturnedDoc(projectRoot: string, doc: ReturnedDoc): Promise<boolean> {
  const db = await getDb(projectRoot);
  const native = getNativeTasksDb(projectRoot);
  if (!native) return false;
  const { resolveDocRef } = await import('./slug-rename.js');
  native.exec('BEGIN IMMEDIATE');
  try {
    const ref = await resolveDocRef(projectRoot, doc.slug, { quiet: true });
    if (
      ref?.docUid == null ||
      ref.slug !== doc.slug ||
      ref.ownRow.id !== doc.from ||
      ref.row.id !== doc.to ||
      !(await isOwnEarlierRow(db, ref.docUid, ref.row))
    ) {
      native.exec('ROLLBACK');
      return false;
    }
    const { type, lifecycleStatus, docVersion, summary, keywords, topics, relatedTasks } =
      ref.ownRow;
    const { displayAlias, ownerVersion } = ref.ownRow;
    await preserveIncomingSupersessionOnReuse(db, projectRoot, doc.to, doc.slug);
    await db
      .update(docsAttachments)
      .set({ slug: null })
      .where(eq(docsAttachments.id, doc.from))
      .run();
    await db
      .update(docsAttachments)
      .set({
        slug: doc.slug,
        ...{ type, lifecycleStatus, docVersion, summary, keywords, topics, relatedTasks },
        ...{ displayAlias, ownerVersion },
      })
      .where(eq(docsAttachments.id, doc.to))
      .run();
    await carryDocToRow(db, projectRoot, doc.from, doc.to, {
      at: new Date().toISOString(),
      agent: 'cleo:docs-doctor',
    });
    native.exec('COMMIT');
  } catch (error) {
    try {
      native.exec('ROLLBACK');
    } catch {
      // SQLite rolls back by itself on most errors.
    }
    throw error;
  }
  // The graph names the doc's current row. It never throws.
  const { projectDocumentVersion } = await import('./projection.js');
  await projectDocumentVersion(projectRoot, doc.slug, 'cleo:docs-doctor');
  return true;
}
