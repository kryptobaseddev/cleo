/**
 * The hint for an agent that keeps status in a file of its own.
 *
 * A file such as `open-items.md` is invisible to `cleo resume`, the board and
 * every other agent. The `cleo hook status-file` PostToolUse hook asks this
 * module after each file write; the second write to such a file in a session
 * gets one line naming the CLEO command that fits. It only ever warns.
 *
 * The rule reads the file's PATH only, never its text: a name made up entirely
 * of status words, outside folders of commands, templates and test data, so `http-status-codes.md` or `todo-app-tutorial.md` stay
 * silent. A name without an ending counts only in capitals (`TODO`), since
 * `bin/status` is a script. What is kept is two empty marker files per hinted
 * file, named by a hash of its path, under `~/.cache/cleo/status-file/<session>/`.
 *
 * @task T16511
 */

import { hash } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** What a status-like file holds. */
export type StatusFileKind = 'waiting' | 'todo' | 'handoff' | 'status';

/** Status words, first match wins. A name's words are joined with `-` before matching. */
const KINDS: ReadonlyArray<readonly [StatusFileKind, string]> = [
  ['waiting', 'waiting(?:-on|-for)?'],
  ['todo', 'to-?dos?(?:-?list)?|open-?(?:items?|tasks?)'],
  ['handoff', 'hand-?(?:offs?|overs?)'],
  ['status', 'status'],
];

/** Words that may surround a status word without making the file about something else. */
const QUALIFIER =
  'my|our|the|and|project|agent|lead|session|team|task|work|current|next|latest|owner|log|file|notes?';

const ANY_KIND = KINDS.map(([, words]) => words).join('|');
const STATUS_NAME = new RegExp(`^(?:(?:${QUALIFIER}|${ANY_KIND})(?:-|$))+$`);

/** A date, a number, a version or a task id: `2026`, `05`, `v3`, `t1566`. */
const STAMP = /^[tv]?\d+$/;

/** Files CLEO or a package manager owns. A worktree under `.cleo/worktrees` is an ordinary checkout. */
const MANAGED = /(?:^|\/)(?:\.cleo\/(?!worktrees\/)|\.changeset\/|node_modules\/)/;

/** Folders, at any depth, of slash commands, templates, examples and test data. */
const DEFINITIONS =
  /(?:^|\/)(?:commands|skills|agents|prompts|templates|examples?|tests?|__tests__|(?:__)?fixtures?(?:__)?)\//i;

/** Below a documentation folder a one-word name (`docs/api/status.md`) is a page about the word. */
const DOCS = /(?:^|\/)(?:docs?|documentation)\//i;

/** Unused session folders are removed after this long. */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

const COMMANDS: Readonly<Record<StatusFileKind, string>> = {
  waiting:
    'cleo update <id> --waiting-on owner|person|pr|lab|ci --waiting-for "<what ends the wait>"',
  todo: 'cleo add "<title>" --type task --parent <epicId> --acceptance "<criterion>"',
  handoff: 'cleo update <id> --note "<state and next step>" (cleo resume reads it back)',
  status: 'cleo update <id> --note "<state>"',
};

/**
 * Whether a file is one an agent tracks its own work in, judged by its path.
 *
 * @param path - the written file.
 * @param root - the project root; folders above it do not count.
 * @returns what the file holds, or `null` for every other file.
 *
 * @example
 * ```typescript
 * statusFileKind('/repo/open-items.md', '/repo'); // "todo"
 * statusFileKind('/repo/docs/http-status-codes.md', '/repo'); // null
 * ```
 */
export function statusFileKind(path: string, root: string): StatusFileKind | null {
  const file = basename(path);
  const name = /^(.+)\.(?:md|markdown|txt)$/i.exec(file)?.[1] ?? /^[A-Z0-9_-]+$/.exec(file)?.[0];
  if (name === undefined) return null;
  const parts = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '');
  const words = parts.filter((word) => !STAMP.test(word)).join('-');
  if (!STATUS_NAME.test(words)) return null;
  const kind = KINDS.find(([, kindWords]) =>
    new RegExp(`(?:^|-)(?:${kindWords})(?:-|$)`).test(words),
  );
  if (!kind) return null;
  const inside = relative(root, path);
  const place = (inside.startsWith('..') || isAbsolute(inside) ? path : inside)
    .split(sep)
    .join('/');
  if (MANAGED.test(place) || DEFINITIONS.test(place)) return null;
  return parts.length === 1 && DOCS.test(place) ? null : kind[0];
}

/** Create an empty marker; `false` when it was already there. */
function mark(path: string): boolean {
  try {
    writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'EEXIST') return false;
    throw err;
  }
}

/** Remove the folders of sessions that ended long ago. */
function dropOldSessions(store: string): void {
  for (const name of readdirSync(store)) {
    const dir = join(store, name);
    const at = statSync(dir, { throwIfNoEntry: false })?.mtimeMs;
    if (at !== undefined && Date.now() - at > KEEP_MS)
      rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Note one file write and answer with the hint when it is due: at the second
 * write to a status-like file in a session, and never again for that file.
 *
 * @param write - the written file, the project root and the harness session.
 * @param env - environment (`HOME`; `CLEO_STATUS_FILE_HINT=off` turns the hint off).
 * @returns one line, or `null`.
 */
export function statusFileHint(
  write: { readonly path: string; readonly root: string; readonly sessionId: string },
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  if (env.CLEO_STATUS_FILE_HINT?.trim().toLowerCase() === 'off') return null;
  if (!env.HOME || !/^[A-Za-z0-9_-]{1,128}$/.test(write.sessionId)) return null;
  const path = resolve(write.root, write.path);
  const kind = statusFileKind(path, write.root);
  if (kind === null) return null;

  const dir = join(env.HOME, '.cache', 'cleo', 'status-file', write.sessionId);
  if (mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined) dropOldSessions(dirname(dir));
  const marker = join(dir, hash('sha256', path));
  // The second marker is created once, so parallel writes cannot both print.
  if (mark(marker) || !mark(`${marker}.hinted`)) return null;

  const name = basename(path).replace(/[^\w.-]+/g, ' ');
  return `[cleo] ${name} looks like a ${kind} file kept outside CLEO, where cleo resume and other agents cannot see it. The command that fits: ${COMMANDS[kind]}. Shown once per file; CLEO_STATUS_FILE_HINT=off turns it off.`;
}
