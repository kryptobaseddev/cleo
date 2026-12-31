/**
 * Integration test suite for the consolidated six-verb docs CLI surface.
 *
 * Tests the canonical verbs: add, update, fetch, list, remove, publish.
 * All tests run the compiled CLI as a subprocess against isolated project roots.
 *
 * @task T11188 (Saga T10516 / Epic T10521)
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CleoBlobStore } from '@cleocode/core/store/llmtxt-blob-adapter';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertSpawnReachedCommand, parseSoleEnvelope } from '../../__tests__/helpers/envelope.js';

// ── CLI dist discovery ──────────────────────────────────────────────────

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const PKG_ROOT = resolve(__dirname, '..', '..', '..', '..');
const CLI_DIST = resolve(PKG_ROOT, 'dist', 'cli', 'index.js');
const CLI_DIST_AVAILABLE = existsSync(CLI_DIST);

// ── Helpers ──────────────────────────────────────────────────────────────

interface CliResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly status: number | null;
}

function runCli(args: readonly string[], projectRoot: string): CliResult {
  const env = {
    ...process.env,
    CLEO_PROJECT_ROOT: projectRoot,
    CLEO_ROOT: projectRoot,
    CLEO_DIR: join(projectRoot, '.cleo'),
    CLEO_OUTPUT_FORMAT: 'json',
  };
  // T12109: 30s was too tight under shard load — a spawned CLI hit the cap with
  // status null on ubuntu CI (run 32334556443). 120s headroom plus one retry on a
  // timeout kill keeps a slow runner from failing the whole shard.
  const runOnce = (): CliResult => {
    const result = spawnSync('node', [CLI_DIST, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      encoding: 'utf-8',
      timeout: 120_000,
      cwd: projectRoot,
      env,
    });
    return {
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      status: result.status,
    };
  };
  const first = runOnce();
  return first.status === null ? runOnce() : first;
}

interface LafsEnvelope<TData = unknown> {
  readonly success: boolean;
  readonly data?: TData;
  readonly error?: {
    readonly code?: number | string;
    readonly codeName?: string;
    readonly message?: string;
  };
  readonly meta?: Record<string, unknown>;
}

function parseEnvelope<T = unknown>(stdout: string): LafsEnvelope<T> {
  // Strict by design (gh#1223). The previous implementation walked stdout
  // line by line and returned the first one that parsed, so anything appended
  // after the envelope — a dependency's `console.info`, say — was invisible.
  // ADR-086 says ONE envelope per call; a helper that tolerates extra output
  // makes stdout impurity untestable by construction.
  assertSpawnReachedCommand(stdout);
  return parseSoleEnvelope(stdout) as LafsEnvelope<T>;
}

let _seq = 0;
function uniqueSlug(prefix: string): string {
  return `${prefix}-${Date.now()}-${_seq++}`;
}

/** Write a temp file and add it as a doc via the CLI. */
async function addDocFile(
  projectRoot: string,
  taskId: string,
  content: string,
  opts?: { slug?: string; type?: string; title?: string },
): Promise<{ attachmentId: string; sha256: string; slug?: string }> {
  const slug = opts?.slug ?? uniqueSlug('test-doc');
  const filename = `${slug}.md`;
  const filePath = join(projectRoot, filename);
  await writeFile(filePath, content, 'utf-8');

  const cliArgs: string[] = ['docs', 'add', taskId, filePath, '--slug', slug, '--json'];
  if (opts?.type) cliArgs.push('--type', opts.type);
  if (opts?.title) cliArgs.push('--title', opts.title);

  const result = runCli(cliArgs, projectRoot);
  if (result.status !== 0) {
    throw new Error(
      `addDocFile failed (status=${result.status}): stdout=${result.stdout} stderr=${result.stderr}`,
    );
  }
  const env = parseEnvelope(result.stdout);
  if (!env.success) {
    throw new Error(`addDocFile failed: ${JSON.stringify(env.error)}`);
  }
  const data = (env.data ?? {}) as { attachmentId: string; sha256: string; slug?: string };
  return { ...data, slug };
}

/** Extract the attachments array from a docs list envelope. */
function parseListAttachments(stdout: string): Record<string, unknown>[] {
  const env = parseEnvelope<{ attachments?: Record<string, unknown>[] }>(stdout);
  if (!env.success) {
    throw new Error(`parseListAttachments: envelope not successful: ${JSON.stringify(env.error)}`);
  }
  return env.data?.attachments ?? [];
}

// ═══════════════════════════════════════════════════════════════════════════
// CLI E2E TESTS
// ═══════════════════════════════════════════════════════════════════════════

let projectRoot: string;

describe.runIf(CLI_DIST_AVAILABLE)('docs canonical six-verb CLI integration', () => {
  beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'cleo-T11188-'));
    await mkdir(join(projectRoot, '.cleo'), { recursive: true });
  });

  afterEach(async () => {
    await rm(projectRoot, { recursive: true, force: true }).catch(() => {
      /* never fail teardown */
    });
  });

  // ═════════════════════════════════════════════════════════════════════════
  // docs add
  // ═════════════════════════════════════════════════════════════════════════

  describe('docs add', () => {
    it('adds a doc from a file and returns attachment metadata', async () => {
      const filePath = join(projectRoot, 'test-doc.md');
      await writeFile(filePath, '# Test Doc\n\nHello world.', 'utf-8');

      const result = runCli(
        ['docs', 'add', 'T99999', filePath, '--type', 'spec', '--json'],
        projectRoot,
      );
      expect(result.status, `add failed; stdout=${result.stdout} stderr=${result.stderr}`).toBe(0);
      const env = parseEnvelope(result.stdout);
      expect(env.success).toBe(true);
      expect((env.data as Record<string, unknown>)?.attachmentId).toBeDefined();
    });

    it('adds a doc with --slug for a named attachment', async () => {
      const filePath = join(projectRoot, 'named.md');
      await writeFile(filePath, '# Named Doc', 'utf-8');
      const slug = uniqueSlug('my-test-doc');

      const result = runCli(
        ['docs', 'add', 'T99999', filePath, '--slug', slug, '--type', 'spec', '--json'],
        projectRoot,
      );
      expect(result.status, `add failed; stdout=${result.stdout} stderr=${result.stderr}`).toBe(0);
      const env = parseEnvelope(result.stdout);
      expect(env.success).toBe(true);
      expect((env.data as Record<string, unknown>)?.slug).toBe(slug);
    });

    it('rejects --replace (unknown flag)', () => {
      const result = runCli(
        ['docs', 'add', 'T99999', '/nonexistent.md', '--replace', '--json'],
        projectRoot,
      );
      expect(result.status).not.toBe(0);
    });
  });

  // ═════════════════════════════════════════════════════════════════════════
  // docs list
  // ═════════════════════════════════════════════════════════════════════════

  describe('docs list', () => {
    it('lists docs and returns attachments array', { timeout: 120_000 }, async () => {
      await addDocFile(projectRoot, 'T99999', '# Doc A');
      await addDocFile(projectRoot, 'T99999', '# Doc B');

      const result = runCli(['docs', 'list', '--task', 'T99999', '--json'], projectRoot);
      expect(result.status).toBe(0);

      const attachments = parseListAttachments(result.stdout);
      expect(attachments.length).toBeGreaterThanOrEqual(2);
    });

    it('lists docs with --type filter', { timeout: 120_000 }, async () => {
      await addDocFile(projectRoot, 'T99999', '# Spec A\n\n## Overview\n\nSpec content.', {
        type: 'spec',
      });
      await addDocFile(projectRoot, 'T99999', '# Spec B\n\n## Overview\n\nSpec content.', {
        type: 'spec',
      });
      await addDocFile(
        projectRoot,
        'T99999',
        '# ADR X\n\n## Decision\n\n## Context\n\nADR content.',
        { slug: uniqueSlug('adr-042'), type: 'adr', title: 'Adopt Drizzle v1 beta' },
      );

      const result = runCli(
        ['docs', 'list', '--task', 'T99999', '--type', 'adr', '--json'],
        projectRoot,
      );
      expect(result.status).toBe(0);

      const attachments = parseListAttachments(result.stdout);
      for (const item of attachments) {
        expect(item.type).toBe('adr');
      }
    });

    it('lists docs with --limit and --orderBy', { timeout: 120_000 }, async () => {
      await addDocFile(projectRoot, 'T99999', '# Doc 1');
      await addDocFile(projectRoot, 'T99999', '# Doc 2');
      await addDocFile(projectRoot, 'T99999', '# Doc 3');

      const result = runCli(
        ['docs', 'list', '--task', 'T99999', '--limit', '2', '--orderBy', 'newest', '--json'],
        projectRoot,
      );
      expect(result.status).toBe(0);

      const attachments = parseListAttachments(result.stdout);
      expect(attachments.length).toBeLessThanOrEqual(2);
    });
  });

  // ═════════════════════════════════════════════════════════════════════════
  // docs fetch
  // ═════════════════════════════════════════════════════════════════════════

  describe('docs fetch', () => {
    it('fetches an attachment by attachment ID', async () => {
      const doc = await addDocFile(projectRoot, 'T99999', '# Fetchable Doc');
      const result = runCli(['docs', 'fetch', doc.attachmentId, '--json'], projectRoot);
      expect(result.status).toBe(0);
      const env = parseEnvelope(result.stdout);
      expect(env.success).toBe(true);
    });

    it('fetches an attachment by SHA-256', async () => {
      const doc = await addDocFile(projectRoot, 'T99999', '# SHA Fetch');
      const result = runCli(['docs', 'fetch', doc.sha256, '--json'], projectRoot);
      expect(result.status).toBe(0);
      const env = parseEnvelope(result.stdout);
      expect(env.success).toBe(true);
    });

    it('errors on non-existent attachment ref', async () => {
      const result = runCli(['docs', 'fetch', 'att_nonexistent_ffffffff', '--json'], projectRoot);
      expect(result.status).not.toBe(0);
    });
  });

  // ═════════════════════════════════════════════════════════════════════════
  // docs remove
  // ═════════════════════════════════════════════════════════════════════════

  describe('docs remove', () => {
    it('removes an attachment ref from an owner and returns success', async () => {
      const doc = await addDocFile(projectRoot, 'T99999', '# Removable Doc');

      const result = runCli(
        ['docs', 'remove', doc.attachmentId, '--from', 'T99999', '--json'],
        projectRoot,
      );
      // Only an owner that holds the document can remove it; repeating this fails (T16262).
      expect(result.status).toBe(0);
      const env = parseEnvelope(result.stdout);
      expect(env.success).toBe(true);
    });

    it('errors when --from is missing', () => {
      const result = runCli(['docs', 'remove', 'att_something', '--json'], projectRoot);
      expect(result.status).not.toBe(0);
    });
  });

  // ═════════════════════════════════════════════════════════════════════════
  // docs publish
  // ═════════════════════════════════════════════════════════════════════════

  describe('docs publish', () => {
    it('publishes through dispatch with exact bytes and records an in-sync publication', async () => {
      const doc = await addDocFile(projectRoot, 'T99999', '# Publishable Doc\n\nHello publish!');

      // The advertised verb must reach the canonical publication service.
      const result = runCli(
        [
          'docs',
          'publish',
          doc.attachmentId,
          '--for',
          'T99999',
          '--to',
          'docs/published-spec.md',
          '--json',
        ],
        projectRoot,
      );
      expect(result.status).toBe(0);
      const env = parseEnvelope(result.stdout);
      expect(env.success).toBe(true);
      expect(env.data).toMatchObject({
        ownerId: 'T99999',
        relativePath: 'docs/published-spec.md',
        sha256: doc.sha256,
      });
      expect(await readFile(join(projectRoot, 'docs/published-spec.md'), 'utf8')).toBe(
        '# Publishable Doc\n\nHello publish!',
      );
      const status = runCli(['docs', 'status', '--json'], projectRoot);
      expect(status.status).toBe(0);
      expect(parseEnvelope(status.stdout).data).toMatchObject({ allInSync: true });
    });

    // T16569: the documented form, `cleo docs publish --for <owner> --to <path>`.
    const publishTo = (to: string, ...rest: string[]): CliResult =>
      runCli(['docs', 'publish', ...rest, '--for', 'T99999', '--to', to, '--json'], projectRoot);
    const published = (to: string): Promise<string> => readFile(join(projectRoot, to), 'utf8');

    it('T16569: publishes the only doc of the owner without naming it', async () => {
      await addDocFile(projectRoot, 'T99999', '# Only one\n');
      await addDocFile(projectRoot, 'T99998', '# Of another owner\n');

      const result = publishTo('docs/only.md');
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(await published('docs/only.md')).toBe('# Only one\n');
    });

    it('T16569: refuses several docs, lists their names and writes nothing', {
      timeout: 180_000,
    }, async () => {
      await addDocFile(projectRoot, 'T99999', '# Alpha\n\nFirst text.\n', { slug: 'alpha-guide' });
      await addDocFile(projectRoot, 'T99999', '# Beta\n\nOther words.\n', { slug: 'beta-notes' });

      for (const flags of [[], ['--dry-run']]) {
        const result = publishTo('docs/out.md', ...flags);
        expect(result.status, result.stdout + result.stderr).toBe(6);
        const env = parseEnvelope(result.stdout);
        expect(env.success).toBe(false);
        expect(env.error).toMatchObject({
          codeName: 'E_DOC_AMBIGUOUS',
          message: expect.stringMatching(/alpha-guide, beta-notes/),
          fix: expect.stringMatching(/cleo docs publish \S*alpha-guide\S* --for \S+ --to \S+/),
          details: { documents: ['alpha-guide', 'beta-notes'] },
        });
      }
      expect(existsSync(join(projectRoot, 'docs'))).toBe(false);
    });

    it('T16569: versions of one doc are one doc, and its current version is published', {
      timeout: 180_000,
    }, async () => {
      const first = await addDocFile(projectRoot, 'T99999', '# Versioned\n\nOne.\n', {
        slug: 'versioned-doc',
      });
      const next = join(projectRoot, 'next.md');
      await writeFile(next, '# Versioned\n\nTwo.\n', 'utf-8');
      const update = runCli(
        ['docs', 'update', 'versioned-doc', '--file', next, '--json'],
        projectRoot,
      );
      expect(update.status, update.stdout + update.stderr).toBe(0);

      const current = publishTo('docs/current.md');
      expect(current.status, current.stdout + current.stderr).toBe(0);
      expect(await published('docs/current.md')).toBe('# Versioned\n\nTwo.\n');

      const old = publishTo('docs/old.md', first.attachmentId);
      expect(old.status, old.stdout + old.stderr).toBe(0);
      expect(await published('docs/old.md')).toBe('# Versioned\n\nOne.\n');
    });

    it('T16569: publishes the named doc, not the newest one', { timeout: 180_000 }, async () => {
      const older = await addDocFile(projectRoot, 'T99999', '# Older\n\nFirst text.\n', {
        slug: 'older-guide',
      });
      const newer = await addDocFile(projectRoot, 'T99999', '# Newer\n\nOther words.\n', {
        slug: 'newer-notes',
      });

      const forms = [
        ['older-guide'],
        ['older-guide.md'],
        [older.attachmentId],
        [older.sha256],
        ['--attachment', 'older-guide'],
      ];
      for (const [index, form] of forms.entries()) {
        const to = `docs/named-${index}.md`;
        const result = publishTo(to, ...form);
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(await published(to), form.join(' ')).toBe('# Older\n\nFirst text.\n');
      }

      const two = publishTo('docs/two.md', 'older-guide', '--attachment', newer.attachmentId);
      expect(two.status).toBe(6);
      expect(parseEnvelope(two.stdout).error?.message).toContain('older-guide');

      const unknown = publishTo('docs/two.md', 'no-such-doc');
      expect(unknown.status).toBe(4);
      expect(parseEnvelope(unknown.stdout).error).toMatchObject({
        codeName: 'E_NOT_FOUND',
        details: { documents: ['newer-notes', 'older-guide'] },
      });
      expect(existsSync(join(projectRoot, 'docs/two.md'))).toBe(false);
    });

    /** Run a docs command that must succeed; its data. */
    const docs = (...args: string[]): Record<string, unknown> => {
      const result = runCli(['docs', ...args, '--json'], projectRoot);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      return parseEnvelope<Record<string, unknown>>(result.stdout).data ?? {};
    };
    /** Update a doc from a file holding this text; its data. */
    const updateDoc = async (slug: string, text: string, ...flags: string[]) => {
      await writeFile(join(projectRoot, 'update.md'), text, 'utf-8');
      return docs('update', slug, '--file', join(projectRoot, 'update.md'), ...flags);
    };
    /** Leave a file entry behind, as an older `docs remove` did. */
    const leaveFile = async (name: string, text: string): Promise<void> => {
      const files = new CleoBlobStore({ projectRoot });
      await files.open();
      try {
        await files.attach('T99999', name, new TextEncoder().encode(text), 'text/markdown');
      } finally {
        await files.close();
      }
    };
    const refusal = (result: CliResult): LafsEnvelope['error'] => {
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      return parseEnvelope(result.stdout).error;
    };

    it("T16569: publishes a doc that took another owner's text", { timeout: 180_000 }, async () => {
      await addDocFile(projectRoot, 'T99999', '# Own\n\nOld text.\n', { slug: 'own-guide' });
      await addDocFile(projectRoot, 'T99998', '# Shared\n\nSame text.\n', { slug: 'other-notes' });
      await updateDoc('own-guide', '# Shared\n\nSame text.\n');

      for (const [index, form] of [[], ['own-guide']].entries()) {
        const result = publishTo(`docs/shared-${index}.md`, ...form);
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(await published(`docs/shared-${index}.md`)).toBe('# Shared\n\nSame text.\n');
      }
    });

    it('T16569: publishes the merged text that fetch shows', { timeout: 180_000 }, async () => {
      const text = (a: string, b: string): string => `# Plan\n\n## A\n\n${a}\n\n## B\n\n${b}\n`;
      await addDocFile(projectRoot, 'T99999', text('one', 'two'), { slug: 'merged-plan' });
      const { metadata } = docs('fetch', 'merged-plan') as { metadata: { headVersionUid: string } };
      await updateDoc('merged-plan', text('one, first writer', 'two'));
      await updateDoc(
        'merged-plan',
        text('one', 'two, second writer'),
        '--base-version-uid',
        metadata.headVersionUid,
      );

      const { content } = docs('fetch', 'merged-plan');
      expect(content).toContain('first writer');
      expect(content).toContain('second writer');
      expect(publishTo('docs/merged.md').status).toBe(0);
      expect(await published('docs/merged.md')).toBe(content);
    });

    it('T16569: publishes text that docs sync stored', { timeout: 180_000 }, async () => {
      await addDocFile(projectRoot, 'T99999', '# Synced\n\nOld.\n', { slug: 'synced-guide' });
      await writeFile(join(projectRoot, 'synced-guide.md'), '# Synced\n\nEdited.\n', 'utf-8');
      docs('sync', '--from', 'synced-guide.md', '--for', 'T99999');

      expect(publishTo('docs/synced.md').status).toBe(0);
      expect(await published('docs/synced.md')).toBe('# Synced\n\nEdited.\n');
    });

    it('T16569: text synced after an update wins over the updated version', {
      timeout: 180_000,
    }, async () => {
      await addDocFile(projectRoot, 'T99999', '# Synced\n\nOld.\n', { slug: 'synced-guide' });
      const updated = await updateDoc('synced-guide', '# Synced\n\nUpdated.\n');
      await writeFile(join(projectRoot, 'synced-guide.md'), '# Synced\n\nEdited.\n', 'utf-8');
      docs('sync', '--from', 'synced-guide.md', '--for', 'T99999');

      const result = publishTo('docs/synced.md');
      expect(result.status, result.stdout + result.stderr).toBe(0);
      // `docs fetch` shows the updated text; the warning says how to publish that one.
      expect(parseEnvelope(result.stdout).meta?.['warnings']).toContainEqual(
        expect.objectContaining({
          code: 'W_DOC_SYNCED_TEXT_PUBLISHED',
          message: expect.stringContaining(`cleo docs publish ${String(updated['attachmentId'])}`),
        }),
      );
      expect(await published('docs/synced.md')).toBe('# Synced\n\nEdited.\n');
    });

    it("T16569: synced text that another owner also has is this owner's only doc", {
      timeout: 180_000,
    }, async () => {
      const text = '# Shared\n\nSame text.\n';
      await addDocFile(projectRoot, 'T99998', text, { slug: 'other-notes' });
      await writeFile(join(projectRoot, 'n.md'), text, 'utf-8');
      docs('sync', '--from', 'n.md', '--for', 'T99999');
      expect(publishTo('docs/n.md').status).toBe(0);
      expect(await published('docs/n.md')).toBe(text);
    });

    it("T16569: a doc synced to another owner's text stays one doc", {
      timeout: 180_000,
    }, async () => {
      const text = '# Shared\n\nSame text.\n';
      await addDocFile(projectRoot, 'T99998', text, { slug: 'other-notes' });
      await addDocFile(projectRoot, 'T99999', '# G\n\nOld.\n', { slug: 'g-guide' });
      await writeFile(join(projectRoot, 'g-guide.md'), text, 'utf-8');
      docs('sync', '--from', 'g-guide.md', '--for', 'T99999');
      for (const [index, form] of [[], ['g-guide'], ['g-guide.md']].entries()) {
        const result = publishTo(`docs/g-${index}.md`, ...form);
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(await published(`docs/g-${index}.md`)).toBe(text);
      }
    });

    it('T16569: every name a refusal prints is accepted', { timeout: 240_000 }, async () => {
      const gone = await addDocFile(projectRoot, 'T99999', '# Gone\n', { slug: 'gone-notes' });
      docs('remove', gone.attachmentId, '--from', 'T99999');
      await leaveFile('gone-notes.md', '# Gone\n');
      await addDocFile(projectRoot, 'T99999', '# G\n', { slug: 'g-guide' });
      const texts = new Map([
        ['g-guide', '# G\n'],
        ['gone-notes.md', '# Gone\n'],
      ]);
      for (const dir of ['a', 'b']) {
        await mkdir(join(projectRoot, dir));
        const path = join(projectRoot, dir, 'README.md');
        await writeFile(path, `# Readme of ${dir}\n`, 'utf-8');
        const { attachmentId } = docs('add', 'T99999', path);
        texts.set(String(attachmentId), `# Readme of ${dir}\n`);
      }

      const error = refusal(publishTo('docs/out.md')) as { details?: { documents?: string[] } };
      const names = error.details?.documents ?? [];
      expect(names).toEqual(expect.arrayContaining([...texts.keys()]));
      for (const [index, name] of names.entries()) {
        const result = publishTo(`docs/name-${index}.md`, name);
        expect(result.status, name + result.stdout + result.stderr).toBe(0);
        if (texts.has(name))
          expect(await published(`docs/name-${index}.md`), name).toBe(texts.get(name));
      }
    });

    it('T16569: a file name works without .md, and says when the file holds an earlier text', {
      timeout: 180_000,
    }, async () => {
      const path = join(projectRoot, 'handoff-van.md');
      await writeFile(path, '# Van\n\nOne.\n', 'utf-8');
      const { sha256 } = docs('add', 'T99999', path, '--slug', 'van-notes');
      const warnings = (result: CliResult): unknown => {
        expect(result.status, result.stdout + result.stderr).toBe(0);
        return parseEnvelope(result.stdout).meta?.['warnings'] ?? [];
      };
      const current = { code: 'W_DOC_CURRENT_VERSION_PUBLISHED' };
      expect(warnings(publishTo('docs/first.md', 'handoff-van'))).not.toContainEqual(
        expect.objectContaining(current),
      );
      expect(await published('docs/first.md')).toBe('# Van\n\nOne.\n');

      await updateDoc('van-notes', '# Van\n\nTwo.\n');
      for (const name of ['handoff-van', 'handoff-van.md']) {
        expect(warnings(publishTo('docs/van.md', name))).toContainEqual(
          expect.objectContaining({
            ...current,
            message: expect.stringContaining(`cleo docs publish ${String(sha256)} --for`),
          }),
        );
        expect(await published('docs/van.md')).toBe('# Van\n\nTwo.\n');
      }
      expect(warnings(publishTo('docs/van.md', 'van-notes'))).not.toContainEqual(
        expect.objectContaining(current),
      );
      expect(publishTo('docs/old.md', String(sha256)).status).toBe(0);
      expect(await published('docs/old.md')).toBe('# Van\n\nOne.\n');
    });

    it('T16569: two docs without slugs that share a file name are two docs', {
      timeout: 180_000,
    }, async () => {
      const ids: string[] = [];
      for (const dir of ['a', 'b']) {
        await mkdir(join(projectRoot, dir));
        const path = join(projectRoot, dir, 'README.md');
        await writeFile(path, `# Readme of ${dir}\n`, 'utf-8');
        ids.push(String(docs('add', 'T99999', path)['attachmentId']));
      }

      for (const form of [[], ['README.md'], ['README']])
        expect(refusal(publishTo('docs/readme.md', ...form))).toMatchObject({
          codeName: 'E_DOC_AMBIGUOUS',
          details: { documents: [...ids].sort() },
        });
      expect(existsSync(join(projectRoot, 'docs'))).toBe(false);
      for (const [index, dir] of ['a', 'b'].entries()) {
        const result = publishTo(`docs/${dir}.md`, ids[index] ?? '');
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(await published(`docs/${dir}.md`)).toBe(`# Readme of ${dir}\n`);
      }
    });

    it('T16569: a file entry that an older docs remove left is a doc like any other', {
      timeout: 180_000,
    }, async () => {
      const gone = await addDocFile(projectRoot, 'T99999', '# Gone\n\nOne.\n', {
        slug: 'gone-notes',
      });
      docs('remove', gone.attachmentId, '--from', 'T99999');
      await leaveFile('gone-notes.md', '# Gone\n\nOne.\n');
      const only = publishTo('left.md');
      expect(only.status, only.stdout + only.stderr).toBe(0);
      expect(await published('left.md')).toBe('# Gone\n\nOne.\n');

      await addDocFile(projectRoot, 'T99999', '# Kept\n\nWords.\n', { slug: 'kept-guide' });
      expect(refusal(publishTo('docs/out.md'))).toMatchObject({
        codeName: 'E_DOC_AMBIGUOUS',
        details: { documents: ['gone-notes.md', 'kept-guide'] },
      });
      expect(existsSync(join(projectRoot, 'docs'))).toBe(false);
      expect(publishTo('docs/kept.md', 'kept-guide').status).toBe(0);
      expect(await published('docs/kept.md')).toBe('# Kept\n\nWords.\n');
    });

    it('T16569: --target pr still needs a named doc, also in a dry run', () => {
      const result = runCli(
        ['docs', 'publish', '--target', 'pr', '--dry-run', '--json'],
        projectRoot,
      );
      expect(result.status).not.toBe(0);
      expect(parseEnvelope(result.stdout).error?.codeName).toBe('E_MISSING_ARG');
    });

    it('errors when --for is missing', () => {
      const result = runCli(
        ['docs', 'publish', '--to', 'docs/some-file.md', '--json'],
        projectRoot,
      );
      expect(result.status).not.toBe(0);
    });

    it('errors when --to is missing', () => {
      const result = runCli(['docs', 'publish', '--for', 'T99999', '--json'], projectRoot);
      expect(result.status).not.toBe(0);
    });
  });

  // ═════════════════════════════════════════════════════════════════════════
  // Cross-verb lifecycle: add → list → fetch → update → publish → remove
  // ═════════════════════════════════════════════════════════════════════════

  describe('cross-verb lifecycle', () => {
    const TASK_ID = 'T99988';

    it('completes add→fetch→update→remove lifecycle', { timeout: 180_000 }, async () => {
      const slug = uniqueSlug('lifecycle-test-doc');
      const addFilePath = join(projectRoot, `${slug}-v1.md`);
      await writeFile(addFilePath, '# Lifecycle Test v1\n\nInitial content.', 'utf-8');

      // 1. ADD
      const addResult = runCli(
        ['docs', 'add', TASK_ID, addFilePath, '--slug', slug, '--type', 'note', '--json'],
        projectRoot,
      );
      expect(addResult.status, `add failed: ${addResult.stderr}`).toBe(0);
      const addEnv = parseEnvelope(addResult.stdout);
      expect(addEnv.success).toBe(true);
      const addData = addEnv.data as Record<string, unknown>;
      expect(addData.slug).toBe(slug);
      const attachmentId = addData.attachmentId as string;
      expect(attachmentId).toBeDefined();

      // 2. FETCH (skip LIST — tested separately; LIST may hang from temp dirs)
      const fetchResult = runCli(['docs', 'fetch', attachmentId, '--json'], projectRoot);
      expect(fetchResult.status).toBe(0);
      expect(parseEnvelope(fetchResult.stdout).success).toBe(true);

      // 3. UPDATE
      const updateFilePath = join(projectRoot, `${slug}-v2.md`);
      await writeFile(updateFilePath, '# Lifecycle Test v2\n\nUpdated content.', 'utf-8');
      const updateResult = runCli(
        ['docs', 'update', slug, '--file', updateFilePath, '--json'],
        projectRoot,
      );
      expect(updateResult.status, `update failed: ${updateResult.stderr}`).toBe(0);
      const updateEnv = parseEnvelope(updateResult.stdout);
      expect(updateEnv.success).toBe(true);
      expect((updateEnv.data as Record<string, unknown>).changed).toBe(true);

      // 4. REMOVE
      const removeResult = runCli(
        ['docs', 'remove', attachmentId, '--from', TASK_ID, '--json'],
        projectRoot,
      );
      expect(removeResult.status).toBe(0);
      expect(parseEnvelope(removeResult.stdout).success).toBe(true);
    });
  });

  // ═════════════════════════════════════════════════════════════════════════
  // Error coverage
  // ═════════════════════════════════════════════════════════════════════════

  describe('error handling', () => {
    it('docs list rejects mutually exclusive --task/--session', () => {
      const result = runCli(
        ['docs', 'list', '--task', 'T1', '--session', 'ses_x', '--json'],
        projectRoot,
      );
      expect(result.status).not.toBe(0);
    });

    it('docs list rejects non-integer --limit', () => {
      const result = runCli(
        ['docs', 'list', '--task', 'T1', '--limit', 'abc', '--json'],
        projectRoot,
      );
      expect(result.status).not.toBe(0);
    });

    it('docs list rejects invalid --orderBy', () => {
      const result = runCli(
        ['docs', 'list', '--task', 'T1', '--orderBy', 'invalid', '--json'],
        projectRoot,
      );
      expect(result.status).not.toBe(0);
    });

    it('docs fetch with missing positional arg fails', () => {
      const result = runCli(['docs', 'fetch', '--json'], projectRoot);
      expect(result.status).not.toBe(0);
    });

    it('docs remove with missing positional arg fails', () => {
      const result = runCli(['docs', 'remove', '--json'], projectRoot);
      expect(result.status).not.toBe(0);
    });

    it('docs publish with missing --for fails', () => {
      const result = runCli(['docs', 'publish', '--to', 'docs/out.md', '--json'], projectRoot);
      expect(result.status).not.toBe(0);
    });

    it('docs publish with missing --to fails', () => {
      const result = runCli(['docs', 'publish', '--for', 'T99999', '--json'], projectRoot);
      expect(result.status).not.toBe(0);
    });

    it('docs publish with non-existent --for owner surfaces error', () => {
      const result = runCli(
        ['docs', 'publish', '--for', 'T_nonexistent_999', '--to', 'docs/out.md', '--json'],
        projectRoot,
      );
      expect(result.status).not.toBe(0);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Guard when CLI not built
// ═══════════════════════════════════════════════════════════════════════════

describe.runIf(!CLI_DIST_AVAILABLE)('docs canonical surface (CLI not built)', () => {
  it('skips because CLI dist is not available', () => {
    expect(CLI_DIST_AVAILABLE).toBe(false);
  });
});
