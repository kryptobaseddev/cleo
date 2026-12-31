/**
 * Heavy-command planner for the provider hook (`cleo hook heavy-command`).
 *
 * An agent harness hands the hook the shell command line an agent is about to
 * run. This module finds the heavy commands in it (test runners, compilers,
 * builds, installs) and rewrites each one to `cleo run --wait --class <c> --`,
 * so it is admitted through the machine-wide ResourceGovernor like every other
 * heavy job. Recognition is {@link looksHeavy} / {@link resolveRunClass} from
 * the dependency-free `run-class.ts` (the same code `cleo run` uses to infer
 * its class); this module only adds the shell structure around them.
 *
 * The rewrite never changes what the line does. It wraps the heavy simple
 * command IN PLACE and leaves every operator to the agent's own shell, so
 * pipelines, `pipefail`, `|&`, `&>`, globs and the `time` keyword keep their
 * meaning in whatever shell runs the line (zsh, bash, dash):
 *
 * - `pnpm test | tail` → `cleo run … -- pnpm test | tail`
 * - `pnpm test &> out.log` → `cleo run … -- pnpm test &> out.log`
 * - `cd x && pnpm test` → `cd x && cleo run … -- pnpm test` (the `cd` still
 *   moves the agent's shell)
 * - `CI=1 pnpm test` → `CI=1 cleo run … -- pnpm test` (the assignment reaches
 *   `cleo run`, which passes its environment on)
 *
 * The prefix asks `cleo run` for `--passthrough`: the child keeps the line's
 * stdin, stdout and stderr, and its exit code comes back unchanged. Only the
 * prefix is inserted; every other byte of the line stays as written.
 *
 * A heavy command is only reported (`warn`), never rewritten, when it runs in
 * a subshell, inside `$(…)` or backticks, as a background job (`&`), inside a
 * compound command (`if`, `for`, `while`, `case`, `{ …; }`, `!`), reads a
 * heredoc, or shares a pipeline with another heavy command (both would start
 * at once and could wait on each other through the pipe).
 *
 * What counts as heavy is entirely `run-class`'s call: only the command word
 * counts (`git commit -m vitest` and `grep -rn tsc .` never do), and
 * `--version`/`--help` and watch/dev/serve modes are never heavy, because a
 * job that never exits would hold a slot forever.
 *
 * @module resources/heavy-command
 * @task T12983
 * @epic T12978
 */

import { accessSync, existsSync, constants as fsConstants, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  HeavyCommandHookMode,
  HeavyCommandPlan,
  HeavyCommandSegment,
  ResourceClass,
} from '@cleocode/contracts';
import { looksHeavy, resolveRunClass } from './run-class.js';

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

/** One shell word, with what the planner needs to know about it. */
interface Word {
  readonly kind: 'word';
  readonly start: number;
  readonly end: number;
  /** Value after quote removal; expansions are left verbatim. */
  readonly value: string;
  /** Contains a `$` or backtick expansion outside single quotes. */
  readonly expands: boolean;
  /** Starts with an unquoted `NAME=`: an assignment in command position. */
  readonly assignment: boolean;
  /** Entirely unquoted and unescaped (a reserved word can only be bare). */
  readonly bare: boolean;
  /**
   * A glob or brace character (`*`, `?`, `[`, `{`, and zsh EXTENDED_GLOB's
   * `^`, `~`, `#`) appeared outside quotes (T13124).
   */
  readonly globby: boolean;
}

/** A control or redirection operator. */
interface Op {
  readonly kind: 'op';
  readonly start: number;
  readonly end: number;
  readonly op: string;
}

type Token = Word | Op;

/** One heredoc body. */
interface Heredoc {
  readonly text: string;
  /** The shell passes the text on as written: a quoted delimiter, or nothing to expand. */
  readonly literal: boolean;
}

/** The lexed form of a command line (or of one `$(…)` body). */
interface Lexed {
  /** The text the token offsets index into. */
  readonly src: string;
  readonly tokens: readonly Token[];
  /** Command substitution bodies, lexed the same way. */
  readonly substitutions: readonly Lexed[];
  /** Heredoc bodies, in the order of their `<<` operators. */
  readonly heredocs: readonly Heredoc[];
  /** Offset just past the lexed text (past the closing `)` in paren mode). */
  readonly end: number;
  /** Set when the text is not valid shell (unterminated quote or `$(`). */
  readonly error: string | null;
}

/** Operators, longest first so a prefix never shadows a longer one. */
const OPERATORS = [
  ';;&',
  '&>>',
  '<<<',
  '<<-',
  '&&',
  '||',
  ';;',
  ';&',
  '|&',
  '&>',
  '<<',
  '>>',
  '<&',
  '>&',
  '<>',
  '>|',
  '&',
  '|',
  ';',
  '<',
  '>',
  '(',
  ')',
];

const OPERATOR_START = new Set(['|', '&', ';', '<', '>', '(', ')']);
/** A `$name` or special parameter right after a `$` (sticky: matched at `lastIndex`). */
const PARAM_NAME = /[A-Za-z_][A-Za-z0-9_]*|[0-9?$!#@*-]/y;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Mutable word under construction. */
interface Draft {
  start: number;
  value: string;
  expands: boolean;
  assignment: boolean;
  bare: boolean;
  globby: boolean;
}

/** A heredoc whose body starts after the next newline. */
interface PendingHeredoc {
  readonly delimiter: string;
  readonly quoted: boolean;
  readonly stripTabs: boolean;
}

/**
 * Lex `src` from `from` the way a POSIX shell tokenises it. In `paren` mode
 * (a `$(…)` body) lexing stops at the unmatched `)`.
 */
function lexShell(src: string, from: number, mode: 'top' | 'paren'): Lexed {
  const tokens: Token[] = [];
  const substitutions: Lexed[] = [];
  const heredocs: Heredoc[] = [];
  const pending: PendingHeredoc[] = [];
  let heredocDelimiterNext: { stripTabs: boolean } | null = null;
  let depth = 0;
  // Asserted so control flow does not narrow it to `null`: the closures below assign it.
  let cur = null as Draft | null;
  let i = from;

  const fail = (error: string): Lexed => ({
    src,
    tokens,
    substitutions,
    heredocs,
    end: src.length,
    error,
  });
  const begin = (at: number): Draft => {
    cur ??= {
      start: at,
      value: '',
      expands: false,
      assignment: false,
      bare: true,
      globby: false,
    };
    return cur;
  };
  const finish = (at: number): void => {
    if (cur === null) return;
    const word: Word = {
      kind: 'word',
      start: cur.start,
      end: at,
      value: cur.value,
      expands: cur.expands,
      assignment: cur.assignment,
      bare: cur.bare,
      globby: cur.globby,
    };
    tokens.push(word);
    cur = null;
    if (heredocDelimiterNext !== null) {
      pending.push({
        delimiter: word.value,
        quoted: !word.bare,
        stripTabs: heredocDelimiterNext.stripTabs,
      });
      heredocDelimiterNext = null;
    }
  };
  /** Take in heredoc bodies that start at `at` (just past a newline). */
  const skipHeredocs = (at: number): number => {
    let pos = at;
    for (const doc of pending.splice(0)) {
      const lines: string[] = [];
      while (pos < src.length) {
        const nl = src.indexOf('\n', pos);
        const lineEnd = nl === -1 ? src.length : nl;
        let line = src.slice(pos, lineEnd);
        if (doc.stripTabs) line = line.replace(/^\t+/, '');
        pos = nl === -1 ? src.length : nl + 1;
        if (line === doc.delimiter) break;
        lines.push(line);
      }
      const text = lines.map((line) => `${line}\n`).join('');
      heredocs.push({ text, literal: doc.quoted || !/[$`\\]/.test(text) });
    }
    return pos;
  };
  /** Consume a `$` construct at `at`; returns the offset past it. */
  const dollar = (at: number, draft: Draft): number | Lexed => {
    const next = src[at + 1];
    if (next === '(' && src[at + 2] === '(') {
      const close = matchArithmetic(src, at + 3);
      if (close === -1) return fail('unterminated $((');
      draft.value += src.slice(at, close);
      draft.expands = true;
      return close;
    }
    if (next === '(') {
      const body = lexShell(src, at + 2, 'paren');
      if (body.error !== null) return body;
      substitutions.push(body);
      draft.value += src.slice(at, body.end);
      draft.expands = true;
      return body.end;
    }
    if (next === '{') {
      const close = src.indexOf('}', at + 2);
      if (close === -1) return fail('unterminated ${');
      draft.value += src.slice(at, close + 1);
      draft.expands = true;
      return close + 1;
    }
    if (next === "'") {
      let j = at + 2;
      while (j < src.length && src[j] !== "'") j += src[j] === '\\' ? 2 : 1;
      if (j >= src.length) return fail("unterminated $'");
      draft.value += src.slice(at + 2, j);
      draft.bare = false;
      return j + 1;
    }
    // Matched in place at `lastIndex` (sticky), anchored to the `$`.
    PARAM_NAME.lastIndex = at + 1;
    const name = PARAM_NAME.exec(src);
    if (name) {
      draft.value += `$${name[0]}`;
      draft.expands = true;
      return at + 1 + name[0].length;
    }
    draft.value += '$';
    return at + 1;
  };
  /** Consume a backtick substitution at `at`; returns the offset past it. */
  const backtick = (at: number, draft: Draft): number | Lexed => {
    let j = at + 1;
    while (j < src.length && src[j] !== '`') j += src[j] === '\\' ? 2 : 1;
    if (j >= src.length) return fail('unterminated backtick');
    substitutions.push(lexShell(src.slice(at + 1, j).replace(/\\`/g, '`'), 0, 'top'));
    draft.value += src.slice(at, j + 1);
    draft.expands = true;
    return j + 1;
  };

  while (i < src.length) {
    const ch = src[i] as string;
    if (ch === ' ' || ch === '\t') {
      finish(i);
      i++;
    } else if (ch === '\\') {
      if (src[i + 1] === '\n') {
        i += 2;
      } else if (i + 1 >= src.length) {
        return fail('trailing backslash');
      } else {
        const d = begin(i);
        d.value += src[i + 1];
        d.bare = false;
        i += 2;
      }
    } else if (ch === '\n') {
      finish(i);
      tokens.push({ kind: 'op', start: i, end: i + 1, op: '\n' });
      i = pending.length > 0 ? skipHeredocs(i + 1) : i + 1;
    } else if (ch === '#' && cur === null) {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (ch === "'") {
      const close = src.indexOf("'", i + 1);
      if (close === -1) return fail('unterminated single quote');
      const d = begin(i);
      d.value += src.slice(i + 1, close);
      d.bare = false;
      i = close + 1;
    } else if (ch === '"') {
      const d = begin(i);
      d.bare = false;
      let j = i + 1;
      let closed = false;
      while (j < src.length) {
        const c = src[j] as string;
        if (c === '"') {
          closed = true;
          break;
        }
        if (c === '\\' && j + 1 < src.length && '$`"\\\n'.includes(src[j + 1] as string)) {
          if (src[j + 1] !== '\n') d.value += src[j + 1];
          j += 2;
        } else if (c === '$') {
          const r = dollar(j, d);
          if (typeof r !== 'number') return r;
          j = r;
        } else if (c === '`') {
          const r = backtick(j, d);
          if (typeof r !== 'number') return r;
          j = r;
        } else {
          d.value += c;
          j++;
        }
      }
      if (!closed) return fail('unterminated double quote');
      i = j + 1;
    } else if (ch === '$') {
      const r = dollar(i, begin(i));
      if (typeof r !== 'number') return r;
      i = r;
    } else if (ch === '`') {
      const r = backtick(i, begin(i));
      if (typeof r !== 'number') return r;
      i = r;
    } else if ((ch === '<' || ch === '>') && src[i + 1] === '(') {
      // Process substitution: one word.
      const d = begin(i);
      const body = lexShell(src, i + 2, 'paren');
      if (body.error !== null) return body;
      substitutions.push(body);
      d.value += src.slice(i, body.end);
      d.expands = true;
      i = body.end;
    } else if (OPERATOR_START.has(ch)) {
      if (mode === 'paren' && ch === ')' && depth === 0) {
        finish(i);
        return { src, tokens, substitutions, heredocs, end: i + 1, error: null };
      }
      // `2>&1`: an all-digit word glued to a redirection is its fd.
      let start = i;
      if ((ch === '<' || ch === '>') && cur?.bare && /^\d+$/.test(cur.value)) {
        start = cur.start;
        cur = null;
      } else {
        finish(i);
      }
      const op = OPERATORS.find((o) => src.startsWith(o, i)) as string;
      if (op === '(') depth++;
      if (op === ')') depth--;
      if (op === '<<' || op === '<<-') heredocDelimiterNext = { stripTabs: op === '<<-' };
      tokens.push({ kind: 'op', start, end: i + op.length, op });
      i += op.length;
    } else if (ch === '=' && cur !== null && !cur.assignment && cur.bare && NAME.test(cur.value)) {
      cur.assignment = true;
      cur.value += ch;
      i++;
    } else {
      const d = begin(i);
      d.value += ch;
      // zsh's EXTENDED_GLOB adds `^`, `~` and a mid-word `#` to `*?[` and braces.
      if ('*?[{^~#'.includes(ch)) d.globby = true;
      i++;
    }
  }
  finish(src.length);
  if (mode === 'paren') return fail('unterminated $(');
  return { src, tokens, substitutions, heredocs, end: src.length, error: null };
}

/** Offset past the `))` closing a `$((` that opened before `from`, or -1. */
function matchArithmetic(src: string, from: number): number {
  let depth = 0;
  for (let j = from; j < src.length; j++) {
    if (src[j] === '(') depth++;
    else if (src[j] === ')') {
      if (depth === 0) return src[j + 1] === ')' ? j + 2 : -1;
      depth--;
    }
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Recognition
// ---------------------------------------------------------------------------

/** Shell words that open or continue a compound command. */
const RESERVED = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'do',
  'done',
  'case',
  'esac',
  'while',
  'until',
  'for',
  'in',
  'select',
  'function',
  'coproc',
  '{',
  '}',
  '!',
  '[[',
  ']]',
]);

/** Short `--class` names for the classes {@link resolveRunClass} infers. */
const CLASS_ALIAS: Readonly<Partial<Record<ResourceClass, string>>> = {
  light: 'light',
  'test-run': 'test',
  'scoped-build': 'build',
  'full-build': 'full-build',
  'db-heavy': 'db',
};

function base(token: string): string {
  return token.split('/').pop() ?? token;
}

/** Whether a command is already governed: `cleo run …` or `~/.cleo-heavy/run.sh …`. */
function isGoverned(argv: readonly string[]): boolean {
  const head = argv[0] ?? '';
  if ((base(head) === 'cleo' || base(head) === 'ct') && argv[1] === 'run') return true;
  return head.endsWith('.cleo-heavy/run.sh');
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

const REDIRECTIONS = new Set([
  '<',
  '>',
  '>>',
  '<<',
  '<<-',
  '<<<',
  '<&',
  '>&',
  '<>',
  '>|',
  '&>',
  '&>>',
]);
const SEPARATORS = new Set(['&&', '||', ';', '\n', '&', ';;', ';&', ';;&']);
/** Reserved words that open a compound command (in command position). */
const COMPOUND_OPEN = new Set(['if', 'while', 'until', 'for', 'case', 'select', '{', 'function']);
/** Reserved words that close one. */
const COMPOUND_CLOSE = new Set(['fi', 'done', 'esac', '}']);

/** One pipeline stage: its words and whether it reads a heredoc. */
interface Stage {
  readonly words: readonly Word[];
  readonly heredoc: boolean;
}

/** One list element (a pipeline between separators). */
interface Element {
  readonly tokens: readonly Token[];
  /** Ended by `&`: a background job. */
  readonly background: boolean;
  /** Inside, or part of, a subshell or a compound command. */
  readonly nested: boolean;
}

/**
 * Split a token stream into list elements, marking every element that sits in
 * a subshell or compound command. Paren and compound depth are tracked across
 * elements, so `if x; then pnpm test; fi` marks the middle element nested.
 */
function splitElements(tokens: readonly Token[]): Element[] {
  const out: Element[] = [];
  let group: Token[] = [];
  let paren = 0;
  let compound = 0;
  let nested = false;
  let atCommand = true;
  const flush = (background: boolean): void => {
    if (group.length > 0) out.push({ tokens: group, background, nested });
    group = [];
    nested = paren > 0 || compound > 0;
    atCommand = true;
  };
  for (const t of tokens) {
    if (t.kind === 'op' && SEPARATORS.has(t.op)) {
      flush(t.op === '&');
      continue;
    }
    group.push(t);
    if (t.kind === 'op') {
      if (t.op === '(' || t.op === ')') {
        nested = true;
        paren += t.op === '(' ? 1 : -1;
      }
      if (t.op === '(' || t.op === '|' || t.op === '|&') atCommand = true;
      continue;
    }
    if (!atCommand) continue;
    if (t.bare && RESERVED.has(t.value)) {
      nested = true;
      if (COMPOUND_OPEN.has(t.value)) compound++;
      if (COMPOUND_CLOSE.has(t.value)) compound--;
    } else if (!t.assignment) {
      atCommand = false;
    }
  }
  flush(false);
  // An unbalanced line is not one this planner understands: treat it all as nested.
  if (paren !== 0 || compound !== 0) return out.map((e) => ({ ...e, nested: true }));
  return out;
}

function splitStages(tokens: readonly Token[]): Stage[] {
  const stages: Stage[] = [];
  let words: Word[] = [];
  let heredoc = false;
  let skipNext = false;
  for (const t of tokens) {
    if (t.kind === 'op') {
      if (t.op === '|' || t.op === '|&') {
        stages.push({ words, heredoc });
        words = [];
        heredoc = false;
      } else if (REDIRECTIONS.has(t.op)) {
        heredoc ||= t.op === '<<' || t.op === '<<-';
        skipNext = true;
      }
      continue;
    }
    if (skipNext) {
      skipNext = false;
      continue;
    }
    words.push(t);
  }
  stages.push({ words, heredoc });
  return stages;
}

/** The stage's words from its command word on (leading assignments dropped). */
function commandWords(stage: Stage): readonly Word[] {
  let k = 0;
  while (k < stage.words.length && (stage.words[k] as Word).assignment) k++;
  return stage.words.slice(k);
}

/** Drop a leading `time` keyword and its flags; returns the words after them. */
function afterTime(words: readonly Word[]): readonly Word[] {
  if (words[0]?.bare !== true || words[0].value !== 'time') return words;
  let k = 1;
  while (k < words.length && (words[k] as Word).value.startsWith('-')) k++;
  return words.slice(k);
}

function values(words: readonly Word[]): string[] {
  return words.map((w) => w.value);
}

/** One file a command line writes, as far as the line shows it (T16578). */
export interface ShellWrite {
  /** Absolute path. */
  readonly path: string;
  /** The text the line itself holds, or `null` when only running it would tell. */
  readonly text: string | null;
  /** Added to the end of the file instead of replacing it. */
  readonly append: boolean;
  /** The file copied or moved here. */
  readonly from?: string;
  /** The output of a program, not text the agent wrote into the line. */
  readonly generated: boolean;
  /** A secret file or variable may be in the text, so the file must never be read. */
  readonly secret?: true;
}

/** What a line knows while it is read: variables for paths and for texts, and where secrets went. */
interface ShellScope {
  /** Every variable; good enough to find a file. */
  readonly paths: ReadonlyMap<string, string | undefined>;
  /** Only {@link TEXT_VARIABLES} and what the line sets itself. */
  readonly texts: ReadonlyMap<string, string | undefined>;
  readonly isSecret: (path: string) => boolean;
  /** Files of this line that hold a secret by now. Shared by all its parts. */
  readonly tainted: Set<string>;
}

/** Variables of the environment whose value may stand in a stored text. */
const TEXT_VARIABLES = ['HOME', 'PWD', 'TMPDIR'];

/** A variable that is likely to hold a secret, as the shell expands it. */
const SECRET_VARIABLE = /\$\{?\w*(?:TOKEN|SECRET|PASS(?:WORD|WD|PHRASE)?|KEY|CREDENTIAL|AUTH)/i;

/** Commands that print the whole environment. */
const PRINTS_ENVIRONMENT = /^(?:env|printenv|export|set|declare)$/;

/** Commands that put what they read into variables. */
const FILLS_VARIABLES = /^(?:\.|source|for|read|export|declare|local|mapfile|readarray)$/;

/** What the shell replaces by names or a list in an unquoted word. */
const WILDCARD = /[*?]|\[.+\]|\{.*(?:,|\.\.).*\}|^~/;

const ESCAPES: Readonly<Record<string, string>> = { n: '\n', t: '\t', r: '\r', '\\': '\\' };

/** The text with `\n`, `\t`, `\r` and `\\` resolved, or `null` when it holds another escape. */
function unescaped(text: string): string | null {
  let known = true;
  const result = text.replace(/\\([\s\S]?)/g, (_all, letter: string) => {
    const found = ESCAPES[letter];
    if (found === undefined) known = false;
    return found ?? '';
  });
  return known ? result : null;
}

/** What `echo` prints. */
function echoed(args: readonly string[]): string | null {
  const flags = /^-[neE]+$/.exec(args[0] ?? '')?.[0] ?? '';
  const text = (flags ? args.slice(1) : args).join(' ') + (flags.includes('n') ? '' : '\n');
  return flags.includes('e') ? unescaped(text) : text;
}

/** What `printf` prints. Of the conversions only `%s` and `%%` are followed. */
function printed(args: readonly string[]): string | null {
  const [format, ...values] = args[0] === '--' ? args.slice(1) : args;
  if (format === undefined || format === '-v' || /%(?![s%])/.test(format.replaceAll('%%', '')))
    return null;
  const pieces = format
    .split(/(%[s%])/)
    .map((piece) => (/^%[s%]$/.test(piece) ? piece : unescaped(piece)));
  if (pieces.includes(null)) return null;
  let text = '';
  do {
    // The format is used again while values are left.
    for (const piece of pieces)
      text += piece === '%s' ? (values.shift() ?? '') : piece === '%%' ? '%' : piece;
  } while (values.length > 0 && pieces.includes('%s'));
  return text;
}

/** Every word of a line, also inside its command substitutions. */
function allWords(lexed: Lexed): Word[] {
  const own = lexed.tokens.filter((token): token is Word => token.kind === 'word');
  return [...own, ...lexed.substitutions.flatMap(allWords)];
}

const OUTPUT_OPS = new Set(['>', '>>', '>|', '&>', '&>>']);

/** A file opened for writing in Python or Node source; the path is group 1, 2 or 3. */
const SCRIPT_WRITE =
  /\bopen\(\s*[rfb]?["']([^"'\n]+)["']\s*,\s*(?:mode\s*=\s*)?["'][wax]|\bPath\(\s*["']([^"'\n]+)["']\s*\)\.write_text|\bwriteFile(?:Sync)?\(\s*["']([^"'\n]+)["']/g;

/** A string in Python or Node source, which may be the name of a file. */
const QUOTED = /["']([^"'\n]+)["']/g;

const SCRIPT_RUNNER = /^(?:python[\d.]*|node|bun|deno|ruby)$/;

const SHELL = /^(?:ba|da|k|z)?sh$/;

/**
 * The files a command line writes: redirections, `tee`, `cp`, `mv`, and paths a
 * Python or Node one-liner opens for writing, also inside `sh -c '...'`.
 * Variables set earlier in the line and in `env` are followed; a path that needs
 * anything else is left out.
 *
 * Reads the line only: nothing is run and no file is opened. What it cannot see
 * (scripts on disk, a `sh -c` text built at run time) is left to the check at stop.
 *
 * @param command - the command line.
 * @param cwd - the directory it starts in.
 * @param env - environment the line runs in. In a text only `HOME`, `PWD` and `TMPDIR` are filled in.
 * @param isSecret - whether a file must not be read; what it ends up in is marked `secret`.
 * @returns the writes in order; empty when the line is not valid shell.
 */
export function shellWrites(
  command: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  isSecret: (path: string) => boolean = () => false,
): ShellWrite[] {
  const lexed = lexShell(command, 0, 'top');
  if (lexed.error !== null) return [];
  return writesOf(lexed, cwd, {
    paths: new Map(Object.entries(env)),
    texts: new Map(TEXT_VARIABLES.map((name) => [name, env[name]])),
    isSecret,
    tainted: new Set(),
  });
}

function writesOf(lexed: Lexed, startDir: string, outer: ShellScope): ShellWrite[] {
  const paths = new Map(outer.paths).set('PWD', startDir);
  const texts = new Map(outer.texts).set('PWD', startDir);
  const scope: ShellScope = { ...outer, paths, texts };
  const out: ShellWrite[] = lexed.substitutions.flatMap((sub) => writesOf(sub, startDir, scope));
  let cwd = startDir;
  let nextHeredoc = 0;
  /** `. .env` puts the secrets into variables of any name. */
  let sourced = false;

  /** The word with known variables filled in, or `null` when something is unknown. */
  const fill = (word: Word, vars = paths): string | null => {
    let known = !/\$\(|`/.test(word.value);
    const value = word.expands
      ? word.value.replace(/\$(?:\{([^}]*)\}|([A-Za-z_]\w*|.))/g, (_all, braced, plain) => {
          const found = vars.get(braced ?? plain);
          if (found === undefined) known = false;
          return found ?? '';
        })
      : word.value;
    return known ? value : null;
  };
  /** A word as part of a text. The shell replaces a wildcard by names nobody can know here. */
  const spoken = (word: Word): string | null =>
    word.globby && WILDCARD.test(word.value) ? null : fill(word, texts);
  const target = (word: Word | undefined): string | null => {
    const value = word === undefined ? null : fill(word);
    if (!value || value.startsWith('/dev/')) return null;
    const home = paths.get('HOME');
    return resolve(cwd, home && /^~(?=\/|$)/.test(value) ? home + value.slice(1) : value);
  };

  /** The text of `sh -c`, or `null` when only running the line would tell. */
  const innerLine = (args: readonly Word[]): Lexed | null => {
    const flag = args.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(word.value));
    const script = flag < 0 ? undefined : args[flag + 1];
    const line = script?.expands ? fill(script, texts) : script?.value;
    const inner = line ? lexShell(line, 0, 'top') : null;
    return inner?.error === null ? inner : null;
  };
  const holdsSecret = (path: string): boolean => scope.tainted.has(path) || scope.isSecret(path);
  /** Whether one of these words is, or may read, a file with a secret. */
  const readsSecret = (words: readonly Word[]): boolean =>
    words.some((word) =>
      [word.value, word.value.slice(word.value.indexOf('=') + 1)].some((value) => {
        return holdsSecret(target({ ...word, value }) ?? value);
      }),
    );

  for (const element of splitElements(lexed.tokens)) {
    // Once a secret is in the pipe, everything it is written to holds it.
    let secret = false;
    // The text on its way through the pipe: what `cat <<E` or `echo` puts in.
    let piped: string | null = null;
    let stage: Token[] = [];
    const endStage = (): void => {
      const words: Word[] = [];
      const targets: { word: Word; append: boolean }[] = [];
      const inputs: Word[] = [];
      let body: Heredoc | undefined;
      let hereWord: Word | undefined;
      for (let k = 0; k < stage.length; k++) {
        const token = stage[k] as Token;
        if (token.kind === 'word') {
          words.push(token);
          continue;
        }
        if (!REDIRECTIONS.has(token.op)) continue;
        const word = stage[++k];
        if (token.op === '<<' || token.op === '<<-') body = lexed.heredocs[nextHeredoc++];
        if (token.op === '<<<' && word?.kind === 'word') {
          const said = spoken(word);
          hereWord = word;
          body = { text: said === null ? word.value : `${said}\n`, literal: said !== null };
        }
        if (token.op === '<' && word?.kind === 'word') inputs.push(word);
        if (!OUTPUT_OPS.has(token.op) || word?.kind !== 'word') continue;
        const fd = /^\d+/.exec(lexed.src.slice(token.start, token.end))?.[0];
        if (fd === undefined || fd === '1') targets.push({ word, append: token.op.endsWith('>>') });
      }
      stage = [];

      let first = 0;
      for (; words[first]?.assignment; first++) {
        const word = words[first] as Word;
        const eq = word.value.indexOf('=');
        const name = word.value.slice(0, eq);
        paths.set(name, fill(word)?.slice(eq + 1));
        texts.set(name, fill(word, texts)?.slice(eq + 1));
      }
      const name = words[first]?.value.split('/').pop() ?? '';
      const args = words.slice(first + 1);
      const said = hereWord ? [...words, hereWord] : words;
      const plain = args.filter((word) => !word.value.startsWith('-'));
      const input: string | null = body ? (body.literal ? body.text : null) : piped;
      let output: string | null = null;
      if (name === 'cat' && args.length === 0) output = input;
      else if (name === 'echo' || name === 'printf') {
        const texted = args.map(spoken);
        const known = texted.filter((word) => word !== null);
        if (known.length === texted.length)
          output = name === 'echo' ? echoed(known) : printed(known);
      }
      const written = body !== undefined || name === 'echo' || name === 'printf';

      // `echo` prints its words; every other command may read the files they name.
      const speaks = name === 'echo' || name === 'printf';
      const inner = SHELL.test(name) ? innerLine(args) : null;
      const opened = SCRIPT_RUNNER.test(name)
        ? [...(body?.text ?? args.map((word) => word.value).join('\n')).matchAll(QUOTED)].map(
            (hit) => hit[1] ?? '',
          )
        : [];
      secret ||=
        readsSecret([...inputs, ...(speaks ? [] : args)]) ||
        opened.some((path) => holdsSecret(resolve(cwd, path))) ||
        (inner !== null && readsSecret(allWords(inner))) ||
        said.some((word) => word.expands && SECRET_VARIABLE.test(word.value)) ||
        (body !== undefined && !body.literal && SECRET_VARIABLE.test(body.text)) ||
        (PRINTS_ENVIRONMENT.test(name) && args.length === 0) ||
        (said.some((word) => /\$\(|`/.test(word.value)) &&
          readsSecret(lexed.substitutions.flatMap(allWords)));
      if (secret && (name === '' || FILLS_VARIABLES.test(name))) sourced = true;

      const add = (path: string | null, more: Omit<ShellWrite, 'path'>): void => {
        if (path === null) return;
        // A text the line shows whole holds no secret from elsewhere.
        const hot = more.text === null && (secret || (sourced && more.from === undefined));
        if (hot) scope.tainted.add(path);
        out.push({ path, ...more, ...(hot && { secret: true }) });
      };
      for (const { word, append } of targets)
        add(target(word), {
          text: output,
          append,
          generated: output === null && !written,
        });
      if (name === 'cd' && plain.length === 1) {
        cwd = target(plain[0]) ?? cwd;
        paths.set('PWD', cwd);
        texts.set('PWD', cwd);
      }
      if (name === 'tee') {
        output = input;
        const append = args.some((word) => word.value === '-a' || word.value === '--append');
        for (const word of plain)
          add(target(word), { text: input, append, generated: input === null && !body });
      }
      if ((name === 'cp' || name === 'mv') && plain.length > 1) {
        const last = target(plain[plain.length - 1]);
        const sources = plain.slice(0, -1).map(target);
        for (const from of sources) {
          if (last === null) continue;
          // Whether it is a folder is a guess below, so what may be the file is marked as well.
          if (secret) add(last, { text: null, append: false, generated: false });
          if (from === null) continue;
          // Without asking the disk, a name with no ending is taken for a folder.
          const file = from.slice(from.lastIndexOf(sep) + 1);
          const folder = sources.length > 1 || !/\.[^/\\]+$/.test(last);
          add(folder ? join(last, file) : last, {
            text: null,
            append: false,
            from,
            generated: false,
          });
        }
      }
      if (inner) out.push(...writesOf(inner, cwd, scope));
      if (SCRIPT_RUNNER.test(name)) {
        const script = body?.text ?? args.map((word) => word.value).join('\n');
        for (const hit of script.matchAll(SCRIPT_WRITE)) {
          const path = hit[1] ?? hit[2] ?? hit[3];
          if (path !== undefined)
            add(resolve(cwd, path), { text: null, append: false, generated: false });
        }
      }
      piped = output;
    };
    for (const token of element.tokens) {
      if (token.kind === 'op' && (token.op === '|' || token.op === '|&')) endStage();
      else stage.push(token);
    }
    endStage();
  }
  return out;
}

/**
 * The `cleo run` flag that keeps the child's stdio and exit code (#1777). The
 * hook's rewrite depends on it: without it `cleo run` prints its own envelope
 * on stdout, which a pipe or redirection would capture.
 */
export const CLEO_RUN_PASSTHROUGH_FLAG = '--passthrough';

/** Options for {@link planHeavyCommand}. */
export interface HeavyCommandPlanOptions {
  /** The directory the command line starts in (class inference). */
  readonly cwd: string;
  /**
   * `cleo run --wait --timeout` in seconds: how long a governed command may
   * queue before it gives up with `E_RESOURCE_DEFERRED`. Omitted: `--wait`
   * with `cleo run`'s own default.
   */
  readonly waitTimeoutSec?: number;
}

/** The `cleo run` prefix for one governed command. */
function governedPrefix(runClass: string, waitTimeoutSec: number | undefined): string {
  const timeout = waitTimeoutSec === undefined ? '' : ` --timeout ${waitTimeoutSec}`;
  return `cleo run --wait ${CLEO_RUN_PASSTHROUGH_FLAG}${timeout} --class ${runClass} --`;
}

interface Analysis {
  readonly segments: HeavyCommandSegment[];
  readonly edits: { readonly at: number; readonly text: string }[];
  readonly blockers: string[];
}

/** The literal source of a run of words (first word start to last word end). */
function spanOf(src: string, words: readonly Word[]): string {
  const first = words[0];
  const last = words[words.length - 1];
  return first && last ? src.slice(first.start, last.end) : '';
}

/** Where an element starts and ends in its source. */
function elementSpan(element: Element): { readonly start: number; readonly end: number } {
  const first = element.tokens[0] as Token;
  const last = element.tokens[element.tokens.length - 1] as Token;
  return { start: first.start, end: last.end };
}

function analyse(lexed: Lexed, opts: HeavyCommandPlanOptions, depth: number): Analysis {
  const { src } = lexed;
  const result: Analysis = { segments: [], edits: [], blockers: [] };
  for (const sub of lexed.substitutions) {
    const inner = analyse(sub, opts, depth + 1);
    result.segments.push(...inner.segments);
    result.blockers.push(...inner.blockers);
  }
  let cwd = opts.cwd;
  for (const element of splitElements(lexed.tokens)) {
    const stages = splitStages(element.tokens);
    const span = elementSpan(element);
    const text = src.slice(span.start, span.end);

    // Track `cd <literal>` so class inference sees the directory it runs in.
    const simple = stages.length === 1 ? commandWords(stages[0] as Stage) : [];
    if (simple[0]?.value === 'cd' && simple.length <= 2 && !simple.some((w) => w.expands)) {
      const target = simple[1]?.value ?? '~';
      if (target !== '-') {
        cwd = target.startsWith('~')
          ? join(homedir(), target.slice(1))
          : isAbsolute(target)
            ? target
            : resolve(cwd, target);
      }
      continue;
    }

    // Reserved words are skipped only to find a heavy command to report.
    const runWords = (s: Stage): readonly Word[] => {
      const words = commandWords(s);
      let k = 0;
      while (k < words.length && (words[k] as Word).bare && RESERVED.has((words[k] as Word).value))
        k++;
      return afterTime(words.slice(k));
    };
    if (stages.some((s) => isGoverned(values(runWords(s))))) continue;
    const heavy = stages.filter((s) => looksHeavy(values(runWords(s))));
    if (heavy.length === 0) continue;

    for (const stage of heavy) {
      const words = runWords(stage);
      const resolved = resolveRunClass(undefined, values(words), cwd);
      const runClass = CLASS_ALIAS[resolved] ?? 'build';
      const prefix = governedPrefix(runClass, opts.waitTimeoutSec);
      const blocker =
        depth > 0
          ? 'it runs inside a command substitution'
          : element.background
            ? 'it runs as a background job (&)'
            : element.nested
              ? 'it runs inside a subshell or a compound command'
              : stage.heredoc
                ? 'it reads a heredoc'
                : heavy.length > 1
                  ? 'two heavy commands share one pipeline and would start at once'
                  : null;
      if (blocker !== null) {
        // Hint only: the heavy command itself in its governed form.
        result.segments.push({
          text,
          runClass,
          governed: `${prefix} ${spanOf(src, words)}`,
          argv: values(words),
        });
        result.blockers.push(blocker);
        continue;
      }
      // In place: the prefix goes right before the command word, after any
      // assignments, redirections or `time` keyword in front of it.
      const at = (words[0] as Word).start;
      const governed = `${src.slice(span.start, at)}${prefix} ${src.slice(at, span.end)}`;
      result.segments.push({ text, runClass, governed, argv: values(words) });
      result.edits.push({ at, text: `${prefix} ` });
    }
  }
  return result;
}

/**
 * Decide what the hook does with one shell command line.
 *
 * @param command - the command line as the agent wrote it.
 * @param opts - where it starts, and how long a governed command may queue.
 * @returns `none`, a `rewrite` with every heavy command governed in place, or
 *   a `warn` when a heavy command sits where a rewrite could change behaviour.
 *
 * @example
 * ```ts
 * planHeavyCommand('cd pkg && pnpm vitest run a.test.ts', { cwd: '/repo' });
 * // { action: 'rewrite',
 * //   command: 'cd pkg && cleo run --wait --passthrough --class test -- pnpm vitest run a.test.ts', … }
 * planHeavyCommand('npx tsc --noEmit 2>&1 | head -50', { cwd: '/repo', waitTimeoutSec: 300 });
 * // command: 'cleo run --wait --passthrough --timeout 300 --class build -- npx tsc --noEmit 2>&1 | head -50'
 * planHeavyCommand('for f in a b; do pnpm test $f; done', { cwd: '/repo' }).action; // 'warn'
 * ```
 */
export function planHeavyCommand(command: string, opts: HeavyCommandPlanOptions): HeavyCommandPlan {
  const lexed = lexShell(command, 0, 'top');
  if (lexed.error !== null) return { action: 'none' };
  const { segments, edits, blockers } = analyse(lexed, opts, 0);
  if (segments.length === 0) return { action: 'none' };
  if (blockers.length > 0) {
    return { action: 'warn', reason: [...new Set(blockers)].join('; '), segments };
  }
  // One pass over the sorted edits (linear; re-slicing per edit was quadratic).
  const parts: string[] = [];
  let at = 0;
  for (const edit of [...edits].sort((a, b) => a.at - b.at)) {
    parts.push(command.slice(at, edit.at), edit.text);
    at = edit.at;
  }
  parts.push(command.slice(at));
  return { action: 'rewrite', command: parts.join(''), segments };
}

// ---------------------------------------------------------------------------
// Claude Code pre-approval (T13124)
// ---------------------------------------------------------------------------

/** Claude Code prompts for any Bash command longer than this, whatever the rules. */
const CLAUDE_PARSE_LIMIT = 10_000;

/**
 * Commands from Claude Code's built-in read-only set accepted without an allow
 * rule, in the narrow form {@link claudePreApproval} checks. A subset: `find`,
 * `diff`, `stat`, `du`, `which` and read-only `git` are left to the rules.
 */
const CLAUDE_READ_ONLY = new Set(['cat', 'echo', 'pwd', 'head', 'tail', 'grep', 'wc', 'ls']);

/** The flags a rule-free read-only command may take: an exact allowlist, never a prefix. */
interface ReadOnlyFlags {
  /** Short flags that take no value (combinable in one cluster). */
  readonly short: string;
  /** Short flags that take a numeric value, glued (`-n5`) or as the next word. */
  readonly numericShort: string;
  /** Exact long flags that take no value. */
  readonly long: readonly string[];
  /** Exact long flags that take a numeric value (`--lines=5` or `--lines 5`). */
  readonly numericLong: readonly string[];
  /** `-20`: a bare count (head and tail). */
  readonly bareCount: boolean;
  /** How many non-flag arguments it takes (grep: its one pattern). */
  readonly positionals: number;
}

/**
 * Exact flag allowlists for the rule-free read-only commands (fail-closed,
 * T13124 review MED-2b). getopt_long accepts any unique prefix (`grep --rec`
 * is `--recursive`, `--der` `--dereference-recursive`, GNU `wc --files` is
 * `--files0-from`), so a denylist of long flags cannot hold: only these exact
 * spellings pass. Nothing here reads a file, recurses, follows a symlink or
 * takes a non-numeric value; `ls` has no `-R`, `-L` or `-H`.
 */
const READ_ONLY_FLAGS: Readonly<Record<string, ReadOnlyFlags>> = {
  cat: {
    short: 'benstuv',
    numericShort: '',
    long: ['--number', '--number-nonblank', '--squeeze-blank', '--show-ends', '--show-tabs'],
    numericLong: [],
    bareCount: false,
    positionals: 0,
  },
  head: {
    short: 'qv',
    numericShort: 'nc',
    long: ['--quiet', '--silent', '--verbose'],
    numericLong: ['--lines', '--bytes'],
    bareCount: true,
    positionals: 0,
  },
  tail: {
    short: 'qv',
    numericShort: 'nc',
    long: ['--quiet', '--silent', '--verbose'],
    numericLong: ['--lines', '--bytes'],
    bareCount: true,
    positionals: 0,
  },
  wc: {
    short: 'clmw',
    numericShort: '',
    long: ['--bytes', '--chars', '--lines', '--words'],
    numericLong: [],
    bareCount: false,
    positionals: 0,
  },
  ls: {
    short: 'aAdFhilnpstu1',
    numericShort: '',
    long: ['--all', '--almost-all', '--human-readable'],
    numericLong: [],
    bareCount: false,
    positionals: 0,
  },
  grep: {
    short: 'EFGHIVabchinoqsvwxz',
    numericShort: 'ABCm',
    long: [
      '--ignore-case',
      '--invert-match',
      '--count',
      '--line-number',
      '--word-regexp',
      '--line-regexp',
      '--only-matching',
      '--quiet',
      '--silent',
      '--extended-regexp',
      '--fixed-strings',
      '--no-filename',
      '--with-filename',
    ],
    numericLong: ['--max-count', '--after-context', '--before-context', '--context'],
    bareCount: false,
    positionals: 1,
  },
};

/**
 * Why the arguments of a rule-free read-only command could make it read a
 * file, or `null` when they cannot (T13124 review MED-2: a project symlink
 * `notes.txt -> /etc/hosts` made `cat notes.txt` a read outside the project).
 * Fail-closed: these commands only filter stdin. Every flag must be in
 * {@link READ_ONLY_FLAGS} exactly, a numeric value may follow only a flag that
 * takes one, and only grep takes a positional (its one pattern). `echo`
 * prints its arguments; `pwd` takes none. Anything unrecognised refuses.
 */
function readOnlyArgsRefusal(cmd: string, args: readonly string[]): string | null {
  if (cmd === 'echo') return null;
  if (cmd === 'pwd') return args.length === 0 ? null : '`pwd` takes no arguments here';
  const spec = READ_ONLY_FLAGS[cmd];
  if (spec === undefined) return `\`${cmd}\` is not a known stdin filter`;
  const refuse = (arg: string) =>
    `\`${cmd}\` takes \`${arg}\`, which is not in its stdin-filter allowlist`;
  let positionals = 0;
  for (let k = 0; k < args.length; k++) {
    const arg = args[k] as string;
    const numericNext = (): boolean => {
      const value = args[k + 1];
      if (value === undefined || !/^\+?\d+$/.test(value)) return false;
      k++;
      return true;
    };
    // With POSIXLY_CORRECT, option parsing stops at the first operand, so a
    // flag after grep's pattern would be a file name (review LOW).
    if (positionals > 0 && arg.startsWith('-')) {
      return `\`${cmd}\` takes a flag after its pattern (a file name under POSIXLY_CORRECT)`;
    }
    if (arg.startsWith('--')) {
      if (spec.long.includes(arg)) continue;
      const eq = arg.indexOf('=');
      if (
        eq === -1
          ? spec.numericLong.includes(arg) && numericNext()
          : spec.numericLong.includes(arg.slice(0, eq)) && /^\d+$/.test(arg.slice(eq + 1))
      ) {
        continue;
      }
      return refuse(arg);
    }
    if (arg.startsWith('-') && arg.length > 1) {
      if (spec.bareCount && /^-\d+$/.test(arg)) continue;
      let ok = true;
      for (let c = 1; c < arg.length; c++) {
        const ch = arg[c] as string;
        if (spec.short.includes(ch)) continue;
        if (spec.numericShort.includes(ch)) {
          const glued = arg.slice(c + 1);
          ok = glued === '' ? numericNext() : /^\d+$/.test(glued);
          break;
        }
        ok = false;
        break;
      }
      if (!ok) return refuse(arg);
      continue;
    }
    if (positionals < spec.positionals) {
      positionals++;
      continue;
    }
    return `\`${cmd}\` names a file (only stdin filters are accepted without a rule)`;
  }
  return null;
}

/** Operators that end a line Claude Code then treats as unparseable. */
const DANGLING = new Set(['&&', '||', '|', '|&']);

/**
 * The only word shapes a pre-approved line may hold (fail-closed allowlist,
 * T13124 review): runs of `[A-Za-z0-9_./:@%+=,-]`, `'single-quoted'`
 * literals, and `"double-quoted"` literals with no `$`, backtick, backslash or
 * `!`. Quoted text is printable ASCII only (no control characters, no
 * newline, no non-ASCII). Everything else is refused: `$` in any form
 * (variables, `$'…'`, `$"…"`, substitutions), backticks, backslash escapes,
 * globs (`*?[`), braces, `~`, `!`, `#`, `^`, operators, whitespace and any
 * byte outside printable ASCII. A word may not start with `=` (zsh EQUALS
 * expansion). Each alternative consumes a single plain character or one whole
 * quoted literal, so matching is linear (no nested quantifier; T13124 review
 * HIGH-1: `[…]+` inside `(…)+` backtracked exponentially).
 */
const STRICT_WORD =
  /^(?!=)(?:[A-Za-z0-9_./:@%+=,-]|'[\x20-\x26\x28-\x7e]*'|"[\x20\x23\x25-\x5b\x5d-\x5f\x61-\x7e]*")+$/;

/**
 * zsh EQUALS expansion: a word-initial `=cmd` becomes the command's absolute
 * path, and with MAGIC_EQUAL_SUBST so does `=cmd` after `=` or `:` in an
 * `x=…` word. {@link STRICT_WORD} refuses the first; this the others.
 */
const ZSH_EQUALS = /[=:]=/;

/**
 * Operators a pre-approved line may hold: list and pipe separators, and the
 * redirections {@link claudeSubcommands} narrows to `/dev/null` and file
 * descriptors. Anything else (`&`, `|&`, subshell parentheses, heredocs,
 * newlines, case terminators) is refused.
 */
const STRICT_OPS: ReadonlySet<string> = new Set([
  '&&',
  '||',
  ';',
  '|',
  '>',
  '>>',
  '&>',
  '&>>',
  '>&',
  '<&',
]);

/**
 * Why a lexed line falls outside the strict pre-approval grammar, or `null`
 * when every token is in it: each word matches {@link STRICT_WORD}, each
 * operator is in {@link STRICT_OPS}, and nothing but spaces sits between
 * tokens (no tab, comment or line continuation). Fail-closed: a construct
 * this grammar does not name is refused, whatever the lexer made of it.
 */
function outsideStrictGrammar(lexed: Lexed): string | null {
  let at = 0;
  for (const t of lexed.tokens) {
    if (!/^ *$/.test(lexed.src.slice(at, t.start))) {
      return 'it holds text outside any word (a comment or line continuation)';
    }
    at = t.end;
    if (t.kind === 'op') {
      if (!STRICT_OPS.has(t.op)) return `it uses \`${t.op === '\n' ? 'newline' : t.op}\``;
      continue;
    }
    const raw = lexed.src.slice(t.start, t.end);
    // zsh EQUALS also fires on the quote-removed word (`""=ls` is `/bin/ls`;
    // review LOW-1), so check the value as well as the raw text.
    if (
      !STRICT_WORD.test(raw) ||
      ZSH_EQUALS.test(raw) ||
      t.value.startsWith('=') ||
      ZSH_EQUALS.test(t.value)
    ) {
      return 'a word is not a plain or simply quoted literal (an expansion, escape, glob, brace or tilde)';
    }
  }
  return /^ *$/.test(lexed.src.slice(at)) ? null : 'it holds text after the last word';
}

/**
 * Whether a Claude Code Bash rule pattern (the text inside `Bash(…)`) matches
 * one subcommand's text, as the permissions reference specifies: `*` stands for
 * any text including spaces, a trailing `:*` equals a trailing ` *`, a trailing
 * ` *` that is the rule's only wildcard also matches the bare command, and a
 * rule without `*` matches one exact command. The bare `Bash` rule is `*`.
 *
 * @param pattern - the rule pattern, e.g. `pnpm test *` or `npm run test:*`.
 * @param text - one subcommand as written.
 *
 * @example
 * ```ts
 * claudeBashRuleMatches('pnpm test *', 'pnpm test'); // true
 * claudeBashRuleMatches('pnpm test:*', 'pnpm test --run'); // true
 * claudeBashRuleMatches('ls *', 'lsof'); // false
 * ```
 */
export function claudeBashRuleMatches(pattern: string, text: string): boolean {
  const normalized = pattern.endsWith(':*') ? `${pattern.slice(0, -2)} *` : pattern;
  if (wildcardMatch(normalized, text)) return true;
  return (
    normalized.endsWith(' *') &&
    normalized.indexOf('*') === normalized.length - 1 &&
    text === normalized.slice(0, -2)
  );
}

/**
 * Whether `text` matches `pattern`, where `*` stands for any run of
 * characters and everything else is literal. Iterative with one backtrack
 * point, so it runs in O(pattern × text) at worst; a `RegExp` built from the
 * pattern backtracks polynomially in the number of `*`s (T13124 review).
 */
function wildcardMatch(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] !== '*' && pattern[p] === text[t]) {
      p++;
      t++;
    } else if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      mark = t;
    } else if (star !== -1) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

/** Options for {@link claudePreApproval}. */
export interface ClaudePreApprovalOptions {
  /** The directory the command line starts in. */
  readonly cwd: string;
  /**
   * Claude Code's primary working directory (`CLAUDE_PROJECT_DIR`). A `cd`
   * and the read-only commands are accepted only inside it.
   */
  readonly workingDir: string;
}

/** Whether Claude Code would run a command line without a prompt. */
export type ClaudePreApproval =
  | { readonly approved: true }
  | { readonly approved: false; readonly reason: string };

function inside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function canonicalPath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** One pipeline stage as Claude Code sees it: words, and its text with and without redirections. */
interface ClaudeSubcommand {
  readonly words: readonly Word[];
  /** The stage exactly as written, redirections included. */
  readonly text: string;
  /** The words alone, joined by single spaces. */
  readonly wordsText: string;
}

/**
 * Split one list element into pipeline stages, or a reason Claude Code might
 * prompt for it regardless of rules: a redirection to anything but
 * `/dev/null` or a file descriptor, or a `$` or backtick expansion.
 */
function claudeSubcommands(src: string, tokens: readonly Token[]): ClaudeSubcommand[] | string {
  const out: ClaudeSubcommand[] = [];
  let stage: Token[] = [];
  const flush = (): string | null => {
    if (stage.length === 0) return 'it has an empty pipeline stage';
    const words: Word[] = [];
    for (let k = 0; k < stage.length; k++) {
      const t = stage[k] as Token;
      if (t.kind === 'word') {
        if (t.expands) return 'it expands a variable or command';
        words.push(t);
        continue;
      }
      const target = stage[k + 1];
      if (target?.kind !== 'word' || target.expands) return `it redirects (${t.op})`;
      // The raw operator includes its fd prefix (`2>&`). Only stdout and stderr
      // may be redirected: to /dev/null, or duplicated onto each other (review LOW).
      const rawOp = src.slice(t.start, t.end);
      const toNull = /^(?:[12]?>>?|&>>?)$/.test(rawOp) && target.value === '/dev/null';
      const toFd = /^[12]?>&$/.test(rawOp) && /^[12]$/.test(target.value);
      if (!toNull && !toFd) return `it redirects (${t.op} ${target.value})`;
      k++;
    }
    const first = stage[0] as Token;
    const last = stage[stage.length - 1] as Token;
    out.push({
      words,
      text: src.slice(first.start, last.end),
      wordsText: words.map((w) => src.slice(w.start, w.end)).join(' '),
    });
    stage = [];
    return null;
  };
  for (const t of tokens) {
    if (t.kind === 'op' && (t.op === '|' || t.op === '|&')) {
      const err = flush();
      if (err !== null) return err;
    } else {
      stage.push(t);
    }
  }
  const err = flush();
  return err ?? out;
}

/**
 * Whether Claude Code would run `command` WITHOUT a prompt because the user's
 * Bash allow rules approve it: every subcommand (split at `&&`, `||`, `;`,
 * `|`, `|&` and newlines, as Claude Code splits) matches an allow rule, or is
 * a narrow read-only form Claude Code runs unprompted (`cd` into the working
 * directory, `tail -50`, `grep -v x`, …).
 *
 * The heavy-command hook uses this to rewrite a command in Claude Code's
 * default, acceptEdits, dontAsk and auto modes with `permissionDecision:
 * "allow"`: the user already approved the command, and the rewrite only makes
 * it queue for the machine-wide budget. So this check must never approve more
 * than Claude Code would. It is deliberately narrower: no wrapper stripping
 * (`timeout`, `nice`), no leading assignments, no expansions, no
 * substitutions, subshells, compound commands or background jobs, no
 * redirection except to `/dev/null` or a file descriptor, and both the stage
 * as written and its words alone must match the same rule. Anything else is
 * "not pre-approved" and the hook falls back to a warning. Deny and ask rules
 * are not checked here (the hook checks them, and Claude Code enforces them
 * on the rewritten command regardless).
 *
 * @param command - the command line as the agent wrote it.
 * @param allowPatterns - the patterns of the user's `Bash(…)` allow rules (`*` for a bare `Bash`).
 * @param opts - where the line starts, and Claude Code's working directory.
 * @returns approved, or the first reason it is not.
 *
 * @example
 * ```ts
 * claudePreApproval('pnpm test 2>&1 | tail -50', ['pnpm test *'], { cwd: '/repo', workingDir: '/repo' });
 * // { approved: true }
 * claudePreApproval('pnpm test && rm -rf dist', ['pnpm test *'], { cwd: '/repo', workingDir: '/repo' });
 * // { approved: false, reason: '`rm` is not approved by an allow rule' }
 * ```
 */
export function claudePreApproval(
  command: string,
  allowPatterns: readonly string[],
  opts: ClaudePreApprovalOptions,
): ClaudePreApproval {
  const no = (reason: string): ClaudePreApproval => ({ approved: false, reason });
  if (command.length > CLAUDE_PARSE_LIMIT) return no('it is longer than Claude Code parses');
  const lexed = lexShell(command, 0, 'top');
  if (lexed.error !== null) return no('it does not parse');
  if (lexed.substitutions.length > 0) return no('it has a command or process substitution');
  // Fail-closed (review HIGH-1): every token must be a plain or simply quoted
  // literal, so the values checked below are exactly what the shell passes.
  // `$'\x2fetc'` is `/etc` to the shell but `\x2fetc` to the lexer.
  const outside = outsideStrictGrammar(lexed);
  if (outside !== null) return no(outside);
  const last = lexed.tokens[lexed.tokens.length - 1];
  if (last?.kind === 'op' && DANGLING.has(last.op)) return no('it ends in an operator');
  const stages: ClaudeSubcommand[] = [];
  for (const element of splitElements(lexed.tokens)) {
    if (element.nested || element.background) {
      return no('it has a subshell, compound command or background job');
    }
    const split = claudeSubcommands(lexed.src, element.tokens);
    if (typeof split === 'string') return no(split);
    stages.push(...split);
  }
  if (stages.length === 0) return no('it is empty');
  const name = (s: ClaudeSubcommand): string => s.words[0]?.value ?? '';
  if (stages.filter((s) => name(s) === 'cd').length > 1) {
    return no('it changes directory more than once');
  }
  const withGit = stages.some((s) => name(s) === 'git');
  const workingDir = canonicalPath(opts.workingDir);
  let cwd = opts.cwd;
  for (const stage of stages) {
    const ruled = allowPatterns.some(
      (p) => claudeBashRuleMatches(p, stage.text) && claudeBashRuleMatches(p, stage.wordsText),
    );
    if (ruled) continue;
    const cmd = name(stage);
    const readOnly = cmd === 'cd' || CLAUDE_READ_ONLY.has(cmd);
    if (!readOnly || stage.words.some((w) => w.assignment)) {
      return no(`\`${cmd}\` is not approved by an allow rule`);
    }
    if (workingDir === null) return no('the working directory cannot be resolved');
    if (cmd === 'cd') {
      const target = stage.words[1]?.value;
      if (
        stage.words.length !== 2 ||
        target === undefined ||
        target === '-' ||
        target.startsWith('~') ||
        stage.words[1]?.globby === true
      ) {
        return no('its `cd` is not a plain path');
      }
      if (withGit) return no('it runs git after a `cd`');
      const next = resolve(cwd, target);
      const real = canonicalPath(next);
      if (!inside(opts.workingDir, next) || real === null || !inside(workingDir, real)) {
        return no('its `cd` leaves the working directory');
      }
      cwd = next;
      continue;
    }
    const here = canonicalPath(cwd);
    if (here === null || !inside(workingDir, here))
      return no('it runs outside the working directory');
    const refused = readOnlyArgsRefusal(
      cmd,
      stage.words.slice(1).map((w) => w.value),
    );
    if (refused !== null) return no(refused);
  }
  return { approved: true };
}

// ---------------------------------------------------------------------------
// Mode, availability, pressure
// ---------------------------------------------------------------------------

const MODES = new Set<string>(['rewrite', 'warn', 'off']);

/**
 * Whether `value` (trimmed, any case) names a hook mode. The hook reads the
 * config only when the environment variable does not.
 *
 * @param value - e.g. `process.env.CLEO_HEAVY_COMMAND_HOOK`.
 */
export function isHeavyCommandHookMode(value: string | undefined): boolean {
  return value !== undefined && MODES.has(value.trim().toLowerCase());
}

/**
 * The hook mode: the `CLEO_HEAVY_COMMAND_HOOK` environment variable, else the
 * `resources.heavyCommandHook` config value, else `rewrite`. Unknown values
 * are ignored.
 *
 * @param envValue - `process.env.CLEO_HEAVY_COMMAND_HOOK`.
 * @param configValue - the resolved `resources.heavyCommandHook`.
 * @returns the effective mode.
 */
export function resolveHeavyHookMode(
  envValue: string | undefined,
  configValue: string | undefined,
): HeavyCommandHookMode {
  for (const v of [envValue, configValue]) {
    const mode = v?.trim().toLowerCase();
    if (mode !== undefined && MODES.has(mode)) return mode as HeavyCommandHookMode;
  }
  return 'rewrite';
}

/**
 * `resources.heavyCommandHook` from the merged global + project config, or
 * `undefined` when it is unset, invalid or unreadable. `cleo init` and
 * `cleo upgrade` install (or, for `off`, remove) the hook from this value
 * alone; the environment variable only switches the hook at run time.
 *
 * @param projectRoot - the project whose `.cleo/config.json` to read.
 */
export async function configuredHeavyHookMode(
  projectRoot: string,
): Promise<HeavyCommandHookMode | undefined> {
  try {
    const { getConfigValue } = await import('../config/registry.js');
    const value = await getConfigValue<string>('resources.heavyCommandHook', { projectRoot });
    const mode = typeof value === 'string' ? value.trim().toLowerCase() : undefined;
    return mode !== undefined && MODES.has(mode) ? (mode as HeavyCommandHookMode) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The project whose config the hook reads: the nearest directory at or above
 * `cwd` holding a `.cleo/` directory, so an opt-out in the project config
 * still applies when the agent's shell sits in a subdirectory. Falls back to
 * `cwd` (the global config still applies there). Never walks into `$HOME`.
 *
 * @param cwd - the directory the command line starts in.
 */
export function heavyHookProjectRoot(cwd: string): string {
  const home = homedir();
  let dir = resolve(cwd);
  for (;;) {
    if (dir === home) break;
    if (existsSync(join(dir, '.cleo'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return cwd;
}

/**
 * Whether `name` resolves to an executable on `pathValue` (a `PATH` string).
 * A rewrite to `cleo run` only helps if the agent's shell can find `cleo`.
 *
 * @param name - the executable name, e.g. `cleo`.
 * @param pathValue - the `PATH` to search.
 */
export function executableOnPath(name: string, pathValue: string | undefined): boolean {
  for (const dir of (pathValue ?? '').split(delimiter)) {
    if (dir === '') continue;
    try {
      accessSync(join(dir, name), fsConstants.X_OK);
      return true;
    } catch {
      // Not here.
    }
  }
  return false;
}

/**
 * One context line when the machine is under pressure (`hold` = yellow,
 * `backoff` = red), or `null` when it is fine or the sample fails. Takes one
 * bounded sample through the platform backend (one `sysctl` exec on macOS,
 * `/proc` reads on Linux).
 *
 * @param timeoutMs - give up and return `null` after this long.
 */
export async function heavyPressureNotice(timeoutMs = 1500): Promise<string | null> {
  try {
    const { classifyPressure, defaultResourceBackend } = await import('./monitor.js');
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((done) => {
      timer = setTimeout(() => done(null), timeoutMs);
      timer.unref();
    });
    const sample = await Promise.race([defaultResourceBackend().sample(), timeout]);
    clearTimeout(timer);
    if (sample === null) return null;
    const { state, reason } = classifyPressure(sample);
    if (state === 'ok') return null;
    const level = state === 'backoff' ? 'red' : 'yellow';
    return (
      `[cleo] Machine pressure is ${level} (${reason}). Heavy commands queue for the shared budget: ` +
      'run single test files, and prefer CI as evidence (cleo verify <id> --gate testsPassed --evidence "ci:<pr>").'
    );
  } catch {
    return null;
  }
}
