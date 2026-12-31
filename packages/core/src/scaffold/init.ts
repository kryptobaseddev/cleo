/**
 * Low-level scaffolding primitives: file-existence checks, CLEO block
 * stripping, protocol section parsing, .gitignore cleanup, and git-identity
 * helpers.
 */

import { execFile } from 'node:child_process';
import { existsSync, constants as fsConstants } from 'node:fs';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { UpgradeFileJournal } from './upgrade-file-journal.js';

const execFileAsync = promisify(execFile);

/**
 * Check if a file exists and is readable.
 *
 * @param path - Absolute path to the file to check
 * @returns True if the file exists and is readable, false otherwise
 */
export async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Strip legacy CLEO:START/CLEO:END blocks from a file.
 * Called before CAAMP injection to prevent competing blocks.
 *
 * @param filePath - Absolute path to the file to strip
 */
export async function stripCLEOBlocks(filePath: string): Promise<void> {
  if (!existsSync(filePath)) return;
  const content = await readFile(filePath, 'utf8');
  const stripped = content.replace(/\n?<!-- CLEO:START[^>]*-->[\s\S]*?<!-- CLEO:END -->\n?/g, '');
  if (stripped !== content) await writeFile(filePath, stripped, 'utf8');
}

/**
 * Remove .cleo/ or .cleo entries from the project root .gitignore. The project's own rule is its
 * setting, so only an explicit `cleo upgrade --track-cleo-files` calls this (T16780).
 *
 * @param projectRoot - Absolute path to the project root directory
 * @param journal - Journal that backs the file up before it changes
 * @returns Whether any lines were removed from the .gitignore
 */
export async function removeCleoFromRootGitignore(
  projectRoot: string,
  journal?: UpgradeFileJournal,
): Promise<{ removed: boolean }> {
  const rootGitignorePath = join(projectRoot, '.gitignore');
  if (!(await fileExists(rootGitignorePath))) {
    return { removed: false };
  }
  const content = await readFile(rootGitignorePath, 'utf-8');
  const lines = content.split('\n');
  const { isCleoDirRule } = await import('../doctor/cleo-runtime-tracking.js');
  const filtered = lines.filter((line) => !isCleoDirRule(line));
  if (filtered.length === lines.length) {
    return { removed: false };
  }
  const { writeIfChanged } = await import('./upgrade-file-journal.js');
  await writeIfChanged(rootGitignorePath, filtered.join('\n'), journal);
  return { removed: true };
}

/**
 * Check whether git has a user identity field set (locally or globally).
 *
 * @param cwd - Working directory for the git command
 * @param field - Config field name, e.g. `"user.email"` or `"user.name"`
 * @param localEnv - Optional environment to use instead of `process.env`
 * @returns `true` when the field has a value, `false` when unset or git unavailable
 *
 * @task T9088 — extracted guard to avoid clobbering global git identity
 */
export async function hasGitIdentity(
  cwd: string,
  field: string,
  localEnv?: NodeJS.ProcessEnv,
): Promise<boolean> {
  try {
    const env = localEnv ?? process.env;
    const { stdout } = await execFileAsync('git', ['config', '--get', field], { cwd, env });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * File name of the on-demand protocol reference shipped beside
 * `CLEO-INJECTION.md` in the package `templates/` directory.
 *
 * `CLEO-INJECTION.md` is the always-loaded core that every session and
 * tier-1 spawn prompt carries. Reference sections (task creation, sagas,
 * nexus, orchestration, docs, evidence detail, …) live in this file, which is
 * never `@`-referenced — agents print one section on demand with
 * `cleo briefing inject --section <name>`, and tier-2 spawn prompts embed it.
 *
 * @task T12580
 */
export const CLEO_REFERENCE_TEMPLATE = 'CLEO-REFERENCE.md';

/**
 * Extract a named section delimited by
 * `<!-- CLEO-INJECTION:section=NAME -->` … `<!-- /CLEO-INJECTION:section=NAME -->`.
 *
 * @param content - Template text (core or reference).
 * @param sectionName - Section anchor name.
 * @returns The trimmed content between the anchors, or null when absent.
 */
export function extractInjectionSection(content: string, sectionName: string): string | null {
  const openTag = `<!-- CLEO-INJECTION:section=${sectionName} -->`;
  const closeTag = `<!-- /CLEO-INJECTION:section=${sectionName} -->`;
  const start = content.indexOf(openTag);
  if (start === -1) return null;
  const contentStart = start + openTag.length;
  const end = content.indexOf(closeTag, contentStart);
  if (end === -1) return null;
  return content.slice(contentStart, end).trim();
}

/**
 * List every section anchor name declared in a template, in document order.
 *
 * @param content - Template text (core or reference).
 * @returns Section names; duplicates are dropped.
 */
export function listInjectionSections(content: string): string[] {
  const names = [...content.matchAll(/<!-- CLEO-INJECTION:section=([a-z0-9-]+) -->/g)].map(
    (m) => m[1] as string,
  );
  return [...new Set(names)];
}
