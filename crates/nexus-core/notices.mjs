#!/usr/bin/env node
/**
 * Writes THIRD-PARTY-NOTICES.txt: the licences of everything that is compiled
 * into nexus-core, for every system. A program that holds the crate must ship
 * them.
 *
 *   node notices.mjs           writes the file
 *   node notices.mjs --check   fails when the file is not up to date
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, 'THIRD-PARTY-NOTICES.txt');

/** Packages that ship no licence file, with the line their repository has. */
const COPYRIGHT = {
  'tree-sitter-cpp': 'Copyright (c) 2014 Max Brunsfeld',
  'tree-sitter-java': 'Copyright (c) 2017 Ayman Nadeem',
  'tree-sitter-ruby': 'Copyright (c) 2016 Rob Rix',
};

const MIT = (line) => `The MIT License (MIT)

${line}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const metadata = JSON.parse(
  execFileSync('cargo', ['metadata', '--format-version', '1', '--locked'], {
    cwd: here,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  }),
);
const packages = new Map(metadata.packages.map((one) => [one.id, one]));
const nodes = new Map(metadata.resolve.nodes.map((one) => [one.id, one]));
const start = metadata.packages.find((one) => one.name === 'nexus-core');

// Only what ends up in the program: no tools of the build, no tests. Macros run
// while it is built, and so do the packages that they use.
const isMacro = (one) => one.targets.some((each) => each.kind.includes('proc-macro'));
const reached = new Set();
const open = [start.id];
while (open.length > 0) {
  const id = open.pop();
  if (reached.has(id) || isMacro(packages.get(id))) continue;
  reached.add(id);
  for (const dependency of nodes.get(id).deps) {
    if (dependency.dep_kinds.some((one) => one.kind === null)) open.push(dependency.pkg);
  }
}

const clean = (text) => text.replaceAll('\r\n', '\n').trimEnd();
const own = (language, version, what, folder = language) => ({
  name: `tree-sitter-${language} (${what})`,
  version,
  license: 'MIT',
  repository: `https://github.com/tree-sitter/tree-sitter-${language}`,
  texts: [clean(readFileSync(join(here, 'grammars', folder, 'LICENSE'), 'utf8'))],
});

const missing = [];
const entries = [
  own('typescript', '0.23.2', 'changed copy'),
  own('javascript', '0.23.1', 'grammar source'),
  own('python', '0.25.0', 'changed scanner', 'scanners/python'),
  own('ruby', '0.23.1', 'changed scanner', 'scanners/ruby'),
];
for (const id of reached) {
  const one = packages.get(id);
  // The packages of this repository have no source elsewhere.
  if (one.source === null) continue;
  const root = dirname(one.manifest_path);
  // Parts taken from elsewhere have a licence in their own folder.
  const texts = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile())
    .filter((file) => /^(licen[cs]e|copying|notice|unlicense|copyright)/i.test(file.name))
    .map((file) => join(file.parentPath, file.name))
    .sort()
    .map((path) => clean(readFileSync(path, 'utf8')));
  if (texts.length === 0) {
    const line = COPYRIGHT[one.name];
    if (line) texts.push(MIT(line));
    else missing.push(`${one.name} ${one.version} (${one.license}) ${one.repository}`);
  }
  entries.push({ ...one, texts });
}
entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1));

// Many packages share one text. It is written once.
const byText = new Map();
for (const entry of entries) {
  for (const text of entry.texts) byText.set(text, [...(byText.get(text) ?? []), entry]);
}
const rule = '='.repeat(78);
const lines = [
  'Third-party software in nexus-core',
  '',
  'Made by crates/nexus-core/notices.mjs. Do not edit.',
  '',
  ...entries.map((one) => `${one.name} ${one.version}  ${one.license}  ${one.repository ?? ''}`.trimEnd()),
];
for (const [text, users] of byText) {
  lines.push('', rule, users.map((one) => `${one.name} ${one.version}`).join(', '), rule, '', text);
}
const notices = `${lines.join('\n')}\n`;

if (missing.length > 0) {
  console.error(`No licence text for:\n${missing.join('\n')}`);
  process.exitCode = 1;
}
if (!process.argv.includes('--check')) {
  writeFileSync(target, notices);
} else if (!existsSync(target) || readFileSync(target, 'utf8') !== notices) {
  console.error('THIRD-PARTY-NOTICES.txt is not up to date. Run node crates/nexus-core/notices.mjs');
  process.exitCode = 1;
}
