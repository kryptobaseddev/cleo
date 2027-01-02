/**
 * CLI glue for `cleo login nexus` and its guided first run (T13102): sign in,
 * then run `@cleocode/core/cloud/nexus-first-run.js` and emit one envelope
 * (`data` = the login result plus `data.firstRun`) or one human summary.
 *
 * Consent: `--yes` acts without asking; a terminal (stdin and stderr are both
 * TTYs, and not under CI) is asked on stderr; a non-interactive run outside
 * CI (an agent, a pipe, a redirected stderr) is `unattended` (T13288): it
 * links and backs up an unlinked project without asking, but never restores
 * over this copy and gets the restore command instead; CI is never asked and
 * never acts, getting the exact next command on stderr and in
 * `data.firstRun.nextCommand` (or the choices, when the next step is the
 * user's decision).
 * A first-run problem never fails the sign-in.
 *
 * No function here receives or prints a token.
 *
 * @task T13102
 * @epic T12322
 */

import type {
  NexusAgentMbxLinkResult,
  NexusAgentMbxSetupResult,
  NexusFirstRunResult,
  NexusLoginResult,
  NexusNamedProject,
} from '@cleocode/contracts';
import { isHumanOutput } from '../renderers/index.js';
import {
  emitNexusResult,
  failNexus,
  nexusLoginSummary,
  runNexusLogin,
} from './nexus-account-cli.js';
import { isCiEnv, promptAllowed } from './prompt-allowed.js';
import { ReadlineWizardIO } from './readline-wizard-io.js';
import { terminalSafe } from './terminal-safe.js';

/** Parsed citty args. */
type Args = Readonly<Record<string, unknown>>;

/** Progress lines (stderr) for the steps that take a while. */
const STEP_LINES = {
  link: 'Linking this project to Cleo Nexus (sends its name and Git address, like github.com/owner/repo)...',
  backup: 'Backing it up (encrypted)...',
  restore: 'Restoring its backup from Cleo Nexus...',
  projects: 'Looking up your Cleo Nexus projects...',
} as const;

/**
 * How the run may act: `--yes`, a terminal prompt, unattended, or never.
 * - `--yes` acts without asking.
 * - CI never acts (review LOW-3).
 * - stdin and stderr on a terminal: prompt.
 * - stdin on a terminal but stderr redirected (`cleo login 2>log`): never. A
 *   person may be at the keyboard who cannot see the question, so nothing is
 *   linked or uploaded unasked; the next commands are printed (T13321).
 * - No terminal at all (an agent): unattended (T13288), so `cleo login` alone
 *   completes the link and the first backup.
 *
 * @param args - Parsed citty args (`--yes`).
 * @param env - The environment. @defaultValue process.env
 * @param stdinTty - Whether stdin is a terminal. @defaultValue `process.stdin.isTTY`
 * @param stderrTty - Whether stderr is a terminal. @defaultValue `process.stderr.isTTY`
 * @returns The consent mode.
 */
export function consentOf(
  args: Args,
  env: NodeJS.ProcessEnv = process.env,
  stdinTty: boolean = process.stdin.isTTY === true,
  stderrTty: boolean = process.stderr.isTTY === true,
): 'yes' | 'prompt' | 'unattended' | 'never' {
  if (args['yes'] === true) return 'yes';
  if (isCiEnv(env)) return 'never';
  if (promptAllowed(env, stdinTty && stderrTty)) return 'prompt';
  return stdinTty ? 'never' : 'unattended';
}

/**
 * Run the guided first run after a sign-in. Never throws: an unexpected
 * failure becomes a `skipped` result with a warning.
 *
 * @param args - Parsed citty args (`--yes`, `--api-url`, `--read-only`).
 * @param login - The sign-in result.
 * @returns The first run's outcome.
 */
export async function runNexusFirstRunCli(
  args: Args,
  login: NexusLoginResult,
): Promise<NexusFirstRunResult> {
  const { nexusFirstRunResult, runNexusFirstRun } = await import(
    /* webpackIgnore: true */ '@cleocode/core/cloud/nexus-first-run.js'
  );
  const consent = consentOf(args);
  // Prompts go to stderr: stdout carries exactly one envelope (ADR-086).
  const io = consent === 'prompt' ? new ReadlineWizardIO(process.stdin, process.stderr) : null;
  try {
    return await runNexusFirstRun({
      apiUrl: login.apiUrl,
      consent,
      ...(io
        ? {
            confirm: (question: string, defaultYes: boolean) => io.confirm(question, defaultYes),
          }
        : {}),
      deviceId: login.device?.deviceId ?? null,
      readOnly: args['read-only'] === true,
      onStep: (step) => process.stderr.write(`${STEP_LINES[step]}\n`),
    });
  } catch (err) {
    return nexusFirstRunResult('skipped', {
      reason: 'the guided first run failed',
      warnings: [
        {
          code: 'W_NEXUS_FIRST_RUN_FAILED',
          message: err instanceof Error ? err.message : String(err),
        },
      ],
    });
  } finally {
    io?.close();
  }
}

/**
 * One line per project: name, sync state and its restore command. The name
 * and the command (which embeds the label) are server-supplied, so they are
 * folded to one line each: a label cannot forge another row (#1958 LOW-1).
 */
function projectLine(p: NexusNamedProject): string {
  const where = p.onThisDevice
    ? 'already on this machine'
    : p.hasBackup === false
      ? 'no backup yet'
      : p.lastSyncAt
        ? `last sync ${p.lastSyncAt}`
        : 'backed up';
  const command = p.restoreByNameCommand ?? p.restoreCommand;
  return `  ${terminalSafe(p.name)} (${where})${command ? `: ${terminalSafe(command)}` : ''}`;
}

/** The project list block of the human summary. */
function projectsBlock(r: NexusFirstRunResult): string {
  if (r.projects.length === 0) {
    return r.warnings.length > 0
      ? ' Your Cleo Nexus projects could not be listed (see warnings).'
      : ' This account has no Cleo Nexus projects yet: run `cleo login nexus` inside a CLEO project to link and back it up.';
  }
  return [
    ' Your Cleo Nexus projects (run a restore inside the folder it belongs in, e.g. a clone of its repository):',
    ...r.projects.map(projectLine),
  ].join('\n');
}

/**
 * The human summary of a sign-in and its first run.
 *
 * @param login - The sign-in result.
 * @param r - The first run's outcome.
 * @returns One line, or a short block when projects are listed.
 */
export function nexusFirstRunSummary(login: NexusLoginResult, r: NexusFirstRunResult): string {
  return `${outcomeLine(login, r)}${r.personal === null ? '' : PERSONAL_LINES[r.personal]}`;
}

/** What the sign-in says about the knowledge about the person, which needs no project (T16882). */
const PERSONAL_LINES: Record<NonNullable<NexusFirstRunResult['personal']>, string> = {
  here: '\nThe knowledge about you is on this computer and syncs.',
  off: '\nThe knowledge about you does not sync: its sync is turned off on this computer (see warnings).',
  missing:
    '\nYou are signed in, but the knowledge about you is not on this computer yet (see warnings).',
};

/** How the first run ended, without the knowledge about the person. */
function outcomeLine(login: NexusLoginResult, r: NexusFirstRunResult): string {
  const signedIn = nexusLoginSummary(login);
  const name = r.link?.label ? `"${terminalSafe(r.link.label)}"` : 'this project';
  switch (r.state) {
    case 'backed-up': {
      const snap = r.backup?.snapshot;
      const what =
        r.backup?.status === 'up-to-date'
          ? `the cloud already holds this state (snapshot ${snap?.checkpointId ?? 'none'})`
          : `snapshot ${snap?.checkpointId ?? 'unknown'}, ${snap?.rows ?? 0} rows`;
      return `Signed in, linked, backed up. ${signedIn} Project ${name} is linked and backed up (${what}).`;
    }
    case 'restored': {
      const what =
        r.restore?.status === 'up-to-date'
          ? 'this copy already held its newest backup'
          : `snapshot ${r.restore?.snapshot?.checkpointId ?? 'unknown'}, ${r.restore?.tables ?? 0} tables verified${r.restore?.safetyBackup ? `; the previous state is saved at ${r.restore.safetyBackup}` : ''}`;
      return `Signed in, restored, linked. ${signedIn} Project ${name} was restored from Cleo Nexus (${what}).`;
    }
    case 'restore-failed':
      return r.choices.length > 0
        ? `${signedIn} This copy has rows it never synced, so the backup was not restored. Choose one:\n${r.choices.map((c) => `  ${c.command}  (${c.effect})`).join('\n')}`
        : `${signedIn} Restoring this project's backup failed (see warnings). Next: ${r.nextCommand}`;
    case 'link-failed':
      return `${signedIn} Linking this project failed (see warnings). Next: ${r.nextCommand}`;
    case 'backup-failed':
      return `${signedIn} Project ${name} is linked, but the backup failed (see warnings). Next: ${r.nextCommand}`;
    case 'on-hold':
      return `${signedIn} Project ${name} is linked, but no backup was sent (see warnings). To try again later: ${r.nextCommand}`;
    case 'offered':
      return r.offer === 'restore'
        ? `${signedIn} Cleo Nexus holds a backup of this project that this copy never synced. To restore it here: ${r.nextCommand}`
        : `${signedIn} This project is not linked to Cleo Nexus. To link and back it up: ${r.nextCommand}`;
    case 'declined':
      return r.offer === 'restore'
        ? `${signedIn} Not restored. To restore its backup later: ${r.nextCommand}`
        : `${signedIn} Not linked. To link and back up later: ${r.nextCommand}`;
    case 'projects':
      return `${signedIn}${projectsBlock(r)}`;
    default:
      return signedIn;
  }
}

/**
 * Set up the bundled AgentMBX on a computer that has none (T16649). A terminal is asked once;
 * `--yes` (also in CI) and an unattended run (an agent) go on; else CI, a redirected stderr, a read-only sign-in and
 * an unattended run with a redirected CLEO home install nothing.
 */
async function runAgentMbxSetupCli(args: Args): Promise<NexusAgentMbxSetupResult | null> {
  const { isHomeRedirected, maintainExistingAgentMbx, setUpBundledAgentMbx } = await import(
    '@cleocode/core/orchestrate/agentmbx-host'
  );
  const asked = args['read-only'] === true ? 'never' : consentOf(args);
  // The set-up changes the agents and the services of the real home, wherever CLEO keeps its data.
  const elsewhere = asked === 'unattended' && isHomeRedirected();
  const consent = elsewhere ? 'never' : asked;
  const maintained = await maintainExistingAgentMbx({
    confirm: async (plan) => {
      if (consent !== 'prompt') return consent !== 'never';
      const io = new ReadlineWizardIO(process.stdin, process.stderr);
      try {
        return await io.confirm(
          `Update the existing AgentMBX in place? ${terminalSafe(plan.reason)}. Existing mail and signed policies stay.`,
          true,
        );
      } finally {
        io.close();
      }
    },
    onStart: () => process.stderr.write('Updating AgentMBX in place (this can take a minute)...\n'),
  });
  if (maintained) return maintained;
  const setup = await setUpBundledAgentMbx({
    confirm: async () => {
      if (consent !== 'prompt') return consent !== 'never';
      const io = new ReadlineWizardIO(process.stdin, process.stderr);
      try {
        return await io.confirm(
          `Set up AgentMBX on this computer? It runs a small background service and adds mail tools to the agents found here; every changed file is backed up first.${process.platform === 'darwin' ? ' It also downloads AgentMBX.app to ~/Applications.' : ''}`,
          true,
        );
      } finally {
        io.close();
      }
    },
    onStart: () => process.stderr.write('Setting up AgentMBX (this can take a minute)...\n'),
  });
  return setup?.state === 'declined' && consent === 'never'
    ? {
        ...setup,
        fix: 'cleo login nexus --yes',
        ...(elsewhere && {
          reason:
            'AgentMBX was not set up: this run uses another CLEO home, and the set-up would change the agents of the real one',
        }),
      }
    : setup;
}

/**
 * Link this host's AgentMBX to the account just signed in (T14917), after setting it up where
 * there is none (T16649): a Nexus
 * device assertion handed to `agentmbx login --from-cleo` on stdin, then the
 * Nexus host enrolment and `agentmbx nexus link` (T15015). Runs only with
 * device credentials. Never throws and never fails the sign-in.
 *
 * @param login - The sign-in result.
 * @param args - Parsed citty args (`--yes`, `--read-only`).
 * @returns What the link did, or `null` without device credentials.
 */
export async function runAgentMbxLinkCli(
  login: NexusLoginResult,
  args: Args = {},
): Promise<NexusAgentMbxLinkResult | null> {
  if (!login.device) return null;
  try {
    const setup = await runAgentMbxSetupCli(args);
    // An AgentMBX that was here before can be linked, also when it could not be updated.
    if (setup && !setup.installed && setup.kind !== 'upgrade') {
      const { state, reason, fix } = setup;
      return {
        state: state === 'declined' ? 'skipped' : 'failed',
        reason,
        hostId: null,
        ...(fix && { fix }),
        setup,
      };
    }
    const { ensureAgentMbxLinked } = await import(
      /* webpackIgnore: true */ '@cleocode/core/cloud/nexus-agentmbx-link.js'
    );
    process.stderr.write('Linking AgentMBX to this account...\n');
    const linked = await ensureAgentMbxLinked({ apiUrl: login.apiUrl });
    return setup ? { ...linked, setup } : linked;
  } catch (err) {
    return {
      state: 'failed',
      reason: err instanceof Error ? err.message : String(err),
      hostId: null,
    };
  }
}

/**
 * The stderr warnings for every AgentMBX link step that was skipped or failed,
 * each with its repair (T15015: a skipped step is never silent).
 *
 * @param r - The link result, or `null` when nothing was tried.
 * @returns One line per step, each ending in a newline; empty when all linked.
 */
export function agentMbxLinkWarnings(r: NexusAgentMbxLinkResult | null): string[] {
  if (r === null) return [];
  const repair = r.fix ? `; repair: ${terminalSafe(r.fix)}` : '';
  const lines: string[] = [];
  if (r.setup?.kind === 'upgrade' && r.setup.state !== 'done') {
    const { reason, fix } = r.setup;
    lines.push(
      `warning: AgentMBX needs attention: ${terminalSafe(reason ?? 'unknown')} (W_AGENTMBX_SETUP); repair: ${terminalSafe(fix ?? '')}\n`,
    );
  }
  // One that installed nothing is the reason of the link below.
  else if (r.setup?.state === 'failed' && r.setup.installed) {
    const { reason, fix } = r.setup;
    lines.push(
      `warning: AgentMBX is not wholly set up: ${terminalSafe(reason ?? 'unknown')} (W_AGENTMBX_SETUP); repair: ${terminalSafe(fix ?? '')}\n`,
    );
  }
  if (r.state !== 'linked' && r.reason) {
    const what = r.state === 'failed' ? 'AgentMBX is not linked' : 'AgentMBX link skipped';
    const code = r.state === 'failed' ? 'W_AGENTMBX_LINK' : 'W_AGENTMBX_LINK_SKIPPED';
    lines.push(`warning: ${what}: ${terminalSafe(r.reason)} (${code})${repair}\n`);
  }
  const p = r.presence;
  if (p && p.state !== 'linked' && p.reason) {
    lines.push(
      `warning: AgentMBX presence is not published to Cleo Nexus: ${terminalSafe(p.reason)} (W_AGENTMBX_PRESENCE)${repair}\n`,
    );
  }
  return lines;
}

/**
 * `cleo doctor --fix` for the AgentMBX link (T15015): when a signed-in host's
 * AgentMBX is not linked, link it (account, then Nexus presence) and print
 * the outcome or each remaining warning with its repair on stderr, so the one
 * stdout envelope stays the doctor's. Does nothing when there is nothing to
 * link. Never throws.
 */
export async function runAgentMbxDoctorFix(): Promise<void> {
  try {
    const { readAgentMbxLinkStatus } = await import(
      /* webpackIgnore: true */ '@cleocode/core/cloud/agentmbx-link-status.js'
    );
    const status = await readAgentMbxLinkStatus();
    if (status?.warning == null) return;
    const { ensureAgentMbxLinked } = await import(
      /* webpackIgnore: true */ '@cleocode/core/cloud/nexus-agentmbx-link.js'
    );
    process.stderr.write('Linking AgentMBX to this account...\n');
    const lines = agentMbxLinkWarnings(await ensureAgentMbxLinked({ apiUrl: status.apiUrl }));
    if (lines.length === 0)
      process.stderr.write('AgentMBX is linked to this Cleo Nexus account.\n');
    for (const line of lines) process.stderr.write(line);
  } catch (err) {
    process.stderr.write(
      `warning: AgentMBX link not attempted: ${terminalSafe(err instanceof Error ? err.message : String(err))} (W_AGENTMBX_LINK)\n`,
    );
  }
}

/**
 * What a first set-up installed, how to undo it, and what the person must still do in their
 * agents (T16649).
 *
 * @param r - The link result, or `null` when nothing was tried.
 * @returns A few sentences; `''` when nothing was installed.
 */
export function agentMbxSetupNote(r: NexusAgentMbxLinkResult | null): string {
  const setup = r?.setup;
  if (setup?.kind === 'upgrade' && setup.state === 'done')
    return `AgentMBX was updated in place from ${terminalSafe(setup.previousVersion ?? 'unknown')} to ${terminalSafe(setup.version ?? 'unknown')}. The upgrade did not request a new policy or mailbox. Restart affected harness sessions if they still use old tools.`;
  if (!setup?.command) return '';
  const agents = setup.restart;
  const parts = [
    `its command at ${terminalSafe(setup.command)}`,
    ...(setup.state === 'done' ? ['a background service for this computer only'] : []),
    ...(setup.app ? [`the app ${terminalSafe(setup.app)}`] : []),
    ...(agents.length > 0 ? [`mail tools in ${agents.join(', ')}`] : []),
  ];
  const installed = `AgentMBX ${terminalSafe(setup.version ?? '')} was installed: ${parts.join(', ')}. To undo it: ${terminalSafe(setup.undo ?? '')}, then delete that command${setup.app ? ' and the app' : ''}`;
  if (agents.length === 0) return installed;
  const trust = agents.includes('Codex')
    ? ' Codex asks once whether to trust the new AgentMBX hooks: review and accept them there.'
    : '';
  return `Restart these agents if they are running, so that they load AgentMBX: ${agents.join(', ')}.${trust} ${installed}`;
}

/** The AgentMBX sentence of the human summary; `''` when nothing was tried. */
export function agentMbxLinkSummary(r: NexusAgentMbxLinkResult | null): string {
  if (r === null) return '';
  const note = agentMbxSetupNote(r);
  const after = note && ` ${note}`;
  if (r.state === 'linked') {
    const done = r.setup?.state === 'done' ? 'set up and linked' : 'linked';
    return ` AgentMBX is ${done} to the same account${r.hostId ? ` (host ${terminalSafe(r.hostId)})` : ''}.${after}`;
  }
  return `${r.state === 'failed' ? ' AgentMBX is not linked (see warnings).' : ''}${after}`;
}

/**
 * `cleo login nexus`: sign in, run the guided first run, link AgentMBX to the
 * same account, print their warnings and next command to stderr, and emit the
 * result (a first-run or AgentMBX problem never fails the sign-in; a sign-in
 * failure exits non-zero through `failNexus`).
 *
 * @param args - Parsed citty args.
 * @param operation - LAFS operation id (`login.run`, `auth.login`, `llm.login`).
 * @param openBrowser - Browser opener for the device-code page.
 */
export async function runNexusLoginCommand(
  args: Args,
  operation: string,
  openBrowser: (url: string) => void,
): Promise<void> {
  let login: NexusLoginResult;
  try {
    login = await runNexusLogin(args, openBrowser);
  } catch (err) {
    failNexus(err, operation);
  }
  const firstRun = await runNexusFirstRunCli(args, login);
  const agentmbx = await runAgentMbxLinkCli(login, args);
  for (const w of firstRun.warnings)
    process.stderr.write(`warning: ${terminalSafe(w.message)} (${w.code})\n`);
  for (const line of agentMbxLinkWarnings(agentmbx)) process.stderr.write(line);
  if (!isHumanOutput()) {
    if (firstRun.nextCommand) process.stderr.write(`next: ${terminalSafe(firstRun.nextCommand)}\n`);
    for (const c of firstRun.choices)
      process.stderr.write(`choice: ${terminalSafe(c.command)}  (${terminalSafe(c.effect)})\n`);
    const note = agentMbxSetupNote(agentmbx);
    if (note) process.stderr.write(`note: ${note}\n`);
  }
  emitNexusResult(
    { ...login, firstRun, ...(agentmbx ? { agentmbx } : {}) },
    nexusFirstRunSummary(login, firstRun) + agentMbxLinkSummary(agentmbx),
    'login',
    operation,
  );
}
