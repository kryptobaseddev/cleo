/**
 * Owner-signed approval a lead session redeems per task (T14928).
 *
 * `CLEO_OWNER_OVERRIDE=1` counts only in the owner's own terminal (T13790), so
 * a lead driving a batch had to stop and ask the owner to run each override.
 * Instead the owner signs ONE approval naming the tasks and gates it covers:
 *
 *   cleo config owner-approve --tasks T1,T2 --gates qaPassed,documented --expires 7d --reason "<why>"
 *
 * Granting goes through the same owner check as `cleo release authorize`
 * (T14141): the owner-auth password deriving the confirmed enrolled owner key
 * (which must match tracked `.cleo/owner-settings.json` on the default branch,
 * T15381), plus the TTY and role guardrails (not authority on their own). The
 * record lives in `.cleo/owner-approvals.json` AND in
 * `<cleoHome>/owner-approvals.json`; it counts only when both copies agree,
 * the owner enrollment is `ok` (confirmed and matching the default branch),
 * and the signature verifies against that enrolled key.
 *
 * A lead redeems it with `CLEO_OWNER_APPROVAL=<id> cleo verify <task> --gate <gate>`.
 * Only a lead process redeems (the T13790 role fence snapshot). Each refusal,
 * and each redemption once its gate is written, is appended to
 * `.cleo/audit/owner-approvals.jsonl`; a non-lead role, a task or gate outside
 * the list, an expired or tampered approval, and an unbound session are refused. The
 * override's other rules still apply to a redeemed gate (critical gates need
 * hard evidence, T9245). As with the override cap, an agent running as the
 * same OS user can edit these files: tampering is detected, not prevented.
 *
 * @task T14928
 */

import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { OwnerApproval, OwnerApprovalStatus } from '@cleocode/contracts/owner-approval.js';
import { getCleoHome } from '../paths.js';
import { parseExpiry, RELEASE_AUTHORIZATION_MAX_DAYS } from '../release/authorization.js';
import { atomicWriteJson } from '../store/atomic.js';
import { isVerificationGate } from '../tasks/verification-policy.js';
import {
  judgeOwnerState,
  type OwnerCaller,
  ownerCheck,
  ownerKey,
  projectKey,
} from './override-cap-setting.js';
import { isLeadRole, isTtyPresent } from './owner-override-auth.js';

/** Env var naming the approval a verify call redeems. */
export const OWNER_APPROVAL_ENV = 'CLEO_OWNER_APPROVAL';

/** Grant, redemption and refusal audit log, relative to the project root. */
export const OWNER_APPROVAL_AUDIT_FILE = '.cleo/audit/owner-approvals.jsonl';

const PROJECT_FILE = join('.cleo', 'owner-approvals.json');

/** Outcome of a grant. */
export type OwnerApprovalGrantResult =
  | { ok: true; approval: OwnerApproval }
  | { ok: false; code: string; message: string };

/** Outcome of a redemption. */
export type OwnerApprovalRedeemResult =
  | { ok: true; approval: OwnerApproval }
  | { ok: false; code: string; message: string };

function globalPath(): string {
  return join(getCleoHome(), 'owner-approvals.json');
}

function readApprovals(path: string): OwnerApproval[] {
  try {
    if (!existsSync(path)) return [];
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as { approvals?: OwnerApproval[] };
    return parsed.approvals ?? [];
  } catch {
    return [];
  }
}

function readGlobalAll(): Record<string, OwnerApproval[]> {
  try {
    if (!existsSync(globalPath())) return {};
    return (
      (
        JSON.parse(readFileSync(globalPath(), 'utf-8')) as {
          projects?: Record<string, OwnerApproval[]>;
        }
      ).projects ?? {}
    );
  } catch {
    return {};
  }
}

/** The exact bytes an approval's signature covers. */
function approvalPayload(projectRoot: string, a: Omit<OwnerApproval, 'sig'>): string {
  return JSON.stringify({
    kind: 'owner-approval',
    project: projectKey(projectRoot),
    id: a.id,
    tasks: a.tasks,
    gates: a.gates,
    reason: a.reason,
    issuedAt: a.issuedAt,
    expiresAt: a.expiresAt,
    sessionId: a.sessionId,
    ownerPubkey: a.ownerPubkey,
  });
}

function audit(projectRoot: string, row: Record<string, string | string[] | null>): void {
  try {
    const path = join(projectRoot, OWNER_APPROVAL_AUDIT_FILE);
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(
      path,
      `${JSON.stringify({
        at: new Date().toISOString(),
        ...row,
        agentId: process.env['CLEO_AGENT_ID'] ?? null,
        agentRole: process.env['CLEO_AGENT_ROLE'] ?? null,
        tty: isTtyPresent(),
        pid: process.pid,
      })}\n`,
      'utf-8',
    );
  } catch {
    // non-fatal: the signed approval files are the record
  }
}

/**
 * Every approval the project knows of, with its state: active, expired, or
 * tampered (not identical in both files, not signed by the enrolled owner key,
 * or the owner enrollment itself is not `ok`).
 *
 * @param projectRoot - Project root.
 * @param now - Clock (tests).
 * @returns The approvals, newest first.
 * @example
 * ```ts
 * const active = (await listOwnerApprovals(root)).filter((a) => a.state === 'active');
 * ```
 * @task T14928
 */
export async function listOwnerApprovals(
  projectRoot: string,
  now: Date = new Date(),
): Promise<OwnerApprovalStatus[]> {
  const project = readApprovals(join(projectRoot, PROJECT_FILE));
  const global = readGlobalAll()[projectKey(projectRoot)] ?? [];
  const owner = await judgeOwnerState(projectRoot);
  const { verifyAuditLine } = await import('../identity/cleo-identity.js');
  const out: OwnerApprovalStatus[] = [];
  for (const id of new Set([...project, ...global].map((a) => a.id))) {
    const p = project.find((a) => a.id === id);
    const g = global.find((a) => a.id === id);
    const approval = (g ?? p) as OwnerApproval;
    let state: OwnerApprovalStatus['state'] = 'active';
    let why: string | undefined;
    if (!p || !g || JSON.stringify(p) !== JSON.stringify(g)) {
      state = 'tampered';
      why = 'the project and global copies differ or one is missing';
    } else if (owner.kind !== 'ok') {
      state = 'tampered';
      why = owner.kind === 'none' ? 'no owner is enrolled' : owner.why;
    } else if (
      approval.ownerPubkey !== owner.file.ownerPubkey ||
      !(await verifyAuditLine(
        approvalPayload(projectRoot, approval),
        approval.sig,
        approval.ownerPubkey,
      ))
    ) {
      state = 'tampered';
      why = 'the approval is not signed by the enrolled owner key';
    } else if (Date.parse(approval.expiresAt) <= now.getTime()) {
      state = 'expired';
    }
    out.push({ ...approval, state, ...(why ? { why } : {}) });
  }
  return out.sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));
}

/**
 * Sign one approval covering a list of task ids and gates. Owner-only: the
 * T13787 owner check (role fence, TTY, the owner-auth password against the
 * bound session), an `ok` owner enrollment, and the password deriving the
 * enrolled key. The grant and every refusal are audited.
 *
 * @param projectRoot - Project root.
 * @param input - The owner caller, task ids, gates, expiry (`30m`/`24h`/`7d`) and reason.
 * @returns The signed approval, or the refusal.
 * @example
 * ```ts
 * await grantOwnerApproval(root, { ...caller, tasks: ['T1'], gates: ['qaPassed'], expires: '7d', reason: 'CI infra outage' });
 * ```
 * @task T14928
 */
export async function grantOwnerApproval(
  projectRoot: string,
  input: OwnerCaller & { tasks: string[]; gates: string[]; expires: string; reason: string },
): Promise<OwnerApprovalGrantResult> {
  const refuse = (code: string, message: string): OwnerApprovalGrantResult => {
    audit(projectRoot, { action: 'grant-refused', code, reason: message, tasks: input.tasks });
    return { ok: false, code, message };
  };
  const tasks = [...new Set(input.tasks.map((t) => t.trim()).filter(Boolean))];
  const gates = [...new Set(input.gates.map((g) => g.trim()).filter(Boolean))];
  if (tasks.length === 0 || tasks.some((t) => !/^T\d+$/.test(t)))
    return refuse('E_VALIDATION', '--tasks must list task ids like T123,T124'); // @sync-invariant none:input-shape a malformed approval request is refused before any write
  if (gates.length === 0 || gates.some((g) => !isVerificationGate(g)))
    return refuse(
      'E_VALIDATION', // @sync-invariant none:input-shape a malformed approval request is refused before any write
      '--gates must list verification gates (implemented, testsPassed, qaPassed, cleanupDone, securityPassed, documented)',
    );
  const ttl = parseExpiry(input.expires);
  if (ttl === null)
    return refuse(
      'E_VALIDATION', // @sync-invariant none:input-shape a malformed approval request is refused before any write
      `--expires must be like 30m, 24h or 7d, at most ${RELEASE_AUTHORIZATION_MAX_DAYS}d`,
    );
  if (!input.reason.trim()) return refuse('E_VALIDATION', '--reason is required'); // @sync-invariant none:input-shape a malformed approval request is refused before any write
  const check = ownerCheck(input);
  if (!check.ok) return refuse(check.code, check.message);
  const state = await judgeOwnerState(projectRoot);
  if (state.kind !== 'ok')
    return refuse(
      state.kind === 'none'
        ? 'E_OWNER_NOT_ENROLLED' // @sync-invariant none:local-only owner approvals are device-local owner files; refused before any write
        : state.kind === 'unconfirmed'
          ? 'E_OWNER_ENROLLMENT_UNCONFIRMED' // @sync-invariant none:local-only owner approvals are device-local owner files; refused before any write
          : 'E_OWNER_SETTINGS_TAMPERED', // @sync-invariant none:local-only owner approvals are device-local owner files; refused before any write
      state.kind === 'none'
        ? 'No owner is enrolled for this project; the owner enrolls first with `cleo config owner-enroll`.'
        : `Owner settings are not usable: ${state.why}`,
    );
  const key = await ownerKey(input.password, state.file.salt);
  if (key.pubkeyHex !== state.file.ownerPubkey)
    return refuse(
      'E_OVERRIDE_TOKEN_INVALID', // @sync-invariant none:local-only owner approvals are device-local owner files; refused before any write
      'The password does not match the owner key enrolled for this project.',
    );

  const issuedAt = new Date();
  const unsigned: Omit<OwnerApproval, 'sig'> = {
    id: `oa-${randomBytes(6).toString('hex')}`,
    tasks,
    gates,
    reason: input.reason.trim(),
    issuedAt: issuedAt.toISOString(),
    expiresAt: new Date(issuedAt.getTime() + ttl).toISOString(),
    sessionId: input.session?.id ?? null,
    ownerPubkey: state.file.ownerPubkey,
  };
  const { signAuditLine } = await import('../identity/cleo-identity.js');
  const { sig } = await signAuditLine(key, approvalPayload(projectRoot, unsigned));
  const approval: OwnerApproval = { ...unsigned, sig };

  const project = readApprovals(join(projectRoot, PROJECT_FILE));
  await atomicWriteJson(join(projectRoot, PROJECT_FILE), {
    schemaVersion: 1,
    approvals: [...project, approval],
  });
  const all = readGlobalAll();
  const pk = projectKey(projectRoot);
  all[pk] = [...(all[pk] ?? []), approval];
  await atomicWriteJson(globalPath(), { schemaVersion: 1, projects: all });
  audit(projectRoot, {
    action: 'grant',
    id: approval.id,
    tasks,
    gates,
    expiresAt: approval.expiresAt,
    sessionId: approval.sessionId,
  });
  return { ok: true, approval };
}

/**
 * Check an approval for one task and gate (the lead's side). Refused, and
 * audited, outside a lead process, without a bound session, for an unknown,
 * expired or tampered approval, and for a task or gate the approval does not
 * list. The caller audits an accepted redemption with
 * {@link recordOwnerApprovalRedemption} after the gate write succeeds.
 *
 * @param projectRoot - Project root.
 * @param input - Approval id, task, gate and the redeeming session.
 * @param now - Clock (tests).
 * @returns The approval, or the refusal.
 * @example
 * ```ts
 * const r = await redeemOwnerApproval(root, { id: 'oa-1a2b3c4d5e6f', taskId: 'T1', gate: 'qaPassed', sessionId });
 * ```
 * @task T14928
 */
export async function redeemOwnerApproval(
  projectRoot: string,
  input: { id: string; taskId: string; gate: string; sessionId: string | null },
  now: Date = new Date(),
): Promise<OwnerApprovalRedeemResult> {
  const row = { id: input.id, taskId: input.taskId, gate: input.gate, sessionId: input.sessionId };
  const refuse = (code: string, message: string): OwnerApprovalRedeemResult => {
    audit(projectRoot, { action: 'redeem-refused', ...row, code, reason: message });
    return { ok: false, code, message };
  };
  if (!input.sessionId)
    return refuse(
      'E_APPROVAL_NO_SESSION', // @sync-invariant none:local-only an approval redemption is refused before any write
      'No session is bound; an owner approval is redeemed by a bound lead session.',
    );
  if (!isLeadRole())
    return refuse(
      'E_APPROVAL_NOT_LEAD', // @sync-invariant none:local-only an approval redemption is refused before any write
      `Only a lead session redeems an owner approval; this process runs as ${process.env['CLEO_AGENT_ROLE'] || 'no agent role'} (CLEO_AGENT_ROLE must be lead at start and unchanged).`,
    );
  const approval = (await listOwnerApprovals(projectRoot, now)).find((a) => a.id === input.id);
  if (!approval) return refuse('E_APPROVAL_NOT_FOUND', `No owner approval ${input.id}.`); // @sync-invariant none:local-only an approval redemption is refused before any write
  if (approval.state !== 'active')
    return refuse(
      'E_APPROVAL_NOT_ACTIVE', // @sync-invariant none:local-only an approval redemption is refused before any write
      `Owner approval ${input.id} is ${approval.state}${approval.why ? ` (${approval.why})` : ''}.`,
    );
  if (!approval.tasks.includes(input.taskId))
    return refuse(
      'E_APPROVAL_TASK_NOT_COVERED', // @sync-invariant none:local-only an approval redemption is refused before any write
      `Owner approval ${input.id} covers ${approval.tasks.join(', ')}, not ${input.taskId}.`,
    );
  if (!approval.gates.includes(input.gate))
    return refuse(
      'E_APPROVAL_GATE_NOT_COVERED', // @sync-invariant none:local-only an approval redemption is refused before any write
      `Owner approval ${input.id} covers gates ${approval.gates.join(', ')}, not ${input.gate}.`,
    );
  const { state: _state, why: _why, ...signed } = approval;
  return { ok: true, approval: signed };
}

/**
 * Audit a redeemed approval once the gate it authorized is written (T14928):
 * {@link redeemOwnerApproval} only checks, so a redemption whose gate write
 * later fails leaves no `redeem` row.
 *
 * @param projectRoot - Project root.
 * @param input - Approval id, task, gate and the redeeming session.
 * @task T14928
 */
export function recordOwnerApprovalRedemption(
  projectRoot: string,
  input: { id: string; taskId: string; gate: string; sessionId: string | null },
): void {
  audit(projectRoot, { action: 'redeem', ...input });
}
