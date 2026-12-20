/**
 * Publish a task branch: push it and open a draft PR at the first commit
 * (T14775, Axiom lost-work lesson CF-1, EscapePlan push lesson 2026-12-10).
 *
 * Workers committed and never pushed (Axiom T3891/T3892), and nothing in CLEO
 * moved finished work off the machine: completion integrates locally and never
 * pushes. {@link publishTaskBranch} is the one push-and-PR step every worker
 * runs after its first commit (and after each later one):
 *
 * - Push only the task branch, fast-forward only (never main, never force),
 *   with no prompt (GIT_TERMINAL_PROMPT=0), a reset credential-helper list
 *   followed by gh's own helper (a slow keychain helper listed first made
 *   plain pushes hang for over a minute), and a hard timeout. The helper is
 *   passed per command; global git config is never touched.
 * - Look for an open PR for the branch before gh pr create, and again before
 *   each retry: GitHub returns transient 5xx after it has created the PR.
 * - Report the commits that were on no remote before the push, and dirty
 *   tracked files, so unsaved work is never silent.
 *
 * @task T14775
 */

import { spawnSync } from 'node:child_process';
import type { EngineResult } from '@cleocode/contracts/engine-result.js';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';

/** Default timeout for the push and each gh call, milliseconds. */
export const PUBLISH_TIMEOUT_MS = 120_000;

/** gh pr create attempts before giving up (each preceded by a PR lookup). */
export const PUBLISH_PR_CREATE_ATTEMPTS = 3;

/**
 * Strip credentials from text that is about to be shown: a user:password or
 * token in a URL, GitHub token shapes, and an Authorization header value
 * (T14808, review of #3074). git echoes a remote URL on a failed push, and the
 * URL can carry a credential.
 *
 * @param text - Process output.
 * @returns The text with each credential replaced by ***.
 */
export function redactSecrets(text: string): string {
  return (
    text
      // Everything before the LAST @ of the authority is credentials, so a password with a raw @ leaks no tail.
      .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi, '$1***@')
      .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '***')
      .replace(/(authorization:\s*)(?:(?:bearer|basic|token)\s+)?\S+/gi, '$1***')
      .replace(/(x-access-token:)[^\s@]+/gi, '$1***')
  );
}

/** Untracked paths named in a warning before the rest are only counted. */
const UNTRACKED_LISTED = 20;

/** One process run's outcome. */
export interface PublishRun {
  /** Exit code; null when the process was killed (timeout) or could not start. */
  code: number | null;
  /** Captured stdout. */
  stdout: string;
  /** Captured stderr. */
  stderr: string;
}

/** Process seams, so tests drive a fake git and a fake gh. */
export interface PublishDeps {
  /** Run git in cwd with extra env, bounded by timeoutMs. */
  git(cwd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): PublishRun;
  /** Run gh in cwd, bounded by timeoutMs. */
  gh(cwd: string, args: string[], timeoutMs: number): PublishRun;
  /** Absolute path of the gh binary, or null when none is on PATH. */
  ghPath(): string | null;
  /** Wait between gh pr create attempts. */
  sleep(ms: number): Promise<void>;
}

/** Options for {@link publishTaskBranch}. */
export interface PublishTaskBranchOpts {
  /** The task worktree (any directory inside it). */
  worktreePath: string;
  /** The task; derived from a task/T#### branch when omitted. */
  taskId?: string;
  /** PR title; defaults to the task id and branch. */
  title?: string;
  /** PR body; defaults to a body naming the task. */
  body?: string;
  /** PR base branch; defaults to origin's default branch, else main. */
  base?: string;
  /** Push only; open no PR. */
  noPr?: boolean;
  /**
   * The task's acceptance criteria (T14775 AC2): named in the default PR body's
   * Closes: line. Defaults to {@link loadTaskCriteria} for the task.
   */
  criteria?: string[];
  /** Report what would happen; push nothing, create nothing. */
  dryRun?: boolean;
  /** Timeout per push and per gh call. */
  timeoutMs?: number;
  /** Process seams (tests). */
  deps?: PublishDeps;
}

/** What {@link publishTaskBranch} did. */
export interface PublishTaskBranchResult {
  /** The task the branch belongs to. */
  taskId: string;
  /** The branch pushed. */
  branch: string;
  /** Commits on no remote before the push (the unsaved count). */
  unpushedBefore: number;
  /** Dirty tracked files at publish time (not pushed; commit them). */
  dirtyFiles: string[];
  /** Whether a push ran and succeeded. */
  pushed: boolean;
  /** The open PR for the branch, if any (found or created). */
  pr: { number: number | null; url: string; created: boolean } | null;
  /** Non-fatal notes (dirty files, PR skipped, dry run). */
  warnings: string[];
  /** A successful publish whose task still lacks verified authorship for review. */
  authorWarning?: {
    code: 'W_AUTHOR_UNPROVEN';
    reason: 'no-source' | 'task-missing' | 'lookup-failed';
    fix: string;
  };
  /** Whether nothing was written. */
  dryRun: boolean;
}

/** A publish refusal or failure, with the command that fixes it. */
export class PublishError extends Error {
  /** Stable code: E_PUBLISH_REFUSED, E_PUBLISH_PUSH_FAILED, E_PUBLISH_PR_FAILED. */
  readonly code: string;
  /** What to run to fix it. */
  readonly fix: string;
  /**
   * @param code - Stable code.
   * @param message - What went wrong.
   * @param fix - What to run.
   */
  constructor(code: string, message: string, fix: string) {
    super(message);
    this.name = 'PublishError';
    this.code = code;
    this.fix = fix;
  }
}

/** Branches publish never pushes to. */
export const PROTECTED_BRANCHES: ReadonlySet<string> = new Set([
  'main',
  'master',
  'develop',
  'development',
  'HEAD',
]);

/** A task branch: task/T####, optionally with a slug. */
const TASK_BRANCH = /^task\/(T\d+)(?:[-/].*)?$/i;

/** gh output that means a transient server failure worth a retry. */
const TRANSIENT = /\b5\d\d\b|gateway|timed? ?out|timeout|ECONNRESET|EAI_AGAIN/i;

function run(
  cmd: string,
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): PublishRun {
  const out = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: 'utf-8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { code: out.status, stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
}

/** Real process seams. */
export const defaultPublishDeps: PublishDeps = {
  git: (cwd, args, env, timeoutMs) => run('git', cwd, args, { ...process.env, ...env }, timeoutMs),
  gh: (cwd, args, timeoutMs) =>
    run('gh', cwd, args, { ...process.env, GH_PROMPT_DISABLED: '1' }, timeoutMs),
  ghPath: () => {
    const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['gh'], {
      encoding: 'utf-8',
    });
    const first = (which.stdout ?? '').split(/\r?\n/)[0]?.trim() ?? '';
    return which.status === 0 && first.length > 0 ? first : null;
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Git config pairs that make a push use only gh's credential helper: an empty
 * value resets the helper list (dropping a keychain helper listed first), then
 * gh's helper is the only one left. Passed per command with -c.
 *
 * @param ghPath - Absolute gh path, or null to fall back to gh on PATH.
 * @returns Arguments to place before the git subcommand.
 */
export function ghCredentialArgs(ghPath: string | null): string[] {
  const gh = ghPath ?? 'gh';
  const quoted = /\s/.test(gh) ? '"' + gh + '"' : gh;
  return [
    '-c',
    'credential.helper=',
    '-c',
    'credential.helper=!' + quoted + ' auth git-credential',
  ];
}

/** Environment for a push that can never prompt. */
export const PUBLISH_PUSH_ENV: NodeJS.ProcessEnv = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
  SSH_ASKPASS: '',
  GCM_INTERACTIVE: 'never',
};

function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/** The open PR for a branch, or null; throws nothing. */
function openPr(
  deps: PublishDeps,
  cwd: string,
  branch: string,
  timeoutMs: number,
): { number: number | null; url: string } | null {
  const out = deps.gh(
    cwd,
    ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url', '--limit', '1'],
    timeoutMs,
  );
  if (out.code !== 0) return null;
  try {
    const rows = JSON.parse(out.stdout || '[]') as { number?: number; url?: string }[];
    const row = rows[0];
    return row?.url ? { number: row.number ?? null, url: row.url } : null;
  } catch {
    return null;
  }
}

/**
 * Push a task branch and make sure it has an open (draft) PR.
 *
 * @param opts - Options.
 * @returns What was pushed and which PR holds it.
 * @throws {PublishError} When the branch is not a task branch, the push fails
 *   or times out, or no PR could be found or created.
 * @example
 * ~~~ts
 * const result = await publishTaskBranch({ worktreePath: process.cwd() });
 * // { taskId: 'T14775', branch: 'task/T14775-x', pushed: true, pr: { url, created: true }, ... }
 * ~~~
 */
export async function publishTaskBranch(
  opts: PublishTaskBranchOpts,
): Promise<PublishTaskBranchResult> {
  const deps = opts.deps ?? defaultPublishDeps;
  const timeoutMs = opts.timeoutMs ?? PUBLISH_TIMEOUT_MS;
  const cwd = opts.worktreePath;
  const dryRun = opts.dryRun === true;
  const quiet: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };

  const head = deps.git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], quiet, timeoutMs);
  const branch = head.stdout.trim();
  if (head.code !== 0 || branch.length === 0)
    // @sync-invariant none:local-only git push / gh PR step, no task-store write
    throw new PublishError(
      'E_PUBLISH_REFUSED',
      cwd + ' is not inside a git worktree with a branch checked out.',
      'Run it from the task worktree, or pass --path <worktree>.',
    );
  const match = TASK_BRANCH.exec(branch);
  if (PROTECTED_BRANCHES.has(branch) || !match)
    // @sync-invariant none:local-only git push / gh PR step, no task-store write
    throw new PublishError(
      'E_PUBLISH_REFUSED',
      'publish pushes only a task branch (task/T####...); ' + branch + ' is not one.',
      'Check out the task branch (git switch task/T####-<slug>) and run it again.',
    );
  const taskId = (opts.taskId ?? match[1] ?? '').toUpperCase();
  if (match[1] && match[1].toUpperCase() !== taskId)
    // @sync-invariant none:local-only git push / gh PR step, no task-store write
    throw new PublishError(
      'E_PUBLISH_REFUSED',
      'branch ' + branch + ' belongs to ' + match[1].toUpperCase() + ', not ' + taskId + '.',
      'Run it in the worktree of ' + taskId + '.',
    );

  const counted = deps.git(
    cwd,
    ['rev-list', '--count', 'HEAD', '--not', '--remotes'],
    quiet,
    timeoutMs,
  );
  const unpushedBefore = counted.code === 0 ? Number.parseInt(counted.stdout.trim(), 10) || 0 : 0;
  const status = deps.git(cwd, ['status', '--porcelain', '--untracked-files=no'], quiet, timeoutMs);
  const dirtyFiles =
    status.code === 0
      ? status.stdout
          .split(/\r?\n/)
          .filter((l) => l.length > 3)
          .map((l) => l.slice(3))
      : [];
  // Charter 4b: an untracked file that is not ignored is reported by path (never its contents).
  const others = deps.git(cwd, ['ls-files', '--others', '--exclude-standard'], quiet, timeoutMs);
  const untrackedFiles =
    others.code === 0 ? others.stdout.split(/\r?\n/).filter((l) => l.length > 0) : [];
  const warnings: string[] = [];
  if (untrackedFiles.length > 0)
    warnings.push(
      untrackedFiles.length +
        ' untracked file(s) that are not ignored are not part of the push and stay in the worktree: ' +
        untrackedFiles.slice(0, UNTRACKED_LISTED).join(', ') +
        (untrackedFiles.length > UNTRACKED_LISTED
          ? ' and ' + (untrackedFiles.length - UNTRACKED_LISTED) + ' more'
          : '') +
        '. Commit them if they belong in the PR, or ignore them.',
    );
  if (dirtyFiles.length > 0)
    warnings.push(
      dirtyFiles.length +
        ' tracked file(s) have uncommitted changes and were not pushed; commit them and publish again.',
    );

  let pushed = false;
  if (unpushedBefore > 0) {
    if (dryRun) {
      warnings.push(
        'dry run: would push ' + unpushedBefore + ' commit(s) to origin/' + branch + '.',
      );
    } else {
      const push = deps.git(
        cwd,
        [
          ...ghCredentialArgs(deps.ghPath()),
          'push',
          '--set-upstream',
          'origin',
          'HEAD:refs/heads/' + branch,
        ],
        PUBLISH_PUSH_ENV,
        timeoutMs,
      );
      if (push.code !== 0) {
        const why =
          push.code === null
            ? 'timed out after ' + Math.round(timeoutMs / 1000) + 's'
            : redactSecrets(lines(push.stderr).slice(-2).join(' '));
        // @sync-invariant none:local-only git push / gh PR step, no task-store write
        throw new PublishError(
          'E_PUBLISH_PUSH_FAILED',
          'push of ' +
            branch +
            ' failed (' +
            why +
            '); ' +
            unpushedBefore +
            ' commit(s) are still on no remote.',
          'Check gh auth status, then run cleo worktree publish ' +
            taskId +
            ' again. Never force-push.',
        );
      }
      pushed = true;
    }
  }

  if (opts.noPr === true)
    return { taskId, branch, unpushedBefore, dirtyFiles, pushed, pr: null, warnings, dryRun };

  const found = openPr(deps, cwd, branch, timeoutMs);
  if (found)
    return {
      taskId,
      branch,
      unpushedBefore,
      dirtyFiles,
      pushed,
      pr: { ...found, created: false },
      warnings,
      dryRun,
    };
  if (dryRun) {
    warnings.push('dry run: would open a draft PR for ' + branch + '.');
    return { taskId, branch, unpushedBefore, dirtyFiles, pushed, pr: null, warnings, dryRun };
  }

  let base = opts.base;
  if (!base) {
    const origin = deps.git(
      cwd,
      ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
      quiet,
      timeoutMs,
    );
    base = origin.code === 0 ? origin.stdout.trim().replace(/^origin\//, '') : 'main';
  }
  const title =
    opts.title ?? taskId + ': ' + branch.replace(/^task\/T\d+[-/]?/i, '').replace(/-/g, ' ');
  const criteria = opts.body ? [] : (opts.criteria ?? (await loadTaskCriteria(taskId)));
  const body = opts.body ?? defaultPrBody(taskId, criteria);
  let lastError = '';
  for (let attempt = 1; attempt <= PUBLISH_PR_CREATE_ATTEMPTS; attempt++) {
    const created = deps.gh(
      cwd,
      [
        'pr',
        'create',
        '--draft',
        '--base',
        base,
        '--head',
        branch,
        '--title',
        title,
        '--body',
        body,
      ],
      timeoutMs,
    );
    if (created.code === 0) {
      const url = lines(created.stdout).find((l) => l.startsWith('http')) ?? '';
      const again = openPr(deps, cwd, branch, timeoutMs);
      return {
        taskId,
        branch,
        unpushedBefore,
        dirtyFiles,
        pushed,
        pr: { number: again?.number ?? null, url: again?.url ?? url, created: true },
        warnings,
        dryRun,
      };
    }
    lastError =
      redactSecrets(lines(created.stderr).slice(-2).join(' ')) ||
      'gh exited ' + String(created.code);
    // The create may have landed before the error: look before retrying.
    const landed = openPr(deps, cwd, branch, timeoutMs);
    if (landed)
      return {
        taskId,
        branch,
        unpushedBefore,
        dirtyFiles,
        pushed,
        pr: { ...landed, created: true },
        warnings,
        dryRun,
      };
    if (!TRANSIENT.test(lastError) && created.code !== null) break;
    if (attempt < PUBLISH_PR_CREATE_ATTEMPTS) await deps.sleep(attempt * 5_000);
  }
  // @sync-invariant none:local-only git push / gh PR step, no task-store write
  throw new PublishError(
    'E_PUBLISH_PR_FAILED',
    'branch ' +
      branch +
      (pushed || unpushedBefore === 0 ? ' is on origin' : ' was not pushed') +
      ', but no PR could be opened: ' +
      lastError,
    'Run cleo worktree publish ' + taskId + ' again (it looks for an existing PR first).',
  );
}

/**
 * The default draft PR body (T14775 AC2): a Closes: line naming the task and
 * every criterion, so merge-close can bind the PR to them, then the criteria
 * text. With no criteria known it names the task with Refs: only, never a
 * blanket close.
 *
 * @param taskId - The task the branch belongs to.
 * @param criteria - The task's acceptance criteria, in order.
 * @returns The PR body.
 * @example
 * defaultPrBody('T14775', ['AC1: push', 'AC2: PR']); // 'Closes: T14775 AC1,AC2' in the body
 */
export function defaultPrBody(taskId: string, criteria: string[]): string {
  const head = 'Draft opened by cleo worktree publish at the first commit (T14775).\n\n';
  if (criteria.length === 0)
    return (
      head +
      'Refs: ' +
      taskId +
      '\n\nThe criteria could not be read; change Refs: to a Closes: line naming the task and every criterion this PR delivers before marking it ready.'
    );
  const aliases = criteria.map(
    (c, i) => /^AC\d+/i.exec(c.trim())?.[0].toUpperCase() ?? 'AC' + (i + 1),
  );
  return (
    head +
    'Closes: ' +
    taskId +
    ' ' +
    aliases.join(',') +
    '\n\n' +
    criteria
      .map((c, i) => '- ' + (/^AC\d+/i.test(c.trim()) ? c.trim() : aliases[i] + ': ' + c.trim()))
      .join('\n') +
    '\n\nTrim the Closes: line to the criteria this PR delivers before marking it ready.'
  );
}

/**
 * The text of one acceptance criterion: a free-text string, or a structured gate whose text is
 * in `description` (older rows keep it in `text`). Anything else yields ''.
 *
 * @param item - One entry of a task's acceptance list.
 * @returns The criterion text, trimmed.
 * @example
 * criterionText({ type: 'test', description: 'AC4: the suite passes' }); // 'AC4: the suite passes'
 */
export function criterionText(item: unknown): string {
  if (typeof item === 'string') return item.trim();
  if (item !== null && typeof item === 'object') {
    const o = item as { description?: unknown; text?: unknown };
    for (const v of [o.description, o.text])
      if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return '';
}

/**
 * Read a task's acceptance criteria for the PR body, string and gate criteria alike; a task
 * that cannot be read yields no criteria and the body falls back to Refs:.
 *
 * @param taskId - The task id.
 * @param read - Reads the task (tests); defaults to the task store.
 * @returns The criteria texts in order, or [] when unreadable.
 */
export async function loadTaskCriteria(
  taskId: string,
  read?: (id: string) => Promise<{ acceptance?: unknown[] } | null | undefined>,
): Promise<string[]> {
  try {
    const task = read
      ? await read(taskId)
      : await (await import('../store/tasks-sqlite.js')).getTask(taskId);
    return (task?.acceptance ?? []).map(criterionText).filter((c) => c !== '');
  } catch {
    return [];
  }
}

/**
 * Dispatch form of {@link publishTaskBranch}: a refusal or failure becomes an
 * engine error carrying its fix command.
 *
 * @param opts - Options.
 * @returns The publish result, or the error with its fix.
 * @task T14775
 */
export async function publishTaskBranchOp(
  opts: PublishTaskBranchOpts,
): Promise<EngineResult<PublishTaskBranchResult>> {
  try {
    const result = await publishTaskBranch(opts);
    // T15266: publishing already succeeded. Surface missing review provenance
    // without weakening the rules for recording a task author (T14887).
    if (!result.dryRun && result.pr !== null && result.taskId) {
      let reason: NonNullable<PublishTaskBranchResult['authorWarning']>['reason'] | undefined;
      try {
        const { ensureTaskAuthor } = await import('../tasks/auto-author.js');
        const { getProjectRoot } = await import('../paths.js');
        const author = await ensureTaskAuthor(getProjectRoot(opts.worktreePath), {
          taskId: result.taskId,
          trigger: 'publish',
          ...(result.pr.number !== null ? { prNumber: result.pr.number } : {}),
        });
        if (!author.recorded && author.reason !== 'has-author') {
          reason = author.reason ?? 'no-source';
        }
      } catch {
        reason = 'lookup-failed';
      }
      if (reason) {
        const fix =
          (reason === 'task-missing'
            ? 'Check the project and restore the missing task first. '
            : '') +
          `Only the delivering session should run cleo claim ${result.taskId} before independent review.`;
        // @sync-invariant none:local-only Post-publish warning only. No rejected or replicated write.
        result.authorWarning = { code: 'W_AUTHOR_UNPROVEN', reason, fix };
        result.warnings.push(`Could not verify the author of ${result.taskId}. ${fix}`);
      }
    }
    return engineSuccess(result);
  } catch (err) {
    if (err instanceof PublishError)
      // @sync-invariant none:local-only push/PR failure, nothing written to the task store
      return engineError<PublishTaskBranchResult>(err.code, err.message, { fix: err.fix });
    throw err;
  }
}
