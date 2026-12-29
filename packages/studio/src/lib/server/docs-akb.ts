import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { GitDocs, openGitDocs } from '@cleocode/akb-core/git';
import type { get } from '@cleocode/akb-core/read';
import type { KnowledgeRecord, KnowledgeRef } from '@cleocode/contracts/docs-library.js';
import type { ProjectContext } from './project-context.js';

type Selection = Pick<ProjectContext, 'projectId' | 'projectPath'>;
interface GitFiles {
  manifest: string;
  artifact: string;
  pin: string;
}
interface OperatorBinding {
  space: string;
  subject: string;
  path?: string;
  git?: GitFiles;
}

// Each reader verifies the current pin and Git HEAD on every operation.
const readers = new Map<string, { identity: string; reader: ReturnType<typeof openGitDocs> }>();

function currentPin(path: string) {
  try {
    const value = readFileSync(path, 'utf8').trim();
    return /^[a-f0-9]{64}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

// Only the local Studio operator may bind a portable project id to a space.
// Never derive authority, a database path or an audience from a document.
async function binding({ projectId, projectPath }: Selection) {
  const bindings: Record<string, OperatorBinding> = JSON.parse(process.env.CLEO_STUDIO_AKB ?? '{}');
  if (!Object.hasOwn(bindings, projectId)) return null;
  const { path, git, space, subject } = bindings[projectId];
  if (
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
  if (git !== undefined) {
    if (
      path !== undefined ||
      ![git.pin, git.manifest, git.artifact].every((p) => typeof p === 'string' && isAbsolute(p))
    ) {
      throw new Error('Invalid Git binding');
    }
    const digest = currentPin(git.pin);
    const identity = JSON.stringify([projectPath, space, subject, git, digest]);
    const saved = readers.get(projectId);
    if (digest && saved?.identity === identity) return { reader: saved.reader, digest, space };
    readers.delete(projectId);
    if (!digest) throw new Error('Git approval unavailable');
    const { openGitDocs } = await import('@cleocode/akb-core/git');
    const files: GitDocs['files'] = JSON.parse(readFileSync(git.manifest, 'utf8'));
    const reader = openGitDocs(
      { root: projectPath, projectId, space, audience: 'public', files },
      { ...actor, projectId },
      readFileSync(git.artifact),
      digest,
      () => currentPin(git.pin),
    );
    // Keep the number of in-memory public snapshots bounded across project switches.
    const oldest = readers.keys().next().value;
    if (readers.size >= 8 && oldest) readers.delete(oldest);
    readers.set(projectId, { identity, reader });
    return { reader, digest, space };
  }
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Invalid SQLite binding');
  return { reader: null, path, actor, space };
}

/** Search public records in the exact server-authorized AKB project space. */
export async function searchAkb(
  selection: Selection,
  query: string,
  limit: number,
): Promise<KnowledgeRef[] | null> {
  const project = selection.projectId;
  const bound = await binding(selection);
  if (!bound) return null;
  if (!query) return [];
  const hits = bound.reader
    ? bound.reader.search(query, limit)
    : await (await import('@cleocode/akb-core/read')).search(
        bound.path,
        bound.actor,
        query,
        undefined,
        { limit },
      );
  return hits
    .filter((hit) => hit.space === bound.space && hit.citation.startsWith(bound.space + '/'))
    .map(({ key, title, snippet, citation, marks, stale, trust }) => ({
      project,
      source: 'akb',
      id: key,
      title,
      detail: snippet,
      citation,
      artifactDigest: bound.digest,
      marks,
      stale,
      trust,
    }));
}

/** Resolve a citation against the current entry, retaining changes and evidence. */
export async function readAkb(
  selection: Selection,
  key: string,
  citation: string,
  expectedDigest?: string,
): Promise<KnowledgeRecord | null> {
  const project = selection.projectId;
  const bound = await binding(selection);
  if (
    !bound ||
    (expectedDigest !== undefined && expectedDigest !== bound.digest) ||
    !citation.startsWith(bound.space + '/' + key + '@') ||
    !/^[1-9]\d*$/.test(citation.slice(bound.space.length + key.length + 2)) ||
    !/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(key)
  )
    return null;
  if (bound.reader) {
    const hit = bound.reader.read(citation);
    if (!hit || hit.key !== key || hit.projectId !== project || hit.space !== bound.space)
      return null;
    const { documentId, path, commit, digest } = hit.provenance;
    return {
      project,
      source: 'akb',
      id: key,
      title: hit.title,
      content: hit.text,
      citation: hit.citation,
      citations: hit.citations,
      requestedCitation: hit.requestedCitation,
      citationStatus: hit.status,
      artifactDigest: bound.digest,
      provenance: hit.provenance,
      trust: hit.trust,
      stale: hit.stale,
      marks: hit.marks,
      fields: {
        'Citation check':
          hit.status === 'changed' ? 'Changed since ' + hit.requestedCitation : 'Current',
        'Document ID': documentId,
        'Git source': path,
        Commit: commit,
        'Source SHA-256': digest,
      },
      links: [],
    };
  }
  const { get, read } = await import('@cleocode/akb-core/read');
  const entry = await get(bound.path, bound.actor, key);
  if (entry?.space !== bound.space) return null;
  const checked = await read(bound.path, bound.actor, citation);
  return {
    project,
    source: 'akb',
    // A superseded key resolves to its successor. Expand must pair that key with its citation.
    id: entry.key,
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
