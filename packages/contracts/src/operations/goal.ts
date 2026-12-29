/**
 * Goal domain operations: read a project's goals over a host (T16332).
 *
 * All three are queries. Starting, closing or approving a goal is not an
 * operation here.
 *
 * @task T16332
 */

import type { GoalContract, GoalContractIssue, GoalStatusReport } from '../goal-contract.js';
import type { GoalRuntimeRunStatus } from '../goal-runtime.js';
import type { OperationOutputContract } from './output-contract.js';

/** Parameters for `goal.status` and `goal.progress`. */
export interface GoalReadParams {
  /** Only goals serving this task. */
  taskId?: string;
}

/** Result of `goal.status`: what `cleo goal status` reports. */
export type GoalStatusResult = GoalStatusReport;

/** One criterion or invariant of a run, as `goal.progress` lists it. */
export interface GoalProgressCriterion {
  /** Criterion id (`C1`). */
  id: string;
  /** What must be true. */
  statement: string;
  /** `pass` when met; otherwise the runtime's state for it. */
  status: string;
  /** Whether the goal needs it. */
  essential: boolean;
  /** Whether it must hold throughout the run. */
  invariant: boolean;
}

/** The live run, else the newest finished one, without evidence and verdict text. */
export interface GoalProgressRun {
  /** Goal slug. */
  goal: string;
  /** Run id. */
  runId: string | null;
  /** Goal title. */
  title: string;
  /** Run state. */
  status: GoalRuntimeRunStatus;
  /** Why the run is in that state, when the runtime says. */
  reason: string | null;
  /** Harness driving the run; `null` when the runtime does not record it. */
  harness: string | null;
  /** CLEO tasks the goal serves; empty when its `goal.yaml` is gone. */
  tasks: string[];
  /** Turns taken. */
  turn: number;
  /** Criteria met. */
  proven: number;
  /** Criteria in total. */
  total: number;
  /** Every criterion and invariant. */
  criteria: GoalProgressCriterion[];
  /** Id of the first essential criterion not met; `null` when none is left or the run ended. */
  next: string | null;
  /** Used share of the run budget, 0 to 1. */
  budgetRatio: number;
  /** What blocks the run, when something does. */
  blocker: string | null;
  /** Last change, epoch milliseconds. */
  updatedAt: number;
}

/** Result of `goal.progress`. */
export interface GoalProgressResult {
  /** Whether the CLEO Goal runtime is installed on the host. */
  runtime: 'installed' | 'not-installed';
  /** The run, or `null` when the project (or task) has none. */
  run: GoalProgressRun | null;
}

/** Parameters for `goal.draft.show`. */
export interface GoalDraftShowParams {
  /** Goal slug, as `goal.status` lists it. */
  slug: string;
}

/** Result of `goal.draft.show`: a drafted goal's contract. */
export interface GoalDraftShowResult {
  /** Goal slug. */
  slug: string;
  /** CLEO tasks the goal serves. */
  tasks: string[];
  /** SHA-256 of the `goal.yaml`, the lock a run started from it carries. */
  lock: string;
  /** The contract; `null` when an issue refuses it. */
  contract: GoalContract | null;
  /** Errors and warnings found in it. */
  issues: GoalContractIssue[];
}

/** OUTPUT contract for `goal.status`. */
export const goalStatusOutputContract: OperationOutputContract = {
  operation: 'goal.status',
  shapeNote:
    'goals[] are the drafted goals and the tasks they serve; live is the live run, else the newest finished one, or null.',
  dataSchema: {
    type: 'object',
    required: ['runtime', 'live', 'goals'],
    additionalProperties: true,
    properties: {
      runtime: { type: 'string', enum: ['installed', 'not-installed'] },
      live: { type: ['object', 'null'], additionalProperties: true },
      goals: {
        type: 'array',
        items: {
          type: 'object',
          required: ['slug', 'title', 'tasks'],
          additionalProperties: true,
          properties: {
            slug: { type: 'string' },
            title: { type: ['string', 'null'] },
            tasks: { type: 'array', items: { type: 'string' } },
            problem: { type: 'string' },
          },
        },
      },
      continuationWarning: { type: 'string' },
    },
  },
  fieldPointers: ['/data/runtime', '/data/live', '/data/goals', '/data/goals/0/slug'],
};

/** OUTPUT contract for `goal.progress`. */
export const goalProgressOutputContract: OperationOutputContract = {
  operation: 'goal.progress',
  shapeNote:
    'run is the live run, else the newest finished one, or null when there is none; next is the first essential criterion not met.',
  dataSchema: {
    type: 'object',
    required: ['runtime', 'run'],
    additionalProperties: false,
    properties: {
      runtime: { type: 'string', enum: ['installed', 'not-installed'] },
      run: {
        type: ['object', 'null'],
        required: ['goal', 'runId', 'status', 'tasks', 'proven', 'total', 'criteria', 'next'],
        additionalProperties: false,
        properties: {
          goal: { type: 'string' },
          runId: { type: ['string', 'null'] },
          title: { type: 'string' },
          status: { type: 'string' },
          reason: { type: ['string', 'null'] },
          harness: { type: ['string', 'null'] },
          tasks: { type: 'array', items: { type: 'string' } },
          turn: { type: 'number' },
          proven: { type: 'number' },
          total: { type: 'number' },
          criteria: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'statement', 'status', 'essential', 'invariant'],
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                statement: { type: 'string' },
                status: { type: 'string' },
                essential: { type: 'boolean' },
                invariant: { type: 'boolean' },
              },
            },
          },
          next: { type: ['string', 'null'] },
          budgetRatio: { type: 'number' },
          blocker: { type: ['string', 'null'] },
          updatedAt: { type: 'number' },
        },
      },
    },
  },
  fieldPointers: [
    '/data/runtime',
    '/data/run',
    '/data/run/goal',
    '/data/run/runId',
    '/data/run/status',
    '/data/run/tasks',
    '/data/run/proven',
    '/data/run/total',
    '/data/run/next',
  ],
};

/** OUTPUT contract for `goal.draft.show`. */
export const goalDraftShowOutputContract: OperationOutputContract = {
  operation: 'goal.draft.show',
  shapeNote: 'contract is the goal/v1 contract, or null when an error in issues[] refuses it.',
  dataSchema: {
    type: 'object',
    required: ['slug', 'tasks', 'lock', 'contract', 'issues'],
    additionalProperties: false,
    properties: {
      slug: { type: 'string' },
      tasks: { type: 'array', items: { type: 'string' } },
      lock: { type: 'string' },
      contract: { type: ['object', 'null'], additionalProperties: true },
      issues: {
        type: 'array',
        items: {
          type: 'object',
          required: ['level', 'path', 'message'],
          additionalProperties: false,
          properties: {
            level: { type: 'string', enum: ['error', 'warning'] },
            path: { type: 'string' },
            message: { type: 'string' },
          },
        },
      },
    },
  },
  fieldPointers: ['/data/slug', '/data/tasks', '/data/lock', '/data/contract', '/data/issues'],
};
