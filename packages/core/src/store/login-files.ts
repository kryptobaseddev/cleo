/**
 * What a login file is, by its name and by its content (T16873). One table for the walk of an
 * export and for a restore: a new name goes here, with its reason.
 *
 * `__tests__/login-files.test.ts` reads the sources of every package and fails when one writes a
 * private file, or names a login file, that no rule covers.
 *
 * @task T16873
 * @module store/login-files
 */

/** What a bundle says about a file that a rule names. */
export type LoginFileKind = 'audit-key' | 'config-copy' | 'login';

/** One kind of login file, at any depth of a section. */
export interface LoginFileRule {
  /** Matches the path in the section. */
  readonly path: RegExp;
  readonly kind: LoginFileKind;
  /** Why such a file is a login. */
  readonly why: string;
}

/** A copy or a draft keeps the name and adds to it: `.bak`, `-old`, `.4711.ab12cd34`. */
const COPY = '([._~ -][^/]*)?$';

/** Sources and documents that only carry such a name. */
const NO_TEXT = '(?![^/]*\\.(md|mdx|txt|rst|html|[cm]?[jt]sx?|py|rb|go|rs|sh|sql)$)';

const named = (names: string, flags = ''): RegExp =>
  new RegExp(`(^|/)\\.?(${names})${NO_TEXT}${COPY}`, flags);

/** Every name that alone says "login". The walk leaves these out, a restore never places them. */
export const LOGIN_FILE_RULES: readonly LoginFileRule[] = [
  {
    path: named('audit-secret'),
    kind: 'audit-key',
    why: 'key of the docs audit trail, also in a copied project folder',
  },
  {
    path: /(^|\/)config\.json[.~_-](?!(example|sample|template|schema|md)$)/,
    kind: 'config-copy',
    why: 'copy of a config.json: before a migration, before a repair, or a broken one set aside',
  },
  {
    path: named('anthropic-key|global-salt|machine-key|studio\\.key|gateway\\.token'),
    kind: 'login',
    why: 'keys CLEO keeps as one bare word, with their copies and drafts',
  },
  {
    path: named('nexus-harness-tokens\\.json|nexus-device\\.json|(anthropic-|google_)oauth\\.json'),
    kind: 'login',
    why: 'logins CLEO keeps as JSON, with their copies and drafts',
  },
  {
    path: named('cleo-identity\\.json|evidence-cache\\.key'),
    kind: 'login',
    why: 'signing and sealing keys of CLEO, also in a copied home or project',
  },
  {
    path: /(^|\/)studio-login\.html(\.[^/]*)?$/,
    kind: 'login',
    why: 'page with a login address for CLEO Studio',
  },
  {
    path: /\.(secret|token|env)(\.\d+\.[0-9a-f]{8})?$/,
    kind: 'login',
    why: 'secret of a reviewer session, token of a daemon, environment file',
  },
  {
    path: /(^|\/)\.env(\.(?!(example|sample|template)$)[^/]*)?$/,
    kind: 'login',
    why: 'environment file of a checkout',
  },
  {
    path: new RegExp(`(^|[/._-])credentials?(\\.(json|csv|ini|toml|db))?${NO_TEXT}${COPY}`, 'i'),
    kind: 'login',
    why: 'credentials of CLEO, git, AWS, Claude Code and others: credentials, .git-credentials',
  },
  {
    path: /(^|\/)[^/]*service[-_]?account[^/]*\.json$/i,
    kind: 'login',
    why: 'key of a cloud service account',
  },
  {
    path: /(^|\/)(cookies\.txt|[._]netrc|\.pgpass|\.vault-token|\.htpasswd)$/,
    kind: 'login',
    why: 'logins that common programs keep under a fixed name',
  },
  {
    path: /(^|\/)\.?auth\.json([._~-][^/]*)?$/,
    kind: 'login',
    why: 'provider logins of CLEO OS and Codex',
  },
  {
    path: /(^|\/)(\.docker\/config\.json|\.kube\/config)$/,
    kind: 'login',
    why: 'logins of Docker and Kubernetes',
  },
  {
    path: /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(?![^/]*\.pub$)[^/]*$/,
    kind: 'login',
    why: 'private SSH key',
  },
  {
    path: /\.(p12|pfx|p8|ppk|jks|keystore|kdbx)$/i,
    kind: 'login',
    why: 'key store; most are binary, so their content cannot be judged',
  },
];

/**
 * The kind of login file a path names, at any depth.
 *
 * @param relPath - Path in the section.
 * @returns The kind, or `null` when the name says nothing.
 */
export const loginFileKind = (relPath: string): LoginFileKind | null =>
  LOGIN_FILE_RULES.find((rule) => rule.path.test(relPath))?.kind ?? null;

/** A private key, wherever it stands in the text: on its own, in JSON or in a config. */
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/;

/** A field or variable that holds a login: `accessToken`, `API_KEY`, `client_secret`, `password`. */
const LOGIN_FIELD =
  /(^|[._-])(token|(api|access|private|secret|auth)[_-]?key|key[_-]data|secret|password|passwd|passphrase|authorization)$/i;

const PRIVATE_KEY_FIELD = /(^|[._-])private[_-]?key$/i;

/** A value as a login has it: one long word, not a reference such as `${NAME}`. */
const LOGIN_VALUE = /^(?!\$)\S{16,}$/;

function isLoginField(name: string, value: string): boolean {
  const field = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  // A private key has spaces and line breaks.
  if (PRIVATE_KEY_FIELD.test(field)) return value.length >= 16 && !value.startsWith('$');
  return (
    LOGIN_FIELD.test(field) && LOGIN_VALUE.test(value.replace(/^(Bearer|Basic|token)\s+/i, ''))
  );
}

/** How a provider starts its keys and tokens. */
const KEY_PREFIX =
  /^((sk|rk)[-_]|gh[pousr]_|github_pat_|glpat-|xox[a-z]-|AKIA|ASIA|AIza|ya29\.|(npm|hf|whsec)_|pypi-|eyJ[\w-]+\.)/;

/** Words that are long and no login: a commit, a UUID, a ULID, a digest with its name. */
const KNOWN_ID =
  /^([0-9a-f]{40}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9A-HJKMNP-TV-Z]{26}|(sha|md)\d+[-:].*)$/i;

/** Files whose one word is a digest or an id, by their name. */
const ID_FILE =
  /(^|[._-])(sha\d*|md5|hash|digest|checksum|etag|fingerprint|rev|commit|head|id|version|stamp|state)([._-]|$)/i;

/** Bits per character of a word; a random one has more than 3.5, a name or a date less. */
function entropy(word: string): number {
  const counts = new Map<string, number>();
  for (const c of word) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / word.length) * Math.log2(n / word.length);
  return bits;
}

/** Whether the only word of a file is a key: it starts like one, or it is long and random. */
function isKeyWord(word: string, fileName: string): boolean {
  if (!/^[\x21-\x7e]{16,1024}$/.test(word)) return false;
  if (KEY_PREFIX.test(word)) return true;
  if (KNOWN_ID.test(word) || ID_FILE.test(fileName)) return false;
  if (/^[0-9a-f]{32,}$/i.test(word)) return true;
  if (/^[./~]|:\/\//.test(word)) return false; // a path or an address
  return word
    .split(/[/.:]/)
    .some(
      (part) =>
        entropy(part) > 3.5 &&
        /\d/.test(part) &&
        ((part.length >= 20 && /[a-z]/.test(part) && /[A-Z]/.test(part)) ||
          part
            .split(/[_-]/)
            .some((run) => run.length >= 24 && /\d/.test(run) && /[a-z]/i.test(run))),
    );
}

/** Whether a JSON text has a filled login field; a broken one, or one with comments, is read by line. */
function jsonHoldsLogin(body: string): boolean {
  let found = false;
  try {
    JSON.parse(body, (key, value) => {
      if (typeof value === 'string' && isLoginField(key, value)) found = true;
      return value;
    });
  } catch {
    for (const [, key = '', value = ''] of body.matchAll(/"([\w.-]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g))
      if (isLoginField(key, value)) return true;
  }
  return found;
}

/**
 * Whether the text of a small file is a login: a private key, one bare key, or JSON, an environment
 * file, INI or YAML with a filled login field. A journal of JSON lines is not judged by its fields.
 *
 * @param text - The content.
 * @param fileName - The name of the file, which tells a digest from a key.
 * @returns `true` when it holds one; what it holds is never returned.
 */
export function holdsLogin(text: string, fileName: string): boolean {
  const body = text.trim();
  if (PRIVATE_KEY.test(body)) return true;
  if (body.startsWith('{') || body.startsWith('['))
    if (!/^\[[^\]\n"{[]*\]\s*\n/.test(body))
      return !fileName.endsWith('.jsonl') && jsonHoldsLogin(body);
  if (isKeyWord(body.replace(/^["']|["']$/g, ''), fileName)) return true;
  // `.npmrc`: `//registry.example/:_authToken=<value>`
  if (/(^|:)_(auth|authToken|password)\s*=\s*(?!\$)\S/m.test(body)) return true;
  let found = false;
  for (const line of body.split(/\r?\n/)) {
    // A comment, a [section], the start of a YAML text, or a word of the list above it.
    if (/^\s*([#;]|$)|^\s*\[[^\]]*\]\s*$|^---$|^\s+(- )?[\w./@-]+$/.test(line)) continue;
    const pair = /^\s*(?:- )?\s*(?:export\s+)?["']?([A-Za-z_][\w./@-]*)["']?\s*[=:]\s*(.*)$/.exec(
      line,
    );
    if (pair === null) return false; // prose or code, which may show what a login looks like
    const value = (pair[2] ?? '').replace(/\s+[#;].*$/, '').trim();
    if (isLoginField(pair[1] ?? '', value.replace(/^["']|["']$/g, ''))) found = true;
  }
  return found;
}
