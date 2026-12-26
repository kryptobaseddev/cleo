import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { OrcaWorkerApi } from 'orca/worker';
import { type CleoRunner, isRecord, isTaskId } from './cleo-cli.ts';
import type { CodeLocation, CodePage, CodeRow } from './codemap-protocol.ts';
import type { WorkspaceSelection } from './protocol.ts';

const pageSize = 30;
type Inventory = { cwd: string; note: string; files: Map<string, string> };

function safe(value: string) {
  return (
    value.length > 0 &&
    value.length <= 600 &&
    !value.startsWith('-') &&
    !/[\\\p{Cc}]/u.test(value) &&
    !/^[A-Za-z]:/.test(value) &&
    value.split('/').every((p) => p && !['.', '..', '.git', '.cleo'].includes(p))
  );
}
function rows(value: unknown) {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}
function label(value: unknown) {
  return typeof value === 'string' ? value.slice(0, 600) : '';
}
function freshness(data: Record<string, unknown>) {
  const f = data['freshness'];
  return isRecord(f)
    ? [
        label(f['status']) || 'Freshness unknown',
        label(f['indexedRevision']).slice(0, 8),
        label(f['lastIndexedAt']).slice(0, 16).replace('T', ' '),
      ]
        .filter(Boolean)
        .join(' · ')
    : 'Freshness unknown';
}
function inventory(cwd: string, data: Record<string, unknown>): Inventory {
  const assessment = data['assessment'];
  if (!isRecord(assessment) || !Array.isArray(assessment['files']))
    throw new Error('No file inventory available. Check cleo nexus status in this project.');
  const files = new Map<string, string>();
  for (const row of rows(assessment['files'])) {
    const path = row['path'];
    if (typeof path === 'string' && safe(path) && row['status'] !== 'excluded')
      files.set(path, label(row['status']));
  }
  return {
    cwd,
    files,
    note: [
      freshness(data),
      files.size + ' files',
      Number(data['nodeCount'] ?? 0) + ' nodes',
      Number(data['relationCount'] ?? 0) + ' edges',
    ].join(' · '),
  };
}
function tree(index: Inventory, value: string, offset: number): CodePage {
  const prefix = value ? value + '/' : '';
  const entries = new Map<string, CodeRow>();
  for (const [path, status] of index.files) {
    if (!path.startsWith(prefix)) continue;
    const [name, child] = path.slice(prefix.length).split('/');
    const title = child ? name + '/' : name;
    entries.set(title, {
      title,
      description: child ? 'Folder' : status,
      target: { mode: child ? 'tree' : 'file', value: prefix + name },
    });
  }
  const sorted = [...entries.values()].sort(
    (a, b) =>
      Number(a.target?.mode === 'file') - Number(b.target?.mode === 'file') ||
      a.title.localeCompare(b.title),
  );
  const end = offset + pageSize;
  return {
    title: prefix || 'Project files',
    note: index.note,
    rows: sorted.slice(offset, end),
    ...(end < sorted.length ? { next: { mode: 'tree' as const, value, offset: end } } : {}),
  };
}
function symbols(items: unknown, group = '', file?: string): CodeRow[] {
  const result: CodeRow[] = [];
  for (const row of rows(items)) {
    const id = row['nodeId'] ?? row['id'];
    const path = label(row['filePath']);
    if (
      typeof id !== 'string' ||
      !safe(id) ||
      !safe(path) ||
      !id.startsWith(path + '::') ||
      (file && path !== file)
    )
      continue;
    const line = typeof row['startLine'] === 'number' ? ':' + row['startLine'] : '';
    result.push({
      title: [group, label(row['name'] ?? row['label'])].filter(Boolean).join(' · '),
      description: label(row['kind']) + ' · ' + path + line,
      target: { mode: 'context', value: id },
    });
    if (result.length === pageSize) break;
  }
  return result;
}
function project({ mode, value }: CodeLocation, data: Record<string, unknown>): CodePage {
  const note = freshness(data);
  if (mode === 'context') {
    const target = rows(data['results']).find((row) => row['nodeId'] === value);
    if (!target) throw new Error('Symbol unavailable in this index.');
    const source = target['source'];
    return {
      title: label(target['name']),
      note: [
        note,
        label(target['filePath']) + ':' + Number(target['startLine']),
        label(target['docSummary']),
        'Up to 15 callers and 15 callees',
      ]
        .filter(Boolean)
        .join(' · '),
      source:
        isRecord(source) && typeof source['source'] === 'string'
          ? source['source'].slice(0, 4000)
          : '',
      rows: [...symbols(target['callers'], 'Called by'), ...symbols(target['callees'], 'Calls')],
    };
  }
  if (mode === 'impact') {
    const coverage = data['coverage'];
    const nodes = rows(data['impactByDepth'])
      .slice(0, 3)
      .flatMap((level) => symbols(level['nodes'], 'Depth ' + Number(level['depth'])));
    return {
      title: 'Impact · ' + label(data['targetName']),
      note: [
        note,
        'Risk ' + (label(data['riskLevel']) || 'unknown'),
        'Coverage ' + (isRecord(coverage) ? label(coverage['status']) : 'unknown'),
        nodes.length + ' shown of ' + Number(data['totalImpactedNodes'] ?? 0) + ' known impacts',
        'Static analysis may miss callers.',
      ].join(' · '),
      rows: nodes,
    };
  }
  if (mode === 'links') {
    const links: CodeRow[] = [];
    for (const row of rows(data['tasks']).slice(0, pageSize)) {
      const task = row['taskId'];
      if (isTaskId(task))
        links.push({
          task,
          title: task + ' · ' + label(row['label']),
          description: label(row['matchStrategy']),
        });
    }
    for (const row of rows(data['brainMemories']).slice(0, pageSize))
      links.push({ title: label(row['label']), description: 'BRAIN · ' + label(row['nodeId']) });
    return {
      title: 'Related work and memory',
      note: note + ' · Includes file-level matches. Up to 30 per group.',
      rows: links,
    };
  }
  return {
    title: value,
    note: note + ' · Top indexed matches only',
    rows: symbols(data['results'], '', mode === 'file' ? value : undefined),
  };
}

/** The file snapshot stays in the worker. Navigating it issues no CLEO reads. */
export function registerCodeMap(
  orca: OrcaWorkerApi,
  run: CleoRunner,
  directory: (selection: WorkspaceSelection, signal: AbortSignal) => Promise<string>,
) {
  let index: Inventory | undefined;
  orca.panels.handle('cleo.codeMap', async (input, { signal }) => {
    const { selection, mode, value, offset = 0 } = input;
    if (
      typeof value !== 'string' ||
      (!(mode === 'tree' && value === '') && !safe(value)) ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    )
      throw new Error('Invalid project path or query.');
    const cwd = await directory(selection, signal);
    if (mode === 'tree' && index?.cwd === cwd && !input.reload) return tree(index, value, offset);
    let args: string[];
    switch (mode) {
      case 'tree':
        args = ['status', '--files'];
        break;
      case 'file':
      case 'search':
        args = ['search-code', value, '--limit', mode === 'file' ? '100' : '30'];
        break;
      case 'context':
      case 'impact':
      case 'links': {
        const [path, symbol] = value.split('::');
        if (!safe(path) || !symbol) throw new Error('Choose a qualified symbol.');
        if (mode === 'context') {
          const root = await realpath(cwd);
          const file = join(root, path);
          if ((await realpath(file)) !== file)
            throw new Error('Cannot inspect a redirected source path.');
          args = ['context', value, '--no-refresh', '--allow-stale', '--content', '--limit', '15'];
        } else
          args =
            mode === 'impact'
              ? ['impact', value, '--no-refresh', '--allow-stale', '--depth', '3']
              : ['full-context', value];
        break;
      }
      default:
        throw new Error('Invalid code map action.');
    }
    const result = await run(['nexus', ...args, '--json'], {
      cwd,
      signal,
      ...(mode === 'tree' ? { maxOutputBytes: 16 * 1024 * 1024 } : {}),
    });
    if (!result.ok) throw new Error(result.message);
    signal.throwIfAborted();
    if (mode !== 'tree') return project(input, result.data);
    index = inventory(cwd, result.data);
    return tree(index, value, offset);
  });
}
