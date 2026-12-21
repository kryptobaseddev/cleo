/**
 * Cross-project symbol search API endpoint.
 *
 * GET /api/search?q=<term>&scope=all|current
 *
 * Searches project-scope `nexus_nodes` across all registered projects
 * (`scope=all`) or just the active project (`scope=current`). Per ADR-090,
 * code-graph tables live in each project's `.cleo/cleo.db` without a
 * `project_id` column, so each target project store is queried directly and
 * closed deterministically after reading.
 *
 * Query params:
 *   q      - search term (required, min 2 chars)
 *   scope  - "all" (default) or "current"
 *   limit  - max results per project (default 20, max 100)
 *
 * Returns a LAFS-compliant JSON envelope.
 *
 * @task T622
 * @task T15314
 */

import { json } from '@sveltejs/kit';
import { closeDbHandle, getNexusDb } from '$lib/server/db/connections.js';
import { listRegisteredProjects, type ProjectContext } from '$lib/server/project-context.js';
import type { RequestHandler } from './$types';

interface SymbolHit {
  projectId: string;
  projectName: string;
  nodeId: string;
  name: string;
  kind: string;
  filePath: string | null;
  startLine: number | null;
  language: string | null;
  docSummary: string | null;
  isExported: boolean;
}

interface SearchTarget {
  projectId: string;
  name: string;
  ctx: ProjectContext;
}

/** Query `nexus_nodes` in one project's `cleo.db` and append matching hits. */
function searchProjectStore(
  target: SearchTarget,
  term: string,
  limit: number,
  hits: SymbolHit[],
): void {
  const db = getNexusDb(target.ctx);
  if (!db) return;

  try {
    const rows = db
      .prepare(
        `SELECT id, name, label, kind, file_path, start_line, language, doc_summary, is_exported
         FROM nexus_nodes
         WHERE lower(COALESCE(name, label)) LIKE ?
           AND kind NOT IN ('community', 'process', 'file', 'folder')
         ORDER BY
           CASE kind
             WHEN 'function' THEN 0 WHEN 'method' THEN 1 WHEN 'class' THEN 2
             WHEN 'interface' THEN 3 WHEN 'type_alias' THEN 4 ELSE 5
           END, COALESCE(name, label)
         LIMIT ?`,
      )
      .all(term, limit) as Array<{
      id: string;
      name: string | null;
      label: string | null;
      kind: string;
      file_path: string | null;
      start_line: number | null;
      language: string | null;
      doc_summary: string | null;
      is_exported: number;
    }>;

    for (const row of rows) {
      const symbolName = row.name ?? row.label;
      if (!symbolName) continue;
      hits.push({
        projectId: target.projectId,
        projectName: target.name,
        nodeId: row.id,
        name: symbolName,
        kind: row.kind,
        filePath: row.file_path ?? null,
        startLine: row.start_line ?? null,
        language: row.language ?? null,
        docSummary: row.doc_summary ?? null,
        isExported: row.is_exported === 1,
      });
    }
  } catch {
    // Project store may lack nexus_nodes if not yet migrated/analyzed; skip it.
  } finally {
    closeDbHandle(db);
  }
}

export const GET: RequestHandler = ({ locals, url }) => {
  const startTime = Date.now();
  const q = url.searchParams.get('q') ?? '';
  const scope = url.searchParams.get('scope') ?? 'all';
  const limitParam = parseInt(url.searchParams.get('limit') ?? '20', 10);
  const limit = Math.min(Math.max(1, Number.isNaN(limitParam) ? 20 : limitParam), 100);

  if (q.length < 2) {
    return json(
      {
        success: false,
        error: { code: 'E_INVALID_INPUT', message: 'q must be at least 2 characters' },
        meta: {
          operation: 'api.search',
          duration_ms: Date.now() - startTime,
          timestamp: new Date().toISOString(),
        },
      },
      { status: 400 },
    );
  }

  try {
    const activeCtx = locals.projectCtx;
    const targets: SearchTarget[] = [];
    const seenPaths = new Set<string>();

    const addTarget = (target: SearchTarget): void => {
      if (!target.ctx.tasksDbPath || seenPaths.has(target.ctx.tasksDbPath)) return;
      seenPaths.add(target.ctx.tasksDbPath);
      targets.push(target);
    };

    if (scope === 'current') {
      addTarget({
        projectId: activeCtx.projectId,
        name: activeCtx.name,
        ctx: activeCtx,
      });
    } else {
      // Include active project first so an analyzed fixture or unregistered
      // checkout is always searchable, then all registered project stores.
      addTarget({
        projectId: activeCtx.projectId,
        name: activeCtx.name,
        ctx: activeCtx,
      });

      let registered: ReturnType<typeof listRegisteredProjects> = [];
      try {
        registered = listRegisteredProjects();
      } catch {
        registered = [];
      }

      for (const proj of registered) {
        if (!proj.tasksDbPath) continue;
        addTarget({
          projectId: proj.projectId,
          name: proj.name,
          ctx: {
            projectId: proj.projectId,
            name: proj.name,
            projectPath: proj.projectPath,
            tasksDbPath: proj.tasksDbPath,
            brainDbPath: proj.brainDbPath ?? proj.tasksDbPath,
            tasksDbExists: true,
            brainDbExists: true,
          },
        });
      }
    }

    const hits: SymbolHit[] = [];
    const term = `%${q.toLowerCase()}%`;

    for (const target of targets) {
      searchProjectStore(target, term, limit, hits);
    }

    return json({
      success: true,
      data: {
        query: q,
        scope,
        results: hits,
        totalHits: hits.length,
      },
      meta: {
        operation: 'api.search',
        duration_ms: Date.now() - startTime,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return json(
      {
        success: false,
        error: { code: 'E_SEARCH_FAILED', message: msg },
        meta: {
          operation: 'api.search',
          duration_ms: Date.now() - startTime,
          timestamp: new Date().toISOString(),
        },
      },
      { status: 500 },
    );
  }
};
