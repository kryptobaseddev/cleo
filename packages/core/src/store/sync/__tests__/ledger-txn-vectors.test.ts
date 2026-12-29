/**
 * The signed vectors of ledger format 2 (T16554), which cleo-nexus runs too:
 * what the schema takes and refuses, and that the signing code gives the same text.
 *
 * @task T16554
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { LedgerTxn } from '@cleocode/contracts/ledger';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../../cloud/crypto.js';
import { canonicalJson } from '../sealer-values.js';
import { txnSigningMessage, verifyTxnSignature } from '../txn-signing.js';

interface Vector {
  readonly name: string;
  readonly stream: string;
  readonly message: string;
  readonly body: string;
  readonly bodySha256: string;
}
const CONTRACTS = resolve(import.meta.dirname, '../../../../../contracts');
const vectors = JSON.parse(
  readFileSync(resolve(CONTRACTS, 'schemas/ledger-txn-vectors.json'), 'utf8'),
) as { publicKey: string } & Record<'valid' | 'malformed' | 'wrongStream', Vector[]>;
const { valid, malformed, wrongStream } = vectors;
const publicKey = Buffer.from(vectors.publicKey, 'base64');

describe('ledger format 2 vectors', () => {
  it.each([...valid, ...malformed, ...wrongStream])('is signed as sync signs: $name', (vector) => {
    const { stream, message, body, bodySha256 } = vector;
    const txn = JSON.parse(body) as LedgerTxn;
    expect(canonicalJson(txn)).toBe(body);
    expect(sha256Hex(Buffer.from(body, 'utf8'))).toBe(bodySha256);
    expect(Buffer.from(txnSigningMessage(stream, txn)).toString('utf8')).toBe(message);
    expect(verifyTxnSignature(publicKey, stream, txn)).toBe(true);
  });

  it.each([...valid, ...wrongStream])('is read whole: $name', ({ body }) => {
    expect(LedgerTxn.parse(JSON.parse(body))).toEqual(JSON.parse(body));
  });

  it.each(malformed)('is refused for what it names: $name', ({ body }) => {
    const { error } = LedgerTxn.safeParse(JSON.parse(body));
    expect(error?.issues.map((issue) => issue.path)).toEqual([['shared']]);
  });

  it('covers the link with the signature', () => {
    const [{ stream, body }] = valid as [Vector];
    const txn = JSON.parse(body) as LedgerTxn;
    const other = { ...txn, shared: txn.shared?.replace(/41$/, '40') };
    expect(verifyTxnSignature(publicKey, stream, other)).toBe(false);
  });

  it('ships them with the contracts package', () => {
    const { exports } = JSON.parse(readFileSync(resolve(CONTRACTS, 'package.json'), 'utf8'));
    expect(exports['./ledger/vectors.json']).toBe('./schemas/ledger-txn-vectors.json');
  });
});
