/**
 * Licence texts of the third-party code a bundle carries (T16790).
 *
 * MIT, BSD, ISC, Apache and OFL ask that their text travels with every copy, and
 * a bundler drops it. Each build therefore writes one file next to its bundle,
 * from the bundler's own module graph; a package without a text fails the build.
 * {@link assertPackedLicenses} checks the packed result.
 *
 * Vite's `build.license` is not enough: it says nothing about a missing text and
 * does not see fonts, stylesheets or what a prebuilt file holds.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

/** Name of the notices file each bundle folder carries. */
export const LICENSES_FILE = 'THIRD-PARTY-LICENSES.txt';

/** One file per package that ships no licence text, or whose copy carries none. */
const TEXTS = new URL('./bundled-license-texts/', import.meta.url);

/**
 * Packages whose ready-made files hold other packages with no comment or source
 * map to tell. Their metadata is no help: adapter-node names three of these eight,
 * as development dependencies. Another version stops the build, so that somebody
 * reads the files again.
 * @type {Record<string, {version: string, packages: string[]}>}
 */
const COPIED_UNMARKED = {
  // files/handler.js and files/index.js.
  '@sveltejs/adapter-node': {
    version: '5.5.4',
    packages: [
      '@polka/url',
      'mrmime',
      'polka',
      'regexparam',
      'set-cookie-parser',
      'sirv',
      'totalist',
      'trouter',
    ],
  },
};

const RULE = '='.repeat(78);
const LINE = '-'.repeat(78);

/**
 * @typedef {{name: string, version: string, license: string, dir: string}} Package
 * @typedef {{pkg: Package, text: string, usedIn: Set<string>, notices: Map<string, string>}} Entry
 */

/**
 * @param {string} dir - Folder of an installed package.
 * @returns {Package} Its identity; throws without a name and a version.
 */
function readPackage(dir) {
  const { name, version, license } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  if (!name || !version) throw new Error(`${dir}/package.json names no package and version`);
  return { name, version, license: typeof license === 'string' ? license : 'not declared', dir };
}

/**
 * The installed package a module belongs to.
 * @param {string} file - Absolute module path.
 * @returns {string | null} Its folder; null for the repository's own code.
 */
function packageFolder(file) {
  const parts = file.split(sep);
  const at = parts.lastIndexOf('node_modules');
  if (at < 0) return null;
  return parts.slice(0, at + (parts[at + 1].startsWith('@') ? 3 : 2)).join(sep);
}

/**
 * The text recorded in this repository for a package that ships none.
 * @param {string} name - Package name.
 * @param {string} version - Its version, or `in <package> <version>` for an unmarked copy.
 * @returns {{license: string, text: string} | null} Null when none is recorded for that version.
 */
function recordedText(name, version) {
  const file = new URL(`${name.replace('@', '').replace('/', '__')}.txt`, TEXTS);
  if (!existsSync(file)) return null;
  const [, versions, license, text] =
    /^Package: .+\nVersions: (.+)\nLicence: (.+)\nSource: .+\nLooked up: .+\n\n([\s\S]+)$/.exec(
      readFileSync(file, 'utf8'),
    ) ?? [];
  if (!text) throw new Error(`${file.pathname} does not have the form of its neighbours`);
  const covered = versions
    .split(', ')
    .some((range) =>
      range.endsWith('.x') ? version.startsWith(range.slice(0, -1)) : version === range,
    );
  return covered ? { license, text: text.trim() } : null;
}

/**
 * The licence text of a package: its own files, its README, or the recorded one.
 * @param {Package} pkg - The package.
 * @returns {string} The text; empty when there is none.
 */
function licenseText(pkg) {
  const recorded = recordedText(pkg.name, pkg.version);
  if (!pkg.dir) return recorded?.text ?? '';
  const files = readdirSync(pkg.dir, { withFileTypes: true }).filter((entry) => entry.isFile());
  /** @param {RegExp} name */
  const read = (name) =>
    files
      .filter((entry) => name.test(entry.name))
      .map((entry) => readFileSync(join(pkg.dir, entry.name), 'utf8').trim());
  const text = read(/^(licen[sc]e|copying)/i).join('\n\n');
  const inReadme =
    /^.*copyright.*\n\s*permission is hereby granted[\s\S]*?dealings in the\s+software\.?/im.exec(
      read(/^readme/i).join('\n'),
    );
  // The recorded text counts only while the package still declares that licence.
  const known = recorded?.license === pkg.license ? recorded.text : '';
  const licence = text || inReadme?.[0] || known;
  // Apache-2.0, section 4(d): a NOTICE travels too. Alone it is no licence.
  return licence && [licence, ...read(/^[^.]*notice[^.]*(\.(txt|md))?$/i)].join('\n\n');
}

/** @param {string} text - Text to compare by its words alone. */
const words = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ');

/**
 * Copyright comments of a module: a prebuilt file names the code it holds there.
 * @param {string} source - Module source.
 * @returns {string[]} The comments without their markers.
 */
function copyrightComments(source) {
  return (source.match(/^[ \t]*\/\*[\s\S]*?\*\/|(?:^[ \t]*\/\/.*\n?)+/gm) ?? [])
    .filter((text) => /\bcopyright\b|@license\b|permission is hereby granted/i.test(text))
    .map((text) =>
      text
        .replace(/\*\/\s*$/, '')
        .replace(/^[ \t]*(?:\/\*[*!]?|\*|\/\/[!#]?) ?/gm, '')
        .trim(),
    );
}

/**
 * Packages a prebuilt module was made from, as the source map beside it says.
 * @param {string} file - Module path.
 * @param {string} source - Its source.
 * @param {Package} owner - The package that ships the module.
 * @returns {Package[]} The packages; one that is not installed has no folder.
 */
function packagesInside(file, source, owner) {
  const link = /\/\/[#@] sourceMappingURL=(\S+)\s*$/.exec(source)?.[1];
  const map = link && !link.startsWith('data:') ? resolve(dirname(file), link) : '';
  if (!map || !existsSync(map)) return [];
  /** @type {Map<string, Package>} */
  const found = new Map();
  for (const path of JSON.parse(readFileSync(map, 'utf8')).sources ?? []) {
    const name = /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path ?? '')?.[1];
    if (name && name !== owner.name)
      found.set(name, { name, version: 'unknown', license: 'not installed', dir: '' });
  }
  // A package sees its own dependencies only, so look on from each one found.
  const from = [owner.dir];
  for (const dir of from) {
    const places = createRequire(join(dir, 'package.json')).resolve;
    for (const [name, pkg] of found) {
      const home = places.paths(name)?.find((path) => existsSync(join(path, name, 'package.json')));
      if (pkg.dir || !home) continue;
      const folder = realpathSync(join(home, name));
      found.set(name, readPackage(folder));
      from.push(folder);
    }
  }
  return [...found.values()];
}

/**
 * Write the notices file of a bundle.
 * @param {string} outFile - File to write.
 * @param {Record<string, Iterable<string>>} bundles - Absolute paths of the bundled modules, by the part of the bundle that holds them.
 * @returns {string[]} The packages listed, as `name version`; throws when one has no text.
 */
export function writeBundledLicenses(outFile, bundles) {
  /** @type {Map<string, Entry>} */
  const entries = new Map();
  /**
   * @param {Package} pkg
   * @param {string} usedIn
   */
  const add = (pkg, usedIn) => {
    const key = `${pkg.name} ${pkg.version}`;
    /** @type {Entry} */
    const entry = entries.get(key) ?? {
      pkg,
      text: licenseText(pkg),
      usedIn: new Set(),
      notices: new Map(),
    };
    entries.set(key, entry);
    entry.usedIn.add(usedIn);
    return entry;
  };
  for (const [part, files] of Object.entries(bundles)) {
    for (const file of new Set(files)) {
      const folder = packageFolder(file);
      if (!folder) continue;
      const pkg = readPackage(folder);
      const entry = add(pkg, part);
      const copied = COPIED_UNMARKED[pkg.name];
      if (copied && copied.version !== pkg.version)
        throw new Error(
          `${pkg.name} ${pkg.version} ships ready-made files with other packages copied in, and only ${copied.version} was read. Read its files, then update COPIED_UNMARKED in scripts/lib/bundled-licenses.mjs and the versions in scripts/lib/bundled-license-texts.`,
        );
      for (const name of copied?.packages ?? []) {
        const version = `in ${pkg.name} ${pkg.version}`;
        const license = recordedText(name, version)?.license ?? 'not recorded';
        add({ name, version, license, dir: '' }, part);
      }
      if (!/\.[cm]?js$/.test(file)) continue;
      const source = readFileSync(file, 'utf8');
      for (const inner of packagesInside(file, source, pkg)) add(inner, `${part}, in ${pkg.name}`);
      for (const notice of copyrightComments(source)) {
        if (!words(entry.text).includes(words(notice).trim()))
          entry.notices.set(words(notice), notice);
      }
    }
  }
  const missing = [...entries].filter(([, { text }]) => !text);
  if (missing.length > 0)
    throw new Error(
      `Bundled without a licence text: ${missing
        .map(([key, { pkg, usedIn }]) => `${key} (${pkg.license}; ${[...usedIn].join('; ')})`)
        .join(
          ', ',
        )}. Record the text in scripts/lib/bundled-license-texts, from the package's own source, or do not bundle it.`,
    );
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : 1));
  const sections = sorted.map(([key, { pkg, text, usedIn, notices }]) =>
    [
      RULE,
      `${key} (${pkg.license})`,
      `Used in: ${[...usedIn].join('; ')}`,
      LINE,
      text,
      ...(notices.size > 0 ? ['', 'Notices inside its files:'] : []),
      ...[...notices.values()].flatMap((notice) => ['', notice]),
      '',
    ].join('\n'),
  );
  // Some Apache packages ship the short notice alone; the licence asks for its full text.
  if (sorted.some(([, { text }]) => /apache license/i.test(text)))
    sections.push(
      [
        RULE,
        'Apache License 2.0, full text',
        LINE,
        readFileSync(new URL('./Apache-2.0.txt', import.meta.url), 'utf8'),
      ].join('\n'),
    );
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(
    outFile,
    [
      'Third-party software bundled in the files of this folder, with its licence texts.',
      'Written by the build from the module graph of the bundler. Do not edit.',
      '',
      'Not covered: libraries compiled into native code. These are the .node and .wasm files',
      'of the @cleocode packages, bin/cleo-warm, and WebAssembly inside a package listed here.',
      '',
      ...sections,
    ].join('\n'),
  );
  return sorted.map(([key]) => key);
}

/**
 * The modules an esbuild run put into its outputs.
 * @param {import('esbuild').Metafile} metafile - Its metafile.
 * @param {string} root - Folder the build ran in.
 * @returns {string[]} Absolute paths.
 */
export function esbuildModules(metafile, root) {
  return Object.values(metafile.outputs).flatMap(({ inputs }) =>
    Object.entries(inputs)
      .filter(([, { bytesInOutput }]) => bytesInOutput > 0)
      .map(([path]) => resolve(root, path)),
  );
}

/**
 * Vite plugin: record the modules of each build (client, server) for the notices
 * file, which the Studio adapter writes once both are done.
 * @param {string} folder - Folder for one `<build>.json` per build.
 * @returns {{
 *   name: string,
 *   apply: 'build',
 *   generateBundle: (
 *     this: {environment: {name: string}, getModuleIds: () => Iterable<string>},
 *     options: unknown,
 *     bundle: Record<string, {type: string, moduleIds?: string[]}>,
 *   ) => void,
 * }} The plugin. Studio and the repository root resolve different copies of the Vite types.
 */
export function recordBundledModules(folder) {
  return {
    name: 'cleo-record-bundled-modules',
    apply: 'build',
    generateBundle(_options, bundle) {
      const modules = Object.values(bundle).flatMap((out) => out.moduleIds ?? []);
      // A stylesheet leaves its chunk, and brings its fonts; so take those from the graph.
      for (const id of this.getModuleIds()) if (/\.css(?:$|\?)/.test(id)) modules.push(id);
      const files = modules.map((id) => id.replace(/^\0/, '').replace(/\?.*$/, ''));
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        join(folder, `${this.environment.name}.json`),
        JSON.stringify([...new Set(files)].filter((file) => isAbsolute(file) && existsSync(file))),
      );
    },
  };
}

/**
 * Check the notices of a packed package against the code it really ships: every
 * package a bundler marked in a file, and every font, needs an entry with a text.
 * @param {string} root - Folder of the unpacked package.
 * @returns {string[]} The packages found in its files; throws on a missing notice.
 */
export function assertPackedLicenses(root) {
  const files = readdirSync(root, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  /** @type {Map<string, Map<string, string>>} */
  const listed = new Map();
  /** @type {string[]} */
  const problems = [];
  for (const file of files.filter((path) => basename(path) === LICENSES_FILE)) {
    /** @type {Map<string, string>} */
    const texts = new Map();
    for (const section of readFileSync(file, 'utf8').split(`${RULE}\n`).slice(1)) {
      const [heading, text] = section.split(`\n${LINE}\n`);
      const name = heading.split(' ')[0];
      if (!text?.trim()) problems.push(`${name} has no text in ${file.slice(root.length + 1)}`);
      texts.set(name, `${texts.get(name) ?? ''}${text ?? ''}`);
    }
    listed.set(dirname(file), texts);
  }
  /** @param {string} file */
  const noticesFor = (file) => {
    for (let dir = dirname(file); dir.length >= root.length; dir = dirname(dir)) {
      const texts = listed.get(dir);
      if (texts) return texts;
    }
    return new Map();
  };
  const studio = join(root, 'studio-dist');
  if (existsSync(studio) && !listed.has(studio))
    problems.push(`studio-dist has no ${LICENSES_FILE}`);
  /** @type {Set<string>} */
  const found = new Set();
  for (const file of files) {
    const shown = file.slice(root.length + 1);
    if (/\.(woff2?|ttf|otf)$/.test(file)) {
      if (![...noticesFor(file).values()].some((text) => /SIL OPEN FONT LICENSE/i.test(text)))
        problems.push(`${shown} has no font licence`);
    } else if (/\.[cm]?js$/.test(file)) {
      const marks = readFileSync(file, 'utf8').matchAll(
        /^\s*\/\/(?:#region)? (?:\.\.\/)*node_modules\/(?:\.pnpm\/[^/\s]+\/node_modules\/)?((?:@[^/\s]+\/)?[^/\s]+)\/\S+\.\w+$/gm,
      );
      for (const name of new Set([...marks].map((mark) => mark[1]))) {
        found.add(name);
        if (!noticesFor(file).has(name)) problems.push(`${name} in ${shown} has no licence text`);
      }
    }
  }
  if (problems.length > 0) throw new Error(`Bundled licences: ${problems.join('; ')}`);
  return [...found].sort();
}
