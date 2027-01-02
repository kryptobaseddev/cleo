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
import { computeArtifactSha256 } from '../bench/agentmbx-transport.mjs';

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
  writeFileSync(join(root, 'scripts', 'bench', 'agentmbx-0.5.124-lock.json'), JSON.stringify(lock));
  return { root, lock };
}

function run(root) {
  const result = spawnSync('bash', ['scripts/bench/agentmbx-run-ab.sh'], {
    cwd: root,
    env: {
      ...process.env,
      OUT_DIR: 'temp/T15057/agentmbx-0.5.124-clean-ab',
      CANDIDATE_VERSION: '0.5.124',
      LOCK_PATH: 'scripts/bench/agentmbx-0.5.124-lock.json',
      AGENTMBX_AB_GUARD_ONLY: '1',
    },
    encoding: 'utf8',
  });
  return {
    result,
    outputExists: existsSync(join(root, 'temp', 'T15057', 'agentmbx-0.5.124-clean-ab')),
  };
}

function analyzerReport(version, transport) {
  const runs = 10;
  const replayMessages = 10012;
  const scenario = {
    latency: { p99Ms: 2, messagesPerSecond: 100 },
    resources: { harnessCpuMs: 1, harnessMaxRssBytes: 1, storeBytes: 1, walBytes: 1 },
    stageSamples: Array.from({ length: runs }, () => ({
      stages: transport === 'mbxrpc1-pooled' ? { 'send: insert message': 0.5 } : null,
      mono: null,
    })),
  };
  const report = {
    valid: true,
    transport,
    environment: {
      agentmbxVersion: version,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu: 'fixture-cpu',
      totalMemoryBytes: 1024,
      cleoSha: 'a'.repeat(40),
    },
    configuration: {
      runs,
      payloadBytes: 1024,
      backlog: 1000,
      history: 10000,
      concurrency: 1,
      warmupRuns: 1,
      durability: 'agentmbx-default-transaction',
    },
    scenarios: {
      'local-direct-cli': scenario,
      'local-group-cli': scenario,
      'replay-10k-history-cli': {
        counters: {
          replayMessages,
          requiredFactsVerified: 10000,
          stableIdRetrieved: true,
          requiredFactRetained: true,
          stableIdsVerified: replayMessages,
          exactBodiesVerified: replayMessages,
        },
        resources: { inputTokens: 1000, tokenizer: 'cl100k_base' },
      },
    },
  };
  report.provenance = { artifactSha256: computeArtifactSha256(report) };
  return report;
}

function analyzerRow(label, report) {
  return {
    label,
    version: report.environment.agentmbxVersion,
    runs: report.configuration.runs,
    directP50: 1,
    directP95: 2,
    groupP50: 1,
    groupP95: 2,
    replayP50: 1,
    replayP95: 2,
    directDelivered: 10,
    groupDelivered: 20,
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
      'benchmark lock is missing 0.5.104 integrity',
    ],
    [
      'candidate shasum',
      (lock) => {
        lock.agentmbx.candidate.shasum = '';
      },
      'benchmark lock is missing 0.5.124 shasum',
    ],
    [
      'duplicate versions',
      (lock) => {
        lock.agentmbx.candidate.version = lock.agentmbx.baseline.version;
      },
      'benchmark lock versions must be distinct',
    ],
    [
      'candidate commit',
      (lock) => {
        lock.agentmbx.candidate.gitCommit = '';
      },
      'benchmark lock is missing the candidate gitCommit',
    ],
    [
      'benchmark source hash',
      (lock) => {
        lock.sources.benchmarkSha256 = '0'.repeat(64);
      },
      'benchmark lock hash mismatch: benchmarkSha256',
    ],
  ])('refuses a changed %s before creating output', (_name, change, message) => {
    const { root, lock } = stage();
    change(lock);
    writeFileSync(
      join(root, 'scripts', 'bench', 'agentmbx-0.5.124-lock.json'),
      JSON.stringify(lock),
    );
    const { result, outputExists } = run(root);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(message);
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
    expect(lock.task).toBe('T16155');
    expect(lock.status).toBe('pending-cleo-candidate-artifact');
    expect(lock.execution.authorized).toBe(false);
    expect(lock.benchmarkExecuted).toBe(false);
    expect(lock.sources.benchmarkSourceBranch).toBe('task/T15057-stage-evidence');
  });

  it('analyzes CLI controls without stages and rejects missing pooled stages', () => {
    const { root } = stage();
    const output = join(root, 'temp', 'analysis');
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, 'load.log'), 'fixture\n');
    const labels = [
      ['cli-104-n10-a', '0.5.104', 'cli'],
      ['rpc-104-n10-a', '0.5.104', 'mbxrpc1-pooled'],
      ['rpc-124-n10-b', '0.5.124', 'mbxrpc1-pooled'],
      ['rpc-104-n10-c', '0.5.104', 'mbxrpc1-pooled'],
      ['rpc-124-n10-d', '0.5.124', 'mbxrpc1-pooled'],
    ];
    const rows = [];
    for (const [label, version, transport] of labels) {
      const report = analyzerReport(version, transport);
      writeFileSync(join(output, `${label}.json`), JSON.stringify(report));
      rows.push(analyzerRow(label, report));
    }
    writeFileSync(join(output, 'results.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n'));
    const analyze = () =>
      spawnSync(process.execPath, ['scripts/bench/agentmbx-analyze-ab.mjs'], {
        cwd: root,
        env: {
          ...process.env,
          BENCH_ROOT: output,
          CANDIDATE_VERSION: '0.5.124',
          BENCH_N10_ONLY: '1',
        },
        encoding: 'utf8',
      });

    const accepted = analyze();
    expect(accepted.status).toBe(0);
    const analysis = JSON.parse(readFileSync(join(output, 'analysis.json'), 'utf8'));
    expect(analysis.n10.overhead.cliBaseline.direct.stages).toBeUndefined();
    expect(analysis.n10.overhead['0.5.124'].direct.stages['send: insert message'].count).toBe(20);

    const brokenPath = join(output, 'rpc-124-n10-b.json');
    const broken = JSON.parse(readFileSync(brokenPath, 'utf8'));
    broken.scenarios['local-direct-cli'].stageSamples[0].stages = {};
    broken.provenance.artifactSha256 = computeArtifactSha256(broken);
    writeFileSync(brokenPath, JSON.stringify(broken));
    const rejected = analyze();
    expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain('missing daemon stages');
  });
});
