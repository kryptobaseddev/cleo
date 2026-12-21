/**
 * POST /api/project/gc
 *
 * Runs the strictly read-only `cleo gc --report` command scoped to the active
 * project context. Reports disk, RAM, and stale-state usage together with
 * per-item dry-run CLI remedies.
 *
 * Destructive live GC (`dryRun: false`) is intentionally refused from Studio:
 * no project-scoped Nexus-row GC command exists in the CLI, and `cleo gc run`
 * prunes user-global transcripts under `~/.claude/projects/`, which must never
 * be deleted from a project-scoped Studio action.
 *
 * @task T990
 * @task T15314
 * @wave 1E
 */

import { json } from '@sveltejs/kit';
import { recordAudit } from '$lib/server/audit-log.js';
import { executeCliAction } from '$lib/server/cli-action.js';
import type { RequestHandler } from './$types';

interface GcBody {
  dryRun?: boolean;
}

export const POST: RequestHandler = async ({ request, locals }) => {
  let body: GcBody = {};
  try {
    const raw = await request.json();
    if (raw && typeof raw === 'object') {
      body = raw as GcBody;
    }
  } catch {
    // empty body is fine
  }

  // Never execute destructive host-level cleanup from Studio.
  if (body.dryRun === false) {
    recordAudit(locals.projectCtx.projectPath, {
      actor: 'studio-admin',
      action: 'project.gc',
      target: locals.projectCtx.projectId || locals.projectCtx.projectPath,
      result: 'failure',
      detail: 'live gc rejected (read-only report only)',
    });
    return json(
      {
        success: false,
        error: {
          code: 'E_GC_LIVE_UNSUPPORTED',
          message:
            'Studio GC is read-only (`cleo gc --report`). Destructive cleanup outside the selected project is never executed from Studio; review the report remedies and run them explicitly in your terminal.',
        },
        meta: { dryRun: false, readOnly: true },
      },
      { status: 400 },
    );
  }

  const args: string[] = ['gc', '--report'];

  recordAudit(locals.projectCtx.projectPath, {
    actor: 'studio-admin',
    action: 'project.gc',
    target: locals.projectCtx.projectId || locals.projectCtx.projectPath,
    result: 'dry-run',
  });

  const response = await executeCliAction(args, {
    errorCode: 'E_GC_FAILED',
    meta: { readOnly: true },
    cwd: locals.projectCtx.projectPath,
  });

  recordAudit(locals.projectCtx.projectPath, {
    actor: 'studio-admin',
    action: 'project.gc',
    target: locals.projectCtx.projectId || locals.projectCtx.projectPath,
    result: response.status === 200 ? 'success' : 'failure',
    detail: 'report',
  });

  return response;
};
