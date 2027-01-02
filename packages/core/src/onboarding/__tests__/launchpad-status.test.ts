/**
 * Launchpad status (T15316): install state, account facts and the next question
 * from local files only, in temporary homes.
 *
 * @task T15316
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOnboardingRunStore } from '../run-store.js';
import { createInitialRunRecord } from '../state-machine.js';
import {
  deferOnboardingQuestion,
  readOnboardingStatus,
  resolveOnboardingContext,
} from '../status.js';

const NOW = new Date('2027-01-01T12:00:00.000Z');
const VERSION = '2027.1.1';
let root: string;
let cleoHome: string;
let homeDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'launchpad-status-'));
  homeDir = join(root, 'user');
  cleoHome = join(root, 'cleo');
  mkdirSync(homeDir);
  vi.stubEnv('HOME', homeDir);
  vi.stubEnv('CLEO_HOME', cleoHome);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

const read = (over: Partial<Parameters<typeof readOnboardingStatus>[0]> = {}) =>
  readOnboardingStatus({
    context: 'terminal',
    cleoHome,
    homeDir,
    installedVersion: VERSION,
    now: NOW,
    ...over,
  });

function home(...files: string[]): void {
  mkdirSync(cleoHome, { recursive: true, mode: 0o700 });
  for (const file of files) writeFileSync(join(cleoHome, file), '');
}

/** A device entry whose secrets cannot be opened here, as in a copied home. */
function storeDevice(slot: 'current' | 'pending' | 'raceCandidate' | null): void {
  const sealed = 'AAAA';
  const id = '01900000-0000-7000-8000-000000000001';
  const createdAt = '2026-12-31T12:00:00.000Z';
  const credential = { credentialId: id, token: sealed, profile: 'device', scopes: [], createdAt };
  writeFileSync(
    join(cleoHome, 'nexus-device.json'),
    JSON.stringify({
      version: 1,
      devices: {
        'https://api.example.test': {
          user: {
            deviceId: id,
            createdAt,
            keys: null,
            current: slot === 'current' ? credential : null,
            pending: slot === 'pending' ? { credentialId: null, token: sealed, createdAt } : null,
            raceCandidate: slot === 'raceCandidate' ? credential : null,
            pendingSignOut: null,
            pendingRevoke: null,
          },
        },
      },
    }),
    { mode: 0o600 },
  );
}

describe('readOnboardingStatus', () => {
  it('new computer: nothing stored, asks for the account, writes and fetches nothing', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const status = await read();
    expect(status).toMatchObject({
      install: 'none',
      previousVersion: null,
      onboardingRun: 'none',
      account: 'none',
      deviceRegistration: 'none',
      accountReason: 'no_credential',
      accountReceipt: null,
      addressForm: 'old',
      warnings: [],
    });
    expect(status.next?.id).toBe('account');
    expect(status.next?.options.map((o) => o.command)).toEqual([
      'cleo login nexus',
      'cleo login nexus',
      'cleo launchpad later',
    ]);
    expect(readdirSync(root)).toEqual(['user']);
    expect(readdirSync(homeDir)).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('old marks name the previous version only, before and after an update or a downgrade', async () => {
    home('.cleanup-2026.12.9-aaaaaaaa', '.cleanup-2026.12.34-aaaaaaaa');
    expect(await read()).toMatchObject({ install: 'none', previousVersion: '2026.12.34' });
    home('cleo.db'); // what a normal command leaves; it leaves no mark (T16898)
    const files = readdirSync(cleoHome);
    expect(await read()).toMatchObject({ install: 'current', previousVersion: '2026.12.34' });
    expect(await read({ installedVersion: '2026.12.30' })).toMatchObject({
      install: 'current',
      previousVersion: '2026.12.34',
    });
    expect(readdirSync(cleoHome)).toEqual(files);
  });

  it('legacy: unmoved stores come before the account, a moved store does not count', async () => {
    home('nexus.db');
    // The move commands need a project; outside one the state is still reported.
    expect(await read()).toMatchObject({ install: 'legacy', next: { id: 'account' } });
    const status = await read({ projectRoot: root });
    expect(status.install).toBe('legacy');
    expect(status.next?.id).toBe('legacy_stores');
    expect(status.next?.options.at(-1)?.action).toBe('later');
    home('cleo.db');
    // No mark at all: every home that began after T16898.
    expect((await read()).install).toBe('current');

    const projectRoot = join(root, 'project');
    mkdirSync(join(projectRoot, '.cleo'), { recursive: true });
    writeFileSync(join(projectRoot, '.cleo', 'tasks.db'), '');
    expect((await read({ projectRoot })).next?.id).toBe('legacy_stores');
  });

  it('legacy: a real ~/.cleo folder offers a look', async () => {
    home('cleo.db');
    mkdirSync(join(homeDir, '.cleo'));
    const status = await read();
    expect(status.install).toBe('legacy');
    expect(status.next?.id).toBe('legacy_home');
  });

  it('copied or signed in: a stored credential proves neither, so both are unknown', async () => {
    home('cleo.db');
    storeDevice('current');
    const before = readdirSync(cleoHome);
    expect(await read()).toMatchObject({
      account: 'unknown',
      deviceRegistration: 'unknown',
      accountReason: 'no_receipt',
      accountReceipt: null,
      credentialStoredAt: '2026-12-31T12:00:00.000Z',
      next: null,
    });
    expect(readdirSync(cleoHome)).toEqual(before);
  });

  it.each([
    'pending',
    'raceCandidate',
    null,
  ] as const)('an entry without a current credential (%s) is not "no account"', async (slot) => {
    home('cleo.db');
    storeDevice(slot);
    expect(await read()).toMatchObject({
      account: 'unknown',
      accountReason: 'no_receipt',
      next: null,
    });
  });

  it.skipIf(process.platform === 'win32')(
    'a sign-in file that cannot be opened is not "no account"',
    async () => {
      home('cleo.db', 'nexus-credentials.json');
      chmodSync(join(cleoHome, 'nexus-credentials.json'), 0o000);
      expect(await read()).toMatchObject({
        account: 'unknown',
        accountReason: 'store_unreadable',
        next: null,
      });
    },
  );

  it.skipIf(process.platform === 'win32').each([
    ['directory', (path: string) => mkdirSync(path, { mode: 0o700 })],
    ['pipe', (path: string) => execFileSync('mkfifo', ['-m', '600', path])],
  ])(
    'a %s in place of the sign-in file is not "no account"',
    async (_name, make) => {
      home('cleo.db');
      make(join(cleoHome, 'nexus-credentials.json'));
      const status = await read();
      expect(status).toMatchObject({
        account: 'unknown',
        accountReason: 'store_unreadable',
        next: null,
      });
      expect(status.warnings).toHaveLength(1);
    },
    5000,
  );

  it('reports an unreadable sign-in file instead of asking for an account', async () => {
    home('cleo.db');
    writeFileSync(join(cleoHome, 'nexus-device.json'), 'not json', { mode: 0o600 });
    const status = await read();
    expect(status).toMatchObject({
      account: 'unknown',
      accountReason: 'store_unreadable',
      next: null,
    });
    expect(status.warnings).toHaveLength(1);
  });

  it('reports the run record: started, cancelled, done', async () => {
    const store = createOnboardingRunStore({ cleoHome });
    const run = createInitialRunRecord({ runId: 'onb_status', installedVersion: VERSION });
    await store.saveRun(run);
    expect((await read()).onboardingRun).toBe('started');
    await store.saveRun({ ...run, state: 'CANCELLED' });
    expect((await read()).onboardingRun).toBe('none');
    await store.saveRun({ ...run, state: 'COMPLETE' });
    expect((await read()).onboardingRun).toBe('done');
  });

  it.skipIf(process.platform === 'win32')('answers from a read-only home', async () => {
    home('cleo.db');
    chmodSync(cleoHome, 0o500);
    try {
      expect((await read()).next?.id).toBe('account');
    } finally {
      chmodSync(cleoHome, 0o700);
    }
  });

  it('asks nothing in CI, and nothing for 7 days after "later"', async () => {
    expect((await read({ context: 'non_interactive' })).next).toBeNull();
    const { askAgainAt } = await deferOnboardingQuestion({ cleoHome, now: NOW });
    expect(askAgainAt).toBe('2027-01-08T12:00:00.000Z');
    // Another write of the same record keeps the date.
    await createOnboardingRunStore({ cleoHome }).savePreference('ask');
    expect(await read()).toMatchObject({ next: null, askAgainAt });
    const after = await read({ now: new Date('2027-01-08T12:00:00.001Z') });
    expect(after.next?.id).toBe('account');
    expect(after.askAgainAt).toBeNull();
    // A date "later" cannot have set (a wrong clock) never silences the question.
    await createOnboardingRunStore({ cleoHome }).saveAskAgainAt('2099-01-01T00:00:00.000Z');
    expect(await read()).toMatchObject({ askAgainAt: null, next: { id: 'account' } });
  });

  it('"later" with a damaged record names the fix and leaves the file', async () => {
    const file = join(cleoHome, 'onboarding', 'current-run.json');
    mkdirSync(join(cleoHome, 'onboarding'), { recursive: true });
    writeFileSync(file, 'not json');
    await expect(deferOnboardingQuestion({ cleoHome })).rejects.toMatchObject({
      fix: expect.stringContaining(`${file}.damaged`),
    });
    expect(readFileSync(file, 'utf8')).toBe('not json');
  });
});

describe('resolveOnboardingContext', () => {
  it('puts CI first, then a harness, then a terminal', () => {
    const env = { CLAUDE_CODE_SESSION_ID: 'x' };
    expect(resolveOnboardingContext({ ci: true, canPrompt: true, env })).toBe('non_interactive');
    expect(resolveOnboardingContext({ ci: false, canPrompt: false, env })).toBe('agent_harness');
    expect(resolveOnboardingContext({ ci: false, canPrompt: true, env: {} })).toBe('terminal');
    expect(resolveOnboardingContext({ ci: false, canPrompt: false, env: {} })).toBe(
      'non_interactive',
    );
  });
});
