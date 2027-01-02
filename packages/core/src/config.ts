/**
 * Configuration engine for CLEO V2.
 *
 * Resolution priority: CLI flags > Environment vars > Project config > Global config > Defaults
 *
 * @epic T4454
 * @task T4458
 * @task T067
 */

import { existsSync, lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CleoConfig, ConfigSource, ResolvedValue } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  MemoryBackendName,
  MemoryBackendSetting,
} from '@cleocode/contracts/memory/backend.js';
import { DEFAULT_ORCA_AGENTS } from '@cleocode/contracts/orca-execution.js';
import type { ProjectResumeAnchors } from '@cleocode/paths';
import { migrateLegacyConfigKeys, resolveLegacyConfigKey } from './config/legacy-keys.js';
import { CleoError } from './errors.js';
// Import from the dependency-free leaf (NOT ./llm/role-resolver.js) so this
// module's eager DEFAULTS read cannot enter role-resolver's circular import
// chain and hit a temporal-dead-zone ReferenceError. See llm/fallback-model.ts.
import { IMPLICIT_FALLBACK_MODEL } from './llm/fallback-model.js';
import {
  ensureGlobalConfigMigrated,
  GLOBAL_CONFIG_FILE_MODE,
  legacyGlobalConfigPaths,
  readGlobalConfigSync,
} from './llm/global-config-migration.js';
import { getCleoHome, getConfigPath, getGlobalConfigPath } from './paths.js';
import { atomicWriteJson } from './store/atomic.js';
import { readJson, saveJson } from './store/json.js';
import { resolveHierarchyPolicy } from './tasks/hierarchy-policy.js';

/** Default configuration values. */
const DEFAULTS: CleoConfig = {
  version: '2.10.0',
  output: {
    defaultFormat: 'json',
    showColor: true,
    showUnicode: true,
    showProgressBars: true,
    dateFormat: 'relative',
  },
  backup: {
    maxOperationalBackups: 10,
    maxSafetyBackups: 5,
    compressionEnabled: false,
  },
  hierarchy: {
    maxDepth: 3,
    maxSiblings: 0,
    cascadeDelete: false,
    maxActiveSiblings: 0,
    countDoneInLimit: false,
    enforcementProfile: 'llm-agent-first',
  },
  session: {
    autoStart: false,
    requireNotes: false,
    multiSession: false,
  },
  enforcement: {
    acceptance: {
      mode: 'block',
      requiredForPriorities: ['critical', 'high', 'medium', 'low'],
      minimumCriteria: 3,
    },
    session: { requiredForMutate: true },
  },
  verification: {
    enabled: true,
    maxRounds: 3,
    requiredGates: ['implemented', 'testsPassed', 'qaPassed'],
  },
  lifecycle: {
    mode: 'strict',
  },
  logging: {
    level: 'info',
    filePath: 'logs/cleo.log',
    maxFileSize: 10 * 1024 * 1024, // 10MB
    maxFiles: 5,
    auditRetentionDays: 90,
    archiveBeforePrune: true,
  },
  sharing: {
    mode: 'none',
    commitAllowlist: [],
    denylist: [],
  },
  signaldock: {
    enabled: false,
    mode: 'http',
    endpoint: 'http://localhost:4000',
    agentPrefix: 'cleo-',
    privacyTier: 'private',
  },
  brain: {
    autoCapture: true,
    captureFiles: false,
    captureWork: false,
    embedding: {
      enabled: true,
      provider: 'local' as const,
      allowModelDownload: false,
    },
    memoryBridge: {
      autoRefresh: true,
      contextAware: true,
      maxTokens: 2000,
      mode: 'cli' as const,
    },
    summarization: {
      enabled: true,
    },
    llmExtraction: {
      enabled: true,
      // Default model centralised in `llm/role-resolver.ts` (T9255 grep guard:
      // model literal must live ONLY in `packages/core/src/llm/`).
      model: IMPLICIT_FALLBACK_MODEL,
      minImportance: 0.6,
      maxExtractions: 7,
      maxTranscriptChars: 60000,
    },
    // T13058 · D11255: automatic dream runs (daemon tick, briefing) are off.
    dream: {
      auto: false,
    },
  },
  auth: {
    // T9410 — Claude Code OAuth import gated behind explicit opt-in.
    // Mirrors Hermes Agent PR #4210: aux fallback chains cannot silently
    // read `~/.claude/.credentials.json` without the operator's consent.
    claudeCodeConsentGiven: false,
    // T9411 — Cooperative write-back to ~/.claude/.credentials.json is ON
    // by default per OQ-1 in `cleo docs fetch e-config-auth-unify`. CLEO still
    // never creates Claude Code's file unless the operator has consented;
    // this default only governs whether an existing file gets co-written.
    cooperativeWriteBack: true,
  },
  // T10513 — Lead↔Worker Max-N loop is OFF by default. `'passive'` preserves
  // the legacy compute-from-manifest roll-up behaviour. Flip to `'active'`
  // (via project or global `.cleo/config.json`, key `leadRollup.mode`) to
  // enable the Lead-initiated retry signals scaffolded by E-VALIDATOR-ROLE
  // (T10383). The active runtime itself ships in T10512.
  leadRollup: {
    mode: 'passive',
  },
  // T14356 — the lead/worker split (epic T14351) is OFF by default.
  orchestrate: {
    orca: { agents: DEFAULT_ORCA_AGENTS },
    leadWorker: {
      v1: false,
    },
  },
  // T11984: daemon lifecycle — postinstall respects operator state by default.
  // Set daemon.autoStart = false (via global config.json) for a persistent
  // opt-out that survives npm upgrades.
  daemon: {
    autoStart: true,
  },
};

/** Environment variable to config path mapping. */
const ENV_MAP: Record<string, string> = {
  CLEO_FORMAT: 'output.defaultFormat',
  CLEO_OUTPUT_DEFAULT_FORMAT: 'output.defaultFormat',
  CLEO_OUTPUT_SHOW_COLOR: 'output.showColor',
  CLEO_OUTPUT_SHOW_UNICODE: 'output.showUnicode',
  CLEO_OUTPUT_SHOW_PROGRESS_BARS: 'output.showProgressBars',
  CLEO_OUTPUT_DATE_FORMAT: 'output.dateFormat',
  CLEO_HIERARCHY_MAX_DEPTH: 'hierarchy.maxDepth',
  CLEO_HIERARCHY_MAX_SIBLINGS: 'hierarchy.maxSiblings',
  CLEO_HIERARCHY_MAX_ACTIVE_SIBLINGS: 'hierarchy.maxActiveSiblings',
  CLEO_HIERARCHY_ENFORCEMENT_PROFILE: 'hierarchy.enforcementProfile',
  CLEO_SESSION_AUTO_START: 'session.autoStart',
  CLEO_SESSION_REQUIRE_NOTES: 'session.requireNotes',
  CLEO_LIFECYCLE_MODE: 'lifecycle.mode',
  CLEO_LOG_LEVEL: 'logging.level',
  CLEO_LOG_FILE: 'logging.filePath',
  CLEO_AUDIT_RETENTION_DAYS: 'logging.auditRetentionDays',
  CLEO_SIGNALDOCK_ENABLED: 'signaldock.enabled',
  CLEO_SIGNALDOCK_ENDPOINT: 'signaldock.endpoint',
  // T13523: `false` stops read-only graph queries from refreshing the index inline.
  CLEO_NEXUS_AUTO_REFRESH: 'nexus.autoRefresh.enabled',
};

/**
 * Read the environment override for a config path, if one is set.
 *
 * For readers that resolve config through the registry, which does not apply
 * {@link ENV_MAP} itself.
 *
 * @param path - Dotted config path, e.g. `nexus.autoRefresh.enabled`.
 * @returns The parsed env value, or `undefined` when no mapped variable is set.
 */
export function readEnvOverride(path: string): unknown {
  for (const [envKey, configPath] of Object.entries(ENV_MAP)) {
    const value = process.env[envKey];
    if (configPath === path && value !== undefined) return parseEnvValue(value);
  }
  return undefined;
}

/**
 * Get a value at a dotted path from an object.
 */
function getNestedValue(obj: Record<string, unknown>, path: string): unknown {
  const parts = path.split('.');
  let current: unknown = obj;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/**
 * Set a value at a dotted path in an object (mutates).
 */
function setNestedValue(obj: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let current: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    if (current[part] === undefined || typeof current[part] !== 'object') {
      current[part] = {};
    }
    current = current[part] as Record<string, unknown>;
  }
  current[parts[parts.length - 1]!] = value;
}

/**
 * Deep merge two objects. Source values override target values.
 * Arrays are replaced (not merged).
 */
function deepMerge(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): Record<string, unknown> {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    const sourceVal = source[key];
    const targetVal = result[key];
    if (
      sourceVal !== null &&
      typeof sourceVal === 'object' &&
      !Array.isArray(sourceVal) &&
      targetVal !== null &&
      typeof targetVal === 'object' &&
      !Array.isArray(targetVal)
    ) {
      result[key] = deepMerge(
        targetVal as Record<string, unknown>,
        sourceVal as Record<string, unknown>,
      );
    } else {
      result[key] = sourceVal;
    }
  }
  return result;
}

/**
 * Parse an environment variable value to the appropriate type.
 */
function parseEnvValue(value: string): unknown {
  if (value === 'true') return true;
  if (value === 'false') return false;
  const num = Number(value);
  if (!Number.isNaN(num) && value.trim() !== '') return num;
  return value;
}

/**
 * Load and merge configuration from all sources.
 * Priority: defaults < global config < project config < environment vars
 *
 * @deprecated Use `resolveCleoConfig` from `@cleocode/core/config/registry` instead.
 *   The new resolver is driven by the ConfigManifest contract (T9876) and is the
 *   SSoT for cascade resolution. Tracked for rewire under T9879.
 */
export async function loadConfig(cwd?: string): Promise<CleoConfig> {
  // Resolve profile defaults only after merging explicit configuration.
  let merged: Record<string, unknown> = JSON.parse(JSON.stringify(DEFAULTS));
  merged.hierarchy = { cascadeDelete: DEFAULTS.hierarchy.cascadeDelete };

  // Layer 1: Global config (read-only: resolves canonical path, falls back to legacy)
  const globalConfig = readGlobalConfigSync();
  if (globalConfig) {
    migrateLegacyConfigKeys(globalConfig);
    merged = deepMerge(merged, globalConfig);
  }

  // Layer 2: Project config
  const projectConfig = await readJson<Record<string, unknown>>(getConfigPath(cwd));
  if (projectConfig) {
    migrateLegacyConfigKeys(projectConfig);
    // Map pinoLogging config key to the logging section used by the pino logger factory
    if (projectConfig.pinoLogging && typeof projectConfig.pinoLogging === 'object') {
      merged.logging = deepMerge(
        (merged.logging ?? {}) as Record<string, unknown>,
        projectConfig.pinoLogging as Record<string, unknown>,
      );
    }
    merged = deepMerge(merged, projectConfig);
  }

  // Layer 3: Environment variables
  for (const [envKey, configPath] of Object.entries(ENV_MAP)) {
    const envValue = process.env[envKey];
    if (envValue !== undefined) {
      setNestedValue(merged, configPath, parseEnvValue(envValue));
    }
  }

  // merged starts from DEFAULTS and is built via deep merge, then profile resolution.
  // Partial<CleoConfig> provides the structural overlap for a safe assertion.
  const config = merged as Partial<CleoConfig> as CleoConfig;
  config.hierarchy = { ...resolveHierarchyPolicy(config), ...config.hierarchy };
  return config;
}

/**
 * Get a single config value with source tracking.
 * Returns the value and which source it came from.
 *
 * @deprecated Use `getConfigValue` from `@cleocode/core/config/registry` instead.
 *   The registry helper resolves over the ConfigManifest cascade (T9876). The
 *   ResolvedValue source-tracking shape is being reconsidered under T9879 —
 *   callers that need provenance should follow that thread.
 */
export async function getConfigValue<T>(path: string, cwd?: string): Promise<ResolvedValue<T>> {
  const reserved = await reservedResumeAnchorsRegistry(path);
  if (reserved) {
    // @sync-invariant none:input-shape the cascade has no source for a manifest-only key
    throw reserved.projectResumeAnchorsRefusal(
      `${path} has no cascade source; read it with --scope project.`,
    );
  }
  path = resolveLegacyConfigKey(path);
  // Check environment variables first
  for (const [envKey, configPath] of Object.entries(ENV_MAP)) {
    if (configPath === path && process.env[envKey] !== undefined) {
      return {
        value: parseEnvValue(process.env[envKey]!) as T,
        source: 'env' as ConfigSource,
      };
    }
  }

  // Check project config
  const projectConfig = await readJson<Record<string, unknown>>(getConfigPath(cwd));
  if (projectConfig) {
    migrateLegacyConfigKeys(projectConfig);
    const val = getNestedValue(projectConfig, path);
    if (val !== undefined) {
      return { value: val as T, source: 'project' as ConfigSource };
    }
  }

  // Check global config (read-only: resolves canonical path, falls back to legacy)
  const globalConfig = readGlobalConfigSync();
  if (globalConfig) {
    migrateLegacyConfigKeys(globalConfig);
    const val = getNestedValue(globalConfig, path);
    if (val !== undefined) {
      return { value: val as T, source: 'global' as ConfigSource };
    }
  }

  // Fall back to defaults
  const defaultVal = getNestedValue({ ...DEFAULTS } as Record<string, unknown>, path);
  return { value: defaultVal as T, source: 'default' as ConfigSource };
}

/**
 * Get a raw config value from the project config file only (no cascade).
 * Returns undefined if the key is not found.
 * Used by the engine layer for simple key lookups without source tracking.
 *
 * @deprecated Use `getConfigValue` from `@cleocode/core/config/registry` with
 *   `scope: 'project'` instead. Tracked for rewire under T9879.
 * @task T4789
 */
export async function getRawConfigValue(key: string, cwd?: string): Promise<unknown> {
  const reserved = await reservedResumeAnchorsRegistry(key);
  if (reserved) {
    return reserved.getConfigValue(key, { scope: 'project', projectRoot: cwd ?? '' });
  }
  const configPath = getConfigPath(cwd);
  const config = await readJson<Record<string, unknown>>(configPath);
  if (!config) return undefined;
  migrateLegacyConfigKeys(config);

  if (!key) return config;

  return getNestedValue(config, resolveLegacyConfigKey(key));
}

/**
 * Get the full raw project config (no cascade).
 * Returns null if no config file exists.
 *
 * @deprecated Use `resolveCleoConfig` from `@cleocode/core/config/registry`
 *   with `scope: 'project'` instead. Returns `{}` for missing files rather
 *   than `null`. Tracked for rewire under T9879.
 * @task T4789
 */
export async function getRawConfig(cwd?: string): Promise<Record<string, unknown> | null> {
  return readJson<Record<string, unknown>>(getConfigPath(cwd));
}

/**
 * The value in effect for a key that no config file sets and {@link DEFAULTS}
 * leaves out, so that `cleo config get` can show it (T16481).
 *
 * @param key - Dot-separated config key.
 * @returns The value, or `undefined` when unset means there is none.
 */
export function unsetConfigValueInEffect(key: string): unknown {
  return key === 'brain.backend' ? 'sqlite' : undefined;
}

/** Whether a path names anything at all, a link to nowhere included. */
function isPathTaken(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/**
 * The code of the refusal to set `akb` in a build without the engine file.
 *
 * @task T16792
 */
export const MEMORY_BACKEND_UNAVAILABLE = 'E_MEMORY_BACKEND_UNAVAILABLE';

/** Why `akb` cannot be used in such a build (T16792). */
const NO_AKB_ENGINE =
  'this CLEO has no AKB engine. The published package leaves it out, and the memory pilot runs only from a source checkout, where Git restores a lost engine file. SQLite answers.';

/** What is wrong with `akb` in one config file, and the command that puts it back (T16792). */
function akbProblemIn(scope: string): string {
  return `brain.backend in the ${scope} config is "akb", but ${NO_AKB_ENGINE} Put it back: cleo config set brain.backend sqlite --scope ${scope}`;
}

/**
 * Why an `akb` in one config file is not used, for whoever prints that file.
 *
 * @param scope - The config file that says `akb`.
 * @returns The reason and the way back, or `undefined` when this build has the engine file.
 * @task T16792
 */
export async function unusedAkbSetting(scope: 'project' | 'global'): Promise<string | undefined> {
  const { hasAkbEngine } = await import('./memory/pilot/akb-engine-place.js');
  return hasAkbEngine() ? undefined : akbProblemIn(scope);
}

/**
 * The backend a value names, if any, every name there is, and whether this
 * build can run it. Loaded only when the setting is used.
 */
async function memoryBackendOf(
  value: unknown,
): Promise<{ backend: MemoryBackendName | undefined; names: string; runs: boolean }> {
  const { MEMORY_BACKEND_NAMES } = await import('@cleocode/contracts/memory/backend.js');
  const backend = MEMORY_BACKEND_NAMES.find((name) => name === value);
  return {
    backend,
    names: MEMORY_BACKEND_NAMES.map((name) => `"${name}"`).join(', '),
    runs: backend !== 'akb' || (await import('./memory/pilot/akb-engine-place.js')).hasAkbEngine(),
  };
}

/**
 * Read `brain.backend`, the switch for the AKB memory pilot (T16115): the
 * project config first, then the global one, else `sqlite`.
 *
 * Unlike {@link loadConfig}, which skips an unreadable global config without a
 * word, any file that cannot be read, any other value, and `akb` in a build
 * without the engine file (T16792) count as `sqlite` and come back with a
 * `problem`. A link to nowhere and a project file that holds only `null` are
 * unreadable; only a missing file is silently skipped. The problem names no file
 * content, since the global config can hold provider keys.
 *
 * It is not in {@link DEFAULTS}, so no config output changes while it is unset.
 *
 * @param projectRoot - Project whose config is read.
 * @returns The backend to use, and why the configured value was not used.
 * @task T16115
 */
export async function readMemoryBackendSetting(projectRoot: string): Promise<MemoryBackendSetting> {
  const unreadable: MemoryBackendSetting = {
    backend: 'sqlite',
    problem: 'A CLEO config file cannot be read, so brain.backend counts as "sqlite".',
  };
  let layers: [scope: string, config: unknown][];
  try {
    const projectPath = getConfigPath(projectRoot);
    const project = await readJson(projectPath);
    // Both readers treat a link to nowhere as a missing file, and readJson
    // returns null for a file that holds null.
    if (project === null && isPathTaken(projectPath)) return unreadable;
    const globalPaths = [getGlobalConfigPath(), ...legacyGlobalConfigPaths()];
    if (globalPaths.some((path) => !existsSync(path) && isPathTaken(path))) return unreadable;
    layers = [
      ['project', project],
      ['global', readGlobalConfigSync({ throwOnMalformed: true })],
    ];
  } catch {
    return unreadable;
  }
  for (const [scope, config] of layers) {
    if (config === null) continue;
    let value: unknown = config;
    for (const key of ['brain', 'backend']) {
      if (value === undefined) break;
      // Not an object: null is no valid value, so it is reported below.
      value =
        typeof value === 'object' && value !== null && !Array.isArray(value)
          ? (value as Record<string, unknown>)[key]
          : null;
    }
    if (value === undefined) continue;
    const { backend, names, runs } = await memoryBackendOf(value);
    if (backend && runs) return { backend };
    if (backend) return { backend: 'sqlite', problem: akbProblemIn(scope) };
    return {
      backend: 'sqlite',
      problem: `brain.backend in the ${scope} config is none of ${names}, so it counts as "sqlite".`,
    };
  }
  return { backend: 'sqlite' };
}

/**
 * Parse a string value into its appropriate JS type.
 * Handles booleans, null, integers, floats, and JSON.
 * @task T4789
 */
export function parseConfigValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null') return null;
  if (/^-?\d+$/.test(value)) return parseInt(value, 10);
  if (/^-?\d+\.\d+$/.test(value)) return parseFloat(value);
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** The config registry module, loaded only for the reserved namespace. */
type ConfigRegistry = typeof import('./config/registry.js');

/**
 * Load the registry when a key addresses the reserved resume-anchor
 * namespace (T15144). The cheap `project` segment test keeps the registry and
 * its schemas off every ordinary config read; the registry owns the predicate.
 */
async function reservedResumeAnchorsRegistry(key: string): Promise<ConfigRegistry | null> {
  if (key.trim().split('.')[0] !== 'project') return null;
  const registry = await import('./config/registry.js');
  return registry.isProjectResumeAnchorsKey(key) ? registry : null;
}

/** Minimal shape check; the identity-bound writer validates the full declaration. */
function isAnchorsShape(value: unknown): value is ProjectResumeAnchors {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'schemaVersion' in value &&
    'projectId' in value &&
    'rootTaskIds' in value &&
    'source' in value
  );
}

/**
 * Parse the strict `{ expectedProjectId, anchors }` request: JSON text or an
 * object, exactly those two keys, anchors a declaration or explicit null.
 */
function parseResumeAnchorsRequest(
  registry: ConfigRegistry,
  value: unknown,
): { expectedProjectId: string; anchors: ProjectResumeAnchors | null } {
  let request: unknown = value;
  if (typeof value === 'string') {
    try {
      request = JSON.parse(value) as unknown;
    } catch {
      // @sync-invariant none:input-shape unparseable request text is refused before any read or write
      throw registry.projectResumeAnchorsRefusal('The resume-anchor request is not valid JSON.');
    }
  }
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    // @sync-invariant none:input-shape a non-object request is refused before any read or write
    throw registry.projectResumeAnchorsRefusal('The resume-anchor request must be a JSON object.');
  }
  const keys = Object.keys(request).sort();
  const expectedProjectId = 'expectedProjectId' in request ? request.expectedProjectId : undefined;
  const anchors = 'anchors' in request ? request.anchors : undefined;
  if (
    keys.join(',') !== 'anchors,expectedProjectId' ||
    typeof expectedProjectId !== 'string' ||
    (anchors !== null && !isAnchorsShape(anchors))
  ) {
    // @sync-invariant none:input-shape partial, extra or unsupported fields never clear implicitly
    throw registry.projectResumeAnchorsRefusal(
      'The request needs exactly expectedProjectId and anchors (a declaration, or null to clear).',
    );
  }
  return { expectedProjectId, anchors };
}

/**
 * Replace or explicitly clear project resume anchors in `.cleo/project.json`
 * through the identity-bound manifest writer (T15144). Only the exact key, the
 * project scope and an explicit root are accepted; no runtime config file is
 * read or written. The value returned is the writer's committed readback.
 */
async function setProjectResumeAnchors(
  registry: ConfigRegistry,
  key: string,
  value: unknown,
  cwd: string | undefined,
  opts: { global?: boolean } | undefined,
): Promise<{ key: string; value: unknown; scope: 'project' }> {
  if (key.trim() !== registry.PROJECT_RESUME_ANCHORS_KEY || opts?.global || cwd === undefined) {
    // @sync-invariant none:input-shape nested, global or rootless forms are refused before any write
    throw registry.projectResumeAnchorsRefusal(
      `${key} is written only as ${registry.PROJECT_RESUME_ANCHORS_KEY} with --scope project and an explicit project root.`,
    );
  }
  const request = parseResumeAnchorsRequest(registry, value);
  const { writeProjectResumeAnchors } = await import('./project-info.js');
  return {
    key: registry.PROJECT_RESUME_ANCHORS_KEY,
    scope: 'project',
    value: writeProjectResumeAnchors(cwd, request.expectedProjectId, request.anchors),
  };
}

/**
 * Set a config value in the project or global config file (dot-notation supported).
 * Creates intermediate objects as needed. Parses string values into
 * appropriate types (boolean, number, null, JSON).
 * @task T4789
 * @task T4795
 */
export async function setConfigValue(
  key: string,
  value: unknown,
  cwd?: string,
  opts?: { global?: boolean },
): Promise<{ key: string; value: unknown; scope: 'project' | 'global' }> {
  const reserved = await reservedResumeAnchorsRegistry(key);
  if (reserved) return setProjectResumeAnchors(reserved, key, value, cwd, opts);
  // T13787: the override cap is owner-only and sealed outside config.json.
  if (key === 'evidence.overrideCapPerSession') {
    const [{ refuseOverrideCapWrite }, { getProjectRoot }] = await Promise.all([
      import('./security/override-cap-setting.js'),
      import('./project-scope.js'),
    ]);
    // @sync-invariant none:local-only owner-only setting refused before any write; config.json is untouched
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      await refuseOverrideCapWrite(cwd ?? getProjectRoot(), parseConfigValue(value)),
    );
  }
  // T14403: counted reviewer workers are owner-only and sealed outside config.json.
  if (key === 'review.workers.counted') {
    const [{ refuseReviewWorkersCountedWrite }, { getProjectRoot }] = await Promise.all([
      import('./security/review-workers-setting.js'),
      import('./project-scope.js'),
    ]);
    // @sync-invariant none:local-only owner-only setting refused before any write; config.json is untouched
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      await refuseReviewWorkersCountedWrite(cwd ?? getProjectRoot(), parseConfigValue(value)),
    );
  }
  const parsed = parseConfigValue(value);
  // A key below `brain.backend` would make the name an object, never a name (T16481).
  const brain = /^brain\.backend(\.|$)/.test(key)
    ? { backend: key === 'brain.backend' ? parsed : undefined }
    : key === 'brain'
      ? parsed
      : null;
  if (typeof brain === 'object' && brain !== null && 'backend' in brain) {
    const { backend, names, runs } = await memoryBackendOf(brain.backend);
    if (!backend)
      // @sync-invariant none:input-shape an unknown backend is refused before any write
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `brain.backend must be one of ${names}. Nothing was changed.`,
        { fix: 'cleo config set brain.backend sqlite' },
      );
    if (!runs)
      // @sync-invariant none:local-only a backend this build cannot run is refused before any write
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `brain.backend cannot be "${backend}": ${NO_AKB_ENGINE} Nothing was changed.`,
        { codeName: MEMORY_BACKEND_UNAVAILABLE, fix: 'cleo config set brain.backend sqlite' },
      );
  }
  const sideFiles = /^sideFiles(\.|$)/.test(key)
    ? await import('./harness/side-file-setting.js')
    : null;
  if (sideFiles) {
    const { SIDE_FILE_EXCLUDE, SIDE_FILE_SETTING } = sideFiles;
    const given: Record<string, unknown> =
      key === 'sideFiles' && typeof parsed === 'object' && parsed !== null
        ? { ...parsed }
        : { [key.slice('sideFiles.'.length)]: parsed };
    const { mode, exclude, ...unknown } = given;
    if (
      Object.keys(unknown).length > 0 ||
      (exclude !== undefined && !sideFiles.isFolderList(exclude))
    )
      // @sync-invariant none:input-shape a broken list would exclude nothing without a word
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `${SIDE_FILE_EXCLUDE} must be a list of folders; ${SIDE_FILE_SETTING} is the only other setting. Nothing was changed.`,
        { fix: `cleo config set ${SIDE_FILE_EXCLUDE} '[".capture"]'` },
      );
    if (
      (mode !== undefined || exclude === undefined) &&
      !sideFiles.SIDE_FILE_MODES.some((known) => known === mode)
    )
      // @sync-invariant none:input-shape an unknown mode is refused before any write
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `${sideFiles.SIDE_FILE_SETTING} must be one of ${sideFiles.SIDE_FILE_MODES.join(', ')}. Nothing was changed.`,
        {
          fix: `cleo config set ${sideFiles.SIDE_FILE_SETTING} ${sideFiles.DEFAULT_SIDE_FILE_MODE}`,
        },
      );
  }
  if (opts?.global) ensureGlobalConfigMigrated();
  const configPath = opts?.global ? getGlobalConfigPath() : getConfigPath(cwd);

  // The global config can hold provider keys: owner-only (T14221).
  const mode = opts?.global ? GLOBAL_CONFIG_FILE_MODE : undefined;

  // Ensure file exists atomically (crash-safe bootstrap, T11997)
  if (!existsSync(configPath)) {
    await atomicWriteJson(configPath, {}, { mode });
  }

  const config = (await readJson<Record<string, unknown>>(configPath)) ?? {};
  // Write-new (T14375): a legacy key in the file moves to its new home on any
  // write, and a write to a legacy key path lands on the new path.
  migrateLegacyConfigKeys(config);
  const targetKey = resolveLegacyConfigKey(key);

  const changed = sideFiles && key === sideFiles.SIDE_FILE_EXCLUDE ? key : 'sideFiles.mode';
  const switched = sideFiles && getNestedValue(config, changed);
  setNestedValue(config, targetKey, parsed);
  // T16578: recorded before the write, so the check on side files is never turned off unseen.
  sideFiles?.recordSideFileSwitch(opts?.global ? getCleoHome() : dirname(configPath), {
    scope: opts?.global ? 'global' : 'project',
    ...(changed === sideFiles.SIDE_FILE_EXCLUDE && { key: changed }),
    from: switched,
    to: getNestedValue(config, changed),
  });

  await saveJson(configPath, config, { mode });

  return { key: targetKey, value: parsed, scope: opts?.global ? 'global' : 'project' };
}

// ---------------------------------------------------------------------------
// Strictness Presets (@task T067)
// ---------------------------------------------------------------------------

/** Valid preset names. */
export type StrictnessPreset = 'strict' | 'standard' | 'minimal';

/** A preset definition: the config keys it sets and a human description. */
export interface PresetDefinition {
  /** Short summary of what this preset enforces. */
  description: string;
  /** Flat dot-notation key/value pairs applied to project config. */
  values: Record<string, unknown>;
}

/**
 * All three strictness presets.
 *
 * strict   — block on missing AC, require sessions, enforce lifecycle pipeline
 * standard — warn on missing AC, optional sessions, advisory pipeline
 * minimal  — no AC checking, no session requirement, lifecycle off
 */
export const STRICTNESS_PRESETS: Record<StrictnessPreset, PresetDefinition> = {
  strict: {
    description:
      'Block on missing acceptance criteria, require sessions, enforce lifecycle pipeline.',
    values: {
      'session.autoStart': false,
      'session.requireNotes': true,
      'session.multiSession': false,
      'enforcement.acceptance.mode': 'block',
      'lifecycle.mode': 'strict',
      // T13970: the parent-epic stage gate is opt-in; the strict preset opts in.
      'lifecycle.stageGate': 'strict',
    },
  },
  standard: {
    description:
      'Warn on missing acceptance criteria, optional sessions, advisory lifecycle pipeline.',
    values: {
      'session.autoStart': false,
      'session.requireNotes': false,
      'session.multiSession': true,
      'enforcement.acceptance.mode': 'warn',
      'lifecycle.mode': 'advisory',
    },
  },
  minimal: {
    description: 'No acceptance criteria checking, no session requirement, lifecycle pipeline off.',
    values: {
      'session.autoStart': false,
      'session.requireNotes': false,
      'session.multiSession': true,
      'enforcement.acceptance.mode': 'off',
      'lifecycle.mode': 'off',
    },
  },
};

/** Result of applying a preset. */
export interface ApplyPresetResult {
  preset: StrictnessPreset;
  description: string;
  applied: Record<string, unknown>;
  scope: 'project' | 'global';
}

/**
 * Apply a strictness preset to the project (or global) config.
 * Merges preset values over existing config — keys not covered by the preset
 * are preserved unchanged.
 * Idempotent: applying the same preset twice yields the same config.
 *
 * @task T067
 */
export async function applyStrictnessPreset(
  preset: StrictnessPreset,
  cwd?: string,
  opts?: { global?: boolean },
): Promise<ApplyPresetResult> {
  const definition = STRICTNESS_PRESETS[preset];
  if (opts?.global) ensureGlobalConfigMigrated();
  const configPath = opts?.global ? getGlobalConfigPath() : getConfigPath(cwd);

  // The global config can hold provider keys: owner-only (T14221).
  const mode = opts?.global ? GLOBAL_CONFIG_FILE_MODE : undefined;

  // Ensure config file exists atomically (crash-safe bootstrap, T11997)
  if (!existsSync(configPath)) {
    await atomicWriteJson(configPath, {}, { mode });
  }

  const config = (await readJson<Record<string, unknown>>(configPath)) ?? {};

  // Apply each preset key via dot-notation setter
  for (const [key, value] of Object.entries(definition.values)) {
    setNestedValue(config, key, value);
  }

  await saveJson(configPath, config, { mode });

  return {
    preset,
    description: definition.description,
    applied: definition.values,
    scope: opts?.global ? 'global' : 'project',
  };
}

/**
 * List all available presets with their descriptions and values.
 * Used by the CLI help output.
 *
 * @task T067
 */
export function listStrictnessPresets(): Array<{
  name: StrictnessPreset;
  description: string;
  values: Record<string, unknown>;
}> {
  return (Object.entries(STRICTNESS_PRESETS) as Array<[StrictnessPreset, PresetDefinition]>).map(
    ([name, def]) => ({
      name,
      description: def.description,
      values: def.values,
    }),
  );
}
