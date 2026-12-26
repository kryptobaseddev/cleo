/**
 * Linked worktree portable declaration mismatch on passive CLI and MCP reads (T15868).
 *
 * Covers:
 * - AC1: source checkout and declaration mismatch on passive CLI and MCP reads in a linked
 *   worktree, including when only one side declares resume anchors.
 * - AC2: shared project identity, live store, holds and transfer refusal are preserved when
 *   roots diverge; a foreign project ID never authorizes local recovery.
 * - AC3: both mismatch directions, missing declaration, and matching declarations without
 *   creating a second project store or modifying either checkout.
 *
 * @task T15868
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import type { ResumeProjectAnchors, ResumeSummary } from '@cleocode/contracts/resume.js';
import { allocateScratch, releaseScratch } from '@cleocode/core/paths.js';
import type { ResumeLeadBoard } from '@cleocode/core/sessions/resume-board.js';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { formatProjectManifest, type ProjectResumeAnchors } from '@cleocode/paths';
import { createGatewayHandler } from '@cleocode/runtime/gateway/dispatch';
import { callTool } from '@cleocode/runtime/gateway/mcp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSoleEnvelope } from '../../../cli/__tests__/helpers/envelope.js';
import { SessionHandler } from '../session.js';

const CLI = resolve(import.meta.dirname, '../../../../dist/cli/index.js');
const PROJECT_ID = 't15868-shared-project';
const FOREIGN_ID = 't15868-foreign-project';

function sha256Of(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function git(cwd: string, args: readonly string[]): void {
  const proc = spawnSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (proc.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${proc.stderr}`);
  }
}

function manifestText(projectId: string, resumeAnchors?: ProjectResumeAnchors): string {
  return formatProjectManifest({
    schemaVersion: 1,
    id: projectId,
    name: 'T15868 Fixture',
    ...(resumeAnchors ? { resumeAnchors } : {}),
  });
}

function anchorsFor(
  projectId: string,
  continuationId: string,
  roots: string[],
): ProjectResumeAnchors {
  return {
    schemaVersion: 1,
    projectId,
    rootTaskIds: roots,
    continuation: { kind: 'task', id: continuationId },
    source: { kind: 'task', id: 'T100' },
  };
}

function dirSnapshot(dir: string): Record<string, string | null> {
  if (!existsSync(dir)) return {};
  const entries = readdirSync(dir).sort();
  const out: Record<string, string | null> = {};
  for (const name of entries) {
    const full = join(dir, name);
    try {
      out[name] = sha256Of(readFileSync(full, 'utf8'));
    } catch {
      out[name] = null;
    }
  }
  return out;
}

describe('T15868: linked worktree declaration mismatch on passive CLI and MCP reads', () => {
  let scratch: string;
  let mainDir: string;
  let worktreeDir: string;
  let homeDir: string;
  let savedCwd: string;

  const runCliInWorktree = (args: string[]): Record<string, unknown> => {
    const proc = spawnSync(process.execPath, [CLI, ...args], {
      cwd: worktreeDir,
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: homeDir,
        USER: process.env['USER'] ?? 'test',
        LANG: 'en_US.UTF-8',
        CLEO_HOME: homeDir,
        CLEO_WARM: '0',
        CLEO_AGENTMBX_DISABLE: '1',
        CLEO_DISABLE_AUTO_SYNC: '1',
        CLEO_STEWARD_UNIT_DISABLE: '1',
        CLEO_DAEMON_DISABLE: '1',
      },
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    expect(proc.status, proc.stderr + proc.stdout).toBe(0);
    const envelope = parseSoleEnvelope(proc.stdout);
    expect(envelope.success).toBe(true);
    return envelope.data as Record<string, unknown>;
  };

  const runMcpInWorktree = async (
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const gateway = createGatewayHandler({
      handlers: new Map([['session', new SessionHandler()]]),
    });
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    vi.stubEnv('CLEO_WORKTREE_ROOT', undefined);
    vi.stubEnv('CLEO_HOME', homeDir);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    process.chdir(worktreeDir);
    try {
      const reply = await callTool(gateway, toolName, args);
      expect(Boolean(reply.isError), reply.content[0]?.text).toBe(false);
      const envelope = JSON.parse(reply.content[0]?.text ?? '{}') as {
        success?: boolean;
        data?: Record<string, unknown>;
      };
      expect(envelope.success).toBe(true);
      return envelope.data ?? {};
    } finally {
      process.chdir(savedCwd);
    }
  };

  beforeEach(async () => {
    savedCwd = process.cwd();
    scratch = realpathSync(allocateScratch({ owner: 'session.board', purpose: 't15868-worktree' }));
    mainDir = join(scratch, 'main');
    worktreeDir = join(scratch, 'wt-branch');
    homeDir = join(scratch, 'home');
    mkdirSync(join(mainDir, '.cleo'), { recursive: true });
    mkdirSync(homeDir, { recursive: true });

    git(mainDir, ['init', '-q', '-b', 'main']);
    writeFileSync(
      join(mainDir, '.gitignore'),
      '.cleo/cleo.db*\n.cleo/project-info.json\n.cleo/config.json\n',
    );
    writeFileSync(join(mainDir, '.cleo', 'project.json'), manifestText(PROJECT_ID));
    git(mainDir, ['add', '.gitignore', '.cleo/project.json']);
    git(mainDir, ['commit', '-q', '-m', 'init']);

    git(mainDir, ['worktree', 'add', '-q', '-b', 'task/T15868-fixture', worktreeDir]);

    // Seed shared primary store only (never inside worktreeDir).
    writeFileSync(
      join(mainDir, '.cleo', 'project-info.json'),
      JSON.stringify({ projectId: PROJECT_ID }),
    );
    writeFileSync(
      join(mainDir, '.cleo', 'config.json'),
      JSON.stringify({
        enforcement: { session: { requiredForMutate: false }, acceptance: { mode: 'off' } },
        lifecycle: { mode: 'advisory' },
        verification: { enabled: false },
      }),
    );

    vi.stubEnv('CLEO_ROOT', mainDir);
    vi.stubEnv('CLEO_DIR', join(mainDir, '.cleo'));
    vi.stubEnv('CLEO_HOME', homeDir);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');

    const accessor = await getTaskAccessor(mainDir);
    const now = '2026-12-26T05:00:00.000Z';
    const savedCheckpoint = JSON.stringify({
      leadHandoff: {
        kind: 'task',
        sourceTaskIds: ['T101', 'T102'],
        taskStatus: 'pending',
        taskUpdatedAt: now,
        savedNextAction: 'Continue T102',
        blockers: [],
      },
      queueDigest: '0'.repeat(64),
      rootNotes: {},
    });
    for (const [id, title, notes] of [
      ['T100', 'Anchor source', []],
      [
        'T101',
        'Primary continuation',
        [
          `2026-12-26 05:00:30 UTC: ${savedCheckpoint}`,
          '2026-12-26 05:01:00 UTC: HOLD: do not advance without lead review',
        ],
      ],
      ['T102', 'Secondary root', []],
    ] as const) {
      await accessor.upsertSingleTask({
        id,
        title,
        description: title,
        status: 'pending',
        type: 'task',
        priority: 'medium',
        notes: [...notes],
        createdAt: now,
        updatedAt: now,
      });
    }
    await awaitBackgroundOps();
    await closeAllDatabases();
    vi.unstubAllEnvs();
  });

  afterEach(async () => {
    process.chdir(savedCwd);
    await awaitBackgroundOps();
    await closeAllDatabases();
    vi.unstubAllEnvs();
    await releaseScratch(scratch);
  });

  it('AC1 + AC3: checkout-only mismatch (shared root absent, linked worktree has anchors) shows on CLI and MCP without adopting or mutating either checkout', async () => {
    const sharedRaw = manifestText(PROJECT_ID);
    const wtAnchors = anchorsFor(PROJECT_ID, 'T101', ['T101', 'T102']);
    const wtRaw = manifestText(PROJECT_ID, wtAnchors);
    writeFileSync(join(mainDir, '.cleo', 'project.json'), sharedRaw);
    writeFileSync(join(worktreeDir, '.cleo', 'project.json'), wtRaw);

    const beforeMainManifest = readFileSync(join(mainDir, '.cleo', 'project.json'), 'utf8');
    const beforeWtCleo = dirSnapshot(join(worktreeDir, '.cleo'));

    const cliBriefing = runCliInWorktree(['briefing']) as { resume?: ResumeSummary };
    const cliBoard = runCliInWorktree([
      'session',
      'board',
      '--no-prs',
      '--no-mbx',
      '--no-git-page',
    ]) as { summary?: { projectAnchors?: ResumeProjectAnchors } };
    const cliLead = runCliInWorktree([
      'session',
      'board',
      '--lead',
      '--no-prs',
      '--no-mbx',
    ]) as unknown as ResumeLeadBoard;

    const mcpBriefing = (await runMcpInWorktree('cleo_session_briefing_show', {})) as {
      resume?: ResumeBriefing['resume'];
    };
    const mcpBoard = (await runMcpInWorktree('cleo_session_board', {
      prs: false,
      mbx: false,
      gitPage: false,
    })) as { summary?: { projectAnchors?: ResumeProjectAnchors } };
    const mcpLead = (await runMcpInWorktree('cleo_session_board', {
      lead: true,
      prs: false,
      mbx: false,
    })) as unknown as ResumeLeadBoard;

    const expectedCheckout = {
      sourceCheckout: 'shared-root',
      checkoutRoot: worktreeDir,
      file: join(worktreeDir, '.cleo', 'project.json'),
      status: 'valid',
      projectId: PROJECT_ID,
      sha256: sha256Of(wtRaw),
      matchesShared: false,
      mismatch: 'checkout-only',
      adopted: false,
      authority: 'unassessed',
      transferAuthorized: false,
      declaredAnchors: {
        rootTaskIds: ['T101', 'T102'],
        continuation: { kind: 'task', id: 'T101' },
        source: { kind: 'task', id: 'T100' },
      },
    };

    for (const anchors of [
      cliBriefing.resume?.projectAnchors,
      cliBoard.summary?.projectAnchors,
      mcpBriefing.resume?.projectAnchors,
      mcpBoard.summary?.projectAnchors,
    ]) {
      expect(anchors).toMatchObject({
        status: 'absent',
        projectRoot: mainDir,
        expectedProjectId: PROJECT_ID,
        projectId: PROJECT_ID,
        sha256: sha256Of(sharedRaw),
        authority: 'unassessed',
        checkoutDeclaration: expectedCheckout,
      });
      expect(anchors?.reason).toMatch(/linked worktree/i);
    }

    for (const lead of [cliLead, mcpLead]) {
      expect(lead.projectId).toBe(PROJECT_ID);
      expect(lead.anchors).toBe('absent');
      expect(lead.leadTransfer.authorized).toBe(false);
      expect(lead.checkoutDeclaration).toMatchObject(expectedCheckout);
    }

    // No second store created and neither checkout modified.
    expect(existsSync(join(worktreeDir, '.cleo', 'cleo.db'))).toBe(false);
    expect(readFileSync(join(mainDir, '.cleo', 'project.json'), 'utf8')).toBe(beforeMainManifest);
    expect(dirSnapshot(join(worktreeDir, '.cleo'))).toEqual(beforeWtCleo);
  });

  it('AC1 + AC2 + AC3: shared-only and diverged mismatches preserve shared identity, live holds and transfer refusal on CLI and MCP', async () => {
    const sharedAnchors = anchorsFor(PROJECT_ID, 'T101', ['T101', 'T102']);
    const sharedRaw = manifestText(PROJECT_ID, sharedAnchors);
    const absentWtRaw = manifestText(PROJECT_ID);
    writeFileSync(join(mainDir, '.cleo', 'project.json'), sharedRaw);
    writeFileSync(join(worktreeDir, '.cleo', 'project.json'), absentWtRaw);

    const beforeWtAbsent = dirSnapshot(join(worktreeDir, '.cleo'));
    const cliSharedOnly = runCliInWorktree(['briefing']) as { resume?: ResumeSummary };
    const mcpSharedOnlyLead = (await runMcpInWorktree('cleo_session_board', {
      lead: true,
      prs: false,
      mbx: false,
    })) as unknown as ResumeLeadBoard;

    expect(cliSharedOnly.resume?.projectAnchors).toMatchObject({
      status: 'valid',
      projectRoot: mainDir,
      expectedProjectId: PROJECT_ID,
      projectId: PROJECT_ID,
      sha256: sha256Of(sharedRaw),
      checkoutDeclaration: {
        sourceCheckout: 'shared-root',
        checkoutRoot: worktreeDir,
        status: 'absent',
        projectId: PROJECT_ID,
        sha256: sha256Of(absentWtRaw),
        matchesShared: false,
        mismatch: 'shared-only',
        adopted: false,
        transferAuthorized: false,
      },
    });
    expect(mcpSharedOnlyLead.projectId).toBe(PROJECT_ID);
    expect(mcpSharedOnlyLead.continuation).toBe('T101');
    expect(mcpSharedOnlyLead.holds?.notes.some((n) => n.text.includes('HOLD:'))).toBe(true);
    expect(mcpSharedOnlyLead.leadTransfer.authorized).toBe(false);
    expect(mcpSharedOnlyLead.checkoutDeclaration).toMatchObject({
      sourceCheckout: 'shared-root',
      mismatch: 'shared-only',
      matchesShared: false,
      adopted: false,
      transferAuthorized: false,
    });
    expect(dirSnapshot(join(worktreeDir, '.cleo'))).toEqual(beforeWtAbsent);

    // Diverged direction: linked worktree declares a different same-project continuation.
    const divergedAnchors = anchorsFor(PROJECT_ID, 'T102', ['T102']);
    const divergedRaw = manifestText(PROJECT_ID, divergedAnchors);
    writeFileSync(join(worktreeDir, '.cleo', 'project.json'), divergedRaw);
    const beforeWtDiverged = dirSnapshot(join(worktreeDir, '.cleo'));

    const cliDiverged = runCliInWorktree([
      'session',
      'board',
      '--lead',
      '--no-prs',
      '--no-mbx',
    ]) as unknown as ResumeLeadBoard;
    const mcpDiverged = (await runMcpInWorktree('cleo_session_briefing_show', {})) as {
      resume?: ResumeBriefing['resume'];
    };

    expect(cliDiverged.continuation).toBe('T101');
    expect(cliDiverged.holds?.notes.some((n) => n.text.includes('HOLD:'))).toBe(true);
    expect(cliDiverged.leadTransfer.authorized).toBe(false);
    expect(cliDiverged.checkoutDeclaration).toMatchObject({
      sourceCheckout: 'shared-root',
      status: 'valid',
      sha256: sha256Of(divergedRaw),
      matchesShared: false,
      mismatch: 'diverged',
      adopted: false,
      transferAuthorized: false,
      declaredAnchors: {
        rootTaskIds: ['T102'],
        continuation: { kind: 'task', id: 'T102' },
        source: { kind: 'task', id: 'T100' },
      },
    });
    expect(mcpDiverged.resume?.projectAnchors?.checkoutDeclaration).toMatchObject({
      sourceCheckout: 'shared-root',
      mismatch: 'diverged',
      matchesShared: false,
      adopted: false,
      transferAuthorized: false,
    });
    expect(existsSync(join(worktreeDir, '.cleo', 'cleo.db'))).toBe(false);
    expect(dirSnapshot(join(worktreeDir, '.cleo'))).toEqual(beforeWtDiverged);
  });

  it('AC2: a foreign project ID in the linked worktree never authorizes local recovery or exposes foreign anchors', async () => {
    const sharedRaw = manifestText(PROJECT_ID, anchorsFor(PROJECT_ID, 'T101', ['T101']));
    const foreignRaw = manifestText(FOREIGN_ID, anchorsFor(FOREIGN_ID, 'T102', ['T102']));
    writeFileSync(join(mainDir, '.cleo', 'project.json'), sharedRaw);
    writeFileSync(join(worktreeDir, '.cleo', 'project.json'), foreignRaw);

    const beforeWt = dirSnapshot(join(worktreeDir, '.cleo'));
    const cliBriefing = runCliInWorktree(['briefing']) as { resume?: ResumeSummary };
    const mcpLead = (await runMcpInWorktree('cleo_session_board', {
      lead: true,
      prs: false,
      mbx: false,
    })) as unknown as ResumeLeadBoard;

    expect(cliBriefing.resume?.projectAnchors).toMatchObject({
      status: 'valid',
      projectRoot: mainDir,
      expectedProjectId: PROJECT_ID,
      projectId: PROJECT_ID,
      checkoutDeclaration: {
        sourceCheckout: 'shared-root',
        checkoutRoot: worktreeDir,
        status: 'foreign',
        projectId: FOREIGN_ID,
        sha256: sha256Of(foreignRaw),
        matchesShared: false,
        mismatch: 'foreign-project',
        adopted: false,
        transferAuthorized: false,
      },
    });
    expect(
      cliBriefing.resume?.projectAnchors?.checkoutDeclaration?.declaredAnchors,
    ).toBeUndefined();
    expect(cliBriefing.resume?.projectAnchors?.checkoutDeclaration?.reason).toMatch(
      /different project ID.*never authorizes local recovery/i,
    );

    expect(mcpLead.projectId).toBe(PROJECT_ID);
    expect(mcpLead.continuation).toBe('T101');
    expect(mcpLead.holds?.notes.some((n) => n.text.includes('HOLD:'))).toBe(true);
    expect(mcpLead.leadTransfer.authorized).toBe(false);
    expect(mcpLead.checkoutDeclaration).toMatchObject({
      status: 'foreign',
      projectId: FOREIGN_ID,
      mismatch: 'foreign-project',
      matchesShared: false,
      adopted: false,
      transferAuthorized: false,
    });
    expect(mcpLead.checkoutDeclaration?.declaredAnchors).toBeUndefined();
    expect(existsSync(join(worktreeDir, '.cleo', 'cleo.db'))).toBe(false);
    expect(dirSnapshot(join(worktreeDir, '.cleo'))).toEqual(beforeWt);
  });

  it('AC3: covers missing declaration and matching declarations without creating a second store or modifying either checkout', async () => {
    // 1. Missing declaration in linked worktree (no .cleo/project.json file at all in worktree).
    const sharedAnchors = anchorsFor(PROJECT_ID, 'T101', ['T101']);
    const sharedRaw = manifestText(PROJECT_ID, sharedAnchors);
    writeFileSync(join(mainDir, '.cleo', 'project.json'), sharedRaw);
    rmSync(join(worktreeDir, '.cleo', 'project.json'));

    const beforeMissingWt = dirSnapshot(join(worktreeDir, '.cleo'));
    const cliMissing = runCliInWorktree(['briefing']) as { resume?: ResumeSummary };
    const mcpMissing = (await runMcpInWorktree('cleo_session_briefing_show', {})) as {
      resume?: ResumeBriefing['resume'];
    };
    for (const anchors of [cliMissing.resume?.projectAnchors, mcpMissing.resume?.projectAnchors]) {
      expect(anchors).toMatchObject({
        status: 'valid',
        projectRoot: mainDir,
        checkoutDeclaration: {
          sourceCheckout: 'shared-root',
          checkoutRoot: worktreeDir,
          status: 'absent',
          projectId: null,
          sha256: null,
          matchesShared: false,
          mismatch: 'shared-only',
          adopted: false,
          transferAuthorized: false,
        },
      });
    }
    expect(existsSync(join(worktreeDir, '.cleo', 'project.json'))).toBe(false);
    expect(existsSync(join(worktreeDir, '.cleo', 'cleo.db'))).toBe(false);
    expect(dirSnapshot(join(worktreeDir, '.cleo'))).toEqual(beforeMissingWt);

    // 2. Matching declarations (identical valid .cleo/project.json in both checkouts).
    writeFileSync(join(worktreeDir, '.cleo', 'project.json'), sharedRaw);
    const beforeMatchingWt = dirSnapshot(join(worktreeDir, '.cleo'));
    const cliMatch = runCliInWorktree(['briefing']) as { resume?: ResumeSummary };
    const mcpMatch = (await runMcpInWorktree('cleo_session_board', {
      prs: false,
      mbx: false,
      gitPage: false,
    })) as { summary?: { projectAnchors?: ResumeProjectAnchors } };
    for (const anchors of [cliMatch.resume?.projectAnchors, mcpMatch.summary?.projectAnchors]) {
      expect(anchors).toMatchObject({
        status: 'valid',
        projectRoot: mainDir,
        sha256: sha256Of(sharedRaw),
        checkoutDeclaration: {
          sourceCheckout: 'shared-root',
          checkoutRoot: worktreeDir,
          status: 'valid',
          projectId: PROJECT_ID,
          sha256: sha256Of(sharedRaw),
          matchesShared: true,
          mismatch: 'none',
          adopted: false,
          transferAuthorized: false,
        },
      });
      expect(anchors?.checkoutDeclaration?.declaredAnchors).toBeUndefined();
    }
    expect(existsSync(join(worktreeDir, '.cleo', 'cleo.db'))).toBe(false);
    expect(dirSnapshot(join(worktreeDir, '.cleo'))).toEqual(beforeMatchingWt);
  });
});
