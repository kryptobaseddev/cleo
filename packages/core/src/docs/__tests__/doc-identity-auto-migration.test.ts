/**
 * The automatic doc-identity migration (D11279, T14288): it runs at most once
 * per store open, and the root version it gives an identity with none is the
 * same on every device.
 *
 * @task T14288
 */

import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const planScans = vi.hoisted(() => ({ count: 0 }));

vi.mock('../../store/conduit-doc-history.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../store/conduit-doc-history.js')>();
  return {
    ...real,
    // Called once by every migration plan (and once by a step that runs).
    planOldMigrateRekeys: async (...args: Parameters<typeof real.planOldMigrateRekeys>) => {
      planScans.count += 1;
      return real.planOldMigrateRekeys(...args);
    },
  };
});

import { drainWarnings } from '../../output.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import {
  ensureConduitDoc,
  getConduitDocHead,
  listConduitAttachmentVersions,
} from '../../store/conduit-doc-history.js';
import { conduitAttachments } from '../../store/schema/cleo-project/conduit.js';
import { closeDb, getDb, getNativeDb } from '../../store/sqlite.js';
import { docsAttachments } from '../../store/tasks-schema.js';
import { updateDocBySlug } from '../docs-update.js';
import { ensureDocIdentities } from '../legacy-doc-migration.js';
import { resolveDocRef } from '../slug-rename.js';

let env: TestDbEnv | undefined;

afterEach(async () => {
  await env?.cleanup();
  env = undefined;
});

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const BIRTH = '2026-09-01T00:00:00.000Z';

/** A registry row, with its bytes in the blob store when given. */
async function seedRow(root: TestDbEnv, slug: string, hash: string, bytes?: Buffer): Promise<void> {
  if (bytes) {
    const blob = join(root.cleoDir, 'blobs', 'blobs', hash);
    mkdirSync(dirname(blob), { recursive: true });
    writeFileSync(blob, bytes);
  }
  await (await getDb(root.tempDir))
    .insert(docsAttachments)
    .values({
      id: `att-${slug}`,
      sha256: hash,
      attachmentJson: JSON.stringify({ kind: 'blob', mime: 'text/markdown', sha256: hash }),
      slug,
      createdAt: BIRTH,
    })
    .run();
}

describe('automatic doc-identity migration (D11279)', () => {
  it('resolves an existing snapshot without migrating it or changing connections', async () => {
    env = await createTestDb();
    const body = Buffer.from('# Snapshot\n');
    await seedRow(env, 'snap-doc', sha(body), body);
    const snapshot = await getDb(env.tempDir);
    expect(await resolveDocRef(snapshot, 'snap-doc', { quiet: true })).toMatchObject({
      identity: 'legacy',
      sha256: sha(body),
    });
    expect(await snapshot.select().from(conduitAttachments).all()).toEqual([]);
    expect(await resolveDocRef(env.tempDir, 'snap-doc')).toMatchObject({ identity: 'uid' });
  });

  it('runs at most once per store open, however many headless docs resolve', async () => {
    env = await createTestDb();
    const slugs = ['far-a', 'far-b', 'far-c', 'far-d', 'far-e'];
    // Docs whose bytes never reached this device: identity, no head, ever.
    for (const slug of slugs) await seedRow(env, slug, sha(Buffer.from(slug)));

    planScans.count = 0;
    for (let round = 0; round < 3; round += 1) {
      for (const slug of slugs) {
        const ref = await resolveDocRef(env.tempDir, slug, { quiet: true });
        expect(ref?.identity).toBe('uid');
        expect(ref?.headVersionUid).toBeNull();
      }
    }
    // One plan, plus the step that gave the identities; never one per resolve.
    expect(planScans.count).toBeLessThanOrEqual(2);
  });

  it('two devices heal the same headless identity to the same root version', async () => {
    const body = Buffer.from('# Shared\n\nthe text both devices hold.\n');
    const hash = sha(body);
    const device = async () => {
      env = await createTestDb();
      await seedRow(env, 'shared-doc', hash, body);
      // An identity adopted with no version (an older build's rename).
      const { uid } = await ensureConduitDoc(env.tempDir, {
        slug: 'shared-doc',
        authorAgentId: 'tester',
        content: Buffer.alloc(0),
        legacyBirth: BIRTH,
        legacySha256: hash,
      });
      const ref = await resolveDocRef(env.tempDir, 'shared-doc', { quiet: true });
      const versions = await listConduitAttachmentVersions(env.tempDir, uid);
      const head = await getConduitDocHead(env.tempDir, uid);
      const seen = {
        docUid: ref?.docUid,
        sha256: ref?.sha256,
        versions: versions.map((v) => [v.uid, v.createdAt, v.parentVersionUid, v.contentHash]),
        head: [head?.headVersionUid, head?.headHlc],
      };
      await env.cleanup();
      env = undefined;
      return seen;
    };
    const a = await device();
    const b = await device();
    expect(a.sha256).toBe(hash);
    expect(a.versions).toHaveLength(1);
    expect(a.head[0]).toBe(a.versions[0]?.[0]);
    expect(b).toEqual(a);
  });

  it('does not rotate more snapshots when the CLI reopens after a rolled-back step', async () => {
    env = await createTestDb();
    const body = Buffer.from('retrying the same migration');
    await seedRow(env, 'retry-doc', sha(body), body);
    const db = getNativeDb(env.tempDir);
    if (!db) throw Error('expected a native handle');
    db.exec(
      "CREATE TEMP TRIGGER refuse_identity BEFORE INSERT ON conduit_attachments BEGIN SELECT RAISE(ABORT,'injected failure'); END",
    );
    const run = await ensureDocIdentities(env.tempDir);
    expect(run?.report.steps[0]?.backup).toBeTruthy();
    expect(run?.report.status).not.toBe('completed');
    const scans = planScans.count;
    closeDb();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    try {
      expect((await resolveDocRef(env.tempDir, 'retry-doc', { quiet: true }))?.identity).toBe(
        'legacy',
      );
      expect(planScans.count).toBe(scans);
    } finally {
      clock.mockRestore();
    }
  });

  it('serves a doc read-only only when the migration fails, and refuses every write to it', async () => {
    env = await createTestDb();
    const body = Buffer.from('# Held\n\nthe text.\n');
    await seedRow(env, 'held-doc', sha(body), body);
    // The harness cannot take its backup: the migration fails.
    writeFileSync(join(env.cleoDir, 'backups'), 'not a directory');
    drainWarnings();

    const ref = await resolveDocRef(env.tempDir, 'held-doc');
    expect(ref).toMatchObject({ identity: 'legacy', docUid: null, sha256: sha(body) });
    const warning = drainWarnings()?.find((w) => w.code === 'W_DOC_NOT_MIGRATED');
    expect(warning?.message).toContain('pre-step backup failed');

    const write = await updateDocBySlug(env.tempDir, {
      slug: 'held-doc',
      content: '# Held\n\nv2\n',
    });
    expect(write).toMatchObject({ ok: false, error: { code: 'E_DOC_NOT_MIGRATED' } });
    // Nothing was written outside the harness.
    expect(await (await getDb(env.tempDir)).select().from(conduitAttachments).all()).toEqual([]);

    renameSync(join(env.cleoDir, 'backups'), join(env.cleoDir, 'old-blocker'));
    // A new CLI process has no in-memory outcome for this handle.
    closeDb();
    expect((await resolveDocRef(env.tempDir, 'held-doc', { quiet: true }))?.identity).toBe(
      'legacy',
    );
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try {
      expect(await resolveDocRef(env.tempDir, 'held-doc')).toMatchObject({
        identity: 'uid',
        sha256: sha(body),
      });
    } finally {
      clock.mockRestore();
    }
  });
});
