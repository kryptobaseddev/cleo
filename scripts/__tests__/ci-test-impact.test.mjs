import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  impactReport,
  packModules,
  predictTests,
  readModuleLists,
  readsHiddenFiles,
  unpackModules,
} from '../ci-test-impact.mjs';

const A = 'packages/core/src/__tests__/a.test.ts';
const B = 'packages/core/src/__tests__/b.test.ts';
const modules = {
  [A]: [A, 'packages/core/src/a.ts', 'vitest.setup.ts'],
  [B]: [B, 'packages/core/src/b.ts', 'vitest.setup.ts'],
};
const no = () => false;
const predict = (changed, tests = [A, B], hidden = no, map = modules) => {
  const { full, run } = predictTests(changed, tests, map, hidden);
  return full ?? [...run];
};

describe('module lists', () => {
  it('survive packing, and an incomplete list is left out', () => {
    expect(unpackModules(packModules(modules))).toEqual(modules);
    expect(unpackModules({ paths: ['x'], tests: { [A]: [0, 7], [B]: [0] } })).toEqual({
      [B]: ['x'],
    });
    expect(unpackModules(undefined)).toEqual({});
  });

  it('keep repository modules only, and join the lists of one test', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'module-lists-'));
    try {
      const list = (name, mods) =>
        writeFileSync(path.join(dir, name), JSON.stringify({ test: `/r/${A}`, modules: mods }));
      list('1.json', ['file:///r/packages/core/src/a.ts?v=1', '/r/node_modules/x/i.js', 'node:fs']);
      list('2.json', ['/r/packages/core/src/b.ts', '/other/c.ts']);
      writeFileSync(path.join(dir, '3.json'), '{');
      expect(readModuleLists(dir, '/r')).toEqual({
        [A]: ['packages/core/src/a.ts', 'packages/core/src/b.ts'],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('predictTests', () => {
  it('picks the tests that loaded a changed module, or changed themselves', () => {
    expect(predict(['packages/core/src/a.ts'])).toEqual([A]);
    expect(predict([B])).toEqual([B]);
    expect(predict(['packages/core/src/__tests__/__snapshots__/b.test.ts.snap'])).toEqual([B]);
    expect(predict(['vitest.setup.ts'])).toBe('vitest.setup.ts');
    expect(predict(['docs/x.md', 'packages/core/src/unloaded.ts'])).toEqual([]);
  });

  it('always runs a test it cannot vouch for', () => {
    const fresh = 'packages/core/src/__tests__/new.test.ts';
    expect(predict(['docs/x.md'], [A, fresh])).toEqual([fresh]);
    expect(predict(['docs/x.md'], [A, B], (t) => t === B)).toEqual([B]);
    const built = { ...modules, [B]: ['packages/lafs/dist/index.js'] };
    expect(predict(['docs/x.md'], [A, B], no, built)).toEqual([B]);
  });

  it('names the path that forces the whole suite', () => {
    for (const p of [
      'pnpm-lock.yaml',
      '.github/workflows/ci.yml',
      'crates/x/src/lib.rs',
      'packages/core/migrations/1.sql',
      'packages/core/vitest.config.ts',
      'packages/core/package.json',
    ])
      expect(predict([p, 'packages/core/src/a.ts'])).toBe(p);
  });
});

it('readsHiddenFiles finds a test that reads source paths', () => {
  expect(readsHiddenFiles("readFileSync(join(import.meta.dirname, '../x.ts'))")).toBe(true);
  expect(readsHiddenFiles("readFileSync(join(tmp, 'x.json'))")).toBe(false);
});

it('impactReport counts the time and names a failure the map would have skipped', () => {
  const { text, missed } = impactReport({
    changed: ['packages/core/src/a.ts'],
    ran: { [A]: 2000, [B]: 8000 },
    failed: [A, B],
    modules,
    hidden: no,
  });
  expect(text).toContain('1 of the 2 test files of this shard: 2s of 10s');
  expect(missed).toEqual([B]);
  expect(text).toContain(`- ${B}`);
});
