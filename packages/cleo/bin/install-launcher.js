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
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { resolveHeapCapMb } from './heap-cap.js';

/** The first line of the shim as published. */
export const NODE_SHEBANG = '#!/usr/bin/env node';
/** The first line of an installed POSIX launcher (Linux / fallback). */
export const SH_SHEBANG = '#!/bin/sh';
/** Faster macOS launcher shebang: avoids Apple's `/bin/sh` -> `/bin/bash` double-exec. */
export const DASH_SHEBANG = '#!/bin/dash';
/** How the launcher's second line starts: a JS string statement, then a JS comment. */
export const PRELUDE_MARK = '":" //;';

/**
 * Build the two-line sh prelude for a heap cap.
 *
 * The package directory is resolved at run time from `$0`. Standard layouts
 * (direct `bin/cleo.js`, local `node_modules/.bin/cleo`, and global
 * `<prefix>/bin/cleo`) resolve in-process via shell `-ef` inode checks with
 * zero subshell forks; arbitrary symlinks fall back to a 40-hop `readlink`
 * walk so moved or copied installs keep working. Offline probes and gated warm
 * reads `exec` `bin/cleo-warm` directly without opening `bin/launcher.sh`.
 *
 * @param {number} heapMb - V8 old-space cap in MB.
 * @param {string} [shebang] - Shell shebang line (`SH_SHEBANG` or `DASH_SHEBANG`).
 * @returns {string} the prelude, ending in a newline.
 */
export function launcherPrelude(heapMb, shebang = SH_SHEBANG) {
  return (
    `${shebang}\n` +
    `${PRELUDE_MARK} __cleo_p=$0; case $__cleo_p in */*) ;; *) __cleo_p=./$__cleo_p ;; esac; __cleo_d=\${__cleo_p%/*}; ` +
    'if [ ! -h "$__cleo_p" ]; then CLEO_PKG_DIR=$__cleo_d/..; ' +
    'elif [ "$__cleo_p" -ef "$__cleo_d/../@cleocode/cleo/bin/cleo.js" ] 2>/dev/null; then CLEO_PKG_DIR=$__cleo_d/../@cleocode/cleo; ' +
    'elif [ "$__cleo_p" -ef "$__cleo_d/../lib/node_modules/@cleocode/cleo/bin/cleo.js" ] 2>/dev/null; then CLEO_PKG_DIR=$__cleo_d/../lib/node_modules/@cleocode/cleo; ' +
    'else __cleo_n=0; while [ -h "$__cleo_p" ] && [ "$__cleo_n" -lt 40 ]; do __cleo_l=$(readlink "$__cleo_p"); ' +
    'case $__cleo_l in /*) __cleo_p=$__cleo_l ;; *) __cleo_p=${__cleo_p%/*}/$__cleo_l ;; esac; __cleo_n=$((__cleo_n + 1)); done; ' +
    'if [ -h "$__cleo_p" ]; then unset __cleo_p __cleo_d __cleo_l __cleo_n; exec node "$0" "$@"; fi; ' +
    'CLEO_PKG_DIR=${__cleo_p%/*}/..; fi; ' +
    `CLEO_LAUNCH_HEAP_MB=${heapMb}; unset __cleo_p __cleo_d __cleo_l __cleo_n; ` +
    'case ${1-} in --version|--help) [ "$#" -eq 1 ] && [ -x "$CLEO_PKG_DIR/bin/cleo-warm" ] && ' +
    'CLEO_WARM_DIRECT="$CLEO_PKG_DIR/bin" CLEO_LAUNCH_HEAP_MB="$CLEO_LAUNCH_HEAP_MB" exec "$CLEO_PKG_DIR/bin/cleo-warm" "$@" ;; ' +
    'hook) if [ "${2-}" = stop ] && [ "${CLEO_NATIVE-}" != 0 ] && [ -x "$CLEO_PKG_DIR/bin/cleo-warm" ]; then ' +
    'CLEO_WARM_DIRECT="$CLEO_PKG_DIR/bin" CLEO_LAUNCH_HEAP_MB="$CLEO_LAUNCH_HEAP_MB" exec "$CLEO_PKG_DIR/bin/cleo-warm" "$@"; fi ;; ' +
    'show) if { [ "${CLEO_NATIVE-}" != 0 ] || { [ "${CLEO_WARM-}" != 0 ] && { [ "${CLEO_WARM-}" = 1 ] || [ "${CLEO_WARM_AUTOSTART-}" = 1 ] || ' +
    '{ [ -z "${CI-}${VITEST-}${NODE_TEST_CONTEXT-}${JEST_WORKER_ID-}" ] && [ "${NODE_ENV-}" != test ]; }; }; }; } && [ -x "$CLEO_PKG_DIR/bin/cleo-warm" ]; then ' +
    'CLEO_WARM_DIRECT="$CLEO_PKG_DIR/bin" CLEO_LAUNCH_HEAP_MB="$CLEO_LAUNCH_HEAP_MB" exec "$CLEO_PKG_DIR/bin/cleo-warm" "$@"; fi ;; ' +
    'session) if [ "${2-}" = status ] && [ "${CLEO_NATIVE-}" != 0 ] && [ -x "$CLEO_PKG_DIR/bin/cleo-warm" ]; then ' +
    'CLEO_WARM_DIRECT="$CLEO_PKG_DIR/bin" CLEO_LAUNCH_HEAP_MB="$CLEO_LAUNCH_HEAP_MB" exec "$CLEO_PKG_DIR/bin/cleo-warm" "$@"; fi ;; ' +
    'find|current|next|list) if [ "${CLEO_WARM-}" != 0 ] && { [ "${CLEO_WARM-}" = 1 ] || [ "${CLEO_WARM_AUTOSTART-}" = 1 ] || ' +
    '{ [ -z "${CI-}${VITEST-}${NODE_TEST_CONTEXT-}${JEST_WORKER_ID-}" ] && [ "${NODE_ENV-}" != test ]; }; } && [ -x "$CLEO_PKG_DIR/bin/cleo-warm" ]; then ' +
    'CLEO_WARM_DIRECT="$CLEO_PKG_DIR/bin" CLEO_LAUNCH_HEAP_MB="$CLEO_LAUNCH_HEAP_MB" exec "$CLEO_PKG_DIR/bin/cleo-warm" "$@"; fi ;; esac; ' +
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
  // Windows npm shims invoke node.exe and the daemon uses Unix sockets.
  if (platform === 'win32') return { installed: false, reason: 'windows' };
  if (!/[/\\]node_modules[/\\]/.test(pkgRoot)) return { installed: false, reason: 'not-installed-copy' };
  const bin = join(pkgRoot, 'bin', 'cleo.js');
  const lines = readFileSync(bin, 'utf8').split('\n');
  let body;
  if (lines[0] === NODE_SHEBANG) body = lines.slice(1);
  else if ((lines[0] === SH_SHEBANG || lines[0] === DASH_SHEBANG) && lines[1]?.startsWith(PRELUDE_MARK))
    body = lines.slice(2);
  else return { installed: false, reason: 'unexpected-shim' };
  const heapMb =
    opts.heapMb ?? resolveHeapCapMb({ env: {}, freeBytes: Number.POSITIVE_INFINITY, limitUsedBytes: -1 }).mb;
  const shebang = platform === 'darwin' && existsSync('/bin/dash') ? DASH_SHEBANG : SH_SHEBANG;
  const tmp = `${bin}.${process.pid}.tmp`;
  writeFileSync(tmp, launcherPrelude(heapMb, shebang) + body.join('\n'), { mode: statSync(bin).mode });
  renameSync(tmp, bin);
  const native = join(pkgRoot, 'bin', 'cleo-warm');
  const bundled = join(pkgRoot, 'bin', 'native', `warm-${platform}-${process.arch}`, 'cleo-warm');
  rmSync(native, { force: true });
  try {
    copyFileSync(bundled, tmp);
    chmodSync(tmp, 0o755);
    // Verify this kernel can run the binary before routing reads through it.
    const probe = spawnSync(tmp, ['--version'], { timeout: 3000, encoding: 'utf8' });
    const cli = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));
    if (probe.status === 0 && cli.version && JSON.parse(probe.stdout).data.version === cli.version) {
      renameSync(tmp, native);
    }
  } catch {
    // Unsupported platforms and source installs keep the Node launcher.
  } finally {
    rmSync(tmp, { force: true });
  }
  return { installed: true, reason: `heap cap ${heapMb} MB` };
}
