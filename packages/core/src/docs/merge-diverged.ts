/**
 * Merge a document that two computers changed before they synced (T16726).
 *
 * Sync moves the head row of a doc like any row: the later version becomes the
 * current text whole, and the change of the other computer stays only in the
 * history. After a pull this brings that change in, section by section, against
 * the version both sides started from:
 *
 * - a section only one side changed is taken from that side;
 * - a section both sides changed, or one deleted and the other edited, stays as
 *   the head has it, and the other version is recorded as a conflict of the doc,
 *   which `docs fetch` shows until somebody decides.
 *
 * Every device that saw the divergence does this on its own. The merged version
 * is therefore derived, never minted: its uid, number, author and times come
 * from the two versions, so all devices write the same rows.
 *
 * An older CLEO reads the result as an ordinary version and an ordinary head.
 *
 * @module
 * @task T16726
 */

import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { eq } from 'drizzle-orm';
import {
  appendConduitAttachmentVersion,
  type ConduitAttachmentVersionRow,
  type ConduitDocHeadConflict,
  type ConduitDocHeadRow,
  getConduitDocHead,
  listConduitAttachmentVersions,
  moveConduitDocHead,
  rebuildConduitAttachmentContributors,
  withConduitDocWriteTransaction,
} from '../store/conduit-doc-history.js';
import { naturalRowUid } from '../store/row-identity.js';
import { conduitAttachments } from '../store/schema/cleo-project/conduit.js';
import { getDb } from '../store/sqlite.js';
import { type ConflictRecord, listConflicts, resolveConflict } from '../store/sync/conflicts.js';
import { encodeHlc, parseHlc, tick } from '../store/sync/hlc.js';
import { putSyncMeta } from '../store/sync/schema.js';
import { attachmentRefs, docsAttachments } from '../store/tasks-schema.js';
import { joinSections, sectionIds } from './section-merge.js';
import {
  countTokens,
  LOCAL_CONFLICT_SUMMARY,
  versionSectionTexts,
  writeMergedBlob,
} from './section-write-path.js';

/** The head table whose conflicts name two versions of one doc. */
const HEADS = 'conduit_doc_heads';
/** `_sync_meta` key: the first pull that merged. Conflicts before it are left as they are. */
const SINCE_KEY = 'docs.merge_since';
const VERSIONS = 'conduit_attachment_versions';
/** How a merge that left a section open ends its summary. Read back by {@link leftOpen}. */
const RECORDED = 'changed on both, conflict recorded';

/** A version whose uid is known; only a legacy row lacks one. */
type Version = ConduitAttachmentVersionRow & { readonly uid: string };

/** What one {@link mergeDivergedDocs} run did, in docs. */
export interface DivergedDocsReport {
  /** Docs whose current text now holds both changes, or held them already. */
  readonly merged: number;
  /** Docs with a section both sides changed. */
  readonly conflicted: number;
  /** Docs that wait for a version, or for the bytes of one. */
  readonly waiting: number;
  /** Docs whose merge failed. Nothing was written for them, and the next pull tries again. */
  readonly failed: ReadonlyArray<{ readonly doc: string; readonly reason: string }>;
}

/** A text without the line breaks that only say whether another section follows. */
const plain = (text: string | undefined): string | undefined => text?.trimEnd();

/** First line, and the rest. */
function headingAndBody(text: string): [string, string] {
  const nl = text.indexOf('\n');
  return nl < 0 ? [text, ''] : [text.slice(0, nl), text.slice(nl)];
}

/** The value one side changed, or `null` when both changed it differently. */
function threeWay(base: string, head: string, incoming: string): string | null {
  if (plain(incoming) === plain(base) || plain(incoming) === plain(head)) return head;
  return plain(head) === plain(base) ? incoming : null;
}

/**
 * Which section of `side` each section of the common ancestor became: one with
 * the same text wherever it stands, else the one of the same heading, else the
 * only one with the same body under another heading. A section without an entry
 * was deleted; one of `side` nothing points to is new.
 */
function matchSections(base: readonly string[], side: readonly string[]): Map<number, number> {
  const out = new Map<number, number>();
  const taken = new Set<number>();
  const match = (key: (sections: readonly string[]) => readonly string[]): void => {
    const b = key(base);
    const s = key(side);
    const only = (keys: readonly string[], used: (i: number) => boolean, k: string): number => {
      const at = keys.flatMap((x, i) => (x === k && !used(i) ? [i] : []));
      return at.length === 1 ? (at[0] ?? -1) : -1;
    };
    b.forEach((k, i) => {
      if (k === '' || out.has(i) || only(b, (x) => out.has(x), k) !== i) return;
      const at = only(s, (x) => taken.has(x), k);
      if (at < 0) return;
      out.set(i, at);
      taken.add(at);
    });
  };
  match((sections) => sections.map((t) => t.trimEnd()));
  // Repeated headings count as one key, so they match only when one of them is left.
  match((sections) => sectionIds(sections).map((id) => id.replace(/~\d+$/, '')));
  match((sections) => sections.map((t) => headingAndBody(t)[1].trim()));
  return out;
}

/**
 * Bring `incoming` into `head`, section by section, against their common
 * ancestor. Sections are followed from the ancestor ({@link matchSections}), so
 * one that was moved or renamed on one side takes the text edited on the other.
 *
 * @param base - The ancestor's sections, or `null` when there is none to read:
 *   then nothing counts as deleted, and two texts under one heading conflict.
 * @param head - The sections of the current text.
 * @param incoming - The sections of the other version.
 * @returns The merged sections, and what both sides changed: the head's text
 *   stands there. A section one side deleted and the other edited is one of them.
 */
export function mergeSections(
  base: readonly string[] | null,
  head: readonly string[],
  incoming: readonly string[],
): { readonly sections: readonly string[]; readonly conflicts: readonly string[] } {
  const origin = base ?? [];
  const inHead = matchSections(origin, head);
  const inIncoming = matchSections(origin, incoming);
  const conflicts: string[] = [];
  const baseIds = sectionIds(origin);
  /** Merged text by its place in the head, or in the incoming text when the head lacks it. */
  const ofHead = new Map<number, string>();
  const ofIncoming = new Map<number, string>();
  /** The place in the head of each incoming section that is there too. */
  const homeOf = new Map<number, number>();
  origin.forEach((text, i) => {
    const h = inHead.get(i);
    const n = inIncoming.get(i);
    const mine = h === undefined ? undefined : head[h];
    const theirs = n === undefined ? undefined : incoming[n];
    if (h !== undefined && n !== undefined) homeOf.set(n, h);
    if (h === undefined || mine === undefined) {
      if (theirs !== undefined && plain(theirs) !== plain(text)) conflicts.push(baseIds[i] ?? '');
      return;
    }
    if (theirs === undefined) {
      if (plain(mine) === plain(text)) return; // deleted there, untouched here
      conflicts.push(baseIds[i] ?? '');
      ofHead.set(h, mine);
      return;
    }
    const [b, m, t] = [text, mine, theirs].map(headingAndBody) as [
      [string, string],
      [string, string],
      [string, string],
    ];
    const heading = threeWay(b[0], m[0], t[0]);
    const body = threeWay(b[1], m[1], t[1]);
    if (heading === null || body === null) conflicts.push(baseIds[i] ?? '');
    ofHead.set(h, heading === null || body === null ? mine : heading + body);
  });
  // New on a side: kept, unless the other side added the same.
  const newHere = new Set(head.keys());
  for (const h of inHead.values()) newHere.delete(h);
  for (const h of newHere) ofHead.set(h, head[h] ?? '');
  const headIds = sectionIds(head);
  const incomingIds = sectionIds(incoming);
  const known = new Set(inIncoming.values());
  incoming.forEach((text, n) => {
    if (known.has(n)) return;
    const same = [...newHere].find((h) => plain(head[h]) === plain(text));
    const clash = [...newHere].find((h) => headIds[h] === incomingIds[n]);
    const at = same ?? clash;
    if (at === undefined) {
      ofIncoming.set(n, text);
      return;
    }
    homeOf.set(n, at);
    if (same === undefined) conflicts.push(incomingIds[n] ?? '');
  });
  // The order of the side that moved something; the head's when both did.
  const shared = [...homeOf].filter(([, h]) => ofHead.has(h));
  const rising = (places: ReadonlyMap<number, number>): boolean => {
    const at = [...places].sort(([x], [y]) => x - y).map(([, p]) => p);
    return at.every((p, i) => i === 0 || (at[i - 1] ?? 0) < p);
  };
  const byIncoming = new Map([...shared].sort(([x], [y]) => x - y));
  const theyMoved = !rising(inIncoming);
  const weMoved = !rising(inHead);
  if (theyMoved && weMoved && !rising(byIncoming)) conflicts.push('order of sections');
  const order = [...ofHead.keys()].sort((x, y) => x - y);
  if (theyMoved && !weMoved) {
    // Put the shared sections, where they stand in the head, in the incoming order.
    const places = [...byIncoming.values()].sort((x, y) => order.indexOf(x) - order.indexOf(y));
    const slots = places.map((h) => order.indexOf(h));
    [...byIncoming.values()].forEach((h, i) => {
      order[slots[i] ?? 0] = h;
    });
  }
  const sections: Array<{ readonly head?: number; readonly incoming?: number; text: string }> =
    order.map((h) => ({ head: h, text: ofHead.get(h) ?? '' }));
  for (const [n, text] of [...ofIncoming].sort(([x], [y]) => x - y)) {
    let at = 0;
    for (let before = n - 1; before >= 0 && at === 0; before--) {
      const home = homeOf.get(before);
      at =
        sections.findIndex(
          (s) => s.incoming === before || (home !== undefined && s.head === home),
        ) + 1;
    }
    sections.splice(at, 0, { incoming: n, text });
  }
  return { sections: sections.map((s) => s.text), conflicts };
}

/** The uid of the version that settles `other` on top of `head`, the same on every device. */
function mergeUid(head: string, other: string, contentHash: string): string {
  return naturalRowUid('project', VERSIONS, ['merge', head, other, contentHash]);
}

/** A version and its ancestors, nearest first. */
function lineOf(byUid: ReadonlyMap<string, Version>, from: Version): Version[] {
  const line: Version[] = [];
  const seen = new Set<string>();
  for (let v: Version | undefined = from; v && !seen.has(v.uid); ) {
    seen.add(v.uid);
    line.push(v);
    v = v.parentVersionUid === null ? undefined : byUid.get(v.parentVersionUid);
  }
  return line;
}

/**
 * The newest versions built on `uid` that the head's line does not hold. An edit
 * the docs write path already recorded as a conflict on its own device is not one.
 */
function tipsOf(versions: readonly Version[], uid: string, inHead: ReadonlySet<string>): Version[] {
  const byUid = new Map(versions.map((v) => [v.uid, v]));
  const parents = new Set(versions.map((v) => v.parentVersionUid));
  return versions
    .filter((v) => !parents.has(v.uid) && !inHead.has(v.uid))
    .filter((v) => !v.changeSummary?.startsWith(LOCAL_CONFLICT_SUMMARY))
    .filter((v) => lineOf(byUid, v).some((a) => a.uid === uid))
    .sort((a, b) => (a.uid < b.uid ? -1 : 1));
}

/** Whether a stored merge left a section open that both sides had changed. */
const leftOpen = (v: Version): boolean => v.changeSummary?.endsWith(RECORDED) === true;

/** The stored merge that settled a version, if any: one the head holds before any other. */
function mergeOf(
  versions: readonly Version[],
  other: Version,
  line: readonly Version[],
): Version | undefined {
  const all = versions.filter(
    (v) =>
      v.parentVersionUid !== null &&
      v.uid === mergeUid(v.parentVersionUid, other.uid, v.contentHash),
  );
  return all.find((v) => line.includes(v)) ?? all[0];
}

/** The doc's recorded conflict with one more version, the earlier ones still named. */
function conflictWith(
  headRow: ConduitDocHeadRow,
  versionUid: string,
  winnerVersionUid: string,
  at: string,
): ConduitDocHeadConflict {
  const before =
    headRow.lastConflictJson === null
      ? null
      : (JSON.parse(headRow.lastConflictJson) as ConduitDocHeadConflict);
  const earlier = before ? [...(before.earlierVersionUids ?? []), before.versionUid] : [];
  return {
    versionUid,
    hlc: headRow.headHlc,
    recordedAt: at,
    winnerVersionUid,
    ...(earlier.length > 0 ? { earlierVersionUids: earlier } : {}),
  };
}

/**
 * Settle one version the head does not hold. Runs inside the caller's transaction.
 *
 * @param projectRoot - The project root.
 * @param docUid - The doc.
 * @param versions - Every version of the doc.
 * @param tip - The version to bring in.
 * @param lost - The version a conflict names: `tip`, or what an earlier merge in `tip` settled.
 * @returns What came of it.
 */
// @sync-side-effect docs.head.max-hlc the merged version, the head and the content row that carries its bytes land in one transaction, with values every device derives alike
async function settleTip(
  projectRoot: string,
  docUid: string,
  versions: readonly Version[],
  tip: Version,
  lost: Version,
): Promise<'merged' | 'conflicted' | 'waiting'> {
  const byUid = new Map(versions.map((v) => [v.uid, v]));
  const headRow = await getConduitDocHead(projectRoot, docUid);
  const head = headRow ? byUid.get(headRow.headVersionUid) : undefined;
  if (!headRow || !head) return 'waiting';
  const at = head.createdAt > tip.createdAt ? head.createdAt : tip.createdAt;
  const hlc = parseHlc(headRow.headHlc);
  const headHlc = encodeHlc(tick(hlc, hlc.phys));
  const headLine = lineOf(byUid, head);
  const tipLine = lineOf(byUid, tip);
  if (headLine.includes(tip)) return 'merged';
  if (tipLine.includes(head)) {
    // The other version builds on the head: it is the newer text. A stored merge
    // that left a section open brings its conflict along.
    await moveConduitDocHead(projectRoot, {
      attachmentUid: docUid,
      headVersionUid: tip.uid,
      headHlc,
      at,
      ...(leftOpen(tip) ? { conflict: conflictWith(headRow, lost.uid, head.uid, at) } : {}),
    });
    return leftOpen(tip) ? 'conflicted' : 'merged';
  }
  if (head.contentHash === tip.contentHash) return 'merged';
  const headSections = versionSectionTexts(projectRoot, head);
  const tipSections = versionSectionTexts(projectRoot, tip);
  if (headSections === null || tipSections === null) return 'waiting';
  // By uid: a text that went back to an older one is a change, not the ancestor. By
  // content only when no version is shared: two devices can each record the same first
  // text of a doc.
  const base =
    tipLine.find((v) => headLine.includes(v)) ??
    tipLine.find((v) => headLine.some((h) => h.contentHash === v.contentHash));
  const baseSections = base ? versionSectionTexts(projectRoot, base) : null;
  // Merged without the ancestor, a deleted section would come back, and only here.
  if (base && baseSections === null) return 'waiting';
  const { sections, conflicts } = mergeSections(baseSections, headSections, tipSections);
  const text = joinSections(sections);
  const contentHash = createHash('sha256').update(text, 'utf-8').digest('hex');
  const storageKey = `${contentHash.slice(0, 2)}/${contentHash.slice(2)}.md`;
  const size = Buffer.byteLength(text, 'utf-8');
  writeMergedBlob(projectRoot, storageKey, contentHash, text);
  const uid = mergeUid(head.uid, tip.uid, contentHash);
  await appendConduitAttachmentVersion(projectRoot, {
    attachmentUid: docUid,
    parentVersionUid: head.uid,
    authorAgentId: tip.authorAgentId,
    storageKey,
    contentHash,
    originalSize: size,
    compressedSize: size,
    tokens: countTokens(text),
    changeSummary:
      conflicts.length > 0
        ? `version ${tip.uid} of another computer: ${conflicts.join(', ')} ${RECORDED}`
        : `merged with version ${tip.uid} of another computer`,
    derived: {
      uid,
      versionNumber: Math.max(head.versionNumber, tip.versionNumber) + 1,
      createdAt: at,
    },
  });
  await moveConduitDocHead(projectRoot, {
    attachmentUid: docUid,
    headVersionUid: uid,
    headHlc,
    at,
    ...(conflicts.length > 0 ? { conflict: conflictWith(headRow, tip.uid, head.uid, at) } : {}),
  });
  // The bytes of a doc travel with its registry rows. The row starts with the counts it
  // has once it carries the doc's name and owners, so that every device writes the same.
  const db = await getDb(projectRoot);
  const named = await db
    .select({ id: docsAttachments.id, docVersion: docsAttachments.docVersion })
    .from(docsAttachments)
    .innerJoin(conduitAttachments, eq(conduitAttachments.slug, docsAttachments.slug))
    .where(eq(conduitAttachments.uid, docUid))
    .get();
  const owners = named
    ? await db
        .select({ id: attachmentRefs.attachmentId })
        .from(attachmentRefs)
        .where(eq(attachmentRefs.attachmentId, named.id))
        .all()
    : [];
  await db
    .insert(docsAttachments)
    .values({
      id: randomUUID(),
      sha256: contentHash,
      attachmentJson: JSON.stringify({
        kind: 'blob',
        sha256: contentHash,
        storageKey,
        mime: 'text/markdown',
        size,
      }),
      createdAt: at,
      refCount: owners.length,
      ...(named ? { docVersion: named.docVersion } : {}),
    })
    .onConflictDoNothing()
    .run();
  await rebuildConduitAttachmentContributors(projectRoot, docUid);
  return conflicts.length > 0 ? 'conflicted' : 'merged';
}

/**
 * Merge every doc whose head a pull decided between two versions.
 *
 * Driven by the open head conflicts of the stream, so a doc that waits for bytes
 * is tried again by the next pull. A merged doc closes its head conflicts; one
 * with a section both sides changed keeps them open until somebody settles the doc.
 *
 * @param projectRoot - The project the store belongs to.
 * @param db - The project store.
 * @param stream - The stream that was pulled.
 * @param pullStartedAt - When this pull began (ISO). The first call fixes it as
 *   the time from which conflicts are merged: a text lost before that stays as
 *   it is, since somebody may have gone on from it.
 * @returns What was done.
 * @task T16726
 */
export async function mergeDivergedDocs(
  projectRoot: string,
  db: DatabaseSync,
  stream: string,
  pullStartedAt: string,
): Promise<DivergedDocsReport> {
  const stored = db.prepare('SELECT value FROM main._sync_meta WHERE key = ?').get(SINCE_KEY) as
    | { value: string }
    | undefined;
  if (!stored) putSyncMeta(db, SINCE_KEY, pullStartedAt, pullStartedAt);
  const since = stored?.value ?? pullStartedAt;
  const open = listConflicts(db, { open: true, stream }).filter(
    (c) => c.table === HEADS && c.createdAt >= since,
  );
  const report = {
    merged: 0,
    conflicted: 0,
    waiting: 0,
    failed: [] as Array<{ doc: string; reason: string }>,
  };
  for (const headUid of new Set(open.map((c) => c.uid))) {
    const doc = db
      .prepare(`SELECT attachment_uid AS uid FROM ${HEADS} WHERE uid = ?`)
      .get(headUid) as { uid: string } | undefined;
    if (!doc) continue;
    const own = open.filter((c) => c.uid === headUid);
    try {
      report[await mergeDoc(projectRoot, db, doc.uid, own)]++;
    } catch (err) {
      report.failed.push({
        doc: doc.uid,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return report;
}

/** Merge one doc from its open head conflicts, and close them when nothing is left open. */
async function mergeDoc(
  projectRoot: string,
  db: DatabaseSync,
  docUid: string,
  conflicts: readonly ConflictRecord[],
): Promise<'merged' | 'conflicted' | 'waiting'> {
  const lost = new Set<string | null>();
  for (const c of conflicts) {
    if (!c.columns.includes('head_version_uid')) continue;
    const uid = (c.resolution === 'incoming-applied' ? c.local : c.incoming)?.['head_version_uid'];
    lost.add(typeof uid === 'string' ? uid : null);
  }
  const { done, wrote } = await withConduitDocWriteTransaction(projectRoot, async () => {
    const done: Array<'merged' | 'conflicted' | 'waiting'> = [];
    let wrote = false;
    for (const uid of lost) {
      const tried = new Set<string>();
      for (;;) {
        const versions = (await listConduitAttachmentVersions(projectRoot, docUid)).filter(
          (v): v is Version => v.uid !== null,
        );
        if (uid === null || !versions.some((v) => v.uid === uid)) {
          // The version itself is not here: nothing says what was lost.
          done.push('waiting');
          break;
        }
        const byUid = new Map(versions.map((v) => [v.uid, v]));
        const headUid = (await getConduitDocHead(projectRoot, docUid))?.headVersionUid;
        const head = headUid === undefined ? undefined : byUid.get(headUid);
        const line = head ? lineOf(byUid, head) : [];
        const inHead = new Set(line.map((v) => v.uid));
        const tip = tipsOf(versions, uid, inHead).find((v) => !tried.has(v.uid));
        if (!tip) break;
        tried.add(tip.uid);
        // Another device, or an earlier run, may have settled it, and that merge may
        // itself have been merged since. A head put back before it takes it again.
        let other = tip;
        let by = mergeOf(versions, other, line);
        for (const seen = new Set([tip.uid]); by && !line.includes(by) && !seen.has(by.uid); ) {
          seen.add(by.uid);
          other = by;
          by = mergeOf(versions, other, line);
        }
        if (by && line.includes(by)) {
          done.push(leftOpen(by) ? 'conflicted' : 'merged');
          continue;
        }
        const newest = other === tip ? tip : (tipsOf(versions, other.uid, inHead)[0] ?? other);
        const outcome = await settleTip(projectRoot, docUid, versions, newest, tip);
        done.push(outcome);
        if (outcome !== 'waiting') wrote = true;
      }
    }
    return { done, wrote };
  });
  if (wrote) await nameRowOfHead(projectRoot, docUid);
  if (done.includes('waiting')) return 'waiting';
  const undecided = ((await getConduitDocHead(projectRoot, docUid))?.conflictCount ?? 0) > 0;
  if (done.includes('conflicted') && undecided) return 'conflicted';
  const nowIso = new Date().toISOString();
  for (const c of conflicts) resolveConflict(db, c.id, nowIso);
  return 'merged';
}

/** Put the doc's name, owners and links on the registry row of its merged text. */
async function nameRowOfHead(projectRoot: string, docUid: string): Promise<void> {
  const { findReturnedDocs, settleReturnedDoc } = await import('./returned-row.js');
  const { findConduitAttachmentByUid } = await import('../store/conduit-doc-history.js');
  const slug = (await findConduitAttachmentByUid(projectRoot, docUid))?.slug;
  const doc = (await findReturnedDocs(projectRoot)).find((d) => d.slug === slug);
  if (doc) await settleReturnedDoc(projectRoot, doc);
}
