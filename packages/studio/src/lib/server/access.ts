/**
 * Who may use Studio: a browser signed in by the user who started it (T16144).
 *
 * Studio calls the gateway with that user's token, so another local user who
 * reaches the port must get nothing. `cleo web open` hands the browser a login
 * key, and Studio answers it with a session cookie.
 *
 * @task T16144
 */

import {
  isStudioSession,
  redeemStudioLoginKey,
  STUDIO_LOGIN_PATH,
} from '@cleocode/core/gateway-client/studio-login';
import { json, type RequestEvent } from '@sveltejs/kit';

/** The session cookie. */
export const STUDIO_COOKIE = 'cleo_studio';

const page = (status: number, body: string, headers: Record<string, string> = {}): Response =>
  new Response(`<!doctype html><meta charset="utf-8"><title>CLEO Studio</title>${body}\n`, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      ...headers,
    },
  });

function refuse(event: RequestEvent, status: 401 | 403, code: string, message: string): Response {
  return /^\/api(?:\/|$)/.test(event.url.pathname)
    ? json(
        { success: false, error: { code, message } },
        { status, headers: { 'Cache-Control': 'no-store' } },
      )
    : page(status, `<p>${message}</p>`);
}

/**
 * Refuses a request for another host. A web page that points its own domain at
 * this machine sends that domain (DNS rebinding).
 */
function refuseHost(event: RequestEvent, dev: boolean): Response | undefined {
  const sent = `http://${event.request.headers.get('host') ?? ''}`;
  const host = URL.canParse(sent) ? new URL(sent) : undefined;
  const local = host !== undefined && ['localhost', '127.0.0.1', '[::1]'].includes(host.hostname);
  // `vite dev` has no ORIGIN; any port of this machine will do there.
  if (dev && local) return undefined;
  // Never event.url: without ORIGIN the adapter builds it from the Host header under test here.
  const origin = URL.canParse(process.env.ORIGIN ?? '') ? new URL(process.env.ORIGIN ?? '') : null;
  if (origin !== null && host?.host === origin.host) return undefined;
  if (
    origin !== null &&
    event.request.method === 'GET' &&
    host?.hostname === 'localhost' &&
    host.port === origin.port
  )
    return new Response(null, {
      status: 307,
      headers: { Location: `${origin.origin}${event.url.pathname}${event.url.search}` },
    });
  return refuse(
    event,
    403,
    'E_HOST_REFUSED',
    'Studio answers only under its own address. Run: cleo web open',
  );
}

/**
 * The answer to a request that may not reach Studio, or to a login.
 *
 * @param event - The request.
 * @param dev - True under `vite dev`, which needs no login.
 * @returns The response to send, or undefined when the request may go on.
 */
export function guardAccess(event: RequestEvent, dev: boolean): Response | undefined {
  // A page of Studio that loads its own API: the request around it was checked.
  if (event.isSubRequest) return undefined;
  const foreign = refuseHost(event, dev);
  if (foreign !== undefined) return foreign;

  const { pathname, searchParams } = event.url;
  if (event.request.method === 'GET' && pathname === STUDIO_LOGIN_PATH) {
    const session = redeemStudioLoginKey(searchParams.get('key') ?? '');
    if (session !== undefined)
      // A page, not a redirect: a browser does not send a Strict cookie along a redirect
      // that another site began, and the file that `cleo web open` opens counts as one.
      return page(
        200,
        '<meta http-equiv="refresh" content="0;url=/"><a href="/">Open CLEO Studio</a>',
        {
          'Set-Cookie': `${STUDIO_COOKIE}=${session}; HttpOnly; SameSite=Strict; Path=/`,
        },
      );
  }
  if (dev || isStudioSession(event.cookies.get(STUDIO_COOKIE))) return undefined;
  // The launcher waits for this answer. `run` is the random value it started this process with,
  // so it knows its own Studio from another server on the port.
  if (event.request.method === 'GET' && pathname === '/api/health')
    return json({ ok: true, run: process.env.CLEO_STUDIO_RUN });
  return refuse(
    event,
    401,
    'E_UNAUTHENTICATED',
    'This browser is not signed in. Run: cleo web open',
  );
}
