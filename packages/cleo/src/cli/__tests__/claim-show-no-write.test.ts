/**
 * cleo claim show never writes, end to end through the CLI dispatch pipeline
 * (T14863 review, AC1). The core test calls taskClaimShow directly and so
 * missed the read-side heartbeat (T14546), which ran before the read: a holder
 * showing its own stale lease extended it, and showing an expired one revived
 * it and reported live:true. These tests run the real CLI dispatcher (session
 * resolver + heartbeat middleware) against a real project store, as the holder,
 * and hash every table before and after.
 *
 * @task T14863
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Session, Task } from '@cleocode/contracts';
import { resolveTerminalKeys } from '@cleocode/core/sessions/terminal-identity';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { bindTerminalToSession } from '@cleocode/core/store/session-store';
import { closeAllDatabases, getDbPath } from '@cleocode/core/store/sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchRaw, resetCliDispatcher } from '../../dispatch/adapters/cli.js';

const HOLDER = 'ses_20261213000001_aaaaaa';
const MINUTE = 60_000;
let root: string;

const session = (id: string): Session => ({
  id,
  name: 'session-' + id,
  status: 'active',
  scope: { type: 'global' },
  taskWork: { taskId: null, setAt: null },
  startedAt: new Date().toISOString(),
  agentHandle: 'agent-' + id.slice(-6),
});

const task = (id: string): Task => ({
  id,
  title: id,
  description: 'Claim show fixture',
  status: 'pending',
  priority: 'medium',
  type: 'task',
  createdAt: new Date().toISOString(),
});

/** A sha256 per table of every row, so any write anywhere shows up. */
async function tableHashes(): Promise<Record<string, string>> {
  await awaitBackgroundOps();
  const db = new DatabaseSync(getDbPath(root), { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as { name: string }[];
    const out: Record<string, string> = {};
    for (const { name } of tables) {
      const rows = db.prepare('SELECT * FROM "' + name + '"').all();
      out[name] = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    }
    return out;
  } finally {
    db.close();
  }
}

/** Set the holder's lease to expire at a given time, without a version bump. */
async function leaseEndsAt(ms: number): Promise<void> {
  await (await getTaskAccessor(root)).updateTaskFields(
    'T001',
    { leaseExpiresAt: new Date(ms).toISOString() },
    { keepVersion: true },
  );
  await awaitBackgroundOps();
}

async function leaseExpiry(): Promise<string | undefined> {
  return (await (await getTaskAccessor(root)).loadSingleTask('T001'))?.claim?.leaseExpiresAt;
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-claim-show-')));
  mkdirSync(join(root, '.cleo'));
  mkdirSync(join(root, '.git'));
  vi.stubEnv('CLEO_ROOT', root);
  vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
  vi.stubEnv('CLEO_SESSION_ID', HOLDER);
  const accessor = await getTaskAccessor(root);
  await accessor.upsertSingleTask(task('T001'));
  await accessor.upsertSingleSession(session(HOLDER));
  await accessor.claimTask('T001', { sessionId: HOLDER, agentId: null, mode: 'acquire' });
  resetCliDispatcher();
});

afterEach(async () => {
  await awaitBackgroundOps();
  await closeAllDatabases();
  resetCliDispatcher();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('cleo claim show as the holder (T14863 AC1)', () => {
  it('a stale lease (10 of 30 minutes left) is not extended, and nothing is written', async () => {
    const expiresAt = Date.now() + 10 * MINUTE;
    await leaseEndsAt(expiresAt);
    const before = await tableHashes();
    const res = await dispatchRaw('query', 'tasks', 'claim.show', { taskId: 'T001' });
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({ claimed: true, live: true, heldByCaller: true });
    expect(await tableHashes()).toEqual(before);
    expect(await leaseExpiry()).toBe(new Date(expiresAt).toISOString());
  });

  it('an expired lease stays expired and reports live:false, and nothing is written', async () => {
    const expiredAt = Date.now() - MINUTE;
    await leaseEndsAt(expiredAt);
    const before = await tableHashes();
    const res = await dispatchRaw('query', 'tasks', 'claim.show', { taskId: 'T001' });
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({
      claimed: true,
      live: false,
      expired: true,
      secondsRemaining: 0,
      heldByCaller: true,
    });
    expect(await tableHashes()).toEqual(before);
    expect(await leaseExpiry()).toBe(new Date(expiredAt).toISOString());
  });

  it('a caller bound by terminal plus provider key (no CLEO_SESSION_ID) writes no adoption row', async () => {
    // A human's tab holds the session; Claude Code in that tab would adopt it with a provider
    // row on its first resolution. claim show / claim status must not be what writes it.
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    vi.stubEnv('TERM_SESSION_ID', 'tab-claim-show-1');
    await bindTerminalToSession(
      HOLDER,
      root,
      resolveTerminalKeys({ env: { TERM_SESSION_ID: 'tab-claim-show-1' } }),
    );
    await awaitBackgroundOps();
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'claude-claim-show-1');
    await leaseEndsAt(Date.now() + 10 * MINUTE);
    const before = await tableHashes();
    const res = await dispatchRaw('query', 'tasks', 'claim.show', { taskId: 'T001' });
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({ claimed: true, live: true, heldByCaller: true });
    expect(await tableHashes()).toEqual(before);
  });

  it('control: another read by the holder still renews a stale lease (T14546 keeps working)', async () => {
    const expiresAt = Date.now() + 10 * MINUTE;
    await leaseEndsAt(expiresAt);
    await dispatchRaw('query', 'tasks', 'show', { taskId: 'T001' });
    await awaitBackgroundOps();
    expect(Date.parse((await leaseExpiry()) ?? '')).toBeGreaterThan(expiresAt);
  });
});
