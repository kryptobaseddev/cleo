import { describe, expect, it } from 'vitest';
import { BUNDLED_HOST_MANIFESTS, hostManifestSchema } from '../index.js';

describe('bundled host manifests', () => {
  it('validates every host named by the specification', () => {
    expect(BUNDLED_HOST_MANIFESTS.map((manifest) => manifest.hostId).sort()).toEqual(
      [
        'antigravity',
        'claude-code',
        'codex',
        'kimi',
        'opencode',
        'opencode-goal',
        'orca',
        'pi',
        't3-code',
      ].sort(),
    );
    for (const manifest of BUNDLED_HOST_MANIFESTS) {
      expect(hostManifestSchema.safeParse(manifest).success, manifest.hostId).toBe(true);
    }
  });

  it('records Pi as frozen under ADR-098', () => {
    const pi = BUNDLED_HOST_MANIFESTS.find((manifest) => manifest.hostId === 'pi');
    expect(pi).toMatchObject({ lifecycle: 'frozen', lifecycleReason: 'Frozen under ADR-098' });
  });

  it('degrades capabilities that the adapter code does not prove', () => {
    const pi = BUNDLED_HOST_MANIFESTS.find((manifest) => manifest.hostId === 'pi');
    expect(pi?.capabilities.hooks).toMatchObject({ contracts: [], features: [] });
    expect(pi?.capabilities.spawn.features).not.toContain('lead-tool-strip');
    expect(pi?.capabilities.spawn.features).not.toContain('exact-stop');

    const codex = BUNDLED_HOST_MANIFESTS.find((manifest) => manifest.hostId === 'codex');
    expect(codex?.capabilities.spawn).toMatchObject({ contracts: [], features: [] });

    const opencode = BUNDLED_HOST_MANIFESTS.find((manifest) => manifest.hostId === 'opencode');
    expect(opencode?.capabilities.hooks.features).not.toContain('prompt-submit');
    expect(opencode?.capabilities.hooks.features).not.toContain('pre-compact');
    expect(opencode?.capabilities.spawn.features).not.toContain('mcp-profile');
    expect(opencode?.capabilities.spawn.features).not.toContain('model-choice');

    const claude = BUNDLED_HOST_MANIFESTS.find((manifest) => manifest.hostId === 'claude-code');
    expect(claude?.capabilities.hooks.features).not.toContain('pre-compact');
    expect(claude?.capabilities.spawn.features).toContain('lead-tool-strip');
    expect(claude?.capabilities.spawn.features).not.toContain('model-choice');

    const orca = BUNDLED_HOST_MANIFESTS.find((manifest) => manifest.hostId === 'orca');
    expect(orca?.capabilities.presence).toMatchObject({ contracts: [], features: [] });
    expect(orca?.capabilities.identity.features).not.toContain('native-session-id');
    expect(orca?.capabilities.identity.features).not.toContain('resumable-id');
    expect(orca?.capabilities.identity.features).toContain('mailbox-claim');

    const kimi = BUNDLED_HOST_MANIFESTS.find((manifest) => manifest.hostId === 'kimi');
    expect(kimi?.capabilities.identity.features).not.toContain('native-session-id');
    expect(kimi?.capabilities.identity.features).toContain('mailbox-claim');
  });
});
