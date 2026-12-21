/**
 * `cleo config set evidence.overrideCapPerSession <n>` — the owner-only path
 * (T13787). The value is sealed by core's `setOwnerOverrideCap`, never written
 * to config.json; without a TTY and the bound session's owner-auth password
 * core refuses and audits the attempt.
 *
 * @task T13787
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { cliError, cliOutput } from '../renderers/index.js';
import { readOwnerPassword } from './owner-password.js';

/**
 * The bound session with its owner-auth verifier, and the password when an
 * owner can answer. Shared by owner-only commands (T13787, T14141).
 *
 * @param purpose - What the password is asked for (shown in the prompt).
 * @returns Core, the project root, and the caller to pass to an owner check.
 */
export async function ownerCaller(purpose: string) {
  const [core, { getProjectRoot }] = await Promise.all([
    import('@cleocode/core/internal'),
    import('@cleocode/core/project-scope'),
  ]);
  const root = getProjectRoot();
  const sessionId = await core.resolveBoundSessionId(root);
  const auth = sessionId ? await core.getSessionOwnerAuth(sessionId, root) : null;
  // A bare --owner mark has no password to check; only an --owner-auth verifier does.
  const canAsk = Boolean(
    process.stdin.isTTY &&
      process.stderr.isTTY &&
      auth?.token &&
      auth.token !== core.OWNER_SESSION_MARK,
  );
  const password = canAsk ? ((await readOwnerPassword(purpose, 'config')) ?? '') : '';
  const session = sessionId
    ? { id: sessionId, name: auth?.name ?? null, token: auth?.token ?? null }
    : null;
  return { core, root, caller: { password, session } };
}

/**
 * `cleo config owner-enroll [--reset]`: enroll this project's owner key
 * (T13787), explicitly — never as a side effect of a set.
 *
 * @param reset - Replace an existing enrollment (audited).
 * @param confirm - Confirm an enrollment that replaced another without proof
 *   of the previous owner (clears the doctor FAIL; audited).
 * @task T13787
 */
export async function runOwnerEnroll(reset: boolean, confirm = false): Promise<void> {
  const { core, root, caller } = await ownerCaller('owner enrollment');
  const result = confirm
    ? await core.confirmOwnerEnrollment(root, caller)
    : await core.enrollOwner(root, caller, { reset });
  if (!result.ok) {
    cliError(
      result.message,
      ExitCode.GENERAL_ERROR,
      { name: result.code },
      { operation: 'config.owner-enroll' },
    );
    process.exit(ExitCode.GENERAL_ERROR);
    return;
  }
  cliOutput(
    {
      fingerprint: result.fingerprint,
      reset: result.reset,
      ...(result.unconfirmed ? { unconfirmed: true } : {}),
      ...(result.notice ? { notice: result.notice } : {}),
      file: '.cleo/owner-settings.json',
      next: 'Commit .cleo/owner-settings.json to the default branch so owner-authority checks accept this key.',
    },
    { command: 'config-owner-enroll', operation: 'config.owner-enroll' },
  );
}

/** Flags of `cleo config owner-approve`. */
export interface OwnerApproveArgs {
  tasks?: string;
  gates?: string;
  expires?: string;
  reason?: string;
  list?: boolean;
}

/**
 * `cleo config owner-approve`: list approvals, or sign one covering a list of
 * tasks and gates that a lead session redeems per task (T14928).
 *
 * @param args - The parsed flags.
 * @task T14928
 */
export async function runOwnerApprove(args: OwnerApproveArgs): Promise<void> {
  const meta = { command: 'config-owner-approve', operation: 'config.owner-approve' };
  if (args.list) {
    const [core, { getProjectRoot }] = await Promise.all([
      import('@cleocode/core/internal'),
      import('@cleocode/core/project-scope'),
    ]);
    cliOutput({ approvals: await core.listOwnerApprovals(getProjectRoot()) }, meta);
    return;
  }
  if (!args.tasks || !args.gates || !args.expires || !args.reason) {
    cliError(
      'Sign with --tasks <T1,T2> --gates <gate,gate> --expires <30m|24h|7d> --reason <why>, or use --list',
      ExitCode.VALIDATION_ERROR,
      { name: 'E_VALIDATION' },
      { operation: meta.operation },
    );
    process.exit(ExitCode.VALIDATION_ERROR);
    return;
  }
  const { core, root, caller } = await ownerCaller('owner approval');
  const result = await core.grantOwnerApproval(root, {
    ...caller,
    tasks: args.tasks.split(','),
    gates: args.gates.split(','),
    expires: args.expires,
    reason: args.reason,
  });
  if (!result.ok) {
    const exit =
      result.code === 'E_VALIDATION' ? ExitCode.VALIDATION_ERROR : ExitCode.GENERAL_ERROR;
    cliError(result.message, exit, { name: result.code }, { operation: meta.operation });
    process.exit(exit);
    return;
  }
  cliOutput(
    {
      approval: result.approval,
      redeem: `CLEO_OWNER_APPROVAL=${result.approval.id} cleo verify <task> --gate <gate> --evidence "<atoms>"`,
    },
    meta,
  );
}

/**
 * Set the owner override cap from the CLI, prompting for the owner-auth
 * password only where an owner can answer (a TTY and an owner-auth session).
 *
 * @param rawValue - The value as typed.
 * @task T13787
 */
export async function runOwnerOverrideCapSet(rawValue: string): Promise<void> {
  const { core, root, caller } = await ownerCaller('evidence.overrideCapPerSession');
  const result = await core.setOwnerOverrideCap(root, { ...caller, value: Number(rawValue) });
  if (!result.ok) {
    const exit =
      result.code === 'E_VALIDATION' ? ExitCode.VALIDATION_ERROR : ExitCode.GENERAL_ERROR;
    cliError(result.message, exit, { name: result.code }, { operation: 'config.set' });
    process.exit(exit);
    return;
  }
  cliOutput(
    {
      scope: 'project',
      key: core.OVERRIDE_CAP_SETTING,
      value: result.value,
      previous: result.previous,
      clamped: result.clamped,
      sealed: true,
    },
    { command: 'config-set', operation: 'config.set' },
  );
}

/**
 * `cleo config set review.workers.counted <true|false>` — the owner-only path
 * (T14403). Sealed by core's `setOwnerReviewWorkersCounted`, never written to
 * config.json; an agent session (no TTY, no owner-auth password) is refused
 * and the attempt audited.
 *
 * @param rawValue - The value as typed (`true` or `false`).
 * @task T14403
 */
export async function runOwnerReviewWorkersCountedSet(rawValue: string): Promise<void> {
  const raw = rawValue.trim().toLowerCase();
  if (raw !== 'true' && raw !== 'false') {
    cliError(
      `review.workers.counted takes true or false (got "${rawValue}")`,
      ExitCode.VALIDATION_ERROR,
      { name: 'E_VALIDATION' },
      { operation: 'config.set' },
    );
    process.exit(ExitCode.VALIDATION_ERROR);
    return;
  }
  const { core, root, caller } = await ownerCaller('review.workers.counted');
  const result = await core.setOwnerReviewWorkersCounted(root, {
    ...caller,
    value: raw === 'true',
  });
  if (!result.ok) {
    cliError(
      result.message,
      ExitCode.GENERAL_ERROR,
      { name: result.code },
      { operation: 'config.set' },
    );
    process.exit(ExitCode.GENERAL_ERROR);
    return;
  }
  cliOutput(
    {
      scope: 'project',
      key: core.REVIEW_WORKERS_COUNTED_KEY,
      value: result.value,
      previous: result.previous,
      sealed: true,
    },
    { command: 'config-set', operation: 'config.set' },
  );
}
