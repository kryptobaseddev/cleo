/** Launch a reviewed goal through open-goal for the owner, an orchestrator or a lead (T15448). */
import { type SpawnOptions, spawn } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  realpathSync,
} from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  EngineResult,
  GoalRuntimeStart,
  GoalStartProvenance,
  GoalStartRecord,
  GoalStartRefusalRecord,
  GoalStartWiring,
  GoalTakeoverRecord,
} from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { GOAL_SLUG_REGEX } from '@cleocode/contracts/goal-contract-schema.js';
import { GOAL_TICK_PROVIDER_ENV } from '@cleocode/contracts/goal-runtime.js';
import { z } from 'zod';
import { safeParseJson } from '../store/parsers.js';
import { readDraft } from './draft-paths.js';
import { killDescendants, resolveGoalStartBin } from './runtime.js';
import type { GoalRequestRoute, GoalStartDecision } from './start-authority.js';
import { goalHarnessOf, wireGoalHarness } from './start-wiring.js';

/** The tasks a goal links; none when its draft cannot be read. */
async function linkedTasks(root: string, slug: string): Promise<string[]> {
  try {
    const { contract } = await import('./api.js');
    const parsed = contract.parseContract(await readDraft(root, slug), { slug, projectRoot: root });
    return parsed.contract?.cleo?.tasks.map((t) => t.id) ?? [];
  } catch {
    return [];
  }
}

/** The typed refusal of a caller with no delegation, naming how to get one. */
function refuseUndelegated(
  slug: string,
  refused: Extract<GoalStartDecision, { allowed: false }>,
  route: GoalRequestRoute | null,
): EngineResult<never> {
  if (refused.reason === 'worker') {
    const lead = route?.lead
      ? `${route.lead.agent ? `${route.lead.agent}, ` : ''}session ${route.lead.sessionId}`
      : 'the project lead (cleo session board --lead shows who that is)';
    const start = `cleo goal start ${slug}`;
    const request = JSON.stringify({
      question: `Start goal ${slug}?`,
      options: [
        { label: 'Start', description: `The lead runs ${start}` },
        { label: 'Not now', description: 'The goal stays a draft' },
      ],
      recommended: 'Start',
    });
    // @sync-invariant none:local-only no runtime or synced state is touched
    return engineError(
      'E_GOAL_NOT_DELEGATED',
      `Session ${refused.sessionId} is a worker: it may request goal ${slug} but not start it. ${lead} can start or delegate it.`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        // T16745: a lead whose session follows a helper's looks like one until it is proven.
        details: {
          ifYouLead:
            'Claim the lead of this project in AgentMBX under the name of this session (cleo session board --lead shows who holds it), then run it again. The lead of one epic starts from the session cleo orchestrate lead <epicId> gives it.',
        },
        fix: route?.taskId
          ? `Request it: cleo ask ${route.taskId} --request '${request}'`
          : `Neither this session nor goal ${slug} names a task to ask on. Run cleo focus on the task this is for, then ${start} again for the exact request.`,
      },
    );
  }
  if (refused.reason === 'undeclared')
    // @sync-invariant none:local-only no runtime or synced state is touched
    return engineError(
      'E_GOAL_NOT_DELEGATED',
      `Session ${refused.sessionId} belongs to this conversation's own agent, but nothing says that agent leads.`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: `If you lead this work, run: CLEO_AGENT_ROLE=lead cleo goal start ${slug}`,
      },
    );
  if (refused.reason === 'implicit')
    // @sync-invariant none:local-only no runtime or synced state is touched
    return engineError(
      'E_GOAL_NOT_DELEGATED',
      `CLEO started session ${refused.sessionId} by itself for a command run outside any session, so it may not start a goal.`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: `If you lead this work, run 'cleo session start' (it replaces that session and keeps its tasks), then 'CLEO_AGENT_ROLE=lead cleo goal start ${slug}'`,
      },
    );
  // @sync-invariant none:local-only no runtime or synced state is touched
  return engineError(
    'E_GOAL_NOT_DELEGATED',
    refused.reason === 'unbound'
      ? 'No active CLEO session is bound, so nothing shows who is starting this goal.'
      : refused.reason === 'adopted'
        ? `Session ${refused.sessionId} was started by someone else in this terminal; adopting it does not carry its right to start goals.`
        : `Session ${refused.sessionId} is not recorded as the owner's, an orchestrator's or a lead's.`,
    {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: 'The project lead starts from the session that holds the seat (cleo session board --lead shows it); an epic lead from the session cleo orchestrate lead <epicId> gave it; an orchestrator from the session it spawns workers in; any other root session, not spawned and alone in its harness, by declaring its role: CLEO_AGENT_ROLE=lead cleo goal start <slug>; the owner from cleo session start --scope global --name owner --owner',
    },
  );
}

/** Open the goal-start journal for appending; never through a symlink. */
function openJournal(root: string): number {
  const cleo = join(realpathSync(root), '.cleo');
  const dir = join(cleo, 'audit');
  if (realpathSync(cleo) !== cleo || (existsSync(dir) && realpathSync(dir) !== dir)) {
    // @sync-invariant none:local-only never redirect the start journal
    throw new Error('.cleo/audit must be a real directory inside this project');
  }
  mkdirSync(dir, { recursive: true });
  return openSync(
    join(dir, 'goal-start.jsonl'),
    constants.O_APPEND |
      constants.O_CREAT |
      constants.O_WRONLY |
      // Absent on Windows, where the flag has no equivalent.
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
    0o600,
  );
}

/**
 * Note in the goal-start journal which session a goal went over to, with the hook file that
 * session reads (T16655). The goal has moved either way, so a failed write is only reported.
 *
 * @param root - Checkout of the goal.
 * @param takeover - The run, its new session and its hook file.
 */
export function recordTakeover(
  root: string,
  takeover: Omit<GoalTakeoverRecord, 'timestamp' | 'type'>,
): void {
  const entry: GoalTakeoverRecord = {
    timestamp: new Date().toISOString(),
    type: 'taken-over',
    ...takeover,
  };
  appendEntry(root, entry, 'Takeover');
}

/** Append one line to the journal, or say on stderr that it is not there. */
function appendEntry(
  root: string,
  entry: GoalStartRefusalRecord | GoalTakeoverRecord,
  what: string,
  open?: number,
): void {
  let journal: number | undefined;
  try {
    if (open === undefined) journal = openJournal(root);
    appendFileSync(open ?? journal!, `${JSON.stringify(entry)}\n`);
  } catch (error) {
    process.stderr.write(
      `${what} not recorded in .cleo/audit/goal-start.jsonl: ${error instanceof Error ? error.message : 'write failed'}\n`,
    );
  } finally {
    if (journal !== undefined) closeSync(journal);
  }
}

/**
 * Append a refusal to the goal-start journal. The start is refused either way,
 * so a journal that cannot be written is reported without hiding the refusal.
 * `open` is the journal the caller already holds, which stays open.
 */
function recordRefusal(
  root: string,
  refusal: Omit<GoalStartRefusalRecord, 'timestamp' | 'type'>,
  open?: number,
) {
  const entry: GoalStartRefusalRecord = {
    timestamp: new Date().toISOString(),
    type: 'refused',
    ...refusal,
  };
  appendEntry(root, entry, 'Refusal', open);
}

const receipt = z.object({
  ok: z.literal(true),
  runId: z.string().min(1),
  slug: z.string(),
  harness: z.string().min(1),
  lock: z.string(),
  provenance: z
    .object({
      actor: z.string().optional(),
      onBehalfOf: z.string().optional(),
      delegation: z.string().optional(),
      source: z.string().optional(),
    })
    .optional(),
}) satisfies z.ZodType<GoalRuntimeStart>;
// One fix per refusal code of open-goal's START_JSON_CODES (open-goal #90).
const refusalFixes: Readonly<Record<string, string>> = {
  E_SLUG: 'Check the slug with cleo goal status.',
  E_SESSION_BUSY: 'Finish or stop the goal already running in this session.',
  E_GOAL_LIVE:
    'Check the live run with ocg status --json <slug>; once it ends, record it with cleo goal close <slug> --outcome <file>',
  E_CONTRACT: 'Correct goal.yaml and review it again with cleo goal start.',
  E_LOCK: 'The goal changed after review; run cleo goal start again.',
  E_TRIAGE:
    'The error message names each goal that already covers this work (more output, if any, is in error.details.runtimeStderr). Check it with ocg status --json <other-slug>, finish or close it, then retry.',
  E_SUPERSEDES: 'Fix the supersedes field so it names a finished goal.',
  E_WORKSPACE: 'Point workspace at a git work-tree root inside this project, or omit it.',
  E_REHEARSAL: 'Make the goal checks pass a rehearsal before starting.',
  E_CAPABILITY:
    'Use the OpenCode goal_start tool in a session with the CLEO Goal plugin installed.',
  E_WRITE_REFUSED: 'A newer run record exists; check ocg status --json <slug> before retrying.',
  E_INTERRUPTED: 'No run was started. To start it: cleo goal start <slug>',
  E_USAGE: 'Upgrade open-goal to 0.13.3 or later.',
  E_INTERNAL: 'Report the open-goal error, then check ocg status --json <slug>.',
};
const refusal = z.object({
  ok: z.literal(false),
  code: z.string().regex(/^E_[A-Z_]+$/),
  reason: z.string().min(1),
});

/** How often a start says what it waits for. */
const SAY_EVERY_MS = 10_000;

/** How long the engine may take to exit once it has answered, or was told to stop. */
const EXIT_GRACE_MS = 2_000;
const STOP_GRACE_MS = 5_000;

/** What the engine's start left behind. */
interface EngineStart {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly spawnCode: string | null;
}

/** Whether `stdout` holds the engine's whole answer: one finished JSON line that says ok or not. */
function answerIn(stdout: string): { ok: boolean } | null {
  if (!stdout.endsWith('\n')) return null;
  const body = safeParseJson<{ ok?: unknown } | null>(stdout);
  return typeof body?.ok === 'boolean' ? { ok: body.ok } : null;
}

/**
 * Run the engine's start and wait for its answer, however long the goal's rehearsal takes (T16778).
 *
 * An engine that answered has {@link EXIT_GRACE_MS} to exit and is then ended: Node can hang in
 * `process.exit()` (nodejs/node#64274). Ctrl-C goes to the engine, which ends what it runs and
 * says that no run was started.
 */
function awaitEngineStart(
  bin: string,
  args: readonly string[],
  slug: string,
  options: SpawnOptions,
): Promise<EngineStart> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let spawnCode: string | null = null;
    let ending: NodeJS.Timeout | undefined;
    const begun = Date.now();
    const saying = setInterval(() => {
      const seconds = Math.round((Date.now() - begun) / 1000);
      process.stderr.write(
        `cleo waits for the goal engine to start ${slug} (${seconds} s). It may be rehearsing the checks of the goal. Ctrl-C ends it.\n`,
      );
    }, SAY_EVERY_MS);
    let stopped = false;
    /** End it hard unless it goes by itself first. */
    const endIn = (ms: number) => {
      ending ??= setTimeout(() => {
        // Never by the pid of an engine that is gone: another process may have it.
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
          // After an answer only the hint to copy the goal can still run, and it may finish.
          if (stopped) killDescendants(child.pid);
          child.kill('SIGKILL');
        }
        // Something the engine started may still hold the pipes.
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, ms);
    };
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
    const stops = signals.map((signal) => {
      const stop = () => {
        stopped = true;
        child.kill(signal);
        endIn(STOP_GRACE_MS);
      };
      process.on(signal, stop);
      return () => process.off(signal, stop);
    });
    child.stdout?.setEncoding('utf8').on('data', (text: string) => {
      stdout += text;
      if (!answerIn(stdout)) return;
      clearInterval(saying);
      endIn(EXIT_GRACE_MS);
    });
    child.stderr?.setEncoding('utf8').on('data', (text: string) => {
      stderr += text;
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      spawnCode = error.code ?? error.name;
    });
    child.on('exit', () => endIn(EXIT_GRACE_MS));
    child.on('close', (code) => {
      clearInterval(saying);
      clearTimeout(ending);
      for (const off of stops) off();
      const answer = answerIn(stdout);
      const status = spawnCode === null ? (code ?? (answer && (answer.ok ? 0 : 1))) : null;
      resolve({ status, stdout, stderr, spawnCode });
    });
  });
}

const STDERR_LIMIT = 8 * 1024;

/** The end of the runtime's stderr, where the failure is, marked when cut. */
function boundStderr(text: string): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= STDERR_LIMIT) return text;
  // A cut inside a multi-byte character decodes to leading replacement characters.
  const tail = bytes
    .subarray(-STDERR_LIMIT)
    .toString()
    .replace(/^\uFFFD+/, '');
  return `[truncated to the last ${STDERR_LIMIT} bytes]\n${tail}`;
}

/**
 * Validate a goal, connect the harness's Stop hook, print the launch review and
 * start the goal through the runtime, recording who started it, for whom and under which delegation.
 *
 * @param slug - Goal to start.
 * @param projectRoot - Project that holds the goal.
 * @param harnessSession - Harness session to tie the goal to; the caller's own when omitted.
 * @returns The runtime's receipt with its provenance and wiring, or a typed refusal.
 */
export async function startGoal(
  slug: string,
  projectRoot: string,
  harnessSession?: string,
): Promise<
  EngineResult<GoalRuntimeStart & GoalStartProvenance & { readonly wiring: GoalStartWiring }>
> {
  if (!GOAL_SLUG_REGEX.test(slug)) {
    // @sync-invariant none:input-shape never treat a slug as a path or CLI option
    return engineError(
      'E_VALIDATION',
      'Expected a goal slug (a-z, 0-9, hyphens, at most 64 characters).',
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: 'Choose a slug from cleo goal status.',
      },
    );
  }
  if (harnessSession !== undefined && !/^[^\s\p{Cc}-][^\s\p{Cc}]*$/u.test(harnessSession)) {
    // @sync-invariant none:input-shape never treat a session id as a CLI option
    return engineError('E_VALIDATION', 'Expected a harness session id after --session.', {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: `Pass the harness's own session id, or omit --session: cleo goal start ${slug}`,
    });
  }

  let journal: number | undefined;
  try {
    const {
      resolveGoalStartAuthority,
      goalRequestRoute,
      delegatedGoalProvider,
      recordHarnessCommand,
    } = await import('./start-authority.js');
    const decision = await resolveGoalStartAuthority(projectRoot, harnessSession);
    if (!decision.allowed) {
      recordRefusal(projectRoot, {
        slug,
        actor: {
          sessionId: decision.sessionId,
          role: decision.reason === 'worker' ? 'worker' : null,
        },
        harnessSessionId: harnessSession ?? decision.harnessSessionId,
        code: 'E_GOAL_NOT_DELEGATED',
        reason: decision.reason,
      });
      const route =
        decision.reason === 'worker' && decision.sessionId
          ? await goalRequestRoute(
              projectRoot,
              decision.sessionId,
              await linkedTasks(projectRoot, slug),
            )
          : null;
      const refusal = refuseUndelegated(slug, decision, route);
      if (refusal.success || harnessSession === undefined) return refusal;
      // Two things can fail a --session start; say which one did, and check the other (T15825).
      const harness = await delegatedGoalProvider(projectRoot, harnessSession);
      const { message, fix } = refusal.error;
      return {
        ...refusal,
        error: {
          ...refusal.error,
          message: `Your own session's authority failed, not the --session target: ${message}`,
          fix: harness
            ? `${fix}. The target ${harnessSession} is ready (${harness}).`
            : `${fix}. CLEO's records do not say which harness the target ${harnessSession} runs in, so a start would not connect its Stop hook.`,
        },
      };
    }
    const delegated = harnessSession !== undefined && harnessSession !== decision.harnessSessionId;
    const provenance: GoalStartProvenance = {
      ...decision.authority,
      ...(delegated && decision.provider ? { originHarness: decision.provider } : {}),
      source: 'command',
      command: `cleo goal start ${slug}`,
      authority: 'guardrail',
    };
    const session = harnessSession ?? decision.harnessSessionId;
    const refuse = (code: string, reason: string) =>
      recordRefusal(
        projectRoot,
        { slug, actor: provenance.actor, harnessSessionId: session, code, reason },
        journal,
      );
    if (session === null) {
      const reason = 'This harness exports no session id, so the goal has no session to run in.';
      refuse('E_GOAL_SESSION_REQUIRED', reason);
      // @sync-invariant none:local-only nothing is started without a harness session
      return engineError('E_GOAL_SESSION_REQUIRED', reason, {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: `cleo goal start ${slug} --session <harness session id>`,
      });
    }
    const {
      contract: { parseContract, formatIssues, isHostCheck },
    } = await import('./api.js');
    const text = await readDraft(projectRoot, slug);
    const { contract, lock, issues } = parseContract(text, { slug, projectRoot });
    if (!contract) {
      // @sync-invariant none:input-shape invalid contracts never reach the runtime
      return engineError('E_VALIDATION', formatIssues(issues), {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: `Correct ${slug}/goal.yaml before starting.`,
      });
    }

    const provider = delegated
      ? await delegatedGoalProvider(projectRoot, session)
      : decision.provider;
    const checks = [...contract.criteria, ...contract.invariants];
    const needsVerifier =
      checks.some((c) => c.check.kind === 'verifier') ||
      (contract.verification.mode === 'strict' && checks.some((c) => isHostCheck(c.check)));
    // With --session the gap is the target's harness, which the caller's own cannot stand in for.
    const aboutTarget = (message: string) =>
      delegated
        ? `This is about the harness of the --session target ${session} (${provider ?? 'not in CLEO records'}), not this session's: ${message}`
        : message;
    const capabilityFix = () => {
      // open-goal reports only the first gap. A delegated verifier still cannot approve for the owner.
      const missingVerifier = needsVerifier && provider !== 'claude-code' && provider !== 'codex';
      const steps: string[] = [];
      if (delegated && provider === undefined)
        steps.push(
          `${GOAL_TICK_PROVIDER_ENV} does not set the target's harness; CLEO reads it from its records. To record it, run this in the target's own session (anywhere else it does nothing): \`${recordHarnessCommand(session)}\`. Then start again here.`,
        );
      if (missingVerifier) {
        steps.push(
          provider === 'antigravity' || provider === 'kimi'
            ? `Detached verifier support for ${provider} is pending in open-goal.`
            : `This open-goal runtime cannot verify the goal for ${provider ?? 'an unbound or ambiguous session'}.`,
        );
      }
      if (checks.some((c) => c.check.kind === 'human')) {
        steps.push('This goal requires owner approval.');
      } else {
        if (!missingVerifier) steps.push('This harness lacks turn-by-turn continuation.');
        steps.push(
          'Find active project sessions with cleo session list --status active. In the target session, run cleo session start if unbound.',
          'Print its id there: printenv CODEX_THREAD_ID in Codex, printenv CLAUDE_CODE_SESSION_ID in Claude Code.',
          `As lead or orchestrator, delegate the whole goal with cleo goal start ${slug} --session <target harness session id> using the printed ID.`,
        );
      }
      return [...steps, refusalFixes.E_CAPABILITY].join(' ');
    };
    const bin = await resolveGoalStartBin(projectRoot, slug);
    if (!bin.success) {
      refuse(bin.error.code, bin.error.message);
      return bin;
    }
    // Before any run exists: a goal never starts where its turns cannot reach it (T15908).
    const wired = await wireGoalHarness(
      projectRoot,
      provider,
      slug,
      delegated ? session : undefined,
    );
    if (!wired.success) {
      const { code, message, fix } = wired.error;
      refuse(code, message);
      // OpenCode's fix is complete; the generic routes would contradict it.
      if (code !== 'E_CAPABILITY') return wired;
      return {
        ...wired,
        error: {
          ...wired.error,
          message: aboutTarget(message),
          fix: provider === 'opencode' ? fix : `${fix} ${capabilityFix()}`,
        },
      };
    }
    const wiring = wired.data;
    const review = [
      `Launch review — ${slug} @ ${lock}`,
      contract.title,
      contract.outcome,
      `Workspace: ${contract.workspace ?? projectRoot}`,
      ...(contract.supersedes ? [`Supersedes: ${contract.supersedes}`] : []),
      ...checks.map((c) => `${c.id}  ${c.statement}  ${JSON.stringify(c.check)}`),
      `Protected paths: ${contract.protect.join(', ') || 'none'}`,
      `Budget: ${JSON.stringify(contract.budget)}`,
      `Autonomy: ${JSON.stringify(contract.autonomy)}`,
      `Stop hook: ${wiring.status}${wiring.target ? ` in ${wiring.target}` : ''}`,
      ...(wiring.nextStep ? [`Next step: ${wiring.nextStep}`] : []),
      formatIssues(issues),
    ];
    process.stderr.write(`${review.map((line) => line.replace(/\p{Cc}/gu, ' ')).join('\n')}\n`);
    if ((await readDraft(projectRoot, slug)) !== text) {
      const reason = 'Goal changed during launch review.';
      refuse('E_LOCK', reason);
      // @sync-invariant none:local-only draft changed since validation
      return engineError('E_LOCK', reason, {
        exitCode: ExitCode.CONCURRENT_MODIFICATION,
        fix: `Review the new draft with cleo goal start ${slug}.`,
      });
    }

    // Opened before the launch: a start that cannot be recorded does not happen.
    journal = openJournal(projectRoot);
    // The bin sets source=command in admitStart and authority=guardrail in commitStart.
    const launch = async (flags: readonly string[]) => {
      // stderr is captured, not inherited: an older runtime prints prose there.
      const { status, stdout, stderr, spawnCode } = await awaitEngineStart(
        bin.data,
        ['start', '--json', slug, '--session', session, ...flags],
        slug,
        {
          cwd: projectRoot,
          env: {
            ...process.env,
            [GOAL_TICK_PROVIDER_ENV]: provider,
            // A nested or delegated launch must not inherit the outer AGY marker.
            ANTIGRAVITY_CONVERSATION_ID:
              provider === 'antigravity' && process.env['ANTIGRAVITY_CONVERSATION_ID'] === session
                ? session
                : undefined,
          },
        },
      );
      // open-goal prints exactly one JSON line on stdout; anything else is unproven.
      const lines = stdout.trim().split('\n');
      // Exit 2 with stderr only is the usage error of a runtime that has no JSON for it.
      const usage = status === 2 && lines[0] === '' && stderr.trim() !== '';
      const body = usage
        ? { ok: false, code: 'E_USAGE', reason: 'open-goal rejected the start arguments.' }
        : lines.length === 1
          ? safeParseJson(lines[0]!)
          : null;
      return {
        status,
        body,
        stderr,
        spawnCode,
        refused: status === 0 ? null : refusal.safeParse(body),
      };
    };
    const { actor, onBehalfOf, delegation } = provenance;
    const sent = {
      actor: actor.sessionId,
      onBehalfOf: onBehalfOf.sessionId ?? onBehalfOf.role,
      delegation: delegation.epicId ? `${delegation.kind}:${delegation.epicId}` : delegation.kind,
      source: provenance.source,
    };
    let result = await launch([
      '--actor',
      sent.actor,
      '--on-behalf-of',
      sent.onBehalfOf,
      '--delegation',
      sent.delegation,
      '--source',
      sent.source,
    ]);
    // A usage refusal starts nothing, so a runtime that rejects the flags is safe to ask again.
    const flagsRejected = result.refused?.data?.code === 'E_USAGE';
    const rejectedStderr = flagsRejected ? result.stderr : '';
    if (flagsRejected) result = await launch([]);
    const { body, refused } = result;
    // Reported on failure only: a retry that succeeds keeps the rejected attempt quiet.
    const details = {
      runtimeCode: refused?.data?.code ?? result.spawnCode,
      runtimeExitCode: result.status,
      runtimeStderr: boundStderr(rejectedStderr + result.stderr),
    };
    if (refused?.success) {
      refuse(refused.data.code, refused.data.reason);
      const incapable = refused.data.code === 'E_CAPABILITY';
      const reason = incapable ? aboutTarget(refused.data.reason) : refused.data.reason;
      // @sync-invariant none:local-only admission refusal from the external runtime
      return engineError(refused.data.code, reason, {
        exitCode: ExitCode.GENERAL_ERROR,
        fix: incapable
          ? capabilityFix()
          : (
              refusalFixes[refused.data.code] ??
              'Check cleo goal status and resolve the refusal before retrying.'
            ).replaceAll('<slug>', slug),
        details,
      });
    }
    const parsed = result.status === 0 ? receipt.safeParse(body) : null;
    const run = parsed?.success ? parsed.data : null;
    const expectedHarness = goalHarnessOf(provider);
    const confirmed =
      run !== null &&
      run.slug === slug &&
      run.lock === lock &&
      (!needsVerifier ||
        (run.harness !== 'unknown' && (!expectedHarness || run.harness === expectedHarness)));
    const entry: GoalStartRecord = {
      timestamp: new Date().toISOString(),
      type: confirmed ? 'started' : 'unconfirmed',
      slug,
      lock,
      runId: run?.runId ?? null,
      harness: run?.harness ?? null,
      harnessSessionId: session,
      // A delegated Codex session may read another CODEX_HOME than the one wired here.
      ...(wiring.target && !(delegated && wiring.harness === 'codex')
        ? { hookFile: wiring.target }
        : {}),
      ...provenance,
      // Older runtimes ignore the flags instead of rejecting them, so only the echo proves it.
      ...(flagsRejected || (run && !isDeepStrictEqual(run.provenance, sent))
        ? { note: 'provenance not forwarded' as const }
        : {}),
    };
    try {
      appendFileSync(journal, `${JSON.stringify(entry)}\n`);
    } catch (error) {
      // @sync-invariant none:local-only the run exists but its local audit line does not
      return engineError(
        'E_GOAL_PROVENANCE_FAILED',
        `The goal may be running (run ${entry.runId ?? 'unknown'}), but .cleo/audit/goal-start.jsonl could not be written: ${error instanceof Error ? error.message : 'write failed'}`,
        {
          exitCode: ExitCode.GENERAL_ERROR,
          fix: `Do not start it again. Check ocg status --json ${slug} and free space for .cleo/audit`,
        },
      );
    }
    if (confirmed) return engineSuccess({ ...run, ...provenance, wiring });
    // @sync-invariant none:local-only a missing or mismatched receipt cannot prove the run started
    return engineError(
      'E_GOAL_RUNTIME_FAILED',
      'No matching JSON start receipt. The goal may have started.',
      {
        exitCode: ExitCode.GENERAL_ERROR,
        fix: `Check ocg status --json ${slug} before retrying.`,
        details,
      },
    );
  } catch (error) {
    // @sync-invariant none:local-only contract, session store or journal unavailable
    return engineError(
      'E_GOAL_START_FAILED',
      error instanceof Error ? error.message : 'Goal start failed.',
      {
        exitCode: ExitCode.GENERAL_ERROR,
        fix: `Check the goal.yaml for ${slug}, the project goal store and .cleo/audit.`,
      },
    );
  } finally {
    if (journal !== undefined) closeSync(journal);
  }
}
