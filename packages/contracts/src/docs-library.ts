/** A canonical, current text head. No stored body or absolute path. */
export interface CatalogDoc {
  readonly docUid: string | null;
  readonly versionUid: string | null;
  readonly slug: string;
  readonly sha256: string;
  readonly summary: string | null;
  readonly kind: string | null;
  readonly page: boolean;
  readonly status: string | null;
}

/** A text-head change since an authorized project reader's cursor. */
export type DocChange =
  | {
      kind: 'added' | 'updated' | 'renamed';
      slug: string;
      previousSlug?: string;
      docUid: string | null;
      versionUid: string | null;
      sha256: string;
    }
  | { kind: 'removed'; slug: string; docUid: string | null };

/** Resume outcome. A baseline contains no bodies. Reset requires a fresh authorized read. */
export type DocChanges =
  | { state: 'baseline' | 'delta'; cursor: string; changes: DocChange[] }
  | { state: 'reset' }
  | { state: 'busy' };

/** Project-local filters applied before pagination. */
export interface CatalogFilter {
  limit?: number;
  offset?: number;
  page?: boolean;
  sha256?: string;
}

/** Project-qualified pointer in a federated search or connection matrix. */
export interface KnowledgeRef {
  project: string;
  source: 'doc' | 'page' | 'memory' | 'akb';
  id: string;
  title: string;
  detail?: string;
  sha256?: string;
  citation?: string;
  /** Identifies the reviewed AKB projection used by this search hit. */
  artifactDigest?: string;
  marks?: string[];
  stale?: boolean;
  trust?: string;
}

/** A single read from a source, including the original change token for edits. */
export interface KnowledgeRecord extends KnowledgeRef {
  content: string;
  fields?: Record<string, string>;
  html?: boolean;
  version?: string | null;
  /** Only exposed for a note with one removable local task reference. */
  taskOwner?: string;
  links: KnowledgeRef[];
  citations?: string[];
  requestedCitation?: string;
  citationStatus?: 'current' | 'changed';
  provenance?: {
    documentId: string;
    path: string;
    commit: string;
    digest: string;
    algorithm: 'sha256';
  };
}

/** A bounded page of references with explicit coverage. */
export interface KnowledgeSearch {
  hits: KnowledgeRef[];
  issues: string[];
  unconfigured: string[];
  more: boolean;
}
