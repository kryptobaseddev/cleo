/**
 * `DocsReadModel.resolveRef` (T14872): every slug `cleo docs list` shows
 * resolves on fetch, including manifest-only blob entries with no registry
 * row, and a miss names the nearest listed slugs.
 *
 * Seeds a real temp store: one registry doc owned by T1 (so the manifest
 * scan discovers the owner, as on a real store) and one manifest-only blob
 * under the same owner.
 *
 * @task T14872
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { CleoBlobStore } from '../../store/llmtxt-blob-adapter.js';
import { createDocsReadModel, describeDocRefMiss, nearestDocSlugs } from '../docs-read-model.js';

const MANIFEST_SLUG = 'SPEC-CONTENT-001-net-peptide-content-acceptance';
const MANIFEST_BODY = '# Net peptide content acceptance\n\nmanifest-only body.\n';

let env: TestDbEnv;

beforeEach(async () => {
  env = await createTestDb();
  const body = '# Email system runbook\n';
  await createAttachmentStore().put(
    Buffer.from(body, 'utf-8'),
    { kind: 'blob', storageKey: '', mime: 'text/markdown', size: body.length },
    'task',
    'T1',
    'resolve-ref-test',
    env.tempDir,
    { slug: 'email-system-runbook', type: 'note' },
  );
  const blobs = new CleoBlobStore({ projectRoot: env.tempDir });
  await blobs.open();
  try {
    await blobs.attach(
      'T1',
      `${MANIFEST_SLUG}.md`,
      new TextEncoder().encode(MANIFEST_BODY),
      'text/markdown',
    );
  } finally {
    await blobs.close();
  }
});

afterEach(async () => {
  await env.cleanup();
});

describe('DocsReadModel.resolveRef (T14872)', () => {
  it('lists the manifest-only blob under a slug', async () => {
    const listed = await createDocsReadModel(env.tempDir).listProjectDocs();
    const doc = listed.find((d) => d.slug === MANIFEST_SLUG);
    expect(doc?.source).toBe('manifest-db');
  });

  it('fetches a manifest-only doc by the slug docs list shows', async () => {
    const model = createDocsReadModel(env.tempDir);
    const resolved = await model.resolveRef(MANIFEST_SLUG);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) expect(resolved.doc.slug).toBe(MANIFEST_SLUG);

    const decoded = await model.fetchDecoded(MANIFEST_SLUG);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(decoded.content).toBe(MANIFEST_BODY);
  });

  it('keeps registry precedence for a registry slug', async () => {
    const resolved = await createDocsReadModel(env.tempDir).resolveRef('email-system-runbook');
    expect(resolved.ok).toBe(true);
    if (resolved.ok) expect(resolved.doc.source).toBe('tasks-db');
  });

  it('resolves a unique case-insensitive slug match with a note', async () => {
    const model = createDocsReadModel(env.tempDir);
    const decoded = await model.fetchDecoded(MANIFEST_SLUG.toLowerCase());
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.doc.slug).toBe(MANIFEST_SLUG);
      expect(decoded.content).toBe(MANIFEST_BODY);
      expect(decoded.note).toContain('case-insensitive');
    }
  });

  it('a miss names the nearest slugs and a fix with the best one', async () => {
    const decoded = await createDocsReadModel(env.tempDir).fetchDecoded('email-system');
    expect(decoded.ok).toBe(false);
    if (decoded.ok || decoded.reason !== 'not-found') throw new Error('expected not-found');
    expect(decoded.candidates[0]).toBe('email-system-runbook');
    expect(decoded.isFilePath).toBe(false);

    const report = describeDocRefMiss('email-system', decoded, { flags: '--content' });
    expect(report.message).toContain('email-system-runbook');
    expect(report.fix).toBe('cleo docs fetch email-system-runbook --content');
    expect(report.details.candidates).toContain('email-system-runbook');
  });

  it('a file path ref is reported as a file path, with the stem matched', async () => {
    const resolved = await createDocsReadModel(env.tempDir).resolveRef(
      '/Users/someone/project/docs/email-system-runbook.md',
    );
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.isFilePath).toBe(true);
    const report = describeDocRefMiss('/x/email-system-runbook.md', resolved);
    expect(report.message).toContain('is a file path, not a CLEO doc ref');
    expect(report.fix).toBe('cleo docs fetch email-system-runbook');
  });
});

describe('nearestDocSlugs (T14872)', () => {
  const slugs = [
    'email-system-runbook',
    'mcp-retention-schedulers-20261027',
    'sendlater-blend-e2e-witness',
    'compound-identity-successor',
    'unrelated-thing',
  ];

  it.each([
    ['email-system', 'email-system-runbook'],
    ['schedulers', 'mcp-retention-schedulers-20261027'],
    ['sendlater-blend-e2e-witness-20261207', 'sendlater-blend-e2e-witness'],
    ['t3088-compound-identity-successor', 'compound-identity-successor'],
    ['compound-identiti-sucessor', 'compound-identity-successor'],
    ['EMAIL-SYSTEM-RUNBOOK', 'email-system-runbook'],
  ])('%s → %s first', (query, best) => {
    expect(nearestDocSlugs(query, slugs)[0]).toBe(best);
  });

  it('returns at most five and nothing for an unrelated ref', () => {
    const many = Array.from({ length: 9 }, (_, i) => `alpha-${i}`);
    expect(nearestDocSlugs('alpha', many)).toHaveLength(5);
    expect(nearestDocSlugs('zzzzzzzz', slugs)).toEqual([]);
  });
});
