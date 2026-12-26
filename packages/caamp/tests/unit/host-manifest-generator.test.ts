import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import registry from '../../providers/registry.json' with { type: 'json' };
import { generateHostManifests } from '../../scripts/generate-host-manifests.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

describe('host manifest generation', () => {
  it('keeps the contracts output in sync with the registry', () => {
    expect(() =>
      execFileSync('pnpm', ['--filter', '@cleocode/caamp', 'run', 'gen:host-manifests:check'], {
        cwd: repoRoot,
        stdio: 'pipe',
      }),
    ).not.toThrow();
  });

  it('rejects a host capability the provider does not support', () => {
    const invalid = structuredClone(registry) as Parameters<typeof generateHostManifests>[0];
    const spawn = invalid.providers.opencode.capabilities?.spawn;
    if (!spawn) throw new Error('OpenCode spawn fixture is missing');
    spawn.supportsProgrammaticSpawn = false;
    expect(() => generateHostManifests(invalid)).toThrow(
      'opencode: hosts declares spawn without providers support',
    );
  });
});
