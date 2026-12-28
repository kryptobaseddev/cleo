/**
 * The only way to the vendored AKB engine, for the memory pilot that is off by
 * default. Importing this module does not touch the engine file.
 *
 * The file is `dist/engine-file.js` of `@cleocode/akb-core` 0.13.0, unchanged and
 * with its licence notices: npm tarball SHA-256
 * aa305deab1325e8f8bb5979074e2319c2da0b4710613bbf8257d5c796750b034, built from
 * commit af155b9c1b1534de1a20a73dd1f1279cbbf7c588.
 *
 * The engine opens SQLite itself, outside `openCleoDb`. The database-open lints
 * cannot see that in minified code, so the rule is kept by hand: it may open only
 * files of its own, never a CLEO database.
 *
 * @task T16148
 * @epic T14723
 * @see docs store `akb-memory-pilot-design`
 * @module memory/pilot/akb-engine
 */

import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { AkbEngine } from '@cleocode/contracts/memory/akb-engine.js';

/** Trusted pin, kept in code so that it cannot change together with the file. */
const SHA256 = '0ec7e6a8110a675a898c7961d0b6bae6391d0debe60c8d477cf19ae415e87693';

/** The same place from `src` and from `dist`. */
const FILE = new URL('../../../vendor/akb/engine-file.mjs', import.meta.url);

function checkedBytes(): Buffer {
  let bytes: Buffer;
  try {
    bytes = readFileSync(FILE);
  } catch (cause) {
    throw new Error(
      `Cannot read the AKB engine at ${fileURLToPath(FILE)}. The published package leaves it out: run the memory pilot from a source checkout, or set brain.backend to sqlite.`,
      { cause },
    );
  }
  const found = hash('sha256', bytes);
  if (found !== SHA256) {
    throw new Error(
      `The AKB engine at ${fileURLToPath(FILE)} was changed and was not run: its SHA-256 is ${found}, expected ${SHA256}. Restore the file from Git.`,
    );
  }
  return bytes;
}

function isEngine(module: unknown): module is AkbEngine {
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

/**
 * Loads the AKB engine after checking its bytes, and runs exactly those bytes.
 *
 * @param backend - The `brain.backend` setting. Anything but `akb` is refused
 *   before the file is read.
 * @returns The engine module.
 * @throws Error when the pilot is off, or the file is absent or changed.
 *
 * @example
 * ```ts
 * const { Akb, sqlite } = await loadAkbEngine('akb');
 * const store = await Akb.open(sqlite(path));
 * ```
 */
export async function loadAkbEngine(backend: string | undefined): Promise<AkbEngine> {
  if (backend !== 'akb') {
    throw new Error(`The AKB memory pilot is off: brain.backend is ${backend ?? 'not set'}.`);
  }
  const source = checkedBytes();
  // A plain import would read the file a second time.
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url !== FILE.href) return nextLoad(url, context);
      return { format: 'module', source, shortCircuit: true };
    },
  });
  try {
    const engine: unknown = await import(FILE.href);
    if (!isEngine(engine)) throw new Error('The AKB engine lacks an export that the pilot calls.');
    return engine;
  } finally {
    hooks.deregister();
  }
}
