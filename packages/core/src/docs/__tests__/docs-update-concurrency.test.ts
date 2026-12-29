/**
 * Concurrent docs updates through the production write path (T13585,
 * re-scoped by the T13674 review: no test-side CRDT writes).
 *
 * The Council's release condition for the CleoDocs CRDT write path — "split
 * into sections, merge two concurrent edits, nothing lost" — as a permanent
 * end-to-end regression test THROUGH `updateDocBySlug` (the production path
 * behind `cleo docs update`), not only through the pure merge engine
 * (`section-merge.test.ts` covers that layer).
 *
 * Scenario matrix: 2 writers × 2 landing orderings.
 *
 *   - Both writers fetched ONE shared base (the seed head) and each authored
 *     a concurrent APPEND edit against it, holding only the fetched full
 *     text — exactly what two agents running `cleo docs update` have. The
 *     pre-review version of this test injected each writer's incremental
 *     Loro update into the store before calling `updateDocBySlug`; that
 *     injection masked T13674 (without it, the second writer's stale edit
 *     silently replaced the first writer's tail in the head). The injection
 *     is gone: the ONLY thing each writer passes is the full text and the
 *     base version uid (`metadata.headVersionUid` from their fetch).
 *   - Ordering A-then-B and B-then-A run as two independent fresh stores,
 *     each with BOTH writers going through `updateDocBySlug`.
 *
 * What is proven:
 *
 *   - AC1 (T13585): the final stored text (the conduit head projection)
 *     contains BOTH writers' section content in either ordering — exactly
 *     once each, no section lost or duplicated. The second writer declared
 *     the seed head as its base; that base is superseded by the first
 *     writer's landing, and the head is the MERGE (both tails), reported
 *     with `staleBaseMerged` and a `W_DOC_STALE_BASE` remedy — never the
 *     second writer's input alone (the T13674 bug).
 *   - AC2 (T13585): each ordering's head equals the CRDT projection rebuilt
 *     from the stored section states for THAT ordering (sequential tail
 *     composition: base, then the first writer's tail, then the second's) —
 *     not either writer's input text. Cross-ordering byte-identity is NOT
 *     claimed: two sequential full-text appends compose in arrival order
 *     (append-only primitives anchor each tail at the then-current end).
 *     Byte-identical convergence across orderings needs the journal merge
 *     engine landing peer CRDT updates — the sync path, not two local CLI
 *     writers. Nothing is lost in either order, which is the Council
 *     condition.
 *   - T13674 AC1/AC2: a stale declared base merges append edits (this file),
 *     records a section conflict on a non-append concurrent edit, and an
 *     unresolvable base is refused with `E_DOC_BASE_UNKNOWN` before any
 *     write.
 *
 * Determinism note: the fixture shares ONE base replica and ONE pair of
 * incremental updates across both stores so each writer's full-text input is
 * the byte-exact projection of its own edit against the shared base.
 *
 * Run: `npx vitest run packages/core/src/docs/__tests__/docs-update-concurrency.test.ts`
 *
 * @task T13585 (Epic T13340 / Saga T13339)
 * @task T13674 (stale-base detection; re-scoped to the real path)
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * T13842 test seams over the REAL section write path: `forcedHlc` runs the
 * preview and the projection with an explicit HLC (a minted one always
 * advances the head); `failPreview` / `failCommit` make that step throw.
 */
let forcedHlc: string | undefined;
let failPreview = false;
let failCommit = false;
vi.mock('../section-write-path.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../section-write-path.js')>();
  type Input = Parameters<typeof actual.projectDocUpdateThroughSections>[1];
  const withHlc = (input: Input): Input =>
    forcedHlc !== undefined ? { ...input, hlc: forcedHlc } : input;
  return {
    ...actual,
    previewDocUpdateThroughSections: (root: string, input: Input) => {
      if (failPreview) throw new Error('injected preview failure');
      return actual.previewDocUpdateThroughSections(root, withHlc(input));
    },
    projectDocUpdateThroughSections: (
      root: string,
      input: Input,
      commit: Parameters<typeof actual.projectDocUpdateThroughSections>[2],
    ) => {
      if (failCommit) throw new Error('injected commit failure');
      return actual.projectDocUpdateThroughSections(root, withHlc(input), commit);
    },
  };
});

import {
  MAX_DOC_TEXT_BYTES,
  MAX_DOC_UPLOAD_BYTES,
  readVerifiedBlobBytes,
} from '../../store/blob-keep.js';
import {
  getConduitAttachmentVersion,
  getConduitDocHead,
  listConduitAttachmentVersions,
  readSectionCrdtState,
  resolveConduitDocUid,
} from '../../store/conduit-doc-history.js';
import { closeDb, getDb } from '../../store/sqlite.js';
import { attachments } from '../../store/tasks-schema.js';
import { DocsReadModel } from '../docs-read-model.js';
import { type UpdateDocBySlugResult, updateDocBySlug } from '../docs-update.js';
import { buildDocsFetchResult } from '../fetch-result.js';
import {
  joinSections,
  makeSectionEditUpdate,
  mergeSectionUpdates,
  sectionStateText,
  seedSectionState,
  splitDocIntoSections,
} from '../section-merge.js';

const SLUG = 'plan-doc';
const SECTION_S1 = 'h-alpha';

const S0_TEXT = '# Plan\n\npreamble.';
const S1_BASE = '## Alpha\n\nalpha body';
const S2_TEXT = '## Beta\n\nbeta body';
const BASE_DOC = joinSections([S0_TEXT, S1_BASE, S2_TEXT]);

const TAIL_A = '\n\nAppended by writer A.';
const TAIL_B = '\n\nAppended by writer B.';
const MARKER_A = 'Appended by writer A.';
const MARKER_B = 'Appended by writer B.';

type WriterId = 'A' | 'B';

/** One writer's own Loro section state: the shared base replica plus its edit. */
interface WriterReplica {
  /** The writer's incremental update, authored against the shared base. */
  readonly update: Buffer;
  /** The writer's full-text input (its own projection of its state). */
  readonly doc: string;
}

/**
 * The shared concurrency fixture: ONE base replica and ONE pair of
 * incremental updates, shared by both stores of the matrix (see the
 * determinism note in the file header).
 */
function buildSharedFixture(): { base: Buffer; writerA: WriterReplica; writerB: WriterReplica } {
  const base = seedSectionState(S1_BASE);
  const updateA = makeSectionEditUpdate(base, TAIL_A);
  const updateB = makeSectionEditUpdate(base, TAIL_B);
  const docA = joinSections([
    S0_TEXT,
    sectionStateText(mergeSectionUpdates(base, [updateA])),
    S2_TEXT,
  ]);
  const docB = joinSections([
    S0_TEXT,
    sectionStateText(mergeSectionUpdates(base, [updateB])),
    S2_TEXT,
  ]);
  return { base, writerA: { update: updateA, doc: docA }, writerB: { update: updateB, doc: docB } };
}

/** Observable outcome of one ordering of the two-writer scenario. */
interface ScenarioOutcome {
  /** The final stored text: the conduit head projection's blob bytes. */
  readonly finalHeadText: string;
  /** The merged text rebuilt from the stored section CRDT states. */
  readonly storedSectionText: string;
  /** The head version row's content hash (must equal sha256(finalHeadText)). */
  readonly headContentHash: string;
  /** The first writer's result envelope from `updateDocBySlug`. */
  readonly firstEnvelope: UpdateDocBySlugResult;
  /** The second writer's result envelope from `updateDocBySlug`. */
  readonly secondEnvelope: UpdateDocBySlugResult;
  /** Total version rows in the append-only history. */
  readonly versionCount: number;
}

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'cleo-docs-concurrency-outer-'));
});

afterEach(async () => {
  closeDb();
  delete process.env['CLEO_DIR'];
  await rm(tempDir, { recursive: true, force: true });
});

/**
 * Run one writer's phase the way a real agent does: push its full-text
 * update through the production `updateDocBySlug` path, declaring the
 * version uid it fetched as its base. NO test-side CRDT writes — the store
 * sees exactly what two `cleo docs update` callers would send.
 */
async function runWriterPhase(
  root: string,
  baseVersionUid: string,
  fixture: ReturnType<typeof buildSharedFixture>,
  writer: WriterId,
): Promise<UpdateDocBySlugResult> {
  const replica = writer === 'A' ? fixture.writerA : fixture.writerB;
  return updateDocBySlug(root, {
    slug: SLUG,
    content: replica.doc,
    attachedBy: `agent-${writer.toLowerCase()}`,
    baseVersionUid,
  });
}

/**
 * Run the two-writer scenario on a fresh store in the given landing order.
 * Both writers go through `updateDocBySlug` with the seed head declared as
 * their base — the second writer's base is therefore stale, which is the
 * T13674 case.
 */
async function runScenario(
  fixture: ReturnType<typeof buildSharedFixture>,
  first: WriterId,
  second: WriterId,
): Promise<ScenarioOutcome> {
  const root = await mkdtemp(join(tmpdir(), `cleo-docs-concurrency-${first}-${second}-`));
  process.env['CLEO_DIR'] = join(root, '.cleo');
  closeDb();
  try {
    // Seed the slug through the production path so updateDocBySlug finds it;
    // the projection adopts the doc into the conduit family. The legacy
    // row's bytes differ from BASE_DOC so the update is a real write (an
    // identical-content update would take the noop fast-path and never
    // project).
    const db = await getDb(root);
    const v0 = '# Plan\n\nv0 body';
    const sha0 = createHash('sha256').update(v0, 'utf-8').digest('hex');
    await db
      .insert(attachments)
      .values({
        id: 'legacy-plan',
        sha256: sha0,
        attachmentJson: JSON.stringify({ kind: 'blob', sha256: sha0 }),
        createdAt: new Date().toISOString(),
        refCount: 0,
        slug: SLUG,
        lifecycleStatus: 'draft',
        docVersion: 1,
      })
      .run();
    const seed = await updateDocBySlug(root, { slug: SLUG, content: BASE_DOC });
    expect(seed.ok).toBe(true);

    const docUid = await resolveConduitDocUid(root, SLUG);
    expect(docUid).not.toBeNull();

    // The version both writers fetched — each declares it as its base.
    const seedHead = await getConduitDocHead(root, docUid as string);
    expect(seedHead).not.toBeNull();
    const baseVersionUid = seedHead?.headVersionUid ?? '';

    const firstResult = await runWriterPhase(root, baseVersionUid, fixture, first);
    expect(firstResult.ok).toBe(true);
    if (!firstResult.ok) throw new Error('first writer update failed');
    // The first writer's base was the current head: a clean single-writer
    // landing — no merge, no conflict.
    expect(firstResult.result.sectionConflicts).toBeUndefined();
    expect(firstResult.result.staleBaseMerged).toBeUndefined();

    const secondResult = await runWriterPhase(root, baseVersionUid, fixture, second);
    expect(secondResult.ok).toBe(true);
    if (!secondResult.ok) throw new Error('second writer update failed');

    // The final stored text: the conduit head projection's blob bytes.
    const head = await getConduitDocHead(root, docUid as string);
    expect(head).not.toBeNull();
    const headVersion = await getConduitAttachmentVersion(root, head?.headVersionUid ?? '');
    expect(headVersion).not.toBeNull();
    const { getCleoDirAbsolute } = await import('../../paths.js');
    const finalHeadText = readFileSync(
      join(getCleoDirAbsolute(root), 'attachments', 'sha256', headVersion?.storageKey ?? ''),
      'utf-8',
    );

    // The merged text rebuilt from the stored section CRDT states (AC2
    // observability: the stored state, not any input, is the source).
    const stored = await readSectionCrdtState(root, docUid as string, SECTION_S1);
    const storedSectionText = joinSections([
      S0_TEXT,
      sectionStateText(stored?.snapshot ?? Buffer.alloc(0)),
      S2_TEXT,
    ]);

    const versions = await listConduitAttachmentVersions(root, docUid as string);
    return {
      finalHeadText,
      storedSectionText,
      headContentHash: headVersion?.contentHash ?? '',
      firstEnvelope: firstResult,
      secondEnvelope: secondResult,
      versionCount: versions.length,
    };
  } finally {
    closeDb();
    delete process.env['CLEO_DIR'];
    await rm(root, { recursive: true, force: true });
  }
}

describe('concurrent docs updates through docs-update (T13585, real path)', () => {
  it('AC1: a stale base merges — both writers survive in either landing order, the merge is reported, nothing is lost', async () => {
    const fixture = buildSharedFixture();
    const aThenB = await runScenario(fixture, 'A', 'B');
    const bThenA = await runScenario(fixture, 'B', 'A');

    for (const [label, outcome] of [
      ['A-then-B', aThenB],
      ['B-then-A', bThenA],
    ] as const) {
      // Both writers' content is in the final stored text…
      expect(outcome.finalHeadText, label).toContain(MARKER_A);
      expect(outcome.finalHeadText, label).toContain(MARKER_B);
      // …exactly once each (no duplicated sections)…
      expect(outcome.finalHeadText.split(MARKER_A), label).toHaveLength(2);
      expect(outcome.finalHeadText.split(MARKER_B), label).toHaveLength(2);
      // …and no section was lost: the untouched sections are byte-identical
      // and the edited section still carries the full base heading and body.
      const sections = splitDocIntoSections(outcome.finalHeadText);
      expect(sections, label).toHaveLength(3);
      expect(sections[0], label).toBe(S0_TEXT);
      expect(sections[2], label).toBe(S2_TEXT);
      expect(sections[1]?.startsWith(S1_BASE), label).toBe(true);

      // The stale-base envelope (T13674): the second writer declared the
      // seed head, which the first writer superseded — the update merged the
      // concurrent edit instead of replacing it, and says so explicitly.
      const envelope = outcome.secondEnvelope;
      if (!envelope.ok) throw new Error('unreachable: asserted above');
      expect(envelope.result.staleBaseMerged, label).toBe(true);
      // An append merge is NOT a conflict — nothing was refused, nothing was
      // parked in a side version row.
      expect(envelope.result.sectionConflicts, label).toBeUndefined();

      // History is append-only and complete: seed version + one version per
      // writer (the T13604 conflict side row exists only for non-append
      // concurrent edits — covered by the conflict test below).
      expect(outcome.versionCount, label).toBe(3);
    }

    // Each ordering composes the tails in arrival order: both appends
    // survive in both orders, anchored after the shared base.
    expect(aThenB.finalHeadText).toContain(`${S1_BASE}${TAIL_A}${TAIL_B}`);
    expect(bThenA.finalHeadText).toContain(`${S1_BASE}${TAIL_B}${TAIL_A}`);
  });

  it('AC2: the stored head derives from the CRDT state, not the input text', async () => {
    const fixture = buildSharedFixture();

    // The per-ordering oracle: the CRDT projection of the stored section
    // state after the two sequential writes — base, first tail, second tail
    // (see the header note on why per-ordering, not cross-ordering).
    const aThenB = await runScenario(fixture, 'A', 'B');
    const bThenA = await runScenario(fixture, 'B', 'A');

    for (const [label, outcome] of [
      ['A-then-B', aThenB],
      ['B-then-A', bThenA],
    ] as const) {
      // The final stored text IS the CRDT state projection, byte for byte…
      expect(outcome.storedSectionText, label).toBe(outcome.finalHeadText);
      // …while NEITHER writer's input text equals it — guarding the T13595
      // bug class (the head echoing or concatenating an input instead of
      // projecting from the CRDT state).
      expect(outcome.finalHeadText, label).not.toBe(fixture.writerA.doc);
      expect(outcome.finalHeadText, label).not.toBe(fixture.writerB.doc);
      // The head version row addresses exactly the projected bytes.
      expect(outcome.headContentHash, label).toBe(
        createHash('sha256').update(outcome.finalHeadText, 'utf-8').digest('hex'),
      );
    }
  });

  it('T13674: a stale base with a NON-append concurrent edit records a named section conflict — the edit is never silently dropped', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cleo-docs-concurrency-conflict-'));
    process.env['CLEO_DIR'] = join(root, '.cleo');
    closeDb();
    try {
      const db = await getDb(root);
      const v0 = '# Plan\n\nv0 body';
      const sha0 = createHash('sha256').update(v0, 'utf-8').digest('hex');
      await db
        .insert(attachments)
        .values({
          id: 'legacy-plan',
          sha256: sha0,
          attachmentJson: JSON.stringify({ kind: 'blob', sha256: sha0 }),
          createdAt: new Date().toISOString(),
          refCount: 0,
          slug: SLUG,
          lifecycleStatus: 'draft',
          docVersion: 1,
        })
        .run();
      const seed = await updateDocBySlug(root, { slug: SLUG, content: BASE_DOC });
      expect(seed.ok).toBe(true);
      const docUid = (await resolveConduitDocUid(root, SLUG)) as string;
      const seedHead = await getConduitDocHead(root, docUid);
      const baseVersionUid = seedHead?.headVersionUid ?? '';

      // Writer A lands an append against the base (a clean edit).
      const docA = joinSections([S0_TEXT, `${S1_BASE}${TAIL_A}`, S2_TEXT]);
      const aResult = await updateDocBySlug(root, {
        slug: SLUG,
        content: docA,
        attachedBy: 'agent-a',
        baseVersionUid,
      });
      expect(aResult.ok).toBe(true);

      // Writer B fetched the SAME base but REPLACES the section body
      // (non-append relative to the base). With the stale base declared,
      // this cannot be expressed with append-only primitives — it must be
      // recorded as a conflict, not applied over A's edit.
      const docB = joinSections([S0_TEXT, '## Alpha\n\nrewritten by B.', S2_TEXT]);
      const bResult = await updateDocBySlug(root, {
        slug: SLUG,
        content: docB,
        attachedBy: 'agent-b',
        baseVersionUid,
      });
      expect(bResult.ok, JSON.stringify(bResult)).toBe(true);
      if (!bResult.ok) return;
      expect(bResult.result.sectionConflicts).toHaveLength(1);
      expect(bResult.result.sectionConflicts?.[0]?.sectionId).toBe(SECTION_S1);
      // Only a conflict: nothing merged, so the merge flag must not claim one.
      expect(bResult.result.staleBaseMerged).toBeUndefined();

      // A's edit is still the head projection; B's edit survives in its own
      // append-only version row — both preserved, nothing fabricated.
      const head = await getConduitDocHead(root, docUid);
      const headVersion = await getConduitAttachmentVersion(root, head?.headVersionUid ?? '');
      const { getCleoDirAbsolute } = await import('../../paths.js');
      const finalHeadText = readFileSync(
        join(getCleoDirAbsolute(root), 'attachments', 'sha256', headVersion?.storageKey ?? ''),
        'utf-8',
      );
      expect(finalHeadText).toContain(MARKER_A);
      expect(finalHeadText).not.toContain('rewritten by B.');

      const incomingUid = bResult.result.sectionConflicts?.[0]?.incomingVersionUid;
      const incomingVersion = await getConduitAttachmentVersion(root, incomingUid ?? '');
      expect(incomingVersion).not.toBeNull();
      const incomingText = readFileSync(
        join(getCleoDirAbsolute(root), 'attachments', 'sha256', incomingVersion?.storageKey ?? ''),
        'utf-8',
      );
      expect(incomingText).toBe(docB);
    } finally {
      closeDb();
      delete process.env['CLEO_DIR'];
      await rm(root, { recursive: true, force: true });
    }
  });

  it('T13674: an unresolvable declared base is refused before any write (E_DOC_BASE_UNKNOWN)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cleo-docs-concurrency-badbase-'));
    process.env['CLEO_DIR'] = join(root, '.cleo');
    closeDb();
    try {
      const db = await getDb(root);
      const v0 = '# Plan\n\nv0 body';
      const sha0 = createHash('sha256').update(v0, 'utf-8').digest('hex');
      await db
        .insert(attachments)
        .values({
          id: 'legacy-plan',
          sha256: sha0,
          attachmentJson: JSON.stringify({ kind: 'blob', sha256: sha0 }),
          createdAt: new Date().toISOString(),
          refCount: 0,
          slug: SLUG,
          lifecycleStatus: 'draft',
          docVersion: 1,
        })
        .run();
      const seed = await updateDocBySlug(root, { slug: SLUG, content: BASE_DOC });
      expect(seed.ok).toBe(true);

      const refused = await updateDocBySlug(root, {
        slug: SLUG,
        content: `${BASE_DOC}\n\nmore.`,
        baseVersionUid: 'ver_does_not_exist',
      });
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      expect(refused.error.code).toBe('E_DOC_BASE_UNKNOWN');
      expect(refused.error.message).toContain('ver_does_not_exist');

      // Nothing was written: the doc row still carries the seed bytes.
      const docUid = (await resolveConduitDocUid(root, SLUG)) as string;
      const versions = await listConduitAttachmentVersions(root, docUid);
      expect(versions).toHaveLength(1);
    } finally {
      closeDb();
      delete process.env['CLEO_DIR'];
      await rm(root, { recursive: true, force: true });
    }
  });

  it('T13688: a text --file honours the declared base exactly as --content does; the result chains the new head', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cleo-docs-concurrency-file-'));
    process.env['CLEO_DIR'] = join(root, '.cleo');
    closeDb();
    try {
      await seedLegacyDoc(root, SLUG);
      const seed = await updateDocBySlug(root, { slug: SLUG, content: BASE_DOC });
      expect(seed.ok).toBe(true);
      const docUid = (await resolveConduitDocUid(root, SLUG)) as string;
      const baseVersionUid = (await getConduitDocHead(root, docUid))?.headVersionUid ?? '';

      const aResult = await updateDocBySlug(root, {
        slug: SLUG,
        content: joinSections([S0_TEXT, `${S1_BASE}${TAIL_A}`, S2_TEXT]),
        attachedBy: 'agent-a',
        baseVersionUid,
      });
      expect(aResult.ok).toBe(true);

      // Writer B authored from the same base and submits a FILE.
      const file = join(root, 'b.md');
      writeFileSync(file, joinSections([S0_TEXT, `${S1_BASE}${TAIL_B}`, S2_TEXT]));
      const bResult = await updateDocBySlug(root, {
        slug: SLUG,
        file,
        attachedBy: 'agent-b',
        baseVersionUid,
      });
      expect(bResult.ok, JSON.stringify(bResult)).toBe(true);
      if (!bResult.ok) return;
      expect(bResult.result.staleBaseMerged).toBe(true);
      expect(bResult.result.sectionConflicts).toBeUndefined();

      const head = await getConduitDocHead(root, docUid);
      expect(bResult.result.headVersionUid).toBe(head?.headVersionUid);
      const headVersion = await getConduitAttachmentVersion(root, head?.headVersionUid ?? '');
      const { getCleoDirAbsolute } = await import('../../paths.js');
      const finalHeadText = readFileSync(
        join(getCleoDirAbsolute(root), 'attachments', 'sha256', headVersion?.storageKey ?? ''),
        'utf-8',
      );
      expect(finalHeadText).toContain(MARKER_A);
      expect(finalHeadText).toContain(MARKER_B);
    } finally {
      closeDb();
      delete process.env['CLEO_DIR'];
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    false,
    true,
  ])('T15963: preserves small edits after large updates (guarded %s)', async (guarded) => {
    const root = await mkdtemp(join(tmpdir(), 'cleo-docs-size-'));
    const dir = join(root, '.cleo');
    process.env['CLEO_DIR'] = dir;
    closeDb();
    try {
      await seedLegacyDoc(root, SLUG);
      expect((await updateDocBySlug(root, { slug: SLUG, content: BASE_DOC })).ok).toBe(true);
      const uid = await resolveConduitDocUid(root, SLUG);
      if (!uid) throw Error('missing identity');
      const head = await getConduitDocHead(root, uid);
      if (!head) throw Error('missing head');
      const file = join(root, 'update.md');
      writeFileSync(file, '');
      const sizeBytes = MAX_DOC_UPLOAD_BYTES + 1;
      await truncate(file, sizeBytes);
      expect(await updateDocBySlug(root, { slug: SLUG, file })).toMatchObject({
        ok: false,
        error: {
          code: 'E_DOC_TOO_LARGE',
          details: { sizeBytes, limitBytes: MAX_DOC_UPLOAD_BYTES },
          fix: expect.any(String),
        },
      });
      const alpha = '## Alpha\n\nreplacement saved in the large version';
      const content = joinSections([
        S0_TEXT,
        alpha,
        '## Huge\r\n' + '梨'.repeat(Math.ceil(MAX_DOC_TEXT_BYTES / 3)),
      ]);
      writeFileSync(file, content);
      for (const input of [{ content }, { file }]) {
        expect(
          await updateDocBySlug(root, {
            slug: SLUG,
            ...input,
            baseVersionUid: head.headVersionUid,
          }),
        ).toMatchObject({
          ok: false,
          error: {
            code: 'E_DOC_BASE_UNSUPPORTED',
            message: expect.stringContaining('too large to merge'),
          },
        });
      }
      expect(await getConduitDocHead(root, uid)).toEqual(head);
      expect(await listConduitAttachmentVersions(root, uid)).toHaveLength(1);
      expect((await updateDocBySlug(root, { slug: SLUG, file })).ok).toBe(true);
      const next = await getConduitDocHead(root, uid);
      if (!next) throw Error('missing replacement head');
      const version = await getConduitAttachmentVersion(root, next.headVersionUid);
      const hash = createHash('sha256').update(content).digest('hex');
      expect(version).toMatchObject({ contentHash: hash, parentVersionUid: head.headVersionUid });
      expect(readVerifiedBlobBytes(dir, hash)?.equals(Buffer.from(content))).toBe(true);
      expect(await readSectionCrdtState(root, uid, 'h-huge')).toBeNull();

      // The old small version's Alpha is still in the section store.
      const small = joinSections([S0_TEXT, alpha, '## Beta\n\nshort replacement']);
      const saved = await updateDocBySlug(root, {
        slug: SLUG,
        content: small,
        ...(guarded ? { ifMatch: next.headVersionUid } : {}),
      });
      if (!saved.ok) throw Error(saved.error.message);
      expect(saved.result.sectionConflicts ?? []).toEqual([]);
      const last = await getConduitDocHead(root, uid);
      if (!last) throw Error('missing final head');
      const final = await getConduitAttachmentVersion(root, last.headVersionUid);
      const smallHash = createHash('sha256').update(small).digest('hex');
      expect(final).toMatchObject({
        contentHash: smallHash,
        parentVersionUid: next.headVersionUid,
      });
      expect(readVerifiedBlobBytes(dir, smallHash)?.equals(Buffer.from(small))).toBe(true);
    } finally {
      closeDb();
      delete process.env['CLEO_DIR'];
      await rm(root, { recursive: true, force: true });
    }
  });

  it('T13688: a declared base with a non-text --file is refused before any write (E_DOC_BASE_UNSUPPORTED)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cleo-docs-concurrency-binary-'));
    process.env['CLEO_DIR'] = join(root, '.cleo');
    closeDb();
    try {
      await seedLegacyDoc(root, SLUG);
      const seed = await updateDocBySlug(root, { slug: SLUG, content: BASE_DOC });
      expect(seed.ok).toBe(true);
      const docUid = (await resolveConduitDocUid(root, SLUG)) as string;
      const baseVersionUid = (await getConduitDocHead(root, docUid))?.headVersionUid ?? '';
      const file = join(root, 'image.bin');
      writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe]));

      const refused = await updateDocBySlug(root, { slug: SLUG, file, baseVersionUid });
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      expect(refused.error.code).toBe('E_DOC_BASE_UNSUPPORTED');
      expect(await listConduitAttachmentVersions(root, docUid)).toHaveLength(1);
    } finally {
      closeDb();
      delete process.env['CLEO_DIR'];
      await rm(root, { recursive: true, force: true });
    }
  });

  it("T13674: another doc's version uid is refused as a base (E_DOC_BASE_UNKNOWN)", async () => {
    const root = await mkdtemp(join(tmpdir(), 'cleo-docs-concurrency-foreign-'));
    process.env['CLEO_DIR'] = join(root, '.cleo');
    closeDb();
    try {
      await seedLegacyDoc(root, SLUG);
      await seedLegacyDoc(root, 'other-doc');
      expect((await updateDocBySlug(root, { slug: SLUG, content: BASE_DOC })).ok).toBe(true);
      // Distinct bytes: attachment rows are content-addressed.
      expect(
        (await updateDocBySlug(root, { slug: 'other-doc', content: `${BASE_DOC}\n\nother.` })).ok,
      ).toBe(true);
      const otherUid = (await resolveConduitDocUid(root, 'other-doc')) as string;
      const foreignBase = (await getConduitDocHead(root, otherUid))?.headVersionUid ?? '';
      expect(foreignBase).not.toBe('');

      const refused = await updateDocBySlug(root, {
        slug: SLUG,
        content: `${BASE_DOC}\n\nmore.`,
        baseVersionUid: foreignBase,
      });
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      expect(refused.error.code).toBe('E_DOC_BASE_UNKNOWN');
      const docUid = (await resolveConduitDocUid(root, SLUG)) as string;
      expect(await listConduitAttachmentVersions(root, docUid)).toHaveLength(1);
    } finally {
      closeDb();
      delete process.env['CLEO_DIR'];
      await rm(root, { recursive: true, force: true });
    }
  });

  it('T13684: fetch -> concurrent update -> update with the fetched base, then chain on the returned head', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cleo-docs-concurrency-fetch-'));
    process.env['CLEO_DIR'] = join(root, '.cleo');
    closeDb();
    try {
      await seedLegacyDoc(root, SLUG);
      expect((await updateDocBySlug(root, { slug: SLUG, content: BASE_DOC })).ok).toBe(true);

      // The base comes from the docs.fetch envelope, the surface writers read
      // (the builder behind both `docs fetch` and `docs view --json`).
      const model = new DocsReadModel({ projectRoot: root });
      const before = await model.fetchDecoded(SLUG);
      if (!before.ok) throw new Error('seeded doc did not resolve');
      const fetched = await buildDocsFetchResult({ projectRoot: root, ...before });
      const base = fetched.metadata.headVersionUid;
      expect(base).toBeDefined();

      // A concurrent writer lands first, from the same fetch.
      const first = await updateDocBySlug(root, {
        slug: SLUG,
        content: joinSections([S0_TEXT, `${S1_BASE}${TAIL_A}`, S2_TEXT]),
        attachedBy: 'agent-a',
        baseVersionUid: base,
      });
      expect(first.ok).toBe(true);

      // This writer declares the base it fetched: the stale edit merges in.
      const second = await updateDocBySlug(root, {
        slug: SLUG,
        content: joinSections([S0_TEXT, `${S1_BASE}${TAIL_B}`, S2_TEXT]),
        attachedBy: 'agent-b',
        baseVersionUid: base,
      });
      expect(second.ok, JSON.stringify(second)).toBe(true);
      if (!second.ok) return;
      expect(second.result.staleBaseMerged).toBe(true);
      expect(second.result.headVersionUid).toBeDefined();

      // update -> update: the returned head is a current base, so the next edit
      // is not stale.
      const third = await updateDocBySlug(root, {
        slug: SLUG,
        content: joinSections([S0_TEXT, `${S1_BASE}${TAIL_A}${TAIL_B}\n\nthird.`, S2_TEXT]),
        attachedBy: 'agent-b',
        baseVersionUid: second.result.headVersionUid,
      });
      expect(third.ok, JSON.stringify(third)).toBe(true);
      if (!third.ok) return;
      expect(third.result.staleBaseMerged).toBeUndefined();
      expect(third.result.sectionConflicts).toBeUndefined();

      // An earlier read retains its own edit token. Re-resolve the actual bytes for a fresh head.
      const original = await buildDocsFetchResult({ projectRoot: root, ...before });
      expect(original.metadata.headVersionUid).toBe(base);
      const after = await model.fetchDecoded(SLUG);
      if (!after.ok) throw new Error('updated doc did not resolve');
      const refetched = await buildDocsFetchResult({ projectRoot: root, ...after });
      expect(refetched.metadata.headVersionUid).toBe(third.result.headVersionUid);
      const docUid = (await resolveConduitDocUid(root, SLUG)) as string;
      const head = await getConduitDocHead(root, docUid);
      const headVersion = await getConduitAttachmentVersion(root, head?.headVersionUid ?? '');
      const { getCleoDirAbsolute } = await import('../../paths.js');
      const headText = readFileSync(
        join(getCleoDirAbsolute(root), 'attachments', 'sha256', headVersion?.storageKey ?? ''),
        'utf-8',
      );
      expect(after.content).toBe(headText);
      expect(headText).toContain(MARKER_A);
      expect(headText).toContain(MARKER_B);
    } finally {
      closeDb();
      delete process.env['CLEO_DIR'];
      await rm(root, { recursive: true, force: true });
    }
  });
});

/** Insert a legacy (pre-conduit) doc row the first update adopts. */
async function seedLegacyDoc(root: string, slug: string): Promise<void> {
  const db = await getDb(root);
  const v0 = `# ${slug}\n\nv0 body`;
  const sha0 = createHash('sha256').update(v0, 'utf-8').digest('hex');
  await db
    .insert(attachments)
    .values({
      id: `legacy-${slug}`,
      sha256: sha0,
      attachmentJson: JSON.stringify({ kind: 'blob', sha256: sha0 }),
      createdAt: new Date().toISOString(),
      refCount: 0,
      slug,
      lifecycleStatus: 'draft',
      docVersion: 1,
    })
    .run();
}

describe("docs fetch serves the merged head, not the last writer's raw input (T13842)", () => {
  const SEED = '# Plan\n\npre.\n\n## Alpha\n\nalpha body\n\n## Beta\n\nbeta body';

  async function withStore(fn: (root: string) => Promise<void>): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), 'cleo-docs-fetch-head-'));
    process.env['CLEO_DIR'] = join(root, '.cleo');
    closeDb();
    try {
      await seedLegacyDoc(root, SLUG);
      expect((await updateDocBySlug(root, { slug: SLUG, content: SEED })).ok).toBe(true);
      await fn(root);
    } finally {
      forcedHlc = undefined;
      failPreview = false;
      failCommit = false;
      closeDb();
      delete process.env['CLEO_DIR'];
      await rm(root, { recursive: true, force: true });
    }
  }

  async function fetchedBody(root: string): Promise<string | null> {
    const model = new DocsReadModel({ projectRoot: root });
    const doc = await model.resolveBySlug(SLUG);
    return doc === null ? null : model.fetchContent(doc);
  }

  async function headText(root: string): Promise<string> {
    const docUid = (await resolveConduitDocUid(root, SLUG)) as string;
    const head = await getConduitDocHead(root, docUid);
    const version = await getConduitAttachmentVersion(root, head?.headVersionUid ?? '');
    return readFileSync(
      join(root, '.cleo', 'attachments', 'sha256', version?.storageKey ?? ''),
      'utf-8',
    );
  }

  it('accepts just one simultaneous replacement and preserves the rejected draft for a retry', async () => {
    await withStore(async (root) => {
      const uid = await resolveConduitDocUid(root, SLUG);
      if (!uid) throw new Error('missing identity');
      const base = await getConduitDocHead(root, uid);
      if (!base) throw new Error('missing head');
      const before = await listConduitAttachmentVersions(root, uid);
      const drafts = [SEED + TAIL_A, SEED + TAIL_B];
      const results = await Promise.all(
        drafts.map((content) =>
          updateDocBySlug(root, {
            slug: SLUG,
            content,
            ifMatch: base.headVersionUid,
          }),
        ),
      );
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      const winner = results.findIndex((r) => r.ok);
      const head = await getConduitDocHead(root, uid);
      expect(head?.headVersionUid).not.toBe(base.headVersionUid);
      const stored = drafts[winner] ?? '';
      const sha256 = createHash('sha256').update(stored).digest('hex');
      expect(results[1 - winner]).toMatchObject({
        ok: false,
        error: { code: 'E_DOC_CHANGED', details: { headVersionUid: head?.headVersionUid, sha256 } },
      });
      expect(await fetchedBody(root)).toBe(stored);
      expect(await headText(root)).toBe(stored);
      expect(await listConduitAttachmentVersions(root, uid)).toHaveLength(before.length + 1);
      const retry = await updateDocBySlug(root, {
        slug: SLUG,
        content: stored + (winner === 0 ? TAIL_B : TAIL_A),
        ifMatch: sha256,
      });
      expect(retry.ok).toBe(true);
      expect(await fetchedBody(root)).toContain(TAIL_A);
      expect(await fetchedBody(root)).toContain(TAIL_B);
    });
  });

  it('rejects stale digests even with a current UID and refuses legacy mismatches before adoption', async () => {
    await withStore(async (root) => {
      const { aText, docUid, base } = await landA(root);
      const head = await getConduitDocHead(root, docUid);
      const sha256 = createHash('sha256').update(aText).digest('hex');
      for (const condition of [
        { ifMatch: '0'.repeat(64), baseVersionUid: head?.headVersionUid },
        { ifMatch: sha256, baseVersionUid: base },
        { ifMatch: base },
      ]) {
        expect(
          await updateDocBySlug(root, {
            slug: SLUG,
            content: aText,
            status: 'accepted',
            ...condition,
          }),
        ).toMatchObject({ ok: false, error: { code: 'E_DOC_CHANGED', details: { sha256 } } });
      }
      expect(await getConduitDocHead(root, docUid)).toEqual(head);
      await seedLegacyDoc(root, 'legacy-other');
      const legacy = { slug: 'legacy-other', content: '# Revised legacy' };
      expect(await updateDocBySlug(root, { ...legacy, ifMatch: 'f'.repeat(64) })).toMatchObject({
        ok: false,
        error: { code: 'E_DOC_CHANGED' },
      });
      const digest = createHash('sha256').update('# legacy-other\n\nv0 body').digest('hex');
      expect((await updateDocBySlug(root, { ...legacy, ifMatch: digest })).ok).toBe(true);
      expect(await updateDocBySlug(root, { ...legacy, ifMatch: digest })).toMatchObject({
        ok: false,
        error: { code: 'E_DOC_CHANGED' },
      });
    });
  });

  it('keeps both binary slugs when conditional saves share identical bytes', async () => {
    await withStore(async (root) => {
      const file = join(root, 'image.bin');
      writeFileSync(file, Buffer.from([0x89, 0x50, 0x00, 0xff]));
      await seedLegacyDoc(root, 'other-binary');
      expect((await updateDocBySlug(root, { slug: 'other-binary', content: '# Other' })).ok).toBe(
        true,
      );
      const { resolveDocRef } = await import('../slug-rename.js');
      for (const slug of [SLUG, 'other-binary']) {
        const before = await resolveDocRef(root, slug);
        if (!before?.headVersionUid) throw new Error('missing base');
        const params = { slug, file, ifMatch: before.headVersionUid };
        const result = await updateDocBySlug(root, params);
        expect(result.ok).toBe(true);
        expect(await updateDocBySlug(root, params)).toMatchObject({
          ok: false,
          error: { code: 'E_DOC_CHANGED' },
        });
      }
      const first = await resolveDocRef(root, SLUG);
      const second = await resolveDocRef(root, 'other-binary');
      expect(first?.slug).toBe(SLUG);
      expect(second?.slug).toBe('other-binary');
      expect(second?.docUid).not.toBe(first?.docUid);
      expect(second?.sha256).toBe(first?.sha256);
    });
  });

  it('rolls back a losing section projection instead of committing its registry row', async () => {
    await withStore(async (root) => {
      const uid = await resolveConduitDocUid(root, SLUG);
      if (!uid) throw new Error('missing identity');
      const before = await listConduitAttachmentVersions(root, uid);
      const head = await getConduitDocHead(root, uid);
      if (!head) throw new Error('missing head');
      forcedHlc = '0000000000001-000000-f4d5b7e5-4a36-4c39-9f8b-8e2d6a1f2c40';
      const saved = await updateDocBySlug(root, {
        slug: SLUG,
        content: SEED + TAIL_A,
        ifMatch: head.headVersionUid,
      });
      expect(saved).toMatchObject({ ok: false, error: { code: 'E_DOC_CHANGED' } });
      expect(await fetchedBody(root)).toBe(SEED);
      expect(await getConduitDocHead(root, uid)).toEqual(head);
      expect(await listConduitAttachmentVersions(root, uid)).toEqual(before);
    });
  });

  it("a stale-base append merge: the fetched body carries both writers' lines", async () => {
    await withStore(async (root) => {
      const docUid = (await resolveConduitDocUid(root, SLUG)) as string;
      const base = (await getConduitDocHead(root, docUid))?.headVersionUid;
      const a = await updateDocBySlug(root, {
        slug: SLUG,
        content: SEED.replace('alpha body', 'alpha body\n\nA line'),
      });
      expect(a.ok).toBe(true);
      const b = await updateDocBySlug(root, {
        slug: SLUG,
        content: SEED.replace('beta body', 'beta body\n\nB line'),
        baseVersionUid: base,
      });
      expect(b.ok && b.result.staleBaseMerged).toBe(true);

      const body = await fetchedBody(root);
      expect(body).toContain('A line');
      expect(body).toContain('B line');
      expect(body).toBe(await headText(root));
    });
  });

  it('a write that loses the head race: the fetched body is the head, not the losing input', async () => {
    await withStore(async (root) => {
      const winner = SEED.replace('alpha body', 'alpha body\n\nwinner line');
      forcedHlc = '9999999999999-000000-f4d5b7e5-4a36-4c39-9f8b-8e2d6a1f2c40';
      expect((await updateDocBySlug(root, { slug: SLUG, content: winner })).ok).toBe(true);
      // A later write with a lower HLC loses the head race; its version stays in history.
      forcedHlc = '0000000000001-000000-f4d5b7e5-4a36-4c39-9f8b-8e2d6a1f2c40';
      const loser = await updateDocBySlug(root, {
        slug: SLUG,
        content: SEED.replace('beta body', 'beta body\n\nloser line'),
      });
      expect(loser.ok).toBe(true);

      const head = await headText(root);
      expect(head).toContain('winner line');
      expect(await fetchedBody(root)).toBe(head);
    });
  });

  /** Land A's Alpha append on the seed head and return the base B fetched before it. */
  async function landA(root: string): Promise<{ docUid: string; base: string; aText: string }> {
    const docUid = (await resolveConduitDocUid(root, SLUG)) as string;
    const base = (await getConduitDocHead(root, docUid))?.headVersionUid as string;
    const aText = SEED.replace('alpha body', 'alpha body\n\nA line');
    expect((await updateDocBySlug(root, { slug: SLUG, content: aText })).ok).toBe(true);
    return { docUid, base, aText };
  }

  const B_TEXT = SEED.replace('beta body', 'beta body\n\nB line');

  it('a blob write that fails after the merge leaves the head and history untouched', async () => {
    await withStore(async (root) => {
      const { docUid, base, aText } = await landA(root);
      const headBefore = (await getConduitDocHead(root, docUid))?.headVersionUid;
      const versionsBefore = (await listConduitAttachmentVersions(root, docUid)).length;
      // Block the row blob of the merged text: a directory where its file goes.
      const merged = aText.replace('beta body', 'beta body\n\nB line');
      const sha = createHash('sha256').update(merged, 'utf-8').digest('hex');
      mkdirSync(
        join(root, '.cleo', 'attachments', 'sha256', sha.slice(0, 2), `${sha.slice(2)}.txt`),
        {
          recursive: true,
        },
      );

      const b = await updateDocBySlug(root, { slug: SLUG, content: B_TEXT, baseVersionUid: base });

      expect(b.ok).toBe(false);
      if (b.ok) return;
      expect(b.error.code).toBe('E_FILE_ERROR');
      expect((await getConduitDocHead(root, docUid))?.headVersionUid).toBe(headBefore);
      expect((await listConduitAttachmentVersions(root, docUid)).length).toBe(versionsBefore);
      expect(await fetchedBody(root)).toBe(aText);
    });
  });

  it('a failed merge preview writes the incoming bytes and leaves the head unchanged', async () => {
    await withStore(async (root) => {
      const { docUid, base } = await landA(root);
      const headBefore = (await getConduitDocHead(root, docUid))?.headVersionUid;
      failPreview = true;

      const b = await updateDocBySlug(root, { slug: SLUG, content: B_TEXT, baseVersionUid: base });

      expect(b.ok).toBe(true);
      expect(await fetchedBody(root)).toBe(B_TEXT);
      expect((await getConduitDocHead(root, docUid))?.headVersionUid).toBe(headBefore);
    });
  });

  it('a failed projection commit after the row write keeps the merged row and the old head', async () => {
    await withStore(async (root) => {
      const { docUid, base, aText } = await landA(root);
      const headBefore = (await getConduitDocHead(root, docUid))?.headVersionUid;
      failCommit = true;

      const b = await updateDocBySlug(root, { slug: SLUG, content: B_TEXT, baseVersionUid: base });

      expect(b.ok).toBe(true);
      expect(await fetchedBody(root)).toBe(aText.replace('beta body', 'beta body\n\nB line'));
      expect((await getConduitDocHead(root, docUid))?.headVersionUid).toBe(headBefore);
    });
  });
});

describe('first update on two devices adopts one doc uid (T13586)', () => {
  it('two stores holding the same synced legacy row converge on one conduit uid through updateDocBySlug', async () => {
    const legacyBirth = '2026-10-01T12:00:00.000Z';
    const uids: string[] = [];
    for (const author of ['agent-on-a', 'agent-on-b']) {
      const root = await mkdtemp(join(tmpdir(), 'cleo-docs-adopt-converge-'));
      process.env['CLEO_DIR'] = join(root, '.cleo');
      closeDb();
      try {
        // The same legacy registry row on both devices, as sync delivers it.
        const v0 = '# Plan\n\nv0 body';
        const sha0 = createHash('sha256').update(v0, 'utf-8').digest('hex');
        await (await getDb(root))
          .insert(attachments)
          .values({
            id: `legacy-${author}`,
            sha256: sha0,
            attachmentJson: JSON.stringify({ kind: 'blob', sha256: sha0 }),
            createdAt: legacyBirth,
            refCount: 0,
            slug: SLUG,
            lifecycleStatus: 'draft',
            docVersion: 1,
          })
          .run();
        await new Promise((resolve) => setTimeout(resolve, 20)); // each device updates at its own time
        const first = await updateDocBySlug(root, {
          slug: SLUG,
          content: `${BASE_DOC}\n\nedited by ${author}`,
          attachedBy: author,
        });
        expect(first.ok).toBe(true);
        uids.push((await resolveConduitDocUid(root, SLUG)) as string);
      } finally {
        closeDb();
        delete process.env['CLEO_DIR'];
        await rm(root, { recursive: true, force: true });
      }
    }
    expect(uids[0]).toBeTruthy();
    expect(uids[1]).toBe(uids[0]);
  });
});

/**
 * The #2325 review probes (F3 · T13835, F2 · T13836) through the production
 * `updateDocBySlug` path with a declared stale base — what `cleo docs update
 * --base-version-uid` sends. Before the three-way section plan, sections were
 * paired by position: F3 dropped the whole `## Beta` section and F2 dropped
 * the second `## Notes` body, each with 0 conflicts recorded.
 */
describe('stale-base section conservation (#2325 review F2/F3)', () => {
  /** Seed `v1`, land writer A's `docA` on it, then writer B's stale `docB`; both declare v1. */
  async function staleBaseRun(v1: string, docA: string, docB: string) {
    const root = await mkdtemp(join(tmpdir(), 'cleo-docs-concurrency-probe-'));
    process.env['CLEO_DIR'] = join(root, '.cleo');
    closeDb();
    try {
      const db = await getDb(root);
      const v0 = '# Plan\n\nv0 body';
      const sha0 = createHash('sha256').update(v0, 'utf-8').digest('hex');
      await db
        .insert(attachments)
        .values({
          id: 'legacy-plan',
          sha256: sha0,
          attachmentJson: JSON.stringify({ kind: 'blob', sha256: sha0 }),
          createdAt: new Date().toISOString(),
          refCount: 0,
          slug: SLUG,
          lifecycleStatus: 'draft',
          docVersion: 1,
        })
        .run();
      expect((await updateDocBySlug(root, { slug: SLUG, content: v1 })).ok).toBe(true);
      const docUid = (await resolveConduitDocUid(root, SLUG)) as string;
      const baseVersionUid = (await getConduitDocHead(root, docUid))?.headVersionUid ?? '';
      const a = await updateDocBySlug(root, {
        slug: SLUG,
        content: docA,
        attachedBy: 'agent-a',
        baseVersionUid,
      });
      expect(a.ok).toBe(true);
      const b = await updateDocBySlug(root, {
        slug: SLUG,
        content: docB,
        attachedBy: 'agent-b',
        baseVersionUid,
      });
      if (!b.ok) throw new Error(`stale writer B failed: ${JSON.stringify(b)}`);
      const { getCleoDirAbsolute } = await import('../../paths.js');
      const blobText = async (versionUid: string): Promise<string> => {
        const version = await getConduitAttachmentVersion(root, versionUid);
        return readFileSync(
          join(getCleoDirAbsolute(root), 'attachments', 'sha256', version?.storageKey ?? ''),
          'utf-8',
        );
      };
      const head = await getConduitDocHead(root, docUid);
      const conflicts = b.result.sectionConflicts ?? [];
      return {
        headText: await blobText(head?.headVersionUid ?? ''),
        conflictIds: conflicts.map((c) => c.sectionId),
        incomingText: conflicts[0] ? await blobText(conflicts[0].incomingVersionUid) : null,
      };
    } finally {
      closeDb();
      delete process.env['CLEO_DIR'];
      await rm(root, { recursive: true, force: true });
    }
  }

  it('F3 (T13835): A inserts a section and lands; stale B edits another section; both survive', async () => {
    const inserted = '## Inserted\n\ninserted by A';
    const docA = joinSections([S0_TEXT, S1_BASE, inserted, S2_TEXT]);
    const docB = joinSections([S0_TEXT, S1_BASE, `${S2_TEXT}${TAIL_B}`]);
    const out = await staleBaseRun(BASE_DOC, docA, docB);
    expect(out.conflictIds).toEqual([]);
    expect(out.headText).toBe(joinSections([S0_TEXT, S1_BASE, inserted, `${S2_TEXT}${TAIL_B}`]));
  });

  it('F2 (T13836): A inserts a duplicate heading at the top; stale B appends to the second; no Notes section is lost', async () => {
    const v1 = joinSections([S0_TEXT, '## Notes\n\nfirst', '## Notes\n\nsecond']);
    const docA = joinSections([
      S0_TEXT,
      '## Notes\n\ntop',
      '## Notes\n\nfirst',
      '## Notes\n\nsecond',
    ]);
    const docB = joinSections([S0_TEXT, '## Notes\n\nfirst', `## Notes\n\nsecond${TAIL_B}`]);
    const out = await staleBaseRun(v1, docA, docB);
    // Every Notes section is kept and B's line never lands under the wrong
    // one: the re-numbered family is a named conflict, and B's edit survives
    // verbatim in its own version row.
    expect(out.headText).toBe(docA);
    expect(out.conflictIds).toEqual(['h-notes']);
    expect(out.incomingText).toBe(docB);
  });
});
