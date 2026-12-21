/**
 * Out-of-band async context for T15381 owner caller credentials (T15383).
 *
 * Owner passwords and session auth tokens MUST NEVER travel inside CQRS
 * dispatch `params`, because the dispatch audit middleware serializes params
 * into `tasks_audit_log.details_json` (which syncs). Instead, the CLI wraps
 * `dispatchFromCli` in {@link withOwnerCaller} and core reads the ambient
 * handle via {@link getAmbientOwnerCaller}.
 *
 * @module core/security/owner-caller-context
 * @task T15383
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { OwnerCaller } from './override-cap-setting.js';

const ownerCallerStorage = new AsyncLocalStorage<OwnerCaller>();

/**
 * Run `fn` with `caller` bound out-of-band in async context (never serialized
 * into dispatch params, Pino logs, or `tasks_audit_log`).
 *
 * @param caller - T15381 owner caller credentials (password + bound session).
 * @param fn - Async callback executed with `caller` active.
 * @returns Result of `fn`.
 * @task T15383
 */
export function withOwnerCaller<T>(caller: OwnerCaller, fn: () => Promise<T>): Promise<T> {
  return ownerCallerStorage.run(caller, fn);
}

/**
 * Return the active out-of-band T15381 {@link OwnerCaller} for the current
 * async execution context, or `undefined` when none is bound.
 *
 * @returns Ambient owner caller, or `undefined`.
 * @task T15383
 */
export function getAmbientOwnerCaller(): OwnerCaller | undefined {
  return ownerCallerStorage.getStore();
}
