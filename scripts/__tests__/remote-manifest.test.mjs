/**
 * The manifest of a remote run (T16289) must never report success for a step that left no result.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = join(import.meta.dirname, '..', 'remote', 'manifest.py');
const SHA = 'a'.repeat(40);
let job;

beforeEach(() => {
  job = mkdtempSync(join(tmpdir(), 'remote-manifest-'));
  mkdirSync(join(job, 'results'));
  writeFileSync(join(job, 'spec.env'), `SHA=${SHA}\nMEM_GIB=8\nCPUS=4\nTYPECHECK=0\nBUILD=0\n`);
  writeFileSync(join(job, 'test.txt'), 'scripts/__tests__/a.test.mjs\n');
  writeFileSync(join(job, 'results', 'tree-sha.txt'), `${SHA}\n`);
});
afterEach(() => rmSync(job, { recursive: true, force: true }));

function manifest(exit) {
  execFileSync('python3', ['-I', SCRIPT, job, 'vm-1', 'true', String(exit), '1798500000']);
  return JSON.parse(readFileSync(join(job, 'manifest.json'), 'utf8'));
}

describe('remote run manifest', () => {
  it('binds the commit, the step and its log', () => {
    writeFileSync(join(job, 'results', 'test.exit'), '0\n');
    writeFileSync(join(job, 'results', 'test.log'), 'ok\n');
    const m = manifest(0);
    expect(m).toMatchObject({
      sha: SHA,
      commitVerifiedInVm: true,
      exitCode: 0,
      requested: ['test'],
    });
    expect(m.steps.test).toEqual({
      exit: 0,
      logSha256: 'dc51b8c96c2d745df3bd5590d990230a482fd247123599548e0632fdbf97fc22',
    });
  });

  it('turns exit 0 into a failure when a requested step left no result', () => {
    expect(manifest(0).exitCode).not.toBe(0);
  });

  it('keeps the exit code of a stopped run', () => {
    expect(manifest(124).exitCode).toBe(124);
  });
});
