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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { drainWarnings } from '../../output.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { closeAllDatabases, getNativeDb } from '../../store/sqlite.js';
import { updateDocBySlug } from '../docs-update.js';
import { supersedeDoc } from '../supersede.js';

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

/** The `from -> to` pairs of one edge type between stored graph nodes. */
function edges(edgeType: 'documents' | 'supersedes'): string[] {
  return getNativeDb(root)!
    .prepare(
      `SELECT e.from_id || ' -> ' || e.to_id AS pair FROM brain_page_edges e
       JOIN brain_page_nodes f ON f.id = e.from_id JOIN brain_page_nodes t ON t.id = e.to_id
       WHERE e.edge_type = ? ORDER BY pair`,
    )
    .all(edgeType)
    .map((row) => String(row['pair']));
}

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
  });

  it('a failed projection keeps the update, is reported, and the same command finishes it', async () => {
    const v1 = await seed('spec', '# Spec\n\none\n');
    const native = getNativeDb(root)!;
    native.exec(`CREATE TRIGGER refuse_edges BEFORE INSERT ON brain_page_edges
      BEGIN SELECT RAISE(ABORT, 'edge fault'); END`);
    const v2 = await update('spec', '# Spec\n\ntwo\n');

    const [warning] = failures();
    expect(warning?.message).toContain('edge fault');
    expect(warning?.message).toContain("'spec' is saved");
    expect((await createAttachmentStore().findBySlug('spec', root))?.sha256).toBe(v2);
    expect(edges('documents')).toEqual([]);

    native.exec('DROP TRIGGER refuse_edges');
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

  it('bytes that are still the current version of another doc are not marked replaced', async () => {
    const shared = await seed('first', '# Shared\n');
    const own = await seed('second', '# Second\n', 'T456');
    // The shared row stays the first doc's, so the second links to it by content.
    expect(await update('second', '# Shared\n')).toBe(shared);
    expect(edges('documents')).toEqual([`llmtxt:${shared} -> task:T456`]);

    const next = await update('first', '# Shared\n\nmore\n');
    expect(failures()).toEqual([]);
    expect(edges('documents')).toContain(`llmtxt:${next} -> task:T123`);
    expect(edges('supersedes')).toEqual([`llmtxt:${shared} -> llmtxt:${own}`]);
  });
});
