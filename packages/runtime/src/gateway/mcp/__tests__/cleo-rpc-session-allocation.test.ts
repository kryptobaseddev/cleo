import type { Session } from '@cleocode/contracts/session.js';
import { describe, expect, it } from 'vitest';
import { allocateCleoRpcSession } from '../cleo-rpc-session-allocation.js';

const caller = {
  org_id: 'org-a',
  project_id: 'proj-a',
  agent_label: 'worker',
  scopes: ['cleo:write'],
  owner_certified: false,
};
const auth = { senderKeyId: 'key-a', senderAddress: 'worker@host-a' };
const name = 'cleo-rpc org-a/proj-a/worker';

function session(id: string, status: 'active' | 'ended', notes: string[] = []): Session {
  return {
    id,
    name,
    status,
    scope: { type: 'global' },
    startedAt: '2026-01-01T00:00:00.000Z',
    agent: 'worker',
    notes,
  };
}

function storeWith(rows: Session[]) {
  const sessions = new Map(rows.map((row) => [row.id, row]));
  const updates: { id: string; status: string; ownerAuthToken: null }[] = [];
  return {
    sessions,
    updates,
    async getSession(id: string) {
      return sessions.get(id) ?? null;
    },
    async createSession(row: Session) {
      sessions.set(row.id, row);
    },
    async updateSession(id: string, update: { status: 'active'; ownerAuthToken: null }) {
      updates.push({ id, status: update.status, ownerAuthToken: update.ownerAuthToken });
      const current = sessions.get(id);
      if (current) sessions.set(id, { ...current, status: 'active', endedAt: undefined });
    },
  };
}

describe('allocateCleoRpcSession', () => {
  it('creates and reuses a deterministic verified remote session', async () => {
    const store = storeWith([]);
    const first = await allocateCleoRpcSession(caller, auth, store);
    expect(first).toMatch(/^ses_cleo_rpc_[0-9a-f]{24}$/);
    expect(await allocateCleoRpcSession(caller, auth, store)).toBe(first);
    expect(store.sessions.size).toBe(1);
  });

  it('revives only listener-stopped sessions and clears owner authority', async () => {
    const base = await allocateCleoRpcSession(caller, auth, storeWith([]));
    const store = storeWith([session(base, 'ended', ['cleo cloud listen stopped'])]);
    expect(await allocateCleoRpcSession(caller, auth, store)).toBe(base);
    expect(store.updates).toEqual([{ id: base, status: 'active', ownerAuthToken: null }]);
  });

  it('allocates a fresh incarnation for an operator-ended session', async () => {
    const base = await allocateCleoRpcSession(caller, auth, storeWith([]));
    const store = storeWith([session(base, 'ended', ['operator stopped'])]);
    const fresh = await allocateCleoRpcSession(caller, auth, store);
    expect(fresh).toBe(`${base}_r1`);
    expect(store.sessions.get(base)?.status).toBe('ended');
    expect(await allocateCleoRpcSession(caller, auth, store)).toBe(fresh);
    store.sessions.set(fresh, session(fresh, 'ended', ['operator stopped']));
    expect(await allocateCleoRpcSession(caller, auth, store)).toBe(`${base}_r2`);
  });

  it('refuses a missing verified address and a colliding stored identity', async () => {
    const store = storeWith([]);
    await expect(allocateCleoRpcSession(caller, { senderKeyId: 'key-a' }, store)).rejects.toThrow(
      /verified sender address/,
    );
    expect(store.sessions.size).toBe(0);
    const base = await allocateCleoRpcSession(caller, auth, storeWith([]));
    const collision = storeWith([{ ...session(base, 'active'), agent: 'someone-else' }]);
    await expect(allocateCleoRpcSession(caller, auth, collision)).rejects.toThrow(/collision/);
  });
});
