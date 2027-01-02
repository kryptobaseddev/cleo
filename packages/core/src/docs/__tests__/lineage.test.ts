/**
 * T14110 — a doc's lineage: what it serves, what it replaced, what replaced
 * it, and the current doc at the end of its supersession chain. `docs fetch`
 * carries it, so a superseded doc points at the doc to read instead.
 *
 * @task T14110
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlobAttachment } from '@cleocode/contracts';
import type { SearchBrainCompactResult } from '@cleocode/contracts/memory/search.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drainWarnings } from '../../output.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { writeBlobStoreBytesSync } from '../../store/blob-keep.js';
import { closeDb, getNativeDb } from '../../store/sqlite.js';
import { createDocsReadModel } from '../docs-read-model.js';
import { updateDocBySlug } from '../docs-update.js';
import { buildDocsFetchResult } from '../fetch-result.js';
import { runLegacyDocMigration } from '../legacy-doc-migration.js';
import {
  attachCurrentDocs,
  currentDocsForTask,
  findCurrentDocs,
  readDocLineage,
  supersededDecisionsOf,
} from '../lineage.js';
import { readDoc } from '../read-doc.js';
import { supersedeDoc } from '../supersede.js';

describe('T14110 — doc lineage', () => {
  let projectRoot: string;
  let prevCleoDir: string | undefined;
  let prevCwd: string;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'cleo-lineage-'));
    mkdirSync(join(projectRoot, '.cleo'), { recursive: true });
    mkdirSync(join(projectRoot, '.git'), { recursive: true });
    prevCleoDir = process.env['CLEO_DIR'];
    process.env['CLEO_DIR'] = join(projectRoot, '.cleo');
    prevCwd = process.cwd();
    process.chdir(projectRoot);
  });

  afterEach(() => {
    closeDb();
    process.chdir(prevCwd);
    if (prevCleoDir === undefined) delete process.env['CLEO_DIR'];
    else process.env['CLEO_DIR'] = prevCleoDir;
    rmSync(projectRoot, { recursive: true, force: true });
  });

  async function seed(slug: string, body: string, owner: string): Promise<void> {
    const bytes = Buffer.from(body, 'utf-8');
    const blob: Omit<BlobAttachment, 'sha256'> = {
      kind: 'blob',
      storageKey: '',
      mime: 'text/markdown',
      size: bytes.byteLength,
    };
    await createAttachmentStore().put(bytes, blob, 'task', owner, 'test', projectRoot, {
      slug,
      type: 'plan',
    });
  }

  it('resolves an exact slug even without indexable words and follows its replacement', async () => {
    await seed('a-b', '# Checkpoint', 'T101');
    const { memoryFind } = await import('../../memory/engine-compat.js');
    const params = { query: 'a-b', tables: ['docs'], compact: true, limit: 1 };
    expect(await memoryFind(params, projectRoot)).toMatchObject({
      success: true,
      data: { results: [{ id: 'a-b', _next: { fetch: 'cleo docs fetch a-b' } }] },
    });
    await seed('current-checkpoint', '# Current', 'T101');
    await supersedeDoc(projectRoot, { oldSlug: 'a-b', newSlug: 'current-checkpoint' });
    const hits = await findCurrentDocs(projectRoot, 'a-b', 1);
    expect(hits).toMatchObject([{ id: 'current-checkpoint', replaces: 'a-b' }]);
    expect(hits[0]).not.toHaveProperty('partial');
    const { searchAllProjectDocs } = await import('../docs-ops.js');
    const result = await searchAllProjectDocs('a-b', { projectRoot, limit: 1 });
    expect(result.hits).toMatchObject([{ slug: 'current-checkpoint', snippet: '# Current' }]);
  });

  it('finds restored text without the legacy attachment tree', async () => {
    await seed('x-y', '# Restored content', 'T102');
    const dir = join(projectRoot, '.cleo');
    const [row] = await createAttachmentStore().listAllInProject(projectRoot);
    if (!row) throw new Error('Missing seeded document');
    writeBlobStoreBytesSync(dir, row.metadata.sha256, Buffer.from('# Restored content'));
    rmSync(join(dir, 'attachments', 'keep'), { recursive: true, force: true });
    rmSync(join(dir, 'attachments', 'sha256'), { recursive: true, force: true });
    const { searchAllProjectDocs } = await import('../docs-ops.js');
    const search = await searchAllProjectDocs('x-y', { projectRoot, limit: 1 });
    expect(search.hits).toMatchObject([{ slug: 'x-y', snippet: '# Restored content' }]);
    expect(await findCurrentDocs(projectRoot, 'x-y', 1)).toMatchObject([{ id: 'x-y' }]);
  });

  it('follows a supersession chain to the current doc and lists the tasks served', async () => {
    await seed('plan-draft', '# Draft\n\nfor T100\n', 'T100');
    await seed('plan-revised', '# Revised\n', 'T100');
    await seed('plan', '# Plan\n\nalso serves T200\n', 'T100');
    await supersedeDoc(projectRoot, { oldSlug: 'plan-draft', newSlug: 'plan-revised' });
    await supersedeDoc(projectRoot, { oldSlug: 'plan-revised', newSlug: 'plan' });

    expect(await readDocLineage(projectRoot, 'plan-draft')).toEqual({
      lifecycleStatus: 'superseded',
      supersedes: null,
      supersededBy: 'plan-revised',
      predecessors: [],
      currentSlug: 'plan',
      servesTasks: ['T100'],
    });
    expect(await readDocLineage(projectRoot, 'plan')).toMatchObject({
      supersedes: 'plan-revised',
      supersededBy: null,
      predecessors: ['plan-revised'],
      currentSlug: 'plan',
      servesTasks: ['T100', 'T200'],
    });
    expect(await readDocLineage(projectRoot, 'no-such-doc')).toBeNull();
  });

  it('after a successor is removed no doc is current, and the replaced one names it (T16409)', async () => {
    await seed('old-guide', '# Old guide\n', 'T300');
    await seed('guide', '# Guide\n', 'T300');
    await supersedeDoc(projectRoot, { oldSlug: 'old-guide', newSlug: 'guide' });
    const store = createAttachmentStore();
    const guide = (await store.findBySlug('guide', projectRoot))?.metadata.id ?? '';
    const native = getNativeDb(projectRoot);
    if (!native) throw new Error('expected a native handle');
    await runLegacyDocMigration({ projectRoot, db: native, cwd: projectRoot });
    expect(await store.deref(guide, 'task', 'T300', projectRoot)).toEqual({ status: 'removed' });
    expect(await readDocLineage(projectRoot, 'old-guide')).toMatchObject({
      lifecycleStatus: 'superseded',
      successorRemoved: 'guide',
    });
    expect(await currentDocsForTask(projectRoot, 'T300')).toEqual([]);
    expect((await readDoc('old-guide', { projectRoot })).frontmatter).toMatchObject({
      supersededBy: 'guide',
      successorRemoved: 'guide',
    });
  });

  it('removing a successor without version history keeps the replaced doc superseded (T16409)', async () => {
    await seed('old-guide', '# Old guide\n', 'T300');
    await seed('guide', '# Guide\n', 'T300');
    await supersedeDoc(projectRoot, { oldSlug: 'old-guide', newSlug: 'guide' });
    const store = createAttachmentStore();
    const guide = (await store.findBySlug('guide', projectRoot))?.metadata.id ?? '';
    drainWarnings();
    expect(await store.deref(guide, 'task', 'T300', projectRoot)).toEqual({ status: 'removed' });
    const lost = drainWarnings()?.find((w) => w.code === 'W_DOC_SUCCESSOR_UNNAMED');
    expect(lost?.message).toContain("superseded by the removed 'guide'");
    expect(await readDocLineage(projectRoot, 'old-guide')).toMatchObject({
      lifecycleStatus: 'superseded',
      supersededBy: null,
      noCurrentDoc: true,
    });
    expect(await currentDocsForTask(projectRoot, 'T300')).toEqual([]);

    // The step the warning names works.
    await seed('handbook', '# Handbook\n', 'T300');
    const named = await updateDocBySlug(projectRoot, {
      slug: 'old-guide',
      status: 'superseded',
      supersededBy: 'handbook',
    });
    expect(named.ok, JSON.stringify(named)).toBe(true);
    const lineage = await readDocLineage(projectRoot, 'old-guide');
    expect(lineage).toMatchObject({ currentSlug: 'handbook' });
    expect(lineage).not.toHaveProperty('noCurrentDoc');
  });

  it.each([
    'with',
    'without',
  ])('with foreign keys on, a successor %s version history is removed whole or not at all (T16409)', async (history) => {
    await seed('old-guide', '# Old guide\n', 'T300');
    await seed('guide', '# Guide\n', 'T300');
    await supersedeDoc(projectRoot, { oldSlug: 'old-guide', newSlug: 'guide' });
    const native = getNativeDb(projectRoot);
    if (!native) throw new Error('expected a native handle');
    if (history === 'with')
      await runLegacyDocMigration({ projectRoot, db: native, cwd: projectRoot });
    expect(native.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    const store = createAttachmentStore();
    const guide = (await store.findBySlug('guide', projectRoot))?.metadata.id ?? '';
    const state = () =>
      ['docs_attachments', 'docs_attachment_refs', 'conduit_attachments', 'docs_wikilinks'].map(
        (table) => native.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
      );
    const unnamed = () =>
      (drainWarnings() ?? []).filter((w) => w.code === 'W_DOC_SUCCESSOR_UNNAMED');

    // The delete is the last write of the transaction: everything before it is undone.
    const before = state();
    unnamed();
    native.exec(`CREATE TRIGGER refuse_delete BEFORE DELETE ON docs_attachments
      BEGIN SELECT RAISE(ABORT, 'delete fault'); END`);
    await expect(store.deref(guide, 'task', 'T300', projectRoot)).rejects.toThrow();
    expect(state()).toEqual(before);
    expect(unnamed()).toEqual([]);
    native.exec('DROP TRIGGER refuse_delete');

    expect(await store.deref(guide, 'task', 'T300', projectRoot)).toEqual({ status: 'removed' });
    expect(native.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    const messages = unnamed().map((w) => w.message);
    if (history === 'with') expect(messages).toEqual([]);
    else
      expect(messages).toEqual([
        expect.stringMatching(
          /^'old-guide' stays superseded by the removed 'guide'.*link.*is lost/,
        ),
      ]);
    const doc = await createDocsReadModel(projectRoot).resolveLatest('old-guide');
    if (!doc) throw new Error('expected the replaced doc');
    const fetched = await buildDocsFetchResult({ doc, content: '# Old guide\n', projectRoot });
    expect(fetched.lineage).toMatchObject({ lifecycleStatus: 'superseded', noCurrentDoc: true });
    expect(await currentDocsForTask(projectRoot, 'T300')).toEqual([]);
  });

  it('the janitor reports a superseded doc without its file and never makes it current (T16409)', async () => {
    await seed('old-guide', '# Old guide\n', 'T300');
    await seed('guide', '# Guide\n', 'T300');
    await supersedeDoc(projectRoot, { oldSlug: 'old-guide', newSlug: 'guide' });
    const store = createAttachmentStore();
    const old = (await store.findBySlug('old-guide', projectRoot))?.metadata.id ?? '';
    const guide = (await store.findBySlug('guide', projectRoot))?.metadata.id ?? '';
    expect(await store.deref(guide, 'task', 'T300', projectRoot)).toEqual({ status: 'removed' });
    for (const tree of ['blobs', 'attachments'])
      rmSync(join(projectRoot, '.cleo', tree), { recursive: true, force: true });

    const { repairAttachmentStore } = await import('../../store/attachment-repair.js');
    const report = await repairAttachmentStore({ cwd: projectRoot });
    expect(report).toMatchObject({
      rowsWithoutFilesCount: 0,
      supersededRowsWithoutFilesCount: 1,
      actions: [{ kind: 'keep-superseded-row-without-file', attachmentId: old }],
    });
    expect(await readDocLineage(projectRoot, 'old-guide')).toMatchObject({
      lifecycleStatus: 'superseded',
      noCurrentDoc: true,
    });
    expect(await currentDocsForTask(projectRoot, 'T300')).toEqual([]);
  });

  it('docs fetch of a superseded doc points at the current doc', async () => {
    await seed('old-guide', '# Old guide\n', 'T300');
    await seed('guide', '# Guide\n', 'T300');
    await supersedeDoc(projectRoot, { oldSlug: 'old-guide', newSlug: 'guide' });

    const model = createDocsReadModel(projectRoot);
    const doc = await model.resolveLatest('old-guide');
    expect(doc).not.toBeNull();
    if (!doc) return;
    const fetched = await buildDocsFetchResult({ doc, content: '# Old guide\n', projectRoot });
    expect(fetched.lineage).toMatchObject({
      lifecycleStatus: 'superseded',
      supersededBy: 'guide',
      currentSlug: 'guide',
    });
  });

  it('memory search attaches current docs for decisions and named tasks, never superseded ones', async () => {
    await seed('old-guide', '# Old guide\n', 'T300');
    await seed('guide', '# Guide\n', 'T300');
    await supersedeDoc(projectRoot, { oldSlug: 'old-guide', newSlug: 'guide' });
    const { storeDecision } = await import('../../memory/decisions.js');
    const decision = await storeDecision(projectRoot, {
      type: 'technical',
      decision: 'Guides live under docs/guide',
      rationale: 'One home per kind keeps docs findable.',
      confidence: 'high',
      confirmationState: 'accepted',
    });
    const { linkDecisionToAdr } = await import('../../store/decision-adr-links.js');
    await linkDecisionToAdr(projectRoot, { decisionId: decision.id, adrSlug: 'old-guide' });

    expect(await currentDocsForTask(projectRoot, 'T300')).toEqual(['guide']);
    const result: SearchBrainCompactResult = {
      results: [{ id: decision.id, type: 'decision', title: 'Guides', date: '2026-10-29' }],
      total: 1,
      tokensEstimated: 10,
    };
    await attachCurrentDocs(projectRoot, 'guides for T300', result);
    expect(result.results[0]?.docs).toEqual(['guide']);
    expect(result.taskDocs).toEqual([{ taskId: 'T300', docs: ['guide'] }]);
  });

  it('compact memory skips named-task attachments even when no records match', async ({
    onTestFinished,
  }) => {
    await seed('guide', '# Guide\n', 'T300');
    const { memoryFind } = await import('../../memory/engine-compat.js');
    const attach = vi.spyOn(await import('../lineage.js'), 'attachCurrentDocs');
    onTestFinished(() => attach.mockRestore());
    const params = { query: 'T300', tables: ['observations'] };
    const compact = await memoryFind({ ...params, compact: true }, projectRoot);
    expect(compact.success).toBe(true);
    expect(compact.data).not.toHaveProperty('taskDocs');
    expect(attach).not.toHaveBeenCalled();
    const full = await memoryFind(params, projectRoot);
    expect(full.data).toMatchObject({ taskDocs: [{ taskId: 'T300', docs: ['guide'] }] });
    expect(attach).toHaveBeenCalledOnce();
  });

  it('compact memory keeps ranked docs and decision fetch commands without reading attachments', async ({
    onTestFinished,
  }) => {
    await seed('guide', '# Quasar retention\n', 'T300');
    const { storeDecision } = await import('../../memory/decisions.js');
    const decision = await storeDecision(projectRoot, {
      type: 'technical',
      decision: 'Quasar retention rules',
      rationale: 'Keep the guide available.',
      confidence: 'high',
      confirmationState: 'accepted',
    });
    const { linkDecisionToAdr } = await import('../../store/decision-adr-links.js');
    await linkDecisionToAdr(projectRoot, { decisionId: decision.id, adrSlug: 'guide' });
    const { memoryFind } = await import('../../memory/engine-compat.js');
    const attach = vi.spyOn(await import('../lineage.js'), 'attachCurrentDocs');
    onTestFinished(() => attach.mockRestore());
    const params = { query: 'quasar', tables: ['decisions', 'docs'] };
    const compact = await memoryFind({ ...params, compact: true }, projectRoot);
    expect(compact.success).toBe(true);
    const hits = (compact.data as SearchBrainCompactResult).results;
    expect(hits).toContainEqual(expect.objectContaining({ type: 'doc', id: 'guide' }));
    const hit = hits.find((row) => row.id === decision.id);
    expect(hit?._next?.fetch).toContain(decision.id);
    expect(hit).not.toHaveProperty('docs');
    expect(attach).not.toHaveBeenCalled();
    const full = await memoryFind(params, projectRoot);
    const enriched = (full.data as SearchBrainCompactResult).results;
    expect(enriched.map((row) => row.id)).toEqual(hits.map((row) => row.id));
    expect(enriched.find((row) => row.id === decision.id)?.docs).toEqual(['guide']);
    expect(attach).toHaveBeenCalledOnce();
  });

  it('memory find --docs returns current docs only, a superseded match surfacing its current doc (T14152)', async () => {
    await seed('retention-old', '# Retention\n\nbackup retention keeps ten snapshots\n', 'T400');
    await seed('retention', '# Retention\n\nbackup retention keeps twenty snapshots\n', 'T400');
    await seed('unrelated', '# Kanban\n\nboard columns and swimlanes\n', 'T401');
    await supersedeDoc(projectRoot, { oldSlug: 'retention-old', newSlug: 'retention' });

    const docs = await findCurrentDocs(projectRoot, 'backup retention snapshots');
    const ids = docs.map((h) => h.id);
    expect(ids).toContain('retention');
    expect(ids).not.toContain('retention-old');
    expect(new Set(ids).size).toBe(ids.length);
    for (const hit of docs) {
      expect(hit.type).toBe('doc');
      expect(hit._next?.['fetch']).toBe(`cleo docs fetch ${hit.id}`);
    }
    const scores = docs.map((h) => h.rrfScore ?? 0);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));

    const { memoryFind } = await import('../../memory/engine-compat.js');
    const docsOnly = await memoryFind(
      { query: 'backup retention snapshots', tables: ['docs'] },
      projectRoot,
    );
    expect(docsOnly.success).toBe(true);
    const onlyHits = (docsOnly.data as SearchBrainCompactResult).results;
    expect(onlyHits.every((h) => h.type === 'doc')).toBe(true);
    expect(onlyHits.map((h) => h.id)).not.toContain('retention-old');

    const { storeDecision } = await import('../../memory/decisions.js');
    await storeDecision(projectRoot, {
      type: 'technical',
      decision: 'Backup retention keeps twenty snapshots',
      rationale: 'Ten snapshots lost a week of history.',
      confidence: 'high',
      confirmationState: 'accepted',
    });
    const mixed = await memoryFind(
      { query: 'backup retention snapshots', tables: ['decisions', 'docs'] },
      projectRoot,
    );
    expect(mixed.success).toBe(true);
    const hits = (mixed.data as SearchBrainCompactResult).results;
    expect(hits.some((h) => h.type === 'decision')).toBe(true);
    expect(hits.some((h) => h.type === 'doc' && h.id === 'retention')).toBe(true);
    if (hits.every((h) => h.rrfScore !== undefined)) {
      const fused = hits.map((h) => h.rrfScore ?? 0);
      expect(fused).toEqual([...fused].sort((a, b) => b - a));
    }

    const bad = await memoryFind({ query: 'x', tables: ['wiki'] }, projectRoot);
    expect(bad.success).toBe(false);
  });

  it('a match only on a superseded doc names it in replaces (T14152)', async () => {
    await seed('cadence-v1', '# Cadence\n\nweekly merge freeze on fridays\n', 'T500');
    await seed('cadence', '# Cadence\n\nPRs merge serially once CI is green\n', 'T500');
    await supersedeDoc(projectRoot, { oldSlug: 'cadence-v1', newSlug: 'cadence' });

    const docs = await findCurrentDocs(projectRoot, 'weekly merge freeze fridays');
    const hit = docs.find((h) => h.id === 'cadence');
    expect(hit).toBeDefined();
    expect(docs.map((h) => h.id)).not.toContain('cadence-v1');
    expect(hit?.replaces).toBe('cadence-v1');
  });

  it('derives the decisions a doc supersedes from its linked decisions', async () => {
    const { storeDecision } = await import('../../memory/decisions.js');
    const older = await storeDecision(projectRoot, {
      type: 'technical',
      decision: 'Plans live under docs/plans',
      rationale: 'The first layout.',
      confidence: 'medium',
      confirmationState: 'accepted',
    });
    const newer = await storeDecision(projectRoot, {
      type: 'technical',
      decision: 'Plans live under docs/plan',
      rationale: 'Singular kind folders (T14107).',
      confidence: 'high',
      confirmationState: 'accepted',
      supersedes: older.id,
    });
    expect(await supersededDecisionsOf(projectRoot, [newer.id])).toEqual([older.id]);
  });
});
