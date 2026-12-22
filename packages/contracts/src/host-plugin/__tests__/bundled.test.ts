import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import registry from '../../../../caamp/providers/registry.json' with { type: 'json' };
import { BUNDLED_HOST_MANIFESTS, type HostManifest, hostManifestSchema } from '../index.js';

const caampProviderSchema = z.object({
  instructionReferences: z.array(z.string()).optional(),
  pathSkills: z.string().optional(),
  pathProjectSkills: z.string().optional(),
  capabilities: z
    .object({
      spawn: z
        .object({
          supportsProgrammaticSpawn: z.boolean().optional(),
          supportsParallelSpawn: z.boolean().optional(),
        })
        .optional(),
      hooks: z.object({ supported: z.array(z.string()) }).optional(),
      skills: z.object({}).optional(),
    })
    .optional(),
});
type CaampProvider = z.infer<typeof caampProviderSchema>;
const providers = z.record(z.string(), caampProviderSchema).parse(registry.providers);

function registryContradictions(manifest: HostManifest, provider: CaampProvider): string[] {
  const contradictions: string[] = [];
  const spawn = manifest.capabilities.spawn;
  const spawnDeclared = spawn.contracts.length > 0;
  const registrySpawn = provider.capabilities?.spawn?.supportsProgrammaticSpawn ?? false;
  if (spawnDeclared !== registrySpawn) {
    contradictions.push(`${manifest.hostId}: spawn declaration differs from CAAMP`);
  }
  const parallelDeclared = spawn.features.includes('parallel');
  const registryParallel = provider.capabilities?.spawn?.supportsParallelSpawn ?? false;
  if (parallelDeclared !== registryParallel) {
    contradictions.push(`${manifest.hostId}: parallel spawn declaration differs from CAAMP`);
  }

  const hooksDeclared = manifest.capabilities.hooks.contracts.length > 0;
  const registryHooks = (provider.capabilities?.hooks?.supported.length ?? 0) > 0;
  if (hooksDeclared !== registryHooks) {
    contradictions.push(`${manifest.hostId}: hook declaration differs from CAAMP`);
  }

  const context = manifest.capabilities.context.features;
  const instructionsDeclared = context.includes('instruction-file');
  const registryInstructions = (provider.instructionReferences?.length ?? 0) > 0;
  if (instructionsDeclared !== registryInstructions) {
    contradictions.push(`${manifest.hostId}: instruction-file declaration differs from CAAMP`);
  }
  const skillsDeclared = context.includes('skills');
  const registrySkills =
    (provider.pathSkills?.length ?? 0) > 0 ||
    (provider.pathProjectSkills?.length ?? 0) > 0 ||
    provider.capabilities?.skills !== undefined;
  if (skillsDeclared !== registrySkills) {
    contradictions.push(`${manifest.hostId}: skills declaration differs from CAAMP`);
  }
  return contradictions;
}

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

  it('matches the overlapping CAAMP capability declarations', () => {
    for (const manifest of BUNDLED_HOST_MANIFESTS) {
      const provider = providers[manifest.hostId];
      if (!provider) continue;
      expect(registryContradictions(manifest, provider), manifest.hostId).toEqual([]);
    }
  });

  it('fails when a manifest contradicts the CAAMP registry', () => {
    const manifest = structuredClone(
      BUNDLED_HOST_MANIFESTS.find((candidate) => candidate.hostId === 'opencode'),
    );
    expect(manifest).toBeDefined();
    if (!manifest) return;
    manifest.capabilities.spawn.contracts = [];
    manifest.capabilities.spawn.features = [];
    expect(registryContradictions(manifest, providers.opencode)).toContain(
      'opencode: spawn declaration differs from CAAMP',
    );
  });
});
