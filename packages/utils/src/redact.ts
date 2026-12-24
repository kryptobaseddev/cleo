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

// Consume a whole quoted argument before shorter patterns can split it at a space.
const SECRET_ARGUMENT = String.raw`(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"']+)`;

/** Scrub labelled credentials in free text while preserving the label (T13860). */
const LABELLED_SECRETS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(authorization:\s*(?:token|basic)\s+)[^\s"',]+/gi, `$1${REDACTED}`],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+@/gi, `$1${REDACTED}@`],
  [
    new RegExp(
      String.raw`(--(?:token|password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token)(?:=|\s+)|\b(?:\w+_)?(?:token|password|passwd|api_key)=|\bx-api-key:\s*)${SECRET_ARGUMENT}`,
      'gi',
    ),
    `$1${REDACTED}`,
  ],
  [
    new RegExp(String.raw`(\bcurl\b[^\n;|&]*?\s(?:-u\s*|--user(?:=|\s+)))${SECRET_ARGUMENT}`, 'g'),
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
  for (const [pattern, replacement] of LABELLED_SECRETS) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, replacement);
  }
  ENV_ASSIGNMENT_RE.lastIndex = 0;
  result = result.replace(
    ENV_ASSIGNMENT_RE,
    (_match, varName: string, eq: string) => `${varName}${eq}${REDACTED}`,
  );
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
