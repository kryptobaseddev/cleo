/**
 * goal/v1 zod schema and its published JSON Schema (T15397 AC1): the schema
 * accepts a full parsed contract with workstreams and autonomy.level, refuses a
 * field CLEO Goal's `Contract` does not have, and
 * `schemas/goal-contract.schema.json` is what `toJSONSchema()` emits.
 *
 * @task T15397
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { GoalContract } from '../goal-contract.js';
import {
  GOAL_AUTONOMY_LEVEL_POLICY,
  GOAL_AUTONOMY_LEVELS,
  GOAL_CHECK_KINDS,
  GOAL_CONTRACT_SCHEMA,
} from '../goal-contract.js';
import { goalContractSchema } from '../goal-contract-schema.js';

const contract: GoalContract = {
  schema: GOAL_CONTRACT_SCHEMA,
  id: 'ship-t169',
  title: 'Ship T169',
  priority: 'high',
  intent: { verbatim: 'ship T169' },
  outcome: 'T169 evidence is returned by both workers',
  scope: { in: ['src/'], out: [] },
  non_goals: ['unrelated refactors'],
  constraints: [],
  criteria: [
    {
      id: 'C1',
      statement: 'unit tests pass',
      essential: true,
      check: { kind: 'command', run: 'vitest run a.test.ts', expect: { exit: 0 }, runs: 2 },
      proves: ['T169#AC1'],
    },
  ],
  invariants: [
    {
      id: 'I1',
      statement: 'oracle unchanged',
      essential: true,
      check: { kind: 'diff', paths: ['t/'] },
    },
  ],
  cleo: { saga: 'T160', epics: ['T165'], tasks: [{ id: 'T169', acs: { testsPassed: ['AC1'] } }] },
  workstreams: [
    {
      id: 'engine',
      title: 'the engine work',
      task: 'T169',
      worker: 'builder@macbook',
      done_when: 'T169 evidence is returned with atoms',
      gates: ['testsPassed'],
    },
  ],
  protect: [],
  assumptions: [{ id: 'A1', text: 'x', status: 'assumed' }],
  plan: [{ id: 'S1', title: 'Do it', proves: ['C1'], depends_on: [] }],
  budget: { turns: 40, wallMs: 5_400_000, tokens: 400_000 },
  stop: { escalate_when: [] },
  autonomy: {
    questions: 'defer',
    on_user_message: 'steer',
    on_interrupt: 'pause',
    level: 'standard',
    amend: ['timeout', 'recover'],
    on_stall: 'continue',
    visit_new_projects: true,
    delegate: ['bless', 'rebase'],
  },
  verification: { mode: 'host+verifier', max_rejections: 3, read: [] },
  execution: {},
  meta: { any: ['yaml', 1] },
};

describe('goal/v1 zod schema (T15397)', () => {
  it('holds the const data CLEO Goal keeps beside its types', () => {
    expect([...GOAL_CHECK_KINDS]).toEqual([
      'command',
      'file',
      'contains',
      'absent',
      'diff',
      'verifier',
      'human',
    ]);
    expect([...GOAL_AUTONOMY_LEVELS]).toEqual(['conservative', 'standard', 'full']);
    expect(GOAL_AUTONOMY_LEVEL_POLICY.standard).toEqual({
      on_stall: 'continue',
      amend: ['timeout', 'recover'],
    });
  });

  it('accepts a full contract with workstreams and autonomy.level', () => {
    expect(goalContractSchema.safeParse(contract).error?.issues ?? []).toEqual([]);
  });

  it('rejects unknown delegated acts in the parsed contract', () => {
    expect(
      goalContractSchema.safeParse({
        ...contract,
        autonomy: { ...contract.autonomy, delegate: ['merge'] },
      }).success,
    ).toBe(false);
  });

  it('refuses a field the contract does not have, an unknown level and a wildcard worker', () => {
    expect(goalContractSchema.safeParse({ ...contract, extra: 1 }).success).toBe(false);
    expect(
      goalContractSchema.safeParse({
        ...contract,
        autonomy: { ...contract.autonomy, level: 'wild' },
      }).success,
    ).toBe(false);
    expect(
      goalContractSchema.safeParse({
        ...contract,
        workstreams: [{ ...contract.workstreams![0]!, worker: '*' }],
      }).success,
    ).toBe(false);
    expect(
      goalContractSchema.safeParse({
        ...contract,
        invariants: [{ ...contract.invariants[0]!, check: { kind: 'verifier', ask: 'q' } }],
      }).success,
    ).toBe(false);
  });

  it('the published JSON Schema is what the zod schema emits', () => {
    const file = join(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      'schemas',
      'goal-contract.schema.json',
    );
    const published = JSON.parse(readFileSync(file, 'utf8'));
    const { $schema: _s, title, description, $comment: _c, ...rest } = published;
    expect(title).toBe('GoalContract');
    expect(description).toContain('goal/v1');
    const { $schema: _e, ...emitted } = goalContractSchema.toJSONSchema({ unrepresentable: 'any' });
    expect(published.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(rest).toEqual(JSON.parse(JSON.stringify(emitted)));
    expect(rest.properties.workstreams).toBeDefined();
    expect(rest.properties.autonomy.properties.level.enum).toEqual([
      'conservative',
      'standard',
      'full',
    ]);
  });
});
