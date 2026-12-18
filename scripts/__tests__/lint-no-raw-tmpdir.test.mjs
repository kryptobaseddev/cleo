/**
 * Unit tests for the raw temp-dir gate (T15068 · gate 45).
 */

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compare, findRawTemp } from '../lint-no-raw-tmpdir.mjs';

const SCRIPT = resolve(import.meta.dirname, '..', 'lint-no-raw-tmpdir.mjs');
const REPO = resolve(import.meta.dirname, '..', '..');

describe('findRawTemp', () => {
  it('finds mkdtemp, mkdtempSync and tmpdir() calls', () => {
    const src = [
      "const a = mkdtempSync(join(tmpdir(), 'x-'));",
      "const b = await fs.promises.mkdtemp('y');",
      'const c = os.tmpdir();',
    ].join('\n');
    expect(findRawTemp(src).map((h) => h.line)).toEqual([1, 1, 2, 3]);
  });

  it('ignores comments, strings and lookalike identifiers', () => {
    const src = [
      '// mkdtempSync(join(tmpdir()))',
      "const s = 'mkdtemp(';",
      'const t = `tmpdir()`;',
      'myTmpdir();',
      'allocateScratch({ owner: "o", purpose: "p" });',
    ].join('\n');
    expect(findRawTemp(src)).toEqual([]);
  });

  it('honours a trailing scratch-allowed opt-out with a reason', () => {
    expect(findRawTemp('const t = tmpdir(); // scratch-allowed: read-only guard')).toEqual([]);
    expect(findRawTemp('const t = tmpdir(); // scratch-allowed:')).toHaveLength(1);
  });
});

describe('compare', () => {
  it('fails a new file and a file above its pin', () => {
    expect(compare({ 'a.ts': 1, 'b.ts': 3 }, { 'b.ts': 2 }, false)).toEqual([
      'a.ts: 1 raw temp call(s), baseline 0',
      'b.ts: 3 raw temp call(s), baseline 2',
    ]);
  });

  it('fails a stale pin so the baseline only shrinks', () => {
    expect(compare({}, { 'a.ts': 1 }, false)).toEqual([
      'a.ts: 0 raw temp call(s), below its pin 1: lower the baseline to 0',
    ]);
  });

  it('passes at the pin, and fails every site in strict mode', () => {
    expect(compare({ 'a.ts': 1 }, { 'a.ts': 1 }, false)).toEqual([]);
    expect(compare({ 'a.ts': 1 }, { 'a.ts': 1 }, true)).toHaveLength(1);
  });
});

describe('gate on this repo', () => {
  it('passes against the committed baseline', () => {
    const out = execFileSync('node', [SCRIPT, '--check'], { cwd: REPO, encoding: 'utf8' });
    expect(out).toContain('lint-no-raw-tmpdir: OK');
  });
});
