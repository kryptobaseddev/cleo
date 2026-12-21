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

const report = (p95 = 100) => ({
  schema: 'cleo.agentmbx-baseline/v1',
  valid: true,
  configuration: { runs: 2, payloadBytes: 1024, backlog: 1000, history: 10000 },
  environment: {
    node: 'v24',
    platform: 'test',
    arch: 'test',
    cpu: 'fixture',
    totalMemoryBytes: 100,
  },
  scenarios: {
    direct: { latency: { count: 2, p50Ms: p95 / 2, p95Ms: p95 } },
  },
});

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
    const candidate = report(1);
    candidate.scenarios.direct.latency.p50Ms = 0.25;
    expect(compareScenarios(report(100), candidate)).toEqual({
      direct: {
        baselineP95Ms: 100,
        candidateP95Ms: 1,
        p95Speedup: 100,
        baselineP50Ms: 50,
        candidateP50Ms: 0.25,
      },
    });
  });

  it('refuses invalid, missing, zero-latency, or different-workload comparisons', () => {
    expect(() => compareScenarios({ ...report(), valid: false }, report())).toThrow('both reports');
    expect(() => compareScenarios(report(), { ...report(), scenarios: {} })).toThrow('missing');
    expect(() => compareScenarios(report(), report(0))).toThrow('non-positive');
    const different = report();
    different.configuration.runs = 3;
    expect(() => compareScenarios(report(), different)).toThrow('workloads differ');
    const otherHardware = report();
    otherHardware.environment.cpu = 'other';
    expect(() => compareScenarios(report(), otherHardware)).toThrow('hardware/runtime differ');
  });
});
