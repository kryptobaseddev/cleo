/**
 * `cleo docs doctor` — diagnostics, dry-run purity, repairs, backup gate — T13447.
 *
 * Isolated temp `.cleo/` per test, seeded through the canonical
 * `createAttachmentStore` write path (same harness as
 * docs-update-docversion.test.ts). The backup receipt is a plain temp file —
 * the module only checks existence + mtime freshness.
 *
 * @task T13447 (Epic T13340 / Saga T13339)
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tempDir: string;

/** Seed a slugged blob doc through the canonical write path. */
async function seedSlug(slug: string, content: string): Promise<void> {
  const { createAttachmentStore } = await import('../../store/attachment-store.js');
  const store = createAttachmentStore();
  await store.put(
    Buffer.from(content, 'utf-8'),
    { kind: 'blob', storageKey: '', mime: 'text/markdown', size: Buffer.byteLength(content) },
    'task',
    'T9999',
    'docs-doctor-test',
    undefined,
    { slug, type: 'note' },
  );
}

/** Seed a `local-file` row pointing at `path` through the canonical write path. */
async function seedLocalFile(slug: string, path: string): Promise<void> {
  const { createAttachmentStore } = await import('../../store/attachment-store.js');
  const store = createAttachmentStore();
  // Distinct bytes per row: the store dedupes on sha256, so identical
  // content would collapse two local-file seeds onto one attachments row.
  const bytes = Buffer.from(`# pointer ${slug}\n`, 'utf-8');
  await store.put(
    bytes,
    { kind: 'local-file', path, mime: 'text/markdown', size: bytes.length },
    'task',
    'T9999',
    'docs-doctor-test',
    undefined,
    { slug, type: 'note' },
  );
}

/** Read one row by slug straight from the store. */
async function rowBySlug(slug: string) {
  const { eq } = await import('drizzle-orm');
  const { getDb } = await import('../../store/sqlite.js');
  const { attachments } = await import('../../store/tasks-schema.js');
  const db = await getDb(tempDir);
  return db.select().from(attachments).where(eq(attachments.slug, slug)).get();
}

/**
 * Remove the blob-store mirror for `content` — since T13653 the canonical
 * put() mirrors bytes into `.cleo/blobs/blobs/`, so tests that exercise
 * UNMIGRATED rows must delete the mirror to simulate a pre-mirror write.
 */
function removeBlobMirror(content: string): void {
  const sha = createHash('sha256').update(content).digest('hex');
  rmSync(join(tempDir, '.cleo', 'blobs', 'blobs', sha), { force: true });
}

/** Patch arbitrary columns on the slugged row (test scaffolding). */
async function patchRow(slug: string, patch: Record<string, unknown>): Promise<void> {
  const { eq } = await import('drizzle-orm');
  const { getDb } = await import('../../store/sqlite.js');
  const { attachments } = await import('../../store/tasks-schema.js');
  const db = await getDb(tempDir);
  await db.update(attachments).set(patch).where(eq(attachments.slug, slug)).run();
  // A seeded doc has its identity (T14288); every writer mirrors the row's
  // metadata onto it, and so does this raw patch.
  const row = await db
    .select({ id: attachments.id })
    .from(attachments)
    .where(eq(attachments.slug, slug))
    .get();
  const { mirrorConduitDocMeta } = await import('../../store/conduit-doc-history.js');
  if (row) await mirrorConduitDocMeta(tempDir, { rowId: row.id });
}

/** Write one docs-versioning audit line for `slug` with `revisions` entries. */
function writeAuditLine(slug: string, revisions: number): void {
  const auditDir = join(tempDir, '.cleo', 'audit');
  mkdirSync(auditDir, { recursive: true });
  const now = new Date().toISOString();
  const entry = {
    op: 'docs.update',
    slug,
    firstAt: now,
    lastAt: now,
    revisions: Array.from({ length: revisions }, (_, i) => ({
      ts: now,
      previousSha256: `prev${i}`,
      sha256: `next${i}`,
      changed: true,
      lifecycleStatus: 'draft',
      attachedBy: 'docs-doctor-test',
    })),
  };
  writeFileSync(join(auditDir, 'docs-versioning.jsonl'), `${JSON.stringify(entry)}\n`);
}

/** A fresh backup receipt (plain file — the module only stats its mtime). */
function makeReceipt(): string {
  const receipt = join(tempDir, 'backup-receipt.json');
  writeFileSync(receipt, JSON.stringify({ backupId: 'test' }));
  return receipt;
}

/** A backup receipt whose mtime is one hour old. */
function makeStaleReceipt(): string {
  const receipt = makeReceipt();
  const old = new Date(Date.now() - 60 * 60 * 1000);
  utimesSync(receipt, old, old);
  return receipt;
}

async function doctor(
  opts: {
    apply?: boolean;
    repair?: boolean;
    olderThanDays?: number;
    receipt?: string;
    only?: string[];
  } = {},
) {
  const { runDocsDoctor } = await import('../doctor.js');
  return runDocsDoctor(tempDir, {
    ...(opts.apply !== undefined ? { apply: opts.apply } : {}),
    ...(opts.only !== undefined ? { only: opts.only } : {}),
    ...(opts.repair !== undefined ? { repair: opts.repair } : {}),
    ...(opts.olderThanDays !== undefined ? { olderThanDays: opts.olderThanDays } : {}),
    ...(opts.receipt !== undefined ? { backupReceiptPath: opts.receipt } : {}),
  });
}

function diagnostic(report: { diagnostics: ReadonlyArray<{ kind: string }> }, kind: string) {
  const found = report.diagnostics.find((d) => d.kind === kind);
  expect(found, `diagnostic '${kind}' missing from report`).toBeDefined();
  if (!found) throw new Error('unreachable');
  return found;
}

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'cleo-docs-doctor-'));
  process.env['CLEO_DIR'] = join(tempDir, '.cleo');
  const { closeDb } = await import('../../store/sqlite.js');
  closeDb();
});

afterEach(async () => {
  const { closeDb } = await import('../../store/sqlite.js');
  closeDb();
  delete process.env['CLEO_DIR'];
  await rm(tempDir, { recursive: true, force: true });
});

describe('runDocsDoctor — diagnostics (T13447)', () => {
  it('flags local-file rows whose path is missing or inside a tmp dir', async () => {
    await seedLocalFile('gone-doc', join(tempDir, 'deleted', 'gone.md'));
    const tmpFile = join(tempDir, 'lives-in-tmp.md');
    writeFileSync(tmpFile, '# here\n');
    await seedLocalFile('tmp-doc', tmpFile);
    // An existing file outside any worktree/tmp dir is NOT dangling.
    await seedLocalFile('ok-doc', join(process.cwd(), 'package.json'));

    const res = await doctor();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const diag = diagnostic(res.report, 'dangling-pointers');
    expect(diag.count).toBe(2);
    const reasons = diag.items.map((i) => `${String(i['slug'])}:${String(i['reason'])}`).sort();
    expect(reasons).toEqual(['gone-doc:missing', 'tmp-doc:tmp']);
  });

  it('flags doc-version-skew when docVersion trails the audit log (revisions + 1)', async () => {
    await seedSlug('skew-doc', '# Doc\n\nv1.\n');
    writeAuditLine('skew-doc', 2); // expected docVersion = 2 + 1 = 3; stored = 1

    const res = await doctor();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const diag = diagnostic(res.report, 'doc-version-skew');
    expect(diag.count).toBe(1);
    expect(diag.items[0]).toMatchObject({ slug: 'skew-doc', docVersion: 1, expected: 3 });
  });

  it('flags empty-provenance on slugged text docs with retrievable content', async () => {
    await seedSlug('prov-doc', '# Note\n\nSee T12345 for the details.\n');
    // Simulate a pre-T13357 legacy row: the write path now derives provenance
    // on put, so NULL the columns back out to get the historical shape.
    await patchRow('prov-doc', { topics: null, relatedTasks: null });

    const res = await doctor();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const diag = diagnostic(res.report, 'empty-provenance');
    expect(diag.count).toBe(1);
    expect(diag.items[0]).toMatchObject({ slug: 'prov-doc' });
  });

  it('flags wikilinks-drift when expected topic edges are absent from docs_wikilinks', async () => {
    await seedSlug('wik-a', '# A\n');
    await seedSlug('wik-b', '# B\n');
    await patchRow('wik-a', { topics: JSON.stringify(['shared']) });
    await patchRow('wik-b', { topics: JSON.stringify(['shared']) });

    const res = await doctor();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const diag = diagnostic(res.report, 'wikilinks-drift');
    expect(diag.count).toBe(2); // wik-a→wik-b and wik-b→wik-a topic edges
  });

  it('reports legacy store surfaces that still exist on disk', async () => {
    mkdirSync(join(tempDir, '.cleo', 'attachments', 'sha256'), { recursive: true });
    writeFileSync(join(tempDir, '.cleo', 'attachments', 'index.db'), '');
    writeFileSync(join(tempDir, '.cleo', 'docs-publications.json'), '{}');

    const res = await doctor();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const diag = diagnostic(res.report, 'legacy-store-present');
    expect(diag.count).toBe(3);
  });

  it('legacy-blob-coverage: error when a content-bearing row has no blob-store counterpart (T13362 AC2)', async () => {
    // store.put mirrors into the blob store since T13653; delete the mirror
    // to simulate a pre-migration (unmigrated) row.
    await seedSlug('unmigrated-doc', '# Not migrated\n');
    removeBlobMirror('# Not migrated\n');

    const res = await doctor();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const diag = diagnostic(res.report, 'legacy-blob-coverage');
    expect(diag.severity).toBe('error');
    expect(diag.count).toBe(1);
    expect(diag.items[0]).toMatchObject({ slug: 'unmigrated-doc' });
  });

  it('legacy-blob-coverage: clean when every content-bearing row has a blob-store counterpart (T13362 AC2)', async () => {
    const content = '# Migrated\n';
    await seedSlug('migrated-doc', content);
    const { createHash } = await import('node:crypto');
    const sha = createHash('sha256').update(content).digest('hex');
    const blobDir = join(tempDir, '.cleo', 'blobs', 'blobs');
    mkdirSync(blobDir, { recursive: true });
    writeFileSync(join(blobDir, sha), content);

    const res = await doctor();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const diag = diagnostic(res.report, 'legacy-blob-coverage');
    expect(diag.severity).toBe('info');
    expect(diag.count).toBe(0);
  });

  it('flags stale drafts past the --older-than-days threshold', async () => {
    await seedSlug('old-draft', '# Old\n');
    const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    await patchRow('old-draft', { createdAt: fortyDaysAgo });

    const res = await doctor();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(diagnostic(res.report, 'stale-drafts').count).toBe(1);

    const lenient = await doctor({ olderThanDays: 60 });
    expect(lenient.ok).toBe(true);
    if (!lenient.ok) return;
    expect(diagnostic(lenient.report, 'stale-drafts').count).toBe(0);
  });
});

describe('runDocsDoctor — dry-run purity (T13447)', () => {
  it('reports the repair plan but writes nothing', async () => {
    await seedSlug('dry-doc', '# Doc\n\nReferences T54321.\n');
    // Legacy-row shape (pre-T13357): the write path derived these on put.
    await patchRow('dry-doc', { topics: null, relatedTasks: null });
    writeAuditLine('dry-doc', 1); // expected 2, stored 1 → skew
    await seedLocalFile('dry-gone', join(tempDir, 'deleted', 'gone.md'));

    const res = await doctor();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.report.applied).toBe(false);
    expect(res.report.repairs.length).toBeGreaterThan(0);
    expect(res.report.repairs.every((r) => r.applied === false)).toBe(true);

    const row = await rowBySlug('dry-doc');
    expect(row?.docVersion).toBe(1);
    expect(row?.relatedTasks).toBeNull();
    expect(row?.topics).toBeNull();
    const gone = await rowBySlug('dry-gone');
    expect(gone?.lifecycleStatus).toBe('draft');
  });
});

describe('runDocsDoctor — apply (T13447)', () => {
  it('repairs doc-version-skew, backfills empty provenance, archives missing local-file rows', async () => {
    await seedSlug('fix-skew', '# Doc\n\nv1.\n');
    writeAuditLine('fix-skew', 2); // expected 3
    await seedSlug('fix-prov', '# Note\n\nSee T12345 and T67890.\n');
    // Legacy-row shape (pre-T13357): the write path derived these on put.
    await patchRow('fix-prov', { topics: null, relatedTasks: null });
    await seedLocalFile('fix-gone', join(tempDir, 'deleted', 'gone.md'));

    const res = await doctor({ apply: true, receipt: makeReceipt() });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.report.applied).toBe(true);
    expect(res.report.backupReceiptPath).not.toBeNull();

    const skew = await rowBySlug('fix-skew');
    expect(skew?.docVersion).toBe(3);
    const prov = await rowBySlug('fix-prov');
    expect(prov?.relatedTasks).toBe(JSON.stringify(['T12345', 'T67890']));
    expect(prov?.topics).toBeNull(); // no labels → JSON-or-null policy keeps NULL
    const gone = await rowBySlug('fix-gone');
    expect(gone?.lifecycleStatus).toBe('archived');

    const actions = res.report.repairs.map((r) => `${r.kind}:${r.action}`).sort();
    // The seeds are mirrored into the blob store at put time (T13653), so no
    // legacy-blob-coverage backfill entries are planned. Every slugged put now
    // gives its doc an identity (T14288), so fix-skew's two audit revisions
    // with no version rows are a history gap the doctor backfills.
    expect(actions).toEqual([
      'conduit-history-gaps:backfill-conduit-versions',
      'dangling-pointers:archive-dangling',
      'doc-version-skew:set-doc-version',
      // Two provenance rows: fix-prov derived links (applied), fix-skew had
      // nothing derivable (planned-but-noop entry).
      'empty-provenance:backfill-provenance',
      'empty-provenance:backfill-provenance',
      // Chained after the applied backfill: the derived edge set changes even
      // though the pre-repair drift was zero (T13561).
      'wikilinks-drift:rebuild-wikilinks',
    ]);
    const provRepairs = res.report.repairs.filter((r) => r.kind === 'empty-provenance');
    expect(provRepairs.filter((r) => r.applied)).toHaveLength(1);
  });

  it('apply envelope diagnostics reflect POST-repair state (T13560)', async () => {
    await seedSlug('post-skew', '# Doc\n\nSee T99999.\n');
    writeAuditLine('post-skew', 1); // expected 2, stored 1 → skew
    await seedSlug('post-prov', '# Note\n\nSee T12345.\n');
    // Legacy-row shape (pre-T13357): the write path derived these on put.
    await patchRow('post-prov', { topics: null, relatedTasks: null });
    await seedLocalFile('post-gone', join(tempDir, 'deleted', 'gone.md'));

    const res = await doctor({ apply: true, receipt: makeReceipt() });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // The archived/skewed/backfilled offenders must NOT echo in the apply
    // envelope's diagnostics — they describe the state AFTER the repairs.
    expect(diagnostic(res.report, 'dangling-pointers').count).toBe(0);
    expect(diagnostic(res.report, 'doc-version-skew').count).toBe(0);
    expect(diagnostic(res.report, 'empty-provenance').count).toBe(0);
    expect(diagnostic(res.report, 'wikilinks-drift').count).toBe(0);
    expect(res.report.summary).toContain('finding(s) remain post-repair');

    // And the envelope must agree with a follow-up dry run on the live store.
    const followUp = await doctor();
    expect(followUp.ok).toBe(true);
    if (!followUp.ok) return;
    for (const d of res.report.diagnostics) {
      expect(diagnostic(followUp.report, d.kind).count).toBe(d.count);
    }
  });

  it('backfill-provenance also writes docs_wikilinks edges (T13561)', async () => {
    await seedSlug('wl-doc', '# Note\n\nSee T55555 for the details.\n');
    // Simulate the pre-T13357 legacy state: columns empty AND no edge rows,
    // so the pre-repair wikilinks-drift is zero while the backfill changes
    // the derived edge set.
    await patchRow('wl-doc', { topics: null, relatedTasks: null });
    const { eq } = await import('drizzle-orm');
    const { getDb } = await import('../../store/sqlite.js');
    const { docsWikilinks } = await import('../../store/schema/attachments.js');
    const db = await getDb(tempDir);
    await db.delete(docsWikilinks).where(eq(docsWikilinks.fromSlug, 'wl-doc')).run();

    const pre = await doctor();
    expect(pre.ok).toBe(true);
    if (!pre.ok) return;
    expect(diagnostic(pre.report, 'wikilinks-drift').count).toBe(0);

    const res = await doctor({ apply: true, receipt: makeReceipt() });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(
      res.report.repairs.some(
        (r) => r.kind === 'wikilinks-drift' && r.action === 'rebuild-wikilinks' && r.applied,
      ),
    ).toBe(true);

    const edges = await db
      .select()
      .from(docsWikilinks)
      .where(eq(docsWikilinks.fromSlug, 'wl-doc'))
      .all();
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({ toSlug: 'T55555', relation: 'related-task' });

    // Re-run: the drift the backfill created is fully repaired.
    const post = await doctor();
    expect(post.ok).toBe(true);
    if (!post.ok) return;
    expect(diagnostic(post.report, 'wikilinks-drift').count).toBe(0);
  });

  it('excludes archived rows from the dangling-pointers count (T13562a)', async () => {
    await seedLocalFile('archived-gone', join(tempDir, 'deleted', 'gone.md'));
    await seedLocalFile('live-gone', join(tempDir, 'deleted', 'gone-2.md'));
    await patchRow('archived-gone', { lifecycleStatus: 'archived' });

    const res = await doctor();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(diagnostic(res.report, 'dangling-pointers').count).toBe(1);
    expect(res.report.repairs.filter((r) => r.kind === 'dangling-pointers')).toHaveLength(1);

    // Post-apply the archived offender stays excluded — the count drops to
    // zero instead of echoing the pre-repair 2.
    const applied = await doctor({ apply: true, receipt: makeReceipt() });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(diagnostic(applied.report, 'dangling-pointers').count).toBe(0);
  });

  it('clears the stale legacy path on blob rows whose content is alive (T13562b)', async () => {
    await seedSlug('blob-stale', '# Blob doc\n\nBody.\n');
    const row = await rowBySlug('blob-stale');
    expect(row).toBeDefined();
    // Inject the legacy shape: a blob payload carrying a stale source path
    // (e.g. a Linux path recorded on another machine).
    const payload = {
      ...(JSON.parse(row?.attachmentJson ?? '{}') as Record<string, unknown>),
      path: '/mnt/projects/other/deleted.md',
    };
    await patchRow('blob-stale', { attachmentJson: JSON.stringify(payload) });

    const res = await doctor({ apply: true, receipt: makeReceipt() });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const clears = res.report.repairs.filter(
      (r) => r.kind === 'dangling-pointers' && r.action === 'clear-stale-path',
    );
    expect(clears).toHaveLength(1);
    expect(clears[0]?.applied).toBe(true);
    expect(diagnostic(res.report, 'dangling-pointers').count).toBe(0);

    const fixed = await rowBySlug('blob-stale');
    const fixedPayload = JSON.parse(fixed?.attachmentJson ?? '{}') as Record<string, unknown>;
    expect(fixedPayload['path']).toBeUndefined();
    expect(fixedPayload['kind']).toBe('blob');
    // Re-point, not archive — the doc stays live.
    expect(fixed?.lifecycleStatus).toBe('draft');
  });

  it('plans no re-point repair for a blob row whose content is gone (T13562b)', async () => {
    await seedSlug('blob-dead', '# Dead blob\n\nBody.\n');
    const row = await rowBySlug('blob-dead');
    const payload = {
      ...(JSON.parse(row?.attachmentJson ?? '{}') as Record<string, unknown>),
      path: '/mnt/projects/other/deleted.md',
    };
    await patchRow('blob-dead', { attachmentJson: JSON.stringify(payload) });
    // Remove the bytes from the content-addressed store (primary + keep-link).
    const { getDb } = await import('../../store/sqlite.js');
    const db = await getDb(tempDir);
    const sha = (await rowBySlug('blob-dead'))?.sha256 ?? '';
    const { rmSync, existsSync } = await import('node:fs');
    for (const p of [
      join(tempDir, '.cleo', 'attachments', 'sha256', sha.slice(0, 2), `${sha.slice(2)}.md`),
      join(tempDir, '.cleo', 'attachments', 'keep', sha.slice(0, 2), sha.slice(2)),
    ]) {
      if (existsSync(p)) rmSync(p);
    }
    void db;

    const res = await doctor();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(diagnostic(res.report, 'dangling-pointers').count).toBe(1);
    expect(
      res.report.repairs.some(
        (r) => r.kind === 'dangling-pointers' && r.action === 'clear-stale-path',
      ),
    ).toBe(false);
  });

  it('rebuilds docs_wikilinks when edges drifted', async () => {
    await seedSlug('rel-a', '# A\n');
    await seedSlug('rel-b', '# B\n');
    await patchRow('rel-a', { topics: JSON.stringify(['shared']) });
    await patchRow('rel-b', { topics: JSON.stringify(['shared']) });

    const res = await doctor({ apply: true, receipt: makeReceipt() });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.report.repairs.some((r) => r.kind === 'wikilinks-drift' && r.applied)).toBe(true);

    const { eq } = await import('drizzle-orm');
    const { getDb } = await import('../../store/sqlite.js');
    const { docsWikilinks } = await import('../../store/schema/attachments.js');
    const db = await getDb(tempDir);
    const edges = await db
      .select()
      .from(docsWikilinks)
      .where(eq(docsWikilinks.fromSlug, 'rel-a'))
      .all();
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({ toSlug: 'rel-b', relation: 'topic' });
  });

  it('leaves an existing (but ephemeral) local-file row untouched', async () => {
    const tmpFile = join(tempDir, 'still-here.md');
    writeFileSync(tmpFile, '# here\n');
    await seedLocalFile('fix-tmp', tmpFile);

    const res = await doctor({ apply: true, receipt: makeReceipt() });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // Reported as dangling, but no archive repair was planned or applied —
    // content capture for existing files is T13360's scope.
    expect(diagnostic(res.report, 'dangling-pointers').count).toBe(1);
    expect(res.report.repairs.some((r) => r.kind === 'dangling-pointers')).toBe(false);
    const row = await rowBySlug('fix-tmp');
    expect(row?.lifecycleStatus).toBe('draft');
  });
});

describe('runDocsDoctor — backup gate (T13447)', () => {
  it('refuses apply without a backup receipt', async () => {
    await seedSlug('gate-doc', '# Doc\n');
    const res = await doctor({ apply: true });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('E_DOCS_DOCTOR_BACKUP_REQUIRED');
  });

  it('refuses apply with a receipt older than 10 minutes', async () => {
    await seedSlug('gate-stale', '# Doc\n');
    const res = await doctor({ apply: true, receipt: makeStaleReceipt() });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('E_DOCS_DOCTOR_BACKUP_STALE');
  });

  it('refuses apply when the receipt path does not exist', async () => {
    const res = await doctor({
      apply: true,
      receipt: join(tempDir, 'no-such-receipt.json'),
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('E_DOCS_DOCTOR_BACKUP_REQUIRED');
  });
});

describe('runDocsDoctor — legacy-blob-coverage backfill (T13653)', () => {
  /** True when the blob store holds a file for `content`'s sha256. */
  function blobStoreHas(content: string): boolean {
    const sha = createHash('sha256').update(content).digest('hex');
    return existsSync(join(tempDir, '.cleo', 'blobs', 'blobs', sha));
  }

  it('dry run plans the backfill but writes nothing', async () => {
    await seedSlug('plan-doc', '# Plan only\n');
    removeBlobMirror('# Plan only\n');

    const res = await doctor();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const planned = res.report.repairs.filter(
      (r) => r.kind === 'legacy-blob-coverage' && r.action === 'backfill-blob-bytes',
    );
    expect(planned).toHaveLength(1);
    expect(planned[0]?.applied).toBe(false);
    expect(blobStoreHas('# Plan only\n')).toBe(false);
    // Coverage still errors pre-repair.
    expect(diagnostic(res.report, 'legacy-blob-coverage').count).toBe(1);
  });

  it('--repair mirrors hash-verified legacy bytes into the blob store', async () => {
    const content = '# Unmigrated\n\nReadable after repair.\n';
    await seedSlug('repair-doc', content);
    removeBlobMirror(content); // simulate a pre-mirror write
    expect(blobStoreHas(content)).toBe(false);

    const receipt = makeReceipt();
    const res = await doctor({ repair: true, receipt });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.report.applied).toBe(true);
    expect(blobStoreHas(content)).toBe(true);
    // The rollback point is named in a receipt field the backup byte cap reads (T14278).
    const { DOCS_DOCTOR_REPAIR_AUDIT_FILE } = await import('../doctor.js');
    const lines = readFileSync(join(tempDir, DOCS_DOCTOR_REPAIR_AUDIT_FILE), 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { op: string; backupReceiptPath: string | null });
    expect(lines).toEqual([
      expect.objectContaining({ op: 'docs.doctor.repair', backupReceiptPath: receipt }),
    ]);
    // Post-repair envelope: the coverage diagnostic is clean …
    expect(diagnostic(res.report, 'legacy-blob-coverage').count).toBe(0);
    // … and a follow-up dry run agrees.
    const followUp = await doctor();
    expect(followUp.ok).toBe(true);
    if (!followUp.ok) return;
    expect(diagnostic(followUp.report, 'legacy-blob-coverage').count).toBe(0);
  });

  it('fetches every original byte after repairing a mix of legacy and current docs (T13653)', async () => {
    const { createDocsReadModel } = await import('../docs-read-model.js');
    const { buildDocsFetchResult } = await import('../fetch-result.js');
    const originals = new Map([
      ['guide', '\uFEFF# Résumé\r\n[[decision]]\r\n'],
      ['decision', '# Decision\n\n保留 🌱\n'],
      ['current', '# Current\n\nNo final newline'],
    ]);
    for (const [slug, content] of originals) {
      await seedSlug(slug, content);
      if (slug !== 'current') removeBlobMirror(content);
    }
    const repair = await doctor({ repair: true, receipt: makeReceipt() });
    expect(repair.ok).toBe(true);
    if (!repair.ok) return;
    expect(
      repair.report.repairs.filter((r) => r.action === 'backfill-blob-bytes' && r.applied),
    ).toHaveLength(2);
    expect(diagnostic(repair.report, 'legacy-blob-coverage').count).toBe(0);

    // Fetch can heal a missing blob. Prove repair itself succeeded before the first read.
    for (const content of originals.values()) expect(blobStoreHas(content)).toBe(true);
    const model = createDocsReadModel(tempDir);
    try {
      for (const [slug, original] of originals) {
        const result = await model.fetchDecoded(slug);
        expect(result.ok, slug).toBe(true);
        if (!result.ok) return;
        const fetched = await buildDocsFetchResult({
          doc: result.doc,
          content: result.content,
          projectRoot: tempDir,
        });
        expect(fetched.metadata.sha256, slug).toBe(
          createHash('sha256').update(original).digest('hex'),
        );
        expect(fetched.sizeBytes, slug).toBe(Buffer.byteLength(original));
        expect(fetched.content, slug).toBe(original);
      }
    } finally {
      model.close();
    }
  });

  it('--repair is idempotent: a second run backfills nothing', async () => {
    const content = '# Idempotent\n';
    await seedSlug('idem-doc', content);
    removeBlobMirror(content); // simulate a pre-mirror write
    const first = await doctor({ repair: true, receipt: makeReceipt() });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(blobStoreHas(content)).toBe(true);

    const second = await doctor({ repair: true, receipt: makeReceipt() });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.report.repairs.filter((r) => r.kind === 'legacy-blob-coverage')).toHaveLength(0);
  });

  it('--repair refuses to run without a fresh backup receipt', async () => {
    await seedSlug('gate-repair', '# Doc\n');
    const res = await doctor({ repair: true });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('E_DOCS_DOCTOR_BACKUP_REQUIRED');
  });

  it('--repair runs ONLY the backfill: dangling rows are not archived', async () => {
    const content = '# Coverage only\n';
    await seedSlug('cov-doc', content);
    removeBlobMirror(content); // simulate a pre-mirror write
    await seedLocalFile('dangling-stays', join(tempDir, 'deleted', 'gone.md'));

    const res = await doctor({ repair: true, receipt: makeReceipt() });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // Only legacy-blob-coverage actions in the repair list — and at least
    // one (the cov-doc backfill actually ran).
    expect(res.report.repairs.length).toBeGreaterThan(0);
    expect(res.report.repairs.every((r) => r.kind === 'legacy-blob-coverage')).toBe(true);
    // Backfill happened …
    expect(blobStoreHas(content)).toBe(true);
    // … but the dangling row is untouched.
    const row = await rowBySlug('dangling-stays');
    expect(row?.lifecycleStatus).toBe('draft');
    expect(diagnostic(res.report, 'dangling-pointers').count).toBe(1);
  });

  it('skips (never writes) legacy bytes that fail SHA-256 verification', async () => {
    const content = '# Tampered\n';
    await seedSlug('tamper-doc', content);
    removeBlobMirror(content); // the mirror would otherwise satisfy coverage
    const row = await rowBySlug('tamper-doc');
    const sha = row?.sha256 ?? '';
    const legacyPath = join(
      tempDir,
      '.cleo',
      'attachments',
      'sha256',
      sha.slice(0, 2),
      `${sha.slice(2)}.md`,
    );
    // Corrupt the legacy bytes — the recorded hash no longer matches.
    writeFileSync(legacyPath, '# Tampered by someone else\n');

    const res = await doctor({ repair: true, receipt: makeReceipt() });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(blobStoreHas(content)).toBe(false);
    expect(diagnostic(res.report, 'legacy-blob-coverage').count).toBe(1);
    const backfill = res.report.repairs.find((r) => r.kind === 'legacy-blob-coverage');
    expect(backfill?.detail).toContain('SKIPPED');
    expect(backfill?.detail).toContain('SHA-256');
  });

  it('reports (and skips) shas whose legacy bytes are gone', async () => {
    const content = '# Bytes gone\n';
    await seedSlug('gone-bytes', content);
    removeBlobMirror(content); // the mirror would otherwise satisfy coverage
    const row = await rowBySlug('gone-bytes');
    const sha = row?.sha256 ?? '';
    const { rmSync } = await import('node:fs');
    // Primary AND keep-link — either alone still backfills (keep fallback).
    rmSync(join(tempDir, '.cleo', 'attachments', 'sha256', sha.slice(0, 2), `${sha.slice(2)}.md`));
    rmSync(join(tempDir, '.cleo', 'attachments', 'keep', sha.slice(0, 2), sha.slice(2)), {
      force: true,
    });

    const res = await doctor({ repair: true, receipt: makeReceipt() });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(blobStoreHas(content)).toBe(false);
    expect(diagnostic(res.report, 'legacy-blob-coverage').count).toBe(1);
    const backfill = res.report.repairs.find((r) => r.kind === 'legacy-blob-coverage');
    expect(backfill?.detail).toContain('no legacy bytes found');
  });

  it('refuses --apply --repair together with a named error and writes nothing (T13654)', async () => {
    const content = '# Flag conflict\n';
    await seedSlug('flag-doc', content);
    removeBlobMirror(content); // a backfill would otherwise land
    const before = (await rowBySlug('flag-doc'))?.lifecycleStatus;

    const res = await doctor({ apply: true, repair: true, receipt: makeReceipt() });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('E_DOCS_DOCTOR_FLAG_CONFLICT');
    // Refusal happens before ANY mutation: no backfill, no repairs.
    expect(blobStoreHas(content)).toBe(false);
    expect((await rowBySlug('flag-doc'))?.lifecycleStatus).toBe(before);
  });

  it('replaces a truncated existing blob-store target from the verified source (T13654)', async () => {
    const content = '# Interrupted write\n';
    await seedSlug('trunc-doc', content);
    const row = await rowBySlug('trunc-doc');
    const sha = row?.sha256 ?? '';
    // Simulate the crash the tmp-then-rename fix prevents: a truncated file
    // already sits at the final content address.
    const target = join(tempDir, '.cleo', 'blobs', 'blobs', sha);
    writeFileSync(target, content.slice(0, 5));

    const res = await doctor({ repair: true, receipt: makeReceipt() });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(readFileSync(target, 'utf-8')).toBe(content);
    expect(diagnostic(res.report, 'legacy-blob-coverage').count).toBe(0);
    // No tmp file left behind.
    expect(
      readdirSync(join(tempDir, '.cleo', 'blobs', 'blobs')).filter((n) => n.includes('.tmp')),
    ).toEqual([]);
  });
});

describe('backfillBlobStoreBytes crash-safety (T13654)', () => {
  /** Seed a legacy source file for `content` and return its sha + path. */
  function seedLegacySource(content: string): { sha: string; sourcePath: string } {
    const sha = createHash('sha256').update(content).digest('hex');
    const sourcePath = join(tempDir, '.cleo', 'attachments', 'sha256', sha.slice(0, 2), 'src.md');
    mkdirSync(dirname(sourcePath), { recursive: true });
    writeFileSync(sourcePath, content);
    return { sha, sourcePath };
  }

  const targetOf = (sha: string) => join(tempDir, '.cleo', 'blobs', 'blobs', sha);

  it('writes via tmp-then-rename and leaves no tmp file', async () => {
    const { backfillBlobStoreBytes } = await import('../../store/blob-keep.js');
    const content = '# Clean write\n';
    const { sha, sourcePath } = seedLegacySource(content);

    const outcome = await backfillBlobStoreBytes(join(tempDir, '.cleo'), sha, sourcePath);

    expect(outcome).toBe('written');
    expect(readFileSync(targetOf(sha), 'utf-8')).toBe(content);
    expect(
      readdirSync(join(tempDir, '.cleo', 'blobs', 'blobs')).filter((n) => n.includes('.tmp')),
    ).toEqual([]);
  });

  it('returns present and leaves a verified existing target untouched', async () => {
    const { backfillBlobStoreBytes } = await import('../../store/blob-keep.js');
    const content = '# Already good\n';
    const { sha, sourcePath } = seedLegacySource(content);
    mkdirSync(dirname(targetOf(sha)), { recursive: true });
    writeFileSync(targetOf(sha), content);

    const outcome = await backfillBlobStoreBytes(join(tempDir, '.cleo'), sha, sourcePath);

    expect(outcome).toBe('present');
    expect(readFileSync(targetOf(sha), 'utf-8')).toBe(content);
  });

  it('replaces a corrupt existing target and returns written', async () => {
    const { backfillBlobStoreBytes } = await import('../../store/blob-keep.js');
    const content = '# Corrupt target\n';
    const { sha, sourcePath } = seedLegacySource(content);
    mkdirSync(dirname(targetOf(sha)), { recursive: true });
    writeFileSync(targetOf(sha), 'truncated');

    const outcome = await backfillBlobStoreBytes(join(tempDir, '.cleo'), sha, sourcePath);

    expect(outcome).toBe('written');
    expect(readFileSync(targetOf(sha), 'utf-8')).toBe(content);
    // The corrupt bytes are gone — no unhealable 'corrupt blob' state remains.
    expect(
      createHash('sha256')
        .update(readFileSync(targetOf(sha)))
        .digest('hex'),
    ).toBe(sha);
  });

  it('still refuses unverified source bytes even when no target exists', async () => {
    const { backfillBlobStoreBytes } = await import('../../store/blob-keep.js');
    const content = '# Untrusted\n';
    const sha = createHash('sha256').update(content).digest('hex');
    const sourcePath = join(tempDir, '.cleo', 'attachments', 'sha256', sha.slice(0, 2), 'src.md');
    mkdirSync(dirname(sourcePath), { recursive: true });
    writeFileSync(sourcePath, '# tampered\n');

    const outcome = await backfillBlobStoreBytes(join(tempDir, '.cleo'), sha, sourcePath);

    expect(outcome).toBe('unverified');
    expect(existsSync(targetOf(sha))).toBe(false);
  });
});

describe('runDocsDoctor — publication-ledger-drift (T14117)', () => {
  const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
  const PRUNE_AUDIT = (): string =>
    join(tempDir, '.cleo', 'audit', 'docs-publications-prune.jsonl');

  /** Run git in the temp project with a fixed identity. */
  function git(...args: string[]): void {
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: tempDir,
      stdio: 'ignore',
    });
  }

  /** Record one ledger row through the canonical accessor. */
  async function publish(
    blobName: string,
    publishedPath: string,
    lastBlobSha: string,
    ownerId = 'T9999',
  ) {
    const { upsertDocsPublication } = await import('../publications-store.js');
    await upsertDocsPublication(tempDir, {
      ownerId,
      blobName,
      publishedPath,
      lastBlobSha,
    });
  }

  async function ledgerPaths(): Promise<string[]> {
    const { readDocsPublications } = await import('../publications-store.js');
    return (await readDocsPublications(tempDir)).map((r) => r.publishedPath).sort();
  }

  /** Path of a mirror inside a (never-created) worktree under this device's worktrees root. */
  async function deadWorktreeMirror(): Promise<string> {
    const { getCleoWorktreesRoot } = await import('@cleocode/paths');
    return relative(tempDir, join(getCleoWorktreesRoot(), 'feedface', 'T1', 'docs', 'wt.md'));
  }

  /**
   * Seed a git project (branch main tracks docs/on-main.md; the checked-out
   * branch `other` deleted it) and six ledger rows whose blob an attachments
   * row still holds, except `orphan.md`, which is the only reference to its blob.
   */
  async function seedLedger(): Promise<{ deadWorktree: string; absolute: string }> {
    git('init', '-q', '-b', 'main');
    mkdirSync(join(tempDir, 'docs'), { recursive: true });
    // The default branch tracks the published bytes; the checked-out branch
    // dropped the file. Status reads main's copy (T14135), so the row is
    // in-sync and never reaches the prune at all.
    writeFileSync(join(tempDir, 'docs', 'on-main.md'), '# published\n');
    git('add', 'docs/on-main.md');
    git('commit', '-q', '-m', 'seed');
    git('checkout', '-q', '-b', 'other');
    git('rm', '-q', 'docs/on-main.md');
    git('commit', '-q', '-m', 'drop on this branch');

    await seedSlug('published-doc', '# published\n');
    const held = sha('# published\n');
    const deadWorktree = await deadWorktreeMirror();
    const absolute = join(tmpdir(), 'another-device', 'docs', 'abs.md');
    await publish('foreign.md', '../gone-worktree/docs/foreign.md', held);
    await publish('abs.md', absolute, held);
    await publish('wt.md', deadWorktree, held);
    await publish('removed.md', 'docs/removed.md', held);
    await publish('on-main.md', 'docs/on-main.md', held);
    await publish('orphan.md', 'docs/orphan.md', sha('only the ledger knows me\n'));
    // `git rm` of the only tracked file in docs/ removed the directory itself.
    mkdirSync(join(tempDir, 'docs'), { recursive: true });
    writeFileSync(join(tempDir, 'docs', 'edited.md'), '# edited by hand\n');
    await publish('edited.md', 'docs/edited.md', held);
    return { deadWorktree, absolute };
  }

  it('prunes only provably gone rows; foreign and absolute paths are report-only, a default-branch copy is in sync', async () => {
    const { deadWorktree, absolute } = await seedLedger();
    const result = await doctor();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const diag = diagnostic(result.report, 'publication-ledger-drift');
    expect(diag.count).toBe(6);
    expect(diag.severity).toBe('warn');
    const proposed = Object.fromEntries(diag.items.map((i) => [i['publishedPath'], i['proposed']]));
    expect(proposed).toEqual({
      '../gone-worktree/docs/foreign.md': 'report-only',
      [absolute]: 'report-only',
      [deadWorktree]: 'prune-publication',
      'docs/removed.md': 'prune-publication',
      'docs/orphan.md': 'republish-or-prune',
      'docs/edited.md': 'reconcile-edit',
    });
  });

  it('dry run plans the prune but deletes no ledger row and writes no audit', async () => {
    await seedLedger();
    const before = await ledgerPaths();
    const result = await doctor();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const prunes = result.report.repairs.filter((r) => r.action === 'prune-publication');
    expect(prunes).toHaveLength(2);
    expect(prunes.every((r) => !r.applied)).toBe(true);
    expect(await ledgerPaths()).toEqual(before);
    expect(existsSync(PRUNE_AUDIT())).toBe(false);
  });

  it('apply prunes only the provably gone, protected rows and audits each one first', async () => {
    const { deadWorktree, absolute } = await seedLedger();
    const result = await doctor({ apply: true, receipt: makeReceipt() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(await ledgerPaths()).toEqual(
      [
        '../gone-worktree/docs/foreign.md',
        absolute,
        'docs/edited.md',
        'docs/on-main.md',
        'docs/orphan.md',
      ].sort(),
    );
    const audit = readFileSync(PRUNE_AUDIT(), 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { op: string; record: { publishedPath: string } });
    expect(audit.map((a) => a.record.publishedPath).sort()).toEqual(
      ['docs/removed.md', deadWorktree].sort(),
    );
    expect(audit.every((a) => a.op === 'docs.doctor.prune-publication')).toBe(true);
    expect(diagnostic(result.report, 'publication-ledger-drift').count).toBe(4);
  });

  it('a missing relative mirror outside a git checkout is never pruned', async () => {
    await seedSlug('published-doc', '# published\n');
    await publish('removed.md', 'docs/removed.md', sha('# published\n'));
    const result = await doctor({ apply: true, receipt: makeReceipt() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(await ledgerPaths()).toEqual(['docs/removed.md']);
    expect(existsSync(PRUNE_AUDIT())).toBe(false);
  });

  /** Write a mirror file under docs/ in the temp project. */
  function mirror(name: string, text: string): void {
    mkdirSync(join(tempDir, 'docs'), { recursive: true });
    writeFileSync(join(tempDir, 'docs', name), text);
  }

  async function ledgerBlobNames(): Promise<string[]> {
    const { readDocsPublications } = await import('../publications-store.js');
    return (await readDocsPublications(tempDir)).map((r) => r.blobName).sort();
  }

  it('prunes an older row superseded by a newer in-sync row of the same owner and path (T14504)', async () => {
    await seedSlug('published-doc', '# published\n');
    await seedSlug('renamed', '# current\n');
    mirror('renamed.md', '# current\n');
    await publish('renamed.md', 'docs/renamed.md', sha('# published\n'));
    await publish('renamed', 'docs/renamed.md', sha('# current\n'));
    const result = await doctor({ apply: true, receipt: makeReceipt() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(await ledgerBlobNames()).toEqual(['renamed']);
    expect(readFileSync(PRUNE_AUDIT(), 'utf-8').trim().split('\n')).toHaveLength(1);
  });

  it('never prunes a row whose store head moved past its last publish (T14504)', async () => {
    // Both rows published blob A; then the renamed doc's head moved to B with
    // no republish. The old row matches disk A, but the renamed row is the
    // ACTIVE one: B is a pending publication, not a superseded row.
    await seedSlug('published-doc', '# published\n');
    mirror('renamed.md', '# published\n');
    await publish('renamed', 'docs/renamed.md', sha('# published\n'));
    await publish('renamed.md', 'docs/renamed.md', sha('# published\n'));
    const { CleoBlobStore } = await import('../../store/llmtxt-blob-adapter.js');
    const blobs = new CleoBlobStore({ projectRoot: tempDir });
    await blobs.open();
    try {
      await blobs.attach('T9999', 'renamed', new TextEncoder().encode('# B\n'), 'text/markdown');
    } finally {
      await blobs.close();
    }
    const result = await doctor({ apply: true, receipt: makeReceipt() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(await ledgerBlobNames()).toEqual(['renamed', 'renamed.md']);
    expect(existsSync(PRUNE_AUDIT())).toBe(false);
    const active = result.report.repairs.find((r) => r.detail.includes('store head moved on'));
    expect(active?.action).toBe('republish');
  });

  it('keeps a row whose canonical head moved through updateDocBySlug, whatever the manifest says (T14504)', async () => {
    // The ledger and blob manifest still name A0 for 'moving'; a newer row
    // publishes A in sync at the same path. The doc's canonical head moved to
    // B through the SDK update path, so 'moving' has a pending publication.
    await seedSlug('moving', '# A0\n');
    mirror('moving.md', '# A\n');
    await publish('moving', 'docs/moving.md', sha('# A0\n'));
    await publish('moving.md', 'docs/moving.md', sha('# A\n'));
    const { updateDocBySlug } = await import('../docs-update.js');
    const updated = await updateDocBySlug(tempDir, { slug: 'moving', content: '# B\n' });
    expect(updated.ok).toBe(true);
    const { resolveDocRef } = await import('../slug-rename.js');
    expect((await resolveDocRef(tempDir, 'moving', { quiet: true }))?.sha256).toBe(sha('# B\n'));
    const result = await doctor({ apply: true, receipt: makeReceipt() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(await ledgerBlobNames()).toEqual(['moving', 'moving.md']);
    expect(existsSync(PRUNE_AUDIT())).toBe(false);
  });

  it('keeps a superseded-looking row whose doc head does not resolve (fail closed, T14504)', async () => {
    await seedSlug('published-doc', '# published\n');
    mirror('nameless.md', '# current\n');
    await publish('nameless.md', 'docs/nameless.md', sha('# published\n'));
    await publish('nameless', 'docs/nameless.md', sha('# current\n'));
    const result = await doctor({ apply: true, receipt: makeReceipt() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(await ledgerBlobNames()).toEqual(['nameless', 'nameless.md']);
    expect(existsSync(PRUNE_AUDIT())).toBe(false);
  });

  it('holds a gone row whose own blob is held when the manifest head has no survivor (T14633)', async () => {
    git('init', '-q', '-b', 'main');
    writeFileSync(join(tempDir, 'README.md'), 'seed\n');
    git('add', 'README.md');
    git('commit', '-q', '-m', 'seed');
    // The row's own blob is held by an attachments row; the doc's manifest
    // head moved to a blob nothing else references.
    await seedSlug('published-doc', '# published\n');
    await publish('removed.md', 'docs/removed.md', sha('# published\n'));
    const { CleoBlobStore } = await import('../../store/llmtxt-blob-adapter.js');
    const blobs = new CleoBlobStore({ projectRoot: tempDir });
    await blobs.open();
    try {
      await blobs.attach(
        'T9999',
        'removed.md',
        new TextEncoder().encode('# unheld head\n'),
        'text/markdown',
      );
    } finally {
      await blobs.close();
    }
    const result = await doctor({ apply: true, receipt: makeReceipt() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(await ledgerPaths()).toEqual(['docs/removed.md']);
    expect(existsSync(PRUNE_AUDIT())).toBe(false);
    const plan = result.report.repairs.find((r) => r.kind === 'publication-ledger-drift');
    expect(plan?.action).not.toBe('prune-publication');
  });

  it('two prune candidates sharing their only blob never protect each other (T14504)', async () => {
    const orphan = sha('only the ledger knows me\n');
    // Heads resolve, so both stale rows are real prune candidates.
    await seedSlug('a', '# a\n');
    await seedSlug('b', '# b\n');
    mirror('a.md', '# a\n');
    mirror('b.md', '# b\n');
    await publish('a.md', 'docs/a.md', orphan);
    await publish('b.md', 'docs/b.md', orphan);
    await publish('a', 'docs/a.md', sha('# a\n'));
    await publish('b', 'docs/b.md', sha('# b\n'));
    const result = await doctor({ apply: true, receipt: makeReceipt() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(await ledgerBlobNames()).toEqual(['a', 'a.md', 'b', 'b.md']);
    expect(existsSync(PRUNE_AUDIT())).toBe(false);
    const plans = result.report.repairs.filter((r) => r.kind === 'publication-ledger-drift');
    expect(plans.map((r) => r.action)).toEqual(['republish-or-prune', 'republish-or-prune']);
  });

  /** Seed an attachment with no slug (what an old version row looks like after an update). */
  async function seedSlugless(content: string): Promise<void> {
    const { createAttachmentStore } = await import('../../store/attachment-store.js');
    await createAttachmentStore().put(
      Buffer.from(content, 'utf-8'),
      { kind: 'blob', storageKey: '', mime: 'text/markdown', size: content.length },
      'task',
      'T9999',
      'docs-doctor-test',
      undefined,
      { type: 'note' },
    );
  }

  it('prunes a row named by an old file name once a newer same-owner row publishes a live doc there (T14108)', async () => {
    await seedSlugless('# old\n');
    await seedSlug('current', '# current\n');
    mirror('current.md', '# current\n');
    await publish('tmp-old-readme.md', 'docs/current.md', sha('# old\n'));
    await publish('current', 'docs/current.md', sha('# current\n'));
    const result = await doctor({ apply: true, receipt: makeReceipt() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(await ledgerBlobNames()).toEqual(['current']);
    expect(readFileSync(PRUNE_AUDIT(), 'utf-8').trim().split('\n')).toHaveLength(1);
  });

  it('previews and prunes only the superseded ledger row beside a verified generated export', async () => {
    await seedSlugless('# Previous\n');
    await seedSlug('chosen-doc', '# Current\n');
    const path = 'docs/chosen.md';
    await publish('previous.md', path, sha('# Previous\n'));
    const { publishDocs } = await import('../docs-ops.js');
    const exported = await publishDocs({
      projectRoot: tempDir,
      ownerId: 'T9999',
      slugOrId: 'chosen-doc',
      toPath: path,
    });
    await publish(exported.blobName, path, exported.blobSha256);
    const only = ['publication-ledger-drift'];
    const preview = await doctor({ only });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.report.repairs).toMatchObject([{ action: 'prune-publication', applied: false }]);
    expect(await ledgerBlobNames()).toHaveLength(2);
    const applied = await doctor({ only, apply: true, receipt: makeReceipt() });
    expect(applied.ok).toBe(true);
    expect(await ledgerBlobNames()).toEqual([exported.blobName]);
    expect(sha(readFileSync(exported.publishedPath, 'utf8'))).toBe(exported.sha256);
  });

  it('keeps a row held only by a slugless attachment when the live row has another owner (T14108)', async () => {
    await seedSlugless('# old\n');
    await seedSlug('current', '# current\n');
    mirror('current.md', '# current\n');
    await publish('tmp-old-readme.md', 'docs/current.md', sha('# old\n'));
    await publish('current', 'docs/current.md', sha('# current\n'), 'T8888');
    const result = await doctor({ apply: true, receipt: makeReceipt() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(await ledgerBlobNames()).toEqual(['current', 'tmp-old-readme.md']);
    expect(existsSync(PRUNE_AUDIT())).toBe(false);
  });

  it('prunes a row whose slugged blob holder never moved, against a live row of another owner (T14108)', async () => {
    await seedSlug('variant-2', '# old\n');
    await seedSlug('current', '# current\n');
    mirror('current.md', '# current\n');
    await publish('ADR-OLD-name.md', 'docs/current.md', sha('# old\n'));
    await publish('current', 'docs/current.md', sha('# current\n'), 'T8888');
    const result = await doctor({ apply: true, receipt: makeReceipt() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(await ledgerBlobNames()).toEqual(['current']);
    expect(readFileSync(PRUNE_AUDIT(), 'utf-8').trim().split('\n')).toHaveLength(1);
  });

  it('a pruned row is restorable from its audit line', async () => {
    await seedLedger();
    await doctor({ apply: true, receipt: makeReceipt() });
    const line = readFileSync(PRUNE_AUDIT(), 'utf-8').split('\n')[0];
    const { record } = JSON.parse(line ?? '') as {
      record: { ownerId: string; blobName: string; publishedPath: string; lastBlobSha: string };
    };
    await publish(record.blobName, record.publishedPath, record.lastBlobSha);
    expect(await ledgerPaths()).toContain(record.publishedPath);
  });
});

describe('runDocsDoctor — scoped apply (--only, T14174)', () => {
  /** A skewed doc, an empty-provenance doc and a dangling local-file row. */
  async function seedThreeClasses(): Promise<void> {
    await seedSlug('fix-skew', '# Doc\n\nv1.\n');
    writeAuditLine('fix-skew', 2); // expected docVersion 3
    await seedSlug('fix-prov', '# Note\n\nSee T12345 and T67890.\n');
    await patchRow('fix-prov', { topics: null, relatedTasks: null });
    await seedLocalFile('fix-gone', join(tempDir, 'deleted', 'gone.md'));
  }

  it('dry run lists per-class counts for every class when unscoped', async () => {
    await seedThreeClasses();
    const res = await doctor();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.report.only).toBeNull();
    expect(res.report.repairCounts).toMatchObject({
      'dangling-pointers': { planned: 1, applied: 0 },
      'doc-version-skew': { planned: 1, applied: 0 },
      'empty-provenance': { planned: 2, applied: 0 },
      'wikilinks-drift': { planned: 1, applied: 0 },
    });
  });

  it('a scoped dry run plans only that class; diagnostics still cover every class', async () => {
    await seedThreeClasses();
    const res = await doctor({ only: ['doc-version-skew'] });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.report.only).toEqual(['doc-version-skew']);
    expect(new Set(res.report.repairs.map((r) => r.kind))).toEqual(new Set(['doc-version-skew']));
    expect(res.report.repairCounts).toEqual({ 'doc-version-skew': { planned: 1, applied: 0 } });
    expect(diagnostic(res.report, 'dangling-pointers').count).toBe(1);
    expect(res.report.summary).toMatch(/\(only: doc-version-skew\)/);
  });

  it('a scoped apply writes only its class and leaves the others untouched', async () => {
    await seedThreeClasses();
    const res = await doctor({ apply: true, receipt: makeReceipt(), only: ['doc-version-skew'] });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect((await rowBySlug('fix-skew'))?.docVersion).toBe(3);
    const prov = await rowBySlug('fix-prov');
    expect(prov?.relatedTasks).toBeNull();
    expect((await rowBySlug('fix-gone'))?.lifecycleStatus).not.toBe('archived');
    expect(res.report.repairCounts).toEqual({ 'doc-version-skew': { planned: 1, applied: 1 } });
    // Post-repair diagnostics: the untouched classes still report.
    expect(diagnostic(res.report, 'dangling-pointers').count).toBe(1);
    expect(diagnostic(res.report, 'doc-version-skew').count).toBe(0);
  });

  it('a scoped apply still requires a fresh backup receipt', async () => {
    await seedThreeClasses();
    const res = await doctor({ apply: true, only: ['doc-version-skew'] });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('E_DOCS_DOCTOR_BACKUP_REQUIRED');
    expect((await rowBySlug('fix-skew'))?.docVersion).not.toBe(3);
  });

  it('refuses an unknown class with the list of valid classes, and --only with --repair', async () => {
    const unknown = await doctor({ only: ['ledger-prune'] });
    expect(unknown.ok).toBe(false);
    if (unknown.ok) return;
    expect(unknown.error.code).toBe('E_DOCS_DOCTOR_UNKNOWN_CLASS');
    expect(unknown.error.message).toMatch(/ledger-prune/);
    expect(unknown.error.message).toMatch(/publication-ledger-drift/);
    const conflict = await doctor({
      repair: true,
      receipt: makeReceipt(),
      only: ['dangling-pointers'],
    });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('E_DOCS_DOCTOR_FLAG_CONFLICT');
  });
});

/** The parts of gate 14's checker (`scripts/lint-injection-commands.mjs`) this suite uses. */
interface CommandGate {
  loadRegistry(
    neededSubs: ReadonlySet<string>,
    root: string,
  ): ReadonlyMap<string, ReadonlySet<string>>;
  findViolations(
    text: string,
    registry: ReadonlyMap<string, ReadonlySet<string>>,
  ): ReadonlyArray<{ reason: string }>;
  extractInvocationsWithFlags(
    text: string,
  ): ReadonlyArray<{ verb: string; sub: string | null; flags: readonly string[] }>;
  extractRegistryParamFlags(
    registrySource: string,
    gateway: string,
    domain: string,
    operation: string,
  ): ReadonlySet<string>;
}

describe('docs doctor repair commands resolve against the CLI manifest (T14650)', () => {
  it('names a non-deprecated supersede route whose sub-command and flags exist', async () => {
    const root = fileURLToPath(new URL('../../../../../', import.meta.url));
    const gate = (await import(
      pathToFileURL(join(root, 'scripts/lint-injection-commands.mjs')).href
    )) as CommandGate;
    const { docsDoctorArchiveCommand, docsSupersedeCommand } = await import('../doctor.js');
    const supersede = docsSupersedeCommand('DUPLICATE', 'KEPT');
    const archive = docsDoctorArchiveCommand('docs/ADR-1.md', 'SLUG');
    const registry = gate.loadRegistry(new Set(['docs']), root);
    expect(gate.findViolations(`\`${supersede}\`\n\`${archive}\``, registry)).toEqual([]);

    // docs update takes its flags from the operations registry (docs.update).
    const [inv] = gate.extractInvocationsWithFlags(supersede);
    expect(inv).toMatchObject({ verb: 'docs', sub: 'update' });
    const registrySource = readFileSync(
      join(root, 'packages/contracts/src/dispatch/operations-registry.ts'),
      'utf-8',
    );
    const accepted = gate.extractRegistryParamFlags(registrySource, 'mutate', 'docs', 'update');
    for (const flag of inv?.flags ?? []) expect(accepted.has(flag)).toBe(true);

    // The command it names is not one the CLI marks deprecated.
    const docsCli = readFileSync(join(root, 'packages/cleo/src/cli/commands/docs.ts'), 'utf-8');
    const deprecated = [...docsCli.matchAll(/deprecated: '([^']+)'/g)].map((m) => m[1]);
    expect(deprecated).toContain('docs supersede');
    expect(deprecated).not.toContain('docs update');
  });
});

describe('runDocsDoctor — archive-publication (T14632)', () => {
  const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
  const OLD = '# ADR: renumbered doc\n\nbody\n';
  const CURRENT = '# ADR-2: renumbered doc\n\nbody\n';

  /**
   * A renumbered doc: the (T9999, adr.md) blob stream was published as OLD to
   * docs/ADR-1.md (now gone, tracked by no ref), then as CURRENT to
   * docs/ADR-2.md (in sync). Only the gone row references OLD.
   */
  async function seedRenumbered(adopted: boolean): Promise<void> {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: tempDir, stdio: 'ignore' });
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'seed'],
      { cwd: tempDir, stdio: 'ignore' },
    );
    if (adopted) {
      await seedSlug('adr-two', '# draft\n');
      const { updateDocBySlug } = await import('../docs-update.js');
      const updated = await updateDocBySlug(tempDir, { slug: 'adr-two', content: CURRENT });
      expect(updated.ok).toBe(true);
    } else {
      // An older build's doc: a registry row with no identity (D11279).
      const bytes = Buffer.from(CURRENT);
      const blobFile = join(tempDir, '.cleo', 'blobs', 'blobs', sha(CURRENT));
      mkdirSync(join(tempDir, '.cleo', 'blobs', 'blobs'), { recursive: true });
      writeFileSync(blobFile, bytes);
      const { getDb } = await import('../../store/sqlite.js');
      const { attachments } = await import('../../store/tasks-schema.js');
      await (await getDb(tempDir))
        .insert(attachments)
        .values({
          id: 'att-adr-two',
          sha256: sha(CURRENT),
          attachmentJson: JSON.stringify({
            kind: 'blob',
            mime: 'text/markdown',
            sha256: sha(CURRENT),
          }),
          slug: 'adr-two',
          createdAt: '2026-09-01T00:00:00.000Z',
        })
        .run();
    }
    const { CleoBlobStore } = await import('../../store/llmtxt-blob-adapter.js');
    const blobs = new CleoBlobStore({ projectRoot: tempDir });
    await blobs.open();
    try {
      await blobs.attach('T9999', 'adr.md', new TextEncoder().encode(OLD), 'text/markdown');
      await blobs.attach('T9999', 'adr.md', new TextEncoder().encode(CURRENT), 'text/markdown');
    } finally {
      await blobs.close();
    }
    mkdirSync(join(tempDir, 'docs'), { recursive: true });
    writeFileSync(join(tempDir, 'docs', 'ADR-2.md'), CURRENT);
    const { upsertDocsPublication } = await import('../publications-store.js');
    const row = { ownerId: 'T9999', blobName: 'adr.md' };
    await upsertDocsPublication(tempDir, {
      ...row,
      publishedPath: 'docs/ADR-1.md',
      lastBlobSha: sha(OLD),
    });
    await upsertDocsPublication(tempDir, {
      ...row,
      publishedPath: 'docs/ADR-2.md',
      lastBlobSha: sha(CURRENT),
    });
  }

  async function ledgerPaths(): Promise<string[]> {
    const { readDocsPublications } = await import('../publications-store.js');
    return (await readDocsPublications(tempDir)).map((r) => r.publishedPath).sort();
  }

  function ledgerPlans(report: { repairs: ReadonlyArray<{ kind: string; action: string }> }) {
    return report.repairs.filter((r) => r.kind === 'publication-ledger-drift');
  }

  it('archives an adopted doc’s only-held blob as a prior version, then prunes the row; GC keeps the blob', async () => {
    await seedRenumbered(true);
    const only = ['publication-ledger-drift'];

    const archived = await doctor({ apply: true, receipt: makeReceipt(), only });
    expect(archived.ok).toBe(true);
    if (!archived.ok) return;
    expect(ledgerPlans(archived.report)).toMatchObject([
      { action: 'archive-publication', applied: true },
    ]);
    expect(await ledgerPaths()).toEqual(['docs/ADR-1.md', 'docs/ADR-2.md']);
    const { listDocVersions } = await import('../docs-ops.js');
    const versions = await listDocVersions({ ownerId: 'adr-two', projectRoot: tempDir });
    expect(versions.versions.map((v) => v.sha256)).toContain(sha(OLD));
    const { resolveDocRef } = await import('../slug-rename.js');
    expect((await resolveDocRef(tempDir, 'adr-two', { quiet: true }))?.sha256).toBe(sha(CURRENT));

    const planned = await doctor({ only });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(ledgerPlans(planned.report).map((r) => r.action)).toEqual(['prune-publication']);

    const pruned = await doctor({ apply: true, receipt: makeReceipt(), only });
    expect(pruned.ok).toBe(true);
    if (!pruned.ok) return;
    expect(await ledgerPaths()).toEqual(['docs/ADR-2.md']);

    // Blob GC: put OLD's bytes where the sweep looks; no ledger row names them
    // any more, so only the archived conduit version can keep them.
    const { blobFilePath, readVerifiedBlobBytes } = await import('../../store/blob-keep.js');
    const cleoDir = join(tempDir, '.cleo');
    const swept = blobFilePath(cleoDir, sha(OLD), 'text/markdown');
    mkdirSync(dirname(swept), { recursive: true });
    writeFileSync(swept, OLD);
    const { repairAttachmentStore } = await import('../../store/attachment-repair.js');
    const gc = await repairAttachmentStore({ cwd: tempDir, gracePeriodMs: 0 });
    expect(gc.actions.filter((a) => a.sha256 === sha(OLD)).map((a) => a.kind)).toEqual([
      'skip-referenced-blob',
    ]);
    expect(existsSync(swept)).toBe(true);
    expect(readVerifiedBlobBytes(cleoDir, sha(OLD))?.toString('utf-8')).toBe(OLD);
  });

  it('writes no audit line when the archive import fails (T14634)', async () => {
    await seedRenumbered(true);
    const { closeDb } = await import('../../store/sqlite.js');
    closeDb();
    vi.resetModules();
    vi.doMock('../../store/conduit-doc-history.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../store/conduit-doc-history.js')>()),
      importMigratedConduitVersion: async (): Promise<never> => {
        throw new Error('injected import failure');
      },
    }));
    try {
      await expect(
        doctor({ apply: true, receipt: makeReceipt(), only: ['publication-ledger-drift'] }),
      ).rejects.toThrow('injected import failure');
    } finally {
      vi.doUnmock('../../store/conduit-doc-history.js');
      (await import('../../store/sqlite.js')).closeDb();
      vi.resetModules();
    }
    expect(existsSync(join(tempDir, '.cleo', 'audit', 'docs-publications-prune.jsonl'))).toBe(
      false,
    );
    const { listConduitHistorySha256Set } = await import('../../store/conduit-doc-history.js');
    expect((await listConduitHistorySha256Set(tempDir)).has(sha(OLD))).toBe(false);
  });

  it('refuses as ambiguous when two adopted docs hold the same head (T14634)', async () => {
    await seedRenumbered(true);
    await seedSlug('adr-copy', '# copy draft\n');
    const { updateDocBySlug } = await import('../docs-update.js');
    expect((await updateDocBySlug(tempDir, { slug: 'adr-copy', content: CURRENT })).ok).toBe(true);
    const { resolveDocRef } = await import('../slug-rename.js');
    expect((await resolveDocRef(tempDir, 'adr-copy', { quiet: true }))?.sha256).toBe(sha(CURRENT));

    const result = await doctor({
      apply: true,
      receipt: makeReceipt(),
      only: ['publication-ledger-drift'],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const [plan] = ledgerPlans(result.report);
    expect(plan).toMatchObject({ action: 'republish-or-prune', applied: false });
    expect(plan?.detail).toContain("archive target is ambiguous: docs 'adr-copy', 'adr-two'");
    expect(plan?.detail).toContain(
      'cleo docs update DUPLICATE --status superseded --superseded-by KEPT',
    );
    expect(await ledgerPaths()).toEqual(['docs/ADR-1.md', 'docs/ADR-2.md']);
    const { listConduitHistorySha256Set } = await import('../../store/conduit-doc-history.js');
    expect((await listConduitHistorySha256Set(tempDir)).has(sha(OLD))).toBe(false);

    // The named fix resolves it: mark the duplicate superseded, and the blob archives.
    const marked = await updateDocBySlug(tempDir, {
      slug: 'adr-copy',
      status: 'superseded',
      supersededBy: 'adr-two',
    });
    expect(marked.ok).toBe(true);
    const fixed = await doctor({
      apply: true,
      receipt: makeReceipt(),
      only: ['publication-ledger-drift'],
    });
    expect(fixed.ok).toBe(true);
    if (!fixed.ok) return;
    expect(ledgerPlans(fixed.report)).toMatchObject([
      { action: 'archive-publication', applied: true },
    ]);
    expect((await listConduitHistorySha256Set(tempDir)).has(sha(OLD))).toBe(true);
  });

  it('names the superseded doc and the archive route when it alone holds the head (T14650)', async () => {
    await seedRenumbered(true);
    const { updateDocBySlug } = await import('../docs-update.js');
    expect((await updateDocBySlug(tempDir, { slug: 'adr-two', status: 'superseded' })).ok).toBe(
      true,
    );
    const only = ['publication-ledger-drift'];
    const { docsDoctorArchiveCommand, docsSupersedeCommand } = await import('../doctor.js');

    const orphan = await doctor({ only });
    expect(orphan.ok).toBe(true);
    if (!orphan.ok) return;
    const [plan] = ledgerPlans(orphan.report);
    expect(plan).toMatchObject({ action: 'republish-or-prune' });
    expect(plan?.detail).toContain("doc 'adr-two' is superseded, so it takes no archive");
    expect(plan?.detail).toContain(docsSupersedeCommand('adr-two', 'SLUG'));
    expect(plan?.detail).toContain(docsDoctorArchiveCommand('docs/ADR-1.md', 'SLUG'));
  });

  it('names the successor docs update --superseded-by recorded as the archive target (T14650, T14657)', async () => {
    await seedRenumbered(true);
    // An adopted successor with its own head: it holds no publication's blob,
    // so only the superseded doc matches and the finding must name the route.
    await seedSlug('adr-three', '# draft\n');
    const { updateDocBySlug } = await import('../docs-update.js');
    const successorBody = '# ADR-3: successor\n\nbody\n';
    expect((await updateDocBySlug(tempDir, { slug: 'adr-three', content: successorBody })).ok).toBe(
      true,
    );
    // T14657: the non-deprecated route records the successor link.
    const linked = await updateDocBySlug(tempDir, {
      slug: 'adr-two',
      status: 'superseded',
      supersededBy: 'adr-three',
    });
    expect(linked.ok).toBe(true);
    const only = ['publication-ledger-drift'];
    const { docsDoctorArchiveCommand } = await import('../doctor.js');

    const planned = await doctor({ only });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const [plan] = ledgerPlans(planned.report);
    expect(plan?.detail).toContain("doc 'adr-two' is superseded");
    expect(plan?.detail).toContain(docsDoctorArchiveCommand('docs/ADR-1.md', 'adr-three'));

    // The named route archives the blob into the successor.
    const { runDocsDoctor } = await import('../doctor.js');
    const archived = await runDocsDoctor(tempDir, {
      apply: true,
      only,
      backupReceiptPath: makeReceipt(),
      archiveInto: { publishedPath: 'docs/ADR-1.md', slug: 'adr-three' },
    });
    expect(archived.ok).toBe(true);
    if (!archived.ok) return;
    expect(ledgerPlans(archived.report)).toMatchObject([
      { action: 'archive-publication', applied: true },
    ]);
    const { listConduitHistorySha256Set } = await import('../../store/conduit-doc-history.js');
    expect((await listConduitHistorySha256Set(tempDir)).has(sha(OLD))).toBe(true);
  });

  it('keeps a committed archive in the report and warns when its audit append fails (T14634)', async () => {
    await seedRenumbered(true);
    // A directory at the audit file's path makes the append fail (EISDIR).
    mkdirSync(join(tempDir, '.cleo', 'audit', 'docs-publications-prune.jsonl'), {
      recursive: true,
    });
    const { drainWarnings } = await import('../../output.js');
    drainWarnings();
    const result = await doctor({
      apply: true,
      receipt: makeReceipt(),
      only: ['publication-ledger-drift'],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ledgerPlans(result.report)).toMatchObject([
      { action: 'archive-publication', applied: true },
    ]);
    const { listConduitHistorySha256Set } = await import('../../store/conduit-doc-history.js');
    expect((await listConduitHistorySha256Set(tempDir)).has(sha(OLD))).toBe(true);
    expect(drainWarnings()?.map((w) => w.code)).toContain('W_DOCS_DOCTOR_ARCHIVE_AUDIT_FAILED');
  });

  it('gives an unadopted doc its identity on its own, then archives the blob into it (D11279)', async () => {
    await seedRenumbered(false);
    const result = await doctor({
      apply: true,
      receipt: makeReceipt(),
      only: ['publication-ledger-drift'],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ledgerPlans(result.report)).toMatchObject([
      { action: 'archive-publication', applied: true },
    ]);
    const { listConduitHistorySha256Set } = await import('../../store/conduit-doc-history.js');
    expect((await listConduitHistorySha256Set(tempDir)).has(sha(OLD))).toBe(true);
    const { resolveDocRef } = await import('../slug-rename.js');
    expect((await resolveDocRef(tempDir, 'adr-two', { quiet: true }))?.identity).toBe('uid');
  });
});
