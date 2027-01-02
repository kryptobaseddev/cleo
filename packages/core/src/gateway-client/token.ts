/**
 * The local token that every request to the HTTP gateway must carry.
 *
 * `cleo daemon serve` creates a new one in CLEO home at every start, readable by its
 * owner only.
 * A program of the same user reads the file; another user, or a web page that
 * reaches the loopback port, cannot.
 *
 * Kept out of `./index.ts`, which a browser bundle may import.
 *
 * @task T16144
 */

import { randomBytes } from 'node:crypto';
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { getCleoHome } from '../paths.js';

/** 32 random bytes in base64url. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** Path of the token file. */
export const gatewayTokenPath = (): string => join(getCleoHome(), 'gateway.token');

/**
 * The secret in a file of CLEO home, or undefined when there is none that only
 * its owner can read.
 *
 * @param path - The secret file.
 * @returns The secret.
 */
export function readSecret(path: string): string | undefined {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return undefined;
    // Windows has no such mode bits; the profile directory protects the file there.
    if (process.platform !== 'win32') {
      if ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) return undefined;
    }
    const secret = readFileSync(path, 'utf8').trim();
    return TOKEN.test(secret) ? secret : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Puts a file that only its owner can read at `path`. It is complete and
 * private before it gets its name.
 *
 * @param path - Where the file goes.
 * @param content - What it holds.
 * @param keep - When given and true at that moment, a file already there stays.
 * @throws {Error} When the directory cannot be written.
 */
export function writePrivateFile(path: string, content: string, keep?: () => boolean): void {
  mkdirSync(dirname(path), { recursive: true });
  const draft = `${path}.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(draft, content, { mode: 0o600, flag: 'wx' });
  try {
    if (keep === undefined) {
      renameSync(draft, path);
      return;
    }
    try {
      linkSync(draft, path);
    } catch {
      // Another process may have created a good one at the same moment. Anything else is replaced.
      if (!keep()) renameSync(draft, path);
    }
  } finally {
    rmSync(draft, { force: true });
  }
}

const newSecret = (): string => `${randomBytes(32).toString('base64url')}\n`;

/** Reads back what was just written, so that a caller never goes on without it. */
function written(path: string): string {
  const secret = readSecret(path);
  // @sync-invariant none:local-only a local file, never a synced row
  if (secret === undefined) throw new Error(`Cannot create a private file at ${path}.`);
  return secret;
}

/**
 * The secret in a file of CLEO home, created when there is none. A file that
 * others can read is replaced, because its secret may already be known.
 *
 * @param path - The secret file.
 * @returns The secret.
 * @throws {Error} When CLEO home cannot be written.
 */
export function ensureSecret(path: string): string {
  const existing = readSecret(path);
  if (existing !== undefined) return existing;
  writePrivateFile(path, newSecret(), () => readSecret(path) !== undefined);
  return written(path);
}

/**
 * The gateway token, or undefined when there is none that only its owner can read.
 *
 * @returns The token of this CLEO home.
 */
export const readGatewayToken = (): string | undefined => readSecret(gatewayTokenPath());

/**
 * A new gateway token in place of the old one. `cleo daemon serve` calls it at
 * every start: a client may have sent the old one to a program that took the
 * port while no daemon was running.
 *
 * @returns The new token.
 * @throws {Error} When CLEO home cannot be written.
 */
export function renewGatewayToken(): string {
  writePrivateFile(gatewayTokenPath(), newSecret());
  return written(gatewayTokenPath());
}

/** Names the project a caller means, percent-encoded. A daemon of another one refuses the call. */
export const GATEWAY_PROJECT_HEADER = 'x-cleo-project';

/**
 * Request headers for a gateway at `baseUrl`. They go to this machine only:
 * `CLEO_GATEWAY_URL` may name another host.
 *
 * @param baseUrl - Base URL of the gateway.
 * @param projectRoot - The project the caller means, when it is not simply the one of the daemon.
 * @returns An `Authorization` header and the project, or nothing.
 */
export function gatewayAuthHeaders(baseUrl: string, projectRoot?: string): Record<string, string> {
  if (!URL.canParse(baseUrl)) return {};
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(baseUrl).hostname)) return {};
  const token = readGatewayToken();
  return {
    ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    ...(projectRoot === undefined
      ? {}
      : { [GATEWAY_PROJECT_HEADER]: encodeURIComponent(projectRoot) }),
  };
}
