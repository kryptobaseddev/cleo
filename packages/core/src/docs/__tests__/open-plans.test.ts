/**
 * The open plans of a project and of a task, one line each (T16615).
 *
 * @task T16615
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bindTestSession,
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { closeBrainDb } from '../../store/memory-sqlite.js';
import { askOwner } from '../../tasks/owner-ask.js';
import { updateDocBySlug } from '../docs-update.js';
import { readOpenPlans } from '../open-plans.js';

const ASKER = 'ses_20261229000000_a5a5a5';

let env: TestDbEnv;

async function plan(owner: string, body: string, slug?: string): Promise<string> {
  const bytes = Buffer.from(body, 'utf-8');
  const meta = await createAttachmentStore().put(
    bytes,
    { kind: 'blob', storageKey: '', mime: 'text/markdown', size: bytes.byteLength },
    'task',
    owner,
    'test',
    env.tempDir,
    { ...(slug && { slug }), type: 'plan' },
  );
  return meta.id;
}

beforeEach(async () => {
  env = await createTestDb();
  vi.stubEnv('CLEO_DIR', env.cleoDir);
  await bindTestSession(env, ASKER);
  await seedTasks(env.accessor, [
    { id: 'T001', title: 'Open work' },
    { id: 'T002', title: 'More open work' },
    { id: 'T003', title: 'Finished work', status: 'done', completedAt: '2026-12-01T00:00:00Z' },
  ]);
});

afterEach(async () => {
  closeBrainDb();
  vi.unstubAllEnvs();
  await env.cleanup();
});

describe('readOpenPlans (T16615)', () => {
  it('gives nothing without a plan', async () => {
    expect(await readOpenPlans(env.tempDir)).toBeUndefined();
    expect(await readOpenPlans(env.tempDir, 'T001')).toBeUndefined();
  });

  it('names the current plan with title, state and the command that opens it, never an old revision', async () => {
    await plan('T001', '# First title\n\nOne.\n', 'reader-plan');
    const update = await updateDocBySlug(env.tempDir, {
      slug: 'reader-plan',
      content: '# Second title\n\nTwo.\n',
    });
    expect(update.ok, JSON.stringify(update)).toBe(true);
    const line = 'Second title (T001, draft): cleo docs fetch reader-plan';
    expect(await readOpenPlans(env.tempDir, 'T001')).toEqual({
      count: 1,
      waitingOnOwner: 0,
      lines: [line],
      read: 'cleo docs list --task T001 --type plan',
    });
    expect((await readOpenPlans(env.tempDir))?.lines).toEqual([line]);
  });

  it('opens a plan without a slug by its id', async () => {
    const id = await plan('T001', 'No heading here.\n');
    expect((await readOpenPlans(env.tempDir, 'T001'))?.lines).toEqual([
      `Plan (T001, draft): cleo docs fetch ${id}`,
    ]);
  });

  it('leaves out a superseded plan and, for the project, the plan of a finished task', async () => {
    await plan('T001', '# Old\n', 'old-plan');
    await plan('T001', '# New\n', 'new-plan');
    await plan('T003', '# Done\n', 'done-plan');
    const superseded = await updateDocBySlug(env.tempDir, {
      slug: 'old-plan',
      status: 'superseded',
      supersededBy: 'new-plan',
    });
    expect(superseded.ok, JSON.stringify(superseded)).toBe(true);
    const project = await readOpenPlans(env.tempDir);
    expect(project?.count).toBe(1);
    expect(project?.lines[0]).toContain('new-plan');
    // Asked for by name, the finished task still shows its plan.
    expect((await readOpenPlans(env.tempDir, 'T003'))?.lines[0]).toContain('done-plan');
  });

  it('does not call a plan waiting for a question about something else (T16683)', async () => {
    await plan(
      'T001',
      '# Goal recovery\n\nThe question about mailboxes blocks nothing here.\n',
      'recovery',
    );
    const ask = (question: string) =>
      askOwner(
        env.tempDir,
        'T001',
        {
          question,
          options: [
            { label: 'Yes', description: 'Do it.' },
            { label: 'No', description: 'Leave it.' },
          ],
          recommended: 'Yes',
        },
        { CLEO_SESSION_ID: ASKER },
      );
    const other = await ask('May agents open the old mailboxes?');
    expect(await readOpenPlans(env.tempDir, 'T001')).toMatchObject({
      waitingOnOwner: 0,
      lines: [
        `Goal recovery (T001, draft, its task has another question: cleo ask show ${other.decisionId}): cleo docs fetch recovery`,
      ],
    });
    // One that names the plan makes it wait, whatever was asked before. Asking parks the task, so
    // somebody has gone on with it in between.
    await env.accessor.updateTaskFields('T001', { status: 'pending' });
    const own = await ask('Accept goal recovery as written?');
    expect(await readOpenPlans(env.tempDir, 'T001')).toMatchObject({
      waitingOnOwner: 1,
      lines: [
        `Goal recovery (T001, draft, waits for the owner: "Accept goal recovery as written?" cleo ask show ${own.decisionId}): cleo docs fetch recovery`,
      ],
    });
  });

  it('makes only the plan wait that is asked about, of several under one task (T16683, T16682)', async () => {
    await plan('T001', '# Goal recovery\n', 'goal-recovery');
    await plan('T001', '# Goal recovery across providers\n', 'goal-recovery-v2');
    const { decisionId } = await askOwner(
      env.tempDir,
      'T001',
      {
        question: 'Accept Goal recovery across providers?',
        options: [
          { label: 'Yes', description: 'Do it.' },
          { label: 'No', description: 'Leave it.' },
        ],
        recommended: 'Yes',
      },
      { CLEO_SESSION_ID: ASKER },
    );
    expect(await readOpenPlans(env.tempDir, 'T001')).toMatchObject({
      waitingOnOwner: 1,
      lines: [
        `Goal recovery across providers (T001, draft, waits for the owner: "Accept Goal recovery across providers?" cleo ask show ${decisionId}): cleo docs fetch goal-recovery-v2`,
        `Goal recovery (T001, draft, its task has another question: cleo ask show ${decisionId}): cleo docs fetch goal-recovery`,
      ],
    });
    // Beside a proposed plan and an ordinary draft of another task.
    await plan('T002', '# Proposed work\n', 'proposed-work');
    await plan('T002', '# Ordinary work\n', 'ordinary-work');
    const proposed = await updateDocBySlug(env.tempDir, {
      slug: 'proposed-work',
      status: 'proposed',
    });
    expect(proposed.ok, JSON.stringify(proposed)).toBe(true);
    const all = await readOpenPlans(env.tempDir);
    expect(all).toMatchObject({ count: 4, waitingOnOwner: 2 });
    expect(all?.lines.slice(0, 2).join()).toContain('proposed-work');
    expect(all?.lines.slice(0, 2).join()).toContain('goal-recovery-v2');
    expect(all?.lines[2]).not.toContain('waits for the owner');
  });

  it.each([
    ['Start recovery-tools-extended?', ['recovery-tools-extended']],
    ['Start recovery-tools?', ['recovery-tools']],
    [
      'Review both recovery-tools and recovery-tools-extended?',
      ['recovery-tools', 'recovery-tools-extended'],
    ],
    ['Read old mailboxes?', []],
    ['Approve this plan?', []],
  ])('%s is about the plans it names whole (T16683, T16682)', async (question, named) => {
    const slugs = ['recovery-tools', 'recovery-tools-extended'];
    await plan('T001', '# Alpha review\n', 'recovery-tools');
    await plan('T001', '# Beta check\n', 'recovery-tools-extended');
    const { decisionId } = await askOwner(
      env.tempDir,
      'T001',
      {
        question,
        options: [
          { label: 'Yes', description: 'Do it.' },
          { label: 'No', description: 'Leave it.' },
        ],
        recommended: 'Yes',
      },
      { CLEO_SESSION_ID: ASKER },
    );
    const asked = `waits for the owner: "${question}" cleo ask show ${decisionId}`;
    /** The slugs of the lines that say this. */
    const saying = async (text: string) =>
      ((await readOpenPlans(env.tempDir, 'T001'))?.lines ?? [])
        .filter((line) => line.includes(text))
        .map((line) => line.slice(line.lastIndexOf(' ') + 1))
        .sort();
    expect((await readOpenPlans(env.tempDir, 'T001'))?.waitingOnOwner).toBe(named.length);
    expect(await saying(asked)).toEqual(named);
    // Every plan of the task still shows the question.
    expect(await saying(`cleo ask show ${decisionId}`)).toEqual(slugs);

    // A proposed plan waits anyway; the question still stands only at the plan it names.
    for (const slug of slugs) {
      const proposed = await updateDocBySlug(env.tempDir, { slug, status: 'proposed' });
      expect(proposed.ok, JSON.stringify(proposed)).toBe(true);
    }
    expect((await readOpenPlans(env.tempDir, 'T001'))?.waitingOnOwner).toBe(2);
    expect(await saying(asked)).toEqual(named);
    expect(await saying('waits for the owner to accept it')).toEqual(
      slugs.filter((slug) => !named.includes(slug)),
    );
  });

  it('shows the plans that wait for the owner first and as such', async () => {
    await plan('T002', '# Asked\n', 'asked-plan');
    await plan('T001', '# Proposed\n', 'proposed-plan');
    for (const n of [1, 2, 3]) await plan('T001', `# Draft ${n}\n`, `draft-plan-${n}`);
    const proposed = await updateDocBySlug(env.tempDir, {
      slug: 'proposed-plan',
      status: 'proposed',
    });
    expect(proposed.ok, JSON.stringify(proposed)).toBe(true);
    const { decisionId } = await askOwner(
      env.tempDir,
      'T002',
      {
        question: 'Start this plan?',
        options: [
          { label: 'Yes', description: 'Work starts now.' },
          { label: 'No', description: 'The plan waits.' },
        ],
        recommended: 'Yes',
      },
      { CLEO_SESSION_ID: ASKER },
    );
    const plans = await readOpenPlans(env.tempDir);
    expect(plans).toMatchObject({ count: 5, waitingOnOwner: 2 });
    expect(plans?.lines).toHaveLength(3);
    expect(plans?.lines.slice(0, 2).sort()).toEqual([
      `Asked (T002, draft, waits for the owner: "Start this plan?" cleo ask show ${decisionId}): cleo docs fetch asked-plan`,
      'Proposed (T001, proposed, waits for the owner to accept it): cleo docs fetch proposed-plan',
    ]);
    expect(plans?.lines[2]).not.toContain('waits for the owner');
  });
});
