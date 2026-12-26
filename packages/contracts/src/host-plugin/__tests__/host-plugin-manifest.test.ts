import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  HOST_CAPABILITY_FEATURES,
  HOST_CAPABILITY_IDS,
  type HostCapabilityId,
  type HostManifest,
  type HostPorts,
  hostManifestSchema,
} from '../index.js';

function readyManifest(): HostManifest {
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

describe('host-plugin manifest schema', () => {
  it('accepts all nine fully declared capabilities and ignores unknown optional fields', () => {
    const parsed = hostManifestSchema.parse({ ...readyManifest(), optionalFutureField: true });
    expect(Object.keys(parsed.capabilities)).toEqual(HOST_CAPABILITY_IDS);
  });

  it('refuses an unknown manifest schema major', () => {
    const future = { ...readyManifest(), schema: 'cleo.host-manifest/v99' };
    expect(hostManifestSchema.safeParse(future).success).toBe(false);
  });

  it('requires every capability and rejects a feature outside its closed list', () => {
    const missing = readyManifest();
    delete (missing.capabilities as Partial<HostManifest['capabilities']>).tasks;
    expect(hostManifestSchema.safeParse(missing).success).toBe(false);

    const unknown = readyManifest();
    unknown.capabilities.tasks.features.push('invented-feature');
    expect(hostManifestSchema.safeParse(unknown).success).toBe(false);
  });

  it('requires reasons for partial and non-active hosts', () => {
    const partial = readyManifest();
    partial.capabilities.tasks.features = ['cli'];
    expect(hostManifestSchema.safeParse(partial).success).toBe(false);
    partial.capabilities.tasks.reason = 'MCP is not installed';
    partial.capabilities.tasks.fallback = 'Use the CLEO CLI';
    expect(hostManifestSchema.safeParse(partial).success).toBe(true);

    const frozen = { ...readyManifest(), hostId: 'pi', lifecycle: 'frozen' as const };
    expect(hostManifestSchema.safeParse(frozen).success).toBe(false);
    frozen.lifecycleReason = 'Frozen under ADR-098';
    expect(hostManifestSchema.safeParse(frozen).success).toBe(true);
  });

  it('exports typed ports for all nine capabilities', () => {
    expectTypeOf<HostPorts>().toMatchTypeOf<Record<HostCapabilityId, object>>();
    expect(HOST_CAPABILITY_IDS).toHaveLength(9);
  });
});
