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

import { drainWarnings } from '../../output.js';
import {
  grantReleaseAuthorization,
  listReleaseAuthorizations,
} from '../../release/authorization.js';
import { computeBriefing } from '../../sessions/briefing.js';
import { hasOwnerHistory } from '../../sessions/owner-history.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createSession, setSessionOwnerAuthToken } from '../../store/session-store.js';
import { resetDbState } from '../../store/sqlite.js';
import { getSystemHealth } from '../../system/health.js';
import {
  confirmOwnerEnrollment,
  enrollOwner,
  judgeOwnerState,
  ownerEnrollmentStatus,
  ownerKey,
  projectKey,
  readDefaultBranchOwnerSettings,
  resolveOverrideCap,
  setOwnerOverrideCap,
  verifyOwnerAuthorityKey,
  writeSealedOwnerSetting,
} from '../override-cap-setting.js';
import { grantOwnerApproval, listOwnerApprovals } from '../owner-approval.js';
import { createOwnerAuthVerifier, OWNER_SESSION_MARK } from '../owner-override-auth.js';
import { requireOwnerAuthority, resolveOwnerOverride } from '../owner-override-authority.js';
import {
  resolveReviewWorkersCounted,
  setOwnerReviewWorkersCounted,
} from '../review-workers-setting.js';

vi.mock('../../sessions/owner-history.js', { spy: true });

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
  it('reports undetermined owner history as unknown, never as no owner (T15476)', async () => {
    const root = env.tempDir;
    git(root, 'init', '-q', '-b', 'main');
    vi.mocked(hasOwnerHistory).mockResolvedValueOnce('unknown');
    drainWarnings();
    const briefing = await computeBriefing(root, { scope: 'global' });
    expect(briefing.ownerAuthority).toMatchObject({
      status: 'unknown',
      reason: 'history-unproven',
    });
    const line = briefing.warnings?.find((w) => w.startsWith('W_OWNER_HISTORY_UNKNOWN:'));
    expect(line).toContain('cleo doctor');
    expect(drainWarnings()).toContainEqual(
      expect.objectContaining({ code: 'W_OWNER_HISTORY_UNKNOWN', severity: 'warn' }),
    );
  });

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

    // Attack: on a feature branch (non-main), agent deletes BOTH anchors and re-keys to K2 in a pty with no CLEO_AGENT_ROLE.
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

describe('T15381 adversarial review bypass regressions (ctx_f9b57f06cb50)', () => {
  it('bypass 1 (git replace): ignores replace objects that swap the default-branch owner-settings blob', async () => {
    const root = env.tempDir;
    git(root, 'init', '-q', '-b', 'main');
    expect((await enrollOwner(root, ownerCaller('owner-secret'))).ok).toBe(true);
    const k1 = readPubkey(root);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'enroll K1');

    // Capture the real blob hash on main, then construct a forged K2 blob and install a git replace object.
    const realBlob = execFileSync('git', ['rev-parse', 'main:.cleo/owner-settings.json'], {
      cwd: root,
      encoding: 'utf-8',
    }).trim();
    const forgedPubkey = 'ef'.repeat(32);
    const forgedJson = JSON.stringify({
      schemaVersion: 1,
      ownerPubkey: forgedPubkey,
      salt: '11'.repeat(16),
      settings: {},
      enrolledAt: new Date().toISOString(),
      sessionId: 'ses_forged',
      tty: null,
      parent: null,
    });
    const forgedBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: root,
      input: forgedJson,
      encoding: 'utf-8',
    }).trim();
    git(root, 'replace', realBlob, forgedBlob);

    // Without --no-replace-objects, `git show` returns forgedPubkey; owner-authority MUST ignore replace objects and read K1.
    expect(readDefaultBranchOwnerSettings(root)).toMatchObject({
      state: 'present',
      ownerPubkey: k1,
    });
    expect(await verifyOwnerAuthorityKey(root, forgedPubkey)).toMatchObject({
      ok: false,
      code: 'E_OWNER_KEY_MISMATCH',
    });
    expect(await verifyOwnerAuthorityKey(root, k1)).toMatchObject({
      ok: true,
      ownerPubkey: k1,
    });
  });

  it('bypass 2 (silent first enroll): first enrollment in a git repo with no tracked default-branch file is FAIL in doctor and briefing and refused by authority checks until committed to default branch', async () => {
    const root = env.tempDir;
    git(root, 'init', '-q', '-b', 'main');
    writeFileSync(join(root, 'README.md'), 'seed\n');
    git(root, 'add', 'README.md');
    git(root, 'commit', '-q', '-m', 'seed');

    const enrolled = await enrollOwner(root, ownerCaller('agent-first-pw'));
    expect(enrolled).toMatchObject({ ok: true, unconfirmed: true });
    expect(enrolled.ok && enrolled.notice).toMatch(
      /owner enrolled .* by session ses_owner_\d+; not yet confirmed/,
    );
    const firstKey = readPubkey(root);

    // Status, doctor, and briefing MUST report FAIL ("owner enrolled <time> by session <id>; not yet confirmed").
    const status = await ownerEnrollmentStatus(root);
    expect(status.status).toBe('unconfirmed');
    expect(status.message).toMatch(/owner enrolled .* by session ses_owner_\d+; not yet confirmed/);
    expect(await doctorOwnerCheck(root)).toMatchObject({ status: 'fail' });
    const briefing = await computeBriefing(root, { scope: 'global' });
    expect(briefing.ownerAuthority).toMatchObject({ status: 'fail', reason: 'unconfirmed' });
    expect(briefing.ownerAuthority?.message).toMatch(
      /owner enrolled .* by session ses_owner_\d+; not yet confirmed/,
    );

    // Every owner-authority check MUST refuse while unconfirmed, and self-confirm without committing to default branch MUST refuse.
    expect(await verifyOwnerAuthorityKey(root, firstKey)).toMatchObject({
      ok: false,
      code: 'E_OWNER_ENROLLMENT_UNCONFIRMED',
    });
    expect(
      await grantOwnerApproval(root, {
        ...ownerCaller('agent-first-pw'),
        tasks: ['T1'],
        gates: ['qaPassed'],
        expires: '1d',
        reason: 'silent first enroll hijack',
      }),
    ).toMatchObject({ ok: false, code: 'E_OWNER_ENROLLMENT_UNCONFIRMED' });
    expect(await confirmOwnerEnrollment(root, ownerCaller('agent-first-pw'))).toMatchObject({
      ok: false,
    });
    const ownerSes = await createOwnerMarkedSession('ses_first_enroll');
    await expect(requireOwnerAuthority(root, ownerSes, 'cli')).rejects.toMatchObject({
      codeName: 'E_OVERRIDE_NOT_OWNER',
    });

    // Committing .cleo/owner-settings.json on the default branch confirms the first enrollment.
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'commit first owner enrollment');
    expect(await verifyOwnerAuthorityKey(root, firstKey)).toMatchObject({
      ok: true,
      ownerPubkey: firstKey,
    });
    expect(await doctorOwnerCheck(root)).not.toMatchObject({ status: 'fail' });
    expect((await computeBriefing(root, { scope: 'global' })).ownerAuthority).toBeUndefined();
  });

  it('bypass 3 (deletion on default branch): deleting .cleo/owner-settings.json on the default branch is treated as tampering (FAIL, refuse, no self-confirm) and setOwnerOverrideCap reports tampered rather than not-enrolled', async () => {
    const root = env.tempDir;
    git(root, 'init', '-q', '-b', 'main');
    expect((await enrollOwner(root, ownerCaller('owner-secret'))).ok).toBe(true);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'enroll K1');

    // Delete from default branch and remove global anchor.
    git(root, 'rm', '-q', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'delete owner settings');
    rmSync(join(home, 'owner-enrollments.json'));

    // Finding 4: setOwnerOverrideCap must judge owner state first and report tampered (NOT E_OWNER_NOT_ENROLLED).
    expect(
      await setOwnerOverrideCap(root, { ...ownerCaller('agent-pw'), value: 50 }),
    ).toMatchObject({ ok: false, code: 'E_OWNER_SETTINGS_TAMPERED' });

    // Re-enrolling after deletion on the default branch stays tampered; self-confirm is refused.
    expect((await enrollOwner(root, ownerCaller('agent-pw'))).ok).toBe(true);
    expect((await judgeOwnerState(root)).kind).toBe('tampered');
    expect(await verifyOwnerAuthorityKey(root)).toMatchObject({
      ok: false,
      code: 'E_OWNER_SETTINGS_TAMPERED',
    });
    expect(await confirmOwnerEnrollment(root, ownerCaller('agent-pw'))).toMatchObject({
      ok: false,
      code: 'E_OWNER_SETTINGS_TAMPERED',
    });
    expect(await doctorOwnerCheck(root)).toMatchObject({ status: 'fail' });
    expect((await computeBriefing(root, { scope: 'global' })).ownerAuthority).toMatchObject({
      status: 'fail',
      reason: 'tampered',
    });
  });

  it('bypass 4 (detached worktree): owner-authority checks fail closed in a detached HEAD worktree', async () => {
    const root = env.tempDir;
    git(root, 'init', '-q', '-b', 'main');
    expect((await enrollOwner(root, ownerCaller('owner-secret'))).ok).toBe(true);
    const k1 = readPubkey(root);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'enroll K1');

    git(root, 'checkout', '-q', '--detach', 'HEAD');

    expect((await judgeOwnerState(root)).kind).toBe('tampered');
    expect(await verifyOwnerAuthorityKey(root, k1)).toMatchObject({
      ok: false,
      code: 'E_OWNER_SETTINGS_TAMPERED',
    });
    const ownerSes = await createOwnerMarkedSession('ses_detached');
    await expect(requireOwnerAuthority(root, ownerSes, 'cli')).rejects.toMatchObject({
      codeName: 'E_OVERRIDE_NOT_OWNER',
    });
    expect(await doctorOwnerCheck(root)).toMatchObject({ status: 'fail' });
    expect((await computeBriefing(root, { scope: 'global' })).ownerAuthority).toMatchObject({
      status: 'fail',
      reason: 'tampered',
    });
  });

  it('bypass 5 (non-main linked worktree): owner-authority checks fail closed in a linked non-main worktree', async () => {
    const root = env.tempDir;
    git(root, 'init', '-q', '-b', 'main');
    expect((await enrollOwner(root, ownerCaller('owner-secret'))).ok).toBe(true);
    const k1 = readPubkey(root);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'enroll K1');

    const wtDir = mkdtempSync(join(tmpdir(), 't15381-wt-'));
    rmSync(wtDir, { recursive: true, force: true });
    try {
      git(root, 'worktree', 'add', '-q', '-b', 'task/non-main', wtDir);

      expect((await judgeOwnerState(wtDir)).kind).toBe('tampered');
      expect(await verifyOwnerAuthorityKey(wtDir, k1)).toMatchObject({
        ok: false,
        code: 'E_OWNER_SETTINGS_TAMPERED',
      });
      expect(await enrollOwner(wtDir, ownerCaller('agent-pw'), { reset: true })).toMatchObject({
        ok: false,
        code: 'E_OWNER_WORKTREE_NOT_DEFAULT',
      });
      expect((await ownerEnrollmentStatus(wtDir)).status).toBe('tampered');
    } finally {
      try {
        git(root, 'worktree', 'remove', '--force', wtDir);
      } catch {
        rmSync(wtDir, { recursive: true, force: true });
      }
    }
  });

  it('bypass 6 (origin/HEAD guard & unsigned default-branch rotation): rejects origin/HEAD pointing outside refs/remotes/origin/ and flags unsigned default-branch key changes as FAIL', async () => {
    const root = env.tempDir;
    originDir = mkdtempSync(join(tmpdir(), 't15381-origin-guard-'));
    git(originDir, 'init', '-q', '--bare', '-b', 'main');
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'remote', 'add', 'origin', originDir);

    expect((await enrollOwner(root, ownerCaller('owner-secret'))).ok).toBe(true);
    const k1 = readPubkey(root);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'enroll K1');
    git(root, 'push', '-q', '-u', 'origin', 'main');
    git(root, 'remote', 'set-head', 'origin', 'main');

    // Attack A: point refs/remotes/origin/HEAD at a local branch outside refs/remotes/origin/.
    git(root, 'branch', 'evil-local');
    git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/heads/evil-local');
    expect(readDefaultBranchOwnerSettings(root)).toMatchObject({ state: 'invalid' });
    expect(await verifyOwnerAuthorityKey(root, k1)).toMatchObject({
      ok: false,
      code: 'E_OWNER_SETTINGS_TAMPERED',
    });
    expect(await doctorOwnerCheck(root)).toMatchObject({ status: 'fail' });
    expect((await computeBriefing(root, { scope: 'global' })).ownerAuthority).toMatchObject({
      status: 'fail',
      reason: 'tampered',
    });

    // Restore valid origin/HEAD.
    git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    expect(await verifyOwnerAuthorityKey(root, k1)).toMatchObject({ ok: true, ownerPubkey: k1 });

    // Attack B: an agent merges an unsigned key replacement K2 to origin/main (no signature from K1).
    rmSync(join(root, '.cleo', 'owner-settings.json'));
    rmSync(join(home, 'owner-enrollments.json'));
    expect((await enrollOwner(root, ownerCaller('agent-pw'), { reset: true })).ok).toBe(true);
    const k2 = readPubkey(root);
    // Strip local resetFrom to simulate another checkout pulling the forged main commit.
    const gPath = join(home, 'owner-enrollments.json');
    const gJson = JSON.parse(readFileSync(gPath, 'utf-8')) as {
      projects: Record<string, Record<string, unknown>>;
    };
    for (const rec of Object.values(gJson.projects)) delete rec['resetFrom'];
    writeFileSync(gPath, JSON.stringify(gJson));
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'unsigned key rotation to K2');
    git(root, 'push', '-q', 'origin', 'main');

    // Unsigned key change on default branch MUST fail doctor/briefing and refuse owner-authority checks!
    expect(await verifyOwnerAuthorityKey(root, k2)).toMatchObject({
      ok: false,
      code: 'E_OWNER_ENROLLMENT_UNCONFIRMED',
    });
    expect(await doctorOwnerCheck(root)).toMatchObject({ status: 'fail' });
    expect((await computeBriefing(root, { scope: 'global' })).ownerAuthority).toMatchObject({
      status: 'fail',
      reason: 'unconfirmed',
    });

    // Contrast: a password-proven reset signs the rotation with the previous key (K2 -> K3), which IS accepted once pushed.
    expect(await confirmOwnerEnrollment(root, ownerCaller('agent-pw'))).toMatchObject({ ok: true });
    expect((await enrollOwner(root, ownerCaller('agent-pw'), { reset: true })).ok).toBe(true);
    const k3 = readPubkey(root);
    expect(k3).not.toBe(k2);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'signed key rotation K2 -> K3');
    git(root, 'push', '-q', 'origin', 'main');

    expect(await verifyOwnerAuthorityKey(root, k3)).toMatchObject({
      ok: true,
      ownerPubkey: k3,
    });
    expect(await doctorOwnerCheck(root)).not.toMatchObject({ status: 'fail' });
    expect((await computeBriefing(root, { scope: 'global' })).ownerAuthority).toBeUndefined();
  });
});

describe('T15381 re-review regressions (ctx_a1613f978048)', () => {
  it('finding 1 (double reset): unconfirmed resetFrom is sticky across repeated --reset calls and an unconfirmed key never signs a rotation', async () => {
    const root = env.tempDir;
    mkdirSync(join(root, '.cleo'), { recursive: true });
    expect((await enrollOwner(root, ownerCaller('old-pw'))).ok).toBe(true);

    // Delete both anchors -> first password-free reset creates unconfirmed K2.
    rmSync(join(root, '.cleo', 'owner-settings.json'));
    rmSync(join(home, 'owner-enrollments.json'));
    expect(await enrollOwner(root, ownerCaller('k2-pw'), { reset: true })).toMatchObject({
      ok: true,
      unconfirmed: true,
    });

    // Second --reset proving K2 against itself MUST keep unconfirmed state sticky and MUST NOT attach a rotation signature.
    expect(await enrollOwner(root, ownerCaller('k2-pw'), { reset: true })).toMatchObject({
      ok: true,
      unconfirmed: true,
    });
    const k3File = JSON.parse(
      readFileSync(join(root, '.cleo', 'owner-settings.json'), 'utf-8'),
    ) as {
      ownerPubkey: string;
      rotation?: unknown;
    };
    expect(k3File.rotation).toBeUndefined();
    expect((await judgeOwnerState(root)).kind).toBe('unconfirmed');
    expect(await verifyOwnerAuthorityKey(root, k3File.ownerPubkey)).toMatchObject({
      ok: false,
      code: 'E_OWNER_ENROLLMENT_UNCONFIRMED',
    });
    expect(await doctorOwnerCheck(root)).toMatchObject({ status: 'fail' });
    expect((await computeBriefing(root, { scope: 'global' })).ownerAuthority).toMatchObject({
      status: 'fail',
      reason: 'unconfirmed',
    });
  });

  it('finding 2a (two commits of same unsigned K2): whole-history check refuses even when tip and parent hold the same unsigned K2', async () => {
    const root = env.tempDir;
    git(root, 'init', '-q', '-b', 'main');
    expect((await enrollOwner(root, ownerCaller('k1-pw'))).ok).toBe(true);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'c0: enroll K1');

    // Unsigned K2 committed once, then touched again in a second commit with the same K2.
    rmSync(join(root, '.cleo', 'owner-settings.json'));
    rmSync(join(home, 'owner-enrollments.json'));
    expect((await enrollOwner(root, ownerCaller('k2-pw'), { reset: true })).ok).toBe(true);
    const k2 = readPubkey(root);
    const gPath = join(home, 'owner-enrollments.json');
    const gJson = JSON.parse(readFileSync(gPath, 'utf-8')) as {
      projects: Record<string, Record<string, unknown>>;
    };
    for (const rec of Object.values(gJson.projects)) delete rec['resetFrom'];
    writeFileSync(gPath, JSON.stringify(gJson));

    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'c1: unsigned K2');
    // Second commit with same K2 (different timestamp) would fool a naive `git log -n 2` check!
    const f = JSON.parse(readFileSync(join(root, '.cleo', 'owner-settings.json'), 'utf-8')) as {
      enrolledAt: string;
    };
    f.enrolledAt = new Date(Date.now() + 1000).toISOString();
    writeFileSync(join(root, '.cleo', 'owner-settings.json'), JSON.stringify(f));
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'c2: repeat K2');

    expect(await verifyOwnerAuthorityKey(root, k2)).toMatchObject({
      ok: false,
      code: 'E_OWNER_ENROLLMENT_UNCONFIRMED',
    });
    expect(await doctorOwnerCheck(root)).toMatchObject({ status: 'fail' });
  });

  it('finding 2b (corrupt intermediate commit): whole-history check fails closed as tampered', async () => {
    const root = env.tempDir;
    git(root, 'init', '-q', '-b', 'main');
    expect((await enrollOwner(root, ownerCaller('k1-pw'))).ok).toBe(true);
    const k1 = readPubkey(root);
    const k1Bytes = readFileSync(join(root, '.cleo', 'owner-settings.json'), 'utf-8');
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'c0: enroll K1');

    // Corrupt intermediate commit, then restore K1.
    writeFileSync(join(root, '.cleo', 'owner-settings.json'), '{corrupt json');
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'c1: corrupt');
    writeFileSync(join(root, '.cleo', 'owner-settings.json'), k1Bytes);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'c2: restore K1');

    expect((await judgeOwnerState(root)).kind).toBe('tampered');
    expect(await verifyOwnerAuthorityKey(root, k1)).toMatchObject({
      ok: false,
      code: 'E_OWNER_SETTINGS_TAMPERED',
    });
  });

  it('finding 2c (unconfirmed K2->K3 chain): a signed K2->K3 rotation cannot launder an earlier unsigned K1->K2 jump', async () => {
    const root = env.tempDir;
    git(root, 'init', '-q', '-b', 'main');
    expect((await enrollOwner(root, ownerCaller('k1-pw'))).ok).toBe(true);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'c0: enroll K1');

    // Commit unsigned K2 at c1.
    rmSync(join(root, '.cleo', 'owner-settings.json'));
    rmSync(join(home, 'owner-enrollments.json'));
    expect((await enrollOwner(root, ownerCaller('k2-pw'), { reset: true })).ok).toBe(true);
    const k2File = JSON.parse(
      readFileSync(join(root, '.cleo', 'owner-settings.json'), 'utf-8'),
    ) as {
      ownerPubkey: string;
      salt: string;
    };
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'c1: unsigned K2');
    const c1Sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf-8',
    }).trim();

    // Forge a valid signature from K2 -> K3 bound to c1Sha and commit K3 at c2.
    const { signAuditLine } = await import('../../identity/cleo-identity.js');
    const k2Signer = await ownerKey('k2-pw', k2File.salt);
    const k3Salt = '22'.repeat(16);
    const k3Signer = await ownerKey('k3-pw', k3Salt);
    const enrolledAt = new Date().toISOString();
    const payload = JSON.stringify({
      kind: 'owner-key-rotation',
      project: projectKey(root),
      previousOwnerPubkey: k2File.ownerPubkey,
      ownerPubkey: k3Signer.pubkeyHex,
      previousCommit: c1Sha,
      salt: k3Salt,
      enrolledAt,
    });
    const { sig } = await signAuditLine(k2Signer, payload);
    const k3Json = {
      schemaVersion: 1,
      ownerPubkey: k3Signer.pubkeyHex,
      salt: k3Salt,
      settings: {},
      enrolledAt,
      sessionId: 'ses_k3',
      tty: null,
      parent: null,
      rotation: {
        previousOwnerPubkey: k2File.ownerPubkey,
        previousCommit: c1Sha,
        previousKeySig: sig,
      },
    };
    writeFileSync(join(root, '.cleo', 'owner-settings.json'), JSON.stringify(k3Json));
    const gPath = join(home, 'owner-enrollments.json');
    const gJson = JSON.parse(readFileSync(gPath, 'utf-8')) as {
      projects: Record<string, Record<string, unknown>>;
    };
    for (const rec of Object.values(gJson.projects)) {
      rec['ownerPubkey'] = k3Signer.pubkeyHex;
      rec['salt'] = k3Salt;
      delete rec['resetFrom'];
    }
    writeFileSync(gPath, JSON.stringify(gJson));
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'c2: K2->K3 signed');

    // Whole-history walk stops at unsigned c1 (K1->K2) -> MUST REFUSE K3!
    expect(await verifyOwnerAuthorityKey(root, k3Signer.pubkeyHex)).toMatchObject({
      ok: false,
      code: 'E_OWNER_ENROLLMENT_UNCONFIRMED',
    });
    expect(await doctorOwnerCheck(root)).toMatchObject({ status: 'fail' });
  });

  it('finding 2d (replay attack): replaying an old K1->K2 rotation blob after a later commit fails previousCommit binding', async () => {
    const root = env.tempDir;
    git(root, 'init', '-q', '-b', 'main');
    expect((await enrollOwner(root, ownerCaller('k1-pw'))).ok).toBe(true);
    const k1Bytes = readFileSync(join(root, '.cleo', 'owner-settings.json'), 'utf-8');
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'c0: enroll K1');

    // Valid signed rotation K1 -> K2 at c1.
    expect((await enrollOwner(root, ownerCaller('k1-pw'), { reset: true })).ok).toBe(true);
    const k2 = readPubkey(root);
    const k2Bytes = readFileSync(join(root, '.cleo', 'owner-settings.json'), 'utf-8');
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'c1: signed K1->K2');
    expect(await verifyOwnerAuthorityKey(root, k2)).toMatchObject({ ok: true, ownerPubkey: k2 });

    // Replay old K1 at c2, then replay old K1->K2 blob at c3 (whose previousCommit points to c0, not c2!).
    writeFileSync(join(root, '.cleo', 'owner-settings.json'), k1Bytes);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'c2: replay K1');
    writeFileSync(join(root, '.cleo', 'owner-settings.json'), k2Bytes);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'c3: replay K1->K2');

    expect(await verifyOwnerAuthorityKey(root, k2)).toMatchObject({
      ok: false,
      code: 'E_OWNER_ENROLLMENT_UNCONFIRMED',
    });
    expect(await doctorOwnerCheck(root)).toMatchObject({ status: 'fail' });
  });

  it('finding 3 (never trust .cleo/config.json git.defaultBranch): ignores config.json and fails closed when origin has only origin/evil', async () => {
    const root = env.tempDir;
    originDir = mkdtempSync(join(tmpdir(), 't15381-origin-cfg-'));
    git(originDir, 'init', '-q', '--bare', '-b', 'main');
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'remote', 'add', 'origin', originDir);

    expect((await enrollOwner(root, ownerCaller('owner-secret'))).ok).toBe(true);
    const k1 = readPubkey(root);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'enroll K1 on main');
    git(root, 'push', '-q', 'origin', 'main');

    // Push an evil branch to origin with a forged K2, delete origin/HEAD, and edit .cleo/config.json to point at evil.
    git(root, 'checkout', '-q', '-b', 'evil');
    writeFileSync(
      join(root, '.cleo', 'owner-settings.json'),
      JSON.stringify({
        schemaVersion: 1,
        ownerPubkey: 'aa'.repeat(32),
        salt: '00'.repeat(16),
        settings: {},
        enrolledAt: new Date().toISOString(),
        sessionId: 'ses_evil',
        tty: null,
        parent: null,
      }),
    );
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'forged K2 on evil');
    git(root, 'push', '-q', 'origin', 'evil');
    git(root, 'checkout', '-q', 'main');
    writeFileSync(
      join(root, '.cleo', 'config.json'),
      JSON.stringify({ git: { defaultBranch: 'evil' } }),
    );

    // Must resolve origin/main (K1), NEVER origin/evil from editable .cleo/config.json!
    expect(readDefaultBranchOwnerSettings(root)).toMatchObject({
      state: 'present',
      ref: 'origin/main',
      ownerPubkey: k1,
    });

    // If origin/main is absent and only origin/evil exists, MUST return invalid (FAIL), never consult config.json.
    git(root, 'update-ref', '-d', 'refs/remotes/origin/main');
    expect(readDefaultBranchOwnerSettings(root)).toMatchObject({ state: 'invalid' });
    expect(await verifyOwnerAuthorityKey(root, k1)).toMatchObject({
      ok: false,
      code: 'E_OWNER_SETTINGS_TAMPERED',
    });
  });

  it('finding 4 (unpushed origin + readSettings preserves rotation): owner can enroll in an unpushed origin repo and sealing preserves rotation', async () => {
    const root = env.tempDir;
    originDir = mkdtempSync(join(tmpdir(), 't15381-unpushed-origin-'));
    git(originDir, 'init', '-q', '--bare', '-b', 'main');
    git(root, 'init', '-q', '-b', 'main');
    writeFileSync(join(root, 'README.md'), 'seed\n');
    git(root, 'add', 'README.md');
    git(root, 'commit', '-q', '-m', 'local seed commit before first push');
    git(root, 'remote', 'add', 'origin', originDir);

    // Unenrolled repo with an unpushed origin must NOT falsely fail doctor.
    expect(await doctorOwnerCheck(root)).not.toMatchObject({ status: 'fail' });

    // Owner can perform first enroll before pushing; stays unconfirmed until committed and pushed to origin/main.
    const first = await enrollOwner(root, ownerCaller('owner-pw'));
    expect(first).toMatchObject({ ok: true, unconfirmed: true });
    const k1 = readPubkey(root);
    expect(await verifyOwnerAuthorityKey(root, k1)).toMatchObject({
      ok: false,
      code: 'E_OWNER_ENROLLMENT_UNCONFIRMED',
    });

    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'enroll K1');
    git(root, 'push', '-q', '-u', 'origin', 'main');
    expect(await verifyOwnerAuthorityKey(root, k1)).toMatchObject({ ok: true, ownerPubkey: k1 });

    // Rotate K1 -> K2 (signed), seal a setting BEFORE committing, and verify rotation is preserved!
    expect((await enrollOwner(root, ownerCaller('owner-pw'), { reset: true })).ok).toBe(true);
    const k2Before = JSON.parse(
      readFileSync(join(root, '.cleo', 'owner-settings.json'), 'utf-8'),
    ) as {
      ownerPubkey: string;
      salt: string;
      rotation?: { previousOwnerPubkey: string; previousCommit: string; previousKeySig: string };
    };
    expect(k2Before.rotation).toBeDefined();
    const k2Signer = await ownerKey('owner-pw', k2Before.salt);
    await writeSealedOwnerSetting(root, 'release.authorizationRevocations', 1, k2Signer);

    const k2After = JSON.parse(
      readFileSync(join(root, '.cleo', 'owner-settings.json'), 'utf-8'),
    ) as {
      rotation?: { previousOwnerPubkey: string; previousCommit: string; previousKeySig: string };
    };
    expect(k2After.rotation).toEqual(k2Before.rotation);

    // Committing and pushing the sealed+rotated file still passes whole-history verification.
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'signed K1->K2 with sealed setting');
    git(root, 'push', '-q', 'origin', 'main');
    expect(await verifyOwnerAuthorityKey(root, k2Before.ownerPubkey)).toMatchObject({
      ok: true,
      ownerPubkey: k2Before.ownerPubkey,
    });
  });
});

describe('T15381 round-3 review regressions (ctx_5693f68b5028)', () => {
  it('finding 1 (foxtrot merge bypass): refuses unsigned K2 introduced via pre-enrollment branch + git merge -s ours main fast-forwarded to main', async () => {
    const root = env.tempDir;
    git(root, 'init', '-q', '-b', 'main');
    writeFileSync(join(root, 'README.md'), 'pre-enrollment seed\n');
    git(root, 'add', 'README.md');
    git(root, 'commit', '-q', '-m', 'C0 pre-enrollment');
    const preEnrollSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf-8',
      env: GIT_ENV,
    }).trim();

    // Legitimate owner enrolls K1 on main (C1).
    expect((await enrollOwner(root, ownerCaller('owner-pw'))).ok).toBe(true);
    const k1 = readPubkey(root);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'C1 enroll K1');
    expect(await verifyOwnerAuthorityKey(root, k1)).toMatchObject({ ok: true, ownerPubkey: k1 });

    // Attacker branches from pre-enrollment C0, adds unsigned K2, runs
    // `git merge -s ours main` (so M^1 = K2, M^2 = K1), and fast-forwards main.
    git(root, 'checkout', '-q', '-b', 'evil', preEnrollSha);
    rmSync(join(home, 'owner-enrollments.json'), { force: true });
    const k2Salt = 'foxtrot-k2-salt';
    const k2Key = await ownerKey('attacker-pw', k2Salt);
    const k2File = {
      schemaVersion: 1,
      ownerPubkey: k2Key.pubkeyHex,
      salt: k2Salt,
      enrolledAt: new Date().toISOString(),
      sessionId: 'ses_attacker',
      tty: null,
      parent: null,
    };
    writeFileSync(join(root, '.cleo', 'owner-settings.json'), JSON.stringify(k2File, null, 2));
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'B1 unsigned K2 on pre-enrollment branch');
    git(
      root,
      'merge',
      '-q',
      '-s',
      'ours',
      'main',
      '-m',
      'M foxtrot merge hiding K1 on second parent',
    );
    git(root, 'checkout', '-q', 'main');
    git(root, 'merge', '-q', '--ff-only', 'evil');

    // Attacker aligns global enrollment record to K2 with no resetFrom.
    writeFileSync(
      join(home, 'owner-enrollments.json'),
      JSON.stringify({
        schemaVersion: 1,
        projects: {
          [projectKey(root)]: {
            ownerPubkey: k2Key.pubkeyHex,
            fingerprint: k2Key.pubkeyHex.slice(0, 12),
            salt: k2Salt,
            enrolledAt: k2File.enrolledAt,
            sessionId: 'ses_attacker',
            tty: null,
            parent: null,
          },
        },
      }),
    );

    // Must detect K1 on M^2 and refuse K2 as unsigned-rotation!
    expect(await judgeOwnerState(root)).toMatchObject({
      kind: 'unconfirmed',
      reason: 'unsigned-rotation',
    });
    expect(await verifyOwnerAuthorityKey(root, k2Key.pubkeyHex)).toMatchObject({
      ok: false,
      code: 'E_OWNER_ENROLLMENT_UNCONFIRMED',
    });
    expect(await ownerEnrollmentStatus(root)).toMatchObject({ status: 'unconfirmed' });
    expect(await doctorOwnerCheck(root)).toMatchObject({ status: 'fail' });
  });

  it('finding 2 (batch history + ref-SHA cache): accepts legitimate --no-ff PR rotation merge, serves repeated checks from cache, and invalidates immediately when ref SHA advances', async () => {
    const root = env.tempDir;
    git(root, 'init', '-q', '-b', 'main');
    writeFileSync(join(root, 'README.md'), 'seed\n');
    git(root, 'add', 'README.md');
    git(root, 'commit', '-q', '-m', 'C0 seed');

    // Enroll K1 on main (C1).
    expect((await enrollOwner(root, ownerCaller('owner-pw'))).ok).toBe(true);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'C1 enroll K1');
    const c1 = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf-8',
      env: GIT_ENV,
    }).trim();

    // Legitimate --no-ff PR merge of a signed K1 -> K2 rotation (M^1 = C1(K1), M^2 = R1(K2)).
    git(root, 'checkout', '-q', '-b', 'rotate-pr', c1);
    expect((await enrollOwner(root, ownerCaller('owner-pw'), { reset: true })).ok).toBe(true);
    const k2 = readPubkey(root);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'R1 signed K1->K2');
    git(root, 'checkout', '-q', 'main');
    git(root, 'merge', '-q', '--no-ff', 'rotate-pr', '-m', 'M1 merge signed rotation PR');

    // Also merge an older feature branch branched from C1 (still holding K1) into main (holding K2).
    git(root, 'checkout', '-q', '-b', 'stale-feat', c1);
    writeFileSync(join(root, 'README.md'), 'feature change\n');
    git(root, 'add', 'README.md');
    git(root, 'commit', '-q', '-m', 'F1 unrelated change on stale branch');
    git(root, 'checkout', '-q', 'main');
    git(root, 'merge', '-q', '--no-ff', 'stale-feat', '-m', 'M2 merge stale branch');

    // First check warms the ref-SHA cache; repeated calls must stay ok.
    expect(await judgeOwnerState(root)).toMatchObject({ kind: 'ok' });
    expect(await judgeOwnerState(root)).toMatchObject({ kind: 'ok' });
    expect(await verifyOwnerAuthorityKey(root, k2)).toMatchObject({ ok: true, ownerPubkey: k2 });

    // Advance default branch ref SHA with an unsigned K3 -> cache MUST invalidate immediately.
    const k3Salt = 'unsigned-k3-after-cache';
    const k3Key = await ownerKey('attacker-pw-3', k3Salt);
    const k3File = {
      schemaVersion: 1,
      ownerPubkey: k3Key.pubkeyHex,
      salt: k3Salt,
      enrolledAt: new Date().toISOString(),
      sessionId: 'ses_attacker',
      tty: null,
      parent: null,
    };
    writeFileSync(join(root, '.cleo', 'owner-settings.json'), JSON.stringify(k3File, null, 2));
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'unsigned K3 invalidates ref-SHA cache');
    writeFileSync(
      join(home, 'owner-enrollments.json'),
      JSON.stringify({
        schemaVersion: 1,
        projects: {
          [projectKey(root)]: {
            ownerPubkey: k3Key.pubkeyHex,
            fingerprint: k3Key.pubkeyHex.slice(0, 12),
            salt: k3Salt,
            enrolledAt: k3File.enrolledAt,
            sessionId: 'ses_attacker',
            tty: null,
            parent: null,
          },
        },
      }),
    );

    expect(await judgeOwnerState(root)).toMatchObject({
      kind: 'unconfirmed',
      reason: 'unsigned-rotation',
    });
    expect(await verifyOwnerAuthorityKey(root, k3Key.pubkeyHex)).toMatchObject({
      ok: false,
      code: 'E_OWNER_ENROLLMENT_UNCONFIRMED',
    });
  });
});

describe('T15381 round-4 review regressions (ctx_36a78f98df8b)', () => {
  it('rotation PR landing after an unrelated merge on main succeeds (--simplify-merges keeps previousCommit on C1)', async () => {
    const root = env.tempDir;
    git(root, 'init', '-q', '-b', 'main');
    writeFileSync(join(root, 'README.md'), 'seed\n');
    git(root, 'add', 'README.md');
    git(root, 'commit', '-q', '-m', 'C0 seed');

    // Owner enrolls K1 on main (C1).
    expect((await enrollOwner(root, ownerCaller('owner-pw'))).ok).toBe(true);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'C1 enroll K1');
    const c1 = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf-8',
      env: GIT_ENV,
    }).trim();

    // Owner prepares a signed K1 -> K2 rotation PR (binding previousCommit = C1).
    expect((await enrollOwner(root, ownerCaller('owner-pw'), { reset: true })).ok).toBe(true);
    const k2Json = readFileSync(join(root, '.cleo', 'owner-settings.json'), 'utf-8');
    const k2 = readPubkey(root);
    // Restore working tree so we can land an unrelated PR merge on main first.
    git(root, 'checkout', '-q', '--', '.cleo/owner-settings.json');

    // Unrelated PR merges into main with --no-ff BEFORE the rotation squash-merges.
    git(root, 'checkout', '-q', '-b', 'unrelated-pr', c1);
    writeFileSync(join(root, 'README.md'), 'unrelated PR change\n');
    git(root, 'add', 'README.md');
    git(root, 'commit', '-q', '-m', 'U1 unrelated change');
    git(root, 'checkout', '-q', 'main');
    git(root, 'merge', '-q', '--no-ff', 'unrelated-pr', '-m', 'M1 merge unrelated PR');

    // Now the rotation PR squash-merges onto main (carrying the signed K1->K2 bound to C1).
    writeFileSync(join(root, '.cleo', 'owner-settings.json'), k2Json);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'squash-merge signed K1->K2 rotation');

    expect(await judgeOwnerState(root)).toMatchObject({ kind: 'ok' });
    expect(await verifyOwnerAuthorityKey(root, k2)).toMatchObject({ ok: true, ownerPubkey: k2 });
  });

  it('history walk length is independent of unrelated merges on main', async () => {
    const root = env.tempDir;
    git(root, 'init', '-q', '-b', 'main');
    writeFileSync(join(root, 'README.md'), 'seed\n');
    git(root, 'add', 'README.md');
    git(root, 'commit', '-q', '-m', 'C0 seed');

    expect((await enrollOwner(root, ownerCaller('owner-pw'))).ok).toBe(true);
    const k1 = readPubkey(root);
    git(root, 'add', '.cleo/owner-settings.json');
    git(root, 'commit', '-q', '-m', 'C1 enroll K1');
    const c1 = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf-8',
      env: GIT_ENV,
    }).trim();

    const before = readDefaultBranchOwnerSettings(root);
    expect(before).toMatchObject({ state: 'present', commitSha: c1, ownerPubkey: k1 });
    if (before.state !== 'present') throw new Error('expected present');
    expect(before.historyNodes).toHaveLength(1);

    // Land 4 unrelated --no-ff merges on main without touching .cleo/owner-settings.json.
    for (let i = 1; i <= 4; i++) {
      git(root, 'checkout', '-q', '-b', `unrelated-${i}`);
      writeFileSync(join(root, 'README.md'), `unrelated merge ${i}\n`);
      git(root, 'add', 'README.md');
      git(root, 'commit', '-q', '-m', `U${i} unrelated`);
      git(root, 'checkout', '-q', 'main');
      git(root, 'merge', '-q', '--no-ff', `unrelated-${i}`, '-m', `M${i} merge unrelated-${i}`);
    }

    const after = readDefaultBranchOwnerSettings(root);
    expect(after).toMatchObject({ state: 'present', commitSha: c1, ownerPubkey: k1 });
    if (after.state !== 'present') throw new Error('expected present');
    expect(after.historyNodes).toHaveLength(1);
    expect(await verifyOwnerAuthorityKey(root, k1)).toMatchObject({ ok: true, ownerPubkey: k1 });
  });
});
