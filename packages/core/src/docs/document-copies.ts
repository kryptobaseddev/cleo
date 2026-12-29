/**
 * Which stored copies belong to which document (T16544).
 *
 * A document has its registry row, the slugless rows of the versions it replaced, and an
 * entry per version in the blob store's manifest (the mirror) under each owner. The listing
 * shows the document once, and a removal takes the owner's copies of it along.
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
import { listConduitVersionDocs } from '../store/conduit-doc-history.js';

/** The copies the documents of the asked owners account for. */
export interface DocumentCopies {
  /** Whether a registry document of this owner has these bytes, now or in its history. */
  holds(ownerId: string, sha256: string): boolean;
  /** Whether this owner's slugless row is a version of a document the owner also has. */
  isVersionRow(ownerId: string, attachmentId: string): boolean;
  /** Every content hash of the document at this registry row, the current one first. */
  hashesOf(attachmentId: string): string[];
  /** The owner's rows that are versions of the document at this row, and of no other it has. */
  versionRowsOf(ownerId: string, attachmentId: string): string[];
  /** Whether some document's version history records these bytes. */
  recorded(sha256: string): boolean;
}

/**
 * Read which copies belong to the registry's documents. Read-only.
 *
 * @param projectRoot - Absolute project root.
 * @param ownerId - Read the rows of this owner only.
 * @returns The lookup.
 * @task T16544
 */
export async function readDocumentCopies(
  projectRoot: string,
  ownerId?: string,
): Promise<DocumentCopies> {
  const { listDocRefs } = await import('./slug-rename.js');
  const [rows, refs, docsByHash] = await Promise.all([
    createAttachmentStore().listAllInProject(projectRoot, ownerId ? { ownerId } : undefined),
    listDocRefs(projectRoot),
    listConduitVersionDocs(projectRoot),
  ]);
  const hashesByDoc = new Map<string, string[]>();
  for (const [hash, docs] of docsByHash) {
    for (const doc of docs) hashesByDoc.set(doc, [...(hashesByDoc.get(doc) ?? []), hash]);
  }
  const refByRow = new Map(refs.map((ref) => [ref.ownRow.id, ref]));
  const hashesOf = (attachmentId: string): string[] => {
    const ref = refByRow.get(attachmentId);
    if (!ref) return [];
    const history = ref.docUid ? (hashesByDoc.get(ref.docUid) ?? []) : [];
    return [...new Set([ref.sha256, ref.ownRow.sha256, ...history])];
  };

  const key = (owner: string, value: string): string => `${owner}\0${value}`;
  const held = new Set<string>();
  const documentsHeld = new Map<string, Set<string>>();
  for (const { metadata, ownerId: owner } of rows) {
    for (const hash of [metadata.sha256, ...hashesOf(metadata.id)]) held.add(key(owner, hash));
    const docUid = refByRow.get(metadata.id)?.docUid;
    if (docUid)
      documentsHeld.set(owner, (documentsHeld.get(owner) ?? new Set<string>()).add(docUid));
  }
  const versionRows = new Map<string, { owner: string; id: string; docs: string[] }>();
  for (const { metadata, slug, ownerId: owner } of rows) {
    if (slug !== null) continue;
    const docs = [...(docsByHash.get(metadata.sha256) ?? [])].filter((doc) =>
      documentsHeld.get(owner)?.has(doc),
    );
    if (docs.length > 0) {
      versionRows.set(key(owner, metadata.id), { owner, id: metadata.id, docs });
    }
  }

  return {
    holds: (owner, sha256) => held.has(key(owner, sha256)),
    isVersionRow: (owner, attachmentId) => versionRows.has(key(owner, attachmentId)),
    hashesOf,
    versionRowsOf: (owner, attachmentId) => {
      const docUid = refByRow.get(attachmentId)?.docUid;
      return [...versionRows.values()]
        .filter((row) => row.owner === owner && row.docs.every((doc) => doc === docUid))
        .map((row) => row.id);
    },
    recorded: (sha256) => docsByHash.has(sha256),
  };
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
 * versions and its mirror entries. An entry stays when another document of that owner has the
 * same bytes. Entries of other owners stay, and no file is deleted.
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

  const before = await readDocumentCopies(projectRoot, ownerId);
  const hashes = [...new Set([...before.hashesOf(attachmentId), row.sha256])];
  // Versions first: repeating a removal that stopped half way still finds the document.
  const versionsRemoved = before.versionRowsOf(ownerId, attachmentId);
  for (const id of versionsRemoved) await store.deref(id, ownerType, ownerId, projectRoot);
  const deref = await store.deref(attachmentId, ownerType, ownerId, projectRoot);

  const after = await readDocumentCopies(projectRoot, ownerId);
  try {
    const mirror = createAttachmentBlobStore(projectRoot);
    for (const entry of await mirror.list(ownerId)) {
      if (hashes.includes(entry.sha256) && !after.holds(ownerId, entry.sha256)) {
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
    bytes: await bytesLeft(projectRoot, hashes[0] ?? row.sha256, after),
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
