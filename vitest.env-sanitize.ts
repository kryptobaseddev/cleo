/**
 * Inherited CLEO_* environment sanitizer for test forks (T14856).
 *
 * A developer or agent shell often exports CLEO_* variables: the Mac mini's
 * agent shells export `CLEO_AGENT_ID` and `CLEO_SESSION_ID`. Inherited by a
 * local vitest run, they bind every test to a live session and agent, so
 * session-unbound tests failed only on that machine and 13 real CI failures on
 * PR #3110 passed locally. Tests must see the environment they set up, not the
 * caller's.
 *
 * {@link sanitizeInheritedCleoEnv} deletes every inherited `CLEO_*` variable
 * except the harness controls in {@link HARNESS_CLEO_ENV}, which CI and the
 * test scripts pass on purpose. A test that needs a CLEO_* value sets it in
 * its own body or `beforeEach`, after setup has run. Extra names can be kept
 * for one run with `CLEO_TEST_KEEP_ENV=NAME1,NAME2`.
 *
 * @task T14856
 */

/** Marker set once a fork's environment has been sanitized. */
export const CLEO_ENV_SANITIZED_MARKER = 'CLEO_TEST_ENV_SANITIZED';

/**
 * CLEO_* variables a test harness passes deliberately (workflows, package
 * scripts, vitest configs). Anything else that starts with `CLEO_` is the
 * caller's ambient state and is removed. `CLEO_TEST_*` is always kept.
 */
export const HARNESS_CLEO_ENV: ReadonlySet<string> = new Set([
  'CLEO_BIN',
  'CLEO_ERROR_REGISTRY',
  'CLEO_LINT_CHANGESET_DIR',
  'CLEO_LOCAL_INSTALL',
  'CLEO_MANIFEST',
  'CLEO_RUN_QUARANTINED',
  'CLEO_STARTUP_TRACE_OUT',
  'CLEO_STRICT_DOCS_DRIFT',
]);

/** Prefixes of harness variable families that are always kept. */
const HARNESS_PREFIXES = ['CLEO_TEST_', 'CLEO_PACKED_', 'CLEO_DRIZZLE_BASELINE_'];

/**
 * Remove inherited CLEO_* variables from `env`, once per process.
 *
 * @param env - the environment to sanitize (mutated). @defaultValue process.env
 * @returns the names removed (empty on a second call in the same fork).
 *
 * @example
 * ```ts
 * const env = { CLEO_AGENT_ID: 'cleo-dev', CLEO_TEST_MAX_WORKERS: '2' };
 * sanitizeInheritedCleoEnv(env); // ['CLEO_AGENT_ID']; CLEO_TEST_MAX_WORKERS stays
 * ```
 */
export function sanitizeInheritedCleoEnv(
  env: Record<string, string | undefined> = process.env,
): string[] {
  // A second run of the setup in the same fork must not undo the first run's
  // sandbox values (CLEO_HOME and friends are set right after this).
  if (env[CLEO_ENV_SANITIZED_MARKER] === '1') return [];
  const keep = new Set(
    (env.CLEO_TEST_KEEP_ENV ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean),
  );
  const removed: string[] = [];
  for (const name of Object.keys(env)) {
    if (!name.startsWith('CLEO_')) continue;
    if (HARNESS_CLEO_ENV.has(name) || keep.has(name)) continue;
    if (HARNESS_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    delete env[name];
    removed.push(name);
  }
  env[CLEO_ENV_SANITIZED_MARKER] = '1';
  return removed.sort();
}
