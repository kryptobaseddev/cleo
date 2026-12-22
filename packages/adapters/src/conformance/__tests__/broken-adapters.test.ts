import { BUNDLED_HOST_MANIFESTS } from '@cleocode/contracts/host-plugin/index.js';
import { negotiateHostCapabilities } from '@cleocode/core/adapters/host-negotiation';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostConformanceFixture } from '../fixture.js';
import { runHostConformance, runHostConformanceScenario } from '../suite.js';
import type {
  HostConformanceFixture,
  HostConformanceScenarioId,
  HostFixtureFaults,
} from '../types.js';

const manifest = BUNDLED_HOST_MANIFESTS.find((candidate) => candidate.hostId === 'claude-code');
if (!manifest) throw new Error('Claude Code manifest is missing');

const cases: Array<{
  name: string;
  faults: HostFixtureFaults;
  scenario: HostConformanceScenarioId;
  peerFaults?: HostFixtureFaults;
  goalRuntime?: boolean;
  readyTasks?: boolean;
  readyResume?: boolean;
  expectGoalTicks?: number;
}> = [
  { name: 'lost worker identity', faults: { lostWorkerIdentity: true }, scenario: 'C-15' },
  { name: 'unstripped lead', faults: { unstrippedLead: true }, scenario: 'C-16' },
  { name: 'local-only completion', faults: { localOnlyCompletion: true }, scenario: 'C-04' },
  { name: 'silent degradation', faults: { silentDegradation: true }, scenario: 'C-20' },
  { name: 'mailbox identity failure', faults: { mailboxIdentityFailure: true }, scenario: 'C-10' },
  { name: 'same-host peer', faults: { sameHostPeer: true }, scenario: 'C-01' },
  { name: 'drifted adapter manifest', faults: { driftedManifest: true }, scenario: 'C-01' },
  {
    name: 'declared identity unavailable',
    faults: { unavailableDeclaredIdentity: true },
    scenario: 'C-08',
  },
  {
    name: 'ready task route degradation',
    faults: { readyTaskDegradation: true },
    scenario: 'C-20',
    readyTasks: true,
  },
  {
    name: 'ready resume degradation',
    faults: { readyResumeDegradation: true },
    scenario: 'C-20',
    readyResume: true,
  },
  {
    name: 'dropped peer handoff',
    faults: {},
    peerFaults: { droppedPeerHandoff: true },
    scenario: 'C-10',
  },
  {
    name: 'goal tick refused before decoding',
    faults: { goalTickRefusal: true },
    scenario: 'C-07',
    goalRuntime: true,
    expectGoalTicks: 0,
  },
  {
    name: 'undeclared turn-end hook',
    faults: {},
    peerFaults: { undeclaredHookEvent: true },
    scenario: 'C-07',
    goalRuntime: true,
    expectGoalTicks: 0,
  },
];

describe('deliberately broken host adapters', () => {
  const fixtures: HostConformanceFixture[] = [];
  afterEach(() => {
    for (const fixture of fixtures.splice(0)) fixture.dispose();
  });
  for (const testCase of cases) {
    it(`rejects ${testCase.name}`, async () => {
      const base = testCase.goalRuntime
        ? BUNDLED_HOST_MANIFESTS.find((candidate) => candidate.hostId === 'opencode-goal')
        : manifest;
      if (!base) throw new Error('Broken-adapter manifest is missing');
      const source = structuredClone(base);
      if (testCase.readyTasks || testCase.readyResume) source.testedHostVersions = '1.x';
      if (testCase.readyTasks) {
        source.capabilities.tasks.features = ['cli', 'mcp', 'board-view'];
      }
      if (testCase.readyResume) {
        source.capabilities.resume.features = ['auto-deliver', 'after-compact'];
      }
      const fixture = createHostConformanceFixture(
        source,
        testCase.faults,
        testCase.peerFaults ?? {},
      );
      fixtures.push(fixture);
      if (testCase.readyTasks || testCase.readyResume) {
        const negotiation = negotiateHostCapabilities(source, {
          supportedContracts: {
            tasks: [1],
            evidence: [1],
            goals: [1],
            identity: [1],
            presence: [1],
            hooks: [1],
            spawn: [1],
            resume: [1],
            context: [1],
          },
          probe: await fixture.plugin.probe({
            projectRoot: fixture.projectRoot,
            env: fixture.env,
            timeoutMs: 1000,
          }),
        });
        await expect(runHostConformanceScenario('C-20', fixture, negotiation)).rejects.toThrow();
        return;
      }
      const report = await runHostConformance(fixture);
      expect(report.scenarios[testCase.scenario].result).toBe('fail');
      for (const [id, scenario] of Object.entries(report.scenarios)) {
        if (id !== testCase.scenario) {
          expect(scenario.result, `${id}: ${scenario.detail ?? 'unexpected failure'}`).not.toBe(
            'fail',
          );
        }
      }
      if (testCase.expectGoalTicks !== undefined) {
        expect(fixture.state.goalTicks).toBe(testCase.expectGoalTicks);
      }
    });
  }

  it('accepts an adapter that omits undeclared ports', async () => {
    const fixture = createHostConformanceFixture(manifest, { minimalPorts: true });
    fixtures.push(fixture);
    const report = await runHostConformance(fixture);
    const failures = Object.entries(report.scenarios).filter(
      ([, scenario]) => scenario.result === 'fail',
    );
    expect(failures).toEqual([]);
  });
});
