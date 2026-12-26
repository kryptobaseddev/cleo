/**
 * Structured session-end continuation (T14959): `cleo session end` records
 * changed work, next actions, blockers, branches, worktrees, PR heads and
 * decision/doc refs; `cleo resume` and `cleo briefing` surface it; the
 * free-text note stays optional.
 *
 * @task T14959
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderBriefing } from '../../render/session/briefing.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import {
  CONTINUATION_MAX_ITEMS,
  computeHandoff,
  getLastHandoff,
  normalizeContinuation,
  persistHandoff,
} from '../handoff.js';
import { computeResumeBoard } from '../resume-board.js';

const AT = '2026-01-01T00:00:00.000Z';
const ENDED = '2026-01-02T00:00:00.000Z';

let root: string;

/** An ended global session with no handoff yet. */
function endedSession(id: string): Session {
  return {
    id,
    name: id,
    status: 'ended',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: AT,
    endedAt: ENDED,
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
  } as Session;
}

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  vi.stubEnv('CLEO_AGENT_ID', undefined);
  root = await mkdtemp(join(tmpdir(), 'cleo-t14959-'));
  await mkdir(join(root, '.cleo', 'backups', 'operational'), { recursive: true });
  await writeFile(
    join(root, '.cleo', 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const { closeAllDatabases } = await import('../../store/sqlite.js');
  await closeAllDatabases().catch(() => undefined);
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
});

describe('normalizeContinuation (T14959)', () => {
  it('trims, drops empty and repeated items, and fills every list', () => {
    expect(normalizeContinuation({ nextActions: [' rerun CI ', 'rerun CI', '  '] })).toEqual({
      changedWork: [],
      nextActions: ['rerun CI'],
      blockers: [],
      branches: [],
      worktrees: [],
      prHeads: [],
      refs: [],
    });
  });

  it('is null when nothing was given, so the note-only end stays as it was', () => {
    expect(normalizeContinuation(undefined)).toBeNull();
    expect(normalizeContinuation({ refs: [], blockers: [' '] })).toBeNull();
  });

  it('bounds each list', () => {
    const many = Array.from({ length: CONTINUATION_MAX_ITEMS + 10 }, (_, i) => `ref ${i}`);
    expect(normalizeContinuation({ refs: many })?.refs).toHaveLength(CONTINUATION_MAX_ITEMS);
  });
});

describe('session end continuation surfaces in resume and briefing (T14959)', () => {
  it('records the structured continuation without a note, and shows it to the next agent', async () => {
    const accessor = await getTaskAccessor(root);
    await accessor.upsertSingleSession(endedSession('ses_cont'));
    const handoff = await computeHandoff(root, {
      sessionId: 'ses_cont',
      continuation: {
        changedWork: ['T123: parser fixed'],
        nextActions: ['rerun CI on #456', 'answer D789'],
        blockers: ['owner answer D789'],
        branches: ['task/T123'],
        worktrees: ['/wt/T123'],
        prHeads: ['#456@abc1234'],
        refs: ['D789', 'doc:parser-spec'],
      },
    });
    // AC3: no free-text note was given; the note stays a recorded null.
    expect(handoff.note).toBeNull();
    await persistHandoff(root, 'ses_cont', handoff);

    // AC2: `cleo resume` continuity carries it.
    const board = await computeResumeBoard(root, { prs: false });
    const note = board.continuity.find((entry) => entry.id === 'ses_cont');
    expect(note?.note).toBeNull();
    expect(note?.continuation).toEqual({
      changedWork: ['T123: parser fixed'],
      nextActions: ['rerun CI on #456', 'answer D789'],
      blockers: ['owner answer D789'],
      branches: ['task/T123'],
      worktrees: ['/wt/T123'],
      prHeads: ['#456@abc1234'],
      refs: ['D789', 'doc:parser-spec'],
    });

    // AC2: the briefing's last-session handoff carries it, and the human view prints it.
    const last = await getLastHandoff(root, { type: 'global' });
    expect(last?.handoff.continuation?.prHeads).toEqual(['#456@abc1234']);
    const text = renderBriefing(
      { lastSession: { endedAt: ENDED, duration: 0, handoff: last?.handoff } },
      false,
    );
    expect(text).toContain('rerun CI on #456; answer D789');
    expect(text).toContain('#456@abc1234');
    expect(text).toContain('D789; doc:parser-spec');
  });

  it('stores a null continuation when the session gave none', async () => {
    const accessor = await getTaskAccessor(root);
    await accessor.upsertSingleSession(endedSession('ses_plain'));
    const handoff = await computeHandoff(root, { sessionId: 'ses_plain', note: 'just a note' });
    expect(handoff).toMatchObject({ note: 'just a note', continuation: null });
    await persistHandoff(root, 'ses_plain', handoff);
    const board = await computeResumeBoard(root, { prs: false });
    const note = board.continuity.find((entry) => entry.id === 'ses_plain');
    expect(note).toMatchObject({ note: 'just a note', continuation: null });
  });
});
