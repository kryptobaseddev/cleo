import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureSecret,
  gatewayAuthHeaders,
  gatewayTokenPath,
  readGatewayToken,
  renewGatewayToken,
  writePrivateFile,
} from '../token.js';

let home: string;
const ensureGatewayToken = (): string => ensureSecret(gatewayTokenPath());

describe.skipIf(process.platform === 'win32')('gateway token (T16144)', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cleo-gateway-token-'));
    vi.stubEnv('CLEO_HOME', home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('is created once, for its owner only', () => {
    expect(readGatewayToken()).toBeUndefined();
    const token = ensureGatewayToken();
    expect(token).toHaveLength(43);
    expect(ensureGatewayToken()).toBe(token);
    expect(statSync(gatewayTokenPath()).mode & 0o777).toBe(0o600);
    expect(readdirSync(home)).toEqual(['gateway.token']);
  });

  it('is replaced when others could read it, when it is a link, or when it is damaged', () => {
    const known = ensureGatewayToken();
    chmodSync(gatewayTokenPath(), 0o644);
    expect(readGatewayToken()).toBeUndefined();
    const fresh = ensureGatewayToken();
    expect(fresh).not.toBe(known);

    const elsewhere = join(home, 'elsewhere');
    writeFileSync(elsewhere, known, { mode: 0o600 });
    rmSync(gatewayTokenPath());
    symlinkSync(elsewhere, gatewayTokenPath());
    expect(readGatewayToken()).toBeUndefined();
    expect(ensureGatewayToken()).not.toBe(known);

    writeFileSync(gatewayTokenPath(), 'short');
    expect(ensureGatewayToken()).toHaveLength(43);
  });

  it('is a new one at every start of the daemon, also in place of a link', () => {
    const first = renewGatewayToken();
    expect(readGatewayToken()).toBe(first);
    const second = renewGatewayToken();
    expect(second).not.toBe(first);

    const elsewhere = join(home, 'elsewhere');
    writeFileSync(elsewhere, 'untouched');
    rmSync(gatewayTokenPath());
    symlinkSync(elsewhere, gatewayTokenPath());
    expect(renewGatewayToken()).toBe(readGatewayToken());
    expect(readFileSync(elsewhere, 'utf8')).toBe('untouched');
    expect(statSync(gatewayTokenPath()).mode & 0o777).toBe(0o600);
    expect(readdirSync(home).sort()).toEqual(['elsewhere', 'gateway.token']);
  });

  it('writes any private file without a moment in which others can read it', () => {
    const page = join(home, 'page.html');
    writeFileSync(page, 'old', { mode: 0o644 });
    writePrivateFile(page, 'new');
    expect(readFileSync(page, 'utf8')).toBe('new');
    expect(statSync(page).mode & 0o777).toBe(0o600);
  });

  it('goes to a gateway on this machine only', () => {
    const Authorization = `Bearer ${ensureGatewayToken()}`;
    for (const url of ['http://127.0.0.1:7777', 'http://localhost:1', 'http://[::1]:7777'])
      expect(gatewayAuthHeaders(url)).toEqual({ Authorization });
    expect(gatewayAuthHeaders('http://127.0.0.1:7777', '/work/é')).toEqual({
      Authorization,
      'x-cleo-project': '%2Fwork%2F%C3%A9',
    });
    for (const url of ['https://gateway.example', 'http://127.0.0.1.example:7777', 'nonsense'])
      expect(gatewayAuthHeaders(url, '/work')).toEqual({});
  });
});
