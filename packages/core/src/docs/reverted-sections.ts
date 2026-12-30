/**
 * Read-only search for doc sections whose current text is one that a version
 * in between had replaced (T16725).
 *
 * Until T16725 a docs update after a sync could put this computer's older
 * section text back over the synced one, with no conflict recorded. Nothing
 * was deleted: the replaced text is still in the version history. This names
 * the places to look at. Somebody who restored an older text on purpose
 * leaves the same trace, so a finding is a question, not proof of a loss.
 *
 * @module
 * @task T16725
 */

import { asc } from 'drizzle-orm';
import { resolveCleoDir } from '../paths.js';
import { readVerifiedBlobBytes, utf8TextOf } from '../store/blob-keep.js';
import {
  type ConduitAttachmentVersionRow,
  getConduitDocHead,
  listConduitAttachmentVersions,
} from '../store/conduit-doc-history.js';
import { conduitAttachments } from '../store/schema/cleo-project/conduit.js';
import { getDb } from '../store/sqlite.js';
import { sectionIds, splitDocIntoSections } from './section-merge.js';

/** One section whose current text an earlier version had already replaced. */
export interface RevertedSection {
  /** The doc's slug. */
  readonly slug: string;
  /** The section (`s0` for the preamble, `h-<heading>` otherwise). */
  readonly sectionId: string;
  /** The doc's current version. */
  readonly headVersionUid: string;
  /** The version that brought the older text back. */
  readonly revertedByVersionUid: string;
  /** The version that holds the text which is no longer current. */
  readonly replacedVersionUid: string;
  /** The older version with the text that is current again. */
  readonly olderVersionUid: string;
}

/** Outcome of {@link findRevertedSections}. */
export interface RevertedSectionsScan {
  /** The findings, in slug order. */
  readonly reverted: readonly RevertedSection[];
  /** Docs with a version whose bytes are not readable here: not fully checked. */
  readonly notFullyRead: number;
}

/**
 * Find the sections of every current doc version whose text an earlier
 * version of the same history had replaced.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @returns The findings and how many docs could not be read in full.
 */
export async function findRevertedSections(projectRoot: string): Promise<RevertedSectionsScan> {
  const db = await getDb(projectRoot);
  const cleoDir = resolveCleoDir(projectRoot);
  const docs = await db
    .select({ uid: conduitAttachments.uid, slug: conduitAttachments.slug })
    .from(conduitAttachments)
    .orderBy(asc(conduitAttachments.slug))
    .all();
  const readSections = (version: ConduitAttachmentVersionRow): Map<string, string> | null => {
    const bytes = readVerifiedBlobBytes(cleoDir, version.contentHash);
    const text = bytes === null ? null : utf8TextOf(bytes);
    if (text === null) return null;
    const sections = splitDocIntoSections(text);
    const ids = sectionIds(sections);
    return new Map(sections.map((section, i) => [ids[i] ?? '', section]));
  };

  const reverted: RevertedSection[] = [];
  let notFullyRead = 0;
  for (const { uid, slug } of docs) {
    if (uid === null || slug === null) continue;
    const head = await getConduitDocHead(projectRoot, uid);
    if (head === null) continue;
    const byUid = new Map(
      (await listConduitAttachmentVersions(projectRoot, uid)).map((v) => [v.uid, v]),
    );
    // The head and its ancestors, newest first. Deleting while walking ends a cycle.
    const chain: { uid: string; version: ConduitAttachmentVersionRow }[] = [];
    let next: string | null = head.headVersionUid;
    while (next !== null) {
      const version = byUid.get(next);
      if (version === undefined) break;
      byUid.delete(next);
      chain.push({ uid: next, version });
      next = version.parentVersionUid;
    }
    if (chain.length < 3) continue;

    const texts = chain.map(({ version }) => readSections(version));
    if (texts.includes(null)) notFullyRead += 1;
    for (const [sectionId, current] of texts[0] ?? []) {
      let replacedAt = -1;
      for (const [i, sections] of texts.entries()) {
        const text = sections?.get(sectionId);
        if (text === undefined) continue;
        if (text !== current) {
          if (replacedAt < 0) replacedAt = i;
          continue;
        }
        if (replacedAt < 0) continue;
        reverted.push({
          slug,
          sectionId,
          headVersionUid: head.headVersionUid,
          revertedByVersionUid: chain[replacedAt - 1]?.uid ?? head.headVersionUid,
          replacedVersionUid: chain[replacedAt]?.uid ?? '',
          olderVersionUid: chain[i]?.uid ?? '',
        });
        break;
      }
    }
  }
  return { reverted, notFullyRead };
}
