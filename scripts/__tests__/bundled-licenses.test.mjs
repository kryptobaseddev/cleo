/** T16790: a bundle carries the licence texts of the packages in it, or the build fails. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertPackedLicenses,
  esbuildModules,
  LICENSES_FILE,
  PACKAGES_FILE,
  recordBundledModules,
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

/** A real MIT grant with its holder; anything shorter is no licence text. */
const mit = (holder) =>
  `MIT License\n\nCopyright (c) 2020 ${holder}\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including the rights to use and copy it. other dealings in the\nSOFTWARE.`;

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
    install('used', { LICENSE: mit('Used permission text') });
    install('unused', { LICENSE: mit('Unused permission text') }, { sideEffects: false });
    const modules = await bundle(
      "import { value } from 'used'; import { value as other } from 'unused'; console.log(value);",
    );
    expect(writeBundledLicenses(notices(), { dist: modules })).toEqual(['used 1.0.0']);
    expect(readFileSync(notices(), 'utf8')).toContain('Used permission text');
    expect(assertPackedLicenses(join(root, 'pkg'))).toEqual({ dist: ['used 1.0.0'] });
  });

  it('fails and names the package when one has no text', async () => {
    install('used', { LICENSE: mit('Used permission text') });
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
      'README.md': `# inner\n\n${mit('A. Uthor')}\n`,
    });
    const file = install('outer', {
      LICENSE: mit('Outer text'),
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
    expect(text).toContain('Copyright (c) 2020 A. Uthor');
    expect(text).toContain('Copyright (c) 2020 Someone Else\nAll rights kept');
    rmSync(join(root, 'node_modules/inner'), { recursive: true });
    expect(() => writeBundledLicenses(notices(), { client: [file] })).toThrow(/inner unknown/);
  });

  it('accepts a real text in a text file only, wherever a package keeps it', () => {
    const write = (files) => () => {
      rmSync(join(root, 'node_modules'), { recursive: true, force: true });
      return writeBundledLicenses(notices(), { dist: [install('kept', files)] });
    };
    for (const files of [
      { LICENSE: 'MIT' },
      { LICENSE: `See https://example.com/license ${'for the terms. '.repeat(20)}` },
      { 'license.js': `/*\n${mit('Code')}\n*/` },
      { 'licenses.json': JSON.stringify(mit('Data')) },
    ])
      expect(write(files)).toThrow(/without a licence text: kept 1\.0\.0/);
    for (const name of [
      'LICENSE',
      'licence.md',
      'LICENSE-MIT',
      'MIT-LICENSE.txt',
      'UNLICENSE',
      'COPYING',
      'LICENSES/MIT.txt',
    ]) {
      expect(write({ [name]: mit(`Holder of ${name}`) })()).toEqual(['kept 1.0.0']);
      expect(readFileSync(notices(), 'utf8')).toContain(`Holder of ${name}`);
    }
  });

  it('knows the Zlib and Blue Oak texts, and takes a short one that somebody recorded', () => {
    const file = install('zlib', {
      LICENSE: `Copyright 2020 Z\n\n${'This software is provided as-is. '.repeat(6)}Permission is granted to anyone to use this software for any purpose.`,
    });
    const oak = install('oak', {
      LICENSE: `# Blue Oak Model License\n\nVersion 1.0.0\n\n${'Everyone may use it. '.repeat(10)}`,
    });
    const fair = install(
      'fair',
      { LICENSE: 'Usage of the works is permitted.' },
      { license: 'Fair' },
    );
    const texts = pathToFileURL(join(root, 'texts/'));
    const write = () => writeBundledLicenses(notices(), { dist: [file, oak, fair] }, texts);
    expect(write).toThrow(/without a licence text: fair 1\.0\.0 \(Fair; dist\)\./);
    put(
      'texts/fair.txt',
      'Package: fair\nVersions: 1.x\nLicence: Fair\nSource: x\nLooked up: 2026-12-31\n\nUsage of the works is permitted.\n',
    );
    expect(write()).toEqual(['fair 1.0.0', 'oak 1.0.0', 'zlib 1.0.0']);
    expect(assertPackedLicenses(join(root, 'pkg')).dist).toEqual(write());
  });

  it('keeps a notice that follows code on its line', () => {
    const file = install('packed', {
      LICENSE: mit('Packer'),
      'index.js':
        "const g='src/**/*.ts';/*! Copyright (c) 2021 First */let a=1;/* Copyright 2022 Second */\nlet u='https://x.y';// Copyright 2023 Third\n",
    });
    writeBundledLicenses(notices(), { dist: [file] });
    const text = readFileSync(notices(), 'utf8');
    for (const holder of ['(c) 2021 First', '2022 Second', '2023 Third'])
      expect(text).toContain(`\nCopyright ${holder}\n`);
    expect(text).not.toContain('src/**');
    expect(text).not.toContain('x.y');
  });

  it('lists a workspace package whose LICENSE names another holder, and no other', () => {
    for (const [name, holder] of [
      ['fork', 'A. Uthor (original)\nCopyright (c) 2026 CLEO Code (fork)'],
      ['ours', 'CLEO Contributors'],
    ]) {
      put(`packages/${name}/package.json`, JSON.stringify({ name, version: '1.0.0' }));
      put(`packages/${name}/LICENSE`, mit(holder));
      put(`packages/${name}/src/a/index.js`, 'export {};\n');
    }
    const modules = ['fork', 'ours'].map((name) => join(root, 'packages', name, 'src/a/index.js'));
    expect(writeBundledLicenses(notices(), { dist: modules })).toEqual(['fork 1.0.0']);
    expect(readFileSync(notices(), 'utf8')).toContain('A. Uthor (original)');
  });

  it('stops when ready-made files with unmarked copies change version', () => {
    const file = install(
      '@sveltejs/adapter-node',
      { LICENSE: mit('Kit text') },
      { version: '99.0.0' },
    );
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
    expect(add({ LICENSE: mit('Its own text') }, '4.0.23')()).not.toContain('Vercel');
    expect(add({ NOTICE: 'Its own notice' }, '4.0.23')()).toContain('Its own notice');
    expect(add({ NOTICE: 'Its own notice' }, '5.0.0')).toThrow(/without a licence text/);
    expect(add({}, '5.0.0')).toThrow(/without a licence text: @ai-sdk\/provider-utils 5\.0\.0/);
    expect(add({}, '4.0.23', 'BUSL-1.1')).toThrow(/without a licence text/);
  });

  it('lists the unmarked copies in adapter-node and says what is not covered', () => {
    const file = install(
      '@sveltejs/adapter-node',
      { LICENSE: mit('Kit text') },
      { version: '5.5.4' },
    );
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
    const file = install('short', {
      LICENSE: `Copyright 2023 Someone\n\nLicensed under the Apache License, Version 2.0.\n${'You may not use this file except in compliance with it. '.repeat(3)}`,
    });
    writeBundledLicenses(notices(), { dist: [file] });
    expect(readFileSync(notices(), 'utf8')).toContain('END OF TERMS AND CONDITIONS');
  });
});

describe('recordBundledModules', () => {
  it('records the chunk modules, and the stylesheets of the graph that no chunk names', () => {
    const script = install('used', { LICENSE: mit('Used') });
    install('font', { LICENSE: mit('Font'), 'index.css': '@font-face{}' });
    install('dropped', { LICENSE: mit('Dropped') });
    const css = join(root, 'node_modules/font/index.css');
    const plugin = recordBundledModules(join(root, 'record'));
    expect(plugin.apply).toEqual('build');
    plugin.generateBundle.call(
      {
        environment: { name: 'client' },
        getModuleIds: () => [script, `${css}?inline`, join(root, 'node_modules/dropped/index.js')],
      },
      {},
      {
        'a.js': {
          type: 'chunk',
          moduleIds: [`\0${script}?commonjs-module`, '\0virtual:x', script],
        },
        'a.css': { type: 'asset' },
      },
    );
    const client = JSON.parse(readFileSync(join(root, 'record/client.json'), 'utf8')).modules;
    expect(client).toEqual([script, css]);
    expect(writeBundledLicenses(notices(), { client })).toEqual(['font 1.0.0', 'used 1.0.0']);
  });
});

describe('recordBundledModules, twice', () => {
  it('adds a second build of the run and replaces the record of an earlier run', () => {
    const record = join(root, 'record/client.json');
    const files = ['one', 'two'].map((name) => install(name));
    const build = (file) => {
      // A new plugin each time, as Vite loads the config for each build.
      recordBundledModules(join(root, 'record')).generateBundle.call(
        { environment: { name: 'client' }, getModuleIds: () => [] },
        {},
        { 'a.js': { type: 'chunk', moduleIds: [file] } },
      );
      return JSON.parse(readFileSync(record, 'utf8')).modules.sort();
    };
    put('record/client.json', JSON.stringify({ run: 'earlier', modules: [install('old')] }));
    expect(build(files[0])).toEqual([files[0]]);
    expect(build(files[1])).toEqual(files);
  });
});

describe('assertPackedLicenses', () => {
  const check = () => assertPackedLicenses(join(root, 'pkg'));
  const studio = (name) => join(root, 'pkg/studio-dist', name);
  /** Write the notices of a Studio with one client and one server package. */
  const writeStudio = (font = mit('Client')) =>
    writeBundledLicenses(studio(LICENSES_FILE), {
      client: [install('in-client', { LICENSE: font })],
      server: [install('in-server', { LICENSE: mit('Server') })],
    });

  it('rejects a package a bundler marked and a Studio without notices', async () => {
    install('used', { LICENSE: mit('Used') });
    install('late', { LICENSE: mit('Late') });
    const source =
      "import { value } from 'used'; import { value as other } from 'late'; console.log(value, other);";
    const modules = await bundle(source);
    writeBundledLicenses(notices(), { dist: modules.filter((file) => !file.includes('late')) });
    put('pkg/studio-dist/client/a.js', 'minified');
    expect(check).toThrow(/studio-dist has no THIRD-PARTY-LICENSES\.txt/);
    expect(check).toThrow(/late in dist\/index\.js has no licence text/);
    expect(check).not.toThrow(/used in/);
  });

  it('compares the notices with the list of the build, which minified files need', () => {
    writeStudio();
    put('pkg/studio-dist/client/a.js', 'minified');
    expect(check()).toEqual({ 'studio-dist': ['in-client 1.0.0', 'in-server 1.0.0'] });
    const text = readFileSync(studio(LICENSES_FILE), 'utf8');

    writeFileSync(studio(LICENSES_FILE), text.replace('in-client 1.0.0', 'in-client 1.0.1'));
    expect(check).toThrow(/in-client 1\.0\.0 is not in the notices of studio-dist/);
    expect(check).toThrow(/in-client 1\.0\.1 is not in the list of studio-dist/);
    writeFileSync(studio(LICENSES_FILE), 'SIL OPEN FONT LICENSE');
    expect(check).toThrow(/in-server 1\.0\.0 is not in the notices/);
    for (const empty of ['', 'x']) {
      writeFileSync(studio(LICENSES_FILE), text.replace(mit('Client'), empty));
      expect(check).toThrow(/in-client 1\.0\.0 has no licence text in studio-dist/);
    }
    writeFileSync(studio(LICENSES_FILE), text);
    writeFileSync(studio(PACKAGES_FILE), '[]');
    expect(check).toThrow(/studio-dist lists no package of its client/);
    rmSync(studio(PACKAGES_FILE));
    expect(check).toThrow(/studio-dist has no THIRD-PARTY-PACKAGES\.json/);
  });

  it('rejects a text cut in the middle, of a package or of the Apache licence', () => {
    writeStudio(
      `Copyright 2023 A\n\nLicensed under the Apache License, Version 2.0.\n${'You may not use it otherwise. '.repeat(8)}`,
    );
    check();
    const text = readFileSync(studio(LICENSES_FILE), 'utf8');
    for (const [cut, name] of [
      ['including the rights to use and copy it. ', 'in-server 1\\.0\\.0'],
      ['You may not use it otherwise. ', 'in-client 1\\.0\\.0'],
      ['END OF TERMS AND CONDITIONS', 'Apache License 2\\.0, full text'],
    ]) {
      expect(text).toContain(cut);
      writeFileSync(studio(LICENSES_FILE), text.replace(cut, ''));
      expect(check).toThrow(new RegExp(`text of ${name} in studio-dist is not the one the build`));
    }
    const at = text.indexOf(`${'='.repeat(78)}\nApache License 2.0, full text`);
    writeFileSync(studio(LICENSES_FILE), text.slice(0, at));
    expect(check).toThrow(/Apache License 2\.0, full text is not in the notices/);
  });

  it('asks for a font licence beside a font', () => {
    put('pkg/studio-dist/client/inter.woff2', 'font');
    writeStudio();
    expect(check).toThrow(/studio-dist\/client\/inter\.woff2 has no font licence/);
    writeStudio(`SIL OPEN FONT LICENSE Version 1.1\n${'Permission and conditions. '.repeat(10)}`);
    expect(check()).toEqual({ 'studio-dist': ['in-client 1.0.0', 'in-server 1.0.0'] });
  });
});
