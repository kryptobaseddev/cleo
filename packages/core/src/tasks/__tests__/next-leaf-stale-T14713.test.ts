/**
 * T14713 — `cleo next` ranks ready leaf tasks, never stale epics.
 *
 * Audit 2026-12-06: on the cleocode store `cleo next` picked T12023, a
 * four-month-old epic, over a ready leaf task. The fixture seeds a scratch
 * project store with pending epics and sagas (old and new) beside leaf tasks
 * and subtasks, one of them stale.
 *
 * @task T14713
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { resetDbState } from '../../store/sqlite.js';
import { coreTaskNext } from '../task-next.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const daysAgo = (days: number): string => new Date(NOW - days * DAY).toISOString();

const roots: string[] = [];

/** Seed a scratch project store with pending containers and leaf work. */
async function seededStore(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'cleo-t14713-'));
  roots.push(root);
  mkdirSync(join(root, '.cleo'), { recursive: true });
  writeFileSync(
    join(root, '.cleo', 'project-info.json'),
    JSON.stringify({ projectId: 'proj-t14713', projectHash: 'hash-t14713' }),
  );
  const acc = await getTaskAccessor(root);
  const tasks: Array<Partial<Task> & Pick<Task, 'id' | 'title'>> = [
    // The audit's shape: an old, critical, pending epic and saga outrank every
    // leaf on priority alone, so only the type filter keeps them out.
    { id: 'T100', title: 'Old epic', type: 'epic', priority: 'critical', createdAt: daysAgo(120) },
    { id: 'T101', title: 'New epic', type: 'epic', priority: 'critical', createdAt: daysAgo(1) },
    { id: 'T102', title: 'Old saga', type: 'saga', priority: 'critical', createdAt: daysAgo(200) },
    {
      id: 'T110',
      title: 'Stale leaf',
      type: 'task',
      parentId: 'T100',
      priority: 'high',
      createdAt: daysAgo(130),
    },
    {
      id: 'T111',
      title: 'Recent leaf',
      type: 'task',
      parentId: 'T101',
      priority: 'high',
      createdAt: daysAgo(5),
    },
    {
      id: 'T112',
      title: 'Recent subtask',
      type: 'subtask',
      parentId: 'T111',
      priority: 'high',
      createdAt: daysAgo(3),
    },
    { id: 'T113', title: 'Medium leaf', type: 'task', priority: 'medium', createdAt: daysAgo(2) },
  ];
  for (const task of tasks)
    await acc.upsertSingleTask({
      description: 'T14713 fixture',
      status: 'pending',
      ...task,
    } as Task);
  return root;
}

beforeEach(() => {
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  resetDbState();
});

afterEach(() => {
  resetDbState();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('T14713 — cleo next on a seeded store', () => {
  it('suggests a ready leaf task, never an epic or saga (AC1)', async () => {
    const root = await seededStore();
    const next = await coreTaskNext(root, { brain: false });
    expect(next.suggestions[0]?.id).toBe('T111');

    const all = await coreTaskNext(root, { count: 20, brain: false });
    const ids = all.suggestions.map((s) => s.id);
    for (const container of ['T100', 'T101', 'T102']) expect(ids).not.toContain(container);
    expect(all.totalCandidates).toBe(4);
  });

  it('ranks a task over 90 days old below recent ready work in its band (AC2)', async () => {
    const root = await seededStore();
    const next = await coreTaskNext(root, { count: 20, explain: true, brain: false });
    // High band: recent work first, the 130-day-old leaf last; band still
    // decides first, so the stale high task stays above the medium one.
    expect(next.suggestions.map((s) => s.id)).toEqual(['T111', 'T112', 'T110', 'T113']);
    expect(next.suggestions.find((s) => s.id === 'T110')?.reasons).toContain(
      'tier 3 stale: stale: 130 days old (over 90) (-100)',
    );
  });

  it('never marks an old task with open dependents stale: it outranks newer work that unblocks nothing', async () => {
    const root = await seededStore();
    const acc = await getTaskAccessor(root);
    // A recent task waiting on the 130-day-old T110 gives T110 leverage 1.
    await acc.upsertSingleTask({
      id: 'T120',
      title: 'Waits on the old leaf',
      description: 'T14713 fixture',
      type: 'task',
      status: 'pending',
      priority: 'high',
      depends: ['T110'],
      createdAt: daysAgo(1),
    } as Task);
    const next = await coreTaskNext(root, { count: 20, explain: true, brain: false });
    // T110: deps 10 + leverage 5 + age 10 = 25, above T111 and T112 (deps 10).
    expect(next.suggestions.map((s) => s.id)).toEqual(['T110', 'T111', 'T112', 'T113']);
    const reasons = next.suggestions.find((s) => s.id === 'T110')?.reasons ?? [];
    expect(reasons.some((r) => r.includes('stale'))).toBe(false);
    expect(reasons).toContain('tier 3 leverage: unblocks 1 open task(s) (capped at +20) (+5)');
  });
});
