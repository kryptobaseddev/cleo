/**
 * A daemon that refuses or is down never looks like success in the TUI (T16144).
 *
 * The real generated client runs against a real local server here; the other
 * dispatch tests replace the client.
 *
 * @task T16144
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runCockpit } from '../cockpit.js';
import { dispatchWorker } from '../dispatch.js';
import { subscribeOrchestrateEvents } from '../sse-client.js';

const REFUSAL = 'This CLEO daemon answers only programs that send its token.';
let server: Server;
let baseUrl: string;

describe('TUI and a gateway that refuses (T16144)', () => {
  beforeAll(async () => {
    vi.stubEnv('CLEO_HOME', join(tmpdir(), 'cleo-tui-no-home'));
    server = createServer((_req, res) =>
      res.writeHead(401, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          success: false,
          error: { code: 'E_HTTP_UNAUTHENTICATED', message: REFUSAL },
        }),
      ),
    );
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    server.close();
  });

  it('reports a 401 to a dispatch as a refusal', async () => {
    expect(await dispatchWorker(baseUrl, 'T1')).toEqual({
      ok: false,
      taskId: 'T1',
      code: 'E_SPAWN_REJECTED',
      message: REFUSAL,
    });
  });

  it('reports a closed port to a dispatch as unreachable', async () => {
    expect(await dispatchWorker('http://127.0.0.1:1', 'T1')).toMatchObject({
      ok: false,
      code: 'E_GATEWAY_UNREACHABLE',
    });
  });

  it('shows and changes nothing of a daemon that works on another project', async () => {
    const reason = 'This CLEO daemon works on /other.';
    const seen: unknown[] = [];
    const other = createServer((req, res) => {
      seen.push(req.headers['x-cleo-project']);
      res.writeHead(409, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          success: false,
          error: { code: 'E_HTTP_OTHER_PROJECT', message: reason },
        }),
      );
    });
    await new Promise<void>((done) => other.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
    vi.stubEnv('CLEO_ROOT', tmpdir());
    try {
      const lines: string[] = [];
      const result = await runCockpit({ baseUrl: url, once: true }, (line) => lines.push(line));
      expect(result).toMatchObject({ outcome: 'other-project', gatewayAutoStarted: false });
      expect(lines.join('\n')).toContain(reason);
      expect(lines.join('\n')).toContain('cleo daemon serve --port');
      expect(await dispatchWorker(url, 'T1')).toMatchObject({ ok: false, message: reason });
      const stream = await new Promise((done) =>
        subscribeOrchestrateEvents({ baseUrl: url }, { onFrame: done, onError: done }),
      );
      expect(stream).toBe('the daemon works on another project');
      // One list, one dispatch, one stream: no second try, and all name the project.
      expect(seen).toEqual(Array(3).fill(encodeURIComponent(tmpdir())));
    } finally {
      vi.stubEnv('CLEO_ROOT', undefined);
      other.close();
    }
  });

  it('starts no daemon outside a project', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'cleo-tui-outside-'));
    for (const name of ['CLEO_ROOT', 'CLEO_PROJECT_ROOT', 'CLEO_DIR']) vi.stubEnv(name, undefined);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(outside);
    try {
      const lines: string[] = [];
      const result = await runCockpit(
        {
          baseUrl: 'http://127.0.0.1:1',
          once: true,
          // A start that is tried all the same ends here, without a daemon.
          spawnOpts: { cliEntryPath: join(outside, 'missing.js'), waitTimeoutMs: 100 },
        },
        (line) => lines.push(line),
      );
      expect(result).toMatchObject({ outcome: 'daemon-down', gatewayAutoStarted: false });
      expect(lines.join('\n')).toContain('auto-start: not tried');
    } finally {
      cwd.mockRestore();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('prints the refusal instead of an empty board, and starts no daemon', async () => {
    const lines: string[] = [];
    const result = await runCockpit({ baseUrl, once: true }, (line) => lines.push(line));
    expect(result).toMatchObject({ outcome: 'daemon-refused', gatewayAutoStarted: false });
    expect(lines.join('\n')).toContain(REFUSAL);
  });
});
