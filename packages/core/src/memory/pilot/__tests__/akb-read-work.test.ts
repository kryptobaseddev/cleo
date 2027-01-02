/**
 * Which everyday work in CLEO leaves an export readable, and which withholds it
 * (T16567). The changes are made by the functions behind CLEO's own commands; where no
 * command changes a field, by the store's accessor. Synthetic stores in temporary
 * folders only.
 *
 * @task T16567
 * @task T16049
 * @epic T14723
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { EngineResult } from '@cleocode/contracts';
import type { MemoryExportOrigin } from '@cleocode/contracts/memory/akb-export.js';
import type { CurrentMemoryExport } from '@cleocode/contracts/memory/akb-read.js';
import type { MemoryExportReport } from '@cleocode/contracts/memory/table-plan.js';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { startSession } from '../../../sessions/index.js';
import { stickyAdd, stickyPurge } from '../../../sticky/engine-ops.js';
import { awaitBackgroundOps } from '../../../store/background-ops.js';
import { _resetDualScopeDbCache } from '../../../store/dual-scope-db.js';
import { getBrainAccessor } from '../../../store/memory-accessor.js';
import { addTask } from '../../../tasks/add.js';
import {
  memoryFetch,
  memoryFind,
  memoryLessonRetire,
  memoryLink,
  memoryObserve,
} from '../../engine-compat.js';
import {
  correlateOutcomes,
  reportMemoryUsage,
  trackTaskMemoryOutcome,
} from '../../quality-feedback.js';
import { exportMemoryToAkb } from '../akb-export.js';
import { memoryFileAnswers, memoryFileState, memoryOrigin } from '../akb-proof.js';
import { openCurrentMemoryExport } from '../akb-read.js';
import { exportMemoryTables } from '../export.js';
import { memoryWorkLog } from '../table-plan.js';
import { buildSyntheticStores } from './synthetic-store.js';

const DEVICE = '3f1c2b4a-5d6e-4f70-8a91-b2c3d4e5f607';
const PROJECT = '5b7f3c1e-6a2d-4c8b-9e10-2f3a4b5c6d7e';
const SCOPE = { scope: 'project', projectId: PROJECT } as const;
const WORD = 'quokkamarker';

let root: string;
/** The project whose commands run, and its store, which lies in a folder the pilot opens. */
let project: string;
let store: string;
let file: string;
let lesson: string;
let second: string;
let task: string;
let note: string;
let origin: MemoryExportOrigin;
let memory: CurrentMemoryExport;

/** What a command gave, once all that it left running has ended. */
async function done<T>(work: Promise<T>): Promise<T> {
  const result = await work;
  await awaitBackgroundOps();
  return result;
}
async function dataOf<T>(work: Promise<EngineResult<T>>): Promise<T> {
  const result = await done(work);
  if (!result.success) throw new Error(JSON.stringify(result.error));
  return result.data;
}
const now = (): MemoryExportReport => exportMemoryTables(store, 'project');
const rowsOf = (report: MemoryExportReport, table: string): number | undefined =>
  report.tables.find((one) => one.table === table)?.rows;

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'akb-read-work-')));
  const [made, kept, home] = ['made', 'kept', 'home'].map((name) => join(root, name));
  if (!made || !kept || !home) throw new Error('no folders');
  project = join(root, 'project');
  for (const dir of [made, kept, home, join(project, '.git')]) mkdirSync(dir, { recursive: true });
  const { paths } = await buildSyntheticStores({ dir: made, seed: 11, rows: 20 });
  store = join(kept, 'cleo.db');
  for (const suffix of ['', '-wal']) {
    if (existsSync(`${paths.project}${suffix}`)) {
      copyFileSync(`${paths.project}${suffix}`, `${store}${suffix}`);
    }
  }
  writeFileSync(join(kept, 'project-id'), `${PROJECT}\n`);
  writeFileSync(join(kept, 'project-info.json'), JSON.stringify({ projectId: PROJECT }));
  // Reads find the store through the project, writes through the pinned folder.
  symlinkSync(kept, join(project, '.cleo'));
  vi.stubEnv('CLEO_DIR', kept);
  vi.stubEnv('CLEO_HOME', home);
  file = join(home, 'akb-pilot', 'work.akb');

  const learn = async (title: string, text: string): Promise<string> => {
    const lessonOf = { title, text, type: 'lesson', sourceType: 'manual', scope: 'project' };
    return String(Object(await dataOf(memoryObserve(lessonOf, project))).id);
  };
  lesson = await learn(
    'When the courier leaves',
    `The ${WORD} courier leaves the north depot at nine every weekday morning`,
  );
  second = await learn(
    'Fragile crates',
    `Glass goes in a padded crate, because the ${WORD} van has hard springs`,
  );
  // Only a session may add a task.
  const session = await startSession(project, { name: 'send parcels', scope: 'global' });
  vi.stubEnv('CLEO_SESSION_ID', session.id);
  const criteria = ['parcels', 'letters', 'crates', 'pallets', 'returns'];
  const added = await done(
    addTask(
      {
        title: 'Send the parcels',
        description: 'Everything that waits at the depot is sent',
        type: 'saga',
        acceptance: criteria.map((what) => `all ${what} are sent`),
      },
      project,
    ),
  );
  task = added.task.id;
  note = (await dataOf(stickyAdd(project, { content: 'call the depot' }))).id;
  // Marks the old synthetic rows once, so that only feedback changes a quality later.
  await correlateOutcomes(project);
}, 300_000);

beforeEach(async () => {
  ({ origin } = await exportMemoryToAkb({
    backend: 'akb',
    storePath: store,
    scope: SCOPE,
    file,
    device: DEVICE,
  }));
  memory = await openCurrentMemoryExport({
    backend: 'akb',
    storePath: store,
    scope: SCOPE,
    file,
    device: DEVICE,
    caller: () => ({ audience: 'personal', history: false }),
  });
  expect(memoryFileState(origin, SCOPE, now())).toBe('current');
  expect(await memory.search(WORD)).not.toEqual([]);
}, 120_000);

afterEach(async () => {
  await memory.close();
});

afterAll(() => {
  vi.unstubAllEnvs();
  _resetDualScopeDbCache();
  rmSync(root, { recursive: true, force: true });
});

it('leaves only the named logs out of the check, and no row that the file carries', () => {
  const report = now();
  const other = 'f'.repeat(64);
  const answersWith = (table: string, change: 'digest' | 'carried'): boolean => {
    const tables = report.tables.map((one) => {
      if (one.table !== table) return one;
      if (change === 'digest') return { ...one, digest: other };
      return one.carried ? { ...one, carried: { ...one.carried, digest: other } } : one;
    });
    const changed = { ...report, tables };
    expect(memoryOrigin(SCOPE, DEVICE, changed).source).not.toBe(origin.source);
    return memoryFileAnswers(origin, SCOPE, changed);
  };
  expect(memoryFileAnswers(origin, SCOPE, report)).toBe(true);
  // As a file from before this digest, whose full digest still fits.
  expect(memoryFileAnswers({ ...origin, answers: null }, SCOPE, report)).toBe(false);
  for (const { table, carried } of report.tables) {
    expect([table, answersWith(table, 'digest')]).toEqual([
      table,
      memoryWorkLog(table) !== undefined,
    ]);
    if (carried) expect([table, answersWith(table, 'carried')]).toEqual([table, false]);
  }
  const both = report.tables.filter(({ table, carried }) => carried?.rows && memoryWorkLog(table));
  expect(both.map(({ table }) => table)).toEqual(['brain_page_edges']);
  // Never carried, yet they decide which text is current or who may see it.
  const deciding = [
    'brain_schema_meta',
    'conduit_attachment_approvals',
    'conduit_doc_slug_aliases',
    'docs_publications',
    'docs_wikilinks',
    'section_crdt_states',
  ];
  expect(deciding.map(memoryWorkLog)).toEqual(deciding.map(() => undefined));
});

it.each<[string, string, () => Promise<unknown>]>([
  ['a search', 'brain_retrieval_log', () => memoryFind({ query: WORD }, project)],
  ['a fetch', 'brain_retrieval_log', () => memoryFetch({ ids: [lesson] }, project)],
  [
    'feedback',
    'brain_usage_log',
    () => reportMemoryUsage(project, { memoryId: lesson, taskId: task, used: true }),
  ],
])(
  'still answers after %s, though the file is no complete copy any more',
  async (_what, log, act) => {
    const before = now();
    await done(act());
    const after = now();
    expect(rowsOf(after, log)).toBe(Number(rowsOf(before, log)) + 1);
    expect(await memory.search(WORD)).not.toEqual([]);
    expect(memoryFileState(origin, SCOPE, after)).toBe('not current');
  },
  120_000,
);

it('answers for the global store after a logged search, and not after a changed text', async () => {
  const text = 'The wombatmarker rule holds in every project';
  const noted = await dataOf(
    memoryObserve({ title: 'A rule', text, type: 'discovery', scope: 'global' }, project),
  );
  const id = String(Object(noted).id);
  const home = dirname(dirname(file));
  const options = {
    backend: 'akb',
    storePath: join(home, 'cleo.db'),
    scope: { scope: 'global' },
    file: join(home, 'akb-pilot', 'global.akb'),
    device: DEVICE,
  } as const;
  const { origin: named } = await exportMemoryToAkb(options);
  const refusals = {};
  const shared = await openCurrentMemoryExport({
    ...options,
    caller: () => ({ audience: 'personal', history: false }),
    refusals,
  });
  try {
    const found = await shared.search('wombatmarker');
    expect(found).toHaveLength(1);
    const report = () => exportMemoryTables(options.storePath, 'global');
    const logged = Number(rowsOf(report(), 'brain_retrieval_log'));
    const answer = await dataOf(memoryFind({ query: 'wombatmarker' }, project));
    expect(JSON.stringify(answer)).toContain(id);
    expect(rowsOf(report(), 'brain_retrieval_log')).toBe(logged + 1);
    expect(await shared.search('wombatmarker')).toEqual(found);
    expect(refusals).toEqual({});
    expect(memoryFileState(named, options.scope, report())).toBe('not current');

    const db = new DatabaseSync(options.storePath);
    try {
      db.prepare('UPDATE brain_observations SET narrative = ? WHERE id = ?').run('Not now', id);
    } finally {
      db.close();
    }
    await expect(shared.search('wombatmarker')).rejects.toMatchObject({
      codeName: 'E_MEMORY_EXPORT_WITHHELD',
    });
    expect(refusals).toEqual({ 'not current': 1 });
  } finally {
    await shared.close();
  }
}, 120_000);

// In this order: feedback counts for a linked memory only, and one that ended is not found.
it.each<[string, () => Promise<unknown>]>([
  [
    'a changed text',
    async () =>
      (await getBrainAccessor(project)).updateObservation(lesson, {
        narrative: `The ${WORD} courier leaves at ten now`,
      }),
  ],
  ['a new link', () => dataOf(memoryLink({ entryId: lesson, taskId: task }, project))],
  [
    'a changed quality',
    async () => {
      // The feedback alone withholds nothing; the quality that is made from it does.
      await reportMemoryUsage(project, { memoryId: lesson, taskId: task, used: true });
      await trackTaskMemoryOutcome(project, task, 'success');
      expect(await memory.search(WORD)).not.toEqual([]);
      expect((await correlateOutcomes(project)).boosted).toBe(1);
    },
  ],
  ['a deletion', () => dataOf(stickyPurge(project, note))],
  [
    'an end of its validity',
    () => dataOf(memoryLessonRetire({ id: lesson, scope: 'project' }, project)),
  ],
  [
    'a changed right',
    async () =>
      (await getBrainAccessor(project)).updateObservation(second, { peerId: 'synthetic-peer' }),
  ],
])(
  'gives no answer after %s',
  async (_what, act) => {
    await done(act());
    await expect(memory.search(WORD)).rejects.toMatchObject({
      codeName: 'E_MEMORY_EXPORT_WITHHELD',
    });
    expect(memoryFileState(origin, SCOPE, now())).toBe('not current');
  },
  120_000,
);
