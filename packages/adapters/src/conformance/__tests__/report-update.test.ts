import { describe, expect, it } from 'vitest';
import { assertExpectedReportUpdateAllowed } from '../define-host-test.js';

describe('expected report updates', () => {
  it.each(['CI', 'GITHUB_ACTIONS'])('refuses UPDATE_HOST_CONFORMANCE in CI', (key) => {
    expect(() =>
      assertExpectedReportUpdateAllowed({ [key]: 'true', UPDATE_HOST_CONFORMANCE: '1' }),
    ).toThrow(/forbidden in CI/);
  });

  it('allows an explicit local report update', () => {
    expect(() => assertExpectedReportUpdateAllowed({ UPDATE_HOST_CONFORMANCE: '1' })).not.toThrow();
  });
});
