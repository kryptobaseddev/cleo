/**
 * Provider tool lifecycle evidence for a bound session. An invocation is not
 * a decision. The reader supplies the confirmed lead session, never a task
 * owner, the latest worker, a free-text agent name or a prompt transcript.
 * @task T15699
 */
import { hash } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import { z } from 'zod';
import { getProjectRoot } from '../paths.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { getSession, isSessionProvenGone, resolveBoundSession } from '../store/session-store.js';
import { classifyLeadSession } from './lead-checkpoint.js';
import type { WaitSeat } from './resume-lead.js';

const phase = z.enum(['pending', 'returned', 'interrupted', 'failed']);
const provider = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const call = z
  .object({
    provider,
    id: z.string().regex(/^[a-f0-9]{64}$/),
    native: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    phase,
    generation: z.number().int().nonnegative(),
    unverified: z.literal(true).optional(),
    at: z.string().datetime(),
  })
  .strict();
const entries = z.array(call);
const selection = z.object({ sessionId: z.string().min(1), lease: z.string().nullable() });

function waitKey(projectId: string, sessionId: string) {
  return 'owner_wait:' + hash('sha256', JSON.stringify([projectId, sessionId]));
}

// A zero-byte local hint for NATIVE_PROMPT_WAIT_COMMAND. The marker may
// request a session-bound check, never select a session or supply an answer.
function promptMarker(env: Readonly<Record<string, string | undefined>>) {
  const session = env.CLAUDE_CODE_SESSION_ID;
  if (!env.HOME || !session || !/^[a-zA-Z0-9_-]+$/.test(session)) return;
  return join(env.HOME, '.cache', 'cleo', 'owner-wait', session);
}

function updatePromptMarker(env: Readonly<Record<string, string | undefined>>, open: boolean) {
  const path = promptMarker(env);
  if (!path) return;
  try {
    if (open) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
    } else unlinkSync(path);
  } catch {
    // An existing marker, a missing one or an unavailable cache never changes the ledger.
  }
}

/**
 * Record only the provider, a stable opaque correlation ID, lifecycle and time.
 * An end event can arrive before its start. Keep its marker so late starts and
 * repeated hook delivery cannot reopen the question or reset its age.
 */
export async function recordOwnerWait(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  event:
    | { provider: string; callId: string; phase: z.infer<typeof phase> }
    | { provider: 'claude-code'; phase: 'interrupted'; callId?: never },
) {
  if (
    !provider.safeParse(event.provider).success ||
    !phase.safeParse(event.phase).success ||
    (event.callId === undefined
      ? event.provider !== 'claude-code' || event.phase !== 'interrupted'
      : !event.callId.trim() || event.callId.length > 256)
  )
    return false;
  const root = getProjectRoot(cwd);
  const projectId = readDeclaredProjectIdentity(root)?.projectId;
  if (!projectId) return false;
  const bound = await resolveBoundSession(root, env, { readOnly: true });
  const session = bound?.session;
  if (
    !session ||
    session.status !== 'active' ||
    (env.CLEO_SESSION_ID && env.CLEO_SESSION_ID !== session.id)
  )
    return false;
  const proof = event.phase === 'pending' ? await classifyLeadSession(root, session) : undefined;
  if (proof === 'rejected') return false;
  // A nested harness can inherit CLEO_SESSION_ID, even on a terminal
  // callback for which the lease need not be online. Bind every transition
  // to the native session, independent of the provider's tool call id.
  const native = await (await import('./resume-lead.js')).callerWaitIdentity(projectId, env);
  if (!native || (proof && proof !== 'unverified' && proof.waitSeat.native !== native))
    return false;

  const generation = session.resumeCount ?? 0;
  const accessor = await getTaskAccessor(root);
  const key = waitKey(projectId, session.id);
  // Most Stop events have never seen an ask. Do not take the writer
  // lock for them. A marker, even a stale one, still needs reconciliation.
  if (event.callId === undefined) {
    const marker = promptMarker(env);
    if ((!marker || !existsSync(marker)) && (await accessor.getMetaValue<unknown>(key)) == null)
      return false;
  }
  const id = hash('sha256', JSON.stringify([event.provider, event.callId]));
  return accessor.transaction(async (tx) => {
    const previous = entries.safeParse((await accessor.getMetaValue<unknown>(key)) ?? []);
    if (!previous.success) return false;
    const items = previous.data;
    // Update the hint under the same writer lock. A late terminal callback for
    // an older tool must never clear the marker of a newer pending question.
    const persist = async () => {
      await tx.setMetaValue(key, items);
      // Even the first ask during a mailbox outage supersedes an earlier
      // answer in another CLEO session of this harness. Only a verified
      // reader can select it, and missing lease evidence stays unknown.
      if (proof)
        await tx.setMetaValue('owner_wait_native:' + native, {
          sessionId: session.id,
          lease: proof === 'unverified' ? null : proof.waitSeat.lease,
        });
      if (event.provider === 'claude-code')
        updatePromptMarker(
          env,
          items.some(
            (item) =>
              item.native === native &&
              item.provider === event.provider &&
              item.generation === generation &&
              item.phase === 'pending',
          ),
        );
    };
    const existing = event.callId && items.find((row) => row.native === native && row.id === id);
    if (
      existing &&
      (existing.phase !== 'pending' ||
        event.phase === 'pending' ||
        existing.generation !== generation)
    )
      return false;
    // Claude Code asks serially. Esc can skip PostToolUseFailure. Close the old
    // invocation on a native boundary or a *distinct* new ask, never on a replay.
    const at = new Date().toISOString();
    if (
      event.provider === 'claude-code' &&
      (event.callId === undefined || event.phase === 'pending')
    ) {
      let changed = false;
      for (const item of items) {
        if (
          item.native === native &&
          item.provider === event.provider &&
          item.generation === generation &&
          item.phase === 'pending'
        ) {
          item.phase = 'interrupted';
          item.at = at;
          changed = true;
        }
      }
      if (event.callId === undefined) {
        if (changed) await persist();
        else updatePromptMarker(env, false);
        return changed;
      }
    }
    // Explicit projection. Never spread a provider payload into the store.
    const row = {
      provider: event.provider,
      id,
      native,
      phase: event.phase,
      ...(proof === 'unverified' && { unverified: true as const }),
      generation,
      at,
    };
    if (existing) items.splice(items.indexOf(existing), 1);
    items.push(row);
    // This is session-local observation metadata. It confers no authority.
    await persist();
    return true;
  });
}

/** Select by the live native seat. The checkpoint writer may have been replaced.
 * A null seat means verification was skipped or failed. Never retry it implicitly.
 */
export async function readCurrentOwnerWait(root: string, seat?: WaitSeat | null) {
  try {
    if (seat === undefined) {
      const { observeLeadSeat } = await import('./resume-lead.js');
      seat = (await observeLeadSeat(root, readDeclaredProjectIdentity(root)?.projectId ?? null))
        .waitSeat;
    }
    if (seat) {
      const accessor = await getTaskAccessor(root);
      const latest = await accessor.getMetaValue<unknown>('owner_wait_native:' + seat.native);
      if (latest != null) {
        const found = selection.parse(latest);
        if (found.lease === seat.lease)
          return await readOwnerWait(root, found.sessionId, seat.native);
        if (found.lease === null) {
          const wait = await readOwnerWait(root, found.sessionId, seat.native);
          if ('reason' in wait && wait.reason === 'unverified-start') return wait;
        }
        return { state: 'unknown' } as const;
      }
      // Pre-digest observations cannot identify the native caller.
    }
  } catch {
    // An unreadable wait never hides the checkpoint or proves an answer.
  }
  return { state: 'unknown' } as const;
}

/** Read a bounded summary from the exact selected seat. Absence is unknown. */
export async function readOwnerWait(
  root: string,
  sessionId: string | null,
  selectedNative?: string,
) {
  const unknown = { state: 'unknown' } as const;
  if (!sessionId) return unknown;
  const projectId = readDeclaredProjectIdentity(root)?.projectId;
  if (!projectId) return unknown;
  const accessor = await getTaskAccessor(root);
  const found = entries.safeParse(
    await accessor.getMetaValue<unknown>(waitKey(projectId, sessionId)),
  );
  if (!found.success) return unknown;
  const session = await getSession(sessionId, root);
  if (!session) return unknown;
  const native =
    selectedNative ?? (await (await import('./resume-lead.js')).callerWaitIdentity(projectId));
  if (!native) return unknown;
  const own = found.data.filter((row) => row.native === native);
  const pending = own.filter(
    (row) => row.phase === 'pending' && row.generation === (session.resumeCount ?? 0),
  );
  const current = pending[0] ?? own.at(-1);
  if (!current) return unknown;
  const { provider, at, phase } = current;
  const source = { provider, sessionId };
  if (phase !== 'pending')
    return current.generation === (session.resumeCount ?? 0)
      ? { ...source, state: phase, at }
      : unknown;
  if (
    session.status !== 'active' ||
    current.generation !== (session.resumeCount ?? 0) ||
    (await isSessionProvenGone(sessionId, root))
  )
    return { ...source, state: 'interrupted' as const, since: at };
  if (current.unverified)
    return { ...source, state: 'unknown' as const, reason: 'unverified-start' as const, since: at };
  return { ...source, state: 'pending' as const, since: at, count: pending.length };
}
