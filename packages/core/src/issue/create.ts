/**
 * GitHub issue creation logic.
 *
 * Extracted from CLI issue command to core for shared use
 * by both CLI and dispatch layer.
 *
 * @task T4555
 * @epic T4820
 */

import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { boundedExecOptions } from '@cleocode/paths';
import { redactJsonText } from '@cleocode/utils';
import { BUILD_CONFIG } from '../config/build-config.js';
import { CleoError } from '../errors.js';
import { redactSecrets } from '../worktree/publish.js';
import { collectDiagnostics, formatDiagnosticsTable } from './diagnostics.js';
import { getTemplateForSubcommand } from './template-parser.js';

const CLEO_REPO = BUILD_CONFIG.repository.fullName;

/** Allowed `--severity` values for `cleo issue bug` (T13478, gh#1383). */
export const ISSUE_SEVERITIES = ['Blocker', 'Major', 'Moderate', 'Minor'] as const;

/** Allowed `--area` values for `cleo issue bug|feature` (T13478, gh#1383). */
export const ISSUE_AREAS = ['cli', 'dispatch', 'docs', 'tests', 'other'] as const;

/** Reject a value outside its declared enum, naming the allowed values. */
function assertIssueEnum(
  flag: string,
  value: string | undefined,
  allowed: readonly string[],
  hint = '',
): void {
  if (value === undefined || allowed.includes(value)) return;
  throw new CleoError(
    ExitCode.VALIDATION_ERROR,
    `Invalid --${flag} '${value}': expected one of ${allowed.join(', ')}${hint}`,
    { fix: `Pass --${flag} ${allowed[0]}` },
  );
}

/**
 * Build structured issue body with template sections.
 */
export function buildIssueBody(
  subcommand: string,
  rawBody: string,
  severity?: string,
  area?: string,
): string {
  const template = getTemplateForSubcommand(subcommand);
  const sectionLabel = template?.name ?? 'Description';

  const parts: string[] = [];
  parts.push(`### ${sectionLabel}`);
  parts.push('');
  parts.push(rawBody);

  if (severity) parts.push(`\n**Severity**: ${severity}`);
  if (area) parts.push(`**Area**: ${area}`);

  parts.push('\n### Are you using an AI agent?\n');
  parts.push('Yes - AI agent filed this issue');

  // Auto-append diagnostics
  parts.push('\n---\n');
  parts.push(formatDiagnosticsTable(collectDiagnostics()));

  return parts.join('\n');
}

/**
 * Check that gh CLI is installed and authenticated.
 */
export function checkGhCli(): void {
  try {
    execFileSync(
      'gh',
      ['--version'],
      boundedExecOptions({
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    );
  } catch {
    throw new CleoError(ExitCode.DEPENDENCY_ERROR, 'GitHub CLI (gh) is not installed', {
      fix: 'Install gh: https://cli.github.com/ or brew install gh',
    });
  }

  try {
    execFileSync(
      'gh',
      ['auth', 'status', '--hostname', 'github.com'],
      boundedExecOptions({
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    );
  } catch {
    throw new CleoError(ExitCode.DEPENDENCY_ERROR, 'GitHub CLI is not authenticated', {
      fix: "Run 'gh auth login' to authenticate",
    });
  }
}

/**
 * Add a GitHub issue via gh CLI (internal implementation).
 */
function addGhIssue(title: string, body: string, labels: string): string {
  try {
    const result = execFileSync(
      'gh',
      ['issue', 'create', '--repo', CLEO_REPO, '--title', title, '--body', body, '--label', labels],
      boundedExecOptions({
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    );
    return result.trim();
  } catch (err) {
    throw new CleoError(
      ExitCode.CONFIG_ERROR,
      `Failed to create issue: ${(err as Error).message}`,
      {
        fix: 'Check gh auth status and network connectivity',
      },
    );
  }
}

/** Replace home folders, which contain the user name, with `~` in public text (T16064). */
function hideHomePaths(text: string): string {
  const home = homedir();
  let hidden = text;
  // Some containers set HOME=/, which must not replace every slash.
  if (home.length > 1) {
    const exact = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Agents name folders after the path: `-Users-jane-app`.
    const dashed = home.replace(/[^A-Za-z0-9]/g, '-');
    hidden = text.replace(new RegExp(`(?:${exact}|(?<!\\w)${dashed})(?!\\w)`, 'gi'), '~');
  }
  // Drives can be `C:`, `/c` (Git Bash), `/mnt/c` or `\\wsl$\Ubuntu` (WSL).
  // Backslashes are doubled in pasted JSON.
  return hidden
    .replace(
      /(?<![\w.])(?:[a-z]:|(?:\/mnt)?\/[a-z]|\\+wsl[$.\w]*\\+[^\\\s]+)?(?:\/|\\+)(?:users|home)(?:\/|\\+)[^\\/\s"'`|)]+/gi,
      '~',
    )
    .replace(/(?<!\w)-Users-[^-\\/\s"'`|)]+/g, '~');
}

/**
 * What may stand in a public issue: no home folder, no token, no login in a URL (T16064). File
 * names such as `.env` stay, because `process.env` can be what the report is about.
 */
function publicText(text: string): string {
  return redactSecrets(redactJsonText(hideHomePaths(text)));
}

export interface AddIssueParams {
  issueType: string;
  title: string;
  body: string;
  severity?: string;
  area?: string;
  dryRun?: boolean;
  /** Called with the exact public text right before it is sent; not called on a dry run. */
  beforeSend?: (issue: { repo: string; title: string; labels: string; body: string }) => void;
}

export interface AddIssueResult {
  type: string;
  url?: string;
  number?: number | string;
  title: string;
  labels: string[];
  body: string;
  repo: string;
  dryRun: boolean;
}

/**
 * Add a GitHub issue for a given type (bug, feature, help).
 * Returns structured result. Does not handle CLI output or process.exit.
 *
 * Note: Named 'add' per VERB-STANDARDS.md (canonical verb for "Create new entity")
 */
export function addIssue(params: AddIssueParams): AddIssueResult {
  const { issueType, title, body, severity, area, dryRun } = params;

  assertIssueEnum(
    'severity',
    severity,
    ISSUE_SEVERITIES,
    " (P0-P3 is the 'cleo add --severity' vocabulary, not 'cleo issue')",
  );
  assertIssueEnum('area', area, ISSUE_AREAS);

  // Get template-driven label and title prefix
  const template = getTemplateForSubcommand(issueType);
  const labels = template?.labels?.join(',') ?? issueType;
  const titlePrefix = template?.title ?? '';
  const fullTitle = publicText(titlePrefix ? `${titlePrefix}${title}` : title);

  // Build structured body
  const fullBody = publicText(buildIssueBody(issueType, body, severity, area));

  if (dryRun) {
    return {
      type: issueType,
      repo: CLEO_REPO,
      title: fullTitle,
      labels: labels.split(','),
      body: fullBody,
      dryRun: true,
    };
  }

  checkGhCli();
  params.beforeSend?.({ repo: CLEO_REPO, title: fullTitle, labels, body: fullBody });
  const issueUrl = addGhIssue(fullTitle, fullBody, labels);
  const issueNumber = issueUrl.match(/(\d+)$/)?.[1] ?? 'unknown';

  return {
    type: issueType,
    url: issueUrl,
    number: parseInt(issueNumber, 10) || issueNumber,
    title: fullTitle,
    labels: labels.split(','),
    body: fullBody,
    repo: CLEO_REPO,
    dryRun: false,
  };
}
