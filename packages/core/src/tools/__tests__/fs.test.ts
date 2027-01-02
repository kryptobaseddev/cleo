/**
 * Tests for the atomic fs tool primitives (E3 · T11405).
 *
 * @epic T11390
 * @task T11405
 * @saga T11387
 */

import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicalizePath, pathExists, readFileText, readJson, writeFileAtomic } from '../fs.js';

let dir: string;
/** The mode each file had right after `writeFile` created it. */
const created = vi.hoisted((): number[] => []);
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  const writeFile: typeof actual.writeFile = async (file, ...rest) => {
    await actual.writeFile(file, ...rest);
    if (typeof file === 'string') created.push((await actual.stat(file)).mode & 0o777);
  };
  return { ...actual, writeFile };
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-fs-tool-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('writeFileAtomic + readFileText round-trip', () => {
  it('writes then reads identical content', async () => {
    const path = join(dir, 'a.txt');
    const w = await writeFileAtomic({ path, content: 'hello world' });
    expect(w.path).toBe(path);
    expect(w.bytesWritten).toBe(11);
    const r = await readFileText({ path });
    expect(r.content).toBe('hello world');
    expect(r.path).toBe(path);
  });

  it('creates missing parent directories by default', async () => {
    const path = join(dir, 'nested', 'deep', 'b.txt');
    await writeFileAtomic({ path, content: 'x' });
    expect(readFileSync(path, 'utf8')).toBe('x');
  });

  it('leaves no .tmp sibling after a successful write (atomicity)', async () => {
    const path = join(dir, 'c.txt');
    await writeFileAtomic({ path, content: 'data' });
    const { exists } = await pathExists({ path });
    expect(exists).toBe(true);
    // The temp file is renamed away; only the final file remains.
    const tmp = await pathExists({ path: join(dir, `.${process.pid}-4.tmp`) });
    expect(tmp.exists).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('writeFileAtomic mode', () => {
  it.each([0o600, 0o640, 0o666])('writes %o, with a temp file never more open', async (mode) => {
    const path = join(dir, 'm.txt');
    created.length = 0;
    await writeFileAtomic({ path, content: 'x', mode });
    expect(statSync(path).mode & 0o777).toBe(mode);
    expect(created).toHaveLength(1);
    expect((created[0] ?? 0o777) & ~mode).toBe(0);
  });

  it('keeps the umask default without a mode', async () => {
    const plain = join(dir, 'plain.txt');
    writeFileSync(plain, 'x');
    const path = join(dir, 'd.txt');
    await writeFileAtomic({ path, content: 'x' });
    expect(statSync(path).mode).toBe(statSync(plain).mode);
  });
});

describe('bounded regular-file reads', () => {
  it('accepts the exact byte boundary and preserves encoding', async () => {
    const path = join(dir, 'bounded.txt');
    writeFileSync(path, 'é');
    expect((await readFileText({ path, maxBytes: 2 })).content).toBe('é');
    await expect(readFileText({ path, maxBytes: 1 })).rejects.toThrow('FILE_READ_INVALID');
  });

  it('rejects directories and invalid allocation limits', async () => {
    await expect(readFileText({ path: dir, maxBytes: 64 })).rejects.toThrow('FILE_READ_INVALID');
    await expect(readFileText({ path: dir, maxBytes: -1 })).rejects.toThrow(
      'FILE_READ_LIMIT_INVALID',
    );
    await expect(readFileText({ path: dir, maxBytes: Number.MAX_SAFE_INTEGER })).rejects.toThrow(
      'FILE_READ_LIMIT_INVALID',
    );
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a FIFO without waiting for a writer',
    async () => {
      const path = join(dir, 'input.fifo');
      execFileSync('mkfifo', [path]);
      await expect(readFileText({ path, maxBytes: 64 })).rejects.toThrow('FILE_READ_INVALID');
    },
  );
});

describe('readJson', () => {
  it('parses a written JSON file into the asserted type', async () => {
    const path = join(dir, 'd.json');
    await writeFileAtomic({ path, content: JSON.stringify({ n: 42, s: 'ok' }) });
    const parsed = await readJson<{ n: number; s: string }>(path);
    expect(parsed.n).toBe(42);
    expect(parsed.s).toBe('ok');
  });

  it('throws on invalid JSON', async () => {
    const path = join(dir, 'bad.json');
    await writeFileAtomic({ path, content: '{ not json' });
    await expect(readJson(path)).rejects.toThrow();
  });
});

describe('canonicalizePath (symlink-resolving)', () => {
  it('resolves a file symlink to its REAL target', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'cleo-fs-outside-'));
    try {
      const realTarget = join(outside, 'secret.txt');
      await writeFileAtomic({ path: realTarget, content: 's' });
      const link = join(dir, 'link.txt');
      symlinkSync(realTarget, link);
      // realpathSync(outside) normalizes /var → /private/var on macOS etc.
      expect(await canonicalizePath(link)).toBe(realpathSync(realTarget));
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('resolves a symlinked PARENT for a not-yet-existing child', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'cleo-fs-outside-'));
    try {
      const linkedDir = join(dir, 'sub');
      symlinkSync(outside, linkedDir);
      // sub/new.txt does not exist yet; canonicalize must reveal it lands OUTSIDE.
      const resolved = await canonicalizePath(join(linkedDir, 'new.txt'));
      expect(resolved).toBe(join(realpathSync(outside), 'new.txt'));
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('returns the real path of a plain existing dir unchanged (no symlink)', async () => {
    mkdirSync(join(dir, 'plain'));
    expect(await canonicalizePath(join(dir, 'plain'))).toBe(realpathSync(join(dir, 'plain')));
  });
});

describe('pathExists', () => {
  it('reports a file', async () => {
    const path = join(dir, 'f.txt');
    await writeFileAtomic({ path, content: '1' });
    expect(await pathExists({ path })).toEqual({ exists: true, kind: 'file' });
  });

  it('reports a directory', async () => {
    expect(await pathExists({ path: dir })).toEqual({ exists: true, kind: 'directory' });
  });

  it('reports a missing path', async () => {
    expect(await pathExists({ path: join(dir, 'nope') })).toEqual({ exists: false });
  });
});
