/**
 * `cleo config migrate` — explicitly migrate legacy global `config.json` files
 * (`<cleoHome>/config.json`, `~/.cleo/config.json`) into the canonical OS
 * config directory (`getGlobalConfigPath()`).
 *
 * Thin CLI wrapper over {@link migrateGlobalConfig} from
 * `@cleocode/core/llm/global-config-migration.js`. Creates timestamped
 * backups of both target and source before atomically writing the merged
 * target at mode `0o600`, reports every conflicting key path (without values),
 * and stamps the migration marker only after a real migration.
 *
 * @task T15338
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  type GlobalConfigMigrationResult,
  migrateGlobalConfig,
} from '@cleocode/core/llm/global-config-migration.js';
import { defineCommand } from '../../lib/define-cli-command.js';
import { cliError, cliOutput } from '../../renderers/index.js';

/**
 * Result shape returned by `cleo config migrate`.
 *
 * @public
 */
export type ConfigMigrateResult = GlobalConfigMigrationResult;

/**
 * citty command — `cleo config migrate [--force] [--json]`.
 *
 * @public
 */
export const configMigrateCommand = defineCommand({
  meta: {
    name: 'migrate',
    description:
      'Migrate legacy global config.json files into the canonical OS config directory (backups taken first)',
  },
  args: {
    force: {
      type: 'boolean',
      description: 'Re-run migration even if the v2 migration marker already exists',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    const result = migrateGlobalConfig({ force: args['force'] === true });
    if (result.skippedReason === 'error') {
      cliError(
        `config migrate failed: ${result.error ?? 'unknown error'}`,
        ExitCode.GENERAL_ERROR,
        { name: 'E_CONFIG_MIGRATE_FAILED' },
      );
      process.exit(ExitCode.GENERAL_ERROR);
      return;
    }

    cliOutput(result, {
      command: 'config-migrate',
      operation: 'config.migrate',
    });
  },
});
