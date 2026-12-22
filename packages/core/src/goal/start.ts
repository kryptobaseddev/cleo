/** Owner-only terminal launch through open-goal (T15448). */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { isatty } from 'node:tty';
import type { EngineResult, GoalRuntimeStart } from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { GOAL_SLUG_REGEX } from '@cleocode/contracts/goal-contract-schema.js';
import { boundedExecOptions } from '@cleocode/paths';
import { z } from 'zod';
import { isWithin } from '../nexus/stored-roots.js';
import { resolveSessionIdFromEnv } from '../sessions/session-id.js';
import {
  INIT_PROCESSES,
  OWNER_PROCESS_SHELLS,
  PPID_CHAIN_MAX_DEPTH,
} from '../sessions/terminal-identity.js';
import { safeParseJson } from '../store/parsers.js';
import { resolveGoalStartBin } from './runtime.js';

const launch = { source: 'command', authority: 'guardrail' } as const;
const agentMarker =
  /^(?:CLEO_(?:AGENT|PARENT_SESSION|SESSION|WORKER|ORCA|SPAWN|SUPERVISOR)|ORCA|WORKER|AGENT|CLAUDECODE|CLAUDE_CODE|CODEX|KIMI|OPENCODE|GEMINI|CURSOR|AIDER|HERMES)(?:_|$)/i;
const terminals = new Set([
  'Terminal',
  'iTerm2',
  'iTermServer',
  'ghostty',
  'Ghostty',
  'kitty',
  'alacritty',
  'wezterm-gui',
  'xterm',
  'gnome-terminal-',
  'konsole',
]);

// Environment and a PTY can both be supplied by a worker. Require a complete
// shell → terminal → init chain, using the OS ps even if PATH was replaced.
function ownerTerminal(): boolean {
  if (
    !isatty(0) ||
    !isatty(2) ||
    resolveSessionIdFromEnv() ||
    Object.keys(process.env).some((key) => agentMarker.test(key))
  )
    return false;
  let pid = process.ppid;
  let terminal = false;
  for (let depth = 0; depth < PPID_CHAIN_MAX_DEPTH && pid > 1; depth++) {
    const row = execFileSync(
      '/bin/ps',
      ['-ww', '-p', String(pid), '-o', 'ppid=,comm=,args='],
      boundedExecOptions({
        encoding: 'utf8',
        timeout: 1000,
        env: { LC_ALL: 'C' },
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
    const match = /^(\d+)\s+(\S+)\s+(.+)$/.exec(row.trim());
    if (!match) return false;
    pid = Number(match[1]);
    const command = basename(match[2]!).replace(/^-/, '');
    if (OWNER_PROCESS_SHELLS.has(command)) {
      if (terminal || !/^\S+(?:\s+(?:-[il]+|--login|--interactive))*$/.test(match[3]!))
        return false;
    } else if (depth === 0) return false;
    else if (terminals.has(command)) terminal = true;
    else if (terminal ? !INIT_PROCESSES.has(command) : command !== 'login') return false;
  }
  return terminal && pid === 1;
}

async function ownerSession(root: string): Promise<string | null> {
  try {
    if (!ownerTerminal()) return null;
    const { resolveBoundSession } = await import('../store/session-store.js');
    const bound = await resolveBoundSession(root, undefined, { readOnly: true });
    // An unbound owner shell has no CLEO session. Keep one runtime identity
    // for that shell so two starts cannot evade the one-live-goal rule.
    if (!bound) return `owner-shell-${process.ppid}`;
    const s = bound.session;
    if (
      bound.via !== 'terminal' ||
      bound.adopted ||
      s.spawnedBySessionId ||
      s.parentSessionId ||
      s.agentHandle ||
      s.agentIdentifier ||
      s.agent ||
      s.providerId
    )
      return null;
    return s.id;
  } catch {
    return null;
  }
}

function refuseLineage(root: string, slug: string): EngineResult<never> {
  let message = 'lineage-refused: goal start requires an owner terminal outside any agent lineage.';
  try {
    const cleo = join(realpathSync(root), '.cleo');
    const dir = join(cleo, 'audit');
    if (realpathSync(cleo) !== cleo || (existsSync(dir) && realpathSync(dir) !== dir)) {
      // @sync-invariant none:local-only never redirect the refusal journal
      throw new Error('unsafe audit directory');
    }
    const event = {
      timestamp: new Date().toISOString(),
      type: 'lineage-refused',
      slug: GOAL_SLUG_REGEX.test(slug) ? slug : null,
      ...launch,
    };
    mkdirSync(dir, { recursive: true });
    const fd = openSync(
      join(dir, 'goal-start.jsonl'),
      constants.O_APPEND |
        constants.O_CREAT |
        constants.O_WRONLY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    try {
      appendFileSync(fd, `${JSON.stringify(event)}\n`);
    } finally {
      closeSync(fd);
    }
  } catch {
    message += ' Could not append to .cleo/audit/goal-start.jsonl.';
  }
  // @sync-invariant none:local-only no runtime or synced state is touched
  return engineError('E_GOAL_LINEAGE_REFUSED', message, {
    exitCode: ExitCode.VALIDATION_ERROR,
    fix: 'Have the owner run cleo goal start <slug> directly in a standalone terminal.',
  });
}

function readDraft(root: string, slug: string): string {
  const config = join(root, '.cleo', 'goal-store.json');
  const goals = existsSync(config)
    ? z
        .object({ goalsDir: z.string().trim().min(1).optional() })
        .parse(JSON.parse(readFileSync(config, 'utf8'))).goalsDir
    : undefined;
  if (goals && (isAbsolute(goals) || goals.split(/[\\/]/).includes('..'))) {
    // @sync-invariant none:input-shape a goal store must stay inside its project
    throw new Error('Invalid goalsDir in .cleo/goal-store.json');
  }
  const active = join(root, goals ?? '.cleo/goals', slug, 'goal.yaml');
  const path = existsSync(active) ? active : join(root, '.opencode/goals', slug, 'goal.yaml');
  if (!isWithin(realpathSync(root), realpathSync(path)) || !statSync(path).isFile()) {
    // @sync-invariant none:input-shape refuse non-files and escapes before reading
    throw new Error('Expected a goal.yaml file inside this project');
  }
  return readFileSync(path, 'utf8');
}

const receipt = z.object({
  ok: z.literal(true),
  runId: z.string().min(1),
  slug: z.string(),
  harness: z.string().min(1),
  lock: z.string(),
}) satisfies z.ZodType<GoalRuntimeStart>;
// One fix per typed open-goal 0.13.3 refusal code (open-goal #90).
const refusalFixes: Readonly<Record<string, string>> = {
  E_SLUG: 'Check the slug with cleo goal status.',
  E_SESSION_BUSY: 'Finish or stop the goal already running in this session.',
  E_GOAL_LIVE: 'Close the live goal with cleo goal close before starting another.',
  E_CONTRACT: 'Correct goal.yaml and review it again with cleo goal start.',
  E_LOCK: 'The goal changed after review; run cleo goal start again.',
  E_TRIAGE: 'Resolve the triage findings open-goal printed, then retry.',
  E_SUPERSEDES: 'Fix the supersedes field so it names a finished goal.',
  E_WORKSPACE: 'Make the goal workspace exist and sit inside this project.',
  E_REHEARSAL: 'Make the goal checks pass a rehearsal before starting.',
  E_CAPABILITY: 'Install the harness capability open-goal reported missing.',
  E_WRITE_REFUSED: 'Make the open-goal state directory writable.',
  E_INTERRUPTED: 'Check ocg status --json <slug> before retrying.',
  E_USAGE: 'Upgrade open-goal to 0.13.3 or later.',
  E_INTERNAL: 'Report the open-goal error, then check ocg status --json <slug>.',
};
const refusal = z.object({
  ok: z.literal(false),
  code: z.string().regex(/^E_[A-Z_]+$/),
  reason: z.string().min(1),
});

/** Validate and display the goal in an owner terminal before asking the runtime to start it. */
export async function startGoal(
  slug: string,
  projectRoot: string,
): Promise<EngineResult<GoalRuntimeStart & typeof launch>> {
  const session = await ownerSession(projectRoot);
  if (!session) return refuseLineage(projectRoot, slug);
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

  const {
    contract: { parseContract, formatIssues },
  } = await import('./api.js');
  try {
    const text = readDraft(projectRoot, slug);
    const { contract, lock, issues } = parseContract(text, { slug, projectRoot });
    if (!contract) {
      // @sync-invariant none:input-shape invalid contracts never reach the runtime
      return engineError('E_VALIDATION', formatIssues(issues), {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: `Correct ${slug}/goal.yaml before starting.`,
      });
    }

    const bin = resolveGoalStartBin(projectRoot, slug);
    if (!bin.success) return bin;
    const review = [
      `Launch review — ${slug} @ ${lock}`,
      contract.title,
      contract.outcome,
      `Workspace: ${contract.workspace ?? projectRoot}`,
      ...(contract.supersedes ? [`Supersedes: ${contract.supersedes}`] : []),
      ...[...contract.criteria, ...contract.invariants].map(
        (c) => `${c.id}  ${c.statement}  ${JSON.stringify(c.check)}`,
      ),
      `Protected paths: ${contract.protect.join(', ') || 'none'}`,
      `Budget: ${JSON.stringify(contract.budget)}`,
      `Autonomy: ${JSON.stringify(contract.autonomy)}`,
      formatIssues(issues),
    ];
    process.stderr.write(`${review.map((line) => line.replace(/\p{Cc}/gu, ' ')).join('\n')}\n`);
    if (readDraft(projectRoot, slug) !== text) {
      // @sync-invariant none:local-only draft changed since validation
      return engineError('E_LOCK', 'Goal changed during launch review.', {
        exitCode: ExitCode.CONCURRENT_MODIFICATION,
        fix: `Review the new draft with cleo goal start ${slug}.`,
      });
    }

    // The bin sets source=command in admitStart and authority=guardrail in commitStart.
    const result = spawnSync(bin.data, ['start', slug, '--session', session, '--json'], {
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    // open-goal prints exactly one JSON line on stdout; anything else is unproven.
    const lines = (result.stdout ?? '').trim().split('\n');
    const body = lines.length === 1 ? safeParseJson(lines[0]!) : null;
    if (result.status === 0) {
      const parsed = receipt.safeParse(body);
      if (parsed.success && parsed.data.slug === slug && parsed.data.lock === lock)
        return engineSuccess({ ...parsed.data, ...launch });
    } else {
      const parsed = refusal.safeParse(body);
      if (parsed.success) {
        // @sync-invariant none:local-only admission refusal from the external runtime
        return engineError(parsed.data.code, parsed.data.reason, {
          exitCode: ExitCode.GENERAL_ERROR,
          fix: (
            refusalFixes[parsed.data.code] ??
            'Check cleo goal status and resolve the refusal before retrying.'
          ).replace('<slug>', slug),
        });
      }
    }
    // @sync-invariant none:local-only a missing or mismatched receipt cannot prove the run started
    return engineError(
      'E_GOAL_RUNTIME_FAILED',
      'No matching JSON start receipt. The goal may have started.',
      {
        exitCode: ExitCode.GENERAL_ERROR,
        fix: `Check ocg status --json ${slug} before retrying.`,
      },
    );
  } catch (error) {
    // @sync-invariant none:local-only contract files or terminal unavailable
    return engineError(
      'E_GOAL_START_FAILED',
      error instanceof Error ? error.message : 'Goal review failed.',
      {
        exitCode: ExitCode.GENERAL_ERROR,
        fix: `Check the goal.yaml for ${slug} and the project goal store.`,
      },
    );
  }
}
