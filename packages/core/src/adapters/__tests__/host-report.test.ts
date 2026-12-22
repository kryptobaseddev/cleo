import {
  HOST_CAPABILITY_IDS,
  type HostProbeResult,
} from '@cleocode/contracts/host-plugin/index.js';
import { describe, expect, it } from 'vitest';
import { formatHostNegotiation, negotiateBundledHost } from '../host-report.js';

function unprobedHost(): HostProbeResult {
  return {
    hostPresent: true,
    hostVersion: null,
    versionTested: false,
    probedAt: '2026-12-22T03:00:00.000Z',
    capabilities: {},
  };
}

describe('bundled host report', () => {
  it('returns null for an unknown host', () => {
    expect(negotiateBundledHost('not-a-host', unprobedHost(), '/repo')).toBeNull();
  });

  it('reports unprobed capabilities as unverified with declared gaps', () => {
    const report = negotiateBundledHost('opencode', unprobedHost(), '/repo');
    expect(report?.capabilities.tasks).toMatchObject({
      state: 'unverified',
      reason: 'Capability probe did not run',
      missing: ['mcp', 'board-view'],
    });
    expect(report?.capabilities.identity.state).toBe('unavailable');
  });

  it('keeps Pi unavailable under its frozen lifecycle', () => {
    expect(negotiateBundledHost('pi', unprobedHost(), '/repo')?.capabilities.spawn).toMatchObject({
      state: 'unavailable',
      reason: 'Frozen under ADR-098',
    });
  });

  it('prints every capability and the reason for degraded states', () => {
    const report = negotiateBundledHost('opencode', unprobedHost(), '/repo');
    expect(report).not.toBeNull();
    if (!report) return;
    report.capabilities.tasks = {
      state: 'degraded',
      contract: 1,
      missing: ['mcp'],
      reason: 'MCP is not installed',
      fallback: 'Use the CLEO CLI',
      fix: 'cleo show T15436',
    };
    const text = formatHostNegotiation(report);
    for (const id of HOST_CAPABILITY_IDS) expect(text).toContain(`${id}:`);
    expect(text).toContain('tasks: degraded (contract 1)');
    expect(text).toContain('reason: MCP is not installed');
    expect(text).toContain('missing: mcp');
    expect(text).toContain('fallback: Use the CLEO CLI');
    expect(text).toContain('fix: cleo show T15436');
  });
});
