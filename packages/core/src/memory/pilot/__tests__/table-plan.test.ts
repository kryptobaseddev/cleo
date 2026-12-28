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
import type { TableScope } from '@cleocode/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { rebuildDocsFts } from '../../../docs/docs-fts.js';
import { ensureGlobalAgentRegistryDb } from '../../../store/agent-registry-store.js';
import { bindConduitDomain } from '../../../store/conduit-sqlite.js';
import { _resetDualScopeDbCache, openDualScopeDb } from '../../../store/dual-scope-db.js';
import { getBrainDb } from '../../../store/memory-sqlite.js';
import { getNexusDb } from '../../../store/nexus-sqlite.js';
import { BRAIN_EDGE_PLASTICITY_CLASSES } from '../../../store/schema/cleo-shared/brain.js';
import { openSkillsDb } from '../../../store/skills-db.js';
import { getDb } from '../../../store/sqlite.js';
import { getTableRegistry } from '../../../store/table-classification.js';
import { ensureFts5Tables } from '../../brain-search.js';
import { memoryRowStays, memoryTablePlan } from '../table-plan.js';

const SCOPES = ['project', 'global'] as const;
const CORE_SRC = resolve(import.meta.dirname, '../../..');
/** Column names that hold a date in these stores. */
const DATE_COLUMN = /(^|_)(at|date|timestamp)$/;

let testRoot: string;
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
  const projectDir = join(testRoot, 'project');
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
        if (plan?.home !== 'derived') continue;
        const source = readFileSync(join(CORE_SRC, `${plan.rebuild.module}.ts`), 'utf8');
        expect(source, table).toMatch(
          new RegExp(`^export (async )?function ${plan.rebuild.fn}\\b`, 'm'),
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
});
