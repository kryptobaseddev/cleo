/** T16790: a bundle carries the licence texts of the packages in it, or the build fails. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as esbuild from 'esbuild';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertPackedLicenses,
  esbuildModules,
  LICENSES_FILE,
  writeBundledLicenses,
} from '../lib/bundled-licenses.mjs';

let root;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bundled-licenses-')));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const put = (path, text) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
  return join(root, path);
};

/** Install a package with one module; `files` adds or replaces files. */
function install(name, files = {}, manifest = {}) {
  const dir = `node_modules/${name}`;
  put(
    `${dir}/package.json`,
    JSON.stringify({ name, version: '1.0.0', license: 'MIT', ...manifest }),
  );
  const all = { 'index.js': `export const value = '${name}';\n`, ...files };
  for (const [file, text] of Object.entries(all)) put(`${dir}/${file}`, text);
  return join(root, dir, 'index.js');
}

/** Bundle `source` into `pkg/dist/index.js` and return the modules in it. */
async function bundle(source) {
  put('src.mjs', source);
  const { metafile } = await esbuild.build({
    absWorkingDir: root,
    entryPoints: ['src.mjs'],
    outfile: 'pkg/dist/index.js',
    bundle: true,
    format: 'esm',
    metafile: true,
  });
  return esbuildModules(metafile, root);
}

const notices = () => join(root, 'pkg/dist', LICENSES_FILE);

describe('writeBundledLicenses', () => {
  it('lists what the bundler put in, not what is merely imported or installed', async () => {
    install('used', { LICENSE: 'Used permission text' });
    install('unused', { LICENSE: 'Unused permission text' }, { sideEffects: false });
    const modules = await bundle(
      "import { value } from 'used'; import { value as other } from 'unused'; console.log(value);",
    );
    expect(writeBundledLicenses(notices(), { dist: modules })).toEqual(['used 1.0.0']);
    expect(readFileSync(notices(), 'utf8')).toContain('Used permission text');
    expect(assertPackedLicenses(join(root, 'pkg'))).toEqual(['used']);
  });

  it('fails and names the package when one has no text', async () => {
    install('used', { LICENSE: 'Used permission text' });
    install('bare');
    const modules = await bundle(
      "import { value } from 'used'; import { value as other } from 'bare'; console.log(value, other);",
    );
    expect(() => writeBundledLicenses(notices(), { dist: modules })).toThrow(
      /Bundled without a licence text: bare 1\.0\.0 \(MIT; dist\)/,
    );
  });

  it('names the packages a prebuilt file holds, from its source map and its comments', () => {
    install('inner', {
      'README.md':
        '# inner\n\nCopyright 2019 A. Uthor\n\nPermission is hereby granted, free\nother dealings in the\nSOFTWARE.\n',
    });
    const file = install('outer', {
      LICENSE: 'Outer text',
      'index.js':
        'export const value = 1;\n// Copyright (c) 2020 Someone Else\n// All rights kept\n//# sourceMappingURL=index.js.map\n',
      'index.js.map': JSON.stringify({
        sources: ['../src/a.ts', '../node_modules/inner/index.js'],
      }),
    });
    expect(writeBundledLicenses(notices(), { client: [file] })).toEqual([
      'inner 1.0.0',
      'outer 1.0.0',
    ]);
    const text = readFileSync(notices(), 'utf8');
    expect(text).toContain('Used in: client, in outer');
    expect(text).toContain('Copyright 2019 A. Uthor');
    expect(text).toContain('Copyright (c) 2020 Someone Else\nAll rights kept');
    rmSync(join(root, 'node_modules/inner'), { recursive: true });
    expect(() => writeBundledLicenses(notices(), { client: [file] })).toThrow(/inner unknown/);
  });

  it('stops when ready-made files with unmarked copies change version', () => {
    const file = install('@sveltejs/adapter-node', { LICENSE: 'Kit text' }, { version: '99.0.0' });
    expect(() => writeBundledLicenses(notices(), { server: [file] })).toThrow(/99\.0\.0 ships/);
  });

  it('takes a recorded text only for its versions and only when the package has none', () => {
    const name = '@ai-sdk/provider-utils';
    const add = (files, version, license = 'Apache-2.0') => {
      rmSync(join(root, 'node_modules'), { recursive: true, force: true });
      const file = install(name, files, { version, license });
      return () => {
        writeBundledLicenses(notices(), { dist: [file] });
        return readFileSync(notices(), 'utf8');
      };
    };
    expect(add({}, '4.0.23')()).toContain('Copyright 2023 Vercel, Inc.');
    expect(add({ LICENSE: 'Its own text' }, '4.0.23')()).not.toContain('Vercel');
    expect(add({ NOTICE: 'Its own notice' }, '4.0.23')()).toContain('Its own notice');
    expect(add({ NOTICE: 'Its own notice' }, '5.0.0')).toThrow(/without a licence text/);
    expect(add({}, '5.0.0')).toThrow(/without a licence text: @ai-sdk\/provider-utils 5\.0\.0/);
    expect(add({}, '4.0.23', 'BUSL-1.1')).toThrow(/without a licence text/);
  });

  it('lists the unmarked copies in adapter-node and says what is not covered', () => {
    const file = install('@sveltejs/adapter-node', { LICENSE: 'Kit text' }, { version: '5.5.4' });
    expect(writeBundledLicenses(notices(), { server: [file] })).toEqual([
      '@polka/url in @sveltejs/adapter-node 5.5.4',
      '@sveltejs/adapter-node 5.5.4',
      'mrmime in @sveltejs/adapter-node 5.5.4',
      'polka in @sveltejs/adapter-node 5.5.4',
      'regexparam in @sveltejs/adapter-node 5.5.4',
      'set-cookie-parser in @sveltejs/adapter-node 5.5.4',
      'sirv in @sveltejs/adapter-node 5.5.4',
      'totalist in @sveltejs/adapter-node 5.5.4',
      'trouter in @sveltejs/adapter-node 5.5.4',
    ]);
    expect(readFileSync(notices(), 'utf8')).toContain(
      'Not covered: libraries compiled into native',
    );
  });

  it('adds the full Apache text to a package that ships the short notice', () => {
    const file = install('short', { LICENSE: 'Licensed under the Apache License, Version 2.0' });
    writeBundledLicenses(notices(), { dist: [file] });
    expect(readFileSync(notices(), 'utf8')).toContain('END OF TERMS AND CONDITIONS');
  });
});

describe('assertPackedLicenses', () => {
  it('rejects a bundled package, a font and a Studio without a notice', async () => {
    install('used', { LICENSE: 'Used permission text' });
    install('late', { LICENSE: 'Late permission text' });
    const source =
      "import { value } from 'used'; import { value as other } from 'late'; console.log(value, other);";
    const modules = await bundle(source);
    writeBundledLicenses(notices(), { dist: modules.filter((file) => !file.includes('late')) });
    put('pkg/studio-dist/client/inter.woff2', 'font');
    const check = () => assertPackedLicenses(join(root, 'pkg'));
    expect(check).toThrow(/studio-dist has no THIRD-PARTY-LICENSES\.txt/);
    expect(check).toThrow(/inter\.woff2 has no font licence/);
    expect(check).toThrow(/late in dist\/index\.js has no licence text/);
    expect(check).not.toThrow(/used in/);
  });
});
