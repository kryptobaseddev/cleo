/** Mutation history relative to the project store. The local checkpoint key is separate. */
export const DOCS_MUTATION_LOG = 'audit/docs-audit.jsonl';

/** Older revisions may exist only in this log, relative to the project store. */
export const DOCS_REVISION_LOG = 'audit/docs-versioning.jsonl';

/** Evidence of a retired publication. */
export const DOCS_PRUNE_LOG = 'audit/docs-publications-prune.jsonl';

/** Repairs to the documentation registry. */
export const DOCS_REPAIR_LOG = 'audit/docs-doctor-repairs.jsonl';

/** Reasons for creating similar records. */
export const DOCS_DUPLICATE_LOG = 'audit/docs-new-because.jsonl';
