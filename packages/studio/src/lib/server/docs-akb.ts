import { isAbsolute } from 'node:path';
import type { get } from '@cleocode/akb-core/read';
import type { KnowledgeRecord, KnowledgeRef } from '@cleocode/contracts/docs-library.js';

// Only the local Studio operator may bind a portable project id to a space.
// Never derive authority, a database path or an audience from a document.
function binding(project: string) {
  const bindings: Record<string, { path: string; space: string; subject: string }> = JSON.parse(
    process.env.CLEO_STUDIO_AKB ?? '{}',
  );
  if (!Object.hasOwn(bindings, project)) return null;
  const { path, space, subject } = bindings[project];
  if (
    typeof path !== 'string' ||
    !isAbsolute(path) ||
    typeof space !== 'string' ||
    !/^project:[a-z0-9][a-z0-9._-]*$/.test(space) ||
    typeof subject !== 'string' ||
    !subject.trim()
  ) {
    throw new Error('Invalid AKB binding');
  }
  const actor: Parameters<typeof get>[1] = {
    id: subject,
    kind: 'human',
    audience: 'public',
    spaces: [space],
  };
  return { path, actor, space };
}

/** Search public records in the exact server-authorized AKB project space. */
export async function searchAkb(
  project: string,
  query: string,
  limit: number,
): Promise<KnowledgeRef[] | null> {
  const bound = binding(project);
  if (!bound) return null;
  if (!query) return [];
  const { search } = await import('@cleocode/akb-core/read');
  const hits = await search(bound.path, bound.actor, query, undefined, { limit });
  return hits
    .filter((hit) => hit.space === bound.space && hit.citation.startsWith(bound.space + '/'))
    .map(({ key, title, snippet, citation, marks, stale, trust }) => ({
      project,
      source: 'akb',
      id: key,
      title,
      detail: snippet,
      citation,
      marks,
      stale,
      trust,
    }));
}

/** Resolve a citation against the current entry, retaining changes and evidence. */
export async function readAkb(
  project: string,
  key: string,
  citation: string,
): Promise<KnowledgeRecord | null> {
  const bound = binding(project);
  if (
    !bound ||
    !citation.startsWith(bound.space + '/' + key + '@') ||
    !/^[1-9]\d*$/.test(citation.slice(bound.space.length + key.length + 2)) ||
    !/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(key)
  )
    return null;
  const { get, read } = await import('@cleocode/akb-core/read');
  const entry = await get(bound.path, bound.actor, key);
  if (entry?.space !== bound.space) return null;
  const checked = await read(bound.path, bound.actor, citation);
  return {
    project,
    source: 'akb',
    id: key,
    title: entry.title,
    citation: entry.citation,
    citations: entry.citations,
    content: JSON.stringify(entry, null, 2),
    fields: { 'Citation check': checked },
    trust: entry.trust,
    stale: entry.stale,
    marks: entry.marks,
    links: entry.citations
      .filter((c) => c !== entry.citation && c.startsWith(bound.space + '/'))
      .map((c) => ({
        project,
        source: 'akb',
        id: c.slice(bound.space.length + 1, c.lastIndexOf('@')),
        title: c,
        citation: c,
      })),
  };
}
