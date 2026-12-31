/**
 * The only way to the vendored AKB engine, for the memory pilot that is off by
 * default. Importing this module does not touch the engine file.
 *
 * The file is `dist/engine-file.js` of `@cleocode/akb-core` 0.14.0, unchanged and
 * with its licence notices: npm tarball SHA-256
 * d1cb4e4a03d5cca8407bd0277fa74e6cc5128096a04823e27dec4d8faeeadb40, built from
 * commit 07144707c6516627f2ae08195bbad41c74893dee.
 *
 * The engine opens SQLite itself, outside `openCleoDb`, and the database-open
 * lints cannot see that in minified code. A writable open adds tables, and its
 * first use turns on WAL for good. So only `openStore`, which reads, and
 * `openForExport`, which writes, are handed out. Both open only files in the
 * pilot's folder that hold nothing but AKB tables, and never in the default CLEO home.
 *
 * What still gets round it: a file or folder swapped between the check and the
 * open, foreign tables added to a store that is already open, and code that
 * imports the vendored file or `node:sqlite` itself.
 *
 * @task T16148
 * @epic T14723
 * @see docs store `akb-memory-pilot-design`
 * @module memory/pilot/akb-engine
 */

import { hash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createRequire, isBuiltin, registerHooks } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  AkbExportOptions,
  AkbPilotEngine,
  AkbReader,
  AkbRow,
  AkbStore,
  AkbTables,
} from '@cleocode/contracts/memory/akb-engine.js';

/** Trusted pin, kept in code so that it cannot change together with the file. */
const SHA256 = '9b42c2688165548ae928cdfe0f6da5039715444a81ee9c8e14c74a259e9bae96';

/** The same place from `src` and from `dist`. */
const FILE = fileURLToPath(new URL('../../../vendor/akb/engine-file.mjs', import.meta.url));

/** The one folder that may hold AKB stores, under the CLEO home. */
const STORES = 'akb-pilot';

/** How many rows are held at once while a table is read. */
const PAGE = 200;

/** A query in an open transaction. */
interface Sql {
  all(sql: string, params?: Array<string | number>): Promise<AkbRow[]>;
}

/** A connection of the engine. */
interface Driver {
  /** One transaction. The engine's own reads wait until it is over. */
  read<T>(use: (db: Sql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** What the vendored file exports. Never handed out: `sqlite` opens any file. */
interface VendoredEngine extends Pick<AkbPilotEngine, 'importRecords' | 'AkbError'> {
  readonly Akb: { open(driver: Driver, opts: AkbExportOptions): Promise<AkbStore> };
  sqlite(path: string, opts: { readOnly: boolean }): Driver;
}

function isEngine(module: unknown): module is VendoredEngine {
  return (
    typeof module === 'object' &&
    module !== null &&
    'Akb' in module &&
    typeof module.Akb === 'function' &&
    'sqlite' in module &&
    typeof module.sqlite === 'function' &&
    'importRecords' in module &&
    typeof module.importRecords === 'function' &&
    'AkbError' in module &&
    typeof module.AkbError === 'function'
  );
}

function runCheckedBytes(): VendoredEngine {
  let file: string;
  let bytes: Buffer;
  try {
    // Node resolves links too, so the hook below must know the real path.
    file = realpathSync(FILE);
    bytes = readFileSync(file);
  } catch (cause) {
    throw new Error(
      `Cannot read the AKB engine at ${FILE}. The published package leaves it out: run the memory pilot from a source checkout, or set brain.backend to sqlite.`,
      { cause },
    );
  }
  const found = hash('sha256', bytes);
  if (found !== SHA256) {
    throw new Error(
      `The AKB engine at ${file} was changed and was not run: its SHA-256 is ${found}, expected ${SHA256}. Restore the file from Git.`,
    );
  }

  // Loading is synchronous, so while the hook is on nothing but the engine and
  // Node's own modules can load. Anything else would be bytes nobody checked.
  const url = pathToFileURL(file).href;
  let served = false;
  const hooks = registerHooks({
    load(wanted, context, nextLoad) {
      if (isBuiltin(wanted)) return nextLoad(wanted, context);
      if (wanted !== url) throw new Error(`Refused to load ${wanted} in place of the AKB engine.`);
      served = true;
      return { format: 'module', source: bytes.toString('utf8'), shortCircuit: true };
    },
  });
  try {
    // Not `import()`: Vitest rewrites that and would read the file itself.
    const loaded: unknown = createRequire(import.meta.url)(file);
    if (!served) throw new Error('The AKB engine was loaded before without a check.');
    if (!isEngine(loaded)) throw new Error('The AKB engine lacks an export that the pilot calls.');
    return loaded;
  } finally {
    hooks.deregister();
  }
}

/**
 * Whether a path is a folder or lies in it. The folders are compared by device
 * and inode: where the file system ignores case, one folder has many names, and
 * `realpathSync` keeps the one it was given.
 *
 * @param path - A file or folder. It need not exist.
 * @param folder - The folder. If it does not exist, only its name is compared.
 * @returns True also when a link leads into the folder.
 * @example
 * ```ts
 * liesIn(storePath, getDefaultCleoHome());
 * ```
 * @task T16148
 */
export function liesIn(path: string, folder: string): boolean {
  const upFrom = (at: string): string[] =>
    dirname(at) === at ? [at] : [at, ...upFrom(dirname(at))];
  const identity = (at: string): string | undefined => {
    const stat = statSync(at, { bigint: true, throwIfNoEntry: false });
    return stat && `${stat.dev}:${stat.ino}`;
  };
  const asked = upFrom(resolve(path));
  const there = asked.find((at) => existsSync(at));
  const above = there === undefined ? asked : [...asked, ...upFrom(realpathSync(there))];
  const wanted = identity(folder);
  return above.some(
    (at) => at === resolve(folder) || (wanted !== undefined && identity(at) === wanted),
  );
}

/** The real path of a store in the pilot's folder, and whether the file is there. */
function locateStore(home: string, path: string, forExport: boolean) {
  if (path === '' || path === ':memory:' || path.toLowerCase().startsWith('file:')) {
    throw new Error(`An AKB store needs the path of a file, not "${path}".`);
  }
  const folder = join(home, STORES);
  const asked = resolve(path);
  if (lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`${folder} is a link. AKB stores need a real folder.`);
  }
  if (forExport) mkdirSync(folder, { recursive: true, mode: 0o700 });
  let root: string;
  let parent: string;
  try {
    root = realpathSync(folder);
    parent = realpathSync(dirname(asked));
  } catch (cause) {
    throw new Error(`There is no AKB store at ${asked}. Stores are kept in ${folder}.`, { cause });
  }
  if (parent !== root) throw new Error(`${asked} is outside ${folder}, where AKB stores are kept.`);
  const file = join(root, basename(asked));
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`${asked} is a link or a folder, not an AKB store.`);
  if (!stat && !forExport) throw new Error(`There is no AKB store at ${asked}.`);
  // The check and the reader open the path as a URI, where these would lead to another file.
  if (/[?#%]/.test(file))
    throw new Error(`The path of an AKB store cannot hold ?, # or %: ${file}`);
  return { file, exists: stat !== undefined };
}

/**
 * Refuses what the types leave out of an update. A dated one can undo an end
 * date that was set meanwhile, unless it gives the dates it was planned from as
 * `read` (AKB T062). The pilot needs no dated update, so it takes none.
 */
function guardUpdates(store: AkbStore, AkbError: VendoredEngine['AkbError']): AkbStore {
  const submit = store.submit.bind(store);
  // Set on the store itself: importRecords needs the real object, and never updates.
  store.submit = async (actor, submission) => {
    for (const op of submission.ops) {
      const field = ['valid', 'override', 'correct'].find((name) => name in op);
      if (op.op === 'update' && field) {
        throw new AkbError('INVALID', `An update of ${op.key} cannot set ${field} in the pilot.`);
      }
    }
    return submit(actor, submission);
  };
  return store;
}

/**
 * Whether a log beside an AKB file holds something. An immutable open does not see it,
 * so the file alone is then not all there is. An empty log holds nothing to miss.
 *
 * @param file - The AKB file.
 * @returns Whether to refuse the file.
 * @example
 * ```ts
 * if (hasUnreadLog(file)) throw new Error('in use, or was not closed');
 * ```
 * @task T16300
 */
export const hasUnreadLog = (file: string): boolean =>
  Boolean(lstatSync(`${file}-wal`, { throwIfNoEntry: false })?.size);

/** The real path of a store that is safe to open. Changes nothing, but makes the folder for an export. */
async function checkStore(path: string, forExport: boolean): Promise<string> {
  const [{ getCleoHome, getDefaultCleoHome }, { openCleoDbImmutable }] = await Promise.all([
    import('@cleocode/paths'),
    import('../../store/open-cleo-db.js'),
  ]);
  const home = getCleoHome();
  // Also true when CLEO_HOME is not set.
  if (liesIn(home, getDefaultCleoHome())) {
    throw new Error(
      `The AKB pilot does not run in the default CLEO home, ${home}. Set CLEO_HOME to another folder.`,
    );
  }
  const { file, exists } = locateStore(home, path, forExport);
  if (exists) {
    if (hasUnreadLog(file)) {
      throw new Error(
        `${file} was not opened: it is in use or was not closed, as ${file}-wal is not empty.`,
      );
    }
    const snapshot = openCleoDbImmutable(file);
    try {
      const names = snapshot.db
        .prepare("SELECT name FROM sqlite_schema WHERE type IN ('table', 'view')")
        .all()
        .map(({ name }) => String(name));
      const foreign = names.some((name) => !/^(akb|sqlite)_/.test(name));
      if (foreign || !names.includes('akb_meta') || !names.includes('akb_schema')) {
        throw new Error(
          `${file} is not an AKB store, or holds other tables too. It was not changed.`,
        );
      }
    } finally {
      snapshot.close();
    }
  }
  return file;
}

async function attach(
  engine: VendoredEngine,
  driver: Driver,
  opts: AkbExportOptions,
): Promise<AkbStore> {
  try {
    return await engine.Akb.open(driver, opts);
  } catch (error) {
    await driver.close();
    throw error;
  }
}

/** The tables that one transaction sees. AKB makes all of them with a rowid; one without is refused by SQLite. */
function tablesOf(db: Sql): AkbTables {
  const names = async (): Promise<string[]> => {
    const found = await db.all(
      `SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'akb_*'
         AND name NOT IN ('akb_meta', 'akb_identity') ORDER BY name`,
    );
    return found.map(({ name }) => String(name));
  };
  return {
    names,
    async *rows(name) {
      if (!(await names()).includes(name)) throw new Error(`The AKB store has no table ${name}.`);
      const page = (where: string) =>
        `SELECT t.rowid AS "the rowid", t.* FROM "${name}" AS t ${where} ORDER BY t.rowid LIMIT ${PAGE}`;
      let found = await db.all(page(''));
      while (found.length > 0) {
        for (const { 'the rowid': _at, ...row } of found) yield row;
        const last = found.at(-1)?.['the rowid'];
        found = await db.all(page('WHERE t.rowid > ?'), [Number(last)]);
      }
    },
  };
}

/** What tells a file from another one, and from itself after a write. */
function stateOf(file: string): string | undefined {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':');
}

async function openStore(engine: VendoredEngine, path: string): Promise<AkbReader> {
  const file = await checkStore(path, false);
  const opened = stateOf(file);
  // Immutable, because a plain read-only open of a WAL database makes -wal and -shm files.
  const uri = `${pathToFileURL(file).href}?immutable=1`;
  const driver = engine.sqlite(uri, { readOnly: true });
  return Object.assign(await attach(engine, driver, {}), {
    readTables: <T>(use: (tables: AkbTables) => Promise<T>) =>
      driver.read((db) => use(tablesOf(db))),
    unchanged: () => stateOf(file) === opened,
  });
}

async function openForExport(
  engine: VendoredEngine,
  path: string,
  { schema }: AkbExportOptions = {},
): Promise<AkbStore> {
  const file = await checkStore(path, true);
  // SQLite would make it readable to others in a folder that is open to them. It
  // gives the -wal, -shm and -journal the mode of the file.
  if (!existsSync(file)) closeSync(openSync(file, 'wx', 0o600));
  const store = await attach(engine, engine.sqlite(file, { readOnly: false }), { schema });
  return guardUpdates(store, engine.AkbError);
}

/**
 * Whether the engine file is there. It is in a source checkout and not in the
 * published package. The file is not read.
 *
 * @returns `true` when {@link loadAkbEngine} has a file to check and run.
 * @task T16792
 */
export function hasAkbEngine(): boolean {
  return existsSync(FILE);
}

let engine: VendoredEngine | undefined;

/**
 * Loads the AKB engine once per process, after checking its bytes, and runs
 * exactly those bytes. It is synchronous, so two callers cannot load it twice.
 *
 * @param backend - The `brain.backend` setting. Anything but `akb` is refused
 *   before the file is read.
 * @returns What the pilot may use of the engine.
 * @throws Error when the pilot is off, or the file is absent or changed.
 *
 * @example
 * ```ts
 * const { openStore } = loadAkbEngine('akb');
 * const reader = await openStore(path);
 * ```
 */
export function loadAkbEngine(backend: string | undefined): AkbPilotEngine {
  if (backend !== 'akb') {
    throw new Error(`The AKB memory pilot is off: brain.backend is ${backend ?? 'not set'}.`);
  }
  engine ??= runCheckedBytes();
  const vendored = engine;
  return {
    openStore: (path) => openStore(vendored, path),
    openForExport: (path, opts) => openForExport(vendored, path, opts),
    importRecords: vendored.importRecords,
    AkbError: vendored.AkbError,
  };
}
