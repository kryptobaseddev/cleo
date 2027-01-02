/**
 * Every login file that CLEO writes, and those of other programs, has a rule (T16873).
 *
 * The second half reads the sources of all packages: whoever adds a private file says in
 * {@link PRIVATE_WRITERS} what it is, and a new name of a login file needs a rule.
 *
 * @task T16873
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { holdsLogin, LOGIN_FILE_RULES, loginFileKind } from '../login-files.js';
import {
  CONFIG_HOME_RULES,
  GLOBAL_HOME_RULES,
  leftOutByRules,
  PROJECT_SECTION_RULES,
} from '../portable-bundle-scan.js';
import {
  CLEO_HOME_LOGINS,
  CLEO_PROJECT_LOGINS,
  LOGINS_BY_CONTENT,
  LOGINS_BY_NAME,
  NO_LOGINS,
} from './login-file-fixtures.js';

const PACKAGES = fileURLToPath(new URL('../../../../', import.meta.url));

/** Files of CLEO that can hold a login, by where they lie. */
const home = (...files: string[]) => ({ rules: GLOBAL_HOME_RULES, files });
const project = (...files: string[]) => ({ rules: PROJECT_SECTION_RULES, files });
const config = (...files: string[]) => ({ rules: CONFIG_HOME_RULES, files });

/**
 * Every source that writes a private file (mode 0600, or by a helper for secrets): the login files it
 * leaves, which a rule must cover, or in words why it leaves none in the CLEO home or `.cleo/`.
 */
const PRIVATE_WRITERS: Readonly<
  Record<string, string | { rules: typeof GLOBAL_HOME_RULES; files: string[] }>
> = {
  'adapters/src/orca-execution.ts': 'start script in a scratch folder, removed at its end',
  'adapters/src/providers/claude-code/lead-mcp.ts': 'MCP config in the temp folder of a spawn',
  'adapters/src/providers/claude-code/spawn.ts': 'settings in the temp folder of a spawn',
  'adapters/src/providers/shared/heavy-command-hook-delivery.ts': 'hook script, no secret',
  'adapters/src/providers/shared/signing-env.ts': 'the sign "1" that a child may start',
  'cleo/bin/warm-client.js': home('run/warm-1.token'),
  'cleo/src/cli/commands/auth/migrate-project-secrets.ts': project('config.json.pre-migration-bak'),
  'cleo/src/cli/commands/web.ts': home('studio-login.html', 'studio-login.html.4711.0a1b2c3d'),
  'cleo/src/cli/stop-dispatch-entry.ts': 'progress of a stop hook, no secret',
  'cleo/src/cli/warm/lifecycle.ts': home('run/warm-1.token', 'run/warm-1.json'),
  'cleo/src/cli/warm/server.ts': home('run/warm-1.token'),
  'core/src/cloud/auto-sync.ts': 'times of the last sync',
  'core/src/cloud/nexus-credentials.ts': home('nexus-credentials.json'),
  'core/src/cloud/nexus-device.ts': home('nexus-device.json', '.nexus-device.json.0a1b2c.tmp'),
  'core/src/cloud/nexus-harness-token.ts': home('nexus-harness-tokens.json'),
  'core/src/cloud/nexus-vault-state.ts': home('nexus-vault.json'),
  'core/src/config.ts': 'config.json itself: judged by its content, a login in it stops the copy',
  'core/src/config/registry.ts': 'config.json itself, as in config.ts',
  'core/src/crypto/credentials.ts': home('machine-key', '.machine-key.0a1b2c3d4e5f.tmp'),
  'core/src/decide/credentials.ts': home('decide-credentials.json'),
  'core/src/docs/docs-audit.ts': project('audit/.audit-secret', 'audit/.audit-secret.0a1b.tmp'),
  'core/src/gateway-client/token.ts': home(
    'gateway.token',
    'gateway.token.4711.0a1b2c3d',
    'studio.key',
    'studio.key.4711.0a1b2c3d',
  ),
  'core/src/git/hooks-install.ts': 'list of installed git hooks',
  'core/src/goal/copy.ts': 'goal texts in a scratch folder',
  'core/src/goal/start.ts': 'journal of goal starts',
  'core/src/harness/side-file-capture.ts': home('side-files/x/marks'),
  'core/src/harness/side-file-setting.ts': 'journal of a setting',
  'core/src/harness/side-file-take-in.ts': 'empty mark',
  'core/src/hooks/project-runner.ts': 'receipts of project hooks',
  'core/src/hooks/project-state.ts': 'which project hooks are on',
  'core/src/identity/cleo-identity.ts': project(
    'keys/cleo-identity.json',
    'keys/cleo-identity.json.0a1b.tmp',
  ),
  'core/src/identity/key-permissions.ts': 'sets modes, writes nothing',
  'core/src/llm/credential-writeback.ts': home(
    'anthropic-oauth.json',
    '.anthropic-oauth.json.0a1b.tmp',
  ),
  'core/src/llm/credentials.ts': home('anthropic-key'),
  'core/src/llm/global-config-migration.ts': config(
    'config.json.bak.2026-12-29T03-15-23-585Z',
    'config.json.bak.2026-12-29T03-15-23-585Z.1',
  ),
  'core/src/llm/legacy-flat-key-import.ts': home('anthropic-key.pre-e1-bak'),
  'core/src/llm/stable-device-id.ts': 'id of this device, no secret',
  'core/src/memory/pilot/akb-engine.ts': 'empty database file',
  'core/src/memory/pilot/akb-export.ts': 'memory texts',
  'core/src/nexus/verified-content.ts': 'hashes of source files',
  'core/src/onboarding/run-store.ts': 'refuses a record that holds a secret',
  'core/src/orchestrate/lead-records.ts': 'which lead runs, with a signed receipt and no key',
  'core/src/paths.ts': 'owner of a scratch folder',
  'core/src/resources/hook-footprint.ts': 'empty input of a measurement',
  'core/src/sentient/daemon-api.ts': 'config.json itself, as in config.ts',
  'core/src/sessions/lead-checkpoint.ts': 'state of a lead session',
  'core/src/sessions/owner-history.ts': 'hash of a git history',
  'core/src/sessions/owner-wait.ts': 'empty mark outside the CLEO home',
  'core/src/sessions/resume-intent.ts': 'cached answers of git and the store',
  'core/src/sessions/saved-copies.ts': 'copies of session texts',
  'core/src/spawn/branch-lock.ts': 'sets a mode on a git file',
  'core/src/store/backup-inspect.ts': 'database copy in a scratch folder',
  'core/src/store/file-utils.ts': home(
    '.backups/llm-credentials.json.1',
    '.llm-credentials.json.0a1b2c3d4e5f.tmp',
  ),
  'core/src/store/global-salt.ts': home('global-salt', '.global-salt.0a1b2c3d4e5f.tmp'),
  'core/src/store/portable-bundle.ts': 'sealed credentials in the staging folder of a bundle',
  'core/src/store/portable-import-report.ts': 'report of an import, paths only',
  'core/src/store/repair-store.ts': 'receipt of a repair',
  'core/src/store/restore-marker.ts': home('cleo.db.restoring'),
  'core/src/store/sqlite-backup.ts': home('backups/global-salt-20261229-031523'),
  'core/src/store/sync/replica-registry.ts': 'ids of replicas',
  'core/src/system/orchestrator.ts': 'name of the orchestrator',
  'core/src/tasks/gate-runner.ts': home('keys/evidence-cache.key'),
  'core/src/tasks/review-dispatch.ts': project('review-secrets/ses_1.secret'),
  'worktree/src/worktree-lock.ts': 'lock of a worktree',
};

/** Names in the sources that only sound like a login file. */
const SOUNDS_LIKE_ONE: Readonly<Record<string, string>> = {
  'auth-suppression.json': 'which login sources are switched off',
  'release-authorizations.json': 'who may release, no key',
  'sig.key': 'field of a signed message',
  'tokenizer.json': 'word list of a model',
  'tokenizer_config.json': 'word list of a model',
};

/** The program sources of every package, without comments. */
function sources(): Map<string, string> {
  const found = new Map<string, string>();
  for (const name of fs.readdirSync(PACKAGES))
    for (const dir of ['src', 'bin']) {
      const at = path.join(PACKAGES, name, dir);
      if (!fs.existsSync(at)) continue;
      for (const entry of fs.readdirSync(at, { recursive: true }).map(String)) {
        const rel = [name, dir, ...entry.split(path.sep)].join('/');
        if (
          !/\.(ts|mts|js|mjs|cjs)$/.test(rel) ||
          /\/(__tests__|__fixtures__|bench)\/|\.(test|spec|d|gen|generated)\.|generated\//.test(rel)
        )
          continue;
        const text = fs.readFileSync(path.join(at, entry), 'utf8');
        found.set(rel, text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''));
      }
    }
  return found;
}

describe('login files by name and content', () => {
  it.each([
    ['home', CLEO_HOME_LOGINS, GLOBAL_HOME_RULES],
    ['project', CLEO_PROJECT_LOGINS, PROJECT_SECTION_RULES],
  ] as const)('every login CLEO keeps in the %s is left out by its name', (_, files, rules) => {
    expect(Object.keys(files).filter((name) => !leftOutByRules(name, rules))).toEqual([]);
  });

  it('a name alone is enough, in every section and at any depth', () => {
    for (const rules of [GLOBAL_HOME_RULES, PROJECT_SECTION_RULES, CONFIG_HOME_RULES])
      for (const at of ['', 'copied/deep/'])
        expect(
          Object.keys(LOGINS_BY_NAME).filter((name) => !leftOutByRules(at + name, rules)),
        ).toEqual([]);
  });

  it('every rule is used by a name of these tests', () => {
    const names = [CLEO_HOME_LOGINS, CLEO_PROJECT_LOGINS, LOGINS_BY_NAME].flatMap(Object.keys);
    expect(
      LOGIN_FILE_RULES.filter((rule) => !names.some((name) => rule.path.test(name))).map(
        (rule) => rule.why,
      ),
    ).toEqual([]);
  });

  it('content alone is enough where the name says nothing', () => {
    for (const [name, text] of Object.entries(LOGINS_BY_CONTENT)) {
      expect(loginFileKind(name), name).toBeNull();
      expect(holdsLogin(text, name), name).toBe(true);
    }
  });

  it('a bare word is a key by its start or its randomness, not a digest, an id or a path', () => {
    // Built here, so that no scanner takes them for real ones.
    for (const word of [
      ['sk', 'words-and-no-digits'].join('-'),
      ['ghp', 'wordsandnodigits'].join('_'),
      '0123456789abcdef'.repeat(4),
      'q8Zr2Lw9Xc4Vb7Nm1Kj5Hg3T',
      'q8zr2lw9xc4vb7nm1kj5hg3tp6',
    ])
      expect(holdsLogin(`${word}\n`, 'word'), word).toBe(true);
    expect(holdsLogin('0123456789abcdef'.repeat(4), 'state')).toBe(false);
  });

  it('what only looks like a login travels', () => {
    for (const [name, text] of Object.entries(NO_LOGINS)) {
      expect(leftOutByRules(`copied/${name}`, GLOBAL_HOME_RULES), name).toBe(false);
      expect(holdsLogin(text, name), name).toBe(false);
    }
  });
});

describe('no writer without a rule', () => {
  const all = sources();

  it('every source that writes a private file is listed, and a rule covers each login it leaves', () => {
    const writes =
      /\b(writeFile|writeFileSync|rename|renameSync|copyFile|copyFileSync|link|linkSync|open|openSync|appendFile|appendFileSync|createWriteStream|atomicWrite|atomicWriteJson|writeJsonFileAtomic|writeFileAtomic|createSecretFileExclusive|writePrivateFile)\(/;
    const isPrivate =
      /0o600|0o400|S_IRUSR|FILE_MODE|createSecretFileExclusive|writePrivateFile|LEGACY_FLAT_KEY/;
    const found = [...all].filter(([, text]) => writes.test(text) && isPrivate.test(text));
    // A new one: add it to PRIVATE_WRITERS, and when it holds a login, a rule to login-files.ts.
    expect(found.map(([name]) => name).sort()).toEqual(Object.keys(PRIVATE_WRITERS).sort());
    for (const [name, left] of Object.entries(PRIVATE_WRITERS))
      if (typeof left !== 'string')
        for (const file of left.files)
          expect(leftOutByRules(file, left.rules), `${file} of ${name}`).toBe(true);
  });

  it('every name of a login file in the sources has a rule', () => {
    const names = new Set<string>();
    const literal =
      /['"`/}]([\w.-]*(?:(?:credential|secret|oauth|token|password|passwd|auth|identity|api-?key)[\w-]*\.(?:json|txt|html)|[\w-]\.(?:key|token|pem|secret)))['"`]/gi;
    for (const text of all.values())
      for (const match of text.matchAll(literal)) names.add(match[1] ?? '');
    expect(names.size).toBeGreaterThan(10);
    expect(
      [...names].filter((name) => loginFileKind(name) === null).sort(),
      'add a rule to login-files.ts, or the name to SOUNDS_LIKE_ONE',
    ).toEqual(Object.keys(SOUNDS_LIKE_ONE).sort());
  });
});
