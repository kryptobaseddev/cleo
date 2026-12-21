// SPDX-License-Identifier: MIT
// Copyright (c) 2026 kryptobaseddev
//
//! Read-only bound session resolution for `cleo-store`.
//!
//! Mirrors the narrow, provable read-only paths of
//! `packages/core/src/store/session-store.ts` (`resolveBoundSessionId`) and
//! `packages/cleo/src/dispatch/middleware/session-resolver.ts` without writing
//! any binding row, heartbeat, or audit record:
//!
//! 1. An explicit env session ID (`CLEO_SESSION_ID` & co.) found in
//!    `main.tasks_sessions` with NO `CLEO_AGENT_ID`, NO grade mode, and NO
//!    half-elapsed claim lease due for renewal. (In `resolveBoundSession`,
//!    that returns `{ session: byEnv, via: 'env' }` immediately without
//!    consulting terminal bindings.)
//! 2. Completely unbound: NO env session ID, NO `CLEO_AGENT_ID`, NO
//!    `TERMINAL_KEY_SOURCES` env var set, AND `main.session_terminal_bindings`
//!    is empty.
//!
//! Every other session-binding input (agent override, provider/multiplexer/
//! terminal env vars without an env session ID, non-empty terminal bindings
//! table, unknown env session ID, grade mode, or due claim-lease heartbeat)
//! falls back to Node so native output never diverges from Node.

use crate::{StoreError, utc_rfc3339_millis};
use rusqlite::{Connection, OptionalExtension};
use std::time::{Duration, SystemTime};

/// Default task claim lease duration (30 minutes), matching
/// `DEFAULT_TASK_CLAIM_LEASE_MS` in `packages/core/src/store/task-claim.ts`.
const DEFAULT_CLAIM_LEASE_MS: u64 = 30 * 60 * 1000;

/// Environment keys consulted for an explicit CLEO session ID, in precedence
/// order (`SESSION_ENV_KEY_PRECEDENCE` in `packages/core/src/sessions/session-id.ts`).
const SESSION_ENV_KEYS: [&str; 4] = [
    "CLEO_SESSION_ID",
    "CLEO_SESSION",
    "CLAUDE_SESSION_ID",
    "AIDER_SESSION_ID",
];

/// Every provider / multiplexer / terminal environment variable in
/// `TERMINAL_KEY_SOURCES` (`packages/core/src/sessions/terminal-identity.ts`).
const TERMINAL_KEY_ENV_VARS: [&str; 16] = [
    "CLAUDE_CODE_SESSION_ID",
    "CODEX_THREAD_ID",
    "GEMINI_SESSION_ID",
    "CURSOR_CONVERSATION_ID",
    "TMUX_PANE",
    "ZELLIJ_PANE_ID",
    "WEZTERM_PANE",
    "WT_SESSION",
    "ITERM_SESSION_ID",
    "TERM_SESSION_ID",
    "KITTY_WINDOW_ID",
    "GNOME_TERMINAL_SCREEN",
    "KONSOLE_DBUS_SESSION",
    "GITHUB_RUN_ID",
    "CI_JOB_ID",
    "SSH_TTY",
];

/// Resolved session identity and lineage inputs for LAFS envelope `meta`.
#[derive(Debug, Clone)]
pub struct ResolvedSession {
    /// Bound session ID validated against `main.tasks_sessions` (if any).
    pub bound_session_id: Option<String>,
    /// Raw env session ID from `SESSION_ENV_KEYS` (used by `createCliMeta`).
    pub env_session_id: Option<String>,
    /// Explicit `CLEO_ORIGIN_SESSION_ID` / `CLEO_SESSION_ORIGIN_ID` override.
    pub origin_override: Option<String>,
    /// Explicit `CLEO_EXECUTION_SESSION_ID` / `CLEO_SESSION_EXECUTION_ID` override.
    pub execution_override: Option<String>,
}

/// Read the first non-empty env var from `keys` using `get_env`.
fn first_env<F>(keys: &[&str], get_env: &F) -> Option<String>
where
    F: Fn(&str) -> Option<String>,
{
    keys.iter()
        .find_map(|key| get_env(key).filter(|v| !v.is_empty()))
}

/// Whether any provider / multiplexer / terminal identity env var is set.
fn has_any_terminal_key_env<F>(get_env: &F) -> bool
where
    F: Fn(&str) -> Option<String>,
{
    TERMINAL_KEY_ENV_VARS
        .iter()
        .any(|key| get_env(key).is_some_and(|v| !v.trim().is_empty()))
}

/// Resolve the configured claim lease length in milliseconds.
fn claim_lease_ms<F>(get_env: &F) -> u64
where
    F: Fn(&str) -> Option<String>,
{
    if let Some(raw) = get_env("CLEO_CLAIM_LEASE_MINUTES")
        && !raw.is_empty()
        && raw.bytes().all(|b| b.is_ascii_digit())
        && let Ok(minutes) = raw.parse::<u64>()
        && minutes > 0
    {
        return minutes.saturating_mul(60_000);
    }
    DEFAULT_CLAIM_LEASE_MS
}

/// Compute `now + half_lease` as ISO-8601 UTC millisecond string.
fn half_lease_cutoff_iso<F>(now: SystemTime, get_env: &F) -> String
where
    F: Fn(&str) -> Option<String>,
{
    let half_ms = claim_lease_ms(get_env) / 2;
    let cutoff = now
        .checked_add(Duration::from_millis(half_ms))
        .unwrap_or(now);
    utc_rfc3339_millis(cutoff)
}

/// Look up a session's `grade_mode` flag by id.
fn load_session_grade_mode(
    conn: &Connection,
    session_id: &str,
) -> Result<Option<bool>, StoreError> {
    let row = conn
        .query_row(
            "SELECT COALESCE(grade_mode, 0)
             FROM main.tasks_sessions
             WHERE id = ?1
             LIMIT 1",
            [session_id],
            |r| {
                let grade_mode: i64 = r.get(0)?;
                Ok(grade_mode != 0)
            },
        )
        .optional()?;
    Ok(row)
}

/// Check whether `main.session_terminal_bindings` contains any row at all.
fn has_any_terminal_binding_row(conn: &Connection) -> Result<bool, StoreError> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT 1
             FROM main.session_terminal_bindings
             LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    Ok(exists.is_some())
}

/// Check whether `session_id` holds a live claim lease that is >50% elapsed
/// and therefore due for a read-side heartbeat renewal (T14546).
fn has_stale_claim_lease(
    conn: &Connection,
    session_id: &str,
    now_iso: &str,
    half_cutoff_iso: &str,
) -> Result<bool, StoreError> {
    let due: Option<i64> = conn
        .query_row(
            "SELECT 1
             FROM main.tasks_tasks
             WHERE claimed_by_session = ?1
               AND lease_expires_at IS NOT NULL
               AND lease_expires_at > ?2
               AND lease_expires_at <= ?3
             LIMIT 1",
            rusqlite::params![session_id, now_iso, half_cutoff_iso],
            |r| r.get(0),
        )
        .optional()?;
    Ok(due.is_some())
}

/// Resolve the caller's session strictly read-only, falling back to Node
/// whenever any session-binding input or side effect is present that cannot be
/// proven identical to Node.
///
/// # Errors
///
/// Returns `StoreError::Unsupported` when grade mode, `CLEO_AGENT_ID`, an
/// unknown env session ID, a terminal/provider key env var, a terminal binding
/// row, or a claim lease renewal requires the Node pipeline; returns
/// `StoreError::Sqlite` on `SQLite` query failure.
pub fn resolve_session_readonly(
    conn: &Connection,
    now: SystemTime,
    now_iso: &str,
) -> Result<ResolvedSession, StoreError> {
    resolve_session_readonly_with_env(conn, now, now_iso, &|k| std::env::var(k).ok())
}

/// Same as [`resolve_session_readonly`], reading environment variables through
/// `get_env` for deterministic, runner-independent unit tests.
///
/// # Errors
///
/// Returns `StoreError::Unsupported` when grade mode, `CLEO_AGENT_ID`, an
/// unknown env session ID, a terminal/provider key env var, a terminal binding
/// row, or a claim lease renewal requires the Node pipeline; returns
/// `StoreError::Sqlite` on `SQLite` query failure.
pub fn resolve_session_readonly_with_env<F>(
    conn: &Connection,
    now: SystemTime,
    now_iso: &str,
    get_env: &F,
) -> Result<ResolvedSession, StoreError>
where
    F: Fn(&str) -> Option<String>,
{
    if get_env("CLEO_SESSION_GRADE").as_deref() == Some("true") {
        return Err(StoreError::Unsupported("grade-mode"));
    }

    // Any CLEO_AGENT_ID can trigger provider/agent binding override in
    // terminal-identity.ts:984 and session-store.ts:2067 — always fall back.
    if get_env("CLEO_AGENT_ID").is_some_and(|s| !s.trim().is_empty()) {
        return Err(StoreError::Unsupported("agent-id-present"));
    }

    let env_session_id = first_env(&SESSION_ENV_KEYS, get_env);
    let origin_override = first_env(
        &["CLEO_ORIGIN_SESSION_ID", "CLEO_SESSION_ORIGIN_ID"],
        get_env,
    );
    let execution_override = first_env(
        &["CLEO_EXECUTION_SESSION_ID", "CLEO_SESSION_EXECUTION_ID"],
        get_env,
    );

    let (bound_session_id, grade_mode) = if let Some(ref env_id) = env_session_id {
        // Explicit env session ID: provably identical to Node when the row
        // exists and CLEO_AGENT_ID is unset (resolveBoundSession returns
        // `{ session: byEnv, via: 'env' }` without touching terminal bindings).
        // When the row is absent, Node falls through to terminal bindings, so
        // fall back.
        let Some(gm) = load_session_grade_mode(conn, env_id)? else {
            return Err(StoreError::Unsupported("env-session-not-found"));
        };
        (Some(env_id.clone()), gm)
    } else {
        // Unbound fast path: only provable when NO terminal/provider env var is
        // set AND session_terminal_bindings has zero rows.
        if has_any_terminal_key_env(get_env) {
            return Err(StoreError::Unsupported("terminal-key-env-present"));
        }
        if has_any_terminal_binding_row(conn)? {
            return Err(StoreError::Unsupported("terminal-bindings-present"));
        }
        (None, false)
    };

    if grade_mode {
        return Err(StoreError::Unsupported("grade-mode"));
    }

    // Preserve read-side claim-lease heartbeat (T14546): if this session holds
    // a lease whose remaining lifetime is <= half the lease TTL, let Node run
    // one read to renew it so the claim does not lapse silently.
    if let Some(ref sid) = bound_session_id {
        let half_cutoff = half_lease_cutoff_iso(now, get_env);
        if has_stale_claim_lease(conn, sid, now_iso, &half_cutoff)? {
            return Err(StoreError::Unsupported("claim-heartbeat-due"));
        }
    }

    Ok(ResolvedSession {
        bound_session_id,
        env_session_id,
        origin_override,
        execution_override,
    })
}
