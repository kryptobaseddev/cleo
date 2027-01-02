/** The two tables of a promotion, with the columns of the joint store (T16912). */
export const PROMOTION_TABLES = `
  CREATE TABLE brain_observations (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, title TEXT, narrative TEXT, content_hash TEXT,
    created_at TEXT, invalid_at TEXT, superseded_by TEXT, citation_count INTEGER DEFAULT 0,
    quality_score REAL, stability_score REAL, verified INTEGER DEFAULT 0, memory_tier TEXT
  );
  CREATE TABLE brain_promotion_log (
    id TEXT PRIMARY KEY, observation_id TEXT, from_tier TEXT, to_tier TEXT, score REAL,
    decided_at TEXT, decided_by TEXT, rationale_json TEXT
  );`;
