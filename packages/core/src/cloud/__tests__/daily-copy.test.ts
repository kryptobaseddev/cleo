/**
 * The full copy that nobody has to ask for (T16874): at most once a day, never beside other heavy
 * work, tried again after a failure, and never forced. Nothing here reaches a network.
 *
 * @task T16874
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudPushResult, CloudVaultScope } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTOMATIC_COPIES_LOCKED,
  COPY_INTERVAL_MS,
  COPY_RETRY_MS,
  cloudCopyWarning,
  type DailyCopyOptions,
  makeDueCopies,
  readCopyState,
  recordCloudCopy,
  W_CLOUD_COPY_FAILED,
  W_CLOUD_COPY_NONE,
} from '../daily-copy.js';

const api = 'https://api.nexus.test';
const start = new Date('2027-01-02T08:00:00.000Z');
const after = (ms: number) => new Date(start.getTime() + ms);
let dir: string;
let home: string;
let project: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-daily-copy-'));
  home = join(dir, 'home');
  project = join(dir, 'project');
  mkdirSync(home);
  mkdirSync(project);
  vi.stubEnv('CLEO_NEXUS_API_URL', api);
  vi.stubEnv('CLEO_HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const pushed = (createdAt: string, status: CloudPushResult['status'] = 'pushed') =>
  ({ apiUrl: api, status, snapshot: { createdAt } }) as CloudPushResult;
/** A machine at rest whose copies work. */
function seams(over: DailyCopyOptions = {}) {
  const push = vi.fn(async (_root: string, _scope: CloudVaultScope) => pushed(start.toISOString()));
  const opts = {
    allowed: true,
    cleoHome: home,
    now: start,
    busy: async () => false,
    push,
    ...over,
  };
  return { push, opts };
}
const state = (scope: CloudVaultScope = 'project') =>
  readCopyState({ scope, root: scope === 'global' ? home : project }, home);

describe('makeDueCopies (T16874)', () => {
  it('makes none by itself while the lock for T16873 is in place', async () => {
    expect(AUTOMATIC_COPIES_LOCKED).toBe(true);
    const { push, opts } = seams();
    const { allowed: _allowed, ...locked } = opts;
    expect(await makeDueCopies(project, ['project', 'global'], locked)).toEqual({
      project: 'locked',
      global: 'locked',
    });
    expect(push).not.toHaveBeenCalled();
  });

  it('makes one a day for each store, and asks for nothing but a plain push', async () => {
    const { push, opts } = seams();
    expect(await makeDueCopies(project, ['project', 'global'], opts)).toEqual({
      project: 'copied',
      global: 'copied',
    });
    expect(push.mock.calls).toEqual([
      [project, 'project'],
      [project, 'global'],
    ]);
    const later = (ms: number) => makeDueCopies(project, ['project'], { ...opts, now: after(ms) });
    expect(await later(COPY_INTERVAL_MS - 1)).toEqual({ project: 'not-due' });
    expect(await later(COPY_INTERVAL_MS)).toEqual({ project: 'copied' });
    expect(push).toHaveBeenCalledTimes(3);
  });

  it('looks once a day when nothing changed, and keeps the date of the copy', async () => {
    const old = '2026-12-20T10:00:00.000Z';
    const { push, opts } = seams();
    push.mockResolvedValue(pushed(old, 'up-to-date'));
    expect(await makeDueCopies(project, ['project'], opts)).toEqual({ project: 'unchanged' });
    expect(state()).toEqual({ copyAt: old, checkedAt: start.toISOString() });
    expect(await makeDueCopies(project, ['project'], opts)).toEqual({ project: 'not-due' });
  });

  it('counts a copy that somebody made by hand', async () => {
    const { push, opts } = seams();
    recordCloudCopy({ scope: 'project', root: project }, pushed(start.toISOString()), start, home);
    expect(await makeDueCopies(project, ['project'], opts)).toEqual({ project: 'not-due' });
    expect(push).not.toHaveBeenCalled();
  });

  it('waits while another heavy job runs, and looks again before each store', async () => {
    const { push, opts } = seams();
    const answers = [false, true];
    const busy = async () => answers.shift() ?? true;
    expect(await makeDueCopies(project, ['project', 'global'], { ...opts, busy })).toEqual({
      project: 'copied',
      global: 'busy',
    });
    expect(push).toHaveBeenCalledTimes(1);
    expect(state('global')).toEqual({});
    expect(await makeDueCopies(project, ['global'], opts)).toEqual({ global: 'copied' });
  });

  it('sees a real job in the ledger of cleo run', async () => {
    const ledger = await import('../../resources/admission-ledger.js');
    const entry = {
      id: '1',
      pid: process.pid,
      host: hostname(),
      heartbeatAtMs: Date.now(),
      toolGroups: [],
    } as unknown as ReturnType<typeof ledger.readLedger>[number];
    const read = vi.spyOn(ledger, 'readLedger').mockReturnValue([entry]);
    const { push, opts } = seams();
    const { busy: _busy, ...real } = opts;
    try {
      expect(await makeDueCopies(project, ['project'], real)).toEqual({ project: 'busy' });
      read.mockReturnValue([]);
      expect(await makeDueCopies(project, ['project'], real)).toEqual({ project: 'copied' });
    } finally {
      read.mockRestore();
    }
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('names a failure, tries again after an hour, and forgets it when a copy works', async () => {
    const { push, opts } = seams();
    await makeDueCopies(project, ['project'], opts);
    const next = (ms: number) =>
      makeDueCopies(project, ['project'], { ...opts, now: after(COPY_INTERVAL_MS + ms) });
    push.mockRejectedValueOnce(
      Object.assign(new Error('another device pushed\nmore'), { code: 'E_NEXUS_VAULT_BEHIND' }),
    );
    expect(await next(0)).toEqual({ project: 'failed' });
    expect(state()).toMatchObject({
      copyAt: start.toISOString(),
      lastError: { code: 'E_NEXUS_VAULT_BEHIND', message: 'another device pushed' },
    });
    expect(cloudCopyWarning('project', state(), false)).toMatchObject({
      code: W_CLOUD_COPY_FAILED,
      message: expect.stringContaining('E_NEXUS_VAULT_BEHIND'),
    });
    expect(await next(COPY_RETRY_MS - 1)).toEqual({ project: 'not-due' });
    expect(await next(COPY_RETRY_MS)).toEqual({ project: 'copied' });
    expect(state().lastError).toBeUndefined();
    expect(cloudCopyWarning('project', state(), false)).toBeNull();
  });

  it('warns when none is known, unless the lock forbids the advice', () => {
    expect(cloudCopyWarning('global', {}, false)).toMatchObject({
      code: W_CLOUD_COPY_NONE,
      message: expect.stringContaining('cleo cloud push --scope global'),
    });
    expect(cloudCopyWarning('global', {})).toBeNull();
  });

  it('takes a check in the future for none: the clock was off', async () => {
    const { opts } = seams();
    recordCloudCopy(
      { scope: 'project', root: project },
      pushed(start.toISOString()),
      after(COPY_INTERVAL_MS * 30),
      home,
    );
    expect(await makeDueCopies(project, ['project'], opts)).toEqual({ project: 'copied' });
  });
});
