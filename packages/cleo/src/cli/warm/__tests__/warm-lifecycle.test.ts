/**
 * Warm daemon lifecycle (T15091): autostart by the client on a miss (one start
 * at a time, the call itself falls back), restart after a crash, idle and
 * memory-cap exit, a second start refused while one runs, and
 * `cleo daemon warm` status and stop.
 *
 * A small fake daemon stands in for `bin/warm-daemon.js` (which needs the
 * built CLI): it listens where the real one does, records its state and
 * releases the start lock with the nonce it was handed, as `daemon.ts` does.
 *
 * @task T15091
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  autostartWarmDaemon,
  WARM_DAEMON_HEAP_MB as CLIENT_HEAP_MB,
  WARM_LOCK_STALE_MS as CLIENT_LOCK_STALE_MS,
  tryWarmCli,
} from '../../../../bin/warm-client.js';
import { warmGuard } from '../../../../bin/warm-lock.js';
import {
  acquireStartLock,
  pidAlive,
  readWarmState,
  socketIsLive,
  spawnWarmDaemon,
  stopWarmDaemon,
  WARM_DAEMON_HEAP_MB,
  WARM_LOCK_STALE_MS,
  WARM_START_NONCE_ENV,
  type WarmRunPaths,
  warmDaemonStatus,
  warmRunPaths,
} from '../lifecycle.js';
import { startWarmServer, type WarmServerHandle } from '../server.js';
import { planWarmDaemonLimits, superviseWarmDaemon } from '../supervisor.js';

/** Build a fake daemon listening on the resolved warm socket path (T15741). */
function buildFakeDaemon(paths: Pick<WarmRunPaths, 'socket' | 'state' | 'lock'>): string {
  return `
import { createServer } from 'node:net';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const nonce = process.env.${WARM_START_NONCE_ENV};
const socket = ${JSON.stringify(paths.socket)};
const stateFile = ${JSON.stringify(paths.state)};
const lockFile = ${JSON.stringify(paths.lock)};
mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
rmSync(socket, { force: true });
const server = createServer((s) => s.end());
server.listen(socket, () => {
  writeFileSync(stateFile, JSON.stringify({ pid: process.pid, version: 'fake',
    startedAt: new Date().toISOString(), served: 0, rssMb: 1, lastRequestAt: null }));
  try {
    if (JSON.parse(readFileSync(lockFile, 'utf8')).nonce === nonce)
      rmSync(lockFile);
  } catch {}
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
setTimeout(() => process.exit(0), 20000);
`;
}

/** Poll until the check holds (or about 5 s pass). */
async function until(check: () => boolean | Promise<boolean>): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

describe('warm daemon lifecycle (T15091)', () => {
  let home: string;
  let paths: WarmRunPaths;
  let entry: string;
  let handle: WarmServerHandle | null;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'cwl-')));
    paths = warmRunPaths(home);
    entry = join(home, 'fake-daemon.mjs');
    writeFileSync(entry, buildFakeDaemon(paths));
    handle = null;
  });

  afterEach(async () => {
    await handle?.close();
    const pid = readWarmState(paths.state)?.pid;
    if (pid && pidAlive(pid)) process.kill(pid, 'SIGKILL');
    rmSync(home, { recursive: true, force: true });
    if (process.platform !== 'win32') {
      rmSync(dirname(paths.socket), { recursive: true, force: true });
    }
  });

  /** An in-process warm server on the user's socket. */
  function serve(limits: { idleMs?: number; maxRssMb?: number } = {}, closed: string[] = []) {
    return startWarmServer({
      socketPath: paths.socket,
      tokenPath: paths.token,
      version: '1.0.0',
      entryPath: '/pkg/dist/cli/index.js',
      run: async () => {
        process.stdout.write('ok\n');
      },
      onClose: (reason) => closed.push(reason),
      ...limits,
    });
  }

  it('keeps the client copies of the lifecycle constants in step', () => {
    expect(CLIENT_LOCK_STALE_MS).toBe(WARM_LOCK_STALE_MS);
    expect(CLIENT_HEAP_MB).toBe(WARM_DAEMON_HEAP_MB);
  });

  it.each([
    { CI: '1' },
    { VITEST: 'true' },
    { NODE_ENV: 'test' },
    { NODE_TEST_CONTEXT: 'child-v8' },
    { JEST_WORKER_ID: '1' },
    { CLEO_WARM: '0' },
    { CLEO_WARM_AUTOSTART: '0' },
  ])('does not autostart under %o', async (env) => {
    expect(await autostartWarmDaemon(home, { env, entry })).toBe(false);
    expect(existsSync(paths.lock)).toBe(false);
  });

  it.each([
    '--version',
    '--help',
  ])('never starts a daemon for %s, even with a stale token', async (verb) => {
    const opts = { cleoHome: home, version: '1.0.0', env: { CLEO_WARM: '1' }, daemonEntry: entry };
    expect(await tryWarmCli([verb], opts)).toBeNull();
    expect(existsSync(paths.lock)).toBe(false);
    mkdirSync(paths.runDir);
    writeFileSync(paths.token, 'old');
    expect(await tryWarmCli([verb], opts)).toBeNull();
    expect(existsSync(paths.lock)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'treats an inaccessible socket as unavailable for status and stop only',
    async () => {
      mkdirSync(paths.runDir);
      const denied = join(paths.runDir, 'denied');
      mkdirSync(denied, { mode: 0 });
      const inaccessible = { ...paths, socket: join(denied, 'warm.sock') };
      writeFileSync(paths.state, JSON.stringify({ pid: 4194305 }));
      try {
        await expect(socketIsLive(inaccessible.socket)).rejects.toMatchObject({ code: 'EACCES' });
        expect((await warmDaemonStatus(inaccessible)).running).toBe(false);
        expect((await stopWarmDaemon(inaccessible)).stopped).toBe(false);
      } finally {
        chmodSync(denied, 0o700);
      }
    },
  );

  it('backs off after a boot crash and retries when the window expires', async () => {
    const env = { CI: '1', CLEO_WARM: '1' };
    writeFileSync(entry, 'process.exit(1)');
    expect(await autostartWarmDaemon(home, { env, entry })).toBe(true);
    const { pid } = JSON.parse(readFileSync(paths.lock, 'utf8'));
    expect(await until(() => !pidAlive(pid))).toBe(true);
    expect(await tryWarmCli(['current'], { cleoHome: home, env, daemonEntry: entry })).toBeNull();
    expect(JSON.parse(readFileSync(paths.lock, 'utf8')).pid).toBe(pid);
    utimesSync(paths.lock, 0, 0);
    writeFileSync(entry, buildFakeDaemon(paths));
    expect(await autostartWarmDaemon(home, { env, entry })).toBe(true);
    expect(await until(() => socketIsLive(paths.socket))).toBe(true);
  });

  it('keeps the winning socket and token when two servers race a stale socket', async () => {
    const first = await spawnWarmDaemon({ paths, entry, waitMs: 5000 });
    if (!first.started) throw new Error('fake daemon did not start');
    process.kill(first.pid, 'SIGKILL');
    expect(await until(() => !pidAlive(first.pid))).toBe(true);
    expect(existsSync(paths.socket)).toBe(true);
    const results = await Promise.allSettled([serve(), serve()]);
    const winners = results.filter((r) => r.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    handle = winners[0].value;
    expect(
      await tryWarmCli(['current'], {
        cleoHome: home,
        version: '1.0.0',
        env: {},
        stdout: { write: () => true },
      }),
    ).toBe(0);
  });

  it('excludes both spawners during stale replacement and recovers a dead guard', async () => {
    mkdirSync(paths.runDir);
    writeFileSync(paths.lock, 'stale');
    utimesSync(paths.lock, 0, 0);
    mkdirSync(paths.lock + '.guard');
    writeFileSync(join(paths.lock + '.guard', '4194305-dead'), '');
    const release = warmGuard(paths.lock);
    if (!release) throw new Error('dead guard prevented takeover');
    try {
      expect(acquireStartLock(paths.lock, 'manual')).toBe(false);
      expect(await autostartWarmDaemon(home, { env: {}, entry })).toBe(false);
      expect(readFileSync(paths.lock, 'utf8')).toBe('stale');
    } finally {
      release();
    }
    expect(acquireStartLock(paths.lock, 'winner')).toBe(true);
  });

  it('autostarts one daemon on a miss while the call itself falls back', async () => {
    const env = { PATH: process.env['PATH'] ?? '' };
    mkdirSync(paths.runDir);
    writeFileSync(paths.lock, 'stale');
    utimesSync(paths.lock, 0, 0);
    const [first, second] = await Promise.all([
      autostartWarmDaemon(home, { env, entry }),
      autostartWarmDaemon(home, { env, entry }),
    ]);
    // At most one start per user at a time.
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(await until(() => socketIsLive(paths.socket))).toBe(true);
    // The daemon released the start lock once it listened.
    expect(await until(() => !existsSync(paths.lock))).toBe(true);
    // A contender that missed before the winner listened can reach the guard after unlock.
    expect(await autostartWarmDaemon(home, { env, entry })).toBe(false);
    expect(existsSync(paths.lock)).toBe(false);

    const status = await warmDaemonStatus(paths);
    expect(status).toMatchObject({ running: true, starting: false, version: 'fake', served: 0 });
    expect(status.pid).toBeGreaterThan(0);
    expect(status.rssMb).toBeGreaterThan(0);

    expect(await stopWarmDaemon(paths)).toEqual({
      stopped: true,
      pid: status.pid,
      reason: 'terminated',
    });
    expect((await warmDaemonStatus(paths)).running).toBe(false);
    expect(await stopWarmDaemon(paths)).toEqual({
      stopped: false,
      pid: null,
      reason: 'not running',
    });
  });

  it('falls back and starts a fresh daemon when the last one crashed', async () => {
    const first = await spawnWarmDaemon({ paths, entry, waitMs: 5000 });
    if (!first.started) throw new Error('fake daemon did not start');
    // A crash before unlock exercises boot backoff, not restart after a successful start.
    expect(await until(() => !existsSync(paths.lock))).toBe(true);
    writeFileSync(paths.token, 'old-token');
    // A crash leaves its token and a socket file that nothing listens on.
    process.kill(first.pid, 'SIGKILL');
    expect(await until(() => !pidAlive(first.pid))).toBe(true);
    expect(existsSync(paths.socket)).toBe(true);
    expect(await socketIsLive(paths.socket)).toBe(false);

    const code = await tryWarmCli(['show', 'T1'], {
      cleoHome: home,
      version: '1.0.0',
      env: { PATH: process.env['PATH'] ?? '' },
      daemonEntry: entry,
      firstFrameMs: 2000,
    });
    expect(code).toBeNull();
    expect(await until(() => socketIsLive(paths.socket))).toBe(true);
    expect(await until(() => (readWarmState(paths.state)?.pid ?? first.pid) !== first.pid)).toBe(
      true,
    );
  });

  it('stops a daemon over its ceiling under T15059 supervision; the next call falls back and restarts it', async () => {
    const limits = planWarmDaemonLimits({});
    expect(limits.heapMb).toBeLessThanOrEqual(1536);
    expect(limits.idleMs).toBe(limits.ttlMs);
    mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
    let over = false;
    const supervised = superviseWarmDaemon({
      daemonArgv: [process.execPath, entry],
      root: join(home, 'supervisor'),
      cwd: paths.runDir,
      logPath: paths.log,
      limits: { ...limits, graceMs: 2000 },
      deps: { sampleMs: 50, sample: () => (over ? 64 * 1024 ** 3 : 1) },
    });
    expect(await until(() => socketIsLive(paths.socket))).toBe(true);
    // The listen callback publishes the PID after the socket becomes connectable.
    expect(await until(() => readWarmState(paths.state) !== null)).toBe(true);
    const first = readWarmState(paths.state)?.pid ?? 0;
    expect(first).toBeGreaterThan(0);

    over = true;
    expect((await supervised).reason).toBe('ceiling');
    expect(await until(() => !pidAlive(first))).toBe(true);
    expect(await socketIsLive(paths.socket)).toBe(false);

    // The next call falls back to the direct path and starts a fresh daemon.
    writeFileSync(paths.token, 'old-token');
    const code = await tryWarmCli(['show', 'T1'], {
      cleoHome: home,
      version: '1.0.0',
      env: { PATH: process.env['PATH'] ?? '' },
      daemonEntry: entry,
      firstFrameMs: 2000,
    });
    expect(code).toBeNull();
    expect(await until(() => socketIsLive(paths.socket))).toBe(true);
    expect(await until(() => (readWarmState(paths.state)?.pid ?? first) !== first)).toBe(true);
  });

  it('refuses a second start while one runs, or while another start holds the lock', async () => {
    handle = await serve();
    await expect(spawnWarmDaemon({ paths, entry })).resolves.toMatchObject({
      started: false,
      reason: 'running',
    });
    await expect(serve()).rejects.toThrow(/already listens/);
    await handle.close();
    handle = null;

    // A live start holds the lock (this process's pid): refused, not raced.
    expect(acquireStartLock(paths.lock, 'other-start')).toBe(true);
    await expect(spawnWarmDaemon({ paths, entry })).resolves.toMatchObject({
      started: false,
      reason: 'starting',
      pid: process.pid,
    });
    expect((await warmDaemonStatus(paths)).starting).toBe(true);
  });

  it('replaces a stale start lock whose starter is gone', async () => {
    mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
    writeFileSync(paths.lock, JSON.stringify({ pid: 2 ** 22 + 1, nonce: 'dead' }));
    const result = await spawnWarmDaemon({ paths, entry, waitMs: 5000 });
    expect(result).toMatchObject({ started: true });
    expect(await socketIsLive(paths.socket)).toBe(true);
  });

  it('exits after the idle window and removes its socket and token', async () => {
    const closed: string[] = [];
    handle = await serve({ idleMs: 100 }, closed);
    expect(await until(() => closed.length > 0)).toBe(true);
    expect(closed).toEqual(['idle']);
    expect(existsSync(paths.socket)).toBe(false);
    expect(existsSync(paths.token)).toBe(false);
    handle = null;
  });

  it('exits after a request that leaves it above its memory cap', async () => {
    const closed: string[] = [];
    handle = await serve({ maxRssMb: 1 }, closed);
    const out: Buffer[] = [];
    const code = await tryWarmCli(['show', 'T1'], {
      cleoHome: home,
      version: '1.0.0',
      env: { PATH: process.env['PATH'] ?? '', CLEO_WARM_AUTOSTART: '0' },
      stdout: { write: (b: Uint8Array) => out.push(Buffer.from(b)) },
      stderr: { write: () => true },
    });
    expect(code).toBe(0);
    expect(Buffer.concat(out).toString()).toBe('ok\n');
    expect(await until(() => closed.length > 0)).toBe(true);
    expect(closed).toEqual(['memory']);
    handle = null;
  });
});
