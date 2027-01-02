/**
 * Unit tests for CLEO Launchpad onboarding state machine, atomic run store,
 * strictly read-only DETECT, unified PLAN, fail-closed executor, and golden
 * event traces (T15313, D11298).
 *
 * @task T15313
 * @epic T15310
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync as _DatabaseSyncType } from 'node:sqlite';
import type { DetectionResult } from '@cleocode/caamp';
import {
  ONBOARDING_STATES,
  ONBOARDING_VISUAL_STAGES,
  type OnboardingBackupReceipt,
  type OnboardingDetectReport,
  type OnboardingEvent,
  type OnboardingMigrationReceipt,
  type OnboardingRunRecord,
  type OnboardingState,
} from '@cleocode/contracts/onboarding.js';
import type { PortableExportResult } from '@cleocode/contracts/portable-bundle.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpgradeResult } from '../../upgrade.js';
import { probeUpdateCacheReadOnly, runOnboardingDetect } from '../detect.js';
import {
  auditUpgradeResultForOnboarding,
  countBackupCaptureErrors,
  createOnboardingExecutor,
  type OnboardingExecutorAdapters,
} from '../executor.js';
import { compareSemverVersions } from '../install-facts.js';
import { buildOnboardingPlan } from '../plan.js';
import { createOnboardingRunStore, getOnboardingRunPath } from '../run-store.js';
import {
  assertNoSecretsInRunRecord,
  createInitialRunRecord,
  findSecretInPayload,
  PRE_RECOVERY_ALLOWLIST_STATES,
  requiresVerifiedRecovery,
  transitionOnboardingRun,
} from '../state-machine.js';

const _require = createRequire(import.meta.url);
type DatabaseSync = _DatabaseSyncType;
const { DatabaseSync } = _require('node:sqlite') as {
  DatabaseSync: new (...args: ConstructorParameters<typeof _DatabaseSyncType>) => DatabaseSync;
};

/** Deterministic ISO clock advancing 1 second per tick. */
function makeClock(startIso = '2026-12-20T19:00:00.000Z'): () => string {
  let ms = Date.parse(startIso);
  return () => {
    const out = new Date(ms).toISOString();
    ms += 1000;
    return out;
  };
}

/** Snapshot every file/dir path + size + mtimeMs + sha256 under `root` to prove zero mutations. */
function snapshotTree(
  root: string,
): Map<string, { isDir: boolean; size: number; mtimeMs: number; sha256: string | null }> {
  const result = new Map<
    string,
    { isDir: boolean; size: number; mtimeMs: number; sha256: string | null }
  >();
  if (!existsSync(root)) return result;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = full.slice(root.length);
      const st = statSync(full);
      const sha256 = entry.isDirectory()
        ? null
        : createHash('sha256').update(readFileSync(full)).digest('hex');
      result.set(rel, { isDir: entry.isDirectory(), size: st.size, mtimeMs: st.mtimeMs, sha256 });
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(root);
  return result;
}

/** Compact golden trace projection: `[fromState, eventType, toState]`. */
function traceTuples(record: OnboardingRunRecord): Array<[string, string, string]> {
  return record.events.map((e) => [e.fromState, e.eventType, e.toState]);
}

/** Build a synthetic fresh DETECT report. */
function makeFreshDetectReport(
  overrides: Partial<OnboardingDetectReport> = {},
): OnboardingDetectReport {
  return {
    detectedAt: '2026-12-20T19:00:01.000Z',
    platform: 'darwin',
    nodeVersion: 'v24.16.0',
    installKind: 'fresh',
    update: {
      installedVersion: '2026.12.13',
      targetVersion: null,
      channel: 'latest',
      updateAvailable: false,
      hotfixAvailable: false,
      hotfixVersion: null,
      checkedAt: null,
      source: 'unavailable',
    },
    providers: [
      {
        id: 'claude-code',
        name: 'Claude Code',
        installed: true,
        instructionFile: 'CLAUDE.md',
        supportsSkills: true,
        supportsAgents: true,
        supportsHooks: true,
        supportsMcp: true,
      },
    ],
    projects: [
      {
        projectId: 'uninit-abcdef123456',
        displayName: 'fresh-app',
        localPath: '/tmp/fresh-app',
        initialized: false,
        hasConsolidatedDb: false,
        hasLegacyStores: false,
        hasLegacyJson: false,
        pendingMigrations: 0,
        identityState: 'uninitialized',
      },
    ],
    globalDeliveryHealthy: false,
    globalDeliveryRemedy: 'cleo doctor global-delivery --repair',
    globalPendingMigrations: 0,
    exodusNeeded: false,
    supersededStoresCount: 0,
    legacyHomeDetected: false,
    warnings: [],
    ...overrides,
  };
}

/** Build a synthetic legacy existing DETECT report. */
function makeLegacyDetectReport(
  overrides: Partial<OnboardingDetectReport> = {},
): OnboardingDetectReport {
  return {
    detectedAt: '2026-12-20T19:00:01.000Z',
    platform: 'darwin',
    nodeVersion: 'v24.16.0',
    installKind: 'existing',
    update: {
      installedVersion: '2026.12.10',
      targetVersion: '2026.12.13',
      channel: 'latest',
      updateAvailable: true,
      hotfixAvailable: false,
      hotfixVersion: null,
      checkedAt: '2026-12-20T18:00:00.000Z',
      source: 'cache',
    },
    providers: [
      {
        id: 'claude-code',
        name: 'Claude Code',
        installed: true,
        instructionFile: 'CLAUDE.md',
        supportsSkills: true,
        supportsAgents: true,
        supportsHooks: true,
        supportsMcp: true,
      },
      {
        id: 'codex',
        name: 'Codex',
        installed: true,
        instructionFile: 'AGENTS.md',
        supportsSkills: true,
        supportsAgents: false,
        supportsHooks: true,
        supportsMcp: true,
      },
    ],
    projects: [
      {
        projectId: 'proj_opaque_01',
        displayName: 'legacy-app',
        localPath: '/tmp/legacy-app',
        initialized: true,
        hasConsolidatedDb: true,
        hasLegacyStores: true,
        hasLegacyJson: true,
        pendingMigrations: 3,
        identityState: 'healthy',
      },
    ],
    globalDeliveryHealthy: false,
    globalDeliveryRemedy: 'cleo doctor global-delivery --repair',
    globalPendingMigrations: 2,
    exodusNeeded: true,
    supersededStoresCount: 1,
    legacyHomeDetected: true,
    warnings: [],
    ...overrides,
  };
}

/** Build a synthetic clean migration receipt. */
function makeReceipt(
  partial: Partial<OnboardingMigrationReceipt> = {},
): OnboardingMigrationReceipt {
  return {
    receiptId: 'rcpt_test_001',
    scope: 'project',
    projectId: 'proj_opaque_01',
    kind: 'schema_migration',
    action: 'migrate.schema',
    status: 'applied',
    appliedCount: 3,
    details: 'Applied 3 schema migrations',
    remedy: null,
    recordedAt: '2026-12-20T19:00:10.000Z',
    ...partial,
  };
}

/** Build a synthetic backup receipt. */
function makeBackupReceipt(
  partial: Partial<OnboardingBackupReceipt> = {},
): OnboardingBackupReceipt {
  return {
    backupId: 'bkp_test_001',
    createdAt: '2026-12-20T19:00:05.000Z',
    scope: 'machine',
    bundlePath: '/tmp/bkp_test_001.cleo-backup.tar.gz',
    encrypted: true,
    manifestHash: 'sha256:0123456789abcdef',
    verified: false,
    verifiedAt: null,
    captureErrorCount: 0,
    restoreHint: 'cleo backup import "/tmp/bkp_test_001.cleo-backup.tar.gz"',
    freeDiskBytes: 10_000_000_000,
    requiredDiskBytes: 2_000_000,
    ...partial,
  };
}

/** Read raw persisted JSON text for a run and assert zero secrets on disk. */
function assertRawRunFileHasNoSecrets(cleoHome: string, runId: string): void {
  const filePath = getOnboardingRunPath(runId, cleoHome);
  const raw = readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw) as OnboardingRunRecord;
  expect(findSecretInPayload(parsed)).toBeNull();
  expect(() => assertNoSecretsInRunRecord(parsed)).not.toThrow();
  expect(raw).not.toMatch(
    /sk-ant-|sk_live_|sk_test_|whsec_|ghp_|Bearer\s+|PRIVATE KEY|eyJ[A-Za-z0-9_-]+\.eyJ/,
  );
}

describe('CLEO Launchpad onboarding engine (T15313)', () => {
  let sandboxDir: string;
  let cleoHome: string;
  let stateDir: string;
  let homeDir: string;

  beforeEach(() => {
    sandboxDir = mkdtempSync(join(tmpdir(), 'cleo-launchpad-t15313-'));
    cleoHome = join(sandboxDir, 'cleo-home');
    stateDir = join(sandboxDir, 'state');
    homeDir = join(sandboxDir, 'user-home');
    mkdirSync(cleoHome, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    vi.stubEnv('CLEO_HOME', cleoHome);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(sandboxDir, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // AC1: Atomic locked local run store + secret guard + persistence
  // -------------------------------------------------------------------------
  describe('AC1: atomic locked run-record store & secret guard', () => {
    it('stays strictly read-only when loading absent state and atomically persists all required fields', async () => {
      const store = createOnboardingRunStore({ cleoHome });
      const before = snapshotTree(cleoHome);

      expect(await store.loadCurrentRun()).toBeNull();
      expect(await store.loadRun('onb_missing_001')).toBeNull();
      expect(await store.listRunIds()).toEqual([]);
      const initialIndex = await store.loadIndex();
      expect(initialIndex.preference).toBe('ask');
      expect(initialIndex.currentRunId).toBeNull();
      // No files or lockfiles created by read-only queries.
      expect(snapshotTree(cleoHome)).toEqual(before);

      // Persist a run and verify atomic save + readback.
      const run = createInitialRunRecord({
        runId: 'onb_persist_001',
        installedVersion: '2026.12.13',
        platform: 'darwin',
        now: '2026-12-20T19:00:00.000Z',
      });
      const saved = await store.saveRun(run);
      expect(saved.runId).toBe('onb_persist_001');
      expect(await store.listRunIds()).toEqual(['onb_persist_001']);
      expect((await store.loadCurrentRun())?.runId).toBe('onb_persist_001');
      expect(Object.keys(saved.stages)).toEqual([...ONBOARDING_VISUAL_STAGES]);

      // Rejects path-traversal runIds.
      await expect(store.loadRun('../escape')).rejects.toThrow(/Invalid onboarding runId/);

      // Persists offer preference independently.
      const pref = await store.savePreference('declined', '2026-12-20T19:05:00.000Z');
      expect(pref.preference).toBe('declined');
      expect((await store.loadIndex()).preference).toBe('declined');
    });

    it('rejects any secret key or credential pattern in transitions and run-store persistence', async () => {
      const store = createOnboardingRunStore({ cleoHome });
      const run = createInitialRunRecord({
        runId: 'onb_secret_guard',
        installedVersion: '2026.12.13',
        now: '2026-12-20T19:00:00.000Z',
      });

      // Secret token in event payload is rejected by the pure state machine.
      const detected = transitionOnboardingRun(
        run,
        { type: 'BEGIN_DETECT' },
        '2026-12-20T19:00:01.000Z',
      );
      expect(detected.ok).toBe(true);
      if (!detected.ok) return;

      const leakedPause = transitionOnboardingRun(
        detected.record,
        { type: 'PAUSE', reason: 'token sk-ant-api03-1234567890abcdefghijklmnop leaked' },
        '2026-12-20T19:00:02.000Z',
      );
      expect(leakedPause.ok).toBe(false);
      if (!leakedPause.ok) {
        expect(leakedPause.code).toBe('E_SECRET_DETECTED');
      }

      // Direct secret injection into run record is blocked before disk write.
      const taintedRecord: OnboardingRunRecord = {
        ...run,
        pauseReason: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signature123456',
      };
      await expect(store.saveRun(taintedRecord)).rejects.toThrow(/secret guard/i);
      expect(existsSync(getOnboardingRunPath('onb_secret_guard', cleoHome))).toBe(false);

      // Forbidden secret key names are detected recursively.
      expect(findSecretInPayload({ nested: { apiKey: 'plain-value' } })).toMatch(/apiKey/);
      expect(findSecretInPayload({ nested: { stripeSecret: 'anything' } })).toMatch(/stripeSecret/);
      expect(findSecretInPayload({ token: 'whsec_1234567890abcdef' })).toMatch(/Stripe webhook/);
      expect(findSecretInPayload({ token: 'sk_live_1234567890abcdef' })).toMatch(/secret key/);
    });
  });

  // -------------------------------------------------------------------------
  // AC2: Strictly read-only DETECT stage
  // -------------------------------------------------------------------------
  describe('AC2: strictly read-only DETECT stage', () => {
    const fakeProviders = (): DetectionResult[] => [
      {
        provider: {
          id: 'claude-code',
          toolName: 'Claude Code',
          vendor: 'Anthropic',
          agentFlag: 'claude',
          aliases: [],
          pathGlobal: join(homeDir, '.claude'),
          pathProject: '.claude',
          instructFile: 'CLAUDE.md',
          instructionReferences: [],
          pathSkills: join(homeDir, '.claude', 'skills'),
          pathProjectSkills: '.claude/skills',
          detection: { methods: ['directory'], directories: [join(homeDir, '.claude')] },
          priority: 'primary',
          status: 'active',
          agentSkillsCompatible: true,
          agentDefinitions: {
            pathProject: '.claude/agents',
            format: 'claude-code',
          },
          capabilities: {
            mcp: {
              configKey: 'mcpServers',
              configFormat: 'json',
              configPathGlobal: '',
              configPathProject: null,
              supportedTransports: ['stdio'],
              supportsHeaders: false,
            },
            harness: null,
            skills: { precedence: 'vendor-only', agentsGlobalPath: null, agentsProjectPath: null },
            hooks: {
              supported: ['PreToolUse'],
              hookConfigPath: null,
              hookConfigPathProject: '.claude/settings.local.json',
              hookFormat: 'json',
              nativeEventCatalog: 'canonical',
              canInjectSystemPrompt: false,
              canBlockTools: true,
            },
            spawn: {
              supportsSubagents: true,
              supportsProgrammaticSpawn: true,
              supportsInterAgentComms: false,
              supportsParallelSpawn: true,
              spawnMechanism: 'native',
              spawnCommand: null,
            },
          },
        },
        installed: true,
        methods: ['directory'],
        projectDetected: false,
      },
    ];

    it('aggregates fresh install metadata, update cache, and CAAMP providers with zero filesystem mutations', async () => {
      const projectRoot = join(sandboxDir, 'fresh-project');
      mkdirSync(projectRoot, { recursive: true });
      writeFileSync(
        join(stateDir, 'update-check.json'),
        JSON.stringify({
          schemaVersion: 1,
          checkedAt: '2026-12-20T18:00:00.000Z',
          ok: true,
          distTags: { latest: '2026.12.15', beta: '2026.12.16-beta.1' },
          hotfix: '2026.12.14',
        }),
      );

      const before = snapshotTree(sandboxDir);
      const report = await runOnboardingDetect({
        cleoHome,
        stateDir,
        homeDir,
        projectRoot,
        installedVersion: '2026.12.13',
        detectProviders: fakeProviders,
        now: '2026-12-20T19:00:01.000Z',
      });
      const after = snapshotTree(sandboxDir);

      // Zero files created, modified, or deleted anywhere in sandbox.
      expect(after).toEqual(before);

      expect(report.installKind).toBe('fresh');
      expect(report.update.installedVersion).toBe('2026.12.13');
      expect(report.update.targetVersion).toBe('2026.12.15');
      expect(report.update.updateAvailable).toBe(true);
      expect(report.update.hotfixAvailable).toBe(true);
      expect(report.update.hotfixVersion).toBe('2026.12.14');
      expect(report.providers).toHaveLength(1);
      expect(report.providers[0]).toMatchObject({
        id: 'claude-code',
        installed: true,
        instructionFile: 'CLAUDE.md',
        supportsSkills: true,
        supportsAgents: true,
        supportsHooks: true,
        supportsMcp: true,
      });
      expect(report.projects).toHaveLength(1);
      expect(report.projects[0]?.projectId).toMatch(/^uninit-[a-f0-9]{12}$/);
      expect(report.projects[0]?.initialized).toBe(false);
    });

    it('reads existing WAL SQLite stores immutably without creating sidecars or running migrations', async () => {
      const projectRoot = join(sandboxDir, 'existing-project');
      const projectCleo = join(projectRoot, '.cleo');
      mkdirSync(projectCleo, { recursive: true });
      writeFileSync(
        join(projectCleo, 'project.json'),
        JSON.stringify({ schemaVersion: 1, id: 'proj_real_opaque_42', name: 'Existing App' }),
      );
      writeFileSync(join(projectCleo, 'todo.json'), JSON.stringify({ tasks: [{ id: 'T1' }] }));

      // Create an existing global cleo.db (WAL mode) with nexus_project_registry and an empty journal.
      const globalDbPath = join(cleoHome, 'cleo.db');
      const gdb = new DatabaseSync(globalDbPath);
      gdb.exec('PRAGMA journal_mode = WAL;');
      gdb.exec(
        'CREATE TABLE nexus_project_registry (project_id TEXT PRIMARY KEY, project_name TEXT, project_path TEXT);',
      );
      gdb
        .prepare(
          'INSERT INTO nexus_project_registry (project_id, project_name, project_path) VALUES (?, ?, ?)',
        )
        .run('proj_real_opaque_42', 'Existing App', projectRoot);
      gdb.close();

      // Simulate vitest.setup.ts / user env setting CLEO_DIR to an unrelated directory!
      const unrelatedCleoDir = join(sandboxDir, 'unrelated-cleo-dir');
      mkdirSync(unrelatedCleoDir, { recursive: true });
      vi.stubEnv('CLEO_DIR', unrelatedCleoDir);

      // Remove any -wal/-shm sidecars so we prove DETECT does NOT recreate them!
      rmSync(`${globalDbPath}-wal`, { force: true });
      rmSync(`${globalDbPath}-shm`, { force: true });

      // Confirm project-info.json is absent so identity probe exercises the relocation path.
      expect(existsSync(join(projectCleo, 'project-info.json'))).toBe(false);

      // Create an existing project cleo.db with no __drizzle_migrations table + a superseded tasks.db.
      const projDbPath = join(projectCleo, 'cleo.db');
      const pdb = new DatabaseSync(projDbPath);
      pdb.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY);');
      pdb.close();
      writeFileSync(join(projectCleo, 'tasks.db'), 'legacy-placeholder');

      const beforeHome = snapshotTree(cleoHome);
      const beforeProject = snapshotTree(projectRoot);
      const beforeUnrelated = snapshotTree(unrelatedCleoDir);
      const before = snapshotTree(sandboxDir);
      const report = await runOnboardingDetect({
        cleoHome,
        stateDir,
        homeDir,
        projectRoot,
        installedVersion: '2026.12.13',
        detectProviders: fakeProviders,
        now: '2026-12-20T19:00:01.000Z',
      });
      const after = snapshotTree(sandboxDir);

      // Strictly zero byte/mtime/sidecar mutations in cleoHome, projectRoot, unrelated CLEO_DIR, or sandbox!
      expect(snapshotTree(cleoHome)).toEqual(beforeHome);
      expect(snapshotTree(projectRoot)).toEqual(beforeProject);
      expect(snapshotTree(unrelatedCleoDir)).toEqual(beforeUnrelated);
      expect(after).toEqual(before);
      expect(existsSync(`${globalDbPath}-wal`)).toBe(false);
      expect(existsSync(`${globalDbPath}-shm`)).toBe(false);

      expect(report.installKind).toBe('existing');
      expect(report.globalPendingMigrations).toBeGreaterThan(0);
      expect(report.supersededStoresCount).toBe(1);
      expect(report.projects).toHaveLength(1);
      expect(report.projects[0]).toMatchObject({
        projectId: 'proj_real_opaque_42',
        displayName: 'Existing App',
        initialized: true,
        hasConsolidatedDb: true,
        hasLegacyStores: true,
        hasLegacyJson: true,
      });
      expect(report.projects[0]?.pendingMigrations).toBeGreaterThan(0);
    });

    it('uses semver precedence so an older cached dist-tag is never reported as an upgrade', () => {
      expect(compareSemverVersions('2026.12.13', '2026.12.14')).toBe(-1);
      expect(compareSemverVersions('2026.12.13', '2026.12.13')).toBe(0);
      expect(compareSemverVersions('2026.12.13', '2026.12.10')).toBe(1);
      expect(compareSemverVersions('2026.12.14-beta.1', '2026.12.14')).toBe(-1);

      writeFileSync(
        join(stateDir, 'update-check.json'),
        JSON.stringify({
          schemaVersion: 1,
          checkedAt: '2026-12-20T18:00:00.000Z',
          ok: true,
          distTags: { latest: '2026.12.10' },
        }),
      );
      const probe = probeUpdateCacheReadOnly('2026.12.13', stateDir);
      expect(probe.targetVersion).toBe('2026.12.10');
      expect(probe.updateAvailable).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // AC3: Unified PLAN skeleton + fail-closed upgrade audit & executor
  // -------------------------------------------------------------------------
  describe('AC3: identical fresh/existing PLAN skeleton & fail-closed upgrade audit', () => {
    it('generates the exact same ordered stage/state/action backbone for fresh and existing installs', () => {
      const freshPlan = buildOnboardingPlan(makeFreshDetectReport(), {
        planId: 'plan_fresh',
        now: '2026-12-20T19:00:02.000Z',
      });
      const existingPlan = buildOnboardingPlan(makeLegacyDetectReport(), {
        planId: 'plan_existing',
        now: '2026-12-20T19:00:02.000Z',
      });

      // Exact same step skeleton (stage, state, action) in identical order.
      const skeleton = (steps: typeof freshPlan.steps) =>
        steps.map((s) => [s.stage, s.state, s.action]);
      expect(skeleton(freshPlan.steps)).toEqual(skeleton(existingPlan.steps));

      // Fresh install marks backup, update, exodus, legacy JSON, and schema migration as noop.
      const freshByAction = new Map(freshPlan.steps.map((s) => [s.action, s.disposition]));
      expect(freshByAction.get('backup.create')).toBe('noop');
      expect(freshByAction.get('backup.verify')).toBe('noop');
      expect(freshByAction.get('cli.self_update')).toBe('noop');
      expect(freshByAction.get('migrate.exodus')).toBe('noop');
      expect(freshByAction.get('migrate.legacy_json')).toBe('noop');
      expect(freshByAction.get('migrate.schema')).toBe('noop');
      expect(freshByAction.get('organize.workspace')).toBe('required');

      // Existing legacy install marks backup, update, exodus, legacy JSON, and schema migration as required.
      const existingByAction = new Map(existingPlan.steps.map((s) => [s.action, s.disposition]));
      expect(existingByAction.get('backup.create')).toBe('required');
      expect(existingByAction.get('backup.verify')).toBe('required');
      expect(existingByAction.get('cli.self_update')).toBe('required');
      expect(existingByAction.get('migrate.exodus')).toBe('required');
      expect(existingByAction.get('migrate.legacy_json')).toBe('required');
      expect(existingByAction.get('migrate.schema')).toBe('required');
    });

    it('enters RECOVERY_REQUIRED when any required upgrade action is not applied or skipped', async () => {
      const brokenUpgrade: UpgradeResult = {
        success: false,
        upToDate: false,
        dryRun: false,
        actions: [
          { action: 'config_file', status: 'applied', details: 'Created config.json' },
          {
            action: 'ensure_sqlite_db',
            status: 'error',
            details: 'SQLite database ensure failed: disk full',
            fix: 'cleo doctor migrations',
          },
        ],
        applied: 1,
        errors: [],
        fileChanges: [],
      };

      const audit = auditUpgradeResultForOnboarding(brokenUpgrade, {
        scope: 'project',
        projectId: 'proj_opaque_01',
        requiredActions: ['config_file', 'ensure_sqlite_db', 'nexus_registration'],
        now: '2026-12-20T19:00:10.000Z',
      });
      expect(audit.ok).toBe(false);
      expect(audit.failureError?.code).toBe('E_UPGRADE_ACTION_FAILED');
      expect(
        audit.receipts.some((r) => r.action === 'ensure_sqlite_db' && r.status === 'failed'),
      ).toBe(true);
      expect(
        audit.receipts.some((r) => r.action === 'nexus_registration' && r.status === 'failed'),
      ).toBe(true);

      // Drive the executor through MIGRATE with this failing audit and assert RECOVERY_REQUIRED.
      const store = createOnboardingRunStore({ cleoHome });
      const executor = createOnboardingExecutor({
        store,
        cleoHome,
        now: makeClock(),
        adapters: {
          detect: async () =>
            makeLegacyDetectReport({
              update: {
                ...makeLegacyDetectReport().update,
                updateAvailable: false,
                targetVersion: null,
              },
            }),
          createBackup: async () => makeBackupReceipt(),
          verifyRecovery: async () => ({ verified: true, manifestHash: 'sha256:0123456789abcdef' }),
          migrate: async () => audit.receipts,
        },
      });

      const run = await executor.startRun({
        runId: 'onb_fail_upgrade',
        installedVersion: '2026.12.13',
      });
      await executor.executeDetect(run.runId);
      await executor.dispatch(run.runId, { type: 'ACCEPT_ONBOARDING' });
      await executor.dispatch(run.runId, { type: 'SELECT_AVENUE', avenue: 'launchpad' });
      await executor.executePlan(run.runId);
      await executor.dispatch(run.runId, { type: 'CONFIRM_PLAN' });

      const stopped = await executor.runUntilInteractive(run.runId);
      expect(stopped.state).toBe('RECOVERY_REQUIRED');
      expect(stopped.resumeState).toBe('MIGRATE');
      expect(stopped.lastError?.code).toBe('E_MIGRATION_ACTION_FAILED');
      expect(stopped.stages.update_migrate.status).toBe('failed');
      assertRawRunFileHasNoSecrets(cleoHome, run.runId);
    });
  });

  // -------------------------------------------------------------------------
  // AC4: Golden event traces for all required scenarios + zero secrets
  // -------------------------------------------------------------------------
  describe('AC4: golden event traces across all onboarding scenarios', () => {
    it('golden trace 1: fresh local-only (identical trace across launchpad and ai_guided avenues)', async () => {
      const runFreshScenario = async (
        runId: string,
        avenue: 'launchpad' | 'ai_guided',
      ): Promise<OnboardingRunRecord> => {
        const store = createOnboardingRunStore({ cleoHome });
        const adapters: OnboardingExecutorAdapters = {
          detect: async () => makeFreshDetectReport(),
          createBackup: async () =>
            makeBackupReceipt({
              backupId: 'bkp_fresh_001',
              scope: 'fresh_baseline',
              bundlePath: null,
              encrypted: false,
              manifestHash: null,
              restoreHint: 'Fresh install baseline',
            }),
          verifyRecovery: async () => ({ verified: true, manifestHash: null }),
          migrate: async () => [
            makeReceipt({
              receiptId: 'rcpt_fresh_noop',
              scope: 'global',
              projectId: null,
              kind: 'noop',
              action: 'migrate.fresh_noop',
              status: 'skipped',
              appliedCount: 0,
              details: 'Fresh install no-op',
            }),
          ],
          organize: async () => [
            makeReceipt({
              receiptId: 'rcpt_org_001',
              scope: 'global',
              projectId: null,
              kind: 'organize',
              action: 'organize.workspace',
              status: 'applied',
              appliedCount: 1,
              details: 'Initialized global delivery and project scaffold',
            }),
          ],
          verifyLocal: async () => ({
            healthy: true,
            details: 'Local SQLite and providers verified',
          }),
        };

        const executor = createOnboardingExecutor({
          store,
          cleoHome,
          now: makeClock(),
          adapters,
        });

        await executor.startRun({ runId, installedVersion: '2026.12.13' });
        await executor.executeDetect(runId);
        await executor.dispatch(runId, { type: 'ACCEPT_ONBOARDING' });
        await executor.dispatch(runId, {
          type: 'SELECT_AVENUE',
          avenue,
          providerId: avenue === 'ai_guided' ? 'claude-code' : null,
        });
        await executor.executePlan(runId);
        await executor.dispatch(runId, { type: 'CONFIRM_PLAN' });
        const atSync = await executor.runUntilInteractive(runId);
        expect(atSync.state).toBe('SYNC_CHOICE');

        await executor.dispatch(runId, { type: 'CHOOSE_SYNC', mode: 'local_only' });
        const atIntro = await executor.runUntilInteractive(runId);
        expect(atIntro.state).toBe('INTRO');

        const finished = await executor.dispatch(runId, { type: 'INTRO_COMPLETED' });
        expect(finished.ok).toBe(true);
        assertRawRunFileHasNoSecrets(cleoHome, runId);
        return finished.record;
      };

      const launchpadRun = await runFreshScenario('onb_fresh_launchpad', 'launchpad');
      const aiRun = await runFreshScenario('onb_fresh_ai', 'ai_guided');

      const expectedGoldenTrace: Array<[string, string, string]> = [
        ['START', 'BEGIN_DETECT', 'DETECT'],
        ['DETECT', 'DETECT_COMPLETED', 'OFFER_ONBOARDING'],
        ['OFFER_ONBOARDING', 'ACCEPT_ONBOARDING', 'CHOOSE_AVENUE'],
        ['CHOOSE_AVENUE', 'SELECT_AVENUE', 'PLAN'],
        ['PLAN', 'PLAN_READY', 'CONFIRM_PLAN'],
        ['CONFIRM_PLAN', 'CONFIRM_PLAN', 'BACKUP'],
        ['BACKUP', 'BACKUP_COMPLETED', 'VERIFY_RECOVERY'],
        ['VERIFY_RECOVERY', 'VERIFY_RECOVERY_PASSED', 'UPDATE_CLI'],
        ['UPDATE_CLI', 'UPDATE_CLI_SKIPPED', 'MIGRATE'],
        ['MIGRATE', 'MIGRATE_COMPLETED', 'ORGANIZE'],
        ['ORGANIZE', 'ORGANIZE_COMPLETED', 'VERIFY_LOCAL'],
        ['VERIFY_LOCAL', 'VERIFY_LOCAL_PASSED', 'SYNC_CHOICE'],
        ['SYNC_CHOICE', 'CHOOSE_SYNC', 'LOCAL_READY'],
        ['LOCAL_READY', 'LOCAL_READY_CONFIRMED', 'INTRO'],
        ['INTRO', 'INTRO_COMPLETED', 'COMPLETE'],
      ];

      expect(traceTuples(launchpadRun)).toEqual(expectedGoldenTrace);
      // Cross-avenue parity: Launchpad and AI-guided produce the exact same state/event trace!
      expect(traceTuples(aiRun)).toEqual(expectedGoldenTrace);
      expect(launchpadRun.preference).toBe('completed');
      expect(launchpadRun.entitlement.status).toBe('not_required');
      expect(launchpadRun.stages.account_trial.status).toBe('skipped');
      expect(launchpadRun.stages.verify_sync.status).toBe('skipped');
      expect(launchpadRun.stages.intro.status).toBe('done');
    });

    it('golden trace 2: legacy upgrade with CLI update, migrations, trial checkout, and sync verification', async () => {
      const store = createOnboardingRunStore({ cleoHome });
      const executor = createOnboardingExecutor({
        store,
        cleoHome,
        now: makeClock(),
        adapters: {
          detect: async () => makeLegacyDetectReport(),
          createBackup: async () => makeBackupReceipt(),
          verifyRecovery: async () => ({ verified: true, manifestHash: 'sha256:0123456789abcdef' }),
          updateCli: async () => ({ kind: 'completed', newVersion: '2026.12.13' }),
          migrate: async () => [
            makeReceipt({
              kind: 'exodus',
              action: 'migrate.exodus',
              details: 'Consolidated 3 legacy DBs',
            }),
            makeReceipt({
              kind: 'schema_migration',
              action: 'migrate.schema',
              details: 'Applied 5 migrations',
            }),
          ],
          organize: async () => [
            makeReceipt({
              kind: 'organize',
              action: 'organize.global_delivery',
              scope: 'global',
              projectId: null,
            }),
          ],
          verifyLocal: async () => ({
            healthy: true,
            details: 'All legacy stores consolidated and healthy',
          }),
          accountDevice: async () => ({
            organizationId: 'org_opaque_99',
            handoffSessionId: 'handoff_opaque_01',
            requiresTrialCheckout: true,
          }),
          trialCheckout: async () => ({
            kind: 'completed',
            entitlement: {
              status: 'trial_active',
              organizationId: 'org_opaque_99',
              planTier: 'pro_trial',
              trialEndsAt: '2027-01-03T19:00:00.000Z',
              verifiedAt: '2026-12-20T19:00:20.000Z',
              handoffSessionId: 'handoff_opaque_01',
            },
          }),
          linkRestoreOrUpload: async () => ({
            details: 'Linked proj_opaque_01 and completed initial encrypted push',
          }),
          syncVerify: async () => ({
            verified: true,
            verifiedAt: '2026-12-20T19:00:25.000Z',
            remoteHead: 'head_seq_001',
            conflictCount: 0,
            recoveryKeyReady: true,
            details: 'Remote head synced with 0 conflicts and recovery key confirmed',
          }),
        },
      });

      const runId = 'onb_legacy_cloud_01';
      await executor.startRun({ runId, installedVersion: '2026.12.10' });
      await executor.executeDetect(runId);
      await executor.dispatch(runId, { type: 'ACCEPT_ONBOARDING' });
      await executor.dispatch(runId, { type: 'SELECT_AVENUE', avenue: 'launchpad' });
      await executor.executePlan(runId, { updateCli: true });
      await executor.dispatch(runId, { type: 'CONFIRM_PLAN', updateCli: true });

      const atSync = await executor.runUntilInteractive(runId);
      expect(atSync.state).toBe('SYNC_CHOICE');
      expect(atSync.installedVersion).toBe('2026.12.13');
      expect(atSync.backupReceipt?.verified).toBe(true);
      expect(atSync.migrationReceipts).toHaveLength(3);

      await executor.dispatch(runId, {
        type: 'CHOOSE_SYNC',
        mode: 'cloud_sync',
        uploadConsent: true,
        restoreConsent: false,
      });
      const atIntro = await executor.runUntilInteractive(runId);
      expect(atIntro.state).toBe('INTRO');
      expect(atIntro.entitlement.status).toBe('trial_active');
      expect(atIntro.syncVerification?.verified).toBe(true);

      const done = await executor.dispatch(runId, { type: 'INTRO_COMPLETED' });
      expect(done.ok).toBe(true);
      if (!done.ok) return;

      expect(traceTuples(done.record)).toEqual([
        ['START', 'BEGIN_DETECT', 'DETECT'],
        ['DETECT', 'DETECT_COMPLETED', 'OFFER_ONBOARDING'],
        ['OFFER_ONBOARDING', 'ACCEPT_ONBOARDING', 'CHOOSE_AVENUE'],
        ['CHOOSE_AVENUE', 'SELECT_AVENUE', 'PLAN'],
        ['PLAN', 'PLAN_READY', 'CONFIRM_PLAN'],
        ['CONFIRM_PLAN', 'CONFIRM_PLAN', 'BACKUP'],
        ['BACKUP', 'BACKUP_COMPLETED', 'VERIFY_RECOVERY'],
        ['VERIFY_RECOVERY', 'VERIFY_RECOVERY_PASSED', 'UPDATE_CLI'],
        ['UPDATE_CLI', 'UPDATE_CLI_STARTED', 'UPDATE_CLI'],
        ['UPDATE_CLI', 'UPDATE_CLI_COMPLETED', 'MIGRATE'],
        ['MIGRATE', 'MIGRATE_COMPLETED', 'ORGANIZE'],
        ['ORGANIZE', 'ORGANIZE_COMPLETED', 'VERIFY_LOCAL'],
        ['VERIFY_LOCAL', 'VERIFY_LOCAL_PASSED', 'SYNC_CHOICE'],
        ['SYNC_CHOICE', 'CHOOSE_SYNC', 'ACCOUNT_DEVICE'],
        ['ACCOUNT_DEVICE', 'ACCOUNT_DEVICE_LINKED', 'TRIAL_CHECKOUT'],
        ['TRIAL_CHECKOUT', 'TRIAL_CHECKOUT_COMPLETED', 'LINK_RESTORE_OR_UPLOAD'],
        ['LINK_RESTORE_OR_UPLOAD', 'LINK_RESTORE_OR_UPLOAD_COMPLETED', 'SYNC_VERIFY'],
        ['SYNC_VERIFY', 'SYNC_VERIFY_PASSED', 'INTRO'],
        ['INTRO', 'INTRO_COMPLETED', 'COMPLETE'],
      ]);
      assertRawRunFileHasNoSecrets(cleoHome, runId);
    });

    it('golden trace 3: failed backup blocks mutations and enters RECOVERY_REQUIRED until fixed', async () => {
      const store = createOnboardingRunStore({ cleoHome });
      let backupAttempt = 0;
      const executor = createOnboardingExecutor({
        store,
        cleoHome,
        now: makeClock(),
        adapters: {
          detect: async () =>
            makeLegacyDetectReport({
              update: {
                ...makeLegacyDetectReport().update,
                updateAvailable: false,
                targetVersion: null,
              },
            }),
          createBackup: async () => {
            backupAttempt += 1;
            if (backupAttempt === 1) {
              return makeBackupReceipt({ captureErrorCount: 2 });
            }
            return makeBackupReceipt({ backupId: 'bkp_retry_ok', captureErrorCount: 0 });
          },
          verifyRecovery: async () => ({ verified: true, manifestHash: 'sha256:0123456789abcdef' }),
          migrate: async () => [makeReceipt()],
          organize: async () => [makeReceipt({ kind: 'organize', action: 'organize.workspace' })],
          verifyLocal: async () => ({ healthy: true, details: 'OK' }),
        },
      });

      const runId = 'onb_failed_backup_01';
      await executor.startRun({ runId, installedVersion: '2026.12.13' });
      await executor.executeDetect(runId);
      await executor.dispatch(runId, { type: 'ACCEPT_ONBOARDING' });
      await executor.dispatch(runId, { type: 'SELECT_AVENUE', avenue: 'launchpad' });
      await executor.executePlan(runId);
      await executor.dispatch(runId, { type: 'CONFIRM_PLAN' });

      const failed = await executor.runUntilInteractive(runId);
      expect(failed.state).toBe('RECOVERY_REQUIRED');
      expect(failed.mutationCommitted).toBe(false);
      expect(failed.lastError?.code).toBe('E_BACKUP_CAPTURE_ERRORS');
      expect(failed.stages.backup.status).toBe('failed');

      // Retry from RECOVERY_REQUIRED succeeds cleanly and advances to SYNC_CHOICE.
      await executor.dispatch(runId, { type: 'RETRY_FROM_RECOVERY' });
      const recovered = await executor.runUntilInteractive(runId);
      expect(recovered.state).toBe('SYNC_CHOICE');
      expect(recovered.backupReceipt?.backupId).toBe('bkp_retry_ok');
      expect(recovered.backupReceipt?.verified).toBe(true);

      expect(traceTuples(recovered).slice(5, 11)).toEqual([
        ['CONFIRM_PLAN', 'CONFIRM_PLAN', 'BACKUP'],
        ['BACKUP', 'BACKUP_COMPLETED', 'RECOVERY_REQUIRED'],
        ['RECOVERY_REQUIRED', 'RETRY_FROM_RECOVERY', 'BACKUP'],
        ['BACKUP', 'BACKUP_COMPLETED', 'VERIFY_RECOVERY'],
        ['VERIFY_RECOVERY', 'VERIFY_RECOVERY_PASSED', 'UPDATE_CLI'],
        ['UPDATE_CLI', 'UPDATE_CLI_SKIPPED', 'MIGRATE'],
      ]);
      assertRawRunFileHasNoSecrets(cleoHome, runId);
    });

    it('golden trace 4: interrupted CLI update persists PAUSED, reloads across process restart, and resumes', async () => {
      const store = createOnboardingRunStore({ cleoHome });
      const clock = makeClock();
      const firstProcessExecutor = createOnboardingExecutor({
        store,
        cleoHome,
        now: clock,
        adapters: {
          detect: async () => makeLegacyDetectReport(),
          createBackup: async () => makeBackupReceipt(),
          verifyRecovery: async () => ({ verified: true, manifestHash: 'sha256:0123456789abcdef' }),
          updateCli: async () => ({
            kind: 'paused_for_restart',
            targetVersion: '2026.12.13',
            reason: 'Installed 2026.12.13; restarting under new CLI binary',
          }),
        },
      });

      const runId = 'onb_interrupted_update';
      await firstProcessExecutor.startRun({ runId, installedVersion: '2026.12.10' });
      await firstProcessExecutor.executeDetect(runId);
      await firstProcessExecutor.dispatch(runId, { type: 'ACCEPT_ONBOARDING' });
      await firstProcessExecutor.dispatch(runId, {
        type: 'SELECT_AVENUE',
        avenue: 'ai_guided',
        providerId: 'codex',
      });
      await firstProcessExecutor.executePlan(runId, { updateCli: true });
      await firstProcessExecutor.dispatch(runId, { type: 'CONFIRM_PLAN', updateCli: true });

      const paused = await firstProcessExecutor.runUntilInteractive(runId);
      expect(paused.state).toBe('PAUSED');
      expect(paused.resumeState).toBe('UPDATE_CLI');
      expect(paused.mutationCommitted).toBe(true);

      // Simulate new CLI process opening the same store under <cleoHome>.
      const secondStore = createOnboardingRunStore({ cleoHome });
      const reloaded = await secondStore.loadCurrentRun();
      expect(reloaded?.runId).toBe(runId);
      expect(reloaded?.state).toBe('PAUSED');

      const secondProcessExecutor = createOnboardingExecutor({
        store: secondStore,
        cleoHome,
        now: clock,
        adapters: {
          migrate: async () => [makeReceipt()],
          organize: async () => [makeReceipt({ kind: 'organize', action: 'organize.workspace' })],
          verifyLocal: async () => ({ healthy: true, details: 'Post-update local state verified' }),
        },
      });

      await secondProcessExecutor.dispatch(runId, { type: 'RESUME' });
      await secondProcessExecutor.dispatch(runId, {
        type: 'UPDATE_CLI_COMPLETED',
        newVersion: '2026.12.13',
      });
      const atSync = await secondProcessExecutor.runUntilInteractive(runId);
      expect(atSync.state).toBe('SYNC_CHOICE');
      expect(atSync.installedVersion).toBe('2026.12.13');

      expect(traceTuples(atSync).slice(7)).toEqual([
        ['VERIFY_RECOVERY', 'VERIFY_RECOVERY_PASSED', 'UPDATE_CLI'],
        ['UPDATE_CLI', 'UPDATE_CLI_STARTED', 'UPDATE_CLI'],
        ['UPDATE_CLI', 'PAUSE', 'PAUSED'],
        ['PAUSED', 'RESUME', 'UPDATE_CLI'],
        ['UPDATE_CLI', 'UPDATE_CLI_COMPLETED', 'MIGRATE'],
        ['MIGRATE', 'MIGRATE_COMPLETED', 'ORGANIZE'],
        ['ORGANIZE', 'ORGANIZE_COMPLETED', 'VERIFY_LOCAL'],
        ['VERIFY_LOCAL', 'VERIFY_LOCAL_PASSED', 'SYNC_CHOICE'],
      ]);
      assertRawRunFileHasNoSecrets(cleoHome, runId);
    });

    it('golden trace 5: declined trial returns safely to SYNC_CHOICE and completes Local only with local state intact', async () => {
      const store = createOnboardingRunStore({ cleoHome });
      const executor = createOnboardingExecutor({
        store,
        cleoHome,
        now: makeClock(),
        adapters: {
          detect: async () => makeFreshDetectReport(),
          createBackup: async () =>
            makeBackupReceipt({
              scope: 'fresh_baseline',
              bundlePath: null,
              encrypted: false,
              manifestHash: null,
            }),
          verifyRecovery: async () => ({ verified: true, manifestHash: null }),
          migrate: async () => [],
          organize: async () => [makeReceipt({ kind: 'organize', action: 'organize.workspace' })],
          verifyLocal: async () => ({ healthy: true, details: 'Local ready' }),
          accountDevice: async () => ({
            organizationId: 'org_opaque_55',
            handoffSessionId: 'handoff_55',
            requiresTrialCheckout: true,
          }),
          trialCheckout: async () => ({
            kind: 'declined',
            reason: 'User closed checkout without starting trial',
          }),
        },
      });

      const runId = 'onb_declined_trial';
      await executor.startRun({ runId, installedVersion: '2026.12.13' });
      await executor.executeDetect(runId);
      await executor.dispatch(runId, { type: 'ACCEPT_ONBOARDING' });
      await executor.dispatch(runId, { type: 'SELECT_AVENUE', avenue: 'launchpad' });
      await executor.executePlan(runId);
      await executor.dispatch(runId, { type: 'CONFIRM_PLAN' });
      await executor.runUntilInteractive(runId);

      // User initially chooses cloud_sync, links device, then declines trial checkout.
      await executor.dispatch(runId, {
        type: 'CHOOSE_SYNC',
        mode: 'cloud_sync',
        uploadConsent: true,
      });
      const backAtSyncChoice = await executor.runUntilInteractive(runId);
      expect(backAtSyncChoice.state).toBe('SYNC_CHOICE');
      expect(backAtSyncChoice.entitlement.status).toBe('declined');
      expect(backAtSyncChoice.syncChoice.mode).toBe('undecided');
      expect(backAtSyncChoice.migrationReceipts).toHaveLength(1);

      // User switches to local_only and finishes cleanly.
      await executor.dispatch(runId, { type: 'CHOOSE_SYNC', mode: 'local_only' });
      await executor.runUntilInteractive(runId);
      const completed = await executor.dispatch(runId, { type: 'INTRO_COMPLETED' });
      expect(completed.ok).toBe(true);
      if (!completed.ok) return;

      expect(traceTuples(completed.record).slice(12)).toEqual([
        ['SYNC_CHOICE', 'CHOOSE_SYNC', 'ACCOUNT_DEVICE'],
        ['ACCOUNT_DEVICE', 'ACCOUNT_DEVICE_LINKED', 'TRIAL_CHECKOUT'],
        ['TRIAL_CHECKOUT', 'TRIAL_CHECKOUT_DECLINED', 'SYNC_CHOICE'],
        ['SYNC_CHOICE', 'CHOOSE_SYNC', 'LOCAL_READY'],
        ['LOCAL_READY', 'LOCAL_READY_CONFIRMED', 'INTRO'],
        ['INTRO', 'INTRO_COMPLETED', 'COMPLETE'],
      ]);
      expect(completed.record.entitlement.status).toBe('declined');
      assertRawRunFileHasNoSecrets(cleoHome, runId);
    });

    it('golden trace 6: cancel before mutation yields CANCELLED; cancel after mutation yields PAUSED_SAFE without claiming rollback', async () => {
      const store = createOnboardingRunStore({ cleoHome });
      const clock = makeClock();
      const executor = createOnboardingExecutor({
        store,
        cleoHome,
        now: clock,
        adapters: {
          detect: async () =>
            makeLegacyDetectReport({
              update: {
                ...makeLegacyDetectReport().update,
                updateAvailable: false,
                targetVersion: null,
              },
            }),
          createBackup: async () => makeBackupReceipt(),
          verifyRecovery: async () => ({ verified: true, manifestHash: 'sha256:0123456789abcdef' }),
          migrate: async () => [makeReceipt({ status: 'applied', appliedCount: 2 })],
          organize: async () => [makeReceipt({ kind: 'organize', action: 'organize.workspace' })],
          verifyLocal: async () => ({ healthy: true, details: 'OK' }),
        },
      });

      // 6a: Cancel before any mutation (at CONFIRM_PLAN) -> CANCELLED (terminal).
      const beforeMutRunId = 'onb_cancel_before_mut';
      await executor.startRun({ runId: beforeMutRunId, installedVersion: '2026.12.13' });
      await executor.executeDetect(beforeMutRunId);
      await executor.dispatch(beforeMutRunId, { type: 'ACCEPT_ONBOARDING' });
      await executor.dispatch(beforeMutRunId, { type: 'SELECT_AVENUE', avenue: 'launchpad' });
      await executor.executePlan(beforeMutRunId);
      const cancelledBefore = await executor.dispatch(beforeMutRunId, {
        type: 'CANCEL',
        reason: 'User cancelled at plan review',
      });
      expect(cancelledBefore.ok).toBe(true);
      if (!cancelledBefore.ok) return;
      expect(cancelledBefore.record.state).toBe('CANCELLED');
      expect(cancelledBefore.record.mutationCommitted).toBe(false);
      expect(traceTuples(cancelledBefore.record)).toEqual([
        ['START', 'BEGIN_DETECT', 'DETECT'],
        ['DETECT', 'DETECT_COMPLETED', 'OFFER_ONBOARDING'],
        ['OFFER_ONBOARDING', 'ACCEPT_ONBOARDING', 'CHOOSE_AVENUE'],
        ['CHOOSE_AVENUE', 'SELECT_AVENUE', 'PLAN'],
        ['PLAN', 'PLAN_READY', 'CONFIRM_PLAN'],
        ['CONFIRM_PLAN', 'CANCEL', 'CANCELLED'],
      ]);
      // Terminal CANCELLED refuses further events.
      const refused = await executor.dispatch(beforeMutRunId, { type: 'RESUME' });
      expect(refused.ok).toBe(false);
      assertRawRunFileHasNoSecrets(cleoHome, beforeMutRunId);

      // 6b: Cancel after mutations ran (at SYNC_CHOICE) -> PAUSED_SAFE (preserves resumeState, never claims rollback).
      const afterMutRunId = 'onb_cancel_after_mut';
      await executor.startRun({ runId: afterMutRunId, installedVersion: '2026.12.13' });
      await executor.executeDetect(afterMutRunId);
      await executor.dispatch(afterMutRunId, { type: 'ACCEPT_ONBOARDING' });
      await executor.dispatch(afterMutRunId, { type: 'SELECT_AVENUE', avenue: 'launchpad' });
      await executor.executePlan(afterMutRunId);
      await executor.dispatch(afterMutRunId, { type: 'CONFIRM_PLAN' });
      await executor.runUntilInteractive(afterMutRunId);

      const pausedSafe = await executor.dispatch(afterMutRunId, {
        type: 'CANCEL',
        reason: 'User exited during sync choice',
      });
      expect(pausedSafe.ok).toBe(true);
      if (!pausedSafe.ok) return;
      expect(pausedSafe.record.state).toBe('PAUSED_SAFE');
      expect(pausedSafe.record.mutationCommitted).toBe(true);
      expect(pausedSafe.record.resumeState).toBe('SYNC_CHOICE');
      expect(pausedSafe.record.stages.sync_choice.status).toBe('warning');
      expect(pausedSafe.record.stages.sync_choice.remedy).toContain('cleo backup import');

      // PAUSED_SAFE can still RESUME back to SYNC_CHOICE.
      const resumed = await executor.dispatch(afterMutRunId, { type: 'RESUME' });
      expect(resumed.ok).toBe(true);
      if (!resumed.ok) return;
      expect(resumed.record.state).toBe('SYNC_CHOICE');
      expect(traceTuples(resumed.record).slice(-2)).toEqual([
        ['SYNC_CHOICE', 'CANCEL', 'PAUSED_SAFE'],
        ['PAUSED_SAFE', 'RESUME', 'SYNC_CHOICE'],
      ]);
      assertRawRunFileHasNoSecrets(cleoHome, afterMutRunId);
    });

    it('persists declined offer preference when user declines at OFFER_ONBOARDING', async () => {
      const store = createOnboardingRunStore({ cleoHome });
      const executor = createOnboardingExecutor({
        store,
        cleoHome,
        now: makeClock(),
        adapters: { detect: async () => makeFreshDetectReport() },
      });

      const runId = 'onb_declined_offer';
      await executor.startRun({ runId, installedVersion: '2026.12.13' });
      await executor.executeDetect(runId);
      const declined = await executor.dispatch(runId, {
        type: 'DECLINE_ONBOARDING',
        reason: 'User chose not to onboard now',
      });
      expect(declined.ok).toBe(true);
      if (!declined.ok) return;
      expect(declined.record.state).toBe('LOCAL_UNCHANGED');
      expect(declined.record.preference).toBe('declined');
      expect((await store.loadIndex()).preference).toBe('declined');
      assertRawRunFileHasNoSecrets(cleoHome, runId);
    });
  });

  // -------------------------------------------------------------------------
  // Review regression tests (Findings 1-5)
  // -------------------------------------------------------------------------
  describe('Review regression tests (Findings 1-5)', () => {
    it('Finding 1a: blocks RETRY_FROM_RECOVERY, RESUME, and mutating completions without verified recovery', () => {
      const clock = makeClock();
      const base = createInitialRunRecord({
        runId: 'onb_gate_check',
        installedVersion: '2026.12.13',
        now: clock(),
      });
      // Enter RECOVERY_REQUIRED before any backup is verified.
      const failed = transitionOnboardingRun(
        base,
        {
          type: 'FAIL',
          error: {
            code: 'E_BACKUP_FAILED',
            state: 'BACKUP',
            stage: 'backup',
            message: 'Backup failed',
            remedy: 'Retry backup',
            recoverable: true,
            occurredAt: clock(),
          },
        },
        clock(),
      );
      expect(failed.ok).toBe(true);
      if (!failed.ok) return;

      for (const mutatingTarget of [
        'UPDATE_CLI',
        'MIGRATE',
        'ORGANIZE',
        'VERIFY_LOCAL',
        'LINK_RESTORE_OR_UPLOAD',
      ] as const) {
        const retry = transitionOnboardingRun(
          failed.record,
          { type: 'RETRY_FROM_RECOVERY', targetState: mutatingTarget },
          clock(),
        );
        expect(retry.ok).toBe(false);
        if (!retry.ok) {
          expect(retry.code).toBe('E_RECOVERY_GATE_UNMET');
        }
      }

      // RESUME into a mutating state without verified recovery must also be refused.
      const pausedMutating: OnboardingRunRecord = {
        ...base,
        state: 'PAUSED',
        resumeState: 'MIGRATE',
        backupReceipt: makeBackupReceipt({ verified: false }),
      };
      const resumed = transitionOnboardingRun(pausedMutating, { type: 'RESUME' }, clock());
      expect(resumed.ok).toBe(false);
      if (!resumed.ok) {
        expect(resumed.code).toBe('E_RECOVERY_GATE_UNMET');
      }

      // Mutating completion events without verified recovery are refused even if state matches.
      const unverifiedMigrate: OnboardingRunRecord = {
        ...base,
        state: 'MIGRATE',
        backupReceipt: makeBackupReceipt({ verified: false }),
      };
      const migDone = transitionOnboardingRun(
        unverifiedMigrate,
        { type: 'MIGRATE_COMPLETED', receipts: [makeReceipt()] },
        clock(),
      );
      expect(migDone.ok).toBe(false);
      if (!migDone.ok) {
        expect(migDone.code).toBe('E_RECOVERY_GATE_UNMET');
      }

      const unverifiedOrganize: OnboardingRunRecord = {
        ...base,
        state: 'ORGANIZE',
        backupReceipt: null,
      };
      const orgDone = transitionOnboardingRun(
        unverifiedOrganize,
        { type: 'ORGANIZE_COMPLETED', receipts: [makeReceipt({ kind: 'organize' })] },
        clock(),
      );
      expect(orgDone.ok).toBe(false);
      if (!orgDone.ok) {
        expect(orgDone.code).toBe('E_RECOVERY_GATE_UNMET');
      }

      const unverifiedUpdateDone: OnboardingRunRecord = {
        ...base,
        state: 'UPDATE_CLI',
        backupReceipt: makeBackupReceipt({ verified: false }),
      };
      const updDone = transitionOnboardingRun(
        unverifiedUpdateDone,
        { type: 'UPDATE_CLI_COMPLETED', newVersion: '2026.12.14' },
        clock(),
      );
      expect(updDone.ok).toBe(false);
      if (!updDone.ok) {
        expect(updDone.code).toBe('E_RECOVERY_GATE_UNMET');
      }
    });

    it('Finding 1b: FAIL while PAUSED or PAUSED_SAFE preserves the real resumeState', () => {
      const clock = makeClock();
      const base = createInitialRunRecord({
        runId: 'onb_paused_fail',
        installedVersion: '2026.12.13',
        now: clock(),
      });
      const pausedRecord: OnboardingRunRecord = {
        ...base,
        state: 'PAUSED',
        resumeState: 'UPDATE_CLI',
        backupReceipt: makeBackupReceipt({ verified: true, verifiedAt: clock() }),
      };
      const failedFromPaused = transitionOnboardingRun(
        pausedRecord,
        {
          type: 'FAIL',
          error: {
            code: 'E_UPDATE_INTERRUPTED',
            state: 'PAUSED',
            stage: 'update_migrate',
            message: 'Restart failed',
            remedy: 'Retry update',
            recoverable: true,
            occurredAt: clock(),
          },
        },
        clock(),
      );
      expect(failedFromPaused.ok).toBe(true);
      if (!failedFromPaused.ok) return;
      expect(failedFromPaused.record.state).toBe('RECOVERY_REQUIRED');
      expect(failedFromPaused.record.resumeState).toBe('UPDATE_CLI');

      // Retry succeeds directly back to UPDATE_CLI (would have failed if resumeState was 'PAUSED').
      const retried = transitionOnboardingRun(
        failedFromPaused.record,
        { type: 'RETRY_FROM_RECOVERY' },
        clock(),
      );
      expect(retried.ok).toBe(true);
      if (!retried.ok) return;
      expect(retried.record.state).toBe('UPDATE_CLI');

      // Same check for PAUSED_SAFE.
      const pausedSafeRecord: OnboardingRunRecord = {
        ...base,
        state: 'PAUSED_SAFE',
        resumeState: 'SYNC_CHOICE',
        mutationCommitted: true,
        backupReceipt: makeBackupReceipt({ verified: true, verifiedAt: clock() }),
      };
      const failedFromPausedSafe = transitionOnboardingRun(
        pausedSafeRecord,
        {
          type: 'FAIL',
          error: {
            code: 'E_SYNC_ERR',
            state: 'PAUSED_SAFE',
            stage: 'sync_choice',
            message: 'Sync error',
            remedy: 'Retry sync choice',
            recoverable: true,
            occurredAt: clock(),
          },
        },
        clock(),
      );
      expect(failedFromPausedSafe.ok).toBe(true);
      if (!failedFromPausedSafe.ok) return;
      expect(failedFromPausedSafe.record.resumeState).toBe('SYNC_CHOICE');
    });

    it('Finding 3: executeStep enters RECOVERY_REQUIRED when dispatch fails (e.g. E_SECRET_DETECTED)', async () => {
      const store = createOnboardingRunStore({ cleoHome });
      const executor = createOnboardingExecutor({
        store,
        cleoHome,
        now: makeClock(),
        adapters: {
          detect: async () => makeFreshDetectReport(),
          createBackup: async () =>
            makeBackupReceipt({
              scope: 'fresh_baseline',
              bundlePath: null,
              encrypted: false,
              manifestHash: null,
            }),
          verifyRecovery: async () => ({ verified: true, manifestHash: null }),
          migrate: async () => [],
          organize: async () => [makeReceipt({ kind: 'organize', action: 'organize.workspace' })],
          verifyLocal: async () => ({ healthy: true, details: 'OK' }),
          // Leaking a secret token in handoffSessionId triggers E_SECRET_DETECTED inside dispatch!
          accountDevice: async () => ({
            organizationId: 'org_01',
            handoffSessionId: 'sk-ant-api03-1234567890abcdefghijklmnop',
            requiresTrialCheckout: false,
          }),
        },
      });

      const runId = 'onb_secret_in_step';
      await executor.startRun({ runId, installedVersion: '2026.12.13' });
      await executor.executeDetect(runId);
      await executor.dispatch(runId, { type: 'ACCEPT_ONBOARDING' });
      await executor.dispatch(runId, { type: 'SELECT_AVENUE', avenue: 'launchpad' });
      await executor.executePlan(runId);
      await executor.dispatch(runId, { type: 'CONFIRM_PLAN' });
      await executor.runUntilInteractive(runId);
      await executor.dispatch(runId, {
        type: 'CHOOSE_SYNC',
        mode: 'cloud_sync',
        uploadConsent: true,
      });

      // executeStep at ACCOUNT_DEVICE must NOT swallow E_SECRET_DETECTED and return unchanged record.
      const afterStep = await executor.executeStep(runId);
      expect(afterStep.state).toBe('RECOVERY_REQUIRED');
      expect(afterStep.resumeState).toBe('ACCOUNT_DEVICE');
      expect(afterStep.lastError?.code).toBe('E_SECRET_DETECTED');
      expect(afterStep.lastError?.remedy).toContain('cleo launchpad resume');
      assertRawRunFileHasNoSecrets(cleoHome, runId);
    });

    it('Finding 4: dispatch performs atomic read-modify-write via store.updateRun under the lock', async () => {
      const innerStore = createOnboardingRunStore({ cleoHome });
      let updateRunCalls = 0;
      let saveRunCalls = 0;
      const instrumentedStore = {
        ...innerStore,
        async saveRun(record: OnboardingRunRecord): Promise<OnboardingRunRecord> {
          saveRunCalls += 1;
          return innerStore.saveRun(record);
        },
        async updateRun(
          runId: string,
          updater: (current: OnboardingRunRecord) => OnboardingRunRecord,
        ): Promise<OnboardingRunRecord> {
          updateRunCalls += 1;
          return innerStore.updateRun(runId, updater);
        },
      };

      const executor = createOnboardingExecutor({
        store: instrumentedStore,
        cleoHome,
        now: makeClock(),
      });

      const run = await executor.startRun({
        runId: 'onb_locked_dispatch',
        installedVersion: '2026.12.13',
      });
      expect(saveRunCalls).toBe(1);
      expect(updateRunCalls).toBe(0);

      const res = await executor.dispatch(run.runId, { type: 'BEGIN_DETECT' });
      expect(res.ok).toBe(true);
      expect(updateRunCalls).toBe(1);
      // dispatch MUST NOT call unlocked saveRun!
      expect(saveRunCalls).toBe(1);
    });

    it('Finding 5a: countBackupCaptureErrors counts real skipped projects and empty sections fail-closed', () => {
      const makeExport = (overrides: Partial<PortableExportResult> = {}): PortableExportResult => ({
        bundlePath: '/tmp/test.cleo-backup.tar.gz',
        size: 1024,
        scope: 'machine',
        encrypted: false,
        secretsIncluded: false,
        memory: { included: true, encrypted: false, counts: {}, notice: 'ok' },
        sections: [
          {
            kind: 'global-home',
            root: cleoHome,
            databases: 1,
            files: 2,
            excluded: [],
            requiresReentry: [],
          },
        ],
        machine: {
          registered: 2,
          included: 2,
          skippedByReason: {},
        },
        ...overrides,
      });

      // Benign temp-path skip does not count as capture error.
      expect(
        countBackupCaptureErrors(
          makeExport({
            machine: { registered: 2, included: 1, skippedByReason: { 'temp-path': 1 } },
          }),
        ),
      ).toBe(0);

      // Missing path and missing live store count as capture errors.
      expect(
        countBackupCaptureErrors(
          makeExport({
            machine: {
              registered: 3,
              included: 1,
              skippedByReason: { 'path-missing': 1, 'no-live-store': 1 },
            },
          }),
        ),
      ).toBe(2);

      // Empty sections count as a capture error.
      expect(countBackupCaptureErrors(makeExport({ sections: [] }))).toBe(1);
    });

    it('Finding 5b: defaultMigrate migrates global scope even when 0 projects are registered', async () => {
      // Seed an existing global cleo.db with 0 registered projects.
      const globalDbPath = join(cleoHome, 'cleo.db');
      const gdb = new DatabaseSync(globalDbPath);
      gdb.exec('CREATE TABLE IF NOT EXISTS sample_seed (id INTEGER PRIMARY KEY);');
      gdb.close();

      const store = createOnboardingRunStore({ cleoHome });
      const executor = createOnboardingExecutor({
        store,
        cleoHome,
        now: makeClock(),
        adapters: {
          detect: async () =>
            makeLegacyDetectReport({
              projects: [],
              exodusNeeded: false,
              supersededStoresCount: 0,
              globalPendingMigrations: 1,
              update: {
                ...makeLegacyDetectReport().update,
                updateAvailable: false,
                targetVersion: null,
              },
            }),
          createBackup: async () => makeBackupReceipt(),
          verifyRecovery: async () => ({ verified: true, manifestHash: 'sha256:0123456789abcdef' }),
          organize: async () => [
            makeReceipt({ kind: 'organize', scope: 'global', projectId: null }),
          ],
          verifyLocal: async () => ({ healthy: true, details: 'Global migrated' }),
        },
      });

      const runId = 'onb_global_only_migrate';
      await executor.startRun({ runId, installedVersion: '2026.12.13' });
      await executor.executeDetect(runId);
      await executor.dispatch(runId, { type: 'ACCEPT_ONBOARDING' });
      await executor.dispatch(runId, { type: 'SELECT_AVENUE', avenue: 'launchpad' });
      await executor.executePlan(runId);
      await executor.dispatch(runId, { type: 'CONFIRM_PLAN' });

      const result = await executor.runUntilInteractive(runId);
      expect(result.state).toBe('SYNC_CHOICE');
      expect(
        result.migrationReceipts.some(
          (r) =>
            r.scope === 'global' && r.action === 'migrate.global_store' && r.status === 'applied',
        ),
      ).toBe(true);
    });

    it('Finding 5c: defaultVerifyLocal fails closed into RECOVERY_REQUIRED when detect reports warnings', async () => {
      const store = createOnboardingRunStore({ cleoHome });
      let detectCallCount = 0;
      const executor = createOnboardingExecutor({
        store,
        cleoHome,
        now: makeClock(),
        adapters: {
          detect: async () => {
            detectCallCount += 1;
            if (detectCallCount === 1) {
              return makeFreshDetectReport();
            }
            // Post-mutation verifyLocal detect returns a diagnostic warning.
            return makeFreshDetectReport({
              warnings: ['Immutable migration probe skipped for cleo.db: EACCES'],
            });
          },
          createBackup: async () =>
            makeBackupReceipt({
              scope: 'fresh_baseline',
              bundlePath: null,
              encrypted: false,
              manifestHash: null,
            }),
          verifyRecovery: async () => ({ verified: true, manifestHash: null }),
          migrate: async () => [],
          organize: async () => [makeReceipt({ kind: 'organize', action: 'organize.workspace' })],
        },
      });

      const runId = 'onb_verify_local_warnings';
      await executor.startRun({ runId, installedVersion: '2026.12.13' });
      await executor.executeDetect(runId);
      await executor.dispatch(runId, { type: 'ACCEPT_ONBOARDING' });
      await executor.dispatch(runId, { type: 'SELECT_AVENUE', avenue: 'launchpad' });
      await executor.executePlan(runId);
      await executor.dispatch(runId, { type: 'CONFIRM_PLAN' });

      const stopped = await executor.runUntilInteractive(runId);
      expect(stopped.state).toBe('RECOVERY_REQUIRED');
      expect(stopped.resumeState).toBe('VERIFY_LOCAL');
      expect(stopped.lastError?.code).toBe('E_VERIFY_LOCAL_FAILED');
      expect(stopped.lastError?.message).toContain('EACCES');
    });

    it('Re-review Finding 2: exhaustive transition + executor walk after failed BACKUP blocks every post-backup state and calls zero mutating adapters', async () => {
      const clock = makeClock();
      const store = createOnboardingRunStore({ cleoHome });

      // Spy on every post-backup / mutating adapter to guarantee NONE are ever invoked!
      const updateCliSpy = vi.fn(async () => ({
        kind: 'completed' as const,
        newVersion: '2026.12.13',
      }));
      const migrateSpy = vi.fn(async () => [makeReceipt()]);
      const organizeSpy = vi.fn(async () => [makeReceipt({ kind: 'organize' })]);
      const verifyLocalSpy = vi.fn(async () => ({ healthy: true, details: 'OK' }));
      const accountDeviceSpy = vi.fn(async () => ({
        organizationId: 'org_01',
        handoffSessionId: 'handoff_01',
        requiresTrialCheckout: false,
      }));
      const trialCheckoutSpy = vi.fn(async () => ({
        kind: 'completed' as const,
        entitlement: {
          status: 'trial_active' as const,
          organizationId: 'org_01',
          planTier: 'pro',
          trialEndsAt: null,
          verifiedAt: clock(),
          handoffSessionId: 'handoff_01',
        },
      }));
      const linkRestoreOrUploadSpy = vi.fn(async () => ({ details: 'Uploaded' }));
      const syncVerifySpy = vi.fn(async () => ({
        verified: true,
        verifiedAt: clock(),
        remoteHead: 'head_1',
        conflictCount: 0,
        recoveryKeyReady: true,
        details: 'Verified',
      }));

      const executor = createOnboardingExecutor({
        store,
        cleoHome,
        now: clock,
        adapters: {
          detect: async () => makeLegacyDetectReport(),
          createBackup: async () => makeBackupReceipt({ captureErrorCount: 1, verified: false }),
          updateCli: updateCliSpy,
          migrate: migrateSpy,
          organize: organizeSpy,
          verifyLocal: verifyLocalSpy,
          accountDevice: accountDeviceSpy,
          trialCheckout: trialCheckoutSpy,
          linkRestoreOrUpload: linkRestoreOrUploadSpy,
          syncVerify: syncVerifySpy,
        },
      });

      const runId = 'onb_exhaustive_gate';
      await executor.startRun({ runId, installedVersion: '2026.12.10' });
      await executor.executeDetect(runId);
      await executor.dispatch(runId, { type: 'ACCEPT_ONBOARDING' });
      await executor.dispatch(runId, { type: 'SELECT_AVENUE', avenue: 'launchpad' });
      await executor.executePlan(runId, { updateCli: true });
      await executor.dispatch(runId, { type: 'CONFIRM_PLAN', updateCli: true });
      const failedBackup = await executor.runUntilInteractive(runId);
      expect(failedBackup.state).toBe('RECOVERY_REQUIRED');
      expect(failedBackup.backupReceipt?.verified).toBe(false);

      // 1. Walk EVERY state in ONBOARDING_STATES via RETRY_FROM_RECOVERY:
      //    No state outside PRE_RECOVERY_ALLOWLIST_STATES may be entered!
      const postBackupStates = ONBOARDING_STATES.filter((s) => requiresVerifiedRecovery(s));
      expect(postBackupStates).toEqual(
        expect.arrayContaining([
          'UPDATE_CLI',
          'MIGRATE',
          'ORGANIZE',
          'VERIFY_LOCAL',
          'SYNC_CHOICE',
          'LOCAL_READY',
          'ACCOUNT_DEVICE',
          'TRIAL_CHECKOUT',
          'LINK_RESTORE_OR_UPLOAD',
          'SYNC_VERIFY',
          'INTRO',
          'COMPLETE',
        ]),
      );

      for (const targetState of ONBOARDING_STATES) {
        const retry = transitionOnboardingRun(
          failedBackup,
          { type: 'RETRY_FROM_RECOVERY', targetState },
          clock(),
        );
        if (requiresVerifiedRecovery(targetState)) {
          expect(retry.ok).toBe(false);
          if (!retry.ok) {
            expect(['E_RECOVERY_GATE_UNMET', 'E_INVALID_TRANSITION']).toContain(retry.code);
          }
        }
      }

      // 2. Walk EVERY state and EVERY event after a failed BACKUP (no verified backup):
      //    No transition may ever land in any post-backup state!
      const sampleEvents: readonly OnboardingEvent[] = [
        { type: 'BEGIN_DETECT' },
        { type: 'DETECT_COMPLETED', report: makeLegacyDetectReport() },
        { type: 'DECLINE_ONBOARDING' },
        { type: 'ACCEPT_ONBOARDING' },
        { type: 'SELECT_AVENUE', avenue: 'launchpad' },
        { type: 'PLAN_READY', plan: buildOnboardingPlan(makeLegacyDetectReport()) },
        { type: 'CONFIRM_PLAN', updateCli: true },
        { type: 'BACKUP_COMPLETED', receipt: makeBackupReceipt({ captureErrorCount: 1 }) },
        { type: 'VERIFY_RECOVERY_PASSED', verifiedAt: clock() },
        { type: 'UPDATE_CLI_STARTED', targetVersion: '2026.12.13' },
        { type: 'UPDATE_CLI_COMPLETED', newVersion: '2026.12.13' },
        { type: 'UPDATE_CLI_SKIPPED', reason: 'skip' },
        { type: 'MIGRATE_COMPLETED', receipts: [makeReceipt()] },
        { type: 'ORGANIZE_COMPLETED', receipts: [makeReceipt({ kind: 'organize' })] },
        { type: 'VERIFY_LOCAL_PASSED', details: 'ok' },
        { type: 'CHOOSE_SYNC', mode: 'local_only' },
        { type: 'CHOOSE_SYNC', mode: 'cloud_sync', uploadConsent: true },
        { type: 'LOCAL_READY_CONFIRMED' },
        { type: 'ACCOUNT_DEVICE_LINKED', requiresTrialCheckout: false },
        {
          type: 'TRIAL_CHECKOUT_COMPLETED',
          entitlement: {
            status: 'trial_active',
            organizationId: 'org_1',
            planTier: 'pro',
            trialEndsAt: null,
            verifiedAt: clock(),
            handoffSessionId: 'h_1',
          },
        },
        { type: 'TRIAL_CHECKOUT_DECLINED' },
        { type: 'LINK_RESTORE_OR_UPLOAD_COMPLETED', details: 'done' },
        {
          type: 'SYNC_VERIFY_PASSED',
          receipt: {
            verified: true,
            verifiedAt: clock(),
            remoteHead: 'head_1',
            conflictCount: 0,
            recoveryKeyReady: true,
            details: 'ok',
          },
        },
        { type: 'INTRO_COMPLETED' },
        { type: 'RESUME' },
        { type: 'RETRY_FROM_RECOVERY', targetState: 'ACCOUNT_DEVICE' },
        { type: 'RETRY_FROM_RECOVERY', targetState: 'SYNC_CHOICE' },
      ];

      for (const state of ONBOARDING_STATES) {
        const synthetic: OnboardingRunRecord = {
          ...failedBackup,
          state,
          resumeState: state === 'PAUSED' || state === 'PAUSED_SAFE' ? 'ACCOUNT_DEVICE' : null,
          backupReceipt: makeBackupReceipt({ captureErrorCount: 1, verified: false }),
        };
        for (const ev of sampleEvents) {
          const res = transitionOnboardingRun(synthetic, ev, clock());
          if (res.ok) {
            expect(PRE_RECOVERY_ALLOWLIST_STATES.has(res.record.state)).toBe(true);
          }
        }
      }

      // 3. Walk EVERY non-terminal post-backup state through executor.executeStep without verified recovery:
      //    Every single one must enter RECOVERY_REQUIRED with E_RECOVERY_GATE_UNMET and call ZERO mutating adapters!
      for (const state of postBackupStates.filter((s) => s !== 'COMPLETE')) {
        const forcedRunId = `onb_forced_${state.toLowerCase()}`;
        const forced: OnboardingRunRecord = {
          ...failedBackup,
          runId: forcedRunId,
          state: state as OnboardingState,
          backupReceipt: makeBackupReceipt({ captureErrorCount: 1, verified: false }),
        };
        await store.saveRun(forced);
        const out = await executor.executeStep(forcedRunId);
        expect(out.state).toBe('RECOVERY_REQUIRED');
        expect(out.lastError?.code).toBe('E_RECOVERY_GATE_UNMET');
      }

      expect(updateCliSpy).not.toHaveBeenCalled();
      expect(migrateSpy).not.toHaveBeenCalled();
      expect(organizeSpy).not.toHaveBeenCalled();
      expect(verifyLocalSpy).not.toHaveBeenCalled();
      expect(accountDeviceSpy).not.toHaveBeenCalled();
      expect(trialCheckoutSpy).not.toHaveBeenCalled();
      expect(linkRestoreOrUploadSpy).not.toHaveBeenCalled();
      expect(syncVerifySpy).not.toHaveBeenCalled();

      // 4. Even WITH a verified backup, COMPLETE and post-VERIFY_LOCAL states require VERIFY_LOCAL_PASSED
      //    in this run, and cloud_sync COMPLETE requires SYNC_VERIFY_PASSED in this run!
      const verifiedNoLocal: OnboardingRunRecord = {
        ...failedBackup,
        state: 'RECOVERY_REQUIRED',
        backupReceipt: makeBackupReceipt({
          captureErrorCount: 0,
          verified: true,
          verifiedAt: clock(),
        }),
      };
      for (const postLocalState of [
        'SYNC_CHOICE',
        'ACCOUNT_DEVICE',
        'TRIAL_CHECKOUT',
        'LINK_RESTORE_OR_UPLOAD',
        'SYNC_VERIFY',
      ] as const) {
        const jump = transitionOnboardingRun(
          verifiedNoLocal,
          { type: 'RETRY_FROM_RECOVERY', targetState: postLocalState },
          clock(),
        );
        expect(jump.ok).toBe(false);
        if (!jump.ok) expect(jump.code).toBe('E_RECOVERY_GATE_UNMET');
      }

      // INTRO -> COMPLETE without VERIFY_LOCAL_PASSED in this run is rejected.
      const forgedIntroLocal: OnboardingRunRecord = {
        ...verifiedNoLocal,
        state: 'INTRO',
        syncChoice: {
          mode: 'local_only',
          decidedAt: clock(),
          uploadConsent: false,
          restoreConsent: false,
        },
      };
      const completeNoVerifyLocal = transitionOnboardingRun(
        forgedIntroLocal,
        { type: 'INTRO_COMPLETED' },
        clock(),
      );
      expect(completeNoVerifyLocal.ok).toBe(false);
      if (!completeNoVerifyLocal.ok)
        expect(completeNoVerifyLocal.code).toBe('E_RECOVERY_GATE_UNMET');

      // INTRO -> COMPLETE in cloud_sync mode without SYNC_VERIFY_PASSED in this run is rejected.
      const forgedIntroCloud: OnboardingRunRecord = {
        ...verifiedNoLocal,
        state: 'INTRO',
        syncChoice: {
          mode: 'cloud_sync',
          decidedAt: clock(),
          uploadConsent: true,
          restoreConsent: false,
        },
        events: [
          ...verifiedNoLocal.events,
          {
            seq: verifiedNoLocal.events.length + 1,
            at: clock(),
            eventType: 'VERIFY_LOCAL_PASSED',
            fromState: 'VERIFY_LOCAL',
            toState: 'SYNC_CHOICE',
            stage: 'sync_choice',
            mutated: true,
            summary: 'Local verified',
            errorCode: null,
            remedy: null,
          },
        ],
      };
      const completeNoSyncVerify = transitionOnboardingRun(
        forgedIntroCloud,
        { type: 'INTRO_COMPLETED' },
        clock(),
      );
      expect(completeNoSyncVerify.ok).toBe(false);
      if (!completeNoSyncVerify.ok) expect(completeNoSyncVerify.code).toBe('E_RECOVERY_GATE_UNMET');
    });
  });
});
