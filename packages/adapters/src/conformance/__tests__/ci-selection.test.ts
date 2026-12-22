import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const conformanceFile =
  'packages/adapters/src/conformance/__tests__/claude-code.conformance.test.ts';

if (!existsSync(resolve(root, 'packages/core/dist/tasks/affected-tests.js'))) {
  throw new Error('CI selection proof requires the built core; run pnpm run build first');
}

describe('host conformance CI selection', () => {
  it('runs from the existing adapters project in the root vitest config', () => {
    const config = readFileSync(resolve(root, 'vitest.config.ts'), 'utf8');
    expect(config).toContain("'packages/adapters/vitest.config.ts'");
  });

  it.each([
    'packages/contracts/src/host-plugin/manifest.ts',
    'packages/core/src/adapters/host-negotiation.ts',
    'packages/caamp/src/core/registry/providers.ts',
  ])('selects the host suite when %s changes', (changed) => {
    const output = execFileSync(
      process.execPath,
      ['scripts/ci-affected-test-projects.mjs', '--changed', changed],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    expect(
      output.includes(conformanceFile) || output.includes('--project @cleocode/adapters'),
      output,
    ).toBe(true);
  });
});
