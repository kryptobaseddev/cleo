/**
 * The synthetic stores of the AKB memory pilot: full, repeatable, private and
 * never written over anything (T16116).
 *
 * @task T16116
 * @epic T14723
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { worktreeScope } from '../../../paths.js';
import { readVerifiedBlobBytes } from '../../../store/blob-keep.js';
import { _resetDualScopeDbCache } from '../../../store/dual-scope-db.js';
import { loadSqliteVecExtension } from '../../../store/sqlite-native.js';
import { traceBrainGraph } from '../../graph-queries.js';
import { memoryRowStays, memoryTablePlan } from '../table-plan.js';
import {
  buildSyntheticStores,
  emptyPlannedTables,
  plannedTables,
  type SyntheticRow,
  type SyntheticStores,
} from './synthetic-store.js';

const SCOPES = ['project', 'global'] as const;
const MEMORY = [
  ['brain_decisions', 'decision'],
  ['brain_patterns', 'pattern'],
  ['brain_learnings', 'insight'],
  ['brain_observations', 'narrative'],
] as const;

/**
 * Search indexes the seed comparison leaves out. SQLite fills their inner
 * tables from rows that are compared: `docs_fts` from `docs_fts_rows` and the
 * documents, the others from the table each is named for.
 */
const NOT_COMPARED = [
  'brain_decisions_fts',
  'brain_learnings_fts',
  'brain_observations_fts',
  'brain_patterns_fts',
  'conduit_messages_fts',
  'docs_fts',
];

type Found = Record<string, unknown>;

/** Open a store with the vector extension, which its vector table needs to be read. */
function openWithVectors(path: string): { db: DatabaseSync; loaded: boolean } {
  const db = new DatabaseSync(path, { allowExtension: true });
  return { db, loaded: loadSqliteVecExtension(db) };
}

const probe = openWithVectors(':memory:');
const VECTORS = probe.loaded;
probe.db.close();

let root: string;
let first: SyntheticStores;

const emptyDir = (): string => mkdtempSync(join(root, 'stores-'));

function withStore<T>(path: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function named(stores: SyntheticStores, scope: TableScope, name: string): SyntheticRow {
  const row = stores.named[scope].get(name);
  if (!row) throw new Error(`no synthetic row ${name} in the ${scope} store`);
  return row;
}

/** The stored row a named row became, or undefined when the store has none. */
function find(db: DatabaseSync, row: SyntheticRow): Found | undefined {
  const where = Object.keys(row.key).map((column) => `"${column}" = ?`);
  return db
    .prepare(`SELECT * FROM "${row.table}" WHERE ${where.join(' AND ')}`)
    .get(...Object.values(row.key)) as Found | undefined;
}

function stored(scope: TableScope, name: string): Found {
  const row = named(first, scope, name);
  const found = withStore(first.paths[scope], (db) => find(db, row));
  if (!found) throw new Error(`${name} is not in the ${scope} store`);
  return found;
}

/** Every row of every planned table, derived ones included, blobs as hex. */
function dump(stores: SyntheticStores, scope: TableScope): Record<string, string[]> {
  const { db } = openWithVectors(stores.paths[scope]);
  try {
    const tables = plannedTables(db, scope)
      .map(({ name }) => name)
      .filter((name) => !NOT_COMPARED.includes(name));
    return Object.fromEntries(
      tables.map((table) => {
        const rows = db.prepare(`SELECT * FROM "${table}"`).all() as Found[];
        const own =
          // The opener keeps its own markers there.
          table === 'brain_schema_meta'
            ? rows.filter((row) => String(row['key']).startsWith('synthetic-'))
            : rows;
        const text = own.map((row) =>
          JSON.stringify(row, (_, value: unknown) =>
            value instanceof Uint8Array ? Buffer.from(value).toString('hex') : value,
          ),
        );
        return [table, text.sort()];
      }),
    );
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'akb-synthetic-'));
  first = await buildSyntheticStores({ dir: emptyDir(), seed: 7, rows: 50 });
}, 300_000);

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  _resetDualScopeDbCache();
  rmSync(root, { recursive: true, force: true });
});

describe('synthetic memory stores', () => {
  it.each([
    ['project', ['attachment_refs', 'attachments']],
    ['global', []],
  ] as const)('%s: fills every planned table but those that refuse rows', (scope, refusing) => {
    const { db } = openWithVectors(first.paths[scope]);
    try {
      expect(emptyPlannedTables(db, scope)).toEqual(refusing);
      const refused = plannedTables(db, scope).filter(({ refuses }) => refuses !== null);
      expect(refused.map(({ name }) => name)).toEqual(refusing);
      for (const { name, refuses } of refused) {
        expect(refuses, name).toContain('docs moved to docs_attachments');
        // The store itself says so, before it looks at the row.
        expect(() => db.exec(`INSERT INTO "${name}" DEFAULT VALUES`), name).toThrow(refuses ?? '');
      }
      // One left empty is noticed.
      db.exec('BEGIN; DELETE FROM brain_modulators');
      expect(emptyPlannedTables(db, scope)).toEqual([...refusing, 'brain_modulators']);
      db.exec('ROLLBACK');
    } finally {
      db.close();
    }
  });

  it('says which planned table this machine could not create', () => {
    expect(first.absent).toEqual({ project: VECTORS ? [] : ['brain_embeddings'], global: [] });
  });

  // Shown as skipped where the vector extension does not load.
  it.skipIf(!VECTORS)('has the vectors of two observations', () => {
    expect(dump(first, 'project')['brain_embeddings']).toHaveLength(2);
  });

  it.each(SCOPES)('%s: holds every named row, and none of the deleted ones', (scope) => {
    withStore(first.paths[scope], (db) => {
      for (const [name, row] of first.named[scope]) {
        const found = find(db, row);
        if (row.deleted) expect(found, name).toBeUndefined();
        else expect(found, name).toMatchObject(row.key);
        expect(db.prepare(`PRAGMA foreign_key_check("${row.table}")`).all(), name).toEqual([]);
      }
    });
  });

  it.each(SCOPES)('%s: adds the asked number of memories', (scope) => {
    const count = MEMORY.reduce(
      (sum, [table]) =>
        sum +
        withStore(first.paths[scope], (db) => db.prepare(`SELECT id FROM ${table}`).all().length),
      0,
    );
    const own = [...first.named[scope].values()].filter(
      ({ table, deleted }) => !deleted && MEMORY.some(([memory]) => memory === table),
    );
    expect(count).toBe(own.length + 50);
  });

  it.each(MEMORY)('%s: has the awkward memories, in both scopes', (table, text) => {
    for (const scope of SCOPES) {
      const row = (name: string): Found => stored(scope, `${table}:${name}`);
      expect(row('current')).toMatchObject({ peer_id: 'global', invalid_at: null });
      expect(row('private')).toMatchObject({ peer_id: 'synthetic-peer', peer_scope: 'project' });
      expect(row('ended')['invalid_at']).not.toBeNull();
      expect(row('superseded-first')['invalid_at']).not.toBeNull();
      expect(row('superseded-second')['invalid_at']).not.toBeNull();
      expect(row('superseded-last')['invalid_at']).toBeNull();
      expect(row('null-quality')['quality_score']).toBeNull();
      expect(row('empty-text')[text]).toBe('');
      expect(String(row('long-text')[text]).length).toBeGreaterThan(100_000);
      expect(row('non-ascii')[text]).toMatch(/\u4e2d\u6587.*\u{1f9ea}$/u);
      expect(row('crlf')[text]).toMatch(/\r\nsecond line\r\n$/);
      expect(row('same-text-a')[text]).toBe(row('same-text-b')[text]);
      expect(row('same-text-a')['id']).not.toBe(row('same-text-b')['id']);
      const birth = table === 'brain_patterns' ? 'extracted_at' : 'created_at';
      expect(row('date-sqlite')[birth]).toMatch(/^[\d-]{10} [\d:]{8}$/);
      expect(row('date-iso')[birth]).toMatch(/^[\d-]{10}T[\d:]{8}Z$/);
      expect(row('date-iso-millis')[birth]).toMatch(/^[\d-]{10}T[\d:]{8}\.123Z$/);
      expect(row('date-offset')[birth]).toMatch(/^[\d-]{10}T[\d:]{8}\+02:00$/);
    }
    const [project, global] = SCOPES.map((scope) => stored(scope, `${table}:same-id`));
    expect(project?.['id']).toBe(global?.['id']);
    expect(project?.[text]).not.toBe(global?.[text]);
  });

  it('has decisions numbered alike in both scopes, hashed as their writer does', () => {
    for (const [name, id] of [
      ['numbered-first', 'D001'],
      ['numbered-second', 'D002'],
    ] as const) {
      const [project, global] = SCOPES.map((scope) => stored(scope, `brain_decisions:${name}`));
      for (const row of [project, global]) {
        const text = `${row?.['decision']}\n${row?.['rationale']}`.toLowerCase();
        const hash = createHash('sha256').update(text).digest('hex').slice(0, 16);
        expect(row).toMatchObject({ id, content_hash: hash });
      }
      expect(project?.['decision']).not.toBe(global?.['decision']);
    }
  });

  it('keys global usage by project and task, with an ISO date', () => {
    const global = stored('global', 'brain_usage_log:current');
    expect(global['task_id']).toMatch(/^[\da-f-]{36}:T1$/);
    expect(global['created_at']).toMatch(/^[\d-]{10}T[\d:]{8}\.\d{3}Z$/);
    const project = stored('project', 'brain_usage_log:current');
    expect(project['task_id']).toBe('T1');
    expect(project['created_at']).toMatch(/^[\d-]{10} [\d:]{8}$/);
  });

  it('shares no id between the scopes except the planned ones', () => {
    for (const [table] of MEMORY) {
      const [project, global] = SCOPES.map((scope) =>
        withStore(first.paths[scope], (db) =>
          db
            .prepare(`SELECT id FROM ${table}`)
            .all()
            .map((row) => row['id']),
        ),
      );
      const shared = project?.filter((id) => global?.includes(id));
      const numbered = table === 'brain_decisions' ? ['D001', 'D002'] : [];
      const same = [stored('project', `${table}:same-id`)['id'], ...numbered];
      expect(new Set(shared), table).toEqual(new Set(same));
    }
  });

  it.each(SCOPES)('%s: has a chain, one missing link end and a learned edge', (scope) => {
    const [oldest, middle, newest] = ['first', 'second', 'last'].map((step) =>
      stored(scope, `brain_decisions:superseded-${step}`),
    );
    expect(oldest?.['superseded_by']).toBe(middle?.['id']);
    expect(middle).toMatchObject({ supersedes: oldest?.['id'], superseded_by: newest?.['id'] });
    expect(newest).toMatchObject({ supersedes: middle?.['id'], superseded_by: null });

    const incomplete = withStore(first.paths[scope], (db) =>
      db
        .prepare(
          `SELECT from_id, to_id, edge_type FROM brain_page_edges
           WHERE from_id NOT IN (SELECT id FROM brain_page_nodes)
              OR to_id NOT IN (SELECT id FROM brain_page_nodes)`,
        )
        .all(),
    );
    const intended = named(first, scope, 'brain_page_edges:missing-end');
    expect(incomplete.map((edge) => ({ ...edge }))).toEqual([intended.key]);
    const plan = memoryTablePlan(scope, 'brain_page_edges');
    if (!plan) throw new Error('brain_page_edges has no plan');
    const stays = (name: string): boolean =>
      memoryRowStays(plan, named(first, scope, `brain_page_edges:${name}`).inserted);
    expect(stays('learned')).toBe(true);
    expect(stays('current')).toBe(false);
  });

  it('has a document whose bytes match its digest and whose body links to another', () => {
    const row = stored('project', 'docs_attachments:current');
    const digest = String(row['sha256']);
    const bytes = readVerifiedBlobBytes(join(first.projectDir, '.cleo'), digest);
    if (!bytes) throw new Error('the document has no bytes');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(digest);

    const link = stored('project', 'docs_wikilinks:body-link');
    expect(link['from_slug']).toBe(row['slug']);
    expect(link['to_slug']).toBe(stored('project', 'docs_attachments:ended')['slug']);
    expect(bytes.toString('utf8')).toContain(`[[${link['to_slug']}]]`);
    expect(stored('project', 'docs_wikilinks:missing-end')['relation']).toBe('links-to');

    const plan = memoryTablePlan('project', 'docs_wikilinks');
    if (!plan) throw new Error('docs_wikilinks has no plan');
    const all = withStore(first.paths.project, (db) =>
      db.prepare('SELECT relation FROM docs_wikilinks').all(),
    ) as Array<{ relation: string }>;
    // Both kinds are there: links that are carried, and links that are rebuilt.
    expect(all.filter((edge) => !memoryRowStays(plan, edge))).toHaveLength(2);
    expect(all.length).toBeGreaterThan(2);
  });

  it('has a manifest date of every form that is written, and one id in both tables', () => {
    for (const table of ['docs_pipeline_manifest', 'pipeline_manifest']) {
      const date = (name: string): unknown => stored('project', `${table}:${name}`)['created_at'];
      expect(date('date-appended-day')).toBe('2026-01-02 00:00:00');
      expect(date('date-appended-instant')).toBe('2026-01-02T03:04:05.000Z 00:00:00');
      expect(date('date-ingested')).toBe('2026-01-02T03:04:05.678Z');
      expect(date('date-default')).toBe('2026-01-02 03:04:05');
    }
    expect(stored('project', 'pipeline_manifest:current')['id']).toBe(
      stored('project', 'docs_pipeline_manifest:current')['id'],
    );
  });

  it('has a session narrative that must not be carried', () => {
    expect(stored('project', 'session_narrative:current')['narrative']).not.toBe('');
    expect(memoryTablePlan('project', 'session_narrative')?.home).toBe('sqlite');
  });

  it('lets the product trace the graph from a named observation', async () => {
    // A store of its own: the trace opens it for writing.
    const stores = await buildSyntheticStores({ dir: emptyDir(), seed: 7, rows: 0 });
    const node = (name: string): string =>
      String(named(stores, 'project', `brain_page_nodes:${name}`).key['id']);
    const trace = (name: string, depth: number): Promise<Array<[string, number]>> =>
      worktreeScope.run({ worktreeRoot: stores.projectDir, projectHash: 'synthetic' }, async () =>
        (await traceBrainGraph(stores.projectDir, node(name), depth)).map((found) => [
          found.id,
          found.depth,
        ]),
      );
    expect(await trace('observation-current', 1)).toEqual([
      [node('observation-current'), 0],
      [node('current'), 1],
    ]);
    expect(await trace('observation-superseded-last', 2)).toEqual([
      [node('observation-superseded-last'), 0],
      [node('observation-superseded-second'), 1],
      [node('observation-superseded-first'), 2],
    ]);
  }, 300_000);

  it('leaves out of the seed comparison only indexes that exist', () => {
    const { db } = openWithVectors(first.paths.project);
    try {
      const names = plannedTables(db, 'project').map(({ name }) => name);
      expect(names).toEqual(expect.arrayContaining(NOT_COMPARED));
    } finally {
      db.close();
    }
  });

  it('gives the same rows for the same seed in any time zone, and others for another', async () => {
    vi.stubEnv('TZ', 'Pacific/Kiritimati');
    expect(new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset()).toBe(-840);
    const again = await buildSyntheticStores({ dir: emptyDir(), seed: 7, rows: 50 });
    vi.unstubAllEnvs();
    const other = await buildSyntheticStores({ dir: emptyDir(), seed: 8, rows: 50 });
    for (const scope of SCOPES) {
      expect(dump(again, scope)).toEqual(dump(first, scope));
      expect(dump(other, scope)).not.toEqual(dump(first, scope));
    }
  }, 300_000);

  it.each(SCOPES)('%s: holds no home path, no address and no time of the run', (scope) => {
    const text = JSON.stringify(dump(first, scope));
    expect(text).not.toMatch(/\/(Users|home|var|private|tmp)\//);
    expect(text).not.toContain(homedir());
    expect(text).not.toMatch(/\w@\w/);
    // Every date written is from January 2026; a column default would be today.
    const dates = text.match(/\b20\d\d-\d\d-\d\d/g) ?? [];
    expect(dates.length).toBeGreaterThan(100);
    expect(dates.filter((date) => !date.startsWith('2026-01-'))).toEqual([]);
  });
});

describe('where synthetic stores may be written', () => {
  const build = (dir: string): Promise<SyntheticStores> =>
    buildSyntheticStores({ dir, seed: 1, rows: 0 });

  /** A directory with a file that looks like a CLEO store. */
  function existingStore(): { dir: string; path: string; bytes: Buffer } {
    const dir = emptyDir();
    const path = join(dir, 'cleo.db');
    const bytes = Buffer.from('SQLite format 3\0 the only copy');
    writeFileSync(path, bytes);
    return { dir, path, bytes };
  }

  it('refuses a directory that holds a store', async () => {
    const { dir, path, bytes } = existingStore();
    await expect(build(dir)).rejects.toThrow(/empty directory/);
    expect(readdirSync(dir)).toEqual(['cleo.db']);
    expect(readFileSync(path)).toEqual(bytes);
  });

  it('refuses a directory that holds a link to a store', async () => {
    const { path, bytes } = existingStore();
    const dir = emptyDir();
    symlinkSync(path, join(dir, 'cleo.db'));
    await expect(build(dir)).rejects.toThrow(/empty directory/);
    expect(readdirSync(dir)).toEqual(['cleo.db']);
    expect(readFileSync(path)).toEqual(bytes);
  });

  it('refuses a link, even to an empty directory and with a trailing slash', async () => {
    const store = existingStore();
    const target = emptyDir();
    for (const [name, to] of [
      ['to-store', store.dir],
      ['to-empty', target],
    ] as const) {
      const link = join(emptyDir(), name);
      symlinkSync(to, link);
      await expect(build(link)).rejects.toThrow(/not a link/);
      await expect(build(`${link}/`)).rejects.toThrow(/not a link/);
    }
    expect(readdirSync(target)).toEqual([]);
    expect(readFileSync(store.path)).toEqual(store.bytes);
  });

  it('refuses a store file and a directory that does not exist', async () => {
    const { path, bytes } = existingStore();
    await expect(build(path)).rejects.toThrow(/existing directory/);
    expect(readFileSync(path)).toEqual(bytes);
    const missing = join(emptyDir(), 'missing');
    await expect(build(missing)).rejects.toThrow(/existing directory/);
    expect(existsSync(missing)).toBe(false);
  });

  it('ignores an environment that names another store', async () => {
    const live = join(emptyDir(), '.cleo');
    mkdirSync(live);
    vi.stubEnv('CLEO_DIR', live);
    vi.stubEnv('CLEO_ROOT', join(live, '..'));
    const stores = await build(emptyDir());
    expect(existsSync(stores.paths.project)).toBe(true);
    expect(readdirSync(live)).toEqual([]);
  }, 300_000);
});
