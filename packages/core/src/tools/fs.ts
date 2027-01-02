/**
 * Atomic filesystem tool primitives (E3 · T11405 · SG-PACKAGE-ARCH).
 *
 * The canonical `fs`-class implementations of the {@link
 * https://www.npmjs.com/package/@cleocode/contracts | @cleocode/contracts/tools/atomic}
 * contracts. Each primitive is a PURE async function of its typed input — no
 * session, loop, or global-state coupling — so it can be driven identically by
 * any transport (CLI/MCP/RPC/HTTP) and wrapped by the deny-first guardrail
 * chokepoint (T11407). This module is the forward-only consolidation TARGET for
 * the ~290 ad-hoc `node:fs` call sites across `core` (migrated under T11410);
 * it does NOT yet replace them.
 *
 * `writeFileAtomic` uses the repo's canonical tmp-then-rename doctrine (mkdir →
 * write `.tmp` → atomic `rename`), matching AGENTS.md "Runtime Data Safety" and
 * the sentient-state writer — a half-written file is never observable.
 *
 * @epic T11390
 * @task T11405
 * @saga T11387
 */

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import type {
  PathExistsInput,
  PathExistsResult,
  ReadFileInput,
  ReadFileResult,
  WriteFileInput,
  WriteFileResult,
} from '@cleocode/contracts/tools/atomic';

/**
 * Symlink-resolving canonicalization of a (possibly not-yet-existing) path.
 *
 * A purely LEXICAL path check (`resolve` + `relative`) is symlink-BLIND: a
 * symlink planted inside an allowed root can point anywhere on the host, so the
 * lexical path stays "inside" while the real target is outside. This is the
 * classic symlink/TOCTOU escape. {@link canonicalizePath} resolves the REAL
 * filesystem location so a containment check can be made against it:
 *
 * - If the path EXISTS, its own realpath is returned (every symlink component,
 *   including the final one, is followed to its real target).
 * - If the path does NOT exist (a fresh write target), the nearest existing
 *   ANCESTOR directory is realpath'd and the not-yet-existing tail segments are
 *   re-appended. This prevents a symlinked PARENT directory from redirecting a
 *   write outside the boundary while still allowing legitimate new files.
 *
 * The returned path is always absolute. Containment MUST be re-checked against
 * THIS value, not the lexical one.
 *
 * @param path - The path to canonicalize (absolute or relative to `process.cwd()`).
 * @returns The symlink-resolved absolute path.
 *
 * @example
 * ```ts
 * // root/innocent.txt -> /tmp/secret  ⇒  canonicalizePath('root/innocent.txt')
 * // returns '/tmp/secret', revealing the escape to the containment check.
 * const real = await canonicalizePath(join(root, 'innocent.txt'));
 * ```
 */
export async function canonicalizePath(path: string): Promise<string> {
  const abs = isAbsolute(path) ? resolvePath(path) : resolvePath(path);
  // Walk up to the nearest existing ancestor, realpath THAT, then re-attach the
  // non-existing tail. This catches a symlinked parent directory AND a symlinked
  // final component (when it exists, realpath(abs) follows it directly).
  const tail: string[] = [];
  let cursor = abs;
  for (;;) {
    try {
      const real = await realpath(cursor);
      return tail.length === 0 ? real : join(real, ...tail);
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) {
        // Reached the filesystem root with nothing existing — return the lexical
        // resolution (no symlink could have been involved on a missing chain).
        return abs;
      }
      tail.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Read a file as text.
 *
 * With `maxBytes`, opens without blocking on special files, requires a regular
 * descriptor, and rejects overflow using a bounded allocation even if the file grows.
 * @param input - {@link ReadFileInput} (absolute path, optional encoding and byte limit).
 * @returns the path and its text content.
 *
 * @example
 * ```ts
 * const { content } = await readFileText({ path: '/abs/config.json' });
 * ```
 */
export async function readFileText(input: ReadFileInput): Promise<ReadFileResult> {
  if (input.maxBytes !== undefined) {
    if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes < 0 || input.maxBytes > 268435456)
      // @sync-invariant none:input-shape A bounded file read requires a safe allocation limit.
      throw new Error('FILE_READ_LIMIT_INVALID');
    const file = await open(input.path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.size > input.maxBytes)
        // @sync-invariant none:local-only Reject special or oversized files before machine-local reads.
        throw new Error('FILE_READ_INVALID');
      const buffer = Buffer.alloc(input.maxBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      // @sync-invariant none:local-only Reject racing growth beyond the machine-local read limit.
      if (length > input.maxBytes) throw new Error('FILE_READ_TOO_LARGE');
      return {
        path: input.path,
        content: buffer.subarray(0, length).toString(input.encoding ?? 'utf8'),
      };
    } finally {
      await file.close();
    }
  }
  const content = await readFile(input.path, { encoding: input.encoding ?? 'utf8' });
  return { path: input.path, content };
}

/**
 * Read and parse a JSON file.
 *
 * @typeParam T - the expected parsed shape (caller-asserted; this primitive does
 *   not validate the schema — pair with a zod parse at the call site when the
 *   input is untrusted).
 * @param path - absolute path to the `.json` file.
 * @returns the parsed value.
 * @throws SyntaxError when the file is not valid JSON.
 */
export async function readJson<T>(path: string): Promise<T> {
  const { content } = await readFileText({ path });
  return JSON.parse(content) as T;
}

/**
 * Atomically write a file via tmp-then-rename.
 *
 * Writes to a sibling UNIQUE tmp file (`<name>.tmp.<pid>.<uuid>`) then
 * `rename`s it over the target, so a crash mid-write never leaves a partial
 * file at `path` — and two concurrent writers of the same target (even the
 * same content) cannot truncate each other through a fixed tmp name (T13657).
 * The tmp is removed best-effort when the write or rename fails. Creates
 * parent directories by default. Accepts UTF-8 text or raw bytes
 * (binary-safe, byte length reported in the result).
 *
 * @param input - {@link WriteFileInput} (absolute path + content + createDirs + mode).
 * @returns the path and the number of bytes written.
 */
export async function writeFileAtomic(input: WriteFileInput): Promise<WriteFileResult> {
  const dir = dirname(input.path);
  if (input.createDirs !== false) {
    await mkdir(dir, { recursive: true });
  }
  const bytesWritten =
    typeof input.content === 'string'
      ? Buffer.byteLength(input.content, 'utf8')
      : input.content.byteLength;
  const tmpPath = join(dir, `${basename(input.path)}.tmp.${process.pid}.${randomUUID()}`);
  try {
    // Created with the mode, less the umask; chmod then restores any bit the umask took.
    await writeFile(tmpPath, input.content, { mode: input.mode });
    if (input.mode !== undefined) await chmod(tmpPath, input.mode);
    await rename(tmpPath, input.path);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {
      /* tmp already gone — nothing to clean */
    });
    throw err;
  }
  return { path: input.path, bytesWritten };
}

/**
 * Test whether a path exists, and what kind of entry it is.
 *
 * @param input - {@link PathExistsInput} (absolute path).
 * @returns existence + (when present) `'file' | 'directory' | 'other'`.
 */
export async function pathExists(input: PathExistsInput): Promise<PathExistsResult> {
  try {
    const s = await stat(input.path);
    const kind = s.isFile() ? 'file' : s.isDirectory() ? 'directory' : 'other';
    return { exists: true, kind };
  } catch {
    return { exists: false };
  }
}
