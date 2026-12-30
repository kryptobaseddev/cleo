/**
 * Builds one synthetic project store and one synthetic global store for the
 * AKB memory pilot tests: every planned table that accepts a row filled, and
 * every awkward row findable by name (T16116).
 *
 * The stores come from CLEO's own opening code; only the rows are made here.
 * The table plan decides which tables need rows, so a newly planned table
 * without a template stops the build. Rows go in as raw SQL, because the point
 * is to hold rows no writer API would produce on request; this file lives under
 * `__tests__` like `store/__tests__/brain-identity-fixture.ts`, so it is never
 * built, shipped, or pointed at a real store.
 *
 * @task T16116
 * @epic T14723
 */

import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import { extractWikilinkTargets } from '../../../docs/derive-links.js';
import { rebuildDocsFts } from '../../../docs/docs-fts.js';
import { rebuildDocsWikilinks, syncDocBodyWikilinks } from '../../../docs/wikilinks.js';
import { worktreeScope } from '../../../paths.js';
import { writeBlobStoreBytesSync } from '../../../store/blob-keep.js';
import {
  legacyDocIdentity,
  rebuildConduitAttachmentContributors,
} from '../../../store/conduit-doc-history.js';
import { bindConduitDomain } from '../../../store/conduit-sqlite.js';
import {
  openDualScopeDb,
  openDualScopeDbAtPath,
  resolveDualScopeDbPath,
} from '../../../store/dual-scope-db.js';
import { upsertEmbeddingRowsNative } from '../../../store/memory-accessor.js';
import { getBrainDb } from '../../../store/memory-sqlite.js';
import { mintedRowUid } from '../../../store/row-identity.js';
import { getDb } from '../../../store/sqlite.js';
import { withImmediateTransaction } from '../../../store/sync/clock-store.js';
import { encodeHlc, PRE_HLC_REPLICA } from '../../../store/sync/hlc.js';
import { classifyTable } from '../../../store/table-classification.js';
import { ensureFts5Tables } from '../../brain-search.js';
import { buildSurprisalTree } from '../../surprisal-tree.js';
import { memoryTablePlan } from '../table-plan.js';

type Value = string | number | null | Uint8Array;
type Row = Record<string, Value>;

/** Where, from what seed and how large to build. */
export interface SyntheticStoreOptions {
  /** An existing, empty, real directory. Anything else is refused. */
  readonly dir: string;
  /** The same seed and size give the same rows. */
  readonly seed: number;
  /** Extra memories per scope, each with a graph node and an edge. */
  readonly rows: number;
}

/** One row a test can ask for by name. */
export interface SyntheticRow {
  readonly table: string;
  /** Its primary key. */
  readonly key: Readonly<Row>;
  /** The columns it was inserted with; the store may have filled others. */
  readonly inserted: Readonly<Row>;
  /** True when it was inserted and then deleted, so no store may show it. */
  readonly deleted: boolean;
}

/** The two finished stores. Both files are closed. */
export interface SyntheticStores {
  readonly projectDir: string;
  /**
   * Planned tables this machine could not create, so nothing about them is
   * tested here: `brain_embeddings` where the vector extension does not load.
   */
  readonly absent: Readonly<Record<TableScope, readonly string[]>>;
  readonly paths: Readonly<Record<TableScope, string>>;
  /** Named rows by `<table>:<name>`, such as `brain_decisions:private`. */
  readonly named: Readonly<Record<TableScope, ReadonlyMap<string, SyntheticRow>>>;
}

/** Every row carries a date from here on, so a leaked "now" is easy to see. */
export const SYNTHETIC_EPOCH_MS = Date.UTC(2026, 0, 1);

/** The names every table without special cases has, in this order. */
const STAGES = ['current', 'ended', 'deleted'] as const;

const TYPED = [
  'brain_decisions',
  'brain_patterns',
  'brain_learnings',
  'brain_observations',
] as const;
type TypedTable = (typeof TYPED)[number];

/** Text column and id prefix of each memory table, and its name in the graph. */
const SHAPE: Readonly<Record<TypedTable, { text: string; prefix: string; node: string }>> = {
  brain_decisions: { text: 'decision', prefix: 'D', node: 'decision' },
  brain_patterns: { text: 'pattern', prefix: 'P', node: 'pattern' },
  brain_learnings: { text: 'insight', prefix: 'L', node: 'learning' },
  brain_observations: { text: 'narrative', prefix: 'O', node: 'observation' },
};

/** The rows each memory table holds by name; the position gives the id. */
const CASES = [
  ...STAGES,
  'same-id', // the same id in both scopes, with different text
  'private',
  'superseded-first',
  'superseded-second',
  'superseded-last',
  'same-text-a', // one text under two ids
  'same-text-b',
  'null-quality',
  'empty-text',
  'long-text',
  'non-ascii',
  'crlf',
  'date-sqlite',
  'date-iso',
  'date-iso-millis',
  'date-offset',
] as const;
type Case = (typeof CASES)[number];

/** Bulk ids start past every named one. */
const FIRST_BULK = 1_000;
const BATCH = 1_000;

const TASK = 'T1';
/** The project the global store names; a made-up id in the real form. */
const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
/** Who owns a private row. Search shows it to this peer only. */
const PEER = 'synthetic-peer';
const AGENT = 'synthetic-agent';
/** Bodies of the two documents that stay: the first links to the second and to nothing. */
const DOCS = [
  {
    slug: 'synthetic-doc-current',
    body: '# Current\n\nReplaces [[synthetic-doc-ended]] and names [[synthetic-doc-missing]].\n',
  },
  { slug: 'synthetic-doc-ended', body: '# Ended\r\n\r\nReplaced by a newer text.\r\n' },
  { slug: 'synthetic-doc-deleted', body: '# Deleted\n' },
] as const;

/** Every form a manifest `created_at` is written in, by the writer that does so. */
const MANIFEST_DATES = {
  // memory/pipeline-manifest-sqlite.ts entryToRow: the entry's date, then a time
  'date-appended-day': '2026-01-02 00:00:00',
  // the same writer, for an entry whose unchecked date is already an instant
  'date-appended-instant': '2026-01-02T03:04:05.000Z 00:00:00',
  // memory/manifest-ingestion.ts: the modification time of the file
  'date-ingested': '2026-01-02T03:04:05.678Z',
  // the column default, datetime('now')
  'date-default': '2026-01-02 03:04:05',
} as const;

const sha256 = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');
const iso = (ms: number): string => new Date(ms).toISOString();
const sqlText = (ms: number): string => iso(ms).slice(0, 19).replace('T', ' ');

/** A one-to-one scramble of 32 bits: different numbers never share an id. */
function scramble(n: number): number {
  let x = n >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
  return (x ^ (x >>> 16)) >>> 0;
}

const WORDS = 'queue cache index retry batch token parser writer reader ledger branch'.split(' ');

/** Ids and text of one scope, all from the seed. */
class Source {
  readonly scope: TableScope;
  readonly #seed: number;

  constructor(scope: TableScope, seed: number) {
    this.scope = scope;
    this.#seed = scramble(seed);
  }

  /** Id `n` of a memory table. No two scopes share one, except on purpose. */
  id(table: TypedTable, n: number, scope: TableScope = this.scope): string {
    const mixed = scramble((n * 2 + (scope === 'global' ? 1 : 0)) ^ this.#seed);
    return `${SHAPE[table].prefix}-${mixed.toString(16).padStart(8, '0')}`;
  }

  /** The id of a named memory. */
  named(table: TypedTable, name: Case): string {
    return this.id(table, CASES.indexOf(name), name === 'same-id' ? 'project' : this.scope);
  }

  node(table: TypedTable, name: Case): string {
    return `${SHAPE[table].node}:${this.named(table, name)}`;
  }

  /** Six words, different for each salt. */
  text(salt: string): string {
    const bytes = createHash('sha256').update(`${this.#seed}:${this.scope}:${salt}`).digest();
    const words = [...bytes.subarray(0, 6)].map((byte) => WORDS[byte % WORDS.length]);
    return `${words.join(' ')} ${bytes.toString('hex', 6, 10)}`;
  }

  /** Vector `n`, of the 384 numbers the vector index takes. */
  vector(n: number): Float32Array {
    return Float32Array.from(
      { length: 384 },
      (_, i) => scramble(this.#seed ^ (n * 384 + i + 1)) / 2 ** 32 - 0.5,
    );
  }
}

const RATIONALE = 'synthetic';

/** A memory row as its writer stores it, before a case changes it. */
function memoryRow(table: TypedTable, id: string, text: string, at: string): Row {
  // A decision is told apart by its rationale as well (memory/decisions.ts).
  const hashed = table === 'brain_decisions' ? `${text.trim()}\n${RATIONALE}` : text.trim();
  const common: Row = {
    id,
    [SHAPE[table].text]: text,
    quality_score: 0.7,
    valid_at: at,
    content_hash: sha256(hashed.toLowerCase()).slice(0, 16),
  };
  switch (table) {
    case 'brain_decisions':
      return {
        ...common,
        type: 'technical',
        rationale: RATIONALE,
        confidence: 'high',
        created_at: at,
      };
    case 'brain_patterns':
      return { ...common, type: 'workflow', context: 'synthetic', extracted_at: at };
    case 'brain_learnings':
      return { ...common, source: 'synthetic', confidence: 0.8, created_at: at };
    case 'brain_observations':
      return { ...common, type: 'discovery', title: 'Synthetic observation', created_at: at };
  }
}

/** What makes a named memory the case it is named for. */
function memoryCase(src: Source, table: TypedTable, name: Case): Row {
  const n = CASES.indexOf(name);
  const ms = SYNTHETIC_EPOCH_MS + n * 60_000;
  const closed = sqlText(ms + 3_600_000);
  const birth = table === 'brain_patterns' ? 'extracted_at' : 'created_at';
  const make = (text: string, more: Row = {}): Row => ({
    ...memoryRow(table, src.named(table, name), text, sqlText(ms)),
    ...more,
  });
  /** Patterns and learnings have no such column: there the graph edge says it. */
  const replacedBy = (next: Case, more: Row = {}): Row => ({
    invalid_at: closed,
    ...(table === 'brain_decisions' || table === 'brain_observations'
      ? { superseded_by: src.named(table, next) }
      : {}),
    ...(table === 'brain_decisions' ? { confirmation_state: 'superseded' } : {}),
    ...more,
  });
  const replaces = (previous: Case): Row =>
    table === 'brain_decisions' ? { supersedes: src.named(table, previous) } : {};
  const text = src.text(`${table}:${name}`);
  switch (name) {
    case 'ended':
      return make(text, { invalid_at: closed });
    case 'private':
      // Writers that name a peer keep the scope 'project' (memory/specialists.ts).
      return make(text, { peer_id: PEER });
    case 'superseded-first':
      return make(text, replacedBy('superseded-second'));
    case 'superseded-second':
      return make(text, replacedBy('superseded-last', replaces('superseded-first')));
    case 'superseded-last':
      return make(text, replaces('superseded-second'));
    case 'same-text-a':
    case 'same-text-b':
      return make(src.text(`${table}:same-text`));
    case 'null-quality':
      return make(text, { quality_score: null });
    case 'empty-text':
      return make('');
    case 'long-text':
      return make(`${text} `.repeat(5_000));
    case 'non-ascii':
      return make(`${text} \u00e9 e\u0301 \u4e2d\u6587 \u0639\u0631\u0628\u064a \u{1f9ea}`);
    case 'crlf':
      return make(`${text}\r\nsecond line\r\n`);
    case 'date-iso':
      return make(text, { [birth]: iso(ms).replace('.000Z', 'Z') });
    case 'date-iso-millis':
      return make(text, { [birth]: iso(ms + 123) });
    case 'date-offset':
      return make(text, { [birth]: iso(ms).replace('.000Z', '+02:00') });
    default:
      return make(text);
  }
}

/** Stored bytes and identity of document `i`. */
function docOf(src: Source, i: number) {
  const doc = DOCS[i];
  if (!doc) throw new Error(`no synthetic document ${i}`);
  const body = `${doc.body}\n${src.text(doc.slug)}\n`;
  const bytes = Buffer.from(body, 'utf8');
  const digest = sha256(bytes);
  const birth = iso(SYNTHETIC_EPOCH_MS + i * 60_000);
  const identity = legacyDocIdentity(doc.slug, birth, digest);
  const versionId = `synthetic-version-${i}`;
  return {
    slug: doc.slug,
    body,
    bytes,
    digest,
    identity,
    uid: identity.uid,
    versionId,
    versionUid: mintedRowUid('project', 'conduit_attachment_versions', [versionId], birth),
  };
}

/** The document identity row, from the product's own recipe, under its column names. */
function docIdentityRow(src: Source, i: number): Row {
  const row: Row = {};
  for (const [key, value] of Object.entries(docOf(src, i).identity)) {
    if (value === undefined) continue;
    row[key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)] = value;
  }
  return row;
}

function versionRow(src: Source, i: number, at: string): Row {
  const doc = docOf(src, i);
  return {
    id: doc.versionId,
    uid: doc.versionUid,
    attachment_uid: doc.uid,
    version_number: 1,
    author_agent_id: AGENT,
    storage_key: doc.digest,
    content_hash: doc.digest,
    original_size: doc.bytes.length,
    compressed_size: doc.bytes.length,
    tokens: 12,
    tokens_added: 12,
    created_at: at,
  };
}

function manifestRow(src: Source, id: string, createdAt: string): Row {
  const entry = {
    id,
    file: 'docs/synthetic.md',
    title: src.text(id),
    // The appending writer adds the time to whatever the entry says.
    date: createdAt.endsWith(' 00:00:00') ? createdAt.slice(0, -9) : createdAt.slice(0, 10),
    status: 'completed',
    agent_type: 'research',
    topics: ['synthetic'],
    key_findings: [],
    actionable: false,
    needs_followup: [],
    linked_tasks: [],
  };
  const { id: _id, status: _status, agent_type: type, date: _date, ...metadata } = entry;
  const content = JSON.stringify(entry);
  return {
    id,
    type,
    content,
    content_hash: sha256(content).slice(0, 16),
    source_file: entry.file,
    metadata_json: JSON.stringify(metadata),
    created_at: createdAt,
  };
}

type Template = (i: number) => Row;

/**
 * One template per table, called with 0 (current), 1 (ended, superseded or
 * otherwise closed, where the table can say so) and 2 (inserted, then deleted).
 * Row `i` of one table points at row `i` of another, so no survivor points at a
 * deleted row. Every date column is set: a default would be the time of the run.
 */
function templates(src: Source): Readonly<Record<string, Template>> {
  const ms = (i: number): number => SYNTHETIC_EPOCH_MS + i * 60_000;
  const at = (i: number): string => sqlText(ms(i));
  const later = (i: number): string => sqlText(ms(i) + 3_600_000);
  const stage = (i: number): (typeof STAGES)[number] => STAGES[i] ?? 'current';
  const key = (what: string, i: number): string => `synthetic-${what}-${stage(i)}`;
  const memory = (table: TypedTable, i: number): string => src.named(table, stage(i));
  const node = (table: TypedTable, i: number): string => src.node(table, stage(i));
  /** `value` on the closed row only. */
  const ended = (i: number, value: Row): Row => (i === 1 ? value : {});

  const narrative: Template = (i) => ({
    session_id: key('session', i),
    narrative: src.text(`narrative:${i}`),
    turn_count: 3,
    last_updated_at: ms(i),
    pivot_count: i,
  });
  const queue: Template = (i) => ({
    id: key('job', i),
    item_type: 'observation',
    item_id: memory('brain_observations', i),
    created_at: at(i),
    ...ended(i, { status: 'done', claimed_at: at(i), claimed_by: AGENT, completed_at: later(i) }),
  });
  const staged: Template = (i) => ({
    id: key('staged', i),
    source_table: 'brain_observations',
    source_id: memory('brain_observations', i),
    sweep_run_id: 'synthetic-sweep',
    action: i === 1 ? 'purge' : 'keep',
    created_at: at(i),
    ...ended(i, { validation_status: 'applied', new_invalid_at: later(i) }),
  });
  const manifestEntry: Template = (i) => ({
    id: key('entry', i),
    title: src.text(`entry:${i}`),
    date: `2026-01-0${i + 1}`,
    status: i === 1 ? 'archived' : 'completed',
    created_at: at(i),
  });
  /** The same ids in both manifest tables, which readers merge. */
  const manifest: Template = (i) => ({
    ...manifestRow(src, key('manifest', i), `2026-01-0${i + 1} 00:00:00`),
    ...ended(i, { status: 'archived', archived_at: iso(ms(i) + 3_600_000) }),
  });
  const adr: Template = (i) => ({
    id: key('adr', i),
    title: src.text(`adr:${i}`),
    content: src.text(`adr-body:${i}`),
    status: 'accepted',
    date: `2026-01-0${i + 1}`,
    accepted_at: `2026-01-0${i + 1}`,
    created_at: iso(ms(i)),
    updated_at: iso(ms(i)),
    ...(i === 0 ? { supersedes_id: key('adr', 1) } : {}),
    ...ended(i, { status: 'superseded', superseded_by_id: key('adr', 0) }),
  });
  const adrRelation: Template = (i) => ({
    from_adr_id: key('adr', i),
    to_adr_id: key('adr', i === 0 ? 1 : 0),
    relation_type: i === 0 ? 'supersedes' : 'related',
  });
  const adrTask: Template = (i) => ({ adr_id: key('adr', i), task_id: TASK, link_type: 'related' });
  // A table and its older name, which the product no longer writes, hold the same rows.
  const stickyTag: Template = (i) => ({ sticky_id: key('note', i), tag: 'synthetic' });
  const session: Template = (i) => ({
    id: key('session', i),
    name: 'synthetic session',
    agent: AGENT,
    started_at: iso(ms(i)),
    last_activity: iso(ms(i)),
    ...ended(i, { status: 'ended', ended_at: iso(ms(i) + 3_600_000) }),
  });
  const handoff: Template = (i) => ({
    id: i + 1,
    session_id: key('session', i),
    handoff_json: JSON.stringify({ note: src.text(`handoff:${i}`) }),
    created_at: at(i),
  });
  const releaseLink: Template = (i) => ({
    brain_entry_id: memory('brain_decisions', i),
    release_id: key('release', i),
    link_type: 'documented-in',
    created_at: iso(ms(i)),
    created_by: AGENT,
  });

  return {
    // Memory, beside the four typed tables that have cases of their own
    brain_sticky_notes: (i) => ({
      id: key('note', i),
      content: src.text(`note:${i}`),
      tags_json: '["synthetic"]',
      created_at: at(i),
      updated_at: later(i),
      ...ended(i, { status: 'archived' }),
    }),
    brain_sticky_tags: stickyTag,
    sticky_tags: stickyTag,
    brain_attention: (i) => ({
      id: key('attention', i),
      content: src.text(`attention:${i}`),
      scope_kind: i === 1 ? 'session' : 'global',
      scope_id: i === 1 ? key('session', i) : 'global',
      agent_id: AGENT,
      created_at: ms(i),
      ...ended(i, { status: 'discarded', expires_at: ms(i) + 3_600_000 }),
    }),
    brain_page_nodes: (i) => ({
      id: node('brain_decisions', i),
      node_type: 'decision',
      label: src.text(`node:${i}`),
      quality_score: 0.7,
      last_activity_at: at(i),
      created_at: at(i),
      updated_at: later(i),
    }),
    brain_page_edges: (i) => ({
      from_id: node('brain_decisions', i),
      to_id: node('brain_observations', i),
      edge_type: 'informed_by',
      weight: 1,
      provenance: 'synthetic',
      created_at: at(i),
    }),
    brain_memory_links: (i) => ({
      memory_type: 'decision',
      memory_id: memory('brain_decisions', i),
      task_id: TASK,
      link_type: 'applies_to',
      created_at: at(i),
    }),
    brain_task_observations: (i) => ({
      id: i + 1,
      observation_id: memory('brain_observations', i),
      task_id: TASK,
      created_at: at(i),
    }),
    session_narrative: narrative,
    brain_session_narrative: narrative,
    brain_transcript_events: (i) => ({
      id: key('event', i),
      session_id: key('session', i),
      seq: 1,
      role: 'user',
      block_type: 'text',
      content: src.text(`event:${i}`),
      created_at: iso(ms(i)),
      ...ended(i, { redacted_at: iso(ms(i) + 3_600_000) }),
    }),
    pi_session_entries: (i) => ({
      session_id: key('session', i),
      entry_id: key('pi-entry', i),
      type: 'message',
      payload_json: JSON.stringify({ message: { role: 'user', content: src.text(`pi:${i}`) } }),
      seq: 1,
      ts: iso(ms(i)),
    }),
    tasks_sessions: session,
    sessions: session,
    tasks_session_handoff_entries: handoff,
    session_handoff_entries: handoff,
    tasks_saved_records: (i) => {
      const text = src.text(`save:${i}`);
      return {
        id: key('save', i),
        kind: 'state',
        agent: AGENT,
        source: 'save',
        revision: i === 0 ? 2 : 1,
        ...(i === 0 ? { supersedes: key('save', 1) } : {}),
        digest: sha256(text),
        text,
        links_json: JSON.stringify({ tasks: [], prs: [], runs: [] }),
        parts_json: '[]',
        origin_json: JSON.stringify({ harness: 'synthetic' }),
        visibility: 'owner',
        project_id: PROJECT_ID,
        session_id: key('session', i),
        created_at: iso(ms(i === 0 ? 5 : i)),
      };
    },
    // Row 1 is retired by row 0, as a lead's directive is.
    tasks_lead_records: (i) => ({
      id: key('directive', i),
      kind: i === 0 ? 'retire' : 'directive',
      body_json: JSON.stringify(
        i === 0
          ? { reason: 'synthetic' }
          : { text: src.text(`directive:${i}`), source: 'synthetic' },
      ),
      ...(i === 0 ? { supersedes: key('directive', 1) } : {}),
      agent: AGENT,
      created_at: iso(ms(i === 0 ? 5 : i)),
    }),
    nexus_user_profile: (i) => ({
      trait_key: key('trait', i),
      trait_value: JSON.stringify(src.text(`trait:${i}`)),
      confidence: 0.6,
      source: 'synthetic',
      first_observed_at: iso(ms(i)),
      last_reinforced_at: iso(ms(i)),
      ...ended(i, { superseded_by: key('trait', 0) }),
    }),
    nexus_sigils: (i) => ({
      peer_id: key('peer', i),
      display_name: 'Synthetic peer',
      role: 'worker',
      system_prompt_fragment: src.text(`sigil:${i}`),
      created_at: iso(ms(i)),
      updated_at: iso(ms(i)),
    }),
    brain_retrieval_log: (i) => ({
      id: i + 1,
      query: src.text(`query:${i}`),
      entry_ids: JSON.stringify([memory('brain_observations', i)]),
      entry_count: 1,
      source: 'find',
      session_id: key('session', i),
      created_at: at(i),
    }),
    // The global store names the project too, and keeps ISO text (memory/quality-feedback.ts).
    brain_usage_log: (i) => ({
      id: i + 1,
      entry_id: memory('brain_observations', i),
      task_id: src.scope === 'global' ? `${PROJECT_ID}:${TASK}` : TASK,
      used: 1,
      outcome: i === 1 ? 'success' : 'unknown',
      created_at: src.scope === 'global' ? iso(ms(i)) : at(i),
    }),
    brain_plasticity_events: (i) => ({
      id: i + 1,
      source_node: node('brain_decisions', i),
      target_node: node('brain_observations', i),
      delta_w: 0.05,
      kind: i === 1 ? 'ltd' : 'ltp',
      timestamp: at(i),
      retrieval_log_id: i + 1,
    }),
    brain_weight_history: (i) => ({
      id: i + 1,
      edge_from_id: node('brain_decisions', i),
      edge_to_id: node('brain_observations', i),
      edge_type: 'co_retrieved',
      weight_before: 0.1,
      weight_after: 0.15,
      delta_weight: 0.05,
      event_kind: 'ltp',
      source_plasticity_event_id: i + 1,
      changed_at: at(i),
    }),
    brain_modulators: (i) => ({
      id: i + 1,
      modulator_type: 'task_completed',
      valence: 1,
      session_id: key('session', i),
      created_at: at(i),
    }),
    nexus_relation_weights: (i) => ({
      relation_id: key('relation', i),
      weight: 0.4,
      last_accessed_at: at(i),
      co_accessed_count: 2,
    }),
    brain_promotion_log: (i) => ({
      id: key('promotion', i),
      observation_id: memory('brain_observations', i),
      from_tier: 'short',
      to_tier: 'medium',
      score: 0.7,
      decided_at: at(i),
    }),
    brain_consolidation_events: (i) => ({
      id: i + 1,
      trigger: 'manual',
      step_results_json: '{}',
      duration_ms: 5,
      succeeded: i === 1 ? 0 : 1,
      started_at: at(i),
    }),
    brain_backfill_runs: (i) => ({
      id: key('backfill', i),
      kind: 'observation-promotion',
      created_at: at(i),
      ...ended(i, { status: 'approved', approved_at: later(i), approved_by: AGENT }),
    }),
    brain_observations_staging: staged,
    // Its older name: new project stores still get this table, beside the renamed one.
    brain_v2_candidate: staged,
    brain_deriver_queue: queue,
    deriver_queue: queue,
    brain_schema_meta: (i) => ({ key: key('meta', i), value: '1' }),

    // Documents
    docs_attachments: (i) => {
      const doc = docOf(src, i);
      return {
        id: key('attachment', i),
        sha256: doc.digest,
        attachment_json: JSON.stringify({
          kind: 'blob',
          sha256: doc.digest,
          storageKey: `${doc.digest.slice(0, 2)}/${doc.digest.slice(2)}.md`,
          mime: 'text/markdown',
          size: doc.bytes.length,
        }),
        created_at: iso(ms(i)),
        ref_count: 1,
        slug: doc.slug,
        type: 'note',
        lifecycle_status: i === 1 ? 'superseded' : 'accepted',
        ...(i === 0 ? { supersedes: key('attachment', 1) } : {}),
        ...ended(i, { superseded_by: key('attachment', 0) }),
        topics: '["synthetic"]',
        related_tasks: JSON.stringify([TASK]),
      };
    },
    docs_attachment_refs: (i) => ({
      attachment_id: key('attachment', i),
      owner_type: 'task',
      owner_id: TASK,
      attached_at: iso(ms(i)),
      attached_by: AGENT,
    }),
    docs_manifest_entries: manifestEntry,
    manifest_entries: manifestEntry,
    docs_pipeline_manifest: manifest,
    pipeline_manifest: manifest,
    conduit_attachments: (i) => docIdentityRow(src, i),
    conduit_attachment_versions: (i) => versionRow(src, i, iso(ms(i))),
    conduit_doc_heads: (i) => ({
      attachment_uid: docOf(src, i).uid,
      head_version_uid: docOf(src, i).versionUid,
      head_hlc: encodeHlc({ phys: ms(i), ctr: 0, replica: PRE_HLC_REPLICA }),
      updated_at: iso(ms(i)),
    }),
    decision_adr_links: (i) => ({
      decision_id: memory('brain_decisions', i),
      adr_slug: DOCS[i]?.slug ?? '',
      linked_by: AGENT,
      created_at: iso(ms(i)),
      updated_at: iso(ms(i)),
      ...ended(i, { status: 'revoked', revoked_by: AGENT, updated_at: iso(ms(i) + 3_600_000) }),
    }),
    conduit_doc_slug_aliases: (i) => ({
      slug: key('alias', i),
      doc_uid: docOf(src, i).uid,
      created_at: iso(ms(i)),
    }),
    conduit_doc_migration_ledger: (i) => ({
      slug: DOCS[i]?.slug ?? '',
      doc_uid: i === 1 ? null : docOf(src, i).uid,
      status: i === 1 ? 'dangling' : 'captured',
      reason: i === 1 ? 'synthetic: no bytes' : '',
      migrated_at: iso(ms(i)),
    }),
    conduit_attachment_approvals: (i) => ({
      id: key('approval', i),
      attachment_uid: docOf(src, i).uid,
      version_uid: docOf(src, i).versionUid,
      reviewer_agent_id: AGENT,
      status: i === 1 ? 'rejected' : 'approved',
      version_reviewed: 1,
      created_at: iso(ms(i)),
      updated_at: iso(ms(i)),
    }),
    docs_publications: (i) => ({
      owner_id: TASK,
      blob_name: DOCS[i]?.slug ?? '',
      published_path: `docs/${DOCS[i]?.slug}.md`,
      last_blob_sha: docOf(src, i).digest,
      published_at: iso(ms(i)),
    }),
    // Opaque bytes: enough to copy and compare, not a document the CRDT can load.
    section_crdt_states: (i) => ({
      attachment_uid: docOf(src, i).uid,
      section_id: 'synthetic-section',
      snapshot: Buffer.from([0, 1, 2, 255, i]),
      base_version_uid: docOf(src, i).versionUid,
      updated_at: iso(ms(i)),
    }),
    architecture_decisions: adr,
    tasks_architecture_decisions: adr,
    adr_relations: adrRelation,
    tasks_adr_relations: adrRelation,
    adr_task_links: adrTask,
    tasks_adr_task_links: adrTask,
    tasks_brain_release_links: releaseLink,
    brain_release_links: releaseLink,

    // Messages
    conduit_conversations: (i) => ({
      id: key('conversation', i),
      participants: JSON.stringify([AGENT, PEER]),
      visibility: 'private',
      message_count: 1,
      last_message_at: iso(ms(i)),
      created_at: iso(ms(i)),
      updated_at: iso(ms(i)),
    }),
    conduit_messages: (i) => ({
      id: key('message', i),
      conversation_id: key('conversation', i),
      from_agent_id: AGENT,
      to_agent_id: PEER,
      content: src.text(`message:${i}`),
      created_at: iso(ms(i)),
      ...ended(i, { status: 'read', delivered_at: iso(ms(i)), read_at: iso(ms(i) + 1_000) }),
    }),
    conduit_message_pins: (i) => ({
      id: key('pin', i),
      message_id: key('message', i),
      conversation_id: key('conversation', i),
      pinned_by: AGENT,
      created_at: iso(ms(i)),
    }),
    conduit_topics: (i) => ({
      id: key('topic', i),
      name: key('topic', i),
      epic_id: TASK,
      created_by: AGENT,
      created_at: iso(ms(i)),
    }),
    conduit_topic_messages: (i) => ({
      id: key('topic-message', i),
      topic_id: key('topic', i),
      from_agent_id: AGENT,
      content: src.text(`topic-message:${i}`),
      created_at: iso(ms(i)),
    }),
    conduit_topic_message_acks: (i) => ({
      message_id: key('topic-message', i),
      subscriber_agent_id: AGENT,
      delivered_at: iso(ms(i)),
      ...ended(i, { read_at: iso(ms(i) + 1_000) }),
    }),
    conduit_topic_subscriptions: (i) => ({
      topic_id: key('topic', i),
      agent_id: AGENT,
      subscribed_at: iso(ms(i)),
    }),
    conduit_project_agent_refs: (i) => ({
      agent_id: key('agent', i),
      attached_at: iso(ms(i)),
      last_used_at: iso(ms(i)),
      enabled: i === 1 ? 0 : 1,
    }),
    conduit_delivery_jobs: (i) => ({
      id: key('delivery', i),
      message_id: key('message', i),
      payload: '{}',
      status: i === 1 ? 'done' : 'pending',
      next_attempt_at: iso(ms(i)),
      created_at: iso(ms(i)),
      updated_at: iso(ms(i)),
    }),
    conduit_dead_letters: (i) => ({
      id: key('dead-letter', i),
      message_id: key('message', i),
      job_id: key('delivery', i),
      reason: 'synthetic',
      attempts: 6,
      created_at: iso(ms(i)),
    }),
  };
}

/** Awkward rows beside the ones each table already has: table, name, row. */
function awkwardRows(src: Source): Array<[table: string, name: string, row: Row]> {
  const at = sqlText(SYNTHETIC_EPOCH_MS);
  const observation = src.node('brain_observations', 'current');
  const edge = (from: string, to: string, type: string, more: Row = {}): Row => ({
    from_id: from,
    to_id: to,
    edge_type: type,
    created_at: at,
    ...more,
  });
  const rows: Array<[string, string, Row]> = [
    ['brain_page_edges', 'missing-end', edge(observation, 'decision:D-does-not-exist', 'supports')],
    [
      'brain_page_edges',
      'learned',
      edge(observation, src.node('brain_decisions', 'current'), 'co_retrieved', {
        weight: 0.3,
        plasticity_class: 'hebbian',
        last_reinforced_at: at,
        reinforcement_count: 2,
      }),
    ],
    [
      'brain_memory_links',
      'missing-end',
      {
        memory_type: 'observation',
        memory_id: 'O-does-not-exist',
        task_id: TASK,
        link_type: 'produced_by',
        created_at: at,
      },
    ],
  ];
  for (const table of TYPED) {
    const kind = SHAPE[table].node;
    const chain = ['superseded-last', 'superseded-second', 'superseded-first'] as const;
    rows.push(
      [
        'brain_page_edges',
        `${kind}-second-to-first`,
        edge(src.node(table, chain[1]), src.node(table, chain[2]), 'supersedes'),
      ],
      [
        'brain_page_edges',
        `${kind}-last-to-second`,
        edge(src.node(table, chain[0]), src.node(table, chain[1]), 'supersedes'),
      ],
    );
  }
  const addNode = (table: TypedTable, name: string, memory: Row): void => {
    const kind = SHAPE[table].node;
    const label = String(memory[SHAPE[table].text]).slice(0, 200);
    const row = { id: `${kind}:${memory['id']}`, node_type: kind, label };
    const dates = { created_at: at, updated_at: at, last_activity_at: at };
    rows.push(['brain_page_nodes', `${kind}-${name}`, { ...row, ...dates }]);
  };
  // Every memory has a graph node, as its writer gives it one.
  for (const table of TYPED) {
    for (const name of CASES) {
      // The template made the decision nodes of the stages; a deleted memory keeps none.
      const made = table === 'brain_decisions' && STAGES.some((stage) => stage === name);
      if (!made && name !== 'deleted') addNode(table, name, memoryCase(src, table, name));
    }
  }
  // Numbered as the normal writer allocates, so each store has its own D001 and D002.
  for (const [name, id] of [
    ['numbered-first', 'D001'],
    ['numbered-second', 'D002'],
  ] as const) {
    const decision = memoryRow('brain_decisions', id, src.text(`brain_decisions:${name}`), at);
    rows.push(['brain_decisions', name, decision]);
    addNode('brain_decisions', name, decision);
  }
  if (src.scope === 'global') return rows;
  for (const table of ['docs_pipeline_manifest', 'pipeline_manifest']) {
    for (const [name, createdAt] of Object.entries(MANIFEST_DATES)) {
      rows.push([table, name, manifestRow(src, `${table}-${name}`, createdAt)]);
    }
  }
  return rows;
}

/** `count` more memories, each with its node and an edge to the one before it. */
function* bulkRows(src: Source, count: number): Generator<[table: string, row: Row]> {
  let previous = src.node('brain_decisions', 'current');
  for (let n = 0; n < count; n++) {
    const table = TYPED[n % TYPED.length] ?? 'brain_observations';
    const id = src.id(table, FIRST_BULK + n);
    const at = sqlText(SYNTHETIC_EPOCH_MS + (FIRST_BULK + n) * 1_000);
    const text = src.text(`bulk:${n}`);
    const node = `${SHAPE[table].node}:${id}`;
    yield [
      table,
      {
        ...memoryRow(table, id, text, at),
        invalid_at: n % 25 === 0 ? at : null,
        peer_id: n % 10 === 0 ? PEER : 'global',
      },
    ];
    yield [
      'brain_page_nodes',
      { id: node, node_type: SHAPE[table].node, label: text, created_at: at, last_activity_at: at },
    ];
    yield [
      'brain_page_edges',
      // Not `derived_from`: each would then hold the text of all before it, private ones included.
      { from_id: node, to_id: previous, edge_type: 'supports', created_at: at },
    ];
    previous = node;
  }
}

const hasTable = (db: DatabaseSync, name: string): boolean =>
  db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(name) !== undefined;

const insertSql = (table: string, row: Row): string => {
  const columns = Object.keys(row);
  const names = columns.map((column) => `"${column}"`).join(', ');
  return `INSERT INTO "${table}" (${names}) VALUES (${columns.map(() => '?').join(', ')})`;
};

/**
 * Why no row can enter a table: the message of a trigger that aborts every
 * insert. A trigger with a condition refuses some rows only, so it does not count.
 */
function refusalOf(db: DatabaseSync, table: string): string | null {
  const always =
    /\sBEFORE INSERT ON \S+\s+(?:FOR EACH ROW\s+)?BEGIN\s+SELECT RAISE\(\s*ABORT,\s*'((?:[^']|'')*)'\s*\);\s*END$/i;
  const triggers = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?")
    .all(table) as Array<{ sql: string }>;
  for (const { sql } of triggers) {
    const message = always.exec(sql)?.[1];
    if (message !== undefined) return message.replaceAll("''", "'");
  }
  return null;
}

/**
 * Every planned memory or document table of a store, frozen copies included and
 * the inner tables of search indexes aside.
 *
 * @param db - A synthetic store.
 * @param scope - Which of the two it is.
 * @returns Names, sorted; whether this file makes the rows; and the reason the
 *   store gives when it refuses every row, else `null`.
 */
export function plannedTables(
  db: DatabaseSync,
  scope: TableScope,
): Array<{ name: string; needsTemplate: boolean; refuses: string | null }> {
  const tables = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<{ name: string; sql: string | null }>;
  const planned: ReturnType<typeof plannedTables> = [];
  for (const { name, sql } of tables) {
    const plan = memoryTablePlan(scope, name);
    // A table the plan does not know is the plan's own test to report.
    if (!plan || plan.dates === null) continue;
    const known = classifyTable(scope, name);
    const virtual = /^CREATE VIRTUAL/i.test(sql ?? '');
    // The parts of a search index follow the index.
    if (known.kind === 'pattern' && !virtual) continue;
    // Body links come from the document writer, search rows from their triggers.
    const product = virtual || plan.home === 'derived' || name === 'docs_wikilinks';
    // Of the frozen copies only those of the documents refuse writes (store/twin-collapse.ts).
    const refuses = refusalOf(db, name);
    planned.push({ name, needsTemplate: !product && refuses === null, refuses });
  }
  return planned;
}

/**
 * Planned tables that hold no row. The build ends by requiring that only those
 * that refuse every row are empty.
 *
 * @param db - A synthetic store.
 * @param scope - Which of the two it is.
 * @returns Table names, sorted.
 */
export function emptyPlannedTables(db: DatabaseSync, scope: TableScope): string[] {
  return plannedTables(db, scope)
    .map(({ name }) => name)
    .filter((name) => db.prepare(`SELECT 1 FROM "${name}" LIMIT 1`).get() === undefined);
}

/** Insert the named rows, then the bulk, and return the named ones. */
function fill(db: DatabaseSync, src: Source, count: number): Map<string, SyntheticRow> {
  const named = new Map<string, SyntheticRow>();
  const byTable = templates(src);
  const rows: Array<[table: string, name: string, row: Row]> = [];
  const missing: string[] = [];
  for (const { name: table, needsTemplate } of plannedTables(db, src.scope)) {
    if (!needsTemplate) continue;
    const typed = TYPED.find((candidate) => candidate === table);
    const template = byTable[table];
    if (typed) {
      for (const name of CASES) rows.push([typed, name, memoryCase(src, typed, name)]);
    } else if (template) {
      for (const [i, name] of STAGES.entries()) rows.push([table, name, template(i)]);
    } else {
      missing.push(table);
    }
  }
  if (missing.length > 0) {
    throw new Error(`synthetic ${src.scope} store: add a row template for: ${missing.join(', ')}`);
  }
  rows.push(...awkwardRows(src));

  withImmediateTransaction(db, () => {
    db.exec('PRAGMA defer_foreign_keys = ON');
    if (src.scope === 'project') {
      // The bare ADR links refer to a task, and the bare release links to a release.
      const created_at = sqlText(SYNTHETIC_EPOCH_MS);
      const task = { id: TASK, title: 'Synthetic task', status: 'pending', created_at };
      db.prepare(insertSql('tasks', task)).run(...Object.values(task));
      for (const [i, stage] of STAGES.entries()) {
        const release = { id: `synthetic-release-${stage}`, version: `2026.1.${i}`, created_at };
        db.prepare(insertSql('releases', release)).run(...Object.values(release));
      }
    }
    for (const [table, name, inserted] of rows) {
      db.prepare(insertSql(table, inserted)).run(...Object.values(inserted));
      const keyColumns = db
        .prepare(`SELECT name FROM pragma_table_info('${table}') WHERE pk > 0 ORDER BY pk`)
        .all() as Array<{ name: string }>;
      const key: Row = {};
      for (const column of keyColumns) key[column.name] = inserted[column.name] ?? null;
      named.set(`${table}:${name}`, { table, key, inserted, deleted: name === 'deleted' });
    }
    for (const { table, key, deleted } of named.values()) {
      if (!deleted) continue;
      const where = Object.keys(key).map((column) => `"${column}" = ?`);
      // A parent deleted earlier may already have taken this row with it.
      db.prepare(`DELETE FROM "${table}" WHERE ${where.join(' AND ')}`).run(...Object.values(key));
    }
  });

  const statements = new Map<string, StatementSync>();
  const bulk = bulkRows(src, count);
  for (let done = false; !done; ) {
    withImmediateTransaction(db, () => {
      for (let i = 0; i < BATCH; i++) {
        const next = bulk.next();
        if (next.done) {
          done = true;
          return;
        }
        const [table, row] = next.value;
        // Every bulk row of a table has the same columns.
        const statement = statements.get(table) ?? db.prepare(insertSql(table, row));
        statements.set(table, statement);
        statement.run(...Object.values(row));
      }
    });
  }
  return named;
}

/** Two observations are enough for a tree of one leaf, which uses no random split. */
function buildTree(db: DatabaseSync, src: Source): void {
  const rows = (['current', 'ended'] as const).map((name, n) => ({
    id: src.named('brain_observations', name),
    vector: src.vector(n),
  }));
  if (hasTable(db, 'brain_embeddings')) upsertEmbeddingRowsNative(db, 'synthetic-model', rows);
  buildSurprisalTree(
    rows.map(({ id, vector }) => ({ id, embedding: Array.from(vector) })),
    { db },
  );
  // The builder stamps the time of the run.
  const at = iso(SYNTHETIC_EPOCH_MS);
  db.prepare('UPDATE brain_memory_trees SET created_at = ?, updated_at = ?').run(at, at);
}

/** Documents: bytes, links from the bodies, and what the product derives. */
async function finishDocuments(
  projectDir: string,
  db: DatabaseSync,
  src: Source,
  named: Map<string, SyntheticRow>,
): Promise<void> {
  for (const i of [0, 1]) {
    const doc = docOf(src, i);
    writeBlobStoreBytesSync(join(projectDir, '.cleo'), doc.digest, doc.bytes);
    await syncDocBodyWikilinks(doc.slug, extractWikilinkTargets(doc.body), {
      projectRoot: projectDir,
    });
  }
  await rebuildDocsWikilinks({ projectRoot: projectDir });
  const derivedAt = iso(SYNTHETIC_EPOCH_MS);
  db.prepare('UPDATE docs_wikilinks SET derived_at = ?').run(derivedAt);
  for (const [name, to] of [
    ['body-link', DOCS[1].slug],
    ['missing-end', 'synthetic-doc-missing'],
  ] as const) {
    const key = { from_slug: DOCS[0].slug, to_slug: to, relation: 'links-to' };
    const inserted = { ...key, to_is_task: 0, derived_at: derivedAt };
    named.set(`docs_wikilinks:${name}`, { table: 'docs_wikilinks', key, inserted, deleted: false });
  }
  await rebuildConduitAttachmentContributors(projectDir);
  await rebuildDocsFts(projectDir, db);
}

/** The real path of `dir`, or an error unless it is a real, empty directory. */
function requireEmptyDirectory(dir: string): string {
  // resolve() drops a trailing slash, which would make lstat follow a link.
  const path = resolve(dir);
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (!found?.isDirectory()) {
    throw new Error(`synthetic stores need an existing directory, not a link or a file: ${path}`);
  }
  if (readdirSync(path).length > 0) {
    throw new Error(`synthetic stores need an empty directory: ${path}`);
  }
  return realpathSync(path);
}

/**
 * Build both stores in an empty directory and close them.
 *
 * @param options - Where, from what seed and how large.
 * @returns The paths and the named rows.
 * @throws When the directory is missing, a link or not empty, when the project
 *   would resolve to any other store, or when a planned table that accepts rows
 *   got none.
 */
export async function buildSyntheticStores(
  options: SyntheticStoreOptions,
): Promise<SyntheticStores> {
  const dir = requireEmptyDirectory(options.dir);
  const projectDir = join(dir, 'project');
  const paths = {
    project: join(projectDir, '.cleo', 'cleo.db'),
    global: join(dir, 'global', 'cleo.db'),
  };
  // Not recursive: a directory that appeared since the check stops the build.
  for (const made of [projectDir, join(projectDir, '.cleo'), join(dir, 'global')]) mkdirSync(made);

  const build = async (
    scope: TableScope,
    db: DatabaseSync,
    finish?: (src: Source, named: Map<string, SyntheticRow>) => Promise<void>,
  ): Promise<Map<string, SyntheticRow>> => {
    const src = new Source(scope, options.seed);
    const named = fill(db, src, options.rows);
    buildTree(db, src);
    await finish?.(src, named);
    const refusing = plannedTables(db, scope).filter(({ refuses }) => refuses !== null);
    const empty = emptyPlannedTables(db, scope).filter(
      (table) => !refusing.some(({ name }) => name === table),
    );
    if (empty.length > 0) {
      throw new Error(`synthetic ${scope} store: planned tables left empty: ${empty.join(', ')}`);
    }
    return named;
  };

  let absent: readonly string[] = [];
  // The scope wins over CLEO_DIR and CLEO_ROOT, which could name a live store.
  const project = await worktreeScope.run(
    { worktreeRoot: projectDir, projectHash: 'synthetic' },
    async () => {
      const resolved = resolveDualScopeDbPath('project', projectDir);
      if (resolved !== paths.project) {
        throw new Error(`synthetic project store would open ${resolved}, not ${paths.project}`);
      }
      const handle = await openDualScopeDb('project', projectDir);
      try {
        await getDb(projectDir);
        await getBrainDb(projectDir);
        await bindConduitDomain(projectDir);
        const db = handle.db.$client;
        // Only the project store gets a vector table, and only with the extension.
        if (!hasTable(db, 'brain_embeddings')) absent = ['brain_embeddings'];
        ensureFts5Tables(db);
        await rebuildDocsFts(projectDir, db);
        return await build('project', db, (src, named) =>
          finishDocuments(projectDir, db, src, named),
        );
      } finally {
        handle.close();
      }
    },
  );

  const handle = await openDualScopeDbAtPath('global', paths.global);
  try {
    const global = await build('global', handle.db.$client);
    return {
      projectDir,
      paths,
      absent: { project: absent, global: [] },
      named: { project, global },
    };
  } finally {
    handle.close();
  }
}
