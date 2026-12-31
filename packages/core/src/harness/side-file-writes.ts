/**
 * The files one tool call writes, whatever the harness calls its tools (T16578).
 *
 * Claude Code, OpenCode and Kimi name the same three facts differently (path,
 * new text, replaced text), Codex sends a patch, and all have a shell. This is
 * the only place that knows the names; what happens to a write is decided by
 * `classifySideFile`.
 *
 * @task T16578
 */

import { resolve } from 'node:path';
import type { HookJsonValue } from '@cleocode/contracts';
import { type ShellWrite, shellWrites } from '../resources/heavy-command.js';
import { isSecretFile } from './side-file.js';

/** One replacement in an existing file. */
export interface TextEdit {
  readonly old: string;
  readonly next: string;
  readonly all: boolean;
}

/** One file a tool call writes. */
export interface ToolWrite extends ShellWrite {
  /** Replacements in the file as it is now; `text` is `null` then. */
  readonly edits?: readonly TextEdit[];
}

type JsonObject = { readonly [key: string]: HookJsonValue };

const isObject = (value: HookJsonValue | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The first of several fields that is a string. */
const text = (from: JsonObject, ...names: readonly string[]): string | undefined => {
  for (const name of names) {
    const value = from[name];
    if (typeof value === 'string') return value;
  }
  return undefined;
};

function editOf(from: HookJsonValue): TextEdit | null {
  if (!isObject(from)) return null;
  const old = text(from, 'old_string', 'oldString', 'old');
  const next = text(from, 'new_string', 'newString', 'new');
  if (old === undefined || next === undefined) return null;
  return { old, next, all: (from.replace_all ?? from.replaceAll) === true };
}

/** Files a Codex patch adds or changes. The text of a changed file is not in the patch. */
function patchWrites(patch: string, cwd: string, isSecret: (path: string) => boolean): ToolWrite[] {
  return patch
    .split(/^\*\*\* (?=(?:Add|Update|Delete) File: |End Patch)/m)
    .flatMap((part): ToolWrite[] => {
      const head = /^(Add|Update) File: (.+)\n/.exec(part);
      if (!head) return [];
      const moved = /^\*\*\* Move to: (.+)$/m.exec(part)?.[1];
      const added = part
        .slice(head[0].length)
        .split('\n')
        .filter((line) => line.startsWith('+'))
        .map((line) => `${line.slice(1)}\n`)
        .join('');
      return [
        {
          path: resolve(cwd, (moved ?? (head[2] as string)).trim()),
          text: head[1] === 'Add' ? added : null,
          append: false,
          generated: false,
          ...(isSecret(resolve(cwd, (head[2] as string).trim())) && moved && { secret: true }),
        },
      ];
    });
}

/**
 * The files a tool call is about to write.
 *
 * @param input - the tool's input as the harness sent it.
 * @param cwd - directory relative paths start from.
 * @param env - environment a shell command runs in.
 * @param isSecret - whether a file must not be read; a file it is copied into is marked.
 * @returns the writes; empty for a call that writes no file, or an unknown shape.
 */
export function toolWrites(
  input: HookJsonValue | undefined,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  isSecret: (path: string) => boolean = isSecretFile,
): ToolWrite[] {
  if (!isObject(input)) return [];
  const command = text(input, 'command', 'patchText', 'input');
  if (command !== undefined)
    return command.trimStart().startsWith('*** Begin Patch')
      ? patchWrites(command, cwd, isSecret)
      : // OpenCode and Kimi name the directory of one command in the call itself.
        shellWrites(command, resolve(cwd, text(input, 'workdir', 'cwd') ?? ''), env, isSecret);
  const file = text(input, 'file_path', 'filePath', 'path');
  if (file === undefined) return [];
  const path = resolve(cwd, file);
  const content = text(input, 'content');
  if (content !== undefined)
    return [{ path, text: content, append: input.mode === 'append', generated: false }];
  const list = input.edits ?? input.edit ?? input;
  const edits = (Array.isArray(list) ? list : [list]).map(editOf);
  if (edits.length === 0 || edits.includes(null)) return [];
  return [
    {
      path,
      text: null,
      append: false,
      generated: false,
      edits: edits.filter((edit) => edit !== null),
    },
  ];
}

/**
 * The text a file will hold after its edits.
 *
 * @param current - the file as it is now.
 * @param edits - the replacements, in order.
 * @returns the new text, or `null` when an edit does not fit (the harness will refuse it too).
 */
export function applyTextEdits(current: string, edits: readonly TextEdit[]): string | null {
  let result = current;
  for (const { old, next, all } of edits) {
    if (old === '') {
      if (result !== '') return null;
      result = next;
      continue;
    }
    if (!result.includes(old)) return null;
    result = all ? result.split(old).join(next) : result.replace(old, () => next);
  }
  return result;
}
