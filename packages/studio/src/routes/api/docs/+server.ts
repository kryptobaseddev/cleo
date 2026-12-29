import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type {
  KnowledgeRecord,
  KnowledgeRef,
  KnowledgeSearch,
} from '@cleocode/contracts/docs-library.js';
import { extractWikilinkTargets } from '@cleocode/core/docs/derive-links';
import { docNameViolation } from '@cleocode/core/docs/doc-name-rule';
import { browseDocs, readDocChanges, textAttachmentMime } from '@cleocode/core/docs/docs-fts';
import { updateDocBySlug } from '@cleocode/core/docs/docs-update';
import { namedTextDoc } from '@cleocode/core/docs/lineage';
import { getDocsWikilinks } from '@cleocode/core/docs/wikilinks';
import { searchBrainSnapshot } from '@cleocode/core/memory/brain-search';
import { fetchBrainEntries } from '@cleocode/core/memory/retrieval/fetch';
import { searchBrainCompact } from '@cleocode/core/memory/retrieval/search';
import { requireNexusProjectId } from '@cleocode/core/nexus/identity';
import { createAttachmentStore } from '@cleocode/core/store/attachment-store';
import { loadNodeSqliteDrizzle } from '@cleocode/core/store/drizzle-node-sqlite';
import { lineageAtHead } from '@cleocode/core/store/migration-runner';
import { resolveCorePackageMigrationsFolder } from '@cleocode/core/store/resolve-migrations-folder';
import { tasksSchemaAtHead } from '@cleocode/core/store/sqlite';
import { error, json } from '@sveltejs/kit';
import { withStudioProjectScope } from '$lib/server/cleo-home.js';
import { withStudioReadSnapshot } from '$lib/server/db/connections.js';
import { readAkb, searchAkb } from '$lib/server/docs-akb.js';
import { listRegisteredProjects } from '$lib/server/project-context.js';
import { runCleoCli } from '$lib/server/spawn-cli.js';
import { linked } from '../../docs/links.js';
import type { RequestHandler } from './$types';

type Project = ReturnType<typeof listRegisteredProjects>[number];
type DocsEvent = Pick<
  Parameters<RequestHandler>[0],
  'url' | 'request' | 'locals' | 'getClientAddress'
>;
const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };
const batch = 25;

function entityTag(record: KnowledgeRecord) {
  return '"' + createHash('sha256').update(JSON.stringify(record)).digest('hex') + '"';
}

function local(url: URL, request: Request, address: string) {
  if (
    !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    (request.headers.has('host') && request.headers.get('host') !== url.host) ||
    request.headers.get('sec-fetch-site') === 'cross-site' ||
    (request.headers.has('origin') && request.headers.get('origin') !== url.origin)
  )
    error(403, 'Local Studio only');
}

function scoped<T>(p: Project, read: () => T): T {
  return withStudioProjectScope(p.projectPath, () => {
    if (
      !p.tasksDbPath ||
      !existsSync(p.tasksDbPath) ||
      requireNexusProjectId(p.projectPath) !== p.projectId
    )
      error(409, 'Unavailable or mismatched project');
    return read();
  });
}

function activeProject(p: Project, locals: DocsEvent['locals']) {
  return (
    p.projectId === locals.projectCtx.projectId && p.projectPath === locals.projectCtx.projectPath
  );
}

function readStore<T>(
  p: Project,
  locals: DocsEvent['locals'],
  read: (snapshot?: DatabaseSync) => Promise<T>,
) {
  if (activeProject(p, locals)) return read();
  if (!p.tasksDbPath) error(409, 'Project store unavailable');
  const result = withStudioReadSnapshot(p.tasksDbPath, (db) => {
    db.exec('BEGIN');
    if (
      !lineageAtHead(db, resolveCorePackageMigrationsFolder('drizzle-cleo-project')) ||
      !tasksSchemaAtHead(db)
    )
      error(409, 'Project store needs an upgrade');
    return read(db);
  });
  if (!result) error(409, 'Project store unavailable');
  return result;
}

async function openRecord(
  p: Project,
  source: string,
  id: string,
  citation: string,
  artifactDigest?: string,
  snapshot?: DatabaseSync,
): Promise<KnowledgeRecord | null> {
  const { projectId: project, projectPath: root } = p;
  if (source === 'akb') {
    try {
      const entry = await readAkb(p, id, citation, artifactDigest);
      if (entry?.provenance) {
        entry.links = extractWikilinkTargets(entry.content).map((target) =>
          linked(project, target),
        );
      }
      return entry;
    } catch {
      error(409, 'AKB source unavailable or changed. Refresh the search.');
    }
  }
  const db = snapshot && loadNodeSqliteDrizzle()({ client: snapshot });
  if (source === 'memory') {
    const result = await fetchBrainEntries(root, { ids: [id] }, db);
    const entry = result.results[0];
    if (!entry?.data || typeof entry.data !== 'object') return null;
    const content = JSON.stringify(entry.data, null, 2);
    const fields: Record<string, string> = {};
    for (const [key, value] of Object.entries(entry.data)) {
      if (
        typeof value === 'string' &&
        value &&
        [
          'title',
          'narrative',
          'decision',
          'rationale',
          'context',
          'pattern',
          'learning',
          'summary',
          'content',
          'description',
          'action',
          'outcome',
        ].includes(key)
      )
        fields[key] = value;
    }
    return {
      project,
      source,
      id,
      title: entry.type + ' · ' + id,
      fields,
      content,
      links: extractWikilinkTargets(content).map((t) => linked(project, t)),
    };
  }
  const doc = await namedTextDoc(root, id, db);
  if (!doc) return null;
  const { ref, bytes } = doc;
  if (bytes.length > 1024 * 1024 || bytes.includes(0))
    error(413, 'Use cleo docs fetch for large or binary content');
  const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const html =
    textAttachmentMime(ref.row.attachmentJson)?.split(';')[0] === 'text/html' ||
    /^\s*(?:<!doctype html|<html\b)/i.test(content);
  const edges = await getDocsWikilinks(ref.slug, { projectRoot: root, snapshot: db });
  const links = new Map<string, KnowledgeRef>();
  for (const target of extractWikilinkTargets(content))
    links.set(target, { ...linked(project, target), detail: 'Links to' });
  for (const edge of edges) {
    if (edge.toIsTask) continue;
    const incoming = edge.toSlug === ref.slug;
    const target = incoming ? edge.fromSlug : edge.toSlug;
    links.set((incoming ? 'from:' : '') + target, {
      ...linked(project, target),
      detail: incoming ? 'Linked from' : edge.relation,
    });
  }
  let taskOwner: string | undefined;
  if (
    !snapshot &&
    (ref.meta.docType ?? ref.ownRow.type) === 'note' &&
    ref.ownRow.slug === ref.slug
  ) {
    const owners = await createAttachmentStore().listRefs(ref.ownRow.id, root);
    if (owners.length === 1 && owners[0].ownerType === 'task' && /^T\d+$/.test(owners[0].ownerId))
      taskOwner = owners[0].ownerId;
  }
  return {
    project,
    taskOwner,
    html,
    source: ref.slug.endsWith('-page') || html ? 'page' : 'doc',
    id: ref.slug,
    title: ref.meta.summary || ref.slug,
    content,
    sha256: ref.sha256,
    version: ref.headVersionUid,
    detail: ref.meta.lifecycleStatus ?? ref.ownRow.lifecycleStatus,
    links: [...links.values()],
  };
}

async function searchProject(
  p: Project,
  params: URLSearchParams,
  result: KnowledgeSearch,
  locals: DocsEvent['locals'],
) {
  const { projectId: project, projectPath: root } = p;
  const source = params.get('source') || '';
  const query = params.get('q')?.trim() || '';
  const offset = Number(params.get('offset') || 0);
  const sha256 = params.get('sha256') || undefined;
  async function searchStore(snapshot?: DatabaseSync) {
    if (!source || source === 'doc' || source === 'page') {
      try {
        const docs = await browseDocs(
          root,
          query,
          {
            offset,
            limit: batch + 1,
            page: source ? source === 'page' : undefined,
            sha256,
          },
          snapshot,
        );
        result.more ||= docs.length > batch;
        const symbol = /^[@#][\p{L}\p{N}_][\p{L}\p{N}_/-]{0,95}$/u.test(query);
        const db = symbol && snapshot ? loadNodeSqliteDrizzle()({ client: snapshot }) : undefined;
        for (const doc of docs.slice(0, batch)) {
          if (symbol) {
            const { hasSymbol } = await import('../../docs/render.js');
            const candidate = await namedTextDoc(root, doc.slug, db);
            if (!candidate || !hasSymbol(candidate.bytes.toString('utf8'), query)) continue;
          }
          result.hits.push({
            project,
            source: doc.page ? 'page' : 'doc',
            id: doc.slug,
            title: doc.summary || doc.slug,
            sha256: doc.sha256,
            detail: doc.kind ?? 'Document',
          });
        }
      } catch {
        result.issues.push(p.name + ' · Docs index unavailable');
      }
    }
    if (sha256) return;
    if (query && (!source || source === 'memory')) {
      try {
        const found = snapshot
          ? searchBrainSnapshot(snapshot, query, offset + batch + 1)
          : (
              await searchBrainCompact(
                root,
                { query, limit: offset + batch + 1, mode: 'lexical' },
                'defer',
              )
            ).results;
        result.more ||= found.length > offset + batch;
        for (const hit of found.slice(offset, offset + batch)) {
          result.hits.push({
            project,
            source: 'memory',
            id: hit.id,
            title: hit.title.slice(0, 80),
            detail: hit.type,
          });
        }
      } catch {
        result.issues.push(p.name + ' · Memory unavailable');
      }
    }
  }
  if (source !== 'akb') {
    try {
      await readStore(p, locals, searchStore);
    } catch {
      result.issues.push(p.name + ' · Project store unavailable or needs an upgrade');
    }
  }
  if (!sha256 && (!source || source === 'akb')) {
    try {
      const hits = await searchAkb(p, query, offset + batch + 1);
      if (!hits) result.unconfigured.push(project);
      else {
        result.more ||= hits.length > offset + batch;
        result.hits.push(...hits.slice(offset, offset + batch));
      }
    } catch {
      result.issues.push(p.name + ' · AKB unavailable');
    }
  }
}

/** List and search registered projects, or dereference one project-qualified result. */
export const GET = async ({ url, request, locals, getClientAddress }: DocsEvent) => {
  local(url, request, getClientAddress());
  const params = url.searchParams;
  const project = params.get('project');
  const source = params.get('source') || '';
  const id = params.get('id');
  if (
    !['', 'doc', 'page', 'memory', 'akb'].includes(source) ||
    (params.get('q')?.length ?? 0) > 256 ||
    (params.has('sha256') && !/^[a-f0-9]{64}$/.test(params.get('sha256') ?? '')) ||
    (params.has('artifactDigest') && !/^[a-f0-9]{64}$/.test(params.get('artifactDigest') ?? '')) ||
    !/^\d{1,6}$/.test(params.get('offset') || '0') ||
    (id && (!project || id.length > 256))
  )
    error(400, 'Invalid lookup');
  const projects = listRegisteredProjects().filter((p) => !project || project === p.projectId);
  if (project && !projects.length) error(404, 'Unknown project');
  if (params.has('changes') || params.has('cursor')) {
    if (
      !project ||
      params.get('changes') !== '1' ||
      [...params.keys()].some((key) => !['changes', 'cursor', 'project'].includes(key))
    ) {
      error(400, 'Use a registered project with changes=1 and an optional cursor.');
    }
    const p = projects[0];
    const cursor = params.get('cursor') ?? undefined;
    const result = await scoped(p, () =>
      readStore(p, locals, (snapshot) =>
        readDocChanges(p.projectPath, p.projectId, cursor, snapshot),
      ),
    );
    return json(result, {
      headers,
      status: result.state === 'reset' ? 410 : result.state === 'busy' ? 503 : 200,
    });
  }
  if (id) {
    const p = projects[0];
    const lookup = (snapshot?: DatabaseSync) =>
      openRecord(
        p,
        source,
        id,
        params.get('citation') ?? '',
        params.get('artifactDigest') ?? undefined,
        snapshot,
      );
    const record = await scoped(p, () =>
      source === 'akb' ? lookup() : readStore(p, locals, lookup),
    );
    if (!record) error(404, 'Record not available');
    const etag = entityTag(record);
    if (request.headers.get('if-none-match') === etag)
      return new Response(null, { status: 304, headers });
    return json(record, { headers: { ...headers, etag } });
  }
  const result: KnowledgeSearch = { hits: [], issues: [], unconfigured: [], more: false };
  for (const p of projects) {
    if (request.signal.aborted) break;
    try {
      await scoped(p, () => searchProject(p, params, result, locals));
    } catch {
      result.issues.push(p.name + ' · Project unavailable');
    }
  }
  return json(result, { headers });
};

const saving = new Set<string>();

/** Remove only the displayed task binding. The CLI owns history, graph and retention rules. */
export const DELETE = async ({ url, request, locals, getClientAddress }: DocsEvent) => {
  local(url, request, getClientAddress());
  const slug = url.searchParams.get('id') ?? '';
  const p = listRegisteredProjects().find(
    (row) => row.projectId === url.searchParams.get('project'),
  );
  if (!p || !activeProject(p, locals)) error(403, 'Select this project before removing a note');
  if (!/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(slug)) error(400, 'Invalid document slug');
  if (saving.has(p.projectId)) error(409, 'A change is already in progress');
  saving.add(p.projectId);
  try {
    return await scoped(p, async () => {
      const root = p.projectPath;
      const binding = await namedTextDoc(root, slug);
      const current = await openRecord(p, 'doc', slug, '');
      if (
        !binding ||
        !current ||
        current.id !== slug ||
        request.headers.get('if-match') !== entityTag(current) ||
        current.sha256 !== binding.ref.sha256 ||
        current.version !== binding.ref.headVersionUid
      )
        error(412, 'Note changed. Reopen it before removing it.');
      if (
        current.source !== 'doc' ||
        !current.taskOwner ||
        current.taskOwner !== url.searchParams.get('owner')
      )
        error(409, 'Only a note with one task owner can be removed here.');
      const result = await runCleoCli(
        ['docs', 'remove', binding.ref.ownRow.id, '--from', current.taskOwner],
        { cwd: root },
      );
      if (!result.ok || !result.envelope?.success)
        error(
          409,
          result.envelope?.error?.message ??
            'Removal could not be confirmed. Refresh before retrying.',
        );
      return new Response(null, { status: 204, headers });
    });
  } finally {
    saving.delete(p.projectId);
  }
};

/** Only the selected project can be edited. The hook also requires a same-origin mutation. */
export const POST = async ({ url, request, locals, getClientAddress }: DocsEvent) => {
  local(url, request, getClientAddress());
  const project = url.searchParams.get('project');
  const slug = url.searchParams.get('id') ?? '';
  const owner = url.searchParams.get('owner');
  const p = listRegisteredProjects().find((row) => row.projectId === project);
  if (!p || !activeProject(p, locals)) error(403, 'Select this project in Studio before saving');
  if (
    !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(slug) ||
    (owner !== null && (!/^T\d+$/.test(owner) || docNameViolation(slug)))
  )
    error(400, 'Use a task ID and a lowercase kebab-case slug');
  if (Number(request.headers.get('content-length')) > 1024 * 1024)
    error(413, 'Document exceeds 1 MiB');
  const content = await request.text();
  if (!content.trim() || content.includes('\0') || Buffer.byteLength(content) > 1024 * 1024)
    error(400, 'Enter a text document up to 1 MiB');
  if (saving.has(p.projectId)) error(409, 'Save in progress. Check the current version.');
  saving.add(p.projectId);
  try {
    return await scoped(p, async () => {
      const root = p.projectPath;
      if (owner) {
        if (request.headers.get('if-none-match') !== '*')
          error(428, 'Creation requires If-None-Match');
        const added = await runCleoCli(
          ['docs', 'add', owner, '--slug', slug, '--type', 'note', '--content', '-'],
          // docs add removes one shell line ending. Keep the author's final newline.
          { cwd: root, stdin: content + '\r\n' },
        );
        if (!added.ok || !added.envelope?.success)
          error(
            409,
            added.envelope?.error?.message ??
              'Could not confirm creation. Check Docs before retrying.',
          );
      } else {
        const current = await openRecord(p, 'doc', slug, '');
        if (
          !current?.sha256 ||
          current.id !== slug ||
          request.headers.get('if-match') !== entityTag(current)
        )
          error(412, 'Document changed. Your draft is preserved.');
        const update = await updateDocBySlug(root, {
          slug,
          content,
          baseVersionUid: current.version ?? undefined,
          ifMatch: current.sha256,
        });
        if (!update.ok)
          error(update.error.code === 'E_DOC_CHANGED' ? 412 : 409, update.error.message);
        if (update.result.sectionConflicts?.length)
          error(409, 'Section conflict. Review the current document.');
      }
      const saved = await openRecord(p, 'doc', slug, '');
      if (!saved || saved.id !== slug || saved.content !== content)
        error(409, 'Stored text differs. Compare with the current document before retrying.');
      return json(saved, { headers: { ...headers, etag: entityTag(saved) } });
    });
  } finally {
    saving.delete(p.projectId);
  }
};
