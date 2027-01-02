/**
 * T15932: a writer lease left by a killed process is replaced at once, one whose
 * pid now belongs to another process is reclaimed, and a live holder keeps its
 * lease. Holders, contenders and pid owners are real processes.
 *
 * @task T15932
 */

import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveWorkspaceSource } from '../../../../../vitest-workspace-resolver.js';
import { probePidLiveness } from '../pid-alive.js';
import {
  _resetWriterLeaseStateForTest,
  _setNativeDbResolverForTest,
  acquireWriterLease,
  failOnLeaseRefusal,
  LeaseUnavailableError,
  withColdOpenLease,
} from '../writer-lease.js';

const HERE = dirname(fileURLToPath(import.meta.url));

/** A process holding (`hold`) or racing for (`race`) the cold-open lease of argv[3]. */
const CHILD = `
  import { DatabaseSync } from 'node:sqlite';
  import { withColdOpenLease } from '../writer-lease.ts';
  process.title = 'worker'; // a rewritten title must not hide that this is Node
  const [, , mode, path, ttl, busyMs] = process.argv;
  const db = new DatabaseSync(path, { timeout: 30000 });
  const next = () => new Promise((go) => process.once('message', go));
  if (mode === 'race') { process.send('ready'); await next(); }
  try {
    await withColdOpenLease('project', db, async (lease) => {
      process.send({ held: true });
      const until = Date.now() + Number(busyMs);
      while (Date.now() < until); // a synchronous migration: no heartbeat, no event loop
      await next();
      lease.assertHeld();
    }, { ttlMs: Number(ttl) });
    process.send({ kept: true });
  } catch (error) {
    process.send({ refused: error.codeName ?? String(error) });
  }
  process.disconnect();
`;

interface Row {
  holder_id: string;
  holder_pid: number;
  epoch: number;
}

let scratch: string;
let child: string;
let dbPath: string;
let db: DatabaseSync;
let running: ChildProcess[] = [];

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'cleo-dead-lease-'));
  child = join(scratch, 'child.mjs');
  await build({
    stdin: { contents: CHILD, resolveDir: HERE, loader: 'js' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: child,
    logLevel: 'error',
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
    plugins: [
      {
        name: 'workspace-source',
        setup(b) {
          b.onResolve({ filter: /^@cleocode\// }, ({ path }) => {
            const source = resolveWorkspaceSource(path, new Set([path.split('/')[1] ?? '']));
            return source ? { path: source } : { path, external: true };
          });
          b.onResolve({ filter: /^[^./]/ }, ({ path, kind }) =>
            kind === 'dynamic-import' ? { path, external: true } : undefined,
          );
        },
      },
    ],
  });
}, 60_000);

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

beforeEach(async () => {
  const dir = mkdtempSync(join(scratch, 'store-'));
  mkdirSync(dir, { recursive: true });
  dbPath = join(dir, 'cleo.db');
  db = new DatabaseSync(dbPath, { timeout: 30_000 });
  db.exec('PRAGMA journal_mode = WAL');
  _resetWriterLeaseStateForTest();
  // `require` turns an expired wait into an error instead of an unleased run.
  process.env['CLEO_WRITER_LEASE_MODE'] = 'require';
  await withColdOpenLease('project', db, async () => undefined);
  _setNativeDbResolverForTest(async () => db);
});

afterEach(async () => {
  vi.restoreAllMocks();
  _resetWriterLeaseStateForTest();
  delete process.env['CLEO_WRITER_LEASE_MODE'];
  await Promise.all(running.map(kill));
  running = [];
  db.close();
});

const row = (): Row =>
  db
    .prepare('SELECT holder_id, holder_pid, epoch FROM _writer_leases WHERE active = 1')
    .get() as unknown as Row;

async function kill(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const gone = once(proc, 'exit');
  proc.kill('SIGKILL');
  await gone;
}

function start(mode: 'hold' | 'race', ttlMs = 60_000, busyMs = 0): ChildProcess {
  const proc = spawn(process.execPath, [child, mode, dbPath, String(ttlMs), String(busyMs)], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  running.push(proc);
  return proc;
}

const message = (proc: ChildProcess): Promise<unknown> =>
  Promise.race([
    once(proc, 'message').then(([value]) => value),
    once(proc, 'exit').then(() => Promise.reject(new Error('child exited without answering'))),
  ]);

async function holder(ttlMs?: number, busyMs?: number): Promise<ChildProcess> {
  const proc = start('hold', ttlMs, busyMs);
  expect(await message(proc)).toEqual({ held: true });
  expect(row().holder_pid).toBe(proc.pid);
  return proc;
}

/** An unrelated live process of this user. */
function stranger(): number {
  const proc = spawn('sleep', ['120'], { stdio: 'ignore' });
  running.push(proc);
  return proc.pid as number;
}

/** A process of another user: signal 0 answers EPERM. */
function foreignUserPid(): number | undefined {
  const pids = execFileSync('ps', ['-axo', 'pid='], { encoding: 'utf8' }).trim().split(/\s+/);
  return pids.map(Number).find((pid) => {
    if (pid <= 1) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  });
}

/** The kernel gave the dead holder's pid to `pid`. */
function reusePid(pid: number): void {
  const id = row().holder_id.replace(/^pid-\d+/, `pid-${pid}`);
  db.prepare('UPDATE _writer_leases SET holder_id = ?, holder_pid = ? WHERE active = 1').run(
    id,
    pid,
  );
}

const setId = (pattern: RegExp, to: string): void => {
  const id = row().holder_id;
  expect(id).toMatch(pattern);
  db.prepare('UPDATE _writer_leases SET holder_id = ? WHERE active = 1').run(
    id.replace(pattern, to),
  );
};

/** Move the row's own clock readings, as a wall-clock step under a running holder does. */
const shiftTimes = (ms: number): void => {
  db.prepare(
    'UPDATE _writer_leases SET acquired_at = acquired_at + ?, heartbeat_at = heartbeat_at + ? WHERE active = 1',
  ).run(ms, ms);
};

const claim = (ttlMs = 60_000): Promise<number> =>
  withColdOpenLease('project', db, async () => row().epoch, { ttlMs });

const expectKept = async (): Promise<void> => {
  const before = row();
  await expect(claim(1_000)).rejects.toBeInstanceOf(LeaseUnavailableError);
  expect(row()).toEqual(before);
};

describe.skipIf(process.platform === 'win32')('T15932: dead and reused lease holders', () => {
  it('replaces a SIGKILLed cold-open holder without waiting for its TTL', async () => {
    const dead = await holder();
    const { epoch } = row();
    await kill(dead);
    const begun = performance.now();
    expect(await claim()).toBe(epoch + 1);
    expect(performance.now() - begun).toBeLessThan(5_000);
  });

  it('gives a write lease at once after its holder was SIGKILLed', async () => {
    const dead = await holder();
    const { epoch } = row();
    await kill(dead);
    const begun = performance.now();
    const lease = await acquireWriterLease('project', 'tasks');
    expect(performance.now() - begun).toBeLessThan(5_000);
    expect(lease.epoch).toBe(epoch + 1);
    await lease.release();
  });

  it('reclaims a lease whose pid now belongs to an unrelated live process', async () => {
    const dead = await holder();
    const { epoch } = row();
    await kill(dead);
    await sleep(3_500); // past the 1 s resolution of ps and its margin
    const pid = stranger();
    reusePid(pid);
    expect(await claim()).toBe(epoch + 1);
    expect(probePidLiveness(pid)).toBe('alive');
  });

  it('reclaims a lease from before a restart whose pid answers EPERM', async (ctx) => {
    const pid = foreignUserPid();
    if (pid === undefined) return ctx.skip('no process of another user (running as root)');
    const dead = await holder();
    const { epoch } = row();
    await kill(dead);
    reusePid(pid);
    shiftTimes(-86_400_000);
    // Before the restart: another Linux boot, or a start before every process of this one.
    if (process.platform === 'linux') setId(/@[0-9a-f]+/, '@0123456789ab');
    else setId(/\d+$/, '1');
    expect(await claim()).toBe(epoch + 1);
  });

  it('reclaims a long-silent lease of an older CLEO whose pid was reused', async () => {
    const dead = await holder();
    const { epoch } = row();
    await kill(dead);
    reusePid(stranger());
    setId(/@.*$/, '');
    shiftTimes(-2 * 3_600_000);
    expect(await claim()).toBe(epoch + 1);
  });

  it('keeps the lease of a paused older CLEO whose clock was behind when it was granted', async () => {
    const live = await holder();
    const id = row().holder_id;
    setId(/@.*$/, '');
    shiftTimes(-2 * 3_600_000);
    live.kill('SIGSTOP');
    await expectKept();
    db.prepare('UPDATE _writer_leases SET holder_id = ? WHERE active = 1').run(id);
    live.kill('SIGCONT');
    live.send('done');
    expect(await message(live)).toEqual({ kept: true });
  });

  it('never takes the lease of a live holder that is silent past its TTL', async () => {
    const live = await holder(300, 2_500);
    await sleep(600);
    await expectKept();
    live.send('done');
    expect(await message(live)).toEqual({ kept: true });
  });

  it.each([
    -86_400_000, 86_400_000,
  ])('keeps a live holder after a clock step (%i ms)', async (step) => {
    const live = await holder();
    shiftTimes(step);
    await expectKept();
    live.send('done');
    expect(await message(live)).toEqual({ kept: true });
  });

  it('waits for one holder once per process and names it in the refusal', async () => {
    const live = await holder();
    await expectKept();
    const begun = performance.now();
    const refusal = await claim(1_000).catch((error: unknown) => error);
    expect(refusal).toMatchObject({
      codeName: 'E_LEASE_UNAVAILABLE',
      fix: expect.stringMatching(new RegExp(`could not prove.*[Ww]ait.*retry.*ps -p ${live.pid}`)),
    });
    // The pid may be an unrelated program, so the fix never suggests ending it.
    expect((refusal as LeaseUnavailableError).fix).not.toMatch(/\b(stop|kill|terminate|quit)\b/i);
    expect(performance.now() - begun).toBeLessThan(500);
  });

  it('keeps the lease when liveness cannot be determined', async () => {
    const dead = await holder();
    await kill(dead);
    shiftTimes(-86_400_000);
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('unknown'), { code: 'EINVAL' });
    });
    await expectKept();
  });

  it('waits out the TTL of a holder in another pid namespace, whose pid proves nothing here', async () => {
    const dead = await holder();
    const { epoch } = row();
    await kill(dead);
    setId(/\.\d+\.(\d+)$/, '.987654321.$1');
    // 2 s before its TTL, with a 1 s window of our own: the wait outlasts the TTL.
    shiftTimes(-58_000);
    const begun = performance.now();
    expect(await claim(1_000)).toBe(epoch + 1);
    expect(performance.now() - begun).toBeGreaterThan(1_000);
  });

  it('replaces a SIGKILLed 2026.12.19 holder with its 60 s TTL, at default settings', async () => {
    const dead = await holder();
    const { epoch } = row();
    await kill(dead);
    setId(/@.*$/, ''); // 2026.12.19 writes `pid-<pid>:<lane>:<8 hex>`
    expect(row().holder_id).toMatch(/^pid-\d+:tasks:[0-9a-f]{8}$/);
    // Nothing ties that pid to this host, so the TTL decides: leave more of it than
    // the 30 s window, which is where the first read gave up.
    shiftTimes(-26_000);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const begun = performance.now();
    expect(await withColdOpenLease('project', db, async () => row().epoch)).toBe(epoch + 1);
    const elapsed = performance.now() - begun;
    expect(elapsed).toBeGreaterThan(30_000);
    expect(elapsed).toBeLessThan(40_000);
    const lines = stderr.mock.calls
      .map(([text]) => String(text))
      .filter((t) => t.startsWith('[cleo] Waiting'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/Longest wait: \d+ s\. It is safe to interrupt/);
  }, 60_000);

  it('keeps the renewed lease of an older CLEO in a container, whose pid is not known here', async () => {
    const live = await holder(2_000);
    const pid = live.pid as number;
    const id = row().holder_id;
    const gone = spawn('sleep', ['120'], { stdio: 'ignore' });
    await kill(gone);
    setId(/@.*$/, '');
    reusePid(gone.pid as number);
    const renewal = setInterval(() => {
      db.prepare('UPDATE _writer_leases SET heartbeat_at = ? WHERE active = 1').run(Date.now());
    }, 200);
    try {
      await expectKept();
    } finally {
      clearInterval(renewal);
    }
    db.prepare('UPDATE _writer_leases SET holder_id = ?, holder_pid = ? WHERE active = 1').run(
      id,
      pid,
    );
    live.send('done');
    expect(await message(live)).toEqual({ kept: true });
  });

  it('fails a composite read that went on without a refused section', async () => {
    await holder();
    const read = async (): Promise<string> => {
      await claim(300).catch(() => undefined);
      return 'an answer without that section';
    };
    await expect(failOnLeaseRefusal(read)).rejects.toMatchObject({
      codeName: 'E_LEASE_UNAVAILABLE',
    });
    // A caller that swallows the inner failure still fails.
    const outer = async (): Promise<string> => {
      await failOnLeaseRefusal(read).catch(() => undefined);
      return 'complete?';
    };
    await expect(failOnLeaseRefusal(outer)).rejects.toBeInstanceOf(LeaseUnavailableError);
    expect(await failOnLeaseRefusal(async () => 'complete')).toBe('complete');
  });

  it('gives one of two racing processes the dead lease, and the fence refuses the old holder', async () => {
    const old = await holder();
    const { epoch } = row();
    const dead = spawn('sleep', ['120'], { stdio: 'ignore' });
    await kill(dead);
    const racers = [start('race', 1_500), start('race', 1_500)];
    await Promise.all(racers.map(message));
    // The old holder still runs, so its next check meets the fence.
    reusePid(dead.pid as number);
    const answers = racers.map(message);
    for (const racer of racers) racer.send('go');
    const results = await Promise.all(answers);
    expect(results).toContainEqual({ held: true });
    expect(results).toContainEqual({ refused: 'E_LEASE_UNAVAILABLE' });
    expect(row().epoch).toBe(epoch + 1);
    old.send('done');
    expect(await message(old)).toEqual({ refused: 'E_LEASE_UNAVAILABLE' });
  });
});
