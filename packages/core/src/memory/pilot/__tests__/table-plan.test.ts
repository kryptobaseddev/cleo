/**
 * Every table a store really creates has a place in the AKB memory pilot
 * (T16114).
 *
 * The table and column sets come from `sqlite_master` and `PRAGMA table_info`
 * of fresh stores in a temporary folder, built through the runtime path like
 * Gate A (`store/__tests__/table-classification-gate.test.ts`), plus the search
 * indexes that searches create later. The registry's names are checked too, so
 * a table that only some stores hold cannot be missed.
 *
 * @task T16114
 * @epic T14723
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { MemoryDateForm, TableScope } from '@cleocode/contracts';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { rebuildDocsFts } from '../../../docs/docs-fts.js';
import { rebuildDocsWikilinks, syncDocBodyWikilinks } from '../../../docs/wikilinks.js';
import { ensureGlobalAgentRegistryDb } from '../../../store/agent-registry-store.js';
import { createAttachmentStore } from '../../../store/attachment-store.js';
import { bindConduitDomain } from '../../../store/conduit-sqlite.js';
import { _resetDualScopeDbCache, openDualScopeDb } from '../../../store/dual-scope-db.js';
import { getBrainDb } from '../../../store/memory-sqlite.js';
import { getNexusDb } from '../../../store/nexus-sqlite.js';
import { DOCS_WIKILINK_RELATIONS } from '../../../store/schema/attachments.js';
import { BRAIN_EDGE_PLASTICITY_CLASSES } from '../../../store/schema/cleo-shared/brain.js';
import { openSkillsDb } from '../../../store/skills-db.js';
import { getDb } from '../../../store/sqlite.js';
import { getTableRegistry } from '../../../store/table-classification.js';
import { attachments } from '../../../store/tasks-schema.js';
import { ensureFts5Tables } from '../../brain-search.js';
import { memoryRowStays, memoryTablePlan } from '../table-plan.js';

// The registry already knows every `*_registered` table; the plan does not.
vi.mock('../../../store/table-classification.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../store/table-classification.js')>();
  return {
    ...original,
    classifyTable: (scope: TableScope, table: string) =>
      table.endsWith('_registered')
        ? { ...original.classifyTable(scope, 'cleo_trigger_suspend'), table }
        : original.classifyTable(scope, table),
  };
});

const SCOPES = ['project', 'global'] as const;
const CORE_SRC = resolve(import.meta.dirname, '../../..');
/** Column names that hold a date in these stores. */
const DATE_COLUMN = /(^|_)(at|date|timestamp|ts)$/;

type Dates = Record<string, MemoryDateForm>;
const utc = (...columns: string[]): Dates =>
  Object.fromEntries(columns.map((column) => [column, 'utc-text']));
const VALIDITY = ['updated_at', 'valid_at', 'invalid_at', 'tier_promoted_at', 'expired_at'];

/**
 * Every carried table with its dates, written out again on purpose: carrying
 * one more table, or changing how a date is read, must be decided here too.
 */
const CARRIED: Record<string, Dates> = {
  brain_attention: { created_at: 'utc-ms', expires_at: 'utc-ms' },
  brain_decisions: { ...utc('created_at', ...VALIDITY), validator_run_at: 'utc-ms' },
  brain_learnings: utc('created_at', ...VALIDITY),
  brain_memory_links: utc('created_at'),
  brain_observations: utc('created_at', 'validated_at', ...VALIDITY),
  brain_page_edges: utc('created_at', 'last_reinforced_at', 'last_depressed_at'),
  brain_page_nodes: utc('created_at', 'updated_at', 'last_activity_at'),
  brain_patterns: utc('extracted_at', 'last_seen_at', ...VALIDITY),
  brain_sticky_notes: utc('created_at', 'updated_at'),
  brain_sticky_tags: {},
  brain_task_observations: utc('created_at'),
  conduit_attachment_versions: utc('created_at'),
  conduit_attachments: utc('created_at', 'expires_at'),
  conduit_doc_heads: utc('updated_at'),
  decision_adr_links: utc('created_at', 'updated_at'),
  docs_attachment_refs: utc('attached_at'),
  docs_attachments: utc('created_at'),
  docs_manifest_entries: { created_at: 'utc-text', date: 'not-utc' },
  docs_pipeline_manifest: { created_at: 'not-utc', archived_at: 'utc-text' },
  docs_wikilinks: utc('derived_at'),
  pipeline_manifest: { created_at: 'not-utc', archived_at: 'utc-text' },
};

/** Dates of tables that stay, each read from the writer named beside it. */
const CITED_DATES: Array<[TableScope, string, Dates]> = [
  // memory/session-narrative.ts: Date.now()
  ['project', 'session_narrative', { last_updated_at: 'utc-ms' }],
  // adrs/sync.ts: toISOString() for the row, front matter for the other two
  [
    'project',
    'architecture_decisions',
    { ...utc('created_at', 'updated_at'), date: 'not-utc', accepted_at: 'not-utc' },
  ],
  // memory/nexus-plasticity.ts: toISOString() without its zone
  ['project', 'nexus_relation_weights', utc('last_accessed_at')],
  // memory/surprisal-tree.ts: toISOString()
  ['project', 'brain_memory_trees', utc('created_at', 'updated_at')],
  // conduit/local-transport.ts: toISOString()
  ['project', 'conduit_messages', utc('created_at', 'delivered_at', 'read_at')],
  // llm/pi/pi-session-storage.ts: whatever the caller of appendEntry passes
  ['project', 'pi_session_entries', { ts: 'not-utc' }],
  // store/session-store.ts: the column default, datetime('now')
  ['project', 'tasks_session_handoff_entries', utc('created_at')],
  // nexus/user-profile.ts and nexus/sigil.ts: toISOString()
  ['global', 'nexus_user_profile', utc('first_observed_at', 'last_reinforced_at')],
  ['global', 'nexus_sigils', utc('created_at', 'updated_at')],
];

let testRoot: string;
let projectDir: string;
const stores: Partial<Record<TableScope, DatabaseSync>> = {};

function storeOf(scope: TableScope): DatabaseSync {
  const db = stores[scope];
  if (!db) throw new Error(`the ${scope} store was not built`);
  return db;
}

function tablesOf(scope: TableScope): string[] {
  const rows = storeOf(scope)
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function columnsOf(scope: TableScope, table: string): Array<{ name: string; type: string }> {
  return storeOf(scope).prepare(`PRAGMA table_info("${table}")`).all() as Array<{
    name: string;
    type: string;
  }>;
}

const unplanned = (scope: TableScope, tables: string[]): string[] =>
  tables.filter((table) => memoryTablePlan(scope, table) === undefined);

beforeAll(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  testRoot = mkdtempSync(join(tmpdir(), 'akb-table-plan-'));
  projectDir = join(testRoot, 'project');
  mkdirSync(join(projectDir, '.cleo'), { recursive: true });
  const globalDir = join(testRoot, 'cleo');
  mkdirSync(globalDir, { recursive: true });
  vi.stubEnv('CLEO_HOME', globalDir);

  const project = await openDualScopeDb('project', projectDir);
  await getDb(projectDir);
  await getBrainDb(projectDir);
  await getNexusDb(projectDir);
  await bindConduitDomain(projectDir);
  stores.project = project.db.$client;
  ensureFts5Tables(stores.project);
  await rebuildDocsFts(projectDir, stores.project);

  const global = await openDualScopeDb('global');
  await ensureGlobalAgentRegistryDb();
  await openSkillsDb();
  stores.global = global.db.$client;
}, 300_000);

afterAll(() => {
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(testRoot, { recursive: true, force: true });
});

describe('AKB pilot table plan', () => {
  it('reads real stores, search and wikilink tables included', () => {
    expect(tablesOf('project').length).toBeGreaterThan(150);
    expect(tablesOf('global').length).toBeGreaterThan(60);
    expect(tablesOf('project')).toEqual(
      expect.arrayContaining([
        'brain_observations_fts',
        'conduit_messages_fts',
        'docs_fts',
        'docs_wikilinks',
      ]),
    );
  });

  it.each(SCOPES)('%s: plans every table the store or the registry names', (scope) => {
    const registered = Object.keys(getTableRegistry(scope).tables);
    expect(
      unplanned(scope, [...tablesOf(scope), ...registered]),
      'Add each table to memory/pilot/table-plan.ts.',
    ).toEqual([]);
  });

  it('reports a table nobody planned', () => {
    storeOf('project').exec('CREATE TABLE brain_invented (id TEXT PRIMARY KEY)');
    try {
      expect(unplanned('project', tablesOf('project'))).toEqual(['brain_invented']);
    } finally {
      storeOf('project').exec('DROP TABLE brain_invented');
    }
  });

  it('reports a table the registry knows but the plan does not, whatever its prefix', () => {
    const names = ['nexus', 'tasks', 'skills', 'telemetry', 'agent_registry', 'brain', 'conduit'];
    const tables = names.map((prefix) => `${prefix}_registered`);
    for (const scope of SCOPES) expect(unplanned(scope, tables)).toEqual(tables);
  });

  it.each(SCOPES)('%s: carries exactly the pinned tables, with the pinned dates', (scope) => {
    const tables = tablesOf(scope);
    const carried = tables.filter((table) => memoryTablePlan(scope, table)?.home === 'carried');
    expect(carried).toEqual(
      Object.keys(CARRIED)
        .filter((table) => tables.includes(table))
        .sort(),
    );
    for (const table of carried) {
      expect(memoryTablePlan(scope, table)?.dates, table).toEqual(CARRIED[table]);
    }
  });

  it('pins no carried table that neither store has', () => {
    const real = new Set(SCOPES.flatMap(tablesOf));
    expect(Object.keys(CARRIED).filter((table) => !real.has(table))).toEqual([]);
  });

  it.each(CITED_DATES)('%s %s: dates read as their writer stores them', (scope, table, dates) => {
    expect(memoryTablePlan(scope, table)?.dates).toEqual(dates);
  });

  it.each(SCOPES)('%s: says of every date column whether it is UTC', (scope) => {
    const wrong: string[] = [];
    for (const table of tablesOf(scope)) {
      const dates = memoryTablePlan(scope, table)?.dates;
      if (!dates) continue; // another domain's table
      for (const { name, type } of columnsOf(scope, table)) {
        const form = dates[name];
        if (form === undefined) {
          if (DATE_COLUMN.test(name)) wrong.push(`${table}.${name}: not declared`);
        } else if ((form === 'utc-ms') !== /INT/i.test(type)) {
          wrong.push(`${table}.${name}: ${form}, but the column is ${type}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('declares no date column that neither store has', () => {
    const real = new Set(
      SCOPES.flatMap((scope) =>
        tablesOf(scope).flatMap((table) =>
          columnsOf(scope, table).map(({ name }) => `${table}.${name}`),
        ),
      ),
    );
    const declared = SCOPES.flatMap((scope) =>
      tablesOf(scope).flatMap((table) =>
        Object.keys(memoryTablePlan(scope, table)?.dates ?? {}).map((name) => `${table}.${name}`),
      ),
    );
    expect(declared.length).toBeGreaterThan(50);
    expect(declared.filter((column) => !real.has(column))).toEqual([]);
  });

  it('gives a reason to stay, or a rebuild function that exists', () => {
    for (const scope of SCOPES) {
      for (const table of tablesOf(scope)) {
        const plan = memoryTablePlan(scope, table);
        if (plan?.home === 'sqlite') expect(plan.reason, table).not.toBe('');
        const rebuild =
          plan?.home === 'derived'
            ? plan.rebuild
            : plan?.home === 'carried'
              ? plan.rowsThatStay?.rebuild
              : undefined;
        if (!rebuild) continue;
        const source = readFileSync(join(CORE_SRC, `${rebuild.module}.ts`), 'utf8');
        expect(source, table).toMatch(
          new RegExp(`^export (async )?function ${rebuild.fn}\\b`, 'm'),
        );
      }
    }
  });

  it('lets an index shadow follow its index, not the table it indexes', () => {
    expect(memoryTablePlan('project', 'brain_decisions')?.home).toBe('carried');
    expect(memoryTablePlan('project', 'brain_decisions_fts_data')?.home).toBe('derived');
    expect(memoryTablePlan('project', 'brain_embeddings_vector_chunks00')?.home).toBe('derived');
    expect(memoryTablePlan('project', 'conduit_messages_fts_idx')).toEqual({
      ...memoryTablePlan('project', 'conduit_messages_fts'),
      dates: {},
    });
  });

  it.each(SCOPES)('%s: transcripts, learning tables and learned edges stay in SQLite', (scope) => {
    for (const table of [
      'brain_transcript_events',
      'brain_session_narrative',
      'brain_retrieval_log',
      'brain_usage_log',
      'brain_plasticity_events',
      'brain_weight_history',
      'brain_modulators',
    ]) {
      expect(memoryTablePlan(scope, table)?.home, table).toBe('sqlite');
    }

    const edges = memoryTablePlan(scope, 'brain_page_edges');
    if (!edges) throw new Error('brain_page_edges has no plan');
    // From the schema's own list, so a new learning class fails here.
    for (const plasticity_class of BRAIN_EDGE_PLASTICITY_CLASSES) {
      expect(memoryRowStays(edges, { edge_type: 'supersedes', plasticity_class })).toBe(
        plasticity_class !== 'static',
      );
    }
    const relearned = { edge_type: 'co_retrieved', plasticity_class: 'static' };
    expect(memoryRowStays(edges, relearned)).toBe(true);
  });

  it('keeps session and personal text in SQLite and says so', () => {
    for (const [scope, table] of [
      ['project', 'session_narrative'],
      ['project', 'pi_session_entries'],
      ['project', 'tasks_sessions'],
      ['project', 'tasks_session_handoff_entries'],
      ['project', 'tasks_lead_records'],
      ['project', 'tasks_saved_records'],
      ['global', 'nexus_user_profile'],
    ] as const) {
      const plan = memoryTablePlan(scope, table);
      expect(plan, table).toMatchObject({
        home: 'sqlite',
        reason: expect.stringContaining('private, and by default AKB cannot erase'),
      });
      expect(plan?.dates, table).not.toBeNull();
    }
  });

  it('carries exactly the wikilinks that emptying the table and rebuilding loses', async () => {
    const store = createAttachmentStore();
    for (const slug of ['doc-a', 'doc-b']) {
      const { id } = await store.put(
        Buffer.from(`# ${slug}`, 'utf8'),
        { kind: 'blob', mime: 'text/markdown' } as Parameters<typeof store.put>[1],
        'task',
        'T1',
        'table-plan-test',
        projectDir,
        { slug, type: 'adr' },
      );
      const db = await getDb(projectDir);
      await db
        .update(attachments)
        .set({ topics: JSON.stringify(['shared']), relatedTasks: JSON.stringify(['T1']) })
        .where(eq(attachments.id, id))
        .run();
    }
    await syncDocBodyWikilinks('doc-a', ['doc-b'], { projectRoot: projectDir });
    await rebuildDocsWikilinks({ projectRoot: projectDir });

    const plan = memoryTablePlan('project', 'docs_wikilinks');
    if (!plan) throw new Error('docs_wikilinks has no plan');
    const read = () =>
      storeOf('project')
        .prepare(
          'SELECT from_slug, to_slug, relation, to_is_task FROM docs_wikilinks ORDER BY 1, 2, 3',
        )
        .all() as Array<Record<string, string | number | null>>;
    const before = read();
    expect(before.filter((row) => !memoryRowStays(plan, row))).toEqual([
      expect.objectContaining({ from_slug: 'doc-a', to_slug: 'doc-b', relation: 'links-to' }),
    ]);

    storeOf('project').exec('DELETE FROM docs_wikilinks');
    await rebuildDocsWikilinks({ projectRoot: projectDir });
    const rebuilt = before.filter((row) => memoryRowStays(plan, row));
    expect(rebuilt.length).toBeGreaterThan(0);
    expect(read()).toEqual(rebuilt);

    // A new relation must be placed on one side by hand.
    const moved = DOCS_WIKILINK_RELATIONS.filter((relation) => !memoryRowStays(plan, { relation }));
    expect(moved).toEqual(['links-to']);
  });
});
