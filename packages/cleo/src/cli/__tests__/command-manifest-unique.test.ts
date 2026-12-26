/**
 * The command manifest names each top-level command once (T15166).
 *
 * `cli/index.ts` assigns `subCommands[entry.name]` in manifest order, so a
 * second entry with the same name silently replaces the first and makes its
 * subcommands unreachable (two `orchestrator` entries hid `cleo orchestrator
 * tail`). The same holds for `lazyByExport`, keyed by export name.
 *
 * @task T15166
 */

import { describe, expect, it } from 'vitest';
import { COMMAND_MANIFEST } from '../generated/command-manifest.js';

/** Values that occur more than once. */
function duplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const v of values) (seen.has(v) ? dup : seen).add(v);
  return [...dup].sort();
}

describe('COMMAND_MANIFEST', () => {
  it('has unique command names', () => {
    expect(duplicates(COMMAND_MANIFEST.map((e) => e.name))).toEqual([]);
  });

  it('has unique export names', () => {
    expect(duplicates(COMMAND_MANIFEST.map((e) => e.exportName))).toEqual([]);
  });

  it('maps orchestrator to the system-tier group', () => {
    const entries = COMMAND_MANIFEST.filter((e) => e.name === 'orchestrator');
    expect(entries.map((e) => e.exportName)).toEqual(['systemOrchestratorCommand']);
  });
});
