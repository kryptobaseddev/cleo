/**
 * T14856: the CLI's V8 heap cap is chosen from the host's RAM, and a child
 * abort is reported as a typed error, never a bare SIGABRT / exit 134.
 *
 * @task T14856
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { HEAP_CAP_CEILING_MB, HEAP_CAP_FLOOR_MB, resolveHeapCapMb } from '../../../bin/heap-cap.js';

const GIB = 1024 ** 3;
const BIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../bin');

describe('resolveHeapCapMb (T14856)', () => {
  it.each([
    [64, 32, 4096],
    [32, 16, 4096],
    [16, 8, 4096],
    [8, 6, 2048],
    [4, 3, 1536],
    [2, 1.5, 1024],
  ])('total %d GiB, free %d GiB -> %d MB', (total, free, expected) => {
    const cap = resolveHeapCapMb({ totalBytes: total * GIB, freeBytes: free * GIB, env: {} });
    expect(cap).toMatchObject({ mb: expected, source: 'adaptive' });
  });

  it('never exceeds the ceiling and never drops below the old 1536 MB default on a normal host', () => {
    for (const total of [4, 6, 8, 12, 16, 24, 32, 64, 128, 512]) {
      for (const free of [0.1, 0.5, 1, 2, 4, 8, total]) {
        const { mb } = resolveHeapCapMb({
          totalBytes: total * GIB,
          freeBytes: free * GIB,
          env: {},
        });
        expect(mb).toBeLessThanOrEqual(HEAP_CAP_CEILING_MB);
        expect(mb).toBeGreaterThanOrEqual(HEAP_CAP_FLOOR_MB);
      }
    }
  });

  it('shrinks toward free RAM under pressure, but not below the floor', () => {
    expect(resolveHeapCapMb({ totalBytes: 64 * GIB, freeBytes: 2 * GIB, env: {} }).mb).toBe(2048);
    expect(resolveHeapCapMb({ totalBytes: 64 * GIB, freeBytes: 0.25 * GIB, env: {} }).mb).toBe(
      1536,
    );
  });

  it('honours CLEO_MAX_OLD_SPACE_MB as an optional override only', () => {
    const env = { CLEO_MAX_OLD_SPACE_MB: '6000' };
    expect(resolveHeapCapMb({ totalBytes: 8 * GIB, freeBytes: 4 * GIB, env })).toMatchObject({
      mb: 6000,
      source: 'env',
    });
    for (const bad of ['', 'abc', '0', '-5']) {
      expect(
        resolveHeapCapMb({
          totalBytes: 8 * GIB,
          freeBytes: 4 * GIB,
          env: { CLEO_MAX_OLD_SPACE_MB: bad },
        }).source,
      ).toBe('adaptive');
    }
  });

  it('falls back to the old default when RAM cannot be read', () => {
    expect(resolveHeapCapMb({ totalBytes: 0, freeBytes: 0, env: {} })).toMatchObject({
      mb: 1536,
      source: 'default',
    });
  });
});

describe('bin/cleo.js re-exec (T14856)', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** A copy of the shim whose "CLI" is the given script. */
  function shimWithCli(cliSource: string): string {
    dir = mkdtempSync(join(tmpdir(), 'cleo-t14856-shim-'));
    mkdirSync(join(dir, 'bin'));
    mkdirSync(join(dir, 'dist', 'cli'), { recursive: true });
    copyFileSync(join(BIN_DIR, 'cleo.js'), join(dir, 'bin', 'cleo.js'));
    copyFileSync(join(BIN_DIR, 'heap-cap.js'), join(dir, 'bin', 'heap-cap.js'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(join(dir, 'dist', 'cli', 'index.js'), cliSource);
    return join(dir, 'bin', 'cleo.js');
  }

  function runShim(shim: string) {
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.CLEO_MAX_OLD_SPACE_MB;
    return spawnSync(process.execPath, [shim, 'version'], {
      env,
      encoding: 'utf8',
      timeout: 30_000,
    });
  }

  it('re-execs the CLI with the adaptive cap', () => {
    const shim = shimWithCli('process.stdout.write(JSON.stringify(process.execArgv));\n');
    const run = runShim(shim);
    expect(run.status).toBe(0);
    const flag = (JSON.parse(run.stdout) as string[]).find((a) =>
      a.startsWith('--max-old-space-size='),
    );
    const mb = Number(flag?.split('=')[1]);
    expect(mb).toBeGreaterThanOrEqual(256);
    expect(mb).toBeLessThanOrEqual(HEAP_CAP_CEILING_MB);
  });

  it('reports a child abort as E_CLI_ABORTED with exit 1, not SIGABRT / 134', () => {
    const shim = shimWithCli("process.kill(process.pid, 'SIGABRT');\n");
    const run = runShim(shim);
    expect(run.signal).toBeNull();
    expect(run.status).toBe(1);
    const envelope = JSON.parse(run.stdout.trim().split('\n').pop() as string);
    expect(envelope).toMatchObject({
      success: false,
      error: { code: 1, codeName: 'E_CLI_ABORTED' },
    });
    expect(envelope.error.fix).toContain('cleo doctor');
    // An unchanged retry aborts the same way: say so, so agents run the fix instead.
    expect(envelope.error.retryable).toBe(false);
  });
});
