/**
 * Warm CLI daemon prototype (T15090): the client gets the command's bytes,
 * exit code and the caller's identity through the daemon, and falls back to
 * the direct path (returns null) whenever the daemon is absent, stale or
 * refuses. The CLI's error exit ends only the request, and a hung request
 * cannot wedge the queue.
 *
 * @task T15090
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CALLER_START_KEY } from '@cleocode/core/sessions/terminal-identity.js';
import { getWarmSocketPath, WARM_SOCKET_MAX_BYTES } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetWarmSocketWarnings,
  WARM_COMMANDS as CLIENT_COMMANDS,
  WARM_PROTOCOL_VERSION as CLIENT_PROTOCOL,
  tryWarmCli,
  WARM_FRAMES,
  warmPaths,
} from '../../../../bin/warm-client.js';
import { settleThenExit } from '../../lib/settle-then-exit.js';
import { WARM_RUN_DIR, WARM_TOKEN_NAME } from '../lifecycle.js';
import {
  WARM_COMMANDS,
  WARM_DAEMON_FLAG,
  WARM_FRAME_EXIT,
  WARM_FRAME_REFUSE,
  WARM_FRAME_STDERR,
  WARM_FRAME_STDOUT,
  WARM_PROTOCOL_VERSION,
} from '../protocol.js';
import { startWarmServer, type WarmServerHandle } from '../server.js';

// Core's bounded exit as it behaves with live worker threads (T14670): it
// strips the process's signal handlers before it exits. The daemon must never
// reach it from a request.
const coreExit = vi.hoisted(() => ({
  exitProcess: (code: number): never => {
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
      process.removeAllListeners(signal);
    return process.exit(code);
  },
}));
vi.mock('@cleocode/core/shutdown-deadline', () => ({
  exitProcess: vi.fn(coreExit.exitProcess),
}));

/** What the fake CLI saw of its process during a request. */
interface Seen {
  argv: string[];
  cwd: string;
  marker: string | undefined;
  ppid: number;
  callerStart: unknown;
  stdoutIsTTY: boolean | undefined;
}

/** Collects the bytes a client copies to one stream. */
function sink(isTTY = false): {
  chunks: Buffer[];
  text: () => string;
  write: (b: Uint8Array) => boolean;
  isTTY: boolean;
} {
  const chunks: Buffer[] = [];
  return {
    chunks,
    isTTY,
    text: () => Buffer.concat(chunks).toString('utf8'),
    write: (b: Uint8Array) => {
      chunks.push(Buffer.from(b));
      return true;
    },
  };
}

const VERSION = '9.9.9-test';

describe('warm CLI daemon (T15090)', () => {
  let home: string;
  let project: string;
  let handle: WarmServerHandle | null;
  let seen: Seen[];
  let closedFor: string[];

  beforeEach(async () => {
    // As bin/warm-daemon.js does: the CLI's error exit then ends the request only.
    Reflect.set(globalThis, WARM_DAEMON_FLAG, true);
    closedFor = [];
    home = realpathSync(mkdtempSync(join(tmpdir(), 'cw-')));
    project = join(home, 'project');
    mkdirSync(project);
    seen = [];
    handle = await start();
  });

  afterEach(async () => {
    await handle?.close();
    handle = null;
    Reflect.deleteProperty(globalThis, WARM_DAEMON_FLAG);
    const sock = warmPaths(home).socket;
    rmSync(home, { recursive: true, force: true });
    if (process.platform !== 'win32') {
      rmSync(dirname(sock), { recursive: true, force: true });
    }
  });

  /** Start a daemon whose "CLI" records what it saw and writes fixed bytes. */
  function start(staleWatchPaths?: string[]): Promise<WarmServerHandle> {
    const paths = warmPaths(home);
    return startWarmServer({
      socketPath: paths.socket,
      tokenPath: paths.token,
      version: VERSION,
      entryPath: '/pkg/dist/cli/index.js',
      staleWatchPaths,
      requestTimeoutMs: 300,
      onClose: (reason) => closedFor.push(reason),
      run: async () => {
        const mode = process.argv[3];
        seen.push({
          argv: process.argv.slice(2),
          cwd: process.cwd(),
          marker: process.env['WARM_TEST_MARKER'],
          ppid: process.ppid,
          callerStart: Reflect.get(globalThis, CALLER_START_KEY),
          stdoutIsTTY: process.stdout.isTTY,
        });
        if (mode === 'hang') return new Promise<void>(() => {});
        process.stdout.write('{"success":true}\n');
        process.stderr.write('note\n');
        if (mode === 'hang-after-output') return new Promise<void>(() => {});
        if (mode === 'exit-7') {
          process.exit(7);
        }
        if (mode === 'code-4') process.exitCode = 4;
        // The CLI's error exit (E_NOT_FOUND is exit 4), with core's default exit.
        if (mode === 'settle-4') await settleThenExit(4, async () => {});
      },
    });
  }

  /** The reasons the daemon closed for, once it has closed (or after 2 s). */
  async function closeReasons(): Promise<string[]> {
    for (let i = 0; i < 40 && closedFor.length === 0; i++)
      await new Promise((r) => setTimeout(r, 50));
    return closedFor;
  }

  /** Run the client against the test daemon. */
  function client(
    args: string[],
    extra: { version?: string; firstFrameMs?: number; tty?: boolean } = {},
  ) {
    const stdout = sink(extra.tty ?? false);
    const stderr = sink();
    const code = tryWarmCli(args, {
      cleoHome: home,
      version: extra.version ?? VERSION,
      cwd: project,
      // Autostart (T15091) is covered by warm-lifecycle.test.ts; here no
      // client may spawn a real daemon.
      env: {
        WARM_TEST_MARKER: 'caller',
        PATH: process.env['PATH'] ?? '',
        CLEO_WARM_AUTOSTART: '0',
      },
      stdout,
      stderr,
      firstFrameMs: extra.firstFrameMs ?? 2000,
    });
    return { code, stdout, stderr };
  }

  it('keeps the client and server protocol constants in step', () => {
    expect(CLIENT_PROTOCOL).toBe(WARM_PROTOCOL_VERSION);
    expect(WARM_FRAMES).toEqual({
      stdout: WARM_FRAME_STDOUT,
      stderr: WARM_FRAME_STDERR,
      exit: WARM_FRAME_EXIT,
      refuse: WARM_FRAME_REFUSE,
    });
    expect([...CLIENT_COMMANDS]).toEqual([...WARM_COMMANDS]);
    expect(warmPaths(home)).toEqual({
      socket: getWarmSocketPath(home),
      token: join(home, WARM_RUN_DIR, WARM_TOKEN_NAME),
    });
    expect(Buffer.byteLength(warmPaths(home).socket, 'utf8')).toBeLessThan(WARM_SOCKET_MAX_BYTES);
  });

  it("relays the command's bytes and exit code and gives it the caller's identity", async () => {
    const run = client(['show', 'T1'], { tty: true });
    expect(await run.code).toBe(0);
    expect(run.stdout.text()).toBe('{"success":true}\n');
    expect(run.stderr.text()).toBe('note\n');
    expect(seen).toEqual([
      {
        argv: ['show', 'T1'],
        cwd: project,
        marker: 'caller',
        ppid: process.pid,
        callerStart: String(Math.round(performance.timeOrigin)),
        stdoutIsTTY: true,
      },
    ]);
    // The daemon's own view is restored after the request.
    expect(process.env['WARM_TEST_MARKER']).toBeUndefined();
    expect(process.ppid).not.toBe(process.pid);
    expect(Reflect.get(globalThis, CALLER_START_KEY)).toBeUndefined();
  });

  it('turns process.exit and process.exitCode into the exit code', async () => {
    expect(await client(['show', 'exit-7']).code).toBe(7);
    expect(await client(['current', 'code-4']).code).toBe(4);
    expect(await client(['current']).code).toBe(0);
  });

  it("survives the CLI's error exit with its signal handlers and serves the next request", async () => {
    const onTerm = (): void => {};
    process.on('SIGTERM', onTerm);
    try {
      const sigterm = process.listenerCount('SIGTERM');
      const failed = client(['show', 'settle-4']);
      expect(await failed.code).toBe(4);
      expect(failed.stdout.text()).toBe('{"success":true}\n');
      expect(process.listenerCount('SIGTERM')).toBe(sigterm);
      expect(process.exitCode).toBeUndefined();
      expect(await client(['show', 'T1']).code).toBe(0);
      expect(seen).toHaveLength(2);
      expect(closedFor).toEqual([]);
    } finally {
      process.off('SIGTERM', onTerm);
    }
  });

  it('refuses a request that hangs before any output, then closes so nothing queues behind it', async () => {
    const hung = client(['show', 'hang']);
    const queued = client(['show', 'T1']);
    expect(await hung.code).toBeNull();
    expect(await queued.code).toBeNull();
    expect(seen.map((s) => s.argv[1])).toEqual(['hang']);
    expect(await closeReasons()).toEqual(['request-timeout']);
  });

  it('fails a request that hangs after output, then closes', async () => {
    const hung = client(['show', 'hang-after-output']);
    expect(await hung.code).toBe(1);
    expect(hung.stdout.text()).toBe('{"success":true}\n');
    expect(hung.stderr.text()).toContain('still running after 300 ms');
    expect(await closeReasons()).toEqual(['request-timeout']);
  });

  it('falls back when no daemon is running', async () => {
    await handle?.close();
    handle = null;
    expect(await client(['show', 'T1']).code).toBeNull();
  });

  it('falls back when the daemon refuses the token', async () => {
    writeFileSync(warmPaths(home).token, 'not-the-token');
    const run = client(['show', 'T1']);
    expect(await run.code).toBeNull();
    expect(run.stdout.chunks).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });

  it.each(['list', '--help', '--version'])('serves %s through the warm client', async (verb) => {
    expect(await client([verb]).code).toBe(0);
    expect(seen[0].argv).toEqual([verb]);
  });

  it('falls back and retires the daemon on version skew', async () => {
    expect(await client(['show', 'T1'], { version: '0.0.1' }).code).toBeNull();
    expect(await closeReasons()).toEqual(['version']);
    expect(await client(['show', 'T1']).code).toBeNull();
    expect(seen).toHaveLength(0);
  });

  it('passes only exact lead reads to the daemon and keeps the caller context', async () => {
    const lead = ['session', 'board', '--lead'];
    const cursor = ['--cursor', `lead.${'aB9-_'.repeat(8)}abc`];
    for (const offline of [[], ['--no-mbx']]) {
      for (const recheck of [[], cursor]) {
        const argv = [...lead, ...offline, ...recheck];
        expect(await client(argv).code).toBe(0);
        expect(seen.at(-1)).toMatchObject({ argv, cwd: project, marker: 'caller' });
      }
    }
    expect(seen).toHaveLength(4);
  });

  it('keeps other session operations, ambiguous flags and invalid cursors direct', async () => {
    const lead = ['session', 'board', '--lead'];
    for (const argv of [
      ['session', 'start'],
      ['session', 'end'],
      ['session', 'resume', '--lead'],
      ['session', 'board'],
      ...['--workers', '--jobs', '--prs', '--help', '--cursor', '--lead'].map((arg) => [
        ...lead,
        arg,
      ]),
      [...lead, '--no-mbx', '--no-mbx'],
      [...lead, '--cursor', 'lead.short'],
      [...lead, '--cursor', `lead.${'!'.repeat(43)}`],
      [...lead, '--cursor', `lead.${'x'.repeat(43)}`, '--no-mbx'],
    ]) {
      expect(await client(argv).code, argv.join(' ')).toBeNull();
    }
    expect(seen).toHaveLength(0);
  });

  it('falls back without contacting the daemon for verbs it does not serve', async () => {
    expect(await client(['update', 'T1']).code).toBeNull();
    expect(await client(['show', 'T1', '--help']).code).toBeNull();
    expect(seen).toHaveLength(0);
  });

  it('refuses and shuts down when core changed under it (stale)', async () => {
    await handle?.close();
    const entry = join(home, 'index.js');
    const core = join(home, 'core-shutdown.js');
    writeFileSync(entry, 'v1');
    writeFileSync(core, 'v1');
    handle = await start([entry, core]);
    expect(await client(['show', 'T1']).code).toBe(0);
    writeFileSync(core, 'v2 (core upgraded in place)');
    expect(await client(['show', 'T1']).code).toBeNull();
    expect(seen).toHaveLength(1);
    // The stale daemon closed: the next call finds no daemon.
    await new Promise((r) => setTimeout(r, 50));
    expect(await client(['show', 'T1']).code).toBeNull();
  });

  it('falls back when the daemon accepts but never answers', async () => {
    await handle?.close();
    handle = null;
    const paths = warmPaths(home);
    mkdirSync(join(home, WARM_RUN_DIR), { recursive: true });
    if (process.platform !== 'win32') {
      mkdirSync(dirname(paths.socket), { recursive: true, mode: 0o700 });
    }
    writeFileSync(paths.token, 'token');
    // Reads (so it sees the client hang up) but never answers.
    const silent = createServer((socket) => socket.resume());
    await new Promise<void>((r) => silent.listen(paths.socket, r));
    try {
      expect(await client(['show', 'T1'], { firstFrameMs: 100 }).code).toBeNull();
    } finally {
      await new Promise<void>((r) => silent.close(() => r()));
    }
  });

  it('engages the warm path even when CLEO_HOME exceeds 103 bytes (T15741)', async () => {
    const longHome = join(
      home,
      'Library',
      'Application Support',
      'cleo-very-long-nested-sandbox-directory-exceeding-sun-path-limit',
      'home',
    );
    expect(Buffer.byteLength(join(longHome, 'run', 'warm.sock'), 'utf8')).toBeGreaterThan(103);
    const longPaths = warmPaths(longHome);
    expect(Buffer.byteLength(longPaths.socket, 'utf8')).toBeLessThan(WARM_SOCKET_MAX_BYTES);
    const longHandle = await startWarmServer({
      socketPath: longPaths.socket,
      tokenPath: longPaths.token,
      version: VERSION,
      entryPath: join(longHome, 'index.js'),
      run: async () => {
        process.stdout.write('{"warm":true}\n');
      },
    });
    try {
      const stdout = sink();
      const stderr = sink();
      const code = await tryWarmCli(['show', 'T1'], {
        cleoHome: longHome,
        version: VERSION,
        cwd: project,
        env: { PATH: process.env['PATH'] ?? '', CLEO_WARM_AUTOSTART: '0' },
        stdout,
        stderr,
        firstFrameMs: 2000,
      });
      expect(code).toBe(0);
      expect(stdout.text()).toBe('{"warm":true}\n');
      expect(stderr.text()).toBe('');
    } finally {
      await longHandle.close();
      rmSync(dirname(longPaths.socket), { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'reports why once on stderr when the warm socket cannot be used (T15741)',
    async () => {
      _resetWarmSocketWarnings();
      const overlongSocket = join('/tmp', 'x'.repeat(110), 'warm.sock');
      const stderr1 = sink();
      const code1 = await tryWarmCli(['show', 'T1'], {
        cleoHome: home,
        socketPath: overlongSocket,
        version: VERSION,
        cwd: project,
        env: { PATH: process.env['PATH'] ?? '', CLEO_WARM_AUTOSTART: '0' },
        stdout: sink(),
        stderr: stderr1,
      });
      expect(code1).toBeNull();
      expect(stderr1.text()).toContain('[cleo] warm socket unavailable');
      expect(stderr1.text()).toContain('103-byte');

      // Second call for the same unusable socket does not repeat the warning.
      const stderr2 = sink();
      const code2 = await tryWarmCli(['show', 'T1'], {
        cleoHome: home,
        socketPath: overlongSocket,
        version: VERSION,
        cwd: project,
        env: { PATH: process.env['PATH'] ?? '', CLEO_WARM_AUTOSTART: '0' },
        stdout: sink(),
        stderr: stderr2,
      });
      expect(code2).toBeNull();
      expect(stderr2.text()).toBe('');
      _resetWarmSocketWarnings();
    },
  );
});
