-- Recorded from Codex 0.180.0: the tables CLEO reads of its two databases, and the
-- row of a trial goal set over its app server on 2026-12-29.
-- Only columns that must have a value are filled for the thread; paths are set by the test.

-- goals_1.sqlite
CREATE TABLE thread_goals (
    thread_id TEXT PRIMARY KEY NOT NULL,
    goal_id TEXT NOT NULL,
    objective TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN (
        'active',
        'paused',
        'blocked',
        'usage_limited',
        'budget_limited',
        'complete'
    )),
    token_budget INTEGER,
    tokens_used INTEGER NOT NULL DEFAULT 0,
    time_used_seconds INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);
INSERT INTO thread_goals VALUES ('01a2c39a-0155-7662-a9ab-be49b85bd6ac', '33bdc83c-9ee4-4237-ace3-d95fb9178e4b', 'Say the word blue once. Then the goal is complete.', 'complete', 90000, 22531, 7, 1798577980615, 1798577987998);

-- state_5.sqlite
CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    rollout_path TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    source TEXT NOT NULL,
    model_provider TEXT NOT NULL,
    cwd TEXT NOT NULL,
    title TEXT NOT NULL,
    sandbox_policy TEXT NOT NULL,
    approval_mode TEXT NOT NULL,
    tokens_used INTEGER NOT NULL DEFAULT 0,
    has_user_event INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    archived_at INTEGER,
    git_sha TEXT,
    git_branch TEXT,
    git_origin_url TEXT
);
INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode) VALUES ('01a2c39a-0155-7662-a9ab-be49b85bd6ac', '', 1798577980, 1798577987, 'vscode', 'openai', '', '', '', '');
