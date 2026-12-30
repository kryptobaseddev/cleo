import { describe, expect, it } from 'vitest';
import {
  containsSecret,
  redact,
  redactCommand,
  redactJsonText,
  redactSecretFields,
  redactWithFlag,
  redactWrittenText,
} from '../redact.js';

describe('redact (superset of both prior credential scrubbers)', () => {
  it('redacts Anthropic API keys (sk-ant-…)', () => {
    const out = redact('The key is sk-ant-api03-AAABBBCCCDDDEEEFFFGGGHHH-xxx and that is it');
    expect(out).not.toContain('sk-ant-api03');
    expect(out).toContain('[REDACTED]');
  });

  it('redacts generic and OpenAI sk- keys', () => {
    expect(redact('sk-proj-abcdefghijklmnopqrstuvwxyz123')).toBe('[REDACTED]');
    expect(redact('token sk-abcdefghijklmnopqrstuvwxyz0123456789')).toContain('[REDACTED]');
  });

  it('redacts Slack bot tokens (xoxb-…) — coverage previously only on the plugin path', () => {
    const out = redact('slack: xoxb-1234-5678-abcdEFGHijklMNOP');
    expect(out).not.toContain('xoxb-1234');
    expect(out).toContain('[REDACTED]');
  });

  it('redacts GitHub tokens (ghp_/gho_/ghs_/ghu_/ghr_ and github_pat_)', () => {
    for (const token of [
      `ghp_${'A'.repeat(36)}`,
      `gho_${'b'.repeat(36)}`,
      `ghs_${'C1'.repeat(18)}`,
      `github_pat_${'D1'.repeat(11)}_${'e2'.repeat(29)}f`,
    ]) {
      const out = redact(`token ${token} end`);
      expect(out).not.toContain(token.slice(0, 8));
      expect(out).toContain('[REDACTED]');
    }
  });

  it('leaves github_pat_-prefixed snake_case identifiers alone', () => {
    for (const ident of [
      'github_pat_config_loader_value_for_tests',
      'const github_pat_rotation_policy_enabled_flag = true',
    ]) {
      expect(redact(ident)).toBe(ident);
    }
  });

  it('redacts Bearer tokens in Authorization headers', () => {
    expect(redact('Authorization: Bearer abc.def-ghi_jkl=')).toContain('[REDACTED]');
  });

  it('redacts JWTs', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.dummysignaturevalue';
    expect(redact(`token ${jwt}`)).not.toContain('eyJhbGci');
  });

  it('preserves the env var name and redacts only the value', () => {
    const out = redact('export ANTHROPIC_API_KEY=sk-ant-api03-XXXYYYZZZ123456789');
    expect(out).toContain('ANTHROPIC_API_KEY');
    expect(out).toContain('[REDACTED]');
    expect(out).not.toContain('sk-ant');
  });

  it('redacts secret-looking file paths', () => {
    const out = redact('Loading key from ~/.ssh/id_rsa for authentication');
    expect(out).toContain('[REDACTED_PATH]');
  });

  it('redacts hex secrets and JSON password fields', () => {
    expect(redact('key=0123456789abcdef0123456789abcdef')).toContain('[REDACTED]');
    expect(redact('{"password":"hunter2secret"}')).toContain('[REDACTED]');
  });

  it('leaves clean content untouched', () => {
    const clean = 'This is a completely normal message with no secrets.';
    expect(redact(clean)).toBe(clean);
  });

  it('passes undefined through unchanged (optional-field scrubbing)', () => {
    expect(redact(undefined)).toBeUndefined();
  });
});

describe('private keys and AWS key ids (T16577)', () => {
  const line = (edge: string, kind = 'PRIVATE KEY') => `-----${edge} ${kind}-----`;
  const body = 'MIIabcdefghijklmnop+/==';

  it.each(['PRIVATE KEY', 'RSA PRIVATE KEY', 'PGP PRIVATE KEY BLOCK'])('redacts a %s', (kind) => {
    const text = `a\n${line('BEGIN', kind)}\n${body}\nx1\n${line('END', kind)}\nb`;
    expect(redact(text)).toBe('a\n[REDACTED]\nb');
    expect(containsSecret(text)).toBe(true);
  });

  it('redacts the lines of a block that was cut off, and nothing after them', () => {
    expect(redact(`${line('BEGIN')}\n${body}\n${body}\nnext: merge`)).toBe(
      '[REDACTED]\nnext: merge',
    );
  });

  it('redacts AWS access key ids', () => {
    expect(redact(`id AKIA${'A1'.repeat(8)} or ASIA${'B2'.repeat(8)}.`)).toBe(
      'id [REDACTED] or [REDACTED].',
    );
    expect(redact('AKIA is a prefix')).toBe('AKIA is a prefix');
  });
});

describe('redactWrittenText (T16577)', () => {
  it.each([
    ['password: hunter2 and more', 'password: [REDACTED] and more'],
    ['dbPassword=hunter2', 'dbPassword=[REDACTED]'],
    ['**Passphrase:** "two words" next', '**Passphrase:** [REDACTED] next'],
    ['{"note":"password: hunter2"}', '{"note":"password: [REDACTED]"}'],
    ['{"password":"hunter2"}', '{"password":"[REDACTED]"}'],
    // A quotation mark inside the password does not end it.
    ['password: hun"ter2, next', 'password: [REDACTED] next'],
    ["password: it's,a`b next", 'password: [REDACTED] next'],
    ['password: "ab"cd next', 'password: [REDACTED] next'],
    ['password: "a\\"b c" next', 'password: [REDACTED] next'],
    ['password: "open next', 'password: [REDACTED] next'],
    ['password: *star next', 'password: [REDACTED] next'],
    // One that closes the text around it does.
    ['use `password: hunter2`.', 'use `password: [REDACTED]`.'],
    [
      'log {"note":"password: hunter2","next":"x"}',
      'log {"note":"password: [REDACTED]","next":"x"}',
    ],
  ])('masks %s', (text, expected) => {
    expect(redactWrittenText(text)).toBe(expected);
    expect(redactWrittenText(expected)).toBe(expected);
  });

  it.each([
    'reset the password, then go on',
    'password:\nnext line',
    'passwordless: yes',
    'the label "password:" is',
    '**Password:**\nnext line',
    '**Password:** ',
    'log {"password":"","user":"bob"}',
  ])('keeps %s', (text) => expect(redactWrittenText(text)).toBe(text));

  it('leaves audit text alone', () => {
    const text = 'password: reset link sent';
    expect(redactJsonText(text)).toBe(text);
  });
});

describe('redactWithFlag', () => {
  it('reports redacted=true when a pattern matched', () => {
    const { content, redacted } = redactWithFlag('key sk-ant-api03-AAABBBCCCDDDEEEFFFGGGHHH1');
    expect(redacted).toBe(true);
    expect(content).toContain('[REDACTED]');
  });

  it('reports redacted=false and returns the input verbatim when nothing matched', () => {
    const raw = 'nothing secret here';
    const { content, redacted } = redactWithFlag(raw);
    expect(redacted).toBe(false);
    expect(content).toBe(raw);
  });
});

describe('containsSecret', () => {
  it('detects a secret without mutating the input', () => {
    expect(containsSecret('Authorization: Bearer abc.def-ghi')).toBe(true);
    expect(containsSecret('xoxb-1234-5678-abcdEFGH')).toBe(true);
  });

  it('returns false for clean content', () => {
    expect(containsSecret('just an ordinary log line')).toBe(false);
  });
});

describe('redactSecretFields / redactJsonText (audit payloads, T13855)', () => {
  const R = '[REDACTED]';

  it.each([
    ['token'],
    ['refreshToken'],
    ['ownerAuthToken'],
    ['apiKey'],
    ['api_key'],
    ['password'],
    ['passwd'],
    ['passphrase'],
    ['client_secret'],
    ['credential'],
    ['credentials'],
    ['Authorization'],
    ['privateKey'],
    ['access_key'],
    ['codeVerifier'],
  ])('redacts a string under the secret-named field %s', (key) => {
    expect(redactSecretFields({ provider: 'github', [key]: 'plain-value-1' })).toEqual({
      provider: 'github',
      [key]: R,
    });
  });

  it('redacts secret fields at any depth, inside arrays too', () => {
    expect(
      redactSecretFields({ tokens: { accessToken: 'a1b2c3' }, list: [{ secret: 's' }] }),
    ).toEqual({
      tokens: { accessToken: R },
      list: [{ secret: R }],
    });
  });

  it('redacts a known credential shape under a non-secret field name', () => {
    const value = `gho_${'a'.repeat(36)}`;
    expect(redactSecretFields({ value })).toEqual({ value: R });
  });

  it('keeps non-secret fields, numbers and booleans, and returns the same object', () => {
    const input = {
      taskId: 'T1',
      tokenId: 'tok_1',
      maxTokens: 100,
      idempotencyKey: 'idem-1',
      keyword: 'auth',
      hasCredentials: true,
      key: 'llm.model',
    };
    expect(redactSecretFields(input)).toBe(input);
  });

  it('redactJsonText scrubs JSON and leaves clean text byte for byte', () => {
    expect(redactJsonText('{"provider":"github","token":"gho_gate"}')).toBe(
      '{"provider":"github","token":"[REDACTED]"}',
    );
    const clean = '{ "taskId": "T1" }';
    expect(redactJsonText(clean)).toBe(clean);
  });

  it('redactJsonText runs plain (non-JSON) text through redact', () => {
    expect(redactJsonText('failed with Bearer abc.def')).toBe('failed with [REDACTED]');
  });
});

describe('audit text survives path-shaped non-secrets (T13859)', () => {
  it.each([
    ['process.env'],
    ['Fix id_rsa docs'],
    ['llm.anthropic.key'],
  ])('keeps the non-secret string %s byte for byte', (text) => {
    const json = JSON.stringify({ title: text, note: text });
    expect(redactJsonText(json)).toBe(json);
    expect(redactJsonText(text)).toBe(text);
  });

  it('keeps .env.example inside a files list', () => {
    const json = JSON.stringify({ files: ['.env.example', 'src/index.ts'] });
    expect(redactJsonText(json)).toBe(json);
  });

  it('is idempotent: redacting its own output changes nothing', () => {
    const once = redactJsonText(
      JSON.stringify({
        token: 'abc',
        argv: 'cleo x --token=xyz',
        url: 'https://u:pw@host/x',
        headers: [{ name: 'Authorization', value: 'token abc' }],
      }),
    );
    expect(redactJsonText(once)).toBe(once);
  });
});

describe('audit secrets outside secret-named fields (T13860)', () => {
  const R = '[REDACTED]';

  it('redacts value when the sibling key names a secret (config set)', () => {
    expect(redactSecretFields({ key: 'cloud.apiToken', value: 'plain-value-1' })).toEqual({
      key: 'cloud.apiToken',
      value: R,
    });
  });

  it('redacts value when the sibling name names a secret (header arrays)', () => {
    expect(
      redactSecretFields({ headers: [{ name: 'Authorization', value: 'plain-value-1' }] }),
    ).toEqual({ headers: [{ name: 'Authorization', value: R }] });
  });

  it('keeps value when the sibling key is not a secret', () => {
    const input = { key: 'ui.theme', value: 'dark' };
    expect(redactSecretFields(input)).toBe(input);
  });

  it('redacts a GitHub-style Authorization: token header in text', () => {
    expect(redactJsonText('sent Authorization: token abc123 upstream')).toBe(
      `sent Authorization: token ${R} upstream`,
    );
  });

  it.each([
    ['curl -H "Authorization: Basic dXNlcjpwYXNz" x', `curl -H "Authorization: Basic ${R}" x`],
    ['authorization: basic dXNlcjpwYXNz', `authorization: basic ${R}`],
    ['AUTHORIZATION: BASIC dXNlcjpwYXNz==', `AUTHORIZATION: BASIC ${R}`],
  ])('redacts an Authorization: Basic credential in %s (T13863)', (text, expected) => {
    expect(redactJsonText(text)).toBe(expected);
    expect(redactJsonText(expected)).toBe(expected);
  });

  it('keeps prose that mentions Basic without an Authorization label (T13863)', () => {
    for (const text of ['Basic usage of the API', 'Basic dXNlcjpwYXNz']) {
      expect(redactJsonText(text)).toBe(text);
    }
  });

  it('redacts a URL userinfo password', () => {
    expect(redactSecretFields({ remote: 'https://me:hunter2@example.com/repo.git' })).toEqual({
      remote: `https://me:${R}@example.com/repo.git`,
    });
  });

  it.each([
    [
      'cleo service connect --token xyz9 --provider github',
      `cleo service connect --token ${R} --provider github`,
    ],
    ['cleo service connect --token=xyz9', `cleo service connect --token=${R}`],
  ])('redacts an argv token flag in %s', (argv, expected) => {
    expect(redactSecretFields({ argv })).toEqual({ argv: expected });
  });

  it('redacts ownerCaller objects and keyMaterial/signingKey/privateKey fields (T15383)', () => {
    const input = {
      title: 'Fix auth',
      severity: 'P1',
      ownerCaller: {
        password: 'super-secret-owner-password',
        session: { id: 'ses_1', name: 'owner', token: 'scrypt$v1$deadbeef$cafebabe' },
      },
      signingKey: 'raw-signing-key-hex',
      keyMaterial: { seed: 'abcdef' },
      privateKey: 'pem-body',
    };
    const scrubbed = redactSecretFields(input);
    const serialized = JSON.stringify(scrubbed);
    expect(serialized).not.toContain('super-secret-owner-password');
    expect(serialized).not.toContain('scrypt$v1$deadbeef$cafebabe');
    expect(serialized).not.toContain('raw-signing-key-hex');
    expect(serialized).not.toContain('abcdef');
    expect(serialized).not.toContain('pem-body');
    expect(scrubbed).toEqual({
      title: 'Fix auth',
      severity: 'P1',
      ownerCaller: R,
      signingKey: R,
      keyMaterial: R,
      privateKey: R,
    });
  });
});

describe('audit text keeps ordinary prose that looks like a command (T15643)', () => {
  it.each([
    'Authorization: header dropped on redirect; hold release until T12 lands',
    'fix(Cookie: banner) and X-Api-Key: docs',
    'foreign_keys=OFF',
    'key=createdAt',
    'tokens=5000',
    'monkey=1',
    'PWD=/srv/app',
  ])('keeps %s', (text) => {
    const json = JSON.stringify({ title: text, note: text });
    expect(redactJsonText(json)).toBe(json);
    expect(redactJsonText(text)).toBe(text);
  });
});

describe('redactCommand (registered job commands, T15643)', () => {
  const R = '[REDACTED]';

  it.each([
    ['watch --token "x" --once', `watch --token ${R} --once`],
    ["watch --token='a b'", `watch --token=${R}`],
    ['HCLOUD_TOKEN=a watch', `HCLOUD_TOKEN=${R} watch`],
    ['GITHUB_TOKEN="long token value" watch', `GITHUB_TOKEN=${R} watch`],
    ['PASSWORD="a b" watch', `PASSWORD=${R} watch`],
    ['curl -u me:pass host', `curl -u ${R} host`],
    ["curl -fsS -u 'me:some pass' host", `curl -fsS -u ${R} host`],
    ['curl -H "X-Api-Key: abc" host', `curl -H "X-Api-Key: ${R}" host`],
    ['git push -u origin main', 'git push -u origin main'],
    ['curl -su me:pass host', `curl -su ${R} host`],
    ['curl -sSume:pass host', `curl -sSu${R} host`],
    ['curl -U a:b --user c:d host', `curl -U ${R} --user ${R} host`],
    ['curl -o fubar -Hu:x host', 'curl -o fubar -Hu:x host'],
    ['curl "https://h/?a=1&b=2;c" -u me:pass', `curl "https://h/?a=1&b=2;c" -u ${R}`],
    ["curl 'https://h/?a=1&b=2' -su 'me:p w'", `curl 'https://h/?a=1&b=2' -su ${R}`],
    [
      'bash -c "curl \\"https://h/?a&b\\" -u me:pass" && echo "ok"',
      `bash -c "curl \\"https://h/?a&b\\" -u ${R}" && echo "ok"`,
    ],
    ['curl host 2>&1 -u me:pass', `curl host 2>&1 -u ${R}`],
    ['curl host \\\n  -u me:pass', `curl host \\\n  -u ${R}`],
    ['curl -u me:"pass word" host', `curl -u ${R} host`],
    ['curl -u "$USER:literal" host', `curl -u ${R} host`],
    ['curl -u literalkey: host', `curl -u ${R} host`],
    [`watch --token "\${TOKEN:-literal value}"`, `watch --token ${R}`],
    ["watch --token '$ecret'", `watch --token ${R}`],
    [
      'TOKEN=$(curl -u me:pass "https://h/?a&b") watch',
      `TOKEN=$(curl -u ${R} "https://h/?a&b") watch`,
    ],
    ['TOKEN=$(fetch --token abc) watch', `TOKEN=$(fetch --token ${R}) watch`],
    ['TOKEN=$PREFIX-literal watch', `TOKEN=${R} watch`],
    ['CLIENT_SECRET=x watch', `CLIENT_SECRET=${R} watch`],
    ['MY_SECRET=x watch', `MY_SECRET=${R} watch`],
    ['PGPASSWORD=x psql', `PGPASSWORD=${R} psql`],
    ['my_passwd_old=x watch', `my_passwd_old=${R} watch`],
    ['TOKEN_2=x watch', `TOKEN_2=${R} watch`],
    ['MYAPIKEY=x watch', `MYAPIKEY=${R} watch`],
    ['DB_CREDENTIALS=x watch', `DB_CREDENTIALS=${R} watch`],
    ['REGISTRY_AUTH=x watch', `REGISTRY_AUTH=${R} watch`],
    ['AUTHORIZATION=x watch', `AUTHORIZATION=${R} watch`],
    ['docker run -e "MY_PASSWORD=a b" img', `docker run -e "MY_PASSWORD=${R}" img`],
    ["env 'MY_SECRET=a b' watch", `env 'MY_SECRET=${R}' watch`],
    ['bash -c "MY_SECRET=x watch --once"', `bash -c "MY_SECRET=${R} watch --once"`],
    ['docker run -eMY_KEY=x img', `docker run -eMY_KEY=${R} img`],
    ['login --client-secret=x --once', `login --client-secret=${R} --once`],
    ['curl -H "Authorization: x" host', `curl -H "Authorization: ${R}" host`],
    ["curl -H 'Authorization: ApiKey x' host", `curl -H 'Authorization: ApiKey ${R}' host`],
    ['curl -H "Authorization: Custom x y" host', `curl -H "Authorization: ${R}" host`],
    [
      `curl -H 'Authorization: Digest username="a b", response="c"' host`,
      `curl -H 'Authorization: ${R}' host`,
    ],
    ['curl -H Authorization:x host', `curl -H Authorization:${R} host`],
    ['Authorization: ApiKey x', `Authorization: ApiKey ${R}`],
    ['Authorization: Custom x', `Authorization: ${R}`],
    ['curl -H "Private-Token: x" host', `curl -H "Private-Token: ${R}" host`],
    ['curl -H "Cookie: a=1; b=2" host', `curl -H "Cookie: ${R}" host`],
    ['curl -H "Cookie: $A; b=2" host', `curl -H "Cookie: ${R}" host`],
    ['bash -c "curl -H \\"Cookie: a=1; b=2\\" host"', `bash -c "curl -H \\"Cookie: ${R}\\" host"`],
    ['MYSQL_PWD=x watch', 'MYSQL_PWD=[REDACTED] watch'],
    ['PGPASS=x watch', 'PGPASS=[REDACTED] watch'],
    ['SSHPASS=x watch', 'SSHPASS=[REDACTED] watch'],
    ['DB_PASS=x watch', 'DB_PASS=[REDACTED] watch'],
    ['SMTP_PASS=x watch', 'SMTP_PASS=[REDACTED] watch'],
    ['GH_PAT=x watch', 'GH_PAT=[REDACTED] watch'],
    ['DB_PASS_2=x watch', 'DB_PASS_2=[REDACTED] watch'],
    ['dbPass=x watch', 'dbPass=[REDACTED] watch'],
    ['DATABASE_URL=x watch', 'DATABASE_URL=[REDACTED] watch'],
    ['curl -H "X-Auth-Token: x y" host', 'curl -H "X-Auth-Token: [REDACTED]" host'],
    ['curl -H "X-Vault-Token: x y" host', 'curl -H "X-Vault-Token: [REDACTED]" host'],
    ['curl -H "Api-Key: x y" host', 'curl -H "Api-Key: [REDACTED]" host'],
    ['curl -H "x-client-secret: x y" host', 'curl -H "x-client-secret: [REDACTED]" host'],
    ['curl -H "Session-Key: x y" host', 'curl -H "Session-Key: [REDACTED]" host'],
    ['curl -H "Set-Cookie2: x y" host', 'curl -H "Set-Cookie2: [REDACTED]" host'],
    ['X-Auth-Token: x', 'X-Auth-Token: [REDACTED]'],
    ['X-Vault-Token: x', 'X-Vault-Token: [REDACTED]'],
    ['Api-Key: x', 'Api-Key: [REDACTED]'],
    ['curl -HX-Auth-Token:x host', 'curl -HX-Auth-Token:[REDACTED] host'],
    ["curl --header 'Service-Auth:x' host", "curl --header 'Service-Auth:[REDACTED]' host"],
    [
      'login --client-secret x --db-pass y',
      'login --client-secret [REDACTED] --db-pass [REDACTED]',
    ],
    ['login --token \\\n  x', 'login --token \\\n  [REDACTED]'],
    [`DB_PASS=\${X:-literal} watch`, 'DB_PASS=[REDACTED] watch'],
    ['python -c "API_KEY = \'longsecret\'"', 'python -c "API_KEY = [REDACTED]"'],
  ])('scrubs credentials in %s without changing the other arguments', (argv, expected) => {
    expect(redactCommand(argv)).toBe(expected);
    expect(redactCommand(expected)).toBe(expected);
  });

  it.each([
    'watch --token "$HCLOUD_TOKEN"',
    `watch --token=\${HCLOUD_TOKEN} --once`,
    'TOKEN=$(op read x) watch',
    'TOKEN="$(op read "op://vault/my item/field")" watch',
    'GITHUB_TOKEN="$OTHER_GITHUB_TOKEN" watch',
    'SECRET_KEY=$(cat ~/.config/key-file); watch',
    'PASSWORD=`pass show ci` watch',
    'curl -su "$USER:$PASS" host',
    'curl -u me:"$PASS" host',
    'curl -u "me:$(op read x)" host',
    'curl -u $KEY: host',
    'curl -H "X-Api-Key: $KEY" "https://h"',
    'curl -H "Authorization: token $GITHUB_TOKEN" https://h',
    'curl https://me:$PASS@host/x',
    'bash -c "watch --token \\"$TOK\\"" && echo "ok"',
    'CLIENT_SECRET=$CLIENT_SECRET PGPASSWORD="$(op read x)" watch',
    'curl -H "Authorization: $AUTH" host',
    'curl -H "Authorization: ApiKey $KEY" host',
    'curl -H "Authorization: Bearer $(op read x)" host',
    'curl -H "Private-Token: $(op read x)" host',
    'curl -H "Cookie: session=$SID; csrf=$CSRF" host',
    'curl -H Authorization:$AUTH host',
    'GIT_AUTHOR_NAME=me KEYWORDS=a TOKENIZERS_PARALLELISM=false watch',
    'cleo add --idempotency-key=a --max-tokens=5',
    'MYSQL_PWD=$MYSQL_PWD GH_PAT=$(op read x) DB_PASS="$P" watch',
    'curl -H "X-Auth-Token: $T" -H "X-Vault-Token: $(op read x)" -H "Api-Key: $K" host',
    'PATH=/bin PATTERN=a PASSIVE=1 watch',
    "gh api x --jq '.[] | {key: .id, token: .n}'",
    'docker run -v secrets:/run/secrets auth-service:latest',
    'login --no-token watch',
  ])('keeps the secret-free command %s runnable (T15643)', (argv) => {
    expect(redactCommand(argv)).toBe(argv);
  });
});
