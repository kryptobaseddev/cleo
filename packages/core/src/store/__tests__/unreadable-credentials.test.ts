/**
 * A stored key that cannot be opened is named, and a bundle import does not lose one unseen.
 *
 * Two throwaway homes, each with its own machine key. Every key is made up.
 *
 * @task T16927
 * @task T16928
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMachineKeyPath } from '../../crypto/credentials.js';
import { llmAdd, llmList } from '../../llm/cli-ops.js';
import { listUnreadableCredentials } from '../credential-transfer.js';
import { _resetDualScopeDbCache, openDualScopeDb } from '../dual-scope-db.js';
import { __clearGlobalSaltCache } from '../global-salt.js';
import { exportPortableBundle } from '../portable-bundle.js';
import { importPortableBundle } from '../portable-bundle-import.js';
import { connectService } from '../service-connections-accessor.js';

const KEY = 'made-up-model-key-0001';
const TOKEN = 'made-up-service-token-0002';
const PASSPHRASE = 'passphrase of a test';
let tmp: string;
const home = (name: string): string => path.join(tmp, name, 'cleo');

/** Work as the computer `name`. */
function at(name: string): void {
  _resetDualScopeDbCache();
  __clearGlobalSaltCache();
  fs.mkdirSync(home(name), { recursive: true });
  vi.stubEnv('CLEO_HOME', home(name));
  vi.stubEnv('HOME', path.join(tmp, name));
}

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cleo-t16926-'));
  for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) vi.stubEnv(name, '');
  vi.stubEnv('CLEO_DISABLE_EXODUS_ON_OPEN', '1');
  at('a');
  expect(await llmAdd({ provider: 'openai', label: 'work', apiKey: KEY })).toMatchObject({
    success: true,
  });
  await connectService({ provider: 'github', label: 'main', tokens: { accessToken: TOKEN } });
});

afterEach(() => {
  _resetDualScopeDbCache();
  __clearGlobalSaltCache();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('a key that cannot be opened (T16928)', () => {
  const named = async (): Promise<string[]> => {
    const unreadable = await listUnreadableCredentials();
    expect(JSON.stringify(unreadable)).not.toMatch(/made-up-/);
    return unreadable.map((c) => `${c.store}/${c.id}: ${c.reason}`);
  };

  it('is named with its cause when the machine key is missing, different or too open', async () => {
    expect(await named()).toEqual([]);
    const key = getMachineKeyPath(home('a'));
    const bytes = fs.readFileSync(key);

    fs.chmodSync(key, 0o644);
    expect(await named()).toEqual([
      expect.stringMatching(/^llm-pool\/openai:work: .*unsafe permissions \(644\)/),
      expect.stringMatching(/^service-connection\/github:main: .*unsafe permissions \(644\)/),
    ]);

    fs.rmSync(key);
    expect(await named()).toEqual([
      expect.stringMatching(/^llm-pool\/openai:work: .*machine-key is missing$/),
      expect.stringMatching(/^service-connection\/github:main: .*machine-key is missing$/),
    ]);
    expect(fs.existsSync(key)).toBe(false); // looking makes no new key

    fs.writeFileSync(key, Buffer.alloc(32, 7), { mode: 0o600 });
    expect(await named()).toEqual([
      expect.stringMatching(/^llm-pool\/openai:work: .*mismatch/),
      expect.stringMatching(/^service-connection\/github:main: .*mismatch/),
    ]);
    expect(await llmList({})).toMatchObject({
      success: true,
      data: { credentials: [], unreadable: [{ id: 'openai:work' }] },
    });
    expect(await llmList({ provider: 'anthropic' })).toMatchObject({ data: { unreadable: [] } });

    fs.writeFileSync(key, bytes);
    expect(await named()).toEqual([]);
  });
});

describe('an encrypted bundle on another computer (T16927)', () => {
  const importAt = async (name: string) => {
    at('a');
    const bundlePath = path.join(tmp, 'out', `${name}.tar.gz`);
    await exportPortableBundle({
      scope: 'global',
      outputPath: bundlePath,
      label: 'keys',
      encrypt: true,
      passphrase: PASSPHRASE,
    });
    at(name);
    // As in the CLI, which has opened the store before the import replaces its file.
    await openDualScopeDb('global');
    return importPortableBundle({
      bundlePath,
      cwd: '/',
      passphrase: PASSPHRASE,
      force: true,
      stagingParent: path.join(tmp, name),
    });
  };

  it('brings model keys and service tokens that open there', async () => {
    const result = await importAt('b');
    expect(result).toMatchObject({ lossless: true, credentials: { reentry: [] } });
    _resetDualScopeDbCache();
    __clearGlobalSaltCache();
    expect(await listUnreadableCredentials()).toEqual([]);
    expect(await llmList({})).toMatchObject({
      data: { credentials: [{ provider: 'openai', label: 'work', tokenPreview: '…0001' }] },
    });
  });

  it('is not called lossless when a key of it does not open', async () => {
    // The exporting computer could not open its key either, so the bundle has none to bring.
    fs.writeFileSync(getMachineKeyPath(home('a')), Buffer.alloc(32, 7));
    const result = await importAt('c');
    expect(result.lossless).toBe(false);
    expect(result.credentials?.restored).toEqual([]);
    expect(result.credentials?.reentry.map((c) => `${c.store}/${c.id}`).sort()).toEqual([
      'llm-pool/openai:work',
      'service-connection/github:main',
    ]);
  });
});
