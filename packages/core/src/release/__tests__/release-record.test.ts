/**
 * The operational release record (T16551), from the first field to the rollback,
 * in a project that publishes no package.
 *
 * @task T16551
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReleaseRecordInput } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { liveReleaseViews } from '../../sessions/resume-lead-view.js';
import { closeDb, getDb, getNativeDb } from '../../store/sqlite.js';
import { rollbackRelease, showRelease } from '../release-manifest.js';
import { readLiveRelease, recordRelease } from '../release-record.js';

let root: string;
const COMMIT = 'ab12'.repeat(10);
const rollback = { command: 'publish --file build/1.3.rbxl', target: '1.3.0' };

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  root = await mkdtemp(join(tmpdir(), 'cleo-release-record-'));
  await mkdir(join(root, '.cleo'), { recursive: true });
  await getDb(root);
});

afterEach(async () => {
  closeDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** The live release as the lead views read it. */
function live() {
  const db = getNativeDb(root);
  if (!db) throw new Error('no open store');
  return readLiveRelease(db);
}

describe('cleo release record (T16551)', () => {
  it('carries a project without a package from the first field to the rollback', async () => {
    await recordRelease(root, '1.3.0', { rollback: { none: 'first release' } }, true);
    const draft: ReleaseRecordInput = {
      liveVersion: '212',
      targets: ['place-1', 'place-2'],
      commit: COMMIT,
      buildFile: 'build/1.4.rbxl',
      approval: { by: 'owner', how: 'ask tool' },
      followUps: ['T100', 'T200', 'watch the save errors'],
      extra: { players: 40, beta: false },
    };
    expect(await recordRelease(root, '1.4.0', draft)).toMatchObject({
      version: 'v1.4.0',
      status: 'planned',
      commit: COMMIT,
    });
    // Not live yet, so the one before it still is.
    expect(live()?.version).toBe('v1.3.0');

    const published = await recordRelease(
      root,
      'v1.4.0',
      {
        publishedAt: '2026-12-29T10:00:00Z',
        smoke: 'join and save pass',
        restart: 'servers restarted',
        rollback,
        dataChecks: ['saves load'],
      },
      true,
    );
    expect(published).toMatchObject({
      status: 'published',
      publishedAt: '2026-12-29T10:00:00.000Z',
    });
    const { commit: _commit, ...fields } = draft;
    expect(await showRelease('1.4.0', root)).toMatchObject({
      status: 'published',
      commitSha: COMMIT,
      publishedAt: '2026-12-29T10:00:00.000Z',
      operations: { ...fields, smoke: 'join and save pass', rollback, dataChecks: ['saves load'] },
    });

    getNativeDb(root)
      ?.prepare("INSERT INTO tasks_tasks (id, title, status) VALUES ('T100', 'Done one', 'done')")
      .run();
    expect(live()).toMatchObject({
      version: 'v1.4.0',
      liveVersion: '212',
      commit: COMMIT,
      rollback,
      openFollowUps: { count: 2, items: ['T200', 'watch the save errors'] },
      read: 'cleo release show v1.4.0',
    });

    expect(await rollbackRelease('1.4.0', 'saves fail', root)).toMatchObject({
      status: 'rolled_back',
      rollback,
    });
    expect(live()?.version).toBe('v1.3.0');
    await expect(recordRelease(root, '1.4.0', {}, true)).rejects.toThrow(/was rolled back/);
  });

  it('refuses a live release without a rollback or the reason for none', async () => {
    await expect(recordRelease(root, '2.0.0', { smoke: 'ok' }, true)).rejects.toThrow(
      /needs its rollback/,
    );
    await expect(showRelease('2.0.0', root)).rejects.toThrow(/not found/);
    await recordRelease(root, '2.0.0', { rollback: { none: 'the store was migrated' } }, true);
    expect(live()?.rollback).toEqual({ none: 'the store was migrated' });
    await expect(recordRelease(root, '2.0.0', { rollback: null })).rejects.toThrow(
      /needs its rollback/,
    );
  });

  it('replaces a given field, clears a null one and keeps the rest', async () => {
    await recordRelease(root, '2.1.0', { smoke: 'open', restart: 'none', followUps: ['one'] });
    const { operations } = await recordRelease(root, '2.1.0', { smoke: 'pass', restart: null });
    expect(operations).toEqual({ smoke: 'pass', followUps: ['one'] });
  });

  it.each([
    ['{"rolback":{}}', /unknown field rolback/],
    ['{"rollback":{"command":"undo"}}', /rollback is incomplete/],
    ['{"approval":"yes"}', /approval needs/],
    ['{"targets":"place-1"}', /targets must be a list/],
    ['{"extra":{"a":{}}}', /extra holds/],
    ['{"commit":"latest"}', /not a commit id/],
    ['{"publishedAt":"soon"}', /not a time/],
    ['{"extra":{"token":"abcd1234"}}', /contains a secret/],
  ])('refuses %s before it writes', async (json, problem) => {
    const input: ReleaseRecordInput = JSON.parse(json);
    await expect(recordRelease(root, '3.0.0', input)).rejects.toThrow(problem);
    await expect(showRelease('3.0.0', root)).rejects.toThrow(/not found/);
  });

  it('says when the pipeline shipped a later version that nobody recorded as live', async () => {
    await recordRelease(root, '1.4.0', { rollback }, true);
    const add = (version: string, status: string, at: string, kind = 'regular') =>
      getNativeDb(root)
        ?.prepare(
          'INSERT INTO tasks_releases (id, version, status, release_kind, reconciled_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(version, version, status, kind, at);
    const later = '2999-01-01T00:00:00.000Z';
    add('v1.2.0', 'reconciled', later);
    add('v1.6.0', 'planned', later);
    add('v1.7.0', 'reconciled', '2020-01-01T00:00:00.000Z');
    add('v1.8.0-beta.1', 'reconciled', later, 'prerelease');
    expect(live()).not.toHaveProperty('notice');
    add('v1.5.0', 'reconciled', later);
    expect(live()).toMatchObject({
      version: 'v1.4.0',
      notice: 'v1.5.0 was published later, not recorded as live',
    });
    await rollbackRelease('1.5.0', 'broken', root);
    expect(live()).not.toHaveProperty('notice');
  });

  it('leaves a long rollback out whole and cuts long texts', async () => {
    const long = 'x'.repeat(900);
    await recordRelease(
      root,
      '4.1.0',
      { rollback: { command: long, target: '4.0.0' }, liveVersion: long, followUps: [long] },
      true,
    );
    const [first] = liveReleaseViews(live() ?? null);
    expect(first).not.toHaveProperty('rollback');
    expect(first?.liveVersion?.length).toBeLessThan(200);
    expect(first?.openFollowUps.items[0]?.length).toBeLessThan(200);
  });

  it('keeps the count and the read in the smallest view', async () => {
    expect(live()).toBeUndefined();
    await recordRelease(root, '4.0.0', { rollback, followUps: ['a', 'b', 'c', 'd'] }, true);
    const release = live();
    if (!release) throw new Error('no live release');
    const smallest = liveReleaseViews(release).at(-1);
    expect(smallest).toMatchObject({
      openFollowUps: { count: 4, items: [] },
      read: 'cleo release show v4.0.0',
    });
    expect(smallest).not.toHaveProperty('rollback');
  });
});
