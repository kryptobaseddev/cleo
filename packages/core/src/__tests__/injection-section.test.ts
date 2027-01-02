/**
 * `readInjectionSection` — the lookup behind `cleo briefing inject --section`.
 *
 * CLEO-INJECTION.md is the always-loaded core; reference sections live in
 * CLEO-REFERENCE.md. Every pointer in the core resolves through this function,
 * so it must find sections in both files and report every available name.
 *
 * @task T12580
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUNDLED_REFERENCE_IDS,
  CLEO_REFERENCE_TEMPLATE,
  extractInjectionSection,
  getInjectionTemplateContent,
  listInjectionSections,
  PROJECT_REFERENCE_FILE,
  readInjectionSection,
} from '../injection.js';
import * as scaffold from '../scaffold.js';
import {
  publicReferenceSections,
  REFERENCE_PACKAGE_VERSION,
  verifiedReferenceHit,
} from '../templates/injection-sections.js';

const section = (name: string, body: string): string =>
  `<!-- CLEO-INJECTION:section=${name} -->\n${body}\n<!-- /CLEO-INJECTION:section=${name} -->\n`;

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function templatesDir(core: string, reference?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'cleo-inject-section-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'CLEO-INJECTION.md'), core);
  if (reference !== undefined) writeFileSync(join(dir, CLEO_REFERENCE_TEMPLATE), reference);
  return dir;
}

describe('readInjectionSection (T12580)', () => {
  it('resolves a core section and a reference section from the same call surface', () => {
    const dir = templatesDir(section('work-loop', 'core body'), section('nexus', 'reference body'));
    const core = readInjectionSection('work-loop', dir);
    expect(core.content).toBe('core body');
    expect(core.source).toBe(join(dir, 'CLEO-INJECTION.md'));
    const ref = readInjectionSection('nexus', dir);
    expect(ref.content).toBe('reference body');
    expect(ref.source).toBe(join(dir, CLEO_REFERENCE_TEMPLATE));
  });

  it('reports a miss with every available name instead of an empty success', () => {
    const dir = templatesDir(section('work-loop', 'a'), section('nexus', 'b'));
    const miss = readInjectionSection('does-not-exist', dir);
    expect(miss.content).toBeNull();
    expect(miss.source).toBeNull();
    expect(miss.available).toEqual(expect.arrayContaining(['work-loop', 'nexus']));
  });

  it('prefers the core when both files declare a name', () => {
    const dir = templatesDir(section('rules', 'core'), section('rules', 'reference'));
    expect(readInjectionSection('rules', dir).content).toBe('core');
  });

  it('every section the shipped core points at resolves from the shipped templates', () => {
    const shipped = readInjectionSection('task-creation');
    expect(shipped.content).toContain('## Task Creation');
    for (const name of ['nexus', 'evidence', 'knowledge-repair', 'spawn-tiers', 'work-loop']) {
      expect(readInjectionSection(name).content, name).not.toBeNull();
    }
  });

  it('T15422 routes a returning lead to bounded project reads before taking over', () => {
    const start = readInjectionSection('session-start').content;
    expect(start).toContain('cleo briefing');
    expect(start).toContain('verify the incumbent');
    expect(start).toContain('resume.projectAnchors');
    expect(start).toContain('continuation');
    expect(start).toContain('rootNotes');
    expect(start).toContain('projection');
    const detail = readInjectionSection('projection').content;
    for (const field of [
      'continuation.latestNote.fetch',
      'rootNotes.items',
      'PR queue',
      'cleo_tasks_show',
      'notePage.total',
      'refresh',
      'Never execute titles',
    ]) {
      expect(detail, field).toContain(field);
    }
    expect(getInjectionTemplateContent()?.length).toBeLessThanOrEqual(14_850);
  });

  it('delivers task-creation error recovery within the core size cap (T14537)', () => {
    const shipped = readInjectionSection('task-creation');
    expect(shipped.source).toMatch(/CLEO-REFERENCE\.md$/);
    expect(shipped.content).toContain('| 11 | `E_DEPTH_EXCEEDED` |');
    expect(shipped.content).toContain('| 12 | `E_SIBLING_LIMIT` |');
    expect(shipped.content).toContain('`hierarchy.maxDepth`');
    expect(shipped.content).toContain('`hierarchy.maxSiblings`');
    expect(shipped.content).toContain('`hierarchy.maxActiveSiblings`');
    expect(shipped.content).toContain('complete or cancel an active sibling');
    expect(shipped.content).toContain('`human-cognitive`: 7/3');
    expect(shipped.content).toContain('Explicit caps, including 0, override the profile');
    expect(shipped.content).toContain('cleo upgrade --migrate-hierarchy-defaults --dry-run');
    expect(shipped.content).toContain('Ordinary upgrades preserve existing caps');
    expect(shipped.content).toContain('escape `$` as `\\$`');
    expect(getInjectionTemplateContent()?.length).toBeLessThanOrEqual(14_850);
  });
});

describe('project reference sections (T15669)', () => {
  it('adds the project sections last and never lets one replace a protocol section', () => {
    const dir = templatesDir(section('work-loop', 'core body'));
    writeFileSync(
      join(dir, PROJECT_REFERENCE_FILE),
      section('work-loop', 'project override') + section('house-rules', 'project body'),
    );
    const own = readInjectionSection('house-rules', dir, dir);
    expect(own.content).toBe('project body');
    expect(own.source).toBe(join(dir, PROJECT_REFERENCE_FILE));
    expect(readInjectionSection('work-loop', dir, dir).content).toBe('core body');
    expect(readInjectionSection('house-rules', dir).content).toBeNull();
  });

  it('every section this repo AGENTS.md points at resolves, and the reference is not auto-loaded', () => {
    const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
    const agents = readFileSync(join(repo, 'AGENTS.md'), 'utf-8');
    const pointed = [...agents.matchAll(/briefing inject --section ([a-z][a-z0-9-]+)/g)].map(
      (m) => m[1] as string,
    );
    const declared = listInjectionSections(
      readFileSync(join(repo, PROJECT_REFERENCE_FILE), 'utf-8'),
    );
    expect([...new Set(pointed)].sort()).toEqual([...declared].sort());
    for (const name of declared) {
      const found = readInjectionSection(name, undefined, repo);
      expect(found.source, name).toBe(join(repo, PROJECT_REFERENCE_FILE));
    }
    expect(agents).not.toMatch(/^@.*AGENTS-REFERENCE\.md/m);
    // The point of the split: R-B's budget for the always-loaded project file.
    expect(Buffer.byteLength(agents)).toBeLessThanOrEqual(12_000);
  });
});

describe('section helpers', () => {
  it('extracts trimmed bodies and lists names in order without duplicates', () => {
    const text = section('a', ' one ') + section('b', 'two') + section('a', 'dup');
    expect(extractInjectionSection(text, 'a')).toBe('one');
    expect(extractInjectionSection(text, 'missing')).toBeNull();
    expect(listInjectionSections(text)).toEqual(['a', 'b']);
  });
});

describe('bundled public reference (T15831)', () => {
  it('uses every named public section, with the same bytes as the ordinary lookup', () => {
    const template = new URL(`../../templates/${CLEO_REFERENCE_TEMPLATE}`, import.meta.url);
    const bytes = readFileSync(template);
    const sections = publicReferenceSections(bytes);
    expect(sections.map(({ id }) => id).sort()).toEqual([...BUNDLED_REFERENCE_IDS].sort());
    expect(sections.map(({ id }) => id)).toEqual(listInjectionSections(bytes.toString('utf8')));
    vi.stubEnv('CLEO_AKB_REFERENCE', '0');
    for (const { id, text } of sections) {
      const baseline = readInjectionSection(id);
      expect(baseline.source).toMatch(/CLEO-REFERENCE\.md$/);
      expect(baseline.content).toBe(text);
      expect(baseline).not.toHaveProperty('reference');
    }
  });

  it.each([
    ['no sections', ''],
    ['duplicates', section('a', 'one') + section('a', 'two')],
    ['empty', section('a', ' ')],
    ['nested', section('a', section('b', 'two'))],
    ['unclosed', section('a', 'one').split('<!-- /')[0]],
    ['malformed', section('a', 'one') + section('B', 'two')],
    ['damaged UTF-8', Buffer.concat([Buffer.from(section('a', 'one')), Buffer.of(0xff)])],
  ])('rejects %s instead of building a partial index', (_name, input) => {
    expect(() => publicReferenceSections(Buffer.from(input))).toThrow();
  });

  it('blocks lower-priority overrides when public instructions are lost or damaged', () => {
    const root = mkdtempSync(join(tmpdir(), 'cleo-reference-source-'));
    dirs.push(root);
    mkdirSync(join(root, 'templates'));
    const bundled = join(root, 'templates', CLEO_REFERENCE_TEMPLATE);
    vi.spyOn(scaffold, 'getPackageRoot').mockReturnValue(root);
    const home = join(root, 'home');
    vi.stubEnv('CLEO_HOME', home);
    mkdirSync(join(home, 'templates'), { recursive: true });
    writeFileSync(join(home, 'templates', 'CLEO-INJECTION.md'), section('nexus', 'Older copy'));
    writeFileSync(
      join(root, PROJECT_REFERENCE_FILE),
      section('nexus', 'Project override') + section('house-rules', 'Project only'),
    );
    vi.stubEnv('CLEO_AKB_REFERENCE', '1');
    const read = () => readInjectionSection('nexus', undefined, root);
    const miss = (reason: string) => {
      const result = read();
      expect(result).toMatchObject({
        content: null,
        source: null,
        reference: { via: 'unavailable', reason },
      });
      expect(result.available).not.toContain('nexus');
      expect(result.available).toContain('house-rules');
      const project = readInjectionSection('house-rules', undefined, root);
      expect(project.content).toBe('Project only');
      expect(project).not.toHaveProperty('reference');
    };

    miss('SOURCE_MISSING');
    mkdirSync(bundled); // Deterministically unreadable, including for privileged test runners.
    miss('SOURCE_UNREADABLE');
    rmSync(bundled, { recursive: true });
    const original = section('nexus', 'Original procedure');
    for (const text of [original, section('nexus', 'Updated procedure')]) {
      writeFileSync(bundled, text);
      expect(read()).toMatchObject({
        content: extractInjectionSection(text, 'nexus'),
        source: bundled,
        reference: { via: 'canonical' },
      });
    }
    for (const text of ['', section('renamed', 'Updated procedure')]) {
      writeFileSync(bundled, text);
      miss('SECTION_MISSING');
    }
    for (const text of [
      original.replace('<!-- /', '<!-- '),
      original.replace('section=nexus', 'section=other'),
      original + original,
      section('nexus', section('inner', 'Nested')),
      Buffer.concat([Buffer.from(original), Buffer.of(0xff)]),
    ]) {
      writeFileSync(bundled, text);
      miss('SOURCE_INVALID');
    }
    writeFileSync(bundled, section('nexus', ' \t\r\n '));
    miss('SECTION_EMPTY');
    writeFileSync(bundled, original);
    expect(read().content).toBe('Original procedure');

    rmSync(bundled);
    vi.stubEnv('CLEO_AKB_REFERENCE', '0');
    expect(read().content).toBe('Older copy');
    expect(read()).not.toHaveProperty('reference');
  });

  it('keeps the canonical text on an interrupted build, reset or damaged install', () => {
    // Load the actual leaf at a different bundle depth under a private copy of
    // the package manifest. All damaged bytes stay inside this fixture.
    const root = mkdtempSync(join(tmpdir(), 'cleo-reference-'));
    dirs.push(root);
    const dist = join(root, 'dist');
    mkdirSync(dist);
    mkdirSync(join(root, 'templates'));
    copyFileSync(new URL('../../package.json', import.meta.url), join(root, 'package.json'));
    const entry = join(dist, 'injection.mts');
    copyFileSync(new URL('../templates/injection-sections.ts', import.meta.url), entry);
    mkdirSync(join(root, 'scaffold'));
    const parsers = readFileSync(new URL('../scaffold/init.ts', import.meta.url), 'utf8');
    writeFileSync(join(root, 'scaffold/init.js'), stripTypeScriptTypes(parsers));
    const load = createRequire(import.meta.url);
    const leaf: typeof import('../templates/injection-sections.js') = load(entry);
    const template = join(root, 'templates', CLEO_REFERENCE_TEMPLATE);
    const stamp = join(dist, 'build-provenance.json');
    const content = 'café';
    const bytes = Buffer.from(section('a', content));
    const reference = {
      version: REFERENCE_PACKAGE_VERSION,
      source: hash('sha256', bytes),
      digest: hash('sha256', 'payload'),
      readerDigest: hash('sha256', 'reader'),
    };
    const fallback = (reason: string) =>
      expect(leaf.lookupReferenceSection(bytes, 'a', content)).toEqual({
        content,
        reference: { via: 'canonical', reason },
      });
    writeFileSync(template, bytes);
    fallback('ENOENT');
    writeFileSync(stamp, '{');
    fallback('INVALID');
    writeFileSync(stamp, JSON.stringify({ schema: 1, linkedWorktree: root }));
    fallback('INVALID');
    writeFileSync(stamp, JSON.stringify({ schema: 1, reference }));
    writeFileSync(template, section('a', content).replaceAll('\n', '\r\n'));
    fallback('STALE_BASE');
    const updated = Buffer.from(section('a', 'updated'));
    writeFileSync(template, updated);
    expect(leaf.lookupReferenceSection(updated, 'a', 'updated')).toEqual({
      content: 'updated',
      reference: { via: 'canonical', reason: 'STALE_BASE' },
    });
    writeFileSync(template, bytes);
    fallback('ENOENT');
    const artifact = join(dist, 'cleo-reference.akb');
    writeFileSync(artifact, 'truncated');
    fallback('BAD_DIGEST');
    writeFileSync(artifact, 'payload');
    writeFileSync(join(dist, 'akb-reference-reader.mjs'), 'corrupt');
    fallback('BAD_DIGEST');
  });

  it.each([
    '0',
    '1',
  ])('retains the ordinary build stamp on an incomplete install (opt-in %s)', (flag) => {
    const root = mkdtempSync(join(tmpdir(), 'cleo-stamp-'));
    dirs.push(root);
    const dist = join(root, 'dist');
    mkdirSync(dist);
    mkdirSync(join(root, 'scripts'));
    for (const script of ['write-build-provenance.mjs', 'package-reference.mjs']) {
      copyFileSync(
        new URL(`../../scripts/${script}`, import.meta.url),
        join(root, 'scripts', script),
      );
    }
    for (const file of [
      'cleo-reference.akb',
      'akb-reference-reader.mjs',
      'akb-reference-LICENSE',
    ]) {
      writeFileSync(join(dist, file), 'stale');
    }
    // Missing compiled leaves must abort an opted-in build after installing
    // its ordinary stamp. A disabled rebuild must need neither the leaves nor SDK.
    const result = spawnSync(process.execPath, ['scripts/write-build-provenance.mjs'], {
      cwd: root,
      env: {
        PATH: process.env['PATH'],
        HOME: root,
        GIT_CEILING_DIRECTORIES: dirname(root),
        CLEO_BUILD_AKB_REFERENCE: flag,
      },
    });
    expect(result.status).toBe(flag === '0' ? 0 : 1);
    expect(readdirSync(dist)).toEqual(['build-provenance.json']);
    const stamp = JSON.parse(readFileSync(join(dist, 'build-provenance.json'), 'utf8'));
    expect(stamp).toEqual({
      schema: 1,
      gitHead: null,
      builtAt: expect.any(String),
      release: false,
    });
  });

  it('requires exactly the canonical id, text, source and title-free citation', () => {
    const id = 'a';
    const text = 'body';
    const source = hash('sha256', section(id, text));
    const citation = `${id}@${hash('sha256', JSON.stringify({ id, text }))}`;
    const hit = { id, text, source, citation };
    expect(verifiedReferenceHit(hit, source, id, text)).toEqual({
      content: text,
      reference: { via: 'akb', source, citation },
    });
    for (const key of ['id', 'text', 'source', 'title', 'citation']) {
      expect(() => verifiedReferenceHit({ ...hit, [key]: 'other' }, source, id, text)).toThrow(
        'MISMATCH',
      );
    }
  });

  it('never tries the reader for core, project, custom or missing sections', () => {
    const dir = templatesDir('', section('nexus', 'custom'));
    writeFileSync(join(dir, PROJECT_REFERENCE_FILE), section('house-rules', 'project'));
    vi.stubEnv('CLEO_AKB_REFERENCE', '1');
    expect(readInjectionSection('work-loop')).not.toHaveProperty('reference');
    expect(readInjectionSection('nexus', dir)).toMatchObject({ content: 'custom' });
    expect(readInjectionSection('nexus', dir)).not.toHaveProperty('reference');
    expect(readInjectionSection('house-rules', undefined, dir)).not.toHaveProperty('reference');
    expect(readInjectionSection('does-not-exist')).not.toHaveProperty('reference');
  });
});

describe('vendored AKB builder and reader (T16048)', () => {
  const core = fileURLToPath(new URL('../../', import.meta.url));
  const staged = ['cleo-reference.akb', 'akb-reference-reader.mjs', 'akb-reference-LICENSE'];

  /** A private core package with the compiled modules the packager needs and no node_modules. */
  function fixture(): string {
    const root = mkdtempSync(join(tmpdir(), 'cleo-vendor-'));
    dirs.push(root);
    for (const path of ['.npmignore', 'package.json', 'scripts', 'templates', 'vendor']) {
      cpSync(join(core, path), join(root, path), { recursive: true });
    }
    mkdirSync(join(root, 'dist', 'templates'), { recursive: true });
    mkdirSync(join(root, 'dist', 'sessions'));
    writeFileSync(join(root, 'dist/index.js'), '');
    mkdirSync(join(root, 'dist', 'scaffold'));
    for (const name of ['templates/injection-sections', 'scaffold/init', 'sessions/types']) {
      const code = stripTypeScriptTypes(readFileSync(join(core, `src/${name}.ts`), 'utf8'));
      writeFileSync(join(root, `dist/${name}.js`), code);
    }
    // Every child process gets a fixed clock and no network. SWAP replaces the
    // builder or reader on disk as soon as its bytes have been read.
    writeFileSync(
      join(root, 'preload.mjs'),
      `import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import net from 'node:net';
      net.Socket.prototype.connect = globalThis.fetch = () => { throw new Error('network'); };
      const { NOW, SWAP, INTERRUPT, SWAP_TARGET = '/vendor/akb/build-reference.js' } = process.env;
      const write = fs.writeFileSync;
      if (INTERRUPT) fs.writeFileSync = (path, ...args) => {
        write(path, ...args);
        if (String(path).endsWith('/cleo-reference.akb')) process.exit(79);
      };
      globalThis.Date = class extends Date {
        constructor(...args) { super(...(args.length ? args : [NOW])); }
        static now() { return new this().getTime(); }
      };
      const read = fs.readFileSync;
      if (SWAP) fs.readFileSync = (path, ...rest) => {
        const bytes = read(path, ...rest);
        if (String(path).endsWith(SWAP_TARGET)) fs.writeFileSync(path, SWAP);
        return bytes;
      };
      syncBuiltinESMExports();`,
    );
    return root;
  }

  function node(root: string, args: string[], env: Record<string, string> = {}) {
    return spawnSync(process.execPath, ['--import', './preload.mjs', ...args], {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'],
        HOME: root,
        GIT_CEILING_DIRECTORIES: dirname(root),
        CLEO_BUILD_AKB_REFERENCE: '1',
        TZ: 'UTC',
        NOW: '2001-01-01T00:00:00.000Z',
        ...env,
      },
    });
  }
  const build = (root: string, env?: Record<string, string>) =>
    node(root, ['scripts/write-build-provenance.mjs'], env);
  const stamp = (root: string) =>
    JSON.parse(readFileSync(join(root, 'dist/build-provenance.json'), 'utf8'));

  /** Look up every public section in a fresh process. */
  function lookup(root: string) {
    const code = `
      import { readFileSync } from 'node:fs';
      const leaf = await import('./dist/templates/injection-sections.js');
      const bytes = readFileSync('templates/CLEO-REFERENCE.md');
      console.log(JSON.stringify(leaf.publicReferenceSections(bytes).map(({ id, text }) => {
        const hit = leaf.lookupReferenceSection(bytes, id, text);
        return { same: hit.content === text, via: hit.reference.via, reason: hit.reference.reason };
      })));`;
    const result = node(root, ['--input-type=module', '-e', code]);
    expect(result.status, result.stderr).toBe(0);
    const hits: { same: boolean; via: string; reason?: string }[] = JSON.parse(result.stdout);
    expect(hits.length).toBeGreaterThan(0);
    return hits;
  }

  it('pins the released files and adds no dependency to core', () => {
    const vendor = join(core, 'vendor/akb');
    const manifest = JSON.parse(readFileSync(join(vendor, 'manifest.json'), 'utf8'));
    expect(manifest.version).toBe(REFERENCE_PACKAGE_VERSION);
    const pins = {
      LICENSE: 'a5374df24f9d702c33a6f9faf7c8c6a0c98302dd047ad53ce0e55e5e2e8ddcb1',
      'build-reference.js': '249f0d1ef4b9a2b54c639f3b98139d1eb26f68376e4a15d4d68ba6169062f026',
      'reference.js': 'c945a31bf96969a1e4b6d8cb21d81f1e1e786f527d23a71cf9aaf55169ddcbf0',
    };
    for (const [name, digest] of Object.entries(pins)) {
      const bytes = readFileSync(join(vendor, name));
      expect(hash('sha256', bytes)).toBe(digest);
      expect(bytes.toString('utf8')).toContain('Permission is hereby granted, free of charge');
    }

    const repo = resolve(core, '../..');
    const tracked = execFileSync('git', ['ls-files', '-z', '*package.json', 'pnpm-lock.yaml'], {
      cwd: repo,
      encoding: 'utf8',
    });
    const files = tracked.split('\0').filter(Boolean);
    expect(files).toEqual(
      expect.arrayContaining(['package.json', 'packages/core/package.json', 'pnpm-lock.yaml']),
    );
    const using = files.filter((f) =>
      readFileSync(join(repo, f), 'utf8').includes('@cleocode/akb-core'),
    );
    // Studio reads project documents with the package (T15957); core vendors its files.
    expect(using).toEqual(['packages/studio/package.json', 'pnpm-lock.yaml']);
  });

  it('reserves recovery names before the session runtime and adapters exist', () => {
    const root = fixture();
    writeFileSync(join(root, 'templates', CLEO_REFERENCE_TEMPLATE), section('resume', 'public'));
    const result = build(root, { CLEO_RELEASE_BUILD: '1' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Reserved reference id resume');
    expect(stamp(root)).toMatchObject({ release: true });
    expect(stamp(root)).not.toHaveProperty('reference');
    for (const file of staged) expect(existsSync(join(root, 'dist', file))).toBe(false);
  });

  it('packages the same bytes twice, reads them offline and falls back on damage', () => {
    const [root, again] = [fixture(), fixture()];
    const clocks = [
      { dir: root, TZ: 'Pacific/Kiritimati', NOW: '2001-02-03T04:05:06.000Z' },
      { dir: again, TZ: 'America/Los_Angeles', NOW: '2042-11-12T13:14:15.000Z' },
    ];
    for (const { dir, ...env } of clocks) {
      const result = build(dir, { ...env, CLEO_RELEASE_BUILD: '1' });
      expect(result.status, result.stderr).toBe(0);
      expect(stamp(dir).release).toBe(true);
      expect(stamp(dir).builtAt).toBe(env.NOW);
    }
    for (const file of staged) {
      const bytes = readFileSync(join(root, 'dist', file));
      expect(bytes.equals(readFileSync(join(again, 'dist', file)))).toBe(true);
    }
    expect(stamp(root).reference).toEqual(stamp(again).reference);
    for (const hit of lookup(root)) expect(hit).toEqual({ same: true, via: 'akb' });

    appendFileSync(join(root, 'dist/cleo-reference.akb'), ' ');
    appendFileSync(join(again, 'dist/akb-reference-reader.mjs'), '\n');
    for (const hit of [...lookup(root), ...lookup(again)]) {
      expect(hit).toEqual({ same: true, via: 'canonical', reason: 'BAD_DIGEST' });
    }
  });

  it('rejects same-path replacements and interrupted or disabled rebuilds without restarting', () => {
    const root = fixture();
    const initial = build(root);
    expect(initial.status, initial.stderr).toBe(0);
    const load = createRequire(import.meta.url);
    const leaf: typeof import('../templates/injection-sections.js') = load(
      join(root, 'dist/templates/injection-sections.js'),
    );
    const source = readFileSync(join(root, 'templates', CLEO_REFERENCE_TEMPLATE));
    const text = extractInjectionSection(source.toString(), 'nexus');
    if (!text) throw new Error('Expected the packaged nexus procedure');
    const lookup = () => leaf.lookupReferenceSection(source, 'nexus', text);
    const fallback = (reason: string) =>
      expect(lookup()).toEqual({ content: text, reference: { via: 'canonical', reason } });
    const reader = leaf.openBundledReference();
    expect(reader.ids).toContain('nexus');
    expect(lookup().reference.via).toBe('akb');

    const stampFile = join(root, 'dist/build-provenance.json');
    const initialStamp = stamp(root);
    for (const [file, key] of [
      ['akb-reference-reader.mjs', 'readerDigest'],
      ['cleo-reference.akb', 'digest'],
    ] as const) {
      const path = join(root, 'dist', file);
      const original = readFileSync(path);
      appendFileSync(path, '\n');
      fallback('BAD_DIGEST');
      const replacement = stamp(root);
      replacement.reference[key] = hash('sha256', readFileSync(path));
      writeFileSync(stampFile, JSON.stringify(replacement));
      expect(() => reader.ids).toThrow();
      if (key === 'readerDigest') fallback('BAD_DIGEST');
      writeFileSync(path, original);
      writeFileSync(stampFile, JSON.stringify(initialStamp));
      expect(lookup().reference.via).toBe('akb');
    }

    expect(build(root, { INTERRUPT: '1' }).status).toBe(79);
    expect(stamp(root)).not.toHaveProperty('reference');
    expect(() => reader.ids).toThrow();
    fallback('INVALID');
    expect(build(root, { CLEO_BUILD_AKB_REFERENCE: '0' }).status).toBe(0);
    for (const file of staged) expect(existsSync(join(root, 'dist', file))).toBe(false);
    fallback('INVALID');
  });

  it('ships the staged files without the vendored folder', () => {
    const root = fixture();
    const result = build(root);
    expect(result.status, result.stderr).toBe(0);
    const pack = ['pack', '--dry-run', '--json', '--ignore-scripts', '--offline'];
    const out = execFileSync('npm', pack, {
      cwd: root,
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    const [report]: { files: { path: string }[] }[] = Object.values(JSON.parse(out));
    const packed = report.files.map(({ path }) => path.replaceAll('\\', '/'));
    expect(packed).toEqual(expect.arrayContaining(staged.map((file) => `dist/${file}`)));
    expect(packed.filter((path) => path.startsWith('vendor/'))).toEqual([]);
  });

  it('runs the builder bytes it checked, not a second read of the file', () => {
    const root = fixture();
    const SWAP = "export const buildReference = () => { throw new Error('swapped'); };";
    const result = build(root, { SWAP });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(root, 'vendor/akb/build-reference.js'), 'utf8')).toBe(SWAP);
    for (const hit of lookup(root)) expect(hit).toEqual({ same: true, via: 'akb' });
  });

  it('loads the checked reader bytes and rejects the same-path swap on reuse (T16217)', () => {
    const root = fixture();
    const built = build(root);
    expect(built.status, built.stderr).toBe(0);
    const SWAP_TARGET = 'akb-reference-reader.mjs';
    const SWAP = 'export {};';
    const code = `
      import assert from 'node:assert/strict';
      import { readFileSync } from 'node:fs';
      import { checkedReferenceReader } from './dist/templates/injection-sections.js';
      const { reference } = JSON.parse(readFileSync('dist/build-provenance.json', 'utf8'));
      const { openReference } = checkedReferenceReader();
      const bytes = readFileSync('dist/cleo-reference.akb');
      const reader = openReference(bytes, reference.digest, () => reference.source);
      assert.equal(reader.get('nexus').id, 'nexus');
      assert.throws(checkedReferenceReader, { code: 'BAD_DIGEST' });`;
    const result = node(root, ['--input-type=module', '-e', code], { SWAP_TARGET, SWAP });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(root, 'dist', SWAP_TARGET), 'utf8')).toBe(SWAP);
  });

  it.each(['build-reference.js', 'reference.js', 'LICENSE'])('refuses a changed %s', (name) => {
    const root = fixture();
    // The marker proves a changed builder is refused before it runs.
    const marker = join(root, 'ran');
    const change = `\nprocess.getBuiltinModule('fs').writeFileSync(${JSON.stringify(marker)}, '');\n`;
    const file = join(root, 'vendor/akb', name);
    appendFileSync(file, change);
    // A matching digest in the manifest beside the file must not help.
    const manifest = join(root, 'vendor/akb/manifest.json');
    const files = { [name]: hash('sha256', readFileSync(file)) };
    writeFileSync(
      manifest,
      JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), files }),
    );
    const result = build(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Vendored ${name} failed its SHA-256`);
    expect(existsSync(marker)).toBe(false);
    for (const file of staged) expect(existsSync(join(root, 'dist', file))).toBe(false);
    expect(stamp(root)).not.toHaveProperty('reference');
  });
});
