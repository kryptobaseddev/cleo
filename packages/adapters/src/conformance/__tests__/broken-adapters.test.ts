import { BUNDLED_HOST_MANIFESTS } from '@cleocode/contracts/host-plugin/index.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostConformanceFixture } from '../fixture.js';
import { runHostConformance } from '../suite.js';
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
}> = [
  { name: 'lost worker identity', faults: { lostWorkerIdentity: true }, scenario: 'C-15' },
  { name: 'unstripped lead', faults: { unstrippedLead: true }, scenario: 'C-16' },
  { name: 'local-only completion', faults: { localOnlyCompletion: true }, scenario: 'C-04' },
  { name: 'silent degradation', faults: { silentDegradation: true }, scenario: 'C-20' },
];

describe('deliberately broken host adapters', () => {
  const fixtures: HostConformanceFixture[] = [];
  afterEach(() => {
    for (const fixture of fixtures.splice(0)) fixture.dispose();
  });
  for (const testCase of cases) {
    it(`rejects ${testCase.name}`, async () => {
      const fixture = createHostConformanceFixture(manifest, testCase.faults);
      fixtures.push(fixture);
      const report = await runHostConformance(fixture);
      expect(report.scenarios[testCase.scenario].result).toBe('fail');
      for (const [id, scenario] of Object.entries(report.scenarios)) {
        if (id !== testCase.scenario) {
          expect(scenario.result, `${id}: ${scenario.detail ?? 'unexpected failure'}`).not.toBe(
            'fail',
          );
        }
      }
    });
  }
});
