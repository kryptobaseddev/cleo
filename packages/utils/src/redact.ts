/**
 * redact — credential / secret string scrubbing (SSoT).
 *
 * Canonical, behaviour-preserving union of the two credential-redaction copies
 * previously maintained independently in `core` (E5 · T11414 · Saga T11387):
 *
 *   1. `packages/core/src/memory/redaction.ts` → `redactContent` — the rich
 *      transcript scrubber (PII/secrets before persistence to the brain).
 *   2. `packages/core/src/llm/plugin-facade.ts` → `redactCredentials` — the
 *      error-string scrubber applied to `err.message`/`err.stack`.
 *
 * The two copies overlapped on the Anthropic-key, generic `sk-` key and
 * `Bearer` token patterns but disagreed at the edges: the plugin-facade copy
 * uniquely matched Slack bot tokens (`xoxb-…`) while the transcript copy
 * uniquely matched OpenAI prefixed keys, JWTs, env assignments, secret file
 * paths, hex secrets and JSON password fields. This module is the **superset**
 * of both — no pattern from either prior copy is lost, and the Slack-token
 * coverage that previously existed only in the plugin path is now applied
 * everywhere. Both former call sites delegate here.
 *
 * Everything is pure, dependency-free and global-state-free per the
 * `@cleocode/utils` leaf contract: the patterns reset `lastIndex` on every use
 * so the module-level `RegExp` literals are safe to share across calls.
 *
 * @module @cleocode/utils/redact
 */

/** The token substituted for any matched secret. */
const REDACTED = '[REDACTED]';

/** The token substituted for a redacted secret-looking file path. */
const REDACTED_PATH = ' [REDACTED_PATH] ';

// ---------------------------------------------------------------------------
// Patterns — the union of both prior copies.
// ---------------------------------------------------------------------------

/** Anthropic API key: `sk-ant-api03-…`. */
const ANTHROPIC_KEY_RE = /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g;

/**
 * OpenAI API key — legacy short-form and modern prefixed variants
 * (`sk-proj-*`, `sk-svcacct-*`, `sk-admin-*`).
 */
const OPENAI_KEY_RE = /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}\b|\bsk-[A-Za-z0-9]{32,}\b/g;

/**
 * Generic `sk-` token (≥20 body chars). Carried over from the plugin-facade
 * copy; catches provider keys not covered by the stricter OpenAI form above.
 */
const GENERIC_SK_RE = /\bsk-[A-Za-z0-9_-]{20,}\b/g;

/** Slack bot token: `xoxb-…`. Previously only scrubbed on the plugin path. */
const SLACK_BOT_RE = /\bxoxb-[A-Za-z0-9_-]+\b/g;

/**
 * GitHub tokens: classic/OAuth/app/refresh (`ghp_`, `gho_`, `ghu_`, `ghs_`,
 * `ghr_` + 36+ chars) and fine-grained PATs in their exact shape
 * (`github_pat_` + 22 + `_` + 59), so `github_pat_`-prefixed snake_case
 * identifiers are left alone.
 */
const GITHUB_TOKEN_RE =
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}\b/g;

/** JWT bearer token: `eyJ<base64>.<base64>.<base64>`. */
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;

/** Bearer token in an HTTP `Authorization` header. */
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;

/** Hex secrets: `key=<32+ hex chars>`. */
const HEX_SECRET_RE = /\b(?:key|token|secret|password|passwd|pwd)=([0-9a-f]{32,})\b/gi;

/** Password / token fields in JSON-like payloads: `"password":"abc123"`. */
const JSON_PASSWORD_RE =
  /"(?:password|passwd|secret|token|apiKey|api_key|authToken|auth_token)"\s*:\s*"[^"]{4,}"/gi;

/** AWS access key id: `AKIA` (long-lived) or `ASIA` (temporary) and 16 characters. */
const AWS_KEY_ID_RE = /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g;

/** PEM or PGP private key block. One cut off before its end line loses the key lines it has. */
const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|(?:\s*[A-Za-z0-9+/=]{16,})*)/g;

/**
 * Environment variable assignment containing a secret value, e.g.
 * `ANTHROPIC_API_KEY=sk-ant-…` or `TOKEN="abc123"`. The variable name is
 * preserved; only the value is replaced.
 */
const ENV_ASSIGNMENT_RE =
  /\b(ANTHROPIC_API_KEY|OPENAI_API_KEY|GITHUB_TOKEN|NPM_TOKEN|AWS_(?:SECRET_)?ACCESS_KEY(?:_ID)?|GCP_(?:SERVICE_ACCOUNT_)?KEY|AZURE_(?:CLIENT_SECRET|ACCESS_KEY)|DATABASE_URL|REDIS_URL|SECRET(?:_KEY)?|API_(?:KEY|TOKEN|SECRET)|AUTH_(?:TOKEN|SECRET)|PRIVATE_KEY|ACCESS_(?:TOKEN|KEY)|BEARER_TOKEN|JWT_SECRET|ENCRYPTION_KEY|SIGNING_KEY|WEBHOOK_SECRET)(\s*=\s*)['"]?[^\s'"]{8,}['"]?/gi;

/**
 * Paths that look like secrets — `.env` files, PEM/key files, SSH private
 * keys. Replaced with {@link REDACTED_PATH}.
 */
const SECRET_PATH_RE =
  /(?:(?:~|\/)[^\s'"]*\/)?(?:\.env(?:\.[A-Za-z0-9._-]+)?|id_rsa(?:_[A-Za-z0-9_-]*)?|[A-Za-z0-9_-]+\.(?:pem|key|p8|p12|pfx|jks|keystore))(?=[\s'"$]|$)/gi;

/**
 * Whole-string patterns replaced with the {@link REDACTED} token. Ordered so
 * the more specific Anthropic/OpenAI forms run before the generic `sk-` form.
 */
const SIMPLE_PATTERNS: readonly RegExp[] = [
  ANTHROPIC_KEY_RE,
  OPENAI_KEY_RE,
  GENERIC_SK_RE,
  SLACK_BOT_RE,
  GITHUB_TOKEN_RE,
  JWT_RE,
  BEARER_RE,
  HEX_SECRET_RE,
  JSON_PASSWORD_RE,
  AWS_KEY_ID_RE,
  PRIVATE_KEY_RE,
];

/** Every pattern, used by {@link containsSecret} for cheap detection. */
const ALL_PATTERNS: readonly RegExp[] = [...SIMPLE_PATTERNS, ENV_ASSIGNMENT_RE, SECRET_PATH_RE];

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Result of a {@link redactWithFlag} pass. */
export interface RedactionResult {
  /** The scrubbed content string. */
  readonly content: string;
  /** True when at least one pattern matched and was replaced. */
  readonly redacted: boolean;
}

/**
 * Scrub every known credential / secret pattern from a string, reporting
 * whether anything was replaced.
 *
 * Secret values become `[REDACTED]`; secret-looking file paths become
 * `[REDACTED_PATH]`; environment-variable assignments keep their key name and
 * redact only the value (`FOO=[REDACTED]`).
 *
 * @param content - Raw string to scrub.
 * @returns The scrubbed content plus a `redacted` flag.
 *
 * @example
 * ```ts
 * redactWithFlag('key: sk-ant-aaaaaaaaaaaaaaaaaaaa1');
 * // → { content: 'key: [REDACTED]', redacted: true }
 * redactWithFlag('nothing secret here');
 * // → { content: 'nothing secret here', redacted: false }
 * ```
 */
export function redactWithFlag(content: string): RedactionResult {
  let result = content;
  let redacted = false;

  for (const pattern of SIMPLE_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(result)) {
      pattern.lastIndex = 0;
      result = result.replace(pattern, REDACTED);
      redacted = true;
    }
  }

  // ENV assignments — preserve the variable name, redact only the value.
  ENV_ASSIGNMENT_RE.lastIndex = 0;
  result = result.replace(ENV_ASSIGNMENT_RE, (_match, varName: string, eq: string) => {
    redacted = true;
    return `${varName}${eq}${REDACTED}`;
  });

  // Secret-looking file paths.
  SECRET_PATH_RE.lastIndex = 0;
  if (SECRET_PATH_RE.test(result)) {
    SECRET_PATH_RE.lastIndex = 0;
    result = result.replace(SECRET_PATH_RE, REDACTED_PATH);
    redacted = true;
  }

  return { content: result, redacted };
}

/**
 * Scrub every known credential / secret pattern from a string.
 *
 * Convenience wrapper over {@link redactWithFlag} that returns only the
 * scrubbed string — the shape expected by error-message scrubbing call sites.
 * `undefined` passes through unchanged so callers can scrub optional fields
 * such as `err.stack` without a guard.
 *
 * @param value - String to scrub, or `undefined`.
 * @returns The scrubbed string, or `undefined` when the input was `undefined`.
 *
 * @example
 * ```ts
 * redact('Bearer abc.def-ghi');   // → '[REDACTED]'
 * redact(undefined);              // → undefined
 * ```
 */
export function redact(value: string): string;
export function redact(value: string | undefined): string | undefined;
export function redact(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return redactWithFlag(value).content;
}

/**
 * Cheaply test whether a string contains any detectable secret pattern,
 * without performing replacement.
 *
 * @param content - String to probe.
 * @returns True when at least one secret pattern matches.
 *
 * @example
 * ```ts
 * containsSecret('Bearer abc.def');                 // → true
 * containsSecret('just some ordinary log line');    // → false
 * ```
 */
export function containsSecret(content: string): boolean {
  for (const pattern of ALL_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(content)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Structured (key-aware) redaction — audit payloads (T13855)
// ---------------------------------------------------------------------------

/** A parsed JSON value. */
export type JsonLike = string | number | boolean | null | JsonLike[] | { [key: string]: JsonLike };

/**
 * Field names whose string value is a secret, matched case-insensitively on
 * the name's END so `refreshToken`, `client_secret`, `apiKey`, `keyMaterial`,
 * and `signingKey` match while `tokenId`, `maxTokens`, `idempotencyKey`, and
 * `keyword` do not.
 */
const SECRET_FIELD_RE =
  /(?:token|secret|password|passwd|passphrase|credentials?|authorization|api[_-]?key|private[_-]?key|signing[_-]?key|access[_-]?key|key[_-]?material|code[_-]?verifier|owner[_-]?caller)$/i;

/**
 * Field names whose ENTIRE value (including nested objects such as
 * `{ password, session: { token } }`) represents secret-bearing caller
 * credentials and must be collapsed to `[REDACTED]` (T15383).
 */
const SECRET_OBJECT_FIELD_RE = /(?:owner[_-]?caller|credentials?|key[_-]?material)$/i;

/**
 * Credential shapes in free text that keep their label and lose only the
 * secret (T13860): a GitHub-style `Authorization: token <t>` or `Authorization: Basic <b64>` header (T13863), URL
 * userinfo passwords (`scheme://user:<p>@host`) and `--token <t>` /
 * `--token=<t>` argv flags. Re-applying them to their own output is a no-op.
 */
const LABELLED_SECRETS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(authorization:\s*(?:token|basic)\s+)[^\s"',]+/gi, `$1${REDACTED}`],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+@/gi, `$1${REDACTED}@`],
  [
    /(--(?:token|password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token)(?:=|\s+))[^\s"']+/gi,
    `$1${REDACTED}`,
  ],
];

/**
 * Scrub credential SHAPES from a string under a non-secret field: the known
 * token patterns, env assignments and {@link LABELLED_SECRETS}, never the
 * secret-path patterns. Audit text is immutable once synced, so a path-shaped
 * false positive (`process.env`, `.env.example`, `id_rsa`) would mangle it
 * forever (T13859).
 */
function scrubCredentialShapes(content: string): string {
  let result = content;
  for (const pattern of SIMPLE_PATTERNS) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, REDACTED);
  }
  ENV_ASSIGNMENT_RE.lastIndex = 0;
  result = result.replace(
    ENV_ASSIGNMENT_RE,
    (_match, varName: string, eq: string) => `${varName}${eq}${REDACTED}`,
  );
  for (const [pattern, replacement] of LABELLED_SECRETS) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, replacement);
  }
  return result;
}

/** Sibling fields that name the secret a `value` field holds: `{key, value}`, `{name, value}`. */
const SECRET_NAME_SIBLINGS = ['key', 'name'] as const;

/**
 * Redact a parsed JSON value: every string under a secret-named field becomes
 * `[REDACTED]` (at any depth), and so does a `value` whose sibling `key` or
 * `name` names a secret (`{key: 'cloud.apiToken', value}`,
 * `{name: 'Authorization', value}`). Every other string leaf has only its
 * credential shapes scrubbed. Numbers and booleans are kept, so
 * `hasCredentials: true` survives. Returns the input object itself when
 * nothing changed.
 *
 * @param value - Parsed JSON value to scrub.
 * @returns The scrubbed value.
 *
 * @example
 * ```ts
 * redactSecretFields({ provider: 'github', token: 'abc123' });
 * // → { provider: 'github', token: '[REDACTED]' }
 * ```
 */
export function redactSecretFields(value: JsonLike): JsonLike {
  if (typeof value === 'string') return scrubCredentialShapes(value);
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const next = value.map(redactSecretFields);
    return next.some((v, i) => v !== value[i]) ? next : value;
  }
  const namesSecret = SECRET_NAME_SIBLINGS.some((k) => {
    const sibling = value[k];
    return typeof sibling === 'string' && SECRET_FIELD_RE.test(sibling);
  });
  let changed = false;
  const next: { [key: string]: JsonLike } = {};
  for (const [key, child] of Object.entries(value)) {
    const secret = SECRET_FIELD_RE.test(key) || (key === 'value' && namesSecret);
    const collapseObject =
      child !== null && typeof child === 'object' && SECRET_OBJECT_FIELD_RE.test(key);
    const scrubbed =
      collapseObject || (typeof child === 'string' && secret)
        ? REDACTED
        : redactSecretFields(child);
    if (scrubbed !== child) changed = true;
    next[key] = scrubbed;
  }
  return changed ? next : value;
}

/**
 * Redact a serialized JSON payload with {@link redactSecretFields}; text that
 * is not JSON has only its credential shapes scrubbed. Returns the input
 * string unchanged (byte for byte) when nothing was redacted, and is
 * idempotent: redacting its own output changes nothing.
 *
 * @param text - JSON text (or plain text) to scrub.
 * @returns The scrubbed text.
 *
 * @example
 * ```ts
 * redactJsonText('{"token":"abc123"}'); // → '{"token":"[REDACTED]"}'
 * ```
 */
export function redactJsonText(text: string): string {
  let parsed: JsonLike;
  try {
    parsed = JSON.parse(text);
  } catch {
    return scrubCredentialShapes(text);
  }
  const scrubbed = redactSecretFields(parsed);
  return scrubbed === parsed ? text : JSON.stringify(scrubbed);
}

/**
 * One character of an unquoted word. A quotation mark belongs to it (`hun"ter2`), unless it closes
 * what stands around the word: only closing punctuation, or the next JSON field, follows it.
 */
const WORD_CHAR = String.raw`(?!["'\x60](?:[)\]},;:.!?]*(?:\s|$)|[)\]}]*,["{[]))\S`;

/**
 * A password written down in prose or YAML: `password: x`, `dbPassword=x`, `**Passphrase:** "x y"`.
 * In order: the label; not a masked or empty value; a quoted text (its marks may be escaped, and
 * a word may go on right after it), or a word.
 */
const WRITTEN_PASSWORD_RE = new RegExp(
  // The captured lookahead takes bold marks and blanks for good: giving one back would make it the value.
  String.raw`(pass(?:word|wd|phrase)["'*\x60]*[ \t]*[:=](?=(\**[ \t]*))\2)` +
    String.raw`(?!["'\x60]?\[REDACTED\]|(["'\x60])\3(?:[\s,;)\]}]|$))` +
    String.raw`(?:(\\?["'\x60])(?:(?!\4)(?:\\.|[^\\\n]))+\4(?:\w(?:${WORD_CHAR})*)?|(?:${WORD_CHAR})+)`,
  'gi',
);

/**
 * Redact a text an agent wrote for others to read: {@link redactJsonText}, and the word or the
 * quoted text after a password label. Audit text must not use it: there `password: reset link
 * sent` would lose a word for good (T13859).
 *
 * @param text - Any text.
 * @returns The scrubbed text.
 *
 * @example
 * ```ts
 * redactWrittenText('password: hunter2'); // → 'password: [REDACTED]'
 * ```
 * @task T16577
 */
export function redactWrittenText(text: string): string {
  return redactJsonText(text).replace(WRITTEN_PASSWORD_RE, `$1${REDACTED}`);
}

// ---------------------------------------------------------------------------
// Shell commands — registered jobs (T15643)
// ---------------------------------------------------------------------------

/** Shell units by opener: the closer, then the characters that can open a unit inside. */
const SHELL_UNITS: { readonly [opener: string]: readonly [string, string] } = {
  "'": ["'", ''],
  '"': ['"', '\\`$'],
  '`': ['`', '\\'],
  '${': ['}', '\\`$"'],
  '$(': [')', '\\`$"\'('],
  '(': [')', '\\`$"\'('],
};

/** End of the quote, escape, expansion or plain character at `at`, or -1 when it never closes. */
function shellUnitEnd(text: string, at: number, depth = 0): number {
  const char = text.charAt(at);
  if (char === '\\') return Math.min(at + 2, text.length);
  const pair = text.slice(at, at + 2);
  const opener = pair === '$(' || pair === '${' ? pair : char;
  const unit = SHELL_UNITS[opener];
  // A bare parenthesis only nests inside a command substitution.
  if (!unit || (opener === '(' && depth === 0)) return at + 1;
  if (depth > 16) return -1;
  for (let i = at + opener.length; i < text.length; ) {
    if (text.charAt(i) === unit[0]) return i + 1;
    i = unit[1].includes(text.charAt(i)) ? shellUnitEnd(text, i, depth + 1) : i + 1;
    if (i < 0) return -1;
  }
  return -1;
}

/** As {@link shellUnitEnd}, also pairing the escaped quotes of a command nested in double quotes. */
function argumentUnitEnd(text: string, at: number): number {
  const escaped = text.startsWith('\\"', at) ? text.indexOf('\\"', at + 2) : -1;
  return escaped < 0 ? shellUnitEnd(text, at) : escaped + 2;
}

/** End of the shell word (or text up to `stop`) at `from`, excluding quotes and closers around it. */
function shellWordEnd(text: string, from: number, stop = /\s/): number {
  let at = from;
  let closers = 0;
  while (at < text.length && !stop.test(text.charAt(at))) {
    const quote = /^\\?["']/.exec(text.slice(at, at + 2))?.[0];
    const end = argumentUnitEnd(text, at);
    // A quote after the start either joins more text to the word or closes an outer quote.
    if (quote && at > from && (end < 0 || /[\s,:)\]}]/.test(text.charAt(at + quote.length)))) break;
    closers = end <= at + 1 && /[);,`]/.test(text.charAt(at)) ? closers + 1 : 0;
    at = end < 0 ? at + 1 : end;
  }
  return at - closers;
}

/** End of the variable reference or command substitution at `at`, or -1 when there is none. */
function referenceEnd(text: string, at: number): number {
  const rest = text.slice(at);
  // A default such as ${TOKEN:-value} can hold a literal secret, so only a bare name counts.
  const variable = /^\$(?:[A-Za-z_]\w*|[\d@*]|\{\w+\})/.exec(rest)?.[0];
  if (variable) return at + variable.length;
  return /^(?:\$\(|`)/.test(rest) ? shellUnitEnd(text, at) : -1;
}

/** True when a shell word only expands variables or command substitutions, so it holds no secret. */
function isReference(word: string, separator = ''): boolean {
  let found = false;
  for (let at = 0; at < word.length; ) {
    const rest = word.slice(at);
    // The command after an operator is not part of the value.
    if (found && /^[;&|)<>]/.test(rest)) return true;
    const skip = /^\\?"/.exec(rest)?.[0] ?? (separator && rest.startsWith(separator) && separator);
    if (skip) {
      at += skip.length;
      continue;
    }
    const end = referenceEnd(word, at);
    if (end < 0) return false;
    found = true;
    at = end;
  }
  return found;
}

/** A curl login is safe when its password is a reference, or when every part is. */
function isLoginReference(word: string): boolean {
  return isReference(word, ':') || isReference(word.replace(/^(?:\\?")?[^\s"'$`\\:]+:/, ''));
}

/** Replace the shell word at each offset, unless it is only a reference or shorter than `min`. */
function redactWords(
  text: string,
  starts: readonly number[],
  keep: (word: string) => boolean = isReference,
  min = 1,
  wordEnd: (text: string, from: number) => number = shellWordEnd,
): string {
  let result = '';
  let done = 0;
  for (const start of starts) {
    if (start < done) continue;
    const end = wordEnd(text, start);
    const word = text.slice(start, end);
    if (word.replace(/\\?["']/g, '').length < min || keep(word)) continue;
    result += text.slice(done, start) + REDACTED;
    done = end;
  }
  return result + text.slice(done);
}

/** Offsets just past each match of a label. */
function labelEnds(text: string, label: RegExp): number[] {
  return [...text.matchAll(label)].map((match) => match.index + match[0].length);
}

/** Options that take a login, alone or after curl's short options that take no value. */
const CURL_LOGIN_RE = /\s(?:-[#:0-46aBfgGiIjJklLMnNOpqRsSvVZ]*[uU]\s*|--(?:proxy-)?user(?:=|\s+))/y;

/** Offsets of every login passed to curl. Operators inside quotes do not end the command. */
function curlLogins(text: string): number[] {
  const starts = new Set<number>();
  const commands = new Set(labelEnds(text, /\bcurl\b/g));
  for (let at of commands) {
    while (at < text.length) {
      // This scan covers any later curl it reaches outside quotes, so text is not rescanned.
      commands.delete(at);
      CURL_LOGIN_RE.lastIndex = at;
      const login = CURL_LOGIN_RE.exec(text);
      if (login) {
        at += login[0].length;
        starts.add(at);
        at = Math.max(at, shellWordEnd(text, at));
        continue;
      }
      const char = text.charAt(at);
      // Redirections such as 2>&1 and &>file continue the same command.
      const redirect = char === '&' && (text.charAt(at - 1) === '>' || text.charAt(at + 1) === '>');
      if (/[\n;|&]/.test(char) && !redirect) break;
      const end = argumentUnitEnd(text, at);
      at = end < 0 ? at + 1 : end;
    }
  }
  return [...starts].sort((a, b) => a - b);
}

/** Words that mark a variable as a credential. Author, keyword, keyboard and tokenizer names do not. */
const SECRET_WORD_RE =
  /secret|pass(?:word|wd|phrase)|token(?!iz)|credential|key(?!word|board)|auth(?!or(?!iz))|^(?:database|redis)_url$/i;

/** PASS, PWD and PAT count only as a whole segment of a name or at its end, as in DB_PASS_2 or SSHPASS. */
const SECRET_SEGMENT_RE = /(?:^|[_-])(?:pass|pwd|pat)\d*(?:[_-]|$)|(?:pass|pwd|pat)\d*$/i;

/** True when a variable or long option name says its value is a credential. */
function namesCredential(name: string): boolean {
  const words = name.startsWith('--') ? SECRET_FIELD_RE : SECRET_WORD_RE;
  return words.test(name) || SECRET_SEGMENT_RE.test(name);
}

/** Offsets just past each label whose captured name is a credential's. */
function credentialValues(text: string, label: RegExp): number[] {
  return [...text.matchAll(label)]
    .filter(([, name = '']) => namesCredential(name))
    .map((match) => match.index + match[0].length);
}

/** End of the text inside the quote that opens at `open`, or -1 when it closes before `from` or never. */
function quotedEnd(text: string, open: number, quote: string, from: number): number {
  const end = quote === '"' ? shellUnitEnd(text, open) - 1 : text.indexOf(quote, from);
  return end < from ? -1 : end;
}

/** End of an assigned value. One quoted whole for env, export or docker, as in `-e "NAME=a b"`, ends at its quote. */
function assignmentEnd(text: string, from: number): number {
  const offset = Math.max(0, from - 128);
  const head = /(?:-e|--env|--build-arg|\benv|\bexport)[\s=]*(\\?["'])[\w-]+\+?=$/.exec(
    text.slice(offset, from),
  );
  const quote = head?.[1];
  if (!quote) return shellWordEnd(text, from);
  const end = quotedEnd(text, offset + head.index + head[0].lastIndexOf(quote), quote, from);
  return end < 0 ? shellWordEnd(text, from) : end;
}

/** A possible header: the quote that opens it, if any, its name and the space after its colon. */
const HEADER_RE = /(\\?["'])?(?<![\w$-])([\w-]+):([ \t]*)/g;

/** Schemes followed by one credential word. The scheme stays readable. */
const HEADER_SCHEME_RE = /(?:token|basic|bearer|api-?key)[ \t]+/iy;

/**
 * True when a {@link HEADER_RE} match is a header that carries a credential.
 * Names such as `key` also appear in jq filters, image tags and mounts, so
 * they count only as an `X-` header, after a header option or where a header starts.
 */
function isSecretHeader(text: string, match: RegExpMatchArray): boolean {
  const [, quote, name = '', space] = match;
  const at = match.index ?? 0;
  if (!/auth|token|key|secret|cookie/i.test(name)) return false;
  if (/(?:authorization|private-token|api-key|cookie)$|^x-/i.test(name)) return true;
  const before = text.slice(Math.max(0, at - 64), at);
  if (/^-\w*H/.test(name) || /(?:^|\s)(?:-\w*H|--(?:proxy-)?header)[\s=]*$/.test(before))
    return true;
  return Boolean(space && (quote || /(?:^|[\r\n]|\\n)[ \t]*$/.test(before)));
}

/** True when a header value holds only references, optionally as `name=$VALUE` cookie pairs. */
function isHeaderReference(value: string): boolean {
  let found = false;
  for (let at = 0; at < value.length; ) {
    const skip = /^(?:\\?"|[;, \t]+|[\w.-]+=(?=[$`]))/.exec(value.slice(at))?.[0];
    const end = skip ? at + skip.length : referenceEnd(value, at);
    if (end < 0) return false;
    found ||= !skip;
    at = end;
  }
  return found;
}

/**
 * Redact credential header values (T15643). A quoted header ends at its closing
 * quote. Unquoted, a known scheme or `Name:value` takes one shell word and any
 * other value takes the rest of the line, since its scheme may be the secret.
 */
function redactHeaders(text: string): string {
  let result = '';
  let done = 0;
  for (const match of text.matchAll(HEADER_RE)) {
    const [label, quote, , space] = match;
    if (match.index < done || !isSecretHeader(text, match)) continue;
    let start = match.index + label.length;
    HEADER_SCHEME_RE.lastIndex = start;
    const scheme = HEADER_SCHEME_RE.exec(text)?.[0] ?? '';
    start += scheme.length;
    const closer = quote ? quotedEnd(text, match.index, quote, start) : -1;
    const oneWord = scheme || !space || text.startsWith(REDACTED, start);
    const quoted = closer >= 0;
    const end = quoted ? closer : shellWordEnd(text, start, oneWord ? /\s/ : /[\r\n]/);
    const value = text.slice(start, end);
    if (!value.trim()) continue;
    if (quoted || !oneWord ? isHeaderReference(value) : isReference(value)) continue;
    result += text.slice(done, start) + REDACTED;
    done = end;
  }
  return result + text.slice(done);
}

/**
 * Scrub credentials from a stored shell command (T15643).
 *
 * Covers variables, long options and headers named like a credential, URL
 * passwords and curl logins. `$VAR` and `$(...)` references stay verbatim, so a
 * command without literal secrets still runs.
 *
 * @remarks Only for commands. These rules also match ordinary prose such as
 * `key=createdAt`, so audit text uses {@link redactJsonText}.
 * @param command - Shell command to scrub.
 * @returns The scrubbed command. Scrubbing it again changes nothing.
 *
 * @example
 * ```ts
 * redactCommand('DB_PASS=x watch --token $TOKEN'); // → 'DB_PASS=[REDACTED] watch --token $TOKEN'
 * ```
 */
export function redactCommand(command: string): string {
  let result = command;
  for (const pattern of SIMPLE_PATTERNS) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, REDACTED);
  }
  result = result.replace(
    /\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)([^\s@/]+)@/gi,
    (match, label: string, password: string) =>
      isReference(password) ? match : `${label}${REDACTED}@`,
  );
  result = redactHeaders(result);
  const options = /(?<![\w-])(--(?!no-)[\w-]+)(?:\s|\\\n)+(?!--)/g;
  result = redactWords(result, credentialValues(result, options));
  const assignments = /(?<![\w-])([\w-]+)\+?=(?!>)/g;
  result = redactWords(
    result,
    credentialValues(result, assignments),
    isReference,
    1,
    assignmentEnd,
  );
  result = redactWords(result, curlLogins(result), isLoginReference);
  // Code run by the command may assign with spaces, as in python -c.
  const spaced = /(?<![\w-])([\w-]+)\s+=\s*/g;
  return redactWords(result, credentialValues(result, spaced), isReference, 8);
}
