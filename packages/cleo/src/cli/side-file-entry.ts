/**
 * `cleo hook side-file --provider <p>`: before a file or shell tool runs, store
 * the side files it writes and refuse the clear ones (T16578).
 *
 * This is the thin part: it reads the harness's event and answers in its
 * protocol. The rule and the store are in core (`harness/side-file*`).
 *
 * Claude Code and Codex name the transcript, where the person's own words stand.
 * Kimi and OpenCode do not, so they also send each message of the person
 * (`UserPromptSubmit`), of which only file names are kept.
 *
 * @task T16578
 * @task T16621
 */

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { HookJsonValue } from '@cleocode/contracts';
import type { RefusedSideFile } from '@cleocode/core/harness/side-file-capture.js';
import type { SideFileTurn } from '@cleocode/core/harness/side-file-take-in.js';

/** Harnesses `cleo hook side-file` answers for. */
export const SIDE_FILE_PROVIDERS = ['claude-code', 'codex', 'kimi', 'opencode'] as const;

/** One of {@link SIDE_FILE_PROVIDERS}. */
export type SideFileProvider = (typeof SIDE_FILE_PROVIDERS)[number];

type Env = Readonly<Record<string, string | undefined>>;

/** Longest the hook may run, below the harness's own limit of 10 seconds. */
export const SIDE_FILE_LIMIT_MS = 8_000;

/**
 * End a process that runs too long. A timer of its own could not: it never
 * fires while a file system, git or the store blocks. The killed hook has said
 * nothing and has not exited with a refusal, so the tool or the commit goes on.
 *
 * @param ms - how long the process may still run.
 * @param pid - the process; this one by default.
 * @returns Sets what the process says at its end: `err` on stderr, `out` on stdout (T16862).
 */
export function limitRun(
  ms: number = SIDE_FILE_LIMIT_MS,
  pid: number = process.pid,
): (last: { readonly err: string; readonly out: string }) => void {
  const code = `
    const { parentPort, workerData: w } = require('node:worker_threads');
    const { writeSync } = require('node:fs');
    let last;
    parentPort.on('message', (words) => { last = words; });
    setTimeout(() => {
      try {
        if (last) { writeSync(1, last.out); writeSync(2, last.err); }
      } finally {
        process.kill(w.pid, 'SIGKILL');
      }
    }, w.ms);`;
  const guard = new Worker(code, { eval: true, workerData: { ms, pid } });
  guard.unref();
  return (last) => guard.postMessage(last);
}

type JsonObject = { readonly [key: string]: HookJsonValue };

function isRecord(value: HookJsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** How far back the person's words count. Read only before a refusal, so rarely. */
const TRANSCRIPT_BYTES = 16 * 1024 * 1024;

/** Text in a user turn that the harness or another agent put there. */
const NOT_THE_PERSON =
  /<(system-reminder|teammate-message|task-notification|local-command-\w+)\b[\s\S]*?<\/\1>/g;

/** The person's words in one transcript line of Claude Code or Codex; `null` for any other line. */
function saidIn(turn: JsonObject): HookJsonValue | undefined | null {
  const { payload } = turn;
  if (turn.type === 'event_msg' && isRecord(payload)) {
    // Codex 0.180 writes finished items; older ones wrote `user_message`.
    const { item } = payload;
    if (isRecord(item)) return item.type === 'UserMessage' ? item.content : null;
    return payload.type === 'user_message' ? payload.message : null;
  }
  return isPersonTurn(turn) && isRecord(turn.message) ? turn.message.content : null;
}

/** The text of a message, given whole or in parts, without what others put there. */
function wordsOf(content: HookJsonValue | undefined | null): string {
  return (Array.isArray(content) ? content : [content])
    .map((part) => (isRecord(part) && part.type === 'text' ? part.text : part))
    .filter((part) => typeof part === 'string')
    .map((part) => part.replace(NOT_THE_PERSON, ''))
    .join('\n');
}

/** Whether a person wrote this turn. Claude Code writes the summary of a compacted session as a user turn. */
function isPersonTurn(turn: JsonObject): boolean {
  if (turn.type !== 'user' || turn.isMeta === true || turn.isSidechain === true) return false;
  if (turn.isCompactSummary === true) return false;
  return !isRecord(turn.origin) || turn.origin.kind === 'human';
}

/** Whether a text holds this file name, and not only as the end of a longer one. */
function holdsName(text: string, name: string): boolean {
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1))
    if (!/[\w.-]/.test(text[at - 1] ?? '') && !/[\w-]/.test(text[at + name.length] ?? ''))
      return true;
  return false;
}

/**
 * Whether the person named a file in a message of their own. Tool results,
 * turns of subagents, summaries and messages of other agents do not count.
 *
 * @param transcript - the end of the session's transcript, one JSON object per line.
 * @param file - the file's name.
 */
export function personNamed(transcript: string, file: string): boolean {
  const wanted = file.toLowerCase();
  return transcript.split('\n').some((line) => {
    if (!line.toLowerCase().includes(wanted)) return false;
    let turn: HookJsonValue;
    try {
      turn = JSON.parse(line) as HookJsonValue;
    } catch {
      return false;
    }
    return isRecord(turn) && holdsName(wordsOf(saidIn(turn)).toLowerCase(), wanted);
  });
}

/** The session of an event, its directory and project, and what the person said in it. */
async function callerOf(
  provider: SideFileProvider,
  sessionId: string,
  event: JsonObject,
  env: Env,
  cwd: string,
): Promise<SideFileTurn> {
  const [{ isNamedFile, projectOfSession }, { heavyHookProjectRoot }, { readTranscriptTail }] =
    await Promise.all([
      import('@cleocode/core/harness/side-file-capture.js'),
      import('@cleocode/core/resources/heavy-command.js'),
      import('./ask-enforce-entry.js'),
    ]);
  const dir = typeof event.cwd === 'string' ? event.cwd : cwd;
  const folders = [provider === 'claude-code' && env.CLAUDE_PROJECT_DIR, dir];
  const here = folders
    .map((folder) => folder && heavyHookProjectRoot(folder))
    // `~/.cleo` is CLEO's own home, not a project.
    .find((root) => root && root !== env.HOME && existsSync(join(root, '.cleo')));
  const transcript = event.transcript_path;
  const session = { provider, sessionId };
  return {
    ...session,
    cwd: dir,
    project: projectOfSession(session, here || null, env),
    named: (file) =>
      typeof transcript === 'string'
        ? personNamed(readTranscriptTail(transcript, TRANSCRIPT_BYTES), file)
        : isNamedFile(session, file, env),
    ...(typeof transcript === 'string' && {
      started: statSync(transcript, { throwIfNoEntry: false })?.birthtimeMs,
    }),
  };
}

/**
 * Take in the side files a session leaves behind when a turn or the session ends.
 *
 * @param provider - the harness; one without a side-file hook has nothing here.
 * @param stdin - its `Stop` or `SessionEnd` event.
 * @param env - environment, as for {@link sideFileHook}.
 * @param cwd - the hook's working directory.
 * @returns what the agent is to be told, or `''`. Silent when it was already sent on once.
 */
export async function sideFilesLeft(
  provider: string,
  stdin: string,
  env: Env,
  cwd: string,
): Promise<string> {
  const harness = SIDE_FILE_PROVIDERS.find((known) => known === provider);
  const raw = JSON.parse(stdin) as HookJsonValue;
  if (harness === undefined || !isRecord(raw) || typeof raw.session_id !== 'string') return '';
  if (raw.stop_hook_active === true) return '';
  const { leftText, takeInSideFiles } = await import('@cleocode/core/harness/side-file-take-in.js');
  const files = await takeInSideFiles(await callerOf(harness, raw.session_id, raw, env, cwd), env);
  return files.length === 0 ? '' : leftText(files);
}

/** Exit code that tells the `pre-commit` hook to stop the commit; every other one lets it pass. */
export const COMMIT_REFUSED = 3;

/** The variable each harness gives the commands of its agent. */
const AGENT_SESSION: ReadonlyArray<readonly [SideFileProvider, string]> = [
  ['claude-code', 'CLAUDE_CODE_SESSION_ID'],
  ['codex', 'CODEX_THREAD_ID'],
  ['kimi', 'KIMI_CODE_SESSION_ID'],
  ['opencode', 'OPENCODE_SESSION_ID'],
];

/**
 * Check the files an agent's commit adds, for the `pre-commit` hook.
 *
 * @param stdin - paths of the added files, one per line, relative to `cwd`.
 * @param env - environment; without a harness's session id the commit is a person's.
 * @param cwd - root of the checkout.
 * @returns why the commit must not happen, or `''`.
 */
export async function sideFilesCommitted(stdin: string, env: Env, cwd: string): Promise<string> {
  const agent = AGENT_SESSION.find(([, variable]) => env[variable]);
  if (agent === undefined) return '';
  const [provider, variable] = agent;
  const { commitText, sideFilesInCommit } = await import(
    '@cleocode/core/harness/side-file-take-in.js'
  );
  const files = await sideFilesInCommit(
    await callerOf(provider, env[variable] ?? '', { cwd }, env, cwd),
    stdin
      .split('\n')
      .filter(Boolean)
      .map((path) => join(cwd, path)),
    env,
  );
  return files.length === 0 ? '' : commitText(files);
}

const preToolUse = (answer: JsonObject): string =>
  `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...answer } })}\n`;

/** The tool must not run. */
function refusal(provider: SideFileProvider, reason: string): string {
  return provider === 'opencode'
    ? `${JSON.stringify({ refuse: reason })}\n`
    : preToolUse({ permissionDecision: 'deny', permissionDecisionReason: reason });
}

/** The tool runs, and the agent is told something beside it. */
function notice(provider: SideFileProvider, text: string): string {
  if (provider === 'kimi') return `${text}\n`; // Kimi adds plain output to the context.
  return provider === 'opencode'
    ? `${JSON.stringify({ context: text })}\n`
    : preToolUse({ additionalContext: text });
}

/**
 * Answer one event of a harness.
 *
 * @param provider - the harness.
 * @param stdin - the event.
 * @param env - environment (`HOME`, `CLAUDE_PROJECT_DIR`, `CLEO_SIDE_FILES`).
 * @param cwd - the hook's working directory.
 * @returns a refusal or a notice in the harness's protocol, or `''` to let the tool run.
 */
export async function sideFileHook(
  provider: SideFileProvider,
  stdin: string,
  env: Env,
  cwd: string,
): Promise<string> {
  const raw = JSON.parse(stdin) as HookJsonValue;
  if (!isRecord(raw) || typeof raw.session_id !== 'string') return '';
  // Codex: nothing will be written, or it is written on another machine.
  if (raw.review_only === true || raw.tool_target_is_remote === true) return '';
  const { captureSideFiles, keptText, refusalText, rememberNamedFiles } = await import(
    '@cleocode/core/harness/side-file-capture.js'
  );
  if (raw.hook_event_name === 'UserPromptSubmit') {
    rememberNamedFiles({ provider, sessionId: raw.session_id }, wordsOf(raw.prompt), env);
    return '';
  }
  const caller = await callerOf(provider, raw.session_id, raw, env, cwd);
  const kept: RefusedSideFile[] = [];
  const refused = await captureSideFiles(
    { ...caller, input: raw.tool_input, kept: (file) => kept.push(file) },
    env,
  );
  if (refused.length > 0) return refusal(provider, refusalText(refused));
  return kept.length > 0 ? notice(provider, keptText(kept)) : '';
}
