/**
 * Content hashes already verified for unchanged files (T15476).
 *
 * A coverage assessment compares every indexed file's content with its recorded
 * hash. Reading them all cost 878 MB of I/O per `cleo briefing` on one project.
 * A file whose device, inode, size, mtime and ctime are what they were when it
 * was hashed has not been written since: a restored mtime still moves ctime.
 *
 * The record is a performance hint for advisory coverage only. A missing,
 * damaged or outdated entry costs one read.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified
 * against AGENTS.md.
 * @task T15476
 */
import { createHash } from 'node:crypto';
import { readFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { getCleoHome } from '../paths.js';

/** A write in the same clock tick as the read could leave ctime unchanged. */
const SETTLED_MS = 2000;

const recordSchema = z.object({
  version: z.literal(1),
  files: z.record(z.string(), z.tuple([z.string(), z.string()])),
});

type Entry = [stamp: string, sha256: string];

/** Verified hashes for one source root. */
export interface VerifiedContent {
  /** The file's content hash, when it is unchanged since it was hashed. */
  lookup(path: string, stat: Stats): string | undefined;
  /** Remember a hash computed from a read that began at `readAt`, after `stat`. */
  record(path: string, stat: Stats, sha256: string, readAt: number): void;
  /** Persist new hashes; `complete` drops files this assessment did not visit. */
  save(complete: boolean): Promise<void>;
}

function stampOf(stat: Stats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

/**
 * Open the verified hashes of a source root.
 *
 * @param sourceRoot - Canonical root the paths are relative to.
 * @returns The hashes; empty when no usable record exists.
 */
export function openVerifiedContent(sourceRoot: string): VerifiedContent {
  const file = join(
    getCleoHome(),
    'verified-content',
    `${createHash('sha256').update(sourceRoot).digest('hex')}.json`,
  );
  let known = new Map<string, Entry>();
  try {
    known = new Map(
      Object.entries(recordSchema.parse(JSON.parse(readFileSync(file, 'utf8'))).files),
    );
  } catch {
    // No usable record: every file is read once.
  }
  const visited = new Map<string, Entry>();
  let dirty = false;
  return {
    lookup(path, stat) {
      const entry = known.get(path);
      if (!entry || entry[0] !== stampOf(stat)) return undefined;
      visited.set(path, entry);
      return entry[1];
    },
    record(path, stat, sha256, readAt) {
      if (stat.ctimeMs > readAt - SETTLED_MS) return;
      visited.set(path, [stampOf(stat), sha256]);
      dirty = true;
    },
    async save(complete) {
      if (!dirty) return;
      const files = Object.fromEntries(complete ? visited : [...known, ...visited]);
      try {
        // Loaded on use: most readers of this module never write.
        const { atomicWrite } = await import('../store/atomic.js');
        await atomicWrite(file, JSON.stringify({ version: 1, files }), { mode: 0o600 });
      } catch {
        // The next assessment reads the files again.
      }
    },
  };
}
