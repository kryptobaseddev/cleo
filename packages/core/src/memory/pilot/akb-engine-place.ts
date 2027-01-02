/**
 * Where the vendored AKB engine lies. A module of its own, so that the config
 * reader can ask whether it is there without loading the code that runs it.
 *
 * @task T16792
 * @module memory/pilot/akb-engine-place
 */

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The same place from `src` and from `dist`. */
export const AKB_ENGINE_FILE = fileURLToPath(
  new URL('../../../vendor/akb/engine-file.mjs', import.meta.url),
);

/**
 * Whether the engine file is there. It is in a source checkout and not in the
 * published package. The file is not read.
 *
 * @returns `true` when `loadAkbEngine` has a file to check and run.
 * @task T16792
 */
export function hasAkbEngine(): boolean {
  return existsSync(AKB_ENGINE_FILE);
}
