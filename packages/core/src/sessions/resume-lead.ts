/**
 * Opt-in passive lead evidence. A lead record never licenses a transfer.
 * @task T15426
 */
import {
  type EngineResult,
  engineError,
  engineSuccess,
} from '@cleocode/contracts/engine-result.js';
import type { ResumeLeadHandoff } from '@cleocode/contracts/resume.js';
import { readPortableProjectId } from '@cleocode/paths';
import { z } from 'zod';
import type { MbxRunner } from '../orchestrate/agentmbx.js';

const receipt = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const number = z.number().int().positive().safe();
const nonblank = z.string().regex(/\S/);
const continuationNote = z.object({
  leadHandoff: z
    .object({
      sourceTaskIds: z.tuple([nonblank, nonblank]),
      prNumber: number,
      receiptId: receipt,
      revisionSha: revision,
      blockers: z.array(nonblank),
      savedNextAction: nonblank,
    })
    .strict(),
});
const queueNote = z.object({
  openPRs: z.array(z.object({ number, head: revision, receiptId: receipt.optional() })),
});

// Only whole JSON notes, optionally prefixed by the stamp from tasks.update.
// Never extract fields from prose, a preview, a previous note or model output.
function noteValue(note?: string): unknown {
  if (!note) return null;
  try {
    return JSON.parse(note.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC: /, ''));
  } catch {
    return null;
  }
}

/** Join only the complete lead snapshot's declared task notes, without another store read. */
export function readLeadHandoff(
  continuation: string,
  notes: ReadonlyMap<string, string>,
): EngineResult<ResumeLeadHandoff> {
  const parsed = continuationNote.safeParse(noteValue(notes.get(continuation)));
  if (!parsed.success)
    // @sync-invariant none:local-only This projection leaves unstructured task notes intact.
    return engineError('E_VALIDATION', 'No typed handoff.', {
      fix: 'Verify the latest leadHandoff note.',
    });
  const saved = parsed.data.leadHandoff;
  const [lead, queue] = saved.sourceTaskIds;
  const other = queueNote.safeParse(noteValue(notes.get(queue)));
  const matches = other.success
    ? other.data.openPRs.filter((pr) => pr.number === saved.prNumber)
    : [];
  if (
    lead !== continuation ||
    queue === lead ||
    matches.length !== 1 ||
    matches[0]?.receiptId !== saved.receiptId ||
    matches[0].head !== saved.revisionSha
  )
    // @sync-invariant none:local-only Conflicting evidence disables the passive view only.
    return engineError('E_VALIDATION', 'Handoff mismatch.', {
      fix: 'Reconcile sources, PR head and receipt.',
    });
  return engineSuccess(saved);
}

const name = z
  .string()
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
// Strip every undeclared field, including session IDs, record IDs, generation,
// mode, signals and free-form diagnostics. Only this projection leaves core.
const observation = z.object({
  key: z.string(),
  epoch: z.number().int().nonnegative().safe(),
  state: z.enum(['live', 'stale', 'expired', 'revoked', 'none']),
  evidence: z.enum(['lease-lost', 'unknown', 'unverified']).nullable(),
  head: z
    .object({
      agent: name,
      host: name,
      exp: z.string().datetime(),
      kind: z.enum(['owner', 'appointment', 'revoke', 'legacy']),
      authority: z.enum(['owner', 'mode']),
    })
    .nullable(),
  liveness: z
    .object({
      state: z.enum(['active', 'idle', 'stale', 'unknown', 'released', 'dead', 'pid-reused']),
      authoritative: z.boolean(),
      scope: z.enum(['native', 'peer']),
      heartbeat_age_s: z.number().nonnegative().nullable(),
      stale_after_s: z.number().positive(),
    })
    .nullable(),
});

/** Read a fresh observation only for a matching portable project. No cache or lease. */
export async function observeLead(root: string, expected: string | null, runner?: MbxRunner) {
  const unknown = (reason: string) => ({ state: 'unknown' as const, reason });
  try {
    const project = readPortableProjectId(root);
    if (project.status !== 'valid' || project.projectId !== expected) return unknown('identity');
    const { runnerOf } = await import('../orchestrate/agentmbx.js');
    const run = runnerOf(runner);
    const disabled = !runner && process.env['CLEO_AGENTMBX_DISABLE'] === '1';
    const result = await run(['lead', 'state', '--project', root, '--json'], { timeoutMs: 1500 });
    if (result.missing) return unknown(disabled ? 'disabled' : 'unavailable');
    if (result.exitCode !== 0) return unknown(result.exitCode === null ? 'timeout' : 'unavailable');
    const parsed = observation.safeParse(JSON.parse(result.stdout));
    if (!parsed.success) return unknown('invalid');
    const { key, epoch, state, evidence, head, liveness } = parsed.data;
    if (key !== expected) return unknown('project-mismatch');
    if (evidence === 'unverified' || (state === 'none') !== (head === null))
      return unknown('unverified');
    // A new mailbox after a restore can be empty while the same project
    // still has a live lead on another device. Never infer vacancy here.
    if (state === 'none') {
      if (epoch !== 0 || liveness || evidence) return unknown('inconsistent');
      return { ...unknown('no-local-record'), reportedState: state };
    }
    if (
      state === 'live' &&
      (!head ||
        head.kind === 'revoke' ||
        Date.parse(head.exp) <= Date.now() ||
        evidence ||
        !liveness ||
        !['active', 'idle'].includes(liveness.state) ||
        (liveness.heartbeat_age_s !== null && liveness.heartbeat_age_s >= liveness.stale_after_s))
    )
      return unknown('inconsistent');
    return { state, epoch, head, liveness, evidence, observedAt: new Date().toISOString() };
  } catch {
    return unknown('unavailable');
  }
}
