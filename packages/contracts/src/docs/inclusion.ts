/** Immutable receipt identity. Preserve the original identity across display aliases. */
export interface InclusionPin {
  readonly project: string;
  readonly lineage: string;
  readonly docUid: string;
  readonly docVersion: number;
  readonly versionUid: string;
  readonly authorityUid: string;
  readonly decisionId: string | null;
  readonly approvalUid: string;
  readonly premisesSha256: string;
  readonly sourceSha256: string;
  readonly citation: string;
  readonly field: string;
  readonly occurrence: string;
}

/** Premises are taken from the approved source before filtering for a reader. */
export interface InclusionPremise {
  readonly field: string;
  readonly role: 'overrides' | 'depends_on' | 'pull-in' | 'evidence' | 'part_of';
  readonly target: InclusionPin | null;
}

/** Full canonical section at a specific document version. */
export interface ReviewedSection {
  readonly id: string;
  readonly text: string;
  readonly title?: string;
}

/** Exact, authorized version returned by the host under one snapshot. */
export interface ReviewedInclusion {
  readonly receipt: InclusionPin;
  readonly actor: string;
  readonly access: 'allow';
  readonly sourceSha256: string;
  readonly premises: readonly InclusionPremise[];
  readonly content: ReviewedDecision | ReviewedSections;
}

/** Ledger fields are read again independently of the reviewed copy. */
export interface ReviewedDecision {
  readonly kind: 'decision';
  readonly decisionId: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly ledgerDecision: string;
  readonly ledgerRationale?: string;
  readonly standing: 'current' | 'replaced' | 'pending' | 'withdrawn';
  readonly discloseStanding: boolean;
}

/** The section index and full artifact must both match, even on a cache hit. */
export interface ReviewedSections {
  readonly kind: 'sections';
  readonly sections: readonly ReviewedSection[];
  readonly artifactSha256: string;
  readonly sectionId: string;
}

/** One occurrence of an approved source in the selected field. */
export interface InclusionRequest {
  readonly actor: string;
  readonly project: string;
  readonly lineage: string;
  readonly purpose: 'current' | 'history' | 'follow-current';
  readonly pin: InclusionPin;
}

/**
 * Read only from a consistent host view. A missing approval, current grant,
 * field or history right, authority, link or version must yield null.
 * Successors are the complete set of effective targets certified by the ledger.
 */
export interface InclusionSnapshot {
  readonly read: (request: InclusionRequest) => ReviewedInclusion | null;
  readonly successors: (pin: InclusionPin) => readonly InclusionPin[] | null;
}

/** The only reader-facing fields. Internal grant, digest and refusal details stay private. */
export interface IncludedText {
  readonly docUid: string;
  readonly versionUid: string;
  readonly docVersion: number;
  readonly citation: string;
  readonly text: string;
  readonly decisionId?: string;
  readonly state?: 'current' | 'replaced';
  readonly newer?: boolean;
}
