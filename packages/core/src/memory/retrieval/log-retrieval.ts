import type { DatabaseSync } from 'node:sqlite';
import type { BrainCompactHit } from '@cleocode/contracts/memory/search.js';

/**
 * How long a retrieval-log write waits for the write lock (T14202). Past it
 * the row is dropped, never queued or retried: a search (and the CLI's exit,
 * which settles this background write) never waits on another writer.
 */
export const RETRIEVAL_LOG_BUSY_TIMEOUT_MS = 250;

/**
 * Log a retrieval event to brain_retrieval_log for co-retrieval analysis.
 *
 * Creates the table on first use if it doesn't exist (self-healing).
 * Best-effort: errors are swallowed. When another writer holds the store past
 * {@link RETRIEVAL_LOG_BUSY_TIMEOUT_MS}, the row is dropped with a debug log
 * line (T14202).
 *
 * @param projectRoot - Project root directory
 * @param query - The search query or fetch IDs
 * @param entryIds - Array of entry IDs returned in this retrieval
 * @param source - Retrieval source ('find', 'fetch', 'hybrid', 'timeline', 'budget')
 * @param tokensUsed - Estimated tokens consumed (optional)
 * @param sessionId - Session ID for grouping retrievals by session (optional, soft FK to tasks.db)
 */
export async function logRetrieval(
  projectRoot: string,
  query: string,
  entryIds: string[],
  source: string,
  tokensUsed?: number,
  sessionId?: string,
): Promise<void> {
  if (entryIds.length === 0) return;

  const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  if (!nativeDb) return;

  // Self-healing: create table if not exists (includes session_id column)
  const createSql =
    'CREATE TABLE IF NOT EXISTS brain_retrieval_log (' +
    'id INTEGER PRIMARY KEY AUTOINCREMENT,' +
    'query TEXT NOT NULL,' +
    'entry_ids TEXT NOT NULL,' +
    'entry_count INTEGER NOT NULL,' +
    'source TEXT NOT NULL,' +
    'tokens_used INTEGER,' +
    'session_id TEXT,' +
    "created_at TEXT NOT NULL DEFAULT (datetime('now'))" +
    ')';
  // Synchronous between the two PRAGMAs: no other work on this connection
  // runs under the short timeout.
  let dropped: Error | null = null;
  let prior: number | undefined;
  try {
    prior = (nativeDb.prepare('PRAGMA busy_timeout').get() as { timeout?: number } | undefined)
      ?.timeout;
    nativeDb.exec(`PRAGMA busy_timeout = ${RETRIEVAL_LOG_BUSY_TIMEOUT_MS}`);
    nativeDb.prepare(createSql).run();
    writeRetrievalRow(nativeDb, query, entryIds, source, tokensUsed, sessionId);
  } catch (err) {
    dropped = err instanceof Error ? err : new Error(String(err));
  } finally {
    if (typeof prior === 'number') nativeDb.exec(`PRAGMA busy_timeout = ${prior}`);
  }
  if (dropped !== null) {
    const { getLogger } = await import('../../logger.js');
    getLogger('retrieval-log').debug(
      { err: dropped, source, entryCount: entryIds.length },
      'retrieval log row dropped (store busy or unwritable)',
    );
  }
}

function writeRetrievalRow(
  nativeDb: DatabaseSync,
  query: string,
  entryIds: string[],
  source: string,
  tokensUsed?: number,
  sessionId?: string,
) {
  return nativeDb
    .prepare(
      'INSERT INTO brain_retrieval_log (query, entry_ids, entry_count, source, tokens_used, session_id) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(
      query,
      JSON.stringify(entryIds),
      entryIds.length,
      source,
      tokensUsed ?? null,
      sessionId ?? null,
    );
}

/**
 * Record only emitted owner hits, without sharing private search text.
 * @param root - Project issuing the read.
 * @param source - Operation returning the records.
 * @param hits - Final ranked results after truncation.
 * @returns Visible telemetry status when an owner record was returned.
 * @internal
 */
export async function logGlobalRetrieval(
  root: string,
  source: 'find' | 'fetch',
  hits: readonly Pick<BrainCompactHit, 'id' | 'scope'>[],
) {
  const ids = [...new Set(hits.filter((h) => h.scope === 'global').map((h) => h.id))];
  if (!ids.length) return {};
  try {
    const { readUsageProject } = await import('../quality-feedback.js');
    const identity = readUsageProject(root);
    if (!identity) return { globalRetrieval: 'unrecorded' };
    const { inGlobalCaptureFrame } = await import('../../store/memory-accessor.js');
    await inGlobalCaptureFrame((db) => {
      if (readUsageProject(root)?.projectId !== identity.projectId) {
        // @sync-invariant none:local-only a change of store owner invalidates source telemetry
        throw new Error('The project identity changed before logging retrieval.');
      }
      const written = writeRetrievalRow(db, 'project:' + identity.projectId, ids, source);
      if (Number(written.changes) !== 1) {
        // @sync-invariant none:local-only report missing telemetry when the local insert was ignored
        throw new Error('Retrieval log insert was ignored.');
      }
    }, RETRIEVAL_LOG_BUSY_TIMEOUT_MS);
    return { globalRetrieval: 'recorded' };
  } catch {
    return { globalRetrieval: 'unrecorded' };
  }
}
