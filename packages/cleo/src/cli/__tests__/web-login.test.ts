/**
 * `cleo web` signs the user's browser in to Studio (T16144).
 *
 * @task T16144
 */

import {
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CommandDef } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawn = vi.hoisted(() => vi.fn());
vi.mock(import('node:child_process'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawn, default: { ...actual, spawn } };
});

const spawnGateway = vi.hoisted(() => vi.fn());
vi.mock(import('../lib/gateway-auto-start.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  spawnGatewayIfDown: spawnGateway,
}));

import { drainWarnings } from '@cleocode/core/output';
import { openStudio, webCommand } from '../commands/web.js';
import { warnUnencryptedHost } from '../lib/unencrypted-host.js';
import {
  createWebSubsystem,
  findRunningStudio,
  getWebPaths,
  refuseWildcardHost,
  webOrigin,
} from '../web-subsystem.js';

let home: string;

/** A built Studio that is never run: `spawn` is a stub here. */
function stubStudio(): void {
  const studio = join(home, 'studio');
  mkdirSync(studio);
  writeFileSync(join(studio, 'index.js'), '');
  vi.stubEnv('CLEO_STUDIO_DIR', studio);
}

describe('cleo web and the sign-in to Studio (T16144)', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cleo-web-login-'));
    vi.stubEnv('CLEO_HOME', home);
    spawn.mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')('keeps the login key out of the process list', () => {
    spawn.mockReturnValue({ on: () => undefined, unref: () => undefined });
    const printed = openStudio('http://127.0.0.1:3456');
    const page = join(home, 'studio-login.html');
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]?.[1]).toEqual([page]);
    expect(statSync(page).mode & 0o777).toBe(0o600);
    const inPage = /url=(http:\/\/127\.0\.0\.1:3456\/login\?key=[\w.-]+)"/.exec(
      readFileSync(page, 'utf8'),
    )?.[1];
    expect(inPage).toBeDefined();
    // Two keys: the browser uses up the one in the page.
    expect(printed).toMatch(/^http:\/\/127\.0\.0\.1:3456\/login\?key=/);
    expect(printed).not.toBe(inPage);
  });

  it('closes its log file when the server cannot be started (T16653)', async () => {
    stubStudio();
    const { logFile } = getWebPaths();
    let fd = -1;
    // Another test may get the same number next, so compare the file behind it.
    const holdsLog = () => {
      try {
        return fstatSync(fd).ino === statSync(logFile).ino;
      } catch {
        return false;
      }
    };
    let heldAtStart = false;
    spawn.mockImplementation((_cmd, _args, options) => {
      fd = options.stdio[1];
      heldAtStart = holdsLog();
      throw new Error('no process');
    });
    await expect(createWebSubsystem({ port: 4567 }).start()).rejects.toThrow('no process');
    expect(heldAtStart).toBe(true);
    expect(holdsLog()).toBe(false);
  });

  it('tells Studio its own address', async () => {
    expect(webOrigin('127.0.0.1', 3456)).toBe('http://127.0.0.1:3456');
    expect(webOrigin('::1', 3456)).toBe('http://[::1]:3456');
    stubStudio();
    vi.stubEnv('ORIGIN', 'https://ambient.example');
    spawn.mockImplementation(() => {
      throw new Error('stopped before spawn');
    });
    await expect(createWebSubsystem({ host: '::1', port: 4567 }).start()).rejects.toThrow(
      'stopped before spawn',
    );
    expect(spawn.mock.calls[0]?.[2]).toMatchObject({ env: { ORIGIN: 'http://[::1]:4567' } });
    // A name may stand for ::1 and 127.0.0.1; Studio binds and prints one of them.
    await expect(createWebSubsystem({ host: 'localhost', port: 4567 }).start()).rejects.toThrow();
    expect(spawn.mock.calls[1]?.[2]).toMatchObject({
      env: { HOST: '127.0.0.1', ORIGIN: 'http://127.0.0.1:4567' },
    });
  });

  describe('start', () => {
    let server: Server;
    let port: number;
    let answer: string | undefined;
    const child = {
      pid: 999_999_999,
      exitCode: null as number | null,
      signalCode: null,
      unref: vi.fn(),
    };
    const kill = vi.fn();

    beforeEach(async () => {
      stubStudio();
      child.exitCode = null;
      kill.mockReset();
      // Stands for whatever holds the port.
      server = createServer((_req, res) => res.end(JSON.stringify({ ok: true, run: answer })));
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      port = (server.address() as AddressInfo).port;
    });
    afterEach(() => {
      vi.restoreAllMocks();
      server.close();
    });

    it('leaves a live foreign PID alone even when the Studio on the port still answers', async () => {
      answer = 'this-studio';
      writeFileSync(join(home, 'web-server.pid'), String(process.pid));
      writeFileSync(
        join(home, 'web-server.json'),
        JSON.stringify({ port, run: answer, pid: child.pid }),
      );
      expect(await findRunningStudio()).toBeUndefined();
      writeFileSync(join(home, 'web-server.json'), JSON.stringify({ port, run: 'another-run' }));
      expect(await findRunningStudio()).toBeUndefined();
    });

    it('takes a live PID for Studio only when Studio answers with its run value', async () => {
      vi.spyOn(process, 'kill').mockReturnValue(true); // every PID is alive
      spawn.mockImplementation((_cmd, _args, options) => {
        answer = options.env.CLEO_STUDIO_RUN;
        return { ...child, kill };
      });
      await createWebSubsystem({ port }).start();
      await createWebSubsystem({ port }).start();
      expect(spawn).toHaveBeenCalledOnce();
      expect(await findRunningStudio()).toMatchObject({ pid: child.pid, port });
      // The PID now belongs to another program, and another server has the port.
      for (const other of ['another run', undefined]) {
        answer = other;
        expect(await findRunningStudio()).toBeUndefined();
      }
      drainWarnings();
      await createWebSubsystem({ port }).start();
      expect(spawn).toHaveBeenCalledTimes(2);
      // The file names the new process now, so the user is told the old PID.
      expect(drainWarnings()).toMatchObject([
        { code: 'W_STUDIO_REPLACED', message: expect.stringContaining(`Process ${child.pid} `) },
      ]);
    });

    it('asks a Studio that gives no answer again, and forgets one that is gone by then', async () => {
      let alive = true;
      const signal = vi.spyOn(process, 'kill').mockImplementation(() => {
        if (!alive) throw new Error('ESRCH');
        return true;
      });
      writeFileSync(join(home, 'web-server.pid'), '4242');
      writeFileSync(join(home, 'web-server.json'), JSON.stringify({ port, run: 'own' }));
      let asked = 0;
      server.on('request', () => {
        asked++;
      });
      answer = undefined;
      setTimeout(() => {
        answer = 'own';
      }, 200);
      expect(await findRunningStudio()).toMatchObject({ pid: 4242 });
      expect(asked).toBe(2);
      asked = 0;
      answer = undefined;
      expect(await findRunningStudio()).toBeUndefined();
      expect(asked).toBe(3);

      setTimeout(() => {
        alive = false;
      }, 200);
      const pidFile = join(home, 'web-server.pid');
      await createWebSubsystem({ port }).shutdown({
        pid: 4242,
        pidFile,
        logFile: '',
        port,
        host: '127.0.0.1',
      });
      expect(existsSync(pidFile)).toBe(false);
      expect(signal.mock.calls.filter(([, name]) => name !== 0)).toEqual([]);
    });

    it('reports only a Studio that answers as running', async () => {
      vi.spyOn(process, 'kill').mockReturnValue(true);
      writeFileSync(join(home, 'web-server.pid'), '4242');
      writeFileSync(join(home, 'web-server.json'), JSON.stringify({ port, run: 'own' }));
      const command = (webCommand.subCommands as Record<string, CommandDef>)['status'];
      const status = async () => {
        let text = '';
        const out = [process.stdout, process.stderr].map((stream) =>
          vi.spyOn(stream, 'write').mockImplementation((chunk) => {
            text += String(chunk);
            return true;
          }),
        );
        try {
          await command?.run?.({ args: { _: [] }, rawArgs: [], cmd: command });
        } finally {
          for (const spy of out) spy.mockRestore();
        }
        return text;
      };
      answer = 'own';
      expect(await status()).toMatch(/"running":\s*true/);
      answer = 'another run';
      const text = await status();
      expect(text).toMatch(/"running":\s*false/);
      expect(text).toContain('Process 4242 ');
      if (process.platform !== 'win32') expect(text).toMatch(/ps -p 4242 .*kill -9 4242/);
    });

    it('stops its own Studio, and never signals a PID it does not know', async () => {
      let alive = true;
      const signal = vi.spyOn(process, 'kill').mockImplementation((_pid, sent) => {
        if (sent === 'SIGTERM') alive = false;
        else if (!alive) throw new Error('ESRCH');
        return true;
      });
      const sent = () => signal.mock.calls.filter(([, name]) => name !== 0);
      spawn.mockImplementation((_cmd, _args, options) => {
        answer = options.env.CLEO_STUDIO_RUN;
        return { ...child, kill };
      });
      await createWebSubsystem({ port }).start();
      const own = answer;
      const printed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('exit');
      });
      const run = (name: 'stop' | 'restart') => {
        const command = (webCommand.subCommands as Record<string, CommandDef>)[name];
        const args = { _: [], port: String(port), host: '127.0.0.1' };
        return command?.run?.({ args, rawArgs: [], cmd: command });
      };
      for (const other of ['another run', undefined]) {
        answer = other;
        for (const name of ['stop', 'restart'] as const) {
          printed.mockClear();
          await expect(run(name), name).rejects.toThrow('exit');
          expect(String(printed.mock.calls[0]?.[0])).toContain(`Process ${child.pid}`);
        }
      }
      expect(sent()).toEqual([]);
      expect(spawn).toHaveBeenCalledOnce();
      expect(existsSync(join(home, 'web-server.pid'))).toBe(true);

      answer = own;
      await run('stop');
      expect(sent()).toEqual([[child.pid, 'SIGTERM']]);
      expect(existsSync(join(home, 'web-server.pid'))).toBe(false);
    });

    it('keeps the files of a silent server when the start beside it fails', async () => {
      vi.spyOn(process, 'kill').mockReturnValue(true);
      const old = { 'web-server.pid': '4242', 'web-server.json': JSON.stringify({ port }) };
      for (const [name, text] of Object.entries(old)) writeFileSync(join(home, name), text);
      answer = undefined;
      child.exitCode = 1;
      spawn.mockReturnValue(Object.assign(child, { kill }));
      await expect(createWebSubsystem({ port }).start()).rejects.toThrow('Another program');
      for (const [name, text] of Object.entries(old))
        expect(readFileSync(join(home, name), 'utf8'), name).toBe(text);
    });

    it('keeps the files of a silent server when nothing new was started', async () => {
      vi.spyOn(process, 'kill').mockReturnValue(true);
      const old = { 'web-server.pid': '4242', 'web-server.json': JSON.stringify({ port: 4567 }) };
      for (const [name, text] of Object.entries(old)) writeFileSync(join(home, name), text);
      const kept = () => {
        for (const [name, text] of Object.entries(old))
          expect(readFileSync(join(home, name), 'utf8'), name).toBe(text);
      };
      spawn.mockImplementation(() => {
        throw new Error('no process');
      });
      await expect(createWebSubsystem({ port }).start()).rejects.toThrow('no process');
      kept();

      // A source checkout without a built Studio, and no pnpm to build it.
      const checkout = join(home, 'checkout');
      const cli = join(checkout, 'packages/cleo/src/cli/web-subsystem.ts');
      for (const file of [
        cli,
        join(checkout, 'pnpm-workspace.yaml'),
        join(checkout, 'build.mjs'),
        join(checkout, 'packages/studio/package.json'),
        join(checkout, 'packages/studio/src/app.html'),
      ]) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, '');
      }
      vi.stubEnv('CLEO_STUDIO_DIR', '');
      vi.stubEnv('PATH', home);
      spawn.mockClear();
      await expect(createWebSubsystem({ port }, pathToFileURL(cli).href).start()).rejects.toThrow(
        'Studio build failed',
      );
      expect(spawn).not.toHaveBeenCalled();
      kept();
    });

    it('succeeds when the process it started answers', async () => {
      spawn.mockImplementation((_cmd, _args, options) => {
        answer = options.env.CLEO_STUDIO_RUN;
        return { ...child, kill };
      });
      await expect(createWebSubsystem({ port }).start()).resolves.toMatchObject({ port });
      expect(kill).not.toHaveBeenCalled();
    });

    it('fails when its process stopped and another server answers on the port', async () => {
      answer = undefined;
      spawn.mockReturnValue(Object.assign(child, { kill }));
      setTimeout(() => {
        child.exitCode = 1;
      }, 100);
      await expect(createWebSubsystem({ port }).start()).rejects.toThrow(
        `Another program may use port ${port}`,
      );
      expect(existsSync(join(home, 'web-server.pid'))).toBe(false);
    });
  });

  it('refuses a host that stands for every address', async () => {
    for (const host of ['0.0.0.0', '0', '::', '::0', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0', ''])
      expect(() => refuseWildcardHost(host), host).toThrow(/Give the address you will open/);
    for (const host of ['127.0.0.1', 'localhost', '::1', '192.168.1.20', 'studio.lan'])
      expect(() => refuseWildcardHost(host), host).not.toThrow();
    await expect(createWebSubsystem({ host: '0.0.0.0' }).start()).rejects.toThrow(
      /Give the address you will open/,
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it('starts a daemon for plain cleo web inside a project only', async () => {
    spawn.mockReturnValue({ on: () => undefined, unref: () => undefined }); // the browser
    spawnGateway.mockReset().mockResolvedValue({ reachable: true, spawned: true });
    for (const name of ['CLEO_ROOT', 'CLEO_PROJECT_ROOT', 'CLEO_DIR']) vi.stubEnv(name, undefined);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(home);
    let text = '';
    const out = [process.stdout, process.stderr].map((stream) =>
      vi.spyOn(stream, 'write').mockImplementation((chunk) => {
        text += String(chunk);
        return true;
      }),
    );
    const command = webCommand as CommandDef;
    const web = () => command.run?.({ args: { _: [], port: '1' }, rawArgs: [], cmd: command });
    try {
      await web();
      expect(spawnGateway).not.toHaveBeenCalled();
      expect(text).toContain('this folder is in no CLEO project');
      vi.stubEnv('CLEO_ROOT', home);
      await web();
      expect(spawnGateway).toHaveBeenCalledOnce();
    } finally {
      for (const spy of [cwd, ...out]) spy.mockRestore();
    }
  });

  it('warns once about a host that other machines can reach', () => {
    drainWarnings();
    for (const host of ['127.0.0.1', 'localhost', '::1', '127.0.0.2'])
      warnUnencryptedHost(host, 'the gateway token');
    expect(drainWarnings() ?? []).toEqual([]);
    warnUnencryptedHost('0.0.0.0', 'the gateway token');
    expect(drainWarnings()).toMatchObject([{ code: 'W_UNENCRYPTED_HOST' }]);
  });
});
