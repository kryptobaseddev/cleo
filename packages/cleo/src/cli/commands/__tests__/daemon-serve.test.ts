/**
 * `cleo daemon serve` tells the user to restart older clients (T16144).
 *
 * @task T16144
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CommandDef, runCommand } from 'citty';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const serveGateway = vi.hoisted(() => vi.fn());
vi.mock(import('@cleocode/runtime/gateway'), async (importOriginal) => ({
  ...(await importOriginal()),
  serveGateway,
}));

import { daemonCommand } from '../daemon.js';

const NOTE =
  'Studio or cleo tui from an older version? Restart it: its saves are refused and it may not say so.\n';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cleo-daemon-serve-'));
  vi.stubEnv('CLEO_HOME', home);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it('prints the note about older clients once, on stderr only', async () => {
  const close = vi.fn(async () => undefined);
  serveGateway.mockResolvedValue({ host: '127.0.0.1', port: 7777, scope: 'project', close });
  // The command waits for a signal; here the handler runs at once and no signal is sent.
  const once = process.once.bind(process);
  vi.spyOn(process, 'once').mockImplementation((event, listener) => {
    if (event !== 'SIGTERM' && event !== 'SIGINT') return once(event, listener);
    if (event === 'SIGTERM') listener();
    return process;
  });
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((text) => out.push(String(text)) > 0);
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => err.push(String(text)) > 0);
  vi.spyOn(console, 'log').mockImplementation((text) => void out.push(String(text)));

  await runCommand(daemonCommand as CommandDef, { rawArgs: ['serve'] });

  expect(close).toHaveBeenCalledOnce();
  expect(err.filter((text) => text === NOTE)).toHaveLength(1);
  expect(out.join('')).toContain('HTTP gateway listening');
  expect(out.join('')).not.toContain('older version');
});
