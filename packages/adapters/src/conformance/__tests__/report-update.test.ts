import { describe, expect, it } from 'vitest';
import { assertExpectedReportUpdateAllowed } from '../define-host-test.js';

describe('expected report updates', () => {
  it('refuses UPDATE_HOST_CONFORMANCE in CI', () => {
    expect(() =>
      assertExpectedReportUpdateAllowed({ CI: 'true', UPDATE_HOST_CONFORMANCE: '1' }),
    ).toThrow(/forbidden in CI/);
  });

  it('allows an explicit local report update', () => {
    expect(() => assertExpectedReportUpdateAllowed({ UPDATE_HOST_CONFORMANCE: '1' })).not.toThrow();
  });
});
