/**
 * System diagnostics collection for issue reports.
 *
 * Extracted from CLI issue command to core for shared use
 * by both CLI and dispatch layer.
 *
 * @task T4555
 * @epic T4820
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { findOnPath } from '@cleocode/paths';
import { getCleoHome } from '../paths.js';
import { getCleoVersion } from '../scaffold.js';
import { getSystemInfo } from '../system/platform-paths.js';

/**
 * Resolve the runtime CLEO CLI version that `cleo --version` reports.
 *
 * Reads `@cleocode/cleo/package.json` via Node module resolution so the value
 * matches whatever copy of the CLI is currently loaded — whether installed
 * globally under `<npm-global>/lib/node_modules/@cleocode/cleo/` or running
 * from the monorepo source tree at `packages/cleo/`.
 *
 * Falls back to `getCleoVersion()` (the @cleocode/core version, which is
 * released in lockstep with the CLI) when module resolution fails, and to
 * `'unknown'` if even that fails. Replaces a hardcoded `'2026.2.1'` literal
 * that drifted ~3 months stale before being caught (gh-402).
 *
 * @internal
 */
function resolveCleoVersion(): string {
  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve('@cleocode/cleo/package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: string };
    if (typeof pkg.version === 'string' && pkg.version.length > 0) return pkg.version;
  } catch {
    // Not resolvable (e.g. core running without cleo on the resolution path) —
    // fall through to the core version, which is released in lockstep.
  }
  try {
    const v = getCleoVersion();
    if (v && v !== '0.0.0') return v;
  } catch {
    // ignore
  }
  return 'unknown';
}

/**
 * Collect system diagnostics for bug reports.
 */
export function collectDiagnostics(): Record<string, string> {
  const getVersion = (cmd: string, args: string[]): string => {
    try {
      return execFileSync(cmd, args, {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();
    } catch {
      return 'not installed';
    }
  };

  const cleoLocation = findOnPath('cleo') ?? '';
  const ghVersion = getVersion('gh', ['--version']).split('\n')[0] ?? 'not installed';
  const sysInfo = getSystemInfo();

  return {
    cleoVersion: resolveCleoVersion(),
    nodeVersion: process.version,
    os: `${sysInfo.platform} ${sysInfo.release} ${sysInfo.arch}`,
    arch: sysInfo.arch,
    shell: process.env['SHELL'] ?? 'unknown',
    cleoHome: getCleoHome(),
    ghVersion,
    installLocation: cleoLocation || 'not found',
  };
}

/**
 * The kind of installation a `cleo` location belongs to. A public issue names
 * only this, never the location, which can contain the user name (T16064).
 *
 * @param location - Path of the `cleo` executable, empty when none was found.
 * @returns `mise`, `Homebrew`, `npm` or `other`.
 * @task T16064
 */
export function installKind(location: string): 'mise' | 'Homebrew' | 'npm' | 'other' {
  let target = '';
  try {
    target = realpathSync(location);
  } catch {
    // Not on disk: judge the path as given.
  }
  const paths = `${location}\n${target}`.replaceAll('\\', '/');
  if (paths.includes('/mise/')) return 'mise';
  // npm under Homebrew's Node lives in /opt/homebrew too; only a Cellar keg is a formula.
  if (paths.includes('/Cellar/cleo')) return 'Homebrew';
  if (/\/node_modules\/|\/npm\//.test(paths)) return 'npm';
  return 'other';
}

/**
 * Format diagnostics as the markdown table of a public issue: no path in it (T16064).
 */
export function formatDiagnosticsTable(diag: Record<string, string>): string {
  const rows = [
    '## Environment',
    '| Component | Version |',
    '|-----------|---------|',
    `| CLEO | ${diag.cleoVersion} |`,
    `| Node.js | ${diag.nodeVersion} |`,
    `| OS | ${diag.os}${diag.arch ? ` (${diag.arch})` : ''} |`,
    `| Shell | ${diag.shell?.split(/[\\/]/).pop()} |`,
    `| gh CLI | ${diag.ghVersion} |`,
    `| Install | ${installKind(diag.installLocation ?? '')} |`,
  ];
  return rows.join('\n');
}
