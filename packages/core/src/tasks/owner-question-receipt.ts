/**
 * Exact detached owner-question receipt, independent of the transport.
 *
 * This module is a verification foundation, not an approval or resume API.
 * Callers must resolve the current trusted project-owner key, load the durable
 * current pending request, verify the outer direct-OWNER envelope, then consume
 * the receipt atomically with the ledger write. Never derive those inputs from
 * the receipt itself. A native harness acknowledgement is a separate proof.
 */
import { createHash, createPublicKey, verify } from 'node:crypto';

export interface OwnerQuestionRequest {
  id: string;
  projectId: string;
  decisionId: string;
  taskId: string;
  sessionId: string;
  sessionGeneration: number;
  providerId: string;
  detachedProofHash: string;
  question: string;
  recommended: string;
  /** Exact persisted decision/rationale/alternatives digest. */
  recordHash: string;
  options: readonly { label: string; description: string }[];
  issuedAt: number;
  expiresAt: number;
}

export interface OwnerQuestionAnswer {
  version: 1;
  requestHash: string;
  requestId: string;
  projectId: string;
  decisionId: string;
  sessionId: string;
  sessionGeneration: number;
  option: string;
  note: string | null;
  expiresAt: number;
  answeredAt: number;
  signature: string;
}

const DOMAIN = 'CLEO owner-question receipt v1';
const HEX_32 = /^[0-9a-f]{64}$/;
const HEX_64 = /^[0-9a-f]{128}$/;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Fixed field order; text must not be normalized or truncated by a signer. */
export function ownerQuestionRequestHash(request: OwnerQuestionRequest): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        DOMAIN,
        'request',
        request.id,
        request.projectId,
        request.decisionId,
        request.taskId,
        request.sessionId,
        request.sessionGeneration,
        request.providerId,
        request.detachedProofHash,
        request.question,
        request.recommended,
        request.recordHash,
        request.options.map(({ label, description }) => [label, description]),
        request.issuedAt,
        request.expiresAt,
      ]),
    )
    .digest('hex');
}

/** The bytes a current enrolled owner signs, not a generic approval. */
export function ownerQuestionAnswerBytes(answer: Omit<OwnerQuestionAnswer, 'signature'>): Buffer {
  return Buffer.from(
    JSON.stringify([
      DOMAIN,
      'answer',
      answer.version,
      answer.requestHash,
      answer.requestId,
      answer.projectId,
      answer.decisionId,
      answer.sessionId,
      answer.sessionGeneration,
      answer.option,
      answer.note,
      answer.expiresAt,
      answer.answeredAt,
    ]),
    'utf8',
  );
}

function decodeAnswer(value: unknown): OwnerQuestionAnswer | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const required = [
    'version',
    'requestHash',
    'requestId',
    'projectId',
    'decisionId',
    'sessionId',
    'sessionGeneration',
    'option',
    'note',
    'expiresAt',
    'answeredAt',
    'signature',
  ];
  if (
    Object.keys(row).length !== required.length ||
    !required.every((key) => Object.hasOwn(row, key))
  ) {
    return null;
  }
  if (
    row.version !== 1 ||
    ![
      'requestHash',
      'requestId',
      'projectId',
      'decisionId',
      'sessionId',
      'option',
      'signature',
    ].every((key) => typeof row[key] === 'string') ||
    typeof row.sessionGeneration !== 'number' ||
    !Number.isSafeInteger(row.sessionGeneration) ||
    typeof row.expiresAt !== 'number' ||
    !Number.isSafeInteger(row.expiresAt) ||
    typeof row.answeredAt !== 'number' ||
    !Number.isSafeInteger(row.answeredAt) ||
    !(row.note === null || (typeof row.note === 'string' && row.note.length <= 8192))
  ) {
    return null;
  }
  return row as unknown as OwnerQuestionAnswer;
}

/**
 * Verify exact question and choice against CURRENT local trusted state.
 *
 * A true result is only a cryptographic match. Does not verify the outer
 * AgentMBX frame, resolve owner enrollment, consume a nonce, mutate a task,
 * resume a native session, or approve any other action.
 */
export function verifyOwnerQuestionAnswer(
  value: unknown,
  request: OwnerQuestionRequest,
  currentOwnerPublicKey: string,
  now: number,
): OwnerQuestionAnswer | null {
  const answer = decodeAnswer(value);
  if (
    answer === null ||
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(request.issuedAt) ||
    !Number.isSafeInteger(request.expiresAt) ||
    request.issuedAt > now ||
    request.expiresAt <= now ||
    request.expiresAt - request.issuedAt > MAX_AGE_MS ||
    !HEX_32.test(currentOwnerPublicKey) ||
    !HEX_32.test(request.recordHash) ||
    !HEX_32.test(request.detachedProofHash) ||
    request.options.filter(({ label }) => label === request.recommended).length !== 1 ||
    !HEX_32.test(answer.requestHash) ||
    !HEX_64.test(answer.signature) ||
    answer.requestHash !== ownerQuestionRequestHash(request) ||
    answer.requestId !== request.id ||
    answer.projectId !== request.projectId ||
    answer.decisionId !== request.decisionId ||
    answer.sessionId !== request.sessionId ||
    answer.sessionGeneration !== request.sessionGeneration ||
    answer.expiresAt !== request.expiresAt ||
    answer.answeredAt < request.issuedAt ||
    answer.answeredAt > now ||
    request.options.filter(({ label }) => label === answer.option).length !== 1
  ) {
    return null;
  }
  try {
    // RFC 8410 Ed25519 SubjectPublicKeyInfo, 32-byte enrolled raw key.
    const key = createPublicKey({
      key: Buffer.concat([
        Buffer.from('302a300506032b6570032100', 'hex'),
        Buffer.from(currentOwnerPublicKey, 'hex'),
      ]),
      format: 'der',
      type: 'spki',
    });
    return verify(null, ownerQuestionAnswerBytes(answer), key, Buffer.from(answer.signature, 'hex'))
      ? answer
      : null;
  } catch {
    return null;
  }
}
