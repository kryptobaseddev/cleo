/**
 * SvelteKit server hooks for CLEO Studio.
 *
 * Responsibilities:
 *   1. Resolve the active project context from the cookie and attach it
 *      to `event.locals.projectCtx` for every page + API load.
 *   2. Refresh the CSRF token cookie on every request so mutation
 *      modals always have one to echo back (see
 *      `$lib/server/csrf.ts`).
 *   3. Enforce a same-origin guard on every mutating `/api/**` endpoint
 *      (POST/PUT/PATCH/DELETE across `/api/project/**`, `/api/tasks/**`,
 *      `/api/memory/**`, `/api/credentials*`, `/api/setup/**`, and any
 *      other API mutation route). Studio binds to loopback in production —
 *      the guard is belt-and-braces in case it is ever bound to a LAN address.
 *
 * @task T990
 * @task T15314
 * @wave 1E
 */

import { useBrainWriterThread } from '@cleocode/core/memory/brain-writer-thread';
import { type Handle, json } from '@sveltejs/kit';
import { isSameOriginRequest, refreshCsrfToken } from '$lib/server/csrf.js';
import {
  getActiveProjectId,
  type ProjectContext,
  resolveDefaultProjectContext,
  resolveProjectContext,
} from '$lib/server/project-context.js';

declare global {
  namespace App {
    /** Every Studio route receives the project chosen by this hook. */
    interface Locals {
      projectCtx: ProjectContext;
    }
  }
}

// Studio is a long-lived server: its brain writes run on the worker thread (T13126).
useBrainWriterThread();

/** HTTP verbs treated as state-changing by the same-origin CSRF guard. */
const GUARDED_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Does this pathname target an API route subject to the same-origin guard? */
function isGuardedApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

export const handle: Handle = async ({ event, resolve }) => {
  // --- project context resolution --------------------------------------
  const activeId = getActiveProjectId(event.cookies);
  const ctx = (activeId && resolveProjectContext(activeId)) || resolveDefaultProjectContext();
  event.locals.projectCtx = ctx;

  // --- CSRF cookie refresh ---------------------------------------------
  refreshCsrfToken(event.cookies);

  // --- same-origin guard for all API mutations -------------------------
  if (
    isGuardedApiPath(event.url.pathname) &&
    GUARDED_METHODS.has(event.request.method.toUpperCase())
  ) {
    if (!isSameOriginRequest(event.request)) {
      return json(
        {
          success: false,
          error: {
            code: 'E_CROSS_ORIGIN',
            message: 'API mutations require a same-origin request.',
          },
        },
        { status: 403 },
      );
    }
  }

  return resolve(event);
};
