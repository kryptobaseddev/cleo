/**
 * Which stored copies belong to which document (T16544).
 *
 * A document has its registry row, the rows of the versions it replaced (without a slug, or with
 * the one they yielded to another device's row), and an entry per version in the blob store's
 * manifest (the mirror) under each owner. The listing shows the document and each version
 * once, without those entries, and a removal takes the owner's copies of it along.
 *
 * @task T16544
 */

import type { AttachmentRef } from '@cleocode/contracts';
import type { DocsRemovedBytes } from '@cleocode/contracts/operations/docs.js';
import { pushWarning } from '../output.js';
import { resolveCleoDir } from '../paths.js';
import {
  createAttachmentBlobStore,
  createAttachmentStore,
  type DerefResult,
  listHandedOverRefs,
} from '../store/attachment-store.js';
import { readVerifiedBlobBytes } from '../store/blob-keep.js';
import {
  listConduitDocAliases,
  listConduitVersionDocs,
  resolveRegistryRowDocSlug,
} from '../store/conduit-doc-history.js';
import { extractBlobName, type ResolvedDoc } from './docs-read-model.js';
import type { DocRef } from './slug-rename.js';

/** The copies the registry's documents account for. */
export interface DocumentCopies {
  /**
   * Whether this mirror entry is a copy of a registry document of its owner: the bytes of one
   * of its versions, under a name the store gives the document. Any other entry is a text of
   * its own, also when its bytes are the same. For a removal; a list goes by what it shows
   * ({@link entriesNotShown}).
   */
  isCopy(ownerId: string, name: string, sha256: string): boolean;
  /** Whether this owner's mirror entry is a copy of the document at this registry row. */
  isCopyOf(ownerId: string, attachmentId: string, name: string, sha256: string): boolean;
  /** The owner's rows that are versions of the document at this row, and of no other it has. */
  versionRowsOf(ownerId: string, attachmentId: string): string[];
  /** The document whose row this is: the row has its slug, or an earlier one of it. */
  documentAt(attachmentId: string): DocRef | undefined;
  /** Whether some document's version history records these bytes. */
  recorded(sha256: string): boolean;
}

/** Every registry row of every owner; `handedOver`: the last other owner left it to this one. */
async function ownedRows(projectRoot: string) {
  const [rows, handedOver] = await Promise.all([
    createAttachmentStore().listAllInProject(projectRoot),
    listHandedOverRefs(projectRoot),
  ]);
  return rows.map((row) => ({
    ...row,
    handedOver: handedOver.has(`${row.metadata.id}|${row.ownerType}|${row.ownerId}`),
  }));
}

/**
 * Read which copies belong to the registry's documents. Read-only.
 *
 * @param projectRoot - Absolute project root.
 * @returns The lookup.
 * @task T16544
 */
export async function readDocumentCopies(projectRoot: string): Promise<DocumentCopies> {
  const { listDocRefs } = await import('./slug-rename.js');
  const [rows, refs, docsByHash, aliases] = await Promise.all([
    ownedRows(projectRoot),
    listDocRefs(projectRoot),
    listConduitVersionDocs(projectRoot),
    listConduitDocAliases(projectRoot),
  ]);
  const hashesByDoc = new Map<string, string[]>();
  for (const [hash, docs] of docsByHash) {
    for (const doc of docs) hashesByDoc.set(doc, [...(hashesByDoc.get(doc) ?? []), hash]);
  }
  // A document counts while a row still has its slug. One that was removed keeps its history, but
  // rows with its texts are then files of their own (or a synced head, which is listed apart).
  const slugsOf = (ref: (typeof refs)[number]): string[] => [
    ref.slug,
    ...((ref.docUid && aliases.get(ref.docUid)) || []),
  ];
  // Several documents can resolve to one row (one text). It is the row of the one with its slug;
  // a row that still has a renamed document's earlier slug resolves without history as well.
  const refByRow = new Map<string, DocRef>();
  const live = new Set(refs.flatMap((ref) => (ref.docUid ? [ref.slug] : [])));
  for (const ref of refs) {
    const { id, slug } = ref.ownRow;
    if (!slug || !slugsOf(ref).includes(slug)) continue;
    if (ref.slug !== slug && live.has(slug)) continue;
    if (ref.docUid || !refByRow.has(id)) refByRow.set(id, ref);
  }
  const rowById = new Map(rows.map((row) => [row.metadata.id, row]));
  const key = (...parts: string[]): string => parts.join('\0');

  // The (bytes, name) pairs the writers of the mirror give the document at a row, but for the
  // file name `docs add` uses: the slug or the start of the hash, `docs update` the slug, the
  // consolidation the slug or the row id with `.md`.
  const namesByRow = new Map<string, Set<string>>();
  for (const [id, { metadata, slug }] of rowById) {
    const { sha256 } = metadata;
    const ref = refByRow.get(id);
    const slugs = ref ? slugsOf(ref) : slug !== null ? [slug] : [];
    const names = [...slugs, ...[...slugs, id].map((name) => `${name}.md`)];
    const history = (ref?.docUid && hashesByDoc.get(ref.docUid)) || [];
    const copies = new Set<string>();
    for (const hash of [sha256, ...(ref ? [ref.sha256] : []), ...history]) {
      for (const name of [...names, hash.slice(0, 12)]) copies.add(key(hash, name));
    }
    namesByRow.set(id, copies);
  }

  // The documents each row can be a version of. A document's own row is none, and a row with a
  // slug only when it yielded that slug to the one document that records its bytes.
  const docsByVersionRow = new Map<string, string[]>();
  for (const [id, { metadata, slug }] of rowById) {
    if (refByRow.has(id)) continue;
    if (slug !== null && (await resolveRegistryRowDocSlug(projectRoot, id)) === slug) continue;
    docsByVersionRow.set(id, [...(docsByHash.get(metadata.sha256) ?? [])]);
  }

  // What each owner has of each document. The name of the file a version was added from counts
  // for the owner of that version's row only, and not when the row was handed to it: the file
  // was another owner's, and this one can have its own under the same name.
  const rowsByDoc = new Map<string, typeof rows>();
  const copiesByRow = new Map<string, Set<string>>();
  for (const row of rows) {
    const { id, sha256 } = row.metadata;
    const file = row.handedOver ? null : extractBlobName(row.metadata);
    const copies = new Set(namesByRow.get(id));
    if (file) copies.add(key(sha256, file));
    copiesByRow.set(key(row.ownerId, id), copies);
    for (const doc of docsByHash.get(sha256) ?? []) {
      if (refByRow.get(id)?.docUid !== doc && !docsByVersionRow.has(id)) continue;
      const held = key(row.ownerId, doc);
      rowsByDoc.set(held, [...(rowsByDoc.get(held) ?? []), row]);
    }
  }
  for (const { metadata, ownerId: owner } of rows) {
    const docUid = refByRow.get(metadata.id)?.docUid;
    if (!docUid) continue;
    const copies = copiesByRow.get(key(owner, metadata.id));
    for (const { metadata: version, handedOver } of rowsByDoc.get(key(owner, docUid)) ?? []) {
      for (const copy of copiesByRow.get(key(owner, version.id)) ?? []) copies?.add(copy);
      // `docs sync` keeps the name of the file, so that file can hold the text of any other
      // version. A row that several documents record gives none of them its name.
      if (handedOver || version.attachment.kind !== 'local-file') continue;
      if (docsByHash.get(version.sha256)?.size !== 1) continue;
      const file = extractBlobName(version);
      for (const hash of hashesByDoc.get(docUid) ?? []) if (file) copies?.add(key(hash, file));
    }
  }

  const held = new Set<string>();
  const documentsHeld = new Map<string, Set<string>>();
  for (const { metadata, ownerId: owner } of rows) {
    for (const copy of copiesByRow.get(key(owner, metadata.id)) ?? []) held.add(key(owner, copy));
    const docUid = refByRow.get(metadata.id)?.docUid;
    if (docUid)
      documentsHeld.set(owner, (documentsHeld.get(owner) ?? new Set<string>()).add(docUid));
  }
  const versionRows = new Map<string, { owner: string; id: string; docs: string[] }>();
  for (const { metadata, ownerId: owner } of rows) {
    const docs = (docsByVersionRow.get(metadata.id) ?? []).filter((doc) =>
      documentsHeld.get(owner)?.has(doc),
    );
    if (docs.length > 0) {
      versionRows.set(key(owner, metadata.id), { owner, id: metadata.id, docs });
    }
  }

  return {
    isCopy: (owner, name, sha256) => held.has(key(owner, sha256, name)),
    isCopyOf: (owner, attachmentId, name, sha256) =>
      copiesByRow.get(key(owner, attachmentId))?.has(key(sha256, name)) ?? false,
    versionRowsOf: (owner, attachmentId) => {
      const docUid = refByRow.get(attachmentId)?.docUid;
      return [...versionRows.values()]
        .filter((row) => row.owner === owner && row.docs.every((doc) => doc === docUid))
        .map((row) => row.id);
    },
    documentAt: (attachmentId) => refByRow.get(attachmentId),
    recorded: (sha256) => docsByHash.has(sha256),
  };
}

/**
 * The file entries a list shows beside its registry rows. An entry is left out only when the list
 * shows its text already: a row of the same owner with the same bytes, for a document that has
 * the entry's name (its slug, an earlier slug, the row's id or the file it was added from).
 *
 * @param projectRoot - Absolute project root.
 * @param shown - The registry rows of the list.
 * @param entries - The owners' file entries.
 * @returns The entries to list.
 * @task T16544
 */
export async function entriesNotShown(
  projectRoot: string,
  shown: readonly ResolvedDoc[],
  entries: readonly ResolvedDoc[],
): Promise<ResolvedDoc[]> {
  if (entries.length === 0) return [];
  const { listDocRefs } = await import('./slug-rename.js');
  const [rows, refs, docsByHash, aliases] = await Promise.all([
    ownedRows(projectRoot),
    listDocRefs(projectRoot),
    listConduitVersionDocs(projectRoot),
    listConduitDocAliases(projectRoot),
  ]);
  const uids = new Map(refs.map((ref) => [ref.slug, ref.docUid ?? '']));
  const rowsById = new Map<string, typeof rows>();
  for (const row of rows) {
    rowsById.set(row.metadata.id, [...(rowsById.get(row.metadata.id) ?? []), row]);
  }
  const key = (...parts: string[]): string => parts.join('\0');
  const copies = new Set<string>();
  // The texts shown of each owner's document, and the files its versions were added from.
  const held = new Map<string, { owner: string; texts: string[]; files: string[] }>();
  for (const doc of shown) {
    const slug = doc.slug ?? doc.revisionOf;
    for (const { metadata, slug: rowSlug, ownerId: owner, handedOver } of rowsById.get(doc.id) ??
      []) {
      const names = [slug, ...(aliases.get(uids.get(slug ?? '') ?? '') ?? []), rowSlug, doc.id];
      for (const name of names) {
        if (!name) continue;
        copies.add(key(owner, doc.sha256, name));
        copies.add(key(owner, doc.sha256, `${name}.md`));
      }
      copies.add(key(owner, doc.sha256, doc.sha256.slice(0, 12)));
      const file = handedOver ? null : extractBlobName(metadata);
      if (file && metadata.sha256 === doc.sha256) copies.add(key(owner, doc.sha256, file));
      if (!slug) continue;
      const of = held.get(key(owner, slug)) ?? { owner, texts: [], files: [] };
      held.set(key(owner, slug), of);
      of.texts.push(doc.sha256);
      // `docs sync` keeps the name of the file, so that file can hold the text of any other
      // version. A row that several documents record gives none of them its name.
      if (file && metadata.attachment.kind === 'local-file') {
        if (docsByHash.get(metadata.sha256)?.size === 1) of.files.push(file);
      }
    }
  }
  for (const { owner, texts, files } of held.values()) {
    for (const sha256 of texts) for (const file of files) copies.add(key(owner, sha256, file));
  }
  return entries.filter((entry) => !copies.has(key(entry.ownerId, entry.sha256, entry.blobName)));
}

/** What {@link removeDocument} did. */
export interface RemoveDocumentResult {
  /** What happened to the reference that was named. */
  readonly deref: DerefResult;
  /** Rows of the document's earlier versions the owner no longer has. */
  readonly versionsRemoved: readonly string[];
  /** What is left of the bytes; null when nothing was removed. */
  readonly bytes: DocsRemovedBytes | null;
}

/**
 * Take a document from an owner, with the owner's copies of it: the rows of its earlier
 * versions and its mirror entries. While the document has another owner, the row of a version
 * only this one had goes to that owner. A mirror entry stays when it is also a copy of another
 * document of this owner, or carries a name of its own. No file is deleted.
 *
 * @param projectRoot - Absolute project root.
 * @param attachmentId - The registry row to remove.
 * @param ownerType - Kind of the owner.
 * @param ownerId - The owner to take it from.
 * @returns The outcome.
 * @task T16544
 */
export async function removeDocument(
  projectRoot: string,
  attachmentId: string,
  ownerType: AttachmentRef['ownerType'],
  ownerId: string,
): Promise<RemoveDocumentResult> {
  const store = createAttachmentStore();
  const row = await store.getMetadata(attachmentId, projectRoot);
  const attached = (await store.listRefs(attachmentId, projectRoot)).some(
    (ref) => ref.ownerType === ownerType && ref.ownerId === ownerId,
  );
  if (!row || !attached) {
    const deref = await store.deref(attachmentId, ownerType, ownerId, projectRoot);
    return { deref, versionsRemoved: [], bytes: null };
  }

  const before = await readDocumentCopies(projectRoot);
  const doc = before.documentAt(attachmentId);
  const versionsRemoved = before.versionRowsOf(ownerId, attachmentId);
  // The document first: only then does each version's own transaction see who still has it.
  // Stopping half way leaves rows too many, never too few.
  const keep = { keepVersions: true, ...(doc?.docUid ? { docUid: doc.docUid } : {}) };
  const deref = await store.deref(attachmentId, ownerType, ownerId, projectRoot, keep);
  for (const id of versionsRemoved) {
    await store.deref(id, ownerType, ownerId, projectRoot, keep);
  }

  const after = await readDocumentCopies(projectRoot);
  try {
    const mirror = createAttachmentBlobStore(projectRoot);
    for (const entry of await mirror.list(ownerId)) {
      const { name, sha256 } = entry;
      if (
        before.isCopyOf(ownerId, attachmentId, name, sha256) &&
        !after.isCopy(ownerId, name, sha256)
      ) {
        await mirror.remove(entry.attachmentId);
      }
    }
  } catch (err) {
    pushWarning({
      // @sync-invariant none:input-shape the warning only says that a local copy is still listed; it rejects nothing
      code: 'W_DOC_COPY_STILL_LISTED',
      message: `The document is removed, but its copy in the blob store could not be taken off the list: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return {
    deref,
    versionsRemoved,
    bytes: await bytesLeft(projectRoot, doc?.sha256 ?? row.sha256, after),
  };
}

/** Say what is left of removed bytes, by looking rather than by assuming. */
async function bytesLeft(
  projectRoot: string,
  sha256: string,
  copies: DocumentCopies,
): Promise<DocsRemovedBytes> {
  if (readVerifiedBlobBytes(resolveCleoDir(projectRoot), sha256) === null) {
    return {
      sha256,
      kept: false,
      fetchableByHash: false,
      reason: 'This store holds no bytes for it.',
    };
  }
  const { createDocsReadModel } = await import('./docs-read-model.js');
  const holder = await createDocsReadModel(projectRoot).resolveByAttachmentId(sha256);
  if (holder) {
    const refs = await createAttachmentStore().listRefs(holder.id, projectRoot);
    const users = refs.map((ref) => `${ref.ownerType} ${ref.ownerId}`);
    return {
      sha256,
      kept: true,
      fetchableByHash: true,
      reason: `Still used by ${users.join(', ') || `${holder.ownerType} ${holder.ownerId}`}.`,
    };
  }
  return {
    sha256,
    kept: true,
    fetchableByHash: false,
    reason:
      (copies.recorded(sha256) ? 'The version history still names these bytes. ' : '') +
      'docs remove deletes no file, because a backup or a sync may still need it; ' +
      'no document lists the bytes any more, so docs fetch does not find them.',
  };
}
