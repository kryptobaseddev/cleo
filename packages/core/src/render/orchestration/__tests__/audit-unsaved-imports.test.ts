/**
 * The audit-unsaved renderer is registered on every CLI start, so it must not pull the
 * sweep's git / fs / worktree graph in (T14777; arch gate 39 caught +4 modules on show).
 *
 * @task T14777
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const here = join(__dirname, '..');

describe('audit-unsaved renderer import graph (T14777)', () => {
  it('imports only types from audit/unsaved.ts', () => {
    const src = readFileSync(join(here, 'audit-unsaved.ts'), 'utf-8');
    const values = src
      .split(String.fromCharCode(10))
      .filter((l) => l.startsWith('import ') && l.includes('audit/unsaved.js'));
    for (const l of values) expect(l.startsWith('import type ')).toBe(true);
  });

  it('the formatter module imports only types', () => {
    const src = readFileSync(join(here, '..', '..', 'audit', 'unsaved-format.ts'), 'utf-8');
    const imports = src.split(String.fromCharCode(10)).filter((l) => l.startsWith('import '));
    expect(imports.every((l) => l.startsWith('import type '))).toBe(true);
  });
});
