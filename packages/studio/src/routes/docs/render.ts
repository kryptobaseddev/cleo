import { Marked } from 'marked';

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

/** Render a restricted Markdown/MDX page for an opaque-origin frame only. */
export function renderPage(source: string, htmlPage: boolean, run: boolean) {
  const html = htmlPage || /^\s*(?:<!doctype html|<html\b)/i.test(source);
  let query = '';
  let interactive = html;
  let body = source;
  if (!html) {
    const tokens = markdown.lexer(source);
    body = '';
    for (const token of tokens) {
      if (token.type === 'code' && token.lang === 'cleo-html') {
        interactive = true;
        body += token.text;
        continue;
      }
      const component = token.raw.trim().match(/^<CleoQuery q="([^"\n]{1,180})"\s*\/>$/);
      if (component && !query) query = component[1];
      else body += markdown.parser([token]);
    }
  }
  const scripts = interactive && run ? "'unsafe-inline'" : "'none'";
  const srcdoc =
    `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src ${scripts}; base-uri 'none'; form-action 'none'; object-src 'none'">
    <meta name="referrer" content="no-referrer">
    <style>
      :root{color-scheme:dark}body{max-width:74ch;margin:0 auto;padding:28px;color:#dbe0ee;font:16px/1.7 system-ui;overflow-wrap:anywhere}
      h1,h2,h3{color:#f4f6ff;letter-spacing:-.035em;line-height:1.25}h1{margin-top:0}
      a{color:#bcabff}pre,code{font:14px/1.6 ui-monospace,monospace;background:#0c0f17;border-radius:6px}
      pre{padding:16px;overflow:auto}blockquote{margin-left:0;padding-left:18px;border-left:3px solid #a78bfa}
      td,th{border:1px solid #35394b;padding:6px 10px}table{border-collapse:collapse}img{max-width:100%}
    </style>` + body;
  return { srcdoc, query, interactive };
}
