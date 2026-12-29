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

/** A user's directory name. `/Users/Shared` is nobody's. */
const NAME = String.raw`(?!Shared(?![\p{L}\p{N}_.-]))[\p{L}\p{N}_](?:[\p{L}\p{N}_.@+-]*[\p{L}\p{N}_-])?`;
/** A slash, escaped or not. */
const S = String.raw`\\*\/`;
/** Windows separators, doubled in JSON text. */
const W = String.raw`(?:\\+|\/)`;
/**
 * What may stand before an absolute path: the start, or anything that does not
 * make it part of a longer relative path. A letter does, except as the end of
 * an escape (`\n`), a terminal colour or a flag (`-I/Users/…`).
 */
const START = [
  String.raw`(?<![\p{L}\p{N}_.~$%*)}\]\\-])`,
  String.raw`(?<=\\[bfnrtv])`,
  String.raw`(?<=\\u[0-9a-fA-F]{4})`,
  String.raw`(?<=\[[0-9;]*m)`,
  String.raw`(?<=(?<![\p{L}\p{N}_.\/-])--?[A-Za-z]+)`,
  String.raw`(?<=\/@fs)`,
].join('|');
/** Where macOS, WSL and Git Bash show the same directory again. */
const MOUNT = `(?:${S}System${S}Volumes${S}Data|(?:${S}(?:mnt|cygdrive))?${S}[a-z](?=${S}Users)|${S}var(?=${S}home))?`;

const HOME = new RegExp(
  [
    // A web address keeps its path, unless it is a file served from this machine.
    String.raw`(?<web>\bhttps?:\/\/(?!localhost|127\.|\[::1\])[^\s"'<>\\)]*)`,
    `(?:${START})${MOUNT}${S}(?:Users|home)${S}${NAME}`,
    `(?:${START})${S}root(?=${S})`,
    String.raw`(?:(?<![\p{L}\p{N}])|${START})[A-Za-z]:${W}Users${W}${NAME}`,
    // A path as a folder name: ~/.claude/projects/-Users-me-shop.
    String.raw`(?:(?<![\p{L}\p{N}_-])-Users|(?<=[\/\\])-home)-(?!Shared-)[\p{L}\p{N}_.]+(?=-)`,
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
