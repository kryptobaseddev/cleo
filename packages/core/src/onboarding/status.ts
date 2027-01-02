/**
 * Launchpad status: what this computer's CLEO home says about the installation,
 * the account and the next question for the person (T15316, T16842).
 *
 * Reads local facts only. It asks nothing, writes nothing, opens no store and
 * makes no network call, so the CLI, the session start, the briefing and Studio
 * can all show the same answer.
 *
 * @module core/onboarding/status
 * @task T15316
 * @epic T15310
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  ONBOARDING_STATUS_SCHEMA_VERSION,
  type OnboardingAccountReason,
  type OnboardingAccountReceipt,
  type OnboardingAccountState,
  type OnboardingAction,
  type OnboardingContext,
  type OnboardingDeviceRegistration,
  type OnboardingInstallState,
  type OnboardingQuestion,
  type OnboardingQuestionId,
  type OnboardingQuestionOption,
  type OnboardingRunStatus,
  type OnboardingStatus,
} from '@cleocode/contracts/onboarding.js';
import { FileNexusTokenStore, NEXUS_CREDENTIALS_FILE } from '../cloud/nexus-credentials.js';
import { NEXUS_DEVICE_FILE, NexusDeviceStore } from '../cloud/nexus-device.js';
import {
  NEXUS_RECEIPT_SCHEMA,
  type NexusReceipt,
  type NexusSignInSlot,
  nexusKeyMark,
  readNexusReceipt,
} from '../cloud/nexus-receipt.js';
import { getCleoHome } from '../paths.js';
import { getCleoVersion } from '../scaffold/ensure-config.js';
import { TERMINAL_KEY_SOURCES } from '../sessions/terminal-identity.js';
import { auditCleoLink } from '../system/cleo-link.js';
import {
  compareSemverVersions,
  LEGACY_GLOBAL_DB_FILES,
  LEGACY_PROJECT_DB_FILES,
  readVersionMarks,
} from './install-facts.js';
import { createOnboardingRunStore } from './run-store.js';

/** How long "later" holds the questions back. */
const ASK_AGAIN_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** The one table of answers. A command never comes from stored or remote text. */
const ACTIONS: Readonly<Record<OnboardingAction, Omit<OnboardingQuestionOption, 'action'>>> = {
  inspect_legacy_stores: {
    label: 'Show me first',
    description: 'Lists the old data and how far its move has come.',
    command: 'cleo doctor exodus-health',
  },
  migrate_legacy_stores: {
    label: 'Move it now',
    description: 'Copies the old files to a safe place, then moves their content over.',
    command: 'cleo exodus migrate',
  },
  inspect_legacy_home: {
    label: 'Show me first',
    description: 'Checks the old folder and names the repair.',
    command: 'cleo doctor global-delivery',
  },
  sign_in: {
    label: 'Yes, sign in',
    description: 'Opens the sign-in page and connects this computer to your account.',
    command: 'cleo login nexus',
  },
  create_account: {
    label: 'No, create one',
    description: 'Opens the same page, where you can create the account.',
    command: 'cleo login nexus',
  },
  later: {
    label: 'Later',
    description: 'CLEO keeps working on this computer and asks again in 7 days.',
    command: 'cleo launchpad later',
  },
};

/** Every question and its answers, recommended first. */
const QUESTIONS: Readonly<
  Record<OnboardingQuestionId, { question: string; actions: readonly OnboardingAction[] }>
> = {
  legacy_stores: {
    question: 'CLEO found data from an older version that has not been moved yet. Move it?',
    actions: ['inspect_legacy_stores', 'migrate_legacy_stores', 'later'],
  },
  legacy_home: {
    question: 'CLEO found an old ~/.cleo folder that it no longer uses. Look at it?',
    actions: ['inspect_legacy_home', 'later'],
  },
  account: {
    question: 'Do you have a Cleo account?',
    actions: ['sign_in', 'create_account', 'later'],
  },
  sign_in_again: {
    question: 'Your Cleo sign-in on this computer is no longer valid. Sign in again?',
    actions: ['sign_in', 'later'],
  },
};

/** Inputs of {@link readOnboardingStatus}. */
export interface OnboardingStatusOptions {
  /** Who can show the question. */
  readonly context: OnboardingContext;
  /** CLEO home (defaults to {@link getCleoHome}). */
  readonly cleoHome?: string;
  /** User home that may hold an old `~/.cleo` (defaults to this user's). */
  readonly homeDir?: string;
  /** Project whose old stores count too. */
  readonly projectRoot?: string;
  /** Running version (defaults to {@link getCleoVersion}). */
  readonly installedVersion?: string;
  /** Current time. */
  readonly now?: Date;
}

/**
 * Who could show a question to a person from this process. Studio is not
 * detected: its server passes `studio` itself.
 *
 * @param input - Whether this is CI, whether a prompt would be seen, and the environment.
 * @returns The context. A harness that exports no session id reads as `non_interactive`.
 */
export function resolveOnboardingContext(input: {
  readonly ci: boolean;
  readonly canPrompt: boolean;
  readonly env: NodeJS.ProcessEnv;
}): OnboardingContext {
  if (input.ci) return 'non_interactive';
  if (TERMINAL_KEY_SOURCES.some((s) => s.kind === 'provider' && input.env[s.envVar])) {
    return 'agent_harness';
  }
  return input.canPrompt ? 'terminal' : 'non_interactive';
}

/** Whether `dir` holds stores from before `cleo.db` and no `cleo.db`. */
function hasUnmovedStores(dir: string, files: readonly string[]): boolean {
  return !existsSync(join(dir, 'cleo.db')) && files.some((f) => existsSync(join(dir, f)));
}

/** What is known about the account. */
interface AccountFacts {
  readonly account: OnboardingAccountState;
  readonly registration: OnboardingDeviceRegistration;
  readonly reason: OnboardingAccountReason;
  readonly receipt: OnboardingAccountReceipt | null;
  readonly storedAt: string | null;
}

/** The sign-in ended and a new one is the normal way on. */
const ENDED = { account: 'expired', registration: 'unknown' } as const;
/** The server ended this computer's registration. */
const DEREGISTERED = { account: 'expired', registration: 'missing' } as const;

/**
 * What each refusal says (device contract §4.0.4). A reason that is not listed,
 * such as a disabled account, proves neither state.
 */
const REFUSALS: Readonly<Record<string, Pick<AccountFacts, 'account' | 'registration'>>> = {
  invalid: ENDED,
  'credential-expired': ENDED,
  'session-bearer-retired': ENDED,
  'session-used': ENDED,
  rotated: ENDED,
  'device-signed-out': DEREGISTERED,
  'signed-out': DEREGISTERED,
  'device-revoked': DEREGISTERED,
  revoked: DEREGISTERED,
  'device-not-enrolled': DEREGISTERED,
  reenrolled: { account: 'expired', registration: 'copied' },
};

/** What a receipt says about the account and this computer. */
function judgeReceipt(receipt: NexusReceipt): Pick<AccountFacts, 'account' | 'registration'> {
  if (receipt.refusal !== null) {
    return Object.hasOwn(REFUSALS, receipt.refusal)
      ? REFUSALS[receipt.refusal]
      : { account: 'unknown', registration: 'unknown' };
  }
  const state = receipt.deviceState;
  return {
    account: 'signed_in',
    registration:
      state === 'active'
        ? 'valid'
        : state === 'signed-out' || state === 'revoked'
          ? 'missing'
          : 'unknown',
  };
}

/** The part of a receipt the status shows, with its age. */
function receiptView(receipt: NexusReceipt, now: Date): OnboardingAccountReceipt {
  return {
    checkedAt: receipt.checkedAt,
    ageSeconds: Math.max(0, Math.round((now.getTime() - Date.parse(receipt.checkedAt)) / 1000)),
    schema: NEXUS_RECEIPT_SCHEMA,
    keyGeneration: receipt.keyGeneration,
    refusal: receipt.refusal,
  };
}

/** What the sign-in files and the last receipt say, without opening a secret. */
async function readAccountFacts(
  cleoHome: string,
  now: Date,
  warnings: string[],
): Promise<AccountFacts> {
  const unknown = { account: 'unknown', registration: 'unknown', receipt: null } as const;
  try {
    const sessionFile = join(cleoHome, NEXUS_CREDENTIALS_FILE);
    const sessions = await new FileNexusTokenStore(sessionFile).listStrict();
    const entries = new NexusDeviceStore(join(cleoHome, NEXUS_DEVICE_FILE)).storedSignIns();
    // A receipt counts for the sign-in that is stored now: same credential and key.
    const receiptOf = (
      slot: NexusSignInSlot,
      credential: string | null,
      signingPublicKey: string | null,
    ): NexusReceipt | undefined => {
      const r = readNexusReceipt(cleoHome, slot);
      return r?.credential === credential && r.signingPublicKey === signingPublicKey
        ? r
        : undefined;
    };
    // An entry stays after a logout; it stops counting once the server ended the sign-in.
    const signedOut = entries.flatMap((d) => {
      const end = d.holdsCredential ? undefined : receiptOf(d, null, d.signingPublicKey);
      return end ? [{ entry: d, end }] : [];
    });
    const devices = entries.filter((d) => !signedOut.some((o) => o.entry === d));
    const signIns = [
      ...devices.map((d) => ({
        createdAt: d.createdAt,
        expiresAt: null,
        sealed: true,
        receipt:
          d.credentialId === null ? undefined : receiptOf(d, d.credentialId, d.signingPublicKey),
      })),
      // A leftover session of a user a device entry already covers is no second sign-in.
      ...sessions
        .filter((s) => !devices.some((d) => d.origin === s.apiUrl && d.userId === s.user?.id))
        .map((s) => ({
          createdAt: s.createdAt,
          expiresAt: s.expiresAt,
          sealed: false,
          receipt: receiptOf(
            { origin: s.apiUrl, userId: s.user?.id ?? null, deviceId: null },
            s.createdAt,
            null,
          ),
        })),
    ];
    const storedAt =
      signIns
        .map((c) => c.createdAt)
        .sort()
        .at(-1) ?? null;
    if (storedAt === null) {
      const end = signedOut.length === 1 ? signedOut[0]?.end : undefined;
      return {
        account: 'none',
        registration:
          signedOut.length === 0
            ? 'none'
            : end?.deviceState === 'signed-out'
              ? 'missing'
              : 'unknown',
        reason: end ? 'receipt' : signedOut.length === 0 ? 'no_credential' : 'several_sign_ins',
        receipt: end ? receiptView(end, now) : null,
        storedAt,
      };
    }
    // Which account is meant is the person's choice, never a guess from the receipts.
    if (signIns.length > 1) return { ...unknown, reason: 'several_sign_ins', storedAt };
    const signIn = signIns[0];
    const last = signIn?.receipt;
    if (last === undefined) return { ...unknown, reason: 'no_receipt', storedAt };
    // Without the key that sealed it, this home cannot use the sign-in it holds.
    if (signIn?.sealed && (last.keyMark === null || last.keyMark !== nexusKeyMark(cleoHome))) {
      warnings.push("The stored sign-in cannot be opened: this home's machine key is another one");
      return { ...unknown, reason: 'store_unreadable', storedAt };
    }
    const over = signIn?.expiresAt != null && Date.parse(signIn.expiresAt) <= now.getTime();
    return {
      ...(over && last.refusal === null ? ENDED : judgeReceipt(last)),
      reason: 'receipt',
      receipt: receiptView(last, now),
      storedAt,
    };
  } catch (err) {
    warnings.push(`Sign-in files not read: ${err instanceof Error ? err.message : String(err)}`);
    return { ...unknown, reason: 'store_unreadable', storedAt: null };
  }
}

/** Run progress and the "later" date; an unreadable record counts as none. */
async function readRunFacts(
  cleoHome: string,
  warnings: string[],
): Promise<{ run: OnboardingRunStatus; askAgainAt: string | null }> {
  const store = createOnboardingRunStore({ cleoHome });
  let askAgainAt: string | null = null;
  try {
    const index = await store.loadIndex();
    askAgainAt = index.askAgainAt ?? null;
    if (index.preference === 'completed') return { run: 'done', askAgainAt };
    const state = (await store.loadCurrentRun())?.state;
    if (state === 'COMPLETE') return { run: 'done', askAgainAt };
    const open = state !== undefined && state !== 'CANCELLED' && state !== 'LOCAL_UNCHANGED';
    return { run: open ? 'started' : 'none', askAgainAt };
  } catch (err) {
    warnings.push(
      `Onboarding record not read: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { run: 'none', askAgainAt };
  }
}

/** Build a question from the fixed tables. */
function questionFor(id: OnboardingQuestionId): OnboardingQuestion {
  const { question, actions } = QUESTIONS[id];
  return { id, question, options: actions.map((action) => ({ action, ...ACTIONS[action] })) };
}

/**
 * Read the Launchpad status of this computer from local files only.
 *
 * `account` and `deviceRegistration` are `none` when nothing is stored, and come
 * from the last server receipt about the stored sign-in (T16860) otherwise;
 * without one they are `unknown`. A copied home carries the receipt along, so
 * it shows as a copy only once the server has refused it. The stored offer
 * preference `declined` is about the tour and does not hold back the account
 * question; only "later" does, for 7 days.
 *
 * @param options - The context, and overrides for tests and other surfaces.
 * @returns The status with the next question, if one is due.
 */
export async function readOnboardingStatus(
  options: OnboardingStatusOptions,
): Promise<OnboardingStatus> {
  const cleoHome = options.cleoHome ?? getCleoHome();
  const installedVersion = options.installedVersion ?? getCleoVersion();
  const now = options.now ?? new Date();
  const warnings: string[] = [];

  const marks = readVersionMarks(cleoHome);
  const previousVersion = marks.find((v) => v !== installedVersion) ?? null;
  const legacyStores =
    hasUnmovedStores(cleoHome, LEGACY_GLOBAL_DB_FILES) ||
    (options.projectRoot !== undefined &&
      hasUnmovedStores(join(options.projectRoot, '.cleo'), LEGACY_PROJECT_DB_FILES));
  const legacyHome =
    auditCleoLink({
      ...(options.homeDir !== undefined ? { path: join(options.homeDir, '.cleo') } : {}),
      canonicalTarget: cleoHome,
    }).state === 'directory';

  let install: OnboardingInstallState;
  if (legacyStores || legacyHome) install = 'legacy';
  else if (marks.length === 0 && !existsSync(join(cleoHome, 'cleo.db'))) install = 'none';
  // Every version that made a `cleo.db` also leaves a mark, except its very first
  // command in a new home, so no mark at all means new, not older.
  else if (
    !marks.includes(installedVersion) &&
    previousVersion !== null &&
    compareSemverVersions(previousVersion, installedVersion) === -1
  ) {
    install = 'older';
  } else install = 'current';

  const { run, askAgainAt: storedAskAgain } = await readRunFacts(cleoHome, warnings);
  // "Later" never sets more than 7 days. A date further ahead comes from a wrong
  // clock or an edit; capping it at 7 days from now would move with every read.
  const wait = storedAskAgain === null ? 0 : Date.parse(storedAskAgain) - now.getTime();
  const askAgainAt = wait > 0 && wait <= ASK_AGAIN_AFTER_MS ? storedAskAgain : null;
  const account = await readAccountFacts(cleoHome, now, warnings);
  // A copy, or a credential someone else rotated, is for the owner to look at:
  // a plain sign-in there could end the other computer's registration.
  const signInHelps =
    account.account === 'expired' &&
    account.registration !== 'copied' &&
    account.receipt?.refusal !== 'rotated';

  let next: OnboardingQuestion | null = null;
  if (options.context !== 'non_interactive' && askAgainAt === null) {
    // Both commands of this question work inside a project only.
    if (legacyStores && options.projectRoot !== undefined) next = questionFor('legacy_stores');
    else if (legacyHome) next = questionFor('legacy_home');
    else if (account.account === 'none') next = questionFor('account');
    else if (signInHelps) next = questionFor('sign_in_again');
  }

  return {
    schemaVersion: ONBOARDING_STATUS_SCHEMA_VERSION,
    checkedAt: now.toISOString(),
    install,
    installedVersion,
    previousVersion,
    onboardingRun: run,
    account: account.account,
    deviceRegistration: account.registration,
    accountReason: account.reason,
    accountReceipt: account.receipt,
    credentialStoredAt: account.storedAt,
    addressForm: 'old',
    context: options.context,
    askAgainAt,
    next,
    warnings,
  };
}

/**
 * Record the answer "later": no question for 7 days.
 *
 * @param options - CLEO home and current time overrides.
 * @returns When the next question may come.
 */
export async function deferOnboardingQuestion(
  options: { readonly cleoHome?: string; readonly now?: Date } = {},
): Promise<{ askAgainAt: string }> {
  const askAgainAt = new Date(
    (options.now ?? new Date()).getTime() + ASK_AGAIN_AFTER_MS,
  ).toISOString();
  await createOnboardingRunStore({ cleoHome: options.cleoHome }).saveAskAgainAt(askAgainAt);
  return { askAgainAt };
}
