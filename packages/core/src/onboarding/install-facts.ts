/**
 * Small facts about an installation that both DETECT and the Launchpad status
 * read. Loads nothing heavy, so a status read stays cheap.
 *
 * @module core/onboarding/install-facts
 * @task T15316
 * @epic T15310
 */

import { readdirSync } from 'node:fs';

/** Semver regex matching `x.y.z`, optional `-prerelease`, optional `+build`. */
const SEMVER_PATTERN =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Legacy pre-E6 project SQLite filenames. */
export const LEGACY_PROJECT_DB_FILES = ['tasks.db', 'brain.db', 'conduit.db'] as const;

/** Legacy pre-E6 global SQLite filenames. */
export const LEGACY_GLOBAL_DB_FILES = ['nexus.db', 'signaldock.db', 'skills.db'] as const;

/**
 * Parse a semver/CalVer version string into numeric core + prerelease parts.
 *
 * @param version - Version string.
 * @returns The parts, or `null` when it is not a version.
 */
export function parseSemver(
  version: string,
): { core: [number, number, number]; pre: string[] } | null {
  const match = SEMVER_PATTERN.exec(version.trim());
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split('.') : [],
  };
}

/** Compare prerelease identifier arrays per SemVer 2.0.0. */
function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return b.length - a.length;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i] ?? '';
    const y = b[i] ?? '';
    if (x === y) continue;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) return Number(x) < Number(y) ? -1 : 1;
    if (xNum !== yNum) return xNum ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return Math.sign(a.length - b.length);
}

/**
 * Compare two semver/CalVer version strings by precedence.
 *
 * @param a - First version string.
 * @param b - Second version string.
 * @returns `-1` if `a < b`, `0` if equal, `1` if `a > b`, or `null` if invalid.
 */
export function compareSemverVersions(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    const x = pa.core[i] ?? 0;
    const y = pb.core[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  const pre = comparePrerelease(pa.pre, pb.pre);
  return pre === 0 ? 0 : pre < 0 ? -1 : 1;
}

/** Mark that versions before T16898 left at their first normal command. Nothing writes it now. */
const VERSION_MARK = /^\.cleanup-v?(\d.*)-[0-9a-f]{8}$/;

/**
 * Older versions that have run a normal command in this home, newest first, read from
 * the one-shot mark each of them left. History only: later versions leave none.
 *
 * @param cleoHome - CLEO home to read.
 * @returns Distinct versions; empty when the home does not exist.
 */
export function readVersionMarks(cleoHome: string): string[] {
  let names: string[];
  try {
    names = readdirSync(cleoHome);
  } catch {
    return [];
  }
  const versions = new Set<string>();
  for (const name of names) {
    const version = VERSION_MARK.exec(name)?.[1];
    if (version !== undefined && parseSemver(version) !== null) versions.add(version);
  }
  return [...versions].sort((a, b) => compareSemverVersions(b, a) ?? 0);
}
