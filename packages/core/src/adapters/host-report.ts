import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  BUNDLED_HOST_MANIFESTS,
  HOST_CAPABILITY_IDS,
  type HostCapabilityId,
  type HostNegotiation,
  type HostProbeResult,
} from '@cleocode/contracts/host-plugin/index.js';
import { detectProvider } from './discovery.js';
import { negotiateHostCapabilities } from './host-negotiation.js';

const SUPPORTED_CONTRACTS: Record<HostCapabilityId, readonly number[]> = {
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

/**
 * Negotiate one bundled host without claiming an adapter probe ran.
 *
 * @remarks Detection is read-only; an absent probe produces unverified or
 * unavailable states rather than evidence that a capability works.
 * @param hostId - Stable host identifier from the bundled manifest.
 * @param probe - Optional observed facts, primarily for installed-host probes and tests.
 * @defaultValue undefined; detection supplies only host-presence evidence.
 * @param projectRoot - Canonical checkout used for project-relative detection.
 * @returns The negotiation report, or null when the host is unknown.
 * @example
 * ```typescript
 * const report = negotiateBundledHost('opencode', undefined, '/repo');
 * ```
 */
export function negotiateBundledHost(
  hostId: string,
  probe: HostProbeResult | undefined,
  projectRoot: string,
): HostNegotiation | null {
  const manifest = BUNDLED_HOST_MANIFESTS.find((candidate) => candidate.hostId === hostId);
  if (!manifest) return null;
  const detection = manifest.detection.map((pattern) => {
    if (pattern.type !== 'file') return pattern;
    let path = pattern.pattern;
    if (path === '$HOME' || path.startsWith('$HOME/')) {
      path = join(homedir(), path.slice(5));
    } else if (path === '~' || path.startsWith('~/')) {
      path = join(homedir(), path.slice(1));
    }
    return path.startsWith('/')
      ? { ...pattern, pattern: path }
      : { ...pattern, pattern: resolve(projectRoot, path) };
  });
  const observed =
    probe ??
    ({
      hostPresent: manifest.lifecycle === 'active' && detectProvider(detection),
      hostVersion: null,
      versionTested: false,
      probedAt: new Date().toISOString(),
      capabilities: {},
    } satisfies HostProbeResult);
  return negotiateHostCapabilities(manifest, {
    supportedContracts: SUPPORTED_CONTRACTS,
    probe: observed,
  });
}

/**
 * Render every negotiated capability and its remediation as readable text.
 *
 * @remarks Non-ready states retain their reason, missing features, fallback and
 * runnable fix, so degraded support is visible in both human and JSON output.
 * @param report - Complete host negotiation report.
 * @returns One line per capability, with reasons, missing features and fallbacks.
 * @example
 * ```typescript
 * const text = formatHostNegotiation(report);
 * ```
 */
export function formatHostNegotiation(report: HostNegotiation): string {
  const lines = [`Host ${report.hostId} (${report.hostVersion ?? 'version unverified'})`];
  for (const id of HOST_CAPABILITY_IDS) {
    const capability = report.capabilities[id];
    lines.push(`${id}: ${capability.state} (contract ${capability.contract ?? 'none'})`);
    if (capability.reason) lines.push(`  reason: ${capability.reason}`);
    if (capability.missing.length > 0) lines.push(`  missing: ${capability.missing.join(', ')}`);
    if (capability.fallback) lines.push(`  fallback: ${capability.fallback}`);
    if (capability.fix) lines.push(`  fix: ${capability.fix}`);
  }
  return lines.join('\n');
}
