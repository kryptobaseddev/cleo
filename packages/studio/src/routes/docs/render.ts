import type { DocChanges } from '@cleocode/contracts/docs-library.js';
import { pageFrame } from '@cleocode/core/docs/page-frame';
import { Marked, type Token } from 'marked';
import { noteParts } from './links.js';

/** A token and its editable range in the original string, excluding trailing line endings. */
interface NoteBlock {
  start: number;
  end: number;
  token: Token;
}

/** The first successful baseline can follow a hidden tab or a busy store. */
export function refreshDocsList(batch: DocChanges) {
  return batch.state === 'baseline' || (batch.state === 'delta' && batch.changes.length > 0);
}

const markdown = new Marked({
  renderer: {
    // Raw tags in a Markdown example must never become executable when a
    // different block opts into the page sandbox.
    html({ text }) {
      return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    },
    link({ tokens }) {
      return this.parser.parseInline(tokens);
    },
  },
});

// Frontmatter carries metadata, including examples of references. Preserve its bytes as one block.
function lex(source: string) {
  const header = /^\uFEFF?---[ \t]*\r?\n(?:[^\n]*\n)*?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(
    source,
  )?.[0];
  const tokens = markdown.lexer(source.slice(header?.length ?? 0));
  if (header) tokens.unshift({ type: 'code', raw: header, text: header.trimEnd(), lang: 'yaml' });
  return tokens;
}

/** Project directly onto the author's bytes. Marked normalizes CRLF and may omit definitions. */
export function noteBlocks(source: string): NoteBlock[] {
  const normalized = source.replace(/\r\n?/g, '\n');
  const blocks: NoteBlock[] = [];
  let cursor = 0;
  let offset = 0;
  for (const token of lex(normalized)) {
    if (token.type === 'space') continue;
    const raw = token.raw.replace(/\n+$/, '');
    if (!raw) continue;
    const index = normalized.indexOf(raw, cursor);
    if (index < 0) break;
    const advance = (end: number) => {
      while (cursor < end) {
        if (source[offset] === '\r' && source[offset + 1] === '\n') offset++;
        offset++;
        cursor++;
      }
      return offset;
    };
    const gap = offset;
    const start = advance(index);
    const omitted = source.slice(gap, start);
    if (omitted.trim())
      blocks.push({ start: gap, end: start, token: { type: 'code', raw: omitted, text: omitted } });
    blocks.push({ start, end: advance(index + raw.length), token });
  }
  if (source.slice(offset).trim() || !blocks.length)
    blocks.push({
      start: offset,
      end: source.length,
      token: { type: 'code' as const, text: source.slice(offset), raw: source.slice(offset) },
    });
  return blocks;
}

/** Check indexed candidates against prose so ordinary words and code samples do not become tags. */
export function hasSymbol(source: string, symbol: string) {
  const term = symbol.toLowerCase();
  let found = false;
  markdown.walkTokens(lex(source), (token) => {
    if (!found && token.type === 'text' && !token.tokens)
      found = noteParts(token.raw).some((part, i) => i % 2 === 1 && part.toLowerCase() === term);
  });
  return found;
}

/** The inline editor can edit text around an agent widget, never replace its executable payload. */
export function sameWidgets(before: string, after: string) {
  const widgets = (value: string) =>
    lex(value)
      .filter((token) => token.type === 'code' && token.lang === 'cleo-html')
      .map((token) => token.raw.trimEnd());
  const previous = widgets(before);
  const next = widgets(after);
  return previous.length === next.length && next.every((value, i) => previous[i] === value);
}

/** The one declarative component supported in either a note or a Page. */
export function queryText(raw: string) {
  return raw.trim().match(/^<CleoQuery q="([^"\n]{1,180})"\s*\/>$/)?.[1] ?? '';
}

/** Render a restricted Markdown/MDX page for an opaque-origin frame only. */
export function renderPage(source: string, htmlPage: boolean, run: boolean) {
  const html = htmlPage || /^\s*(?:<!doctype html|<html\b)/i.test(source);
  if (html) return { srcdoc: pageFrame(source, run), query: '', interactive: true };
  let query = '';
  let interactive = false;
  let body = '';
  const tokens = lex(source);
  for (const token of tokens) {
    if (token.type === 'code' && token.lang === 'cleo-html') {
      interactive = true;
      body += token.text;
      continue;
    }
    const component = token.type === 'code' ? '' : queryText(token.raw);
    if (component && !query) query = component;
    else body += markdown.parser([token]);
  }
  const styled =
    `<style>
      :root{color-scheme:dark;--ink:#f3f6f3;--link:#9fc2ff;--panel:#0a1018;--border:#538dff}
      @media(prefers-color-scheme:light){:root{color-scheme:light;--ink:#11151c;--link:#1747ff;--panel:#eef1f6;--border:#1747ff}}
      body{max-width:74ch;margin:0 auto;padding:28px;color:var(--ink);font:16px/1.7 system-ui;overflow-wrap:anywhere}
      h1,h2,h3{color:var(--ink);letter-spacing:-.035em;line-height:1.25}h1{margin-top:0}
      a{color:var(--link)}pre,code{font:14px/1.6 ui-monospace,monospace;background:var(--panel);border-radius:6px}
      pre{padding:16px;overflow:auto}blockquote{margin-left:0;padding-left:18px;border-left:3px solid var(--border)}
      td,th{border:1px solid #35394b;padding:6px 10px}table{border-collapse:collapse}img{max-width:100%}
    </style>` + body;
  return { srcdoc: pageFrame(styled, interactive && run), query, interactive };
}
