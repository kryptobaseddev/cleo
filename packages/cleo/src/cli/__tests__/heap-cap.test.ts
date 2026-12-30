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
import {
  HEAP_CAP_CEILING_MB,
  HEAP_CAP_FLOOR_MB,
  readAvailableBytes,
  resolveHeapCapMb,
} from '../../../bin/heap-cap.js';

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
    const cap = resolveHeapCapMb({
      limitBytes: 0,
      limitUsedBytes: -1,
      totalBytes: total * GIB,
      freeBytes: free * GIB,
      env: {},
    });
    expect(cap).toMatchObject({ mb: expected, source: 'adaptive' });
  });

  it('never exceeds the ceiling and never drops below the old 1536 MB default on a normal host', () => {
    for (const total of [4, 6, 8, 12, 16, 24, 32, 64, 128, 512]) {
      for (const free of [0.1, 0.5, 1, 2, 4, 8, total]) {
        const { mb } = resolveHeapCapMb({
          limitBytes: 0,
          limitUsedBytes: -1,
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
    expect(
      resolveHeapCapMb({
        limitBytes: 0,
        limitUsedBytes: -1,
        totalBytes: 64 * GIB,
        freeBytes: 2 * GIB,
        env: {},
      }).mb,
    ).toBe(2048);
    expect(
      resolveHeapCapMb({
        limitBytes: 0,
        limitUsedBytes: -1,
        totalBytes: 64 * GIB,
        freeBytes: 0.25 * GIB,
        env: {},
      }).mb,
    ).toBe(1536);
  });

  it('honours CLEO_MAX_OLD_SPACE_MB as an optional override only', () => {
    const env = { CLEO_MAX_OLD_SPACE_MB: '6000' };
    expect(
      resolveHeapCapMb({
        limitBytes: 0,
        limitUsedBytes: -1,
        totalBytes: 8 * GIB,
        freeBytes: 4 * GIB,
        env,
      }),
    ).toMatchObject({
      mb: 6000,
      source: 'env',
    });
    for (const bad of ['', 'abc', '0', '-5']) {
      expect(
        resolveHeapCapMb({
          limitBytes: 0,
          limitUsedBytes: -1,
          totalBytes: 8 * GIB,
          freeBytes: 4 * GIB,
          env: { CLEO_MAX_OLD_SPACE_MB: bad },
        }).source,
      ).toBe('adaptive');
    }
  });

  it('sizes the cap from a container memory limit, not the host RAM (T14856)', () => {
    // 64 GiB host, 2 GiB cgroup limit, 1.5 GiB of it used: floor is half the limit.
    const cap = resolveHeapCapMb({
      totalBytes: 64 * GIB,
      freeBytes: 32 * GIB,
      limitBytes: 2 * GIB,
      limitUsedBytes: 1.5 * GIB,
      env: {},
    });
    expect(cap.totalMb).toBe(2048);
    expect(cap.mb).toBe(1024);
    // A limit at or above host RAM changes nothing.
    expect(
      resolveHeapCapMb({
        totalBytes: 8 * GIB,
        freeBytes: 6 * GIB,
        limitBytes: 16 * GIB,
        limitUsedBytes: -1,
        env: {},
      }).mb,
    ).toBe(2048);
  });

  it('counts reclaimable memory as available, so macOS freemem dips do not shrink the cap (T14856)', () => {
    // Injected readings: two live samples taken moments apart differ, so a
    // comparison against a second live read was flaky (T15182).
    const MIB = 1024 ** 2;
    // macOS: freemem reads ~80 MB while 40 GB is reclaimable.
    expect(
      readAvailableBytes(
        () => 80 * MIB,
        () => 40 * GIB,
      ),
    ).toBe(40 * GIB);
    // availableMemory may read lower than freemem; the larger wins.
    expect(
      readAvailableBytes(
        () => 6 * GIB,
        () => 2 * GIB,
      ),
    ).toBe(6 * GIB);
    // Node without process.availableMemory: freemem alone.
    expect(readAvailableBytes(() => 3 * GIB, null)).toBe(3 * GIB);
    // A reader that throws counts as no reading.
    expect(
      readAvailableBytes(
        () => 3 * GIB,
        () => {
          throw new Error('unsupported');
        },
      ),
    ).toBe(3 * GIB);
    // The live default still reads something positive on a real host.
    expect(readAvailableBytes()).toBeGreaterThan(0);
  });

  it('uses the container limit when the host RAM cannot be read, and the default only with no limit either (T14856)', () => {
    // No host reading but a 4 GiB cgroup limit: the limit sizes the cap.
    expect(
      resolveHeapCapMb({
        totalBytes: 0,
        freeBytes: 0,
        limitBytes: 4 * GIB,
        limitUsedBytes: 1 * GIB,
        env: {},
      }),
    ).toMatchObject({ source: 'adaptive', totalMb: 4096 });
  });

  it('falls back to the old default when RAM cannot be read', () => {
    // The cgroup reading is injected as "no limit": a CI container's real limit must not leak in.
    expect(
      resolveHeapCapMb({ limitBytes: 0, limitUsedBytes: -1, totalBytes: 0, freeBytes: 0, env: {} }),
    ).toMatchObject({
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
    for (const f of ['cleo.js', 'heap-cap.js', 'warm-commands.js']) {
      copyFileSync(join(BIN_DIR, f), join(dir, 'bin', f));
    }
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(join(dir, 'dist', 'cli', 'index.js'), cliSource);
    return join(dir, 'bin', 'cleo.js');
  }

  function runShim(shim: string, ...flags: string[]) {
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.CLEO_MAX_OLD_SPACE_MB;
    return spawnSync(process.execPath, [shim, 'version', ...flags], {
      env,
      encoding: 'utf8',
      timeout: 30_000,
    });
  }

  it.each([
    ['hook', 'stop'],
    ['add', 'task'],
    ['show', '--help'],
  ])('skips the warm client for %s %s', (verb, arg) => {
    const shim = shimWithCli('');
    writeFileSync(join(dirname(shim), 'warm-client.js'), 'process.exit(99);');
    const run = spawnSync(process.execPath, [shim, verb, arg], {
      env: { ...process.env, CLEO_WARM: '1' },
      timeout: 30_000,
    });
    expect(run.status).toBe(0);
  });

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

  it.each([
    ['with an operator cap in NODE_OPTIONS', { NODE_OPTIONS: '--max-old-space-size=2048' }],
    ['with no cap anywhere', {}],
  ])('a --version probe spawns no child process, %s (packed-install smoke guard)', (_label, extra) => {
    // The packed smoke runs `cleo --version` under a guard that throws on any child_process
    // spawn; the cap-aware child path must not apply to a probe that reads no store.
    const shim = shimWithCli("process.stdout.write('1.2.3\\n');\n");
    const guard = join(dir as string, 'guard.mjs');
    writeFileSync(
      guard,
      "import child from 'node:child_process';\n" +
        "import { syncBuiltinESMExports } from 'node:module';\n" +
        "const denied = () => { throw new Error('spawn denied'); };\n" +
        "for (const k of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) child[k] = denied;\n" +
        'syncBuiltinESMExports();\n',
    );
    const env = { ...process.env, ...extra } as Record<string, string | undefined>;
    if (!('NODE_OPTIONS' in extra)) delete env.NODE_OPTIONS;
    delete env.CLEO_MAX_OLD_SPACE_MB;
    const run = spawnSync(process.execPath, ['--import', guard, shim, '--version'], {
      env,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(run.stderr).not.toContain('spawn denied');
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe('1.2.3');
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
  it.each([
    ['--field', '/data/version'],
    ['--field=/data/version'],
    ['--output', 'id'],
    ['--output=silent'],
  ])('leaves stdout empty on an abort when a scalar form was asked for: %s %s (T16627)', (...form) => {
    const run = runShim(shimWithCli("process.kill(process.pid, 'SIGABRT');\n"), ...form);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('"codeName":"E_CLI_ABORTED"');
  });

  it('reports an abort under an operator NODE_OPTIONS heap cap as E_CLI_ABORTED, exit 1 (T14856)', () => {
    const shim = shimWithCli(
      "process.stdout.write(JSON.stringify(process.execArgv) + '\\n');\nprocess.kill(process.pid, 'SIGABRT');\n",
    );
    const env = { ...process.env, NODE_OPTIONS: '--max-old-space-size=2048' };
    delete env.CLEO_MAX_OLD_SPACE_MB;
    const run = spawnSync(process.execPath, [shim, 'version'], {
      env,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(run.signal).toBeNull();
    expect(run.status).toBe(1);
    const lines = run.stdout.trim().split('\n');
    // The operator's own cap is kept, never replaced by the adaptive one.
    // NODE_OPTIONS flags do not show in execArgv; none of our own cap flags may be added.
    expect(
      (JSON.parse(lines[0]) as string[]).filter((a) => a.startsWith('--max-old-space-size=')),
    ).toEqual([]);
    const envelope = JSON.parse(lines[lines.length - 1]);
    expect(envelope).toMatchObject({ success: false, error: { codeName: 'E_CLI_ABORTED' } });
    expect(envelope.error.message).toContain('2048 MB');
  });

  it('still runs a normal command under an operator NODE_OPTIONS heap cap (T14856)', () => {
    const shim = shimWithCli("process.stdout.write('ok\\n');\n");
    const env = { ...process.env, NODE_OPTIONS: '--max-old-space-size=2048' };
    const run = spawnSync(process.execPath, [shim, 'version'], {
      env,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe('ok');
  });
});
