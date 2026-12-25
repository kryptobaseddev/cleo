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
    /// Absolute `.cleo` directory path (used for `audit/session-override-count.*.json`).
    pub cleo_dir: &'a Path,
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

/// RAII guard for a single read-only `SQLite` transaction (`BEGIN DEFERRED`).
struct ReadTxGuard<'a> {
    conn: &'a Connection,
    active: bool,
}

impl<'a> ReadTxGuard<'a> {
    fn begin(conn: &'a Connection) -> Result<Self, StoreError> {
        conn.execute_batch("BEGIN DEFERRED")?;
        Ok(Self { conn, active: true })
    }

    fn finish(mut self) {
        if self.active {
            let _ = self.conn.execute_batch("ROLLBACK");
            self.active = false;
        }
    }
}

impl Drop for ReadTxGuard<'_> {
    fn drop(&mut self) {
        if self.active {
            let _ = self.conn.execute_batch("ROLLBACK");
            self.active = false;
        }
    }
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
    FAncestor: Fn() -> AncestorKind,
{
    if let Some(ptr) = req.field_pointer
        && !is_json_pointer(ptr)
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
    let tx = ReadTxGuard::begin(conn)?;

    let resolved = resolve_session_readonly_with_hooks(
        conn,
        now,
        &now_iso,
        req.caller_worktree_root,
        get_env,
        detect_ancestor,
    )?;

    // Preserve `recordHarness` writes (T14741): an owned `agent` or `provider`
    // binding under a live harness ancestor writes a `harness:...` row on read.
    if resolved.may_record_harness
        && matches!(
            detect_ancestor(),
            AncestorKind::Harness | AncestorKind::Unverifiable
        )
    {
        return Err(StoreError::Unsupported("harness-record-write-check"));
    }

    let explicit = req.explicit_session_id.is_some();
    let (target_id, binding_source) = match req.explicit_session_id {
        Some(sid) => (sid.to_owned(), None),
        None => {
            let Some(ref bound_id) = resolved.bound_session_id else {
                return Err(StoreError::Unsupported("unbound-session"));
            };
            let source = resolved.binding_via.map(crate::session::BindingVia::as_str);
            (bound_id.clone(), source)
        }
    };

    let Some(row) = load_session_row(conn, &target_id)? else {
        return Err(StoreError::Unsupported("session-not-found"));
    };

    // Read per-session focus state and check whether legacy adoption would write.
    let (focus_state, stale_focus) = read_live_focus_readonly(conn, &target_id, !explicit)?;

    tx.finish();

    let session_obj = build_session_object(&row);
    let override_count = read_session_override_count(req.cleo_dir, &row.id);

    let mut inner: Vec<(String, OrderedJson)> = Vec::with_capacity(7);
    inner.push((
        "hasActiveSession".to_owned(),
        OrderedJson::Bool(row.status == "active"),
    ));
    inner.push(("session".to_owned(), session_obj));
    if let Some(src) = binding_source {
        inner.push(("bindingSource".to_owned(), OrderedJson::string(src)));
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
        inner.push((
            "callerSessionId".to_owned(),
            match resolved.bound_session_id {
                Some(ref sid) => OrderedJson::string(sid),
                None => OrderedJson::Null,
            },
        ));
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
fn build_session_object(row: &SessionRow) -> OrderedJson {
    let scope = safe_parse_json(&row.scope_json).unwrap_or_else(|| {
        OrderedJson::object(vec![("type".to_owned(), OrderedJson::string("global"))])
    });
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
    if let Some(notes) = safe_parse_non_empty_json_array(row.notes_json.as_deref()) {
        fields.push(("notes".to_owned(), notes));
    }
    if let Some(completed) = safe_parse_non_empty_json_array(row.tasks_completed_json.as_deref()) {
        fields.push(("tasksCompleted".to_owned(), completed));
    }
    if let Some(created) = safe_parse_non_empty_json_array(row.tasks_created_json.as_deref()) {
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
    if let Some(stats) = row.stats_json.as_deref().and_then(safe_parse_json) {
        fields.push(("stats".to_owned(), stats));
    }
    if let Some(rc) = row.resume_count {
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

    OrderedJson::Object(fields)
}

fn opt_str_or_null(value: Option<&str>) -> OrderedJson {
    match value {
        Some(s) => OrderedJson::string(s),
        None => OrderedJson::Null,
    }
}

fn safe_parse_json(raw: &str) -> Option<OrderedJson> {
    if raw.is_empty() {
        return None;
    }
    OrderedJson::parse(raw).ok()
}

/// Mirror `safeParseJsonArray` in `packages/core/src/store/parsers.ts`:
/// returns `None` for null, empty string, empty array `[]`, or parse error.
fn safe_parse_non_empty_json_array(raw: Option<&str>) -> Option<OrderedJson> {
    let raw = raw?;
    if raw.is_empty() {
        return None;
    }
    let parsed = OrderedJson::parse(raw).ok()?;
    if matches!(&parsed, OrderedJson::Array(items) if items.is_empty()) {
        return None;
    }
    Some(parsed)
}

/// Read one JSON value from `main.schema_meta`.
fn read_meta_json(conn: &Connection, key: &str) -> Result<Option<OrderedJson>, StoreError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM main.schema_meta WHERE key = ?1 LIMIT 1",
            [key],
            |r| r.get(0),
        )
        .optional()?;
    let Some(raw) = raw else {
        return Ok(None);
    };
    Ok(OrderedJson::parse(&raw).ok())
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

/// Mirror `readLiveFocus` strictly read-only.
///
/// When `adopt_legacy` is true and the session's own `focus_state:<id>` key is
/// absent, checks whether the legacy global `focus_state` key holds a live
/// `currentTask` pointer; if so, returns `Err(StoreError::Unsupported)` so Node
/// executes the one-time legacy adoption write cleanly (T15801 AC3).
fn read_live_focus_readonly(
    conn: &Connection,
    session_id: &str,
    adopt_legacy: bool,
) -> Result<(Option<OrderedJson>, Option<(String, String)>), StoreError> {
    let key = format!("{LEGACY_FOCUS_STATE_KEY}:{session_id}");
    let own = read_meta_json(conn, &key)?;
    let Some(state) = own else {
        if adopt_legacy
            && let Some(legacy) = read_meta_json(conn, LEGACY_FOCUS_STATE_KEY)?
            && let Some(pointer) = legacy
                .get("currentTask")
                .and_then(OrderedJson::as_str)
                .filter(|s| !s.is_empty())
        {
            let status = load_task_status(conn, pointer)?;
            if stale_focus_pointer(pointer, status.as_deref()).is_none() {
                return Err(StoreError::Unsupported("legacy-focus-adopt-write"));
            }
        }
        return Ok((None, None));
    };

    let OrderedJson::Object(mut entries) = state else {
        return Ok((None, None));
    };

    let pointer = entries
        .iter()
        .find(|(k, _)| k == "currentTask")
        .and_then(|(_, v)| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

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

/// Mirror `readSessionOverrideCount` in `packages/core/src/security/override-cap.ts`.
fn read_session_override_count(cleo_dir: &Path, session_id: &str) -> OrderedJson {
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
    let path = cleo_dir
        .join("audit")
        .join(format!("session-override-count.{safe_id}.json"));
    let Ok(raw) = std::fs::read_to_string(path) else {
        return OrderedJson::int(0);
    };
    let Ok(OrderedJson::Object(entries)) = OrderedJson::parse(&raw) else {
        return OrderedJson::int(0);
    };
    if let Some((_, OrderedJson::Number(num))) = entries.into_iter().find(|(k, _)| k == "count") {
        return OrderedJson::Number(num);
    }
    OrderedJson::int(0)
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
    use super::is_valid_session_id;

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
    }
}
