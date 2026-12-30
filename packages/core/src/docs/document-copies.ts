/**
 * Which stored copies belong to which document (T16544).
 *
 * A document has its registry row, the rows of the versions it replaced (without a slug, or with
 * the one they yielded to another device's row), and an entry per version in the blob store's
 * manifest (the mirror) under each owner. The listing shows the document once, and a removal
 * takes the owner's copies of it along.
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
} from '../store/attachment-store.js';
import { readVerifiedBlobBytes } from '../store/blob-keep.js';
import { blobList } from '../store/blob-ops.js';
import {
  listConduitDocAliases,
  listConduitVersionDocs,
  resolveRegistryRowDocSlug,
} from '../store/conduit-doc-history.js';
import { extractBlobName } from './docs-read-model.js';

/** The copies the registry's documents account for. */
export interface DocumentCopies {
  /**
   * Whether this mirror entry is a copy of a registry document of its owner: the bytes of one
   * of its versions, under a name the store gives the document. Any other entry is a text of
   * its own, also when its bytes are the same.
   */
  isCopy(ownerId: string, name: string, sha256: string): boolean;
  /** Whether this owner's mirror entry is a copy of the document at this registry row. */
  isCopyOf(ownerId: string, attachmentId: string, name: string, sha256: string): boolean;
  /** Whether the store gives the bytes of this row this name by itself, not by a sync. */
  isNameOf(attachmentId: string, name: string): boolean;
  /** Whether this owner's row is a version of a document the owner also has. */
  isVersionRow(ownerId: string, attachmentId: string): boolean;
  /** The owner's rows that are versions of the document at this row, and of no other it has. */
  versionRowsOf(ownerId: string, attachmentId: string): string[];
  /** The document's own name at this registry row: its slug, else the file it was added from. */
  nameOf(attachmentId: string): string | null;
  /** Whether some document's version history records these bytes. */
  recorded(sha256: string): boolean;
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
    createAttachmentStore().listAllInProject(projectRoot),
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
  const refByRow = new Map(
    refs.filter((ref) => ref.ownRow.slug === ref.slug).map((ref) => [ref.ownRow.id, ref]),
  );
  const rowById = new Map(rows.map((row) => [row.metadata.id, row]));
  const key = (...parts: string[]): string => parts.join('\0');

  // The (bytes, name) pairs the writers of the mirror give the document at a row, but for the
  // file name `docs add` uses: the slug or the start of the hash, `docs update` the slug, the
  // consolidation the slug or the row id with `.md`.
  const namesByRow = new Map<string, Set<string>>();
  for (const [id, { metadata, slug }] of rowById) {
    const { sha256 } = metadata;
    const ref = refByRow.get(id);
    const slugs = ref
      ? [ref.slug, ...((ref.docUid && aliases.get(ref.docUid)) || [])]
      : slug !== null
        ? [slug]
        : [];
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
    isNameOf: (attachmentId, name) => {
      const row = rowById.get(attachmentId)?.metadata;
      if (!row) return false;
      return (
        name === extractBlobName(row) ||
        (namesByRow.get(attachmentId)?.has(key(row.sha256, name)) ?? false)
      );
    },
    isVersionRow: (owner, attachmentId) => versionRows.has(key(owner, attachmentId)),
    versionRowsOf: (owner, attachmentId) => {
      const docUid = refByRow.get(attachmentId)?.docUid;
      return [...versionRows.values()]
        .filter((row) => row.owner === owner && row.docs.every((doc) => doc === docUid))
        .map((row) => row.id);
    },
    nameOf: (attachmentId) => {
      const row = rowById.get(attachmentId);
      return refByRow.get(attachmentId)?.slug ?? (row ? extractBlobName(row.metadata) : null);
    },
    recorded: (sha256) => docsByHash.has(sha256),
  };
}

/**
 * The name for the mirror entry of a file just added. Bytes that already were a document get
 * that document's own name, so that list and remove know the entry as its copy; the name of
 * this file is then only an alias. Never a name under which the owner has another text.
 *
 * @param projectRoot - Absolute project root.
 * @param ownerId - The owner the file was added to.
 * @param attachmentId - The registry row that holds the bytes.
 * @param sha256 - Content hash of the bytes.
 * @param fileName - Name of the added file.
 * @returns The name.
 * @task T16544
 */
export async function mirrorNameOf(
  projectRoot: string,
  ownerId: string,
  attachmentId: string,
  sha256: string,
  fileName: string,
): Promise<string> {
  const copies = await readDocumentCopies(projectRoot);
  if (copies.isNameOf(attachmentId, fileName)) return fileName;
  const start = sha256.slice(0, 12);
  const own = copies.nameOf(attachmentId) ?? start;
  const taken = (await blobList(ownerId, projectRoot)).some(
    (entry) => entry.name === own && entry.sha256 !== sha256,
  );
  return taken ? start : own;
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

  const { listDocRefs } = await import('./slug-rename.js');
  const doc = (await listDocRefs(projectRoot)).find((ref) => ref.ownRow.id === attachmentId);
  const before = await readDocumentCopies(projectRoot);
  const versionsRemoved = before.versionRowsOf(ownerId, attachmentId);
  // The document first: only then does each version's own transaction see who still has it.
  // Stopping half way leaves rows too many, never too few.
  const deref = await store.deref(attachmentId, ownerType, ownerId, projectRoot, {
    keepVersions: true,
  });
  for (const id of versionsRemoved) {
    await store.deref(id, ownerType, ownerId, projectRoot, { keepVersions: true });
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
