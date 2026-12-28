/**
 * Nothing that ships imports the AKB engine loader, so nothing loads it at
 * startup (T16148). The pilot's export adds itself here when it lands, and must
 * then be reached only by a lazy import.
 *
 * @task T16148
 */

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('the loader and its types are named by no other source file', () => {
  const files = execFileSync(
    'git',
    [
      'grep',
      '-lE',
      'akb-engine|engine-file',
      '--',
      ':(glob)packages/*/src/**',
      ':(glob)packages/*/bin/**',
      ':(exclude,glob)**/__tests__/**',
    ],
    { cwd: fileURLToPath(new URL('../../../../../../', import.meta.url)), encoding: 'utf8' },
  );
  expect(files.trim().split('\n')).toEqual([
    'packages/contracts/src/memory/akb-engine.ts',
    'packages/core/src/memory/pilot/akb-engine.ts',
  ]);
});
