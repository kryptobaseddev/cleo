/**
 * Append-only gate audit trail for evidence-based verification (T832 / ADR-051).
 *
 * Every `cleo verify` write appends a single JSON line to
 * `.cleo/audit/gates.jsonl`.  Emergency overrides (`CLEO_OWNER_OVERRIDE=1`)
 * additionally append to `.cleo/audit/force-bypass.jsonl`.
 *
 * Writers MUST use {@link appendGateAuditLine} or
 * {@link appendForceBypassLine} — direct file writes are forbidden.
 *
 * Signed variants ({@link appendSignedGateAuditLine},
 * {@link verifyAuditHistory}) were added in T947 / ADR-054 (draft) and attach
 * an Ed25519 `_sig` field produced by `llmtxt/identity`. Unsigned entries
 * remain valid for backwards compatibility.
 *
 * @task T832
 * @task T947
 * @adr ADR-051 §6
 * @adr ADR-054 (draft)
 */

import { appendFile, mkdir, open, readFile } from 'node:fs/promises';
import { dirname, resolve as resolvePath } from 'node:path';

import type { GateEvidence } from '@cleocode/contracts';
import type { SessionIdentityLookup } from '@cleocode/contracts/signing-identity.js';
import { type AuditSignature, verifyAuditLine } from '../identity/cleo-identity.js';
import type { SigningBrokerClient } from '../identity/signing-broker.js';
import { getLogger } from '../logger.js';
import { assertLiveProjectRoot } from '../paths.js';
import { resolveAgentIdFromEnv } from '../sessions/session-id.js';

/** Attribute evidence writes to the bound session, even when no --agent was supplied. */
export async function evidenceWriter(
  projectRoot: string,
  sessionId?: string | null,
  agent?: string,
) {
  const { getSession, resolveBoundSession } = await import('../store/session-store.js');
  const session = sessionId
    ? await getSession(sessionId, projectRoot)
    : (await resolveBoundSession(projectRoot))?.session;
  return {
    sessionId: session?.id ?? sessionId ?? null,
    actor:
      session?.agentHandle ||
      session?.agentIdentifier ||
      resolveAgentIdFromEnv() ||
      agent ||
      'unknown',
  };
}

/**
 * One record appended to `.cleo/audit/gates.jsonl`.
 *
 * The record schema is append-only — new fields MAY be added, existing
 * field semantics MUST NOT change.
 *
 * @task T832
 */
export interface GateAuditRecord {
  /** ISO 8601 timestamp of the write. */
  timestamp: string;
  /** Task ID being verified. */
  taskId: string;
  /** Gate name, or "*all*" for a multi-gate set. */
  gate: string;
  /** Write action. */
  action: 'set' | 'reset' | 'all';
  /** Evidence backing this write (undefined for reset). */
  evidence?: GateEvidence;
  /** Agent identifier. */
  agent: string;
  /** Session identifier. */
  sessionId: string | null;
  /** True when the gate is now passed. */
  passed: boolean;
  /** True when CLEO_OWNER_OVERRIDE was set. */
  override: boolean;
  /**
   * Cryptographic attestation status of this audit record (T15383):
   * - `'broker-attested'`: signed by an authenticated per-session signing broker.
   * - `'owner-approved'`: authorized via T15381 cryptographic owner approval / key.
   * - `'unattested'`: written without a signing broker or owner proof (missing
   *   agent env NEVER implies owner and is never counted as an agent attestation).
   */
  attestation?: 'broker-attested' | 'owner-approved' | 'unattested';
}

/**
 * Extended record appended to `.cleo/audit/force-bypass.jsonl` when an
 * override was used.
 *
 * @task T832
 * @task T1501
 * @task T1502
 */
export interface ForceBypassRecord extends GateAuditRecord {
  /** Reason supplied via CLEO_OWNER_OVERRIDE_REASON env. */
  overrideReason: string;
  /** Process ID that performed the bypass. */
  pid: number;
  /** CLI command line invocation (best-effort). */
  command: string;
  /**
   * 1-based ordinal of this override within the current session (T1501 / P0-5).
   * Enables post-hoc audit of escalation patterns within a single session.
   */
  sessionOverrideOrdinal?: number;
  /**
   * True when the same evidence atom was applied to >3 distinct tasks and
   * `--shared-evidence` was passed to acknowledge the reuse (T1502 / P0-6).
   */
  sharedEvidence?: boolean;
  /**
   * True when the same evidence atom was applied to >3 distinct tasks but
   * `--shared-evidence` was NOT passed — a warning was emitted instead of
   * a hard reject (non-strict mode, T1502 / P0-6).
   */
  sharedAtomWarning?: boolean;
  /**
   * True when the override originated from a worktree-orchestrate workflow and
   * was exempt from the per-session cap counter (T1504 / ADR-059 §D3).
   *
   * The entry is still logged in force-bypass.jsonl for full audit coverage.
   */
  workTreeContext?: boolean;
}

/**
 * Resolve the project-relative path of the gates audit log.
 *
 * @param projectRoot - Absolute path to the project root
 * @returns Absolute path to `.cleo/audit/gates.jsonl`
 *
 * @task T832
 */
export function getGateAuditPath(projectRoot: string): string {
  return resolvePath(assertLiveProjectRoot(projectRoot), '.cleo', 'audit', 'gates.jsonl');
}

/**
 * Resolve the project-relative path of the force-bypass audit log.
 *
 * @param projectRoot - Absolute path to the project root
 * @returns Absolute path to `.cleo/audit/force-bypass.jsonl`
 *
 * @task T832
 */
export function getForceBypassPath(projectRoot: string): string {
  return resolvePath(assertLiveProjectRoot(projectRoot), '.cleo', 'audit', 'force-bypass.jsonl');
}

/**
 * Append a single line to `.cleo/audit/gates.jsonl`.
 *
 * Creates the audit directory on first use.  Serialises as a single line
 * with no trailing whitespace other than the final newline so the file
 * remains valid JSON-lines (`.jsonl`).
 *
 * @param projectRoot - Absolute path to the project root
 * @param record - Audit record to append
 *
 * @example
 * ```ts
 * await appendGateAuditLine('/project', {
 *   timestamp: new Date().toISOString(),
 *   taskId: 'T832',
 *   gate: 'implemented',
 *   action: 'set',
 *   evidence,
 *   agent: 'opus-lead',
 *   sessionId: 'ses_xxx',
 *   passed: true,
 *   override: false,
 * });
 * ```
 *
 * @task T832
 * @adr ADR-051 §6.1
 */
export async function appendGateAuditLine(
  projectRoot: string,
  record: GateAuditRecord,
): Promise<void> {
  const path = getGateAuditPath(projectRoot);
  await mkdir(dirname(path), { recursive: true });
  const stamped: GateAuditRecord = {
    ...record,
    attestation: record.attestation ?? 'unattested',
  };
  const line = `${JSON.stringify(stamped)}\n`;
  await appendFile(path, line, { encoding: 'utf-8' });
}

/**
 * Append a single line to `.cleo/audit/force-bypass.jsonl`.
 *
 * @param projectRoot - Absolute path to the project root
 * @param record - Override record to append
 *
 * @task T832
 * @adr ADR-051 §6.2
 */
export async function appendForceBypassLine(
  projectRoot: string,
  record: ForceBypassRecord,
): Promise<void> {
  const path = getForceBypassPath(projectRoot);
  await mkdir(dirname(path), { recursive: true });
  const line = `${JSON.stringify(record)}\n`;
  await appendFile(path, line, { encoding: 'utf-8' });
}

// ---------------------------------------------------------------------------
// Signed audit variants (T947 / ADR-054 draft)
// ---------------------------------------------------------------------------

/**
 * A {@link GateAuditRecord} that carries an optional Ed25519 signature.
 *
 * When present, `_sig` is computed over the UTF-8 bytes of the canonical
 * JSON line **without** the `_sig` field. Unsigned entries (pre-T947 or
 * opt-out writers) omit the field entirely.
 *
 * @task T947
 */
export interface SignedGateAuditRecord extends GateAuditRecord {
  /** Optional signature envelope attached to signed entries. */
  _sig?: AuditSignature;
}

/** Read past verify/done writers, including gates recorded before transactional attribution. */
export async function* gateWritesFor(projectRoot: string, taskId: string) {
  const file = await open(getGateAuditPath(projectRoot), 'r').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    },
  );
  if (!file) return;
  let malformed = 0;
  try {
    for await (const line of file.readLines()) {
      if (!line.includes(taskId)) continue;
      let record: SignedGateAuditRecord;
      try {
        record = JSON.parse(line);
      } catch {
        malformed++;
        continue;
      }
      if (record?.taskId === taskId && (record.action === 'set' || record.action === 'all')) {
        yield record;
      }
    }
  } finally {
    await file.close();
    if (malformed)
      getLogger('tasks:gate-audit').warn(
        { taskId, malformed },
        'Skipped malformed gate audit lines',
      );
  }
}

/**
 * Stable-order serialization helper — ensures the unsigned canonical bytes
 * used for signing match the bytes used for verification regardless of key
 * insertion order.
 *
 * Matches `JSON.stringify` default semantics (insertion order) because
 * verifiers strip `_sig` and re-serialise the remaining object with
 * `JSON.stringify(record)` — so producers and consumers must agree on a
 * single serialisation. We canonicalise by sorting keys.
 *
 * @internal
 */
function canonicalJson(record: GateAuditRecord): string {
  // Sort top-level keys alphabetically for deterministic serialisation.
  // Nested objects (e.g. `evidence`) are stringified with default ordering —
  // this matches how they are produced by the verifier and avoids a deep
  // rewrite of existing GateEvidence shapes.
  const sortedKeys = Object.keys(record).sort();
  const ordered: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    ordered[key] = record[key as keyof GateAuditRecord];
  }
  return JSON.stringify(ordered);
}

/**
 * Append a cryptographically-signed line to `.cleo/audit/gates.jsonl`.
 *
 * Signs strictly through the active signing broker (either an explicit
 * {@link SigningBrokerClient} or `resolveBrokerClientFromEnv()`). **Fails
 * closed** with `E_SIGNING_BROKER_REQUIRED` when no broker is available —
 * NEVER falls back to the shared `.cleo/keys/cleo-identity.json` project key
 * (T15383).
 *
 * When `record.sessionId` is non-null, the broker enforces that it matches the
 * calling session's authenticated bound token (`E_SIGNING_SESSION_MISMATCH`),
 * and stamps `{ sig, pub, sessionId, agentId, role, mode: 'raw', signedAt }`
 * onto `_sig`.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param record - Audit record to sign and append.
 * @param signer - Optional explicit {@link SigningBrokerClient} (defaults to env broker).
 * @returns The signature envelope that was attached.
 * @throws {@link SigningBrokerError} (`E_SIGNING_BROKER_REQUIRED`) when no broker is active.
 *
 * @task T947
 * @task T15383
 * @adr ADR-054 (draft)
 */
export async function appendSignedGateAuditLine(
  projectRoot: string,
  record: GateAuditRecord,
  signer?: SigningBrokerClient,
): Promise<AuditSignature> {
  const attestedRecord: GateAuditRecord = { ...record, attestation: 'broker-attested' };
  const canonical = canonicalJson(attestedRecord);
  const { resolveBrokerClientFromEnv, SigningBrokerError } = await import(
    '../identity/signing-broker.js'
  );

  const brokerClient =
    signer ?? resolveBrokerClientFromEnv(process.env, { allowDefaultSocket: true });
  if (brokerClient === null) {
    // @sync-invariant none:local-only fail-closed broker signing guard is device-local
    throw new SigningBrokerError(
      'E_SIGNING_BROKER_REQUIRED',
      'E_SIGNING_BROKER_REQUIRED: refusing to sign gate audit record without an active signing broker; never falling back to the shared .cleo/keys/cleo-identity.json project key. Fix: start the signing broker (cleo orchestrate lead / warm daemon / startSigningBrokerServer) and set CLEO_SIGNING_BROKER_SOCKET.',
    );
  }

  const envSig = await brokerClient.sign(canonical, {
    mode: 'raw',
    ...(record.sessionId !== null ? { expectedSessionId: record.sessionId } : {}),
  });
  const signature: AuditSignature = {
    sig: envSig.sig,
    pub: envSig.pub,
    sessionId: envSig.sessionId,
    agentId: envSig.agentId,
    role: envSig.role,
    mode: envSig.mode,
    signedAt: envSig.signedAt,
  };

  const signed: SignedGateAuditRecord = { ...attestedRecord, _sig: signature };

  const path = getGateAuditPath(projectRoot);
  await mkdir(dirname(path), { recursive: true });
  const line = `${JSON.stringify(signed)}\n`;
  await appendFile(path, line, { encoding: 'utf-8' });
  return signature;
}

/**
 * Single attribution failure recorded by {@link verifyAuditHistory} when a
 * {@link SessionIdentityLookup} registry is supplied (T15383).
 */
export interface AuditAttributionFailure {
  /** 1-based line number in `.cleo/audit/gates.jsonl`. */
  readonly line: number;
  /** Task ID from the audit record. */
  readonly taskId: string;
  /** Failure reason from {@link attributeSignatureWithRegistry}. */
  readonly reason: string;
  /** Human-readable detail. */
  readonly detail: string;
}

/**
 * Counts returned by {@link verifyAuditHistory}.
 *
 * @task T947
 * @task T15383
 */
export interface AuditHistoryReport {
  /** Total parsed lines (invalid JSON lines are skipped silently). */
  total: number;
  /** Entries that carried a `_sig` field (valid or not). */
  signed: number;
  /**
   * Signed entries whose signature validated cryptographically (and, when a
   * `registry` is provided, also matched the registered session public key).
   */
  verified: number;
  /** Entries with no `_sig` field (legacy / unattested). */
  unsigned: number;
  /** Entries explicitly labelled `attestation: 'unattested'` or lacking a signature (T15383). */
  unattested: number;
  /** Signed entries verified AND attributed to one registered session (T15383). */
  attributed: number;
  /** Signed entries that could not be attributed to a registered session (T15383). */
  unattributed: number;
  /** Detailed attribution failures when a registry is provided (T15383). */
  attributionFailures: AuditAttributionFailure[];
}

/**
 * Options for {@link verifyAuditHistory}.
 *
 * @task T15383
 */
export interface VerifyAuditHistoryOptions {
  /**
   * Authoritative public-key registry (a {@link SigningBroker},
   * {@link SigningBrokerClient}, or public snapshot) used to attribute every
   * signed entry to its single registered session and reject forged
   * cross-agent signatures.
   */
  readonly registry?: SessionIdentityLookup;
  /**
   * When true, refuse (throw `SigningBrokerError('E_SIGNING_BROKER_REQUIRED')`)
   * if any gate audit entry is unattested or fails signature/session attribution
   * (T15383).
   */
  readonly requireAttestation?: boolean;
}

/**
 * Read `.cleo/audit/gates.jsonl` and report signature integrity and
 * per-session attribution (T947 · T15383).
 *
 * For every line:
 * - Lines without `_sig` increment `unsigned`.
 * - Lines with `_sig` increment `signed`.
 * - When `options.registry` is provided, each signed line is verified AND
 *   attributed via {@link attributeSignatureWithRegistry}: a signature only
 *   counts as `verified` and `attributed` when its Ed25519 signature is valid
 *   AND its `pub` matches the registered public key for its `sessionId`.
 * - Without `options.registry`, cryptographic verification runs via
 *   {@link verifyAuditLine} (backwards-compatible with pre-T15383 callers).
 *
 * This helper is intentionally permissive: it is a **read-only report**, not
 * an enforcement gate. Policy enforcement is the caller's responsibility.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param options - Optional identity registry for per-session attribution.
 * @returns Aggregate counts across the entire file.
 *
 * @task T947
 * @task T15383
 * @adr ADR-054 (draft)
 */
export async function verifyAuditHistory(
  projectRoot: string,
  options: VerifyAuditHistoryOptions = {},
): Promise<AuditHistoryReport> {
  const path = getGateAuditPath(projectRoot);
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch {
    return {
      total: 0,
      signed: 0,
      verified: 0,
      unsigned: 0,
      unattested: 0,
      attributed: 0,
      unattributed: 0,
      attributionFailures: [],
    };
  }

  const report: AuditHistoryReport = {
    total: 0,
    signed: 0,
    verified: 0,
    unsigned: 0,
    unattested: 0,
    attributed: 0,
    unattributed: 0,
    attributionFailures: [],
  };
  const lines = raw.split('\n').filter((l) => l.length > 0);
  // Auto-resolve the live signing broker registry when present in env (T15383),
  // so callers without explicit wiring still verify session attribution.
  let registry: SessionIdentityLookup | undefined = options.registry;
  if (registry === undefined && process.env['CLEO_SIGNING_BROKER_SOCKET']) {
    const { resolveBrokerClientFromEnv } = await import('../identity/signing-broker.js');
    registry = resolveBrokerClientFromEnv() ?? undefined;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) {
      continue;
    }
    report.total += 1;

    const sigHolder = parsed as { _sig?: unknown };
    if (
      typeof sigHolder._sig === 'object' &&
      sigHolder._sig !== null &&
      typeof (sigHolder._sig as { sig?: unknown }).sig === 'string' &&
      typeof (sigHolder._sig as { pub?: unknown }).pub === 'string'
    ) {
      report.signed += 1;
      const { _sig, ...rest } = parsed as SignedGateAuditRecord;
      const record = rest as GateAuditRecord;
      const canonical = canonicalJson(record);

      if (record.attestation === 'unattested') {
        report.unattested += 1;
        report.unattributed += 1;
        report.attributionFailures.push({
          line: i + 1,
          taskId: record.taskId,
          reason: 'unregistered_session',
          detail: 'Audit record is explicitly marked unattested and never counts as attested.',
        });
      } else if (registry !== undefined) {
        const { attributeSignatureWithRegistry } = await import('../identity/signing-broker.js');
        const attribution = await attributeSignatureWithRegistry(
          canonical,
          _sig!,
          registry,
          record.sessionId ?? undefined,
        );
        if (attribution.attributed) {
          report.verified += 1;
          report.attributed += 1;
        } else {
          report.unattributed += 1;
          report.attributionFailures.push({
            line: i + 1,
            taskId: record.taskId,
            reason: attribution.reason,
            detail: attribution.detail,
          });
        }
      } else {
        const ok = await verifyAuditLine(canonical, _sig!.sig, _sig!.pub);
        if (ok) {
          report.verified += 1;
        }
        report.unattributed += 1;
      }
    } else {
      const record = parsed as GateAuditRecord;
      report.unsigned += 1;
      if (record.attestation !== 'owner-approved') {
        report.unattested += 1;
      }
    }
  }

  if (
    options.requireAttestation &&
    (report.unattested > 0 ||
      report.attributionFailures.length > 0 ||
      report.verified < report.signed)
  ) {
    const { SigningBrokerError } = await import('../identity/signing-broker.js');
    // @sync-invariant none:local-only read-only attestation enforcement check
    throw new SigningBrokerError(
      'E_SIGNING_BROKER_REQUIRED',
      `E_SIGNING_BROKER_REQUIRED: audit history contains unattested or unverified gate entries (unattested=${report.unattested}, attributionFailures=${report.attributionFailures.length}, signed=${report.signed}, verified=${report.verified}).`,
    );
  }

  return report;
}
