/**
 * Strictly read-only DETECT stage for CLEO Launchpad onboarding (D11298, T15313).
 *
 * Aggregates:
 * 1. Package metadata (`getCleoVersion()`, platform, Node version)
 * 2. Cached npm update metadata (`<state>/update-check.json`, read-only, semver precedence)
 * 3. CAAMP provider capability detection (`detectAllProviders()`)
 * 4. Read-only doctor probes:
 *    - Global delivery audit (`auditGlobalDelivery`)
 *    - Immutable SQLite migration journal inspection (`openCleoDbImmutable` — zero WAL/SHM sidecars, zero migrations)
 *    - Immutable global project registry read (`nexus_project_registry`)
 *    - Project identity inspection (`inspectProjectIdentity`)
 *    - Legacy SQLite (six-store exodus + superseded stores) and legacy JSON detection
 *
 * By construction this module NEVER invokes store-migrating openers
 * (`openDualScopeDb`, `openCleoDb`, `getNexusRegistryDb`), NEVER creates
 * directories or files, and NEVER spawns background checkers.
 *
 * @module core/onboarding/detect
 * @task T15313
 * @epic T15310
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { type DetectionResult, detectAllProviders } from '@cleocode/caamp';
import type {
  OnboardingDetectReport,
  OnboardingProjectRef,
  OnboardingProviderProbe,
  OnboardingUpdateProbe,
} from '@cleocode/contracts/onboarding.js';
import {
  getCleoStateDir,
  readPortableProjectId,
  readProjectIdFile,
  readProjectManifest,
} from '@cleocode/paths';
import { GLOBAL_LINEAGES, PROJECT_LINEAGES } from '../doctor/migrations.js';
import { getCleoHome } from '../paths.js';
import { readValidProjectTombstone } from '../project-tombstone.js';
import { getCleoVersion } from '../scaffold/ensure-config.js';
import { resolveDualScopeDbPath } from '../store/dual-scope-db.js';
import { openCleoDbImmutable } from '../store/open-cleo-db.js';
import {
  CONSOLIDATED_JOURNAL_LINEAGES,
  resolveCorePackageMigrationsFolder,
} from '../store/resolve-migrations-folder.js';
import { auditGlobalDelivery } from '../system/global-delivery.js';

/** Semver regex matching `x.y.z`, optional `-prerelease`, optional `+build`. */
const SEMVER_PATTERN =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Filename of the passive update check cache under `<state>`. */
const UPDATE_CACHE_FILENAME = 'update-check.json';

/** Legacy pre-E6 project SQLite filenames. */
const LEGACY_PROJECT_DB_FILES = ['tasks.db', 'brain.db', 'conduit.db'] as const;

/** Legacy pre-E6 global SQLite filenames. */
const LEGACY_GLOBAL_DB_FILES = ['nexus.db', 'signaldock.db', 'skills.db'] as const;

/** Legacy JSON data files checked by preflight. */
const LEGACY_JSON_FILES = ['todo.json', 'todo-archive.json', 'sessions.json'] as const;

/** Shape of `<state>/update-check.json` written by the passive update checker. */
interface RawUpdateCheckCache {
  readonly schemaVersion?: number;
  readonly checkedAt?: string;
  readonly ok?: boolean;
  readonly distTags?: Readonly<Record<string, string>>;
  readonly hotfix?: string;
}

/** Injectable read-only probe overrides for deterministic testing. */
export interface OnboardingDetectOptions {
  /** Override `<cleoHome>` (defaults to {@link getCleoHome}). */
  readonly cleoHome?: string;
  /** Override `<stateDir>` where `update-check.json` lives (defaults to {@link getCleoStateDir}). */
  readonly stateDir?: string;
  /** Override user home directory for global delivery audit (defaults to `homedir()`). */
  readonly homeDir?: string;
  /** Optional active project root to include alongside registered projects. */
  readonly projectRoot?: string;
  /** Override installed CLI version (defaults to {@link getCleoVersion}). */
  readonly installedVersion?: string;
  /** Override update probe directly (e.g. tests or explicit target version). */
  readonly updateOverride?: Partial<OnboardingUpdateProbe>;
  /** Override CAAMP provider detection (defaults to `detectAllProviders`). */
  readonly detectProviders?: () => DetectionResult[];
  /** Override ISO timestamp for deterministic reports. */
  readonly now?: string;
}

/** Parse a semver/CalVer version string into numeric core + prerelease parts. */
function parseSemver(version: string): { core: [number, number, number]; pre: string[] } | null {
  const match = SEMVER_PATTERN.exec(version.trim());
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split('.') : [],
  };
}

/** Compare prerelease identifier arrays per SemVer 2.0.0. */
function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return b.length - a.length;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i] ?? '';
    const y = b[i] ?? '';
    if (x === y) continue;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) return Number(x) < Number(y) ? -1 : 1;
    if (xNum !== yNum) return xNum ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return Math.sign(a.length - b.length);
}

/**
 * Compare two semver/CalVer version strings by precedence.
 *
 * @param a - First version string.
 * @param b - Second version string.
 * @returns `-1` if `a < b`, `0` if equal, `1` if `a > b`, or `null` if invalid.
 */
export function compareSemverVersions(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    const x = pa.core[i] ?? 0;
    const y = pb.core[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  const pre = comparePrerelease(pa.pre, pb.pre);
  return pre === 0 ? 0 : pre < 0 ? -1 : 1;
}

/**
 * Resolve the npm dist-tag channel for an installed version (`latest`, `beta`, or `null`).
 *
 * @param version - Installed CLI version string.
 * @returns `'latest'`, `'beta'`, or `null` for alpha/dev/unparseable versions.
 */
export function resolveReleaseChannel(version: string): 'latest' | 'beta' | null {
  const parsed = parseSemver(version);
  if (!parsed) return null;
  if (parsed.pre.length === 0) return 'latest';
  const head = (parsed.pre[0] ?? '').toLowerCase();
  if (head.startsWith('beta') || head.startsWith('rc')) return 'beta';
  if (head === 'canary') return 'latest';
  return null;
}

/**
 * Read `<stateDir>/update-check.json` strictly read-only without creating
 * directories, lock files, or spawning background checkers.
 *
 * @param installedVersion - Currently installed CLI version.
 * @param stateDir - CLEO state directory containing `update-check.json`.
 * @param override - Optional partial override for tests or explicit target runs.
 * @returns Read-only {@link OnboardingUpdateProbe}.
 */
export function probeUpdateCacheReadOnly(
  installedVersion: string,
  stateDir: string = getCleoStateDir(),
  override?: Partial<OnboardingUpdateProbe>,
): OnboardingUpdateProbe {
  const channel =
    override?.channel !== undefined ? override.channel : resolveReleaseChannel(installedVersion);
  if (override?.targetVersion !== undefined) {
    const targetVersion = override.targetVersion;
    const updateAvailable =
      override.updateAvailable ??
      (targetVersion !== null && compareSemverVersions(targetVersion, installedVersion) === 1);
    const hotfixVersion = override.hotfixVersion ?? null;
    const hotfixAvailable =
      override.hotfixAvailable ??
      (hotfixVersion !== null &&
        targetVersion !== null &&
        compareSemverVersions(hotfixVersion, installedVersion) === 1 &&
        (compareSemverVersions(hotfixVersion, targetVersion) ?? 1) <= 0);
    return {
      installedVersion,
      targetVersion,
      channel,
      updateAvailable,
      hotfixAvailable,
      hotfixVersion: hotfixAvailable ? hotfixVersion : null,
      checkedAt: override.checkedAt ?? null,
      source: override.source ?? 'override',
    };
  }

  const cachePath = join(stateDir, UPDATE_CACHE_FILENAME);
  if (!existsSync(cachePath)) {
    return {
      installedVersion,
      targetVersion: null,
      channel,
      updateAvailable: false,
      hotfixAvailable: false,
      hotfixVersion: null,
      checkedAt: null,
      source: 'unavailable',
    };
  }

  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as RawUpdateCheckCache;
    const distTags = parsed.distTags ?? {};
    const targetVersion = channel !== null ? (distTags[channel] ?? null) : null;
    const updateAvailable =
      targetVersion !== null && compareSemverVersions(targetVersion, installedVersion) === 1;
    const hotfixCandidate = typeof parsed.hotfix === 'string' ? parsed.hotfix : null;
    const hotfixAvailable =
      updateAvailable &&
      hotfixCandidate !== null &&
      targetVersion !== null &&
      compareSemverVersions(hotfixCandidate, installedVersion) === 1 &&
      (compareSemverVersions(hotfixCandidate, targetVersion) ?? 1) <= 0;
    return {
      installedVersion,
      targetVersion,
      channel,
      updateAvailable,
      hotfixAvailable,
      hotfixVersion: hotfixAvailable ? hotfixCandidate : null,
      checkedAt: typeof parsed.checkedAt === 'string' ? parsed.checkedAt : null,
      source: 'cache',
    };
  } catch {
    return {
      installedVersion,
      targetVersion: null,
      channel,
      updateAvailable: false,
      hotfixAvailable: false,
      hotfixVersion: null,
      checkedAt: null,
      source: 'unavailable',
    };
  }
}

/**
 * Count pending consolidated migrations on an existing `cleo.db` using an
 * immutable read-only SQLite connection (`?immutable=1`), guaranteeing zero
 * `-wal`/`-shm` sidecar creation and zero store-migrating opens.
 */
function countPendingMigrationsImmutable(
  dbPath: string,
  lineages: readonly string[],
  warnings: string[],
): number {
  if (!existsSync(dbPath)) return 0;
  let snap: ReturnType<typeof openCleoDbImmutable>;
  try {
    snap = openCleoDbImmutable(dbPath);
  } catch (err) {
    warnings.push(
      `Immutable migration probe skipped for ${basename(dbPath)}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 0;
  }
  try {
    const hasJournal =
      snap.db
        .prepare(
          "SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'",
        )
        .get() !== undefined;
    if (!hasJournal) return 1;

    const columns = new Set<string>();
    for (const col of snap.db.prepare('PRAGMA main.table_info("__drizzle_migrations")').all()) {
      if (typeof col['name'] === 'string') {
        columns.add(col['name']);
      }
    }
    const hasName = columns.has('name');
    const byHash = new Set<string>();
    const byName = new Set<string>();
    for (const row of snap.db
      .prepare(
        `SELECT id, ${hasName ? 'name' : 'NULL AS name'}, hash FROM main."__drizzle_migrations"`,
      )
      .all()) {
      if (typeof row['hash'] === 'string') byHash.add(row['hash']);
      if (typeof row['name'] === 'string') byName.add(row['name']);
    }

    let pendingCount = 0;
    const allowedLineages = new Set([...lineages, ...CONSOLIDATED_JOURNAL_LINEAGES]);
    for (const lineage of lineages) {
      if (!allowedLineages.has(lineage)) continue;
      let folder: string;
      try {
        folder = resolveCorePackageMigrationsFolder(lineage);
      } catch {
        continue;
      }
      if (!existsSync(folder)) continue;
      const localEntries = readdirSync(folder)
        .filter((d) => existsSync(join(folder, d, 'migration.sql')))
        .map((name) => ({
          name,
          hash: createHash('sha256')
            .update(readFileSync(join(folder, name, 'migration.sql')).toString())
            .digest('hex'),
        }));
      const applied = localEntries.filter((m) => byHash.has(m.hash)).length;
      if (applied === 0 && lineage !== lineages[0]) continue;
      pendingCount += localEntries.filter((m) => !byName.has(m.name) && !byHash.has(m.hash)).length;
    }
    return pendingCount;
  } catch (err) {
    warnings.push(
      `Migration journal inspection error for ${basename(dbPath)}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 0;
  } finally {
    snap.close();
  }
}

/** Read registered projects from global `cleo.db` via immutable read-only open. */
function readRegisteredProjectsImmutable(
  globalDbPath: string,
  warnings: string[],
): Array<{ projectId: string; displayName: string; projectPath: string }> {
  if (!existsSync(globalDbPath)) return [];
  let snap: ReturnType<typeof openCleoDbImmutable>;
  try {
    snap = openCleoDbImmutable(globalDbPath);
  } catch (err) {
    warnings.push(
      `Immutable registry probe skipped: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
  try {
    const hasTable =
      snap.db
        .prepare(
          "SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'nexus_project_registry'",
        )
        .get() !== undefined;
    if (!hasTable) return [];
    const projects: Array<{ projectId: string; displayName: string; projectPath: string }> = [];
    for (const row of snap.db
      .prepare(
        'SELECT project_id, project_name, project_path FROM main.nexus_project_registry ORDER BY project_id',
      )
      .all()) {
      const projectId = typeof row['project_id'] === 'string' ? row['project_id'] : null;
      const projectPath = typeof row['project_path'] === 'string' ? row['project_path'] : null;
      const rawName = typeof row['project_name'] === 'string' ? row['project_name'].trim() : '';
      if (!projectId || !projectPath) continue;
      projects.push({
        projectId,
        displayName: rawName || basename(projectPath) || projectId,
        projectPath,
      });
    }
    return projects;
  } catch (err) {
    warnings.push(
      `Immutable registry query error: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  } finally {
    snap.close();
  }
}

/** Derive a deterministic opaque project ID without writing any files. */
function deriveOpaqueUninitProjectId(projectRoot: string): string {
  const hash = createHash('sha256').update(projectRoot).digest('hex').slice(0, 12);
  return `uninit-${hash}`;
}

/** Read-only project identity summary produced without mutating SQLite or spawning git. */
interface ReadOnlyProjectIdentity {
  readonly state: string;
  readonly trackedId: string | null;
  readonly localId: string | null;
  readonly declaredName: string | null;
}

/** Read `.cleo/project-info.json` strictly read-only. */
function readProjectInfoIdReadOnly(
  projectRoot: string,
): { id: string | null } | 'unparseable' | undefined {
  const infoPath = join(projectRoot, '.cleo', 'project-info.json');
  if (!existsSync(infoPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(infoPath, 'utf8')) as Record<string, unknown>;
    const raw = parsed['projectId'];
    return { id: typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null };
  } catch {
    return 'unparseable';
  }
}

/**
 * Check whether `projectRoot` is marked as relocated (`missing` in
 * `nexus_project_locations`) in `globalDbPath` using strictly immutable
 * SQLite (`openCleoDbImmutable` — creates zero `-wal`/`-shm` sidecars).
 */
function isRelocatedInGlobalStoreImmutable(
  globalDbPath: string,
  projectId: string,
  projectRoot: string,
): boolean {
  if (!existsSync(globalDbPath)) return false;
  let snap: ReturnType<typeof openCleoDbImmutable>;
  try {
    snap = openCleoDbImmutable(globalDbPath);
  } catch {
    return false;
  }
  try {
    const hasTable =
      snap.db
        .prepare(
          "SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'nexus_project_locations'",
        )
        .get() !== undefined;
    if (!hasTable) return false;
    const rows = snap.db
      .prepare('SELECT path, state FROM main.nexus_project_locations WHERE project_id = ?')
      .all(projectId);
    return rows.some((row) => row['path'] === projectRoot && row['state'] === 'missing');
  } catch {
    return false;
  } finally {
    snap.close();
  }
}

/**
 * Inspect project identity strictly read-only without calling non-immutable
 * SQLite opens (`relocated-store-guard`) or touching host `getCleoHome()`.
 */
function inspectProjectIdentityReadOnly(
  projectRoot: string,
  globalDbPath: string,
): ReadOnlyProjectIdentity {
  const manifest = readProjectManifest(projectRoot);
  const legacy = readProjectIdFile(projectRoot);
  const tracked = readPortableProjectId(projectRoot);
  const info = readProjectInfoIdReadOnly(projectRoot);

  const trackedId = tracked.status === 'valid' ? tracked.projectId : null;
  const manifestId = manifest.status === 'valid' ? manifest.manifest.id : null;
  const legacyId = legacy.status === 'valid' ? legacy.projectId : null;
  const localId = info && info !== 'unparseable' ? info.id : null;
  const declaredName = manifest.status === 'valid' ? manifest.manifest.name : null;

  if (tracked.status === 'invalid') {
    return { state: 'invalid', trackedId, localId, declaredName };
  }
  if (manifestId && legacy.status !== 'absent' && legacyId !== manifestId) {
    return { state: 'mirror-conflict', trackedId, localId, declaredName };
  }
  if (info === undefined) {
    const tombstone = readValidProjectTombstone(projectRoot);
    if (
      tombstone !== null ||
      (trackedId !== null &&
        isRelocatedInGlobalStoreImmutable(globalDbPath, trackedId, projectRoot))
    ) {
      return { state: 'not-adopted', trackedId, localId, declaredName };
    }
    return {
      state: trackedId ? 'not-adopted' : 'uninitialized',
      trackedId,
      localId,
      declaredName,
    };
  }
  if (!localId) {
    return { state: 'info-invalid', trackedId, localId, declaredName };
  }
  if (!trackedId) {
    return { state: 'missing', trackedId, localId, declaredName };
  }
  if (trackedId !== localId) {
    return { state: 'conflict', trackedId, localId, declaredName };
  }
  if (!manifestId) {
    return { state: 'legacy', trackedId, localId, declaredName };
  }
  if (!legacyId) {
    return { state: 'mirror-missing', trackedId, localId, declaredName };
  }
  return { state: 'healthy', trackedId, localId, declaredName };
}

/** Inspect a single project directory strictly read-only. */
function inspectProjectReadOnly(
  projectRoot: string,
  globalDbPath: string,
  knownId: string | null,
  knownName: string | null,
  warnings: string[],
): { ref: OnboardingProjectRef; supersededCount: number } {
  const cleoDir = join(projectRoot, '.cleo');
  const initialized = existsSync(cleoDir);
  // Probe the named project's store directly; never let CLEO_DIR redirect a per-project scan.
  const consolidatedDbPath = join(cleoDir, 'cleo.db');
  const hasConsolidatedDb = existsSync(consolidatedDbPath);
  const presentLegacyDbs = LEGACY_PROJECT_DB_FILES.filter((f) => existsSync(join(cleoDir, f)));
  const hasLegacyStores = presentLegacyDbs.length > 0;
  const hasLegacyJson = LEGACY_JSON_FILES.some((f) => existsSync(join(cleoDir, f)));
  const supersededCount = hasConsolidatedDb
    ? presentLegacyDbs.filter((f) => f === 'tasks.db' || f === 'brain.db').length
    : 0;

  let identityState = initialized ? 'unknown' : 'uninitialized';
  let resolvedId = knownId;
  let declaredName = knownName;
  if (initialized) {
    try {
      const identity = inspectProjectIdentityReadOnly(projectRoot, globalDbPath);
      identityState = identity.state;
      resolvedId = identity.trackedId ?? identity.localId ?? resolvedId;
      declaredName = identity.declaredName ?? declaredName;
    } catch (err) {
      warnings.push(
        `Project identity probe warning: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const pendingMigrations = hasConsolidatedDb
    ? countPendingMigrationsImmutable(consolidatedDbPath, PROJECT_LINEAGES, warnings)
    : 0;

  return {
    ref: {
      projectId: resolvedId ?? deriveOpaqueUninitProjectId(projectRoot),
      displayName: declaredName ?? (basename(projectRoot) || 'project'),
      localPath: projectRoot,
      initialized,
      hasConsolidatedDb,
      hasLegacyStores,
      hasLegacyJson,
      pendingMigrations,
      identityState,
    },
    supersededCount,
  };
}

/** Map CAAMP detection results to serializable capability probes. */
function mapProviderProbes(results: readonly DetectionResult[]): OnboardingProviderProbe[] {
  return results.map((entry) => ({
    id: entry.provider.id,
    name: entry.provider.toolName,
    installed: entry.installed,
    instructionFile: entry.provider.instructFile || null,
    supportsSkills: entry.provider.agentSkillsCompatible,
    supportsAgents: entry.provider.agentDefinitions !== undefined,
    supportsHooks: entry.provider.capabilities.hooks.supported.length > 0,
    supportsMcp: entry.provider.capabilities.mcp !== null,
  }));
}

/**
 * Execute the strictly read-only DETECT stage for CLEO Launchpad onboarding.
 *
 * Aggregates package metadata, update cache, CAAMP provider capabilities, and
 * read-only doctor probes without triggering store-migrating opens or any
 * filesystem mutations.
 *
 * @param options - Optional home/state/project/probe overrides.
 * @returns Aggregated {@link OnboardingDetectReport}.
 */
export async function runOnboardingDetect(
  options: OnboardingDetectOptions = {},
): Promise<OnboardingDetectReport> {
  const now = options.now ?? new Date().toISOString();
  const cleoHome = options.cleoHome ?? getCleoHome();
  const stateDir = options.stateDir ?? getCleoStateDir();
  const homeDir = options.homeDir ?? homedir();
  const installedVersion = options.installedVersion ?? getCleoVersion();
  const warnings: string[] = [];

  // 1. Update cache (read-only)
  const update = probeUpdateCacheReadOnly(installedVersion, stateDir, options.updateOverride);

  // 2. CAAMP providers (read-only)
  let providers: OnboardingProviderProbe[] = [];
  try {
    const rawProviders = (options.detectProviders ?? detectAllProviders)();
    providers = mapProviderProbes(rawProviders);
  } catch (err) {
    warnings.push(
      `CAAMP provider detection warning: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // 3. Global delivery audit (read-only)
  let globalDeliveryHealthy = false;
  let globalDeliveryRemedy: string | null = null;
  let legacyHomeDetected = false;
  try {
    const delivery = await auditGlobalDelivery({
      home: homeDir,
      path: join(homeDir, '.cleo'),
      canonicalTarget: cleoHome,
    });
    globalDeliveryHealthy = delivery.healthy;
    globalDeliveryRemedy = delivery.remedy;
    legacyHomeDetected = delivery.link.state === 'directory';
  } catch (err) {
    warnings.push(
      `Global delivery audit warning: ${err instanceof Error ? err.message : String(err)}`,
    );
    // Fallback read-only check on ~/.cleo symlink vs real dir
    try {
      const legacyPath = join(homeDir, '.cleo');
      if (existsSync(legacyPath) && !lstatSync(legacyPath).isSymbolicLink()) {
        legacyHomeDetected = true;
      }
    } catch {
      /* ignore stat error */
    }
  }

  // 4. Global store & migration journal (strictly immutable read-only)
  const globalDbPath = resolveDualScopeDbPath('global', undefined, cleoHome);
  const globalDbExists = existsSync(globalDbPath);
  const globalPendingMigrations = globalDbExists
    ? countPendingMigrationsImmutable(globalDbPath, GLOBAL_LINEAGES, warnings)
    : 0;
  const globalLegacyExists = LEGACY_GLOBAL_DB_FILES.some((f) => existsSync(join(cleoHome, f)));

  // 5. Projects (registered + optional current projectRoot, strictly read-only)
  const seenPaths = new Set<string>();
  const projects: OnboardingProjectRef[] = [];
  let supersededStoresCount = 0;

  for (const reg of readRegisteredProjectsImmutable(globalDbPath, warnings)) {
    if (seenPaths.has(reg.projectPath)) continue;
    seenPaths.add(reg.projectPath);
    const inspected = inspectProjectReadOnly(
      reg.projectPath,
      globalDbPath,
      reg.projectId,
      reg.displayName,
      warnings,
    );
    projects.push(inspected.ref);
    supersededStoresCount += inspected.supersededCount;
  }

  if (options.projectRoot && !seenPaths.has(options.projectRoot)) {
    seenPaths.add(options.projectRoot);
    const inspected = inspectProjectReadOnly(
      options.projectRoot,
      globalDbPath,
      null,
      null,
      warnings,
    );
    projects.push(inspected.ref);
    supersededStoresCount += inspected.supersededCount;
  }

  const exodusNeeded =
    globalLegacyExists || projects.some((p) => p.hasLegacyStores && !p.hasConsolidatedDb);

  const hasExistingData =
    globalDbExists ||
    globalLegacyExists ||
    legacyHomeDetected ||
    projects.some(
      (p) => p.initialized || p.hasConsolidatedDb || p.hasLegacyStores || p.hasLegacyJson,
    );

  return {
    detectedAt: now,
    platform: process.platform,
    nodeVersion: process.version,
    installKind: hasExistingData ? 'existing' : 'fresh',
    update,
    providers,
    projects,
    globalDeliveryHealthy,
    globalDeliveryRemedy,
    globalPendingMigrations,
    exodusNeeded,
    supersededStoresCount,
    legacyHomeDetected,
    warnings,
  };
}
