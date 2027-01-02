/**
 * The start gate ends by itself and confirms its signal (T16856). Real processes.
 *
 * @task T16856
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeSpawnProvider } from '../../claude-code/spawn.js';
import { CodexSpawnProvider } from '../../codex/spawn.js';
import { createSpawnExecGate } from '../signing-env.js';

describe.skipIf(process.platform === 'win32')('start gate (T16856)', () => {
  let root: string;
  let child: ChildProcess | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cleo-start-gate-'));
  });
  afterEach(() => {
    child?.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  });

  function launch(looks?: { fast: number; slow: number }) {
    const dir = mkdtempSync(join(root, 'gate-'));
    const ran = join(root, 'ran');
    const scratch = {
      allocate: () => dir,
      release: (d: string) => rmSync(d, { recursive: true, force: true }),
    };
    const gate = createSpawnExecGate('/bin/sh', ['-c', `echo ran > '${ran}'`], scratch, looks);
    child = spawn(gate.command, gate.args, { stdio: 'ignore' });
    const ended = new Promise<number | null>((resolve) => child?.once('exit', resolve));
    return { dir, ran, gate, ended };
  }

  it.each(['abort', 'folder gone'])('ends without the harness: %s', async (how) => {
    const { dir, ran, ended } = launch();
    if (how === 'abort') writeFileSync(join(dir, 'release.abort'), '1');
    else rmSync(dir, { recursive: true });
    expect(await ended).toBe(75);
    expect(existsSync(ran)).toBe(false);
  });

  it('follows the abort when both signals are there', async () => {
    const { dir, ran, ended } = launch();
    child?.kill('SIGSTOP');
    writeFileSync(join(dir, 'release'), '1');
    writeFileSync(join(dir, 'release.abort'), '1');
    child?.kill('SIGCONT');
    expect(await ended).toBe(75);
    expect(existsSync(ran)).toBe(false);
  });

  it('looks less often after a while, still follows the signal, and ends when forgotten', async () => {
    const late = launch({ fast: 2, slow: 60 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await late.gate.release();
    expect(await late.ended).toBe(0);

    rmSync(late.ran);
    const forgotten = launch({ fast: 2, slow: 1 });
    expect(await forgotten.ended).toBe(75);
    expect(existsSync(forgotten.ran)).toBe(false);
  });

  it('takes the signal back only after the process confirmed it', async () => {
    const { dir, ran, gate, ended } = launch();
    // Stopped, as on a machine that gives it no time for a while.
    child?.kill('SIGSTOP');
    const released = gate.release();
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(existsSync(join(dir, 'release'))).toBe(true);
    child?.kill('SIGCONT');
    await released;
    expect(await ended).toBe(0);
    expect(existsSync(ran)).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it('fails the start when nothing confirms it', async () => {
    const { gate } = launch();
    child?.kill('SIGKILL');
    await expect(gate.release()).rejects.toThrow('did not go on');
  }, 20_000);

  it('is declared by the adapters that have it', () => {
    expect(new ClaudeCodeSpawnProvider().startGate).toBe(true);
    expect(new CodexSpawnProvider().startGate).toBe(true);
  });
});
