/**
 * The `@cleocode/core/goal` seam (T15397 AC3, ADR-097 A1 §1): a real package
 * export, reached by dynamic import only. No core entry point or other core
 * module imports the seam or the contract runtime statically, and the CLI
 * never imports the seam statically, so gates 25 and 39 see no new edge.
 *
 * @task T15397
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const goalDir = dirname(dirname(fileURLToPath(import.meta.url)));
const coreSrc = dirname(goalDir);
const coreRoot = dirname(coreSrc);
const cliSrc = join(dirname(coreRoot), 'cleo', 'src');

/** Every non-test .ts source under a directory, as [path relative to it, text]. */
function sources(dir: string): [string, string][] {
  const out: [string, string][] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.endsWith('.d.ts')) continue;
    const full = join(entry.parentPath, entry.name);
    const rel = relative(dir, full).split(sep).join('/');
    if (rel.includes('__tests__/') || entry.name.endsWith('.test.ts')) continue;
    out.push([rel, readFileSync(full, 'utf8')]);
  }
  return out;
}

/** Module specifiers of the static import and re-export statements in a source text. */
function staticSpecifiers(text: string): string[] {
  const found: string[] = [];
  const re = /^\s*(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;
  for (const match of text.matchAll(re)) found.push(match[1]!);
  return found;
}

describe('@cleocode/core/goal seam (T15397)', () => {
  it('is a real package export that resolves to goal/api', () => {
    const pkg = JSON.parse(readFileSync(join(coreRoot, 'package.json'), 'utf8'));
    expect(pkg.exports['./goal']).toEqual({
      types: './dist/goal/api.d.ts',
      import: './dist/goal/api.js',
      require: './dist/goal/api.js',
    });
  });

  it('loads by dynamic import and carries the contract runtime', async () => {
    const seamModule = await import('../api.js');
    expect(seamModule.GOAL_API_VERSION).toBe(1);
    expect(Object.keys(seamModule.contract).sort()).toEqual([
      'AC_REF',
      'ADR_DECISIONS_PATH',
      'adrContradiction',
      'adrIssues',
      'adrMessage',
      'formatIssues',
      'gateForCheck',
      'isHostCheck',
      'loadAdrDecisions',
      'lockOf',
      'parseAdrDecisions',
      'parseContract',
      'parseCount',
      'parseDuration',
      'priorityWeight',
      'renderSystemBlock',
    ]);
    expect(seamModule.contract.lockOf('x')).toHaveLength(64);
  });

  it('no other core module imports the seam or the contract runtime statically', () => {
    const offenders: string[] = [];
    for (const [rel, text] of sources(coreSrc)) {
      if (rel === 'goal/api.ts' || rel.startsWith('goal/contract/')) continue;
      for (const spec of staticSpecifiers(text)) {
        const target = spec.startsWith('.')
          ? relative(coreSrc, resolve(coreSrc, dirname(rel), spec))
              .split(sep)
              .join('/')
          : spec.replace(/^@cleocode\/core\//, '');
        if (/^goal\/(?:api|contract)(?:\/|\.js$|$)/.test(target))
          offenders.push(`${rel} -> ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the CLI never imports the seam statically', () => {
    const offenders: string[] = [];
    for (const [rel, text] of sources(cliSrc))
      for (const spec of staticSpecifiers(text))
        if (/^@cleocode\/core\/goal(?:\/(?:api|contract)\b.*)?$/.test(spec))
          offenders.push(`${rel} -> ${spec}`);
    expect(offenders).toEqual([]);
  });

  it('the scanner sees static imports and ignores dynamic ones', () => {
    expect(
      staticSpecifiers(
        "import { a } from './goal/api.js';\nexport * as c from './contract/index.js';\nconst m = await import('@cleocode/core/goal');",
      ),
    ).toEqual(['./goal/api.js', './contract/index.js']);
  });
});
