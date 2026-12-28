/**
 * Warm CLI daemon prototype (T15090): the client gets the command's bytes,
 * exit code and the caller's identity through the daemon, and falls back to
 * the direct path (returns null) whenever the daemon is absent, stale or
 * refuses. The CLI's error exit ends only the request, and a hung request
 * cannot wedge the queue.
 *
 * @task T15090
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CALLER_START_KEY } from '@cleocode/core/sessions/terminal-identity.js';
import { getWarmSocketKey, getWarmSocketPath, WARM_SOCKET_MAX_BYTES } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetWarmSocketWarnings,
  WARM_COMMANDS as CLIENT_COMMANDS,
  WARM_PROTOCOL_VERSION as CLIENT_PROTOCOL,
  tryWarmCli,
  WARM_FRAMES,
  warmPaths,
} from '../../../../bin/warm-client.js';
import { MEMORY_READ_FLAGS } from '../../../../bin/warm-commands.js';
import { settleThenExit } from '../../lib/settle-then-exit.js';
import { WARM_RUN_DIR } from '../lifecycle.js';
import {
  WARM_COMMANDS,
  WARM_DAEMON_FLAG,
  WARM_FRAME_DISPATCH,
  WARM_FRAME_EXIT,
  WARM_FRAME_REFUSE,
  WARM_FRAME_STDERR,
  WARM_FRAME_STDOUT,
  WARM_PROTOCOL_VERSION,
  type WarmRequest,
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
  /** The caller each late job saw when it finished. */
  let late: (string | undefined)[];
  const own = { env: { ...process.env }, cwd: process.cwd(), argv: process.argv };

  beforeEach(async () => {
    // As bin/warm-daemon.js does: the CLI's error exit then ends the request only.
    Reflect.set(globalThis, WARM_DAEMON_FLAG, true);
    closedFor = [];
    home = realpathSync(mkdtempSync(join(tmpdir(), 'cw-')));
    project = join(home, 'project');
    mkdirSync(project);
    seen = [];
    late = [];
    handle = await start();
  });

  afterEach(async () => {
    await handle?.close();
    handle = null;
    // A daemon that closes over unfinished work leaves that caller's view in place.
    for (const key of Object.keys(process.env)) if (!(key in own.env)) delete process.env[key];
    Object.assign(process.env, own.env);
    process.chdir(own.cwd);
    process.argv = own.argv;
    vi.restoreAllMocks();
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
      preflight: async () => {
        if (process.argv[3] === 'noisy') process.stderr.write('preflight warning\n');
        return true;
      },
      run: async (deferUntilResponse) => {
        const mode = process.argv[3];
        seen.push({
          argv: process.argv.slice(2),
          cwd: process.cwd(),
          marker: process.env['WARM_TEST_MARKER'],
          ppid: process.ppid,
          callerStart: Reflect.get(globalThis, CALLER_START_KEY),
          stdoutIsTTY: process.stdout.isTTY,
        });
        if (mode === 'late-hang') deferUntilResponse?.('hung job', () => new Promise(() => {}));
        if (mode === 'late-slow' || mode === 'large')
          deferUntilResponse?.('usage job', async () => {
            await new Promise((r) => setTimeout(r, mode === 'large' ? 0 : 450));
            late.push(process.env['WARM_TEST_MARKER']);
          });
        if (mode === 'large') process.stdout.write('x'.repeat(8 * 1024 * 1024));
        if (mode === 'slow') await new Promise((r) => setTimeout(r, 175));
        if (mode === 'hang' || process.argv[4] === 'hang') return new Promise<void>(() => {});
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
      dispatch: WARM_FRAME_DISPATCH,
    });
    expect([...CLIENT_COMMANDS]).toEqual([...WARM_COMMANDS]);
    const expectedSocket = getWarmSocketPath(home);
    const expectedKey = getWarmSocketKey(expectedSocket);
    expect(warmPaths(home)).toEqual({
      socket: expectedSocket,
      token: join(home, WARM_RUN_DIR, `warm-${expectedKey}.token`),
      lock: join(home, WARM_RUN_DIR, `warm-${expectedKey}.lock`),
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

  it('keeps the memory flags of the native client in step', () => {
    const source = readFileSync(
      join(import.meta.dirname, '../../../../../../crates/cleo-warm-client/src/main.rs'),
      'utf8',
    );
    const list = /const MEMORY_READ_FLAGS: [^=]+= \[([^\]]+)\]/.exec(source)?.[1] ?? '';
    expect(list.match(/--[a-z-]+/g)).toEqual([...MEMORY_READ_FLAGS]);
  });

  it('serves briefing, status and fetch without admitting their siblings or help', async () => {
    const reads = [
      ['briefing'],
      ['briefing', '--full'],
      ['session', 'status'],
      ['session', 'status', '--session', 'ses_example'],
      ['docs', 'fetch', 'example'],
      ['docs', 'fetch', 'example', '--content'],
      ['memory', 'find', 'two words'],
      ['memory', 'find', '--type', 'lesson', 'words', '--limit=0', '--no-docs', '--agent', 'one'],
      ['memory', 'fetch', 'O-1,D001', 'P-2', '--field', '/data/results'],
    ];
    for (const argv of reads) {
      expect(await client(argv).code, argv.join(' ')).toBe(0);
      expect(await client([...argv, '--help']).code).toBeNull();
    }
    for (const argv of [
      ['briefing', 'inject'],
      ['docs', 'update'],
      ['session', 'switch'],
      ['memory', 'find'],
      ['memory', 'observe', 'words'],
      ['memory', 'find', 'words', '--describe'],
      ['memory', 'find', 'words', '--unknown=1'],
      ['memory', 'find', '--', 'words'],
      ['memory', 'fetch', 'O-1', '--session', 'ses_example'],
      ['memory', 'fetch', 'O-1', '--idempotency-key', 'key'],
    ]) {
      expect(await client(argv).code, argv.join(' ')).toBeNull();
    }
    expect(seen.map((s) => s.argv)).toEqual(reads);
  });

  it('waits for an admitted briefing but falls back for a burst that is still queued', async () => {
    const first = client(['briefing', 'slow'], { firstFrameMs: 90 });
    await vi.waitFor(() => expect(seen).toHaveLength(1), { interval: 5 });
    const queued = Array.from({ length: 12 }, () =>
      client(['session', 'status'], { firstFrameMs: 40 }),
    );
    const results = await Promise.all(queued.map((call) => call.code));
    expect(await first.code).toBe(0);
    expect(results).toEqual(queued.map(() => null));
    expect(queued.every((call) => !call.stderr.text() && !call.stdout.text())).toBe(true);
    expect(await client(['docs', 'fetch', 'end']).code).toBe(0);
    expect(seen.map((s) => s.argv[0])).toEqual(['briefing', 'docs']);
  });

  /** Send a context read by hand and wait for the dispatch offer. */
  async function offered(argv: string[]) {
    const paths = warmPaths(home);
    const request: WarmRequest = {
      v: WARM_PROTOCOL_VERSION,
      token: readFileSync(paths.token, 'utf8'),
      version: VERSION,
      argv,
      cwd: project,
      env: { WARM_TEST_MARKER: 'caller' },
      ppid: process.pid,
      ppidStart: 'now',
      stdoutIsTTY: false,
      stderrIsTTY: false,
    };
    const socket = connect(paths.socket);
    socket.write(JSON.stringify(request) + '\n');
    const offer = await new Promise<Buffer>((resolve, reject) => {
      socket.once('data', resolve);
      socket.once('error', reject);
    });
    expect(offer[0]).toBe(WARM_FRAME_DISPATCH);
    return socket;
  }

  it('does not execute if the caller disconnects as the dispatch offer arrives', async () => {
    (await offered(['briefing'])).destroy();
    expect(await client(['show', 'T1']).code).toBe(0);
    expect(seen.map((s) => s.argv)).toEqual([['show', 'T1']]);
    expect(handle?.served()).toBe(1);
  });

  it('answers, then closes and names the job, when work after the reply never settles', async () => {
    const log = vi.spyOn(process.stderr, 'write');
    expect(await client(['briefing', 'late-hang']).code).toBe(0);
    expect(await closeReasons()).toEqual(['request-timeout']);
    expect(log).toHaveBeenCalledWith('[cleo warm] dropped after 300 ms: hung job (unfinished)\n');
  });

  it('keeps the caller’s environment for a job that outlives the deadline', async () => {
    expect(await client(['briefing', 'late-slow']).code).toBe(0);
    expect(await closeReasons()).toEqual(['request-timeout']);
    await vi.waitFor(() => expect(late).toEqual(['caller']));
  });

  it('drops the jobs of a reader that stops, also when it goes on after the deadline', async () => {
    const log = vi.spyOn(process.stderr, 'write');
    const socket = await offered(['briefing', 'large']);
    // Before the answer: no listener takes data, so the daemon's writes back up.
    socket.pause();
    socket.on('error', () => {});
    const ended = new Promise((resolve) => socket.once('close', resolve));
    socket.write('+');
    // Closing needs this socket gone, although nobody has read it.
    expect(await closeReasons()).toEqual(['request-timeout']);
    socket.resume();
    await ended;
    await new Promise((r) => setTimeout(r, 100));
    expect(late).toEqual([]);
    expect(log).toHaveBeenCalledWith('[cleo warm] dropped after 300 ms: usage job (not started)\n');
  });

  it('makes a daemon of an earlier release close instead of refusing for good', async () => {
    await handle?.close();
    handle = null;
    const paths = warmPaths(home);
    mkdirSync(dirname(paths.socket), { recursive: true, mode: 0o700 });
    writeFileSync(paths.token, 'token');
    // The order every release since v2026.12.14 checks in: only the version check closes it.
    let refusals: string[] = [];
    const old = createServer((socket) => {
      socket.once('data', (line) => {
        const code = JSON.parse(line.toString()).v === 2 ? 'E_WARM_VERSION' : 'E_WARM_PROTOCOL';
        refusals = [...refusals, code];
        const frame = Buffer.alloc(5 + code.length);
        frame[0] = WARM_FRAME_REFUSE;
        frame.writeUInt32BE(code.length, 1);
        frame.write(code, 5);
        socket.end(frame);
        if (code === 'E_WARM_VERSION') old.close();
      });
    });
    await new Promise<void>((r) => old.listen(paths.socket, r));
    try {
      expect(await client(['briefing']).code).toBeNull();
      expect(refusals).toEqual(['E_WARM_VERSION']);
      expect(old.listening).toBe(false);
    } finally {
      old.close();
    }
  });

  it('refuses a noisy preflight without sending any of its stderr to the caller', async () => {
    const call = client(['briefing', 'noisy']);
    expect(await call.code).toBeNull();
    expect(call.stderr.text()).toBe('');
    expect(seen).toHaveLength(0);
    expect(handle?.served()).toBe(0);
  });

  it('allows direct fallback on an explicit pre-dispatch refusal', async () => {
    writeFileSync(warmPaths(home).token, 'wrong-token');
    expect(await client(['briefing']).code).toBeNull();
    expect(seen).toHaveLength(0);
  });

  it.each([
    100, 2000,
  ])('never replays an accepted read with a %i ms client deadline', async (firstFrameMs) => {
    const request = client(['docs', 'fetch', 'hang'], { firstFrameMs });
    expect(await request.code).toBe(1);
    expect(request.stdout.text()).toBe('');
    expect(request.stderr.text()).not.toBe('');
    expect(seen.map((s) => s.argv)).toEqual([['docs', 'fetch', 'hang']]);
    expect(await closeReasons()).toEqual(['request-timeout']);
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

  it.skipIf(process.platform === 'win32')(
    'isolates token/lock/state across distinct XDG_RUNTIME_DIR values and legacy warm.token (T15741)',
    async () => {
      const isoHome = realpathSync(mkdtempSync(join(tmpdir(), 'cw-iso-')));
      const shortXdg = mkdtempSync('/tmp/cx-');
      chmodSync(shortXdg, 0o700);
      const envA = {
        PATH: process.env['PATH'] ?? '',
        XDG_RUNTIME_DIR: shortXdg,
        CLEO_WARM: '1',
        CLEO_WARM_AUTOSTART: '0',
      };
      const envB = {
        PATH: process.env['PATH'] ?? '',
        XDG_RUNTIME_DIR: '',
        CLEO_WARM: '1',
        CLEO_WARM_AUTOSTART: '0',
      };
      const pathsA = warmPaths(isoHome, envA);
      const pathsB = warmPaths(isoHome, envB);
      expect(pathsA.socket).not.toBe(pathsB.socket);
      expect(pathsA.token).not.toBe(pathsB.token);
      expect(pathsA.lock).not.toBe(pathsB.lock);

      const handleA = await startWarmServer({
        socketPath: pathsA.socket,
        tokenPath: pathsA.token,
        version: VERSION,
        entryPath: join(isoHome, 'index.js'),
        run: async () => {
          process.stdout.write('from-a\n');
        },
      });
      const handleB = await startWarmServer({
        socketPath: pathsB.socket,
        tokenPath: pathsB.token,
        version: VERSION,
        entryPath: join(isoHome, 'index.js'),
        run: async () => {
          process.stdout.write('from-b\n');
        },
      });
      try {
        // Legacy daemon deleting run/warm.token or daemon B closing must not affect daemon A.
        writeFileSync(join(isoHome, 'run', 'warm.token'), 'legacy', { mode: 0o600 });
        rmSync(join(isoHome, 'run', 'warm.token'), { force: true });
        await handleB.close();
        expect(existsSync(pathsA.token)).toBe(true);

        const stdout = sink();
        const stderr = sink();
        const code = await tryWarmCli(['show', 'T1'], {
          cleoHome: isoHome,
          version: VERSION,
          cwd: project,
          env: envA,
          stdout,
          stderr,
        });
        expect(code).toBe(0);
        expect(stdout.text()).toBe('from-a\n');
        expect(stderr.text()).toBe('');
      } finally {
        await handleA.close();
        await handleB.close();
        rmSync(isoHome, { recursive: true, force: true });
        rmSync(shortXdg, { recursive: true, force: true });
        rmSync(dirname(pathsB.socket), { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses symlink and loose-permission runtime dirs on the server without chmodding targets (T15741)',
    async () => {
      const target = mkdtempSync('/tmp/ct-');
      chmodSync(target, 0o755);
      const linkParent = mkdtempSync('/tmp/cl-');
      const symlinkDir = join(linkParent, 'link');
      symlinkSync(target, symlinkDir);
      const looseDir = mkdtempSync('/tmp/cm-');
      chmodSync(looseDir, 0o777);
      const missingBase = join(linkParent, 'no-such-xdg', 'cleo-w-000000000000');
      try {
        await expect(
          startWarmServer({
            socketPath: join(symlinkDir, 'warm.sock'),
            tokenPath: join(home, 'run', 'sym.token'),
            version: VERSION,
            entryPath: join(home, 'index.js'),
            run: async () => {},
          }),
        ).rejects.toThrow(/not a regular directory/);
        // Target directory permissions must remain untouched (never chmodded through symlink).
        expect(statSync(target).mode & 0o777).toBe(0o755);

        await expect(
          startWarmServer({
            socketPath: join(looseDir, 'warm.sock'),
            tokenPath: join(home, 'run', 'loose.token'),
            version: VERSION,
            entryPath: join(home, 'index.js'),
            run: async () => {},
          }),
        ).rejects.toThrow(/unsafe permissions/);

        // Missing XDG base must fail with ENOENT (non-recursive mkdir).
        await expect(
          startWarmServer({
            socketPath: join(missingBase, 'warm.sock'),
            tokenPath: join(home, 'run', 'missing.token'),
            version: VERSION,
            entryPath: join(home, 'index.js'),
            run: async () => {},
          }),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        rmSync(target, { recursive: true, force: true });
        rmSync(linkParent, { recursive: true, force: true });
        rmSync(looseDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses loose-mode dir without sending token, and reports EACCES and missing XDG_RUNTIME_DIR (T15741)',
    async () => {
      _resetWarmSocketWarnings();
      // 1. Live socket in our own 0777 dir must be refused without connecting or sending token.
      const looseDir = mkdtempSync('/tmp/cu-');
      chmodSync(looseDir, 0o777);
      const looseSocket = join(looseDir, 'warm.sock');
      let receivedBytes = '';
      let connections = 0;
      const decoy = createServer((sock) => {
        connections++;
        sock.on('data', (chunk) => {
          receivedBytes += chunk.toString('utf8');
        });
      });
      await new Promise<void>((r) => decoy.listen(looseSocket, r));
      // 2. Unreadable parent dir (lstat EACCES) must be reported, never swallowed.
      const deniedParent = mkdtempSync('/tmp/cd-');
      const deniedSocket = join(deniedParent, 'sub', 'warm.sock');
      chmodSync(deniedParent, 0o000);
      try {
        mkdirSync(join(home, 'run'), { recursive: true, mode: 0o700 });
        const looseStderr = sink();
        const looseCode = await tryWarmCli(['show', 'T1'], {
          cleoHome: home,
          socketPath: looseSocket,
          version: VERSION,
          cwd: project,
          env: { PATH: process.env['PATH'] ?? '', CLEO_WARM: '1', CLEO_WARM_AUTOSTART: '0' },
          stdout: sink(),
          stderr: looseStderr,
        });
        expect(looseCode).toBeNull();
        expect(looseStderr.text()).toContain('[cleo] warm socket unavailable');
        expect(looseStderr.text()).toContain('0700');
        expect(connections).toBe(0);
        expect(receivedBytes).toBe('');

        const eaccesStderr = sink();
        const eaccesCode = await tryWarmCli(['show', 'T1'], {
          cleoHome: home,
          socketPath: deniedSocket,
          version: VERSION,
          cwd: project,
          env: { PATH: process.env['PATH'] ?? '', CLEO_WARM: '1', CLEO_WARM_AUTOSTART: '0' },
          stdout: sink(),
          stderr: eaccesStderr,
        });
        expect(eaccesCode).toBeNull();
        expect(eaccesStderr.text()).toContain('[cleo] warm socket unavailable');
        expect(eaccesStderr.text()).toContain('EACCES');

        const missingXdgStderr = sink();
        const missingXdgCode = await tryWarmCli(['show', 'T1'], {
          cleoHome: home,
          version: VERSION,
          cwd: project,
          env: {
            PATH: process.env['PATH'] ?? '',
            XDG_RUNTIME_DIR: '/nope/1000',
            CLEO_WARM: '1',
            CLEO_WARM_AUTOSTART: '0',
          },
          stdout: sink(),
          stderr: missingXdgStderr,
        });
        expect(missingXdgCode).toBeNull();
        expect(missingXdgStderr.text()).toContain('[cleo] warm socket unavailable');
        expect(missingXdgStderr.text()).toContain('/nope/1000');

        // 4. Missing socket runtime dir under valid /tmp base with token present:
        // treated as not-running without connecting or warning (never opens connect race).
        const missingDirHome = realpathSync(mkdtempSync(join(tmpdir(), 'cw-miss-')));
        try {
          const missPaths = warmPaths(missingDirHome, { XDG_RUNTIME_DIR: '' });
          mkdirSync(join(missingDirHome, 'run'), { recursive: true, mode: 0o700 });
          writeFileSync(missPaths.token, 'stale-token', { mode: 0o600 });
          rmSync(dirname(missPaths.socket), { recursive: true, force: true });
          const missStderr = sink();
          const missCode = await tryWarmCli(['show', 'T1'], {
            cleoHome: missingDirHome,
            version: VERSION,
            cwd: project,
            env: {
              PATH: process.env['PATH'] ?? '',
              XDG_RUNTIME_DIR: '',
              CLEO_WARM: '1',
              CLEO_WARM_AUTOSTART: '0',
            },
            stdout: sink(),
            stderr: missStderr,
          });
          expect(missCode).toBeNull();
          expect(missStderr.text()).toBe('');
        } finally {
          rmSync(missingDirHome, { recursive: true, force: true });
        }
      } finally {
        chmodSync(deniedParent, 0o700);
        await new Promise<void>((r) => decoy.close(() => r()));
        rmSync(looseDir, { recursive: true, force: true });
        rmSync(deniedParent, { recursive: true, force: true });
        _resetWarmSocketWarnings();
      }
    },
  );
});
