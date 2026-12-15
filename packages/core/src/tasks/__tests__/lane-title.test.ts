/**
 * Lane-owned tasks (T14921): `cleo add` and `cleo update` warn when a title
 * starts with a registered agent name, and a task records what it waits on
 * (`waitingOn`), which `cleo resume` groups the board by.
 *
 * @task T14921
 */

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TaskWaitingOn } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drainWarnings } from '../../output.js';
import { computeResumeSummary } from '../../sessions/resume-board.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { resetDbState } from '../../store/sqlite.js';
import { addTask } from '../add.js';
import { agentNameInTitle, agentTitleWarning, parseWaitingOn } from '../lane-title.js';
import { updateTask } from '../update.js';

vi.mock('../../store/agent-registry-accessor.js', () => ({
  listRegisteredAgentNames: async () => ['codex-2', 'Axiom Lead'],
}));

describe('agentNameInTitle (T14921)', () => {
  const names = ['codex-2', 'Axiom Lead', 'cleo-prime', 'ab'];

  it('matches a whole registered name at the start, case-insensitive, after brackets or @', () => {
    expect(agentNameInTitle('codex-2: fix the importer', names)).toBe('codex-2');
    expect(agentNameInTitle('[Codex-2] fix the importer', names)).toBe('codex-2');
    expect(agentNameInTitle('@axiom lead triage', names)).toBe('Axiom Lead');
    expect(agentNameInTitle('cleo-prime', names)).toBe('cleo-prime');
  });

  it('ignores a partial name, a name later in the title and names under three characters', () => {
    expect(agentNameInTitle('cleo-primer rollout', names)).toBeNull();
    expect(agentNameInTitle('codex-20 cleanup', names)).toBeNull();
    expect(agentNameInTitle('Fix importer for codex-2', names)).toBeNull();
    expect(agentNameInTitle('ab testing harness', names)).toBeNull();
  });

  it('fails open when the registry cannot be read', async () => {
    const broken = async (): Promise<string[]> => {
      throw new Error('registry locked');
    };
    expect(await agentTitleWarning('codex-2: fix', broken)).toBeUndefined();
    expect(await agentTitleWarning('codex-2: fix', async () => ['codex-2'])).toContain(
      "agent name 'codex-2'",
    );
  });
});

describe('parseWaitingOn (T14921)', () => {
  it('accepts the five values, clears with none on update only, refuses the rest', () => {
    for (const value of ['owner', 'person', 'pr', 'lab', 'ci']) {
      expect(parseWaitingOn(value, false)).toBe(value);
    }
    expect(parseWaitingOn(undefined, true)).toBeUndefined();
    expect(parseWaitingOn('none', true)).toBeNull();
    expect(parseWaitingOn(null, true)).toBeNull();
    expect(() => parseWaitingOn('none', false)).toThrow(/waitingOn must be one of/);
    expect(() => parseWaitingOn('review', true)).toThrow(/owner, person, pr, lab, ci, none/);
  });
});

describe('waitingOn on add, update and cleo resume (T14921)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    env = await createTestDb();
    process.env['CLEO_DIR'] = env.cleoDir;
    await writeFile(
      join(env.cleoDir, 'config.json'),
      JSON.stringify({
        enforcement: { session: { requiredForMutate: false }, acceptance: { mode: 'off' } },
        lifecycle: { mode: 'off' },
        verification: { enabled: false },
      }),
    );
    drainWarnings();
  });

  afterEach(async () => {
    delete process.env['CLEO_DIR'];
    resetDbState();
    await env.cleanup();
  });

  it('stores waitingOn, warns on an agent-name title, clears it, and groups the board', async () => {
    const added = await addTask(
      {
        title: 'codex-2: wire the importer',
        description: 'Importer wiring for the lane-title test',
        waitingOn: 'pr',
        skipContainmentInvariant: true,
      },
      env.tempDir,
      env.accessor,
    );
    expect(added.warnings?.some((w) => w.includes("agent name 'codex-2'"))).toBe(true);
    expect((await env.accessor.loadSingleTask(added.task.id))?.waitingOn).toBe('pr');

    const owner = await addTask(
      {
        title: 'Pick the importer storage format',
        description: 'Needs an owner decision on the format',
        waitingOn: 'owner',
        skipContainmentInvariant: true,
      },
      env.tempDir,
      env.accessor,
    );
    expect(owner.warnings ?? []).toEqual([]);

    // The warning rides the dry-run preview too; an unknown wait is refused.
    const preview = await addTask(
      {
        title: 'codex-2: preview the importer',
        description: 'Dry-run preview for the lane-title test',
        dryRun: true,
        skipContainmentInvariant: true,
      },
      env.tempDir,
      env.accessor,
    );
    expect(preview.dryRun).toBe(true);
    expect(preview.warnings?.some((w) => w.includes("agent name 'codex-2'"))).toBe(true);
    await expect(
      addTask(
        {
          title: 'Wait on review',
          description: 'An unknown waitingOn value',
          waitingOn: 'review' as TaskWaitingOn,
          skipContainmentInvariant: true,
        },
        env.tempDir,
        env.accessor,
      ),
    ).rejects.toThrow(/waitingOn must be one of/);

    const summary = await computeResumeSummary(env.tempDir);
    expect(summary.waitingOn.pr).toEqual({ count: 1, ids: [added.task.id] });
    expect(summary.waitingOn.owner).toEqual({ count: 1, ids: [owner.task.id] });
    expect(summary.waitingOn.ci).toEqual({ count: 0, ids: [] });
    // A task that records it waits on the owner is parked on the owner.
    expect(summary.waitingOnOwner).toContain(owner.task.id);

    await updateTask(
      { taskId: added.task.id, waitingOn: null, title: 'Axiom Lead importer follow-up' },
      env.tempDir,
      env.accessor,
    );
    expect((await env.accessor.loadSingleTask(added.task.id))?.waitingOn).toBeUndefined();
    expect(drainWarnings()?.map((w) => w.code)).toContain('W_AGENT_NAME_IN_TITLE');
    expect((await computeResumeSummary(env.tempDir)).waitingOn.pr.count).toBe(0);
  });
});
