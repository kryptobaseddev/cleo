/**
 * Install-time single-process launcher for the `cleo` CLI (T15072).
 *
 * `bin/cleo.js` must start with `#!/usr/bin/env node` (BusyBox has no
 * `env -S`, and npm's Windows shims read the shebang), so it cannot pass
 * `--max-old-space-size` and boots node once only to start the CLI in a second
 * node process. On a POSIX install this rewrites the INSTALLED copy's first line
 * into a `#!/bin/sh` prelude that sources `bin/launcher.sh` with the heap cap
 * chosen now, so an exec of `cleo` boots node once. The prelude finds the
 * package from `$0` at run time, so a moved or copied install keeps working. The rest of the file is
 * left as it was: node strips the `#!` line and reads the prelude as a string
 * statement plus a comment, so `node bin/cleo.js` still runs the JS shim.
 *
 * Never touches a source checkout (only a copy under `node_modules`) and never
 * runs on Windows. Writes a new file and renames it over the old one, so a
 * hard-linked package store (pnpm) keeps its original.
 *
 * Plain JavaScript, because postinstall runs it before anything is built.
 *
 * @task T15072
 */

import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { resolveHeapCapMb } from './heap-cap.js';

/** The first line of the shim as published. */
export const NODE_SHEBANG = '#!/usr/bin/env node';
/** The first line of an installed launcher. */
export const SH_SHEBANG = '#!/bin/sh';
/** How the launcher's second line starts: a JS string statement, then a JS comment. */
export const PRELUDE_MARK = '":" //;';

/**
 * Build the two-line sh prelude for a heap cap.
 *
 * The package directory is resolved at run time from `$0`, following
 * symlinks with plain `readlink` (POSIX, BusyBox and macOS), so a copied or
 * moved install still finds its launcher. When `bin/launcher.sh` is not
 * there, the prelude execs node on this file: the two-process JS shim, so
 * `cleo` always starts. The symlink walk stops after 40 hops (a cycle) and
 * falls back the same way; its variables are namespaced and unset, so an
 * exported `p` or `l` reaches node unchanged.
 *
 * @param {number} heapMb - V8 old-space cap in MB.
 * @returns {string} the prelude, ending in a newline.
 */
export function launcherPrelude(heapMb) {
  return (
    `${SH_SHEBANG}\n` +
    `${PRELUDE_MARK} __cleo_p=$0; __cleo_n=0; case $__cleo_p in */*) ;; *) __cleo_p=./$__cleo_p ;; esac; ` +
    'while [ -h "$__cleo_p" ] && [ "$__cleo_n" -lt 40 ]; do __cleo_l=$(readlink "$__cleo_p"); ' +
    'case $__cleo_l in /*) __cleo_p=$__cleo_l ;; *) __cleo_p=${__cleo_p%/*}/$__cleo_l ;; esac; __cleo_n=$((__cleo_n + 1)); done; ' +
    'if [ -h "$__cleo_p" ]; then unset __cleo_p __cleo_l __cleo_n; exec node "$0" "$@"; fi; ' +
    `CLEO_PKG_DIR=\${__cleo_p%/*}/..; CLEO_LAUNCH_HEAP_MB=${heapMb}; unset __cleo_p __cleo_l __cleo_n; ` +
    '[ -r "$CLEO_PKG_DIR/bin/launcher.sh" ] && . "$CLEO_PKG_DIR/bin/launcher.sh"; exec node "$0" "$@"\n'
  );
}

/**
 * Write the launcher prelude into an installed `bin/cleo.js`.
 *
 * @param {string} pkgRoot - absolute path of the installed package.
 * @param {{ platform?: string, heapMb?: number }} [opts] - test overrides.
 * @returns {{ installed: boolean, reason: string }} what happened and why.
 */
export function installLauncher(pkgRoot, opts = {}) {
  const platform = opts.platform ?? process.platform;
  if (platform === 'win32') return { installed: false, reason: 'windows' };
  if (!/[/\\]node_modules[/\\]/.test(pkgRoot)) return { installed: false, reason: 'not-installed-copy' };
  const bin = join(pkgRoot, 'bin', 'cleo.js');
  const lines = readFileSync(bin, 'utf8').split('\n');
  let body;
  if (lines[0] === NODE_SHEBANG) body = lines.slice(1);
  else if (lines[0] === SH_SHEBANG && lines[1]?.startsWith(PRELUDE_MARK)) body = lines.slice(2);
  else return { installed: false, reason: 'unexpected-shim' };
  const heapMb =
    opts.heapMb ?? resolveHeapCapMb({ env: {}, freeBytes: Number.POSITIVE_INFINITY, limitUsedBytes: -1 }).mb;
  const tmp = `${bin}.${process.pid}.tmp`;
  writeFileSync(tmp, launcherPrelude(heapMb) + body.join('\n'), { mode: statSync(bin).mode });
  renameSync(tmp, bin);
  // Resolve from the installed CLI so npm hoisting and pnpm layouts both work.
  const native = join(pkgRoot, 'bin', 'cleo-warm');
  rmSync(native, { force: true });
  try {
    const resolve = createRequire(bin).resolve;
    const name = `@cleocode/warm-${platform}-${process.arch}`;
    const manifest = JSON.parse(readFileSync(resolve(`${name}/package.json`), 'utf8'));
    const cli = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));
    if (cli.version && manifest.version === cli.version) {
      copyFileSync(resolve(`${name}/cleo-warm`), tmp);
      chmodSync(tmp, 0o755);
      // A platform match alone cannot guarantee loader or libc compatibility.
      const probe = spawnSync(tmp, ['--version'], { timeout: 3000, encoding: 'utf8' });
      if (probe.status === 0 && JSON.parse(probe.stdout).data.version === cli.version) {
        renameSync(tmp, native);
      }
    }
  } catch {
    // Optional dependencies may be omitted or unsupported. Keep the Node launcher.
  } finally {
    rmSync(tmp, { force: true });
  }
  return { installed: true, reason: `heap cap ${heapMb} MB` };
}
