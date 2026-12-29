/**
 * Home directories in free text (T16413): the copy of a text that leaves the
 * device names none, because the path carries the person's user name.
 *
 * Works on the raw text, JSON text included: a match never ends inside an
 * escape, so JSON stays JSON. Imports nothing, so Cleo Nexus can check with the
 * same rule what a device sends.
 *
 * @module store/sync/home-paths
 * @task T16413
 */

/** A letter, digit or accent, also as an address or JSON text writes it. */
const CHAR = String.raw`(?:[\p{L}\p{N}\p{M}_]|%[89A-Fa-f][0-9A-Fa-f]|\\+u(?!00[0-7])[0-9a-fA-F]{4})`;
/** The rest of a name after its first letter: it ends on no dot, plus or at sign. */
const REST = `(?:[.@+]*(?:${CHAR}|-))*`;
/** A user's directory name up to a space. `/Users/Shared` is nobody's. */
const NAME = String.raw`(?!Shared(?![\p{L}\p{N}\p{M}_.-]))${CHAR}${REST}`;
/** A space inside a path: as it is, escaped for a shell, or in an address. */
const SPACE = String.raw`(?:\\* |%20)`;
/**
 * More words of the name, with a separator after them. After a plain space only a
 * capital tells them from a sentence: text that stays readable goes first.
 */
const MORE = String.raw`(?:(?: \p{Lu}|(?:\\+ |%20)${CHAR})${REST}){1,3}`;
/** The same at the end of a text or quotation that is one path: capitals tell them. */
const MORE_AT_END = String.raw`(?:${SPACE}\p{Lu}${REST}){1,3}(?=\\*["'\x60]|$)`;
/** A slash, escaped or not. */
const S = String.raw`\\*\/`;
/** Windows separators, doubled in JSON text. */
const W = String.raw`(?:\\+|\/)`;
/** The end of an escape in JSON text. */
const ESCAPE = String.raw`\\[bfnrtv]|\\u[0-9a-fA-F]{4}`;
/**
 * What may stand before an absolute path: the start, or anything that does not
 * make it part of a longer relative path. A letter does, except as the end of
 * an escape (`\n`), a terminal colour or a flag (`-I/Users/…`). A dash does, except
 * as the mark of a removed line.
 */
const START = [
  String.raw`(?<![\p{L}\p{N}\p{M}_.~$%*)}\]\\-])`,
  `(?<=${ESCAPE})`,
  String.raw`(?<=\[[0-9;]*m)`,
  String.raw`(?<=(?:(?<![\p{L}\p{N}\p{M}_.\/-])|${ESCAPE})--?[A-Za-z]+)`,
  String.raw`(?<=(?:(?<![\p{L}\p{N}\p{M}_.-])|${ESCAPE})-{1,3})`,
  String.raw`(?<=\/@fs)`,
].join('|');
/** Where macOS, WSL and Git Bash show the same directory again. */
const MOUNT = `(?:${S}System${S}Volumes${S}Data|(?:${S}(?:mnt|cygdrive))?${S}[a-z](?=${S}Users)|${S}var(?=${S}home))?`;
const UNIX = `${MOUNT}${S}(?:Users|home)${S}${NAME}`;
const WINDOWS = `[A-Za-z]:${W}Users${W}${NAME}`;

const HOME = new RegExp(
  [
    // A web address keeps its path, unless it is a file served from this machine.
    String.raw`(?<web>\bhttps?:\/\/(?!localhost|127\.|\[::1\])[^\s"'<>\\)]*)`,
    String.raw`(?<=^|["'\x60])(?:${UNIX}|${WINDOWS})${MORE_AT_END}`,
    `(?:${START})${UNIX}(?:${MORE}(?=${S}))?`,
    `(?:${START})${S}root(?=${S})`,
    String.raw`(?:(?<![\p{L}\p{N}\p{M}])|${START})${WINDOWS}(?:${MORE}(?=\\{2}|\\(?![bfnrtu"])|\/))?`,
    // A path as a folder name: ~/.claude/projects/-Users-me-shop.
    String.raw`(?:(?<![\p{L}\p{N}\p{M}_-])-Users|(?<=${ESCAPE})-Users|(?<=[\/\\])-home)-(?!Shared-)[\p{L}\p{N}\p{M}_.]+(?=-)`,
  ].join('|'),
  'gu',
);
/** Text with none of these words names no home directory. */
export const HOME_PATH_WORDS = ['Users', 'home', 'root'] as const;
/** Cheap test before {@link HOME}. */
const MAYBE = new RegExp(HOME_PATH_WORDS.join('|'));

/**
 * `text` with every home directory as `~`. Text without one comes back as it is,
 * and doing it again changes nothing.
 *
 * @param text - Any text, or JSON as text.
 * @returns The text that may leave the device.
 */
export function withoutHomePaths(text: string): string {
  if (!MAYBE.test(text)) return text;
  return text.replace(HOME, (match: string, web: string | undefined) => {
    if (web !== undefined) return match;
    return match.startsWith('-') ? '-~' : '~';
  });
}
