import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const BENCH = join(REPO, 'scripts', 'bench');
const RUNNER = join(BENCH, 'agentmbx-run-ab.sh');
const LOCK = join(BENCH, 'agentmbx-0.5.124-lock.json');
const FILES = [
  'agentmbx-run-ab.sh',
  'agentmbx-analyze-ab.mjs',
  'agentmbx-transport.mjs',
  'agentmbx-baseline.json',
];
const roots = [];

function stage() {
  const root = mkdtempSync(join(tmpdir(), 'agentmbx-ab-'));
  roots.push(root);
  mkdirSync(join(root, 'scripts', 'bench'), { recursive: true });
  for (const file of FILES) cpSync(join(BENCH, file), join(root, 'scripts', 'bench', file));
  const lock = JSON.parse(readFileSync(LOCK, 'utf8'));
  lock.status = 'ready';
  lock.execution.authorized = true;
  lock.cleo.sourceHead = 'a'.repeat(40);
  lock.cleo.mainCiRun = 'run-green';
  lock.cleo.macSmokeEvidence = 'smoke-green';
  lock.cleo.restartTrialEvidence = 'restart-green';
  lock.cleo.continuityAncestryVerified = true;
  lock.cleo.releasedVersion = lock.cleo.plannedVersion;
  lock.cleo.releasedCommit = lock.cleo.sourceHead;
  lock.cleo.packageTarball = 'cleo.tgz';
  lock.cleo.packageIntegrity = 'sha512-test';
  const hashes = {
    runAbSha256: 'agentmbx-run-ab.sh',
    analyzerSha256: 'agentmbx-analyze-ab.mjs',
    benchmarkSha256: 'agentmbx-transport.mjs',
    storedBaselineSha256: 'agentmbx-baseline.json',
  };
  for (const [field, file] of Object.entries(hashes)) {
    lock.sources[field] = createHash('sha256')
      .update(readFileSync(join(root, 'scripts', 'bench', file)))
      .digest('hex');
  }
  return { root, lock };
}

function run(root) {
  const result = spawnSync('bash', ['scripts/bench/agentmbx-run-ab.sh'], {
    cwd: root,
    env: {
      ...process.env,
      OUT_DIR: 'temp/T15057/agentmbx-0.5.124-clean-ab',
      AGENTMBX_AB_GUARD_ONLY: '1',
    },
    encoding: 'utf8',
  });
  return {
    result,
    outputExists: existsSync(join(root, 'temp', 'T15057', 'agentmbx-0.5.124-clean-ab')),
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('AgentMBX A/B preflight', () => {
  it('refuses a missing lock before creating output', () => {
    const { root } = stage();
    rmSync(join(root, 'scripts', 'bench', 'agentmbx-0.5.124-lock.json'));
    const { result, outputExists } = run(root);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('benchmark lock is required');
    expect(outputExists).toBe(false);
  });

  it('refuses an unauthorized lock before creating output', () => {
    const { root, lock } = stage();
    lock.execution.authorized = false;
    writeFileSync(
      join(root, 'scripts', 'bench', 'agentmbx-0.5.124-lock.json'),
      JSON.stringify(lock),
    );
    const { result, outputExists } = run(root);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('benchmark lock is pending or unauthorized');
    expect(outputExists).toBe(false);
  });

  it.each([
    [
      'baseline integrity',
      (lock) => {
        lock.agentmbx.baseline.integrity = '';
      },
    ],
    [
      'candidate shasum',
      (lock) => {
        lock.agentmbx.candidate.shasum = '';
      },
    ],
    [
      'duplicate versions',
      (lock) => {
        lock.agentmbx.candidate.version = lock.agentmbx.baseline.version;
      },
    ],
    [
      'candidate commit',
      (lock) => {
        lock.agentmbx.candidate.gitCommit = '';
      },
    ],
    [
      'benchmark source hash',
      (lock) => {
        lock.sources.benchmarkSha256 = '0'.repeat(64);
      },
    ],
  ])('refuses a changed %s before creating output', (_name, change) => {
    const { root, lock } = stage();
    change(lock);
    writeFileSync(
      join(root, 'scripts', 'bench', 'agentmbx-0.5.124-lock.json'),
      JSON.stringify(lock),
    );
    const { result, outputExists } = run(root);
    expect(result.status).not.toBe(0);
    expect(outputExists).toBe(false);
  });

  it('accepts the matching locked sources without starting a benchmark or writing logs', () => {
    const { root } = stage();
    const { result, outputExists } = run(root);
    expect(result.status).toBe(0);
    expect(outputExists).toBe(false);
    expect(
      existsSync(join(root, 'temp', 'T15057', 'agentmbx-0.5.124-clean-ab', 'results.jsonl')),
    ).toBe(false);
    expect(existsSync(join(root, 'temp', 'T15057', 'agentmbx-0.5.124-clean-ab', 'load.log'))).toBe(
      false,
    );
  });

  it('keeps the real lock pending and unauthorized', () => {
    const lock = JSON.parse(readFileSync(LOCK, 'utf8'));
    expect(lock.status).toBe('pending-cleo-candidate-artifact');
    expect(lock.execution.authorized).toBe(false);
    expect(lock.benchmarkExecuted).toBe(false);
    expect(lock.sources.benchmarkSourceBranch).toBe('task/T15057-stage-evidence');
  });
});
