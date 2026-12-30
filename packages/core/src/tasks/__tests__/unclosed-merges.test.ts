/** The notice about merged PRs whose tasks are still open (T16543). */

import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Task } from '@cleocode/contracts';
import { MERGE_SWEEP_STATE_FILE } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { computeBriefing } from '../../sessions/briefing.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { unclosedMerges } from '../unclosed-merges.js';

const NOW = Date.now();
const MINUTE = 60_000;

let env: TestDbEnv;

const task = (id: string, status: Task['status']) =>
  env.accessor.upsertSingleTask({
    id,
    title: `Work ${id}`,
    description: 'Fixture',
    status,
    priority: 'medium',
    createdAt: '2026-12-01T00:00:00.000Z',
    ...(status === 'done' && { completedAt: '2026-12-02T00:00:00.000Z' }),
  } as Task);

const waiting = (prs: Record<string, { minutes: number; tasks: string[] }>) =>
  writeFileSync(
    join(env.cleoDir, MERGE_SWEEP_STATE_FILE),
    JSON.stringify({
      waiting: Object.fromEntries(
        Object.entries(prs).map(([number, { minutes, tasks }]) => [
          number,
          {
            firstAt: new Date(NOW - minutes * MINUTE).toISOString(),
            lines: tasks.map((taskId) => ({ taskId, acs: ['AC1'] })),
          },
        ]),
      ),
    }),
  );

beforeEach(async () => {
  env = await createTestDb();
  for (const id of ['T1', 'T2', 'T3', 'T4']) await task(id, 'pending');
  await task('T9', 'done');
});

afterEach(async () => {
  await env.cleanup();
});

describe('unclosedMerges (T16543)', () => {
  it('names a merged PR with open tasks from 15 minutes on, and the one command', async () => {
    waiting({ 30: { minutes: 14, tasks: ['T1'] } });
    expect(await unclosedMerges(env.tempDir, NOW)).toBeNull();
    waiting({ 30: { minutes: 15, tasks: ['T1', 'T9'] } });
    expect((await unclosedMerges(env.tempDir, NOW))?.full).toBe(
      'W_MERGES_UNCLOSED: not closed 15 min after the merge: #30 (T1). Run cleo done --from-merge 30',
    );
  });

  it('leaves out a PR whose tasks were closed another way', async () => {
    waiting({ 30: { minutes: 60, tasks: ['T9'] } });
    expect(await unclosedMerges(env.tempDir, NOW)).toBeNull();
  });

  it('names the newest first and counts the rest', async () => {
    waiting({
      8: { minutes: 95, tasks: ['T3'] },
      9: { minutes: 90, tasks: ['T1'] },
      10: { minutes: 80, tasks: ['T2'] },
      11: { minutes: 70, tasks: ['T1', 'T2', 'T3', 'T4'] },
    });
    const merges = await unclosedMerges(env.tempDir, NOW);
    expect(merges?.full).toContain(
      ': #11 (T1, T2, T3 and 1 more), #10 (T2), #9 (T1), 1 more. Run cleo done --from-merge 11',
    );
    expect(merges?.brief).toContain(': #11 (T1, T2, T3 and 1 more), 3 more. Run');
  });

  it('puts an old PR with an open task before newer ones no sweep judged', async () => {
    const unjudged = { minutes: 60, tasks: [] };
    waiting({ 9: { minutes: 90, tasks: ['T1'] }, 20: unjudged, 21: unjudged, 22: unjudged });
    const line = ': #9 (T1), 3 not judged yet. Run cleo done --from-merge 9';
    const merges = await unclosedMerges(env.tempDir, NOW);
    expect(merges?.full).toContain(line);
    expect(merges?.brief).toContain(line);

    // With no open task known, the newest unjudged PR is the one to look at.
    waiting({ 9: { minutes: 90, tasks: ['T9'] }, 20: unjudged, 21: unjudged, 22: unjudged });
    expect((await unclosedMerges(env.tempDir, NOW))?.brief).toContain(
      ': #22 (not judged yet), 2 more not judged yet. Run cleo done --from-merge 22',
    );
  });

  it('is silent without a sweep, with a damaged file and with the old number list', async () => {
    const file = join(env.cleoDir, MERGE_SWEEP_STATE_FILE);
    rmSync(file, { force: true });
    expect(await unclosedMerges(env.tempDir, NOW)).toBeNull();
    for (const text of ['{"waiting":', 'null', '{"waiting":[30,31]}']) {
      writeFileSync(file, text);
      expect(await unclosedMerges(env.tempDir, NOW)).toBeNull();
    }
  });

  it('cleo briefing carries the line', async () => {
    waiting({ 30: { minutes: 20, tasks: ['T1'] } });
    const { warnings } = await computeBriefing(env.tempDir, { scope: 'global' });
    expect(warnings?.join('\n')).toContain('#30 (T1). Run cleo done --from-merge 30');
  });
});
