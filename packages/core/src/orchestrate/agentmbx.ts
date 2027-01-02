/**
 * AgentMBX adapter (T14379): the one core path to the daemon RPC and CLI.
 *
 * The daemon uses one MBXRPC1 connection per request; transport failures use
 * the CLI with an argv array (never a shell string), and write outcomes decide
 * whether that fallback is safe. Nothing throws: an absent CLI or a failed call
 * returns `{ ok: false, warning }`, so callers fail closed and surface the
 * warning. The process runner and RPC client are injected, so tests drive fakes.
 *
 * Callers: `cleo init` and `cleo upgrade` record the lead mailbox
 * ({@link ensureLeadMailbox} — `init` refuses on an initialized project, so
 * `upgrade` is the non-destructive verb for it),
 * spawn/fanout read it ({@link resolveLeadMailbox}), and the progress
 * watchdog (T14362) and worker prompts (T13966) can send through
 * {@link AgentMbxClient.send}.
 *
 * @task T14379
 * @epic T14351
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type {
  AgentLifetime,
  CloudFleetAgent,
  CloudFleetHost,
  CloudFleetResult,
  LeadMailbox,
  WorkerMailReport,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { TaskV1Meta } from '@cleocode/contracts/task-v1.js';
import { loadConfig, setConfigValue } from '../config.js';
import { CleoError } from '../errors.js';
import { getLogger } from '../logger.js';
import type { MbxRpcCall, MbxRpcClient, MbxRpcFailure } from './agentmbx-rpc.js';

/** AgentMBX 0.5.58 `envelope.NAME_RE`: 2–40 lowercase letters, digits or hyphens. */
export const MBX_NAME = /^[a-z0-9][a-z0-9-]{1,39}$/;

/** Result of one `agentmbx` invocation. */
export interface MbxRunResult {
  /** True when the `agentmbx` binary could not be found. */
  missing: boolean;
  /** Process exit code; `null` when it never ran or was killed. */
  exitCode: number | null;
  /** Captured stdout. */
  stdout: string;
  /** Captured stderr. */
  stderr: string;
}

/** Per-call options of an {@link MbxRunner}. */
export interface MbxRunOptions {
  /**
   * Written to the child's stdin, which is then closed. A secret the child
   * needs goes here, never into argv (`ps` shows argv).
   */
  stdin?: string;
  /** Timeout in ms; default {@link AGENTMBX_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/** Runs `agentmbx` with the given argv. Injected in tests. */
export type MbxRunner = (args: readonly string[], opts?: MbxRunOptions) => Promise<MbxRunResult>;

/**
 * Outcome of an adapter call: a value, or a warning when it failed closed.
 * `receiptId` names the AgentMBX request behind an unproven release (T15648).
 * `unverifiedHolder` is who a release read named while AgentMBX could not verify
 * that process (`unknown`) or saw it `idle`: never proof of a holder, and never a
 * lease to release (T16186). `held` is a verified holder without proof of its claim.
 * `refusal` is set when AgentMBX answered no and changed nothing (T16738), never
 * when it was busy or the outcome is unknown.
 */
export type MbxOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      warning: string;
      receiptId?: string;
      unverifiedHolder?: Required<MbxSession> & { state: 'unknown' | 'idle' | 'held' };
      refusal?: MbxRefusal;
    };

/**
 * Why AgentMBX will not release a mailbox: it belongs to `other-project`; the original claim is
 * `unproven`; the lead seat moved since the claim (`seat-moved`); it could not check the calling
 * process just then (`caller-unchecked`), so one more try may pass; or it `refused` the request for
 * another reason. Only a new read of the holder tells whether the same claim still holds it.
 */
export type MbxRefusal =
  | 'other-project'
  | 'unproven'
  | 'seat-moved'
  | 'caller-unchecked'
  | 'refused';

/** The refusal behind a release that changed nothing, or none when its holder never answered. */
function releaseRefusal(code: unknown, message: string): { refusal?: MbxRefusal } {
  if (message.includes('identity request expired')) return {};
  if (code === 'LEAD_EPOCH_STALE') return { refusal: 'seat-moved' };
  const unchecked =
    /requester process evidence is unavailable|cannot verify requester process identity/;
  return { refusal: unchecked.test(message) ? 'caller-unchecked' : 'refused' };
}

/** True when a CLI release ended in a refusal, not in a busy store, a wait or an unknown outcome. */
function cliRefusedRelease(r: MbxRunResult, receipt: Record<string, unknown> | null): boolean {
  if (receipt?.['status'] === 'failed') return true;
  // A request is announced once it is recorded: an error before that sent nothing.
  return (
    r.exitCode !== null &&
    r.exitCode !== 5 &&
    r.exitCode !== 75 &&
    /^agentmbx: /m.test(r.stderr) &&
    !/^Identity request \S+ submitted/m.test(r.stderr)
  );
}

/** Message kinds `agentmbx send --kind` accepts. */
export type MbxKind = 'message' | 'request' | 'reply' | 'status' | 'decision' | 'alert' | 'task';

/** One message to send. */
export interface MbxSendInput {
  /** Sending mailbox (`--as`). */
  as: string;
  /** Recipient(s) (`--to`), comma-separated. */
  to: string;
  /** Folder of the CLEO project of a `task:` recipient, which AgentMBX 0.5.115+ requires (`--project`). */
  project?: string;
  /** Subject line. */
  subject: string;
  /** Message body (`-m`). */
  body: string;
  /** Provider session that owns the sending mailbox. */
  session?: MbxSession;
  /** Message kind. Default `message`. */
  kind?: MbxKind;
  /** Thread parent (`--reply-to`). */
  replyTo?: string;
  /** Whether a response is required (`--needs-reply`). */
  needsReply?: boolean;
  /** Create the recipient's mailbox when it does not exist yet (`--new-mailbox`, CLI only). */
  newMailbox?: boolean;
  /** What the created mailbox is; only for an AgentMBX that says it stores it (T16374). */
  mailbox?: { lifetime: AgentLifetime; role: string; task?: string };
  /** Signed task/v1 metadata; supported only by the in-process signed-node transport. */
  metadata?: { task: TaskV1Meta };
  /**
   * Delivery key; a retry with the same key is delivered once. Pass one for
   * retry safety; without it no key is sent, so repeats are delivered.
   */
  idempotencyKey?: string;
}

/** What a send returned (AgentMBX 0.5.62+ adds the receipt fields). */
export interface MbxSendResult {
  /** Message id, when printed. */
  id: string | null;
  /** Delivery receipt token (0.5.62+), or null when the install does not print one. */
  receiptToken?: string | null;
  /** True when AgentMBX had already stored this idempotency key (the send was a repeat). */
  duplicate?: boolean;
}

/** One inbox entry. */
export interface MbxInboxMessage {
  /** Message id. */
  id: string;
  /** Sender mailbox. */
  from: string;
  /** Subject line. */
  subject: string;
}

/** The caller's current mailbox identity (`agentmbx status`). */
export interface MbxIdentityStatus {
  /** Held mailbox name; `null` when unbound. */
  name: string | null;
  /** Identity state, e.g. `bound` or `unbound`. */
  state: string;
  /** Registered role, when reported by AgentMBX. */
  role?: string | null;
  /** Unread message count. */
  unread: number;
  /** AgentMBX lead seat generation. Only a confirmed claim grants a release fence. */
  seatEpoch?: number;
}

/** A provider session selector (`--cli <provider> --session <id>`). */
export interface MbxSession {
  /** Provider CLI, e.g. `claude`. */
  cli: string;
  /** Provider session id; omitted when the CLI resolves it itself. */
  session?: string;
}

/** Options for {@link AgentMbxClient.inbox}. */
export interface MbxInboxOptions {
  /**
   * Read through an owner grant (`inbox --owner-grant`, AgentMBX 0.5.62+). On an older install
   * the call is skipped with a warning; exit 6 (grant refused) is an answer, never retried.
   */
  ownerGrant?: boolean;
}

/** Identity of one mailbox lease as issued by AgentMBX, independent of a client process. */
export interface MbxReleaseProof {
  /** Public digest of the lease generation, never a lease token. */
  readonly generation: string;
  /** Project seat observed at issue, including zero. */
  readonly seatEpoch: number;
  /** The issuer accepts an immutable release request ID assigned before dispatch. */
  readonly callerRequestId?: true;
}

/** Validate both fresh responses and proofs restored from interrupted ends. */
export function isMbxReleaseProof(value: unknown): value is MbxReleaseProof {
  const proof = asRecord(value);
  return (
    isSeatEpoch(proof?.['seatEpoch']) &&
    /^[a-f0-9]{64}$/.test(str(proof, 'generation')) &&
    (proof?.['callerRequestId'] === undefined || proof['callerRequestId'] === true)
  );
}

/** The adapter surface. */
export interface AgentMbxClient {
  /** True when the `agentmbx` CLI runs. */
  available(): Promise<boolean>;
  /** Send one message; resolves with the message id, when printed. */
  send(input: MbxSendInput): Promise<MbxOutcome<MbxSendResult>>;
  /** Unread messages for a mailbox. */
  inbox(
    as: string,
    session?: MbxSession,
    opts?: MbxInboxOptions,
  ): Promise<MbxOutcome<MbxInboxMessage[]>>;
  /** Claim a mailbox. Supply an epoch only for a deliberate AgentMBX succession. */
  claim(
    name: string,
    session: Required<MbxSession>,
    expectedEpoch?: number,
  ): Promise<MbxOutcome<MbxIdentityStatus>>;
  /** The identity a provider session holds. */
  status(session: MbxSession): Promise<MbxOutcome<MbxIdentityStatus>>;
  /**
   * Live holder of a registered mailbox in this project, or null. `name` may be the
   * full address on this machine (`name@host`); another host is a warning.
   */
  holder(
    name: string,
    projectRoot: string,
    purpose?: 'release',
  ): Promise<MbxOutcome<(Required<MbxSession> & { releaseProof?: MbxReleaseProof }) | null>>;
  /** Release the mailbox a provider session holds (a lead's exit or reap, T14363). */
  release(
    session: Required<MbxSession>,
    expectedName?: string,
    expectedEpoch?: number,
    expectedGeneration?: string,
    requestId?: string,
  ): Promise<MbxOutcome<MbxIdentityStatus>>;
  /**
   * Look up an earlier release by its receipt id (T15648). `proven` only when
   * that receipt shows this mailbox released by this provider session.
   * `refused` and `missing` are explicit answers that it was not; anything
   * unreadable is a warning, never an answer.
   */
  releaseReceipt(
    receiptId: string,
    session: Required<MbxSession>,
    expectedName: string,
    proof?: MbxReleaseProof,
  ): Promise<MbxOutcome<'proven' | 'refused' | 'missing' | 'pending'>>;
  /** Close the RPC connection when this client created or received one. */
  close?(): Promise<void>;
}

/** Display fields only. A CLI store snapshot does not establish daemon liveness or authorize writes. */
export interface MbxMailboxSnapshot {
  source: 'cli-snapshot';
  name: string;
  role: string | null;
  harnessSessionId: string;
  cleoSessionId: string | null;
  /** All unacknowledged deliveries, including those already read. */
  unread: number;
  /** Deliveries not yet read. */
  new: number;
}

/** Metadata visible to the current caller, without message bodies. */
export interface MbxTaskThread {
  id: string;
  subject: string;
  last_activity: string;
  messages: number;
  unread: number;
}

/** One bounded page from the AgentMBX task thread index. */
export interface MbxTaskThreadPage {
  threads: MbxTaskThread[];
  next_cursor: string | null;
}

/** Session-specific reads provided by the CLI and daemon adapter. */
export interface AgentMbxMailboxClient extends AgentMbxClient {
  /** Read a verified harness binding without changing its identity or mailbox. */
  mailboxSnapshot(session: Required<MbxSession>): Promise<MbxOutcome<MbxMailboxSnapshot>>;
  /** Read only threads associated with this project and visible to this caller. */
  taskThreads(
    task: string,
    project: string,
    session: Required<MbxSession>,
    cursor?: string,
  ): Promise<MbxOutcome<MbxTaskThreadPage>>;
}

/** Timeout for one agentmbx call; a slow or stuck call fails open (AgentMBX Dev, 2026-12-10). */
export const AGENTMBX_TIMEOUT_MS = 3_000;

/**
 * True when a client warning says the agentmbx call was killed (the 3 s limit
 * above), as opposed to an answer: the sender may retry a timed-out send with
 * the same idempotency key (T14807).
 */
export function isMbxTimeoutWarning(warning: string): boolean {
  return /\(exit killed\)/.test(warning);
}

/** Oldest agentmbx with receipt tokens, the busy exit code and `inbox --owner-grant` (#417, #419). */
export const MBX_MIN_VERSION = '0.5.62';

/** `--wait-ms` for claim and release: under AGENTMBX_TIMEOUT_MS, so AgentMBX answers before CLEO kills it. */
export const MBX_WAIT_MS = 2_000;

/** `MBX_BUSY_DEADLINE_MS` for the child: how long AgentMBX waits on a busy store before exit 5 (1.5-2 s). */
export const MBX_BUSY_DEADLINE_MS = 1_800;

/** AgentMBX exit codes CLEO treats specially. */
export const MBX_EXIT_BUSY = 5;
export const MBX_EXIT_OWNER_GRANT_REFUSED = 6;

/** True when `version` (text containing x.y.z) is at least `min`. */
export function mbxVersionAtLeast(version: string, min: string = MBX_MIN_VERSION): boolean {
  const parse = (v: string): number[] | null => {
    const m = /([0-9]+)[.]([0-9]+)[.]([0-9]+)/.exec(v);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const have = parse(version);
  const need = parse(min);
  if (!have || !need) return false;
  for (let i = 0; i < 3; i += 1) {
    if ((have[i] as number) !== (need[i] as number))
      return (have[i] as number) > (need[i] as number);
  }
  return true;
}

/** True when a client warning says the store was busy (exit 5): the same call may be retried. */
export function isMbxBusyWarning(warning: string): boolean {
  return warning.includes('(exit 5)');
}

/** Waits before each retry of a timed-out or busy send (3 attempts in all). */
export const SEND_RETRY_BACKOFF_MS: readonly number[] = [500, 2_000];

/** Test seams for {@link sendWithRetry}. */
export interface SendRetryOptions {
  /** Waits between attempts, in ms; defaults to {@link SEND_RETRY_BACKOFF_MS}. */
  backoffMs?: readonly number[];
  /** Replaces the real wait. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Send one message, retrying a TIMED-OUT call with backoff (T14807).
 *
 * Retrying is safe only with an idempotency key, so a send without one is
 * never retried. Any answer, including a refusal, is final.
 *
 * @param client - The mailbox client.
 * @param input - The message; set idempotencyKey to allow retries.
 * @param retry - Backoff and sleep overrides.
 * @returns The last outcome and how many sends were made.
 */
export async function sendWithRetry(
  client: AgentMbxClient,
  input: MbxSendInput,
  retry?: SendRetryOptions,
): Promise<{ outcome: MbxOutcome<MbxSendResult>; attempts: number }> {
  const backoff = input.idempotencyKey ? (retry?.backoffMs ?? SEND_RETRY_BACKOFF_MS) : [];
  const sleep = retry?.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const outcome = await client.send(input);
    if (outcome.ok) return { outcome, attempts };
    if (!isMbxTimeoutWarning(outcome.warning) && !isMbxBusyWarning(outcome.warning))
      return { outcome, attempts };
    const wait = backoff[attempts - 1];
    if (wait === undefined) return { outcome, attempts };
    await sleep(wait);
  }
}

/**
 * The agentmbx binary to run. CLEO_AGENTMBX_BIN wins; else the launcher at
 * ~/.local/share/agentmbx/bin/agentmbx when it exists, called by absolute path
 * so no version-manager shim (mise) adds its startup to every call; else
 * agentmbx on PATH.
 *
 * @param env - Environment (process.env).
 * @param exists - File probe (existsSync).
 * @param home - Home directory (os.homedir()).
 * @returns The command execFile runs.
 */
export function resolveAgentMbxBin(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
  home: string = homedir(),
): string {
  const override = env['CLEO_AGENTMBX_BIN'];
  if (override && override.trim().length > 0) return override.trim();
  const launcher = join(home, '.local', 'share', 'agentmbx', 'bin', 'agentmbx');
  return exists(launcher) ? launcher : 'agentmbx';
}

/**
 * Real runner: `execFile(resolveAgentMbxBin(), args)` with a 3 s timeout
 * (fails open: a timeout reads as an unavailable mailbox). The default
 * client uses it unless `CLEO_AGENTMBX_DISABLE=1` (set by `vitest.setup.ts`,
 * so no test reaches a real install).
 */
export const runAgentMbx: MbxRunner = (args, opts) =>
  new Promise((resolve) => {
    const seatRead = args[0] === 'lead' && args[1] === 'state';
    const child = execFile(
      resolveAgentMbxBin(),
      [...args],
      {
        timeout: opts?.timeoutMs ?? AGENTMBX_TIMEOUT_MS,
        // A read-only probe that ignores SIGTERM must not keep the caller alive.
        killSignal:
          args[0] === 'search' ||
          args[0] === 'status' ||
          (args[0] === 'inbox' && args[1] === '--backlog') ||
          seatRead
            ? 'SIGKILL'
            : 'SIGTERM',
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, MBX_BUSY_DEADLINE_MS: String(MBX_BUSY_DEADLINE_MS) },
      },
      (err, stdout, stderr) => {
        // A deadline can close stdout just as the child exits zero. Keep the seat retry eligible.
        const code = err ? err.code : seatRead && child.killed ? null : 0;
        // A spawn error other than a missing binary (EACCES, ENOEXEC...) is an answer, not a
        // timeout: report 126 (cannot execute) so a send is never retried as if it timed out.
        const cannotRun = typeof code === 'string' && code !== 'ENOENT';
        resolve({
          missing: code === 'ENOENT',
          exitCode: typeof code === 'number' ? code : cannotRun ? 126 : null,
          stdout: String(stdout),
          stderr: cannotRun && err ? String(stderr) || err.message : String(stderr),
        });
      },
    );
    if (opts?.stdin !== undefined) {
      // A child that exits before reading stdin raises EPIPE here; its exit code is the answer.
      child.stdin?.on('error', () => {});
      child.stdin?.end(opts.stdin);
    }
  });

/** A record parsed from JSON, or `null`. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Parse stdout as JSON; `undefined` when it is not JSON. */
function parseJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

/** A string field, or `''`. */
function str(rec: Record<string, unknown> | null, key: string): string {
  const v = rec?.[key];
  return typeof v === 'string' ? v : '';
}

const MBX_EPOCH_VERSION = '0.5.110';
function isSeatEpoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2 ** 31;
}

/** Identity status from `status`/`claim` JSON (`{identity:{name,state}, unread}` or flat). */
function parseIdentity(root: Record<string, unknown> | null): MbxIdentityStatus {
  const identity = asRecord(root?.['identity']) ?? root;
  const unread = root?.['unread'];
  const epoch = root?.['seat_epoch'];
  return {
    ...(isSeatEpoch(epoch) && { seatEpoch: epoch }),
    name: str(identity, 'name') || null,
    state: str(identity, 'state') || 'unknown',
    role: str(identity, 'role') || null,
    unread: typeof unread === 'number' ? unread : 0,
  };
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function mailboxSnapshot(
  stdout: string,
  session: Required<MbxSession>,
): MbxOutcome<MbxMailboxSnapshot> {
  const row = asRecord(parseJson(stdout));
  const harness = asRecord(row?.['harness']);
  const identity = asRecord(row?.['identity']);
  const lease = asRecord(asRecord(row?.['registration'])?.['lease']);
  const inbox = asRecord(row?.['inbox']);
  const name = str(identity, 'name');
  const unread = inbox?.['unread'];
  const fresh = inbox?.['new'];
  if (
    row?.['schema'] !== 'mbx.status/v2' ||
    row['resolved_by'] !== 'session_id' ||
    harness?.['cli'] !== session.cli ||
    harness['session_id'] !== session.session ||
    row['harness_session_id'] !== session.session ||
    identity?.['state'] !== 'bound' ||
    !MBX_NAME.test(name) ||
    row['mailbox'] !== name ||
    lease?.['verified'] !== true ||
    lease['holder_cli'] !== session.cli ||
    lease['holder_session'] !== session.session ||
    !isCount(unread) ||
    !isCount(fresh) ||
    fresh > unread
  ) {
    return {
      ok: false,
      warning: 'AgentMBX status/v2 did not verify this harness session and mailbox',
    };
  }
  return {
    ok: true,
    value: {
      source: 'cli-snapshot',
      name,
      role: str(identity, 'role') || null,
      unread,
      new: fresh,
      harnessSessionId: session.session,
      cleoSessionId: str(row, 'cleo_session_id') || null,
    },
  };
}

const THREAD_PAGE_LIMIT = 20;

function taskThreadPage(data: unknown, task: string): MbxOutcome<MbxTaskThreadPage> {
  const row = asRecord(data);
  const records = row?.['threads'];
  const next = row?.['next_cursor'];
  const invalid = { ok: false, warning: 'Invalid AgentMBX task thread page' } as const;
  if (
    row?.['schema'] !== 'mbx.task-threads/v1' ||
    row['task'] !== task ||
    !Array.isArray(records) ||
    records.length > THREAD_PAGE_LIMIT ||
    !(next === null || typeof next === 'string')
  )
    return invalid;
  const threads: MbxTaskThread[] = [];
  for (const entry of records) {
    const thread = asRecord(entry);
    const id = str(thread, 'id');
    const subject = thread?.['subject'];
    const last_activity = str(thread, 'last_activity');
    const messages = thread?.['messages'];
    const unread = thread?.['unread'];
    if (
      !id ||
      !last_activity ||
      typeof subject !== 'string' ||
      !isCount(messages) ||
      !isCount(unread) ||
      unread > messages
    )
      return invalid;
    threads.push({ id, subject, last_activity, messages, unread });
  }
  return { ok: true, value: { threads, next_cursor: next } };
}

/** Runner used when `CLEO_AGENTMBX_DISABLE=1`: behaves as if agentmbx is absent. */
const disabledRunner: MbxRunner = async () => ({
  missing: true,
  exitCode: null,
  stdout: '',
  stderr: '',
});

/**
 * The runner to use: the given one, else the real CLI (absent when `CLEO_AGENTMBX_DISABLE=1`).
 *
 * @param runner - An injected runner, if any.
 * @returns The runner.
 */
export function runnerOf(runner?: MbxRunner): MbxRunner {
  return runner ?? (process.env['CLEO_AGENTMBX_DISABLE'] === '1' ? disabledRunner : runAgentMbx);
}

/** An AgentMBX request id: never anything that could read as a flag. */
const RECEIPT_ID = /^[0-9A-Za-z][0-9A-Za-z-]{7,63}$/;

/** The request id an AgentMBX receipt carries, when it is usable for a lookup. */
function receiptIdOf(raw: string): { receiptId?: string } {
  const id = str(asRecord(parseJson(raw)), 'id');
  return RECEIPT_ID.test(id) ? { receiptId: id } : {};
}

/**
 * True when a receipt proves that this provider session released the mailbox.
 * AgentMBX also sets `detached` on a real release: only the lease receipt counts.
 */
function provesRelease(
  receipt: Record<string, unknown> | null,
  session: Required<MbxSession>,
  expectedName: string | undefined,
  epoch?: number,
  generation?: string,
): boolean {
  const target = asRecord(receipt?.['target']);
  const result = asRecord(receipt?.['result']);
  return (
    result !== null &&
    receipt?.['action'] === 'release' &&
    receipt['status'] === 'completed' &&
    target?.['cli'] === session.cli &&
    target['session_id'] === session.session &&
    str(target, 'agent').trim() !== '' &&
    (expectedName === undefined || target['agent'] === expectedName) &&
    result['agent'] === target['agent'] &&
    result['released'] === true &&
    (generation === undefined ||
      (receipt['expected_generation'] === generation && target['generation'] === generation)) &&
    (epoch === undefined
      ? receipt['expected_epoch'] == null && result['seat_epoch'] == null
      : receipt['expected_epoch'] === epoch && result['seat_epoch'] === epoch) &&
    !result['co_use']
  );
}

/** True when a receipt says outright that this session's release of the mailbox did not happen. */
function refusesRelease(
  receipt: Record<string, unknown> | null,
  session: Required<MbxSession>,
  expectedName: string | undefined,
): boolean {
  const target = asRecord(receipt?.['target']);
  return (
    receipt?.['action'] === 'release' &&
    target?.['cli'] === session.cli &&
    target['session_id'] === session.session &&
    target['agent'] === expectedName &&
    (receipt['status'] === 'failed' || asRecord(receipt['result'])?.['released'] === false)
  );
}

function createDuplicateSenderGuard(): () => Promise<MbxOutcome<never> | null> {
  let resolution: Promise<MbxOutcome<never> | null> | undefined;
  return () => {
    const pending: Promise<MbxOutcome<never> | null> =
      resolution ??
      (async (): Promise<MbxOutcome<never> | null> => {
        try {
          const { assertSessionHolder } = await import('../sessions/role-guard.js');
          await assertSessionHolder();
          return null;
        } catch (error) {
          if (error instanceof CleoError && error.codeName === 'E_SESSION_DUPLICATE_HOLDER') {
            return {
              ok: false,
              warning: `${error.message} Check cleo session board --lead before sending.`,
            };
          }
          getLogger('agentmbx').warn(
            { err: error },
            'AgentMBX duplicate-sender guard could not resolve the local role; allowing the send.',
          );
          return null;
        }
      })().finally(() => {
        resolution = undefined;
      });
    resolution = pending;
    return pending;
  };
}

/**
 * Create the adapter.
 *
 * @param runner - Process runner. Default {@link runAgentMbx}, or an absent
 *   CLI when `CLEO_AGENTMBX_DISABLE=1`.
 * @param rpcClient - RPC transport. The default client creates one unless tests
 *   inject a custom runner or disable AgentMBX; null forces CLI-only behavior.
 * @returns An {@link AgentMbxClient} that never throws.
 * @example
 * ```ts
 * const mbx = createAgentMbxClient();
 * const sent = await mbx.send({ as: 'w1', to: 'proj-lead', subject: 'done', body: 'T1 done' });
 * if (!sent.ok) log.warn(sent.warning);
 * ```
 */
export function createAgentMbxClient(
  runner?: MbxRunner,
  rpcClient?: MbxRpcClient | null,
): AgentMbxMailboxClient {
  const duplicateSender = createDuplicateSenderGuard();
  const useDefaultRpc =
    rpcClient === undefined && runner === undefined && process.env['CLEO_AGENTMBX_DISABLE'] !== '1';
  let defaultRpc: Promise<MbxRpcClient> | null = null;
  const resolveRpc = async (): Promise<MbxRpcClient | null> => {
    if (rpcClient !== undefined) return rpcClient;
    if (!useDefaultRpc) return null;
    defaultRpc ??= import('./agentmbx-rpc.js').then(({ createMbxRpcClient }) =>
      createMbxRpcClient(),
    );
    return defaultRpc;
  };
  const rpcWarning = (call: MbxRpcCall, failure: MbxRpcFailure): MbxOutcome<never> => {
    const exit = failure.code === 'E_BUSY' ? 5 : failure.outcome === 'unknown' ? 'killed' : 1;
    // Older daemons supplied only the exact lookup hint. Malformed or conflicting
    // structured evidence must not redirect a lookup through that hint.
    const hint = /^agentmbx identity result (\S+) --json$/.exec(failure.fix ?? '')?.[1];
    const id = failure.receiptId === undefined ? hint : failure.receiptId;
    const pending =
      call.verb === 'identity.release' &&
      failure.code === 'IDENTITY_PENDING' &&
      failure.outcome === 'unknown' &&
      (!hint || hint === id);
    const refusal =
      call.verb === 'identity.release' &&
      failure.outcome === 'none' &&
      !failure.code.startsWith('E_') // the transport's own codes: busy, or past its deadline
        ? releaseRefusal(failure.code, failure.message)
        : {};
    return {
      ok: false,
      ...refusal,
      ...(pending && id && RECEIPT_ID.test(id) && { receiptId: id }),
      warning: `agentmbx ${call.verb} failed (exit ${exit}): ${failure.message}${failure.fix ? ` (${failure.fix})` : ''}`,
    };
  };
  const call = async (args: string[], rpcCall?: MbxRpcCall): Promise<MbxOutcome<string>> => {
    const generation =
      rpcCall?.args['expected_generation'] !== undefined ||
      rpcCall?.args['release_for'] !== undefined;
    const minimum = generation ? '0.5.111' : MBX_EPOCH_VERSION;
    const fenced = generation || rpcCall?.args['expected_epoch'] !== undefined;
    if (rpcCall) {
      const rpc = await resolveRpc();
      if (rpc) {
        const capabilities = await rpc.capabilities();
        if (
          capabilities?.verbs.includes(rpcCall.verb) &&
          (!fenced || mbxVersionAtLeast(capabilities.agentmbx, minimum))
        ) {
          const keyedSend =
            rpcCall.verb === 'send' &&
            typeof rpcCall.args['idempotency_key'] === 'string' &&
            rpcCall.args['idempotency_key'].length > 0;
          try {
            const result = await rpc.call(rpcCall);
            if (result.ok) {
              const value = JSON.stringify(result.data);
              if (value === undefined) {
                return rpcWarning(rpcCall, {
                  ok: false,
                  code: 'E_RPC_RESPONSE', // @sync-invariant none:input-shape ok:true without JSON data is treated as committed with no CLI fallback
                  message: 'AgentMBX RPC returned ok:true without JSON data',
                  outcome: 'committed',
                });
              }
              return { ok: true, value };
            }
            if (result.outcome !== 'unknown' || !keyedSend) {
              return rpcWarning(rpcCall, result);
            }
          } catch (error) {
            const write =
              rpcCall.verb === 'send' ||
              rpcCall.verb === 'identity.claim' ||
              rpcCall.verb === 'identity.release';
            const { MbxRpcTransportError } = await import('./agentmbx-rpc.js');
            if (
              write &&
              !keyedSend &&
              (error instanceof MbxRpcTransportError ? error.requestSent : fenced)
            ) {
              return rpcWarning(rpcCall, {
                ok: false,
                code: 'E_RPC_TRANSPORT', // @sync-invariant none:local-only an uncertain transport write returns without a CLI retry
                message:
                  error instanceof Error ? error.message : 'AgentMBX request outcome unknown',
                outcome: 'unknown',
              });
            }
            // Before a request is sent, and for reads or keyed sends afterward, CLI fallback is safe.
          }
        }
      }
    }
    if (fenced) {
      // Older CLIs may ignore an unknown option. Never let that become an unfenced write.
      const version = await runnerOf(runner)(['--version']);
      if (version.exitCode !== 0 || !mbxVersionAtLeast(version.stdout, minimum)) {
        return {
          ok: false,
          warning: `AgentMBX ${minimum}+ required for a fenced identity operation`,
          ...(version.exitCode === 0 && { refusal: 'unproven' as const }),
        };
      }
    }
    const r = await runnerOf(runner)(args);
    if (r.missing) return { ok: false, warning: 'agentmbx is not installed (not on PATH)' };
    if (r.exitCode !== 0) {
      const answer = asRecord(parseJson(r.stdout));
      const code = fenced ? answer?.['error_code'] : undefined;
      const detail =
        typeof code === 'string'
          ? code
          : ((r.stderr.trim() || r.stdout.trim()).split('\n')[0] ?? '');
      return {
        ok: false,
        warning: `agentmbx ${args[0]} failed (exit ${r.exitCode ?? 'killed'})${detail ? `: ${detail}` : ''}`,
        // A pending release answers with exit 75 and the id to look it up by.
        ...(args[1] === 'release' && {
          ...receiptIdOf(r.stdout),
          ...(cliRefusedRelease(r, answer) &&
            releaseRefusal(code, `${str(answer, 'error')} ${r.stderr}`)),
        }),
      };
    }
    return { ok: true, value: r.stdout };
  };
  // An epoch belongs to a claim, never a later status read. A session can hold only
  // one name. Keep an unconfirmed or released binding closed until a new claim.
  const seats = new Map<string, { name: string; epoch?: number } | null>();
  const seatKey = (s: Required<MbxSession>) => JSON.stringify([s.cli, s.session]);
  const invalidSeat = {
    ok: false,
    warning:
      'AgentMBX mailbox or epoch differs from the confirmed claim. Check the original claim before retrying.',
  } as const;
  const receiptTokens = new Map<string, string>();
  const sessionArgs = (s?: MbxSession): string[] =>
    s ? ['--cli', s.cli, ...(s.session ? ['--session', s.session] : [])] : [];
  const sessionRpcArgs = (s?: MbxSession): Record<string, string> =>
    s ? { cli: s.cli, ...(s.session ? { session: s.session } : {}) } : {};

  return {
    async close() {
      if (rpcClient !== undefined) await rpcClient?.close?.();
      else if (defaultRpc) await (await defaultRpc).close?.();
    },
    async available() {
      const rpc = await resolveRpc();
      if (rpc && (await rpc.capabilities())) return true;
      return (await call(['--version'])).ok;
    },
    async send(input) {
      const blocked = await duplicateSender();
      if (blocked) return blocked;
      if (input.metadata) {
        return {
          ok: false,
          warning: 'task/v1 metadata requires the in-process agentmbx/core transport',
        };
      }
      const r = await call(
        [
          'send',
          '--as',
          input.as,
          '--to',
          input.to,
          ...(input.project ? ['--project', input.project] : []),
          '--kind',
          input.kind ?? 'message',
          '--subject',
          input.subject,
          '-m',
          input.body,
          ...(input.replyTo ? ['--reply-to', input.replyTo] : []),
          ...(input.needsReply ? ['--needs-reply'] : []),
          ...(input.idempotencyKey ? ['--idempotency-key', input.idempotencyKey] : []),
          ...(input.newMailbox ? ['--new-mailbox'] : []),
          ...(input.mailbox
            ? [
                MAILBOX_LIFETIME.lifetimeFlag,
                input.mailbox.lifetime,
                MAILBOX_LIFETIME.roleFlag,
                input.mailbox.role,
                ...(input.mailbox.task ? [MAILBOX_LIFETIME.taskFlag, input.mailbox.task] : []),
              ]
            : []),
          ...sessionArgs(input.session),
          '--json',
        ],
        // The daemon's send has no switch for a new mailbox and would refuse the recipient.
        input.newMailbox
          ? undefined
          : {
              verb: 'send',
              args: {
                as: input.as,
                to: input.to,
                kind: input.kind ?? 'message',
                subject: input.subject,
                body: input.body,
                ...(input.replyTo ? { reply_to: input.replyTo } : {}),
                ...(input.needsReply ? { needs_reply: true } : {}),
                ...(input.idempotencyKey ? { idempotency_key: input.idempotencyKey } : {}),
                ...sessionRpcArgs(input.session),
              },
            },
      );
      if (!r.ok) return r;
      const rec = asRecord(parseJson(r.value));
      const data = asRecord(rec?.['data']);
      const id = str(rec, 'id') || str(data, 'id') || null;
      const receiptToken = str(rec, 'receipt_token') || str(data, 'receipt_token') || null;
      const duplicate = rec?.['duplicate'] === true || data?.['duplicate'] === true;
      // Receipt tokens by idempotency key: a repeat answered with duplicate:true keeps the token
      // of the first answer, whatever the repeat prints (0.5.62+).
      const key = input.idempotencyKey;
      const stored = key ? receiptTokens.get(key) : undefined;
      if (key && receiptToken && !stored) receiptTokens.set(key, receiptToken);
      // agentmbx #420: a duplicate that rotated the token says receipt_token_reissued; the new
      // token replaces the cached one. Older installs keep the first token.
      // Only a successful duplicate answer can rotate it: a busy (exit 5) or failed retry
      // returned above and leaves the cached token, which still works.
      const reissued =
        duplicate &&
        (rec?.['receipt_token_reissued'] === true || data?.['receipt_token_reissued'] === true);
      if (key && receiptToken && reissued) receiptTokens.set(key, receiptToken);
      // A reissue with no token printed keeps what the client holds, never null.
      const token = reissued
        ? (receiptToken ?? stored ?? null)
        : duplicate
          ? (stored ?? receiptToken)
          : receiptToken;
      return {
        ok: true,
        value: {
          id,
          ...(token ? { receiptToken: token } : {}),
          ...(duplicate ? { duplicate } : {}),
        },
      };
    },
    async inbox(as, session, opts) {
      if (opts?.ownerGrant) {
        const v = await call(['--version']);
        if (!v.ok || !mbxVersionAtLeast(v.value))
          return {
            ok: false,
            warning:
              'agentmbx inbox --owner-grant needs agentmbx ' +
              MBX_MIN_VERSION +
              ' or newer; skipped',
          };
      }
      const r = await call(
        [
          'inbox',
          '--as',
          as,
          '--json',
          ...(opts?.ownerGrant ? ['--owner-grant'] : []),
          ...sessionArgs(session),
        ],
        opts?.ownerGrant
          ? undefined
          : {
              verb: 'inbox',
              args: { as, ...sessionRpcArgs(session) },
            },
      );
      if (!r.ok) {
        // Exit 6: the owner grant was refused. An answer, not a failure to retry.
        return r.warning.includes('(exit 6)')
          ? { ok: false, warning: 'agentmbx owner grant refused (exit 6): ' + r.warning }
          : r;
      }
      const parsed = parseJson(r.value);
      const rows = Array.isArray(parsed) ? parsed : asRecord(parsed)?.['messages'];
      const value = (Array.isArray(rows) ? rows : [])
        .map((row) => asRecord(row))
        .filter((row) => str(row, 'id') !== '')
        .map((row) => ({
          id: str(row, 'id'),
          from: str(row, 'from'),
          subject: str(row, 'subject'),
        }));
      return { ok: true, value };
    },
    async claim(name, session, expectedEpoch) {
      // A positional: a name like `--all` would be parsed as a flag.
      if (!MBX_NAME.test(name))
        return { ok: false, warning: `invalid AgentMBX mailbox name: ${name}` };
      const key = seatKey(session);
      const prior = seats.get(key);
      // Supplying expected_epoch on a claim can appoint a new lead. Do not infer consent.
      if (
        (expectedEpoch !== undefined && !isSeatEpoch(expectedEpoch)) ||
        (prior && (prior.name !== name || prior.epoch !== expectedEpoch))
      )
        return invalidSeat;
      // A failed or unconfirmed claim must not leave the release path unfenced.
      if (!prior) seats.set(key, null);
      const r = await call(
        [
          'identity',
          'claim',
          name,
          ...sessionArgs(session),
          ...(expectedEpoch === undefined ? [] : ['--expected-epoch', String(expectedEpoch)]),
          '--wait-ms',
          String(MBX_WAIT_MS),
          '--json',
        ],
        {
          verb: 'identity.claim',
          args: {
            name,
            ...sessionRpcArgs(session),
            ...(expectedEpoch !== undefined && { expected_epoch: expectedEpoch }),
            wait_ms: MBX_WAIT_MS,
          },
        },
      );
      if (!r.ok) return r;
      const receipt = asRecord(parseJson(r.value));
      const value = parseIdentity(receipt);
      if (expectedEpoch !== undefined || receipt?.['seat_epoch'] != null) {
        const target = asRecord(receipt?.['target']);
        const result = asRecord(receipt?.['result']);
        if (
          receipt?.['action'] !== 'claim' ||
          receipt['status'] !== 'completed' ||
          target?.['cli'] !== session.cli ||
          target['session_id'] !== session.session ||
          result?.['agent'] !== name ||
          result['seat_epoch'] !== value.seatEpoch ||
          value.state !== 'bound' ||
          value.name !== name ||
          value.seatEpoch === undefined ||
          (expectedEpoch !== undefined &&
            (receipt?.['expected_epoch'] !== expectedEpoch ||
              value.seatEpoch !== expectedEpoch + (receipt['succeeded_to'] === true ? 1 : 0)))
        ) {
          return invalidSeat;
        }
        seats.set(key, { name, epoch: value.seatEpoch });
      } else if (value.name === name && value.state === 'bound') {
        seats.set(key, { name }); // Only this client observed the legacy claim.
      }
      return { ok: true, value };
    },
    async release(session, expectedName, expectedEpoch, expectedGeneration, requestId) {
      if (
        requestId !== undefined &&
        (expectedGeneration === undefined ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId))
      )
        return invalidSeat;
      if (
        expectedGeneration !== undefined &&
        !isMbxReleaseProof({ generation: expectedGeneration, seatEpoch: expectedEpoch })
      )
        return invalidSeat;
      const key = seatKey(session);
      const prior = seats.get(key);
      const epoch = expectedEpoch === undefined ? prior?.epoch : expectedEpoch;
      const name = expectedName ?? prior?.name;
      if (
        prior === null ||
        (!prior && epoch === undefined) ||
        (prior && (prior.name !== name || prior.epoch !== epoch))
      )
        return invalidSeat;
      if (epoch !== undefined) {
        if (!isSeatEpoch(epoch) || !name || !MBX_NAME.test(name)) return invalidSeat;
        seats.set(key, { name, epoch });
      }
      const r = await call(
        [
          'identity',
          'release',
          ...sessionArgs(session),
          ...(epoch === undefined ? [] : ['--expected-epoch', String(epoch)]),
          ...(expectedGeneration !== undefined
            ? ['--expected-generation', expectedGeneration]
            : []),
          ...(requestId !== undefined ? ['--request-id', requestId] : []),
          '--wait-ms',
          String(MBX_WAIT_MS),
          '--json',
        ],
        {
          verb: 'identity.release',
          args: {
            ...sessionRpcArgs(session),
            ...(epoch !== undefined && { expected_epoch: epoch }),
            ...(expectedGeneration !== undefined && { expected_generation: expectedGeneration }),
            ...(requestId !== undefined && { request_id: requestId }),
            wait_ms: MBX_WAIT_MS,
          },
        },
      );
      if (!r.ok) return requestId ? { ...r, receiptId: requestId } : r;
      const receipt = asRecord(parseJson(r.value));
      if (
        (requestId !== undefined && receipt?.['id'] !== requestId) ||
        !provesRelease(receipt, session, name, epoch, expectedGeneration)
      ) {
        return {
          ok: false,
          warning:
            'AgentMBX did not confirm mailbox release for this provider session. Check the holder before retrying.',
          ...((requestId === undefined || receipt?.['id'] === requestId) &&
            (expectedGeneration === undefined ||
              receipt?.['expected_generation'] === expectedGeneration) &&
            refusesRelease(receipt, session, name) && { refusal: 'refused' as const }),
          ...(requestId ? { receiptId: requestId } : receiptIdOf(r.value)),
        };
      }
      seats.set(key, null);
      return { ok: true, value: { name: null, state: 'unbound', unread: 0 } };
    },
    async releaseReceipt(receiptId, session, expectedName, proof) {
      if (proof !== undefined && !isMbxReleaseProof(proof)) return invalidSeat;
      if (!RECEIPT_ID.test(receiptId))
        return { ok: false, warning: `invalid AgentMBX receipt id: ${receiptId}` };
      let receipt: Record<string, unknown> | null = null;
      const rpc = await resolveRpc();
      if (rpc) {
        try {
          if ((await rpc.capabilities())?.verbs.includes('identity.result')) {
            const answer = await rpc.call({
              verb: 'identity.result',
              args: { request_id: receiptId },
            });
            if (answer.ok) {
              receipt = asRecord(answer.data);
              if (
                receipt?.['id'] === receiptId &&
                receipt['status'] === 'missing' &&
                Object.keys(receipt).length === 2
              )
                return { ok: true, value: 'missing' };
            }
          }
        } catch {
          // The CLI can read the same receipt even after a daemon restart.
          receipt = null;
        }
      }
      if (!receipt) {
        // Failed and pending receipts are answers with a non-zero exit.
        const r = await runnerOf(runner)(['identity', 'result', receiptId, '--json']);
        if (r.exitCode === 3 && r.stderr.includes('no identity request with that id'))
          return { ok: true, value: 'missing' };
        receipt = r.missing ? null : asRecord(parseJson(r.stdout));
      }
      if (receipt?.['id'] !== receiptId)
        return { ok: false, warning: `AgentMBX has no readable receipt ${receiptId}` };
      const target = asRecord(receipt['target']);
      const seat = seats.get(seatKey(session));
      if (seat && (seat.name !== expectedName || (proof && seat.epoch !== proof.seatEpoch)))
        return invalidSeat;
      if (
        proof &&
        (receipt['action'] !== 'release' ||
          target?.['agent'] !== expectedName ||
          target['cli'] !== session.cli ||
          target['session_id'] !== session.session ||
          target['generation'] !== proof.generation ||
          receipt['expected_generation'] !== proof.generation ||
          receipt['expected_epoch'] !== proof.seatEpoch)
      )
        return invalidSeat;
      if (receipt['status'] === 'pending') return { ok: true, value: 'pending' };
      if (
        provesRelease(
          receipt,
          session,
          expectedName,
          proof?.seatEpoch ?? seat?.epoch,
          proof?.generation,
        )
      )
        return { ok: true, value: 'proven' };
      if (refusesRelease(receipt, session, expectedName)) return { ok: true, value: 'refused' };
      return { ok: false, warning: `AgentMBX receipt ${receiptId} proves neither outcome` };
    },
    async mailboxSnapshot(session) {
      if (!session.cli.trim() || !session.session.trim()) {
        return { ok: false, warning: 'AgentMBX display requires an explicit harness and session' };
      }
      // Revision 5 RPC status returns v1. Only the explicit CLI schema has the lease and both session ids.
      const r = await call([
        'status',
        ...sessionArgs(session),
        '--json',
        '--schema',
        'mbx.status/v2',
      ]);
      return r.ok ? mailboxSnapshot(r.value, session) : r;
    },
    async taskThreads(task, project, session, cursor) {
      if (
        !project.trim() ||
        !session.cli.trim() ||
        !session.session.trim() ||
        !/^T[0-9]{1,10}$/.test(task)
      ) {
        return {
          ok: false,
          warning: 'AgentMBX task threads require a task, project and harness session',
        };
      }
      const request: MbxRpcCall = {
        verb: 'task.threads',
        args: { ...sessionRpcArgs(session), project, task, limit: THREAD_PAGE_LIMIT, cursor },
      };
      try {
        const rpc = await resolveRpc();
        const { supportsMbxTaskThreads } = await import('./agentmbx-rpc.js');
        if (!rpc || !(await supportsMbxTaskThreads(rpc))) {
          return {
            ok: false,
            warning: 'AgentMBX task.threads v1 unavailable. Check the daemon and its RPC revision.',
          };
        }
        const result = await rpc.call(request);
        return result.ok ? taskThreadPage(result.data, task) : rpcWarning(request, result);
      } catch {
        return {
          ok: false,
          warning: 'AgentMBX task thread read failed. Check the daemon connection.',
        };
      }
    },
    async status(session) {
      const r = await call(
        ['status', ...sessionArgs(session), '--json', '--schema', 'mbx.status/v1'],
        { verb: 'status', args: sessionRpcArgs(session) },
      );
      return r.ok ? { ok: true, value: parseIdentity(asRecord(parseJson(r.value))) } : r;
    },
    async holder(name, projectRoot, purpose) {
      const { mailbox, host } = splitMailboxAddress(name);
      if (!MBX_NAME.test(mailbox) || host === '')
        return { ok: false, warning: `invalid AgentMBX mailbox name: ${name}` };
      const project = resolve(projectRoot);
      const release = purpose === 'release';
      const r = await call(
        [
          'identity',
          'list',
          '--project',
          project,
          ...(release ? ['--release-for', mailbox] : []),
          '--json',
        ],
        {
          verb: 'identity.list',
          args: { project, ...(release && { release_for: mailbox }) },
        },
      );
      if (!r.ok) return r;
      const inventory = asRecord(parseJson(r.value));
      const rows = inventory?.['identities'];
      const invalid = {
        ok: false,
        warning: 'AgentMBX returned incomplete mailbox holder evidence.',
        refusal: 'unproven',
      } as const;
      if (!Array.isArray(rows) || rows.some((row) => !str(asRecord(row), 'name'))) return invalid;
      if (host !== undefined && str(inventory, 'host') !== host)
        return {
          ok: false,
          warning: `${name} is not on this machine (${str(inventory, 'host') || 'host unknown'})`,
        };
      const isProject = (folder: unknown): boolean => {
        try {
          return folder === project || folder === realpathSync(project);
        } catch {
          return false;
        }
      };
      const matches = rows.map(asRecord).filter((row) => str(row, 'name') === mailbox);
      if (!matches.length) {
        // A project filter can omit a registered identity. Never release a global match.
        if (purpose === 'release') {
          const all = await call(['identity', 'list', '--all', '--json'], {
            verb: 'identity.list',
            args: { all: true },
          });
          if (!all.ok) return all;
          const identities = asRecord(parseJson(all.value))?.['identities'];
          if (!Array.isArray(identities) || identities.some((item) => !str(asRecord(item), 'name')))
            return invalid;
          const [found, ...more] = identities
            .map(asRecord)
            .filter((item) => str(item, 'name') === mailbox);
          // An ephemeral mailbox leaves the project list once nobody holds it.
          const free = found?.['state'] === 'available' && found['claimable'] === true;
          if (found && (more.length > 0 || !free)) {
            const folders = found['projects'];
            const elsewhere =
              more.length === 0 &&
              Array.isArray(folders) &&
              folders.length > 0 &&
              folders.every((folder) => typeof folder === 'string' && !isProject(folder));
            return elsewhere
              ? {
                  ok: false,
                  warning: `it belongs to another project (${folders.join(', ')})`,
                  refusal: 'other-project',
                }
              : invalid;
          }
        }
        return { ok: true, value: null };
      }
      const row = matches[0];
      if (matches.length !== 1 || row?.['registered'] !== true || row['retired'] !== false)
        return invalid;
      if (row['state'] === 'available' && row['claimable'] === true)
        return { ok: true, value: null };
      const holder = asRecord(row['holder']);
      const cli = str(holder, 'cli');
      const session = str(holder, 'session_id');
      if (!cli || !session || cli !== cli.trim() || session !== session.trim()) return invalid;
      if (row['state'] !== 'held') {
        // A sandbox hides the holder's process (`unknown`), or its shared process was quiet (`idle`).
        const { state, claimable } = row;
        return release &&
          ((state === 'unknown' && claimable === false) ||
            (state === 'idle' && claimable === true)) &&
          rows.length === 1 &&
          inventory?.['release_proof'] === null &&
          isProject(inventory?.['project'])
          ? { ...invalid, unverifiedHolder: { cli, session, state } }
          : invalid;
      }
      if (release) {
        const issued = asRecord(inventory?.['release_proof']);
        const proof = {
          generation: issued?.['generation'],
          seatEpoch: issued?.['seat_epoch'],
          ...(inventory?.['release_request_id'] === true && { callerRequestId: true as const }),
        };
        if (rows.length !== 1 || !isMbxReleaseProof(proof))
          return {
            ok: false,
            warning:
              'AgentMBX could not prove the original mailbox generation and seat epoch. Keep the holder.',
            refusal: 'unproven',
            ...(rows.length === 1 &&
              inventory?.['release_proof'] === null &&
              isProject(inventory?.['project']) && {
                unverifiedHolder: { cli, session, state: 'held' as const },
              }),
          };
        if (!isProject(inventory?.['project'])) return invalid;
        return { ok: true, value: { cli, session, releaseProof: proof } };
      }
      return { ok: true, value: { cli, session } };
    },
  };
}

/** A local mailbox a live provider session holds, as host presence posts it (T14884). */
export interface MbxLiveMailbox {
  /** Mailbox name. */
  name: string;
  /** Harness of the holder, e.g. `claude-code`, `codex`, `opencode`. */
  harness: string;
  /** `online` while held by a live session, `idle` while its session is idle. */
  status: 'online' | 'idle';
  /** Set when AgentMBX stores the lifetime of the mailbox, with its role and task (T16374). */
  lifetime?: AgentLifetime;
  role?: string;
  task?: string;
}

/** Provider CLI names agentmbx reports that differ from the Nexus harness name. */
const HARNESS_OF_CLI: Readonly<Record<string, string>> = { claude: 'claude-code' };

/**
 * The Nexus harness name of an agentmbx holder CLI (`claude` → `claude-code`;
 * others, e.g. `codex`, `opencode`, unchanged, lowercased).
 *
 * @param cli - Holder CLI.
 * @returns The harness name.
 */
export function harnessOfMbxCli(cli: string): string {
  const c = cli.trim().toLowerCase();
  return HARNESS_OF_CLI[c] ?? c;
}

/**
 * Every registered, non-retired local mailbox a provider session holds
 * (`agentmbx identity list --all --json`, read-only): state `held` → online,
 * `idle` → idle. Only name, harness, status and what AgentMBX stores as its
 * lifetime, role and task (T16374) are returned; session ids,
 * paths and descriptions are dropped. A spawned worker that claims a mailbox
 * shows here with its harness, so host presence lists it (T14884).
 *
 * @param runner - Process runner (default {@link runAgentMbx}, absent when
 *   `CLEO_AGENTMBX_DISABLE=1`).
 * @returns The mailboxes, or a warning with its cause; never throws.
 */
export async function listLiveMailboxes(
  runner?: MbxRunner,
): Promise<
  | { ok: true; value: MbxLiveMailbox[] }
  | { ok: false; warning: string; cause: 'missing' | 'timeout' | 'failed' }
> {
  const r = await runnerOf(runner)(['identity', 'list', '--all', '--json'], {
    timeoutMs: AGENTMBX_LOCAL_READ_TIMEOUT_MS,
  });
  if (r.missing)
    return { ok: false, cause: 'missing', warning: 'agentmbx is not installed (not on PATH)' };
  if (r.exitCode !== 0) {
    return {
      ok: false,
      cause: r.exitCode === null ? 'timeout' : 'failed',
      warning: `agentmbx identity list failed (exit ${r.exitCode ?? 'killed'})`,
    };
  }
  const rows = asRecord(parseJson(r.stdout))?.['identities'];
  if (!Array.isArray(rows))
    return { ok: false, cause: 'failed', warning: 'agentmbx identity list: no identities' };
  const value: MbxLiveMailbox[] = [];
  for (const row of rows.map(asRecord)) {
    const state = row?.['state'];
    if (state !== 'held' && state !== 'idle') continue;
    if (row?.['registered'] !== true || row?.['retired'] === true) continue;
    const name = str(row, 'name');
    const cli = str(asRecord(row?.['holder']), 'cli');
    if (!MBX_NAME.test(name) || cli === '') continue;
    value.push({
      name,
      harness: harnessOfMbxCli(cli),
      status: state === 'held' ? 'online' : 'idle',
      ...listedLifetime(row),
    });
  }
  return { ok: true, value };
}

/**
 * The mailboxes of a project that a provider session holds now (T16276). The session ids are for a
 * comparison only: never print or store them.
 *
 * @param projectRoot - The project directory.
 * @param runner - Process runner (default {@link runAgentMbx}).
 * @returns Name, harness CLI, provider session and process of each holder; none when AgentMBX is
 *   absent or disabled. A warning when it is there and its answer failed or is incomplete: a holder
 *   may be missing from it.
 */
export async function listMailboxHolders(
  projectRoot: string,
  runner?: MbxRunner,
): Promise<MbxOutcome<Array<Required<MbxSession> & { name: string; pid?: number }>>> {
  const args = ['identity', 'list', '--project', resolve(projectRoot), '--json'];
  const r = await runnerOf(runner)(args);
  if (r.missing) return { ok: true, value: [] };
  if (r.exitCode !== 0)
    return { ok: false, warning: `agentmbx identity list failed (exit ${r.exitCode ?? 'killed'})` };
  const incomplete = { ok: false, warning: 'agentmbx identity list: incomplete answer' } as const;
  const rows = asRecord(parseJson(r.stdout))?.['identities'];
  if (!Array.isArray(rows)) return incomplete;
  const value: Array<Required<MbxSession> & { name: string; pid?: number }> = [];
  for (const row of rows.map(asRecord)) {
    const holder = asRecord(row?.['holder']);
    const [name, cli, session, pid] = [
      str(row, 'name'),
      str(holder, 'cli'),
      str(holder, 'session_id'),
      holder?.['pid'],
    ];
    if (row?.['registered'] === false || row?.['retired'] === true) continue;
    if (name && row?.['state'] === 'available') continue;
    if (!name || !str(row, 'state') || !cli || !session) return incomplete;
    value.push({ name, cli, session, ...(typeof pid === 'number' && pid > 0 && { pid }) });
  }
  return { ok: true, value };
}

/**
 * Minutes without activity after which a live agent that still has unacked
 * mail counts as stuck (T14924).
 */
export const STUCK_AGENT_QUIET_MINUTES = 30;

/** A live agent that looks stuck: its session holds the mailbox but does not act (T14924). */
export interface MbxStuckAgent {
  /** Reported idle by the identity inventory. Only explicit wake evidence qualifies. */
  idle?: true;
  /** Mailbox name. */
  name: string;
  /** Harness of the holder, e.g. `claude-code`, `codex`. */
  harness: string;
  /** Minutes since the session's last activity, or `null` when AgentMBX does not say. */
  quietMinutes: number | null;
  /** Mail delivered to the mailbox and not yet acked. */
  unackedMail: number;
  /**
   * Work mail a session wake reached that the session did not take up within
   * 15 minutes (AgentMBX delivery note `untaken`): wakes that failed, never
   * pending. `null` when the roster could not be read.
   */
  failedWakes: number | null;
}

/** Options for {@link listStuckAgents}. */
export interface StuckAgentOptions {
  /** Process runner (default {@link runAgentMbx}; absent when `CLEO_AGENTMBX_DISABLE=1`). */
  runner?: MbxRunner;
  /** Quiet threshold in minutes (default {@link STUCK_AGENT_QUIET_MINUTES}). */
  quietMinutes?: number;
  /** Clock, for tests. */
  now?: Date;
}

/** Whether an identity row works in `projectRoot` (its repo or one of its project folders). */
function rowInProject(row: Record<string, unknown> | null, projectRoot: string): boolean {
  const root = projectRoot.replace(/\/+$/, '');
  if (str(asRecord(row?.['repo']), 'repo_root').replace(/\/+$/, '') === root) return true;
  const projects = row?.['projects'];
  return (
    Array.isArray(projects) &&
    projects.some((p) => typeof p === 'string' && (p === root || p.startsWith(`${root}/`)))
  );
}

/**
 * Minutes since a held identity's last activity: the harness or mbx activity
 * AgentMBX names in the live row's reason, else its `last_activity` stamp.
 */
function quietMinutesOf(row: Record<string, unknown> | null, now: Date): number | null {
  const said = /last (?:mbx )?activity (\d+) min ago/.exec(str(row, 'reason'));
  if (said) return Number(said[1]);
  const at = Date.parse(str(row, 'last_activity'));
  return Number.isFinite(at) ? Math.max(0, Math.floor((now.getTime() - at) / 60_000)) : null;
}

/**
 * Failed wakes per local live agent from the `agentmbx agents` roster
 * (tab-separated; 0.5.66+ appends "N woken work message(s) untaken" to the
 * reason column when a live or idle session was woken but never read its mail).
 */
function failedWakesByName(stdout: string, host: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of stdout.split('\n')) {
    const cols = line.split('\t');
    if (cols.length < 7 || (cols[1] !== 'live' && cols[1] !== 'idle')) continue;
    const [name, at] = (cols[0] ?? '').split('@');
    if (!name || at !== host) continue;
    const m = /(?:^|; )(\d+) woken work message\(s\) untaken\b/.exec(cols.at(-1) ?? '');
    if (m && Number.isSafeInteger(Number(m[1]))) out.set(name, Number(m[1]));
  }
  return out;
}

/**
 * Agents of a project that look stuck (T14924): the mailbox is held by a
 * live session (state `held`) that has unacked mail and no activity for
 * `quietMinutes`, or a live or idle holder was woken for work it never took up.
 * A failed wake counts on its own: the process lives, the session does not
 * act. Read-only (`identity list --all --json` and `agents`); never throws.
 *
 * @param projectRoot - Project root; only identities working in it are listed.
 * @param options - Runner, threshold and clock.
 * @returns The stuck agents (empty when none), or a warning.
 */
export async function listStuckAgents(
  projectRoot: string,
  options: StuckAgentOptions = {},
): Promise<MbxOutcome<MbxStuckAgent[]> & { partial?: true }> {
  const run = runnerOf(options.runner);
  const threshold = options.quietMinutes ?? STUCK_AGENT_QUIET_MINUTES;
  const now = options.now ?? new Date();
  const [list, roster] = await Promise.all([
    run(['identity', 'list', '--all', '--json']),
    run(['agents']),
  ]);
  if (list.missing) return { ok: false, warning: 'agentmbx is not installed (not on PATH)' };
  if (list.exitCode !== 0) {
    return {
      ok: false,
      warning: `agentmbx identity list failed (exit ${list.exitCode ?? 'killed'})`,
    };
  }
  const root = asRecord(parseJson(list.stdout));
  const rows = root?.['identities'];
  if (!Array.isArray(rows)) return { ok: false, warning: 'agentmbx identity list: no identities' };
  const wakes = roster.exitCode === 0 ? failedWakesByName(roster.stdout, str(root, 'host')) : null;
  const value: MbxStuckAgent[] = [];
  for (const row of rows.map(asRecord)) {
    const idle = row?.['state'] === 'idle';
    if (
      (!idle && row?.['state'] !== 'held') ||
      row?.['registered'] !== true ||
      row?.['retired'] === true
    ) {
      continue;
    }
    const name = str(row, 'name');
    const cli = str(asRecord(row?.['holder']), 'cli');
    if (!MBX_NAME.test(name) || cli === '' || !rowInProject(row, projectRoot)) continue;
    const unread = row?.['unread'];
    const unackedMail = typeof unread === 'number' ? unread : 0;
    const quietMinutes = quietMinutesOf(row, now);
    const failedWakes = wakes ? (wakes.get(name) ?? 0) : null;
    const quiet = !idle && unackedMail > 0 && quietMinutes !== null && quietMinutes >= threshold;
    if (!quiet && !(failedWakes && failedWakes > 0)) continue;
    value.push({
      name,
      harness: harnessOfMbxCli(cli),
      quietMinutes,
      unackedMail,
      failedWakes,
      ...(idle && { idle: true as const }),
    });
  }
  return wakes ? { ok: true, value } : { ok: true, value, partial: true };
}

/**
 * One briefing warning line for stuck agents (T14924), or `null` when none.
 * A failed wake is reported as failed, never as pending mail.
 *
 * @param agents - From {@link listStuckAgents}.
 * @returns The `W_STUCK_AGENTS` line, or `null`.
 */
export function stuckAgentsLine(agents: readonly MbxStuckAgent[]): string | null {
  if (agents.length === 0) return null;
  const parts = agents.map((a) => {
    const facts = [
      ...(a.idle ? ['idle'] : []),
      a.quietMinutes !== null ? `no activity for ${a.quietMinutes} min` : 'activity unknown',
      `${a.unackedMail} unacked message(s)`,
      ...(a.failedWakes ? [`wake FAILED for ${a.failedWakes} work message(s)`] : []),
    ];
    return `${a.name} (${a.harness}: ${facts.join(', ')})`;
  });
  const state = agents.some((a) => a.idle) ? 'live or idle' : 'live';
  return `W_STUCK_AGENTS: ${agents.length} agent(s) show ${state} but look stuck: ${parts.join('; ')}. Snapshot up to 10 s old. Check each session (agentmbx diagnostics --mailbox <name>) before acting.`;
}

/** Who holds a mailbox and what waits in it, from {@link readMailboxState}. */
export interface MailboxState {
  /** The session holding it, or `null` when it can be claimed or does not exist. */
  holder: Required<MbxSession> | null;
  /** Messages nobody acknowledged, without a lone first message (a worker's start message). */
  unread: number;
}

/**
 * Read one mailbox of this machine, whether or not it was ever claimed (T16364). Read-only.
 *
 * @param name - Mailbox name.
 * @param runner - Process runner (default {@link runAgentMbx}).
 * @returns Holder and unread count, or a warning when AgentMBX does not say.
 * @task T16364
 */
export async function readMailboxState(
  name: string,
  runner?: MbxRunner,
): Promise<MbxOutcome<MailboxState>> {
  const r = await runnerOf(runner)(['identity', 'list', '--all', '--json']);
  const rows = r.exitCode === 0 ? asRecord(parseJson(r.stdout))?.['identities'] : null;
  if (!Array.isArray(rows)) return { ok: false, warning: 'AgentMBX gave no list of mailboxes.' };
  const row = rows.map(asRecord).find((item) => str(item, 'name') === name);
  if (!row) return { ok: true, value: { holder: null, unread: 0 } };
  const unread = typeof row['unread'] === 'number' ? row['unread'] : 0;
  const value = { holder: null, unread: row['messages'] === 1 ? 0 : unread };
  if (row['claimable'] === true) return { ok: true, value };
  const held = asRecord(row['holder']);
  const holder = { cli: str(held, 'cli'), session: str(held, 'session_id') };
  return holder.cli && holder.session
    ? { ok: true, value: { ...value, holder } }
    : { ok: false, warning: `AgentMBX does not say who holds ${name}.` };
}

/** The mailbox a worker is started with (T16360). */
export interface WorkerMailbox {
  /**
   * Mailbox name. No mailbox of that name existed on this machine when it was planned, except for a
   * persistent role and for a task whose earlier worker has ended (T16374).
   */
  name: string;
  /** This machine's AgentMBX name, or `null` when AgentMBX does not say. */
  host: string | null;
  /** This AgentMBX stores the lifetime, role and task of a mailbox. */
  storesLifetime?: true;
  /** Why a persistent role cannot use its mailbox now. */
  taken?: string;
}

/**
 * How AgentMBX spells the lifetime, role and task of a mailbox (T16374). The only place that does:
 * the flags of `send`, the list of lifetimes it supports, and the fields of a listed mailbox.
 */
const MAILBOX_LIFETIME = {
  lifetimeFlag: '--mailbox-lifetime',
  roleFlag: '--mailbox-role',
  taskFlag: '--mailbox-task',
  supported: 'mailbox_lifetimes',
  lifetime: 'lifetime',
  role: 'role',
  task: 'task',
} as const;

/** The lifetime, role and task of a listed mailbox; empty when AgentMBX stores no lifetime for it. */
function listedLifetime(
  row: Record<string, unknown> | null,
): { lifetime: AgentLifetime; role?: string; task?: string } | undefined {
  const lifetime = str(row, MAILBOX_LIFETIME.lifetime);
  if (lifetime !== 'persistent' && lifetime !== 'ephemeral') return undefined;
  const role = str(row, MAILBOX_LIFETIME.role);
  const task = str(row, MAILBOX_LIFETIME.task);
  return { lifetime, ...(role ? { role } : {}), ...(task ? { task } : {}) };
}

/** A name as the part of a mailbox name, without a leading or trailing hyphen. */
function mailboxPart(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Name the mailbox of the worker a spawn starts for a task: `<project alias>-t123`, and
 * `<project alias>-t123-2` for the next worker of that task. The alias is the project folder's
 * name, as AgentMBX shows it. The number counts up while another worker still has the name; the
 * follow-up of a worker that ended gets the same name again (T16374). Only when another project
 * owns the name do six characters of the project id follow the alias.
 *
 * A persistent role is named `<project alias>-<role>` and keeps that mailbox and the mail in it
 * from one start to the next; `taken` says when it cannot (T16374).
 *
 * @param taskId - Task id.
 * @param project - Project root, its portable id when it has one, the persistent role to name, and
 *   the mailboxes CLEO saw given back by this task's ended workers.
 * @param runner - Process runner (default {@link runAgentMbx}).
 * @returns The mailbox, or `null` when AgentMBX gives no complete list of names.
 * @task T16360
 */
export async function planWorkerMailbox(
  taskId: string,
  project: { root: string; id?: string; role?: string; ended?: ReadonlySet<string> },
  runner?: MbxRunner,
): Promise<WorkerMailbox | null> {
  const r = await runnerOf(runner)(['identity', 'list', '--all', '--json']);
  const inventory = r.exitCode === 0 ? asRecord(parseJson(r.stdout)) : null;
  const rows = inventory?.['identities'];
  if (!Array.isArray(rows)) return null;
  const taken = new Map(rows.map(asRecord).map((row) => [str(row, 'name'), row]));
  if (taken.has('')) return null;
  const alias = mailboxPart(basename(project.root)) || 'project';
  const id = mailboxPart(
    project.id ?? createHash('sha256').update(project.root).digest('hex'),
  ).slice(0, 6);
  const lifetimes = inventory?.[MAILBOX_LIFETIME.supported];
  const found = {
    host: str(inventory, 'host') || null,
    ...(Array.isArray(lifetimes) &&
    lifetimes.includes('persistent') &&
    lifetimes.includes('ephemeral')
      ? { storesLifetime: true as const }
      : {}),
  };
  let mark = '';
  for (let n = 1; ; n += 1) {
    const tail = `${mark}-${project.role ?? mailboxPart(taskId)}${n > 1 ? `-${n}` : ''}`;
    const name = `${alias.slice(0, Math.max(0, 40 - tail.length))}${tail}`;
    if (!taken.has(name)) return MBX_NAME.test(name) ? { name, ...found } : null;
    const row = taken.get(name) ?? null;
    const projects = row?.['projects'];
    if (
      !mark &&
      Array.isArray(projects) &&
      projects.length > 0 &&
      !rowInProject(row, project.root)
    ) {
      mark = `-${id}`;
      n = 0;
    } else if (project.role) {
      if (str(row, 'role') === 'lead') return { name, ...found, taken: 'it is a lead mailbox' };
      return row?.['claimable'] === true
        ? { name, ...found }
        : { name, ...found, taken: 'another session holds it' };
    } else if (project.ended?.has(name) && row?.['claimable'] === true && row['retired'] !== true) {
      return { name, ...found };
    }
  }
}

/**
 * A registerable project or epic mailbox, capped at AgentMBX's 40 characters.
 * The hash covers untruncated inputs so normalization and truncation retain
 * distinct project/epic identities.
 *
 * @param projectName - Project display name.
 * @param projectId - Portable project id.
 * @param epicId - Optional epic id for an independent coordinator mailbox.
 * @returns A valid {@link MBX_NAME} ending in a 12-digit hash and `-lead`.
 */
export function leadMailboxName(projectName: string, projectId: string, epicId?: string): string {
  const slug = projectName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const epic = epicId
    ? `-${epicId
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .slice(0, 12)}`
    : '';
  const hash = createHash('sha256')
    .update(JSON.stringify([projectName, projectId, epicId ?? null]))
    .digest('hex')
    .slice(0, 12);
  const suffix = `${epic}-${hash}-lead`;
  return `${(slug || 'project').slice(0, 40 - suffix.length)}${suffix}`;
}

/** Split `name@host`; `host` is absent for a bare name. */
function splitMailboxAddress(address: string): { mailbox: string; host?: string } {
  const at = address.indexOf('@');
  return at < 0
    ? { mailbox: address }
    : { mailbox: address.slice(0, at), host: address.slice(at + 1) };
}

/** What {@link workerMailReport} needs to open a worker's mailbox. */
export interface WorkerMailStart {
  /** Project the lead and the worker belong to. */
  projectRoot: string;
  /** The planned mailbox, or `null` when none could be named. */
  mailbox: WorkerMailbox | null;
  /** Mailbox of the live lead that sends the start message. */
  leadMailbox?: string | null;
  /** One key per dispatch: a repeated send opens no second mailbox and sends no second message. */
  key: string;
  /** The persistent role started, when it is one (T16374). */
  role?: string;
}

/**
 * Open a started worker's mailbox and say on its start receipt whether mail reaches it (T16360).
 * The lead's start message creates the mailbox; nothing is claimed for the worker, which claims
 * the name itself. The receipt names an address only after AgentMBX accepted that message.
 *
 * @param taskId - Task the worker runs.
 * @param start - Planned mailbox, sender and key.
 * @param client - AgentMBX adapter.
 * @param retry - Backoff and sleep overrides for the send.
 * @returns The report; never throws, so mail cannot fail a start.
 */
export async function workerMailReport(
  taskId: string,
  start: WorkerMailStart,
  client: AgentMbxClient = createAgentMbxClient(),
  retry?: SendRetryOptions,
): Promise<WorkerMailReport> {
  const { mailbox, leadMailbox } = start;
  const note = `put it on the task: cleo update ${taskId} --note "<message>"`;
  if (!mailbox) {
    return (await client.available().catch(() => false))
      ? {
          address: null,
          state: 'not_registered',
          reason: 'AgentMBX gave no list of mailbox names, so the worker got no name.',
          reach: `Reply to the first message the worker sends. Until then ${note}`,
        }
      : {
          address: null,
          state: 'unavailable',
          reason: 'AgentMBX does not answer on this machine.',
          reach: `No mail reaches the worker; ${note}`,
        };
  }
  const lifetimeNote = mailbox.storesLifetime
    ? {}
    : {
        lifetimeNote:
          'This AgentMBX does not store the lifetime, role and task of a mailbox yet; CLEO keeps them on the worker record.',
      };
  const owner = start.role ? `belongs to the role ${start.role}; you hold it` : 'is yours';
  let refusal = 'No live lead mailbox is known, so no start message was sent.';
  if (leadMailbox) {
    try {
      // Loaded here: briefing and session end load this file and have no module to spare (gate 39).
      const { TASK_ID_REGEX } = await import('@cleocode/contracts/task-id.js');
      const { outcome } = await sendWithRetry(
        await createProjectAgentMbxClient(start.projectRoot, client),
        {
          as: leadMailbox,
          to: mailbox.name,
          subject: `${taskId}: your mailbox`,
          body: `This mailbox ${owner} while you work on ${taskId}. Your task is in your start text. Send questions and blockers to ${leadMailbox}.`,
          newMailbox: true,
          ...(mailbox.storesLifetime
            ? {
                mailbox: {
                  lifetime: start.role ? ('persistent' as const) : ('ephemeral' as const),
                  role: start.role ?? 'worker',
                  ...(TASK_ID_REGEX.test(taskId) ? { task: taskId } : {}),
                },
              }
            : {}),
          idempotencyKey: start.key,
        },
        retry,
      );
      if (outcome.ok) {
        const address = mailbox.host ? `${mailbox.name}@${mailbox.host}` : mailbox.name;
        return {
          address,
          state: 'registered_unclaimed',
          reason: 'Registered, not claimed yet: the worker claims this mailbox when it starts.',
          reach: `Send to ${address}. The worker reads it once it has claimed the mailbox.`,
          ...lifetimeNote,
        };
      }
      refusal = `AgentMBX did not confirm the start message: ${outcome.warning}`;
    } catch (error) {
      refusal = `The start message was not sent: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return {
    address: null,
    state: 'not_registered',
    reason: refusal,
    reach: `The worker is told to claim ${mailbox.name}, which takes mail once it has. Until then ${note}`,
    ...lifetimeNote,
  };
}

/** Why a client-isolation guard refused a send. */
export const E_CLIENT_ISOLATION = 'E_CLIENT_ISOLATION';

/**
 * Mailbox namespace a `client: true` project may use (client/employer isolation).
 * Absent for an ordinary project.
 */
export interface ClientIsolationPolicy {
  /** Exact mailbox names the project owns (its recorded lead mailbox). */
  names: readonly string[];
  /** Mailbox-name prefixes the project owns; a name must be the prefix or start with `<prefix>-`. */
  prefixes: readonly string[];
}

/** Strips the `-[0-9a-f]{12}-lead` suffix (and an epic `-t<digits>` token before it) of a {@link leadMailboxName}. */
function leadMailboxSlug(name: string): string | null {
  const m = /^(.*?)-[0-9a-f]{12}-lead$/.exec(name);
  const rest = m?.[1]?.replace(/-t[0-9]+$/, '');
  return rest && MBX_NAME.test(rest) ? rest : null;
}

/**
 * Read the client-isolation policy of a project (`orchestrate.client`, default false).
 *
 * A client project owns its recorded lead mailbox, the slug prefix of that name
 * (its epic leads), and an optional explicit `orchestrate.clientNamespace`. A client
 * project with none of these owns nothing, so every send is refused (fail closed).
 *
 * @param projectRoot - Project root.
 * @returns The policy, or `null` when the project is not a client project.
 */
export async function resolveClientIsolation(
  projectRoot: string,
): Promise<ClientIsolationPolicy | null> {
  const orchestrate = (await loadConfig(projectRoot)).orchestrate;
  if (orchestrate?.client !== true) return null;
  const names: string[] = [];
  const prefixes: string[] = [];
  const lead = orchestrate.leadMailbox?.name;
  if (lead && MBX_NAME.test(lead)) {
    names.push(lead);
    const slug = leadMailboxSlug(lead);
    if (slug) prefixes.push(slug);
  }
  const ns = orchestrate.clientNamespace;
  if (ns && MBX_NAME.test(ns)) prefixes.push(ns);
  return { names, prefixes };
}

/**
 * The local mailbox part of `name` or `name@host`; `null` for a malformed address
 * (empty local or host part, more than one `@`, or a part that is not a valid mailbox name).
 */
function localMailboxPart(address: string): string | null {
  const parts = address.split('@');
  if (parts.length > 2) return null;
  if (!parts.every((x) => MBX_NAME.test(x))) return null;
  return parts[0] ?? null;
}

/** True when `address` (`name` or `name@host`) is inside the policy's namespace. */
function inClientNamespace(policy: ClientIsolationPolicy, address: string): boolean {
  const name = localMailboxPart(address);
  if (name === null) return false;
  return (
    policy.names.includes(name) ||
    policy.prefixes.some((p) => name === p || name.startsWith(`${p}-`))
  );
}

/**
 * Wrap a client so a `client: true` project cannot send from or to a mailbox
 * outside its own namespace. Every other call passes through. A refusal returns
 * `{ ok: false, warning }` like any failed adapter call (nothing throws), and the
 * underlying client is never called.
 *
 * @param client - The adapter to wrap.
 * @param policy - From {@link resolveClientIsolation}; `null` returns `client` unchanged.
 * @returns A guarded client.
 */
export function withClientIsolation(
  client: AgentMbxClient,
  policy: ClientIsolationPolicy | null,
): AgentMbxClient {
  if (!policy) return client;
  return {
    ...client,
    async send(input) {
      const targets = [input.as, ...input.to.split(',').map((t) => t.trim())];
      const outside = targets.filter((t) => !inClientNamespace(policy, t));
      if (outside.length > 0) {
        return {
          ok: false,
          warning: `${E_CLIENT_ISOLATION}: this is a client project, so mail may only use its own mailbox namespace; refused ${outside.join(', ')}. Set orchestrate.clientNamespace to the project's own mailbox prefix, or run cleo upgrade to record its lead mailbox.`,
        };
      }
      return client.send(input);
    },
  };
}

/**
 * The project's client for sending: {@link withClientIsolation} over `client`
 * using the project's `orchestrate.client` setting.
 *
 * @param projectRoot - Project root.
 * @param client - Adapter. Default {@link createAgentMbxClient}.
 * @returns A guarded client for a client project, otherwise `client` itself.
 */
export async function createProjectAgentMbxClient(
  projectRoot: string,
  client: AgentMbxClient = createAgentMbxClient(),
): Promise<AgentMbxClient> {
  return withClientIsolation(client, await resolveClientIsolation(projectRoot));
}

/** Provider CLI the lead claims from; `CLEO_HOOK_PROVIDER`, else `claude`. */
function detectProviderCli(env: NodeJS.ProcessEnv): string {
  // shortcut: one env hint, else `claude`; upgrade when spawn records the lead's provider.
  return env['CLEO_HOOK_PROVIDER'] || 'claude';
}

/** Result of {@link ensureLeadMailbox}. */
export type EnsureLeadMailboxResult =
  | { action: 'recorded' | 'kept'; leadMailbox: LeadMailbox }
  | { action: 'skipped'; warning: string }
  | { action: 'disabled' };

/**
 * Record the project's lead mailbox in project config (`cleo init` and
 * `cleo upgrade`, T14448). It runs
 * only with `orchestrate.leadWorker.v1` on (otherwise no probe, `disabled`).
 * With `agentmbx` absent it writes nothing and returns a warning; an existing
 * record is kept.
 *
 * @param projectRoot - Project root.
 * @param project - Display name and portable id of the project.
 * @param client - Adapter. Default {@link createAgentMbxClient}.
 * @param env - Environment for provider detection. Default `process.env`.
 * @returns What happened.
 */
export async function ensureLeadMailbox(
  projectRoot: string,
  project: { projectName: string; projectId: string },
  client: AgentMbxClient = createAgentMbxClient(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<EnsureLeadMailboxResult> {
  const orchestrate = (await loadConfig(projectRoot)).orchestrate;
  if (orchestrate?.leadWorker?.v1 !== true) return { action: 'disabled' };
  const existing = orchestrate.leadMailbox;
  if (existing && MBX_NAME.test(existing.name)) return { action: 'kept', leadMailbox: existing };
  if (!(await client.available())) {
    return {
      action: 'skipped',
      warning:
        'AgentMBX: agentmbx is not installed, so no lead mailbox was recorded. Install it and run `cleo upgrade` to give spawned workers a default lead mailbox.',
    };
  }
  const leadMailbox: LeadMailbox = {
    name: leadMailboxName(project.projectName, project.projectId),
    projectId: project.projectId,
    cli: detectProviderCli(env),
  };
  await setConfigValue('orchestrate.leadMailbox', leadMailbox, projectRoot);
  return { action: 'recorded', leadMailbox };
}

/**
 * Resolve a worker report destination only while AgentMBX confirms a live
 * holder. The guarded lead runner supplies its epic mailbox through the
 * environment; manual callers can name a held mailbox with `--lead-mbx`.
 *
 * @param projectRoot - Project root.
 * @param explicit - Mailbox given on the command line: a bare name, or `name@host` for this machine.
 * @param client - AgentMBX adapter.
 * @returns A valid bare mailbox name, or `undefined`.
 */
export async function resolveLeadMailbox(
  projectRoot: string,
  explicit?: string,
  client: AgentMbxClient = createAgentMbxClient(),
): Promise<string | undefined> {
  const given = explicit === undefined ? undefined : splitMailboxAddress(explicit);
  if (explicit && given && (!MBX_NAME.test(given.mailbox) || given.host === '')) {
    // @sync-invariant none:input-shape explicit report destinations must be registerable mailbox names
    throw new CleoError(ExitCode.VALIDATION_ERROR, 'Invalid AgentMBX mailbox name', {
      codeName: 'E_LEAD_MAILBOX_INVALID',
      fix: 'Use a 2–40 character lowercase mailbox name containing only letters, digits and hyphens, starting with a letter or digit, or its full address on this machine (name@host).',
    });
  }
  const orchestrate = (await loadConfig(projectRoot)).orchestrate;
  const name =
    given?.mailbox ??
    (orchestrate?.leadWorker?.v1 === true
      ? (process.env['CLEO_LEAD_MAILBOX'] ?? orchestrate.leadMailbox?.name)
      : undefined);
  if (!name || !MBX_NAME.test(name)) return undefined;
  const holder = await client.holder(explicit ?? name, projectRoot);
  const status = holder.ok && holder.value ? await client.status(holder.value) : null;
  if (status?.ok && status.value.name === name && status.value.state === 'bound') return name;
  const check =
    holder.ok && holder.value
      ? `agentmbx status --cli ${JSON.stringify(holder.value.cli)} --session ${JSON.stringify(holder.value.session)} --json --schema mbx.status/v1`
      : `agentmbx identity list --project ${JSON.stringify(projectRoot)} --json`;
  const reason = !holder.ok
    ? holder.warning
    : !holder.value
      ? 'no registered, non-retired identity with state held and a provider session was returned'
      : status?.ok
        ? `identity.name=${JSON.stringify(status.value.name)}, identity.state=${JSON.stringify(status.value.state)}`
        : status?.warning;
  const fix = `In the lead session use mbx_identity {"action":"list"}; register a missing identity with mbx_identity {"action":"register","name":"${name}","role":"lead"} (registration also holds it), or claim an existing available identity with mbx_identity {"action":"claim","name":"${name}"}. CLI claim: agentmbx identity claim ${name} --cli ${holder.ok && holder.value ? JSON.stringify(holder.value.cli) : '<provider>'} --session ${holder.ok && holder.value ? JSON.stringify(holder.value.session) : '<lead-provider-session-id>'} --json. Never take over a live holder.`;
  const message = `AgentMBX does not confirm a live holder of ${name}; check ${check} failed: ${reason}.`;
  if (explicit) {
    // @sync-invariant none:local-only a report destination needs a live AgentMBX holder
    throw new CleoError(ExitCode.VALIDATION_ERROR, message, {
      codeName: 'E_LEAD_MAILBOX_UNHELD',
      fix,
    });
  }
  getLogger('agentmbx').warn(
    { mailbox: name, check, reason, fix },
    `${message} Lead mailbox omitted from worker prompts. ${fix}`,
  );
  return undefined;
}

// ---------------------------------------------------------------------------
// agentmbx/core transport seam (Unified MCP Hub Phase 1.6)
// ---------------------------------------------------------------------------

/**
 * npm range of the in-process `agentmbx/core` API this seam targets.
 * `agentmbx@0.5.64` publishes `exports["./core"]` (`openMailbox`, `Mailbox`).
 * `@cleocode/cleo` depends on agentmbx, but the CLI runner stays the default; a
 * caller passes `openMailbox` from the copy `chooseAgentMbxModule` picks (the
 * host install first) to {@link createAgentMbxCoreTransport}.
 */
export const AGENTMBX_CORE_TARGET = '^0.5.64';

/** The subset of agentmbx/core `SendInput` this seam sends. */
export interface AgentMbxCoreSendInput {
  /** Recipient mailbox(es). */
  to: string | string[];
  /** Folder of the CLEO project of a `task:` recipient. */
  project?: string;
  /** Subject line. */
  subject?: string;
  /** Message body. */
  body?: string;
  /** Message kind. */
  kind?: MbxKind;
  /** Thread parent. */
  replyTo?: string;
  /** Whether a response is required. */
  needsReply?: boolean;
  /** Signed task/v1 metadata routed through the node, never ordinary Mailbox.send. */
  metadata?: { task: TaskV1Meta };
  /** Delivery key (1-100 chars); a repeat answers with the original message. */
  idempotencyKey?: string;
  /** Ask for a receipt token. */
  receiptToken?: boolean;
}

/** The subset of agentmbx/core `SendResult` this seam reads. */
export interface AgentMbxCoreSendResult {
  /** True when the idempotency key was already stored. */
  duplicate: boolean;
  /** Message id. */
  id: string;
  /** Delivery receipt token, when issued. */
  receipt_token?: string;
}

/** Signed-node send result (distinct from the high-level Mailbox.send result). */
export interface AgentMbxCoreNodeSendResult {
  /** Signed envelope, whose id is the durable AgentMBX message id. */
  envelope: { id: string };
}

/** The subset of agentmbx/core `InboxItem` this seam reads. */
export interface AgentMbxCoreInboxItem {
  /** Message id. */
  id: string;
  /** Sender mailbox. */
  from: string;
  /** Subject line. */
  subject: string;
}

/**
 * Structural subset of agentmbx/core `Mailbox` (from `openMailbox({ as, cli, session })`).
 * Each method may return its value directly (0.5.x, SQLite-backed) or a promise
 * (the stateless relay client), and throws or rejects with `MbxError`
 * (`{ code }`) on failure; the transport awaits either shape.
 */
export interface AgentMbxCoreMailbox {
  /** Optional signed node used when an envelope carries task/v1 metadata. */
  node?: {
    /** Send one signed draft with its idempotency key. */
    send(
      draft: {
        from: string;
        to: string[];
        project?: string;
        subject: string;
        body: string;
        kind: string;
        reply_to: string;
        thread?: string | null;
        needs_reply: boolean;
        metadata: { task: TaskV1Meta };
      },
      session?: undefined,
      owner?: undefined,
      prebuilt?: undefined,
      scope?: undefined,
      once?: { key: string },
    ):
      | AgentMbxCoreSendResult
      | AgentMbxCoreNodeSendResult
      | Promise<AgentMbxCoreSendResult | AgentMbxCoreNodeSendResult>;
  };
  /** Bound identity, required for signed metadata sends. */
  selection?: { as?: string };
  /** Send one message as the bound identity. */
  send(input: AgentMbxCoreSendInput): AgentMbxCoreSendResult | Promise<AgentMbxCoreSendResult>;
  /** The bound identity's inbox (unread by default). */
  inbox(opts?: {
    all?: boolean;
    limit?: number;
  }): AgentMbxCoreInboxItem[] | Promise<AgentMbxCoreInboxItem[]>;
  /** Release the SQLite store handle. */
  close(): void | Promise<void>;
}

/** Opens a mailbox for one selection; agentmbx/core `openMailbox` fits this shape. */
export type AgentMbxCoreOpener = (selection: {
  as: string;
  cli?: string;
  session?: string;
}) => AgentMbxCoreMailbox | Promise<AgentMbxCoreMailbox>;

/**
 * The message transport CLEO's send and inbox paths need. The CLI client
 * ({@link createAgentMbxClient}) and the in-process core adapter
 * ({@link createAgentMbxCoreTransport}) both satisfy it, so a caller can swap
 * one for the other without touching call sites.
 */
export type AgentMbxTransport = Pick<AgentMbxClient, 'send' | 'inbox'>;

function coreWarning(op: string, err: unknown): string {
  const code =
    typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code + ': '
      : '';
  const message = err instanceof Error ? err.message : String(err);
  return 'agentmbx/core ' + op + ' failed: ' + code + message;
}

/**
 * Adapt agentmbx/core into an {@link AgentMbxTransport}.
 *
 * Same contract as the CLI client: nothing throws, failures come back as
 * `{ ok: false, warning }`, and every mailbox opened is closed again. Owner-grant
 * inbox reads stay CLI-only and fail closed here.
 *
 * @param open - agentmbx/core `openMailbox` (or a test double).
 * @returns A transport backed by in-process mailboxes.
 */
export function createAgentMbxCoreTransport(open: AgentMbxCoreOpener): AgentMbxTransport {
  const duplicateSender = createDuplicateSenderGuard();
  return {
    async send(input: MbxSendInput): Promise<MbxOutcome<MbxSendResult>> {
      const blocked = await duplicateSender();
      if (blocked) return blocked;
      if (!MBX_NAME.test(input.as)) {
        return { ok: false, warning: 'invalid sender mailbox: ' + input.as };
      }
      const to = input.to
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (to.length === 0) return { ok: false, warning: 'no recipient' };
      if (input.metadata && !input.idempotencyKey) {
        return { ok: false, warning: 'task/v1 metadata sends require an idempotency key' };
      }
      let mailbox: AgentMbxCoreMailbox | undefined;
      try {
        mailbox = await open({
          as: input.as,
          ...(input.session ? { cli: input.session.cli } : {}),
          ...(input.session?.session ? { session: input.session.session } : {}),
        });
        let sent: AgentMbxCoreSendResult | AgentMbxCoreNodeSendResult;
        if (input.metadata) {
          const idempotencyKey = input.idempotencyKey;
          const selectedAs = mailbox.selection?.as;
          if (!idempotencyKey || !mailbox.node || selectedAs !== input.as) {
            return {
              ok: false,
              warning: 'task/v1 metadata sends require the bound signed AgentMBX node',
            };
          }
          sent = await mailbox.node.send(
            {
              from: selectedAs,
              to,
              ...(input.project ? { project: input.project } : {}),
              subject: input.subject,
              body: input.body,
              kind: input.kind ?? 'status',
              reply_to: input.replyTo ?? '',
              needs_reply: input.needsReply ?? false,
              metadata: input.metadata,
            },
            undefined,
            undefined,
            undefined,
            undefined,
            { key: idempotencyKey },
          );
        } else {
          sent = await mailbox.send({
            to: to.length === 1 ? to[0] : to,
            ...(input.project ? { project: input.project } : {}),
            subject: input.subject,
            body: input.body,
            kind: input.kind ?? 'message',
            ...(input.replyTo ? { replyTo: input.replyTo } : {}),
            ...(input.needsReply ? { needsReply: true } : {}),
            ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
            receiptToken: true,
          });
        }
        return {
          ok: true,
          value: {
            id: 'id' in sent ? sent.id : sent.envelope.id,
            receiptToken: 'receipt_token' in sent ? (sent.receipt_token ?? null) : null,
            duplicate: 'duplicate' in sent ? sent.duplicate : false,
          },
        };
      } catch (err) {
        const duplicate = err as { code?: unknown; id?: unknown };
        if (duplicate.code === 'IDEMPOTENT_DUPLICATE' && typeof duplicate.id === 'string') {
          return {
            ok: true,
            value: { id: duplicate.id, receiptToken: null, duplicate: true },
          };
        }
        return { ok: false, warning: coreWarning('send', err) };
      } finally {
        try {
          await mailbox?.close();
        } catch {
          // close is best-effort; the send outcome stands.
        }
      }
    },

    async inbox(
      as: string,
      session?: MbxSession,
      opts?: MbxInboxOptions,
    ): Promise<MbxOutcome<MbxInboxMessage[]>> {
      if (opts?.ownerGrant) {
        return {
          ok: false,
          warning: 'owner-grant inbox reads are CLI-only (agentmbx inbox --owner-grant)',
        };
      }
      let mailbox: AgentMbxCoreMailbox | undefined;
      try {
        mailbox = await open({
          as,
          ...(session ? { cli: session.cli } : {}),
          ...(session?.session ? { session: session.session } : {}),
        });
        const items = await mailbox.inbox();
        return {
          ok: true,
          value: items.map((m) => ({ id: m.id, from: m.from, subject: m.subject })),
        };
      } catch (err) {
        return { ok: false, warning: coreWarning('inbox', err) };
      } finally {
        try {
          await mailbox?.close();
        } catch {
          // best-effort
        }
      }
    },
  };
}

// ---- cleo login as the single AgentMBX sign-in (T14917, AgentMBX D048/T799) ----
// Contract frozen with agentmbx-dev 2026-12-14: `agentmbx login --print-host-jwk` prints this host's
// Ed25519 public key as a JWK; `agentmbx login --from-cleo` reads {"assertion":"<jws>"} on stdin
// (never argv) and prints one JSON line; exit 0 linked, 2 refused, 3 cloud unreachable.

/** Oldest agentmbx with `login --print-host-jwk` and `login --from-cleo` (T799). */
export const MBX_CLEO_LOGIN_MIN_VERSION = '0.5.66';

/** Timeout of `agentmbx login --from-cleo`: it calls agentmbx-cloud and enrols the host. */
export const AGENTMBX_CLEO_LOGIN_TIMEOUT_MS = 30_000;

/** Timeout of the larger local AgentMBX reads (host key, fleet cache, mailbox list). */
export const AGENTMBX_LOCAL_READ_TIMEOUT_MS = 10_000;

/** `agentmbx login --from-cleo` exit codes. */
export const MBX_CLEO_LOGIN_EXIT = { ok: 0, refused: 2, unreachable: 3 } as const;

/** This host's AgentMBX public key as an RFC 8037 JWK. */
export interface MbxHostJwk {
  /** Key type: always `OKP`. */
  kty: 'OKP';
  /** Curve: always `Ed25519`. */
  crv: 'Ed25519';
  /** The 32-byte public key, base64url without padding. */
  x: string;
}

/** What `agentmbx login --from-cleo` answered. */
export type MbxCleoLoginOutcome =
  | { ok: true; hostId: string | null }
  | { ok: false; refused: boolean; warning: string };

/** A base64url 32-byte Ed25519 public key (43 characters, no padding). */
const JWK_X = /^[A-Za-z0-9_-]{43}$/;

/** A compact JWS: three base64url segments. */
const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * This host's AgentMBX public key (`agentmbx login --print-host-jwk`), for
 * Cleo Nexus to bind a device assertion to it (`cnf.jkt`). Read-only.
 *
 * @param runner - Process runner (default {@link runAgentMbx}; absent when `CLEO_AGENTMBX_DISABLE=1`).
 * @returns The JWK, or a warning (`missing` when agentmbx is not installed); never throws.
 */
export async function readAgentMbxHostJwk(
  runner?: MbxRunner,
): Promise<{ ok: true; value: MbxHostJwk } | { ok: false; missing: boolean; warning: string }> {
  const r = await runnerOf(runner)(['login', '--print-host-jwk'], {
    timeoutMs: AGENTMBX_LOCAL_READ_TIMEOUT_MS,
  });
  if (r.missing) return { ok: false, missing: true, warning: 'agentmbx is not installed' };
  const jwk = asRecord(parseJson(r.stdout.trim()));
  const x = str(jwk, 'x');
  if (r.exitCode !== 0 || jwk?.['kty'] !== 'OKP' || jwk['crv'] !== 'Ed25519' || !JWK_X.test(x)) {
    return {
      ok: false,
      missing: false,
      warning: `agentmbx login --print-host-jwk gave no host key (exit ${r.exitCode ?? 'killed'}); agentmbx ${MBX_CLEO_LOGIN_MIN_VERSION} or newer is needed`,
    };
  }
  return { ok: true, value: { kty: 'OKP', crv: 'Ed25519', x } };
}

/**
 * Link this host to the Cleo Nexus account with a Nexus device assertion
 * (`agentmbx login --from-cleo`). The assertion goes to the child on stdin
 * only, never in argv or the environment.
 *
 * @param assertion - The compact JWS Cleo Nexus issued (audience `agentmbx-cloud`).
 * @param runner - Process runner (default {@link runAgentMbx}; absent when `CLEO_AGENTMBX_DISABLE=1`).
 * @returns Linked (with the AgentMBX host id when printed), or why not; never throws.
 */
export async function linkAgentMbxFromCleo(
  assertion: string,
  runner?: MbxRunner,
): Promise<MbxCleoLoginOutcome> {
  if (!COMPACT_JWS.test(assertion)) {
    return { ok: false, refused: true, warning: 'the Cleo Nexus assertion is not a compact JWS' };
  }
  const r = await runnerOf(runner)(['login', '--from-cleo'], {
    stdin: `${JSON.stringify({ assertion })}\n`,
    timeoutMs: AGENTMBX_CLEO_LOGIN_TIMEOUT_MS,
  });
  if (r.missing) return { ok: false, refused: false, warning: 'agentmbx is not installed' };
  // One JSON line on stdout: {ok, linked, host, host_id} or {ok:false, linked:false, reason}.
  const answer = asRecord(parseJson(r.stdout.trim().split('\n').at(-1) ?? ''));
  if (r.exitCode === MBX_CLEO_LOGIN_EXIT.ok && answer?.['linked'] === true) {
    return { ok: true, hostId: str(answer, 'host_id') || null };
  }
  const reason = str(answer, 'reason') || (r.stderr.trim().split('\n')[0] ?? '');
  const what =
    r.exitCode === MBX_CLEO_LOGIN_EXIT.refused
      ? 'refused'
      : r.exitCode === MBX_CLEO_LOGIN_EXIT.unreachable
        ? 'could not reach the AgentMBX cloud'
        : `failed (exit ${r.exitCode ?? 'killed'})`;
  return {
    ok: false,
    refused: r.exitCode === MBX_CLEO_LOGIN_EXIT.refused,
    warning: `agentmbx login --from-cleo ${what}${reason ? `: ${reason}` : ''}`,
  };
}

// ---- Silent AgentMBX link (T15015, owner D11271/D11275) ----
// Contract agreed with agentmbx-lead (mbx 01MA1AAVTXJH5ZJT20JF68A1P5, agentmbx T827 / 0.5.71):
// `agentmbx status --json --schema mbx.status/v2` reports `cloud.account` (null = not linked to an
// account); `agentmbx nexus status --json` reports the Nexus presence link and this host's public
// keys; `agentmbx nexus link --enrolment <id> --api-url <origin>` publishes presence under a Nexus
// host enrolment (the API origin only, never a path).

/** Whether this host's AgentMBX is linked to an account (`cloud.account` of `mbx.status/v2`). */
export type MbxAccountState = 'linked' | 'unlinked';

/**
 * Whether this host's AgentMBX is linked to an AgentMBX cloud account, read
 * from `agentmbx status --json --schema mbx.status/v2` (no lease needed). Read-only.
 *
 * @param runner - Process runner (default {@link runAgentMbx}; absent when `CLEO_AGENTMBX_DISABLE=1`).
 * @returns `linked` or `unlinked`, or a warning (`missing` when agentmbx is not installed); never throws.
 * @task T15015
 */
export async function readAgentMbxAccountState(
  runner?: MbxRunner,
): Promise<
  { ok: true; value: MbxAccountState } | { ok: false; missing: boolean; warning: string }
> {
  const r = await runnerOf(runner)(['status', '--json', '--schema', 'mbx.status/v2'], {
    timeoutMs: AGENTMBX_LOCAL_READ_TIMEOUT_MS,
  });
  if (r.missing) return { ok: false, missing: true, warning: 'agentmbx is not installed' };
  const cloud = asRecord(asRecord(parseJson(r.stdout.trim()))?.['cloud']);
  if (r.exitCode !== 0 || cloud === null || !('account' in cloud)) {
    return {
      ok: false,
      missing: false,
      warning: `agentmbx status --json gave no cloud account state (exit ${r.exitCode ?? 'killed'})`,
    };
  }
  return { ok: true, value: cloud['account'] === null ? 'unlinked' : 'linked' };
}

/** This host's Nexus presence link and public keys (`agentmbx nexus status --json`). */
export interface MbxNexusStatus {
  /** Whether presence is published to Cleo Nexus under a host enrolment. */
  linked: boolean;
  /** The Nexus host enrolment id, when linked. */
  enrolmentId: string | null;
  /** The Nexus API origin presence goes to, when linked. */
  apiUrl: string | null;
  /** This host's AgentMBX name. */
  hostName: string;
  /** Ed25519 public key, base64url as agentmbx prints it. */
  ed25519Pub: string;
  /** X25519 public key, base64url as agentmbx prints it. */
  x25519Pub: string;
}

/**
 * This host's Nexus presence link and public keys (agentmbx >= 0.5.71). Read-only.
 *
 * @param runner - Process runner (default {@link runAgentMbx}; absent when `CLEO_AGENTMBX_DISABLE=1`).
 * @returns The status, or a warning (`missing` when agentmbx is not installed); never throws.
 * @task T15015
 */
export async function readAgentMbxNexusStatus(
  runner?: MbxRunner,
): Promise<{ ok: true; value: MbxNexusStatus } | { ok: false; missing: boolean; warning: string }> {
  const r = await runnerOf(runner)(['nexus', 'status', '--json'], {
    timeoutMs: AGENTMBX_LOCAL_READ_TIMEOUT_MS,
  });
  if (r.missing) return { ok: false, missing: true, warning: 'agentmbx is not installed' };
  const s = asRecord(parseJson(r.stdout.trim()));
  const hostName = str(s, 'host_name');
  const ed25519Pub = str(s, 'ed25519_pub');
  const x25519Pub = str(s, 'x25519_pub');
  if (r.exitCode !== 0 || hostName === '' || !JWK_X.test(ed25519Pub) || !JWK_X.test(x25519Pub)) {
    return {
      ok: false,
      missing: false,
      warning: `agentmbx nexus status --json gave no host keys (exit ${r.exitCode ?? 'killed'}); agentmbx ${MBX_NEXUS_LINK_MIN_VERSION} or newer is needed`,
    };
  }
  return {
    ok: true,
    value: {
      linked: s?.['linked'] === true,
      enrolmentId: strOrNull(s, 'enrolment_id'),
      apiUrl: strOrNull(s, 'api_url'),
      hostName,
      ed25519Pub,
      x25519Pub,
    },
  };
}

/** Oldest agentmbx with `agentmbx nexus status|link` (T827). */
export const MBX_NEXUS_LINK_MIN_VERSION = '0.5.71';

/**
 * Publish this host's presence to Cleo Nexus under a host enrolment
 * (`agentmbx nexus link --enrolment <id> --api-url <origin>`). Nothing secret is passed.
 *
 * @param enrolmentId - The id `POST /v1/host/enrolments` returned.
 * @param apiUrl - The Nexus API origin (no path).
 * @param runner - Process runner (default {@link runAgentMbx}; absent when `CLEO_AGENTMBX_DISABLE=1`).
 * @returns Linked, or why not; never throws.
 * @task T15015
 */
export async function linkAgentMbxNexus(
  enrolmentId: string,
  apiUrl: string,
  runner?: MbxRunner,
): Promise<MbxOutcome<true>> {
  const r = await runnerOf(runner)(
    ['nexus', 'link', '--enrolment', enrolmentId, '--api-url', apiUrl],
    { timeoutMs: AGENTMBX_CLEO_LOGIN_TIMEOUT_MS },
  );
  if (r.missing) return { ok: false, warning: 'agentmbx is not installed' };
  if (r.exitCode === 0) return { ok: true, value: true };
  const detail = (r.stderr.trim() || r.stdout.trim()).split('\n')[0] ?? '';
  return {
    ok: false,
    warning: `agentmbx nexus link failed (exit ${r.exitCode ?? 'killed'})${detail ? `: ${detail}` : ''}`,
  };
}

/** Oldest agentmbx with `agentmbx nexus enrol-proof` (T16169). */
export const MBX_ENROL_PROOF_MIN_VERSION = '0.5.125';

/** What the host key signs for one Nexus enrolment, besides its own two public keys. */
export interface MbxEnrolProofInput {
  /** The Nexus API origin. */
  apiUrl: string;
  /** The organization as sent to Nexus, or `personal`. */
  org: string;
  /** The signed-in Nexus user id. */
  userId: string;
  /** The nonce Nexus issued for this user and key. */
  nonce: string;
}

/**
 * This host's signature for one Nexus enrolment (`agentmbx nexus enrol-proof`). AgentMBX builds the signed text
 * itself and names the keys it used, so the caller can compare them with the ones it enrols.
 *
 * @param input - The fields to sign.
 * @param runner - Process runner (default {@link runAgentMbx}; absent when `CLEO_AGENTMBX_DISABLE=1`).
 * @returns The signature and public keys, or why there is none; never throws.
 * @task T16169
 */
export async function readAgentMbxEnrolProof(
  input: MbxEnrolProofInput,
  runner?: MbxRunner,
): Promise<MbxOutcome<{ signature: string; ed25519Pub: string; x25519Pub: string }>> {
  const fields = ['--api', input.apiUrl, '--org', input.org, '--user', input.userId];
  const r = await runnerOf(runner)(['nexus', 'enrol-proof', ...fields, '--nonce', input.nonce], {
    timeoutMs: AGENTMBX_LOCAL_READ_TIMEOUT_MS,
  });
  if (r.missing) return { ok: false, warning: 'agentmbx is not installed' };
  const s = asRecord(parseJson(r.stdout.trim()));
  const signature = str(s, 'signature');
  if (r.exitCode !== 0 || signature === '') {
    return {
      ok: false,
      warning: `agentmbx nexus enrol-proof gave no signature (exit ${r.exitCode ?? 'killed'}); agentmbx ${MBX_ENROL_PROOF_MIN_VERSION} or newer is needed`,
    };
  }
  return {
    ok: true,
    value: { signature, ed25519Pub: str(s, 'ed25519_pub'), x25519Pub: str(s, 'x25519_pub') },
  };
}

/** The label every fleet view carries, so nobody mistakes it for a row this host verified. */
export const MBX_FLEET_SOURCE = 'owner cloud fleet view';

/** Why there is no fleet view yet (AgentMBX prints `null`). */
export const MBX_FLEET_NONE_NOTE =
  'no fleet view yet: this host has not synced with the AgentMBX cloud at contract 4 (run `cleo login`, then wait one sync)';

/** A string field or `null`. */
function strOrNull(rec: Record<string, unknown> | null, key: string): string | null {
  return str(rec, key) || null;
}

/** One fleet agent, or `null` when malformed. */
function fleetAgentOf(row: Record<string, unknown> | null): CloudFleetAgent | null {
  const name = str(row, 'name');
  if (name === '') return null;
  const keys = row?.['project_keys'];
  return {
    name,
    address: str(row, 'address') || name,
    role: strOrNull(row, 'role'),
    cli: strOrNull(row, 'cli'),
    state: str(row, 'state') || 'unknown',
    projectKeys: Array.isArray(keys) ? keys.filter((k): k is string => typeof k === 'string') : [],
  };
}

/** One fleet host, or `null` when malformed. */
function fleetHostOf(row: Record<string, unknown> | null): CloudFleetHost | null {
  const state = row?.['state'];
  const health = row?.['health'];
  const hostId = str(row, 'host_id');
  if (hostId === '') return null;
  if (state !== 'online' && state !== 'stale' && state !== 'offline') return null;
  if (health !== 'green' && health !== 'amber' && health !== 'red') return null;
  const agents = row?.['agents'];
  return {
    hostId,
    host: str(row, 'host') || str(row, 'host_name'),
    state,
    health,
    lastSyncAt: strOrNull(row, 'last_sync_at'),
    relayLastPullAt: strOrNull(row, 'relay_last_pull_at'),
    agents: (Array.isArray(agents) ? agents : [])
      .map((a) => fleetAgentOf(asRecord(a)))
      .filter((a): a is CloudFleetAgent => a !== null),
  };
}

/** The warning for host rows left out as malformed. */
function fleetRowWarning(dropped: number): { code: string; message: string } {
  // @sync-invariant none:local-only read-only agentmbx fleet view; reports, writes nothing synced
  return { code: 'W_AGENTMBX_FLEET_ROW', message: `${dropped} malformed host row(s) left out` };
}

/**
 * The owner's AgentMBX fleet view (`agentmbx fleet --json`, AgentMBX sync
 * contract 4, T791): every enrolled device with its health and agents, as the
 * AgentMBX cloud last sent it to this host. Read-only; a view, never authority.
 *
 * @param runner - Process runner (default {@link runAgentMbx}; absent when `CLEO_AGENTMBX_DISABLE=1`).
 * @returns The view (empty with a note when this host has none yet), or a warning; never throws.
 */
export async function readAgentMbxFleet(runner?: MbxRunner): Promise<MbxOutcome<CloudFleetResult>> {
  const r = await runnerOf(runner)(['fleet', '--json'], {
    timeoutMs: AGENTMBX_LOCAL_READ_TIMEOUT_MS,
  });
  if (r.missing) return { ok: false, warning: 'agentmbx is not installed (not on PATH)' };
  if (r.exitCode !== 0) {
    const detail = (r.stderr.trim() || r.stdout.trim()).split('\n')[0] ?? '';
    return {
      ok: false,
      warning: `agentmbx fleet failed (exit ${r.exitCode ?? 'killed'})${detail ? `: ${detail}` : ''}`,
    };
  }
  const parsed = parseJson(r.stdout.trim());
  if (parsed === null) {
    return {
      ok: true,
      value: {
        source: MBX_FLEET_SOURCE,
        asOf: null,
        ageSeconds: null,
        hosts: [],
        note: MBX_FLEET_NONE_NOTE,
        warnings: [],
      },
    };
  }
  const view = asRecord(parsed);
  const hosts = view?.['hosts'];
  const asOf = str(view, 'as_of');
  if (!Array.isArray(hosts) || asOf === '') {
    return { ok: false, warning: 'agentmbx fleet --json printed no fleet view' };
  }
  const age = view?.['age_seconds'];
  const kept = hosts
    .map((h) => fleetHostOf(asRecord(h)))
    .filter((h): h is CloudFleetHost => h !== null);
  const dropped = hosts.length - kept.length;
  return {
    ok: true,
    value: {
      source: str(view, 'source') || MBX_FLEET_SOURCE,
      asOf,
      ageSeconds: typeof age === 'number' && Number.isFinite(age) ? age : null,
      hosts: kept,
      note: null,
      warnings: dropped > 0 ? [fleetRowWarning(dropped)] : [],
    },
  };
}
