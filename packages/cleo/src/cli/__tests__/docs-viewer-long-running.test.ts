/**
 * T15156 — `cleo docs viewer start` / `cleo docs serve` serve until stopped.
 *
 * The viewer binds in the CLI process. A handler that returned after binding
 * let the CLI tear down and arm its 3 s exit backstop, which killed the server
 * ("event loop still alive 3000ms after teardown"). The handlers now await
 * {@link waitForViewerStop}, so the backstop is armed only after the server
 * has closed on SIGTERM / SIGINT. Short commands keep the backstop unchanged.
 *
 * @task T15156
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_DIST = resolve(__dirname, '..', '..', '..', 'dist', 'cli', 'index.js');
const CLI_DIST_AVAILABLE = existsSync(CLI_DIST);

/** Longer than the exit backstop's 3 s grace, with slack for a loaded runner. */
const HOLD_MS = 5_000;

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe.skipIf(!CLI_DIST_AVAILABLE)('docs viewer long-running mode (T15156)', () => {
  it.each([
    ['docs', 'viewer', 'start'],
    ['docs', 'serve'],
  ])('%s %s %s serves past the exit backstop and stops on SIGTERM', async (...command) => {
    const home = mkdtempSync(join(tmpdir(), 'cleo-t15156-'));
    homes.push(home);
    const child = spawn(
      process.execPath,
      [CLI_DIST, ...command, '--port', '7801', '--end-port', '7899'],
      {
        env: { ...process.env, CLEO_HOME: home, CLEO_STEWARD_UNIT_DISABLE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
      child.once('exit', (code, signal) => done({ code, signal })),
    );

    await new Promise((r) => setTimeout(r, HOLD_MS));
    expect(child.exitCode, stderr).toBeNull();

    const envelope = JSON.parse(stdout) as { data: { port: number; pidFile: string } };
    const res = await fetch(`http://127.0.0.1:${envelope.data.port}/`);
    expect(res.status).toBe(200);
    await res.arrayBuffer();

    child.kill('SIGTERM');
    const { code, signal } = await exited;
    expect({ code, signal }).toEqual({ code: 0, signal: null });
    expect(stderr).not.toMatch(/event loop still alive/);
    expect(existsSync(envelope.data.pidFile)).toBe(false);
  }, 30_000);
});
