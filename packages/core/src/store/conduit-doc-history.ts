/**
 * Canonical accessors for the re-keyed CleoDocs conduit history family
 * (T13354 · spec `cleodocs-rearch-design` §3/§10 · D11165).
 *
 * Every write to `conduit_attachment_versions` / `conduit_attachment_approvals`
 * / `conduit_doc_slug_aliases` / `conduit_doc_heads` /
 * `conduit_attachment_contributors` / `section_crdt_states` goes through the
 * functions here, on the `openDualScopeDb` chokepoint's drizzle handle
 * ({@link getDb}) — gate 3 (no raw opens) and gate 28 (no raw writes to
 * syncing tables; the derived contributors rebuild is raw SQL by design and
 * exempt per (file, table) in `scripts/lint-no-raw-table-writes.mjs`).
 *
 * Semantics implemented here:
 *
 *   - Version identity is the row uid + `parent_version_uid` DAG;
 *     `version_number` is minted as a LOCAL display ordinal (max + 1 within
 *     the doc on this device) and is never a key.
 *   - Approvals are append-only; {@link revokeConduitAttachmentApproval}
 *     writes a tombstone row (`status: 'revoked'`).
 *   - The doc head projection keeps the max-HLC head; a losing concurrent
 *     head increments `conflict_count` and is recorded in
 *     `last_conflict_json` (typed merge rule `docs.head.max-hlc`).
 *   - `section_crdt_states` is local-only; nothing here syncs it, and an
 *     apply that lands a version rebases it via
 *     {@link rebaseSectionCrdtStates}.
 *
 * @module
 * @task T13354
 * @epic T13340
 * @saga T13339
 */

import { createHash, randomUUID } from 'node:crypto';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { DocsMigrateRekeySkip } from '@cleocode/contracts/operations/docs.js';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { CleoError } from '../errors.js';
import {
  birthFingerprint,
  isYieldedDocSlug,
  mintedRowUid,
  naturalRowUid,
  yieldedDocSlug,
} from './row-identity.js';
import {
  conduitAttachmentApprovals,
  conduitAttachmentContributors,
  conduitAttachments,
  conduitAttachmentVersions,
  conduitDocHeads,
  conduitDocSlugAliases,
  sectionCrdtStates,
} from './schema/cleo-project/conduit.js';
import type { ConduitDocMigrationLedgerRow } from './schema/cleo-project/docs.js';
import {
  conduitDocMigrationLedger,
  docsAttachmentRefs,
  docsAttachments,
} from './schema/cleo-project/docs.js';
import { getDb, getNativeDb, type NodeSQLiteDatabase } from './sqlite.js';

/**
 * Run one docs-projection write batch atomically (T13583).
 *
 * The section write path composes several accessors — section-state writes,
 * the version append, the head upsert, the rebase and the derived
 * contributors rebuild — and a failure halfway must not leave a non-head
 * version behind for the next update to fork onto. The drizzle handle from
 * {@link getDb} and the raw handle from {@link getNativeDb} are the same
 * underlying `DatabaseSync`, so a `BEGIN IMMEDIATE` on the raw handle
 * brackets every statement the accessors issue (the same pattern
 * `docs-update.ts` uses for its slug transfer).
 *
 * Constraint (T13583): every statement inside `fn` must resolve without a
 * real I/O yield — the docs projection satisfies this (sync-driver
 * accessors, sync `node:fs` blob reads/writes), so no other async writer can
 * interleave on this connection mid-transaction. A caller that awaits real
 * I/O inside `fn` breaks that guarantee; per-handle writer serialization is
 * the follow-up if such a caller appears.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param fn - The write batch; awaited between statements on this one
 *   connection, so no other writer can interleave inside the transaction.
 * @returns What `fn` returned.
 */
// @sync-invariant docs.head.max-hlc the version append, the head upsert and the rebase commit or roll back as one causal step; a half-landed projection cannot fork the next update
export async function withConduitDocWriteTransaction<T>(
  projectRoot: string,
  fn: () => Promise<T>,
): Promise<T> {
  await getDb(projectRoot);
  const native = getNativeDb(projectRoot);
  if (!native) {
    // @sync-invariant none:input-shape the projection requires an open project store; getDb above just opened it, so this is a broken environment, not row data — nothing was written
    throw new CleoError(
      ExitCode.GENERAL_ERROR,
      'conduit doc write transaction requires an initialised project store',
    );
  }
  native.prepare('BEGIN IMMEDIATE').run();
  try {
    const out = await fn();
    native.prepare('COMMIT').run();
    return out;
  } catch (err) {
    try {
      native.prepare('ROLLBACK').run();
    } catch {
      /* Auto-rolled back by SQLite on most errors. */
    }
    throw err;
  }
}

/** Row shape of `conduit_attachment_versions` as read back. */
export type ConduitAttachmentVersionRow = typeof conduitAttachmentVersions.$inferSelect;
/** Row shape of `conduit_attachment_approvals` as read back. */
export type ConduitAttachmentApprovalRow = typeof conduitAttachmentApprovals.$inferSelect;
/** Row shape of `conduit_doc_heads` as read back. */
export type ConduitDocHeadRow = typeof conduitDocHeads.$inferSelect;
/** Row shape of `section_crdt_states` as read back. */
export type SectionCrdtStateRow = typeof sectionCrdtStates.$inferSelect;

/** One recorded head conflict (the losing concurrent head). */
export interface ConduitDocHeadConflict {
  /** The losing head's version uid. */
  readonly versionUid: string;
  /** The losing head's HLC; of a conflict sync found, that of the head it lost to (T16726). */
  readonly hlc: string;
  /** ISO-8601 instant the conflict was recorded. */
  readonly recordedAt: string;
  /**
   * The winning head's version uid at recording time — both sides of the
   * conflict are named on the row (head `head_version_uid` + this).
   * (T13595)
   */
  readonly winnerVersionUid?: string;
  /** Versions of earlier conflicts nobody has settled yet, oldest first (T16726). */
  readonly earlierVersionUids?: readonly string[];
}

/**
 * Refuse an empty identifier at the write boundary.
 *
 * @param name - Field name for the message.
 * @param value - The value to check.
 */
function requireNonEmpty(name: string, value: string): void {
  if (value.trim().length === 0) {
    // @sync-invariant none:input-shape a blank identifier is refused before any write; nothing was written
    throw new CleoError(ExitCode.VALIDATION_ERROR, `${name} must be a non-empty string`);
  }
}

/** Keep all document reads on the caller's snapshot when one is supplied. */
export async function dbForDocRead(
  source: string | NodeSQLiteDatabase,
): Promise<NodeSQLiteDatabase> {
  return typeof source === 'string' ? getDb(source) : source;
}

/**
 * Resolve a document slug to its immutable row uid.
 *
 * Lookup order: the live slug on `conduit_attachments` first (a live id
 * always wins), then the newest alias in `conduit_doc_slug_aliases` (the
 * old-slug lookup, T13354 AC2).
 *
 * @param projectRoot - Project root or an already open read snapshot.
 * @param slug - The slug to resolve.
 * @returns The doc's `conduit_attachments.uid`, or `null` when unknown.
 */
export async function resolveConduitDocUid(
  projectRoot: string | NodeSQLiteDatabase,
  slug: string,
): Promise<string | null> {
  requireNonEmpty('slug', slug);
  const db = await dbForDocRead(projectRoot);
  const live = await db
    .select({ uid: conduitAttachments.uid })
    .from(conduitAttachments)
    .where(eq(conduitAttachments.slug, slug))
    .get();
  if (live?.uid) return live.uid;
  const alias = await db
    .select({ docUid: conduitDocSlugAliases.docUid })
    .from(conduitDocSlugAliases)
    .where(eq(conduitDocSlugAliases.slug, slug))
    .orderBy(desc(conduitDocSlugAliases.createdAt))
    .get();
  return alias?.docUid ?? null;
}

/** Transport owner and author of an adopted identity shell (`conversation_id`, `from_agent_id`). */
const ADOPT_SENTINEL = 'cleodocs';

/**
 * Whether a doc identity answers to a slug (T14288 PR 3b): a live slug on
 * `conduit_attachments` or an old slug in `conduit_doc_slug_aliases`. Slug
 * allocators check it beside the registry, so a new doc never takes a slug a
 * renamed doc's old links still reach.
 *
 * @param db - The project store's drizzle handle.
 * @param slug - The candidate slug.
 * @returns True when a doc identity answers to the slug.
 * @task T14288
 */
export async function isConduitDocSlug(
  db: Awaited<ReturnType<typeof getDb>>,
  slug: string,
): Promise<boolean> {
  const live = await db
    .select({ uid: conduitAttachments.uid })
    .from(conduitAttachments)
    .where(eq(conduitAttachments.slug, slug))
    .get();
  if (live) return true;
  const alias = await db
    .select({ uid: conduitDocSlugAliases.docUid })
    .from(conduitDocSlugAliases)
    .where(eq(conduitDocSlugAliases.slug, slug))
    .get();
  return alias !== undefined;
}

/**
 * The ONE identity recipe of a doc born in the registry (T14332): its uid,
 * birth fingerprint and birth facts, all functions of the doc's slug and its
 * registry row's `created_at` (a synced value), never of the device. Adopt on
 * first update ({@link ensureConduitDoc}), `docs add` (which adopts the row it
 * just stored) and the legacy migration ({@link importMigratedConduitDoc}) all
 * mint it, so two devices that bring the same doc into the conduit family by
 * different paths derive one `(uid, birth_fp)` and the receiver places the
 * peer's row as a duplicate (T13586).
 *
 * @param slug - The doc's slug.
 * @param birth - The registry row's `created_at`.
 * @param sha256 - The registry row's content hash.
 * @returns The doc's whole `conduit_attachments` identity row.
 * @task T14332
 */
export function legacyDocIdentity(
  slug: string,
  birth: string,
  sha256: string,
): typeof conduitAttachments.$inferInsert & { readonly uid: string } {
  return {
    slug,
    uid: mintedRowUid('project', 'conduit_attachments', [slug], birth),
    birthFp: birthFingerprint('conduit_attachments', birth, [ADOPT_SENTINEL, ADOPT_SENTINEL]),
    createdAt: birth,
    conversationId: ADOPT_SENTINEL,
    fromAgentId: ADOPT_SENTINEL,
    // A thin shell: the version rows carry the content addressing. Every
    // column is a synced fact, so both paths insert the identical row.
    content: Buffer.alloc(0),
    originalSize: 0,
    compressedSize: 0,
    contentHash: sha256,
    format: 'text',
    title: slug,
    tokens: 0,
  };
}

/**
 * Read one `conduit_attachments` row by its immutable uid.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param uid - The doc's `conduit_attachments.uid`.
 * @returns The attachment row, or `null` when unknown.
 * @task T13727 — `docs versions` conduit routing needs the row's live slug
 *   for display and `--name` filtering.
 */
export async function findConduitAttachmentByUid(
  projectRoot: string,
  uid: string,
): Promise<typeof conduitAttachments.$inferSelect | null> {
  requireNonEmpty('uid', uid);
  const db = await getDb(projectRoot);
  const row = await db
    .select()
    .from(conduitAttachments)
    .where(eq(conduitAttachments.uid, uid))
    .get();
  return row ?? null;
}

/**
 * Adopt a document into the conduit family on first sight (T13355).
 *
 * The docs write path (`docs/section-write-path.ts`) projects every doc
 * update through the section CRDT layer, whose history tables are keyed on
 * `conduit_attachments.uid`; a doc that only exists in the legacy
 * `attachments` registry has no conduit row yet, so this inserts one. The
 * row is a thin identity shell: the bytes live in the blob store, so
 * `content` carries an empty buffer and the sizes/hash describe nothing —
 * the version rows carry the real content addressing.
 *
 * `conversation_id` is the NOT NULL transport owner; docs adopted here use
 * the `cleodocs` sentinel (no FK — soft reference by design). Idempotent:
 * an existing live row (or alias-resolved uid) is returned with
 * `adopted: false`.
 *
 * Convergent identity (T13586): every birth fact of an adopted shell is a
 * function of the legacy doc, never of the adopting device — `created_at` is
 * the legacy registry row's `created_at` (a synced value), and
 * `from_agent_id` is the `cleodocs`
 * sentinel (the adopting author is recorded on the first version row). The
 * uid and birth fingerprint follow the standard minted recipe over those
 * facts, so two devices adopting the same legacy doc mint ONE (uid, birth_fp)
 * and the receiver places the peer's shell as a duplicate. A slug with no
 * legacy row is a new doc, not an adoption, and keeps the random mint.
 *
 * The registry holds one row per slug, and a docs update moves the slug onto
 * a NEW row stamped with the updating device's clock. A caller adopting
 * during an update therefore passes `legacyBirth`, the PRE-update row's
 * `created_at` (T13586 follow-up); otherwise the current slug row is read.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param input - Slug, author, current full text of the doc, and the
 *   pre-update legacy row's `created_at` when adopting mid-update.
 * @returns The doc's immutable uid and whether this call created the row.
 */
// @sync-invariant docs.doc.adopt-once the existence probe and the identity-shell insert are one causal step; the uid is derived from the legacy doc, so a re-adopt here or on another device converges (T13586)
export async function ensureConduitDoc(
  projectRoot: string,
  input: {
    slug: string;
    authorAgentId: string;
    content: Buffer;
    legacyBirth?: string;
    legacySha256?: string;
  },
): Promise<{ uid: string; adopted: boolean }> {
  requireNonEmpty('slug', input.slug);
  requireNonEmpty('authorAgentId', input.authorAgentId);
  const existing = await resolveConduitDocUid(projectRoot, input.slug);
  if (existing !== null) return { uid: existing, adopted: false };

  const db = await getDb(projectRoot);
  const legacy =
    input.legacyBirth !== undefined && input.legacySha256 !== undefined
      ? { birth: input.legacyBirth, sha256: input.legacySha256 }
      : ((await db
          .select({ birth: docsAttachments.createdAt, sha256: docsAttachments.sha256 })
          .from(docsAttachments)
          .where(eq(docsAttachments.slug, input.slug))
          .get()) ?? null);
  const birth = input.legacyBirth ?? legacy?.birth ?? null;
  await db
    .insert(conduitAttachments)
    .values(
      birth !== null && legacy !== null
        ? legacyDocIdentity(input.slug, birth, legacy.sha256)
        : {
            // A slug with no registry row is a new doc: a random mint.
            slug: input.slug,
            conversationId: ADOPT_SENTINEL,
            fromAgentId: input.authorAgentId,
            content: Buffer.alloc(0),
            originalSize: input.content.length,
            compressedSize: input.content.length,
            contentHash: createHash('sha256').update(input.content).digest('hex'),
            format: 'text',
            title: input.slug,
            tokens: input.content
              .toString('utf-8')
              .split(/\s+/)
              .filter((w) => w.length > 0).length,
          },
    )
    .onConflictDoNothing()
    .run();

  const row = await db
    .select({ uid: conduitAttachments.uid })
    .from(conduitAttachments)
    .where(eq(conduitAttachments.slug, input.slug))
    .get();
  if (!row?.uid) {
    // @sync-invariant docs.doc.adopt-once an adopt that cannot be read back means the store lost the write; fail loudly instead of returning a phantom
    throw new CleoError(
      ExitCode.GENERAL_ERROR,
      `conduit doc adopt for slug '${input.slug}' could not be read back`,
    );
  }
  // T14288: the new identity carries the doc's metadata from the start.
  const docRow = await db
    .select()
    .from(docsAttachments)
    .where(eq(docsAttachments.slug, input.slug))
    .get();
  if (docRow)
    await setConduitDocMeta(projectRoot, row.uid, await conduitDocMetaOfRow(projectRoot, docRow));
  return { uid: row.uid, adopted: true };
}

/** The doc metadata carried on its identity row (T14288). */
export interface ConduitDocMeta {
  readonly docType: string | null;
  readonly lifecycleStatus: string | null;
  readonly supersedesUid: string | null;
  readonly supersededByUid: string | null;
  readonly summary: string | null;
  readonly keywords: string | null;
  readonly topics: string | null;
  readonly relatedTasks: string | null;
  readonly displayAlias: number | null;
  readonly ownerVersion: string | null;
}

/** The {@link ConduitDocMeta} keys, in column order. */
const CONDUIT_DOC_META_KEYS = [
  'docType',
  'lifecycleStatus',
  'supersedesUid',
  'supersededByUid',
  'summary',
  'keywords',
  'topics',
  'relatedTasks',
  'displayAlias',
  'ownerVersion',
] as const satisfies readonly (keyof ConduitDocMeta)[];

/**
 * The doc metadata an identity row holds (T14288), in {@link ConduitDocMeta} form.
 *
 * @param row - A `conduit_attachments` row.
 * @returns Its metadata columns.
 * @task T14288
 */
export function conduitDocMetaOf(row: typeof conduitAttachments.$inferSelect): ConduitDocMeta {
  return {
    docType: row.docType ?? null,
    lifecycleStatus: row.lifecycleStatus ?? null,
    supersedesUid: row.supersedesUid ?? null,
    supersededByUid: row.supersededByUid ?? null,
    summary: row.summary ?? null,
    keywords: row.keywords ?? null,
    topics: row.topics ?? null,
    relatedTasks: row.relatedTasks ?? null,
    displayAlias: row.displayAlias ?? null,
    ownerVersion: row.ownerVersion ?? null,
  };
}

/**
 * Mirror every identity row that holds no metadata yet (T14288): rows adopted
 * before the metadata columns existed. Deterministic (each row's values come
 * from its synced registry row), so every device writes the same values;
 * idempotent (a mirrored row always holds a lifecycle). Run by `cleo upgrade`.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @returns How many identity rows were mirrored.
 * @task T14288
 */
export async function mirrorUnmirroredConduitDocs(projectRoot: string): Promise<number> {
  const db = await getDb(projectRoot);
  const rows = await db
    .select({ slug: conduitAttachments.slug })
    .from(conduitAttachments)
    .where(isNull(conduitAttachments.lifecycleStatus))
    .all();
  let mirrored = 0;
  for (const { slug } of rows) {
    if (await mirrorConduitDocMeta(projectRoot, { slug })) mirrored += 1;
  }
  return mirrored;
}

/**
 * The live slug of the doc a registry row belongs to (T14565), for resolving a
 * supersession pointer, which names a registry row, to a doc.
 *
 * A registry row is one version of a doc, and only the row holding the slug
 * names the doc directly. A pointer can be left on another version row: sync
 * merges a pointer field by last write, so after concurrent updates of the
 * successor on two devices it can name the version row that yielded the slug
 * (renamed `<slug>-<8 hex>`, {@link yieldedDocSlug}), and a pointer written
 * while another device updated the successor names a row that has no slug any
 * more. Both are versions of one doc, and the doc's version history says
 * which: the row resolves to the single doc identity whose history records
 * its content.
 *
 * A row holding a slug of its own resolves to that slug, whatever its bytes:
 * a doc added with the bytes of another doc's old version is its own doc.
 *
 * @param projectRoot - Project root or an already open read snapshot.
 * @param rowId - A `docs_attachments.id`, or null.
 * @returns The doc's live slug; the row's own slug when no single doc's
 *   history records it; null for no row or a slugless row of no known doc.
 * @task T14565
 */
export async function resolveRegistryRowDocSlug(
  projectRoot: string | NodeSQLiteDatabase,
  rowId: string | null,
): Promise<string | null> {
  if (rowId === null) return null;
  const db = await dbForDocRead(projectRoot);
  const row = await db
    .select({
      slug: docsAttachments.slug,
      sha256: docsAttachments.sha256,
      uid: docsAttachments.uid,
    })
    .from(docsAttachments)
    .where(eq(docsAttachments.id, rowId))
    .get();
  if (!row) return null;
  const own = row.slug ?? null;
  // A yielded slug ends in the last 8 hex of the row's own uid.
  const yielded = isYieldedDocSlug(own, row.uid);
  if (own !== null && !yielded) return own;
  const docs = await db
    .selectDistinct({ uid: conduitAttachmentVersions.attachmentUid })
    .from(conduitAttachmentVersions)
    .where(eq(conduitAttachmentVersions.contentHash, row.sha256))
    .all();
  const [only] = docs;
  if (docs.length !== 1 || !only?.uid) return own;
  const doc = await db
    .select({ slug: conduitAttachments.slug })
    .from(conduitAttachments)
    .where(eq(conduitAttachments.uid, only.uid))
    .get();
  if (!doc?.slug) return own;
  // A yielded row is a version of the doc whose slug it yielded, of no other. The doc can have
  // been renamed since (T16544).
  const uid = row.uid;
  if (own !== null && uid != null && own !== yieldedDocSlug(doc.slug, uid)) {
    const earlier = (await listConduitDocAliases(db)).get(only.uid) ?? [];
    if (!earlier.some((slug) => own === yieldedDocSlug(slug, uid))) return own;
  }
  return doc.slug;
}

/**
 * A registry row's doc metadata in identity-row form (T14288): supersession
 * pointers (registry row ids) become doc uids, NULL when the other doc has no
 * identity yet. A pointer resolves to its doc, not to the row it names
 * (T14565, {@link resolveRegistryRowDocSlug}).
 *
 * @param projectRoot - Project root or an already open read snapshot.
 * @param row - The `docs_attachments` row.
 * @returns The metadata for {@link setConduitDocMeta}.
 * @task T14288
 */
export async function conduitDocMetaOfRow(
  projectRoot: string | NodeSQLiteDatabase,
  row: typeof docsAttachments.$inferSelect,
): Promise<ConduitDocMeta> {
  const uidOfRow = async (id: string | null): Promise<string | null> => {
    const slug = await resolveRegistryRowDocSlug(projectRoot, id);
    return slug ? resolveConduitDocUid(projectRoot, slug) : null;
  };
  return {
    docType: row.type ?? null,
    lifecycleStatus: row.lifecycleStatus,
    supersedesUid: await uidOfRow(row.supersedes ?? null),
    supersededByUid: await uidOfRow(row.supersededBy ?? null),
    summary: row.summary ?? null,
    keywords: row.keywords ?? null,
    topics: row.topics ?? null,
    relatedTasks: row.relatedTasks ?? null,
    displayAlias: row.displayAlias ?? null,
    ownerVersion: row.ownerVersion ?? null,
  };
}

/**
 * Write a doc's metadata onto its identity row (T14288), changed columns only,
 * so an unchanged mirror records nothing in the change journal. The lifecycle
 * and its successor travel together (one merge group), and a superseded row
 * stays superseded (the absorbing `docs.lifecycle.transitions` rule). This is
 * the only UPDATE of these columns; the inserts are the adopt and migrate
 * paths, which create the row.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param uid - The doc's `conduit_attachments.uid`.
 * @param meta - The metadata to hold.
 * @returns Whether a column changed.
 * @task T14288
 */
export async function setConduitDocMeta(
  projectRoot: string,
  uid: string,
  meta: ConduitDocMeta,
): Promise<boolean> {
  requireNonEmpty('uid', uid);
  const db = await getDb(projectRoot);
  const row = await db
    .select()
    .from(conduitAttachments)
    .where(eq(conduitAttachments.uid, uid))
    .get();
  if (!row) return false;
  // superseded is absorbing (docs.lifecycle.transitions, no leave op): every
  // receiver refuses a write that leaves it, so the identity row never does
  // either, even when its registry row was restored (a modernize undo). The
  // group stays as stored; the other columns still mirror.
  // @sync-invariant docs.lifecycle.transitions a mirror never moves the identity row out of superseded; receivers would refuse it and diverge
  const keepGroup = row.lifecycleStatus === 'superseded' && meta.lifecycleStatus !== 'superseded';
  const differs = CONDUIT_DOC_META_KEYS.filter(
    (key) =>
      row[key] !== meta[key] &&
      !(keepGroup && (key === 'lifecycleStatus' || key === 'supersededByUid')),
  );
  if (differs.length === 0) return false;
  const changed: Partial<typeof conduitAttachments.$inferInsert> = {};
  for (const key of differs) Object.assign(changed, { [key]: meta[key] });
  // One merge group: a U op carrying part of it is refused, so both travel.
  if (differs.includes('lifecycleStatus') || differs.includes('supersededByUid')) {
    Object.assign(changed, {
      lifecycleStatus: meta.lifecycleStatus,
      supersededByUid: meta.supersededByUid,
    });
  }
  await db.update(conduitAttachments).set(changed).where(eq(conduitAttachments.uid, uid)).run();
  return true;
}

/**
 * Mirror a registry row's doc metadata onto the doc's identity row (T14288,
 * PR 3a): the kind, lifecycle, supersession (registry row ids translated to
 * doc uids), summary, keywords, topics, related tasks, display number and
 * writing release. Every doc metadata writer calls it after its write, so the
 * uid carries the doc's metadata before the readers move to it (PR 3b). A row
 * without a slug, or a doc with no identity yet, has nothing to mirror (the
 * identity row is created with the metadata when the doc is adopted).
 *
 * @param projectRoot - Absolute project root.
 * @param ref - The `docs_attachments` row just written, by id or by its slug.
 * @returns Whether the identity row changed.
 * @task T14288
 */
export async function mirrorConduitDocMeta(
  projectRoot: string,
  ref: { readonly rowId: string } | { readonly slug: string },
): Promise<boolean> {
  const db = await getDb(projectRoot);
  const row = await db
    .select()
    .from(docsAttachments)
    .where('rowId' in ref ? eq(docsAttachments.id, ref.rowId) : eq(docsAttachments.slug, ref.slug))
    .get();
  if (!row?.slug) return false;
  const uid = await resolveConduitDocUid(projectRoot, row.slug);
  if (uid === null) return false;
  const meta = await conduitDocMetaOfRow(projectRoot, row);
  if (row.lifecycleStatus === 'superseded' && row.supersededBy === null) {
    // T16409: its successor's row was removed; the identity row still names that doc.
    const held = await db
      .select({ supersededByUid: conduitAttachments.supersededByUid })
      .from(conduitAttachments)
      .where(eq(conduitAttachments.uid, uid))
      .get();
    return setConduitDocMeta(projectRoot, uid, {
      ...meta,
      supersededByUid: held?.supersededByUid ?? null,
    });
  }
  return setConduitDocMeta(projectRoot, uid, meta);
}

/**
 * Record an old-slug → doc-uid alias (append-only).
 *
 * The row's uid is the NATURAL identity over (slug, docUid), so two devices
 * recording the same alias merge to one row; a repeat insert is a no-op.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param alias - Slug, target doc uid and an optional reason.
 * @returns The alias row's uid.
 */
export async function recordConduitDocAlias(
  projectRoot: string,
  alias: { slug: string; docUid: string; reason?: string },
): Promise<string> {
  const row = conduitDocAliasRow(alias);
  const db = await getDb(projectRoot);
  await db.insert(conduitDocSlugAliases).values(row).onConflictDoNothing().run();
  return row.uid;
}

/**
 * The `conduit_doc_slug_aliases` row for an alias, with its natural uid, for
 * writers that insert it inside their own transaction (a slug rename, T14118).
 *
 * @param alias - Slug, target doc uid and an optional reason.
 * @returns The row to insert (`onConflictDoNothing`: a repeat is a no-op).
 */
export function conduitDocAliasRow(alias: {
  slug: string;
  docUid: string;
  reason?: string;
}): typeof conduitDocSlugAliases.$inferInsert & { uid: string } {
  requireNonEmpty('slug', alias.slug);
  requireNonEmpty('docUid', alias.docUid);
  return {
    uid: naturalRowUid('project', 'conduit_doc_slug_aliases', [alias.slug, alias.docUid]),
    slug: alias.slug,
    docUid: alias.docUid,
    reason: alias.reason ?? 'rename',
    createdAt: new Date().toISOString(),
  };
}

/** Input for {@link appendConduitAttachmentVersion}. */
export interface AppendConduitAttachmentVersionInput {
  /** Immutable doc id (`conduit_attachments.uid`). */
  readonly attachmentUid: string;
  /** Parent version uid in the DAG; null for the root version. */
  readonly parentVersionUid: string | null;
  /** Revision author agent id. */
  readonly authorAgentId: string;
  /** Content-addressed blob ref (never inline bytes for large bodies). */
  readonly storageKey: string;
  /** SHA content hash of the body the blob ref points at. */
  readonly contentHash: string;
  /** Uncompressed size in bytes. */
  readonly originalSize: number;
  /** Compressed size in bytes. */
  readonly compressedSize: number;
  /** Token count of this version. */
  readonly tokens: number;
  /** Change type (default 'patch'). */
  readonly changeType?: string;
  /** Optional patch text for small edits. */
  readonly patchText?: string;
  /** Optional change summary. */
  readonly changeSummary?: string;
  /** Section ids this version modified. */
  readonly sectionsModified?: readonly string[];
  /** Tokens added / removed by this version. */
  readonly tokensAdded?: number;
  readonly tokensRemoved?: number;
  /**
   * Identity of a version every device derives alike (a merge of two synced
   * versions, T16726): one row wherever it is made. Omit for an edit.
   */
  readonly derived?: {
    readonly uid: string;
    readonly versionNumber: number;
    readonly createdAt: string;
  };
}

/**
 * Append a version row to a document's history DAG.
 *
 * `version_number` is minted as (current local max within the doc) + 1 — a
 * display ordinal only; another device minting the same number is NOT a
 * conflict, because version identity is the row uid + parent linkage. The
 * `uid` itself comes from the schema's `defaultRowUid` (a random UUIDv7 at
 * insert), matching the T12341 minted-table pattern.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param input - The version facts.
 * @returns The inserted row.
 */
// @sync-invariant docs.versions.append-only the read (local max display ordinal) and the append are one causal step; the uid makes the insert conflict-free
export async function appendConduitAttachmentVersion(
  projectRoot: string,
  input: AppendConduitAttachmentVersionInput,
): Promise<ConduitAttachmentVersionRow> {
  requireNonEmpty('attachmentUid', input.attachmentUid);
  requireNonEmpty('authorAgentId', input.authorAgentId);
  requireNonEmpty('storageKey', input.storageKey);
  requireNonEmpty('contentHash', input.contentHash);
  const db = await getDb(projectRoot);
  const latest = await db
    .select({ versionNumber: conduitAttachmentVersions.versionNumber })
    .from(conduitAttachmentVersions)
    .where(eq(conduitAttachmentVersions.attachmentUid, input.attachmentUid))
    .orderBy(desc(conduitAttachmentVersions.versionNumber))
    .get();
  const id = input.derived?.uid ?? randomUUID();
  await db
    .insert(conduitAttachmentVersions)
    .values({
      id,
      attachmentUid: input.attachmentUid,
      parentVersionUid: input.parentVersionUid,
      versionNumber: (latest?.versionNumber ?? 0) + 1,
      ...(input.derived ?? {}),
      authorAgentId: input.authorAgentId,
      changeType: input.changeType ?? 'patch',
      ...(input.patchText !== undefined ? { patchText: input.patchText } : {}),
      storageKey: input.storageKey,
      contentHash: input.contentHash,
      originalSize: input.originalSize,
      compressedSize: input.compressedSize,
      tokens: input.tokens,
      ...(input.changeSummary !== undefined ? { changeSummary: input.changeSummary } : {}),
      sectionsModified: JSON.stringify(input.sectionsModified ?? []),
      tokensAdded: input.tokensAdded ?? 0,
      tokensRemoved: input.tokensRemoved ?? 0,
      createdAt: input.derived?.createdAt ?? new Date().toISOString(),
    })
    .run();
  const row = await db
    .select()
    .from(conduitAttachmentVersions)
    .where(eq(conduitAttachmentVersions.id, id))
    .get();
  if (!row) {
    // @sync-invariant docs.versions.append-only a version insert that cannot be read back means the store lost the write; fail loudly instead of returning a phantom
    throw new CleoError(
      ExitCode.GENERAL_ERROR,
      `version insert for doc ${input.attachmentUid} could not be read back`,
    );
  }
  return row;
}

/**
 * The set of content hashes the conduit doc-history family references.
 *
 * The blob sweep (`attachment-repair.ts`) only consulted the legacy
 * attachments tables, the publications ledger and the blobs manifest, so a
 * version/merged-text blob this family references could be garbage-collected
 * as "unreferenced" (T13596). The sweep callers consult this set; it covers
 * the version rows' `content_hash` (the merged-text blobs) and the adopted
 * docs' `content_hash`.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @returns Every `content_hash` named by `conduit_attachment_versions` or
 *   `conduit_attachments`.
 */
export async function listConduitHistorySha256Set(projectRoot: string): Promise<Set<string>> {
  const db = await getDb(projectRoot);
  const versionRows = await db
    .select({ contentHash: conduitAttachmentVersions.contentHash })
    .from(conduitAttachmentVersions)
    .all();
  const docRows = await db
    .select({ contentHash: conduitAttachments.contentHash })
    .from(conduitAttachments)
    .all();
  const set = new Set<string>();
  for (const row of versionRows) set.add(row.contentHash);
  for (const row of docRows) set.add(row.contentHash);
  return set;
}

/**
 * The docs whose recorded version history names each content hash.
 *
 * @param projectRoot - Project root.
 * @returns Content hash to the uids of the docs that had it as a version.
 * @task T16544
 */
export async function listConduitVersionDocs(
  projectRoot: string,
): Promise<Map<string, Set<string>>> {
  const db = await getDb(projectRoot);
  const rows = await db
    .select({
      doc: conduitAttachmentVersions.attachmentUid,
      hash: conduitAttachmentVersions.contentHash,
    })
    .from(conduitAttachmentVersions)
    .all();
  const docs = new Map<string, Set<string>>();
  for (const { doc, hash } of rows) {
    if (doc) docs.set(hash, (docs.get(hash) ?? new Set<string>()).add(doc));
  }
  return docs;
}

/**
 * The earlier slugs of each doc.
 *
 * @param projectRoot - Project root or an already open read snapshot.
 * @returns Doc uid to its old slugs.
 * @task T16544
 */
export async function listConduitDocAliases(
  projectRoot: string | NodeSQLiteDatabase,
): Promise<Map<string, string[]>> {
  const db = await dbForDocRead(projectRoot);
  const aliases = new Map<string, string[]>();
  for (const { slug, docUid } of await db.select().from(conduitDocSlugAliases).all()) {
    aliases.set(docUid, [...(aliases.get(docUid) ?? []), slug]);
  }
  return aliases;
}

/**
 * An owner of a doc whose version history records these bytes, for a version row that is about
 * to lose its last owner. Call inside the caller's transaction.
 *
 * @param db - The caller's transaction handle.
 * @param sha256 - Content hash of the version.
 * @param docUid - The doc being removed: its owners come before those of another doc that had
 *   the same text.
 * @returns The owner, or undefined when no doc that still has a row with its slug has one.
 * @task T16544
 */
export async function findOwnerOfVersion(
  db: NodeSQLiteDatabase,
  sha256: string,
  docUid?: string,
): Promise<Pick<typeof docsAttachmentRefs.$inferSelect, 'ownerType' | 'ownerId'> | undefined> {
  const docs = await db
    .selectDistinct({ uid: conduitAttachments.uid, slug: conduitAttachments.slug })
    .from(conduitAttachmentVersions)
    .innerJoin(
      conduitAttachments,
      eq(conduitAttachments.uid, conduitAttachmentVersions.attachmentUid),
    )
    .where(eq(conduitAttachmentVersions.contentHash, sha256))
    .orderBy(asc(conduitAttachments.uid))
    .all();
  const { resolveDocRef } = await import('../docs/slug-rename.js');
  for (const { uid, slug } of [
    ...docs.filter((doc) => doc.uid === docUid),
    ...docs.filter((doc) => doc.uid !== docUid),
  ]) {
    if (!slug) continue;
    // The doc's own row has its live slug, or an earlier one no other doc has now. A doc can
    // also resolve to another doc's row with the same text, whose owners are not its own.
    const own = (await resolveDocRef(db, slug, { quiet: true }))?.ownRow;
    if (!own?.slug || isYieldedDocSlug(own.slug, own.uid)) continue;
    if ((await resolveConduitDocUid(db, own.slug)) !== uid) continue;
    const owner = await db
      .select({ ownerType: docsAttachmentRefs.ownerType, ownerId: docsAttachmentRefs.ownerId })
      .from(docsAttachmentRefs)
      .where(eq(docsAttachmentRefs.attachmentId, own.id))
      .orderBy(asc(docsAttachmentRefs.ownerType), asc(docsAttachmentRefs.ownerId))
      .get();
    if (owner) return owner;
  }
  return undefined;
}

/**
 * Read one version row by its wire identity (`uid`).
 *
 * @param projectRoot - Project root or an already open read snapshot.
 * @param versionUid - The version's `uid`.
 * @returns The version row, or `null` when unknown.
 */
export async function getConduitAttachmentVersion(
  projectRoot: string | NodeSQLiteDatabase,
  versionUid: string,
): Promise<ConduitAttachmentVersionRow | null> {
  requireNonEmpty('versionUid', versionUid);
  const db = await dbForDocRead(projectRoot);
  const row = await db
    .select()
    .from(conduitAttachmentVersions)
    .where(eq(conduitAttachmentVersions.uid, versionUid))
    .get();
  return row ?? null;
}

/**
 * List a document's versions, newest display ordinal first.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param attachmentUid - The doc's immutable uid.
 * @returns The version rows.
 */
export async function listConduitAttachmentVersions(
  projectRoot: string,
  attachmentUid: string,
): Promise<ConduitAttachmentVersionRow[]> {
  requireNonEmpty('attachmentUid', attachmentUid);
  const db = await getDb(projectRoot);
  return db
    .select()
    .from(conduitAttachmentVersions)
    .where(eq(conduitAttachmentVersions.attachmentUid, attachmentUid))
    .orderBy(desc(conduitAttachmentVersions.versionNumber))
    .all();
}

/** Input for {@link recordConduitAttachmentApproval}. */
export interface RecordConduitAttachmentApprovalInput {
  /** Immutable doc id. */
  readonly attachmentUid: string;
  /** The reviewed version's uid. */
  readonly versionUid: string;
  /** Section the verdict covers; omit for a whole-document verdict. */
  readonly sectionId?: string;
  /** Reviewer agent id. */
  readonly reviewerAgentId: string;
  /** Verdict (default 'approved'; a revoke is written as 'revoked'). */
  readonly status?: string;
  /** Optional reviewer comment. */
  readonly comment?: string;
  /** The version's display ordinal (display only). */
  readonly versionReviewed: number;
}

/**
 * Record an approval verdict as an append-only row.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param input - The verdict facts.
 * @returns The inserted row.
 */
export async function recordConduitAttachmentApproval(
  projectRoot: string,
  input: RecordConduitAttachmentApprovalInput,
): Promise<ConduitAttachmentApprovalRow> {
  requireNonEmpty('attachmentUid', input.attachmentUid);
  requireNonEmpty('versionUid', input.versionUid);
  requireNonEmpty('reviewerAgentId', input.reviewerAgentId);
  const db = await getDb(projectRoot);
  const id = randomUUID();
  const now = new Date().toISOString();
  await db
    .insert(conduitAttachmentApprovals)
    .values({
      id,
      attachmentUid: input.attachmentUid,
      versionUid: input.versionUid,
      ...(input.sectionId !== undefined ? { sectionId: input.sectionId } : {}),
      reviewerAgentId: input.reviewerAgentId,
      status: input.status ?? 'approved',
      ...(input.comment !== undefined ? { comment: input.comment } : {}),
      versionReviewed: input.versionReviewed,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const row = await db
    .select()
    .from(conduitAttachmentApprovals)
    .where(eq(conduitAttachmentApprovals.id, id))
    .get();
  if (!row) {
    // @sync-invariant docs.approvals.append-only an approval insert that cannot be read back means the store lost the write; fail loudly instead of returning a phantom
    throw new CleoError(
      ExitCode.GENERAL_ERROR,
      `approval insert for version ${input.versionUid} could not be read back`,
    );
  }
  return row;
}

/**
 * Revoke an approval as a TOMBSTONE row (never an UPDATE or DELETE).
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param input - The revoke facts (same shape as the original verdict).
 * @returns The tombstone row.
 */
export async function revokeConduitAttachmentApproval(
  projectRoot: string,
  input: Omit<RecordConduitAttachmentApprovalInput, 'status'>,
): Promise<ConduitAttachmentApprovalRow> {
  return recordConduitAttachmentApproval(projectRoot, { ...input, status: 'revoked' });
}

/**
 * The effective verdicts for one version: the latest row per (reviewer,
 * section) wins, and 'revoked' tombstones cancel the earlier verdict.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param versionUid - The version uid.
 * @param sectionId - Restrict to one section when given (plus whole-doc rows).
 * @returns The approval rows in creation order.
 */
export async function listConduitAttachmentApprovals(
  projectRoot: string,
  versionUid: string,
  sectionId?: string,
): Promise<ConduitAttachmentApprovalRow[]> {
  requireNonEmpty('versionUid', versionUid);
  const db = await getDb(projectRoot);
  const rows = await db
    .select()
    .from(conduitAttachmentApprovals)
    .where(
      sectionId === undefined
        ? eq(conduitAttachmentApprovals.versionUid, versionUid)
        : and(
            eq(conduitAttachmentApprovals.versionUid, versionUid),
            eq(conduitAttachmentApprovals.sectionId, sectionId),
          ),
    )
    .all();
  return rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * Rebuild the DERIVED contributors rollup from the versions table.
 *
 * `conduit_attachment_contributors` is not synced (spec §10): every device
 * recomputes it after apply. Raw set-SQL (DELETE + INSERT … SELECT … GROUP
 * BY) because the rebuild is a pure aggregate — the two statements are the
 * gate-28 exempt sites for this (file, table).
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param attachmentUid - Rebuild one doc only when given, else every doc.
 * @returns The number of rollup rows written.
 */
export async function rebuildConduitAttachmentContributors(
  projectRoot: string,
  attachmentUid?: string,
): Promise<number> {
  const db = await getDb(projectRoot);
  if (attachmentUid !== undefined) {
    requireNonEmpty('attachmentUid', attachmentUid);
    await db.run(
      sql`DELETE FROM conduit_attachment_contributors WHERE attachment_uid = ${attachmentUid}`,
    );
  } else {
    await db.run(sql`DELETE FROM conduit_attachment_contributors`);
  }
  const scope = attachmentUid ?? null;
  const result = await db.run(sql`
    INSERT INTO conduit_attachment_contributors (
      attachment_uid, slug, agent_id, version_count,
      total_tokens_added, total_tokens_removed,
      first_contribution_at, last_contribution_at
    )
    SELECT
      v.attachment_uid,
      NULL,
      v.author_agent_id,
      COUNT(*),
      SUM(v.tokens_added),
      SUM(v.tokens_removed),
      MIN(v.created_at),
      MAX(v.created_at)
    FROM conduit_attachment_versions AS v
    WHERE v.attachment_uid IS NOT NULL
      AND (${scope} IS NULL OR v.attachment_uid = ${scope})
    GROUP BY v.attachment_uid, v.author_agent_id
  `);
  return Number(result.changes);
}

/** Input for {@link upsertConduitDocHead}. */
export interface UpsertConduitDocHeadInput {
  /** Immutable doc id. */
  readonly attachmentUid: string;
  /** The candidate head version's uid. */
  readonly headVersionUid: string;
  /**
   * The candidate head's HLC (journal wire form). Its lexical order IS the
   * (phys, ctr, replica) tuple order (`store/sync/hlc.ts`), so plain string
   * comparison is the max-HLC rule.
   */
  readonly headHlc: string;
}

/** Outcome of a {@link upsertConduitDocHead} call. */
export interface UpsertConduitDocHeadResult {
  /** Whether the candidate became the head. */
  readonly advanced: boolean;
  /** Whether a losing concurrent head was recorded as a conflict. */
  readonly conflictRecorded: boolean;
  /** The head row after the call. */
  readonly head: ConduitDocHeadRow;
}

/**
 * Move a document's current-version projection (typed rule
 * `docs.head.max-hlc`).
 *
 * The row keeps the MAX-HLC head. A candidate that loses to a concurrent
 * head is never silently shadowed: `conflict_count` increments and
 * `last_conflict_json` records the loser (the losing version itself survives
 * in `conduit_attachment_versions`). A repeat of the same head is a no-op.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param input - The candidate head.
 * @returns Whether the head advanced or a conflict was recorded.
 */
// @sync-invariant docs.head.max-hlc the read-modify-write IS the max-HLC rule: keep the max head, record the losing concurrent head as a conflict
export async function upsertConduitDocHead(
  projectRoot: string,
  input: UpsertConduitDocHeadInput,
): Promise<UpsertConduitDocHeadResult> {
  requireNonEmpty('attachmentUid', input.attachmentUid);
  requireNonEmpty('headVersionUid', input.headVersionUid);
  requireNonEmpty('headHlc', input.headHlc);
  const db = await getDb(projectRoot);
  const existing = await db
    .select()
    .from(conduitDocHeads)
    .where(eq(conduitDocHeads.attachmentUid, input.attachmentUid))
    .get();
  const now = new Date().toISOString();

  if (!existing) {
    await db
      .insert(conduitDocHeads)
      .values({
        attachmentUid: input.attachmentUid,
        uid: naturalRowUid('project', 'conduit_doc_heads', [input.attachmentUid]),
        headVersionUid: input.headVersionUid,
        headHlc: input.headHlc,
        conflictCount: 0,
        updatedAt: now,
      })
      .run();
  } else if (existing.headVersionUid === input.headVersionUid) {
    // Same head — idempotent re-apply, no conflict.
  } else if (input.headHlc > existing.headHlc) {
    await db
      .update(conduitDocHeads)
      .set({ headVersionUid: input.headVersionUid, headHlc: input.headHlc, updatedAt: now })
      .where(eq(conduitDocHeads.attachmentUid, input.attachmentUid))
      .run();
  } else {
    const conflict: ConduitDocHeadConflict = {
      versionUid: input.headVersionUid,
      hlc: input.headHlc,
      recordedAt: now,
      winnerVersionUid: existing.headVersionUid,
    };
    await db
      .update(conduitDocHeads)
      .set({
        conflictCount: existing.conflictCount + 1,
        lastConflictJson: JSON.stringify(conflict),
        updatedAt: now,
      })
      .where(eq(conduitDocHeads.attachmentUid, input.attachmentUid))
      .run();
  }

  const head = await db
    .select()
    .from(conduitDocHeads)
    .where(eq(conduitDocHeads.attachmentUid, input.attachmentUid))
    .get();
  if (!head) {
    // @sync-invariant docs.head.max-hlc the projection row must exist after its upsert; fail loudly instead of returning a phantom
    throw new CleoError(
      ExitCode.GENERAL_ERROR,
      `doc head upsert for ${input.attachmentUid} could not be read back`,
    );
  }
  return {
    advanced: head.headVersionUid === input.headVersionUid && head.headHlc === input.headHlc,
    conflictRecorded:
      head.headVersionUid !== input.headVersionUid && head.lastConflictJson !== null,
    head,
  };
}

/**
 * Take the undecided conflict off a doc: somebody who read the current version
 * wrote, or confirmed, its text (T16726). The other version stays in the history.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param attachmentUid - The doc's immutable uid.
 */
// @sync-invariant docs.head.max-hlc only the recorded conflict is cleared, by a writer who named the current head as the base; the head does not move
export async function settleConduitDocConflict(
  projectRoot: string,
  attachmentUid: string,
): Promise<void> {
  const db = await getDb(projectRoot);
  await db
    .update(conduitDocHeads)
    .set({ conflictCount: 0, lastConflictJson: null, updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(conduitDocHeads.attachmentUid, attachmentUid),
        sql`${conduitDocHeads.conflictCount} > 0`,
      ),
    )
    .run();
}

/**
 * Move a doc's head to the merge of two synced versions, or to the version that
 * already builds on the head (T16726). Every value is the same on every device
 * that makes the move, so two devices that both make it write one and the same
 * change and not a new conflict.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param input - The new head, its HLC and time, and the version whose change
 *   the head does not hold, when there is one.
 */
// @sync-invariant docs.head.max-hlc the caller read the head in the same transaction and passes an HLC above it; a section both sides changed is recorded as a conflict
export async function moveConduitDocHead(
  projectRoot: string,
  input: UpsertConduitDocHeadInput & {
    readonly at: string;
    readonly conflict?: ConduitDocHeadConflict;
  },
): Promise<void> {
  const db = await getDb(projectRoot);
  await db
    .update(conduitDocHeads)
    .set({
      headVersionUid: input.headVersionUid,
      headHlc: input.headHlc,
      updatedAt: input.at,
      ...(input.conflict
        ? {
            conflictCount: sql`${conduitDocHeads.conflictCount} + 1`,
            lastConflictJson: JSON.stringify(input.conflict),
          }
        : {}),
    })
    .where(eq(conduitDocHeads.attachmentUid, input.attachmentUid))
    .run();
}

/**
 * Read a document's current-version projection row.
 *
 * @param projectRoot - Project root or an already open read snapshot.
 * @param attachmentUid - The doc's immutable uid.
 * @returns The head row, or `null` when the doc has no projection yet.
 */
export async function getConduitDocHead(
  projectRoot: string | NodeSQLiteDatabase,
  attachmentUid: string,
): Promise<ConduitDocHeadRow | null> {
  requireNonEmpty('attachmentUid', attachmentUid);
  const db = await dbForDocRead(projectRoot);
  const row = await db
    .select()
    .from(conduitDocHeads)
    .where(eq(conduitDocHeads.attachmentUid, attachmentUid))
    .get();
  return row ?? null;
}

/**
 * Read the local Loro state of one document section.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param attachmentUid - The doc's immutable uid.
 * @param sectionId - The section id.
 * @returns The state row, or `null` when this device has none.
 */
export async function readSectionCrdtState(
  projectRoot: string,
  attachmentUid: string,
  sectionId: string,
): Promise<SectionCrdtStateRow | null> {
  requireNonEmpty('attachmentUid', attachmentUid);
  requireNonEmpty('sectionId', sectionId);
  const db = await getDb(projectRoot);
  const row = await db
    .select()
    .from(sectionCrdtStates)
    .where(
      and(
        eq(sectionCrdtStates.attachmentUid, attachmentUid),
        eq(sectionCrdtStates.sectionId, sectionId),
      ),
    )
    .get();
  return row ?? null;
}

/**
 * Write the local Loro state of one document section (upsert).
 *
 * LOCAL-ONLY: this state never syncs; content moves cross-device only
 * through landed versions (spec §2 option b).
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param input - The section's snapshot bytes and optional base version.
 */
export async function writeSectionCrdtState(
  projectRoot: string,
  input: {
    attachmentUid: string;
    sectionId: string;
    snapshot: Buffer;
    baseVersionUid?: string | null;
  },
): Promise<void> {
  requireNonEmpty('attachmentUid', input.attachmentUid);
  requireNonEmpty('sectionId', input.sectionId);
  const db = await getDb(projectRoot);
  await db
    .insert(sectionCrdtStates)
    .values({
      attachmentUid: input.attachmentUid,
      sectionId: input.sectionId,
      snapshot: input.snapshot,
      baseVersionUid: input.baseVersionUid ?? null,
      updatedAt: new Date().toISOString(),
    })
    .onConflictDoUpdate({
      target: [sectionCrdtStates.attachmentUid, sectionCrdtStates.sectionId],
      set: {
        snapshot: input.snapshot,
        baseVersionUid: input.baseVersionUid ?? null,
        updatedAt: new Date().toISOString(),
      },
    })
    .run();
}

/**
 * Move the local CRDT states that belong to one version onto the version a
 * local update landed on top of it.
 *
 * Only the docs write path calls this. A sync apply does not: it moves the
 * head and leaves the states on the version they were made for, so a state is
 * the text of the head only while its `base_version_uid` names the head. A
 * state of any other version keeps its base and stays recognizably old (T16725).
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param attachmentUid - The doc's immutable uid.
 * @param fromVersionUid - The version the states belong to; `null` for the
 *   states of a doc that had no head yet.
 * @param baseVersionUid - The landed version's uid.
 */
export async function rebaseSectionCrdtStates(
  projectRoot: string,
  attachmentUid: string,
  fromVersionUid: string | null,
  baseVersionUid: string,
): Promise<void> {
  requireNonEmpty('attachmentUid', attachmentUid);
  requireNonEmpty('baseVersionUid', baseVersionUid);
  const db = await getDb(projectRoot);
  await db
    .update(sectionCrdtStates)
    .set({ baseVersionUid, updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(sectionCrdtStates.attachmentUid, attachmentUid),
        fromVersionUid === null
          ? isNull(sectionCrdtStates.baseVersionUid)
          : eq(sectionCrdtStates.baseVersionUid, fromVersionUid),
      ),
    )
    .run();
}

// ============================================================================
// T13360 — legacy docs migration accessors (spec §5, D11165)
//
// The three importers below are IDEMPOTENT by construction: every row's uid
// is the NATURAL identity over its business key (doc slug; (doc uid, content
// hash, event timestamp); ledger slug), so a re-run derives the same uid and
// `onConflictDoNothing` turns the insert into a verified no-op — which is
// what makes the T13360 harness step re-runnable (AC4).
// ============================================================================

/** Input for {@link importMigratedConduitDoc}. */
export interface ImportMigratedConduitDocInput {
  /** Doc slug (the pre-rekey primary key; still the table PK). */
  readonly slug: string;
  /** The registry row's content hash (the identity shell's `content_hash`). */
  readonly legacySha256: string;
  /** The registry row's `created_at` (the doc's birth). */
  readonly createdAt: string;
}

/**
 * Import one legacy doc as a `conduit_attachments` row (content-captured).
 *
 * The row uid is the natural identity over the slug: re-runs coalesce.
 * `conversation_id` is the honest system value 'docs:migration' — migrated
 * docs belong to no conduit conversation.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param input - The captured doc facts.
 * @returns The doc uid and whether this call inserted the row.
 * @task T13360
 */
// @sync-invariant docs.docs-migration.idempotent-import the natural uid over the slug makes a re-run a verified no-op via ON CONFLICT DO NOTHING; nothing is updated or deleted
export async function importMigratedConduitDoc(
  projectRoot: string,
  input: ImportMigratedConduitDocInput,
): Promise<{ uid: string; inserted: boolean }> {
  requireNonEmpty('slug', input.slug);
  requireNonEmpty('legacySha256', input.legacySha256);
  requireNonEmpty('createdAt', input.createdAt);
  // T14332: the same identity row adopt and `docs add` mint, so a doc migrated
  // on one device and adopted on another converges to one row.
  const identity = legacyDocIdentity(input.slug, input.createdAt, input.legacySha256);
  const uid = identity.uid;
  const db = await getDb(projectRoot);
  // T14288: the imported identity carries the doc's metadata from the start.
  const docRow = await db
    .select()
    .from(docsAttachments)
    .where(eq(docsAttachments.slug, input.slug))
    .get();
  const meta = docRow ? await conduitDocMetaOfRow(projectRoot, docRow) : {};
  const result = await db
    .insert(conduitAttachments)
    .values({ ...identity, ...meta })
    .onConflictDoNothing()
    .run();
  return { uid, inserted: (result.changes ?? 0) > 0 };
}

/**
 * The `conversation_id` the pre-T14332 docs migration wrote. Its rows carry
 * the natural uid over the slug, so they never meet the identity an adopting
 * device mints for the same doc ({@link legacyDocIdentity}).
 */
export const OLD_MIGRATE_CONVERSATION = 'docs:migration';

/** One doc moved onto the shared identity by {@link rekeyOldMigrateConduitDoc}. */
export interface OldMigrateRekeyReceipt {
  /** The doc's slug. */
  readonly slug: string;
  /** The old-recipe uid (the natural uid over the slug). */
  readonly oldUid: string;
  /** The shared uid ({@link legacyDocIdentity}). */
  readonly newUid: string;
  /** Imported versions moved onto their natural uid under the new doc uid. */
  readonly versionsRekeyed: number;
  /** Version rows re-pointed at the new doc uid. */
  readonly versionsRepointed: number;
  /** Approval rows re-pointed. */
  readonly approvalsRepointed: number;
  /** Head and slug-alias rows recreated under the new doc uid. */
  readonly naturalRowsRecreated: number;
  /** Doc rows whose `supersedes_uid` / `superseded_by_uid` named the old uid (T14288 3a). */
  readonly supersessionRepointed: number;
}

/** What `docs migrate` can do with the docs still on the pre-T14332 recipe (T14336). */
export interface OldMigrateRekeyPlan {
  /** Slugs that can move onto the shared identity, oldest first. */
  readonly movable: readonly string[];
  /** Docs that cannot move, each with its reason; listed until the owner resolves them. */
  readonly skipped: readonly DocsMigrateRekeySkip[];
}

/**
 * Plan the move of every doc still on the pre-T14332 migrate recipe (T14336):
 * a doc whose shared uid ({@link legacyDocIdentity}) another row already holds
 * cannot move and is reported, never silently left behind, so a run with only
 * stuck docs has nothing to do and writes no snapshot.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @returns The movable slugs and the skipped docs.
 */
export async function planOldMigrateRekeys(projectRoot: string): Promise<OldMigrateRekeyPlan> {
  const db = await getDb(projectRoot);
  const rows = await db
    .select({ slug: conduitAttachments.slug })
    .from(conduitAttachments)
    .where(eq(conduitAttachments.conversationId, OLD_MIGRATE_CONVERSATION))
    .orderBy(asc(conduitAttachments.createdAt), asc(conduitAttachments.slug))
    .all();
  const movable: string[] = [];
  const skipped: DocsMigrateRekeySkip[] = [];
  for (const { slug } of rows) {
    const target = await oldMigrateTarget(db, slug);
    if (target === null) continue;
    if (target.holder !== null) {
      skipped.push({ slug, reason: 'shared-uid-taken', holder: target.holder });
    } else {
      movable.push(slug);
    }
  }
  return { movable, skipped };
}

/**
 * The old-recipe doc row for a slug, its shared identity, and the slug of any
 * other row already holding that identity's uid; `null` when the slug is not
 * on the old recipe.
 */
async function oldMigrateTarget(db: NodeSQLiteDatabase, slug: string) {
  const doc = await db
    .select()
    .from(conduitAttachments)
    .where(
      and(
        eq(conduitAttachments.slug, slug),
        eq(conduitAttachments.conversationId, OLD_MIGRATE_CONVERSATION),
      ),
    )
    .get();
  if (!doc?.uid) return null;
  const ledger = await db
    .select()
    .from(conduitDocMigrationLedger)
    .where(eq(conduitDocMigrationLedger.slug, slug))
    .get();
  const identity = legacyDocIdentity(slug, doc.createdAt, ledger?.legacySha256 ?? doc.contentHash);
  const taken = await db
    .select({ slug: conduitAttachments.slug })
    .from(conduitAttachments)
    .where(eq(conduitAttachments.uid, identity.uid))
    .get();
  return { doc: { ...doc, uid: doc.uid }, ledger, identity, holder: taken?.slug ?? null };
}

/**
 * Move one pre-T14332 migrated doc onto the shared identity (T14336).
 *
 * The doc row is re-keyed to {@link legacyDocIdentity} (uid, birth
 * fingerprint and the shared shell), which the capture triggers journal as a
 * K carrying the new fingerprint, so a peer holding this doc behind its own
 * adopted row places it as that row (T14335). Its children follow:
 *
 *   - versions are re-pointed, and an imported version whose uid is the
 *     natural uid under the old doc uid moves to the natural uid under the
 *     new one (a K: the uid a device migrating today derives);
 *   - approvals, the migration ledger, the local section state, the
 *     derived contributors rollup, and every doc's `supersedes_uid` /
 *     `superseded_by_uid` naming the doc are re-pointed;
 *   - heads and slug aliases, natural over the doc uid, are deleted and
 *     inserted again under it (a K cannot carry a natural key change).
 *
 * The caller owns the transaction and the capture frame, and defers foreign
 * keys: mid-call the children point at a uid that no row holds yet.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param slug - The doc's slug.
 * @returns The receipt, or `null` when the doc is not on the old recipe or a
 *   row already holds the shared uid (nothing is written).
 * @task T14336
 */
export async function rekeyOldMigrateConduitDoc(
  projectRoot: string,
  slug: string,
): Promise<OldMigrateRekeyReceipt | null> {
  return rekeyOldMigrateConduitDocOn(await getDb(projectRoot), slug);
}

/**
 * {@link rekeyOldMigrateConduitDoc} on an open store handle.
 *
 * @param db - Drizzle handle on the project store.
 * @param slug - The doc's slug.
 * @returns The receipt, or `null` when nothing was written.
 * @task T14336
 */
// @sync-invariant docs.doc.adopt-once the re-key moves an old-recipe doc onto the identity adopt mints, so every replica converges on one (uid, birth_fp); a re-run finds no old-recipe row and writes nothing
export async function rekeyOldMigrateConduitDocOn(
  db: NodeSQLiteDatabase,
  slug: string,
): Promise<OldMigrateRekeyReceipt | null> {
  requireNonEmpty('slug', slug);
  const target = await oldMigrateTarget(db, slug);
  // Not on the old recipe, or the shared uid is held (planOldMigrateRekeys reports it).
  if (target === null || target.holder !== null) return null;
  const { doc, ledger } = target;
  const oldUid = doc.uid;
  const { uid: newUid, birthFp, slug: _slug, ...shell } = target.identity;

  const versionUid = (doc: string, v: { contentHash: string; createdAt: string }): string =>
    naturalRowUid('project', 'conduit_attachment_versions', [doc, v.contentHash, v.createdAt]);
  const versions = await db
    .select()
    .from(conduitAttachmentVersions)
    .where(eq(conduitAttachmentVersions.attachmentUid, oldUid))
    .all();
  const moved = new Map<string, string>();
  for (const v of versions) {
    if (v.uid && v.uid === versionUid(oldUid, v)) moved.set(v.uid, versionUid(newUid, v));
  }
  const follow = (uid: string | null): string | null =>
    uid === null ? null : (moved.get(uid) ?? uid);

  // Natural rows first out: their key is the old doc uid.
  const heads = await db
    .select()
    .from(conduitDocHeads)
    .where(eq(conduitDocHeads.attachmentUid, oldUid))
    .all();
  const aliases = await db
    .select()
    .from(conduitDocSlugAliases)
    .where(eq(conduitDocSlugAliases.docUid, oldUid))
    .all();
  await db.delete(conduitDocHeads).where(eq(conduitDocHeads.attachmentUid, oldUid)).run();
  await db.delete(conduitDocSlugAliases).where(eq(conduitDocSlugAliases.docUid, oldUid)).run();

  // The doc: the K (uid and fingerprint) alone, then the shared shell.
  await db
    .update(conduitAttachments)
    .set({ uid: newUid, birthFp })
    .where(eq(conduitAttachments.uid, oldUid))
    .run();
  await db.update(conduitAttachments).set(shell).where(eq(conduitAttachments.uid, newUid)).run();
  // Every doc that supersedes this one, or that it supersedes, names it by uid.
  const supersedes = await db
    .update(conduitAttachments)
    .set({ supersedesUid: newUid })
    .where(eq(conduitAttachments.supersedesUid, oldUid))
    .run();
  const supersededBy = await db
    .update(conduitAttachments)
    .set({ supersededByUid: newUid })
    .where(eq(conduitAttachments.supersededByUid, oldUid))
    .run();

  for (const v of versions) {
    if (!v.uid) continue;
    await db
      .update(conduitAttachmentVersions)
      .set({ attachmentUid: newUid, parentVersionUid: follow(v.parentVersionUid) })
      .where(eq(conduitAttachmentVersions.uid, v.uid))
      .run();
    const to = moved.get(v.uid);
    if (to !== undefined) {
      await db
        .update(conduitAttachmentVersions)
        .set({ uid: to })
        .where(eq(conduitAttachmentVersions.uid, v.uid))
        .run();
    }
  }
  const approvals = await db
    .select()
    .from(conduitAttachmentApprovals)
    .where(eq(conduitAttachmentApprovals.attachmentUid, oldUid))
    .all();
  for (const a of approvals) {
    await db
      .update(conduitAttachmentApprovals)
      .set({ attachmentUid: newUid, versionUid: follow(a.versionUid) })
      .where(eq(conduitAttachmentApprovals.id, a.id))
      .run();
  }
  for (const h of heads) {
    await db
      .insert(conduitDocHeads)
      .values({
        ...h,
        attachmentUid: newUid,
        headVersionUid: follow(h.headVersionUid) ?? h.headVersionUid,
        uid: naturalRowUid('project', 'conduit_doc_heads', [newUid]),
      })
      .run();
  }
  for (const a of aliases) {
    await db
      .insert(conduitDocSlugAliases)
      .values({
        ...conduitDocAliasRow({ slug: a.slug, docUid: newUid, reason: a.reason }),
        createdAt: a.createdAt,
      })
      .run();
  }
  if (ledger) {
    await db
      .update(conduitDocMigrationLedger)
      .set({ docUid: newUid })
      .where(eq(conduitDocMigrationLedger.slug, slug))
      .run();
  }
  await db
    .update(conduitAttachmentContributors)
    .set({ attachmentUid: newUid })
    .where(eq(conduitAttachmentContributors.attachmentUid, oldUid))
    .run();
  const states = await db
    .select()
    .from(sectionCrdtStates)
    .where(eq(sectionCrdtStates.attachmentUid, oldUid))
    .all();
  for (const st of states) {
    await db
      .update(sectionCrdtStates)
      .set({ attachmentUid: newUid, baseVersionUid: follow(st.baseVersionUid) })
      .where(
        and(
          eq(sectionCrdtStates.attachmentUid, oldUid),
          eq(sectionCrdtStates.sectionId, st.sectionId),
        ),
      )
      .run();
  }
  return {
    slug,
    oldUid,
    newUid,
    versionsRekeyed: moved.size,
    versionsRepointed: versions.length,
    approvalsRepointed: approvals.length,
    naturalRowsRecreated: heads.length + aliases.length,
    supersessionRepointed: Number(supersedes.changes ?? 0) + Number(supersededBy.changes ?? 0),
  };
}

/** Input for {@link importMigratedConduitVersion}. */
export interface ImportMigratedConduitVersionInput {
  /** Immutable doc id (`conduit_attachments.uid`). */
  readonly attachmentUid: string;
  /** Parent version uid in the DAG (NULL for the root import). */
  readonly parentVersionUid: string | null;
  /** Real provenance author (audit-log actor); 'system:migration' when none. */
  readonly authorAgentId: string;
  /** Content-addressed ref to the captured bytes. */
  readonly storageKey: string;
  /** SHA-256 hex of the version body. */
  readonly contentHash: string;
  /** Body size in bytes. */
  readonly sizeBytes: number;
  /** Measured token count. */
  readonly tokens: number;
  /** Display ordinal within the doc (derived from the real event order). */
  readonly versionNumber: number;
  /** ISO-8601 instant from real provenance (the audit event's ts). */
  readonly createdAt: string;
  /** Honest summary of what this row is. */
  readonly changeSummary: string;
  /** Pre-rekey display slug (legacy carry column). */
  readonly slug: string;
  /**
   * Import provenance label for `origin` (free TEXT). Default `'migrated'`
   * (the T13360 docs migration); the T13727 history backfill passes
   * `'backfill-t13727'` so repair-synthesized rows never pose as T13360
   * imports. Natively-written rows never come through this accessor.
   */
  readonly origin?: string;
}

/**
 * Import one history row for a migrated doc.
 *
 * Every imported row carries an `origin` provenance label (spec §5 — no
 * imported row poses as native): `'migrated'` for the T13360 data migration,
 * or the caller's override (the T13727 backfill uses `'backfill-t13727'`).
 * Row identity is the NATURAL identity over (doc uid, content hash, event
 * timestamp) — a pure function of the version's real facts (T13638). The
 * derivation never touches the device-local `docs-audit.jsonl` row position,
 * so two devices migrating the same synced legacy doc derive the SAME uid
 * for the same content whatever their local audit logs hold, and two
 * different contents (different hashes) can never collide on one uid. The
 * insert is conflict-free on re-run and history can never be duplicated
 * (AC4).
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param input - The version facts.
 * @returns The version uid and whether this call inserted the row.
 * @task T13360
 * @task T13638 — content-derived natural uid
 */
// @sync-invariant docs.versions.append-only the natural uid over (doc uid, content hash, event timestamp) makes a re-run a verified no-op via ON CONFLICT DO NOTHING; imported history is never updated or deleted
export async function importMigratedConduitVersion(
  projectRoot: string,
  input: ImportMigratedConduitVersionInput,
): Promise<{ uid: string; inserted: boolean }> {
  requireNonEmpty('attachmentUid', input.attachmentUid);
  requireNonEmpty('contentHash', input.contentHash);
  requireNonEmpty('createdAt', input.createdAt);
  requireNonEmpty('authorAgentId', input.authorAgentId);
  const uid = naturalRowUid('project', 'conduit_attachment_versions', [
    input.attachmentUid,
    input.contentHash,
    input.createdAt,
  ]);
  const db = await getDb(projectRoot);
  const result = await db
    .insert(conduitAttachmentVersions)
    .values({
      id: randomUUID(),
      uid,
      attachmentUid: input.attachmentUid,
      parentVersionUid: input.parentVersionUid,
      slug: input.slug,
      versionNumber: input.versionNumber,
      authorAgentId: input.authorAgentId,
      changeType: 'migrated',
      storageKey: input.storageKey,
      contentHash: input.contentHash,
      originalSize: input.sizeBytes,
      compressedSize: input.sizeBytes,
      tokens: input.tokens,
      changeSummary: input.changeSummary,
      sectionsModified: '[]',
      tokensAdded: 0,
      tokensRemoved: 0,
      createdAt: input.createdAt,
      origin: input.origin ?? 'migrated',
    })
    .onConflictDoNothing()
    .run();
  return { uid, inserted: (result.changes ?? 0) > 0 };
}

/** Input for {@link recordConduitDocMigration}. */
export interface RecordConduitDocMigrationInput {
  /** The migrated doc's slug (one receipt per slug). */
  readonly slug: string;
  /** Captured doc uid (NULL when the doc is dangling). */
  readonly docUid: string | null;
  /** 'captured' or 'dangling'. */
  readonly status: 'captured' | 'dangling';
  /** Why (e.g. 'path-missing', 'path-ephemeral:worktree'). */
  readonly reason: string;
  /** Legacy pointer path when one existed. */
  readonly legacyPath?: string;
  /** Legacy content sha256 when known. */
  readonly legacySha256?: string;
  /** How many history rows the import created. */
  readonly versionsImported: number;
}

/**
 * Record the migration receipt for one doc (append-only, idempotent).
 *
 * This IS the auditable record for the dangling verdict (AC3): a dangling
 * doc leaves a row with status 'dangling', the legacy pointer and the
 * reason — never a silent import. The natural uid over the slug makes a
 * re-run coalesce onto the same row.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param input - The receipt facts.
 * @task T13360
 */
// @sync-invariant docs.docs-migration.idempotent-import the natural uid over the slug makes a re-run a verified no-op via ON CONFLICT DO NOTHING; receipts are never updated or deleted
export async function recordConduitDocMigration(
  projectRoot: string,
  input: RecordConduitDocMigrationInput,
): Promise<{ uid: string; inserted: boolean }> {
  requireNonEmpty('slug', input.slug);
  const uid = naturalRowUid('project', 'conduit_doc_migration_ledger', [input.slug]);
  const db = await getDb(projectRoot);
  const result = await db
    .insert(conduitDocMigrationLedger)
    .values({
      slug: input.slug,
      docUid: input.docUid,
      status: input.status,
      reason: input.reason,
      ...(input.legacyPath !== undefined ? { legacyPath: input.legacyPath } : {}),
      ...(input.legacySha256 !== undefined ? { legacySha256: input.legacySha256 } : {}),
      versionsImported: input.versionsImported,
      migratedAt: new Date().toISOString(),
      uid,
    })
    .onConflictDoNothing()
    .run();
  return { uid, inserted: (result.changes ?? 0) > 0 };
}

/** The migration receipt for one doc, or null when not migrated. */
export async function findConduitDocMigration(
  projectRoot: string,
  slug: string,
): Promise<ConduitDocMigrationLedgerRow | null> {
  requireNonEmpty('slug', slug);
  const db = await getDb(projectRoot);
  return (
    (await db
      .select()
      .from(conduitDocMigrationLedger)
      .where(eq(conduitDocMigrationLedger.slug, slug))
      .get()) ?? null
  );
}

/** All migration receipts, slug ascending (the audit view). */
export async function listConduitDocMigrations(
  projectRoot: string,
): Promise<ConduitDocMigrationLedgerRow[]> {
  const db = await getDb(projectRoot);
  return db
    .select()
    .from(conduitDocMigrationLedger)
    .orderBy(asc(conduitDocMigrationLedger.slug))
    .all();
}
