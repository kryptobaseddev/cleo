/**
 * DocsReadModel — unified read-side query surface for the CLEO docs system.
 *
 * Abstracts the scattered document surfaces (the `attachments` doc registry,
 * manifest.db blobs, and the `docs_publications` store ledger) behind one
 * coherent read API. Agents and CLI command handlers query through this
 * model instead of navigating the individual stores directly.
 *
 * Lookup axes:
 *   - slug          → resolve by stable human-readable slug (from attachments.slug)
 *   - owner         → resolve all docs owned by a task/session/observation
 *   - attachmentId  → resolve by attachment UUID or SHA-256 content address
 *   - blobName      → resolve by blob name within an owner's manifest
 *   - latest        → resolve the latest version for a given slug
 *
 * The read model also surfaces publication status and drift classification
 * from the `docs_publications` store ledger, which is the canonical record
 * of which blobs have been published to git-tracked paths and whether those
 * published files are in-sync with the backing blob store.
 *
 * Content reads are blob-store ONLY (T13362): the legacy
 * `.cleo/attachments/sha256/` byte tree has no fallback path here — docs
 * whose bytes were never mirrored/consolidated into `.cleo/blobs/blobs/`
 * report `no-content` until migrated.
 *
 * @task T11049 (T10516-C2)
 * @epic T10519 (T10516-C)
 * @saga T10516 (SG-DOCS-CLI-SIMPLIFICATION)
 * @see packages/core/src/store/attachment-store.ts (doc registry)
 * @see packages/core/src/store/blob-ops.ts (manifest.db blobs via llmtxt)
 * @see packages/core/src/docs/docs-ops.ts (publications ledger + status)
 */
import type { AttachmentMetadata, DocKind } from '@cleocode/contracts';
import { getProjectRoot } from '../paths.js';
import { createAttachmentStore } from '../store/attachment-store.js';
import type { BlobListEntry } from '../store/blob-ops.js';
import { blobList, blobOwners, blobRead, blobReadBySha } from '../store/blob-ops.js';
import {
  type AttachmentLifecycleStatus,
  isAttachmentLifecycleStatus,
} from '../store/schema/attachments.js';
import type { DocsPublicationRecord, DocsStatusResult } from './docs-ops.js';
import { resolveDisplayNumber } from './numbering.js';
import { readDocsPublications } from './publications-store.js';
import { similarityScore } from './slug-similarity.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * A fully-resolved document record surfaced by the read model.
 *
 * Unifies fields from the doc registry (`attachments`), manifest.db blobs,
 * and the `docs_publications` store ledger into a single envelope. Content
 * is NOT populated by default — callers that need the raw text must call
 * {@link DocsReadModel.fetchContent} separately. This keeps list/status
 * operations fast by avoiding unnecessary blob reads.
 */
export interface ResolvedDoc {
  /** Attachment UUID (tasks.db) or SHA-256 hex (blob store). Always set. */
  readonly id: string;
  /** SHA-256 content hash. The canonical content address. */
  readonly sha256: string;
  /** Document taxonomy kind (e.g. 'adr', 'spec', 'research'). Null for raw blobs. */
  readonly kind: DocKind | null;
  /** Display title. Falls back to slug, then blob name. */
  readonly title: string | null;
  /** Stable human-readable slug from attachments.slug. Null for slug-less blobs. */
  readonly slug: string | null;
  /**
   * The DISPLAY number to render for this doc (e.g. ADR "051"), decoupled from
   * the slug (T11875). Resolved via {@link resolveDisplayNumber}: the stored
   * `attachments.display_alias` wins when set, else the slug-derived number, else
   * `null` for non-numbered / slug-less docs.
   */
  readonly displayNumber: number | null;
  /** Owner entity ID (task/session/observation ID). */
  readonly ownerId: string;
  /** Owner entity type. */
  readonly ownerType: string;
  /** Attachment or blob name (e.g. "spec.md"). */
  readonly blobName: string;
  /** Byte size of the stored content. */
  readonly sizeBytes: number;
  /**
   * Number of owners referencing this doc, sourced from `attachments.ref_count`
   * in tasks.db. Zero for manifest-only blobs (which have no ref-count concept)
   * and for freshly-added docs not yet attached to an owner. Surfacing the real
   * value keeps `docs list` consistent with the `docs add` response (T11572).
   */
  readonly refCount: number;
  /** IANA MIME type, when known. */
  readonly mimeType: string | null;
  /** Human-readable summary from attachments.summary. */
  readonly summary: string | null;
  /** Lifecycle status: 'active', 'archived', 'draft', etc. */
  readonly lifecycleStatus: string;
  /** ISO 8601 creation timestamp from the primary store. */
  readonly createdAt: string;
  /** Project-root-relative published file path, or null if unpublished. */
  readonly publishedPath: string | null;
  /** ISO 8601 timestamp of latest publish, or null if unpublished. */
  readonly publishedAt: string | null;
  /** SHA of the blob at the time of publish, or null if unpublished. */
  readonly lastPublishedBlobSha: string | null;
  /** Drift classification between published file and backing blob. */
  readonly publicationDrift: 'in-sync' | 'modified' | 'deleted' | 'unpublished';
  /** Which backing store this doc was resolved from. */
  readonly source: 'tasks-db' | 'manifest-db' | 'merged';
  /**
   * How a slug lookup resolved (T14288): `uid` through the doc's immutable
   * conduit identity to its head, `legacy` through the registry row of a doc
   * with no version history yet. Absent for non-slug lookups.
   */
  readonly identity?: 'uid' | 'legacy';
  /** The immutable doc uid when {@link identity} is `uid`. */
  readonly docUid?: string;
  /** The slug of the current doc, when this row is an earlier version of it (T16616). */
  readonly revisionOf?: string;
  /** Set when {@link revisionOf} is a guess from the title, not read from the history (T16616). */
  readonly revisionGuessed?: true;
}

/**
 * Discriminated result of {@link DocsReadModel.fetchDecoded}.
 *
 * The success arm carries both the resolved doc record and its decoded
 * UTF-8 body; the failure arms distinguish a missing reference from a
 * resolvable doc whose blob could not be read.
 */
export type DecodedDocResult =
  | {
      readonly ok: true;
      readonly doc: ResolvedDoc;
      readonly content: string;
      /** Set when the ref resolved by a case-insensitive slug match (T14872). */
      readonly note?: string;
    }
  | ({ readonly ok: false; readonly reason: 'not-found' } & DocRefMiss)
  | { readonly ok: false; readonly reason: 'no-content'; readonly doc: ResolvedDoc };

/**
 * Why a doc ref resolved nothing (T14872): the nearest existing slugs, best
 * first, and whether the ref looks like a file path rather than a doc ref.
 */
export interface DocRefMiss {
  /** Up to {@link MAX_DOC_REF_CANDIDATES} nearest listed slugs, best first. */
  readonly candidates: readonly string[];
  /** True when the ref is a file path (contains a path separator or starts with `~`). */
  readonly isFilePath: boolean;
}

/**
 * Result of {@link DocsReadModel.resolveRef} (T14872).
 *
 * The success arm carries a `note` when the ref matched a listed slug only
 * case-insensitively; the failure arm carries the nearest-slug hints.
 */
export type DocRefResolution =
  | { readonly ok: true; readonly doc: ResolvedDoc; readonly note?: string }
  | ({ readonly ok: false } & DocRefMiss);

/** Docs whose title is read to find the one some words name (T16616). */
const TITLE_PROBE = 32;

/** The largest body without a text type that is read to see whether it is text. */
const MAX_PROBE_BYTES = 1024 * 1024;

/** A registered kind that the built-in {@link DocKind} union does not list. */
const PLAN_KIND: string = 'plan';

/** The most nearest-slug candidates a doc-ref miss reports (T14872). */
export const MAX_DOC_REF_CANDIDATES = 5;

/**
 * Filters for {@link DocsReadModel.listProjectDocs}.
 */
export interface ListProjectDocsOpts {
  /** Restrict to a single document kind. */
  kind?: string;
  /**
   * Maximum number of results. Default: every match (T14115: a silent 200
   * cap hid 97% of a 6,307-doc store from `cleo docs list --limit 0`).
   */
  limit?: number;
  /** Whether to only return docs with a slug. Default: false. */
  sluggedOnly?: boolean;
  /** Whether to include unpublished docs. Default: true. */
  includeUnpublished?: boolean;
}

/**
 * Options for constructing a {@link DocsReadModel}.
 */
export interface DocsReadModelOptions {
  /**
   * Absolute path to the CLEO project root (the directory containing `.cleo/`).
   * Defaults to {@link getProjectRoot}() when omitted.
   */
  projectRoot?: string;
}

// ---------------------------------------------------------------------------
// DocsReadModel implementation
// ---------------------------------------------------------------------------

/**
 * Unified read-side query model for the CLEO docs system.
 *
 * Hides the multi-store reality (the `attachments` doc registry, manifest.db
 * blobs, and the `docs_publications` store ledger) behind a single typed
 * query surface. CLI command handlers should depend on this class rather
 * than calling `AttachmentStore`, `blobList`, or the publications-store
 * accessors directly.
 *
 * Construction is cheap — the underlying stores are opened lazily on
 * first use and closed via {@link close}.
 *
 * @example
 * ```ts
 * const model = createDocsReadModel({ projectRoot: '/path/to/project' });
 *
 * // Resolve the latest version of an ADR by slug
 * const doc = await model.resolveBySlug('adr-068-db-charter');
 *
 * // List all docs owned by a task
 * const docs = await model.resolveByOwner('T11049');
 *
 * // Check publication status
 * const pubs = await model.listProjectDocs({ sluggedOnly: true });
 * ```
 */
export class DocsReadModel {
  private readonly projectRoot: string;
  private publicationCache: Promise<DocsPublicationRecord[]> | null = null;

  constructor(options: DocsReadModelOptions = {}) {
    this.projectRoot = options.projectRoot ?? getProjectRoot();
  }

  // -----------------------------------------------------------------------
  // Core resolution methods
  // -----------------------------------------------------------------------

  /**
   * Resolve a single document by its stable slug.
   *
   * Queries the tasks.db attachments table for a row whose `slug` column
   * matches. When found, enriches the result with blob-store metadata and
   * publication status.
   *
   * @param slug - The exact slug to look up (case-sensitive).
   * @returns A resolved doc, or `null` if no attachment carries this slug.
   */
  async resolveBySlug(slug: string): Promise<ResolvedDoc | null> {
    // T14288: slug (live or alias) → doc uid → head → content; a doc with no
    // version history yet resolves through its registry row (`legacy`).
    const { resolveDocRef } = await import('./slug-rename.js');
    const ref = await resolveDocRef(this.projectRoot, slug);
    if (!ref) return null;
    const meta = await createAttachmentStore().getMetadata(ref.ownRow.id, this.projectRoot);
    if (!meta) return null;
    const doc = await this.enrichFromTasksDb(meta, {
      slug: ref.slug,
      type: ref.meta.docType,
      summary: ref.meta.summary,
      lifecycleStatus: isAttachmentLifecycleStatus(ref.meta.lifecycleStatus)
        ? ref.meta.lifecycleStatus
        : ref.ownRow.lifecycleStatus,
      displayAlias: ref.meta.displayAlias,
    });
    return {
      ...doc,
      // The head's bytes, even when its content has no registry row of its own.
      sha256: ref.sha256,
      slug: ref.slug,
      identity: ref.identity,
      ...(ref.docUid !== null ? { docUid: ref.docUid } : {}),
    };
  }

  /**
   * Resolve all documents owned by a given entity.
   *
   * Merges results from both tasks.db (via `listByOwner`) and manifest.db
   * (via `blobList`). A manifest entry whose text a listed row of this owner already
   * shows, for the document that has its name, is not listed again (T16544).
   *
   * @param ownerId - Task, session, or observation ID (e.g. "T11049").
   * @param opts.ownerType - Owner type. Defaults to 'task'.
   * @param opts.kind - Optional kind filter.
   * @returns Array of resolved docs (may be empty).
   */
  async resolveByOwner(
    ownerId: string,
    opts?: { ownerType?: string; kind?: string },
  ): Promise<ResolvedDoc[]> {
    const ownerType = opts?.ownerType ?? 'task';
    const kindFilter = opts?.kind ?? null;

    const { entriesNotShown } = await import('./document-copies.js');
    const [attachmentDocs, blobDocs] = await Promise.all([
      this.resolveFromTasksDbByOwner(ownerId, ownerType),
      this.resolveFromManifestByOwner(ownerId),
    ]);

    let results = [
      ...attachmentDocs,
      ...(await entriesNotShown(this.projectRoot, attachmentDocs, blobDocs)),
    ];
    if (kindFilter) results = results.filter((d) => d.kind === kindFilter);
    return results;
  }

  /**
   * Resolve a single document by attachment ID or SHA-256 content hash.
   *
   * Searches attachment metadata by exact ID or full SHA-256 first, without
   * requiring content bytes. Falls back to the blob store by SHA-256.
   * Ambiguous ID/hash matches remain explicit failures.
   *
   * @param id - Attachment UUID or 64-char hex SHA-256.
   * @returns A resolved doc, or `null` if no match is found.
   */
  async resolveByAttachmentId(id: string): Promise<ResolvedDoc | null> {
    // Try tasks.db first (attachment UUIDs look like `att_<...>` or UUID)
    const store = createAttachmentStore();
    const meta = await store.getMetadata(id, this.projectRoot);
    if (meta) {
      // Fetch extras (slug, type, displayAlias) from the row
      const extras = await store.getExtras(meta.id, this.projectRoot);
      return this.enrichFromTasksDb(meta, {
        slug: extras?.slug ?? null,
        type: extras?.type ?? null,
        summary: null,
        lifecycleStatus: 'active',
        displayAlias: extras?.displayAlias ?? null,
      });
    }

    // Fall back to blob-store lookup by SHA-256
    return this.resolveFromBlobStoreBySha(id);
  }

  /**
   * Resolve a document by blob name within an owner's scope.
   *
   * Typical use: looking up the latest version of a published doc where
   * you know the owner and the blob name but not the slug.
   *
   * @param ownerId - Owner entity ID.
   * @param blobName - The blob/attachment name.
   * @returns A resolved doc, or `null` if not found.
   */
  async resolveByBlobName(ownerId: string, blobName: string): Promise<ResolvedDoc | null> {
    // Try the blob store first (manifest.db, fast path)
    const bytes = await blobRead(ownerId, blobName, this.projectRoot);
    if (bytes) {
      const blobs = await blobList(ownerId, this.projectRoot).catch(() => []);
      const match = blobs.find((b) => b.name === blobName);
      if (match) {
        return this.buildFromBlobEntry(ownerId, match);
      }
    }

    // Fall back to tasks.db — list by owner and filter by name
    const ownerDocs = await this.resolveByOwner(ownerId);
    const match = ownerDocs.find((d) => d.blobName === blobName);
    return match ?? null;
  }

  /**
   * Resolve the latest version of a document by slug.
   *
   * Alias for {@link resolveBySlug} with version semantic baked into the
   * name so callers (status/fetch/publish/list commands) know this is the
   * canonical "latest" resolution path.
   *
   * @param slug - Stable slug.
   * @returns The latest resolved doc, or `null`.
   */
  async resolveLatest(slug: string): Promise<ResolvedDoc | null> {
    return this.resolveBySlug(slug);
  }

  // -----------------------------------------------------------------------
  // List operations
  // -----------------------------------------------------------------------

  /**
   * List all documents in the project, merged from all backing stores.
   *
   * Each registry document is listed once, whatever its owners, and each of its
   * earlier versions once, marked with `revisionOf` (T16616). A blob store entry
   * is left out only when a listed row of its owner already shows its text, for the
   * document that has its name (T16544); its name still opens ({@link resolveRef}).
   *
   * @param opts - Optional filters and pagination.
   * @returns Array of resolved docs sorted by creation date (newest first).
   */
  async listProjectDocs(opts?: ListProjectDocsOpts): Promise<ResolvedDoc[]> {
    return this.projectDocs(opts, false);
  }

  /** The project's documents; with `everyEntry`, also the file entries a list leaves out. */
  private async projectDocs(
    opts: ListProjectDocsOpts | undefined,
    everyEntry: boolean,
  ): Promise<ResolvedDoc[]> {
    const limit = opts?.limit !== undefined && opts.limit > 0 ? opts.limit : undefined;
    const kindFilter = opts?.kind ?? null;

    const { entriesNotShown } = await import('./document-copies.js');
    const [attachmentDocs, blobDocs, publications] = await Promise.all([
      this.resolveAllFromTasksDb(),
      this.resolveAllFromManifest(),
      this.loadPublications(),
    ]);

    // One entry per document: a slugless one has a row here for each of its owners.
    const merged = new Map<string, ResolvedDoc>();

    for (const doc of attachmentDocs) {
      const key = doc.slug ?? doc.id;
      if (!merged.has(key)) merged.set(key, doc);
    }

    const entries = everyEntry
      ? await this.entriesThatOpen(attachmentDocs, blobDocs)
      : await entriesNotShown(this.projectRoot, [...merged.values()], blobDocs);
    for (const doc of entries) merged.set(`${doc.ownerId}:${doc.blobName}`, doc);

    // Annotate with publication status
    for (const [, doc] of merged) {
      const pub = publications.find(
        (p) => p.ownerId === doc.ownerId && p.blobName === doc.blobName,
      );
      if (pub) {
        (doc as MutableResolvedDoc).publishedPath = pub.publishedPath;
        (doc as MutableResolvedDoc).publishedAt = pub.publishedAt;
        (doc as MutableResolvedDoc).lastPublishedBlobSha = pub.lastBlobSha;
        (doc as MutableResolvedDoc).publicationDrift =
          pub.lastBlobSha === doc.sha256 ? 'in-sync' : 'modified';
      }
    }

    let results = Array.from(merged.values());
    if (kindFilter) results = results.filter((d) => d.kind === kindFilter);
    if (opts?.sluggedOnly) results = results.filter((d) => d.slug !== null);
    if (opts?.includeUnpublished === false) {
      results = results.filter((d) => d.publishedPath !== null);
    }

    // Sort by createdAt descending
    results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return limit === undefined ? results : results.slice(0, limit);
  }

  /**
   * The file entries whose name can open. The file name of a row without a slug opens nothing:
   * it can be an earlier version's. A row that yielded its slug hides no name (T16544).
   */
  private async entriesThatOpen(
    attachmentDocs: readonly ResolvedDoc[],
    entries: readonly ResolvedDoc[],
  ): Promise<ResolvedDoc[]> {
    const rows = await createAttachmentStore().listAllInProject(this.projectRoot);
    const unnamed = new Set(rows.flatMap((row) => (row.slug === null ? [row.metadata.id] : [])));
    const rowNames = new Set(
      attachmentDocs.flatMap((doc) =>
        doc.slug === null && unnamed.has(doc.id) ? [`${doc.ownerId}:${doc.blobName}`] : [],
      ),
    );
    return entries.filter((doc) => !rowNames.has(`${doc.ownerId}:${doc.blobName}`));
  }

  // -----------------------------------------------------------------------
  // Content fetching
  // -----------------------------------------------------------------------

  /**
   * Fetch the raw content bytes for a resolved document.
   *
   * The read model's resolution methods do NOT load content by default
   * (keeps list/status operations fast). Call this when you need the
   * actual text/bytes.
   *
   * Content is read from the blob store ONLY (T13362). A doc whose bytes were
   * never mirrored into it is healed on this read from hash-verified legacy
   * bytes when they exist (T13705, inside `blobReadBySha`); otherwise `null`.
   *
   * @param doc - A resolved doc (from any resolution method).
   * @returns The raw content as a UTF-8 string, or `null` if the blob
   *          cannot be read.
   */
  async fetchContent(doc: ResolvedDoc): Promise<string | null> {
    const bytes = await blobReadBySha(doc.sha256, this.projectRoot);
    if (!bytes) return null;
    return new TextDecoder().decode(bytes);
  }

  /**
   * Resolve a reference (slug, attachment ID, or SHA-256) and return its
   * decoded UTF-8 body in a single call.
   *
   * Convenience wrapper around the resolve → {@link fetchContent} two-step
   * used by agent-facing surfaces (e.g. `cleo docs fetch --content`) that
   * want the raw document text without first hand-decoding the base64
   * `bytesBase64` field from the LAFS fetch envelope (T10970).
   *
   * Resolution order mirrors the canonical fetch path: slug first (the
   * common agent ergonomic), then attachment ID / SHA-256 content address.
   *
   * @param ref - Slug, attachment UUID, or 64-char hex SHA-256.
   * @returns A discriminated result:
   *   - `{ ok: true, doc, content }` when the ref resolved AND content was
   *     retrievable.
   *   - `{ ok: false, reason: 'not-found' }` when no doc carries the ref.
   *   - `{ ok: false, reason: 'no-content', doc }` when the doc metadata
   *     exists but its blob could not be read (e.g. purged or unpublished).
   */
  async fetchDecoded(ref: string): Promise<DecodedDocResult> {
    const resolved = await this.resolveRef(ref);
    if (!resolved.ok) {
      return {
        ok: false,
        reason: 'not-found',
        candidates: resolved.candidates,
        isFilePath: resolved.isFilePath,
      };
    }
    const { doc } = resolved;

    const content = await this.fetchContent(doc);
    if (content === null) return { ok: false, reason: 'no-content', doc };

    return { ok: true, doc, content, ...(resolved.note ? { note: resolved.note } : {}) };
  }

  /**
   * Resolve a doc reference the way every fetch surface does (T14872).
   *
   * Order: the doc registry by slug ({@link resolveBySlug}), then attachment
   * ID / SHA-256 ({@link resolveByAttachmentId}). Only on a miss does it read
   * the project's documents and file entries, so every slug `cleo docs list`
   * shows resolves, and so does the slug of a file entry the list leaves out as
   * the copy of a document it shows (T16544); a unique
   * case-insensitive slug match resolves too, with a `note`. Plain words
   * resolve the same way when they name one current doc (T16616). Otherwise it
   * returns the docs the words fit, or the nearest listed slugs.
   *
   * @param ref - Slug, attachment UUID, 64-char hex SHA-256, or the words of a name.
   * @returns The resolved doc, or the miss with nearest-slug candidates.
   */
  async resolveRef(ref: string): Promise<DocRefResolution> {
    const direct = (await this.resolveBySlug(ref)) ?? (await this.resolveByAttachmentId(ref));
    if (direct) return { ok: true, doc: direct };

    const listed = (await this.projectDocs(undefined, true)).filter(
      (d): d is ResolvedDoc & { slug: string } => d.slug !== null,
    );
    // Entries of an owner that only the blob store names count when nothing else fits (T16544).
    const owners = await this.recordedOwners();
    const recorded = listed.filter((d) => d.source !== 'manifest-db' || owners.has(d.ownerId));
    let found = await this.findNamed(ref, recorded);
    if (found.doc === undefined && found.fits.length === 0 && recorded.length < listed.length) {
      found = await this.findNamed(ref, listed);
    }
    const { doc, note, fits } = found;
    if (doc !== undefined) return { ok: true, doc, ...(note !== undefined ? { note } : {}) };

    const isFilePath = isFilePathRef(ref);
    if (fits.length > 1)
      return { ok: false, candidates: fits.slice(0, MAX_DOC_REF_CANDIDATES), isFilePath };
    return {
      ok: false,
      candidates: nearestDocSlugs(
        isFilePath ? fileStem(ref) : ref,
        listed.map((d) => d.slug),
      ),
      isFilePath,
    };
  }

  /** The doc a name opens among these: its slug, in another case, or the words of its name. */
  private async findNamed(
    ref: string,
    listed: ReadonlyArray<ResolvedDoc & { slug: string }>,
  ): Promise<{ doc?: ResolvedDoc; note?: string; fits: string[] }> {
    const exact = listed.find((d) => d.slug === ref);
    if (exact) return { doc: exact, fits: [] };

    const lower = ref.toLowerCase();
    const folded = [
      ...new Set(listed.filter((d) => d.slug.toLowerCase() === lower).map((d) => d.slug)),
    ];
    if (folded.length === 1) {
      const slug = folded[0] as string;
      const doc = (await this.resolveBySlug(slug)) ?? listed.find((d) => d.slug === slug);
      const note = `resolved '${ref}' to slug '${slug}' (case-insensitive)`;
      if (doc) return { doc, note, fits: [] };
    }

    // Only words, never a mistyped slug: `adr-12` must not open `adr-123`.
    const words = !isFilePathRef(ref) && /\S\s+\S/.test(ref);
    const fits = words ? await this.docsNamed(ref, listed) : [];
    const [only] = fits;
    if (only !== undefined && fits.length === 1) {
      const doc = (await this.resolveBySlug(only)) ?? listed.find((d) => d.slug === only);
      if (doc) return { doc, note: `resolved '${ref}' to slug '${only}' (its name)`, fits };
    }
    return { fits };
  }

  /**
   * The current docs whose name holds every word (T16616): the one whose slug
   * or title is exactly these words, else those with all of them in the slug
   * or in the title. Where docs of the registry fit as well as file entries,
   * the entries do not count (T16544).
   */
  private async docsNamed(
    words: string,
    listed: ReadonlyArray<ResolvedDoc & { slug: string }>,
  ): Promise<string[]> {
    const { foldDocName, isOlderDoc } = await import('./older-revisions.js');
    const wanted = foldDocName(words);
    const parts = wanted.split(' ');
    const holds = (name: string): boolean => {
      const has = new Set(foldDocName(name).split(' '));
      return parts.every((part) => has.has(part));
    };
    const live = new Map(listed.flatMap((d) => (isOlderDoc(d) ? [] : [[d.slug, d] as const])));
    const slugs = [...live.keys()];
    const registry = new Set(listed.flatMap((d) => (d.source === 'manifest-db' ? [] : [d.slug])));
    const best = (fits: string[]): string[] => {
      const docs = fits.filter((slug) => registry.has(slug));
      return docs.length > 0 ? docs : fits;
    };
    const exact = slugs.filter((slug) => foldDocName(slug) === wanted);
    if (exact.length > 0) return best(exact);
    const { searchDocsFts } = await import('./docs-fts.js');
    const titles = new Map<string, string>();
    for (const slug of (await searchDocsFts(this.projectRoot, words, TITLE_PROBE)) ?? []) {
      const doc = live.get(slug);
      if (doc) titles.set(slug, await this.titleOf(doc));
    }
    const titled = [...titles].filter(([, title]) => foldDocName(title) === wanted);
    if (titled.length > 0) return best(titled.map(([slug]) => slug));
    const byTitle = [...titles].flatMap(([slug, title]) => (holds(title) ? [slug] : []));
    return best([...new Set([...slugs.filter(holds), ...byTitle])]);
  }

  /**
   * What to call a doc (T16616): its first heading, else its summary, else its
   * slug or file name.
   *
   * @param doc - A resolved doc.
   * @returns The title; the attachment id when nothing else names it.
   */
  async titleOf(doc: ResolvedDoc): Promise<string> {
    return (await this.headingOf(doc)) ?? doc.summary ?? doc.title ?? doc.id;
  }

  /** The first heading of a text doc, or null without one or without its bytes. */
  private async headingOf(doc: ResolvedDoc): Promise<string | null> {
    const { isTextMime } = await import('./fetch-result.js');
    // Old text docs are stored as `application/octet-stream`: judge those by their bytes.
    const unnamed = doc.mimeType === 'application/octet-stream' && doc.sizeBytes <= MAX_PROBE_BYTES;
    if (!isTextMime(doc.mimeType) && !unnamed) return null;
    const text = await this.fetchContent(doc).catch(() => null);
    if (text === null || (unnamed && /[\0\uFFFD]/.test(text))) return null;
    const { markdownTitle } = await import('./duplicate-check.js');
    return markdownTitle(text);
  }

  /**
   * Mark the plans that look like an old version although no history says so
   * (T16616): updates made before docs had a history left the old plan as a row
   * without a slug. Such a row is taken for an old version when the same owner
   * has a newer plan with a slug and the same title. It is a guess, and marked
   * as one. Plans only: other kinds often share a title, such as "Handoff".
   *
   * @param docs - Listed docs, each with its owner.
   * @returns The same docs in the same order, the guessed ones with `revisionOf`.
   */
  async markLikelyOldPlans(docs: readonly ResolvedDoc[]): Promise<ResolvedDoc[]> {
    const plans = docs.filter((doc) => doc.kind === PLAN_KIND);
    const newerNamed = (old: ResolvedDoc) =>
      plans.filter(
        (doc) => doc.slug && doc.ownerId === old.ownerId && doc.createdAt > old.createdAt,
      );
    const loose = plans.filter((doc) => !doc.slug && doc.revisionOf === undefined);
    const { foldDocName } = await import('./older-revisions.js');
    const titles = new Map<string, string>();
    const titled = async (doc: ResolvedDoc): Promise<string> => {
      const known = titles.get(doc.id) ?? foldDocName((await this.headingOf(doc)) ?? '');
      titles.set(doc.id, known);
      return known;
    };
    const guesses = new Map<ResolvedDoc, string>();
    for (const old of loose) {
      // The newest plan with this title is the one to read.
      const candidates = newerNamed(old).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      for (const doc of candidates) {
        const title = await titled(old);
        if (title === '') break;
        if (doc.slug && (await titled(doc)) === title) {
          guesses.set(old, doc.slug);
          break;
        }
      }
    }
    return docs.map((doc): ResolvedDoc => {
      const revisionOf = guesses.get(doc);
      return revisionOf === undefined ? doc : { ...doc, revisionOf, revisionGuessed: true };
    });
  }

  /**
   * Fetch content for multiple docs in parallel.
   *
   * @param docs - Resolved docs array.
   * @returns Map of doc id → content string. Docs whose content could
   *          not be fetched are omitted.
   */
  async fetchContentBatch(docs: ResolvedDoc[]): Promise<Map<string, string>> {
    const results = await Promise.all(
      docs.map(async (d) => {
        const content = await this.fetchContent(d);
        return { id: d.id, content };
      }),
    );
    const map = new Map<string, string>();
    for (const { id, content } of results) {
      if (content !== null) map.set(id, content);
    }
    return map;
  }

  // -----------------------------------------------------------------------
  // Cleanup
  // -----------------------------------------------------------------------

  /**
   * Release any cached resources. The read model is stateless aside from
   * the publication cache; calling this is optional but recommended for
   * long-running processes to free memory.
   */
  close(): void {
    this.publicationCache = null;
  }

  // -----------------------------------------------------------------------
  // Publication status
  // -----------------------------------------------------------------------

  /**
   * Check publication status for all published docs.
   *
   * Delegates to {@link statusDocs} so `cleo docs status`, the doctor and
   * every other caller share one drift classification (T14135), including the
   * default-branch and unmerged-worktree cases.
   *
   * @param projectRootOverride - Store root (default: the model's project root).
   * @param checkoutRoot - Where the mirror files are read (default: the store
   *   root); the invoking CLEO worktree when run from one (T14188).
   */
  async status(projectRootOverride?: string, checkoutRoot?: string): Promise<DocsStatusResult> {
    const { statusDocs } = await import('./docs-ops.js');
    return statusDocs({
      projectRoot: projectRootOverride ?? this.projectRoot,
      ...(checkoutRoot !== undefined ? { checkoutRoot } : {}),
    });
  }

  // -----------------------------------------------------------------------
  // Private: resolution helpers
  // -----------------------------------------------------------------------

  /**
   * Resolve docs from tasks.db attachments for a given owner.
   */
  private async resolveFromTasksDbByOwner(
    ownerId: string,
    ownerType: string,
  ): Promise<ResolvedDoc[]> {
    const store = createAttachmentStore();
    const metas = await store.listByOwner(ownerType, ownerId, this.projectRoot);

    // T14288: an attachment that is a doc's head content carries the doc's
    // live slug and identity metadata; any other row its own extras.
    const { listDocRefs } = await import('./slug-rename.js');
    const refByRowId = new Map(
      (metas.length > 0 ? await listDocRefs(this.projectRoot) : []).map((r) => [r.ownRow.id, r]),
    );
    const owned = new Map(
      (metas.length > 0 ? await store.listAllInProject(this.projectRoot, { ownerId }) : []).map(
        (row) => [row.metadata.id, row],
      ),
    );
    const revisions = metas.length > 0 ? await this.revisions() : new Map<string, string>();
    const results: ResolvedDoc[] = [];
    for (const meta of metas) {
      const ref = refByRowId.get(meta.id);
      const extras = ref ? null : await store.getExtras(meta.id, this.projectRoot);
      const doc = await this.enrichFromTasksDb(ref ? { ...meta, sha256: ref.sha256 } : meta, {
        slug: ref?.slug ?? extras?.slug ?? null,
        type: ref ? ref.meta.docType : (extras?.type ?? null),
        summary: ref?.meta.summary ?? null,
        lifecycleStatus:
          ref?.meta.lifecycleStatus ?? owned.get(meta.id)?.lifecycleStatus ?? 'active',
        displayAlias: ref ? ref.meta.displayAlias : (extras?.displayAlias ?? null),
      });
      const revisionOf = revisions.get(meta.id);
      // The slug a version yielded names no document.
      results.push(revisionOf === undefined ? doc : { ...doc, slug: null, revisionOf });
    }
    return results;
  }

  /**
   * Resolve ALL docs from tasks.db.
   */
  private async resolveAllFromTasksDb(): Promise<ResolvedDoc[]> {
    const store = createAttachmentStore();
    const all = await store.listAllInProject(this.projectRoot);
    // T14288: a slugged doc is listed once, through its identity: its head
    // content's row (with that row's owner) under its live slug and identity
    // metadata. Slug-less attachments are listed as their rows.
    const { listDocRefs } = await import('./slug-rename.js');
    const refs = await listDocRefs(this.projectRoot);
    const headRowIds = new Set(refs.flatMap((r) => [r.row.id, r.ownRow.id]));
    const rows: typeof all = [];
    for (const ref of refs) {
      const owned =
        all.find((row) => row.metadata.id === ref.ownRow.id) ??
        all.find((row) => row.metadata.id === ref.row.id);
      if (!owned) continue;
      rows.push({
        ...owned,
        metadata: { ...owned.metadata, sha256: ref.sha256 },
        slug: ref.slug,
        type: ref.meta.docType,
        summary: ref.meta.summary,
        lifecycleStatus: isAttachmentLifecycleStatus(ref.meta.lifecycleStatus)
          ? ref.meta.lifecycleStatus
          : owned.lifecycleStatus,
        displayAlias: ref.meta.displayAlias,
      });
    }
    const revisions = await this.revisions();
    for (const row of all) {
      if (headRowIds.has(row.metadata.id)) continue;
      // The slug a version yielded names no document.
      if (row.slug === null || revisions.has(row.metadata.id)) rows.push({ ...row, slug: null });
    }
    return rows.map((row) => {
      const revisionOf = revisions.get(row.metadata.id);
      const name = extractBlobName(row.metadata);
      const size = extractBlobSize(row.metadata);
      const mime = extractBlobMime(row.metadata);
      return {
        id: row.metadata.id,
        sha256: row.metadata.sha256,
        kind: (row.type as DocKind) ?? null,
        title: row.slug ?? name ?? null,
        slug: row.slug,
        displayNumber: resolveDisplayNumber(row.slug, row.displayAlias),
        ownerId: row.ownerId,
        ownerType: row.ownerType,
        blobName: name ?? row.slug ?? row.metadata.id,
        sizeBytes: size,
        refCount: row.metadata.refCount,
        mimeType: mime,
        summary: row.summary,
        lifecycleStatus: row.lifecycleStatus,
        createdAt: row.metadata.createdAt,
        publishedPath: null,
        publishedAt: null,
        lastPublishedBlobSha: null,
        publicationDrift: 'unpublished' as const,
        source: 'tasks-db' as const,
        ...(revisionOf !== undefined ? { revisionOf } : {}),
      };
    });
  }

  /** The rows that are an earlier version of a doc, with its slug. */
  private async revisions(): Promise<Map<string, string>> {
    const { getDb } = await import('../store/sqlite.js');
    const { olderRevisions } = await import('./older-revisions.js');
    return olderRevisions(await getDb(this.projectRoot));
  }

  /**
   * Resolve docs from manifest.db blobs for a given owner.
   */
  private async resolveFromManifestByOwner(ownerId: string): Promise<ResolvedDoc[]> {
    const blobs = await blobList(ownerId, this.projectRoot).catch(() => []);
    return blobs.map((b) => this.buildResolvedDocFromBlob(ownerId, b));
  }

  /**
   * The owners to look up in manifest.db: those of the registry and the
   * publications ledger, then the others the manifest itself names. An owner
   * whose last registry document was removed keeps the docs that exist only
   * there (T16544).
   */
  private async manifestOwners(): Promise<Set<string>> {
    return new Set([
      ...(await this.recordedOwners()),
      ...(await blobOwners(this.projectRoot).catch(() => [])),
    ]);
  }

  /** The owners the registry and the publications ledger name. */
  private async recordedOwners(): Promise<Set<string>> {
    const rows = await createAttachmentStore().listAllInProject(this.projectRoot);
    return new Set([
      ...rows.map((row) => row.ownerId),
      ...(await this.loadPublications()).map((pub) => pub.ownerId),
    ]);
  }

  /** Resolve ALL docs from manifest.db, across all its owners. */
  private async resolveAllFromManifest(): Promise<ResolvedDoc[]> {
    const results: ResolvedDoc[] = [];
    for (const ownerId of await this.manifestOwners()) {
      const blobs = await blobList(ownerId, this.projectRoot).catch(() => []);
      for (const b of blobs) {
        results.push(this.buildResolvedDocFromBlob(ownerId, b));
      }
    }
    return results;
  }

  /**
   * Resolve a doc from the blob store by SHA-256 content hash.
   *
   * This requires scanning owners since manifest.db indexes by (owner, name).
   * For large projects this is expensive — prefer attachment-ID lookup.
   */
  private async resolveFromBlobStoreBySha(sha256: string): Promise<ResolvedDoc | null> {
    for (const ownerId of await this.manifestOwners()) {
      const blobs = await blobList(ownerId, this.projectRoot).catch(() => []);
      const match = blobs.find((b) => b.sha256 === sha256);
      if (match) return this.buildResolvedDocFromBlob(ownerId, match);
    }

    return null;
  }

  /**
   * Build a ResolvedDoc from a manifest.db blob entry.
   */
  private buildResolvedDocFromBlob(ownerId: string, entry: BlobListEntry): ResolvedDoc {
    // Derive kind from known taxonomy types
    const kind = inferDocKind(entry.name);
    const blobSlug = kind ? entry.name.replace(/\.md$/, '') : null;
    return {
      id: entry.sha256,
      sha256: entry.sha256,
      kind,
      title: entry.name,
      slug: blobSlug,
      // manifest.db blobs carry no display_alias column — derive from slug only.
      displayNumber: resolveDisplayNumber(blobSlug, null),
      ownerId,
      ownerType: detectOwnerType(ownerId),
      blobName: entry.name,
      sizeBytes: entry.sizeBytes,
      // manifest.db blobs are the content SSoT, not the ref-counted attachment
      // store — there is no per-owner ref_count to surface here.
      refCount: 0,
      mimeType: entry.mimeType ?? null,
      summary: null,
      lifecycleStatus: 'active',
      createdAt: new Date(0).toISOString(), // manifest.db does not track creation time
      publishedPath: null,
      publishedAt: null,
      lastPublishedBlobSha: null,
      publicationDrift: 'unpublished',
      source: 'manifest-db',
    };
  }

  /**
   * Build a ResolvedDoc from a blob entry.
   */
  private buildFromBlobEntry(ownerId: string, entry: BlobListEntry): ResolvedDoc {
    return this.buildResolvedDocFromBlob(ownerId, entry);
  }

  /**
   * Enrich a tasks.db attachment with blob-store and publication context.
   */
  private async enrichFromTasksDb(
    meta: AttachmentMetadata,
    extras: {
      slug: string | null;
      type: string | null;
      summary: string | null;
      lifecycleStatus: AttachmentLifecycleStatus | string | null;
      displayAlias: number | null;
    },
  ): Promise<ResolvedDoc> {
    const blobName = extractBlobName(meta);
    const size = extractBlobSize(meta);
    const mime = extractBlobMime(meta);
    const ownerId = inferOwnerIdFromMeta(meta);

    // Check publication status
    const publications = await this.loadPublications();
    const pub = publications.find(
      (p) => p.ownerId === ownerId && p.blobName === (blobName ?? extras.slug ?? ''),
    );

    let publicationDrift: ResolvedDoc['publicationDrift'] = 'unpublished';
    if (pub) {
      publicationDrift = pub.lastBlobSha === meta.sha256 ? 'in-sync' : 'modified';
    }

    return {
      id: meta.id,
      sha256: meta.sha256,
      kind: (extras.type as DocKind) ?? null,
      title: extras.slug ?? blobName ?? null,
      slug: extras.slug,
      displayNumber: resolveDisplayNumber(extras.slug, extras.displayAlias),
      ownerId,
      ownerType: detectOwnerType(ownerId),
      blobName: blobName ?? extras.slug ?? meta.id,
      sizeBytes: size,
      refCount: meta.refCount,
      mimeType: mime,
      summary: extras.summary,
      lifecycleStatus: extras.lifecycleStatus ?? 'active',
      createdAt: meta.createdAt,
      publishedPath: pub?.publishedPath ?? null,
      publishedAt: pub?.publishedAt ?? null,
      lastPublishedBlobSha: pub?.lastBlobSha ?? null,
      publicationDrift,
      source: 'tasks-db',
    };
  }

  /**
   * Load publications from the store ledger, cached in memory.
   *
   * Reads `docs_publications` rows through the publications-store accessor
   * (which carries the one-time legacy-JSON seed shim, T13362).
   */
  private async loadPublications(): Promise<DocsPublicationRecord[]> {
    if (this.publicationCache) return this.publicationCache;
    this.publicationCache = readDocsPublications(this.projectRoot);
    return this.publicationCache;
  }
}

// ---------------------------------------------------------------------------
// Internal mutable shape (used during enrichment)
// ---------------------------------------------------------------------------

interface MutableResolvedDoc {
  publishedPath?: string | null;
  publishedAt?: string | null;
  lastPublishedBlobSha?: string | null;
  publicationDrift?: ResolvedDoc['publicationDrift'];
}

// ---------------------------------------------------------------------------
// Attachment helper functions
// ---------------------------------------------------------------------------

/**
 * Extract a human-readable blob/attachment name from an AttachmentMetadata record.
 *
 * Handles all Attachment variant kinds:
 *   - `blob`        → `attachment.storageKey` (last segment); falls back to
 *                     legacy `name`/`blobId` fields when `storageKey` is absent
 *                     (T11262 — historic rows written before the contract was
 *                     enforced at the writer chokepoint).
 *   - `local-file`  → `path.basename(attachment.path)` (defensive against
 *                     missing `path`)
 *   - `url`         → the last path segment of the URL
 *   - `llms-txt`    → `"llms-txt"` (flat content, no file)
 *   - `llmtxt-doc`  → `"llmtxt-doc"` (pointer into llmtxt backend)
 *
 * Never throws on malformed input — always falls through to `null`.
 *
 * @task T11262
 */
export function extractBlobName(meta: AttachmentMetadata): string | null {
  const att = meta.attachment;
  // Legacy/malformed shape fallback (T11262). Some historic blob rows pre-date
  // the writer-chokepoint enforcement and carry `name`/`blobId` instead of
  // `storageKey`. Reading must NEVER throw on those rows — list/fetch must
  // remain functional even when a single project row is poisoned.
  const legacyName = (att as { name?: unknown }).name;
  switch (att.kind) {
    case 'blob': {
      const sk = (att as { storageKey?: unknown }).storageKey;
      if (typeof sk === 'string' && sk.length > 0) {
        return sk.split('/').pop() ?? null;
      }
      if (typeof legacyName === 'string' && legacyName.length > 0) {
        return legacyName;
      }
      return null;
    }
    case 'local-file': {
      const p = (att as { path?: unknown }).path;
      if (typeof p === 'string' && p.length > 0) {
        return p.split('/').pop() ?? null;
      }
      return null;
    }
    case 'url':
      try {
        const urlPath = new URL(att.url).pathname;
        return urlPath.split('/').pop() || null;
      } catch {
        return null;
      }
    case 'llms-txt':
      return 'llms-txt';
    case 'llmtxt-doc':
      return 'llmtxt-doc';
    default:
      return null;
  }
}

/**
 * Extract the byte size from an AttachmentMetadata record.
 *
 * Returns 0 for variants that do not carry a size field (url without cache,
 * llmtxt-doc).
 */
function extractBlobSize(meta: AttachmentMetadata): number {
  const att = meta.attachment;
  switch (att.kind) {
    case 'blob':
    case 'local-file':
      return att.size;
    case 'url':
      return att.cachedSha256 ? 0 : 0; // size not tracked for URLs
    default:
      return 0;
  }
}

/**
 * Extract the MIME type from an AttachmentMetadata record.
 */
function extractBlobMime(meta: AttachmentMetadata): string | null {
  const att = meta.attachment;
  switch (att.kind) {
    case 'blob':
      return att.mime ?? null;
    case 'local-file':
      return att.mime ?? null;
    case 'url':
      return att.mime ?? null;
    case 'llms-txt':
      return 'text/plain';
    default:
      return null;
  }
}

/**
 * Infer the likely owner ID for an attachment.
 *
 * Attachments are typically bound to tasks. This performs a best-effort
 * extraction from the attachment metadata. For attachments without clear
 * ownership, returns `'__docs__'` (the sentinel used by DocsAccessorImpl).
 */
function inferOwnerIdFromMeta(meta: AttachmentMetadata): string {
  const name = extractBlobName(meta);
  if (name) {
    const taskMatch = name.match(/T(\d+)/i);
    if (taskMatch) return `T${taskMatch[1]}`;
  }
  return '__docs__';
}

// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------

/**
 * Detect the owner type from an ID prefix.
 *
 * - T###       → 'task'
 * - ses_*      → 'session'
 * - O-*        → 'observation'
 * - (default)  → 'task'
 */
function detectOwnerType(id: string): string {
  if (/^T\d+$/i.test(id)) return 'task';
  if (id.startsWith('ses_')) return 'session';
  if (id.startsWith('O-')) return 'observation';
  return 'task';
}

/**
 * Infer the document kind from a blob/attachment filename.
 *
 * Recognises common naming conventions:
 *   - `adr-*`    → 'adr'
 *   - `*.spec.*` → 'spec'
 *   - `research*` → 'research'
 *   - `handoff*` → 'handoff'
 *   - `note*`    → 'note'
 */
function inferDocKind(name: string): DocKind | null {
  const lower = name.toLowerCase();
  if (lower.startsWith('adr-') || lower.includes('/adr/')) return 'adr';
  if (lower.includes('.spec.') || lower.startsWith('spec-')) return 'spec' as DocKind;
  if (lower.startsWith('research')) return 'research' as DocKind;
  if (lower.startsWith('handoff')) return 'handoff' as DocKind;
  if (lower.startsWith('note-') || lower === 'notes.md') return 'note' as DocKind;
  return null;
}

// ---------------------------------------------------------------------------
// Doc-ref miss hints (T14872)
// ---------------------------------------------------------------------------

/** Minimum edit-distance similarity for a slug to count as a near match. */
const NEAR_SLUG_MIN_SIMILARITY = 0.5;

/** True when a doc ref is a file path: it has a path separator or starts with `~`. */
function isFilePathRef(ref: string): boolean {
  return /[\\/]/.test(ref) || ref.startsWith('~');
}

/** The last path segment of a file ref, without its extension. */
function fileStem(ref: string): string {
  const base = ref.split(/[\\/]/).pop() ?? ref;
  return base.replace(/\.[^.]+$/, '');
}

/**
 * Rank listed slugs by nearness to `query` (T14872): a case-insensitive exact
 * match first, then containment either way (closest length first), then
 * edit-distance similarity of at least {@link NEAR_SLUG_MIN_SIMILARITY}.
 *
 * @param query - The ref that resolved nothing.
 * @param slugs - Every slug `docs list` shows.
 * @returns Up to {@link MAX_DOC_REF_CANDIDATES} distinct slugs, best first.
 */
export function nearestDocSlugs(query: string, slugs: readonly string[]): string[] {
  const q = query.toLowerCase();
  if (q.length === 0) return [];
  const scored: { slug: string; tier: number; score: number }[] = [];
  for (const slug of new Set(slugs)) {
    const s = slug.toLowerCase();
    if (s === q) {
      scored.push({ slug, tier: 0, score: 0 });
    } else if (s.includes(q) || q.includes(s)) {
      scored.push({ slug, tier: 1, score: Math.abs(s.length - q.length) });
    } else {
      const sim = similarityScore(q, s);
      if (sim >= NEAR_SLUG_MIN_SIMILARITY) scored.push({ slug, tier: 2, score: 1 - sim });
    }
  }
  scored.sort((a, b) => a.tier - b.tier || a.score - b.score || a.slug.localeCompare(b.slug));
  return scored.slice(0, MAX_DOC_REF_CANDIDATES).map((c) => c.slug);
}

/** The message, fix and details a doc-ref miss reports (T14872). */
export interface DocRefMissReport {
  /** Human-readable refusal naming the nearest slugs. */
  readonly message: string;
  /** One command that fixes it. */
  readonly fix: string;
  /** Structured payload for `error.details`. */
  readonly details: {
    readonly ref: string;
    readonly candidates: string[];
    readonly isFilePath: boolean;
  };
}

/**
 * Describe a doc ref that resolved nothing (T14872), shared by every fetch
 * surface (dispatch `docs.fetch`, CLI `docs fetch --content`).
 *
 * @param ref - The ref the caller passed.
 * @param miss - The miss from {@link DocsReadModel.resolveRef}.
 * @param opts.verb - The `cleo docs` verb the fix names (default `fetch`).
 * @param opts.flags - Flags the caller passed, kept in the fix (e.g. `--content`).
 * @returns The message, fix and details for an `E_NOT_FOUND` refusal.
 */
export function describeDocRefMiss(
  ref: string,
  miss: DocRefMiss,
  opts: { readonly verb?: 'fetch' | 'view'; readonly flags?: string } = {},
): DocRefMissReport {
  const candidates = [...miss.candidates];
  const details = { ref, candidates, isFilePath: miss.isFilePath };
  const verb = opts.verb ?? 'fetch';
  const flags = (opts.flags ?? '').trim() === '' ? '' : ` ${(opts.flags ?? '').trim()}`;
  const near = candidates.length > 0 ? ` Nearest slugs: ${candidates.join(', ')}.` : '';
  if (miss.isFilePath) {
    return {
      message: `'${ref}' is a file path, not a CLEO doc ref (slug, attachment ID or SHA-256).${near}`,
      fix:
        candidates.length > 0
          ? `cleo docs ${verb} ${candidates[0]}${flags}`
          : `Read the file directly, or import it with: cleo docs add <OWNER-ID> ${ref} --slug <kebab>`,
      details,
    };
  }
  const best = candidates[0];
  return {
    message: `Doc not found: ${ref}.${near}`,
    fix:
      best !== undefined
        ? `cleo docs ${verb} ${best}${flags}`
        : 'List available docs with: cleo docs list',
    details,
  };
}

// ---------------------------------------------------------------------------
// Factory function
// ---------------------------------------------------------------------------

/**
 * Create a DocsReadModel for the given project root.
 *
 * CLI command handlers should call this factory instead of constructing
 * `DocsReadModel` directly (follows ADR-069 Coordination Layers boundary).
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @returns A fully initialized DocsReadModel.
 */
export function createDocsReadModel(projectRoot?: string): DocsReadModel {
  return new DocsReadModel({ projectRoot });
}
