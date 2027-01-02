/**
 * The watcher of a limited worker ends everything the worker started, and nothing else (T16869).
 * Real processes; the worker is a shell script.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WORKER_OUTPUT_FILES } from '@cleocode/contracts/spawn.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSpawnExecGate } from '../signing-env.js';

const NODE = `'${process.execPath}'`;
const IDLE = "-e 'setTimeout(() => 0, 300000)'";

let out: string;
const kids = () => readFileSync(join(out, 'kids'), 'utf8').trim().split('\n').map(Number);
const ended = () => {
  const file = join(out, WORKER_OUTPUT_FILES.ended);
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Start a worker; `@note` in its script notes the process it started last. */
async function work(script: string, seconds: number, detached = true): Promise<ChildProcess> {
  const text = script.replaceAll('@note', () => `echo "$!" >> '${join(out, 'kids')}'`);
  const gate = createSpawnExecGate('/bin/sh', ['-c', text], undefined, undefined, { seconds, out });
  const child = spawn(gate.command, gate.args, { detached, stdio: 'ignore' });
  if (!detached) {
    writeFileSync(gate.args[3] ?? '', '1');
    return child;
  }
  await gate.release();
  return child;
}

describe.skipIf(process.platform === 'win32')('the watcher of a limited worker (T16869)', () => {
  beforeEach(() => {
    out = mkdtempSync(join(tmpdir(), 'cleo-worker-watch-'));
  });
  afterEach(() => {
    if (existsSync(join(out, 'kids')))
      for (const pid of kids())
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
    rmSync(out, { recursive: true, force: true });
  });

  it('ends at its time also what runs in groups of its own, and what follows no signal', async () => {
    await work(
      `set -m; sleep 300 & @note
(trap '' INT TERM; while :; do sleep 1; done) & @note
while :; do sleep 0.2; done`,
      2,
    );
    await vi.waitFor(() => expect(ended()).toBe('asked'), 40_000);
    expect(kids().map(alive)).toEqual([false, false]);
    expect(existsSync(join(out, WORKER_OUTPUT_FILES.overTime))).toBe(true);
  }, 60_000);

  it('goes on after the worker for what it left behind, whose parent is gone', async () => {
    await work(`set -m; (${NODE} ${IDLE} & @note); exit 0`, 6);
    await vi.waitFor(() => expect(kids()).toHaveLength(1), 5_000);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(kids().map(alive)).toEqual([true]);
    await vi.waitFor(() => expect(ended()).toBe('asked'), 40_000);
    expect(kids().map(alive)).toEqual([false]);
    // The worker itself was in time.
    expect(existsSync(join(out, WORKER_OUTPUT_FILES.overTime))).toBe(false);
  }, 60_000);

  it('ends all of it at once on demand', async () => {
    await work(`set -m; sleep 300 & @note\nexec sleep 300`, 600);
    await vi.waitFor(() => expect(kids()).toHaveLength(1), 5_000);
    writeFileSync(join(out, WORKER_OUTPUT_FILES.end), '');
    await vi.waitFor(() => expect(ended()).toBe('asked'), 40_000);
    expect(kids().map(alive)).toEqual([false]);
    expect(existsSync(join(out, WORKER_OUTPUT_FILES.overTime))).toBe(false);
  }, 60_000);

  it('leaves a service alone that is there for the whole computer, and what that starts', async () => {
    const service = join(out, 'daemon-entry.js');
    writeFileSync(
      service,
      `const c = require('node:child_process').spawn('sleep', ['300'], { stdio: 'ignore' });
require('node:fs').appendFileSync(${JSON.stringify(join(out, 'kids'))}, c.pid + '\\n'); setTimeout(() => 0, 300000);`,
    );
    await work(`set -m; ${NODE} '${service}' & @note\nwhile :; do sleep 0.2; done`, 3);
    await vi.waitFor(() => expect(ended()).toBe('asked'), 40_000);
    expect(kids().map(alive)).toEqual([true, true]);
  }, 60_000);

  it('starts no worker that could not be ended: one without a group of its own', async () => {
    const child = await work(`echo 1 >> '${join(out, 'kids')}'`, 60, false);
    const code = await new Promise((resolve) => child.once('exit', resolve));
    expect(code).toBe(75);
    expect(existsSync(join(out, 'kids'))).toBe(false);
  }, 30_000);
});
