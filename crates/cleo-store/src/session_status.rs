// SPDX-License-Identifier: MIT
// Copyright (c) 2026 kryptobaseddev
//
//! Native read-only implementation of `cleo session status` (T15801, ADR-101).
//!
//! Serves eligible, explicitly bound, provably read-only `cleo session status`
//! invocations (plus `--session <id>`, `--full`/`--verbose`, and `--field <ptr>`)
//! directly from `cleo.db` with zero Node boot, producing byte-identical LAFS
//! JSON envelopes and scalar pointer outputs to the TypeScript/Node CLI path.
//!
//! Every ambiguous, unbound, missing, oversized (`> ENVELOPE_DATA_BYTE_CAP`
//! without `--full`/`--field`), or write-requiring case (legacy focus adoption,
//! stale claim-lease heartbeat, provider adoption, crash-resume recovery, grade
//! mode) returns `Err(StoreError::Unsupported(_))` before emitting any stdout
//! bytes so `cleo-warm` falls back to `node bin/cleo.js` unchanged.

use crate::ordered_json::{
    OrderedJson, extract_by_json_pointer, is_json_pointer, serialize_pointer_value,
};
use crate::session::{
    AncestorKind, ResolvedSession, detect_live_ancestor_anchor, resolve_session_readonly_with_hooks,
};
use crate::{ProjectStore, StoreError, utc_rfc3339_millis};
use rusqlite::{Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fmt::Write as _;
use std::path::Path;
use std::time::SystemTime;

/// Default envelope byte cap (`ENVELOPE_DATA_BYTE_CAP` in
/// `packages/core/src/dispatch/mvi-projection.ts`).
const ENVELOPE_DATA_BYTE_CAP: usize = 8192;

/// Legacy global focus meta key (`LEGACY_FOCUS_STATE_KEY` in
/// `packages/core/src/sessions/focus-state-store.ts`).
const LEGACY_FOCUS_STATE_KEY: &str = "focus_state";

/// Terminal task statuses (`TERMINAL_TASK_STATUSES` in
/// `packages/contracts/src/status-registry.ts`).
const TERMINAL_TASK_STATUSES: [&str; 3] = ["done", "cancelled", "archived"];

/// Maximum safe JS integer (`Number.MAX_SAFE_INTEGER = 2^53 - 1`).
const JS_MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// Input parameters for a native `cleo session status` execution.
#[derive(Debug, Clone)]
pub struct SessionStatusRequest<'a> {
    /// Optional explicit `--session <id>` selector (inspects without rebinding).
    pub explicit_session_id: Option<&'a str>,
    /// Whether `--full` or `--verbose` was passed (skips the 8192-byte cap).
    pub full: bool,
    /// Optional RFC 6901 JSON Pointer supplied via `--field <ptr>`.
    pub field_pointer: Option<&'a str>,
    /// Display `meta.projectRoot` string (home-collapsed as `~/...`).
    pub project_root_display: Option<&'a str>,
    /// Absolute project root path (used for `<projectRoot>/.cleo/audit/session-override-count.*.json`).
    pub project_root: &'a Path,
    /// Canonical linked git worktree root containing the caller's `cwd`, if any.
    pub caller_worktree_root: Option<&'a Path>,
}

/// Output produced by a native `cleo session status` execution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionStatusResponse {
    /// Process exit code (`0` on success / resolved field).
    pub exit_code: u8,
    /// Complete UTF-8 stdout bytes including trailing newline.
    pub stdout: String,
}

/// Raw row loaded from `main.tasks_sessions`.
struct SessionRow {
    id: String,
    name: String,
    status: String,
    scope_json: String,
    current_task: Option<String>,
    task_started_at: Option<String>,
    agent: Option<String>,
    notes_json: Option<String>,
    tasks_completed_json: Option<String>,
    tasks_created_json: Option<String>,
    handoff_json: Option<String>,
    started_at: String,
    ended_at: Option<String>,
    previous_session_id: Option<String>,
    next_session_id: Option<String>,
    parent_session_id: Option<String>,
    spawned_by_session_id: Option<String>,
    agent_identifier: Option<String>,
    handoff_consumed_at: Option<String>,
    handoff_consumed_by: Option<String>,
    debrief_json: Option<String>,
    stats_json: Option<String>,
    resume_count: Option<i64>,
    grade_mode: Option<i64>,
    agent_handle: Option<String>,
    scope_kind: Option<String>,
    scope_id: Option<String>,
    last_activity: Option<String>,
    injection_version: Option<String>,
}

/// Validate a session ID identically to `isValidSessionId` in
/// `packages/core/src/sessions/session-id.ts`:
/// - Canonical: `^ses_\d{14}_[0-9a-f]{6}$`
/// - V2: `^session_\d{8}_\d{6}_[0-9a-f]{6}$`
/// - V1: `^session-\d+-[0-9a-f]{6}$`
#[must_use]
pub fn is_valid_session_id(id: &str) -> bool {
    // Guard every byte slice against multi-byte UTF-8 inputs (e.g. `é`).
    if !id.is_ascii() {
        return false;
    }
    let is_lower_hex = |s: &str, len: usize| {
        s.len() == len
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    };
    let is_digits = |s: &str, len: usize| s.len() == len && s.bytes().all(|b| b.is_ascii_digit());

    if let Some(rest) = id.strip_prefix("ses_") {
        return rest.len() == 21
            && is_digits(&rest[..14], 14)
            && rest.as_bytes()[14] == b'_'
            && is_lower_hex(&rest[15..], 6);
    }
    if let Some(rest) = id.strip_prefix("session_") {
        return rest.len() == 22
            && is_digits(&rest[..8], 8)
            && rest.as_bytes()[8] == b'_'
            && is_digits(&rest[9..15], 6)
            && rest.as_bytes()[15] == b'_'
            && is_lower_hex(&rest[16..], 6);
    }
    if let Some(rest) = id.strip_prefix("session-")
        && let Some((epoch, hex)) = rest.split_once('-')
    {
        return !epoch.is_empty()
            && epoch.bytes().all(|b| b.is_ascii_digit())
            && is_lower_hex(hex, 6);
    }
    false
}

/// Execute `cleo session status` against a strictly read-only [`ProjectStore`].
///
/// # Errors
///
/// Returns `StoreError::Unsupported` for any unbound, ambiguous, missing,
/// invalid, capped (`> 8192` bytes without `--full`/`--field`), pointer-miss,
/// or write-requiring case so the caller falls back to Node cleanly.
pub fn execute_session_status(
    store: &ProjectStore,
    req: &SessionStatusRequest<'_>,
) -> Result<SessionStatusResponse, StoreError> {
    execute_session_status_with_hooks(
        store,
        req,
        SystemTime::now(),
        &|k| std::env::var(k).ok(),
        &detect_live_ancestor_anchor,
    )
}

/// Execute `cleo session status` with injectable clock, environment, and
/// ancestor anchor hooks (for deterministic tests and zero-`ps` macOS callers).
///
/// # Errors
///
/// Same as [`execute_session_status`].
pub fn execute_session_status_with_hooks<FEnv, FAncestor>(
    store: &ProjectStore,
    req: &SessionStatusRequest<'_>,
    now: SystemTime,
    get_env: &FEnv,
    detect_ancestor: &FAncestor,
) -> Result<SessionStatusResponse, StoreError>
where
    FEnv: Fn(&str) -> Option<String>,
    FAncestor: Fn(bool) -> AncestorKind,
{
    if let Some(ptr) = req.field_pointer
        && (ptr.is_empty() || !is_json_pointer(ptr))
    {
        return Err(StoreError::Unsupported("non-pointer-field"));
    }

    if let Some(explicit_id) = req.explicit_session_id
        && !is_valid_session_id(explicit_id)
    {
        return Err(StoreError::Unsupported("invalid-session-id"));
    }

    let now_iso = utc_rfc3339_millis(now);
    let conn = store.connection();
    let tx = conn.unchecked_transaction()?;

    let resolved = resolve_session_readonly_with_hooks(
        conn,
        now,
        &now_iso,
        req.caller_worktree_root,
        get_env,
        detect_ancestor,
    )?;

    // Node handles terminal adoption and handover from an ended environment session.
    let Some(bound_id) = resolved.bound_session_id.as_deref() else {
        return Err(StoreError::Unsupported("unbound-session"));
    };
    if resolved.env_session_id.as_deref() != Some(bound_id) {
        return Err(StoreError::Unsupported("terminal-binding-check"));
    }
    let explicit = req.explicit_session_id.is_some();
    let target_id = req.explicit_session_id.unwrap_or(bound_id);
    let Some(row) = load_session_row(conn, target_id)? else {
        return Err(StoreError::Unsupported("session-not-found"));
    };
    let caller_active = if target_id == bound_id {
        row.status == "active"
    } else {
        conn.query_row(
            "SELECT status = 'active' FROM main.tasks_sessions WHERE id = ?1",
            [bound_id],
            |r| r.get::<_, bool>(0),
        )?
    };
    if !caller_active {
        return Err(StoreError::Unsupported("inactive-caller"));
    }
    if row.status == "ended"
        && row.ended_at.is_some()
        && req
            .project_root
            .join(".cleo/session-journals")
            .try_exists()
            .unwrap_or(true)
    {
        return Err(StoreError::Unsupported("session-end-memory"));
    }

    // Read per-session focus state and check whether legacy adoption or
    // bare `schema_meta` draining would write.
    let (focus_state, stale_focus) = read_live_focus_readonly(conn, target_id, !explicit)?;
    let session_obj = build_session_object(conn, &row)?;

    tx.rollback()?;

    let override_count = read_session_override_count(req.project_root, &row.id)?;

    let mut inner: Vec<(String, OrderedJson)> = Vec::with_capacity(7);
    inner.push((
        "hasActiveSession".to_owned(),
        OrderedJson::Bool(row.status == "active"),
    ));
    inner.push(("session".to_owned(), session_obj));
    if !explicit {
        inner.push(("bindingSource".to_owned(), OrderedJson::string("env")));
    }
    inner.push((
        "taskWork".to_owned(),
        focus_state.unwrap_or(OrderedJson::Null),
    ));
    if let Some((task_id, status)) = stale_focus {
        inner.push((
            "staleFocus".to_owned(),
            OrderedJson::object(vec![
                ("taskId".to_owned(), OrderedJson::string(task_id)),
                ("status".to_owned(), OrderedJson::string(status)),
            ]),
        ));
    }
    inner.push(("overrideCount".to_owned(), override_count));
    if explicit {
        inner.push(("callerSessionId".to_owned(), OrderedJson::string(bound_id)));
    }

    let inner_data = OrderedJson::Object(inner);

    // Match `applyByteCap` in `budget-enforcement.ts`: when default output would
    // exceed `ENVELOPE_DATA_BYTE_CAP`, fall back to Node so `_capped` / `_truncated`
    // matches byte-for-byte. `--full` and `--field` skip the byte cap.
    if !req.full && req.field_pointer.is_none() {
        let inner_json = inner_data
            .to_compact_string()
            .map_err(|e| StoreError::Json(e.to_string()))?;
        if inner_json.len() > ENVELOPE_DATA_BYTE_CAP {
            return Err(StoreError::Unsupported("envelope-byte-cap"));
        }
    }

    let outer_data = OrderedJson::object(vec![("session".to_owned(), inner_data)]);

    if let Some(ptr) = req.field_pointer {
        let pointer_env = build_pointer_envelope(&outer_data);
        let Some(extracted) = extract_by_json_pointer(&pointer_env, ptr) else {
            return Err(StoreError::Unsupported("field-pointer-miss"));
        };
        let mut out =
            serialize_pointer_value(extracted).map_err(|e| StoreError::Json(e.to_string()))?;
        out.push('\n');
        return Ok(SessionStatusResponse {
            exit_code: 0,
            stdout: out,
        });
    }

    let envelope =
        build_success_envelope(outer_data, &resolved, &now_iso, req.project_root_display);
    let mut json = envelope
        .to_compact_string()
        .map_err(|e| StoreError::Json(e.to_string()))?;
    json.push('\n');

    Ok(SessionStatusResponse {
        exit_code: 0,
        stdout: json,
    })
}

/// Load one full session row from `main.tasks_sessions`.
fn load_session_row(conn: &Connection, session_id: &str) -> Result<Option<SessionRow>, StoreError> {
    let row = conn
        .query_row(
            "SELECT
                id, name, status, scope_json, current_task, task_started_at,
                agent, notes_json, tasks_completed_json, tasks_created_json,
                handoff_json, started_at, ended_at, previous_session_id,
                next_session_id, parent_session_id, spawned_by_session_id,
                agent_identifier, handoff_consumed_at, handoff_consumed_by,
                debrief_json, stats_json, resume_count, grade_mode,
                agent_handle, scope_kind, scope_id, last_activity,
                injection_version
             FROM main.tasks_sessions
             WHERE id = ?1
             LIMIT 1",
            [session_id],
            |r| {
                Ok(SessionRow {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    status: r.get(2)?,
                    scope_json: r.get(3)?,
                    current_task: r.get(4)?,
                    task_started_at: r.get(5)?,
                    agent: r.get(6)?,
                    notes_json: r.get(7)?,
                    tasks_completed_json: r.get(8)?,
                    tasks_created_json: r.get(9)?,
                    handoff_json: r.get(10)?,
                    started_at: r.get(11)?,
                    ended_at: r.get(12)?,
                    previous_session_id: r.get(13)?,
                    next_session_id: r.get(14)?,
                    parent_session_id: r.get(15)?,
                    spawned_by_session_id: r.get(16)?,
                    agent_identifier: r.get(17)?,
                    handoff_consumed_at: r.get(18)?,
                    handoff_consumed_by: r.get(19)?,
                    debrief_json: r.get(20)?,
                    stats_json: r.get(21)?,
                    resume_count: r.get(22)?,
                    grade_mode: r.get(23)?,
                    agent_handle: r.get(24)?,
                    scope_kind: r.get(25)?,
                    scope_id: r.get(26)?,
                    last_activity: r.get(27)?,
                    injection_version: r.get(28)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

/// Convert a [`SessionRow`] into an [`OrderedJson`] matching `rowToSession` in
/// `packages/core/src/store/converters.ts` key-for-key.
///
/// Any JSON parse failure (e.g. unpaired UTF-16 surrogates accepted by Node's
/// `JSON.parse`), non-safe JS number (`0.000001`, `1.0`, `-0`, `|n| > 2^53-1`),
/// or `scope_json = 'null'` returns `Err(StoreError::Unsupported(_))` so Node
/// answers identically without dropping data.
fn build_session_object(conn: &Connection, row: &SessionRow) -> Result<OrderedJson, StoreError> {
    if row.scope_json.is_empty() {
        return Err(StoreError::Unsupported("empty-scope-json"));
    }
    let scope = parse_strict_js_safe_json(&row.scope_json)?;
    if matches!(scope, OrderedJson::Null) {
        return Err(StoreError::Unsupported("null-scope-json"));
    }
    let task_work = OrderedJson::object(vec![
        (
            "taskId".to_owned(),
            opt_str_or_null(row.current_task.as_deref()),
        ),
        (
            "setAt".to_owned(),
            opt_str_or_null(row.task_started_at.as_deref()),
        ),
    ]);

    let mut fields: Vec<(String, OrderedJson)> = Vec::with_capacity(28);
    fields.push(("id".to_owned(), OrderedJson::string(&row.id)));
    fields.push(("name".to_owned(), OrderedJson::string(&row.name)));
    fields.push(("status".to_owned(), OrderedJson::string(&row.status)));
    fields.push(("scope".to_owned(), scope));
    fields.push(("taskWork".to_owned(), task_work));
    fields.push(("startedAt".to_owned(), OrderedJson::string(&row.started_at)));
    if let Some(ref ended) = row.ended_at {
        fields.push(("endedAt".to_owned(), OrderedJson::string(ended)));
    }
    if let Some(ref agent) = row.agent {
        fields.push(("agent".to_owned(), OrderedJson::string(agent)));
    }
    if let Some(notes) = parse_non_empty_json_array(row.notes_json.as_deref())? {
        fields.push(("notes".to_owned(), notes));
    }
    let completed = parse_non_empty_json_array(row.tasks_completed_json.as_deref())?;
    let created = parse_non_empty_json_array(row.tasks_created_json.as_deref())?;
    let array_len = |value: &Option<OrderedJson>| {
        value
            .as_ref()
            .and_then(OrderedJson::as_array)
            .map_or(0, |items| items.len() as u64)
    };
    let completed_len = array_len(&completed);
    let created_len = array_len(&created);
    if let Some(completed) = completed {
        fields.push(("tasksCompleted".to_owned(), completed));
    }
    if let Some(created) = created {
        fields.push(("tasksCreated".to_owned(), created));
    }
    fields.push((
        "handoffJson".to_owned(),
        opt_str_or_null(row.handoff_json.as_deref()),
    ));
    fields.push((
        "previousSessionId".to_owned(),
        opt_str_or_null(row.previous_session_id.as_deref()),
    ));
    fields.push((
        "nextSessionId".to_owned(),
        opt_str_or_null(row.next_session_id.as_deref()),
    ));
    fields.push((
        "parentSessionId".to_owned(),
        opt_str_or_null(row.parent_session_id.as_deref()),
    ));
    fields.push((
        "spawnedBySessionId".to_owned(),
        opt_str_or_null(row.spawned_by_session_id.as_deref()),
    ));
    fields.push((
        "agentIdentifier".to_owned(),
        opt_str_or_null(row.agent_identifier.as_deref()),
    ));
    fields.push((
        "handoffConsumedAt".to_owned(),
        opt_str_or_null(row.handoff_consumed_at.as_deref()),
    ));
    fields.push((
        "handoffConsumedBy".to_owned(),
        opt_str_or_null(row.handoff_consumed_by.as_deref()),
    ));
    fields.push((
        "debriefJson".to_owned(),
        opt_str_or_null(row.debrief_json.as_deref()),
    ));
    // Match withSessionTaskCounts in session-store.ts inside the same read snapshot.
    let (created, completed, updated): (u64, u64, u64) = conn.query_row(
        "SELECT count(DISTINCT CASE WHEN action = 'task_created' THEN task_id END),
                count(DISTINCT CASE WHEN action = 'task_completed' THEN task_id END),
                count(CASE WHEN action = 'task_updated' THEN 1 END)
         FROM main.tasks_audit_log
         WHERE session_id = ?1 AND operation IS NULL AND success IS NULL",
        [&row.id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    fields.push((
        "stats".to_owned(),
        session_stats(
            row.stats_json.as_deref(),
            created.max(created_len),
            completed.max(completed_len),
            updated,
        )?,
    ));
    if let Some(rc) = row.resume_count {
        if !(-JS_MAX_SAFE_INTEGER..=JS_MAX_SAFE_INTEGER).contains(&rc) {
            return Err(StoreError::Unsupported("non-safe-js-number"));
        }
        fields.push(("resumeCount".to_owned(), OrderedJson::int(rc)));
    }
    if row.grade_mode.is_some_and(|v| v != 0) {
        fields.push(("gradeMode".to_owned(), OrderedJson::Bool(true)));
    }
    fields.push((
        "agentHandle".to_owned(),
        opt_str_or_null(row.agent_handle.as_deref()),
    ));
    fields.push((
        "scopeKind".to_owned(),
        opt_str_or_null(row.scope_kind.as_deref()),
    ));
    fields.push((
        "scopeId".to_owned(),
        opt_str_or_null(row.scope_id.as_deref()),
    ));
    fields.push((
        "lastActivity".to_owned(),
        opt_str_or_null(row.last_activity.as_deref()),
    ));
    fields.push((
        "injectionVersion".to_owned(),
        opt_str_or_null(row.injection_version.as_deref()),
    ));

    Ok(OrderedJson::Object(fields))
}

/// Match withSessionTaskCounts: object spread preserves the first insertion of each key.
fn session_stats(
    raw: Option<&str>,
    created: u64,
    completed: u64,
    updated: u64,
) -> Result<OrderedJson, StoreError> {
    let counts = [
        ("tasksCreated", created),
        ("tasksCompleted", completed),
        ("tasksUpdated", updated),
    ];
    let mut fields = vec![
        ("focusChanges".to_owned(), OrderedJson::uint(0)),
        ("totalActiveMinutes".to_owned(), OrderedJson::uint(0)),
        ("suspendCount".to_owned(), OrderedJson::uint(0)),
    ];
    let unsupported = || StoreError::Unsupported("saved-session-stats");
    if let Some(snapshot) = parse_optional_json(raw)? {
        let OrderedJson::Object(entries) = snapshot else {
            return Err(unsupported());
        };
        for (key, value) in entries {
            let OrderedJson::Number(number) = value else {
                return Err(unsupported());
            };
            let n = number.as_u64().ok_or_else(unsupported)?;
            if let Some((_, slot)) = fields.iter_mut().find(|(k, _)| k == &key) {
                *slot = OrderedJson::uint(n);
            } else {
                // Leave extended snapshots (e.g. claimsAtEnd) and coercions to Node.
                let (_, floor) = counts
                    .iter()
                    .find(|(k, _)| *k == key)
                    .ok_or_else(unsupported)?;
                fields.push((key, OrderedJson::uint(n.max(*floor))));
            }
        }
    }
    for (key, count) in counts {
        if !fields.iter().any(|(k, _)| k == key) {
            fields.push((key.to_owned(), OrderedJson::uint(count)));
        }
    }
    fields.push((
        "taskCountCoverage".to_owned(),
        OrderedJson::string("lower-bound"),
    ));
    Ok(OrderedJson::object(fields))
}

fn opt_str_or_null(value: Option<&str>) -> OrderedJson {
    match value {
        Some(s) => OrderedJson::string(s),
        None => OrderedJson::Null,
    }
}

/// Whether `key` is a canonical ECMAScript array-index property name (`"0"` ..
/// `"4294967294"`). JavaScript's `OrdinaryOwnPropertyKeys` emits array-index
/// keys in ascending numeric order before insertion-ordered string keys, so any
/// DB JSON object carrying one must fall back to Node for byte-identical output.
fn is_js_array_index_key(key: &str) -> bool {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) {
        return false;
    }
    key.parse::<u32>().is_ok_and(|n| n < u32::MAX)
}

/// Reject any JSON value whose `serde_json` stringification can diverge from
/// JavaScript `JSON.stringify`:
/// - floats (`0.000001`, `1.0`), exponents, `-0`, or integers outside `±Number.MAX_SAFE_INTEGER`
/// - objects with canonical array-index keys (`"0"`, `"2"`, `"10"`, …) that JS reorders numerically
fn ensure_js_safe_json(val: &OrderedJson) -> Result<(), StoreError> {
    match val {
        OrderedJson::Null | OrderedJson::Bool(_) | OrderedJson::String(_) => Ok(()),
        OrderedJson::Number(num) => {
            let repr = num.to_string();
            if repr.contains('.') || repr.contains('e') || repr.contains('E') || repr == "-0" {
                return Err(StoreError::Unsupported("non-safe-js-number"));
            }
            let Some(i) = num.as_i64() else {
                return Err(StoreError::Unsupported("non-safe-js-number"));
            };
            if !(-JS_MAX_SAFE_INTEGER..=JS_MAX_SAFE_INTEGER).contains(&i) {
                return Err(StoreError::Unsupported("non-safe-js-number"));
            }
            Ok(())
        }
        OrderedJson::Array(items) => {
            for item in items {
                ensure_js_safe_json(item)?;
            }
            Ok(())
        }
        OrderedJson::Object(entries) => {
            for (k, v) in entries {
                if is_js_array_index_key(k) {
                    return Err(StoreError::Unsupported("js-array-index-object-key"));
                }
                ensure_js_safe_json(v)?;
            }
            Ok(())
        }
    }
}

/// Strictly parse non-empty JSON and verify every number and object key formats
/// identically to JS. Any parse failure (e.g. unpaired UTF-16 surrogates)
/// returns `Unsupported`.
fn parse_strict_js_safe_json(raw: &str) -> Result<OrderedJson, StoreError> {
    let parsed =
        OrderedJson::parse(raw).map_err(|_| StoreError::Unsupported("json-parse-fallback"))?;
    ensure_js_safe_json(&parsed)?;
    Ok(parsed)
}

fn parse_optional_json(raw: Option<&str>) -> Result<Option<OrderedJson>, StoreError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.is_empty() {
        return Ok(None);
    }
    let parsed = parse_strict_js_safe_json(raw)?;
    if matches!(parsed, OrderedJson::Null) {
        return Err(StoreError::Unsupported("null-optional-json"));
    }
    Ok(Some(parsed))
}

/// Mirror `safeParseJsonArray` in `packages/core/src/store/parsers.ts`, falling
/// back to Node on any parse failure or non-array value rather than dropping data.
fn parse_non_empty_json_array(raw: Option<&str>) -> Result<Option<OrderedJson>, StoreError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.is_empty() {
        return Ok(None);
    }
    let parsed = parse_strict_js_safe_json(raw)?;
    match &parsed {
        OrderedJson::Array(items) if items.is_empty() => Ok(None),
        OrderedJson::Array(_) => Ok(Some(parsed)),
        _ => Err(StoreError::Unsupported("non-array-json")),
    }
}

/// Compute lowercase SHA-256 hex matching `sha()` in `twin-collapse.ts`.
fn sha256_hex(value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    let mut out = String::with_capacity(64);
    for b in digest {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Keys in bare `main.schema_meta` that never carry uncollapsed focus/session
/// state: non-carried `backfill:*` / `twin_collapse*` keys, plus the three
/// monotonic counter keys (`SCHEMA_META_COUNTER_FIELDS` in `twin-collapse.ts`)
/// that this build itself mirrors into bare `schema_meta` on writes
/// (`mirrorCounterToBare`).
fn is_ignored_bare_schema_meta_key(k: &str) -> bool {
    k.starts_with("backfill:")
        || k.starts_with("twin_collapse")
        || matches!(k, "task_id_sequence" | "sqlite_snapshot_gate" | "file_meta")
}

/// Detect whether the legacy bare `main.schema_meta` table needs a T12535
/// twin-collapse merge into `main.tasks_schema_meta` (`twinTablesCurrent` /
/// `bareChanged` in `packages/core/src/store/twin-collapse.ts`).
///
/// Legacy migrations always seed non-carried `backfill:*` rows into bare
/// `main.schema_meta`, writes mirror monotonic counter keys there via
/// `mirrorCounterToBare`, and upgraded stores keep already-collapsed bare rows
/// whose hashes match `twin_collapse:schema_meta.hashes.bare`. Only fall back
/// when a failure marker exists, a non-counter carried bare row has not been
/// collapsed, or its hash differs from the recorded collapse marker.
fn needs_bare_schema_meta_collapse(conn: &Connection) -> Result<bool, StoreError> {
    let table_exists: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'schema_meta' LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if table_exists.is_none() {
        return Ok(false);
    }

    // Degraded twin-collapse state forces fallback so Node serves merged TEMP shadows.
    let failed: Option<String> = conn
        .query_row(
            "SELECT value FROM main.tasks_schema_meta WHERE key = 'twin_collapse_failed:schema_meta' LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if failed.is_some() {
        return Ok(true);
    }

    // Load non-counter carried bare rows.
    let mut stmt = conn.prepare("SELECT key, value FROM main.schema_meta")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let mut bare_hashes: HashMap<String, String> = HashMap::new();
    for row in rows {
        let (k, v) = row?;
        if is_ignored_bare_schema_meta_key(&k) {
            continue;
        }
        bare_hashes.insert(k, sha256_hex(&v));
    }

    let marker_raw: Option<String> = conn
        .query_row(
            "SELECT value FROM main.tasks_schema_meta WHERE key = 'twin_collapse:schema_meta' LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let Some(marker_raw) = marker_raw else {
        // No collapse marker yet: current iff no non-counter carried bare rows exist.
        return Ok(!bare_hashes.is_empty());
    };

    let Ok(marker) = serde_json::from_str::<serde_json::Value>(&marker_raw) else {
        return Ok(true);
    };
    if marker.get("version").and_then(serde_json::Value::as_i64) != Some(3) {
        return Ok(true);
    }
    let Some(recorded) = marker
        .get("hashes")
        .and_then(|h| h.get("bare"))
        .and_then(serde_json::Value::as_object)
    else {
        return Ok(true);
    };
    let recorded_filtered: HashMap<&str, &str> = recorded
        .iter()
        .filter(|(k, _)| !is_ignored_bare_schema_meta_key(k))
        .filter_map(|(k, v)| Some((k.as_str(), v.as_str()?)))
        .collect();
    if recorded_filtered.len() != bare_hashes.len() {
        return Ok(true);
    }
    for (k, actual_hash) in &bare_hashes {
        if recorded_filtered.get(k.as_str()) != Some(&actual_hash.as_str()) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Read one JSON value from `main.tasks_schema_meta` (T12535 twin table),
/// falling back on any JSON parse failure or unsafe JS number.
fn read_meta_json(conn: &Connection, key: &str) -> Result<Option<OrderedJson>, StoreError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM main.tasks_schema_meta WHERE key = ?1 LIMIT 1",
            [key],
            |r| r.get(0),
        )
        .optional()?;
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.is_empty() {
        return Err(StoreError::Unsupported("meta-json-parse-fallback"));
    }
    Ok(Some(parse_strict_js_safe_json(&raw)?))
}

/// Look up one task's stored status from `main.tasks_tasks`.
fn load_task_status(conn: &Connection, task_id: &str) -> Result<Option<String>, StoreError> {
    let status: Option<String> = conn
        .query_row(
            "SELECT status FROM main.tasks_tasks WHERE id = ?1 LIMIT 1",
            [task_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(status)
}

/// Mirror `staleFocusPointer` in `packages/core/src/sessions/focus-state-store.ts`.
fn stale_focus_pointer(task_id: &str, live_status: Option<&str>) -> Option<(String, String)> {
    match live_status {
        None => Some((task_id.to_owned(), "missing".to_owned())),
        Some(status) if TERMINAL_TASK_STATUSES.contains(&status) => {
            Some((task_id.to_owned(), status.to_owned()))
        }
        Some(_) => None,
    }
}

/// Pair of `(focus_state_object, stale_focus_pointer)` returned by
/// [`read_live_focus_readonly`].
type LiveFocusRead = (Option<OrderedJson>, Option<(String, String)>);

/// Extract `currentTask` from a `focus_state` object, falling back to Node
/// whenever `currentTask` is a non-null, non-string value (e.g. `5`, `true`,
/// `{}`), since Node checks JS truthiness and emits `staleFocus` with the raw value.
fn extract_focus_pointer(entries: &[(String, OrderedJson)]) -> Result<Option<String>, StoreError> {
    match entries
        .iter()
        .find(|(k, _)| k == "currentTask")
        .map(|(_, v)| v)
    {
        None | Some(OrderedJson::Null) => Ok(None),
        Some(OrderedJson::String(s)) if s.is_empty() => Ok(None),
        Some(OrderedJson::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(StoreError::Unsupported("non-string-focus-current-task")),
    }
}

/// Mirror `readLiveFocus` strictly read-only against `main.tasks_schema_meta`.
///
/// Falls back to Node whenever bare `main.schema_meta` has undrained rows
/// (T12535) or when `adopt_legacy` is true, `focus_state:<id>` is absent, and
/// legacy `focus_state` holds a live `currentTask` pointer so Node executes
/// the one-time adoption write cleanly (T15801 AC3).
fn read_live_focus_readonly(
    conn: &Connection,
    session_id: &str,
    adopt_legacy: bool,
) -> Result<LiveFocusRead, StoreError> {
    if needs_bare_schema_meta_collapse(conn)? {
        return Err(StoreError::Unsupported("legacy-schema-meta-drain"));
    }
    let key = format!("{LEGACY_FOCUS_STATE_KEY}:{session_id}");
    let own = read_meta_json(conn, &key)?;
    let Some(state) = own else {
        if adopt_legacy && let Some(legacy) = read_meta_json(conn, LEGACY_FOCUS_STATE_KEY)? {
            let OrderedJson::Object(legacy_entries) = legacy else {
                return Err(StoreError::Unsupported("non-object-focus-state"));
            };
            if let Some(pointer) = extract_focus_pointer(&legacy_entries)? {
                let status = load_task_status(conn, &pointer)?;
                if stale_focus_pointer(&pointer, status.as_deref()).is_none() {
                    return Err(StoreError::Unsupported("legacy-focus-adopt-write"));
                }
            }
        }
        return Ok((None, None));
    };

    let OrderedJson::Object(mut entries) = state else {
        return Err(StoreError::Unsupported("non-object-focus-state"));
    };

    let pointer = extract_focus_pointer(&entries)?;

    let (current_task_val, stale_focus) = match pointer {
        None => (OrderedJson::Null, None),
        Some(ptr) => {
            let live_status = load_task_status(conn, &ptr)?;
            match stale_focus_pointer(&ptr, live_status.as_deref()) {
                Some(stale) => (OrderedJson::Null, Some(stale)),
                None => (OrderedJson::string(ptr), None),
            }
        }
    };

    // Match `{ ...liveFocus.state, currentTask: liveFocus.currentTask }`.
    if let Some((_, existing)) = entries.iter_mut().find(|(k, _)| k == "currentTask") {
        *existing = current_task_val;
    } else {
        entries.push(("currentTask".to_owned(), current_task_val));
    }

    Ok((Some(OrderedJson::Object(entries)), stale_focus))
}

/// Mirror `readSessionOverrideCount` in `packages/core/src/security/override-cap.ts`
/// reading `<projectRoot>/.cleo/audit/session-override-count.<safeId>.json`,
/// falling back on any parse failure or unsafe JS number.
fn read_session_override_count(
    project_root: &Path,
    session_id: &str,
) -> Result<OrderedJson, StoreError> {
    let safe_id: String = session_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let path = project_root
        .join(".cleo")
        .join("audit")
        .join(format!("session-override-count.{safe_id}.json"));
    let raw = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(OrderedJson::int(0));
        }
        Err(_) => return Err(StoreError::Unsupported("override-count-read-error")),
    };
    let parsed = parse_strict_js_safe_json(&raw)?;
    let OrderedJson::Object(entries) = parsed else {
        return Ok(OrderedJson::int(0));
    };
    if let Some((_, OrderedJson::Number(num))) = entries.into_iter().find(|(k, _)| k == "count") {
        return Ok(OrderedJson::Number(num));
    }
    Ok(OrderedJson::int(0))
}

/// Build the in-memory envelope used for `--field <ptr>` resolution
/// (`buildEnvelopeForPointer` in `packages/cleo/src/cli/renderers/index.ts`,
/// where `session.ts` passes no `responseMeta`).
fn build_pointer_envelope(data: &OrderedJson) -> OrderedJson {
    OrderedJson::object(vec![
        ("success".to_owned(), OrderedJson::Bool(true)),
        ("data".to_owned(), data.clone()),
        (
            "meta".to_owned(),
            OrderedJson::object(vec![(
                "operation".to_owned(),
                OrderedJson::string("session.status"),
            )]),
        ),
    ])
}

/// Build the canonical LAFS success envelope matching `formatSuccess` +
/// `createCliMeta` in `packages/core/src/output.ts` byte-for-byte.
fn build_success_envelope(
    data: OrderedJson,
    session: &ResolvedSession,
    now_iso: &str,
    project_root_display: Option<&str>,
) -> OrderedJson {
    let exec_id = session
        .execution_override
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let origin_id = session
        .origin_override
        .clone()
        .or_else(|| session.env_session_id.clone())
        .unwrap_or_else(|| exec_id.clone());

    let mut meta: Vec<(String, OrderedJson)> = Vec::with_capacity(8);
    meta.push((
        "operation".to_owned(),
        OrderedJson::string("session.status"),
    ));
    meta.push((
        "requestId".to_owned(),
        OrderedJson::string(uuid::Uuid::new_v4().to_string()),
    ));
    meta.push(("duration_ms".to_owned(), OrderedJson::int(0)));
    meta.push(("timestamp".to_owned(), OrderedJson::string(now_iso)));
    if let Some(ref sid) = session.env_session_id {
        meta.push(("sessionId".to_owned(), OrderedJson::string(sid)));
    }
    meta.push(("originSessionId".to_owned(), OrderedJson::string(origin_id)));
    meta.push((
        "executionSessionId".to_owned(),
        OrderedJson::string(exec_id),
    ));
    if let Some(root) = project_root_display {
        meta.push(("projectRoot".to_owned(), OrderedJson::string(root)));
    }

    OrderedJson::object(vec![
        ("success".to_owned(), OrderedJson::Bool(true)),
        ("data".to_owned(), data),
        ("meta".to_owned(), OrderedJson::Object(meta)),
    ])
}

#[cfg(test)]
mod tests {
    use super::{StoreError, is_valid_session_id, session_stats};

    #[test]
    fn session_stats_preserve_saved_order_and_the_largest_committed_counts()
    -> Result<(), Box<dyn std::error::Error>> {
        let saved = r#"{"tasksCompleted":9,"tasksCreated":1,"tasksUpdated":4,"focusChanges":2,"totalActiveMinutes":5,"suspendCount":1}"#;
        let stats = session_stats(Some(saved), 3, 2, 1)?;
        assert_eq!(
            stats.to_compact_string()?,
            r#"{"focusChanges":2,"totalActiveMinutes":5,"suspendCount":1,"tasksCompleted":9,"tasksCreated":3,"tasksUpdated":4,"taskCountCoverage":"lower-bound"}"#
        );
        for raw in [
            r#"{"claimsAtEnd":{}}"#,
            r#"{"tasksCreated":"2"}"#,
            r#"{"tasksUpdated":-1}"#,
            r#"{"other":3}"#,
            "[]",
        ] {
            assert!(matches!(
                session_stats(Some(raw), 0, 0, 0),
                Err(StoreError::Unsupported("saved-session-stats"))
            ));
        }
        Ok(())
    }

    #[test]
    fn validates_canonical_v2_and_v1_session_ids() {
        assert!(is_valid_session_id("ses_20261225060017_19ab4e"));
        assert!(is_valid_session_id("session_20261225_060017_19ab4e"));
        assert!(is_valid_session_id("session-1766642417000-19ab4e"));
        assert!(!is_valid_session_id(""));
        assert!(!is_valid_session_id("bad"));
        assert!(!is_valid_session_id("ses_20261225060017_19AB4E"));
        assert!(!is_valid_session_id("ses_2026122506001_19ab4e"));
        assert!(!is_valid_session_id("session--19ab4e"));
        // Multi-byte UTF-8 inputs must return false without slicing panics.
        assert!(!is_valid_session_id("ses_1234567890123é_abcde"));
        assert!(!is_valid_session_id("session_2026122é_060017_19ab4e"));
    }
}
