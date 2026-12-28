#!/usr/bin/env node

/**
 * Stamp `packages/core/dist/build-provenance.json` with where this build came
 * from (T12687).
 *
 * A build made inside a linked git worktree carries that branch's UNRELEASED
 * migrations and schema code. The runtime guard (`store/worktree-build-guard`)
 * refuses to let such a build change the schema of any store outside its own
 * worktree. Path detection alone is not enough: `npm pack` from a worktree
 * installed globally lives under `node_modules`, and a `dist` copied outside
 * any checkout has no worktree around it. The stamp travels with the build.
 *
 * `linkedWorktree` is the worktree's top-level directory when the git dir and
 * the common git dir differ (a linked worktree), else null — a main checkout or
 * a CI clone, which is how released packages are built. It is omitted when git
 * cannot tell, so the runtime falls back to the build's path.
 *
 * `release` is true only for the build of the release workflow, which sets
 * `CLEO_RELEASE_BUILD=1`. Every other build is a candidate and may not change
 * the schema of a store outside a temp folder (T16107).
 *
 * @module write-build-provenance
 * @task T12687
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function git(...args) {
  try {
    return execFileSync('git', args, { cwd: packageRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

const gitDir = git('rev-parse', '--path-format=absolute', '--git-dir');
const commonDir = git('rev-parse', '--path-format=absolute', '--git-common-dir');

// Fail closed: when git cannot answer (no git, git < 2.31 without
// --path-format, safe.directory refusal), OMIT linkedWorktree. The runtime
// then decides from the build's path instead of trusting a guessed null.
const stamp = { schema: 1, gitHead: git('rev-parse', 'HEAD'), builtAt: new Date().toISOString() };
stamp.release = process.env.CLEO_RELEASE_BUILD === '1';
if (gitDir && commonDir) {
  stamp.linkedWorktree =
    resolve(gitDir) !== resolve(commonDir) ? git('rev-parse', '--show-toplevel') : null;
}

const dist = resolve(packageRoot, 'dist');
mkdirSync(dist, { recursive: true });

function writeStamp(data) {
  const out = resolve(dist, 'build-provenance.json');
  const temp = `${out}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx' });
    renameSync(temp, out);
  } finally {
    rmSync(temp, { force: true });
  }
}

// Publish the worktree guard BEFORE attempting the optional projection. Until
// the final atomic swap, even a killed build can only select canonical text.
writeStamp(stamp);
const artifacts = ['cleo-reference.akb', 'akb-reference-reader.mjs', 'akb-reference-LICENSE'];
function clearReference() {
  for (const file of artifacts) rmSync(resolve(dist, file), { force: true });
}
clearReference();
if (process.env.CLEO_BUILD_AKB_REFERENCE === '1') {
  try {
    const { packageReference } = await import('./package-reference.mjs');
    const reference = await packageReference();
    writeStamp({ ...stamp, reference });
  } catch (error) {
    clearReference();
    throw error;
  }
}
