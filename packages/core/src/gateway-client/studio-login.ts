/**
 * How a browser proves to CLEO Studio that it belongs to the user who started it.
 *
 * Studio holds the gateway token, so it must not answer other local users. The
 * CLI and Studio share `studio.key` in CLEO home. `cleo web open` signs a login
 * key with it; Studio takes that key once and gives the browser a cookie.
 *
 * @task T16144
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { getCleoHome } from '../paths.js';
import { ensureSecret, readSecret } from './token.js';

/** How long a login key may be used, in ms. */
const LOGIN_KEY_LIFE_MS = 60_000;

/** How long a browser stays signed in, in ms. */
const SESSION_LIFE_MS = 12 * 60 * 60_000;

/** The path on Studio that takes a login key. */
export const STUDIO_LOGIN_PATH = '/login';

/** Path of the secret that the CLI and Studio share. */
export const studioKeyPath = (): string => join(getCleoHome(), 'studio.key');

const sign = (secret: string, text: string): string =>
  createHmac('sha256', secret).update(text).digest('base64url');

function same(a: string, b: string): boolean {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * A Studio address that signs in the browser that opens it, once, within a minute.
 *
 * @param origin - Origin of the running Studio, such as `http://127.0.0.1:3456`.
 * @returns The login URL.
 * @throws {Error} When CLEO home cannot be written.
 */
export function createStudioLoginUrl(origin: string): string {
  const claim = `${Date.now()}.${randomBytes(16).toString('base64url')}`;
  const key = `${claim}.${sign(ensureSecret(studioKeyPath()), `login:${claim}`)}`;
  return `${origin}${STUDIO_LOGIN_PATH}?key=${key}`;
}

/** Keys used in this process, each with the moment it expires. */
const used = new Map<string, number>();
/** A key made before this process began may have been used with the one before it. */
const startedAt = Date.now();
/** Part of every session of this process, so a restart of Studio ends them all. */
const processId = randomBytes(16).toString('base64url');

/**
 * Takes a login key. The second use of a key is refused.
 *
 * @param key - The key from the login URL.
 * @returns The value of the session cookie, or undefined when the key is no good.
 */
export function redeemStudioLoginKey(key: string): string | undefined {
  const secret = readSecret(studioKeyPath());
  const [, claim, made, signature] = /^((\d{1,15})\.[\w-]{22})\.([\w-]{43})$/.exec(key) ?? [];
  if (secret === undefined || claim === undefined || made === undefined || signature === undefined)
    return undefined;
  if (!same(signature, sign(secret, `login:${claim}`))) return undefined;
  const now = Date.now();
  const madeAt = Number(made);
  if (madeAt < startedAt || madeAt > now || now - madeAt > LOGIN_KEY_LIFE_MS) return undefined;
  for (const [old, expires] of used) if (expires < now) used.delete(old);
  if (used.has(claim)) return undefined;
  used.set(claim, madeAt + LOGIN_KEY_LIFE_MS);
  const session = `${processId}.${now}`;
  return `${session}.${sign(secret, `session:${session}`)}`;
}

/**
 * Whether this process gave out a session cookie in the last 12 hours. A restart
 * of Studio, or deleting `studio.key`, signs every browser out.
 *
 * @param value - The value of the cookie.
 * @returns True for a signed-in browser.
 */
export function isStudioSession(value: string | undefined): boolean {
  const secret = readSecret(studioKeyPath());
  const [, session, made, signature] =
    /^([\w-]{22}\.(\d{1,15}))\.([\w-]{43})$/.exec(value ?? '') ?? [];
  if (secret === undefined || session === undefined || signature === undefined) return false;
  const age = Date.now() - Number(made);
  return (
    same(signature, sign(secret, `session:${session}`)) &&
    session.startsWith(`${processId}.`) &&
    age >= 0 &&
    age <= SESSION_LIFE_MS
  );
}
