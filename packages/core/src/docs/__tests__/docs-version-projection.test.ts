/**
 * T16080 — `docs update` and `docs supersede` project the new version into the graph.
 *
 * Only `docs add` wrote the `llmtxt` node and its `documents` edge, so a later
 * version stayed out of the graph until a backfill.
 *
 * @task T16080
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drainWarnings } from '../../output.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import type * as BackgroundOps from '../../store/background-ops.js';
import { closeAllDatabases, getNativeDb } from '../../store/sqlite.js';
import { recordNewDocIdentity, updateDocBySlug } from '../docs-update.js';
import { projectDocumentVersion } from '../projection.js';
import { renameDocSlug } from '../slug-rename.js';
import { supersedeDoc } from '../supersede.js';

// A budget no loaded shard reaches: the tests never race the 2 second default.
vi.mock('../../store/background-ops.js', async (importOriginal) => {
  const actual = await importOriginal<typeof BackgroundOps>();
  const createOperationExecutionContext: typeof actual.createOperationExecutionContext = (
    identity,
    options,
  ) =>
    actual.createOperationExecutionContext(identity, {
      ...options,
      budgetMs: 60_000,
      deadlineAt: undefined,
    });
  return { ...actual, createOperationExecutionContext };
});

const UNKNOWN = 'W_DOC_REPLACED_VERSION_UNKNOWN';
const FAILED = 'W_DOC_GRAPH_PROJECTION_FAILED';
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cleo-doc-version-projection-'));
  await mkdir(join(root, '.cleo'));
  await writeFile(
    join(root, '.cleo/project-info.json'),
    JSON.stringify({ projectId: 'fixture-project', projectRoot: root }),
  );
  process.env['CLEO_DIR'] = join(root, '.cleo');
  process.env['CLEO_HOME'] = join(root, 'global');
  process.env['CLEO_BRAIN_BYPASS_WRITER_THREAD'] = '1';
  drainWarnings();
});

afterEach(async () => {
  const { awaitBackgroundOps } = await import('../../store/background-ops.js');
  await awaitBackgroundOps();
  const { shutdownBrainWriter, _resetBrainWriterForTests } = await import(
    '../../memory/brain-writer-thread.js'
  );
  await shutdownBrainWriter();
  _resetBrainWriterForTests();
  await closeAllDatabases();
  delete process.env['CLEO_DIR'];
  delete process.env['CLEO_HOME'];
  delete process.env['CLEO_BRAIN_BYPASS_WRITER_THREAD'];
  await rm(root, { recursive: true, force: true });
});

/** Store a doc without projecting it, and return its content hash. */
async function seed(slug: string, body: string, owner = 'T123'): Promise<string> {
  const bytes = Buffer.from(body, 'utf-8');
  const stored = await createAttachmentStore().put(
    bytes,
    { kind: 'blob', storageKey: '', mime: 'text/markdown', size: bytes.length },
    'task',
    owner,
    'fixture',
    root,
    { slug, type: 'note' },
  );
  return stored.sha256;
}

/** Update a doc and return the new content hash. */
async function update(slug: string, content: string): Promise<string> {
  const res = await updateDocBySlug(root, { slug, content });
  if (!res.ok) throw new Error(res.error.message);
  return res.result.sha256;
}

/** Refuse new graph edges of the given types until the returned function is called. */
function refuseEdges(...types: string[]): () => void {
  const native = getNativeDb(root)!;
  native.exec(`CREATE TRIGGER refuse_edges BEFORE INSERT ON brain_page_edges
    WHEN NEW.edge_type IN (${types.map((type) => `'${type}'`).join(',')})
    BEGIN SELECT RAISE(ABORT, 'edge fault'); END`);
  return () => native.exec('DROP TRIGGER refuse_edges');
}

/** The `from -> to` pairs of one edge type between stored graph nodes. */
function edges(edgeType: 'documents' | 'embeds' | 'supersedes'): string[] {
  return getNativeDb(root)!
    .prepare(
      `SELECT e.from_id || ' -> ' || e.to_id AS pair FROM brain_page_edges e
       JOIN brain_page_nodes f ON f.id = e.from_id JOIN brain_page_nodes t ON t.id = e.to_id
       WHERE e.edge_type = ? ORDER BY pair`,
    )
    .all(edgeType)
    .map((row) => String(row['pair']));
}

/** How many durable projection jobs the store holds. */
const jobs = () => getNativeDb(root)!.prepare('SELECT id FROM background_jobs').all().length;

/** The label of a content node. */
const label = (sha256: string) =>
  getNativeDb(root)!
    .prepare('SELECT label FROM brain_page_nodes WHERE id = ?')
    .get(`llmtxt:${sha256}`)?.['label'];

const failures = () => (drainWarnings() ?? []).filter((warning) => warning.code === FAILED);

describe('a new document version in the graph (T16080)', () => {
  it('update links the new version to its owner and marks the earlier one as replaced', async () => {
    const v1 = await seed('spec', '# Spec\n\none\n');
    const v2 = await update('spec', '# Spec\n\ntwo\n');

    expect(failures()).toEqual([]);
    expect(edges('documents')).toEqual([`llmtxt:${v2} -> task:T123`]);
    expect(edges('supersedes')).toEqual([`llmtxt:${v2} -> llmtxt:${v1}`]);
    expect((await createAttachmentStore().get(v1, root))?.bytes.toString()).toBe('# Spec\n\none\n');
  });

  it('supersede links the successor to its owner and to the doc it replaced', async () => {
    const older = await seed('old-spec', '# Old\n');
    const newer = await seed('new-spec', '# New\n', 'T456');
    await supersedeDoc(root, { oldSlug: 'old-spec', newSlug: 'new-spec' });

    expect(failures()).toEqual([]);
    expect(edges('documents')).toEqual([`llmtxt:${newer} -> task:T456`]);
    expect(edges('supersedes')).toEqual([`llmtxt:${newer} -> llmtxt:${older}`]);
    expect([label(older), label(newer)]).toEqual(['old-spec', 'new-spec']);
  });

  it('a repeated run attempts no graph write and adds no job', async () => {
    await seed('spec', '# Spec\n\none\n');
    await update('spec', '# Spec\n\ntwo\n');
    await update('spec', '# Spec\n\nthree\n');
    const before = jobs();
    for (const table of ['brain_page_nodes', 'brain_page_edges'])
      for (const write of ['INSERT', 'UPDATE', 'DELETE'])
        getNativeDb(root)!.exec(`CREATE TRIGGER refuse_${table}_${write} BEFORE ${write} ON ${table}
          BEGIN SELECT RAISE(ABORT, 'graph write'); END`);
    await projectDocumentVersion(root, 'spec', 'fixture');

    expect(failures()).toEqual([]);
    expect(jobs()).toBe(before);
  });

  it('with autoCapture off a repeated run does not project the owner again', async () => {
    await writeFile(
      join(root, '.cleo/config.json'),
      JSON.stringify({ brain: { autoCapture: false } }),
    );
    await seed('spec', '# Spec\n\none\n');
    const v2 = await update('spec', '# Spec\n\ntwo\n');
    expect(edges('documents')).toEqual([`llmtxt:${v2} -> task:T123`]);
    expect(edges('embeds')).toEqual([]);

    const before = jobs();
    await update('spec', '# Spec\n\ntwo\n');
    expect(failures()).toEqual([]);
    expect(jobs()).toBe(before);
  });

  it('an unavailable project identity is reported, and a rerun finishes the links', async () => {
    const v1 = await seed('spec', '# Spec\n\none\n');
    const info = join(root, '.cleo/project-info.json');
    await rm(info);
    const v2 = await update('spec', '# Spec\n\ntwo\n');
    expect(failures()).toHaveLength(1);
    expect((await createAttachmentStore().findBySlug('spec', root))?.metadata.sha256).toBe(v2);

    await writeFile(info, JSON.stringify({ projectId: 'fixture-project', projectRoot: root }));
    await update('spec', '# Spec\n\ntwo\n');
    expect(failures()).toEqual([]);
    expect(edges('documents')).toEqual([`llmtxt:${v2} -> task:T123`]);
    expect(edges('supersedes')).toEqual([`llmtxt:${v2} -> llmtxt:${v1}`]);
  });

  it('a version that came back and was replaced again follows its last occurrence', async () => {
    const v1 = await seed('spec', '# Spec\n\none\n');
    const v2 = await update('spec', '# Spec\n\ntwo\n');
    await update('spec', '# Spec\n\none\n');
    const v3 = await update('spec', '# Spec\n\nthree\n');

    expect(edges('supersedes')).toEqual(
      [`llmtxt:${v1} -> llmtxt:${v2}`, `llmtxt:${v3} -> llmtxt:${v1}`].sort(),
    );
  });

  it('a doc updated before it had version history gets the unknown-version warning', async () => {
    await seed('spec', '# Spec\n');
    getNativeDb(root)!.exec("UPDATE docs_attachments SET doc_version = 2 WHERE slug = 'spec'");
    drainWarnings();
    expect((await updateDocBySlug(root, { slug: 'spec', status: 'accepted' })).ok).toBe(true);

    const warning = drainWarnings()?.find((w) => w.code === UNKNOWN);
    expect(warning?.message).toContain('updates made before version history');
  });

  it('a failed projection keeps the update, is reported, and the same command finishes it', async () => {
    const v1 = await seed('spec', '# Spec\n\none\n');
    const allowEdges = refuseEdges('documents', 'embeds', 'supersedes');
    const v2 = await update('spec', '# Spec\n\ntwo\n');

    const [warning] = failures();
    expect(warning?.message).toContain('edge fault');
    expect(warning?.message).toContain("'spec' is saved");
    expect((await createAttachmentStore().findBySlug('spec', root))?.metadata.sha256).toBe(v2);
    expect(edges('documents')).toEqual([]);

    allowEdges();
    expect(await update('spec', '# Spec\n\ntwo\n')).toBe(v2);
    expect(failures()).toEqual([]);
    expect(edges('documents')).toEqual([`llmtxt:${v2} -> task:T123`]);
    expect(edges('supersedes')).toEqual([`llmtxt:${v2} -> llmtxt:${v1}`]);
  });

  it('a doc that returns to earlier bytes has a current version that is not marked replaced', async () => {
    const v1 = await seed('spec', '# Spec\n\none\n');
    const v2 = await update('spec', '# Spec\n\ntwo\n');
    expect(await update('spec', '# Spec\n\none\n')).toBe(v1);

    expect(failures()).toEqual([]);
    expect(edges('supersedes')).toEqual([`llmtxt:${v1} -> llmtxt:${v2}`]);
  });

  it('a failed return to earlier bytes is finished by the same command', async () => {
    const v1 = await seed('spec', '# Spec\n\none\n');
    const v2 = await update('spec', '# Spec\n\ntwo\n');
    const allowEdges = refuseEdges('documents', 'embeds', 'supersedes');
    await update('spec', '# Spec\n\none\n');
    expect(failures()).toHaveLength(1);

    allowEdges();
    await update('spec', '# Spec\n\none\n');
    expect(failures()).toEqual([]);
    expect(edges('documents')).toContain(`llmtxt:${v1} -> task:T123`);
    expect(edges('supersedes')).toEqual([`llmtxt:${v1} -> llmtxt:${v2}`]);
  });

  it('an embeds edge that failed after its documents edge is finished by a rerun', async () => {
    await seed('spec', '# Spec\n\none\n');
    const allowEdges = refuseEdges('embeds');
    const v2 = await update('spec', '# Spec\n\ntwo\n');
    expect(edges('documents')).toEqual([`llmtxt:${v2} -> task:T123`]);
    expect(failures()).toHaveLength(1);

    allowEdges();
    await update('spec', '# Spec\n\ntwo\n');
    expect(failures()).toEqual([]);
    expect(edges('embeds')).toEqual([`task:T123 -> llmtxt:${v2}`]);
  });

  it('a failed supersede is finished by naming the same successor again', async () => {
    const older = await seed('old-spec', '# Old\n');
    const newer = await seed('new-spec', '# New\n', 'T456');
    const allowEdges = refuseEdges('documents', 'embeds', 'supersedes');
    const params = { slug: 'old-spec', status: 'superseded', supersededBy: 'new-spec' } as const;
    expect((await updateDocBySlug(root, params)).ok).toBe(true);
    expect(failures()).toHaveLength(1);

    allowEdges();
    expect((await updateDocBySlug(root, params)).ok).toBe(true);
    expect(failures()).toEqual([]);
    expect(edges('documents')).toEqual([`llmtxt:${newer} -> task:T456`]);
    expect(edges('supersedes')).toEqual([`llmtxt:${newer} -> llmtxt:${older}`]);
  });

  it('a changed successor replaces the edge of the first one', async () => {
    const older = await seed('old-spec', '# Old\n');
    await seed('new-spec', '# New\n');
    const final = await seed('final-spec', '# Final\n');
    await supersedeDoc(root, { oldSlug: 'old-spec', newSlug: 'new-spec' });
    await supersedeDoc(root, { oldSlug: 'old-spec', newSlug: 'final-spec' });

    expect(edges('supersedes')).toEqual([`llmtxt:${final} -> llmtxt:${older}`]);
  });

  it('a binary update links its owner and marks the version it replaced', async () => {
    const bytes = (n: number): Buffer => Buffer.from([0, 255, n]);
    const hashes: string[] = [];
    const file = join(root, 'data.bin');
    await createAttachmentStore().put(
      bytes(0),
      { kind: 'blob', storageKey: '', mime: 'application/octet-stream', size: 3 },
      'task',
      'T123',
      'fixture',
      root,
      { slug: 'data', type: 'note' },
    );
    await recordNewDocIdentity(root, { slug: 'data', authorAgentId: 'a', bytes: bytes(0) });
    // The last one returns to the first bytes.
    for (const n of [1, 2, 0]) {
      await writeFile(file, bytes(n));
      drainWarnings();
      const res = await updateDocBySlug(root, { slug: 'data', file });
      if (!res.ok) throw new Error(res.error.message);
      const codes = (drainWarnings() ?? []).map((warning) => warning.code);
      expect(codes).not.toContain(UNKNOWN);
      expect(codes).not.toContain(FAILED);
      expect(edges('documents')).toContain(`llmtxt:${res.result.sha256} -> task:T123`);
      hashes.push(res.result.sha256);
    }
    const [one, two, first] = hashes;
    expect(edges('supersedes')).toEqual(
      [`llmtxt:${two} -> llmtxt:${one}`, `llmtxt:${first} -> llmtxt:${two}`].sort(),
    );
  });

  it('a binary update of a doc without history records the bytes it replaced', async () => {
    const v1 = await seed('spec', 'Intro.\n\n# Spec\n');
    const file = join(root, 'data.bin');
    await writeFile(file, Buffer.from([0, 255, 1]));
    const res = await updateDocBySlug(root, { slug: 'spec', file });
    if (!res.ok) throw new Error(res.error.message);
    const binary = res.result.sha256;
    expect(res.result.version).toBe(2);
    expect(edges('supersedes')).toEqual([`llmtxt:${binary} -> llmtxt:${v1}`]);
  });

  it('a text update after a binary one lands whole, without a section conflict', async () => {
    await seed('spec', 'Intro.\n\n# Spec\n\none\n');
    await update('spec', 'Intro two.\n\n# Spec\n\ntwo\n');
    const file = join(root, 'data.bin');
    await writeFile(file, Buffer.from([0, 255, 1]));
    const binary = await updateDocBySlug(root, { slug: 'spec', file });
    if (!binary.ok) throw new Error(binary.error.message);

    const text = 'Another start.\n\n# Spec\n\nthree\n';
    const res = await updateDocBySlug(root, { slug: 'spec', content: text });
    if (!res.ok) throw new Error(res.error.message);
    expect(res.result.sectionConflicts).toBeUndefined();
    const stored = await createAttachmentStore().get(res.result.sha256, root);
    expect(stored?.bytes.toString()).toBe(text);
    expect(edges('supersedes')).toContain(
      `llmtxt:${res.result.sha256} -> llmtxt:${binary.result.sha256}`,
    );
  });

  it('a text update based on a version before the binary head is refused, not merged', async () => {
    await seed('spec', '# Spec\n\none\n');
    const v1 = await updateDocBySlug(root, { slug: 'spec', content: '# Spec\n\ntwo\n' });
    if (!v1.ok) throw new Error(v1.error.message);
    const file = join(root, 'data.bin');
    await writeFile(file, Buffer.from([0, 255, 1]));
    const binary = await updateDocBySlug(root, { slug: 'spec', file });
    if (!binary.ok) throw new Error(binary.error.message);

    const content = '# Spec\n\nthree\n';
    const stale = await updateDocBySlug(root, {
      slug: 'spec',
      content,
      baseVersionUid: v1.result.headVersionUid,
    });
    expect(stale.ok ? null : stale.error.code).toBe('E_DOC_BASE_UNSUPPORTED');
    expect((await createAttachmentStore().findBySlug('spec', root))?.metadata.sha256).toBe(
      binary.result.sha256,
    );

    // The fix it names: the current version as the base replaces it whole.
    const res = await updateDocBySlug(root, {
      slug: 'spec',
      content,
      baseVersionUid: binary.result.headVersionUid,
    });
    if (!res.ok) throw new Error(res.error.message);
    expect((await createAttachmentStore().get(res.result.sha256, root))?.bytes.toString()).toBe(
      content,
    );
  });

  it('keeps every owner and the earlier version linked when updated through an alias', async () => {
    const v1 = await seed('spec', '# Spec\n\none\n');
    const store = createAttachmentStore();
    const row = await store.getMetadata(v1, root);
    await store.ref(row!.id, 'task', 'T456', 'fixture', root);
    const v2 = await update('spec', '# Spec\n\ntwo\n');
    await renameDocSlug(root, {
      oldSlug: 'spec',
      newSlug: 'renamed-spec',
      reason: 'fixture',
      authorAgentId: 'fixture',
    });
    const v3 = await update('spec', '# Spec\n\nthree\n');

    expect(failures()).toEqual([]);
    expect(edges('documents')).toEqual(
      [v2, v3].flatMap((v) => [`llmtxt:${v} -> task:T123`, `llmtxt:${v} -> task:T456`]).sort(),
    );
    expect(edges('supersedes')).toEqual(
      [`llmtxt:${v2} -> llmtxt:${v1}`, `llmtxt:${v3} -> llmtxt:${v2}`].sort(),
    );
  });

  it('docs that share bytes mark them replaced only once neither holds them', async () => {
    const shared = await seed('first', '# Shared\n');
    const own = await seed('second', '# Second\n', 'T456');
    // The shared row stays the first doc's, so the second links to it by content.
    expect(await update('second', '# Shared\n')).toBe(shared);
    expect(edges('documents')).toEqual([`llmtxt:${shared} -> task:T456`]);

    const next = await update('first', '# Shared\n\nmore\n');
    expect(failures()).toEqual([]);
    expect(edges('documents')).toContain(`llmtxt:${next} -> task:T123`);
    expect(edges('supersedes')).toEqual([`llmtxt:${shared} -> llmtxt:${own}`]);

    const moved = await update('second', '# Moved on\n');
    expect(edges('supersedes')).toEqual(
      [
        `llmtxt:${shared} -> llmtxt:${own}`,
        `llmtxt:${next} -> llmtxt:${shared}`,
        `llmtxt:${moved} -> llmtxt:${shared}`,
      ].sort(),
    );
  });
});

describe('a removed document in the graph (T16080)', () => {
  const store = createAttachmentStore();
  const project = (slug: string) => projectDocumentVersion(root, slug, 'fixture');
  const idOf = async (sha256: string): Promise<string> => {
    const row = await store.getMetadata(sha256, root);
    if (!row) throw new Error(`no attachment holds ${sha256}`);
    return row.id;
  };
  /** Every edge at a content node, also one whose other end has no node. */
  const edgesAt = (sha256: string): number =>
    getNativeDb(root)!
      .prepare('SELECT 1 FROM brain_page_edges WHERE from_id = ?1 OR to_id = ?1')
      .all(`llmtxt:${sha256}`).length;

  it('the last owner takes its links and leaves the node, which another device may still link', async () => {
    const sha = await seed('spec', '# Spec\n');
    await project('spec');
    expect(edgesAt(sha)).toBe(2);

    expect(await store.deref(await idOf(sha), 'task', 'T123', root)).toEqual({ status: 'removed' });
    expect(failures()).toEqual([]);
    expect(edgesAt(sha)).toBe(0);
    expect(label(sha)).toBe('spec');
  });

  it('one of several owners takes only its own links', async () => {
    const sha = await seed('spec', '# Spec\n');
    const id = await idOf(sha);
    await store.ref(id, 'task', 'T456', 'fixture', root);
    await project('spec');

    expect((await store.deref(id, 'task', 'T123', root)).status).toBe('derefd');
    expect(edges('documents')).toEqual([`llmtxt:${sha} -> task:T456`]);
    expect(edges('embeds')).toEqual([`task:T456 -> llmtxt:${sha}`]);
  });

  it('removing an earlier version keeps the current one and what it replaced', async () => {
    const v1 = await seed('spec', '# Spec\n\none\n');
    await project('spec');
    const v2 = await update('spec', '# Spec\n\ntwo\n');

    await store.deref(await idOf(v1), 'task', 'T123', root);
    expect(edges('documents')).toEqual([`llmtxt:${v2} -> task:T123`]);
    expect(edges('supersedes')).toEqual([`llmtxt:${v2} -> llmtxt:${v1}`]);
  });

  it('removing the current version keeps the links of the earlier one', async () => {
    const v1 = await seed('spec', '# Spec\n\none\n');
    await project('spec');
    const v2 = await update('spec', '# Spec\n\ntwo\n');

    await store.deref(await idOf(v2), 'task', 'T123', root);
    expect(edges('documents')).toEqual([`llmtxt:${v1} -> task:T123`]);
    expect(edges('supersedes')).toEqual([`llmtxt:${v2} -> llmtxt:${v1}`]);
  });

  it('a doc whose bytes another doc also holds takes only its own owner', async () => {
    const shared = await seed('first', '# Shared\n');
    const own = await seed('second', '# Second\n', 'T456');
    await project('first');
    await update('second', '# Shared\n');
    expect(edges('documents')).toHaveLength(2);

    await store.deref(await idOf(own), 'task', 'T456', root);
    expect(edges('documents')).toEqual([`llmtxt:${shared} -> task:T123`]);
  });

  it('an owner of two docs with the same bytes keeps its link until both are gone', async () => {
    const shared = await seed('first', '# Shared\n');
    await seed('second', '# Second\n');
    await update('second', '# Shared\n');

    await store.deref(await idOf(shared), 'task', 'T123', root);
    expect(edges('documents')).toEqual([`llmtxt:${shared} -> task:T123`]);
  });

  it('a failed graph step keeps the removal, is reported, and a rerun finishes it', async () => {
    const sha = await seed('spec', '# Spec\n');
    await project('spec');
    const id = await idOf(sha);
    const native = getNativeDb(root)!;
    native.exec(`CREATE TRIGGER keep_edges BEFORE DELETE ON brain_page_edges
      BEGIN SELECT RAISE(ABORT, 'edge fault'); END`);

    expect(await store.deref(id, 'task', 'T123', root)).toEqual({ status: 'removed' });
    const [warning] = failures();
    expect(warning?.message).toContain('edge fault');
    expect(await store.getMetadata(sha, root)).toBeNull();
    expect(edgesAt(sha)).toBe(2);

    native.exec('DROP TRIGGER keep_edges');
    expect(await store.deref(id, 'task', 'T123', root)).toEqual({
      status: 'not-found',
      linksCleared: true,
    });
    expect(failures()).toEqual([]);
    expect(edgesAt(sha)).toBe(0);
    expect(await store.deref(id, 'task', 'T123', root)).toEqual({ status: 'not-found' });
  });

  it('a rerun for an owner already removed finishes its links and leaves the other owner (T16262)', async () => {
    const sha = await seed('spec', '# Spec\n');
    const id = await idOf(sha);
    await store.ref(id, 'task', 'T456', 'fixture', root);
    await project('spec');
    const native = getNativeDb(root)!;
    native.exec(`CREATE TRIGGER keep_edges BEFORE DELETE ON brain_page_edges
      BEGIN SELECT RAISE(ABORT, 'edge fault'); END`);
    expect((await store.deref(id, 'task', 'T123', root)).status).toBe('derefd');
    native.exec('DROP TRIGGER keep_edges');

    expect(await store.deref(id, 'task', 'T123', root)).toEqual({
      status: 'not-attached',
      linksCleared: true,
    });
    expect(await store.deref(id, 'task', 'T123', root)).toEqual({ status: 'not-attached' });
    expect(edges('documents')).toEqual([`llmtxt:${sha} -> task:T456`]);
    expect(await store.listRefs(id, root)).toEqual([{ ownerType: 'task', ownerId: 'T456' }]);
  });

  it('a document no owner holds is not deleted by naming one (T16262)', async () => {
    const id = await idOf(await seed('spec', '# Spec\n'));
    getNativeDb(root)!.exec('DELETE FROM docs_attachment_refs');
    expect((await store.deref(id, 'task', 'T999', root)).status).toBe('not-attached');
    expect(await store.getMetadata(id, root)).not.toBeNull();
  });

  it('a document the graph never held is removed without a warning', async () => {
    const sha = await seed('spec', '# Spec\n');
    expect(await store.deref(await idOf(sha), 'task', 'T123', root)).toEqual({ status: 'removed' });
    expect(failures()).toEqual([]);
  });
});
