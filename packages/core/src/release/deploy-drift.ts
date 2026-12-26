/**
 * Deployed-SHA drift (T14877): is each deployed environment running main?
 *
 * The deployed SHAs CLEO knows are the `deploy:` atoms it probed (T14083),
 * stored in task verification evidence. This module groups them by
 * environment (provider + probe host), takes the newest probe of each, and
 * compares its SHA to the local `origin/main`: commits behind, the oldest
 * merged PR not yet deployed, and the deploy command the project declares in
 * `release.deployCommands`. It never fetches and never writes: a missing
 * `origin/main` or a deployed commit the clone lacks is `unknown` with the
 * reason, and so is an environment with a deploy command but no recorded
 * deployment. Unknown is never reported as fine.
 *
 * @task T14877
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckResult, EvidenceAtom } from '@cleocode/contracts';
import { boundedExecOptions } from '@cleocode/paths';
import { discoveryEnv } from '../git/work-tree.js';
import { resolveDualScopeDbPath } from '../store/dual-scope-db.js';
import { openCleoDbSnapshot } from '../store/open-cleo-db.js';

/** The ref deployed SHAs are compared against. */
export const DEPLOY_DRIFT_MAIN_REF = 'origin/main';

/** The newest recorded deployment of one environment. */
export interface RecordedDeployment {
  /** Environment key: `<provider>:<probe host>`. */
  environment: string;
  /** Provider, as the atom names it. */
  provider: string;
  /** Provider deployment id. */
  deploymentId: string;
  /** The deployed commit (full SHA). */
  deployedSha: string;
  /** The URL CLEO probed. */
  probeUrl: string;
  /** When the probe ran (ISO 8601). */
  probedAt: string;
  /** Task the deployment was verified for. */
  taskId: string;
}

/** How one environment compares to main. */
export interface DeployDriftEntry {
  /** Environment key: `<provider>:<probe host>`, or a `release.deployCommands` key. */
  environment: string;
  /** `current` (contains main), `behind` (main has commits it lacks), or `unknown` (why in `reason`). */
  status: 'current' | 'behind' | 'unknown';
  /** The deployed commit, or null when none is recorded. */
  deployedSha: string | null;
  /** The main commit compared against, or null when the ref is unavailable. */
  mainSha: string | null;
  /** Commits on main the deployment lacks, or null when unknown. */
  commitsBehind: number | null;
  /** The oldest merged PR on main the deployment lacks, or null. */
  oldestUndeployedPr: { number: number; sha: string; subject: string } | null;
  /** The deploy command the project declares for this environment, or null. */
  deployCommand: string | null;
  /** Why the status is `unknown`, else null. */
  reason: string | null;
  /** The recorded deployment compared, or null. */
  recorded: RecordedDeployment | null;
}

/** Runs one read-only git command; its trimmed stdout, or null when it failed. */
export type DeployDriftGit = (args: readonly string[], cwd: string) => string | null;

/** Seams for {@link assessDeployDrift} and {@link checkDeployDrift} (tests). */
export interface DeployDriftOptions {
  /** Git runner (default: bounded `git` with the discovery env). */
  git?: DeployDriftGit;
  /** Recorded deployments (default: read from the project store). */
  deployments?: readonly RecordedDeployment[];
  /** Parsed `.cleo/project-context.json` (default: read from the project). */
  projectContext?: Record<string, unknown> | null;
}

const defaultGit: DeployDriftGit = (args, cwd) => {
  try {
    return execFileSync(
      'git',
      [...args],
      boundedExecOptions({
        cwd,
        encoding: 'utf-8',
        env: discoveryEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    ).trim();
  } catch {
    return null;
  }
};

/** `<provider>:<probe host>`; the raw URL when it does not parse. */
function environmentKey(provider: string, probeUrl: string): string {
  try {
    return `${provider}:${new URL(probeUrl).host}`;
  } catch {
    return `${provider}:${probeUrl}`;
  }
}

/** The `deploy:` atoms in one task's serialized verification. */
function deployAtoms(verificationJson: string): Extract<EvidenceAtom, { kind: 'deploy' }>[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(verificationJson);
  } catch {
    return [];
  }
  const evidence =
    typeof parsed === 'object' && parsed !== null && 'evidence' in parsed ? parsed.evidence : null;
  if (typeof evidence !== 'object' || evidence === null) return [];
  const atoms: Extract<EvidenceAtom, { kind: 'deploy' }>[] = [];
  for (const gate of Object.values(evidence)) {
    const list: unknown =
      typeof gate === 'object' && gate !== null && 'atoms' in gate ? gate.atoms : null;
    if (!Array.isArray(list)) continue;
    for (const atom of list as EvidenceAtom[]) if (atom?.kind === 'deploy') atoms.push(atom);
  }
  return atoms;
}

/**
 * The newest recorded deployment of each environment, from the `deploy:`
 * atoms in the project store's task verification (read-only).
 *
 * @param projectRoot - Project directory.
 * @returns One deployment per environment, sorted by environment key.
 */
export function readRecordedDeployments(projectRoot: string): RecordedDeployment[] {
  const dbPath = resolveDualScopeDbPath('project', projectRoot);
  if (!existsSync(dbPath)) return [];
  const rows: Array<{ id: string; verification_json: string }> = [];
  const snap = openCleoDbSnapshot(dbPath, { readOnly: true });
  try {
    const table = snap.db
      .prepare("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name='tasks_tasks'")
      .get();
    if (table === undefined) return [];
    rows.push(
      ...(snap.db
        .prepare(
          `SELECT id, verification_json FROM main.tasks_tasks WHERE verification_json LIKE '%"kind":"deploy"%'`,
        )
        .all() as Array<{ id: string; verification_json: string }>),
    );
  } finally {
    snap.close();
  }
  const newest = new Map<string, RecordedDeployment>();
  for (const row of rows) {
    for (const atom of deployAtoms(row.verification_json)) {
      const recorded: RecordedDeployment = {
        environment: environmentKey(atom.provider, atom.probeUrl),
        provider: atom.provider,
        deploymentId: atom.deploymentId,
        deployedSha: atom.headSha,
        probeUrl: atom.probeUrl,
        probedAt: atom.probe.probedAt,
        taskId: atom.taskId ?? row.id,
      };
      const seen = newest.get(recorded.environment);
      if (!seen || seen.probedAt < recorded.probedAt) newest.set(recorded.environment, recorded);
    }
  }
  return [...newest.values()].sort((a, b) => a.environment.localeCompare(b.environment));
}

/**
 * `release.deployCommands` from the project context: environment key (or
 * provider) to the command that deploys main there.
 *
 * @param projectContext - Parsed `.cleo/project-context.json`, or null.
 * @returns The declared commands (empty when none).
 */
export function readDeployCommands(
  projectContext: Record<string, unknown> | null,
): Record<string, string> {
  const release = projectContext?.['release'];
  const commands =
    typeof release === 'object' && release !== null && 'deployCommands' in release
      ? release.deployCommands
      : null;
  if (typeof commands !== 'object' || commands === null) return {};
  return Object.fromEntries(
    Object.entries(commands).filter(
      (e): e is [string, string] => typeof e[1] === 'string' && e[1].trim() !== '',
    ),
  );
}

/** The oldest first-parent commit in `range` whose subject names a PR. */
function oldestPr(
  git: DeployDriftGit,
  root: string,
  range: string,
): DeployDriftEntry['oldestUndeployedPr'] {
  const log = git(['log', '--reverse', '--first-parent', '--format=%H%x09%s', range], root);
  for (const line of (log ?? '').split('\n')) {
    const [sha = '', subject = ''] = line.split('\t');
    const match = /\(#(\d+)\)\s*$/.exec(subject) ?? /^Merge pull request #(\d+)/.exec(subject);
    if (match) return { number: Number(match[1]), sha, subject };
  }
  return null;
}

/**
 * Compare each recorded deployment, and each environment with a declared
 * deploy command, to `origin/main` in `repoRoot` (no fetch, no writes).
 *
 * @param repoRoot - The git checkout to read `origin/main` from.
 * @param deployments - The newest recorded deployment per environment.
 * @param deployCommands - `release.deployCommands`.
 * @param git - Git runner.
 * @returns One entry per environment.
 */
export function assessDeployDrift(
  repoRoot: string,
  deployments: readonly RecordedDeployment[],
  deployCommands: Readonly<Record<string, string>>,
  git: DeployDriftGit = defaultGit,
): DeployDriftEntry[] {
  const mainSha = git(
    ['rev-parse', '--verify', '--quiet', `${DEPLOY_DRIFT_MAIN_REF}^{commit}`],
    repoRoot,
  );
  const entries: DeployDriftEntry[] = deployments.map((recorded) => {
    const base = {
      environment: recorded.environment,
      deployedSha: recorded.deployedSha,
      mainSha,
      deployCommand:
        deployCommands[recorded.environment] ?? deployCommands[recorded.provider] ?? null,
      recorded,
    };
    const unknown = (reason: string): DeployDriftEntry => ({
      ...base,
      status: 'unknown',
      commitsBehind: null,
      oldestUndeployedPr: null,
      reason,
    });
    if (!mainSha)
      return unknown(
        `${DEPLOY_DRIFT_MAIN_REF} is not available in ${repoRoot} (no origin remote, or never fetched); run git fetch origin`,
      );
    if (git(['cat-file', '-e', `${recorded.deployedSha}^{commit}`], repoRoot) === null)
      return unknown(
        `deployed commit ${recorded.deployedSha.slice(0, 12)} is not in this clone; run git fetch origin`,
      );
    const range = `${recorded.deployedSha}..${mainSha}`;
    const count = Number.parseInt(git(['rev-list', '--count', range], repoRoot) ?? '', 10);
    if (!Number.isFinite(count)) return unknown(`git could not count ${range} in ${repoRoot}`);
    return {
      ...base,
      status: count === 0 ? 'current' : 'behind',
      commitsBehind: count,
      oldestUndeployedPr: count === 0 ? null : oldestPr(git, repoRoot, range),
      reason: null,
    };
  });
  const recordedEnvs = new Set(deployments.flatMap((d) => [d.environment, d.provider]));
  for (const [environment, command] of Object.entries(deployCommands)) {
    if (recordedEnvs.has(environment)) continue;
    entries.push({
      environment,
      status: 'unknown',
      deployedSha: null,
      mainSha,
      commitsBehind: null,
      oldestUndeployedPr: null,
      deployCommand: command,
      reason: `no deployed SHA recorded for ${environment}: verify a deployment with a deploy: evidence atom`,
      recorded: null,
    });
  }
  return entries;
}

/** Parsed `.cleo/project-context.json`, or null. */
function readProjectContext(projectRoot: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(projectRoot, '.cleo', 'project-context.json'), 'utf-8'),
    );
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** One line for an entry. */
function describe(entry: DeployDriftEntry): string {
  if (entry.status === 'unknown') return `${entry.environment}: unknown (${entry.reason})`;
  const sha = entry.deployedSha?.slice(0, 12) ?? '?';
  if (entry.status === 'current') return `${entry.environment}: current at ${sha}`;
  const pr = entry.oldestUndeployedPr
    ? `, oldest undeployed PR #${entry.oldestUndeployedPr.number}`
    : '';
  const cmd = entry.deployCommand
    ? `; deploy with: ${entry.deployCommand}`
    : '; no release.deployCommands entry names its deploy command';
  return `${entry.environment}: ${entry.commitsBehind} commit(s) behind ${DEPLOY_DRIFT_MAIN_REF} at ${sha}${pr}${cmd}`;
}

/**
 * The `deploy_drift` doctor check (T14877): `warning` when any deployed
 * environment trails `origin/main` or its deployed SHA is unknown; `passed`
 * when every one contains main, or when the project records no deployment and
 * declares no deploy (`evidence.deploySatisfies`, `release.deployCommands`).
 * A project that declares deploys but has no recorded deployment is
 * `warning` (unknown), never passed.
 *
 * @param projectRoot - Project directory (store, context and git checkout).
 * @param options - Test seams.
 * @returns The check result, with every entry in `details.environments`.
 */
export function checkDeployDrift(
  projectRoot: string,
  options: DeployDriftOptions = {},
): CheckResult {
  const base = { id: 'deploy_drift', category: 'release' } as const;
  const context =
    options.projectContext !== undefined ? options.projectContext : readProjectContext(projectRoot);
  const commands = readDeployCommands(context);
  let deployments: readonly RecordedDeployment[];
  try {
    deployments = options.deployments ?? readRecordedDeployments(projectRoot);
  } catch (err) {
    return {
      ...base,
      status: 'warning',
      message: `deployed SHAs unknown: the project store is unreadable (${err instanceof Error ? err.message : String(err)})`,
      details: { environments: [] },
      fix: 'cleo doctor',
    };
  }
  const evidence = context?.['evidence'];
  const declaresDeploys =
    Object.keys(commands).length > 0 ||
    (typeof evidence === 'object' &&
      evidence !== null &&
      'deploySatisfies' in evidence &&
      Array.isArray(evidence.deploySatisfies) &&
      evidence.deploySatisfies.length > 0);
  if (deployments.length === 0 && !declaresDeploys)
    return {
      ...base,
      status: 'passed',
      message:
        'no deployed environment: the project records no deploy: evidence and declares no deploy',
      details: { environments: [] },
      fix: null,
    };
  if (deployments.length === 0 && Object.keys(commands).length === 0)
    return {
      ...base,
      status: 'warning',
      message:
        'deployed SHA unknown: evidence.deploySatisfies declares deploys but no deploy: evidence is recorded',
      details: { environments: [] },
      fix: 'cleo verify <taskId> --gate <gate> --evidence "deploy:<provider>/<deploymentId>@<sha>|<probe-url>"',
    };
  const entries = assessDeployDrift(projectRoot, deployments, commands, options.git);
  const flagged = entries.filter((e) => e.status !== 'current');
  const fixes = [
    ...new Set(
      flagged.map((e) =>
        e.status === 'behind'
          ? (e.deployCommand ?? `deploy ${DEPLOY_DRIFT_MAIN_REF} to ${e.environment}`)
          : e.recorded === null
            ? 'cleo verify <taskId> --gate <gate> --evidence "deploy:<provider>/<deploymentId>@<sha>|<probe-url>"'
            : 'git fetch origin',
      ),
    ),
  ];
  return {
    ...base,
    status: flagged.length > 0 ? 'warning' : 'passed',
    message:
      flagged.length > 0
        ? `deployed environments not on ${DEPLOY_DRIFT_MAIN_REF}: ${flagged.map(describe).join('; ')}`
        : `every deployed environment contains ${DEPLOY_DRIFT_MAIN_REF}: ${entries.map(describe).join('; ')}`,
    details: { environments: entries },
    fix: fixes.length > 0 ? fixes.join('; ') : null,
  };
}
