/**
 * Who may talk to the HTTP gateway. Loopback alone does not answer that: every
 * local user and every web page in the user's browser can reach the port.
 *
 * - `Host` must be `localhost`, an IP address or the bound host. A page that
 *   points its own domain at 127.0.0.1 (DNS rebinding) sends that domain.
 * - `Origin`, when a browser sends one, must be the gateway itself. A page can
 *   send a plain-text POST anywhere without asking first.
 * - Everything but the health probe and the Studio files needs the token.
 * - A caller that names its project is refused by the daemon of another one:
 *   task ids repeat between projects.
 *
 * @task T16144
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { OTHER_PROJECT_CODE } from '@cleocode/core/gateway-client/result';
import { GATEWAY_PROJECT_HEADER } from '@cleocode/core/gateway-client/token';
import { getProjectRoot } from '@cleocode/core/project-scope';

/** A request refused before any route or handler sees it. */
export interface EdgeRefusal {
  /** HTTP status. */
  status: 401 | 403 | 409;
  /** Machine-readable code. */
  code:
    | 'E_HTTP_HOST_REFUSED'
    | 'E_HTTP_ORIGIN_REFUSED'
    | 'E_HTTP_UNAUTHENTICATED'
    | typeof OTHER_PROJECT_CODE;
  /** What was wrong and what to do. */
  message: string;
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/**
 * Whether the request comes from this machine's own pages or programs.
 *
 * @param req - The inbound request.
 * @param boundHost - The host the server listens on.
 * @returns The refusal, or undefined when it may go on.
 */
export function refuseForeign(
  req: Pick<IncomingMessage, 'headers'>,
  boundHost: string,
): EdgeRefusal | undefined {
  const host = req.headers.host ?? '';
  const name = URL.canParse(`http://${host}`) ? new URL(`http://${host}`).hostname : '';
  const bare = name.replace(/^\[|\]$/g, '');
  if (bare !== 'localhost' && isIP(bare) === 0 && (bare === '' || bare !== boundHost.toLowerCase()))
    return {
      status: 403,
      code: 'E_HTTP_HOST_REFUSED',
      message: 'This gateway answers only under localhost or its own address.',
    };
  const { origin } = req.headers;
  if (
    origin !== undefined &&
    (!URL.canParse(origin) || new URL(origin).host !== host.toLowerCase())
  )
    return {
      status: 403,
      code: 'E_HTTP_ORIGIN_REFUSED',
      message: 'A page of another site may not call this gateway.',
    };
  return undefined;
}

/** Whether a token that a request sent is the one of this gateway. */
export type TokenCheck = (sent: string) => boolean;

/**
 * Builds the check for the gateway token. On a mismatch the token is read again,
 * once: a second daemon that could not take the port has replaced the file, and
 * every client now reads the new one.
 *
 * @param token - The token this gateway started with.
 * @param reread - Reads the stored token.
 * @returns The check, in constant time for a token of any length.
 */
export function createTokenCheck(token: string, reread?: () => string | undefined): TokenCheck {
  let current = token;
  const matches = (sent: string): boolean => timingSafeEqual(digest(sent), digest(current));
  return (sent) => {
    if (matches(sent)) return true;
    current = reread?.() || current;
    return matches(sent);
  };
}

/**
 * Whether the request carries the gateway token.
 *
 * @param req - The inbound request.
 * @param accepts - The token check of this gateway.
 * @returns The refusal, or undefined when it may go on.
 */
export function refuseUnauthenticated(
  req: Pick<IncomingMessage, 'headers'>,
  accepts: TokenCheck,
): EdgeRefusal | undefined {
  const sent = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
  if (sent !== undefined && accepts(sent)) return undefined;
  return {
    status: 401,
    code: 'E_HTTP_UNAUTHENTICATED',
    // The first text is what a CLEO from before the token shows its user.
    message:
      sent === undefined
        ? 'This CLEO daemon answers only programs that send its token. Update CLEO on this machine and restart the daemon (cleo daemon serve). A script of your own must send "Authorization: Bearer <content of the file gateway.token in CLEO home>".'
        : 'The token does not match this CLEO daemon. Restart the daemon (cleo daemon serve); it writes a new token to the file gateway.token in CLEO home. A script of your own must then read that file again.',
  };
}

/** One spelling per folder, letter case included, or undefined when `find` gives none. */
const folder = (find: () => string): string | undefined => {
  try {
    return realpathSync.native(find());
  } catch {
    return undefined;
  }
};

/**
 * Whether the request means another project than the one this daemon works on,
 * which is the one the handlers get from {@link getProjectRoot}. A request that
 * names none goes on.
 *
 * @param req - The inbound request.
 * @returns The refusal, or undefined when it may go on.
 */
export function refuseOtherProject(req: Pick<IncomingMessage, 'headers'>): EdgeRefusal | undefined {
  const sent = req.headers[GATEWAY_PROJECT_HEADER];
  if (sent === undefined) return undefined;
  const own = folder(getProjectRoot);
  if (own !== undefined && own === folder(() => decodeURIComponent(String(sent)))) return undefined;
  return {
    status: 409,
    code: OTHER_PROJECT_CODE,
    message: `This CLEO daemon (process ${process.pid}) works on ${own ?? 'no project'}. Start one in the project you mean (cleo daemon serve).`,
  };
}
