/**
 * The vendored AKB engine, its loader and the stores it opens (T16148). Cases
 * about loading run the loader's source in a Node process of its own.
 *
 * @task T16148
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import {
  appendFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  AkbActor,
  AkbOp,
  AkbSearchIndex,
  AkbStore,
} from '@cleocode/contracts/memory/akb-engine.js';
import { getDefaultCleoHome } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAkbEngine } from '../akb-engine.js';

const core = fileURLToPath(new URL('../../../../', import.meta.url));
const LOADER = 'src/memory/pilot/akb-engine.ts';
const ENGINE = 'vendor/akb/engine-file.mjs';
/** What the manifest says of the engine, which is also the version in its bytes. */
const VERSION: string = JSON.parse(readFileSync(join(core, 'vendor/akb/manifest.json'), 'utf8'))[
  'engine-file.mjs'
].version;
const BYTES = 1_236_451;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cleo-akb-engine-'));
  dirs.push(dir);
  return dir;
}

/** A private copy of the loader, with the engine unless told otherwise. */
function fixture(withEngine = true): string {
  const root = tempDir();
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  for (const file of withEngine ? [LOADER, ENGINE] : [LOADER]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join(core, file), join(root, file));
  }
  return root;
}

/** Run `code` with `loadAkbEngine` of the package at `root`, in a new process. */
function run(root: string, code: string) {
  const loader = JSON.stringify(pathToFileURL(join(root, LOADER)).href);
  const script = `const { loadAkbEngine } = await import(${loader});\n${code}`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env['PATH'], HOME: root },
  });
}

describe('vendored AKB engine (T16148)', () => {
  it('is the pinned file with its licence notices', () => {
    const bytes = readFileSync(join(core, ENGINE));
    expect(bytes.length).toBe(BYTES);
    expect(hash('sha256', bytes)).toBe(
      '6cd0b58b05e4d28485d3847196dc5b4c7b236e06cfe7d78909f86f84e33a6f38',
    );
    const text = bytes.toString('utf8');
    for (const name of ['akb-core contributors', 'node_modules/ajv', 'node_modules/zod']) {
      expect(text).toContain(name);
    }
  });

  it('refuses changed bytes before any of them run', () => {
    const root = fixture();
    const marker = join(root, 'ran');
    appendFileSync(
      join(root, ENGINE),
      `\nprocess.getBuiltinModule('fs').writeFileSync(${JSON.stringify(marker)}, '');\n`,
    );
    const result = run(root, "loadAkbEngine('akb');");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('was changed and was not run');
    expect(existsSync(marker)).toBe(false);
  });

  it('runs the bytes it checked, not a second read of the file', () => {
    const root = fixture();
    const result = run(
      root,
      `
      const { default: fs } = await import('node:fs');
      const { syncBuiltinESMExports } = await import('node:module');
      const read = fs.readFileSync;
      fs.readFileSync = (path, ...rest) => {
        const bytes = read(path, ...rest);
        if (String(path).endsWith('/engine-file.mjs')) fs.writeFileSync(path, 'throw new Error("swapped");');
        return bytes;
      };
      syncBuiltinESMExports();
      console.log(typeof loadAkbEngine('akb').openStore);`,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('function');
    expect(readFileSync(join(root, ENGINE), 'utf8')).toBe('throw new Error("swapped");');
  });

  it('serves the checked bytes through a linked vendor folder', () => {
    const [root, elsewhere] = [fixture(false), fixture()];
    symlinkSync(join(elsewhere, 'vendor'), join(root, 'vendor'), 'junction');
    const result = run(root, "console.log(typeof loadAkbEngine('akb').openStore);");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('function');
  });

  it('refuses an engine that something else loaded unchecked', () => {
    const root = fixture();
    const file = JSON.stringify(join(root, ENGINE));
    const result = run(
      root,
      `const { createRequire } = await import('node:module');
      createRequire(import.meta.url)(${file});
      loadAkbEngine('akb');`,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('was loaded before without a check');
  });

  it('gives two callers one engine and hands out no way to open any file', () => {
    const [one, two] = [loadAkbEngine('akb'), loadAkbEngine('akb')];
    expect(two.AkbError).toBe(one.AkbError);
    expect(Object.keys(one).sort()).toEqual([
      'AkbError',
      'importRecords',
      'openForExport',
      'openStore',
    ]);
  });

  it.each([
    ['undefined', 'not set'],
    ["'sqlite'", 'sqlite'],
  ])('does not look for the file while brain.backend is %s', (backend, shown) => {
    // Without the file, any attempt to read it would give the other error.
    const result = run(fixture(false), `loadAkbEngine(${backend});`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`The AKB memory pilot is off: brain.backend is ${shown}.`);
  });

  it('says that the published package leaves the file out', () => {
    const result = run(fixture(false), "loadAkbEngine('akb');");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('The published package leaves it out');
  });

  it('is not in the packed file list', () => {
    const out = execFileSync(
      'npm',
      ['pack', '--dry-run', '--json', '--ignore-scripts', '--offline'],
      {
        cwd: core,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        shell: process.platform === 'win32',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    const [report]: { files: { path: string; size: number }[] }[] = Object.values(JSON.parse(out));
    expect(report.files.map(({ path }) => path)).toContain('package.json');
    const shipped = report.files.filter(
      ({ path, size }) => /engine-file|^vendor/.test(path) || size === BYTES,
    );
    expect(shipped).toEqual([]);
  });
});

describe('AKB pilot stores (T16148)', () => {
  const actor: AkbActor = {
    id: 'pilot',
    kind: 'system',
    audience: 'internal',
    spaces: ['project:demo', 'main'],
  };
  const note = (name: string, body: string): AkbOp => ({
    op: 'create',
    space: 'project:demo',
    key: `notes.${name}`,
    kind: 'article',
    title: `Note ${name}`,
    data: { body },
  });
  const heron = note('heron', 'The heron waits by the river.');
  const { openStore, openForExport, AkbError } = loadAkbEngine('akb');
  let home: string;
  let folder: string;

  beforeEach(() => {
    home = tempDir();
    folder = join(home, 'akb-pilot');
    vi.stubEnv('CLEO_HOME', home);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  /** A small database that is not AKB's. */
  function foreignDb(
    path: string,
    tables = ['tasks_tasks', 'brain_observations'],
    journal = 'delete',
  ): void {
    mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA journal_mode=${journal}`);
    for (const table of tables) db.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY)`);
    db.close();
  }

  it('writes a store, then reads it again read-only', async () => {
    const path = join(folder, 'round-trip.db');
    const store = await openForExport(path);
    const receipt = await store.submit(actor, { ops: [heron], reason: 'Synthetic test' });
    await store.close();
    expect(receipt.status).toBe('published');

    const reader = await openStore(path);
    try {
      const entry = await reader.get(actor, 'notes.heron');
      expect(entry?.data).toEqual({ body: 'The heron waits by the river.' });
      expect(await reader.verifyIntegrity()).toEqual([]);

      // Refused by AKB's own rules, not because the file is read-only.
      const outsider = { ...actor, spaces: ['project:other', 'main'] };
      expect(await reader.get(outsider, 'notes.heron')).toBeNull();
      const denied = reader.get(outsider, 'notes.heron', { spaces: ['project:demo'] });
      await expect(denied).rejects.toBeInstanceOf(AkbError);
      await expect(denied).rejects.toMatchObject({ code: 'DENIED' });
    } finally {
      await reader.close();
    }
  });

  it('answers a search from the saved index without loading the store', async () => {
    const path = join(folder, 'indexed.db');
    const names = [...'abcdefgh'].flatMap((a) => [...'klmno'].map((b) => `${a}${b}`));
    const store = await openForExport(path);
    const ops = [heron, ...names.map((name) => note(name, `Plain text about ${name}.`))];
    await store.submit(actor, { ops, reason: 'Synthetic test' });
    const index = await store.searchIndex(actor);
    await store.close();
    expect(index).not.toBeNull();

    const reader = await openStore(path);
    const all = vi.spyOn(StatementSync.prototype, 'all');
    /** The keys found, and the most rows that one statement read for them. */
    const search = async (opts: { index?: typeof index }) => {
      all.mockClear();
      const hits = await reader.search(actor, 'heron', opts);
      const rows = all.mock.results.map(({ value }) => (Array.isArray(value) ? value.length : 0));
      return { keys: hits.map(({ key }) => key), most: Math.max(...rows) };
    };
    try {
      const indexed = await search({ index });
      expect(indexed.keys).toEqual(['notes.heron']);
      expect(indexed.most).toBeLessThan(names.length);
      // The control: without the index the same search reads every entry.
      const full = await search({});
      expect(full.keys).toEqual(['notes.heron']);
      expect(full.most).toBeGreaterThan(names.length);
    } finally {
      await reader.close();
    }
  });

  it('does not use an index that an older engine made, until it is made again', async () => {
    const path = join(folder, 'older.db');
    const store = await openForExport(path);
    await store.submit(actor, { ops: [heron], reason: 'Synthetic test' });
    const fresh = await store.searchIndex(actor);
    await store.close();

    /** The index for the same store and reader, by this engine with another version number. */
    const madeBy = (version: string): AkbSearchIndex => {
      const text = readFileSync(join(core, ENGINE), 'utf8');
      const parts = text.split(`"${VERSION}"`);
      expect(parts).toHaveLength(2);
      const file = join(tempDir(), 'engine.mjs');
      writeFileSync(file, parts.join(`"${version}"`));
      const [engine, uri] = [file, path].map((at) => pathToFileURL(at).href);
      const script = `const { Akb, sqlite } = await import(${JSON.stringify(engine)});
        const kb = await Akb.open(sqlite(${JSON.stringify(`${uri}?immutable=1`)}, { readOnly: true }), {});
        console.log(JSON.stringify(await kb.searchIndex(${JSON.stringify(actor)})));
        await kb.close();`;
      const args = ['--input-type=module', '-e', script];
      return JSON.parse(execFileSync(process.execPath, args, { cwd: home, encoding: 'utf8' }));
    };

    const reader = await openStore(path);
    try {
      const statusOf = async (index: AkbSearchIndex | null) => {
        const statuses: string[] = [];
        const hits = await reader.search(actor, 'heron', { index }, (one) => statuses.push(one));
        expect(hits.map(({ key }) => key)).toEqual(['notes.heron']);
        return statuses;
      };
      expect(await statusOf(madeBy('0.0.1'))).toEqual(['rejected']);
      // The control: only the version number differs.
      expect(await statusOf(madeBy(VERSION))).toEqual(['used']);
      expect(await statusOf(fresh)).toEqual(['used']);
    } finally {
      await reader.close();
    }
  });

  /** Every file in the pilot's folder, with its bytes and mode. */
  const state = () =>
    readdirSync(folder).map((name) => {
      const path = join(folder, name);
      return { name, bytes: hash('sha256', readFileSync(path)), mode: statSync(path).mode };
    });

  it.each([
    ['no AKB tables', ['tasks_tasks', 'brain_observations'], 'delete'],
    ['AKB tables beside others', ['akb_meta', 'akb_schema', 'tasks_tasks'], 'delete'],
    ['no AKB tables, in WAL mode,', ['tasks_tasks', 'brain_observations'], 'wal'],
  ])('refuses a database with %s and leaves it as it was', async (_, tables, journal) => {
    const path = join(folder, 'cleo.db');
    foreignDb(path, tables, journal);
    const before = state();
    expect(before.map(({ name }) => name)).toEqual(['cleo.db']);
    await expect(openForExport(path)).rejects.toThrow('is not an AKB store');
    await expect(openStore(path)).rejects.toThrow('is not an AKB store');
    expect(state()).toEqual(before);
    // The journal mode is part of the file, so this says that WAL was not turned on.
    const db = new DatabaseSync(path, { readOnly: true });
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: journal });
    db.close();
  });

  it('refuses a database whose -wal is not empty without opening it', async () => {
    const source = join(tempDir(), 'cleo.db');
    foreignDb(source, undefined, 'wal');
    const db = new DatabaseSync(source);
    db.exec("INSERT INTO tasks_tasks VALUES ('T1')");
    mkdirSync(folder);
    const path = join(folder, 'cleo.db');
    for (const end of ['', '-wal']) cpSync(source + end, path + end);
    db.close();
    const before = state();
    await expect(openForExport(path)).rejects.toThrow('was not opened');
    await expect(openStore(path)).rejects.toThrow('was not opened');
    expect(state()).toEqual(before);
  });

  it('opens a store again beside an empty -wal', async () => {
    const path = join(folder, 'again.db');
    const store = await openForExport(path);
    await store.submit(actor, { ops: [heron], reason: 'Synthetic test' });
    await store.close();
    writeFileSync(`${path}-wal`, '');
    for (const _ of ['first', 'second']) {
      const reader = await openStore(path);
      expect((await reader.get(actor, 'notes.heron'))?.rev).toBe(1);
      await reader.close();
    }
  });

  it('opens for reading unless an export asks to write', async () => {
    const path = join(folder, 'plain.db');
    await expect(openStore(path)).rejects.toThrow('There is no AKB store');
    expect(readdirSync(home)).toEqual([]);

    const store = await openForExport(path);
    await store.submit(actor, { ops: [heron], reason: 'Synthetic test' });
    await store.close();
    const before = state();
    expect(before.map(({ name }) => name)).toEqual(['plain.db']);

    await expect(openStore(join(folder, 'missing.db'))).rejects.toThrow('There is no AKB store');
    // The type has no submit, so this goes round it to reach the database.
    const reader = (await openStore(path)) as AkbStore;
    try {
      expect((await reader.get(actor, 'notes.heron'))?.rev).toBe(1);
      const ops = [note('egret', 'The egret stands in the reeds.')];
      await expect(reader.submit(actor, { ops, reason: 'Synthetic test' })).rejects.toThrow(
        /read-?only/i,
      );
      expect(await reader.get(actor, 'notes.egret')).toBeNull();
      expect(state()).toEqual(before);
    } finally {
      await reader.close();
    }
    expect(state()).toEqual(before);
  });

  it('refuses a pilot folder that is a link and makes nothing behind it', async () => {
    const outside = tempDir();
    symlinkSync(outside, folder, 'junction');
    for (const path of [join(folder, 'cleo.db'), join(outside, 'cleo.db')]) {
      await expect(openForExport(path), path).rejects.toThrow('is a link');
    }
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses the default CLEO home, named, linked, from inside or by leaving CLEO_HOME out', async () => {
    // In the sandbox of the test setup, which also refuses writes to the real one.
    const usual = getDefaultCleoHome();
    mkdirSync(usual, { recursive: true });
    const link = join(home, 'link');
    symlinkSync(usual, link, 'junction');
    for (const value of [undefined, '', usual, link, join(usual, 'inner'), join(link, 'inner')]) {
      vi.stubEnv('CLEO_HOME', value);
      const path = join(value || usual, 'akb-pilot', 'new.db');
      await expect(openForExport(path), String(value)).rejects.toThrow('default CLEO home');
    }
    expect(existsSync(join(usual, 'akb-pilot'))).toBe(false);
  });

  it('refuses the default CLEO home in other letter case', async ({ skip }) => {
    const usual = getDefaultCleoHome();
    mkdirSync(usual, { recursive: true });
    const other = join(dirname(usual), basename(usual).toUpperCase());
    skip(!existsSync(other), 'this file system tells upper from lower case');
    vi.stubEnv('CLEO_HOME', other);
    const asked = openForExport(join(other, 'akb-pilot', 'new.db'));
    await expect(asked).rejects.toThrow('default CLEO home');
    expect(existsSync(join(usual, 'akb-pilot'))).toBe(false);
  });

  it.each([
    ['valid', { to: '2030-01-01' }],
    ['override', true],
    ['correct', true],
  ])('refuses an update that sets %s and takes one that does not', async (field, value) => {
    const store = await openForExport(join(folder, 'updates.db'));
    try {
      const reason = 'Synthetic test';
      await store.submit(actor, { ops: [heron], reason });
      const update: AkbOp = {
        op: 'update',
        space: 'project:demo',
        key: 'notes.heron',
        base: 1,
        set: { title: 'Heron by the river' },
      };
      const refused = store.submit(actor, { ops: [{ ...update, [field]: value }], reason });
      await expect(refused).rejects.toBeInstanceOf(AkbError);
      await expect(refused).rejects.toThrow(`cannot set ${field}`);
      expect((await store.get(actor, 'notes.heron'))?.rev).toBe(1);
      await store.submit(actor, { ops: [update], reason });
      expect((await store.get(actor, 'notes.heron'))?.rev).toBe(2);
    } finally {
      await store.close();
    }
  });

  it('refuses a database that a link in the folder leads to', async () => {
    const target = join(home, 'cleo.db');
    foreignDb(target);
    const before = readFileSync(target);
    mkdirSync(folder);
    symlinkSync(target, join(folder, 'soft.db'));
    linkSync(target, join(folder, 'hard.db'));
    await expect(openForExport(join(folder, 'soft.db'))).rejects.toThrow('is a link or a folder');
    await expect(openForExport(join(folder, 'hard.db'))).rejects.toThrow('is not an AKB store');
    expect(readFileSync(target).equals(before)).toBe(true);
  });

  it('refuses paths outside its folder and makes nothing there', async () => {
    const outside = tempDir();
    mkdirSync(folder);
    symlinkSync(outside, join(folder, 'away'), 'junction');
    for (const path of [
      join(outside, 'new.db'),
      join(home, 'new.db'),
      join(folder, '..', 'new.db'),
      join(folder, 'away', 'new.db'),
    ]) {
      await expect(openForExport(path), path).rejects.toThrow('is outside');
    }
    for (const path of ['', ':memory:', `file:${join(folder, 'new.db')}`]) {
      await expect(openForExport(path), path).rejects.toThrow('needs the path of a file');
    }
    for (const name of ['a?b.db', 'a#b.db', 'a%62.db']) {
      await expect(openForExport(join(folder, name)), name).rejects.toThrow('cannot hold');
    }
    await expect(openStore(join(folder, 'new.db'))).rejects.toThrow('There is no AKB store');
    expect(readdirSync(outside)).toEqual([]);
    expect(readdirSync(home)).toEqual(['akb-pilot']);
    expect(readdirSync(folder)).toEqual(['away']);
  });
});
