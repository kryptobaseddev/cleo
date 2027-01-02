#!/usr/bin/env node
/**
 * T15943. On a Mac with a local Docker daemon, after building the candidate:
 * node scripts/legacy-writer-mount.mjs /path/to/installed/@cleocode/cleo [candidate-core-dist]
 *
 * The package must be the npm install of 2026.12.19, with its dependencies.
 * Preload the Node image below. No network, project database or daemon is used
 * by either CLEO. A PID visible on both hosts invalidates the experiment.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const image = 'node@sha256:3b764117159bda01d2396391e7789b6a9106af9729cfd001ef55e98557868310';
process.env.CLEO_WRITER_LEASE_MODE = 'require';

function fixture(dir) {
  // db-open-allowed: only the generated mount, never a CLEO store (T15943)
  return new DatabaseSync(join(dir, 'fixture.sqlite'), { timeout: 3000 });
}

// Signal readiness from inside the old guard. Do not release until the other
// process has actually enqueued. Sleeping for a fixed time can pass on a slow Mac.
async function hold() {
  assert.equal(process.platform, 'linux');
  const { withColdOpenLease } = await import(
    '/old/node_modules/@cleocode/core/dist/store/writer-lease.js'
  );
  const db = fixture('/fixture');
  try {
    await withColdOpenLease('project', db, async (guard) => {
      guard.assertHeld();
      const queued = db.prepare('SELECT holder_id FROM main._writer_queue LIMIT 1');
      process.stdout.write(process.pid + '\n');
      const deadline = performance.now() + 10_000;
      let waiter = queued.get();
      while (!waiter) {
        assert(performance.now() < deadline, 'No waiter observed');
        await delay(25);
        guard.assertHeld();
        waiter = queued.get();
      }
      guard.assertHeld();
      writeFileSync('/fixture/releasing', waiter.holder_id, { flag: 'wx' });
    });
  } finally {
    db.close();
  }
}

async function contend(dir, legacy, withColdOpenLease) {
  const child = spawn(
    'docker',
    [
      'run',
      '--rm',
      '--init',
      '--pull=never',
      '--network=none',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--user',
      process.getuid() + ':' + process.getgid(),
      '--tmpfs',
      '/tmp:rw,nosuid,size=96m',
      '-e',
      'HOME=/tmp',
      '-e',
      'CLEO_HOME=/tmp/cleo',
      '-v',
      legacy + ':/old:ro',
      '-v',
      import.meta.filename + ':/probe.mjs:ro',
      '-v',
      dir + ':/fixture:rw',
      image,
      'node',
      '/probe.mjs',
    ],
    { stdio: ['ignore', 'pipe', 'inherit'], timeout: 30_000 },
  );
  let exit;
  const closed = once(child, 'close').catch((error) => error);
  const lines = createInterface({ input: child.stdout });
  const db = fixture(dir);
  try {
    const pid = Number((await lines[Symbol.asyncIterator]().next()).value);
    assert(Number.isSafeInteger(pid) && pid > 1, 'Missing live Linux writer');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    const active = db.prepare('SELECT * FROM main._writer_leases WHERE active = 1');
    const before = active.get();
    assert.equal(before.holder_pid, pid);
    assert.match(before.holder_id, /^pid-\d+:tasks:[0-9a-f]{8}$/);
    assert.equal(before.ttl_ms, 60_000);
    await withColdOpenLease('project', db, async (guard) => {
      guard.assertHeld();
      const after = active.get();
      const release = join(dir, 'releasing');
      assert(existsSync(release), 'Acquired before the live Linux holder agreed to release');
      assert.equal(readFileSync(release, 'utf8'), after.holder_id);
      assert.equal(after.holder_pid, process.pid);
      assert.equal(after.epoch, before.epoch + 1);
    });
  } finally {
    db.close();
    lines.close();
    exit = await closed;
  }
  if (exit instanceof Error) throw exit;
  assert.equal(child.exitCode, 0, 'The legacy writer lost its fence or failed to exit');
}

if (import.meta.filename === '/probe.mjs' && process.platform === 'linux') {
  await hold();
} else {
  assert.equal(process.platform, 'darwin');
  const legacy = realpathSync(process.argv[2]);
  const pkg = JSON.parse(readFileSync(join(legacy, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@cleocode/cleo');
  assert.equal(pkg.version, '2026.12.19');
  const core = realpathSync(process.argv[3] ?? join(import.meta.dirname, '../packages/core/dist'));
  const { allocateScratch, releaseScratch } = await import(pathToFileURL(join(core, 'paths.js')));
  const { withColdOpenLease } = await import(pathToFileURL(join(core, 'store/writer-lease.js')));
  const dir = allocateScratch({ owner: 'cleo-lease', purpose: 'foreign-writer' });
  try {
    await contend(realpathSync(dir), legacy, withColdOpenLease);
    process.stdout.write(
      'Legacy writer retained the lease until the Mac queued and acquired it once.\n',
    );
  } finally {
    releaseScratch(dir);
  }
}
