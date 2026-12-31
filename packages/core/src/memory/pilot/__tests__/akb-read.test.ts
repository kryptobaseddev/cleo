/**
 * The checked reader of an export: what it answers, and when it gives no answer
 * (T16300). Synthetic stores in temporary folders only.
 *
 * @task T16300
 * @task T16562
 * @epic T14723
 */

import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AkbPilotEngine } from '@cleocode/contracts/memory/akb-engine.js';
import type {
  MemoryAkbEntry,
  MemoryCarriedRow,
  MemoryExportOrigin,
} from '@cleocode/contracts/memory/akb-export.js';
import type {
  CurrentMemoryExport,
  MemoryCaller,
  MemoryRefusalCounts,
} from '@cleocode/contracts/memory/akb-read.js';
import type { MemoryStoreScope } from '@cleocode/contracts/memory/backend.js';
import { getDefaultCleoHome } from '@cleocode/paths';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetDeviceIdCacheForTests } from '../../../llm/stable-device-id.js';
import { _resetDualScopeDbCache } from '../../../store/dual-scope-db.js';
import { AKB_ENGINE_SHA256, loadAkbEngine } from '../akb-engine.js';
import { exportMemoryToAkb } from '../akb-export.js';
import { planAkbEntries } from '../akb-plan.js';
import { proveMemoryAkb, readMemoryOrigin, takeBackMemoryRows } from '../akb-proof.js';
import { openCurrentMemoryExport } from '../akb-read.js';
import { exportMemoryTables } from '../export.js';
import { buildSyntheticStores, type SyntheticStores } from './synthetic-store.js';

const during = vi.hoisted(() => ({
  /** What happens once the file was read, before the reader looks at the store again. */
  read: (): void => {},
  /** What happens before each digest of a store. */
  digest: (): void => {},
  /** The origin that an export writes. */
  origin: (origin: MemoryExportOrigin): MemoryExportOrigin => origin,
  /** The id that the machine gives. */
  machine: (id: string | undefined): string | undefined => id,
}));

vi.mock('../../../sessions/background-jobs.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../sessions/background-jobs.js')>();
  return { ...original, localMachineId: () => during.machine('this-machine') };
});

vi.mock('../akb-proof.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../akb-proof.js')>();
  return {
    ...original,
    memoryOrigin: (...args: Parameters<typeof original.memoryOrigin>) =>
      during.origin(original.memoryOrigin(...args)),
  };
});

vi.mock('../akb-engine.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../akb-engine.js')>();
  return {
    ...original,
    loadAkbEngine: (backend: string | undefined): AkbPilotEngine => {
      const engine = original.loadAkbEngine(backend);
      return {
        ...engine,
        openStore: async (path) => {
          const reader = await engine.openStore(path);
          const then = <T>(found: T): T => {
            during.read();
            return found;
          };
          return {
            get: async (...args) => then(await reader.get(...args)),
            search: async (...args) => then(await reader.search(...args)),
            checkpoint: () => reader.checkpoint(),
            verifyIntegrity: () => reader.verifyIntegrity(),
            readTables: (use) => reader.readTables(use),
            unchanged: () => reader.unchanged(),
            close: () => reader.close(),
          };
        },
      };
    },
  };
});

vi.mock('../export.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../export.js')>();
  return {
    ...original,
    exportMemoryTables: (...args: Parameters<typeof original.exportMemoryTables>) => {
      during.digest();
      return original.exportMemoryTables(...args);
    },
  };
});

const DEVICE = '3f1c2b4a-5d6e-4f70-8a91-b2c3d4e5f607';
const OTHER_DEVICE = '9b8a7c6d-1e2f-4a3b-9c4d-5e6f708192a3';
const WORD = 'quokkamarker';
const PROJECTS = { east: 'synthetic-one', west: 'synthetic-two' } as const;
type Side = keyof typeof PROJECTS;
const scopeOf = (side: Side) => ({ scope: 'project', projectId: PROJECTS[side] }) as const;
const PERSONAL: MemoryCaller = { audience: 'personal', history: false };

let root: string;
let pilot: string;
let stores: SyntheticStores;
/** Two stores with the same ids and other words, and an export of each. No test changes them. */
const sides = { east: { store: '', file: '' }, west: { store: '', file: '' } };
let entries: readonly MemoryAkbEntry[];
/** Two memories of the east store that a personal reader may read, and the tie between them. */
let tie: { readonly from: MemoryAkbEntry; readonly to: MemoryAkbEntry };

const idOf = (name: string): string => String(stores.named.project.get(name)?.key['id']);

function change(store: string, sql: string): void {
  const db = new DatabaseSync(store);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

/** A copy of a store in a folder that names its project, as CLEO keeps it. */
function copyOf(from: string, project: string, sql = ''): string {
  const store = join(mkdtempSync(join(root, 'copy-')), 'cleo.db');
  for (const suffix of ['', '-wal']) {
    if (existsSync(`${from}${suffix}`)) copyFileSync(`${from}${suffix}`, `${store}${suffix}`);
  }
  writeFileSync(join(dirname(store), 'project-info.json'), JSON.stringify({ projectId: project }));
  change(store, sql);
  return store;
}

let copies = 0;
function fileCopy(side: Side): string {
  const file = join(pilot, `copy-${copies++}.akb`);
  copyFileSync(sides[side].file, file);
  return file;
}

function planOf(store: string, side: Side): readonly MemoryAkbEntry[] {
  const rows: MemoryCarriedRow[] = [];
  exportMemoryTables(store, 'project', (row) => rows.push(row));
  return planAkbEntries(rows, scopeOf(side)).entries;
}
function entryOf(all: readonly MemoryAkbEntry[], table: string, id: string): MemoryAkbEntry {
  const found = all.find((entry) => entry.row.table === table && entry.id.join() === id);
  if (!found) throw new Error(`no entry for ${table} ${id}`);
  return found;
}
const decision = () => entryOf(entries, 'brain_decisions', idOf('brain_decisions:current'));

const opened: CurrentMemoryExport[] = [];
async function open(
  store: string,
  {
    side = 'east' as Side,
    file = sides[side].file,
    device = DEVICE,
    caller = (): MemoryCaller | undefined => PERSONAL,
    refusals = {} as MemoryRefusalCounts,
  } = {},
): Promise<CurrentMemoryExport> {
  const scope = scopeOf(side);
  const memory = await openCurrentMemoryExport({
    backend: 'akb',
    storePath: store,
    scope,
    file,
    device,
    caller,
    refusals,
  });
  opened.push(memory);
  return memory;
}

/** The same refusal every time: no name, no reason, no cause. */
const isWithheld = (asked: Promise<unknown>): Promise<void> =>
  expect(asked).rejects.toMatchObject({
    codeName: 'E_MEMORY_EXPORT_WITHHELD',
    message: 'The memory export gives no answer',
    cause: undefined,
    details: undefined,
  });

const routes: ReadonlyArray<
  readonly [name: string, ask: (memory: CurrentMemoryExport) => Promise<unknown>]
> = [
  ['get', (memory) => memory.get(decision().key)],
  ['search', (memory) => memory.search(WORD)],
  ['links', (memory) => memory.links(tie.from.key)],
  ['trace', (memory) => memory.trace(tie.from.key)],
];
const isAnswer = (found: unknown): boolean =>
  Array.isArray(found) ? found.length > 0 : found !== null;

const replace = (): string => `
  INSERT INTO brain_decisions (id, type, decision, rationale, confidence, created_at)
    VALUES ('D-newer', 'technical', 'a newer choice', 'a reason', 'high', '2026-03-01 00:00:00');
  UPDATE brain_decisions SET superseded_by = 'D-newer', confirmation_state = 'superseded'
    WHERE id = '${idOf('brain_decisions:current')}';`;
const withdraw = (): string =>
  `UPDATE ${tie.to.row.table} SET peer_id = 'synthetic-peer' WHERE id = '${tie.to.id[0]}';`;

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'akb-read-')));
  const dir = join(root, 'stores');
  mkdirSync(dir);
  stores = await buildSyntheticStores({ dir, seed: 11, rows: 20 });
  const home = mkdtempSync(join(root, 'home-'));
  vi.stubEnv('CLEO_HOME', home);
  pilot = join(home, 'akb-pilot');
  for (const side of ['east', 'west'] as const) {
    const store = copyOf(
      stores.paths.project,
      PROJECTS[side],
      `UPDATE brain_decisions SET decision = '${WORD} ${side}'
       WHERE id = '${idOf('brain_decisions:current')}';`,
    );
    const file = join(pilot, `${side}.akb`);
    await exportMemoryToAkb({
      backend: 'akb',
      storePath: store,
      scope: scopeOf(side),
      file,
      device: DEVICE,
    });
    sides[side] = { store, file };
  }
  entries = planOf(sides.east.store, 'east');
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const mayWithdraw = [
    'brain_decisions',
    'brain_patterns',
    'brain_learnings',
    'brain_observations',
  ];
  const ends = entries.flatMap(({ kind, data }) => {
    const [from, to] = [data['from'], data['to']].map((end) => byKey.get(String(end?.[0])));
    // Not a tie from a copy to its source: a withdrawn source takes its copies with it.
    if (kind !== 'memory_tie' || data['edge'] !== 'supports') return [];
    if (!from || !to || from === to) return [];
    if (from.audience === 'restricted' || to.audience === 'restricted') return [];
    return mayWithdraw.includes(to.row.table) ? [{ from, to }] : [];
  });
  // The last ones are of the many plain rows, which nothing else is made from.
  const last = ends.at(-1);
  if (!last) throw new Error('the synthetic store ties no two open memories');
  tie = last;
}, 300_000);

afterEach(async () => {
  during.read = () => {};
  during.digest = () => {};
  during.origin = (origin) => origin;
  during.machine = (id) => id;
  for (const memory of opened.splice(0)) await memory.close();
});

afterAll(() => {
  vi.unstubAllEnvs();
  _resetDualScopeDbCache();
  rmSync(root, { recursive: true, force: true });
});

describe('a current export', () => {
  it('answers every route, and takes a new digest only after a write', async () => {
    const store = copyOf(sides.east.store, PROJECTS.east);
    let digests = 0;
    during.digest = () => {
      digests++;
    };
    const memory = await open(store);
    expect(digests).toBe(1);
    for (const [name, ask] of routes) {
      expect([name, isAnswer(await ask(memory))]).toEqual([name, true]);
    }
    expect((await memory.get(decision().key))?.data['text']).toContain(`${WORD} east`);
    const [hit] = await memory.search(WORD, 1);
    expect(hit).toMatchObject({ key: decision().key });
    expect(hit?.snippet).toContain(`${WORD} east`);
    expect(await memory.links(tie.from.key)).toContainEqual(
      expect.objectContaining({ from: tie.from.key, to: tie.to.key }),
    );
    expect(await memory.trace(tie.from.key)).toContainEqual({ key: tie.to.key, depth: 1 });
    expect(digests).toBe(1);

    // A write that leaves the memories as they are costs one digest and no answer.
    change(store, "UPDATE tasks SET title = 'another title'");
    for (const [name, ask] of routes) {
      expect([name, isAnswer(await ask(memory))]).toEqual([name, true]);
    }
    expect(digests).toBe(2);
    // So does a refusal, however often it is given.
    change(store, replace());
    for (const [, ask] of routes) await isWithheld(ask(memory));
    expect(digests).toBe(3);
  }, 120_000);

  it('gives links that no caller can change for the next', async () => {
    const memory = await open(sides.east.store);
    const links = await memory.links(tie.from.key);
    const before = structuredClone(links);
    expect(before.length).toBeGreaterThan(0);
    for (const link of links) Reflect.set(link, 'edge', 'changed');
    expect(await memory.links(tie.from.key)).toEqual(before);
  });

  it('shows the missing and the forbidden alike, also at the end of a tie', async () => {
    const memory = await open(sides.east.store);
    const outsider = await open(sides.east.store, {
      caller: () => ({ audience: 'internal', history: false }),
    });
    const closed = entries.find(({ kind, audience }) => {
      return audience === 'restricted' && kind !== 'memory_tie';
    });
    const secret = entries.find(({ kind }) => kind === 'memory_tie');
    const personal = entries.find(({ audience, to }) => audience === 'personal' && to === null);
    if (!closed || !secret || !personal) throw new Error('the synthetic store lacks such a row');
    for (const key of ['decision.absent', closed.key, secret.key]) {
      const found = [memory.get(key), memory.links(key), memory.trace(key)];
      expect(await Promise.all(found)).toEqual([null, [], []]);
    }
    expect(await memory.get(personal.key)).not.toBeNull();
    expect(await outsider.get(personal.key)).toBeNull();
    // What the closed ties of the file join is shown only where both ends are open.
    const openKeys = new Set(
      entries.flatMap((one) => (one.audience === 'internal' ? [one.key] : [])),
    );
    for (const { key } of entries) {
      if (!openKeys.has(key)) continue;
      const links = await outsider.links(key);
      expect(
        links.flatMap(({ from, to }) => [from, to]).filter((end) => !openKeys.has(end)),
      ).toEqual([]);
    }
  }, 120_000);
});

describe('a change in CLEO', () => {
  it.each([
    ['replaced', replace],
    ['withdrawn', withdraw],
  ] as const)(
    'withholds every route of a reader that was open when a memory is %s, also between check and answer',
    async (_what, sql) => {
      for (const [name, ask] of routes) {
        const store = copyOf(sides.east.store, PROJECTS.east);
        const memory = await open(store);
        expect([name, isAnswer(await ask(memory))]).toEqual([name, true]);
        let written = 0;
        during.read = () => {
          if (written++ === 0) change(store, sql());
        };
        await isWithheld(ask(memory));
        expect(written).toBeGreaterThan(0);
        during.read = () => {};
        await isWithheld(ask(memory));
        await isWithheld(open(store));
      }
    },
    120_000,
  );

  it('withholds what is asked after it in a row of calls, and a longer list', async () => {
    const store = copyOf(sides.east.store, PROJECTS.east);
    const memory = await open(store);
    expect(await memory.get(tie.from.key)).not.toBeNull();
    expect(await memory.search(WORD, 1)).toHaveLength(1);
    // From another process.
    const sql = replace();
    const script = `const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]); db.exec(process.argv[2]); db.close();`;
    const child = spawnSync(process.execPath, ['-e', script, store, sql], { encoding: 'utf8' });
    expect([child.status, child.stderr.includes('Error')]).toEqual([0, false]);
    await isWithheld(memory.get(tie.to.key));
    await isWithheld(memory.search(WORD, 2));
    const all = await Promise.allSettled(entries.slice(0, 5).map(({ key }) => memory.get(key)));
    expect(all.map(({ status }) => status)).toEqual(Array(5).fill('rejected'));
  }, 120_000);

  it.each<[string, (store: string) => void]>([
    ['a deletion', (store) => change(store, 'DELETE FROM brain_sticky_notes')],
    [
      'a migration of a memory table',
      (store) => change(store, 'ALTER TABLE brain_decisions ADD COLUMN synthetic_new TEXT'),
    ],
    [
      'another store in its place',
      (store) => renameSync(copyOf(sides.west.store, PROJECTS.west), store),
    ],
    // Only the times of the file tell.
    [
      'bytes written over it',
      (store) => writeFileSync(store, readFileSync(copyOf(sides.west.store, PROJECTS.west))),
    ],
    ['its removal', (store) => rmSync(store)],
    ['a restore under way', (store) => writeFileSync(`${store}.restoring`, 'unreadable')],
    [
      'the project record of another project',
      (store) => {
        const info = JSON.stringify({ projectId: PROJECTS.west });
        writeFileSync(join(dirname(store), 'project-info.json'), info);
      },
    ],
    [
      'a damaged project record',
      (store) => writeFileSync(join(dirname(store), 'project-info.json'), '{"projectId":'),
    ],
    ['no project record', (store) => rmSync(join(dirname(store), 'project-info.json'))],
  ])('withholds the answer after %s', async (_what, act) => {
    const store = copyOf(sides.east.store, PROJECTS.east);
    const memory = await open(store);
    expect(await memory.get(decision().key)).not.toBeNull();
    act(store);
    for (const [, ask] of routes) await isWithheld(ask(memory));
  });

  it('gives no answer from a store that never rests, and none when the check fails', async () => {
    const store = copyOf(sides.east.store, PROJECTS.east);
    const memory = await open(store);
    let titles = 0;
    during.digest = () => change(store, `UPDATE tasks SET title = 'title ${titles++}'`);
    change(store, "UPDATE tasks SET title = 'the first'");
    await isWithheld(memory.get(decision().key));
    expect(titles).toBe(3);
    during.digest = () => {
      throw new Error(`cannot read ${decision().key}`);
    };
    change(store, "UPDATE tasks SET title = 'the last'");
    await isWithheld(memory.get(decision().key));
    // Nothing was wrong with the store, so the reader answers again.
    during.digest = () => {};
    expect(await memory.get(decision().key)).not.toBeNull();
  }, 120_000);

  it('is answered by a new export alone, without the withdrawn end of a tie', async () => {
    const store = copyOf(sides.east.store, PROJECTS.east);
    const file = fileCopy('east');
    const old = await open(store, { file });
    change(store, withdraw());
    const scope = scopeOf('east');
    await exportMemoryToAkb({ backend: 'akb', storePath: store, scope, file, device: DEVICE });
    for (const [, ask] of routes) await isWithheld(ask(old));
    const memory = await open(store, { file });
    expect(await memory.get(tie.from.key)).not.toBeNull();
    expect(await memory.get(tie.to.key)).toBeNull();
    expect(await memory.links(tie.to.key)).toEqual([]);
    const reached = await memory.trace(tie.from.key);
    expect(reached.map(({ key }) => key)).not.toContain(tie.to.key);
    const links = await memory.links(tie.from.key);
    expect(links.flatMap(({ from, to }) => [from, to])).not.toContain(tie.to.key);
  }, 120_000);
});

it.each([
  ['before there was a mark of the rules', { rules: null }],
  ['by other rules', { rules: 'c'.repeat(64) }],
  ['before there was a digest for its answers', { answers: null }],
])(
  'a file made %s gives no answer, and a new export replaces it',
  async (_when, older) => {
    const file = join(pilot, `older-${copies++}.akb`);
    const { store } = sides.east;
    const exported = () =>
      exportMemoryToAkb({
        backend: 'akb',
        storePath: store,
        scope: scopeOf('east'),
        file,
        device: DEVICE,
      });
    during.origin = (origin) => ({ ...origin, ...older });
    const old = await exported();
    expect(old.origin).toMatchObject(older);
    await isWithheld(open(store, { file }));
    during.origin = (origin) => origin;
    // The rows are the same: only what the older file names made it outdated.
    expect((await exported()).origin.source).toBe(old.origin.source);
    expect(await (await open(store, { file })).get(decision().key)).not.toBeNull();
  },
  120_000,
);

const OTHER_ENGINES: ReadonlyArray<readonly [when: string, older: Partial<MemoryExportOrigin>]> = [
  ['before files named their engine', { engine: null }],
  ['by another engine', { engine: 'e'.repeat(64) }],
];

/** Make a file as another engine did, and then one of this engine from the same rows (T16791). */
async function changeEngine(
  storePath: string,
  scope: MemoryStoreScope,
  file: string,
  older: Partial<MemoryExportOrigin>,
): Promise<void> {
  const options = { backend: 'akb', storePath, scope, file, device: DEVICE } as const;
  const refusals: MemoryRefusalCounts = {};
  const ask = async () => {
    const memory = await openCurrentMemoryExport({ ...options, caller: () => PERSONAL, refusals });
    opened.push(memory);
    return memory;
  };
  during.origin = (origin) => ({ ...origin, ...older });
  const old = await exportMemoryToAkb(options);
  during.origin = (origin) => origin;
  expect(old.origin).toMatchObject(older);
  await isWithheld(ask());
  await isWithheld(ask());
  expect(refusals).toEqual({ 'file of another engine': 2 });

  // Its checks and the recovery of its rows ask for no answer, so they still read it.
  const rows: MemoryCarriedRow[] = [];
  const report = exportMemoryTables(storePath, scope.scope, (row) => rows.push(row));
  const plan = planAkbEntries(rows, scope);
  const reader = await loadAkbEngine('akb').openStore(file);
  try {
    expect(await readMemoryOrigin(reader)).toEqual(old.origin);
    expect(await proveMemoryAkb(reader, scope, { report, plan })).toMatchObject({ ok: true });
    expect(await takeBackMemoryRows(reader)).toHaveLength(plan.entries.length);
  } finally {
    await reader.close();
  }

  const { source } = old.origin;
  const now = { engine: AKB_ENGINE_SHA256, source, replaces: source };
  expect((await exportMemoryToAkb(options)).origin).toMatchObject(now);
  const current = String(stores.named[scope.scope].get('brain_decisions:current')?.key['id']);
  const { key } = entryOf(plan.entries, 'brain_decisions', current);
  expect((await (await ask()).get(key))?.key).toBe(key);
  expect(refusals).toEqual({ 'file of another engine': 2 });
}

it.each(OTHER_ENGINES)(
  'a file of a project made %s gives no answer, is still read by its checks, and is replaced',
  async (_when, older) => {
    const file = join(pilot, `engine-${copies++}.akb`);
    await changeEngine(sides.east.store, scopeOf('east'), file, older);
  },
  120_000,
);

describe('who and what is asked', () => {
  it('keeps two projects with the same ids apart, also when stores or files are swapped', async () => {
    const west = entryOf(
      planOf(sides.west.store, 'west'),
      'brain_decisions',
      idOf('brain_decisions:current'),
    );
    const memory = await open(sides.west.store, { side: 'west' });
    expect((await memory.get(west.key))?.data['text']).toContain(`${WORD} west`);
    expect(await memory.get(decision().key)).toBeNull();
    const texts = await Promise.all(
      (await memory.search(WORD)).map(async ({ key }) => (await memory.get(key))?.data['text']),
    );
    expect(texts.join()).not.toContain(`${WORD} east`);

    await isWithheld(open(sides.west.store));
    await isWithheld(open(sides.east.store, { file: sides.west.file }));
    await isWithheld(open(sides.west.store, { file: sides.east.file }));
    await isWithheld(open(sides.west.store, { side: 'west', file: sides.east.file }));
    // The bytes of one store in the folder of the other project, both ways.
    await isWithheld(open(copyOf(sides.east.store, PROJECTS.west)));
    await isWithheld(open(copyOf(sides.west.store, PROJECTS.east)));
    await isWithheld(open(sides.east.store, { device: OTHER_DEVICE }));
  }, 120_000);

  it.each<[string, () => MemoryCaller | undefined]>([
    ['nobody', () => undefined],
    ['a reader of what is closed to all', () => JSON.parse('{"audience":"restricted"}')],
    ['a caller nobody knows', () => JSON.parse('{"audience":"everyone"}')],
    [
      'a host that fails',
      () => {
        throw new Error('the host fails');
      },
    ],
  ])('gives nothing to %s', async (_who, caller) => {
    await isWithheld(open(sides.east.store, { caller }));
  });

  it('asks the host again before and after each read, though the store is the same', async () => {
    let caller: MemoryCaller | undefined = PERSONAL;
    const memory = await open(sides.east.store, { caller: () => caller });
    for (const lost of [undefined, { audience: 'internal', history: false }] as const) {
      for (const [, ask] of routes) {
        caller = PERSONAL;
        expect(isAnswer(await ask(memory))).toBe(true);
        during.read = () => {
          caller = lost;
        };
        await isWithheld(ask(memory));
        during.read = () => {};
      }
    }
    caller = undefined;
    for (const [, ask] of routes) await isWithheld(ask(memory));
  }, 120_000);

  it.each([
    'in its answer',
    'in a field of its answer',
  ])('gives nothing when the host withdraws an entry %s to the last check', async (where) => {
    for (const [, ask] of routes) {
      const store = copyOf(sides.east.store, PROJECTS.east);
      let asked = 0;
      const withdrawOnce = (): void => {
        // The first check is that of the opening, the second comes before the read.
        if (asked++ === 2) change(store, withdraw());
      };
      const memory = await open(store, {
        caller: () => {
          if (where === 'in its answer') withdrawOnce();
          return {
            get audience() {
              if (where !== 'in its answer') withdrawOnce();
              return PERSONAL.audience;
            },
            history: false,
          };
        },
      });
      await isWithheld(ask(memory));
      expect(asked).toBe(3);
    }
  }, 120_000);

  it('gives nothing while a log beside the file holds something, as a new reader does not', async () => {
    const file = fileCopy('east');
    const log = `${file}-wal`;
    const memory = await open(sides.east.store, { file });
    writeFileSync(log, '');
    expect(await memory.get(decision().key)).not.toBeNull();
    const arrives = () => writeFileSync(log, 'not empty');
    for (const [, ask] of routes) {
      during.read = arrives;
      await isWithheld(ask(memory));
      during.read = () => {};
      // It is there before the read too.
      await isWithheld(ask(memory));
      rmSync(log);
    }
    arrives();
    await isWithheld(open(sides.east.store, { file }));
  }, 120_000);

  it('gives nothing when the file is replaced or gone, or once it is closed', async () => {
    for (const act of [
      (file: string) => renameSync(fileCopy('west'), file),
      (file: string) => rmSync(file),
    ]) {
      const file = fileCopy('east');
      const memory = await open(sides.east.store, { file });
      expect(await memory.get(decision().key)).not.toBeNull();
      act(file);
      for (const [, ask] of routes) await isWithheld(ask(memory));
    }
    const memory = await open(sides.east.store);
    await memory.close();
    for (const [, ask] of routes) await isWithheld(ask(memory));
  }, 120_000);
});

it('gives the past only when it is asked for, to a caller who may', async () => {
  const older = entryOf(entries, 'brain_decisions', idOf('brain_decisions:superseded-second'));
  const store = copyOf(sides.east.store, PROJECTS.east);
  let history = true;
  const memory = await open(store, { caller: () => ({ audience: 'personal', history }) });
  // Without a moment it leads to what replaced it.
  expect((await memory.get(older.key))?.key).toBe(older.successor);
  const past = await memory.get(older.key, older.from);
  expect([past?.key, past?.data['text']]).toEqual([older.key, older.data['text']]);
  const closed = entries.find(({ kind, audience }) => {
    return audience === 'restricted' && kind !== 'memory_tie';
  });
  if (!closed) throw new Error('the synthetic store has no closed row');
  expect(await memory.get(closed.key, closed.from)).toBeNull();

  const isRefused = (asked: Promise<unknown>) =>
    expect(asked).rejects.toMatchObject({
      codeName: 'E_MEMORY_HISTORY_REFUSED',
      message: 'The memory export gives no history',
      cause: undefined,
    });
  await isRefused(memory.get(older.key, '9000-01-01T00:00:00.000Z'));
  await isRefused(memory.get(older.key, 'some time ago'));
  history = false;
  for (const key of [older.key, closed.key, 'decision.absent']) {
    await isRefused(memory.get(key, older.from));
  }
  // The past of a store that has changed since is no answer either.
  history = true;
  change(store, replace());
  await isWithheld(memory.get(older.key, older.from));
}, 120_000);

describe('why there was no answer is counted for the host (T16557)', () => {
  it('one for each refusal, also while the store is as the file has it', async () => {
    const store = copyOf(sides.east.store, PROJECTS.east);
    const file = fileCopy('east');
    const refusals: MemoryRefusalCounts = {};
    let caller: MemoryCaller | undefined = PERSONAL;
    const memory = await open(store, { file, refusals, caller: () => caller });
    for (const [, ask] of routes) expect(isAnswer(await ask(memory))).toBe(true);
    // An entry that is missing is an answer.
    expect(await memory.get('decision.absent')).toBeNull();
    expect(refusals).toEqual({});

    const off = { storePath: store, scope: scopeOf('east'), file, device: DEVICE, refusals };
    for (const backend of [undefined, 'sqlite'] as const) {
      const asked = openCurrentMemoryExport({ ...off, backend, caller: () => PERSONAL });
      await expect(asked).rejects.toThrow('The AKB memory pilot is off');
    }
    await isWithheld(open(store, { file, refusals, device: OTHER_DEVICE }));
    await isWithheld(open(store, { file: sides.west.file, refusals }));
    await isWithheld(open(store, { file: join(pilot, 'none.akb'), refusals }));
    const older = join(pilot, 'older-engine.akb');
    during.origin = (origin) => ({ ...origin, engine: 'e'.repeat(64) });
    await exportMemoryToAkb({
      backend: 'akb',
      storePath: sides.east.store,
      scope: scopeOf('east'),
      file: older,
      device: DEVICE,
    });
    during.origin = (origin) => origin;
    await isWithheld(open(store, { file: older, refusals }));
    await isWithheld(open(copyOf(sides.east.store, PROJECTS.west), { refusals }));
    caller = undefined;
    for (const [, ask] of routes) await isWithheld(ask(memory));
    caller = PERSONAL;
    const { key, from } = decision();
    for (const asOf of [from, 'some time ago', from]) {
      await expect(memory.get(key, asOf)).rejects.toMatchObject({
        codeName: 'E_MEMORY_HISTORY_REFUSED',
      });
    }
    during.read = () => {
      throw new Error(`cannot read ${key}`);
    };
    await isWithheld(memory.get(key));
    during.read = () => {};
    const closed = await open(store, { file, refusals });
    await closed.close();
    for (const [, ask] of routes) await isWithheld(ask(closed));
    const current: MemoryRefusalCounts = {
      'not allowed here': 2,
      'file from elsewhere': 2,
      'file of another engine': 1,
      'unusable file': 1,
      'store of another project': 1,
      'caller not known': 4,
      'history not open': 3,
      'read failed': 1,
      'reader closed': 4,
    };
    expect(refusals).toEqual(current);
    // The store never changed: none of these came from a file that lags behind.
    expect(await memory.get(key)).not.toBeNull();

    let titles = 0;
    during.digest = () => change(store, `UPDATE tasks SET title = 'title ${titles++}'`);
    change(store, "UPDATE tasks SET title = 'the first'");
    await isWithheld(memory.get(key));
    during.digest = () => {};
    change(store, replace());
    for (const [, ask] of routes) await isWithheld(ask(memory));
    await isWithheld(open(store, { file, refusals }));
    rmSync(store);
    await isWithheld(memory.get(key));
    expect(refusals).toEqual({
      ...current,
      'store never rests': 1,
      'not current': 5,
      'unusable store': 1,
    });
  }, 120_000);
});

describe('an export of the global store (T16562)', () => {
  const GLOBAL: MemoryStoreScope = { scope: 'global' };
  let home: string;
  let store: string;
  let file: string;
  let refusals: MemoryRefusalCounts;

  /** Go on in another CLEO home, as a process that starts there does. */
  const moveTo = (folder: string): void => {
    home = folder;
    store = join(home, 'cleo.db');
    file = join(home, 'akb-pilot', 'global.akb');
    vi.stubEnv('CLEO_HOME', home);
    _resetDeviceIdCacheForTests();
  };
  const newHome = (): void => {
    moveTo(mkdtempSync(join(root, 'global-')));
    cpSync(stores.paths.global, store);
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(stores.paths.global + suffix)) {
        cpSync(stores.paths.global + suffix, store + suffix);
      }
    }
  };
  const put = (storePath = store) =>
    exportMemoryToAkb({ backend: 'akb', storePath, scope: GLOBAL, file, device: DEVICE });
  const ask = async (other: { storePath?: string; file?: string; device?: string } = {}) => {
    const memory = await openCurrentMemoryExport({
      backend: 'akb',
      storePath: store,
      scope: GLOBAL,
      file,
      device: DEVICE,
      caller: () => PERSONAL,
      refusals,
      ...other,
    });
    opened.push(memory);
    return memory;
  };

  beforeEach(() => {
    refusals = {};
    newHome();
  });
  afterEach(() => {
    vi.stubEnv('CLEO_HOME', dirname(pilot));
    _resetDeviceIdCacheForTests();
  });

  it('answers while it is current, not once it is stale, and again from a new export', async () => {
    const { origin } = await put();
    const id = readFileSync(join(home, 'device-id'), 'utf8');
    expect(JSON.stringify(origin)).not.toContain(id);
    const mine = String(stores.named.global.get('brain_decisions:current')?.key['id']);
    const rows: MemoryCarriedRow[] = [];
    exportMemoryTables(store, 'global', (row) => rows.push(row));
    const { key } = entryOf(planAkbEntries(rows, GLOBAL).entries, 'brain_decisions', mine);
    const memory = await ask();
    expect((await memory.get(key))?.key).toBe(key);
    expect(refusals).toEqual({});

    change(store, `UPDATE brain_decisions SET decision = '${WORD} newer' WHERE id = '${mine}'`);
    await isWithheld(memory.get(key));
    await isWithheld(ask());
    expect(refusals).toEqual({ 'not current': 2 });

    expect((await put()).origin).toMatchObject({ store: origin.store, replaces: origin.source });
    expect(readFileSync(join(home, 'device-id'), 'utf8')).toBe(id);
    expect((await (await ask()).search(WORD)).map((hit) => hit.key)).toEqual([key]);
    expect(refusals).toEqual({ 'not current': 2 });
  }, 120_000);

  it.each(OTHER_ENGINES)(
    'gives nothing from a file made %s, still reads it for its checks, and replaces it',
    async (_when, older) => {
      await changeEngine(store, GLOBAL, file, older);
    },
    120_000,
  );

  it('gives nothing in another home or on another machine, though every file was copied', async () => {
    await put();
    const [first, theirs] = [home, file];
    const memory = await ask();

    const copy = join(root, 'copied-home');
    cpSync(first, copy, { recursive: true, preserveTimestamps: true });
    moveTo(copy);
    await isWithheld(ask());
    // Nor is the copied file replaced: it is the export of another store.
    await expect(put()).rejects.toThrow('it is from another project or store');

    newHome();
    await put();
    await isWithheld(ask({ file: theirs }));
    await isWithheld(ask({ storePath: join(first, 'cleo.db') }));
    // Theirs is not in the pilot's folder of this home, so it is copied to where it may be read.
    copyFileSync(theirs, join(dirname(file), 'theirs.akb'));
    await isWithheld(ask({ file: join(dirname(file), 'theirs.akb') }));

    expect(refusals).toEqual({
      'store of another home': 2,
      'unusable file': 1,
      'store not named': 1,
    });

    moveTo(first);
    refusals = {};
    during.machine = () => 'another-machine';
    await isWithheld(ask());
    await isWithheld(memory.search(WORD));
    expect(refusals).toEqual({ 'store of another home': 1 });
    during.machine = (id) => id;
    expect(await ask()).toBeDefined();
  }, 120_000);

  it('gives nothing when the file or the home does not say which store it is, and makes no id', async () => {
    // Not the global store of the home in use, so the export cannot name it.
    const elsewhere = copyOf(stores.paths.global, PROJECTS.east);
    expect((await put(elsewhere)).origin.store).toBeNull();
    expect(existsSync(join(home, 'device-id'))).toBe(false);
    await isWithheld(ask());
    expect(existsSync(join(home, 'device-id'))).toBe(false);

    // A file from before stores were named makes way for one that names it.
    expect((await put()).origin.store).toMatch(/^[0-9a-f]{64}$/);
    await isWithheld(ask({ storePath: elsewhere }));
    const memory = await ask();
    rmSync(join(home, 'device-id'));
    await isWithheld(memory.search(WORD));
    during.machine = () => undefined;
    await isWithheld(ask());
    expect(refusals).toEqual({ 'store not named': 4 });
    expect(existsSync(join(home, 'device-id'))).toBe(false);
  }, 120_000);

  it('is checked like that of a project, and neither answers for the other', async () => {
    await put();
    await isWithheld(ask({ device: OTHER_DEVICE }));
    const both = { backend: 'akb', device: DEVICE, refusals } as const;
    const project = join(dirname(file), 'project.akb');
    copyFileSync(sides.east.file, project);
    await isWithheld(ask({ file: project }));
    await isWithheld(ask({ file: project, storePath: sides.east.store }));
    const caller = () => PERSONAL;
    await isWithheld(
      openCurrentMemoryExport({ ...both, storePath: store, scope: scopeOf('east'), file, caller }),
    );
    expect(refusals).toEqual({ 'file from elsewhere': 4 });
    const outsider = await openCurrentMemoryExport({
      ...both,
      storePath: store,
      scope: GLOBAL,
      file,
      caller: () => ({ audience: 'internal', history: false }),
    });
    opened.push(outsider);
    const rows: MemoryCarriedRow[] = [];
    exportMemoryTables(store, 'global', (row) => rows.push(row));
    const closed = planAkbEntries(rows, GLOBAL).entries.find(({ audience, to }) => {
      return audience === 'personal' && to === null;
    });
    if (!closed) throw new Error('the synthetic store lacks such a row');
    expect(await outsider.get(closed.key)).toBeNull();
    expect((await (await ask()).get(closed.key))?.key).toBe(closed.key);
    await expect(ask({ storePath: join(getDefaultCleoHome(), 'cleo.db') })).rejects.toThrow(
      'is in the default CLEO home',
    );
    expect(refusals).toEqual({ 'file from elsewhere': 4, 'not allowed here': 1 });
  }, 120_000);
});
