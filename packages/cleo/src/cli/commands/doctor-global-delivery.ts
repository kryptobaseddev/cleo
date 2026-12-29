/**
 * `cleo doctor global-delivery` — does every harness on this machine load CLEO?
 *
 * One surface for the three things that silently break global delivery:
 * `~/.cleo` (must link to the platform data dir), the hub
 * `~/.agents/AGENTS.md` (its `@~/.cleo/templates/CLEO-INJECTION.md` reference
 * must resolve), and CLEO skill installs in every harness skills dir (each
 * must resolve; links routed through `~/.cleo` break all at once when it
 * dangles).
 *
 * Read-only by default. `--repair` relinks `~/.cleo` (preserving a live
 * foreign link or directory beside it) and relinks every dangling or
 * `~/.cleo`-routed skill entry to the physical skills dir, as a verified
 * symlink or, where links are unsupported, a copy. One receipt per run is
 * appended to `<cleoHome>/audit/global-delivery.jsonl`. `--dry-run` shows the
 * receipt without writing. `--undo` puts the instruction files of one receipt
 * back; `--keep-current` records or withdraws the consent that lets an install
 * and `cleo upgrade` refresh CLEO's own block (T16507).
 *
 * @task T12596
 * @task T12598
 */

import type { ProjectInstructionReport } from '@cleocode/contracts/caamp-markers';
import { readInstructionConsent, setInstructionConsent } from '@cleocode/core/injection';
import {
  auditGlobalDelivery,
  repairGlobalDelivery,
} from '@cleocode/core/system/global-delivery.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput } from '../renderers/index.js';

/**
 * The registered projects, repaired after the global files when `--repair` ran.
 * A dry run assumes the global repair it just planned.
 */
async function projectReport(
  result: Awaited<ReturnType<typeof repairGlobalDelivery>> | null,
  dryRun: boolean,
): Promise<ProjectInstructionReport> {
  const { checkProjectInstructions, repairProjectInstructions } = await import(
    '@cleocode/core/system/project-instructions.js'
  );
  if (result === null) return checkProjectInstructions();
  const planned = result.receipt.instructions;
  return repairProjectInstructions(
    dryRun && planned !== null
      ? {
          dryRun,
          delivered:
            planned.findings.length === 0 &&
            planned.files.every((file) => file.action === 'planned' || file.action === 'intact'),
        }
      : { dryRun },
  );
}

/**
 * `cleo doctor global-delivery` subcommand. Exits non-zero while unhealthy.
 *
 * @task T12598
 */
export const doctorGlobalDeliveryCommand = defineCommand({
  meta: {
    name: 'global-delivery',
    description:
      'Check that ~/.cleo, the global hub reference and every harness CLEO skill install ' +
      'resolve, and that every managed instruction block hashes to the current template. ' +
      'Read-only; --repair relinks them and refreshes only stale managed blocks, with a receipt ' +
      '(--dry-run to preview). --projects also covers every registered project.',
  },
  args: {
    repair: {
      type: 'boolean',
      description:
        'Relink ~/.cleo to the OS data dir and every dangling or ~/.cleo-routed skill entry ' +
        'to the physical skills dir (verified symlink, else copy), and rewrite only the stale ' +
        'CAAMP block of each provider instruction file. Appends a receipt.',
    },
    'dry-run': {
      type: 'boolean',
      description: 'With --repair: report the receipt without touching disk',
    },
    projects: {
      type: 'boolean',
      description:
        'Also list the instruction files of every registered project: linked, embedded copy, old ' +
        'copy, and CLEO text written by hand (file and line, never changed). With --repair: give ' +
        'every harness its global block, then turn the copies in the projects into links, with ' +
        'backups and one receipt',
    },
    undo: {
      type: 'string',
      description:
        'Put the instruction files of one refresh back as they were: its receipt id, or "last". ' +
        'A file changed since then is kept',
    },
    'keep-current': {
      type: 'string',
      description:
        'on: every install and cleo upgrade refreshes the block CLEO owns in your global ' +
        'instruction files (for OpenCode its entries in the config list), with a backup and a ' +
        'receipt; it creates no file and never touches text outside the block. off: stop that',
    },
    json: { type: 'boolean', description: 'Output as JSON' },
    human: { type: 'boolean', description: 'Force human-readable output' },
    quiet: { type: 'boolean', description: 'Suppress non-essential output' },
  },
  async run({ args }) {
    const dryRun = args['dry-run'] === true;
    const keepCurrent = args['keep-current'];
    if (keepCurrent !== undefined && keepCurrent !== 'on' && keepCurrent !== 'off') {
      cliError(
        `--keep-current takes on or off, not "${keepCurrent}"`,
        6,
        {
          name: 'E_VALIDATION',
          fix: 'cleo doctor global-delivery --keep-current on',
        },
        { operation: 'doctor.global-delivery.run' },
      );
      process.exitCode = 6;
      return;
    }
    if (typeof args.undo === 'string') {
      try {
        const { undoGlobalInstructions } = await import('@cleocode/caamp');
        const undone = await undoGlobalInstructions(args.undo);
        const keepCurrentSince = readInstructionConsent();
        const note =
          keepCurrentSince === null
            ? {}
            : {
                note:
                  'The next install refreshes these files again. To stop that: ' +
                  'cleo doctor global-delivery --keep-current off',
              };
        cliOutput(
          { ...undone, keepCurrentSince, ...note },
          { command: 'doctor', operation: 'doctor.global-delivery.run' },
        );
      } catch (err) {
        cliError(
          err instanceof Error ? err.message : String(err),
          4,
          { name: 'E_NOT_FOUND', fix: 'cleo doctor global-delivery --undo last' },
          { operation: 'doctor.global-delivery.run' },
        );
        process.exitCode = 4;
      }
      return;
    }
    if (keepCurrent !== undefined && !dryRun) await setInstructionConsent(keepCurrent === 'on');
    let result: Awaited<ReturnType<typeof repairGlobalDelivery>> | null = null;
    if (args.repair === true) {
      try {
        result = await repairGlobalDelivery({ dryRun, everyHarness: args.projects === true });
      } catch (err) {
        // A symlink/junction failure (e.g. Windows without Developer Mode or
        // admin). The repair rolled the previous entry back before throwing.
        const message = err instanceof Error ? err.message : String(err);
        cliError(
          message,
          1,
          {
            name: 'E_CLEO_LINK_REPAIR_FAILED',
            fix:
              'The entry that failed was restored to its previous link (~/.cleo or the skill ' +
              'link). The intent and failed receipts under <cleoHome>/audit list every planned ' +
              'entry with its previous target. On Windows enable Developer Mode or run as ' +
              'administrator, then re-run `cleo doctor global-delivery --repair`.',
          },
          { operation: 'doctor.global-delivery.run' },
        );
        process.exitCode = 1;
        return;
      }
    }
    const audit = result?.audit ?? (await auditGlobalDelivery());
    const projects = args.projects === true ? await projectReport(result, dryRun) : null;

    cliOutput(
      {
        ...audit,
        receipt: result?.receipt ?? null,
        keepCurrentSince: readInstructionConsent(),
        ...(projects ? { projects } : {}),
      },
      { command: 'doctor', operation: 'doctor.global-delivery.run' },
    );

    const refused = result?.receipt.link.action === 'refused';
    const oldCopies = (projects?.needsRepair.length ?? 0) > 0;
    if ((refused || ((!audit.healthy || oldCopies) && !dryRun)) && (process.exitCode ?? 0) === 0) {
      process.exitCode = 1;
    }
  },
});
