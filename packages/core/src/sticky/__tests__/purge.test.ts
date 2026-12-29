/**
 * Sticky Note Purge Tests
 *
 * Tests for the sticky note purge (permanent deletion) functionality.
 *
 * @task T5363
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeBrainDb } from '../../store/memory-sqlite.js';
import { archiveSticky } from '../archive.js';
import { addSticky } from '../create.js';
import { purgeSticky } from '../purge.js';
import { getSticky } from '../show.js';

let tempDir: string;

describe('purgeSticky', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-purge-test-'));
    await mkdir(join(tempDir, '.cleo'), { recursive: true });
  });

  afterEach(async () => {
    closeBrainDb();
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('should permanently delete an active sticky note', async () => {
    // Create a sticky note
    const sticky = await addSticky({ content: 'Test sticky to purge', tags: ['test'] }, tempDir);

    // Verify it exists
    const beforePurge = await getSticky(sticky.id, tempDir);
    expect(beforePurge).not.toBeNull();
    expect(beforePurge?.id).toBe(sticky.id);

    // Purge it
    const purged = await purgeSticky(sticky.id, tempDir);
    expect(purged).not.toBeNull();
    expect(purged?.id).toBe(sticky.id);
    expect(purged?.content).toBe('Test sticky to purge');

    // Verify it's permanently deleted
    const afterPurge = await getSticky(sticky.id, tempDir);
    expect(afterPurge).toBeNull();
  });

  it('should permanently delete an archived sticky note', async () => {
    // Create and archive a sticky note
    const sticky = await addSticky(
      { content: 'Test archived sticky to purge', tags: ['test'] },
      tempDir,
    );

    await archiveSticky(sticky.id, tempDir);

    // Verify it's archived
    const archived = await getSticky(sticky.id, tempDir);
    expect(archived).not.toBeNull();
    expect(archived?.status).toBe('archived');

    // Purge it
    const purged = await purgeSticky(sticky.id, tempDir);
    expect(purged).not.toBeNull();
    expect(purged?.id).toBe(sticky.id);

    // Verify it's permanently deleted
    const afterPurge = await getSticky(sticky.id, tempDir);
    expect(afterPurge).toBeNull();
  });

  it('never gives the number of a purged note to another one (T16505)', async () => {
    const add = async (content: string) => {
      const { id } = await addSticky({ content }, tempDir);
      return { id, number: Number(id.slice('SN-'.length)) };
    };
    const one = await add('one');
    const two = await add('two');
    expect(two.number).toBe(one.number + 1);
    await purgeSticky(two.id, tempDir);
    expect((await add('three')).number).toBe(two.number + 1);
    // A lower one does not move it.
    await purgeSticky(one.id, tempDir);
    expect((await add('four')).number).toBe(two.number + 2);
  });

  it('should return null for non-existent sticky note', async () => {
    const result = await purgeSticky('SN-NONEXISTENT', tempDir);
    expect(result).toBeNull();
  });
});

describe('archiveSticky keeps the status one-way (T13620)', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-archive-test-'));
    await mkdir(join(tempDir, '.cleo'), { recursive: true });
  });

  afterEach(async () => {
    closeBrainDb();
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('refuses to archive a converted sticky, leaving it converted as every peer keeps it', async () => {
    const sticky = await addSticky({ content: 'converted idea', tags: [] }, tempDir);
    const { getBrainAccessor } = await import('../../store/memory-accessor.js');
    const accessor = await getBrainAccessor(tempDir);
    await accessor.updateStickyNote(sticky.id, {
      status: 'converted',
      convertedToJson: JSON.stringify({ type: 'task', id: 'T9' }),
    });
    await expect(archiveSticky(sticky.id, tempDir)).rejects.toThrow(/converted/);
    const after = await getSticky(sticky.id, tempDir);
    expect(after?.status).toBe('converted');
    expect(after?.convertedTo).toEqual({ type: 'task', id: 'T9' });
    const { stickyArchive } = await import('../engine-ops.js');
    const r = await stickyArchive(tempDir, sticky.id);
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.code).toBe('E_INVALID_STATE');
  });

  it('archives an active sticky, and a second archive is a no-op', async () => {
    const sticky = await addSticky({ content: 'idea', tags: [] }, tempDir);
    expect((await archiveSticky(sticky.id, tempDir))?.status).toBe('archived');
    expect((await archiveSticky(sticky.id, tempDir))?.status).toBe('archived');
  });
});
