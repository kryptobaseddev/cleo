// SPDX-License-Identifier: MIT
// Copyright (c) 2026 kryptobaseddev
//
//! Read-only bound session resolution for `cleo-store`.
//!
//! Mirrors the read-only precedence of `packages/core/src/store/session-store.ts`
//! (`resolveBoundSessionId`) and `packages/cleo/src/dispatch/middleware/session-resolver.ts`
//! without writing any binding row, heartbeat, or audit record. Whenever a
//! session requires a write side effect (grade-mode query auditing, a half-elapsed
//! claim lease renewal, or an active process/harness terminal binding that needs
//! an ancestor-process walk), this module returns `Err(StoreError::Unsupported)`
//! so the front door falls back cleanly to Node.

use crate::{StoreError, utc_rfc3339_millis};
use rusqlite::{Connection, OptionalExtension};
use std::path::Path;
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

/// Read the first non-empty env var from `keys`.
fn first_env(keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| std::env::var(key).ok().filter(|v| !v.is_empty()))
}

/// Resolve the configured claim lease length in milliseconds.
fn claim_lease_ms() -> u64 {
    if let Ok(raw) = std::env::var("CLEO_CLAIM_LEASE_MINUTES")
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
fn half_lease_cutoff_iso(now: SystemTime) -> String {
    let half_ms = claim_lease_ms() / 2;
    let cutoff = now
        .checked_add(Duration::from_millis(half_ms))
        .unwrap_or(now);
    utc_rfc3339_millis(cutoff)
}

struct SessionMetaRow {
    grade_mode: bool,
    agent_handle: Option<String>,
    agent_identifier: Option<String>,
}

/// Look up a session row by id.
fn load_session_row(
    conn: &Connection,
    session_id: &str,
) -> Result<Option<SessionMetaRow>, StoreError> {
    let row = conn
        .query_row(
            "SELECT COALESCE(grade_mode, 0), agent_handle, agent_identifier
             FROM main.tasks_sessions
             WHERE id = ?1
             LIMIT 1",
            [session_id],
            |r| {
                let grade_mode: i64 = r.get(0)?;
                let agent_handle: Option<String> = r.get(1)?;
                let agent_identifier: Option<String> = r.get(2)?;
                Ok(SessionMetaRow {
                    grade_mode: grade_mode != 0,
                    agent_handle,
                    agent_identifier,
                })
            },
        )
        .optional()?;
    Ok(row)
}

/// Look up an active session bound to `binding_key` in `main.session_terminal_bindings`.
fn lookup_active_binding(
    conn: &Connection,
    binding_key: &str,
) -> Result<Option<(String, bool)>, StoreError> {
    let row = conn
        .query_row(
            "SELECT s.id, COALESCE(s.grade_mode, 0)
             FROM main.session_terminal_bindings b
             JOIN main.tasks_sessions s ON s.id = b.session_id
             WHERE b.binding_key = ?1 AND s.status = 'active'
             LIMIT 1",
            [binding_key],
            |r| {
                let id: String = r.get(0)?;
                let grade_mode: i64 = r.get(1)?;
                Ok((id, grade_mode != 0))
            },
        )
        .optional()?;
    Ok(row)
}

/// Check whether `main.session_terminal_bindings` has any active binding row at all.
fn has_any_active_terminal_binding(conn: &Connection) -> Result<bool, StoreError> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT 1
             FROM main.session_terminal_bindings b
             JOIN main.tasks_sessions s ON s.id = b.session_id
             WHERE s.status = 'active'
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

/// Resolve the caller's session strictly read-only, bailing out to Node
/// whenever a side effect or ancestor-process terminal walk is required.
///
/// # Errors
///
/// Returns `StoreError::Unsupported` when grade mode, an agent override, a
/// non-worktree active terminal binding, or a claim lease renewal requires the
/// Node pipeline; returns `StoreError::Sqlite` on `SQLite` query failure.
pub fn resolve_session_readonly(
    conn: &Connection,
    worktree_root: Option<&Path>,
    now: SystemTime,
    now_iso: &str,
) -> Result<ResolvedSession, StoreError> {
    if std::env::var("CLEO_SESSION_GRADE").as_deref() == Ok("true") {
        return Err(StoreError::Unsupported("grade-mode"));
    }

    let env_session_id = first_env(&SESSION_ENV_KEYS);
    let origin_override = first_env(&["CLEO_ORIGIN_SESSION_ID", "CLEO_SESSION_ORIGIN_ID"]);
    let execution_override = first_env(&["CLEO_EXECUTION_SESSION_ID", "CLEO_SESSION_EXECUTION_ID"]);
    let agent_id = std::env::var("CLEO_AGENT_ID")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    let mut bound_session_id: Option<String> = None;
    let mut grade_mode = false;

    // 1. Env-named session ID (validated against main.tasks_sessions).
    if let Some(ref env_id) = env_session_id
        && let Some(row) = load_session_row(conn, env_id)?
    {
        if let Some(ref aid) = agent_id {
            let stored = row
                .agent_handle
                .as_deref()
                .filter(|s| !s.is_empty())
                .or(row.agent_identifier.as_deref().filter(|s| !s.is_empty()));
            if stored != Some(aid.as_str()) {
                return Err(StoreError::Unsupported("agent-session-override"));
            }
        }
        bound_session_id = Some(env_id.clone());
        grade_mode = row.grade_mode;
    }

    // 2. Linked-worktree terminal binding (T14869).
    if bound_session_id.is_none()
        && let Some(wt_root) = worktree_root
    {
        let canonical = std::fs::canonicalize(wt_root).unwrap_or_else(|_| wt_root.to_path_buf());
        if let Some(wt_str) = canonical.to_str() {
            if let Some(ref aid) = agent_id {
                let agent_key = format!("worktree:{wt_str}|agent:{aid}");
                if let Some((sid, gm)) = lookup_active_binding(conn, &agent_key)? {
                    bound_session_id = Some(sid);
                    grade_mode = gm;
                }
            }
            if bound_session_id.is_none() {
                let wt_key = format!("worktree:{wt_str}");
                if let Some((sid, gm)) = lookup_active_binding(conn, &wt_key)? {
                    bound_session_id = Some(sid);
                    grade_mode = gm;
                }
            }
        }
    }

    // 3. If still unbound, bail to Node only when active terminal bindings
    // exist in the DB (provider/mux/tab/ancestor-process bindings).
    if bound_session_id.is_none() && has_any_active_terminal_binding(conn)? {
        return Err(StoreError::Unsupported("active-terminal-binding"));
    }

    if grade_mode {
        return Err(StoreError::Unsupported("grade-mode"));
    }

    // 4. Preserve read-side claim-lease heartbeat (T14546): if this session
    // holds a lease whose remaining lifetime is <= half the lease TTL, let Node
    // run one read to renew it so the claim does not lapse silently.
    if let Some(ref sid) = bound_session_id {
        let half_cutoff = half_lease_cutoff_iso(now);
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
