/**
 * `cleo config show` — print the resolved CleoConfig envelope.
 *
 * Thin CLI wrapper over `resolveCleoConfig` from the CORE registry
 * (`@cleocode/core/config/registry`, T9878). Supports the cascade scope
 * selector documented by the registry: `'global'`, `'project'`, or
 * `'merged'` (default).
 *
 * @task T9887
 * @saga T9855
 * @epic E4-DOCS-SDK-BOUNDARY
 * @adr 076
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  type MergedConfig,
  type ResolveScope,
  resolveCleoConfig,
} from '@cleocode/core/config/registry';
import { getProjectRoot } from '@cleocode/core/paths.js';
import { defineCommand } from '../../lib/define-cli-command.js';
import { cliError, cliOutput } from '../../renderers/index.js';

/**
 * Result shape returned by `cleo config show`.
 *
 * Carries the resolved (or scoped) config plus the requested scope so the
 * envelope is self-describing — useful for JSON consumers chaining
 * subsequent calls.
 *
 * @public
 */
export interface ConfigShowResult {
  /** The scope that produced the contents. */
  scope: ResolveScope;
  /** The resolved config object (raw file for global/project, merged otherwise). */
  config: MergedConfig;
}

/**
 * citty command — `cleo config show [--scope ...]`.
 *
 * @public
 */
export const configShowCommand = defineCommand({
  meta: {
    name: 'show',
    description: 'Print the resolved CleoConfig envelope (default scope: merged)',
  },
  args: {
    scope: {
      type: 'string',
      description: 'Cascade scope to read: global | project | merged (default merged)',
      default: 'merged',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    const scope = parseResolveScope(args['scope'] as string | undefined);
    if (scope === null) {
      cliError(
        `config show failed: invalid --scope (must be global|project|merged)`,
        ExitCode.GENERAL_ERROR,
        { name: 'E_CONFIG_SHOW_FAILED' },
      );
      process.exit(ExitCode.GENERAL_ERROR);
      return;
    }

    try {
      const projectRoot = getProjectRoot();
      const config = await resolveCleoConfig({ scope, projectRoot });
      // T16792: every file of the asked scope that says akb is named, also one the project hides.
      for (const from of scope === 'merged' ? (['project', 'global'] as const) : [scope]) {
        const own =
          from === scope
            ? config
            : await resolveCleoConfig({ scope: from, projectRoot }).catch((): MergedConfig => ({}));
        if (!saysAkb(own)) continue;
        // Loaded only for this value, so no other config pays for the check.
        const [{ unusedAkbSetting }, { pushWarning }] = await Promise.all([
          import('@cleocode/core/config'),
          import('@cleocode/core/output'),
        ]);
        const message = await unusedAkbSetting(from);
        if (message)
          pushWarning({ code: 'W_MEMORY_BACKEND_UNAVAILABLE', message, severity: 'warn' });
      }
      const result: ConfigShowResult = { scope, config };
      cliOutput(result, {
        command: 'config-show',
        operation: 'config.show',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      cliError(`config show failed: ${message}`, ExitCode.GENERAL_ERROR, {
        name: 'E_CONFIG_SHOW_FAILED',
      });
      process.exit(ExitCode.GENERAL_ERROR);
    }
  },
});

/** Whether a config sets `brain.backend` to `akb` (T16792). @internal */
function saysAkb({ brain }: MergedConfig): boolean {
  return (
    typeof brain === 'object' && brain !== null && 'backend' in brain && brain.backend === 'akb'
  );
}

/**
 * Validate a string against the `ResolveScope` union. Returns `null` for
 * unknown inputs so the caller can emit a typed envelope error.
 *
 * @internal
 */
function parseResolveScope(raw: string | undefined): ResolveScope | null {
  const value = raw ?? 'merged';
  if (value === 'global' || value === 'project' || value === 'merged') {
    return value;
  }
  return null;
}
