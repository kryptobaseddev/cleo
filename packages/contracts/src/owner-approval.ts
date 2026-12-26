/**
 * Owner-signed approval (T14928): one record the owner signs, in their own
 * terminal, that names a list of tasks and verification gates. A lead session
 * then redeems it per task on `cleo verify --gate` instead of the owner running
 * `CLEO_OWNER_OVERRIDE=1` themselves; a task or gate outside the list is refused.
 *
 * @task T14928
 */

/** One owner-signed approval. */
export interface OwnerApproval {
  /** Approval id (`oa-<hex>`), passed as `CLEO_OWNER_APPROVAL=<id>` to redeem it. */
  id: string;
  /** The only task ids it may be redeemed for. */
  tasks: string[];
  /** The only verification gates it may be redeemed for. */
  gates: string[];
  /** Why the owner approved it (recorded on every redeemed gate). */
  reason: string;
  /** ISO time it was issued. */
  issuedAt: string;
  /** ISO time it stops counting (at most 30 days after issue). */
  expiresAt: string;
  /** The owner session that signed it. */
  sessionId: string | null;
  /** Enrolled owner public key (hex) that signed it. */
  ownerPubkey: string;
  /** Ed25519 signature (hex) over the approval's fields. */
  sig: string;
}

/** An approval as `cleo config owner-approve --list` reports it. */
export interface OwnerApprovalStatus extends OwnerApproval {
  /** Whether it can be redeemed now, and if not why. */
  state: 'active' | 'expired' | 'tampered';
  /** Why it is tampered, when it is. */
  why?: string;
}
