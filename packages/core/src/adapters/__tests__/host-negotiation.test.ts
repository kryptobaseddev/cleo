import {
  HOST_CAPABILITY_FEATURES,
  HOST_CAPABILITY_IDS,
  type HostCapabilityId,
  type HostManifest,
  type HostProbeResult,
  hostNegotiationSchema,
} from '@cleocode/contracts/host-plugin/manifest.js';
import { describe, expect, it } from 'vitest';
import { negotiateHostCapabilities } from '../host-negotiation.js';

const supportedContracts: Record<HostCapabilityId, readonly number[]> = {
  tasks: [1],
  evidence: [1],
  goals: [1],
  identity: [1],
  presence: [1],
  hooks: [1],
  spawn: [1],
  resume: [1],
  context: [1],
};

function makeManifest(): HostManifest {
  return {
    schema: 'cleo.host-manifest/v1',
    hostId: 'opencode',
    kind: 'harness',
    lifecycle: 'active',
    adapterVersion: '1.0.0',
    testedHostVersions: '1.x',
    detection: [],
    capabilities: Object.fromEntries(
      HOST_CAPABILITY_IDS.map((id) => [
        id,
        { contracts: [1], features: [...HOST_CAPABILITY_FEATURES[id]] },
      ]),
    ) as HostManifest['capabilities'],
  };
}

function makeProbe(): HostProbeResult {
  return {
    hostPresent: true,
    hostVersion: '1.2.3',
    versionTested: true,
    probedAt: '2026-12-22T03:00:00.000Z',
    capabilities: Object.fromEntries(
      HOST_CAPABILITY_IDS.map((id) => [id, { status: 'passed' }]),
    ) as HostProbeResult['capabilities'],
  };
}

function negotiate(manifest: HostManifest, probe: HostProbeResult) {
  return negotiateHostCapabilities(manifest, { supportedContracts, probe });
}

describe('host capability negotiation', () => {
  it('returns ready with the highest common contract and a schema-valid report', () => {
    const manifest = makeManifest();
    manifest.capabilities.tasks.contracts = [1, 2];
    const report = negotiateHostCapabilities(manifest, {
      supportedContracts: { ...supportedContracts, tasks: [1, 2] },
      probe: makeProbe(),
    });
    expect(report.capabilities.tasks).toEqual({
      state: 'ready',
      contract: 2,
      missing: [],
      reason: null,
      fallback: null,
      fix: null,
    });
    expect(hostNegotiationSchema.parse(report)).toEqual(report);
  });

  it('returns degraded with missing features, fallback and a runnable fix', () => {
    const manifest = makeManifest();
    manifest.capabilities.tasks = {
      contracts: [1],
      features: ['cli', 'board-view'],
      reason: 'MCP is not installed',
      fallback: 'Use the CLEO CLI',
      task: 'T15436',
    };
    expect(negotiate(manifest, makeProbe()).capabilities.tasks).toEqual({
      state: 'degraded',
      contract: 1,
      missing: ['mcp'],
      reason: 'MCP is not installed',
      fallback: 'Use the CLEO CLI',
      fix: 'cleo show T15436',
    });
  });

  it('returns unavailable when no contract is declared', () => {
    const manifest = makeManifest();
    manifest.capabilities.tasks = {
      contracts: [],
      features: [...HOST_CAPABILITY_FEATURES.tasks],
      reason: 'Tasks are not wired',
    };
    expect(negotiate(manifest, makeProbe()).capabilities.tasks.state).toBe('unavailable');
    expect(negotiate(manifest, makeProbe()).capabilities.tasks.reason).toBe('Tasks are not wired');
  });

  it('returns unavailable for an unknown contract major', () => {
    const manifest = makeManifest();
    manifest.capabilities.tasks.contracts = [99];
    const result = negotiate(manifest, makeProbe()).capabilities.tasks;
    expect(result.state).toBe('unavailable');
    expect(result.contract).toBeNull();
    expect(result.reason).toContain('No common contract version');
  });

  it('returns unavailable when the host is absent or frozen', () => {
    const absent = makeProbe();
    absent.hostPresent = false;
    expect(negotiate(makeManifest(), absent).capabilities.tasks.reason).toBe('Host is absent');

    const frozen = makeManifest();
    frozen.lifecycle = 'frozen';
    frozen.lifecycleReason = 'Frozen under ADR-098';
    expect(negotiate(frozen, makeProbe()).capabilities.tasks).toMatchObject({
      state: 'unavailable',
      reason: 'Frozen under ADR-098',
    });

    const discovery = makeManifest();
    discovery.lifecycle = 'discovery';
    discovery.lifecycleReason = 'Runtime integration is unverified';
    expect(negotiate(discovery, makeProbe()).capabilities.tasks).toMatchObject({
      state: 'unavailable',
      reason: 'Runtime integration is unverified',
    });
  });

  it('returns unavailable when the capability probe fails', () => {
    const probe = makeProbe();
    probe.capabilities.tasks = { status: 'failed', reason: 'Hook probe timed out' };
    expect(negotiate(makeManifest(), probe).capabilities.tasks).toMatchObject({
      state: 'unavailable',
      reason: 'Hook probe timed out',
    });
  });

  it('returns unverified when the capability probe did not run', () => {
    const probe = makeProbe();
    delete probe.capabilities.tasks;
    expect(negotiate(makeManifest(), probe).capabilities.tasks).toMatchObject({
      state: 'unverified',
      contract: 1,
      reason: 'Capability probe did not run',
    });
  });

  it('returns unverified when no host version was tested', () => {
    const manifest = makeManifest();
    manifest.testedHostVersions = null;
    expect(negotiate(manifest, makeProbe()).capabilities.tasks).toMatchObject({
      state: 'unverified',
      reason: 'No host version has been tested',
    });
  });

  it('returns unverified when the host version is outside the tested range', () => {
    const probe = makeProbe();
    probe.hostVersion = '2.0.0';
    probe.versionTested = false;
    expect(negotiate(makeManifest(), probe).capabilities.tasks).toMatchObject({
      state: 'unverified',
      reason: 'Host version 2.0.0 is outside tested range 1.x',
    });
  });

  it('applies unavailable, unverified and degraded in that precedence order', () => {
    const manifest = makeManifest();
    manifest.capabilities.tasks.features = ['cli'];
    manifest.capabilities.tasks.reason = 'MCP and board view are missing';
    const probe = makeProbe();
    delete probe.capabilities.tasks;
    expect(negotiate(manifest, probe).capabilities.tasks.state).toBe('unverified');
    probe.hostPresent = false;
    expect(negotiate(manifest, probe).capabilities.tasks.state).toBe('unavailable');
    probe.hostPresent = true;
    probe.capabilities.tasks = { status: 'passed' };
    expect(negotiate(manifest, probe).capabilities.tasks.state).toBe('degraded');
  });
});
