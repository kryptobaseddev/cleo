/**
 * Whether a person sits at a harness session now (T16862), from the harness's own record of the
 * inputs of that session. An open question dialog stops an agent until somebody answers, so it is
 * worth opening only for somebody who is there.
 *
 * A prompt that a person typed, a dialog that a person answered and a plan that a person approved count. Mail, task notifications,
 * messages of other agents and a dialog that closed by itself do not. Some hosts pass on an input
 * without saying who wrote it. Such an input never proves a person, but when even the newest one is
 * too old, nobody is there.
 *
 * @task T16862
 */

import { hash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { HookJsonValue } from '@cleocode/contracts';
import { claudeSessionFolder, codexHome } from '../paths.js';

type Env = Readonly<Record<string, string | undefined>>;
type JsonObject = { readonly [key: string]: HookJsonValue };

/**
 * Minutes without an input after which nobody counts as present. Measured on 216 answered dialogs:
 * the 50 that this refuses had stopped their session for 287 hours.
 */
export const PERSON_LIMIT_MINUTES = 30;

/** Most bytes read from the end of a session file. It ends sooner, at the time limit. */
const MAX_TAIL_BYTES = 64 * 1024 * 1024;

const MINUTE = 60_000;

/** Whether a person is there, and the fact that says so. */
export interface PersonPresence {
  /** `unknown` when the harness does not tell. It is never a guess for either side. */
  readonly state: 'here' | 'away' | 'unknown';
  readonly reason: string;
}

const isRecord = (value: HookJsonValue | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Text in a user turn that the harness or another agent put there. */
const NOT_THE_PERSON =
  /<(system-reminder|teammate-message|task-notification|local-command-\w+)\b[\s\S]*?<\/\1>/g;

/** The line with which AgentMBX wakes a session. */
const MAIL = /^\s*\[(?:agent)?mbx\b/i;

/** Whether a text holds words that a person may have written. */
const mayBeWords = (text: string): boolean => {
  const rest = text.replace(NOT_THE_PERSON, '').trim();
  return rest !== '' && !MAIL.test(rest);
};

/** Whether the content of a message may come from a person: words, or a picture. */
function mayBeInput(content: HookJsonValue | undefined): boolean {
  if (typeof content === 'string') return mayBeWords(content);
  if (!Array.isArray(content)) return false;
  if (content.some((part) => isRecord(part) && part.type === 'tool_result')) return false;
  return content.some((part) =>
    isRecord(part) && typeof part.text === 'string' ? mayBeWords(part.text) : isRecord(part),
  );
}

/** A dialog that a person answered. One that closed after its idle time names that time. */
const isAnsweredDialog = (result: HookJsonValue | undefined): boolean =>
  isRecord(result) &&
  Array.isArray(result.questions) &&
  isRecord(result.answers) &&
  Object.keys(result.answers).length > 0 &&
  result.afkTimeoutMs === undefined;

/** A plan that a person approved. A teammate's (`isAgent`) is approved by its lead. */
const isApprovedPlan = (result: HookJsonValue | undefined): boolean =>
  isRecord(result) && typeof result.plan === 'string' && result.isAgent === false;

/** The author an origin names. Without one nobody knows, however the input was typed or queued. */
const authorNamed = (origin: HookJsonValue | undefined): 'person' | 'unnamed' | null =>
  !isRecord(origin) ? 'unnamed' : origin.kind === 'human' ? 'person' : null;

/** Who may have written one line of a session file of Claude Code or Codex. */
function authorOf(line: JsonObject): 'person' | 'unnamed' | null {
  const { payload, message, origin, attachment } = line;
  if (line.type === 'attachment') {
    // What came while the agent worked. Claude Code names its author, also for its own notices.
    if (!isRecord(attachment) || attachment.type !== 'queued_command') return null;
    if (line.isSidechain === true || attachment.isMeta === true) return null;
    return mayBeInput(attachment.prompt) ? authorNamed(attachment.origin) : null;
  }
  if (line.type === 'event_msg' && isRecord(payload)) {
    // Codex 0.180 writes finished items; older ones wrote `user_message`. Neither names an author.
    const { item } = payload;
    const said = isRecord(item)
      ? item.type === 'UserMessage' && mayBeInput(item.content)
      : payload.type === 'user_message' && mayBeInput(payload.message);
    return said ? 'unnamed' : null;
  }
  if (line.type !== 'user' || line.isSidechain === true) return null;
  if (isAnsweredDialog(line.toolUseResult) || isApprovedPlan(line.toolUseResult)) return 'person';
  if (line.isMeta === true || line.isCompactSummary === true) return null;
  if (!isRecord(message) || !mayBeInput(message.content)) return null;
  return line.promptSource === 'system' ? null : authorNamed(origin);
}

/** Lines that are written when they happen. Others, like a file snapshot, can carry an older time. */
const TURNS = new Set(['user', 'assistant', 'system', 'event_msg', 'response_item', 'attachment']);

/** The newest inputs of a session file, and whether it was read back to `since`. */
function inputsSince(file: string, since: number) {
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    for (let length = 1024 * 1024; ; length *= 4) {
      const tail = Buffer.alloc(Math.min(size, length, MAX_TAIL_BYTES));
      readSync(fd, tail, 0, tail.length, size - tail.length);
      const lines = tail.toString('utf-8').split('\n');
      // A tail that starts inside the file starts inside a line.
      if (tail.length < size) lines.shift();
      const newest: { person?: number; unnamed?: number } = {};
      let reached = false;
      for (const text of lines.reverse()) {
        // Only a line that is too old or may be an input is parsed. A long answer is not.
        const seen = Date.parse(/"timestamp":\s*"([^"]{10,40})"/.exec(text)?.[1] ?? '');
        if (!(seen < since) && !/"(?:user|event_msg|queued_command)"/.test(text)) continue;
        let line: HookJsonValue;
        try {
          line = JSON.parse(text) as HookJsonValue;
        } catch {
          continue;
        }
        // The time of the line itself: a tool result can hold older ones.
        const at = isRecord(line) ? Date.parse(String(line.timestamp)) : Number.NaN;
        if (Number.isNaN(at) || !isRecord(line) || !TURNS.has(String(line.type))) continue;
        if (at < since) {
          // An attachment can wait in the queue before it is written.
          if (isRecord(line) && line.type === 'attachment') continue;
          reached = true;
          break;
        }
        const author = authorOf(line);
        if (author !== null) newest[author] ??= at;
        if (author === 'person') return { ...newest, reached: true };
      }
      if (reached || tail.length === size || tail.length === MAX_TAIL_BYTES)
        return { ...newest, reached };
    }
  } finally {
    closeSync(fd);
  }
}

/** The time limit in minutes: `CLEO_ASK_PERSON_MINUTES`, else {@link PERSON_LIMIT_MINUTES}. */
export function personLimitMinutes(env: Env): number {
  const given = Number(env.CLEO_ASK_PERSON_MINUTES);
  return Number.isFinite(given) && given > 0 ? given : PERSON_LIMIT_MINUTES;
}

/**
 * Whether a person sits at the session of a transcript.
 *
 * @param transcript - The session file of Claude Code or Codex; undefined when none is known.
 * @param env - Environment with the time limit.
 * @returns The state with its reason. Unreadable or unnamed evidence is `unknown`.
 */
export function personPresent(transcript: string | undefined, env: Env): PersonPresence {
  const limit = personLimitMinutes(env);
  const now = Date.now();
  let found: ReturnType<typeof inputsSince>;
  try {
    if (!transcript) throw new Error('no session file');
    found = inputsSince(transcript, now - limit * MINUTE);
  } catch {
    return { state: 'unknown', reason: 'CLEO cannot read the inputs of this session' };
  }
  const ago = (at: number): string => `${Math.max(0, Math.floor((now - at) / MINUTE))} minutes ago`;
  if (found.person !== undefined)
    return {
      state: 'here',
      reason: `a person typed or answered in this session ${ago(found.person)}`,
    };
  if (found.unnamed !== undefined)
    return {
      state: 'unknown',
      reason: `the last input of this session, ${ago(found.unnamed)}, does not say whether a person wrote it`,
    };
  return found.reached
    ? {
        state: 'away',
        reason: `no person typed or answered in this session in the last ${limit} minutes`,
      }
    : { state: 'unknown', reason: 'this session holds no input of a person yet' };
}

/** The session file of the harness this process runs in, when it is Claude Code or Codex. */
function callerTranscript(root: string, env: Env): string | undefined {
  const session = env.CLAUDE_CODE_SESSION_ID;
  if (session) {
    const own = claudeSessionFolder(root, env);
    const projects = dirname(own);
    const names = existsSync(projects) ? readdirSync(projects) : [];
    // A session stays in the folder it was started in, which need not be this project.
    return [own, ...names.map((name) => join(projects, name))]
      .map((folder) => join(folder, `${session}.jsonl`))
      .find((file) => existsSync(file));
  }
  const thread = env.CODEX_THREAD_ID;
  // The id of a Codex session starts with the time of its start, and its file lies under that day.
  const started = Number.parseInt(thread?.replaceAll('-', '').slice(0, 12) ?? '', 16);
  if (!thread || !started) return undefined;
  for (const day of [0, -1, 1]) {
    const date = new Date(started + day * 24 * 60 * MINUTE).toISOString().slice(0, 10);
    const folder = join(codexHome(env), 'sessions', ...date.split('-'));
    const name = existsSync(folder) && readdirSync(folder).find((n) => n.includes(thread));
    if (name) return join(folder, name);
  }
  return undefined;
}

/**
 * Whether this process runs in a Claude Code session where nobody sits. Only there a hook sees the
 * answer of a later dialog.
 *
 * @param root - Project root.
 * @param env - Environment of the caller.
 * @returns False when somebody is there or nobody can tell.
 */
export function nobodyAtClaude(root: string, env: Env): boolean {
  return (
    Boolean(env.CLAUDE_CODE_SESSION_ID) &&
    personPresent(callerTranscript(root, env), env).state === 'away'
  );
}

/** What `cleo ask` says about a dialog, beside the stored question. */
export interface DialogAdvice {
  /** `open`: a person is there. `skip`: none is. `unknown`: CLEO cannot tell, and does not guess. */
  readonly open: 'open' | 'skip' | 'unknown';
  readonly reason: string;
  /** The next step. */
  readonly next: string;
}

/** What the agent does while nobody answers. No approval is loosened by going on. */
const GO_ON =
  'leave what it asks about undone until it is answered, and go on with other work (`cleo next`)';

/**
 * Whether the caller opens a dialog for a question that is stored now.
 *
 * @param root - Project root.
 * @param decisionId - The stored question. It is shown at the person's next input when no dialog opens.
 * @param tool - The question tool of the caller's harness, or null.
 * @param env - Environment of the caller.
 * @returns The advice with its reason.
 */
export function dialogAdvice(
  root: string,
  decisionId: string,
  tool: string | null,
  env: Env,
): DialogAdvice {
  const skip = (open: 'skip' | 'unknown', reason: string): DialogAdvice => {
    const shown = rememberUnseen(root, [decisionId], env);
    const where = shown
      ? "at the person's next input here and in `cleo briefing`"
      : 'in `cleo briefing`';
    return {
      open,
      reason,
      next: `Open no dialog. The question is stored and shown ${where}; ${GO_ON}.`,
    };
  };
  if (env.CLEO_AGENT_ROLE === 'worker' || env.CLEO_AGENT_ROLE === 'subagent')
    return skip('skip', 'a subagent never asks the person; its orchestrator does');
  if (!tool) return skip('skip', 'this process has no question dialog');
  const { state, reason } = personPresent(callerTranscript(root, env), env);
  if (state !== 'here') return skip(state === 'away' ? 'skip' : 'unknown', reason);
  return { open: 'open', reason, next: `Open it now with \`${tool}\`, in the same words.` };
}

/**
 * The refusal of a dialog where nobody sits. It never lets an unsaved question look safe.
 *
 * @param reason - Why nobody is there, from {@link personPresent}.
 * @param saved - `shown`: stored, and shown at the next input here. `briefing`: stored, and only
 *   `cleo briefing` lists it. Otherwise why it could not be stored.
 * @returns The text for the agent.
 */
export function dialogRefusal(
  reason: string,
  saved: 'shown' | 'briefing' | { readonly notStored: string },
): string {
  const why = `CLEO keeps this question dialog closed: ${reason}.`;
  if (typeof saved === 'string')
    return `${why} The question is stored and ${
      saved === 'shown' ? "shown at the person's next input" : 'listed in `cleo briefing`'
    }; open no dialog for it again, ${GO_ON}.`;
  return `${why} The question is NOT stored (${saved.notStored}): try \`cleo ask <taskId> --request '<question JSON>'\` again and name it in your next report; ${GO_ON}.`;
}

/**
 * The folder of the questions a session has not shown yet, one file each, so that two processes
 * never rewrite what the other wrote. The prompt hook of the shell looks only for this folder.
 */
function unseenFolder(env: Env): string | undefined {
  const session = env.CLAUDE_CODE_SESSION_ID;
  if (!session || !/^[\w-]+$/.test(session)) return undefined;
  return join(env.HOME || homedir(), '.cache', 'cleo', 'owner-wait', `${session}.stored`);
}

/** Write one file into a folder that another process may remove while it is empty. */
function addUnseen(folder: string, name: string, text: string): void {
  for (let attempt = 0; ; attempt++) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(join(folder, name), text, { mode: 0o600 });
      return;
    } catch (error) {
      if (attempt === 9) throw error;
    }
  }
}

/**
 * Keep questions that were stored without a dialog for the next input of a person.
 *
 * @param root - Project root.
 * @param ids - The questions.
 * @param env - Environment with the session.
 * @returns Whether the session will show them. Without it `cleo briefing` still lists them.
 */
export function rememberUnseen(root: string, ids: readonly string[], env: Env): boolean {
  const folder = unseenFolder(env);
  if (!folder) return false;
  try {
    for (const id of ids)
      addUnseen(
        folder,
        hash('sha256', `${root}\n${id}`).slice(0, 32),
        JSON.stringify({ id, root }),
      );
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the input of a prompt hook may come from a person. Mail and notifications do not.
 *
 * @param input - `UserPromptSubmit` of Claude Code.
 * @returns False for an input another program made.
 */
export function isPersonPrompt(input: {
  readonly source?: unknown;
  readonly prompt?: unknown;
}): boolean {
  const byProgram = ['system', 'loop_wakeup', 'schedule_wakeup', 'poll_event'];
  if (typeof input.source === 'string' && byProgram.includes(input.source)) return false;
  return typeof input.prompt === 'string' && mayBeWords(input.prompt);
}

/** The entries of this project. One that is still being written is left for the next time. */
function unseenOf(folder: string, root: string): { file: string; id: string }[] {
  return readdirSync(folder).flatMap((name) => {
    const file = join(folder, name);
    try {
      const entry = JSON.parse(readFileSync(file, 'utf-8')) as HookJsonValue;
      return isRecord(entry) && entry.root === root && typeof entry.id === 'string'
        ? [{ file, id: entry.id }]
        : [];
    } catch {
      return [];
    }
  });
}

/** Stored questions for a person who is here again. */
export interface UnseenQuestions {
  /** What the person reads; null when none of them is open any more. */
  readonly forPerson: string | null;
  /** What the agent is told. */
  readonly forAgent: string;
  /** Call it after the prompt got the text. A crash before shows a question twice, never not at all. */
  readonly shown: () => void;
}

/**
 * The open questions this session has not shown yet.
 *
 * @param root - Project root.
 * @param env - Environment with the session.
 * @returns The questions, or null when none waits.
 */
export async function unseenQuestions(root: string, env: Env): Promise<UnseenQuestions | null> {
  const folder = unseenFolder(env);
  if (!folder || !existsSync(folder)) return null;
  const waiting = unseenOf(folder, root);
  if (waiting.length === 0) return null;
  const { listOpenOwnerQuestions } = await import('../tasks/owner-ask.js');
  const ids = new Set(waiting.map(({ id }) => id));
  const lines = (await listOpenOwnerQuestions(root))
    .filter((q) => ids.has(q.decisionId))
    .map(
      (q) =>
        `${q.decisionId}${q.taskId ? ` (${q.taskId})` : ''}: ${q.question} [${q.options.join(' | ')}]`,
    );
  return {
    forPerson:
      lines.length === 0
        ? null
        : ['CLEO: a question for you is open. Nobody was here when it was asked.', ...lines].join(
            '\n',
          ),
    forAgent: [
      'The person is here now and sees these open owner questions, which were stored without a dialog:',
      ...lines,
      'This input answers none of them unless it says so. They stay open until they are answered; ask again with the dialog where you need the answer now.',
    ].join('\n'),
    shown: () => {
      for (const { file } of waiting) rmSync(file, { force: true });
      try {
        // Refused while it holds a question that came meanwhile.
        rmdirSync(folder);
      } catch {
        // It is looked at again at the next prompt.
      }
    },
  };
}
