/**
 * AgentMBX adapter (T14379): the one core path to the `agentmbx` CLI.
 *
 * Every call shells out with an argv array (never a shell string) and never
 * spawns `agentmbx mcp` or touches mbx processes. Nothing throws: an absent
 * CLI or a failed call returns `{ ok: false, warning }`, so callers fail
 * closed and surface the warning. The process runner is injected, so tests
 * drive a fake CLI.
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
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { LeadMailbox } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { loadConfig, setConfigValue } from '../config.js';
import { CleoError } from '../errors.js';
import { getLogger } from '../logger.js';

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

/** Runs `agentmbx` with the given argv. Injected in tests. */
export type MbxRunner = (args: readonly string[]) => Promise<MbxRunResult>;

/** Outcome of an adapter call: a value, or a warning when it failed closed. */
export type MbxOutcome<T> = { ok: true; value: T } | { ok: false; warning: string };

/** Message kinds `agentmbx send --kind` accepts. */
export type MbxKind = 'message' | 'request' | 'reply' | 'status' | 'decision' | 'alert' | 'task';

/** One message to send. */
export interface MbxSendInput {
  /** Sending mailbox (`--as`). */
  as: string;
  /** Recipient(s) (`--to`), comma-separated. */
  to: string;
  /** Subject line. */
  subject: string;
  /** Message body (`-m`). */
  body: string;
  /** Message kind. Default `message`. */
  kind?: MbxKind;
  /** Thread parent (`--reply-to`). */
  replyTo?: string;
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
  /** Claim a mailbox for a provider session. */
  claim(name: string, session: Required<MbxSession>): Promise<MbxOutcome<MbxIdentityStatus>>;
  /** The identity a provider session holds. */
  status(session: MbxSession): Promise<MbxOutcome<MbxIdentityStatus>>;
  /** Live holder of a registered mailbox in this project, or null. */
  holder(name: string, projectRoot: string): Promise<MbxOutcome<Required<MbxSession> | null>>;
  /** Release the mailbox a provider session holds (a lead's exit or reap, T14363). */
  release(session: Required<MbxSession>): Promise<MbxOutcome<MbxIdentityStatus>>;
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
export const runAgentMbx: MbxRunner = (args) =>
  new Promise((resolve) => {
    execFile(
      resolveAgentMbxBin(),
      [...args],
      {
        timeout: AGENTMBX_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, MBX_BUSY_DEADLINE_MS: String(MBX_BUSY_DEADLINE_MS) },
      },
      (err, stdout, stderr) => {
        const code = err ? err.code : 0;
        // A spawn error other than a missing binary (EACCES, ENOEXEC...) is an answer, not a
        // timeout: report 126 (cannot execute) so a send is never retried as if it timed out.
        const cannotRun = typeof code === 'string' && code !== 'ENOENT';
        resolve({
          missing: code === 'ENOENT',
          exitCode: typeof code === 'number' ? code : cannotRun ? 126 : err ? null : 0,
          stdout: String(stdout),
          stderr: cannotRun && err ? String(stderr) || err.message : String(stderr),
        });
      },
    );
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

/** Identity status from `status`/`claim` JSON (`{identity:{name,state}, unread}` or flat). */
function parseIdentity(stdout: string): MbxIdentityStatus {
  const root = asRecord(parseJson(stdout));
  const identity = asRecord(root?.['identity']) ?? root;
  const unread = root?.['unread'];
  return {
    name: str(identity, 'name') || null,
    state: str(identity, 'state') || 'unknown',
    role: str(identity, 'role') || null,
    unread: typeof unread === 'number' ? unread : 0,
  };
}

/** Runner used when `CLEO_AGENTMBX_DISABLE=1`: behaves as if agentmbx is absent. */
const disabledRunner: MbxRunner = async () => ({
  missing: true,
  exitCode: null,
  stdout: '',
  stderr: '',
});

/**
 * Create the adapter.
 *
 * @param runner - Process runner. Default {@link runAgentMbx}, or an absent
 *   CLI when `CLEO_AGENTMBX_DISABLE=1`.
 * @returns An {@link AgentMbxClient} that never throws.
 * @example
 * ```ts
 * const mbx = createAgentMbxClient();
 * const sent = await mbx.send({ as: 'w1', to: 'proj-lead', subject: 'done', body: 'T1 done' });
 * if (!sent.ok) log.warn(sent.warning);
 * ```
 */
export function createAgentMbxClient(runner?: MbxRunner): AgentMbxClient {
  const call = async (args: string[]): Promise<MbxOutcome<string>> => {
    const run =
      runner ?? (process.env['CLEO_AGENTMBX_DISABLE'] === '1' ? disabledRunner : runAgentMbx);
    const r = await run(args);
    if (r.missing) return { ok: false, warning: 'agentmbx is not installed (not on PATH)' };
    if (r.exitCode !== 0) {
      const detail = (r.stderr.trim() || r.stdout.trim()).split('\n')[0] ?? '';
      return {
        ok: false,
        warning: `agentmbx ${args[0]} failed (exit ${r.exitCode ?? 'killed'})${detail ? `: ${detail}` : ''}`,
      };
    }
    return { ok: true, value: r.stdout };
  };
  const receiptTokens = new Map<string, string>();
  const sessionArgs = (s?: MbxSession): string[] =>
    s ? ['--cli', s.cli, ...(s.session ? ['--session', s.session] : [])] : [];

  return {
    async available() {
      return (await call(['--version'])).ok;
    },
    async send(input) {
      const r = await call([
        'send',
        '--as',
        input.as,
        '--to',
        input.to,
        '--kind',
        input.kind ?? 'message',
        '--subject',
        input.subject,
        '-m',
        input.body,
        ...(input.replyTo ? ['--reply-to', input.replyTo] : []),
        ...(input.idempotencyKey ? ['--idempotency-key', input.idempotencyKey] : []),
        '--json',
      ]);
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
      const r = await call([
        'inbox',
        '--as',
        as,
        '--json',
        ...(opts?.ownerGrant ? ['--owner-grant'] : []),
        ...sessionArgs(session),
      ]);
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
    async claim(name, session) {
      // A positional: a name like `--all` would be parsed as a flag.
      if (!MBX_NAME.test(name))
        return { ok: false, warning: `invalid AgentMBX mailbox name: ${name}` };
      const r = await call([
        'identity',
        'claim',
        name,
        ...sessionArgs(session),
        '--wait-ms',
        String(MBX_WAIT_MS),
        '--json',
      ]);
      return r.ok ? { ok: true, value: parseIdentity(r.value) } : r;
    },
    async release(session) {
      const r = await call([
        'identity',
        'release',
        ...sessionArgs(session),
        '--wait-ms',
        String(MBX_WAIT_MS),
        '--json',
      ]);
      return r.ok ? { ok: true, value: parseIdentity(r.value) } : r;
    },
    async status(session) {
      const r = await call([
        'status',
        ...sessionArgs(session),
        '--json',
        '--schema',
        'mbx.status/v1',
      ]);
      return r.ok ? { ok: true, value: parseIdentity(r.value) } : r;
    },
    async holder(name, projectRoot) {
      if (!MBX_NAME.test(name))
        return { ok: false, warning: `invalid AgentMBX mailbox name: ${name}` };
      const r = await call(['identity', 'list', '--project', projectRoot, '--json']);
      if (!r.ok) return r;
      const rows = asRecord(parseJson(r.value))?.['identities'];
      const row = (Array.isArray(rows) ? rows : [])
        .map(asRecord)
        .find(
          (row) =>
            str(row, 'name') === name &&
            row?.['state'] === 'held' &&
            row?.['registered'] === true &&
            row?.['retired'] === false,
        );
      const holder = asRecord(row?.['holder']);
      const cli = str(holder, 'cli');
      const session = str(holder, 'session_id');
      return { ok: true, value: cli && session ? { cli, session } : null };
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
 * `idle` → idle. Only name, harness and status are returned; session ids,
 * paths and descriptions are dropped. A spawned worker that claims a mailbox
 * shows here with its harness, so host presence lists it (T14884).
 *
 * @param runner - Process runner (default {@link runAgentMbx}, absent when
 *   `CLEO_AGENTMBX_DISABLE=1`).
 * @returns The mailboxes, or a warning; never throws.
 */
export async function listLiveMailboxes(runner?: MbxRunner): Promise<MbxOutcome<MbxLiveMailbox[]>> {
  const run =
    runner ?? (process.env['CLEO_AGENTMBX_DISABLE'] === '1' ? disabledRunner : runAgentMbx);
  const r = await run(['identity', 'list', '--all', '--json']);
  if (r.missing) return { ok: false, warning: 'agentmbx is not installed (not on PATH)' };
  if (r.exitCode !== 0) {
    return { ok: false, warning: `agentmbx identity list failed (exit ${r.exitCode ?? 'killed'})` };
  }
  const rows = asRecord(parseJson(r.stdout))?.['identities'];
  if (!Array.isArray(rows)) return { ok: false, warning: 'agentmbx identity list: no identities' };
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
    });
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
 * reason column of a live row whose session was woken but never read its mail).
 */
function failedWakesByName(stdout: string, host: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of stdout.split('\n')) {
    const cols = line.split('\t');
    if (cols.length < 7 || cols[1] !== 'live') continue;
    const [name, at] = (cols[0] ?? '').split('@');
    if (!name || at !== host) continue;
    const m = /(\d+) woken work message\(s\) untaken/.exec(cols.slice(6).join('\t'));
    if (m) out.set(name, Number(m[1]));
  }
  return out;
}

/**
 * Live agents of a project that look stuck (T14924): the mailbox is held by a
 * live session (state `held`) that has unacked mail and no activity for
 * `quietMinutes`, or whose session was woken for work mail it never took up.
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
): Promise<MbxOutcome<MbxStuckAgent[]>> {
  const run =
    options.runner ?? (process.env['CLEO_AGENTMBX_DISABLE'] === '1' ? disabledRunner : runAgentMbx);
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
    if (row?.['state'] !== 'held' || row?.['registered'] !== true || row?.['retired'] === true) {
      continue;
    }
    const name = str(row, 'name');
    const cli = str(asRecord(row?.['holder']), 'cli');
    if (!MBX_NAME.test(name) || cli === '' || !rowInProject(row, projectRoot)) continue;
    const unread = row?.['unread'];
    const unackedMail = typeof unread === 'number' ? unread : 0;
    const quietMinutes = quietMinutesOf(row, now);
    const failedWakes = wakes ? (wakes.get(name) ?? 0) : null;
    const quiet = unackedMail > 0 && quietMinutes !== null && quietMinutes >= threshold;
    if (!quiet && !(failedWakes && failedWakes > 0)) continue;
    value.push({ name, harness: harnessOfMbxCli(cli), quietMinutes, unackedMail, failedWakes });
  }
  return { ok: true, value };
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
      a.quietMinutes !== null ? `no activity for ${a.quietMinutes} min` : 'activity unknown',
      `${a.unackedMail} unacked message(s)`,
      ...(a.failedWakes ? [`wake FAILED for ${a.failedWakes} work message(s)`] : []),
    ];
    return `${a.name} (${a.harness}: ${facts.join(', ')})`;
  });
  return `W_STUCK_AGENTS: ${agents.length} agent(s) show live but look stuck: ${parts.join('; ')}. Check each session (agentmbx diagnostics --mailbox <name>) or reassign its work.`;
}

/**
 * The AgentMBX mailbox of the worker `orchestrate spawn` starts for a task
 * (`t123-worker`): named in its prompt and posted to the hub directory (T14884).
 *
 * @param taskId - Task id.
 * @returns A {@link MBX_NAME}, or `null` when the task id cannot form one.
 */
export function workerMailboxName(taskId: string): string | null {
  const name = `${taskId.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}-worker`.slice(0, 40);
  return MBX_NAME.test(name) ? name : null;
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
 * @param explicit - Mailbox given on the command line.
 * @param client - AgentMBX adapter.
 * @returns A valid mailbox name, or `undefined`.
 */
export async function resolveLeadMailbox(
  projectRoot: string,
  explicit?: string,
  client: AgentMbxClient = createAgentMbxClient(),
): Promise<string | undefined> {
  if (explicit && !MBX_NAME.test(explicit)) {
    // @sync-invariant none:input-shape explicit report destinations must be registerable mailbox names
    throw new CleoError(ExitCode.VALIDATION_ERROR, 'Invalid AgentMBX mailbox name', {
      codeName: 'E_LEAD_MAILBOX_INVALID',
      fix: 'Use a 2–40 character lowercase mailbox name containing only letters, digits and hyphens, starting with a letter or digit.',
    });
  }
  const orchestrate = (await loadConfig(projectRoot)).orchestrate;
  const name =
    explicit ??
    (orchestrate?.leadWorker?.v1 === true
      ? (process.env['CLEO_LEAD_MAILBOX'] ?? orchestrate.leadMailbox?.name)
      : undefined);
  if (!name || !MBX_NAME.test(name)) return undefined;
  const holder = await client.holder(name, projectRoot);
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
 * CLEO does not depend on it yet: the CLI runner stays the default, and a host
 * that has the package passes `openMailbox` to {@link createAgentMbxCoreTransport}.
 */
export const AGENTMBX_CORE_TARGET = '^0.5.64';

/** The subset of agentmbx/core `SendInput` this seam sends. */
export interface AgentMbxCoreSendInput {
  /** Recipient mailbox(es). */
  to: string | string[];
  /** Subject line. */
  subject?: string;
  /** Message body. */
  body?: string;
  /** Message kind. */
  kind?: MbxKind;
  /** Thread parent. */
  replyTo?: string;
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
  return {
    async send(input: MbxSendInput): Promise<MbxOutcome<MbxSendResult>> {
      if (!MBX_NAME.test(input.as)) {
        return { ok: false, warning: 'invalid sender mailbox: ' + input.as };
      }
      const to = input.to
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (to.length === 0) return { ok: false, warning: 'no recipient' };
      let mailbox: AgentMbxCoreMailbox | undefined;
      try {
        mailbox = await open({ as: input.as });
        const sent = await mailbox.send({
          to: to.length === 1 ? to[0] : to,
          subject: input.subject,
          body: input.body,
          kind: input.kind ?? 'message',
          ...(input.replyTo ? { replyTo: input.replyTo } : {}),
          ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
          receiptToken: true,
        });
        return {
          ok: true,
          value: {
            id: sent.id,
            receiptToken: sent.receipt_token ?? null,
            duplicate: sent.duplicate,
          },
        };
      } catch (err) {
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
