/**
 * The CLEO plugin's settings (T14451), declared in `contributes.settings` and
 * read through Orca's `settings:own` API.
 *
 * Orca validates a value against its declared type and bounds before storing
 * it; this module still checks what it reads, so a value written by an older
 * plugin version, or by hand, can never become an argv or a timer it should
 * not be.
 */

import { isAbsolute } from 'node:path';
import { isRecord } from './cleo-cli.ts';

/** What the worker runs with. */
export type PluginSettings = {
  /** The `cleo` executable: a bare name looked up on `PATH`, or an absolute path. */
  cleoPath: string;
  /** Seconds between the worker's polls of the focused project. */
  pollSeconds: number;
};

/** Shortest poll interval, in seconds; also the manifest's `minimum`. */
export const MIN_POLL_SECONDS = 10;

/** Longest poll interval, in seconds; also the manifest's `maximum`. */
export const MAX_POLL_SECONDS = 600;

/** The values a setting the person never changed reads as; the manifest declares the same. */
export const DEFAULT_SETTINGS: PluginSettings = { cleoPath: 'cleo', pollSeconds: 30 };

/**
 * Whether a value may name the `cleo` executable: one line of at most 1024
 * characters, either a bare command name or an absolute path. A relative path
 * would resolve against whichever workspace a read runs in.
 *
 * @param value - The `cleoPath` setting as stored.
 */
export function isCleoPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const path = value.trim();
  if (path === '' || path !== value || path.length > 1024 || /[\0\r\n]/.test(path)) return false;
  return isAbsolute(path) || !/[\\/]/.test(path);
}

/**
 * Reads the stored settings, falling back to the default for any value that
 * is missing or not one the plugin accepts.
 *
 * @param raw - What `settings.get()` answered.
 */
export function parseSettings(raw: unknown): PluginSettings {
  const stored = isRecord(raw) ? raw : {};
  const cleoPath = isCleoPath(stored['cleoPath']) ? stored['cleoPath'] : DEFAULT_SETTINGS.cleoPath;
  const poll = stored['pollSeconds'];
  const pollSeconds =
    typeof poll === 'number' &&
    Number.isInteger(poll) &&
    poll >= MIN_POLL_SECONDS &&
    poll <= MAX_POLL_SECONDS
      ? poll
      : DEFAULT_SETTINGS.pollSeconds;
  return { cleoPath, pollSeconds };
}
