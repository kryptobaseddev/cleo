/**
 * Which files of a goal folder may replace the stored ones (T16589).
 *
 * The rule: a shorter, emptied or unreadable file never replaces a better stored
 * one. The store keeps what it has, and beside it the version on disk when that
 * holds something the stored one does not. Files the runtime calls damaged are only
 * ever put beside the stored ones.
 *
 * @module @cleocode/core/goal/copy-merge
 * @task T16589
 */

import type { GoalFileCopy } from '@cleocode/contracts';

/** One file of an export: what the store lists, and the bytes. */
export interface ReadFile {
  /** The file as the store lists it. */
  readonly listed: GoalFileCopy;
  /** Its bytes, also when it is too large to store. */
  readonly bytes: Buffer;
}

/** What {@link mergeFiles} decided. */
export interface MergedFiles {
  /** Every file the copy holds from now on, in path order. */
  readonly files: readonly GoalFileCopy[];
  /** The files whose bytes must be written. */
  readonly writes: readonly ReadFile[];
  /** Paths where the store keeps its own version and not the one on disk. */
  readonly kept: readonly string[];
}

/** The engine only appends to these. */
const GROWS: ReadonlySet<string> = new Set(['decisions.jsonl', 'ledger.jsonl']);
/** The engine writes a locked contract once. */
const LOCKED = /^evidence\/[^/]+\/contract(-[^/]+)?\.yaml$/;

type Relation = 'same' | 'replaces' | 'contained' | 'differs';

/** How a file on disk relates to one stored version of it. */
function relation(
  { listed, bytes }: ReadFile,
  held: GoalFileCopy,
  heldBytes: () => Buffer,
  readable: boolean,
  sha256: (bytes: Uint8Array) => string,
): Relation {
  const path = held.variantOf ?? held.path;
  if (listed.sha256 === held.sha256 && listed.symlink === held.symlink) return 'same';
  if (path === 'run.json') return 'replaces';
  // Of a contract that cannot be read, only the last version is worth keeping.
  if (path === 'goal.yaml') return readable || held.variantOf ? 'replaces' : 'differs';
  if (listed.omitted) return held.omitted ? 'replaces' : 'contained';
  if (held.omitted || held.symlink !== undefined) return 'replaces';
  const grown = bytes.length >= held.bytes && sha256(bytes.subarray(0, held.bytes)) === held.sha256;
  if (grown && !LOCKED.test(path)) return 'replaces';
  if (bytes.length < held.bytes && heldBytes().subarray(0, bytes.length).equals(bytes))
    return 'contained';
  return GROWS.has(path) || LOCKED.test(path) ? 'differs' : 'replaces';
}

/**
 * Decide, file by file, between a goal folder and its stored copy.
 *
 * @param before - The files the store holds.
 * @param now - The files on disk.
 * @param options - `readable`: the contract in goal.yaml can be read;
 *   `damaged`: the runtime calls the goal on disk damaged;
 *   `bodyOf`: the stored bytes of a listed path; `sha256`: the hash.
 * @returns The new list, the bytes to write and what the store kept.
 */
export function mergeFiles(
  before: readonly GoalFileCopy[],
  now: ReadonlyMap<string, ReadFile>,
  options: {
    readonly readable: boolean;
    readonly damaged: boolean;
    readonly bodyOf: (path: string) => Buffer;
    readonly sha256: (bytes: Uint8Array) => string;
  },
): MergedFiles {
  const { readable, damaged, bodyOf, sha256 } = options;
  const files = new Map(before.map((file) => [file.path, file]));
  const writes: ReadFile[] = [];
  const kept: string[] = [];
  const write = (file: ReadFile): void => {
    files.set(file.listed.path, file.listed);
    writes.push(file);
  };
  for (const [path, file] of now) {
    const main = before.filter((held) => held.path === path);
    const beside = before.filter((held) => held.variantOf === path);
    const same = main.some(
      (held) => held.sha256 === file.listed.sha256 && held.symlink === file.listed.symlink,
    );
    let settled = same || (!damaged && main.length === 0);
    if (settled && !same) write(file);
    for (const held of settled ? [] : damaged ? beside : [...main, ...beside]) {
      const how = relation(file, held, () => bodyOf(held.path), readable, sha256);
      if (how === 'differs') continue;
      if (how === 'contained' || held.variantOf) kept.push(path);
      if (how === 'replaces') {
        const variant = held.variantOf && { variantOf: held.variantOf };
        write({ bytes: file.bytes, listed: { ...file.listed, path: held.path, ...variant } });
      }
      settled = true;
      break;
    }
    if (!settled) {
      const variant = `${path}~${file.listed.sha256.slice(0, 12)}`;
      write({ bytes: file.bytes, listed: { ...file.listed, path: variant, variantOf: path } });
      kept.push(path);
    }
  }
  const sorted = [...files.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  return { files: sorted, writes, kept };
}
