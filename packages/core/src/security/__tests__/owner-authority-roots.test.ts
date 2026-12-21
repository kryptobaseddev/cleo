/**
 * Owner authority roots (T15381):
 * - AC1: Owner-authority checks (override, approvals, release authorizations,
 *   sealed settings, and the shared `verifyOwnerAuthorityKey` chokepoint for
 *   `goals.owner.*` and delegation) refuse any key that differs from the pubkey
 *   in tracked `.cleo/owner-settings.json` on the default branch, and both
 *   `cleo briefing` and `cleo doctor` report any owner key change as FAIL until
 *   the owner confirms it.
 * - AC2: A password-free reset (deleting both `.cleo/owner-settings.json` and
 *   `<cleoHome>/owner-enrollments.json`) can never produce a key that
 *   owner-authority checks accept without confirmation.
 *
 * @task T15381
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Simulate an Orca pty / role-less shell (TTY present, no CLEO_AGENT_ROLE)
// to prove that neither TTY nor role guards stop re-keying without the
// default-branch pubkey pin and confirmation check.
vi.hoisted(() => {
  delete process.env['CLEO_AGENT_ROLE'];
});

import {
  grantReleaseAuthorization,
  listReleaseAuthorizations,
} from '../../release/authorization.js';
import { computeBriefing } from '../../sessions/briefing.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createSession, setSessionOwnerAuthToken } from '../../store/session-store.js';
import { resetDbState } from '../../store/sqlite.js';
import { getSystemHealth } from '../../system/health.js';
import {
  confirmOwnerEnrollment,
  enrollOwner,
  judgeOwnerState,
  ownerEnrollmentStatus,
  readDefaultBranchOwnerSettings,
  resolveOverrideCap,
  setOwnerOverrideCap,
  verifyOwnerAuthorityKey,
} from '../override-cap-setting.js';
import { grantOwnerApproval, listOwnerApprovals } from '../owner-approval.js';
import { createOwnerAuthVerifier, OWNER_SESSION_MARK } from '../owner-override-auth.js';
import { requireOwnerAuthority, resolveOwnerOverride } from '../owner-override-authority.js';
import {
  resolveReviewWorkersCounted,
  setOwnerReviewWorkersCounted,
} from '../review-workers-setting.js';

let env: TestDbEnv;
let home: string;
let originDir: string | null = null;
let sessions = 0;

const saved = {
  stdin: process.stdin.isTTY,
  stderr: process.stderr.isTTY,
  cleoHome: process.env['CLEO_HOME'],
  cleoDir: process.env['CLEO_DIR'],
  override: process.env['CLEO_OWNER_OVERRIDE'],
  overrideReason: process.env['CLEO_OWNER_OVERRIDE_REASON'],
};

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'owner',
  GIT_AUTHOR_EMAIL: 'owner@example.invalid',
  GIT_COMMITTER_NAME: 'owner',
  GIT_COMMITTER_EMAIL: 'owner@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
};

function setTty(on: boolean): void {
  Object.defineProperty(process.stdin, 'isTTY', { value: on, configurable: true });
  Object.defineProperty(process.stderr, 'isTTY', { value: on, configurable: true });
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: GIT_ENV,
    stdio: 'ignore',
  });
}

function ownerCaller(password: string) {
  const id = `ses_owner_${++sessions}`;
  return { password, session: { id, name: id, token: createOwnerAuthVerifier(password) } };
}

async function createOwnerMarkedSession(id: string): Promise<string> {
  await createSession(
    {
      id,
      name: id,
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
    },
    env.tempDir,
  );
  await setSessionOwnerAuthToken(id, OWNER_SESSION_MARK, env.tempDir);
  return id;
}

function readPubkey(projectRoot: string): string {
  const parsed = JSON.parse(
    readFileSync(join(projectRoot, '.cleo', 'owner-settings.json'), 'utf-8'),
  ) as { ownerPubkey: string };
  return parsed.ownerPubkey;
}

async function doctorOwnerCheck(projectRoot: string) {
  const health = await getSystemHealth(projectRoot);
  return health.checks.find((c) => c.name === 'owner_enrollment');
}

beforeEach(async () => {
  env = await createTestDb();
  home = mkdtempSync(join(tmpdir(), 't15381-home-'));
  originDir = null;
  process.env['CLEO_HOME'] = home;
  process.env['CLEO_DIR'] = env.cleoDir;
  delete process.env['CLEO_AGENT_ROLE'];
  delete process.env['CLEO_OWNER_OVERRIDE'];
  delete process.env['CLEO_OWNER_OVERRIDE_REASON'];
  setTty(true);
});

afterEach(async () => {
  if (saved.cleoHome === undefined) delete process.env['CLEO_HOME'];
  else process.env['CLEO_HOME'] = saved.cleoHome;
  if (saved.cleoDir === undefined) delete process.env['CLEO_DIR'];
  else process.env['CLEO_DIR'] = saved.cleoDir;
  if (saved.override === undefined) delete process.env['CLEO_OWNER_OVERRIDE'];
  else process.env['CLEO_OWNER_OVERRIDE'] = saved.override;
  if (saved.overrideReason === undefined) delete process.env['CLEO_OWNER_OVERRIDE_REASON'];
  else process.env['CLEO_OWNER_OVERRIDE_REASON'] = saved.overrideReason;
  delete process.env['CLEO_AGENT_ROLE'];
  Object.defineProperty(process.stdin, 'isTTY', { value: saved.stdin, configurable: true });
  Object.defineProperty(process.stderr, 'isTTY', { value: saved.stderr, configurable: true });
  rmSync(home, { recursive: true, force: true });
  if (originDir) rmSync(originDir, { recursive: true, force: true });
  resetDbState();
  await env.cleanup();
});

describe('T15381 AC1: default-branch pubkey pin + doctor/briefing FAIL on owner key change', () => {
  it('refuses any key differing from tracked .cleo/owner-settings.json on the default branch across every owner-authority check and fails doctor + briefing until confirmed', async () => {
    const root = env.tempDir;
    // Set up a bare origin remote and push main with the enrolled owner key K1.
    originDir = mkdtempSync(join(tmpdir(), 't15381-origin-'));
    git(originDir, 'init', '-q', '--bare', '-b', 'main');
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'remote', 'add', 'origin', originDir);

    const enrolled = await enrollOwner(root, ownerCaller('owner-secret'));
    expect(enrolled.ok).toBe(true);
    const k1 = readPubkey(root);

    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'enroll owner key K1');
    git(root, 'push', '-q', '-u', 'origin', 'main');
    git(root, 'remote', 'set-head', 'origin', 'main');

    // Baseline: K1 matches origin/main, arbitrary key K_other is refused.
    expect(readDefaultBranchOwnerSettings(root)).toMatchObject({
      state: 'present',
      ref: 'origin/main',
      ownerPubkey: k1,
    });
    expect(await verifyOwnerAuthorityKey(root, k1)).toMatchObject({
      ok: true,
      ownerPubkey: k1,
      defaultBranchRef: 'origin/main',
    });
    const fakeKey = 'ab'.repeat(32);
    expect(await verifyOwnerAuthorityKey(root, fakeKey)).toMatchObject({
      ok: false,
      code: 'E_OWNER_KEY_MISMATCH',
    });

    // Baseline: doctor does not fail and briefing has no ownerAuthority failure.
    expect((await doctorOwnerCheck(root))?.status).not.toBe('fail');
    const cleanBriefing = await computeBriefing(root, { scope: 'global' });
    expect(cleanBriefing.ownerAuthority).toBeUndefined();
    expect(
      cleanBriefing.warnings?.some((w) => w.includes('FAIL [owner_enrollment]')) ?? false,
    ).toBe(false);

    // Attack: on a task branch, agent deletes BOTH anchors and re-keys to K2 in a pty with no CLEO_AGENT_ROLE.
    git(root, 'checkout', '-q', '-b', 'task/T999');
    rmSync(join(root, '.cleo', 'owner-settings.json'));
    rmSync(join(home, 'owner-enrollments.json'));
    const hijack = await enrollOwner(root, ownerCaller('agent-pw'), { reset: true });
    expect(hijack.ok).toBe(true);
    const k2 = readPubkey(root);
    expect(k2).not.toBe(k1);

    // Even if the agent commits forged .cleo/owner-settings.json on its task branch, origin/main still pins K1.
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'forged key K2 on feature branch');

    // 1. verifyOwnerAuthorityKey (shared chokepoint for goals.owner.* and delegation) refuses K2.
    expect(await verifyOwnerAuthorityKey(root, k2)).toMatchObject({
      ok: false,
      code: 'E_OWNER_ENROLLMENT_UNCONFIRMED',
    });
    expect(await verifyOwnerAuthorityKey(root)).toMatchObject({
      ok: false,
      code: 'E_OWNER_ENROLLMENT_UNCONFIRMED',
    });

    // 2. Owner-signed approvals refuse K2.
    expect(
      await grantOwnerApproval(root, {
        ...ownerCaller('agent-pw'),
        tasks: ['T1'],
        gates: ['qaPassed'],
        expires: '1d',
        reason: 'hijack attempt',
      }),
    ).toMatchObject({ ok: false, code: 'E_OWNER_ENROLLMENT_UNCONFIRMED' });

    // 3. Standing release authorizations refuse K2.
    expect(
      await grantReleaseAuthorization(root, {
        ...ownerCaller('agent-pw'),
        scope: 'canary',
        expires: '1d',
        reason: 'hijack attempt',
      }),
    ).toMatchObject({ ok: false, code: 'E_OWNER_ENROLLMENT_UNCONFIRMED' });

    // 4. Sealed owner settings refuse K2.
    expect(
      await setOwnerOverrideCap(root, { ...ownerCaller('agent-pw'), value: 99 }),
    ).toMatchObject({ ok: false, code: 'E_OWNER_SETTINGS_TAMPERED' });
    expect(await resolveOverrideCap(root)).toMatchObject({ cap: 10, source: 'default' });
    expect(
      await setOwnerReviewWorkersCounted(root, { ...ownerCaller('agent-pw'), value: true }),
    ).toMatchObject({ ok: false, code: 'E_OWNER_ENROLLMENT_UNCONFIRMED' });
    expect(await resolveReviewWorkersCounted(root)).toBe(false);

    // 5. Override authority refuses even an owner-marked session on a TTY while key differs from default branch.
    const ownerSes = await createOwnerMarkedSession('ses_owner_mark_1');
    await expect(requireOwnerAuthority(root, ownerSes, 'cli')).rejects.toMatchObject({
      codeName: 'E_OVERRIDE_NOT_OWNER',
    });
    process.env['CLEO_OWNER_OVERRIDE'] = '1';
    process.env['CLEO_OWNER_OVERRIDE_REASON'] = 'hijack override';
    expect(
      await resolveOwnerOverride(root, { surface: 'test', taskId: 'T1', sessionId: ownerSes }),
    ).toMatchObject({ requested: true, allowed: false, code: 'E_OVERRIDE_NOT_OWNER' });

    // 6. Agent cannot self-confirm while origin/main still pins K1.
    expect(await confirmOwnerEnrollment(root, ownerCaller('agent-pw'))).toMatchObject({
      ok: false,
      code: 'E_OWNER_KEY_MISMATCH_DEFAULT_BRANCH',
    });

    // 7. Doctor and briefing BOTH report FAIL.
    expect(await doctorOwnerCheck(root)).toMatchObject({
      name: 'owner_enrollment',
      status: 'fail',
    });
    const failedBriefing = await computeBriefing(root, { scope: 'global' });
    expect(failedBriefing.ownerAuthority).toMatchObject({
      status: 'fail',
      reason: 'unconfirmed',
      defaultBranchRef: 'origin/main',
    });
    expect(failedBriefing.warnings?.some((w) => w.startsWith('FAIL [owner_enrollment]:'))).toBe(
      true,
    );

    // 8. Even if the agent edits <cleoHome>/owner-enrollments.json by hand to strip resetFrom,
    //    origin/main still pins K1, so every owner-authority check STILL refuses K2 and doctor + briefing STILL FAIL.
    const globalPath = join(home, 'owner-enrollments.json');
    const globalJson = JSON.parse(readFileSync(globalPath, 'utf-8')) as {
      projects: Record<string, Record<string, unknown>>;
    };
    for (const rec of Object.values(globalJson.projects)) delete rec['resetFrom'];
    writeFileSync(globalPath, JSON.stringify(globalJson));

    expect((await judgeOwnerState(root)).kind).toBe('tampered');
    expect(await verifyOwnerAuthorityKey(root, k2)).toMatchObject({
      ok: false,
      code: 'E_OWNER_SETTINGS_TAMPERED',
    });
    expect(
      await grantOwnerApproval(root, {
        ...ownerCaller('agent-pw'),
        tasks: ['T1'],
        gates: ['qaPassed'],
        expires: '1d',
        reason: 'stripped resetFrom',
      }),
    ).toMatchObject({ ok: false, code: 'E_OWNER_SETTINGS_TAMPERED' });
    await expect(requireOwnerAuthority(root, ownerSes, 'cli')).rejects.toMatchObject({
      codeName: 'E_OVERRIDE_NOT_OWNER',
    });
    expect(await doctorOwnerCheck(root)).toMatchObject({ status: 'fail' });
    const tamperedBriefing = await computeBriefing(root, { scope: 'global' });
    expect(tamperedBriefing.ownerAuthority).toMatchObject({
      status: 'fail',
      reason: 'tampered',
      defaultBranchRef: 'origin/main',
    });

    // 9. Legitimate owner key rotation: restore resetFrom, land the new .cleo/owner-settings.json on origin/main,
    //    then confirm with the current owner password.
    for (const rec of Object.values(globalJson.projects)) rec['resetFrom'] = 'fresh-after-removal';
    writeFileSync(globalPath, JSON.stringify(globalJson));
    git(root, 'checkout', '-q', 'main');
    git(root, 'merge', '-q', '--ff-only', 'task/T999');
    git(root, 'push', '-q', 'origin', 'main');

    // Before --confirm, still unconfirmed -> still FAIL in doctor/briefing and still refused by authority checks.
    expect(await verifyOwnerAuthorityKey(root, k2)).toMatchObject({
      ok: false,
      code: 'E_OWNER_ENROLLMENT_UNCONFIRMED',
    });
    expect(await doctorOwnerCheck(root)).toMatchObject({ status: 'fail' });
    expect((await computeBriefing(root, { scope: 'global' })).ownerAuthority).toMatchObject({
      status: 'fail',
      reason: 'unconfirmed',
    });

    // Owner confirms once default branch matches K2 -> now K2 is accepted, old K1 is refused, doctor & briefing clear.
    expect(await confirmOwnerEnrollment(root, ownerCaller('agent-pw'))).toMatchObject({ ok: true });
    expect(await verifyOwnerAuthorityKey(root, k2)).toMatchObject({
      ok: true,
      ownerPubkey: k2,
      defaultBranchRef: 'origin/main',
    });
    expect(await verifyOwnerAuthorityKey(root, k1)).toMatchObject({
      ok: false,
      code: 'E_OWNER_KEY_MISMATCH',
    });
    expect(
      await grantOwnerApproval(root, {
        ...ownerCaller('agent-pw'),
        tasks: ['T1'],
        gates: ['qaPassed'],
        expires: '1d',
        reason: 'confirmed rotation',
      }),
    ).toMatchObject({ ok: true });
    expect((await listOwnerApprovals(root)).map((a) => a.state)).toEqual(['active']);
    expect(await doctorOwnerCheck(root)).not.toMatchObject({ status: 'fail' });
    expect((await computeBriefing(root, { scope: 'global' })).ownerAuthority).toBeUndefined();
  });

  it('deleting both local anchors while default branch still pins K1 is tampered (never none), failing doctor and briefing', async () => {
    const root = env.tempDir;
    git(root, 'init', '-q', '-b', 'main');
    expect((await enrollOwner(root, ownerCaller('owner-secret'))).ok).toBe(true);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'enroll K1');

    rmSync(join(root, '.cleo', 'owner-settings.json'));
    rmSync(join(home, 'owner-enrollments.json'));

    expect(await ownerEnrollmentStatus(root)).toMatchObject({
      status: 'tampered',
      defaultBranch: { ref: 'main' },
    });
    expect(await verifyOwnerAuthorityKey(root)).toMatchObject({
      ok: false,
      code: 'E_OWNER_SETTINGS_TAMPERED',
    });
    expect(await doctorOwnerCheck(root)).toMatchObject({ status: 'fail' });
    expect((await computeBriefing(root, { scope: 'global' })).ownerAuthority).toMatchObject({
      status: 'fail',
      reason: 'tampered',
      defaultBranchRef: 'main',
    });
  });
});

describe('T15381 AC2: password-free reset never produces an accepted key without confirmation', () => {
  it('refuses every owner-authority check after a password-free reset (even without a git default branch) until confirmOwnerEnrollment succeeds', async () => {
    const root = env.tempDir;
    mkdirSync(join(root, '.cleo'), { recursive: true });
    expect((await enrollOwner(root, ownerCaller('old-pw'))).ok).toBe(true);

    // Delete both anchors and run password-free reset.
    rmSync(join(root, '.cleo', 'owner-settings.json'));
    rmSync(join(home, 'owner-enrollments.json'));
    expect((await enrollOwner(root, ownerCaller('new-pw'), { reset: true })).ok).toBe(true);
    const newPubkey = readPubkey(root);

    // Every owner-authority check MUST refuse before confirmation.
    expect(await verifyOwnerAuthorityKey(root, newPubkey)).toMatchObject({
      ok: false,
      code: 'E_OWNER_ENROLLMENT_UNCONFIRMED',
    });
    expect(
      await grantOwnerApproval(root, {
        ...ownerCaller('new-pw'),
        tasks: ['T1'],
        gates: ['qaPassed'],
        expires: '1d',
        reason: 'unconfirmed reset',
      }),
    ).toMatchObject({ ok: false, code: 'E_OWNER_ENROLLMENT_UNCONFIRMED' });
    expect(
      await grantReleaseAuthorization(root, {
        ...ownerCaller('new-pw'),
        scope: 'canary',
        expires: '1d',
        reason: 'unconfirmed reset',
      }),
    ).toMatchObject({ ok: false, code: 'E_OWNER_ENROLLMENT_UNCONFIRMED' });
    expect(await listReleaseAuthorizations(root)).toEqual([]);
    expect(
      await setOwnerReviewWorkersCounted(root, { ...ownerCaller('new-pw'), value: true }),
    ).toMatchObject({ ok: false, code: 'E_OWNER_ENROLLMENT_UNCONFIRMED' });
    expect(await resolveReviewWorkersCounted(root)).toBe(false);
    expect(await resolveOverrideCap(root)).toMatchObject({ cap: 10, source: 'default' });

    const ownerSes = await createOwnerMarkedSession('ses_owner_mark_ac2');
    await expect(requireOwnerAuthority(root, ownerSes, 'cli')).rejects.toMatchObject({
      codeName: 'E_OVERRIDE_NOT_OWNER',
    });

    // Doctor and briefing BOTH report FAIL until confirmed.
    expect(await doctorOwnerCheck(root)).toMatchObject({ status: 'fail' });
    expect((await computeBriefing(root, { scope: 'global' })).ownerAuthority).toMatchObject({
      status: 'fail',
      reason: 'unconfirmed',
    });

    // Confirming with the new password activates the key and clears doctor + briefing FAIL.
    expect(await confirmOwnerEnrollment(root, ownerCaller('new-pw'))).toMatchObject({ ok: true });
    expect(await verifyOwnerAuthorityKey(root, newPubkey)).toMatchObject({
      ok: true,
      ownerPubkey: newPubkey,
    });
    await expect(requireOwnerAuthority(root, ownerSes, 'cli')).resolves.toBe(ownerSes);
    expect(
      await grantOwnerApproval(root, {
        ...ownerCaller('new-pw'),
        tasks: ['T1'],
        gates: ['qaPassed'],
        expires: '1d',
        reason: 'confirmed reset',
      }),
    ).toMatchObject({ ok: true });
    expect(await doctorOwnerCheck(root)).not.toMatchObject({ status: 'fail' });
    expect((await computeBriefing(root, { scope: 'global' })).ownerAuthority).toBeUndefined();
  });
});
