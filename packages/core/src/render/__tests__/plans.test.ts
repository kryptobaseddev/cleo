/** What a person sees of `cleo plan` and `cleo next --all` (T16617). */

import type { PlanLine } from '@cleocode/contracts';
import { describe, expect, it } from 'vitest';
import { renderPlan, renderPlans } from '../orchestration/index.js';

const LINE: PlanLine = {
  ref: 'read-lab-reports',
  title: 'Read lab reports',
  taskId: 'T1',
  state: 'active',
  progress: { proven: 1, total: 3 },
  people: ['anna (claude)', 'bert (codex)'],
  next: { text: 'Name the values', source: 'criterion', ref: 'AC2' },
  waitsFor: null,
  goal: null,
  change: null,
  open: 'cleo plan read-lab-reports',
};

describe('cleo plan for people', () => {
  it('shows the plans, who works on them and the next step', () => {
    const text = renderPlans({ total: 1, plans: [LINE] }, false);
    for (const part of [
      'Read lab reports',
      '[active] 1/3',
      'anna (claude), bert (codex)',
      'Name the values',
    ])
      expect(text).toContain(part);
    expect(text).not.toContain('Planning View');
    expect(renderPlans({ total: 0, plans: [] }, false)).toContain('No open plan');
  });

  it('shows one plan with its steps, a save and an act', () => {
    const plan = {
      ...LINE,
      version: 'v1',
      updatedAt: '2026-12-30T00:00:00Z',
      steps: [
        { ref: 'AC1', text: 'Read', done: true, holder: null },
        {
          ref: 'AC2',
          text: 'Name',
          done: false,
          holder: null,
          reported: { agent: 'anna', at: '' },
        },
      ],
      log: [],
      read: 'cleo docs fetch read-lab-reports --content',
    };
    const one = renderPlans({ total: 1, plans: [LINE], plan }, false);
    expect(one).toContain('[x] AC1 Read');
    expect(one).toContain('reported done by anna, not proven');
    expect(
      renderPlans({ event: 'joined', plan, mail: 'told bert', next: 'cleo focus T1' }, false),
    ).toContain('told bert');
    const saved = { plan: LINE.ref, created: true, changed: true, taskId: 'T1', reopen: LINE.open };
    expect(renderPlans(saved, false)).toContain('Open it with: cleo plan read-lab-reports');
  });

  it('keeps the priority view for cleo next --all', () => {
    expect(renderPlan({ ready: [] }, false)).toContain('Planning View');
  });
});
