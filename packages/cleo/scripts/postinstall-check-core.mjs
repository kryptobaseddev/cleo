#!/usr/bin/env node
/**
 * Postinstall check: verify @cleocode/core is resolvable.
 *
 * Runs after npm/pnpm/yarn install. If core is missing, prints a
 * helpful error but does NOT fail the install (exit 0 always).
 *
 * Skipped when running inside the cleocode monorepo (pnpm workspace)
 * since the workspace resolver handles it automatically.
 *
 * @task T1179
 * @see ADR-054
 */

import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Detect if we're running inside a pnpm workspace by walking up
 * from the starting directory looking for pnpm-workspace.yaml.
 *
 * Stops when `dirname` no longer advances (handles POSIX `/`,
 * Windows drive roots such as `C:\`, and Windows UNC roots).
 */
export function isInsideMonorepo(
  startDir = __dirname,
  {
    dirname: dirnameFn = dirname,
    join: joinFn = join,
    existsSync: existsSyncFn = existsSync,
  } = {},
) {
  let current = startDir;

  while (true) {
    const marker = joinFn(current, 'pnpm-workspace.yaml');
    if (existsSyncFn(marker)) {
      return true;
    }
    const parent = dirnameFn(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

/**
 * Attempt to resolve @cleocode/core package.json using require.resolve.
 * Returns true if core is installed and resolvable, false otherwise.
 */
function isCoreInstalled() {
  try {
    const req = createRequire(import.meta.url);
    req.resolve('@cleocode/core/package.json');
    return true;
  } catch {
    // ENOTFOUND, MODULE_NOT_FOUND, etc. — core is not installed
    return false;
  }
}

/**
 * Print a boxed helpful error message with remediation steps.
 */
function printMissingCoreMessage() {
  const width = 68;
  const topBorder = '╭' + '─'.repeat(width) + '╮';
  const bottomBorder = '╰' + '─'.repeat(width) + '╯';
  const pad = (text) => {
    const remaining = width - text.length;
    const left = Math.floor(remaining / 2);
    const right = remaining - left;
    return '│ ' + ' '.repeat(left) + text + ' '.repeat(right) + ' │';
  };

  console.error('');
  console.error(topBorder);
  console.error(pad('⚠️  Missing Dependency'));
  console.error(pad(''));
  console.error(pad('@cleocode/cleo requires @cleocode/core to be'));
  console.error(pad('installed alongside it.'));
  console.error(pad(''));
  console.error(pad('To fix, install both packages:'));
  console.error(pad(''));
  console.error(pad('  npm i -g @cleocode/cleo @cleocode/core'));
  console.error(pad(''));
  console.error(pad('Or with pnpm:'));
  console.error(pad(''));
  console.error(pad('  pnpm add -g @cleocode/cleo @cleocode/core'));
  console.error(pad(''));
  console.error(bottomBorder);
  console.error('');
}

/**
 * Main check routine.
 */
function main() {
  // If we're in a monorepo, skip the check entirely.
  // The workspace resolver will handle core resolution automatically.
  if (isInsideMonorepo()) {
    return;
  }

  // Check if @cleocode/core is installed.
  if (!isCoreInstalled()) {
    printMissingCoreMessage();
  }
}

/**
 * Resolve a path through symlinks, falling back to `resolve()` if stat fails.
 */
function canonicalPath(p) {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * True when this script is the process entry point (handles spaces,
 * Windows drive letters/backslashes, and symlinked installs).
 */
function isEntryPoint() {
  const invoked = process.argv[1];
  if (!invoked) return false;
  return canonicalPath(invoked) === canonicalPath(__filename);
}

if (isEntryPoint()) {
  main();

  // Always exit 0 (non-fatal) — postinstall failures should not block npm install
  process.exit(0);
}
