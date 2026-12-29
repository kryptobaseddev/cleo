/**
 * The first setup's one question (T16373): Cleo Nexus, or only this computer.
 * `cleo init` asks it before it creates a project, bare `cleo` before it opens
 * the cockpit, each only at a terminal and only until it is answered once on
 * this computer (`<cleoHome>/state/nexus-setup.json`).
 *
 * With Cleo Nexus chosen it signs in through the browser and, for a project
 * Nexus already holds, pulls it here before a new project id can be made.
 * Signing in, linking, restoring and turning sync on are the functions
 * `cleo login nexus` uses; only the question and the choice are new.
 *
 * Prompts and lines go to stderr: stdout carries the command's one envelope.
 *
 * @task T16373
 */

import type { NexusFirstRunResult, NexusLoginResult, NexusNamedProject } from '@cleocode/contracts';
import {
  agentMbxLinkWarnings,
  nexusFirstRunSummary,
  runAgentMbxLinkCli,
  runNexusFirstRunCli,
} from './nexus-first-run-cli.js';
import { promptAllowed } from './prompt-allowed.js';
import { ReadlineWizardIO } from './readline-wizard-io.js';
import { terminalSafe } from './terminal-safe.js';

const QUESTION = 'Where should CLEO keep your projects?';
const USE_NEXUS =
  "Cleo Nexus: encrypted backup, and sync between your computers. Sends a project's name and Git address (like github.com/owner/repo) unencrypted";
const ONLY_HERE = 'Only on this computer';
const NEW_PROJECT = 'None of these: this is a new project';

const note = (line: string): void => {
  process.stderr.write(`${line}\n`);
};
const messageOf = (err: unknown): string =>
  terminalSafe(err instanceof Error ? err.message : String(err));

/** What the question led to. */
export interface NexusSetupAnswer {
  /**
   * - `signed-in`: Cleo Nexus was chosen and the sign-in worked.
   * - `local`: only this computer was chosen, now or earlier.
   * - `later`: not asked, or not signed in now; `cleo login nexus` is the way in.
   */
  state: 'signed-in' | 'local' | 'later';
  /** The sign-in (`signed-in` only). */
  login: NexusLoginResult | null;
}

/** Whether this computer already holds a Cleo Nexus sign-in for the configured server. */
async function signedInHere(): Promise<boolean> {
  const { NexusDeviceStore, SealedNexusDevice } = await import(
    /* webpackIgnore: true */ '@cleocode/core/cloud/nexus-device.js'
  );
  const { resolveNexusApiUrl } = await import(
    /* webpackIgnore: true */ '@cleocode/core/cloud/nexus-auth.js'
  );
  const origin = new URL(resolveNexusApiUrl()).origin;
  return (await new NexusDeviceStore().list()).some(
    (d) => d instanceof SealedNexusDevice && d.origin === origin && d.currentBearer() !== null,
  );
}

/** Sign in through the browser; Ctrl-C stops the wait, not the command. */
async function signIn(): Promise<NexusLoginResult | null> {
  const { runNexusLogin } = await import('./nexus-account-cli.js');
  const { openBrowser } = await import('../commands/web.js');
  const stop = new AbortController();
  const onInterrupt = (): void => stop.abort(new Error('stopped'));
  process.once('SIGINT', onInterrupt);
  try {
    return await runNexusLogin({}, openBrowser, stop.signal);
  } catch (err) {
    note(
      `Not signed in to Cleo Nexus (${messageOf(err)}). CLEO works on this computer; to sign in later: cleo login nexus`,
    );
    return null;
  } finally {
    process.removeListener('SIGINT', onInterrupt);
  }
}

/**
 * Ask once whether CLEO uses Cleo Nexus or only this computer, keep the answer,
 * and sign in when Nexus was chosen. Never throws: a question that cannot be
 * asked or is interrupted leaves everything local and comes back next time; a
 * sign-in that does not finish does not.
 *
 * @returns The answer, with the sign-in when there is one.
 */
export async function askNexusSetup(): Promise<NexusSetupAnswer> {
  const local: NexusSetupAnswer = { state: 'local', login: null };
  const later: NexusSetupAnswer = { state: 'later', login: null };
  try {
    const { isNexusDeviceEnabled } = await import(
      /* webpackIgnore: true */ '@cleocode/core/cloud/nexus-device.js'
    );
    const { readNexusSetupAnswer, saveNexusSetupAnswer } = await import(
      /* webpackIgnore: true */ '@cleocode/core/cloud/nexus-setup-answer.js'
    );
    const answered = readNexusSetupAnswer();
    if (answered === 'local_only' || !isNexusDeviceEnabled()) return local;
    if (answered !== null || !promptAllowed() || (await signedInHere())) return later;

    const io = new ReadlineWizardIO(process.stdin, process.stderr);
    let useNexus: boolean;
    try {
      useNexus = (await io.select(QUESTION, [USE_NEXUS, ONLY_HERE])) === USE_NEXUS;
    } finally {
      io.close();
    }
    saveNexusSetupAnswer(useNexus ? 'cloud_sync' : 'local_only');
    if (!useNexus) {
      note('CLEO stays on this computer. To use Cleo Nexus later: cleo login nexus');
      return local;
    }
  } catch (err) {
    note(`Setup of Cleo Nexus skipped (${messageOf(err)}). To set it up: cleo login nexus`);
    return later;
  }
  const login = await signIn();
  if (login === null) return later;
  for (const line of agentMbxLinkWarnings(await runAgentMbxLinkCli(login))) {
    process.stderr.write(line);
  }
  return { state: 'signed-in', login };
}

/** One project of the choice: name, organization, last sync and id, folded to one line. */
function choiceLine(p: NexusNamedProject): string {
  const org = p.organizationName ? `${p.organizationName}, ` : '';
  const sync = p.lastSyncAt ? `last sync ${p.lastSyncAt}, ` : '';
  return terminalSafe(`${p.name} (${org}${sync}${p.projectId})`);
}

/** Let the person pick the project with this repository's Git address; a match is never assumed. */
async function chooseProject(
  matches: readonly NexusNamedProject[],
  incomplete: boolean,
): Promise<NexusNamedProject | null> {
  const io = new ReadlineWizardIO(process.stdin, process.stderr);
  try {
    if (incomplete) note('Your project list was cut short, so an existing project may be missing.');
    if (matches.length === 0) {
      if (await io.confirm('Set this up as a new project?', false)) return null;
      throw new Error('the project list was cut short');
    }
    const lines = matches.map(choiceLine);
    const picked = await io.select(
      'Cleo Nexus already has this Git address. Which project is this?',
      [...lines, NEW_PROJECT],
    );
    return matches[lines.indexOf(picked)] ?? null;
  } finally {
    io.close();
  }
}

/**
 * Pull the project Cleo Nexus already holds for a directory, after a sign-in.
 *
 * @param login - The sign-in.
 * @param projectRoot - The directory being set up.
 * @returns How the pull ended, or `null` when this is a new project.
 */
export async function pullNexusProject(
  login: NexusLoginResult,
  projectRoot: string,
): Promise<NexusFirstRunResult | null> {
  const { pullExistingNexusProject } = await import(
    /* webpackIgnore: true */ '@cleocode/core/cloud/nexus-first-run.js'
  );
  note('Looking for this project in Cleo Nexus...');
  return pullExistingNexusProject(
    { apiUrl: login.apiUrl, consent: 'yes', deviceId: login.device?.deviceId ?? null, projectRoot },
    chooseProject,
  );
}

/** Whether sync runs, and if not why. */
function syncSentence(r: NexusFirstRunResult): string {
  if (r.syncOn === true) return 'Sync is on.';
  const why = r.warnings.find((w) =>
    ['W_SYNC_HELD', 'W_SYNC_DISABLED_KEPT', 'W_NEXUS_FIRST_RUN_SYNC'].includes(w.code),
  );
  return why ? terminalSafe(why.message) : 'Sync is off: automatic sync is switched off here.';
}

/**
 * The one line that says how the setup of a project ended.
 *
 * @param login - The sign-in.
 * @param r - How the pull, or the link and first backup, ended.
 * @returns The line.
 */
export function nexusSetupLine(login: NexusLoginResult, r: NexusFirstRunResult): string {
  const name = r.link?.label ? `"${terminalSafe(r.link.label)}"` : 'This project';
  if (r.state === 'restored') {
    const rows = r.restore?.snapshot?.rows ?? 0;
    return `${name} was pulled from Cleo Nexus: ${rows} rows in ${r.restore?.tables ?? 0} tables, checked against the snapshot. ${syncSentence(r)}`;
  }
  if (r.state === 'backed-up') {
    return `${name} is new in Cleo Nexus: ${r.backup?.snapshot?.rows ?? 0} rows backed up. ${syncSentence(r)}`;
  }
  if (r.state === 'on-hold') {
    return `${name} is linked to Cleo Nexus, but nothing was sent. ${syncSentence(r)}`;
  }
  const why = r.warnings[0];
  return `${nexusFirstRunSummary(login, r)}${why ? ` (${terminalSafe(why.message)})` : ''}`;
}

/**
 * Link the project just created and send its first backup, then print the
 * result line. A problem is said in the line and never fails the command.
 *
 * @param login - The sign-in.
 * @returns The result and its line.
 */
export async function linkNewNexusProject(
  login: NexusLoginResult,
): Promise<{ result: NexusFirstRunResult; line: string }> {
  const result = await runNexusFirstRunCli({ yes: true }, login);
  const line = nexusSetupLine(login, result);
  note(line);
  return { result, line };
}

/**
 * The same setup for bare `cleo`: ask, sign in, then pull the project Nexus
 * holds for this directory, or link the CLEO project it is in. Outside a
 * project with nothing to pull, the account's projects are listed.
 */
export async function runNexusSetupAtStart(): Promise<void> {
  const { login } = await askNexusSetup();
  if (login === null) return;
  const { currentNexusCloudProject } = await import(
    /* webpackIgnore: true */ '@cleocode/core/cloud/nexus-cloud.js'
  );
  const projectRoot = currentNexusCloudProject(login.apiUrl)?.root ?? process.cwd(); // CWD-OK: outside a project the working directory is what is set up
  try {
    const pulled = await pullNexusProject(login, projectRoot);
    if (pulled === null) await linkNewNexusProject(login);
    else note(nexusSetupLine(login, pulled));
  } catch (err) {
    note(`Setup of Cleo Nexus stopped (${messageOf(err)}). To continue: cleo login nexus`);
  }
  const io = new ReadlineWizardIO(process.stdin, process.stderr);
  try {
    await io.prompt('Press Enter to open CLEO.');
  } catch {
    // Ctrl-C or a closed stdin: go on.
  } finally {
    io.close();
  }
}
