/**
 * `docs.fetch` dispatch (T14872): a slug `docs list` shows from the blob
 * store only (no registry row) is fetchable, and a miss returns
 * `E_NOT_FOUND` with the nearest slugs, `details.candidates` and a fix naming
 * the best one. The MCP surface dispatches through this handler.
 *
 * @task T14872
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DocsHandler } from '../docs.js';

const MANIFEST_SLUG = 'SPEC-CONTENT-001-net-peptide-content-acceptance';
const MANIFEST_BODY = '# Net peptide content acceptance\n\nmanifest-only body.\n';

let tempDir: string;

describe('docs.fetch resolves every listed slug (T14872)', () => {
  beforeAll(async () => {
    // The vitest fork pins the project root to its sandbox; seed there.
    const { CleoBlobStore, getProjectRoot } = await import('@cleocode/core/internal');
    const root = getProjectRoot();
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-docs-fetch-listed-'));
    const file = join(tempDir, 'runbook.md');
    await writeFile(file, '# Email system runbook (T14872)\n', 'utf-8');
    const added = await new DocsHandler().mutate('add', {
      ownerId: 'T900',
      file,
      slug: 'email-system-runbook',
      type: 'note',
      attachedBy: 'fetch-listed-test',
    });
    expect(added.error).toBeUndefined();

    // A manifest-only blob under the same owner: listed, no registry row.
    const blobs = new CleoBlobStore({ projectRoot: root });
    await blobs.open();
    try {
      await blobs.attach(
        'T900',
        `${MANIFEST_SLUG}.md`,
        new TextEncoder().encode(MANIFEST_BODY),
        'text/markdown',
      );
    } finally {
      await blobs.close();
    }
  });

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('fetches a manifest-only doc by the slug docs list shows', async () => {
    const response = await new DocsHandler().query('fetch', { attachmentRef: MANIFEST_SLUG });
    expect(response.error).toBeUndefined();
    expect(response.success).toBe(true);
    expect(JSON.stringify(response.data)).toContain('manifest-only body.');
  });

  it('a miss names the nearest slugs and fixes with the best one', async () => {
    const response = await new DocsHandler().query('fetch', { attachmentRef: 'email-system' });
    expect(response.success).toBe(false);
    expect(response.error?.code).toBe('E_NOT_FOUND');
    expect(response.error?.message).toContain('email-system-runbook');
    expect(response.error?.fix).toBe('cleo docs fetch email-system-runbook');
    const details = response.error?.details as { candidates?: string[] } | undefined;
    expect(details?.candidates?.[0]).toBe('email-system-runbook');
  });

  it('a unique case-insensitive slug match resolves', async () => {
    const response = await new DocsHandler().query('fetch', {
      attachmentRef: MANIFEST_SLUG.toLowerCase(),
    });
    expect(response.success).toBe(true);
  });
});
