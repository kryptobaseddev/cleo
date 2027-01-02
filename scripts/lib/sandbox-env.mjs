/**
 * Isolated runtime roots for checks that run an INSTALLED cleo (T12273, T13144).
 *
 * An installed CLI reads its stores, config and provider homes from the
 * environment. A check that inherits the caller's environment would open the
 * caller's real `~/.cleo`, real provider config and real npm cache, so every
 * root below points at a directory under one owned temporary root instead, and
 * nothing else is inherited except `PATH`. Credentials and path pins in the
 * caller's environment never reach the child.
 *
 * Used by `packed-install-smoke.mjs` (local tarballs) and
 * `release-canary-soak.mjs` (a published canary).
 *
 * @module scripts/lib/sandbox-env
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { delimiter, join } from 'node:path';

/**
 * Environment variables that point at a directory, mapped to that directory's
 * path relative to the sandbox root.
 */
export const SANDBOX_ROOTS = Object.freeze({
  HOME: 'home',
  USERPROFILE: 'home',
  XDG_DATA_HOME: 'data',
  XDG_CONFIG_HOME: 'config',
  XDG_CACHE_HOME: 'cache',
  XDG_STATE_HOME: 'state',
  XDG_RUNTIME_DIR: 'runtime',
  TMPDIR: 'tmp',
  TMP: 'tmp',
  TEMP: 'tmp',
  CLEO_HOME: 'cleo',
  CLEO_CONFIG_HOME: 'cleo-config',
  CLEO_ROOT: 'project',
  CLEO_PROJECT_ROOT: 'project',
  CLEO_DIR: 'project/.cleo',
  NEXUS_HOME: 'nexus',
  NEXUS_CACHE_DIR: 'nexus/cache',
  AGENTS_HOME: 'agents',
  CLAUDE_CONFIG_DIR: 'claude',
  CODEX_HOME: 'codex',
  KIMI_CODE_HOME: 'kimi-code',
  KIMI_HOME: 'kimi',
  KIMI_CONFIG_DIR: 'kimi/config',
  OPENCODE_CONFIG_DIR: 'opencode',
  CURSOR_CONFIG_DIR: 'cursor',
  GEMINI_CLI_HOME: 'gemini',
  npm_config_cache: 'npm-cache',
});

/**
 * Let an unreleased build migrate the stores of a sandbox, and no others: its value names the
 * folders of `env` that hold stores (T16107). A sandbox moves `TMPDIR` beside its stores, so the
 * general opt-in `1`, which covers temp folders only, does not reach them.
 *
 * @param {NodeJS.ProcessEnv} env - A sandbox environment. Call this again after changing
 *   `CLEO_DIR`, `CLEO_HOME` or `NEXUS_HOME` in a copy of it.
 * @returns {{CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: string}} The opt-in to merge into `env`.
 */
export function allowSandboxStores(env) {
  const folders = [env.CLEO_DIR, env.CLEO_HOME, env.NEXUS_HOME].filter(Boolean);
  return { CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: folders.join(delimiter) };
}

/**
 * Create the isolated runtime roots and return the child environment.
 *
 * @param {string} root - Owned temporary directory; every root is created under it.
 * @param {Record<string, string>} [extraRoots] - More variables to point under `root`,
 *   as `{ NAME: 'relative/dir' }`.
 * @returns {NodeJS.ProcessEnv} Explicit child environment. Package installation may
 *   still reach the npm registry.
 */
export function sandboxEnvironment(root, extraRoots = {}) {
  const env = {
    PATH: process.env.PATH,
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    CI: '1',
    NO_COLOR: '1',
    CLEO_HEADLESS: '1',
    CLEO_DISABLE_LOCAL_INFERENCE: '1',
    // No detached snapshot worker may outlive a command and write in a sandbox
    // that is being removed (T15548).
    CLEO_SESSION_END_SNAPSHOT: 'inline',
    NODE_OPTIONS: '--max-old-space-size=2048',
  };
  for (const [key, path] of Object.entries({ ...SANDBOX_ROOTS, ...extraRoots })) {
    env[key] = join(root, path);
    mkdirSync(env[key], { recursive: true });
  }
  return Object.assign(env, allowSandboxStores(env));
}

/**
 * Wait until no process names `root` in its arguments or environment, so a
 * detached child that outlived its command is not still writing there. macOS
 * hides the environment of system binaries, never of the node processes a
 * sandboxed cleo starts.
 *
 * @param {string} root - Sandbox directory.
 * @param {{naming?: string, timeoutMs?: number, requirePs?: boolean}} [opts] - `naming`: count only
 *   processes whose line also contains this text. Set `requirePs` to fail closed on inspection errors.
 * @returns {boolean} False when one is still running at the timeout. True when
 *   none is, or when `ps` is unavailable and optional.
 */
export function waitForSandboxProcesses(
  root,
  { naming = '', timeoutMs = 120_000, requirePs = false } = {},
) {
  const args =
    process.platform === 'darwin'
      ? ['-axEww', '-o', 'pid=,command=']
      : ['axeww', '-o', 'pid=,args='];
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ps = spawnSync('ps', args, {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      ...(requirePs ? { timeout: Math.max(1, deadline - Date.now()) } : {}),
    });
    if (ps.error || ps.status !== 0 || !ps.stdout.trim()) return !requirePs;
    if (!ps.stdout.split('\n').some((line) => line.includes(root) && line.includes(naming))) {
      return true;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(100, remaining));
  }
}
