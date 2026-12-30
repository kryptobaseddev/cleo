/**
 * `cleo hook side-file --provider claude-code`: before a file or shell tool
 * runs, store the side files it writes and refuse the clear ones (T16578).
 *
 * This is the thin part: it reads Claude Code's `PreToolUse` payload and answers
 * in its protocol. The rule and the store are in core (`harness/side-file*`).
 *
 * @task T16578
 * @task T16621
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { HookJsonValue } from '@cleocode/contracts';
import type { RefusedSideFile } from '@cleocode/core/harness/side-file-capture.js';

/** Harnesses `cleo hook side-file` answers for. */
export const SIDE_FILE_PROVIDERS = ['claude-code'] as const;

/** Longest the hook may run, below the harness's own limit of 10 seconds. */
export const SIDE_FILE_LIMIT_MS = 8_000;

/**
 * End a process that runs too long. A timer of its own could not: it never
 * fires while a file system, git or the store blocks. The killed hook has said
 * nothing and has not exited with a refusal, so the tool or the commit goes on.
 *
 * @param ms - how long the process may still run.
 * @param pid - the process; this one by default.
 */
export function limitRun(ms: number = SIDE_FILE_LIMIT_MS, pid: number = process.pid): void {
  const code =
    "const { workerData: w } = require('node:worker_threads'); setTimeout(() => process.kill(w.pid, 'SIGKILL'), w.ms)";
  new Worker(code, { eval: true, workerData: { ms, pid } }).unref();
}

type JsonObject = { readonly [key: string]: HookJsonValue };

function isRecord(value: HookJsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Text in a user turn that the harness or another agent put there. */
const NOT_THE_PERSON =
  /<(system-reminder|teammate-message|task-notification|local-command-\w+)\b[\s\S]*?<\/\1>/g;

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
    if (!isRecord(turn) || !isPersonTurn(turn)) return false;
    const content = isRecord(turn.message) ? turn.message.content : undefined;
    const parts = Array.isArray(content) ? content : [content];
    return parts.some((part) => {
      const text = isRecord(part) && part.type === 'text' ? part.text : part;
      return (
        typeof text === 'string' &&
        holdsName(text.replace(NOT_THE_PERSON, '').toLowerCase(), wanted)
      );
    });
  });
}

/**
 * Answer one `PreToolUse` payload of a file or shell tool.
 *
 * @param stdin - the payload.
 * @param env - environment (`HOME`, `CLAUDE_PROJECT_DIR`, `CLEO_SIDE_FILES`).
 * @param cwd - the hook's working directory.
 * @returns a refusal or a notice in the harness's protocol, or `''` to let the tool run.
 */
export async function sideFileHook(
  stdin: string,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): Promise<string> {
  const raw = JSON.parse(stdin) as HookJsonValue;
  if (!isRecord(raw) || typeof raw.session_id !== 'string') return '';
  const { captureSideFiles, keptText, refusalText } = await import(
    '@cleocode/core/harness/side-file-capture.js'
  );
  const { heavyHookProjectRoot } = await import('@cleocode/core/resources/heavy-command.js');
  const dir = typeof raw.cwd === 'string' ? raw.cwd : cwd;
  const root = heavyHookProjectRoot(env.CLAUDE_PROJECT_DIR || dir);
  const transcript = raw.transcript_path;
  const { readTranscriptTail } = await import('./ask-enforce-entry.js');
  const kept: RefusedSideFile[] = [];
  const refused = await captureSideFiles(
    {
      kept: (file) => kept.push(file),
      provider: 'claude-code',
      sessionId: raw.session_id,
      input: raw.tool_input,
      cwd: dir,
      project: existsSync(join(root, '.cleo')) ? root : null,
      named: (file) =>
        typeof transcript === 'string' && personNamed(readTranscriptTail(transcript), file),
    },
    env,
  );
  if (refused.length === 0 && kept.length === 0) return '';
  const answer: HookJsonValue = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      ...(refused.length > 0
        ? { permissionDecision: 'deny', permissionDecisionReason: refusalText(refused) }
        : { additionalContext: keptText(kept) }),
    },
  };
  return `${JSON.stringify(answer)}\n`;
}
