/**
 * Preload (`node --import`) that records which files of the installed
 * `@cleocode` packages a program looks for, found or not (T16481).
 *
 * Every public `node:fs` function that takes a path is watched, so a new source
 * needs no line anywhere. Each path is appended once to a file of this process in
 * `CLEO_PACKAGE_READ_TRACE`, as `{path, list}`: `path` is `<package>/<file>`, and
 * `list` is `direct` or `deep` for a folder that was listed or copied.
 *
 * @module scripts/lib/package-read-trace
 */

import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_FILE = /^.*[\\/]node_modules[\\/]@cleocode[\\/](.+)$/s;
const LISTS = new Set(['readdir', 'opendir', 'cp']);
const WATCHED = [
  'access',
  'copyFile',
  'cp',
  'exists',
  'lstat',
  'open',
  'opendir',
  'readFile',
  'readdir',
  'realpath',
  'stat',
];

const out = process.env.CLEO_PACKAGE_READ_TRACE;
const append = fs.appendFileSync;
const seen = new Set();

function note(name, target, options) {
  let path = target;
  if (target instanceof URL) {
    if (target.protocol !== 'file:') return;
    path = fileURLToPath(target);
  }
  const file = typeof path === 'string' ? PACKAGE_FILE.exec(path)?.[1] : undefined;
  if (file === undefined) return;
  const deep = name === 'cp' || options?.recursive === true;
  const line = JSON.stringify({
    path: file.replaceAll('\\', '/').replace(/\/+$/, ''),
    ...(LISTS.has(name) ? { list: deep ? 'deep' : 'direct' } : {}),
  });
  if (seen.has(line)) return;
  seen.add(line);
  append(join(out, `${process.pid}.jsonl`), `${line}\n`);
}

function watch(owner, key, name) {
  const original = owner[key];
  if (typeof original !== 'function') return;
  const watched = function (...args) {
    note(name, args[0], name === 'cp' ? args[2] : args[1]);
    return Reflect.apply(original, this, args);
  };
  owner[key] = Object.assign(watched, original);
}

if (out) {
  for (const name of WATCHED) {
    watch(fs, name, name);
    watch(fs, `${name}Sync`, name);
    watch(fs.promises, name, name);
  }
  watch(fs, 'createReadStream', 'open');
  syncBuiltinESMExports();
}
