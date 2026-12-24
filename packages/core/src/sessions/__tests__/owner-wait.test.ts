import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { closeAllDatabases } from '../../store/sqlite.js';
import { readOwnerWait, recordOwnerWait } from '../owner-wait.js';

let root: string;
const id = 'ses_20261224113911_0f3612';
const env = { CLEO_SESSION_ID: id };
const start = { provider: 'claude-code', phase: 'pending', callId: 'toolu_a' } as const;

async function seed(overrides: Partial<Session> = {}) {
  const accessor = await getTaskAccessor(root);
  await accessor.upsertSingleSession({
    id,
    name: 'fixture',
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: '2026-12-24T00:00:00.000Z',
    ...overrides,
  });
}

async function identity(projectId: string) {
  await writeFile(
    join(root, '.cleo', 'project.json'),
    formatProjectManifest({ schemaVersion: 1, id: projectId, name: 'Owner wait fixture' }),
  );
}

beforeEach(async () => {
  for (const key of ['CLEO_ROOT', 'CLEO_DIR', 'CLEO_SESSION_ID', 'CLEO_AGENT_ID'])
    vi.stubEnv(key, undefined);
  vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
  root = await mkdtemp(join(tmpdir(), 'cleo-owner-wait-'));
  execFileSync('git', ['init', '-q', root]);
  await mkdir(join(root, '.cleo'));
  await identity('owner-wait-test-a');
  await seed();
});

afterEach(async () => {
  await closeAllDatabases();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('T15699 owner wait lifecycle', () => {
  it('survives a cold reopen and repeated callbacks without inferring an owner decision', async () => {
    expect(await readOwnerWait(root, id)).toEqual({ state: 'unknown' });
    expect(await recordOwnerWait(root, env, start)).toBe(true);
    const first = await readOwnerWait(root, id);
    expect(first).toMatchObject({
      state: 'pending',
      provider: start.provider,
      sessionId: id,
      count: 1,
      since: expect.any(String),
    });
    await closeAllDatabases();
    expect(await recordOwnerWait(root, env, start)).toBe(false);
    expect(await readOwnerWait(root, id)).toEqual(first);
    expect(await recordOwnerWait(root, env, { ...start, phase: 'returned' })).toBe(true);
    expect(await recordOwnerWait(root, env, start)).toBe(false);
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'returned' });
  });

  it('keeps overlapping calls and providers separate and ignores reordered starts', async () => {
    const second = { ...start, provider: 'other' };
    await recordOwnerWait(root, env, start);
    await recordOwnerWait(root, env, second);
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'pending', count: 2 });
    await recordOwnerWait(root, env, { ...start, phase: 'interrupted' });
    expect(await readOwnerWait(root, id)).toMatchObject({
      state: 'pending',
      count: 1,
      provider: 'other',
    });
    await recordOwnerWait(root, env, { ...second, phase: 'failed' });
    await recordOwnerWait(root, env, { ...start, callId: 'late', phase: 'interrupted' });
    expect(await recordOwnerWait(root, env, { ...start, callId: 'late' })).toBe(false);
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'interrupted' });
  });

  it('distinguishes a missing observer from a stopped or resumed session', async () => {
    vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
    expect(await recordOwnerWait(root, env, start)).toBe(false);
    vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
    await recordOwnerWait(root, env, start);
    expect(await readOwnerWait(root, null)).toEqual({ state: 'unknown' });
    expect(await readOwnerWait(root, 'other')).toEqual({ state: 'unknown' });
    await identity('owner-wait-test-b');
    expect(await readOwnerWait(root, id)).toEqual({ state: 'unknown' });
    await identity('owner-wait-test-a');
    await seed({ status: 'ended', endedAt: '2026-12-24T01:00:00.000Z' });
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'interrupted' });
    await seed({ resumeCount: 1 });
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'interrupted' });
  });
});
