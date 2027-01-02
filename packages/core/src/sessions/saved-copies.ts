/**
 * Copies of the files the side-file hook stops or stores (T16690).
 *
 * They stay on this computer. That is why they are files of their own below
 * `<CLEO home>/side-files/` and not rows of `tasks_saved_records` beside the
 * saves of `cleo save`: that table syncs, and a table that does not sync still
 * travels in a vault snapshot and in a portable bundle, which copy the whole
 * store. This folder is excluded from both (`GLOBAL_HOME_RULES`). Forgetting a
 * copy removes a file, so nothing of it stays behind in a database page.
 *
 * One file is one path, whichever session wrote it: the highest revision is the
 * current one, and the same text makes no new revision.
 *
 * @task T16690
 */

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import type { SavedCopy, SavedState } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { getCleoHome, readDeclaredProjectIdentity } from '@cleocode/paths';
import { containsSecret, redactWrittenText } from '@cleocode/utils';
import { CleoError } from '../errors.js';
import { computeStableProjectHash } from '../project-scope.js';

/** Folder of the copies below the CLEO home. Never part of a snapshot or a bundle. */
export const COPIES_FOLDER = 'side-files';

/** Where the removal of copies is recorded, below the project's `.cleo`. */
const FORGET_AUDIT = 'audit/side-files.jsonl';

/** One file the hook hands over. */
export interface CopyInput {
  /** Root of the project it belongs to. */
  readonly root: string;
  readonly path: string;
  readonly text: string;
  readonly agent: string;
  readonly sessionId: string;
  readonly kind: string;
  readonly harness: string;
}

type StoredCopy = Pick<
  SavedState,
  | 'id'
  | 'kind'
  | 'agent'
  | 'source'
  | 'revision'
  | 'digest'
  | 'text'
  | 'origin'
  | 'sessionId'
  | 'createdAt'
>;

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const FILE_NAME = /^([0-9a-f]{16})-(\d+)\.json$/;

function folderOf(root: string): string {
  const identity = readDeclaredProjectIdentity(root)?.projectId ?? computeStableProjectHash(root);
  return join(getCleoHome(), COPIES_FOLDER, sha256(identity).slice(0, 16));
}

/** The revisions of every file, oldest first, by file. A broken one is left out. */
function revisions(root: string): Map<string, StoredCopy[]> {
  const folder = folderOf(root);
  const files = new Map<string, StoredCopy[]>();
  if (!existsSync(folder)) return files;
  const names = readdirSync(folder).flatMap((name) => {
    const [, key, revision] = FILE_NAME.exec(name) ?? [];
    return key === undefined ? [] : [{ name, key, revision: Number(revision) }];
  });
  for (const { name, key } of names.sort((a, b) => a.revision - b.revision)) {
    try {
      const copy: StoredCopy = JSON.parse(readFileSync(join(folder, name), 'utf-8'));
      files.set(key, [...(files.get(key) ?? []), copy]);
    } catch {
      // Cut off by a crash while it was written: the text was then not reported as kept.
    }
  }
  return files;
}

/** The path a copy was meant for. */
const pathOf = (copy: Pick<SavedState, 'origin' | 'source'>): string =>
  copy.origin.path ?? copy.source.replace(/^file:/, '');

/** Whether a saved record is a copy of a file, and not what an agent saved itself. */
export const isCopy = (state: Pick<SavedState, 'kind' | 'source'>): boolean =>
  state.kind !== 'state' || state.source.startsWith('file:');

/**
 * Keep the text of one file. It is on disk when this returns.
 *
 * @param input - the file and who wrote it.
 * @returns the copy's id; `masked` when a credential was cut from it.
 * @throws CleoError for a file that holds secrets by its name.
 */
export function saveCopy(input: CopyInput): { id: string; masked: boolean; changed: boolean } {
  const { root, path, agent, sessionId, kind, harness } = input;
  if (containsSecret(basename(path)))
    // @sync-invariant none:local-only a file that holds secrets is never stored
    throw new CleoError(ExitCode.VALIDATION_ERROR, 'A file that holds secrets is never saved', {
      fix: 'Name where the secret is kept instead.',
    });
  const text = redactWrittenText(input.text);
  const masked = text !== input.text;
  const digest = sha256(text);
  const key = sha256(path).slice(0, 16);
  const last = revisions(root).get(key)?.at(-1);
  if (last?.digest === digest) return { id: last.id, masked, changed: false };
  const folder = folderOf(root);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (let revision = (last?.revision ?? 0) + 1; ; revision++) {
    const id = `copy-${key}-${revision}`;
    const copy: StoredCopy = {
      id,
      kind,
      agent,
      source: `file:${path}`,
      revision,
      digest,
      text,
      origin: { harness, path },
      sessionId,
      createdAt: new Date().toISOString(),
    };
    let file: number;
    try {
      // Another session may keep the same file at the same moment: it then has this number.
      file = openSync(join(folder, `${key}-${revision}.json`), 'wx', 0o600);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') continue;
      throw error;
    }
    try {
      writeFileSync(file, JSON.stringify(copy));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    return { id, masked, changed: true };
  }
}

function toState(copy: StoredCopy, before: StoredCopy | undefined, current: boolean): SavedState {
  return {
    ...copy,
    visibility: 'device',
    projectId: null,
    taskId: null,
    links: { tasks: [], prs: [], runs: [] },
    parts: [],
    replaces: before?.id ?? null,
    current,
  };
}

/**
 * The copies of a project, newest first, one for each file.
 *
 * @param root - project root.
 * @param options - `history`: older revisions too.
 */
export function listCopies(root: string, options: { history?: boolean } = {}): SavedState[] {
  return [...revisions(root).values()]
    .flatMap((all) =>
      all
        .map((copy, at) => toState(copy, all[at - 1], at === all.length - 1))
        .filter((copy) => copy.current || options.history),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** One copy on one line of a list. */
export function copyLine(copy: SavedState): SavedCopy {
  const { id, kind, agent, sessionId, revision, createdAt } = copy;
  return {
    id,
    path: pathOf(copy),
    kind,
    agent,
    sessionId,
    revision,
    createdAt,
    read: `cleo save --show ${id}`,
  };
}

/** Which copies to forget: one by its id, or all below a folder. */
export type ForgetTarget = { readonly id: string } | { readonly folder: string };

/** Whether a copy is meant. With an id every revision of its file is. */
export function isMeant(
  copy: SavedState,
  target: ForgetTarget,
  all: readonly SavedState[],
): boolean {
  if ('folder' in target) {
    const inside = relative(resolve(target.folder), pathOf(copy));
    return inside === '' || !(inside.startsWith('..') || isAbsolute(inside));
  }
  const named = all.find((other) => other.id === target.id);
  return named !== undefined && pathOf(named) === pathOf(copy);
}

/** Remove copies kept as files, with every revision. */
export function removeCopies(root: string, ids: readonly string[]): void {
  for (const id of ids)
    rmSync(join(folderOf(root), `${id.replace(/^copy-/, '')}.json`), { force: true });
}

/** Record that copies were forgotten: which and by whom, never their text. */
export function recordForgotten(root: string, who: string, forgotten: readonly SavedCopy[]): void {
  const file = join(root, '.cleo', FORGET_AUDIT);
  mkdirSync(join(root, '.cleo', 'audit'), { recursive: true });
  const line = {
    at: new Date().toISOString(),
    who,
    forgot: forgotten.map(({ id, path }) => ({ id, path })),
  };
  appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
}
