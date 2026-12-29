import type { KnowledgeRef } from '@cleocode/contracts/docs-library.js';

/** Resolve a wikilink relative to the document, never the current project selector. */
export function linked(project: string, target: string): KnowledgeRef {
  const akb = /^project:[^/]+\/([^@]+)@\d+$/.exec(target);
  if (akb) return { project, source: 'akb', id: akb[1], title: target, citation: target };
  if (target.startsWith('memory:'))
    return { project, source: 'memory', id: target.slice(7), title: target };
  const slash = target.indexOf('/');
  return {
    project: slash < 0 ? project : target.slice(0, slash),
    source: 'doc',
    id: target.slice(slash + 1),
    title: target,
  };
}

/** Preserve the exact project and, for AKB, the reviewed artifact and citation. */
export function urlFor(ref: KnowledgeRef, full = false) {
  const params = new URLSearchParams({ project: ref.project, source: ref.source, id: ref.id });
  if (ref.citation) params.set('citation', ref.citation);
  if (ref.artifactDigest) params.set('artifactDigest', ref.artifactDigest);
  if (full) params.set('view', 'page');
  return '/docs?' + params;
}

/** A heading fragment stays in the browser. Never pass it to slug resolution. */
export function noteHref(project: string, address: string) {
  const [target, heading] = address.split('#');
  const base = target.trim() ? urlFor(linked(project, target.trim())) : '';
  return base + (heading ? '#' + encodeURIComponent(heading.trim()) : '');
}

/** Split plain Markdown text only. Code, raw tags and link destinations bypass this parser. */
export function noteParts(text: string) {
  return text.split(
    /(\[\[[^\]\n]{1,256}\]\]|(?<![\p{L}\p{N}_.+/-])[@#][\p{L}\p{N}_][\p{L}\p{N}_/-]{0,95})/gu,
  );
}
