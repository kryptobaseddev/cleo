/**
 * `cleo doctor spotlight`: read-only macOS Spotlight indexing audit across
 * every high-churn CLEO/agent path and dev-tool cache, plus live `mds` CPU
 * and RSS metrics and exact owner remedies (T15350).
 *
 * On non-macOS platforms reports `{ supported: false }` and exits 0. Never
 * runs `sudo` or modifies Spotlight Privacy settings.
 *
 * @task T15350
 * @epic T15061
 */

import { defineCommand } from '../lib/define-cli-command.js';
import { cliOutput } from '../renderers/index.js';

/**
 * `cleo doctor spotlight` subcommand. Exits 1 on macOS when any monitored path
 * is indexed by Spotlight or could not be verified (`status === 'unknown'`), so
 * a setup check can gate on it.
 *
 * @task T15350
 */
export const doctorSpotlightCommand = defineCommand({
  meta: {
    name: 'spotlight',
    description:
      'Audit macOS Spotlight indexing on high-churn CLEO, agent, and dev-cache paths with mds CPU/RSS and exact read-only remedies.',
  },
  args: {
    timeout: {
      type: 'string',
      description: 'Per-path mdfind timeout in seconds (default: 20)',
    },
    json: { type: 'boolean', description: 'Output as JSON' },
    human: { type: 'boolean', description: 'Force human-readable output' },
    quiet: { type: 'boolean', description: 'Suppress non-essential output' },
  },
  async run({ args }) {
    const { auditSpotlight, DEFAULT_SPOTLIGHT_TIMEOUT_MS, formatSpotlightCountSummary } =
      await import('@cleocode/core/doctor/spotlight.js');
    const parsedTimeout =
      args.timeout !== undefined ? Number.parseFloat(String(args.timeout)) : Number.NaN;
    const timeoutMs =
      Number.isFinite(parsedTimeout) && parsedTimeout > 0
        ? Math.round(parsedTimeout * 1000)
        : DEFAULT_SPOTLIGHT_TIMEOUT_MS;
    const report = await auditSpotlight({ timeoutMs });
    const mdsText = `mds ${report.mdsSummary.totalCpuPercent}% CPU, ${report.mdsSummary.totalRssMib} MiB RSS`;
    let message: string;
    if (!report.supported) {
      message = `Spotlight check skipped (${report.reason ?? 'unsupported platform'}).`;
    } else if (report.ok) {
      message = `Spotlight clean across ${report.summary.clean} checked path(s) (${mdsText}).`;
    } else if (report.summary.indexed > 0) {
      const countPart =
        report.summary.totalIndexedEntries > 0
          ? `${report.summary.totalIndexedEntries.toLocaleString('en-US')} measured entries`
          : report.paths
              .filter((p) => p.indexed)
              .map((p) => formatSpotlightCountSummary(p))
              .join('; ') || 'count unknown';
      const unknownSuffix = report.summary.unknown > 0 ? `; ${report.summary.unknown} unknown` : '';
      message = `Spotlight is indexing ${report.summary.indexed} of ${report.summary.checked} path(s) (${countPart}${unknownSuffix}; ${mdsText}).`;
    } else {
      message = `Spotlight audit incomplete: ${report.summary.unknown} of ${report.summary.checked} path(s) unknown (${mdsText}).`;
    }
    cliOutput(report, { command: 'doctor', operation: 'doctor.spotlight.run', message });
    if (report.supported && !report.ok && (process.exitCode ?? 0) === 0) {
      process.exitCode = 1;
    }
  },
});
