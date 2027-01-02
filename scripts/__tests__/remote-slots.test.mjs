/**
 * CLEO's own VM slots on a runner host (T16289): CI goes first, and a slot is free again when its job dies.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const DIR = join(import.meta.dirname, '..', 'remote');
const CONF = {
  total: 57,
  start_free: 20,
  max_ci: 3,
  min_available: 4,
  idle_name: 'ci-[0-9]+',
  idle_gib: '3',
};
const ci = (n, limit = 12) => ({ name: `ci-${n}`, limit, used: 1 });

function call(name, ...args) {
  const code = `import json,sys; sys.path.insert(0, sys.argv[1]); sys.dont_write_bytecode = True
import slots; print(json.dumps(getattr(slots, sys.argv[2])(*json.loads(sys.argv[3]))))`;
  return JSON.parse(
    execFileSync('python3', ['-I', '-c', code, DIR, name, JSON.stringify(args)], {
      encoding: 'utf8',
    }),
  );
}

describe('start of a VM', () => {
  it('starts beside a quiet CI', () => {
    expect(call('refusal', [ci(1), ci(2, 3)], {}, 12, 50, false, CONF)).toBe('');
  });

  it('waits when the limits of all VMs would pass the total', () => {
    const ours = { a: 12, b: 12 };
    expect(call('refusal', [ci(1), ci(2)], ours, 12, 58, false, CONF)).toContain('57 GiB');
  });

  it('counts memory that a running VM of ours has not used yet', () => {
    const vms = [{ name: 'a', limit: 12, used: 2 }];
    expect(call('refusal', vms, { a: 12 }, 12, 41, false, CONF)).toContain('19 GiB');
    expect(call('refusal', vms, { a: 12 }, 12, 42, false, CONF)).toBe('');
  });

  it('waits for a busy CI and for a job of the shared slot', () => {
    expect(
      call(
        'refusal',
        [1, 2, 3, 4].map((n) => ci(n, 4)),
        {},
        12,
        58,
        false,
        CONF,
      ),
    ).toContain('CI is busy');
    expect(call('refusal', [], {}, 12, 58, true, CONF)).toContain('shared agent slot');
  });
});

describe('the idle CI machine', () => {
  const full = [ci(1), ci(2), ci(3)];
  const busy = (vms, conf = {}) => call('busy_ci', vms, { ...CONF, ...conf });

  it('is left out of the count once, by name and size', () => {
    expect(busy([...full, ci(4, 3)])).toBe(3);
    expect(busy([...full, ci(4, 3), ci(5, 3)])).toBe(4);
    expect(call('refusal', [...full, ci(4, 3)], {}, 6, 58, false, CONF)).toBe('');
  });

  it('counts when its size or name is another, or the setting is missing or broken', () => {
    expect(busy([...full, ci(4, 4)])).toBe(4);
    expect(busy([...full, ci('other', 3)])).toBe(4);
    expect(busy([...full, ci(4, 3)], { idle_name: '', idle_gib: '' })).toBe(4);
    expect(busy([...full, ci(4, 3)], { idle_name: '(' })).toBe(4);
  });

  it('still counts with its memory', () => {
    expect(call('refusal', [...full, ci(4, 3)], { a: 12 }, 12, 58, false, CONF)).toContain(
      '57 GiB',
    );
  });
});

describe('order of waiting jobs', () => {
  it('takes the listed jobs first, then short ones, then the oldest', () => {
    const first = ['x', 'y'];
    const jobs = {
      old: { at: 100, short: false },
      quick: { at: 5000, short: true },
      y: { at: 9000, short: false },
    };
    const keys = Object.entries(jobs).map(([job, ticket]) => [
      job,
      call('order', job, ticket, first),
    ]);
    keys.sort(([, a], [, b]) => a[0] - b[0] || a[1] - b[1]);
    expect(keys.map(([job]) => job)).toEqual(['y', 'quick', 'old']);
  });

  it('puts a job whose machine failed before everything else', () => {
    const again = call('order', 'x', { at: 9000, short: false, again: true }, ['y'], 0);
    const listed = call('order', 'y', { at: 1, short: true }, ['y'], 0);
    expect(again[0]).toBeLessThan(listed[0]);
  });

  it('opens a new block with the job that came first', () => {
    const long = call('order', 'long', { at: 100, short: false }, [], null);
    const quick = call('order', 'quick', { at: 5000, short: true }, [], null);
    expect(long[1]).toBeLessThan(quick[1]);
  });

  it('counts the time a job needs against what is left of the block', () => {
    expect(call('fits', { minutes: 25 }, 1500)).toBe(true);
    expect(call('fits', { minutes: 25 }, 1499)).toBe(false);
    expect(call('fits', { minutes: 50 }, null)).toBe(true);
  });
});

describe('making room for CI', () => {
  const ours = { a: 12, b: 12 };
  const starts = { a: 1, b: 2 };
  it('stops only the newest VM, and only under pressure', () => {
    const busy = [ci(1), ci(2), ci(3)];
    expect(call('must_stop', 'b', busy, ours, starts, 30, CONF)).toBe(true);
    expect(call('must_stop', 'a', busy, ours, starts, 30, CONF)).toBe(false);
    expect(call('must_stop', 'b', [ci(1)], ours, starts, 30, CONF)).toBe(false);
    expect(call('must_stop', 'b', [ci(1)], ours, starts, 3, CONF)).toBe(true);
  });
});

// The free memory comes from /proc.
describe.skipIf(process.platform !== 'linux')('a slot', () => {
  let root;
  const children = [];
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'remote-slots-'));
    mkdirSync(join(root, 'bin'));
    writeFileSync(join(root, 'bin', 'incus'), '#!/bin/sh\necho "[]"\n', { mode: 0o755 });
  });
  afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  });

  function run(job, seconds, more = {}, minutes = 25) {
    const env = {
      ...more,
      PATH: `${join(root, 'bin')}:${process.env.PATH}`,
      OWN_SLOTS: '1',
      OWN_SLOT_DIR: join(root, 'slots'),
      AGENT_LOCK: join(root, 'shared.lock'),
      TOTAL_LIMIT_GIB: '57',
      START_FREE_GIB: '0',
    };
    const script = more.SCRIPT ?? `touch ${join(root, job)}; exec sleep ${seconds}`;
    const command = ['sh', '-c', script];
    const child = spawn(
      'python3',
      ['-I', join(DIR, 'slots.py'), 'run', job, `vm-${job}`, '0', '0', String(minutes), ...command],
      { env },
    );
    children.push(child);
    return { child, exit: new Promise((resolve) => child.on('exit', resolve)) };
  }
  const started = (job) =>
    expect.poll(() => existsSync(join(root, job)), { timeout: 15_000 }).toBe(true);

  it('runs jobs back to back in a block, then leaves the host to others', {
    timeout: 60_000,
  }, async () => {
    const gap = { GAP_MINUTES: '10', BLOCK_MINUTES: '60' };
    const minutesAgo = (n) => Date.now() / 1000 - n * 60;
    expect(await run('one', 0, gap).exit).toBe(0);
    expect(await run('two', 0, gap).exit).toBe(0);
    // 20 minutes left are too few for a job that needs 25.
    writeFileSync(join(root, 'slots', 'block'), String(minutesAgo(40)));
    run('three', 0, gap);
    await new Promise((resolve) => setTimeout(resolve, 4000));
    expect(existsSync(join(root, 'three'))).toBe(false);
    const last = { vm: 'vm-two', mem: 0, at: minutesAgo(12), end: minutesAgo(11) };
    writeFileSync(join(root, 'slots', '0.json'), JSON.stringify(last));
    await started('three');
  });

  it('lets a job that fits pass one that does not, which then opens the next block', {
    timeout: 60_000,
  }, async () => {
    const gap = { GAP_MINUTES: '10', BLOCK_MINUTES: '60' };
    const now = Date.now() / 1000;
    const slot = (end) => JSON.stringify({ vm: 'vm-before', mem: 0, at: now - 1800, end });
    mkdirSync(join(root, 'slots'));
    writeFileSync(join(root, 'slots', 'block'), String(now - 1800)); // 30 minutes are left
    writeFileSync(join(root, 'slots', '0.json'), slot(now));
    run('long', 0, gap, 50);
    await expect.poll(() => existsSync(join(root, 'slots', 'long.ticket'))).toBe(true);
    expect(await run('quick', 0, gap).exit).toBe(0);
    expect(existsSync(join(root, 'long'))).toBe(false);
    writeFileSync(join(root, 'slots', '0.json'), slot(now - 660));
    await started('long');
  });

  it('starts a job whose machine failed again before a waiting one, at most three times', {
    timeout: 60_000,
  }, async () => {
    const log = join(root, 'log');
    const wait = `while [ ! -e ${join(root, 'go')} ]; do sleep 0.1; done`;
    const failing = run('bad', 0, { SCRIPT: `echo bad >> ${log}; ${wait}; exit 76` });
    await expect.poll(() => existsSync(log), { timeout: 15_000 }).toBe(true);
    const other = run('good', 0, { SCRIPT: `echo good >> ${log}` });
    await expect.poll(() => existsSync(join(root, 'slots', 'good.ticket'))).toBe(true);
    writeFileSync(join(root, 'go'), '');
    expect(await failing.exit).toBe(76);
    expect(await other.exit).toBe(0);
    expect(readFileSync(log, 'utf8')).toBe('bad\nbad\nbad\ngood\n');
  });

  it('does not count a stop for CI as a failure of the machine', { timeout: 60_000 }, async () => {
    const log = join(root, 'log');
    const fourTimes = `echo x >> ${log}; [ $(wc -l < ${log}) -gt 4 ] || exit 77`;
    expect(await run('one', 0, { SCRIPT: fourTimes }).exit).toBe(0);
    expect(readFileSync(log, 'utf8')).toBe('x\n'.repeat(5));
  });

  it('starts nothing while the host is kept free', { timeout: 60_000 }, async () => {
    mkdirSync(join(root, 'slots'));
    writeFileSync(join(root, 'slots', 'hold'), '');
    run('one', 0);
    await new Promise((resolve) => setTimeout(resolve, 4000));
    expect(existsSync(join(root, 'one'))).toBe(false);
    rmSync(join(root, 'slots', 'hold'));
    await started('one');
  });

  it('runs one job at a time and passes on after a stop', { timeout: 60_000 }, async () => {
    const first = run('one', 300);
    await started('one');
    const second = run('two', 0);
    await new Promise((resolve) => setTimeout(resolve, 4000));
    expect(existsSync(join(root, 'two'))).toBe(false);
    first.child.kill('SIGTERM');
    await started('two');
    expect(await second.exit).toBe(0);
  });
});
