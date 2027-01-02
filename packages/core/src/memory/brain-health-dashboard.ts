/**
 * Brain health dashboard — operator-facing status report for brain.db.
 *
 * Aggregates 8 named health flags for `cleo doctor brain`. Each flag includes
 * a count, status (ok/warn/fail), and a remediation hint pointing to the
 * relevant BBTT W-task.
 *
 * Read-only: MUST NOT write to brain.db or any persistent store.
 *
 * @module memory/brain-health-dashboard
 * @task T1908 (BBTT-W2-4)
 */

import { getBrainDb, getBrainNativeDb } from '../store/memory-sqlite.js';
import { toIsoUtc } from './brain-dates.js';
import { getDreamStatus } from './dream-cycle.js';
import { memoryEligibilityClause } from './eligibility.js';

/** Health flag severity. */
export type HealthFlagStatus = 'ok' | 'warn' | 'fail';

/** A single named health flag in the dashboard. */
export interface HealthFlag {
  /** Short flag name (matches BBTT W-task reference). */
  name: string;
  /** Status level. */
  status: HealthFlagStatus;
  /** Numeric value (count, ratio %, etc.) for the underlying metric. */
  value: number;
  /** Human-readable description of what the flag measures. */
  description: string;
  /** Remediation hint — which BBTT W-task to consult. */
  remediationHint: string;
  /** True when this flag is P0 (triggers exit code 1 in `cleo doctor brain`). */
  isP0: boolean;
}

/** Full brain health dashboard result. */
export interface BrainHealthDashboard {
  /** All health flags. */
  flags: HealthFlag[];
  /** Total brain_observations row count. */
  totalObservations: number;
  /** True if any P0 flag is in `fail` state. */
  hasP0Failure: boolean;
  /** ISO timestamp of report generation. */
  generatedAt: string;
}

/**
 * Compute the brain health dashboard by running read-only queries against brain.db.
 *
 * Returns a structured report with 8 named flags. Callers should check
 * `hasP0Failure` and exit with code 1 when true.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 *
 * @task T1908
 */
export async function computeBrainHealthDashboard(
  projectRoot: string,
): Promise<BrainHealthDashboard> {
  const flags: HealthFlag[] = [];
  let totalObservations = 0;

  try {
    // Initialise the brain DB so getBrainNativeDb() is populated.
    await getBrainDb(projectRoot);
    const ndb = getBrainNativeDb(projectRoot);
    if (!ndb) throw new Error('brain.db not initialised');

    // 1. Row counts
    const obsCount = rawCount(ndb, 'brain_observations');
    const decCount = rawCount(ndb, 'brain_decisions');
    const patCount = rawCount(ndb, 'brain_patterns');
    const lrnCount = rawCount(ndb, 'brain_learnings');
    totalObservations = obsCount;

    flags.push({
      name: 'row-counts',
      status: obsCount > 0 ? 'ok' : 'warn',
      value: obsCount,
      description: `brain_observations=${obsCount} decisions=${decCount} patterns=${patCount} learnings=${lrnCount}`,
      remediationHint: 'Run `cleo memory observe` to populate brain entries (BBTT-W2)',
      isP0: false,
    });

    // 2. Dedup ratio (duplicate content hash %)
    const dupCount = rawDuplicateCount(ndb);
    const dupRatio = obsCount > 0 ? Math.round((dupCount / obsCount) * 100) : 0;
    flags.push({
      name: 'dedup-ratio',
      status: dupRatio > 20 ? 'fail' : dupRatio > 5 ? 'warn' : 'ok',
      value: dupRatio,
      description: `${dupCount} duplicate content hashes (${dupRatio}% of observations)`,
      remediationHint:
        'Run `cleo backup add`, then `cleo memory consolidate --apply`, or see BBTT-W1-2 (T1896)',
      isP0: dupRatio > 20,
    });

    // 3. Last consolidation age (days since most recent consolidation event)
    // The columns this and four more flags once asked for are in no store, so until T16914 they
    // said "none" and "0" whatever the store held.
    const { lastConsolidatedAt, lastTickAt } = await getDreamStatus(projectRoot);
    const hoursSince = (at: string | null): number | null =>
      at === null ? null : Math.round((Date.now() - Date.parse(toIsoUtc(at))) / 3_600_000);
    const consolidationHours = hoursSince(lastConsolidatedAt);
    const lastConsolidationDays =
      consolidationHours === null ? null : Math.round(consolidationHours / 24);
    flags.push({
      name: 'last-consolidation',
      status: lastConsolidationDays === null ? 'warn' : lastConsolidationDays > 7 ? 'warn' : 'ok',
      value: lastConsolidationDays ?? -1,
      description:
        lastConsolidationDays === null
          ? 'No consolidation events recorded'
          : `Last consolidation: ${lastConsolidationDays}d ago`,
      remediationHint:
        'Run `cleo backup add`, then `cleo memory dream --apply` to consolidate (BBTT-W2-3, T1904)',
      isP0: false,
    });

    // 4. Recency violations (observations older than 30d with no retrieval)
    const staleCount = rawStaleCount(ndb, 30);
    flags.push({
      name: 'recency-violations',
      // Old and never found is a hint, not a fault: a large store has thousands of them.
      status: staleCount > 20 ? 'warn' : 'ok',
      value: staleCount,
      description: `${staleCount} observations older than 30d with zero retrieval`,
      remediationHint: 'See BBTT-W1-3 BriefingFieldContract (T1905) + memory purge',
      isP0: false,
    });

    // 5. Learnings ratio (learnings / observations %)
    const lrnRatio = obsCount > 0 ? Math.round((lrnCount / obsCount) * 100) : 0;
    flags.push({
      name: 'learnings-ratio',
      status: lrnRatio < 1 ? 'warn' : 'ok',
      value: lrnRatio,
      description: `${lrnCount} learnings for ${obsCount} observations (${lrnRatio}%)`,
      remediationHint: 'See BBTT-W3-5 auto-extract repair (T1903)',
      isP0: false,
    });

    // 6. Pattern bloat (patterns > 500 is a warning)
    flags.push({
      name: 'pattern-bloat',
      status: patCount > 1000 ? 'fail' : patCount > 500 ? 'warn' : 'ok',
      value: patCount,
      description: `${patCount} patterns in brain_patterns`,
      remediationHint: 'See BBTT-W1-2 pattern dedup at consolidation time (T1896)',
      isP0: false,
    });

    // 7. Fixture pollution (live observations that test code wrote: origin='test')
    const fixtureCount = count(
      ndb,
      `SELECT COUNT(*) AS c FROM main.brain_observations
       WHERE origin = 'test'${memoryEligibilityClause('observations')}`,
    );
    flags.push({
      name: 'fixture-pollution',
      status: fixtureCount > 0 ? 'fail' : 'ok',
      value: fixtureCount,
      description: `${fixtureCount} brain_observations with origin='test'`,
      remediationHint: 'See BBTT-W3-3 scan-test-fixtures-in-prod (T1909)',
      isP0: fixtureCount > 0,
    });

    // 8. Daemon liveness (last tick of the background loop < 24h)
    const daemonAge = hoursSince(lastTickAt);
    flags.push({
      name: 'daemon-liveness',
      status: daemonAge === null ? 'warn' : daemonAge > 24 ? 'warn' : 'ok',
      value: daemonAge ?? -1,
      description:
        daemonAge === null
          ? 'No tick of the background loop recorded'
          : `Background loop last ticked ${daemonAge}h ago`,
      remediationHint: 'See BBTT-W2-1 `cleo memory dream --status` (T1895)',
      isP0: false,
    });
  } catch (err) {
    // The store is unavailable or refused a query: say which, and never report zeros.
    flags.push({
      name: 'brain-db-unavailable',
      status: 'fail',
      value: 0,
      description: `The memory store could not be read: ${err instanceof Error ? err.message : String(err)}`,
      remediationHint: 'Run `cleo init` or check .cleo/ directory permissions',
      isP0: true,
    });
  }

  const hasP0Failure = flags.some((f) => f.isP0 && f.status === 'fail');

  return {
    flags,
    totalObservations,
    hasP0Failure,
    generatedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Private synchronous raw-query helpers (DatabaseSync, read-only)
// ---------------------------------------------------------------------------

type NativeDb = NonNullable<ReturnType<typeof getBrainNativeDb>>;

function count(ndb: NativeDb, sql: string): number {
  return Number(ndb.prepare(sql).get()?.c ?? 0);
}

const rawCount = (ndb: NativeDb, table: string): number =>
  count(ndb, `SELECT COUNT(*) AS c FROM main.${table}`);

/** Live observations whose text another live one holds as well. */
function rawDuplicateCount(ndb: NativeDb): number {
  return count(
    ndb,
    `SELECT COUNT(*) AS c FROM (
       SELECT 1 FROM main.brain_observations
       WHERE content_hash IS NOT NULL${memoryEligibilityClause('observations')}
       GROUP BY content_hash HAVING COUNT(*) > 1)`,
  );
}

/** Live observations older than so many days that no search has ever returned. */
function rawStaleCount(ndb: NativeDb, maxAgeDays: number): number {
  return count(
    ndb,
    `SELECT COUNT(*) AS c FROM main.brain_observations
     WHERE julianday(created_at) < julianday('now') - ${maxAgeDays}
       AND COALESCE(citation_count, 0) = 0${memoryEligibilityClause('observations')}`,
  );
}
