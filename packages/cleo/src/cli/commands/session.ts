/**
 * CLI session command group — manage work sessions.
 *
 * Exposes all session operations as native citty subcommands:
 *
 *   cleo session start            — start a new session
 *   cleo session end / stop       — end the current session
 *   cleo session handoff          — show handoff data from most recent ended session
 *   cleo session status           — show current session status
 *   cleo session board            — read the project board without recovering sessions
 *   cleo session resume           — resume an existing session
 *   cleo session find             — find sessions (lightweight discovery)
 *   cleo session list             — list sessions
 *   cleo session gc               — garbage collect old sessions
 *   cleo session show             — show full details for a session
 *   cleo session context-drift    — detect context drift in the current session
 *   cleo session suspend          — suspend an active session
 *   cleo session record-assumption— record an assumption made during the session
 *   cleo session record-decision  — record a decision made during the session
 *   cleo session decision-log     — show decisions recorded in a session
 *   cleo session job add|list|hold|release|remove — register jobs and control restart guidance
 *   cleo session directive add|replace|retire|list — standing directives every lead read shows
 *
 * @task T4463
 * @epic T4454
 */

import type {
  SessionContinuation,
  SessionEndResult,
  SessionHandoffShowResult,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { HandoffData } from '@cleocode/core/sessions/handoff.js';
import { defineCommand, showUsage } from 'citty';
import {
  dispatchFromCli,
  dispatchRaw,
  handleRawError,
  lookupCliSession,
} from '../../dispatch/adapters/cli.js';
import { allowsCompactProjection } from '../field-context.js';
import { negatedFlag } from '../lib/negated-flag.js';
import { cliError, cliOutput } from '../renderers/index.js';

/** cleo session start — start a new session */
const startCommand = defineCommand({
  meta: { name: 'start', description: 'Start a new session' },
  args: {
    scope: {
      type: 'string',
      description: 'Session scope (epic:T### or global). Default: global',
    },
    name: {
      type: 'string',
      description: 'Session name. Default: the --agent handle, then a generated name',
    },
    note: {
      type: 'string',
      description: 'Note recorded on the session when it starts',
    },
    'auto-start': {
      type: 'boolean',
      description: 'Auto-start on first available task',
    },
    'auto-focus': {
      type: 'boolean',
      description: 'Auto-focus on first available task (alias for --auto-start)',
    },
    focus: {
      type: 'string',
      description: 'Set initial task to work on (alias for --start-task)',
    },
    'start-task': {
      type: 'string',
      description: 'Set initial task to work on',
    },
    agent: {
      type: 'string',
      description: 'Agent identifier',
    },
    grade: {
      type: 'boolean',
      description: 'Enable full query+mutation audit logging for behavioral grading',
    },
    briefing: {
      type: 'boolean',
      description:
        'Embed the briefing and the previous session handoff in the result (default: the session record only; run cleo briefing)',
    },
    'owner-auth': {
      type: 'boolean',
      description:
        'Prompt for a password and store an owner-auth verifier, used by `cleo config owner-enroll` and the override cap setting (T1118, T13787)',
    },
    owner: {
      type: 'boolean',
      description:
        'Mark this session as the owner (T13790): only it may use CLEO_OWNER_OVERRIDE. No password; refused without an interactive terminal or with CLEO_AGENT_ROLE set',
    },
  },
  async run({ args }) {
    // T13790: the password-free owner mark, interactive only; never from env.
    let ownerMark = false;
    if (args.owner) {
      const { ownerMarkRefusal } = await import('@cleocode/core/internal');
      const refusal = ownerMarkRefusal();
      if (refusal) {
        cliError(
          refusal,
          ExitCode.GENERAL_ERROR,
          { name: 'E_OVERRIDE_NOT_OWNER' },
          { operation: 'session.start' },
        );
        process.exit(ExitCode.GENERAL_ERROR);
      }
      ownerMark = true;
    }
    // T1118 L4a — if --owner-auth is set, prompt for a password and derive the HMAC token.
    let ownerAuthToken: string | null | undefined;
    if (args['owner-auth']) {
      ownerAuthToken = await promptOwnerAuthPassword(args.name ?? args.agent ?? 'session');
      if (!ownerAuthToken) {
        cliError(
          '--owner-auth: password prompt cancelled.',
          ExitCode.GENERAL_ERROR,
          { name: 'E_PROMPT_CANCELLED' },
          { operation: 'session.start' },
        );
        process.exit(ExitCode.GENERAL_ERROR);
      }
    }

    await dispatchFromCli(
      'mutate',
      'session',
      'start',
      {
        scope: args.scope,
        name: args.name,
        note: args.note as string | undefined,
        autoStart: (args['auto-start'] || args['auto-focus']) as boolean | undefined,
        // CLI-level alias normalization: --focus and --start-task both map to startTask (ADR-057 D2)
        startTask: (args['start-task'] ?? args.focus) as string | undefined,
        grade: args.grade as boolean | undefined,
        ownerAuthToken: await ownerSessionToken(ownerMark, ownerAuthToken ?? null),
        // T9975: per-agent handle for multi-agent isolation
        agentHandle: args.agent as string | undefined,
        // T15046: the briefing is opt-in; the default result is the session record
        briefing: args.briefing === true,
      },
      { command: 'session', operation: 'session.start' },
    );
  },
});

/**
 * The stored owner credential: the owner mark (`--owner`), the `--owner-auth`
 * verifier, or both as `<mark>|<verifier>` (T13790).
 */
async function ownerSessionToken(
  mark: boolean,
  verifier: string | null,
): Promise<string | undefined> {
  if (!mark) return verifier ?? undefined;
  const { OWNER_SESSION_MARK } = await import('@cleocode/core/internal');
  return verifier ? `${OWNER_SESSION_MARK}|${verifier}` : OWNER_SESSION_MARK;
}

/**
 * Prompt the owner for a password via TTY readline and derive the stored
 * owner-auth verifier (scrypt, T13787).
 *
 * @param sessionName - Session name used for display purposes.
 * @returns The verifier, or null if the user cancelled.
 *
 * @task T1118
 * @task T1123
 * @task T13787
 */
async function promptOwnerAuthPassword(sessionName: string): Promise<string | null> {
  const { readOwnerPassword } = await import('../lib/owner-password.js');
  const password = await readOwnerPassword(`session "${sessionName}"`, 'session.start');
  if (!password) return null;
  // T13787: a slow scrypt verifier, not the bare HMAC token (offline brute force).
  const { createOwnerAuthVerifier } = await import('@cleocode/core/internal');
  return createOwnerAuthVerifier(password);
}

/**
 * The structured continuation (T14959) from `cleo session end` argv: every
 * value of each repeatable flag, since the parser keeps only the last one.
 *
 * @param rawArgs - The command's raw argv.
 * @returns The lists given; core trims, de-duplicates and bounds them.
 */
async function continuationFromArgv(
  rawArgs: readonly string[],
): Promise<Partial<SessionContinuation>> {
  const { readFlags } = await import('../repeated-flags.js');
  const read = (name: string, single = false) => {
    const { values, count } = readFlags(rawArgs, name);
    const blank = name !== 'note' && name !== 'next-action' && values.some((v) => !v.trim());
    if (count !== values.length || (single && count > 1) || blank) {
      cliError(
        `Provide --${name}${single ? ' once' : ''} with a value or omit it.`,
        ExitCode.INVALID_INPUT,
        { name: 'E_INVALID_INPUT', fix: 'Check cleo session end --help before retrying.' },
        { operation: 'session.end' },
      );
      process.exit(ExitCode.INVALID_INPUT);
    }
    return values;
  };
  for (const name of ['session', 'note', 'emit-markdown', 'stale']) read(name, true);
  return {
    changedWork: read('changed'),
    nextActions: read('next-action'),
    blockers: read('blocker'),
    branches: read('branch'),
    worktrees: read('worktree'),
    prHeads: read('pr-head'),
    refs: read('ref'),
  };
}

/** cleo session end — end the current session */
const endCommand = defineCommand({
  meta: { name: 'end', description: 'End the current session' },
  args: {
    session: {
      type: 'string',
      description: 'Specific session ID to stop',
    },
    note: {
      type: 'string',
      description: 'Stop note',
    },
    'next-action': {
      type: 'string',
      description:
        'Suggested next action (500 characters per step). Repeat to record the steps in order. The first nonblank step is the handoff hint.',
    },
    changed: {
      type: 'string',
      description: 'Structured continuation (T14959): work changed in the session; repeatable',
    },
    blocker: {
      type: 'string',
      description: 'Structured continuation: what stops progress; repeatable',
    },
    branch: {
      type: 'string',
      description: 'Structured continuation: a branch holding the work; repeatable',
    },
    worktree: {
      type: 'string',
      description: 'Structured continuation: a worktree path holding the work; repeatable',
    },
    'pr-head': {
      type: 'string',
      description: 'Structured continuation: a PR head such as #123@abc1234; repeatable',
    },
    ref: {
      type: 'string',
      description:
        'Structured continuation: a decision, evidence or doc reference (D123, commit:abc1234, doc:<slug>); repeatable',
    },
    'emit-markdown': {
      type: 'string',
      description:
        'Optional path to write a derived markdown VIEW of the handoff (one-way; never read back by CLEO). Source of truth remains tasks.db + brain.db. Use `cleo briefing` to resume context. (T1593)',
    },
    stale: {
      type: 'string',
      description:
        'Bulk-end every active session idle longer than this age (7d, 12h, 30m) instead of your own; records are kept, never deleted. Keeps (with its reason) your session (caller), one holding a live claim (live-claim), one a live worker or agent lease runs (live-agent), one with an unreleased Orca dispatch (orca-custody), one whose bound harness or shell process still runs (live-harness), and one whose terminal binding records no process to check, such as a Claude Code or Codex session id (liveness-unknown). Dry run unless --apply (T14708)',
    },
    'dry-run': {
      type: 'boolean',
      description:
        'With --stale: list the sessions that would be ended and write nothing (default)',
    },
    apply: {
      type: 'boolean',
      description: 'With --stale: end the listed sessions, with one backup for the whole batch',
    },
  },
  async run({ args, rawArgs }) {
    const emitMarkdownPath = args['emit-markdown'];
    const continuation = await continuationFromArgv(rawArgs ?? []);
    if (args.stale !== undefined || args.apply || args['dry-run']) {
      if (
        args.stale === undefined ||
        (args.apply && args['dry-run']) ||
        args.session !== undefined ||
        args.note !== undefined ||
        emitMarkdownPath !== undefined ||
        Object.values(continuation).some((values) => values.length)
      ) {
        cliError(
          'Bulk session end accepts only --stale <age> with either --dry-run or --apply. Save individual handoffs separately.',
          ExitCode.INVALID_INPUT,
          { name: 'E_INVALID_INPUT', fix: 'cleo session end --stale 7d --dry-run' },
          { operation: 'session.end' },
        );
        process.exit(ExitCode.INVALID_INPUT);
      }
      await dispatchFromCli(
        'mutate',
        'session',
        'end',
        { stale: args.stale, ...(args.apply ? { apply: true } : {}) },
        { command: 'session', operation: 'session.end' },
      );
      return;
    }
    // Citty keeps the last flag. Follow the written order, preserving an explicit empty hint.
    const firstAction = continuation.nextActions?.find((value) => value.trim())?.trim();
    const endParams = {
      note: args.note as string | undefined,
      nextAction: firstAction ?? (args['next-action'] as string | undefined),
      continuation,
      // T12500: an unbound terminal names its target explicitly.
      ...(args.session ? { sessionId: args.session as string } : {}),
    };

    if (emitMarkdownPath) {
      // Capture the dispatch result so we can render the persisted handoff
      // to disk after the session is ended. Markdown is a derived view —
      // never re-ingested by CLEO. (T1593)
      const response = await dispatchRaw('mutate', 'session', 'end', endParams);

      if (!response.success) {
        handleRawError(response, { command: 'session end', operation: 'session.end' });
      }

      const sessionId = (response.data as SessionEndResult | undefined)?.sessionId;
      try {
        if (!sessionId) throw new Error('Missing session ID in the end receipt');
        // Read the exact writer before CLI projection can shorten the debrief.
        const { sessionDebriefShow, getProjectRoot, emitHandoffMarkdown } = await import(
          '@cleocode/core/internal'
        );
        const saved = await sessionDebriefShow(getProjectRoot(), sessionId);
        if (!saved.success) throw new Error(saved.error.message);
        if (
          !saved.data?.handoff ||
          ('sessionId' in saved.data && saved.data.sessionId !== sessionId)
        ) {
          throw new Error('Missing or mismatched saved handoff');
        }
        await emitHandoffMarkdown(emitMarkdownPath, saved.data.handoff as HandoffData, {
          sessionId,
        });
      } catch (err) {
        cliError(
          `Session end succeeded but Markdown export failed. ${err instanceof Error ? err.message : String(err)}`,
          ExitCode.GENERAL_ERROR,
          {
            name: 'E_EXPORT_FAILED',
            retryable: false,
            fix: `Do not repeat session end. Run cleo session show ${sessionId ?? '<id>'} --include debrief --full`,
          },
          { operation: 'session.end' },
          { data: response.data },
        );
        process.exit(ExitCode.GENERAL_ERROR);
      }

      cliOutput(response.data ?? {}, { command: 'session', operation: 'session.end' });
      return;
    }

    await dispatchFromCli('mutate', 'session', 'end', endParams, {
      command: 'session',
      operation: 'session.end',
    });
  },
});

/** cleo session handoff — show handoff data from the most recent ended session */
const handoffCommand = defineCommand({
  meta: { name: 'handoff', description: 'Show handoff data from the most recent ended session' },
  args: {
    scope: {
      type: 'string',
      description: 'Filter by scope (epic:T### or global)',
    },
  },
  async run({ args }) {
    const scope = args.scope as string | undefined;

    const response = await dispatchRaw('query', 'session', 'handoff.show', {
      scope,
    });

    if (!response.success) {
      handleRawError(response, { command: 'session handoff', operation: 'session.handoff.show' });
    }

    const data = response.data as SessionHandoffShowResult | null;

    if (!data?.handoff) {
      cliOutput(
        { handoff: null },
        {
          command: 'session handoff',
          message: 'No handoff data available',
          operation: 'session.handoff.show',
        },
      );
      process.exit(ExitCode.NO_DATA);
      return;
    }

    const { sessionId } = data;
    const handoff = data.handoff as HandoffData;

    // Format the handoff data for display
    const formattedHandoff = {
      sessionId,
      claimedTaskIdsAtEnd: handoff.claimedTaskIdsAtEnd,
      continuation: handoff.continuation ?? null,
      lastTask: handoff.lastTask ?? 'None',
      tasksCompleted: handoff.tasksCompleted ?? [],
      tasksCreated: handoff.tasksCreated ?? [],
      decisionsRecorded: handoff.decisionsRecorded ?? 0,
      nextSuggested: handoff.nextSuggested ?? [],
      openBlockers: handoff.openBlockers ?? [],
      openBugs: handoff.openBugs ?? [],
      // GH #1277 — mirrors computeHandoff: `null` is a recorded answer, an
      // absent key is not. Kept in step with packages/core/src/sessions/handoff.ts.
      note: handoff.note ?? null,
      noteChars: handoff.noteChars ?? (typeof handoff.note === 'string' ? handoff.note.length : 0),
      nextAction: handoff.nextAction ?? null,
      nextActionTruncation: handoff.nextActionTruncation,
      ...(handoff.nextAction || handoff.continuation?.nextActions?.length
        ? { actionPrStatus: 'unknown' }
        : {}),
      nextActionChars:
        handoff.nextActionChars ??
        (typeof handoff.nextAction === 'string' ? handoff.nextAction.length : 0),
    };

    cliOutput(
      { handoff: formattedHandoff },
      { command: 'session handoff', operation: 'session.handoff.show' },
    );
  },
});

/** cleo session status — inspect a session without rebinding. */
const statusCommand = defineCommand({
  meta: { name: 'status', description: 'Show current or selected session status' },
  args: {
    session: { type: 'string', description: 'Inspect a specific session ID without rebinding' },
  },
  async run({ args }) {
    const sessionId = args.session;
    const response = await dispatchRaw(
      'query',
      'session',
      'status',
      sessionId === undefined
        ? {}
        : {
            sessionId,
            _capView: `cleo session status --session ${sessionId} --full`,
          },
    );
    if (!response.success) {
      handleRawError(response, { command: 'session', operation: 'session.status' });
    }
    const data = response.data as Record<string, unknown> | null;
    if (!data || data['session'] === null || (data['session'] === undefined && !data['id'])) {
      cliOutput(
        { session: data ?? null },
        {
          command: 'session',
          message: 'No session is bound. Run cleo session start.',
          operation: 'session.status',
        },
      );
      // No data means no active session at all: an unbound read beside one is an answer.
      if (data?.['otherSessionActive']) return;
      process.exit(ExitCode.NO_DATA);
      return;
    }
    cliOutput({ session: data }, { command: 'session', operation: 'session.status' });
  },
});

/** Keep passive reads on the same query as cleo_session_board, including on retries. */
const boardCommand = defineCommand({
  meta: {
    name: 'board',
    description:
      'Resume or continue a project with --lead first. Omit --lead for a separate task list. Read only. No IDs required.',
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'session',
      'board',
      {
        ...(args.state !== undefined && { state: args.state }),
        ...(args.limit !== undefined && { limit: Number(args.limit) }),
        ...(args.cursor !== undefined && { cursor: args.cursor }),
        ...(args['git-cursor'] !== undefined && { gitCursor: args['git-cursor'] }),
        ...(negatedFlag(args, 'git-page')
          ? { gitPage: false }
          : args['git-page'] === true
            ? { gitPage: true }
            : {}),
        ...(negatedFlag(args, 'prs') ? { prs: false } : args.prs === true ? { prs: true } : {}),
        ...(negatedFlag(args, 'mbx') ? { mbx: false } : args.mbx === true ? { mbx: true } : {}),
        ...(args.jobs === true && { jobs: true }),
        ...(args.workers === true && { workers: true }),
        ...(args.lead === true && { lead: true }),
        ...(args['crash-checkpoint'] === true && { crashCheckpoint: true }),
        ...(args.resume === true && { resume: true }),
        ...(args.compact === true &&
          (args.jobs === true ||
            args.lead === true ||
            args.workers === true ||
            allowsCompactProjection()) && {
            compact: true,
          }),
      },
      { command: 'session board', operation: 'session.board' },
    );
  },
});

/** cleo session ready — whether a fresh session could go on, and what is missing (T16612). */
const readyCommand = defineCommand({
  meta: {
    name: 'ready',
    description:
      'Before you end: would a fresh session find everything? Lists what is stored, what would be lost with the command that stores it, and what the next session reads first. Read only',
  },
  async run() {
    const { getProjectRoot } = await import('@cleocode/core/paths.js');
    const { readSessionReady } = await import('@cleocode/core/sessions/session-ready.js');
    cliOutput(await readSessionReady(getProjectRoot()), {
      command: 'session ready',
      operation: 'session.ready',
    });
  },
});

/** cleo session resume — resume an existing session */
const resumeCommand = defineCommand({
  meta: { name: 'resume', description: 'Resume an existing session' },
  args: {
    sessionId: {
      type: 'positional',
      description: 'Session ID to resume',
      required: true,
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'session',
      'resume',
      {
        sessionId: args.sessionId,
      },
      { command: 'session', operation: 'session.resume' },
    );
  },
});

/** cleo session directive add — record a standing directive (T15642). */
const directiveAddCommand = defineCommand({
  meta: {
    name: 'add',
    description: 'Record a standing directive every later lead read shows in full',
  },
  args: {
    text: { type: 'positional', description: 'The whole instruction', required: true },
    task: {
      type: 'string',
      description: 'Root task it stands on (default: the declared continuation root)',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'session',
      'directive.add',
      { text: args.text, taskId: args.task },
      { command: 'session directive add', operation: 'session.directive.add' },
    );
  },
});

/** cleo session directive replace — supersede a current directive (T15642). */
const directiveReplaceCommand = defineCommand({
  meta: {
    name: 'replace',
    description: 'Replace a current directive; the old one stays listed as superseded',
  },
  args: {
    id: { type: 'positional', description: 'Current directive id', required: true },
    text: { type: 'positional', description: 'The whole new instruction', required: true },
    reason: { type: 'string', description: 'Why it changed', required: true },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'session',
      'directive.replace',
      { id: args.id, text: args.text, reason: args.reason },
      { command: 'session directive replace', operation: 'session.directive.replace' },
    );
  },
});

/** cleo session directive retire — withdraw a current directive (T15642). */
const directiveRetireCommand = defineCommand({
  meta: {
    name: 'retire',
    description: 'Withdraw a directive or a task-note STOP or HOLD; it stays listed as retired',
  },
  args: {
    id: {
      type: 'positional',
      description: 'Directive id, or <task>#<note number> for a hold in a task note',
      required: true,
    },
    reason: { type: 'string', description: 'Why it no longer applies', required: true },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'session',
      'directive.retire',
      { id: args.id, reason: args.reason },
      { command: 'session directive retire', operation: 'session.directive.retire' },
    );
  },
});

/** cleo session directive list — every directive with its state (T15642). */
const directiveListCommand = defineCommand({
  meta: {
    name: 'list',
    description: 'List directives and task-note holds: current, superseded or retired',
  },
  args: { task: { type: 'string', description: 'Only this task' } },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'session',
      'directive.list',
      { taskId: args.task },
      { command: 'session directive list', operation: 'session.directive.list' },
    );
  },
});

/** cleo session directive — standing directives, independent of task notes (T15642). */
const directiveCommand = defineCommand({
  meta: {
    name: 'directive',
    description: 'Standing directives shown in full on the lead board, resume and lead hooks',
  },
  subCommands: {
    add: directiveAddCommand,
    replace: directiveReplaceCommand,
    retire: directiveRetireCommand,
    list: directiveListCommand,
  },
  async run({ cmd, rawArgs }) {
    const firstArg = rawArgs?.find((a) => !a.startsWith('-'));
    if (firstArg && cmd.subCommands && firstArg in cmd.subCommands) return;
    await showUsage(cmd);
  },
});

/** cleo session job add — register a background job with a restart hint (T14923). */
const jobAddCommand = defineCommand({
  meta: {
    name: 'add',
    description:
      'Register a job. Supply a target to show its status and re-arm command on cleo resume.',
  },
  args: {
    command: { type: 'string', description: 'The command that runs the job', required: true },
    purpose: { type: 'string', description: 'Why the job runs', required: true },
    restart: {
      type: 'string',
      description: 'Re-arm command or instructions for manual review. Never executed by resume.',
      required: true,
    },
    kind: { type: 'string', description: 'background, watcher, worker (e.g. Orca) or remote' },
    owner: {
      type: 'string',
      description: 'Responsible agent (defaults to the registering session)',
    },
    target: { type: 'string', description: 'Task (T123) or PR (#123) for a tracked job' },
    'remote-id': {
      type: 'string',
      description: 'External worker or run id. Required for remote jobs.',
    },
    host: { type: 'string', description: 'Execution host. Other hosts have unknown liveness.' },
    pid: {
      type: 'string',
      description: 'Local process id. Remote jobs are never probed locally.',
    },
  },
  async run({ args }) {
    const sessionId = await lookupCliSession();
    if (!sessionId) {
      cliError(
        'No bound session: a background job is registered by a session',
        ExitCode.SESSION_UNBOUND,
        { name: 'E_SESSION_UNBOUND', fix: 'cleo session start --scope global --name "<what>"' },
      );
      process.exitCode = ExitCode.SESSION_UNBOUND;
      return;
    }
    const { getProjectRoot } = await import('@cleocode/core');
    const { registerBackgroundJob } = await import('@cleocode/core/sessions/background-jobs.js');
    const job = await registerBackgroundJob(await getProjectRoot(), {
      command: String(args.command),
      purpose: String(args.purpose),
      restartHint: String(args.restart),
      kind: args.kind,
      owner: args.owner,
      target: args.target,
      remoteId: args['remote-id'],
      host: args.host,
      ...(args.pid !== undefined ? { pid: Number(args.pid) } : {}),
      sessionId,
    });
    cliOutput({ job }, { command: 'session job add', operation: 'session.job.add' });
  },
});

/** cleo session job list — registered background jobs and whether each still runs (T14923). */
const jobListCommand = defineCommand({
  meta: {
    name: 'list',
    description: 'List registered background jobs and whether each still runs',
  },
  args: {
    gone: { type: 'boolean', description: 'Only jobs whose process is gone, including held jobs' },
    id: { type: 'string', description: 'Only this registered job' },
  },
  async run({ args }) {
    const { getProjectRoot } = await import('@cleocode/core');
    const { inspectBackgroundJob, listBackgroundJobs } = await import(
      '@cleocode/core/sessions/background-jobs.js'
    );
    const all = await listBackgroundJobs(await getProjectRoot());
    // A held job shows its hold, never a command an agent could follow against it (T16039).
    const jobs = all
      .filter(
        (job) =>
          (!args.gone || job.state === 'gone') && (args.id === undefined || job.id === args.id),
      )
      .map((job) => (job.restartHold === undefined ? job : inspectBackgroundJob(job)));
    cliOutput({ jobs }, { command: 'session job list', operation: 'session.job.list' });
  },
});

/** Record a deliberate stop before stopping the process. */
const jobHoldCommand = defineCommand({
  meta: { name: 'hold', description: 'Withhold restart guidance without stopping the job' },
  args: {
    id: { type: 'positional', description: 'Job id from cleo session job list', required: true },
    reason: {
      type: 'string',
      description: 'Why to wait and what to verify before release',
      required: true,
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'session',
      'job.hold',
      { id: args.id, reason: args.reason },
      { command: 'session job hold', operation: 'session.job.hold' },
    );
  },
});

/** Clear the observed hold only. The agent decides separately whether to start the job. */
const jobReleaseCommand = defineCommand({
  meta: { name: 'release', description: 'Release a restart hold without running the job' },
  args: {
    id: { type: 'positional', description: 'Registered job id', required: true },
    'hold-id': {
      type: 'string',
      description: 'Current restartHold.id from cleo session job list',
      required: true,
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'session',
      'job.release',
      { id: args.id, holdId: args['hold-id'] },
      { command: 'session job release', operation: 'session.job.release' },
    );
  },
});

/** cleo session job remove — drop a job from the registry (T14923). */
const jobRemoveCommand = defineCommand({
  meta: {
    name: 'remove',
    description: 'Remove a background job from the registry (stopped for good, or re-registered)',
  },
  args: {
    id: { type: 'positional', description: 'Job id (job_...)', required: true },
  },
  async run({ args }) {
    const { getProjectRoot } = await import('@cleocode/core');
    const { inspectBackgroundJob, probeBackgroundJob, removeBackgroundJob } = await import(
      '@cleocode/core/sessions/background-jobs.js'
    );
    const job = await removeBackgroundJob(await getProjectRoot(), String(args.id));
    // Removing a held job does not lift its hold, and leaves nothing to release (T16039).
    const removed =
      job.restartHold === undefined
        ? job
        : { ...inspectBackgroundJob(probeBackgroundJob(job)), releaseCommand: undefined };
    cliOutput({ removed }, { command: 'session job remove', operation: 'session.job.remove' });
  },
});

/**
 * cleo session job supervise — the detached supervisor of a server started by
 * cleo run --class server (T15059). Not run by hand: cleo run starts it. SIGTERM
 * (the dispatch ended) stops the server, SIGTERM then SIGKILL after its grace.
 */
const jobSuperviseCommand = defineCommand({
  meta: {
    name: 'supervise',
    description:
      'Supervise a server registered by cleo run --class server until it stops (started by cleo run; not run by hand)',
  },
  args: {
    id: { type: 'positional', description: 'Job id (job_...)', required: true },
  },
  async run({ args }) {
    const { getProjectRoot } = await import('@cleocode/core');
    const { superviseServer } = await import('@cleocode/core/resources/supervised-server.js');
    const stop = new AbortController();
    process.on('SIGTERM', () => stop.abort());
    process.on('SIGINT', () => stop.abort());
    process.on('SIGHUP', () => undefined);
    const outcome = await superviseServer(await getProjectRoot(), String(args.id), {
      stop: stop.signal,
    });
    cliOutput(
      { outcome },
      { command: 'session job supervise', operation: 'session.job.supervise' },
    );
  },
});

/** cleo session job — background jobs to restart after a reboot (T14923). */
const jobCommand = defineCommand({
  meta: {
    name: 'job',
    description: 'Register background jobs (loops, watchers, workers) with a restart hint',
  },
  subCommands: {
    add: jobAddCommand,
    list: jobListCommand,
    hold: jobHoldCommand,
    release: jobReleaseCommand,
    remove: jobRemoveCommand,
    supervise: jobSuperviseCommand,
  },
  async run({ cmd, rawArgs }) {
    const firstArg = rawArgs?.find((a) => !a.startsWith('-'));
    if (firstArg && cmd.subCommands && firstArg in cmd.subCommands) return;
    await showUsage(cmd);
  },
});

/** cleo session find — find sessions (lightweight discovery, minimal fields, low context cost) */
const findCommand = defineCommand({
  meta: {
    name: 'find',
    description: 'Find sessions (lightweight discovery — minimal fields, low context cost)',
  },
  args: {
    status: {
      type: 'string',
      description: 'Filter by status (active|ended|orphaned)',
    },
    scope: {
      type: 'string',
      description: 'Filter by scope (e.g. "epic:T001" or "global")',
    },
    query: {
      type: 'string',
      description:
        'Part of a session name or ID, or an exact agent handle or identifier. Check parentSessionId before resuming.',
    },
    limit: {
      type: 'string',
      description: 'Max results',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'session',
      'find',
      {
        status: args.status as string | undefined,
        scope: args.scope as string | undefined,
        query: args.query as string | undefined,
        limit: args.limit ? Number.parseInt(args.limit, 10) : undefined,
      },
      { command: 'session', operation: 'session.find' },
    );
  },
});

/** cleo session list — list sessions */
const listCommand = defineCommand({
  meta: { name: 'list', description: 'List sessions' },
  args: {
    status: {
      type: 'string',
      description: 'Filter by status (active|ended|orphaned)',
    },
    limit: {
      type: 'string',
      description: 'Max results',
    },
    offset: {
      type: 'string',
      description: 'Skip first n results',
    },
    /**
     * T9975: surface all per-agent columns (agent, scope, lastActivity).
     * When set, the result includes agentHandle, scopeKind, scopeId, and
     * lastActivity for each session — useful for multi-agent dashboards.
     */
    all: {
      type: 'boolean',
      description:
        'Show all columns including per-agent fields (agent, scope, lastActivity) — T9975',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'session',
      'list',
      {
        status: args.status as string | undefined,
        limit: args.limit ? Number.parseInt(args.limit, 10) : undefined,
        offset: args.offset ? Number.parseInt(args.offset, 10) : undefined,
        all: args.all as boolean | undefined,
      },
      { command: 'session', operation: 'session.list' },
    );
  },
});

/** cleo session gc — garbage collect old sessions */
const gcCommand = defineCommand({
  meta: { name: 'gc', description: 'Garbage collect old sessions' },
  args: {
    'max-age': {
      type: 'string',
      description:
        'Max idle age in days for active sessions (a session active in the last hour is always kept)',
    },
    'dry-run': {
      type: 'boolean',
      description: 'List the sessions gc would orphan and remove, and write nothing',
    },
    workers: {
      type: 'boolean',
      description:
        'Only spawned worker sessions whose worker pid and agent lease are gone; never a lead or human session, removes nothing',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'session',
      'gc',
      {
        maxAgeDays: args['max-age'] ? Number.parseInt(args['max-age'], 10) : undefined,
        ...(args['dry-run'] ? { dryRun: true } : {}),
        ...(args.workers ? { workers: true } : {}),
      },
      { command: 'session', operation: 'session.gc' },
    );
  },
});

/**
 * cleo session archive — move old ended-session payloads (debriefs, handoff
 * entries) out of cleo.db into a JSONL file, keeping every row (T14856).
 */
const archiveCommand = defineCommand({
  meta: {
    name: 'archive',
    description:
      'Move old ended-session debrief and handoff payloads to a JSONL archive file (rows are kept; undo with archive-restore)',
  },
  args: {
    'older-than-days': {
      type: 'string',
      description: 'Archive sessions that ended more than this many days ago (default 30)',
    },
    keep: {
      type: 'string',
      description: 'Always keep the newest N ended sessions whole (default 50)',
    },
    'dry-run': { type: 'boolean', description: 'Report what would move and write nothing' },
    vacuum: {
      type: 'boolean',
      description: 'Run VACUUM afterwards so cleo.db shrinks on disk (takes an exclusive lock)',
    },
  },
  async run({ args }) {
    const { getProjectRoot } = await import('@cleocode/core');
    const { archiveSessionPayloads } = await import(
      '@cleocode/core/sessions/session-payload-archive.js'
    );
    const olderThanDays = args['older-than-days']
      ? Number.parseInt(String(args['older-than-days']), 10)
      : undefined;
    const keepNewest = args.keep ? Number.parseInt(String(args.keep), 10) : undefined;
    for (const [flag, value] of [
      ['--older-than-days', olderThanDays],
      ['--keep', keepNewest],
    ] as const) {
      if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
        cliError(`${flag} must be a non-negative integer`, ExitCode.INVALID_INPUT);
        process.exitCode = ExitCode.INVALID_INPUT;
        return;
      }
    }
    const result = await archiveSessionPayloads(await getProjectRoot(), {
      olderThanDays,
      keepNewest,
      dryRun: args['dry-run'] === true,
      vacuum: args.vacuum === true,
    });
    cliOutput(result, { command: 'session archive', operation: 'session.archive' });
  },
});

/** cleo session archive-restore — put archived session payloads back (T14856). */
const archiveRestoreCommand = defineCommand({
  meta: {
    name: 'archive-restore',
    description: 'Restore session payloads from a file written by cleo session archive',
  },
  args: {
    file: {
      type: 'positional',
      description: 'Archive file (.cleo/archive/session-payloads/sessions-*.jsonl)',
      required: true,
    },
  },
  async run({ args }) {
    const { getProjectRoot } = await import('@cleocode/core');
    const { restoreSessionPayloads } = await import(
      '@cleocode/core/sessions/session-payload-archive.js'
    );
    const result = await restoreSessionPayloads(await getProjectRoot(), String(args.file));
    cliOutput(result, { command: 'session archive-restore', operation: 'session.archive-restore' });
  },
});

/** cleo session show — show full details for a session */
const showCommand = defineCommand({
  meta: {
    name: 'show',
    description: 'Show full details for a session (absorbs debrief.show via --include debrief)',
  },
  args: {
    sessionId: {
      type: 'positional',
      description: 'Session ID to show',
      required: true,
    },
    include: {
      type: 'string',
      description: 'Include extra data (debrief)',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'session',
      'show',
      {
        sessionId: args.sessionId,
        include: args.include as string | undefined,
      },
      { command: 'session', operation: 'session.show' },
    );
  },
});

/**
 * cleo session drift — detect file-scope drift for the active session (T1594).
 *
 * Project-agnostic: compares `git status --porcelain` against the active
 * task's declared `files[]`. Distinct from `session context-drift`, which
 * measures task-completion drift across the task graph.
 */
const driftCommand = defineCommand({
  meta: {
    name: 'drift',
    description: 'Detect file-scope drift for the active session (project-agnostic)',
  },
  args: {
    'audit-scope': { type: 'string', description: 'Audit log scope (global|local)' },
  },
  async run({ args }) {
    const { detectSessionDrift, getProjectRoot } = await import('@cleocode/core');
    const projectRoot = await getProjectRoot();
    const scope = (args['audit-scope'] === 'local' ? 'local' : 'global') as 'global' | 'local';
    const report = await detectSessionDrift({ projectRoot, auditScope: scope });
    cliOutput(report, { command: 'session drift', operation: 'session.drift' });
  },
});

/** cleo session context-drift — detect context drift in the current or specified session */
const contextDriftCommand = defineCommand({
  meta: {
    name: 'context-drift',
    description: 'Detect context drift in the current or specified session',
  },
  args: {
    'session-id': {
      type: 'string',
      description: 'Session ID to check (defaults to active session)',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'session',
      'context.drift',
      {
        sessionId: args['session-id'] as string | undefined,
      },
      { command: 'session', operation: 'session.context.drift' },
    );
  },
});

/** cleo session suspend — suspend an active session (pause without ending) */
const suspendCommand = defineCommand({
  meta: { name: 'suspend', description: 'Suspend an active session (pause without ending)' },
  args: {
    sessionId: {
      type: 'positional',
      description: 'Session ID to suspend',
      required: true,
    },
    reason: {
      type: 'string',
      description: 'Reason for suspension',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'session',
      'suspend',
      {
        sessionId: args.sessionId,
        reason: args.reason as string | undefined,
      },
      { command: 'session', operation: 'session.suspend' },
    );
  },
});

/** cleo session record-assumption — record an assumption made during the current session */
const recordAssumptionCommand = defineCommand({
  meta: {
    name: 'record-assumption',
    description: 'Record an assumption made during the current session',
  },
  args: {
    assumption: {
      type: 'string',
      description: 'Assumption text',
      required: true,
    },
    confidence: {
      type: 'string',
      description: 'Confidence level (high|medium|low)',
      required: true,
    },
    'session-id': {
      type: 'string',
      description: 'Session ID (defaults to active session)',
    },
    'task-id': {
      type: 'string',
      description: 'Task ID the assumption relates to',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'session',
      'record.assumption',
      {
        sessionId: args['session-id'] as string | undefined,
        taskId: args['task-id'] as string | undefined,
        assumption: args.assumption,
        confidence: args.confidence,
      },
      { command: 'session', operation: 'session.record.assumption' },
    );
  },
});

/** cleo session record-decision — record a decision made during the current session */
const recordDecisionCommand = defineCommand({
  meta: {
    name: 'record-decision',
    description: 'Record a decision made during the current session',
  },
  args: {
    'session-id': {
      type: 'string',
      description: 'Session ID (defaults to active session)',
    },
    'task-id': {
      type: 'string',
      description: 'Task ID the decision relates to',
      required: true,
    },
    decision: {
      type: 'string',
      description: 'Decision text',
      required: true,
    },
    rationale: {
      type: 'string',
      description: 'Rationale for the decision',
      required: true,
    },
    alternatives: {
      type: 'string',
      description: 'Alternatives considered',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'session',
      'record.decision',
      {
        sessionId: args['session-id'] as string | undefined,
        taskId: args['task-id'],
        decision: args.decision,
        rationale: args.rationale,
        alternatives: args.alternatives as string | undefined,
      },
      { command: 'session', operation: 'session.record.decision' },
    );
  },
});

/** cleo session decision-log — show decisions recorded in a session */
const decisionLogCommand = defineCommand({
  meta: { name: 'decision-log', description: 'Show decisions recorded in a session' },
  args: {
    'session-id': {
      type: 'string',
      description: 'Session ID to filter by',
    },
    'task-id': {
      type: 'string',
      description: 'Task ID to filter by',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'session',
      'decision.log',
      {
        sessionId: args['session-id'] as string | undefined,
        taskId: args['task-id'] as string | undefined,
      },
      { command: 'session', operation: 'session.decision.log' },
    );
  },
});

/**
 * cleo session adopt — rebind env to a specific session (T9975).
 *
 * In multi-agent setups, an agent may need to work within the context of
 * another agent's session (e.g. handoff between worktree agents).  This
 * command prints the shell export command required to set `CLEO_SESSION_ID`,
 * which the caller can eval to bind subsequent `cleo briefing` and focus
 * operations to the target session.
 *
 * Usage:
 *   eval $(cleo session adopt <id>)
 *
 * After eval, `CLEO_SESSION_ID` is set in the calling shell and all cleo
 * commands that honour env-precedence (briefing, focus, etc.) will use the
 * adopted session.
 *
 * @task T9975
 */
const adoptCommand = defineCommand({
  meta: {
    name: 'adopt',
    description: 'Rebind env to a specific session — prints export command to eval (T9975)',
  },
  args: {
    sessionId: {
      type: 'positional',
      description: 'Session ID to adopt',
      required: true,
    },
  },
  async run({ args }) {
    const response = await dispatchRaw('mutate', 'session', 'adopt', {
      sessionId: args.sessionId,
    });

    if (!response.success) {
      handleRawError(response, { command: 'session adopt', operation: 'session.adopt' });
      return;
    }

    const data = response.data as { sessionId: string; exportCommand: string } | null;
    if (data?.exportCommand) {
      // Output ONLY the export command so the caller can eval it:
      //   eval $(cleo session adopt <id>)
      process.stdout.write(`${data.exportCommand}\n`);
    } else {
      cliOutput(data ?? {}, { command: 'session adopt', operation: 'session.adopt' });
    }
  },
});

/**
 * cleo session lint — agent-accountability harness (T9797).
 *
 * Scans a Claude Code-style session transcript (`*.jsonl`) for `Write` /
 * `Edit` / `MultiEdit` tool calls whose `file_path` lands under a
 * `rawMdPaths` entry whose owning DocKind has `rawMdAllowed: false` in
 * `.cleo/canon.yml`. Returns a LAFS envelope whose `data` is a
 * `SessionLintResult` enumerating every violation.
 *
 * Use this AFTER the fact (the PR-time CI gate is `cleo check canon
 * docs`) to audit which agents bypassed SSoT on historical transcripts.
 *
 * @task T9797 (E-DOCS-REAL-WORLD-VALIDATION)
 * @see ADR-076 — Canonical Docs SSoT
 */
const lintCommand = defineCommand({
  meta: {
    name: 'lint',
    description:
      'Flag raw-md writes to canonical doc paths in a session transcript (T9797 · agent-accountability)',
  },
  args: {
    transcript: {
      type: 'string',
      description: 'Absolute path to the *.jsonl transcript to scan',
      required: true,
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'session',
      'lint',
      { transcript: args.transcript as string },
      { command: 'session', operation: 'session.lint' },
    );
  },
});

/**
 * Root session command group — registers all session management subcommands.
 *
 * `stop` is an alias for `end` — both keys point to the same CommandDef.
 * Default run() checks if no subcommand was given and falls through to status display.
 * Dispatches to `session.*` registry operations.
 */
export const sessionCommand = defineCommand({
  meta: { name: 'session', description: 'Manage work sessions' },
  subCommands: {
    start: startCommand,
    end: endCommand,
    stop: endCommand,
    handoff: handoffCommand,
    status: statusCommand,
    board: async () => ({
      ...boardCommand,
      args: {
        // `session board` is always the board, so `--board` has no meaning here.
        ...Object.fromEntries(
          Object.entries((await import('./resume.js')).resumeCommand.args ?? {}).filter(
            ([name]) => name !== 'board',
          ),
        ),
        resume: {
          type: 'boolean' as const,
          description:
            'The view `cleo resume` prints, without session recovery: the typed lead handoff in a few KB, or the board when there is none. Use only with --no-prs and --no-mbx.',
        },
        workers: {
          type: 'boolean' as const,
          description:
            'Check active local Orca dispatches for this project. Use alone or with the worker recheck cursor. Inspect coverage before relying on an empty list.',
        },
        prs: {
          type: 'boolean' as const,
          description: 'With --lead, check open GitHub PR heads and include them in the cursor.',
        },
        lead: {
          type: 'boolean' as const,
          description:
            'Use --lead first to check the incumbent, notes, holds and queue. No transfer. Add --compact to share checkpoint text, --prs for live PR heads, --no-mbx offline. Retain the result and repeat the same flags with --cursor <refreshCursor> for a replacement on change, or --cursor <recheckCursor> to reject changes.',
        },
        'crash-checkpoint': {
          type: 'boolean' as const,
          description:
            'With --lead alone, read the full bounded durable crash checkpoint, its recovery items and exact expansion commands. Add --cursor previous for the last checkpoint of the lead it replaced, --cursor tasks for every claimed task, or --cursor workers for every worker record.',
        },
      },
    }),
    ready: readyCommand,
    resume: resumeCommand,
    find: findCommand,
    list: listCommand,
    gc: gcCommand,
    archive: archiveCommand,
    'archive-restore': archiveRestoreCommand,
    show: showCommand,
    'context-drift': contextDriftCommand,
    drift: driftCommand,
    suspend: suspendCommand,
    'record-assumption': recordAssumptionCommand,
    'record-decision': recordDecisionCommand,
    'decision-log': decisionLogCommand,
    lint: lintCommand,
    // T9975 — per-agent session isolation
    adopt: adoptCommand,
    job: jobCommand,
    directive: directiveCommand,
  },
  async run({ cmd, rawArgs }) {
    const firstArg = rawArgs?.find((a) => !a.startsWith('-'));
    if (firstArg && cmd.subCommands && firstArg in cmd.subCommands) return;
    await showUsage(cmd);
  },
});
