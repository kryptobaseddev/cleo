/**
 * T14197 — the docs full-text index: kept in step with the docs store,
 * rebuilt when missing, ranked with BRAIN hits, and fast on a 3k+ doc store.
 *
 * @task T14197
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BlobAttachment } from '@cleocode/contracts';
import type { SearchBrainCompactResult } from '@cleocode/contracts/memory/search.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { bindTasksDomain, closeDb, getDbPath } from '../../store/sqlite.js';
import {
  browseDocs,
  DOCS_FTS_ROWS_TABLE,
  DOCS_FTS_TABLE,
  docsFtsMatch,
  searchDocsFts,
  syncDocsFts,
} from '../docs-fts.js';
import { publishDocs } from '../docs-ops.js';
import { updateDocBySlug } from '../docs-update.js';
import { findCurrentDocs } from '../lineage.js';
import { supersedeDoc } from '../supersede.js';

describe('T14197 — docs full-text index', () => {
  let projectRoot: string;
  let prevCleoDir: string | undefined;
  let prevCwd: string;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'cleo-docs-fts-'));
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

  async function seed(slug: string, body: string, owner = 'T100'): Promise<void> {
    const bytes = Buffer.from(body, 'utf-8');
    const blob: Omit<BlobAttachment, 'sha256'> = {
      kind: 'blob',
      storageKey: '',
      mime: 'text/markdown',
      size: bytes.byteLength,
    };
    await createAttachmentStore().put(bytes, blob, 'task', owner, 'test', projectRoot, {
      slug,
      type: 'note',
    });
  }

  async function removeDoc(slug: string, owner = 'T100'): Promise<void> {
    const store = createAttachmentStore();
    const doc = await store.findBySlug(slug, projectRoot);
    expect(await store.deref(doc?.metadata.id ?? slug, 'task', owner, projectRoot)).toEqual({
      status: 'removed',
    });
  }

  /** The index keeps its deleted rows in pages numbered from 2^53 on. */
  async function deletedPages(): Promise<unknown> {
    const { native } = await bindTasksDomain(projectRoot);
    const pages = `SELECT count(*) AS n FROM ${DOCS_FTS_TABLE}_data WHERE id > ${Number.MAX_SAFE_INTEGER}`;
    return native.prepare(pages).get()?.n;
  }

  /** Node reads last_insert_rowid after every run() and throws when it is above 2^53. */
  async function expectWritable(): Promise<void> {
    const { native } = await bindTasksDomain(projectRoot);
    expect(native.isTransaction).toBe(false);
    expect(() => native.prepare('BEGIN IMMEDIATE').run()).not.toThrow();
    expect(() => native.prepare('ROLLBACK').run()).not.toThrow();
  }

  it('quotes every word of the query, so FTS5 syntax in it is inert', () => {
    expect(docsFtsMatch('backup "retention" OR NEAR(x)')).toBe(
      '"backup" OR "retention" OR "or" OR "near"',
    );
    expect(docsFtsMatch('  - ! ')).toBeNull();
  });

  it('AC1: follows docs add, update and supersede, re-reading only what changed', async () => {
    await seed('retention', '# Retention\n\nbackup retention keeps ten snapshots\n');
    await seed('kanban', '# Kanban\n\nboard columns and swimlanes\n');
    expect(await syncDocsFts(projectRoot)).toMatchObject({ indexed: 2, removed: 0, total: 2 });
    expect(await syncDocsFts(projectRoot)).toMatchObject({ indexed: 0, removed: 0, total: 2 });
    expect(await searchDocsFts(projectRoot, 'snapshots', 10)).toEqual(['retention']);

    const updated = await updateDocBySlug(projectRoot, {
      slug: 'retention',
      content: '# Retention\n\nbackup retention keeps twenty archives\n',
    });
    expect(updated.ok).toBe(true);
    expect(await syncDocsFts(projectRoot)).toMatchObject({ indexed: 1, removed: 1, total: 2 });
    expect(await searchDocsFts(projectRoot, 'snapshots', 10)).toEqual([]);
    expect(await searchDocsFts(projectRoot, 'archives', 10)).toEqual(['retention']);

    // A superseded doc stays indexed: a match on it surfaces its current doc.
    await seed('boards', '# Boards\n\nkanban boards replaced\n');
    await supersedeDoc(projectRoot, { oldSlug: 'kanban', newSlug: 'boards' });
    expect(await searchDocsFts(projectRoot, 'swimlanes', 10)).toEqual(['kanban']);
    const docs = await findCurrentDocs(projectRoot, 'swimlanes');
    expect(docs.map((h) => [h.id, h.replaces])).toEqual([['boards', 'kanban']]);
  });

  it('refreshes the catalog after peer DDL, local edits and rollback', async () => {
    await seed('hello-page', '# Hello\n\nradishes');
    expect(await browseDocs(projectRoot)).toHaveLength(1);
    expect(await browseDocs(projectRoot, 'radishes')).toMatchObject([
      { slug: 'hello-page', page: true },
    ]);
    const first = await browseDocs(projectRoot);
    first.splice(0);
    expect(await browseDocs(projectRoot)).toHaveLength(1);
    const peer = new DatabaseSync(getDbPath(projectRoot));
    try {
      peer.exec(`DROP TABLE ${DOCS_FTS_TABLE}`);
    } finally {
      peer.close();
    }
    expect(await browseDocs(projectRoot)).toHaveLength(1);
    expect((await syncDocsFts(projectRoot)).indexed).toBe(1);
    expect(await searchDocsFts(projectRoot, 'radishes', 5)).toEqual(['hello-page']);
    await seed('garden', '# Garden\n\nparsnips');
    expect(await browseDocs(projectRoot, 'parsnips')).toMatchObject([
      { slug: 'garden', page: false },
    ]);
    const { native } = await bindTasksDomain(projectRoot);
    native.exec('SAVEPOINT temporary');
    try {
      native.exec(`DROP TABLE ${DOCS_FTS_TABLE}`);
      expect((await syncDocsFts(projectRoot)).indexed).toBe(2);
    } finally {
      native.exec('ROLLBACK TO temporary; RELEASE temporary');
    }
    expect(await browseDocs(projectRoot)).toHaveLength(2);
  });

  it('indexes consecutive edits even when SQLite last inserted a wide rowid', async () => {
    await seed('garden', 'parsnips');
    await seed('harvest-page', 'peaches');
    await syncDocsFts(projectRoot);
    const { native } = await bindTasksDomain(projectRoot);
    native.exec('CREATE TEMP TABLE prior_write (id INTEGER PRIMARY KEY)');
    for (const [slug, prior, content] of [
      ['harvest-page', 'peaches', 'nectarines'],
      ['garden', 'parsnips', 'radishes'],
    ] as const) {
      expect((await updateDocBySlug(projectRoot, { slug, content })).ok).toBe(true);
      // DELETE.run() also returns the connection's previous lastInsertRowid.
      native.exec('DELETE FROM prior_write; INSERT INTO prior_write VALUES (9007336693694464)');
      expect(await searchDocsFts(projectRoot, content, 10)).toEqual([slug]);
      expect(await searchDocsFts(projectRoot, prior, 10)).toEqual([]);
    }
  });

  it('removes a stale index row above the safe integer limit without rounding it', async () => {
    await seed('garden', 'radishes');
    await syncDocsFts(projectRoot);
    const { native } = await bindTasksDomain(projectRoot);
    native.exec(`
      INSERT INTO ${DOCS_FTS_ROWS_TABLE}(rowid, slug, sha256)
        VALUES (9007199254740993, 'retired', 'obsolete');
      INSERT INTO ${DOCS_FTS_TABLE}(rowid, title, body)
        VALUES (9007199254740993, 'retired', 'parsnips');
    `);
    expect(await syncDocsFts(projectRoot)).toMatchObject({ removed: 1, total: 1 });
    expect(await searchDocsFts(projectRoot, 'parsnips', 10)).toEqual([]);
    expect(await searchDocsFts(projectRoot, 'radishes', 10)).toEqual(['garden']);
  });

  it('T16772: a delete from the index leaves the connection writable', async () => {
    // One sync puts the three docs in one index segment: the first delete makes the page
    // of deleted rows, the second one writes to it last.
    for (const slug of ['garden', 'harvest', 'orchard']) await seed(slug, `${slug} parsnips`);
    await syncDocsFts(projectRoot);
    for (const slug of ['garden', 'harvest']) {
      await removeDoc(slug);
      expect(await syncDocsFts(projectRoot)).toMatchObject({ removed: 1 });
      await expectWritable();
    }
    expect(await deletedPages()).toBeGreaterThan(0);
    await seed('cellar', 'radishes');
    await removeDoc('orchard');
    expect(await searchDocsFts(projectRoot, 'radishes parsnips', 10)).toEqual(['cellar']);
    const { native } = await bindTasksDomain(projectRoot);
    expect(native.prepare(`SELECT slug FROM ${DOCS_FTS_ROWS_TABLE}`).all()).toEqual([
      { slug: 'cellar' },
    ]);
  });

  it('T16772: every later delete leaves the connection writable too', async () => {
    // From the third one on, the row that makes the number small is there already: an upsert
    // would update it and leave the number as it was.
    const slugs = ['cellar', 'garden', 'harvest', 'meadow', 'orchard'];
    for (const slug of slugs) await seed(slug, `${slug} parsnips`);
    await syncDocsFts(projectRoot);
    for (const slug of slugs.slice(0, 4)) {
      await removeDoc(slug);
      expect(await syncDocsFts(projectRoot)).toMatchObject({ removed: 1 });
      // Asked for itself: Node 24 does not throw for a number too large here, Node 26 does.
      const { native } = await bindTasksDomain(projectRoot);
      const wide = `SELECT last_insert_rowid() > ${Number.MAX_SAFE_INTEGER} AS wide`;
      expect(native.prepare(wide).get(), slug).toEqual({ wide: 0 });
      await expectWritable();
    }
    expect(await searchDocsFts(projectRoot, 'parsnips', 10)).toEqual(['orchard']);
  });

  it('T16772: a delete that fails leaves the index as it was and the connection writable', async () => {
    for (const slug of ['garden', 'harvest', 'orchard']) await seed(slug, `${slug} parsnips`);
    await syncDocsFts(projectRoot);
    await removeDoc('garden');
    await syncDocsFts(projectRoot);
    const { native } = await bindTasksDomain(projectRoot);
    const rows = () => native.prepare(`SELECT rowid, * FROM ${DOCS_FTS_ROWS_TABLE}`).all();
    const before = rows();
    // Fails after the text of the row has left the index.
    native.exec(
      `CREATE TEMP TRIGGER refuse BEFORE DELETE ON main.${DOCS_FTS_ROWS_TABLE} ` +
        "BEGIN SELECT RAISE(ABORT, 'refused'); END",
    );
    await removeDoc('harvest');
    await expect(syncDocsFts(projectRoot)).rejects.toThrow('refused');
    await expectWritable();
    expect(rows()).toEqual(before);
    await seed('cellar', 'radishes');
    native.exec('DROP TRIGGER temp.refuse');
    expect(await syncDocsFts(projectRoot)).toMatchObject({ indexed: 1, removed: 1, total: 2 });
    expect(await searchDocsFts(projectRoot, 'parsnips', 10)).toEqual(['orchard']);
  });

  it('T16772: a full store shows its own error and is writable once there is room', async () => {
    for (const slug of ['garden', 'harvest', 'orchard']) await seed(slug, `${slug} parsnips`);
    await syncDocsFts(projectRoot);
    await removeDoc('garden');
    await syncDocsFts(projectRoot);
    const { native } = await bindTasksDomain(projectRoot);
    const rows = () => native.prepare(`SELECT rowid, * FROM ${DOCS_FTS_ROWS_TABLE}`).all();
    const before = rows();
    const room = native.prepare('PRAGMA max_page_count').get()?.max_page_count;
    const fill = () => {
      const free = native.prepare('PRAGMA freelist_count').get()?.freelist_count;
      native.exec(`INSERT INTO filler VALUES (zeroblob(${Number(free) * 4096}))`);
      native.exec('PRAGMA max_page_count = 1'); // as small as the store is now
    };
    native.exec('CREATE TABLE filler (x BLOB)');

    // Full while a row leaves the index: SQLite undoes that statement only. The savepoint is there.
    await removeDoc('harvest');
    native.exec(
      `CREATE TEMP TRIGGER grow BEFORE DELETE ON main.${DOCS_FTS_ROWS_TABLE} ` +
        'BEGIN INSERT INTO filler VALUES (zeroblob(1000000)); END',
    );
    fill();
    await expect(syncDocsFts(projectRoot)).rejects.toThrow('database or disk is full');
    native.exec(`PRAGMA max_page_count = ${room}; DROP TRIGGER temp.grow`);
    await expectWritable();
    expect(rows()).toEqual(before);
    expect(await syncDocsFts(projectRoot)).toMatchObject({ removed: 1, total: 1 });

    // Full at the commit: the connection still counts as inside a transaction.
    await seed('cellar', Array.from({ length: 6000 }, (_, i) => `radish${i}`).join(' '));
    fill();
    await expect(syncDocsFts(projectRoot)).rejects.toThrow('database or disk is full');
    native.exec(`PRAGMA max_page_count = ${room}`);
    await expectWritable();
    expect(await syncDocsFts(projectRoot)).toMatchObject({ indexed: 1, total: 2 });
    expect(await searchDocsFts(projectRoot, 'radish7', 10)).toEqual(['cellar']);

    // Full while the index writes its words early (made to by a small buffer): SQLite rolls
    // everything back itself, so the sync finds no transaction and runs no ROLLBACK.
    native.exec(`INSERT INTO ${DOCS_FTS_TABLE}(${DOCS_FTS_TABLE}, rank) VALUES ('hashsize', 1024)`);
    for (const slug of ['attic', 'porch'])
      await seed(slug, Array.from({ length: 6000 }, (_, i) => `${slug}${i}`).join(' '));
    const kept = rows();
    fill();
    const ran: string[] = [];
    const exec = native.exec;
    native.exec = (sql) => {
      ran.push(sql);
      exec.call(native, sql);
    };
    try {
      await expect(syncDocsFts(projectRoot)).rejects.toThrow('database or disk is full');
    } finally {
      native.exec = exec;
    }
    expect(ran).toEqual(['SAVEPOINT docs_fts_sync']);
    native.exec(`PRAGMA max_page_count = ${room}`);
    await expectWritable();
    expect(rows()).toEqual(kept);
    expect(await syncDocsFts(projectRoot)).toMatchObject({ indexed: 2, total: 4 });
  });

  it('T16772: adds, updates, publishes and removes 300 times in one process', async () => {
    const live = new Map<string, string>();
    for (let i = 0; i < 300; i++) {
      const [oldest = ''] = live.keys();
      const step = live.size < 6 ? 0 : i % 4;
      if (step === 0) {
        live.set(`doc-${i}`, `word${i}`);
        await seed(`doc-${i}`, `parsnips word${i}`, `T${1000 + i}`);
      } else if (step === 1) {
        live.delete(oldest);
        live.set(oldest, `word${i}`);
        const content = `parsnips word${i}`;
        expect((await updateDocBySlug(projectRoot, { slug: oldest, content })).ok).toBe(true);
      } else if (step === 2) {
        const ownerId = `T${1000 + Number(oldest.slice(4))}`;
        const toPath = `published/${oldest}.md`;
        await publishDocs({ ownerId, attachmentId: oldest, toPath, projectRoot });
        expect(readFileSync(join(projectRoot, toPath), 'utf8')).toContain(live.get(oldest));
      } else {
        live.delete(oldest);
        await removeDoc(oldest, `T${1000 + Number(oldest.slice(4))}`);
      }
      expect(await syncDocsFts(projectRoot)).toMatchObject({ total: live.size });
    }
    expect(await deletedPages()).toBeGreaterThan(0);
    await expectWritable();
    expect((await searchDocsFts(projectRoot, 'parsnips', 500))?.sort()).toEqual(
      [...live.keys()].sort(),
    );
    const { native } = await bindTasksDomain(projectRoot);
    expect(native.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  }, 120_000);

  it('AC1: rebuilds from the store when the index is missing', async () => {
    await seed('retention', '# Retention\n\nbackup retention keeps ten snapshots\n');
    await seed('kanban', '# Kanban\n\nboard columns and swimlanes\n');
    expect(await searchDocsFts(projectRoot, 'swimlanes', 10)).toEqual(['kanban']);
    const { native } = await bindTasksDomain(projectRoot);
    native.exec(`DROP TABLE ${DOCS_FTS_TABLE}`);
    expect(await syncDocsFts(projectRoot)).toMatchObject({ indexed: 2, removed: 0, total: 2 });
    expect(await searchDocsFts(projectRoot, 'snapshots', 10)).toEqual(['retention']);
  });

  it('a store locked by another writer never fails or blocks a search', async () => {
    await seed('retention', '# Retention\n\nbackup retention keeps ten snapshots\n');
    const { storeDecision } = await import('../../memory/decisions.js');
    await storeDecision(projectRoot, {
      type: 'technical',
      decision: 'Backup retention keeps ten snapshots',
      rationale: 'Enough history for a week.',
      confidence: 'high',
      confirmationState: 'accepted',
    });
    const { memoryFind } = await import('../../memory/engine-compat.js');
    const tables = ['decisions', 'patterns', 'learnings', 'observations', 'docs'];
    // Warm up: build the docs index and the BRAIN FTS tables before the lock.
    expect((await memoryFind({ query: 'backup retention', tables }, projectRoot)).success).toBe(
      true,
    );
    await seed('kanban', '# Kanban\n\nboard columns and swimlanes\n');

    const locker = new DatabaseSync(getDbPath(projectRoot));
    locker.exec('BEGIN IMMEDIATE');
    try {
      const start = performance.now();
      // The index cannot catch up, so it is searched as it stands.
      expect(await searchDocsFts(projectRoot, 'snapshots', 10)).toEqual(['retention']);
      expect(await searchDocsFts(projectRoot, 'swimlanes', 10)).toEqual([]);
      expect(performance.now() - start).toBeLessThan(5_000);

      const found = await memoryFind({ query: 'backup retention', tables }, projectRoot);
      expect(found.success, JSON.stringify(found.error)).toBe(true);
      const hits = (found.data as SearchBrainCompactResult).results;
      expect(hits.map((h) => h.type)).toContain('decision');
      expect(hits.filter((h) => h.type === 'doc').map((h) => h.id)).toEqual(['retention']);
      await expect(syncDocsFts(projectRoot, { busyTimeoutMs: 50 })).rejects.toThrow();
    } finally {
      locker.exec('ROLLBACK');
      locker.close();
    }
    // Once the writer is gone the next search catches up.
    expect(await searchDocsFts(projectRoot, 'swimlanes', 10)).toEqual(['kanban']);
  });

  it('with no index and a locked store, a search falls back instead of failing', async () => {
    await seed('retention', '# Retention\n\nbackup retention keeps ten snapshots\n');
    expect(await searchDocsFts(projectRoot, 'snapshots', 10)).toEqual(['retention']);
    const { native } = await bindTasksDomain(projectRoot);
    native.exec(`DROP TABLE ${DOCS_FTS_TABLE}`);

    const locker = new DatabaseSync(getDbPath(projectRoot));
    locker.exec('BEGIN IMMEDIATE');
    try {
      expect(await searchDocsFts(projectRoot, 'snapshots', 10)).toBeNull();
      // Docs path only: on main a process's first BRAIN search rebuilds the
      // BRAIN FTS indexes (brain-search.ts:327-329), a write that waits on the
      // lock whatever the docs do; the test above warms it up first.
      const start = performance.now();
      const docs = await findCurrentDocs(projectRoot, 'backup retention snapshots');
      expect(docs.every((h) => h.type === 'doc')).toBe(true);
      expect(performance.now() - start).toBeLessThan(5_000);
    } finally {
      locker.exec('ROLLBACK');
      locker.close();
    }
  });

  it('AC5: ranks doc hits with BRAIN hits, current docs only', async () => {
    await seed('retention-old', '# Retention\n\nbackup retention keeps ten snapshots\n');
    await seed('retention', '# Retention\n\nbackup retention keeps twenty snapshots\n');
    await supersedeDoc(projectRoot, { oldSlug: 'retention-old', newSlug: 'retention' });
    const { storeDecision } = await import('../../memory/decisions.js');
    await storeDecision(projectRoot, {
      type: 'technical',
      decision: 'Backup retention keeps twenty snapshots',
      rationale: 'Ten snapshots lost a week of history.',
      confidence: 'high',
      confirmationState: 'accepted',
    });
    const { memoryFind } = await import('../../memory/engine-compat.js');
    const found = await memoryFind(
      {
        query: 'backup retention snapshots',
        tables: ['decisions', 'patterns', 'learnings', 'observations', 'docs'],
      },
      projectRoot,
    );
    expect(found.success).toBe(true);
    const hits = (found.data as SearchBrainCompactResult).results;
    expect(hits.map((h) => h.type)).toEqual(expect.arrayContaining(['decision', 'doc']));
    const docHits = hits.filter((h) => h.type === 'doc');
    expect(docHits.map((h) => h.id)).toEqual(['retention']);
    expect(docHits[0]?.replaces).toBe('retention-old');
  });

  it('AC2: answers in well under 300 ms on a 3,300-doc store', async () => {
    const words =
      'release pipeline merge sweep backup retention snapshot index ranking evidence gate commit branch worktree session memory decision pattern sync device migration schema trigger audit verdict review changeset publish canary lifecycle'.split(
        ' ',
      );
    for (let i = 0; i < 3300; i++) {
      const body = Array.from({ length: 120 }, (_, j) => words[(i * 7 + j * 13) % words.length]);
      await seed(`doc-${i}`, `# Doc ${i}\n\n${body.join(' ')} marker${i}\n`, `T${1000 + (i % 50)}`);
    }
    const built = performance.now();
    expect(await syncDocsFts(projectRoot)).toMatchObject({ total: 3300 });
    const buildMs = performance.now() - built;

    const repeats: number[] = [];
    for (let n = 0; n < 15; n++) {
      const slug = 3000 + n;
      const start = performance.now();
      const hits = await searchDocsFts(projectRoot, `marker${slug}`, 10);
      repeats.push(performance.now() - start);
      expect(hits).toEqual([`doc-${slug}`]);
    }
    process.stdout.write(
      `docs-fts: 15 distinct indexed lookups, median ms ${repeats.sort((a, b) => a - b)[7]}\n`,
    );
    const timings: number[] = [];
    for (const query of ['backup retention snapshot', 'canary publish lifecycle', 'marker3141']) {
      const start = performance.now();
      const docs = await findCurrentDocs(projectRoot, query);
      timings.push(performance.now() - start);
      expect(docs.length).toBeGreaterThan(0);
    }
    // Recorded in the test log (T14197 AC2).
    console.info(
      `docs-fts: built 3300 docs in ${buildMs.toFixed(0)} ms; findCurrentDocs ${timings.map((t) => t.toFixed(1)).join(' / ')} ms`,
    );
    expect(Math.max(...timings)).toBeLessThan(300);
  }, 300_000);
});
