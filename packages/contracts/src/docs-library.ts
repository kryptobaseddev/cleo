/** A canonical, current text head. No stored body or absolute path. */
export interface CatalogDoc {
  readonly slug: string;
  readonly sha256: string;
  readonly summary: string | null;
  readonly kind: string | null;
  readonly page: boolean;
  readonly status: string | null;
}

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
  links: KnowledgeRef[];
  citations?: string[];
}

/** A bounded page of references with explicit coverage. */
export interface KnowledgeSearch {
  hits: KnowledgeRef[];
  issues: string[];
  unconfigured: string[];
  more: boolean;
}
