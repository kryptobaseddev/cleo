/**
 * The actor of a local write: who wrote it and which command (T13229;
 * journal spec §2.6 `LedgerActor`, §3.6.6).
 *
 * A local write frame records its actor, and the sealer copies it onto the
 * sealed transaction (`actor`). The typed merge rules decide on the
 * transaction's `actor.op`: a reopen, restore, uncancel or unarchive may
 * leave a terminal task status or lower a pipeline stage only when its
 * transaction names the command. A frame with no actor reaches every other
 * replica as a plain write, and they void the reopen as a typed-rule
 * conflict.
 *
 * The dispatcher runs every mutate operation inside
 * {@link runWithWriteActor} (`op` = `<domain>.<operation>`); the data
 * accessor reads {@link currentWriteActorJson} when it opens a write frame.
 * The context is async-local, so concurrent operations on one process never
 * see each other's actor. Work an operation defers (a timer, a fire-and-forget
 * promise) inherits its actor too, as async context does; that is intended
 * for a command's own cascade, and a deferred writer that is not part of the
 * command should run inside its own {@link runWithWriteActor}.
 *
 * @module store/sync/write-actor
 * @task T13229
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { TaskStatus } from '@cleocode/contracts';
import type { LedgerActor } from '@cleocode/contracts/ledger';
import { canonicalJson } from './sealer-values.js';

const actorScope = new AsyncLocalStorage<LedgerActor>();
const importScope = new AsyncLocalStorage<true>();

/**
 * Run `fn` with `actor` as the actor of every local write frame it opens.
 *
 * @param actor - The writer: its command (`op`, e.g. `tasks.restore`), session and agent.
 * @param fn - The operation.
 * @returns What `fn` returned.
 *
 * @example
 * ```ts
 * await runWithWriteActor({ op: 'tasks.restore', session }, () => restoreTask(id));
 * ```
 */
export function runWithWriteActor<T>(actor: LedgerActor, fn: () => T): T {
  return actorScope.run(actor, fn);
}

/**
 * Run `fn` with `op` as the write actor's command, keeping the session and
 * agent of the enclosing actor. Core's own leave entry points (reopen,
 * restore, unarchive) call it, so a write made through the SDK, Studio or a
 * daemon host names its domain command exactly as one dispatched from the
 * CLI does: the leave semantics follow the domain op, not the transport.
 *
 * @param op - The domain command, e.g. `tasks.reopen`.
 * @param fn - The operation.
 * @returns What `fn` returned.
 */
export function runWithWriteActorOp<T>(op: string, fn: () => T): T {
  return actorScope.run({ ...(actorScope.getStore() ?? {}), op }, fn);
}

/**
 * Run `fn`, a write that takes tasks back to open work, under the name of the
 * command that does that. A merge lets a task leave a terminal status only by
 * such a name: under any other, every device puts the task back (T16357).
 *
 * Call it around the outermost transaction, since a frame's actor is read when
 * that opens, and pass only tasks the write really reopens: naming a write that
 * reopens nothing would let a stale `pending` pass as a reopen.
 *
 * @param from - The status each reopened task has now; when none is terminal,
 *   the write keeps its own name.
 * @param fn - The write.
 * @returns What `fn` returned.
 *
 * @example
 * ```ts
 * await runAsReopen(doneAncestors.map((t) => t.status), () => accessor.transaction(write));
 * ```
 */
export function runAsReopen<T>(from: readonly TaskStatus[], fn: () => T): T {
  if (from.includes('done')) return runWithWriteActorOp('tasks.reopen', fn);
  if (from.includes('cancelled')) return runWithWriteActorOp('tasks.restore', fn);
  if (from.includes('archived')) return runWithWriteActorOp('tasks.unarchive', fn);
  return fn();
}

/**
 * Run `fn`, a write of many rows from outside this store, as an import. A server
 * decides an import row by row: one row it refuses stays back alone, where an
 * ordinary transaction is refused as a whole (T16541).
 *
 * Call it around the outermost transaction only, as {@link runAsReopen}.
 *
 * @param fn - The write.
 * @returns What `fn` returned.
 *
 * @example
 * ```ts
 * await runAsImport(() => accessor.transaction(writeAll));
 * ```
 */
export function runAsImport<T>(fn: () => T): T {
  return importScope.run(true, fn);
}

/** The kind of a frame that opens now: `import` inside {@link runAsImport}, else `write`. */
export function currentWriteFrameKind(): 'write' | 'import' {
  return importScope.getStore() ? 'import' : 'write';
}

/**
 * The current write actor as the canonical JSON a frame stores, or null
 * outside {@link runWithWriteActor}.
 *
 * @returns The actor JSON, or null.
 */
export function currentWriteActorJson(): string | null {
  const actor = actorScope.getStore();
  return actor ? canonicalJson(actor) : null;
}

/**
 * The agent of the current write actor, or undefined outside
 * {@link runWithWriteActor} or when the actor names none.
 *
 * @returns The agent handle, or undefined.
 */
export function currentWriteActorAgent(): string | undefined {
  return actorScope.getStore()?.agent;
}

/**
 * Resolve the actor an audit row records (T14869).
 *
 * Audit rows used `process.env.CLEO_AGENT_ID ?? 'cleo'`, so an agent that
 * reaches its session through its harness, terminal or worktree binding (no
 * env) was recorded as `cleo`. The write-actor middleware names the bound
 * session's agent on every mutate operation, so the order is: explicit
 * `CLEO_AGENT_ID`, then the bound session's agent, then `cleo`. It lives here,
 * not in its own module, so callers on the CLI startup path load no extra
 * module (gate 39).
 *
 * @returns `CLEO_AGENT_ID`, else the bound session's agent handle, else `cleo`.
 */
export function resolveAuditActor(): string {
  const env = process.env['CLEO_AGENT_ID'];
  if (env !== undefined && env !== '') return env;
  return currentWriteActorAgent() ?? 'cleo';
}
