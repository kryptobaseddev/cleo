/**
 * Readers for the tracked identity: `.cleo/project.json` (T12716) and the
 * legacy write-once `.cleo/project-id` (T12325).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ProjectResumeAnchors, parseProjectResumeAnchors } from '../index.js';
import {
  formatPortableProjectId,
  formatProjectManifest,
  isValidPortableProjectId,
  isValidProjectDisplayName,
  parsePortableProjectId,
  parseProjectManifest,
  readPortableProjectId,
  readProjectIdFile,
  readProjectManifest,
} from '../portable-project-id.js';

describe('portable project id', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cleo-portable-id-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('round-trips the written format, ignoring the comment header', () => {
    expect(parsePortableProjectId(formatPortableProjectId('c78d09c3a8ee'))).toEqual({
      status: 'valid',
      projectId: 'c78d09c3a8ee',
    });
  });

  it('accepts every id shape CLEO has minted and rejects path-like input', () => {
    expect(isValidPortableProjectId('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
    expect(isValidPortableProjectId('c78d09c3a8ee')).toBe(true);
    expect(isValidPortableProjectId('../etc/passwd')).toBe(false);
    expect(isValidPortableProjectId('has space')).toBe(false);
  });

  it('distinguishes absent from invalid', () => {
    expect(readPortableProjectId(root)).toEqual({ status: 'absent' });
    mkdirSync(join(root, '.cleo'));
    writeFileSync(join(root, '.cleo', 'project-id'), 'a\nb\n');
    expect(readPortableProjectId(root)).toMatchObject({ status: 'invalid' });
    writeFileSync(join(root, '.cleo', 'project-id'), '\n');
    expect(readPortableProjectId(root)).toMatchObject({ status: 'invalid' });
  });

  it('round-trips project.json with a stable key order and trailing newline', () => {
    const body = formatProjectManifest({ schemaVersion: 1, id: 'c78d09c3a8ee', name: 'cleocode' });
    expect(body).toBe(
      '{\n  "schemaVersion": 1,\n  "id": "c78d09c3a8ee",\n  "name": "cleocode"\n}\n',
    );
    expect(parseProjectManifest(body)).toEqual({
      status: 'valid',
      manifest: { schemaVersion: 1, id: 'c78d09c3a8ee', name: 'cleocode' },
    });
  });

  it('rejects a newer schemaVersion, a bad id, a path-like name and non-objects', () => {
    const bad = [
      '{"schemaVersion":2,"id":"c78d09c3a8ee","name":"x"}',
      '{"schemaVersion":1,"id":"../etc","name":"x"}',
      '{"schemaVersion":1,"id":"c78d09c3a8ee","name":"a/b"}',
      '{"schemaVersion":1,"id":"c78d09c3a8ee","name":""}',
      '[]',
      'not json',
    ];
    for (const body of bad) expect(parseProjectManifest(body)).toMatchObject({ status: 'invalid' });
    // Unknown extra keys do not alter portable identity validity.
    expect(
      parseProjectManifest('{"schemaVersion":1,"id":"c78d09c3a8ee","name":"x","extra":true}'),
    ).toMatchObject({ status: 'valid' });
  });

  it('validates display names as labels, never paths', () => {
    expect(isValidProjectDisplayName('cleo-platform')).toBe(true);
    expect(isValidProjectDisplayName('My Project')).toBe(true);
    expect(isValidProjectDisplayName('~home')).toBe(false);
    expect(isValidProjectDisplayName(' padded ')).toBe(false);
    expect(isValidProjectDisplayName('a\\b')).toBe(false);
    expect(isValidProjectDisplayName('x'.repeat(121))).toBe(false);
  });

  it('resolves project.json first, then project-id; a broken project.json never falls through', () => {
    mkdirSync(join(root, '.cleo'));
    writeFileSync(join(root, '.cleo', 'project-id'), formatPortableProjectId('legacy-id'));
    expect(readPortableProjectId(root)).toEqual({
      status: 'valid',
      projectId: 'legacy-id',
      file: 'project-id',
    });
    writeFileSync(
      join(root, '.cleo', 'project.json'),
      formatProjectManifest({ schemaVersion: 1, id: 'manifest-id', name: 'n' }),
    );
    expect(readPortableProjectId(root)).toEqual({
      status: 'valid',
      projectId: 'manifest-id',
      file: 'project.json',
      name: 'n',
    });
    expect(readProjectIdFile(root)).toMatchObject({ projectId: 'legacy-id' });
    writeFileSync(join(root, '.cleo', 'project.json'), '{');
    expect(readPortableProjectId(root)).toMatchObject({ status: 'invalid', file: 'project.json' });
    expect(readProjectManifest(root)).toMatchObject({ status: 'invalid' });
  });
});

describe('project resume anchors', () => {
  const projectId = 'c78d09c3a8ee';
  const document = { kind: 'document', slug: 'project-index', sha256: 'a'.repeat(64) } as const;
  const anchors = (id: string = projectId): ProjectResumeAnchors => ({
    schemaVersion: 1,
    projectId: id,
    rootTaskIds: ['T4009'],
    index: document,
    continuation: { kind: 'task', id: 'T4010' },
    source: { kind: 'decision', id: 'D946' },
  });
  const manifest = (declaration: unknown) =>
    formatProjectManifest({
      schemaVersion: 1,
      id: projectId,
      name: 'Acme',
      future: { keep: true },
      resumeAnchors: declaration,
    });

  it.each([
    projectId,
    '550e8400-e29b-41d4-a716-446655440000',
  ])('round-trips explicit provenance for project identity %s', (id) => {
    const value = anchors(id);
    const raw = formatProjectManifest({ schemaVersion: 1, id, name: 'Acme', resumeAnchors: value });
    expect(parseProjectResumeAnchors(raw, id)).toEqual({ status: 'valid', anchors: value });
    expect(value.source).toEqual({ kind: 'decision', id: 'D946' });
    const parsed = parseProjectManifest(raw);
    expect(parsed.status).toBe('valid');
    if (parsed.status !== 'valid') throw new Error('identity was lost');
    expect(formatProjectManifest(parsed.manifest)).toBe(raw);
  });

  it('reports a missing declaration without manufacturing a root or source', () => {
    const raw = formatProjectManifest({ schemaVersion: 1, id: projectId, name: 'Acme' });
    expect(parseProjectResumeAnchors(raw, projectId)).toEqual({ status: 'absent' });
    expect(parseProjectManifest(raw)).toMatchObject({
      status: 'valid',
      manifest: { id: projectId },
    });
  });

  it.each([
    null,
    [],
    { ...anchors(), source: { kind: 'owner', id: 'lead' } },
    { ...anchors(), rootTaskIds: [] },
    { ...anchors(), rootTaskIds: ['T4009', 'T4009'] },
    { ...anchors(), rootTaskIds: ['../foreign'] },
    { ...anchors(), rootTaskIds: ['not-a-task'] },
    { ...anchors(), rootTaskIds: ['T123.1'] },
    { ...anchors(), index: { kind: 'task', id: 'T4010' } },
    { ...anchors(), continuation: { kind: 'decision', id: 'D946' } },
    { ...anchors(), source: { ...document, sha256: 'not-a-hash' } },
    { ...anchors(), source: { kind: 'task', id: projectId } },
  ])('reports malformed optional metadata without invalidating identity: %j', (value) => {
    const raw = manifest(value);
    expect(parseProjectResumeAnchors(raw, projectId)).toMatchObject({ status: 'malformed' });
    const parsed = parseProjectManifest(raw);
    expect(parsed).toMatchObject({ status: 'valid', manifest: { id: projectId } });
    if (parsed.status !== 'valid') throw new Error('optional metadata invalidated identity');
    expect(formatProjectManifest(parsed.manifest)).toBe(raw);
  });

  it('reports unsupported optional versions and retains their opaque bytes as JSON', () => {
    const raw = manifest({ schemaVersion: 2, futureProtocol: ['keep', 'opaque'] });
    expect(parseProjectResumeAnchors(raw, projectId)).toMatchObject({ status: 'unsupported' });
    const parsed = parseProjectManifest(raw);
    expect(parsed.status).toBe('valid');
    if (parsed.status !== 'valid') throw new Error('optional version invalidated identity');
    expect(formatProjectManifest(parsed.manifest)).toBe(raw);
  });

  it('distinguishes a foreign manifest and a foreign declaration from missing anchors', () => {
    expect(parseProjectResumeAnchors(manifest(anchors('foreign-id')), projectId)).toMatchObject({
      status: 'foreign',
    });
    expect(parseProjectResumeAnchors(manifest(anchors()), 'foreign-id')).toMatchObject({
      status: 'foreign',
    });
  });

  it('bounds roots and block size instead of silently truncating a declaration', () => {
    expect(
      parseProjectResumeAnchors(
        manifest({ ...anchors(), rootTaskIds: Array.from({ length: 9 }, (_, i) => `T${i}`) }),
        projectId,
      ),
    ).toMatchObject({ status: 'malformed' });
    expect(
      parseProjectResumeAnchors(
        manifest({ schemaVersion: 2, future: 'x'.repeat(4096) }),
        projectId,
      ),
    ).toMatchObject({ status: 'malformed' });
  });

  it('preserves unrelated unknown extensions across the identity formatter', () => {
    const raw = manifest(anchors());
    const parsed = parseProjectManifest(raw);
    if (parsed.status !== 'valid') throw new Error('identity is not valid');
    expect(parsed.manifest['future']).toEqual({ keep: true });
    expect(parseProjectResumeAnchors(formatProjectManifest(parsed.manifest), projectId)).toEqual({
      status: 'valid',
      anchors: anchors(),
    });
  });
});
