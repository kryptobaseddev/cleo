/**
 * The one rule for values that never leave the device (T16407).
 *
 * @task T16407
 */

import { describe, expect, it } from 'vitest';
import { getTableRegistry } from '../../table-classification.js';
import { localizedValue, sharedValue, stripRulesOf } from '../strip-values.js';

const rules = stripRulesOf('project', 'tasks_tasks')?.get('verification_json');
const atoms = (...list: object[]): string => JSON.stringify({ evidence: { g: { atoms: list } } });

describe('the registry strip rule', () => {
  it('follows every strip path of both registries', () => {
    let paths = 0;
    for (const scope of ['project', 'global'] as const) {
      for (const [table, entry] of Object.entries(getTableRegistry(scope).tables)) {
        const strips = (entry.columns ?? []).filter((c) => c.class === 'strip');
        const known = stripRulesOf(scope, table);
        for (const c of strips) {
          const parts = known?.get(c.column);
          expect(parts === null, `${table}.${c.column}`).toBe(c.jsonPath === undefined);
        }
        paths += strips.filter((c) => c.jsonPath !== undefined).length;
      }
    }
    expect(paths).toBeGreaterThan(0);
  });

  it.each([
    ['/Users/me/shop/out/run.json', 'run.json'],
    ['/Users/me/shop/', 'shop'],
    ['/Users/me', '~'],
    ['/home/me/', '~'],
    ['/root', '~'],
    ['/', '~'],
    ['C:\\Users\\me\\shop\\a.json', 'a.json'],
    ['C:\\Users\\me', '~'],
    ['C:\\', '~'],
    ['\\\\server\\share\\a.json', 'a.json'],
    ['src/a.ts', 'src/a.ts'],
    ['../a.ts', '../a.ts'],
    ['', ''],
  ])('an absolute path travels without its directory: %s', (path, sent) => {
    expect(sharedValue(rules, atoms({ path }))).toBe(atoms({ path: sent }));
    expect(sharedValue(rules, atoms({ testFiles: [path] }))).toBe(atoms({ testFiles: [sent] }));
  });

  it('returns text with nothing to strip, and text that is not JSON, as it is', () => {
    for (const text of ['{ "evidence" : {} }', 'not json /srv/me', 'null', '7', '[]']) {
      expect(sharedValue(rules, text)).toBe(text);
    }
    expect(sharedValue(rules, null)).toBeNull();
    expect(sharedValue(undefined, '/Users/me/a')).toBe('/Users/me/a');
  });

  it('puts this device values back only where the rest is the same', () => {
    const one = { kind: 'files', path: '/Users/me/a', resolvedPath: '/Users/me/a', sha256: '1' };
    const two = { ...one, sha256: '2' };
    const mine = atoms(one, two);
    expect(localizedValue(rules, sharedValue(rules, mine), mine)).toBe(mine);
    // Reordered, one gone, one changed elsewhere.
    const shared = (o: object) => JSON.parse(sharedValue(rules, atoms(o))).evidence.g.atoms[0];
    const other = { ...shared(two), sha256: '3' };
    expect(localizedValue(rules, atoms(shared(two), other), mine)).toBe(atoms(two, other));
    expect(localizedValue(rules, atoms(other), null)).toBe(atoms(other));
  });

  it('stores the other text as it was received', () => {
    const one = { path: '/Users/me/a', resolvedPath: '/Users/me/a' };
    const mine = JSON.stringify({ n: 2.1, evidence: { g: { atoms: [one, { k: 1 }] } } });
    // Nothing of this device in it.
    for (const text of ['{ "n": 2.10,  "x": "\\u00e9\\/" }', '{"a":1,"a":2.0}', '[1.0, 1e2]']) {
      expect(localizedValue(rules, text, mine)).toBe(text);
    }
    // Its own path comes back, around numbers and spaces that stay.
    const got = (atom: string): string =>
      `{ "n": 2.10, "evidence": {"g": {"atoms": [ {"k": 1.0}, ${atom} ]}}, "x": 1e2 }`;
    expect(localizedValue(rules, got('{ "path": "a" }'), mine)).toBe(
      got('{ "path": "/Users/me/a" ,"resolvedPath":"/Users/me/a"}'),
    );
    expect(localizedValue(rules, got('{"path":"a"}'), mine)).toBe(got(JSON.stringify(one)));
    const notes = stripRulesOf('project', 'tasks_audit_log')?.get('details_json');
    expect(
      localizedValue(
        notes,
        '{"v": 2.10, "~/b": {"n": 1.0, "p": "~/a"}}',
        '{"v":3,"/Users/me/b":{"n":1,"p":"/Users/me/a"}}',
      ),
    ).toBe('{"v": 2.10, "/Users/me/b": {"n": 1.0, "p": "/Users/me/a"}}');
  });
});
