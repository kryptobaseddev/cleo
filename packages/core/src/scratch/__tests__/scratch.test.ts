/**
 * Scratch API (T15068): allocate, release, expiry and crash leftovers.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCleoScratchRoot } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  allocateScratch,
  DEFAULT_SCRATCH_TTL_MS,
  releaseScratch,
  SCRATCH_ORPHAN_GRACE_MS,
  type ScratchRecord,
  sweepScratch,
} from '../index.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cleo-scratch-test-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function record(dir: string): ScratchRecord {
  return JSON.parse(readFileSync(`${dir}.json`, 'utf8')) as ScratchRecord;
}

/** Make a path look older than the orphan grace period. */
function age(path: string): void {
  const old = new Date(Date.now() - SCRATCH_ORPHAN_GRACE_MS - 60_000);
  utimesSync(path, old, old);
}

describe('allocateScratch', () => {
  it('defaults to the CLEO-owned root from @cleocode/paths, not os.tmpdir()', () => {
    const dir = allocateScratch({ owner: 'test', purpose: 'default-root' });
    try {
      expect(dir.startsWith(`${getCleoScratchRoot()}/`)).toBe(true);
    } finally {
      releaseScratch(dir);
    }
  });

  it('creates an empty directory and records owner, purpose, pid and expiry', () => {
    const before = Date.now();
    const dir = allocateScratch({ owner: 'tasks/tool-cache', purpose: 'tree index', root });
    expect(dir.startsWith(join(root, 'tasks-tool-cache-tree-index-'))).toBe(true);
    expect(existsSync(dir)).toBe(true);
    const rec = record(dir);
    expect(rec).toMatchObject({
      schemaVersion: 1,
      owner: 'tasks/tool-cache',
      purpose: 'tree index',
      pid: process.pid,
      host: hostname(),
    });
    const ttl = Date.parse(rec.expiresAt) - Date.parse(rec.createdAt);
    expect(ttl).toBe(DEFAULT_SCRATCH_TTL_MS);
    expect(Date.parse(rec.createdAt)).toBeGreaterThanOrEqual(before - 1000);
  });

  it('gives every allocation its own directory', () => {
    const a = allocateScratch({ owner: 'o', purpose: 'p', root });
    const b = allocateScratch({ owner: 'o', purpose: 'p', root });
    expect(a).not.toBe(b);
  });
});

describe('releaseScratch', () => {
  it('removes the directory with its contents and its record, and is idempotent', () => {
    const dir = allocateScratch({ owner: 'o', purpose: 'p', root });
    writeFileSync(join(dir, 'file'), 'x');
    releaseScratch(dir);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(`${dir}.json`)).toBe(false);
    expect(() => releaseScratch(dir)).not.toThrow();
  });
});

describe('sweepScratch', () => {
  it('keeps a live, unexpired allocation', () => {
    const dir = allocateScratch({ owner: 'o', purpose: 'p', root });
    const result = sweepScratch({ root });
    expect(result.removed).toEqual([]);
    expect(result.kept).toBe(1);
    expect(existsSync(dir)).toBe(true);
  });

  it('removes an expired allocation even while its owner lives', () => {
    const dir = allocateScratch({ owner: 'o', purpose: 'p', root, ttlMs: 1000 });
    const result = sweepScratch({ root, now: Date.now() + 2000 });
    expect(result.removed).toEqual([{ path: dir, reason: 'expired', owner: 'o', purpose: 'p' }]);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(`${dir}.json`)).toBe(false);
  });

  it("removes a crashed owner's directory (pid gone on this host)", () => {
    const dir = allocateScratch({ owner: 'o', purpose: 'crash', root });
    const result = sweepScratch({ root, isAlive: () => false });
    expect(result.removed.map((r) => r.reason)).toEqual(['owner-gone']);
    expect(existsSync(dir)).toBe(false);
  });

  it('never probes a pid recorded on another host', () => {
    const dir = allocateScratch({ owner: 'o', purpose: 'p', root });
    writeFileSync(`${dir}.json`, JSON.stringify({ ...record(dir), host: 'elsewhere' }));
    const result = sweepScratch({ root, isAlive: () => false });
    expect(result.removed).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });

  it('drops a record whose directory a caller already removed', () => {
    const dir = allocateScratch({ owner: 'o', purpose: 'p', root });
    rmSync(dir, { recursive: true });
    const result = sweepScratch({ root });
    expect(result.removed.map((r) => r.reason)).toEqual(['record-orphan']);
    expect(existsSync(`${dir}.json`)).toBe(false);
  });

  it('removes an unrecorded leftover (crash mid-allocation) only after the grace period', () => {
    const young = join(root, 'young-leftover');
    const old = join(root, 'old-leftover');
    const pending = join(root, 'x.json.123.tmp');
    mkdirSync(young);
    mkdirSync(old);
    writeFileSync(pending, '{');
    age(old);
    age(pending);
    const result = sweepScratch({ root });
    expect(result.removed.map((r) => [r.path, r.reason]).sort()).toEqual(
      [
        [old, 'unrecorded'],
        [pending, 'unrecorded'],
      ].sort(),
    );
    expect(existsSync(young)).toBe(true);
    expect(existsSync(old)).toBe(false);
  });

  it('treats an unreadable record as no record', () => {
    const dir = allocateScratch({ owner: 'o', purpose: 'p', root });
    writeFileSync(`${dir}.json`, 'not json');
    age(dir);
    const result = sweepScratch({ root });
    expect(result.removed.map((r) => r.reason)).toEqual(['unrecorded']);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(`${dir}.json`)).toBe(false);
  });

  it('never deletes a git worktree, even when expired', () => {
    const dir = allocateScratch({ owner: 'tasks/gate-runner', purpose: 'gate-checkout', root });
    writeFileSync(join(dir, '.git'), 'gitdir: /elsewhere\n');
    const result = sweepScratch({ root, now: Date.now() + DEFAULT_SCRATCH_TTL_MS + 1 });
    expect(result.removed).toEqual([]);
    expect(result.heldWorktrees).toEqual([dir]);
    expect(existsSync(dir)).toBe(true);
  });

  it('reports without removing in a dry run', () => {
    const dir = allocateScratch({ owner: 'o', purpose: 'p', root, ttlMs: 1 });
    const result = sweepScratch({ root, now: Date.now() + 10, dryRun: true });
    expect(result.removed.map((r) => r.path)).toEqual([dir]);
    expect(existsSync(dir)).toBe(true);
  });

  it('returns an empty result for a missing root', () => {
    expect(sweepScratch({ root: join(root, 'missing') }).removed).toEqual([]);
  });

  it('runs once per root on the first allocation, clearing crash leftovers', () => {
    const fresh = mkdtempSync(join(tmpdir(), 'cleo-scratch-first-'));
    try {
      const leftover = join(fresh, 'leftover');
      mkdirSync(leftover);
      age(leftover);
      allocateScratch({ owner: 'o', purpose: 'p', root: fresh });
      expect(existsSync(leftover)).toBe(false);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });
});
