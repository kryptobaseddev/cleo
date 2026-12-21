import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  auditReplay,
  compareScenarios,
  percentile,
  prepareAgentMbx,
  summarize,
} from '../bench/agentmbx-transport.mjs';

describe('AgentMBX baseline statistics', () => {
  it('interpolates percentiles without reordering the recorded samples', () => {
    expect(percentile([10, 20], 0.5)).toBe(15);
    expect(summarize([30, 10, 20])).toMatchObject({
      count: 3,
      p50Ms: 20,
      p95Ms: 29,
      p99Ms: 29.8,
      meanMs: 20,
      messagesPerSecond: 50,
      samplesMs: [30, 10, 20],
    });
  });

  it('refuses empty, negative, and non-finite samples', () => {
    expect(() => summarize([])).toThrow('at least one');
    expect(() => summarize([-1])).toThrow('non-negative');
    expect(() => summarize([Number.POSITIVE_INFINITY])).toThrow('non-negative finite');
  });
});

const report = () =>
  JSON.parse(readFileSync(new URL('../bench/agentmbx-baseline.json', import.meta.url), 'utf8'));

function scaleScenario(value, name, factor) {
  const scenario = value.scenarios[name];
  for (const summary of [scenario.latency, scenario.steadyState, scenario.counters.notifyLatency]) {
    if (!summary) continue;
    summary.samplesMs = summary.samplesMs.map((sample) => sample * factor);
    Object.assign(summary, summarize(summary.samplesMs));
  }
  scenario.coldStartMs *= factor;
}

describe('AgentMBX sandbox preparation', () => {
  it('copies the pinned checkout without invoking the CLI or changing the real HOME', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentmbx-baseline-isolation-'));
    const checkout = join(root, 'checkout');
    const realHome = join(root, 'real-home');
    mkdirSync(checkout, { recursive: true });
    mkdirSync(realHome, { recursive: true });
    writeFileSync(
      join(checkout, 'package.json'),
      JSON.stringify({ name: 'agentmbx', version: '0.5.92' }),
    );
    for (const directory of ['bin', 'dist', 'src']) mkdirSync(join(checkout, directory));
    const sentinel = join(realHome, 'mailbox-sentinel');
    writeFileSync(sentinel, 'unchanged');
    const prior = { HOME: process.env.HOME, AGENTMBX_CHECKOUT: process.env.AGENTMBX_CHECKOUT };
    try {
      process.env.HOME = realHome;
      process.env.AGENTMBX_CHECKOUT = checkout;
      const prepared = await prepareAgentMbx(join(root, 'sandbox'));
      expect(prepared.root).toBe(join(root, 'sandbox', 'agentmbx'));
      expect(prepared.version).toBe('0.5.92');
      expect(prepared.measuredTreeSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(readFileSync(join(prepared.root, 'package.json'), 'utf8')).toContain('0.5.92');
      expect(readFileSync(sentinel, 'utf8')).toBe('unchanged');
      expect(prepared.sourceRoot).toBe(checkout);
    } finally {
      if (prior.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = prior.HOME;
      if (prior.AGENTMBX_CHECKOUT === undefined) delete process.env.AGENTMBX_CHECKOUT;
      else process.env.AGENTMBX_CHECKOUT = prior.AGENTMBX_CHECKOUT;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('AgentMBX replay audit', () => {
  const expected = new Map([
    ['m1', 'required-fact-1'],
    ['m2', 'required-fact-2'],
  ]);

  it('verifies every stable ID and exact required fact', () => {
    expect(
      auditReplay(
        [
          { id: 'm1', body: 'required-fact-1' },
          { id: 'm2', body: 'required-fact-2' },
        ],
        expected,
      ),
    ).toEqual({ stableIdsVerified: 2, exactBodiesVerified: 2 });
  });

  it('fails when one ID is dropped, duplicated, unknown, or changed', () => {
    expect(() => auditReplay([{ id: 'm1', body: 'required-fact-1' }], expected)).toThrow(
      'dropped 1 message',
    );
    expect(() =>
      auditReplay(
        [
          { id: 'm1', body: 'required-fact-1' },
          { id: 'm1', body: 'required-fact-1' },
        ],
        expected,
      ),
    ).toThrow('duplicated m1');
    expect(() =>
      auditReplay(
        [
          { id: 'm1', body: 'wrong' },
          { id: 'm2', body: 'required-fact-2' },
        ],
        expected,
      ),
    ).toThrow('changed required content');
    expect(() => auditReplay([{ id: 'unknown', body: 'x' }], expected)).toThrow('unknown');
  });
});

describe('AgentMBX baseline comparison', () => {
  it('reports p95 and p50 changes for an identical workload', () => {
    const before = report();
    const candidate = report();
    scaleScenario(candidate, 'local-direct-cli', 0.01);
    const comparison = compareScenarios(before, candidate)['local-direct-cli'];
    expect(comparison.baselineP95Ms).toBe(before.scenarios['local-direct-cli'].latency.p95Ms);
    expect(comparison.candidateP95Ms).toBe(candidate.scenarios['local-direct-cli'].latency.p95Ms);
    expect(comparison.p95Speedup).toBeGreaterThan(99.9);
    expect(comparison.p95Speedup).toBeLessThan(100.1);
  });

  it('refuses invalid, missing, zero-latency, or different-workload comparisons', () => {
    expect(() => compareScenarios({ ...report(), valid: false }, report())).toThrow('both reports');
    expect(() => compareScenarios(report(), { ...report(), scenarios: {} })).toThrow('missing');
    const zero = report();
    zero.scenarios['local-direct-cli'].latency.p95Ms = 0;
    expect(() => compareScenarios(report(), zero)).toThrow(/p95|samples/);
    const different = report();
    different.configuration.runs = 3;
    expect(() => compareScenarios(report(), different)).toThrow('workloads differ');
    const otherHardware = report();
    otherHardware.environment.cpu = 'other';
    expect(() => compareScenarios(report(), otherHardware)).toThrow('hardware/runtime differ');
  });

  it('accepts the checked-in full artifact against an identical clone', () => {
    const artifact = JSON.parse(
      readFileSync(new URL('../bench/agentmbx-baseline.json', import.meta.url), 'utf8'),
    );
    const comparison = compareScenarios(artifact, structuredClone(artifact));
    expect(comparison['local-direct-cli'].p95Speedup).toBe(1);
    expect(comparison['local-group-cli'].p95Speedup).toBe(1);
    expect(comparison['replay-10k-history-cli'].p95Speedup).toBe(1);
  });

  it('rejects false speedups with inconsistent delivery, replay, notification, or floor evidence', () => {
    const artifact = JSON.parse(
      readFileSync(new URL('../bench/agentmbx-baseline.json', import.meta.url), 'utf8'),
    );
    const tampered = (change) => {
      const candidate = structuredClone(artifact);
      for (const name of Object.keys(candidate.scenarios)) scaleScenario(candidate, name, 0.5);
      change(candidate);
      return candidate;
    };
    const cases = [
      {
        want: /delivery, loss/,
        change: (candidate) => {
          candidate.scenarios['local-direct-cli'].counters.messageLoss = 1;
          candidate.scenarios['local-direct-cli'].counters.delivered = 9;
        },
      },
      {
        want: /retry-scope|delivery, loss/,
        change: (candidate) => {
          delete candidate.scenarios['local-direct-cli'].counters;
        },
      },
      {
        want: /token evidence/,
        change: (candidate) => {
          candidate.scenarios['replay-10k-history-cli'].counters.stableIdsVerified = 0;
        },
      },
      {
        want: /notification|sample count/,
        change: (candidate) => {
          delete candidate.scenarios['local-direct-cli'].counters.notifyLatency;
        },
      },
      {
        want: /cloudRelay/,
        change: (candidate) => {
          delete candidate.unmeasured.cloudRelay;
        },
      },
      {
        want: /edge/,
        change: (candidate) => {
          candidate.unmeasured.edge.networkFloorMs = 'unknown';
        },
      },
      {
        want: /p95Ms does not match/,
        change: (candidate) => {
          candidate.scenarios['local-direct-cli'].latency.p95Ms /= 2;
        },
      },
      {
        want: /at least one/,
        change: (candidate) => {
          candidate.scenarios['local-direct-cli'].latency.samplesMs = [];
        },
      },
      {
        want: /token evidence/,
        change: (candidate) => {
          candidate.scenarios['replay-10k-history-cli'].resources.inputTokens = -1;
        },
      },
      {
        want: /backlog evidence/,
        change: (candidate) => {
          candidate.scenarios['inbox-1k-unread-cli'].counters.backlog = 0;
        },
      },
      {
        want: /meanMs is not finite/,
        change: (candidate) => {
          delete candidate.scenarios['local-direct-cli'].counters.notifyLatency.meanMs;
        },
      },
      {
        want: /local-group-cli p95Ms is not finite/,
        change: (candidate) => {
          delete candidate.scenarios['local-group-cli'].latency.p95Ms;
        },
      },
      {
        want: /cold start is not finite/,
        change: (candidate) => {
          delete candidate.scenarios['local-group-cli'].coldStartMs;
        },
      },
      {
        want: /steady-state samples do not align/,
        change: (candidate) => {
          const steady = candidate.scenarios['local-direct-cli'].steadyState;
          steady.samplesMs = steady.samplesMs.map((sample) => sample * 0.5);
          Object.assign(steady, summarize(steady.samplesMs));
        },
      },
    ];
    for (const { change, want } of cases) {
      expect(() => compareScenarios(artifact, tampered(change))).toThrow(want);
    }
    const p95Only = structuredClone(artifact);
    p95Only.scenarios['local-direct-cli'].latency.p95Ms /= 2;
    expect(() => compareScenarios(artifact, p95Only)).toThrow(/p95Ms does not match/);
    for (const field of ['node', 'platform', 'arch', 'cpu', 'totalMemoryBytes']) {
      const beforeMissing = structuredClone(artifact);
      const candidateMissing = structuredClone(artifact);
      delete beforeMissing.environment[field];
      delete candidateMissing.environment[field];
      expect(() => compareScenarios(beforeMissing, candidateMissing)).toThrow(/environment/);
    }
    const beforeNoDurability = structuredClone(artifact);
    const candidateNoDurability = structuredClone(artifact);
    delete beforeNoDurability.configuration.durability;
    delete candidateNoDurability.configuration.durability;
    expect(() => compareScenarios(beforeNoDurability, candidateNoDurability)).toThrow(
      'configuration durability is required',
    );
    const before = structuredClone(artifact);
    delete before.scenarios['replay-10k-history-cli'];
    const candidate = structuredClone(artifact);
    delete candidate.scenarios['replay-10k-history-cli'];
    expect(() => compareScenarios(before, candidate)).toThrow(
      'missing required scenario replay-10k-history-cli',
    );
  });

  it('rejects every deleted leaf from an otherwise valid faster artifact', () => {
    const artifact = report();
    const paths = [];
    const walk = (value, path = []) => {
      if (!value || typeof value !== 'object') {
        paths.push(path);
        return;
      }
      for (const key of Object.keys(value)) walk(value[key], [...path, key]);
    };
    walk(artifact);
    expect(paths.length).toBeGreaterThan(600);
    for (const path of paths) {
      const candidate = structuredClone(artifact);
      scaleScenario(candidate, 'local-direct-cli', 0.5);
      let target = candidate;
      for (const key of path.slice(0, -1)) target = target[key];
      delete target[path.at(-1)];
      expect(() => compareScenarios(artifact, candidate)).toThrow();
    }
  });

  it('accepts a measured cloud floor as an alternative to an unavailable gap', () => {
    const artifact = JSON.parse(
      readFileSync(new URL('../bench/agentmbx-baseline.json', import.meta.url), 'utf8'),
    );
    const before = structuredClone(artifact);
    const candidate = structuredClone(artifact);
    for (const value of [before, candidate]) {
      delete value.unmeasured.cloudRelay;
      const cloud = value.scenarios['local-direct-cli'];
      cloud.counters.networkFloorMs = 1.5;
      value.scenarios['cloud-direct-cli'] = cloud;
    }
    expect(compareScenarios(before, candidate)['cloud-direct-cli'].p95Speedup).toBe(1);
  });
});
