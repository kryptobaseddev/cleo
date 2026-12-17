import type { OrcaWorkerApi } from 'orca/worker';
import { type CleoRunner, failure, isRecord, isTaskId } from './cleo-cli.ts';
import type { KnowledgeRequest, KnowledgeResult, KnowledgeRow } from './knowledge-protocol.ts';
import type { CleoFailure, WorkspaceSelection } from './protocol.ts';

const pageSize = 10;
const chunk = 8000;
const invalid = failure(
  'invalid-request',
  'Choose a collection, search term or item from this project.',
);
const malformed = failure('malformed-envelope', 'CLEO returned an unexpected knowledge record.');

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id);
}

function requestArgs({ collection, query, page, id }: KnowledgeRequest) {
  if (
    !['brain', 'docs', 'decision', 'lesson'].includes(collection) ||
    typeof query !== 'string' ||
    query.length > 160 ||
    /^\s*-|[\u0000-\u001f]/.test(query) ||
    !Number.isInteger(page) ||
    page < 0
  )
    return null;
  if (id !== undefined) {
    if (!validId(id) || page > 524) return null;
    return collection === 'docs' ? ['docs', 'fetch', id, '--full'] : ['memory', 'fetch', id];
  }
  // The CLI only supports a prefix limit. Grow it on demand, with one lookahead row.
  if (page >= 10) return null;
  const limit = ['--limit', String((page + 1) * pageSize + 1)];
  if (collection === 'docs') {
    if (isTaskId(query)) return ['docs', 'list', '--task', query, '--full', ...limit];
    return query
      ? ['docs', 'query', query, ...limit]
      : ['docs', 'list', '--project', '--full', ...limit];
  }
  if (collection === 'decision')
    return ['memory', 'decision-find', ...(query ? [query] : []), ...limit];
  if (query)
    return [
      'memory',
      'find',
      query,
      ...(collection === 'lesson' ? ['--type', 'lesson'] : ['--no-docs']),
      ...limit,
    ];
  return collection === 'lesson'
    ? ['memory', 'lessons', '--scope', 'project', ...limit]
    : ['memory', 'recent', ...limit];
}

function strings(...values: unknown[]) {
  return values.filter((v): v is string => typeof v === 'string' && !!v.trim());
}

function projectRow(row: Record<string, unknown>) {
  return row.scope === undefined || row.scope === 'project';
}

function listing(data: Record<string, unknown>, page: number): KnowledgeResult | CleoFailure {
  const source =
    data.attachments ??
    data.hits ??
    data.decisions ??
    data.results ??
    data.lessons ??
    data.observations;
  if (!Array.isArray(source)) return malformed;
  const start = page * pageSize;
  const rows: KnowledgeRow[] = [];
  for (const row of source.slice(start, start + pageSize)) {
    if (!isRecord(row)) return malformed;
    if (!projectRow(row)) continue;
    if (!validId(row.id)) return malformed;
    const title = strings(row.title, row.slug, row.name, row.rule, row.decision, row.id)[0];
    const tasks = [row.ownerId, row.contextTaskId, row.contextEpicId].filter(isTaskId);
    rows.push({
      id: row.id,
      title: title.slice(0, 180),
      description: strings(
        row.type,
        ...tasks,
        strings(row.createdAt, row.created_at, row.date)[0]?.slice(0, 10),
      )
        .join(' · ')
        .slice(0, 140),
      tasks,
    });
  }
  const more = source.length > start + pageSize;
  return {
    ok: true,
    rows,
    tasks: [],
    more: more && page < 9,
    ...(more && page === 9 ? { notice: 'Showing the first 100 matches. Narrow your search.' } : {}),
  };
}

function detail(
  data: Record<string, unknown>,
  input: KnowledgeRequest,
): KnowledgeResult | CleoFailure {
  let text: string;
  let notice: string | undefined;
  let links: string[] = [];
  if (input.collection === 'docs') {
    if (!isRecord(data.metadata) || data.metadata.id !== input.id) return malformed;
    if (typeof data.content !== 'string')
      return failure('cli-error', 'CLEO did not return inline text for this attachment.');
    text = data.content;
    if (data.headConflict)
      notice = 'Conflicting document versions exist. Showing the current version.';
  } else {
    if (!Array.isArray(data.results)) return malformed;
    // The same identifier can resolve in both BRAIN stores.
    const hit = data.results.filter(isRecord).find((row) => projectRow(row) && row.id === input.id);
    if (!hit || !isRecord(hit.data))
      return failure('cli-error', 'This project memory is unavailable.');
    const row = hit.data;
    if (!projectRow(row)) return malformed;
    text = strings(
      row.title,
      row.subtitle,
      row.decision,
      row.rationale,
      row.narrative,
      row.text,
      row.insight,
      row.pattern,
      row.description,
      row.action,
    ).join('\n\n');
    links = [row.contextEpicId, row.contextTaskId, row.taskId].filter(isTaskId);
    if (row.supersededBy || row.invalidAt || row.expiredAt)
      notice = 'Historical memory. Check for newer evidence.';
    else if (row.confirmationState)
      notice = strings(row.confirmationState, row.decidedBy, row.confidence)
        .join(' · ')
        .slice(0, 120);
  }
  const start = input.page * chunk;
  const body = text.slice(start, start + chunk);
  const tasks = [
    ...new Set([...links, ...(body.match(/\bT[0-9][0-9A-Za-z]{0,15}\b/g) ?? [])]),
  ].slice(0, 12);
  return {
    ok: true,
    rows: [],
    tasks,
    body,
    more: text.length > start + chunk,
    ...(notice ? { notice } : {}),
  };
}

/** Resolve the workspace again for each explicit project knowledge request. */
export function registerKnowledge(
  orca: OrcaWorkerApi,
  run: CleoRunner,
  directory: (selection: WorkspaceSelection, signal: AbortSignal) => Promise<string>,
): void {
  orca.panels.handle('cleo.knowledge', async (input, { signal }) => {
    const args = input && requestArgs(input);
    if (!args) return invalid;
    const cwd = await directory(input.selection, signal);
    const result = await run(args, { cwd, signal });
    if (!result.ok) return result;
    return input.id ? detail(result.data, input) : listing(result.data, input.page);
  });
}
