/**
 * Real CLI parsing/dispatch coverage for docs fetch metadata-only output.
 * Uses only the Vitest fork's isolated project and native document stores.
 *
 * @task T15118
 */

import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { LafsEnvelope } from '@cleocode/contracts/lafs';
import type { DocsFetchResult, DocsListResult } from '@cleocode/contracts/operations/docs';
import { renderUsage, runCommand } from 'citty';
import { beforeAll, describe, expect, it, vi } from 'vitest';

let docsCommand: typeof import('../docs.js').docsCommand;

const MANIFEST_SLUG = 'SPEC-CLI-T14872-manifest-only-doc';
const MANIFEST_BODY = '# Manifest-only doc\n\ncli content body.\n';
const LARGE_SLUG = 'synthetic-fetch-projection';
const LARGE_BODY = '# Synthetic fetch payload\n' + '"recorded context" é\n'.repeat(16000);
const BINARY_SLUG = 'synthetic-binary-fetch';
const BINARY_BODY = '%PDF-1.7 synthetic';

async function runDocs(argv: string[]): Promise<string> {
  const writes: string[] = [];
  const stdout = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
  try {
    await runCommand(docsCommand, { rawArgs: argv });
    return writes.join('');
  } finally {
    stdout.mockRestore();
  }
}

function fetchEnvelope(stdout: string) {
  const envelope = JSON.parse(stdout) as LafsEnvelope<DocsFetchResult>;
  expect(envelope.success).toBe(true);
  if (!envelope.success) throw new Error(envelope.error.message);
  return envelope;
}

beforeAll(async () => {
  const sandbox = process.env.CLEO_TEST_ALLOWED_DB_ROOTS;
  if (!sandbox) throw new Error('Native fixture writes require the Vitest fork sandbox');
  expect(process.env.VITEST).toBe('true');
  expect(process.env.CLEO_TEST_ENV_SANITIZED).toBe('1');
  expect(basename(sandbox)).toMatch(/^cleo-vitest-fork-/);
  expect(existsSync(join(sandbox, '.cleo-test-sandbox'))).toBe(true);
  expect(process.env.CLEO_TEST_ALLOW_PROJECT_DB).toBeUndefined();
  expect(process.env.CLEO_SESSION_ID).toBeUndefined();
  expect(process.env.CLEO_AGENT_ID).toBeUndefined();
  expect(process.env.CLEO_HOME).toBe(sandbox);
  expect(process.env.CLEO_ROOT).toBe(join(sandbox, 'project'));
  const { getProjectRoot } = await import('@cleocode/core/project-scope');
  const { resolveDualScopeDbPath } = await import('@cleocode/core/store/dual-scope-db');
  const root = getProjectRoot();
  const projectDb = resolveDualScopeDbPath('project', root);
  const globalDb = resolveDualScopeDbPath('global');
  expect(root).toBe(join(sandbox, 'project'));
  expect(projectDb).toBe(join(sandbox, 'project', '.cleo', 'cleo.db'));
  expect(globalDb).toBe(join(sandbox, 'cleo.db'));
  process.stderr.write(
    `T15118_FIXTURE_FENCE ${JSON.stringify({ sandbox, projectDb, globalDb })}\n`,
  );
  ({ docsCommand } = await import('../docs.js'));
  const { createAttachmentStore } = await import('@cleocode/core/store/attachment-store');
  const { CleoBlobStore } = await import('@cleocode/core/store/llmtxt-blob-adapter');
  await createAttachmentStore().put(
    Buffer.from(BINARY_BODY),
    { kind: 'blob', storageKey: '', mime: 'application/pdf', size: BINARY_BODY.length },
    'task',
    'T901',
    'cli-fetch-content-test',
    root,
    { slug: BINARY_SLUG, type: 'note' },
  );
  const blobs = new CleoBlobStore({ projectRoot: root });
  await blobs.open();
  try {
    await blobs.attach(
      'T901',
      `${MANIFEST_SLUG}.md`,
      new TextEncoder().encode(MANIFEST_BODY),
      'text/markdown',
    );
  } finally {
    await blobs.close();
  }
  const { DocsHandler } = await import('../../../dispatch/domains/docs.js');
  const added = await new DocsHandler().mutate('add', {
    ownerId: 'T901',
    content: LARGE_BODY,
    slug: LARGE_SLUG,
    type: 'note',
    attachedBy: 'fetch-projection-test',
  });
  expect(added.success).toBe(true);
});

describe('docs fetch metadata projection through real argv and dispatch (T15118)', () => {
  it('omits a listed manifest-only body and preserves identity and lineage', async () => {
    const listed = JSON.parse(
      await runDocs(['list', '--task', 'T901', '--limit', '0']),
    ) as LafsEnvelope<DocsListResult>;
    expect(listed.success).toBe(true);
    if (!listed.success) throw new Error(listed.error.message);
    expect(listed.data.population.truncated).toBe(false);
    expect(listed.data.attachments.map((doc) => doc.slug)).toContain(MANIFEST_SLUG);
    const full = fetchEnvelope(await runDocs(['fetch', MANIFEST_SLUG]));
    const metadata = fetchEnvelope(await runDocs(['fetch', MANIFEST_SLUG, '--no-content']));
    expect(full.data.content).toBe(MANIFEST_BODY);
    expect(metadata.data.content).toBeUndefined();
    expect(metadata.data.bytesBase64).toBeUndefined();
    expect(metadata.data.inlined).toBe(false);
    expect(metadata.data.metadata).toEqual(full.data.metadata);
    expect(metadata.data.lineage).toEqual(full.data.lineage);
    expect(metadata.data.metadata.slug).toBe(MANIFEST_SLUG);
  });

  it('measures exact large serialized output bytes without changing the document', async () => {
    const fullStdout = await runDocs(['fetch', LARGE_SLUG]);
    const metadataStdout = await runDocs(['fetch', LARGE_SLUG, '--no-content']);
    const full = fetchEnvelope(fullStdout);
    const metadata = fetchEnvelope(metadataStdout);
    expect(full.data.content).toBe(LARGE_BODY);
    expect(full.data.metadata.headVersionUid).toEqual(expect.any(String));
    expect(full.data.lineage?.currentSlug).toBe(LARGE_SLUG);
    const { content, bytesBase64, ...withoutBody } = full.data;
    expect(content).toBe(LARGE_BODY);
    expect(bytesBase64).toBeUndefined();
    expect(metadata.data).toEqual({ ...withoutBody, inlined: false });
    const fullDataBytes = Buffer.byteLength(JSON.stringify(full.data));
    const metadataDataBytes = Buffer.byteLength(JSON.stringify(metadata.data));
    expect(fullDataBytes - metadataDataBytes).toBe(
      Buffer.byteLength(`"content":${JSON.stringify(LARGE_BODY)},`) - 1,
    );
    const fullOutputBytes = Buffer.byteLength(fullStdout);
    const metadataOutputBytes = Buffer.byteLength(metadataStdout);
    expect(fullOutputBytes / metadataOutputBytes).toBeGreaterThan(100);
    expect(fetchEnvelope(await runDocs(['fetch', LARGE_SLUG])).data).toEqual(full.data);
    process.stderr.write(
      `T15118_SERIALIZED_PROOF ${JSON.stringify({
        bodyBytes: Buffer.byteLength(LARGE_BODY),
        fullOutputBytes,
        metadataOutputBytes,
        fullDataBytes,
        metadataDataBytes,
        outputByteRatio: fullOutputBytes / metadataOutputBytes,
        limitation:
          'One synthetic output projection; no runtime, billed-token or whole-system improvement claim.',
      })}\n`,
    );
  });

  it('omits base64 binary bytes while preserving the default binary envelope', async () => {
    const full = fetchEnvelope(await runDocs(['fetch', BINARY_SLUG]));
    expect(full.data.bytesBase64).toBe(Buffer.from(BINARY_BODY).toString('base64'));
    const metadata = fetchEnvelope(await runDocs(['fetch', BINARY_SLUG, '--no-content']));
    expect(metadata.data.content).toBeUndefined();
    expect(metadata.data.bytesBase64).toBeUndefined();
    expect(metadata.data.inlined).toBe(false);
    expect(metadata.data.metadata).toEqual(full.data.metadata);
  });

  it.each(['--content', '--decoded'])('preserves raw UTF-8 output for %s', async (flag) => {
    expect(await runDocs(['fetch', LARGE_SLUG, flag])).toBe(LARGE_BODY);
  });

  it.each([
    ['--content', '--no-content'],
    ['--no-content', '--content'],
    ['--decoded', '--no-content'],
    ['--no-content', '--decoded'],
  ])('gives --no-content precedence for %s %s', async (...flags) => {
    const metadata = fetchEnvelope(await runDocs(['fetch', LARGE_SLUG, ...flags]));
    expect(metadata.data.content).toBeUndefined();
    expect(metadata.data.bytesBase64).toBeUndefined();
    expect(metadata.data.inlined).toBe(false);
  });
});

describe('docsCommand (native citty)', () => {
  it('validates required arguments on deferred and inline commands', async () => {
    await expect(runDocs(['graph'])).rejects.toThrow('Missing required argument: --root');
    await expect(runDocs(['fetch'])).rejects.toThrow(
      'Missing required positional argument: ATTACHMENT-REF',
    );
  });

  it('resolves deferred commands for help with their original names (T15800)', async () => {
    const subs = await (typeof docsCommand.subCommands === 'function'
      ? docsCommand.subCommands()
      : docsCommand.subCommands);
    const help = await renderUsage(docsCommand);
    for (const name of [
      'graph',
      'set-alias',
      'link-decision',
      'unlink-decision',
      'audit',
      'triage',
      'stats',
      'rot',
      'citations',
      'migrate',
      'modernize',
      'serve',
      'open',
      'stop',
      'viewer-status',
      'viewer',
    ]) {
      const load = subs?.[name];
      expect(load, name).toBeTypeOf('function');
      if (typeof load !== 'function') continue;
      const command = await load();
      expect(command.meta).toMatchObject({ name, description: expect.any(String) });
      expect(help).toContain(name);
    }
  });

  it('exports a command with the correct name', () => {
    expect(docsCommand).toBeDefined();
    const meta = typeof docsCommand.meta === 'function' ? docsCommand.meta() : docsCommand.meta;
    expect((meta as { name: string }).name).toBe('docs');
  });

  it('has a description containing "docs"', () => {
    const meta = typeof docsCommand.meta === 'function' ? docsCommand.meta() : docsCommand.meta;
    expect((meta as { description: string }).description).toContain('Canonical');
  });

  it('has sync and check subcommands', () => {
    // T13361: gap-check retired (replaced by docs check); sync retained until
    // the CI docs drift gate stops naming it as the fix.
    const subs = docsCommand.subCommands as Record<string, unknown> | undefined;
    expect(subs).toBeDefined();
    expect(subs?.['sync']).toBeDefined();
    expect(subs?.['check']).toBeDefined();
    expect(subs?.['gap-check']).toBeUndefined();
  });

  it('has add, list, fetch, remove subcommands', () => {
    const subs = docsCommand.subCommands as Record<string, unknown> | undefined;
    expect(subs?.['add']).toBeDefined();
    expect(subs?.['list']).toBeDefined();
    expect(subs?.['fetch']).toBeDefined();
    expect(subs?.['remove']).toBeDefined();
  });
});
