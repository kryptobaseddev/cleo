/**
 * `cleo upgrade`: the stdout envelope and the exit code agree, the progress
 * lists only the steps that ran, and a run outside every project says that
 * only the global part ran (T16902).
 *
 * The real handler and the real renderers run; only the core boundary is mocked.
 *
 * @task T16902
 */

import { drainWarnings } from '@cleocode/core/output';
import { type ArgsDef, parseArgs } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockRunUpgrade = vi.fn();
const mockDiagnoseUpgrade = vi.fn();
const mockMaintainAgentMbx = vi.fn();
const mockEnsureStewardUnit = vi.fn();

vi.mock('@cleocode/core/internal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/internal')>()),
  runUpgrade: (...a: unknown[]) => mockRunUpgrade(...a),
  diagnoseUpgrade: (...a: unknown[]) => mockDiagnoseUpgrade(...a),
}));
vi.mock('@cleocode/core/orchestrate/agentmbx-host', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  maintainExistingAgentMbx: (...a: unknown[]) => mockMaintainAgentMbx(...a),
}));
vi.mock('@cleocode/core/memory/steward-unit', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ensureStewardUnit: (...a: unknown[]) => mockEnsureStewardUnit(...a),
}));

import { getFormatContext, setFormatContext } from '../../format-context.js';
import { upgradeCommand } from '../upgrade.js';

/** One step event, as core reports it. */
interface Step {
  scope: 'project' | 'global';
  phase: 'storage' | 'repairs' | 'maintenance' | 'global';
}

/** The printed envelope fields these tests read. */
interface PrintedEnvelope {
  success: boolean;
  data?: { scope?: string; actions?: { action: string }[] };
  error?: { message?: string; codeName?: string; fix?: string | null };
  meta?: { warnings?: { code: string; message: string }[] };
}

/** Thrown in place of `process.exit`, carrying the code. */
class ExitCalled extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

let stdout: string[];
let stderr: string[];
const jsonContext = getFormatContext();

/** Put the renderers in human format, as the CLI entry does for `--human`. */
function humanFormat(): void {
  setFormatContext({ ...jsonContext, format: 'human' });
}

/** Run `cleo upgrade <argv>` and return the exit code the process would end with. */
async function runUpgradeCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, upgradeCommand.args as ArgsDef);
  const run = upgradeCommand.run as (ctx: {
    args: unknown;
    rawArgs: string[];
    cmd: unknown;
  }) => Promise<void>;
  try {
    await run({ args, rawArgs: argv, cmd: upgradeCommand });
  } catch (err) {
    if (err instanceof ExitCalled) return err.code;
    throw err;
  }
  return Number(process.exitCode ?? 0);
}

/** The one envelope printed on stdout. */
function printedEnvelope(): PrintedEnvelope {
  const lines = stdout
    .join('')
    .split('\n')
    .filter((line) => line.trim().length > 0);
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] ?? '') as PrintedEnvelope;
}

/** Make the mocked core report `steps`, then return `result`. */
function coreReturns(steps: Step[], result: Record<string, unknown>): void {
  mockRunUpgrade.mockImplementationOnce(async (opts: { onStep?: (step: Step) => void }) => {
    for (const step of steps) opts.onStep?.(step);
    return result;
  });
}

beforeEach(() => {
  mockRunUpgrade.mockReset();
  mockDiagnoseUpgrade.mockReset();
  mockMaintainAgentMbx.mockReset().mockResolvedValue(null);
  mockEnsureStewardUnit.mockReset().mockReturnValue(undefined);
  drainWarnings();
  stdout = [];
  stderr = [];
  process.exitCode = undefined;
  vi.stubEnv('CI', 'true');
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new ExitCalled(Number(code ?? 0));
  });
});

afterEach(() => {
  setFormatContext(jsonContext);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

describe('cleo upgrade envelope and exit code (T16902)', () => {
  it('a failing upgrade prints a failure envelope and exits 1', async () => {
    coreReturns([{ scope: 'project', phase: 'storage' }], {
      scope: 'project',
      success: false,
      upToDate: false,
      dryRun: false,
      actions: [
        {
          action: 'storage_migration',
          status: 'error',
          details: 'Cannot acquire migration lock: Another migration is currently in progress',
          fix: 'Wait for the other migration to complete, then retry.',
        },
      ],
      applied: 0,
      errors: ['Cannot acquire migration lock: Another migration is currently in progress'],
      fileChanges: [],
    });

    const exit = await runUpgradeCommand(['--json']);

    const envelope = printedEnvelope();
    expect(exit).toBe(1);
    expect(envelope.success).toBe(false);
    expect(envelope.error?.codeName).toBe('E_UPGRADE_FAILED');
    expect(envelope.error?.message).toContain('Cannot acquire migration lock');
    expect(envelope.error?.fix).toBe('Wait for the other migration to complete, then retry.');
  });

  it('a successful upgrade prints a success envelope and exits 0', async () => {
    coreReturns(
      [
        { scope: 'project', phase: 'storage' },
        { scope: 'project', phase: 'repairs' },
        { scope: 'project', phase: 'maintenance' },
      ],
      {
        scope: 'project',
        success: true,
        upToDate: true,
        dryRun: false,
        actions: [],
        applied: 0,
        errors: [],
        fileChanges: [],
      },
    );

    const exit = await runUpgradeCommand(['--json']);

    expect(exit).toBe(0);
    expect(printedEnvelope().success).toBe(true);
  });

  it('outside a project it exits 0 and says only the global part ran', async () => {
    coreReturns([{ scope: 'global', phase: 'global' }], {
      scope: 'global',
      success: true,
      upToDate: true,
      dryRun: false,
      actions: [
        {
          action: 'project_upgrade',
          status: 'skipped',
          details:
            'No CLEO project found in /somewhere/else or above it, so only the global part ran',
        },
      ],
      applied: 0,
      errors: [],
      fileChanges: [],
    });

    const exit = await runUpgradeCommand(['--json']);

    const envelope = printedEnvelope();
    expect(exit).toBe(0);
    expect(envelope.success).toBe(true);
    expect(envelope.data?.scope).toBe('global');
    expect(mockRunUpgrade.mock.calls[0]?.[0]).toMatchObject({ globalWhenNoProject: true });
    const notice = envelope.meta?.warnings?.find((w) => w.code === 'W_UPGRADE_NO_PROJECT');
    expect(notice?.message).toContain('No CLEO project found in /somewhere/else');
    expect(notice?.message).toContain('only the global part ran');
    expect(notice?.message).toContain('AgentMBX was not touched');
    expect(notice?.message).toContain('cd into it and run `cleo upgrade`');
  });
});

describe('cleo upgrade outside a project (T16902)', () => {
  const GLOBAL_OK = {
    scope: 'global',
    success: true,
    upToDate: true,
    dryRun: false,
    actions: [],
    applied: 0,
    errors: [],
    fileChanges: [],
  };

  it('does not run AgentMBX maintenance in a global-only run, and does in a project run', async () => {
    vi.stubEnv('CI', 'false');
    coreReturns([{ scope: 'global', phase: 'global' }], GLOBAL_OK);
    await runUpgradeCommand(['--json']);
    expect(mockMaintainAgentMbx).not.toHaveBeenCalled();

    coreReturns([{ scope: 'project', phase: 'storage' }], { ...GLOBAL_OK, scope: 'project' });
    await runUpgradeCommand(['--json']);
    expect(mockMaintainAgentMbx).toHaveBeenCalledTimes(1);
  });

  it.each([
    [['--name', 'renamed'], '--name'],
    [['--detect'], '--detect'],
    [['--map-codebase'], '--map-codebase'],
    [['--track-cleo-files'], '--track-cleo-files'],
    [['--github-templates'], '--github-templates'],
    [['--no-auto-migrate'], '--no-auto-migrate'],
    [['--migrate-hierarchy-defaults'], '--migrate-hierarchy-defaults'],
    [['--clear-false-completed-at'], '--clear-false-completed-at'],
  ])('%j is passed to core as a flag that needs a project', async (argv, flag) => {
    coreReturns([{ scope: 'project', phase: 'storage' }], { ...GLOBAL_OK, scope: 'project' });

    await runUpgradeCommand([...argv, '--json']);

    expect(mockRunUpgrade.mock.calls[0]?.[0]).toMatchObject({
      globalWhenNoProject: true,
      projectOnlyFlags: [flag],
    });
  });

  it('a plain run names no flag that needs a project', async () => {
    coreReturns([{ scope: 'global', phase: 'global' }], GLOBAL_OK);
    await runUpgradeCommand(['--json']);
    expect(mockRunUpgrade.mock.calls[0]?.[0]).toMatchObject({ projectOnlyFlags: [] });
  });

  it('a refused flag prints a failure envelope naming it, exits 1 and installs no service', async () => {
    vi.stubEnv('CI', 'false');
    // Core refuses before any step, so it reports none.
    coreReturns([], {
      scope: 'project',
      success: false,
      upToDate: false,
      dryRun: false,
      actions: [
        {
          action: 'project_upgrade',
          status: 'error',
          details: '--name needs a CLEO project, and none was found in /somewhere or above it',
          fix: 'cd into a CLEO project and run the command there',
        },
      ],
      applied: 0,
      errors: ['--name needs a CLEO project, and none was found in /somewhere or above it'],
      fileChanges: [],
    });

    const exit = await runUpgradeCommand(['--name', 'renamed', '--json']);

    const envelope = printedEnvelope();
    expect(exit).toBe(1);
    expect(envelope.success).toBe(false);
    expect(envelope.error?.message).toBe(
      '--name needs a CLEO project, and none was found in /somewhere or above it',
    );
    expect(mockEnsureStewardUnit).not.toHaveBeenCalled();
    expect(mockMaintainAgentMbx).not.toHaveBeenCalled();
  });
});

describe('cleo upgrade background service (T16902)', () => {
  const FAILED = {
    scope: 'project',
    success: false,
    upToDate: false,
    dryRun: false,
    actions: [{ action: 'storage_preflight', status: 'error', details: 'Pre-flight failed' }],
    applied: 0,
    errors: ['Pre-flight failed'],
    fileChanges: [],
  };

  it('a run that failed its pre-flight installs neither the steward unit nor AgentMBX', async () => {
    vi.stubEnv('CI', 'false');
    coreReturns([{ scope: 'project', phase: 'storage' }], FAILED);

    const exit = await runUpgradeCommand(['--json']);

    expect(exit).toBe(1);
    expect(mockEnsureStewardUnit).not.toHaveBeenCalled();
    expect(mockMaintainAgentMbx).not.toHaveBeenCalled();
  });

  it('a successful run installs the steward unit', async () => {
    coreReturns(
      [
        { scope: 'project', phase: 'storage' },
        { scope: 'project', phase: 'repairs' },
        { scope: 'project', phase: 'maintenance' },
      ],
      { ...FAILED, success: true, actions: [], errors: [] },
    );

    await runUpgradeCommand(['--json']);

    expect(mockEnsureStewardUnit).toHaveBeenCalledTimes(1);
  });
});

describe('cleo upgrade --diagnose (T16902)', () => {
  it('a failed diagnosis prints a failure envelope and exits 1', async () => {
    mockDiagnoseUpgrade.mockResolvedValueOnce({
      success: false,
      findings: [
        { check: 'tasks.db.columns', status: 'ok', details: 'All present' },
        {
          check: 'tasks.db.integrity',
          status: 'error',
          details: 'SQLite integrity check failed',
          fix: 'Restore from backup',
        },
      ],
      summary: { ok: 1, warnings: 0, errors: 1 },
    });

    const exit = await runUpgradeCommand(['--diagnose', '--json']);

    const envelope = printedEnvelope();
    expect(exit).toBe(1);
    expect(envelope.success).toBe(false);
    expect(envelope.error?.codeName).toBe('E_UPGRADE_DIAGNOSE_FAILED');
    expect(envelope.error?.message).toContain('SQLite integrity check failed');
    expect(envelope.error?.fix).toBe('Restore from backup');
  });

  it('a clean diagnosis prints a success envelope and exits 0', async () => {
    mockDiagnoseUpgrade.mockResolvedValueOnce({
      success: true,
      findings: [{ check: 'tasks.db.columns', status: 'ok', details: 'All present' }],
      summary: { ok: 1, warnings: 0, errors: 0 },
    });

    const exit = await runUpgradeCommand(['--diagnose', '--json']);

    expect(exit).toBe(0);
    expect(printedEnvelope().success).toBe(true);
  });
});

describe('cleo upgrade progress (T16902)', () => {
  it('a run that stops at the first step lists no later step', async () => {
    coreReturns([{ scope: 'project', phase: 'storage' }], {
      scope: 'project',
      success: false,
      upToDate: false,
      dryRun: false,
      actions: [
        { action: 'config_file', status: 'applied', details: 'Created config.json' },
        { action: 'storage_preflight', status: 'error', details: 'Pre-flight failed' },
      ],
      applied: 1,
      errors: ['Pre-flight failed'],
      fileChanges: [{ path: '.cleo/.gitignore', backupPath: '.cleo/backups/upgrade/x/.gitignore' }],
    });

    humanFormat();
    const exit = await runUpgradeCommand(['--human']);

    const shown = stderr.join('');
    expect(exit).toBe(1);
    expect(shown).toContain('[1/5] Analyzing current state');
    expect(shown).toContain('[2/5] Checking storage migration needs');
    expect(shown).not.toContain('[3/5]');
    expect(shown).not.toContain('[4/5]');
    expect(shown).not.toContain('[5/5]');
    expect(shown).toContain('Upgrade failed with errors');
    // A person still sees what ran, what failed and where the backups are.
    expect(shown).toContain('✓ config_file: Created config.json');
    expect(shown).toContain('✗ storage_preflight: Pre-flight failed');
    expect(shown).toContain('.cleo/.gitignore (backup: .cleo/backups/upgrade/x/.gitignore)');
  });

  it('a run outside a project lists the global steps only, and how to upgrade a project', async () => {
    coreReturns([{ scope: 'global', phase: 'global' }], {
      scope: 'global',
      success: true,
      upToDate: true,
      dryRun: false,
      actions: [],
      applied: 0,
      errors: [],
      fileChanges: [],
    });

    humanFormat();
    const exit = await runUpgradeCommand(['--human']);

    const shown = stderr.join('');
    expect(exit).toBe(0);
    expect(shown).toContain('[1/3] Analyzing current state');
    expect(shown).toContain('[2/3] Upgrading global data');
    expect(shown).toContain('[3/3] Verifying results');
    expect(shown).not.toContain('storage migration');
    expect(shown).toContain('No CLEO project found here, so only the global part ran');
    expect(shown).toContain('AgentMBX was not touched');
    expect(shown).toContain('cd into it and run `cleo upgrade`');
  });
});

describe('cleo upgrade help (T16902)', () => {
  it('says what it updates and that the CLI is updated with cleo self-update', () => {
    const meta = upgradeCommand.meta as { description: string };
    expect(meta.description).toContain('project and global');
    expect(meta.description).toContain('cleo self-update');
  });
});
