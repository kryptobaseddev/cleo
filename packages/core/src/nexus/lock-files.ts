/**
 * Names of the NEXUS pid lock files under `.cleo/` (T14014), in a module with
 * no runtime dependencies so readers such as `cleo doctor` (T14876) can find
 * the holders without loading the NEXUS pipeline.
 *
 * @module nexus/lock-files
 * @task T14876
 */

/** Lock file under `.cleo/`: one inline refresh at a time per project. */
export const INLINE_REFRESH_LOCK_FILE = 'nexus-inline-refresh.lock';

/** Lock file under `.cleo/`; holds the pid of the running reindex. */
export const REINDEX_ON_MERGE_LOCK_FILE = 'nexus-reindex.lock';
