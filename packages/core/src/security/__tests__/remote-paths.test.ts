import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPERATIONS } from '@cleocode/contracts/dispatch/operations-registry';
import { parseEvidenceString } from '@cleocode/contracts/evidence-atom-schema.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  REMOTE_NAME_PARAMS,
  REMOTE_PATH_EXEMPTIONS,
  sanitizeParams,
} from '../input-sanitization.js';

let base: string;
let root: string;

const add = (file: string, remote: boolean, operation = 'add', key = 'file') =>
  sanitizeParams({ [key]: file, allowExternal: true }, root, {
    domain: 'docs',
    operation,
    remote,
  })?.[key];

/** Params whose name or description speaks of files, although the value is none. */
const NOT_A_PATH = new Set<string>([
  'tasks.traverse.rootId',
  'tasks.traverse.direction',
  'tasks.tree.rootId',
  'tasks.rollup.rootId',
  'tasks.rollup.expectedDirectRollup',
  'tasks.frontier.rootId',
  'tasks.workgraph.audit.rootId',
  'tasks.depends.direction',
  'tasks.relates.direction',
  'orchestrate.analyze.mode',
  'tools.provider.supports.capability',
  'tasks.update.confirmDirection',
  'tasks.reconcile-scope.rootId',
  'admin.backup.action',
  'admin.tool-tree.command',
  'admin.tool-tree.detail',
  // Atoms such as files:<path>, not one path; their paths have a test of their own below.
  'check.gate.set.evidence',
  'nexus.search-code.pattern',
  'docs.add.content',
  'docs.publish.target',
  'docs.publish.ownerId',
  // The name of a document: compared with names and hashes in the store, never opened.
  'docs.publish.attachmentId',
  'docs.doctor.publication',
  'docs.modernize.exclude',
  'docs.modernize.kind',
  'docs.update.content',
  'docs.update.baseVersionUid',
  'docs.update.supersededBy',
  'release.open.version',
  'release.open.workflow',
  'worktree.sweepMerged.lane',
  'worktree.adopt.source',
  'selfimprove.run.backend',
  'service.auth-url.redirectUri',
  'service.exchange.redirectUri',
  'service.connect.redirectUri',
]);

describe('file paths of a caller that is not at the terminal (T16144)', () => {
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-remote-paths-')));
    root = join(base, 'project');
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(base, 'outside.md'), 'x');
    writeFileSync(join(root, 'docs', 'inside.md'), 'x');
    symlinkSync(join(base, 'outside.md'), join(root, 'link.md'));
    symlinkSync(base, join(root, 'up'));
    symlinkSync(join(base, 'not-yet.md'), join(root, 'dangling.md'));
    symlinkSync(join(root, 'docs'), join(root, 'alias'));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it('refuses every way out of the project', () => {
    for (const file of [
      '../outside.md',
      join(base, 'outside.md'),
      'link.md',
      'up/outside.md',
      'up/new.md',
      'dangling.md',
      'docs/inside.md/../../../outside.md',
    ]) {
      expect(() => add(file, true), file).toThrow(/outside project root/);
      expect(() => add(file, true, 'update'), file).toThrow(/outside project root/);
      expect(() => add(file, true, 'llm-output', 'out'), file).toThrow(/outside project root/);
    }
  });

  it('gives the resolved path of a file inside', () => {
    const inside = join(root, 'docs', 'inside.md');
    expect(add('docs/inside.md', true)).toBe(inside);
    expect(add(inside, true)).toBe(inside);
    expect(add('alias/inside.md', true)).toBe(inside);
    expect(add('docs/new.md', true)).toBe(join(root, 'docs', 'new.md'));
  });

  it('covers a param by its name, whatever the operation', () => {
    const remote = (key: string, value: unknown, operation = 'any') =>
      sanitizeParams({ [key]: value }, root, { domain: 'nexus', operation, remote: true })?.[key];
    for (const key of [
      'output',
      'out',
      'outputPath',
      'inputPath',
      'fromPath',
      'scanRoot',
      'manifestPath',
      'outputDir',
      'repoPath',
      'projectRoot',
      'roots',
      'changelogPath',
      'filePath',
      'manifestFile',
      'worktreePath',
      'paths',
      'planFile',
      'destination',
      'file_path',
    ]) {
      expect(() => remote(key, '../outside.md'), key).toThrow(/outside project root/);
      expect(() => remote(key, [join(base, 'outside.md')]), key).toThrow(/outside project root/);
      expect(remote(key, 'docs/inside.md'), key).toBe(join(root, 'docs', 'inside.md'));
    }
    // Registering a project gives no way out either; no remote caller does it.
    for (const operation of ['register', 'projects.register', 'reconcile'])
      expect(() => remote('path', base, operation)).toThrow(/outside project root/);
    // Names that only look alike.
    for (const key of ['profile', 'source', 'fileCount'])
      expect(remote(key, '../outside.md'), key).toBe('../outside.md');
  });

  it('looks at every entry of a list and keeps its shape', () => {
    const remote = (value: unknown) =>
      sanitizeParams({ roots: value }, root, {
        domain: 'nexus',
        operation: 'projects.scan',
        remote: true,
      })?.['roots'];
    const [docs, alias] = [join(root, 'docs'), join(root, 'docs')];
    expect(remote('docs, alias')).toBe(`${docs},${alias}`);
    expect(remote(['docs', 'alias'])).toEqual([docs, alias]);
    expect(() => remote(`docs,${base}`)).toThrow(/outside project root/);
    expect(() => remote(['docs', '..'])).toThrow(/outside project root/);
    expect(() => remote([[base]])).toThrow(/must hold paths/);
  });

  it('works when the project itself is named through a link', () => {
    const link = join(base, 'project-link');
    symlinkSync(root, link);
    const remote = (path: string) =>
      sanitizeParams({ path }, link, { domain: 'docs', operation: 'x', remote: true })?.['path'];
    const inside = join(root, 'docs', 'inside.md');
    for (const path of ['docs/inside.md', join(link, 'docs/inside.md'), inside])
      expect(remote(path), path).toBe(inside);
    expect(() => remote('up/outside.md')).toThrow(/outside project root/);
  });

  it('takes only a plain name where a handler builds a path from one', () => {
    const remote = (id: string, value: unknown) => {
      const [, domain, operation, key] = /^(\w+)\.(.+)\.(\w+)$/.exec(id) ?? [];
      return sanitizeParams({ [key ?? '']: value }, root, { domain, operation, remote: true });
    };
    for (const id of REMOTE_NAME_PARAMS) {
      for (const value of ['../x', '..', '.', '/etc/x', 'a/b', 'a\\b', '-x', '', ['../x'], 7])
        expect(() => remote(id, value), `${id} ${value}`).toThrow(/plain name/);
      expect(Object.values(remote(id, 'v2026.12.1-beta_1') ?? {})).toEqual(['v2026.12.1-beta_1']);
    }
  });

  it('takes evidence only from files inside the project', () => {
    const evidence = (value: unknown, remote = true) =>
      sanitizeParams({ evidence: value }, root, {
        domain: 'check',
        operation: 'gate.set',
        remote,
        parseEvidence: parseEvidenceString,
      })?.['evidence'];
    const outside = join(base, 'outside.md');
    for (const path of ['../outside.md', outside, 'link.md', 'up/outside.md'])
      for (const atom of [
        `files:docs/inside.md,${path}`,
        `test-run:${path}`,
        `qa-run:${path}`,
        `callsite-coverage:run:${path}`,
        `note:done;test-run:${path}`,
      ])
        expect(() => evidence(atom), atom).toThrow(/outside project root/);
    expect(() => evidence([`test-run:${outside}`])).toThrow(/must be text/);
    // The record keeps the text of the caller, and the handler names a wrong atom.
    for (const text of [
      'files:docs/inside.md;test-run:docs/inside.md',
      'note:see ../x',
      'nonsense',
    ])
      expect(evidence(text)).toBe(text);
    expect(evidence(`test-run:${outside}`, false)).toBe(`test-run:${outside}`);
    // Without the parser nothing was checked, so nothing passes.
    expect(() => sanitizeParams({ evidence: 'note:done' }, root, { remote: true })).toThrow(
      /cannot be checked/,
    );
  });

  it('takes only task ids in the items of a fanout', () => {
    const remote = (taskId: unknown) =>
      sanitizeParams(
        {
          items: [
            { team: 'a', taskId: 'T1' },
            { team: 'b', taskId },
          ],
        },
        root,
        {
          domain: 'orchestrate',
          operation: 'fanout',
          remote: true,
        },
      );
    expect(remote('T2')).toEqual({
      items: [
        { team: 'a', taskId: 'T1' },
        { team: 'b', taskId: 'T2' },
      ],
    });
    // The handler gets the id as it was read, not the text around it.
    expect(remote('t2')).toEqual(remote('T2'));
    for (const taskId of ['../x', '--force', '', undefined])
      expect(() => remote(taskId), String(taskId)).toThrow(/task ID/i);
  });

  it('installs a skill from a repository only, not from this machine', () => {
    const remote = (source: unknown) =>
      sanitizeParams({ source }, root, {
        domain: 'tools',
        operation: 'skill.install',
        remote: true,
      })?.['source'];
    for (const source of [
      '/etc',
      './x',
      '../x',
      '~',
      '~/x',
      ' /etc',
      'C:\\x',
      'owner/repo/../../../etc',
      ['/etc'],
    ])
      expect(() => remote(source), String(source)).toThrow(/at the command line only/);
    for (const source of [
      'library:ct-cleo',
      'ct-cleo',
      'owner/repo/skills/x',
      '@author/name',
      'https://github.com/owner/repo/tree/main/skills/x',
    ])
      expect(remote(source)).toBe(source);
  });

  // A new operation cannot take a path from a remote caller unnoticed: name the param like a path,
  // or list it in OTHER_PATH_PARAMS, or say why it is free (REMOTE_PATH_EXEMPTIONS, NOT_A_PATH).
  it('covers every path param of the operations registry', () => {
    const open: string[] = [];
    const exempt = new Set<string>();
    for (const { domain, operation, params = [] } of OPERATIONS)
      for (const { name, type, description } of params) {
        const id = `${domain}.${operation}.${name}`;
        const looksLikePath =
          /path|file|dir|root|folder|cwd|dest|output|^out$/i.test(name) ||
          /\b(?:paths?|files?|folders?|director(?:y|ies))\b/i.test(description);
        if (!looksLikePath || (type !== 'string' && type !== 'array')) continue;
        if (Object.hasOwn(REMOTE_PATH_EXEMPTIONS, id)) {
          exempt.add(id);
          continue;
        }
        try {
          const value = type === 'array' ? ['../outside.md'] : '../outside.md';
          sanitizeParams({ [name]: value }, root, { domain, operation, remote: true });
          if (!NOT_A_PATH.has(id)) open.push(`${id}: ${description}`);
        } catch {
          // Contained.
        }
      }
    expect(open).toEqual([]);
    expect([...exempt].sort()).toEqual(
      Object.keys(REMOTE_PATH_EXEMPTIONS)
        // Their params are not declared in the registry.
        .filter((id) => !/candidateFiles|adrPath/.test(id))
        .sort(),
    );
  });

  it('leaves the person at the terminal free to add a file from anywhere', () => {
    expect(add(join(base, 'outside.md'), false)).toBe(join(base, 'outside.md'));
  });
});
