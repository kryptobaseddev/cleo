/**
 * OpenCode Install Provider
 *
 * Handles CLEO installation into OpenCode environments:
 * - Ensures AGENTS.md has CLEO @-references via CAAMP
 * - Installs the heavy-command `tool.execute.before` plugin (T12983)
 *
 * @task T5240
 * @task T9019
 * @task T12983
 */

import { join } from 'node:path';
import { ensureProviderInstructionFile } from '@cleocode/caamp';
import type { AdapterInstallProvider, InstallOptions, InstallResult } from '@cleocode/contracts';
import {
  isUserHomeDir,
  syncOpencodeHeavyCommandPlugin,
} from '../shared/heavy-command-hook-install.js';
import { getCleoTemplatesTildePath } from '../shared/paths.js';
import { ensureProjectInstructionFile } from '../shared/project-instruction-file.js';

/**
 * Install provider for OpenCode.
 *
 * Manages CLEO's integration with OpenCode by:
 * 1. Ensuring AGENTS.md contains @-references to CLEO instruction files
 *    (delegated to CAAMP's canonical {@link ensureProviderInstructionFile}).
 * 2. Installing the heavy-command plugin, when `options.heavyCommandHook` is set
 *    (T12983).
 *
 * @remarks
 * Installation is idempotent — running install multiple times on the same
 * project produces the same result.
 */
export class OpenCodeInstallProvider implements AdapterInstallProvider {
  /**
   * Install CLEO into an OpenCode project.
   *
   * @param options - Installation options including project directory
   * @returns Result describing what was installed
   */
  async install(options: InstallOptions): Promise<InstallResult> {
    const { projectDir } = options;
    const installedAt = new Date().toISOString();
    const details: Record<string, unknown> = {};

    // Step 1: Ensure AGENTS.md has @-references via CAAMP canonical API.
    const instructResult = await ensureProjectInstructionFile('opencode', projectDir, {
      scope: 'project',
      references: [`@${getCleoTemplatesTildePath()}/CLEO-INJECTION.md`, '@.cleo/memory-bridge.md'],
    });

    const instructionFileUpdated = instructResult !== null && instructResult.action !== 'intact';
    if (instructionFileUpdated) {
      details.instructionFile = join(projectDir, instructResult.instructFile);
    }
    if (instructResult === null) details.instructionFile = 'skipped'; // T13227: $HOME project

    // Step 2 (T12983): `.opencode/plugins/cleo-heavy-command.js` routes heavy
    // shell commands through `cleo run`.
    let success = true;
    if (options.heavyCommandHook !== undefined && isUserHomeDir(projectDir)) {
      details.heavyCommandHook = 'skipped';
    } else if (options.heavyCommandHook !== undefined) {
      try {
        details.heavyCommandHook = syncOpencodeHeavyCommandPlugin(
          projectDir,
          options.heavyCommandHook,
        );
      } catch (err) {
        details.settingsErrors = [err instanceof Error ? err.message : String(err)];
        success = false;
      }
    }

    return {
      success,
      installedAt,
      instructionFileUpdated,
      details,
    };
  }

  /**
   * Uninstall CLEO from the current OpenCode project.
   *
   * Does not remove AGENTS.md references (they are harmless if CLEO is not present).
   */
  async uninstall(): Promise<void> {}

  /**
   * Check whether CLEO is installed in the current environment.
   *
   * Delegates to CAAMP's instruction-file check.
   */
  async isInstalled(): Promise<boolean> {
    try {
      const result = await ensureProviderInstructionFile('opencode', process.cwd(), {
        scope: 'project',
        references: [
          `@${getCleoTemplatesTildePath()}/CLEO-INJECTION.md`,
          '@.cleo/memory-bridge.md',
        ],
      });
      return result.action === 'intact';
    } catch {
      return false;
    }
  }

  /**
   * Ensure AGENTS.md contains @-references to CLEO instruction files.
   *
   * Delegates to CAAMP's canonical {@link ensureProviderInstructionFile}.
   *
   * @param projectDir - Project root directory
   */
  async ensureInstructionReferences(projectDir: string): Promise<void> {
    await ensureProviderInstructionFile('opencode', projectDir, {
      scope: 'project',
      references: [`@${getCleoTemplatesTildePath()}/CLEO-INJECTION.md`, '@.cleo/memory-bridge.md'],
    });
  }
}
