#!/usr/bin/env node
/**
 * Proves that each changed scanner is the one of its package with scanner.patch
 * and nothing else, and that the headers are those of the package.
 *
 *   node check.mjs
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { packages } = JSON.parse(
  execFileSync('cargo', ['metadata', '--format-version', '1', '--locked'], {
    cwd: here,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  }),
);
const work = mkdtempSync(join(tmpdir(), 'scanners-'));
let failed = false;
const compare = (made, committed) => {
  if (readFileSync(made).equals(readFileSync(committed))) return;
  console.error(`${committed} is not what its package and patch give`);
  failed = true;
};
try {
  for (const name of ['python', 'ruby']) {
    const upstream = packages.find((one) => one.name === `tree-sitter-${name}`);
    const source = join(dirname(upstream.manifest_path), 'src');
    const scanner = join(work, 'scanner.c');
    copyFileSync(join(source, 'scanner.c'), scanner);
    execFileSync('patch', ['--fuzz=0', scanner, join(here, name, 'scanner.patch')], { stdio: 'inherit' });
    compare(scanner, join(here, name, 'scanner.c'));
    for (const header of ['alloc.h', 'array.h', 'parser.h']) {
      compare(join(source, 'tree_sitter', header), join(here, name, 'tree_sitter', header));
    }
    console.log(`${name}: tree-sitter-${name} ${upstream.version} and scanner.patch`);
  }
} finally {
  rmSync(work, { recursive: true });
}
process.exitCode = failed ? 1 : 0;
