/**
 * Startup migration hook tests (T360 / T310 epic).
 *
 * Verifies that `migrateSignaldockToConduit` is invoked at CLI startup when
 * `needsSignaldockToConduitMigration` returns true, and is skipped when it
 * returns false. Also verifies that `ensureConduitDb`, `ensureGlobalAgentRegistryDb`,
 * and `validateGlobalSalt` are called as part of the startup sequence.
 *
 * Because `packages/cleo/src/cli/index.ts` executes its startup block at
 * module-load time, we use `vi.resetModules()` + dynamic import to exercise
 * the startup code with fresh mocks on each test.
 *
 * @task T360
 * @epic T310
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks — must be defined before any imports so vi can hoist them.
// ---------------------------------------------------------------------------
const {
  detectAndRemoveLegacyGlobalFilesMock,
  detectAndRemoveStrayProjectNexusMock,
  getProjectRootMock,
  needsSignaldockToConduitMigrationMock,
  migrateSignaldockToConduitMock,
  ensureConduitDbMock,
  ensureGlobalAgentRegistryDbMock,
  validateGlobalSaltMock,
  getGlobalSaltMock,
  getLoggerMock,
  isCleanupMarkerSetMock,
  setCleanupMarkerMock,
  isMissingProjectErrorMock,
  withWarningCollectorMock,
} = vi.hoisted(() => {
  const logInstance = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  return {
    detectAndRemoveLegacyGlobalFilesMock: vi.fn(),
    detectAndRemoveStrayProjectNexusMock: vi.fn(),
    getProjectRootMock: vi.fn().mockReturnValue('/test/project'),
    needsSignaldockToConduitMigrationMock: vi.fn().mockReturnValue(false),
    migrateSignaldockToConduitMock: vi.fn().mockReturnValue({ status: 'no-op', errors: [] }),
    ensureConduitDbMock: vi
      .fn()
      .mockReturnValue({ action: 'exists', path: '/test/project/.cleo/conduit.db' }),
    ensureGlobalAgentRegistryDbMock: vi
      .fn()
      .mockResolvedValue({ action: 'exists', path: '/home/.local/share/cleo/signaldock.db' }),
    validateGlobalSaltMock: vi.fn(),
    getGlobalSaltMock: vi
      .fn()
      .mockReturnValue(
        Buffer.from('deadbeef0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c', 'hex'),
      ),
    getLoggerMock: vi.fn().mockReturnValue(logInstance),
    // T9028: one-shot marker mocks — default to false (marker not set) so
    // existing tests continue to exercise the cleanup code path.
    isCleanupMarkerSetMock: vi.fn().mockReturnValue(false),
    setCleanupMarkerMock: vi.fn(),
    // T12733: startup classifies "no project here" through this predicate.
    // Its full rule set is covered in core's missing-project-error.test.ts;
    // here it recognises the E_NO_PROJECT signal these tests throw.
    isMissingProjectErrorMock: vi.fn(
      (err: unknown): boolean => err instanceof Error && err.message.includes('E_NO_PROJECT'),
    ),
    // The last step of the background run (see the lafs mock below).
    withWarningCollectorMock: vi.fn(async (): Promise<void> => {}),
  };
});

// T13126: startup imports narrow CORE modules, not the `@cleocode/core/internal`
// barrel, so each module is mocked where the CLI now imports it from.
vi.mock('@cleocode/core/store/cleanup-legacy', () => ({
  detectAndRemoveLegacyGlobalFiles: detectAndRemoveLegacyGlobalFilesMock,
  detectAndRemoveStrayProjectNexus: detectAndRemoveStrayProjectNexusMock,
  // T9028: one-shot cleanup marker helpers
  isCleanupMarkerSet: isCleanupMarkerSetMock,
  setCleanupMarker: setCleanupMarkerMock,
}));
vi.mock('@cleocode/core/store/global-salt', () => ({
  validateGlobalSalt: validateGlobalSaltMock,
  getGlobalSalt: getGlobalSaltMock,
}));
vi.mock('@cleocode/core/logger', () => ({ getLogger: getLoggerMock }));
vi.mock('@cleocode/core/project-scope', () => ({
  getProjectRoot: getProjectRootMock,
  isMissingProjectError: isMissingProjectErrorMock,
}));
vi.mock('@cleocode/core/store/migrate-signaldock-to-conduit', () => ({
  needsSignaldockToConduitMigration: needsSignaldockToConduitMigrationMock,
  migrateSignaldockToConduit: migrateSignaldockToConduitMock,
}));
// T9029: these must stay out of startup; mocked so an accidental call is seen.
vi.mock('@cleocode/core/internal', () => ({
  ensureConduitDb: ensureConduitDbMock,
  ensureGlobalAgentRegistryDb: ensureGlobalAgentRegistryDbMock,
}));
// T1873: env→ALS bridge in the cleo CLI entrypoint. Test doesn't exercise
// worktree paths, so stub passthrough that just invokes the callback.
vi.mock('@cleocode/core/paths.js', () => ({
  runWithWorktreeScopeFromEnv: <T>(fn: () => T): T => fn(),
}));

// Importing index.ts starts a real CLI run in the background (`void bootstrap()`
// with vitest's empty argv). Nothing awaits it, so any real module it loads
// races the file's environment teardown ("Cannot load … after the environment
// was torn down"). Its last imports are stubbed here, and the run ends at the
// warning-collector scope without running a command; `settleBackgroundRun`
// waits for that end before the next test resets the module registry.
vi.mock('@cleocode/core/llm/ai-sdk-warnings', () => ({
  installAiSdkWarningHandler: vi.fn(),
}));
// T15077: startup loads the collector from LAFS's envelope leaf, not its barrel.
vi.mock('@cleocode/lafs/envelope', () => ({
  WarningCollector: class {},
  withWarningCollector: withWarningCollectorMock,
}));

/** Wait until the background CLI run started by importing index.ts has ended. */
async function settleBackgroundRun(): Promise<void> {
  await vi.waitFor(() => expect(withWarningCollectorMock).toHaveBeenCalled());
}

// Stub out citty to prevent runMain from actually doing anything
vi.mock('citty', () => ({
  defineCommand: vi.fn((def: unknown) => def),
  runMain: vi.fn(),
  showUsage: vi.fn(),
}));

// Stub out all command registrations to avoid loading the full CLI tree
vi.mock('../field-context.js', () => ({
  resolveFieldContext: vi.fn().mockReturnValue({ mviSource: 'default', mvi: 'minimal' }),
  setFieldContext: vi.fn(),
}));

vi.mock('../format-context.js', () => ({
  setFormatContext: vi.fn(),
}));

vi.mock('../middleware/output-format.js', () => ({
  resolveFormat: vi.fn().mockReturnValue({ format: 'minimal' }),
}));

// Stub all command modules to no-ops (native citty exports)
vi.mock('../commands/add.js', () => ({ addCommand: {} }));
vi.mock('../commands/admin.js', () => ({ adminCommand: {} }));
vi.mock('../commands/adr.js', () => ({ adrCommand: {} }));
vi.mock('../commands/agent.js', () => ({ agentCommand: {} }));
vi.mock('../commands/analyze.js', () => ({ analyzeCommand: {} }));
vi.mock('../commands/archive.js', () => ({ archiveCommand: {} }));
vi.mock('../commands/archive-stats.js', () => ({ archiveStatsCommand: {} }));
vi.mock('../commands/backfill.js', () => ({ backfillCommand: {} }));
vi.mock('../commands/backup.js', () => ({ backupCommand: {} }));
vi.mock('../commands/blockers.js', () => ({ blockersCommand: {} }));
vi.mock('../commands/brain.js', () => ({ brainCommand: {} }));
vi.mock('../commands/briefing.js', () => ({ briefingCommand: {} }));
vi.mock('../commands/bug.js', () => ({ bugCommand: {} }));
vi.mock('../commands/cant.js', () => ({ cantCommand: {} }));
vi.mock('../commands/check.js', () => ({ checkCommand: {} }));
vi.mock('../commands/checkpoint.js', () => ({ checkpointCommand: {} }));
vi.mock('../commands/complete.js', () => ({ completeCommand: {} }));
vi.mock('../commands/compliance.js', () => ({ complianceCommand: {} }));
vi.mock('../commands/config.js', () => ({ configCommand: {} }));
vi.mock('../commands/consensus.js', () => ({ consensusCommand: {} }));
vi.mock('../commands/context.js', () => ({ contextCommand: {} }));
vi.mock('../commands/contribution.js', () => ({ contributionCommand: {} }));
vi.mock('../commands/current.js', () => ({ currentCommand: {} }));
vi.mock('../commands/dash.js', () => ({ dashCommand: {} }));
vi.mock('../commands/decomposition.js', () => ({ decompositionCommand: {} }));
vi.mock('../commands/delete.js', () => ({ deleteCommand: {} }));
vi.mock('../commands/deps.js', () => ({ depsCommand: {}, treeCommand: {} }));
vi.mock('../commands/detect.js', () => ({ detectCommand: {} }));
vi.mock('../commands/detect-drift.js', () => ({ detectDriftCommand: {} }));
vi.mock('../commands/docs.js', () => ({ docsCommand: {} }));
vi.mock('../commands/doctor.js', () => ({ doctorCommand: {} }));
vi.mock('../commands/exists.js', () => ({ existsCommand: {} }));
vi.mock('../commands/export.js', () => ({ exportCommand: {} }));
vi.mock('../commands/export-tasks.js', () => ({ exportTasksCommand: {} }));
vi.mock('../commands/find.js', () => ({ findCommand: {} }));
// `generate-changelog.js` removed in T9784 / Saga T9782 — rip-out.
vi.mock('../commands/grade.js', () => ({ gradeCommand: {} }));
vi.mock('../commands/history.js', () => ({ historyCommand: {} }));
vi.mock('../commands/import.js', () => ({ importCommand: {} }));
vi.mock('../commands/import-tasks.js', () => ({ importTasksCommand: {} }));
vi.mock('../commands/init.js', () => ({ initCommand: {} }));
vi.mock('../commands/inject.js', () => ({ injectCommand: {} }));
vi.mock('../commands/issue.js', () => ({ issueCommand: {} }));
vi.mock('../commands/labels.js', () => ({ labelsCommand: {} }));
vi.mock('../commands/lifecycle.js', () => ({ lifecycleCommand: {} }));
vi.mock('../commands/list.js', () => ({ listCommand: {} }));
vi.mock('../commands/log.js', () => ({ logCommand: {} }));
vi.mock('../commands/map.js', () => ({ mapCommand: {} }));
vi.mock('../commands/memory.js', () => ({ memoryCommand: {} }));
vi.mock('../commands/migrate-claude-mem.js', () => ({ migrateClaudeMemCommand: {} }));
vi.mock('../commands/next.js', () => ({ nextCommand: {} }));
vi.mock('../commands/nexus.js', () => ({ nexusCommand: {} }));
vi.mock('../commands/ops.js', () => ({ opsCommand: {} }));
vi.mock('../commands/orchestrate.js', () => ({ orchestrateCommand: {} }));
vi.mock('../commands/otel.js', () => ({ otelCommand: {} }));
vi.mock('../commands/phase.js', () => ({ phaseCommand: {} }));
vi.mock('../commands/plan.js', () => ({ planCommand: {} }));
vi.mock('../commands/promote.js', () => ({ promoteCommand: {} }));
vi.mock('../commands/reason.js', () => ({ reasonCommand: {} }));
vi.mock('../commands/refresh-memory.js', () => ({ refreshMemoryCommand: {} }));
vi.mock('../commands/relates.js', () => ({ relatesCommand: {} }));
vi.mock('../commands/release.js', () => ({ releaseCommand: {} }));
vi.mock('../commands/remote.js', () => ({
  remoteCommand: {},
  pushCommand: {},
  pullCommand: {},
}));
vi.mock('../commands/reorder.js', () => ({ reorderCommand: {} }));
vi.mock('../commands/reparent.js', () => ({ reparentCommand: {} }));
vi.mock('../commands/req.js', () => ({ reqCommand: {} }));
vi.mock('../commands/research.js', () => ({ researchCommand: {} }));
vi.mock('../commands/restore.js', () => ({ restoreCommand: {} }));
vi.mock('../commands/roadmap.js', () => ({ roadmapCommand: {} }));
vi.mock('../commands/safestop.js', () => ({ safestopCommand: {} }));
vi.mock('../commands/schema.js', () => ({ schemaCommand: {} }));
vi.mock('../commands/self-update.js', () => ({ selfUpdateCommand: {} }));
vi.mock('../commands/sequence.js', () => ({ sequenceCommand: {} }));
vi.mock('../commands/session.js', () => ({ sessionCommand: {} }));
vi.mock('../commands/show.js', () => ({ showCommand: {} }));
vi.mock('../commands/skills.js', () => ({ skillsCommand: {} }));
vi.mock('../commands/snapshot.js', () => ({ snapshotCommand: {} }));
vi.mock('../commands/start.js', () => ({ startCommand: {} }));
vi.mock('../commands/stats.js', () => ({ statsCommand: {} }));
vi.mock('../commands/sticky.js', () => ({ stickyCommand: {} }));
vi.mock('../commands/stop.js', () => ({ stopCommand: {} }));
vi.mock('../commands/testing.js', () => ({ testingCommand: {} }));
vi.mock('../commands/token.js', () => ({ tokenCommand: {} }));
vi.mock('../commands/update.js', () => ({ updateCommand: {} }));
vi.mock('../commands/upgrade.js', () => ({ upgradeCommand: {} }));
vi.mock('../commands/verify.js', () => ({ verifyCommand: {} }));
vi.mock('../commands/web.js', () => ({ webCommand: {} }));
vi.mock('../commands/code.js', () => ({ codeCommand: {} }));

vi.mock('../commands/adapter.js', () => ({ adapterCommand: {} }));
vi.mock('../commands/add-batch.js', () => ({ addBatchCommand: {} }));
vi.mock('../commands/cancel.js', () => ({ cancelCommand: {} }));
vi.mock('../commands/claim.js', () => ({ claimCommand: {}, unclaimCommand: {} }));
vi.mock('../commands/complexity.js', () => ({ complexityCommand: {} }));
vi.mock('../commands/daemon.js', () => ({ daemonCommand: {} }));
vi.mock('../commands/diagnostics.js', () => ({ diagnosticsCommand: {} }));
vi.mock('../commands/gc.js', () => ({ gcCommand: {} }));
vi.mock('../commands/intelligence.js', () => ({ intelligenceCommand: {} }));
vi.mock('../commands/provider.js', () => ({ providerCommand: {} }));
vi.mock('../commands/sync.js', () => ({ syncCommand: {} }));
vi.mock('../commands/transcript.js', () => ({ transcriptCommand: {} }));
vi.mock('../commands/playbook.js', () => ({ playbookCommand: {} }));
// ---------------------------------------------------------------------------

describe('CLI startup: T310 migration hook (T360)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset to default state: no migration needed
    needsSignaldockToConduitMigrationMock.mockReturnValue(false);
    migrateSignaldockToConduitMock.mockReturnValue({ status: 'no-op', errors: [] });
    getProjectRootMock.mockReturnValue('/test/project');
    getGlobalSaltMock.mockReturnValue(
      Buffer.from('deadbeef0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c', 'hex'),
    );
    // T15316: the mark is not written in CI, where these tests also run.
    vi.stubEnv('CI', '');
    vi.stubEnv('GITHUB_ACTIONS', '');
    // T9028: default — marker not set, so cleanup runs (existing test behaviour preserved)
    isCleanupMarkerSetMock.mockReturnValue(false);
    setCleanupMarkerMock.mockReset();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await settleBackgroundRun();
    vi.resetModules();
  });

  it('calls migrateSignaldockToConduit when needsSignaldockToConduitMigration returns true (AC1)', async () => {
    needsSignaldockToConduitMigrationMock.mockReturnValue(true);
    migrateSignaldockToConduitMock.mockReturnValue({
      status: 'migrated',
      projectRoot: '/test/project',
      agentsCopied: 2,
      conduitPath: '/test/project/.cleo/conduit.db',
      globalSignaldockPath: '/home/.local/share/cleo/signaldock.db',
      bakPath: '/test/project/.cleo/signaldock.db.pre-t310.bak',
      errors: [],
    });

    const { runStartupMaintenance } = await import('../index.js');
    await runStartupMaintenance();

    expect(needsSignaldockToConduitMigrationMock).toHaveBeenCalledWith('/test/project');
    expect(migrateSignaldockToConduitMock).toHaveBeenCalledWith('/test/project');
  });

  it('skips migrateSignaldockToConduit when needsSignaldockToConduitMigration returns false (TC-067 idempotency)', async () => {
    needsSignaldockToConduitMigrationMock.mockReturnValue(false);

    const { runStartupMaintenance } = await import('../index.js');
    await runStartupMaintenance();

    expect(needsSignaldockToConduitMigrationMock).toHaveBeenCalledWith('/test/project');
    expect(migrateSignaldockToConduitMock).not.toHaveBeenCalled();
  });

  it('T9029: does NOT call ensureConduitDb or ensureGlobalAgentRegistryDb during startup (deferred DB opens)', async () => {
    // ensureConduitDb + ensureGlobalAgentRegistryDb were removed from runStartupMaintenance
    // (T9029) — they now open lazily only when the command that needs them runs.
    const { runStartupMaintenance } = await import('../index.js');
    await runStartupMaintenance();

    expect(ensureConduitDbMock).not.toHaveBeenCalled();
    expect(ensureGlobalAgentRegistryDbMock).not.toHaveBeenCalled();
  });

  it('calls validateGlobalSalt and logs 4-byte hex fingerprint at INFO level (AC3)', async () => {
    const { runStartupMaintenance } = await import('../index.js');
    await runStartupMaintenance();

    expect(validateGlobalSaltMock).toHaveBeenCalled();
    expect(getGlobalSaltMock).toHaveBeenCalled();

    const logCalls = getLoggerMock.mock.results.map((r) => r.value).filter(Boolean);
    // At least one logger instance should have had .info called with fingerprint
    const infoCallArgs = logCalls.flatMap(
      (l: { info: ReturnType<typeof vi.fn> }) => l.info.mock.calls,
    );
    const fingerprintCall = infoCallArgs.find(
      (args: unknown[]) =>
        typeof args[0] === 'object' &&
        args[0] !== null &&
        'fingerprint' in (args[0] as Record<string, unknown>),
    );
    expect(fingerprintCall).toBeDefined();
    // Fingerprint should be 8 hex chars (4 bytes)
    const fp = (fingerprintCall as [{ fingerprint: string }])[0].fingerprint;
    expect(fp).toMatch(/^[0-9a-f]{8}$/);
  });

  it('does not crash CLI when migration fails (AC4 non-fatal)', async () => {
    needsSignaldockToConduitMigrationMock.mockReturnValue(true);
    migrateSignaldockToConduitMock.mockReturnValue({
      status: 'failed',
      projectRoot: '/test/project',
      agentsCopied: 0,
      conduitPath: '/test/project/.cleo/conduit.db',
      globalSignaldockPath: '/home/.local/share/cleo/signaldock.db',
      bakPath: null,
      errors: [{ step: 'step-2-open-legacy', error: 'cannot open DB' }],
    });

    // Should not throw even when migration fails
    const { runStartupMaintenance } = await import('../index.js');
    await expect(runStartupMaintenance()).resolves.not.toThrow();
  });

  it('silently skips migration when outside a project (E_NO_PROJECT)', async () => {
    getProjectRootMock.mockImplementation(() => {
      throw new Error('E_NO_PROJECT: no .cleo directory found');
    });

    // Should not throw — E_NO_PROJECT is caught and ignored
    const { runStartupMaintenance } = await import('../index.js');
    await expect(runStartupMaintenance()).resolves.not.toThrow();
    // Migration should not be called when getProjectRoot throws
    expect(migrateSignaldockToConduitMock).not.toHaveBeenCalled();
    // The throw is classified as "no project", not an unexpected failure.
    expect(isMissingProjectErrorMock).toHaveReturnedWith(true);
  });

  it('T9029: migration check runs; ensureConduitDb NOT called during startup (deferred DB open)', async () => {
    // T9029: ensureConduitDb removed from runStartupMaintenance — it no longer runs here.
    // The T310 migration check (needsSignaldockToConduitMigration) still runs because it is
    // a file-existence check, not a DB open. ensureConduitDb is now called lazily by each
    // command that actually needs conduit.db.
    needsSignaldockToConduitMigrationMock.mockReturnValue(true);
    migrateSignaldockToConduitMock.mockReturnValue({ status: 'migrated', errors: [] });

    const { runStartupMaintenance } = await import('../index.js');
    await runStartupMaintenance();

    // Migration check + migration must still run (T310 invariant preserved)
    expect(needsSignaldockToConduitMigrationMock).toHaveBeenCalledWith('/test/project');
    expect(migrateSignaldockToConduitMock).toHaveBeenCalledWith('/test/project');
    // ensureConduitDb MUST NOT be called during startup (T9029 deferred-open)
    expect(ensureConduitDbMock).not.toHaveBeenCalled();
  });

  // T9028: one-shot marker tests
  it('T9028: skips both cleanup functions when marker is already set (fast path)', async () => {
    isCleanupMarkerSetMock.mockReturnValue(true);

    const { runStartupMaintenance } = await import('../index.js');
    await runStartupMaintenance();

    // Marker is set → neither cleanup function should run
    expect(detectAndRemoveLegacyGlobalFilesMock).not.toHaveBeenCalled();
    expect(detectAndRemoveStrayProjectNexusMock).not.toHaveBeenCalled();
    // setCleanupMarker should NOT be called again when marker already exists
    expect(setCleanupMarkerMock).not.toHaveBeenCalled();
  });

  it('T15316: leaves no version mark in CI', async () => {
    isCleanupMarkerSetMock.mockReturnValue(false);
    vi.stubEnv('CI', 'true');

    const { runStartupMaintenance } = await import('../index.js');
    await runStartupMaintenance();

    expect(detectAndRemoveLegacyGlobalFilesMock).toHaveBeenCalled();
    expect(setCleanupMarkerMock).not.toHaveBeenCalled();
  });

  it('T9028: runs both cleanup functions and writes marker on first run (marker not set)', async () => {
    isCleanupMarkerSetMock.mockReturnValue(false);

    const { runStartupMaintenance } = await import('../index.js');
    await runStartupMaintenance();

    // No marker → both cleanup functions should run
    expect(detectAndRemoveLegacyGlobalFilesMock).toHaveBeenCalled();
    expect(detectAndRemoveStrayProjectNexusMock).toHaveBeenCalledWith('/test/project');
    // After successful sweep, marker should be written
    expect(setCleanupMarkerMock).toHaveBeenCalled();
  });

  it('T9028: writes marker even when cleanup functions return errors (non-fatal)', async () => {
    isCleanupMarkerSetMock.mockReturnValue(false);
    detectAndRemoveLegacyGlobalFilesMock.mockReturnValue({
      removed: [],
      errors: [{ file: 'x', error: 'EPERM' }],
    });

    const { runStartupMaintenance } = await import('../index.js');
    await expect(runStartupMaintenance()).resolves.not.toThrow();
    // Marker should still be written to prevent re-running a no-op sweep
    expect(setCleanupMarkerMock).toHaveBeenCalled();
  });

  it('T9028: skips stray-nexus cleanup when getProjectRoot throws (no project context)', async () => {
    isCleanupMarkerSetMock.mockReturnValue(false);
    getProjectRootMock.mockImplementation(() => {
      throw new Error('E_NO_PROJECT: no .cleo directory found');
    });

    const { runStartupMaintenance } = await import('../index.js');
    await expect(runStartupMaintenance()).resolves.not.toThrow();
    // Global cleanup runs even without project context
    expect(detectAndRemoveLegacyGlobalFilesMock).toHaveBeenCalled();
    // Stray nexus cleanup requires a project path — should be skipped
    expect(detectAndRemoveStrayProjectNexusMock).not.toHaveBeenCalled();
    // Marker should still be written for the empty-project-root path
    expect(setCleanupMarkerMock).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Native citty wiring verification
// ---------------------------------------------------------------------------

describe('CLI subCommands wiring (native citty)', () => {
  beforeEach(() => {
    withWarningCollectorMock.mockClear();
  });

  afterEach(async () => {
    await settleBackgroundRun();
    vi.resetModules();
  });

  it('key commands are wired in subCommands', async () => {
    const mod = await import('../index.js');
    // The module exports nothing directly — but we can verify citty's defineCommand
    // was called with a subCommands map containing known commands by checking
    // that the mock received the expected structure.
    const { defineCommand } = await import('citty');
    const calls = (defineCommand as ReturnType<typeof vi.fn>).mock.calls;
    // The root defineCommand call passes { meta: {name:'cleo'}, subCommands }.
    // Sub-group commands (e.g. `cleo sentient`) also have meta+subCommands,
    // so we filter for meta.name === 'cleo' to identify the true root.
    const rootCall = calls.find((args: unknown[]) => {
      const arg0 = args[0];
      if (arg0 === null || typeof arg0 !== 'object') return false;
      if (!('meta' in arg0) || !('subCommands' in arg0)) return false;
      const meta = (arg0 as Record<string, unknown>).meta;
      return (
        meta !== null &&
        typeof meta === 'object' &&
        (meta as Record<string, unknown>).name === 'cleo'
      );
    });
    expect(rootCall).toBeDefined();
    const def = rootCall?.[0] as { subCommands: Record<string, unknown> };
    expect(def.subCommands).toHaveProperty('show');
    expect(def.subCommands).toHaveProperty('add');
    expect(def.subCommands).toHaveProperty('complete');
    expect(def.subCommands).toHaveProperty('find');
    // Aliases are wired
    expect(def.subCommands).toHaveProperty('done');
    expect(def.subCommands).toHaveProperty('rm');
    // unused symbol suppresses ts-unused-vars
    void mod;
  });
});
