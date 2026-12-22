import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectAffectedTestFiles } from '@cleocode/core/tasks/affected-tests.js';
import { describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const conformanceFile =
  'packages/adapters/src/conformance/__tests__/claude-code.conformance.test.ts';

describe('host conformance CI selection', () => {
  it('runs from the existing adapters project in the root vitest config', () => {
    const config = readFileSync(resolve(root, 'vitest.config.ts'), 'utf8');
    expect(config).toContain("'packages/adapters/vitest.config.ts'");
  });

  it.each([
    'packages/contracts/src/host-plugin/manifest.ts',
    'packages/core/src/adapters/host-negotiation.ts',
  ])('selects the host suite when %s changes', (changed) => {
    const selection = selectAffectedTestFiles(root, [changed]);
    expect(selection.mode).toBe('affected');
    if (selection.mode === 'affected') expect(selection.testFiles).toContain(conformanceFile);
  });
});
