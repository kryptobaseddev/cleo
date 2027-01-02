/**
 * portable-bundle-scan.ts — tree walking, SQLite snapshotting and row
 * counting shared by the portable-bundle export and import sides.
 *
 * Kept free of CLI and registry concerns: it answers "what is in this root,
 * what may leave the machine, and how many rows does each table hold".
 *
 * @task T12318
 * @epic T12317
 * @module store/portable-bundle-scan
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as _DatabaseSyncType } from 'node:sqlite';
import type { PortableExclusion, PortableSymlinkEntry } from '@cleocode/contracts';
import { DB_INVENTORY } from '@cleocode/contracts/db-inventory.js';
import { resolveDualScopeDbPath } from './dual-scope-db.js';
import { RESTORE_MARKER_SUFFIX } from './restore-marker.js';
import { applyPerfPragmas } from './sqlite-pragmas.js';
import { TRIGGER_SUSPEND_TABLE, withTriggersSuspended } from './sync/trigger-classes.js';
import { DEVICE_ONLY_TABLES } from './table-classification.js';

// node:sqlite interop (createRequire — Vitest strips `node:` prefix)
const _require = createRequire(import.meta.url);
type DatabaseSync = _DatabaseSyncType;
const { DatabaseSync } = _require('node:sqlite') as {
  DatabaseSync: new (...args: ConstructorParameters<typeof _DatabaseSyncType>) => DatabaseSync;
};

// ---------------------------------------------------------------------------
// Store identity — derived from the canonical resolvers, never hand-typed
// ---------------------------------------------------------------------------

/**
 * Basename of the consolidated (post-E6) store, derived from the dual-scope
 * resolver so a future rename cannot silently strand the export again.
 */
export const PRIMARY_STORE_BASENAME = path.basename(
  resolveDualScopeDbPath('global', undefined, path.sep),
);

/**
 * Pre-E6 per-domain database basenames that sit directly in a root, by tier.
 * Derived from `DB_INVENTORY`: each role's pre-consolidation file
 * (`legacyFilePathTemplate`, else `filePathTemplate`) at the top of `.cleo/`
 * or `<cleoHome>/`. The live store (`cleo.db`) is never one of them (T13245).
 */
export const LEGACY_STORE_BASENAMES: Readonly<Record<'project' | 'global', ReadonlySet<string>>> = {
  project: legacyBasenames('<projectRoot>/.cleo/'),
  global: legacyBasenames('$XDG_DATA_HOME/cleo/'),
};

function legacyBasenames(prefix: string): ReadonlySet<string> {
  const names = new Set<string>();
  for (const entry of DB_INVENTORY) {
    const template = entry.legacyFilePathTemplate ?? entry.filePathTemplate;
    if (!template.startsWith(prefix)) continue;
    const rest = template.slice(prefix.length);
    if (!rest.includes('/') && rest !== PRIMARY_STORE_BASENAME) names.add(rest);
  }
  return names;
}

// ---------------------------------------------------------------------------
// Walk rules
// ---------------------------------------------------------------------------

/** Rules controlling what a section walk captures. */
export interface SectionRules {
  /**
   * Relative directory paths excluded with a reason. A key matches the
   * directory itself; a key ending in `*` matches any directory whose
   * relative path starts with the prefix.
   */
  excludedDirs: Readonly<Record<string, string>>;
  /** Directory basenames excluded at ANY depth, with a reason. */
  excludedDirNamesAnywhere: Readonly<Record<string, string>>;
  /**
   * Files (relative paths) never exported, not even in encrypted bundles, with
   * a reason. A key starting with `*` matches any file whose relative path
   * ends with the rest (`*.db.bak`).
   */
  excludedFiles?: Readonly<Record<string, string>>;
  /** Returns the remedy when `relPath` is a secret, else null. */
  secretRemedy: (relPath: string) => string | null;
}

/** File suffixes that are never captured byte-for-byte (live DBs go through VACUUM). */
const EXCLUDED_FILE_SUFFIXES: ReadonlyArray<readonly [string, string]> = [
  ['-wal', 'SQLite WAL sidecar (the database is captured via VACUUM INTO)'],
  ['-shm', 'SQLite shared-memory sidecar (regenerated on open)'],
  ['-journal', 'SQLite rollback journal (the database is captured via VACUUM INTO)'],
  ['.pid', 'process id file (machine-local runtime state)'],
  ['.lock', 'lock file (machine-local runtime state)'],
  ['.sock', 'socket (machine-local runtime state)'],
  ['.tmp', 'temporary file'],
  [
    RESTORE_MARKER_SUFFIX,
    'restore or genesis marker of a live store (machine-local runtime state; T13370)',
  ],
];

const IDENTITY_REMEDY =
  'Project signing identity (Ed25519). Without it, run any severity-signing command to mint a new key; previously signed audit lines keep verifying against their embedded public key.';

/** The docs audit trail's HMAC key (`docs/docs-audit.ts`), a secret like the signing identity (T13007). */
const AUDIT_SECRET_REL = 'audit/.audit-secret';

const AUDIT_SECRET_REMEDY =
  'Docs audit checkpoint key (HMAC). Without it, the next read or write of the docs audit trail mints a new key, and checkpoints written under the old key no longer verify on this machine.';

const LOGIN_FILE_REMEDY =
  'Login file of a program or a copied checkout. Put it back by hand on the target machine.';

/** What to do about a file whose name alone says that it is a login ({@link loginFileKind}, T16873). */
const LOGIN_KIND_REMEDIES: Readonly<Record<LoginFileKind, string>> = {
  'audit-key': AUDIT_SECRET_REMEDY,
  'config-copy':
    'Copy of a config.json; it can still hold API keys that moved to the credential store.',
  login: LOGIN_FILE_REMEDY,
};

/** The remedy for a login file by its name, at any depth. It is left out and listed, and never stops a copy. */
function namedLoginRemedy(relPath: string): string | null {
  const kind = loginFileKind(relPath);
  return kind === null ? null : LOGIN_KIND_REMEDIES[kind];
}

// ---------------------------------------------------------------------------
// Login files (T16873): one table for the walk of an export and for a restore.
// `__tests__/login-files.test.ts` reads the sources of every package and fails
// when one writes a private file, or names a login file, that no rule covers.
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Rules by section
// ---------------------------------------------------------------------------

/** Walk rules for a project `.cleo/` directory; what leaves the device takes {@link PROJECT_SHARED_RULES}. */
export const PROJECT_SECTION_RULES: SectionRules = {
  excludedDirs: {
    backups: 'local snapshots (regenerable; the live stores are captured via VACUUM INTO)',
    '.backups': 'local snapshots (regenerable; the live stores are captured via VACUUM INTO)',
    cache: 'cache (regenerable)',
    logs: 'logs (machine-local)',
    locks: 'lock directory (machine-local runtime state)',
    'review-secrets':
      'one-time secrets of reviewer sessions; never exported, even encrypted (T16873)',
  },
  excludedDirNamesAnywhere: {
    worktrees: 'git worktrees (recreated per machine)',
    node_modules: 'dependency install (regenerable)',
    __pycache__: 'Python bytecode cache (regenerable)',
  },
  secretRemedy: (relPath) =>
    relPath.startsWith('keys/')
      ? IDENTITY_REMEDY
      : relPath === AUDIT_SECRET_REL
        ? AUDIT_SECRET_REMEDY
        : namedLoginRemedy(relPath),
};

/** Folders of a project's `.cleo/` that never leave the device (T16694): goals with their evidence. */
const DEVICE_ONLY_DIRS = ['goals', 'goals-archive'];

/** {@link PROJECT_SECTION_RULES} for a copy that leaves the device; a local safety copy keeps every folder. */
export const PROJECT_SHARED_RULES: SectionRules = {
  ...PROJECT_SECTION_RULES,
  excludedDirs: {
    ...PROJECT_SECTION_RULES.excludedDirs,
    ...Object.fromEntries(
      DEVICE_ONLY_DIRS.map((dir) => [
        dir,
        'goals with their evidence (they stay on this device; T16694)',
      ]),
    ),
  },
};

/**
 * Whether a path is in a folder that never leaves the device. A snapshot of
 * v2026.12.30 or older can still list one.
 *
 * @param relPath - Path relative to the project's `.cleo/`.
 * @returns `true` when no snapshot may place, compare or remove it.
 * @task T16694
 */
export function isDeviceOnlyPath(relPath: string): boolean {
  return DEVICE_ONLY_DIRS.some((dir) => relPath.startsWith(`${dir}/`));
}

/** Secret files in the global CLEO home and what losing each one costs. */
const GLOBAL_SECRETS: Readonly<Record<string, string>> = {
  'global-salt':
    'Global salt for agent API-key derivation. A new salt is generated on first use; every registered agent must re-authenticate (re-issue agent API keys).',
  'llm-credentials.json':
    'Stored LLM provider credentials. Re-run provider login / re-enter API keys.',
  'decide-credentials.json':
    'Decision-provider base URL and API key (T12491). Re-run `cleo decide config --url <u> --key-stdin`.',
  'nexus-credentials.json':
    'Cleo Nexus account session tokens (T12712). Re-run `cleo login nexus`.',
  'anthropic-oauth.json': 'Anthropic OAuth session. Re-run the Anthropic login.',
  'google_oauth.json': 'Google OAuth session. Re-run the Google login.',
  'anthropic-key': 'Anthropic API key. Re-enter it.',
};

/**
 * Generic credential-looking basenames, applied to TOP-LEVEL files of a home
 * (and to everything under `auth/` in the config home). Deeper files are
 * content (skills, templates, docs) where words like "token" are prose.
 */
const SECRET_BASENAME_PATTERN =
  /(credential|secret|oauth|password|\.pem$|\.key$|^id_(rsa|ed25519))/i;

/** Reserved by the local resource governor, queue and warm runner (T15423). */
export const GLOBAL_RUN_DIRECTORY = 'run';

/** A differently cased name is local only on a volume where it aliases run/ (T15423). */
export function isGlobalRunPath(root: string, relPath: string): boolean {
  const first = relPath.split('/', 1)[0];
  if (first === GLOBAL_RUN_DIRECTORY) return true;
  if (first?.toLowerCase() !== GLOBAL_RUN_DIRECTORY) return false;
  // Probe inside this root only. Its parent may be on a different volume.
  // With no evidence (e.g. a new home), reserve case variants as well.
  for (const name of [first, GLOBAL_RUN_DIRECTORY, PRIMARY_STORE_BASENAME]) {
    const probe = name.replace(/[a-zA-Z]/, (c) =>
      c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase(),
    );
    if (name === probe) continue;
    const a = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
    if (!a) continue;
    const b = fs.lstatSync(path.join(root, probe), { throwIfNoEntry: false });
    return a.dev === b?.dev && a.ino === b.ino;
  }
  return true;
}

/** Walk rules for the global CLEO home. */
export const GLOBAL_HOME_RULES: SectionRules = {
  excludedDirs: {
    [GLOBAL_RUN_DIRECTORY]: 'machine-local jobs, queue, supervisor and warm runner state',
    worktrees: 'agent git worktrees (recreated per machine)',
    'side-files':
      'copies of files agents wrote, kept by the side-file hook; they never leave this computer (T16690)',
    evidence:
      'evidence of tasks that is no text; it never leaves this computer, its texts are on the tasks (T16581)',
    'verification-archives': 'archived verification runs (regenerable history, large)',
    _archive: 'archive of superseded state',
    logs: 'logs (machine-local)',
    backups: 'local snapshots (regenerable)',
    '.backups': 'local snapshots (regenerable)',
    locks: 'lock directory (machine-local runtime state)',
    cache: 'cache (regenerable)',
    keys: 'keys of this machine (evidence cache key); never exported, even encrypted (T16873)',
    '.cleanup-*': 'upgrade cleanup markers (machine-local)',
    '.cleo-import-*': 'in-progress import staging',
  },
  excludedDirNamesAnywhere: {
    node_modules: 'dependency install (regenerable)',
    __pycache__: 'Python bytecode cache (regenerable)',
  },
  excludedFiles: {
    // Device-bound (T12326): restoring it would overwrite the target's key and
    // break every credential already stored there. Credentials move by being
    // re-sealed under the bundle passphrase instead.
    'machine-key':
      'device-bound machine key; never exported, even encrypted (restoring it would break credentials already on the target). Credentials encrypted with it need re-entry or the T12326 credential transfer',
    // Device-local by contract (cleo-nexus device contract §2.2, T12867): the
    // Nexus device credential and private keys, sealed under the machine key.
    // A copy on another machine is useless there and a live credential here.
    // Its temp files (`.nexus-device.json.<hex>.tmp`) fall under the `.tmp`
    // suffix rule above.
    'nexus-device.json':
      'Nexus device credential and device keys; device-local, never exported, even encrypted. Run `cleo login nexus` on the target machine to enrol it as its own device',
    // Machine-local cloud vault bookkeeping (T12336): which snapshot each local
    // store last synced, and the signer trust this machine learned.
    'nexus-vault.json':
      'cloud vault state; machine-local (which snapshot each store on this machine last synced)',
    // The refresh token changes at each use: a second copy ends the login of the first (T16873).
    'nexus-harness-tokens.json':
      'login of the agent directory; never exported, even encrypted. Run `cleo agents login` on the target machine',
    'gateway.token':
      'token of the local CLEO daemon; never exported, even encrypted. The daemon writes a new one',
  },
  secretRemedy: (relPath) => {
    const explicit = GLOBAL_SECRETS[relPath];
    if (explicit !== undefined) return explicit;
    return !relPath.includes('/') && SECRET_BASENAME_PATTERN.test(relPath)
      ? `Credential-like file "${relPath}". Recreate it on the target machine.`
      : namedLoginRemedy(relPath);
  },
};

/** Walk rules for the config home (`$XDG_CONFIG_HOME/cleo`). */
export const CONFIG_HOME_RULES: SectionRules = {
  excludedDirs: {},
  excludedDirNamesAnywhere: {
    node_modules: 'dependency install (regenerable)',
    __pycache__: 'Python bytecode cache (regenerable)',
  },
  secretRemedy: (relPath) =>
    relPath.startsWith('auth/') || (!relPath.includes('/') && SECRET_BASENAME_PATTERN.test(relPath))
      ? `Provider authentication material "${relPath}". Re-run the provider login.`
      : namedLoginRemedy(relPath),
};

// ---------------------------------------------------------------------------
// Files whose content is a login (T16873)
// ---------------------------------------------------------------------------

/** What a bundle says about a file that is a login by its content. */
export const LOGIN_TEXT_REMEDY =
  'File that looks like a login by its content and is in no rule. Put it back by hand on the target machine.';

/** Files a restore cannot do without: one that holds a login stops the copy instead of staying out. */
export const NEEDED_FOR_RESTORE: ReadonlySet<string> = new Set([
  'config.json',
  'project.json',
  'project-id',
  'project-info.json',
  'project-context.json',
]);

/** Login files are small; a larger file is not read for this check. */
const LOGIN_FILE_MAX_BYTES = 64 * 1024;

/** Folders of document texts, named by their hash. A document may show what a login looks like. */
const DOCUMENT_TEXT_DIRS = /^(attachments|blobs)\//;

/**
 * Whether the content of a file is a login, as far as CLEO can tell ({@link holdsLogin}): a help, no
 * guarantee. It does not judge a file over 64 KB, nor document texts, which may show what a login
 * looks like.
 *
 * @param abs - The file to read.
 * @param relPath - Its path in the section.
 * @returns `true` when it holds one; what it holds is never returned.
 * @task T16873
 */
export function isLoginByContent(abs: string, relPath: string): boolean {
  if (DOCUMENT_TEXT_DIRS.test(relPath)) return false;
  try {
    const { size } = fs.lstatSync(abs);
    return (
      size > 0 &&
      size <= LOGIN_FILE_MAX_BYTES &&
      holdsLogin(fs.readFileSync(abs, 'utf8'), path.posix.basename(relPath))
    );
  } catch {
    return false; // gone or unreadable: the copy of it fails by name
  }
}

/**
 * What a walk found, by file and its times: one push walks a root several times. The change time is
 * part of the key, which no program can set back. An export judges the bytes it copied once more.
 */
const judged = new Map<string, boolean>();

function looksLikeLogin(abs: string, relPath: string): boolean {
  const stat = fs.lstatSync(abs, { throwIfNoEntry: false, bigint: true });
  if (!stat) return false;
  const key = [abs, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('\n');
  let login = judged.get(key);
  if (login === undefined) {
    login = isLoginByContent(abs, relPath);
    judged.set(key, login);
  }
  return login;
}

/**
 * Whether a file of a snapshot is a login that a restore holds back: one a rule names, or one by its
 * content, unless a restore needs the file.
 *
 * @param abs - The unpacked file.
 * @param relPath - Its path in the section.
 * @param rules - Walk rules of the section.
 * @task T16873
 */
export const isHeldBackLogin = (abs: string, relPath: string, rules: SectionRules): boolean =>
  rules.secretRemedy(relPath) !== null ||
  (!NEEDED_FOR_RESTORE.has(relPath) && isLoginByContent(abs, relPath));

/**
 * The login files of a scan that lie where CLEO keeps none (T16873): an `.env` in a copied
 * checkout, or a file whose content is a login.
 *
 * @param scan - The scan.
 * @returns `all` of them; `byContent`, those no rule names; and `needed`, those of `byContent` that
 *   a restore cannot do without. Paths only.
 * @task T16873
 */
export function strayLogins(scan: SectionScan): {
  all: string[];
  byContent: string[];
  needed: string[];
} {
  const paths = (...remedies: string[]) =>
    scan.secrets.filter((s) => remedies.includes(s.remedy)).map((s) => s.relPath);
  const byContent = paths(LOGIN_TEXT_REMEDY);
  return {
    all: paths(LOGIN_FILE_REMEDY, LOGIN_TEXT_REMEDY),
    byContent,
    needed: byContent.filter((relPath) => NEEDED_FOR_RESTORE.has(relPath)),
  };
}

// ---------------------------------------------------------------------------
// Walk
// ---------------------------------------------------------------------------

/** Classified contents of one root. */
export interface SectionScan {
  /** SQLite files (relative paths). */
  sqlite: string[];
  /** Regular non-secret files (relative paths). */
  files: string[];
  /** Secret files with their remedies. */
  secrets: Array<{ relPath: string; remedy: string }>;
  /** Symlinks whose targets stay inside the root. */
  symlinks: PortableSymlinkEntry[];
  /** Exclusions with sizes. */
  excluded: PortableExclusion[];
}

/** Maximum entries measured under one excluded directory before reporting a lower bound. */
const EXCLUSION_MEASURE_BUDGET = 200_000;

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

/**
 * True when a file starts with the SQLite header.
 *
 * @param absPath - File to test.
 * @returns Whether the file is a SQLite database.
 */
export function isSqliteFile(absPath: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(absPath, 'r');
    const header = Buffer.alloc(16);
    const read = fs.readSync(fd, header, 0, 16, 0);
    return read === 16 && header.equals(SQLITE_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * Measure bytes and files under a directory, stopping at a budget.
 *
 * @param absDir - Directory to measure (symlinks are not followed).
 * @param budget - Entries read at most.
 * @returns Totals and whether the walk completed.
 */
export function measureDir(
  absDir: string,
  budget: number = EXCLUSION_MEASURE_BUDGET,
): {
  bytes: number;
  fileCount: number;
  complete: boolean;
} {
  let bytes = 0;
  let fileCount = 0;
  let visited = 0;
  const stack = [absDir];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > budget) return { bytes, fileCount, complete: false };
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(abs);
      } else if (entry.isFile()) {
        try {
          bytes += fs.lstatSync(abs).size;
          fileCount += 1;
        } catch {
          // vanished mid-walk
        }
      }
    }
  }
  return { bytes, fileCount, complete: true };
}

function matchExcludedFile(relPath: string, rules: SectionRules): string | null {
  const files = rules.excludedFiles ?? {};
  const exact = files[relPath];
  if (exact !== undefined) return exact;
  for (const [key, reason] of Object.entries(files)) {
    if (key.startsWith('*') && relPath.endsWith(key.slice(1))) return reason;
  }
  return null;
}

function matchExcludedDir(relPath: string, name: string, rules: SectionRules): string | null {
  const anywhere = rules.excludedDirNamesAnywhere[name];
  if (anywhere !== undefined) return anywhere;
  for (const [key, reason] of Object.entries(rules.excludedDirs)) {
    if (key.endsWith('*') ? relPath.startsWith(key.slice(0, -1)) : relPath === key) return reason;
  }
  return null;
}

/**
 * Whether the walk of a root leaves a path out, by its name alone: an excluded folder, a sidecar or
 * never-exported file, or a secret.
 *
 * @param relPath - Path relative to the root.
 * @param rules - Section rules.
 * @returns `true` when no export with these rules carries a file at that path.
 * @task T16798
 */
export function leftOutByRules(relPath: string, rules: SectionRules): boolean {
  const parts = relPath.split('/');
  const name = parts.pop() ?? '';
  return (
    parts.some(
      (dir, i) => matchExcludedDir(parts.slice(0, i + 1).join('/'), dir, rules) !== null,
    ) ||
    EXCLUDED_FILE_SUFFIXES.some(([suffix]) => name.endsWith(suffix)) ||
    matchExcludedFile(relPath, rules) !== null ||
    rules.secretRemedy(relPath) !== null
  );
}

/** Record a symlink: kept when its target stays inside the root, else excluded. */
function classifySymlink(scan: SectionScan, root: string, relPath: string, abs: string): void {
  let target = '<unreadable>';
  try {
    target = fs.readlinkSync(abs);
  } catch {
    // keep placeholder
  }
  const resolved = path.resolve(path.dirname(abs), target);
  const inside = resolved === root || resolved.startsWith(`${root}${path.sep}`);
  if (!path.isAbsolute(target) && inside) {
    scan.symlinks.push({ relPath, target });
    return;
  }
  scan.excluded.push({
    relPath,
    reason: `symlink -> ${target} (points outside the root; not followed — recreate it on the target if needed)`,
    bytes: 0,
    fileCount: 0,
    sizeComplete: true,
  });
}

/** Record one regular file: excluded sidecar, secret, SQLite, or plain file. */
function classifyFile(
  scan: SectionScan,
  rules: SectionRules,
  relPath: string,
  name: string,
  abs: string,
): void {
  const suffix = EXCLUDED_FILE_SUFFIXES.find(([s]) => name.endsWith(s));
  if (suffix !== undefined) {
    let size = 0;
    try {
      size = fs.lstatSync(abs).size;
    } catch {
      // vanished
    }
    scan.excluded.push({
      relPath,
      reason: suffix[1],
      bytes: size,
      fileCount: 1,
      sizeComplete: true,
    });
    return;
  }
  const never = matchExcludedFile(relPath, rules);
  if (never !== null) {
    let size = 0;
    try {
      size = fs.lstatSync(abs).size;
    } catch {
      // vanished
    }
    scan.excluded.push({ relPath, reason: never, bytes: size, fileCount: 1, sizeComplete: true });
    return;
  }
  const remedy = rules.secretRemedy(relPath);
  if (remedy !== null) scan.secrets.push({ relPath, remedy });
  else if (isSqliteFile(abs)) scan.sqlite.push(relPath);
  else if (looksLikeLogin(abs, relPath)) scan.secrets.push({ relPath, remedy: LOGIN_TEXT_REMEDY });
  else scan.files.push(relPath);
}

/**
 * Walk one root and classify every entry. Symlinks are never followed; an
 * in-root relative symlink is recorded for recreation, any other symlink is
 * reported as an exclusion so nothing leaves the root silently.
 *
 * @param root - Absolute root directory.
 * @param rules - Section rules.
 * @param skipAbsolute - Absolute paths to ignore entirely (e.g. the export's own staging dir).
 * @returns The classified scan.
 */
export function scanSection(
  root: string,
  rules: SectionRules,
  skipAbsolute: ReadonlySet<string> = new Set(),
): SectionScan {
  const scan: SectionScan = { sqlite: [], files: [], secrets: [], symlinks: [], excluded: [] };
  const stack: string[] = [''];
  while (stack.length > 0) {
    const relDir = stack.pop() as string;
    const absDir = relDir === '' ? root : path.join(root, relDir);
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relPath = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      const abs = path.join(root, relPath);
      if (skipAbsolute.has(abs)) continue;
      // This directory can change between any two syscalls. Do not measure it
      // or follow a replacement link. Project and nested run paths are data.
      const runner = rules.excludedDirs[GLOBAL_RUN_DIRECTORY];
      if (runner && !relDir && isGlobalRunPath(root, relPath)) {
        scan.excluded.push({
          relPath,
          reason: runner,
          bytes: 0,
          fileCount: 0,
          sizeComplete: false,
        });
        continue;
      }
      if (entry.isSymbolicLink()) {
        classifySymlink(scan, root, relPath, abs);
      } else if (entry.isDirectory()) {
        const reason = matchExcludedDir(relPath, entry.name, rules);
        if (reason === null) {
          stack.push(relPath);
          continue;
        }
        const m = measureDir(abs);
        scan.excluded.push({
          relPath,
          reason,
          bytes: m.bytes,
          fileCount: m.fileCount,
          sizeComplete: m.complete,
        });
      } else if (entry.isFile()) {
        classifyFile(scan, rules, relPath, entry.name, abs);
      } else {
        scan.excluded.push({
          relPath,
          reason: 'not a regular file (socket/fifo/device)',
          bytes: 0,
          fileCount: 0,
          sizeComplete: true,
        });
      }
    }
  }
  scan.sqlite.sort();
  scan.files.sort();
  return scan;
}

// ---------------------------------------------------------------------------
// SQLite helpers
// ---------------------------------------------------------------------------

/**
 * Snapshot a SQLite database with `VACUUM INTO` over a READ-ONLY connection.
 *
 * VACUUM INTO runs inside one read transaction, so the snapshot is
 * consistent even while other processes write through WAL. The source is
 * never checkpointed or otherwise modified.
 *
 * @param srcPath - Source database.
 * @param destPath - Snapshot path (must not exist).
 * @throws {Error} When the source cannot be opened or read.
 */
export function vacuumSnapshot(srcPath: string, destPath: string): void {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const db = new DatabaseSync(srcPath, { readOnly: true });
  try {
    applyPerfPragmas(db, { enableWal: false });
    db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
}

/**
 * Count rows in every ordinary table of a database.
 *
 * Virtual tables are reported as uncounted (their rows live in shadow tables,
 * which are counted); any other failure is reported with its message rather
 * than swallowed.
 *
 * @param dbPath - Database to count.
 * @returns Counts and uncountable tables.
 */
export function countRows(dbPath: string): {
  rowCounts: Record<string, number>;
  uncountedTables: Record<string, string>;
} {
  const rowCounts: Record<string, number> = {};
  const uncountedTables: Record<string, string> = {};
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    applyPerfPragmas(db, { enableWal: false });
    const tables = db
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string; sql: string | null }>;
    for (const t of tables) {
      if ((t.sql ?? '').toUpperCase().startsWith('CREATE VIRTUAL TABLE')) {
        uncountedTables[t.name] = 'virtual table (rows counted in its shadow tables)';
        continue;
      }
      try {
        const row = db
          .prepare(`SELECT COUNT(*) AS cnt FROM "${t.name.replace(/"/g, '""')}"`)
          .get() as { cnt: number } | undefined;
        rowCounts[t.name] = Number(row?.cnt ?? 0);
      } catch (err) {
        uncountedTables[t.name] = err instanceof Error ? err.message : String(err);
      }
    }
  } finally {
    db.close();
  }
  return { rowCounts, uncountedTables };
}

/**
 * Run `PRAGMA integrity_check` on a database.
 *
 * @param dbPath - Database to check.
 * @returns `ok` or the first reported problem.
 */
export function integrityCheck(dbPath: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('PRAGMA integrity_check').get() as
      | { integrity_check: string }
      | undefined;
    return row?.integrity_check ?? 'no result';
  } finally {
    db.close();
  }
}

/** Tables surfaced as "key counts" in results when present. */
export const KEY_COUNT_TABLES: readonly string[] = [
  'tasks_tasks',
  'tasks_sessions',
  'brain_observations',
  'brain_decisions',
  'brain_learnings',
  'brain_patterns',
  'conduit_messages',
  'nexus_project_registry',
  'nexus_nodes',
];

/**
 * Legacy (pre-E6) table → consolidated table in `cleo.db`, for detecting data
 * that exists only in legacy files.
 */
export const LEGACY_TABLE_MAP: Readonly<Record<string, string>> = {
  tasks: 'tasks_tasks',
  sessions: 'tasks_sessions',
  brain_observations: 'brain_observations',
  brain_decisions: 'brain_decisions',
  brain_learnings: 'brain_learnings',
  brain_patterns: 'brain_patterns',
};

/**
 * Select the key-table subset of a row-count map.
 *
 * @param rowCounts - Full counts.
 * @returns Counts for the key tables that exist.
 */
export function pickKeyCounts(rowCounts: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of KEY_COUNT_TABLES) {
    const v = rowCounts[t];
    if (v !== undefined) out[t] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Credential columns (ADR-093 `portable-secret`) and memory tables
// ---------------------------------------------------------------------------

/**
 * Credential-bearing columns, by table, that an UNENCRYPTED bundle clears.
 * Found by auditing the live project and global stores for secret-, token-,
 * password- and key-bearing columns (usage counters such as `tokens_used`
 * are not credentials). The rows are kept; only these values are cleared.
 *
 * Interim list: the table classification registry (T12332) is the intended
 * long-term source for the `portable-secret` class.
 */
export const CREDENTIAL_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  // project scope
  agent_credentials: ['api_key_encrypted'],
  tasks_agent_credentials: ['api_key_encrypted'],
  sessions: ['owner_auth_token'],
  tasks_sessions: ['owner_auth_token'],
  playbook_approvals: ['token'],
  tasks_playbook_approvals: ['token'],
  // global scope
  accounts: ['secret_enc', 'refresh_enc'],
  agent_registry_accounts: ['access_token', 'refresh_token', 'id_token', 'password'],
  agent_registry_agents: ['webhook_secret', 'api_key_hash', 'api_key_encrypted'],
  agent_registry_sessions: ['token'],
  agent_registry_users: ['password_hash'],
  service_configs: ['client_secret_enc'],
  service_connections: ['credentials_enc'],
};

/** What losing each credential table's secrets costs on the target machine. */
const CREDENTIAL_REMEDIES: Readonly<Record<string, string>> = {
  agent_credentials: 'Stored agent API keys: re-issue or re-enter them.',
  tasks_agent_credentials: 'Stored agent API keys: re-issue or re-enter them.',
  sessions: 'Session owner tokens: start a new session (`cleo session start`) to own work again.',
  tasks_sessions:
    'Session owner tokens: start a new session (`cleo session start`) to own work again.',
  playbook_approvals:
    'Pending HITL resume tokens: re-run the paused playbook step to mint new ones.',
  tasks_playbook_approvals:
    'Pending HITL resume tokens: re-run the paused playbook step to mint new ones.',
  accounts: 'Stored account secrets: re-enter them.',
  agent_registry_accounts: 'Provider OAuth tokens / passwords: sign in again.',
  agent_registry_agents: 'Agent API keys and webhook secrets: re-issue agent keys.',
  agent_registry_sessions: 'Agent registry sessions: sign in again.',
  agent_registry_users: 'Registry user passwords: reset them.',
  service_configs: 'Service client secrets: re-enter them.',
  service_connections: 'Service connection credentials: reconnect the services.',
};

/**
 * What losing one credential table's secrets costs, as re-entry advice.
 *
 * @param table - Table name.
 * @returns The remedy text (a generic one for a table without its own).
 * @task T12336
 */
export function credentialRemedy(table: string): string {
  return CREDENTIAL_REMEDIES[table] ?? 'Re-enter the credentials.';
}

/** Memory (ADR-093 `portable`) tables whose counts are disclosed on export. */
export const MEMORY_TABLES: readonly string[] = [
  'brain_observations',
  'brain_decisions',
  'brain_learnings',
  'brain_patterns',
  'brain_sticky_notes',
];

/** One table's cleared credential columns. */
export interface CredentialRedaction {
  /** Table. */
  table: string;
  /** Columns cleared. */
  columns: string[];
  /** Rows that held a non-empty credential value. */
  rows: number;
  /** Remedy text. */
  remedy: string;
}

/**
 * Clear credential columns in a SNAPSHOT (never a live store), then rebuild
 * the file with `secure_delete` + `VACUUM` so the old values are not left in
 * free pages. Rows are kept, so row counts are unchanged.
 *
 * @param snapshotPath - A VACUUM snapshot owned by the export staging area.
 * @returns Per-table redactions (tables with no credential values are omitted).
 * @throws {Error} When a credential column cannot be cleared; the caller must
 *   not ship the snapshot.
 */
export function redactCredentials(snapshotPath: string): CredentialRedaction[] {
  return clearSnapshotColumns(snapshotPath, CREDENTIAL_COLUMNS);
}

/**
 * This device's change-journal tables and their JSON images, each an object
 * keyed by column (a capture's U image maps a column to `[before, after]`).
 * Capture and undo images hold the row's local values, secret columns
 * included (T12535).
 */
const JOURNAL_IMAGES: Readonly<Record<string, readonly string[]>> = {
  _sync_capture: ['img'],
  _sync_quarantine: ['img'],
  _sync_undo: ['before_full', 'after_full'],
  _sync_row_undo: ['values_json'],
};

/**
 * Remove the given secret columns from the change-journal images of a
 * SNAPSHOT (never a live store), as {@link redactCredentials} clears them in
 * the rows: an unencrypted bundle that leaves the machine must not carry a
 * deleted session or approval token in an undo image (T12535). The journal
 * rows stay, so a store moved through the bundle still reconciles its unsent
 * changes; reconcile never reads a secret column from an image (secret
 * columns are left out of every field comparison). An image of such a table
 * that is not valid JSON is replaced whole (NULL, or `{}` in a NOT NULL
 * column), never shipped as written (T13817). Then `secure_delete` +
 * `VACUUM`.
 *
 * @param snapshotPath - A VACUUM snapshot owned by the export staging area.
 * @param columns - Table to secret column names.
 * @returns Image values rewritten.
 * @throws {Error} When an image cannot be rewritten; the caller must not ship the snapshot.
 * @task T12535
 */
export function redactJournalSecrets(
  snapshotPath: string,
  columns: Readonly<Record<string, readonly string[]>> = CREDENTIAL_COLUMNS,
): number {
  let rewritten = 0;
  const db = new DatabaseSync(snapshotPath); // schema-guard-exempt: a snapshot copy this step owns; journal redaction is DML only
  try {
    db.exec('PRAGMA secure_delete = ON');
    inSnapshotWriteBracket(db, () => {
      for (const [journal, images] of Object.entries(JOURNAL_IMAGES)) {
        const present = new Map(
          (
            db.prepare('SELECT name, "notnull" FROM pragma_table_info(?)').all(journal) as Array<{
              name: string;
              notnull: number;
            }>
          ).map((c) => [c.name, c.notnull === 1]),
        );
        for (const image of images.filter((c) => present.has(c))) {
          // An image that is not JSON cannot be redacted key by key: it ships
          // as no values at all (T13817), never as written.
          const empty = present.get(image) ? "'{}'" : 'NULL';
          for (const [table, cols] of Object.entries(columns)) {
            const paths = cols.map((c) => `'$."${c.replace(/"/g, '""')}"'`).join(', ');
            rewritten += Number(
              db
                .prepare(
                  `UPDATE "${journal}" SET "${image}" = CASE WHEN json_valid("${image}") ` +
                    `THEN json_remove("${image}", ${paths}) ELSE ${empty} END ` +
                    `WHERE tbl = ? AND "${image}" IS NOT NULL AND (NOT json_valid("${image}") ` +
                    `OR json_remove("${image}", ${paths}) IS NOT "${image}")`,
                )
                .run(table).changes,
            );
          }
        }
      }
    });
    if (rewritten > 0) db.exec('VACUUM');
  } finally {
    db.close();
  }
  return rewritten;
}

/**
 * Clear the given columns in a SNAPSHOT (never a live store), as
 * {@link redactCredentials} does for the credential columns: NULL (or `''`
 * when NOT NULL, or a per-row `redacted:<rowid>` when NOT NULL and UNIQUE),
 * then `secure_delete` + `VACUUM`. Rows are kept.
 *
 * @param snapshotPath - A VACUUM snapshot owned by the export staging area.
 * @param columns - Table to column names; absent tables and columns are skipped.
 * @returns Per-table clearings (tables with no values are omitted).
 * @throws {Error} When a column cannot be cleared; the caller must not ship the snapshot.
 * @task T13007
 */
export function clearSnapshotColumns(
  snapshotPath: string,
  columns: Readonly<Record<string, readonly string[]>>,
): CredentialRedaction[] {
  const out: CredentialRedaction[] = [];
  const db = new DatabaseSync(snapshotPath); // schema-guard-exempt: a snapshot copy this step owns; credential redaction is DML only
  try {
    db.exec('PRAGMA secure_delete = ON');
    inSnapshotWriteBracket(db, () => clearColumnsIn(db, columns, out));
    if (out.length > 0) db.exec('VACUUM');
  } finally {
    db.close();
  }
  return out;
}

/**
 * Run a snapshot rewrite in one transaction with the snapshot's own capture and
 * side-effect triggers suspended, when it has them (T13042). A snapshot of a
 * store with sync capture on still carries its capture triggers: a clearing
 * UPDATE would otherwise journal each cleared value into the snapshot's own
 * `_sync_capture` (strip columns are captured whole), undoing the clearing
 * inside the bundle.
 */
function inSnapshotWriteBracket(db: _DatabaseSyncType, fn: () => void): void {
  const suspendable =
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(TRIGGER_SUSPEND_TABLE) !== undefined;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (suspendable) withTriggersSuspended(db, ['capture', 'side-effect'], 'forward', fn);
    else fn();
    db.exec('COMMIT');
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

/** Prefix of the per-row placeholder a cleared NOT NULL UNIQUE column takes (`redacted:<rowid>`). */
export const REDACTED_PREFIX = 'redacted:';

/** Columns of `table` covered alone by a UNIQUE index (or a single-column UNIQUE constraint). */
function uniqueColumns(db: _DatabaseSyncType, table: string): Set<string> {
  const out = new Set<string>();
  const indexes = db.prepare(`PRAGMA index_list("${table}")`).all() as Array<{
    name: string;
    unique: number;
  }>;
  for (const ix of indexes.filter((i) => i.unique === 1)) {
    const cols = db.prepare(`PRAGMA index_info("${ix.name}")`).all() as Array<{ name: string }>;
    if (cols.length === 1 && cols[0]) out.add(cols[0].name);
  }
  return out;
}

/** The clearing loop of {@link clearSnapshotColumns}, inside its write bracket. */
function clearColumnsIn(
  db: _DatabaseSyncType,
  columns: Readonly<Record<string, readonly string[]>>,
  out: CredentialRedaction[],
): void {
  for (const [table, wanted] of Object.entries(columns)) {
    const present = (
      db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{
        name: string;
        notnull: number;
      }>
    ).filter((c) => wanted.includes(c.name));
    if (present.length === 0) continue;
    const cond = present
      .map(
        (c) =>
          `("${c.name}" IS NOT NULL AND "${c.name}" <> '' AND "${c.name}" IS NOT ('${REDACTED_PREFIX}' || rowid))`,
      )
      .join(' OR ');
    const rows = Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${cond}`).get() as { n: number }).n,
    );
    if (rows === 0) continue;
    // A NOT NULL UNIQUE column (an approval's resume token) cannot take one
    // shared '' in every row: each row gets its own placeholder (T13817).
    const unique = uniqueColumns(db, table);
    const cleared = (c: { name: string; notnull: number }): string =>
      unique.has(c.name) ? `'${REDACTED_PREFIX}' || rowid` : c.notnull ? "''" : 'NULL';
    const assignments = present.map((c) => `"${c.name}" = ${cleared(c)}`).join(', ');
    db.exec(`UPDATE "${table}" SET ${assignments} WHERE ${cond}`);
    const left = Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${cond}`).get() as { n: number }).n,
    );
    if (left !== 0)
      // @sync-invariant none:local-only checks the redaction of a snapshot copy this export owns; it never writes a synced store
      throw new Error(`credential columns of ${table} were not cleared (${left} rows remain)`);
    out.push({
      table,
      columns: present.map((c) => c.name),
      rows,
      remedy: credentialRemedy(table),
    });
  }
}

/** One table {@link clearSnapshotTables} emptied. */
export interface ClearedSnapshotTable {
  /** Table name. */
  table: string;
  /** Rows deleted. */
  rows: number;
}

/**
 * Empty the given tables in a SNAPSHOT (never a live store), with the
 * snapshot's capture and side-effect triggers suspended, then rebuild the file
 * with `secure_delete` + `VACUUM` so the deleted rows are not left in free
 * pages. The cloud vault empties this device's local-only change journal
 * (`_sync_capture`, `_sync_undo`, `_sync_frame`, `_sync_quarantine`), whose images hold values a
 * snapshot strips; a restore takes those tables from the live store (T13042).
 *
 * @param snapshotPath - A VACUUM snapshot owned by the export staging area.
 * @param tables - Tables to empty; absent tables are skipped.
 * @returns The tables that held rows, with the count deleted.
 * @throws {Error} When a table cannot be emptied; the caller must not ship the snapshot.
 * @task T13042
 */
export function clearSnapshotTables(
  snapshotPath: string,
  tables: readonly string[],
): ClearedSnapshotTable[] {
  const out: ClearedSnapshotTable[] = [];
  const db = new DatabaseSync(snapshotPath); // schema-guard-exempt: a snapshot copy this step owns; emptying local-only journal tables is DML only
  try {
    db.exec('PRAGMA secure_delete = ON');
    inSnapshotWriteBracket(db, () => {
      for (const table of tables) {
        const present =
          db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
          undefined;
        if (!present) continue;
        const count = () =>
          Number((db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n);
        const rows = count();
        if (rows === 0) continue;
        db.exec(`DELETE FROM "${table}"`);
        const left = count();
        if (left !== 0)
          // @sync-invariant none:local-only checks the emptying of a snapshot copy this export owns; it never writes a synced store
          throw new Error(`${table} was not emptied in the snapshot (${left} rows remain)`);
        out.push({ table, rows });
      }
    });
    if (out.length > 0) db.exec('VACUUM');
  } finally {
    db.close();
  }
  return out;
}

/** Journal tables whose rows name in `tbl` the table a kept value belongs to. */
const JOURNAL_VALUE_TABLES = [
  '_sync_capture',
  '_sync_undo',
  '_sync_row_undo',
  '_sync_quarantine',
  '_sync_op',
  '_sync_conflict',
];

/**
 * Take the {@link DEVICE_ONLY_TABLES} out of a SNAPSHOT (never a live store):
 * their rows, and what its journal still holds of them (T16694). The export
 * runs it on every database it carries, since an older copy of the store holds
 * the same rows as the live one.
 *
 * @param snapshotPath - A VACUUM snapshot owned by the export staging area.
 * @returns The tables that lost something, with the count of their rows changed.
 * @throws {Error} When rows cannot be removed; the caller must not ship the snapshot.
 * @task T16694
 */
export function clearDeviceOnlyTables(snapshotPath: string): ClearedSnapshotTable[] {
  const deviceOnly = Object.values(DEVICE_ONLY_TABLES).flat();
  const marks = deviceOnly.map(() => '?').join(', ');
  const out: ClearedSnapshotTable[] = [];
  const db = new DatabaseSync(snapshotPath); // schema-guard-exempt: a snapshot copy this step owns; removing device-only rows is DML only
  try {
    const present = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => String(r.name)),
    );
    const steps = [
      ...deviceOnly.map((table) => ({ table, where: '1', args: [] as string[], drop: true })),
      ...JOURNAL_VALUE_TABLES.map((table) => ({
        table,
        where: `tbl IN (${marks})`,
        args: deviceOnly,
        drop: true,
      })),
      // A received transaction stays, without these ops.
      {
        table: '_sync_inbox',
        where: `CASE WHEN json_valid(txn_json) THEN EXISTS (
          SELECT 1 FROM json_each(txn_json, '$.ops') e WHERE e.value ->> '$.t' IN (${marks})) END`,
        args: deviceOnly,
        drop: false,
      },
    ].filter(
      ({ table, where, args }) =>
        present.has(table) &&
        db.prepare(`SELECT 1 FROM "${table}" WHERE ${where} LIMIT 1`).get(...args) !== undefined,
    );
    if (steps.length === 0) return out;
    db.exec('PRAGMA secure_delete = ON');
    inSnapshotWriteBracket(db, () => {
      for (const { table, where, args, drop } of steps) {
        const r = drop
          ? db.prepare(`DELETE FROM "${table}" WHERE ${where}`).run(...args)
          : db
              .prepare(
                `UPDATE "${table}" SET txn_json = json_set(txn_json, '$.ops', json((
                   SELECT json_group_array(json(e.value)) FROM json_each(txn_json, '$.ops') e
                    WHERE e.value ->> '$.t' NOT IN (${marks})))) WHERE ${where}`,
              )
              .run(...args, ...args);
        out.push({ table, rows: Number(r.changes) });
      }
    });
    db.exec('VACUUM');
  } finally {
    db.close();
  }
  return out;
}

/** The rows of a snapshot table to keep: those whose `column` holds one of `values`. */
export interface SnapshotRowFilter {
  /** The column compared. */
  readonly column: string;
  /** The values kept. */
  readonly values: readonly string[];
}

/**
 * Delete from each table of a SNAPSHOT (never a live store) every row its
 * filter does not keep, the way {@link clearSnapshotTables} empties tables:
 * triggers suspended, then `secure_delete` + `VACUUM`. The cloud vault keeps
 * only a journal checkpoint's unresolved inbox rows (T12999).
 *
 * @param snapshotPath - A VACUUM snapshot owned by the export staging area.
 * @param keep - Per table, the rows kept; absent tables are skipped.
 * @returns The tables that lost rows, with the count deleted.
 * @task T12999
 */
export function keepSnapshotRows(
  snapshotPath: string,
  keep: Readonly<Record<string, SnapshotRowFilter>>,
): ClearedSnapshotTable[] {
  const out: ClearedSnapshotTable[] = [];
  const db = new DatabaseSync(snapshotPath); // schema-guard-exempt: a snapshot copy this step owns; pruning local-only journal rows is DML only
  try {
    db.exec('PRAGMA secure_delete = ON');
    inSnapshotWriteBracket(db, () => {
      for (const [table, f] of Object.entries(keep)) {
        const present =
          db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
          undefined;
        if (!present) continue;
        const marks = f.values.map(() => '?').join(', ');
        const r = db
          .prepare(`DELETE FROM "${table}" WHERE "${f.column}" NOT IN (${marks})`)
          .run(...f.values);
        if (Number(r.changes) > 0) out.push({ table, rows: Number(r.changes) });
      }
    });
    if (out.length > 0) db.exec('VACUUM');
  } finally {
    db.close();
  }
  return out;
}

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------

/**
 * Stream a file through SHA-256.
 *
 * @param filePath - File to hash.
 * @returns Lowercase hex digest.
 */
export async function sha256File(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}
