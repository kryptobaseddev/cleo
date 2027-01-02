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
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { HookJsonValue } from '@cleocode/contracts';
import { boundedExecOptions, gitFolderOf, sharedGitFolderOf } from '@cleocode/paths';
import type { CopyInput } from '../sessions/saved-copies.js';
import {
  CLEO_WORKTREE,
  classifySideFile,
  isHarnessFile,
  isInDotFolder,
  isPersonal,
  isSecretFile,
  type SideFileKind,
  type SideFileVerdict,
} from './side-file.js';
import { resolveSideFileMode, type SideFileSwitch, whoSwitches } from './side-file-setting.js';
import { applyTextEdits, type ToolWrite, toolWrites } from './side-file-writes.js';

/** How long storing one file may take before the write goes through. */
export const SIDE_FILE_SAVE_MS = 2000;

/** Larger files are left for the later take-in. */
const MAX_BYTES = 1024 * 1024;

type Env = Readonly<Record<string, string | undefined>>;

/** The session a write belongs to. */
export interface SideFileSession {
  /** Harness id, such as `claude-code`. */
  readonly provider: string;
  /** The harness's own session id. */
  readonly sessionId: string;
}

/** A session with what its files are judged by. */
export interface SideFileCaller extends SideFileSession {
  /** Directory the session or its tool works in. */
  readonly cwd: string;
  /** Hears of a page that is stored and written all the same, so that the agent can be told. */
  readonly kept?: (file: RefusedSideFile) => void;
  /** Root of the CLEO project, or `null` outside any. */
  readonly project: string | null;
  /** Whether the person named this file in a message of their own. Asked only before a refusal. */
  readonly named: (file: string) => boolean;
}

/** One tool call, as an adapter hands it over. */
export interface SideFileCall extends SideFileCaller {
  /** Input of the tool, unchanged. */
  readonly input: HookJsonValue | undefined;
}

/** A write that must not happen, or a page beside it, and where its text is. */
export interface RefusedSideFile {
  readonly path: string;
  readonly kind: SideFileKind | null;
  /** The stored copy and the command that prints it. Neither, when nothing was kept. */
  readonly id?: string;
  readonly read?: string;
}

/** What the store function gets: one file, whole. */
export type SideFileCopy = Omit<CopyInput, 'root'> & { readonly project: string };

/** The store function, injectable for tests. */
export type SaveSideFile = (
  copy: SideFileCopy,
) => Promise<{ readonly id: string; readonly read: string; readonly masked: boolean }>;

const saveToCleo: SaveSideFile = async ({ project, ...copy }) => {
  const [{ storeRoot }, { saveCopy }] = await Promise.all([
    import('../sessions/save-state.js'),
    import('../sessions/saved-copies.js'),
  ]);
  const { id, masked } = saveCopy({ ...copy, root: storeRoot(project) });
  return { id, masked, read: `cleo save --show ${id}` };
};

/** The path with links resolved as far as it exists. */
export function realPath(path: string): string {
  let there = path;
  while (!existsSync(there) && dirname(there) !== there) there = dirname(there);
  return join(realpathSync(there), relative(there, path));
}

/** The nearest folder above the file with a `.git`, or `null`. */
export function repositoryOf(path: string): string | null {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

/** What an Obsidian or Logseq vault holds. A folder named `logseq` alone may be the vault itself. */
const VAULT_MARKS = ['.obsidian', join('logseq', 'config.edn')];

/** Whether the file lies in a person's notes vault, also when git keeps it. */
export function isVault(path: string): boolean {
  for (let dir = dirname(path); dirname(dir) !== dir; dir = dirname(dir))
    if (VAULT_MARKS.some((mark) => existsSync(join(dir, mark)))) return true;
  return false;
}

/** Whether the file lies in one of the session's folders. */
export function isWorkspace(path: string, folders: readonly (string | null)[], env: Env): boolean {
  const home = env.HOME ? realPath(env.HOME) : undefined;
  const own = folders.flatMap((folder) => (folder ? [realPath(folder)] : []));
  for (let dir = dirname(path); dir !== home && dirname(dir) !== dir; dir = dirname(dir))
    if (own.includes(dir)) return true;
  return false;
}

/** Kind of the stored record. The harness's own files are not what `cleo resume` starts from. */
export function recordKind(verdict: SideFileVerdict): string {
  return verdict.reason === 'harness' ? 'harness' : (verdict.kind ?? 'notes');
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

/** Ask `git check-ignore` in a repository. No answer counts as yes: then nothing is copied. */
function saysIgnored(repo: string, options: readonly string[], path: string): boolean {
  // The hook of a commit may name its own repository to every git it starts.
  const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, GIT_INDEX_FILE: _index, ...env } = process.env;
  try {
    execFileSync(
      'git',
      ['-C', repo, ...options, '--', path],
      boundedExecOptions({ stdio: 'ignore', timeout: 1000, env }),
    );
    return true;
  } catch (error) {
    return !(error instanceof Error && 'status' in error && error.status === 1);
  }
}

/**
 * Whether git would ignore a file behind a link if the link were a folder. Git takes a link for
 * a file, so a rule such as `notes/` passes it by. Asked in an empty folder that holds nothing
 * but the `.gitignore` files on the way, git takes the link for a folder and weighs all rules
 * in its own order.
 *
 * @param from - the folder whose `.gitignore` is the first to count; those above it follow.
 */
async function isIgnoredAsFolder(repo: string, from: string, path: string): Promise<boolean> {
  // Loaded only here: most writes meet no link.
  const { allocateScratch, releaseScratch } = await import('../paths.js');
  const stage = allocateScratch({ owner: 'harness/side-file', purpose: 'rules' });
  try {
    for (let dir = from; ; dir = dirname(dir)) {
      const rules = join(dir, '.gitignore');
      // Git reads no rules through a link.
      if (lstatSync(rules, { throwIfNoEntry: false })?.isFile()) {
        const place = join(stage, relative(repo, dir));
        mkdirSync(place, { recursive: true });
        copyFileSync(rules, join(place, '.gitignore'));
      }
      if (dir === repo) break;
    }
    const options = [`--work-tree=${stage}`, 'check-ignore', '-q', '--no-index'];
    return saysIgnored(repo, options, relative(repo, path));
  } finally {
    releaseScratch(stage);
  }
}

/** Where the project of a linked worktree lies, or `null` for any other checkout. Throws when nobody can tell. */
function projectOf(repo: string): string | null {
  const shared = sharedGitFolderOf(repo);
  if (shared === null) return null;
  const folder = realpathSync(shared);
  const config = ['config', 'config.worktree']
    .map((name) => join(folder, name))
    .flatMap((name) => (existsSync(name) ? [readFileSync(name, 'utf-8')] : []))
    .join('\n');
  // A submodule names its checkout. It counts only when that checkout names this folder too:
  // a wrong place would bring the rules of another project.
  const named = /^\s*worktree\s*=\s*(.+?)\s*$/im.exec(config)?.[1];
  if (named !== undefined) {
    const checkout = realpathSync(resolve(folder, named));
    const own = gitFolderOf(checkout);
    if (own !== null && realpathSync(own) === folder) return checkout;
  } else {
    const bare = /^\s*bare\s*=\s*true\s*$/im.test(config);
    // shortcut: a git folder named `.git` that was split from its checkout looks the same, and
    // nothing in it names the checkout; ask for a mark when such a project turns up.
    if (basename(folder) === '.git' || (bare && basename(folder) === '.bare'))
      return dirname(folder);
    if (bare) return folder;
  }
  // @sync-invariant none:local-only caught in this file: the side file is not copied; no row is written
  throw new Error(`${repo} belongs to a project nobody can name`);
}

/** A file, and the folder above which the next repository is looked for. */
type Way = {
  readonly file: string;
  readonly below: string;
  /** Only the ignore rules count there: what holds CLEO's folder may be the home folder, where the file never lay. */
  readonly rulesOnly?: boolean;
};

/**
 * The ways on from a repository. A worktree of CLEO is an ordinary checkout, although its project
 * ignores the folder: what lies above that folder is asked as if the file lay there. A linked
 * worktree may lie anywhere, so what lies above its project is asked as well.
 */
function waysAbove(repo: string, file: string): Way[] {
  // The pattern ends before the worktree's own name: a repository further down is not one.
  const place = repo.split(sep).join('/');
  const [folder, holder] = CLEO_WORKTREE.exec(place) ?? [];
  const tree = folder !== undefined && !place.slice(folder.length).includes('/');
  const project = projectOf(repo);
  const above = (dir: string) => waysAbove(dir, join(dir, relative(repo, file)));
  const ways = project === null ? [] : above(project);
  if (!tree) return [{ file, below: repo }, ...ways];
  const held = (holder || sep) === project ? [] : above(holder || sep);
  return [...ways, ...held.map((way) => ({ ...way, rulesOnly: true }))];
}

/** A place of a file, with the repository to ask about it, if any. */
type Place = Way & { readonly repo: string | null };

/**
 * Where a file lies: its own path, and for each worktree on the way up the same file in the
 * project, with every repository whose rules count. Asks git nothing. Throws when nobody can tell.
 */
function placesOf(path: string): Place[] {
  const places: Place[] = [];
  const ways: Way[] = [{ file: path, below: path }];
  for (const way of ways) {
    const repo = repositoryOf(way.below);
    if (
      places.some(
        (place) =>
          place.repo === repo && place.file === way.file && (!place.rulesOnly || way.rulesOnly),
      )
    )
      continue;
    // Projects and worktrees that lie in each other have no end.
    // @sync-invariant none:local-only caught in this file: the side file is not copied; no row is written
    if (places.length === 20) throw new Error(`${path} lies in too many repositories`);
    places.push({ ...way, repo });
    // A repository at the root of the disk, as in some containers: nothing lies above it.
    if (repo !== null)
      ways.push(
        ...waysAbove(repo, way.file)
          .filter(({ below }) => dirname(below) !== below)
          .map((next) => (way.rulesOnly ? { ...next, rulesOnly: true } : next)),
      );
  }
  return places;
}

/**
 * Whether the file is private by its place: git ignores it, by the rules of its repository, of
 * one further up or of one above the project of its worktree, or that project lies in a folder
 * that begins with a dot. No answer counts as yes.
 *
 * @param path - the file, or the first link on the way to it.
 * @param beyond - the way on from the link.
 */
async function isPrivateAbove(path: string, beyond = ''): Promise<boolean> {
  try {
    for (const { file, below, repo } of placesOf(path)) {
      if (isInDotFolder(join(file, beyond))) return true;
      if (repo === null) continue;
      // In a repository further down only the rules count: with its index git gives no answer
      // about a file in a submodule.
      const rules = below === path ? [] : ['--no-index'];
      if (saysIgnored(repo, ['check-ignore', '-q', ...rules], file)) return true;
      const from = dirname(below);
      if (beyond !== '' && (await isIgnoredAsFolder(repo, from, join(file, beyond)))) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** Whether a person keeps the file to themselves, by its own place or by its place in the project of its worktree. */
function isKeptByPerson(path: string, folders: readonly (string | null)[], env: Env): boolean {
  let places: Place[];
  try {
    places = placesOf(path).filter(({ rulesOnly }) => !rulesOnly);
  } catch {
    // Then nothing is copied either, see isPrivateAbove.
    return isVault(path);
  }
  const works = isWorkspace(path, folders, env);
  return places.some(({ file, below }) => {
    // Who works in the worktree works in its project.
    const workspace = works || isWorkspace(file, folders, env);
    return (
      isVault(file) ||
      (file !== path && isPersonal({ path: file, repo: below, workspace }, env.HOME))
    );
  });
}

/** The first link on the way to the file, or the file itself when it is one. */
function firstLink(path: string): string | undefined {
  const parent = dirname(path);
  if (parent === path) return undefined;
  const above = firstLink(parent);
  if (above !== undefined) return above;
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? path : undefined;
}

/**
 * Whether the path leads through a private link: git ignores it, also by a rule for folders, or
 * a folder on the way begins with a dot. Where the link ends nobody knows the rules that hold
 * for the link itself. No answer counts as yes.
 *
 * @param path - the path as it was written, links not resolved.
 */
export async function isBehindPrivateLink(path: string): Promise<boolean> {
  try {
    let rest = path;
    // One link may lead to the next; so many are a circle.
    for (let links = 0; links < 40; links++) {
      const link = firstLink(rest);
      if (link === undefined) return false;
      const beyond = relative(link, rest);
      if (await isPrivateAbove(link, beyond)) return true;
      rest = resolve(dirname(link), readlinkSync(link), beyond);
    }
  } catch {
    // A folder nobody may look into.
  }
  return true;
}

/** Whether the file, or its place in the project of its worktree, lies in a folder the project or the person excluded. */
export function isExcluded(path: string, folders: readonly string[] | null): boolean {
  // A list nobody could read may name this folder.
  if (folders === null) return true;
  if (folders.length === 0) return false;
  try {
    const places = placesOf(path).filter(({ rulesOnly }) => !rulesOnly);
    return folders.map(realPath).some((folder) =>
      places.some(({ file }) => {
        const inside = relative(folder, file);
        return inside === '' || !(inside.startsWith('..') || isAbsolute(inside));
      }),
    );
  } catch {
    return true;
  }
}

/** Whether the person named the file. Kept for the check at commit, which sees no transcript. */
function isAskedFor(call: SideFileCaller, path: string, env: Env): boolean {
  const name = basename(path);
  const named = call.named(name);
  if (named) rememberNames(call, [name], env);
  return named;
}

/** What {@link judge} knows of a write. */
type JudgedWrite = Pick<ToolWrite, 'text' | 'generated'> & {
  /** The file as the agent named it, links not resolved. */
  readonly written?: readonly string[];
};

/** Several writes of one call to a file, judged as one: the words of all of them count. */
function inOne(writes: readonly ToolWrite[]): JudgedWrite {
  const said = writes.flatMap(({ text, edits }) => text ?? edits?.map((edit) => edit.next) ?? []);
  return {
    text: said.length > 0 ? said.join('\n') : null,
    generated: writes.every((write) => write.generated),
    written: [...new Set(writes.map((write) => write.path))],
  };
}

/** Whether git or a folder keeps the file private, by its path or by one it was written through. */
async function isPrivate(path: string, written: readonly string[] = []): Promise<boolean> {
  if (await isPrivateAbove(path)) return true;
  for (const way of written) if (await isBehindPrivateLink(way)) return true;
  return false;
}

/** Decide one write; git and the person's messages are asked only when it matters. */
export async function judge(
  write: JudgedWrite,
  path: string,
  call: SideFileCaller,
  env: Env,
  staged = false,
): Promise<SideFileVerdict> {
  const repo = repositoryOf(path);
  const facts = {
    path,
    repo,
    tracked: false,
    named: false,
    workspace: isWorkspace(path, [call.cwd, call.project], env),
    vault: isKeptByPerson(path, [call.cwd, call.project], env),
    generated: write.generated,
    ...(write.text !== null && { text: write.text }),
  };
  const first = classifySideFile(facts, env);
  if (first.reason === 'personal') return first;
  const ours =
    first.action === 'refuse' || first.reason === 'agent-notes' || first.reason === 'agent-page';
  if (!ours && first.action !== 'count') return first;
  return classifySideFile(
    {
      ...facts,
      tracked: !staged && repo !== null && isTracked(repo, path),
      named: ours && isAskedFor(call, path, env),
      ignored: ours && (await isPrivate(path, write.written)),
    },
    env,
  );
}

/** The file's text, or `null` for a secret, too large or missing file. */
export function readText(path: string, env: Env): string | null {
  if (mayHoldSecret(path, env)) return null;
  const info = statSync(path, { throwIfNoEntry: false });
  return info?.isFile() && info.size <= MAX_BYTES ? readFileSync(path, 'utf-8') : null;
}

/**
 * The whole text a file will hold after this write, or `null` when only the
 * write itself would tell.
 *
 * @param read - a file as it is just before the write; `undefined` when there is none.
 */
function wholeText(
  write: ToolWrite,
  path: string,
  read: (path: string) => string | null | undefined,
): string | null {
  if (write.secret) return null;
  if (write.from !== undefined) return read(realPath(write.from)) ?? null;
  if (!write.edits && (write.text === null || !write.append)) return write.text;
  const current = read(path);
  if (current === null) return null;
  return write.edits
    ? applyTextEdits(current ?? '', write.edits)
    : (current ?? '') + (write.text ?? '');
}

/** All writes of one call to one file. */
interface FileWrites {
  readonly writes: readonly ToolWrite[];
  /** Its text when the call is done. Read only when it matters. */
  readonly text: () => string | null;
}

/** The writes of a call by file. A later write starts from what an earlier one left. */
function writesByFile(writes: readonly ToolWrite[], env: Env): ReadonlyMap<string, FileWrites> {
  const files = new Map<string, FileWrites>();
  for (const write of writes) {
    const path = isHarnessFile(write.path, env) ? write.path : realPath(write.path);
    const before = new Map(files);
    const read = (name: string): string | null | undefined => {
      const earlier = before.get(name);
      if (earlier) return earlier.text();
      return existsSync(name) ? readText(name, env) : undefined;
    };
    files.set(path, {
      writes: [...(before.get(path)?.writes ?? []), write],
      text: () => wholeText(write, path, read),
    });
  }
  return files;
}

/** Where the files are named that a secret was written into, for every session. */
const secretMarks = (env: Env): string | null =>
  env.HOME ? join(env.HOME, '.cache', 'cleo', 'side-files', 'from-secret') : null;

/** Whether the file must not be read: by its own name, as a link, or for what was copied into it. */
function mayHoldSecret(path: string, env: Env): boolean {
  if (isSecretFile(path)) return true;
  if (!existsSync(path)) return false;
  const real = realPath(path);
  if (isSecretFile(real)) return true;
  const marks = secretMarks(env);
  return (
    marks !== null && existsSync(marks) && readFileSync(marks, 'utf-8').split('\n').includes(real)
  );
}

/** Remember that a secret goes into this file, so that no later check reads it. */
function markSecret(path: string, env: Env): void {
  const marks = secretMarks(env);
  if (marks === null) return;
  mkdirSync(dirname(marks), { recursive: true, mode: 0o700 });
  appendFileSync(marks, `${path}\n`, { mode: 0o600 });
}

/** Store the text of one side file, with a hard time limit. */
export function storeSideFile(
  call: SideFileSession & { readonly project: string },
  path: string,
  text: string,
  verdict: SideFileVerdict,
  env: Env,
  save: SaveSideFile = saveToCleo,
): ReturnType<SaveSideFile> {
  return saveInTime(save, {
    project: call.project,
    path,
    text,
    agent: env.CLEO_AGENT_ID?.trim() || `${call.provider}:${call.sessionId}`,
    sessionId: call.sessionId,
    kind: recordKind(verdict),
    harness: call.provider,
  });
}

async function saveInTime(save: SaveSideFile, input: SideFileCopy): ReturnType<SaveSideFile> {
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

/** This session's file of counts, or `null` without a home. */
export function countFile(session: SideFileSession, env: Env): string | null {
  if (!env.HOME) return null;
  const name = `${session.provider}-${session.sessionId}`.replace(/[^\w-]/g, '_').slice(0, 160);
  return join(env.HOME, '.cache', 'cleo', 'side-files', `${name}.jsonl`);
}

/** Add one line to this session's count. Never fails a write. */
export function note(
  session: SideFileSession,
  env: Env,
  line: Readonly<Record<string, string | null>>,
): void {
  const file = countFile(session, env);
  if (file === null) return;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const entry = { at: new Date().toISOString(), provider: session.provider, ...line };
    appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // Counting is not worth a failed tool call.
  }
}

/** Words of a message that may be the name of a text file, such as `notes.md` or `TODO`. */
const FILE_NAME = /[\w.-]+\.(?:md|markdown|txt|html?|ya?ml|json)\b|\b[A-Z][A-Z0-9_-]{2,}\b/g;

const namesFile = (session: SideFileSession, env: Env): string | null =>
  countFile(session, env)?.replace(/jsonl$/, 'names') ?? null;

/**
 * Keep the names of the files a person mentions, for a harness whose tool
 * events do not show the person's words. Only the names are kept, not the text.
 *
 * @param session - the session the message was sent to.
 * @param said - the person's own words.
 * @param env - environment of the hook (`HOME`).
 */
export function rememberNamedFiles(session: SideFileSession, said: string, env: Env): void {
  rememberNames(session, [...new Set(said.match(FILE_NAME))].slice(0, 100), env);
}

function rememberNames(session: SideFileSession, names: readonly string[], env: Env): void {
  const file = namesFile(session, env);
  if (file === null || names.length === 0) return;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${names.join('\n').toLowerCase()}\n`, { mode: 0o600 });
}

/** Whether {@link rememberNamedFiles} has seen this file name in the session. */
export function isNamedFile(session: SideFileSession, name: string, env: Env): boolean {
  const file = namesFile(session, env);
  return (
    file !== null &&
    existsSync(file) &&
    readFileSync(file, 'utf-8').split('\n').includes(name.toLowerCase())
  );
}

/**
 * The project a session's files belong to: the one it is in now, else the last
 * one it worked in. An agent that writes beside every project still works for one.
 *
 * @param session - the session.
 * @param here - project of the current directory, or `null` outside any.
 * @param env - environment of the hook (`HOME`).
 * @returns the project root, or `null` when the session has never been in one.
 */
export function projectOfSession(
  session: SideFileSession,
  here: string | null,
  env: Env,
): string | null {
  const file = countFile(session, env)?.replace(/jsonl$/, 'project');
  if (file === undefined) return here;
  try {
    const last = existsSync(file) ? readFileSync(file, 'utf-8') : null;
    if (here === null) return last !== null && existsSync(join(last, '.cleo')) ? last : null;
    if (here !== last) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, here, { mode: 0o600 });
    }
  } catch {
    // Remembering is not worth a failed tool call.
  }
  return here;
}

/** Say once in a row that this session runs with the check off, by whom and by what. */
export function noteOff(session: SideFileSession, env: Env, by: string): void {
  const file = countFile(session, env);
  const last =
    file && existsSync(file) ? readFileSync(file, 'utf-8').trimEnd().split('\n').pop() : '';
  if (!last?.includes('"result":"off"'))
    note(session, env, { who: whoSwitches(env), by, result: 'off' });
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
  save?: SaveSideFile,
): Promise<RefusedSideFile[]> {
  // Read before the first store only: the config reader is most of what this hook would load.
  let set: SideFileSwitch | undefined;
  const refused: RefusedSideFile[] = [];
  const writes = toolWrites(call.input, call.cwd, env, (path) => mayHoldSecret(path, env));
  // Marked first, for all of them: whatever happens below, nobody may read these files.
  for (const write of writes)
    if (write.secret && !isSecretFile(write.path)) markSecret(realPath(write.path), env);
  for (const [path, file] of writesByFile(writes, env)) {
    if (isSecretFile(path) || file.writes.some((write) => write.secret)) continue;
    let verdict: SideFileVerdict | null = null;
    let why = 'stored';
    try {
      verdict = await judge(inOne(file.writes), path, call, env);
      if (verdict.action === 'pass') continue;
      if (verdict.action === 'count') why = 'counted';
      else {
        set ??= await resolveSideFileMode(env, call.project);
        if (set.mode === 'off') {
          noteOff(call, env, set.by);
          return [];
        }
        const text = file.text();
        if (isExcluded(path, set.exclude)) why = 'excluded';
        else if (set.mode === 'observe') why = 'counted';
        else if (call.project === null) why = 'no-project';
        else if (verdict.reason === 'private-folder') {
          why = 'refused-unkept';
          refused.push({ path, kind: verdict.kind });
        } else if (text === null || Buffer.byteLength(text) > MAX_BYTES) why = 'text-not-seen';
        else if (text.trim() !== '') {
          const { project } = call;
          const saved = await storeSideFile({ ...call, project }, path, text, verdict, env, save);
          // A masked copy is not the whole text, so the file must be written too.
          if (saved.masked) why = 'stored-masked';
          else if (verdict.action === 'refuse') {
            why = 'refused';
            refused.push({ path, kind: verdict.kind, id: saved.id, read: saved.read });
          } else if (verdict.reason === 'agent-page')
            call.kept?.({ path, kind: verdict.kind, id: saved.id, read: saved.read });
        }
      }
    } catch {
      why = 'failed';
    }
    // A private file is not looked at again: its noted path no longer shows an ignored link.
    const open =
      verdict?.reason !== 'private-folder' &&
      (why === 'failed' || why === 'text-not-seen' || why === 'no-project');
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

/** One line per file: its name, the copy and how to read it, or that there is none. */
export function storedLine({ path, kind, id, read }: RefusedSideFile): string {
  const name = `${basename(path).replace(/[^\w.-]+/g, ' ')} (${kind ?? 'tracking'})`;
  return id === undefined
    ? `${name}: NOTHING of it was kept. Its folder is private (git ignores it, or a folder name begins with a dot), so CLEO takes no copy. Save what the next agent needs yourself, with cleo save.`
    : `${name}: stored whole as ${id}. Read it with: ${read}`;
}

/** What the agent is told beside a page that was written and stored. */
export function keptText(kept: readonly RefusedSideFile[]): string {
  return ['[cleo] Written. CLEO also keeps a copy.', ...kept.map(storedLine)].join('\n');
}

/**
 * What the agent is told instead of its write.
 *
 * @param refused - the refused files, at least one.
 * @returns the text for the harness's refusal.
 */
export function refusalText(refused: readonly RefusedSideFile[]): string {
  return [
    '[cleo] Not written. CLEO keeps the state of your work, so that cleo resume and every other agent can see it.',
    ...refused.map(storedLine),
    'Another name or another folder is no way out, /tmp included. To change it, give the whole text to cleo save, or send this file again: that becomes the next version. A shell command did not run at all; repeat the rest of it without this file. If the person asked for this file by name, tell them it was held back.',
  ].join('\n');
}
