/**
 * T13118: every table the runtime binds through `tasks-schema.ts` has foreign
 * keys only into tables the runtime also binds, and the bound ADR and manifest
 * writers store rows naming live tasks and sessions with foreign keys ON.
 *
 * The class (gh#1107, T13111, T13118): a bare table stays the runtime binding
 * while its FK points at a bare twin the runtime stopped writing (`tasks`,
 * `sessions`, `lifecycle_*`). That twin is empty, so every row naming a live
 * id fails `FOREIGN KEY constraint failed`. Production opens enforce FKs; the
 * tasks bind turns them off under VITEST (sqlite.ts), which is why no writer
 * test ever saw it. The static check below catches the class for any table,
 * present or future; the runtime checks turn FKs back on and run the writers.
 *
 * @task T13118
 * @epic T12323
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getTableName, is } from 'drizzle-orm';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { linkPipelineAdr } from '../../adrs/link-pipeline.js';
import { syncAdrsToDb } from '../../adrs/sync.js';
import { heartbeat, listAgentInstances, registerAgent } from '../../agents/registry.js';
import {
  pipelineManifestAppend,
  pipelineManifestLink,
} from '../../memory/pipeline-manifest-sqlite.js';
import { bindTasksDomain, closeDb } from '../sqlite.js';
import * as schema from '../tasks-schema.js';

/** Physical table name → export key, for every table the runtime binds. */
function boundTables(): Map<string, string> {
  const bound = new Map<string, string>();
  for (const [key, value] of Object.entries(schema)) {
    if (is(value, SQLiteTable)) bound.set(getTableName(value), key);
  }
  return bound;
}

describe('the runtime binding has no FK into an unbound table (T13118)', () => {
  it('every bound table references only bound tables (drizzle definitions)', () => {
    const bound = boundTables();
    const dangling: string[] = [];
    for (const [key, value] of Object.entries(schema)) {
      if (!is(value, SQLiteTable)) continue;
      for (const fk of getTableConfig(value).foreignKeys) {
        const ref = fk.reference();
        const target = getTableName(ref.foreignTable);
        if (!bound.has(target)) {
          const cols = ref.columns.map((c) => c.name).join(',');
          dangling.push(`${key} (${getTableName(value)}).${cols} -> ${target}`);
        }
      }
    }
    expect(dangling).toEqual([]);
  });

  it('the ADR family, experiments and the manifests are bound to their prefixed twins', () => {
    expect(getTableName(schema.architectureDecisions)).toBe('tasks_architecture_decisions');
    expect(getTableName(schema.adrTaskLinks)).toBe('tasks_adr_task_links');
    expect(getTableName(schema.adrRelations)).toBe('tasks_adr_relations');
    expect(getTableName(schema.experiments)).toBe('tasks_experiments');
    expect(getTableName(schema.manifestEntries)).toBe('docs_manifest_entries');
    expect(getTableName(schema.pipelineManifest)).toBe('docs_pipeline_manifest');
  });
});

let root: string;
let savedCleoDir: string | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-runtime-fk-T13118-')));
  mkdirSync(join(root, '.cleo', 'adrs'), { recursive: true });
  savedCleoDir = process.env['CLEO_DIR'];
  process.env['CLEO_DIR'] = join(root, '.cleo');
});

afterEach(() => {
  closeDb();
  if (savedCleoDir === undefined) delete process.env['CLEO_DIR'];
  else process.env['CLEO_DIR'] = savedCleoDir;
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const SESSION = 'ses_20261003000000_t13118';

/** Open the project's tasks domain (migrating it) with foreign keys enforced, as production does. */
async function open(): Promise<DatabaseSync> {
  const binding = await bindTasksDomain(root);
  binding.native.exec('PRAGMA foreign_keys=ON');
  return binding.native;
}

/** A live session and three live tasks, written through the runtime binding (`tasks_*`). */
async function seedLive(): Promise<void> {
  const drizzle = (await bindTasksDomain(root)).db;
  await drizzle
    .insert(schema.sessions)
    .values({ id: SESSION, name: 'bound', status: 'active' })
    .run();
  for (const [id, type] of [
    ['T001', 'epic'],
    ['T002', 'task'],
    ['T003', 'task'],
  ] as const) {
    await drizzle
      .insert(schema.tasks)
      .values({ id, title: `live ${id}`, status: 'pending', type, position: 0 })
      .run();
  }
}

const count = (db: DatabaseSync, table: string): number =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

function writeAdr(id: string, slug: string, fields: Record<string, string>): void {
  const lines = Object.entries(fields).map(([k, v]) => `**${k}**: ${v}`);
  writeFileSync(
    join(root, '.cleo', 'adrs', `${id}-${slug}.md`),
    `# ${id}: ${slug}\n\n${lines.join('\n')}\n\n---\n\nBody.\n`,
  );
}

describe('the bound writers store rows naming live ids with foreign keys on (T13118)', () => {
  it('the migrated store has no physical FK from a bound table into an unbound one', async () => {
    const db = await open();
    const bound = boundTables();
    const dangling: string[] = [];
    for (const table of bound.keys()) {
      const fks = db.prepare(`PRAGMA foreign_key_list("${table}")`).all() as Array<{
        table: string;
        from: string;
      }>;
      for (const fk of fks) {
        if (!bound.has(fk.table)) dangling.push(`${table}.${fk.from} -> ${fk.table}`);
      }
    }
    expect(dangling).toEqual([]);
  });

  it('cleo adr sync stores the ADR and every task link, where the bare tables refused the link', async () => {
    const db = await open();
    await seedLive();
    expect(count(db, 'tasks')).toBe(0);

    // The old binding: the bare link's task_id FK points at the empty bare `tasks` twin.
    db.prepare(
      "INSERT INTO architecture_decisions (id, title, status, content, file_path, date, created_at) VALUES ('ADR-900', 'bare', 'accepted', 'x', 'x', '2026-10-03', '2026-10-03T00:00:00.000Z')",
    ).run();
    expect(() =>
      db.prepare("INSERT INTO adr_task_links (adr_id, task_id) VALUES ('ADR-900', 'T002')").run(),
    ).toThrow(/FOREIGN KEY/);

    writeAdr('ADR-001', 'first', {
      Status: 'accepted',
      Date: '2026-10-03',
      'Related Tasks': 'T001, T002',
    });
    writeAdr('ADR-002', 'second', {
      Status: 'proposed',
      Date: '2026-10-03',
      Supersedes: 'ADR-001',
      'Related Tasks': 'T003',
    });
    // Twice: the second run updates in place (and resolves the supersedes link).
    for (const pass of [1, 2]) {
      const result = await syncAdrsToDb(root);
      expect(result.errors, `pass ${pass}`).toEqual([]);
    }
    expect(count(db, 'tasks_architecture_decisions')).toBe(2);
    const links = db
      .prepare('SELECT adr_id, task_id FROM tasks_adr_task_links ORDER BY adr_id, task_id')
      .all();
    expect(links).toEqual([
      { adr_id: 'ADR-001', task_id: 'T001' },
      { adr_id: 'ADR-001', task_id: 'T002' },
      { adr_id: 'ADR-002', task_id: 'T003' },
    ]);
    const second = db
      .prepare("SELECT supersedes_id FROM tasks_architecture_decisions WHERE id = 'ADR-002'")
      .get() as { supersedes_id: string | null };
    expect(second.supersedes_id).toBe('ADR-001');
    // Nothing reached the bare twins beyond the probe row above.
    expect(count(db, 'adr_task_links')).toBe(0);
    expect(count(db, 'architecture_decisions')).toBe(1);
    expect((db.prepare('PRAGMA foreign_key_check').all() as unknown[]).length).toBe(0);
  });

  it('the lifecycle ADR link stores implements links and ADR relations naming a live task', async () => {
    const db = await open();
    await seedLive();
    writeAdr('ADR-010', 'base', { Status: 'accepted', Date: '2026-10-03' });
    writeAdr('ADR-011', 'linked', {
      Status: 'accepted',
      Date: '2026-10-03',
      'Related Tasks': 'T001',
      'Related ADRs': 'ADR-010',
    });
    expect((await syncAdrsToDb(root)).errors).toEqual([]);

    const result = await linkPipelineAdr(root, 'T001');
    expect(result.errors).toEqual([]);
    expect(result.linked).toEqual([{ adrId: 'ADR-011', taskId: 'T001' }]);
    expect(
      db.prepare("SELECT link_type FROM tasks_adr_task_links WHERE task_id = 'T001'").all(),
    ).toEqual([{ link_type: 'implements' }]);
    expect(count(db, 'tasks_adr_relations')).toBe(1);
    expect((db.prepare('PRAGMA foreign_key_check').all() as unknown[]).length).toBe(0);
  });

  it('an agent registered with a live session, task and parent is stored, where the bare table refused it', async () => {
    const db = await open();
    await seedLive();
    // The old binding: the physical bare table's session_id / task_id FKs point at empty twins.
    expect(() =>
      db
        .prepare(
          "INSERT INTO agent_instances (id, agent_type, status, session_id) VALUES ('agt_bare', 'executor', 'starting', ?)",
        )
        .run(SESSION),
    ).toThrow(/FOREIGN KEY/);

    const parent = await registerAgent({ agentType: 'orchestrator' }, root);
    const child = await registerAgent(
      { agentType: 'executor', sessionId: SESSION, taskId: 'T002', parentAgentId: parent.id },
      root,
    );
    await heartbeat(child.id, root);
    const listed = await listAgentInstances({ sessionId: SESSION }, root);
    expect(listed.map((a) => [a.id, a.taskId, a.parentAgentId])).toEqual([
      [child.id, 'T002', parent.id],
    ]);
    expect(count(db, 'tasks_agent_instances')).toBe(2);
    expect(count(db, 'agent_instances')).toBe(0);
    expect((db.prepare('PRAGMA foreign_key_check').all() as unknown[]).length).toBe(0);
  });

  it('the pipeline manifest append and link store rows naming live tasks', async () => {
    const db = await open();
    await seedLive();
    mkdirSync(join(root, '.cleo', 'agent-outputs'), { recursive: true });
    writeFileSync(join(root, '.cleo', 'agent-outputs', 'T002-research-proof.md'), '# proof\n');
    const appended = await pipelineManifestAppend(
      {
        id: 'T002-research-proof',
        file: '.cleo/agent-outputs/T002-research-proof.md',
        title: 'proof',
        date: '2026-10-03',
        status: 'completed',
        agent_type: 'research',
        topics: ['T002'],
        key_findings: ['proof'],
        actionable: false,
        needs_followup: [],
        linked_tasks: ['T002'],
      },
      root,
    );
    expect(appended.success).toBe(true);
    const linked = await pipelineManifestLink('T003', 'T002-research-proof', undefined, root);
    expect(linked.success).toBe(true);
    expect(
      db
        .prepare("SELECT task_id FROM docs_pipeline_manifest WHERE id = 'T002-research-proof'")
        .get(),
    ).toEqual({ task_id: 'T002' });
    expect(count(db, 'pipeline_manifest')).toBe(0);
    expect((db.prepare('PRAGMA foreign_key_check').all() as unknown[]).length).toBe(0);
  });
});
