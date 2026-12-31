/**
 * `cleo plan save`: one step keeps a plan, its task and the links between them (T16617).
 *
 * @task T16617
 */

import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { EngineResult } from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { subjectSlug } from '../docs/doc-name-rule.js';
import { updateDocBySlug } from '../docs/docs-update.js';
import { markdownTitle } from '../docs/duplicate-check.js';
import { planSha } from '../docs/open-plans.js';
import { cleoErrorToEngineResult } from '../errors-to-engine.js';
import { createAttachmentStore } from '../store/attachment-store.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { resolveBoundSession } from '../store/session-store.js';
import { resolveClaimAgent } from '../task-work/claims.js';
import { addTask } from '../tasks/add.js';
import { updateTask } from '../tasks/update.js';
import { harnessesOf, planLogNote, readPlanLog } from './log.js';
import { planSteps } from './steps.js';
import { APPROVE_PLAN, planQuestionMark, readApproval } from './view.js';

/** Label of a task that `cleo plan save` made for its plan. */
const PLAN_LABEL = 'plan';

/** Fewest criteria a task needs (`enforcement.acceptance`). */
const MIN_CRITERIA = 3;

/** What to save. */
export interface SavePlanInput {
  /** The plan as Markdown. */
  readonly text: string;
  /** Slug of the plan to change; without it, the title decides. */
  readonly plan?: string;
  /** Task the plan belongs to; without it a new plan gets a task of its own. */
  readonly taskId?: string;
  /** Epic for that new task; without it the project's epic for plans. */
  readonly parentId?: string;
  /** Version the text was written on. Another text over an existing plan needs it. */
  readonly base?: string;
  /** Put the plan to the owner: nobody starts it before the answer. */
  readonly owner?: boolean;
}

/** What was saved. */
export interface SavePlanResult {
  readonly plan: string;
  readonly created: boolean;
  /** False when the text was already the current version. */
  readonly changed: boolean;
  readonly taskId: string;
  readonly version: string | null;
  /** Criteria added to the plan's own task for new steps. */
  readonly addedSteps: string[];
  /** Criteria of that task that the plan no longer names. They stay until somebody removes them. */
  readonly leftSteps: string[];
  /** The owner question, when the plan waits for the owner. */
  readonly question?: string;
  /** The line that reopens the plan in any session. */
  readonly reopen: string;
}

/** Adds a document; the docs domain of the CLI has the one full write path. */
export type AddDoc = (input: {
  ownerId: string;
  slug: string;
  content: string;
}) => Promise<EngineResult<{ headVersionUid?: string }>>;

/** The epic that holds the tasks of plans without a parent. A repeat returns the same one. */
async function plansEpic(root: string): Promise<string> {
  const saga = await addTask(
    {
      title: 'Plans',
      type: 'saga',
      description: 'Root of the tasks that cleo plan save makes.',
      acceptance: [
        'Every plan of this project has a task',
        'Every finished plan is closed with proof',
        'Every dropped plan is cancelled with a reason',
      ],
      forceDuplicate: true,
      idempotencyKey: 'cleo-plans-saga',
    },
    root,
  );
  const epic = await addTask(
    {
      title: 'Saved plans',
      type: 'epic',
      parentId: saga.task.id,
      description: 'Holds the task of each plan that cleo plan save keeps without a parent.',
      acceptance: [
        'Each plan here has its document linked',
        'Each step of a plan is a criterion of its task',
        'Each finished plan is closed with proof',
        'Each dropped plan is cancelled with a reason',
        'No plan here belongs to another epic',
      ],
      pipelineStage: 'implementation',
      forceDuplicate: true,
      idempotencyKey: 'cleo-plans-epic',
    },
    root,
  );
  return epic.task.id;
}

/** The criteria of a new plan's task: its steps, filled up to the fewest a task may have. */
function criteriaOf(title: string, steps: readonly string[]): string[] {
  const fill = [
    `"${title}" is carried out as the plan says`,
    'The plan says what is still open, or that nothing is',
    'Somebody other than the author checked the result',
  ];
  return [...steps, ...fill.slice(0, Math.max(0, MIN_CRITERIA - steps.length))];
}

async function logSave(root: string, taskId: string, slug: string, text: string): Promise<void> {
  const bound = await resolveBoundSession(root, undefined, { readOnly: true }).catch(() => null);
  const sessionId = bound?.session.id ?? 'none';
  const by = {
    sessionId,
    agent: resolveClaimAgent(bound?.session) ?? 'unnamed',
    harness: (await harnessesOf(root, [sessionId])).get(sessionId) ?? null,
  };
  await updateTask({ taskId, notes: planLogNote(slug, by, 'saved', { text }) }, root);
}

/** Ask the owner about this text of the plan, once: a repeat gives the question that is there. */
async function askAbout(
  root: string,
  plan: { taskId: string; slug: string; title: string; text: string },
): Promise<string> {
  const sha256 = createHash('sha256').update(plan.text).digest('hex');
  const asked = await readApproval(root, plan.taskId, plan.slug, sha256);
  if (asked?.id && asked.current && (asked.answer === null || asked.answer === APPROVE_PLAN))
    return asked.id;
  const { askOwner } = await import('../tasks/owner-ask.js');
  const { decisionId } = await askOwner(root, plan.taskId, {
    question: `Start the plan "${plan.title}"? ${planQuestionMark(plan.slug, sha256)}`,
    options: [
      { label: APPROVE_PLAN, description: 'Agents carry the plan out as it is now.' },
      { label: 'Change', description: 'Nothing starts; the plan is changed and asked again.' },
    ],
    recommended: APPROVE_PLAN,
  });
  return decisionId;
}

/**
 * Create or change a plan with its task and links. A repeat of a save that was cut off goes on
 * where it stopped: the task is found by its key, the document by its slug.
 *
 * @param projectRoot - Project root.
 * @param input - The text and where it belongs.
 * @param addDoc - Writes a new document.
 * @returns What was saved and the line that reopens it, or the refusal.
 */
export async function savePlan(
  projectRoot: string,
  input: SavePlanInput,
  addDoc: AddDoc,
): Promise<EngineResult<SavePlanResult>> {
  const root = realpathSync(projectRoot);
  const firstLine = input.text.split('\n').find((line) => line.trim() !== '') ?? '';
  const title = (markdownTitle(input.text) ?? firstLine.trim()).slice(0, 120);
  if (!title)
    // @sync-invariant none:input-shape nothing was written
    return engineError('E_VALIDATION', 'There is no plan text to save', {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: 'Pipe the plan as Markdown with a "# Title" and a list under "## Steps": cleo plan save < plan.md',
    });
  const slug = input.plan ?? subjectSlug(title);
  const store = createAttachmentStore();
  const existing = await store.findBySlug(slug, root);
  if ((existing && existing.type !== 'plan') || (!existing && input.plan))
    // @sync-invariant none:input-shape nothing was written
    return engineError(
      existing ? 'E_VALIDATION' : 'E_NOT_FOUND',
      existing ? `${slug} is a ${existing.type ?? 'document'}, not a plan` : `No plan ${slug}`,
      {
        exitCode: existing ? ExitCode.VALIDATION_ERROR : ExitCode.NOT_FOUND,
        fix: existing ? 'Give the plan another title' : 'cleo plan',
      },
    );
  const accessor = await getTaskAccessor(root);
  const steps = planSteps(input.text).map((step) => step.text);
  try {
    let taskId: string;
    let version: string | null = null;
    let changed = true;
    let question: string | undefined;
    // Asked before the document is written: a save that is cut off never leaves a plan that waits for nobody.
    const ask = async (owner: string) => {
      if (input.owner)
        question = await askAbout(root, { taskId: owner, slug, title, text: input.text });
    };
    const added: string[] = [];
    const left: string[] = [];
    if (existing) {
      const owners = await store.listRefs(existing.metadata.id, root);
      const owner = owners.find((ref) => ref.ownerType === 'task')?.ownerId;
      if (!owner || (input.taskId && input.taskId !== owner))
        // @sync-invariant none:input-shape nothing was written
        return engineError('E_VALIDATION', `Plan ${slug} belongs to ${owner ?? 'no task'}`, {
          exitCode: ExitCode.VALIDATION_ERROR,
          fix: `cleo plan save ${slug}`,
        });
      taskId = owner;
      const { readDocHeadVersionUid } = await import('../docs/fetch-result.js');
      const head = await readDocHeadVersionUid(root, slug);
      const now = await store.get(await planSha(root, existing), root);
      const differs = now?.bytes.toString('utf8') !== input.text;
      if (differs && !head)
        // @sync-invariant none:local-only without a version nobody can say what they read; nothing was written
        return engineError('E_CONFLICT', `Plan ${slug} has no version history yet`, {
          exitCode: ExitCode.VERSION_CONFLICT,
          fix: `Run \`cleo docs migrate\`, then \`cleo plan ${slug}\`.`,
        });
      if (differs && input.base !== head)
        // @sync-invariant none:local-only the writer has not read the current text; nothing was written
        return engineError(
          'E_CONFLICT',
          input.base
            ? `Plan ${slug} was changed since version ${input.base}; it is at ${head} now`
            : `Plan ${slug} exists; name the version you changed`,
          {
            exitCode: ExitCode.VERSION_CONFLICT,
            fix: `Read it with \`cleo docs fetch ${slug} --content\`, then run \`cleo plan save ${slug} --base ${head}\`.`,
          },
        );
      await ask(taskId);
      const saved = await updateDocBySlug(root, {
        slug,
        content: input.text,
        // Without a status the update would make a proposed plan a draft again.
        status: existing.lifecycleStatus,
        ...(input.base && { baseVersionUid: input.base }),
      });
      if (!saved.ok)
        return engineError(saved.error.code, saved.error.message, { fix: saved.error.fix });
      changed = saved.result.changed;
      version = saved.result.headVersionUid ?? null;
      const task = await accessor.loadSingleTask(taskId);
      // Only a task made for the plan follows its steps. What is there stays, with its proofs.
      const have = (task?.acceptance ?? []).filter((each) => typeof each === 'string');
      const plain = have.length === (task?.acceptance ?? []).length;
      // Also when the text is the same: an earlier save may have been cut off before this.
      if (plain && task?.labels?.includes(PLAN_LABEL)) {
        added.push(...steps.filter((step) => !have.includes(step)));
        const fill = criteriaOf(title, []);
        left.push(...have.filter((each) => !steps.includes(each) && !fill.includes(each)));
        if (added.length > 0)
          await updateTask(
            {
              taskId,
              acceptance: [...have, ...added],
              reason: `plan ${slug} has new steps`,
            },
            root,
          );
      }
    } else {
      if (input.taskId) {
        if (!(await accessor.taskExists(input.taskId)))
          // @sync-invariant none:input-shape nothing was written
          return engineError('E_NOT_FOUND', `Task ${input.taskId} not found`, {
            exitCode: ExitCode.NOT_FOUND,
            fix: `cleo find ${input.taskId}`,
          });
        taskId = input.taskId;
      } else {
        const made = await addTask(
          {
            title,
            type: 'task',
            parentId: input.parentId ?? (await plansEpic(root)),
            description: `Plan. Open it with: cleo plan ${slug}`,
            acceptance: criteriaOf(title, steps),
            labels: [PLAN_LABEL],
            forceDuplicate: true,
            idempotencyKey: `plan-${slug}`,
          },
          root,
        );
        taskId = made.task.id;
      }
      await ask(taskId);
      const doc = await addDoc({ ownerId: taskId, slug, content: input.text });
      if (!doc.success) return doc;
      version = doc.data.headVersionUid ?? null;
    }
    const notes = (await accessor.loadSingleTask(taskId))?.notes ?? [];
    if (changed || !readPlanLog(notes, slug).some((entry) => entry.event === 'saved'))
      await logSave(root, taskId, slug, title);
    return engineSuccess({
      plan: slug,
      created: !existing,
      changed,
      taskId,
      version,
      addedSteps: added,
      leftSteps: left,
      ...(question && { question }),
      reopen: `cleo plan ${slug}`,
    });
  } catch (error) {
    return cleoErrorToEngineResult(error, 'E_INTERNAL', 'The plan could not be saved');
  }
}
