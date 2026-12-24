#!/usr/bin/env node
/**
 * Profile a cold session-end replay from a generated backup (T15620).
 * Run via cleo run --wait --class test -- node scripts/bench/cold-recovery.mjs <built CLI package>
 * No project, session or task identifiers are inputs to the successor.
 * The caller's checkout, store and home are never used as fixtures.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, rmSync, statfsSync } from 'node:fs';
import { freemem, loadavg, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';
import { buildSandbox } from './hot-commands.mjs';
import { createScorecardSandbox, SYNTHETIC_FIXTURE_SPEC as spec } from './scorecard-fixture.mjs';

const cli = resolve(process.argv[2] ?? 'packages/cleo');
const command = promisify(execFile);
const action = 'Check the readiness endpoint before resuming the review.';
const holds = ['Wait for the reviewer', 'Keep the current lead in place'];
const phases = [];
const pressure = () => ({
  freeMemoryBytes: freemem(),
  availableMemoryBytes: process.availableMemory(),
  loadAverage: loadavg(),
  totalMemoryBytes: totalmem(),
});

// Sample only file metadata. Account for SQLite scratch files while they
// exist. Reflinks can share blocks, so report filesystem availability too.
function allocated(dir) {
  let bytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    try {
      bytes += entry.isDirectory() ? allocated(path) : lstatSync(path).blocks * 512;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return bytes;
}

async function measure(phase, root, run) {
  const record = {
    phase,
    peakBytes: 0,
    minAvailableBytes: Infinity,
    minAvailableMemoryBytes: Infinity,
    minFreeMemoryBytes: Infinity,
    peakLoad1m: 0,
    samples: 0,
  };
  function sample(dir = root) {
    // Stage starts before a private copy exists, on the same temporary volume.
    const disk = statfsSync(dir ?? tmpdir());
    const host = pressure();
    record.minAvailableBytes = Math.min(record.minAvailableBytes, disk.bavail * disk.bsize);
    record.minAvailableMemoryBytes = Math.min(
      record.minAvailableMemoryBytes,
      host.availableMemoryBytes,
    );
    record.minFreeMemoryBytes = Math.min(record.minFreeMemoryBytes, host.freeMemoryBytes);
    record.peakLoad1m = Math.max(record.peakLoad1m, host.loadAverage[0]);
    if (dir) record.peakBytes = Math.max(record.peakBytes, allocated(dir));
    record.samples++;
    return disk;
  }
  sample();
  const interval = setInterval(sample, 100);
  const start = performance.now();
  try {
    return await run(sample);
  } finally {
    clearInterval(interval);
    record.ms = Math.round(performance.now() - start);
    sample();
    phases.push(record);
  }
}

async function read(cwd, env, ...args) {
  const { stdout } = await command(process.execPath, [join(cli, 'dist/cli/index.js'), ...args], {
    cwd,
    env,
    timeout: 180000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const out = JSON.parse(stdout);
  assert.equal(out.success, true, JSON.stringify(out.error));
  return out.data;
}

// Include only durable board fields. A release changes who holds a lease.
async function digestBoard(reader) {
  const entries = new Map();
  const seen = new Set();
  let cursor, total;
  do {
    const { tasks } = await reader(
      'session',
      'board',
      '--no-prs',
      '--no-git-page',
      '--no-mbx',
      '--limit',
      '500',
      ...(cursor ? ['--cursor', cursor] : []),
    );
    const { items, coverage } = tasks;
    total ??= coverage.total;
    assert.equal(coverage.total, total);
    assert.equal(coverage.returned, items.length);
    for (const row of items) {
      assert(row.id && !entries.has(row.id));
      entries.set(row.id, [
        row.title,
        row.type,
        row.priority,
        row.status,
        row.stateClass,
        row.parentId,
        row.epicId,
        row.blockingDependencies,
        row.blockedReason,
        row.waitingOnOwner,
        row.ownerDecisionId,
        row.linkedPrs,
      ]);
    }
    cursor = coverage.nextCursor;
    assert.equal(Boolean(cursor), Boolean(coverage.truncated));
    if (cursor) {
      assert(items.length && !seen.has(cursor) && entries.size < total);
      seen.add(cursor);
    }
  } while (cursor);
  assert(total > 0);
  assert.equal(entries.size, total);
  const rows = [...entries].sort(([a], [b]) => a.localeCompare(b));
  return { rows, total, sha256: createHash('sha256').update(JSON.stringify(rows)).digest('hex') };
}

async function replay(source) {
  const destination = join(source.root, 'backup');
  mkdirSync(destination);
  await measure('backup', source.root, () =>
    read(source.project, source.env, 'backup', 'add', '--destination', destination),
  );
  let copy;
  try {
    await measure('stage', undefined, (sample) => {
      // Synchronous staging blocks timers. Sample the private root at both
      // space checks as well as after setup. Later end checks are separate.
      copy = buildSandbox(destination, undefined, {
        repoRoot: source.project,
        inlineEnd: true,
        space: (dir) => (copy ? statfsSync(dir) : sample(dir)),
      });
      sample(copy.root);
    });
    const env = sandboxEnvironment(copy.root);
    delete env.NODE_OPTIONS;
    Object.assign(env, {
      CLEO_WARM: '0',
      CLEO_WARM_AUTOSTART: '0',
      CLEO_DISABLE_AUTO_SYNC: '1',
      CLEO_AGENTMBX_DISABLE: '1',
      CLEO_DAEMON_DISABLE: '1',
      CLEO_STEWARD_UNIT_DISABLE: '1',
      GIT_CEILING_DIRECTORIES: copy.root,
      GIT_CONFIG_NOSYSTEM: '1',
    });
    const fresh = (...args) =>
      read(copy.project, { ...env, CLEO_AGENT_ID: 'unbound-' + process.pid }, ...args);
    const run = (phase, fn) => measure(phase, copy.root, fn);
    const before = await run('board-before', () => digestBoard(fresh));
    const writer = { ...env, CLEO_SESSION_ID: source.sessionId };
    const id = source.fixture.targets.taskId;
    await run('claim', () => read(copy.project, writer, 'claim', id));
    const guard = copy.checkSpace('before-end');
    const ended = await run('end-inline', () =>
      read(
        copy.project,
        writer,
        'session',
        'end',
        '--session',
        source.sessionId,
        '--next-action',
        action,
        ...holds.flatMap((item) => ['--blocker', item]),
      ),
    );
    assert(ended.ended);
    const brief = await run('briefing', () => fresh('briefing'));
    const handoff = brief.lastSession?.handoff;
    assert.equal(handoff?.nextAction, action);
    assert.deepEqual(handoff?.continuation?.blockers, holds);
    assert.deepEqual(handoff?.claimedTaskIdsAtEnd, [id]);
    const next = await run('start', () =>
      fresh('session', 'start', '--scope', 'global', '--name', 'Cold successor'),
    );
    assert(next.sessionId && next.sessionId !== source.sessionId);
    const bound = (...args) =>
      read(copy.project, { ...env, CLEO_SESSION_ID: next.sessionId }, ...args);
    const recovered = await run('bound-briefing', () => bound('briefing'));
    assert.equal(recovered.lastSession?.handoff?.nextAction, action);
    assert.deepEqual(recovered.lastSession?.handoff?.continuation?.blockers, holds);
    assert.deepEqual(recovered.lastSession?.handoff?.claimedTaskIdsAtEnd, [id]);
    const after = await run('board-after', () => digestBoard(bound));
    if (after.sha256 !== before.sha256) {
      const old = new Map(before.rows);
      const changed = after.rows.filter(
        ([key, fields]) => JSON.stringify(fields) !== JSON.stringify(old.get(key)),
      );
      throw new Error(
        'Board changed: ' +
          JSON.stringify({
            before: before.total,
            after: after.total,
            example: changed.slice(0, 2),
          }),
      );
    }
    return {
      guard,
      board: { total: after.total, sha256: after.sha256 },
      actions: 1,
      holds: holds.length,
      assignments: 1,
      briefingBytes: Buffer.byteLength(JSON.stringify(recovered)),
    };
  } finally {
    if (copy) rmSync(copy.root, { recursive: true, force: true });
  }
}

async function main() {
  const before = pressure();
  const { bavail, bsize } = statfsSync(tmpdir());
  // Bound the disposable generator itself, before there is a backup to size.
  if (bavail * bsize < 1024 ** 3)
    throw Object.assign(new Error('Insufficient fixture space'), {
      code: 'E_SANDBOX_DISK_SPACE',
      phase: 'fixture',
      availableBytes: bavail * bsize,
      requiredBytes: 1024 ** 3,
    });
  // Measure from the same pending state on both sides. The writer takes
  // its lease only after the original board has been recorded.
  const source = createScorecardSandbox({
    cli,
    startTask: false,
    syntheticSpec: { ...spec, counts: { ...spec.counts, tasks: 4096, observations: 16000 } },
  });
  try {
    const result = await replay(source);
    return {
      success: true,
      fixture: source.fixture.hash,
      counts: source.fixture.counts,
      before,
      after: pressure(),
      phases,
      ...result,
    };
  } finally {
    source.cleanup();
  }
}

try {
  console.log(JSON.stringify(await main()));
} catch (error) {
  console.log(
    JSON.stringify({ success: false, error: { message: error.message, ...error }, phases }),
  );
  process.exitCode = 1;
}
