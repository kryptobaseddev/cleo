/**
 * End-to-end smoke test for publish verb consolidation (T11190/T10516-K1).
 *
 * Covers:
 *   AC1 — publish, dry-run, and rollback flows
 *   AC2 — all doc types through consolidated publish path
 *   AC3 — audit trail entry for each publish operation
 *
 * AC4-AC5 (CLI surface tests) live in:
 *   packages/cleo/src/cli/commands/__tests__/docs-publish-smoke.test.ts
 *
 * @task T11190
 * @saga T10516 (SG-DOCS-CLI-SIMPLIFICATION)
 * @epic T10521 (T10516-E: Docs dogfood regression harness)
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { computeProjectHash, resolveTaskWorktreePath } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─── Module mocks (hoisted) ──────────────────────────────────────────────────

vi.mock('../../store/blob-ops.js', () => ({
  blobList: vi.fn(),
  blobRead: vi.fn(),
  blobReadBySha: vi.fn(),
}));

vi.mock('../../paths.js', async () => ({
  ...(await vi.importActual<typeof import('../../paths.js')>('../../paths.js')),
  getProjectRoot: vi.fn(() => '/tmp/test-project'),
}));

// ─── Imports (after mocks) ───────────────────────────────────────────────────

import { createAttachmentStore } from '../../store/attachment-store.js';
import * as blobOps from '../../store/blob-ops.js';
import { closeAllDatabases } from '../../store/sqlite.js';

import {
  listPublications,
  publishDocs,
  readPublicationsLedger,
  recordPublication,
  statusDocs,
} from '../docs-ops.js';
import { reserveSlug } from '../slug-allocator.js';

// ─── Test helpers ────────────────────────────────────────────────────────────

function newProjectRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'publish-smoke-test-'));
  mkdirSync(join(root, '.cleo'), { recursive: true });
  return root;
}

function blob(name: string, sha: string, uploadedAt = 1000, sizeBytes = 100) {
  return { name, sha256: sha, sizeBytes, mimeType: 'text/markdown', uploadedAt };
}

// ─── AC1: publishDocs — publish, explicit attachment (rollback), and dry-run ──

describe('AC1: publishDocs — publish, explicit attachment (rollback), and dry-run', () => {
  beforeEach(() => {
    vi.mocked(blobOps.blobList).mockResolvedValue([]);
    vi.mocked(blobOps.blobRead).mockResolvedValue(new Uint8Array([]));
  });

  it('publishes the most-recently-uploaded version by default (publish flow)', async () => {
    const blobs = [
      blob('doc.md', 'sha-old', 1000),
      blob('doc.md', 'sha-new', 5000),
      blob('doc.md', 'sha-mid', 2000),
    ];
    vi.mocked(blobOps.blobList).mockResolvedValue(blobs);
    vi.mocked(blobOps.blobRead).mockResolvedValue(new Uint8Array([97, 98, 99]));

    const result = await publishDocs({
      ownerId: 'T123',
      toPath: join(tmpdir(), 'out', 'doc.md'),
      allowOutsideRoot: true,
    });

    expect(result.blobSha256).toBe('sha-new');
    expect(result.blobName).toBe('doc.md');
    expect(result.bytes).toBe(3);
    expect(result.ownerId).toBe('T123');
    expect(result.sha256).toBe(createHash('sha256').update('abc').digest('hex'));
  });

  it('rollback: publishes an explicit historical version via attachmentId', async () => {
    const blobs = [
      blob('spec.md', 'sha-v1', 1000),
      blob('spec.md', 'sha-v2', 2000),
      blob('spec.md', 'sha-v3', 3000),
    ];
    vi.mocked(blobOps.blobList).mockResolvedValue(blobs);
    vi.mocked(blobOps.blobRead).mockResolvedValue(new Uint8Array([120]));

    const result = await publishDocs({
      ownerId: 'T123',
      attachmentId: 'sha-v1',
      toPath: join(tmpdir(), 'out', 'rollback.md'),
      allowOutsideRoot: true,
    });

    expect(result.blobSha256).toBe('sha-v1');
    expect(result.blobName).toBe('spec.md');
  });

  it('rollback: explicit attachmentId overrides latest', async () => {
    const blobs = [blob('doc.md', 'ancient', 1), blob('doc.md', 'latest', 999999)];
    vi.mocked(blobOps.blobList).mockResolvedValue(blobs);
    vi.mocked(blobOps.blobRead).mockResolvedValue(new Uint8Array([1]));

    const result = await publishDocs({
      ownerId: 'T456',
      attachmentId: 'ancient',
      toPath: join(tmpdir(), 'out', 'ancient.md'),
      allowOutsideRoot: true,
    });

    expect(result.blobSha256).toBe('ancient');
  });

  it('dry-run: throws when no attachments exist for the owner', async () => {
    vi.mocked(blobOps.blobList).mockResolvedValue([]);

    await expect(
      publishDocs({ ownerId: 'T_NONE', toPath: join(tmpdir(), 'x.md'), allowOutsideRoot: true }),
    ).rejects.toThrow('no attachments found');
  });

  it('dry-run: throws when explicit attachmentId is not found', async () => {
    vi.mocked(blobOps.blobList).mockResolvedValue([blob('only.md', 'sha-only', 1000)]);

    await expect(
      publishDocs({
        ownerId: 'T123',
        attachmentId: 'sha-missing',
        toPath: join(tmpdir(), 'x.md'),
        allowOutsideRoot: true,
      }),
    ).rejects.toThrow('not found');
  });

  it('refuses to write outside projectRoot when allowOutsideRoot is not set', async () => {
    vi.mocked(blobOps.blobList).mockResolvedValue([blob('a.md', 'sha', 1000)]);

    await expect(publishDocs({ ownerId: 'T1', toPath: '/etc/passwd' })).rejects.toThrow(
      'refusing to write outside projectRoot',
    );
  });
});

// ─── AC2: all doc types through consolidated publish path ─────────────────────

describe('T13376: registered canonical worktree publication boundaries', () => {
  let fixture: string;
  let root: string;
  let worktree: string;

  const git = (cwd: string, args: string[]): void => {
    execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  };
  beforeEach(() => {
    fixture = realpathSync(mkdtempSync(join(tmpdir(), 'publish-worktree-')));
    root = join(fixture, 'main');
    mkdirSync(root);
    vi.stubEnv('CLEO_HOME', join(fixture, 'cleo-home'));
    git(root, ['init', '-q']);
    git(root, [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@cleo.dev',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-qm',
      'fixture',
    ]);
    worktree = resolveTaskWorktreePath(computeProjectHash(root), 'T13376');
    git(root, ['worktree', 'add', '--detach', '-q', worktree]);
    vi.mocked(blobOps.blobList).mockResolvedValue([blob('spec.md', 'fixture-sha')]);
    vi.mocked(blobOps.blobRead).mockResolvedValue(Buffer.from('canonical attachment'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(fixture, { recursive: true, force: true });
  });

  it('publishes the store attachment into the registered task worktree without an override', async () => {
    for (const path of ['docs/spec/design.md', '.changeset/reviewed.md']) {
      const target = join(worktree, path);
      const result = await publishDocs({ ownerId: 'T13376', projectRoot: root, toPath: target });
      expect(result.publishedPath).toBe(target);
      expect(readFileSync(target, 'utf8')).toBe('canonical attachment');
      expect(blobOps.blobList).toHaveBeenCalledWith('T13376', root);
    }
  });

  it('rejects registered worktrees outside the canonical paths layout', async () => {
    const other = join(fixture, 'arbitrary-linked');
    git(root, ['worktree', 'add', '--detach', '-q', other]);
    // T14081: a registered but non-canonical worktree is refused naming why.
    await expect(
      publishDocs({ ownerId: 'T13376', projectRoot: root, toPath: join(other, 'docs/a.md') }),
    ).rejects.toThrow(
      /refusing to publish into linked worktree .*only the canonical CLEO worktree path/,
    );
  });

  it('rejects an unregistered directory despite a canonical task path', async () => {
    const absent = resolveTaskWorktreePath(computeProjectHash(root), 'T99999');
    mkdirSync(absent, { recursive: true });
    await expect(
      publishDocs({ ownerId: 'T13376', projectRoot: root, toPath: join(absent, 'docs/a.md') }),
    ).rejects.toThrow('refusing to write outside projectRoot');
  });

  it.each([
    'main',
    'worktree',
  ])('rejects symlink parent escapes from %s, including a new leaf', async (source) => {
    const outside = join(fixture, 'outside');
    mkdirSync(outside);
    const checkout = source === 'main' ? root : worktree;
    symlinkSync(outside, join(checkout, 'docs'), 'dir');
    await expect(
      publishDocs({
        ownerId: 'T13376',
        projectRoot: root,
        toPath: join(checkout, 'docs/new/design.md'),
      }),
    ).rejects.toThrow('refusing to write outside projectRoot');
  });

  it('rejects another repository occupying the project canonical task path', async () => {
    const foreign = resolveTaskWorktreePath(computeProjectHash(root), 'T99999');
    mkdirSync(foreign, { recursive: true });
    git(foreign, ['init', '-q']);
    await expect(
      publishDocs({ ownerId: 'T13376', projectRoot: root, toPath: join(foreign, 'docs/a.md') }),
    ).rejects.toThrow('refusing to write outside projectRoot');
  });

  it('ignores ambient repository variables when validating Git registration', async () => {
    const foreign = join(fixture, 'foreign');
    mkdirSync(foreign);
    git(foreign, ['init', '-q']);
    vi.stubEnv('GIT_DIR', join(foreign, '.git'));
    vi.stubEnv('GIT_WORK_TREE', foreign);
    const result = await publishDocs({
      ownerId: 'T13376',
      projectRoot: root,
      toPath: join(worktree, 'docs/a.md'),
    });
    expect(readFileSync(result.publishedPath, 'utf8')).toBe('canonical attachment');
  });

  it('T13388 publishes the actual owner-bound canonical changeset by UUID, SHA, slug and default', async () => {
    mkdirSync(join(root, '.cleo'));
    vi.mocked(blobOps.blobList).mockResolvedValue([]);
    vi.mocked(blobOps.blobRead).mockClear();
    const slug = 'owner-bound-changeset';
    const reservation = await reserveSlug('changeset', slug, { cwd: root });
    expect(reservation.ok).toBe(true);
    const store = createAttachmentStore();
    const text = '---\n"@cleocode/core": patch\n---\n\nReviewable changeset.\n';
    const metadata = await store.put(
      text,
      {
        kind: 'blob',
        storageKey: '',
        mime: 'text/markdown',
        size: Buffer.byteLength(text),
        description: slug,
      },
      'task',
      'T13388',
      'test',
      root,
      { slug, type: 'changeset' },
    );
    // T13362: publish fallback bytes resolve from the blob store by content
    // address — emulate the docs.add mirror (content-addressed file) and let
    // the mocked blobReadBySha read it from disk.
    const blobDir = join(root, '.cleo', 'blobs', 'blobs');
    mkdirSync(blobDir, { recursive: true });
    writeFileSync(join(blobDir, metadata.sha256), text);
    vi.mocked(blobOps.blobReadBySha).mockReset();
    vi.mocked(blobOps.blobReadBySha).mockImplementation(async (sha, dir) => {
      try {
        return new Uint8Array(readFileSync(join(dir, '.cleo', 'blobs', 'blobs', sha)));
      } catch {
        return null;
      }
    });
    try {
      for (const attachmentId of [metadata.id, metadata.sha256, slug, undefined]) {
        const result = await publishDocs({
          ownerId: 'T13388',
          attachmentId,
          projectRoot: root,
          toPath: join(worktree, '.changeset', `${attachmentId ?? 'default'}.md`),
        });
        expect(result.blobSha256).toBe(metadata.sha256);
        expect(result.blobName).toBe(
          metadata.attachment.kind === 'blob' ? basename(metadata.attachment.storageKey) : slug,
        );
        expect(readFileSync(result.publishedPath, 'utf8')).toContain('Reviewable changeset.');
      }
      await expect(
        publishDocs({
          ownerId: 'T99999',
          attachmentId: metadata.id,
          projectRoot: root,
          toPath: join(worktree, '.changeset/wrong-owner.md'),
        }),
      ).rejects.toThrow('not found for owner');
      expect(blobOps.blobRead).not.toHaveBeenCalled();
    } finally {
      await closeAllDatabases();
    }
  });

  // ── T14135: publish from any canonical worktree; status across checkouts ──

  it('T14135: publishes into a canonical-location worktree whatever its name, recording a repo-relative path', async () => {
    const named = join(dirname(worktree), 'wave-d');
    git(root, ['worktree', 'add', '--detach', '-q', named]);
    const result = await publishDocs({
      ownerId: 'T13376',
      projectRoot: root,
      toPath: join(named, 'docs/guide/a.md'),
    });
    expect(readFileSync(join(named, 'docs/guide/a.md'), 'utf8')).toBe('canonical attachment');
    expect(result.relativePath).toBe('docs/guide/a.md');
  });

  it('T14135: a relative --to run from a canonical worktree lands in that worktree, not the root', async () => {
    const result = await publishDocs({
      ownerId: 'T13376',
      projectRoot: root,
      toPath: 'docs/guide/b.md',
      cwd: worktree,
    });
    expect(result.publishedPath).toBe(join(worktree, 'docs/guide/b.md'));
    expect(existsSync(join(worktree, 'docs/guide/b.md'))).toBe(true);
    expect(existsSync(join(root, 'docs/guide/b.md'))).toBe(false);
    expect(result.relativePath).toBe('docs/guide/b.md');
  });

  it('T14135: a relative --to run from the project root still lands in the root', async () => {
    const result = await publishDocs({
      ownerId: 'T13376',
      projectRoot: root,
      toPath: 'docs/guide/c.md',
      cwd: root,
    });
    expect(result.publishedPath).toBe(join(root, 'docs/guide/c.md'));
    expect(result.relativePath).toBe('docs/guide/c.md');
  });

  it('T14135: status reads the default branch for an unpulled mirror and reports an unmerged worktree mirror as pending-merge', async () => {
    const commit = (args: string[]) =>
      git(root, [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@cleo.dev',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ]);
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    // The default branch tracks docs/merged.md; the root checkout is detached
    // at the fixture commit, so it has not "pulled" it.
    const fixtureCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root })
      .toString()
      .trim();
    git(root, ['checkout', '-q', '-B', 'main']);
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs/merged.md'), 'merged text\n');
    git(root, ['add', 'docs/merged.md']);
    commit(['commit', '-qm', 'merged doc']);
    git(root, ['checkout', '-q', '--detach', fixtureCommit]);
    // An unmerged publication sits only in the canonical worktree.
    mkdirSync(join(worktree, 'docs'), { recursive: true });
    writeFileSync(join(worktree, 'docs/pending.md'), 'pending text\n');
    vi.mocked(blobOps.blobList).mockResolvedValue([]);
    try {
      for (const [path, text] of [
        ['docs/merged.md', 'merged text\n'],
        ['docs/pending.md', 'pending text\n'],
        ['docs/gone.md', 'gone text\n'],
      ] as const) {
        await recordPublication({
          ownerId: 'T14135',
          blobName: path,
          publishedPath: path,
          lastBlobSha: sha(text),
          projectRoot: root,
        });
      }
      const status = await statusDocs({ projectRoot: root });
      const drift = Object.fromEntries(
        status.items.filter((i) => i.ownerId === 'T14135').map((i) => [i.publishedPath, i.drift]),
      );
      expect(drift).toEqual({
        'docs/merged.md': 'in-sync',
        'docs/pending.md': 'pending-merge',
        'docs/gone.md': 'deleted',
      });
    } finally {
      await closeAllDatabases();
    }
  });
});

describe('AC2: all doc types through consolidated publish path', () => {
  const docTypes = [
    'spec',
    'adr',
    'research',
    'handoff',
    'note',
    'llm-readme',
    'plan',
    'release-note',
  ];

  beforeEach(() => {
    vi.mocked(blobOps.blobRead).mockResolvedValue(new Uint8Array([100, 101, 102]));
  });

  for (const kind of docTypes) {
    it(`publishes doc type '${kind}' through the consolidated path`, async () => {
      const blobs = [blob(`${kind}.md`, `sha-${kind}`, 5000, 200)];
      vi.mocked(blobOps.blobList).mockResolvedValue(blobs);

      const result = await publishDocs({
        ownerId: 'T100',
        toPath: join(tmpdir(), 'out', `docs/${kind}/test.md`),
        allowOutsideRoot: true,
      });

      expect(result.blobSha256).toBe(`sha-${kind}`);
      expect(result.blobName).toBe(`${kind}.md`);
      expect(result.bytes).toBe(3);
    });
  }

  it('a mix of docs from the same owner must be named (T16569)', async () => {
    const blobs = [
      blob('adr-001.md', 'sha-adr', 5000),
      blob('spec-design.md', 'sha-spec', 4000),
      blob('research-findings.md', 'sha-research', 3000),
    ];
    vi.mocked(blobOps.blobList).mockResolvedValue(blobs);

    const target = {
      ownerId: 'T_MIXED',
      toPath: join(tmpdir(), 'out', 'mixed.md'),
      allowOutsideRoot: true,
    };
    await expect(publishDocs(target)).rejects.toMatchObject({
      codeName: 'E_DOC_AMBIGUOUS',
      details: { documents: ['adr-001.md', 'research-findings.md', 'spec-design.md'] },
    });

    const result = await publishDocs({ ...target, attachmentId: 'spec-design.md' });
    expect(result.blobSha256).toBe('sha-spec');
    expect(result.blobName).toBe('spec-design.md');
  });
});

// ─── AC3: audit trail — publications ledger ───────────────────────────────────

describe('AC3: audit trail — publications ledger', () => {
  let root: string;

  beforeEach(() => {
    root = newProjectRoot();
    process.env['CLEO_DIR'] = join(root, '.cleo');
    vi.mocked(blobOps.blobRead).mockResolvedValue(new Uint8Array([97]));
    vi.mocked(blobOps.blobList).mockResolvedValue([blob('doc.md', 'sha-audit', 1000)]);
  });

  afterEach(() => {
    delete process.env['CLEO_DIR'];
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* ok */
    }
  });

  it('recordPublication creates an audit trail entry in the ledger', async () => {
    await recordPublication({
      ownerId: 'T_AUDIT',
      blobName: 'doc.md',
      publishedPath: 'docs/adr/test.md',
      lastBlobSha: 'sha-audit',
      projectRoot: root,
    });

    const entries = await readPublicationsLedger(root);
    expect(entries).toHaveLength(1);
    expect(entries[0].ownerId).toBe('T_AUDIT');
    expect(entries[0].blobName).toBe('doc.md');
    expect(entries[0].publishedPath).toBe('docs/adr/test.md');
    expect(entries[0].lastBlobSha).toBe('sha-audit');
    expect(entries[0].publishedAt).toBeTruthy();
    expect(() => new Date(entries[0].publishedAt)).not.toThrow();
  });

  it('recordPublication upserts on (ownerId, blobName, publishedPath)', async () => {
    await recordPublication({
      ownerId: 'T_UPSERT',
      blobName: 'spec.md',
      publishedPath: 'docs/spec/api.md',
      lastBlobSha: 'sha-v1',
      projectRoot: root,
    });
    await recordPublication({
      ownerId: 'T_UPSERT',
      blobName: 'spec.md',
      publishedPath: 'docs/spec/api.md',
      lastBlobSha: 'sha-v2',
      projectRoot: root,
    });

    const entries = await readPublicationsLedger(root);
    expect(entries).toHaveLength(1);
    expect(entries[0].lastBlobSha).toBe('sha-v2');
  });

  it('recordPublication adds distinct entries for different paths', async () => {
    await recordPublication({
      ownerId: 'T_MULTI',
      blobName: 'doc.md',
      publishedPath: 'docs/adr/001.md',
      lastBlobSha: 'sha-1',
      projectRoot: root,
    });
    await recordPublication({
      ownerId: 'T_MULTI',
      blobName: 'doc.md',
      publishedPath: 'docs/spec/design.md',
      lastBlobSha: 'sha-2',
      projectRoot: root,
    });

    const entries = await readPublicationsLedger(root);
    expect(entries).toHaveLength(2);
    const paths = entries.map((e) => e.publishedPath).sort();
    expect(paths).toEqual(['docs/adr/001.md', 'docs/spec/design.md']);
  });

  it('listPublications returns all entries', async () => {
    await recordPublication({
      ownerId: 'T_A',
      blobName: 'a.md',
      publishedPath: 'docs/a.md',
      lastBlobSha: 'sha-a',
      projectRoot: root,
    });
    await recordPublication({
      ownerId: 'T_B',
      blobName: 'b.md',
      publishedPath: 'docs/b.md',
      lastBlobSha: 'sha-b',
      projectRoot: root,
    });
    await recordPublication({
      ownerId: 'T_C',
      blobName: 'c.md',
      publishedPath: 'docs/c.md',
      lastBlobSha: 'sha-c',
      projectRoot: root,
    });

    expect(await listPublications({ projectRoot: root })).toHaveLength(3);
  });

  it('T14633: status shows the blob each ledger row published, not the doc head', async () => {
    // One owner, one blob name, two mirror paths published at different blobs.
    vi.mocked(blobOps.blobList).mockResolvedValue([blob('doc.md', 'sha-head', 2000)]);
    await recordPublication({
      ownerId: 'T_ROWS',
      blobName: 'doc.md',
      publishedPath: 'docs/old.md',
      lastBlobSha: 'sha-old',
      projectRoot: root,
    });
    await recordPublication({
      ownerId: 'T_ROWS',
      blobName: 'doc.md',
      publishedPath: 'docs/head.md',
      lastBlobSha: 'sha-head',
      projectRoot: root,
    });

    const status = await statusDocs({ projectRoot: root });
    const byPath = Object.fromEntries(
      status.items
        .filter((i) => i.ownerId === 'T_ROWS')
        .map((i) => [i.publishedPath, { blobSha: i.blobSha, headBlobSha: i.headBlobSha }]),
    );
    expect(byPath).toEqual({
      'docs/old.md': { blobSha: 'sha-old', headBlobSha: 'sha-head' },
      'docs/head.md': { blobSha: 'sha-head', headBlobSha: 'sha-head' },
    });
  });

  it('readPublicationsLedger returns empty array when the store has no rows', async () => {
    // T13362: the ledger is the project store's `docs_publications` table —
    // a store with no rows (and no legacy JSON seed source) means "no
    // publications recorded yet".
    const emptyRoot = newProjectRoot();
    process.env['CLEO_DIR'] = join(emptyRoot, '.cleo');
    expect(await readPublicationsLedger(emptyRoot)).toEqual([]);
    rmSync(emptyRoot, { recursive: true, force: true });
  });

  it('readPublicationsLedger returns empty array for corrupt JSON', async () => {
    writeFileSync(join(root, '.cleo', 'docs-publications.json'), 'not json {{{', 'utf-8');
    expect(await readPublicationsLedger(root)).toEqual([]);
  });
});

// ─── Integration: full publish lifecycle smoke ────────────────────────────────

describe('Integration: full publish lifecycle smoke', () => {
  let root: string;

  beforeEach(() => {
    root = newProjectRoot();
    process.env['CLEO_DIR'] = join(root, '.cleo');
    vi.mocked(blobOps.blobRead).mockResolvedValue(new Uint8Array([99, 108, 101, 111])); // "cleo"
    vi.mocked(blobOps.blobList).mockResolvedValue([blob('smoke.md', 'sha-smoke', 9999, 256)]);
  });

  afterEach(() => {
    delete process.env['CLEO_DIR'];
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* ok */
    }
  });

  it('full smoke: publish + audit trail + re-read', async () => {
    const result = await publishDocs({
      ownerId: 'T_SMOKE',
      toPath: join(root, 'docs', 'adr', 'smoke-test.md'),
      projectRoot: root,
    });

    expect(result.blobSha256).toBe('sha-smoke');
    expect(result.relativePath).toBe('docs/adr/smoke-test.md');
    expect(result.sha256).toBe(createHash('sha256').update('cleo').digest('hex'));

    await recordPublication({
      ownerId: result.ownerId,
      blobName: result.blobName,
      publishedPath: result.relativePath,
      lastBlobSha: result.blobSha256,
      projectRoot: root,
    });

    const entries = await listPublications({ projectRoot: root });
    expect(entries).toHaveLength(1);
    expect(entries[0].publishedPath).toBe('docs/adr/smoke-test.md');

    // Publish again with updated blob
    vi.mocked(blobOps.blobList).mockResolvedValue([blob('smoke.md', 'sha-v2', 99999, 512)]);
    vi.mocked(blobOps.blobRead).mockResolvedValue(new Uint8Array([118, 50]));

    const result2 = await publishDocs({
      ownerId: 'T_SMOKE',
      toPath: join(root, 'docs', 'adr', 'smoke-test.md'),
      projectRoot: root,
    });

    expect(result2.blobSha256).toBe('sha-v2');

    await recordPublication({
      ownerId: result2.ownerId,
      blobName: result2.blobName,
      publishedPath: result2.relativePath,
      lastBlobSha: result2.blobSha256,
      projectRoot: root,
    });

    const entriesAfter = await listPublications({ projectRoot: root });
    expect(entriesAfter).toHaveLength(1);
    expect(entriesAfter[0].lastBlobSha).toBe('sha-v2');
  });

  it('full smoke: multiple doc types in one lifecycle', async () => {
    const docs = [
      { kind: 'adr', name: 'adr-099.md', sha: 'sha-adr', uploadedAt: 10000 },
      { kind: 'spec', name: 'api-spec.md', sha: 'sha-spec', uploadedAt: 9000 },
      { kind: 'research', name: 'findings.md', sha: 'sha-research', uploadedAt: 8000 },
    ];

    for (const doc of docs) {
      vi.mocked(blobOps.blobList).mockResolvedValue([blob(doc.name, doc.sha, doc.uploadedAt)]);
      vi.mocked(blobOps.blobRead).mockResolvedValue(
        new Uint8Array(Buffer.from(`content-${doc.kind}`)),
      );

      const result = await publishDocs({
        ownerId: `T_${doc.kind.toUpperCase()}`,
        toPath: join(root, 'docs', doc.kind, doc.name),
        projectRoot: root,
      });

      await recordPublication({
        ownerId: result.ownerId,
        blobName: result.blobName,
        publishedPath: result.relativePath,
        lastBlobSha: result.blobSha256,
        projectRoot: root,
      });
    }

    const entries = await listPublications({ projectRoot: root });
    expect(entries).toHaveLength(3);

    const owners = entries.map((e) => e.ownerId).sort();
    expect(owners).toEqual(['T_ADR', 'T_RESEARCH', 'T_SPEC']);

    const paths = entries.map((e) => e.publishedPath).sort();
    expect(paths).toEqual([
      'docs/adr/adr-099.md',
      'docs/research/findings.md',
      'docs/spec/api-spec.md',
    ]);
  });
});
