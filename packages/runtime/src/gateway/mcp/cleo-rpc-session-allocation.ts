import type { Session } from '@cleocode/contracts/session.js';
import type { CleoRpcAuth, CleoRpcCaller } from './cleo-rpc.js';
import { cleoRpcSessionId } from './cleo-rpc-listener.js';

/** Store operations needed to allocate a verified remote session. */
export interface CleoRpcSessionAllocationStore {
  /** Read one session by id. */
  getSession(id: string): Promise<Session | null>;
  /** Create a new active remote session. */
  createSession(session: Session): Promise<unknown>;
  /** Reactivate only a listener-owned stopped session and clear owner authority. */
  updateSession(
    id: string,
    updates: { status: 'active'; endedAt: null; ownerAuthToken: null },
  ): Promise<unknown>;
}

/** Allocate a stable remote session without reviving operator-ended history or owner authority. */
export async function allocateCleoRpcSession(
  caller: CleoRpcCaller,
  auth: CleoRpcAuth | undefined,
  store: CleoRpcSessionAllocationStore,
): Promise<string> {
  if (!auth?.senderAddress) throw new Error('cleo-rpc session requires a verified sender address');
  const base = cleoRpcSessionId(caller, auth);
  const name = 'cleo-rpc ' + caller.org_id + '/' + caller.project_id + '/' + caller.agent_label;
  let id = base;
  for (let attempt = 0; attempt < 100; attempt++) {
    const existing = await store.getSession(id);
    if (!existing) {
      await store.createSession({
        id,
        name,
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: new Date().toISOString(),
        agent: caller.agent_label,
        agentHandle: caller.agent_label,
      });
      return id;
    }
    if (existing.name !== name || existing.agent !== caller.agent_label) {
      throw new Error('cleo-rpc remote session identity collision');
    }
    if (existing.status === 'active') return id;
    if (existing.notes?.includes('cleo cloud listen stopped')) {
      await store.updateSession(id, { status: 'active', endedAt: null, ownerAuthToken: null });
      return id;
    }
    const suffix = /_r(\d+)$/.exec(id);
    id = `${base}_r${suffix ? Number(suffix[1]) + 1 : 1}`;
  }
  throw new Error('cleo-rpc remote session could not be allocated');
}
