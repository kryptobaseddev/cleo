import {
  HOST_CAPABILITY_FEATURES,
  HOST_CAPABILITY_IDS,
  type HostCapabilityId,
  type HostCapabilityNegotiation,
  type HostManifest,
  type HostNegotiation,
  type HostProbeResult,
} from '@cleocode/contracts/host-plugin/manifest.js';

/** Contract versions and probe facts supplied by the CLEO runtime. */
export interface HostNegotiationInput {
  /** Contract major versions CLEO supports for each capability. */
  supportedContracts: Record<HostCapabilityId, readonly number[]>;
  /**
   * Read-only observations from the host adapter.
   * @defaultValue No implicit default; the caller supplies the current probe result.
   */
  probe: HostProbeResult;
}

/**
 * Negotiate every host capability without I/O or host-specific branches.
 *
 * @remarks Unavailable takes precedence over unverified, degraded and ready;
 * the highest mutually supported contract is always reported.
 * @param manifest - Validated host manifest.
 * @param input - CLEO's supported versions and the adapter's probe facts.
 * @returns A complete report with one state and remediation per capability.
 * @example
 * ```typescript
 * const report = negotiateHostCapabilities(manifest, input);
 * ```
 */
export function negotiateHostCapabilities(
  manifest: HostManifest,
  input: HostNegotiationInput,
): HostNegotiation {
  const capabilities = {} as Record<HostCapabilityId, HostCapabilityNegotiation>;

  for (const id of HOST_CAPABILITY_IDS) {
    const declaration = manifest.capabilities[id];
    const declaredFeatures = new Set(declaration.features);
    const missing = (HOST_CAPABILITY_FEATURES[id] as readonly string[]).filter(
      (feature) => !declaredFeatures.has(feature),
    );
    const commonContracts = declaration.contracts.filter((version) =>
      input.supportedContracts[id].includes(version),
    );
    const contract = commonContracts.length > 0 ? Math.max(...commonContracts) : null;
    const probe = input.probe.capabilities[id];
    const fix = declaration.task ? `cleo show ${declaration.task}` : null;
    const fallback = declaration.fallback ?? null;
    let result: HostCapabilityNegotiation;

    if (manifest.lifecycle !== 'active') {
      result = {
        state: 'unavailable',
        contract,
        missing,
        reason: manifest.lifecycleReason ?? `Host lifecycle is ${manifest.lifecycle}`,
        fallback,
        fix,
      };
    } else if (!input.probe.hostPresent) {
      result = {
        state: 'unavailable',
        contract,
        missing,
        reason: 'Host is absent',
        fallback,
        fix,
      };
    } else if (declaration.contracts.length === 0) {
      result = {
        state: 'unavailable',
        contract,
        missing,
        reason: declaration.reason ?? 'No contract version is declared',
        fallback,
        fix,
      };
    } else if (contract === null) {
      result = {
        state: 'unavailable',
        contract,
        missing,
        reason: `No common contract version; CLEO supports ${input.supportedContracts[id].join(', ') || 'none'}`,
        fallback,
        fix,
      };
    } else if (probe?.status === 'failed') {
      result = {
        state: 'unavailable',
        contract,
        missing,
        reason: probe.reason ?? declaration.reason ?? `${id} probe failed`,
        fallback,
        fix,
      };
    } else if (!probe) {
      result = {
        state: 'unverified',
        contract,
        missing,
        reason: 'Capability probe did not run',
        fallback,
        fix,
      };
    } else if (manifest.testedHostVersions === null) {
      result = {
        state: 'unverified',
        contract,
        missing,
        reason: 'No host version has been tested',
        fallback,
        fix,
      };
    } else if (!input.probe.versionTested) {
      result = {
        state: 'unverified',
        contract,
        missing,
        reason: `Host version ${input.probe.hostVersion ?? 'unknown'} is outside tested range ${manifest.testedHostVersions}`,
        fallback,
        fix,
      };
    } else if (missing.length > 0) {
      result = {
        state: 'degraded',
        contract,
        missing,
        reason: declaration.reason ?? `Missing features: ${missing.join(', ')}`,
        fallback,
        fix,
      };
    } else {
      result = { state: 'ready', contract, missing, reason: null, fallback: null, fix: null };
    }

    capabilities[id] = result;
  }

  return {
    hostId: manifest.hostId,
    hostVersion: input.probe.hostVersion,
    capabilities,
    probedAt: input.probe.probedAt,
  };
}
