/**
 * HMAC-SHA256 resume tokens for HITL approval gates.
 *
 * Tokens bind `{runId, nodeId, bindings}` so they cannot be forged or replayed
 * across different executions. The secret comes from `CLEO_PLAYBOOK_SECRET`
 * or this installation's private credential key. Versioned tokens distinguish
 * these gates from legacy gates that could use a public constant secret.
 *
 * Binding canonicalization uses sorted-keys JSON so that `{a:1,b:2}` and
 * `{b:2,a:1}` produce the same token — semantically identical payloads
 * should always yield the same gate identity.
 *
 * The store holds only a token's hash (T16404), so a gate that arrives by sync
 * can be read on another computer but not decided there. Approving a gate adds
 * a mark only this installation can make, and a run continues only with it.
 *
 * @task T889 / T908 / W4-16
 */

import { createHmac, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { PlaybookApproval, PlaybookApprovalStatus } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { deriveInstallationKey } from '@cleocode/core/crypto/credentials';
import { CleoError } from '@cleocode/core/errors';
import { storedApprovalToken } from '@cleocode/core/store/schema/schema-utils.js';

/**
 * Token length (hex chars). 32 hex chars = 128 bits of HMAC output — enough
 * for collision resistance while keeping tokens URL-safe and log-friendly.
 */
const TOKEN_LENGTH = 32;

/**
 * Error code: approval token not found in the DB.
 * Raised by {@link approveGate} / {@link rejectGate}.
 */
export const E_APPROVAL_NOT_FOUND = 'E_APPROVAL_NOT_FOUND' as const;

/**
 * Error code: approval has already transitioned out of `pending`.
 * Raised by {@link approveGate} / {@link rejectGate} to prevent re-decisions.
 */
export const E_APPROVAL_ALREADY_DECIDED = 'E_APPROVAL_ALREADY_DECIDED' as const;

/** An approval can authorize only one resume of its paused gate. */
export const E_APPROVAL_ALREADY_CONSUMED = 'E_APPROVAL_ALREADY_CONSUMED' as const;

/** Legacy tokens must be re-requested rather than accepted under the new trust rule. */
export const E_APPROVAL_TOKEN_LEGACY = 'E_APPROVAL_TOKEN_LEGACY' as const;

/** Resume audit records cannot authorize another playbook execution. */
export const E_APPROVAL_RESUME_TRACE = 'E_APPROVAL_RESUME_TRACE' as const;

/** The gate was asked, or approved, on another computer (T16404). */
export const E_APPROVAL_NOT_LOCAL = 'E_APPROVAL_NOT_LOCAL' as const;

/** The stored form of a current token: its hash, then this computer's mark once approved here. */
const STORED_GATE = /^(v2-sha256:[0-9a-f]{64})(?::|$)/;

/**
 * Refuse legacy gates and resume traces as approval or execution authority.
 * Rejection can clear a legacy gate or trace without authorizing execution.
 *
 * @param token - The `token` value of a stored approval gate.
 * @param decision - Rejection may clear any old pending gate or resume trace.
 * @throws A {@link CleoError} naming how to re-request a gate or clear a trace.
 * @remarks This version check follows exact-token lookup; it does not grant caller authority.
 * @example
 * ```typescript
 * assertCurrentApprovalToken(approval.token, 'approved');
 * ```
 */
export function assertCurrentApprovalToken(
  token: string,
  decision?: Exclude<PlaybookApprovalStatus, 'pending'>,
): void {
  if (decision === 'rejected' || STORED_GATE.test(token)) return;
  if (token.startsWith('resume:')) {
    // @sync-invariant none:input-shape resume audit records cannot authorize a gate decision or execution
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      'This row is a resume audit trace, not an approval gate.',
      {
        codeName: E_APPROVAL_RESUME_TRACE,
        fix: 'The owner can clear a pending resume trace with cleo orchestrate reject <approvalId> --reason "clear resume trace". Resolved traces need no action and cannot resume a playbook.',
      },
    );
  }
  // @sync-invariant none:input-shape legacy approval tokens cannot authorize execution
  throw new CleoError(ExitCode.VALIDATION_ERROR, 'This gate uses a legacy approval token.', {
    codeName: E_APPROVAL_TOKEN_LEGACY,
    fix: 'The owner can clear a pending legacy gate with cleo orchestrate reject <approvalId> --reason "clear legacy gate". Request a fresh gate with cleo playbook run <name> after reviewing the earlier steps that will rerun.',
  });
}

/**
 * Resolve the HMAC secret for resume-token generation.
 *
 * @param env - Override env source (defaults to `process.env`). Used in tests.
 * @returns The configured secret, or a purpose-bound installation secret.
 */
export function getPlaybookSecret(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env['CLEO_PLAYBOOK_SECRET']?.trim() ||
    deriveInstallationKey('playbook-approval', { cleoHome: env['CLEO_HOME'] }).toString('hex')
  );
}

/**
 * Generate a versioned, deterministic HMAC-SHA256 resume token.
 *
 * The token is derived from `HMAC(secret, "runId:nodeId:canonicalBindings")`
 * and truncated to 32 hex chars (128 bits). Determinism is an intentional
 * design choice: the same (runId, nodeId, bindings, secret) tuple always
 * produces the same token, preventing duplicate gates for the same step.
 *
 * @param runId - Playbook run identifier.
 * @param nodeId - Node identifier within the run graph.
 * @param bindings - Current runtime bindings (canonicalized via sorted-keys JSON).
 * @param secret - HMAC secret (defaults to {@link getPlaybookSecret}).
 * @returns `v2:` followed by 32 lowercase hex characters.
 */
export function generateResumeToken(
  runId: string,
  nodeId: string,
  bindings: Record<string, unknown>,
  secret: string = getPlaybookSecret(),
): string {
  // Canonicalize bindings via sorted-keys JSON for determinism, from the values
  // the run row keeps, so the token can be computed again from it (T16404).
  const kept = JSON.parse(JSON.stringify(bindings)) as Record<string, unknown>;
  const canonical = JSON.stringify(kept, Object.keys(kept).sort());
  const payload = `${runId}:${nodeId}:${canonical}`;
  return `v2:${createHmac('sha256', secret).update(payload).digest('hex').slice(0, TOKEN_LENGTH)}`;
}

/**
 * Input for {@link createApprovalGate}.
 */
export interface CreateApprovalGateInput {
  /** Run identifier (FK to `tasks_playbook_runs.run_id`). */
  runId: string;
  /** Node identifier within the run graph. */
  nodeId: string;
  /** Runtime bindings at gate creation time. */
  bindings: Record<string, unknown>;
  /** If true, gate is created pre-approved (policy auto-pass). Default false. */
  autoPassed?: boolean;
  /** Optional approver identity (required if `autoPassed=true` recorded by policy). */
  approver?: string;
  /** Optional human-readable reason (policy name, approval note, etc.). */
  reason?: string;
  /** Override secret for token generation. Defaults to env-resolved secret. */
  secret?: string;
}

/**
 * Narrow a raw status string to {@link PlaybookApprovalStatus}, guarding
 * against unexpected DB values that would otherwise poison downstream types.
 *
 * @internal
 */
function narrowStatus(s: string): PlaybookApprovalStatus {
  if (s === 'pending' || s === 'approved' || s === 'rejected') return s;
  throw new Error(`invariant: unknown tasks_playbook_approvals.status '${s}'`);
}

/**
 * Read a required string column from a raw sqlite row.
 *
 * @internal
 */
function readString(row: Record<string, unknown>, key: string): string {
  const v = row[key];
  if (typeof v !== 'string') {
    throw new Error(`invariant: expected string for column ${key}, got ${typeof v}`);
  }
  return v;
}

/**
 * Read a required integer column from a raw sqlite row.
 *
 * @internal
 */
function readInt(row: Record<string, unknown>, key: string): number {
  const v = row[key];
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  throw new Error(`invariant: expected integer for column ${key}, got ${typeof v}`);
}

/**
 * Read an optional string column. Returns `undefined` for both `null`
 * (SQL NULL) and missing keys.
 *
 * @internal
 */
function readOptionalString(row: Record<string, unknown>, key: string): string | undefined {
  const v = row[key];
  if (v === null || v === undefined) return undefined;
  if (typeof v !== 'string') {
    throw new Error(`invariant: expected string|null for column ${key}, got ${typeof v}`);
  }
  return v;
}

/**
 * Map a raw `tasks_playbook_approvals` row to the camelCase {@link PlaybookApproval}
 * contract shape. Validates types, converts the `auto_passed` 0/1 integer to
 * a boolean, and strips nullable fields rather than emitting `null`.
 *
 * @internal
 */
function rowToApproval(row: Record<string, unknown>): PlaybookApproval {
  const approval: PlaybookApproval = {
    approvalId: readString(row, 'approval_id'),
    runId: readString(row, 'run_id'),
    nodeId: readString(row, 'node_id'),
    token: readString(row, 'token'),
    requestedAt: readString(row, 'requested_at'),
    status: narrowStatus(readString(row, 'status')),
    autoPassed: readInt(row, 'auto_passed') === 1,
  };
  const approvedAt = readOptionalString(row, 'approved_at');
  const approver = readOptionalString(row, 'approver');
  const reason = readOptionalString(row, 'reason');
  if (approvedAt !== undefined) approval.approvedAt = approvedAt;
  if (approver !== undefined) approval.approver = approver;
  if (reason !== undefined) approval.reason = reason;
  return approval;
}

/**
 * The row a token belongs to. The stored form of a token is not a token. An old
 * gate or a receipt is also found by its approval id, since its token is no
 * longer shown and neither can authorize a run (T16404).
 *
 * @internal
 */
export function findApprovalRow(
  db: DatabaseSync,
  token: string,
): Record<string, unknown> | undefined {
  const stored = storedApprovalToken(token);
  const row =
    stored === token
      ? undefined
      : db
          .prepare(
            `SELECT * FROM tasks_playbook_approvals
              WHERE token = ? OR substr(token, 1, length(?) + 1) = ? || ':'`,
          )
          .get(stored, stored, stored);
  return (row ??
    db
      .prepare(
        `SELECT * FROM tasks_playbook_approvals
          WHERE approval_id = ? AND token NOT LIKE 'v2-sha256:%'`,
      )
      .get(token)) as Record<string, unknown> | undefined;
}

/**
 * The hash part of a current gate's stored token.
 *
 * @internal
 */
export function gateTokenHash(approval: Pick<PlaybookApproval, 'token'>): string {
  return STORED_GATE.exec(approval.token)?.[1] ?? approval.token;
}

/** The stored token of a gate this installation approved. */
function approvedToken(approvalId: string, hash: string, secret: string): string {
  const mark = createHmac('sha256', secret).update(`approved:${approvalId}:${hash}`).digest('hex');
  return `${hash}:${mark.slice(0, TOKEN_LENGTH)}`;
}

/**
 * Whether the gate was approved on this computer. An approval that arrived by
 * sync is not, and never continues a run (T16404).
 *
 * @param approval - The stored gate.
 * @param secret - HMAC secret (defaults to {@link getPlaybookSecret}).
 * @returns True only for an approval {@link approveGate} recorded with this secret.
 */
export function isApprovedHere(
  approval: PlaybookApproval,
  secret: string = getPlaybookSecret(),
): boolean {
  return (
    approval.status === 'approved' &&
    approval.token === approvedToken(approval.approvalId, gateTokenHash(approval), secret)
  );
}

/**
 * The token of a gate this computer asked for, computed again from its run.
 *
 * @param db - Open sqlite handle.
 * @param approval - The stored gate.
 * @param secret - HMAC secret (defaults to {@link getPlaybookSecret}).
 * @returns The token, or null for a gate of another computer, an old gate or a receipt.
 */
export function revealApprovalToken(
  db: DatabaseSync,
  approval: PlaybookApproval,
  secret: string = getPlaybookSecret(),
): string | null {
  const run = db
    .prepare('SELECT bindings FROM tasks_playbook_runs WHERE run_id = ? AND json_valid(bindings)')
    .get(approval.runId) as { bindings: string } | undefined;
  if (run === undefined) return null;
  const bindings = JSON.parse(run.bindings) as Record<string, unknown>;
  const token = generateResumeToken(approval.runId, approval.nodeId, bindings, secret);
  return storedApprovalToken(token) === gateTokenHash(approval) ? token : null;
}

/**
 * Create an HITL approval gate row in `tasks_playbook_approvals`.
 *
 * If `autoPassed` is true, the gate is written with `status='approved'`
 * and `auto_passed=1` — used by the policy engine to short-circuit gates
 * that match auto-pass rules. Otherwise status is `'pending'` and the
 * runtime blocks until {@link approveGate} or {@link rejectGate} is called.
 *
 * @param db - Open `node:sqlite` handle with the T889 migration applied.
 * @param input - Gate parameters.
 * @returns The inserted {@link PlaybookApproval} with its token, which the row does not hold.
 */
export function createApprovalGate(
  db: DatabaseSync,
  input: CreateApprovalGateInput,
): PlaybookApproval {
  const secret = input.secret ?? getPlaybookSecret();
  const token = generateResumeToken(input.runId, input.nodeId, input.bindings, secret);
  const hash = storedApprovalToken(token);
  const approvalId = randomUUID();
  const autoPassed = input.autoPassed ?? false;
  const status: PlaybookApprovalStatus = autoPassed ? 'approved' : 'pending';
  const stmt = db.prepare(`
    INSERT INTO tasks_playbook_approvals
      (approval_id, run_id, node_id, token, status, auto_passed, approver, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    approvalId,
    input.runId,
    input.nodeId,
    autoPassed ? approvedToken(approvalId, hash, secret) : hash,
    status,
    autoPassed ? 1 : 0,
    input.approver ?? null,
    input.reason ?? null,
  );
  const row = db
    .prepare('SELECT * FROM tasks_playbook_approvals WHERE approval_id = ?')
    .get(approvalId) as Record<string, unknown> | undefined;
  if (row === undefined) {
    throw new Error(
      `${E_APPROVAL_NOT_FOUND}: insert did not round-trip (approval_id=${approvalId})`,
    );
  }
  return { ...rowToApproval(row), token };
}

/**
 * Transition an approval gate to `approved` state.
 *
 * @param db - Open sqlite handle.
 * @param token - The resume token returned from {@link createApprovalGate}.
 * @param approver - Identity of the approver (agent id, user email, etc.).
 * @param reason - Optional justification note.
 * @param secret - HMAC secret (defaults to {@link getPlaybookSecret}).
 * @returns The updated {@link PlaybookApproval} record, with the token's stored form.
 * @throws Error with `E_APPROVAL_NOT_FOUND` code if no gate matches the token.
 * @throws Error with `E_APPROVAL_ALREADY_DECIDED` code if the gate is not pending. An approval
 *   given on another computer is not a decision here: approving it again confirms it.
 * @throws A {@link CleoError} `E_APPROVAL_NOT_LOCAL` if another computer asked for the gate.
 */
export function approveGate(
  db: DatabaseSync,
  token: string,
  approver: string,
  reason?: string,
  secret?: string,
): PlaybookApproval {
  return transitionGate(db, token, 'approved', approver, reason, secret);
}

/**
 * Transition an approval gate to `rejected` state. Same semantics as
 * {@link approveGate} but records a rejection — runtime will halt the run.
 *
 * @param db - Open sqlite handle.
 * @param token - The resume token.
 * @param approver - Identity of the rejector.
 * @param reason - Optional justification.
 * @returns The updated {@link PlaybookApproval} record.
 * @throws Error with `E_APPROVAL_NOT_FOUND` if the token is unknown.
 * @throws Error with `E_APPROVAL_ALREADY_DECIDED` if the gate is not pending.
 */
export function rejectGate(
  db: DatabaseSync,
  token: string,
  approver: string,
  reason?: string,
): PlaybookApproval {
  return transitionGate(db, token, 'rejected', approver, reason);
}

/**
 * Internal shared transition logic for approve/reject. Performs row lookup,
 * state validation, update, and round-trip fetch in a single atomic flow.
 *
 * @internal
 */
function transitionGate(
  db: DatabaseSync,
  token: string,
  next: Exclude<PlaybookApprovalStatus, 'pending'>,
  approver: string,
  reason?: string,
  secret?: string,
): PlaybookApproval {
  const existing = findApprovalRow(db, token);
  if (existing === undefined) {
    throw new Error(`${E_APPROVAL_NOT_FOUND}: no approval gate for token`);
  }
  const gate = rowToApproval(existing);
  assertCurrentApprovalToken(gate.token, next);
  const confirms =
    next === 'approved' && gate.status === 'approved' && !isApprovedHere(gate, secret);
  if (gate.status !== 'pending' && !confirms) {
    throw new Error(
      `${E_APPROVAL_ALREADY_DECIDED}: gate ${gate.approvalId} is already ${gate.status}`,
    );
  }
  let stored = gate.token;
  if (next === 'approved') {
    const key = secret ?? getPlaybookSecret();
    if (revealApprovalToken(db, gate, key) === null) {
      // @sync-invariant none:local-only the mark that lets a run continue is made only where the gate was asked
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `Gate ${gate.approvalId} was asked on another computer.`,
        {
          codeName: E_APPROVAL_NOT_LOCAL,
          fix: 'Approve it on the computer that runs the playbook, with the same CLEO_PLAYBOOK_SECRET if one was set, or request a fresh gate here with cleo playbook run <name>.',
        },
      );
    }
    stored = approvedToken(gate.approvalId, gateTokenHash(gate), key);
  }
  db.prepare(
    `UPDATE tasks_playbook_approvals
       SET status = ?, approved_at = datetime('now'), approver = ?, reason = ?, token = ?
     WHERE approval_id = ?`,
  ).run(next, approver, reason ?? null, stored, gate.approvalId);
  const row = db
    .prepare('SELECT * FROM tasks_playbook_approvals WHERE approval_id = ?')
    .get(gate.approvalId) as Record<string, unknown> | undefined;
  if (row === undefined) {
    // Unreachable: UPDATE just succeeded on this row.
    throw new Error(`${E_APPROVAL_NOT_FOUND}: gate ${gate.approvalId} vanished after update`);
  }
  return rowToApproval(row);
}

/**
 * List all gates that are still awaiting a decision, oldest first.
 *
 * @param db - Open sqlite handle.
 * @returns Pending {@link PlaybookApproval} records ordered by `requested_at`, each with its
 *   token's stored form ({@link revealApprovalToken} gives the token).
 */
export function getPendingApprovals(db: DatabaseSync): PlaybookApproval[] {
  const rows = db
    .prepare(
      `SELECT * FROM tasks_playbook_approvals
        WHERE status = 'pending'
        ORDER BY requested_at ASC, approval_id ASC`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map(rowToApproval);
}
