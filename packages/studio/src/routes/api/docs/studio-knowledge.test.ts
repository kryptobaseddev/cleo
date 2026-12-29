import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Actor, Akb, sqlite } from '@cleocode/akb-core';
import { buildGitDocs, type GitDocs } from '@cleocode/akb-core/git';
import type { BlobAttachment } from '@cleocode/contracts';
import type {
  DocChanges,
  KnowledgeRecord,
  KnowledgeSearch,
} from '@cleocode/contracts/docs-library.js';
import { syncDocsFts } from '@cleocode/core/docs/docs-fts';
import { recordNewDocIdentity, updateDocBySlug } from '@cleocode/core/docs/docs-update';
import { renameDocSlug } from '@cleocode/core/docs/slug-rename';
import { ensureFts5Tables, rebuildFts5Index } from '@cleocode/core/memory/brain-search';
import { observeBrain } from '@cleocode/core/memory/retrieval/observe';
import { createAttachmentStore } from '@cleocode/core/store/attachment-store';
import { readMigrationFilesCached } from '@cleocode/core/store/migration-files';
import { resolveCorePackageMigrationsFolder } from '@cleocode/core/store/resolve-migrations-folder';
import { bindTasksDomain, closeAllDatabases, closeDb } from '@cleocode/core/store/sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getTasksDbPath, withStudioProjectScope } from '$lib/server/cleo-home.js';
import { readAkb, searchAkb } from '$lib/server/docs-akb.js';
import * as registry from '$lib/server/project-context.js';
import { linked, noteHref, noteParts, urlFor } from '../../docs/links.js';
import {
  hasSymbol,
  noteBlocks,
  queryText,
  refreshDocsList,
  renderPage,
  sameWidgets,
} from '../../docs/render.js';
import { DELETE, GET, POST } from './+server.js';

let root: string;
let projects: ReturnType<typeof registry.listRegisteredProjects>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'studio-library-'));
  vi.stubEnv('CLEO_HOME', join(root, 'global'));
  vi.stubEnv('CLEO_STUDIO_AKB', '{}');
  projects = ['alpha', 'beta'].map((projectId) => {
    const projectPath = join(root, projectId);
    mkdirSync(join(projectPath, '.git'), { recursive: true });
    mkdirSync(join(projectPath, '.cleo'));
    writeFileSync(
      join(projectPath, '.cleo', 'project-info.json'),
      JSON.stringify({ projectId, projectHash: projectId }),
    );
    const tasksDbPath = getTasksDbPath(projectPath);
    return {
      projectId,
      name: projectId,
      projectPath,
      tasksDbPath,
      brainDbPath: tasksDbPath,
      taskCount: 0,
      nodeCount: 0,
      fileCount: 0,
      relationCount: 0,
      lastSeen: '',
      lastIndexed: null,
      healthStatus: 'ok',
    };
  });
  vi.spyOn(registry, 'listRegisteredProjects').mockReturnValue(projects);
});

afterEach(() => {
  closeDb();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function blob(bytes: Buffer, mime = 'text/markdown'): Omit<BlobAttachment, 'sha256'> {
  return { kind: 'blob', storageKey: '', mime, size: bytes.byteLength };
}

function event(query: string, init?: RequestInit): Parameters<typeof GET>[0] {
  const url = new URL('http://localhost/api/docs?' + query);
  const active = projects[0];
  const path = getTasksDbPath(active.projectPath);
  return {
    url,
    getClientAddress: () => '127.0.0.1',
    request: new Request(url, init),
    locals: {
      projectCtx: {
        ...active,
        tasksDbPath: path,
        brainDbPath: path,
        tasksDbExists: true,
        brainDbExists: true,
      },
    },
  };
}

it('leaves an inactive store with a pending migration untouched, even on a targeted read', async () => {
  for (const { projectPath } of projects)
    await withStudioProjectScope(projectPath, () => syncDocsFts(projectPath));
  const { projectPath } = projects[1];
  await withStudioProjectScope(projectPath, async () => {
    const { native } = await bindTasksDomain(projectPath);
    const newest = readMigrationFilesCached(
      resolveCorePackageMigrationsFolder('drizzle-cleo-project'),
    ).at(-1);
    if (!newest) throw new Error('No project migrations');
    const removed = native
      .prepare('DELETE FROM __drizzle_migrations WHERE hash = ?')
      .run(newest.hash);
    expect(removed.changes).toBe(1);
  });
  await closeAllDatabases();
  const digest = () =>
    createHash('sha256')
      .update(readFileSync(getTasksDbPath(projectPath)))
      .digest('hex');
  const before = digest();
  for (const query of ['', 'q=orchard', 'project=beta&source=memory&q=orchard']) {
    const result: KnowledgeSearch = await (await GET(event(query))).json();
    expect(result.issues).toContainEqual(expect.stringMatching(/^beta .*upgrade/));
    expect(result.hits.some((hit) => hit.project === 'beta')).toBe(false);
  }
  await expect(GET(event('project=beta&id=manual'))).rejects.toMatchObject({ status: 409 });
  expect(digest()).toBe(before);
});

it('reports an absent index without creating it in another project', async () => {
  const { projectPath } = projects[1];
  await withStudioProjectScope(projectPath, async () => {
    const { native } = await bindTasksDomain(projectPath);
    native.exec('DROP TABLE IF EXISTS docs_fts');
  });
  for (const query of ['project=beta', 'project=beta&source=page&q=orchard']) {
    const result: KnowledgeSearch = await (await GET(event(query))).json();
    expect(result.issues).toEqual(['beta · Docs index unavailable']);
  }
});

it('keeps identical slugs distinct, reads live heads and rejects stale or wrong-project writes', async () => {
  for (const { projectId, projectPath } of projects) {
    const bytes = Buffer.from('# ' + projectId + ' orchard\n\n[[guide]]\n');
    await withStudioProjectScope(projectPath, () =>
      createAttachmentStore().put(bytes, blob(bytes), 'task', 'T100', 'test', projectPath, {
        slug: 'orchard-page',
        type: 'note',
      }),
    );
  }
  const beta = projects[1].projectPath;
  await withStudioProjectScope(beta, () => syncDocsFts(beta));
  const search: KnowledgeSearch = await (await GET(event('source=page&q=orchard'))).json();
  expect(search.issues).toEqual([]);
  expect(search.hits.map((h) => h.project)).toEqual(['alpha', 'beta']);
  const url = 'project=alpha&id=orchard-page';
  const res = await GET(event(url));
  const original: KnowledgeRecord = await res.json();
  expect(original.content).toContain('alpha');
  expect(original.links).toContainEqual(expect.objectContaining({ project: 'alpha', id: 'guide' }));
  const tag = res.headers.get('etag')!;
  expect((await GET(event(url, { headers: { 'if-none-match': tag } }))).status).toBe(304);
  const edit = { method: 'POST', headers: { 'if-match': tag }, body: '# Revised orchard\n' };
  await expect(POST(event('project=beta&id=orchard-page', edit))).rejects.toMatchObject({
    status: 403,
  });
  expect((await POST(event(url, edit))).status).toBe(200);
  await expect(POST(event(url, edit))).rejects.toMatchObject({ status: 412 });
  const hits: KnowledgeSearch = await (
    await GET(event('project=alpha&q=revised&source=page'))
  ).json();
  expect(hits.hits.map((h) => h.id)).toEqual(['orchard-page']);
  expect((await (await GET(event('project=beta&id=orchard-page'))).json()).content).toContain(
    'beta',
  );
  await expect(GET(event('project=/tmp&id=orchard-page'))).rejects.toMatchObject({ status: 404 });
  await expect(
    GET(event(url, { headers: { origin: 'https://other.example' } })),
  ).rejects.toMatchObject({ status: 403 });
  await expect(GET(event(url, { headers: { host: 'other.example' } }))).rejects.toMatchObject({
    status: 403,
  });
});

it('keeps inline Markdown edits lossless outside the selected block and isolates agent widgets', () => {
  const widget = '```cleo-html\r\n<button>Run</button>\r\n```';
  const source = '# Orchard 🍐\r\n\r\nWeigh each bin.\r\n\r\n' + widget + '\r\n';
  const blocks = noteBlocks(source);
  expect(blocks.map((b) => source.slice(b.start, b.end))).toEqual([
    '# Orchard 🍐',
    'Weigh each bin.',
    widget,
  ]);
  const { start, end } = blocks[1];
  const next = source.slice(0, start) + 'Check the scale.' + source.slice(end);
  expect(next).toEqual(source.replace('Weigh each bin.', 'Check the scale.'));
  expect(sameWidgets(source, next)).toBe(true);
  expect(sameWidgets(source, source.replace('Run', 'Change'))).toBe(false);
  expect(sameWidgets('', source)).toBe(false);
  expect(renderPage('    <CleoQuery q="example" />', false, false).query).toBe('');
  expect(queryText('<CleoQuery q="orchard" />')).toBe('orchard');
  expect(queryText('```\n<CleoQuery q="orchard" />\n```')).toBe('');
});

it('resolves inline references in their own project and avoids email and URL fragments', () => {
  expect(noteHref('alpha', 'beta/guide#First steps')).toBe(
    '/docs?project=beta&source=doc&id=guide#First%20steps',
  );
  expect(noteHref('alpha', '#Harvest')).toBe('#Harvest');
  const header = '---\r\nexample: "#orchard @picker"\r\n---\r\n';
  const source = header + '\r\n# Title\r\n\r\n\\#orchard `@picker`\r\n';
  expect(hasSymbol(source, '#orchard')).toBe(false);
  expect(hasSymbol(source, '@picker')).toBe(false);
  expect(noteBlocks(source).map((b) => source.slice(b.start, b.end))).toEqual([
    header.trimEnd(),
    '# Title',
    '\\#orchard `@picker`',
  ]);
  const text = 'a@example.com https://example.com/#skip #orchard @picker [[beta/guide]]';
  expect(noteParts(text).filter((_, i) => i % 2)).toEqual([
    '#orchard',
    '@picker',
    '[[beta/guide]]',
  ]);
  expect(urlFor(linked('alpha', 'beta/guide'))).toBe('/docs?project=beta&source=doc&id=guide');
  expect(linked('alpha', 'memory:O-8')).toMatchObject({
    project: 'alpha',
    source: 'memory',
    id: 'O-8',
  });
});

it('matches Markdown tags and mentions only in prose, not repeated words or fenced examples', async () => {
  const { projectPath } = projects[0];
  await withStudioProjectScope(projectPath, async () => {
    for (const [slug, content] of [
      ['prose', 'A **#orchard** note for @picker.'],
      ['example', 'Orchard picker.\n\n```md\n#orchard @picker\n```'],
    ]) {
      const bytes = Buffer.from(content);
      await createAttachmentStore().put(bytes, blob(bytes), 'task', 'T100', 'test', projectPath, {
        slug,
        type: 'note',
      });
    }
  });
  for (const q of ['#orchard', '@picker']) {
    const result: KnowledgeSearch = await (
      await GET(event('project=alpha&source=doc&q=' + encodeURIComponent(q)))
    ).json();
    expect(result.issues).toEqual([]);
    expect(result.hits.map((h) => h.id)).toEqual(['prose']);
  }
});

it('refuses a stale removal, another project, a different task or a shared note', async () => {
  const { projectPath } = projects[0];
  const store = createAttachmentStore();
  const bytes = Buffer.from('# Packing note');
  await withStudioProjectScope(projectPath, async () => {
    await store.put(bytes, blob(bytes), 'task', 'T100', 'test', projectPath, {
      slug: 'packing',
      type: 'note',
    });
  });
  const url = 'project=alpha&id=packing';
  const read = await GET(event(url));
  expect((await read.json()).taskOwner).toBe('T100');
  const options = { method: 'DELETE', headers: { 'if-match': read.headers.get('etag')! } };
  await expect(DELETE(event(url + '&owner=T100', { method: 'DELETE' }))).rejects.toMatchObject({
    status: 412,
  });
  await expect(DELETE(event(url.replace('alpha', 'beta'), options))).rejects.toMatchObject({
    status: 403,
  });
  await expect(DELETE(event(url + '&owner=T777', options))).rejects.toMatchObject({ status: 409 });
  await withStudioProjectScope(projectPath, async () => {
    const note = await store.findBySlug('packing', projectPath);
    await store.ref(note!.metadata.id, 'task', 'T777', 'test', projectPath);
  });
  const shared = await GET(event(url));
  expect((await shared.json()).taskOwner).toBeUndefined();
  await expect(DELETE(event(url + '&owner=T100', options))).rejects.toMatchObject({ status: 412 });
});

it('finds identical heads across projects and refuses a reassigned project path', async () => {
  const bytes = Buffer.from(
    '# Reference\n\n[[memory:O-9]] [[beta/manual]] [[project:orchard/crop.size@1]]',
  );
  for (const { projectPath } of projects) {
    await withStudioProjectScope(projectPath, () =>
      createAttachmentStore().put(bytes, blob(bytes), 'task', 'T100', 'test', projectPath, {
        slug: 'manual',
        type: 'note',
      }),
    );
  }
  const beta = projects[1].projectPath;
  await withStudioProjectScope(beta, () => syncDocsFts(beta));
  const doc: KnowledgeRecord = await (await GET(event('project=alpha&id=manual'))).json();
  expect(doc.links).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ source: 'memory', id: 'O-9' }),
      expect.objectContaining({ project: 'beta', id: 'manual' }),
      expect.objectContaining({
        source: 'akb',
        id: 'crop.size',
        citation: 'project:orchard/crop.size@1',
      }),
    ]),
  );
  const duplicates: KnowledgeSearch = await (await GET(event('sha256=' + doc.sha256))).json();
  expect(duplicates.hits.map((hit) => hit.project)).toEqual(['alpha', 'beta']);
  writeFileSync(
    join(projects[0].projectPath, '.cleo', 'project-info.json'),
    JSON.stringify({ projectId: 'another' }),
  );
  await expect(GET(event('project=alpha&id=manual'))).rejects.toMatchObject({ status: 409 });
});

it('resumes only committed changes for one registered project without reading back bodies', async () => {
  const path = projects[0].projectPath;
  const slug = 'garden-notes';
  const poll = async (cursor = '') => {
    const response = await GET(
      event('project=alpha&changes=1' + (cursor ? '&cursor=' + cursor : '')),
    );
    expect(response.status).toBe(200);
    const data: DocChanges = await response.json();
    if (data.state !== 'baseline' && data.state !== 'delta') throw new Error(data.state);
    return data;
  };
  await withStudioProjectScope(path, async () => {
    const store = createAttachmentStore();
    const { native } = await bindTasksDomain(path);
    native.exec('BEGIN IMMEDIATE');
    try {
      expect((await GET(event('project=alpha&changes=1'))).status).toBe(503);
    } finally {
      native.exec('ROLLBACK');
    }
    const bytes = Buffer.from('# Garden\n\nprivate-body-sentinel');
    await store.put(bytes, blob(bytes), 'task', 'T100', 'test', path, { slug, type: 'note' });
    const registered = await poll();
    expect(registered.state).toBe('baseline');
    expect(refreshDocsList(registered)).toBe(true);
    const list: KnowledgeSearch = await (await GET(event('project=alpha&source=doc'))).json();
    expect(list.hits.some((hit) => hit.id === slug)).toBe(true);
    const { docUid } = await recordNewDocIdentity(path, { slug, bytes, authorAgentId: 'test' });
    const identified = await poll(registered.cursor);
    expect(identified.changes).toMatchObject([{ kind: 'updated', slug, docUid }]);
    const first = await poll();
    expect(first.state).toBe('baseline');
    const same = await poll(first.cursor);
    expect(same).toEqual({ ...first, state: 'delta' });
    expect(refreshDocsList(same)).toBe(false);

    native.exec('BEGIN IMMEDIATE');
    try {
      const busy = await GET(event('project=alpha&changes=1&cursor=' + first.cursor));
      expect(busy.status).toBe(503);
    } finally {
      native.exec('ROLLBACK');
    }
    expect((await poll(first.cursor)).changes).toEqual([]);
    const update = await updateDocBySlug(path, { slug, content: '# New\n\nprivate-body-sentinel' });
    if (!update.ok) throw new Error(update.error.message);
    const changed = await poll(first.cursor);
    expect(changed.changes).toMatchObject([
      { kind: 'updated', slug, docUid, sha256: update.result.sha256 },
    ]);
    expect(JSON.stringify(changed)).not.toContain('private-body-sentinel');
    await renameDocSlug(path, {
      oldSlug: slug,
      newSlug: 'pear-guide',
      reason: 'rename',
      authorAgentId: 'test',
    });
    const renamed = await poll(changed.cursor);
    expect(renamed.changes).toMatchObject([
      { kind: 'renamed', docUid, previousSlug: slug, slug: 'pear-guide' },
    ]);
    const resumed = await poll(first.cursor);
    expect(resumed.changes).toMatchObject([
      { kind: 'renamed', docUid, sha256: update.result.sha256 },
    ]);
    const current = await store.findBySlug('pear-guide', path);
    if (!current) throw new Error('renamed record missing');
    await store.deref(current.metadata.id, 'task', 'T100', path);
    expect((await poll(renamed.cursor)).changes).toEqual([
      { kind: 'removed', docUid, slug: 'pear-guide' },
    ]);
    const invalid = await GET(event('project=alpha&changes=1&cursor=garbled'));
    expect(invalid.status).toBe(410);
    expect(await invalid.json()).toEqual({ state: 'reset' });
    await expect(GET(event('changes=1'))).rejects.toMatchObject({ status: 400 });
    await withStudioProjectScope(projects[1].projectPath, () =>
      bindTasksDomain(projects[1].projectPath),
    );
    const foreign = await GET(event('project=beta&changes=1&cursor=' + first.cursor));
    expect(foreign.status).toBe(410);
    expect(await foreign.json()).toEqual({ state: 'reset' });
  });
});

it('retrieves memory in the project that supplied the search hit', async () => {
  for (const { projectPath, projectId } of projects) {
    await withStudioProjectScope(projectPath, () =>
      observeBrain(projectPath, {
        text: 'The ' + projectId + ' orchard grows quince. [[manual]]',
        title: projectId + ' quince',
        type: 'discovery',
      }),
    );
  }
  const beta = projects[1].projectPath;
  await withStudioProjectScope(beta, async () => {
    const { native } = await bindTasksDomain(beta);
    ensureFts5Tables(native);
    rebuildFts5Index(native);
  });
  const found: KnowledgeSearch = await (
    await GET(event('project=beta&source=memory&q=quince'))
  ).json();
  expect(found.issues).toEqual([]);
  expect(found.hits).toMatchObject([{ project: 'beta', source: 'memory' }]);
  const entry: KnowledgeRecord = await (
    await GET(event('project=beta&source=memory&id=' + found.hits[0].id))
  ).json();
  expect(entry.content).toContain('beta orchard');
  expect(entry.links).toContainEqual(expect.objectContaining({ project: 'beta', id: 'manual' }));
});

it('preserves standalone HTML fragments through an inline update', async () => {
  const { projectPath } = projects[0];
  const bytes = Buffer.from('<button>Open</button>');
  await withStudioProjectScope(projectPath, () =>
    createAttachmentStore().put(
      bytes,
      blob(bytes, 'text/html'),
      'task',
      'T100',
      'test',
      projectPath,
      { slug: 'controls', type: 'note' },
    ),
  );
  const url = 'project=alpha&id=controls';
  const read = await GET(event(url));
  expect(await read.json()).toMatchObject({ source: 'page', html: true });
  const edit = await POST(
    event(url, {
      method: 'POST',
      headers: { 'if-match': read.headers.get('etag')! },
      body: '<button>Next</button>',
    }),
  );
  expect(await edit.json()).toMatchObject({
    source: 'page',
    html: true,
    content: '<button>Next</button>',
  });
});

it('can reopen the current record returned for a superseded AKB citation', async () => {
  const path = join(root, 'kb.db');
  const space = 'project:east';
  const author: Actor = {
    id: 'owner',
    kind: 'human',
    roles: ['owner'],
    audience: 'restricted',
    spaces: [space],
  };
  const kb = await Akb.open(sqlite(path));
  try {
    await kb.submit(author, {
      reason: 'record a preview plan',
      ops: [
        {
          op: 'create',
          space,
          key: 'release.plan',
          kind: 'decision',
          title: 'Preview',
          audience: 'public',
          data: { decision: 'Prepare a preview.', rationale: 'Review pending.' },
        },
      ],
    });
    await kb.submit(author, {
      reason: 'replace the plan with the signing review',
      ops: [
        {
          op: 'supersede',
          space,
          key: 'release.review',
          kind: 'decision',
          title: 'Review',
          audience: 'public',
          data: { decision: 'Hold the preview.', rationale: 'Missing signature.' },
          replaces: [{ space, key: 'release.plan', base: 1 }],
        },
      ],
    });
    vi.stubEnv('CLEO_STUDIO_AKB', JSON.stringify({ alpha: { space, path, subject: 'reader' } }));
    const record = await readAkb(projects[0], 'release.plan', 'project:east/release.plan@1');
    if (!record?.citation) throw new Error('Missing successor citation');
    expect(record.id).toBe('release.review');
    expect(record.citation).toBe('project:east/release.review@1');
    const expanded = await readAkb(projects[0], record.id, record.citation);
    expect(expanded?.content).toContain('Hold the preview.');
    expect(await readAkb(projects[1], record.id, record.citation)).toBeNull();
  } finally {
    await kb.close();
  }
});

it('checks live, public AKB citations in one space without copying or changing its store', async () => {
  const path = join(root, 'kb.db');
  const kb = await Akb.open(sqlite(path));
  const space = 'project:orchard';
  const author: Actor = {
    id: 'author',
    kind: 'human',
    roles: ['owner'],
    audience: 'restricted',
    spaces: [space, 'main'],
  };
  try {
    await kb.submit(author, {
      reason: 'fixtures',
      ops: [
        {
          op: 'create',
          space,
          kind: 'fact',
          key: 'crop.size',
          title: 'Orchard harvest',
          audience: 'public',
          data: { value: 41 },
        },
        {
          op: 'create',
          space,
          kind: 'fact',
          key: 'pay.rate',
          title: 'Private wages',
          audience: 'restricted',
          data: { value: 99 },
        },
        {
          op: 'create',
          space: 'main',
          kind: 'fact',
          key: 'other.main',
          title: 'Outside tenant',
          audience: 'public',
          data: { value: 12 },
        },
      ],
    });
    expect(await searchAkb(projects[0], 'harvest', 10)).toBeNull();
    vi.stubEnv('CLEO_STUDIO_AKB', JSON.stringify({ alpha: { space, path, subject: 'reader' } }));
    const hits = await searchAkb(projects[0], 'harvest', 10);
    expect(hits?.[0]?.citation).toBe('project:orchard/crop.size@1');
    expect(await searchAkb(projects[0], 'wages', 10)).toEqual([]);
    expect(await searchAkb(projects[0], 'outside', 10)).toEqual([]);
    const current = await kb.get(author, 'crop.size', { spaces: [space] });
    if (!current) throw new Error('Missing public fixture');
    await kb.submit(author, {
      reason: 'new harvest',
      ops: [
        {
          op: 'update',
          space,
          key: 'crop.size',
          base: current.rev,
          read: current.valid,
          set: { data: { value: 50 } },
        },
      ],
    });
    const checkpoint = await kb.checkpoint();
    const entry = await readAkb(projects[0], 'crop.size', 'project:orchard/crop.size@1');
    expect(entry?.citations).toContain('project:orchard/crop.size@2');
    expect(entry?.content).toContain('50');
    expect(await readAkb(projects[0], 'crop.size', 'project:other/crop.size@1')).toBeNull();
    expect(await kb.checkpoint()).toEqual(checkpoint);
    await kb.submit(author, {
      reason: 'withdraw the public fact',
      ops: [{ op: 'retire', space, key: 'crop.size', base: 2 }],
    });
    expect(await searchAkb(projects[0], 'harvest', 10)).toEqual([]);
    expect(await readAkb(projects[0], 'crop.size', 'project:orchard/crop.size@2')).toBeNull();
  } finally {
    await kb.close();
  }
});

function publish(project: (typeof projects)[number], rev: number) {
  const { projectPath: cwd, projectId } = project;
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        cwd,
        '--git-dir=.git',
        '--work-tree=.',
        '-c',
        'user.name=Orchard',
        '-c',
        'user.email=orchard@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim();
  if (rev === 2) git('init', '-q');
  const path = 'handbook.md';
  const body = projectId + ' orchard harvest ' + rev + '\n[[guide]]\n';
  writeFileSync(join(cwd, path), body);
  git('add', path);
  git('commit', '-qm', 'Approved handbook');
  const commit = git('rev-parse', 'HEAD');
  const space = 'project:orchard';
  const files: GitDocs['files'] = [
    {
      key: 'manual',
      path,
      documentId: 'stable-manual',
      rev,
      sha256: createHash('sha256').update(body).digest('hex'),
    },
  ];
  const file = buildGitDocs({ root: cwd, projectId, audience: 'public', space, files }, commit);
  const manifest = join(root, projectId + '.manifest');
  const artifact = join(root, projectId + '.artifact');
  const pin = join(root, projectId + '.pin');
  writeFileSync(manifest, JSON.stringify(files));
  writeFileSync(artifact, file.content);
  writeFileSync(pin, file.digest);
  return { space, subject: 'reader', git: { manifest, artifact, pin } };
}

it('opens only the reviewed Git projection, rejects changed pins and keeps equal keys in their own projects', async () => {
  for (const { projectPath } of projects) {
    await withStudioProjectScope(projectPath, () =>
      observeBrain(projectPath, {
        title: 'Orchard',
        text: 'Synthetic fruit harvest',
        type: 'discovery',
      }),
    );
  }
  const alpha = publish(projects[0], 2);
  const beta = publish(projects[1], 2);
  vi.stubEnv('CLEO_STUDIO_AKB', JSON.stringify({ alpha, beta }));
  writeFileSync(join(projects[0].projectPath, 'handbook.md'), 'unreviewed draft');
  const search = async (): Promise<KnowledgeSearch> =>
    (await GET(event('source=akb&q=harvest'))).json();
  const found = await search();
  expect(found.issues).toEqual([]);
  expect(found.hits.map((h) => h.project)).toEqual(['alpha', 'beta']);
  const [first, second] = found.hits;
  expect(first.artifactDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(first.artifactDigest).not.toBe(second.artifactDigest);
  const lookup = 'project=alpha&source=akb&id=manual&citation=project:orchard/manual@';
  const pinned = '&artifactDigest=' + first.artifactDigest;
  expect(await (await GET(event(lookup + '1' + pinned))).json()).toMatchObject({
    content: 'alpha orchard harvest 2\n[[guide]]\n',
    links: [{ project: 'alpha', source: 'doc', id: 'guide' }],
    citationStatus: 'changed',
    requestedCitation: 'project:orchard/manual@1',
    citation: 'project:orchard/manual@2',
    provenance: { documentId: 'stable-manual', path: 'handbook.md', algorithm: 'sha256' },
  });
  for (const query of [
    lookup + '3',
    lookup + '02',
    lookup.replace('id=manual', 'id=other') + '2',
    lookup.replace('orchard', 'other') + '2',
    lookup + '2&artifactDigest=' + second.artifactDigest,
  ]) {
    await expect(GET(event(query))).rejects.toMatchObject({ status: 404 });
  }
  publish(projects[0], 3);
  await expect(GET(event(lookup + '2' + pinned))).rejects.toMatchObject({ status: 404 });
  expect(await (await GET(event(lookup + '3'))).json()).toMatchObject({
    content: 'alpha orchard harvest 3\n[[guide]]\n',
    citationStatus: 'current',
  });
  rmSync(alpha.git.pin);
  await expect(GET(event(lookup + '3'))).rejects.toMatchObject({ status: 409 });
  const partial = await search();
  expect(partial.issues).toEqual(['alpha · AKB unavailable']);
  expect(partial.hits.map((h) => h.project)).toEqual(['beta']);
  vi.stubEnv('CLEO_STUDIO_AKB', JSON.stringify({ alpha: beta }));
  await expect(GET(event(lookup + '2'))).rejects.toMatchObject({ status: 409 });
}, 30000);

it('keeps script consent separate from Markdown and never evaluates query examples', () => {
  const example = '```mdx\n<CleoQuery q="private" />\n```\n';
  const widget = '```cleo-html\n<button>Run</button>\n```';
  const preview = renderPage('<script>bad()</script>\n\n' + example + widget, false, false);
  expect(preview.srcdoc).not.toContain('<script>bad()');
  expect(preview.query).toBe('');
  expect(preview.srcdoc).toContain('<button>Run</button>');
  expect(preview.srcdoc).toContain("script-src 'none'");
  const active = renderPage('<CleoQuery q="orchard" />\n\n' + widget, false, true);
  expect(active.query).toBe('orchard');
  expect(active.srcdoc).toContain("script-src 'unsafe-inline'");
  expect(renderPage('<button>Run</button>', true, false).interactive).toBe(true);
});

it('renders only declared relative assets and keeps script consent separate from the stored Page', () => {
  const css = 'data:text/css;base64,Ym9keXtjb2xvcjpyZWR9';
  const asset = 'data:application/json;base64,WzEyXQ==';
  const html =
    '<link rel="stylesheet" href="./style.css"><button>Read</button><script>fetch("./data/rows.json")</script>';
  const source =
    '<!--cleo-assets-v1 ' +
    JSON.stringify({ 'style.css': css, 'data/rows.json': asset }) +
    '-->' +
    html;
  const preview = renderPage(source, true, false);
  expect(preview.srcdoc).toContain(css);
  expect(preview.srcdoc).toContain("script-src 'none'");
  expect(preview.srcdoc).not.toContain('window.fetch =');
  const active = renderPage(source, true, true);
  expect(active.srcdoc).toContain("connect-src 'none'");
  expect(active.srcdoc).toContain("form-action 'none'");
  expect(active.srcdoc).toContain('window.fetch =');
  expect(active.srcdoc).toContain(asset);
  expect(active.query).toBe('');
  for (const unsafe of [
    source.replace('data/rows', '../rows'),
    source.replace(css, 'https://outside.invalid/asset'),
    source.replace(asset, '</script><script>bad()'),
  ]) {
    const frame = renderPage(unsafe, true, true);
    expect(frame.srcdoc).toContain('Invalid Cleo Page assets');
    expect(frame.srcdoc).not.toContain('<button>');
  }
});
