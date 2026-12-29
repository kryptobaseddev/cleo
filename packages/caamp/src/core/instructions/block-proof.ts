/**
 * Whose text is inside a managed block? (T16507)
 *
 * CLEO may replace what CLEO delivered, never what someone else typed between
 * the markers. A block proves its own origin: since T16507 it carries a
 * `CAAMP:BODY` hash of the whole body, and an older embedded block carries one
 * `CAAMP:SOURCE` stamp per source, whose sha256 the embedded text must still
 * match. Text no hash covers is moved out of the block unchanged, or, when it
 * might be an edited copy of CLEO's own text, stops the write.
 *
 * Code placed in `packages/caamp/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @task T16507
 */

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  CAAMP_BODY_STAMP_PATTERN_SOURCE,
  CAAMP_MARKER_END,
  CAAMP_MARKER_START,
  CAAMP_SOURCE_STAMP_PATTERN_SOURCE,
} from '@cleocode/contracts/caamp-markers';
import { getCleoHome } from '@cleocode/paths';
import { generateInjectionContent } from './templates.js';

/**
 * Whether a line is a reference CLEO itself wrote: exactly the hub or the
 * installed template. Any other `@path`, however similar, is the owner's.
 */
function isOwnReference(line: string): boolean {
  if (!line.startsWith('@')) return false;
  const home = homedir();
  const path = line.startsWith('@~/') ? join(home, line.slice(3)) : line.slice(1);
  return [
    join(home, '.agents', 'AGENTS.md'),
    ...[join(home, '.cleo'), join(home, '.local', 'share', 'cleo'), getCleoHome()].map((dir) =>
      join(dir, 'templates', 'CLEO-INJECTION.md'),
    ),
  ].includes(path);
}

/** The reference line the hub carries for the protocol template. */
const HUB_TEMPLATE_LINES = [
  CAAMP_MARKER_START,
  '@~/.cleo/templates/CLEO-INJECTION.md',
  CAAMP_MARKER_END,
];

/** Shortest line that counts as evidence of a copied text. */
const EVIDENCE_LINE_MIN_LENGTH = 24;

/**
 * Verdict over one managed block.
 *
 * @public
 */
export interface BlockOwnership {
  /** Sections that are not CLEO's and must survive outside the block, byte for byte. */
  foreign: string[];
  /** Why the block must not be replaced, or null when replacing it loses nothing. */
  doubt: string | null;
}

/** sha256 hex of a string. */
export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Prefix a block body with its own hash, so a later refresh can tell CLEO's
 * text from an edit without comparing it with any release.
 *
 * @param body - Block body without a body stamp.
 * @returns The stamped body.
 * @public
 */
export function stampBody(body: string): string {
  const text = body.trim();
  return `<!-- CAAMP:BODY ${sha256(text)} -->\n${text}`;
}

/**
 * End index of the longest-standing proof that `lines[from..]` starts with a
 * text of this digest, or -1. A source ends with a newline that the block may
 * hold as one empty line, which then belongs to the source too.
 */
function provenEnd(lines: string[], from: number, digest: string): number {
  // Hash state is copied per line, so a 64-source block stays linear.
  const running = createHash('sha256');
  for (let i = from; i < lines.length; i++) {
    running.update(i === from ? (lines[i] ?? '') : `\n${lines[i]}`);
    if (running.copy().digest('hex') === digest) return i + 1;
    if (running.copy().update('\n').digest('hex') === digest)
      return lines[i + 1] === '' ? i + 2 : i + 1;
  }
  return -1;
}

/** Split into markdown sections; a heading inside a code fence starts none. */
function sections(text: string): string[] {
  const out: string[][] = [[]];
  let fence = false;
  for (const line of text.split('\n')) {
    if (/^\s*(?:`{3,}|~{3,})/.test(line)) fence = !fence;
    if (!fence && /^#{1,6} /.test(line)) out.push([]);
    out[out.length - 1]?.push(line);
  }
  // Blank lines go; the indentation of the first line and trailing spaces stay.
  return out
    .map((lines) => {
      const from = lines.findIndex((line) => line.trim() !== '');
      let to = lines.length;
      while (to > 0 && lines[to - 1]?.trim() === '') to--;
      return from === -1 ? '' : lines.slice(from, to).join('\n');
    })
    .filter((section) => section !== '');
}

/** Whether a source holds this text as whole lines; a longer line is another rule. */
function holdsLines(source: string, text: string): boolean {
  return `\n${source}\n`.includes(`\n${text}\n`);
}

/**
 * Drop every part of an embedded block that its own source stamps prove.
 *
 * @returns The unproven text, and whether a stamp that covers no other source
 *   (the protocol template) failed: then CLEO's own text was edited in place.
 */
function dropProvenSources(body: string): { rest: string; brokenLeaf: boolean } {
  const pattern = new RegExp(CAAMP_SOURCE_STAMP_PATTERN_SOURCE);
  const lines = body.split('\n');
  let brokenLeaf = false;
  let nested = false;
  // Innermost source first. A proven one is replaced by the reference it came
  // from, which is what the enclosing source's hash covers.
  for (let i = lines.length - 1; i >= 0; i--) {
    const digest = pattern.exec(lines[i] ?? '')?.[2];
    if (!digest) continue;
    const end = provenEnd(lines, i + 1, digest);
    if (end !== -1) {
      lines.splice(i, end - i, ...HUB_TEMPLATE_LINES);
    } else {
      if (!nested) brokenLeaf = true;
      lines.splice(i, 1);
    }
    nested = true;
  }
  const rest = lines.filter((line) => line !== CAAMP_MARKER_START && line !== CAAMP_MARKER_END);
  return { rest: rest.join('\n'), brokenLeaf };
}

/**
 * Decide whether a managed block may be replaced, and what must be kept.
 *
 * @param content - Body between the markers.
 * @param currentSources - Text of the sources the new form delivers (hub, template).
 * @returns The foreign sections to move out, or the doubt that stops the write.
 * @example
 * ```typescript
 * examineBlock('@~/.agents/AGENTS.md', []); // { foreign: [], doubt: null }
 * ```
 * @public
 */
export function examineBlock(content: string, currentSources: string[]): BlockOwnership {
  let body = content.trim();
  const newline = body.indexOf('\n');
  const stamp = new RegExp(CAAMP_BODY_STAMP_PATTERN_SOURCE).exec(
    newline === -1 ? body : body.slice(0, newline),
  );
  if (stamp) {
    body = newline === -1 ? '' : body.slice(newline + 1).trim();
    if (sha256(body) === stamp[1]) return { foreign: [], doubt: null };
  }

  const bodyStamp = new RegExp(CAAMP_BODY_STAMP_PATTERN_SOURCE);
  const { rest, brokenLeaf } = dropProvenSources(
    content
      .split('\n')
      .filter((line) => !bodyStamp.test(line))
      .join('\n'),
  );
  const unproven = sections(
    rest
      .split('\n')
      .filter((line) => !isOwnReference(line.trim()))
      .join('\n')
      .replace(generateInjectionContent(), ''),
    // Text the new form delivers anyway is not lost.
  ).filter((section) => !currentSources.some((source) => holdsLines(source, section)));
  if (unproven.length === 0) return { foreign: [], doubt: null };

  if (brokenLeaf) {
    return { foreign: [], doubt: 'the CLEO text inside the managed block was edited by hand' };
  }
  const known = new Set(
    currentSources.flatMap((source) => source.split('\n')).map((l) => l.trim()),
  );
  for (const section of unproven) {
    const [first = '', ...others] = section.split('\n').map((line) => line.trim());
    const copied =
      (first.startsWith('#') && known.has(first)) ||
      [first, ...others].some((l) => l.length >= EVIDENCE_LINE_MIN_LENGTH && known.has(l));
    if (copied) {
      return {
        foreign: [],
        doubt: `"${first.slice(0, 80)}" looks like an edited copy of text CLEO delivers`,
      };
    }
  }
  return { foreign: unproven, doubt: null };
}
