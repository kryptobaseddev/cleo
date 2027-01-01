/**
 * The one rule for files an agent keeps beside CLEO (T16578).
 *
 * A state, handoff, plan or to-do file that an agent writes for itself is
 * invisible to `cleo resume`, the board and every other agent. Each harness
 * adapter asks {@link classifySideFile} before a file is written and only
 * carries out the answer; no adapter has a rule of its own.
 *
 * The question is turned round: a text file counts as tracking material unless
 * something speaks against it. A clear name outside the product is refused. The
 * rest is counted, so false alarms are measured before more is refused.
 *
 * Nothing is copied from where a file was not meant to be shared: a file git
 * ignores, and a folder whose name begins with a dot. A clear name there is
 * refused without a copy (T16690).
 *
 * Pure: it opens no file. The caller finds the repository of the file, asks git
 * whether it is tracked, and passes the text it was about to write.
 *
 * @task T16578
 * @task T16621
 */

import { basename, isAbsolute, join, relative, sep } from 'node:path';

/** What a tracking file holds, as far as its name tells. */
export type SideFileKind =
  | 'waiting'
  | 'todo'
  | 'handoff'
  | 'resume'
  | 'receipt'
  | 'report'
  | 'plan'
  | 'state'
  | 'status';

/**
 * What to do with a write.
 *
 * - `pass`: not ours, keep nothing.
 * - `count`: let it through and count it; nobody can tell from outside.
 * - `mirror`: let it through and store its text: the harness itself demands the file, or it is
 *   a page, which may be a product all the same.
 * - `refuse`: store its text, then refuse the write and name the record. With the reason
 *   `private-folder` nothing is stored, and the agent must save it itself.
 */
export type SideFileAction = 'pass' | 'count' | 'mirror' | 'refuse';

/** Why, for the count of false alarms. */
export type SideFileReason =
  | 'secret'
  | 'harness'
  | 'managed'
  | 'personal'
  | 'not-text'
  | 'named-by-person'
  | 'product'
  | 'tracked'
  | 'data'
  | 'tracking-name'
  | 'agent-notes'
  | 'agent-page'
  | 'private-folder'
  | 'unclear';

/** The answer of {@link classifySideFile}. */
export interface SideFileVerdict {
  readonly action: SideFileAction;
  readonly reason: SideFileReason;
  /** Set when the name says what the file holds. */
  readonly kind: SideFileKind | null;
}

/** One file an agent is about to write. */
export interface SideFileWrite {
  /** Absolute path, links resolved as far as it exists. */
  readonly path: string;
  /** Root of the git repository the FILE lies in, or `null` outside any. */
  readonly repo: string | null;
  /** Git tracks the file. */
  readonly tracked: boolean;
  /** The person named this file in a message of their own. */
  readonly named: boolean;
  /** The file lies in the folder the session works in. */
  readonly workspace?: boolean;
  /** The file lies in a person's notes vault, or its worktree belongs to a project a person keeps to themselves. */
  readonly vault?: boolean;
  /** Git ignores the file, or it is reached through a private folder, so nobody meant to share it. */
  readonly ignored?: boolean;
  /** The output of a program, not text the agent wrote. */
  readonly generated?: boolean;
  /** The new text, when the harness shows it; tells prose from data in JSON and YAML. */
  readonly text?: string;
}

/** Tracking words, first match wins. A name's words are joined with `-` before matching. */
const KINDS: ReadonlyArray<readonly [SideFileKind, string]> = [
  ['waiting', 'waiting(?:-on|-for)?|owner-(?:questions?|answers?|decisions?|directions?)'],
  ['todo', 'to-?dos?(?:-?list)?|open-?(?:items?|tasks?|points?)|next-?steps?'],
  ['handoff', 'hand-?(?:offs?|overs?)'],
  ['resume', 'resume(?:-?points?)?'],
  ['receipt', 'receipts?'],
  ['plan', 'plans?'],
  ['state', 'state'],
  ['status', 'status|progress'],
];

/** Words that may surround a tracking word without making the file about something else. */
const QUALIFIER =
  'my|our|the|and|project|agent|lead|session|team|task|work|current|next|latest|owner|log|file|notes?';

const ANY_KIND = KINDS.map(([, words]) => words).join('|');
const TRACKING_NAME = new RegExp(`^(?:(?:${QUALIFIER}|${ANY_KIND})(?:-|$))+$`);

/** What a page of an agent is about. HTML is also product code, so it is stored and never refused. */
const PAGE_KINDS: readonly SideFileKind[] = ['state', 'handoff', 'plan', 'receipt'];
const REPORT_NAME = new RegExp(
  `^(?:(?:${QUALIFIER}|${ANY_KIND})-)*reports?(?:-(?:${QUALIFIER}))*$`,
);

/** A date, a number, a version or a task id: `2026`, `05`, `v3`, `t1566`. */
const STAMP = /^[tv]?\d+$/;

/** Written by a package manager, by others or for a release, or thrown away. A worktree under `.cleo/worktrees` is an ordinary checkout. */
const MANAGED = /(?:^|\/)(?:\.changeset|node_modules|vendor|third[_-]party|\.git|\.Trash)\//;

/** CLEO's own folder. The CLI writes there, an agent's file tool should not. */
const CLEO_FOLDER = /(?:^|\/)\.cleo\/(?!worktrees\/)/;

/** Folders, at any depth, of slash commands, templates, examples and test data. */
const DEFINITIONS =
  /(?:^|\/)(?:commands|skills|agents|prompts|templates|examples?|tests?|__tests__|(?:__)?fixtures?(?:__)?)\//i;

/** Below a documentation folder a one-word name (`docs/api/status.md`) is a page about the word. */
const DOCS = /(?:^|\/)(?:docs?|documentation|runbooks?)\//i;

/** Further folders of a repository that hold the product itself. */
const PRODUCT =
  /(?:^|\/)(?:src|lib|app|web|www|web-?site|site|pages|testdata|public|static|assets|content|config|locales|i18n|migrations|schemas?|\.github)\//i;

/** Folders for what a command reads once: a commit message, the text of a pull request. */
const TEMPORARY =
  /^(?:\/private)?\/(?:tmp|var\/(?:tmp|folders))\/|(?:^|\/)(?:te?mp|scratch(?:pad)?)\//i;

/** Below the home directory: where a person keeps their own files. */
const PERSONAL =
  /^(?:Desktop|Documents|Downloads|Notes|OneDrive[^/]*|Dropbox[^/]*|Google Drive|iCloud Drive|Library\/(?:Mobile Documents|CloudStorage))\//i;

/** Below the home directory: the settings of programs. */
const SETTINGS =
  /^(?:Library|\.config|\.claude|\.codex|\.agents|\.kimi(?:-code)?|\.opencode|\.orca)\//;

/** Notes in words. A page in HTML is mostly a product, and `x.test.ts.txt` is a copy of source. */
const NOTE_NAME = /^[^.]+(?:\.\d[^.]*)*\.(?:md|markdown|txt)$/i;

/** Marked as not for others, such as a customer's case. macOS keeps `/tmp` and `/var` in `/private`. */
const PRIVATE = /(?!^\/private\/(?:tmp|var|etc)\/)(?:^|[^a-z])private(?:[^a-z]|$)/i;

/** `resume.md` alone may be a CV; these words, a task id or capitals say that a session is meant. */
const SESSION_RESUME =
  /(?:^|[^a-z])(?:resume-?points?|agent|lead|session|team|task|t\d+)(?:[^a-z]|$)/i;

/** Files that belong to a project or a harness by name, wherever they lie. */
const PRODUCT_NAME =
  /^(?:readme|changelog|licen[cs]e|notice|contributing|security|support|authors|code_of_conduct|agents|claude|gemini|skill)(?:\.[\w-]+)*$/i;

const PROSE_ENDING = /\.(?:md|markdown|txt|html?)$/i;
const DATA_ENDING = /\.(?:ya?ml|json)$/i;

/** Files whose text is never read, copied or counted. */
const SECRET_NAME =
  /^\.env(?:\.|$)|^\.(?:netrc|npmrc|pypirc|pgpass)$|^id_(?:rsa|dsa|ecdsa|ed25519)|\.(?:pem|key|p8|p12|pfx|jks|keystore)$|(?:^|[^a-z])(?:credentials?|secrets?|passwords?|passwd)(?:[^a-z]|$)|^(?:api[-_]?)?(?:tokens?|keys?)\.[a-z]+$/i;
const SECRET_FOLDER = /(?:^|\/)\.(?:ssh|aws|gnupg|kube|docker)\//;

/** A value or line with this many words is prose, not data. */
const PROSE_WORDS = 12;

/** Only the start of a file is looked at to tell prose from data. */
const PROSE_SAMPLE = 64 * 1024;

/**
 * Whether CLEO must keep its hands off a file because it may hold a secret.
 * Callers ask this before they read a file, not only before they store it.
 *
 * @param path - the file.
 * @returns `true` for environment files, keys and credential stores.
 */
export function isSecretFile(path: string): boolean {
  return SECRET_NAME.test(basename(path)) || SECRET_FOLDER.test(path.split(sep).join('/'));
}

/** The part of `path` below `root`, with `/`; the whole path when it lies elsewhere. */
function placeOf(path: string, root: string | null): string {
  const inside = root === null ? '..' : relative(root, path);
  return (inside.startsWith('..') || isAbsolute(inside) ? path : inside).split(sep).join('/');
}

/** The words of a name, all of them and joined without dates, numbers and task ids. */
function wordsOf(name: string): { readonly parts: readonly string[]; readonly words: string } {
  const parts = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '');
  return { parts, words: parts.filter((word) => !STAMP.test(word)).join('-') };
}

/** What an HTML page of an agent is about, or `null` for every other file. */
function pageKind(file: string, kind: SideFileKind | null): SideFileKind | null {
  const name = /^(.+)\.html?$/i.exec(file)?.[1];
  if (name === undefined) return null;
  if (kind !== null) return PAGE_KINDS.includes(kind) ? kind : null;
  return REPORT_NAME.test(wordsOf(name).words) ? 'report' : null;
}

/**
 * What a file tracks, judged by its name and folder.
 *
 * Every word of the name must be a tracking word, a neutral word such as
 * "project", a date, a number or a task id, so `http-status-codes.md` or
 * `todo-app-tutorial.md` say nothing. A name without an ending counts only in
 * capitals (`TODO`), since `bin/status` is a script.
 *
 * @param path - the file.
 * @param root - the project root; folders above it do not count.
 * @returns the kind, or `null` when the name does not tell.
 *
 * @example
 * ```typescript
 * sideFileKind('/repo/open-items.md', '/repo'); // "todo"
 * sideFileKind('/repo/docs/http-status-codes.md', '/repo'); // null
 * ```
 */
export function sideFileKind(path: string, root: string | null): SideFileKind | null {
  const file = basename(path);
  const name =
    /^(.+)\.(?:md|markdown|txt|html?|ya?ml|json)$/i.exec(file)?.[1] ??
    /^[A-Z0-9_-]+$/.exec(file)?.[0];
  if (name === undefined) return null;
  const { parts, words } = wordsOf(name);
  if (!TRACKING_NAME.test(words)) return null;
  const kind = KINDS.find(([, kindWords]) =>
    new RegExp(`(?:^|-)(?:${kindWords})(?:-|$)`).test(words),
  );
  if (!kind) return null;
  const place = placeOf(path, root);
  if (MANAGED.test(place) || CLEO_FOLDER.test(place) || DEFINITIONS.test(place)) return null;
  return parts.length === 1 && DOCS.test(place) ? null : kind[0];
}

/**
 * Folders in which a harness keeps its own plans and memory. The harness needs
 * these files, so they are mirrored and never refused (T16621). Read from Codex
 * 0.180.0 and OpenCode 2.6.7 (`~/.opencode/plan`) and 1.19.6 (its data folder).
 *
 * @param env - environment (`HOME` and each harness's own folder variable).
 * @returns absolute folders.
 */
function harnessFolders(env: Readonly<Record<string, string | undefined>>): string[] {
  const home = env.HOME;
  const at = (own: string | undefined, name: string): string | undefined =>
    own || (home ? join(home, name) : undefined);
  const claude = at(env.CLAUDE_CONFIG_DIR, '.claude');
  const codex = at(env.CODEX_HOME, '.codex');
  const opencode = at(env.XDG_DATA_HOME, join('.local', 'share'));
  return [
    ...(claude ? [join(claude, 'plans')] : []),
    ...(codex ? [join(codex, 'memories')] : []),
    ...(home ? [join(home, '.opencode', 'plan')] : []),
    ...(opencode ? [join(opencode, 'opencode', 'plans')] : []),
  ];
}

/**
 * Whether the harness itself asks for this file: a plan file or an entry of its
 * file memory.
 *
 * @param path - absolute path.
 * @param env - environment of the hook.
 */
export function isHarnessFile(
  path: string,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const place = path.split(sep).join('/');
  // Claude Code: <config>/projects/<project>/memory/. OpenCode 1: <project>/.opencode/plans/.
  if (/\/projects\/[^/]+\/memory\//.test(place) || /\/\.opencode\/plans\//.test(place)) return true;
  // Kimi 2.11.1: <home>/sessions/.../agents/<agent>/plans/, and <home>/plans/ for older ones.
  const kimi = env.KIMI_CODE_HOME || (env.HOME ? join(env.HOME, '.kimi-code') : undefined);
  if (kimi && path.startsWith(kimi + sep) && place.includes('/plans/')) return true;
  return harnessFolders(env).some((folder) => path.startsWith(folder + sep));
}

/** Whether JSON or YAML holds sentences: one value or line of {@link PROSE_WORDS} words. */
function holdsProse(text: string): boolean {
  return text
    .slice(0, PROSE_SAMPLE)
    .split(/["\n]/)
    .some((part) => part.trim().split(/\s+/).length >= PROSE_WORDS);
}

/**
 * What happens to a file that only its place gives away. Never a copy: in real use these were
 * private notes and query results (T16690). It becomes `refuse` once the test in real programs
 * shows less than one wrong refusal in a hundred: of 346 such files in three days of sessions,
 * about 70 were commit messages and pull request texts.
 */
export const AGENT_NOTES_ACTION: 'count' | 'refuse' = 'count';

/** The folder of CLEO's own worktrees, which are ordinary checkouts, up to the worktree. The group is what holds CLEO's folder. */
export const CLEO_WORKTREE =
  /^(.*)\/(?:\.cleo|\.local\/share\/cleo|Library\/Application Support\/cleo)\/worktrees\/[^/]+(?:\/|$)/;

/** Whether a folder on the way to the file begins with a dot, also above a repository. CLEO's own for its worktrees do not count. */
export function isInDotFolder(path: string): boolean {
  let place = path.split(sep).join('/');
  // One worktree may lie in another.
  while (CLEO_WORKTREE.test(place)) place = place.replace(CLEO_WORKTREE, '$1/');
  return /\/\.[^/]+\//.test(place);
}

/** Whether the file lies where nothing is copied from: git ignores it, or a folder begins with a dot. */
function isPrivateFolder(write: SideFileWrite): boolean {
  return write.ignored === true || isInDotFolder(write.path);
}

/**
 * Whether the file lies where a person keeps their own: their folders, a notes
 * vault, or a place marked private. Nothing is stored from there, whatever the
 * name says. A repository the session works in is work, also below `Documents`.
 */
export function isPersonal(
  write: Pick<SideFileWrite, 'path' | 'repo' | 'vault' | 'workspace'>,
  home: string | undefined,
): boolean {
  const { path, repo, vault, workspace } = write;
  if (vault || PRIVATE.test(path.split(sep).join('/'))) return true;
  return home !== undefined && PERSONAL.test(placeOf(path, home)) && !(repo !== null && workspace);
}

/**
 * Whether an agent keeps notes for itself here: sentences, in a lasting folder
 * outside every repository, that is neither the person's nor the session's work.
 */
function isAgentNote(write: SideFileWrite, home: string | undefined): boolean {
  const { path, repo, text } = write;
  if (repo !== null || write.workspace || write.generated || text === undefined) return false;
  const place = path.split(sep).join('/');
  const own = home ? placeOf(path, home) : place;
  const elsewhere = [TEMPORARY, CLEO_FOLDER, DEFINITIONS, DOCS, PRODUCT].some((folder) =>
    folder.test(place),
  );
  return NOTE_NAME.test(basename(path)) && !elsewhere && !SETTINGS.test(own) && holdsProse(text);
}

/**
 * Decide what happens to one write.
 *
 * @param write - the file and what is known about it.
 * @param env - environment of the hook, for the harness folders.
 * @param notes - what happens to an agent's notes; the constant, except in a test.
 * @returns the action, its reason, and the kind when the name tells.
 */
export function classifySideFile(
  write: SideFileWrite,
  env: Readonly<Record<string, string | undefined>>,
  notes: typeof AGENT_NOTES_ACTION = AGENT_NOTES_ACTION,
): SideFileVerdict {
  const { path, repo } = write;
  const pass = (reason: SideFileReason): SideFileVerdict => ({
    action: 'pass',
    reason,
    kind: null,
  });
  if (isSecretFile(path)) return pass('secret');

  const file = basename(path);
  const place = placeOf(path, repo);
  const data = DATA_ENDING.test(file);
  const kind = sideFileKind(path, repo);
  const isText = data || PROSE_ENDING.test(file) || kind !== null;
  if (isPersonal(write, env.HOME))
    return isText ? { action: 'count', reason: 'personal', kind } : pass('not-text');
  if (isHarnessFile(path, env)) return { action: 'mirror', reason: 'harness', kind };
  if (MANAGED.test(place)) return pass('managed');
  if (!isText) return pass('not-text');
  if (write.named) return pass('named-by-person');
  if (PRODUCT_NAME.test(file)) return pass('product');

  const productPlace = DEFINITIONS.test(place) || DOCS.test(place) || PRODUCT.test(place);
  const product = repo !== null && productPlace;
  const page = pageKind(file, kind);
  const hidden = isPrivateFolder(write);
  if (page !== null && !productPlace && !write.tracked && !write.generated)
    return hidden
      ? { action: 'count', reason: 'private-folder', kind: page }
      : { action: 'mirror', reason: 'agent-page', kind: page };
  if (kind !== null) {
    // A page is mostly a product, and `status.json` the output of a program.
    const clear =
      !data &&
      !/\.html?$/i.test(file) &&
      (kind !== 'resume' || /RESUME/.test(file) || SESSION_RESUME.test(file));
    const refuse = clear && !product && !write.tracked && !write.generated;
    if (refuse && hidden) return { action: 'refuse', reason: 'private-folder', kind };
    return { action: refuse ? 'refuse' : 'count', reason: 'tracking-name', kind };
  }
  if (product) return pass('product');
  if (write.tracked) return pass('tracked');
  if (write.generated) return pass('data');
  if (data && (write.text === undefined || !holdsProse(write.text))) return pass('data');
  if (isAgentNote(write, env.HOME)) return { action: notes, reason: 'agent-notes', kind: null };
  return { action: 'count', reason: 'unclear', kind: null };
}
