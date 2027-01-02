/**
 * Cursor Install Provider
 *
 * Handles CLEO installation into Cursor environments:
 * - Ensures .cursorrules has CLEO @-references (legacy format)
 * - Creates .cursor/rules/cleo.mdc with CLEO references (modern format)
 *
 * Cursor supports two instruction file formats:
 * 1. Legacy: .cursorrules (flat file, project root)
 * 2. Modern: .cursor/rules/*.mdc (MDC format, per-rule files)
 *
 * This provider writes to both for maximum compatibility.
 *
 * @task T5240
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type EnsureProviderRuleFileResult,
  ensureProviderInstructionFile,
  ensureProviderRuleFile,
} from '@cleocode/caamp';
import type { AdapterInstallProvider, InstallOptions, InstallResult } from '@cleocode/contracts';
import { getCleoTemplatesTildePath } from '../shared/paths.js';
import { ensureProjectInstructionFile } from '../shared/project-instruction-file.js';

/** MDC frontmatter for the CLEO-owned `.cursor/rules/cleo.mdc` rule file. */
const CLEO_MDC_FRONTMATTER = [
  '---',
  'description: CLEO task management protocol references',
  'globs: "**/*"',
  'alwaysApply: true',
  '---',
  '',
].join('\n');

/**
 * Install provider for Cursor.
 *
 * Manages CLEO's integration with Cursor by:
 * 1. Creating/updating .cursorrules with @-references (legacy)
 * 2. Creating .cursor/rules/cleo.mdc with @-references (modern)
 *
 * @remarks
 * Installation is idempotent and writes to both instruction file formats
 * for maximum compatibility. The legacy `.cursorrules` file is only modified
 * if it already exists (never created from scratch). The modern MDC file
 * is always created or updated to ensure Cursor's rule engine picks it up.
 */
export class CursorInstallProvider implements AdapterInstallProvider {
  /**
   * Install CLEO into a Cursor project.
   *
   * @param options - Installation options including project directory
   * @returns Result describing what was installed
   */
  async install(options: InstallOptions): Promise<InstallResult> {
    const { projectDir } = options;
    const installedAt = new Date().toISOString();
    let instructionFileUpdated = false;
    const details: Record<string, unknown> = {};

    // Ensure instruction files have @-references via CAAMP canonical API (T1919).
    // ensureProviderInstructionFile handles the primary AGENTS.md (registry instructFile);
    // updateInstructionFiles also manages cursor-specific MDC + legacy .cursorrules formats.
    const instructionResult = await ensureProjectInstructionFile('cursor', projectDir, {});
    if (instructionResult === null) {
      // T13227: a $HOME project gets no instruction files (loaded by every
      // session under it); the Cursor rule files are skipped with it.
      details.instructionFiles = 'skipped';
    } else {
      const cursorFilesUpdated = await this.updateInstructionFiles(projectDir);
      instructionFileUpdated = instructionResult.action !== 'intact' || cursorFilesUpdated;
      if (instructionFileUpdated) {
        details.instructionFiles = this.getUpdatedFileList(projectDir);
      }
    }

    return {
      success: true,
      installedAt,
      instructionFileUpdated,
      details,
    };
  }

  /**
   * Uninstall CLEO from the current Cursor project.
   *
   * Does not remove instruction file references (they are harmless if CLEO is not present).
   */
  async uninstall(): Promise<void> {}

  /**
   * Check whether CLEO is installed in the current environment.
   *
   * Checks for .cursor/rules/cleo.mdc or .cursorrules with CLEO references.
   */
  async isInstalled(): Promise<boolean> {
    // CWD-OK: `.cursor/` is a Cursor-IDE convention rooted at the project the
    // user is *invoking* CLEO from, not a CLEO project root — Cursor itself
    // walks from cwd for its rules discovery, so we mirror that semantic.
    const mdcPath = join(process.cwd(), '.cursor', 'rules', 'cleo.mdc');
    if (existsSync(mdcPath)) {
      return true;
    }

    // CWD-OK: `.cursorrules` is the legacy Cursor-IDE rules file, same
    // cwd-rooted semantic as `.cursor/rules/` above.
    const rulesPath = join(process.cwd(), '.cursorrules');
    if (existsSync(rulesPath)) {
      try {
        const content = readFileSync(rulesPath, 'utf-8');
        const injectionRef = `@${getCleoTemplatesTildePath()}/CLEO-INJECTION.md`;
        if (content.includes(injectionRef) || content.includes('@.cleo/memory-bridge.md')) {
          return true;
        }
      } catch {
        // Fall through
      }
    }

    return false;
  }

  /**
   * Ensure instruction files contain @-references to CLEO.
   *
   * Delegates the primary AGENTS.md write to CAAMP's canonical API (T1919) and
   * also updates cursor-specific MDC + legacy .cursorrules formats.
   *
   * @param projectDir - Project root directory
   */
  async ensureInstructionReferences(projectDir: string): Promise<void> {
    await ensureProviderInstructionFile('cursor', projectDir, {});
    await this.updateInstructionFiles(projectDir);
  }

  /**
   * Update Cursor's auxiliary rule files through the CAAMP writer.
   *
   * @remarks
   * ADR-064 / T12385: both files are written by CAAMP's
   * `ensureProviderRuleFile` — locked, atomic, with references taken from the
   * provider registry — instead of raw `writeFileSync` with a local copy of
   * the references.
   *
   * - Legacy `.cursorrules` is only updated when it already exists; CLEO's
   *   references live in a CAAMP block and user text is preserved.
   * - Modern `.cursor/rules/cleo.mdc` is CLEO-owned: MDC frontmatter followed
   *   by the CAAMP block.
   *
   * @returns true if any file was created or modified
   */
  private async updateInstructionFiles(projectDir: string): Promise<boolean> {
    const results: Array<EnsureProviderRuleFileResult | null> = [
      await ensureProviderRuleFile('cursor', projectDir, {
        relativePath: '.cursorrules',
        onlyIfExists: true,
      }),
      await ensureProviderRuleFile('cursor', projectDir, {
        relativePath: join('.cursor', 'rules', 'cleo.mdc'),
        preamble: CLEO_MDC_FRONTMATTER,
      }),
    ];
    return results.some((r) => r !== null && r.action !== 'intact');
  }

  /**
   * Get list of instruction files that were updated.
   */
  private getUpdatedFileList(projectDir: string): string[] {
    const files: string[] = [];
    if (existsSync(join(projectDir, '.cursorrules'))) {
      files.push(join(projectDir, '.cursorrules'));
    }
    files.push(join(projectDir, '.cursor', 'rules', 'cleo.mdc'));
    return files;
  }
}
