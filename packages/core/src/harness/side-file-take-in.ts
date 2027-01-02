/**
 * Side files that no tool call showed whole (T16578): written by a script, too
 * large to see in the call, or written while CLEO could not store them. Looked
 * for at the end of a turn, at the end of the session, and at a commit.
 *
 * At the end of a turn the files that session noted are read again, and new
 * untracked files are added to them. Nothing is deleted or changed here: the
 * text goes into CLEO, and the agent is told once per file.
 *
 * A commit is the last place such a file can be stopped. The git hook asks only
 * for the commits of an agent, never for a person's.
 *
 * @task T16578
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { boundedExecOptions } from '@cleocode/paths';
import { classifySideFile, isSecretFile } from './side-file.js';
import {
  countFile,
  isBehindPrivateLink,
  isExcluded,
  judge,
  note,
  noteOff,
  type RefusedSideFile,
  readText,
  realPath,
  repositoryOf,
  type SaveSideFile,
  type SideFileCaller,
  storedLine,
  storeSideFile,
} from './side-file-capture.js';
import { resolveSideFileMode } from './side-file-setting.js';

type Env = Readonly<Record<string, string | undefined>>;

/** Files looked at in one go; the rest waits for the next turn. */
const MAX_FILES = 20;

/** Results that leave a file to be taken in later. */
const OPEN: ReadonlySet<unknown> = new Set(['failed', 'text-not-seen', 'no-project']);

/** A turn or session that ends. */
export interface SideFileTurn extends SideFileCaller {
  /** When the session began, in milliseconds; unknown for a harness that does not tell. */
  readonly started?: number;
}

/** The files this session named in its count: the last result for each path, and the told ones. */
function noted(turn: SideFileTurn, env: Env): { open: string[]; told: Set<string> } {
  const file = countFile(turn, env);
  const last = new Map<string, unknown>();
  const told = new Set<string>();
  if (file !== null && existsSync(file))
    for (const line of readFileSync(file, 'utf-8').split('\n')) {
      try {
        const { path, result } = JSON.parse(line);
        if (typeof path !== 'string') continue;
        last.set(path, result);
        if (result === 'told') told.add(path);
      } catch {
        // The empty last line, or one that was cut off.
      }
    }
  return { open: [...last].flatMap(([path, result]) => (OPEN.has(result) ? [path] : [])), told };
}

/** Untracked files below `repo` that were written after `since` and may be side files. */
function newFiles(repo: string, since: number, env: Env): string[] {
  try {
    const found = execFileSync(
      'git',
      ['-C', repo, 'ls-files', '--others', '--exclude-standard', '-z'],
      boundedExecOptions({
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1000,
      }),
    );
    return found
      .split('\0')
      .filter(Boolean)
      .map((name) => join(repo, name))
      .filter((path) => {
        // The session works in this repository, so it is work also below `~/Documents`.
        const facts = {
          path,
          repo,
          tracked: false,
          named: false,
          generated: false,
          workspace: true,
        };
        const { action, reason } = classifySideFile(facts, env);
        return (
          (action === 'refuse' || reason === 'agent-page') &&
          (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) >= since
        );
      });
  } catch {
    return [];
  }
}

/** Since when to look for new files: the last look, else the start of the session, else now. */
function lastLook(turn: SideFileTurn, env: Env): number {
  const now = Date.now();
  const mark = countFile(turn, env)?.replace(/jsonl$/, 'looked');
  if (mark === undefined) return now;
  const since = statSync(mark, { throwIfNoEntry: false })?.mtimeMs ?? turn.started ?? now;
  mkdirSync(dirname(mark), { recursive: true, mode: 0o700 });
  writeFileSync(mark, '', { mode: 0o600 });
  utimesSync(mark, now / 1000, now / 1000);
  return since;
}

/**
 * Take in the side files of a session that ends its turn.
 *
 * @param turn - the session.
 * @param env - environment (`HOME`, `CLEO_SIDE_FILES`, `CLEO_AGENT_ID`).
 * @param save - store function; CLEO's own by default.
 * @returns the stored files the agent is to be told of, each only once per session.
 */
export async function takeInSideFiles(
  turn: SideFileTurn,
  env: Env,
  save?: SaveSideFile,
): Promise<RefusedSideFile[]> {
  const { project } = turn;
  if (project === null) return [];
  const { open, told } = noted(turn, env);
  const repo = repositoryOf(join(resolve(turn.cwd), 'x'));
  const fresh = repo === null ? [] : newFiles(repo, lastLook(turn, env), env);
  const found = new Set(open);
  for (const path of fresh) if (!(await isBehindPrivateLink(path))) found.add(realPath(path));
  const files = [...found];
  // Most turns end here, before the config reader is loaded.
  if (files.length === 0) return [];
  const { mode, by, exclude } = await resolveSideFileMode(env, project);
  if (mode === 'off') noteOff(turn, env, by);
  if (mode !== 'enforce') return [];
  const tell: RefusedSideFile[] = [];
  /** Note files that are not stored yet, so that the next turn finds them again. */
  const leave = (later: readonly string[]): void => {
    for (const path of later) if (!open.includes(path)) note(turn, env, { path, result: 'failed' });
  };
  leave(files.slice(MAX_FILES));
  for (const [at, path] of files.slice(0, MAX_FILES).entries()) {
    const text = readText(path, env);
    const verdict = await judge({ text, generated: false }, path, turn, env);
    const wanted =
      (verdict.action === 'refuse' || verdict.action === 'mirror') &&
      verdict.reason !== 'private-folder' &&
      !isExcluded(path, exclude);
    let result = 'closed';
    if (wanted && text !== null && text.trim() !== '') {
      try {
        const saved = await storeSideFile({ ...turn, project }, path, text, verdict, env, save);
        result = saved.masked ? 'stored-masked' : 'taken';
        if (result === 'taken' && verdict.action === 'refuse') {
          if (!told.has(path))
            tell.push({ path, kind: verdict.kind, id: saved.id, read: saved.read });
          result = 'told';
        }
      } catch {
        // CLEO cannot store now, so the next file would only wait as well.
        leave(files.slice(at, MAX_FILES));
        return tell;
      }
    }
    note(turn, env, {
      action: verdict.action,
      reason: verdict.reason,
      kind: verdict.kind,
      ending: extname(path).toLowerCase(),
      result,
      path,
    });
  }
  return tell;
}

/**
 * Store the side files an agent is about to commit.
 *
 * @param call - the session, and whether the person named a file.
 * @param paths - absolute paths of the files the commit adds.
 * @param env - environment (`HOME`, `CLEO_SIDE_FILES`, `CLEO_AGENT_ID`).
 * @param save - store function; CLEO's own by default.
 * @returns the files that must not be committed. A file CLEO could not store whole is not one.
 */
export async function sideFilesInCommit(
  call: SideFileCaller,
  paths: readonly string[],
  env: Env,
  save?: SaveSideFile,
): Promise<RefusedSideFile[]> {
  const { project } = call;
  if (project === null) return [];
  const refused: RefusedSideFile[] = [];
  for (const written of paths) {
    const path = realPath(written);
    if (isSecretFile(path)) continue;
    const text = readText(path, env);
    const verdict = await judge(
      { text, generated: false, written: [written] },
      path,
      call,
      env,
      true,
    );
    if (verdict.action !== 'refuse' || text === null || text.trim() === '') continue;
    const { mode, by, exclude } = await resolveSideFileMode(env, project);
    if (mode === 'off') noteOff(call, env, by);
    if (mode !== 'enforce') return [];
    if (isExcluded(path, exclude)) continue;
    if (verdict.reason === 'private-folder') {
      refused.push({ path, kind: verdict.kind });
      continue;
    }
    let result = 'stored';
    try {
      const saved = await storeSideFile({ ...call, project }, path, text, verdict, env, save);
      if (saved.masked) result = 'stored-masked';
      else {
        result = 'commit-refused';
        refused.push({ path, kind: verdict.kind, id: saved.id, read: saved.read });
      }
    } catch {
      note(call, env, { path, result: 'failed' });
      return refused;
    }
    note(call, env, { action: 'refuse', reason: verdict.reason, kind: verdict.kind, result });
  }
  return refused;
}

/** What the agent is told at the end of a turn that left side files behind. */
export function leftText(files: readonly RefusedSideFile[]): string {
  return [
    '[cleo] These files keep the state of your work beside CLEO, where cleo resume and other agents do not see it. Their text is in CLEO now.',
    ...files.map(storedLine),
    'Keep it there from now on, with cleo save. Do not keep the files up to date. Remove one only if you made it and nothing reads it. If the person asked for one by name, leave it and say so.',
  ].join('\n');
}

/** What the agent is told instead of its commit. */
export function commitText(files: readonly RefusedSideFile[]): string {
  return [
    '[cleo] Not committed. These files keep the state of work, which belongs in CLEO and not in the repository. The files themselves are untouched.',
    ...files.map(storedLine),
    'Take them out of the commit with git restore --staged <file> and commit again. If the person asked for one by name, tell them it was held back; they can commit it themselves.',
  ].join('\n');
}
