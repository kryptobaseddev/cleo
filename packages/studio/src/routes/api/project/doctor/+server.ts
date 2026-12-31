/**
 * POST /api/project/doctor
 *
 * Runs `cleo doctor --json` for the active project context (or an explicit
 * registered `projectId` / registered `path` supplied in the JSON body).
 * Rejects arbitrary unregistered paths so callers cannot spawn the CLI in an
 * unvalidated or nonexistent directory.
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

import { resolve } from 'node:path';
import { json } from '@sveltejs/kit';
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
    const canonicalRequested = resolve(requestedPath);
    const canonicalActive = resolve(locals.projectCtx.projectPath);
    let allowed = canonicalRequested === canonicalActive;

    if (!allowed) {
      try {
        const match = listRegisteredProjects().find(
          (p) => resolve(p.projectPath) === canonicalRequested,
        );
        if (match) {
          allowed = true;
        }
      } catch {
        allowed = false;
      }
    }

    if (!allowed) {
      recordAudit(locals.projectCtx.projectPath, {
        actor: 'studio-admin',
        action: 'project.doctor',
        target: requestedPath,
        result: 'failure',
        detail: 'unregistered path rejected',
      });
      return json(
        {
          success: false,
          error: {
            code: 'E_UNREGISTERED_PROJECT',
            message: `Path is not a registered CLEO project: ${requestedPath}`,
          },
          meta: { path: requestedPath },
        },
        { status: 400 },
      );
    }

    targetPath = canonicalRequested;
  } else if (requestedProjectId) {
    if (requestedProjectId === locals.projectCtx.projectId) {
      targetPath = locals.projectCtx.projectPath;
    } else {
      let matchedPath: string | null = null;
      try {
        const match = listRegisteredProjects().find((p) => p.projectId === requestedProjectId);
        if (match?.projectPath) {
          matchedPath = match.projectPath;
        }
      } catch {
        matchedPath = null;
      }

      if (!matchedPath) {
        recordAudit(locals.projectCtx.projectPath, {
          actor: 'studio-admin',
          action: 'project.doctor',
          target: requestedProjectId,
          result: 'failure',
          detail: 'unknown projectId rejected',
        });
        return json(
          {
            success: false,
            error: {
              code: 'E_PROJECT_NOT_FOUND',
              message: `Project not found in registry: ${requestedProjectId}`,
            },
            meta: { projectId: requestedProjectId },
          },
          { status: 404 },
        );
      }

      targetPath = matchedPath;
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
    // Exit 2 is the verdict "overall: error"; the page shows the report (T16481).
    okExits: [2],
  });

  recordAudit(locals.projectCtx.projectPath, {
    actor: 'studio-admin',
    action: 'project.doctor',
    target: requestedProjectId || requestedPath || locals.projectCtx.projectId || null,
    result: response.status === 200 ? 'success' : 'failure',
  });

  return response;
};
