/** Verified content hashes: reuse only while the file is unwritten. T15476. */
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openVerifiedContent } from '../verified-content.js';

let dir: string;
let file: string;
const later = () => Date.now() + 10_000;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-verified-content-'));
  vi.stubEnv('CLEO_HOME', join(dir, 'home'));
  file = join(dir, 'a.ts');
  writeFileSync(file, 'one');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('reuses a hash across opens until the file is written, even if size and mtime are restored', async () => {
  const before = statSync(file);
  const first = openVerifiedContent(dir);
  expect(first.lookup('a.ts', before)).toBeUndefined();
  first.record('a.ts', before, 'hash-one', later());
  await first.save(true);
  expect(openVerifiedContent(dir).lookup('a.ts', statSync(file))).toBe('hash-one');
  expect(openVerifiedContent(join(dir, 'other')).lookup('a.ts', before)).toBeUndefined();

  writeFileSync(file, 'two');
  utimesSync(file, before.atime, before.mtime);
  expect(statSync(file).size).toBe(before.size);
  expect(openVerifiedContent(dir).lookup('a.ts', statSync(file))).toBeUndefined();
});

it('does not trust a file written within the clock margin of its read', async () => {
  const content = openVerifiedContent(dir);
  content.record('a.ts', statSync(file), 'hash-one', Date.now());
  await content.save(true);
  expect(openVerifiedContent(dir).lookup('a.ts', statSync(file))).toBeUndefined();
});

it('keeps unvisited entries after a partial pass, drops them after a full one, and survives damage', async () => {
  const stat = statSync(file);
  const save = async (path: string, complete: boolean) => {
    const content = openVerifiedContent(dir);
    content.record(path, stat, path, later());
    await content.save(complete);
  };
  await save('a.ts', true);
  await save('b.ts', false);
  expect(openVerifiedContent(dir).lookup('a.ts', stat)).toBe('a.ts');
  await save('c.ts', true);
  expect(openVerifiedContent(dir).lookup('a.ts', stat)).toBeUndefined();
  const store = join(dir, 'home', 'verified-content');
  writeFileSync(join(store, readdirSync(store)[0] as string), '{"version":1,"files":{"c.ts":[1]}}');
  expect(openVerifiedContent(dir).lookup('c.ts', stat)).toBeUndefined();
});
