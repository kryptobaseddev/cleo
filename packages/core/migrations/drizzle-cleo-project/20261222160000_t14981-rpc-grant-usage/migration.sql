CREATE TABLE tasks_rpc_grant_usage (
  jti TEXT PRIMARY KEY,
  operation_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  response_json TEXT,
  expires_at TEXT NOT NULL CHECK ("expires_at" IS NULL OR "expires_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
  created_at TEXT NOT NULL CHECK ("created_at" IS NULL OR "created_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
  updated_at TEXT NOT NULL CHECK ("updated_at" IS NULL OR "updated_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
  delegation_rule_id TEXT,
  delegator_owner_id TEXT,
  uid TEXT
);
--> statement-breakpoint
CREATE INDEX idx_tasks_rpc_grant_usage_operation_key ON tasks_rpc_grant_usage(operation_key);
--> statement-breakpoint
CREATE INDEX idx_tasks_rpc_grant_usage_expires_at ON tasks_rpc_grant_usage(expires_at);
--> statement-breakpoint
CREATE UNIQUE INDEX uq_tasks_rpc_grant_usage_uid ON tasks_rpc_grant_usage(uid);
