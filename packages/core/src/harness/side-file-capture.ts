/**
 * Take the text of a side file into CLEO before it is written (T16578, T16621).
 *
 * Every adapter hands one tool call to {@link captureSideFiles} and carries out
 * its answer. The order never changes: decide, store, and only then refuse. A
 * write is refused only when its whole text is stored under an id. Whatever goes
 * wrong (no project, a busy store, a text nobody can see yet) lets the write
 * through and leaves a line for the later take-in, so nothing is lost and no
 * tool hangs.
 *
 * What stays on this machine is one line per write under
 * `~/.cache/cleo/side-files/`: action, reason, kind and ending. Only a file that
 * still has to be taken in is named there.
 *
 * @task T16578
 * @task T16621
 */

import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative } from 'node:path';
import type { HookJsonValue, SaveStateInput, SaveStateResult } from '@cleocode/contracts';
import { boundedExecOptions } from '@cleocode/paths';
import {
  classifySideFile,
  isHarnessFile,
  isSecretFile,
  type SideFileKind,
  type SideFileVerdict,
} from './side-file.js';
import { applyTextEdits, type ToolWrite, toolWrites } from './side-file-writes.js';

/**
 * What the hook does with a file that is to be refused: `enforce` stores and
 * refuses, `observe` stores and lets it through, `off` looks at nothing.
 */
export type SideFileMode = 'enforce' | 'observe' | 'off';

/** Clear files are refused from the start; `CLEO_SIDE_FILES` changes it. */
export const DEFAULT_SIDE_FILE_MODE: SideFileMode = 'enforce';

/** How long storing one file may take before the write goes through. */
export const SIDE_FILE_SAVE_MS = 2000;

/** Larger files are left for the later take-in. */
const MAX_BYTES = 1024 * 1024;

type Env = Readonly<Record<string, string | undefined>>;

/** One tool call, as an adapter hands it over. */
export interface SideFileCall {
  /** Harness id, such as `claude-code`. */
  readonly provider: string;
  /** The harness's own session id. */
  readonly sessionId: string;
  /** Input of the tool, unchanged. */
  readonly input: HookJsonValue | undefined;
  /** Directory the tool runs in. */
  readonly cwd: string;
  /** Root of the CLEO project, or `null` outside any. */
  readonly project: string | null;
  /** Whether the person named this file in a message of their own. Asked only before a refusal. */
  readonly named: (file: string) => boolean;
}

/** A write that must not happen; its text is stored. */
export interface RefusedSideFile {
  readonly path: string;
  readonly kind: SideFileKind | null;
  readonly id: string;
  /** Command that prints the stored text. */
  readonly read: string;
}

/** The store function, injectable for tests. */
export type SaveSideFile = (input: SaveStateInput) => Promise<SaveStateResult>;

const saveToCleo: SaveSideFile = async (input) =>
  (await import('../sessions/save-state.js')).saveState(input);

/** The mode from `CLEO_SIDE_FILES`; an unknown value is ignored. */
export function sideFileMode(env: Env): SideFileMode {
  const value = env.CLEO_SIDE_FILES?.trim().toLowerCase();
  return value === 'enforce' || value === 'observe' || value === 'off'
    ? value
    : DEFAULT_SIDE_FILE_MODE;
}

/** The path with links resolved as far as it exists. */
function realPath(path: string): string {
  let there = path;
  while (!existsSync(there) && dirname(there) !== there) there = dirname(there);
  return join(realpathSync(there), relative(there, path));
}

/** The nearest folder above the file with a `.git`, or `null`. */
function repositoryOf(path: string): string | null {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

/** Whether git tracks the file. No answer counts as yes: it must not lead to a refusal. */
function isTracked(repo: string, path: string): boolean {
  try {
    const found = execFileSync(
      'git',
      ['-C', repo, 'ls-files', '--', `:(literal)${relative(repo, path)}`],
      boundedExecOptions({
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1000,
      }),
    );
    return found.trim() !== '';
  } catch {
    return true;
  }
}

/** Decide one write; git and the person's messages are asked only when it matters. */
function decide(write: ToolWrite, path: string, call: SideFileCall, env: Env): SideFileVerdict {
  const repo = repositoryOf(path);
  const facts = {
    path,
    repo,
    tracked: false,
    named: false,
    generated: write.generated,
    ...(write.text !== null && { text: write.text }),
  };
  const first = classifySideFile(facts, env);
  if (first.action !== 'refuse' && first.action !== 'count') return first;
  return classifySideFile(
    {
      ...facts,
      tracked: repo !== null && isTracked(repo, path),
      named: first.action === 'refuse' && call.named(basename(path)),
    },
    env,
  );
}

function readText(path: string): string | null {
  if (isSecretFile(path) || isSecretFile(realPath(path))) return null;
  const info = statSync(path, { throwIfNoEntry: false });
  return info?.isFile() && info.size <= MAX_BYTES ? readFileSync(path, 'utf-8') : null;
}

/** The whole text the file will hold, or `null` when only the write itself would tell. */
function wholeText(write: ToolWrite, path: string): string | null {
  if (write.from !== undefined) return readText(write.from);
  if (write.edits) {
    const current = existsSync(path) ? readText(path) : '';
    return current === null ? null : applyTextEdits(current, write.edits);
  }
  if (write.text === null || !write.append || !existsSync(path)) return write.text;
  const current = readText(path);
  return current === null ? null : current + write.text;
}

/** Store with a hard time limit. */
async function saveInTime(save: SaveSideFile, input: SaveStateInput): Promise<SaveStateResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      save(input),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('CLEO took too long')), SIDE_FILE_SAVE_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Add one line to this session's count. Never fails a write. */
function note(call: SideFileCall, env: Env, line: Readonly<Record<string, string | null>>): void {
  if (!env.HOME) return;
  try {
    const dir = join(env.HOME, '.cache', 'cleo', 'side-files');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = `${call.provider}-${call.sessionId}`.replace(/[^\w-]/g, '_').slice(0, 160);
    const entry = { at: new Date().toISOString(), provider: call.provider, ...line };
    appendFileSync(join(dir, `${name}.jsonl`), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // Counting is not worth a failed tool call.
  }
}

/**
 * Look at one tool call before it runs, store the side files it writes, and say
 * which of them must not be written.
 *
 * @param call - the tool call and what the adapter knows about it.
 * @param env - environment of the hook (`HOME`, `CLEO_SIDE_FILES`, `CLEO_AGENT_ID`).
 * @param save - store function (tests inject).
 * @returns the refused files, each already stored; empty lets the call run.
 */
export async function captureSideFiles(
  call: SideFileCall,
  env: Env,
  save: SaveSideFile = saveToCleo,
): Promise<RefusedSideFile[]> {
  const mode = sideFileMode(env);
  if (mode === 'off') return [];
  const refused: RefusedSideFile[] = [];
  for (const write of toolWrites(call.input, call.cwd, env)) {
    if (isSecretFile(write.path)) continue;
    let path = write.path;
    let verdict: SideFileVerdict | null = null;
    let why = 'stored';
    try {
      path = isHarnessFile(path, env) ? path : realPath(path);
      verdict = decide(write, path, call, env);
      if (verdict.action === 'pass') continue;
      if (verdict.action === 'count') why = 'counted';
      else {
        const text = wholeText(write, path);
        if (call.project === null) why = 'no-project';
        else if (text === null || Buffer.byteLength(text) > MAX_BYTES) why = 'text-not-seen';
        else if (text.trim() !== '') {
          const saved = await saveInTime(save, {
            project: call.project,
            text,
            agent: env.CLEO_AGENT_ID?.trim() || `${call.provider}:${call.sessionId}`,
            source: `file:${path}`,
            // The harness's own files are not what `cleo resume` starts from.
            kind: verdict.action === 'mirror' ? 'harness' : (verdict.kind ?? undefined),
            origin: { harness: call.provider, path },
            timeoutMs: SIDE_FILE_SAVE_MS,
          });
          // A masked copy is not the whole text, so the file must be written too.
          if (saved.masked) why = 'stored-masked';
          else if (mode === 'enforce' && verdict.action === 'refuse') {
            why = 'refused';
            refused.push({ path, kind: verdict.kind, id: saved.id, read: saved.read });
          }
        }
      }
    } catch {
      why = 'failed';
    }
    const open = why === 'failed' || why === 'text-not-seen' || why === 'no-project';
    note(call, env, {
      action: verdict?.action ?? null,
      reason: verdict?.reason ?? null,
      kind: verdict?.kind ?? null,
      ending: extname(path).toLowerCase(),
      result: why,
      ...(open && { path }),
    });
  }
  return refused;
}

/**
 * What the agent is told instead of its write.
 *
 * @param refused - the refused files, at least one.
 * @returns the text for the harness's refusal.
 */
export function refusalText(refused: readonly RefusedSideFile[]): string {
  const files = refused.map(({ path, kind, id, read }) => {
    const name = basename(path).replace(/[^\w.-]+/g, ' ');
    return `${name} (${kind ?? 'tracking'}): stored whole as ${id}. Read it with: ${read}`;
  });
  return [
    '[cleo] Not written, and nothing is lost. CLEO keeps the state of your work, so that cleo resume and every other agent can see it.',
    ...files,
    'To change it, send the whole file again: that becomes the next version. A shell command did not run at all; repeat the rest of it without this file. If the person asked for this file by name, tell them it was held back.',
  ].join('\n');
}
