/**
 * Nothing that ships runs the AKB engine or the export that uses it, so nothing
 * loads them at startup (T16148, T16181). The config reader never imports the
 * loader: when `brain.backend` is `akb`, it asks `akb-engine-place.ts` whether the
 * file is there (T16792).
 *
 * @task T16148
 * @task T16181
 */

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

function shippedFilesNaming(pattern: string): string[] {
  const files = execFileSync(
    'git',
    [
      'grep',
      '-lE',
      pattern,
      '--',
      ':(glob)packages/*/src/**',
      ':(glob)packages/*/bin/**',
      ':(exclude,glob)**/__tests__/**',
    ],
    { cwd: fileURLToPath(new URL('../../../../../../', import.meta.url)), encoding: 'utf8' },
  );
  return files.trim().split('\n');
}

it('the config reader imports the place of the file, never the loader (T16792)', () => {
  expect(shippedFilesNaming("/akb-engine\\.js'")).not.toContain('packages/core/src/config.ts');
});

it('the loader and its types are named by the config reader, the export and its checks alone', () => {
  expect(shippedFilesNaming('akb-engine|engine-file')).toEqual([
    'packages/contracts/src/memory/akb-engine.ts',
    'packages/contracts/src/memory/akb-read.ts',
    'packages/core/src/config.ts',
    'packages/core/src/memory/pilot/akb-compare.ts',
    'packages/core/src/memory/pilot/akb-engine-place.ts',
    'packages/core/src/memory/pilot/akb-engine.ts',
    'packages/core/src/memory/pilot/akb-export.ts',
    'packages/core/src/memory/pilot/akb-proof.ts',
    'packages/core/src/memory/pilot/akb-read.ts',
  ]);
});

it('only the export, its comparison and the checked reader open a file', () => {
  // The first two read what may be old, on purpose. An answer comes from akb-read.ts
  // alone (T16300): whoever joins this list must say which of the two it is.
  expect(shippedFilesNaming('\\.openStore\\(')).toEqual([
    'packages/core/src/memory/pilot/akb-compare.ts',
    'packages/core/src/memory/pilot/akb-export.ts',
    'packages/core/src/memory/pilot/akb-read.ts',
  ]);
});

it('the export is named by no file outside the pilot', () => {
  const files = shippedFilesNaming('memory/pilot|/pilot/');
  // Types, which name core's modules in a comment only, and the config reader,
  // which asks whether the engine file is there and names no export (T16792).
  expect(files.filter((file) => !file.startsWith('packages/core/src/memory/pilot/'))).toEqual([
    'packages/contracts/src/memory/akb-engine.ts',
    'packages/contracts/src/memory/table-plan.ts',
    'packages/core/src/config.ts',
  ]);
});
