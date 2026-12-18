/**
 * Warm CLI daemon prototype (T15090): the client gets the command's bytes,
 * exit code and the caller's identity through the daemon, and falls back to
 * the direct path (returns null) whenever the daemon is absent, stale or
 * refuses.
 *
 * @task T15090
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  WARM_COMMANDS as CLIENT_COMMANDS,
  WARM_PROTOCOL_VERSION as CLIENT_PROTOCOL,
  tryWarmCli,
  WARM_FRAMES,
  warmPaths,
} from '../../../../bin/warm-client.js';
import {
  WARM_COMMANDS,
  WARM_FRAME_EXIT,
  WARM_FRAME_REFUSE,
  WARM_FRAME_STDERR,
  WARM_FRAME_STDOUT,
  WARM_PROTOCOL_VERSION,
  WARM_RUN_DIR,
  WARM_SOCKET_NAME,
  WARM_TOKEN_NAME,
} from '../protocol.js';
import { startWarmServer, type WarmServerHandle } from '../server.js';

/** What the fake CLI saw of its process during a request. */
interface Seen {
  argv: string[];
  cwd: string;
  marker: string | undefined;
  ppid: number;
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

  beforeEach(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'cw-')));
    project = join(home, 'project');
    mkdirSync(project);
    seen = [];
    handle = await start();
  });

  afterEach(async () => {
    await handle?.close();
    handle = null;
    rmSync(home, { recursive: true, force: true });
  });

  /** Start a daemon whose "CLI" records what it saw and writes fixed bytes. */
  function start(staleWatchPath?: string): Promise<WarmServerHandle> {
    const paths = warmPaths(home);
    return startWarmServer({
      socketPath: paths.socket,
      tokenPath: paths.token,
      version: VERSION,
      entryPath: '/pkg/dist/cli/index.js',
      staleWatchPath,
      run: async () => {
        seen.push({
          argv: process.argv.slice(2),
          cwd: process.cwd(),
          marker: process.env['WARM_TEST_MARKER'],
          ppid: process.ppid,
          stdoutIsTTY: process.stdout.isTTY,
        });
        process.stdout.write('{"success":true}\n');
        process.stderr.write('note\n');
        if (process.argv[3] === 'exit-7') {
          process.exit(7);
        }
        if (process.argv[3] === 'code-4') process.exitCode = 4;
      },
    });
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
      env: { WARM_TEST_MARKER: 'caller', PATH: process.env['PATH'] ?? '' },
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
      socket: join(home, WARM_RUN_DIR, WARM_SOCKET_NAME),
      token: join(home, WARM_RUN_DIR, WARM_TOKEN_NAME),
    });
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
        stdoutIsTTY: true,
      },
    ]);
    // The daemon's own view is restored after the request.
    expect(process.env['WARM_TEST_MARKER']).toBeUndefined();
    expect(process.ppid).not.toBe(process.pid);
  });

  it('turns process.exit and process.exitCode into the exit code', async () => {
    expect(await client(['show', 'exit-7']).code).toBe(7);
    expect(await client(['find', 'code-4']).code).toBe(4);
    expect(await client(['next']).code).toBe(0);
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

  it('falls back on version skew', async () => {
    expect(await client(['show', 'T1'], { version: '0.0.1' }).code).toBeNull();
    expect(seen).toHaveLength(0);
  });

  it('falls back without contacting the daemon for verbs it does not serve', async () => {
    expect(await client(['update', 'T1']).code).toBeNull();
    expect(await client(['show', 'T1', '--help']).code).toBeNull();
    expect(seen).toHaveLength(0);
  });

  it('refuses and shuts down when the installed CLI changed under it (stale)', async () => {
    await handle?.close();
    const watched = join(home, 'index.js');
    writeFileSync(watched, 'v1');
    handle = await start(watched);
    expect(await client(['show', 'T1']).code).toBe(0);
    writeFileSync(watched, 'v2 (upgraded in place)');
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
});
