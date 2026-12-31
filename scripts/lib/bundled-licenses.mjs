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
 *
 * Limits: a prebuilt file hides the packages in it when it has neither a source map
 * nor a copyright comment. Only @sveltejs/adapter-node is known to, and is listed by
 * hand below. Libraries compiled into native code are not covered.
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

/** The packages the build found, beside {@link LICENSES_FILE}, to compare it with. */
export const PACKAGES_FILE = 'THIRD-PARTY-PACKAGES.json';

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
const INNER_NOTICES = 'Notices inside its files:';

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
 * Whether a text grants something: "MIT" or "See https://..." names a licence, but is none.
 * @param {string} text - Candidate text.
 * @returns {boolean} True for a licence text or the notice Apache packages ship.
 */
const isLicense = (text) =>
  text.length >= 200 &&
  /permission is hereby granted|permission to use, copy|redistribution and use|apache license|open font license|free and unencumbered software|public license/i.test(
    text.replace(/\s+/g, ' '),
  );

/**
 * The workspace package a module of this repository belongs to, when the LICENSE of
 * that package names another copyright holder.
 * @param {string} file - Absolute module path outside node_modules.
 * @returns {string | null} Its folder; null when the code is ours alone.
 */
function foreignWorkspaceFolder(file) {
  let dir = dirname(file);
  while (!existsSync(join(dir, 'package.json'))) {
    if (dir === dirname(dir)) return null;
    dir = dirname(dir);
  }
  const license = join(dir, 'LICENSE');
  if (!existsSync(license)) return null;
  const holders = readFileSync(license, 'utf8').matchAll(/^copyright (?:\(c\)|©)[ \d,-]*(.*)$/gim);
  return [...holders].some(([, holder]) => holder && !/^CLEO (Contributors|Code)\b/.test(holder))
    ? dir
    : null;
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
  /**
   * @param {RegExp} name
   * @param {string} [dir]
   */
  const read = (name, dir = pkg.dir) =>
    readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && name.test(entry.name))
      .map((entry) => readFileSync(join(dir, entry.name), 'utf8').trim());
  // LICENSE, LICENCE.md, LICENSE-MIT, MIT-LICENSE.txt, UNLICENSE, COPYING; never code or data.
  const own = read(
    /^(?:\w+-)?(?:(?:un)?licen[sc]es?|copying)(?:-\w+(?:\.\d+)*)?(?:\.(?:txt|md|markdown|rst|mit|bsd|apache))?$/i,
  );
  for (const entry of readdirSync(pkg.dir, { withFileTypes: true }))
    if (entry.isDirectory() && /^licen[sc]es$/i.test(entry.name))
      own.push(...read(/^[^.]+(?:[-.]\d+)*[^.]*(?:\.(?:txt|md))?$/, join(pkg.dir, entry.name)));
  const inReadme =
    /^.*copyright.*\n\s*permission is hereby granted[\s\S]*?dealings in the\s+software\.?/im.exec(
      read(/^readme/i).join('\n'),
    );
  // The recorded text counts only while the package still declares that licence.
  const known = recorded?.license === pkg.license ? recorded.text : '';
  const license = [own.join('\n\n'), inReadme?.[0] ?? '', known].find(isLicense);
  // Apache-2.0, section 4(d): a NOTICE travels too. Alone it is no licence.
  return license ? [license, ...read(/^[^.]*notice[^.]*(\.(txt|md))?$/i)].join('\n\n') : '';
}

/** @param {string} text - Text to compare by its words alone. */
const words = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ');

/**
 * Copyright comments of a module: a prebuilt file names the code it holds there.
 * @param {string} source - Module source.
 * @returns {string[]} The comments without their markers.
 */
function copyrightComments(source) {
  // On a line of its own any comment counts. After code, where the marker may stand in a
  // string or a glob, only `/*!`, a spaced `/*` and a line comment that says copyright do.
  return (
    source.match(
      /^[ \t]*\/\*[\s\S]*?\*\/|(?:^[ \t]*\/\/.*\n?)+|\/\*(?:!|\*?\s)[\s\S]*?\*\/|(?<=[;,{})\]\s])\/\/[^\n"'`]*\bcopyright\b[^\n"'`]*$(?:\n[ \t]*\/\/.*)*/gim,
    ) ?? []
  )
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
      if (!folder) {
        const workspace = foreignWorkspaceFolder(file);
        if (workspace) add(readPackage(workspace), part);
        continue;
      }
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
      ...(notices.size > 0 ? ['', INNER_NOTICES] : []),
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
  const list = sorted.map(
    ([
      ,
      {
        pkg: { name, version },
        usedIn,
      },
    ]) => ({
      name,
      version,
      usedIn: [...usedIn],
    }),
  );
  writeFileSync(join(dirname(outFile), PACKAGES_FILE), `${JSON.stringify(list, null, 1)}\n`);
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
 * Check the notices of a packed package. They must hold, with a real text, exactly the
 * packages the build listed, and cover what the files show: every package a bundler
 * marked and every font. Minified files show none, so there the list alone decides.
 * @param {string} root - Folder of the unpacked package.
 * @returns {Record<string, string[]>} The packages, as `name version`, by bundle folder; throws on a gap.
 */
export function assertPackedLicenses(root) {
  const files = readdirSync(root, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  const inPackage = (/** @type {string} */ path) => path.slice(root.length + 1);
  /** @type {string[]} */
  const problems = [];
  /** @type {Map<string, Map<string, string>>} */
  const texts = new Map();
  /** @type {Record<string, string[]>} */
  const listed = {};
  const folders = new Set(
    files
      .filter((path) => [LICENSES_FILE, PACKAGES_FILE].includes(basename(path)))
      .map((path) => dirname(path)),
  );
  const studio = join(root, 'studio-dist');
  if (existsSync(studio)) folders.add(studio);
  for (const folder of folders) {
    const shown = inPackage(folder);
    const absent = [LICENSES_FILE, PACKAGES_FILE].filter((name) => !existsSync(join(folder, name)));
    if (absent.length > 0) {
      problems.push(`${shown} has no ${absent.join(' and no ')}`);
      continue;
    }
    /** @type {{name: string, version: string, usedIn: string[]}[]} */
    const list = JSON.parse(readFileSync(join(folder, PACKAGES_FILE), 'utf8'));
    const expected = list.map(({ name, version }) => `${name} ${version}`);
    for (const part of folder === studio ? ['client', 'server'] : [''])
      if (!list.some(({ usedIn }) => usedIn.some((use) => use.startsWith(part))))
        problems.push(`${shown} lists no package${part && ` of its ${part}`}`);
    /** @type {Map<string, string>} */
    const sections = new Map();
    for (const section of readFileSync(join(folder, LICENSES_FILE), 'utf8')
      .split(`${RULE}\n`)
      .slice(1)) {
      const [head, text = ''] = section.split(`\n${LINE}\n`);
      const title = head.split('\n')[0];
      const key = /^(\S+ .+) \(.*\)$/.exec(title)?.[1];
      if (!isLicense(text.split(`\n${INNER_NOTICES}\n`)[0].trim()))
        problems.push(`${key ?? title} has no licence text in ${shown}`);
      if (key) sections.set(key, text);
    }
    for (const key of expected)
      if (!sections.has(key)) problems.push(`${key} is not in the notices of ${shown}`);
    for (const key of sections.keys())
      if (!expected.includes(key)) problems.push(`${key} is not in the list of ${shown}`);
    texts.set(folder, sections);
    listed[shown] = expected;
  }
  /** @param {string} file */
  const noticesFor = (file) => {
    for (let dir = dirname(file); dir.length >= root.length; dir = dirname(dir)) {
      const sections = texts.get(dir);
      if (sections) return sections;
    }
    return new Map();
  };
  for (const file of files) {
    if (/\.(woff2?|ttf|otf)$/.test(file)) {
      if (![...noticesFor(file).values()].some((text) => /SIL OPEN FONT LICENSE/i.test(text)))
        problems.push(`${inPackage(file)} has no font licence`);
    } else if (/\.[cm]?js$/.test(file)) {
      const marks = readFileSync(file, 'utf8').matchAll(
        /^\s*\/\/(?:#region)? (?:\.\.\/)*node_modules\/(?:\.pnpm\/[^/\s]+\/node_modules\/)?((?:@[^/\s]+\/)?[^/\s]+)\/\S+\.\w+$/gm,
      );
      const names = new Set([...noticesFor(file).keys()].map((key) => key.split(' ')[0]));
      for (const name of new Set([...marks].map((mark) => mark[1])))
        if (!names.has(name)) problems.push(`${name} in ${inPackage(file)} has no licence text`);
    }
  }
  if (problems.length > 0) throw new Error(`Bundled licences: ${problems.join('; ')}`);
  return listed;
}
