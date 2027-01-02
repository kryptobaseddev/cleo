import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  type OwnerQuestionAnswer,
  type OwnerQuestionRequest,
  ownerQuestionAnswerBytes,
  ownerQuestionRequestHash,
  verifyOwnerQuestionAnswer,
} from '../owner-question-receipt.js';

const request: OwnerQuestionRequest = {
  id: 'question-nonce-1',
  projectId: 'project-a',
  decisionId: 'D1',
  taskId: 'T1',
  sessionId: 'session-a',
  sessionGeneration: 3,
  providerId: 'claude-code',
  detachedProofHash: 'c'.repeat(64),
  question: 'Which route?',
  recommended: 'A',
  recordHash: 'a'.repeat(64),
  options: [
    { label: 'A', description: 'First route' },
    { label: 'B', description: 'Second route' },
  ],
  issuedAt: 1000,
  expiresAt: 100000,
};
const now = 5000;
const owner = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
const key = owner.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const otherKey = other.publicKey
  .export({ format: 'der', type: 'spki' })
  .subarray(-32)
  .toString('hex');

function receipt(
  changes: Partial<Omit<OwnerQuestionAnswer, 'signature'>> = {},
  signer = owner.privateKey,
): OwnerQuestionAnswer {
  const answer: Omit<OwnerQuestionAnswer, 'signature'> = {
    version: 1,
    requestHash: ownerQuestionRequestHash(request),
    requestId: request.id,
    projectId: request.projectId,
    decisionId: request.decisionId,
    sessionId: request.sessionId,
    sessionGeneration: request.sessionGeneration,
    option: 'A',
    note: 'Explicit owner choice',
    expiresAt: request.expiresAt,
    answeredAt: 4000,
    ...changes,
  };
  return {
    ...answer,
    signature: sign(null, ownerQuestionAnswerBytes(answer), signer).toString('hex'),
  };
}

describe('exact detached owner question receipt (cryptographic foundation)', () => {
  it('accepts the exact option and signed note from the current enrolled owner', () => {
    const answer = receipt();
    expect(verifyOwnerQuestionAnswer(answer, request, key, now)).toEqual(answer);
  });

  it.each([
    { requestId: 'different-nonce' },
    { projectId: 'project-b' },
    { decisionId: 'D2' },
    { sessionId: 'session-b' },
    { sessionGeneration: 4 },
    { option: 'a' },
    { option: 'C' },
    { expiresAt: 100001 },
    { answeredAt: 999 },
    { answeredAt: now + 1 },
    { requestHash: '0'.repeat(64) },
  ])('refuses a genuinely owner-signed but mismatched receipt %j', (changes) => {
    expect(verifyOwnerQuestionAnswer(receipt(changes), request, key, now)).toBeNull();
  });

  it('refuses a changed question, option text, task or provider even with the same decision id', () => {
    const answer = receipt();
    for (const changed of [
      { ...request, question: 'Different question' },
      { ...request, recommended: 'B' },
      { ...request, recordHash: 'b'.repeat(64) },
      { ...request, taskId: 'T2' },
      { ...request, providerId: 'codex' },
      { ...request, detachedProofHash: 'd'.repeat(64) },
      { ...request, options: [{ label: 'A', description: 'Different meaning' }] },
      { ...request, sessionGeneration: 4 },
      { ...request, id: 'replacement-nonce' },
    ]) {
      expect(verifyOwnerQuestionAnswer(answer, changed, key, now)).toBeNull();
    }
  });

  it('refuses unrelated OWNER notices, malformed fields, tampering and another owner key', () => {
    expect(
      verifyOwnerQuestionAnswer({ authority: 'OWNER', body: 'Hello' }, request, key, now),
    ).toBeNull();
    expect(verifyOwnerQuestionAnswer({ ...receipt(), extra: true }, request, key, now)).toBeNull();
    expect(verifyOwnerQuestionAnswer({ ...receipt(), option: 'B' }, request, key, now)).toBeNull();
    expect(verifyOwnerQuestionAnswer(receipt({}, other.privateKey), request, key, now)).toBeNull();
    expect(verifyOwnerQuestionAnswer(receipt(), request, otherKey, now)).toBeNull();
  });

  it('refuses expired requests and duplicate exact option labels', () => {
    expect(verifyOwnerQuestionAnswer(receipt(), request, key, request.expiresAt)).toBeNull();
    const ambiguous = { ...request, options: [request.options[0]!, request.options[0]!] };
    expect(
      verifyOwnerQuestionAnswer(
        receipt({ requestHash: ownerQuestionRequestHash(ambiguous) }),
        ambiguous,
        key,
        now,
      ),
    ).toBeNull();
  });
});
