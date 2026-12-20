/**
 * POST /api/project/doctor
 *
 * Runs `cleo doctor --json` for the active project context (or an explicit
 * `path` / registered `projectId` supplied in the JSON body). Returns the
 * structured diagnostics LAFS envelope from the CLI.
 *
 * The endpoint is read-only from a data perspective (it does not
 * mutate rows), but we treat it as a POST because it is a long-running
 * shell-out that the operator intentionally triggers. Same-origin guard
 * still applies via `hooks.server.ts`.
 *
 * @task T990
 * @task T15314
 * @wave 1E
 */

import { recordAudit } from '$lib/server/audit-log.js';
import { executeCliAction } from '$lib/server/cli-action.js';
import { listRegisteredProjects } from '$lib/server/project-context.js';
import type { RequestHandler } from './$types';

interface DoctorBody {
  projectId?: string;
  path?: string;
  detailed?: boolean;
}

export const POST: RequestHandler = async ({ request, locals }) => {
  let body: DoctorBody = {};
  try {
    const raw = await request.json();
    if (raw && typeof raw === 'object') {
      body = raw as DoctorBody;
    }
  } catch {
    // empty body is fine — fall back to active project context
  }

  let targetPath = locals.projectCtx.projectPath;
  const requestedPath = typeof body.path === 'string' ? body.path.trim() : '';
  const requestedProjectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';

  if (requestedPath) {
    targetPath = requestedPath;
  } else if (requestedProjectId) {
    try {
      const match = listRegisteredProjects().find((p) => p.projectId === requestedProjectId);
      if (match?.projectPath) {
        targetPath = match.projectPath;
      }
    } catch {
      // Fall back to active project context if registry lookup is unavailable
    }
  }

  const args: string[] = ['doctor', '--json'];
  if (body.detailed === true) {
    args.push('--detailed');
  }

  recordAudit(locals.projectCtx.projectPath, {
    actor: 'studio-admin',
    action: 'project.doctor',
    target: requestedProjectId || requestedPath || locals.projectCtx.projectId || null,
    result: 'initiated',
  });

  const response = await executeCliAction(args, {
    errorCode: 'E_DOCTOR_FAILED',
    meta: { projectId: body.projectId, path: targetPath },
    cwd: targetPath,
  });

  recordAudit(locals.projectCtx.projectPath, {
    actor: 'studio-admin',
    action: 'project.doctor',
    target: requestedProjectId || requestedPath || locals.projectCtx.projectId || null,
    result: response.status === 200 ? 'success' : 'failure',
  });

  return response;
};
