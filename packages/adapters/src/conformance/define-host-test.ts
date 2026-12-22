import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUNDLED_HOST_MANIFESTS } from '@cleocode/contracts/host-plugin/index.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostConformanceFixture } from './fixture.js';
import { assertHostConformancePassed, runHostConformance } from './suite.js';
import type { HostConformanceFixture, HostConformanceReport } from './types.js';

/** Register the pinned contract-tier report test for one bundled host. */
export function defineBundledHostConformance(hostId: string): void {
  const manifest = BUNDLED_HOST_MANIFESTS.find((candidate) => candidate.hostId === hostId);
  if (!manifest) throw new Error(`Unknown bundled host: ${hostId}`);
  const fixtures: HostConformanceFixture[] = [];
  afterEach(() => {
    for (const fixture of fixtures.splice(0)) fixture.dispose();
  });
  describe(`${hostId} host conformance`, () => {
    it('matches its checked-in contract report without live access', async () => {
      const fixture = createHostConformanceFixture(manifest);
      fixtures.push(fixture);
      const actual = await runHostConformance(fixture);
      assertHostConformancePassed(actual);
      const expectedPath = join(
        dirname(fileURLToPath(import.meta.url)),
        'expected',
        `${hostId}.json`,
      );
      if (process.env.UPDATE_HOST_CONFORMANCE === '1') {
        writeFileSync(expectedPath, `${JSON.stringify(actual, null, 2)}\n`);
      }
      const expected = JSON.parse(readFileSync(expectedPath, 'utf8')) as HostConformanceReport;
      expect(actual).toEqual(expected);
      expect(actual.live.status).toBe('not-run');
      expect(fixture.env.HOME).toBe(fixture.projectRoot);
      expect(Object.keys(fixture.env).some((key) => /TOKEN|SECRET|CREDENTIAL/.test(key))).toBe(
        false,
      );
    });
  });
}
