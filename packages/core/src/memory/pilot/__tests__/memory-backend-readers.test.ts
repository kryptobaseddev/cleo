/**
 * Nothing that ships acts on `brain.backend` yet (T16115): `cleo config show` only
 * names an `akb` that this build cannot run (T16792). And only Studio depends
 * on the AKB package: it reads project documents there, no memory (T15957). The
 * first real reader changes these lists on purpose.
 *
 * A search of the text: it sees the reader's name and the setting's path, not a
 * `backend` taken out of a `brain` object by destructuring.
 *
 * @task T16115
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../../../../', import.meta.url));
const PILOT = 'packages/core/src/memory/pilot/';

function gitLines(args: string[]): string[] {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim().split('\n');
}

function shippedFilesNaming(pattern: string): string[] {
  return gitLines([
    'grep',
    '-lE',
    pattern,
    '--',
    ':(glob)packages/*/src/**',
    ':(glob)packages/*/bin/**',
    ':(glob)crates/*/src/**',
    ':(exclude,glob)**/__tests__/**',
  ]);
}

it('outside the pilot, only the reader, its types and config show name the setting', () => {
  const files = shippedFilesNaming('readMemoryBackendSetting|brain[?!]?\\.backend');
  expect(files.filter((file) => !file.startsWith(PILOT))).toEqual([
    'packages/cleo/src/cli/commands/config/show.ts',
    'packages/contracts/src/config/types.ts',
    'packages/contracts/src/memory/backend.ts',
    'packages/core/src/config.ts',
  ]);
});

it('the pilot is given the backend and does not read it', () => {
  // The pilot's comments and messages may name the setting, so this looks for
  // its reader, its quoted key and its use as a property.
  const read =
    'readMemoryBackendSetting|["\']brain\\.backend["\']|brain[?!]\\.backend|\\.brain\\.backend';
  expect(shippedFilesNaming(read)).toEqual([
    'packages/cleo/src/cli/commands/config/show.ts',
    // Names the reader in a comment only.
    'packages/contracts/src/config/types.ts',
    'packages/core/src/config.ts',
  ]);
});

it('only Studio names the AKB package, for project documents', () => {
  const manifests = gitLines(['ls-files', '--', ':(glob)**/package.json']);
  expect(manifests).toContain('packages/core/package.json');
  expect(
    manifests.filter((file) =>
      readFileSync(join(ROOT, file), 'utf8').includes('@cleocode/akb-core'),
    ),
  ).toEqual(['packages/studio/package.json']);
});
