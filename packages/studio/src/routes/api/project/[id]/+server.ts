/**
 * DELETE /api/project/[id]
 *
 * Unregisters ONLY the currently selected project from the global NEXUS
 * registry after verifying an explicit confirmation naming it, and writes a
 * reversible receipt containing its complete before-image snapshot.
 *
 * Data-safety invariants (T15340):
 *   1. Selected-project-only scope: refuses any request whose `params.id` does
 *      not equal `locals.projectCtx.projectId` (403 `E_PROJECT_SCOPE_MISMATCH`
 *      or `E_PROJECT_NOT_SELECTED`). Never unregisters another project.
 *   2. Explicit name confirmation: requires JSON body `{ confirm: "<projectName>" }`
 *      matching the selected project's canonical name (400 `E_CONFIRMATION_REQUIRED`).
 *   3. Reversible receipt: atomically snapshots and removes ONLY the selected
 *      project via {@link unregisterProjectWithReceipt}, persists a JSON
 *      receipt file + `nexus_audit_log` row, logs to `studio-actions.jsonl`,
 *      and clears the active-project cookie.
 *   4. Same-origin CSRF guard is enforced for all mutating `/api/**` routes by
 *      `hooks.server.ts`.
 *
 * @task T722
 * @task T15340
 */

import {
  UnregisterReceiptError,
  unregisterProjectWithReceipt,
} from '@cleocode/core/nexus/unregister-receipt.js';
import { json } from '@sveltejs/kit';
import { recordAudit } from '$lib/server/audit-log.js';
import { clearActiveProjectId, resolveProjectContext } from '$lib/server/project-context.js';
import type { RequestHandler } from './$types';

/** Expected JSON body for `DELETE /api/project/[id]`. */
interface UnregisterBody {
  confirm?: unknown;
}

export const DELETE: RequestHandler = async ({ params, request, locals, cookies }) => {
  const projectId = params.id?.trim() ?? '';

  if (!projectId) {
    return json(
      { success: false, error: { code: 'E_MISSING_ID', message: 'Missing project id' } },
      { status: 400 },
    );
  }

  const selectedCtx = locals?.projectCtx;
  const selectedId = selectedCtx?.projectId?.trim() ?? '';
  const auditRoot = selectedCtx?.projectPath ?? process.cwd();

  if (!selectedId) {
    recordAudit(auditRoot, {
      actor: 'studio-admin',
      action: 'project.delete',
      target: projectId,
      result: 'failure',
      detail: 'refused: no selected project context',
    });
    return json(
      {
        success: false,
        error: {
          code: 'E_PROJECT_NOT_SELECTED',
          message:
            'No project is currently selected in Studio. Select a project before unregistering it.',
        },
        meta: { projectId },
      },
      { status: 403 },
    );
  }

  if (projectId !== selectedId) {
    recordAudit(auditRoot, {
      actor: 'studio-admin',
      action: 'project.delete',
      target: projectId,
      result: 'failure',
      detail: `refused: target ${projectId} is not the selected project (${selectedId})`,
    });
    return json(
      {
        success: false,
        error: {
          code: 'E_PROJECT_SCOPE_MISMATCH',
          message: `Studio unregister acts only on the currently selected project (${selectedId}). Switch to ${projectId} first to unregister it.`,
        },
        meta: { projectId, selectedProjectId: selectedId },
      },
      { status: 403 },
    );
  }

  let body: UnregisterBody = {};
  try {
    const raw = await request.json();
    if (raw && typeof raw === 'object') {
      body = raw as UnregisterBody;
    }
  } catch {
    // Missing or non-JSON body will fail explicit confirmation check below
  }

  let registryName: string | null = null;
  try {
    registryName = resolveProjectContext(projectId)?.name ?? null;
  } catch {
    registryName = null;
  }
  const expectedName = registryName || selectedCtx.name;
  const providedConfirm = typeof body.confirm === 'string' ? body.confirm : '';

  if (!expectedName || providedConfirm !== expectedName) {
    recordAudit(auditRoot, {
      actor: 'studio-admin',
      action: 'project.delete',
      target: projectId,
      result: 'failure',
      detail: 'refused: missing or mismatched project name confirmation',
    });
    return json(
      {
        success: false,
        error: {
          code: 'E_CONFIRMATION_REQUIRED',
          message: `Unregistering project '${expectedName}' requires explicit confirmation naming it ({ confirm: '${expectedName}' }).`,
        },
        meta: { projectId, expectedName },
      },
      { status: 400 },
    );
  }

  try {
    const receipt = await unregisterProjectWithReceipt(projectId, { actor: 'studio-admin' });

    if (cookies) {
      clearActiveProjectId(cookies);
    }

    recordAudit(auditRoot, {
      actor: 'studio-admin',
      action: 'project.delete',
      target: projectId,
      result: 'success',
      detail: `unregistered ${receipt.name} (receipt ${receipt.receiptId})`,
      meta: {
        receiptId: receipt.receiptId,
        receiptPath: receipt.receiptPath,
        restoreCommand: receipt.restoreCommand,
      },
    });

    return json({
      success: true,
      data: {
        removed: true,
        projectId: receipt.projectId,
        name: receipt.name,
        projectPath: receipt.projectPath,
        receipt,
      },
      meta: { projectId },
    });
  } catch (err) {
    const isNotFound = err instanceof UnregisterReceiptError && err.code === 'E_PROJECT_NOT_FOUND';
    const code = err instanceof UnregisterReceiptError ? err.code : 'E_DELETE_FAILED';
    const message = err instanceof Error ? err.message : String(err);

    recordAudit(auditRoot, {
      actor: 'studio-admin',
      action: 'project.delete',
      target: projectId,
      result: 'failure',
      detail: message,
    });

    return json(
      {
        success: false,
        error: { code, message },
        meta: { projectId },
      },
      { status: isNotFound ? 404 : 400 },
    );
  }
};
