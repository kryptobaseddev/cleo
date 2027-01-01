/**
 * Evidence for the existing orchestrator-admitted detached Claude lead.
 * Its adapter launches with no native tools. This is not generic provider
 * discovery, and no native-dialog acknowledgement is inferred.
 * @task T14459
 */
import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { probeProcess } from '@cleocode/worktree';
import { z } from 'zod';
import {
  type AgentMbxClient,
  createAgentMbxClient,
  isMbxReleaseProof,
} from '../orchestrate/agentmbx.js';
import { listLeadRecords } from '../orchestrate/lead-records.js';
import { leadRecordsDir } from '../orchestrate/lead-records-dir.js';

const admittedRecord = z
  .object({
    epicId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    lifetime: z.literal('persistent'),
    role: z.literal('lead'),
    mode: z.literal('detached'),
    cleoSessionId: z.string().min(1),
    providerSessionId: z.string().min(1),
    providerCli: z.literal('claude'),
    mailbox: z.string().min(1),
    mailboxProof: z
      .object({
        generation: z.string().regex(/^[a-f0-9]{64}$/),
        seatEpoch: z.number().int().nonnegative(),
        callerRequestId: z.literal(true).optional(),
      })
      .strict(),
    processes: z.array(
      z
        .object({
          role: z.enum(['lead', 'cli']),
          pid: z.number().int().positive(),
          startedAt: z.string().nullable(),
        })
        .strict(),
    ),
    startedAt: z.string().datetime(),
  })
  .passthrough();

interface LocalProof {
  digest: string;
  record: z.infer<typeof admittedRecord>;
  process: { pid: number; startedAt: string };
}

/** Local-only proof. Never uses a generic session/provider label as authority. */
function localProof(root: string, sessionId: string): LocalProof | null {
  try {
    const matches = listLeadRecords(root).filter((record) => record.cleoSessionId === sessionId);
    if (matches.length !== 1 || !/^[A-Za-z0-9_-]{1,64}$/.test(matches[0]!.epicId)) return null;
    // Inspect original fields: the legacy record parser defaults omitted
    // provider/role values for compatibility, which cannot prove admission.
    const value: unknown = JSON.parse(
      readFileSync(join(leadRecordsDir(root), matches[0]!.epicId + '.json'), 'utf8'),
    );
    const parsed = admittedRecord.safeParse(value);
    if (!parsed.success) return null;
    const record = parsed.data;
    if (
      record.epicId !== matches[0]!.epicId ||
      record.cleoSessionId !== sessionId ||
      Object.hasOwn(record, 'mailboxAttempt') ||
      Object.hasOwn(record, 'terminal')
    )
      return null;
    const leads = record.processes.filter(({ role }) => role === 'lead');
    if (leads.length !== 1 || !leads[0]?.startedAt) return null;
    const process = { pid: leads[0].pid, startedAt: leads[0].startedAt };
    const digest = hash(
      'sha256',
      JSON.stringify([
        'CLEO detached lead proof v1',
        record.epicId,
        record.mode,
        record.cleoSessionId,
        record.providerSessionId,
        record.providerCli,
        record.mailbox,
        record.mailboxProof.generation,
        record.mailboxProof.seatEpoch,
        record.startedAt,
        process.pid,
        process.startedAt,
      ]),
    );
    return { digest, record, process };
  } catch {
    return null;
  }
}

/** Recheck local immutable record and pin inside short project transactions. */
export function currentDetachedLeadDigest(root: string, sessionId: string): string | null {
  return localProof(root, sessionId)?.digest ?? null;
}

/** The same exact local admitted record's epic, never inferred from a task title. */
export function currentDetachedLeadScope(root: string, sessionId: string) {
  const local = localProof(root, sessionId);
  return local ? { digest: local.digest, epicId: local.record.epicId } : null;
}

/**
 * Check live process birth, role and exact pinned AgentMBX holder. Read-only,
 * outside the task DB transaction. Remote holder proof is statement-time
 * evidence; the local immutable record/pin is checked again at ledger commit.
 */
export async function verifiedDetachedLeadDigest(
  root: string,
  sessionId: string,
  clientOverride?: Pick<AgentMbxClient, 'status' | 'holder'>,
): Promise<string | null> {
  const local = localProof(root, sessionId);
  if (!local) return null;
  const live = () => {
    const observed = probeProcess(local.process.pid);
    return observed.alive && observed.startedAt === local.process.startedAt;
  };
  if (!live()) return null;
  try {
    const client = clientOverride ?? createAgentMbxClient();
    const { record } = local;
    const status = await client.status({
      cli: record.providerCli,
      session: record.providerSessionId,
    });
    if (
      !status.ok ||
      status.value.name !== record.mailbox ||
      status.value.state !== 'bound' ||
      status.value.role !== 'lead'
    )
      return null;
    const holder = await client.holder(record.mailbox, root, 'release');
    const proof = holder.ok ? holder.value?.releaseProof : undefined;
    if (
      !holder.ok ||
      holder.value?.cli !== record.providerCli ||
      holder.value.session !== record.providerSessionId ||
      !isMbxReleaseProof(proof) ||
      proof.generation !== record.mailboxProof.generation ||
      proof.seatEpoch !== record.mailboxProof.seatEpoch ||
      (status.value.seatEpoch !== undefined && status.value.seatEpoch !== proof.seatEpoch) ||
      !live() ||
      currentDetachedLeadDigest(root, sessionId) !== local.digest
    )
      return null;
    return local.digest;
  } catch {
    return null;
  }
}

/** The Stop hook selects instructions, never grants owner authority. */
export type OwnerAskLane = 'detached' | 'interactive' | 'child' | 'unknown';

/**
 * Resolve only the current bound actor, not the provider's generic tool list.
 * A positive detached result reuses the same current holder/record proof as
 * ask request and relay. A lost proof cannot select the detached route.
 * Native interaction remains conditional on actual tool availability.
 */
export async function resolveOwnerAskLane(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<OwnerAskLane> {
  if (env.CLEO_AGENT_ROLE === 'worker' || env.CLEO_AGENT_ROLE === 'subagent') return 'child';
  try {
    const { getProjectRoot } = await import('../paths.js');
    const { getSession, isChildSession, resolveBoundSession } = await import(
      '../store/session-store.js'
    );
    const root = getProjectRoot(cwd);
    const bound = await resolveBoundSession(root, env, { readOnly: true });
    const session = bound?.session;
    if (!session || session.status !== 'active') return 'unknown';
    const records = listLeadRecords(root).filter((record) => record.cleoSessionId === session.id);
    if (records.length > 1) return 'unknown';
    const record = records[0];
    if (record?.mode === 'detached') {
      const proof = await verifiedDetachedLeadDigest(root, session.id);
      const current = await getSession(session.id, root);
      return proof &&
        current?.status === 'active' &&
        current.resumeCount === session.resumeCount &&
        currentDetachedLeadDigest(root, session.id) === proof
        ? 'detached'
        : 'unknown';
    }
    if (isChildSession(session)) {
      // An interactive admitted lead is not a worker merely because it has a
      // logical parent; its native tool remains conditional on actual availability.
      if (record?.role !== 'lead' || record.mode !== 'interactive') return 'child';
    }
    if (record?.mode === 'interactive') {
      const lead = record.processes.filter((process) => process.role === 'lead');
      if (lead.length !== 1 || !lead[0]?.startedAt) return 'unknown';
      const live = probeProcess(lead[0].pid);
      return live.alive && live.startedAt === lead[0].startedAt ? 'interactive' : 'unknown';
    }
    return env.CLEO_AGENT_ROLE === 'lead' || record ? 'unknown' : 'interactive';
  } catch {
    return 'unknown';
  }
}
