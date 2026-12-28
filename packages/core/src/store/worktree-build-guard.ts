/**
 * Worktree-build schema-write guard (T12687).
 *
 * A CLI built inside a linked git worktree carries that branch's UNRELEASED
 * migrations and schema code. Path resolution maps a worktree to its parent
 * project's store (T12460), so running that build — `cleo check arch`, an
 * unsandboxed CLI test, a reviewer trying a PR build — changed the schema of
 * the LIVE main-checkout store. Incident 2026-09-29: cleo-nexus's slice-2
 * build wrote `__drizzle_migrations` row 114 into the live cleocode store; the
 * released CLI then deleted the unknown row as an orphan and the next slice-2
 * open re-ran `ADD COLUMN` and failed.
 *
 * ## One decision per store, enforced on the handle
 *
 * {@link schemaWriteRefusal} decides, once per store path, whether this build
 * may change that store's schema. When it may not,
 * {@link installSchemaWriteGuard} installs a SQLite authorizer on the handle
 * that DENIES every schema change — `ALTER`, `DROP`, and any `CREATE` of an
 * object that does not already exist (a `CREATE … IF NOT EXISTS` of an
 * existing object is a no-op and stays allowed). That covers every DDL site
 * at once — drizzle migrations, `ensureColumns`, raw `ALTER`s, table
 * rebuilds, twin collapse, exodus — including sites added later. Migration
 * sites additionally fail fast with {@link WorktreeBuildSchemaError} when the
 * build has pending migrations: the store would not match what this build
 * reads, so it refuses rather than failing later with `no such column`.
 *
 * ## Who is a dev build
 *
 * The build stamp `dist/build-provenance.json` (written at build time) names
 * the linked worktree the build was made in, or null for a main checkout / CI
 * clone — how released packages are built. The stamp travels with the build,
 * so an `npm pack`ed worktree build installed globally, or a `dist` copied
 * outside any checkout, is still recognised. Without a stamp (running from
 * source), the running file's own location decides, and a path under
 * `node_modules` counts as installed.
 *
 * Allowed without an opt-in: stores inside the build's own worktree, and the
 * test harness's fixtures (under `VITEST`, a store below `os.tmpdir()` — the
 * fork sandbox; or a store below a {@link TEST_SANDBOX_MARKER} for CLI
 * children a test spawns). `VITEST` alone is NOT an exemption: a test that
 * reaches a real checkout's store is refused (T12737). Outside the harness a
 * temp directory alone is not one either for a worktree build — a project
 * cloned under `/tmp` is a real store.
 *
 * ## Candidate builds (T16107)
 *
 * A build made in a main checkout or a CI clone is not a release either. Only
 * the release workflow stamps `release: true`; every other build may change
 * the schema of stores below a temp root only. GitHub Actions runners are
 * disposable, so candidate builds are not limited there.
 *
 * ## The opt-in
 *
 * `CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS=1` covers stores below a temp root.
 * Any other store must be named by its path, so that a variable set for a test
 * cannot open whatever store the working directory happens to lead to. Naming a
 * store also covers the working copies CLEO makes of it: files in the CLEO
 * scratch root, and a copy marked with {@link markStoreCopy}.
 *
 * @task T12687
 * @task T16107
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { getCleoHome, getCleoScratchRoot } from '@cleocode/paths';
import type { MigrationMeta } from 'drizzle-orm/migrator';
import { CleoError } from '../errors.js';
import { isGitLinkedCheckout } from '../project-scope.js';

/**
 * Opt-in that lets an unreleased build change a store's schema: `1` for stores
 * below a temp root, or a path-delimited list of store files (or the folders
 * directly holding them) for any other store.
 */
export const ALLOW_WORKTREE_BUILD_MIGRATIONS_ENV = 'CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS';

/**
 * File the test harness (`vitest.setup.ts`) writes at the root of each fork's
 * sandbox. A store below it is a fixture — including one opened by a CLI child
 * process the test spawned: such a child carries `VITEST` only when the test
 * passes its own environment through, and many build an explicit `env`.
 * A marker inside a git checkout is ignored: the sandbox is never in one, so a
 * marker there was committed or planted in a real project.
 */
export const TEST_SANDBOX_MARKER = '.cleo-test-sandbox';

/** Error code of {@link WorktreeBuildSchemaError}. */
export const E_WORKTREE_BUILD_SCHEMA = 'E_WORKTREE_BUILD_SCHEMA';

/** Build stamp written by `scripts/write-build-provenance.mjs`. */
export interface BuildProvenance {
  /**
   * Linked worktree the build was made in, or null (main checkout / CI clone).
   * Absent when git could not tell at build time — the guard then decides from
   * the build's path instead of trusting the stamp.
   */
  linkedWorktree?: string | null;
  /** True only for a build made by the release workflow (T16107). */
  release?: boolean;
  /** Commit the build was made from, when git could tell. */
  gitHead?: string | null;
}

/** Inputs of {@link schemaWriteRefusal}; defaults describe this process. */
export interface WorktreeBuildGuardOptions {
  /** A file of the running build. Defaults to this module. */
  codePath: string;
  /** The build stamp; `undefined` reads it from beside the build, `null` means none. */
  provenance: BuildProvenance | null | undefined;
  /** Environment consulted for the opt-in and the test harness. */
  env: NodeJS.ProcessEnv;
  /** Honour {@link TEST_SANDBOX_MARKER} (default true; guard tests turn it off). */
  honourTestSandbox: boolean;
  /**
   * Directories whose stores the test harness (`VITEST`) may migrate from a
   * worktree build. Defaults to `[os.tmpdir()]` — inside vitest, the fork
   * sandbox's temp directory. A store anywhere else (a real checkout's
   * `.cleo/cleo.db`) is refused even under `VITEST` (T12737).
   */
  fixtureRoots: readonly string[];
  /**
   * Folders whose stores a candidate build may migrate, and the reach of the
   * opt-in `1`. Defaults to the system temp folders and the CLEO scratch root.
   */
  tempRoots: readonly string[];
}

let overrides: Partial<WorktreeBuildGuardOptions> | null = null;
const decisions = new Map<string, string | null>();
/** Working copies made beside a store, each with the store it belongs to. */
const storeCopies = new Map<string, string>();

/**
 * Replace the guard's view of the running build (tests only: a test process
 * runs from source inside the harness, so it cannot be a dev build itself).
 *
 * @param next - Partial options, or null to restore the defaults.
 * @internal
 */
export function setWorktreeBuildGuardForTests(
  next: Partial<WorktreeBuildGuardOptions> | null,
): void {
  overrides = next;
  decisions.clear();
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Real path of a store file that may not exist yet (its folder decides then). */
function realStorePath(dbPath: string): string {
  if (existsSync(dbPath)) return realOrResolved(dbPath);
  const path = resolve(dbPath);
  return join(realOrResolved(dirname(path)), basename(path));
}

function isWithin(root: string, path: string): boolean {
  const local = relative(root, path);
  return local === '' || (!isAbsolute(local) && local !== '..' && !local.startsWith(`..${sep}`));
}

/** Whether `dir` or an ancestor is a git checkout (has `.git`). */
function insideGitCheckout(dir: string): boolean {
  let current = dir;
  for (;;) {
    if (existsSync(join(current, '.git'))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * The test sandbox holding `path`: the real path of the nearest directory at
 * or above `path`'s directory that carries a {@link TEST_SANDBOX_MARKER}, or
 * null when there is none or that directory lies inside a git checkout (a
 * marker there was committed or planted).
 *
 * @param path - Any path; its directory and the ancestors are searched.
 * @returns The sandbox root, or null.
 * @task T15087
 */
export function testSandboxRoot(path: string): string | null {
  let dir = dirname(path);
  for (;;) {
    if (existsSync(join(dir, TEST_SANDBOX_MARKER))) {
      return insideGitCheckout(dir) ? null : realOrResolved(dir);
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Inputs of {@link storeOutsideTestIsolation}; defaults describe this process. */
export interface TestIsolationOptions {
  /** Environment consulted for the harness (`VITEST`, `CLEO_TEST_ALLOWED_DB_ROOTS`). */
  readonly env?: NodeJS.ProcessEnv;
  /** This process's CLEO home. Defaults to `getCleoHome()`. */
  readonly cleoHome?: string;
}

/**
 * Whether this process is a test process and `dbPath` lies outside every
 * root the test harness isolates (T15087). A test process is one under the
 * runner (`VITEST=true`), one the harness scoped (`CLEO_TEST_ALLOWED_DB_ROOTS`),
 * or one whose CLEO home sits in a test sandbox ({@link TEST_SANDBOX_MARKER}):
 * CLI children a test spawns carry at least one of these, even when the test
 * hands them a CLEO home of their own. The isolated roots are the listed
 * `CLEO_TEST_ALLOWED_DB_ROOTS` and the sandbox holding the CLEO home; a nested
 * sub-sandbox inside one of them is inside it.
 *
 * Such a store is the real project's or the real CLEO home's: a test process
 * must never bind, rebind or capture there. Its CLEO home holds its own device
 * id, so a live open read the live store as another device's and rebound it.
 * Outside the harness this is always false.
 *
 * @param dbPath - The store file.
 * @param options - Environment and CLEO home overrides (tests).
 * @returns True when a test process must leave the store's sync state alone.
 * @task T15087
 */
export function storeOutsideTestIsolation(
  dbPath: string,
  options: TestIsolationOptions = {},
): boolean {
  const env = options.env ?? process.env;
  const listed = (env['CLEO_TEST_ALLOWED_DB_ROOTS'] ?? '')
    .split(delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  const homeSandbox = testSandboxRoot(join(options.cleoHome ?? getCleoHome(), 'cleo.db'));
  if (env['VITEST'] !== 'true' && listed.length === 0 && homeSandbox === null) return false;
  const roots = homeSandbox === null ? listed : [...listed, homeSandbox];
  const store = join(realOrResolved(dirname(resolve(dbPath))), basename(dbPath));
  return !roots.some((root) => isWithin(realOrResolved(root), store));
}

/**
 * Whether a {@link TEST_SANDBOX_MARKER} sits in `path` or an ancestor, outside
 * any git checkout (a marker inside a checkout is refused). Also gates the
 * test suite's resource-sample fixture (T14282).
 *
 * @param path - Any path; its directory and the ancestors are searched.
 * @returns `true` when `path` is a test fixture.
 */
export function insideTestSandbox(path: string): boolean {
  return testSandboxRoot(path) !== null;
}

/**
 * Root of the linked git worktree containing `path`, or null when the nearest
 * enclosing checkout is a main checkout (or there is none).
 *
 * @param path - Any path.
 * @returns The linked worktree root, or null.
 */
export function linkedWorktreeRootOf(path: string): string | null {
  let dir = realOrResolved(path);
  for (;;) {
    if (isGitLinkedCheckout(dir)) return dir;
    if (existsSync(join(dir, '.git'))) return null; // a main checkout
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The build stamp beside the running build: the nearest `build-provenance.json`
 * walking up from `codePath`, stopping at the package root.
 *
 * @param codePath - A file of the running build.
 * @returns The stamp with only its trusted fields, or null when there is none
 *   (running from source) or it cannot be read.
 */
export function readBuildProvenance(codePath: string): BuildProvenance | null {
  let dir = dirname(codePath);
  for (;;) {
    const stamp = join(dir, 'build-provenance.json');
    if (existsSync(stamp)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(stamp, 'utf8'));
        if (typeof parsed === 'object' && parsed !== null) {
          const raw = parsed as Record<keyof BuildProvenance, unknown>;
          const stampRead: BuildProvenance = { release: raw.release === true };
          // Only an explicit null or a path is trusted; anything else falls back.
          if (raw.linkedWorktree === null || typeof raw.linkedWorktree === 'string') {
            stampRead.linkedWorktree = raw.linkedWorktree;
          }
          if (typeof raw.gitHead === 'string') stampRead.gitHead = raw.gitHead;
          return stampRead;
        }
      } catch {
        // An unreadable stamp decides nothing; fall back to the path.
      }
      return null;
    }
    if (existsSync(join(dir, 'package.json'))) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The running build: a file of it, and its stamp. */
function runningBuild(options: Partial<WorktreeBuildGuardOptions>): {
  codePath: string;
  provenance: BuildProvenance | null;
} {
  const codePath = options.codePath ?? overrides?.codePath ?? fileURLToPath(import.meta.url);
  const provenance =
    options.provenance !== undefined
      ? options.provenance
      : overrides?.provenance !== undefined
        ? overrides.provenance
        : readBuildProvenance(codePath);
  return { codePath, provenance };
}

function underNodeModules(codePath: string): boolean {
  return codePath.split(/[\\/]/).includes('node_modules');
}

/**
 * The linked worktree this build came from, or null when it came from none
 * (a release, or a candidate built in a main checkout or CI clone).
 *
 * @param options - Injection points; defaults describe this process.
 * @returns The worktree root, or null.
 */
export function devBuildWorktree(options: Partial<WorktreeBuildGuardOptions> = {}): string | null {
  const { codePath, provenance } = runningBuild(options);
  if (provenance?.linkedWorktree !== undefined) return provenance.linkedWorktree;
  if (underNodeModules(codePath)) return null;
  return linkedWorktreeRootOf(codePath);
}

/**
 * Describe this build when it is a candidate: not built in a linked worktree,
 * and not a release either. An unstamped build counts as installed only under
 * `node_modules`.
 *
 * @param options - Injection points; defaults describe this process.
 * @returns The build's commit and path, or null for a release, a worktree
 *   build, and any build on a (disposable) GitHub Actions runner.
 * @task T16107
 */
function candidateBuild(options: Partial<WorktreeBuildGuardOptions> = {}): string | null {
  const env = options.env ?? overrides?.env ?? process.env;
  if (env['GITHUB_ACTIONS'] === 'true') return null;
  const { codePath, provenance } = runningBuild(options);
  if (provenance ? provenance.release === true : underNodeModules(codePath)) return null;
  if (devBuildWorktree(options) !== null) return null;
  return `commit ${provenance?.gitHead ?? 'unknown'}, at ${codePath}`;
}

/** Whether the opt-in value covers `store`: `1` below a temp root, else by path (or CLEO scratch). */
function optInCovers(value: string | undefined, store: string, tempRoots: string[]): boolean {
  if (!value) return false;
  if (value === '1') return tempRoots.some((root) => isWithin(root, store));
  const named = value
    .split(delimiter)
    .filter((entry) => isAbsolute(entry))
    .map(realStorePath);
  if (named.length > 0 && isWithin(realOrResolved(getCleoScratchRoot()), store)) return true;
  return named.some((entry) => entry === store || entry === dirname(store));
}

/**
 * Why this build must not change the schema of `dbPath`, or null when it may.
 *
 * @param dbPath - Store path.
 * @param options - Injection points; defaults describe this process.
 * @returns The refusal naming the build, the store and the opt-in.
 * @task T12687
 * @task T16107
 */
export function schemaWriteRefusal(
  dbPath: string,
  options: Partial<WorktreeBuildGuardOptions> = {},
): string | null {
  const env = options.env ?? overrides?.env ?? process.env;
  const buildWorktree = devBuildWorktree(options);
  const candidate = buildWorktree === null ? candidateBuild(options) : null;
  if (buildWorktree === null && candidate === null) return null;
  const store = realStorePath(dbPath);
  if (buildWorktree !== null && isWithin(realOrResolved(buildWorktree), store)) return null;
  const system = [tmpdir(), '/tmp', getCleoScratchRoot()]; // scratch-allowed: creates nothing
  const tempRoots = (options.tempRoots ?? overrides?.tempRoots ?? system).map(realOrResolved);
  if (candidate !== null && tempRoots.some((root) => isWithin(root, store))) return null;
  // The test harness owns its FIXTURE stores — those under a temp root — and
  // nothing else: an unconditional VITEST exemption let a test run from a
  // worktree migrate the live main-checkout store (T12737).
  if (env['VITEST']) {
    const fixtureRoots = options.fixtureRoots ?? overrides?.fixtureRoots ?? [tmpdir()];
    if (fixtureRoots.some((root) => isWithin(realOrResolved(root), store))) return null;
  }
  const honourTestSandbox = options.honourTestSandbox ?? overrides?.honourTestSandbox ?? true;
  if (honourTestSandbox && insideTestSandbox(store)) return null;
  if (optInCovers(env[ALLOW_WORKTREE_BUILD_MIGRATIONS_ENV], store, tempRoots)) return null;
  const build =
    buildWorktree !== null
      ? `was built inside the git worktree ${buildWorktree}`
      : `is not a published release (${candidate})`;
  return (
    `Refusing to change the schema of ${store}: this CLI ${build}, and its schema may be ` +
    `unreleased. Run the released \`cleo\` against this store, or allow this store with ` +
    `${ALLOW_WORKTREE_BUILD_MIGRATIONS_ENV}=${store} (T12687, T16107).`
  );
}

/** Backwards-compatible alias of {@link schemaWriteRefusal}. */
export const worktreeBuildMigrationRefusal = schemaWriteRefusal;

/**
 * The per-store decision, memoised for the process (one decision per store).
 *
 * @param dbPath - Store path.
 * @returns The refusal, or null when schema writes are allowed.
 */
function decisionFor(dbPath: string): string | null {
  const key = realStorePath(dbPath);
  if (!decisions.has(key)) decisions.set(key, schemaWriteRefusal(key));
  const refusal = decisions.get(key) ?? null;
  const original = storeCopies.get(key);
  return refusal !== null && original !== undefined ? decisionFor(original) : refusal;
}

/**
 * Mark a file CLEO is about to write beside a store as a working copy of it
 * (a repair's staged image): where the store may be migrated, so may the copy.
 *
 * @param copyPath - The working copy; its folder must exist.
 * @param storePath - The store it is a copy of.
 * @task T16107
 */
export function markStoreCopy(copyPath: string, storePath: string): void {
  const key = realStorePath(copyPath);
  const store = realStorePath(storePath);
  if (key !== store) storeCopies.set(key, store);
}

/**
 * Whether this build may change the schema of the store behind `nativeDb`.
 *
 * @param nativeDb - Store handle (`location()` is its path; in-memory is always allowed).
 * @returns `true` when schema writes are allowed.
 */
export function schemaWritesAllowed(nativeDb: DatabaseSync): boolean {
  const dbPath = nativeDb.location();
  return !dbPath || decisionFor(dbPath) === null;
}

/** Refusal raised when a dev build would change a foreign store's schema (T12687). */
export class WorktreeBuildSchemaError extends CleoError {
  constructor(message: string) {
    super(ExitCode.CONFIG_ERROR, `${E_WORKTREE_BUILD_SCHEMA}: ${message}`, {
      // T14490: CONFIG_ERROR alone would surface this refusal in every caller's
      // envelope as the generic config error; keep its own name.
      codeName: E_WORKTREE_BUILD_SCHEMA,
      fix:
        'Use the released `cleo` for this store, run the build against a store inside its own ' +
        `worktree or a temp folder, or set ${ALLOW_WORKTREE_BUILD_MIGRATIONS_ENV} to the path of ` +
        'the store to accept the schema change.',
    });
  }
}

/** Whether `error` is (or wraps) a {@link WorktreeBuildSchemaError}. */
export function isWorktreeBuildSchemaError(error: unknown): boolean {
  return error instanceof Error && error.message.includes(E_WORKTREE_BUILD_SCHEMA);
}

type SqliteConstants = typeof import('node:sqlite').constants;

/**
 * SQLite action codes, loaded on first use: `node:sqlite` must not load at
 * module-init time (sqlite.ts imports this module; T1331 lazy-init contract).
 */
let authorizerCodes:
  | {
      sqlite: SqliteConstants;
      creates: Map<number, 'table' | 'index' | 'trigger' | 'view'>;
      changes: Set<number>;
    }
  | undefined;

function codes(): NonNullable<typeof authorizerCodes> {
  if (authorizerCodes) return authorizerCodes;
  const sqlite = (createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite'))
    .constants;
  authorizerCodes = {
    sqlite,
    creates: new Map([
      [sqlite.SQLITE_CREATE_TABLE, 'table'],
      [sqlite.SQLITE_CREATE_VTABLE, 'table'],
      [sqlite.SQLITE_CREATE_INDEX, 'index'],
      [sqlite.SQLITE_CREATE_TRIGGER, 'trigger'],
      [sqlite.SQLITE_CREATE_VIEW, 'view'],
    ]),
    changes: new Set([
      sqlite.SQLITE_ALTER_TABLE,
      sqlite.SQLITE_DROP_TABLE,
      sqlite.SQLITE_DROP_INDEX,
      sqlite.SQLITE_DROP_TRIGGER,
      sqlite.SQLITE_DROP_VIEW,
      sqlite.SQLITE_DROP_VTABLE,
    ]),
  };
  return authorizerCodes;
}

/** Per-schema policy on a guarded handle: its refusal (null = allowed) and existing objects. */
interface SchemaPolicy {
  refusal: string | null;
  objects: Set<string>;
}

/** Guard state per handle. */
interface HandleGuard {
  /** Policy per schema name, from `PRAGMA database_list` at install/refresh. */
  schemas: Map<string, SchemaPolicy>;
  /**
   * Refusal for a store ATTACHed since the last refresh, whose alias is not
   * yet mapped: DDL on any unmapped schema is denied while it is set.
   */
  unmappedAttachRefusal: string | null;
  /**
   * The last ATTACH when it named a file with no content, as `VACUUM INTO`
   * does for its target; `isVacuum` once SQLite's own alias confirmed it.
   */
  newFileAttach: { refusal: string | null; isVacuum: boolean } | null;
  /**
   * Whether any DETACH ran since the last refresh. The DETACH callback's alias
   * cannot be trusted (it may be `?` or another case), and the ATTACH callback
   * carries no alias at all, so after any DETACH every mapped policy may name
   * a store that is gone: all schemas count as unmapped until refresh.
   */
  stale: boolean;
  /** The most recent denial, for the error explanation. */
  lastDenied: { what: string; refusal: string } | null;
}

const guards = new WeakMap<DatabaseSync, HandleGuard>();

/** Refusal for an ATTACH whose store this build cannot identify from its name. */
const UNKNOWN_ATTACH_REFUSAL =
  'a store was ATTACHed by a bound, computed or URI filename, so this build cannot tell whose ' +
  'store it is; schema changes on unmapped schemas are refused until the guard is refreshed';

/**
 * The refusal for an ATTACH, judged from the name SQLite's callback reports.
 *
 * Only a plain path is judged directly. The callback reports the filename only
 * when it is a string literal (null otherwise), and a `file:` URI or a name
 * with a `?` query is not a path: resolved against cwd it lands inside the
 * worktree and would pass. Those fail closed until a refresh maps the real
 * path from `PRAGMA database_list`. `''` and `:memory:` open private stores.
 *
 * @param name - The ATTACH callback's filename argument.
 * @returns The refusal, or `null` when the attach is allowed.
 */
function attachRefusal(name: string | null | undefined): string | null {
  if (name === '' || name === ':memory:') return null;
  if (typeof name !== 'string' || /^file:/i.test(name) || name.includes('?')) {
    return UNKNOWN_ATTACH_REFUSAL;
  }
  return decisionFor(name);
}

/** The alias SQLite itself gives the target of a `VACUUM [INTO]`. */
const VACUUM_ALIAS = /^vacuum_(db|[0-9a-f]{16})$/;

/** Whether an ATTACH names a plain path that has no content yet. */
function isNewFile(name: string | null | undefined): boolean {
  if (!name || /^file:/i.test(name) || name.includes('?')) return false;
  return (statSync(name, { throwIfNoEntry: false })?.size ?? 0) === 0;
}

function readSchemas(nativeDb: DatabaseSync): Map<string, SchemaPolicy> {
  const schemas = new Map<string, SchemaPolicy>();
  const list = nativeDb.prepare('PRAGMA database_list').all() as Array<{
    name: string;
    file: string;
  }>;
  for (const { name, file } of list) {
    if (name === 'temp') continue;
    const rows = nativeDb
      .prepare(`SELECT type, name FROM "${name.replaceAll('"', '""')}".sqlite_master`)
      .all() as Array<{ type: string; name: string }>;
    schemas.set(name.toLowerCase(), {
      refusal: file ? decisionFor(file) : null, // '' = in-memory
      objects: new Set(rows.map((r) => `${r.type}:${r.name}`)),
    });
  }
  return schemas;
}

let processUnreleased: boolean | undefined;

/**
 * Whether this process is an unreleased build (the guard's precondition). The test
 * harness is not exempt here: {@link schemaWriteRefusal} exempts its fixture
 * stores per store, so a test run from a worktree that reaches a real store is
 * still guarded (T12737).
 */
function guardActive(): boolean {
  const unreleased = (): boolean => devBuildWorktree() !== null || candidateBuild() !== null;
  if (overrides) return unreleased();
  processUnreleased ??= unreleased();
  return processUnreleased;
}

/**
 * Install the schema-write guard on a freshly opened writable handle. Call it
 * right after opening, before any schema code runs.
 *
 * Only an unreleased build (outside the test harness) installs anything; released
 * builds pay nothing. The authorizer then applies, PER SCHEMA, the decision
 * for that schema's file: on a refused schema it denies `ALTER`, `DROP` and
 * any `CREATE` of an object that does not already exist. That covers the main
 * schema and any store ATTACHed later — an exempt handle (in-memory or inside
 * the build's own worktree) that attaches a foreign store is guarded on the
 * attached schema too.
 *
 * @param nativeDb - Freshly opened writable handle.
 * @returns `true` when the main schema itself is refused.
 * @task T12687
 */
export function installSchemaWriteGuard(nativeDb: DatabaseSync): boolean {
  if (!guardActive()) return false;
  const location = nativeDb.location();
  const mainRefusal = location ? decisionFor(location) : null; // in-memory is always allowed
  if (typeof nativeDb.setAuthorizer !== 'function') {
    // No authorizer in this Node: refuse a refused store outright rather than
    // leave schema code unguarded.
    if (mainRefusal) throw new WorktreeBuildSchemaError(mainRefusal);
    return false;
  }
  const state: HandleGuard = {
    schemas: readSchemas(nativeDb),
    unmappedAttachRefusal: null,
    newFileAttach: null,
    stale: false,
    lastDenied: null,
  };
  guards.set(nativeDb, state);
  const { sqlite, creates, changes } = codes();
  nativeDb.setAuthorizer((action, arg1, arg2, dbName) => {
    if (action === sqlite.SQLITE_ATTACH) {
      const refusal = attachRefusal(arg1);
      // An earlier new-file ATTACH that no VACUUM used is an ordinary one.
      if (state.newFileAttach && !state.newFileAttach.isVacuum) {
        state.unmappedAttachRefusal ??= state.newFileAttach.refusal;
      }
      state.newFileAttach = isNewFile(arg1) ? { refusal, isVacuum: false } : null;
      if (!state.newFileAttach) state.unmappedAttachRefusal ??= refusal;
      return sqlite.SQLITE_OK;
    }
    if (action === sqlite.SQLITE_DETACH) {
      state.stale = true;
      return sqlite.SQLITE_OK;
    }
    const createType = creates.get(action);
    if (createType === undefined && !changes.has(action)) return sqlite.SQLITE_OK;
    // SQLITE_ALTER_TABLE passes (schema, table) in arg1/arg2 and no dbName;
    // every other action passes the schema as dbName.
    // Schema names are case-insensitive in SQLite; the map is keyed lower-case.
    const schema = ((action === sqlite.SQLITE_ALTER_TABLE ? arg1 : dbName) ?? 'main').toLowerCase();
    if (schema === 'temp') return sqlite.SQLITE_OK;
    // A backup copies the store as it is into a new file; no store's schema changes.
    if (state.newFileAttach && VACUUM_ALIAS.test(schema)) {
      state.newFileAttach.isVacuum = true;
      return sqlite.SQLITE_OK;
    }
    // After a DETACH every schema is unmapped until refresh. Its old refusal
    // still applies, because the DETACH may have failed after authorization.
    // `main` cannot be detached, so its own decision always holds.
    const mapped = state.schemas.get(schema);
    const policy = state.stale && schema !== 'main' ? undefined : mapped;
    const refusal = policy
      ? policy.refusal
      : (mapped?.refusal ?? null) ||
        state.unmappedAttachRefusal ||
        (state.newFileAttach?.isVacuum === false ? state.newFileAttach.refusal : null);
    if (refusal === null) return sqlite.SQLITE_OK;
    // CREATE … IF NOT EXISTS of an existing object is a no-op.
    if (createType !== undefined && policy?.objects.has(`${createType}:${arg1}`)) {
      return sqlite.SQLITE_OK;
    }
    state.lastDenied = {
      what:
        createType !== undefined
          ? `CREATE ${createType} ${schema}.${arg1}`
          : `schema change on ${schema}.${(action === sqlite.SQLITE_ALTER_TABLE ? arg2 : arg1) ?? ''}`,
      refusal,
    };
    return sqlite.SQLITE_DENY;
  });
  return mainRefusal !== null;
}

/**
 * Re-read the schema map after an `ATTACH`, so the attached schema gets its own
 * decision and no-op `CREATE … IF NOT EXISTS` statements on it stay allowed.
 *
 * @param nativeDb - A handle passed to {@link installSchemaWriteGuard}.
 */
export function refreshSchemaWriteGuard(nativeDb: DatabaseSync): void {
  const state = guards.get(nativeDb);
  if (!state) return;
  state.schemas = readSchemas(nativeDb);
  state.unmappedAttachRefusal = null;
  state.newFileAttach = null;
  state.stale = false;
}

/**
 * Turn SQLite's bare `not authorized` from a guarded handle into the refusal
 * that says why and what to do. Other errors are returned unchanged.
 *
 * @param nativeDb - The handle the error came from.
 * @param error - The caught error.
 * @returns The error to rethrow.
 */
export function explainSchemaWriteDenial(nativeDb: DatabaseSync, error: unknown): unknown {
  if (!(error instanceof Error) || !/not authorized/i.test(error.message)) return error;
  const denied = guards.get(nativeDb)?.lastDenied;
  if (!denied) return error;
  return new WorktreeBuildSchemaError(`${denied.refusal} Denied: ${denied.what}.`);
}

/**
 * Migrations of one lineage that `nativeDb`'s journal does not yet record.
 *
 * @param nativeDb - Store handle.
 * @param migrations - The lineage's local migrations.
 * @returns Names (or hashes) of the pending migrations; all of them when the
 *   journal table does not exist yet.
 */
export function pendingMigrations(
  nativeDb: DatabaseSync,
  migrations: readonly MigrationMeta[],
): string[] {
  const hasJournal = nativeDb
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
    .get();
  const applied = hasJournal
    ? new Set(
        (
          nativeDb.prepare('SELECT hash FROM main."__drizzle_migrations"').all() as Array<{
            hash: string;
          }>
        ).map((row) => row.hash),
      )
    : new Set<string>();
  return migrations.filter((m) => !applied.has(m.hash)).map((m) => m.name ?? m.hash);
}

/**
 * The guard at a migration site: when this build may not change the store's
 * schema and the lineage has pending migrations, FAIL FAST — the store does
 * not match what this build reads, so continuing would only fail later with
 * `no such column`.
 *
 * @param nativeDb - Store handle.
 * @param migrations - The lineage's local migrations.
 * @throws {WorktreeBuildSchemaError} naming the build worktree, the store,
 *   the pending migrations and the opt-in.
 * @task T12687
 */
export function assertNoPendingMigrationsForWorktreeBuild(
  nativeDb: DatabaseSync,
  migrations: readonly MigrationMeta[],
): void {
  const dbPath = nativeDb.location();
  if (!dbPath) return;
  const refusal = decisionFor(dbPath);
  if (refusal === null) return;
  const pending = pendingMigrations(nativeDb, migrations);
  if (pending.length === 0) return;
  throw new WorktreeBuildSchemaError(`${refusal} Pending migrations: ${pending.join(', ')}.`);
}

/** One applied set of migrations, as the audit file records it (T16107). */
export interface MigrationRunRecord {
  readonly at: string;
  readonly store: string;
  readonly migrations: readonly string[];
  /** Version of the CORE package that ran them, when its manifest is readable. */
  readonly version: string | null;
  readonly commit: string | null;
  readonly release: boolean;
  /** The CORE file that ran, and the program it ran in. */
  readonly codePath: string;
  readonly program: string | null;
  readonly pid: number;
}

/**
 * The file that records which program migrated the stores of a folder.
 *
 * @param dbPath - A store file.
 * @returns `<store folder>/audit/migrations.jsonl`.
 */
export function migrationRunsPath(dbPath: string): string {
  return join(dirname(dbPath), 'audit', 'migrations.jsonl');
}

/** Version in the nearest `package.json` above `codePath`, or null. */
function packageVersion(codePath: string): string | null {
  for (let dir = dirname(codePath); ; dir = dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string };
      return parsed.version ?? null;
    }
    if (dirname(dir) === dir) return null;
  }
}

/**
 * Record which program applied migrations to a store. The migrations are
 * already committed, so a failed write only warns.
 *
 * @param nativeDb - The migrated store.
 * @param migrations - Names of the migrations that were applied.
 * @task T16107
 */
export function recordMigrationRun(nativeDb: DatabaseSync, migrations: readonly string[]): void {
  const store = nativeDb.location();
  if (!store || migrations.length === 0) return;
  try {
    const { codePath, provenance } = runningBuild({});
    const record: MigrationRunRecord = {
      at: new Date().toISOString(),
      store,
      migrations,
      version: packageVersion(codePath),
      commit: provenance?.gitHead ?? null,
      release: provenance?.release === true,
      codePath,
      program: process.argv[1] ?? null,
      pid: process.pid,
    };
    const path = migrationRunsPath(store);
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(record)}\n`);
  } catch (error) {
    process.emitWarning(`Could not record the migration of ${store}: ${String(error)}`);
  }
}
