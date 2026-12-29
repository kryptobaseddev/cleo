/**
 * GET /api/tasks/subscribe — Studio DELEGATE for the gateway `tasks.subscribe`
 * streaming op (T11789 · E2-STUDIO-DATA-LAYER).
 *
 * The saga-board rune store ({@link import('$lib/stores/saga-board.svelte.js')})
 * opens exactly ONE `EventSource` here — the single live channel that REPLACES
 * the legacy 2 s tasks-events + 15 s health poll loop. The wire is the canonical
 * {@link import('@cleocode/contracts/gateway').GatewayStreamEvent}: `data:`-only
 * SSE records whose JSON is `{ kind, seq, data, error, requestId }`, exactly as
 * the gateway emits, so the store decodes identically whether the daemon serves
 * the stream or this route does.
 *
 * ## Source (gateway-first, Studio-local fallback)
 *
 * The ratified realtime transport is the `/v1` gateway SSE
 * (`GET /v1/tasks/subscribe`, T11785). When `cleo daemon serve` is up this route
 * PROXIES that stream byte-for-byte (the daemon owns the real store-tailing
 * source). When the daemon is unreachable — Studio dev without a daemon — it
 * falls back to the same read-only CORE change source in the selected project.
 *
 * Secrets never cross the wire: the proxy forwards only the public stream body,
 * and the local fallback emits only the public board-change signal.
 *
 * @task T11789
 * @task T11785
 * @epic T11557
 * @saga T11555
 */

import { gatewayAuthHeaders } from '@cleocode/core/gateway-client/token';
import { createProjectEvents } from '@cleocode/core/store/project-events';
import { createSseStream, resolveStreamSource, SSE_HEADERS } from '@cleocode/runtime/gateway/http';
import { withStudioProjectScope } from '$lib/server/cleo-home.js';
import { resolveGatewayBaseUrl } from '../_dispatch.js';
import type { RequestHandler } from './$types';

/** Only proxy a known project. A listener serving another one refuses the request. */
async function tryProxyGatewayStream(
  projectId: string,
  projectRoot: string,
  root: string | null,
  signal: AbortSignal,
) {
  if (!projectId) return null;
  const params = new URLSearchParams({ projectId });
  if (root) params.set('root', root);
  const connect = new AbortController();
  const timeout = setTimeout(() => connect.abort(), 1500);
  try {
    const baseUrl = resolveGatewayBaseUrl();
    const url = `${baseUrl}/v1/tasks/subscribe?${params}`;
    const res = await fetch(url, {
      headers: { accept: 'text/event-stream', ...gatewayAuthHeaders(baseUrl, projectRoot) },
      signal: AbortSignal.any([signal, connect.signal]),
    });
    if (res.ok && res.headers.get('content-type')?.startsWith('text/event-stream')) return res.body;
    await res.body?.cancel();
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export const GET: RequestHandler = async ({ locals, url, request }) => {
  const { projectId, projectPath } = locals.projectCtx;
  const root = url.searchParams.get('root');
  if (root !== null && (!root.trim() || url.searchParams.getAll('root').length !== 1)) {
    return new Response('Invalid root', { status: 400 });
  }
  const projectEvents = withStudioProjectScope(projectPath, () => createProjectEvents(projectPath));
  if (projectEvents.projectId && projectId && !projectEvents.matchesProject(projectId)) {
    return new Response('Project mismatch', { status: 409 });
  }
  const upstream = await tryProxyGatewayStream(
    projectEvents.projectId ?? '',
    projectPath,
    root,
    request.signal,
  );
  if (upstream) return new Response(upstream, { headers: SSE_HEADERS });
  const source = resolveStreamSource('tasks', 'subscribe');
  if (!source) return new Response('Subscription unavailable', { status: 503 });
  const stream = createSseStream(
    (emitter) =>
      source(emitter, {
        domain: 'tasks',
        operation: 'subscribe',
        projectEvents,
        params: { root },
        requestId: crypto.randomUUID(),
      }),
    request.signal,
  );
  return new Response(stream, { headers: SSE_HEADERS });
};
