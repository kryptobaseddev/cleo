/**
 * Login files with invented content, for the tests of snapshots, bundles and restores (T16873).
 *
 * @task T16873
 */

import fs from 'node:fs';
import path from 'node:path';

/** What every fixture holds, and no copy may. */
export const LOGIN = 'LOGIN-VALUE-4c1d9e77a0b2';

const json = JSON.stringify({ tokens: { api: { accessToken: LOGIN } } });
const page = `<a href="http://127.0.0.1:1/login?key=${LOGIN}">Open</a>`;
const pem = (kind: string): string =>
  `-----BEGIN ${kind}PRIVATE KEY-----\n${LOGIN}\n-----END ${kind}PRIVATE KEY-----\n`;

/** Where CLEO itself puts a login in its home, its copies, renames and drafts included. */
export const CLEO_HOME_LOGINS: Readonly<Record<string, string>> = {
  'anthropic-key': LOGIN,
  'anthropic-key.pre-e1-bak': LOGIN,
  'anthropic-oauth.json': json,
  '.anthropic-oauth.json.0a1b2c3d4e5f.tmp': json,
  'config.json.bak.2026-12-29T03-15-23-585Z': json,
  'config.json.bak.2026-12-29T03-15-23-585Z.1': json,
  'config.json.corrupt-2026-12-29T03-15-23-585Z': `{"llm":{"apiKey":"${LOGIN}"`,
  'decide-credentials.json': json,
  'gateway.token': LOGIN,
  'gateway.token.4711.0a1b2c3d': LOGIN,
  'google_oauth.json': json,
  'keys/evidence-cache.key': LOGIN,
  'llm-credentials.json': json,
  '.backups/llm-credentials.json.1': json,
  // A push reads this one, so it is a valid store.
  'nexus-credentials.json': JSON.stringify({ version: 1, sessions: {}, accessToken: LOGIN }),
  'nexus-device.json': json,
  'nexus-harness-tokens.json': json,
  'run/warm-1.token': LOGIN,
  'studio.key': LOGIN,
  'studio.key.4711.0a1b2c3d': LOGIN,
  'studio-login.html': page,
  'studio-login.html.4711.0a1b2c3d': page,
};

/** Where CLEO itself puts a login in a project's `.cleo/`. */
export const CLEO_PROJECT_LOGINS: Readonly<Record<string, string>> = {
  'audit/.audit-secret': LOGIN,
  'config.json.pre-migration-bak': json,
  'config.json.corrupt-2026-12-29T03-15-23-585Z': json,
  'keys/cleo-identity.json': JSON.stringify({ sk: LOGIN, pk: 'public' }),
  'review-secrets/ses_1.secret': LOGIN,
};

/** Login files that only their name gives away, as a copied checkout or home holds them. */
export const LOGINS_BY_NAME: Readonly<Record<string, string>> = Object.fromEntries(
  [
    '.env',
    '.env.local',
    'prod.env',
    '.git-credentials',
    '.credentials.json',
    'credentials',
    'credentials.csv',
    'credentials.json.bak',
    '.aws/credentials',
    '.docker/config.json',
    '.kube/config',
    '.netrc',
    '.pgpass',
    '.vault-token',
    'cookies.txt',
    'auth.json',
    'service-account.json',
    'id_rsa',
    'id_ed25519',
    'id_ecdsa.old',
    'store.p12',
    'old.token',
    'anthropic-key-old',
    'machine-key',
    'global-salt.1',
    'studio-login.html',
    'nexus-harness-tokens.json.bak',
    'home/keys/evidence-cache.key',
    '.cleo/keys/cleo-identity.json',
    '.cleo/audit/.audit-secret',
    '.cleo/config.json.old',
    '.cleo/review-secrets/ses_2.secret',
  ].map((name) => [name, `plain words around ${LOGIN}\n`]),
);

/** Login files that only their content gives away. */
export const LOGINS_BY_CONTENT: Readonly<Record<string, string>> = {
  'bare-word': `${LOGIN}\n`,
  'cloud-robot.json': JSON.stringify({ type: 'robot', private_key: pem('') }),
  'key-with-spaces.json': JSON.stringify({ private_key: `${LOGIN} with a space` }),
  signer: pem(''),
  'signer-rsa.txt': `a note first\n${pem('RSA ')}`,
  'signer-ssh': pem('OPENSSH '),
  '.npmrc': `//registry.example/:_authToken=${LOGIN}\n`,
  '.pypirc': `[distutils]\nindex-servers =\n    pypi\n\n[pypi]\nusername = __token__\npassword = ${LOGIN}\n`,
  'aws.ini': `[default]\naws_access_key_id = X\naws_secret_access_key = ${LOGIN}\n`,
  'hosts.yml': `example.com:\n    users:\n        someone:\n            oauth_token: ${LOGIN}\n    user: someone\n`,
  'vars.sh': `# x\nexport API_KEY="${LOGIN}" # mine\n`,
  'settings.jsonc': `{\n  // mine\n  "apiKey": "${LOGIN}"\n}\n`,
};

/** Files that look like a login to a careless rule and must travel. */
export const NO_LOGINS: Readonly<Record<string, string>> = {
  '.env.example': 'API_TOKEN=\n',
  '.npmrc': 'save-exact=true\n',
  'config.json.example': '{"apiKey":"$NAME"}',
  'id_rsa.pub': 'ssh-rsa AAAAB3NzaC1yc2E someone\n',
  'global-salt.ts': 'export const SALT_BYTES = 32;\n',
  'credentials.md': 'How to sign in.\n',
  HEAD: '0123456789abcdef0123456789abcdef01234567\n',
  'bundle.sha256': `${'0123456789abcdef'.repeat(4)}\n`,
  'uuid.txt': '0198a1b2-0000-7000-8000-0000000000d3\n',
  'session.txt': 'ses_20270102125628_ab12cd\n',
  'when.txt': '2027-01-02T12:56:28.123Z\n',
  'where.txt': '/Users/Someone/Worktrees2/T16873-login-files/packages\n',
  'note.md': 'Set API_KEY=something-long-enough and go on.\n',
  'events.jsonl': '{"token":"claim-token-of-a-task"}\n{"token":"claim-token-of-a-task"}\n',
};

/** Writes `files` under `root`. */
export function plant(root: string, files: Readonly<Record<string, string>>): void {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o600 });
  }
}

/** Every file below `dir`: its relative path and its bytes as text. */
export function filesBelow(dir: string): Map<string, string> {
  return new Map(
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => path.join(f.parentPath, f.name))
      .map((f) => [path.relative(dir, f).split(path.sep).join('/'), fs.readFileSync(f, 'latin1')]),
  );
}
