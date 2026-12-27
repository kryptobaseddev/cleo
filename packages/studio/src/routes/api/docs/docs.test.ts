import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Actor, Akb, sqlite } from '@cleocode/akb-core';
import type { BlobAttachment } from '@cleocode/contracts';
import type { KnowledgeRecord, KnowledgeSearch } from '@cleocode/contracts/docs-library.js';
import { observeBrain } from '@cleocode/core/memory/retrieval/observe';
import { createAttachmentStore } from '@cleocode/core/store/attachment-store';
import { closeDb } from '@cleocode/core/store/sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getTasksDbPath, withStudioProjectScope } from '$lib/server/cleo-home.js';
import { readAkb, searchAkb } from '$lib/server/docs-akb.js';
import * as registry from '$lib/server/project-context.js';
import { renderPage } from '../../docs/render.js';
import { GET, POST } from './+server.js';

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
    expect(await searchAkb('alpha', 'harvest', 10)).toBeNull();
    vi.stubEnv('CLEO_STUDIO_AKB', JSON.stringify({ alpha: { space, path, subject: 'reader' } }));
    const hits = await searchAkb('alpha', 'harvest', 10);
    expect(hits?.[0]?.citation).toBe('project:orchard/crop.size@1');
    expect(await searchAkb('alpha', 'wages', 10)).toEqual([]);
    expect(await searchAkb('alpha', 'outside', 10)).toEqual([]);
    await kb.submit(author, {
      reason: 'new harvest',
      ops: [{ op: 'update', space, key: 'crop.size', base: 1, set: { data: { value: 50 } } }],
    });
    const checkpoint = await kb.checkpoint();
    const entry = await readAkb('alpha', 'crop.size', 'project:orchard/crop.size@1');
    expect(entry?.citations).toContain('project:orchard/crop.size@2');
    expect(entry?.content).toContain('50');
    expect(await readAkb('alpha', 'crop.size', 'project:other/crop.size@1')).toBeNull();
    expect(await kb.checkpoint()).toEqual(checkpoint);
  } finally {
    await kb.close();
  }
});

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
